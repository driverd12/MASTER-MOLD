# IDE and Agent Setup

This guide shows how to connect MCP-compatible IDEs/agents to the local runtime.

## Prerequisites

- Node.js 20+ installed.
- Repository built (`npm ci && npm run build`).
- Optional `.env` configured from `.env.example`.

## Connection Modes

### STDIO (single-client, simplest)

Use when one IDE/agent process launches the server.

Command:

```bash
node /absolute/path/to/repo/dist/server.js
```

Pure core without workflow hooks:

Set `MCP_DOMAIN_PACKS=none` in the client `env` block and keep the command as `node /absolute/path/to/repo/dist/server.js`. This is more portable than prefixing the command string, especially on Windows.

### HTTP (multi-client, shared local server)

Use when multiple clients should share one runtime and one SQLite state.

Start server:

```bash
npm run start:http
```

Client endpoint:

- URL: `http://127.0.0.1:8787/`
- Authorization: `Bearer <token>`

For raw client configs, set `MCP_HTTP`, `MCP_HTTP_BEARER_TOKEN`, and any other variables in the client's JSON `env` object. Do not rely on bash-only `VAR=value command` prefixes on Windows.

On macOS, `scripts/codex_mcp_stdio.sh` loads the repository environment and runs
the Node entrypoint supplied in its arguments. Pass
`scripts/provider_stdio_bridge.mjs` to connect a STDIO-only client to the shared
HTTP runtime. This explicit bridge is pinned to `MCP_PROXY_TRANSPORT=http` after
dotenv loading, so upstream failure cannot spawn a private fallback server.
Without an entrypoint argument,
the launcher retains its single-client behavior and starts `dist/server.js`.
Changing a client configuration or launcher affects its next connection; an
already-running direct STDIO server must reconnect before it uses the proxy.
The HTTP launcher only reaps orphan server processes during startup; a restart
preserves servers still owned by live IDE clients.
Maintenance also persists its resolved runtime settings, including disabled
worker launch, task recovery, goal autorun and self-drive flags, so a process
restart restores the operator's bounded execution contract. Explicit startup
bootstrap/maintenance convergence remains separately controlled by the existing
`MCP_AUTONOMY_*_ON_START` settings.
The launchd keepalive reads the enabled shared runtime configuration before
running maintenance, preserves its flags, and fails closed if configuration is
unavailable. Disabling task retry also disables stale-daemon catch-up.

Pass `permission_profile: "bounded_execute"` explicitly to objective intake
when that matches the authorized scope. Intake now persists the declared
profile. Completion reports continue only execution-mode goals; `observe`,
`recommend` and `stage` remain non-executing even when old workflow flags ask
for continuation.

For routine agent health reads, call `office.snapshot` with
`response_mode: "compact"` and optionally `max_response_bytes` (2,048–65,536;
default 12,288). The result retains task counts, maintenance state and bounded
task summaries. `response_contract` reports omitted history, truncated paths,
omitted sections and the exact returned UTF-8 byte count. Full responses remain
the default for existing Office/GUI clients; request `response_mode: "full"`
when raw detail is needed. A compact response's omitted section is unknown,
not evidence of health or absence.

## Generic MCP JSON Template (STDIO)

Many clients accept a config object like this:

```json
{
  "mcpServers": {
    "master-mold": {
      "command": "node",
      "args": ["/absolute/path/to/repo/dist/server.js"],
      "env": {
        "ANAMNESIS_HUB_DB_PATH": "/absolute/path/to/repo/data/hub.sqlite"
      }
    }
  }
}
```

Disable workflow hooks explicitly:

```json
{
  "mcpServers": {
    "master-mold-core-only": {
      "command": "node",
      "args": ["/absolute/path/to/repo/dist/server.js"],
      "env": {
        "ANAMNESIS_HUB_DB_PATH": "/absolute/path/to/repo/data/hub.sqlite",
        "MCP_DOMAIN_PACKS": "none"
      }
    }
  }
}
```

## Generic MCP JSON Template (HTTP)

```json
{
  "mcpServers": {
    "master-mold-http": {
      "url": "http://127.0.0.1:8787/",
      "headers": {
        "Authorization": "Bearer <token>",
        "Origin": "http://127.0.0.1"
      }
    }
  }
}
```

