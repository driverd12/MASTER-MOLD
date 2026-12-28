import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Storage } from "../dist/storage.js";
import { compactOfficeSnapshot } from "../dist/office_snapshot_compact.js";
import { officeSnapshot, officeSnapshotSchema } from "../dist/tools/office_snapshot.js";

test("compact Office snapshot omits raw tmux history and retains actionable counts", () => {
  const full = {
    source: "office.snapshot",
    generated_at: "2026-11-14T00:00:00Z",
    errors: ["worker offline"],
    tmux: { state: { enabled: true, tasks: Array.from({ length: 1000 }, (_, i) => ({ task_id: `task-${i}`, command: "raw command details", metadata: { data: "x".repeat(2000) } })) }, dashboard: { running_depth: 2, failure_count: 3 } },
    task_summary: { counts: { failed: 3, running: 2 } },
    task_board: { tasks: Array.from({ length: 12 }, (_, i) => ({ task_id: `task-${i}`, status: "failed", objective: "Repair stale worker", metadata: { internal: "omit me" } })) },
    autonomy_maintain: { state: { enabled: true, last_error: "eval failed" } },
  };
  const before = JSON.stringify(full);
  const compact = compactOfficeSnapshot(full);
  assert.equal(compact.tmux.total_task_count, 1000);
  assert.equal(compact.tmux.dashboard.running_depth, 2);
  assert.equal(compact.tmux.state.tasks, undefined);
  assert.equal(compact.task_summary.counts.failed, 3);
  assert.equal(compact.autonomy_maintain.state.last_error, "eval failed");
  assert.equal(compact.task_board.tasks.length, 8);
  assert.equal(compact.response_contract.array_omissions["tmux.state.tasks"], 1000);
  assert.equal(compact.response_contract.array_omissions["snapshot.task_board.tasks"], 4);
  assert.equal(compact.response_contract.full_response_available, true);
  assert.equal(compact.response_contract.source_bytes_basis, "full_snapshot");
  assert.equal(compact.response_contract.source_bytes, Buffer.byteLength(before));
  assert.equal(JSON.stringify(full), before);
  assert.equal(JSON.stringify(compact).includes("raw command details"), false);
  assert.equal(JSON.stringify(compact).includes("omit me"), false);
});

test("compact Office snapshot obeys UTF-8 byte ceilings and discloses omissions", () => {
  const large = Array.from({ length: 100 }, () => "🧠".repeat(5000));
  const full = { source: "office.snapshot", errors: large, task_board: { tasks: large.map((objective) => ({ objective })) }, operator_brief: { current_objective: large.join("") }, autonomy_maintain: { state: { last_attention: large } } };
  for (const ceiling of [2048, 4096, 12288]) {
    const compact = compactOfficeSnapshot(full, ceiling);
    const bytes = Buffer.byteLength(JSON.stringify(compact));
    assert.ok(bytes <= ceiling, `${bytes} exceeds ${ceiling}`);
    assert.equal(compact.response_contract.returned_bytes, bytes);
    assert.ok(compact.response_contract.truncated_path_count > 0);
    assert.equal(compact.response_contract.projection_omits_details, true);
  }
});

test("Office snapshot keeps full response as the default and validates compact ceilings", () => {
  assert.equal(officeSnapshotSchema.parse({}).response_mode, undefined);
  assert.equal(officeSnapshotSchema.parse({ response_mode: "full" }).response_mode, "full");
  assert.equal(officeSnapshotSchema.parse({ response_mode: "compact", max_response_bytes: 2048 }).max_response_bytes, 2048);
  assert.throws(() => officeSnapshotSchema.parse({ response_mode: "compact", max_response_bytes: 128 }));
});

test("bounded agent reads return current queue and stale bridge evidence without building the GUI report", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "office-agent-snapshot-"));
  try {
    const storage = new Storage(path.join(root, "fixture.sqlite"));
    storage.init();
    storage.createTask({ task_id: "queued", objective: "Inspect fixture", project_dir: root });
    storage.summarizeRuntimeEvents = () => { throw new Error("unexpected detailed authority report"); };
    const oldCheck = "2020-01-01T00:00:00Z";
    storage.setAutonomyMaintainState({
      enabled: false, interval_seconds: 120, last_provider_bridge_check_at: oldCheck,
      provider_bridge_diagnostics: [],
    });
    const input = officeSnapshotSchema.parse({
      thread_id: "agent-test", response_mode: "compact", include_kernel: false,
      include_learning: false, include_adapter: false, include_bus: false, include_runtime_workers: false,
    });
    const result = officeSnapshot(storage, input);
    assert.equal(result.thread_id, "agent-test");
    assert.deepEqual(result.errors, []);
    assert.equal(result.task_summary.counts.pending, 1);
    assert.equal(result.task_board.tasks[0].task_id, "queued");
    assert.equal(result.provider_bridge.stale, true);
    assert.equal(result.provider_bridge.generated_at, oldCheck);
    assert.deepEqual(result.provider_bridge.diagnostics, []);
    assert.equal(result.response_contract.full_snapshot_built, false);
    assert.equal(result.response_contract.source_bytes_basis, "agent_projection");
    assert.ok(result.response_contract.source_bytes > 0);
    assert.equal(result.provider_bridge.source, "autonomy.maintain");
    assert.equal(result.response_contract.returned_bytes, Buffer.byteLength(JSON.stringify(result)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
