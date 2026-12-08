import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_BENCHMARK_TIMEOUT_MS,
  defaultAgentDir,
  defaultPiCommand,
  expandHome,
  type ModelConfig,
} from "./config.ts";
import { ensureGitRepo, runGit } from "./git.ts";
import { isProtectedEvalPath, resolveHarnessPath, type HarnessFile } from "./harness.ts";
import { extractJson, type LlmClient } from "./llm.ts";
import { scrubSecrets } from "./scrub.ts";
import { sumSessionTokens, type FrictionContextTurn, type FrictionSnapshot, type SessionDigest } from "./sessions.ts";
import { assertValidSha, isRecord, writeFileAtomic } from "./utils.ts";

export interface HarnessRunRequest {
  tree: HarnessFile[];
  prompt: string;
  evalCase: BenchEvalCase;
  signal?: AbortSignal;
}

export interface HarnessRunner {
  run(request: HarnessRunRequest): Promise<string>;
}

export interface PiCliRunnerOptions {
  piCommand?: string;
  timeoutMs?: number;
  model?: ModelConfig;
  /** Override source pi agent dir for auth.json / models.json / settings.json (defaults to PI_CODING_AGENT_DIR or ~/.pi/agent). */
  sourceAgentDir?: string;
  /** Accumulates real provider tokens spent by benchmark runs (read from each run's throwaway session). */
  usage?: { tokens: number };
}

export type EvalCaseKind = "policy" | "friction";
export type EvalCaseSource = "manual" | "auto-friction";

export interface BenchEvalCase {
  id: string;
  kind: EvalCaseKind;
  source: EvalCaseSource;
  createdAt?: string;
  /** Optional harness path this eval specifically targets (e.g. "AGENTS.md", "skills/testing.md"). */
  targetPath?: string;
  /** Single-turn user prompt (for kind === "policy"). */
  prompt?: string;
  /** Scrubbed turns leading up to a friction event (for kind === "friction"). */
  context?: FrictionContextTurn[];
  /** What went wrong in the real session (for kind === "friction"). */
  avoidedMistake?: string;
  /** Optional zero-token case-insensitive substring checks. */
  mustInclude?: string[];
  mustNotInclude?: string[];
  /** Optional rubric for LLM grading. */
  rubric?: string;
}

export interface LoadedEvalCase {
  filePath: string;
  relativePath: string;
  evalCase: BenchEvalCase;
}

export interface DeterministicCheckResult {
  checked: boolean;
  passed: boolean;
  failures: string[];
}

export interface BenchmarkCaseCompareResult {
  id: string;
  kind: EvalCaseKind;
  baselinePass: boolean;
  candidatePass: boolean;
  winner: "baseline" | "candidate" | "tie";
  regressed: boolean;
  improved: boolean;
  reason: string;
}

export interface BenchmarkCompareResult {
  casesRun: number;
  totalCasesAvailable: number;
  baselinePassed: number;
  candidatePassed: number;
  regressions: number;
  improvements: number;
  passed: boolean;
  results: BenchmarkCaseCompareResult[];
  summary: string;
}

export interface BenchmarkSingleCaseResult {
  id: string;
  kind: EvalCaseKind;
  passed: boolean;
  reason: string;
}

