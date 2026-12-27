import { execFile } from "node:child_process";
import path from "node:path";
import { BridgeError } from "./errors.mjs";

const RATE = 16000;
const FRAME_BYTES = 640; // 20 ms of 16-bit mono PCM.
const MAX_FRAMES = 6000;
const invalid = () => new BridgeError("语音需为有效的 SILK 或 16 kHz 单声道 16 位 PCM WAV，最长 120 秒");

export function wavFromPcm(pcm) {
  if (!pcm.length || pcm.length % 2 || pcm.length > FRAME_BYTES * MAX_FRAMES) throw invalid();
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function readWav(data) {
  if (data.toString("latin1", 8, 12) !== "WAVE" || data.readUInt32LE(4) + 8 !== data.length) throw invalid();
  let format = false;
  for (let pos = 12; pos + 8 <= data.length;) {
    const kind = data.toString("latin1", pos, pos + 4);
    const size = data.readUInt32LE(pos + 4);
    const start = pos + 8;
    if (start + size > data.length) throw invalid();
    if (kind === "fmt ") {
      format = size >= 16 && data.readUInt16LE(start) === 1 && data.readUInt16LE(start + 2) === 1 &&
        data.readUInt32LE(start + 4) === RATE && data.readUInt16LE(start + 12) === 2 &&
        data.readUInt16LE(start + 14) === 16;
    }
    if (kind === "data" && format) return data.subarray(start, start + size);
    pos = start + size + (size & 1);
  }
  throw invalid();
}

// Bound the number of frames before entering the WASM decoder.
function checkSilk(data) {
  let pos = data[0] === 2 ? 1 : 0;
  if (data.toString("latin1", pos, pos + 9) !== "#!SILK_V3") throw invalid();
  pos += 9;
  let frames = 0;
  while (pos < data.length) {
    if (pos + 2 > data.length) throw invalid();
    const len = data.readInt16LE(pos);
    pos += 2;
    if (len === -1 && pos === data.length) break;
    if (len <= 0 || len > 1250 || pos + len > data.length || ++frames > MAX_FRAMES) throw invalid();
    pos += len;
  }
  if (!frames) throw invalid();
}

export async function prepareVoice(data, native = false) {
  let pcm;
  if (data.toString("latin1", 0, 4) === "RIFF") {
    pcm = readWav(data);
  } else {
    checkSilk(data);
    const { decode } = await import("silk-wasm");
    try {
      pcm = Buffer.from((await decode(data, RATE)).data);
    } catch { throw invalid(); }
  }
  const wav = wavFromPcm(pcm);
  if (!native) return { data: wav, fileName: "voice.wav" };
  if (pcm.length > 60 * RATE * 2) throw new BridgeError("原生语音最长 60 秒");
  const aligned = Buffer.alloc(Math.ceil(pcm.length / FRAME_BYTES) * FRAME_BYTES);
  pcm.copy(aligned);
  const { encode } = await import("silk-wasm");
  const silk = Buffer.from((await encode(aligned, RATE)).data);
  checkSilk(silk);
  return { data: silk, durationMs: aligned.length / FRAME_BYTES * 20 };
}

// Feed only a normalized, locally generated WAV to the configured program.
export async function recognize(wav) {
  const model = process.env.MUSE_WHISPER_MODEL;
  const executable = process.env.MUSE_WHISPER_CLI;
  if (!model || !path.isAbsolute(model) || (executable && !path.isAbsolute(executable))) {
    throw new BridgeError("本地转写需要 whisper-cli 和 MUSE_WHISPER_MODEL 模型绝对路径");
  }
  // Without an explicit basename some versions infer "-of -" from stdin
  // and suppress the transcript. Do not enable any file output formats.
  const args = ["-ng", "-np", "-nt", "-of", "speech", "-l", "zh", "-m", model, "-f", "-"];
  return new Promise((resolve, reject) => {
    const child = execFile(executable || "whisper-cli", args,
      { encoding: "utf8", timeout: 120_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout.trim()) reject(new BridgeError("本地转写失败，请检查 whisper-cli、模型和语音内容"));
        else resolve(stdout.trim());
      });
    child.stdin.on("error", () => {}); // Early exit is handled by execFile.
    child.stdin.end(wav);
  });
}
