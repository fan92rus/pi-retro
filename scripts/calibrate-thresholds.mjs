import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cosine, createEmbedder } from "./embed-index.mjs";

const MARGIN = 0.05;
export const DEFAULT_RPC_LOG = "D:/tmp/retro-rpc.log.jsonl";

export function parseRetroLog(content) {
  const issues = [];
  const verdicts = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let data;
    try { data = JSON.parse(line)?.record?.entry?.data; } catch { continue; }
    if (!data || typeof data !== "object") continue;
    if (data.kind === "issues" && Array.isArray(data.issues)) issues.push(...data.issues);
    if (data.kind === "verdict") verdicts.push(data);
  }
  verdicts.sort((a, b) => Number(a.index) - Number(b.index));
  if (issues.length !== verdicts.length) {
    throw new Error(`expected one verdict per issue, got ${issues.length} issues and ${verdicts.length} verdicts`);
  }
  return issues.map((issue, i) => ({
    id: issue.id,
    title: issue.title,
    description: issue.description,
    verdict: verdicts[i].verdict,
    proposal: verdicts[i].proposal,
  }));
}

export function deriveThresholds(scores) {
  if (!Array.isArray(scores) || scores.length === 0) throw new Error("no replay scores");
  const sorted = [...scores].sort((a, b) => a - b);
  const max = sorted.at(-1);
  const p75Index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * 0.75));
  const round = (value) => Math.round(value * 1000) / 1000;
  return {
    dedupHigh: round(Math.min(1, max + MARGIN)),
    consolidateLow: round(sorted[p75Index]),
    observedMin: round(sorted[0]),
    observedMax: round(max),
    samples: sorted.length,
    note: "Seven historical proposals give conservative bounds, not statistical proof.",
  };
}

export async function calibrate({ rpcLogPath = DEFAULT_RPC_LOG, goldenPath = "test/fixtures/winzling-golden.json", outDir = "test/fixtures" } = {}) {
  const golden = JSON.parse(await readFile(goldenPath, "utf8"));
  const modelDir = path.dirname(golden.source.files.model);
  const proposals = parseRetroLog(await readFile(rpcLogPath, "utf8"));
  const embedder = await createEmbedder({ modelDir });
  if (!embedder.available) throw new Error(`Winzling model unavailable at ${modelDir}`);

  const vectors = [];
  for (const proposal of proposals) {
    vectors.push(await embedder.embed(`${proposal.title} ${proposal.description}`));
  }
  const scores = [];
  for (let i = 0; i < vectors.length; i += 1) {
    for (let j = i + 1; j < vectors.length; j += 1) scores.push(cosine(vectors[i], vectors[j]));
  }
  const thresholds = deriveThresholds(scores);
  const records = proposals.map((proposal, i) => ({
    ...proposal,
    maxSimilarityToOther: Math.max(...scores.filter((_, k) => {
      let index = 0;
      for (let a = 0; a < vectors.length; a += 1) {
        for (let b = a + 1; b < vectors.length; b += 1) {
          if (index === k) {
            if (a === i || b === i) return true;
          }
          index += 1;
        }
      }
      return false;
    })),
  }));

  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, "retro-proposals.json"), `${JSON.stringify(records, null, 2)}\n`, "utf8");
  await writeFile(path.join(outDir, "retro-calibration.json"), `${JSON.stringify(thresholds, null, 2)}\n`, "utf8");
  return { proposals: records, thresholds };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const result = await calibrate();
  console.log(`calibrated ${result.proposals.length} proposals: dedupHigh=${result.thresholds.dedupHigh} consolidateLow=${result.thresholds.consolidateLow}`);
}
