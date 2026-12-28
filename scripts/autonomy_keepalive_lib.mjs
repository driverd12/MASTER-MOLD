#!/usr/bin/env node
import crypto from "node:crypto";
import {
  acquireRunnerSingletonLock,
  callTool,
  parseBoolean,
  parseIntValue,
  waitForHttpReady,
} from "./mcp_runner_support.mjs";

const SOURCE_CLIENT = "autonomy.keepalive.launchd";
const LOCK_NAME = "autonomy-keepalive-runner";
const KEEPALIVE_TEMPFAIL_EXIT_CODE = 75;

function resolveKeepaliveLockName(env) {
  const dbPath = String(env.ANAMNESIS_HUB_DB_PATH || "").trim();
  if (!dbPath || /\/data\/hub\.sqlite$/.test(dbPath)) {
    return LOCK_NAME;
  }
  const digest = crypto.createHash("sha256").update(dbPath).digest("hex").slice(0, 12);
  return `${LOCK_NAME}-${digest}`;
}

export function resolveKeepaliveTransport(env) {
  const preferred = String(
    env.AUTONOMY_BOOTSTRAP_TRANSPORT || env.TRICHAT_RING_LEADER_TRANSPORT || ""
  ).trim();
  if (preferred) {
    return preferred;
  }
  return String(env.MCP_HTTP_BEARER_TOKEN || "").trim() ? "http" : "stdio";
}

export function buildKeepaliveArgs({ env, now, pid, runtimeConfig }) {
  return {
    interval_seconds: parseIntValue(env.AUTONOMY_KEEPALIVE_INTERVAL_SECONDS, 120, 5, 3600),
    learning_review_interval_seconds: parseIntValue(
      env.AUTONOMY_LEARNING_REVIEW_INTERVAL_SECONDS,
      300,
      60,
      604800
    ),
    eval_interval_seconds: parseIntValue(env.AUTONOMY_EVAL_INTERVAL_SECONDS, 21600, 300, 604800),
    bootstrap_run_immediately: parseBoolean(env.AUTONOMY_BOOTSTRAP_RUN_IMMEDIATELY, false),
    autostart_ring_leader: false,
    ensure_bootstrap: false,
    start_goal_autorun_daemon: false,
    maintain_tmux_controller: false,
    start_runtime_workers: false,
    run_task_recovery: false,
    run_goal_hygiene: false,
    start_task_auto_retry_daemon: false,
    enable_self_drive: false,
    run_optimizer_if_due: false,
    run_eval_if_due: true,
    eval_suite_id: "autonomy.control-plane",
    minimum_eval_score: 75,
    refresh_learning_summary: true,
    publish_runtime_event: true,
    // The shared runtime owns the operator's settings. Never expand its scope
    // with this runner's historical bootstrap/autorun defaults.
    ...runtimeConfig,
    action: "run",
    mutation: {
      idempotency_key: `autonomy-maintain-run-${now}-${pid}`,
      side_effect_fingerprint: `autonomy-maintain-run-${now}-${pid}`,
    },
    source_client: SOURCE_CLIENT,
  };
}

function buildRetryableKeepaliveFailure({ reason, transport, singletonLock, ...rest }) {
  return {
    ok: false,
    retryable: true,
    exit_code: KEEPALIVE_TEMPFAIL_EXIT_CODE,
    reason,
    source_client: SOURCE_CLIENT,
    transport,
    singleton_lock: singletonLock,
    ...rest,
  };
}

function isRetryableTransportError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /timed out|ECONNREFUSED|ECONNRESET|connection closed|socket hang up|fetch failed|UND_ERR|EPIPE/i.test(
    message
  );
}

function isMutationInProgressError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /mutation key is already in progress/i.test(message);
}

function shouldNormalizeAttentionResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result) || result.ok !== false) {
    return false;
  }
  const status = result.status;
  if (!status || typeof status !== "object" || Array.isArray(status)) {
    return false;
  }
  const bootstrap = status.bootstrap;
  const state = status.state;
  const runtime = status.runtime;
  const goalAutorun = status.goal_autorun_daemon;
  return (
    bootstrap &&
    typeof bootstrap === "object" &&
    bootstrap.self_start_ready === true &&
    state &&
    typeof state === "object" &&
    state.enabled === true &&
    runtime &&
    typeof runtime === "object" &&
    runtime.running === true &&
    goalAutorun &&
    typeof goalAutorun === "object" &&
    goalAutorun.running === true
  );
}

function normalizeKeepaliveResult(result) {
  if (!shouldNormalizeAttentionResult(result)) {
    return result;
  }
  return {
    ...result,
    ok: true,
    health_ok: false,
    attention_only: true,
  };
}

export async function runAutonomyKeepaliveOnce({
  repoRoot,
  transport,
  env,
  now,
  pid,
  callToolFn = callTool,
  waitForHttpReadyFn = waitForHttpReady,
  acquireLockFn = acquireRunnerSingletonLock,
}) {
  const lockTimeoutMs = parseIntValue(env.AUTONOMY_KEEPALIVE_SINGLETON_TIMEOUT_MS, 15000, 1000, 120000);
  const lockName = resolveKeepaliveLockName(env);
  if (transport === "http") {
    const ready = await waitForHttpReadyFn(repoRoot, {
      timeoutMs: parseIntValue(env.AUTONOMY_KEEPALIVE_HTTP_READY_TIMEOUT_MS, 20000, 1000, 120000),
      intervalMs: 500,
    });
    if (!ready) {
      return buildRetryableKeepaliveFailure({
        reason: "http_not_ready",
        transport,
        singletonLock: {
          name: lockName,
          acquired: false,
          timeout_ms: lockTimeoutMs,
        },
      });
    }
  }

  const lock = await acquireLockFn(repoRoot, lockName, lockTimeoutMs);
  if (!lock?.ok) {
    return {
      ok: true,
      skipped: true,
      reason: "singleton_locked",
      source_client: SOURCE_CLIENT,
      transport,
      singleton_lock: {
        name: lockName,
        acquired: false,
        timeout_ms: lockTimeoutMs,
      },
    };
  }

  const release = typeof lock.release === "function" ? lock.release : () => {};
  try {
    let result;
    try {
      const status = await Promise.resolve(callToolFn(repoRoot, {
        tool: "autonomy.maintain", args: { action: "status", fast: true }, transport,
      }));
      const runtimeConfig = status?.runtime?.config;
      if (!runtimeConfig || typeof runtimeConfig !== "object" || Array.isArray(runtimeConfig)) {
        return { ok: false, retryable: true, exit_code: KEEPALIVE_TEMPFAIL_EXIT_CODE, reason: "maintenance_config_unavailable" };
      }
      if (status?.state?.enabled !== true) {
        return { ok: true, skipped: true, reason: "maintenance_disabled", source_client: SOURCE_CLIENT };
      }
      const args = buildKeepaliveArgs({ env, now, pid, runtimeConfig });
      result = await Promise.resolve(
        callToolFn(repoRoot, {
          tool: "autonomy.maintain",
          args,
          transport,
        })
      );
    } catch (error) {
      if (isMutationInProgressError(error)) {
        result = {
          ok: true,
          skipped: true,
          reason: "mutation_in_progress",
          source_client: SOURCE_CLIENT,
          transport,
        };
      } else if (transport !== "http" || !isRetryableTransportError(error)) {
        throw error;
      } else {
        // A second stdio server would compete with the authoritative HTTP daemon for
        // the same SQLite state. Let launchd retry the next scheduled HTTP cycle.
        result = buildRetryableKeepaliveFailure({
          reason: "http_call_failed",
          transport,
          singletonLock: {
            name: lockName,
            acquired: true,
            timeout_ms: lockTimeoutMs,
          },
        });
      }
    }

    return normalizeKeepaliveResult(result);
  } finally {
    release();
  }
}
