import fs from "node:fs";
import path from "node:path";
import {
  loadEvalCases,
  readHarnessTreeAtCommit,
  runBenchmarkCompare,
  runBenchmarkSingle,
} from "./bench.ts";
import {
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
import { createFetchLlmClient, resolveApiKey, type LlmClient, type PiAuthResolver } from "./llm.ts";
import { runRetro, loadCheckpoint, clearCheckpoint, type RetroDiscussionEvent, type RetroProgress, type RetroRunResult, type RetroStreamEvent } from "./retro.ts";
import { countSessions } from "./sessions.ts";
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

export interface PiTuiLike {
  requestRender(): void;
}

export interface PiKeybindingsLike {
  matches(data: string, id: string): boolean;
}

export interface PiCustomComponentLike {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
}

export type PiWidgetFactory = (
  tui: PiTuiLike,
  theme: unknown,
) => PiEntryComponentLike;

export interface PiUI {
  notify(message: string, level?: "info" | "warning" | "error"): void;
  setStatus?(key: string, text: string | undefined): void;
  /** Render a persistent widget above or below the editor; pass undefined to clear. */
  setWidget?(
    key: string,
    content: string[] | PiWidgetFactory | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
  /** Replaces the editor (blocking new input) until done() is called; undefined in non-TUI modes. */
  custom?(factory: (tui: PiTuiLike, theme: unknown, keybindings: PiKeybindingsLike, done: (value?: unknown) => void) => PiCustomComponentLike): Promise<unknown> | undefined;
  input?(prompt: string, placeholder?: string, opts?: { initialValue?: string }): Promise<string | undefined>;
  select?(prompt: string, options: string[]): Promise<string | undefined>;
  confirm?(title: string, message: string): Promise<boolean>;
}

export interface PiResolvedRequestAuth {
  ok: boolean;
  apiKey?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
  error?: string;
}

export interface PiModelRegistry {
  getAvailable?(): PiRegistryModel[];
  getAll?(): PiRegistryModel[];
  refresh?(): Promise<void> | void;
  find?(provider: string, modelId: string): unknown;
  getApiKeyAndHeaders?(model: unknown): Promise<PiResolvedRequestAuth>;
  getApiKeyForProvider?(provider: string): Promise<string | undefined>;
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
  /** Persist a custom entry in the session transcript (never sent to the LLM). */
  appendEntry?(customType: string, data?: unknown): void;
  /** Render persisted custom entries inside the TUI chat transcript. */
  registerEntryRenderer?(
    customType: string,
    renderer: (
      entry: PiCustomEntryLike,
      options: PiEntryRenderOptions,
      theme: PiThemeLike,
    ) => PiEntryComponentLike | undefined,
  ): void;
}

export interface PiThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export interface PiEntryRenderOptions {
  expanded: boolean;
  keyHint?(keybinding: string, description: string): string;
}

export interface PiCustomEntryLike {
  type: "custom";
  customType: string;
  data?: unknown;
}

/** Structural pi-tui Component: render lines + invalidate, no pi imports needed. */
export interface PiEntryComponentLike {
  render(width: number): string[];
  invalidate(): void;
}

export const RETRO_ENTRY_TYPE = "pi-retro-run";

/** Durable transcript record of one /retro run (success, stop, or failure). */
export interface RetroRunEntryData {
  version: 1;
  timestamp: string;
  dryRun: boolean;
  status: "completed" | "stopped" | "failed";
  text: string;
}

/**
 * Word-wrap a plain (no ANSI) line to width, preserving its leading indent.
 * Used for transcript body lines so expanded reasoning stays fully readable.
 */
function wrapPlain(text: string, width: number): string[] {
  const indent = (text.match(/^\s*/) ?? [""])[0];
  const content = text.slice(indent.length);
  const avail = Math.max(1, width - indent.length);
  const out: string[] = [];
  let line = "";
  const flush = () => {
    if (line.length) {
      out.push(indent + line);
      line = "";
    }
  };
  for (const word of content.split(" ")) {
    if (!word) {
      continue;
    }
    if (line && line.length + 1 + word.length > avail) {
      flush();
    }
    line = line ? `${line} ${word}` : word;
    while (line.length > avail) {
      out.push(indent + line.slice(0, avail));
      line = line.slice(avail);
    }
  }
  flush();
  return out.length ? out : [indent];
}

/**
 * Render a persisted retro run entry in the chat transcript so the outcome
 * survives after the blocking progress screen closes (and across reloads).
 */
export function renderRetroEntry(
  entry: PiCustomEntryLike,
  theme: PiThemeLike,
): PiEntryComponentLike | undefined {
  const data = entry.data as RetroRunEntryData | undefined;
  if (!data || typeof data.text !== "string") {
    return undefined;
  }
  const icon =
    data.status === "completed"
      ? theme.fg("success", "✓")
      : data.status === "stopped"
        ? theme.fg("warning", "■")
        : theme.fg("error", "✗");
  const when = (data.timestamp ?? "").replace("T", " ").slice(0, 19);
  const header = `${icon} ${theme.bold(`pi-retro${data.dryRun ? " (dry-run)" : ""}`)}${when ? ` ${theme.fg("dim", when)}` : ""}`;
  const body = data.text.split("\n");
  return {
    render(width: number): string[] {
      const max = Math.max(1, width - 1);
      // Header carries theme escape codes and is short; wrap plain body lines.
      const out = [` ${header}`];
      for (const l of body) {
        for (const w of wrapPlain(l, max)) {
          out.push(` ${w}`);
        }
      }
      return out;
    },
    invalidate() {},
  };
}

export const DISCUSSION_ENTRY_TYPE = "pi-retro-discussion";

/** Readable record of the issue→proposal→judge discussion, like a normal pi call. */
export interface RetroDiscussionEntryData {
  version: 1;
  timestamp: string;
  kind: "start" | "issues" | "draft-start" | "draft" | "judge-start" | "verdict" | "skipped";
  // start
  dryRun?: boolean;
  resumed?: boolean;
  proposerModel?: string;
  judgeModel?: string;
  sessionsScanned?: number;
  maxProposals?: number;
  // per-item progress & handover
  index?: number;
  total?: number;
  model?: string;
  issueDescription?: string;
  // issues
  issues?: Array<{ id: string; title: string; description: string; evidence: string[] }>;
  raw?: string;
  thinking?: string;
  durationMs?: number;
  retries?: number;
  // draft / verdict / skipped
  proposal?: {
    action: string;
    path: string;
    title: string;
    rationale?: string;
    evidence?: string[];
    historyCheck?: string;
    content?: string | null;
  };
  issueTitle?: string;
  verdict?: "adopt" | "reject";
  reason?: string;
  oscillationRisk?: string;
  tokenRoiBrief?: string;
}

function formatDuration(ms?: number): string {
  if (ms === undefined) {
    return "";
  }
  return ms < 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

function formatItemCounter(index?: number, total?: number): string {
  if (index !== undefined && total !== undefined && total > 0) {
    return ` ${index}/${total}`;
  }
  return "";
}

/**
 * Render the discussion inline in the normal transcript flow: clear handover
 * titles before and after each step (issues list, draft topic, draft, judge
 * topic, judged), every model's thinking tokens, and per-call timing are
 * visible by default; expanding adds evidence, history, token-ROI and raw JSON.
 */
export function renderRetroDiscussion(
  entry: PiCustomEntryLike,
  options: PiEntryRenderOptions,
  theme: PiThemeLike,
): PiEntryComponentLike | undefined {
  const data = entry.data as RetroDiscussionEntryData | undefined;
  if (!data) {
    return undefined;
  }
  const expanded = options.expanded;
  interface BodyLine {
    text: string;
    dim?: boolean;
  }
  let header = "";
  const body: BodyLine[] = [];
  let hasMore = false;
  const pushRaw = (label: string, raw: string) => {
    body.push({ text: `  ${label}:` });
    for (const rl of raw.split("\n")) {
      body.push({ text: `    ${rl}` });
    }
  };
  const pushThinking = (thinking?: string) => {
    const trimmed = thinking?.trim();
    if (!trimmed) {
      return;
    }
    body.push({ text: "  thinking:", dim: true });
    for (const tl of trimmed.split("\n")) {
      body.push({ text: `    ${tl}`, dim: true });
    }
  };

  const counter = formatItemCounter(data.index, data.total);

  if (data.kind === "start") {
    const flags = `${data.dryRun ? " (dry-run)" : ""}${data.resumed ? " (resumed)" : ""}`;
    const cap = data.maxProposals ? `up to ${data.maxProposals} proposal(s)` : "no proposal cap (ROI-gated)";
    header = theme.fg(
      "accent",
      `▶ pi-retro started${flags} — ${data.sessionsScanned ?? 0} session(s) · ${cap}`,
    );
    body.push({ text: `  proposer: ${data.proposerModel ?? "?"} · judge: ${data.judgeModel ?? "?"}` });
    if (!data.resumed) {
      body.push({ text: `  spotting issues across ${data.sessionsScanned ?? 0} session(s)…`, dim: true });
    }
  } else if (data.kind === "issues" && data.issues) {
    const n = data.issues.length;
    const meta: string[] = [];
    if (data.durationMs !== undefined) {
      meta.push(`took ${formatDuration(data.durationMs)}`);
    }
    if (data.retries) {
      meta.push(`${data.retries} JSON retry`);
    }
    const metaStr = meta.length ? ` (${meta.join(", ")})` : "";
    header = theme.fg(
      "accent",
      n > 0
        ? `── Issues found (${n})${metaStr} — drafting & judging next ──`
        : `── No generalizable issues found${metaStr} ──`,
    );
    pushThinking(data.thinking);
    for (const i of data.issues) {
      body.push({ text: `  [${i.id}] ${i.title}` });
      body.push({ text: `    problem: ${i.description}` });
      if (expanded) {
        for (const e of i.evidence) {
          body.push({ text: `    evidence: ${e}` });
        }
      }
    }
    if (expanded && data.raw) {
      pushRaw("raw issue output", data.raw);
    }
    hasMore = Boolean(data.raw) || data.issues.some((i) => i.evidence.length > 0);
  } else if (data.kind === "draft-start" && data.issueTitle) {
    const modelTag = data.model ? ` (${data.model})` : "";
    header = theme.fg("accent", `── Draft topic${counter}: ${data.issueTitle}${modelTag} ──`);
    if (data.issueDescription) {
      body.push({ text: `    problem: ${data.issueDescription}`, dim: true });
    }
  } else if (data.kind === "draft" && data.proposal) {
    const took = data.durationMs !== undefined ? ` (took ${formatDuration(data.durationMs)})` : "";
    const retry = data.retries ? `, ${data.retries} JSON retry` : "";
    header = theme.fg(
      "accent",
      `── Draft${counter}${took}${retry}: [${data.proposal.action}] ${data.proposal.title} (${data.proposal.path}) ──`,
    );
    pushThinking(data.thinking);
    if (data.issueTitle) {
      body.push({ text: `    addresses issue: ${data.issueTitle}` });
    }
    if (data.proposal.rationale) {
      body.push({ text: `    why: ${data.proposal.rationale}` });
    }
    if (expanded) {
      for (const e of data.proposal.evidence ?? []) {
        body.push({ text: `    evidence: ${e}` });
      }
      if (data.proposal.historyCheck) {
        body.push({ text: `    history: ${data.proposal.historyCheck}` });
      }
      if (data.proposal.content) {
        pushRaw("proposed file content", data.proposal.content);
      }
      if (data.raw) {
        pushRaw("raw draft output", data.raw);
      }
    }
    hasMore = Boolean(data.raw || data.proposal.content || (data.proposal.evidence ?? []).length || data.proposal.historyCheck);
  } else if (data.kind === "judge-start" && data.proposal) {
    const modelTag = data.model ? ` (${data.model})` : "";
    header = theme.fg(
      "accent",
      `── Judge topic${counter}: [${data.proposal.action}] ${data.proposal.title} (${data.proposal.path})${modelTag} ──`,
    );
    if (data.proposal.rationale) {
      body.push({ text: `    why: ${data.proposal.rationale}`, dim: true });
    }
  } else if (data.kind === "verdict" && data.proposal) {
    const adopt = data.verdict === "adopt";
    const icon = adopt ? theme.fg("success", "✓") : theme.fg("error", "✗");
    const took = data.durationMs !== undefined ? ` (took ${formatDuration(data.durationMs)})` : "";
    header = `${icon} ${theme.fg("accent", `Judged${counter} — ${adopt ? "adopted" : "rejected"}${took}: ${data.proposal.title} (${data.proposal.path})`)}`;
    pushThinking(data.thinking);
    if (data.reason) {
      body.push({ text: `    reason: ${data.reason}` });
    }
    if (data.oscillationRisk) {
      body.push({ text: `    oscillation risk: ${data.oscillationRisk}` });
    }
    if (expanded && data.tokenRoiBrief) {
      pushRaw("token cost / past-savings brief", data.tokenRoiBrief);
    }
    if (expanded && data.raw) {
      pushRaw("raw judge output", data.raw);
    }
    hasMore = Boolean(data.raw || data.tokenRoiBrief);
  } else if (data.kind === "skipped" && data.proposal) {
    header = `${theme.fg("warning", "!")} ${theme.fg("accent", `Skipped${counter}: ${data.proposal.title} (${data.proposal.path})`)}`;
    if (data.reason) {
      body.push({ text: `    reason: ${data.reason}` });
    }
  } else {
    return undefined;
  }

  if (!expanded && hasMore && options.keyHint) {
    header += ` ${theme.fg("dim", `(${options.keyHint("app.tools.expand", "to expand")})`)}`;
  }

  return {
    render(width: number): string[] {
      const max = Math.max(1, width - 1);
      const out = [` ${header}`];
      for (const item of body) {
        for (const w of wrapPlain(item.text, max)) {
          out.push(item.dim ? theme.fg("dim", ` ${w}`) : ` ${w}`);
        }
      }
      return out;
    },
    invalidate() {},
  };
}

function discussionEventToEntry(event: RetroDiscussionEvent): RetroDiscussionEntryData {
  const timestamp = new Date().toISOString();
  const lean = (p: { action: string; path: string; title: string }) => ({
    action: p.action,
    path: p.path,
    title: p.title,
  });
  switch (event.type) {
    case "start":
      return {
        version: 1,
        timestamp,
        kind: "start",
        dryRun: event.dryRun,
        resumed: event.resumed,
        proposerModel: event.proposerModel,
        judgeModel: event.judgeModel,
        sessionsScanned: event.sessionsScanned,
        maxProposals: event.maxProposals,
      };
    case "issues":
      return {
        version: 1,
        timestamp,
        kind: "issues",
        issues: event.issues.map((i) => ({
          id: i.id,
          title: i.title,
          description: i.description,
          evidence: i.evidence,
        })),
        raw: event.raw,
        thinking: event.thinking,
        durationMs: event.durationMs,
        retries: event.retries,
      };
    case "draft-start":
      return {
        version: 1,
        timestamp,
        kind: "draft-start",
        index: event.index,
        total: event.total,
        model: event.model,
        issueTitle: event.issue.title,
        issueDescription: event.issue.description,
      };
    case "draft":
      return {
        version: 1,
        timestamp,
        kind: "draft",
        index: event.index,
        total: event.total,
        proposal: {
          ...lean(event.proposal),
          rationale: event.proposal.rationale,
          evidence: event.proposal.evidence,
          historyCheck: event.proposal.historyCheck,
          content: event.proposal.content,
        },
        issueTitle: event.issue.title,
        raw: event.raw,
        thinking: event.thinking,
        durationMs: event.durationMs,
        retries: event.retries,
      };
    case "judge-start":
      return {
        version: 1,
        timestamp,
        kind: "judge-start",
        index: event.index,
        total: event.total,
        model: event.model,
        proposal: {
          ...lean(event.proposal),
          rationale: event.proposal.rationale,
        },
      };
    case "verdict":
      return {
        version: 1,
        timestamp,
        kind: "verdict",
        index: event.index,
        total: event.total,
        proposal: lean(event.proposal),
        verdict: event.verdict.verdict,
        reason: event.verdict.reason,
        oscillationRisk: event.verdict.oscillationRisk,
        raw: event.raw,
        thinking: event.thinking,
        durationMs: event.durationMs,
        tokenRoiBrief: event.tokenRoiBrief,
      };
    case "skipped":
      return {
        version: 1,
        timestamp,
        kind: "skipped",
        index: event.index,
        total: event.total,
        proposal: lean(event.proposal),
        reason: event.reason,
      };
  }
}

const CUSTOM_MODEL_OPTION = "Custom / enter manually…";

/**
 * Resolve request-time credentials through pi's own model registry (auth.json,
 * models.json, provider env) so models picked from /model work without copying
 * keys into the pi-retro config. Keys are used in-memory only, never logged.
 */
export function createPiAuthResolver(registry?: PiModelRegistry): PiAuthResolver | undefined {
  if (!registry || (!registry.getApiKeyForProvider && !registry.getApiKeyAndHeaders)) {
    return undefined;
  }
  return async (model) => {
    let providerId = model.piProvider;
    if (!providerId && registry.getAvailable) {
      // Configs written before piProvider existed: match registry by model id + baseUrl.
      const targetId = model.model.toLowerCase();
      const targetBase = model.baseUrl.replace(/\/+$/, "");
      const match = registry
        .getAvailable()
        .find(
          (m) =>
            m.id.toLowerCase() === targetId &&
            (m.baseUrl ?? "").replace(/\/+$/, "") === targetBase,
        );
      providerId = match?.provider;
    }
    if (!providerId) {
      return undefined;
    }

    if (registry.find && registry.getApiKeyAndHeaders) {
      const found = registry.find(providerId, model.model);
      if (found) {
        const auth = await registry.getApiKeyAndHeaders(found);
        if (!auth.ok) {
          if (resolveApiKey(model)) {
            return undefined; // explicit config credentials available
          }
          throw new Error(
            `No pi credentials for provider "${providerId}": ${auth.error ?? "not configured"}. Run /login for that provider or set proposer/judge apiKeyEnv in pi-retro config.`,
          );
        }
        return { apiKey: auth.apiKey, headers: auth.headers, baseUrl: auth.baseUrl };
      }
    }
    if (registry.getApiKeyForProvider) {
      const apiKey = await registry.getApiKeyForProvider(providerId);
      if (apiKey) {
        return { apiKey };
      }
    }
    return undefined;
  };
}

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
    maxProposalsPerRun: 0,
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
      typeof params.maxProposalsPerRun === "number" ? params.maxProposalsPerRun : 0,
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

export function formatRetroStatus(p: RetroProgress, elapsedMs: number): string {
  const elapsed = Math.floor(elapsedMs / 1000);
  // The label carries the phase ("proposer …", "judging proposal i/n"); a global
  // step/capacity fraction here reads like a proposal count and misleads, so omit it.
  const parts = ["retro", p.label, `${elapsed}s`];
  if (p.remainingCalls > 0) {
    if (p.avgCallMs !== undefined) {
      const eta = Math.max(0, Math.round((p.remainingCalls * p.avgCallMs - elapsedMs) / 1000));
      parts.push(`~${eta}s left`);
    } else if (p.timeoutMs !== undefined) {
      parts.push(`max ${Math.round(p.timeoutMs / 1000)}s/call`);
    }
  }
  return parts.join(" · ");
}

export async function handleRetroCommand(
  rawArgs: string,
  ctx: PiCommandContext,
  configPath?: string,
  agentsLinkPath?: string,
  appendEntry?: (customType: string, data: unknown) => void,
  llmOverride?: LlmClient,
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
        `Benchmark: ${config.benchmark.enabled ? "enabled" : "disabled"} (${evals.length} eval(s): ${manualEvals} policy, ${autoFrictionEvals}/${frictionCap} auto-friction | cap: ${benchCasesCap}/proposal)`,
        `Last run: ${state.lastRunIso ?? "never"}`,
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
      const llm = llmOverride ?? createFetchLlmClient(fetch, authResolver);
      const runnerModel = config.benchmark.model ?? config.proposer;
      const currentTree = readHarnessTree(config.harnessRepo);

      if (compareSha) {
        ctx.ui.setStatus?.("pi-retro", `bench: comparing ${compareSha} -> HEAD (${evalCases.length} evals)…`);
        const baselineTree = readHarnessTreeAtCommit(config.harnessRepo, compareSha);
        const result = await runBenchmarkCompare({
          evalCases,
          baselineTree,
          candidateTree: currentTree,
          runnerModel,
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
          runnerModel,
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
    saveState(config.stateFile, { lastRunIso: null, processedSessions: {} });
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

  if (subcommand === "" || subcommand === "dry-run") {
    const dryRun = subcommand === "dry-run";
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
      progress?.phase === "issues" || progress?.phase === "draft" || progress?.phase === "judge";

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

    const runPromise = runRetro(config, {
      dryRun,
      authResolver: createPiAuthResolver(ctx.modelRegistry),
      signal: controller.signal,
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
