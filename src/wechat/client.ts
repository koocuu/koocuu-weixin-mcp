import { mkdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { randomUUID } from "node:crypto";

import WechatAPI from "wechat-api";

import { getWechatApiConfig } from "@/src/config/env";
import { WechatApiError } from "@/src/wechat/errors";
import {
  fetchAndPrepareImage,
  type PreparedImage,
} from "@/src/wechat/media";
import {
  isWechatRelayEnabled,
  relayHttp,
  relayUpload,
} from "@/src/wechat/relay-transport";
import { getTokenStore } from "@/src/wechat/token-store";

const apiBaseUrl = "https://api.weixin.qq.com";

type QueryValue = string | number | boolean | undefined;

type WechatStoredAccessToken = {
  accessToken: string;
  expireTime: number;
};

export type DraftArticle = {
  title: string;
  thumb_media_id: string;
  author?: string;
  digest?: string;
  content: string;
  content_source_url?: string;
  need_open_comment?: 0 | 1;
  only_fans_can_comment?: 0 | 1;
};

function assertWechatOk(data: unknown, status: number) {
  if (
    data &&
    typeof data === "object" &&
    "errcode" in data &&
    typeof data.errcode === "number" &&
    data.errcode !== 0
  ) {
    throw new WechatApiError("WeChat API returned an error.", data, status);
  }
}

function withImageNotes(data: unknown, notes: string[]) {
  if (notes.length === 0) return data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return { ...(data as Record<string, unknown>), imageProcessing: notes };
  }
  return { result: data, imageProcessing: notes };
}

function inferFilename(url: string) {
  try {
    return new URL(url).pathname.split("/").filter(Boolean).pop() || "media";
  } catch {
    return "media";
  }
}

function extensionFromContentType(contentType: string) {
  if (contentType.includes("jpeg")) return ".jpg";
  if (contentType.includes("png")) return ".png";
  if (contentType.includes("gif")) return ".gif";
  if (contentType.includes("webp")) return ".webp";
  if (contentType.includes("mp4")) return ".mp4";
  if (contentType.includes("mpeg")) return ".mp3";
  return "";
}

function toPromise<T>(
  run: (callback: (err: Error | null, data: T, response?: unknown) => void) => void,
) {
  return new Promise<T>((resolve, reject) => {
    run((err, data) => {
      if (err) {
        reject(new WechatApiError(err.message, err));
        return;
      }
      resolve(data);
    });
  });
}

export class WechatClient {
  private readonly sdk: WechatAPI;
  private readonly tokenKey: string;
  private readonly useRelay: boolean;

  constructor(
    private readonly config: {
      appId: string;
      appSecret: string;
    },
  ) {
    this.useRelay = isWechatRelayEnabled();
    this.tokenKey = `koocuu-weixin-mcp:wechat-api:access-token:${config.appId}`;
    this.sdk = new WechatAPI(
      config.appId,
      config.appSecret,
      (callback) => {
        getTokenStore()
          .get(this.tokenKey)
          .then((value) => callback(null, value ? JSON.parse(value) : undefined))
          .catch((error) => callback(error, undefined));
      },
      (token, callback) => {
        const ttlSeconds = Math.max(
          60,
          Math.floor((token.expireTime - Date.now()) / 1000),
        );
        getTokenStore()
          .set(this.tokenKey, JSON.stringify(token), ttlSeconds)
          .then(() => callback(null))
          .catch((error) => callback(error));
      },
    );
    // The SDK's own getAccessToken calls the legacy GET /cgi-bin/token, which
    // invalidates every other token for this AppID. Route it through the
    // stable_token endpoint instead (same token for its whole lifetime).
    const sdkWithToken = this.sdk as unknown as {
      getAccessToken: (callback: (err: Error | null, token?: WechatStoredAccessToken) => void) => void;
    };
    sdkWithToken.getAccessToken = (callback) => {
      this.refreshAccessToken(false)
        .then((token) => callback(null, token))
        .catch((error) => callback(error));
    };
  }

