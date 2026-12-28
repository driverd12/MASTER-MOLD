import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Storage } from "../dist/storage.js";
import { createAutopilotArtifactContext, autopilotArtifactEnvironment, recordAutopilotExecutionArtifacts } from "../dist/tools/autopilot_artifacts.js";
import { agentReportResult } from "../dist/tools/agent_session.js";

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
let sequence = 0;
async function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mm-artifact-contract-test-"));
  const storage = new Storage(path.join(root, "hub.sqlite")); storage.init();
  let context;
  try {
    storage.createGoal({ goal_id: "goal", title: "Fixture", objective: "Fixture", autonomy_mode: "stage", acceptance_criteria: ["Typed source evidence"] });
    storage.createPlan({ plan_id: "plan", goal_id: "goal", title: "Fixture", summary: "Fixture", steps: [{ step_id: "step", seq: 1, title: "Evidence", executor_kind: "worker", expected_artifact_types: ["codebase_map", "notes"] }] });
    storage.createTask({ task_id: "task", objective: "Fixture evidence", project_dir: root, payload: { autopilot_artifact_output: true } });
    storage.updatePlanStep({ plan_id: "plan", step_id: "step", task_id: "task", status: "running" });
    storage.upsertAgentSession({ session_id: "session", agent_id: "fixture", status: "busy", metadata: { current_task_id: "task" } });
    storage.claimTask({ worker_id: "session", task_id: "task", lease_seconds: 300 });
    context = createAutopilotArtifactContext(storage, { task: storage.getTaskById("task"), run_id: "run", session_id: "session" });
    const manifest = (types = ["codebase_map", "notes"]) => {
      const data = { version: 1, task_id: "task", run_id: "run", session_id: "session", artifacts: types.map((type, i) => {
        const text = `Fixture ${type}: verified source ${i}\n`, filename = `${type}.txt`;
        fs.writeFileSync(path.join(context.directory, filename), text);
        return { artifact_type: type, filename, sha256: sha(text) };
      }) };
      return data;
    };
    const save = (value) => fs.writeFileSync(path.join(context.directory, "manifest.json"), typeof value === "string" ? value : JSON.stringify(value));
    const report = (ids) => agentReportResult(storage, async () => { throw new Error("Stage task must not autorun"); }, {
      mutation: { idempotency_key: `artifact-report-${++sequence}`, side_effect_fingerprint: `artifact-report-${sequence}` },
      session_id: "session", task_id: "task", outcome: "completed", produced_artifact_ids: ids, summary: "Fixture evidence", run_id: "run", next_session_status: "idle",
    });
    await run({ root, storage, context, manifest, save, report });
  } finally {
    storage.db.close();
    if (context) fs.rmSync(context.directory, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("validated real files retain exact task/run/session provenance and satisfy ordinary typed evidence gate", async () => fixture(async ({ storage, context, manifest, save, report }) => {
  save(manifest());
  const ids = await recordAutopilotExecutionArtifacts(storage, context, true);
  assert.equal(ids.length, 2);
  assert.deepEqual(await recordAutopilotExecutionArtifacts(storage, context, true), ids, "same output identity is idempotent");
  for (const id of ids) {
    const artifact = storage.getArtifactById(id);
    assert.equal(artifact.task_id, "task"); assert.equal(artifact.run_id, "run");
    assert.equal(artifact.producer_id, "session"); assert.equal(artifact.producer_kind, "worker");
    assert.equal(artifact.hash, sha(artifact.content_text));
    assert.equal(artifact.trust_tier, "derived");
  }
  assert.equal(autopilotArtifactEnvironment(context).MASTER_MOLD_EXECUTION_TASK_ID, "task");
  const result = await report(ids);
  assert.equal(result.reported, true);
  assert.equal(storage.listPlanSteps("plan")[0].status, "completed");
}));

for (const scenario of ["missing", "partial", "command-failed"]) {
  test(`${scenario} output does not manufacture the missing expected types`, async () => fixture(async ({ storage, context, manifest, save, report }) => {
    if (scenario !== "missing") save(manifest(scenario === "partial" ? ["codebase_map"] : undefined));
    const ids = await recordAutopilotExecutionArtifacts(storage, context, scenario !== "command-failed");
    assert.equal(ids.length, scenario === "partial" ? 1 : 0);
    await report(ids);
    assert.equal(storage.listPlanSteps("plan")[0].status, "blocked");
    assert.ok(storage.listPlanSteps("plan")[0].metadata.artifact_expectations.missing_artifact_types.includes("notes"));
  }));
}

for (const scenario of ["malformed", "foreign-task", "foreign-run", "foreign-session", "undeclared-type", "duplicate-type", "duplicate-file", "path-escape", "symlink", "hardlink", "hash", "empty", "oversize", "oversize-manifest", "owner-changed", "directory-mode"]) {
  test(`${scenario} output is rejected before registering any artifact`, async () => fixture(async ({ storage, context, manifest, save, root }) => {
    const value = manifest();
    const file = path.join(context.directory, value.artifacts[1].filename);
    if (scenario.startsWith("foreign-")) value[`${scenario.slice(8)}_id`] = "foreign";
    if (scenario === "undeclared-type") value.artifacts[1].artifact_type = "fake";
    if (scenario === "duplicate-type") value.artifacts[1].artifact_type = "codebase_map";
    if (scenario === "duplicate-file") value.artifacts[1].filename = value.artifacts[0].filename;
    if (scenario === "path-escape") value.artifacts[1].filename = "../escape.txt";
    if (scenario === "symlink" || scenario === "hardlink") {
      const outside = path.join(root, "outside"); fs.writeFileSync(outside, fs.readFileSync(file)); fs.unlinkSync(file);
      if (scenario === "symlink") fs.symlinkSync(outside, file); else fs.linkSync(outside, file);
    }
    if (scenario === "hash") value.artifacts[1].sha256 = "0".repeat(64);
    if (scenario === "empty") fs.writeFileSync(file, "");
    if (scenario === "oversize") fs.writeFileSync(file, "x".repeat(128 * 1024 + 1));
    if (scenario === "owner-changed") storage.db.prepare("UPDATE task_leases SET owner_id = 'other' WHERE task_id = 'task'").run();
    if (scenario === "directory-mode") fs.chmodSync(context.directory, 0o755);
    save(scenario === "malformed" ? "{" : scenario === "oversize-manifest" ? "x".repeat(16 * 1024 + 1) : value);
    await assert.rejects(recordAutopilotExecutionArtifacts(storage, context, true));
    assert.equal(storage.listArtifacts({ task_id: "task", limit: 100 }).length, 0);
  }));
}

test("file mutation during read is detected before artifact registration", async () => fixture(async ({ storage, context, manifest, save }) => {
  save(manifest());
  const original = fs.readSync;
  let changed = false;
  fs.readSync = function(fd, buffer, offset, length, position) {
    const result = original.call(fs, fd, buffer, offset, length, position);
    if (buffer.subarray(offset, offset + result).toString().startsWith("Fixture notes")) {
      fs.appendFileSync(path.join(context.directory, "notes.txt"), "changed"); changed = true;
    }
    return result;
  };
  try { await assert.rejects(recordAutopilotExecutionArtifacts(storage, context, true), /changed while reading/); }
  finally { fs.readSync = original; }
  assert.equal(changed, true);
  assert.equal(storage.listArtifacts({ task_id: "task", limit: 100 }).length, 0);
}));

test("growth after fstat cannot expand the read beyond the bounded buffer", async () => fixture(async ({ storage, context, manifest, save }) => {
  save(manifest());
  const file = path.join(context.directory, "notes.txt"), size = fs.statSync(file).size;
  const original = fs.readSync;
  let grew = false, largestBuffer = 0, grownRead = 0;
  fs.readSync = function(fd, buffer, offset, length, position) {
    largestBuffer = Math.max(largestBuffer, buffer.length);
    if (!grew && fs.fstatSync(fd).size === size) { fs.appendFileSync(file, "x".repeat(4 * 1024 * 1024)); grew = true; }
    const result = original.call(fs, fd, buffer, offset, length, position);
    if (grew) grownRead += result;
    return result;
  };
  try { await assert.rejects(recordAutopilotExecutionArtifacts(storage, context, true), /changed while reading/); }
  finally { fs.readSync = original; }
  assert.equal(grew, true);
  assert.ok(largestBuffer <= 128 * 1024 + 1);
  assert.ok(grownRead <= size + 1);
  assert.equal(storage.listArtifacts({ task_id: "task", limit: 100 }).length, 0);
}));

test("artifact output is opt-in and requires an actual live owner and bound plan step", async () => fixture(async ({ storage, context }) => {
  const task = storage.getTaskById("task");
  assert.equal(createAutopilotArtifactContext(storage, { task: { ...task, payload: {} }, run_id: "run", session_id: "session" }), null);
  assert.throws(() => createAutopilotArtifactContext(storage, { task, run_id: "run", session_id: "foreign" }), /live task owner/);
  assert.deepEqual(await recordAutopilotExecutionArtifacts(storage, null, true), []);
  assert.deepEqual(autopilotArtifactEnvironment(null), {});
}));
