import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Storage } from "../dist/storage.js";
import { trichatAutopilotControl, trichatAutopilotSchema } from "../dist/tools/trichat.js";
import { acquireLock } from "../dist/tools/locks.js";

let counter = 0;
const mutation = () => ({ idempotency_key: `exact-autopilot-${++counter}`, side_effect_fingerprint: `exact-autopilot-${counter}` });

async function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mm-exact-autopilot-"));
  const storage = new Storage(path.join(root, "hub.sqlite"));
  storage.init();
  const bridge = path.join(root, "fixture.cjs");
  const calls = path.join(root, "bridge-calls");
  const setBridgeResponse = (response) => fs.writeFileSync(bridge, `const fs=require('fs');let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{const p=JSON.parse(s);fs.appendFileSync(${JSON.stringify(calls)},'called\\n');process.stdout.write(JSON.stringify({kind:p.op==='ping'?'trichat.adapter.pong':'trichat.adapter.response',protocol_version:p.protocol_version,request_id:p.request_id,agent_id:p.agent_id,thread_id:p.thread_id,content:JSON.stringify(${JSON.stringify(response)})})+'\\n');});`);
  setBridgeResponse({ strategy: "Inspect fixture configuration; verify using fixture evidence.", commands: [], confidence: 0.9, mentorship_note: "Fixture only." });
  const old = process.env.TRICHAT_CODEX_CMD;
  process.env.TRICHAT_CODEX_CMD = `${process.execPath} ${bridge}`;
  const invoked = [];
  const invoke = async (name) => { invoked.push(name); return {}; };
  const thread = `exact-${counter++}`;
  const base = { action: "run_once", interval_seconds: 86400, thread_id: thread, thread_status: "archived", lead_agent_id: "codex", specialist_agent_ids: ["codex"], away_mode: "normal", max_rounds: 1, min_success_agents: 1, bridge_timeout_seconds: 5, bridge_dry_run: true, execute_enabled: false, confidence_threshold: 0.05, adr_policy: "manual" };
  const call = (extra = {}) => trichatAutopilotControl(storage, invoke, trichatAutopilotSchema.parse({ ...base, mutation: mutation(), ...extra }));
  const task = (id, extra = {}) => storage.createTask({ task_id: id, objective: `Inspect ${id} fixture`, project_dir: root, metadata: { permission_profile: "bounded_execute" }, ...extra }).task;
  try { await run({ storage, task, call, base, root, invoked, calls, setBridgeResponse, sessionId: `trichat-autopilot:${thread}` }); }
  finally { storage.db.close(); if (old === undefined) delete process.env.TRICHAT_CODEX_CMD; else process.env.TRICHAT_CODEX_CMD = old; fs.rmSync(root, { recursive: true, force: true }); }
}

test("task selector is trimmed, nonblank, and limited to run_once", () => {
  assert.equal(trichatAutopilotSchema.parse({ action: "run_once", task_id: "  exact  ", mutation: mutation() }).task_id, "exact");
  for (const task_id of ["", " \t"]) assert.throws(() => trichatAutopilotSchema.parse({ action: "run_once", task_id, mutation: mutation() }));
  for (const action of ["start", "status", "stop"]) assert.throws(() => trichatAutopilotSchema.parse({ action, task_id: "exact", mutation: mutation() }));
});

test("exact task bypasses queue rank without widening selection and leaves no persisted selector", async () => fixture(async ({ task, call, storage }) => {
  task("decoy", { priority: 100 }); task("wanted", { priority: 1 });
  const result = await call({ task_id: "wanted" });
  assert.equal(result.requested_task_id, "wanted");
  assert.equal(result.tick.source_task_id, "wanted");
  assert.equal(storage.getTaskById("wanted").attempt_count, 1);
  assert.equal(storage.getTaskById("decoy").status, "pending");
  assert.equal(storage.getTaskById("decoy").attempt_count, 0);
  assert.equal(result.status.config.task_id, undefined);
  assert.equal(storage.getTriChatAutopilotState()?.task_id, undefined);
}));

