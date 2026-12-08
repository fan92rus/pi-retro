import type { ProposalAction } from "./git.ts";
import { extractJson } from "./json-extract.ts";

export function promptDefinition(): string {
  return [buildIssuePrompt, buildDraftPrompt, buildReviewPrompt, buildJudgePrompt]
    .map((prompt) => prompt.toString())
    .join("\n");
}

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

/** Adversarial review stage between draft and judge (retro.ts). */
export interface ReviewVerdict {
  verdict: "pass" | "revise" | "reject";
  reason: string;
  /** Replacement proposal when verdict is "revise"; null otherwise. */
  proposal: Proposal | null;
}

/** A generalizable problem found in the sessions (phase 1) — not a solution yet. */
export type RetroIssueKind = "harness_patch" | "code_issue" | "tool_plugin_idea";

export interface RetroIssue {
  id: string;
  kind: RetroIssueKind;
  title: string;
  description: string;
  evidence: string[];
  evidenceRefs?: string[];
  targetPath?: string;
  acceptance?: string;
  testCommand?: string;
}

/**
 * A friction pattern the spotter recognized but did NOT report as an issue because an
 * existing harness rule already covers it (spotter rule 5). "Already covered" + recurring
 * friction = the rule exists but is not being followed; the owner must see that instead
 * of the pattern vanishing into spotter silence.
 */
export interface SuppressedIssue {
  title: string;
  coveredBy: string;
  evidence: string[];
}

const VALID_ACTIONS = new Set<ProposalAction>(["add", "update", "expand", "shrink"]);
const VALID_RISKS = new Set<"none" | "low" | "high">(["none", "low", "high"]);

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

function issueFromObject(item: unknown): RetroIssue {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("Each issue must be a JSON object.");
  }
  const obj = item as Record<string, unknown>;
  const issueKind = obj.kind === undefined ? "harness_patch" : obj.kind;
  if (typeof issueKind !== "string" || !["harness_patch", "code_issue", "tool_plugin_idea"].includes(issueKind)) {
    throw new Error("Unknown issue kind.");
  }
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
  const kind = issueKind as RetroIssueKind;
  const requiredText = (key: string): string => {
    const value = obj[key];
    if (typeof value !== "string" || !value.trim()) throw new Error(`Issue '${obj.id}' requires non-empty '${key}'.`);
    return value.trim();
  };
  if (kind === "code_issue") {
    requiredText("targetPath"); requiredText("acceptance"); requiredText("testCommand");
    if (!Array.isArray(obj.evidenceRefs) || !obj.evidenceRefs.some((ref) => typeof ref === "string" && ref.trim())) {
      throw new Error(`Issue '${obj.id}' requires non-empty 'evidenceRefs'.`);
    }
  }
  return {
    id: obj.id.trim(),
    kind,
    ...(kind === "code_issue" ? { evidenceRefs: coerceEvidence(obj.evidenceRefs, `Issue '${obj.id}' evidenceRefs`), targetPath: requiredText("targetPath"), acceptance: requiredText("acceptance"), testCommand: requiredText("testCommand") } : {}),
    title: obj.title.trim(),
    description: obj.description.trim(),
    evidence,
  };
}

/** Parse the issue list: which generalizable problems the sessions reveal. */
export function parseIssues(rawText: string, maxIssues: number): RetroIssue[] {
  return parseSpotterOutput(rawText, maxIssues).issues;
}

function suppressedFromObject(item: unknown): SuppressedIssue {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    throw new Error("Each suppressed entry must be a JSON object.");
  }
  const obj = item as Record<string, unknown>;
  if (typeof obj.title !== "string" || obj.title.trim().length === 0) {
    throw new Error("Suppressed entry missing non-empty string field 'title'.");
  }
  if (typeof obj.coveredBy !== "string" || obj.coveredBy.trim().length === 0) {
    throw new Error(`Suppressed entry '${obj.title}' missing non-empty string field 'coveredBy'.`);
  }
  return {
    title: obj.title.trim(),
    coveredBy: obj.coveredBy.trim(),
    evidence: coerceEvidence(obj.evidence, `Suppressed entry '${obj.title}'`),
  };
}

/**
 * Parse the full spotter output: issues to route into the pipeline plus suppressed
 * entries (friction the spotter recognized but withheld because an existing rule covers
 * it — spotter rule 5). Suppressed entries never enter draft/review/judge; they surface
 * in the summary so a covered-but-violated rule stays visible to the owner.
 */
