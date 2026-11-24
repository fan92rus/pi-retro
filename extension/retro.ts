import { loadState, saveState, type RetroConfig } from "./config.ts";
import {
  assertCleanWorkingTree,
  commitProposal,
  commitRejection,
  ensureGitRepo,
  type ProposalAction,
} from "./git.ts";
import {
  applyHarnessEdit,
  formatHarnessTree,
  readHarnessTree,
  resolveHarnessPath,
} from "./harness.ts";
import { loadHarnessHistory } from "./history.ts";
import { createFetchLlmClient, extractJson, type LlmClient } from "./llm.ts";
import { collectSessions, formatSessionDigests } from "./sessions.ts";

export interface Proposal {
  id: string;
  action: ProposalAction;
  path: string;
  title: string;
  rationale: string;
  evidence: string[];
  historyCheck: string;
  content: string | null;
}

export interface JudgeVerdict {
  verdict: "adopt" | "reject";
  reason: string;
  oscillationRisk: "none" | "low" | "high";
}

export interface AdoptedOutcome {
  id: string;
  action: ProposalAction;
  path: string;
  title: string;
  sha: string | null;
  reason: string;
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

export interface RetroRunOptions {
  dryRun?: boolean;
  llm?: LlmClient;
  nowIso?: string;
}

export interface RetroRunResult {
  dryRun: boolean;
  sessionsScanned: number;
  proposalsReceived: number;
  adopted: AdoptedOutcome[];
  rejected: RejectedOutcome[];
  skipped: SkippedOutcome[];
  summary: string;
}

const VALID_ACTIONS = new Set<ProposalAction>(["add", "update", "expand", "shrink"]);
const VALID_RISKS = new Set<"none" | "low" | "high">(["none", "low", "high"]);

export function parseProposals(rawText: string, maxProposals: number): Proposal[] {
  const parsed = extractJson(rawText);
  if (!Array.isArray(parsed)) {
    throw new Error("Proposer output must be a JSON array.");
  }

  const proposals: Proposal[] = [];
  for (const item of parsed.slice(0, maxProposals)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each proposal must be a JSON object.");
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
      throw new Error("Proposal missing non-empty string field 'id'.");
    }
    if (typeof obj.action !== "string" || !VALID_ACTIONS.has(obj.action as ProposalAction)) {
      throw new Error(`Proposal '${obj.id}' has invalid action: ${String(obj.action)}`);
    }
    if (typeof obj.path !== "string" || obj.path.trim().length === 0) {
      throw new Error(`Proposal '${obj.id}' missing non-empty string field 'path'.`);
    }
    if (typeof obj.title !== "string" || obj.title.trim().length === 0) {
      throw new Error(`Proposal '${obj.id}' missing non-empty string field 'title'.`);
    }
    if (typeof obj.rationale !== "string" || obj.rationale.trim().length === 0) {
      throw new Error(`Proposal '${obj.id}' missing non-empty string field 'rationale'.`);
    }
    if (!Array.isArray(obj.evidence) || !obj.evidence.every((e) => typeof e === "string")) {
      throw new Error(`Proposal '${obj.id}' field 'evidence' must be a string array.`);
    }
    const historyCheck =
      typeof obj.historyCheck === "string" ? obj.historyCheck.trim() : "";
    if (obj.content !== null && typeof obj.content !== "string") {
      throw new Error(`Proposal '${obj.id}' field 'content' must be a string or null.`);
    }

    proposals.push({
      id: obj.id.trim(),
      action: obj.action as ProposalAction,
      path: obj.path.trim(),
      title: obj.title.trim(),
      rationale: obj.rationale.trim(),
      evidence: obj.evidence.map((e) => e.trim()).filter(Boolean),
      historyCheck,
      content: obj.content,
    });
  }

  return proposals;
}

export function parseJudgeVerdict(rawText: string): JudgeVerdict {
  const parsed = extractJson(rawText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Judge output must be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.verdict !== "adopt" && obj.verdict !== "reject") {
    throw new Error(`Invalid judge verdict: ${String(obj.verdict)}`);
  }
  if (typeof obj.reason !== "string" || obj.reason.trim().length === 0) {
    throw new Error("Judge output missing non-empty 'reason'.");
  }
  const oscillationRisk =
    typeof obj.oscillationRisk === "string" &&
    VALID_RISKS.has(obj.oscillationRisk as "none" | "low" | "high")
      ? (obj.oscillationRisk as "none" | "low" | "high")
      : "low";

  return {
    verdict: obj.verdict,
    reason: obj.reason.trim(),
    oscillationRisk,
  };
}

