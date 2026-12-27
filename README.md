# muse-weixin-bridge

把微信接进 Muse 的独立桥接：扫码绑定微信 ClawBot 后，你可以在微信里
直接和你的 Muse（小布丁）聊天，Muse 也能往微信发文本、图片和文件。

不依赖 OpenClaw 或其插件。协议依据腾讯
[Tencent/openclaw-weixin](https://github.com/Tencent/openclaw-weixin)
公开的 iLink 后端协议文档（MIT），代码为独立实现。

> 非官方项目，与腾讯、Meta 无关。扫码绑定的是微信 ClawBot，
> 不是接管你的个人微信号。目前只支持私聊。

## 功能

- ✅ 二维码登录（生成 PNG，微信扫码确认，含过期刷新、重定向、PIN）
- ✅ 长轮询收消息（getUpdates，游标持久化、消息去重）
- ✅ 发文本（带 context_token 回复）
- ✅ 发图片 / 发文件（getuploadurl → AES-128-ECB 加密 → 微信 CDN →
  image_item / file_item）
- ✅ 只处理登录本人的消息，其他人消息只记录不回复
- ✅ 队列模式：入站消息写入 `.state/inbox.jsonl`，由外部 agent
  （如 Muse 的 hook）唤醒处理后再通过 CLI 回复
- 🚧 媒体接收（入站图片/文件下载解密）、typing 状态

## 快速开始

需要 Node.js ≥ 22。

```bash
npm install
node src/cli.mjs login     # 生成 .state/login-qr.png，用微信扫码确认
node src/cli.mjs run       # 长轮询监听
node src/cli.mjs status
```

发送消息（userId 从 `.state/account.json` 的 `ilinkUserId` 读取）：

```bash
node src/cli.mjs send <userId> 你好
node src/cli.mjs send-image <userId> ./photo.jpg
node src/cli.mjs send-file <userId> ./report.pdf
```

## 两种回复模式

`run` 命令由环境变量 `REPLY_MODE` 控制：

| 模式 | 行为 |
| --- | --- |
| `echo`（默认） | 回声测试：收到文本原样回一句，验证收发闭环 |
| `queue` | 只把入站消息追加到 `.state/inbox.jsonl`，不自动回复 |

队列模式是给 agent 用的：外部进程轮询 `inbox.jsonl`，发现新消息后
生成回复，再调用 `node src/cli.mjs send <from> <回复>` 发回微信。
在 Muse 里可以用一个 10 秒轮询的 hook 实现唤醒，
示例见 [`examples/muse-hook.md`](examples/muse-hook.md)。

## 状态文件（.state/，勿提交 git）

| 文件 | 内容 |
| --- | --- |
| `account.json` | 登录凭证（含 bot_token，权限 0600） |
| `sync.json` | getUpdates 游标 + 每个用户的最新 context_token |
| `inbox.jsonl` | 入站消息记录（含 context_token） |
| `login-qr.png` | 登录二维码（登录后可删） |

⚠️ `.state/` 里有能冒充你的 bot 发消息的凭证，绝对不要外发、
不要提交到 git。`.gitignore` 已默认忽略它。

## 协议要点（踩过的坑）

- `channel_version` 必须以 openclaw-weixin 三段版本打头、自有版本放
  后缀，如 `3.0.1/muse-weixin-bridge-0.1.0`，否则后台识别失败。
- `bot_agent` 是 UA 风格自报标识，只用于日志归因。
- `message_id` 等是 uint64，JSON 解析前要引用为字符串防精度丢失。
- 发图片/文件时 `media.aes_key` 是 `base64(ASCII hex key)`，
  不是 `base64(原始 key 字节)`。
- getUpdates 返回 -14 表示会话失效，需要重新登录。

## 测试

```bash
npm test
```

## License

[MIT](LICENSE)
