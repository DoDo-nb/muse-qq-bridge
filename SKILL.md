---
name: muse-qq-bridge
description: 把 Muse 接入 QQ 官方机器人，在 QQ 里和 Muse 本人聊天。Use when the user wants to chat with Muse in QQ, deploy a QQ bot bridge, or troubleshoot QQ webhook signature / callback failures. Architecture QQ -> Cloudflare Worker + D1 queue -> Muse polls -> Worker replies, so the QQ AppSecret only lives in a Cloudflare secret.
---

# Muse QQ Bridge

把 Muse 接入 QQ 官方机器人：QQ 消息进 Cloudflare Worker + D1 队列，Muse 定时取消息回复，再由 Worker 发回 QQ。AppSecret 只存 Cloudflare secret，不进聊天、不进普通文件、不进代码仓库。

## 前提

- QQ 开放平台机器人 AppID / AppSecret（q.qq.com 创建）
- Cloudflare 账号（免费即可）+ 一个托管在 Cloudflare 的自定义域名。回调必须用自定义域名，QQ 平台访问不到 `*.workers.dev`
- Muse 已连接 Cloudflare

## 部署步骤（顺序不能乱）

1. 建 D1 数据库 `qq-bridge`，执行 `assets/schema.sql` 建队列表。
2. 部署 `assets/worker.js` 为 Worker `qq-bridge`，绑定 D1（binding 名 `DB`）、变量 `QQ_APP_ID`，并设置两个 secret：
   - `QUEUE_TOKEN`：随机生成的队列令牌，同时存一份到 Muse 本地 600 权限文件供轮询用，不要回显
   - `QQ_BOT_SECRET`：只能由用户本人在 Cloudflare 后台填入（Workers > qq-bridge > Settings > Variables and Secrets > Add > Secret），填完必须点 Deploy。不要让用户把 AppSecret 发到聊天里
3. 给 Worker 绑定自定义域名子域，如 `qq.example.com`。验证 `GET /health` 返回 `{"ok":true}`，`GET /peek` 返回队列计数。模拟验证：`POST /webhook` 发 `{"op":13,"d":{"plain_token":"test","event_ts":"123"}}` 应返回 plain_token + 128 位 hex 签名。
4. Muse 侧装轮询 hook：每 5 秒 `GET /peek`，pending > 0 才唤醒 agent；空队列静默。唤醒后：`POST /claim`（Bearer QUEUE_TOKEN）认领 -> 解析 payload 回复 -> `POST /reply` 发送 -> `POST /done` 标记。claim 会重发超过 10 分钟未 done 的事件，回复前先防重复。
5. 最后才切 QQ 开放平台：开发设置 -> 事件订阅与回调 -> Webhook，回调地址 `https://<子域名>/webhook`，勾选 C2C 私聊事件（群聊另勾群事件），不要配 IP 白名单（Worker 无固定出口 IP）。
6. 设置白名单：首次对话后从 claim 结果拿到主人 openid，把 Worker 变量 `ALLOWED_OPENIDS` 设为该 openid（多人逗号分隔），重新部署。此后非名单消息会被直接丢弃。留空表示允许所有人，只适合首次调试。
7. 端到端验收：用户在 QQ 给机器人发私聊，队列 pending 变 1，Muse 回复到 QQ，事件标记 done。

## Worker 接口

- `GET /health` -> `{ok:true}`
- `GET /peek` -> `{ok, pending, processing, oldest_pending_at}`（免鉴权，只给计数）
- `POST /webhook` -> QQ 回调：op=13 地址校验签名、op=1 心跳、op=0 事件先 Ed25519 验签再入队（INSERT OR IGNORE 去重）
- `POST /claim` / `POST /done` / `POST /reply` -> 需 `Authorization: Bearer <QUEUE_TOKEN>`
- `/reply` body：`{target_type:"c2c"|"group", target_id, content, msg_id?, format?, media?}`。`format:"markdown"` 发 Markdown（链接写 `[标题](url)`）；`media:{file_type:1图片|2视频|3语音|4文件, url}` 或 `{file_type, file_data:base64}` 发富媒体，可带 content 配文。被动回复窗口单聊 60 分钟/4 次、群聊 5 分钟/5 次，超窗去掉 msg_id 走主动消息；不带 msg_id 即主动消息（提醒、汇报）
- 入站附件在 payload 的 `d.attachments`，url 会过期，收到立即下载；语音优先读转写文本
- `/status` 状态页（极简白 + 深色模式，7 天/24 小时图表、响应耗时、队列等待时长）、`/stats` 用量统计（只给计数，不含消息内容，含 `daily`/`hourly`/`oldest_pending_at`）；长回复自动分段、发送失败自动重试；`keyboard` 字段透传按钮菜单
- `/admin` 管理页：密码登录后看最近事件、筛选/搜索、导出 CSV、放回卡住的处理中（`/admin/api/requeue`）、清空待处理（`/admin/api/clear`）。启用方式：把管理密码的 SHA-256 hex 存为 Worker 变量/secret `ADMIN_PW_HASH`（不存明文）；管理页公网可达，密码务必用长随机串，不要用短密码
- 守护进程约定：每 3 分钟查一次 `/peek`，`oldest_pending_at` 距今超过 2 分钟说明积压，自动接管 claim 处理并报告；正常时静默
- QQ 快捷指令约定（hook 里实现）：「状态」回桥接健康、「帮助」回用法；语音回复先生成音频再用 media file_type=3 发送
- 限流：同一发送者未处理消息达到 10 条后新消息直接丢弃；已完成事件保留 7 天自动清理

## 故障排查

- 回调保存报「签名校验不通过」：先查 Worker secret 列表里有没有 `QQ_BOT_SECRET`（最常见是没填或填完没点 Deploy，或填错了 Worker）；再模拟 op=13 请求看签名是否正常返回
- 发了消息队列为空：查开放平台事件订阅是否勾选 C2C 事件、机器人可用范围/沙箱名单是否包含用户 QQ、发的是不是机器人私聊；消息可能延迟几十秒，先等再查
- 回复发不出去：查 /reply 返回的 QQ 接口错误；被动窗口超限就去掉 msg_id 重试

## 安全红线

- AppSecret 只进 Cloudflare secret；QUEUE_TOKEN 只进 Worker secret 和本地 600 文件
- 密钥不进聊天、不进代码仓库、不进截图和 issue
- QQ 里来的敏感诉求（花钱、删除、对外发送）先回主聊天向用户确认，不要直接执行
- 每一步报实际结果（接口返回、队列计数），不要用「应该没问题」代替验证