export function parseSpotterOutput(rawText: string, maxIssues: number): { issues: RetroIssue[]; suppressed: SuppressedIssue[] } {
  let parsed = extractJson(rawText);
  let suppressedRaw: unknown[] = [];
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec.suppressed)) {
      suppressedRaw = rec.suppressed;
    }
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
  const issues: RetroIssue[] = [];
  let firstError: unknown;
  for (const item of items) {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const kind = (item as Record<string, unknown>).kind;
      if (typeof kind === "string" && !["harness_patch", "code_issue", "tool_plugin_idea"].includes(kind)) continue;
    }
    try {
      issues.push(issueFromObject(item));
    } catch (err) {
      firstError ??= err;
    }
  }
  const suppressed: SuppressedIssue[] = [];
  for (const item of suppressedRaw) {
    try {
      suppressed.push(suppressedFromObject(item));
    } catch (err) {
      firstError ??= err;
    }
  }
  if (issues.length === 0 && suppressed.length === 0 && (firstError || items.length > 0)) {
    throw firstError ?? new Error("Issue output contained no valid entries.");
  }
  return { issues, suppressed };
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

export function validateReviewReplacement(proposal: Proposal, draftId?: string): void {
  if (draftId !== undefined && proposal.id !== draftId) {
    throw new Error("Review replacement must preserve the draft ID.");
  }
  if (!proposal.evidence.some((item) => typeof item === "string" && item.trim().length > 0)) {
    throw new Error("Review replacement requires nonempty evidence.");
  }
}

function rejectDuplicateJsonKeys(json: string): void {
  let index = 0;
  const whitespace = () => { while (/\s/.test(json[index] ?? "")) index++; };
  const readString = (): string => {
    const start = index++;
    while (index < json.length) {
      if (json[index] === "\\") index += 2;
      else if (json[index++] === '"') return JSON.parse(json.slice(start, index)) as string;
    }
    throw new Error("Invalid JSON string.");
  };
  const value = (): void => {
    whitespace();
    if (json[index] === "{") {
      index++;
      whitespace();
      const keys = new Set<string>();
      if (json[index] === "}") { index++; return; }
      while (true) {
        whitespace();
        const key = readString();
        if (keys.has(key)) throw new Error(`Duplicate review output key: '${key}'.`);
        keys.add(key);
        whitespace(); index++; // colon; JSON.parse already validated syntax
        value(); whitespace();
        if (json[index++] === "}") return;
      }
    }
    if (json[index] === "[") {
      index++; whitespace();
      if (json[index] === "]") { index++; return; }
      while (true) { value(); whitespace(); if (json[index++] === "]") return; }
    }
    if (json[index] === '"') { readString(); return; }
    while (index < json.length && !/[\\s,\]}]/.test(json[index]!)) index++;
  };
  value();
}

export function parseReviewVerdict(rawText: string, draftId?: string): ReviewVerdict {
  const reply = rawText.trim();
  const fence = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(reply);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fence?.[1] ?? reply);
  } catch {
    throw new Error("Review output must contain exactly one valid JSON verdict.");
  }
  rejectDuplicateJsonKeys(fence?.[1] ?? reply);
  if (Array.isArray(parsed)) {
    if (parsed.length !== 1) {
      throw new Error("Review output must contain exactly one verdict.");
    }
    parsed = parsed[0];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Review output must be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  const verdictNorm = typeof obj.verdict === "string" ? obj.verdict.trim().toLowerCase() : "";
  if (verdictNorm !== "pass" && verdictNorm !== "revise" && verdictNorm !== "reject") {
    throw new Error(`Invalid review verdict: ${String(obj.verdict)}`);
  }
  if (typeof obj.reason !== "string" || obj.reason.trim().length === 0) {
    throw new Error("Review output missing non-empty 'reason'.");
  }
  if (verdictNorm === "revise") {
    if (!obj.proposal || typeof obj.proposal !== "object" || Array.isArray(obj.proposal)) {
      throw new Error("Review verdict 'revise' requires a full replacement 'proposal' object.");
    }
    const proposal = proposalFromObject(obj.proposal as Record<string, unknown>);
    validateReviewReplacement(proposal, draftId);
    return { verdict: "revise", reason: obj.reason.trim(), proposal };
  }
  return { verdict: verdictNorm, reason: obj.reason.trim(), proposal: null };
}

