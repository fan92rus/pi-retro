import fs from "node:fs";
import path from "node:path";
import {
  loadEvalCases,
  readHarnessTreeAtCommit,
  runBenchmarkCompare,
  runBenchmarkSingle,
  type HarnessRunner,
} from "./bench.ts";
import {
  defaultAgentPath,
  isOhMyPi,
  loadConfig,
  loadState,
  resolveConfigPath,
  saveState,
  validateConfig,
  type LlmProvider,
  type ModelConfig,
} from "./config.ts";
import { getRecentCommits, revertCommit } from "./git.ts";
import { readHarnessTree } from "./harness.ts";
import { createFetchLlmClient, type LlmClient } from "./llm.ts";
import { createPiNativeLlmClient } from "./pi-native-llm.ts";
import {
  createPiAuthResolver,
  type PiCommandContext,
  type PiCustomComponentLike,
  type PiCustomEntryLike,
  type PiEntryComponentLike,
  type PiEntryRenderOptions,
  type PiExtensionAPI,
  type PiKeybindingsLike,
  type PiModelRegistry,
  type PiResolvedRequestAuth,
  type PiResourcesDiscoverResult,
  type PiThemeLike,
  type PiToolDefinition,
  type PiTuiLike,
  type PiUI,
  type PiWidgetFactory,
} from "./pi-types.ts";
import {
  applyStagedProposal,
  clearCheckpoint,
  loadCheckpoint,
  runRetro,
  type RetroProgress,
  type RetroRunResult,
  type RetroStreamEvent,
} from "./retro.ts";
import { formatPayback } from "./roi.ts";
import { countSessions, formatSessionDigests } from "./sessions.ts";
import { collectSelfSessions } from "./self-sessions.ts";
import { formatToolInventory, toInventoryRows } from "./tool-inventory.ts";
import {
  defaultAgentsSymlinkPath,
  ensureSymlink,
  formatRegistryModelOption,
  modelConfigFromRegistry,
  setupHarnessRepo,
  type PiRegistryModel,
} from "./setup.ts";
import {
  DISCUSSION_ENTRY_TYPE,
  discussionEventToEntry,
  formatRetroStatus,
  inputWithDefault,
  renderRetroDiscussion,
  renderRetroEntry,
  RETRO_ENTRY_TYPE,
  wrapPlain,
  type RetroDiscussionEntryData,
  type RetroRunEntryData,
} from "./ui.ts";

export {
  createPiAuthResolver,
  type PiCommandContext,
  type PiCustomComponentLike,
  type PiCustomEntryLike,
  type PiEntryComponentLike,
  type PiEntryRenderOptions,
  type PiExtensionAPI,
  type PiKeybindingsLike,
  type PiModelRegistry,
  type PiResolvedRequestAuth,
  type PiResourcesDiscoverResult,
  type PiThemeLike,
  type PiToolDefinition,
  type PiTuiLike,
  type PiUI,
  type PiWidgetFactory,
} from "./pi-types.ts";
export {
  DISCUSSION_ENTRY_TYPE,
  formatRetroStatus,
  inputWithDefault,
  renderRetroDiscussion,
  renderRetroEntry,
  RETRO_ENTRY_TYPE,
  type RetroDiscussionEntryData,
  type RetroRunEntryData,
} from "./ui.ts";

const CUSTOM_MODEL_OPTION = "Custom / enter manually…";

const USAGE = [
  "Usage:",
  "  /retro              Run improvement loop (blocks input; Esc stops & saves, /retro resumes)",
  "  /retro setup        Interactive setup (pick models from list, harness repo, optional git remote)",
  "  /retro dry-run      Run Collect -> Propose -> Judge without committing",
  "  /retro bench [sha]  Run harness/evals/ benchmark (or A/B compare HEAD against commit <sha>)",
  "  /retro status       Show harness repo, models, limits, evals, last run, and recent commits",
  "  /retro revert <sha> Revert a harness commit and reload pi",
  "  /retro discard      Drop the saved checkpoint of an interrupted run",
  "  /retro reset        Clear the session cursor so the next run re-scans all sessions",
].join("\n");

async function loadRegistryModels(ctx: PiCommandContext): Promise<PiRegistryModel[]> {
  const registry = ctx.modelRegistry;
  if (!registry) {
    return [];
  }
  try {
    if (registry.refresh) {
      await registry.refresh();
    }
    const available = registry.getAvailable ? registry.getAvailable() : [];
    if (available.length > 0) {
      return available;
    }
    return registry.getAll ? registry.getAll() : [];
  } catch {
    return [];
  }
}

