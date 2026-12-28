type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : {};
}

function pick(value: unknown, keys: string[]): JsonRecord {
  const source = record(value);
  return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
}

/** Agent-facing projection. The full Office/GUI contract and stored history stay intact. */
export function compactOfficeSnapshot(snapshot: JsonRecord, maxResponseBytes = 12288, fullSnapshotBuilt = true): JsonRecord {
  const ceiling = Math.max(2048, Math.min(65536, Math.floor(maxResponseBytes)));
  const board = record(snapshot.task_board);
  const tmux = record(snapshot.tmux);
  const tmuxState = record(tmux.state);
  const maintain = record(snapshot.autonomy_maintain);
  const brief = record(snapshot.operator_brief);
  const bridge = record(snapshot.provider_bridge);
  const diagnostics = record(bridge.diagnostics);
  const tmuxTasks = Array.isArray(tmuxState.tasks) ? tmuxState.tasks : [];
  const taskRows = Array.isArray(board.tasks) ? board.tasks : [];
  const projection: JsonRecord = {
    generated_at: snapshot.generated_at,
    thread_id: snapshot.thread_id,
    source: snapshot.source,
    errors: snapshot.errors,
    task_summary: pick(snapshot.task_summary, ["counts", "expired_running_count", "running_count", "last_failed", "last_completed"]),
    task_board: {
      ...pick(board, ["source", "open_count", "counts"]),
      tasks: taskRows.map((task) => pick(task, ["task_id", "status", "priority", "objective", "updated_at", "last_error"])),
    },
    tmux: {
      ...pick(tmux, ["session_active", "dashboard"]),
      state: pick(tmuxState, ["enabled", "worker_count", "last_error", "updated_at"]),
      total_task_count: tmuxTasks.length,
    },
    autonomy_maintain: {
      state: pick(maintain.state, ["enabled", "last_run_at", "last_error", "last_attention", "last_eval_run_at", "last_eval_score"]),
      runtime: pick(maintain.runtime, ["running", "local_running", "inferred_running", "last_tick_at", "last_error"]),
      due: maintain.due,
      subsystems: maintain.subsystems,
    },
    operator_brief: pick(brief, ["current_objective", "goal_summary", "plan_summary", "step_summary", "task_summary"]),
    provider_bridge: {
      ...pick(diagnostics, ["generated_at", "stale", "source"]),
      diagnostics: diagnostics.diagnostics,
    },
    runtime_workers: pick(snapshot.runtime_workers, ["count", "summary"]),
    federation: snapshot.federation,
    cache: snapshot.cache,
  };
  const truncatedPaths: string[] = [];
  let truncatedPathCount = 0;
  const arrayOmissions: Record<string, number> = { "tmux.state.tasks": tmuxTasks.length };
  const note = (path: string) => {
    truncatedPathCount++;
    if (truncatedPaths.length < 20) truncatedPaths.push(path);
  };
  function bound(value: unknown, path: string, depth = 0): unknown {
    if (typeof value === "string" && value.length > 320) {
      note(path);
      return `${value.slice(0, 319)}…`;
    }
    if (Array.isArray(value)) {
      if (value.length > 8) {
        note(path);
        arrayOmissions[path] = value.length - 8;
      }
      return value.slice(0, 8).map((entry, index) => bound(entry, `${path}[${index}]`, depth + 1));
    }
    if (value && typeof value === "object") {
      if (depth >= 5) {
        note(path);
        return { details_omitted: true };
      }
      const entries = Object.entries(value);
      if (entries.length > 20) note(path);
      return Object.fromEntries(entries.slice(0, 20).map(([key, entry]) => [key, bound(entry, `${path}.${key}`, depth + 1)]));
    }
    return value;
  }
  const result = bound(projection, "snapshot") as JsonRecord;
  const omittedSections: string[] = [];
  const contract: JsonRecord = {
    mode: "compact",
    max_response_bytes: ceiling,
    source_bytes: Buffer.byteLength(JSON.stringify(fullSnapshotBuilt ? snapshot : projection)),
    source_bytes_basis: fullSnapshotBuilt ? "full_snapshot" : "agent_projection",
    full_snapshot_built: fullSnapshotBuilt,
    returned_bytes: 0,
    projection_omits_details: true,
    array_omissions: arrayOmissions,
    truncated_paths: truncatedPaths,
    truncated_path_count: truncatedPathCount,
    omitted_sections: omittedSections,
    full_response_available: true,
  };
  result.response_contract = contract;
  const size = () => Buffer.byteLength(JSON.stringify(result));
  // Drop lower-priority detail sections before live errors and maintenance state.
  for (const key of ["provider_bridge", "federation", "runtime_workers", "task_board", "cache", "operator_brief", "tmux", "task_summary", "autonomy_maintain"]) {
    contract.returned_bytes = size();
    if (size() <= ceiling) break;
    delete result[key];
    omittedSections.push(key);
  }
  if (size() > ceiling) {
    const errors = Array.isArray(result.errors) ? result.errors : [];
    result.errors = errors.slice(0, 1).map((entry) => String(entry).slice(0, 160));
    contract.truncated_paths = [];
    contract.truncated_path_count = truncatedPathCount + 1;
  }
  // The byte count itself can change the serialized size when its digit count grows.
  for (let attempt = 0; attempt < 4; attempt++) contract.returned_bytes = size();
  return result;
}