function buildProposerPrompt(params: {
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
  maxProposals: number;
}): { system: string; user: string } {
  const system = [
    "You are the Proposer in pi-retro, an offline self-improvement loop for an AI coding agent harness.",
    "Your job is to propose 0 to N small, targeted, high-leverage improvements to files inside the harness repository (AGENTS.md, skills/*, prompts/*, or helper scripts inside the harness).",
    "",
    "STRICT RULES:",
    `1. Propose between 0 and ${params.maxProposals} changes. Returning [] (0 changes) is explicitly encouraged when sessions show no generalizable friction.`,
    "2. Allowed actions: \"add\", \"update\", \"expand\", or \"shrink\" (pruning bloat or redundant rules is encouraged).",
    "3. Every proposal MUST cite concrete session evidence (session ID + quote/pattern) and explain why it is a general rule rather than a one-off fix.",
    "4. ANTI-OSCILLATION RULE: Inspect the COMPLETE git history and DECISIONS.md below. NEVER re-introduce a reverted commit or a previously rejected idea unless new session evidence directly addresses the original failure reason.",
    "5. SCOPE SAFETY: Only target relative paths inside the harness repo (never .., absolute paths, .git, or extension source code). Never delete DECISIONS.md.",
    "6. Return ONLY a strict JSON array matching this schema (no markdown commentary outside JSON):",
    "[",
    "  {",
    '    "id": "short-kebab-id",',
    '    "action": "add" | "update" | "expand" | "shrink",',
    '    "path": "AGENTS.md",',
    '    "title": "Concise imperative title",',
    '    "rationale": "Why this general improvement helps",',
    '    "evidence": ["session <id>: <concrete friction observation>"],',
    '    "historyCheck": "Explicit check against git history and DECISIONS.md",',
    '    "content": "<full new file content, or null to delete file>"',
    "  }",
    "]",
  ].join("\n");

  const user = [
    "=== CURRENT HARNESS TREE ===",
    params.harnessTreeText,
    "",
    "=== COMPLETE GIT HISTORY ===",
    params.gitHistory,
    "",
    "=== DECISIONS.MD (PREVIOUSLY REJECTED PROPOSALS) ===",
    params.decisions || "(empty)",
    "",
    "=== RECENT SCRUBBED SESSION FRICTION DIGESTS ===",
    params.sessionDigestsText,
  ].join("\n");

  return { system, user };
}

function buildJudgePrompt(params: {
  proposal: Proposal;
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
}): { system: string; user: string } {
  const system = [
    "You are the independent Judge in pi-retro. You gate changes to the agent harness; adopted proposals are auto-committed without human diff review.",
    "Evaluate the single proposal below against FOUR criteria:",
    "1. Session evidence: Is the problem real, recurring, and supported by the session digests, or is it a one-off / hallucinated issue?",
    "2. Harness quality: Does it improve the harness without contradicting existing rules, adding bloat, or over-specifying?",
    "3. Anti-oscillation: Check the COMPLETE git history (including reverts) and DECISIONS.md. Reject if it bounces back toward a reverted commit or previously rejected idea without compelling new evidence addressing the original failure reason.",
    "4. Scope safety: Relative path inside the harness repo, no path traversal, no .git edits, no secrets, no extension self-modification.",
    "",
    "When in doubt, REJECT. Return ONLY a strict JSON object:",
    '{ "verdict": "adopt" | "reject", "reason": "concise justification", "oscillationRisk": "none" | "low" | "high" }',
  ].join("\n");

  const user = [
    "=== PROPOSAL TO EVALUATE ===",
    JSON.stringify(params.proposal, null, 2),
    "",
    "=== CURRENT HARNESS TREE ===",
    params.harnessTreeText,
    "",
    "=== COMPLETE GIT HISTORY ===",
    params.gitHistory,
    "",
    "=== DECISIONS.MD (PREVIOUSLY REJECTED PROPOSALS) ===",
    params.decisions || "(empty)",
    "",
    "=== RECENT SCRUBBED SESSION FRICTION DIGESTS ===",
    params.sessionDigestsText,
  ].join("\n");

  return { system, user };
}

export function formatRetroSummary(result: Omit<RetroRunResult, "summary">): string {
  const header = result.dryRun ? "pi-retro (dry-run)" : "pi-retro";
  if (result.sessionsScanned === 0) {
    return `${header}: no new sessions since last run.`;
  }

  const lines: string[] = [
    `${header}: scanned ${result.sessionsScanned} session(s), ${result.proposalsReceived} proposal(s) — adopted: ${result.adopted.length}, rejected: ${result.rejected.length}, skipped: ${result.skipped.length}`,
  ];

  for (const item of result.adopted) {
    const shaSuffix = item.sha ? ` (${item.sha})` : " (dry-run)";
    lines.push(`  + [${item.action}] ${item.title} [${item.path}]${shaSuffix}`);
  }

  if (result.dryRun) {
    for (const item of result.rejected) {
      lines.push(`  - [reject/${item.oscillationRisk}] ${item.title} [${item.path}]: ${item.reason}`);
    }
  }

  for (const item of result.skipped) {
    lines.push(`  ! [skipped] ${item.title} [${item.path}]: ${item.reason}`);
  }

  return lines.join("\n");
}

