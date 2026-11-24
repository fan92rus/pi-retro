import type { ModelConfig } from "./config.ts";

export interface LlmPrompt {
  system: string;
  user: string;
}

export interface LlmClient {
  complete(model: ModelConfig, prompt: LlmPrompt): Promise<string>;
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

export function createFetchLlmClient(fetchImpl: typeof fetch = fetch): LlmClient {
  return {
    async complete(model: ModelConfig, prompt: LlmPrompt): Promise<string> {
      const apiKey = resolveApiKey(model);
      const maxTokens = model.maxTokens ?? 4096;
      const temperature = model.temperature ?? 0.2;
      const timeoutMs = model.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
      const signal = AbortSignal.timeout(timeoutMs);

      if (model.provider === "openai-compatible") {
        const url = buildOpenAiUrl(model.baseUrl);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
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
        const url = buildAnthropicUrl(model.baseUrl);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "anthropic-version": "2023-06-01",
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
 */
export function extractJson(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Empty LLM response.");
  }

  // Try direct parse first
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to fence/substring extraction
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // Fall through
    }
  }

  const firstObj = trimmed.indexOf("{");
  const firstArr = trimmed.indexOf("[");
  let start = -1;
  let end = -1;

  if (firstArr !== -1 && (firstObj === -1 || firstArr < firstObj)) {
    start = firstArr;
    end = trimmed.lastIndexOf("]");
  } else if (firstObj !== -1) {
    start = firstObj;
    end = trimmed.lastIndexOf("}");
  }

  if (start !== -1 && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1));
  }

  throw new Error("Could not extract valid JSON from LLM response.");
}
