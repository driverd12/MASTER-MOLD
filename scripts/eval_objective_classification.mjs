// Offline evaluation of the same local classifier used by the MCP action.
// Each input row is [objective, expected task kind]; null means the case calls for abstention.
import { readFile } from "node:fs/promises";
import { modelRouter, modelRouterSchema } from "../dist/tools/model_router.js";

const file = process.argv[2] ?? new URL("../tests/fixtures/objective_classification.json", import.meta.url);
const cases = JSON.parse(await readFile(file, "utf8"));
const kinds = new Set(["coding", "research", "planning", "verification", "chat", "tool_use", null]);
if (!Array.isArray(cases) || cases.length === 0) throw new Error("Expected a nonempty JSON array of cases");

let decided = 0;
let correct = 0;
let expectedAbstentions = 0;
const missed = [];
const wrong = [];
for (const [index, row] of cases.entries()) {
  if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" || !kinds.has(row[1])) {
    throw new Error(`Invalid objective or expected task kind at row ${index + 1}`);
  }
  const [objective, expected] = row;
  const args = modelRouterSchema.parse({ action: "classify_objective", objective });
  const { decision } = await modelRouter(null, args);
  if (decision.disposition === "abstain") {
    if (expected === null) expectedAbstentions++;
    else missed.push({ row: index + 1, expected, reason: decision.reason });
  } else {
    decided++;
    if (decision.task_kind === expected) correct++;
    else wrong.push({ row: index + 1, expected, predicted: decision.task_kind });
  }
}
console.log(JSON.stringify({
  cases: cases.length, decided, correct_decisions: correct, correct_abstentions: expectedAbstentions,
  coverage: decided / cases.length, accuracy_when_decided: decided ? correct / decided : null,
  labelled_tasks_deferred: missed, incorrect_decisions: wrong,
}, null, 2));
