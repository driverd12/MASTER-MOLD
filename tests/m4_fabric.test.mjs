import test from "node:test";
import assert from "node:assert/strict";
import { verifyWorker, launchAgent, history, recordSample } from "../scripts/m4_fabric.mjs";
import { readFileSync, statSync, writeFileSync, symlinkSync } from "node:fs";
import { mapSuiteProjectDirToHost, benchmarkSuiteUpsertSchema, benchmarkSuiteUpsert, benchmarkRun } from "../dist/tools/benchmark.js";
import { Storage } from "../dist/storage.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = "/Users/operator/Documents/Playground/Agentic Playground/MASTER-MOLD";
test("history distinguishes lost responses, sampling gaps and resource pressure, and retains only metrics", t => {
  const dir = mkdtempSync(join(tmpdir(), "m4-history-"));
  t.after(() => rmSync(dir, {recursive:true,force:true}));
  const log = join(dir, "history.json");
  const now = Date.now();
  const telemetry = { health_state:"healthy", ram_available_gb:30, swap_used_gb:1, ignored:"secret-marker" };
  assert.equal(history(log).stale,true);
  recordSample(telemetry, {refreshed:true, telemetry}, log, now-300000);
  assert.equal(history(log,now).stale,true);
  recordSample({...telemetry, health_state:"degraded", swap_used_gb:5}, undefined, log, now);
  const report = history(log, now);
  assert.equal(report.stale,false);
  assert.equal(report.gaps,1);
  assert.equal(report.unconfirmed,1);
  assert.equal(report.m4.unknown,1);
  assert.equal(report.local.unhealthy,1);
  assert.equal(report.local.max_swap_gb,5);
  assert.equal(statSync(log).mode & 0o777,0o600);
  assert.ok(!readFileSync(log,"utf8").includes("secret-marker"));
  writeFileSync(log,JSON.stringify(Array(480).fill(JSON.parse(readFileSync(log,"utf8"))[0])));
  recordSample(undefined,undefined,log,now);
  assert.equal(history(log).count,480);
  symlinkSync(log,log+".link");
  assert.throws(()=>recordSample(null,null,log+".link"));
});
test("a missing explicitly selected worker never falls through to the controller", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m4-routing-"));
  const db = new Storage(join(dir, "hub.sqlite"));
  db.init();
  const key = id => ({ idempotency_key: "worker-test-" + id, side_effect_fingerprint: "worker-test-" + id });
  try {
    await benchmarkSuiteUpsert(db, benchmarkSuiteUpsertSchema.parse({ suite_id:"host-routing",
      project_dir:dir, title:"Route test", objective:"Require explicit worker", isolation_mode:"none",
      cases:[{title:"Check status", command:"exit 0"}], mutation:key("suite") }));
    await assert.rejects(benchmarkRun(db, { suite_id:"host-routing", host_id:"missing",
      mutation:key("miss") }), /Requested benchmark worker is unavailable/);
  } finally {
    db.close?.();
    rmSync(dir, {recursive:true,force:true});
  }
});
function fixture() {
  const now = new Date().toISOString();
  const uuid = "01234567-89ab-cdef-0123-456789abcdef";
  const row = {host_id:"worker-a", enabled:true, transport:"ssh", workspace_root:root,
    ssh_destination:"operator@Worker-A.local", metadata:{remote_access:{
      status:"approved", approved_at:now, device_fingerprint:uuid}},telemetry:{health_state:"offline"}};
  const data = {hostname:"Worker-A", user:"operator", uuid, cwd:root, officeTime:now,
    profile:{platform:"darwin", arch:"arm64", gpu_model:"Apple M4 Max", cpu_count:16, gpu_core_count:40,
      generated_at:now, health_state:"healthy", memory_pressure:"normal", memory_total_gb:48, swap_used_gb:0.5,
      memory_available_gb:32, gpu_memory_available_gb:32, gpu_memory_total_gb:48, thermal_pressure:"nominal",
      cpu_utilization:0.35, disk_free_gb:250}};
  const writes = [];
  const call = async args => {
    if (args.action === "status") return {state:{enabled:true, hosts:[structuredClone(row)]}};
    assert.equal(args.action, "heartbeat");
    writes.push(args);
    row.telemetry = structuredClone(args.telemetry);
    throw Error("reply lost");
  };
  return {data, row, writes, call, sample:() => data};
}
test("transport probes never enable, enroll or reconfigure", async () => {
  const f = fixture();
  assert.equal((await verifyWorker("check", f.call, f.sample)).refreshed, false);
  assert.equal(f.writes.length, 0);
  f.data.profile.health_state = "degraded";
  f.data.profile.memory_pressure = "warning";
  const result = await verifyWorker("once", f.call, f.sample);
  assert.equal(result.telemetry.health_state, "degraded");
  assert.equal(result.refreshed, true);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(Object.keys(f.writes[0]).sort(), ["action","host_id","mutation","source_agent","telemetry"]);
  assert.ok(!JSON.stringify(result).includes(f.data.uuid));
});
test("refuse unapproved or drifted hosts, stale samples and missing metrics", async () => {
  for (const change of [f=>f.row.enabled=false, f=>f.row.metadata.remote_access.status="pending",
    f=>f.data.uuid="wrong", f=>f.data.cwd="/tmp", f=>f.data.profile.cpu_count=14,
    f=>f.data.officeTime="2020-01-01", f=>f.data.profile.generated_at="2099-01-01",
    f=>f.data.profile.memory_available_gb=NaN, f=>f.data.profile.health_state=null,
    f=>f.row.ssh_destination="different", f=>f.row.workspace_root="/tmp"]) {
    const f = fixture();
    change(f);
    await assert.rejects(verifyWorker("once", f.call, f.sample));
    assert.equal(f.writes.length, 0);
  }
});
test("no invented success on SSH outage or unconfirmed write", async () => {
  const f = fixture();
  await assert.rejects(verifyWorker("once", f.call, () => {throw Error("unreachable")}));
  assert.equal(f.writes.length, 0);
  const call = async args => {
    try { return await f.call(args); } finally { f.row.telemetry.health_state = "offline"; }
  };
  await assert.rejects(verifyWorker("once", call, f.sample), /unconfirmed/);
  assert.equal(f.writes.length, 1);
  assert.ok(launchAgent().StartInterval < 300);
  assert.equal(launchAgent().ProgramArguments.at(-1), "once");
});
test("remote workspace need not exist on controller and sibling cannot escape", () => {
  assert.equal(mapSuiteProjectDirToHost(process.cwd(),root,true), root);
  assert.equal(mapSuiteProjectDirToHost(process.cwd()+"/tests",root,true), root+"/tests");
  assert.equal(mapSuiteProjectDirToHost(process.cwd()+"-old/tests",root,true), root);
  assert.throws(()=>mapSuiteProjectDirToHost(process.cwd(),"relative",true));
});
