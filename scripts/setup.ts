import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  resolveConfigPath,
  validateConfig,
  type LlmProvider,
  type ModelConfig,
} from "../extension/config.ts";
import { ensureSymlink, setupHarnessRepo } from "../extension/setup.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

export { ensureSymlink, setupHarnessRepo };

async function ask(
  rl: readline.Interface,
  prompt: string,
  defaultValue?: string,
): Promise<string> {
  const suffix = defaultValue !== undefined && defaultValue !== "" ? ` [${defaultValue}]` : "";
  const answer = (await rl.question(`${prompt}${suffix}: `)).trim();
  return answer.length > 0 ? answer : (defaultValue ?? "");
}

async function askYesNo(
  rl: readline.Interface,
  prompt: string,
  defaultYes = true,
): Promise<boolean> {
  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  const answer = (await rl.question(`${prompt} ${hint}: `)).trim().toLowerCase();
  if (!answer) {
    return defaultYes;
  }
  return answer === "y" || answer === "yes";
}

async function askModelConfig(
  rl: readline.Interface,
  label: string,
  defaults: {
    provider: LlmProvider;
    baseUrl: string;
    model: string;
    apiKeyEnv?: string;
  },
): Promise<ModelConfig> {
  console.log(`\n--- ${label} ---`);
  let provider: LlmProvider = defaults.provider;
  while (true) {
    const raw = (
      await ask(rl, "Provider (openai-compatible | anthropic)", provider)
    ).toLowerCase();
    if (raw === "openai-compatible" || raw === "anthropic") {
      provider = raw;
      break;
    }
    console.log('Please enter "openai-compatible" or "anthropic".');
  }

  const defaultBaseUrl =
    provider === "anthropic"
      ? "https://api.anthropic.com"
      : defaults.provider === "openai-compatible"
        ? defaults.baseUrl
        : "http://localhost:1234/v1";
  const baseUrl = await ask(rl, "Base URL", defaultBaseUrl);

  let model = "";
  while (!model) {
    model = await ask(rl, "Model name", defaults.model);
    if (!model) {
      console.log("Model name cannot be empty.");
    }
  }

  const defaultEnv =
    defaults.apiKeyEnv ??
    (provider === "anthropic" ? "ANTHROPIC_API_KEY" : "");
  const apiKeyEnv = await ask(
    rl,
    "API key env var (leave blank if none/local)",
    defaultEnv,
  );

  const cfg: ModelConfig = { provider, baseUrl, model };
  if (apiKeyEnv) {
    cfg.apiKeyEnv = apiKeyEnv;
  }
  return cfg;
}

async function runInteractiveSetup(): Promise<void> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    console.log("pi-retro setup\n");

    const configPath = resolveConfigPath();
    const defaultHarness = path.join(repoRoot, "harness");

    // 1. Harness repo + optional external git remote
    const harnessInput = await ask(rl, "Harness git repo path", defaultHarness);
    const remoteUrl = await ask(
      rl,
      "External git remote URL for harness (optional, blank for local-only)",
      "",
    );

    const harnessResult = setupHarnessRepo(harnessInput, remoteUrl || undefined);
    console.log(
      harnessResult.initialized
        ? `Initialized harness repo at ${harnessResult.harnessRepo}`
        : `Using existing harness repo at ${harnessResult.harnessRepo}`,
    );
    if (harnessResult.remoteConfigured) {
      console.log(`Configured git remote 'origin' -> ${remoteUrl}`);
    }

    // 2. Proposer & Judge models
    const proposer = await askModelConfig(rl, "Proposer Model (Model A)", {
      provider: "openai-compatible",
      baseUrl: "http://localhost:1234/v1",
      model: "qwen2.5-coder-32b",
    });

    let judge: ModelConfig;
    while (true) {
      judge = await askModelConfig(rl, "Judge Model (Model B, must differ from Proposer)", {
        provider: proposer.provider,
        baseUrl: proposer.baseUrl,
        model: proposer.model === "llama-3.3-70b" ? "claude-sonnet-4-20250514" : "llama-3.3-70b",
        apiKeyEnv: proposer.apiKeyEnv,
      });

      const proposerKey = `${proposer.provider}:${proposer.model.toLowerCase()}`;
      const judgeKey = `${judge.provider}:${judge.model.toLowerCase()}`;
      if (proposerKey !== judgeKey) {
        break;
      }
      console.log("\nJudge must use a different provider or model than Proposer. Please choose another.");
    }

    // 3. Write config
    const rawConfig = {
      harnessRepo: harnessResult.harnessRepo,
      sessionsDir: "~/.pi/agent/sessions",
      stateFile: "~/.pi/agent/pi-retro-state.json",
      proposer,
      judge,
      maxProposalsPerRun: 3,
      maxExcerptChars: 500,
    };

    // Validate before writing
    validateConfig(rawConfig);

    let writeConfig = true;
    if (fs.existsSync(configPath)) {
      writeConfig = await askYesNo(
        rl,
        `\nConfig already exists at ${configPath}. Overwrite?`,
        false,
      );
    }

    if (writeConfig) {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify(rawConfig, null, 2) + "\n", "utf8");
      console.log(`Wrote config to ${configPath}`);
    } else {
      console.log(`Kept existing config at ${configPath}`);
    }

    // 4. Optional pi symlinks
    const shouldLink = await askYesNo(
      rl,
      "\nCreate symlinks in ~/.pi/agent/ (extension + AGENTS.md)?",
      true,
    );

    if (shouldLink) {
      const piAgentDir = path.join(os.homedir(), ".pi", "agent");
      const extLink = path.join(piAgentDir, "extensions", "pi-retro");
      const agentsLink = path.join(piAgentDir, "AGENTS.md");

      const extStatus = ensureSymlink(extLink, path.join(repoRoot, "extension"));
      const agentsStatus = ensureSymlink(
        agentsLink,
        path.join(harnessResult.harnessRepo, "AGENTS.md"),
      );

      console.log(`Extension symlink (${extLink}): ${extStatus}`);
      if (agentsStatus === "skipped-existing") {
        console.log(
          `AGENTS.md (${agentsLink}): skipped (file already exists — back it up and link manually if desired)`,
        );
      } else {
        console.log(`AGENTS.md symlink (${agentsLink}): ${agentsStatus}`);
      }
    }

    console.log("\nSetup complete! Inside pi, run:");
    console.log("  /retro status");
    console.log("  /retro dry-run");
    if (harnessResult.remoteConfigured) {
      console.log(
        `\nTo push your harness repo later:\n  git -C ${harnessResult.harnessRepo} push -u origin main`,
      );
    }
  } finally {
    rl.close();
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runInteractiveSetup().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
