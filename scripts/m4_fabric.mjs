#!/usr/bin/env node
// Poll only an existing, approved worker from the coordinator. Never enroll or change permissions.
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withLocalTool } from "./m4_mlx_heartbeat.mjs";

const host = "worker-a";
const destination = "operator@Worker-A.local";
const workspace = "/Users/operator/Documents/Playground/Agentic Playground/MASTER-MOLD";
const root = fileURLToPath(new URL("../", import.meta.url));
class Refusal extends Error {}
function check(ok, code) { if (!ok) throw new Refusal(code); }

function registration(state) {
  const matches = state?.hosts?.filter(row => row.host_id === host);
  const row = matches?.[0], access = row?.metadata?.remote_access;
  check(state?.enabled === true && matches?.length === 1 && row.enabled === true &&
    row.transport === "ssh" && row.ssh_destination === destination && row.workspace_root === workspace &&
    access?.status === "approved" && access.approved_at && !access.rejected_at &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(access.device_fingerprint), "registration_mismatch");
  return row;
}

// Send constant code over stdin. No office token, operator commands or enrollment secrets cross SSH.
async function remote() {
  const { execFileSync } = await import("node:child_process");
  const read = (bin, ...args) => execFileSync(bin, args, { encoding: "utf8", timeout: 2500 }).trim();
  const uuid = read("/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice")
    .match(/"IOPlatformUUID"\s*=\s*"([a-fA-F0-9-]+)"/)?.[1];
  const res = await fetch("http://127.0.0.1:8787/health", { redirect: "error", signal: AbortSignal.timeout(3000) });
  const office = await res.json();
  if (!res.ok || office.ok !== true || office.server !== "master-mold" || office.status !== "ok") process.exit(2);
  const { captureLocalHostProfile } = await import("./dist/local_host_profile.js");
  const profile = captureLocalHostProfile({ workspace_root: process.cwd() });
  console.log(JSON.stringify({ profile, uuid, cwd: process.cwd(), user: read("/usr/bin/id", "-un"),
    hostname: read("/usr/sbin/scutil", "--get", "LocalHostName"), officeTime: office.ts }));
}

function probe() {
  const proc = spawnSync("/usr/bin/ssh", ["-T", "-S", "none", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
    "-oForwardAgent=no", "-oClearAllForwardings=yes", "-oConnectTimeout=5", "-oHostKeyAlias=worker-a.local",
    "-oUserKnownHostsFile=~/.ssh/known_hosts_macbook_peer", "-oGlobalKnownHostsFile=/dev/null", "--", destination,
    "cd '" + workspace + "' && exec /opt/homebrew/opt/node@22/bin/node --input-type=module"],
  { input: "(" + remote.toString() + ")();", timeout: 13000, killSignal: "SIGKILL", maxBuffer: 32768, encoding: "utf8" });
  check(proc.status === 0 && !proc.error, "worker_unreachable");
  return JSON.parse(proc.stdout);
}

export async function verifyWorker(action, call, sample = probe) {
  check(["check", "once"].includes(action), "invalid_action");
  const read = async () => registration((await call({action: "status"})).state);
  const previous = await read();
  const started = Date.now();
  const data = await sample();
  const now = Date.now(), p = data.profile;
  check(data.user === "operator" && data.hostname === "Worker-A" && data.cwd === workspace &&
    data.uuid?.toLowerCase() === previous.metadata.remote_access.device_fingerprint.toLowerCase() &&
    p.platform === "darwin" && p.arch === "arm64" && p.gpu_model === "Apple M4 Max" &&
    p.cpu_count === 16 && p.gpu_core_count === 40 && p.memory_total_gb === 48, "worker_mismatch");
  check([p.generated_at, data.officeTime].every(t => Math.abs(now - Date.parse(t)) < 30000) &&
    Date.parse(previous.telemetry.heartbeat_at || "1970-01-01") < now &&
    ["healthy", "degraded", "offline"].includes(p.health_state) &&
    ["nominal", "fair", "serious", "critical"].includes(p.thermal_pressure) &&
    ["normal", "warning", "critical"].includes(p.memory_pressure), "invalid_profile");
  const telemetry = { heartbeat_at: new Date(now).toISOString(), health_state: p.health_state,
    latency_ms: now - started, cpu_utilization: p.cpu_utilization, ram_available_gb: p.memory_available_gb,
    ram_total_gb: p.memory_total_gb, swap_used_gb: p.swap_used_gb, disk_free_gb: p.disk_free_gb,
    gpu_memory_available_gb: p.gpu_memory_available_gb, gpu_memory_total_gb: p.gpu_memory_total_gb,
    thermal_pressure: p.thermal_pressure };
  check([telemetry.latency_ms, p.cpu_utilization, p.memory_available_gb, p.swap_used_gb, p.disk_free_gb,
    p.gpu_memory_available_gb, p.gpu_memory_total_gb].every(n => Number.isFinite(n) && n >= 0) &&
    p.cpu_utilization <= 1 && p.memory_available_gb <= 48 && p.gpu_memory_total_gb === 48 &&
    p.gpu_memory_available_gb <= 48, "invalid_telemetry");
  const result = { host_id: host, refreshed: false, telemetry };
  if (action === "check") return result;
  const args = { action: "heartbeat", host_id: host, telemetry, source_agent: "m4-fabric" };
  const mutation = { idempotency_key: "m4-fabric/" + randomUUID(),
    side_effect_fingerprint: createHash("sha256").update(JSON.stringify(args)).digest("hex") };
  try { await call({ ...args, mutation }); } catch { /* lost response, read once */ }
  const observed = await read();
  check(observed.metadata.remote_access.device_fingerprint === previous.metadata.remote_access.device_fingerprint &&
    Object.entries(telemetry).every(([key, value]) => observed.telemetry[key] === value), "heartbeat_unconfirmed");
  return { ...result, refreshed: true };
}

