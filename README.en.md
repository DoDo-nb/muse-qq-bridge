# muse-qq-bridge

Chat with your Muse inside QQ, via the official QQ bot platform.

Muse has no native QQ channel. This skill builds a bridge:

```
QQ -> Cloudflare Worker + D1 queue -> Muse polls -> Worker replies to QQ
```

Highlights:

- **The secret never leaves Cloudflare**: the QQ AppSecret lives only in a Worker secret; sending also goes through the Worker
- **Owner whitelist**: `ALLOWED_OPENIDS` — only listed people get replies, everyone else is dropped
- **No lost messages**: D1 queue with atomic claim and timeout redelivery, no duplicate replies
- **Text, Markdown, images, files, voice**: inbound attachments and voice transcripts, outbound media via `/reply`
- **Status & admin pages**: `/status` for health and reply charts; password-protected `/admin` to inspect events, search, export CSV, and unstick the queue
- **Proactive messages**: Muse can message you first (reminders, task reports)
- **No always-on server**: Cloudflare free tier is enough; reply latency is a few seconds

Quick start: create a QQ bot at q.qq.com, get a Cloudflare account with a custom domain (QQ cannot reach `*.workers.dev`), then hand `SKILL.md` to your Muse and ask it to deploy. The only manual steps are pasting the AppSecret into the Worker secret yourself and switching the QQ callback to `https://<your-subdomain>/webhook`.

See `SKILL.md` for the full deployment and troubleshooting guide (Chinese). MIT licensed.
