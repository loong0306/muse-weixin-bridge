import test from "node:test";
import assert from "node:assert/strict";
import { claimNext, daily, ingest, LEASE_MS, owned, publicJob, recover, resolve } from "../src/queue.mjs";
import { checkResponse, diagnostic } from "../src/errors.mjs";
import { PAUSE_MS, pollFailure } from "../src/listener.mjs";

const fresh = () => ({ jobs: [], seen: [], cursor: "prior", health: { failures: 0 } });
const message = (id, from = "me") => ({
  message_id: id, from_user_id: from, message_type: 1,
  item_list: [{ type: 1, text_item: { text: "hi" } }], context_token: "ctx-" + id,
});

function enqueue() {
  const data = fresh();
  ingest(data, { msgs: [message(1)] }, "me", "queue", 0);
  return data;
}

test("only owner DMs reach dedup, context, stats and jobs", () => {
  const data = fresh();
  const msgs = [message(1, "other"), { ...message(2), group_id: "g" },
    { ...message(3), message_type: 2 }, message(1), message(1), message(4, "other")];
  ingest(data, { msgs }, "me", "queue");
  assert.deepEqual(data.seen, ["1"]);
  assert.equal(data.jobs.length, 1);
  assert.equal(data.context, "ctx-1");
  assert.equal(data.today.received, 1);
  assert.doesNotMatch(JSON.stringify(data), /other|ctx-4/);
});

test("echo and replay never enter queue and empty cursor cannot clear progress", () => {
  const data = fresh();
  const result = ingest(data, { msgs: [message(1)], get_updates_buf: "" }, "me", "echo");
  assert.equal(result.length, 1);
  assert.equal(data.cursor, "prior");
  ingest(data, { msgs: [message(1)], get_updates_buf: "next" }, "me", "queue");
  assert.equal(data.cursor, "next");
  assert.equal(data.jobs.length, 0);
});

test("inbound delay is optional and ignores invalid, future or second-based timestamps", () => {
  const data = fresh();
  const now = 1800000000000;
  const times = [now - 250, String(now - 75), now + 1, now / 1000, null, { toString: 1 }, undefined];
  const msgs = times.map((create_time_ms, i) => ({ ...message(i + 1), create_time_ms }));
  const jobs = ingest(data, { msgs }, "me", "queue", now);
  assert.deepEqual(jobs.map(j => j.inboundMs), [250, 75, undefined, undefined, undefined, undefined, undefined]);
  assert.ok(!("inboundMs" in publicJob(jobs[0])));
});

test("missing message_id uses a stable key and pending IDs outlive the dedup window", () => {
  const data = fresh();
  const msgs = [{ ...message(undefined), seq: 100 }, { ...message(undefined), seq: 101 }];
  ingest(data, { msgs }, "me", "queue");
  ingest(data, { msgs: Array.from({ length: 4100 }, (_, n) => message(n + 1)) }, "me", "echo");
  ingest(data, { msgs }, "me", "queue");
  assert.equal(data.seen.length, 4096);
  assert.equal(data.jobs.length, 2);
  assert.notEqual(data.jobs[0].messageId, data.jobs[1].messageId);
});

test("only the current claim can renew, acknowledge or release the task", () => {
  const data = enqueue();
  const job = claimNext(data, 1);
  assert.equal(claimNext(data, 2), null);
  assert.throws(() => owned(data, "1", "wrong", "ack", 3));
  owned(data, "1", job.claim, "renew", 30);
  assert.equal(data.jobs[0].until, LEASE_MS + 30);
  assert.ok(!("claim" in publicJob(data.jobs[0])));
  assert.ok(!("contextToken" in job));
  owned(data, "1", job.claim, "ack", LEASE_MS + 2);
  assert.equal(data.jobs.length, 0);
  assert.throws(() => owned(data, "1", job.claim, "ack"));
});

test("expired or released claims retry without new input and eventually require review", () => {
  const data = enqueue();
  const first = claimNext(data, 0);
  assert.equal(claimNext(data, LEASE_MS), null);
  assert.equal(claimNext(data, LEASE_MS + 9999), null);
  const second = claimNext(data, LEASE_MS + 10_000);
  assert.notEqual(second.claim, first.claim);
  assert.throws(() => owned(data, "1", first.claim, "ack", LEASE_MS + 10_001));
  owned(data, "1", second.claim, "release", LEASE_MS + 10_002);
  const third = claimNext(data, LEASE_MS + 30_002);
  owned(data, "1", third.claim, "release", LEASE_MS + 30_003);
  assert.equal(data.jobs[0].state, "failed");
  assert.equal(claimNext(data, LEASE_MS * 10), null);
  resolve(data, "1", "retry");
  assert.equal(claimNext(data).attempts, 1);
});

test("a crashed sender requires human reconciliation, a live sender keeps its task", () => {
  const data = enqueue();
  const [job] = data.jobs;
  Object.assign(job, { state: "sending", pid: process.pid });
  recover(data);
  assert.equal(job.state, "sending");
  assert.throws(() => resolve(data, "1", "retry"));
  job.pid = 0;
  assert.equal(claimNext(data), null);
  assert.equal(job.state, "unknown");
  resolve(data, "1", "sent");
  assert.equal(data.jobs.length, 0);
});

test("either -14 freezes the cursor and pauses for one hour, even without ret", () => {
  for (const result of [{ ret: -14 }, { errcode: -14 }, { ret: 0, errcode: -14 }, { ret: 1, errcode: -14 }]) {
    const data = fresh();
    assert.throws(() => ingest(data, { ...result, get_updates_buf: "bad" }, "me", "queue"), error => {
      assert.equal(pollFailure(data, error, 1000), PAUSE_MS);
      assert.equal(data.health.retryAt, 3601000);
      return true;
    });
    assert.equal(data.cursor, "prior");
  }
});

test("transient polling errors back off and recover on success without logging server messages", () => {
  const data = fresh();
  assert.throws(() => checkResponse("poll", { errcode: 3, errmsg: "secret" }), err => {
    assert.doesNotMatch(diagnostic(err), /secret/);
    assert.deepEqual([1, 2, 3].map(() => pollFailure(data, err)), [2000, 2000, 30000]);
    return true;
  });
  ingest(data, { ret: 0, msgs: [] }, "me", "queue");
  assert.equal(data.health.failures, 0);
  assert.ok(!data.health.retryAt);
  assert.equal(daily(data, Date.now() + 2 * 86400000).received, 0);
});
