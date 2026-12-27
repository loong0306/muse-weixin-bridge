#!/usr/bin/env node
// CLI: login | run | status | send <userId> <text...>
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { WeixinClient, MessageType, extractInbound, DEFAULT_BASE_URL } from "./client.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const STATE = path.join(ROOT, ".state");
const ACCOUNT_FILE = path.join(STATE, "account.json");
const SYNC_FILE = path.join(STATE, "sync.json");
const INBOX_FILE = path.join(STATE, "inbox.jsonl");
const QR_FILE = path.join(STATE, "login-qr.png");

fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
function loadJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return fallback;
  }
}
function loadAccount() {
  const account = loadJson(ACCOUNT_FILE);
  if (!account?.botToken) throw new Error("尚未登录，先运行: node src/cli.mjs login");
  return account;
}
function clientFromAccount(account) {
  return new WeixinClient({ baseUrl: account.baseUrl || DEFAULT_BASE_URL, token: account.botToken });
}

async function askPin() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const pin = await new Promise((r) => rl.question("手机上显示的 PIN 数字: ", r));
  rl.close();
  return pin.trim();
}

async function login() {
  const existing = loadJson(ACCOUNT_FILE);
  const localTokenList = existing?.botToken ? [existing.botToken] : [];
  let client = new WeixinClient({});
  let refreshes = 0;

  for (;;) {
    const qr = await client.fetchQRCode({ localTokenList });
    if (!qr.qrcode || !qr.qrcode_img_content) throw new Error(`取二维码失败: ${JSON.stringify(qr)}`);
    await QRCode.toFile(QR_FILE, qr.qrcode_img_content, { width: 640, margin: 2 });
    log(`二维码已生成: ${QR_FILE}`);
    log(`二维码链接: ${qr.qrcode_img_content}`);
    log("请用微信扫码并确认授权，等待中…");

    let verifyCode;
    let scanned = false;
    for (;;) {
      let status;
      try {
        status = await client.pollQRStatus(qr.qrcode, verifyCode);
      } catch (err) {
        // Protocol doc: poll failure counts as "wait".
        log(`轮询失败（按 wait 处理）: ${err.message}`);
        await sleep(1000);
        continue;
      }
      const s = status.status ?? "";
      if (s.includes("need_verifycode")) {
        verifyCode = await askPin();
        continue;
      }
      verifyCode = undefined;
      if (s === "wait") continue;
      if (s === "scaned") {
        if (!scanned) log("已扫码，等待手机确认…");
        scanned = true;
        continue;
      }
      if (s === "scaned_but_redirect" && status.redirect_host) {
        client = new WeixinClient({ baseUrl: `https://${status.redirect_host}` });
        log(`重定向到 ${status.redirect_host} 继续轮询`);
        continue;
      }
      if (s === "binded_redirect") {
        log("这个 Bot 已经绑定过，不再签发新凭证。");
        return;
      }
      if (s === "expired" || s === "verify_code_blocked") {
        refreshes += 1;
        if (refreshes > 3) throw new Error("二维码多次过期/锁定，请稍后再试");
        log(`二维码${s === "expired" ? "过期" : "被锁定"}，刷新第 ${refreshes} 次…`);
        break; // outer loop fetches a fresh QR
      }
      if (s === "confirmed") {
        const account = {
          botToken: status.bot_token,
          ilinkBotId: status.ilink_bot_id,
          ilinkUserId: status.ilink_user_id,
          baseUrl: status.baseurl || DEFAULT_BASE_URL,
          loginAt: new Date().toISOString(),
        };
        saveJson(ACCOUNT_FILE, account);
        log(`登录成功 botId=${account.ilinkBotId} userId=${account.ilinkUserId} baseUrl=${account.baseUrl}`);
        log("凭证已保存到 .state/account.json (0600)，不要外发。");
        return;
      }
      log(`未知状态: ${s}，继续轮询`);
      await sleep(1000);
    }
  }
}

