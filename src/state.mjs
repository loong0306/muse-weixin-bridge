import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BridgeError } from "./errors.mjs";

const root = path.resolve(process.env.MUSE_WEIXIN_STATE_DIR || fileURLToPath(new URL("../.state/", import.meta.url)));
export const file = name => path.join(root, name);
const accounts = file("accounts");
const accountFile = file("account.json");
const inbox = file("inbox.jsonl");
const mediaDir = file("media");
const cacheKey = claim => createHash("sha256").update(claim).digest("hex");

function ensureMediaDir() {
  fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(mediaDir);
  if (!info.isDirectory() || (process.platform !== "win32" && (info.mode & 0o077))) {
    throw new BridgeError("请检查私有媒体目录及权限");
  }
}

export function saveMedia(claim, index, extension, bytes) {
  ensureMediaDir();
  const target = path.join(mediaDir, cacheKey(claim) + "-" + index + "." + extension);
  atomicWrite(target, bytes);
  return target;
}

// Only remove files created by this bridge. Discard expired downloads even
// after a process crash, on the next queue update or change of account.
function pruneMedia(jobs) {
  if (!fs.existsSync(mediaDir)) return;
  ensureMediaDir();
  const keep = new Set(jobs.filter(j => j.claim && j.until > Date.now()).map(j => cacheKey(j.claim)));
  for (const name of fs.readdirSync(mediaDir)) {
    const match = /^([a-f0-9]{64})-\d+\.(?:bin|jpg|png|gif|webp|mp4|wav)$/.exec(name);
    if (match && !keep.has(match[1])) fs.rmSync(path.join(mediaDir, name), { force: true });
  }
}

export function init() {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory()) throw new BridgeError("请使用独立的本地状态目录");
  if (process.platform !== "win32" && (fs.statSync(root).mode & 0o077)) {
    throw new BridgeError("状态目录权限过宽，请设置为 0700");
  }
}

export function readJson(target, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(target, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    if (e instanceof SyntaxError) throw new BridgeError("状态文件损坏，请先备份并检查 " + path.basename(target));
    throw e;
  }
}

export function atomicWrite(target, bytes) {
  const temp = target + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function writeJson(target, value) {
  atomicWrite(target, JSON.stringify(value) + "\n");
}

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== "ESRCH";
  }
}

// Publish a *nonempty* directory atomically. A contender cannot replace it.
// A dead owner's unique filename prevents two cleaners from unlinking a new lock.
export async function locked(operation) {
  const lock = file("write.lock");
  const owner = process.pid + "-" + randomUUID();
  const stage = file("." + owner);
  fs.mkdirSync(stage, { mode: 0o700 });
  fs.writeFileSync(path.join(stage, owner), "", { mode: 0o600 });
  let acquired = false;
  try {
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        fs.renameSync(stage, lock);
        acquired = true;
        break;
      } catch (err) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(err.code)) throw err;
        if (Date.now() > deadline) throw new BridgeError("本地状态正被占用，请稍后重试");
        try {
          const [name] = fs.readdirSync(lock);
          if (name && /^\d+-[a-f0-9-]+$/.test(name) && !alive(Number(name.split("-")[0]))) {
            fs.unlinkSync(path.join(lock, name));
          }
          fs.rmdirSync(lock); // only succeeds if empty
        } catch (e) {
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(e.code)) throw e;
        }
        await delay(15);
      }
    }
    return operation(); // synchronous, no network or user input under this lock
  } finally {
    const dir = acquired ? lock : stage;
    fs.unlinkSync(path.join(dir, owner));
    try {
      fs.rmdirSync(dir);
    } catch (err) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(err.code)) throw err;
    }
  }
}

export function validateAccount(value) {
  const fields = [value?.ilinkUserId, value?.ilinkBotId, value?.botToken];
  if (!fields.every(s => typeof s === "string" && s.trim())) {
    throw new BridgeError("登录凭证不完整，请先备份并移走 account.json 再登录");
  }
  return value;
}

export function account(required = true) {
  const current = readJson(accountFile);
  if (current) return validateAccount(current);
  if (required) throw new BridgeError("尚未登录，请先运行 login");
  return null;
}

function dataFile(a) {
  const key = JSON.stringify([a.ilinkBotId, a.ilinkUserId]);
  return path.join(accounts, createHash("sha256").update(key).digest("hex") + ".json");
}

function validSchedule(task) {
  return typeof task?.id === "string" && task.id.length > 0 &&
    typeof task.text === "string" && task.text.trim() &&
    Number.isSafeInteger(task.due) && task.due > 0 && task.due < 8640000000000000 &&
    (task.everyMs === 0 || (Number.isSafeInteger(task.everyMs) && task.everyMs >= 60_000 && task.everyMs <= 365 * 86400_000)) &&
    (task.retryAt === undefined || (Number.isSafeInteger(task.retryAt) && task.retryAt > 0)) &&
    Number.isInteger(task.attempts) && task.attempts >= 0 &&
    ["pending", "sending", "unknown", "failed", "missed"].includes(task.state);
}

