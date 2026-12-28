# Legacy Gemini Vertex LiteLLM Framework

The Gemini API/Vertex/LiteLLM lane is **retired by default**. Antigravity's inbound
MCP connection, other IDE bridges, Gemini CLI access, and local Gemma models do
not require this framework. Default MASTER-MOLD operation neither requires nor
probes the proxy and does not fall back from a failed Gemini CLI call to the
hosted API.

The framework remains available for an explicitly requested legacy operation.
Set `TRICHAT_GEMINI_API_ENABLED=1` in the process performing that operation.
API keys, ADC files, project settings, and proxy endpoint variables alone do not
enable the lane. An opt-in permits the legacy path; it does not establish valid
credentials, a running proxy, model readiness, or authorization for unrelated
cloud requests.

This policy does not stop an independently installed proxy or delete local
credentials and configuration. Retire those host resources separately only when
their ownership and scope are established. Preserve unrelated routes and the
local Gemma/Ollama backends.

Retirement makes Google Gemini API model routes ineligible regardless of their
endpoint URL or bootstrap metadata; it does not delete the stored routes. The
established endpoint-less Gemini CLI bridge remains eligible for its separate
runtime and authentication checks. Non-Gemini Google models are unaffected.

MASTER-MOLD ships templates, but no operator-owned Google Cloud project, OAuth
token, ADC JSON, API key, or quota material.

Each operator uses their own Google login and their own project. The repo only
provides:

- a LiteLLM config template with `__GCP_PROJECT_ID__`,
  `__VERTEX_REGIONS__`, and `__ADC_PATH__` placeholders
- a macOS LaunchAgent template for persistent local startup
- an installer that renders local files under the operator's home directory
- a doctor that checks launchd, health, configured regions, and ADC quota
  project state without printing secrets

## Files

- `templates/gemini/litellm-config.yaml.template`
- `templates/gemini/com.litellm.proxy.plist.template`
- `scripts/gemini_litellm_install.sh`
- `scripts/gemini_litellm_doctor.sh`

Generated files are intentionally local-only:

- `~/.gemini/proxy/config.yaml`
- `~/Library/LaunchAgents/com.litellm.proxy.plist`
- `~/.config/gcloud/application_default_credentials.json`

Do not commit those generated files.

## Prerequisites for an Explicit Legacy Operation

Only if the legacy lane is needed, install and authenticate tools on the
operator's Mac:

```bash
python3 -m pip install --user litellm
gcloud auth application-default login
```

The installer can set the ADC quota project after login when `gcloud` is on
`PATH`.

## Install

Use a project owned by the coworker or team, not another operator's personal
project:

```bash
TRICHAT_GEMINI_API_ENABLED=1 npm run gemini:litellm:install -- \
  --project-id YOUR_GCP_PROJECT_ID \
  --regions global,us-central1,europe-west4,asia-southeast1
```

The script renders local config, writes a LaunchAgent with `RunAtLoad` and
`KeepAlive`, sets the ADC quota project, and starts the proxy. It does not copy
or print the ADC JSON.

Use `--dry-run` to render files into a test location without launchd or gcloud
changes:

```bash
TRICHAT_GEMINI_API_ENABLED=1 npm run gemini:litellm:install -- \
  --dry-run \
  --project-id YOUR_GCP_PROJECT_ID \
  --output-dir /tmp/gemini-proxy \
  --launchagents-dir /tmp/LaunchAgents
```

## Verify

These are optional legacy-lane checks, not general MASTER-MOLD or Antigravity
readiness checks. LiteLLM endpoint health audits may send requests to configured
cloud models and consume quota. A direct `curl` command bypasses MASTER-MOLD's
opt-in policy, so do not use it as a routine default health probe.

```bash
TRICHAT_GEMINI_API_ENABLED=1 npm run gemini:litellm:doctor
# Optional endpoint audit for this explicitly enabled legacy operation:
curl http://127.0.0.1:4000/health
```

The doctor reports whether launchd is running, whether the local config/plist
exist, whether ADC is present, whether the quota project is set, and how many
LiteLLM endpoints are healthy.

## Point Gemini CLI at the Proxy

If routing Gemini CLI through Vertex is part of the intended operation, first
verify the opted-in proxy and the CLI's supported authentication/configuration
path. Keep the settings scoped to that operation:

```bash
export TRICHAT_GEMINI_API_ENABLED=1
export GOOGLE_VERTEX_BASE_URL="http://127.0.0.1:4000"
export GOOGLE_CLOUD_PROJECT="YOUR_GCP_PROJECT_ID"
export GOOGLE_CLOUD_LOCATION="global"
```

Keep this as local shell state. Do not commit a real project ID into repo docs,
templates, or tracked env files.

## Security Boundary

The repo must remain safe to share with coworkers. Keep these rules:

- Never commit `application_default_credentials.json`.
- Never commit `~/.gemini/proxy/config.yaml` after it has a real project ID.
- Never commit OAuth tokens, API keys, service-account JSON, bearer tokens, or
  copied home-directory paths from a specific operator.
- Use placeholders in docs/templates and let each operator render their own
  local files.

## Gemini CLI and IDE Boundaries

The ordinary Gemini CLI bridge remains independent of this framework. Without
the opt-in, `TRICHAT_GEMINI_MODE=auto` stays on the CLI path and
`TRICHAT_GEMINI_MODE=api` refuses before an API request. Explicit opt-in allows the
legacy API behavior, which still requires its own supported credentials.

Before default CLI dispatch, the bridge refuses inherited API keys/Vertex
selectors and known saved Vertex/API authentication settings in the home or
workspace Gemini profile. It also refuses when those inspected settings cannot
be verified. It leaves the parent environment and user files unchanged; it does
not silently strip credentials or rewrite authentication. This is a guard on
the supported bridge path, not a sandbox for arbitrary custom executables or
every configuration mechanism supported by the installed CLI.

Antigravity connects to MASTER-MOLD as an inbound MCP client; it is not an
outbound Gemini API adapter. Its configured IDE connection cannot be used as
proof that a CLI, Vertex project, or hosted model route is ready. Do not reuse
another user's CLI or IDE login credentials for shared automation.
