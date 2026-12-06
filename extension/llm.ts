import type { ModelConfig } from "./config.ts";
import { scrubSecrets } from "./scrub.ts";

export interface LlmPrompt {
  system: string;
  user: string;
}

export interface LlmStreamEvent {
  kind: "thinking" | "text";
  delta: string;
}

export interface LlmClient {
  complete(
    model: ModelConfig,
    prompt: LlmPrompt,
    signal?: AbortSignal,
    onToken?: (event: LlmStreamEvent) => void,
  ): Promise<string>;
}

/** Request-time credentials resolved by the host (pi) for a model's pi provider. */
export interface PiRequestAuth {
  apiKey?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
}

export type PiAuthResolver = (model: ModelConfig) => Promise<PiRequestAuth | undefined>;

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

/** Virtual models are routed by pi; their catalog URL is not an HTTP endpoint. */
export function catalogEndpointDiffers(entry: unknown, configuredBaseUrl: string): boolean {
  const model = entry as { api?: unknown; baseUrl?: unknown } | undefined;
  return model?.api !== "pi-virtual" && typeof model?.baseUrl === "string" &&
    normalizeBaseUrl(model.baseUrl) !== normalizeBaseUrl(configuredBaseUrl);
}

export function resolveApiKey(model: ModelConfig): string | undefined {
  if (model.apiKey && model.apiKey.length > 0) {
    return model.apiKey;
  }
  if (model.apiKeyEnv) {
    const val = process.env[model.apiKeyEnv];
    if (val && val.length > 0) {
      return val;
    }
  }
  return undefined;
}

function buildOpenAiUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function buildAnthropicUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/messages")) {
    return trimmed;
  }
  if (trimmed.endsWith("/v1")) {
    return `${trimmed}/messages`;
  }
  return `${trimmed}/v1/messages`;
}

/**
 * Stateful splitter for models that emit inline `<think>...</think>` inside `content`.
 * Routes thinking text to `onEmit("thinking", ...)` and normal output to `onEmit("text", ...)`,
 * buffering partial tag prefixes across streaming chunk boundaries.
 */
class ThinkTagSplitter {
  private inThink = false;
  private buf = "";
  private readonly onEmit: (kind: "thinking" | "text", delta: string) => void;

  constructor(onEmit: (kind: "thinking" | "text", delta: string) => void) {
    this.onEmit = onEmit;
  }

