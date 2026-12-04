import { digest } from "../../server/app-data/validation.ts";
import type { DevCase } from "./dataset.ts";
import type { CaseGold } from "./gold.ts";

/** Bind the public output to a review checklist. A source ID mention alone says
 * nothing about whether the source supports the claim or the answer is correct. */
export function prepareOutputReview(item: DevCase, gold: CaseGold, publicAnswer: string | null) {
  if (item.id !== gold.caseId) throw new Error("Gold belongs to a different case");
  const sources = new Map(item.sources.map(source => [source.id, source.text]));
  for (const criterion of [...gold.supported, ...gold.forbidden, ...gold.hold]) {
    if (!criterion.evidence.length || criterion.evidence.some(ref =>
      !ref.quote.trim() || !sources.get(ref.sourceId)?.includes(ref.quote))) {
      throw new Error(`Missing original evidence for ${criterion.id}`);
    }
  }
  const mentions = publicAnswer === null ? null : [...new Set(
    publicAnswer.match(/(?<![A-Za-z0-9_-])E\d{2}-S\d+(?![A-Za-z0-9_-])/g) ?? [],
  )];
  return {
    public_answer_hash: publicAnswer === null ? null : digest(publicAnswer),
    source_id_mentions: mentions,
    unresolved_source_ids: mentions?.filter(id => !sources.has(id)) ?? null,
    // A reviewer can locate each statement and its exact evidence in the bound Gold.
    criteria: {
      supported: gold.supported.map(criterion => criterion.id),
      forbidden: gold.forbidden.map(criterion => criterion.id),
      hold: gold.hold.map(criterion => criterion.id),
    },
  };
}
