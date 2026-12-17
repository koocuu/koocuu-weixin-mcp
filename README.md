# koocuu-weixin-mcp

Remote MCP server for managing a WeChat Official Account from AI clients such as Claude, Codex, and ChatGPT.

The project is an independent Next.js app. It can run on Vercel, but WeChat API
IP whitelisting works best from a stable outbound IP. For zero recurring hosting
cost, use the local Windows + Cloudflare Tunnel mode in
[`docs/CLOUDFLARE_TUNNEL.md`](docs/CLOUDFLARE_TUNNEL.md).

## Tencent SCF Production

The production target is a Tencent SCF WebServer image function in Hong Kong,
with a fixed public egress IP for the WeChat API allowlist. GitHub Actions builds
the image and deploys the function; a small Cloudflare Worker keeps
`weixin.koocuu.com` as the public hostname without using a local tunnel.

See [`docs/tencent-scf.md`](docs/tencent-scf.md) for the one-time account setup,
required GitHub secrets, deployment workflow, and cutover checks.

Default public URLs:

- MCP endpoint: `https://weixin.koocuu.com/api/mcp`
- WeChat callback: `https://weixin.koocuu.com/api/wechat/callback`
- Health check: `https://weixin.koocuu.com/api/health`

Claude custom connectors should use the MCP endpoint above. The connector will
open the OAuth authorization page once. With `GITHUB_OAUTH_CLIENT_ID` and
`GITHUB_OAUTH_CLIENT_SECRET` set, that page sends you to GitHub and only the
owner's GitHub account (`GITHUB_ALLOWED_USER_ID`, default koocuu) gets through;
otherwise it asks for `MCP_BEARER_TOKEN`.

## What It Can Do

- Render WeChat-friendly article HTML from Markdown or HTML.
- Upload article images and permanent image materials.
- Create, update, read, list, and delete drafts.
- Read and replace custom menus.
- Create QR code tickets.
- Detect the server outbound IP for WeChat API IP whitelist troubleshooting.
- No publishing: since July 2025 personal and uncertified accounts cannot call the freepublish APIs. The owner publishes in the WeChat app.
- Handle the basic WeChat callback verification flow and optional plain text auto-reply.

The server is designed for a single owner account. OAuth is only used to let MCP
clients obtain a bearer token for this owner-operated server; it is not a
multi-user account system.

## Safety Model

Deletion and menu changes are high-risk operations. There is no publishing tool.

- Risky tools default to `dryRun: true`.
- Risky tools require `confirm: true` and `dryRun: false` to execute.
- There are no publish, mass-send, scheduled-send, published-article or statistics tools.

## Deployment

The WeChat API IP whitelist holds ray-a1 (`168.110.0.195`). Access tokens come from `POST /cgi-bin/stable_token`, which only works from a whitelisted IP, so WeChat calls must leave from ray-a1: run this app there (see `docs/ray-a1.md`), or keep another entry and point `WECHAT_RELAY_URL` at a relay running on ray-a1.

## Environment Variables

Required:

```bash
MCP_BEARER_TOKEN=
WECHAT_APP_ID=
WECHAT_APP_SECRET=
WECHAT_TOKEN=
```

Recommended:

```bash
PUBLIC_BASE_URL=https://weixin.koocuu.com
MCP_ALLOWED_ORIGINS=
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=
```

Optional:

```bash
WECHAT_MESSAGE_MODE=plain
WECHAT_ENCODING_AES_KEY=
WECHAT_AUTO_REPLY_TEXT=
```

Use Upstash Redis on Vercel if you want access tokens to survive serverless cold starts. Without Redis, the server falls back to an in-memory token store.

## Suggested Automation Flow

1. Pick one topic from the topic library.
2. Generate the article outline, body, digest, and cover direction.
3. Upload the cover image as a permanent image material.
4. Upload inline images before placing them in article HTML.
5. Create a draft with `wechat_create_article_draft`.
6. Read the draft back with `wechat_get_draft` for a final sanity check.
7. Stop there. The owner publishes the draft in the WeChat app.

## Local Development

```bash
pnpm install
pnpm dev
```

Verification:

```bash
pnpm typecheck
pnpm lint
pnpm test
```

## Local Tunnel Mode

For a Windows computer that is reliably on during scheduled publishing windows:

```powershell
Copy-Item .env.local.example .env.local
.\scripts\start-local.ps1 -Mode start -Port 3000
```

Then expose `http://127.0.0.1:3000` through Cloudflare Tunnel at
`https://weixin.koocuu.com`. See
[`docs/CLOUDFLARE_TUNNEL.md`](docs/CLOUDFLARE_TUNNEL.md).
