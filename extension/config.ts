import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, writeFileAtomic } from "./utils.ts";

export type LlmProvider = "openai-compatible" | "anthropic";

export interface ModelConfig {
  provider: LlmProvider;
  baseUrl: string;
  model: string;
  /** pi provider id (e.g. "qwen-token-plan"); lets pi resolve stored credentials at request time. */
  piProvider?: string;
  apiKeyEnv?: string;
  apiKey?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
}

export interface BenchmarkConfig {
  enabled: boolean;
  maxCasesPerRun: number;
  autoCaptureFriction: boolean;
  maxFrictionSamples: number;
  /** CLI command used to run headless pi evaluations (default: "pi"). */
  piCommand: string;
  /** Per-eval-case timeout in ms for headless pi execution (default: 120000). */
  timeoutMs: number;
  /** Optional dedicated model override passed to pi (--provider / --model). */
  model?: ModelConfig;
}

export interface EnforcementConfig {
  /** bd parent epic for enforcement-signal tickets; empty = summary-only (no filing). */
  bdParentEpic: string;
  /** cwd for bd create (the bd database to file into); empty = process cwd. */
  bdCwd: string;
}

export interface RetroConfig {
  harnessRepo: string;
  sessionsDir: string;
  stateFile: string;
  proposer: ModelConfig;
  judge: ModelConfig;
  maxProposalsPerRun: number;
  maxSessionsPerRun: number;
  maxExcerptChars: number;
  maxHistoryChars: number;
  maxAgentsMdTokens: number;
  maxHistoryCheckSessions: number;
  embeddingModelDir: string;
  dedupHigh: number;
  consolidateLow: number;
  benchmark: BenchmarkConfig;
  enforcement: EnforcementConfig;
}

/** One completed /retro: what it cost and the friction it saw in the sessions it scanned. */
export interface RetroRunRecord {
  at: string;
  sessions: number;
  frictionTurns: number;
  /** Real provider tokens of the scanned sessions. */
  sessionTokens: number;
  /** Proposer/judge (estimated) + benchmark (real) tokens spent by this retro. */
  retroTokens: number;
  adopted: number;
}

export interface RetroState {
  lastRunIso: string | null;
  processedSessions: Record<string, number>;
  runs?: RetroRunRecord[];
}

export const DEFAULT_CONFIG_PATH = "~/.pi/agent/pi-retro.json";
export const DEFAULT_HARNESS_REPO = "~/.pi/agent/pi-retro-harness";
export const DEFAULT_MAX_PROPOSALS = 0;
export const DEFAULT_MAX_SESSIONS_PER_RUN = 25;
export const DEFAULT_MAX_EXCERPT_CHARS = 500;
export const DEFAULT_MAX_HISTORY_CHARS = 60_000;
export const DEFAULT_MAX_AGENTS_MD_TOKENS = 400;
export const DEFAULT_MAX_HISTORY_CHECK_SESSIONS = 10;
export const DEFAULT_BENCHMARK_ENABLED = true;
export const DEFAULT_BENCHMARK_MAX_CASES = 10;
export const DEFAULT_BENCHMARK_AUTO_CAPTURE_FRICTION = true;
export const DEFAULT_BENCHMARK_MAX_FRICTION_SAMPLES = 20;
export const DEFAULT_BENCHMARK_PI_COMMAND = "pi";
export const DEFAULT_BENCHMARK_TIMEOUT_MS = 120_000;

/**
 * Detect whether pi-retro is running under oh-my-pi (`omp`) rather than upstream `pi`.
 * Pure & injectable for testing; leaves normal `pi` completely unaffected.
 */
export function isOhMyPi(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): boolean {
  const agentDir = env.PI_CODING_AGENT_DIR?.trim();
  if (agentDir && /(^|[\\/])\.omp([\\/]|$)/.test(agentDir)) {
    return true;
  }
  if (env.OMP_AGENT_DIR?.trim() || env.OMP_HOME?.trim()) {
    return true;
  }
  for (const arg of argv.slice(0, 2)) {
    if (!arg) {
      continue;
    }
    const base = path.basename(arg).toLowerCase().replace(/\.(exe|cmd|bat|mjs|cjs|js|ts)$/, "");
    if (base === "omp" || /@oh-my-pi[\\/]|[\\/]oh-my-pi([\\/]|$)/i.test(arg)) {
      return true;
    }
  }
  return false;
}

