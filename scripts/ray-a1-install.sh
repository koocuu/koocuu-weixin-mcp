#!/usr/bin/env bash
# 在 ray-a1 上一次装好公众号 MCP（直连微信，白名单 IP 168.110.0.195）。
#   bash scripts/ray-a1-install.sh              建镜像、问一次密钥、起容器、自检
#   bash scripts/ray-a1-install.sh --caddy      另外把 weixin.koocuu.com 加进 Caddy 并重载（会先备份、先校验）
#   bash scripts/ray-a1-install.sh --reset      重新输入密钥
#   bash scripts/ray-a1-install.sh --github     只重新填 GitHub 登录（OAuth App 的 Client ID / secret）
# 可重复执行：再跑一次就是更新到最新代码并重启容器。
# 不改代理、Clash、Magpie；密钥只存在 ~/.config/koocuu-weixin-mcp/env（权限 600），不打印到屏幕。
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
NAME="koocuu-weixin-mcp"
DOMAIN="weixin.koocuu.com"
EXPECTED_IP="168.110.0.195"
PORT="${PORT:-9000}"
CONF_DIR="$HOME/.config/$NAME"
ENV_FILE="$CONF_DIR/env"
WITH_CADDY=0
RESET=0
ASK_GITHUB=0
for arg in "$@"; do
  case "$arg" in
    --caddy) WITH_CADDY=1 ;;
    --reset) RESET=1 ;;
    --github) ASK_GITHUB=1 ;;
    *) echo "不认识的参数 $arg" >&2; exit 1 ;;
  esac
done

say() { printf '\n== %s\n' "$*"; }
env_get() { grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true; }
has_key() { grep -qE "^$1=" "$ENV_FILE" 2>/dev/null; }

say "1. 更新代码"
if git -C "$REPO" rev-parse --git-dir >/dev/null 2>&1; then
  git -C "$REPO" pull --ff-only || echo "（git pull 没成功，用本地现有代码继续）"
fi
git -C "$REPO" log --oneline -1 2>/dev/null || true

say "2. 出网检查（只看不改）"
EGRESS="$(curl -s --max-time 8 --noproxy '*' https://api.ipify.org || true)"
echo "本机出口 IP：${EGRESS:-查不到}（白名单里是 $EXPECTED_IP）"
if [[ -n "$EGRESS" && "$EGRESS" != "$EXPECTED_IP" ]]; then
  echo "!! 出口 IP 和白名单不一致，微信会拒绝取令牌。先查是不是开了全局代理。"
fi
TUN="$(ip -o link show 2>/dev/null | awk -F': ' '{print $2}' | grep -iE 'tun|clash|meta|mihomo|magpie' | grep -v '^tailscale' | tr '\n' ' ' || true)"
[[ -n "$TUN" ]] && echo "有疑似代理 TUN 网卡：$TUN（容器的流量可能被它带走，以第 6 步结果为准）"

say "3. 密钥"
mkdir -p "$CONF_DIR"; chmod 700 "$CONF_DIR"
touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
ask() {
  local key="$1" prompt="$2" secret="${3:-}" current value
  current="$(env_get "$key")"
  if [[ -n "$current" && $RESET -eq 0 ]]; then return; fi
  value=""
  if [[ -n "$secret" ]]; then read -r -s -p "$prompt: " value || true; echo; else read -r -p "$prompt: " value || true; fi
  printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE.new"
}
set_default() {
  local key="$1" value="$2"
  [[ -n "$(env_get "$key")" ]] || printf '%s=%s\n' "$key" "$value" >> "$ENV_FILE.new"
}
( umask 077; : > "$ENV_FILE.new" )
# 已经跑过 ai-yuangong 的 tools/wechat/install.sh 的话，直接借用那里的 AppID/AppSecret
YG="$HOME/.config/ai-yuangong/wechat.env"
if [[ -f "$YG" && -z "$(env_get WECHAT_APP_ID)" && $RESET -eq 0 ]]; then
  YG_ID="$(grep -E '^WECHAT_ACCOUNT_lengjiao_APP_ID=' "$YG" | cut -d= -f2- || true)"
  YG_SECRET="$(grep -E '^WECHAT_ACCOUNT_lengjiao_APP_SECRET=' "$YG" | cut -d= -f2- || true)"
  if [[ -n "$YG_ID" && -n "$YG_SECRET" ]]; then
    printf 'WECHAT_APP_ID=%s\nWECHAT_APP_SECRET=%s\n' "$YG_ID" "$YG_SECRET" >> "$ENV_FILE.new"
    echo "AppID/AppSecret 借用了 $YG 里的棱角计划"
  fi
  unset YG_ID YG_SECRET