async function run() {
  const account = loadAccount();
  const client = clientFromAccount(account);
  const sync = loadJson(SYNC_FILE, { getUpdatesBuf: "", seenIds: [], contexts: {} });
  const seen = new Set(sync.seenIds ?? []);
  let failures = 0;

  try {
    await client.notifyStart();
    log("notifyStart ok");
  } catch (err) {
    log(`notifyStart 失败（忽略）: ${err.message}`);
  }
  log(`开始监听 userId=${account.ilinkUserId}，只回复本人，Ctrl+C 停止`);

  process.on("SIGINT", async () => {
    try {
      await client.notifyStop();
    } catch {}
    process.exit(0);
  });

  for (;;) {
    let resp;
    try {
      resp = await client.getUpdates(sync.getUpdatesBuf ?? "");
    } catch (err) {
      failures += 1;
      const delay = failures >= 3 ? 30_000 : 2_000;
      log(`getUpdates 出错 (${failures}): ${err.message}，${delay / 1000}s 后重试`);
      await sleep(delay);
      continue;
    }
    if (resp.ret !== undefined && resp.ret !== 0) {
      if (resp.ret === -14 || resp.errcode === -14) {
        log("会话暂停（-14），等 60s 再试；若持续出现需要重新登录");
        await sleep(60_000);
        continue;
      }
      failures += 1;
      log(`getUpdates ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg ?? ""}`);
      await sleep(failures >= 3 ? 30_000 : 2_000);
      continue;
    }
    failures = 0;
    if (resp.get_updates_buf !== undefined) sync.getUpdatesBuf = resp.get_updates_buf;

    for (const msg of resp.msgs ?? []) {
      const id = String(msg.message_id ?? "");
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      if (msg.message_type !== MessageType.USER) continue;
      const { text, media } = extractInbound(msg);
      const from = msg.from_user_id ?? "";
      if (msg.context_token) sync.contexts[from] = msg.context_token;
      const record = {
        at: new Date().toISOString(),
        messageId: id,
        from,
        text,
        media,
        contextToken: msg.context_token ?? null,
      };
      fs.appendFileSync(INBOX_FILE, JSON.stringify(record) + "\n", { mode: 0o600 });
      log(`收到 from=${from} text=${JSON.stringify(text)} media=${media.join(",") || "-"}`);

      if (from !== account.ilinkUserId) {
        log("非本人消息，只记录不回复");
        continue;
      }
      if (process.env.REPLY_MODE !== "echo") {
        log("队列模式：已记录，等待小布丁处理回复");
        // Instant feedback: show "typing..." while the agent wakes up.
        // Refresh every 5s until this message is marked replied (max 2 min).
        const msgId = record.messageId;
        (async () => {
          try {
            const cfg = await client.getConfig({ ilinkUserId: from, contextToken: record.contextToken });
            const ticket = cfg.typing_ticket;
            if (!ticket) return;
            for (let i = 0; i < 24; i++) {
              const replied = loadJson(path.join(STATE, "replied.json"), []);
              if (replied.includes(msgId)) break;
              await client.sendTyping({ ilinkUserId: from, typingTicket: ticket, status: 1 });
              await sleep(5000);
            }
            await client.sendTyping({ ilinkUserId: from, typingTicket: ticket, status: 2 }).catch(() => {});
          } catch (e) {
            log(`typing 失败（忽略）: ${e.message}`);
          }
        })();
        continue;
      }
      const reply = text
        ? `小布丁收到啦🍮 你说的是：「${text}」\n（微信桥接 v0.1 回声测试，通了就说明收发闭环 OK）`
        : `小布丁收到啦🍮 收到${media.join("、") || "一条消息"}，媒体处理下一步再接。`;
      try {
        const sent = await client.sendText({ to: from, text: reply, contextToken: msg.context_token });
        log(`已回复 messageId=${sent.messageId ?? sent.clientId}`);
      } catch (err) {
        log(`回复失败: ${err.message}`);
      }
    }
    sync.seenIds = [...seen].slice(-1000);
    saveJson(SYNC_FILE, sync);
  }
}

async function send(userId, text) {
  const account = loadAccount();
  const client = clientFromAccount(account);
  const sync = loadJson(SYNC_FILE, { contexts: {} });
  const sent = await client.sendText({
    to: userId,
    text,
    contextToken: sync.contexts?.[userId],
  });
  log(`已发送 messageId=${sent.messageId ?? sent.clientId}`);
}

async function sendMedia(userId, filePath, kind) {
  if (!userId || !filePath) throw new Error(`用法: node src/cli.mjs send-${kind} <userId> <filePath>`);
  const account = loadAccount();
  const client = clientFromAccount(account);
  const sync = loadJson(SYNC_FILE, { contexts: {} });
  const data = fs.readFileSync(filePath);
  const contextToken = sync.contexts?.[userId];
  const sent =
    kind === "image"
      ? await client.sendImage({ to: userId, data, contextToken })
      : await client.sendFile({ to: userId, data, fileName: path.basename(filePath), contextToken });
  log(`已发送${kind === "image" ? "图片" : "文件"} ${path.basename(filePath)} (${data.length} bytes) messageId=${sent.messageId ?? sent.clientId}`);
}

function status() {
  const account = loadJson(ACCOUNT_FILE);
  if (!account) return log("未登录");
  log(
    `已登录 botId=${account.ilinkBotId} userId=${account.ilinkUserId} baseUrl=${account.baseUrl} loginAt=${account.loginAt}`,
  );
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === "login") await login();
  else if (cmd === "run") await run();
  else if (cmd === "status") status();
  else if (cmd === "send") await send(args[0], args.slice(1).join(" "));
  else if (cmd === "send-image") await sendMedia(args[0], args[1], "image");
  else if (cmd === "send-file") await sendMedia(args[0], args[1], "file");
  else {
    console.log("用法: node src/cli.mjs login|run|status|send <userId> <text...>|send-image <userId> <path>|send-file <userId> <path>");
    process.exit(1);
  }
} catch (err) {
  console.error(`错误: ${err.message}`);
  process.exit(1);
}
