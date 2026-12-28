import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { deliver, recover } from "../scripts/m4_journal.mjs";
import { exchange } from "../scripts/m4_login.mjs";
const sha = value => createHash("sha256").update(value).digest("hex");

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), "m4-receipts-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, ".local/state/fleet-mold");
  const thread = randomUUID();
  const options = { thread, directory };
  const file = join(directory, "receipts.sqlite3");
  const job = { version: 1, op: "submit", id: randomUUID(), kind: "handoff", text: "DO_NOT_STORE_input" };
  const input_sha256 = sha(JSON.stringify(["m4-offload-v1", job.kind, job.text]));
  const pending = { version: 1, id: job.id, kind: job.kind, status: "pending", input_sha256, replayed: false };
  const completed = { ...pending, status: "completed", rank: { pid: 3311, session: "a".repeat(24) },
    revision: "38740b847e4cb78f352aba30aa41c76e08e6eb46", model: "mlx-community/Qwen3.6-35B-A3B-4bit",
    advisory: "DO_NOT_STORE_answer" };
  const received = [];
  const transport = (request, timeout) => exchange(request, (_, args, opts) => {
    received.push({ request, timeout: opts.timeout, input: opts.input });
    assert.equal(args.at(-2), "m4-cluster");
    return { status: 0, stdout: JSON.stringify(request.op === "collect" ? completed : pending) };
  }, timeout);
  const read = (args = [], remote = transport) => recover(["--thread", thread, ...args], remote, options).receipts;
  return { options, file, job, pending, completed, transport, received, read, home };
}

