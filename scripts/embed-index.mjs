import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { createWinzTokenizer } from "./winz-tokenizer.mjs";

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
export const exactHash = sha256;

export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return null;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export async function createEmbedder({ modelDir }) {
  if (!modelDir) return { available: false, embed: async () => null };
  try {
    const [vocab, merges] = await Promise.all([
      readFile(path.join(modelDir, "wz_vocab.json"), "utf8").then(JSON.parse),
      readFile(path.join(modelDir, "wz_merges.json"), "utf8").then(JSON.parse),
    ]);
    const tokenizer = createWinzTokenizer(vocab, merges);
    const ort = await import("onnxruntime-node");
    const session = await ort.InferenceSession.create(path.join(modelDir, "model_uint4.onnx"));
    const tensor = (ids) => new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);

    return {
      available: true,
      async embed(text) {
        const ids = tokenizer.encode(text);
        const mask = ids.map(() => 1);
        const result = await session.run({ input_ids: tensor(ids), attention_mask: tensor(mask) });
        const hidden = result.last_hidden_state;
        const width = hidden.dims.at(-1);
        const pooled = new Float64Array(width);
        for (let i = 0; i < ids.length; i += 1) {
          for (let j = 0; j < width; j += 1) pooled[j] += Number(hidden.data[i * width + j]);
        }
        const norm = Math.hypot(...pooled);
        if (!Number.isFinite(norm) || norm === 0) return null;
        return Array.from(pooled, (value) => value / norm);
      },
    };
  } catch {
    return { available: false, embed: async () => null };
  }
}

export async function embed(text, { modelDir } = {}) {
  const embedder = await createEmbedder({ modelDir });
  const vector = embedder.available ? await embedder.embed(text) : null;
  return { available: embedder.available && vector !== null, vector, hash: sha256(text) };
}

async function readIfExists(file) {
  try { return await readFile(file, "utf8"); } catch { return ""; }
}

async function skillFiles(dir) {
  const found = [];
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return found; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await skillFiles(full));
    else if (entry.name === "SKILL.md") found.push(full);
  }
  return found;
}

export async function buildIndex({ modelDir, decisionsPath, harnessDir, runLogPath }) {
  const embedder = await createEmbedder({ modelDir });
  const sources = [];

  const decisions = await readIfExists(decisionsPath);
  for (const line of decisions.split(/\r?\n/)) {
    if (line.trim()) sources.push({ kind: "decision", text: line.trim() });
  }

  for (const file of await skillFiles(harnessDir ?? "")) {
    const content = await readIfExists(file);
    for (const section of content.split(/(?=^## )/m)) {
      if (section.trim().startsWith("## ")) sources.push({ kind: "skill", text: section.trim(), file });
    }
  }

  const runLog = await readIfExists(runLogPath);
  for (const line of runLog.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      const rejections = Array.isArray(record.verdicts) ? record.verdicts.filter((v) => v?.verdict === "reject").length : 0;
      const skips = Array.isArray(record.skipReasons) ? record.skipReasons.length : 0;
      if (rejections > 0 || skips > 0) {
        sources.push({ kind: "run-log-failure", text: JSON.stringify({ rejections, skips, runId: record.runId }) });
      }
    } catch { /* malformed log records fail closed */ }
  }

  const entries = [];
  for (const source of sources) {
    const vector = embedder.available ? await embedder.embed(source.text) : null;
    entries.push({ ...source, hash: sha256(source.text), vector });
  }
  return { available: embedder.available, entries };
}