/** Active agent directory (`PI_CODING_AGENT_DIR` > `~/.omp/agent` on omp > `~/.pi/agent`). */
export function defaultAgentDir(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): string {
  const override = env.PI_CODING_AGENT_DIR?.trim();
  if (override) {
    return override;
  }
  return isOhMyPi(env, argv) ? "~/.omp/agent" : "~/.pi/agent";
}

/** Join a subpath under the active agent directory, preserving `~/` when portable. */
export function defaultAgentPath(
  subpath: string,
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): string {
  const base = defaultAgentDir(env, argv).replace(/[\\/]+$/, "");
  return base.startsWith("~/") || base === "~" ? `${base}/${subpath}` : path.join(base, subpath);
}

/** Default CLI binary for headless benchmarks (`"omp"` on oh-my-pi, `"pi"` otherwise). */
export function defaultPiCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
): string {
  return isOhMyPi(env, argv) ? "omp" : DEFAULT_BENCHMARK_PI_COMMAND;
}

export function expandHome(filePath: string): string {
  if (filePath === "~") {
    return os.homedir();
  }
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function validateModelConfig(raw: unknown, label: string): ModelConfig {
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${label} config: expected an object.`);
  }

  const provider = raw.provider;
  if (provider !== "openai-compatible" && provider !== "anthropic") {
    throw new Error(
      `Invalid ${label}.provider: expected "openai-compatible" or "anthropic", got ${JSON.stringify(provider)}.`,
    );
  }

  if (typeof raw.baseUrl !== "string" || raw.baseUrl.trim().length === 0) {
    throw new Error(`Invalid ${label}.baseUrl: expected a non-empty string.`);
  }

  if (typeof raw.model !== "string" || raw.model.trim().length === 0) {
    throw new Error(`Invalid ${label}.model: expected a non-empty string.`);
  }

  const config: ModelConfig = {
    provider,
    baseUrl: raw.baseUrl.trim(),
    model: raw.model.trim(),
  };

  if (raw.piProvider !== undefined) {
    if (typeof raw.piProvider !== "string" || raw.piProvider.trim().length === 0) {
      throw new Error(`Invalid ${label}.piProvider: expected a non-empty string when provided.`);
    }
    config.piProvider = raw.piProvider.trim();
  }

  if (raw.apiKeyEnv !== undefined) {
    if (typeof raw.apiKeyEnv !== "string" || raw.apiKeyEnv.trim().length === 0) {
      throw new Error(`Invalid ${label}.apiKeyEnv: expected a non-empty string when provided.`);
    }
    config.apiKeyEnv = raw.apiKeyEnv.trim();
  }

  if (raw.apiKey !== undefined) {
    if (typeof raw.apiKey !== "string") {
      throw new Error(`Invalid ${label}.apiKey: expected a string when provided.`);
    }
    config.apiKey = raw.apiKey;
  }

  if (raw.maxTokens !== undefined) {
    if (typeof raw.maxTokens !== "number" || !Number.isInteger(raw.maxTokens) || raw.maxTokens < 1) {
      throw new Error(`Invalid ${label}.maxTokens: expected a positive integer.`);
    }
    config.maxTokens = raw.maxTokens;
  }

  if (raw.temperature !== undefined) {
    if (typeof raw.temperature !== "number" || Number.isNaN(raw.temperature) || raw.temperature < 0 || raw.temperature > 2) {
      throw new Error(`Invalid ${label}.temperature: expected a number between 0 and 2.`);
    }
    config.temperature = raw.temperature;
  }

  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1000) {
      throw new Error(`Invalid ${label}.timeoutMs: expected an integer >= 1000.`);
    }
    config.timeoutMs = raw.timeoutMs;
  }

  return config;
}

function loadCalibrationThreshold(key: "dedupHigh" | "consolidateLow", fallback: number): number {
  const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../test/fixtures/retro-calibration.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(fixture, "utf8"));
  } catch {
    // npm tarballs ship no test/ (package.json#files): fall back to the pinned values.
    return fallback;
  }
  if (!isRecord(parsed) || typeof parsed[key] !== "number") {
    throw new Error(`Invalid retro calibration fixture: missing ${key} in ${fixture}.`);
  }
  return parsed[key] as number;
}

export function validateConfig(raw: unknown, configPath?: string): RetroConfig {
  if (!isRecord(raw)) {
    throw new Error("Invalid pi-retro config: expected a JSON object.");
  }

  // Default: harness repo lives next to the config file (e.g. ~/.pi/agent/pi-retro-harness).
  let harnessRepo = configPath
    ? path.join(path.dirname(path.resolve(expandHome(configPath))), "pi-retro-harness")
    : defaultAgentPath("pi-retro-harness");
  if (raw.harnessRepo !== undefined) {
    if (typeof raw.harnessRepo !== "string" || raw.harnessRepo.trim().length === 0) {
      throw new Error("Invalid config.harnessRepo: expected a non-empty path string.");
    }
    harnessRepo = raw.harnessRepo.trim();
  }
  if (typeof raw.sessionsDir !== "string" || raw.sessionsDir.trim().length === 0) {
    throw new Error("Invalid config.sessionsDir: expected a non-empty path string.");
  }
  if (typeof raw.stateFile !== "string" || raw.stateFile.trim().length === 0) {
    throw new Error("Invalid config.stateFile: expected a non-empty path string.");
  }

  // Proposer and judge may use the same model: each call is an independent,
  // stateless request (separate instance), so there is no shared context.
  const proposer = validateModelConfig(raw.proposer, "proposer");
  const judge = validateModelConfig(raw.judge, "judge");

  let maxProposalsPerRun = DEFAULT_MAX_PROPOSALS;
  if (raw.maxProposalsPerRun !== undefined) {
    if (
      typeof raw.maxProposalsPerRun !== "number" ||
      !Number.isInteger(raw.maxProposalsPerRun) ||
      raw.maxProposalsPerRun < 0
    ) {
      throw new Error("Invalid config.maxProposalsPerRun: expected a non-negative integer (0 = unlimited).");
    }
    maxProposalsPerRun = raw.maxProposalsPerRun;
  }

  let maxSessionsPerRun = DEFAULT_MAX_SESSIONS_PER_RUN;
  if (raw.maxSessionsPerRun !== undefined) {
    if (
      typeof raw.maxSessionsPerRun !== "number" ||
      !Number.isInteger(raw.maxSessionsPerRun) ||
      raw.maxSessionsPerRun < 0
    ) {
      throw new Error("Invalid config.maxSessionsPerRun: expected a non-negative integer (0 = unlimited).");
    }
    maxSessionsPerRun = raw.maxSessionsPerRun;
  }

  let maxExcerptChars = DEFAULT_MAX_EXCERPT_CHARS;
  if (raw.maxExcerptChars !== undefined) {
    if (
      typeof raw.maxExcerptChars !== "number" ||
      !Number.isInteger(raw.maxExcerptChars) ||
      raw.maxExcerptChars < 50
    ) {
      throw new Error("Invalid config.maxExcerptChars: expected an integer >= 50.");
    }
    maxExcerptChars = raw.maxExcerptChars;
  }

  let maxHistoryChars = DEFAULT_MAX_HISTORY_CHARS;
  if (raw.maxHistoryChars !== undefined) {
    if (
      typeof raw.maxHistoryChars !== "number" ||
      !Number.isInteger(raw.maxHistoryChars) ||
      raw.maxHistoryChars < 1000
    ) {
      throw new Error("Invalid config.maxHistoryChars: expected an integer >= 1000.");
    }
    maxHistoryChars = raw.maxHistoryChars;
  }

  let maxAgentsMdTokens = DEFAULT_MAX_AGENTS_MD_TOKENS;
  if (raw.maxAgentsMdTokens !== undefined) {
    if (
      typeof raw.maxAgentsMdTokens !== "number" ||
      !Number.isInteger(raw.maxAgentsMdTokens) ||
      raw.maxAgentsMdTokens < 50
    ) {
      throw new Error("Invalid config.maxAgentsMdTokens: expected an integer >= 50.");
    }
    maxAgentsMdTokens = raw.maxAgentsMdTokens;
  }

  let maxHistoryCheckSessions = DEFAULT_MAX_HISTORY_CHECK_SESSIONS;
  if (raw.maxHistoryCheckSessions !== undefined) {
    if (
      typeof raw.maxHistoryCheckSessions !== "number" ||
      !Number.isInteger(raw.maxHistoryCheckSessions) ||
      raw.maxHistoryCheckSessions < 0 ||
      raw.maxHistoryCheckSessions > 50
    ) {
      throw new Error(
        "Invalid config.maxHistoryCheckSessions: expected an integer between 0 and 50.",
      );
    }
    maxHistoryCheckSessions = raw.maxHistoryCheckSessions;
  }

  let benchmark: BenchmarkConfig = {
    enabled: DEFAULT_BENCHMARK_ENABLED,
    maxCasesPerRun: DEFAULT_BENCHMARK_MAX_CASES,
    autoCaptureFriction: DEFAULT_BENCHMARK_AUTO_CAPTURE_FRICTION,
    maxFrictionSamples: DEFAULT_BENCHMARK_MAX_FRICTION_SAMPLES,
    piCommand: defaultPiCommand(),
    timeoutMs: DEFAULT_BENCHMARK_TIMEOUT_MS,
  };
  if (raw.benchmark !== undefined) {
    if (!isRecord(raw.benchmark)) {
      throw new Error("Invalid config.benchmark: expected an object.");
    }
    if (raw.benchmark.enabled !== undefined) {
      if (typeof raw.benchmark.enabled !== "boolean") {
        throw new Error("Invalid config.benchmark.enabled: expected a boolean.");
      }
      benchmark.enabled = raw.benchmark.enabled;
    }
    if (raw.benchmark.maxCasesPerRun !== undefined) {
      if (
        typeof raw.benchmark.maxCasesPerRun !== "number" ||
        !Number.isInteger(raw.benchmark.maxCasesPerRun) ||
        raw.benchmark.maxCasesPerRun < 0
      ) {
        throw new Error(
          "Invalid config.benchmark.maxCasesPerRun: expected a non-negative integer (0 = unlimited).",
        );
      }
      benchmark.maxCasesPerRun = raw.benchmark.maxCasesPerRun;
    }
    if (raw.benchmark.autoCaptureFriction !== undefined) {
      if (typeof raw.benchmark.autoCaptureFriction !== "boolean") {
        throw new Error("Invalid config.benchmark.autoCaptureFriction: expected a boolean.");
      }
      benchmark.autoCaptureFriction = raw.benchmark.autoCaptureFriction;
    }
    if (raw.benchmark.maxFrictionSamples !== undefined) {
      if (
        typeof raw.benchmark.maxFrictionSamples !== "number" ||
        !Number.isInteger(raw.benchmark.maxFrictionSamples) ||
        raw.benchmark.maxFrictionSamples < 0
      ) {
        throw new Error(
          "Invalid config.benchmark.maxFrictionSamples: expected a non-negative integer (0 = unlimited).",
        );
      }
      benchmark.maxFrictionSamples = raw.benchmark.maxFrictionSamples;
    }
    if (raw.benchmark.piCommand !== undefined) {
      if (typeof raw.benchmark.piCommand !== "string" || raw.benchmark.piCommand.trim().length === 0) {
        throw new Error("Invalid config.benchmark.piCommand: expected a non-empty string.");
      }
      benchmark.piCommand = raw.benchmark.piCommand.trim();
    }
    if (raw.benchmark.timeoutMs !== undefined) {
      if (
        typeof raw.benchmark.timeoutMs !== "number" ||
        !Number.isInteger(raw.benchmark.timeoutMs) ||
        raw.benchmark.timeoutMs < 1000
      ) {
        throw new Error("Invalid config.benchmark.timeoutMs: expected an integer >= 1000.");
      }
      benchmark.timeoutMs = raw.benchmark.timeoutMs;
    }
    if (raw.benchmark.model !== undefined) {
      benchmark.model = validateModelConfig(raw.benchmark.model, "benchmark.model");
    }
  }

  // Enforcement signals: duplicate rejections mean an existing rule is being violated.
  // Default: summary-only handoff ("первично всё в summary"). bd filing is opt-in —
  // set enforcement.bdParentEpic to a real bd epic to file tickets. Empty = disabled.
  let enforcement: EnforcementConfig = {
    bdParentEpic: "",
    bdCwd: "",
  };
  if (raw.enforcement !== undefined) {
    if (!isRecord(raw.enforcement)) {
      throw new Error("Invalid config.enforcement: expected an object.");
    }
    if (raw.enforcement.bdParentEpic !== undefined) {
      if (typeof raw.enforcement.bdParentEpic !== "string") {
        throw new Error("Invalid config.enforcement.bdParentEpic: expected a string.");
      }
      enforcement.bdParentEpic = raw.enforcement.bdParentEpic.trim();
    }
    if (raw.enforcement.bdCwd !== undefined) {
      if (typeof raw.enforcement.bdCwd !== "string") {
        throw new Error("Invalid config.enforcement.bdCwd: expected a string.");
      }
      enforcement.bdCwd = raw.enforcement.bdCwd.trim();
    }
  }

  return {
    harnessRepo: path.resolve(expandHome(harnessRepo)),
    sessionsDir: path.resolve(expandHome(raw.sessionsDir.trim())),
    stateFile: path.resolve(expandHome(raw.stateFile.trim())),
    proposer,
    judge,
    maxProposalsPerRun,
    maxSessionsPerRun,
    maxExcerptChars,
    maxHistoryChars,
    maxAgentsMdTokens,
    maxHistoryCheckSessions,
    embeddingModelDir: typeof raw.embeddingModelDir === "string" ? path.resolve(expandHome(raw.embeddingModelDir)) : "",
    dedupHigh: loadCalibrationThreshold("dedupHigh", 0.61),
    consolidateLow: loadCalibrationThreshold("consolidateLow", 0.474),
    benchmark,
    enforcement: {
      bdParentEpic: enforcement.bdParentEpic,
      bdCwd: enforcement.bdCwd ? path.resolve(expandHome(enforcement.bdCwd)) : "",
    },
  };
}

export function resolveConfigPath(configPath?: string): string {
  const target = configPath ?? process.env.PI_RETRO_CONFIG ?? defaultAgentPath("pi-retro.json");
  return path.resolve(expandHome(target));
}

export function loadConfig(configPath?: string): RetroConfig {
  const resolved = resolveConfigPath(configPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(
      `pi-retro config not found at ${resolved}. Create it before running /retro.`,
    );
  }

  let parsed: unknown;
  try {
    const content = fs.readFileSync(resolved, "utf8");
    parsed = JSON.parse(content);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse pi-retro config at ${resolved}: ${message}`);
  }

  return validateConfig(parsed, resolved);
}

