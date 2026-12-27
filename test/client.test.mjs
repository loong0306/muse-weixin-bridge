import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  WeixinClient,
  aesEcbPaddedSize,
  buildBaseInfo,
  buildHeaders,
  buildTextMessageReq,
  encryptAesEcb,
  extractInbound,
  parseApiJson,
  CHANNEL_VERSION,
} from "../src/client.mjs";

test("channel_version follows protocol prefix rule", () => {
  assert.match(CHANNEL_VERSION, /^3\.0\.1\//);
  assert.equal(buildBaseInfo().bot_agent, "MuseWeixinBridge/0.2.0");
});

test("headers carry ilink auth fields", () => {
  const h = buildHeaders({ token: "tok123" });
  assert.equal(h.Authorization, "Bearer tok123");
  assert.equal(h.AuthorizationType, "ilink_bot_token");
  assert.equal(h["iLink-App-Id"], "bot");
  assert.equal(h["iLink-App-ClientVersion"], String((3 << 16) | 1));
  assert.ok(h["X-WECHAT-UIN"]);
  const qrHeaders = buildHeaders({ json: false });
  assert.equal(qrHeaders.Authorization, undefined);
});

test("parseApiJson keeps uint64 ids lossless", () => {
  const parsed = parseApiJson('{"message_id": 12345678901234567890, "ret": 0}');
  assert.equal(parsed.message_id, "12345678901234567890");
});

test("buildTextMessageReq shape", () => {
  const req = buildTextMessageReq({ to: "u1", text: "hi", contextToken: "ctx", clientId: "c1" });
  assert.equal(req.msg.to_user_id, "u1");
  assert.equal(req.msg.message_type, 2);
  assert.equal(req.msg.item_list[0].text_item.text, "hi");
  assert.equal(req.msg.context_token, "ctx");
  assert.equal(req.base_info.channel_version, CHANNEL_VERSION);
});

test("extractInbound text and media", () => {
  const { text, media } = extractInbound({
    item_list: [
      { type: 1, text_item: { text: "你好" } },
      { type: 2, image_item: {} },
      { type: 3, voice_item: { text: "语音转文字" } },
    ],
  });
  assert.equal(text, "你好\n语音转文字");
  assert.deepEqual(media, ["image"]);
});

test("client posts to ilink endpoints with mocked fetch", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, text: async () => '{"ret":0,"msgs":[],"get_updates_buf":"buf2"}' };
  };
  const client = new WeixinClient({ token: "t", fetchImpl });
  const resp = await client.getUpdates("buf1");
  assert.equal(resp.get_updates_buf, "buf2");
  assert.match(calls[0].url, /ilink\/bot\/getupdates$/);
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(body.get_updates_buf, "buf1");
  assert.equal(body.base_info.bot_agent, "MuseWeixinBridge/0.2.0");
});

test("aesEcbPaddedSize and encrypt roundtrip size", () => {
  assert.equal(aesEcbPaddedSize(0), 16);
  assert.equal(aesEcbPaddedSize(15), 16);
  assert.equal(aesEcbPaddedSize(16), 32);
  const key = crypto.randomBytes(16);
  assert.equal(encryptAesEcb(Buffer.alloc(100), key).length, aesEcbPaddedSize(100));
});

