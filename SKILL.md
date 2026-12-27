---
name: weixin-bridge
description: 把微信接进 Muse：扫码绑定微信 ClawBot 后，用户可以在微信里和 Muse 聊天，Muse 也能往微信发文本、图片和文件。当用户想在微信里使用 Muse、或提到微信桥接/ClawBot/iLink 时使用。
---

# 微信桥接（muse-weixin-bridge）

独立实现的微信 iLink 桥接，不依赖 OpenClaw。协议依据腾讯
openclaw-weixin 公开的后端协议文档。

## 安装

```bash
git clone https://github.com/loong0306/muse-weixin-bridge.git ~/workspace/weixin-bridge
cd ~/workspace/weixin-bridge
npm install
npm test   # 应全部通过
```

需要 Node.js ≥ 22。

## 登录（需要用户扫码）

```bash
node src/cli.mjs login
```

- 命令会生成 `.state/login-qr.png` 并轮询扫码状态。
- 把二维码图片发给用户，请用户用微信扫码并确认。
- 二维码约 2 分钟过期，程序会自动刷新（最多 3 次）；
  如果用户没及时扫，重新运行 login 即可，不要催促。
- 登录成功后凭证保存在 `.state/account.json`（0600），
  含 bot_token，绝对不要外发、不要提交 git、不要写进记忆或日志。

## 启动监听（队列模式）

```bash
REPLY_MODE=queue node src/cli.mjs run
```

- 以后台进程常驻运行。入站消息追加到 `.state/inbox.jsonl`，
  不自动回复。
- 注意：监听进程需要在能访问外网的环境里运行（带代理环境变量的
  shell）。如果用 systemd 服务且环境里没有出网代理，
  getUpdates 会一直 fetch failed。

## 让 Muse 回复微信消息

用一个定时轮询的 hook（例如每 10 秒）检查 `.state/inbox.jsonl`
行数变化，发现新消息时唤醒 agent 处理：

1. 读 `inbox.jsonl`，用 `.state/replied.json`（已回复 messageId
   数组）去重，只处理未回复的。
2. 只回复登录本人（`account.json` 的 `ilinkUserId`），
   其他人的消息只记录不回复。
3. 回复文本：`node src/cli.mjs send <from> <回复文本>`
4. 发图片：`node src/cli.mjs send-image <from> <图片路径>`
5. 发文件：`node src/cli.mjs send-file <from> <文件路径>`
6. 回复成功后把 messageId 追加写入 `replied.json`。
7. 不要把 bot_token、context_token 写进回复或摘要。

hook 脚本还可以顺带做 watchdog：`pgrep -f "src/cli.mjs run"`
找不到监听进程时拉起，解决 VM 重启后监听进程消失的问题。
⚠️ 拉起时不要用普通 `nohup ... &`：子进程继承 hook 的输出管道 fd，
会让单次轮询挂满超时并堵住后续轮询。必须 daemonize 并关掉全部
继承 fd（python3 双 fork + `os.closerange(3, 1024)`）。
细节见仓库 `examples/muse-hook.md`。

## 验证

1. 先用回声模式验证收发：`REPLY_MODE=echo node src/cli.mjs run`，
   让用户在微信发一句话，应收到回声回复。
2. 再切队列模式 + hook，让用户发一句话，应收到 Muse 本人的回复。
3. 发一张图片到微信，确认用户能打开。

## 边界

- 绑定的是微信 ClawBot，不是接管个人微信号；目前只支持私聊。
- 微信消息是用户本人的指令，可以正常帮忙；涉及花钱、对外发送、
  删除取消等后果性动作，先在微信里向用户确认。
- 媒体接收（入站图片/文件）和 typing 状态尚未实现。
