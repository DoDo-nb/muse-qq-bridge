#!/usr/bin/env bash
# 一键部署（在自己电脑上跑，需 Node 18+ 和 Cloudflare 账号）
# 用法: QQ_APP_ID=你的AppID DOMAIN=qq.example.com ./scripts/deploy.sh
set -euo pipefail
: "${QQ_APP_ID:?请设置 QQ_APP_ID}"
: "${DOMAIN:?请设置 DOMAIN，如 qq.example.com（须在你的 Cloudflare 账号下）}"
cd "$(dirname "$0")/.."
npx -y wrangler login
DB_ID=$(npx -y wrangler d1 create qq-bridge 2>/dev/null | grep -oE '[0-9a-f-]{36}' | head -1 || true)
if [ -z "${DB_ID:-}" ]; then
  DB_ID=$(npx -y wrangler d1 list --json | python3 -c "import json,sys;print([d['uuid'] for d in json.load(sys.stdin) if d['name']=='qq-bridge'][0])")
fi
npx -y wrangler d1 execute qq-bridge --remote --file assets/schema.sql
QUEUE_TOKEN=$(openssl rand -hex 24)
cat > wrangler.toml <<TOML
name = "qq-bridge"
main = "assets/worker.js"
compatibility_date = "2025-01-01"
workers_dev = false
routes = [{ pattern = "$DOMAIN", custom_domain = true }]
[vars]
QQ_APP_ID = "$QQ_APP_ID"
ALLOWED_OPENIDS = ""
[[d1_databases]]
binding = "DB"
database_name = "qq-bridge"
database_id = "$DB_ID"
TOML
npx -y wrangler deploy
echo "$QUEUE_TOKEN" | npx -y wrangler secret put QUEUE_TOKEN
echo
echo "部署完成。还剩两步手动操作："
echo "1. 填入 QQ 密钥: npx wrangler secret put QQ_BOT_SECRET"
echo "2. QQ 开放平台把回调改成 Webhook: https://$DOMAIN/webhook 并勾选单聊/群聊事件"
echo "队列令牌（给 Muse 轮询用，妥善保存）: $QUEUE_TOKEN"
