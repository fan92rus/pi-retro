import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export interface RetroRunLog {
  runId: string;
  startedAt: string;
  mode: "dry-run" | "normal";
  configHash: string;
  promptHash: string;
  harnessTreeHash: string;
  models: string[];
  phases: Array<{ phase: string; ms: number; retries: number; outcome: string }>;
  skipReasons: string[];
  verdicts: unknown[];
  gateOutput: string[];
  costEstimate: { tokens: number };
}

export function createRunLog(config: unknown, mode: "dry-run" | "normal", harnessTreeHash: string): RetroRunLog {
  const safeConfig = JSON.stringify(config, (key, value) => /key|token|secret|password/i.test(key) ? undefined : value);
  return {
    runId: randomUUID(), startedAt: new Date().toISOString(), mode,
    configHash: sha256(safeConfig), promptHash: sha256(""), harnessTreeHash,
    models: [], phases: [], skipReasons: [], verdicts: [], gateOutput: [], costEstimate: { tokens: 0 },
  };
}

export function appendRunLog(stateFile: string, record: RetroRunLog): void {
  const file = path.join(path.dirname(stateFile), "run.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}
