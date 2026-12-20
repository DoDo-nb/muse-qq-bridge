# Changelog

## v1.5.0
- 状态页 `/status` 重做：极简白 + 跟随系统深色模式，近 7 天/24 小时图表、接口响应耗时走势、队列等待时长、一键复制状态摘要
- 管理页 `/admin`：密码登录（`ADMIN_PW_HASH` 存 SHA-256 哈希，不存明文），看最近事件、按状态筛选/按内容搜索、导出 CSV、把卡住的处理中放回队列、清空待处理
- `/stats` 增加 `hourly`（24 小时分布）、`oldest_pending_at`（最老待处理时间，可做积压告警）
- 守护进程约定：每 3 分钟检查队列，积压超过 2 分钟自动接管处理，正常时不打扰

## v1.4.0
- 群白名单 `ALLOWED_GROUPS`：只在指定群回复，进了别的群不说话（单聊不受影响）

## v1.3.0
- 紧急消息优先处理（正文含「紧急」或以 ! 开头）
- 状态页近 7 天回复量图表，/stats 增加 daily
- CONTRIBUTING、SECURITY、issue 模板
- QQ 侧：对话历史记忆、发图指令、文件发送指令

## v1.2.0
- 状态页 `/status` 与用量统计 `/stats`（24 小时回复数、平均耗时）
- 长回复自动分段发送，发送失败自动重试一次
- 按钮菜单（keyboard）透传
- 一键部署脚本 `scripts/deploy.sh`
- 富媒体/Markdown/分段/统计测试补齐，README 演示图

## v1.1.0
- Owner whitelist (`ALLOWED_OPENIDS`), strangers dropped
- Atomic claim, no duplicate replies from concurrent pollers
- Markdown replies and media sending (image/video/voice/file) via `/reply`
- Proactive messages (omit `msg_id`)
- Rate limit: max 10 unprocessed messages per sender
- Queue cleanup: done events older than 7 days are deleted
- CI: tests run on every push

## v1.0.0
- QQ -> Cloudflare Worker + D1 queue -> Muse bridge, text chat end to end