  push(chunk: string): void {
    if (!chunk) {
      return;
    }
    this.buf += chunk;
    while (this.buf.length > 0) {
      const tag = this.inThink ? "</think>" : "<think>";
      const idx = this.buf.indexOf(tag);
      if (idx !== -1) {
        if (idx > 0) {
          this.onEmit(this.inThink ? "thinking" : "text", this.buf.slice(0, idx));
        }
        this.buf = this.buf.slice(idx + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      // Keep a trailing prefix of `tag` in buffer in case the tag spans chunks.
      const keep = longestTagPrefixSuffix(this.buf, tag);
      const emitLen = this.buf.length - keep;
      if (emitLen > 0) {
        this.onEmit(this.inThink ? "thinking" : "text", this.buf.slice(0, emitLen));
        this.buf = this.buf.slice(emitLen);
      }
      break;
    }
  }

  flush(): void {
    if (this.buf.length > 0) {
      this.onEmit(this.inThink ? "thinking" : "text", this.buf);
      this.buf = "";
    }
  }
}

function longestTagPrefixSuffix(text: string, tag: string): number {
  const max = Math.min(text.length, tag.length - 1);
  for (let len = max; len > 0; len--) {
    if (text.endsWith(tag.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

function extractTextParts(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
  }
  return "";
}

function extractReasoningField(obj: Record<string, unknown> | undefined): string {
  if (!obj) {
    return "";
  }
  if (typeof obj.reasoning_content === "string" && obj.reasoning_content.length > 0) {
    return obj.reasoning_content;
  }
  if (typeof obj.reasoning === "string" && obj.reasoning.length > 0) {
    return obj.reasoning;
  }
  if (Array.isArray(obj.reasoning_details)) {
    return obj.reasoning_details
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
  }
  return "";
}

function extractOpenAiContent(
  data: unknown,
  onToken?: (event: LlmStreamEvent) => void,
): string {
  if (!data || typeof data !== "object") {
    throw new Error("OpenAI-compatible response is not a JSON object.");
  }
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("OpenAI-compatible response missing choices[0].");
  }
  const message = (choices[0] as { message?: Record<string, unknown> }).message;
  const reasoning = extractReasoningField(message);
  if (reasoning) {
    onToken?.({ kind: "thinking", delta: reasoning });
  }
  const rawContent = message?.content;
  if (typeof rawContent !== "string" && !Array.isArray(rawContent)) {
    throw new Error("OpenAI-compatible response missing message.content.");
  }
  const fullContent = extractTextParts(rawContent);
  let text = "";
  const splitter = new ThinkTagSplitter((kind, delta) => {
    if (kind === "text") {
      text += delta;
    }
    onToken?.({ kind, delta });
  });
  splitter.push(fullContent);
  splitter.flush();
  return text;
}

function extractAnthropicContent(
  data: unknown,
  onToken?: (event: LlmStreamEvent) => void,
): string {
  if (!data || typeof data !== "object") {
    throw new Error("Anthropic response is not a JSON object.");
  }
  const content = (data as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error("Anthropic response missing content array.");
  }
  let text = "";
  for (const part of content) {
    if (!part || typeof part !== "object") {
      continue;
    }
    const rec = part as { type?: unknown; text?: unknown; thinking?: unknown };
    if (rec.type === "thinking" && typeof rec.thinking === "string" && rec.thinking.length > 0) {
      onToken?.({ kind: "thinking", delta: rec.thinking });
    } else if (rec.type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
      text += rec.text;
      onToken?.({ kind: "text", delta: rec.text });
    }
  }
  if (!text) {
    throw new Error("Anthropic response contained no text blocks.");
  }
  return text;
}

async function readSseEvents(
  body: ReadableStream<Uint8Array>,
  onData: (payload: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length === 0) {
      return;
    }
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (payload && payload !== "[DONE]") {
      onData(payload);
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") {
          flushEvent();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.startsWith("data:")) {
      dataLines.push(buffer.slice(5).trimStart());
    }
    flushEvent();
  } finally {
    reader.releaseLock();
  }
}

async function readOpenAiStream(
  body: ReadableStream<Uint8Array>,
  onToken?: (event: LlmStreamEvent) => void,
): Promise<string> {
  let text = "";
  const splitter = new ThinkTagSplitter((kind, delta) => {
    if (kind === "text") {
      text += delta;
    }
    onToken?.({ kind, delta });
  });

  await readSseEvents(body, (payload) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      return;
    }
    const choices = (parsed as { choices?: unknown }).choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      return;
    }
    const delta = (choices[0] as { delta?: Record<string, unknown> }).delta;
    if (!delta) {
      return;
    }
    const reasoning = extractReasoningField(delta);
    if (reasoning) {
      onToken?.({ kind: "thinking", delta: reasoning });
    }
    if (delta.content !== undefined && delta.content !== null) {
      const chunk = extractTextParts(delta.content);
      if (chunk) {
        splitter.push(chunk);
      }
    }
  });

  splitter.flush();
  return text;
}

async function readAnthropicStream(
  body: ReadableStream<Uint8Array>,
  onToken?: (event: LlmStreamEvent) => void,
): Promise<string> {
  let text = "";

  await readSseEvents(body, (payload) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object") {
      return;
    }
    const event = parsed as {
      type?: unknown;
      content_block?: { type?: unknown; text?: unknown; thinking?: unknown };
      delta?: { type?: unknown; text?: unknown; thinking?: unknown };
      error?: { message?: unknown };
    };
    if (event.type === "error") {
      throw new Error(
        typeof event.error?.message === "string"
          ? event.error.message
          : "Anthropic stream error.",
      );
    }
    if (event.type === "content_block_start" && event.content_block) {
      if (event.content_block.type === "thinking" && typeof event.content_block.thinking === "string" && event.content_block.thinking.length > 0) {
        onToken?.({ kind: "thinking", delta: event.content_block.thinking });
      } else if (event.content_block.type === "text" && typeof event.content_block.text === "string" && event.content_block.text.length > 0) {
        text += event.content_block.text;
        onToken?.({ kind: "text", delta: event.content_block.text });
      }
    } else if (event.type === "content_block_delta" && event.delta) {
      if (event.delta.type === "thinking_delta" && typeof event.delta.thinking === "string" && event.delta.thinking.length > 0) {
        onToken?.({ kind: "thinking", delta: event.delta.thinking });
      } else if (event.delta.type === "text_delta" && typeof event.delta.text === "string" && event.delta.text.length > 0) {
        text += event.delta.text;
        onToken?.({ kind: "text", delta: event.delta.text });
      }
    }
  });

  return text;
}

