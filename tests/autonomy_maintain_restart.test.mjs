import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Storage } from "../dist/storage.js";
import { autonomyMaintain, autonomyMaintainSchema, initializeAutonomyMaintainDaemon, getAutonomyMaintainRuntimeStatus } from "../dist/tools/autonomy_maintain.js";

test("maintenance restart preserves bounded execution flags and operator host", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "master-mold-maintain-restart-"));
  const storage = new Storage(path.join(root, "hub.sqlite"));
  storage.init();
  const noTool = async (name) => { throw new Error(`Unexpected tool during config-only start: ${name}`); };
  const disabled = ["ensure_bootstrap", "autostart_ring_leader", "start_goal_autorun_daemon", "run_goal_hygiene", "run_task_recovery", "start_runtime_workers", "start_task_auto_retry_daemon", "maintain_tmux_controller", "enable_self_drive", "run_optimizer_if_due"];
  try {
    const input = autonomyMaintainSchema.parse({
      action: "start", fast: true, run_immediately: false,
      local_host_id: "operator-local", interval_seconds: 3600,
      ...Object.fromEntries(disabled.map((key) => [key, false])),
      mutation: { idempotency_key: "bounded-restart-start", side_effect_fingerprint: "bounded-restart-start" },
    });
    await autonomyMaintain(storage, noTool, input);
    const persisted = storage.getAutonomyMaintainState();
    for (const key of disabled) assert.equal(persisted.runtime_config[key], false, `${key} persisted`);
    // A status-only storage update must not erase the last runtime contract.
    const { runtime_config, ...stateWithoutConfig } = persisted;
    storage.setAutonomyMaintainState(stateWithoutConfig);
    initializeAutonomyMaintainDaemon(storage, noTool);
    const restored = getAutonomyMaintainRuntimeStatus();
    assert.equal(restored.running, true);
    assert.equal(restored.config.local_host_id, "operator-local");
    for (const key of disabled) assert.equal(restored.config[key], false, `${key} restored`);
  } finally {
    const state = storage.getAutonomyMaintainState();
    if (state) storage.setAutonomyMaintainState({ ...state, enabled: false });
    initializeAutonomyMaintainDaemon(storage, noTool);
    storage.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
