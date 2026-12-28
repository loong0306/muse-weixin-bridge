#!/usr/bin/env node
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { clientFor, requireActive } from "./session.mjs";
import { quotedReply, validateText, MAX_TEXT_BYTES } from "./content.mjs";
import { outboundMedia, retrieve } from "./media.mjs";
import { addSchedule, changeSchedule, listSchedules, tick } from "./schedule.mjs";
import { BridgeError, diagnostic } from "./errors.mjs";
import { account, file, init, update } from "./state.mjs";
import { claimNext, owned, publicJob, recover, reply, resolve } from "./queue.mjs";
import { exclusive, logout, modeFor, runtime, start, stop } from "./runtime.mjs";
import { login } from "./login.mjs";
import { listen } from "./listener.mjs";
import { report } from "./status.mjs";

const help = `muse-weixin-bridge 0.5.0
  login | logout                    扫码登录或移除本机凭证
  run                               前台回声测试，REPLY_MODE=queue 切换到队列
  start | stop | restart            管理后台监听，默认使用 queue
  status | doctor [--json]          查看进程、收发统计和轮询健康状态
  pending [--json]                  查看当前账号的未完成消息
  hook [--ensure-running] [--wait-ms <0..30000>]  空闲时可短暂等待新消息
  reply <id> [--claim <key> [--next]] [--quote | --native-quote] <文本或 --stdin>
  reply-image | reply-file | reply-video <id> [--claim <key> [--next]] <outbox 文件>
  reply-voice <id> [--claim <key> [--next]] <outbox WAV 或 SILK>  回复 WAV 附件
  --next 仅在回复成功后尝试领取下一条，输出含 sent 和 next 的私密 JSON
  download <id> <附件序号> --claim <key> [--raw]
  transcribe <id> <语音附件序号> --claim <key>
  protect <id> <key>                在执行外部操作前阻止自动重做
  ack | release | renew <id> <key>  确认、退回或续期已领取的消息
  resolve <id> sent|retry           人工核对发送或处理结果
  send <@me 或 userId> <文本或 --stdin>
  send-image | send-file | send-video <@me 或 userId> <outbox 文件>
  send-voice <@me 或 userId> <outbox WAV 或 SILK>        发送 WAV 附件
  schedule add <带时区的 ISO 时间> [--every 1h] <文本或 --stdin>
  schedule list [--text] | schedule cancel <计划 ID>
  schedule tick | schedule resolve <计划 ID> sent|retry

  原生语音仅供手动测试。设置 MUSE_WEIXIN_NATIVE_VOICE=1 后才可在语音路径前加 --native。
  手机可能收不到原生语音。原生回复需核对后用 resolve 处理，不会自动补发。`;

function requireArgs(ok) {
  if (!ok) throw new BridgeError("参数错误，运行 --help 查看用法");
}

function readText(words) {
  if (words.length === 1 && words[0] === "--stdin") {
    const buffer = Buffer.alloc(MAX_TEXT_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = fs.readSync(0, buffer, size, buffer.length - size, null);
      if (n === 0) break;
      size += n;
    }
    return validateText(buffer.toString("utf8", 0, size));
  }
  requireArgs(!words[0]?.startsWith("--"));
  return validateText(words.join(" "));
}

async function outgoing(command, [id, ...words]) {
  requireArgs(id);
  const [operation, kind = "text"] = command.split("-");
  let claim;
  if (operation === "reply" && words[0] === "--claim") {
    words.shift();
    claim = words.shift();
    requireArgs(claim);
  }
  const takeNext = operation === "reply" && words[0] === "--next";
  if (takeNext) {
    requireArgs(claim);
    words.shift();
  }
  const quote = kind === "text" && operation === "reply" &&
    ["--quote", "--native-quote"].includes(words[0]) && words.shift();
  const native = kind === "voice" && words[0] === "--native";
  requireArgs(!takeNext || !native);
  if (native && process.env.MUSE_WEIXIN_NATIVE_VOICE !== "1") {
    throw new BridgeError("原生语音实验未开启，未发送。请去掉 --native 发送 WAV 附件");
  }
  if (native) words.shift();
  if (kind !== "text") requireArgs(words.length === 1 && words[0]);
  const a = account();
  if (operation === "send" && id !== "@me" && id !== a.ilinkUserId) {
    throw new BridgeError("仅支持向登录本人发送");
  }
  const client = clientFor(a);
  const content = kind === "text" ? { text: readText(words) } : await outboundMedia(kind, words[0], native);
  const deliver = job => {
    const params = { to: a.ilinkUserId, contextToken: job.contextToken, ...content };
    if (native) return client.sendVoice(params);
    if (kind === "file" || kind === "voice") return client.sendFile(params);
    if (kind === "image") return client.sendImage(params);
    if (kind === "video") return client.sendVideo(params);
    if (quote) Object.assign(params, quotedReply(job, content.text, quote === "--native-quote"));
    return client.sendText(params);
  };
  if (operation === "send") {
    const contextToken = await update(a, data => {
      requireActive(data);
      return data.context;
    });
    await deliver({ contextToken });
    if (native) return console.log("原生语音接口已受理，送达未确认，请在手机上核对。不会自动补发");
  } else {
    const result = await reply(a, id, claim, deliver, { requireConfirmation: native, takeNext });
    if (result === "unknown") {
      process.exitCode = 1;
      return console.error("原生语音接口已受理，待办为 unknown。请先在手机上核对，再用 resolve <id> sent 或 retry 处理");
    }
    if (takeNext) return console.log(JSON.stringify(result));
  }
  console.log(quote === "--native-quote" ? "接口已确认，请在手机核对原生展示" : "已发送");
}

