import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { encryptAesEcb } from "../src/client.mjs";
import { prepareVoice, wavFromPcm } from "../src/voice.mjs";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("../", import.meta.url));

// This preloader is inherited by detached listeners too. No WeChat calls leave the process.
function mock() {
  const scenario = JSON.parse(process.env.SCENARIO);
  const responses = scenario.batches ?? [];
  let sent = 0;
  if (process.argv[2] === "run") setTimeout(() => process.exit(93), 30000).unref();
  globalThis.fetch = async (url, opts) => {
    const name = new URL(url).pathname.split("/").pop();
    const body = name === "upload" ? { size: opts.body.length } : JSON.parse(opts.body ?? "{}");
    fs.appendFileSync(process.env.TRACE, JSON.stringify({ name, body }) + "\n");
    if (name === "getupdates") {
      if (responses.length) return Response.json(responses.shift());
      if (!scenario.hold) process.exit(0);
      return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(opts.signal.reason)));
    }
    if (name === "get_bot_qrcode") return Response.json({ qrcode: "secretQR", qrcode_img_content: "privateLink" });
    if (name === "get_qrcode_status") return Response.json({
      status: "confirmed", bot_token: "private-" + scenario.user, ilink_user_id: scenario.user,
      ilink_bot_id: "bot", baseurl: "https://ilinkai.weixin.qq.com",
    });
    if (name === "sendmessage") {
      sent++;
      if (scenario.send === "pause") return Response.json({ ret: 0, errcode: -14 });
      if (sent === scenario.rejectPart) return Response.json({ ret: 3 });
      if (scenario.send === "timeout") throw new Error("private-network-message");
      if (scenario.send === "reject") return Response.json({ errcode: 2, errmsg: "private-network-message" });
      return Response.json({ ret: 0, message_id: 99 });
    }
    if (name === "getconfig") return Response.json({ ret: 0, typing_ticket: "private-ticket" });
    if (name === "getuploadurl") return Response.json({ ret: 0, upload_full_url: "https://test.cdn.weixin.qq.com/upload" });
    if (name === "download") return new Response(Buffer.from(scenario.download, "base64"));
    if (name === "upload") {
      if (scenario.failUpload) return new Response("private-body", { status: 503 });
      return new Response("", { headers: { "x-encrypted-param": "download" } });
    }
    if (["notifystart", "notifystop", "sendtyping"].includes(name)) return Response.json({ ret: 0 });
    throw new Error("Unexpected mock request");
  };
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "muse cli-"));
  const state = path.join(root, "state");
  const outbox = path.join(root, "outbox");
  fs.mkdirSync(outbox);
  fs.mkdirSync(state, { mode: 0o700 });
  const preload = path.join(root, "mock.mjs");
  fs.writeFileSync(preload, "import fs from 'node:fs';\n(" + mock.toString() + ")();");
  const trace = path.join(root, "requests");
  const put = (filename, value) => fs.writeFileSync(path.join(state, filename), JSON.stringify(value), { mode: 0o600 });
  put("account.json", { ilinkUserId: "owner", ilinkBotId: "bot", botToken: "private-token", baseUrl: "https://ilinkai.weixin.qq.com" });
  async function cli(args, scenario = {}) {
    const env = {
      PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
      MUSE_WEIXIN_STATE_DIR: state, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
      MUSE_WEIXIN_OUTBOX: outbox,
      TRACE: trace, SCENARIO: JSON.stringify(scenario),
    };
    if (scenario.mode) env.REPLY_MODE = scenario.mode;
    if (scenario.nativeVoice !== undefined) env.MUSE_WEIXIN_NATIVE_VOICE = scenario.nativeVoice;
    if (scenario.whisper) {
      env.MUSE_WHISPER_CLI = scenario.whisper;
      env.MUSE_WHISPER_MODEL = path.join(root, "test model.bin");
    }
    const shell = args[0] === "shell";
    const pending = exec(shell ? "sh" : process.execPath,
      shell ? ["examples/muse-hook.sh", ...args.slice(1)] : ["src/cli.mjs", ...args], { cwd, env, timeout: 10000 });
    if (scenario.stdin !== undefined) pending.child.stdin.end(scenario.stdin);
    const { stdout, stderr } = await pending;
    assert.doesNotMatch(stdout + stderr, /private-|secretQR|privateLink|ctx-/);
    return stdout.trim();
  }
  function calls(name) {
    if (!fs.existsSync(trace)) return [];
    return fs.readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(e => e.name === name).map(e => e.body);
  }
  t.after(async () => {
    try {
      if (fs.existsSync(path.join(state, "runtime.json"))) await cli(["stop"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  const queue = (...ids) => cli(["run"], { mode: "queue", batches: [batch(...ids)] });
  const jobs = async () => JSON.parse(await cli(["pending", "--json"]));
  const status = async () => JSON.parse(await cli(["status", "--json"]));
  function modify(fn) {
    const dir = path.join(state, "accounts");
    const db = fs.readdirSync(dir).map(name => path.join(dir, name))
      .find(p => JSON.parse(fs.readFileSync(p)).jobs.some(j => j.from === "owner"));
    const data = JSON.parse(fs.readFileSync(db));
    fn(data);
    fs.writeFileSync(db, JSON.stringify(data));
  }
  return { cli, queue, jobs, status, calls, put, state, outbox, modify };
}

function batch(...ids) {
  return { ret: 0, get_updates_buf: "next", msgs: ids.map(id => ({
    message_type: 1, message_id: id, from_user_id: "owner", context_token: "ctx-" + id,
    item_list: [{ type: 1, text_item: { text: "inbound-" + id } }],
  })) };
}

test("foreground echo is private, deduplicated and excluded after switching to queue", async t => {
  const { cli, queue, jobs, calls, state } = setup(t);
  const response = batch(1, 1, 2);
  response.msgs[2].from_user_id = "other";
  const logs = await cli(["run"], { batches: [response] });
  assert.doesNotMatch(logs, /inbound-|other/);
  assert.deepEqual(calls("sendmessage").map(b => b.msg.to_user_id), ["owner"]);
  await queue(1, 3);
  await queue(3);
  assert.deepEqual((await jobs()).map(j => j.messageId), ["3"]);
  assert.doesNotMatch(fs.readFileSync(path.join(state, "inbox.jsonl"), "utf8"), /ctx-|inbound-[12]/);
  await assert.rejects(cli(["run"], { mode: "typo" }), /REPLY_MODE/);
});

test("concurrent hooks and duplicate replies deliver once using the original message context", async t => {
  const { cli, queue, jobs, calls } = setup(t);
  await queue(11, 12);
  const claims = (await Promise.all(Array.from({ length: 6 }, () => cli(["hook"])))).filter(Boolean);
  assert.equal(claims.length, 1);
  const { messageId, claim } = JSON.parse(claims[0]);
  assert.equal(messageId, "11");
  await assert.rejects(cli(["reply", "11", "--claim", "bad", "oops"]));
  await assert.rejects(cli(["reply", "11", "oops"]));
  await cli(["renew", "11", claim]);
  const send = () => cli(["reply", "11", "--claim", claim, "text"]);
  const results = await Promise.allSettled([send(), send()]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(calls("sendmessage").length, 1);
  assert.equal(calls("sendmessage")[0].msg.context_token, "ctx-11");
  assert.equal((await jobs()).length, 1);
  const next = JSON.parse(await cli(["hook"]));
  await cli(["ack", "12", next.claim]);
  assert.deepEqual(await jobs(), []);
  assert.equal(await cli(["hook"]), "");
});

test("waiting Hook releases the lock, notices an arrival and claims it before the next tick", async t => {
  const { cli, queue, status, jobs } = setup(t);
  const waiting = cli(["hook", "--wait-ms", "4000"]);
  for (let n = 0; n < 40 && !(await status()).lastHookAt; n++) await delay(20);
  assert.ok((await status()).lastHookAt);
  await queue("18446744073709551614");
  const job = JSON.parse(await waiting);
  assert.equal(job.messageId, "18446744073709551614");
  assert.equal(job.attempts, 1);
  assert.equal(await cli(["hook", "--wait-ms", "30000"]), "");
  assert.equal((await jobs()).length, 1);
  assert.ok((await status()).claimedForMs >= 0);
});

test("idle Hook times out silently and invalid wait options cannot claim or start a listener", async t => {
  const { cli, queue, jobs, calls } = setup(t);
  const start = performance.now();
  assert.equal(await cli(["hook", "--wait-ms", "150"]), "");
  assert.ok(performance.now() - start >= 140);
  await queue(1);
  const count = calls("getupdates").length;
  for (const value of ["", "-1", "1.5", "30001", "NaN"]) {
    await assert.rejects(cli(["shell", "--wait-ms", value]), /参数错误/);
  }
  assert.equal(calls("getupdates").length, count);
  assert.equal((await jobs())[0].attempts, 0);
  assert.equal(JSON.parse(await cli(["hook", "--wait-ms", "0"])).messageId, "1");
});

test("reply --next drains arrivals one at a time despite racing Hooks, with private per-stage timings", async t => {
  const { cli, queue, status, jobs, calls, outbox, modify } = setup(t);
  const incoming = batch(1);
  incoming.msgs[0].create_time_ms = Date.now() - 100;
  await cli(["run"], { mode: "queue", batches: [incoming] });
  modify(data => { data.jobs[0].at = new Date(Date.now() - 3000).toISOString(); });
  const first = JSON.parse(await cli(["hook"]));
  await queue(2, 3);
  await cli(["renew", "1", first.claim]);
  const [line, ...hooks] = await Promise.all([
    cli(["reply", "1", "--claim", first.claim, "--next", "--quote", "--stdin"], { stdin: "first" }),
    ...Array.from({ length: 4 }, () => cli(["hook"])),
  ]);
  assert.ok(hooks.every(output => !output));
  const { sent, next: second } = JSON.parse(line);
  assert.equal(sent, true);
  assert.equal(second.messageId, "2");
  assert.equal(second.text, "inbound-2");
  assert.notEqual(second.claim, first.claim);
  assert.deepEqual((await jobs()).map(j => j.state), ["claimed", "pending"]);
  const afterFirst = await status();
  assert.equal(afterFirst.lastReplyTiming.source, "hook");
  assert.ok(afterFirst.lastReplyTiming.inboundMs >= 100);
  assert.ok(afterFirst.lastReplyTiming.queueMs >= 3000);
  assert.ok(afterFirst.lastReplyTiming.processingMs > 0);
  assert.ok(afterFirst.lastReplyTiming.sendMs >= 0);
  assert.doesNotMatch(JSON.stringify(afterFirst), /inbound-|messageId|contextToken/);
  assert.ok(!JSON.stringify(afterFirst).includes(second.claim));
  const source = path.join(outbox, "file.txt");
  fs.writeFileSync(source, "example");
  const file = await cli(["reply-file", "2", "--claim", second.claim, "--next", source]);
  const third = JSON.parse(file).next;
  assert.equal(third.messageId, "3");
  const last = await cli(["reply", "3", "--claim", third.claim, "--next", "last"]);
  assert.deepEqual(JSON.parse(last), { sent: true, next: null });
  const afterLast = await status();
  assert.equal(afterLast.lastHookAt, afterFirst.lastHookAt);
  assert.equal(afterLast.lastReplyTiming.source, "next");
  assert.equal(afterLast.lastReplyTiming.inboundMs, null);
  assert.equal(afterLast.lastReplyTiming.at, afterLast.lastReplyAt);
  assert.equal(afterLast.today.replied, 3);
  assert.equal(afterLast.claimedForMs, null);
  assert.deepEqual(calls("sendmessage").map(b => b.msg.context_token), ["ctx-1", "ctx-2", "ctx-3"]);
  assert.equal(calls("sendmessage")[0].msg.item_list[0].text_item.text, "> inbound-1\nfirst");
  assert.deepEqual(await jobs(), []);
});

test("continuation requires a claim and never takes another job on rejection or unknown delivery", async t => {
  const { cli, queue, jobs, calls, status } = setup(t);
  await queue(1, 2, 3);
  await assert.rejects(cli(["reply", "1", "--next", "test"]));
  const first = JSON.parse(await cli(["hook"]));
  await assert.rejects(cli(["reply-voice", "1", "--claim", first.claim, "--next", "--native", "test.wav"],
    { nativeVoice: "1" }), /参数错误/);
  assert.equal(calls("sendmessage").length, 0);
  await assert.rejects(cli(["reply", "1", "--claim", first.claim, "--next", "test"], { send: "timeout" }), /unknown/);
  assert.deepEqual((await jobs()).map(j => j.state), ["unknown", "pending", "pending"]);
  const second = JSON.parse(await cli(["hook"]));
  await assert.rejects(cli(["reply", "2", "--claim", second.claim, "--next", "test"], { send: "reject" }), /pending/);
  assert.equal(await cli(["hook"]), "");
  assert.deepEqual((await jobs()).map(j => j.attempts), [1, 1, 0]);
  assert.equal((await status()).lastReplyTiming, null);
});

test("reply --next respects a retry barrier and manual stop", async t => {
  const { cli, queue, jobs, modify } = setup(t);
  await queue(1, 2, 3);
  const first = JSON.parse(await cli(["hook"]));
  modify(data => { data.jobs[1].retryAt = Date.now() + 60000; });
  const result = await cli(["reply", "1", "--claim", first.claim, "--next", "first"]);
  assert.deepEqual(JSON.parse(result), { sent: true, next: null });
  assert.deepEqual((await jobs()).map(j => j.state), ["pending", "pending"]);
  modify(data => { delete data.jobs[0].retryAt; });
  const second = JSON.parse(await cli(["hook"]));
  await cli(["stop"]);
  const last = await cli(["reply", "2", "--claim", second.claim, "--next", "second"]);
  assert.equal(JSON.parse(last).next, null);
  assert.equal((await jobs())[0].attempts, 0);
});

test("unknown delivery is not retried, explicit business failure has bounded delay", async t => {
  const { cli, queue, jobs, calls } = setup(t);
  await queue(1);
  await assert.rejects(cli(["reply", "1", "hello"], { send: "timeout" }), err =>
    err.stderr.includes("unknown") && !err.stderr.includes("private-"));
  assert.equal((await jobs())[0].state, "unknown");
  assert.equal(await cli(["hook"]), "");
  await assert.rejects(cli(["reply", "1", "again"]));
  assert.equal(calls("sendmessage").length, 1);
  await cli(["resolve", "1", "retry"]);
  await assert.rejects(cli(["reply", "1", "hello"], { send: "reject" }), /pending/);
  const [job] = await jobs();
  assert.equal(job.state, "pending");
  assert.ok(job.retryAt > Date.now());
});

test("reply via stdin preserves newlines, quotes, unicode and shell punctuation", async t => {
  const { cli, queue, jobs, calls } = setup(t);
  await queue(8);
  const { claim } = JSON.parse(await cli(["hook"]));
  const stdin = "正文 🌱\n'quoted' \"double\" $HOME & /a/b\n";
  const result = await cli(["reply", "8", "--claim", claim, "--stdin"], { stdin });
  assert.doesNotMatch(result, /正文/);
  assert.equal(calls("sendmessage")[0].msg.item_list[0].text_item.text, stdin);
  assert.deepEqual(await jobs(), []);
});

test("login isolates cursors and jobs by account, same identity resumes, logout removes credentials", async t => {
  const { cli, queue, jobs, calls, state, status } = setup(t);
  await queue(4);
  await cli(["login"], { user: "second" });
  assert.equal(fs.existsSync(path.join(state, "login-qr.png")), false);
  assert.deepEqual(await jobs(), []);
  await queue();
  assert.equal(calls("getupdates").at(-2).get_updates_buf, "");
  await cli(["login"], { user: "owner" });
  assert.equal((await jobs())[0].messageId, "4");
  await queue(4);
  assert.equal(calls("getupdates").at(-2).get_updates_buf, "next");
  await cli(["logout"]);
  assert.equal((await status()).loggedInLocally, false);
  assert.equal(fs.existsSync(path.join(state, "account.json")), false);
  assert.equal(fs.existsSync(path.join(state, "inbox.jsonl")), false);
  await assert.rejects(cli(["doctor", "--json"]));
});

test("upgrade archives v1 history, retains current cursor, skips echoes and refuses corrupt state", async t => {
  const { put, state, queue, jobs, calls } = setup(t);
  put("sync.json", { getUpdatesBuf: "legacy", seenIds: ["5"], contexts: { owner: "ctx-5", other: "irrelevant" } });
  put("inbox.jsonl", { messageId: "5", from: "owner" });
  put("replied.json", []);
  await queue(5, 6);
  assert.equal(calls("getupdates")[0].get_updates_buf, "legacy");
  assert.deepEqual((await jobs()).map(j => j.messageId), ["6"]);
  assert.ok(fs.existsSync(path.join(state, "legacy-v1", "inbox.jsonl")));
  const dir = path.join(state, "accounts");
  const store = path.join(dir, fs.readdirSync(dir)[0]);
  assert.equal(fs.statSync(store).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(store, "utf8"), /irrelevant/);
  fs.writeFileSync(store, "{not-json");
  await assert.rejects(jobs(), /损坏/);
  assert.equal(fs.readFileSync(store, "utf8"), "{not-json");
});

test("cannot send blank messages, send to other people or attach state files", async t => {
  const { cli, state, calls } = setup(t);
  await assert.rejects(cli(["send", "@me", " "]));
  await assert.rejects(cli(["send", "other", "hello"]));
  await assert.rejects(cli(["send-file", "@me", path.join(state, "account.json")]), /状态文件/);
  assert.equal(calls("sendmessage").length, 0);
});

test("media replies target the claimed message and mark it complete only after send", async t => {
  const { cli, queue, jobs, calls, outbox } = setup(t);
  await queue(1, 2);
  const target = path.join(outbox, "hello world.txt");
  fs.writeFileSync(target, "hello");
  const task = JSON.parse(await cli(["hook"]));
  await cli(["reply-file", "1", "--claim", task.claim, target]);
  assert.equal(calls("sendmessage")[0].msg.context_token, "ctx-1");
  assert.equal(calls("sendmessage")[0].msg.item_list[0].file_item.file_name, "hello world.txt");
  assert.deepEqual((await jobs()).map(job => job.messageId), ["2"]);
  await assert.rejects(cli(["reply-file", "2", target], { failUpload: true }), err =>
    err.stderr.includes("pending") && !err.stderr.includes("private-body"));
  assert.equal(calls("sendmessage").length, 1);
  assert.equal((await jobs())[0].state, "pending");
});

test("a fresh grant clears the previous session pause without dropping pending work", async t => {
  const { cli, queue, jobs, state, status } = setup(t);
  await queue(42);
  const dir = path.join(state, "accounts");
  const db = path.join(dir, fs.readdirSync(dir)[0]);
  const data = JSON.parse(fs.readFileSync(db));
  data.health = { failures: 1, retryAt: Date.now() + 3600000 };
  fs.writeFileSync(db, JSON.stringify(data));
  await cli(["login"], { user: "owner" });
  assert.equal((await status()).retryAt, null);
  assert.equal((await jobs())[0].messageId, "42");
});

test("a watch tick restores a lost listener without inheriting the hook output pipe", async t => {
  const { cli, queue, status, state } = setup(t);
  await queue(15);
  const stale = path.join(state, "write.lock");
  fs.mkdirSync(stale);
  fs.writeFileSync(path.join(stale, "0-aaaa"), "");
  const job = JSON.parse(await cli(["shell"], { hold: true }));
  assert.equal(job.messageId, "15");
  assert.equal((await status()).running, true);
  await cli(["stop"]);
  assert.equal((await status()).running, false);
});

test("detached start, status, hook, restart and stop obey single-instance and manual stop", async t => {
  const { cli, calls, status } = setup(t);
  const scenario = { hold: true, batches: [batch(7)] };
  await Promise.all([cli(["start"], scenario), cli(["start"], scenario)]);
  for (let n = 0; n < 100 && !calls("sendtyping").length; n++) await delay(30);
  assert.equal(calls("notifystart").length, 1);
  assert.equal(calls("sendtyping")[0].status, 1);
  const first = await status();
  assert.equal(first.mode, "queue");
  assert.equal(first.counts.pending, 1);
  await cli(["doctor", "--json"]);
  await assert.rejects(cli(["login"]), /已有/);
  await assert.rejects(cli(["run"]), /已有/);
  const task = JSON.parse(await cli(["shell"], scenario));
  assert.equal(task.messageId, "7");
  await cli(["ack", "7", task.claim]);
  await cli(["restart"], scenario);
  assert.notEqual((await status()).pid, first.pid);
  await cli(["stop"]);
  assert.equal(await cli(["shell"], scenario), "");
  assert.equal((await status()).running, false);
  assert.equal(calls("notifystop").length, 2);
  assert.ok(calls("sendtyping").some(b => b.status === 2));
});

test("local logout succeeds even with damaged credentials and queue, preserving the damaged file", async t => {
  const { cli, queue, state } = setup(t);
  await queue(9);
  const dir = path.join(state, "accounts");
  const db = path.join(dir, fs.readdirSync(dir)[0]);
  fs.writeFileSync(db, "{bad");
  fs.writeFileSync(path.join(state, "account.json"), "[bad");
  await cli(["logout"]);
  assert.equal(fs.existsSync(path.join(state, "account.json")), false);
  assert.equal(fs.readFileSync(db, "utf8"), "{bad");
});

test("logout can remove credentials without trusting a corrupt process record", async t => {
  const { state, cli, put } = setup(t);
  put("runtime.json", null);
  await cli(["logout"]);
  assert.equal(fs.existsSync(path.join(state, "account.json")), false);
  assert.equal(fs.readFileSync(path.join(state, "runtime.json"), "utf8"), "null");
  put("runtime.json", {});
});

test("upgrade retains a 0.2 session pause while ordinary short retries allow claims", async t => {
  const { cli, queue, modify, status } = setup(t);
  await queue(1);
  const lastFailureAt = new Date().toISOString();
  modify(d => { d.health = { failures: 1, retryAt: Date.now() + 3599000, lastFailureAt }; });
  assert.equal(await cli(["hook"]), "");
  assert.ok((await status()).pausedUntil);
  modify(d => { d.health = { failures: 1, retryAt: Date.parse(lastFailureAt) + 2000, lastFailureAt }; });
  assert.equal(JSON.parse(await cli(["hook"])).messageId, "1");
});

test("a schedule with a missing due date is never sent", async t => {
  const { cli, queue, modify, calls } = setup(t);
  await queue(1);
  await cli(["schedule", "add", new Date(Date.now() + 60000).toISOString(), "later"]);
  modify(d => { delete d.schedules[0].due; });
  await assert.rejects(cli(["schedule", "tick"]), /格式异常/);
  assert.equal(calls("sendmessage").length, 0);
});

test("untranscribed SILK can be exported raw, decoded as WAV or piped into a local recognizer", async t => {
  const { cli, state } = setup(t);
  const response = batch(22);
  const key = Buffer.alloc(16, 9);
  const media = { encrypt_query_param: "private-param", aes_key: key.toString("base64") };
  response.msgs[0].item_list = [{ type: 3, voice_item: { media, encode_type: 6 } }];
  const { data } = await prepareVoice(wavFromPcm(Buffer.alloc(16000)), true);
  const download = encryptAesEcb(data, key).toString("base64");
  await cli(["run"], { mode: "queue", batches: [response] });
  const { claim } = JSON.parse(await cli(["hook"]));
  const params = ["22", "0", "--claim", claim];
  const raw = JSON.parse(await cli(["download", ...params, "--raw"], { download }));
  assert.deepEqual(fs.readFileSync(raw.path), data);
  const wav = JSON.parse(await cli(["download", ...params], { download }));
  assert.equal(fs.readFileSync(wav.path).toString("ascii", 0, 4), "RIFF");
  await assert.rejects(cli(["transcribe", ...params], { download }), /MUSE_WHISPER_MODEL/);
  const whisper = path.join(path.dirname(state), "fake recognizer.mjs");
  fs.writeFileSync(whisper, `#!/usr/bin/env node
import fs from "node:fs";
import assert from "node:assert/strict";
const bytes = fs.readFileSync(0);
assert.equal(bytes.readUInt32LE(24), 16000);
assert.ok(process.argv.some(arg => arg.endsWith("/test model.bin")));
assert.equal(process.argv.at(-1), "-");
console.log("模拟转写");
`, { mode: 0o700 });
  const transcript = JSON.parse(await cli(["transcribe", ...params], { whisper, download }));
  assert.deepEqual(transcript, { text: "模拟转写", source: "whisper" });
  await cli(["release", "22", claim]);
  assert.deepEqual(fs.readdirSync(path.join(state, "media")), []);
});

test("reauthorizing the same identity invalidates old claims and preserves untouched jobs", async t => {
  const { cli, queue, jobs, calls } = setup(t);
  await queue(1, 2);
  const { claim } = JSON.parse(await cli(["hook"]));
  await cli(["logout"]);
  await cli(["login"], { user: "owner" });
  for (const cmd of ["renew", "ack", "release", "protect"]) {
    await assert.rejects(cli([cmd, "1", claim]));
  }
  await assert.rejects(cli(["reply", "1", "--claim", claim, "test"]));
  assert.deepEqual((await jobs()).map(j => j.state), ["unknown", "pending"]);
  assert.equal(calls("sendmessage").length, 0);
});

test("a send returning -14 blocks direct sends, uploads, hooks, replies and scheduled sends", async t => {
  const { cli, queue, calls, status, jobs, outbox, modify } = setup(t);
  await queue(11);
  await cli(["schedule", "add", new Date(Date.now() + 60000).toISOString(), "hello"]);
  modify(data => { data.schedules[0].due = Date.now() - 1; });
  await assert.rejects(cli(["send", "@me", "first"], { send: "pause" }), /-14/);
  assert.ok(Date.parse((await status()).pausedUntil) > Date.now() + 3500000);
  assert.equal(await cli(["hook"]), "");
  assert.equal(await cli(["schedule", "tick"]), "null");
  const source = path.join(outbox, "demo");
  fs.writeFileSync(source, "test");
  for (const command of [["send", "@me", "again"], ["send-file", "@me", source], ["reply", "11", "answer"]]) {
    await assert.rejects(cli(command), /已暂停/);
  }
  assert.equal((await jobs())[0].attempts, 0);
  assert.equal(calls("sendmessage").length, 1);
  assert.equal(calls("getuploadurl").length, 0);
});

test("poll -14 persists across listener restart and manual stop", async t => {
  const { cli, status, calls, queue } = setup(t);
  await queue(1);
  await cli(["start"], { hold: true, batches: [{ ret: 0, errcode: -14 }] });
  for (let i = 0; i < 40 && !(await status()).pausedUntil; i++) await delay(30);
  assert.ok((await status()).pausedUntil);
  const before = calls("getupdates").length;
  await cli(["restart"], { hold: true });
  assert.equal(await cli(["hook"]), "");
  await cli(["stop"]);
  assert.equal(calls("getupdates").length, before);
  assert.ok((await status()).pausedUntil);
});

test("protected tasks and partly delivered quoted replies never automatically repeat", async t => {
  const { cli, queue, calls, jobs } = setup(t);
  await queue(7, 8);
  const { claim } = JSON.parse(await cli(["hook"]));
  await cli(["protect", "7", claim]);
  await assert.rejects(cli(["reply", "7", "--claim", claim, "done"], { send: "reject" }), /unknown/);
  await assert.rejects(cli(["reply", "8", "--native-quote", "--stdin"], {
    stdin: "正文🌱".repeat(600), rejectPart: 2,
  }), /unknown.*1\/2/);
  const parts = calls("sendmessage").slice(1).map(x => x.msg);
  assert.equal(parts[0].item_list[0].ref_msg.svr_id, "8");
  assert.equal(parts[1].item_list[0].ref_msg, undefined);
  assert.equal(parts.map(p => p.item_list[0].text_item.text).join(""), "> inbound-8\n" + "正文🌱".repeat(600));
  assert.notEqual(parts[0].client_id, parts[1].client_id);
  assert.ok(parts.every(p => p.context_token === "ctx-8"));
  assert.deepEqual((await jobs()).map(j => j.state), ["unknown", "unknown"]);
  assert.equal(await cli(["hook"]), "");
});

test("encrypted media requires a live claim, uses private names and is cleaned after acknowledgement", async t => {
  const { cli, state, calls } = setup(t);
  const response = batch(55);
  const key = Buffer.alloc(16, 17);
  const media = { encrypt_query_param: "private-link", aes_key: key.toString("base64"), encrypt_type: 1 };
  const bytes = Buffer.from("example file");
  const scenario = { download: encryptAesEcb(bytes, key).toString("base64") };
  response.msgs[0].item_list = [
    { type: 4, file_item: { file_name: "../../unsafe.sh", len: String(bytes.length), media } },
    { type: 3, voice_item: { text: "已有转写", media } },
    { type: 5, video_item: { media } },
    { type: 2, image_item: { media } },
  ];
  await cli(["run"], { mode: "queue", batches: [response] });
  assert.equal(calls("download").length, 0);
  const task = JSON.parse(await cli(["hook"]));
  assert.equal(task.attachments.length, 4);
  assert.doesNotMatch(JSON.stringify(task), /aes_key|encrypt_query_param|full_url/);
  const args = ["download", "55", "0", "--claim"];
  await assert.rejects(cli([...args, "wrong"], scenario));
  const transcript = JSON.parse(await cli(["transcribe", "55", "1", "--claim", task.claim]));
  assert.deepEqual(transcript, { text: "已有转写", source: "weixin" });
  assert.equal(calls("download").length, 0);
  const result = JSON.parse(await cli([...args, task.claim], scenario));
  assert.equal(path.dirname(result.path), path.join(state, "media"));
  assert.match(path.basename(result.path), /^[a-f0-9]{64}-0\.bin$/);
  assert.deepEqual(fs.readFileSync(result.path), bytes);
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
  await cli(["ack", "55", task.claim]);
  assert.equal(fs.existsSync(result.path), false);
  await assert.rejects(cli([...args, task.claim], scenario));
  assert.equal(calls("download").length, 1);
});

test("exported files must be direct, unlinked children of the outbox", async t => {
  const { cli, calls, outbox } = setup(t);
  const source = path.join(path.dirname(outbox), "unrelated.txt");
  fs.writeFileSync(source, "not an export");
  const hard = path.join(outbox, "hard");
  const soft = path.join(outbox, "soft");
  fs.linkSync(source, hard);
  fs.symlinkSync(source, soft);
  for (const file of [source, hard, soft]) await assert.rejects(cli(["send-file", "@me", file]));
  assert.equal(calls("getuploadurl").length, 0);
});

test("disabled native voice never uploads or consumes a claim, which can still send one WAV", async t => {
  const { cli, calls, outbox, queue, jobs, status } = setup(t);
  const wav = path.join(outbox, "test.wav");
  fs.writeFileSync(wav, wavFromPcm(Buffer.alloc(16000)));
  const blocked = /原生语音.*未发送.*去掉 --native/;
  for (const nativeVoice of [undefined, "0", "true", " 1"]) {
    await assert.rejects(cli(["send-voice", "@me", "--native", wav], { nativeVoice }), blocked);
  }
  await queue(5);
  await assert.rejects(cli(["reply-voice", "5", "--native", wav]), blocked);
  assert.equal((await jobs())[0].attempts, 0);
  const task = JSON.parse(await cli(["hook"]));
  const args = ["reply-voice", "5", "--claim", task.claim];
  const before = await jobs();
  await assert.rejects(cli([...args, "--native", wav]), blocked);
  assert.deepEqual(await jobs(), before);
  assert.equal(calls("getuploadurl").length, 0);
  assert.equal(calls("sendmessage").length, 0);
  await cli([...args, wav]);
  assert.deepEqual(calls("getuploadurl").map(b => b.media_type), [3]);
  assert.deepEqual(calls("sendmessage").map(b => b.msg.item_list[0].file_item.file_name), ["voice.wav"]);
  assert.deepEqual(await jobs(), []);
  assert.equal((await status()).today.replied, 1);
});

test("voice requires both opt-ins for SILK and video reply uses original context", async t => {
  const { cli, calls, outbox, queue, jobs } = setup(t);
  const wav = path.join(outbox, "test.wav");
  fs.writeFileSync(wav, wavFromPcm(Buffer.alloc(16000)));
  const video = path.join(outbox, "video.mp4");
  fs.writeFileSync(video, Buffer.from("0000ftypisom"));
  await cli(["send-voice", "@me", wav]);
  await cli(["send-voice", "@me", wav], { nativeVoice: "1" });
  const result = await cli(["send-voice", "@me", "--native", wav], { nativeVoice: "1" });
  assert.match(result, /接口已受理.*手机.*核对/);
  assert.doesNotMatch(result, /已发送/);
  await queue(5);
  const task = JSON.parse(await cli(["hook"]));
  await cli(["reply-video", "5", "--claim", task.claim, video]);
  const messages = calls("sendmessage").map(b => b.msg);
  assert.deepEqual(calls("getuploadurl").map(b => b.media_type), [3, 3, 4, 2]);
  assert.deepEqual(messages.map(m => m.item_list[0].type), [4, 4, 3, 5]);
  assert.equal(messages[0].item_list[0].file_item.file_name, "voice.wav");
  const voice = messages[2].item_list[0].voice_item;
  assert.equal(voice.encode_type, 6);
  assert.equal(voice.playtime, 500);
  assert.equal(messages[3].context_token, "ctx-5");
  assert.equal(messages[3].item_list[0].video_item.video_size, 16);
  assert.deepEqual(await jobs(), []);
});

test("accepted native voice replies await manual resolution without retrying or counting delivery", async t => {
  const { cli, calls, outbox, queue, jobs, status } = setup(t);
  const wav = path.join(outbox, "test.wav");
  fs.writeFileSync(wav, wavFromPcm(Buffer.alloc(5960 * 32)));
  await queue(7, 8);
  for (const id of ["7", "8"]) {
    const { claim, messageId } = JSON.parse(await cli(["hook"]));
    assert.equal(messageId, id);
    await assert.rejects(cli(["reply-voice", id, "--claim", claim, "--native", wav], { nativeVoice: "1" }),
      err => err.code === 1 && /接口已受理.*unknown.*核对.*resolve/.test(err.stderr));
    await assert.rejects(cli(["reply-voice", id, "--claim", claim, wav]));
  }
  assert.deepEqual((await jobs()).map(j => j.state), ["unknown", "unknown"]);
  assert.equal((await status()).today.replied, 0);
  assert.equal(await cli(["hook"]), "");
  assert.deepEqual(calls("sendmessage").map(b => b.msg.context_token), ["ctx-7", "ctx-8"]);
  assert.deepEqual(calls("sendmessage").map(b => b.msg.item_list[0].voice_item.playtime), [5960, 5960]);
  await cli(["resolve", "7", "sent"]);
  assert.equal((await status()).today.replied, 1);
  await cli(["resolve", "8", "retry"]);
  const retry = JSON.parse(await cli(["hook"]));
  await cli(["reply-voice", "8", "--claim", retry.claim, wav], { nativeVoice: "1" });
  assert.deepEqual(calls("sendmessage").map(b => b.msg.item_list[0].type), [3, 3, 4]);
  assert.deepEqual(await jobs(), []);
  assert.equal((await status()).today.replied, 2);
});

test("scheduled tasks are private, scoped to the account, and reconciled after uncertain delivery", async t => {
  const { cli, queue, calls, modify, status } = setup(t);
  await queue(1);
  const future = new Date(Date.now() + 60000).toISOString();
  const task = JSON.parse(await cli(["schedule", "add", future, "--every", "1h", "--stdin"], { stdin: "reminder" }));
  assert.doesNotMatch(await cli(["schedule", "list"]), /reminder/);
  assert.match(await cli(["schedule", "list", "--text"]), /reminder/);
  await cli(["login"], { user: "second" });
  assert.equal(await cli(["schedule", "list"]), "[]");
  await cli(["login"], { user: "owner" });
  await cli(["schedule", "cancel", task.id]);
  const added = JSON.parse(await cli(["schedule", "add", future, "once"]));
  modify(data => {
    if (data.schedules.length) data.schedules[0].due = Date.now() - 1;
  });
  await assert.rejects(cli(["schedule", "tick"], { send: "timeout" }), err => /unknown/.test(err.stdout));
  assert.equal((await status()).schedules.unknown, 1);
  assert.equal(await cli(["schedule", "tick"]), "null");
  await cli(["schedule", "resolve", added.id, "retry"]);
  const ticks = await Promise.all(Array.from({ length: 4 }, () => cli(["schedule", "tick"])));
  assert.equal(ticks.filter(x => x.includes("sent")).length, 1);
  assert.equal(calls("sendmessage").length, 2);
  assert.equal(calls("sendmessage")[1].msg.context_token, "ctx-1");
  assert.equal(await cli(["schedule", "list"]), "[]");
});

test("the queue listener runs due schedules independent of the long poll and diagnoses a missing Hook", async t => {
  const { cli, queue, calls, modify, status } = setup(t);
  await queue(3);
  await cli(["schedule", "add", new Date(Date.now() + 60000).toISOString(), "background"]);
  modify(data => {
    data.schedules[0].due = Date.now() - 1;
    data.jobs[0].at = new Date(Date.now() - 360000).toISOString();
  });
  await cli(["start"], { hold: true });
  for (let i = 0; i < 80 && !calls("sendmessage").length; i++) await delay(50);
  assert.equal(calls("sendmessage").length, 1);
  assert.equal(calls("sendmessage")[0].msg.to_user_id, "owner");
  assert.match((await status()).issues.join(" "), /Muse Hook/);
  await cli(["stop"]);
  assert.equal(await cli(["schedule", "list"]), "[]");
});
