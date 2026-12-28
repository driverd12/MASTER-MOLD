#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_ROOT}"

export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
# Provider installs can pass the HTTP proxy entrypoint here. Preserve that
# choice so each client does not silently start another authoritative server.
if [[ $# -gt 0 ]]; then
  if [[ "$1" == "${REPO_ROOT}/scripts/provider_stdio_bridge.mjs" || "$1" == "scripts/provider_stdio_bridge.mjs" ]]; then
    # The dotenv preload preserves exported values, including this HTTP-only route.
    export MCP_PROXY_TRANSPORT=http
  fi
  exec node --require "${REPO_ROOT}/scripts/codex_dotenv.cjs" "$@"
fi
exec node --require "${REPO_ROOT}/scripts/codex_dotenv.cjs" dist/server.js
