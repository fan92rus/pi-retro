import { normalizeBaseUrl, resolveApiKey, type PiAuthResolver } from "./llm.ts";
import type { PiRegistryModel } from "./setup.ts";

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
  custom?(
    factory: (
      tui: PiTuiLike,
      theme: unknown,
      keybindings: PiKeybindingsLike,
      done: (value?: unknown) => void,
    ) => PiCustomComponentLike,
  ): Promise<unknown> | undefined;
  input?(
    prompt: string,
    placeholder?: string,
    opts?: { initialValue?: string },
  ): Promise<string | undefined>;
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
  /** Session state; getSessionId feeds per-conversation provider routing (opencode-go). */
  sessionManager?: { getSessionId?(): string | undefined };
  /** Live tool inventory (pi ExtensionContext.getAllTools) — optional, structural. */
  getAllTools?: () => Array<{
    name: string;
    description?: unknown;
    promptGuidelines?: unknown;
    exposure?: string;
    namespace?: string | { name: string };
  }>;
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
    const targetBase = normalizeBaseUrl(model.baseUrl);
    const matchesEndpoint = (url: unknown): boolean =>
      typeof url === "string" && Boolean(targetBase) && normalizeBaseUrl(url) === targetBase;
    const pinnedProvider = model.piProvider?.trim();
    // Older configs don't pin a provider; older registries may only expose the catalog list.
    const match = !pinnedProvider || !registry.find
      ? registry.getAvailable?.().find((m) =>
          (!pinnedProvider || m.provider === pinnedProvider) &&
          m.id.toLowerCase() === model.model.toLowerCase() && matchesEndpoint(m.baseUrl),
        )
      : undefined;
    const providerId = pinnedProvider || match?.provider;
    if (!providerId) return undefined;

    const modelId = match?.id ?? model.model;
    const found = registry.find ? registry.find(providerId, modelId) : match;
    const entry = found as Partial<PiRegistryModel> | undefined;
    // A lookup miss or an unknown endpoint is not authorization to send a provider key.
    if (!entry || entry.id?.toLowerCase() !== modelId.toLowerCase() ||
      (entry.provider !== undefined && entry.provider !== providerId) || !matchesEndpoint(entry.baseUrl)) {
      return undefined;
    }
    if (registry.getApiKeyAndHeaders) {
      const auth = await registry.getApiKeyAndHeaders(found);
      if (!auth.ok) {
        if (resolveApiKey(model)) {
          return undefined; // explicit config credentials available
        }
        throw new Error(
          `No pi credentials for provider "${providerId}": ${auth.error ?? "not configured"}. Run /login for that provider or set proposer/judge apiKeyEnv in pi-retro config.`,
        );
      }
      if (auth.baseUrl?.trim() && !matchesEndpoint(auth.baseUrl)) return undefined;
      return { apiKey: auth.apiKey, headers: auth.headers };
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
