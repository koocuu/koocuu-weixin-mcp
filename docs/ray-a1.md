# ray-a1 部署（当前方案，2026-12-16 起）

微信 API 白名单里现在是 **ray-a1 的公网 IP `168.110.0.195`**（Oracle 东京）。
白名单只认「换令牌」那一步的来源 IP，所以 **`/cgi-bin/stable_token` 必须从 ray-a1 发出**，否则微信回 40164 / 61004。

Vercel 的出口 IP 不固定，不在白名单里：MCP 若只跑在 Vercel、又不配中继，一定换不到令牌。

## 两种接法

### A. MCP 整个跑在 ray-a1（推荐）

```text
Claude ──https──▶ weixin.koocuu.com（DNS 灰云 → 168.110.0.195）
                     └─ Caddy ─▶ 127.0.0.1:9000（本仓库 Docker）──直连──▶ 微信 API
```

- 不设 `WECHAT_RELAY_URL`，请求从 ray-a1 直接出去，微信看到的就是 `168.110.0.195`。
- Vercel 项目保持暂停，不再吃 Vercel CPU。
- 需要：ray-a1 上跑容器 + Caddy 加一段站点；Cloudflare 把 `weixin` 从 Vercel 的 CNAME 改成 A 记录 `168.110.0.195`（灰云）。
- Claude 连接器地址不变（`https://weixin.koocuu.com/api/mcp`），切过去后要重新授权一次。

### B. 入口留在 Vercel，ray-a1 只做中继

```text
Claude ─▶ Vercel（MCP）──WECHAT_RELAY_URL──▶ ray-a1 /api/wechat-relay ──▶ 微信 API
```

- ray-a1 跑同一个容器，只用它的 `/api/wechat-relay`；Vercel 设 `WECHAT_RELAY_URL=https://<ray-a1 上的中继域名>`。
- 需要恢复 Vercel 项目（会吃 Vercel CPU），还要给中继单独一个对外地址。

## A 的步骤（在 ray-a1 上）

一条命令（第一次会问 AppID、AppSecret，以及 GitHub 登录用的 OAuth App 的 Client ID / secret；secret 输入时不显示）：

```bash
cd ~ && (git clone https://github.com/koocuu/koocuu-weixin-mcp 2>/dev/null || git -C koocuu-weixin-mcp pull --ff-only) && bash ~/koocuu-weixin-mcp/scripts/ray-a1-install.sh --caddy
```

脚本做的事：拉代码 → 查出口 IP 是不是 `168.110.0.195` → 把密钥写进 `~/.config/koocuu-weixin-mcp/env`（600，以前跑过 ai-yuangong 的 `wechat.env` 会直接复用 AppID/Secret）→ 构建镜像 → 起容器（只听 `127.0.0.1:9000`，开机自启）→ 自测换令牌、读一条草稿 → 带 `--caddy` 时追加下面的 Caddy 站点并校验、重载，失败自动还原。重跑不会重复提问；`--reset` 全部重问，`--github` 只重填 GitHub 登录。不带 `--caddy` 就只起容器，Caddy 交给运维。

GitHub 登录：先在 https://github.com/settings/applications/new 建一个 OAuth App，回调地址填 `https://weixin.koocuu.com/api/auth/github/callback`。配好后 Claude 连接器的授权页会跳到 GitHub，只放行 koocuu 这个账号，不用再粘口令。

手动做法（等价）：

```bash
docker build -t koocuu-weixin-mcp ~/koocuu-weixin-mcp
docker run -d --name koocuu-weixin-mcp --restart unless-stopped \
  --env-file ~/.config/koocuu-weixin-mcp/env \
  -p 127.0.0.1:9000:9000 koocuu-weixin-mcp
```

还要把 `weixin.koocuu.com` 在 Cloudflare 改成 A 记录 `168.110.0.195`（灰云），Caddy 才能签证书。

Caddy 站点（改 Caddy 归服务器运维）：

```
weixin.koocuu.com {
  reverse_proxy 127.0.0.1:9000
}
```

验收：

1. `curl -s https://weixin.koocuu.com/api/health` 正常。
2. 调 `wechat_get_outbound_ip`，返回 `168.110.0.195`。
3. 调 `wechat_list_drafts`，能读到草稿箱（说明令牌换到了）。

ray-a1 上如果开了 Clash / Magpie 这类 TUN 全局代理，去微信的流量可能被带走，微信看到的就不是 `168.110.0.195`。以第 2 步返回为准。

## 腾讯云中继

旧的 SCF 广州中继（`docs/tencent-scf.md`）先保留不删，等 ray-a1 跑通再处理。
