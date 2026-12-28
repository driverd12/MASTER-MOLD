# MASTER-MOLD on the Mac Studio

Use the Studio for short advisory jobs while the M2 is moving between sites.
The client needs Node 22, OpenSSH, this script and LAN or VPN reachability to
the Studio. The M4s can stay busy with distributed inference. No Thunderbolt
connection is needed for this queue.

## Submit and recover a result

From the MASTER-MOLD checkout, save the receipt ID before submitting.
Review the input first. Use selected evidence only. The Studio saves that
text and the result in its own database and backups. Keep credentials,
unrelated app data and raw conversations out. The built-in filter catches
only common credential patterns.

```sh
receipt="$(node -p 'require("node:crypto").randomUUID()')"
printf '%s\n' "$receipt"
node scripts/studio_offload.mjs submit handoff "$receipt" < reviewed.txt
node scripts/studio_offload.mjs status "$receipt"
node scripts/studio_offload.mjs collect "$receipt"
```

* `handoff` lists progress, blockers and the next action. `review` asks for one
  risk, supporting evidence and a check. `summarize` separates facts,
  uncertainties and decisions.
* Use up to 4,096 UTF-8 bytes. The model also limits the whole prompt to
  2,048 tokens and the response to 192 tokens. Keep complex excerpts shorter.
  Treat the returned advisory as a draft and check it against the evidence.
* `pending` means the Studio accepted the task. A sleeping Studio or cold
  model can delay it. `running` means the worker has a 120-second lease.
  `completed` makes the advisory available through `collect`. Compare
  `input_sha256` with the original receipt. Status queries do not include
  prompt or result text.
* If the connection drops, check the same UUID after reconnecting. For
  `not_found`, submit exactly the same bytes and job kind under that UUID.
  A different submission under the same UUID is refused. The client has no
  offline spool and never picks a different endpoint. Check `failed`,
  `cancelled`, `lease_expired`, or an unresolved intake in the Studio office
  before intentionally creating a new UUID. A failure between task completion
  and goal closure can leave the office goal active. The exact task receipt
  remains authoritative.

## Enroll the Studio once

1. Use a dedicated, non-admin Studio account with a clean, private
   MASTER-MOLD checkout. Leave its `.env` absent. Keep this checkout, storage
   and SSH key separate from the operator office. Reserve loopback port 8787
   for this one MASTER-MOLD instance. Do not run the full office installer
   alongside it. The Studio's local model service must serve
   `mlx-community/Qwen3.6-35B-A3B-4bit`, revision
   `38740b847e4cb78f352aba30aa41c76e08e6eb46`, on loopback port 18770.
   The worker checks the advertised identity before releasing input and
   again after generation. Artifact verification belongs to the model service.

2. In the dedicated Studio account's signed-in session, use Node 22 and npm
   10 from a stable installation. Run from the new checkout. These commands
   build the server only, create a new private local token, render two
   LaunchAgents and start them. They refuse to overwrite an existing setup.

```sh
(
  set -eu
  set -o pipefail
  set -C
  umask 077
  test ! -e .env
  test ! -e data/studio.sqlite
  test ! -e data/imprint/http_bearer_token
  npm ci
  node_modules/.bin/tsc -p tsconfig.json
  node --test tests/studio_offload.test.mjs
  mkdir -p data/imprint/studio-work "$HOME/Library/LaunchAgents"
  openssl rand -hex 32 > data/imprint/http_bearer_token
  for role in mcp worker
  do
    plist="$HOME/Library/LaunchAgents/com.master-mold.studio.$role.plist"
    node scripts/studio_offload.mjs launch-agent "$role" |
      plutil -convert xml1 -o - -- - > "$plist"
    plutil -lint "$plist"
  done
  for role in mcp worker
  do
    launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.master-mold.studio.$role.plist"
  done
)
```

3. Enroll a dedicated SSH key for each trusted client. Restrict each public
   key on the Studio in the dedicated account's `~/.ssh/authorized_keys`.
   Replace both paths with absolute Studio paths and the final field with
   that client's public key. Use paths without spaces for this example.

```text
restrict,command="/absolute/node /absolute/MASTER-MOLD/scripts/studio_offload.mjs receive" ssh-ed25519 CLIENT_PUBLIC_KEY
```

4. On the client, put the Studio's independently verified SSH host public
   key in `~/.ssh/known_hosts.fleet-studio-mold` under the literal name
   `fleet-studio-mold`. Check the fingerprint against the Studio console.
   Configure this separate alias in `~/.ssh/config` with the site's private
   DNS name and dedicated identity. All enrolled clients belong to one
   trust group. Anyone in that group with a receipt UUID can collect it.

```text
Host fleet-studio-mold
    HostName STUDIO_PRIVATE_DNS_NAME
    User STUDIO_DEDICATED_ACCOUNT
    IdentityFile ~/.ssh/fleet-studio-mold
    IdentitiesOnly yes
```

5. Submit a disposable fixture, disconnect the client, then collect from
   another site over VPN. Check that one task completes, the model revision
   matches and a repeat submission returns `replayed: true`. Test wake and
   reboot separately. LaunchAgents restart after login and process failure.
   They cannot wake sleeping hardware or sign in after a cold boot. Inspect
   `data/imprint/studio-{mcp,worker}.log` for startup errors. To pause, run
   `launchctl bootout "gui/$(id -u)/com.master-mold.studio.worker"` after
   current jobs finish, then do the same for `com.master-mold.studio.mcp`.
   Preserve the private database and token for recovery.

## Processing boundary

The forced SSH command accepts one version-1 JSON object on stdin with
`id` (lowercase UUIDv4), `op` (`submit`, `status` or `collect`) and
`version`. Only submit carries `kind` and `text`. It accepts no command,
path, endpoint, tool invocation or model override. The MCP bearer stays on
the Studio. The office records a read-only staged goal through
`autonomy.ide_ingress` with `record_goal_only`. This opt-in mode has no
specialist dispatch, startup bootstrap, goal execution or TriChat turn.
The worker reads the oldest pending task in its own source queue, claims
that exact task, and saves its outcome in MASTER-MOLD. It makes a single
text generation attempt per receipt and never acts on model output.
