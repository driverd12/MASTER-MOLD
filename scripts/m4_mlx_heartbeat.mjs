#!/usr/bin/env node
// One verified discovery heartbeat for the existing base MLX backend. Never
// configure a router, launch inference, or turn a cached result into a heartbeat.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const endpoint = "http://127.0.0.1:8788";
const model = "mlx-community/Qwen2.5-Coder-3B-Instruct-4bit";
const id = "mlx-mlx-community-qwen2-5-coder-3b-instruct-4bit";
// The office expires heartbeats at 600 s. Allow 30 s of scheduling jitter.
const dueAfterMs = 270_000;

class Refusal extends Error {}
function ensure(value, code) {
  if (!value) throw new Refusal(code);
}

async function get(path, fetchImpl) {
  const res = await fetchImpl(endpoint + path, { method: "GET", redirect: "error",
    cache: "no-store", signal: AbortSignal.timeout(3000) });
  ensure(res.status === 200, "mlx_unavailable");
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    ensure(size <= 32768, "oversized_reply");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function registration(state) {
  ensure(state?.enabled === true && Array.isArray(state.backends), "router_disabled");
  const matches = state.backends.filter(row => row.backend_id === id);
  const row = matches[0];
  ensure(matches.length === 1 && row.enabled === true && row.model_id === model &&
    row.provider === "mlx" && row.host_id === "local" && row.locality === "local" &&
    row.endpoint === endpoint && Array.isArray(row.tags) &&
    !row.tags.some(tag => /adapter|lora/i.test(tag)) && !row.metadata?.local_adapter_registration_path &&
    !row.metadata?.local_adapter_active_provider && !row.metadata?.adapter_path, "registration_mismatch");
  const stamp = Date.parse(row.heartbeat_at);
  ensure(typeof row.heartbeat_at === "string" && Number.isFinite(stamp) && stamp <= Date.now(), "invalid_heartbeat");
  return stamp;
}

// The legacy store refreshes every updated_at during serialization. Compare
// every other field, including the heartbeats of all unrelated backends.
function unchangedFields({ updated_at, backends, ...other }) {
  return { ...other, backends: backends.map(({ updated_at, heartbeat_at, ...row }) =>
    row.backend_id === id ? row : { ...row, heartbeat_at }) };
}

export async function heartbeat(action, router, fetchImpl = fetch) {
  ensure(action === "check" || action === "once", "invalid_action");
  ensure((await get("/health", fetchImpl))?.status === "ok", "unhealthy_mlx");
  const list = await get("/v1/models", fetchImpl);
  ensure(Array.isArray(list?.data) && list.data.filter(row => row?.id === model).length === 1, "missing_model");
  const before = (await router({ action: "status" })).state;
  const stamp = registration(before);
  const age = Date.now() - stamp;
  const due = age >= dueAfterMs;
  const result = { ok: true, backend_id: id, previous_age_seconds: Math.floor(age / 1000), due, refreshed: false };
  if (action === "check" || !due) return result;
  const started = Date.now();
  const args = { action: "heartbeat", backend_id: id };
  const mutation = { idempotency_key: "m4-mlx-heartbeat/" + randomUUID(),
    side_effect_fingerprint: createHash("sha256").update(JSON.stringify(args)).digest("hex") };
  // A lost reply is reconciled by one readback, never a second write.
  try { await router({ ...args, mutation }); } catch {}
  let after;
  try { after = (await router({ action: "status" })).state; }
  catch { throw new Refusal("heartbeat_unconfirmed"); }
  const observed = registration(after);
  ensure(observed >= started && observed > stamp, "heartbeat_unconfirmed");
  ensure(isDeepStrictEqual(unchangedFields(before), unchangedFields(after)), "router_changed");
  return { ...result, refreshed: true, heartbeat_at: new Date(observed).toISOString() };
}

export function launchAgent() {
  return { Label: "com.master-mold.m4.mlx-heartbeat", ProgramArguments: [process.execPath,
    fileURLToPath(import.meta.url), "once"], WorkingDirectory: root, StartInterval: 300,
    RunAtLoad: true, ProcessType: "Background", Umask: 0o077,
    StandardErrorPath: resolve(root, "data/imprint/m4-mlx-heartbeat.log") };
}

async function run(action) {
  if (action === "launch-agent") return launchAgent();
  ensure(action === "check" || action === "once", "use_check_once_or_launch-agent");
  return withLocalTool("m4-mlx-heartbeat", "model.router", call => heartbeat(action, call));
}

export async function withLocalTool(clientName, tool, operation, timeout = 4000) {
  const fd = openSync(resolve(root, "data/imprint/http_bearer_token"),
    constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
  let token;
  try {
    const info = fstatSync(fd);
    ensure(info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077) &&
      info.size <= 4096, "unsafe_office_token");
    token = readFileSync(fd, "utf8").trim();
    ensure(token.length >= 32, "missing_office_token");
  } finally { closeSync(fd); }
  const client = new Client({ name: clientName, version: "1" });
  const signal = AbortSignal.timeout(8000 + 3 * timeout);
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:8787/"), {
    requestInit: { headers: { Origin: "http://127.0.0.1", Authorization: "Bearer " + token } },
    fetch: (url, init = {}) => fetch(url, { ...init, redirect: "error",
      signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal }),
  });
  try {
    await client.connect(transport);
    return await operation(async args => {
      const reply = await client.callTool({ name: tool, arguments: args }, undefined, { timeout });
      ensure(!reply.isError, "office_tool_unavailable");
      return JSON.parse(reply.content[0].text);
    });
  } finally {
    if (transport.sessionId) await transport.terminateSession().catch(() => {});
    await client.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensure(process.argv.length === 3 && !process.env.SSH_ORIGINAL_COMMAND, "invalid_arguments");
    console.log(JSON.stringify(await run(process.argv[2])));
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : "mlx_heartbeat_unavailable");
    process.exitCode = 1;
  }
}
