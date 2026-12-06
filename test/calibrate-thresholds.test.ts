import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// @ts-ignore - plain JS module has no declaration file
import { deriveThresholds, parseRetroLog } from "../scripts/calibrate-thresholds.mjs";

const proposals = JSON.parse(await readFile(new URL("./fixtures/retro-proposals.json", import.meta.url), "utf8"));
const calibration = JSON.parse(await readFile(new URL("./fixtures/retro-calibration.json", import.meta.url), "utf8"));

test("seven historical proposals are replayed with their judge verdicts", () => {
  assert.equal(proposals.length, 7);
  assert.equal(proposals.filter((p: { verdict: string }) => p.verdict === "adopt").length, 5);
  assert.equal(proposals.filter((p: { verdict: string }) => p.verdict === "reject").length, 2);
  for (const proposal of proposals) {
    assert.ok(proposal.id && proposal.title && proposal.description && proposal.proposal?.title);
  }
});

test("thresholds are derived from replay scores, not copied from 0.45", () => {
  assert.equal(calibration.samples, 21);
  assert.equal(calibration.dedupHigh, 0.61);
  assert.equal(calibration.consolidateLow, 0.474);
  assert.ok(calibration.dedupHigh > calibration.observedMax);
  assert.ok(calibration.consolidateLow > calibration.observedMin);
  assert.notEqual(calibration.dedupHigh, 0.9);
  assert.notEqual(calibration.consolidateLow, 0.75);
  assert.match(calibration.note, /not statistical proof/);

  const derived = deriveThresholds([0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]);
  assert.equal(derived.dedupHigh, 0.85);
  assert.equal(derived.consolidateLow, 0.6);
});

test("replay produces zero false consolidation rejects", () => {
  const falseRejects = proposals.filter((p: { maxSimilarityToOther: number }) => p.maxSimilarityToOther >= calibration.dedupHigh);
  assert.deepEqual(falseRejects, []);
});

test("log parser pairs issues and verdicts by index", async () => {
  const content = await readFile("D:/tmp/retro-rpc.log.jsonl", "utf8");
  const parsed = parseRetroLog(content);
  assert.equal(parsed.length, 7);
  assert.deepEqual(parsed.map((p: { id: string }) => p.id), proposals.map((p: { id: string }) => p.id));
});
