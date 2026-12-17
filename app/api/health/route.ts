import { NextResponse } from "next/server";

import { getGithubOAuthConfig, getWechatRelayConfig } from "@/src/config/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET() {
  const relay = getWechatRelayConfig();
  let login = "token";
  try {
    login = getGithubOAuthConfig() ? "github" : "token";
  } catch {
    login = "misconfigured";
  }
  return NextResponse.json({
    ok: true,
    service: "koocuu-weixin-mcp",
    time: new Date().toISOString(),
    login,
    wechatRelay: relay
      ? { enabled: true, url: relay.url }
      : { enabled: false },
  });
}
