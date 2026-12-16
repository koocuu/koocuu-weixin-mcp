import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WechatClient } from "@/src/wechat/client";

type Call = { url: string; method: string; body?: string };

function mockWechat(handlers: Record<string, (call: Call) => unknown>) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const call = { url, method: init?.method ?? "GET", body: init?.body as string | undefined };
      calls.push(call);
      const path = new URL(url).pathname;
      const handler = handlers[path];
      const data = handler ? handler(call) : { errcode: 404, errmsg: `no ${path}` };
      return new Response(JSON.stringify(data), { status: 200 });
    }),
  );
  return calls;
}

describe("WechatClient access token", () => {
  beforeEach(() => {
    delete process.env.WECHAT_RELAY_URL;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses POST /cgi-bin/stable_token, never the legacy /cgi-bin/token", async () => {
    const calls = mockWechat({
      "/cgi-bin/stable_token": () => ({ access_token: "T1", expires_in: 7200 }),
      "/cgi-bin/draft/batchget": () => ({ total_count: 0, item_count: 0, item: [] }),
    });
    const client = new WechatClient({ appId: "wx-test-stable", appSecret: "s" });

    await client.listDrafts({ offset: 0, count: 1 });
    await client.listDrafts({ offset: 0, count: 1 });

    const tokenCalls = calls.filter((c) => c.url.includes("token") && !c.url.includes("access_token="));
    expect(tokenCalls).toHaveLength(1);
    expect(tokenCalls[0].url).toBe("https://api.weixin.qq.com/cgi-bin/stable_token");
    expect(tokenCalls[0].method).toBe("POST");
    expect(JSON.parse(tokenCalls[0].body ?? "{}")).toMatchObject({
      grant_type: "client_credential",
      appid: "wx-test-stable",
      force_refresh: false,
    });
    expect(calls.some((c) => new URL(c.url).pathname === "/cgi-bin/token")).toBe(false);
  });

  it("forces one fresh stable token when WeChat rejects the cached one", async () => {
    let issued = 0;
    const calls = mockWechat({
      "/cgi-bin/stable_token": () => ({ access_token: `T${++issued}`, expires_in: 7200 }),
      "/cgi-bin/draft/count": (call) =>
        new URL(call.url).searchParams.get("access_token") === "T2"
          ? { total_count: 3 }
          : { errcode: 40001, errmsg: "invalid credential" },
    });
    const client = new WechatClient({ appId: "wx-test-retry", appSecret: "s" });

    const result = await (client as unknown as {
      json: (path: string, options: { method: "GET" }) => Promise<{ total_count: number }>;
    }).json("/cgi-bin/draft/count", { method: "GET" });

    expect(result.total_count).toBe(3);
    const tokenBodies = calls
      .filter((c) => c.url.endsWith("/cgi-bin/stable_token"))
      .map((c) => JSON.parse(c.body ?? "{}").force_refresh);
    expect(tokenBodies).toEqual([false, true]);
  });

  it("routes the SDK's own token refresh through stable_token too", async () => {
    const calls = mockWechat({
      "/cgi-bin/stable_token": () => ({ access_token: "SDK1", expires_in: 7200 }),
    });
    const client = new WechatClient({ appId: "wx-test-sdk", appSecret: "s" });
    const sdk = (client as unknown as {
      sdk: { getAccessToken: (cb: (err: Error | null, token?: { accessToken: string }) => void) => void };
    }).sdk;

    const token = await new Promise<{ accessToken: string } | undefined>((resolve, reject) =>
      sdk.getAccessToken((err, value) => (err ? reject(err) : resolve(value))),
    );

    expect(token?.accessToken).toBe("SDK1");
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/cgi-bin/stable_token"]);
  });

  it("reports the whitelist error from stable_token", async () => {
    mockWechat({
      "/cgi-bin/stable_token": () => ({
        errcode: 40164,
        errmsg: "invalid ip 203.0.113.7, not in whitelist",
      }),
    });
    const client = new WechatClient({ appId: "wx-test-ip", appSecret: "s" });

    await expect(client.listDrafts({ offset: 0, count: 1 })).rejects.toMatchObject({
      details: { errcode: 40164 },
    });
  });
});
