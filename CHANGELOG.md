# Changelog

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
