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
  applyVirtualEdit,
  buildFrictionEvalFromProposal,
  loadEvalCases,
  runBenchmarkCompare,
  selectEvalCases,
  writeAndPruneFrictionEval,
} from "./bench.ts";
import {
  applyHarnessEdit,
  formatHarnessTree,
  isProtectedEvalPath,
  readHarnessTree,
  resolveHarnessPath,
  type HarnessFile,
} from "./harness.ts";
import { loadHarnessHistory } from "./history.ts";
import { createFetchLlmClient, extractJson, DEFAULT_LLM_TIMEOUT_MS, type LlmClient, type LlmPrompt, type LlmStreamEvent, type PiAuthResolver } from "./llm.ts";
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

export interface RetroProgress {
  phase: "collect" | "history" | "issues" | "draft" | "judge" | "bench" | "apply";
  label: string;
  step: number;
  totalSteps: number;
  /** LLM calls still to finish, including the current one. */
  remainingCalls: number;
  /** Measured average duration of completed LLM calls this run (ETA basis). */
  avgCallMs?: number;
  /** Timeout cap of the current LLM call. */
  timeoutMs?: number;
  /** Issue preview lines — what the discussion is about (from issues onwards). */
  preview?: string[];
  /** One-line insight into the proposal currently being drafted/judged. */
  focus?: string;
  /** Most recent decision (adopted/rejected/skipped + short reason), kept visible afterwards. */
  outcome?: string;
}

export interface RetroStreamEvent {
  phase: "issues" | "draft" | "judge";
  model: string;
  label: string;
  /** "reset" signals the start of a new LLM call; "thinking" / "text" carry streamed tokens. */
  kind: "reset" | "thinking" | "text";
  delta: string;
}

export interface RetroRunOptions {
  dryRun?: boolean;
  llm?: LlmClient;
  nowIso?: string;
  authResolver?: PiAuthResolver;
  onProgress?: (progress: RetroProgress) => void;
  /** Live, readable record of the proposer/judge discussion (for the transcript). */
  onDiscussion?: (event: RetroDiscussionEvent) => void;
  /** Live token stream (thinking + output) for each LLM call during the run. */
  onStream?: (event: RetroStreamEvent) => void;
  signal?: AbortSignal;
}

/**
 * The proposer's proposals and the judge's per-proposal decisions, emitted as
 * they happen so the host can render them like normal pi tool calls/results.
 */
export type RetroDiscussionEvent =
  | {
      type: "start";
      dryRun: boolean;
      resumed: boolean;
      proposerModel: string;
      judgeModel: string;
      sessionsScanned: number;
      maxProposals: number;
    }
  | {
      type: "issues";
      issues: RetroIssue[];
      raw?: string;
      thinking?: string;
      durationMs?: number;
      retries?: number;
    }
  | {
      type: "draft-start";
      index: number;
      total: number;
      model: string;
      issue: RetroIssue;
    }
  | {
      type: "draft";
      index: number;
      total: number;
      issue: RetroIssue;
      proposal: Proposal;
      raw?: string;
      thinking?: string;
      durationMs?: number;
      retries?: number;
    }
  | {
      type: "judge-start";
      index: number;
      total: number;
      model: string;
      proposal: Proposal;
    }
  | {
      type: "verdict";
      index: number;
      total: number;
      proposal: Proposal;
      verdict: JudgeVerdict;
      raw?: string;
      thinking?: string;
      durationMs?: number;
      tokenRoiBrief?: string;
    }
  | { type: "skipped"; index: number; total: number; proposal: Proposal; reason: string };

/** Persisted mid-run state so an aborted /retro can be resumed with /retro. */
export interface RetroCheckpoint {
  version: 2;
  nowIso: string;
  sessionsScanned: number;
  totalProposals: number;
  pending: RetroIssue[];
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

/** Collapse whitespace and cut at a word boundary so insights stay short and readable. */
function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  const cut = clean.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(" ");
  const end = lastSpace > maxChars * 0.6 ? lastSpace : maxChars;
  return `${cut.slice(0, end).trimEnd()}…`;
}

/**
 * Judge reasons can be verbose and often bury the decisive factor at the end
 * ("...strong evidence, BUT ..."). Keep head and tail so the conclusion survives.
 */
function truncateReason(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  const headLen = Math.floor(maxChars * 0.5);
  const tailLen = maxChars - headLen;
  const head = clean.slice(0, headLen).replace(/\s+\S*$/, "");
  const tail = clean.slice(clean.length - tailLen).replace(/^\S*\s+/, "");
  return `${head} […] ${tail}`;
}

