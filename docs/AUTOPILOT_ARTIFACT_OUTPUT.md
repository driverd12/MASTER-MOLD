# Source-backed output from a direct autopilot execution

An authorized task can opt into the artifact output contract with
`payload.autopilot_artifact_output: true`. It must be bound to a plan step that
declares its expected artifact types. The ordinary task permission, routing,
ownership, execution and evidence gates still apply.

The direct executor creates a fresh private temporary directory and supplies
these variables to the command that actually runs:

- `MASTER_MOLD_EXECUTION_TASK_ID`
- `MASTER_MOLD_EXECUTION_RUN_ID`
- `MASTER_MOLD_EXECUTION_SESSION_ID`
- `MASTER_MOLD_ARTIFACT_OUTPUT_DIR`
- `MASTER_MOLD_ARTIFACT_MANIFEST`

The command performs the real work and writes its factual evidence as UTF-8
files in that directory. It then writes this manifest at the supplied path:

```json
{
  "version": 1,
  "task_id": "<supplied task ID>",
  "run_id": "<supplied run ID>",
  "session_id": "<supplied session ID>",
  "artifacts": [
    {
      "artifact_type": "codebase_map",
      "filename": "codebase-map.json",
      "sha256": "<SHA-256 of the actual file bytes>"
    },
    {
      "artifact_type": "notes",
      "filename": "validation-notes.json",
      "sha256": "<SHA-256 of the actual file bytes>"
    }
  ]
}
```

The manifest is an output handoff, not an instruction to invent artifacts.
For example, a codebase map must describe inspected source and a validation
note must contain actual observations or test results. Passing byte and
provenance checks establishes that the declared worker produced those bytes;
it does not independently prove every statement in their content.

Only after all direct commands exit successfully does the server validate the
manifest and its entire file set. It checks the exact task/run/session IDs,
live task ownership, unchanged plan binding and expected types, private
directory identity, regular owner files, no symbolic or hard links, bounded
filenames, stable file identity/stat information while reading, valid UTF-8,
and the SHA-256 of each file. Limits are eight artifacts, a 16 KiB manifest,
128 KiB per artifact and 512 KiB total artifact content. Duplicate types or
filenames, undeclared types and path escapes are rejected.

Validated content is registered through the existing `artifact.record` lane
as an active worker artifact with `derived` trust and exact task, run, plan,
step and producer-session provenance. IDs are deterministic for that identity,
type and content hash. The normal `agent.report_result` receives the IDs only
after the entire registration succeeds. A validation/registration failure does
not reach successful task reporting. Missing or partial manifests do not
manufacture the remaining types: the existing expected-artifact gate keeps
the plan step blocked. Failed or timed-out commands produce no accepted output
through this contract. No artifacts are inferred from council prose.

This handoff avoids calling the same HTTP server from a synchronous child
command, which would otherwise wait on the blocked server event loop. The
artifact content is durable in MASTER-MOLD storage; the temporary directory is
not its durable source of truth. The contract currently covers direct command
execution only; asynchronous tmux work retains its existing reporting path.

Focused validation uses temporary databases, local deterministic bridge
fixtures and real child commands. It covers success, missing and partial
output, timeout, malformed and foreign identities, file confinement, links,
hashes, concurrent file changes, size limits and unchanged evidence blocking.
It performs no live queue claims or real provider calls.

## Staged intake continuity

`autonomy.ide_ingress` forwards an explicit `goal_id` to `autonomy.command`.
If that goal exists, the existing record is retained. This is identity reuse,
not an implicit edit of its objective, criteria or mode; use `goal.update` for
an authorized change to an existing goal.

`observe`, `recommend` and `stage` intake records the objective and optionally
compiles its plan without calling `goal.execute`, starting bootstrap execution,
or starting the goal autorun daemon. Later autorun passes also skip these
non-executing modes. Explicit `execute_bounded` behavior remains available
under its existing gates. The response and event text distinguish recording
from execution, and ingress preserves the `executed` and `reason` fields.
