import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Storage } from "../dist/storage.js";
import { modelRouter, modelRouterSchema } from "../dist/tools/model_router.js";
import { heartbeat, launchAgent } from "../scripts/m4_mlx_heartbeat.mjs";

const model = "mlx-community/Qwen2.5-Coder-3B-Instruct-4bit";
const id = "mlx-mlx-community-qwen2-5-coder-3b-instruct-4bit";
const stamp = new Date(Date.now() - 3_600_000).toISOString();
const base = { backend_id: id, enabled: true, locality: "local", provider: "mlx", host_id: "local",
  endpoint: "http://127.0.0.1:8788", model_id: model, tags: ["mlx", "local", "fine-tuning", "probe-down"],
  heartbeat_at: stamp, metadata: { bootstrap_source: "autonomy.bootstrap" } };
const json = body => new Response(JSON.stringify(body));

function fixture(t, override = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "mlx-heartbeat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storage = new Storage(path.join(dir, "hub.sqlite"));
  storage.init();
  const other = { ...base, backend_id: "adapter", tags: ["adapter"] };
  storage.setModelRouterState({ enabled: true, default_backend_id: "adapter", strategy: "prefer_quality",
    backends: [other, { ...base, ...override }] });
  const calls = [];
  const router = async args => {
    calls.push(args);
    return modelRouter(storage, modelRouterSchema.parse(args));
  };
  const requests = [];
  const get = async (url, init) => {
    requests.push(url);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    if (url === "http://127.0.0.1:8788/health") return json({ status: "ok" });
    assert.equal(url, "http://127.0.0.1:8788/v1/models");
    return json({ data: [{ id: "other" }, { id: model }] });
  };
  return { router, get, calls, requests, storage };
}

test("only an existing stale local base backend is refreshed, configuration and other heartbeats unchanged", async t => {
  const { router, get, calls, storage } = fixture(t);
  const check = await heartbeat("check", router, get);
  assert.ok(check.due && !check.refreshed);
  assert.deepEqual(calls, [{ action: "status" }]);
  const result = await heartbeat("once", router, get);
  assert.equal(result.refreshed, true);
  assert.deepEqual(calls.map(row => row.action), ["status", "status", "heartbeat", "status"]);
  assert.deepEqual(Object.keys(calls[2]).sort(), ["action", "backend_id", "mutation"]);
  assert.equal(calls[2].backend_id, id);
  const state = storage.getModelRouterState();
  assert.equal(state.default_backend_id, "adapter");
  assert.equal(state.strategy, "prefer_quality");
  assert.equal(state.backends.find(row => row.backend_id === "adapter").heartbeat_at, stamp);
  const row = state.backends.find(row => row.backend_id === id);
  assert.equal(row.heartbeat_at, result.heartbeat_at);
  assert.deepEqual(row.tags, base.tags);
  assert.deepEqual(row.metadata, base.metadata);
  assert.equal((await heartbeat("once", router, get)).refreshed, false);
  assert.equal(calls.filter(item => item.action === "heartbeat").length, 1);
});

test("fail closed on offline, unhealthy, redirected or wrong model reports", async t => {
  const { router, get, calls } = fixture(t);
  for (const probe of [
    async () => { throw new Error("offline"); },
    async () => json({ status: "not_ready" }),
    async () => Response.redirect("http://localhost:1/"),
    async (url, init) => url.endsWith("health") ? get(url, init) : json({ data: [{ id: "other" }] }),
    async (url, init) => url.endsWith("health") ? get(url, init) : json({ data: [{ id: model }, { id: model }] }),
  ]) await assert.rejects(heartbeat("once", router, probe));
  assert.deepEqual(calls, []);
});

test("fail closed on missing, mismatched, disabled, adapter or ambiguous registration", async t => {
  const { router, get, calls } = fixture(t);
  const { state } = await router({ action: "status" });
  for (const change of [{ backend_id: "unregistered" }, { host_id: "peer" }, { endpoint: "http://localhost:8788" },
    { locality: "remote" }, { provider: "ollama" }, { model_id: "other" }, { enabled: false },
    { tags: ["local-adapter"] }, { metadata: { local_adapter_registration_path: "/adapter" } },
    { heartbeat_at: "invalid" }, { heartbeat_at: new Date(Date.now() + 60000).toISOString() }]) {
    await assert.rejects(heartbeat("once", async args => {
      assert.deepEqual(args, { action: "status" });
      return { state: { ...state, backends: [{ ...base, ...change }] } };
    }, get));
  }
  for (const invalid of [{ ...state, enabled: false }, { ...state, backends: [base, base] }]) {
    await assert.rejects(heartbeat("once", async () => ({ state: invalid }), get));
  }
  assert.equal(calls.length, 1);
});

test("reconcile dropped reply without repeating a write, refuse unchanged readback", async t => {
  const { router, get, calls } = fixture(t);
  const lost = async args => {
    const response = await router(args);
    if (args.action === "heartbeat") throw new Error("disconnected");
    return response;
  };
  assert.equal((await heartbeat("once", lost, get)).refreshed, true);
  assert.deepEqual(calls.map(item => item.action), ["status", "heartbeat", "status"]);
  const stale = fixture(t);
  const noWrite = async args => args.action === "heartbeat" ? {} : stale.router(args);
  await assert.rejects(heartbeat("once", noWrite, get), /heartbeat_unconfirmed/);
});

test("300 second interval, no keepalive, fixed one-shot command", () => {
  const plist = launchAgent();
  assert.equal(plist.Label, "com.master-mold.m4.mlx-heartbeat");
  assert.equal(plist.StartInterval, 300);
  assert.equal(plist.KeepAlive, undefined);
  assert.equal(plist.ProgramArguments.at(-1), "once");
});

test("write confirmation fails if the registry or another heartbeat changed", async t => {
  const { router, get } = fixture(t);
  let sent = false;
  const diverged = async args => {
    const reply = await router(args);
    if (args.action === "heartbeat") sent = true;
    else if (sent) reply.state.backends.find(row => row.backend_id === "adapter").heartbeat_at = new Date().toISOString();
    return reply;
  };
  await assert.rejects(heartbeat("once", diverged, get), /router_changed/);
});
