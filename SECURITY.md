# 安全说明

- QQ AppSecret 只存 Cloudflare Worker secret，永远不要写进代码、仓库或聊天
- 队列令牌（QUEUE_TOKEN）等同密码，泄露后立即轮换：重新生成并 `wrangler secret put QUEUE_TOKEN`
- 建议设置 `ALLOWED_OPENIDS` 主人白名单，只让指定的人能触发回复
- 发现安全问题请开 issue（不要附带真实密钥）