async function promptCustomModelInPi(
  ui: Required<Pick<PiUI, "input" | "select" | "notify">>,
  label: string,
  defaults: {
    provider: LlmProvider;
    baseUrl: string;
    model: string;
    apiKeyEnv?: string;
  },
): Promise<ModelConfig | null> {
  const providerChoice = await ui.select(
    `${label} — select provider`,
    ["openai-compatible", "anthropic"],
  );
  if (providerChoice !== "openai-compatible" && providerChoice !== "anthropic") {
    return null;
  }

  const defaultBaseUrl =
    providerChoice === "anthropic"
      ? "https://api.anthropic.com"
      : defaults.provider === "openai-compatible"
        ? defaults.baseUrl
        : "http://localhost:1234/v1";

  const baseUrl = await inputWithDefault(ui, `${label} — base URL`, defaultBaseUrl);
  if (baseUrl === undefined) {
    return null;
  }

  const model = await inputWithDefault(ui, `${label} — model name`, defaults.model);
  if (model === undefined) {
    return null;
  }

  const defaultEnv =
    defaults.apiKeyEnv ?? (providerChoice === "anthropic" ? "ANTHROPIC_API_KEY" : "");
  const apiKeyEnv = (
    await ui.input(
      `${label} — API key env var${defaultEnv ? ` [${defaultEnv}]` : ""} (leave blank if local/none)`,
      defaultEnv,
      { initialValue: defaultEnv },
    )
  )?.trim();

  const cfg: ModelConfig = {
    provider: providerChoice,
    baseUrl,
    model,
  };
  if (apiKeyEnv) {
    cfg.apiKeyEnv = apiKeyEnv;
  }
  return cfg;
}

async function pickModelInPi(
  ui: Required<Pick<PiUI, "input" | "select" | "notify">>,
  label: string,
  registryModels: PiRegistryModel[],
  defaults: {
    provider: LlmProvider;
    baseUrl: string;
    model: string;
    apiKeyEnv?: string;
  },
): Promise<ModelConfig | null> {
  if (registryModels.length > 0) {
    const optionToModel = new Map<string, PiRegistryModel>();
    const options: string[] = [];
    for (const m of registryModels) {
      const option = formatRegistryModelOption(m);
      if (!optionToModel.has(option)) {
        optionToModel.set(option, m);
        options.push(option);
      }
    }
    options.push(CUSTOM_MODEL_OPTION);

    const chosen = await ui.select(`${label} — pick a model`, options);
    if (!chosen) {
      return null;
    }
    if (chosen !== CUSTOM_MODEL_OPTION) {
      const picked = optionToModel.get(chosen);
      if (picked) {
        return modelConfigFromRegistry(picked);
      }
    }
  }

  return promptCustomModelInPi(ui, label, defaults);
}

