import fs from "node:fs";
import path from "node:path";
import {
  loadConfig,
  loadState,
  resolveConfigPath,
  validateConfig,
  type LlmProvider,
  type ModelConfig,
} from "./config.ts";
import { getRecentCommits, revertCommit } from "./git.ts";
import { runRetro } from "./retro.ts";
import {
  DEFAULT_HARNESS_REPO,
  defaultAgentsSymlinkPath,
  ensureSymlink,
  formatRegistryModelOption,
  modelConfigFromRegistry,
  setupHarnessRepo,
  type PiRegistryModel,
} from "./setup.ts";

export interface PiResourcesDiscoverResult {
  skillPaths?: string[];
  promptPaths?: string[];
}

export interface PiUI {
  notify(message: string, level?: "info" | "warning" | "error"): void;
  input?(prompt: string, placeholder?: string, opts?: { initialValue?: string }): Promise<string | undefined>;
  select?(prompt: string, options: string[]): Promise<string | undefined>;
  confirm?(title: string, message: string): Promise<boolean>;
}

export interface PiModelRegistry {
  getAvailable?(): PiRegistryModel[];
  getAll?(): PiRegistryModel[];
  refresh?(): Promise<void> | void;
}

export interface PiCommandContext {
  ui: PiUI;
  modelRegistry?: PiModelRegistry;
  reload(): Promise<void>;
}

export interface PiToolDefinition {
  name: string;
  label?: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: PiCommandContext,
  ) => Promise<{ content: Array<{ type: "text"; text: string }> }>;
}

export interface PiExtensionAPI {
  on(
    event: "resources_discover",
    handler: () => PiResourcesDiscoverResult | Promise<PiResourcesDiscoverResult>,
  ): void;
  registerCommand(
    name: string,
    definition: {
      description: string;
      handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
    },
  ): void;
  registerTool?(definition: PiToolDefinition): void;
}

const CUSTOM_MODEL_OPTION = "Custom / enter manually…";

/**
 * pi's ui.input shows no default value (its 2nd arg is an ignored placeholder),
 * and Enter on an empty field submits "". Show the default in the title, prefill
 * the field, and treat an empty submit as accepting the default. Only an explicit
 * cancel (undefined, e.g. Esc) aborts.
 */
export async function inputWithDefault(
  ui: { input(prompt: string, placeholder?: string, opts?: { initialValue?: string }): Promise<string | undefined> },
  prompt: string,
  defaultValue: string,
): Promise<string | undefined> {
  const raw = await ui.input(
    defaultValue ? `${prompt} [${defaultValue}]` : prompt,
    defaultValue,
    { initialValue: defaultValue },
  );
  if (raw === undefined) {
    return undefined;
  }
  return raw.trim() || defaultValue;
}

const USAGE = [
  "Usage:",
  "  /retro              Run improvement loop on new sessions",
  "  /retro setup        Interactive setup (pick models from list, harness repo, optional git remote)",
  "  /retro dry-run      Run Collect -> Propose -> Judge without committing",
  "  /retro status       Show harness repo, models, last run, and recent commits",
  "  /retro revert <sha> Revert a harness commit and reload pi",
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
  const harnessInput = await inputWithDefault(ui, "Harness git repo path", DEFAULT_HARNESS_REPO);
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
  const rawConfig = {
    harnessRepo: harnessResult.harnessRepo,
    sessionsDir: "~/.pi/agent/sessions",
    stateFile: "~/.pi/agent/pi-retro-state.json",
    proposer,
    judge,
    maxProposalsPerRun: 3,
    maxExcerptChars: 500,
  };
  validateConfig(rawConfig);

  fs.mkdirSync(path.dirname(resolvedConfigPath), { recursive: true });
  fs.writeFileSync(resolvedConfigPath, JSON.stringify(rawConfig, null, 2) + "\n", "utf8");

  // 5. Optional AGENTS.md symlink
  let agentsNote = "";
  const linkAgents = await ui.confirm(
    "Link AGENTS.md",
    `Symlink ~/.pi/agent/AGENTS.md -> ${path.join(harnessResult.harnessRepo, "AGENTS.md")}?`,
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
      : DEFAULT_HARNESS_REPO;
  const remoteUrl =
    typeof params.remoteUrl === "string" && params.remoteUrl.trim().length > 0
      ? params.remoteUrl.trim()
      : undefined;

  const harnessResult = setupHarnessRepo(harnessPath, remoteUrl);

  const rawConfig = {
    harnessRepo: harnessResult.harnessRepo,
    sessionsDir:
      typeof params.sessionsDir === "string" && params.sessionsDir.trim().length > 0
        ? params.sessionsDir.trim()
        : "~/.pi/agent/sessions",
    stateFile:
      typeof params.stateFile === "string" && params.stateFile.trim().length > 0
        ? params.stateFile.trim()
        : "~/.pi/agent/pi-retro-state.json",
    proposer: params.proposer,
    judge: params.judge,
    maxProposalsPerRun:
      typeof params.maxProposalsPerRun === "number" ? params.maxProposalsPerRun : 3,
    maxExcerptChars:
      typeof params.maxExcerptChars === "number" ? params.maxExcerptChars : 500,
    maxAgentsMdTokens:
      typeof params.maxAgentsMdTokens === "number" ? params.maxAgentsMdTokens : 400,
    maxHistoryCheckSessions:
      typeof params.maxHistoryCheckSessions === "number" ? params.maxHistoryCheckSessions : 10,
  };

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

  if (subcommand === "status") {
    try {
      const state = loadState(config.stateFile);
      const commits = getRecentCommits(config.harnessRepo, 5);
      const commitLines =
        commits.length > 0
          ? commits.map((c) => `  ${c.sha} ${c.date.slice(0, 10)} ${c.subject}`)
          : ["  (no commits)"];

      const message = [
        `Harness repo: ${config.harnessRepo}`,
        `Proposer: ${config.proposer.provider}/${config.proposer.model}`,
        `Judge: ${config.judge.provider}/${config.judge.model}`,
        `AGENTS.md token budget: ${config.maxAgentsMdTokens} est. tokens (history check: last ${config.maxHistoryCheckSessions} sessions)`,
        `Last run: ${state.lastRunIso ?? "never"}`,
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

  if (subcommand === "" || subcommand === "dry-run") {
    const dryRun = subcommand === "dry-run";
    try {
      const result = await runRetro(config, { dryRun });
      ctx.ui.notify(result.summary, "info");
      if (!dryRun && result.adopted.length > 0) {
        await ctx.reload();
        return;
      }
    } catch (err) {
      ctx.ui.notify(
        `pi-retro failed: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
    return;
  }

  ctx.ui.notify(USAGE, "warning");
}

export default function piRetroExtension(pi: PiExtensionAPI): void {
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
    description: "Offline harness improvement loop (/retro [setup|dry-run|status|revert <sha>])",
    handler: async (args, ctx) => {
      await handleRetroCommand(args, ctx);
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
              apiKeyEnv: { type: "string" },
            },
          },
          maxProposalsPerRun: { type: "integer" },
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
