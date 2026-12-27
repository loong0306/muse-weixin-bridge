import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { encryptAesEcb, WeixinClient } from "../src/client.mjs";
import { downloadMedia, boundedBody, trustedUrl } from "../src/cdn.mjs";
import { parseItems, splitText, quotedReply } from "../src/content.mjs";
import { prepareVoice, wavFromPcm } from "../src/voice.mjs";
import { claimNext, ingest, owned, recover, publicJob, resolve } from "../src/queue.mjs";
import { addSchedule, takeDue, changeSchedule, listSchedules } from "../src/schedule.mjs";
import { pause } from "../src/session.mjs";

const fresh = () => ({ cursor: "last", jobs: [], schedules: [], health: { failures: 0 }, seen: [] });
const msg = id => ({ message_id: id, message_type: 1, from_user_id: "me",
  item_list: [{ type: 1, text_item: { text: "message " + id } }] });

test("incomplete and malformed messages cannot poison a batch or consume a completed ID", () => {
  const data = fresh();
  const msgs = [{ ...msg(1), item_list: {} }, { ...msg(2), item_list: [null] },
    { ...msg(3), message_state: 0 }, { ...msg(3), message_state: 1 },
    { ...msg(3), item_list: [{ ...msg(3).item_list[0], is_completed: false }] },
    { ...msg(3), message_state: 2, item_list: [{ type: 1, text_item: { text: "finished" } }] }, msg(4)];
  ingest(data, { msgs, get_updates_buf: "success" }, "me", "queue");
  assert.equal(data.rejectedMessages, 2);
  assert.deepEqual(data.jobs.map(j => j.text), ["finished", "message 4"]);
  assert.deepEqual(data.seen, ["3", "4"]);
  assert.equal(data.cursor, "success");
});

test("a full queue refuses to move the cursor", () => {
  const data = fresh();
  const msgs = Array.from({ length: 1001 }, (_, i) => msg(i + 1));
  assert.throws(() => ingest(data, { msgs, get_updates_buf: "bad" }, "me", "queue"), /容量/);
  assert.equal(data.cursor, "last");
  assert.equal(data.jobs.length, 0);
  assert.equal(data.seen.length, 0);
});

test("a concurrent successful poll cannot clear a newer pause, and paused claims do not count", () => {
  const data = fresh();
  pause(data, 10);
  ingest(data, { msgs: [msg(1)] }, "me", "queue", 15);
  assert.equal(data.health.pausedUntil, 3600010);
  assert.equal(claimNext(data, 16), null);
  assert.equal(data.jobs[0].attempts, 0);
  assert.equal(claimNext(data, 3600011).attempts, 1);
});

test("protected work needs reconciliation after expiry, ordinary retries preserve order", () => {
  const data = fresh();
  ingest(data, { msgs: [msg(1), msg(2)] }, "me", "queue");
  const first = claimNext(data, 100);
  owned(data, "1", first.claim, "release", 101);
  assert.equal(claimNext(data, 102), null);
  const retry = claimNext(data, 10101);
  assert.equal(retry.messageId, "1");
  owned(data, "1", retry.claim, "protect", 10102);
  recover(data, 400000);
  assert.equal(data.jobs[0].state, "unknown");
  resolve(data, "1", "retry");
  assert.equal(claimNext(data).protected, undefined);
});

test("public attachment and quote summaries never copy CDN links, keys or entire nested items", () => {
  const media = { full_url: "private-url", encrypt_query_param: "private-param", aes_key: "private-key" };
  const parsed = parseItems([
    { type: 4, file_item: { media, file_name: "../../doc.txt" },
      ref_msg: { svr_id: "100", message_item: { type: 1, text_item: { text: "quoted" }, media } } },
    { type: 3, voice_item: { media, text: "transcript", playtime: 3000 } },
    { type: 2, image_item: { media, aeskey: "private-hex" } }, { type: 5, video_item: { media } },
  ]);
  const job = publicJob(parsed);
  assert.doesNotMatch(JSON.stringify(job), /private-|\.\.\//);
  assert.equal(job.attachments[0].name, "doc.txt");
  assert.equal(job.attachments[1].durationMs, 3000);
  assert.deepEqual(job.attachments.map(x => x.kind), ["file", "voice", "image", "video"]);
  assert.deepEqual(job.quote, { text: "quoted", kind: "text", messageId: "100" });
  assert.equal(quotedReply({ ...job, messageId: "local-x" }, "answer", true).ref, undefined);
});

test("UTF-8 chunks retain whitespace, graphemes and oversized combining sequences", () => {
  const group = "🧑🏽‍💻";
  const text = "一".repeat(1200) + "\n" + group.repeat(600) + "a" + "\u0302".repeat(3000) + "尾";
  const parts = splitText(text);
  assert.equal(parts.join(""), text);
  assert.ok(parts[0].endsWith("\n"));
  assert.ok(parts.every(part => part.length && Buffer.byteLength(part) <= 3800 && part.isWellFormed()));
  assert.ok(parts.every(part => !part.includes(group) || !part.replaceAll(group, "").includes("💻")));
  assert.throws(() => splitText("文".repeat(22000)), /64 KiB/);
});

test("API and CDN destinations have separate HTTPS policies", () => {
  for (const url of ["https://ilinkai.weixin.qq.com.example.org", "https://localhost:8443",
    "https://test.cdn.weixin.qq.com", "https://ilinkai.weixin.qq.com/route", "https://u@ilinkai.weixin.qq.com"]) {
    assert.throws(() => new WeixinClient({ baseUrl: url }));
  }
  for (const url of ["https://ilinkai.weixin.qq.com", "http://test.cdn.weixin.qq.com",
    "https://cdn.weixin.qq.com.example.org", "https://test.cdn.weixin.qq.com:8080"]) {
    assert.throws(() => trustedUrl(url, "cdn"));
  }
});

test("download supports both key encodings, explicit image key precedence and plain images", async () => {
  const key = crypto.randomBytes(16);
  const bytes = Buffer.from("test data");
  const encrypted = encryptAesEcb(bytes, key);
  let expected = "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=a%2Bb";
  let payload = encrypted;
  const client = new WeixinClient({ token: "private", fetchImpl: async (url, opts) => {
    assert.equal(url, expected);
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers, undefined);
    return new Response(payload);
  } });
  const entry = { kind: "file", downloadable: true, len: String(bytes.length),
    md5: crypto.createHash("md5").update(bytes).digest("hex"), media: { encrypt_query_param: "a+b" } };
  for (const raw of [key, Buffer.from(key.toString("hex"))]) {
    entry.media.aes_key = raw.toString("base64");
    assert.deepEqual(await downloadMedia(client, entry), bytes);
  }
  await assert.rejects(downloadMedia(client, { ...entry, md5: "wrong" }), /不符/);
  expected = "https://test.cdn.weixin.qq.com/download?fixed=1";
  const image = { kind: "image", downloadable: true, media: { full_url: expected } };
  assert.deepEqual(await downloadMedia(client, { ...image, hexKey: key.toString("hex"),
    media: { ...image.media, aes_key: "invalid" } }), bytes);
  payload = bytes;
  assert.deepEqual(await downloadMedia(client, image), bytes);
  await assert.rejects(downloadMedia(client, { ...image, kind: "video" }), /密钥/);
});

