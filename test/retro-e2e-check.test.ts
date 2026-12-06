import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error JavaScript utility has no standalone declaration file.
import { evaluate } from "../scripts/retro-e2e-check.mjs";

test("replay benchmark enforces duplicate recall and zero false consolidation", () => {
  const scores = [
    ...[0.8, 0.7, 0.6, 0.5].map((similarity) => ({ kind: "duplicate", similarity })),
    ...[0.3, 0.4].map((similarity) => ({ kind: "nonDuplicate", similarity })),
  ];
  const result = evaluate(scores, { dedupHigh: 0.61, consolidateLow: 0.474 });
  assert.equal(result.flaggedDuplicates, 4);
  assert.equal(result.falseConsolidations, 0);
  assert.equal(result.pass, true);
  assert.equal(evaluate(scores.slice(0, 3).concat(scores.slice(4)), { dedupHigh: 0.61, consolidateLow: 0.474 }).pass, false);
  assert.equal(evaluate([{ kind: "duplicate", similarity: 0.5 }, ...scores.slice(4)], { dedupHigh: 0.61, consolidateLow: 0.474 }).flaggedDuplicates, 1);
});