test("frame is committed before send, survives dropped reply, cached evidence never implies fresh verification", t => {
  const { options, file, job, pending, completed, received, read } = setup(t);
  assert.deepEqual(read(["--cached"]), []);
  assert.equal(existsSync(file), false);
  let calls = 0;
  assert.throws(() => deliver(job, request => {
    calls++;
    assert.deepEqual(request, job);
    const [entry] = read(["--cached"]);
    assert.equal(entry.status, "unknown");
    assert.equal(entry.input_sha256, pending.input_sha256);
    assert.equal(entry.observed_at, null);
    throw new Error("lost reply");
  }, options), /receipt_unknown/);
  assert.equal(calls, 1);
  assert.equal(statSync(options.directory).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const [fresh] = read();
  assert.equal(fresh.status, "completed");
  assert.ok(fresh.verified && fresh.newly_confirmed);
  assert.equal(fresh.output_sha256, sha(completed.advisory));
  assert.deepEqual(fresh.rank, completed.rank);
  assert.deepEqual(read(), []);
  const [cached] = read(["--cached"]);
  assert.equal(cached.observed_at, fresh.observed_at);
  assert.equal(cached.confirmed_at, fresh.confirmed_at);
  assert.equal(cached.verified, false);
  assert.equal(cached.newly_confirmed, false);
  assert.deepEqual(received, [{ request: { version: 1, op: "collect", id: job.id }, timeout: 5000, input: "" }]);
  const [again] = read(["--id", job.id]);
  assert.ok(again.verified && !again.newly_confirmed);
  assert.ok(!JSON.stringify([fresh, cached, again]).includes("DO_NOT_STORE"));
  for (const name of readdirSync(options.directory)) {
    assert.ok(!readFileSync(join(options.directory, name)).includes("DO_NOT_STORE"));
  }
});

test("thread scope resists crossing, stale and private-store violations before any transport", t => {
  const { options, file, job, transport, received, read } = setup(t);
  assert.equal(deliver(job, transport, options).status, "pending");
  const peer = { ...options, thread: randomUUID() };
  for (const op of ["submit", "status", "collect"]) {
    const request = op === "submit" ? job : { op, version: 1, id: job.id };
    assert.throws(() => deliver(request, transport, peer));
  }
  assert.deepEqual(recover(["--id", job.id], transport, peer).receipts, []);
  assert.throws(() => recover(["--thread", options.thread], transport, peer));
  assert.throws(() => deliver({ ...job, text: "Different" }, transport, options));
  assert.throws(() => deliver(job, transport, { ...options, thread: "../../escape" }));
  const db = new Database(file);
  db.prepare("UPDATE receipts SET submitted_at=?").run(new Date(Date.now() - 90_000_000).toISOString());
  db.close();
  assert.equal(read()[0].status, "stale");
  assert.throws(() => deliver(job, transport, options), /receipt_stale/);
  chmodSync(file, 0o644);
  assert.throws(() => read(["--cached"]));
  chmodSync(file, 0o600);
  chmodSync(options.directory, 0o755);
  assert.throws(() => read());
  assert.equal(received.length, 1);
});

test("cached command via CLI is offline, checks exact UUID and enrollment, and works outside Codex", t => {
  const { options, job, home, transport, received } = setup(t);
  const run = (...args) => spawnSync(process.execPath, ["scripts/m4_login.mjs", "recover", ...args],
    { env: { HOME: home, PATH: "" }, encoding: "utf8", timeout: 2000 });
  const empty = run("--thread", options.thread, "--cached");
  assert.equal(empty.status, 0);
  assert.deepEqual(JSON.parse(empty.stdout), { version: 1, thread: options.thread, cached: true, receipts: [] });
  assert.equal(deliver(job, transport, { ...options, thread: "" }).status, "pending");
  assert.equal(existsSync(options.directory), false);
  deliver(job, transport, options);
  const got = run("--cached", "--id", job.id, "--thread", options.thread);
  assert.equal(got.status, 0);
  assert.equal(JSON.parse(got.stdout).receipts[0].id, job.id);
  assert.equal(received.length, 2);
  for (const bad of [[], ["--thread", "../"], ["--thread", options.thread, "--limit", "5"],
    ["--thread", options.thread, "--id", "bad"], ["--thread", options.thread, "--exec"]]) {
    assert.equal(run("--cached", ...bad).status, 1);
  }
});

test("result identity mismatch or ambiguous reads cannot be promoted to completion or retried automatically", t => {
  for (const override of [{ input_sha256: "f".repeat(64) }, { id: randomUUID() }, { kind: "summarize" },
    { rank: { pid: 12, session: "bad" } }, { revision: "other" }, { model: "default_model" }]) {
    const { options, job, completed, transport, received, read } = setup(t);
    deliver(job, transport, options);
    const [bad] = read([], () => ({ ...completed, ...override }));
    assert.equal(bad.status, "conflict");
    assert.equal(bad.verified, false);
    assert.deepEqual(read(), []);
    assert.equal(read(["--id", job.id])[0].status, "conflict");
    assert.equal(received.length, 1);
  }
  const { options, job, transport, received, read } = setup(t);
  deliver(job, transport, options);
  const [unknown] = read([], () => { throw new Error("lost"); });
  assert.equal(unknown.status, "unknown");
  assert.deepEqual(read(), []);
  assert.equal(received.length, 1);
  assert.equal(read(["--id", job.id])[0].verified, true);
});

test("replayed submit reads only, conflicting terminal results are sticky, unproved status requires collect", t => {
  const { options, job, transport, received, read, completed } = setup(t);
  deliver(job, transport, options);
  assert.equal(deliver(job, transport, options).replayed, true);
  assert.deepEqual(received.map(item => item.request.op), ["submit", "status"]);
  const status = { op: "status", id: job.id, version: 1 };
  const plain = deliver(status, () => ({ ...completed, advisory: undefined }), options);
  assert.equal(plain.verified, false);
  assert.equal(read(["--cached"])[0].status, "unknown");
  assert.ok(read()[0].verified);
  const [conflict] = read(["--id", job.id], () => ({ ...completed, advisory: "a different answer" }));
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.verified, false);
  assert.equal(read(["--cached"])[0].status, "conflict");
  assert.ok(!JSON.stringify(conflict).includes("different answer"));
});

