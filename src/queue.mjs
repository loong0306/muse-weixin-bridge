import { createHash, randomUUID } from "node:crypto";
import { MessageState, MessageType } from "./client.mjs";
import { parseItems } from "./content.mjs";
import { BridgeError, checkResponse, NotSent, diagnostic } from "./errors.mjs";
import { alive, update } from "./state.mjs";
import { requireActive } from "./session.mjs";
import { runtime } from "./runtime.mjs";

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
  let rejected = 0;
  let context;
  for (const msg of response.msgs ?? []) {
    if (msg?.message_type !== MessageType.USER || msg.from_user_id !== userId || msg.group_id) continue;
    if (msg.message_state === MessageState.NEW || msg.message_state === MessageState.GENERATING ||
        (Array.isArray(msg.item_list) && msg.item_list.some(i => i?.is_completed === false))) continue;
    let content;
    try {
      if (msg.message_id != null && !["string", "number"].includes(typeof msg.message_id)) {
        throw new BridgeError("消息 ID 无效");
      }
      if (msg.message_state != null && msg.message_state !== MessageState.FINISH) throw new BridgeError("消息状态异常");
      content = parseItems(msg.item_list);
    } catch (error) {
      if (!(error instanceof BridgeError)) throw error;
      rejected++;
      continue;
    }
    const messageId = inboundId(msg);
    if (seen.has(messageId) || active.has(messageId)) continue;
    const contextToken = typeof msg.context_token === "string" ? msg.context_token : null;
    if (contextToken) context = contextToken;
    const job = { messageId, from: userId, at: new Date(now).toISOString(), ...content, contextToken,
      state: "pending", attempts: 0 };
    // Optional upstream timestamp. Ignore absent, second-based and future
    // values. The difference also includes any skew between clocks.
    const timestamp = msg.create_time_ms;
    const created = typeof timestamp === "string" && /^\d{13}$/.test(timestamp) ? Number(timestamp) : timestamp;
    if (Number.isSafeInteger(created) && created >= 1e12 && created <= now) job.inboundMs = now - created;
    seen.add(messageId);
    accepted.push(job);
  }
  if (mode === "queue" && accepted.length) {
    const jobs = data.jobs.concat(accepted);
    if (jobs.length > 1000 || Buffer.byteLength(JSON.stringify(jobs)) > 16 * 1024 * 1024) {
      throw new BridgeError("待办已达容量限制，请先处理积压消息");
    }
    data.jobs = jobs;
  }
  if (rejected) {
    data.rejectedMessages = (data.rejectedMessages ?? 0) + rejected;
    data.lastRejectedAt = new Date(now).toISOString();
  }
  if (context) data.context = context;
  const cursor = response.get_updates_buf;
  if (typeof cursor === "string" && cursor.trim()) data.cursor = cursor;
  data.seen = [...seen].slice(-SEEN_LIMIT);
  daily(data, now).received += accepted.length;
  if (!(data.health.pausedUntil > now)) data.health = { failures: 0 };
  data.health.lastPollAt = new Date(now).toISOString();
  return accepted;
}

