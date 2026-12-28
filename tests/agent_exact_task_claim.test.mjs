import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { Storage } from "../dist/storage.js";
import { agentClaimNext, agentHeartbeatTask, openAgentSession } from "../dist/tools/agent_session.js";

let sequence = 0;
function mutation(label) {
  const key = `exact-claim-test-${label}-${++sequence}`;
  return { idempotency_key: key, side_effect_fingerprint: key };
}

async function fixture(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "master-mold-exact-claim-"));
  const dbPath = path.join(root, "hub.sqlite");
  const storage = new Storage(dbPath);
  storage.init();
  try {
    const session = async (id = "worker-a", profile = "bounded_execute") => (await openAgentSession(storage, {
      mutation: mutation(`open-${id}`), session_id: id, agent_id: id,
      client_kind: "codex", workspace_root: root, status: "active",
      permission_profile: profile,
      capabilities: { capability_tier: "high", coding: true, planning: true, verify: true },
    })).session;
    const task = (id, overrides = {}) => storage.createTask({
      task_id: id, objective: `Inspect the local fixture for ${id}.`, project_dir: root,
      priority: 10, source: "test", ...overrides,
      metadata: { permission_profile: "bounded_execute", ...(overrides.metadata ?? {}) },
    }).task;
    const claim = (sessionId, taskId) => agentClaimNext(storage, {
      mutation: mutation(`claim-${sessionId}`), session_id: sessionId,
      ...(taskId === undefined ? {} : { task_id: taskId }), lease_seconds: 15,
    });
    await run({ storage, root, dbPath, session, task, claim });
  } finally {
    storage.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function assertUnclaimed(storage, taskId) {
  const task = storage.getTaskById(taskId);
  assert.equal(task.status, "pending");
  assert.equal(task.attempt_count, 0);
  assert.equal(task.lease, null);
  assert.equal(storage.getTaskTimeline(taskId, 100).filter((event) => event.event_type === "claimed").length, 0);
}

test("exact agent claim selects the requested task rather than a higher-priority queued task", async () => {
  await fixture(async ({ storage, session, task, claim }) => {
    await session();
    task("requested", { priority: 1 });
    task("decoy", { priority: 100 });
    const claimed = await claim("worker-a", "requested");
    assert.equal(claimed.claimed, true);
    assert.equal(claimed.task.task_id, "requested");
    assert.equal(claimed.task.lease.owner_id, "worker-a");
    assert.equal(claimed.task.attempt_count, 1);
    assertUnclaimed(storage, "decoy");
  });
});

const refusals = [
  { name: "missing", reason: /^not-found$/, create: () => {} },
  { name: "future", reason: /^not-ready$/, create: (task) => task("requested", { available_at: new Date(Date.now() + 3600000).toISOString() }) },
  { name: "permission-ineligible", reason: /permission_profile_insufficient:bounded_execute->high_risk/, create: (task) => task("requested", { metadata: { permission_profile: "high_risk" } }) },
  { name: "routing-ineligible", reason: /agent_id_not_allowed/, create: (task) => task("requested", { metadata: { task_routing: { allowed_agent_ids: ["different-agent"] } } }) },
];
for (const scenario of refusals) {
  test(`exact ${scenario.name} task refuses without falling back to another queued task`, async () => {
    await fixture(async ({ storage, session, task, claim }) => {
      await session();
      scenario.create(task);
      task("decoy", { priority: 100 });
      const before = storage.getTaskById("requested");
      const refused = await claim("worker-a", "requested");
      assert.equal(refused.claimed, false);
      assert.match(refused.reason, scenario.reason);
      assert.deepEqual(storage.getTaskById("requested"), before);
      assertUnclaimed(storage, "decoy");
      assert.equal(storage.getRunningTaskByWorkerId("worker-a"), null);
    });
  });
}

test("a task already owned by another session refuses without changing ownership or claiming a decoy", async () => {
  await fixture(async ({ storage, session, task, claim }) => {
    await session("owner");
    await session("contender");
    task("requested");
    task("decoy", { priority: 100 });
    const owned = await claim("owner", "requested");
    assert.equal(owned.claimed, true);
    const before = storage.getTaskById("requested");
    const refused = await claim("contender", "requested");
    assert.equal(refused.claimed, false);
    assert.equal(refused.reason, "not-pending:running");
    assert.deepEqual(storage.getTaskById("requested"), before);
    assertUnclaimed(storage, "decoy");
  });
});

test("a session holding another task cannot acquire an exact second task", async () => {
  await fixture(async ({ storage, session, task, claim }) => {
    await session();
    task("already-owned");
    task("requested");
    assert.equal((await claim("worker-a", "already-owned")).claimed, true);
    const before = storage.getTaskById("already-owned");
    const refused = await claim("worker-a", "requested");
    assert.equal(refused.claimed, false);
    assert.equal(refused.reason, "session-already-holds-task");
    assert.equal(refused.task.task_id, "already-owned");
    assert.deepEqual(storage.getTaskById("already-owned"), before);
    assert.equal(storage.getAgentSessionById("worker-a").status, "busy");
    assertUnclaimed(storage, "requested");
  });
});

for (const expired of [false, true]) {
  test(`an exact pending task ${expired ? "can replace an expired" : "cannot steal a live"} foreign lease`, async () => {
    await fixture(async ({ storage, session, task, claim }) => {
      await session();
      task("requested");
      task("decoy", { priority: 100 });
      const now = new Date().toISOString();
      const expiry = new Date(Date.now() + (expired ? -3600000 : 3600000)).toISOString();
      // Temporary fixture only: exercise the independent pending-task lease gate.
      storage.db.prepare("INSERT INTO task_leases (task_id,owner_id,lease_expires_at,heartbeat_at,created_at,updated_at) VALUES (?,?,?,?,?,?)")
        .run("requested", "previous-owner", expiry, now, now, now);
      const result = await claim("worker-a", "requested");
      assert.equal(result.claimed, expired);
      if (expired) {
        assert.equal(result.task.lease.owner_id, "worker-a");
        assert.equal(result.task.attempt_count, 1);
      } else {
        assert.equal(result.reason, "leased");
        const current = storage.getTaskById("requested");
        assert.equal(current.lease.owner_id, "previous-owner");
        assert.equal(current.lease.lease_expires_at, expiry);
        assert.equal(current.attempt_count, 0);
      }
      assertUnclaimed(storage, "decoy");
    });
  });
}

test("only the exact task lease owner can heartbeat it", async () => {
  await fixture(async ({ storage, session, task, claim }) => {
    await session("owner");
    await session("intruder");
    task("requested");
    task("decoy");
    assert.equal((await claim("owner", "requested")).claimed, true);
    const before = storage.getTaskById("requested");
    const rejected = await agentHeartbeatTask(storage, {
      mutation: mutation("foreign-heartbeat"), session_id: "intruder", task_id: "requested", lease_seconds: 120,
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "owner-mismatch");
    assert.deepEqual(storage.getTaskById("requested"), before);
    const renewed = await agentHeartbeatTask(storage, {
      mutation: mutation("owner-heartbeat"), session_id: "owner", task_id: "requested", lease_seconds: 120,
    });
    assert.equal(renewed.ok, true);
    const after = storage.getTaskById("requested");
    assert.equal(after.lease.owner_id, "owner");
    assert.ok(after.lease.lease_expires_at > before.lease.lease_expires_at);
    assert.equal(after.attempt_count, 1);
    assertUnclaimed(storage, "decoy");
  });
});

test("unfiltered agent claims retain priority selection", async () => {
  await fixture(async ({ storage, session, task, claim }) => {
    await session();
    task("low", { priority: 1 });
    task("high", { priority: 100 });
    const selected = await claim("worker-a");
    assert.equal(selected.claimed, true);
    assert.equal(selected.task.task_id, "high");
    assertUnclaimed(storage, "low");
  });
});

const contenderSource = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const { Storage } = await import(workerData.storageUrl);
  const { agentClaimNext } = await import(workerData.claimUrl);
  const storage = new Storage(workerData.dbPath);
  storage.db.pragma("busy_timeout = 1000");
  const claimTask = storage.claimTask.bind(storage);
  storage.claimTask = (args) => {
    parentPort.postMessage({ phase: "selected" });
    if (Atomics.wait(new Int32Array(workerData.gate), 0, 0, 10000) === "timed-out") {
      throw new Error("Fixture contention barrier timed out");
    }
    return claimTask(args);
  };
  let result;
  try {
    result = await agentClaimNext(storage, {
      mutation: { idempotency_key: workerData.sessionId + "-claim-race", side_effect_fingerprint: workerData.sessionId + "-claim-race" },
      session_id: workerData.sessionId, task_id: "requested", lease_seconds: 60,
    });
    result = { claimed: result.claimed, reason: result.reason, task_id: result.task?.task_id };
  } catch (error) {
    result = { claimed: false, error: error.message, code: error.code };
  } finally {
    storage.db.close();
  }
  parentPort.postMessage({ phase: "result", sessionId: workerData.sessionId, result });
})().catch((error) => { parentPort.postMessage({ phase: "fatal", error: error.message }); process.exitCode = 1; });
`;

test("two independent SQLite contenders can claim an exact task at most once with no fallback", { timeout: 20000 }, async () => {
  await fixture(async ({ storage, dbPath, session, task }) => {
    await session("contender-a");
    await session("contender-b");
    task("requested");
    task("decoy", { priority: 100 });
    const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const workers = [];
    const contenders = ["contender-a", "contender-b"].map((sessionId) => {
      const worker = new Worker(contenderSource, { eval: true, workerData: {
        sessionId, dbPath, gate,
        storageUrl: new URL("../dist/storage.js", import.meta.url).href,
        claimUrl: new URL("../dist/tools/agent_session.js", import.meta.url).href,
      } });
      workers.push(worker);
      let selectedResolve, selectedReject, resultResolve, resultReject;
      const selected = new Promise((resolve, reject) => { selectedResolve = resolve; selectedReject = reject; });
      const result = new Promise((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
      worker.on("message", (message) => {
        if (message.phase === "selected") selectedResolve();
        else if (message.phase === "result") {
          selectedReject(new Error(`Contender returned before the shared selection barrier: ${JSON.stringify(message)}`));
          resultResolve(message);
        } else if (message.phase === "fatal") {
          const error = new Error(message.error); selectedReject(error); resultReject(error);
        }
      });
      worker.on("error", (error) => { selectedReject(error); resultReject(error); });
      return { selected, result };
    });
    try {
      // Both routed/selectable candidates are established before either final
      // transaction runs; the storage transaction must resolve the ownership race.
      await Promise.all(contenders.map((entry) => entry.selected));
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0, 2);
      const outcomes = await Promise.all(contenders.map((entry) => entry.result));
      const winners = outcomes.filter((entry) => entry.result.claimed);
      assert.equal(winners.length, 1, JSON.stringify(outcomes));
      const loser = outcomes.find((entry) => !entry.result.claimed).result;
      // SQLite may reject a losing write snapshot as BUSY rather than return a
      // claim refusal. Neither result is permission to claim another task.
      if (loser.error) assert.match(loser.code ?? "", /^SQLITE_BUSY/, loser.error);
      else assert.match(loser.reason, /^(not-pending:running|race-lost|leased)$/);
      assert.equal(winners[0].result.task_id, "requested");
      const current = storage.getTaskById("requested");
      assert.equal(current.lease.owner_id, winners[0].sessionId);
      assert.equal(current.attempt_count, 1);
      assert.equal(storage.getTaskTimeline("requested", 100).filter((event) => event.event_type === "claimed").length, 1);
      assertUnclaimed(storage, "decoy");
    } finally {
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0, 2);
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  });
});