fi
if ! grep -q '^WECHAT_APP_ID=' "$ENV_FILE.new" && [[ -z "$(env_get WECHAT_APP_ID)" || -z "$(env_get WECHAT_APP_SECRET)" || $RESET -eq 1 ]]; then
  echo "AppID / AppSecret：旧 Vercel 项目 $NAME 的环境变量里有；或在微信开发者平台该账号页查看 AppID、重置 AppSecret。"
  ask WECHAT_APP_ID "AppID（wx 开头）"
  ask WECHAT_APP_SECRET "AppSecret（输入时不显示）" secret
fi
# MCP_BEARER_TOKEN 只给服务器自己用（签授权码、做访问令牌），不用人记，没有就生成
if [[ -z "$(env_get MCP_BEARER_TOKEN)" ]]; then
  printf 'MCP_BEARER_TOKEN=%s\n' "$(openssl rand -hex 24)" >> "$ENV_FILE.new"
fi
if ! has_key GITHUB_OAUTH_CLIENT_ID || [[ $RESET -eq 1 || $ASK_GITHUB -eq 1 ]]; then
  echo "连接器用 GitHub 登录：在 https://github.com/settings/applications/new 新建一个 OAuth App，"
  echo "  Application name: Koocuu Weixin MCP"
  echo "  Homepage URL: https://$DOMAIN"
  echo "  Authorization callback URL: https://$DOMAIN/api/auth/github/callback"
  echo "建好后把 Client ID 和新生成的 Client secret 填下面。两个都留空就还用口令页。"
  GH_ID=""; read -r -p "GitHub Client ID: " GH_ID || true
  GH_SECRET=""; read -r -s -p "GitHub Client secret（输入时不显示）: " GH_SECRET || true; echo
  printf 'GITHUB_OAUTH_CLIENT_ID=%s\nGITHUB_OAUTH_CLIENT_SECRET=%s\n' "$GH_ID" "$GH_SECRET" >> "$ENV_FILE.new"
  unset GH_ID GH_SECRET
fi
if ! has_key WECHAT_TOKEN || [[ $RESET -eq 1 ]]; then
  echo "WECHAT_TOKEN 是公众号后台「服务器配置」里的令牌，只有用消息回调才需要，没有就直接回车。"
  WTOKEN=""; read -r -s -p "WECHAT_TOKEN（可空）: " WTOKEN || true; echo
  printf 'WECHAT_TOKEN=%s\n' "$WTOKEN" >> "$ENV_FILE.new"
fi
set_default PUBLIC_BASE_URL "https://$DOMAIN"
set_default WECHAT_MESSAGE_MODE plain
# 合并：新写的键覆盖旧值；不写 WECHAT_RELAY_URL（直连）
( umask 077
  NEWKEYS="$(cut -d= -f1 "$ENV_FILE.new" | sort -u | paste -sd'|' -)"
  { if [[ -n "$NEWKEYS" ]]; then grep -vE "^($NEWKEYS)=" "$ENV_FILE" || true; else cat "$ENV_FILE"; fi
    cat "$ENV_FILE.new"; } | grep -v '^WECHAT_RELAY_URL=' > "$ENV_FILE.tmp"
  mv "$ENV_FILE.tmp" "$ENV_FILE"; rm -f "$ENV_FILE.new" )
chmod 600 "$ENV_FILE"
for key in WECHAT_APP_ID WECHAT_APP_SECRET MCP_BEARER_TOKEN; do
  [[ -n "$(env_get "$key")" ]] || { echo "缺 $key，重跑并填上" >&2; exit 1; }
done
echo "已存到 $ENV_FILE（权限 600）"

say "4. 建镜像（第一次要几分钟）"
docker build -t "$NAME" "$REPO"

say "5. 起容器（只听本机 127.0.0.1:$PORT）"
if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$PORT\$" && ! docker ps --format '{{.Names}}' | grep -qx "$NAME"; then
  echo "端口 $PORT 已被别的程序占用，换一个：PORT=9010 bash scripts/ray-a1-install.sh" >&2; exit 1
fi
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" --restart unless-stopped \
  --env-file "$ENV_FILE" -p "127.0.0.1:$PORT:9000" "$NAME" >/dev/null