function isSseResponse(response: Response): boolean {
  const ct = response.headers?.get?.("content-type")?.toLowerCase() ?? "";
  return ct.includes("text/event-stream") && Boolean(response.body);
}

export const DEFAULT_LLM_TIMEOUT_MS = 120_000;
export const DEFAULT_LLM_MAX_TOKENS = 16_384;
export const DEFAULT_LLM_TEMPERATURE = 0.2;

async function readJsonResponse(response: Response, model: ModelConfig): Promise<unknown> {
  if (typeof response.text === "function") {
    const raw = await response.text();
    try {
      return JSON.parse(raw);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const snippet = scrubSecrets(raw.slice(0, 200).replace(/\s+/g, " "));
      throw new Error(
        `LLM returned invalid JSON body (${model.provider}/${model.model}): ${msg}. Body: ${snippet}`,
      );
    }
  }
  return response.json();
}

export function createFetchLlmClient(
  fetchImpl: typeof fetch = fetch,
  authResolver?: PiAuthResolver,
): LlmClient {
  return {
    async complete(
      model: ModelConfig,
      prompt: LlmPrompt,
      externalSignal?: AbortSignal,
      onToken?: (event: LlmStreamEvent) => void,
    ): Promise<string> {
      // Explicit config credentials win; otherwise fall back to pi's resolved
      // provider auth (auth.json / models.json / env). Keys are never logged.
      const piAuth = authResolver ? await authResolver(model) : undefined;
      const apiKey = resolveApiKey(model) ?? piAuth?.apiKey;
      const baseUrl = piAuth?.baseUrl?.trim() || model.baseUrl;
      const maxTokens = model.maxTokens ?? DEFAULT_LLM_MAX_TOKENS;
      const temperature = model.temperature ?? DEFAULT_LLM_TEMPERATURE;
      const timeoutMs = model.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
      const wantStream = Boolean(onToken);

      if (model.provider === "openai-compatible") {
        const url = buildOpenAiUrl(baseUrl);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...piAuth?.headers,
        };
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }

        const body: Record<string, unknown> = {
          model: model.model,
          messages: [
            { role: "system", content: prompt.system },
            { role: "user", content: prompt.user },
          ],
          temperature,
          max_tokens: maxTokens,
        };
        if (wantStream) {
          body.stream = true;
        }

        const response = await fetchImpl(url, {
          method: "POST",
          headers,
          signal,
          redirect: "error",
          body: JSON.stringify(body),
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `LLM request failed (${model.provider}/${model.model}): HTTP ${response.status} ${scrubSecrets(errText.slice(0, 300))}`,
          );
        }

        if (isSseResponse(response)) {
          return readOpenAiStream(response.body!, onToken);
        }
        const data: unknown = await readJsonResponse(response, model);
        return extractOpenAiContent(data, onToken);
      }

      if (model.provider === "anthropic") {
        const url = buildAnthropicUrl(baseUrl);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
          ...piAuth?.headers,
        };
        if (apiKey) {
          headers["x-api-key"] = apiKey;
        }

        const body: Record<string, unknown> = {
          model: model.model,
          system: prompt.system,
          messages: [{ role: "user", content: prompt.user }],
          max_tokens: maxTokens,
          temperature,
        };
        if (wantStream) {
          body.stream = true;
        }

        const response = await fetchImpl(url, {
          method: "POST",
          headers,
          signal,
          redirect: "error",
          body: JSON.stringify(body),
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `LLM request failed (${model.provider}/${model.model}): HTTP ${response.status} ${scrubSecrets(errText.slice(0, 300))}`,
          );
        }

        if (isSseResponse(response)) {
          return readAnthropicStream(response.body!, onToken);
        }
        const data: unknown = await readJsonResponse(response, model);
        return extractAnthropicContent(data, onToken);
      }

      throw new Error(`Unsupported LLM provider: ${String(model.provider)}`);
    },
  };
}

export { extractJson } from "./json-extract.ts";