export function launchAgent() {
  return { Label: "com.master-mold.m4.fabric-health", ProgramArguments: [process.execPath,
    fileURLToPath(import.meta.url), "once"], WorkingDirectory: root, StartInterval: 180,
    RunAtLoad: true, ProcessType: "Background", Umask: 0o077 };
}

const journal = resolve(root, "data/imprint/m4-fabric-samples.json");
function samples(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const info = fstatSync(fd);
    check(info.isFile() && info.nlink === 1 && info.uid === process.getuid() &&
      !(info.mode & 0o077) && info.size <= 256 * 1024, "unsafe_sample_history");
    const rows = JSON.parse(readFileSync(fd, "utf8"));
    check(Array.isArray(rows) && rows.length <= 480, "invalid_sample_history");
    return rows;
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

function metrics(raw) {
  const value = n => Number.isFinite(n) && n >= 0 ? n : null;
  return { state: ["healthy", "degraded", "offline"].includes(raw?.health_state) ?
    raw.health_state : "unknown", available_gb: value(raw?.ram_available_gb), swap_gb: value(raw?.swap_used_gb) };
}

export function recordSample(local, result, path = journal, now = Date.now()) {
  const next = samples(path).slice(-479);
  next.push({ at: now, local: metrics(local), m4: metrics(result?.refreshed ? result.telemetry : null),
    confirmed: result?.refreshed === true });
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
  renameSync(tmp, path);
}

export function history(path = journal, now = Date.now()) {
  const rows = samples(path);
  const summary = key => {
    const valid = rows.map(row => metrics({ health_state: row[key].state,
      ram_available_gb: row[key].available_gb, swap_used_gb: row[key].swap_gb }));
    const available = valid.map(row => row.available_gb).filter(Number.isFinite);
    const swap = valid.map(row => row.swap_gb).filter(Number.isFinite);
    return { last: valid.at(-1) ?? null, min_available_gb: available.length ? Math.min(...available) : null,
      max_swap_gb: swap.length ? Math.max(...swap) : null,
      unhealthy: valid.filter(row => ["degraded", "offline"].includes(row.state)).length,
      unknown: valid.filter(row => row.state === "unknown").length };
  };
  const last = rows.at(-1)?.at;
  return { count: rows.length, first_at: rows.length ? new Date(rows[0].at).toISOString() : null,
    last_at: last ? new Date(last).toISOString() : null, stale: !last || now - last > 270000 || last > now,
    gaps: rows.filter((row, i) => (rows[i+1]?.at ?? now) - row.at > 270000).length,
    unconfirmed: rows.filter(row => !row.confirmed).length, local: summary("local"), m4: summary("m4") };
}

async function run(action) {
  if (action === "launch-agent") return launchAgent();
  if (action === "history") return history();
  let local, result;
  try {
    result = await withLocalTool("m4-fabric-health", "worker.fabric", call =>
      verifyWorker(action, async args => {
        const response = await call(args);
        if (args.action === "status") {
          local = response.state?.hosts?.find(h => h.transport === "local" && h.host_id === "local")?.telemetry;
        }
        return response;
      }), 15000);
    return result;
  } finally {
    if (action === "once") recordSample(local, result);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const action = process.argv[2];
    check(process.argv.length === 3 && !process.env.SSH_ORIGINAL_COMMAND, "invalid_arguments");
    console.log(JSON.stringify(await run(action)));
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : "fabric_check_unavailable");
    process.exitCode = 1;
  }
}
