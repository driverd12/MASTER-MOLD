# Fast decisions for local agents

Use the local classifier when a caller needs a task category or a next step for interpreting recall. A single direct call can answer both. The caller still owns execution, verification, and the existing authorization checks. Each Mac can make this decision using its own services and store.

## Connect a SYNAPSE result to MASTER-MOLD

1. Ask SYNAPSE-S2 for compact, local Retrieval v2. Check that the operation succeeded. Read `data.evidence_disposition`. A full response carries it under `data.payload`. Older responses may omit it. On older releases, inspect the returned completeness flags and omit this optional field.
2. Supply the disposition to MASTER-MOLD with the objective. Keep recall excerpts and provenance local to the caller.
3. Read `decision` and, if present, `recall_guidance`. A clear lexical match gives one of six task categories. Ambiguous or unfamiliar text can return `abstain`. Use the normal planner or local model for such requests. The classified category alone never establishes user intent or permission.

Example arguments for the existing `model.router` MCP tool:

```json
{
  "action": "classify_objective",
  "objective": "Compare the two scheduler designs",
  "synapse_evidence_disposition": "partial_evidence"
}
```

Coordinators that already submit an objective through `autonomy.ide_ingress` can read `autonomy.objective_classification` in the intake result. It contains the same advisory decision, including abstention, from the router that examined the objective. Clients that also support older servers should treat a missing field as unavailable. Stage mode continues to record the objective without dispatch.

The local decision is `research`. The recall guidance is `inspect_hits_and_coverage`. An agent can read the returned sources, decide whether the missing coverage affects the question, and perform a more focused search when it does. A cue integrity issue yields `review_integrity_warning` even if the result contains hits. This signal describes search coverage. It does not measure whether an assertion is true.

Qwen and Gemma agents can consume the same MCP response through their host or orchestrator. SYNAPSE’s embedded Qwen embedding model still supplies query vectors. For a job with multiple workers, classify once at the coordinator and pass the small decision and relevant evidence references into the assigned work packets. Preserve state from unfinished workers and give the user a verified partial result if the job supports it.

## Collect delegated tasks

After dispatch, pass the plan ID and its assigned task IDs to `task.collect`. The default `timeout_ms: 0` returns the current state immediately. Up to 16 tasks share one optional wait of up to five seconds. For example:

```json
{"plan_id":"plan-17","task_ids":["task-builder","task-reviewer"],"timeout_ms":500}
```

The response preserves request order. Inspect each task's status even when the batch is settled, since failed and cancelled tasks also settle. A missing or unassigned ID returns `not_found_in_plan` and ends the wait. A result over 2,048 bytes remains on the task record and the collector reports `result_omitted: true`.

## Optional TypeSafe Jev advice

The provider uses the authenticated TypeSafe System One API. The local classifier runs first. A direct caller may supply a separate `jev_reviewed_summary` of up to 1,200 characters approved for TypeSafe. Only this summary and the fixed questions form the model input. Avoid private objectives, raw memory, recording frames, identifiers and secrets in this field.

The operator must enable `MASTER_MOLD_JEV_ENABLED=1` and provide `TYPESAFE_API_KEY` to the service through its private environment. MASTER-MOLD also enforces its network permission and caller restrictions. A credential by itself does not enable this feature. Most agent work needs neither setting.

When the local classifier abstains, the adapter asks two questions in one request to `jev-1.14.0`: which category best fits, and whether the objective contains one clear item that fits any of the categories. A provisional threshold of 0.85 applies to the selected category probability and to the second answer. The provider's confidence statistic is available separately. A suggestion remains advisory. An uncertain reply, malformed response, HTTP error, or one-second deadline leaves the local abstention in place. The adapter makes one attempt. These thresholds and the deadline are engineering choices pending evaluation on local tasks.

## Desktop and two-Mac use

For interactive work, read the current app state, choose a known action locally, and read the changed state to verify it. A vision model's bounding box can suggest a region for inspection. Model uncertainty, display scaling, window movement, and elapsed time all affect whether a suggested coordinate still refers to the intended control. The provider adapter here accepts text for task routing. It has no pointer or recording inputs.

Use the same version of the decision contract on each Mac. Keep local deterministic decisions and observations on the host that owns the work. For a cross-Mac job, pass the permitted task summary, result state and source references through the existing handoff. A peer in maintenance can receive a reviewed note and pick up its local rollout later. One host's health, elapsed time and model inventory apply only to that host.

For rollout evaluation, compare the time from request to the first verified useful action. Track local answers, abstentions, wrong suggestions and hosted timeouts. Stratify cold versus warm model calls and measure each Mac separately. Include ambiguous, negated and noisy inputs along with obvious matches. Select operating thresholds using labelled tasks held out from tuning. A schema-valid response can still choose the wrong task.

## Source mechanisms

* TypeSafe documents a hosted call over one shared state and parallel, individually typed questions. Its Choice confidence summarizes the output distribution. [System One API](https://docs.typesafe.ai/api/system-one) · [Confidence](https://docs.typesafe.ai/confidence) · [Models](https://docs.typesafe.ai/models)
* Prime Agent returns a handle on child admission and collects several children against a shared deadline. It exposes status and compact result information while work continues. MASTER-MOLD applies that pattern in `task.collect` for dispatched plan tasks. [Spawn and collect API](https://github.com/PrimeIntellect-ai/prime-agent/blob/783acb5d72a9b23f97fa4a793a67d421b3ec402d/prime-agent-runtime/src/rlm/__init__.py#L245-L290) · [Daemon collection](https://github.com/PrimeIntellect-ai/prime-agent/blob/783acb5d72a9b23f97fa4a793a67d421b3ec402d/crates/pa-daemon/src/rlm_children/host.rs#L634-L661)
* MLU illustrates training splits by weighted information gain and shows how small dataset changes can alter a tree. The local routing rules are hand-written and return their reasoning as typed fields. Held-out measurements would be necessary to replace them with a trained tree. [Decision Trees](https://mlu-explain.github.io/decision-tree/)

## Evaluate the local rules

After building MASTER-MOLD, run `node scripts/eval_objective_classification.mjs`. The sample includes direct requests, indirect wording, and cases that should cause abstention. To evaluate labelled examples from a different workload, pass a local JSON file of pairs. Each pair holds the objective and the expected task kind, or null when the coordinator should defer. Keep evaluation examples separate from those used to tune the rules.

The report counts coverage, accuracy among issued decisions, expected abstentions, and labelled tasks deferred to the planner. It identifies mistakes by row number. The evaluation calls only the local classifier and reads no office data. The small example corpus measures behavior on those examples only.
