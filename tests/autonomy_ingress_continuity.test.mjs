import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Storage } from "../dist/storage.js";
import { autonomyIdeIngress, autonomyIdeIngressSchema } from "../dist/tools/autonomy_ide_ingress.js";
import { autonomyCommand, autonomyCommandSchema } from "../dist/tools/autonomy_command.js";
import { goalAutorun, goalAutorunSchema, goalCreate, goalCreateSchema } from "../dist/tools/goal.js";

let serial = 0;
const mutation = () => ({ idempotency_key: `ingress-continuity-${++serial}`, side_effect_fingerprint: `ingress-continuity-${serial}` });

async function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mm-ingress-continuity-"));
  const storage = new Storage(path.join(root, "hub.sqlite"));
  storage.init();
  const calls = [];
  const invoke = async (name, input) => {
    calls.push({ name, input });
    if (name === "autonomy.command") return autonomyCommand(storage, invoke, autonomyCommandSchema.parse(input));
    if (name === "goal.create") return goalCreate(storage, goalCreateSchema.parse(input));
    if (name === "autonomy.bootstrap") return { self_start_ready: true };
    if (name === "task.compile") return storage.createPlan({ goal_id: input.goal_id, title: "Fixture plan", summary: "Fixture", selected: true, steps: [{ step_id: "map", seq: 1, title: "Map", executor_kind: "worker" }] });
    if (name === "goal.execute") {
      storage.createTask({ task_id: `executed-${input.goal_id}`, objective: "Fixture dispatch", project_dir: root });
      return { ok: true, executed: true };
    }
    if (name === "goal.autorun_daemon") return { running: false, config: {} };
    if (name === "trichat.autopilot") { assert.equal(input.action, "status"); return { running: false }; }
    if (["specialist.catalog", "provider.bridge", "swarm.profile", "retrieval.hybrid", "artifact.record", "decision.link", "event.publish"].includes(name)) return {};
    throw new Error(`Unexpected fixture tool: ${name}`);
  };
  const ingress = (extra) => autonomyIdeIngress(storage, invoke, autonomyIdeIngressSchema.parse({
    mutation: mutation(), objective: "Record bounded local maintenance", session_id: "existing-session", thread_id: "existing-thread",
    append_transcript: false, append_memory: false, mirror_to_thread: false,
    permission_profile: "bounded_execute", ...extra,
  }));
  try { await run({ storage, invoke, calls, ingress }); }
  finally { storage.db.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

test("IDE continuation forwards goal_id and retains an existing goal and plan", async () => fixture(async ({ storage, ingress, calls }) => {
  storage.createGoal({ goal_id: "existing", title: "Existing", objective: "Existing", status: "active", autonomy_mode: "stage", acceptance_criteria: ["Real evidence"] });
  const plan = storage.createPlan({ goal_id: "existing", title: "Existing plan", summary: "Existing", selected: true, steps: [{ step_id: "existing-step", seq: 1, title: "Existing step", executor_kind: "worker" }] }).plan;
  const before = storage.getGoalById("existing");
  const result = await ingress({ goal_id: "existing", autonomy_mode: "stage", compile_objective: false, ensure_bootstrap: false, start_goal_autorun_daemon: false });
  assert.equal(calls.find((call) => call.name === "autonomy.command").input.goal_id, "existing");
  assert.equal(result.autonomy.goal.goal_id, "existing");
  assert.equal(result.autonomy.plan.plan_id, plan.plan_id);
  assert.equal(storage.listGoals({ limit: 100 }).length, 1);
  assert.deepEqual(storage.getGoalById("existing"), before);
  assert.equal(storage.listTasks({ limit: 100 }).length, 0);
}));

test("staged ingress returns the native task decision without dispatch or another routing call", async () => fixture(async ({ ingress, calls, storage }) => {
  for (const [objective, expectedKind, disposition] of [
    ["Compare CPU schedulers", "research", "classify"],
    ["Build and verify the queue", null, "abstain"],
  ]) {
    const result = await ingress({ objective, autonomy_mode: "stage", compile_objective: false });
    const decision = result.autonomy.objective_classification;
    assert.equal(decision.schema, "master-mold.objective-classification.v1");
    assert.equal(decision.source, "local_rules");
    assert.equal(decision.disposition, disposition);
    assert.equal(decision.task_kind, expectedKind);
    assert.equal(result.autonomy.execution.executed, false);
    assert.equal("model_router" in result.autonomy, false);
  }
  assert.equal(calls.some(({ name }) => name === "model.router" || name === "goal.execute"), false);
  assert.equal(storage.listTasks({ limit: 10 }).length, 0);
}));

for (const mode of ["observe", "recommend", "stage"]) {
  for (const compile of [false, true]) {
    test(`${mode} intake with compile=${compile} never dispatches or starts autonomy, including later autorun`, async () => fixture(async ({ storage, invoke, ingress, calls }) => {
      const result = await ingress({ autonomy_mode: mode, compile_objective: compile });
      assert.equal(result.autonomy.execution.executed, false);
      assert.equal(result.autonomy.execution.reason, "autonomy_mode_not_executable");
      assert.match(result.autonomy.next_action, /without task dispatch/);
      assert.equal(calls.some((call) => call.name === "goal.execute"), false);
      assert.equal(calls.find((call) => call.name === "autonomy.bootstrap").input.action, "status");
      assert.equal(calls.some((call) => call.name === "goal.autorun_daemon" && call.input.action === "start"), false);
      assert.equal(storage.listTasks({ limit: 100 }).length, 0);
      const priorCalls = calls.length;
      const autorun = await goalAutorun(storage, invoke, goalAutorunSchema.parse({ mutation: mutation(), create_plan_if_missing: true }));
      assert.equal(autorun.executed_count, 0);
      assert.equal(autorun.results[0].reason, "autonomy_mode_not_executable");
      assert.equal(calls.length, priorCalls);
      assert.equal(storage.listTasks({ limit: 100 }).length, 0);
      const explicit = await goalAutorun(storage, invoke, goalAutorunSchema.parse({ mutation: mutation(), goal_id: result.autonomy.goal.goal_id, create_plan_if_missing: true }));
      assert.equal(explicit.executed_count, 0);
      assert.equal(storage.listTasks({ limit: 100 }).length, 0);
    }));
  }
}

test("explicit bounded execution still dispatches and can start its configured daemon", async () => fixture(async ({ storage, ingress, calls }) => {
  const result = await ingress({ autonomy_mode: "execute_bounded", compile_objective: false });
  assert.equal(result.autonomy.execution.executed, true);
  assert.equal(calls.some((call) => call.name === "goal.execute"), true);
  assert.equal(calls.some((call) => call.name === "goal.autorun_daemon" && call.input.action === "start"), true);
  assert.equal(storage.listTasks({ limit: 100 }).length, 1);
}));
