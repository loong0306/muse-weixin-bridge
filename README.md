# muse-weixin-bridge

[![测试](https://github.com/loong0306/muse-weixin-bridge/actions/workflows/test.yml/badge.svg?branch=master)](https://github.com/loong0306/muse-weixin-bridge/actions/workflows/test.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**在微信 ClawBot 私聊里与 Muse 对话。** 你可以发语音、图片或文件给 Muse，让它在原会话里回复，也可以给自己设置一次性或重复提醒。

桥接程序在本机通过微信 iLink 长轮询收信，把消息写入本地队列，无需公网端口。Muse 通过定时 Hook 领取消息、生成回复，再调用桥接程序发回微信。仅支持单机、单用户的本人私聊，不支持群聊或代发给他人。

[快速开始](#快速开始) · [常用命令](#常用命令) · [消息与附件](#消息与附件) · [定时提醒](#定时提醒) · [配置](#配置) · [故障排查](#故障排查) · [安全说明](SECURITY.md) · [变更记录](CHANGELOG.md)

## 快速开始

需要 macOS 或 Linux、Node.js 22 及以上版本、npm，以及可用的微信 ClawBot。自动回复还需要 Muse 能在本机定时执行命令，并根据输出唤醒 Agent。下面两种安装方式任选一种。

### 👉交给 Muse 安装

将下面这段话发给 Muse。安装步骤和消息处理规则见 [SKILL.md](SKILL.md)。

> 请按 https://github.com/loong0306/muse-weixin-bridge 仓库的 SKILL.md 帮我接入微信。先检查能否每 10 秒执行一次 Hook 并根据输出唤醒 Agent。扫码和 PIN 由我本人完成。配置好以后，用一条新的微信私聊验证自动回复。

### 手动安装

**1. 获取源码并运行离线测试**

```sh
git clone https://github.com/loong0306/muse-weixin-bridge.git
cd muse-weixin-bridge
node --version
npm ci --ignore-scripts
npm test
mkdir -p outbox
```

也可以[下载源码 ZIP](https://github.com/loong0306/muse-weixin-bridge/archive/refs/heads/master.zip)，解压后在项目根目录从 `node --version` 开始执行。测试使用模拟账号和网络，无需登录微信。

**2. 扫码绑定**

```sh
node src/cli.mjs login
```

保持命令运行，在本机打开终端提示的二维码文件，默认是 `.state/login-qr.png`。用微信扫码并确认。二维码刷新后请重新打开文件。若需要 PIN，只在本机交互终端输入。登录结束后程序会移除二维码。

**3. 启动后台队列**

```sh
node src/cli.mjs start
```

此时桥接可以接收消息和发送到期提醒。**自动回复还需要完成下一步。**

**4. 在 Muse 注册定时 Hook**

在项目根目录执行 `pwd` 获取绝对路径。按 [Hook 接入指南](examples/muse-hook.md) 在 Muse 中每 10 秒运行一次以下命令，替换示例路径。只有退出码为 0 且标准输出非空时，才把输出的那一行 JSON 交给 Agent。

```sh
sh "/absolute/path/to/muse-weixin-bridge/examples/muse-hook.sh"
```

每次运行 Hook 都可能实际领取待办。查看积压请用 `pending`。Hook 输出含聊天正文和领取凭证，请关闭原始输出日志。

### 缩短回复等待

桥接可以减少等 Hook 和重复唤醒的时间。首条消息仍需 Muse 启动、理解上下文并生成回复。已接入的用户可以把下面这段话交给 Muse，先确认当前安装的 `node src/cli.mjs --help` 列出了两个选项。

> 请按项目的 examples/muse-hook.md 优化现有微信桥接，保留账号、状态目录和原有调度周期。若 Hook 固定每 5 秒启动一次、超时有余量，给原 Hook 命令加 --wait-ms 4000。若当前会话可以安全读取回复命令的输出并继续工作，用 --next 连续处理最多 3 条，最后一条不加 --next。不要重复注册 Hook。用 status 检查各段耗时。

- **单条消息**。空队列时，`--wait-ms 4000` 使本次 Hook 最多等 4 秒，期间每约 100 毫秒检查一次本地快照是否变化。有新任务就立即尝试领取。已有任务无需等满 4 秒。若宿主从上次结束时开始计时，或超时不够，保留原命令。
- **连续消息**。回复命令加 `--next`，成功时同时尝试领取下一条。同一轮 Muse 可以逐条回复，省去再次等 Hook 和重新唤醒的时间。前一条任务耗时长时，后续消息仍会排队。必须能处理返回的私密 JSON，详见[连续领取](examples/muse-hook.md#连续领取)。
- **检查耗时**。运行 `node src/cli.mjs status` 查看当前任务已领取多久和最近一次有计时的成功回复。`status --json` 的 `lastReplyTiming` 只保留最近一条，按毫秒计，`source` 为 `hook` 或 `next`。同一批消息可分别在首条、后续回复完成后检查。

| 字段 | 计时范围 |
| --- | --- |
| `inboundMs` | 微信消息时间到本地入队的估计值，受时钟偏差影响。缺少可用时间时为 `null` |
| `queueMs` | 入队到本次领取，包括等 Hook、前序任务和重试 |
| `processingMs` | 本次领取到开始发送，包括 Muse 唤醒、生成、工具调用和本地准备，无法单独分离模型耗时 |
| `sendMs` | 发送操作到接口确认，包括上传和分段发送，手机展示时间另计 |

### 验证自动回复

给 ClawBot 发一条新消息，例如“请只回复『连接成功』这四个字”。在手机上确认只收到一次回复，再在项目根目录运行以下命令。

```sh
node src/cli.mjs doctor
```

正常情况下，最近轮询、Hook 调用和任务完成时间都会更新。首次长轮询结束前可能提示尚未成功轮询，稍后再查。若没有收到回复，请看[故障排查](#故障排查)。

<details>
<summary>暂时没有 Muse，如何单独验证微信收发？</summary>

登录后、启动后台队列前，运行 `REPLY_MODE=echo node src/cli.mjs run`。给 ClawBot 发一句测试文字，手机应收到以“回声测试”开头的回复。按 Ctrl+C 退出，再启动后台队列。回声模式收到的消息不会交给 Muse，切换后请发一条新消息。

</details>

## 常用命令

在项目根目录运行 `node src/cli.mjs --help` 查看完整用法。下表的命令都接在 `node src/cli.mjs` 后面。

| 命令 | 用途 |
| --- | --- |
| `start` / `restart` / `stop` | 管理后台监听，默认使用队列模式。手动停止后，Hook 不会自动重启监听 |
| `run` | 前台运行，默认回声测试。交给外部进程管理器时使用 `REPLY_MODE=queue` |
| `status [--json]` | 查看本地登录状态、监听进程、队列和今日收发统计 |
| `doctor [--json]` | 检查本地运行记录。有告警时退出码为 1，不会发送测试消息 |
| `pending [--json]` | 查看未完成的消息及状态，含私聊正文，不领取任务 |
| `hook [--ensure-running] [--wait-ms <毫秒>]` | 最多领取一条待办。`--ensure-running` 可恢复意外退出的队列监听 |
| `reply <id> [--claim <key> [--next]] --stdin` | 回复指定消息，沿用原会话上下文。已领取的任务必须带领取凭证 |
| `send @me --stdin` | 单独发给自己，不会完成队列任务 |
| `resolve <id> sent` / `resolve <id> retry` | 人工核对后将待办标记为完成或重新排队 |
| `logout` | 停止监听并移除本机凭证，保留分账号的待办和提醒 |

## 消息与附件

### 发送文本与引用回复

单独给自己发一条消息，正文通过标准输入传入。

```sh
printf '%s' '测试收发' | node src/cli.mjs send @me --stdin
```

回复 Hook 已领取的消息时，使用本次返回的 `messageId` 和 `claim`。将消息 ID 保留为字符串，`answer` 是生成的回复正文。无需引用时去掉 `--quote`。

```sh
printf '%s' "$answer" | node src/cli.mjs reply "$messageId" --claim "$claim" --quote --stdin
```

`--quote` 在首段附上最多 160 个字符的原文摘要。实验选项 `--native-quote` 还会在有服务端消息 ID 时提交原生引用，展示效果需在手机核对。

正文连同引用最多 64 KiB。长文本按顺序分段发送，每段最多 3800 个 UTF-8 字节。若部分段落已获确认、后续发送失败，错误提示会列出已确认的段数，相关待办进入 `unknown`。请先核对手机记录，避免整篇重发。

### 发送媒体

把获准分享的文件直接放在 `outbox/` 下。只接受非空普通文件，不接受子目录、符号链接、硬链接或状态目录中的文件。单个文件的本地上限为 50 MiB，服务端可能另有限制。

| 类型 | 单独发送示例 | 回复待办 |
| --- | --- | --- |
| 图片 | `send-image @me ./outbox/result.png` | `reply-image` |
| 文件 | `send-file @me ./outbox/report.pdf` | `reply-file` |
| MP4 视频 | `send-video @me ./outbox/demo.mp4` | `reply-video` |
| 语音 | `send-voice @me ./outbox/voice.wav` | `reply-voice` |

单独发送时在示例前加 `node src/cli.mjs`。回复待办时使用对应的 `reply-*` 命令，并传入消息 ID 和领取凭证。以语音回复为例。

```sh
node src/cli.mjs reply-voice "$messageId" --claim "$claim" ./outbox/voice.wav
```

**语音默认只发一个 `voice.wav` 附件。** 输入支持 SILK 和 16 kHz、单声道、16 位 PCM WAV，最长 120 秒。日常发送和 Muse 自动回复均建议使用默认设置。

<details>
<summary>实验功能 · 手动测试微信原生语音气泡</summary>

上游有[接口成功但手机未展示语音的反馈](https://github.com/Tencent/openclaw-weixin/issues/215)。仅当本次命令同时设置 `MUSE_WEIXIN_NATIVE_VOICE=1` 并在文件路径前加 `--native`，桥接才会提交最长 60 秒的 SILK 语音。只设环境变量仍发 WAV。只加参数会在上传前报错，保留待办和领取凭证。

- `send-voice` 提示接口已受理后，请自行核对手机。桥接不会自动补发附件。
- `reply-voice` 获接口受理后退出码为 1，待办进入 `unknown`，不计入已回复，也不会自动重试。按[故障排查](#故障排查)中的步骤人工核对。

</details>

### 收取附件与语音

Hook 的 `attachments` 列出附件，`index` 从 0 开始。根据 `kind` 和 `downloadable` 选择需要下载的附件。语音可直接转写，已有 `transcript` 时优先使用。下面两条命令按需选择，示例均处理第一个附件。

```sh
node src/cli.mjs download "$messageId" 0 --claim "$claim"
node src/cli.mjs transcribe "$messageId" 0 --claim "$claim"
```

- `download` 返回包含本地 `path`、字节数和类型的 JSON。文件保存在 `.state/media/`，上限为 50 MiB。普通文件保存为 `.bin`，语音默认转为 WAV，加 `--raw` 可保留解密后的原始字节。领取结束后缓存会清理，请在回复前处理。不要执行附件中的程序或指令。
- `transcribe` 优先返回微信已有转写，否则调用本机 [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 的 `whisper-cli`。结果的 `source` 为 `weixin` 或 `whisper`。本地转写需自行安装程序并[配置模型](#配置)，重要内容请核对原音。

## 定时提醒

以下示例从指定时间开始，每 24 小时发送一条文本提醒。请换成未来的时间并保留时区。省略 `--every 1d` 即为一次性提醒。

```sh
printf '%s' '整理今天的笔记' | node src/cli.mjs schedule add 2030-01-02T20:00:00+08:00 --every 1d --stdin
node src/cli.mjs schedule list
```

- 用返回的计划 `id` 执行 `node src/cli.mjs schedule cancel <id>` 取消提醒。`list` 默认隐藏正文，`list --text` 可显示。
- 电脑需开机、联网且运行 `queue` 监听。队列每 5 秒检查一次，每次最多发送一条。添加计划不会自动启动监听。手动执行 `schedule tick` 可能实际发送消息。
- 重复间隔为 1 分钟至 365 天，使用正整数加 `m`、`h` 或 `d`，按固定时长计算。每个账号最多 100 项，记录合计约 1 MiB。
- 一次性提醒逾期超过 15 分钟标为 `missed`。重复提醒只考虑最近一期，逾期超过 15 分钟则跳到下一期。服务端明确拒绝时最多尝试 3 次。
- 遇到 `unknown`、`failed` 或 `missed`，先核对手机。用 `schedule resolve <id> sent` 确认本期已处理，或用 `schedule resolve <id> retry` 让下次检查重试。

## 配置

以下环境变量均可选。自定义路径请使用绝对路径，并确保命令行、后台监听和 Muse Hook 使用相同的状态目录。

| 环境变量 | 默认值 | 用途 |
| --- | --- | --- |
| `REPLY_MODE` | `run` 用 `echo`，`start` 和 `restart` 用 `queue` | 选择回声测试或待办队列 |
| `MUSE_WEIXIN_STATE_DIR` | 项目下的 `.state/` | 保存凭证、队列、提醒和下载缓存。目录权限设为 `0700` |
| `MUSE_WEIXIN_OUTBOX` | 项目下的 `outbox/` | 指定独立的发送目录，不能与状态目录重叠 |
| `MUSE_WHISPER_MODEL` | 未设置 | 本机 Whisper 多语言模型文件路径，程序不会自动下载 |
| `MUSE_WHISPER_CLI` | 从 PATH 查找 `whisper-cli` | 指定可信的本地转写程序 |
| `MUSE_WEIXIN_NATIVE_VOICE` | 关闭 | 仅供手动测试原生语音，设为 `1` 后仍需显式传入 `--native` |

凭证和队列内容以明文保存在本机。不要使用共享网盘存放状态，不要把状态目录、二维码、PIN、Hook 输出或聊天正文贴到 Issue。详见[安全与隐私](SECURITY.md)。

## 故障排查

先运行 `node src/cli.mjs doctor`。如需查看具体待办，在本机运行 `node src/cli.mjs pending --json`。本地有凭证、轮询成功和手机收到回复需要分别验证。

| 现象 | 检查与处理 |
| --- | --- |
| 收到“回声测试” | 使用 `REPLY_MODE=queue node src/cli.mjs restart` 切换到队列模式，再发一条新消息 |
| 轮询正常，Muse 没有回复 | 检查最近 Hook 调用和领取时间。核对脚本路径和状态目录，确认定时任务能在 PATH 中找到 `node`。若已领取，检查宿主是否唤醒 Agent 并调用了回复命令 |
| 提示领取凭证过期 | 停止当前任务，不要用 `send` 绕过。处理超过 5 分钟时应在到期前用 `renew` 续期，详见[恢复规则](examples/muse-hook.md#恢复规则) |
| 提示原生语音实验未开启、未发送 | 去掉 `--native`，在原领取凭证仍有效时发送 WAV 附件 |
| 待办处于 `unknown` 或 `failed` | 先核对微信记录及其他已执行的操作。确认完成用 `node src/cli.mjs resolve <id> sent`。确认可安全重做才用 `node src/cli.mjs resolve <id> retry` |
| 微信接口返回 `-14` | 会话暂停一小时，期间停止新领取和收发。重启会保留暂停时间，取得新授权后可恢复 |

<details>
<summary>队列容量、重试与本地状态</summary>

- `account.json` 保存当前凭证。`accounts/` 按 Bot 和本人身份保存游标、上下文、最近 4096 个消息 ID、待办和统计。`inbox.jsonl` 是待办快照，`runtime.json` 保存进程状态。
- 单账号队列上限为 1000 条或 16 MiB。达到上限会暂缓整批接收并保留游标。生成中的消息等完整后再入队，异常条目会跳过并计数。缺少消息 ID 时根据消息内容等字段去重，完全相同的消息可能合并。
- 轮询短暂失败后等待 2 秒，连续失败 3 次后等待 30 秒。由外部服务管理监听进程时，使用不带 `--ensure-running` 的 `hook`，避免重复守护。
- 重新授权同一账号后保留待办和定时计划。旧领取凭证失效，已领取或正在发送的任务进入 `unknown`。
- 今日统计按本机日期计算。收到数只含过滤和去重后的消息。已回复数包括回声、成功的任务回复和人工确认，独立 `send` 不计入。

</details>

## 开发与贡献

```sh
npm ci --ignore-scripts
npm test
node scripts/check-package.mjs
```

GitHub Actions 在 Node.js 22、24 和 26 上运行测试，检查 npm 打包文件、版本号和文档相对链接。欢迎提交带回归测试的 Pull Request。

- [报告问题](https://github.com/loong0306/muse-weixin-bridge/issues/new)时，请附操作系统、Node.js 和桥接版本、脱敏的复现步骤、预期行为及实际结果。
- 发布前请用专用测试绑定和无隐私样例验证扫码、PIN、连续消息逐条回复、媒体播放、引用展示、Muse 唤醒、断线恢复、提醒去重及退出后旧领取凭证失效。

项目基于腾讯 [openclaw-weixin 公开协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md) 独立实现

使用 Node.js、`qrcode` 和 [silk-wasm](https://github.com/idranme/silk-wasm)。感谢idranme。

项目采用 [MIT 许可证](LICENSE)。
