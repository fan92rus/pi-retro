import type { ModelConfig } from "./config.ts";
import { scrubSecrets } from "./scrub.ts";

export interface LlmPrompt {
  system: string;
  user: string;
}

export interface LlmClient {
  complete(model: ModelConfig, prompt: LlmPrompt, signal?: AbortSignal): Promise<string>;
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

function extractOpenAiContent(data: unknown): string {
  if (!data || typeof data !== "object") {
    throw new Error("OpenAI-compatible response is not a JSON object.");
  }
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new Error("OpenAI-compatible response missing choices[0].");
  }
  const message = (choices[0] as { message?: { content?: unknown } }).message;
  const content = message?.content;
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
  throw new Error("OpenAI-compatible response missing message.content.");
}

function extractAnthropicContent(data: unknown): string {
  if (!data || typeof data !== "object") {
    throw new Error("Anthropic response is not a JSON object.");
  }
  const content = (data as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error("Anthropic response missing content array.");
  }
  const text = content
    .filter(
      (part): part is { type: string; text: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string",
    )
    .map((part) => part.text)
    .join("");
  if (!text) {
    throw new Error("Anthropic response contained no text blocks.");
  }
  return text;
}

export const DEFAULT_LLM_TIMEOUT_MS = 120_000;

export function createFetchLlmClient(
  fetchImpl: typeof fetch = fetch,
  authResolver?: PiAuthResolver,
): LlmClient {
  return {
    async complete(model: ModelConfig, prompt: LlmPrompt, externalSignal?: AbortSignal): Promise<string> {
      // Explicit config credentials win; otherwise fall back to pi's resolved
      // provider auth (auth.json / models.json / env). Keys are never logged.
      const piAuth = authResolver ? await authResolver(model) : undefined;
      const apiKey = resolveApiKey(model) ?? piAuth?.apiKey;
      const baseUrl = piAuth?.baseUrl?.trim() || model.baseUrl;
      const maxTokens = model.maxTokens ?? 4096;
      const temperature = model.temperature ?? 0.2;
      const timeoutMs = model.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;

      if (model.provider === "openai-compatible") {
        const url = buildOpenAiUrl(baseUrl);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...piAuth?.headers,
        };
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }

        const response = await fetchImpl(url, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            model: model.model,
            messages: [
              { role: "system", content: prompt.system },
              { role: "user", content: prompt.user },
            ],
            temperature,
            max_tokens: maxTokens,
          }),
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `LLM request failed (${model.provider}/${model.model}): HTTP ${response.status} ${errText.slice(0, 300)}`,
          );
        }

        const data: unknown = await response.json();
        return extractOpenAiContent(data);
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

        const response = await fetchImpl(url, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            model: model.model,
            system: prompt.system,
            messages: [{ role: "user", content: prompt.user }],
            max_tokens: maxTokens,
            temperature,
          }),
        });

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `LLM request failed (${model.provider}/${model.model}): HTTP ${response.status} ${errText.slice(0, 300)}`,
          );
        }

        const data: unknown = await response.json();
        return extractAnthropicContent(data);
      }

      throw new Error(`Unsupported LLM provider: ${String(model.provider)}`);
    },
  };
}

/**
 * Extracts and parses a JSON payload from raw LLM text (supports raw JSON or ```json fenced blocks).
 * Tolerates common model slips: prose around the JSON, trailing commas, and // or /* comments.
 * On failure, throws a descriptive error with a scrubbed snippet around the parse position.
 */
export function extractJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Empty LLM response.");
  }

  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }
  const balanced = extractBalancedJson(trimmed);
  if (balanced && !candidates.includes(balanced)) {
    candidates.push(balanced);
  }

  let lastError: { message: string; text: string } | undefined;
  for (const candidate of candidates) {
    const variants = [candidate];
    const repaired = repairJson(candidate);
    if (repaired !== candidate) {
      variants.push(repaired);
    }
    for (const variant of variants) {
      try {
        return JSON.parse(variant);
      } catch (err) {
        lastError = {
          message: err instanceof Error ? err.message : String(err),
          text: variant,
        };
      }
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

/** String-aware scan for the first complete top-level object/array (ignores prose around it). */
function extractBalancedJson(text: string): string | undefined {
  const start = text.search(/[{[]/);
  if (start === -1) {
    return undefined;
  }
  const open = text[start];
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return undefined;
}

/** Removes trailing commas and // or /* comments outside string literals. */
function repairJson(text: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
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
