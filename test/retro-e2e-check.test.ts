import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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

test("evaluate passes at the exact replay decision boundaries", () => {
  const thresholds = { dedupHigh: 0.61, consolidateLow: 0.474 };
  const boundary = [
    { kind: "duplicate", similarity: 0.474 },
    { kind: "duplicate", similarity: 0.474 },
    { kind: "duplicate", similarity: 0.3 },
    { kind: "duplicate", similarity: 0.2 },
    { kind: "nonDuplicate", similarity: 0.4739 },
    { kind: "nonDuplicate", similarity: 0.1 },
  ];
  const passed = evaluate(boundary, thresholds);
  assert.equal(passed.flaggedDuplicates, 2);
  assert.equal(passed.falseConsolidations, 0);
  assert.equal(passed.pass, true);

  const falseConsolidation = boundary.map((score, index) => index === 4 ? { ...score, similarity: 0.474 } : score);
  const failed = evaluate(falseConsolidation, thresholds);
  assert.equal(failed.falseConsolidations, 1);
  assert.equal(failed.pass, false);
});

test("benchmark ledger correction keeps a repo-relative threshold source", () => {
  const lines = fs.readFileSync(new URL("../.auto/log.jsonl", import.meta.url), "utf8").trim().split(/\r?\n/);
  const records = lines.map((line) => JSON.parse(line));
  const original = records.find((record) => record.type === "retro-replay-benchmark" && record.runId === "56cca2df-9d1f-4bcf-b7d6-b42ab99f6c6c");
  assert.ok(original);
  assert.equal(original.thresholdSource, "D:\\Temp\\pi-agile-worktrees-c9753c489a91\\retro-22s.7.2\\test\\fixtures\\retro-calibration.json");

  const correction = records.find((record) => record.type === "retro-replay-benchmark-correction" && record.correctsRunId === original.runId);
  assert.ok(correction);
  assert.equal(correction.thresholdSource, "test/fixtures/retro-calibration.json");
  assert.doesNotMatch(correction.thresholdSource, /pi-agile-worktrees/);
});
