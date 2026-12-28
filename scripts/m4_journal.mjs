// Private M2 receipt index. The only payloads written here are hashes,
// timestamps, checked identifiers, outcome labels and model provenance.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validate } from "./studio_offload.mjs";

const require = createRequire(import.meta.url);
const DIRECTORY = resolve(homedir(), ".local/state/fleet-mold");
const READ_MS = 5000;
const PASS_MS = 11_000;
const THREAD = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const MODEL = "mlx-community/Qwen3.6-35B-A3B-4bit";
const REVISION = "38740b847e4cb78f352aba30aa41c76e08e6eb46";
const REMOTE = ["pending", "running", "completed", "failed", "cancelled", "lease_expired", "not_found"];
const TERMINAL = ["completed", "failed", "cancelled", "lease_expired"];
const sha = value => createHash("sha256").update(value).digest("hex");
const now = () => new Date().toISOString();

function check(value) {
  if (!value) throw new Error("invalid_receipt_journal");
}

function store(directory, readonly) {
  if (!readonly) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const dir = lstatSync(directory, { throwIfNoEntry: false });
  if (!dir && readonly) return null;
  check(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o077));
  const file = resolve(directory, "receipts.sqlite3");
  if (readonly && !lstatSync(file, { throwIfNoEntry: false })) return null;
  const fd = openSync(file, constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (readonly ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT), 0o600);
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.nlink === 1 && info.uid === process.getuid() && !(info.mode & 0o077));
  } finally { closeSync(fd); }
  const Database = require("better-sqlite3");
  const db = new Database(file, { readonly, fileMustExist: true, timeout: 100 });
  try {
    if (!readonly) db.exec(`
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY, thread TEXT NOT NULL, kind TEXT NOT NULL, input_sha256 TEXT NOT NULL,
        submitted_at TEXT NOT NULL, observed_at TEXT, status TEXT NOT NULL DEFAULT 'unknown',
        remote_status TEXT, confirmed_at TEXT, evidence TEXT,
        generation INTEGER NOT NULL DEFAULT 0, reconcile INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS receipts_thread ON receipts(thread, submitted_at DESC);
      CREATE INDEX IF NOT EXISTS receipts_recovery_queue
        ON receipts(thread, COALESCE(observed_at,submitted_at), generation) WHERE reconcile=1;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function start(db, thread, request) {
  const digest = sha(JSON.stringify(["m4-offload-v1", request.kind, request.text]));
  // Commit before allowing SSH to leave this machine. UUIDs are globally
  // unique, so a different thread cannot silently adopt an existing receipt.
  const inserted = db.prepare(`INSERT INTO receipts(id,thread,kind,input_sha256,submitted_at)
    VALUES(?,?,?,?,?) ON CONFLICT(id) DO NOTHING`).run(request.id, thread, request.kind, digest, now());
  const row = db.prepare("SELECT * FROM receipts WHERE id=? AND thread=?").get(request.id, thread);
  check(row && row.input_sha256 === digest && row.kind === request.kind);
  return { row, replay: inserted.changes === 0 };
}

function stale(row) {
  const age = Date.now() - Date.parse(row.submitted_at);
  return !Number.isFinite(age) || age < 0 || age > 86_400_000 ||
    (row.observed_at !== null && !(Date.parse(row.observed_at) <= Date.now()));
}

function evidence({ model, revision, rank, output_sha256 }) {
  check(model === MODEL && revision === REVISION && Number.isSafeInteger(rank?.pid) &&
    rank.pid > 1 && typeof rank.session === "string" && /^[a-f0-9]{24}$/.test(rank.session) &&
    typeof output_sha256 === "string" && DIGEST.test(output_sha256));
  return { model, revision, rank: { pid: rank.pid, session: rank.session }, output_sha256 };
}

function summary(row, verified = false, newly_confirmed = false) {
  validate({ version: 1, op: "status", id: row.id });
  check(DIGEST.test(row.input_sha256) && ["handoff", "review", "summarize"].includes(row.kind));
  const status = stale(row) ? "stale" : row.status;
  check([...REMOTE, "unknown", "conflict", "stale"].includes(status));
  const { id, kind, input_sha256, submitted_at, observed_at, confirmed_at } = row;
  const result = { id, kind, input_sha256, submitted_at, observed_at, confirmed_at,
    status, verified: false, newly_confirmed: false };
  if (status === "completed") {
    if (row.evidence && confirmed_at) {
      Object.assign(result, evidence(JSON.parse(row.evidence)), { verified, newly_confirmed });
    } else {
      // A status acknowledgement has no rank or result proof.
      result.status = "unknown";
    }
  }
  return result;
}

function observe(db, row, request, transport, timeout) {
  const prior = summary(row);
  if (["stale", "conflict"].includes(prior.status)) {
    // Preserve evidence and the original identity for explicit inspection. An
    // expired row must not consume a slot in every subsequent recovery pass.
    if (row.reconcile) db.prepare(`UPDATE receipts SET reconcile=0,generation=generation+1
      WHERE id=? AND thread=? AND kind=? AND input_sha256=? AND submitted_at=? AND generation=?`)
      .run(row.id, row.thread, row.kind, row.input_sha256, row.submitted_at, row.generation);
    return { receipt: prior };
  }
  let reply;
  let status = "unknown";
  let proof;
  try {
    reply = transport(request, timeout);
    check(reply.version === 1 && reply.id === row.id && REMOTE.includes(reply.status));
    if (reply.status !== "not_found") {
      check(reply.kind === row.kind && reply.input_sha256 === row.input_sha256);
    }
    if (TERMINAL.includes(row.remote_status)) check(reply.status === row.remote_status);
    if (row.remote_status === "running") check(reply.status !== "pending");
    if (row.remote_status && row.remote_status !== "not_found") check(reply.status !== "not_found");
    if (reply.status === "completed" && request.op === "collect") {
      check(typeof reply.advisory === "string" && reply.advisory.trim());
      proof = evidence({ ...reply, output_sha256: sha(reply.advisory) });
      if (row.evidence) check(isDeepStrictEqual(proof, evidence(JSON.parse(row.evidence))));
    }
    status = reply.status;
  } catch (error) {
    reply = proof = undefined;
    if (["invalid_receipt_journal", "receipt_conflict", "invalid_receipt", "invalid_result"]
      .includes(error.message)) status = "conflict";
  }
  const observed_at = now();
  // Do not poll an ambiguous read on the next unattended pass. Explicit
  // recovery by UUID remains available. An unacknowledged submit gets one read.
  const reconcile = ["pending", "running"].includes(status) ||
    (status === "completed" && !proof && !row.evidence) ||
    (status === "unknown" && request.op === "submit");
  // A concurrent collect can race the original submission and see not_found
  // before the remote insert. Let only an authenticated, matching submit reply
  // supersede that missing observation, never a positive or terminal result.
  const accepted = request.op === "submit" && Boolean(reply) && status !== "not_found";
  const saved = db.prepare(`UPDATE receipts SET observed_at=?,status=?,remote_status=?,confirmed_at=?,
    evidence=?,generation=generation+1,reconcile=?
    WHERE id=? AND thread=? AND kind=? AND input_sha256=? AND submitted_at=?
      AND (generation=? OR (? AND status IN ('unknown','not_found')
        AND (remote_status IS NULL OR remote_status='not_found')
        AND evidence IS NULL AND confirmed_at IS NULL))
    RETURNING *`).get(observed_at, status, reply?.status ?? row.remote_status,
      proof ? observed_at : row.confirmed_at, proof ? JSON.stringify(proof) : row.evidence,
      Number(reconcile), row.id, row.thread, row.kind, row.input_sha256, row.submitted_at,
      row.generation, Number(accepted));
  if (!saved) return { receipt: { ...summary({ ...row, status: "unknown" }), observed_at } };
  const receipt = summary(saved, Boolean(proof), Boolean(proof && !row.evidence));
  if (["conflict", "stale"].includes(receipt.status)) return { receipt };
  return { receipt, reply };
}

export function deliver(request, transport, { thread = process.env.CODEX_THREAD_ID, directory = DIRECTORY } = {}) {
  validate(request);
  if (!thread) return transport(request);
  check(THREAD.test(thread));
  const db = store(directory, false);
  try {
    const { row, replay } = request.op === "submit" ? start(db, thread, request) :
      { row: db.prepare("SELECT * FROM receipts WHERE id=? AND thread=?").get(request.id, thread) };
    check(row);
    const actual = replay ? { op: "status", version: 1, id: request.id } : request;
    const { receipt, reply } = observe(db, row, actual, transport);
    if (!reply) throw new Error("receipt_" + receipt.status);
    return { ...reply, ...(replay ? { replayed: true } : {}), verified: receipt.verified };
  } finally { db.close(); }
}

export function recover(args, transport, { thread = process.env.CODEX_THREAD_ID, directory = DIRECTORY } = {}) {
  const deadline = performance.now() + PASS_MS;
  let id, limit, cached = false;
  const rest = [...args];
  let selected;
  while (rest.length) {
    const key = rest.shift();
    if (key === "--cached" && !cached) cached = true;
    else if (key === "--thread" && !selected) { selected = rest.shift(); check(THREAD.test(selected)); }
    else if (key === "--id" && !id && !limit) {
      id = rest.shift();
      validate({ version: 1, op: "collect", id });
    } else if (key === "--limit" && !id && !limit) {
      const raw = rest.shift();
      check(/^[1-4]$/.test(raw));
      limit = Number(raw);
    } else throw new Error("invalid_recovery_option");
  }
  selected ??= thread;
  check(THREAD.test(selected) && (!thread || thread === selected));
  const result = { version: 1, thread: selected, cached, receipts: [] };
  const db = store(directory, cached);
  if (!db) return result;
  try {
    // Latest submissions make a useful offline view. Online, rotate the
    // least recently observed work first. Generation breaks millisecond ties
    // so a fast pass still advances when all observations share a timestamp.
    const rows = id ? db.prepare("SELECT * FROM receipts WHERE thread=? AND id=?").all(selected, id) :
      cached ? db.prepare(`SELECT * FROM receipts WHERE thread=?
        ORDER BY submitted_at DESC, rowid DESC LIMIT ?`).all(selected, limit ?? 4) :
      db.prepare(`SELECT * FROM receipts WHERE thread=? AND reconcile=1
        ORDER BY COALESCE(observed_at,submitted_at),generation,rowid LIMIT ?`).all(selected, limit ?? 4);
    for (const row of rows) {
      if (cached) result.receipts.push(summary(row));
      else {
        // A clipped timeout could turn a healthy pending job into an
        // ambiguous read requiring manual review. Leave it queued instead.
        if (deadline - performance.now() < READ_MS) break;
        const request = { version: 1, op: "collect", id: row.id };
        result.receipts.push(observe(db, row, request, transport, READ_MS).receipt);
      }
    }
    return result;
  } finally { db.close(); }
}
