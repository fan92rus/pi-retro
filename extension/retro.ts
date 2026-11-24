import fs from "node:fs";
import path from "node:path";
import { expandHome, loadState, saveState, type RetroConfig } from "./config.ts";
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
  type HarnessFile,
} from "./harness.ts";
import { loadHarnessHistory } from "./history.ts";
import { createFetchLlmClient, extractJson, DEFAULT_LLM_TIMEOUT_MS, type LlmClient, type LlmPrompt, type PiAuthResolver } from "./llm.ts";
import {
  collectRecentSessionsForHistoryCheck,
  collectSessions,
  formatSessionDigests,
  type SessionDigest,
} from "./sessions.ts";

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

export interface RetroProgress {
  phase: "collect" | "history" | "propose" | "judge" | "apply";
  label: string;
  step: number;
  totalSteps: number;
  /** LLM calls still to finish, including the current one. */
  remainingCalls: number;
  /** Measured average duration of completed LLM calls this run (ETA basis). */
  avgCallMs?: number;
  /** Timeout cap of the current LLM call. */
  timeoutMs?: number;
}

export interface RetroRunOptions {
  dryRun?: boolean;
  llm?: LlmClient;
  nowIso?: string;
  authResolver?: PiAuthResolver;
  onProgress?: (progress: RetroProgress) => void;
  signal?: AbortSignal;
}

