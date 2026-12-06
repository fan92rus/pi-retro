import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";

// @ts-ignore - plain JS module has no declaration file
import { buildIndex, cosine, createEmbedder, embed, sha256 } from "../scripts/embed-index.mjs";

const golden = JSON.parse(await readFile(new URL("./fixtures/winzling-golden.json", import.meta.url), "utf8"));
const modelDir = path.dirname(golden.source.files.model as string);
const TOLERANCE = 1e-3;

test("all 32 authoritative Winzling cosine cases match within 1e-3", { timeout: 600_000 }, async () => {
  const embedder = await createEmbedder({ modelDir });
  assert.equal(embedder.available, true, `model must load from ${modelDir}`);

  const cases = golden.cosineOracle.cases as Array<Record<string, unknown>>;
  assert.equal(cases.length, 32);
  const failures: string[] = [];
  for (const item of cases) {
    const label = String(item.label);
    const name = await embedder.embed(String(item.name_input));
    const ru = await embedder.embed(String(item.title));
    const cosRu = cosine(name, ru);
    if (cosRu === null || Math.abs(cosRu - Number(item.cos_ru)) > TOLERANCE) {
      failures.push(`${label}: cos_ru ${cosRu} != ${item.cos_ru}`);
      continue;
    }
    const english = item.original_en ? await embedder.embed(String(item.original_en)) : null;
    const cosEn = english ? cosine(name, english) : null;
    if (item.cos_en !== null && item.cos_en !== undefined) {
      if (cosEn === null || Math.abs(cosEn - Number(item.cos_en)) > TOLERANCE) {
        failures.push(`${label}: cos_en ${cosEn} != ${item.cos_en}`);
        continue;
      }
    }
    const cosC = Math.max(cosRu, cosEn ?? -Number.POSITIVE_INFINITY);
    if (Math.abs(cosC - Number(item.cos_c)) > TOLERANCE) {
      failures.push(`${label}: cos_c ${cosC} != ${item.cos_c}`);
    }
  }
  assert.deepEqual(failures, []);
});

test("missing model fails open with exact hash only", async () => {
  const result = await embed("sample", { modelDir: path.join(os.tmpdir(), "winzling-does-not-exist") });
  assert.equal(result.available, false);
  assert.equal(result.vector, null);
  assert.equal(result.hash, sha256("sample"));
});

test("index covers decisions, harness skill sections and run-log failure signals", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "retro-embed-index-"));
  try {
    fs.writeFileSync(path.join(dir, "DECISIONS.md"), "- keep exact hash first\n");
    fs.mkdirSync(path.join(dir, "skills"), { recursive: true });
    fs.writeFileSync(path.join(dir, "skills", "SKILL.md"), "# Skill\n\n## Rules\nDo not guess.\n");
    fs.writeFileSync(path.join(dir, "run.jsonl"), [
      JSON.stringify({ runId: "r1", skipReasons: ["duplicate"], verdicts: [] }),
      JSON.stringify({ runId: "r2", skipReasons: [], verdicts: [{ verdict: "reject" }] }),
      JSON.stringify({ runId: "r3", skipReasons: [], verdicts: [{ verdict: "adopt" }] }),
    ].join("\n"));

    const index = await buildIndex({
      modelDir: path.join(dir, "no-model"),
      decisionsPath: path.join(dir, "DECISIONS.md"),
      harnessDir: path.join(dir, "skills"),
      runLogPath: path.join(dir, "run.jsonl"),
    });
    assert.deepEqual(index.entries.map((entry: { kind: string }) => entry.kind).sort(), ["decision", "run-log-failure", "run-log-failure", "skill"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
