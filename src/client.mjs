// Standalone Weixin iLink client.
// Implemented from the public protocol documentation in
// Tencent/openclaw-weixin (docs/protocol_zh_CN.md, MIT). No OpenClaw SDK.
import crypto from "node:crypto";
import { boundedBody, trustedUrl } from "./cdn.mjs";
import { parseItems, splitText } from "./content.mjs";
import { BridgeError, checkResponse, diagnostic, NotSent } from "./errors.mjs";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
// Protocol doc: other hosts must prefix channel_version with the
// openclaw-weixin three-part version, own version goes in the suffix.
export const CHANNEL_VERSION = "3.0.1/muse-weixin-bridge-0.4.0";
export const BOT_AGENT = "MuseWeixinBridge/0.4.0";
const ILINK_APP_ID = "bot";
// iLink-App-ClientVersion: 0x00MMNNPP of the channel version (3.0.1).
const ILINK_CLIENT_VERSION = String((3 << 16) | (0 << 8) | 1);

export const MessageType = { NONE: 0, USER: 1, BOT: 2 };
export const MessageItemType = { NONE: 0, TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 };
export const MessageState = { NEW: 0, GENERATING: 1, FINISH: 2 };
// getuploadurl media_type differs from MessageItemType.
export const UploadMediaType = { IMAGE: 1, VIDEO: 2, FILE: 3, VOICE: 4 };
export const DEFAULT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";

/** Ciphertext size after AES-128-ECB with PKCS7 padding. */
export function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

export function encryptAesEcb(plaintext, key) {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function buildBaseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
}

function randomWechatUin() {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf-8").toString("base64");
}

export function buildHeaders({ token, json = true } = {}) {
  const headers = {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": ILINK_CLIENT_VERSION,
  };
  if (json) {
    headers["Content-Type"] = "application/json";
    headers.AuthorizationType = "ilink_bot_token";
    headers["X-WECHAT-UIN"] = randomWechatUin();
    if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

/** The JSON reviver's source string retains all digits of uint64 message IDs. */
export function parseApiJson(text) {
  if (!text.trim()) return {};
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === "number" && ["message_id", "msg_id", "svr_id"].includes(key)) {
      return context.source;
    }
    return value;
  });
}

async function apiResponse(res, method, endpoint) {
  if (!res.ok) {
    await res.body?.cancel();
    throw new BridgeError(`${method} ${endpoint.split("?")[0]} HTTP ${res.status}`);
  }
  return parseApiJson((await boundedBody(res, 8 * 1024 * 1024)).toString());
}

export class WeixinClient {
  constructor({ baseUrl = DEFAULT_BASE_URL, cdnBaseUrl = DEFAULT_CDN_BASE_URL,
    token, fetchImpl = fetch, beforeRequest, onPause } = {}) {
    this.baseUrl = trustedUrl(baseUrl, "api").replace(/\/$/, "");
    this.cdnBaseUrl = trustedUrl(cdnBaseUrl, "cdn").replace(/\/$/, "");
    this.beforeRequest = beforeRequest;
    this.onPause = onPause;
    this.token = token;
    this.fetch = fetchImpl;
  }