for (const kind of ["missing", "future", "routing", "permission", "owned"]) {
  test(`exact ${kind} refusal cannot fall back or enter council`, async () => fixture(async ({ task, call, storage, calls, invoked, sessionId }) => {
    task("decoy", { priority: 100 });
    if (kind !== "missing") task("wanted", kind === "future" ? { available_at: new Date(Date.now() + 60000).toISOString() } : kind === "routing" ? { metadata: { permission_profile: "bounded_execute", task_routing: { allowed_agent_ids: ["cursor"] } } } : {});
    if (kind === "permission") storage.upsertAgentSession({ session_id: sessionId, agent_id: "codex", metadata: { permission_profile: "read_only" } });
    if (kind === "owned") storage.claimTask({ worker_id: "another-owner", task_id: "wanted", lease_seconds: 300 });
    const before = storage.getTaskById("wanted");
    const result = await call({ task_id: "wanted" });
    assert.equal(result.tick.ok, false);
    assert.equal(result.tick.source_task_id, null);
    assert.equal(result.tick.verify_status, "skipped");
    assert.equal(result.tick.execution.mode, "none");
    assert.equal(storage.getTaskById("decoy").attempt_count, 0);
    assert.deepEqual(storage.getTaskById("wanted"), before);
    assert.equal(fs.existsSync(calls), false);
    assert.deepEqual(invoked, []);
    assert.equal(storage.getAgentSessionById(sessionId).metadata.adaptive_worker_profile, undefined);
  }));
}

test("refusal preserves a pre-existing owner session and lease exactly", async () => fixture(async ({ task, call, storage, sessionId }) => {
  task("owned"); task("wanted");
  storage.upsertAgentSession({ session_id: sessionId, agent_id: "codex", status: "busy", metadata: { current_task_id: "owned", sentinel: "preserve" } });
  storage.claimTask({ worker_id: sessionId, task_id: "owned", lease_seconds: 300 });
  const owner = storage.getAgentSessionById(sessionId), leased = storage.getTaskById("owned");
  for (const task_id of ["wanted", "owned"]) {
    const result = await call({ task_id });
    assert.equal(result.tick.reason, "session-already-holds-task");
    assert.deepEqual(storage.getAgentSessionById(sessionId), owner);
    assert.deepEqual(storage.getTaskById("owned"), leased);
    assert.equal(storage.getTaskById("wanted").attempt_count, 0);
  }
}));

test("distinct targets and stale exact claims in one heartbeat bucket never consume a decoy", async () => fixture(async ({ task, call, storage }) => {
  task("first"); task("second"); task("decoy", { priority: 100 });
  const request = mutation();
  const first = await call({ task_id: "first", mutation: request });
  const replay = await call({ task_id: "first", mutation: request });
  assert.equal(replay.tick.run_id, first.tick.run_id);
  assert.equal(storage.getTaskById("first").attempt_count, 1);
  await assert.rejects(call({ task_id: "second", mutation: request }), /does not match the replayed mutation/);
  const second = await call({ task_id: "second" });
  assert.equal(second.tick.source_task_id, "second");
  const stale = await call({ task_id: "first" });
  assert.equal(stale.tick.ok, false);
  assert.equal(stale.tick.source_task_id, null);
  assert.match(stale.tick.reason, /not-pending/);
  assert.equal(storage.getTaskById("decoy").attempt_count, 0);
}));

test("a new exact attempt sees newly available work while the same mutation retains its refusal", async () => fixture(async ({ task, call, storage }) => {
  task("decoy", { priority: 100 });
  const request = mutation();
  const missing = await call({ task_id: "wanted", mutation: request });
  assert.equal(missing.tick.reason, "not-found");
  task("wanted");
  const replay = await call({ task_id: "wanted", mutation: request });
  assert.equal(replay.tick.reason, "not-found");
  assert.equal(storage.getTaskById("wanted").attempt_count, 0);
  const fresh = await call({ task_id: "wanted" });
  assert.equal(fresh.tick.source_task_id, "wanted");
  assert.equal(storage.getTaskById("wanted").attempt_count, 1);
  assert.equal(storage.getTaskById("decoy").attempt_count, 0);
}));

