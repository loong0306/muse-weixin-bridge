// Only deliberate, non-sensitive diagnostics may cross the CLI/log boundary.
export class BridgeError extends Error {}

// We know that no user-visible message was accepted. A retry is safe for delivery.
export class NotSent extends BridgeError {}

export class Rejected extends NotSent {
  constructor(operation, response) {
    const code = [response.ret, response.errcode].find(n => Number.isInteger(n) && n !== 0);
    super(`${operation} 业务失败 (${code ?? "未知"})`);
    this.paused = response.ret === -14 || response.errcode === -14;
  }
}

export function checkResponse(operation, response) {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw new BridgeError(`${operation} 无效响应`);
  }
  const codes = [response.ret, response.errcode].filter(n => n !== undefined);
  if (codes.some(n => !Number.isInteger(n))) throw new BridgeError(`${operation} 返回码无效`);
  if (codes.some(n => n !== 0)) throw new Rejected(operation, response);
  return response;
}

export function diagnostic(err) {
  if (err instanceof BridgeError) return err.message;
  if (err?.name === "TimeoutError") return "请求超时";
  if (err?.name === "AbortError") return "请求已取消";
  if (err instanceof SyntaxError) return "响应格式错误";
  const code = err?.cause?.code ?? err?.code;
  if (typeof code === "string" && /^(?:E|UND_ERR_)[A-Z_0-9]{2,30}$/.test(code)) return code;
  return "操作失败，请检查网络、依赖和状态目录权限";
}
