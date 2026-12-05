import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import {
  createPiNativeLlmClient,
  type PiNativeRegistryLike,
} from "../extension/pi-native-llm.ts";
import { createFetchLlmClient, type LlmStreamEvent } from "../extension/llm.ts";
import { createPiAuthResolver } from "../extension/pi-types.ts";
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
  // The signal is a deadline+caller composite, not the caller's own instance;
  // what matters is that caller cancellation propagates into it.
  const passedSignal = seenOptions?.signal as AbortSignal | undefined;
  assert.ok(passedSignal instanceof AbortSignal);
  controller.abort();
  assert.ok(passedSignal?.aborted, "caller abort must propagate");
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

test("routes a virtual model without a token callback", async () => {
  const virtual = { ...model, model: "virtual-test" };
  const virtualEntry = { id: virtual.model, api: "pi-virtual", baseUrl: "pi-virtual://route" };
  let routed = 0;
  const registry: PiNativeRegistryLike = {
    find: () => virtualEntry,
    complete: async () => { throw new Error("must be routed before streaming"); },
    streamSimple: (selected) => {
      assert.equal(selected, virtualEntry);
      routed++;
      return {
        async *[Symbol.asyncIterator]() { throw new Error("no token callback was requested"); },
        result: async () => ({ content: [{ type: "text", text: "routed result" }] }),
      };
    },
  };
  const client = createPiNativeLlmClient(registry)!;
  assert.equal(await client.complete(virtual, prompt), "routed result");
  await assert.rejects(() => client.complete({ ...virtual, apiKey: "fixture-key" }, prompt), /baseUrl.*\/retro setup/);
  assert.equal(routed, 1);
});

test("fetch and native use identical sampling defaults and keep explicit overrides", async () => {
  const nativeOptions: unknown[] = [];
  const fetchOptions: unknown[] = [];
  const native = createPiNativeLlmClient({
    find: () => ({ baseUrl: `${model.baseUrl}/` }),
    complete: async (_model, _context, opts) => {
      nativeOptions.push([opts?.maxTokens, opts?.temperature]);
      return { content: [{ type: "text", text: "native" }] };
    },
  })!;
  const fallback = createFetchLlmClient(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    fetchOptions.push([body.max_tokens, body.temperature]);
    return Response.json({ choices: [{ message: { content: "fetch" } }] });
  });
  for (const config of [model, { ...model, maxTokens: 512, temperature: 0 }]) {
    await native.complete(config, prompt);
    await fallback.complete(config, prompt);
  }
  assert.deepEqual(fetchOptions, [[16_384, 0.2], [512, 0]]);
  assert.deepEqual(nativeOptions, fetchOptions);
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

test("falls back to a catalog scan by model id and base url without piProvider", async () => {
  let seenProvider: string | undefined;
  let seenModelId: string | undefined;
  const registry: PiNativeRegistryLike = {
    find: (provider, modelId) => {
      seenProvider = provider;
      seenModelId = modelId;
      return modelId === "DeepSeek-V4.1-Flash" ? { id: modelId } : undefined;
    },
    getAvailable: () => [
      { id: "DeepSeek-V4.1-Flash", provider: "legacy-provider", baseUrl: model.baseUrl },
    ],
    complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: "x" }] }),
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  const { piProvider: _omit, ...noPiProvider } = model;
  const out = await client.complete(noPiProvider, prompt);

  assert.equal(out, "x");
  // The catalog entry's canonical id spelling is used for find, not the config's.
  assert.equal(seenProvider, "legacy-provider");
  assert.equal(seenModelId, "DeepSeek-V4.1-Flash");
});