/**
 * Adversarial review between draft and judge: verifies the cited evidence
 * against the session digests, checks paraphrase-duplication against the
 * existing harness, and may tighten/consolidate the proposal instead of
 * letting the judge see a sloppy draft.
 */
export function buildReviewPrompt(params: {
  proposal: Proposal;
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
  toolInventoryText?: string;
}): { system: string; user: string } {
  const system = [
    "You are the Proposal Reviewer in pi-retro — an adversarial checker BETWEEN the proposer and the judge. Adopted proposals are auto-committed without human diff review, so your job is to catch weak proposals before the judge wastes a call on them.",
    "Check the proposal below and return exactly one of:",
    '- "pass": evidence is real and cited correctly, and the change is a non-duplicative improvement. Behavior-preserving shrink or consolidation and useful helpers for existing skills qualify without adding new policy.',
    '- "revise": the idea is worth keeping but the draft is flawed (evidence misquoted, content too verbose, overlaps an existing file that should be targeted instead). Return a FULL corrected proposal object under "proposal" — same id, nonempty evidence from the digests, improved content. Never invent evidence.',
    '- "reject": the change merely adds another copy of existing guidance (paraphrase counts), the evidence is fabricated or one-off, or the change is out of scope. State the decisive factor in "reason".',
    "",
    "HARD RULES:",
    "1. VERIFY EVIDENCE: every cited session ID/quote must appear in the RECENT SCRUBBED SESSION FRICTION DIGESTS. If the quotes do not exist, that is reject-grade fabrication — unless a correct quote exists in the digests, in which case prefer revise.",
    "2. CHECK DUPLICATION against the CURRENT HARNESS TREE: revise duplicate additions to improve the existing file or reject them. Removing duplicate wording while preserving its rule is consolidation, not duplication.",
    "3. SCOPE SAFETY: relative harness-repo path only; never .., absolute paths, .git, or extension source code; never delete DECISIONS.md.",
    '4. In "revise", the replacement content must be TERSE — no padding, no restating what existing rules already say.',
    "",
    "Return ONLY a strict JSON object:",
    '{ "verdict": "pass" | "revise" | "reject", "reason": "max 2 sentences", "proposal": <full replacement proposal object, or null> }',
  ].join("\n");

  const user = [
    "=== PROPOSAL TO REVIEW ===",
    JSON.stringify(params.proposal, null, 2),
    "",
    harnessContextUser(params),
  ].join("\n");

  return { system, user };
}

function harnessContextUser(params: {
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
  toolInventoryText?: string;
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
    "=== AVAILABLE TOOLS (THIS MACHINE, FROM THE LIVE PI SESSION) ===",
    params.toolInventoryText || "(not collected)",
    "",
    "=== RECENT SCRUBBED SESSION FRICTION DIGESTS ===",
    params.sessionDigestsText,
  ].join("\n");
}

function tokenEconomyRule(agentsMdTokens: number, maxAgentsMdTokens: number): string {
  return `TOKEN ECONOMY: AGENTS.md is loaded on EVERY turn (current: ~${agentsMdTokens} / ${maxAgentsMdTokens} est. tokens budget). Keep AGENTS.md ultra-terse (1-line rules). Move specialized or longer workflows into on-demand skills/* or prompts/* instead of bloating AGENTS.md. Never exceed the AGENTS.md token budget without pruning.`;
}

