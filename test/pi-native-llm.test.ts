import assert from "node:assert/strict";
import test from "node:test";
import {
  createPiNativeLlmClient,
  type PiNativeRegistryLike,
} from "../extension/pi-native-llm.ts";
import type { LlmStreamEvent } from "../extension/llm.ts";
import type { ModelConfig } from "../extension/config.ts";

const model: ModelConfig = {
  provider: "openai-compatible",
  baseUrl: "https://opencode.ai/inference/go/openai/v1",
  model: "deepseek-v4.1-flash",
  piProvider: "opencode-go",
};

const prompt = { system: "sys", user: "usr" };

test("returns undefined when the host lacks the native path", () => {
  assert.equal(createPiNativeLlmClient(undefined), undefined);
  assert.equal(createPiNativeLlmClient({}), undefined);
  // find present but no complete → old host, must fall back.
  assert.equal(
    createPiNativeLlmClient({ find: () => ({}) } as unknown as PiNativeRegistryLike),
    undefined,
  );
});

test("resolves the model via piProvider and returns concatenated text parts", async () => {
  let seenContext: unknown;
  let seenOptions: Record<string, unknown> | undefined;
  const registry: PiNativeRegistryLike = {
    find: (provider, modelId) =>
      provider === "opencode-go" && modelId === "deepseek-v4.1-flash"
        ? { id: modelId, provider }
        : undefined,
    complete: async (_model, context, options) => {
      seenContext = context;
      seenOptions = options;
      return {
        stopReason: "stop",
        content: [
          { type: "thinking", thinking: "hidden" },
          { type: "text", text: "hello " },
          { type: "text", text: "world" },
        ],
      };
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "sess-1" });
  assert.ok(client);
  const out = await client.complete(model, prompt);

  assert.equal(out, "hello world");
  const ctx = seenContext as { systemPrompt?: string; messages?: Array<{ role?: string; content?: Array<{ text?: string }> }> };
  assert.equal(ctx.systemPrompt, "sys");
  assert.equal(ctx.messages?.[0]?.role, "user");
  assert.equal(ctx.messages?.[0]?.content?.[0]?.text, "usr");
  assert.equal(seenOptions?.sessionId, "sess-1");
});

test("passes maxTokens, temperature and abort signal through", async () => {
  let seenOptions: Record<string, unknown> | undefined;
  const controller = new AbortController();
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async (_model, _context, options) => {
      seenOptions = options;
      return { stopReason: "stop", content: [{ type: "text", text: "ok" }] };
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  await client.complete(
    { ...model, maxTokens: 2048, temperature: 0.1 },
    prompt,
    controller.signal,
  );

  assert.equal(seenOptions?.maxTokens, 2048);
  assert.equal(seenOptions?.temperature, 0.1);
  assert.equal(seenOptions?.signal, controller.signal);
});

test("streams tokens via streamSimple and emits mapped events", async () => {
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async () => {
      throw new Error("complete must not be used when streaming");
    },
    streamSimple: function () {
      async function* events() {
        yield { type: "thinking_delta", delta: "hmm" };
        yield { type: "text_delta", delta: "par" };
        yield { type: "text_delta", delta: "tial" };
      }
      return {
        [Symbol.asyncIterator]: () => events(),
        result: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: "partial" }],
        }),
      };
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  const events: LlmStreamEvent[] = [];
  const out = await client.complete(model, prompt, undefined, (ev) =>
    events.push(ev),
  );

  assert.equal(out, "partial");
  assert.deepEqual(events, [
    { kind: "thinking", delta: "hmm" },
    { kind: "text", delta: "par" },
    { kind: "text", delta: "tial" },
  ]);
});

test("surfaces provider errors from the assistant message", async () => {
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async () => ({
      stopReason: "error",
      errorMessage: "HTTP 400 MissingSessionID",
      content: [],
    }),
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  await assert.rejects(
    () => client.complete(model, prompt),
    /HTTP 400 MissingSessionID/,
  );
});

test("throws a readable error when the model is not in the catalog", async () => {
  const registry: PiNativeRegistryLike = {
    find: () => undefined,
    getAvailable: () => [{ id: "other-model", provider: "zcode" }],
    complete: async () => ({ stopReason: "stop", content: [] }),
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  await assert.rejects(
    () => client.complete(model, prompt),
    /was not found in pi's model registry/,
  );
});

test("falls back to a catalog scan by model id without piProvider", async () => {
  let seenProvider: string | undefined;
  const registry: PiNativeRegistryLike = {
    find: (provider, modelId) => {
      seenProvider = provider;
      return modelId === "deepseek-v4.1-flash" ? { id: modelId } : undefined;
    },
    getAvailable: () => [{ id: "DeepSeek-V4.1-Flash", provider: "legacy-provider" }],
    complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: "x" }] }),
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  const { piProvider: _omit, ...noPiProvider } = model;
  const out = await client.complete(noPiProvider, prompt);

  assert.equal(out, "x");
  assert.equal(seenProvider, "legacy-provider");
});

test("generates a stable session id per client when none is given", async () => {
  const ids: unknown[] = [];
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async (_model, _context, options) => {
      ids.push(options?.sessionId);
      return { stopReason: "stop", content: [{ type: "text", text: "ok" }] };
    },
  };

  const client = createPiNativeLlmClient(registry);
  assert.ok(client);
  await client.complete(model, prompt);
  await client.complete(model, prompt);

  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.match(String(ids[0]), /^[0-9a-f-]{36}$/);
});