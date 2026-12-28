import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Storage } from "../dist/storage.js";
import { isRetiredGeminiGatewayBackend, probeLiteLlmProxyHealth, summarizeLiteLlmProxyMaintenance } from "../dist/litellm_proxy_probe.js";
import { healthLiteLlmProxy } from "../dist/tools/health.js";
import { kernelSummary } from "../dist/tools/kernel.js";
import { routeModelBackends } from "../dist/tools/model_router.js";
import { applyProviderBridgeDiagnosticsToSnapshot, buildProviderBridgeOnboardingSummary, resolveProviderBridgeDiagnostics } from "../dist/tools/provider_bridge.js";
import { buildOfficeGuiSnapshot } from "../dist/office_gui_snapshot.js";
import { applyRealtimeSignalsToOfficeSnapshot } from "../dist/transports/http.js";
import { buildLiteLlmRouterBackends } from "../scripts/litellm_router_bootstrap.mjs";

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gemini-retired-"));
  const bin = path.join(root, "bin"); fs.mkdirSync(bin);
  const marker = path.join(root, "curl-called");
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\nprintf called >> '${marker}'\nprintf '\\n000\\n'\nexit 7\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const env = { HOME: root, PATH: `${bin}:/usr/bin:/bin`, TRICHAT_GEMINI_API_ENABLED: "0", TRICHAT_LITELLM_CONFIG_PATH: root, TRICHAT_GEMINI_PROXY_ENDPOINT: "http://127.0.0.1:4000", GOOGLE_APPLICATION_CREDENTIALS: path.join(root, "fake-adc.json"), GEMINI_API_KEY: "fixture-key", TRICHAT_LITELLM_SUMMARY_LIVE_PROBE: "1", ...overrides };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(previous)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, bin, marker };
}

function storage(t, root) {
  const db = new Storage(path.join(root, "fixture.sqlite")); db.init();
  t.after(() => db.db.close());
  return db;
}

const oldVertex = { client_id: "gemini-cli", display_name: "Gemini CLI", status: "connected", connected: true, detail: "Old gateway health", metadata: { auth_mode: "vertex-ai-adc", adc_present: true, litellm_proxy: { healthy: true, endpoint: "http://127.0.0.1:4000" } } };

test("retired gateway ignores credentials and old live-probe flags without reading config or running curl", t => {
  const f = fixture(t);
  delete process.env.TRICHAT_GEMINI_API_ENABLED; // Unset is the normal retired default.
  // config_path is a directory: a YAML read would fail, independently of curl.
  const probe = probeLiteLlmProxyHealth({ config_path: f.root });
  assert.equal(probe.retired, true); assert.equal(probe.probed, false);
  assert.equal(probe.healthy, false);
  const health = healthLiteLlmProxy({ probe: () => { throw new Error("Must not probe"); } });
  assert.equal(health.status, "retired"); assert.equal(health.required, false);
  assert.equal(health.service_healthy, null);
  for (const field of ["endpoint", "checked_at", "error", "healthy_count", "unhealthy_count", "total_endpoint_count", "routing_strategy", "model_region_counts", "inventory_available", "health_http", "health_path"]) assert.ok(field in health, `Retain existing response field ${field}`);
  assert.deepEqual(summarizeLiteLlmProxyMaintenance(probe), { action: "litellm.proxy.retired", attention: [] });
  assert.equal(fs.existsSync(f.marker), false);
});

test("explicit legacy selection retains required-service failures", t => {
  const f = fixture(t, { TRICHAT_GEMINI_API_ENABLED: "1", TRICHAT_LITELLM_CONFIG_PATH: "/nonexistent/fixture.yaml" });
  const probe = probeLiteLlmProxyHealth();
  assert.equal(probe.required, true); assert.equal(probe.retired, false);
  assert.equal(probe.healthy, false); assert.equal(fs.readFileSync(f.marker, "utf8"), "calledcalled");
  const health = healthLiteLlmProxy({ probe: () => probe });
  assert.equal(health.status, "down"); assert.equal(health.ok, false);
  assert.match(summarizeLiteLlmProxyMaintenance(probe).attention[0], /^litellm_proxy.down:/);
});