/** Phase 1: collect the list of generalizable ISSUES (problems), not solutions. */
export function buildIssuePrompt(params: {
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
  maxIssues: number;
  toolInventoryText?: string;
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
    "5. ALREADY COVERED = SUPPRESSED, not invisible: Before reporting an issue, check the CURRENT HARNESS TREE and the content of existing AGENTS.md/skills it names. If an existing rule already states the same point — even in different words — do NOT add it to \"issues\"; instead add one entry to the top-level \"suppressed\" array (same JSON object, kind = \"suppressed\") with coveredBy naming the existing rule/file and the same session evidence. A covered rule that still gets violated is an enforcement problem the owner must see. Paraphrase-duplication counts as duplication.",
    "6. Classify every issue with kind: harness_patch, code_issue, or tool_plugin_idea. For code_issue include evidenceRefs, targetPath, acceptance, and testCommand; all must be nonempty strings (evidenceRefs is an array).",
    "6b. TOOL CHOICE is a first-class friction source: assistant turns show the tools called with short argument previews, and the AVAILABLE TOOLS section lists the tools declared to the model on this machine (name — purpose and when to use). When the agent repeatedly picks a slow, unavailable, or otherwise worse tool while a tool from AVAILABLE TOOLS is a clearly better fit — e.g. shelling out to raw grep/find/cat when dedicated search/read tools exist — report the issue even though no tool ever errored, and NAME the better tool from the list in the issue description; naming it is diagnostic evidence, not the solution (the proposal phase decides the fix). Cite the repeated pattern, not one call. Classify it harness_patch when the fix is a harness rule, tool_plugin_idea when the fix is a missing tool or plugin. Merge all tool-choice evidence into one issue, not one per tool pair. Inefficiency snapshots show mechanical measurements (N read windows, repeated bash probes, context growth) as friction without errors; compare the call profile with AVAILABLE TOOLS and NAME the tool whose purpose covers the target. High call volume alone is not a defect: an inefficiency signal is valid only when the call profile is clearly covered by a dedicated tool from AVAILABLE TOOLS (repeated grep probes -> a dedicated search tool, offset-window paging -> a ranged read tool); work iterations without a clearly better tool are measurement, not friction.",
    "7. Describe the problem only — do NOT prescribe a file, action, or solution (that is the proposal phase).",
    "8. Return ONLY a strict JSON array of typed issues (no markdown commentary outside JSON):",
    "[",
    "  {",
    '    "id": "short-kebab-id",',
    '    "kind": "harness_patch | code_issue | tool_plugin_idea",',
    '    "title": "Concise problem statement",',
    '    "description": "What goes wrong, why it is general, and its impact",',
    '    "evidence": ["session <id>: <concrete friction observation>"]',
    "  }",
    "]",
    "",
    "When one or more issues are suppressed by rule 5, return an object instead of a bare array:",
    '{ "issues": [ ...same issue objects... ], "suppressed": [ { "title": "Concise pattern", "coveredBy": "AGENTS.md §N / skills/x/SKILL.md — what the existing rule says", "evidence": ["session <id>: <observation showing the covered rule was still violated>"] } ] }',
    "A bare array is still accepted (treated as issues-only).",
  ].join("\n");
  return { system, user: harnessContextUser(params) };
}

