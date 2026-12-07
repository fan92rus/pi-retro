import fs from "node:fs";
import path from "node:path";
import { expandHome } from "./config.ts";
import type { ProposalAction } from "./git.ts";
import type { JudgeVerdict, Proposal, RetroIssue } from "./prompts.ts";
import type { SessionDigest } from "./sessions.ts";
import { writeFileAtomic } from "./utils.ts";

export interface StagedAdoption {
  proposal: Proposal;
  verdict: JudgeVerdict;
}

export interface AdoptedOutcome {
  id: string;
  action: ProposalAction;
  path: string;
  title: string;
  sha: string | null;
  reason: string;
  benchmarkSummary?: string;
}

export interface RejectedOutcome {
  id: string;
  path: string;
  title: string;
  reason: string;
  oscillationRisk: "none" | "low" | "high";
  decisionSha: string | null;
}

export interface SkippedOutcome {
  id: string;
  path: string;
  title: string;
  reason: string;
}

/** Persisted mid-run state so an aborted /retro can be resumed with /retro. */
export interface RetroCheckpoint {
  version: 2;
  nowIso: string;
  sessionsScanned: number;
  /** Optional only for older checkpoints, which cannot be resumed safely. */
  sessionSnapshot?: { digests: SessionDigest[]; processedMap: Record<string, number> };
  harnessHead?: string;
  totalProposals: number;
  pending: RetroIssue[];
  stagedAdopted?: StagedAdoption[];
  adopted: AdoptedOutcome[];
  rejected: RejectedOutcome[];
  skipped: SkippedOutcome[];
  /** Optional only for checkpoints written before code_issue routing existed. */
  codeIssues?: import("./retro.ts").FiledIssue[];
  /** Optional only for checkpoints written before enforcement signals existed. */
  enforcementSignals?: import("./retro.ts").EnforcementSignal[];
  /** Optional only for checkpoints written before the suppressed channel existed. */
  suppressedIssues?: import("./prompts.ts").SuppressedIssue[];
}

export function checkpointPathFor(stateFile: string): string {
  const resolved = path.resolve(expandHome(stateFile));
  return path.join(path.dirname(resolved), "pi-retro-checkpoint.json");
}

export function loadCheckpoint(stateFile: string): RetroCheckpoint | null {
  const file = checkpointPathFor(stateFile);
  if (!fs.existsSync(file)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as RetroCheckpoint;
    if (parsed && parsed.version === 2 && Array.isArray(parsed.pending)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveCheckpoint(stateFile: string, checkpoint: RetroCheckpoint): void {
  const file = checkpointPathFor(stateFile);
  writeFileAtomic(file, JSON.stringify(checkpoint, null, 2) + "\n");
}

export function clearCheckpoint(stateFile: string): void {
  try {
    fs.rmSync(checkpointPathFor(stateFile));
  } catch {
    // already gone
  }
}