test("manual baseUrl model without a catalog entry uses the fallback transport", async () => {
  // Regression (review blocker): manual endpoints live outside pi's catalog;
  // with a native-capable host they must still reach their configured URL.
  const registry: PiNativeRegistryLike = {
    find: () => undefined,
    getAvailable: () => [{ id: "other", provider: "other" }],
    complete: async () => {
      throw new Error("registry.complete must not be used for manual endpoints");
    },
  };
  let fallbackCalls = 0;
  const fallback = {
    complete: async () => {
      fallbackCalls++;
      return "from-fetch";
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s", fallback });
  assert.ok(client);
  const out = await client.complete(model, prompt);

  assert.equal(out, "from-fetch");
  assert.equal(fallbackCalls, 1);
});

test("a pinned catalog model with a different configured URL sends only to that URL", async () => {
  let nativeCalls = 0;
  let registryAuthCalls = 0;
  const requests: unknown[] = [];
  const registry = {
    find: (provider: string, id: string) => provider === model.piProvider && id === model.model
      ? { provider, id, baseUrl: model.baseUrl } : undefined,
    getApiKeyAndHeaders: async () => {
      registryAuthCalls++;
      return { ok: true, baseUrl: model.baseUrl, headers: { "X-Registry-Only": "secret" } };
    },
    complete: async () => { nativeCalls++; return { content: [] }; },
  };
  const fallback = createFetchLlmClient(async (url, init) => {
    requests.push([String(url), init?.headers]);
    return Response.json({ choices: [{ message: { content: "local" } }] });
  }, createPiAuthResolver(registry));
  const configured = { ...model, baseUrl: "http://localhost:1234/v1/", apiKey: "fixture-key" };
  const client = createPiNativeLlmClient(registry, { fallback })!;
  assert.equal(await client.complete(configured, prompt), "local");
  assert.equal(nativeCalls, 0);
  assert.equal(registryAuthCalls, 0);
  assert.deepEqual(requests, [["http://localhost:1234/v1/chat/completions", {
    "Content-Type": "application/json", Authorization: "Bearer fixture-key",
  }]]);
  await assert.rejects(() => createPiNativeLlmClient(registry)!.complete(configured, prompt), /baseUrl.*\/retro setup/);
});

test("real fetch fallback does not attach registry auth without a verified endpoint", async () => {
  const received: Array<{ url: string | undefined; authorization: unknown; registryHeader: unknown }> = [];
  const server = createServer((req, res) => {
    received.push({ url: req.url, authorization: req.headers.authorization, registryHeader: req.headers["x-registry-only"] });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "local" } }] }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const configured = { ...model, baseUrl: `http://127.0.0.1:${address.port}/v1` };
    for (const [entry, authBaseUrl] of [
      [undefined, undefined],
      [{ id: model.model }, undefined],
      [{ id: "wrong-model", baseUrl: configured.baseUrl }, undefined],
      [{ id: model.model, baseUrl: model.baseUrl }, undefined],
      [{ id: model.model, baseUrl: configured.baseUrl }, `${configured.baseUrl}/other`],
      [{ id: model.model, baseUrl: configured.baseUrl }, configured.baseUrl],
    ] as const) {
      let providerLookups = 0;
      let modelLookups = 0;
      const registry = {
        find: () => entry,
        getApiKeyForProvider: async () => { providerLookups++; return "fake-provider-key"; },
        getApiKeyAndHeaders: async () => {
          modelLookups++;
          return { ok: true, apiKey: "fake-model-key", headers: { "X-Registry-Only": "fixture" }, baseUrl: authBaseUrl };
        },
      };
      const fallback = createFetchLlmClient(fetch, createPiAuthResolver(registry));
      // A pinned catalog miss takes the same fallback path as a native-capable host.
      const client = entry ? fallback : createPiNativeLlmClient({
        ...registry, complete: async () => { throw new Error("catalog miss must not reach native dispatch"); },
      }, { fallback })!;
      assert.equal(await client.complete(configured, prompt), "local");
      const verified = authBaseUrl === configured.baseUrl;
      assert.deepEqual(received.pop(), {
        url: "/v1/chat/completions",
        authorization: verified ? "Bearer fake-model-key" : undefined,
        registryHeader: verified ? "fixture" : undefined,
      });
      assert.equal(providerLookups, 0);
      assert.equal(modelLookups, authBaseUrl === undefined ? 0 : 1);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }
});

test("a pinned provider miss never dispatches to another provider with the same id", async () => {
  // Regression (review blocker): a same-id model under a DIFFERENT provider
  // in the catalog must not receive a request pinned to piProvider.
  let fallbackCalls = 0;
  const registry: PiNativeRegistryLike = {
    find: (provider) =>
      provider === "some-other-provider" ? { id: "deepseek-v4.1-flash" } : undefined,
    getAvailable: () => [
      { id: "deepseek-v4.1-flash", provider: "some-other-provider", baseUrl: model.baseUrl },
    ],
    complete: async () => {
      throw new Error("must not dispatch to the wrong provider");
    },
  };
  const client = createPiNativeLlmClient(registry, {
    sessionId: "s",
    fallback: { complete: async () => { fallbackCalls++; return "fb"; } },
  });
  assert.ok(client);
  const out = await client.complete(model, prompt);

  assert.equal(out, "fb");
  assert.equal(fallbackCalls, 1);
});