test("symlinked database is rejected and bounded reads never send text", t => {
  const { home, options, file, job, received, read, transport } = setup(t);
  for (let index = 0; index < 5; index++) {
    const request = { ...job, id: randomUUID() };
    assert.throws(() => deliver(request, () => { throw new Error("unknown"); }, options));
  }
  assert.equal(read(["--cached"]).length, 4);
  assert.equal(read(["--limit", "2"]).length, 2);
  assert.equal(received.length, 2);
  for (const { request, input, timeout } of received) {
    assert.equal(request.op, "collect");
    assert.equal(input, "");
    assert.ok(timeout > 0 && timeout <= 5000);
  }
  rmSync(file);
  symlinkSync(join(home, "outside"), file);
  assert.throws(() => deliver(job, transport, options));
  assert.ok(!existsSync(join(home, "outside")));
});

test("a later observation wins over a concurrent stale reply and expired confirmations stay historical", t => {
  const { options, file, job, pending, transport, read } = setup(t);
  deliver(job, transport, options);
  const [slow] = read([], () => {
    assert.ok(read(["--id", job.id])[0].newly_confirmed);
    return pending;
  });
  assert.equal(slow.status, "unknown");
  assert.equal(slow.verified, false);
  const [historical] = read(["--cached"]);
  assert.equal(historical.status, "completed");
  assert.equal(historical.verified, false);
  const db = new Database(file);
  db.prepare("UPDATE receipts SET submitted_at=?").run(new Date(Date.now() - 90_000_000).toISOString());
  db.close();
  const [expired] = read(["--id", job.id]);
  assert.equal(expired.status, "stale");
  assert.equal(expired.verified, false);
  assert.equal(expired.confirmed_at, historical.confirmed_at);
});

test("failed or expired tasks cannot be upgraded to completed by a later contradictory reply", t => {
  for (const status of ["failed", "lease_expired", "cancelled"]) {
    const { options, job, pending, transport, read } = setup(t);
    deliver(job, transport, options);
    const [terminal] = read([], () => ({ ...pending, status }));
    assert.equal(terminal.status, status);
    assert.equal(terminal.verified, false);
    const [conflict] = read(["--id", job.id]);
    assert.equal(conflict.status, "conflict");
    assert.equal(conflict.verified, false);
    assert.equal(conflict.confirmed_at, null);
  }
});

// A check can legitimately return pending many times while MLX is warming.
function pendingQueue(t, count) {
  const fixture = setup(t);
  const { job, pending, options } = fixture;
  const jobs = [];
  const reply = ({ id }) => ({ ...pending, id });
  function add() {
    const request = { ...job, id: randomUUID() };
    deliver(request, reply, options);
    jobs.push(request.id);
  }
  for (let n = 0; n < count; n++) add();
  return { ...fixture, jobs, add, reply };
}

test("a bounded pass rotates pending jobs even with tied timestamps and fresh arrivals", t => {
  const { read, reply, jobs, add, file } = pendingQueue(t, 9);
  const original = [...jobs];
  const db = new Database(file);
  const stamp = new Date(Date.now() - 10_000).toISOString();
  db.prepare("UPDATE receipts SET submitted_at=?,observed_at=?").run(stamp, stamp);
  db.close();
  const first = read([], reply).map(item => item.id);
  assert.deepEqual(first, original.slice(0, 4));
  add();
  const second = read([], reply).map(item => item.id);
  assert.deepEqual(second, original.slice(4, 8));
  const third = read(["--limit", "1"], reply);
  assert.equal(third[0].id, original.at(-1));
  assert.deepEqual(read(["--cached"]).map(item => item.id), jobs.slice(-4).reverse());
});

