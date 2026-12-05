import { randomUUID } from "node:crypto";
import type { ModelConfig } from "./config.ts";
import type { LlmClient, LlmPrompt, LlmStreamEvent } from "./llm.ts";

/**
 * Native pi LLM client: routes proposer/judge calls through pi's own
 * model registry (`ctx.modelRegistry`) instead of a raw fetch. The host
 * resolves credentials and injects provider-required request details —
 * e.g. opencode-go's mandatory `x-opencode-session` routing header — so
 * pi-retro never has to mirror gateway-specific HTTP contracts.
 *
 * Deliberately structural: pi-retro stays free of pi package imports and
 * keeps working against older hosts that lack `complete`/`streamSimple`
 * (callers then fall back to the fetch client).
 */

interface PiContentPart {
  type?: string;
  text?: string;
}

interface PiAssistantMessageLike {
  content?: PiContentPart[];
  stopReason?: string;
  errorMessage?: string;
}

interface PiStreamEventLike {
  type?: string;
  delta?: string;
}

interface PiEventStreamLike extends AsyncIterable<PiStreamEventLike> {
  result(): Promise<PiAssistantMessageLike>;
}

interface PiCatalogEntryLike {
  id?: string;
  provider?: string;
}

export interface PiNativeRegistryLike {
  find?(provider: string, modelId: string): unknown;
  getAvailable?(): PiCatalogEntryLike[];
  complete?(
    model: unknown,
    context: unknown,
    options?: Record<string, unknown>,
  ): Promise<PiAssistantMessageLike>;
  streamSimple?(
    model: unknown,
    context: unknown,
    options?: Record<string, unknown>,
  ): PiEventStreamLike;
}

export interface PiNativeClientOptions {
  /**
   * Stable per-conversation id handed to the provider as `sessionId`
   * (pi routes/caches on it; opencode-go requires it for routing).
   * Defaults to a fresh random UUID per client instance.
   */
  sessionId?: string;
}

/** Returns undefined when the host lacks the native path — callers fall back. */
export function createPiNativeLlmClient(
  registry: PiNativeRegistryLike | undefined,
  options: PiNativeClientOptions = {},
): LlmClient | undefined {
  if (
    !registry ||
    typeof registry.find !== "function" ||
    typeof registry.complete !== "function"
  ) {
    return undefined;
  }

  const sessionId =
    options.sessionId && options.sessionId.length > 0
      ? options.sessionId
      : randomUUID();

  const resolveModel = (model: ModelConfig): unknown => {
    const providerId = model.piProvider?.trim();
    if (providerId) {
      const found = registry.find!(providerId, model.model);
      if (found) {
        return found;
      }
    }
    if (typeof registry.getAvailable === "function") {
      // Configs written before piProvider existed: match the catalog by model id.
      const target = model.model.toLowerCase();
      const match = (registry.getAvailable!() as PiCatalogEntryLike[]).find(
        (entry) => (entry.id ?? "").toLowerCase() === target,
      );
      if (match?.provider) {
        const found = registry.find!(match.provider, model.model);
        if (found) {
          return found;
        }
      }
    }
    throw new Error(
      `pi-retro: model "${model.piProvider ?? "?"}/${model.model}" was not found in pi's model registry. ` +
        `Check proposer/judge in pi-retro.json or re-pick via /retro setup.`,
    );
  };

  const buildContext = (prompt: LlmPrompt) => ({
    systemPrompt: prompt.system,
    messages: [
      { role: "user", content: [{ type: "text", text: prompt.user }] },
    ],
  });

  const buildOptions = (
    model: ModelConfig,
    signal?: AbortSignal,
  ): Record<string, unknown> => ({
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
    ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
    ...(signal ? { signal } : {}),
    // Providers that route or cache per conversation consume this; others ignore it.
    sessionId,
  });

  const textOf = (message: PiAssistantMessageLike | undefined): string =>
    (message?.content ?? [])
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("");

  const assertOk = (message: PiAssistantMessageLike, model: ModelConfig): void => {
    if (message.stopReason === "error" || message.errorMessage) {
      throw new Error(
        `LLM request failed (${model.provider}/${model.model}): ${
          message.errorMessage ?? `stopReason=${message.stopReason ?? "?"}`
        }`,
      );
    }
  };

  return {
    async complete(
      model: ModelConfig,
      prompt: LlmPrompt,
      signal?: AbortSignal,
      onToken?: (event: LlmStreamEvent) => void,
    ): Promise<string> {
      const piModel = resolveModel(model);
      const context = buildContext(prompt);
      const requestOptions = buildOptions(model, signal);

      if (onToken && typeof registry.streamSimple === "function") {
        const stream = registry.streamSimple!(piModel, context, requestOptions);
        for await (const event of stream) {
          if (event.type === "text_delta" && event.delta) {
            onToken({ kind: "text", delta: event.delta });
          } else if (event.type === "thinking_delta" && event.delta) {
            onToken({ kind: "thinking", delta: event.delta });
          }
        }
        const result = await stream.result();
        assertOk(result, model);
        return textOf(result);
      }

      const result = await registry.complete!(piModel, context, requestOptions);
      assertOk(result, model);
      return textOf(result);
    },
  };
}