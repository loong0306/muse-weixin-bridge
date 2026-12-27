import { createDecipheriv, createHash } from "node:crypto";
import { BridgeError } from "./errors.mjs";

export const MAX_FILE_BYTES = 50 * 1024 * 1024;

export function trustedUrl(input, purpose) {
  let url;
  try { url = new URL(input); } catch { throw new BridgeError("服务地址格式无效"); }
  const trusted = purpose === "api"
    ? /^ilink[a-z0-9-]*\.weixin\.qq\.com$/.test(url.hostname) && url.pathname === "/" && !url.search
    : /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.cdn\.weixin\.qq\.com$/.test(url.hostname);
  if (!trusted || url.protocol !== "https:" || url.username || url.password || url.port || url.hash) {
    throw new BridgeError("拒绝非受信任的微信服务地址");
  }
  return url.href;
}

export async function boundedBody(response, limit) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new BridgeError("响应超过大小限制");
  }
  const chunks = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > limit) throw new BridgeError("响应超过大小限制");
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks, total);
}

function mediaKey({ kind, hexKey, media }) {
  if (media.encrypt_type != null && ![0, 1].includes(media.encrypt_type)) throw new BridgeError("不支持该媒体加密格式");
  if (kind === "image" && !hexKey && !media.aes_key) return null;
  if (kind === "image" && hexKey) {
    if (typeof hexKey === "string" && /^[\da-f]{32}$/i.test(hexKey)) return Buffer.from(hexKey, "hex");
  } else if (typeof media.aes_key === "string" && /^[a-z0-9+/]{22,43}={0,2}$/i.test(media.aes_key)) {
    const bytes = Buffer.from(media.aes_key, "base64");
    if (bytes.length === 16) return bytes;
    if (/^[\da-f]{32}$/i.test(bytes.toString())) return Buffer.from(bytes.toString(), "hex");
  }
  throw new BridgeError("媒体密钥缺失或格式错误");
}

export async function downloadMedia(client, entry) {
  const { media, len, md5 } = entry;
  if (!entry.downloadable) throw new BridgeError("没有可下载的媒体");
  const key = mediaKey(entry);
  if (len != null && (!/^\d+$/.test(String(len)) || Number(len) > MAX_FILE_BYTES)) {
    throw new BridgeError("附件长度异常或超过 50 MiB");
  }
  const url = trustedUrl(media.full_url ||
    client.cdnBaseUrl + "/download?encrypted_query_param=" + encodeURIComponent(media.encrypt_query_param), "cdn");
  client.beforeRequest?.();
  const response = await client.fetch(url, {
    method: "GET", redirect: "error", signal: AbortSignal.timeout(60_000),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new BridgeError("CDN 下载失败，HTTP " + response.status);
  }
  let data = await boundedBody(response, MAX_FILE_BYTES + (key ? 16 : 0));
  if (key) {
    try {
      const decipher = createDecipheriv("aes-128-ecb", key, null);
      data = Buffer.concat([decipher.update(data), decipher.final()]);
    } catch {
      throw new BridgeError("媒体解码失败");
    }
  }
  if (!data.length || data.length > MAX_FILE_BYTES || (len != null && Number(len) !== data.length) ||
      (md5 && createHash("md5").update(data).digest("hex") !== String(md5).toLowerCase())) {
    throw new BridgeError("附件内容与描述不符或超过 50 MiB");
  }
  return data;
}
