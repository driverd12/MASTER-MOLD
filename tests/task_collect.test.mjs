import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Storage } from "../dist/storage.js";
import { taskCollect, taskCollectSchema } from "../dist/tools/task.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mm-collect-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storage = new Storage(path.join(root, "test.sqlite"));
  storage.init();
  storage.createGoal({ goal_id: "g", title: "Fixture", objective: "Exercise collection", acceptance_criteria: ["Observed task results"] });
  storage.createPlan({
    goal_id: "g", plan_id: "p", title: "Check", summary: "Fixture",
    steps: ["a", "b"].map((id, i) => ({ step_id: id, seq: i + 1, title: id })),
  });
  for (const id of ["a", "b", "outside"]) {
    storage.createTask({ task_id: id, objective: "Check fixture", project_dir: root });
    if (id !== "outside") storage.updatePlanStep({ plan_id: "p", step_id: id, task_id: id });
  }
  return { storage, collect: (ids, timeout_ms = 0) => taskCollect(storage, taskCollectSchema.parse({
    plan_id: "p", task_ids: ids, timeout_ms,
  })) };
}

test("collect returns exact plan members in caller order and never leaks unrelated or missing records", async (t) => {
  const { storage, collect } = fixture(t);
  const claim = (id) => storage.claimTask({ task_id: id, worker_id: "w", lease_seconds: 30 });
  assert.equal(claim("a").claimed, true);
  assert.equal(storage.completeTask({ task_id: "a", worker_id: "w", result: { verified: true } }).completed, true);
  assert.equal(claim("b").claimed, true);
  const partial = await collect(["b", "a"]);
  assert.equal(partial.state, "pending");
  assert.equal(partial.timed_out, false);
  assert.deepEqual(partial.tasks.map((task) => task.status), ["running", "completed"]);
  assert.deepEqual(partial.tasks[1].result, { verified: true });

  const unavailable = await collect(["missing", "outside"], 5000);
  assert.equal(unavailable.state, "unavailable");
  assert.deepEqual(unavailable.tasks.map(({ task_id, ...properties }) => properties),
    Array(2).fill({ status: "not_found_in_plan", updated_at: null, result: null, result_omitted: false, error_preview: null }));
  assert.throws(() => taskCollectSchema.parse({ plan_id: "p", task_ids: ["a","a"] }));
  assert.throws(() => taskCollectSchema.parse({ plan_id: "p", task_ids: ["a"], timeout_ms: 6000 }));
});

test("collect yields to workers, reflects completion, and caps results in UTF-8 bytes", async (t) => {
  const { storage, collect } = fixture(t);
  storage.claimTask({ task_id: "a", worker_id: "w", lease_seconds: 30 });
  const pending = collect(["a"], 1000);
  setTimeout(() => storage.completeTask({ task_id: "a", worker_id: "w", result: { text: "🌎".repeat(520) } }), 5);
  const done = await pending;
  assert.equal(done.state, "settled");
  assert.equal(done.tasks[0].result, null);
  assert.equal(done.tasks[0].result_omitted, true);
  assert.equal(done.timed_out, false);

  const timeout = await collect(["b", "a"], 25);
  assert.equal(timeout.timed_out, true);
  assert.equal(timeout.state, "pending");
  assert.deepEqual(timeout.tasks.map((row) => row.status), ["pending", "completed"]);
});

test("collect rechecks plan assignment after a worker notification interval", async (t) => {
  const { storage, collect } = fixture(t);
  const pending = collect(["a"], 1000);
  setTimeout(() => storage.updatePlanStep({ plan_id: "p", step_id: "a", task_id: "outside" }), 5);
  const result = await pending;
  assert.equal(result.state, "unavailable");
  assert.equal(result.tasks[0].status, "not_found_in_plan");
  assert.equal(result.tasks[0].result, null);
});