## Cursor/IDE Client Notes

For IDE clients that expose MCP settings UI:

1. Add a new MCP server.
2. Choose STDIO or HTTP.
3. Paste the command/URL templates above.
4. Verify by listing tools and confirming `health.tools` appears.
5. Verify `pack.hooks.list` returns the default `agentic.*` planner and verifier hooks.

## Claude Desktop-Style Config Notes

If your client uses a `mcpServers` config file, adapt the STDIO template exactly and point to `dist/server.js`.

## Agent Prompting Baseline

Use this starter instruction set for local agents:

1. Read context first via `knowledge.query` / `retrieval.hybrid`.
2. For mutating operations, always include idempotency metadata.
3. Open a run ledger for significant workflows.
4. Use `lock.acquire` for shared mutable entities.
5. Persist summaries and decisions (`memory.append`, `decision.link`, `adr.create`).
6. Run `preflight.check` and `postflight.verify` around risky changes.
7. Attach `time.stamp` provenance to significant run starts, checkpoints, handoffs, and completions.
8. Keep active context bounded: checkpoint at 40-50% of the effective window, offload before 60%, hand off or compact by 70%, and avoid routine 1M+ token windows. See [Context Budget and Time Discipline](./CONTEXT_BUDGET_AND_TIME_DISCIPLINE.md).

## Desktop-Control Fallback

MASTER MOLD can control the local macOS desktop through MCP tools when a client shell is stale or when visible app interaction is required.

Primary tools:

- `desktop.control` - enable and heartbeat host-control capability.
- `desktop.observe` - inspect frontmost app, clipboard, or screenshots.
- `desktop.act` - open apps, set clipboard, paste, type, and press keys.
- `desktop.listen` - optional microphone lane, disabled unless explicitly allowed.

Use this lane as a fallback, not as the default command runner. The reliable pattern is to paste commands into real Terminal, redirect output to `/tmp/...`, then `pbcopy` the result so the agent can read it with `desktop.observe`.

Reference:

- [Desktop Control Agent Protocol](./DESKTOP_CONTROL_AGENT_PROTOCOL.md)

## Setup Validation Checklist

Run these checks from your client:

1. `health.tools`
2. `health.storage`
3. `memory.append`
4. `memory.search`
5. `pack.hooks.list`

## Provider Bridge Shortcut

To export or install client-facing MCP config bundles from the server itself, use:

```bash
npm run providers:status
npm run providers:export
```

Truth boundary:

- Cursor, Codex, Claude CLI, Gemini CLI, and GitHub Copilot CLI can be configured as MCP clients here.
- Claude CLI installs through the native `claude mcp` flow and now uses the resilient stdio proxy entry on this host, with truthful configured-vs-authenticated/runtime-ready reporting.
- ChatGPT/OpenAI custom MCP is documented as a remote-only path, not a fake local install.

## Claude CLI + Codex symbiosis

This repo now supports a combined operator path where Claude Code can run visibly in Terminal while Claude and Codex are also targeted programmatically through the MCP ingress layer.

Primary entrypoints:

1. Visible Claude launcher: `npm run claude:terminal`
2. Direct targeted ingress: `./scripts/autonomy_ide_ingress.sh --agent codex --agent claude -- "..." `
3. Agent Office GUI: use the `Bridge targets` controls in the intake desk

Reference guide:

- [Claude CLI + Codex Symbiosis](./CLAUDE_CODEX_SYMBIOSIS.md)

Use that guide for:

1. exact shell commands
2. HTTP payload shape with `trichat_agent_ids`
3. files implementing the capability
4. runtime prerequisites and current failure modes
5. recommended operator workflow for visible Claude plus targeted Codex/Claude dispatch

## Common Troubleshooting

- `Unknown tool`:
  - Confirm `MCP_DOMAIN_PACKS` is not set to `none` unless you want the pure core runtime, then reconnect client.
- HTTP 401:
  - Validate bearer token matches server env.
- DB lock/busy errors:
  - Use one shared DB path and avoid direct SQLite writes from clients.
- Tool registration drift:
  - Restart server after updating `.env` or pack list.
