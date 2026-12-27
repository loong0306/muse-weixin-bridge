<div align="center">

# muse-weixin-bridge

**把微信接进 Muse —— 在微信里和你的 AI 聊天**

[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

</div>

扫码绑定微信 ClawBot 后，你的 Muse 就住进了微信：

- 💬 在微信里直接和 Muse 对话，不用切换 App
- 🖼️ Muse 可以往微信发图片和文件，处理完的结果随手转发
- 🔌 独立实现，不依赖任何插件框架，一个 Node 进程搞定

## 让你的 Muse 安装

把这个仓库链接发给你的 Muse，说一句「帮我把微信接进来」就行。
仓库根目录的 [SKILL.md](SKILL.md) 是写给 Muse 看的安装与运维
指南，它会自己完成克隆、安装、生成登录二维码、启动监听和
配置消息唤醒，你只需要扫码确认。

## 快速开始

需要 Node.js ≥ 22。

```bash
git clone https://github.com/loong0306/muse-weixin-bridge.git
cd muse-weixin-bridge
npm install

node src/cli.mjs login   # 生成二维码图片，用微信扫码确认
node src/cli.mjs run     # 开始监听
```

登录二维码保存在 `.state/login-qr.png`。绑定的是微信 ClawBot，
不是接管你的个人微信号。

## 用法

```bash
node src/cli.mjs login                     # 扫码登录
node src/cli.mjs run                       # 长轮询监听
node src/cli.mjs status                    # 查看登录状态
node src/cli.mjs send <userId> <文本>       # 发文本
node src/cli.mjs send-image <userId> <路径> # 发图片
node src/cli.mjs send-file <userId> <路径>  # 发文件
```

`userId` 是登录后 `.state/account.json` 里的 `ilinkUserId`。

## 回复模式

监听进程由环境变量 `REPLY_MODE` 控制：

| 模式 | 行为 |
| --- | --- |
| `echo`（默认） | 回声测试，验证收发闭环 |
| `queue` | 入站消息写入 `.state/inbox.jsonl`，由外部 agent 处理后通过 CLI 回复 |

`queue` 模式是为 agent 设计的：外部进程轮询 `inbox.jsonl`，
发现新消息后生成回复，再调用 `send` 发回微信。
在 Muse 中用 hook 实现唤醒的示例见
[examples/muse-hook.md](examples/muse-hook.md)。

## 工作原理

```
微信 ClawBot ──iLink 长轮询──▶ bridge ──inbox.jsonl──▶ Muse
     ▲                                                    │
     └──────────── send / send-image / send-file ◀────────┘
```

- 收消息：`getUpdates` 长轮询，游标持久化，消息去重，
  只处理登录本人的消息
- 发文本：`sendMessage`，携带入站消息的 `context_token`
- 发图片/文件：`getUploadUrl` 取上传地址 → AES-128-ECB 加密 →
  上传微信 CDN → `sendMessage` 发送 `image_item` / `file_item`

协议依据腾讯 [openclaw-weixin](https://github.com/Tencent/openclaw-weixin)
公开的 iLink 后端协议文档独立实现。

## 状态文件

运行时状态在 `.state/` 目录（已 gitignore）：

| 文件 | 内容 |
| --- | --- |
| `account.json` | 登录凭证（0600） |
| `sync.json` | 轮询游标与 context_token |
| `inbox.jsonl` | 入站消息记录 |

请妥善保管 `.state/`，不要提交到 git 或分享给他人。

## Roadmap

- [ ] 媒体接收（入站图片/文件下载解密）
- [x] typing 状态（收到消息立即显示「正在输入」）
- [ ] 语音消息

## 开发

```bash
npm test
```

欢迎 Issue 和 PR。

## License

[MIT](LICENSE)
