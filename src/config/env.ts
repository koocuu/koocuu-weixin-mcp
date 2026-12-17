import { z } from "zod";

const messageModeSchema = z.enum(["plain", "compatible", "secure"]);

function optionalString(name: string) {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

function requiredString(name: string) {
  const value = optionalString(name);
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function splitCsv(value: string | undefined) {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function getMcpConfig() {
  return {
    bearerToken: requiredString("MCP_BEARER_TOKEN"),
    allowedOrigins: splitCsv(optionalString("MCP_ALLOWED_ORIGINS")),
  };
}

/**
 * GitHub sign-in for the Claude connector's authorize page. When both values
 * are set, /authorize sends the owner to GitHub instead of asking for
 * MCP_BEARER_TOKEN. Only GITHUB_ALLOWED_USER_ID (default: koocuu) gets in.
 */
export function getGithubOAuthConfig() {
  const clientId = optionalString("GITHUB_OAUTH_CLIENT_ID");
  const clientSecret = optionalString("GITHUB_OAUTH_CLIENT_SECRET");
  if (!clientId || !clientSecret) {
    return undefined;
  }
  const allowed = Number(optionalString("GITHUB_ALLOWED_USER_ID") ?? "68145231");
  if (!Number.isSafeInteger(allowed) || allowed <= 0) {
    throw new Error("GITHUB_ALLOWED_USER_ID must be a numeric GitHub user id.");
  }
  return { clientId, clientSecret, allowedUserId: allowed };
}

export function getWechatApiConfig() {
  return {
    appId: requiredString("WECHAT_APP_ID"),
    appSecret: requiredString("WECHAT_APP_SECRET"),
  };
}

export function getWechatCallbackConfig() {
  return {
    token: requiredString("WECHAT_TOKEN"),
    messageMode: messageModeSchema.parse(
      optionalString("WECHAT_MESSAGE_MODE") ?? "plain",
    ),
    encodingAesKey: optionalString("WECHAT_ENCODING_AES_KEY"),
    autoReplyText: optionalString("WECHAT_AUTO_REPLY_TEXT"),
  };
}

export function getRedisConfig() {
  const url = optionalString("UPSTASH_REDIS_REST_URL");
  const token = optionalString("UPSTASH_REDIS_REST_TOKEN");

  if (!url || !token) {
    return undefined;
  }

  return { url, token };
}

export function getPublicBaseUrl() {
  return optionalString("PUBLIC_BASE_URL") ?? "https://weixin.koocuu.com";
}

/**
 * Fixed follow-card/QR image (mmbiz.qpic.cn URL) appended to the end of every
 * draft article body. Upload the image once as a WeChat inline article image
 * and put the returned URL here.
 */
export function getWechatFooterImageUrl() {
  return optionalString("WECHAT_FOOTER_IMAGE_URL");
}

/** Shared secret that authenticates MCP entry → WeChat relay calls. */
export function getWechatRelaySecret() {
  return optionalString("WECHAT_RELAY_SECRET") ?? optionalString("MCP_BEARER_TOKEN");
}

/**
 * Optional. When set, all WeChat API traffic is forwarded to this relay (the
 * same app's /api/wechat-relay route) so WeChat sees the relay's egress IP.
 * Leave unset when the MCP itself runs on ray-a1 (168.110.0.195, the IP on
 * the WeChat API whitelist): requests then go straight to WeChat.
 */
export function getWechatRelayConfig() {
  const url = optionalString("WECHAT_RELAY_URL");
  const secret = getWechatRelaySecret();
  if (!url || !secret) {
    return undefined;
  }
  return { url: url.replace(/\/$/, ""), secret };
}
