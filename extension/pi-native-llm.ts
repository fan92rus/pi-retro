import { randomUUID } from "node:crypto";
import type { ModelConfig } from "./config.ts";
import {
  catalogEndpointDiffers,
  DEFAULT_LLM_MAX_TOKENS,
  DEFAULT_LLM_TEMPERATURE,
  DEFAULT_LLM_TIMEOUT_MS,
  normalizeBaseUrl,
  resolveApiKey,
  type LlmClient,
  type LlmPrompt,
  type LlmStreamEvent,
} from "./llm.ts";
import { scrubSecrets } from "./scrub.ts";

/**
 * Native pi LLM client: routes proposer/judge calls through pi's own
 * model registry (`ctx.modelRegistry`) instead of a raw fetch. The host
 * resolves credentials and injects provider-required request details —
 * e.g. opencode-go's mandatory `x-opencode-session` routing header — so
 * pi-retro never has to mirror gateway-specific HTTP contracts.
 *
 * Deliberately structural: pi-retro stays free of pi package imports and
 * keeps working against older hosts that lack `complete`/`streamSimple`
 * (callers then fall back to the fetch client). Models that are not in
 * pi's catalog (manual baseUrl endpoints) are delegated to the caller's
 * fallback transport, preserving the raw-fetch behavior for them.
 */

interface PiContentPart {
  type?: string;
  text?: string;
}

interface PiAssistantMessageLike {
  content?: PiContentPart[] | null;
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
  baseUrl?: string;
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
  /**
   * Transport used when the configured model is not registered in pi's
   * catalog (manual baseUrl endpoints). Without it, such configs throw.
   */
  fallback?: LlmClient;
}