export async function handleRetroSetup(
  ctx: PiCommandContext,
  configPath?: string,
  agentsLinkPath?: string,
): Promise<void> {
  if (!ctx.ui.input || !ctx.ui.select || !ctx.ui.confirm) {
    ctx.ui.notify(
      "Interactive UI prompts are unavailable in this pi session. Run `npm run setup` or ask pi to use the `pi_retro_configure` tool.",
      "warning",
    );
    return;
  }

  const ui = {
    notify: ctx.ui.notify.bind(ctx.ui),
    input: ctx.ui.input.bind(ctx.ui),
    select: ctx.ui.select.bind(ctx.ui),
    confirm: ctx.ui.confirm.bind(ctx.ui),
  };

  const resolvedConfigPath = resolveConfigPath(configPath);
  if (fs.existsSync(resolvedConfigPath)) {
    const overwrite = await ui.confirm(
      "pi-retro setup",
      `Config already exists at ${resolvedConfigPath}. Overwrite it?`,
    );
    if (!overwrite) {
      ui.notify("Setup cancelled (existing config kept).", "info");
      return;
    }
  }

  // 1. Harness repo + optional external git remote
  const harnessInput = await inputWithDefault(
    ui,
    "Harness git repo path",
    defaultAgentPath("pi-retro-harness"),
  );
  if (harnessInput === undefined) {
    ui.notify("Setup cancelled.", "warning");
    return;
  }

  const remoteUrl = (
    await ui.input(
      "External git remote URL for harness (optional, leave blank for local-only)",
      "",
    )
  )?.trim();

  // 2. Load models from pi's model registry (just like /model)
  const registryModels = await loadRegistryModels(ctx);

  const proposer = await pickModelInPi(ui, "Proposer (Model A)", registryModels, {
    provider: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    model: "qwen2.5-coder-32b",
  });
  if (!proposer) {
    ui.notify("Setup cancelled.", "warning");
    return;
  }

  // 3. Judge model (independent instance; may be the same model as Proposer)
  const judge = await pickModelInPi(ui, "Judge (Model B)", registryModels, {
    provider: proposer.provider,
    baseUrl: proposer.baseUrl,
    model: proposer.model,
    apiKeyEnv: proposer.apiKeyEnv,
  });
  if (!judge) {
    ui.notify("Setup cancelled.", "warning");
    return;
  }

  // 4. Initialize harness repo & write config
  const harnessResult = setupHarnessRepo(harnessInput, remoteUrl || undefined);
  const rawConfig: Record<string, unknown> = {
    harnessRepo: harnessResult.harnessRepo,
    sessionsDir: defaultAgentPath("sessions"),
    stateFile: defaultAgentPath("pi-retro-state.json"),
    proposer,
    judge,
    maxProposalsPerRun: 0,
    maxExcerptChars: 500,
  };
  if (isOhMyPi()) {
    rawConfig.benchmark = { piCommand: "omp" };
  }
  validateConfig(rawConfig);

  fs.mkdirSync(path.dirname(resolvedConfigPath), { recursive: true });
  fs.writeFileSync(resolvedConfigPath, JSON.stringify(rawConfig, null, 2) + "\n", "utf8");

  // 5. Optional AGENTS.md symlink
  let agentsNote = "";
  const agentsPromptTarget = agentsLinkPath ?? defaultAgentPath("AGENTS.md");
  const linkAgents = await ui.confirm(
    "Link AGENTS.md",
    `Symlink ${agentsPromptTarget} -> ${path.join(harnessResult.harnessRepo, "AGENTS.md")}?`,
  );
  if (linkAgents) {
    const linkTarget = agentsLinkPath ?? defaultAgentsSymlinkPath();
    const status = ensureSymlink(linkTarget, path.join(harnessResult.harnessRepo, "AGENTS.md"));
    agentsNote =
      status === "skipped-existing"
        ? "\nAGENTS.md: skipped (file already exists — back it up and link manually if desired)"
        : `\nAGENTS.md symlink: ${status}`;
  }

  const remoteNote = harnessResult.remoteConfigured
    ? `\nGit remote 'origin' configured (${remoteUrl}). Push anytime with: git -C ${harnessResult.harnessRepo} push -u origin main`
    : "";

  ui.notify(
    [
      `pi-retro setup complete!`,
      `Harness repo: ${harnessResult.harnessRepo}${harnessResult.initialized ? " (initialized)" : " (existing)"}`,
      `Config: ${resolvedConfigPath}`,
      `Proposer: ${proposer.provider}/${proposer.model} (${proposer.baseUrl})`,
      `Judge: ${judge.provider}/${judge.model} (${judge.baseUrl})${agentsNote}${remoteNote}`,
      `Reloading pi… Run /retro status or /retro dry-run next.`,
    ].join("\n"),
    "info",
  );
  await ctx.reload();
}

export async function handleConfigureTool(
  params: Record<string, unknown>,
  configPath?: string,
  agentsLinkPath?: string,
): Promise<string> {
  const resolvedConfigPath = resolveConfigPath(configPath);
  const harnessPath =
    typeof params.harnessRepo === "string" && params.harnessRepo.trim().length > 0
      ? params.harnessRepo.trim()
      : defaultAgentPath("pi-retro-harness");
  const remoteUrl =
    typeof params.remoteUrl === "string" && params.remoteUrl.trim().length > 0
      ? params.remoteUrl.trim()
      : undefined;

  const harnessResult = setupHarnessRepo(harnessPath, remoteUrl);

  const rawConfig: Record<string, unknown> = {
    harnessRepo: harnessResult.harnessRepo,
    sessionsDir:
      typeof params.sessionsDir === "string" && params.sessionsDir.trim().length > 0
        ? params.sessionsDir.trim()
        : defaultAgentPath("sessions"),
    stateFile:
      typeof params.stateFile === "string" && params.stateFile.trim().length > 0
        ? params.stateFile.trim()
        : defaultAgentPath("pi-retro-state.json"),
    proposer: params.proposer,
    judge: params.judge,
    maxProposalsPerRun:
      typeof params.maxProposalsPerRun === "number" ? params.maxProposalsPerRun : 0,
    maxExcerptChars:
      typeof params.maxExcerptChars === "number" ? params.maxExcerptChars : 500,
    maxAgentsMdTokens:
      typeof params.maxAgentsMdTokens === "number" ? params.maxAgentsMdTokens : 400,
    maxHistoryCheckSessions:
      typeof params.maxHistoryCheckSessions === "number" ? params.maxHistoryCheckSessions : 10,
  };
  if (isOhMyPi()) {
    rawConfig.benchmark = { piCommand: "omp" };
  }

  const validated = validateConfig(rawConfig);
  fs.mkdirSync(path.dirname(resolvedConfigPath), { recursive: true });
  fs.writeFileSync(resolvedConfigPath, JSON.stringify(rawConfig, null, 2) + "\n", "utf8");

  let agentsNote = "";
  if (params.linkAgentsMd === true) {
    const linkTarget = agentsLinkPath ?? defaultAgentsSymlinkPath();
    const status = ensureSymlink(linkTarget, path.join(harnessResult.harnessRepo, "AGENTS.md"));
    agentsNote = `\nAGENTS.md symlink: ${status}`;
  }

  return [
    `Configured pi-retro at ${resolvedConfigPath}`,
    `Harness repo: ${validated.harnessRepo}${harnessResult.initialized ? " (initialized)" : " (existing)"}`,
    `Proposer: ${validated.proposer.provider}/${validated.proposer.model}`,
    `Judge: ${validated.judge.provider}/${validated.judge.model}${agentsNote}`,
  ].join("\n");
}