export function loadState(stateFile: string): RetroState {
  const resolved = path.resolve(expandHome(stateFile));
  if (!fs.existsSync(resolved)) {
    return { lastRunIso: null, processedSessions: {} };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8")) as unknown;
    if (!isRecord(parsed)) {
      return { lastRunIso: null, processedSessions: {} };
    }
    const lastRunIso = typeof parsed.lastRunIso === "string" ? parsed.lastRunIso : null;
    const processedSessions: Record<string, number> = {};
    if (isRecord(parsed.processedSessions)) {
      for (const [key, val] of Object.entries(parsed.processedSessions)) {
        if (typeof val === "number" && Number.isFinite(val)) {
          processedSessions[key] = val;
        }
      }
    }
    const runs = Array.isArray(parsed.runs)
      ? (parsed.runs.filter(
          (r) => isRecord(r) && typeof r.at === "string" && typeof r.sessions === "number",
        ) as unknown as RetroRunRecord[])
      : [];
    return { lastRunIso, processedSessions, runs };
  } catch {
    return { lastRunIso: null, processedSessions: {} };
  }
}

export function saveState(stateFile: string, state: RetroState): void {
  const resolved = path.resolve(expandHome(stateFile));
  writeFileAtomic(resolved, JSON.stringify(state, null, 2) + "\n");
}
