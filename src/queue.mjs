import { createHash, randomUUID } from "node:crypto";
import { extractInbound, MessageType } from "./client.mjs";
import { BridgeError, checkResponse, NotSent, diagnostic } from "./errors.mjs";
import { alive, update } from "./state.mjs";

export const LEASE_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;
const SEEN_LIMIT = 4096;

export function daily(data, now = Date.now()) {
  const date = new Date(now);
  const day = new Date(now - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
  if (data.today?.day !== day) data.today = { day, received: 0, replied: 0 };
  return data.today;
}

function inboundId(msg) {
  const id = String(msg.message_id ?? "");
  if (/^[A-Za-z0-9_-]{1,128}$/.test(id) && id !== "0") return id;
  // Old clients may only send a seq or client_id. Keep a stable replay key.
  const key = [msg.client_id, msg.seq, msg.create_time_ms, msg.context_token, msg.item_list];
  return "local-" + createHash("sha256").update(JSON.stringify(key)).digest("hex");
}

// Cursor, deduplication and jobs commit in one atomic file replacement.
export function ingest(data, response, userId, mode, now = Date.now()) {
  checkResponse("getUpdates", response);
  if (response.msgs != null && !Array.isArray(response.msgs)) throw new BridgeError("消息列表无效");
  const seen = new Set(data.seen);
  const active = new Set(data.jobs.map(j => j.messageId));
  const accepted = [];
  for (const msg of response.msgs ?? []) {
    if (msg?.message_type !== MessageType.USER || msg.from_user_id !== userId || msg.group_id) continue;
    const messageId = inboundId(msg);
    if (seen.has(messageId) || active.has(messageId)) continue;
    const { text, media } = extractInbound(msg);
    const contextToken = typeof msg.context_token === "string" ? msg.context_token : null;
    if (contextToken) data.context = contextToken;
    const job = { messageId, from: userId, at: new Date(now).toISOString(), text, media, contextToken,
      state: "pending", attempts: 0 };
    seen.add(messageId);
    accepted.push(job);
    if (mode === "queue") data.jobs.push(job);
  }
  const cursor = response.get_updates_buf;
  if (typeof cursor === "string" && cursor.trim()) data.cursor = cursor;
  data.seen = [...seen].slice(-SEEN_LIMIT);
  daily(data, now).received += accepted.length;
  data.health = { lastPollAt: new Date(now).toISOString(), failures: 0 };
  return accepted;
}

function postpone(job, now) {
  job.state = job.attempts >= MAX_ATTEMPTS ? "failed" : "pending";
  if (job.state === "pending") job.retryAt = now + 10_000 * job.attempts;
  delete job.claim;
  delete job.until;
  delete job.pid;
}

export function recover(data, now = Date.now()) {
  for (const job of data.jobs) {
    if (job.state === "claimed" && job.until <= now) postpone(job, now);
    if (job.state === "sending" && !alive(job.pid)) {
      job.state = "unknown";
      delete job.pid;
    }
  }
}

export function publicJob({ messageId, at, text, media, state, attempts, retryAt, until }) {
  return { messageId, at, text, media, state, attempts, retryAt, until };
}

export function claimNext(data, now = Date.now()) {
  recover(data, now);
  if (data.jobs.some(j => ["claimed", "sending"].includes(j.state))) return null;
  const job = data.jobs.find(j => j.state === "pending" && !(j.retryAt > now));
  if (!job) return null;
  job.state = "claimed";
  job.attempts++;
  job.claim = randomUUID();
  job.until = now + LEASE_MS;
  delete job.retryAt;
  return { ...publicJob(job), claim: job.claim };
}

function find(data, id) {
  const job = data.jobs.find(j => j.messageId === id);
  if (!job) throw new BridgeError("找不到该待办，可能已经处理");
  return job;
}

function finish(data, job) {
  data.jobs.splice(data.jobs.indexOf(job), 1);
  daily(data).replied++;
}

export function resolve(data, id, decision) {
  recover(data);
  const job = find(data, id);
  if (!["unknown", "failed"].includes(job.state)) throw new BridgeError("仅可核对 unknown 或 failed 的待办");
  if (decision === "sent") return finish(data, job);
  if (decision !== "retry") throw new BridgeError("请指定 sent 或 retry");
  job.state = "pending";
  job.attempts = 0;
  delete job.retryAt;
}

export function owned(data, id, claim, action, now = Date.now()) {
  recover(data, now);
  const job = find(data, id);
  if (!claim || job.state !== "claimed" || job.claim !== claim) {
    throw new BridgeError("领取凭证不符或已过期，请勿继续处理");
  }
  if (action === "release") return postpone(job, now);
  if (action === "renew") {
    job.until = now + LEASE_MS;
    return;
  }
  if (action === "ack") return finish(data, job);
  throw new BridgeError("未知操作");
}

// Mark sending durably before calling WeChat. When a request may have reached
// the server, only explicit human reconciliation can put it back in the queue.
export async function reply(a, id, claim, send) {
  const job = await update(a, data => {
    const now = Date.now();
    recover(data, now);
    const current = find(data, id);
    if (claim) {
      owned(data, id, claim, "renew", now);
    } else if (current.state === "pending" && !(current.retryAt > now) && current.attempts === 0) {
      current.attempts++;
    } else {
      throw new BridgeError("待办已领取、正在重试或需要人工核对，不能直接回复");
    }
    delete current.claim;
    delete current.until;
    current.state = "sending";
    current.pid = process.pid;
    return current;
  });
  let delivered = false;
  let failure;
  try {
    await send(job);
    delivered = true;
  } catch (err) {
    failure = err;
  }
  const state = await update(a, data => {
    const current = find(data, id);
    if (current.state !== "sending" || current.pid !== process.pid) throw new BridgeError("回复状态已变化");
    if (delivered) return finish(data, current);
    if (failure instanceof NotSent) postpone(current, Date.now());
    else {
      current.state = "unknown";
      delete current.pid;
    }
    return current.state;
  });
  if (!delivered) throw new BridgeError(`回复失败 (${state})，${diagnostic(failure)}`);
}
