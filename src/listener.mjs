import { WeixinClient } from "./client.mjs";
import { BridgeError, checkResponse, diagnostic, Rejected } from "./errors.mjs";
import { daily, ingest, recover } from "./queue.mjs";
import { readData, update } from "./state.mjs";
import { stopController } from "./runtime.mjs";

export const PAUSE_MS = 60 * 60_000;

function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function log(text) {
  console.log(`[${new Date().toISOString()}] ${text}`);
}

// One typing task per private chat, even when messages arrive in a burst.
function typingIndicator(client, a, signal) {
  let until = 0;
  let task;
  const user = { ilinkUserId: a.ilinkUserId };
  async function loop(contextToken) {
    const config = await client.getConfig({ ...user, contextToken, signal });
    if (!config.typing_ticket) return;
    const target = { ...user, typingTicket: config.typing_ticket };
    try {
      while (!signal.aborted && Date.now() < until) {
        const active = readData(a).jobs.some(j =>
          ["pending", "claimed", "sending"].includes(j.state) && Date.parse(j.at) > Date.now() - 120_000);
        if (!active) break;
        await client.sendTyping({ ...target, status: 1, signal });
        await sleep(5000, signal);
      }
    } finally {
      await client.sendTyping({ ...target, status: 2 }).catch(() => {});
    }
  }
  return {
    start(contextToken) {
      until = Date.now() + 120_000;
      task ??= loop(contextToken).catch(e => {
        if (!signal.aborted) log("输入状态更新失败，" + diagnostic(e));
      }).finally(() => { task = undefined; });
    },
    join: () => task,
  };
}

export function pollFailure(data, error, now = Date.now()) {
  const health = data.health;
  health.failures++;
  health.error = diagnostic(error);
  health.lastFailureAt = new Date(now).toISOString();
  const pause = error instanceof Rejected && error.paused;
  const wait = pause ? PAUSE_MS : health.failures >= 3 ? 30_000 : 2000;
  health.retryAt = now + wait;
  return wait;
}

export async function listen(a, mode) {
  const client = new WeixinClient({ baseUrl: a.baseUrl, token: a.botToken });
  const controller = stopController();
  const signal = controller.signal;
  const typing = typingIndicator(client, a, signal);
  let timeout = 45_000;
  try {
    const initial = await update(a, data => {
      recover(data);
      return { cursor: data.cursor, retryAt: data.health.retryAt };
    }, { refresh: true });
    let cursor = initial.cursor;
    log(`开始监听，模式 ${mode}，仅处理本人私聊`);
    if (initial.retryAt > Date.now()) await sleep(initial.retryAt - Date.now(), signal);
    if (!signal.aborted) {
      await client.notifyStart(signal).catch(e => log("启动通知失败，" + diagnostic(e)));
    }
    while (!signal.aborted) {
      const started = Date.now();
      let response;
      try {
        response = checkResponse("getUpdates", await client.getUpdates(cursor, timeout, signal));
        if (response.msgs != null && !Array.isArray(response.msgs)) throw new BridgeError("消息列表无效");
        if (response.ret === undefined && !Array.isArray(response.msgs) && !response.get_updates_buf) {
          throw new BridgeError("轮询结果缺少确认");
        }
      } catch (e) {
        if (signal.aborted) break;
        const wait = await update(a, data => pollFailure(data, e));
        log(`轮询失败，${diagnostic(e)}，${wait / 1000} 秒后重试`);
        await sleep(wait, signal);
        continue;
      }
      if (signal.aborted) break;
      if (Number.isFinite(response.longpolling_timeout_ms)) {
        timeout = Math.min(90_000, Math.max(10_000, response.longpolling_timeout_ms + 5000));
      }
      const jobs = await update(a, data => {
        recover(data);
        const accepted = ingest(data, response, a.ilinkUserId, mode);
        cursor = data.cursor;
        return accepted;
      });
      if (!jobs.length) {
        // Some gateways immediately return empty polls rather than waiting.
        const remaining = started + 250 - Date.now();
        if (remaining > 0) await sleep(remaining, signal);
        continue;
      }
      log(`收到 ${jobs.length} 条本人消息`);
      if (mode === "queue") {
        typing.start(jobs.at(-1).contextToken);
        continue;
      }
      for (const job of jobs) {
        if (signal.aborted) break;
        try {
          await client.sendText({
            to: a.ilinkUserId, contextToken: job.contextToken,
            text: "回声测试：" + (job.text || job.media.join("、") || "收到一条消息"),
          });
        } catch (err) {
          log("回声发送失败，" + diagnostic(err));
          continue;
        }
        await update(a, data => { daily(data).replied++; });
      }
    }
  } finally {
    controller.dispose();
    await Promise.all([typing.join(), client.notifyStop().catch(e => log("停止通知失败，" + diagnostic(e)))]);
  }
}
