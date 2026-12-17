import { createHash, randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  handleGithubCallback,
  handleOAuthAuthorizeGet,
  handleOAuthToken,
} from "@/src/auth/oauth";

const claudeRedirectUri = "https://claude.ai/api/mcp/auth_callback";
const ownerId = 68145231;

function claudeAuthorizeUrl(extra: Record<string, string> = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL("https://weixin.koocuu.com/authorize");
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: "claude-client",
    redirect_uri: claudeRedirectUri,
    state: "claude-state",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...extra,
  }).toString();
  return { url: url.toString(), verifier };
}

function fakeGithub(userId: number) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const target = String(input);
    if (target === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "gho_fake", token_type: "bearer" });
    }
    if (target === "https://api.github.com/user") {
      return Response.json({ id: userId, login: "someone" });
    }
    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof fetch;
}

async function startLogin(extra: Record<string, string> = {}) {
  const { url, verifier } = claudeAuthorizeUrl(extra);
  const response = await handleOAuthAuthorizeGet(new Request(url));
  expect(response.status).toBe(302);
  const github = new URL(response.headers.get("location") ?? "");
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  return { github, cookie, verifier, response };
}

function callback(cookie: string, params: Record<string, string>) {
  const url = new URL("https://weixin.koocuu.com/api/auth/github/callback");
  url.search = new URLSearchParams(params).toString();
  return new Request(url, { headers: { cookie } });
}

describe("GitHub sign-in on /authorize", () => {
  beforeEach(() => {
    process.env.MCP_BEARER_TOKEN = "test-bearer-token";
    process.env.PUBLIC_BASE_URL = "https://weixin.koocuu.com";
    process.env.GITHUB_OAUTH_CLIENT_ID = "gh-client";
    process.env.GITHUB_OAUTH_CLIENT_SECRET = "gh-secret";
  });
  afterEach(() => {
    delete process.env.GITHUB_OAUTH_CLIENT_ID;
    delete process.env.GITHUB_OAUTH_CLIENT_SECRET;
    delete process.env.GITHUB_ALLOWED_USER_ID;
  });

  it("sends the owner to GitHub with PKCE and a signed state cookie", async () => {
    const { github, cookie, response } = await startLogin();
    expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(github.searchParams.get("client_id")).toBe("gh-client");
    expect(github.searchParams.get("redirect_uri")).toBe(
      "https://weixin.koocuu.com/api/auth/github/callback",
    );
    expect(github.searchParams.get("code_challenge_method")).toBe("S256");
    expect(github.searchParams.get("allow_signup")).toBe("false");
    expect(cookie.startsWith("weixin_github_state=")).toBe(true);
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).not.toContain("test-bearer-token");
  });

  it("gives Claude a working code when the owner signs in", async () => {
    const { github, cookie, verifier } = await startLogin();
    const fetchImpl = fakeGithub(ownerId);
    const response = await handleGithubCallback(
      callback(cookie, { code: "gh-code", state: github.searchParams.get("state") ?? "" }),
      fetchImpl,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toContain("Max-Age=0");
    const back = new URL(response.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(claudeRedirectUri);
    expect(back.searchParams.get("state")).toBe("claude-state");

    const tokenBody = (fetchImpl as unknown as { mock: { calls: [unknown, RequestInit][] } }).mock
      .calls[0][1].body as URLSearchParams;
    expect(tokenBody.get("code_verifier")).toBeTruthy();

    const token = await handleOAuthToken(
      new Request("https://weixin.koocuu.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: "claude-client",
          code: back.searchParams.get("code") ?? "",
          redirect_uri: claudeRedirectUri,
          code_verifier: verifier,
        }).toString(),
      }),
    );
    expect(token.status).toBe(200);
    expect((await token.json()).access_token).toBe("test-bearer-token");
  });

  it("turns away any other GitHub account", async () => {
    const { github, cookie } = await startLogin();
    const response = await handleGithubCallback(
      callback(cookie, { code: "gh-code", state: github.searchParams.get("state") ?? "" }),
      fakeGithub(12345),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("location")).toBeNull();
  });

  it("rejects a state that doesn't match the cookie without calling GitHub", async () => {
    const { cookie } = await startLogin();
    const fetchImpl = fakeGithub(ownerId);
    const response = await handleGithubCallback(
      callback(cookie, { code: "gh-code", state: "forged" }),
      fetchImpl,
    );
    expect(response.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses an unknown client before going to GitHub", async () => {
    const { url } = claudeAuthorizeUrl({ redirect_uri: "https://evil.example/cb" });
    const response = await handleOAuthAuthorizeGet(new Request(url));
    expect(response.status).toBe(400);
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("falls back to the token form when GitHub isn't configured", async () => {
    delete process.env.GITHUB_OAUTH_CLIENT_ID;
    const response = await handleOAuthAuthorizeGet(new Request(claudeAuthorizeUrl().url));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("MCP_BEARER_TOKEN");
  });
});
