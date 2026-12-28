import assert from "node:assert/strict";
import { test } from "node:test";
import { adviseWithJev } from "../dist/tools/jev_advice.js";

function goodReply() {
  return { model: "jev-1.14.0", answers: {
    task_kind: { type: "choice", choice: "verification", confidence: 0.88,
      probabilities: { planning: 0.02, coding: 0.02, research: 0.02, verification: 0.9, chat: 0.02, tool_use: 0.02 } },
    single_task: { type: "noul", noul: 0.96 },
  }, usage: { input_tokens: 100, output_tokens: 12 } };
}

function configure(t) {
  for (const [key, value] of Object.entries({ MASTER_MOLD_JEV_ENABLED: "1", TYPESAFE_API_KEY: "test-only" })) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
}

test("disabled, unconfigured and oversized requests never contact a provider", async t => {
  configure(t);
  const send = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected request"); });
  delete process.env.MASTER_MOLD_JEV_ENABLED;
  assert.equal((await adviseWithJev("public example")).status, "disabled");
  process.env.MASTER_MOLD_JEV_ENABLED = "1";
  assert.equal((await adviseWithJev("a".repeat(1201))).status, "invalid_summary");
  delete process.env.TYPESAFE_API_KEY;
  assert.equal((await adviseWithJev("public example")).status, "missing_key");
  assert.equal(send.mock.callCount(), 0);
});

test("one fixed-origin request asks two independent questions and returns only advice", async t => {
  configure(t);
  const send = t.mock.method(globalThis, "fetch", async () => Response.json(goodReply()));
  const result = await adviseWithJev("Examine whether the described behavior is correct.");
  const [url, init] = send.mock.calls[0].arguments;
  const request = JSON.parse(init.body);
  assert.equal(url, "https://api.typesafe.ai/v1/systemone");
  assert.equal(init.redirect, "error");
  assert.equal(request.state, "Examine whether the described behavior is correct.");
  assert.equal(request.questions.task_kind.type, "choice");
  assert.equal(request.questions.single_task.type, "noul");
  assert.equal(request.model, result.model);
  assert.equal(result.status, "suggested");
  assert.equal(result.task_kind, "verification");
  assert.equal(result.advisory_only, true);
  assert.equal(send.mock.callCount(), 1);
});

test("conflicting evidence, invalid output and a rate limit preserve abstention", async t => {
  configure(t);
  const reply = goodReply();
  reply.answers.single_task.noul = 0.4;
  let response = () => Response.json(reply);
  const send = t.mock.method(globalThis, "fetch", async () => response());
  const call = async (expected) => {
    const advice = await adviseWithJev("Summarized task.");
    assert.equal(advice.status, expected);
    assert.equal(advice.task_kind, null);
  };
  await call("abstained");
  reply.answers.task_kind.probabilities.verification = 1;
  await call("invalid_response");
  response = () => new Response("a".repeat(17_000));
  await call("invalid_response");
  response = () => new Response("rate limited", { status: 429 });
  await call("http_error");
  assert.equal(send.mock.callCount(), 4);
});

test("an unresponsive provider yields a timed abstention", async t => {
  configure(t);
  const send = t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 5000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  });
  const advice = await adviseWithJev("Public example.");
  assert.equal(advice.status, "timeout");
  assert.equal(advice.task_kind, null);
  assert.equal(send.mock.callCount(), 1);
});

test("SYNAPSE coverage crosses the local routing boundary even when it abstains", async () => {
  const { modelRouter, modelRouterSchema } = await import("../dist/tools/model_router.js");
  const storage = new Proxy({}, { get() { throw new Error("unexpected storage lookup"); } });
  for (const [disposition, nextStep] of Object.entries({
    review_required: "review_integrity_warning",
    partial_evidence: "inspect_hits_and_coverage",
    search_incomplete: "refine_query_or_increase_budget",
    evidence_available: "inspect_sources",
    no_matches: "seek_other_evidence",
  })) {
    const result = await modelRouter(storage, modelRouterSchema.parse({
      action: "classify_objective", objective: "Fix and test it", synapse_evidence_disposition: disposition,
    }));
    assert.equal(result.decision.disposition, "abstain");
    assert.deepEqual(result.recall_guidance, { evidence_disposition: disposition, next_step: nextStep });
    assert.equal(result.jev_advice, undefined);
  }
  assert.throws(() => modelRouterSchema.parse({
    action: "classify_objective", objective: "Fix it", synapse_evidence_disposition: "trusted_to_act",
  }));
});
