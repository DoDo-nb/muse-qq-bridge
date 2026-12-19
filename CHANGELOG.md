# Changelog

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
