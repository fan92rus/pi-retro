import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { cosine, createEmbedder, sha256 } from "./embed-index.mjs";

const THRESHOLD_SOURCE = "test/fixtures/retro-calibration.json";

export function evaluate(scores, thresholds) {
  const duplicate = scores.filter((score) => score.kind === "duplicate");
  const distinct = scores.filter((score) => score.kind === "nonDuplicate");
  const flagged = duplicate.filter((score) => score.similarity >= thresholds.consolidateLow || score.similarity >= thresholds.dedupHigh).length;
  const falseConsolidations = distinct.filter((score) => score.similarity >= thresholds.consolidateLow).length;
  return { duplicatePairs: duplicate.length, nonDuplicatePairs: distinct.length, flaggedDuplicates: flagged, falseConsolidations,
    pass: duplicate.length === 4 && distinct.length === 2 && flagged >= 2 && falseConsolidations === 0 };
}

export async function runReplayCheck({ root = process.cwd() } = {}) {
  const fixturePath = path.join(root, "test/fixtures/retro-replay-pairs.json");
  const goldenPath = path.join(root, "test/fixtures/winzling-golden.json");
  const thresholdPath = path.join(root, THRESHOLD_SOURCE);
  const fixture = JSON.parse(await readFile(fixturePath, "utf8"));
  const golden = JSON.parse(await readFile(goldenPath, "utf8"));
  const thresholds = JSON.parse(await readFile(thresholdPath, "utf8"));
  const modelDir = path.dirname(golden.source.files.model);
  const embedder = await createEmbedder({ modelDir });
  if (!embedder.available) throw new Error(`Winzling model unavailable at ${modelDir}`);
  const scores = [];
  for (const [kind, pairs] of [["duplicate", fixture.duplicatePairs], ["nonDuplicate", fixture.nonDuplicatePairs]]) {
    for (const [left, right] of pairs) {
      const a = await embedder.embed(left);
      const b = await embedder.embed(right);
      if (!a || !b) throw new Error("Embedder returned no vector; refusing to record fabricated score");
      scores.push({ kind, left, right, similarity: cosine(a, b) });
    }
  }
  const result = evaluate(scores, thresholds);
  const runId = randomUUID();
  const promptHash = sha256(JSON.stringify(fixture));
  const record = { type: "retro-replay-benchmark", runId, promptHash, thresholdSource: THRESHOLD_SOURCE, thresholds, scores, result, modelDir };
  await mkdir(path.join(root, ".auto"), { recursive: true });
  await appendFile(path.join(root, ".auto/log.jsonl"), `${JSON.stringify(record)}\n`, "utf8");
  if (!result.pass) throw new Error(`Replay benchmark failed: ${JSON.stringify({ result, scores, runId })}`);
  return record;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const record = await runReplayCheck();
  console.log(JSON.stringify({ runId: record.runId, result: record.result, scores: record.scores }));
}