test("download refuses untrusted hosts before fetch and bounds declared and streamed bodies", async () => {
  let calls = 0;
  const client = new WeixinClient({ fetchImpl: () => calls++ });
  await assert.rejects(downloadMedia(client, { kind: "image", downloadable: true,
    media: { full_url: "https://invalid.test/private" } }), /受信任/);
  assert.equal(calls, 0);
  await assert.rejects(boundedBody(new Response("1234"), 3), /大小/);
  await assert.rejects(boundedBody(new Response("1", { headers: { "content-length": "100" } }), 3), /大小/);
});

test("CDN must confirm HTTP 200 and a nonempty download parameter before send", async () => {
  for (const [status, header] of [[202, "abc"], [200, ""]]) {
    const calls = [];
    const client = new WeixinClient({ fetchImpl: async url => {
      calls.push(url);
      if (calls.length === 1) return Response.json({ upload_param: "up" });
      return new Response(null, { status, headers: { "x-encrypted-param": header } });
    } });
    await assert.rejects(client.sendVideo({ to: "me", data: Buffer.from("video") }), /上传失败/);
    assert.equal(calls.length, 2);
  }
});

test("SILK round trip produces 16 kHz WAV and rejects truncated frames and invalid WAV", async () => {
  const wav = wavFromPcm(Buffer.alloc(16000));
  const encoded = await prepareVoice(wav, true);
  assert.equal(encoded.durationMs, 500);
  assert.equal(encoded.data.toString("latin1", 1, 10), "#!SILK_V3");
  const decoded = await prepareVoice(encoded.data);
  assert.equal(decoded.data.length, wav.length);
  assert.equal(decoded.data.readUInt32LE(24), 16000);
  await assert.rejects(prepareVoice(encoded.data.subarray(0, -2)));
  await assert.rejects(prepareVoice(wav.subarray(0, -1)));
  await assert.rejects(prepareVoice(wavFromPcm(Buffer.alloc(61 * 32000)), true), /60 秒/);
});

test("schedules enforce dates and time zones, skip stale sends and never duplicate uncertain work", () => {
  const data = fresh();
  const time = "2030-01-02T08:00:00+08:00";
  const due = Date.parse(time);
  for (const wrong of ["2030-02-30T08:00Z", "2030-01-01 08:00", "2030-01-02T08:00:00"]) {
    assert.throws(() => addSchedule(data, wrong, undefined, "hello", 0));
  }
  assert.throws(() => addSchedule(data, time, "0m", "hello", 0));
  const first = addSchedule(data, time, undefined, "test", 0);
  const recurring = addSchedule(data, time, "1h", "hello", 0);
  assert.equal(first.at, "2030-01-02T00:00:00.000Z");
  assert.equal(takeDue(data, due - 1), undefined);
  const now = due + 3 * 3600000;
  assert.equal(takeDue(data, now).id, recurring.id);
  assert.equal(takeDue(data, now), undefined);
  assert.equal(listSchedules(data)[0].state, "missed");
  data.schedules[1].pid = 0;
  assert.equal(takeDue(data, now), undefined);
  assert.equal(listSchedules(data)[1].state, "unknown");
  changeSchedule(data, recurring.id, "sent", now + 10);
  assert.equal(data.schedules[1].due, now + 3600000);
  changeSchedule(data, first.id, "retry", now);
  assert.equal(takeDue(data, now).id, first.id);
  assert.throws(() => changeSchedule(data, first.id, "cancel"), /正在发送/);
});