function postpone(job, now) {
  job.state = job.protected ? "unknown" : job.attempts >= MAX_ATTEMPTS ? "failed" : "pending";
  if (job.state === "pending") job.retryAt = now + 10_000 * job.attempts;
  delete job.claim;
  delete job.claimedAt;
  delete job.claimedBy;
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

export function publicJob({ messageId, at, text, media, state, attempts, retryAt, until, attachments, quote, protected: marked }) {
  const files = attachments?.map(({ kind, name, downloadable, durationMs, transcript }, index) =>
    ({ index, kind, name, downloadable, durationMs, transcript }));
  return { messageId, at, text, media, state, attempts, retryAt, until, quote, attachments: files, protected: marked };
}

export function claimNext(data, now = Date.now(), source = "hook") {
  if (source === "hook") data.lastHookAt = new Date(now).toISOString();
  if (data.health.pausedUntil > now) return null;
  recover(data, now);
  if (data.jobs.some(j => ["claimed", "sending"].includes(j.state))) return null;
  const job = data.jobs.find(j => j.state === "pending");
  if (!job || job.retryAt > now) return null;
  data.lastClaimAt = new Date(now).toISOString();
  job.state = "claimed";
  job.attempts++;
  job.claim = randomUUID();
  job.claimedAt = now;
  job.claimedBy = source;
  job.until = now + LEASE_MS;
  delete job.retryAt;
  return { ...publicJob(job), claim: job.claim };
}

function find(data, id) {
  const job = data.jobs.find(j => j.messageId === id);
  if (!job) throw new BridgeError("找不到该待办，可能已经处理");
  return job;
}

function finish(data, job, now = Date.now()) {
  data.jobs.splice(data.jobs.indexOf(job), 1);
  daily(data, now).replied++;
  data.lastReplyAt = new Date(now).toISOString();
}

function recordTiming(data, job, sendStart, sendEnd) {
  const received = Date.parse(job.at);
  if (!(received <= job.claimedAt && job.claimedAt <= sendStart && sendStart <= sendEnd)) return;
  data.lastReplyTiming = {
    at: data.lastReplyAt, source: job.claimedBy, inboundMs: job.inboundMs ?? null,
    queueMs: job.claimedAt - received, processingMs: sendStart - job.claimedAt, sendMs: sendEnd - sendStart,
  };
}

export function resolve(data, id, decision) {
  recover(data);
  const job = find(data, id);
  if (!["unknown", "failed"].includes(job.state)) throw new BridgeError("仅可核对 unknown 或 failed 的待办");
  if (decision === "sent") return finish(data, job);
  if (decision !== "retry") throw new BridgeError("请指定 sent 或 retry");
  job.state = "pending";
  job.attempts = 0;
  delete job.protected;
  delete job.retryAt;
}

export function owned(data, id, claim, action, now = Date.now()) {
  recover(data, now);
  const job = find(data, id);
  if (!claim || job.state !== "claimed" || job.claim !== claim) {
    throw new BridgeError("领取凭证不符或已过期，请勿继续处理");
  }
  if (action === "release") return postpone(job, now);
  if (action === "protect") {
    requireActive(data, now);
    job.protected = true;
    job.until = now + LEASE_MS;
    return;
  }
  if (action === "inspect") {
    requireActive(data, now);
    return job;
  }
  if (action === "renew") {
    job.until = now + LEASE_MS;
    return;
  }
  if (action === "ack") return finish(data, job);
  throw new BridgeError("未知操作");
}

// Mark sending durably before calling WeChat. When a request may have reached
// the server, only explicit human reconciliation can put it back in the queue.
export async function reply(a, id, claim, send, { requireConfirmation = false, takeNext = false } = {}) {
  if (takeNext && (!claim || requireConfirmation)) throw new BridgeError("--next 仅适用于已领取且无需人工确认的回复");
  const job = await update(a, data => {
    const now = Date.now();
    requireActive(data, now);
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
  let accepted = false;
  let failure;
  const sendStart = Date.now();
  try {
    await send(job);
    accepted = true;
  } catch (err) {
    failure = err;
  }
  const sendEnd = Date.now();
  const result = await update(a, data => {
    const current = find(data, id);
    if (current.state !== "sending" || current.pid !== process.pid) throw new BridgeError("回复状态已变化");
    // An accepted native voice message may never appear on the phone.
    if (accepted && !requireConfirmation) {
      const now = Date.now();
      finish(data, current, now);
      if (claim) recordTiming(data, job, sendStart, sendEnd);
      if (!takeNext) return;
      // Finish and claim in the same write. A concurrent Hook must never
      // receive the same task, or start working on it before this reply.
      const control = runtime();
      const stopped = control.stopping || control.watch === false || (control.pid && control.mode !== "queue");
      return { sent: true, next: stopped ? null : claimNext(data, now, "next") };
    }
    if (failure instanceof NotSent) postpone(current, Date.now());
    else {
      current.state = "unknown";
      delete current.pid;
    }
    return current.state;
  });
  if (!accepted) throw new BridgeError(`回复失败 (${result})，${diagnostic(failure)}`);
  return result;
}
