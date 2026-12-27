import { WeixinClient } from "./client.mjs";
import { NotSent } from "./errors.mjs";
import { assertGrant, readData, update } from "./state.mjs";

export const PAUSE_MS = 60 * 60_000;

export function pause(data, now = Date.now()) {
  const health = data.health;
  health.pausedUntil = Math.max(health.pausedUntil ?? 0, now + PAUSE_MS);
  health.retryAt = health.pausedUntil;
}

export function requireActive(data, now = Date.now()) {
  if (data.health.pausedUntil > now) throw new NotSent("微信会话已暂停，请等待恢复或重新登录");
}

// Recheck before each network step, including uploads and split messages.
export function clientFor(a) {
  return new WeixinClient({
    baseUrl: a.baseUrl, token: a.botToken,
    beforeRequest() {
      assertGrant(a);
      requireActive(readData(a));
    },
    onPause: () => update(a, data => pause(data)),
  });
}
