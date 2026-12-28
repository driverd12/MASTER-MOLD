import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const launcher = new URL("../scripts/codex_mcp_stdio.sh", import.meta.url);

function withIsolatedLauncher(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "master mold stdio-"));
  try {
    fs.mkdirSync(path.join(root, "scripts"));
    fs.mkdirSync(path.join(root, "dist"));
    fs.copyFileSync(launcher, path.join(root, "scripts", "codex_mcp_stdio.sh"));
    fs.symlinkSync(new URL("../scripts/codex_dotenv.cjs", import.meta.url),
      path.join(root, "scripts", "codex_dotenv.cjs"));
    fs.writeFileSync(path.join(root, ".env"), "MASTER_MOLD_LAUNCH_TEST=hydrated\nMCP_PROXY_TRANSPORT=auto\n");
    const probe = 'console.log(JSON.stringify({cwd:process.cwd(),args:process.argv.slice(2),env:process.env.MASTER_MOLD_LAUNCH_TEST,transport:process.env.MCP_PROXY_TRANSPORT,entry:process.argv[1]}));';
    fs.writeFileSync(path.join(root, "dist", "server.js"), probe);
    fs.writeFileSync(path.join(root, "scripts", "provider_stdio_bridge.mjs"), probe);
    run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Codex launcher honors the selected proxy entrypoint and preserves spaced arguments", () => {
  withIsolatedLauncher((root) => {
    const entry = path.join(root, "scripts", "provider_stdio_bridge.mjs");
    const output = JSON.parse(execFileSync("bash", [path.join(root, "scripts", "codex_mcp_stdio.sh"), entry, "two words", "literal;$value"], { encoding: "utf8", cwd: os.tmpdir() }));
    assert.equal(output.entry, entry);
    assert.equal(fs.realpathSync(output.cwd), fs.realpathSync(root));
    assert.deepEqual(output.args, ["two words", "literal;$value"]);
    assert.equal(output.env, "hydrated");
    assert.equal(output.transport, "http");
  });
});

test("Codex launcher loads the selected dotenv file without replacing an inherited value", () => {
  withIsolatedLauncher((root) => {
    const override = path.join(root, "alternate.env");
    fs.writeFileSync(override, "MASTER_MOLD_LAUNCH_TEST='spaced value'\n");
    const env = { ...process.env, DOTENV_CONFIG_PATH: override };
    delete env.MASTER_MOLD_LAUNCH_TEST;
    const script = path.join(root, "scripts", "codex_mcp_stdio.sh");
    const probe = () => JSON.parse(execFileSync("bash", [script], { env, encoding: "utf8" }));
    assert.equal(probe().env, "spaced value");
    env.MASTER_MOLD_LAUNCH_TEST = "inherited";
    assert.equal(probe().env, "inherited");
  });
});

test("Codex proxy fails visibly when HTTP is unavailable without spawning a private server", async () => {
  let copiedRoot;
  withIsolatedLauncher((root) => {
    copiedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "master mold proxy-"));
    fs.cpSync(root, copiedRoot, { recursive: true });
  });
  const root = copiedRoot;
  const client = new Client({ name: "codex-proxy-failure-test", version: "1" });
  try {
    const entry = path.join(root, "scripts", "provider_stdio_bridge.mjs");
    fs.copyFileSync(new URL("../scripts/provider_stdio_bridge.mjs", import.meta.url), entry);
    fs.symlinkSync(new URL("../node_modules", import.meta.url), path.join(root, "node_modules"), "dir");
    const marker = path.join(root, "fallback-was-started");
    const fallback = path.join(root, "fallback.mjs");
    fs.writeFileSync(fallback, `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(marker)}, 'unexpected');`);
    await client.connect(new StdioClientTransport({
      command: "bash", args: [path.join(root, "scripts", "codex_mcp_stdio.sh"), entry], stderr: "pipe",
      env: { ...process.env, MCP_PROXY_HTTP_URL: "http://127.0.0.1:1/", MCP_PROXY_CONNECT_ATTEMPTS: "1", MCP_PROXY_STDIO_COMMAND: process.execPath, MCP_PROXY_STDIO_ARGS: JSON.stringify([fallback]) },
    }));
    await assert.rejects(client.listTools());
    assert.equal(fs.existsSync(marker), false);
  } finally {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Codex launcher retains direct STDIO behavior when no entrypoint is supplied", () => {
  withIsolatedLauncher((root) => {
    const output = JSON.parse(execFileSync("bash", [path.join(root, "scripts", "codex_mcp_stdio.sh")], { encoding: "utf8", cwd: os.tmpdir() }));
    assert.equal(fs.realpathSync(output.entry), fs.realpathSync(path.join(root, "dist", "server.js")));
    assert.deepEqual(output.args, []);
    assert.equal(output.env, "hydrated");
  });
});
