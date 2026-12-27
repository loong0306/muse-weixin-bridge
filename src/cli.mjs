#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { WeixinClient } from "./client.mjs";
import { BridgeError, diagnostic } from "./errors.mjs";
import { account, file, init, locked, setAccount, update } from "./state.mjs";
import { claimNext, owned, publicJob, recover, reply, resolve } from "./queue.mjs";
import { exclusive, modeFor, runtime, start, stop } from "./runtime.mjs";
import { login } from "./login.mjs";
import { listen } from "./listener.mjs";
import { report } from "./status.mjs";

const help = `muse-weixin-bridge 0.2.0
  login | logout                    扫码登录或移除本机凭证
  run                               前台回声测试，REPLY_MODE=queue 切换到队列
  start | stop | restart            管理后台监听，默认使用 queue
  status | doctor [--json]          查看进程、收发统计和轮询健康状态
  pending [--json]                  查看当前账号的未完成消息
  hook [--ensure-running]           领取一条，空闲时不输出
  reply <id> [--claim <key>] <文本或 --stdin>
  reply-image | reply-file <id> [--claim <key>] <路径>
  ack | release | renew <id> <key>  确认、退回或续期已领取的消息
  resolve <id> sent|retry           人工核对发送或处理结果
  send <@me 或 userId> <文本或 --stdin>
  send-image | send-file <@me 或 userId> <路径>`;

function requireArgs(ok) {
  if (!ok) throw new BridgeError("参数错误，运行 --help 查看用法");
}

function payload(kind, words) {
  if (kind === "text") {
    const text = words.length === 1 && words[0] === "--stdin" ? fs.readFileSync(0, "utf8") : words.join(" ");
    if (!text.trim()) throw new BridgeError("不能发送空文本");
    return { text };
  }
  requireArgs(words.length === 1 && words[0]);
  const source = fs.realpathSync(words[0]);
  const relative = path.relative(fs.realpathSync(file(".")), source);
  if (!relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
    throw new BridgeError("禁止发送桥接状态文件");
  }
  const stat = fs.statSync(source);
  if (!stat.isFile() || stat.size === 0 || stat.size > 50 * 1024 * 1024) {
    throw new BridgeError("请选择非空的普通文件，桥接本地限制为 50 MiB");
  }
  return { data: fs.readFileSync(source), fileName: path.basename(source) };
}

async function outgoing(command, [id, ...words]) {
  requireArgs(id);
  const [operation, kind = "text"] = command.split("-");
  const a = account();
  const client = new WeixinClient({ baseUrl: a.baseUrl, token: a.botToken });
  let claim;
  if (operation === "reply" && words[0] === "--claim") {
    words.shift();
    claim = words.shift();
    requireArgs(claim);
  }
  if (operation === "send" && id !== "@me" && id !== a.ilinkUserId) {
    throw new BridgeError("仅支持向登录本人发送");
  }
  const content = payload(kind, words);
  const deliver = ({ contextToken }) => {
    const params = { to: a.ilinkUserId, contextToken, ...content };
    if (kind === "file") return client.sendFile(params);
    if (kind === "image") return client.sendImage(params);
    return client.sendText(params);
  };
  if (operation === "send") {
    const contextToken = await update(a, data => data.context);
    await deliver({ contextToken });
  } else {
    await reply(a, id, claim, deliver);
  }
  console.log("已发送");
}

async function hook(watchdog) {
  if (watchdog && !(await start("queue", true))) return;
  const a = account();
  const job = await update(a, data => {
    const state = runtime();
    if (state.pid && state.mode !== "queue") throw new BridgeError("请先停止回声测试或登录");
    if (watchdog && (!state.watch || state.stopping)) return null;
    return claimNext(data);
  });
  if (job) console.log(JSON.stringify(job));
}

async function main([command, ...args]) {
  if (!command || ["--help", "-h", "help"].includes(command)) return console.log(help);
  init();
  const [arg, key] = args;
  const none = args.length === 0;
  if (["send", "send-file", "send-image", "reply", "reply-file", "reply-image"].includes(command)) {
    return outgoing(command, args);
  }
  switch (command) {
    case "login":
      requireArgs(none);
      return exclusive("login", login);
    case "logout":
      requireArgs(none);
      await stop();
      await exclusive("logout", () => locked(() => setAccount(null)));
      return console.log("本地凭证已移除，保留分账号存放的未完成任务和进度");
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
      requireArgs(none || (args.length === 1 && arg === "--ensure-running"));
      return hook(!none);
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
