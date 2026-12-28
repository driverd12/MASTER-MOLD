# Office health on the coordinating M2

The existing worker registration for the 48 GB M4 uses the SSH destination `operator@Worker-A.local`. Across sites, the M2 SSH configuration resolves that exact destination through the same private route and pinned host key as `m4-cluster`. Keep the managed alias, the dedicated known-hosts file and the actual DHCP address in agreement. Do not accept a replacement key on a name match alone.

## What runs

The coordinating M2 user LaunchAgent `com.master-mold.m4.fabric-health` samples that one approved worker at login and every 180 seconds while signed in and awake. It opens no listener. It checks the registered address, absolute workspace and approval, strict SSH host key, remote hardware UUID, login, machine name, M4 configuration, health endpoint identity and time, and actual host resource profile. The measured time includes SSH setup and profiling. The health endpoint checks process liveness. The worker heartbeat describes host resources. Check a particular workload separately.

A confirmed sample updates only telemetry through the existing authenticated loopback office's `worker.fabric` tool. Confirmation requires reading back the exact timestamp and values. An unconfirmed call gets a readback and no repeated write. No connection, expired approval or identity change means no heartbeat. The office expires a disconnected worker according to its normal decay policy. The 36 GB M4 remains available through its enrolled inference, compute, embedding and replica interfaces. This poll does not enroll it as an arbitrary shell worker.

## Verify and maintain

From the MASTER-MOLD checkout on the M2, run the first two commands to inspect live data and the installed schedule. The last command publishes one fresh verified heartbeat.

```sh
node scripts/m4_fabric.mjs check
launchctl print "gui/$(id -u)/com.master-mold.m4.fabric-health"
node scripts/m4_fabric.mjs once
```

Use `node scripts/m4_fabric.mjs launch-agent` to render JSON for the current absolute Node and checkout paths. Recreate the user plist after a runtime move. To suspend sampling run `launchctl bootout "gui/$(id -u)/com.master-mold.m4.fabric-health"`. Resume with `launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.master-mold.m4.fabric-health.plist"`. No bearer token belongs in a plist or job log.

The controller must run the compiled SSH quoting and benchmark workspace changes together. They preserve script failure status and map suites to the registered remote checkout even when that directory is absent on the controller. Remote suites must still use a compatible worker revision. The local control-plane acceptance suite always runs on the M2. A current healthy worker alone does not establish a passing control-plane evaluation.

After building, run `node --test tests/m4_fabric.test.mjs tests/m4_remote_execution.test.mjs tests/m4_mlx_heartbeat.test.mjs tests/worker_fabric_heartbeat_decay.test.mjs tests/local_host_profile.test.mjs`. Validate the worker registry and authenticated live readiness independently. Check the evaluation score and due flags and inspect any attention items.

## Inspect recent samples

Run `node scripts/m4_fabric.mjs history` from the M2 office checkout. The existing three-minute check keeps up to 480 samples in owner-only `data/imprint/m4-fabric-samples.json`. It uses the existing office replies. It keeps time, host state, available memory, swap usage and remote confirmation. A missing reply is unknown. A gap longer than 270 seconds or a stale last sample means the series cannot establish continuous availability. This history covers the M2 and registered 48 GB M4. It does not prove application readiness or Thunderbolt performance.

To repeat the deployed acceptance benchmark through the authenticated office, call `benchmark.run` with suite ID `m4.worker.acceptance`, host ID `worker-a` and a fresh mutation identity. The host and workspace checks precede the worker's existing host profile and heartbeat tests. Confirm the host in the result, successful exit and test count. This runs on the worker checkout. The controller's own tests cover the SSH wrapper and mapping.