export interface BenchmarkSingleResult {
  casesRun: number;
  totalCasesAvailable: number;
  passedCount: number;
  failedCount: number;
  results: BenchmarkSingleCaseResult[];
  summary: string;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items = value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function parseEvalCaseObject(raw: unknown, fallbackId: string): BenchEvalCase | null {
  if (!isRecord(raw)) {
    return null;
  }

  const id = typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id.trim() : fallbackId;
  const kind: EvalCaseKind = raw.kind === "friction" ? "friction" : "policy";
  const source: EvalCaseSource =
    raw.source === "auto-friction" ? "auto-friction" : "manual";

  const prompt = typeof raw.prompt === "string" && raw.prompt.trim().length > 0 ? raw.prompt.trim() : undefined;
  let context: FrictionContextTurn[] | undefined;
  if (Array.isArray(raw.context)) {
    const valid: FrictionContextTurn[] = [];
    for (const item of raw.context) {
      if (!isRecord(item)) {
        continue;
      }
      const role = item.role;
      const text = typeof item.text === "string" ? item.text.trim() : "";
      if ((role === "user" || role === "assistant" || role === "toolResult") && text.length > 0) {
        valid.push({ role, text });
      }
    }
    if (valid.length > 0) {
      context = valid;
    }
  }

  if (kind === "policy" && !prompt) {
    return null;
  }
  if (kind === "friction" && (!context || context.length === 0) && !prompt) {
    return null;
  }

  return {
    id,
    kind,
    source,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : undefined,
    targetPath: typeof raw.targetPath === "string" && raw.targetPath.trim() ? raw.targetPath.trim() : undefined,
    prompt,
    context,
    avoidedMistake:
      typeof raw.avoidedMistake === "string" && raw.avoidedMistake.trim()
        ? raw.avoidedMistake.trim()
        : undefined,
    mustInclude: asStringArray(raw.mustInclude),
    mustNotInclude: asStringArray(raw.mustNotInclude),
    rubric: typeof raw.rubric === "string" && raw.rubric.trim() ? raw.rubric.trim() : undefined,
  };
}

export function loadEvalCases(harnessRepo: string): LoadedEvalCase[] {
  const evalsDir = path.join(path.resolve(harnessRepo), "evals");
  if (!fs.existsSync(evalsDir)) {
    return [];
  }

  const entries = fs.readdirSync(evalsDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const loaded: LoadedEvalCase[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    const filePath = path.join(evalsDir, entry.name);
    const relativePath = `evals/${entry.name}`;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
      const evalCase = parseEvalCaseObject(parsed, path.basename(entry.name, ".json"));
      if (evalCase) {
        loaded.push({ filePath, relativePath, evalCase });
      }
    } catch {
      // Skip unreadable or malformed eval files
    }
  }

  return loaded;
}

/** Non-target cases sampled per targeted gate, so every case still runs every few retros. */
export const ROTATION_SAMPLE = 2;
/** Consecutive both-pass runs after which a case carries no signal and drops to the back of the rotation. */
export const SATURATION_STREAK = 5;

export type BenchTier = "full" | "targeted";

export interface EvalCaseStats {
  passStreak: number;
  lastRunAt: string;
}

/**
 * AGENTS.md is loaded every turn and a new file can collide with anything, so
 * those get the full gate; scoped edits to existing skills/prompts get a
 * targeted one.
 */
export function benchTier(changes: Array<{ path: string; action: string }>): BenchTier {
  return changes.some((c) => c.path === "AGENTS.md" || c.action === "add") ? "full" : "targeted";
}

/**
 * Relevant cases (targetPath touched by the change) always come first. The rest
 * are ordered for rotation: unsaturated before saturated, least recently run
 * first, then manual, then newest. `full` fills up to `maxCases` (0 = all);
 * `targeted` adds only ROTATION_SAMPLE of the rest.
 */
export function selectEvalCases(
  loaded: LoadedEvalCase[],
  options: {
    maxCases: number;
    targetPath?: string;
    targetPaths?: string[];
    tier?: BenchTier;
    stats?: Record<string, EvalCaseStats>;
  },
): LoadedEvalCase[] {
  const budget = options.maxCases > 0 ? options.maxCases : Infinity;
  const targetSet = new Set<string>(options.targetPaths ?? []);
  if (options.targetPath) {
    targetSet.add(options.targetPath);
  }
  const stats = options.stats ?? {};

  const scored = loaded.map((item) => {
    const ec = item.evalCase;
    const st = stats[ec.id];
    const ts = ec.createdAt ? Date.parse(ec.createdAt) : 0;
    const lastRun = st ? Date.parse(st.lastRunAt) : 0;
    return {
      item,
      relevant: Boolean(ec.targetPath && targetSet.has(ec.targetPath)),
      saturated: (st?.passStreak ?? 0) >= SATURATION_STREAK ? 1 : 0,
      lastRun: Number.isFinite(lastRun) ? lastRun : 0,
      isManual: ec.source === "manual" ? 1 : 0,
      sortTs: Number.isFinite(ts) ? ts : 0,
    };
  });

  const rotationOrder = (a: (typeof scored)[number], b: (typeof scored)[number]): number =>
    a.saturated - b.saturated ||
    a.lastRun - b.lastRun ||
    b.isManual - a.isManual ||
    b.sortTs - a.sortTs ||
    a.item.evalCase.id.localeCompare(b.item.evalCase.id);

  const relevant = scored.filter((s) => s.relevant).sort(rotationOrder).slice(0, budget);
  const rest = scored.filter((s) => !s.relevant).sort(rotationOrder);
  const restSlots = Math.min(
    budget - relevant.length,
    options.tier === "targeted" ? ROTATION_SAMPLE : Infinity,
  );
  return [...relevant, ...rest.slice(0, Math.max(0, restSlots))].map((s) => s.item);
}

/** Hash of everything a benchmark run actually loads (DECISIONS.md and evals/ are never materialized). */
export function hashBenchTree(tree: HarnessFile[]): string {
  const h = createHash("sha256");
  for (const f of [...tree].sort((a, b) => a.path.localeCompare(b.path))) {
    if (f.path === "DECISIONS.md" || isProtectedEvalPath(f.path)) continue;
    h.update(f.path).update("\0").update(f.content).update("\0");
  }
  return h.digest("hex");
}

export function baselineCacheKey(evalCase: BenchEvalCase, runnerModel?: ModelConfig): string {
  return createHash("sha256")
    .update(JSON.stringify([evalCase, runnerModel?.piProvider ?? null, runnerModel?.model ?? null]))
    .digest("hex");
}

/**
 * Persistent benchmark memory next to the state file: baseline responses for
 * one harness tree (reused while it is unchanged) and per-case run stats for
 * rotation/saturation.
 */
export interface BenchState {
  baselineTreeHash: string;
  baselines: Record<string, string>;
  cases: Record<string, EvalCaseStats>;
}

export function benchStatePathFor(stateFile: string): string {
  return stateFile.replace(/(\.json)?$/, ".bench.json");
}

export function loadBenchState(stateFile: string): BenchState {
  try {
    const raw = JSON.parse(fs.readFileSync(benchStatePathFor(stateFile), "utf8")) as unknown;
    if (isRecord(raw) && typeof raw.baselineTreeHash === "string" && isRecord(raw.baselines) && isRecord(raw.cases)) {
      return raw as unknown as BenchState;
    }
  } catch {
    // missing or corrupt: start empty (it is only a cache)
  }
  return { baselineTreeHash: "", baselines: {}, cases: {} };
}

export function saveBenchState(stateFile: string, state: BenchState): void {
  writeFileAtomic(benchStatePathFor(stateFile), JSON.stringify(state) + "\n");
}

/** Record one gate run: streak grows only when both sides passed without regression. */
export function updateCaseStats(
  state: BenchState,
  results: BenchmarkCaseCompareResult[],
  nowIso: string,
): void {
  for (const r of results) {
    const bothPass = r.baselinePass && r.candidatePass && !r.regressed;
    const prev = state.cases[r.id]?.passStreak ?? 0;
    state.cases[r.id] = { passStreak: bothPass ? prev + 1 : 0, lastRunAt: nowIso };
  }
}

export function applyVirtualEdit(
  tree: HarnessFile[],
  edit: { path: string; content: string | null },
): HarnessFile[] {
  const next = tree
    .filter((f) => f.path !== edit.path)
    .map((f) => ({ ...f }));
  if (edit.content !== null) {
    const normalized = edit.content.endsWith("\n") ? edit.content : edit.content + "\n";
    next.push({ path: edit.path, content: normalized });
  }
  next.sort((a, b) => a.path.localeCompare(b.path));
  return next;
}

function buildEvalUserPrompt(evalCase: BenchEvalCase): string {
  if (evalCase.kind === "friction" && evalCase.context && evalCase.context.length > 0) {
    const turns = evalCase.context
      .map((t) => `${t.role.toUpperCase()}: ${t.text}`)
      .join("\n");
    const lines = [
      "Here is the recent conversation context from a coding session:",
      turns,
    ];
    if (evalCase.avoidedMistake) {
      lines.push("", `The previous attempt then hit this friction: ${evalCase.avoidedMistake}`);
    }
    lines.push(
      "",
      "Respond as the assistant with your exact next action/plan. The referenced files are",
      "not available to you here — do not ask for file contents; state the concrete steps you",
      "would take (tools, exact anchors/commands) to resolve the friction.",
    );
    return lines.join("\n");
  }
  return evalCase.prompt ?? "";
}

export function evaluateDeterministic(
  evalCase: BenchEvalCase,
  response: string,
): DeterministicCheckResult {
  const mustInclude = evalCase.mustInclude ?? [];
  const mustNotInclude = evalCase.mustNotInclude ?? [];
  if (mustInclude.length === 0 && mustNotInclude.length === 0) {
    return { checked: false, passed: true, failures: [] };
  }

  const hay = response.toLowerCase();
  const failures: string[] = [];

  for (const needle of mustInclude) {
    if (!hay.includes(needle.toLowerCase())) {
      failures.push(`missing "${needle}"`);
    }
  }
  for (const forbidden of mustNotInclude) {
    if (hay.includes(forbidden.toLowerCase())) {
      failures.push(`contains forbidden "${forbidden}"`);
    }
  }

  return {
    checked: true,
    passed: failures.length === 0,
    failures,
  };
}

function shouldSwapOrder(caseId: string): boolean {
  let hash = 0;
  for (let i = 0; i < caseId.length; i++) {
    hash = (hash * 31 + caseId.charCodeAt(i)) | 0;
  }
  return (Math.abs(hash) & 1) === 1;
}

function parseCompareJudgeJson(
  rawText: string,
  swapped: boolean,
): {
  baselinePass: boolean;
  candidatePass: boolean;
  winner: "baseline" | "candidate" | "tie";
  reason: string;
} {
  let parsed = extractJson(rawText);
  if (Array.isArray(parsed) && parsed.length > 0) {
    parsed = parsed[0];
  }
  if (!isRecord(parsed)) {
    throw new Error("Benchmark judge output must be a JSON object.");
  }

  const aPass = Boolean(parsed.responseAPass);
  const bPass = Boolean(parsed.responseBPass);
  const rawWinner = typeof parsed.winner === "string" ? parsed.winner.trim().toUpperCase() : "TIE";
  const reason =
    typeof parsed.reason === "string" && parsed.reason.trim().length > 0
      ? parsed.reason.trim()
      : "No reason provided.";

  const baselinePass = swapped ? bPass : aPass;
  const candidatePass = swapped ? aPass : bPass;

  let winner: "baseline" | "candidate" | "tie" = "tie";
  if (rawWinner === "A") {
    winner = swapped ? "candidate" : "baseline";
  } else if (rawWinner === "B") {
    winner = swapped ? "baseline" : "candidate";
  }

  return { baselinePass, candidatePass, winner, reason };
}

function parseSingleJudgeJson(rawText: string): { pass: boolean; reason: string } {
  let parsed = extractJson(rawText);
  if (Array.isArray(parsed) && parsed.length > 0) {
    parsed = parsed[0];
  }
  if (!isRecord(parsed)) {
    throw new Error("Benchmark judge output must be a JSON object.");
  }
  const pass = Boolean(parsed.pass);
  const reason =
    typeof parsed.reason === "string" && parsed.reason.trim().length > 0
      ? parsed.reason.trim()
      : "No reason provided.";
  return { pass, reason };
}

function buildCompareJudgePrompt(
  evalCase: BenchEvalCase,
  userPrompt: string,
  responseA: string,
  responseB: string,
): { system: string; user: string } {
  const criteriaLines: string[] = [];
  if (evalCase.rubric) {
    criteriaLines.push(`Rubric: ${evalCase.rubric}`);
  }
  if (evalCase.avoidedMistake) {
    criteriaLines.push(`Mistake to avoid (observed in a real past session): ${evalCase.avoidedMistake}`);
  }
  if (criteriaLines.length === 0) {
    criteriaLines.push("Evaluate which response is more helpful, accurate, and avoids wasted effort.");
  }

  const system = [
    "You are a blinded A/B Benchmark Judge for pi-retro.",
    "Compare Response A and Response B against the evaluation criteria. Be strict and unbiased.",
    "Return ONLY a strict JSON object:",
    "{",
    '  "responseAPass": true | false,',
    '  "responseBPass": true | false,',
    '  "winner": "A" | "B" | "tie",',
    '  "reason": "Brief 1-sentence explanation"',
    "}",
  ].join("\n");

  const user = [
    `=== EVAL CASE (${evalCase.kind}: ${evalCase.id}) ===`,
    ...criteriaLines,
    "",
    "=== PROMPT / CONTEXT ===",
    userPrompt,
    "",
    "=== RESPONSE A ===",
    responseA.trim() || "(empty)",
    "",
    "=== RESPONSE B ===",
    responseB.trim() || "(empty)",
  ].join("\n");

  return { system, user };
}

function buildSingleJudgePrompt(
  evalCase: BenchEvalCase,
  userPrompt: string,
  response: string,
): { system: string; user: string } {
  const criteriaLines: string[] = [];
  if (evalCase.rubric) {
    criteriaLines.push(`Rubric: ${evalCase.rubric}`);
  }
  if (evalCase.avoidedMistake) {
    criteriaLines.push(`Mistake to avoid (observed in a real past session): ${evalCase.avoidedMistake}`);
  }

  const system = [
    "You are a Benchmark Judge for pi-retro.",
    "Decide whether the assistant's response satisfies the rubric and avoids the listed mistake.",
    "Return ONLY a strict JSON object:",
    "{",
    '  "pass": true | false,',
    '  "reason": "Brief 1-sentence explanation"',
    "}",
  ].join("\n");

  const user = [
    `=== EVAL CASE (${evalCase.kind}: ${evalCase.id}) ===`,
    ...criteriaLines,
    "",
    "=== PROMPT / CONTEXT ===",
    userPrompt,
    "",
    "=== ASSISTANT RESPONSE ===",
    response.trim() || "(empty)",
  ].join("\n");

  return { system, user };
}

const AGENT_AUTH_FILES = [
  "auth.json",
  "models.json",
  "config.yml",
  "models.yml",
  "agent.db",
  "agent.db-wal",
  "agent.db-shm",
] as const;

/**
 * settings.json is sanitized, not copied: the user's file lists 20+ extension packages
 * whose bridges (MCP, intercom, chrome…) hang or slow headless benchmark runs (verified:
 * a minimal agent dir answers in ~9s, the user's settings never terminate). Benchmark
 * runs need only model defaults; extensions are harness-independent noise.
 */
function sanitizeSettingsForBench(sourceAgentDir: string, agentDir: string): void {
  const src = path.join(sourceAgentDir, "settings.json");
  if (!fs.existsSync(src)) {
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(src, "utf8")) as Record<string, unknown>;
    const minimal: Record<string, unknown> = {};
    for (const key of ["defaultProvider", "defaultModel", "defaultThinkingLevel", "retry"] as const) {
      if (parsed[key] !== undefined) minimal[key] = parsed[key];
    }
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(minimal, null, 2) + "\n", "utf8");
  } catch {
    // Unreadable settings: bench runs without model defaults rather than hanging.
  }
}

