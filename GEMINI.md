# MASTER MOLD Gemini Instructions

MASTER MOLD is a **local-first MCP server runtime** designed for high-confidence autonomous execution. Gemini is an **inbound MCP client** utilizing this control plane.

## Core Mandates

- **MCP First**: Always prefer existing MCP tools over ad hoc shell workflows.
- **One Ingress Lane**: Route all new operator/IDE objectives through `autonomy.ide_ingress`. Do not invent second ingress paths.
- **Durable Truth**: `autonomy.ide_ingress`, MCP artifacts, and SQLite-backed state are canonical. Visible terminals are collaboration surfaces, not alternate stores.
- **Evidence-Driven**: Do not treat vague plans or prompt echoes as success. Require explicit evidence for all completed work.
- **Anti-Recursive**: `autonomy.maintain` is for bounded upkeep only. It must **not** perform recursive self-improvement or auto-promote org programs.

## Build & Test

```bash
npm run build                  # TypeScript compile (tsc)
npm run start:http             # Start server on HTTP port 8787
npm run test                   # Full suite: build + Python bridges + Node integration tests
npm run providers:status       # Check provider bridge connectivity
npm run autonomy:status        # Check autonomy fabric status
npm run production:doctor      # Full production readiness check
```

## MCP Workflow

1.  **Orient**: Start with `operator.brief` for the current bounded objective.
2.  **Inspect**: Use `office.snapshot` or `kernel.summary` for live system state.
3.  **Council**: Prefer the local-first council before escalating to hosted providers:
    - `implementation-director`
    - `research-director`
    - `verification-director`
    - `local-imprint`
    - Local Ollama/MLX is the default first-pass lane; escalate to hosted bridges only when explicit or when local evidence is insufficient.
4.  **Execute**: Use GSD-style work packets via `task.compile` or `autonomy.command`.

## Time and Context Budget Discipline

- Use `time.stamp` at the start of significant work, at 30-minute checkpoints, before owner/client/model handoffs, before and after risky or long-running operations, and at completion.
- Treat the active context window as short-term working memory, not as the durable record. Do not use 1M+ token windows as the default operating mode.
- Keep routine agent work under 40% of the effective context window when possible; checkpoint at 40-50%, force durable offload at 50-60%, hand off or compact by 60-70%, and treat 80% as a hard stop unless the operator approves a source-corpus exception.
- Write compact, source-backed notes through MCP surfaces before context gets crowded: `memory.append`, `transcript.squish`, `artifact.record`, `decision.link`, `adr.create`, `imprint.snapshot`, run ledgers, and task records.
- See `docs/CONTEXT_BUDGET_AND_TIME_DISCIPLINE.md` for the full policy and recovery note format.

## Desktop-Control Fallback

MASTER MOLD can operate the local macOS desktop through `desktop.control`, `desktop.observe`, `desktop.act`, and `desktop.listen`.

Use this lane when the normal shell is stale, pointed at a missing path, or when a visible Terminal/Cursor/Codex interaction is required. Prefer clipboard-paste Terminal commands that redirect output to `/tmp/...` and copy results back with `pbcopy`; record meaningful outcomes back into MCP artifacts, tasks, run ledgers, memories, or decisions. See `docs/DESKTOP_CONTROL_AGENT_PROTOCOL.md` for the full protocol.

## Execution Rules (Non-Negotiables)

- **Work Packets**: Must have one owner, bounded objective, explicit success criteria, explicit evidence requirements, explicit rollback notes, and an explicit stop condition.
- **Confidence**: Lower confidence when evidence is thin or the plan is underspecified.
- **Continuity**: Preserve continuity in MCP artifacts, memory, and local repo guidance as goals evolve.
- **Safety**: If credentials, external auth, or human approval is required, record the blocker and stop.

## Agent Prompting Baseline

1.  **Context**: Read context first via `knowledge.query` or `retrieval.hybrid`.
2.  **Idempotency**: Always include idempotency metadata for mutating actions.
3.  **Ledger**: Open a run ledger (`run.begin`) for significant workflows.
4.  **Locking**: Use `lock.acquire` for shared mutable entities.
5.  **Persistence**: Record summaries and decisions with `memory.append`, `decision.link`, and `adr.create`.
6.  **Verification**: Use `preflight.check` and `postflight.verify` around risky changes.
7.  **Time**: Attach `time.stamp` provenance to significant run starts, checkpoints, handoffs, and completions.
8.  **Context budget**: Offload compact notes before the working frame reaches 60% of its effective window; do not rely on forced compaction for continuity.