export function readData(a) {
  const data = readJson(dataFile(a), {
    version: 2, cursor: "", seen: [], jobs: [], health: { failures: 0 },
  });
  if (data?.version !== 2 || typeof data.cursor !== "string" || !Array.isArray(data.seen) ||
      !Array.isArray(data.jobs) || !data.health || data.jobs.some(j => j?.from !== a.ilinkUserId) ||
      (data.schedules !== undefined && (!Array.isArray(data.schedules) ||
        !data.schedules.every(validSchedule) || new Set(data.schedules.map(task => task.id)).size !== data.schedules.length))) {
    throw new BridgeError("队列格式异常，已停止处理");
  }
  // 0.2 stored an hour-long session pause in the same field as short network retries.
  const { health } = data;
  if (!health.pausedUntil && health.retryAt > Date.now() &&
      (health.error?.includes?.("(-14)") || health.retryAt - Date.parse(health.lastFailureAt) > 30_000)) {
    health.pausedUntil = health.retryAt;
  }
  data.schedules ??= [];
  return data;
}

// A human-readable snapshot, never a second source of truth. No tokens or claim keys.
function snapshot(data) {
  const lines = data.jobs.map(({ at, messageId, from, text, media, state }) =>
    JSON.stringify({ at, messageId, from, text, media, state }) + "\n");
  atomicWrite(inbox, lines.join(""));
}

// Run under locked() before any v2 writes. Legacy messages can include echo tests
// and other senders, so never submit them to an agent automatically.
export function prepare() {
  if (fs.existsSync(accounts)) return;
  const old = account(false);
  const archive = file("legacy-v1");
  for (const name of ["sync.json", "replied.json", "inbox.jsonl", "listener.log"]) {
    if (!fs.existsSync(file(name))) continue;
    fs.mkdirSync(archive, { mode: 0o700, recursive: true });
    const destination = path.join(archive, name);
    if (fs.existsSync(destination)) throw new BridgeError("升级备份已存在，请检查 legacy-v1");
    fs.renameSync(file(name), destination);
  }
  const legacy = readJson(path.join(archive, "sync.json"));
  const staging = fs.mkdtempSync(file(".accounts-"));
  if (old && legacy) {
    const data = readData(old);
    if (typeof legacy.getUpdatesBuf === "string") data.cursor = legacy.getUpdatesBuf;
    if (Array.isArray(legacy.seenIds)) data.seen = legacy.seenIds.slice(-1000).map(String);
    const context = legacy.contexts?.[old.ilinkUserId];
    if (typeof context === "string") data.context = context;
    writeJson(path.join(staging, path.basename(dataFile(old))), data);
  }
  fs.renameSync(staging, accounts);
}

export function setAccount(next) {
  if (!next) {
    // Local revocation must not depend on parsing credentials or the queue.
    fs.rmSync(accountFile, { force: true });
    if (fs.existsSync(accounts)) fs.rmSync(inbox, { force: true });
    pruneMedia([]);
    return;
  }
  prepare();
  validateAccount(next);
  const data = readData(next);
  for (const task of [...data.jobs, ...data.schedules]) {
    if (!["claimed", "sending"].includes(task.state)) continue;
    task.state = "unknown";
    delete task.claim;
    delete task.until;
    delete task.pid;
  }
  data.health = { failures: 0 };
  writeJson(dataFile(next), data);
  fs.rmSync(inbox, { force: true });
  pruneMedia([]);
  writeJson(accountFile, { ...next, grantId: randomUUID() });
  snapshot(data);
}

export function assertGrant(a) {
  const control = readJson(file("runtime.json"), {});
  if (control.role !== "run" && alive(control.pid)) throw new BridgeError("正在切换账号，请稍后重试");
  const current = account();
  if (current.grantId !== a.grantId || current.botToken !== a.botToken || dataFile(current) !== dataFile(a)) {
    throw new BridgeError("登录身份已变更，请重新执行");
  }
}

export async function update(a, change, { refresh = false } = {}) {
  return locked(() => {
    prepare();
    assertGrant(a);
    const data = readData(a);
    const before = JSON.stringify(data);
    const jobs = JSON.stringify(data.jobs);
    const result = change(data);
    if (JSON.stringify(data) !== before) writeJson(dataFile(a), data);
    if (refresh || JSON.stringify(data.jobs) !== jobs) snapshot(data);
    pruneMedia(data.jobs);
    return result;
  });
}
