import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import type { AuthorizeParams } from "@/src/auth/oauth";
import { getGithubOAuthConfig, getMcpConfig, getPublicBaseUrl } from "@/src/config/env";

export const GITHUB_STATE_COOKIE = "weixin_github_state";
export const GITHUB_CALLBACK_PATH = "/api/auth/github/callback";
const STATE_MAX_AGE = 600;

type GithubState = {
  nonce: string;
  verifier: string;
  params: AuthorizeParams;
  exp: number;
};

function baseUrl() {
  return getPublicBaseUrl().replace(/\/$/, "");
}

export function githubRedirectUri() {
  return `${baseUrl()}${GITHUB_CALLBACK_PATH}`;
}

function stateKey() {
  return createHash("sha256")
    .update(`github-state:${getMcpConfig().bearerToken}`)
    .digest();
}

function sign(payload: string) {
  return createHmac("sha256", stateKey()).update(payload).digest("base64url");
}

function sameString(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieAttributes(maxAge: number) {
  const secure = baseUrl().startsWith("https:") ? "; Secure" : "";
  return `; Path=/api/auth/github; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function clearGithubStateCookie() {
  return `${GITHUB_STATE_COOKIE}=${cookieAttributes(0)}`;
}

/** Sends the owner to GitHub; the Claude authorize request rides in a signed cookie. */
export function beginGithubLogin(params: AuthorizeParams) {
  const config = getGithubOAuthConfig();
  if (!config) {
    throw new Error("github_not_configured");
  }
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const state: GithubState = {
    nonce,
    verifier,
    params,
    exp: Math.floor(Date.now() / 1000) + STATE_MAX_AGE,
  };
  const payload = Buffer.from(JSON.stringify(state)).toString("base64url");

  const url = new URL("https://github.com/login/oauth/authorize");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: githubRedirectUri(),
    state: nonce,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: "",
    allow_signup: "false",
  }).toString();

  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      "Set-Cookie": `${GITHUB_STATE_COOKIE}=${payload}.${sign(payload)}${cookieAttributes(STATE_MAX_AGE)}`,
      "Cache-Control": "no-store",
    },
  });
}

function readCookie(header: string | null, name: string) {
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) {
      return part.slice(index + 1).trim();
    }
  }
  return undefined;
}

export function readGithubState(cookieHeader: string | null, state: string | null) {
  const cookie = readCookie(cookieHeader, GITHUB_STATE_COOKIE);
  if (!cookie || cookie.length > 8192 || !state || state.length > 100) {
    throw new Error("invalid_state");
  }
  const [payload, signature] = cookie.split(".");
  if (!payload || !signature || !sameString(signature, sign(payload))) {
    throw new Error("invalid_state");
  }
  const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as GithubState;
  if (
    typeof data.nonce !== "string" ||
    typeof data.verifier !== "string" ||
    !data.params ||
    typeof data.exp !== "number" ||
    data.exp <= Math.floor(Date.now() / 1000) ||
    !sameString(data.nonce, state)
  ) {
    throw new Error("invalid_state");
  }
  return { verifier: data.verifier, params: data.params };
}

/** Exchanges GitHub's code and checks that the signed-in account is the owner. */
export async function verifyGithubOwner(
  code: string,
  verifier: string,
  request: typeof fetch = fetch,
) {
  const config = getGithubOAuthConfig();
  if (!config) {
    throw new Error("github_not_configured");
  }
  if (!code || code.length > 512) {
    throw new Error("invalid_code");
  }
  const tokenResponse = await request("https://github.com/login/oauth/access_token", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    cache: "no-store",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: githubRedirectUri(),
      code_verifier: verifier,
    }),
  });
  if (!tokenResponse.ok) {
    throw new Error("github_unavailable");
  }
  const token = (await tokenResponse.json()) as { access_token?: unknown; error?: unknown };
  if (typeof token.access_token !== "string" || token.error) {
    throw new Error("invalid_code");
  }
  const userResponse = await request("https://api.github.com/user", {
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    cache: "no-store",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token.access_token}`,
      "User-Agent": "koocuu-weixin-mcp-login",
    },
  });
  if (!userResponse.ok) {
    throw new Error("github_unavailable");
  }
  const user = (await userResponse.json()) as { id?: unknown };
  if (user.id !== config.allowedUserId) {
    throw new Error("not_owner");
  }
}