export async function runRetro(
  config: RetroConfig,
  options: RetroRunOptions = {},
): Promise<RetroRunResult> {
  const dryRun = Boolean(options.dryRun);
  const llm = options.llm ?? createFetchLlmClient();
  const nowIso = options.nowIso ?? new Date().toISOString();

  ensureGitRepo(config.harnessRepo);
  if (!dryRun) {
    assertCleanWorkingTree(config.harnessRepo);
  }

  const state = loadState(config.stateFile);
  const { digests, processedMap } = collectSessions({
    sessionsDir: config.sessionsDir,
    lastRunIso: state.lastRunIso,
    processedSessions: state.processedSessions,
    maxExcerptChars: config.maxExcerptChars,
  });

  if (digests.length === 0) {
    const base = {
      dryRun,
      sessionsScanned: 0,
      proposalsReceived: 0,
      adopted: [],
      rejected: [],
      skipped: [],
    };
    return { ...base, summary: formatRetroSummary(base) };
  }

  const history = loadHarnessHistory(config.harnessRepo, config.maxHistoryChars);
  const initialTree = readHarnessTree(config.harnessRepo);
  const sessionDigestsText = formatSessionDigests(digests);

  const proposerPrompt = buildProposerPrompt({
    harnessTreeText: formatHarnessTree(initialTree),
    gitHistory: history.gitHistory,
    decisions: history.decisions,
    sessionDigestsText,
    maxProposals: config.maxProposalsPerRun,
  });

  const rawProposals = await llm.complete(config.proposer, proposerPrompt);
  const proposals = parseProposals(rawProposals, config.maxProposalsPerRun);

  const adopted: AdoptedOutcome[] = [];
  const rejected: RejectedOutcome[] = [];
  const skipped: SkippedOutcome[] = [];

  for (const proposal of proposals) {
    // 1. Pre-check scope safety before calling Judge or touching disk (fail-closed)
    let normalizedPath: string;
    try {
      const resolved = resolveHarnessPath(config.harnessRepo, proposal.path);
      normalizedPath = resolved.relativePath;
      if (proposal.content === null && normalizedPath === "DECISIONS.md") {
        throw new Error("Cannot delete DECISIONS.md.");
      }
    } catch (err) {
      skipped.push({
        id: proposal.id,
        path: proposal.path,
        title: proposal.title,
        reason: `Unsafe path rejected: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const safeProposal: Proposal = { ...proposal, path: normalizedPath };

    // Refresh harness tree and history so sequential proposals see prior adopted/rejected commits
    const currentTree = readHarnessTree(config.harnessRepo);
    const currentHistory = dryRun
      ? history
      : loadHarnessHistory(config.harnessRepo, config.maxHistoryChars);

    // 2. Ask independent Judge model (fail-closed on any network/parse error)
    let verdict: JudgeVerdict;
    try {
      const judgePrompt = buildJudgePrompt({
        proposal: safeProposal,
        harnessTreeText: formatHarnessTree(currentTree),
        gitHistory: currentHistory.gitHistory,
        decisions: currentHistory.decisions,
        sessionDigestsText,
      });
      const rawVerdict = await llm.complete(config.judge, judgePrompt);
      verdict = parseJudgeVerdict(rawVerdict);
    } catch (err) {
      skipped.push({
        id: safeProposal.id,
        path: safeProposal.path,
        title: safeProposal.title,
        reason: `Judge failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    // 3. Apply or log rejection
    if (verdict.verdict === "adopt") {
      if (dryRun) {
        adopted.push({
          id: safeProposal.id,
          action: safeProposal.action,
          path: safeProposal.path,
          title: safeProposal.title,
          sha: null,
          reason: verdict.reason,
        });
      } else {
        try {
          applyHarnessEdit(config.harnessRepo, {
            path: safeProposal.path,
            content: safeProposal.content,
          });
          const commit = commitProposal(
            config.harnessRepo,
            safeProposal,
            verdict,
            config.proposer.model,
            config.judge.model,
          );
          if (commit.committed) {
            adopted.push({
              id: safeProposal.id,
              action: safeProposal.action,
              path: safeProposal.path,
              title: safeProposal.title,
              sha: commit.sha,
              reason: verdict.reason,
            });
          } else {
            skipped.push({
              id: safeProposal.id,
              path: safeProposal.path,
              title: safeProposal.title,
              reason: "No effective file diff to commit.",
            });
          }
        } catch (err) {
          skipped.push({
            id: safeProposal.id,
            path: safeProposal.path,
            title: safeProposal.title,
            reason: `Apply/commit failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    } else {
      let decisionSha: string | null = null;
      if (!dryRun) {
        try {
          const commit = commitRejection(
            config.harnessRepo,
            safeProposal,
            verdict,
            config.proposer.model,
            config.judge.model,
            nowIso,
          );
          decisionSha = commit.sha;
        } catch {
          decisionSha = null;
        }
      }
      rejected.push({
        id: safeProposal.id,
        path: safeProposal.path,
        title: safeProposal.title,
        reason: verdict.reason,
        oscillationRisk: verdict.oscillationRisk,
        decisionSha,
      });
    }
  }

  if (!dryRun) {
    saveState(config.stateFile, {
      lastRunIso: nowIso,
      processedSessions: processedMap,
    });
  }

  const base = {
    dryRun,
    sessionsScanned: digests.length,
    proposalsReceived: proposals.length,
    adopted,
    rejected,
    skipped,
  };
  return { ...base, summary: formatRetroSummary(base) };
}