export async function handleRetroCommand(
  rawArgs: string,
  ctx: PiCommandContext,
  configPath?: string,
  agentsLinkPath?: string,
  appendEntry?: (customType: string, data: unknown) => void,
  llmOverride?: LlmClient,
  benchRunnerOverride?: HarnessRunner,
): Promise<void> {
  const tokens = rawArgs.trim().split(/\s+/).filter(Boolean);
  const subcommand = tokens[0] ?? "";

  if (subcommand === "setup") {
    try {
      await handleRetroSetup(ctx, configPath, agentsLinkPath);
    } catch (err) {
      ctx.ui.notify(
        `pi-retro setup failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
    return;
  }

  let config;
  try {
    config = loadConfig(configPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.ui.notify(`${msg}\nRun /retro setup inside pi to configure pi-retro.`, "error");
    return;
  }

  if (subcommand === "apply") {
    const id = tokens[1] ?? "";
    if (!id) {
      ctx.ui.notify("Usage: /retro apply <staged-proposal-id>", "error");
      return;
    }
    try {
      const result = applyStagedProposal(id);
      ctx.ui.notify(`Applied staged proposal ${id} to ${result.path}. Reloading pi…`, "info");
      await ctx.reload();
      return;
    } catch (err) {
      ctx.ui.notify(
        `pi-retro apply failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return;
    }
  }

  if (subcommand === "status") {
    try {
      const state = loadState(config.stateFile);
      const checkpoint = loadCheckpoint(config.stateFile);
      const commits = getRecentCommits(config.harnessRepo, 5);
      const commitLines =
        commits.length > 0
          ? commits.map((c) => `  ${c.sha} ${c.date.slice(0, 10)} ${c.subject}`)
          : ["  (no commits)"];

      const evals = loadEvalCases(config.harnessRepo);
      const manualEvals = evals.filter((e) => e.evalCase.source === "manual").length;
      const autoFrictionEvals = evals.length - manualEvals;
      const sessionsCap = config.maxSessionsPerRun > 0 ? String(config.maxSessionsPerRun) : "unlimited";
      const benchCasesCap = config.benchmark.maxCasesPerRun > 0 ? String(config.benchmark.maxCasesPerRun) : "unlimited";
      const frictionCap = config.benchmark.maxFrictionSamples > 0 ? String(config.benchmark.maxFrictionSamples) : "unlimited";

      const message = [
        `Harness repo: ${config.harnessRepo}`,
        `Proposer: ${config.proposer.provider}/${config.proposer.model}`,
        `Judge: ${config.judge.provider}/${config.judge.model}`,
        `Limits: max ${sessionsCap} sessions/run | AGENTS.md budget: ${config.maxAgentsMdTokens} est. tokens | history check: last ${config.maxHistoryCheckSessions} sessions`,
        `Benchmark: ${config.benchmark.enabled ? "enabled" : "disabled"} (${evals.length} eval(s): ${manualEvals} policy, ${autoFrictionEvals}/${frictionCap} auto-friction | cap: ${benchCasesCap}/run | runner: ${config.benchmark.piCommand})`,
        `Last run: ${state.lastRunIso ?? "never"}`,
        formatPayback(state.runs ?? []),
        `Interrupted run: ${checkpoint ? `${checkpoint.pending.length}/${checkpoint.totalProposals} proposal(s) pending — /retro resumes, /retro discard drops` : "none"}`,
        "Recent harness commits:",
        ...commitLines,
      ].join("\n");
      ctx.ui.notify(message, "info");
    } catch (err) {
      ctx.ui.notify(
        `pi-retro status failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
    return;
  }

  if (subcommand === "bench") {
    const compareSha = tokens[1];
    try {
      const evalCases = loadEvalCases(config.harnessRepo);
      if (evalCases.length === 0) {
        ctx.ui.notify(
          `No eval cases found in ${path.join(config.harnessRepo, "evals")}.\nAdd policy JSON files there or adopt proposals via /retro to auto-capture friction samples.`,
          "info",
        );
        return;
      }

      const authResolver = createPiAuthResolver(ctx.modelRegistry);
      const fetchLlm = createFetchLlmClient(fetch, authResolver);
      const llm =
        llmOverride ??
        createPiNativeLlmClient(ctx.modelRegistry, {
          sessionId: ctx.sessionManager?.getSessionId?.(),
          fallback: fetchLlm,
        }) ??
        fetchLlm;
      const currentTree = readHarnessTree(config.harnessRepo);

      if (compareSha) {
        ctx.ui.setStatus?.("pi-retro", `bench: comparing ${compareSha} -> HEAD (${evalCases.length} evals)…`);
        const baselineTree = readHarnessTreeAtCommit(config.harnessRepo, compareSha);
        const result = await runBenchmarkCompare({
          evalCases,
          baselineTree,
          candidateTree: currentTree,
          runner: benchRunnerOverride,
          runnerModel: config.benchmark.model,
          piCommand: config.benchmark.piCommand,
          timeoutMs: config.benchmark.timeoutMs,
          judgeModel: config.judge,
          llm,
        });
        const lines = [
          `pi-retro bench (${compareSha} -> HEAD): ${result.summary}`,
          ...result.results.map((r) => {
            const tag = r.regressed ? "REGRESS" : r.candidatePass ? "PASS" : "FAIL";
            return `  [${tag}] ${r.id} (${r.kind}, winner: ${r.winner}): ${r.reason}`;
          }),
        ];
        ctx.ui.notify(lines.join("\n"), result.passed ? "info" : "warning");
      } else {
        ctx.ui.setStatus?.("pi-retro", `bench: running ${evalCases.length} eval(s)…`);
        const result = await runBenchmarkSingle({
          evalCases,
          tree: currentTree,
          runner: benchRunnerOverride,
          runnerModel: config.benchmark.model,
          piCommand: config.benchmark.piCommand,
          timeoutMs: config.benchmark.timeoutMs,
          judgeModel: config.judge,
          llm,
        });
        const lines = [
          `pi-retro bench (HEAD): ${result.summary}`,
          ...result.results.map(
            (r) => `  [${r.passed ? "PASS" : "FAIL"}] ${r.id} (${r.kind}): ${r.reason}`,
          ),
        ];
        ctx.ui.notify(lines.join("\n"), result.failedCount === 0 ? "info" : "warning");
      }
    } catch (err) {
      ctx.ui.notify(
        `pi-retro bench failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    } finally {
      ctx.ui.setStatus?.("pi-retro", undefined);
    }
    return;
  }

  if (subcommand === "revert") {
    const sha = tokens[1];
    if (!sha) {
      ctx.ui.notify("Usage: /retro revert <sha>", "warning");
      return;
    }
    try {
      const result = revertCommit(config.harnessRepo, sha);
      ctx.ui.notify(
        `Reverted harness commit ${result.revertedSha} (revert commit ${result.revertSha}). Reloading pi…`,
        "info",
      );
      await ctx.reload();
      return;
    } catch (err) {
      ctx.ui.notify(
        `pi-retro revert failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return;
    }
  }

  if (subcommand === "discard") {
    clearCheckpoint(config.stateFile);
    ctx.ui.notify("Discarded the saved retro checkpoint. Next /retro starts fresh.", "info");
    return;
  }

  if (subcommand === "reset") {
    const previous = loadState(config.stateFile);
    const hadCheckpoint = loadCheckpoint(config.stateFile) !== null;
    const tracked = Object.keys(previous.processedSessions).length;
    const sessionCount = countSessions(config.sessionsDir);
    saveState(config.stateFile, { lastRunIso: null, processedSessions: {}, runs: previous.runs });
    clearCheckpoint(config.stateFile);
    ctx.ui.notify(
      [
        "pi-retro reset: session cursor cleared.",
        `Next /retro re-scans all ${sessionCount} session(s) in ${config.sessionsDir} (was tracking ${tracked}).`,
        hadCheckpoint ? "Interrupted-run checkpoint dropped." : "",
        "Harness history (adopted commits + DECISIONS.md) is preserved — anti-oscillation stays intact.",
      ]
        .filter(Boolean)
        .join("\n"),
      "info",
    );
    return;
  }

  if (subcommand === "" || subcommand === "dry-run" || subcommand === "--self") {
    const selfMode = subcommand === "--self";
    const dryRun = subcommand === "dry-run";
    if (selfMode) {
      try {
        const result = collectSelfSessions({ runLogPath: path.join(path.dirname(config.stateFile), "run.jsonl"), maxExcerptChars: config.maxExcerptChars, maxSessionsPerRun: config.maxSessionsPerRun });
        ctx.ui.notify(formatSessionDigests(result.digests), "info");
      } catch {
        ctx.ui.notify("Unable to read valid retro run logs.", "error");
      }
      return;
    }
    const checkpoint = dryRun ? null : loadCheckpoint(config.stateFile);
    if (checkpoint) {
      ctx.ui.notify(
        `Resuming interrupted retro: ${checkpoint.pending.length}/${checkpoint.totalProposals} proposal(s) pending.`,
        "info",
      );
    }

    const controller = new AbortController();
    let progress: RetroProgress | undefined;
    let phaseStart = Date.now();
    let requestCustomRender: (() => void) | undefined;
    let requestWidgetRender: (() => void) | undefined;
    let closeCustom: ((value?: unknown) => void) | undefined;
    let result: RetroRunResult | undefined;
    let runError: unknown;
    let activeTheme: PiThemeLike = { fg: (_c, text) => text, bold: (text) => text };
    const useStreamWidget = Boolean(ctx.ui.setWidget);

    const requestAllRenders = () => {
      requestWidgetRender?.();
      requestCustomRender?.();
    };

    const adoptTheme = (theme: unknown) => {
      if (
        theme &&
        typeof theme === "object" &&
        typeof (theme as PiThemeLike).fg === "function" &&
        typeof (theme as PiThemeLike).bold === "function"
      ) {
        activeTheme = theme as PiThemeLike;
      }
    };

    // Live token stream state for the currently executing LLM call.
    let streamState: "idle" | "thinking" | "text" = "idle";
    let streamModel = "";
    let streamThinking = "";
    let streamText = "";
    let lastStreamRender = 0;
    let streamRenderTimer: ReturnType<typeof setTimeout> | undefined;

    const scheduleStreamRender = () => {
      if (!requestCustomRender && !requestWidgetRender) {
        return;
      }
      const now = Date.now();
      if (now - lastStreamRender >= 50) {
        lastStreamRender = now;
        requestAllRenders();
      } else if (!streamRenderTimer) {
        streamRenderTimer = setTimeout(() => {
          streamRenderTimer = undefined;
          lastStreamRender = Date.now();
          requestAllRenders();
        }, 50);
      }
    };

    const clampLine = (l: string, width: number) =>
      l.length > width ? `${l.slice(0, Math.max(0, width - 1))}…` : l;

    const isActiveLlmPhase = () =>
      progress?.phase === "issues" ||
      progress?.phase === "draft" ||
      progress?.phase === "review" ||
      progress?.phase === "judge";

    /**
     * Render the live thinking + model output stream inline in the normal read area
     * (right under the latest handover message), matching pi's usual streaming view.
     */
    const renderStreamLines = (width: number): string[] => {
      const max = Math.max(1, width - 2);
      const out: string[] = [];
      if (streamThinking.length === 0 && streamText.length === 0) {
        if (isActiveLlmPhase()) {
          out.push(activeTheme.fg("dim", `  (${streamModel || "model"} waiting for tokens…)`));
        }
        return out;
      }
      if (streamThinking.length > 0) {
        out.push(activeTheme.fg("dim", "Thinking:"));
        for (const line of streamThinking.split("\n")) {
          for (const wrapped of wrapPlain(line, max)) {
            out.push(activeTheme.fg("dim", `  ${wrapped}`));
          }
        }
      }
      if (streamText.length > 0) {
        out.push(activeTheme.fg("accent", "Model output:"));
        for (const line of streamText.split("\n")) {
          for (const wrapped of wrapPlain(line, max)) {
            out.push(`  ${wrapped}`);
          }
        }
      }
      return out;
    };

    /**
     * Minimal 1-line cancel/status bar replacing the editor while /retro runs.
     * No pinned multi-line status panel and no scroll hijacking — pi keeps full
     * native scrolling control over the transcript and live thinking flow.
     */
    const renderCancelBar = (width: number): string[] => {
      const rendered: string[] = [];
      if (!useStreamWidget) {
        rendered.push(...renderStreamLines(width));
      }
      const status = progress
        ? formatRetroStatus(progress, Date.now() - phaseStart)
        : `retro${dryRun ? " (dry-run)" : ""}${checkpoint ? " (resumed)" : ""} · starting…`;
      const activeSuffix =
        isActiveLlmPhase() && streamModel
          ? ` · ${streamModel} (${streamState === "text" ? "writing" : "thinking"})`
          : "";
      rendered.push(
        activeTheme.fg("dim", clampLine(`${status}${activeSuffix} — Esc: stop & save`, width)),
      );
      return rendered;
    };

    const updateFooterStatus = () => {
      if (progress) {
        ctx.ui.setStatus?.("pi-retro", formatRetroStatus(progress, Date.now() - phaseStart));
      }
    };

    const retroAuthResolver = createPiAuthResolver(ctx.modelRegistry);
    const retroFetchLlm = createFetchLlmClient(fetch, retroAuthResolver);
    // Live session tools → "AVAILABLE TOOLS" section for all four retro phases.
    // Structural call: real pi contexts provide getAllTools, tests/stubs may not.
    const toolInventoryText =
      typeof ctx.getAllTools === "function"
        ? formatToolInventory(toInventoryRows(ctx.getAllTools()))
        : undefined;
    const runPromise = runRetro(config, {
      dryRun,
      toolInventory: toolInventoryText,
      llm:
        llmOverride ??
        createPiNativeLlmClient(ctx.modelRegistry, {
          sessionId: ctx.sessionManager?.getSessionId?.(),
          fallback: retroFetchLlm,
        }) ??
        undefined,
      benchmarkRunner: benchRunnerOverride,
      authResolver: retroAuthResolver,
      signal: controller.signal,
      enforcementBd:
        config.enforcement.bdParentEpic
          ? {
              parentEpic: config.enforcement.bdParentEpic,
              cwd: config.enforcement.bdCwd || undefined,
            }
          : undefined,
      onStream: (event: RetroStreamEvent) => {
        if (event.kind === "reset") {
          streamState = "idle";
          streamModel = event.model;
          streamThinking = "";
          streamText = "";
        } else if (event.kind === "thinking") {
          streamState = "thinking";
          streamThinking += event.delta;
        } else if (event.kind === "text") {
          streamState = "text";
          streamText += event.delta;
        }
        scheduleStreamRender();
      },
      onDiscussion: (event) => {
        appendEntry?.(DISCUSSION_ENTRY_TYPE, discussionEventToEntry(event));
      },
      onProgress: (p) => {
        progress = p;
        phaseStart = Date.now();
        updateFooterStatus();
        requestAllRenders();
      },
    }).then(
      (r) => {
        result = r;
      },
      (e) => {
        runError = e;
      },
    ).finally(() => {
      closeCustom?.();
    });

    // Normal read area: stream live thinking & model output inline with the transcript.
    if (ctx.ui.setWidget) {
      ctx.ui.setWidget(
        "pi-retro-stream",
        (tui, theme) => {
          requestWidgetRender = () => tui.requestRender();
          adoptTheme(theme);
          return {
            render: renderStreamLines,
            invalidate() {},
          };
        },
        { placement: "aboveEditor" },
      );
    }

    // Minimal 1-line cancel bar (blocks new input & handles Esc without hijacking scroll).
    let customPromise: Promise<unknown> | undefined;
    if (ctx.ui.custom) {
      customPromise = ctx.ui.custom((tui, theme, keybindings, done) => {
        closeCustom = done;
        requestCustomRender = () => tui.requestRender();
        adoptTheme(theme);
        return {
          render: renderCancelBar,
          handleInput: (data: string) => {
            if (keybindings.matches(data, "tui.select.cancel")) {
              controller.abort();
            }
          },
          invalidate() {},
        };
      });
    } else {
      ctx.ui.setStatus?.("pi-retro", dryRun ? "retro: starting dry-run…" : "retro: starting…");
    }

    const timer = setInterval(() => {
      updateFooterStatus();
      requestAllRenders();
    }, 1000);

    try {
      if (customPromise !== undefined) {
        await customPromise;
      } else {
        await runPromise;
      }
    } finally {
      clearInterval(timer);
      if (streamRenderTimer) {
        clearTimeout(streamRenderTimer);
      }
      ctx.ui.setWidget?.("pi-retro-stream", undefined);
      ctx.ui.setStatus?.("pi-retro", undefined);
    }

    const recordEntry = (status: RetroRunEntryData["status"], text: string) => {
      const data: RetroRunEntryData = {
        version: 1,
        timestamp: new Date().toISOString(),
        dryRun,
        status,
        text,
      };
      appendEntry?.(RETRO_ENTRY_TYPE, data);
    };

    if (runError) {
      if (controller.signal.aborted) {
        const msg = dryRun
          ? "pi-retro dry-run stopped."
          : "pi-retro stopped — progress saved. Run /retro to resume, or /retro discard to drop it.";
        recordEntry("stopped", msg);
        ctx.ui.notify(msg, "info");
      } else {
        const msg = `pi-retro failed: ${runError instanceof Error ? runError.message : String(runError)}`;
        recordEntry("failed", msg);
        ctx.ui.notify(msg, "error");
      }
      return;
    }
    if (result) {
      recordEntry("completed", result.summary);
      ctx.ui.notify(result.summary, "info");
      if (!dryRun && result.adopted.length > 0) {
        await ctx.reload();
      }
    }
    return;
  }

  ctx.ui.notify(USAGE, "warning");
}

export default function piRetroExtension(pi: PiExtensionAPI): void {
  if (pi.registerEntryRenderer) {
    pi.registerEntryRenderer(RETRO_ENTRY_TYPE, (entry, _options, theme) =>
      renderRetroEntry(entry, theme),
    );
    pi.registerEntryRenderer(DISCUSSION_ENTRY_TYPE, (entry, options, theme) =>
      renderRetroDiscussion(entry, options, theme),
    );
  }
  const appendEntry = pi.appendEntry?.bind(pi);
  pi.on("resources_discover", () => {
    try {
      const config = loadConfig();
      return {
        skillPaths: [path.join(config.harnessRepo, "skills")],
        promptPaths: [path.join(config.harnessRepo, "prompts")],
      };
    } catch {
      return {};
    }
  });

  pi.registerCommand("retro", {
    description: "Offline harness improvement loop (/retro [setup|dry-run|bench|status|revert <sha>])",
    handler: async (args, ctx) => {
      await handleRetroCommand(args, ctx, undefined, undefined, appendEntry);
    },
  });

  if (pi.registerTool) {
    pi.registerTool({
      name: "pi_retro_configure",
      label: "Configure pi-retro",
      description:
        "Initialize the pi-retro harness git repo (with optional external remote) and write/validate ~/.pi/agent/pi-retro.json with proposer and judge models.",
      parameters: {
        type: "object",
        required: ["proposer", "judge"],
        properties: {
          harnessRepo: {
            type: "string",
            description: "Path to the dedicated harness git repo (default: ~/.pi/agent/pi-retro-harness)",
          },
          remoteUrl: {
            type: "string",
            description: "Optional external git remote URL for the harness repo",
          },
          linkAgentsMd: {
            type: "boolean",
            description: "If true, symlink ~/.pi/agent/AGENTS.md to <harnessRepo>/AGENTS.md",
          },
          proposer: {
            type: "object",
            required: ["provider", "baseUrl", "model"],
            properties: {
              provider: { type: "string", enum: ["openai-compatible", "anthropic"] },
              baseUrl: { type: "string" },
              model: { type: "string" },
              piProvider: { type: "string", description: "pi provider id from the /model list; lets pi resolve stored credentials" },
              apiKeyEnv: { type: "string" },
            },
          },
          judge: {
            type: "object",
            description: "Judge model config; may be the same model as proposer (each call is a separate instance)",
            required: ["provider", "baseUrl", "model"],
            properties: {
              provider: { type: "string", enum: ["openai-compatible", "anthropic"] },
              baseUrl: { type: "string" },
              model: { type: "string" },
              piProvider: { type: "string", description: "pi provider id from the /model list; lets pi resolve stored credentials" },
              apiKeyEnv: { type: "string" },
            },
          },
          maxProposalsPerRun: {
            type: "integer",
            description: "Cap on proposals per run; 0 (default) = unlimited, gated by the Judge's evidence/token-ROI check",
          },
          maxExcerptChars: { type: "integer" },
          maxAgentsMdTokens: {
            type: "integer",
            description: "Token budget cap for always-on AGENTS.md (default: 400 est. tokens)",
          },
          maxHistoryCheckSessions: {
            type: "integer",
            description: "Max recent sessions scanned per proposal to estimate past savings (default: 10, 0 to disable)",
          },
        },
      },
      execute: async (_toolCallId, params) => {
        const text = await handleConfigureTool(params);
        return { content: [{ type: "text", text }] };
      },
    });
  }
}
