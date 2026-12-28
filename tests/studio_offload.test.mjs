import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Storage } from "../dist/storage.js";
import { autonomyIdeIngress, autonomyIdeIngressSchema } from "../dist/tools/autonomy_ide_ingress.js";
import { autonomyCommand, autonomyCommandSchema } from "../dist/tools/autonomy_command.js";
import { goalCreate, goalCreateSchema, goalUpdate, goalUpdateSchema } from "../dist/tools/goal.js";
import * as tasks from "../dist/tools/task.js";
import { receive, send, validate, workOne } from "../scripts/studio_offload.mjs";

const MODEL = "mlx-community/Qwen3.6-35B-A3B-4bit";
const REVISION = "38740b847e4cb78f352aba30aa41c76e08e6eb46";
const request = (kind = "handoff") => ({ version: 1, op: "submit", id: randomUUID(),
  kind, text: "Fixture export verified. Pending local receipt." });
const read = ({ id }, op = "status") => ({ id, version: 1, op });
const response = (body) => new Response(JSON.stringify(body), { status: 200 });
const inventory = () => response({ data: [{ id: MODEL, revision: REVISION }] });

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-offload-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const dbPath = path.join(dir, "hub.sqlite");
  const storage = new Storage(dbPath);
  storage.init();
  const events = [];
  const call = async (name, args) => {
    events.push(name);
    if (name === "autonomy.ide_ingress") {
      return autonomyIdeIngress(storage, async (nested, input) => {
        if (nested === "event.publish") return { ok: true };
        assert.equal(nested, "autonomy.command");
        assert.equal(input.autonomy_mode, "stage");
        assert.equal(input.permission_profile, "read_only");
        assert.equal(input.compile_objective, false);
        assert.equal(input.ensure_bootstrap, false);
        assert.equal(input.autostart_ring_leader, false);
        assert.equal(input.start_goal_autorun_daemon, false);
        assert.equal(input.trichat_bridge_dry_run, true);
        assert.ok(!JSON.stringify(input).includes("Fixture export"));
        return autonomyCommand(storage, call, autonomyCommandSchema.parse(input));
      }, autonomyIdeIngressSchema.parse(args));
    }
    if (name === "goal.create") return goalCreate(storage, goalCreateSchema.parse(args));
    if (name === "goal.update") return goalUpdate(storage, goalUpdateSchema.parse(args));
    const fn = { "task.list": "taskList", "task.create": "taskCreate", "task.claim": "taskClaim",
      "task.complete": "taskComplete", "task.fail": "taskFail" }[name];
    assert.ok(fn, "Unexpected call " + name);
    return tasks[fn](storage, tasks[fn + "Schema"].parse(args));
  };
  return { storage, events, call, dir, dbPath };
}