test("the aggregate budget defers a whole read and keeps its place for the next pass", t => {
  const { read, reply, jobs } = pendingQueue(t, 5);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const calls = [];
  const slow = (request, timeout) => {
    calls.push([request.id, timeout]);
    elapsed += 4900;
    return reply(request);
  };
  const first = read([], slow);
  assert.deepEqual(first.map(item => item.id), jobs.slice(0, 2));
  assert.deepEqual(calls, jobs.slice(0, 2).map(id => [id, 5000]));
  const next = read([], slow);
  assert.deepEqual(next.map(item => item.id), jobs.slice(2, 4));
  assert.ok(elapsed < 2 * 11_000);
});

test("old records do not occupy the automatic recovery window forever", t => {
  const { read, jobs, reply, file } = pendingQueue(t, 5);
  const db = new Database(file);
  const old = new Date(Date.now() - 90_000_000).toISOString();
  db.prepare("UPDATE receipts SET submitted_at=?,observed_at=? WHERE id != ?").run(old, old, jobs[4]);
  db.close();
  const calls = [];
  const lookup = request => { calls.push(request.id); return reply(request); };
  for (let n = 0; n < 2; n++) read([], lookup);
  assert.deepEqual(calls, [jobs[4]]);
  assert.equal(read(["--cached", "--id", jobs[0]])[0].status, "stale");
});

test("an early missing result cannot erase an in-flight submission that is later acknowledged", t => {
  const { read, job, options, pending, received } = setup(t);
  const ack = deliver(job, request => {
    assert.equal(request.op, "submit");
    const [early] = read([], ({ id }) => ({ version: 1, id, status: "not_found" }));
    assert.equal(early.status, "not_found");
    return pending;
  }, options);
  assert.equal(ack.status, "pending");
  const [result] = read();
  assert.ok(result.verified);
  assert.deepEqual(received.map(call => call.request.op), ["collect"]);
});

test("dropped reads cannot change the expected kind, input hash, thread or terminal outcome", t => {
  const { options, job, read, transport, pending, completed, received } = setup(t);
  deliver(job, transport, options);
  const [failed] = read([], () => ({ ...pending, status: "failed" }));
  assert.equal(failed.status, "failed");
  const [lost] = read(["--id", job.id], () => { throw new Error("disconnected"); });
  assert.equal(lost.status, "unknown");
  for (const changes of [{ kind: "review" }, { text: "different input" }]) {
    assert.throws(() => deliver({ ...job, ...changes }, transport, options));
  }
  assert.throws(() => deliver(job, transport, { ...options, thread: randomUUID() }));
  assert.deepEqual(read(), []);
  const [late] = read(["--id", job.id], () => completed);
  assert.equal(late.status, "conflict");
  assert.equal(late.verified, false);
  assert.equal(late.input_sha256, pending.input_sha256);
  assert.equal(late.kind, job.kind);
  assert.equal(received.length, 1);
});

test("a delayed submit acknowledgement cannot replace a concurrent verified result or conflict", t => {
  for (const conflict of [false, true]) {
    const { read, job, options, pending, completed } = setup(t);
    const before = conflict ? "conflict" : "completed";
    assert.throws(() => deliver(job, () => {
      const [arrived] = read([], () => conflict ? { ...completed, kind: "review" } : completed);
      assert.equal(arrived.status, before);
      return pending;
    }, options), /receipt_unknown/);
    assert.deepEqual(read(), []);
    const [evidence] = read(["--cached"]);
    assert.equal(evidence.status, before);
    assert.equal(evidence.output_sha256, conflict ? undefined : sha(completed.advisory));
  }
});

test("a read cannot attach evidence to a replaced identity even at the original generation", t => {
  const { options, file, job, transport, read, completed } = setup(t);
  deliver(job, transport, options);
  const [attempt] = read([], () => {
    const db = new Database(file);
    db.prepare("UPDATE receipts SET input_sha256=? WHERE id=?").run("e".repeat(64), job.id);
    db.close();
    return completed;
  });
  assert.equal(attempt.status, "unknown");
  assert.equal(attempt.verified, false);
  const [replacement] = read(["--cached"]);
  assert.equal(replacement.status, "pending");
  assert.equal(replacement.confirmed_at, null);
});
