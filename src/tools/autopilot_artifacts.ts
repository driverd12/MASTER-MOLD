import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { Storage, type TaskRecord } from "../storage.js";
import { artifactRecord } from "./artifact.js";

const MAX_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024;
const manifestSchema = z.object({
  version: z.literal(1),
  task_id: z.string().min(1),
  run_id: z.string().min(1),
  session_id: z.string().min(1),
  artifacts: z.array(z.object({
    artifact_type: z.string().min(1),
    filename: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).min(1).max(8),
}).strict();

export type AutopilotArtifactContext = {
  directory: string;
  directory_identity: { dev: number; ino: number; uid: number };
  task_id: string;
  run_id: string;
  session_id: string;
  goal_id: string;
  plan_id: string;
  step_id: string;
  expected_types: string[];
};

export function createAutopilotArtifactContext(storage: Storage, input: {
  task: TaskRecord | null; run_id: string; session_id: string;
}): AutopilotArtifactContext | null {
  if (input.task?.payload?.autopilot_artifact_output !== true) return null;
  const task = storage.getTaskById(input.task.task_id);
  if (!task || task.status !== "running" || task.lease?.owner_id !== input.session_id || task.lease.lease_expires_at <= new Date().toISOString()) {
    throw new Error("Artifact output requires the current live task owner");
  }
  const binding = storage.findPlanStepByTaskId(task.task_id);
  if (!binding?.step.expected_artifact_types.length) throw new Error("Artifact output requires a bound plan step with declared artifact types");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "master-mold-run-artifacts-"));
  fs.chmodSync(directory, 0o700);
  const stat = fs.statSync(directory);
  return {
    directory, directory_identity: { dev: stat.dev, ino: stat.ino, uid: stat.uid },
    task_id: task.task_id, run_id: input.run_id, session_id: input.session_id,
    goal_id: binding.plan.goal_id, plan_id: binding.plan.plan_id, step_id: binding.step.step_id,
    expected_types: [...new Set(binding.step.expected_artifact_types)],
  };
}

export function autopilotArtifactEnvironment(context: AutopilotArtifactContext | null): Record<string, string> {
  return context ? {
    MASTER_MOLD_EXECUTION_TASK_ID: context.task_id,
    MASTER_MOLD_EXECUTION_RUN_ID: context.run_id,
    MASTER_MOLD_EXECUTION_SESSION_ID: context.session_id,
    MASTER_MOLD_ARTIFACT_OUTPUT_DIR: context.directory,
    MASTER_MOLD_ARTIFACT_MANIFEST: path.join(context.directory, "manifest.json"),
  } : {};
}

function assertDirectory(context: AutopilotArtifactContext) {
  const stat = fs.lstatSync(context.directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== context.directory_identity.dev ||
      stat.ino !== context.directory_identity.ino || stat.uid !== context.directory_identity.uid || (stat.mode & 0o077) !== 0) {
    throw new Error("Artifact output directory identity or ownership changed");
  }
}

function readStableOwnedFile(context: AutopilotArtifactContext, filename: string, maxBytes: number) {
  assertDirectory(context);
  const file = path.join(context.directory, filename);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1 || before.uid !== context.directory_identity.uid || before.size < 1 || before.size > maxBytes) {
      throw new Error("Artifact must be a nonempty bounded regular owner file with no hard links");
    }
    // Bound allocation and reads even if a surviving child grows the file
    // between fstat and read. One extra byte detects growth past the snapshot.
    const buffer = Buffer.alloc(Math.min(before.size + 1, maxBytes + 1));
    let length = 0;
    while (length < buffer.length) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
    }
    const bytes = buffer.subarray(0, length);
    const after = fs.fstatSync(fd);
    const current = fs.lstatSync(file);
    for (const key of ["dev", "ino", "uid", "nlink", "size", "mtimeMs", "ctimeMs"] as const) {
      if (before[key] !== after[key] || after[key] !== current[key]) throw new Error("Artifact changed while reading");
    }
    if (current.isSymbolicLink() || bytes.length !== before.size || !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) {
      throw new Error("Artifact changed or is not valid UTF-8 text");
    }
    assertDirectory(context);
    return { text: bytes.toString("utf8"), bytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
  } finally { fs.closeSync(fd); }
}

