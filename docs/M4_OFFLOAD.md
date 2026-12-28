# Advisory jobs on the two M4 Max Macs

An M2 or another trusted computer can submit a short review, summary or
handoff through a restricted SSH key, disconnect, then collect the result
from another site. The primary M4 keeps the receipt in its existing
MASTER-MOLD database. The two M4s run one distributed MLX inference over
JACCL. The client only needs a private IP route to the primary M4, Node 22,
OpenSSH and the two offload scripts. No Studio or Spark is required.

## Use the enrolled M2 login

The coordinating M2 already has a verified private SSH login named
`m4-cluster`. From that account use `node scripts/m4_login.mjs` or its
`~/.local/bin/fleet-mold` launcher in place of `node scripts/m4_offload.mjs`
in the three client commands below. Use Node 22. The login client pins
the enrolled host, disables forwarding, limits remote arguments to checked
values and sends reviewed text on standard input. It targets the daily
Mac's existing office in `~/Documents/Playground/Agentic Playground/MASTER-MOLD`.
The operator login has wider shell access than a restricted key. Keep this
client private. Other accounts should use the separate restricted enrollment.

## Recover the current Codex thread on the M2

With a canonical lowercase UUID in `CODEX_THREAD_ID`, the M2 login client
commits a receipt before sending a submission. It uses Node 22 and the
checkout's matching `better-sqlite3` module. The journal is
`~/.local/state/fleet-mold/receipts.sqlite3`, mode 0600 in a directory of
mode 0700. Keep it on the M2. It contains the UUID, kind, expected request
digest, thread, timestamps, state and result provenance. The input and
generated answer stay out of this index. The M4 office still stores both.

```sh
# Inspect the latest four submissions without SSH or model access.
fleet-mold recover --thread "$CODEX_THREAD_ID" --cached
# Check up to two unresolved receipts. No resubmission or inference.
fleet-mold recover --thread "$CODEX_THREAD_ID" --limit 2
# Check one previously recorded UUID, even after a lost read reply.
fleet-mold recover --thread "$CODEX_THREAD_ID" --id "$receipt"
# Request the answer for manual review, if needed.
fleet-mold collect "$receipt"
```

An active thread must match the requested thread. Without an active thread,
`recover` requires an explicit `--thread`. Ordinary submit, status and collect
commands outside a thread keep their original unjournaled behavior. For a
pre-journal receipt, use the unjournaled client and independently verify its
digest. A thread cannot adopt an untracked receipt. Repeating a tracked
submission with matching input performs a status read. A different kind,
digest or thread under the same UUID is refused.

Recovery returns JSON with `version`, `thread`, `cached` and a `receipts`
array. An empty array means no matching local entries were selected. Each
entry has `id`, `kind`, `input_sha256`, `submitted_at`, `observed_at`,
`confirmed_at`, `status`, `verified` and `newly_confirmed`. Timestamps are UTC
ISO strings. An unobserved or unconfirmed timestamp is null. A verified
completion also carries `model`, `revision`, `rank` (PID and session) and
`output_sha256`, the SHA-256 of the UTF-8 advisory. The input digest covers
the UTF-8 JSON array `["m4-offload-v1", kind, text]` serialized by JavaScript.

* Count a fresh confirmation only if `cached` is false, `status` is
  `completed` and `verified` is true. `newly_confirmed` marks the first
  validated result for this ID. A cached completion is historical and both
  flags are false. A status-only reply cannot establish result provenance.
  Verification covers the receipt and producing process. Check the advisory
  against the original evidence before using it.
* Online recovery checks up to four unresolved entries, starting with the
  least recently observed. A pending or running job moves behind the other
  waiting jobs after each check. New work cannot permanently hide older jobs.
  Cached inspection still shows the latest submissions first and leaves
  the queue untouched. `--limit` accepts 1 to 4. Use `--id` instead to select
  a specific entry. Both support `--cached`.
* Each online pass has an eleven-second network budget and issues at most
  one `collect` per UUID. If less than five seconds remain, the next job
  keeps its place for the next pass. Recovery never resubmits work.
  An early `not_found` during submission can be superseded by the matching
  submit acknowledgement. A late acknowledgement cannot replace a
  confirmed result or a conflict.
* A lost submission reply gets one chance at automatic reconciliation.
  After an ambiguous read, `unknown` stays in the cache and requires an
  explicit `--id` to check again. Verify `not_found`, `failed`, `cancelled`
  and `lease_expired` with the operator before starting new work.
  `conflict` flags an identity, evidence or outcome contradiction.
  `stale` flags invalid times or submissions older than 24 hours.
  Both leave the automatic queue and stay available for inspection by ID.
  Exit code 0 means recovery returned a report. Individual outcomes can
  still be unknown. A nonzero exit indicates a usage, scope or storage error.

## Use a receipt

Route the parent objective in the coordinating office first. This worker takes
one advisory task under that objective and has no tools, shell, goal dispatch
or external model fallback. Review the input before submitting. Keep it under
4,096 UTF-8 bytes. Omit raw conversations, credentials and unrelated material.
The built-in credential check only catches some patterns. The remote office
stores the input and result in its task database and backups.

```sh
receipt="$(node -p 'require("node:crypto").randomUUID()')"
printf '%s\n' "$receipt"
node scripts/m4_offload.mjs submit handoff "$receipt" < reviewed.txt
node scripts/m4_offload.mjs status "$receipt"
node scripts/m4_offload.mjs collect "$receipt"
```

