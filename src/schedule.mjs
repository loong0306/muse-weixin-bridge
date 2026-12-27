import { randomUUID } from "node:crypto";
import { BridgeError, diagnostic, NotSent } from "./errors.mjs";
import { validateText } from "./content.mjs";
import { alive, readData, update } from "./state.mjs";
import { runtime } from "./runtime.mjs";
import { clientFor } from "./session.mjs";

const GRACE_MS = 15 * 60_000;

function dueDate(at) {
  const match = /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.exec(at);
  if (!match || !Number.isFinite(Date.parse(at)) || new Date(match[1]).toISOString().slice(0, 10) !== match[1]) {
    throw new BridgeError("请提供带时区的有效 ISO 日期时间");
  }
  return Date.parse(at);
}

function interval(every) {
  if (every === undefined) return 0;
  const parts = /^([1-9]\d{0,5})([mhd])$/.exec(every);
  const ms = parts && Number(parts[1]) * { m: 60_000, h: 3600_000, d: 86400_000 }[parts[2]];
  if (!ms || ms > 365 * 86400_000) throw new BridgeError("重复间隔为 1 分钟至 365 天，使用 m、h 或 d");
  return ms;
}

export function addSchedule(data, at, every, text, now = Date.now()) {
  const due = dueDate(at);
  if (due <= now) throw new BridgeError("首次发送时间必须晚于当前时间");
  validateText(text);
  if (data.schedules.length >= 100 || Buffer.byteLength(JSON.stringify(data.schedules)) + Buffer.byteLength(text) > 1024 * 1024) {
    throw new BridgeError("定时任务已达容量限制");
  }
  const task = { id: randomUUID(), due, everyMs: interval(every), text, state: "pending", attempts: 0 };
  data.schedules.push(task);
  return info(task);
}

function info({ id, due, everyMs, state, attempts, retryAt, error, lastSentAt, text }, showText = false) {
  return { id, at: new Date(due).toISOString(), everyMs, state, attempts, lastSentAt, error,
    retryAt: retryAt ? new Date(retryAt).toISOString() : undefined, text: showText ? text : undefined };
}

export function listSchedules(data, showText = false) {
  for (const task of data.schedules) {
    if (task.state === "sending" && !alive(task.pid)) {
      task.state = "unknown";
      delete task.pid;
    }
  }
  return data.schedules.map(task => info(task, showText));
}

function find(data, id) {
  const task = data.schedules.find(t => t.id === id);
  if (!task) throw new BridgeError("找不到该定时任务");
  return task;
}

function reset(task) {
  task.state = "pending";
  task.attempts = 0;
  delete task.error;
  delete task.retryAt;
  delete task.pid;
}

function advance(data, task, now) {
  task.lastSentAt = new Date(now).toISOString();
  data.lastScheduledAt = task.lastSentAt;
  if (!task.everyMs) data.schedules.splice(data.schedules.indexOf(task), 1);
  else {
    task.due += Math.max(1, Math.floor((now - task.due) / task.everyMs) + 1) * task.everyMs;
    reset(task);
  }
}

export function changeSchedule(data, id, decision, now = Date.now()) {
  listSchedules(data);
  const task = find(data, id);
  if (task.state === "sending") throw new BridgeError("定时任务正在发送");
  if (decision === "cancel") return data.schedules.splice(data.schedules.indexOf(task), 1);
  if (!["unknown", "failed", "missed"].includes(task.state)) throw new BridgeError("该任务无需核对");
  if (decision === "sent") return advance(data, task, now);
  if (decision !== "retry") throw new BridgeError("请指定 sent 或 retry");
  reset(task);
  task.retryAt = now;
}

export function takeDue(data, now = Date.now()) {
  listSchedules(data);
  if (data.health.pausedUntil > now || data.schedules.some(t => t.state === "sending")) return;
  const pending = data.schedules.filter(t => t.state === "pending").sort((a, b) => a.due - b.due);
  for (const task of pending) {
    if ((task.retryAt ?? task.due) > now) continue;
    if (!task.retryAt && task.everyMs) {
      // Skip missed intervals without drifting or emitting a burst on restart.
      task.due += Math.floor((now - task.due) / task.everyMs) * task.everyMs;
    }
    if (now - (task.retryAt ?? task.due) > GRACE_MS) {
      if (!task.everyMs || task.retryAt) task.state = "missed";
      else task.due += task.everyMs;
      continue;
    }
    task.state = "sending";
    task.pid = process.pid;
    task.attempts++;
    delete task.retryAt;
    return { id: task.id, text: task.text, contextToken: data.context };
  }
}

export async function tick(a, signal) {
  const work = await update(a, data => {
    const state = runtime();
    if (signal?.aborted || (state.pid && (state.mode !== "queue" || state.stopping))) return;
    return takeDue(data);
  });
  if (!work) return null;
  let failure;
  try {
    await clientFor(a).sendText({ to: a.ilinkUserId, text: work.text, contextToken: work.contextToken, signal });
  } catch (err) {
    failure = err;
  }
  return update(a, data => {
    const task = find(data, work.id);
    if (task.state !== "sending" || task.pid !== process.pid) throw new BridgeError("定时任务已变更");
    if (!failure) {
      advance(data, task, Date.now());
      return { id: work.id, state: "sent" };
    }
    delete task.pid;
    task.error = diagnostic(failure);
    task.state = failure instanceof NotSent ? (task.attempts < 3 ? "pending" : "failed") : "unknown";
    if (task.state === "pending") task.retryAt = Date.now() + task.attempts * 10_000;
    return { id: task.id, state: task.state, error: task.error };
  });
}

export async function runSchedules(a, signal, sleep, log) {
  while (!signal.aborted) {
    try {
      const { schedules, health } = readData(a);
      if (schedules.length && !(health.pausedUntil > Date.now())) {
        const result = await tick(a, signal);
        if (result) log("定时发送 " + result.state + (result.error ? "，" + result.error : ""));
      }
    } catch (err) {
      log("定时任务检查失败，" + diagnostic(err));
    }
    await sleep(5000, signal);
  }
}
