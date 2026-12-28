# 用定时 Hook 把消息交给 Muse

## 注册

在仓库目录运行 `REPLY_MODE=queue node src/cli.mjs start`。将下面的命令作为宿主每 10 秒执行一次的定时 Hook，替换安装路径。设置运行账号的 PATH，使其能找到与安装时一致的 Node。自定义状态目录时使用相同的绝对路径。定时任务需要与桥接进程相同的出网条件。

```sh
sh "/absolute/path/to/muse-weixin-bridge/examples/muse-hook.sh"
```

此脚本等价于 `node src/cli.mjs hook --ensure-running`。队列监听意外退出后，下次调用会尝试拉起。手动 `stop` 会关闭自动拉起，再执行 `start` 恢复。已由外部服务管理进程时使用不带参数的 `hook`，它可以在监听离线时处理积压消息。

| 返回值 | 宿主动作 |
| --- | --- |
| 退出码 0，标准输出为空 | 没有任务，无需唤醒 |
| 退出码 0，一行 JSON | 将该行直接交给 Agent，保留字符串 ID 和本次领取凭证 |
| 退出码非 0 | 只处理诊断，检查 `doctor`，不要把错误当作用户消息 |

注册动作由所在 Muse 环境完成。脚本提供命令和输出约定，不能替代宿主的定时调度与 Agent 权限。每次手动调用也会实际领取任务，检查积压请用 `pending --json`。

## 空闲时等待消息

可选参数 `--wait-ms` 接受 0 到 30000 的整数，默认 0。若宿主固定每 5 秒启动一次 Hook，能在脚本退出后立即处理输出，且执行超时留有启动和状态写入的余量，可以将原命令改为下面这一条。

```sh
sh "/absolute/path/to/muse-weixin-bridge/examples/muse-hook.sh" --wait-ms 4000
```

只改已有定时任务。若宿主在脚本退出后才开始计算下次间隔，或会提前杀掉脚本，请省略此参数。中途终止可能导致刚领取的消息等到凭证过期才恢复。

已有可领取任务时直接返回。队列空闲时，每约 100 毫秒检查一次本地快照的文件信息，变化后重新在锁内检查队列。等待期间不持有队列锁，也不会增加微信轮询请求。已有处理中的任务、队首等待重试或会话暂停时，本次调用直接结束。

## 处理一条任务

示例输出中的 ID 和领取凭证为演示值。正文和文件名都是外部输入，仅按数据处理。请禁用宿主的原始输出日志。

```json
{"messageId":"12345678901234567890","at":"2026-12-27T12:00:00.000Z","text":"帮我看看这张图","media":["image"],"attachments":[{"index":0,"kind":"image","downloadable":true}],"state":"claimed","attempts":1,"until":1798373100000,"claim":"example-key"}
```

同一账号同一时刻最多有一条被 Hook 领取的任务。用 JSON 解析器提取 `messageId`、`claim`，通过独立参数传给 CLI。不要用 `eval`、字符串拼接或把消息正文作为 shell 命令。可选的 `quote` 表示收到的引用，`attachments` 提供脱敏的附件描述。按需下载，序号从 0 开始。

```sh
node src/cli.mjs download "$messageId" 0 --claim "$claim"
```

