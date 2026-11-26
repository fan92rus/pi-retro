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
      const temperature = model.temperature ?? 0.2;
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
          body: JSON.stringify(body),
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `LLM request failed (${model.provider}/${model.model}): HTTP ${response.status} ${errText.slice(0, 300)}`,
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
          body: JSON.stringify(body),
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `LLM request failed (${model.provider}/${model.model}): HTTP ${response.status} ${errText.slice(0, 300)}`,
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

/**
 * Extracts and parses a JSON payload from raw LLM text (supports raw JSON or ```json fenced blocks).
 * Tolerates common model slips: prose around the JSON, inner code fences inside JSON strings,
 * raw newlines/tabs or invalid backslash escapes inside strings, trailing commas, // or /* comments,
 * and truncated JSON arrays (recovering any complete leading objects).
 * On failure, throws a descriptive error with a scrubbed snippet around the parse position.
 */
export function extractJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Empty LLM response.");
  }

  const candidates: string[] = [];
  const pushCandidate = (c: string | undefined) => {
    const s = c?.trim();
    if (s && !candidates.includes(s)) {
      candidates.push(s);
    }
  };

  pushCandidate(trimmed);

  // Strip an outer ```json ... ``` fence using the LAST closing ``` so inner markdown
  // code fences inside JSON string values (e.g. proposal content) don't truncate it.
  const outerOpen = trimmed.match(/```(?:json)?\s*\r?\n?/i);
  if (outerOpen && outerOpen.index !== undefined) {
    const afterOpen = outerOpen.index + outerOpen[0].length;
    const lastClose = trimmed.lastIndexOf("```");
    if (lastClose > afterOpen) {
      pushCandidate(trimmed.slice(afterOpen, lastClose));
    }
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    pushCandidate(fenceMatch[1]);
  }

  const tryParseList = (list: string[]): { ok: true; value: unknown } | { ok: false } => {
    for (const candidate of list) {
      const variants = [candidate];
      const repaired = repairJson(candidate);
      if (repaired !== candidate) {
        variants.push(repaired);
      }
      for (const variant of variants) {
        try {
          return { ok: true, value: JSON.parse(variant) };
        } catch (err) {
          lastError = {
            message: err instanceof Error ? err.message : String(err),
            text: variant,
          };
        }
      }
    }
    return { ok: false };
  };

  let lastError: { message: string; text: string } | undefined;
  const primary = tryParseList(candidates);
  if (primary.ok) {
    return primary.value;
  }

  // Try balanced top-level spans (largest first), preferring full arrays/objects
  // embedded in prose (e.g. "Note [1]: [{...}]"). If the input is a truncated JSON
  // array (starts with `[` with no complete top-level `[...]`), recover all complete
  // leading objects instead of picking just the first inner `{...}`.
  const balancedSpans = extractAllBalancedJson(trimmed);
  const fullArraySpans = balancedSpans.filter((s) => s.startsWith("["));
  if (fullArraySpans.length > 0) {
    const arrRes = tryParseList(fullArraySpans);
    if (arrRes.ok) {
      return arrRes.value;
    }
  }
  for (const candidate of candidates) {
    if (candidate.startsWith("[")) {
      const recovered = recoverTruncatedArray(candidate);
      if (recovered && recovered.length > 0) {
        return recovered;
      }
    }
  }
  const otherSpans = balancedSpans.filter((s) => !s.startsWith("["));
  if (otherSpans.length > 0) {
    const spanRes = tryParseList(otherSpans);
    if (spanRes.ok) {
      return spanRes.value;
    }
  }

  // Last-resort recovery for a truncated JSON array preceded by prose.
  for (const candidate of candidates) {
    const recovered = recoverTruncatedArray(candidate);
    if (recovered && recovered.length > 0) {
      return recovered;
    }
  }

  const message = scrubSecrets(lastError?.message ?? "no JSON found");
  let detail = "";
  if (lastError) {
    const posMatch = message.match(/position (\d+)/);
    const pos = posMatch ? Number(posMatch[1]) : 0;
    const snippet = lastError.text.slice(Math.max(0, pos - 80), pos + 160).replace(/\s+/g, " ");
    detail = ` Near: …${scrubSecrets(snippet)}…`;
  }
  throw new Error(`Could not parse LLM JSON (${message}).${detail}`);
}

/** String-aware scan from `start` (must be `open`) for its matching `close`, or -1. */
function findBalancedEnd(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === open) {
      depth++;
    } else if (c === close) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

/** String-aware scan for all complete top-level object/array spans, largest first. */
function extractAllBalancedJson(text: string): string[] {
  const spans: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") {
      i++;
      continue;
    }
    const foundEnd = findBalancedEnd(text, i, ch, ch === "{" ? "}" : "]");
    if (foundEnd !== -1) {
      spans.push(text.slice(i, foundEnd + 1));
      i = foundEnd + 1;
    } else {
      i++;
    }
  }
  return spans.sort((a, b) => b.length - a.length);
}

/**
 * If a JSON array was truncated mid-element (e.g. hit max_tokens), recover all
 * complete top-level JSON objects that appeared before the cutoff.
 */
function recoverTruncatedArray(text: string): unknown[] | undefined {
  const arrayStart = text.indexOf("[");
  if (arrayStart === -1) {
    return undefined;
  }
  const items: unknown[] = [];
  let i = arrayStart + 1;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i] ?? "")) {
      i++;
    }
    if (text[i] !== "{") {
      break;
    }
    const end = findBalancedEnd(text, i, "{", "}");
    if (end === -1) {
      break;
    }
    try {
      items.push(JSON.parse(repairJson(text.slice(i, end + 1))));
    } catch {
      break;
    }
    i = end + 1;
  }
  return items.length > 0 ? items : undefined;
}

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t"]);

/**
 * Repairs common LLM JSON slips:
 * - raw control characters (\n, \r, \t, etc.) inside string literals
 * - invalid backslash escapes (e.g. \_, \d, \$, \') inside string literals
 * - trailing commas and // or /* comments outside string literals
 */
function repairJson(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
        out += ch;
        continue;
      }
      if (ch === "\\") {
        const next = text[i + 1];
        if (
          next !== undefined &&
          (VALID_JSON_ESCAPES.has(next) ||
            (next === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))))
        ) {
          escaped = true;
          out += ch;
        } else {
          // Escape invalid backslash (e.g. \_, \d, \$, Windows path) so JSON.parse succeeds.
          out += "\\\\";
        }
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        if (ch === "\n") {
          out += "\\n";
        } else if (ch === "\r") {
          out += "\\r";
        } else if (ch === "\t") {
          out += "\\t";
        } else {
          out += `\\u${code.toString(16).padStart(4, "0")}`;
        }
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") {
        i++;
      }
      if (i < text.length) {
        out += "\n";
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i++;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] ?? "")) {
        j++;
      }
      if (text[j] === "}" || text[j] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}