test("submit, disconnect, exact claim, durable collect and same receipt replay", async (t) => {
  const { storage, call, events, dir, dbPath } = fixture(t);
  storage.createTask({ task_id: "other", objective: "Other queue", project_dir: dir, priority: 100 });
  const job = request();
  assert.equal((await receive(call, read(job))).status, "not_found");
  const ticket = await receive(call, job);
  assert.equal(ticket.status, "pending");
  assert.equal(ticket.replayed, false);
  assert.equal((await receive(call, job)).replayed, true);
  await assert.rejects(receive(call, { ...job, text: "Different" }), /receipt_conflict/);
  await assert.rejects(receive(call, { ...job, kind: "review" }), /receipt_conflict/);
  const scoped = storage.listTasks({ source: "studio-offload-v1", limit: 1 });
  assert.equal(scoped[0].task_id, "studio-offload-v1-" + job.id);
  assert.deepEqual(storage.listTasks({ task_id: "other", source: "studio-offload-v1", limit: 1 }), []);
  let calls = 0;
  const model = async (url, init) => {
    assert.equal(init.redirect, "error");
    if (url === "http://127.0.0.1:18770/v1/models") return inventory();
    assert.equal(url, "http://127.0.0.1:18770/v1/chat/completions");
    assert.equal((await receive(call, read(job))).status, "running");
    const body = JSON.parse(init.body);
    assert.equal(body.messages[1].content, job.text);
    assert.equal(body.model, MODEL);
    assert.equal(body.max_tokens, 192);
    assert.equal(body.tools, undefined);
    calls++;
    return response({ model: MODEL, choices: [{ finish_reason: "stop",
      message: { role: "assistant", content: "Export verified. Check receipt." } }] });
  };
  assert.equal(await workOne(call, model), "completed");
  assert.equal(await workOne(call, model), "idle");
  assert.equal((await receive(call, job)).status, "completed");
  assert.equal((await receive(call, read(job))).advisory, undefined);
  const reopened = new Storage(dbPath);
  reopened.init();
  const collected = await receive((name, args) => {
    assert.equal(name, "task.list");
    return tasks.taskList(reopened, args);
  }, read(job, "collect"));
  assert.equal(collected.advisory, "Export verified. Check receipt.");
  assert.equal(collected.revision, REVISION);
  assert.equal(collected.input_sha256, ticket.input_sha256);
  assert.equal(collected.text, undefined);
  assert.equal(calls, 1);
  assert.equal(events.filter(name => name === "autonomy.ide_ingress").length, 1);
  assert.equal(storage.getTaskById("other").status, "pending");
  assert.equal(storage.getGoalById(scoped[0].task_id).status, "completed");
});

test("cold or wrong model leaves work queued, rejected tool output fails without retry", async (t) => {
  const { call, events } = fixture(t);
  const job = request("review");
  await receive(call, job);
  await assert.rejects(workOne(call, async () => { throw new Error("offline"); }), /offline/);
  await assert.rejects(workOne(call, async () => response({ data: [{ id: MODEL, revision: "other" }] })),
    /wrong_model/);
  assert.ok(!events.includes("task.claim"));
  assert.equal((await receive(call, read(job))).status, "pending");
  const fake = async (url) => url.endsWith("/models") ? inventory() :
    response({ model: MODEL, choices: [{ message: { role: "assistant", tool_calls: [{}], content: "unsafe" } }] });
  assert.equal(await workOne(call, fake), "failed");
  assert.equal(await workOne(call, fake), "idle");
  const result = await receive(call, read(job, "collect"));
  assert.equal(result.status, "failed");
  assert.equal(result.advisory, undefined);
});

test("lost submit acknowledgement and lost completion acknowledgement reconcile read-only", async (t) => {
  const { call, events } = fixture(t);
  const job = request("summarize");
  const lost = async (name, args) => {
    const value = await call(name, args);
    if (["task.create", "task.complete"].includes(name)) throw new Error("disconnected");
    return value;
  };
  await assert.rejects(receive(lost, job), /disconnected/);
  assert.equal((await receive(call, read(job))).status, "pending");
  const model = async (url) => url.endsWith("/models") ? inventory() : response({ model: MODEL,
    choices: [{ message: { role: "assistant", content: "Checked." }, finish_reason: "stop" }] });
  await assert.rejects(workOne(lost, model), /disconnected/);
  assert.equal((await receive(call, read(job, "collect"))).advisory, "Checked.");
  assert.equal(await workOne(call, model), "idle");
  assert.ok(!events.includes("task.fail"));
  assert.equal(events.filter(name => name === "task.claim").length, 1);
});