async function schedule([action, arg, ...rest]) {
  const a = account();
  if (action === "add") {
    let every;
    if (rest[0] === "--every") {
      rest.shift();
      every = rest.shift();
      requireArgs(every);
    }
    const text = readText(rest);
    const task = await update(a, data => addSchedule(data, arg, every, text));
    return console.log(JSON.stringify(task));
  }
  if (action === "list") {
    requireArgs(!rest.length && (arg === undefined || arg === "--text"));
    return console.log(JSON.stringify(await update(a, data => listSchedules(data, arg === "--text"))));
  }
  if (action === "tick") {
    requireArgs(arg === undefined);
    const result = await tick(a);
    if (result && result.state !== "sent") process.exitCode = 1;
    return console.log(JSON.stringify(result));
  }
  if (action === "cancel") {
    requireArgs(arg && !rest.length);
    return update(a, data => changeSchedule(data, arg, "cancel"));
  }
  requireArgs(action === "resolve" && arg && rest.length === 1 && ["sent", "retry"].includes(rest[0]));
  return update(a, data => changeSchedule(data, arg, rest[0]));
}

// The snapshot is atomically replaced when jobs change. Use its metadata
// only as a wake-up signal. Claims always go through the locked queue.
function inboxStamp() {
  const info = fs.statSync(file("inbox.jsonl"), { bigint: true, throwIfNoEntry: false });
  return info && `${info.ino}:${info.mtimeNs}`;
}

async function hook(args) {
  const watchdog = args[0] === "--ensure-running";
  if (watchdog) args.shift();
  requireArgs(!args.length || (args.length === 2 && args[0] === "--wait-ms" &&
    /^\d{1,5}$/.test(args[1]) && Number(args[1]) <= 30_000));
  const waitMs = Number(args[1] ?? 0);
  if (watchdog && !(await start("queue", true))) return;
  const a = account();
  const check = () => update(a, data => {
    const state = runtime();
    if (state.pid && state.mode !== "queue") throw new BridgeError("请先停止回声测试或登录");
    if (watchdog && (!state.watch || state.stopping)) return {};
    const job = claimNext(data);
    if (!waitMs || job || data.health.pausedUntil > Date.now() ||
        data.jobs.some(j => ["pending", "claimed", "sending"].includes(j.state))) return { job };
    return { idle: true, stamp: inboxStamp() };
  });
  const deadline = performance.now() + waitMs;
  let result = await check();
  while (result.idle && performance.now() < deadline) {
    await delay(Math.min(100, deadline - performance.now()));
    if (inboxStamp() !== result.stamp) result = await check();
  }
  if (result.job) console.log(JSON.stringify(result.job));
}

async function main([command, ...args]) {
  if (!command || ["--help", "-h", "help"].includes(command)) return console.log(help);
  init();
  const [arg, key] = args;
  const none = args.length === 0;
  if (/^(?:send|reply)(?:-(?:image|file|voice|video))?$/.test(command)) {
    return outgoing(command, args);
  }
  switch (command) {
    case "schedule":
      return schedule(args);
    case "download":
    case "transcribe": {
      const raw = command === "download" && args.length === 5 && args[4] === "--raw";
      requireArgs((args.length === 4 || raw) && /^\d{1,2}$/.test(key) && args[2] === "--claim" && args[3]);
      const result = await retrieve(account(), arg, Number(key), args[3], { transcribe: command === "transcribe", raw });
      return console.log(JSON.stringify(result));
    }
    case "login":
      requireArgs(none);
      return exclusive("login", login);
    case "logout":
      requireArgs(none);
      if (await logout()) console.error("进程控制文件损坏，凭证已移除，请核对本机进程并备份 runtime.json");
      return console.log("本地凭证已移除，分账号保留未完成任务、定时计划、进度和历史备份");
    case "run": {
      requireArgs(none || (args.length === 1 && arg === "--watchdog"));
      const mode = modeFor(command);
      return exclusive("run", a => listen(a, mode), { mode, watchdog: !none });
    }
    case "start":
    case "restart": {
      requireArgs(none);
      const mode = modeFor(command);
      if (command === "restart") await stop();
      const pid = await start(mode);
      return console.log(`监听进程 PID ${pid}，模式 ${mode}。用 doctor 检查轮询`);
    }
    case "stop":
      requireArgs(none);
      await stop();
      return console.log("监听已停止");
    case "status":
    case "doctor":
      requireArgs(none || (args.length === 1 && arg === "--json"));
      return report(command === "doctor", !none);
    case "pending": {
      requireArgs(none || (args.length === 1 && arg === "--json"));
      const jobs = await update(account(), data => {
        recover(data);
        return data.jobs.map(publicJob);
      });
      return console.log(JSON.stringify(jobs, null, none ? 2 : 0));
    }
    case "hook":
      return hook(args);
    case "protect":
    case "renew":
    case "release":
    case "ack":
      requireArgs(args.length === 2);
      return update(account(), data => owned(data, arg, key, command));
    case "resolve":
      requireArgs(args.length === 2);
      return update(account(), data => resolve(data, arg, key));
    default:
      throw new BridgeError("未知命令，运行 --help 查看用法");
  }
}

try {
  await main(process.argv.slice(2));
} catch (e) {
  console.error("错误：" + diagnostic(e));
  process.exitCode = 1;
}
