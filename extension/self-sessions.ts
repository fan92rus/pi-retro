import fs from "node:fs";
import path from "node:path";
import type { SessionDigest } from "./sessions.ts";

export interface CollectSelfSessionsOptions {
  runLogPath: string;
  maxExcerptChars: number;
  maxSessionsPerRun?: number;
}

export function collectSelfSessions(options: CollectSelfSessionsOptions): { digests: SessionDigest[] } {
  let content: string;
  try { content = fs.readFileSync(options.runLogPath, "utf8"); } catch { return { digests: [] }; }
  const records: Record<string, unknown>[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record: unknown = JSON.parse(line);
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;
      const r = record as Record<string, unknown>;
      if (typeof r.runId !== "string" || typeof r.startedAt !== "string" || !Array.isArray(r.phases)) continue;
      records.push(r);
    } catch { /* malformed records fail closed */ }
  }
  records.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  const cap = options.maxSessionsPerRun ?? 0;
  const selected = cap > 0 ? records.slice(0, cap) : records;
  return { digests: selected.map((r) => {
    const phases = Array.isArray(r.phases) ? r.phases : [];
    const excerpts = [`Mode: ${String(r.mode ?? "unknown")}`, `Models: ${Array.isArray(r.models) ? r.models.join(", ") : ""}`, `Phases: ${phases.length}`];
    return { sessionId: String(r.runId), filePath: options.runLogPath, mtimeMs: 0, timestamp: String(r.startedAt), turnCount: excerpts.length, toolErrorCount: 0, frictionSignals: [], excerpts: excerpts.map((e) => e.slice(0, options.maxExcerptChars)) };
  }) };
}
