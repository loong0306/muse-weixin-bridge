# muse-weixin-bridge

[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

通过微信 ClawBot 在私聊里使用 Muse。用微信扫码绑定后，桥接程序在本机收取你的消息，Muse 可以回传文字、图片和文件。适合单机、单用户使用。

桥接程序负责收发与排队。生成回复需要一个能运行定时命令、读取输出并唤醒 Agent 的 Muse 环境。你可以把仓库链接和 [SKILL.md](SKILL.md) 交给 Muse 安装。

> **从 0.1 升级前请先停用旧 Hook 与监听器，备份整个 `.state/`。** 0.2 的 `run` 默认回声，常驻队列请使用 `start`。详见[迁移步骤](#从-01-升级)。

## 快速开始

准备 Node.js 22 或以上版本、npm 和可用的微信 ClawBot。以下命令面向 macOS 和 Linux。如果使用源码压缩包，在解压目录从 `npm ci` 开始。

```sh
git clone https://github.com/loong0306/muse-weixin-bridge.git
cd muse-weixin-bridge
npm ci --ignore-scripts
npm test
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
| `send-image @me <路径>` / `send-file @me <路径>` | 主动发送图片或文件，上传前在本机校验。文件需非空且不超过 50 MiB，服务端可能另有限制 |

文本支持 `--stdin`，可避免正文出现在进程参数里。**单独发送不会完成队列任务**。回复待办请用 `reply`、`reply-image` 或 `reply-file`，它们使用该条入站消息的会话上下文。

```sh
printf '%s' '测试收发' | node src/cli.mjs send @me --stdin
node src/cli.mjs send-image @me "./result.png"
node src/cli.mjs send-file @me "./report.pdf"
```

## 从 0.1 升级

1. 先暂停旧的定时 Hook 和守护脚本，停止旧监听器。核对尚未回复的消息，并将整个 `.state/` 备份到仓库外的私有目录。不要同时运行两个版本。
2. 更新源码并执行 `npm ci --ignore-scripts`、`npm test`。将原来的常驻命令换成 `node src/cli.mjs start`。如果继续前台托管，明确设置 `REPLY_MODE=queue`。0.1 实际默认为队列，0.2 已按文档改为前台默认回声。
3. 首次初始化队列时，原 `sync.json`、`inbox.jsonl`、`replied.json` 和 `listener.log` 如存在会移入 `.state/legacy-v1/`。程序沿用当前绑定的游标、最近去重记录及本人上下文。旧版未记录状态所属账号。如果曾在同一目录切换绑定且无法确认来源，请使用全新的状态目录登录。
4. 旧收件箱可能包含回声和其他人的消息，**历史消息不会自动重放**。在本机核对旧待办，按需处理。停用原先按行数变化唤醒和写 `replied.json` 的逻辑，改为运行新版 Hook。
5. 发送一条新消息，确认 Muse 回复且 `pending --json` 返回空数组。需要回退时，停止新 Hook 和监听，另存新状态，再用原版本和升级前备份恢复。回退前后分别核对新消息，避免重复操作。

详细变更见 [CHANGELOG.md](CHANGELOG.md)。

## 运行与恢复

- 默认目录为项目根目录下的 `.state/`。如需自定义，给所有命令及 Hook 设置相同的 `MUSE_WEIXIN_STATE_DIR` 绝对路径。选用独立的本机目录，权限设为 `0700`。请勿使用共享网盘或多台机器共同读写。
- `account.json` 保存当前凭证。`accounts/` 中按 Bot 和本人身份分开保存游标、上下文、最近 4096 个消息 ID、未完成任务和统计。`inbox.jsonl` 只是当前待办的只读快照，行数会减少。`runtime.json` 保存进程控制信息。
- 只接收登录本人的私聊。队列任务完成后移除正文，常规日志省略聊天内容。`pending`、Hook 输出和状态目录仍含隐私数据，遵循[安全说明](SECURITY.md)。
- 正常轮询采用服务端建议的超时并设上下限。短暂失败先等 2 秒，连续 3 次失败后等 30 秒。`ret` 或 `errcode` 为 `-14` 时暂停一小时，重启保留暂停时间。重新扫码成功会解除旧会话的暂停。
- 发现 `unknown` 或 `failed` 时，先用 `pending` 查找 ID 并核对微信记录。已送达则执行 `resolve <id> sent`，确认需要重做时执行 `resolve <id> retry`。不要盲目重发。
- 今日统计按本机日期计算。收到数只含通过过滤和去重的消息。已回复数包括回声、成功的任务回复和人工确认，独立 `send` 不计入。`status` 并不主动验证远端凭证。
- 手动停止使用 `stop`。托管环境若由系统负责重启，只调用 `hook` 领取消息，不要再启用第二个守护程序。

## 支持范围

已支持文本、微信返回的语音转写、入站媒体类型提示、出站图片和文件，以及队列模式的“正在输入”提示。图片和文件接收目前仅记录类型或文件名，暂不下载内容。暂不支持群聊、原始语音识别或语音发送。

桥接使用 Node.js 内置 API 和 `qrcode`，基于腾讯 [openclaw-weixin 公开协议](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol_zh_CN.md) 独立实现。通过 iLink 长轮询收信，媒体按协议加密并上传至微信 CDN。项目与腾讯无隶属关系，服务可用性受上游协议和账号状态影响。

## 开发

运行 `npm ci --ignore-scripts` 和 `npm test`。测试使用临时目录、模拟账号和模拟网络，不需要真实扫码。`node scripts/check-package.mjs` 会核对 npm 打包白名单、版本号和文档相对链接。欢迎附带回归用例的 PR。报告问题时请只提供脱敏后的重现步骤、操作系统和 Node.js 版本。

[MIT License](LICENSE)
