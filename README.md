# muse-weixin-bridge

[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

通过微信 ClawBot 在本人私聊里使用 Muse。桥接程序在本机收发文字、图片、文件、视频和语音，支持引用、长文本分段、离线语音转写和定时提醒。适合单机、单用户使用。

桥接程序负责收发与排队。生成回复需要一个能运行定时命令、读取输出并唤醒 Agent 的 Muse 环境。你可以把仓库链接和 [SKILL.md](SKILL.md) 交给 Muse 安装。

> **升级前先停旧 Hook 和监听器，备份整个 `.state/`。** 0.4 只允许发送专用导出目录下的文件。请看[从 0.2 升级](#从-02-升级)或[从 0.1 升级](#从-01-升级)。

## 快速开始

准备 Node.js 22 或以上版本、npm 和可用的微信 ClawBot。以下命令面向 macOS 和 Linux。在 0.4.0 源码目录执行。使用 Git 时，先确认检出的版本与这份文档一致，默认分支可能尚未包含此版本。

```sh
npm pkg get version
npm ci --ignore-scripts
npm test
mkdir -p outbox
node src/cli.mjs login
```

1. 在本机打开 `.state/login-qr.png`，用微信扫码确认。二维码刷新时重新打开图片。若手机要求 PIN，请在本地交互终端输入。登录结束时程序会移除二维码文件。
2. 按需运行 `node src/cli.mjs run` 验证收发。给 ClawBot 发一句测试文字，收到“回声测试”后按 Ctrl+C 结束。回声消息不会作为待办交给 Muse。
3. 运行 `node src/cli.mjs start` 启动后台队列。发送一条新消息后运行 `node src/cli.mjs doctor`，确认最近一次轮询成功。首次长轮询完成前，诊断会提示尚未就绪。
4. 按[接入说明](examples/muse-hook.md)在 Muse 中每 10 秒调用一次 `sh examples/muse-hook.sh`。将非空标准输出作为任务交给 Agent。**只启动队列不会自动生成 AI 回复。**

## 命令

下表中的命令均接在 `node src/cli.mjs` 之后。运行 `--help` 查看完整用法。

| 命令 | 行为 |
| --- | --- |
| `login` / `logout` | 扫码登录，或停止监听并移除本机登录凭证。退出时保留分账号保存的工作进度 |
| `run` | 前台监听，默认 `echo`。由进程管理器托管时使用 `REPLY_MODE=queue node src/cli.mjs run` |
| `start` / `restart` / `stop` | 启动、重启或停止本机监听。启动和重启默认 `queue`，手动停止同时停用 Hook 的自动拉起 |
| `status [--json]` | 查看本地凭证、进程、轮询、队列和本地日期的收发统计 |
| `doctor [--json]` | 根据本地记录检查运行情况。有告警时退出码为 1，不发送测试消息 |
| `pending [--json]` | 查看未完成消息，包含聊天正文。不会领取任务 |
| `hook [--ensure-running]` | 原子领取一条可处理的任务。带参数时同时守护已启动的后台队列 |
| `reply <id> <文本>` | 人工回复从未被领取的消息。已领取的任务需加 `--claim`，详见 [Hook 示例](examples/muse-hook.md) |
| `send @me <文本>` | 单独发送文本。也接受当前账号本人 ID，不能指定其他收件人 |
| `send-image` / `send-file` / `send-video` / `send-voice` | 主动发送图片、文件、MP4 或语音。目标使用 `@me` |
| `download` / `transcribe` | 使用当前领取凭证按附件序号下载或转写 |
| `schedule add` / `list` / `cancel` / `resolve` / `tick` | 管理本人私聊的定时文本和重复提醒 |

文本支持 `--stdin`，可避免正文出现在进程参数里。**单独发送不会完成队列任务**。回复待办请使用 `reply` 或对应的 `reply-image`、`reply-file`、`reply-video`、`reply-voice`，它们会沿用该条入站消息的会话上下文。

## 发送与引用

发送前把本人允许分享的成品放到项目的 `outbox/` 中，或设置 `MUSE_WEIXIN_OUTBOX` 指向独立目录。仅接受该目录直属的非空普通文件，不允许子目录、符号链接、硬链接或与状态目录重叠。单个文件上限 50 MiB，服务端可能另有限制。

```sh
printf '%s' '测试收发' | node src/cli.mjs send @me --stdin
node src/cli.mjs send-image @me ./outbox/result.png
node src/cli.mjs send-file @me ./outbox/report.pdf
node src/cli.mjs send-video @me ./outbox/demo.mp4
node src/cli.mjs send-voice @me ./outbox/voice.wav
printf '%s' "$answer" | node src/cli.mjs reply "$messageId" --claim "$claim" --quote --stdin
```

文本含引用上限 64 KiB，按 UTF-8 每段最多 3800 字节顺序发送。多段发送中途失败时，已确认的段数会显示在错误中，待办转入 `unknown`。先核对手机记录，避免重复发送。`--quote` 在首段附上可见的原文摘要，最多 160 个字符。实验性的 `--native-quote` 还会在有服务端消息 ID 时提交 `ref_msg`，原生引用样式需要实机确认。

## 收取附件与语音

Hook 输出包含 `attachments`，每个附件的 `index` 从 0 开始。`quote` 提供收到的引用摘要或消息 ID。以下命令使用当前任务的 `messageId`、`claim` 和目标附件序号。仅在需要时下载，处理完再回复。

```sh
node src/cli.mjs download "$messageId" 0 --claim "$claim"
node src/cli.mjs transcribe "$messageId" 0 --claim "$claim"
```

- `download` 输出 JSON，包含私有路径 `path`、字节数、类型及可用的原文件名。程序在 `.state/media/` 生成文件名，普通附件保存为 `.bin`。下载上限 50 MiB。结束领取、重新授权或退出时清理，过期文件在下次队列更新时清理。请勿执行附件。
- 语音下载默认为 WAV。加 `--raw` 可保留解密后的原始字节，适用于暂不支持的语音编码。`transcribe` 优先返回微信已有转写，否则将音频通过管道交给本机 [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 的 `whisper-cli` 做中文识别。结果带 `source`，值为 `weixin` 或 `whisper`。转写可能有误，重要内容请核实。
- 本地识别需要另行安装 `whisper-cli`，并将 `MUSE_WHISPER_MODEL` 设为本机多语言模型的绝对路径。程序默认在 PATH 中查找可执行文件，也可设置 `MUSE_WHISPER_CLI` 为可信程序的绝对路径。将这些变量提供给执行转写的进程。桥接不会自动下载模型。
- 语音输入支持 SILK 和 16 kHz、单声道、16 位 PCM WAV，最长 120 秒。`send-voice` 和 `reply-voice` 默认发送 WAV 文件。路径前加 `--native` 会提交最长 60 秒的 SILK 语音。上游有[接口成功但手机未展示语音的反馈](https://github.com/Tencent/openclaw-weixin/issues/215)，因此原生发送需手动核对，不会自动补发。

## 定时提醒

`queue` 监听每 5 秒检查一次到期文本，每次最多发送一条，只发给当前绑定的本人。电脑需开机且联网。`stop` 或回声模式会暂停自动发送，`start` 恢复。仅添加计划不会启动监听。可用 `schedule tick` 手动执行一次检查，该命令可能实际发送一条消息。

```sh
printf '%s' '整理今天的笔记' | node src/cli.mjs schedule add 2030-01-02T20:00:00+08:00 --every 1d --stdin
node src/cli.mjs schedule list
node src/cli.mjs schedule cancel "$scheduleId"
```

将示例时间换成未来的带时区 ISO 时间，`scheduleId` 取自添加或查询结果的 `id`。省略 `--every` 即为一次性计划。重复间隔使用整数及 `m`、`h`、`d`，范围从 1 分钟到 365 天，按固定时长计算，`1d` 为 24 小时。每个账号最多 100 项，计划正文及记录合计约 1 MiB。`list` 默认隐藏正文，`list --text` 显示正文。

一次性计划晚于预定时间超过 15 分钟会标记为 `missed`。重复计划只考虑最近一期，超过 15 分钟就跳到下一期。服务端明确拒绝时最多尝试 3 次。遇到 `unknown`、`failed` 或 `missed`，核对后使用 `schedule resolve <id> sent` 确认本期已处理，或 `schedule resolve <id> retry` 让下次检查重试。发出请求后无法单靠本地状态证明手机已收到。

## 从 0.2 升级

1. 停用宿主 Hook，运行 `node src/cli.mjs stop`。核对待办和已执行的外部操作，备份状态目录到仓库外。
2. 切换到新版源码，执行 `npm ci --ignore-scripts` 和 `npm test`。建立 `outbox/`，更新宿主导出路径及附件命令。已有账号沿用 v2 队列，旧版只保存了类型提示的待办无法补下载。
3. 检查 `pending --json` 和 `schedule list`，再运行 `start` 并恢复 Hook。重新授权将使旧领取凭证失效，旧的已领取或发送中任务转入 `unknown`。未领取任务与计划按 Bot 和本人隔离保留。

## 从 0.1 升级

1. 先暂停旧的定时 Hook 和守护脚本，停止旧监听器。核对尚未回复的消息，并将整个 `.state/` 备份到仓库外的私有目录。不要同时运行两个版本。
2. 更新源码并执行 `npm ci --ignore-scripts`、`npm test`。将原来的常驻命令换成 `node src/cli.mjs start`。如果继续前台托管，明确设置 `REPLY_MODE=queue`。0.1 实际默认为队列，0.2 已按文档改为前台默认回声。
3. 首次初始化队列时，原 `sync.json`、`inbox.jsonl`、`replied.json` 和 `listener.log` 如存在会移入 `.state/legacy-v1/`。程序沿用当前绑定的游标、最近去重记录及本人上下文。旧版未记录状态所属账号。如果曾在同一目录切换绑定且无法确认来源，请使用全新的状态目录登录。
4. 旧收件箱可能包含回声和其他人的消息，**历史消息不会自动重放**。在本机核对旧待办，按需处理。停用原先按行数变化唤醒和写 `replied.json` 的逻辑，改为运行新版 Hook。
5. 发送一条新消息，确认 Muse 回复且 `pending --json` 返回空数组。需要回退时，停止新 Hook 和监听，另存新状态，再用原版本和升级前备份恢复。回退前后分别核对新消息，避免重复操作。

同时按 [0.2 升级说明](#从-02-升级)调整导出目录。详细变更见 [CHANGELOG.md](CHANGELOG.md)。

## 运行与恢复

- 默认目录为项目根目录下的 `.state/`。如需自定义，给所有命令及 Hook 设置相同的 `MUSE_WEIXIN_STATE_DIR` 绝对路径。选用独立的本机目录，权限设为 `0700`。请勿使用共享网盘或多台机器共同读写。
- `account.json` 保存当前凭证。`accounts/` 中按 Bot 和本人身份分开保存游标、上下文、最近 4096 个消息 ID、未完成任务和统计。`inbox.jsonl` 只是当前待办的只读快照，行数会减少。`runtime.json` 保存进程控制信息。
- 只接收登录本人的私聊。队列任务完成后移除正文，常规日志省略聊天内容。`pending`、Hook 输出和状态目录仍含隐私数据，遵循[安全说明](SECURITY.md)。
- 正常轮询采用服务端建议的超时并设上下限。短暂失败先等 2 秒，连续 3 次失败后等 30 秒。`ret` 或 `errcode` 为 `-14` 时暂停一小时，阻止新的领取、轮询、收发和媒体传输。重启保留暂停时间，获得新授权会解除旧会话的暂停。
- 单账号队列上限 1000 条或 16 MiB，达到上限后暂缓整批接收并保留游标。请及时处理积压。显式生成中的消息等完整版本到达后再入队。格式异常的单条消息跳过并计数。无消息 ID 时用序号、时间、上下文等生成去重键，字段完全相同的消息可能合并。
- `doctor` 会报告最近的 Hook 调用、领取、完成、定时任务状态和会话暂停。待办积压五分钟后会提示检查宿主调度或处理速度。
- 发现 `unknown` 或 `failed` 时，先用 `pending` 查找 ID 并核对微信记录。已送达则执行 `resolve <id> sent`，确认需要重做时执行 `resolve <id> retry`。不要盲目重发。
- 今日统计按本机日期计算。收到数只含通过过滤和去重的消息。已回复数包括回声、成功的任务回复和人工确认，独立 `send` 不计入。`status` 并不主动验证远端凭证。
- 手动停止使用 `stop`。托管环境若由系统负责重启，只调用 `hook` 领取消息，不要再启用第二个守护程序。

## 支持范围

只处理本人私聊，暂不支持群聊、代发给其他人或多个主机共用状态。队列模式包含“正在输入”提示。自动生成回复仍需宿主注册 Hook。原生引用和语音气泡属于实验功能。

桥接使用 Node.js 内置 API、`qrcode` 和 [silk-wasm](https://github.com/idranme/silk-wasm)，基于腾讯 [openclaw-weixin 公开协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md) 独立实现。通过 iLink 长轮询收信，媒体按协议与微信 CDN 传输。项目与腾讯无隶属关系，服务可用性受上游协议和账号状态影响。

## 开发

运行 `npm ci --ignore-scripts` 和 `npm test`。测试使用临时目录、模拟账号和模拟网络，不需要真实扫码。`node scripts/check-package.mjs` 会核对 npm 打包白名单、版本号和文档相对链接。欢迎附带回归用例的 PR。报告问题时请只提供脱敏后的重现步骤、操作系统和 Node.js 版本。

发布前应在专用测试绑定上完成实机验收。核对扫码与 PIN、两条私聊分别只回复一次、图片与文件可打开、MP4 可播放、语音与引用在手机上的表现。再验证 Muse 定时唤醒、暂停和恢复、断线重连、计划只发一次、退出后旧领取凭证不能继续使用。测试内容请使用无隐私的样例。

[MIT License](LICENSE)
