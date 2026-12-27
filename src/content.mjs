import { BridgeError, NotSent } from "./errors.mjs";

export const MAX_TEXT_BYTES = 64 * 1024;
const PART_BYTES = 3800;
const kinds = ["", "text", "image", "voice", "file", "video"];

export function validateText(text) {
  if (typeof text !== "string" || !text.trim()) throw new NotSent("不能发送空文本");
  if (Buffer.byteLength(text) > MAX_TEXT_BYTES) throw new NotSent("文本最多 64 KiB");
  return text;
}

// Prefer paragraph boundaries. A single oversized combining sequence can
// only be split on code points, never inside a UTF-16 surrogate pair.
export function splitText(text) {
  validateText(text);
  if (Buffer.byteLength(text) <= PART_BYTES) return [text];
  const pieces = [];
  let part = "", bytes = 0;
  function append(s) {
    const length = Buffer.byteLength(s);
    if (bytes + length > PART_BYTES) {
      const end = part.lastIndexOf("\n") + 1;
      const cut = end > part.length / 2 ? end : part.length;
      pieces.push(part.slice(0, cut));
      part = part.slice(cut);
      bytes = Buffer.byteLength(part);
      if (bytes + length > PART_BYTES) {
        pieces.push(part);
        part = "";
        bytes = 0;
      }
    }
    part += s;
    bytes += length;
  }
  const segments = new Intl.Segmenter("zh", { granularity: "grapheme" });
  for (const { segment } of segments.segment(text)) {
    if (Buffer.byteLength(segment) <= PART_BYTES) append(segment);
    else for (const point of segment) append(point);
  }
  if (part) pieces.push(part);
  return pieces;
}

function excerpt(value, limit) {
  if (typeof value !== "string") return undefined;
  return Array.from(value.trim()).slice(0, limit).join("");
}

function label(value) {
  return excerpt(value, 200)?.split(/[\\/]/).at(-1)
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "") || undefined;
}

function reference(ref) {
  const item = ref?.message_item;
  const id = ref?.svr_id || item?.msg_id;
  const messageId = typeof id === "string" && /^[\w-]{1,128}$/.test(id) ? id : undefined;
  const text = excerpt(item?.text_item?.text || item?.voice_item?.text || ref?.title, 2000);
  const kind = Number.isInteger(item?.type) ? kinds[item.type] : undefined;
  if (messageId || text || kind) return { messageId, text, kind };
}

function attachment(kind, body) {
  const { full_url, encrypt_query_param, aes_key, encrypt_type } = body.media ?? {};
  const item = {
    kind, media: { full_url, encrypt_query_param, aes_key, encrypt_type },
    downloadable: Boolean(full_url || encrypt_query_param),
  };
  if (kind === "image") item.hexKey = body.aeskey;
  if (kind === "file") {
    item.name = label(body.file_name);
    item.len = body.len;
    item.md5 = body.md5;
  }
  if (kind === "voice") {
    item.transcript = excerpt(body.text, 16000);
    if (Number.isSafeInteger(body.playtime) && body.playtime > 0) item.durationMs = body.playtime;
    item.encoding = body.encode_type;
  }
  return item;
}

export function parseItems(items) {
  if (!Array.isArray(items) || !items.length || items.length > 64) throw new BridgeError("消息条目异常");
  const texts = [], media = [], attachments = [];
  let quote;
  for (const item of items) {
    if (!Number.isInteger(item?.type)) throw new BridgeError("消息类型无效");
    const kind = kinds[item.type];
    if (!kind) continue;
    const body = item[kind + "_item"];
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new BridgeError("消息内容无效");
    quote ??= reference(item.ref_msg);
    if (kind === "text") {
      if (typeof body.text !== "string") throw new BridgeError("消息文本无效");
      texts.push(body.text);
      continue;
    }
    const entry = attachment(kind, body);
    attachments.push(entry);
    if (entry.transcript) texts.push(entry.transcript);
    else media.push(kind === "file" ? "file:" + (entry.name ?? "") : kind);
  }
  const text = texts.join("\n");
  if (!text.trim() && !attachments.length && !quote) throw new BridgeError("消息没有可处理的内容");
  return { text, media, attachments, quote };
}

export function quotedReply(job, text, native) {
  const summary = excerpt(job.text.trim() || job.media.join("、") || "消息", 160).replace(/\s+/g, " ");
  const result = { text: "> " + summary + "\n" + text };
  if (native && !job.messageId.startsWith("local-")) {
    result.ref = { svr_id: job.messageId, title: summary,
      message_item: { type: 1, text_item: { text: summary } } };
  }
  return result;
}