  async post(endpoint, body, { token = this.token, timeoutMs = 15_000, signal } = {}) {
    if (token) this.beforeRequest?.();
    const res = await this.fetch(`${this.baseUrl}/${endpoint}`, {
      method: "POST",
      redirect: "error",
      headers: buildHeaders({ token }),
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    const result = await apiResponse(res, "POST", endpoint);
    if (token && (result?.ret === -14 || result?.errcode === -14)) await this.onPause?.();
    return result;
  }

  async get(endpoint, { timeoutMs = 40_000 } = {}) {
    const res = await this.fetch(`${this.baseUrl}/${endpoint}`, {
      method: "GET",
      redirect: "error",
      headers: buildHeaders({ json: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return apiResponse(res, "GET", endpoint);
  }

  /** Step 1 of QR login: request a bot binding QR code. */
  fetchQRCode({ localTokenList = [] } = {}) {
    return this.post(
      "ilink/bot/get_bot_qrcode?bot_type=3",
      { local_token_list: localTokenList },
      { token: null, timeoutMs: 30_000 },
    );
  }

  /** Step 2: long-poll QR status. verifyCode only after need_verifycode. */
  pollQRStatus(qrcode, verifyCode) {
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`;
    return this.get(endpoint, { timeoutMs: 40_000 });
  }

  /** Long-poll inbound messages. Cursor comes from the previous response. */
  getUpdates(getUpdatesBuf = "", timeoutMs = 45_000, signal) {
    return this.post(
      "ilink/bot/getupdates",
      { get_updates_buf: getUpdatesBuf, base_info: buildBaseInfo() },
      { timeoutMs, signal },
    );
  }

  async notifyStart(signal) {
    const resp = await this.post("ilink/bot/msg/notifystart",
      { base_info: buildBaseInfo() }, { timeoutMs: 3000, signal });
    return checkResponse("notifyStart", resp);
  }

  async notifyStop(signal) {
    const resp = await this.post("ilink/bot/msg/notifystop",
      { base_info: buildBaseInfo() }, { timeoutMs: 3000, signal });
    return checkResponse("notifyStop", resp);
  }

  async getConfig({ ilinkUserId, contextToken, signal }) {
    return checkResponse("getConfig", await this.post("ilink/bot/getconfig", {
      ilink_user_id: ilinkUserId,
      context_token: contextToken || undefined,
      base_info: buildBaseInfo(),
    }, { signal, timeoutMs: 5000 }));
  }

  /** status: 1 = typing, 2 = cancel */
  async sendTyping({ ilinkUserId, typingTicket, status = 1, signal }) {
    return checkResponse("sendTyping", await this.post("ilink/bot/sendtyping", {
      ilink_user_id: ilinkUserId,
      typing_ticket: typingTicket,
      status,
      base_info: buildBaseInfo(),
    }, { signal, timeoutMs: 3000 }));
  }

  async sendItem({ to, item, contextToken, signal }) {
    const clientId = `muse-weixin-${crypto.randomUUID()}`;
    const body = {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: clientId,
        message_type: MessageType.BOT,
        message_state: MessageState.FINISH,
        item_list: [item],
        context_token: contextToken || undefined,
      },
      base_info: buildBaseInfo(),
    };
    const resp = await this.post("ilink/bot/sendmessage", body, { signal });
    checkResponse("sendMessage", resp);
    if (resp.ret !== 0 && resp.errcode !== 0 && !resp.message_id) {
      throw new BridgeError("sendMessage 缺少确认，结果待核对");
    }
    return { clientId, messageId: resp.message_id };
  }

  async sendText({ to, text, contextToken, ref, signal }) {
    const parts = splitText(text);
    let last;
    for (const [index, part] of parts.entries()) {
      try {
        last = await this.sendItem({ to, contextToken, signal, item: {
          type: MessageItemType.TEXT, text_item: { text: part }, ref_msg: index ? undefined : ref,
        } });
      } catch (err) {
        if (!index) throw err;
        throw new BridgeError(`已有 ${index}/${parts.length} 段确认发送，请核对后再处理，${diagnostic(err)}`);
      }
    }
    return { ...last, parts: parts.length };
  }

  /**
   * Encrypt + upload media to the WeChat CDN.
   * Returns a CDNMedia reference ready to embed in a MessageItem.
   * Note: media.aes_key is base64 of the ASCII hex key string,
   * NOT base64 of the raw key bytes (that renders as a gray block).
   */
  async uploadMedia({ to, data, mediaType }) {
    const plaintext = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const filekey = crypto.randomBytes(16).toString("hex");
    const aesKey = crypto.randomBytes(16);
    const aeskeyHex = aesKey.toString("hex");
    const ciphertext = encryptAesEcb(plaintext, aesKey);

    const upload = await this.post("ilink/bot/getuploadurl", {
      filekey,
      media_type: mediaType,
      to_user_id: to,
      rawsize: plaintext.length,
      rawfilemd5: crypto.createHash("md5").update(plaintext).digest("hex"),
      filesize: ciphertext.length,
      no_need_thumb: true,
      aeskey: aeskeyHex,
      base_info: buildBaseInfo(),
    });
    checkResponse("getUploadUrl", upload);
    const uploadUrl =
      upload.upload_full_url ||
      (upload.upload_param
        ? `${this.cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(upload.upload_param)}&filekey=${encodeURIComponent(filekey)}`
        : null);
    if (!uploadUrl) throw new BridgeError("getUploadUrl returned neither upload_full_url nor upload_param");

    this.beforeRequest?.();
    const res = await this.fetch(trustedUrl(uploadUrl, "cdn"), {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/octet-stream" },
      body: ciphertext,
      signal: AbortSignal.timeout(60_000),
    });
    await res.body?.cancel();
    if (res.status !== 200) {
      throw new BridgeError(`CDN upload HTTP ${res.status}`);
    }
    const downloadParam = res.headers.get("x-encrypted-param");
    if (!downloadParam?.trim()) throw new BridgeError("CDN upload response missing x-encrypted-param header");
    return {
      media: {
        encrypt_query_param: downloadParam,
        aes_key: Buffer.from(aeskeyHex, "utf-8").toString("base64"),
        encrypt_type: 1,
      },
      ciphertextSize: ciphertext.length,
      plaintextSize: plaintext.length,
      md5: crypto.createHash("md5").update(plaintext).digest("hex"),
    };
  }

  async prepareAttachment(options) {
    try {
      return await this.uploadMedia(options);
    } catch (error) {
      throw new NotSent("附件上传失败，" + diagnostic(error));
    }
  }

  async sendImage({ to, data, contextToken }) {
    const uploaded = await this.prepareAttachment({ to, data, mediaType: UploadMediaType.IMAGE });
    return this.sendItem({
      to,
      contextToken,
      item: {
        type: MessageItemType.IMAGE,
        image_item: { media: uploaded.media, mid_size: uploaded.ciphertextSize },
      },
    });
  }

  async sendVideo({ to, data, contextToken }) {
    const uploaded = await this.prepareAttachment({ to, data, mediaType: UploadMediaType.VIDEO });
    return this.sendItem({ to, contextToken, item: {
      type: MessageItemType.VIDEO,
      video_item: { media: uploaded.media, video_size: uploaded.ciphertextSize },
    } });
  }

  async sendVoice({ to, data, durationMs, contextToken }) {
    const uploaded = await this.prepareAttachment({ to, data, mediaType: UploadMediaType.VOICE });
    return this.sendItem({ to, contextToken, item: {
      type: MessageItemType.VOICE,
      voice_item: { media: uploaded.media, encode_type: 6, bits_per_sample: 16, sample_rate: 16000, playtime: durationMs },
    } });
  }

  async sendFile({ to, data, fileName, contextToken }) {
    const uploaded = await this.prepareAttachment({ to, data, mediaType: UploadMediaType.FILE });
    return this.sendItem({
      to,
      contextToken,
      item: {
        type: MessageItemType.FILE,
        file_item: {
          media: uploaded.media,
          file_name: fileName,
          md5: uploaded.md5,
          len: String(uploaded.plaintextSize),
        },
      },
    });
  }
}

export function buildTextMessageReq({ to, text, contextToken, clientId }) {
  return {
    msg: {
      from_user_id: "",
      to_user_id: to,
      client_id: clientId,
      message_type: MessageType.BOT,
      message_state: MessageState.FINISH,
      item_list: text ? [{ type: MessageItemType.TEXT, text_item: { text } }] : undefined,
      context_token: contextToken || undefined,
    },
    base_info: buildBaseInfo(),
  };
}

/** Extract readable text + media kinds from an inbound WeixinMessage. */
export function extractInbound(msg) {
  const { text, media } = parseItems(msg.item_list);
  return { text, media };
}
