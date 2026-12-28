#!/usr/bin/env node

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { setTimeout as sleep } from "node:timers/promises";

function readEnv(name, fallback = "") {
  const value = process.env[name];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

async function closeRemote({ client, transport }) {
  await Promise.allSettled([transport.close(), client.close()]);
}

async function connectTransport(client, transport, mode, endpoint, signal) {
  const remote = { client, transport, mode, endpoint, requests: 0, expired: false };
  const onAbort = () => { void closeRemote(remote); };
  signal.throwIfAborted();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await client.connect(transport);
    signal.throwIfAborted();
    return remote;
  } catch (error) {
    await closeRemote(remote);
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function readJsonArrayEnv(name) {
  const raw = readEnv(name);
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
  } catch {
    return [];
  }
}

async function connectRemoteHttpClient(signal) {
  const baseUrl = readEnv("MCP_PROXY_HTTP_URL", readEnv("TRICHAT_MCP_URL", "http://127.0.0.1:8787/"));
  const origin = readEnv("MCP_PROXY_HTTP_ORIGIN", readEnv("TRICHAT_MCP_ORIGIN", "http://127.0.0.1"));
  const bearerToken = readEnv("MCP_PROXY_HTTP_BEARER_TOKEN", readEnv("MCP_HTTP_BEARER_TOKEN", ""));
  const client = new Client(
    { name: "master-mold-provider-stdio-bridge", version: "1.0.0" },
    { capabilities: {} }
  );
  const headers = {
    Origin: origin,
    ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
  };
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: { headers },
  });
  return connectTransport(client, transport, "http", baseUrl, signal);
}

async function connectRemoteStdioClient(signal) {
  const command = readEnv("MCP_PROXY_STDIO_COMMAND");
  const args = readJsonArrayEnv("MCP_PROXY_STDIO_ARGS");
  if (!command) {
    throw new Error("MCP_PROXY_STDIO_COMMAND is not configured.");
  }
  const cwd = readEnv("MCP_PROXY_STDIO_CWD");
  const dbPath = readEnv("MCP_PROXY_STDIO_DB_PATH");
  const env = {
    ...process.env,
    ...(dbPath ? { ANAMNESIS_HUB_DB_PATH: dbPath } : {}),
  };
  const client = new Client(
    { name: "master-mold-provider-stdio-bridge", version: "1.0.0" },
    { capabilities: {} }
  );
  const transport = new StdioClientTransport({
    command,
    args,
    ...(cwd ? { cwd } : {}),
    env,
    stderr: "pipe",
  });
  return connectTransport(client, transport, "stdio", command, signal);
}

async function connectRemoteClient(signal) {
  const preferred = readEnv("MCP_PROXY_TRANSPORT", "auto").toLowerCase();
  const maxAttempts = Number.parseInt(readEnv("MCP_PROXY_CONNECT_ATTEMPTS", "8"), 10);
  const retryDelayMs = Number.parseInt(readEnv("MCP_PROXY_CONNECT_DELAY_MS", "500"), 10);
  const strategies =
    preferred === "http"
      ? [connectRemoteHttpClient]
      : preferred === "stdio"
        ? [connectRemoteStdioClient]
        : [connectRemoteHttpClient, connectRemoteStdioClient];
  let lastError = null;

  for (let attempt = 1; attempt <= Math.max(1, maxAttempts); attempt += 1) {
    for (const connectStrategy of strategies) {
      signal.throwIfAborted();
      try {
        return await connectStrategy(signal);
      } catch (error) {
        signal.throwIfAborted();
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    if (attempt < maxAttempts) {
      await sleep(Math.max(100, retryDelayMs), undefined, { signal });
    }
  }

  throw lastError ?? new Error("Unable to connect provider stdio bridge to an MCP upstream.");
}

async function main() {
  const server = new Server(
    { name: "master-mold-provider-stdio-bridge", version: "1.0.0" },
    {
      capabilities: {
        tools: { listChanged: false },
      },
      instructions: `Proxy MCP bridge forwarding tools to ${readEnv("MCP_PROXY_HTTP_URL", readEnv("TRICHAT_MCP_URL", "http://127.0.0.1:8787/"))}.`,
    }
  );

  const upstreamAbort = new AbortController();
  let remotePromise = null;
  const getRemote = (connect = connectRemoteClient) => {
    upstreamAbort.signal.throwIfAborted();
    if (!remotePromise) {
      remotePromise = connect(upstreamAbort.signal).catch((error) => {
        remotePromise = null;
        throw error;
      });
    }
    return remotePromise;
  };

  async function forward(operation, reconnect = false) {
    const generation = getRemote(reconnect ? connectRemoteHttpClient : connectRemoteClient);
    const remote = await generation;
    remote.requests++;
    try {
      return await operation(remote.client);
    } catch (error) {
      // The MASTER-MOLD HTTP listener rejects an expired session before tool dispatch.
      if (reconnect || remote.mode !== "http" || !(error instanceof StreamableHTTPError) ||
          error.code !== 404 || error.message !== "Streamable HTTP error: Error POSTing to endpoint: Unknown MCP session") {
        throw error;
      }
      if (remotePromise === generation) {
        remotePromise = null;
        remote.expired = true;
      }
      return forward(operation, true);
    } finally {
      remote.requests--;
      if (remote.expired && remote.requests === 0) void closeRemote(remote);
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const result = await forward(client => client.listTools(request.params ?? {}));
    return {
      tools: result.tools,
      ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    return forward(client => client.callTool(request.params));
  });

  let shutdownPromise;
  const shutdown = () => {
    shutdownPromise ??= (async () => {
      upstreamAbort.abort(new Error("Provider STDIO bridge is closing."));
      try {
        await server.close();
      } catch {}
      const remote = await remotePromise?.catch(() => null);
      if (remote) await closeRemote(remote);
    })();
    return shutdownPromise;
  };

  // The SDK's STDIO transport does not close upstream resources on stdin EOF.
  // Cancel even an unfinished connect/retry, without terminating the shared server.
  process.stdin.once("end", () => { void shutdown(); });
  process.stdin.once("close", () => { void shutdown(); });
  process.on("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  const stdioTransport = new StdioServerTransport();
  await server.connect(stdioTransport);
  if (!upstreamAbort.signal.aborted) void getRemote().catch(() => {});
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack || error.message : String(error);
  process.stderr.write(`[provider-stdio-bridge] ${message}\n`);
  process.exit(1);
});
