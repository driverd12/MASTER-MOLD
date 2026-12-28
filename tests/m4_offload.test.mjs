import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Storage } from "../dist/storage.js";
import * as tasks from "../dist/tools/task.js";
import { createM4 } from "../scripts/m4_offload.mjs";

const MODEL = "mlx-community/Qwen3.6-35B-A3B-4bit";
const REVISION = "38740b847e4cb78f352aba30aa41c76e08e6eb46";
const request = () => ({ version: 1, op: "submit", id: randomUUID(), kind: "review",
  text: "Export of 15 files verified. Review the pending handoff." });
const read = ({ id }, op = "status") => ({ version: 1, op, id });
const json = body => new Response(JSON.stringify(body));
const response = () => json({ model: "default_model", choices: [{ finish_reason: "stop",
  message: { role: "assistant", content: "Check the handoff." } }] });

function fixture(t) {
  const home = mkdtempSync(path.join(tmpdir(), "m4-offload-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const database = path.join(home, "hub.sqlite");
  const storage = new Storage(database);
  storage.init();
  const rankDir = path.join(home, ".local/state/m4-assist");
  mkdirSync(rankDir, { recursive: true });
  const rank = { pid: 1234, session: "a".repeat(24), model: MODEL, revision: REVISION, rank: 0, size: 2 };
  const write = (overrides = {}) => writeFileSync(path.join(rankDir, "cluster-rank.json"),
    JSON.stringify({ ...rank, ...overrides }), { mode: 0o600 });
  write();
  const inventory = () => json({ data: [{ id: "other" }, { id: path.join(home, ".local/share/m4-assist/models",
    "models--" + MODEL.replace("/", "--"), "snapshots", REVISION) }] });
  const events = [];
  const call = async (name, args) => {
    events.push(name);
    const fn = { "task.create": "taskCreate", "task.claim": "taskClaim",
      "task.complete": "taskComplete", "task.fail": "taskFail" }[name];
    assert.ok(fn, "unexpected call " + name);
    return tasks[fn](storage, tasks[fn + "Schema"].parse(args));
  };
  const restart = () => createM4({ database, home, checkOwner: pid => pid === 1234 });
  return { ...restart(), restart, home, call, storage, events, inventory, write, rank };
}

test("M4-only advisory survives disconnect with no unrelated claims, additional goal or bootstrap", async t => {
  const { storage, call, events, receive, home, restart, inventory, rank } = fixture(t);
  storage.createTask({ task_id: "other", objective: "Other queue", project_dir: home, priority: 100 });
  const job = request();
  assert.equal((await receive(call, read(job))).status, "not_found");
  const ticket = await receive(call, job);
  assert.equal(ticket.status, "pending");
  assert.equal(ticket.replayed, false);
  assert.equal((await receive(call, job)).replayed, true);
  await assert.rejects(receive(call, { ...job, text: "Wrong request" }), /receipt_conflict/);
  const model = async (url, init) => {
    assert.equal(init.redirect, "error");
    if (url === "http://127.0.0.1:18764/v1/models") return inventory();
    assert.equal(url, "http://127.0.0.1:18764/v1/chat/completions");
    assert.equal((await receive(call, read(job))).status, "running");
    const body = JSON.parse(init.body);
    assert.equal(body.messages[1].content, job.text);
    assert.equal(body.model, "default_model");
    assert.equal(body.tools, undefined);
    return response();
  };
  assert.equal(await restart().workOne(call, model), "completed");
  assert.equal(await restart().workOne(call, model), "idle");
  assert.equal((await receive(call, read(job))).advisory, undefined);
  const result = await restart().receive(call, read(job, "collect"));
  assert.equal(result.status, "completed");
  assert.equal(result.advisory, "Check the handoff.");
  assert.deepEqual(result.rank, { pid: rank.pid, session: rank.session });
  assert.equal(result.input_sha256, ticket.input_sha256);
  assert.equal(result.model, MODEL);
  assert.equal(result.revision, REVISION);
  assert.equal(result.text, undefined);
  assert.equal(storage.getTaskById("other").status, "pending");
  assert.deepEqual(events, ["task.create", "task.claim", "task.complete"]);
});

test("rank, snapshot and listener checks prevent wrong route, stale result and retries", async t => {
  const { workOne, receive, call, events, inventory, write } = fixture(t);
  const job = request();
  await receive(call, job);
  await assert.rejects(workOne(call, async () => json({ data: [{ id: MODEL }] })), /wrong_model/);
  for (const changed of [{ pid: 1235 }, { size: 1 }, { rank: 1 }, { revision: "other" }, { session: "bad" }]) {
    write(changed);
    await assert.rejects(workOne(call, inventory), /invalid_rank/);
  }
  write();
  assert.deepEqual(events, ["task.create"]);
  const model = async url => {
    if (url.endsWith("/models")) return inventory();
    write({ session: "b".repeat(24) });
    return response();
  };
  assert.equal(await workOne(call, model), "failed");
  assert.equal(await workOne(call, model), "idle");
  assert.equal((await receive(call, read(job, "collect"))).advisory, undefined);
  assert.deepEqual(events, ["task.create", "task.claim", "task.fail"]);
});

test("only the M4 worker launch agent and fixed SSH protocol are exposed", async t => {
  const { launchAgent, send, call, receive, events } = fixture(t);
  assert.throws(() => launchAgent("mcp"));
  const plist = launchAgent("worker");
  assert.equal(plist.Label, "com.master-mold.m4.worker");
  assert.equal(plist.KeepAlive, true);
  assert.ok(plist.ProgramArguments[1].endsWith("/scripts/m4_offload.mjs"));
  const job = request();
  await assert.rejects(receive(call, { ...job, kind: "exec" }));
  await assert.rejects(receive(call, { ...job, text: "api_key=example" }));
  assert.deepEqual(events, []);
  const ticket = await receive(call, job);
  assert.deepEqual(send(job, (bin, args, opts) => {
    assert.equal(bin, "/usr/bin/ssh");
    assert.deepEqual(args.slice(-2), ["fleet-m4-mold", "m4-offload-v1"]);
    assert.ok(!args.includes(job.text));
    assert.deepEqual(JSON.parse(opts.input), job);
    return { status: 0, stdout: JSON.stringify({ ...ticket, hidden: "discard" }) };
  }), ticket);
});

test("lost acknowledgements reconcile against the same task without repeating inference", async t => {
  const { call, events, inventory, receive, workOne } = fixture(t);
  const job = request();
  const disconnect = async (name, args) => {
    const saved = await call(name, args);
    if (["task.create", "task.complete"].includes(name)) throw new Error("connection_lost");
    return saved;
  };
  await assert.rejects(receive(disconnect, job), /connection_lost/);
  const replay = await receive(call, job);
  assert.equal(replay.replayed, true);
  assert.equal(replay.status, "pending");
  let calls = 0;
  const model = async url => {
    if (url.endsWith("/models")) return inventory();
    calls++;
    return response();
  };
  await assert.rejects(workOne(disconnect, model), /connection_lost/);
  assert.equal(await workOne(call, model), "idle");
  const result = await receive(call, read(job, "collect"));
  assert.equal(result.status, "completed");
  assert.equal(result.input_sha256, replay.input_sha256);
  assert.equal(calls, 1);
  assert.deepEqual(events, ["task.create", "task.claim", "task.complete"]);
});

test("a different worker cannot claim a job or return forged provenance to another client", async t => {
  const { call, storage, inventory, receive, workOne, send } = fixture(t);
  const job = request();
  await receive(call, job);
  const claim = await tasks.taskClaim(storage, tasks.taskClaimSchema.parse({
    task_id: "m4-offload-v1-" + job.id, worker_id: "another-client", lease_seconds: 120,
    mutation: { idempotency_key: randomUUID(), side_effect_fingerprint: "b".repeat(64) },
  }));
  assert.equal(claim.claimed, false);
  assert.match(claim.reason, /agent_id_not_allowed/);
  assert.equal(await workOne(call, async url => url.endsWith("/models") ? inventory() : response()), "completed");
  const collect = read(job, "collect");
  const result = await receive(call, collect);
  function transport(reply) {
    return () => ({ status: 0, stdout: JSON.stringify(reply) });
  }
  assert.deepEqual(send(collect, transport({ ...result, extra: "ignored" })), result);
  for (const invalid of [{ revision: "other" }, { rank: { ...result.rank, extra: "ignored" } },
    { rank: { ...result.rank, session: "bad" } }, { id: randomUUID() }]) {
    assert.throws(() => send(collect, transport({ ...result, ...invalid })), /m4_unavailable/);
  }
});
