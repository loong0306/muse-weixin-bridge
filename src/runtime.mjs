import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BridgeError } from "./errors.mjs";
import { account, alive, file, locked, prepare, readData, readJson, setAccount, writeJson } from "./state.mjs";

const runtimeFile = file("runtime.json");
const cli = fileURLToPath(new URL("./cli.mjs", import.meta.url));

export function modeFor(command) {
  const mode = process.env.REPLY_MODE ?? (command === "run" ? "echo" : "queue");
  if (!["queue", "echo"].includes(mode)) throw new BridgeError("REPLY_MODE 仅支持 queue 或 echo");
  return mode;
}

export function runtime() {
  const value = readJson(runtimeFile, {});
  if (!value || Array.isArray(value) || typeof value !== "object") throw new BridgeError("进程控制文件损坏");
  if (!alive(value.pid)) delete value.pid;
  return value;
}

// Reserve one role for the whole state directory. Never signal a stale PID.
export async function exclusive(role, work, { mode, watchdog = false } = {}) {
  const a = await locked(() => {
    const prev = runtime();
    if (prev.pid) throw new BridgeError("已有登录或监听进程，请先停止");
    if (watchdog && !prev.watch) throw new BridgeError("已手动停用守护");
    const current = account(role === "run");
    prepare();
    if (role === "login" && current) {
      const data = readData(current);
      if ([...data.jobs, ...data.schedules].some(j => j.state === "sending" && alive(j.pid))) {
        throw new BridgeError("有消息正在发送，请稍后再试");
      }
    }
    writeJson(runtimeFile, {
      role, mode, pid: process.pid, startedAt: new Date().toISOString(),
      watch: role === "run" && mode === "queue",
    });
    return current;
  });
  try {
    return await work(a);
  } finally {
    await locked(() => {
      const current = runtime();
      if (current.pid === process.pid) {
        delete current.pid;
        writeJson(runtimeFile, current);
      }
    });
  }
}

export async function start(mode, watchdog = false) {
  const current = runtime();
  if (watchdog && !current.watch) return null;
  account();
  if (current.pid) {
    if (current.role !== "run" || current.stopping || current.mode !== mode) {
      throw new BridgeError("已有进程，请先检查 status 或使用 restart");
    }
    return current.pid;
  }
  const child = spawn(process.execPath, [cli, "run", ...(watchdog ? ["--watchdog"] : [])], {
    env: { ...process.env, REPLY_MODE: mode },
    detached: true, stdio: "ignore", windowsHide: true,
  });
  let failed = false;
  child.once("error", () => { failed = true; });
  child.unref();
  for (let attempt = 0; attempt < 100; attempt++) {
    await delay(50);
    const state = runtime();
    if (state.pid && state.role === "run" && state.mode === mode && !state.stopping) return state.pid;
    if (failed || child.exitCode !== null || child.signalCode !== null) break;
  }
  throw new BridgeError("后台启动失败，请在前台使用 run 检查");
}

export async function stop() {
  const target = await locked(() => {
    const state = runtime();
    if (state.pid && state.role !== "run") throw new BridgeError("正在登录，请先结束登录");
    state.watch = false;
    state.stopping = Boolean(state.pid);
    writeJson(runtimeFile, state);
    return state.pid;
  });
  if (!target) return;
  for (let attempt = 0; attempt < 250; attempt++) {
    await delay(100);
    if (runtime().pid !== target) return;
  }
  throw new BridgeError("等待停止超时，请检查 status");
}

export async function logout() {
  const damaged = await locked(() => {
    try {
      runtime();
      return false;
    } catch (err) {
      if (!(err instanceof BridgeError)) throw err;
      setAccount(null);
      return true;
    }
  });
  if (!damaged) {
    await stop();
    await locked(() => {
      if (runtime().pid) throw new BridgeError("有新进程启动，请先停止");
      setAccount(null);
    });
  }
  return damaged;
}

export function stopController() {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const timer = setInterval(() => {
    try {
      const current = runtime();
      if (current.stopping || current.pid !== process.pid) cancel();
    } catch {
      cancel();
    }
  }, 300);
  return {
    signal: controller.signal,
    dispose() {
      cancel();
      clearInterval(timer);
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    },
  };
}