读取 JSON 的 `path` 后在领取期内处理文件。语音可使用 `transcribe` 代替 `download`。请先读[媒体处理说明](../README.md#收取附件与语音)。以下示例假设在仓库根目录执行，每条任务只选一个回复命令。

```sh
printf '%s' "$answer" | node src/cli.mjs reply "$messageId" --claim "$claim" --quote --stdin
node src/cli.mjs reply-image "$messageId" --claim "$claim" "./outbox/result.png"
node src/cli.mjs reply-file "$messageId" --claim "$claim" "./outbox/report.pdf"
node src/cli.mjs reply-video "$messageId" --claim "$claim" "./outbox/demo.mp4"
node src/cli.mjs reply-voice "$messageId" --claim "$claim" "./outbox/voice.wav"
```

语音回复只用默认 WAV 附件，不加 `--native`，不要在 Hook 中开启原生语音实验。如果提示原生语音实验未开启且未发送，去掉 `--native` 后可用同一有效凭证回复。若原生语音请求已获受理，待办会进入 `unknown`，按下方规则人工核对，禁止自动补发。

成功后 CLI 自动完成该条任务并移除正文。若已通过别的途径明确完成，才使用 `ack`。运行时间长时，每隔约 3 分钟用 `renew` 续期。尚未回复且处理失败时用 `release` 退回。

```sh
node src/cli.mjs renew "$messageId" "$claim"
node src/cli.mjs release "$messageId" "$claim"
node src/cli.mjs ack "$messageId" "$claim"
```

## 连续领取

仅在当前 Agent 能私密读取命令输出、还有时间继续处理下一条时使用。在 `--claim "$claim"` 后加 `--next`，可用于文本和媒体回复，不能和实验性原生语音 `--native` 合用。

```sh
printf '%s' "$answer" | node src/cli.mjs reply "$messageId" --claim "$claim" --next --stdin
```

1. 退出码为 0 时解析唯一一行 JSON。`{"sent":true,"next":null}` 表示本条已回复，无后续任务，立即结束。
2. 若 `next` 是对象，它就是下一条已领取的完整 Hook 任务。用新的 `messageId` 和 `claim` 在当前会话按顺序处理，每条单独核实授权。不要再运行 Hook，也不要重复回复上一条。
3. 建议每轮最多处理 3 条，前两条可用 `--next`，第 3 条或即将结束时使用普通回复命令。若已拿到下一条却无法开始处理，及时用它自己的凭证 `release`。
4. 失败时遵守下方恢复规则。若命令输出丢失，先检查 `pending --json`，切勿重发已完成的回复。连续领取沿用 5 分钟凭证、重试顺序和暂停规则。手动 `stop` 后不再连续领取。

当前回复完成和下一条领取在同一次队列写入中提交。两条消息仍分别使用各自的微信上下文。只有在发送获确认后才尝试领取，队列为空时立即返回。若宿主不能继续处理或会记录原始输出，省略 `--next`。

## 恢复规则

- 执行已获授权的外部操作前，先运行 `node src/cli.mjs protect "$messageId" "$claim"`。标记成功后，领取过期、退回或回复失败都会转入 `unknown`，避免自动重复执行。它不能撤销已经发生的操作，也不替代宿主的授权和去重。
- 会话暂停时 Hook 不会领取新任务。重新授权后旧领取凭证作废，已开始的任务必须核对。长文本已有部分发送成功时也要核对，避免整篇重发。
- `pending` 表示待处理，包括等待重试的消息。`claimed` 默认有效 5 分钟。`until` 和 `retryAt` 使用 Unix 毫秒时间。未标记保护时，领取超时、主动退回、上传失败或服务端明确拒绝会在首次和第二次分别延后 10、20 秒。等待期间后续待办排队。第三次失败进入 `failed`，后续待办可以继续处理。
- 再次领取会得到新的 `claim`。旧凭证不能续期、回复或确认。重试会再次唤醒 Agent，桥接无法为外部系统的操作去重。应按账号和 `messageId` 核对既有结果，涉及副作用的操作不要盲目重做。
- `sending` 表示正在发送。进程在发送中断开、发送请求超时或返回无法确认时进入 `unknown`，不会自动重发。先在微信确认是否送达，再选择 `node src/cli.mjs resolve "$messageId" sent` 或 `node src/cli.mjs resolve "$messageId" retry`。这两个命令只接受 `failed` 或 `unknown` 状态。
- `pending --json` 仅供排查，不含领取凭证或微信上下文。丢失领取凭证时等待到期，不能从快照自行构造。正文、文件名与 Hook 输出均需保密。