function issuePreviewLines(issues: RetroIssue[]): string[] {
  const lines = issues.slice(0, 6).map((i) => `[${i.id}] ${i.title}`);
  if (issues.length > 6) {
    lines.push(`…and ${issues.length - 6} more`);
  }
  return lines;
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

function coerceEvidence(value: unknown, label: string): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    return value
      .filter((e): e is string => typeof e === "string")
      .map((e) => e.trim())
      .filter(Boolean);
  }
  if (value === undefined || value === null) {
    return [];
  }
  throw new Error(`${label} field 'evidence' must be a string array.`);
}

function proposalFromObject(obj: Record<string, unknown>): Proposal {
  if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
    throw new Error("Proposal missing non-empty string field 'id'.");
  }
  const actionNorm = typeof obj.action === "string" ? obj.action.trim().toLowerCase() : "";
  if (!VALID_ACTIONS.has(actionNorm as ProposalAction)) {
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
  const evidence = coerceEvidence(obj.evidence, `Proposal '${obj.id}'`);
  const historyCheck =
    typeof obj.historyCheck === "string" ? obj.historyCheck.trim() : "";
  if (obj.content !== null && typeof obj.content !== "string") {
    throw new Error(`Proposal '${obj.id}' field 'content' must be a string or null.`);
  }
  return {
    id: obj.id.trim(),
    action: actionNorm as ProposalAction,
    path: obj.path.trim(),
    title: obj.title.trim(),
    rationale: obj.rationale.trim(),
    evidence,
    historyCheck,
    content: obj.content,
  };
}

export function parseProposals(rawText: string, maxProposals: number): Proposal[] {
  const parsed = extractJson(rawText);
  if (!Array.isArray(parsed)) {
    throw new Error("Proposer output must be a JSON array.");
  }
  const items = maxProposals > 0 ? parsed.slice(0, maxProposals) : parsed;
  return items.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each proposal must be a JSON object.");
    }
    return proposalFromObject(item as Record<string, unknown>);
  });
}

/** Parse a single drafted proposal object (phase 2 of the proposer). */
export function parseSingleProposal(rawText: string): Proposal {
  let parsed = extractJson(rawText);
  if (Array.isArray(parsed) && parsed.length > 0) {
    parsed = parsed[0];
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    if (rec.proposal && typeof rec.proposal === "object" && !Array.isArray(rec.proposal)) {
      parsed = rec.proposal;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Draft output must be a single JSON object.");
  }
  return proposalFromObject(parsed as Record<string, unknown>);
}

/** A generalizable problem found in the sessions (phase 1) — not a solution yet. */
export interface RetroIssue {
  id: string;
  title: string;
  description: string;
  evidence: string[];
}

function issueFromObject(item: unknown): RetroIssue {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("Each issue must be a JSON object.");
  }
  const obj = item as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id.trim().length === 0) {
    throw new Error("Issue missing non-empty string field 'id'.");
  }
  if (typeof obj.title !== "string" || obj.title.trim().length === 0) {
    throw new Error(`Issue '${obj.id}' missing non-empty string field 'title'.`);
  }
  if (typeof obj.description !== "string" || obj.description.trim().length === 0) {
    throw new Error(`Issue '${obj.id}' missing non-empty string field 'description'.`);
  }
  const evidence = coerceEvidence(obj.evidence, `Issue '${obj.id}'`);
  return {
    id: obj.id.trim(),
    title: obj.title.trim(),
    description: obj.description.trim(),
    evidence,
  };
}

/** Parse the issue list: which generalizable problems the sessions reveal. */
export function parseIssues(rawText: string, maxIssues: number): RetroIssue[] {
  let parsed = extractJson(rawText);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    const wrapped = rec.issues ?? rec.items ?? rec.problems;
    if (Array.isArray(wrapped)) {
      parsed = wrapped;
    } else if (typeof rec.id === "string" && typeof rec.title === "string") {
      parsed = [rec];
    }
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Issue output must be a JSON array.");
  }
  const items = maxIssues > 0 ? parsed.slice(0, maxIssues) : parsed;
  if (items.length === 0) {
    return [];
  }
  const valid: RetroIssue[] = [];
  let firstError: unknown;
  for (const item of items) {
    try {
      valid.push(issueFromObject(item));
    } catch (err) {
      firstError ??= err;
    }
  }
  if (valid.length === 0 && firstError) {
    throw firstError;
  }
  return valid;
}