## Architecture Map

```
src/server.ts           → MCP kernel entry point, tool registry
src/tools/              → All MCP tool implementations
src/domain-packs/       → Optional domain-specific tool packs (e.g., agentic)
src/transports/         → HTTP / stdio transport layer
src/control_plane*.ts   → Goal/plan/task execution control plane
src/trichat_roster.ts   → Agent roster and office orchestration
bridges/                → IDE and CLI bridge adapters (Python + Node)
data/hub.sqlite         → Primary durable state store (SQLite)
```

## Key Conventions

- **Transport**: Default HTTP on `8787` with bearer token auth.
- **State**: All durable state lives in SQLite (`data/hub.sqlite`). Do not bypass MCP tools to write directly to it.
- **Learning**: `agent.learning_summary` and `kernel.summary.learning` are the canonical surfaces for bounded per-agent lessons.
- **Truth Boundary**: Cursor, Codex, Claude CLI, Gemini CLI, and GitHub Copilot CLI are valid MCP clients. ChatGPT/OpenAI custom MCP is remote-only.
- **Operator Surface**: Prefer the visible office launchers (`npm run trichat:office:web`, `npm run agentic:suite`) when humans need reassurance about live agent activity.
- **Visible Claude Mirror**: On macOS, explicit Claude-targeted ingress may mirror into the visible Claude terminal when `TRICHAT_VISIBLE_CLAUDE_MIRROR_ON_INGRESS=1`, but that mirror is still non-canonical.

## Infrastructure: CLI/IDE Access and the Retired API Gateway

Gemini API/Vertex/LiteLLM is retired by default. The Gemini CLI bridge remains
available independently, and Antigravity connects as an inbound MCP client to
the shared authenticated service at `http://127.0.0.1:8787/`. An IDE connection
does not create an outbound Gemini adapter or prove hosted model readiness.

Without explicit opt-in, `TRICHAT_GEMINI_MODE=auto` uses only the CLI, and
`TRICHAT_GEMINI_MODE=api` refuses before an API call. Credentials and leftover
proxy/project environment variables alone do not restore API fallback or
activate a gateway health probe.

The default CLI bridge refuses before dispatch when it sees inherited API
keys/Vertex selectors, known saved Vertex/API authentication, or inspected
settings it cannot verify. Parent environment values and user files remain
unchanged. Custom executables and other CLI-specific configuration mechanisms
are not sandboxed by this guard; do not claim that it proves every possible CLI
execution avoids cloud APIs.

Only a separately requested legacy operation should set
`TRICHAT_GEMINI_API_ENABLED=1`. That lane has its own credentials, proxy
configuration, and current health checks; the repository does not require a
fixed number of endpoints. See `docs/GEMINI_VERTEX_LITELLM.md` for the opt-in
workflow. Its health audits can send requests to cloud models and consume quota.

Preserve the operator's existing Gemini CLI settings and IDE MCP profile.
Do not force `vertex-ai` authentication, rewrite those profiles to use port 4000,
or remove independently owned credentials/services as a side effect of this
policy. Keep project identities, generated proxy configuration, ADC JSON, and
API credentials out of tracked files and diagnostic output.

**Gemma Local** (`gemma-local`) uses Ollama independently of this gateway. Keep
its `gemma3:4b` and `gemma3:12b` backends and unrelated routes intact; require
actual model availability before presenting the local lane as ready.

## Setup Validation Checklist

Use the checks relevant to the current task to verify environment readiness:

1. `health.tools`
2. `health.storage`
3. `provider.bridge`
4. `kernel.summary`
5. `office.snapshot`
6. `migration.status`
7. `pack.hooks.list`
8. `trichat.summary`

`health.litellm_proxy` is optional and relevant only to a deliberately enabled
legacy gateway. Its default retired status is not an outage. Do not run raw
proxy health requests as a routine IDE check; they bypass MASTER-MOLD's opt-in
policy and may audit cloud endpoints.

## Breadcrumbs

- See `AGENTS.md` for the full mission and agent roster strategy.
- See `README.md` for high-level project overview.
- See `docs/COWORKER_QUICKSTART_CURSOR_CODEX.md` for environment setup.
- See `docs/GEMINI_VERTEX_LITELLM.md` only for an explicitly requested legacy API/gateway operation.
- See `config/trichat_agents.json` for the full agent roster (currently 14 agents including Gemma Local).