for (const changedState of ["completed", "lease-expired"]) {
  test(`refresh of an exact claim that became ${changedState} cannot fall back`, async () => fixture(async ({ task, call, storage, calls }) => {
    task("wanted"); task("decoy", { priority: 100 });
    const claimTask = storage.claimTask.bind(storage);
    storage.claimTask = (args) => {
      const result = claimTask(args);
      if (result.claimed && args.task_id === "wanted") {
        if (changedState === "completed") storage.completeTask({ task_id: "wanted", worker_id: args.worker_id, result: { fixture: true } });
        else storage.db.prepare("UPDATE task_leases SET lease_expires_at = ? WHERE task_id = ?").run("2000-01-01T00:00:00Z", "wanted");
      }
      return result;
    };
    const refused = await call({ task_id: "wanted" });
    assert.equal(refused.tick.ok, false);
    assert.equal(refused.tick.source_task_id, null);
    assert.equal(storage.getTaskById("wanted").attempt_count, 1);
    assert.equal(storage.getTaskById("decoy").attempt_count, 0);
    assert.equal(fs.existsSync(calls), false);
  }));
}

test("existing single-flight lease refuses explicit work without claiming or calling a bridge", async () => fixture(async ({ task, call, storage, calls }) => {
  task("wanted"); task("decoy");
  await acquireLock(storage, { mutation: mutation(), lock_key: "trichat.autopilot.tick", owner_id: "other-tick", lease_seconds: 120 });
  const result = await call({ task_id: "wanted" });
  assert.equal(result.tick.ok, false);
  assert.equal(result.tick.step_status[0].name, "single_flight");
  assert.equal(storage.getTaskById("wanted").attempt_count, 0);
  assert.equal(storage.getTaskById("decoy").attempt_count, 0);
  assert.equal(fs.existsSync(calls), false);
}));

test("unfiltered queue ranking and one-shot cleanup remain compatible", async () => fixture(async ({ task, call, storage, sessionId }) => {
  task("low", { priority: 1 }); task("high", { priority: 100 });
  const result = await call();
  assert.equal(result.tick.source_task_id, "high");
  assert.equal(result.requested_task_id, undefined);
  assert.equal(storage.getTaskById("low").attempt_count, 0);
  assert.equal(storage.getAgentSessionById(sessionId).status, "closed");
}));

test("exact completion cannot satisfy missing declared artifact types", async () => fixture(async ({ task, call, storage }) => {
  storage.createGoal({ goal_id: "goal", title: "Fixture", objective: "Fixture map", autonomy_mode: "stage", acceptance_criteria: ["Typed evidence exists"] });
  storage.createPlan({ plan_id: "plan", goal_id: "goal", title: "Fixture plan", summary: "Fixture", steps: [{ step_id: "map", seq: 1, title: "Map fixture", executor_kind: "worker", expected_artifact_types: ["codebase_map", "notes"] }] });
  task("wanted", { metadata: { permission_profile: "bounded_execute", plan_dispatch: { goal_id: "goal", plan_id: "plan", step_id: "map" } } });
  await call({ task_id: "wanted" });
  const step = storage.listPlanSteps("plan").find((entry) => entry.step_id === "map");
  assert.equal(step.status, "blocked");
  assert.deepEqual(step.metadata.artifact_expectations.missing_artifact_types, ["codebase_map", "notes"]);
}));