test("kernel summary overrides persisted gateway success with retirement and leaves local Gemma available", t => {
  const f = fixture(t); const db = storage(t, f.root);
  const backends = buildLiteLlmRouterBackends().map(b => ({ ...b, capabilities: { ...b.capabilities, probe_healthy: true, probe_model_known: true }, updated_at: new Date().toISOString() }));
  db.setModelRouterState({ enabled: true, strategy: "balanced", default_backend_id: "gemma-local-12b", backends });
  db.setAutonomyMaintainState({ enabled: false, interval_seconds: 120, learning_review_interval_seconds: 300, eval_interval_seconds: 21600, minimum_eval_score: 75, provider_bridge_diagnostics: [oldVertex] });
  const summary = kernelSummary(db, {});
  assert.equal(summary.model_infrastructure.litellm_proxy.status, "retired");
  assert.equal(summary.model_infrastructure.litellm_proxy.healthy, null);
  assert.equal(summary.model_infrastructure.litellm_proxy.probed, false);
  assert.equal(summary.model_infrastructure.gemma_local.available, true);
  assert.equal(summary.provider_bridge.connected_count, 0);
  assert.equal(summary.provider_bridge.configured_count, 1);
  assert.equal(summary.setup_diagnostics.provider_bridge.connected_count, 0);
  assert.equal(summary.provider_bridge.diagnostics[0].connected, false);
  assert.match(summary.provider_bridge.diagnostics[0].detail, /unverified/);
  assert.equal(db.getAutonomyMaintainState().provider_bridge_diagnostics[0].status, "connected", "Keep historical evidence unchanged");
  assert.equal(fs.existsSync(f.marker), false);
});

test("retired Gemini API routes cannot be selected at any endpoint while Gemma, CLI and other Google models remain eligible", t => {
  const f = fixture(t); const db = storage(t, f.root);
  const backends = buildLiteLlmRouterBackends();
  backends.push({ ...backends[0], backend_id: "direct-gemini-api", endpoint: "https://example.invalid/google", metadata: {} });
  backends.push({ ...backends[0], backend_id: "qualified-gemini-api", model_id: "models/gemini-2.5-pro", endpoint: "https://example.invalid/google", metadata: {} });
  backends.push({ ...backends[0], backend_id: "gemini-without-endpoint", endpoint: null, metadata: {} });
  backends.push({ ...backends[0], backend_id: "unrelated-google", model_id: "text-embedding-005", endpoint: "https://example.invalid/google", metadata: {} });
  backends.push({ ...backends[0], backend_id: "bridge-gemini-cli", model_id: "gemini-cli", endpoint: null, metadata: { bridge_agent_id: "gemini", bridge_client_id: "gemini-cli" } });
  backends.push({ ...backends.at(-1), backend_id: "bridge-gemini-cli-model", model_id: "gemini-2.5-pro" });
  db.setModelRouterState({ enabled: true, strategy: "balanced", default_backend_id: "gemma-local-12b", backends });
  for (const id of ["gemini-2.5-pro", "gemini-2.5-flash", "direct-gemini-api", "qualified-gemini-api", "gemini-without-endpoint"]) {
    assert.equal(routeModelBackends(db, { required_backend_ids: [id] }).selected_backend, null);
  }
  for (const id of ["gemma-local-12b", "gemma-local-4b", "unrelated-google", "bridge-gemini-cli", "bridge-gemini-cli-model"]) {
    assert.equal(isRetiredGeminiGatewayBackend(backends.find(b => b.backend_id === id)), false);
    assert.equal(routeModelBackends(db, { required_backend_ids: [id] }).selected_backend?.backend_id, id);
  }
  assert.equal(db.getModelRouterState().backends.length, backends.length, "No persisted route deletion");
  process.env.TRICHAT_GEMINI_API_ENABLED = "1";
  assert.equal(routeModelBackends(db, { required_backend_ids: ["direct-gemini-api"] }).selected_backend?.backend_id, "direct-gemini-api", "Only explicit opt-in restores the API route");
});

