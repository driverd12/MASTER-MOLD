# Exact task selection for one autopilot tick

The implementation adds an optional `task_id` to `trichat.autopilot`
with `action: "run_once"`. This selects the source task for that one tick
instead of scanning and ranking the pending queue. It reuses `agent.claim_next`
and the existing transactional storage claim; it does not introduce a second
claim path.

**Do not invoke the selector against an older or unverified endpoint.** The
older Zod schema silently strips an unknown `task_id`, so the request can run
as an unfiltered tick and claim unrelated work. Running the HTTP CLI from this
candidate worktree still contacts the server at the configured URL; it does
not load this checkout's implementation into that server. An example payload,
local schema, successful local build, or `/ready: true` is not proof that the
live endpoint supports the selector.

## Required live capability and build check

Complete these checks before using the invocation example below:

1. Verify the deployment record for the intended endpoint identifies a reviewed
   build containing implementation commit `753c010bc01e05c873c5f5ec3096f5534313e91a`
   or its reviewed equivalent. Match the running service process and launch
   path to that deployment, including evidence that the process was started
   with the newly built artifact. A checkout's current Git HEAD alone does not
   establish which code an older process loaded. The server's generic version
   string `1.0.0` also does not distinguish this change.
2. Establish a fresh authenticated MCP connection to the **same endpoint and
   transport** that will receive the task request. Use the MCP protocol
   `tools/list` operation, follow any pagination, and inspect the live
   `trichat.autopilot` row. Its advertised `inputSchema.properties.task_id`
   must be a string property with `minLength: 1`, and its `action` property
   must include `run_once`. For an already-connected SDK client, the read-only
   operation is `client.listTools()` (with `cursor` for subsequent pages).
   `tools/list` is a protocol operation, not a tool name for the current
   `scripts/mcp_tool_call.mjs --tool` helper.
3. Retain the observation time, endpoint identity, relevant advertised schema,
   and deployment/build evidence. Do not rely on an IDE's cached tool list or
   a schema imported from the candidate worktree. Recheck after a connection,
   proxy, endpoint, or deployment change.
4. If the live property is absent, the build cannot be verified, or the
   connection is ambiguous, stop before any `run_once` invocation. Complete
   the coordinated deployment and repeat the read-only checks. **Do not send
   a nonexistent task ID as a capability probe**: the old server can strip it
   and execute unfiltered work.

Run these checks on each endpoint before using it. The following payload
is an invocation example for a verified, updated endpoint:

```json
{
  "action": "run_once",
  "task_id": "<existing-authorized-task-id>",
  "mutation": {
    "idempotency_key": "<unique-identity-for-this-attempt>",
    "side_effect_fingerprint": "<fingerprint-of-this-authorized-attempt>"
  }
}
```

Other autopilot options still apply. In particular, selecting a task does not
restrict provider selection, disable execution or delegation, grant permission,
or supply missing evidence. Review the task and the configured execution and
provider policy before invoking it. The selector is not a dry-run facility.

## Claim and refusal contract

- `task_id` is trimmed and must be nonblank. `start`, `stop`, and `status`
  reject it. It is not persisted as autopilot configuration and cannot pin a
  future interval tick to a task accidentally.
- The requested task must exist, be pending and available, pass the existing
  permission and routing checks, and pass the lease/ownership checks.
- A missing, ineligible, already-owned, or otherwise unclaimable target refuses
  without falling back to another task or to a heartbeat objective. Refusal
  happens before goal intake, council, execution, or task reporting.
- If the autopilot session already holds work, the selector refuses and
  preserves that session and task lease. It does not resume or steal an
  already-running task, even when that task has the requested ID.
- The existing single-flight lock still applies. Transactional task claims
  still resolve contenders to at most one winner; a storage contention error
  is not permission to claim another task.
- Refused responses contain `requested_task_id`, `tick.ok: false`,
  `tick.source_task_id: null`, `tick.verify_status: "skipped"`, and a reason.
  A refusal can create an aborted run diagnostic and open/close an otherwise
  idle session; it does not report a task as failed or completed or manufacture
  adaptive success evidence. A pre-existing owner session is preserved.

A successful claim continues through the ordinary autopilot workflow for the
selected source task. Existing execution, delegation, reporting, permission,
and artifact gates remain in force. A completed task report lacking declared
artifact types still leaves its plan step evidence-blocked. This change does
not generate `codebase_map`, `notes`, or other typed evidence automatically.

## Idempotency and compatibility

Use a distinct mutation identity for each new attempt. Repeating the same
mutation replays its original result, including a refusal, even if a previously
missing task becomes available later. Reusing that identity with a different
explicit task is rejected. The inner claim identity includes both the target
and caller attempt, so two targets or two fresh attempts in one heartbeat
interval cannot accidentally share a cached claim. Refreshing a stale claim
retains the requested task filter.

Omitting `task_id` preserves the existing queue ranking, interval behavior,
claim identity, and one-shot cleanup. Existing unfiltered single-flight skips
retain their original response semantics.

## Validation and deployment boundary

The candidate was built and verified with 27 focused tests:

```bash
npm run build
node --test tests/trichat_autopilot.exact_task.test.mjs \
  tests/agent_exact_task_claim.test.mjs
```

Fixtures use temporary SQLite databases and a local deterministic bridge
stub. They do not call real providers, claim live queue work, or contact the
running service. Coverage includes higher-priority decoys; missing, future,
permission-ineligible, routing-ineligible, and owned targets; owner-session
preservation; lease expiry and heartbeat ownership; stale replay refresh;
mutation replay and new attempts; independent SQLite contenders; single-flight
refusal; unfiltered compatibility; and the missing typed-artifact gate.

A separate parse-only fixture extracted the actual autopilot schema from base
commit `1427c10` and compared it with this candidate using the installed Zod
library. The old schema accepted `run_once` and removed `task_id`; the candidate
retained it. The fixture instantiated no service or storage and performed no
queue claims or network calls. Source inspection also confirmed that the MCP
server parses arguments through this schema before invoking the handler. This
establishes the compatibility hazard, not the capabilities of a live endpoint.

The reviewed selector and artifact output work were promoted, built and
deployed to the existing local shared HTTP service on 2026-11-14. The expanded
focused suite passed 61/61 checks in the canonical checkout and again inside
one real authorized local executor task. That task produced source-backed
typed artifacts, satisfied the unchanged evidence gate, and closed its session
naturally. This is scoped completed-task acceptance, not acceptance for every
autonomous workload or resolution of unrelated historical evidence blocks.
The original strict active-executor diagnostic still fails when no active
session exists. See the linked acceptance record for exact identities, runtime
evidence and remaining limits.