for (const outcome of ["success", "missing", "timeout"]) {
  test(`direct child ${outcome} preserves real output and evidence gate semantics`, { timeout: 15000 }, async () => fixture(async ({ task, call, storage, root, setBridgeResponse, sessionId }) => {
    storage.createGoal({ goal_id: "goal", title: "Fixture", objective: "Read fixture source and verify its SHA", autonomy_mode: "stage", acceptance_criteria: ["Source-backed typed evidence"] });
    storage.createPlan({ plan_id: "plan", goal_id: "goal", title: "Fixture", summary: "Fixture", steps: [{ step_id: "verify", seq: 1, title: "Verify source", executor_kind: "worker", expected_artifact_types: ["codebase_map", "notes"] }] });
    const inputFile = path.join(root, "source.txt"); fs.writeFileSync(inputFile, "fixture source to inspect\n");
    const script = path.join(root, "verify.cjs");
    fs.writeFileSync(script, outcome === "timeout" ? "setTimeout(()=>{},10000);" : outcome === "missing" ? "process.stdout.write('inspected but no artifacts');" : `
      const fs=require('fs'),path=require('path'),crypto=require('crypto');
      const source=fs.readFileSync(${JSON.stringify(inputFile)},'utf8');
      if(source!=='fixture source to inspect\\n')throw Error('source verification failed');
      const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
      const dir=process.env.MASTER_MOLD_ARTIFACT_OUTPUT_DIR;
      const artifacts=['codebase_map','notes'].map(type=>{
        const content=JSON.stringify({type,source_file:'source.txt',source_sha256:sha(source),verified:true});
        const filename=type+'.json';fs.writeFileSync(path.join(dir,filename),content);
        return {artifact_type:type,filename,sha256:sha(content)};
      });
      fs.writeFileSync(process.env.MASTER_MOLD_ARTIFACT_MANIFEST,JSON.stringify({version:1,task_id:process.env.MASTER_MOLD_EXECUTION_TASK_ID,run_id:process.env.MASTER_MOLD_EXECUTION_RUN_ID,session_id:process.env.MASTER_MOLD_EXECUTION_SESSION_ID,artifacts}));
      process.stdout.write('source verified');
    `);
    const command = `exec ${process.execPath} ${script}`;
    setBridgeResponse({ strategy: "Read the specified local fixture source, verify its bytes, compute its SHA-256, and produce the declared map and verification notes. Stop on any verification failure.", commands: [command], confidence: 0.95, mentorship_note: "Bounded fixture verification." });
    task("wanted", { payload: { autopilot_artifact_output: true }, metadata: { permission_profile: "bounded_execute", plan_dispatch: { goal_id: "goal", plan_id: "plan", step_id: "verify" } } });
    storage.updatePlanStep({ plan_id: "plan", step_id: "verify", task_id: "wanted" });
    task("decoy", { priority: 100 });
    const result = await call({ task_id: "wanted", execute_enabled: true, execute_backend: "direct", command_allowlist: [command], bridge_timeout_seconds: 5 });
    const step = storage.listPlanSteps("plan")[0];
    const typed = storage.listArtifacts({ task_id: "wanted", limit: 20 }).filter((a) => ["codebase_map", "notes"].includes(a.artifact_type));
    assert.equal(storage.getTaskById("decoy").attempt_count, 0);
    assert.equal(storage.getAgentSessionById(sessionId).status, "closed");
    assert.equal(result.tick.execution.mode, "direct_command");
    if (outcome === "success") {
      assert.equal(result.tick.ok, true, result.tick.reason);
      assert.equal(step.status, "completed"); assert.equal(typed.length, 2);
      for (const artifact of typed) { assert.equal(artifact.run_id, result.tick.run_id); assert.equal(artifact.producer_id, sessionId); }
    } else {
      assert.equal(typed.length, 0);
      assert.equal(step.status, outcome === "timeout" ? "failed" : "blocked");
      if (outcome === "timeout") { assert.equal(result.tick.ok, false); assert.equal(result.tick.execution.command_results[0].timed_out, true); }
    }
  }));
}