test("explicit apiKey and apiKeyEnv take precedence over registry credentials", async () => {
  let seenOptions: Record<string, unknown> | undefined;
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async (_model, _context, options) => {
      seenOptions = options;
      return { stopReason: "stop", content: [{ type: "text", text: "ok" }] };
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  await client.complete({ ...model, apiKey: "sk-explicit-1" }, prompt);
  assert.equal(seenOptions?.apiKey, "sk-explicit-1");

  process.env.PI_RETRO_TEST_KEY = "sk-from-env";
  try {
    await client.complete({ ...model, apiKeyEnv: "PI_RETRO_TEST_KEY" }, prompt);
    assert.equal(seenOptions?.apiKey, "sk-from-env");
  } finally {
    delete process.env.PI_RETRO_TEST_KEY;
  }
});

test("native calls abort at the configured deadline and on caller cancellation", async () => {
  const seenSignals: Array<AbortSignal | undefined> = [];
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async (_model, _context, options) => {
      const sig = options?.signal as AbortSignal | undefined;
      seenSignals.push(sig);
      await new Promise((_, reject) => {
        sig?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return { stopReason: "stop", content: [] };
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);

  // Configured deadline fires even without caller cancellation.
  // Keep the event loop alive until the deadline: AbortSignal.timeout's
  // timer is unref'd and would not by itself.
  const keepAlive = setTimeout(() => {}, 5_000);
  try {
    await assert.rejects(
      () => client.complete({ ...model, timeoutMs: 50 }, prompt),
      /aborted/,
    );
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(seenSignals[0]?.aborted, "deadline signal must be aborted");

  // Caller cancellation is honored.
  const controller = new AbortController();
  const pending = client.complete({ ...model, timeoutMs: 60_000 }, prompt, controller.signal);
  controller.abort();
  await assert.rejects(() => pending, /aborted/);
});

test("provider error messages are scrubbed of credentials", async () => {
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async () => ({
      stopReason: "error",
      errorMessage: "HTTP 401 invalid key: Bearer sk-super-secret-value-123456",
      content: [],
    }),
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  await assert.rejects(
    () => client.complete(model, prompt),
    (err: Error) => {
      assert.ok(!err.message.includes("sk-super-secret-value-123456"), "key leaked");
      assert.ok(err.message.includes("[REDACTED_TOKEN]"), "not scrubbed");
      return true;
    },
  );
});

test("user messages carry a timestamp (pi-ai UserMessage shape)", async () => {
  let seenContext: unknown;
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async (_model, context) => {
      seenContext = context;
      return { stopReason: "stop", content: [{ type: "text", text: "ok" }] };
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  await client.complete(model, prompt);

  const ctx = seenContext as { messages?: Array<{ role?: string; timestamp?: number }> };
  assert.equal(typeof ctx.messages?.[0]?.timestamp, "number");
});

test("opaque explicit credentials echoed in provider errors are redacted", async () => {
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async () => ({
      stopReason: "error",
      errorMessage: "HTTP 401: key 'sk-opaque-9f8e7d6c5b4a' rejected",
      content: [],
    }),
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  // Configured via apiKey — pattern rules in scrubSecrets do not catch it.
  await assert.rejects(
    () => client.complete({ ...model, apiKey: "sk-opaque-9f8e7d6c5b4a" }, prompt),
    (err: Error) => {
      assert.ok(!err.message.includes("sk-opaque-9f8e7d6c5b4a"), "key leaked");
      assert.ok(err.message.includes("[REDACTED_API_KEY]"), "not redacted");
      return true;
    },
  );
  // Configured via apiKeyEnv — same redaction.
  process.env.PI_RETRO_TEST_ENV_KEY = "sk-opaque-9f8e7d6c5b4a";
  try {
    await assert.rejects(
      () => client.complete({ ...model, apiKeyEnv: "PI_RETRO_TEST_ENV_KEY" }, prompt),
      (err: Error) => !err.message.includes("sk-opaque-9f8e7d6c5b4a"),
    );
  } finally {
    delete process.env.PI_RETRO_TEST_ENV_KEY;
  }
});

test("registry rejections are scrubbed on both complete and streaming paths", async () => {
  // The configured opaque key is echoed by the gateway as plain text; the
  // explicit redaction in scrubText must catch it on thrown rejections too.
  const rejection = () => {
    throw new Error("gateway rejected the request for key sk-live-abc123456789");
  };
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: rejection,
    streamSimple: function () {
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: true as const, value: undefined as never }),
        }),
        result: async () => rejection(),
      };
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  const withKey = { ...model, apiKey: "sk-live-abc123456789" };

  // Legacy registry.complete rejection when streamSimple is unavailable.
  const legacyClient = createPiNativeLlmClient({ ...registry, streamSimple: undefined })!;
  await assert.rejects(
    () => legacyClient.complete(withKey, prompt),
    (err: Error) => {
      assert.ok(!err.message.includes("sk-live-abc123456789"), "key leaked (complete)");
      assert.ok(err.message.includes("[REDACTED_API_KEY]"), "not redacted (complete)");
      assert.ok(err.message.includes("LLM request failed"), "prefix lost");
      return true;
    },
  );

  // Streaming rejection (stream.result() rejects).
  await assert.rejects(
    () => client.complete(withKey, prompt, undefined, () => {}),
    (err: Error) => {
      assert.ok(!err.message.includes("sk-live-abc123456789"), "key leaked (stream)");
      assert.ok(err.message.includes("[REDACTED_API_KEY]"), "not redacted (stream)");
      return true;
    },
  );
});

test("manual endpoint without piProvider also uses the fallback transport", async () => {
  const registry: PiNativeRegistryLike = {
    find: () => undefined,
    getAvailable: () => [],
    complete: async () => {
      throw new Error("registry.complete must not be used");
    },
  };
  let fallbackCalls = 0;
  const client = createPiNativeLlmClient(registry, {
    sessionId: "s",
    fallback: { complete: async () => { fallbackCalls++; return "fb"; } },
  });
  assert.ok(client);
  const { piProvider: _omit, ...noPiProvider } = model;
  const out = await client.complete(noPiProvider, prompt);

  assert.equal(out, "fb");
  assert.equal(fallbackCalls, 1);
});

test("legacy scan skips a same-id catalog entry with a mismatched baseUrl", async () => {
  let fallbackCalls = 0;
  const registry: PiNativeRegistryLike = {
    find: () => {
      throw new Error("must not resolve via the wrong-baseUrl entry");
    },
    getAvailable: () => [
      { id: "deepseek-v4.1-flash", provider: "decoy-provider", baseUrl: "https://example.invalid/v1" },
    ],
    complete: async () => ({ stopReason: "stop", content: [] }),
  };
  const client = createPiNativeLlmClient(registry, {
    sessionId: "s",
    fallback: { complete: async () => { fallbackCalls++; return "fb"; } },
  });
  assert.ok(client);
  const { piProvider: _omit, ...noPiProvider } = model;
  const out = await client.complete(noPiProvider, prompt);

  assert.equal(out, "fb");
  assert.equal(fallbackCalls, 1);
});

test("legacy native lookup preserves the configured endpoint if find disagrees with the scan", async () => {
  const { piProvider: _omit, ...legacy } = model;
  const configured = { ...legacy, apiKey: "fixture-key" };
  const registry = {
    find: () => ({ id: model.model, baseUrl: "https://different.example/v1" }),
    getAvailable: () => [{ id: model.model, provider: model.piProvider, baseUrl: model.baseUrl }],
    complete: async () => { assert.fail("native dispatch would redirect the explicit key"); },
  };
  const client = createPiNativeLlmClient(registry, { fallback: {
    async complete(config) {
      assert.deepEqual(config, configured);
      return "configured endpoint";
    },
  } })!;
  assert.equal(await client.complete(configured, prompt), "configured endpoint");
  await assert.rejects(() => createPiNativeLlmClient(registry)!.complete(configured, prompt), /baseUrl.*\/retro setup/);
});

test("key rotated mid-flight is still redacted (dispatch-time snapshot)", async () => {
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async () => {
      // The env var rotates while the request is pending; the key that was
      // actually SENT must not leak even though resolveApiKey now differs.
      process.env.PI_RETRO_ROTATE = "rotated-other-opaque";
      return {
        stopReason: "error",
        // No `sk-` prefix: scrubSecrets' pattern rules must NOT mask this,
        // so the test only passes when the dispatch-time snapshot redacts it.
        errorMessage: "401: key dispatch-original-opaque rejected",
        content: [],
      };
    },
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  process.env.PI_RETRO_ROTATE = "dispatch-original-opaque";
  try {
    await assert.rejects(
      () => client.complete({ ...model, apiKeyEnv: "PI_RETRO_ROTATE" }, prompt),
      (err: Error) => {
        assert.ok(!err.message.includes("dispatch-original-opaque"), "dispatch-time key leaked");
        assert.ok(err.message.includes("[REDACTED_API_KEY]"), "not redacted");
        return true;
      },
    );
  } finally {
    delete process.env.PI_RETRO_ROTATE;
  }
});

test("key containing a home-path fragment is redacted before pattern rules run", async () => {
  const key = "sk-/home/user/x7y8z9";
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async () => ({
      stopReason: "error",
      errorMessage: `401: key '${key}' rejected`,
      content: [],
    }),
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  await assert.rejects(
    () => client.complete({ ...model, apiKey: key }, prompt),
    (err: Error) => {
      assert.ok(!err.message.includes("x7y8z9"), "key tail fragment survived");
      assert.ok(!err.message.includes("sk-/home"), "key head fragment survived");
      assert.ok(err.message.includes("[REDACTED_API_KEY]"), "not redacted");
      return true;
    },
  );
});

test("aborted results reject instead of returning partial text", async () => {
  const registry: PiNativeRegistryLike = {
    find: () => ({}),
    complete: async () => ({
      stopReason: "aborted",
      content: [{ type: "text", text: "partial" }],
    }),
  };

  const client = createPiNativeLlmClient(registry, { sessionId: "s" });
  assert.ok(client);
  await assert.rejects(() => client.complete(model, prompt), /aborted/);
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