/** Persisted mid-run state so an aborted /retro can be resumed with /retro. */
export interface RetroCheckpoint {
  version: 1;
  nowIso: string;
  sessionsScanned: number;
  totalProposals: number;
  pending: Proposal[];
  adopted: AdoptedOutcome[];
  rejected: RejectedOutcome[];
  skipped: SkippedOutcome[];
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
    if (parsed && parsed.version === 1 && Array.isArray(parsed.pending)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveCheckpoint(stateFile: string, checkpoint: RetroCheckpoint): void {
  const file = checkpointPathFor(stateFile);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(checkpoint, null, 2) + "\n", "utf8");
}

export function clearCheckpoint(stateFile: string): void {
  try {
    fs.rmSync(checkpointPathFor(stateFile));
  } catch {
    // already gone
  }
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

const ESTIMATED_TOKENS_PER_FRICTION_TURN = 8_000;

const STOPWORDS = new Set([
  "this",
  "that",
  "with",
  "from",
  "have",
  "will",
  "when",
  "what",
  "where",
  "which",
  "about",
  "into",
  "only",
  "before",
  "after",
  "should",
  "never",
  "always",
  "avoid",
  "user",
  "agent",
  "session",
  "sessions",
  "rule",
  "rules",
  "file",
  "files",
  "code",
  "make",
  "more",
  "less",
  "than",
  "then",
  "them",
  "they",
  "their",
  "there",
  "also",
  "just",
  "been",
  "being",
  "does",
  "dont",
  "must",
  "need",
  "needs",
  "using",
  "used",
  "instead",
  "without",
]);

export function estimateTokens(text: string | null | undefined): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

export interface HistoricalSavingsEstimate {
  sessionsChecked: number;
  matchingSessions: number;
  matchingFrictionTurns: number;
  estimatedSavedTokens: number;
  matchedSessionIds: string[];
}

function extractProposalKeywords(proposal: Proposal): string[] {
  const source = `${proposal.title} ${proposal.rationale} ${proposal.evidence.join(" ")}`.toLowerCase();
  const tokens = source.match(/[a-z0-9_-]{4,}/g) ?? [];
  const counts = new Map<string, number>();
  for (const tok of tokens) {
    if (STOPWORDS.has(tok) || /^\d+$/.test(tok)) {
      continue;
    }
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 8)
    .map(([word]) => word);
}

/**
 * Bounded per-issue check against up to N recent sessions to estimate
 * how many past friction turns (and rough tokens) this proposal could have saved.
 */
export function estimateHistoricalSavings(
  proposal: Proposal,
  recentSessions: SessionDigest[],
): HistoricalSavingsEstimate {
  const keywords = extractProposalKeywords(proposal);
  if (recentSessions.length === 0 || keywords.length === 0) {
    return {
      sessionsChecked: recentSessions.length,
      matchingSessions: 0,
      matchingFrictionTurns: 0,
      estimatedSavedTokens: 0,
      matchedSessionIds: [],
    };
  }

  const minHits = keywords.length >= 3 ? 2 : 1;
  let matchingSessions = 0;
  let matchingFrictionTurns = 0;
  const matchedSessionIds: string[] = [];

  for (const session of recentSessions) {
    let sessionHits = 0;
    for (const sig of session.frictionSignals) {
      const hay = sig.detail.toLowerCase();
      let keywordMatches = 0;
      for (const kw of keywords) {
        if (hay.includes(kw)) {
          keywordMatches += 1;
        }
      }
      if (keywordMatches >= minHits) {
        sessionHits += 1;
      }
    }

    if (sessionHits > 0) {
      matchingSessions += 1;
      matchingFrictionTurns += sessionHits;
      matchedSessionIds.push(session.sessionId);
    }
  }

  return {
    sessionsChecked: recentSessions.length,
    matchingSessions,
    matchingFrictionTurns,
    estimatedSavedTokens: matchingFrictionTurns * ESTIMATED_TOKENS_PER_FRICTION_TURN,
    matchedSessionIds,
  };
}

function getFileTokens(tree: HarnessFile[], relPath: string): number {
  const found = tree.find((f) => f.path === relPath);
  return estimateTokens(found?.content);
}

function formatTokenRoiBrief(params: {
  proposal: Proposal;
  beforeTokens: number;
  afterTokens: number;
  maxAgentsMdTokens: number;
  historical: HistoricalSavingsEstimate;
}): string {
  const delta = params.afterTokens - params.beforeTokens;
  const signedDelta = delta >= 0 ? `+${delta}` : String(delta);
  const isAlwaysOn = params.proposal.path === "AGENTS.md";

  const lines: string[] = [
    `Target: ${params.proposal.path} (${isAlwaysOn ? "ALWAYS-ON — loaded every turn" : "ON-DEMAND — 0 idle token cost"})`,
    `Token impact: ${params.beforeTokens} -> ${params.afterTokens} est. tokens (${signedDelta} tokens)`,
  ];

  if (isAlwaysOn) {
    lines.push(
      `AGENTS.md budget: ${params.afterTokens} / ${params.maxAgentsMdTokens} est. tokens`,
    );
  }

  if (params.historical.sessionsChecked > 0) {
    const ids =
      params.historical.matchedSessionIds.length > 0
        ? ` [${params.historical.matchedSessionIds.slice(0, 5).join(", ")}]`
        : "";
    lines.push(
      `Past-history check (bounded to last ${params.historical.sessionsChecked} sessions): ${params.historical.matchingSessions} session(s), ${params.historical.matchingFrictionTurns} matching friction turn(s) (~${params.historical.estimatedSavedTokens.toLocaleString("en-US")} est. tokens at ~8k/turn)${ids}`,
    );
  } else {
    lines.push("Past-history check: disabled or no recent sessions available.");
  }

  return lines.join("\n");
}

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
  agentsMdTokens: number;
  maxAgentsMdTokens: number;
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
    `6. TOKEN ECONOMY: AGENTS.md is loaded on EVERY turn (current: ~${params.agentsMdTokens} / ${params.maxAgentsMdTokens} est. tokens budget). Keep AGENTS.md ultra-terse (1-line rules). Move specialized or longer workflows into on-demand skills/* or prompts/* instead of bloating AGENTS.md. Never exceed the AGENTS.md token budget without pruning.`,
    "7. Return ONLY a strict JSON array matching this schema (no markdown commentary outside JSON):",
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
  tokenRoiBrief: string;
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
}): { system: string; user: string } {
  const system = [
    "You are the independent Judge in pi-retro. You gate changes to the agent harness; adopted proposals are auto-committed without human diff review.",
    "Evaluate the single proposal below against FIVE criteria:",
    "1. Session evidence: Is the problem real, recurring, and supported by the session digests, or is it a one-off / hallucinated issue?",
    "2. Harness quality: Does it improve the harness without contradicting existing rules or over-specifying?",
    "3. Anti-oscillation: Check the COMPLETE git history (including reverts) and DECISIONS.md. Reject if it bounces back toward a reverted commit or previously rejected idea without compelling new evidence addressing the original failure reason.",
    "4. Scope safety: Relative path inside the harness repo, no path traversal, no .git edits, no secrets, no extension self-modification.",
    "5. Token economy & ROI: pi stays lean (~8-10k tokens per call). AGENTS.md is always-on every turn, whereas skills/* and prompts/* are on-demand. Weigh the per-turn token cost against generous expected future savings (a single avoided user correction or tool-error retry saves ~8-10k tokens!) and the bounded past-history check below. Reject verbose prose or low-ROI AGENTS.md additions; favor terse 1-line rules, shrink/pruning edits, or moving specialized workflows to skills/*.",
    "",
    "When in doubt, REJECT. Return ONLY a strict JSON object:",
    '{ "verdict": "adopt" | "reject", "reason": "concise justification", "oscillationRisk": "none" | "low" | "high" }',
  ].join("\n");

  const user = [
    "=== PROPOSAL TO EVALUATE ===",
    JSON.stringify(params.proposal, null, 2),
    "",
    "=== TOKEN COST & BOUNDED PAST-SAVINGS BRIEF ===",
    params.tokenRoiBrief,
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
  const llm = options.llm ?? createFetchLlmClient(fetch, options.authResolver);
  const signal = options.signal;
  const throwIfAborted = () => signal?.throwIfAborted();

  const callDurations: number[] = [];
  const emit = (p: Omit<RetroProgress, "avgCallMs">) => {
    if (!options.onProgress) {
      return;
    }
    const avgCallMs = callDurations.length
      ? Math.round(callDurations.reduce((a, b) => a + b, 0) / callDurations.length)
      : undefined;
    options.onProgress({ ...p, avgCallMs });
  };

  ensureGitRepo(config.harnessRepo);
  if (!dryRun) {
    assertCleanWorkingTree(config.harnessRepo);
  }

  const checkpoint = dryRun ? null : loadCheckpoint(config.stateFile);
  const maxSteps = 2 + (checkpoint ? checkpoint.totalProposals : config.maxProposalsPerRun);
  emit({
    phase: "collect",
    label: checkpoint ? "collecting sessions (resume)" : "collecting sessions",
    step: 0,
    totalSteps: maxSteps,
    remainingCalls: checkpoint ? checkpoint.pending.length : 1 + config.maxProposalsPerRun,
  });

  const state = loadState(config.stateFile);
  const { digests, processedMap } = collectSessions({
    sessionsDir: config.sessionsDir,
    lastRunIso: state.lastRunIso,
    processedSessions: state.processedSessions,
    maxExcerptChars: config.maxExcerptChars,
  });

  if (!checkpoint && digests.length === 0) {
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

  emit({
    phase: "history",
    label: "loading harness history",
    step: 0,
    totalSteps: maxSteps,
    remainingCalls: checkpoint ? checkpoint.pending.length : 1 + config.maxProposalsPerRun,
  });
  const history = loadHarnessHistory(config.harnessRepo, config.maxHistoryChars);
  const sessionDigestsText = formatSessionDigests(digests);
  const recentSessionsForHistory = collectRecentSessionsForHistoryCheck(
    config.sessionsDir,
    config.maxHistoryCheckSessions,
    config.maxExcerptChars,
  );

  let nowIso: string;
  let proposals: Proposal[];
  let totalProposals: number;
  let sessionsScanned: number;
  let adopted: AdoptedOutcome[];
  let rejected: RejectedOutcome[];
  let skipped: SkippedOutcome[];
  let completedBefore: number;

  if (checkpoint) {
    nowIso = checkpoint.nowIso;
    proposals = checkpoint.pending;
    totalProposals = checkpoint.totalProposals;
    sessionsScanned = checkpoint.sessionsScanned;
    adopted = checkpoint.adopted;
    rejected = checkpoint.rejected;
    skipped = checkpoint.skipped;
    completedBefore = totalProposals - proposals.length;
    emit({
      phase: "propose",
      label: `resuming — ${proposals.length} proposal(s) pending`,
      step: 1 + completedBefore,
      totalSteps: maxSteps,
      remainingCalls: proposals.length,
    });
  } else {
    throwIfAborted();
    const initialTree = readHarnessTree(config.harnessRepo);
    const proposerPrompt = buildProposerPrompt({
      harnessTreeText: formatHarnessTree(initialTree),
      gitHistory: history.gitHistory,
      decisions: history.decisions,
      sessionDigestsText,
      maxProposals: config.maxProposalsPerRun,
      agentsMdTokens: getFileTokens(initialTree, "AGENTS.md"),
      maxAgentsMdTokens: config.maxAgentsMdTokens,
    });

    emit({
      phase: "propose",
      label: "proposer thinking",
      step: 1,
      totalSteps: maxSteps,
      remainingCalls: 1 + config.maxProposalsPerRun,
      timeoutMs: config.proposer.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
    });
    const proposerStart = Date.now();
    const rawProposals = await llm.complete(config.proposer, proposerPrompt, signal);
    callDurations.push(Date.now() - proposerStart);
    try {
      proposals = parseProposals(rawProposals, config.maxProposalsPerRun);
    } catch (err) {
      // One repair retry: feed the malformed reply back and demand strict JSON.
      throwIfAborted();
      emit({
        phase: "propose",
        label: "proposer retry (invalid JSON)",
        step: 1,
        totalSteps: maxSteps,
        remainingCalls: 1 + config.maxProposalsPerRun,
        timeoutMs: config.proposer.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
      });
      const repairPrompt: LlmPrompt = {
        system: proposerPrompt.system,
        user: [
          `Your previous reply was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
          "Return the corrected reply as ONLY a strict JSON array per the schema. Escape every double quote and newline inside string values (use \\\" and \\n). No markdown fences, no commentary.",
          "",
          "Previous reply:",
          rawProposals,
        ].join("\n"),
      };
      const retryStart = Date.now();
      const repairedRaw = await llm.complete(config.proposer, repairPrompt, signal);
      callDurations.push(Date.now() - retryStart);
      proposals = parseProposals(repairedRaw, config.maxProposalsPerRun);
    }

    nowIso = options.nowIso ?? new Date().toISOString();
    totalProposals = proposals.length;
    sessionsScanned = digests.length;
    adopted = [];
    rejected = [];
    skipped = [];
    completedBefore = 0;
    if (!dryRun && proposals.length > 0) {
      saveCheckpoint(config.stateFile, {
        version: 1,
        nowIso,
        sessionsScanned,
        totalProposals,
        pending: proposals,
        adopted,
        rejected,
        skipped,
      });
    }
  }

  const persistProgress = (nextIndex: number) => {
    if (!dryRun) {
      saveCheckpoint(config.stateFile, {
        version: 1,
        nowIso,
        sessionsScanned,
        totalProposals,
        pending: proposals.slice(nextIndex),
        adopted,
        rejected,
        skipped,
      });
    }
  };

  for (const [proposalIndex, proposal] of proposals.entries()) {
    throwIfAborted();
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
      persistProgress(proposalIndex + 1);
      continue;
    }

    const safeProposal: Proposal = { ...proposal, path: normalizedPath };

    // Refresh harness tree and history so sequential proposals see prior adopted/rejected commits
    const currentTree = readHarnessTree(config.harnessRepo);
    const currentHistory = dryRun
      ? history
      : loadHarnessHistory(config.harnessRepo, config.maxHistoryChars);

    // 1b. Enforce configurable always-on AGENTS.md token budget (allow shrink if already over budget)
    const beforeTokens = getFileTokens(currentTree, safeProposal.path);
    const afterTokens = estimateTokens(safeProposal.content);
    if (
      safeProposal.path === "AGENTS.md" &&
      afterTokens > config.maxAgentsMdTokens &&
      afterTokens >= beforeTokens
    ) {
      skipped.push({
        id: safeProposal.id,
        path: safeProposal.path,
        title: safeProposal.title,
        reason: `Exceeds maxAgentsMdTokens budget (~${afterTokens} > ${config.maxAgentsMdTokens} est. tokens). Tighten wording, prune older rules, or move details to skills/.`,
      });
      persistProgress(proposalIndex + 1);
      continue;
    }

    const historical = estimateHistoricalSavings(safeProposal, recentSessionsForHistory);
    const tokenRoiBrief = formatTokenRoiBrief({
      proposal: safeProposal,
      beforeTokens,
      afterTokens,
      maxAgentsMdTokens: config.maxAgentsMdTokens,
      historical,
    });

    // 2. Ask independent Judge model (fail-closed on any network/parse error)
    let verdict: JudgeVerdict;
    try {
      const judgePrompt = buildJudgePrompt({
        proposal: safeProposal,
        tokenRoiBrief,
        harnessTreeText: formatHarnessTree(currentTree),
        gitHistory: currentHistory.gitHistory,
        decisions: currentHistory.decisions,
        sessionDigestsText,
      });
      emit({
        phase: "judge",
        label: `judging ${completedBefore + proposalIndex + 1}/${totalProposals}`,
        step: 2 + completedBefore + proposalIndex,
        totalSteps: 2 + totalProposals,
        remainingCalls: proposals.length - proposalIndex,
        timeoutMs: config.judge.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
      });
      const judgeStart = Date.now();
      const rawVerdict = await llm.complete(config.judge, judgePrompt, signal);
      callDurations.push(Date.now() - judgeStart);
      verdict = parseJudgeVerdict(rawVerdict);
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      skipped.push({
        id: safeProposal.id,
        path: safeProposal.path,
        title: safeProposal.title,
        reason: `Judge failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
      });
      persistProgress(proposalIndex + 1);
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
    persistProgress(proposalIndex + 1);
  }

  emit({
    phase: "apply",
    label: dryRun ? "summarizing dry-run" : "saving state",
    step: 2 + totalProposals,
    totalSteps: 2 + totalProposals,
    remainingCalls: 0,
  });

  if (!dryRun) {
    saveState(config.stateFile, {
      lastRunIso: nowIso,
      processedSessions: processedMap,
    });
    clearCheckpoint(config.stateFile);
  }

  const base = {
    dryRun,
    sessionsScanned,
    proposalsReceived: totalProposals,
    adopted,
    rejected,
    skipped,
  };
  return { ...base, summary: formatRetroSummary(base) };
}
