#!/usr/bin/env node
// M2 client for the operator's existing pinned SSH login. The dedicated
// forced-command client remains available in m4_offload.mjs for other accounts.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createM4 } from "./m4_offload.mjs";
import { validate } from "./studio_offload.mjs";
import { deliver, recover } from "./m4_journal.mjs";

export function exchange(request, spawn = spawnSync, timeout = 30000) {
  validate(request);
  const fields = [request.op, ...(request.op === "submit" ? [request.kind] : []), request.id];
  // All arguments are validated enums or a UUID. Only stdin carries text.
  const command = 'cd "$HOME/Documents/Playground/Agentic Playground/MASTER-MOLD" && ' +
    'exec /opt/homebrew/opt/node@22/bin/node scripts/m4_offload.mjs local ' + fields.join(" ");
  return createM4().send(request, (ssh, _args, options) => spawn(ssh, [
    "-T", "-S", "none", "-oBatchMode=yes", "-oIdentitiesOnly=yes", "-oStrictHostKeyChecking=yes",
    "-oHostKeyAlias=Worker-A.local", "-oUserKnownHostsFile=~/.ssh/known_hosts_macbook_peer",
    "-oGlobalKnownHostsFile=/dev/null", "-oUpdateHostKeys=no", "-oVerifyHostKeyDNS=no",
    "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes",
    "-oConnectTimeout=5", "-oConnectionAttempts=1", "m4-cluster", command,
  ], { ...options, timeout, input: request.text ?? "" }));
}

export async function parse(args, stream) {
  const [op, first, second] = args;
  if (op === "submit" && args.length === 3) {
    const bytes = [];
    let total = 0;
    for await (const part of stream) {
      total += part.length;
      if (total > 4096) throw new Error("size");
      bytes.push(part);
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(bytes));
    return validate({ op, version: 1, kind: first, id: second, text });
  }
  if (["status", "collect"].includes(op) && args.length === 2)
    return validate({ op, version: 1, id: first });
  throw new Error("usage");
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  let request;
  try {
    const [action, ...args] = process.argv.slice(2);
    const transport = (job, timeout) => exchange(job, spawnSync, timeout);
    if (action === "recover") console.log(JSON.stringify(recover(args, transport)));
    else {
      request = await parse([action, ...args], process.stdin);
      console.log(JSON.stringify(deliver(request, transport)));
    }
  } catch {
    if (process.argv[2] === "recover") {
      console.error(JSON.stringify({ version: 1, error: "recovery_unavailable" }));
    } else if (request) console.error("Unconfirmed. Inspect the original receipt with fleet-mold status " + request.id);
    else console.error("Use fleet-mold submit review|summarize|handoff UUIDv4 < reviewed.txt (up to 4096 non-sensitive bytes), or fleet-mold status|collect UUIDv4.");
    process.exitCode = 1;
  }
}
