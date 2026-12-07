import { loadState, saveState, type RetroConfig } from "./config.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertCleanWorkingTree,
  commitProposal,
  commitRejection,
  ensureGitRepo,
  runGit,
  trackHarnessChanges,
} from "./git.ts";
import {
  applyVirtualEdit,
  benchTier,
  buildFrictionEvalFromProposal,
  hashBenchTree,
  loadBenchState,
  loadEvalCases,
  runBenchmarkCompare,
  saveBenchState,
  selectEvalCases,
  updateCaseStats,
  writeAndPruneFrictionEval,
  type HarnessRunner,
} from "./bench.ts";
import {
  clearCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
  type AdoptedOutcome,
  type RejectedOutcome,
  type RetroCheckpoint,
  type SkippedOutcome,
  type StagedAdoption,
} from "./checkpoint.ts";
import {
  applyHarnessEdit,
  formatHarnessTree,
  isProtectedEvalPath,
  validateSkillEdit,
  readHarnessTree,
  resolveHarnessPath,
} from "./harness.ts";
import { loadHarnessHistory } from "./history.ts";
import {
  createFetchLlmClient,
  DEFAULT_LLM_TIMEOUT_MS,
  type LlmClient,
  type LlmPrompt,
  type LlmStreamEvent,
  type PiAuthResolver,
} from "./llm.ts";
import {
  buildDraftPrompt,
  buildIssuePrompt,
  buildJudgePrompt,
  promptDefinition,
  buildReviewPrompt,
  parseSpotterOutput,
  parseJudgeVerdict,
  parseProposals,
  parseReviewVerdict,
  parseSingleProposal,
  validateReviewReplacement,
  type JudgeVerdict,
  type Proposal,
  type RetroIssue,
  type ReviewVerdict,
  type SuppressedIssue,
} from "./prompts.ts";
import {
  estimateHistoricalSavings,
  estimateTokens,
  formatTokenRoiBrief,
  getFileTokens,
  type HistoricalSavingsEstimate,
} from "./roi.ts";
import {
  collectRecentSessionsForHistoryCheck,
  collectSessions,
  formatSessionDigests,
} from "./sessions.ts";
import { truncateText } from "./utils.ts";
import { appendRunLog, createRunLog, sha256 } from "./run-log.ts";
// @ts-ignore - plain JS module has no declaration file
import { createEmbedder, cosine } from "../scripts/embed-index.mjs";

export {
  checkpointPathFor,
  clearCheckpoint,
  loadCheckpoint,
  saveCheckpoint,
  type AdoptedOutcome,
  type RejectedOutcome,
  type RetroCheckpoint,
  type SkippedOutcome,
} from "./checkpoint.ts";
export {
  parseIssues,
  parseJudgeVerdict,
  parseProposals,
  parseReviewVerdict,
  parseSingleProposal,
  type JudgeVerdict,
  type Proposal,
  type RetroIssue,
  type ReviewVerdict,
} from "./prompts.ts";
export {
  estimateHistoricalSavings,
  estimateTokens,
  type HistoricalSavingsEstimate,
} from "./roi.ts";

export interface RetroProgress {
  phase: "collect" | "history" | "issues" | "draft" | "review" | "judge" | "bench" | "apply";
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
  phase: "issues" | "draft" | "review" | "judge";
  model: string;
  label: string;
  /** "reset" signals the start of a new LLM call; "thinking" / "text" carry streamed tokens. */
  kind: "reset" | "thinking" | "text";
  delta: string;
}

const MAX_LEDGER_RUNS = 100;

export interface StagedSelfProposal {
  id: string;
  action: Proposal["action"];
  path: string;
  title: string;
  rationale: string;
  content: string;
  promptHash: string;
  sourceHash: string;
  createdAt: string;
  harnessRepo: string;
}

const stagedProposalDir = () => process.env.RETRO_STAGED_DIR ?? path.join(os.homedir(), ".pi", "agent", "pi-retro-staged");
const proposalSourceHash = (proposal: Proposal) => sha256(JSON.stringify({ id: proposal.id, action: proposal.action, path: proposal.path, title: proposal.title, content: proposal.content }));
const isRiskySelfPath = (file: string) => /^(AGENTS\.md|skills\/|tools\/|.*(?:plugin|config).*)/i.test(file);

export function stageSelfProposals(proposals: Array<{ proposal: Proposal; promptHash: string; harnessRepo: string }>): string[] {
  const dir = stagedProposalDir();
  fs.mkdirSync(dir, { recursive: true });
  return proposals.filter(({ proposal }) => isRiskySelfPath(proposal.path) && proposal.content !== null && /^[\w.-]{1,128}$/.test(proposal.id) && proposal.id !== "." && proposal.id !== "..").map(({ proposal, promptHash, harnessRepo }) => {
    const record: StagedSelfProposal = { id: proposal.id, action: proposal.action, path: proposal.path, title: proposal.title, rationale: proposal.rationale, content: proposal.content!, promptHash, sourceHash: proposalSourceHash(proposal), createdAt: new Date().toISOString(), harnessRepo };
    fs.writeFileSync(path.join(dir, `${proposal.id}.json`), JSON.stringify(record, null, 2), "utf8");
    return proposal.id;
  });
}

export function applyStagedProposal(id: string): { applied: boolean; path: string } {
  if (!/^[\w.-]+$/.test(id)) throw new Error("Invalid staged proposal id.");
  const file = path.join(stagedProposalDir(), `${id}.json`);
  const record = JSON.parse(fs.readFileSync(file, "utf8")) as StagedSelfProposal;
  const proposal: Proposal = { id: record.id, action: record.action, path: record.path, title: record.title, rationale: record.rationale, evidence: [], historyCheck: "", content: record.content };
  if (record.id !== id || proposalSourceHash(proposal) !== record.sourceHash) throw new Error("Staged proposal source hash mismatch.");
  applyHarnessEdit(record.harnessRepo, { path: record.path, content: record.content });
  return { applied: true, path: record.path };
}
/** Three LLM calls per issue: draft → review → judge. */
const CALLS_PER_ISSUE = 3;