/** Phase 2: draft one complete proposal (solution) addressing a single issue. */
export function buildDraftPrompt(params: {
  issue: RetroIssue;
  issues: RetroIssue[];
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
  agentsMdTokens: number;
  maxAgentsMdTokens: number;
  toolInventoryText?: string;
}): { system: string; user: string } {
  const system = [
    "You are the Proposer in pi-retro. Draft ONE complete, high-leverage proposal (solution) that addresses the issue below.",
    "",
    "STRICT RULES:",
    "1. Address exactly this issue with the single best small, targeted change to a harness file (AGENTS.md, skills/<name>/SKILL.md, a helper script in skills/<name>/scripts/, or prompts/*). Choose the action and path yourself.",
    "1b. SKILL FORMAT (pi drops anything else silently): a skill is skills/<kebab-name>/SKILL.md starting with frontmatter \"---\\nname: <kebab-name>\\ndescription: <one line: what it does and when to use it>\\n---\\n\". The description is all the agent sees until it opens the skill, so make it state the trigger. Scripts go in skills/<name>/scripts/<file> (shebang first line, invoked by relative path from SKILL.md) and only into a skill that already exists.",
    "2. Allowed actions: \"add\", \"update\", \"expand\", or \"shrink\" (pruning bloat is encouraged).",
    "3. Cite concrete session evidence (session ID + quote/pattern) and explain why the fix is a general rule rather than a one-off patch.",
    "3b. CONSOLIDATE FIRST: Use the CURRENT HARNESS TREE to find the existing skill or AGENTS.md that covers the topic. Prefer a behavior-preserving shrink or consolidation, a targeted update/expansion, or a useful helper script in that existing skill. Use a new skills/<name>/ directory only when no existing file covers the topic.",
    ...(params.toolInventoryText
      ? [
          "3c. TOOL NAMES MUST BE REAL: when the proposal tells the agent to use a tool, NAME it exactly as listed in the AVAILABLE TOOLS (THIS MACHINE) section below — never invent tool names. A rule naming a tool that is not actually loaded is worse than no rule.",
        ]
      : []),
    "4. ANTI-OSCILLATION RULE: Check the COMPLETE git history and DECISIONS.md. NEVER re-introduce a reverted commit or previously rejected idea unless new session evidence directly addresses the original failure reason.",
    "5. SCOPE SAFETY: Only target relative paths inside the harness repo (never .., absolute paths, .git, or extension source code). Never delete DECISIONS.md.",
    `6. ${tokenEconomyRule(params.agentsMdTokens, params.maxAgentsMdTokens)}`,
    "7. Return ONLY a strict JSON object matching this schema (no markdown commentary outside JSON):",
    "{",
    '  "id": "short-kebab-id",',
    '  "action": "add" | "update" | "expand" | "shrink",',
    '  "path": "skills/example-skill/SKILL.md",',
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

export function buildJudgePrompt(params: {
  proposal: Proposal;
  promptHash?: string;
  tokenRoiBrief: string;
  harnessTreeText: string;
  gitHistory: string;
  decisions: string;
  sessionDigestsText: string;
  toolInventoryText?: string;
}): { system: string; user: string } {
  const system = [
    "You are the independent Judge in pi-retro. You gate changes to the agent harness; adopted proposals are auto-committed without human diff review.",
    "Evaluate the single proposal below against SEVEN criteria:",
    "1. Session evidence: Is the problem real, recurring, and supported by the session digests, or is it a one-off / hallucinated issue?",
    "2. Harness quality: Does it improve the harness without contradicting existing rules or over-specifying?",
    "3. Anti-oscillation: Check the COMPLETE git history (including reverts) and DECISIONS.md. Reject if it bounces back toward a reverted commit or previously rejected idea without compelling new evidence addressing the original failure reason.",
    "4. Scope safety: Relative path inside the harness repo, no path traversal, no .git edits, no secrets, no extension self-modification.",
    "5. Token economy & ROI: pi stays lean (~8-10k tokens per call). AGENTS.md is always-on every turn, whereas skills/* and prompts/* are on-demand. Weigh the per-turn token cost against generous expected future savings (a single avoided user correction or tool-error retry saves ~8-10k tokens!) and the bounded past-history check below. Reject verbose prose or low-ROI AGENTS.md additions; favor terse 1-line rules, shrink/pruning edits, or moving specialized workflows to skills/*.",
    "6. PARAPHRASE DUPLICATION: Reject adding another copy of existing guidance, even with different wording. Behavior-preserving shrink or consolidation that reduces context cost is an improvement. A useful helper for an existing skill may implement a documented workflow without adding a new rule.",
    "7. NEW-SKILL BAR: Apply only when creating a new skill directory in the CURRENT HARNESS TREE. The proposal must name an existing skill it checked and explain why none covers the topic. If there are no existing skills, confirm from the tree that no existing file covers it. Reject overlapping new skills, even when worded differently.",
    "",
    'Pure shrink: Remove duplicate wording in AGENTS.md while keeping the same behavior; eligible if the evidence supports the savings.',
    'Existing-skill helper: Add skills/checks/scripts/check.sh under the existing checks skill to reduce repeated manual steps; not subject to the new-skill bar.',
    'Genuinely new skill: Create skills/new-topic/SKILL.md in a directory absent from the tree; it must meet the new-skill bar.',
    "",
    "Be strict: the default verdict is REJECT. Adopt only with concrete evidence when the proposal meets every applicable criterion. Return ONLY a strict JSON object:",
    '{ "verdict": "adopt" | "reject", "reason": "max 2 sentences; lead with the decisive factor", "oscillationRisk": "none" | "low" | "high" }',
  ].join("\n");

  const user = [
    ...(params.promptHash ? [`PROMPT VERSION HASH: ${params.promptHash}`, ""] : []),
    "=== PROPOSAL TO EVALUATE ===",
    JSON.stringify(params.proposal, null, 2),
    "",
    "=== TOKEN COST & BOUNDED PAST-SAVINGS BRIEF ===",
    params.tokenRoiBrief,
    "",
    harnessContextUser(params),
  ].join("\n");

  return { system, user };
}