/** Returns undefined when the host lacks the native path — callers fall back. */
export function createPiNativeLlmClient(
  registry: PiNativeRegistryLike | undefined,
  options: PiNativeClientOptions = {},
): LlmClient | undefined {
  if (
    !registry ||
    typeof registry.find !== "function" ||
    (typeof registry.complete !== "function" && typeof registry.streamSimple !== "function")
  ) {
    return undefined;
  }

  const sessionId =
    options.sessionId && options.sessionId.length > 0
      ? options.sessionId
      : randomUUID();

  class ModelNotRegistered extends Error {}
  class CustomEndpoint extends Error {}

  const verifyEndpoint = (found: unknown, model: ModelConfig, sentKey: string | undefined): unknown => {
    // Pi can resolve its own auth for virtual routes. An explicit config key is
    // for the configured endpoint and must not follow a mismatched virtual route.
    const entry = found as PiCatalogEntryLike & { api?: string };
    if (catalogEndpointDiffers(found, model.baseUrl) ||
      (sentKey && entry.api === "pi-virtual" && normalizeBaseUrl(entry.baseUrl ?? "") !== normalizeBaseUrl(model.baseUrl))) {
      throw new CustomEndpoint(
        "pi-retro: configured baseUrl differs from pi's model registry. Configure a fetch transport for the custom endpoint or re-pick the model via /retro setup.",
      );
    }
    return found;
  };

  const resolveModel = (model: ModelConfig, sentKey: string | undefined): unknown => {
    const providerId = model.piProvider?.trim();
    if (providerId) {
      // A pinned provider is explicit intent: never cross to another
      // provider with a same-id model, even if the catalog has one.
      const found = registry.find!(providerId, model.model);
      if (found) {
        return verifyEndpoint(found, model, sentKey);
      }
      throw new ModelNotRegistered();
    }
    if (typeof registry.getAvailable === "function") {
      // Configs written before piProvider existed: match the catalog by
      // model id AND base URL (same rule as the auth resolver), then look
      // up with the catalog's canonical id spelling.
      const targetBase = normalizeBaseUrl(model.baseUrl);
      const match = (registry.getAvailable!() as PiCatalogEntryLike[]).find(
        (entry) =>
          (entry.id ?? "").toLowerCase() === model.model.toLowerCase() &&
          normalizeBaseUrl(entry.baseUrl ?? "") === targetBase,
      );
      if (match?.provider) {
        const found = registry.find!(match.provider, match.id ?? model.model);
        if (found) {
          return verifyEndpoint(found, model, sentKey);
        }
      }
    }
    throw new ModelNotRegistered();
  };

  const notRegisteredMessage = (model: ModelConfig): string =>
    `pi-retro: model "${model.piProvider ?? "?"}/${model.model}" was not found in pi's model registry. ` +
    `Check proposer/judge in pi-retro.json or re-pick via /retro setup.`;

  const buildContext = (prompt: LlmPrompt) => ({
    systemPrompt: prompt.system,
    messages: [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: prompt.user }],
        timestamp: Date.now(),
      },
    ],
  });

  // The credential is resolved ONCE at dispatch time and threaded through
  // request options and error scrubbing, so a key rotated mid-flight can
  // never leak: the redaction target is the key that was actually sent.
  const buildOptions = (
    model: ModelConfig,
    signal: AbortSignal | undefined,
    explicitKey: string | undefined,
  ): Record<string, unknown> => {
    // Explicit config credentials win over registry-resolved ones,
    // mirroring createFetchLlmClient's precedence.
    const timeoutMs = model.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
    const signals = signal ? [AbortSignal.timeout(timeoutMs), signal] : [AbortSignal.timeout(timeoutMs)];
    const combinedSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]!;
    return {
      maxTokens: model.maxTokens ?? DEFAULT_LLM_MAX_TOKENS,
      temperature: model.temperature ?? DEFAULT_LLM_TEMPERATURE,
      ...(explicitKey ? { apiKey: explicitKey } : {}),
      signal: combinedSignal,
      // Providers that route or cache per conversation consume this; others ignore it.
      sessionId,
    };
  };

  const textOf = (message: PiAssistantMessageLike | undefined): string =>
    (message?.content ?? [])
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "")
      .join("");

  // Pattern rules in scrubSecrets miss the configured key itself when a
  // gateway echoes it back as plain text; redact it explicitly. Literal
  // redaction MUST run before the pattern rules: a key containing e.g. a
  // `/home/<user>/` fragment would otherwise be partially rewritten by
  // scrubSecrets, breaking the literal match and leaving fragments.
  const scrubText = (text: string, sentKey: string | undefined): string => {
    let out = text;
    if (sentKey) {
      out = out.split(sentKey).join("[REDACTED_API_KEY]");
    }
    return scrubSecrets(out);
  };

  const scrubbedError = (err: unknown, model: ModelConfig, sentKey: string | undefined): Error => {
    const text = err instanceof Error ? err.message : String(err);
    return new Error(
      `LLM request failed (${model.provider}/${model.model}): ${scrubText(text, sentKey)}`,
    );
  };

  const assertOk = (
    message: PiAssistantMessageLike,
    model: ModelConfig,
    sentKey: string | undefined,
  ): void => {
    if (
      message.stopReason === "error" ||
      message.stopReason === "aborted" ||
      message.errorMessage
    ) {
      throw new Error(
        `LLM request failed (${model.provider}/${model.model}): ${scrubText(
          message.errorMessage ?? `stopReason=${message.stopReason ?? "?"}`,
          sentKey,
        )}`,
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
      const sentKey = resolveApiKey(model);
      let piModel: unknown;
      try {
        piModel = resolveModel(model, sentKey);
      } catch (err) {
        if ((err instanceof ModelNotRegistered || err instanceof CustomEndpoint) && options.fallback) {
          // Fetch keeps the configured endpoint rather than dispatching to the catalog URL.
          return options.fallback.complete(model, prompt, signal, onToken);
        }
        throw err instanceof ModelNotRegistered
          ? new Error(notRegisteredMessage(model))
          : err;
      }
      const context = buildContext(prompt);
      const requestOptions = buildOptions(model, signal, sentKey);

      // The registry routes virtual models through streamSimple, even when
      // the caller wants only the final result (e.g. the benchmark judge).
      if (typeof registry.streamSimple === "function") {
        let streamResult: PiAssistantMessageLike;
        try {
          const stream = registry.streamSimple(piModel, context, requestOptions);
          if (onToken) {
            for await (const event of stream) {
              if (event.type === "text_delta" && event.delta) {
                onToken({ kind: "text", delta: event.delta });
              } else if (event.type === "thinking_delta" && event.delta) {
                onToken({ kind: "thinking", delta: event.delta });
              }
            }
          }
          streamResult = await stream.result();
        } catch (err) {
          // Provider rejections can echo request credentials; scrub before surfacing.
          throw scrubbedError(err, model, sentKey);
        }
        assertOk(streamResult, model, sentKey);
        return textOf(streamResult);
      }

      let result: PiAssistantMessageLike;
      try {
        result = await registry.complete!(piModel, context, requestOptions);
      } catch (err) {
        throw scrubbedError(err, model, sentKey);
      }
      assertOk(result, model, sentKey);
      return textOf(result);
    },
  };
}