export async function recordAutopilotExecutionArtifacts(storage: Storage, context: AutopilotArtifactContext | null, commandSucceeded: boolean): Promise<string[]> {
  if (!context || !commandSucceeded) return [];
  const manifestPath = path.join(context.directory, "manifest.json");
  if (!fs.existsSync(manifestPath)) return []; // Ordinary report keeps missing types evidence-blocked.
  const source = readStableOwnedFile(context, "manifest.json", 16 * 1024);
  const manifest = manifestSchema.parse(JSON.parse(source.text));
  if (manifest.task_id !== context.task_id || manifest.run_id !== context.run_id || manifest.session_id !== context.session_id) {
    throw new Error("Artifact manifest task/run/session identity mismatch");
  }
  const seenTypes = new Set<string>(), seenFiles = new Set<string>();
  let total = 0;
  // Validate the entire set before recording any artifact or reporting success.
  const verified = manifest.artifacts.map((entry) => {
    if (!context.expected_types.includes(entry.artifact_type) || seenTypes.has(entry.artifact_type) || seenFiles.has(entry.filename) || entry.filename === "manifest.json") {
      throw new Error("Artifact manifest contains an undeclared or duplicate type/file");
    }
    seenTypes.add(entry.artifact_type); seenFiles.add(entry.filename);
    const content = readStableOwnedFile(context, entry.filename, MAX_FILE_BYTES);
    total += content.bytes;
    if (total > MAX_TOTAL_BYTES || content.sha256 !== entry.sha256) throw new Error("Artifact byte limit or hash verification failed");
    return { ...entry, ...content };
  });
  const task = storage.getTaskById(context.task_id);
  const binding = storage.findPlanStepByTaskId(context.task_id);
  if (!task || task.status !== "running" || task.lease?.owner_id !== context.session_id || task.lease.lease_expires_at <= new Date().toISOString() ||
      binding?.plan.plan_id !== context.plan_id || binding.step.step_id !== context.step_id ||
      JSON.stringify([...new Set(binding.step.expected_artifact_types)]) !== JSON.stringify(context.expected_types)) {
    throw new Error("Artifact task owner or plan contract changed before recording");
  }
  const ids: string[] = [];
  for (const entry of verified) {
    const identity = crypto.createHash("sha256").update(JSON.stringify([context.task_id, context.run_id, context.session_id, entry.artifact_type, entry.sha256])).digest("hex");
    const recorded = await artifactRecord(storage, {
      mutation: { idempotency_key: `autopilot-artifact-${identity}`, side_effect_fingerprint: identity },
      artifact_id: `autopilot-artifact-${identity}`,
      artifact_type: entry.artifact_type, status: "active", trust_tier: "derived",
      goal_id: context.goal_id, plan_id: context.plan_id, step_id: context.step_id,
      task_id: context.task_id, run_id: context.run_id,
      producer_kind: "worker", producer_id: context.session_id,
      content_text: entry.text, hash: entry.sha256,
      metadata: { output_contract: "autopilot-artifact-manifest-v1", manifest_sha256: source.sha256, filename: entry.filename, bytes: entry.bytes, command_exit_verified: true },
      source_client: "trichat.autopilot", source_agent: context.session_id,
    });
    const artifact = recorded.artifact;
    if (artifact.status !== "active" || artifact.task_id !== context.task_id || artifact.run_id !== context.run_id ||
        artifact.producer_id !== context.session_id || artifact.producer_kind !== "worker" || artifact.hash !== entry.sha256 ||
        artifact.artifact_type !== entry.artifact_type || artifact.content_text !== entry.text) {
      throw new Error("Recorded artifact identity/content does not match this execution");
    }
    ids.push(artifact.artifact_id);
  }
  return ids;
}
