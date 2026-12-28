# Antigravity IDE Integration Guide

This guide describes the existing local Antigravity client profile for the
shared MASTER-MOLD MCP service. Verify the current IDE connection and service
responses before treating the integration as ready.

## Transport & Client Profile

- **Transport:** HTTP
- **Endpoint:** `http://127.0.0.1:8787/`
- **Config Location:** `~/.antigravity/mcp.json`

The IDE uses the existing persistent HTTP runtime and durable SQLite task board
(`hub.sqlite`). Preserve this connection when changing model-provider settings;
do not start a second MASTER-MOLD server for the IDE.

Antigravity is an inbound MCP client. This repository does not provide an
Antigravity outbound model adapter, and the IDE connection does not establish
Gemini CLI or hosted model readiness. Gemini API/Vertex/LiteLLM integration is
retired by default and is not a prerequisite for this connection. Local
Gemma/Ollama models are independent as well.

## Validating Server Readiness

Use bounded reads through the existing authenticated connection:

1. Check the service's `/ready` response and inspect its `ready` and `attention`
   fields. An HTTP success code alone does not establish readiness.
2. Discover the current MCP tool list, then call `health.tools` from the IDE.
   Verify the returned capabilities rather than relying on a fixed historical
   tool count.
3. Call `operator.brief` and a bounded `office.snapshot` using the chat's own
   office thread. Check the returned objective, task counts, and errors; a
   global fallback objective may belong to another chat.
4. Distinguish service readiness, a successful IDE tool call, and any separately
   requested executor acceptance. Record each observation with its scope.

`provider.bridge` describes the clients supported by that tool; its Gemini CLI
or other provider status is not evidence of Antigravity connectivity. There is
no required LiteLLM health check for this IDE. An explicitly requested legacy
gateway operation has its own opt-in and acceptance checks in the
[legacy framework guide](./GEMINI_VERTEX_LITELLM.md).

## IDE Configuration Setup

The existing local profile at `~/.antigravity/mcp.json` uses this shape. Preserve
other client settings when maintaining it, and verify the configuration format
supported by the installed IDE before replacing a profile:

```json
{
  "endpoint": "http://127.0.0.1:8787/",
  "bearerToken": "<your-mcp-token-from-.env>",
  "allowedOrigins": [
    "http://localhost",
    "http://127.0.0.1"
  ]
}
```

The token must match `MCP_HTTP_BEARER_TOKEN` used by the shared service, and the
request origin must be allowed by the server. Keep the actual token in local
configuration; do not copy it into committed files or diagnostic output.

## Workflow Integration

Follow `AGENTS.md` for scoped SYNAPSE-S2 recall, MASTER-MOLD brief and office
reads, durable objective registration, and verified outcome capture. Reuse the
same chat-scoped session and office-thread identity. When the IDE owns execution,
register through `autonomy.ide_ingress` in stage/recording mode with bootstrap,
autorun, ring-leader autostart, and TriChat dispatch disabled.

Use `kernel.summary` when queue pressure or executor state is relevant; keep
that observation separate from the IDE transport check. Do not enable a model
gateway or route new work merely to make a health display appear ready.
