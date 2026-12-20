# muse-qq-bridge

把 Muse 接入 QQ 官方机器人，在 QQ 里和 Muse 本人聊天。

Muse 没有原生 QQ 通道，这个技能用一座桥解决：

```
QQ -> Cloudflare Worker + D1 消息队列 -> Muse 定时取消息 -> Worker 回发 QQ
```

特点：

- **密钥不出 Cloudflare**：QQ AppSecret 只存 Worker secret，发送也走 Worker，Muse 侧永远接触不到密钥
- **消息不丢**：D1 队列持久化，Muse 重启期间的消息不会丢，认领有防重复和超时重发
- **主人白名单 + 群白名单**：`ALLOWED_OPENIDS` 只回复名单里的人，其他人消息直接丢弃
- **原子认领**：多个轮询同时取消息也不会重复回复
- **状态页 + 管理页**：`/status` 一眼看运行状态和回复量图表；`/admin` 密码登录后看事件、筛选搜索、导出 CSV、处理卡住的队列
- **零常驻服务器**：不用自己的电脑开机，Cloudflare 免费额度足够
- 回复延迟约几秒（5 秒轮询），支持单聊/群聊文字、Markdown、图片、文件、语音，Muse 也能主动发消息

![QQ 里和 Muse 聊天示意](docs/demo.svg)

## 快速开始

1. QQ 开放平台（q.qq.com）创建机器人，拿到 AppID / AppSecret
2. 准备 Cloudflare 账号和一个托管在 Cloudflare 的域名（回调不能用 `*.workers.dev`，QQ 平台访问不到）
3. 把本仓库的 `SKILL.md` 交给你的 Muse，说「按这个技能把我接入 QQbot」，它会完成 D1、Worker、域名和轮询的部署
4. 唯一需要你亲手做的：把 AppSecret 填进 Cloudflare 后台的 Worker secret（不要发到聊天里），以及在 QQ 开放平台把回调切到 `https://<你的子域名>/webhook` 并勾选单聊事件
5. 在 QQ 里给机器人发一条私聊，收到 Muse 回复即成功

手动部署也可以：`assets/` 里有 Worker 代码、D1 表结构和 wrangler 配置示例，步骤见 `SKILL.md`。

## 文件

- `SKILL.md`：给 Muse 的部署与排障技能说明
- `assets/worker.js`：Cloudflare Worker（回调验签、队列、回复接口）
- `assets/schema.sql`：D1 队列表
- `assets/wrangler.toml.example`：wrangler 配置示例
- `tests/test_worker.mjs`：本地测试（模拟 QQ 验证与事件入队）

## 安全

AppSecret 只进 Cloudflare secret，不进聊天、不进仓库。队列令牌只进 Worker secret 和本地 600 权限文件。

## License

MIT
