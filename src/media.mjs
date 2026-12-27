import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { downloadMedia, MAX_FILE_BYTES } from "./cdn.mjs";
import { BridgeError } from "./errors.mjs";
import { owned } from "./queue.mjs";
import { clientFor } from "./session.mjs";
import { file, saveMedia, update } from "./state.mjs";
import { prepareVoice, recognize } from "./voice.mjs";

const defaultOutbox = fileURLToPath(new URL("../outbox/", import.meta.url));

function inside(dir, child) {
  const rel = path.relative(dir, child);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

export function readExport(source) {
  const state = fs.realpathSync(file("."));
  const target = fs.realpathSync(source);
  if (inside(state, target)) throw new BridgeError("禁止发送桥接状态文件");
  const base = process.env.MUSE_WEIXIN_OUTBOX || defaultOutbox;
  if (!fs.existsSync(base) || !fs.lstatSync(base).isDirectory()) {
    throw new BridgeError("请先创建独立的 outbox 目录并放入要发送的文件");
  }
  const root = fs.realpathSync(base);
  if (inside(state, root) || inside(root, state) || path.dirname(target) !== root ||
      fs.realpathSync(path.dirname(source)) !== root || !fs.lstatSync(source).isFile()) {
    throw new BridgeError("仅支持发送独立 outbox 目录下的普通文件");
  }
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > MAX_FILE_BYTES) {
      throw new BridgeError("请选择非空、无硬链接的普通文件，桥接本地限制为 50 MiB");
    }
    const data = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw new BridgeError("附件已变化，请重新选择");
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (after.mtimeMs !== stat.mtimeMs || after.size !== stat.size || after.nlink !== 1) {
      throw new BridgeError("附件已变化，请重新选择");
    }
    return { data, fileName: path.basename(target) };
  } finally {
    fs.closeSync(fd);
  }
}

export async function outboundMedia(kind, source, native) {
  const content = readExport(source);
  if (kind === "voice") return prepareVoice(content.data, native);
  if (kind === "video" && content.data.toString("latin1", 4, 8) !== "ftyp") {
    throw new BridgeError("视频请使用 MP4 文件");
  }
  return content;
}

function extension(kind, bytes) {
  if (kind === "voice") return "wav";
  if (kind === "video" && bytes.toString("latin1", 4, 8) === "ftyp") return "mp4";
  if (kind === "image") {
    if (bytes.toString("hex", 0, 8) === "89504e470d0a1a0a") return "png";
    if (bytes.toString("hex", 0, 3) === "ffd8ff") return "jpg";
    if (bytes.toString("latin1", 0, 4) === "GIF8") return "gif";
    if (bytes.toString("latin1", 8, 12) === "WEBP") return "webp";
  }
  return "bin";
}

export async function retrieve(a, id, index, claim, { transcribe, raw }) {
  const entryFor = data => {
    const job = owned(data, id, claim, "inspect");
    const entry = job.attachments?.[index];
    if (!entry) throw new BridgeError("找不到该附件，请先检查 hook 返回的附件序号");
    return entry;
  };
  const entry = await update(a, entryFor);
  if (transcribe) {
    if (entry.kind !== "voice") throw new BridgeError("只能转写语音");
    if (entry.transcript) return { text: entry.transcript, source: "weixin" };
  }
  let bytes = await downloadMedia(clientFor(a), entry);
  if (entry.kind === "voice" && !raw) bytes = (await prepareVoice(bytes)).data;
  const text = transcribe && await recognize(bytes);
  // The claim or account may have changed while waiting on the CDN or ASR.
  return update(a, data => {
    entryFor(data);
    if (transcribe) return { text, source: "whisper" };
    const target = saveMedia(claim, index, raw ? "bin" : extension(entry.kind, bytes), bytes);
    return { path: target, bytes: bytes.length, kind: entry.kind, name: entry.name };
  });
}
