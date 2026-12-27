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
- 顺带做 watchdog：`pgrep -f "src/cli.mjs run"` 找不到监听进程时拉起
  （注意要在带代理环境变量的 shell 里拉起，systemd 服务环境可能
  没有出网代理，导致 fetch 失败）
- ⚠️ 不要用普通 `nohup ... &` 拉起：子进程会继承 hook 的输出管道
  fd，hook 执行器会一直等管道关闭，单次轮询挂满超时（实测 600 秒）
  并堵住后续所有轮询，微信回复随之延迟数分钟。必须 daemonize 并
  关掉全部继承 fd，例如用 python3 双 fork + `os.closerange(3, 1024)`
  后再 `execvp("node", ["node", "src/cli.mjs", "run"])`，
  stdio 重定向到 `/dev/null` 和 `.state/listener.log`

## 3. Agent 处理要点

- 读 `inbox.jsonl`，用 `replied.json`（已回复 messageId 数组）去重
- 只回复登录本人（`account.json` 的 `ilinkUserId`）
- 回复：`node src/cli.mjs send <from> <回复文本>`
- 发图/文件：`send-image` / `send-file`
- 不要把 bot_token、context_token 写进日志或回复