Save the UUID before submitting. Use `review` to ask for one risk and a check,
`summarize` to distinguish facts and uncertainties, or `handoff` for progress,
blockers and the next action. The model has a 192-token response limit.
Only `collect` returns advisory text. Verify its content against the original
evidence and compare `input_sha256` with the submission receipt.

* If connectivity drops, ask for the same UUID again. For `not_found` submit
  nothing automatically. Verify the exact ID and check for an earlier
  acceptance. The unjournaled client supports explicit same-input replay
  under that ID. Conflicting inputs are rejected.
* A `pending` job waits for the local inference service and a valid rank
  receipt. A `running` job has a 120-second lease. A timeout or invalid reply
  fails the task. Inspect `failed`, `cancelled` or `lease_expired` before
  intentionally creating a new UUID. The worker makes one inference attempt
  and leaves an uncertain completion for reconciliation by receipt.
* From the primary M4, insert `local` before `submit`, `status` or `collect`
  to use its existing loopback MCP service directly. This is also useful for
  an initial smoke test before enrolling a remote client.

## Install only the worker

Use the primary M4 that owns rank 0 on port 18764. Leave the other M4 on its
existing rank 1 service. In the primary's **existing** MASTER-MOLD checkout
confirm the loopback 8787 service uses `data/hub.sqlite` and the owner-only
`data/imprint/http_bearer_token`. The existing Node 22 installation needs
its matching `better-sqlite3` native module and MCP SDK. Copy the reviewed pair
`scripts/m4_offload.mjs` and `scripts/studio_offload.mjs` if absent. The latter
exports the shared protocol library. Loading it does not start a Studio service.

The following commands assume that checkout as the working directory and
a stable Node 22 installation on PATH. They refuse to replace an existing
LaunchAgent. Verify the Node path in the rendered file before relocating it.

```sh
(
  set -eu
  set -o pipefail
  set -C
  umask 077
  mkdir -p data/imprint/m4-work "$HOME/Library/LaunchAgents"
  chmod 700 data/imprint/m4-work
  node scripts/m4_offload.mjs probe
  plist="$HOME/Library/LaunchAgents/com.master-mold.m4.worker.plist"
  node scripts/m4_offload.mjs launch-agent worker |
    plutil -convert xml1 -o - -- - > "$plist"
  plutil -lint "$plist"
  launchctl bootstrap "gui/$(id -u)" "$plist"
)
```

The probe checks authenticated MCP `time.stamp`, read access to this queue,
the exact MLX snapshot and the rank 0 process that owns the loopback listener.
It does not generate an answer or establish full office readiness. Test a real
disposable job and its collected receipt next. The LaunchAgent runs at user
login and restarts after process failure. Sleep or a reboot pending sign-in
can interrupt either rank. Inspect `data/imprint/m4-worker.log` if work stalls.
To pause after the current job, run
`launchctl bootout "gui/$(id -u)/com.master-mold.m4.worker"`.
Leave the office and model services running.

## Connect another client

Use a private LAN or VPN route and an independently verified pinned host key.
Follow the [SSH enrollment steps](STUDIO_OFFLOAD.md#enroll-the-studio-once)
with `fleet-m4-mold` as the alias, identity filename and name in
`~/.ssh/known_hosts.fleet-m4-mold`. Use the primary M4's account and host
name. Restrict each dedicated public key to this command, replacing the
sample paths and public key. Single quotes preserve spaces inside the remote
script path.

```text
restrict,command="/absolute/node '/absolute/MASTER-MOLD/scripts/m4_offload.mjs' receive" ssh-ed25519 CLIENT_PUBLIC_KEY
```

The command accepts only the `m4-offload-v1` protocol and a single JSON
request on stdin. Enrolled clients share one trust group. Any enrolled
client with a receipt UUID can collect it. Keep the bearer token on the M4.

## Monitor the existing local MLX registration

On the daily M4, `node scripts/m4_mlx_heartbeat.mjs check` verifies the
existing Qwen2.5-Coder-3B base registration, the local MLX health response
and the model list on port 8788. The separate distributed Qwen worker uses
port 18764. Its availability requires its own probe and job receipt.

`once` refreshes a due heartbeat through the existing authenticated local
router and checks the result. A failed write gets a readback. The older
office updates bookkeeping timestamps across the registry on save. The
check compares other settings and unrelated heartbeat values. It never
registers a model, runs an inference or invokes autonomous repair.

`launch-agent` emits a user LaunchAgent for a five-minute interval.
Use the same private installation procedure as the worker with label
`com.master-mold.m4.mlx-heartbeat` and an installed Node 22 path.
Check the last exit status and the separate read-only bootstrap status.
To pause, run `launchctl bootout "gui/$(id -u)/com.master-mold.m4.mlx-heartbeat"`
and move the matching plist out of LaunchAgents. Existing workers stay active.

## Compatibility and limits

The older office lacks source-filtered `task.list` and recording-only goal
intake. The worker uses a read-only SQLite connection scoped to the
`m4-offload-v1` source and validates the exact task ID, payload digest,
read-only permission and allowed worker. It submits, claims and finishes
through the authenticated MCP task tools. It neither starts another office
nor runs legacy goal bootstrap, specialist or transcript retrieval workflows.

Rank checks use the exact local snapshot path for
`mlx-community/Qwen3.6-35B-A3B-4bit`, revision
`38740b847e4cb78f352aba30aa41c76e08e6eb46`, and the slot recorded in
`~/.local/state/m4-assist/cluster-rank.json`. The endpoint accepts
`default_model`. Before and after inference the worker verifies the process
owns the listener, has rank 0 of 2, and retains its session identity.
Independent rank 1 and link health still belong to the cluster monitor.