export function parseJudgeVerdict(rawText: string): JudgeVerdict {
  let parsed = extractJson(rawText);
  if (Array.isArray(parsed) && parsed.length > 0) {
    parsed = parsed[0];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Judge output must be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  const verdictNorm = typeof obj.verdict === "string" ? obj.verdict.trim().toLowerCase() : "";
  if (verdictNorm !== "adopt" && verdictNorm !== "reject") {
    throw new Error(`Invalid judge verdict: ${String(obj.verdict)}`);
  }
  if (typeof obj.reason !== "string" || obj.reason.trim().length === 0) {
    throw new Error("Judge output missing non-empty 'reason'.");
  }
  const riskNorm =
    typeof obj.oscillationRisk === "string" ? obj.oscillationRisk.trim().toLowerCase() : "";
  const oscillationRisk = VALID_RISKS.has(riskNorm as "none" | "low" | "high")
    ? (riskNorm as "none" | "low" | "high")
    : "low";

  return {
    verdict: verdictNorm,
    reason: obj.reason.trim(),
    oscillationRisk,
  };
}

function harnessContextUser(params: {
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
}): string {
  return [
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
}

function tokenEconomyRule(agentsMdTokens: number, maxAgentsMdTokens: number): string {
  return `TOKEN ECONOMY: AGENTS.md is loaded on EVERY turn (current: ~${agentsMdTokens} / ${maxAgentsMdTokens} est. tokens budget). Keep AGENTS.md ultra-terse (1-line rules). Move specialized or longer workflows into on-demand skills/* or prompts/* instead of bloating AGENTS.md. Never exceed the AGENTS.md token budget without pruning.`;
}

/** Phase 1: collect the list of generalizable ISSUES (problems), not solutions. */
function buildIssuePrompt(params: {
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
  maxIssues: number;
}): { system: string; user: string } {
  const system = [
    "You are the Issue Spotter in pi-retro, an offline self-improvement loop for an AI coding agent harness.",
    "Read the session friction digests and collect a list of distinct, generalizable ISSUES (problems) — recurring patterns that hurt the agent across projects. You do NOT propose solutions yet; a later phase drafts proposals for each issue.",
    "",
    "STRICT RULES:",
    params.maxIssues > 0
      ? `1. Collect between 0 and ${params.maxIssues} issues. Returning [] (0 issues) is explicitly encouraged when sessions show no generalizable friction.`
      : "1. Collect as many distinct issues as the session evidence supports — one per generalizable friction pattern. Returning [] (0 issues) is explicitly encouraged when sessions show no generalizable friction. Do not pad with one-off or duplicate problems.",
    "2. An issue must be a GENERAL recurring problem (cross-project), not a one-off task mistake. Merge duplicates.",
    "3. Every issue MUST cite concrete session evidence (session ID + quote/pattern).",
    "4. ANTI-OSCILLATION: Inspect the COMPLETE git history and DECISIONS.md. Do not re-report an issue whose fix was already adopted, nor a previously rejected idea, unless new evidence shows it still recurs.",
    "5. Describe the problem only — do NOT prescribe a file, action, or solution (that is the proposal phase).",
    "6. Return ONLY a strict JSON array of issues (no markdown commentary outside JSON):",
    "[",
    "  {",
    '    "id": "short-kebab-id",',
    '    "title": "Concise problem statement",',
    '    "description": "What goes wrong, why it is general, and its impact",',
    '    "evidence": ["session <id>: <concrete friction observation>"]',
    "  }",
    "]",
  ].join("\n");
  return { system, user: harnessContextUser(params) };
}

/** Phase 2: draft one complete proposal (solution) addressing a single issue. */
function buildDraftPrompt(params: {
  issue: RetroIssue;
  issues: RetroIssue[];
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
  agentsMdTokens: number;
  maxAgentsMdTokens: number;
}): { system: string; user: string } {
  const system = [
    "You are the Proposer in pi-retro. Draft ONE complete, high-leverage proposal (solution) that addresses the issue below.",
    "",
    "STRICT RULES:",
    "1. Address exactly this issue with the single best small, targeted change to a harness file (AGENTS.md, skills/*, prompts/*, or a helper script). Choose the action and path yourself.",
    "2. Allowed actions: \"add\", \"update\", \"expand\", or \"shrink\" (pruning bloat is encouraged).",
    "3. Cite concrete session evidence (session ID + quote/pattern) and explain why the fix is a general rule rather than a one-off patch.",
    "4. ANTI-OSCILLATION RULE: Check the COMPLETE git history and DECISIONS.md. NEVER re-introduce a reverted commit or previously rejected idea unless new session evidence directly addresses the original failure reason.",
    "5. SCOPE SAFETY: Only target relative paths inside the harness repo (never .., absolute paths, .git, or extension source code). Never delete DECISIONS.md.",
    `6. ${tokenEconomyRule(params.agentsMdTokens, params.maxAgentsMdTokens)}`,
    "7. Return ONLY a strict JSON object matching this schema (no markdown commentary outside JSON):",
    "{",
    '  "id": "short-kebab-id",',
    '  "action": "add" | "update" | "expand" | "shrink",',
    '  "path": "skills/example.md",',
    '  "title": "Concise imperative title",',
    '  "rationale": "Why this general improvement helps and how it addresses the issue",',
    '  "evidence": ["session <id>: <concrete friction observation>"],',
    '  "historyCheck": "Explicit check against git history and DECISIONS.md",',
    '  "content": "<full new file content, or null to delete file>"',
    "}",
  ].join("\n");
  const user = [
    "=== ISSUE TO ADDRESS ===",
    JSON.stringify(params.issue, null, 2),
    "",
    "=== ALL ISSUES (context only — address just the issue above) ===",
    JSON.stringify(
      params.issues.map((i) => ({ id: i.id, title: i.title })),
      null,
      2,
    ),
    "",
    harnessContextUser(params),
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
    '{ "verdict": "adopt" | "reject", "reason": "max 2 sentences; lead with the decisive factor", "oscillationRisk": "none" | "low" | "high" }',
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

  let conclusion: string;
  if (result.proposalsReceived === 0) {
    conclusion = "Conclusion: no generalizable friction found — harness unchanged.";
  } else if (result.adopted.length > 0) {
    conclusion = result.dryRun
      ? `Conclusion: ${result.adopted.length} change(s) would be adopted (dry-run — nothing committed).`
      : `Conclusion: ${result.adopted.length} change(s) adopted and committed to the harness.`;
  } else {
    conclusion = "Conclusion: no changes adopted — harness unchanged.";
  }
  if (result.rejected.length > 0 && !result.dryRun) {
    conclusion += ` ${result.rejected.length} rejection(s) logged in DECISIONS.md.`;
  }
  lines.push(conclusion);

  for (const item of result.adopted) {
    const shaSuffix = item.sha ? ` (${item.sha})` : " (dry-run)";
    lines.push(`  + [${item.action}] ${item.title} [${item.path}]${shaSuffix}`);
    lines.push(`    judge: ${truncateReason(item.reason, 240)}`);
    if (item.benchmarkSummary) {
      lines.push(`    bench: ${item.benchmarkSummary}`);
    }
  }

  for (const item of result.rejected) {
    lines.push(`  - [reject/${item.oscillationRisk}] ${item.title} [${item.path}]`);
    lines.push(`    judge: ${truncateReason(item.reason, 240)}`);
  }

  for (const item of result.skipped) {
    lines.push(`  ! [skipped] ${item.title} [${item.path}]: ${truncateReason(item.reason, 240)}`);
  }

  if (!result.dryRun && result.adopted.length + result.rejected.length > 0) {
    lines.push("Full reasons: git log and DECISIONS.md in the harness repo (/retro status).");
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
  // Calls = 1 issue-spotter + (draft + judge) per issue. With 0 = unlimited the
  // issue count is unknown until the spotter returns, so estimate only that call.
  const cap = config.maxProposalsPerRun;
  const initialCallEstimate = 1 + (cap > 0 ? 2 * cap : 0);
  const preIssuesRemaining = checkpoint ? 2 * checkpoint.pending.length : initialCallEstimate;
  emit({
    phase: "collect",
    label: checkpoint ? "collecting sessions (resume)" : "collecting sessions",
    step: 0,
    totalSteps: 2,
    remainingCalls: preIssuesRemaining,
  });

  const state = loadState(config.stateFile);
  const { digests, processedMap } = collectSessions({
    sessionsDir: config.sessionsDir,
    lastRunIso: state.lastRunIso,
    processedSessions: state.processedSessions,
    maxExcerptChars: config.maxExcerptChars,
    maxSessionsPerRun: config.maxSessionsPerRun,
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

  options.onDiscussion?.({
    type: "start",
    dryRun,
    resumed: Boolean(checkpoint),
    proposerModel: config.proposer.model,
    judgeModel: config.judge.model,
    sessionsScanned: checkpoint ? checkpoint.sessionsScanned : digests.length,
    maxProposals: config.maxProposalsPerRun,
  });

  emit({
    phase: "history",
    label: "loading harness history",
    step: 0,
    totalSteps: 2,
    remainingCalls: preIssuesRemaining,
  });
  const history = loadHarnessHistory(config.harnessRepo, config.maxHistoryChars);
  const sessionDigestsText = formatSessionDigests(digests);
  const recentSessionsForHistory = collectRecentSessionsForHistoryCheck(
    config.sessionsDir,
    config.maxHistoryCheckSessions,
    config.maxExcerptChars,
  );

  /** One LLM call + strict-JSON parse, with a single repair retry on bad JSON. */
  const callJson = async <T>(
    model: RetroConfig["proposer"],
    prompt: LlmPrompt,
    parse: (raw: string) => T,
    meta: {
      phase: "issues" | "draft" | "judge";
      label: string;
      retryLabel: string;
      step: number;
      totalSteps: number;
      remainingCalls: number;
      timeoutMs?: number;
      preview?: string[];
      focus?: string;
      outcome?: string;
    },
  ): Promise<{ value: T; raw: string; thinking?: string; durationMs: number; retries: number }> => {
    const base = {
      phase: meta.phase,
      step: meta.step,
      totalSteps: meta.totalSteps,
      remainingCalls: meta.remainingCalls,
      timeoutMs: meta.timeoutMs,
      preview: meta.preview,
      focus: meta.focus,
      outcome: meta.outcome,
    };
    emit({ ...base, label: meta.label });
    let thinking = "";
    const streamTokens = (label: string) => {
      options.onStream?.({
        phase: meta.phase,
        model: model.model,
        label,
        kind: "reset",
        delta: "",
      });
      return (ev: LlmStreamEvent) => {
        if (ev.kind === "thinking") {
          thinking += ev.delta;
        }
        options.onStream?.({
          phase: meta.phase,
          model: model.model,
          label,
          kind: ev.kind,
          delta: ev.delta,
        });
      };
    };
    const start = Date.now();
    const raw = await llm.complete(model, prompt, signal, streamTokens(meta.label));
    callDurations.push(Date.now() - start);
    try {
      return {
        value: parse(raw),
        raw,
        thinking: thinking || undefined,
        durationMs: Date.now() - start,
        retries: 0,
      };
    } catch (firstErr) {
      throwIfAborted();
      emit({ ...base, label: meta.retryLabel });
      const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      const repairPrompt: LlmPrompt = raw.trim().length === 0
        ? {
            system: prompt.system,
            user: `${prompt.user}\n\nIMPORTANT: Your previous reply produced no JSON output. Keep reasoning brief and return ONLY valid, compact JSON matching the schema.`,
          }
        : {
            system: prompt.system,
            user: [
              `Your previous reply was not valid JSON: ${errMsg}`,
              "Return the corrected reply as ONLY strict JSON per the schema. Escape every double quote, backslash, and newline inside string values (use \\\", \\\\, and \\n). No markdown fences, no commentary.",
              "",
              "Previous reply:",
              raw.slice(0, 12_000),
            ].join("\n"),
          };
      thinking = "";
      const retry1Start = Date.now();
      const repaired = await llm.complete(model, repairPrompt, signal, streamTokens(meta.retryLabel));
      callDurations.push(Date.now() - retry1Start);
      try {
        return {
          value: parse(repaired),
          raw: repaired,
          thinking: thinking || undefined,
          durationMs: Date.now() - start,
          retries: 1,
        };
      } catch {
        throwIfAborted();
        const retry2Label = `${meta.retryLabel} (2/2)`;
        emit({ ...base, label: retry2Label });
        const freshPrompt: LlmPrompt = {
          system: prompt.system,
          user: `${prompt.user}\n\nCRITICAL: Previous replies failed JSON parsing (${errMsg}). Keep reasoning very brief and output ONLY valid, compact JSON matching the schema. Properly escape all quotes, backslashes, and newlines.`,
        };
        thinking = "";
        const retry2Start = Date.now();
        const fresh = await llm.complete(model, freshPrompt, signal, streamTokens(retry2Label));
        callDurations.push(Date.now() - retry2Start);
        return {
          value: parse(fresh),
          raw: fresh,
          thinking: thinking || undefined,
          durationMs: Date.now() - start,
          retries: 2,
        };
      }
    }
  };

  let nowIso: string;
  let issues: RetroIssue[];
  let totalProposals: number;
  let sessionsScanned: number;
  let adopted: AdoptedOutcome[];
  let rejected: RejectedOutcome[];
  let skipped: SkippedOutcome[];
  let completedBefore: number;
  let issueMeta: { raw: string; thinking?: string; durationMs: number; retries: number } | undefined;

  if (checkpoint) {
    nowIso = checkpoint.nowIso;
    issues = checkpoint.pending;
    totalProposals = checkpoint.totalProposals;
    sessionsScanned = checkpoint.sessionsScanned;
    adopted = checkpoint.adopted;
    rejected = checkpoint.rejected;
    skipped = checkpoint.skipped;
    completedBefore = totalProposals - issues.length;
  } else {
    throwIfAborted();
    const initialTree = readHarnessTree(config.harnessRepo);
    const issuePrompt = buildIssuePrompt({
      harnessTreeText: formatHarnessTree(initialTree),
      gitHistory: history.gitHistory,
      decisions: history.decisions,
      sessionDigestsText,
      maxIssues: cap,
    });
    const issueResult = await callJson(
      config.proposer,
      issuePrompt,
      (raw) => parseIssues(raw, cap),
      {
        phase: "issues",
        label: `spotting issues across ${digests.length} session(s)`,
        retryLabel: "issue spotter retry (invalid JSON)",
        step: 1,
        totalSteps: 2,
        remainingCalls: initialCallEstimate,
        timeoutMs: config.proposer.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
      },
    );
    issues = issueResult.value;
    issueMeta = {
      raw: issueResult.raw,
      thinking: issueResult.thinking,
      durationMs: issueResult.durationMs,
      retries: issueResult.retries,
    };

    nowIso = options.nowIso ?? new Date().toISOString();
    totalProposals = issues.length;
    sessionsScanned = digests.length;
    adopted = [];
    rejected = [];
    skipped = [];
    completedBefore = 0;
    if (!dryRun && issues.length > 0) {
      saveCheckpoint(config.stateFile, {
        version: 2,
        nowIso,
        sessionsScanned,
        totalProposals,
        pending: issues,
        adopted,
        rejected,
        skipped,
      });
    }
  }

  const preview = issuePreviewLines(issues);
  let lastOutcome: string | undefined;
  const totalSteps = 2 + 2 * totalProposals;

  if (issues.length > 0) {
    emit({
      phase: "issues",
      label: checkpoint
        ? `resuming — ${issues.length} issue(s) pending`
        : `found ${issues.length} issue(s) — drafting proposals`,
      step: 1,
      totalSteps,
      remainingCalls: 2 * issues.length,
      preview,
    });
    options.onDiscussion?.({ type: "issues", issues, ...issueMeta });
  } else if (issueMeta) {
    options.onDiscussion?.({ type: "issues", issues, ...issueMeta });
  }

  /** Announce a decision live and keep it visible as the "last decision" line. */
  const emitDecision = (
    index: number,
    kind: "adopted" | "rejected" | "skipped",
    proposal: Proposal,
    reason: string,
  ) => {
    const title = proposal.title;
    lastOutcome = `${kind}: ${truncateText(title, 60)} — ${truncateText(reason, 140)}`;
    emit({
      phase: "apply",
      label: `${kind} ${completedBefore + index + 1}/${totalProposals}: ${truncateText(title, 60)}`,
      step: 3 + 2 * index,
      totalSteps,
      remainingCalls: 2 * (issues.length - index - 1),
      preview,
      outcome: lastOutcome,
    });
    if (kind === "skipped") {
      options.onDiscussion?.({
        type: "skipped",
        index: completedBefore + index + 1,
        total: totalProposals,
        proposal,
        reason,
      });
    }
  };

  const persistProgress = (nextIndex: number) => {
    if (!dryRun) {
      saveCheckpoint(config.stateFile, {
        version: 2,
        nowIso,
        sessionsScanned,
        totalProposals,
        pending: issues.slice(nextIndex),
        adopted,
        rejected,
        skipped,
      });
    }
  };

  for (const [issueIndex, issue] of issues.entries()) {
    throwIfAborted();
    const globalIndex = completedBefore + issueIndex;
    const remaining = 2 * (issues.length - issueIndex);

    // 1. Draft a proposal (solution) addressing this issue.
    options.onDiscussion?.({
      type: "draft-start",
      index: globalIndex + 1,
      total: totalProposals,
      model: config.proposer.model,
      issue,
    });
    const draftTree = readHarnessTree(config.harnessRepo);
    const draftHistory = dryRun
      ? history
      : loadHarnessHistory(config.harnessRepo, config.maxHistoryChars);
    const draftPrompt = buildDraftPrompt({
      issue,
      issues,
      harnessTreeText: formatHarnessTree(draftTree),
      gitHistory: draftHistory.gitHistory,
      decisions: draftHistory.decisions,
      sessionDigestsText,
      agentsMdTokens: getFileTokens(draftTree, "AGENTS.md"),
      maxAgentsMdTokens: config.maxAgentsMdTokens,
    });
    let proposal: Proposal;
    let draftResult: { raw: string; thinking?: string; durationMs: number; retries: number };
    try {
      const r = await callJson(config.proposer, draftPrompt, parseSingleProposal, {
        phase: "draft",
        label: `drafting proposal ${globalIndex + 1}/${totalProposals}: ${truncateText(issue.title, 50)}`,
        retryLabel: "proposer retry (invalid JSON)",
        step: 2 + 2 * issueIndex,
        totalSteps,
        remainingCalls: remaining,
        timeoutMs: config.proposer.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
        preview,
        focus: `issue: ${truncateText(issue.title, 80)}`,
        outcome: lastOutcome,
      });
      proposal = r.value;
      draftResult = r;
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const reason = `Draft failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`;
      const stub: Proposal = {
        id: issue.id,
        action: "update",
        path: "(draft failed)",
        title: issue.title,
        rationale: "",
        evidence: [],
        historyCheck: "",
        content: null,
      };
      skipped.push({ id: issue.id, path: "(draft failed)", title: issue.title, reason });
      emitDecision(issueIndex, "skipped", stub, reason);
      persistProgress(issueIndex + 1);
      continue;
    }
    options.onDiscussion?.({
      type: "draft",
      index: globalIndex + 1,
      total: totalProposals,
      issue,
      proposal,
      raw: draftResult.raw,
      thinking: draftResult.thinking,
      durationMs: draftResult.durationMs,
      retries: draftResult.retries,
    });

    // 2. Pre-check scope safety before calling Judge or touching disk (fail-closed)
    let normalizedPath: string;
    try {
      const resolved = resolveHarnessPath(config.harnessRepo, proposal.path);
      normalizedPath = resolved.relativePath;
      if (isProtectedEvalPath(normalizedPath)) {
        throw new Error("Cannot modify protected evals/ path.");
      }
      if (proposal.content === null && normalizedPath === "DECISIONS.md") {
        throw new Error("Cannot delete DECISIONS.md.");
      }
    } catch (err) {
      const reason = `Unsafe path rejected: ${err instanceof Error ? err.message : String(err)}`;
      skipped.push({
        id: proposal.id,
        path: proposal.path,
        title: proposal.title,
        reason,
      });
      emitDecision(issueIndex, "skipped", proposal, reason);
      persistProgress(issueIndex + 1);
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
      const reason = `Exceeds maxAgentsMdTokens budget (~${afterTokens} > ${config.maxAgentsMdTokens} est. tokens). Tighten wording, prune older rules, or move details to skills/.`;
      skipped.push({
        id: safeProposal.id,
        path: safeProposal.path,
        title: safeProposal.title,
        reason,
      });
      emitDecision(issueIndex, "skipped", safeProposal, reason);
      persistProgress(issueIndex + 1);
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

    // 3. Ask independent Judge model (fail-closed on any network/parse error)
    options.onDiscussion?.({
      type: "judge-start",
      index: globalIndex + 1,
      total: totalProposals,
      model: config.judge.model,
      proposal: safeProposal,
    });
    let verdict: JudgeVerdict;
    let judgeRaw = "";
    let judgeThinking: string | undefined;
    let judgeDurationMs = 0;
    try {
      const judgePrompt = buildJudgePrompt({
        proposal: safeProposal,
        tokenRoiBrief,
        harnessTreeText: formatHarnessTree(currentTree),
        gitHistory: currentHistory.gitHistory,
        decisions: currentHistory.decisions,
        sessionDigestsText,
      });
      const judgeResult = await callJson(config.judge, judgePrompt, parseJudgeVerdict, {
        phase: "judge",
        label: `judging proposal ${globalIndex + 1}/${totalProposals}`,
        retryLabel: "judge retry (invalid JSON)",
        step: 3 + 2 * issueIndex,
        totalSteps,
        remainingCalls: remaining - 1,
        timeoutMs: config.judge.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
        preview,
        focus: `[${safeProposal.action}] ${safeProposal.title} (${safeProposal.path}) — ${truncateText(safeProposal.rationale, 120)}`,
        outcome: lastOutcome,
      });
      verdict = judgeResult.value;
      judgeRaw = judgeResult.raw;
      judgeThinking = judgeResult.thinking;
      judgeDurationMs = judgeResult.durationMs;
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const reason = `Judge failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`;
      skipped.push({
        id: safeProposal.id,
        path: safeProposal.path,
        title: safeProposal.title,
        reason,
      });
      emitDecision(issueIndex, "skipped", safeProposal, reason);
      persistProgress(issueIndex + 1);
      continue;
    }

    emitDecision(
      issueIndex,
      verdict.verdict === "adopt" ? "adopted" : "rejected",
      safeProposal,
      verdict.reason,
    );
    options.onDiscussion?.({
      type: "verdict",
      index: globalIndex + 1,
      total: totalProposals,
      proposal: safeProposal,
      verdict,
      raw: judgeRaw,
      thinking: judgeThinking,
      durationMs: judgeDurationMs,
      tokenRoiBrief,
    });

    // 3. Optional lightweight benchmark gate (only on Judge-adopted proposals) + Apply or log rejection
    if (verdict.verdict === "adopt") {
      let benchmarkSummary: string | undefined;
      if (config.benchmark.enabled) {
        const allEvals = loadEvalCases(config.harnessRepo);
        if (allEvals.length > 0) {
          const selectedEvals = selectEvalCases(allEvals, {
            maxCases: config.benchmark.maxCasesPerRun,
            targetPath: safeProposal.path,
          });
          emit({
            phase: "bench",
            label: `benchmarking proposal ${globalIndex + 1}/${totalProposals} (${selectedEvals.length} eval(s))`,
            step: 3 + 2 * issueIndex,
            totalSteps,
            remainingCalls: remaining - 1,
            preview,
            focus: `[bench] ${safeProposal.title} (${selectedEvals.length}/${allEvals.length} evals)`,
            outcome: lastOutcome,
          });
          try {
            const candidateTree = applyVirtualEdit(currentTree, {
              path: safeProposal.path,
              content: safeProposal.content,
            });
            const bench = await runBenchmarkCompare({
              evalCases: selectedEvals,
              totalCasesAvailable: allEvals.length,
              baselineTree: currentTree,
              candidateTree,
              focusPath: safeProposal.path,
              runnerModel: config.benchmark.model ?? config.proposer,
              judgeModel: config.judge,
              llm,
              signal,
            });
            benchmarkSummary = bench.summary;
            if (!bench.passed) {
              const regressedIds = bench.results
                .filter((r) => r.regressed)
                .map((r) => `${r.id}: ${r.reason}`)
                .join("; ");
              const benchReason = `Benchmark regression (${bench.summary})${regressedIds ? ` — ${regressedIds}` : ""}`;
              const benchVerdict: JudgeVerdict = {
                verdict: "reject",
                reason: benchReason,
                oscillationRisk: verdict.oscillationRisk,
              };
              let decisionSha: string | null = null;
              if (!dryRun) {
                try {
                  const commit = commitRejection(
                    config.harnessRepo,
                    safeProposal,
                    benchVerdict,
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
                reason: benchReason,
                oscillationRisk: verdict.oscillationRisk,
                decisionSha,
              });
              emitDecision(issueIndex, "rejected", safeProposal, benchReason);
              persistProgress(issueIndex + 1);
              continue;
            }
          } catch (err) {
            if (signal?.aborted) {
              throw err;
            }
            const reason = `Benchmark failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`;
            skipped.push({
              id: safeProposal.id,
              path: safeProposal.path,
              title: safeProposal.title,
              reason,
            });
            emitDecision(issueIndex, "skipped", safeProposal, reason);
            persistProgress(issueIndex + 1);
            continue;
          }
        }
      }

      if (dryRun) {
        adopted.push({
          id: safeProposal.id,
          action: safeProposal.action,
          path: safeProposal.path,
          title: safeProposal.title,
          sha: null,
          reason: verdict.reason,
          ...(benchmarkSummary ? { benchmarkSummary } : {}),
        });
      } else {
        try {
          applyHarnessEdit(config.harnessRepo, {
            path: safeProposal.path,
            content: safeProposal.content,
          });
          const extraPaths: string[] = [];
          if (config.benchmark.autoCaptureFriction) {
            const frictionEval = buildFrictionEvalFromProposal(safeProposal, digests, nowIso);
            if (frictionEval) {
              const { writtenPath, prunedPaths } = writeAndPruneFrictionEval(
                config.harnessRepo,
                frictionEval,
                config.benchmark.maxFrictionSamples,
              );
              extraPaths.push(writtenPath, ...prunedPaths);
            }
          }
          const commit = commitProposal(
            config.harnessRepo,
            safeProposal,
            verdict,
            config.proposer.model,
            config.judge.model,
            { benchmarkSummary, extraPaths },
          );
          if (commit.committed) {
            adopted.push({
              id: safeProposal.id,
              action: safeProposal.action,
              path: safeProposal.path,
              title: safeProposal.title,
              sha: commit.sha,
              reason: verdict.reason,
              ...(benchmarkSummary ? { benchmarkSummary } : {}),
            });
          } else {
            const reason = "No effective file diff to commit.";
            skipped.push({
              id: safeProposal.id,
              path: safeProposal.path,
              title: safeProposal.title,
              reason,
            });
            emitDecision(issueIndex, "skipped", safeProposal, reason);
          }
        } catch (err) {
          const reason = `Apply/commit failed: ${err instanceof Error ? err.message : String(err)}`;
          skipped.push({
            id: safeProposal.id,
            path: safeProposal.path,
            title: safeProposal.title,
            reason,
          });
          emitDecision(issueIndex, "skipped", safeProposal, reason);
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
    persistProgress(issueIndex + 1);
  }

  emit({
    phase: "apply",
    label: dryRun ? "summarizing dry-run" : "saving state",
    step: 2 + 2 * totalProposals,
    totalSteps: 2 + 2 * totalProposals,
    remainingCalls: 0,
    preview,
    outcome: lastOutcome,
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