export interface RetroRunOptions {
  dryRun?: boolean;
  /** Self-adoption runs are always non-mutating; proposals require explicit apply. */
  selfMode?: boolean;
  llm?: LlmClient;
  /** Optional custom harness runner for the end-of-run benchmark (defaults to real headless `pi` CLI). */
  benchmarkRunner?: HarnessRunner;
  /**
   * File spotted code_issues as bd leaves under this epic via `bd create --parent`.
   * Without it, code issues are only reported in the run summary for the calling agent.
   */
  fileCodeIssues?: { parentEpic: string; cwd?: string };
  /**
   * File enforcement signals (duplicate rejections) as bd leaves under this epic.
   * A duplicate means the existing rule is not being followed — the signal must not
   * be lost between sessions. Fail-soft per signal; summary always reports them.
   */
  enforcementBd?: { parentEpic: string; cwd?: string };
  /**
   * Rendered live tool inventory (extension/tool-inventory.ts format) shown to all
   * four LLM phases as "AVAILABLE TOOLS (THIS MACHINE)". Live /retro passes the
   * host session's tools; headless drivers collect via createAgentSession. When
   * omitted the section renders as "(not collected)" and phases see no list.
   */
  toolInventory?: string;
  nowIso?: string;
  authResolver?: PiAuthResolver;
  onProgress?: (progress: RetroProgress) => void;
  /** Live, readable record of the proposer/judge discussion (for the transcript). */
  onDiscussion?: (event: RetroDiscussionEvent) => void;
  /** Live token stream (thinking + output) for each LLM call during the run. */
  onStream?: (event: RetroStreamEvent) => void;
  signal?: AbortSignal;
  runLog?: ReturnType<typeof createRunLog>;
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
      type: "review";
      index: number;
      total: number;
      proposal: Proposal;
      review: ReviewVerdict;
      raw?: string;
      thinking?: string;
      durationMs?: number;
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

/** A code_issue routed out of the harness loop: the harness cannot patch foreign code. */
export interface FiledIssue {
  id: string;
  title: string;
  description: string;
  evidence: string[];
  targetPath: string;
  acceptance: string;
  testCommand: string;
  /** bd issue id when the issue was filed into a bd database, undefined when only reported. */
  bdId?: string;
}

/** A duplicate/rejected proposal whose friction is real despite the rule already existing. */
export interface EnforcementSignal {
  /** Proposal id that was rejected/skipped as a duplicate. */
  id: string;
  title: string;
  /** Which outcome produced the signal (judge-rejected / exact-duplicate / embedding-duplicate). */
  source: "judge-rejected" | "exact-duplicate" | "embedding-duplicate";
  /** Full judge/skip reason — often names the existing rule location (e.g. AGENTS.md section). */
  reason: string;
  /** The duplicate proposal's rationale: what the friction is and how the rule fails. */
  rationale: string;
  /** Full proposed content — reusable when strengthening enforcement of the existing rule. */
  content: string | null;
  /** Path the proposal targeted (often the skill/AGENTS.md section to enforce). */
  path: string;
  /** bd issue id when the signal was filed into a bd database, undefined when only reported. */
  bdId?: string;
}

/**
 * Duplicate-rejection reasons mean "the rule exists but the friction still happens" —
 * an enforcement problem, not a no-problem. Deterministic patterns only; anything else
 * (budget, judge failure, oscillation) is NOT an enforcement signal.
 *
 * Negation/incidental guards run first: "not a duplicate", "de-duplicate" and
 * "duplicate file writes" mention duplication but do NOT claim the proposal
 * duplicates an existing rule.
 */
const ENFORCEMENT_NEGATION_PATTERNS = [
  /\b(?:not|non|no)\b[^.]{0,20}duplicat/i,
  /\bde-?duplicat/i,
  /\bno paraphrase\b/i,
  /duplicate (?:file )?writes?/i,
  /duplicated effort/i,
];

const ENFORCEMENT_REASON_PATTERNS = [
  /\balready (?:covered|exists)\b/i,
  /\bembedding duplicate\b/i,
  /\bexact content hash\b/i,
  /\bparaphrase(?:-duplication)?\b/i,
  /\bduplicates?\s+(?:the|an?|existing|current|already)\b/i,
  /\bduplicates?\s+[A-Za-z0-9_./ \u00a7-]{0,40}\b(?:rule|section|skill|AGENTS\.md|DECISIONS\.md)\b/i,
  /\bmostly duplicates?\b/i,
];

export function isEnforcementReason(reason: string): boolean {
  if (ENFORCEMENT_NEGATION_PATTERNS.some((re) => re.test(reason))) {
    return false;
  }
  return ENFORCEMENT_REASON_PATTERNS.some((re) => re.test(reason));
}

function enforcementSignalFromProposal(
  proposal: { id: string; title: string; rationale?: string; content?: string | null; path?: string },
  source: EnforcementSignal["source"],
  reason: string,
): EnforcementSignal {
  return {
    id: proposal.id,
    title: proposal.title,
    source,
    reason,
    rationale: proposal.rationale ?? "",
    content: proposal.content ?? null,
    path: proposal.path ?? "",
  };
}

export interface RetroRunResult {
  dryRun: boolean;
  sessionsScanned: number;
  proposalsReceived: number;
  adopted: AdoptedOutcome[];
  rejected: RejectedOutcome[];
  skipped: SkippedOutcome[];
  /** code_issue problems found but not fixable by harness edits — hand them to the calling agent. */
  codeIssues: FiledIssue[];
  /**
   * Duplicate-rejected/skipped proposals: the friction is real but a rule already exists —
   * the problem is enforcement, and the signal must reach the calling agent (and bd).
   */
  enforcementSignals: EnforcementSignal[];
  /**
   * Friction the spotter recognized but withheld (already covered by an existing rule).
   * A covered rule that still gets violated is an enforcement problem; never dropped.
   */
  suppressedIssues: SuppressedIssue[];
  summary: string;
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

function filedIssueFromIssue(issue: RetroIssue): FiledIssue {
  return {
    id: issue.id,
    title: issue.title,
    description: issue.description,
    evidence: issue.evidence,
    targetPath: issue.targetPath ?? "",
    acceptance: issue.acceptance ?? "",
    testCommand: issue.testCommand ?? "",
  };
}

/**
 * File each code_issue as a bd leaf under `parentEpic` via `bd create --parent`.
 * Returns the issue with its bd id. bd is spawned in `cwd`; a missing bd binary
 * or failed create is returned per-issue instead of aborting the run.
 */
export type BdCreateFn = (argv: string[], cwd: string) => { status: number; stdout: string; stderr: string };

let bdCreateOverride: BdCreateFn | undefined;
/** Test hook: replace the real `bd` spawn. Pass undefined to restore the default. */
export function setBdCreateForTests(fn?: BdCreateFn): void {
  bdCreateOverride = fn;
}

async function fileCodeIssuesWithBd(
  issues: FiledIssue[],
  parentEpic: string,
  cwd: string,
): Promise<FiledIssue[]> {
  const results: FiledIssue[] = [];
  for (const issue of issues) {
    const description = [
      `Files: ${issue.targetPath}`,
      `Acceptance: ${issue.acceptance}`,
      `Test command: ${issue.testCommand}`,
      issue.description ? `\n${issue.description}` : "",
      issue.evidence.length > 0 ? `\nEvidence:\n${issue.evidence.map((e) => `- ${e}`).join("\n")}` : "",
      "\nFiled automatically by pi-retro (code_issue from session friction).",
    ]
      .filter(Boolean)
      .join("\n");
    try {
      let created: string;
      if (bdCreateOverride) {
        const result = bdCreateOverride(
          ["create", "--parent", parentEpic, "--title", issue.title, "--description", description, "--json"],
          cwd,
        );
        if (result.status !== 0) {
          throw new Error(result.stderr.trim() || `bd create exited ${result.status}`);
        }
        created = (JSON.parse(result.stdout) as { id?: string }).id ?? "";
      } else {
        const { spawnSync } = await import("node:child_process");
        // --json gives a stable "id" field; plain stdout embeds the id in prose.
        // No shell: bd resolves directly on PATH in tests and on this machine, and
        // shell:true on Windows breaks arguments containing spaces (cmd re-splits them).
        const result = spawnSync(
          "bd",
          ["create", "--parent", parentEpic, "--title", issue.title, "--description", description, "--json"],
          { cwd, encoding: "utf8", timeout: 30_000 },
        );
        if (result.status !== 0) {
          throw new Error(result.stderr?.trim() || `bd create exited ${result.status}`);
        }
        created = (JSON.parse(result.stdout ?? "{}") as { id?: string }).id ?? "";
      }
      results.push({ ...issue, bdId: created || undefined });
    } catch (err) {
      // Leave bdId unset — the summary still surfaces the issue to the agent.
      void err;
      results.push(issue);
    }
  }
  return results;
}

/**
 * File each enforcement signal as a bd leaf under `parentEpic`. Same spawn contract as
 * fileCodeIssuesWithBd: no shell (Windows cmd re-splits quoted args), 30s timeout,
 * fail-soft (bdId unset, signal still rendered in the summary).
 */
async function fileEnforcementSignalsWithBd(
  signals: EnforcementSignal[],
  parentEpic: string,
  cwd: string,
): Promise<EnforcementSignal[]> {
  const results: EnforcementSignal[] = [];
  for (const signal of signals) {
    const description = [
      `Rule exists but is violated: ${signal.reason}`,
      `Target path: ${signal.path}`,
      signal.rationale ? `\nProposal rationale:\n${signal.rationale}` : "",
      signal.content ? `\nProposed content (reusable for enforcement strengthening):\n${signal.content}` : "",
      "\nFiled automatically by pi-retro (enforcement signal: duplicate rejection means the existing rule is not being followed).",
    ]
      .filter(Boolean)
      .join("\n");
    const title = `Enforcement: ${signal.title}`;
    try {
      let created: string;
      if (bdCreateOverride) {
        const result = bdCreateOverride(
          ["create", "--parent", parentEpic, "--title", title, "--description", description, "--json"],
          cwd,
        );
        if (result.status !== 0) {
          throw new Error(result.stderr.trim() || `bd create exited ${result.status}`);
        }
        created = (JSON.parse(result.stdout) as { id?: string }).id ?? "";
      } else {
        const { spawnSync } = await import("node:child_process");
        const result = spawnSync(
          "bd",
          ["create", "--parent", parentEpic, "--title", title, "--description", description, "--json"],
          { cwd, encoding: "utf8", timeout: 30_000 },
        );
        if (result.status !== 0) {
          throw new Error(result.stderr?.trim() || `bd create exited ${result.status}`);
        }
        created = (JSON.parse(result.stdout ?? "{}") as { id?: string }).id ?? "";
      }
      results.push({ ...signal, bdId: created || undefined });
    } catch (err) {
      // Leave bdId unset — the summary still surfaces the signal to the agent.
      void err;
      results.push(signal);
    }
  }
  return results;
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
  if (result.codeIssues.length > 0) {
    lines.push("Code issues (harness cannot patch foreign code — fix or file tasks yourself):");
    for (const issue of result.codeIssues) {
      const where = issue.bdId ? ` [bd ${issue.bdId}]` : "";
      lines.push(`  # [${issue.id}] ${issue.title}${where}`);
      lines.push(`    files: ${issue.targetPath}`);
      lines.push(`    acceptance: ${issue.acceptance}`);
      lines.push(`    test: ${issue.testCommand}`);
      for (const ev of issue.evidence.slice(0, 3)) {
        lines.push(`    evidence: ${truncateReason(ev, 200)}`);
      }
    }
  }

  if (result.enforcementSignals.length > 0) {
    lines.push(
      "Enforcement signals (duplicate rejections — the rule exists but friction still happens; check/enforce):",
    );
    let filedCount = 0;
    for (const signal of result.enforcementSignals) {
      const where = signal.bdId ? ` [bd ${signal.bdId}]` : " [bd: not filed]";
      if (signal.bdId) filedCount++;
      lines.push(`  ! [${signal.source}] ${signal.title}${where}`);
      lines.push(`    target: ${signal.path}`);
      lines.push(`    reason: ${truncateReason(signal.reason, 240)}`);
    }
    if (filedCount > 0) {
      lines.push(
        `  (${filedCount} signal(s) filed as bd tickets — note: this happens in dry-run too, so dry-runs are not fully read-only)`,
      );
    }
  }

  if (result.suppressedIssues.length > 0) {
    lines.push(
      "Suppressed by spotter (already covered by existing rules — the friction still happened, check/enforce):",
    );
    for (const item of result.suppressedIssues) {
      lines.push(`  ! [suppressed] ${item.title}`);
      lines.push(`    covered by: ${truncateReason(item.coveredBy, 240)}`);
      for (const ev of item.evidence.slice(0, 2)) {
        lines.push(`    evidence: ${truncateReason(ev, 200)}`);
      }
    }
  }

  if (result.proposalsReceived === 0 && result.codeIssues.length === 0 && result.enforcementSignals.length === 0) {
    conclusion = result.suppressedIssues.length > 0
      ? `Conclusion: no new issues — but ${result.suppressedIssues.length} pattern(s) violate existing rules (suppressed, see above).`
      : "Conclusion: no generalizable friction found — harness unchanged.";
  } else if (result.adopted.length > 0) {
    conclusion = result.dryRun
      ? `Conclusion: ${result.adopted.length} change(s) would be adopted (dry-run — nothing committed).`
      : `Conclusion: ${result.adopted.length} change(s) adopted and committed to the harness.`;
  } else if (result.enforcementSignals.length > 0) {
    conclusion = `Conclusion: no changes adopted, but ${result.enforcementSignals.length} enforcement signal(s) — existing rules are being violated; see the signals above.`;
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

async function runRetroImpl(
  config: RetroConfig,
  options: RetroRunOptions,
): Promise<RetroRunResult> {
  const dryRun = Boolean(options.dryRun || options.selfMode);
  const runLog = options.runLog!;
  runLog.models = [config.proposer.model, config.judge.model];
  const rawLlm = options.llm ?? createFetchLlmClient(fetch, options.authResolver);
  // ponytail: chars/4 estimate for proposer/judge calls (providers report usage differently); benchmark runs add real usage.
  const usage = { tokens: 0 };
  const llm: LlmClient = {
    async complete(model, prompt, sig, onToken) {
      let streamed = 0;
      const out = await rawLlm.complete(model, prompt, sig, (ev) => {
        if (ev.kind === "thinking") streamed += ev.delta.length;
        onToken?.(ev);
      });
      usage.tokens += estimateTokens(prompt.system + prompt.user + out) + Math.ceil(streamed / 4);
      return out;
    },
  };
  const signal = options.signal;
  const throwIfAborted = () => signal?.throwIfAborted();
  let finalizing = false;
  const beginFinalization = () => {
    if (!finalizing) throwIfAborted();
    // Once the last batch starts writing commits, finish the cursor and
    // checkpoint updates even if the caller cancels during "saving state".
    if (!dryRun) finalizing = true;
  };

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
  if (checkpoint && (!checkpoint.sessionSnapshot || !checkpoint.harnessHead)) {
    throw new Error("This retro checkpoint lacks the original session or harness snapshot. Use /retro discard and rerun.");
  }
  const getHarnessHead = () => runGit(config.harnessRepo, ["rev-parse", "HEAD"]).trim();
  let expectedHarnessHead = checkpoint?.harnessHead ?? (dryRun ? undefined : getHarnessHead());
  class HarnessChanged extends Error {}
  const assertHarnessHead = () => {
    if (!dryRun && getHarnessHead() !== expectedHarnessHead) {
      throw new HarnessChanged("Harness HEAD changed since the retro snapshot. No further changes applied; use /retro discard and rerun.");
    }
  };
  const assertHarnessUnchanged = () => {
    if (!dryRun) {
      assertHarnessHead();
      try {
        assertCleanWorkingTree(config.harnessRepo);
      } catch (err) {
        throw new HarnessChanged(err instanceof Error ? err.message : String(err));
      }
    }
  };
  if (checkpoint) assertHarnessHead();
  // Use the time of collection, not the end of the spotter call, as the cursor.
  const nowIso = checkpoint?.nowIso ?? options.nowIso ?? new Date().toISOString();

  // Calls = 1 issue-spotter + (draft + review + judge) per issue. With 0 = unlimited the
  // issue count is unknown until the spotter returns, so estimate only that call.
  const cap = config.maxProposalsPerRun;
  const toolInventoryText = options.toolInventory;
  const initialCallEstimate = 1 + (cap > 0 ? CALLS_PER_ISSUE * cap : 0);
  const preIssuesRemaining = checkpoint ? CALLS_PER_ISSUE * checkpoint.pending.length : initialCallEstimate;
  emit({
    phase: "collect",
    label: checkpoint ? "collecting sessions (resume)" : "collecting sessions",
    step: 0,
    totalSteps: 2,
    remainingCalls: preIssuesRemaining,
  });

  const state = loadState(config.stateFile);
  const { digests, processedMap } = checkpoint?.sessionSnapshot ?? collectSessions({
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
      codeIssues: [],
      enforcementSignals: [],
      suppressedIssues: [],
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
      phase: "issues" | "draft" | "review" | "judge";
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
    const dispatch = async (request: LlmPrompt, label: string) => {
      const onToken = streamTokens(label);
      throwIfAborted();
      const response = await llm.complete(model, request, signal, onToken);
      throwIfAborted();
      return response;
    };
    const start = Date.now();
    const raw = await dispatch(prompt, meta.label);
    callDurations.push(Date.now() - start);
    try {
      const value = parse(raw);
      runLog.phases.push({ phase: meta.phase, ms: Date.now() - start, retries: 0, outcome: "success" });
      return {
        value,
        raw,
        thinking: thinking || undefined,
        durationMs: Date.now() - start,
        retries: 0,
      };
    } catch (firstErr) {
      runLog.phases.push({ phase: meta.phase, ms: Date.now() - start, retries: 0, outcome: "parse-error" });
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
              prompt.user,
              "",
              `Your previous reply was not valid JSON: ${errMsg}`,
              "Return the corrected reply as ONLY strict JSON per the schema. Escape every double quote, backslash, and newline inside string values (use \\\", \\\\, and \\n). No markdown fences, no commentary.",
              "",
              "Previous reply:",
              raw.slice(0, 12_000),
            ].join("\n"),
          };
      thinking = "";
      const retry1Start = Date.now();
      const repaired = await dispatch(repairPrompt, meta.retryLabel);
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
        const fresh = await dispatch(freshPrompt, retry2Label);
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

  const recordRejection = (proposal: Proposal, verdict: JudgeVerdict): string | null => {
    if (!finalizing) throwIfAborted();
    if (dryRun) return null;
    assertHarnessUnchanged();
    try {
      const commit = commitRejection(
        config.harnessRepo,
        proposal,
        verdict,
        config.proposer.model,
        config.judge.model,
        nowIso,
        expectedHarnessHead,
      );
      expectedHarnessHead = commit.fullSha ?? expectedHarnessHead;
      return commit.sha;
    } catch {
      assertHarnessUnchanged();
      return null;
    }
  };

  let issues: RetroIssue[];
  let totalProposals: number;
  let sessionsScanned: number;
  let stagedAdopted: StagedAdoption[];
  let adopted: AdoptedOutcome[];
  let rejected: RejectedOutcome[];
  let skipped: SkippedOutcome[];
  let codeIssues: FiledIssue[];
  let completedBefore: number;
  let issueMeta: { raw: string; thinking?: string; durationMs: number; retries: number } | undefined;

  // Duplicate rejections/skips are enforcement signals: the rule exists but friction
  // still happens. Collected across the whole run, reported always, filed to bd when
  // options.enforcementBd is set.
  const enforcementSignals: EnforcementSignal[] = [];
  const suppressedIssues: SuppressedIssue[] = [];
  const recordEnforcement = (
    proposal: Proposal,
    source: EnforcementSignal["source"],
    reason: string,
  ) => {
    if (isEnforcementReason(reason)) {
      enforcementSignals.push(enforcementSignalFromProposal(proposal, source, reason));
    }
  };

  const persistProgress = (nextIndex: number) => {
    throwIfAborted();
    if (!dryRun) {
      saveCheckpoint(config.stateFile, {
        version: 2,
        nowIso,
        sessionsScanned,
        sessionSnapshot: { digests, processedMap },
        harnessHead: expectedHarnessHead,
        totalProposals,
        pending: issues.slice(nextIndex),
        stagedAdopted,
        adopted,
        rejected,
        skipped,
        codeIssues,
        enforcementSignals,
        suppressedIssues,
      });
    }
  };

  const baselineTree = readHarnessTree(config.harnessRepo);

  if (checkpoint) {
    issues = checkpoint.pending;
    totalProposals = checkpoint.totalProposals;
    sessionsScanned = checkpoint.sessionsScanned;
    stagedAdopted = checkpoint.stagedAdopted ? [...checkpoint.stagedAdopted] : [];
    adopted = checkpoint.adopted;
    rejected = checkpoint.rejected;
    skipped = checkpoint.skipped;
    codeIssues = checkpoint.codeIssues ?? [];
    enforcementSignals.push(...(checkpoint.enforcementSignals ?? []));
    suppressedIssues.push(...(checkpoint.suppressedIssues ?? []));
    completedBefore = totalProposals - issues.length;
  } else {
    throwIfAborted();
    const issuePrompt = buildIssuePrompt({
      harnessTreeText: formatHarnessTree(baselineTree),
      gitHistory: history.gitHistory,
      decisions: history.decisions,
      sessionDigestsText,
      maxIssues: cap,
      toolInventoryText,
    });
    const issueResult = await callJson(
      config.proposer,
      issuePrompt,
      (raw) => parseSpotterOutput(raw, cap),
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
    issues = issueResult.value.issues;
    suppressedIssues.push(...issueResult.value.suppressed);
    // code_issue problems target foreign code the harness cannot patch: route them
    // out of the draft loop entirely (no draft/review/judge calls wasted) and file
    // them per options.fileCodeIssues instead.
    const harnessIssues: RetroIssue[] = [];
    const spottedCodeIssues: RetroIssue[] = [];
    for (const issue of issues) {
      if (issue.kind === "code_issue") {
        spottedCodeIssues.push(issue);
      } else {
        harnessIssues.push(issue);
      }
    }
    codeIssues = spottedCodeIssues.map(filedIssueFromIssue);
    if (options.fileCodeIssues?.parentEpic && codeIssues.length > 0) {
      codeIssues = await fileCodeIssuesWithBd(
        codeIssues,
        options.fileCodeIssues.parentEpic,
        options.fileCodeIssues.cwd ?? process.cwd(),
      );
    }
    issues = harnessIssues;
    issueMeta = {
      raw: issueResult.raw,
      thinking: issueResult.thinking,
      durationMs: issueResult.durationMs,
      retries: issueResult.retries,
    };

    totalProposals = issues.length;
    sessionsScanned = digests.length;
    stagedAdopted = [];
    adopted = [];
    rejected = [];
    skipped = [];
    completedBefore = 0;
    if (issues.length > 0) persistProgress(0);
  }

  let candidateTree = baselineTree;
  for (const staged of stagedAdopted) {
    candidateTree = applyVirtualEdit(candidateTree, {
      path: staged.proposal.path,
      content: staged.proposal.content,
    });
  }

  const preview = issuePreviewLines(issues);
  let lastOutcome: string | undefined;
  const totalSteps = 2 + CALLS_PER_ISSUE * totalProposals;

  if (issues.length > 0) {
    emit({
      phase: "issues",
      label: checkpoint
        ? `resuming — ${issues.length} issue(s) pending`
        : `found ${issues.length} issue(s) — drafting proposals`,
      step: 1 + CALLS_PER_ISSUE * completedBefore,
      totalSteps,
      remainingCalls: CALLS_PER_ISSUE * issues.length,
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
      step: 4 + CALLS_PER_ISSUE * (completedBefore + index),
      totalSteps,
      remainingCalls: CALLS_PER_ISSUE * (issues.length - index - 1),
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

  for (const [issueIndex, issue] of issues.entries()) {
    throwIfAborted();
    const globalIndex = completedBefore + issueIndex;
    const remaining = CALLS_PER_ISSUE * (issues.length - issueIndex);

    // 1. Draft a proposal (solution) addressing this issue.
    options.onDiscussion?.({
      type: "draft-start",
      index: globalIndex + 1,
      total: totalProposals,
      model: config.proposer.model,
      issue,
    });
    const draftTree = candidateTree;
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
      toolInventoryText,
    });
    let proposal: Proposal;
    let draftResult: { raw: string; thinking?: string; durationMs: number; retries: number };
    try {
      const r = await callJson(config.proposer, draftPrompt, parseSingleProposal, {
        phase: "draft",
        label: `drafting proposal ${globalIndex + 1}/${totalProposals}: ${truncateText(issue.title, 50)}`,
        retryLabel: "proposer retry (invalid JSON)",
        step: 2 + CALLS_PER_ISSUE * globalIndex,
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
      validateSkillEdit(normalizedPath, proposal.content, draftTree);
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

    let safeProposal: Proposal = { ...proposal, path: normalizedPath };

    // Exact content duplicates are unconditional; semantic matches either dedup
    // at the high threshold or consolidate by targeting the existing file.
    if (safeProposal.content !== null) {
      const contentHash = sha256(safeProposal.content.trim());
      const exact = draftTree.find((file) => sha256(file.content.trim()) === contentHash);
      if (exact) {
        const reason = `Exact content hash already exists in ${exact.path}.`;
        skipped.push({ id: safeProposal.id, path: safeProposal.path, title: safeProposal.title, reason });
        recordEnforcement(safeProposal, "exact-duplicate", reason);
        emitDecision(issueIndex, "skipped", safeProposal, reason);
        persistProgress(issueIndex + 1);
        continue;
      }
      if (config.embeddingModelDir) {
        const embedder = await createEmbedder({ modelDir: config.embeddingModelDir });
        if (embedder.available) {
          const proposalVector = await embedder.embed(safeProposal.content);
          let match: { path: string; score: number } | undefined;
          if (proposalVector) for (const file of draftTree) {
            const vector = await embedder.embed(file.content);
            const score = cosine(proposalVector, vector);
            if (score !== null && (!match || score > match.score)) match = { path: file.path, score };
          }
          if (match && match.score >= config.dedupHigh) {
            const reason = `Embedding duplicate (${match.score.toFixed(3)}) of ${match.path}.`;
            skipped.push({ id: safeProposal.id, path: safeProposal.path, title: safeProposal.title, reason });
            recordEnforcement(safeProposal, "embedding-duplicate", reason);
            emitDecision(issueIndex, "skipped", safeProposal, reason);
            persistProgress(issueIndex + 1);
            continue;
          }
          if (match && match.score >= config.consolidateLow) safeProposal = { ...safeProposal, path: match.path };
        }
      }
    }

    // Reuse the tree and history loaded for drafting this issue (disk hasn't changed since draft).
    const currentTree = draftTree;
    const currentHistory = draftHistory;

    // 1b. Enforce configurable always-on AGENTS.md token budget (allow shrink if already over budget)
    let beforeTokens = getFileTokens(currentTree, safeProposal.path);
    let afterTokens = estimateTokens(safeProposal.content);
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

    // 2b. Adversarial review stage (fail-closed): verify cited evidence against
    // the digests, catch paraphrase-duplication, tighten or consolidate before
    // the judge spends a call on a sloppy draft.
    const draftId = safeProposal.id;
    let review: ReviewVerdict;
    let reviewRaw = "";
    let reviewThinking: string | undefined;
    let reviewDurationMs = 0;
    try {
      const reviewPrompt = buildReviewPrompt({
        proposal: safeProposal,
        harnessTreeText: formatHarnessTree(currentTree),
        gitHistory: currentHistory.gitHistory,
        decisions: currentHistory.decisions,
        sessionDigestsText,
        toolInventoryText,
      });
      const reviewResult = await callJson(config.judge, reviewPrompt, (raw) => parseReviewVerdict(raw, draftId), {
        phase: "review",
        label: `reviewing proposal ${globalIndex + 1}/${totalProposals}`,
        retryLabel: "reviewer retry (invalid JSON)",
        step: 3 + CALLS_PER_ISSUE * globalIndex,
        totalSteps,
        remainingCalls: remaining - 1,
        timeoutMs: config.judge.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS,
        preview,
        focus: `review: [${safeProposal.action}] ${truncateText(safeProposal.title, 80)}`,
        outcome: lastOutcome,
      });
      review = reviewResult.value;
      reviewRaw = reviewResult.raw;
      reviewThinking = reviewResult.thinking;
      reviewDurationMs = reviewResult.durationMs;
    } catch (err) {
      if (signal?.aborted) {
        throw err;
      }
      const reason = `Review failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`;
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

    throwIfAborted();
    options.onDiscussion?.({
      type: "review",
      index: globalIndex + 1,
      total: totalProposals,
      proposal: safeProposal,
      review,
      raw: reviewRaw,
      thinking: reviewThinking,
      durationMs: reviewDurationMs,
    });
    throwIfAborted();

    if (review.verdict === "reject") {
      emitDecision(issueIndex, "rejected", safeProposal, `Reviewer: ${review.reason}`);
      const reviewReason = `Reviewer: ${review.reason}`;
      const reviewDecisionSha = recordRejection(safeProposal, {
        verdict: "reject", reason: reviewReason, oscillationRisk: "low",
      });
      rejected.push({
        id: safeProposal.id,
        path: safeProposal.path,
        title: safeProposal.title,
        reason: reviewReason,
        oscillationRisk: "low",
        decisionSha: reviewDecisionSha,
      });
      recordEnforcement(safeProposal, "judge-rejected", reviewReason);
      persistProgress(issueIndex + 1);
      continue;
    }

    if (review.verdict === "revise") {
      // Re-validate the replacement through the same scope + budget gates.
      try {
        const revised = review.proposal;
        if (!revised) throw new Error("Missing reviewer replacement.");
        validateReviewReplacement(revised, draftId);
        const resolved = resolveHarnessPath(config.harnessRepo, revised.path);
        if (isProtectedEvalPath(resolved.relativePath)) {
          throw new Error("Cannot modify protected evals/ path.");
        }
        if (revised.content === null && resolved.relativePath === "DECISIONS.md") {
          throw new Error("Cannot delete DECISIONS.md.");
        }
        validateSkillEdit(resolved.relativePath, revised.content, currentTree);
        if (
          resolved.relativePath === "AGENTS.md" &&
          estimateTokens(revised.content) > config.maxAgentsMdTokens &&
          estimateTokens(revised.content) >= getFileTokens(currentTree, "AGENTS.md")
        ) {
          throw new Error("Revised AGENTS.md exceeds token budget.");
        }
        safeProposal = { ...revised, path: resolved.relativePath };
        // Recompute the ROI inputs for the FINAL proposal — the judge must
        // price the replacement, not the discarded draft.
        beforeTokens = getFileTokens(currentTree, safeProposal.path);
        afterTokens = estimateTokens(safeProposal.content);
      } catch {
        // A broken revision must never slip past the gates — fail closed.
        const reason = "Reviewer revision failed validation; proposal skipped.";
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
        promptHash: runLog.promptHash,
        tokenRoiBrief,
        harnessTreeText: formatHarnessTree(currentTree),
        gitHistory: currentHistory.gitHistory,
        decisions: currentHistory.decisions,
        sessionDigestsText,
        toolInventoryText,
      });
      const judgeResult = await callJson(config.judge, judgePrompt, parseJudgeVerdict, {
        phase: "judge",
        label: `judging proposal ${globalIndex + 1}/${totalProposals}`,
        retryLabel: "judge retry (invalid JSON)",
        step: 4 + CALLS_PER_ISSUE * globalIndex,
        totalSteps,
        remainingCalls: remaining - 2,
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

    throwIfAborted();
    // 4. Stage Judge-adopted proposals for a single end-of-run real harness benchmark,
    // or log Judge-rejected proposals immediately to DECISIONS.md.
    if (verdict.verdict === "adopt") {
      stagedAdopted.push({ proposal: safeProposal, verdict });
      candidateTree = applyVirtualEdit(candidateTree, {
        path: safeProposal.path,
        content: safeProposal.content,
      });
    } else {
      const decisionSha = recordRejection(safeProposal, verdict);
      rejected.push({
        id: safeProposal.id,
        path: safeProposal.path,
        title: safeProposal.title,
        reason: verdict.reason,
        oscillationRisk: verdict.oscillationRisk,
        decisionSha,
      });
      recordEnforcement(safeProposal, "judge-rejected", verdict.reason);
    }
    persistProgress(issueIndex + 1);
  }

  // 5. End-of-run real harness A/B benchmark (baseline vs. all staged proposals at once)
  if (stagedAdopted.length > 0) {
    let benchmarkSummary: string | undefined;
    let batchAllowed = true;

    if (config.benchmark.enabled) {
      const allEvals = loadEvalCases(config.harnessRepo);
      if (allEvals.length > 0) {
        const benchState = loadBenchState(config.stateFile);
        const baselineHash = hashBenchTree(baselineTree);
        if (benchState.baselineTreeHash !== baselineHash) {
          benchState.baselineTreeHash = baselineHash;
          benchState.baselines = {};
        }
        const tier = benchTier(stagedAdopted.map((s) => s.proposal));
        const selectedEvals = selectEvalCases(allEvals, {
          maxCases: config.benchmark.maxCasesPerRun,
          targetPaths: stagedAdopted.map((s) => s.proposal.path),
          tier,
          stats: benchState.cases,
        });
        const candidateResponses: Record<string, string> = {};
        emit({
          phase: "bench",
          label: `benchmarking candidate harness (${stagedAdopted.length} change(s), ${selectedEvals.length} eval(s), ${tier})`,
          step: 2 + CALLS_PER_ISSUE * totalProposals,
          totalSteps,
          remainingCalls: 0,
          preview,
          focus: `[bench] baseline vs candidate (${stagedAdopted.length} change(s), ${selectedEvals.length}/${allEvals.length} evals)`,
          outcome: lastOutcome,
        });
        try {
          const bench = await runBenchmarkCompare({
            evalCases: selectedEvals,
            totalCasesAvailable: allEvals.length,
            baselineTree,
            candidateTree,
            runner: options.benchmarkRunner,
            runnerModel: config.benchmark.model,
            piCommand: config.benchmark.piCommand,
            timeoutMs: config.benchmark.timeoutMs,
            judgeModel: config.judge,
            llm,
            signal,
            baselineCache: benchState.baselines,
            candidateResponses,
            usage,
          });
          throwIfAborted();
          benchmarkSummary = bench.summary;
          if (!dryRun) {
            assertHarnessUnchanged();
            updateCaseStats(benchState, bench.results, nowIso);
            // Once committed, the candidate tree is the next run's baseline: its responses are free baselines then.
            if (bench.passed) {
              benchState.baselineTreeHash = hashBenchTree(candidateTree);
              benchState.baselines = candidateResponses;
            }
            saveBenchState(config.stateFile, benchState);
          }
          if (!bench.passed) {
            batchAllowed = false;
            const regressedIds = bench.results
              .filter((r) => r.regressed)
              .map((r) => `${r.id}: ${r.reason}`)
              .join("; ");
            const benchReason = `Benchmark regression (${bench.summary})${regressedIds ? ` — ${regressedIds}` : ""}`;
            // Stored in DECISIONS.md/git, which the proposer reads: aggregate only, so it can't optimize for the judge.
            const storedBenchReason = `Benchmark regression (${bench.summary})`;
            beginFinalization();
            for (const { proposal: stagedProp, verdict: stagedVerdict } of stagedAdopted) {
              const benchVerdict: JudgeVerdict = {
                verdict: "reject",
                reason: storedBenchReason,
                oscillationRisk: stagedVerdict.oscillationRisk,
              };
              const decisionSha = recordRejection(stagedProp, benchVerdict);
              rejected.push({
                id: stagedProp.id,
                path: stagedProp.path,
                title: stagedProp.title,
                reason: benchReason,
                oscillationRisk: stagedVerdict.oscillationRisk,
                decisionSha,
              });
              stagedAdopted = stagedAdopted.filter((item) => item.proposal.id !== stagedProp.id);
              persistProgress(issues.length);
            }
            lastOutcome = `rejected batch (${stagedAdopted.length}): ${truncateText(benchReason, 140)}`;
          }
        } catch (err) {
          if (signal?.aborted || err instanceof HarnessChanged) {
            throw err;
          }
          batchAllowed = false;
          const reason = `Benchmark failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`;
          for (const { proposal: stagedProp } of stagedAdopted) {
            skipped.push({
              id: stagedProp.id,
              path: stagedProp.path,
              title: stagedProp.title,
              reason,
            });
          }
          lastOutcome = `skipped batch (${stagedAdopted.length}): ${truncateText(reason, 140)}`;
        }
      }
    }

    if (batchAllowed) {
      beginFinalization();
      for (const { proposal: stagedProp, verdict: stagedVerdict } of stagedAdopted) {
        if (dryRun) {
          if (options.selfMode) {
            stageSelfProposals([{ proposal: stagedProp, promptHash: runLog.promptHash, harnessRepo: config.harnessRepo }]);
          }
          adopted.push({
            id: stagedProp.id,
            action: stagedProp.action,
            path: stagedProp.path,
            title: stagedProp.title,
            sha: null,
            reason: stagedVerdict.reason,
            ...(benchmarkSummary ? { benchmarkSummary } : {}),
          });
          continue;
        }
        assertHarnessUnchanged();
        const changes = trackHarnessChanges(config.harnessRepo, expectedHarnessHead!);
        try {
          changes.write(stagedProp.path, () => applyHarnessEdit(config.harnessRepo, stagedProp));
          const extraPaths: string[] = [];
          if (config.benchmark.autoCaptureFriction) {
            const frictionEval = buildFrictionEvalFromProposal(
              stagedProp,
              digests,
              nowIso,
              loadEvalCases(config.harnessRepo).map((e) => e.evalCase),
            );
            if (frictionEval) {
              const { writtenPath, prunedPaths } = writeAndPruneFrictionEval(
                config.harnessRepo,
                frictionEval,
                config.benchmark.maxFrictionSamples,
                changes.write,
              );
              extraPaths.push(writtenPath, ...prunedPaths);
            }
          }
          const commit = commitProposal(
            config.harnessRepo,
            stagedProp,
            stagedVerdict,
            config.proposer.model,
            config.judge.model,
            { benchmarkSummary, extraPaths, changes },
          );
          if (commit.committed) {
            expectedHarnessHead = commit.fullSha ?? expectedHarnessHead;
            adopted.push({
              id: stagedProp.id,
              action: stagedProp.action,
              path: stagedProp.path,
              title: stagedProp.title,
              sha: commit.sha,
              reason: stagedVerdict.reason,
              ...(benchmarkSummary ? { benchmarkSummary } : {}),
            });
            stagedAdopted = stagedAdopted.filter((item) => item.proposal.id !== stagedProp.id);
            persistProgress(issues.length);
          } else {
            skipped.push({
              id: stagedProp.id,
              path: stagedProp.path,
              title: stagedProp.title,
              reason: "No effective file diff to commit.",
            });
          }
        } catch (err) {
          changes.rollback();
          assertHarnessHead();
          skipped.push({
            id: stagedProp.id,
            path: stagedProp.path,
            title: stagedProp.title,
            reason: `Apply/commit failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }
  }

  beginFinalization();
  emit({
    phase: "apply",
    label: dryRun ? "summarizing dry-run" : "saving state",
    step: 2 + CALLS_PER_ISSUE * totalProposals,
    totalSteps: 2 + CALLS_PER_ISSUE * totalProposals,
    remainingCalls: 0,
    preview,
    outcome: lastOutcome,
  });

  if (!finalizing) throwIfAborted();
  // File enforcement signals (duplicate rejections) as bd leaves when configured.
  // Runs in both modes: a dry-run discovers real friction too, and these tickets are
  // the owner-ordered way to keep the "rule violated" signal alive.
  if (options.enforcementBd?.parentEpic && enforcementSignals.length > 0) {
    const filed = await fileEnforcementSignalsWithBd(
      enforcementSignals,
      options.enforcementBd.parentEpic,
      options.enforcementBd.cwd ?? process.cwd(),
    );
    enforcementSignals.length = 0;
    enforcementSignals.push(...filed);
  }
  if (!dryRun) {
    assertHarnessUnchanged();
    saveState(config.stateFile, {
      lastRunIso: nowIso,
      processedSessions: processedMap,
      runs: [
        ...(state.runs ?? []),
        {
          at: nowIso,
          sessions: digests.length,
          frictionTurns: digests.reduce((n, d) => n + d.frictionSignals.length, 0),
          sessionTokens: digests.reduce((n, d) => n + (d.totalTokens ?? 0), 0),
          retroTokens: usage.tokens,
          adopted: adopted.length,
        },
      ].slice(-MAX_LEDGER_RUNS),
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
    codeIssues,
    enforcementSignals,
    suppressedIssues,
  };
  runLog.verdicts = rejected;
  runLog.skipReasons = skipped.map((item) => item.reason);
  runLog.costEstimate.tokens = usage.tokens;
  runLog.gateOutput = adopted.map((item) => item.title);
  return { ...base, summary: formatRetroSummary(base) };
}

export async function runRetro(config: RetroConfig, options: RetroRunOptions = {}): Promise<RetroRunResult> {
  const log = createRunLog(config, options.dryRun || options.selfMode ? "dry-run" : "normal", sha256(formatHarnessTree(readHarnessTree(config.harnessRepo))));
  // Freeze the prompt definition before any LLM call; every judge in this run sees this version.
  log.promptHash = sha256(promptDefinition());
  log.models = [config.proposer.model, config.judge.model];
  const internalOptions = { ...options, runLog: log };
  try {
    return await runRetroImpl(config, internalOptions);
  } catch (error) {
    log.gateOutput.push(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    appendRunLog(config.stateFile, log);
  }
}
