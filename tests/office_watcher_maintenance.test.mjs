import assert from "node:assert/strict";
import test from "node:test";
import {
  ensureHttp,
  kickstartMcpViaDarwinLaunchd,
  parseMcpLaunchdDisabledState,
  readMcpLaunchdDisabledState,
} from "../scripts/agent_office_gui.mjs";

const LABEL = "com.master-mold.mcp.server";
const DOMAIN = "gui/501";
const dictionary = (value) => `disabled services = {\n${value}\n}\n`;

function harness(initialState = "enabled", { launchStatus = 0 } = {}) {
  const h = { state: initialState, calls: [], detached: 0, waits: [] };
  h.run = (command, args) => {
    assert.equal(command, "launchctl");
    h.calls.push([...args]);
    if (args[0] === "print-disabled") {
      assert.deepEqual(args, ["print-disabled", DOMAIN]);
      return { status: 0, stdout: h.state === "unknown" ? "unreadable format" : dictionary(h.state === "absent" ? '"com.other.job" => true' : `"${LABEL}" => ${h.state === "disabled"}`) };
    }
    h.onAction?.(args);
    return { status: launchStatus };
  };
  h.readState = () => readMcpLaunchdDisabledState({ platform: "darwin", localTarget: true, domain: DOMAIN, run: h.run });
  h.startLaunchd = () => kickstartMcpViaDarwinLaunchd({ localTarget: true, domain: DOMAIN, plist: "/fixture/server.plist", exists: () => true, run: h.run, readState: h.readState });
  h.options = {
    action: "watch",
    launchable: async () => false,
    localTarget: () => true,
    readState: h.readState,
    startLaunchd: h.startLaunchd,
    startDetached: () => { h.detached += 1; },
    wait: async (ms) => { h.waits.push(ms); return false; },
  };
  h.actions = () => h.calls.filter(([action]) => action !== "print-disabled");
  return h;
}

test("launchd parser distinguishes the exact label and rejects ambiguous state", () => {
  assert.equal(parseMcpLaunchdDisabledState(dictionary(`"${LABEL}" => true`)), "disabled");
  assert.equal(parseMcpLaunchdDisabledState(dictionary(`"${LABEL}" => false`)), "enabled");
  assert.equal(parseMcpLaunchdDisabledState(dictionary(`"${LABEL}.other" => true\n"prefix.${LABEL}" => true`)), "absent");
  assert.equal(parseMcpLaunchdDisabledState(dictionary("")), "absent");
  for (const value of ["", "permission denied", `"${LABEL}" => true`, dictionary(`"${LABEL}" => maybe`), dictionary(`"${LABEL}" => false\n"${LABEL}" => true`)]) {
    assert.equal(parseMcpLaunchdDisabledState(value), "unknown");
  }
});

test("disabled watcher performs no bootstrap, enable, kickstart or detached spawn", async () => {
  const h = harness("disabled");
  assert.equal(await ensureHttp(h.options), false);
  assert.deepEqual(h.actions(), []);
  assert.equal(h.detached, 0);
  assert.equal(h.calls.length, 1);
  assert.equal(h.startLaunchd(), false, "Direct watch launchd entry also respects maintenance");
  assert.deepEqual(h.actions(), []);
});

test("enabled watcher recovers only the exact job without enabling it", async () => {
  const h = harness("enabled");
  h.options.wait = async (ms) => ms === 20000;
  assert.equal(await ensureHttp(h.options), true);
  assert.deepEqual(h.actions(), [["bootstrap", DOMAIN, "/fixture/server.plist"], ["kickstart", `${DOMAIN}/${LABEL}`]]);
  assert.equal(h.detached, 0);
});

test("valid absent override preserves detached fallback when launchd recovery fails", async () => {
  const h = harness("absent", { launchStatus: 5 });
  h.options.wait = async (ms) => ms === 30000;
  assert.equal(await ensureHttp(h.options), true);
  assert.equal(h.detached, 1);
  assert.deepEqual(h.actions(), [["bootstrap", DOMAIN, "/fixture/server.plist"], ["kickstart", `${DOMAIN}/${LABEL}`], ["print", `${DOMAIN}/${LABEL}`]]);
});

test("disable during the initial readiness wait prevents either recovery path", async () => {
  const h = harness();
  h.options.wait = async () => { h.state = "disabled"; return false; };
  assert.equal(await ensureHttp(h.options), false);
  assert.deepEqual(h.actions(), []);
  assert.equal(h.detached, 0);
});

test("disable during launchd readiness wait prevents detached fallback", async () => {
  const h = harness();
  h.options.wait = async (ms) => { if (ms === 20000) h.state = "disabled"; return false; };
  assert.equal(await ensureHttp(h.options), false);
  assert.equal(h.detached, 0);
  assert.deepEqual(h.actions().map(([action]) => action), ["bootstrap", "kickstart"]);
});

test("disable during bootstrap prevents kickstart and detached fallback", async () => {
  const h = harness();
  h.onAction = ([action]) => { if (action === "bootstrap") h.state = "disabled"; };
  assert.equal(await ensureHttp(h.options), false);
  assert.deepEqual(h.actions().map(([action]) => action), ["bootstrap"]);
  assert.equal(h.detached, 0);
});

test("unknown or unreadable launchd state fails closed for automatic recovery", async () => {
  const h = harness("unknown");
  assert.equal(await ensureHttp(h.options), false);
  assert.deepEqual(h.actions(), []);
  assert.equal(h.detached, 0);
  for (const result of [{ status: 1 }, { status: null, error: new Error("timeout") }, { status: 0, stdout: dictionary(""), signal: "SIGTERM" }]) {
    assert.equal(readMcpLaunchdDisabledState({ platform: "darwin", localTarget: true, domain: DOMAIN, run: () => result }), "unknown");
  }
  assert.equal(readMcpLaunchdDisabledState({ platform: "darwin", localTarget: true, domain: DOMAIN, run: () => { throw new Error("unavailable"); } }), "unknown");
});

test("remote targets never query or control local launchd or spawn local recovery", async () => {
  const forbidden = () => { throw new Error("Local operation forbidden"); };
  assert.equal(readMcpLaunchdDisabledState({ platform: "darwin", localTarget: false, run: forbidden }), "not-applicable");
  assert.equal(kickstartMcpViaDarwinLaunchd({ localTarget: false, run: forbidden, exists: forbidden }), false);
  assert.equal(await ensureHttp({ action: "watch", launchable: async () => false, wait: async (ms) => ms === 30000, localTarget: () => false, readState: forbidden, startLaunchd: forbidden, startDetached: forbidden }), true);
});

test("non-macOS recovery and explicit manual launch behavior remain separate", async () => {
  const forbidden = () => { throw new Error("Launchd query forbidden"); };
  const h = harness();
  h.options.readState = () => readMcpLaunchdDisabledState({ platform: "linux", localTarget: true, run: forbidden });
  h.options.startLaunchd = () => false;
  h.options.wait = async (ms) => ms === 30000;
  assert.equal(await ensureHttp(h.options), true);
  assert.equal(h.detached, 1);
  const manual = harness("disabled");
  manual.options.action = "start";
  manual.options.readState = forbidden;
  manual.options.startLaunchd = () => true;
  manual.options.wait = async (ms) => ms === 20000;
  assert.equal(await ensureHttp(manual.options), true);
});

test("an already reachable service needs no recovery policy query", async () => {
  assert.equal(await ensureHttp({ action: "watch", launchable: async () => true, readState: () => { throw new Error("Unneeded query"); } }), true);
});
