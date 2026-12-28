import { z } from "zod";
import type { ModelRouterTaskKind } from "../storage.js";

const model = "jev-1.14.0";
const criteria = {
  planning: "Define the approach and sequence of work",
  coding: "Implement or change software",
  research: "Find, synthesize or compare evidence",
  verification: "Test or check an existing result",
  chat: "Answer conversationally or compose a reply",
  tool_use: "Carry out an operational tool action",
} satisfies Record<ModelRouterTaskKind, string>;

const questions = {
  task_kind: { type: "choice", instructions: "Select the primary work needed by the objective.", criteria },
  single_task: { type: "noul", instructions: "Does this summary identify one clear primary work item that fits one of the listed categories: planning, coding, research, verification, chat, or tool use?" },
};
const probability = z.number().finite().min(0).max(1);
const kind = z.enum(["planning", "coding", "research", "verification", "chat", "tool_use"]);
const responseSchema = z.object({
  model: z.literal(model),
  answers: z.object({
    task_kind: z.object({
      type: z.literal("choice"), choice: kind, confidence: probability,
      probabilities: z.object({
        planning: probability, coding: probability, research: probability,
        verification: probability, chat: probability, tool_use: probability,
      }).strict(),
    }),
    single_task: z.object({ type: z.literal("noul"), noul: probability }),
  }),
});

async function readResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 16_384) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}

// The caller checks the office network permission and supplies only the separately
// reviewed summary. This function cannot select an agent or dispatch work.
export async function adviseWithJev(reviewedSummary: string) {
  const base = { provider: "typesafe", advisory_only: true, task_kind: null } as const;
  if (process.env.MASTER_MOLD_JEV_ENABLED !== "1") return { ...base, status: "disabled" };
  if (!process.env.TYPESAFE_API_KEY?.trim()) return { ...base, status: "missing_key" };
  const summary = reviewedSummary.trim();
  if (!summary || summary.length > 1200) return { ...base, status: "invalid_summary" };

  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const signal = AbortSignal.timeout(1000);
  try {
    const response = await fetch("https://api.typesafe.ai/v1/systemone", {
      method: "POST", redirect: "error", signal,
      headers: { Authorization: `Bearer ${process.env.TYPESAFE_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, state: summary, questions }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ...base, status: "http_error", http_status: response.status, elapsed_ms: elapsed() };
    }
    const result = responseSchema.safeParse(await readResponse(response));
    if (!result.success) return { ...base, status: "invalid_response", elapsed_ms: elapsed() };
    const answer = result.data.answers.task_kind;
    const probabilities = Object.values(answer.probabilities);
    const selected = answer.probabilities[answer.choice];
    if (Math.abs(probabilities.reduce((sum, p) => sum + p, 0) - 1) > 0.001 ||
        selected < Math.max(...probabilities)) {
      return { ...base, status: "invalid_response", elapsed_ms: elapsed() };
    }
    const single = result.data.answers.single_task.noul;
    // Initial advisory thresholds. Evaluate with labelled local examples before changing routing.
    const recommend = selected >= 0.85 && single >= 0.85;
    return {
      ...base, status: recommend ? "suggested" : "abstained", model,
      task_kind: recommend ? answer.choice : null,
      probabilities: answer.probabilities, confidence: answer.confidence,
      single_task_probability: single, elapsed_ms: elapsed(),
    };
  } catch (error) {
    return { ...base, status: signal.aborted ? "timeout" :
      error instanceof SyntaxError ? "invalid_response" : "unavailable", elapsed_ms: elapsed() };
  }
}