test("fresh old Vertex diagnostics cannot authorize CLI routing or onboarding", t => {
  fixture(t);
  const candidate = { client_id: "gemini-cli", eligible: true, reason: null, backend: { metadata: { auth_mode: "cli-login" } } };
  const result = applyProviderBridgeDiagnosticsToSnapshot({ outbound_council_agents: [{ client_id: "gemini-cli" }], router_backend_candidates: [candidate] }, { diagnostics: [oldVertex], stale: false, cached: true });
  assert.equal(result.outbound_council_agents[0].runtime_ready, false);
  assert.equal(result.eligible_router_backends.length, 0);
  assert.match(result.router_backend_candidates[0].reason, /retired/);
  assert.equal(result.router_backend_candidates[0].backend.metadata.auth_mode, "cli-login");
  const onboarding = buildProviderBridgeOnboardingSummary({ clients: [{ client_id: "gemini-cli", display_name: "Gemini CLI", binary_present: true, installed: true, install_mode: "auto", outbound_bridge_ready: true }], diagnostics: [oldVertex], diagnostics_stale: false });
  assert.equal(onboarding.ready_count, 0);
  assert.equal(onboarding.entries[0].runtime_ready, false);
});

test("both office render paths reject old Vertex success as proof of IDE or CLI readiness", t => {
  fixture(t);
  const raw = { roster: { active_agent_ids: ["gemini"], agents: [{ agent_id: "gemini", display_name: "Gemini" }] }, provider_bridge: { diagnostics: { diagnostics: [oldVertex] } } };
  const gui = buildOfficeGuiSnapshot(raw, { theme: "dark" });
  const gemini = gui.agents.find(a => a.agent.agent_id === "gemini");
  assert.equal(gemini.state, "sleeping"); assert.match(gemini.activity, /unverified/);
  const live = applyRealtimeSignalsToOfficeSnapshot({ agents: [{ agent: { agent_id: "gemini" } }] }, { generatedAt: new Date().toISOString(), diagnostics: [oldVertex] });
  assert.equal(live.agents[0].state, "sleeping"); assert.match(live.agents[0].activity, /unverified/);
  assert.equal(live.summary.provider_bridge.connected_count, 0);
});

test("Gemini CLI diagnostics do not inspect or probe the retired gateway even with old ADC selectors", t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, ".gemini"));
  fs.writeFileSync(path.join(f.root, ".gemini/settings.json"), JSON.stringify({ mcpServers: { "master-mold": { command: "node", args: ["fixture.mjs"] } } }));
  fs.writeFileSync(path.join(f.bin, "gemini"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const result = resolveProviderBridgeDiagnostics({ workspace_root: f.root, bypass_cache: true, probe_timeout_ms: 100 });
  const gemini = result.diagnostics.find(d => d.client_id === "gemini-cli");
  assert.notEqual(gemini.status, "connected");
  assert.match(gemini.notes.join(" "), /retired/);
  assert.equal(fs.existsSync(f.marker), false);
});

test("legacy apply/install/doctor commands cannot reactivate or probe the gateway by default", t => {
  const f = fixture(t); const dbPath = path.join(f.root, "must-not-exist.sqlite");
  const bootstrap = spawnSync(process.execPath, ["scripts/litellm_router_bootstrap.mjs", "--apply", "--db-path", dbPath], { encoding: "utf8" });
  assert.notEqual(bootstrap.status, 0); assert.match(bootstrap.stderr, /retired/);
  assert.equal(fs.existsSync(dbPath), false);
  const installer = spawnSync("bash", ["scripts/gemini_litellm_install.sh", "--project-id", "fixture-project"], { encoding: "utf8" });
  assert.notEqual(installer.status, 0); assert.match(installer.stderr, /retired/);
  const doctor = spawnSync("bash", ["scripts/gemini_litellm_doctor.sh"], { encoding: "utf8" });
  assert.equal(doctor.status, 0); assert.equal(JSON.parse(doctor.stdout).status, "retired");
  assert.equal(fs.existsSync(f.marker), false);
});
