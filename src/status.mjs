import fs from "node:fs";
import { account, file, readData } from "./state.mjs";
import { daily, recover } from "./queue.mjs";
import { runtime } from "./runtime.mjs";
import { listSchedules } from "./schedule.mjs";

export function inspect() {
  const a = account(false);
  const state = runtime();
  const data = a && readData(a);
  const running = Boolean(state.pid && state.role === "run");
  const issues = [];
  if (!a) issues.push("本地无有效凭证，请运行 login");
  if (!running) issues.push("监听未运行");
  if (state.pid && state.stopping) issues.push("正在停止");
  const health = data?.health ?? {};
  const counts = { pending: 0, claimed: 0, sending: 0, unknown: 0, failed: 0 };
  const schedules = { pending: 0, sending: 0, unknown: 0, failed: 0, missed: 0 };
  if (data) {
    recover(data);
    for (const job of data.jobs) counts[job.state]++;
    for (const task of listSchedules(data)) schedules[task.state]++;
    const stale = data.jobs.some(j => j.state === "pending" && !(j.retryAt > Date.now()) &&
      Date.now() - Date.parse(j.at) > 300_000);
    if (stale) issues.push(!data.lastHookAt || Date.now() - Date.parse(data.lastHookAt) > 300_000
      ? "待办积压超过五分钟，请检查 Muse Hook 是否运行" : "待办积压超过五分钟，请检查处理速度和任务续期");
    if (Date.now() - Date.parse(data.lastRejectedAt) < 3600_000) issues.push("最近一小时已跳过异常消息");
    if (schedules.unknown || schedules.failed || schedules.missed) issues.push("有定时任务待核对，请运行 schedule list");
    if (schedules.pending && (!running || state.mode !== "queue")) issues.push("定时任务等待 queue 监听启动");
  }
  if (running && (!health.lastPollAt || health.lastPollAt < state.startedAt)) {
    issues.push("本次启动后尚未成功轮询");
  } else if (running && Date.now() - Date.parse(health.lastPollAt) > 120_000) {
    issues.push("上次成功轮询已超过两分钟");
  }
  if (health.failures) issues.push("请检查轮询错误和重试时间");
  if (health.pausedUntil > Date.now()) issues.push("微信会话已暂停，新领取和发送已停用");
  if (counts.unknown || counts.failed) issues.push("有待核对的消息，请运行 pending");
  if (a && process.platform !== "win32" && (fs.statSync(file("account.json")).mode & 0o077)) {
    issues.push("account.json 权限过宽，请设置为 0600");
  }
  const oldestAt = data?.jobs[0]?.at ?? null;
  const claimed = data?.jobs.find(job => job.state === "claimed");
  return {
    node: process.version, loggedInLocally: Boolean(a), running, pid: running ? state.pid : null,
    mode: running ? state.mode : null, startedAt: running ? state.startedAt : null,
    watchdogEnabled: Boolean(state.watch), lastPollAt: health.lastPollAt ?? null,
    failures: health.failures ?? 0, lastError: health.error ?? null,
    retryAt: health.retryAt ? new Date(health.retryAt).toISOString() : null,
    pausedUntil: health.pausedUntil > Date.now() ? new Date(health.pausedUntil).toISOString() : null,
    lastHookAt: data?.lastHookAt ?? null, lastClaimAt: data?.lastClaimAt ?? null,
    claimedForMs: claimed?.claimedAt != null ? Math.max(0, Date.now() - claimed.claimedAt) : null,
    lastReplyTiming: data?.lastReplyTiming ?? null,
    lastReplyAt: data?.lastReplyAt ?? null, rejectedMessages: data?.rejectedMessages ?? 0,
    schedules, lastScheduledAt: data?.lastScheduledAt ?? null,
    today: daily(data ?? {}), counts, oldestAt, legacyBackup: fs.existsSync(file("legacy-v1")), issues,
  };
}

export function report(doctor, json) {
  const s = inspect();
  const timing = s.lastReplyTiming;
  if (json) console.log(JSON.stringify(s));
  else {
    console.log([
      `本地凭证    ${s.loggedInLocally ? "已保存" : "无"}    Node.js ${s.node}`,
      `监听进程    ${s.running ? s.mode + " (PID " + s.pid + ")" : "未运行"}`,
      `最近轮询    ${s.lastPollAt ?? "无"}    连续失败 ${s.failures} 次`,
      `今日消息    收到 ${s.today.received}    已回复 ${s.today.replied}`,
      `队列状态    等待 ${s.counts.pending}    已领取 ${s.counts.claimed}    发送中 ${s.counts.sending}`,
      `人工核对    结果未知 ${s.counts.unknown}    失败 ${s.counts.failed}`,
      s.oldestAt && "最早待办    " + s.oldestAt,
      "最近 Hook   " + (s.lastHookAt ?? "无"),
      s.lastClaimAt && "最近领取    " + s.lastClaimAt,
      s.claimedForMs != null && `当前任务    已领取 ${Math.floor(s.claimedForMs / 1000)} 秒`,
      s.lastReplyAt && "最近完成    " + s.lastReplyAt,
      timing && `最近计时    ${timing.at}（${timing.source === "next" ? "连续领取" : "Hook"}）`,
      timing && [
        timing.inboundMs != null && `微信到入队约 ${timing.inboundMs} ms`,
        `入队到领取 ${timing.queueMs} ms`, `领取到发送 ${timing.processingMs} ms`, `发送 ${timing.sendMs} ms`,
      ].filter(Boolean).join("    "),
      s.rejectedMessages && "异常消息    累计跳过 " + s.rejectedMessages,
      `定时任务    等待 ${s.schedules.pending}    发送中 ${s.schedules.sending}    待核对 ${s.schedules.unknown + s.schedules.failed + s.schedules.missed}`,
      s.pausedUntil && "会话暂停至  " + s.pausedUntil,
      s.lastError && "最近错误    " + s.lastError,
      s.retryAt && "下次重试    " + s.retryAt,
      s.legacyBackup && "升级备份    请核对 legacy-v1 中的历史消息",
      ...s.issues.map(issue => "提示        " + issue),
      doctor && !s.issues.length && "本地检查通过",
    ].filter(Boolean).join("\n"));
  }
  if (doctor && s.issues.length) process.exitCode = 1;
}