test("SSH sends only a strict schema over stdin, no arbitrary command or fallback", () => {
  const job = request();
  const offline = (binary, args, opts) => {
    assert.equal(binary, "/usr/bin/ssh");
    assert.deepEqual(args.slice(-2), ["fleet-studio-mold", "studio-offload-v1"]);
    assert.ok(args.includes("-oStrictHostKeyChecking=yes"));
    assert.ok(args.includes("-oClearAllForwardings=yes"));
    assert.ok(args.includes("-oControlPath=none"));
    assert.ok(!args.join(" ").includes(job.text));
    assert.ok(opts.timeout <= 30000);
    assert.equal(JSON.parse(opts.input).id, job.id);
    return { status: 255, stdout: "" };
  };
  assert.throws(() => send(job, offline), /submission_unconfirmed/);
  assert.throws(() => send(read(job), offline), /studio_unavailable/);
  assert.throws(() => send(read(job), () => ({ status: 0, stdout: JSON.stringify(
    { version: 1, id: randomUUID(), status: "completed" }) })), /studio_unavailable/);
  for (const invalid of [{ ...job, op: "shell" }, { ...job, kind: "toString" },
    { ...job, kind: "execute" }, { ...job, path: "/" }, { ...job, text: "🌎".repeat(1025) },
    { ...job, text: "api_key=EXAMPLE" }, { ...job, id: "../bad" }, { ...job, version: 2 }]) {
    assert.throws(() => validate(invalid));
  }
});

test("reject server without exact receipt filters before mutation", async () => {
  await assert.rejects(receive(async name => {
    assert.equal(name, "task.list");
    return { count: 0, tasks: [] };
  }, request()), /unsupported_master_mold/);
});

test("goal-only intake refuses automation, execution privileges and TriChat", async t => {
  const { storage } = fixture(t);
  const options = {
    objective: "Fixture", permission_profile: "read_only", autonomy_mode: "stage", record_goal_only: true,
    ensure_bootstrap: false, bootstrap_run_immediately: false, start_goal_autorun_daemon: false,
    compile_objective: false, selected_plan: false, autostart_ring_leader: false,
  };
  const mutation = () => ({ idempotency_key: randomUUID(), side_effect_fingerprint: randomUUID() });
  assert.throws(() => autonomyIdeIngressSchema.parse({ ...options, mutation: mutation(), start_trichat_turn: true }));
  for (const extra of [{ permission_profile: "bounded_execute" }, { autonomy_mode: "execute_bounded" },
    { autostart_ring_leader: true }, { start_goal_autorun_daemon: true }, { compile_objective: true },
    { selected_plan: true }, { ensure_bootstrap: true }, { bootstrap_run_immediately: true }]) {
    const args = autonomyCommandSchema.parse({ ...options, mutation: mutation(), ...extra });
    await assert.rejects(autonomyCommand(storage, assert.fail, args), /Goal-only intake/);
  }
  assert.equal(storage.listTasks({ limit: 1 }).length, 0);
});

test("launch profiles contain no credentials and keep background automation off", async () => {
  const { launchAgent } = await import("../scripts/studio_offload.mjs");
  for (const role of ["mcp", "worker"]) {
    const profile = launchAgent(role);
    assert.equal(profile.KeepAlive, true);
    assert.ok(!JSON.stringify(profile).includes("TOKEN"));
    assert.equal(profile.EnvironmentVariables.MCP_HTTP_HOST, "127.0.0.1");
    assert.equal(profile.EnvironmentVariables.MCP_HTTP_ALLOW_LAN, "0");
    assert.equal(profile.EnvironmentVariables.MCP_BACKGROUND_OWNER, "0");
    assert.equal(profile.EnvironmentVariables.TRICHAT_RING_LEADER_AUTOSTART, "0");
    assert.ok(profile.EnvironmentVariables.ANAMNESIS_HUB_DB_PATH.endsWith("/data/studio.sqlite"));
  }
  assert.throws(() => launchAgent("other"));
});

test("post-generation revision mismatch discards output and client projects only the receipt", async t => {
  const { call } = fixture(t);
  const job = request("review");
  const ticket = await receive(call, job);
  const client = send(job, () => ({ status: 0, stdout: JSON.stringify({ ...ticket, text: job.text }) }));
  assert.deepEqual(client, ticket);
  let generated = false;
  const model = async url => {
    if (url.endsWith("/models")) return generated ? response({ data: [] }) : inventory();
    generated = true;
    return response({ model: MODEL, choices: [{ finish_reason: "stop",
      message: { role: "assistant", content: "Discard this output." } }] });
  };
  assert.equal(await workOne(call, model), "failed");
  assert.equal((await receive(call, read(job, "collect"))).advisory, undefined);
});