for _ in $(seq 1 30); do
  curl -sf --noproxy '*' "http://127.0.0.1:$PORT/api/health" >/dev/null && break
  sleep 1
done
curl -sf --noproxy '*' "http://127.0.0.1:$PORT/api/health" || { echo "容器没起来："; docker logs --tail 40 "$NAME"; exit 1; }
echo

say "6. 自检：从容器里取令牌、读草稿箱"
BEARER_NOW="$(env_get MCP_BEARER_TOKEN)"
mcp() {
  curl -s --noproxy '*' "http://127.0.0.1:$PORT/api/mcp" \
    -H "Authorization: Bearer $BEARER_NOW" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' -d "$1"
}
mcp '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"install","version":"1"}}}' >/dev/null
IPOUT="$(mcp '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wechat_get_outbound_ip","arguments":{}}}')"
DRAFTS="$(mcp '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"wechat_list_drafts","arguments":{"offset":0,"count":1,"noContent":true}}}')"
unset BEARER_NOW
SEEN_IP="$(printf '%s' "$IPOUT" | grep -oE '([0-9]{1,3}\.){3}[0-9]{1,3}' | head -1 || true)"
echo "容器出口 IP：${SEEN_IP:-查不到}"
if printf '%s' "$DRAFTS" | grep -q '"isError":true'; then
  echo "读草稿箱失败："; printf '%s\n' "$DRAFTS" | head -c 800; echo
  if printf '%s' "$DRAFTS" | grep -qE '40164|61004'; then
    echo "微信说 IP 不在白名单。白名单要有：${SEEN_IP:-$EXPECTED_IP}"
  fi
  WECHAT_OK=0
else
  echo "读草稿箱成功"; WECHAT_OK=1
fi

LOGIN_TO="$(curl -s -o /dev/null -w '%{redirect_url}' "http://127.0.0.1:$PORT/authorize?response_type=code&client_id=selftest&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback" || true)"
case "$LOGIN_TO" in
  https://github.com/login/oauth/authorize*) echo "授权页会跳到 GitHub 登录" ;;
  *) echo "授权页是口令页（没配 GitHub 登录）" ;;
esac

if (( WITH_CADDY == 1 )); then
  say "7. Caddy：加 $DOMAIN"
  CADDYFILE="${CADDYFILE:-/etc/caddy/Caddyfile}"
  if [[ ! -f "$CADDYFILE" ]]; then
    echo "没找到 $CADDYFILE，用 CADDYFILE=路径 再跑，或手动加下面这段。"
  elif grep -q "^$DOMAIN" "$CADDYFILE"; then
    echo "$CADDYFILE 里已经有 $DOMAIN，不动。"
  else
    BACKUP="$CADDYFILE.bak-$(date +%Y%m%d%H%M%S)"
    sudo cp "$CADDYFILE" "$BACKUP"
    printf '\n%s {\n\treverse_proxy 127.0.0.1:%s\n}\n' "$DOMAIN" "$PORT" | sudo tee -a "$CADDYFILE" >/dev/null
    if sudo caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then
      sudo systemctl reload caddy && echo "Caddy 已重载（备份：$BACKUP）"
    else
      sudo cp "$BACKUP" "$CADDYFILE"; echo "Caddy 校验没过，已还原，Caddy 没动。"
    fi
  fi
fi

say "结果"
echo "WEIXIN_MCP_LOCAL=ok  WECHAT=$([[ $WECHAT_OK == 1 ]] && echo ok || echo failed)  IP=${SEEN_IP:-unknown}"
if [[ -n "$(env_get GITHUB_OAUTH_CLIENT_ID)" && -n "$(env_get GITHUB_OAUTH_CLIENT_SECRET)" ]]; then
  echo "连接器登录：GitHub（只放行 koocuu 这个账号）。在 Claude 里重新连接公众号连接器，会跳到 GitHub 点一下授权。"
else
  echo "连接器登录：口令页。要改成 GitHub 登录，重跑：bash $REPO/scripts/ray-a1-install.sh --github"
fi
cat <<EOF
还差（如果还没做）：
  - DNS：$DOMAIN 改成 A 记录 $EXPECTED_IP，灰云
  - Caddy：$DOMAIN { reverse_proxy 127.0.0.1:$PORT }（或加 --caddy 重跑本脚本）
  - 然后在 Claude 里重新连接公众号连接器：https://$DOMAIN/api/mcp
EOF
