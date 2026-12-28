# Service readiness and executor acceptance

`npm run production:doctor` reports two separate observations:

- **Local service readiness** mirrors the authenticated `/ready` response,
  including its observation timestamp and attention entries.
- **Strict active-executor acceptance** applies Doctor's existing requirement:
  at least one active session and at least one healthy or narrowly recoverable
  session. An idle queue or a completed, closed session does not satisfy this
  requirement.

The distinction explains why local tools can be operational while autonomous
execution still needs attention. It does not relax the full Doctor's exit gate.
All existing storage, worker, maintenance, evaluation, reaction, provider,
Office, and keepalive checks remain in the script.

Expected outcomes:

| Captured condition | Local service | Strict executor |
| --- | --- | --- |
| Healthy `/ready`, completed session closed, idle queue | Ready | Blocked: no active session |
| Healthy `/ready`, active proven session | Ready | Accepted |
| Healthy `/ready`, only active session has missing-evidence degradation | Ready | Blocked; exact degradation reasons shown |
| Stale runtime reported by `/ready`, active proven session | Not ready | Executor may be accepted independently; full Doctor still fails its service gate |
| Proven session plus another evidence-blocked session | Ready if `/ready` says so | Existing at-least-one gate may accept, while degraded session and reasons remain visible |

The existing recovery exception is unchanged: a degraded session with only
one or two recent failed-task signals can count as recoverable when its latest
tick succeeded and it has no current task. Missing-evidence reasons, other
degradation, a failed latest tick, and a current task do not qualify.

## Inspect already-captured evidence

The standard-library helper consumes files only. It performs no network calls,
provider calls, database writes, session changes, claims, or queue operations:

```bash
python3 scripts/production_readiness_diagnostics.py \
  --ready /path/to/ready.json \
  --kernel /path/to/kernel.json
```

JSON output has separate `local_service_readiness` and
`strict_executor_acceptance` objects. It also declares
`scope: "captured_snapshots_only"` and
`full_production_doctor_result: "not_evaluated"`. Queue activity is `idle`,
`pending`, `running`, or `unknown`; an idle queue does not erase failed tasks or
executor degradation. Closed-session history is not recast as active evidence.

Use `--format text` for Doctor-style lines. Without `--kernel`, executor state
is `not_checked`. Reporting defaults to exit zero when inputs are readable;
this indicates successful interpretation, not a healthy service. Invalid JSON
or non-object inputs exit nonzero.

`--enforce-executor` applies only the existing executor gate and exits one when
that gate is not satisfied or not checked. It does not enforce `/ready` and
must not be used as a replacement for the full Doctor. The full Doctor retains
its separate `/ready` rejection before reaching the executor gate.

Captured evidence may be old. The helper does not refresh it or establish live
health, and omitted kernel rows remain outside its view. The service field is
the canonical `/ready` observation, not an independent second readiness policy.

## Validation and deployment boundary

Regression fixtures cover closed/idle, active proven, active evidence-blocked,
stale service, the narrow recovery exception, simultaneous healthy/degraded
sessions, absent snapshots, CLI exit behavior, and input immutability:

```bash
python3 -m unittest discover -s tests -p 'test_production_readiness_diagnostics.py'
bash -n scripts/production_readiness.sh
```

This is a CLI diagnostic change; it needs no server build or service restart.
Promoting the source makes subsequent Doctor invocations use the new output.
The local review patch was tested using fixtures and captured files only. It
does not establish new live service acceptance and does not repair the separate
ring-leader task-routing or missing-artifact faults.