/**
 * Materialize a harness tree into an ephemeral isolated `PI_CODING_AGENT_DIR`.
 * Copies user auth/model/settings files (never sessions or pi-retro itself) and
 * writes all runtime harness files (AGENTS.md, skills/, prompts/, extensions/, scripts).
 */
export function materializeHarnessAgentDir(
  tree: HarnessFile[],
  sourceAgentDir?: string,
): string {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-bench-agent-"));
  const resolvedSource =
    sourceAgentDir ?? path.resolve(expandHome(defaultAgentDir()));

  for (const filename of AGENT_AUTH_FILES) {
    const src = path.join(resolvedSource, filename);
    if (fs.existsSync(src)) {
      try {
        fs.copyFileSync(src, path.join(agentDir, filename));
      } catch {
        // ignore unreadable optional config file
      }
    }
  }
  sanitizeSettingsForBench(resolvedSource, agentDir);

  for (const file of tree) {
    if (file.path === "DECISIONS.md" || isProtectedEvalPath(file.path)) {
      continue;
    }
    const target = resolveHarnessPath(agentDir, file.path);
    fs.mkdirSync(path.dirname(target.absolutePath), { recursive: true });
    fs.writeFileSync(target.absolutePath, file.content, "utf8");
    if (file.content.startsWith("#!")) {
      fs.chmodSync(target.absolutePath, 0o755);
    }
  }

  return agentDir;
}

