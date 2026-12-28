import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

const run = promisify(execFile);
const cli = new URL("../scripts/mcp_tool_call.mjs", import.meta.url).pathname;

async function readFixture(t, phaseMs) {
  const closed = [];
  let dispatched = 0;
  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer fixture-only") return res.writeHead(401).end();
    if (req.method === "DELETE") {
      closed.push(req.headers["mcp-session-id"]);
      return res.writeHead(200).end();
    }
    if (req.method === "GET") return res.writeHead(405).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks));
    if (message.id === undefined) return res.writeHead(202).end();
    let result;
    if (message.method === "initialize") {
      result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} },
                 serverInfo: { name: "fixture", version: "1" } };
    } else {
      assert.equal(message.method, "tools/call");
      assert.equal(message.params.name, "mutation.check");
      dispatched++;
      result = { content: [{ type: "text", text: '{"exists":false}' }] };
    }
    await delay(phaseMs);
    if (res.destroyed) return;
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-read" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function call(timeout) {
    return run(process.execPath, [cli, "--transport", "http", "--url",
      `http://127.0.0.1:${server.address().port}/`, "--tool", "mutation.check", "--args", "{}",
      "--max-attempts", "3", "--timeout-ms", String(timeout)], {
      timeout: 4000, env: { ...process.env, MCP_HTTP_BEARER_TOKEN: "fixture-only" },
    });
  }
  return { call, closed, count: () => dispatched };
}

test("one-shot HTTP read disposes only its own authenticated session", async t => {
  const f = await readFixture(t, 0);
  const { stdout } = await f.call(1500);
  assert.deepEqual(JSON.parse(stdout), { exists: false });
  assert.deepEqual(f.closed, ["fixture-read"]);
  assert.equal(f.count(), 1);
});

test("scoped reads share one deadline across connect, call and retries", async t => {
  const f = await readFixture(t, 250);
  await assert.rejects(f.call(420), error => /timeout|timed out/i.test(error.stderr));
  assert.equal(f.count(), 1);
  assert.deepEqual(f.closed, ["fixture-read"]);
});
