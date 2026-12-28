import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const entrypoint = new URL("../scripts/provider_stdio_bridge.mjs", import.meta.url);

async function bounded(promise, description, ms = 4000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(description)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fixture(t, mode = "ready") {
  const methods = [];
  const calls = { initialized: 0, dispatched: 0, rejected: 0 };
  let session = 0;
  const streams = new Set();
  let firstRequest;
  const requested = new Promise(resolve => { firstRequest = resolve; });
  const server = http.createServer(async (req, res) => {
    methods.push(req.method);
    firstRequest();
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(": fixture stream stays open\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    if (mode === "pending") return; // An initialize that never settles without cancellation.
    if (mode === "retry") { res.writeHead(503); res.end(); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    if (message.id === undefined) { res.writeHead(202); res.end(); return; }
    if (message.method === "initialize") {
      calls.initialized++;
    } else if (req.headers["mcp-session-id"] !== String(session)) {
      calls.rejected++;
      res.writeHead(404); res.end("Unknown MCP session"); return;
    } else if (message.method === "tools/call") {
      calls.dispatched++;
      if (mode === "ambiguous") {
        res.writeHead(500); res.end("Unknown outcome"); return;
      }
    }
    const result = message.method === "initialize"
      ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "local-fixture", version: "1" } }
      : message.method === "tools/list"
        ? { tools: [{ name: "fixture.echo", description: "Local test only", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: "fixture-response" }] };
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": String(session) });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(process.execPath, [entrypoint.pathname], {
    env: {
      ...process.env,
      MCP_PROXY_TRANSPORT: "http",
      MCP_PROXY_HTTP_URL: `http://127.0.0.1:${server.address().port}/`,
      MCP_PROXY_HTTP_ORIGIN: "http://127.0.0.1",
      MCP_PROXY_HTTP_BEARER_TOKEN: "local-fixture-only",
      MCP_PROXY_CONNECT_ATTEMPTS: "50",
      MCP_PROXY_CONNECT_DELAY_MS: "3000",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await bounded(exited, "fixture child cleanup timed out");
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  let id = 0;
  const responses = new Map();
  const lines = readline.createInterface({ input: child.stdout });
  lines.on("line", line => {
    const message = JSON.parse(line);
    responses.get(message.id)?.(message);
  });
  async function request(method, params) {
    const requestId = ++id;
    const response = new Promise(resolve => responses.set(requestId, resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params })}\n`);
    const message = await bounded(response, `No ${method} response`);
    responses.delete(requestId);
    assert.equal(message.error, undefined);
    return message.result;
  }
  async function initialize() {
    await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fixture-client", version: "1" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }
  async function expectNaturalExit(timeoutMs = 4000) {
    child.stdin.end();
    const [code, signal] = await bounded(exited, "Bridge did not exit naturally on stdin EOF", timeoutMs);
    assert.equal(code, 0, stderr);
    assert.equal(signal, null, "EOF must not require a signal");
    assert.equal(methods.includes("DELETE"), false, "Do not terminate the shared server session");
    assert.equal(server.listening, true, "Upstream server must remain available");
  }
  return { child, request, initialize, expectNaturalExit, requested, methods, streams, server,
    calls, expireSession: () => { session++; } };
}

test("a live bridge renews one rejected HTTP session for concurrent list and tool calls", async t => {
  const f = await fixture(t);
  await f.initialize();
  await f.request("tools/list", {});
  f.expireSession();
  const [list, call] = await Promise.all([
    f.request("tools/list", {}),
    f.request("tools/call", { name: "fixture.echo", arguments: {} }),
  ]);
  assert.equal(list.tools[0].name, "fixture.echo");
  assert.equal(call.content[0].text, "fixture-response");
  assert.equal(f.calls.initialized, 2);
  assert.equal(f.calls.dispatched, 1);
  assert.ok(f.calls.rejected > 0);
});

test("an upstream failure after tool dispatch preserves the error without replay", async t => {
  const f = await fixture(t, "ambiguous");
  await f.initialize();
  await assert.rejects(f.request("tools/call", { name: "fixture.echo", arguments: {} }), /Unknown outcome/);
  assert.equal(f.calls.initialized, 1);
  assert.equal(f.calls.dispatched, 1);
});

test("stdin EOF closes an established HTTP stream after successful tool forwarding", async t => {
  const f = await fixture(t);
  await f.initialize();
  assert.equal((await f.request("tools/list", {})).tools[0].name, "fixture.echo");
  assert.equal((await f.request("tools/call", { name: "fixture.echo", arguments: {} })).content[0].text, "fixture-response");
  for (let i = 0; i < 50 && f.streams.size === 0; i++) await delay(10);
  assert.equal(f.streams.size, 1, "Test must exercise an open SSE stream");
  await f.expectNaturalExit();
  for (let i = 0; i < 50 && f.streams.size !== 0; i++) await delay(10);
  assert.equal(f.streams.size, 0);
});

test("stdin EOF cancels upstream initialization that has not returned", async t => {
  const f = await fixture(t, "pending");
  await bounded(f.requested, "No upstream initialize request");
  await f.expectNaturalExit();
  assert.equal(f.methods.length, 1, "No retry after cancellation");
});

test("stdin EOF cancels the retry delay without another connection attempt", async t => {
  const f = await fixture(t, "retry");
  await bounded(f.requested, "No failed upstream request");
  await delay(50);
  // This must finish before the configured 3000ms retry delay can expire.
  await f.expectNaturalExit(1000);
  assert.equal(f.methods.length, 1, "No retry after EOF");
});

test("stdin already closed before startup exits without a signal", async t => {
  const f = await fixture(t);
  await f.expectNaturalExit();
});