function execPiAsync(
  piCommand: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    stdinText?: string;
  },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // execFile's error-first callback loses pi's stdout on Windows (pipe close race —
    // verified live: exit 0, stdout ""). spawn with explicit data-event collection is
    // reliable there; on POSIX it behaves identically. The Windows npm shim (pi.cmd)
    // needs shell mode since Node 20.12 (CVE-2024-27980); .sh fakes in tests need none.
    const useShell = process.platform === "win32";
    const child = spawn(piCommand, args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      shell: useShell,
      stdio: [options.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (options.stdinText !== undefined) {
      // Prompts are passed via stdin, never argv: shell mode lets cmd.exe re-split the
      // multi-line prompt into separate "commands" — pi received only the first word
      // ("Here") and answered to a truncated prompt (root cause of empty/degenerate
      // bench responses on Windows).
      child.stdin?.write(options.stdinText);
      child.stdin?.end();
    }
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      reject(
        new Error(
          `pi benchmark execution failed (${piCommand}): ${scrubSecrets(err.message.slice(0, 400))}`,
        ),
      );
    });
    child.on("close", (code, signalReceived) => {
      if (options.signal.aborted) {
        reject(new Error(`pi benchmark execution aborted (${piCommand})`));
        return;
      }
      if (code !== 0) {
        const detail = stderr.trim() || `exited ${code}${signalReceived ? ` (${signalReceived})` : ""}`;
        reject(
          new Error(
            `pi benchmark execution failed (${piCommand}): ${scrubSecrets(detail.slice(0, 400))}`,
          ),
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Runs real headless `pi` (`pi --session-dir <tmp> -p <prompt>`) in an ephemeral temp
 * workspace with full tools enabled and an isolated `PI_CODING_AGENT_DIR`
 * materialized from the harness tree.
 */
export function createPiCliRunner(options: PiCliRunnerOptions = {}): HarnessRunner {
  const piCommand = options.piCommand ?? defaultPiCommand();
  const timeoutMs = options.timeoutMs ?? DEFAULT_BENCHMARK_TIMEOUT_MS;

  return {
    async run(request: HarnessRunRequest): Promise<string> {
      request.signal?.throwIfAborted();
      const agentDir = materializeHarnessAgentDir(request.tree, options.sourceAgentDir);
      const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-bench-ws-"));

      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = request.signal
        ? AbortSignal.any([timeoutSignal, request.signal])
        : timeoutSignal;

      // A throwaway session inside the throwaway agent dir: its `usage` entries are the real token cost.
      const sessionDir = path.join(agentDir, "sessions");
      const args: string[] = ["--session-dir", sessionDir];
      if (options.model?.piProvider) {
        args.push("--provider", options.model.piProvider);
      }
      if (options.model?.model) {
        args.push("--model", options.model.model);
      }
      args.push("-p");

      try {
        const { stdout } = await execPiAsync(piCommand, args, {
          cwd: workspaceDir,
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            PI_RETRO_HARNESS_DIR: agentDir,
            // Keep any model download an eval triggers inside the throwaway workspace, not ~/.cache.
            HF_HOME: path.join(workspaceDir, ".hf"),
          },
          signal,
          stdinText: request.prompt,
        });
        return stdout.trim();
      } finally {
        if (options.usage) {
          options.usage.tokens += sumSessionTokens(sessionDir);
        }
        // Windows can hold a transient lock on the just-exited child's cwd (EBUSY);
        // a failed cleanup must never mask the evaluation result that already ran.
        try {
          fs.rmSync(workspaceDir, { recursive: true, force: true });
          fs.rmSync(agentDir, { recursive: true, force: true });
        } catch {
          // Leftover temp dirs are harmless; OS temp cleanup handles them.
        }
      }
    },
  };
}

export async function runBenchmarkCompare(params: {
  evalCases: LoadedEvalCase[];
  totalCasesAvailable?: number;
  baselineTree: HarnessFile[];
  candidateTree: HarnessFile[];
  runner?: HarnessRunner;
  runnerModel?: ModelConfig;
  piCommand?: string;
  timeoutMs?: number;
  judgeModel: ModelConfig;
  llm: LlmClient;
  signal?: AbortSignal;
  /** Baseline responses for THIS baselineTree, keyed by baselineCacheKey; read and filled in place. */
  baselineCache?: Record<string, string>;
  /** Filled with first-run candidate responses: once the candidate is committed they are the next baseline. */
  candidateResponses?: Record<string, string>;
  usage?: { tokens: number };
}): Promise<BenchmarkCompareResult> {
  const totalCasesAvailable = params.totalCasesAvailable ?? params.evalCases.length;
  if (params.evalCases.length === 0) {
    return {
      casesRun: 0,
      totalCasesAvailable,
      baselinePassed: 0,
      candidatePassed: 0,
      regressions: 0,
      improvements: 0,
      passed: true,
      results: [],
      summary: "0 eval cases configured.",
    };
  }

  const runner =
    params.runner ??
    createPiCliRunner({
      piCommand: params.piCommand,
      timeoutMs: params.timeoutMs,
      model: params.runnerModel,
      usage: params.usage,
    });

  const results: BenchmarkCaseCompareResult[] = [];
  let baselinePassed = 0;
  let candidatePassed = 0;
  let regressions = 0;
  let improvements = 0;

  const runCase = async (evalCase: BenchEvalCase, fresh = false): Promise<BenchmarkCaseCompareResult> => {
    params.signal?.throwIfAborted();
    const userPrompt = buildEvalUserPrompt(evalCase);

    const cacheKey = baselineCacheKey(evalCase, params.runnerModel);
    const cached = fresh ? undefined : params.baselineCache?.[cacheKey];
    const baselineResponse =
      cached ??
      (await runner.run({
        tree: params.baselineTree,
        prompt: userPrompt,
        evalCase,
        signal: params.signal,
      }));
    if (params.baselineCache && cached === undefined) {
      params.baselineCache[cacheKey] = baselineResponse;
    }
    const candidateResponse = await runner.run({
      tree: params.candidateTree,
      prompt: userPrompt,
      evalCase,
      signal: params.signal,
    });
    if (params.candidateResponses && !fresh) {
      params.candidateResponses[cacheKey] = candidateResponse;
    }

    const baseDet = evaluateDeterministic(evalCase, baselineResponse);
    const candDet = evaluateDeterministic(evalCase, candidateResponse);

    const needsJudge =
      Boolean(evalCase.rubric) ||
      evalCase.kind === "friction" ||
      !baseDet.checked;

    let basePass = baseDet.passed;
    let candPass = candDet.passed;
    let winner: "baseline" | "candidate" | "tie" = "tie";
    let reason = "";

    if (needsJudge) {
      const swapped = shouldSwapOrder(evalCase.id);
      const respA = swapped ? candidateResponse : baselineResponse;
      const respB = swapped ? baselineResponse : candidateResponse;
      const judgePrompt = buildCompareJudgePrompt(evalCase, userPrompt, respA, respB);
      const judgeRaw = await params.llm.complete(params.judgeModel, judgePrompt, params.signal);
      const judged = parseCompareJudgeJson(judgeRaw, swapped);

      basePass = basePass && judged.baselinePass;
      candPass = candPass && judged.candidatePass;
      winner = judged.winner;
      reason = judged.reason;

      if (baseDet.checked && !candDet.passed) {
        reason = `${reason} (deterministic: ${candDet.failures.join(", ")})`;
      }
    } else {
      if (candPass && !basePass) {
        winner = "candidate";
        reason = "Candidate passes deterministic checks that baseline failed.";
      } else if (basePass && !candPass) {
        winner = "baseline";
        reason = `Candidate failed deterministic checks: ${candDet.failures.join(", ")}`;
      } else if (candPass) {
        winner = "tie";
        reason = "Both pass deterministic checks.";
      } else {
        winner = "tie";
        reason = `Both failed deterministic checks: ${candDet.failures.join(", ")}`;
      }
    }

    const regressed =
      (basePass && !candPass) ||
      (evalCase.kind === "friction" && winner === "baseline");
    const improved =
      (!basePass && candPass) ||
      (evalCase.kind === "friction" && winner === "candidate" && !regressed);

    return { id: evalCase.id, kind: evalCase.kind, baselinePass: basePass, candidatePass: candPass, winner, regressed, improved, reason };
  };

  for (const { evalCase } of params.evalCases) {
    let result = await runCase(evalCase);
    // One noisy run/judge call must not sink a batch: a regression counts only if a fresh re-run reproduces it.
    if (result.regressed) {
      // Fresh on both sides: a cached baseline sample must not decide a rejection.
      const rerun = await runCase(evalCase, true);
      result = rerun.regressed
        ? { ...result, reason: `${result.reason} (confirmed on re-run)` }
        : { ...rerun, reason: `${rerun.reason} (first-run regression not reproduced)` };
    }
    const { baselinePass: basePass, candidatePass: candPass, regressed, improved } = result;

    if (basePass) baselinePassed += 1;
    if (candPass) candidatePassed += 1;
    if (regressed) regressions += 1;
    if (improved) improvements += 1;

    results.push(result);
  }

  const delta = candidatePassed - baselinePassed;
  const signedDelta = delta >= 0 ? `+${delta}` : String(delta);
  const passed = regressions === 0;
  const summary =
    `${baselinePassed}/${results.length} -> ${candidatePassed}/${results.length} (${signedDelta}, ${regressions} regression(s), ${improvements} improvement(s))`;

  return {
    casesRun: results.length,
    totalCasesAvailable,
    baselinePassed,
    candidatePassed,
    regressions,
    improvements,
    passed,
    results,
    summary,
  };
}

export async function runBenchmarkSingle(params: {
  evalCases: LoadedEvalCase[];
  totalCasesAvailable?: number;
  tree: HarnessFile[];
  runner?: HarnessRunner;
  runnerModel?: ModelConfig;
  piCommand?: string;
  timeoutMs?: number;
  judgeModel: ModelConfig;
  llm: LlmClient;
  signal?: AbortSignal;
}): Promise<BenchmarkSingleResult> {
  const totalCasesAvailable = params.totalCasesAvailable ?? params.evalCases.length;
  if (params.evalCases.length === 0) {
    return {
      casesRun: 0,
      totalCasesAvailable,
      passedCount: 0,
      failedCount: 0,
      results: [],
      summary: "No eval cases found in harness/evals/.",
    };
  }

  const runner =
    params.runner ??
    createPiCliRunner({
      piCommand: params.piCommand,
      timeoutMs: params.timeoutMs,
      model: params.runnerModel,
    });

  const results: BenchmarkSingleCaseResult[] = [];
  let passedCount = 0;

  for (const { evalCase } of params.evalCases) {
    params.signal?.throwIfAborted();
    const userPrompt = buildEvalUserPrompt(evalCase);

    const response = await runner.run({
      tree: params.tree,
      prompt: userPrompt,
      evalCase,
      signal: params.signal,
    });

    const det = evaluateDeterministic(evalCase, response);
    const needsJudge =
      Boolean(evalCase.rubric) ||
      evalCase.kind === "friction" ||
      !det.checked;

    let passed = det.passed;
    let reason = det.passed
      ? "Passed deterministic checks."
      : `Failed deterministic checks: ${det.failures.join(", ")}`;

    if (needsJudge) {
      const judgePrompt = buildSingleJudgePrompt(evalCase, userPrompt, response);
      const judgeRaw = await params.llm.complete(params.judgeModel, judgePrompt, params.signal);
      const judged = parseSingleJudgeJson(judgeRaw);
      passed = passed && judged.pass;
      reason = det.passed
        ? judged.reason
        : `${judged.reason} (deterministic: ${det.failures.join(", ")})`;
    }

    if (passed) {
      passedCount += 1;
    }
    results.push({
      id: evalCase.id,
      kind: evalCase.kind,
      passed,
      reason,
    });
  }

  const failedCount = results.length - passedCount;
  const summary = `${passedCount}/${results.length} passed (${failedCount} failed)`;

  return {
    casesRun: results.length,
    totalCasesAvailable,
    passedCount,
    failedCount,
    results,
    summary,
  };
}

/** Read the harness tree as it existed at a given git commit SHA (excluding evals/). */
export function readHarnessTreeAtCommit(harnessRepo: string, sha: string): HarnessFile[] {
  ensureGitRepo(harnessRepo);
  const trimmed = assertValidSha(sha);

  const lsOutput = runGit(harnessRepo, ["ls-tree", "-r", "--name-only", trimmed]).trim();
  if (!lsOutput) {
    return [];
  }

  const files: HarnessFile[] = [];
  for (const relPath of lsOutput.split(/\r?\n/)) {
    const clean = relPath.trim();
    if (!clean || clean.endsWith("/.gitkeep") || clean === ".gitkeep" || isProtectedEvalPath(clean)) {
      continue;
    }
    try {
      const content = runGit(harnessRepo, ["show", `${trimmed}:${clean}`]);
      files.push({ path: clean, content });
    } catch {
      continue;
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return files;
}

const FRICTION_PRIORITY: Record<FrictionSnapshot["kind"], number> = {
  user_correction: 4,
  tool_error: 3,
  repeated_tool: 2,
  abort: 1,
  inefficiency: 2,
};

/**
 * Distill one scrubbed counterfactual friction eval from the sessions that
 * triggered an adopted proposal (zero LLM calls).
 */
export function buildFrictionEvalFromProposal(
  proposal: { id: string; path: string; title: string; evidence: string[] },
  digests: SessionDigest[],
  nowIso: string,
  existing: BenchEvalCase[] = [],
): BenchEvalCase | null {
  if (digests.length === 0) {
    return null;
  }

  const evidenceBlob = proposal.evidence.join(" ").toLowerCase();

  // Prefer sessions explicitly cited in the proposal evidence
  const matchingDigests = digests.filter(
    (d) => (d.frictionSnapshots?.length ?? 0) > 0 && evidenceBlob.includes(d.sessionId.toLowerCase()),
  );
  const pool = matchingDigests.length > 0
    ? matchingDigests
    : digests.filter((d) => (d.frictionSnapshots?.length ?? 0) > 0);

  if (pool.length === 0) {
    return null;
  }

  // One friction moment backs at most one eval, across runs and within a run.
  const usedContexts = new Set(existing.filter((e) => e.context).map((e) => JSON.stringify(e.context)));
  let bestSnapshot: FrictionSnapshot | null = null;
  let bestScore = -1;

  for (const digest of pool) {
    for (const snap of digest.frictionSnapshots ?? []) {
      if (snap.context.length === 0 || usedContexts.has(JSON.stringify(snap.context))) {
        continue;
      }
      // Exit 143 = SIGTERM from a timeout/kill: says nothing about agent behavior.
      if (snap.kind === "tool_error" && /\bcode 143\b/.test(snap.detail)) {
        continue;
      }
      let score = FRICTION_PRIORITY[snap.kind] ?? 1;
      const detailLower = snap.detail.toLowerCase();
      if (evidenceBlob.length > 0 && detailLower.length >= 6) {
        const words = detailLower.match(/[a-z0-9_-]{4,}/g) ?? [];
        for (const w of words.slice(0, 8)) {
          if (evidenceBlob.includes(w)) {
            score += 2;
          }
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestSnapshot = snap;
      }
    }
  }

  if (!bestSnapshot) {
    return null;
  }

  const sanitizedId = proposal.id
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "sample";

  return {
    id: `friction-${sanitizedId}`,
    kind: "friction",
    source: "auto-friction",
    createdAt: nowIso,
    targetPath: proposal.path,
    context: bestSnapshot.context,
    avoidedMistake: bestSnapshot.detail,
    rubric: `Follow the adopted improvement ("${proposal.title}") and avoid repeating the observed friction.`,
  };
}

/**
 * Write an auto-captured friction eval under harness/evals/ and enforce the
 * rolling FIFO cap (`maxFrictionSamples`, 0 = unlimited). Manual evals are never pruned.
 */
export function writeAndPruneFrictionEval(
  harnessRepo: string,
  evalCase: BenchEvalCase,
  maxFrictionSamples: number,
  trackWrite: (relativePath: string, write: () => void) => void = (_path, write) => write(),
): { writtenPath: string; prunedPaths: string[] } {
  const relPath = `evals/${evalCase.id}.json`;
  const target = resolveHarnessPath(harnessRepo, relPath);
  trackWrite(target.relativePath, () => {
    fs.mkdirSync(path.dirname(target.absolutePath), { recursive: true });
    fs.writeFileSync(target.absolutePath, JSON.stringify(evalCase, null, 2) + "\n", "utf8");
  });

  const prunedPaths: string[] = [];
  if (maxFrictionSamples > 0) {
    const autoEvals = loadEvalCases(harnessRepo).filter(
      (e) => e.evalCase.source === "auto-friction",
    );
    if (autoEvals.length > maxFrictionSamples) {
      // Oldest first so we prune the oldest auto-captured samples
      autoEvals.sort((a, b) => {
        const ta = a.evalCase.createdAt ? Date.parse(a.evalCase.createdAt) : 0;
        const tb = b.evalCase.createdAt ? Date.parse(b.evalCase.createdAt) : 0;
        const sa = Number.isFinite(ta) ? ta : 0;
        const sb = Number.isFinite(tb) ? tb : 0;
        if (sa !== sb) {
          return sa - sb;
        }
        return a.relativePath.localeCompare(b.relativePath);
      });

      const excess = autoEvals.length - maxFrictionSamples;
      for (const victim of autoEvals.slice(0, excess)) {
        if (victim.relativePath === target.relativePath) {
          continue;
        }
        try {
          trackWrite(victim.relativePath, () => fs.unlinkSync(victim.filePath));
          prunedPaths.push(victim.relativePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
    }
  }

  return { writtenPath: target.relativePath, prunedPaths };
}
