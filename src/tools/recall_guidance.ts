import { z } from "zod";

// SYNAPSE Retrieval v2 emits these values after projecting the requested scope.
export const synapseDispositionSchema = z.enum([
  "review_required", "partial_evidence", "search_incomplete", "evidence_available", "no_matches",
]);

const nextSteps = {
  review_required: "review_integrity_warning",
  partial_evidence: "inspect_hits_and_coverage",
  search_incomplete: "refine_query_or_increase_budget",
  evidence_available: "inspect_sources",
  no_matches: "seek_other_evidence",
} as const satisfies Record<z.infer<typeof synapseDispositionSchema>, string>;

export function recallGuidance(disposition: z.infer<typeof synapseDispositionSchema>) {
  return { evidence_disposition: disposition, next_step: nextSteps[disposition] };
}
