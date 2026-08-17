import type SharpNamespace from "sharp";
import type { Metadata } from "sharp";

import { WechatApiError } from "@/src/wechat/errors";

type SharpFn = typeof SharpNamespace;

let cachedSharp: SharpFn | undefined;

// Lazy-load sharp so a broken native install only fails the image tools
// instead of crashing the whole MCP route at module-import time.
async function loadSharp(): Promise<SharpFn> {
  if (cachedSharp) return cachedSharp;
  try {
    const mod = (await import("sharp")) as unknown as { default?: SharpFn };
    cachedSharp = (mod.default ?? (mod as unknown)) as SharpFn;
    return cachedSharp;
  } catch (error) {
    throw new WechatApiError(
      "Image processing library (sharp) failed to load in this deployment. Image upload/transcoding is unavailable until the deployment is fixed.",
      { cause: error instanceof Error ? error.message : String(error) },
    );
  }
}

export type ImageKind = "article_image" | "permanent_image" | "thumb";

type KindPolicy = {
  /** sharp metadata().format values accepted by WeChat unchanged. */
  passthroughFormats: Set<string>;
  maxBytes: number;
  maxDimension: number;
  label: string;
};

// WeChat limits: uploadimg accepts jpg/png <= 1MB; permanent image material
// accepts bmp/png/jpeg/gif <= 10MB (we stay well below to keep the relay JSON
// payload small); thumb accepts jpg <= 64KB.
const policies: Record<ImageKind, KindPolicy> = {
  article_image: {
    passthroughFormats: new Set(["jpeg", "png"]),
    maxBytes: 950_000,
    maxDimension: 1920,
    label: "inline article image (WeChat: jpg/png, <=1MB)",
  },
  permanent_image: {
    passthroughFormats: new Set(["jpeg", "png", "gif"]),
    maxBytes: 1_800_000,
    maxDimension: 2560,
    label: "permanent image material",
  },
  thumb: {
    passthroughFormats: new Set(["jpeg"]),
    maxBytes: 60_000,
    maxDimension: 640,
    label: "thumb material (WeChat: jpg, <=64KB)",
  },
};

const contentTypeByFormat: Record<string, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  tiff: "image/tiff",
  avif: "image/avif",
  heif: "image/heif",
  svg: "image/svg+xml",
};

const maxDownloadBytes = 20 * 1024 * 1024;

export type PreparedImage = {
  buffer: Buffer;
  contentType: string;
  filename: string;
  /** Human-readable notes about conversions applied, for the AI client. */
  notes: string[];
};

function inferFilename(url: string) {
  try {
    return new URL(url).pathname.split("/").filter(Boolean).pop() || "image";
  } catch {
    return "image";
  }
}

function baseName(name: string) {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const withoutExt = cleaned.replace(/\.[a-zA-Z0-9]+$/, "");
  return withoutExt || "image";
}

function formatBytes(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${Math.round(bytes / 1024)}KB`;
}

export async function downloadImage(mediaUrl: string, filename?: string) {
  let response: Response;
  try {
    response = await fetch(mediaUrl, {
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        Accept: "image/*,application/octet-stream,*/*",
      },
    });
  } catch (error) {
    throw new WechatApiError(
      `Failed to download image URL (network error). The host may be unreachable from this server; try re-hosting the image or a different URL. url=${mediaUrl}`,
      { mediaUrl, cause: error instanceof Error ? error.message : String(error) },
    );
  }

  if (!response.ok) {
    throw new WechatApiError(
      `Failed to download image URL (HTTP ${response.status}). Signed/temporary URLs may have expired; try regenerating the URL or re-hosting the image.`,
      { mediaUrl, status: response.status },
      response.status,
    );
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength === 0) {
    throw new WechatApiError("Downloaded image was empty.", { mediaUrl });
  }
  if (buffer.byteLength > maxDownloadBytes) {
    throw new WechatApiError(
      `Downloaded image exceeds the ${formatBytes(maxDownloadBytes)} processing limit.`,
      { mediaUrl, byteLength: buffer.byteLength },
    );
  }

  return {
    buffer,
    contentType: response.headers.get("content-type") ?? "application/octet-stream",
    filename: filename ?? inferFilename(mediaUrl),
  };
}

/**
 * Convert/compress an arbitrary downloaded image so WeChat accepts it:
 * unsupported formats (webp/avif/...) become jpeg, oversized images are
 * resized and re-encoded until they fit the per-kind byte budget.
 */
export async function prepareImageForWechat(input: {
  buffer: Buffer;
  filename?: string;
  kind: ImageKind;
}): Promise<PreparedImage> {
  const policy = policies[input.kind];
  const notes: string[] = [];
  const sharp = await loadSharp();

  let meta: Metadata;
  try {
    meta = await sharp(input.buffer).metadata();
  } catch {
    throw new WechatApiError(
      "The downloaded file is not a decodable image (it may be an HTML error page or an unsupported format).",
      { byteLength: input.buffer.byteLength },
    );
  }

  const format = meta.format ?? "unknown";
  const name = baseName(input.filename ?? "image");
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const fitsDimensions =
    width <= policy.maxDimension && height <= policy.maxDimension;

  if (
    policy.passthroughFormats.has(format) &&
    input.buffer.byteLength <= policy.maxBytes &&
    fitsDimensions
  ) {
    const extension = format === "jpeg" ? ".jpg" : `.${format}`;
    return {
      buffer: input.buffer,
      contentType: contentTypeByFormat[format] ?? "application/octet-stream",
      filename: `${name}${extension}`,
      notes,
    };
  }

  if (format === "gif" && (meta.pages ?? 1) > 1) {
    notes.push("Animated GIF was re-encoded as a static JPEG to satisfy WeChat limits.");
  } else if (!policy.passthroughFormats.has(format)) {
    notes.push(`Converted ${format} to jpeg (WeChat does not accept ${format} for ${policy.label}).`);
  }

  const startWidth = Math.min(width || policy.maxDimension, policy.maxDimension);
  for (const scale of [1, 0.8, 0.64, 0.5, 0.4, 0.3]) {
    const targetWidth = Math.max(200, Math.round(startWidth * scale));
    for (const quality of [82, 72, 62, 52]) {
      const output = await sharp(input.buffer)
        .rotate()
        .resize({ width: targetWidth, withoutEnlargement: true })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();
      if (output.byteLength <= policy.maxBytes) {
        if (input.buffer.byteLength > policy.maxBytes || !fitsDimensions) {
          notes.push(
            `Compressed ${formatBytes(input.buffer.byteLength)} -> ${formatBytes(output.byteLength)} (width ${targetWidth}px, quality ${quality}) to fit the ${policy.label} limit.`,
          );
        }
        return {
          buffer: output,
          contentType: "image/jpeg",
          filename: `${name}.jpg`,
          notes,
        };
      }
    }
  }

  throw new WechatApiError(
    `Could not compress the image below ${formatBytes(policy.maxBytes)} for ${policy.label}.`,
    { originalBytes: input.buffer.byteLength, format, width, height },
  );
}

export async function fetchAndPrepareImage(input: {
  mediaUrl: string;
  filename?: string;
  kind: ImageKind;
}): Promise<PreparedImage> {
  const downloaded = await downloadImage(input.mediaUrl, input.filename);
  return prepareImageForWechat({
    buffer: downloaded.buffer,
    filename: downloaded.filename,
    kind: input.kind,
  });
}