  /**
   * POST /cgi-bin/stable_token. In normal mode WeChat returns the same token
   * until it expires, so several instances can share one AppID without kicking
   * each other out. force_refresh is limited (20/day, 30s apart): only used
   * after WeChat rejects a cached token.
   */
  private async fetchStableToken(forceRefresh: boolean): Promise<WechatStoredAccessToken> {
    const body = JSON.stringify({
      grant_type: "client_credential",
      appid: this.config.appId,
      secret: this.config.appSecret,
      force_refresh: forceRefresh,
    });

    let status: number;
    let data: Record<string, unknown>;
    if (this.useRelay) {
      const result = await relayHttp({
        method: "POST",
        path: "/cgi-bin/stable_token",
        headers: { "Content-Type": "application/json" },
        body,
      });
      status = result.status;
      data = result.body ? JSON.parse(result.body) : {};
    } else {
      const response = await fetch(`${apiBaseUrl}/cgi-bin/stable_token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      status = response.status;
      const text = await response.text();
      data = text ? JSON.parse(text) : {};
    }

    if (status >= 400 || !data.access_token) {
      throw new WechatApiError(
        "Failed to fetch WeChat access_token (stable_token).",
        data,
        status,
      );
    }
    return {
      accessToken: String(data.access_token),
      expireTime:
        Date.now() + Math.max(60, Number(data.expires_in ?? 7200) - 120) * 1000,
    };
  }

  private async refreshAccessToken(forceRefresh: boolean) {
    const token = await this.fetchStableToken(forceRefresh);
    const ttlSeconds = Math.max(60, Math.floor((token.expireTime - Date.now()) / 1000));
    await getTokenStore().set(this.tokenKey, JSON.stringify(token), ttlSeconds);
    return token;
  }

  private async latestAccessToken() {
    const cached = await getTokenStore().get(this.tokenKey);
    if (cached) {
      const parsed = JSON.parse(cached) as WechatStoredAccessToken;
      if (parsed.expireTime > Date.now() + 60_000) {
        return parsed.accessToken;
      }
    }
    return (await this.refreshAccessToken(false)).accessToken;
  }

  private async url(path: string, query?: Record<string, QueryValue>) {
    const accessToken = await this.latestAccessToken();
    const url = new URL(path, apiBaseUrl);
    url.searchParams.set("access_token", accessToken);

    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }

    return url;
  }

  private async json<T>(
    path: string,
    options: {
      method?: "GET" | "POST";
      query?: Record<string, QueryValue>;
      body?: unknown;
    } = {},
  ): Promise<T> {
    try {
      return await this.jsonOnce<T>(path, options);
    } catch (error) {
      // Cached token rejected (reset elsewhere, AppSecret changed, …):
      // force one fresh stable token and retry once.
      const errcode =
        error instanceof WechatApiError &&
        error.details &&
        typeof error.details === "object" &&
        "errcode" in error.details
          ? Number((error.details as { errcode: unknown }).errcode)
          : undefined;
      if (errcode === 40001 || errcode === 40014 || errcode === 42001) {
        await this.refreshAccessToken(true);
        return this.jsonOnce<T>(path, options);
      }
      throw error;
    }
  }

  private async jsonOnce<T>(
    path: string,
    options: {
      method?: "GET" | "POST";
      query?: Record<string, QueryValue>;
      body?: unknown;
    } = {},
  ): Promise<T> {
    if (this.useRelay) {
      const accessToken = await this.latestAccessToken();
      const result = await relayHttp({
        method: options.method ?? (options.body ? "POST" : "GET"),
        path,
        query: {
          access_token: accessToken,
          ...options.query,
        },
        headers: options.body ? { "Content-Type": "application/json" } : undefined,
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      const data = result.body ? JSON.parse(result.body) : {};
      if (result.status >= 400) {
        throw new WechatApiError("WeChat HTTP request failed.", data, result.status);
      }
      assertWechatOk(data, result.status);
      return data as T;
    }

    const response = await fetch(await this.url(path, options.query), {
      method: options.method ?? (options.body ? "POST" : "GET"),
      headers: options.body ? { "Content-Type": "application/json" } : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : {};

    if (!response.ok) {
      throw new WechatApiError("WeChat HTTP request failed.", data, response.status);
    }

    assertWechatOk(data, response.status);
    return data as T;
  }

  getMenu() {
    if (this.useRelay) {
      return this.json("/cgi-bin/menu/get", { method: "GET" });
    }
    return toPromise((callback) => this.sdk.getMenu(callback));
  }

  createMenu(menu: unknown) {
    if (this.useRelay) {
      return this.json("/cgi-bin/menu/create", { method: "POST", body: menu });
    }
    return toPromise((callback) => this.sdk.createMenu(menu, callback));
  }

  deleteMenu() {
    if (this.useRelay) {
      return this.json("/cgi-bin/menu/delete", { method: "GET" });
    }
    return toPromise((callback) => this.sdk.removeMenu(callback));
  }

  addDraft(articles: DraftArticle[]) {
    return this.json<{ media_id: string }>("/cgi-bin/draft/add", {
      method: "POST",
      body: { articles },
    });
  }

  updateDraft(input: { mediaId: string; index: number; article: DraftArticle }) {
    return this.json("/cgi-bin/draft/update", {
      method: "POST",
      body: {
        media_id: input.mediaId,
        index: input.index,
        articles: input.article,
      },
    });
  }

  getDraft(mediaId: string) {
    return this.json("/cgi-bin/draft/get", {
      method: "POST",
      body: { media_id: mediaId },
    });
  }

  listDrafts(input: { offset: number; count: number; noContent?: 0 | 1 }) {
    return this.json("/cgi-bin/draft/batchget", {
      method: "POST",
      body: {
        offset: input.offset,
        count: input.count,
        no_content: input.noContent ?? 0,
      },
    });
  }

  deleteDraft(mediaId: string) {
    return this.json("/cgi-bin/draft/delete", {
      method: "POST",
      body: { media_id: mediaId },
    });
  }

  listMaterials(input: {
    type: "image" | "voice" | "video" | "news";
    offset: number;
    count: number;
  }) {
    if (this.useRelay) {
      return this.json("/cgi-bin/material/batchget_material", {
        method: "POST",
        body: {
          type: input.type,
          offset: input.offset,
          count: input.count,
        },
      });
    }
    return toPromise((callback) =>
      this.sdk.getMaterials(input.type, input.offset, input.count, callback),
    );
  }

  async getMaterial(mediaId: string, maxInlineBytes = 512_000) {
    if (this.useRelay) {
      const accessToken = await this.latestAccessToken();
      const result = await relayHttp({
        method: "POST",
        path: "/cgi-bin/material/get_material",
        query: { access_token: accessToken },
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ media_id: mediaId }),
      });

      if (result.bodyEncoding === "utf8") {
        const data = result.body ? JSON.parse(result.body) : {};
        if (result.status >= 400) {
          throw new WechatApiError("WeChat HTTP request failed.", data, result.status);
        }
        assertWechatOk(data, result.status);
        return data;
      }

      const buffer = Buffer.from(result.body, "base64");
      return {
        media_id: mediaId,
        byte_length: buffer.byteLength,
        base64: buffer.byteLength <= maxInlineBytes ? buffer.toString("base64") : undefined,
        note:
          buffer.byteLength > maxInlineBytes
            ? "Binary material omitted because it is larger than maxInlineBytes."
            : undefined,
      };
    }

    const data = await toPromise<unknown>((callback) =>
      this.sdk.getMaterial(mediaId, callback),
    );

    if (!Buffer.isBuffer(data)) {
      return data;
    }

    return {
      media_id: mediaId,
      byte_length: data.byteLength,
      base64: data.byteLength <= maxInlineBytes ? data.toString("base64") : undefined,
      note:
        data.byteLength > maxInlineBytes
          ? "Binary material omitted because it is larger than maxInlineBytes."
          : undefined,
    };
  }

  async uploadArticleImageFromUrl(input: { imageUrl: string; filename?: string }) {
    // Download + transcode on the entry server (global egress, sharp available)
    // so WeChat always receives an acceptable jpg/png under 1MB.
    const prepared = await fetchAndPrepareImage({
      mediaUrl: input.imageUrl,
      filename: input.filename,
      kind: "article_image",
    });

    if (this.useRelay) {
      const accessToken = await this.latestAccessToken();
      const data = await relayUpload({
        kind: "article_image",
        mediaBase64: prepared.buffer.toString("base64"),
        contentType: prepared.contentType,
        filename: prepared.filename,
        accessToken,
      });
      return withImageNotes(data, prepared.notes);
    }

    const data = await this.withPreparedFile(prepared, (filepath) =>
      toPromise((callback) => this.sdk.uploadImage(filepath, callback)),
    );
    return withImageNotes(data, prepared.notes);
  }

  async uploadPermanentMaterialFromUrl(input: {
    mediaUrl: string;
    filename?: string;
    type: "image" | "thumb" | "voice" | "video";
    videoTitle?: string;
    videoIntroduction?: string;
  }) {
    if (input.type === "image" || input.type === "thumb") {
      const prepared = await fetchAndPrepareImage({
        mediaUrl: input.mediaUrl,
        filename: input.filename,
        kind: input.type === "thumb" ? "thumb" : "permanent_image",
      });

      if (this.useRelay) {
        const accessToken = await this.latestAccessToken();
        const data = await relayUpload({
          kind: "permanent",
          mediaBase64: prepared.buffer.toString("base64"),
          contentType: prepared.contentType,
          filename: prepared.filename,
          type: input.type,
          accessToken,
        });
        return withImageNotes(data, prepared.notes);
      }

      const data = await this.withPreparedFile(prepared, (filepath) =>
        input.type === "thumb"
          ? toPromise((callback) => this.sdk.uploadThumbMaterial(filepath, callback))
          : toPromise((callback) => this.sdk.uploadImageMaterial(filepath, callback)),
      );
      return withImageNotes(data, prepared.notes);
    }

    if (this.useRelay) {
      const accessToken = await this.latestAccessToken();
      return relayUpload({
        kind: "permanent",
        mediaUrl: input.mediaUrl,
        filename: input.filename,
        type: input.type,
        videoTitle: input.videoTitle,
        videoIntroduction: input.videoIntroduction,
        accessToken,
      });
    }

    return this.withDownloadedFile(input.mediaUrl, input.filename, (filepath) => {
      if (input.type === "video") {
        return toPromise((callback) =>
          this.sdk.uploadVideoMaterial(
            filepath,
            {
              title: input.videoTitle ?? input.filename ?? "video",
              introduction: input.videoIntroduction ?? "",
            },
            callback,
          ),
        );
      }

      return toPromise((callback) => this.sdk.uploadVoiceMaterial(filepath, callback));
    });
  }

  async createQrCode(input: {
    expireSeconds?: number;
    actionName: "QR_SCENE" | "QR_STR_SCENE" | "QR_LIMIT_SCENE" | "QR_LIMIT_STR_SCENE";
    sceneId?: number;
    sceneStr?: string;
  }) {
    if (input.sceneStr || this.useRelay) {
      const sceneId = input.sceneId ?? 1;
      const actionInfo = input.sceneStr
        ? { scene: { scene_str: input.sceneStr } }
        : { scene: { scene_id: sceneId } };
      const data = await this.json<{ ticket?: string }>("/cgi-bin/qrcode/create", {
        method: "POST",
        body: {
          expire_seconds: input.expireSeconds,
          action_name: input.actionName,
          action_info: actionInfo,
        },
      });
      if (data && typeof data === "object" && typeof data.ticket === "string") {
        return {
          ...data,
          url: `https://mp.weixin.qq.com/cgi-bin/showqrcode?ticket=${encodeURIComponent(data.ticket)}`,
        };
      }
      return data;
    }

