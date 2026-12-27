# 在 Muse 里用 hook 唤醒回复

思路：桥接以队列模式常驻监听，入站消息写入 `.state/inbox.jsonl`；
Muse 的 hook 每 10 秒轮询一次，发现新消息就唤醒 agent，
agent 读消息、生成回复、调用 CLI 发回微信。

## 1. 启动监听（队列模式）

```bash
REPLY_MODE=queue node src/cli.mjs run
```

## 2. Hook 轮询脚本要点

- 记录已读行数 offset，`inbox.jsonl` 行数变多即 wake
- 顺带做 watchdog：`pgrep -f "src/cli.mjs run"` 找不到监听进程时
  用 `nohup` 拉起（注意要在带代理环境变量的 shell 里拉起，
  systemd 服务环境可能没有出网代理，导致 fetch 失败）

## 3. Agent 处理要点

- 读 `inbox.jsonl`，用 `replied.json`（已回复 messageId 数组）去重
- 只回复登录本人（`account.json` 的 `ilinkUserId`）
- 回复：`node src/cli.mjs send <from> <回复文本>`
- 发图/文件：`send-image` / `send-file`
- 不要把 bot_token、context_token 写进日志或回复
