import assert from "node:assert/strict";
import test from "node:test";
import { getDefaultPermissionProfilesState } from "../dist/control_plane.js";
import { modelRouter, modelRouterSchema, inferObjectiveTaskKind } from "../dist/tools/model_router.js";

const noStorage = new Proxy({}, { get() { throw new Error("local classification touched storage"); } });
const classify = (objective, extra = {}, storage = noStorage, context = { directMcpRequest: true }) =>
  modelRouter(storage, modelRouterSchema.parse({ action: "classify_objective", objective, ...extra }), context);

test("single intent yields a bounded class without storage, inference or hosted advice", async () => {
  for (const [objective, kind] of [
    ["Review the diff", "verification"],
    ["Investigate the delay", "research"],
    ["Implement a FIFO queue", "coding"],
    ["Respond to the operator", "chat"],
    ["Dispatch the job", "tool_use"],
    ["Prioritize pending batches", "planning"],
  ]) {
    const { decision, jev_advice } = await classify(objective, { jev_reviewed_summary: "Approved example" });
    assert.equal(decision.reason, "single_match");
    assert.equal(decision.disposition, "classify");
    assert.equal(decision.task_kind, kind);
    assert.deepEqual(decision.matched_task_kinds, [kind]);
    assert.equal(jev_advice, undefined);
  }
});

test("multiple and missing lexical matches abstain while preserving the existing routing fallback", async () => {
  for (const [objective, reason, matches, fallback] of [
    ["Research and implement a scheduler", "ambiguous", ["research", "coding"], "research"],
    ["Build and verify it", "ambiguous", ["verification", "coding"], "verification"],
    ["Keep it short", "no_match", [], "planning"],
  ]) {
    const { decision, jev_advice } = await classify(objective);
    assert.equal(decision.disposition, "abstain");
    assert.equal(decision.reason, reason);
    assert.equal(decision.task_kind, null);
    assert.deepEqual(decision.matched_task_kinds, matches);
    assert.equal(inferObjectiveTaskKind(objective), fallback);
    assert.equal(jev_advice, undefined);
  }
});

test("hosted text is only accepted for classification and network-disallowed profiles abstain locally", async () => {
  assert.throws(() => modelRouterSchema.parse({ action: "classify_objective", objective: "  " }));
  assert.throws(() => modelRouterSchema.parse({ action: "status", jev_reviewed_summary: "reviewed" }));
  assert.throws(() => modelRouterSchema.parse({ action: "classify_objective", objective: "x", jev_reviewed_summary: "x".repeat(1201) }));
  const { decision, jev_advice } = await classify("Fix and test it", { jev_reviewed_summary: "Only this summary" }, {
    getPermissionProfilesState: getDefaultPermissionProfilesState,
  });
  assert.equal(decision.disposition, "abstain");
  assert.equal(jev_advice.status, "network_disallowed");
});

test("opted-in advice sends only the reviewed summary and leaves the local abstention intact", async (t) => {
  const profiles = getDefaultPermissionProfilesState();
  profiles.default_profile = "network_enabled";
  const originalEnable = process.env.MASTER_MOLD_JEV_ENABLED;
  const originalKey = process.env.TYPESAFE_API_KEY;
  t.after(() => {
    if (originalEnable === undefined) delete process.env.MASTER_MOLD_JEV_ENABLED;
    else process.env.MASTER_MOLD_JEV_ENABLED = originalEnable;
    if (originalKey === undefined) delete process.env.TYPESAFE_API_KEY;
    else process.env.TYPESAFE_API_KEY = originalKey;
  });
  process.env.MASTER_MOLD_JEV_ENABLED = "1";
  process.env.TYPESAFE_API_KEY = "fixture-only";
  let payload;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    payload = JSON.parse(options.body);
    return new Response(null, { status: 429 });
  });
  const { decision, jev_advice } = await classify(
    "Fix and audit private-example-4242",
    { jev_reviewed_summary: "Document a queue delay" },
    { getPermissionProfilesState: () => profiles }
  );
  assert.equal(payload.state, "Document a queue delay");
  assert.equal(JSON.stringify(payload).includes("private-example-4242"), false);
  assert.equal(decision.disposition, "abstain");
  assert.equal(jev_advice.status, "http_error");
});

test("nested tool calls cannot use hosted advice even with spoofed caller fields", async () => {
  const result = await classify("Build and check it", { jev_reviewed_summary: "Reviewed", directMcpRequest: true },
    noStorage, { directMcpRequest: false });
  assert.equal(result.decision.disposition, "abstain");
  assert.equal(result.jev_advice.status, "direct_request_required");
});

test("negative or indirect instructions abstain, and an explicit check of a fix is verification", async () => {
  for (const [objective, reason, legacy] of [
    ["Do not deploy anything", "negated", "coding"],
    ["Please do not test the service", "negated", "verification"],
    ["Maybe deploy the service", "indirect", "coding"],
    ["Should I research it?", "indirect", "research"],
  ]) {
    const { decision } = await classify(objective);
    assert.equal(decision.disposition, "abstain");
    assert.equal(decision.reason, reason);
    assert.equal(inferObjectiveTaskKind(objective), legacy);
  }
  const check = "Confirm whether the fix worked";
  assert.equal((await classify(check)).decision.task_kind, "verification");
  assert.equal(inferObjectiveTaskKind(check), "coding");
  assert.equal((await classify(check + " and deploy again")).decision.disposition, "abstain");
});