    const sceneId = input.sceneId ?? 1;
    const data =
      input.actionName === "QR_SCENE"
        ? await toPromise((callback) =>
            this.sdk.createTmpQRCode(sceneId, input.expireSeconds ?? 2592000, callback),
          )
        : await toPromise((callback) => this.sdk.createLimitQRCode(sceneId, callback));

    if (data && typeof data === "object" && "ticket" in data && typeof data.ticket === "string") {
      return {
        ...data,
        url: this.sdk.showQRCodeURL(data.ticket),
      };
    }

    return data;
  }

  private async withPreparedFile<T>(
    prepared: PreparedImage,
    upload: (filepath: string) => Promise<T>,
  ) {
    const dir = join(tmpdir(), "koocuu-weixin-mcp");
    const filepath = join(dir, `${randomUUID()}-${prepared.filename}`);
    await mkdir(dir, { recursive: true });
    await writeFile(filepath, prepared.buffer);
    try {
      return await upload(filepath);
    } finally {
      await unlink(filepath).catch(() => undefined);
    }
  }

  private async withDownloadedFile<T>(
    mediaUrl: string,
    filename: string | undefined,
    upload: (filepath: string) => Promise<T>,
  ) {
    const filepath = await this.downloadToTempFile(mediaUrl, filename);
    try {
      return await upload(filepath);
    } finally {
      await unlink(filepath).catch(() => undefined);
    }
  }

  private async downloadToTempFile(mediaUrl: string, filename?: string) {
    const response = await fetch(mediaUrl, {
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (compatible; koocuu-weixin-mcp/1.0; +https://weixin.koocuu.com)",
        Accept: "image/*,application/octet-stream,*/*",
      },
    });
    if (!response.ok) {
      throw new WechatApiError("Failed to download media URL before upload.", {
        mediaUrl,
        status: response.status,
      });
    }

    const contentType = response.headers.get("content-type") ?? "";
    const sourceName = filename ?? inferFilename(mediaUrl);
    const extension = extname(sourceName) || extensionFromContentType(contentType);
    const dir = join(tmpdir(), "koocuu-weixin-mcp");
    const filepath = join(dir, `${randomUUID()}${extension}`);

    await mkdir(dir, { recursive: true });
    await writeFile(filepath, Buffer.from(await response.arrayBuffer()));
    return filepath;
  }
}

export function createWechatClient() {
  return new WechatClient(getWechatApiConfig());
}
