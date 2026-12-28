#!/usr/bin/env node
// Reuse the existing daily MASTER-MOLD office. Its task.list predates source
// filtering, so read only this queue from SQLite, and perform every write via MCP.
import { spawnSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOffload, requireThat } from "./studio_offload.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const MODEL = "mlx-community/Qwen3.6-35B-A3B-4bit";
const REVISION = "38740b847e4cb78f352aba30aa41c76e08e6eb46";

function readTask(database, { task_id, status }) {
  requireThat(task_id ? !status : status === "pending");
  const Database = require("better-sqlite3");
  const db = new Database(database, { readonly: true, fileMustExist: true, timeout: 1000 });
  try {
    db.pragma("query_only = ON");
    const condition = task_id ? "t.task_id = ?" : "t.status = ?";
    const row = db.prepare(`SELECT t.task_id, t.status, t.source, t.metadata_json, t.payload_json,
      t.max_attempts, t.attempt_count, t.last_worker_id, t.result_json, l.owner_id, l.lease_expires_at
      FROM tasks t LEFT JOIN task_leases l ON l.task_id = t.task_id
      WHERE t.source = 'm4-offload-v1' AND ${condition}
      ORDER BY t.created_at, t.task_id LIMIT 1`).get(task_id ?? status);
    if (!row) return null;
    return { ...row, metadata: JSON.parse(row.metadata_json), payload: JSON.parse(row.payload_json),
      result: JSON.parse(row.result_json), lease: { owner_id: row.owner_id, lease_expires_at: row.lease_expires_at } };
  } finally {
    db.close();
  }
}

function validProof(rank) {
  return Number.isSafeInteger(rank?.pid) && rank.pid > 1 && typeof rank.session === "string" &&
    /^[a-f0-9]{24}$/.test(rank.session) && Object.keys(rank).length === 2;
}

function ownsPort(pid) {
  const { status, stdout } = spawnSync("/usr/sbin/lsof",
    ["-nP", "-a", "-p", String(pid), "-iTCP:18764", "-sTCP:LISTEN", "-Fn"],
    { timeout: 2500, maxBuffer: 4096, encoding: "utf8" });
  return status === 0 && stdout.split("\n").includes("n127.0.0.1:18764");
}

export function createM4({ database = resolve(ROOT, "data/hub.sqlite"), home = homedir(), checkOwner = ownsPort } = {}) {
  const rankFile = resolve(home, ".local/state/m4-assist/cluster-rank.json");
  const snapshot = resolve(home, ".local/share/m4-assist/models", "models--" + MODEL.replace("/", "--"),
    "snapshots", REVISION);
  function rankProof(inventory) {
    requireThat(Array.isArray(inventory.data) && inventory.data.some(item => item?.id === snapshot), "wrong_model");
    const fd = openSync(rankFile, constants.O_NOFOLLOW | constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      requireThat(info.isFile() && info.uid === process.getuid() && !(info.mode & 0o022) &&
        info.size <= 4096, "unsafe_rank_file");
      const rank = JSON.parse(readFileSync(fd, "utf8"));
      const proof = { pid: rank.pid, session: rank.session };
      requireThat(rank.model === MODEL && rank.revision === REVISION && rank.rank === 0 && rank.size === 2 &&
        validProof(proof) && checkOwner(rank.pid), "invalid_rank");
      return proof;
    } finally {
      closeSync(fd);
    }
  }
  return createOffload({ readTask: filters => readTask(database, filters), rankProof, validProof });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await createM4().run(process.argv.slice(2));
}
