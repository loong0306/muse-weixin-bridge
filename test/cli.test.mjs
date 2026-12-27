import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const cwd = fileURLToPath(new URL("../", import.meta.url));

// This preloader is inherited by detached listeners too. No WeChat calls leave the process.
function mock() {
  const scenario = JSON.parse(process.env.SCENARIO);
  const responses = scenario.batches ?? [];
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
      ilink_bot_id: "bot", baseurl: "https://mock.invalid",
    });
    if (name === "sendmessage") {
      if (scenario.send === "timeout") throw new Error("private-network-message");
      if (scenario.send === "reject") return Response.json({ errcode: 2, errmsg: "private-network-message" });
      return Response.json({ ret: 0, message_id: 99 });
    }
    if (name === "getconfig") return Response.json({ ret: 0, typing_ticket: "private-ticket" });
    if (name === "getuploadurl") return Response.json({ ret: 0, upload_full_url: "https://mock.invalid/upload" });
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
  fs.mkdirSync(state, { mode: 0o700 });
  const preload = path.join(root, "mock.mjs");
  fs.writeFileSync(preload, "import fs from 'node:fs';\n(" + mock.toString() + ")();");
  const trace = path.join(root, "requests");
  const put = (filename, value) => fs.writeFileSync(path.join(state, filename), JSON.stringify(value), { mode: 0o600 });
  put("account.json", { ilinkUserId: "owner", ilinkBotId: "bot", botToken: "private-token", baseUrl: "https://mock.invalid" });
  async function cli(args, scenario = {}) {
    const env = {
      PATH: path.dirname(process.execPath) + path.delimiter + process.env.PATH,
      MUSE_WEIXIN_STATE_DIR: state, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
      TRACE: trace, SCENARIO: JSON.stringify(scenario),
    };
    if (scenario.mode) env.REPLY_MODE = scenario.mode;
    const shell = args[0] === "shell";
    const pending = exec(shell ? "sh" : process.execPath,
      shell ? ["examples/muse-hook.sh"] : ["src/cli.mjs", ...args], { cwd, env, timeout: 10000 });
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
  return { cli, queue, jobs, status, calls, put, state };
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
  const { cli, queue, jobs, calls, state } = setup(t);
  await queue(1, 2);
  const target = path.join(path.dirname(state), "hello world.txt");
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
