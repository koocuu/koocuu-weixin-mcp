export type RelayHttpRequest = {
  op: "http";
  method?: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  body?: string;
  bodyEncoding?: "utf8" | "base64";
};

export type RelayUploadRequest = {
  op: "upload";
  kind: "article_image" | "permanent";
  /** Remote URL to download on the relay. Used for large media (video/voice). */
  mediaUrl?: string;
  /**
   * Base64 media bytes prepared on the MCP entry (Vercel). Preferred for
   * images: the entry downloads/transcodes them, so the relay (mainland
   * egress) never has to reach the original image host.
   */
  mediaBase64?: string;
  contentType?: string;
  /** Access token from MCP entry (Vercel); required so SCF need not use local AppSecret. */
  accessToken: string;
  filename?: string;
  type?: "image" | "thumb" | "voice" | "video";
  videoTitle?: string;
  videoIntroduction?: string;
};

export type RelayOutboundIpRequest = {
  op: "outbound_ip";
};

export type RelayRequest =
  | RelayHttpRequest
  | RelayUploadRequest
  | RelayOutboundIpRequest;