test("sendImage uploads encrypted media then sends image_item", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes("getuploadurl")) {
      return { ok: true, text: async () => '{"ret":0,"upload_param":"UP"}', headers: new Headers() };
    }
    if (url.includes("novac2c.cdn.weixin.qq.com")) {
      return { ok: true, text: async () => "", headers: new Headers({ "x-encrypted-param": "DL" }) };
    }
    return { ok: true, text: async () => '{"ret":0}', headers: new Headers() };
  };
  const client = new WeixinClient({ token: "t", fetchImpl });
  const data = Buffer.from("fake-jpeg-bytes");
  await client.sendImage({ to: "u1", data, contextToken: "ctx" });

  assert.equal(calls.length, 3);
  const up = JSON.parse(calls[0].opts.body);
  assert.equal(up.media_type, 1);
  assert.equal(up.no_need_thumb, true);
  assert.equal(up.rawsize, data.length);
  assert.equal(up.filesize, aesEcbPaddedSize(data.length));
  assert.match(up.aeskey, /^[0-9a-f]{32}$/);
  assert.equal(up.rawfilemd5, crypto.createHash("md5").update(data).digest("hex"));

  assert.match(calls[1].url, /\/upload\?encrypted_query_param=UP&filekey=[0-9a-f]{32}$/);
  assert.equal(calls[1].opts.headers["Content-Type"], "application/octet-stream");
  assert.equal(calls[1].opts.body.length, up.filesize);
  // Ciphertext decrypts back to the plaintext with the aeskey from step 1.
  const decipher = crypto.createDecipheriv("aes-128-ecb", Buffer.from(up.aeskey, "hex"), null);
  const plain = Buffer.concat([decipher.update(calls[1].opts.body), decipher.final()]);
  assert.deepEqual(plain, data);

  const sent = JSON.parse(calls[2].opts.body);
  const item = sent.msg.item_list[0];
  assert.equal(item.type, 2);
  assert.equal(item.image_item.mid_size, up.filesize);
  assert.equal(item.image_item.media.encrypt_query_param, "DL");
  assert.equal(item.image_item.media.encrypt_type, 1);
  // aes_key is base64 of the ASCII hex string, not of the raw key bytes.
  assert.equal(Buffer.from(item.image_item.media.aes_key, "base64").toString("utf-8"), up.aeskey);
  assert.equal(sent.msg.context_token, "ctx");
});

test("sendFile sends file_item with string len", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes("getuploadurl")) {
      return { ok: true, text: async () => '{"ret":0,"upload_full_url":"https://cdn.example.test/up"}', headers: new Headers() };
    }
    if (url.includes("cdn.example.test")) {
      return { ok: true, text: async () => "", headers: new Headers({ "x-encrypted-param": "DL2" }) };
    }
    return { ok: true, text: async () => '{"ret":0}', headers: new Headers() };
  };
  const client = new WeixinClient({ token: "t", fetchImpl });
  await client.sendFile({ to: "u1", data: Buffer.from("hello"), fileName: "a.txt", contextToken: "ctx" });
  assert.equal(JSON.parse(calls[0].opts.body).media_type, 3);
  assert.equal(calls[1].url, "https://cdn.example.test/up");
  const item = JSON.parse(calls[2].opts.body).msg.item_list[0];
  assert.equal(item.type, 4);
  assert.equal(item.file_item.file_name, "a.txt");
  assert.equal(item.file_item.len, "5");
});

test("QR fetch never authenticates using an existing client's bot token", async () => {
  const client = new WeixinClient({ token: "private", fetchImpl: async (_url, opts) => {
    assert.equal(opts.headers.Authorization, undefined);
    return Response.json({ qrcode: "stub" });
  } });
  await client.fetchQRCode();
});

test("login HTTP errors omit the entire query and response body", async () => {
  const client = new WeixinClient({ fetchImpl: async () => new Response("private", { status: 403 }) });
  await assert.rejects(client.pollQRStatus("secret", "12345"), err => {
    assert.match(err.message, /403/);
    assert.doesNotMatch(err.message, /secret|private|12345|verify_code/);
    return true;
  });
});

test("unconfirmed sends, invalid codes and notification errors are not reported as success", async () => {
  for (const body of ["", "{}", '{"ret":"0"}', '{"ret":0,"errcode":1,"errmsg":"private"}']) {
    const client = new WeixinClient({ fetchImpl: async () => new Response(body) });
    await assert.rejects(client.sendText({ to: "me", text: "hello" }), err => !err.message.includes("private"));
  }
  const client = new WeixinClient({ fetchImpl: async () => Response.json({ errcode: 1 }) });
  await assert.rejects(client.notifyStart());
  await assert.rejects(client.getConfig({ ilinkUserId: "me" }));
  await assert.rejects(client.sendTyping({ ilinkUserId: "me", typingTicket: "t" }));
});

test("insecure API addresses are rejected", () => {
  assert.throws(() => new WeixinClient({ baseUrl: "http://example.invalid" }));
});
