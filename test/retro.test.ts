import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadState, validateConfig, type ModelConfig, type RetroConfig } from "../extension/config.ts";
import { getRecentCommits } from "../extension/git.ts";
import piRetroExtension, {
  createPiAuthResolver,
  formatRetroStatus,
  handleConfigureTool,
  handleRetroCommand,
  inputWithDefault,
  type PiCommandContext,
  type PiExtensionAPI,
} from "../extension/index.ts";
import { createFetchLlmClient, extractJson, type LlmClient, type LlmPrompt } from "../extension/llm.ts";
import { estimateHistoricalSavings, runRetro, loadCheckpoint, saveCheckpoint, type RetroProgress } from "../extension/retro.ts";
import { ensureSymlink, modelConfigFromRegistry, setupHarnessRepo } from "../extension/setup.ts";

function setupFixture(): {
  rootDir: string;
  harnessRepo: string;
  sessionsDir: string;
  stateFile: string;
  configPath: string;
  config: RetroConfig;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-e2e-"));
  const harnessRepo = path.join(rootDir, "harness");
  const sessionsDir = path.join(rootDir, "sessions");
  const stateFile = path.join(rootDir, "state.json");
  const configPath = path.join(rootDir, "pi-retro.json");

  fs.mkdirSync(path.join(harnessRepo, "skills"), { recursive: true });
  fs.mkdirSync(path.join(harnessRepo, "prompts"), { recursive: true });
  fs.writeFileSync(path.join(harnessRepo, "AGENTS.md"), "# Harness\n\nBe concise.\n", "utf8");
  fs.writeFileSync(path.join(harnessRepo, "DECISIONS.md"), "# Rejected Proposals\n", "utf8");

  execFileSync("git", ["init", "-b", "main"], { cwd: harnessRepo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "pi-retro-test"], { cwd: harnessRepo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: harnessRepo, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: harnessRepo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "chore: init harness"], { cwd: harnessRepo, stdio: "ignore" });

  // Create a Pi v3 session with friction
  const projDir = path.join(sessionsDir, "my-project");
  fs.mkdirSync(projDir, { recursive: true });
  const sessionLines = [
    { type: "session", version: 3, id: "sess-abc", cwd: "/home/dev/app", timestamp: "2026-11-24T11:00:00Z" },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: "Run tests for parser" } },
    { type: "message", id: "2", parentId: "1", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", id: "3", parentId: "2", message: { role: "toolResult", toolName: "bash", isError: true, content: "timeout running full suite" } },
    { type: "message", id: "4", parentId: "3", message: { role: "user", content: "No, don't run the full suite! Run targeted tests first." } },
  ];
  fs.writeFileSync(
    path.join(projDir, "sess-abc.jsonl"),
    sessionLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8",
  );

  const rawConfig = {
    harnessRepo,
    sessionsDir,
    stateFile,
    proposer: {
      provider: "openai-compatible" as const,
      baseUrl: "http://localhost:1234/v1",
      model: "proposer-model-a",
    },
    judge: {
      provider: "anthropic" as const,
      baseUrl: "https://api.anthropic.com",
      model: "judge-model-b",
    },
    maxProposalsPerRun: 3,
    maxExcerptChars: 500,
  };

  fs.writeFileSync(configPath, JSON.stringify(rawConfig, null, 2), "utf8");
  const config = validateConfig(rawConfig);

  return { rootDir, harnessRepo, sessionsDir, stateFile, configPath, config };
}

test("validateConfig accepts identical proposer and judge models and rejects invalid timeoutMs", () => {
  const cfg = validateConfig({
    harnessRepo: "/tmp/h",
    sessionsDir: "/tmp/s",
    stateFile: "/tmp/st.json",
    proposer: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "same-model" },
    judge: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "same-model" },
  });
  assert.equal(cfg.proposer.model, "same-model");
  assert.equal(cfg.judge.model, "same-model");

  assert.throws(
    () =>
      validateConfig({
        harnessRepo: "/tmp/h",
        sessionsDir: "/tmp/s",
        stateFile: "/tmp/st.json",
        proposer: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m1", timeoutMs: 500 },
        judge: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m2" },
      }),
    /timeoutMs/,
  );
});

test("validateConfig defaults harnessRepo next to the config file", () => {
  const base = {
    sessionsDir: "/tmp/s",
    stateFile: "/tmp/st.json",
    proposer: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m1" },
    judge: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m1" },
  };

  const withPath = validateConfig(base, "/tmp/cfg/pi-retro.json");
  assert.equal(withPath.harnessRepo, path.resolve("/tmp/cfg/pi-retro-harness"));

  const withoutPath = validateConfig(base);
  assert.equal(
    withoutPath.harnessRepo,
    path.join(os.homedir(), ".pi", "agent", "pi-retro-harness"),
  );

  const explicit = validateConfig({ ...base, harnessRepo: "/tmp/custom-harness" }, "/tmp/cfg/pi-retro.json");
  assert.equal(explicit.harnessRepo, path.resolve("/tmp/custom-harness"));
});

test("runRetro refuses dirty harness working tree on real run, but allows dry-run", async () => {
  const fx = setupFixture();
  try {
    fs.writeFileSync(path.join(fx.harnessRepo, "AGENTS.md"), "# Uncommitted manual edit\n", "utf8");
    const noopLlm: LlmClient = {
      async complete() {
        return "[]";
      },
    };

    await assert.rejects(
      () => runRetro(fx.config, { dryRun: false, llm: noopLlm }),
      /uncommitted changes/,
    );

    const dry = await runRetro(fx.config, { dryRun: true, llm: noopLlm });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.proposalsReceived, 0);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("runRetro end-to-end: adopts valid proposal, logs rejection, blocks unsafe path, and handles fail-closed judge", async () => {
  const fx = setupFixture();
  try {
    const seenPrompts: Array<{ model: string; prompt: LlmPrompt }> = [];

    const mockLlm: LlmClient = {
      async complete(model: ModelConfig, prompt: LlmPrompt): Promise<string> {
        seenPrompts.push({ model: model.model, prompt });

        if (model.model === "proposer-model-a") {
          return JSON.stringify([
            {
              id: "targeted-tests",
              action: "update",
              path: "AGENTS.md",
              title: "Run targeted tests before full suite",
              rationale: "Prevents slow timeouts when iterating on one module.",
              evidence: ["session sess-abc: user corrected agent for running full suite"],
              historyCheck: "No conflicting commits or rejections.",
              content: "# Harness\n\nBe concise.\n- Run targeted tests before full suite.\n",
            },
            {
              id: "bloated-rule",
              action: "add",
              path: "skills/bloated.md",
              title: "Add 200-line checklist",
              rationale: "Maybe useful",
              evidence: ["session sess-abc: timeout"],
              historyCheck: "None",
              content: "# Huge checklist\n",
            },
            {
              id: "escape-attempt",
              action: "update",
              path: "../extension/index.ts",
              title: "Self-edit extension",
              rationale: "Bad",
              evidence: ["none"],
              historyCheck: "none",
              content: "// pwned",
            },
          ]);
        }

        // Judge model
        if (prompt.user.includes("targeted-tests")) {
          return JSON.stringify({
            verdict: "adopt",
            reason: "Directly supported by session friction, concise and general.",
            oscillationRisk: "none",
          });
        }
        if (prompt.user.includes("bloated-rule")) {
          return JSON.stringify({
            verdict: "reject",
            reason: "Adds unnecessary bloat without recurring evidence.",
            oscillationRisk: "low",
          });
        }
        return "NOT VALID JSON";
      },
    };

    // Dry-run first: should not commit or write state
    const dryResult = await runRetro(fx.config, { dryRun: true, llm: mockLlm });
    assert.equal(dryResult.dryRun, true);
    assert.equal(dryResult.adopted.length, 1);
    assert.equal(dryResult.adopted[0]?.sha, null);
    assert.equal(dryResult.rejected.length, 1);
    assert.equal(dryResult.skipped.length, 1); // escape-attempt blocked before Judge
    assert.equal(getRecentCommits(fx.harnessRepo, 10).length, 1); // still only init commit
    assert.equal(loadState(fx.stateFile).lastRunIso, null);

    // Real run
    const result = await runRetro(fx.config, {
      dryRun: false,
      llm: mockLlm,
      nowIso: "2026-11-24T13:00:00Z",
    });

    assert.equal(result.sessionsScanned, 1);
    assert.equal(result.adopted.length, 1);
    assert.ok(result.adopted[0]?.sha);
    assert.equal(result.rejected.length, 1);
    assert.ok(result.rejected[0]?.decisionSha);
    assert.equal(result.skipped.length, 1);
    assert.ok(result.skipped[0]?.reason.includes("Unsafe path"));

    // Verify atomic commits: init + adopt + reject = 3 commits
    const commits = getRecentCommits(fx.harnessRepo, 10);
    assert.equal(commits.length, 3);
    assert.ok(commits[0]?.subject.startsWith("retro(reject): record rejected proposal bloated-rule"));
    assert.ok(commits[1]?.subject === "retro(update): Run targeted tests before full suite");

    // Verify AGENTS.md updated and DECISIONS.md logged rejection
    const agentsMd = fs.readFileSync(path.join(fx.harnessRepo, "AGENTS.md"), "utf8");
    assert.ok(agentsMd.includes("Run targeted tests before full suite."));
    const decisionsMd = fs.readFileSync(path.join(fx.harnessRepo, "DECISIONS.md"), "utf8");
    assert.ok(decisionsMd.includes("Add 200-line checklist"));
    assert.ok(decisionsMd.includes("Adds unnecessary bloat"));

    // Verify state cursor updated and second run scans 0 new sessions
    assert.equal(loadState(fx.stateFile).lastRunIso, "2026-11-24T13:00:00Z");
    const secondRun = await runRetro(fx.config, { llm: mockLlm });
    assert.equal(secondRun.sessionsScanned, 0);

    // Verify both proposer and judge saw full git history and DECISIONS.md
    assert.ok(seenPrompts.some((p) => p.model === "proposer-model-a" && p.prompt.user.includes("chore: init harness")));
    assert.ok(seenPrompts.some((p) => p.model === "judge-model-b" && p.prompt.user.includes("chore: init harness")));
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("runRetro fails closed when Judge throws network error or returns malformed JSON", async () => {
  const fx = setupFixture();
  try {
    const failingJudgeLlm: LlmClient = {
      async complete(model: ModelConfig): Promise<string> {
        if (model.model === "proposer-model-a") {
          return JSON.stringify([
            {
              id: "p1",
              action: "update",
              path: "AGENTS.md",
              title: "Change 1",
              rationale: "R1",
              evidence: ["e1"],
              historyCheck: "ok",
              content: "# Changed 1\n",
            },
            {
              id: "p2",
              action: "update",
              path: "AGENTS.md",
              title: "Change 2",
              rationale: "R2",
              evidence: ["e2"],
              historyCheck: "ok",
              content: "# Changed 2\n",
            },
          ]);
        }
        // First judge call returns malformed JSON, second throws network error
        if (callCount++ === 0) {
          return "I think maybe adopt?";
        }
        throw new Error("ECONNREFUSED");
      },
    };
    let callCount = 0;

    const result = await runRetro(fx.config, { llm: failingJudgeLlm });
    assert.equal(result.adopted.length, 0);
    assert.equal(result.rejected.length, 0);
    assert.equal(result.skipped.length, 2);
    assert.equal(getRecentCommits(fx.harnessRepo, 10).length, 1); // unchanged
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("createFetchLlmClient supports openai-compatible and anthropic endpoints", async () => {
  const requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    requests.push({
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? "{}")),
    });

    if (url.includes("/chat/completions")) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "openai-ok" } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ content: [{ type: "text", text: "anthropic-ok" }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const client = createFetchLlmClient(fakeFetch);

  const openAiReply = await client.complete(
    { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "qwen", apiKey: "k1" },
    { system: "sys", user: "usr" },
  );
  assert.equal(openAiReply, "openai-ok");
  assert.equal(requests[0]?.url, "http://localhost:1234/v1/chat/completions");
  assert.equal(requests[0]?.headers.Authorization, "Bearer k1");

  const anthropicReply = await client.complete(
    { provider: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude", apiKey: "k2" },
    { system: "sys", user: "usr" },
  );
  assert.equal(anthropicReply, "anthropic-ok");
  assert.equal(requests[1]?.url, "https://api.anthropic.com/v1/messages");
  assert.equal(requests[1]?.headers["x-api-key"], "k2");
});

test("createFetchLlmClient uses pi-resolved auth and lets explicit config keys win", async () => {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const client = createFetchLlmClient(fakeFetch, async () => ({
    apiKey: "pi-resolved-test-key",
    headers: { "X-Plan": "token" },
    baseUrl: "http://pi-host/v1",
  }));

  await client.complete(
    { provider: "openai-compatible", baseUrl: "http://stale-config/v1", model: "m" },
    { system: "s", user: "u" },
  );
  assert.equal(requests[0]?.url, "http://pi-host/v1/chat/completions");
  assert.equal(requests[0]?.headers.Authorization, "Bearer pi-resolved-test-key");
  assert.equal(requests[0]?.headers["X-Plan"], "token");

  await client.complete(
    { provider: "openai-compatible", baseUrl: "http://pi-host/v1", model: "m", apiKey: "explicit" },
    { system: "s", user: "u" },
  );
  assert.equal(requests[1]?.headers.Authorization, "Bearer explicit");
});

test("createPiAuthResolver resolves pi provider credentials, matches legacy configs, fails clearly", async () => {
  const registry = {
    getAvailable: () => [
      { provider: "qwen-token-plan", id: "qwen4-max-preview", baseUrl: "https://qwen.example/v1" },
    ],
    find: (provider: string, modelId: string) =>
      provider === "qwen-token-plan" && modelId === "qwen4-max-preview" ? { provider, id: modelId } : undefined,
    getApiKeyAndHeaders: async () => ({
      ok: true,
      apiKey: "resolved-test-key",
      headers: { "X-Plan": "token" },
      baseUrl: "https://qwen.example/v1",
    }),
    getApiKeyForProvider: async (provider: string) =>
      provider === "qwen-token-plan" ? "resolved-test-key" : undefined,
  };
  const resolver = createPiAuthResolver(registry)!;

  const base = { provider: "openai-compatible" as const, baseUrl: "https://qwen.example/v1", model: "qwen4-max-preview" };
  const withId = await resolver({ ...base, piProvider: "qwen-token-plan" });
  assert.equal(withId?.apiKey, "resolved-test-key");

  // Legacy config without piProvider: matched via registry id + baseUrl
  const legacy = await resolver(base);
  assert.equal(legacy?.apiKey, "resolved-test-key");

  // Unknown model: no auth resolved
  assert.equal(await resolver({ ...base, model: "other" }), undefined);

  // Broken pi auth without explicit config credentials: clear error
  const broken = createPiAuthResolver({
    ...registry,
    getApiKeyAndHeaders: async () => ({ ok: false, error: "no credentials stored" }),
  })!;
  await assert.rejects(() => broken(base), /No pi credentials for provider "qwen-token-plan"/);

  // Explicit config key present: fall through instead of failing
  const fallback = await broken({ ...base, apiKey: "explicit" });
  assert.equal(fallback, undefined);

  assert.equal(createPiAuthResolver(undefined), undefined);
  assert.equal(createPiAuthResolver({}), undefined);
});

test("modelConfigFromRegistry keeps the pi provider id for credential resolution", () => {
  const cfg = modelConfigFromRegistry({
    provider: "qwen-token-plan",
    id: "qwen4-max-preview",
    baseUrl: "https://qwen.example/v1",
  });
  assert.equal(cfg.piProvider, "qwen-token-plan");
  assert.equal(cfg.provider, "openai-compatible");
  assert.equal(cfg.baseUrl, "https://qwen.example/v1");
  assert.equal(cfg.model, "qwen4-max-preview");
});

test("runRetro emits progress phases with steps and measured call durations", async () => {
  const fx = setupFixture();
  try {
    const events: RetroProgress[] = [];
    const llm: LlmClient = { async complete() { return "[]"; } };
    await runRetro(fx.config, { dryRun: true, llm, onProgress: (p) => events.push(p) });
    assert.deepEqual(events.map((e) => e.phase), ["collect", "history", "propose", "apply"]);
    assert.equal(events[2]?.step, 1);
    assert.equal(events[2]?.totalSteps, 2 + fx.config.maxProposalsPerRun);
    assert.equal(events[2]?.timeoutMs, 120000);
    assert.equal(events[3]?.remainingCalls, 0);
    assert.ok(events[3]?.avgCallMs !== undefined);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("formatRetroStatus shows step, elapsed, and ETA or timeout cap", () => {
  const base: RetroProgress = { phase: "judge", label: "judging 1/2", step: 2, totalSteps: 4, remainingCalls: 2 };
  assert.equal(formatRetroStatus(base, 5000), "retro 2/4 · judging 1/2 · 5s");
  assert.equal(
    formatRetroStatus({ ...base, timeoutMs: 120000 }, 5000),
    "retro 2/4 · judging 1/2 · 5s · max 120s/call",
  );
  assert.equal(
    formatRetroStatus({ ...base, avgCallMs: 30000 }, 5000),
    "retro 2/4 · judging 1/2 · 5s · ~55s left",
  );
  assert.equal(
    formatRetroStatus({ ...base, remainingCalls: 0, avgCallMs: 30000 }, 5000),
    "retro 2/4 · judging 1/2 · 5s",
  );
});

test("extractJson tolerates trailing commas, comments, and prose around JSON", () => {
  assert.deepEqual(extractJson('[{"a":1,},]'), [{ a: 1 }]);
  assert.deepEqual(extractJson('{"a":1, // note\n "b":2}'), { a: 1, b: 2 });
  assert.deepEqual(extractJson('{"a":1 /* block */, "b":2}'), { a: 1, b: 2 });
  assert.deepEqual(extractJson('Sure! Here you go: [{"a":1}] — hope that helps.'), [{ a: 1 }]);
  assert.deepEqual(extractJson('```json\n[{"a":1}]\n```'), [{ a: 1 }]);
  // Strings containing // or commas are untouched
  assert.deepEqual(extractJson('{"url":"http://x/y","s":"a, b"}'), { url: "http://x/y", s: "a, b" });
});

test("extractJson failure is descriptive and scrubs secrets in the snippet", () => {
  const broken = '{"title": "unterminated';
  assert.throws(() => extractJson(broken), /Could not parse LLM JSON/);

  const withSecret = `Bearer abcdefghijklmnop12345678 ${broken}`;
  try {
    extractJson(withSecret);
    assert.fail("expected throw");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    assert.match(msg, /Near:/);
    assert.ok(!msg.includes("abcdefghijklmnop12345678"));
    assert.match(msg, /REDACTED/);
  }
});

test("runRetro retries proposer once on invalid JSON and succeeds", async () => {
  const fx = setupFixture();
  try {
    let calls = 0;
    const llm: LlmClient = {
      async complete() {
        calls++;
        return calls === 1 ? '[{"id": "x", "action": "add", "title": "unterminated' : "[]";
      },
    };
    const result = await runRetro(fx.config, { dryRun: true, llm });
    assert.equal(calls, 2);
    assert.equal(result.proposalsReceived, 0);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("runRetro fails with a descriptive error when proposer JSON stays invalid", async () => {
  const fx = setupFixture();
  try {
    const llm: LlmClient = {
      async complete() {
        return '[{"id": "x", "title": "unterminated';
      },
    };
    await assert.rejects(
      () => runRetro(fx.config, { dryRun: true, llm }),
      /Could not parse LLM JSON/,
    );
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

const checkpointProposals = JSON.stringify([
  {
    id: "p1", action: "update", path: "AGENTS.md", title: "Rule one", rationale: "R",
    evidence: ["session sess-abc: friction one"], historyCheck: "none", content: "# Harness\n\n- rule one\n",
  },
  {
    id: "p2", action: "add", path: "skills/two.md", title: "Rule two", rationale: "R",
    evidence: ["session sess-abc: friction two"], historyCheck: "none", content: "# Two\n",
  },
]);

test("runRetro saves checkpoint on abort and resumes to completion", async () => {
  const fx = setupFixture();
  try {
    const controller = new AbortController();
    let judgeCalls = 0;
    const abortingLlm: LlmClient = {
      async complete(model, _prompt, signal) {
        if (model.model === "proposer-model-a") {
          return checkpointProposals;
        }
        judgeCalls++;
        if (judgeCalls === 2) {
          controller.abort();
        }
        signal?.throwIfAborted();
        return JSON.stringify({ verdict: "adopt", reason: "ok", oscillationRisk: "none" });
      },
    };
    await assert.rejects(() => runRetro(fx.config, { llm: abortingLlm, signal: controller.signal }));

    // p1 adopted & committed; p2 pending; session cursor NOT advanced
    const cp = loadCheckpoint(fx.config.stateFile);
    assert.ok(cp);
    assert.equal(cp.pending.length, 1);
    assert.equal(cp.pending[0]?.id, "p2");
    assert.equal(cp.adopted.length, 1);
    assert.equal(loadState(fx.config.stateFile).lastRunIso, null);
    assert.equal(getRecentCommits(fx.harnessRepo, 10).length, 2);

    // Resume: proposer must not run again; remaining proposal is judged and committed
    const resumeLlm: LlmClient = {
      async complete(model) {
        if (model.model === "proposer-model-a") {
          throw new Error("proposer must not run on resume");
        }
        return JSON.stringify({ verdict: "adopt", reason: "ok", oscillationRisk: "none" });
      },
    };
    const result = await runRetro(fx.config, { llm: resumeLlm });
    assert.equal(result.adopted.length, 2);
    assert.equal(result.proposalsReceived, 2);
    assert.equal(loadCheckpoint(fx.config.stateFile), null);
    assert.ok(loadState(fx.config.stateFile).lastRunIso);
    assert.equal(getRecentCommits(fx.harnessRepo, 10).length, 3);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("abort during proposer leaves no checkpoint and no state", async () => {
  const fx = setupFixture();
  try {
    const controller = new AbortController();
    const llm: LlmClient = {
      async complete(_model, _prompt, signal) {
        controller.abort();
        signal?.throwIfAborted();
        return "";
      },
    };
    await assert.rejects(() => runRetro(fx.config, { llm, signal: controller.signal }));
    assert.equal(loadCheckpoint(fx.config.stateFile), null);
    assert.equal(loadState(fx.config.stateFile).lastRunIso, null);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("dry-run never writes checkpoints", async () => {
  const fx = setupFixture();
  try {
    const llm: LlmClient = {
      async complete(model) {
        return model.model === "proposer-model-a"
          ? checkpointProposals
          : JSON.stringify({ verdict: "adopt", reason: "ok", oscillationRisk: "none" });
      },
    };
    await runRetro(fx.config, { dryRun: true, llm });
    assert.equal(loadCheckpoint(fx.config.stateFile), null);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("/retro dry-run blocks input via custom UI and closes it when the run settles", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-block-ui-"));
  try {
    const harnessDir = path.join(tmpDir, "harness");
    setupHarnessRepo(harnessDir);
    const emptySessions = path.join(tmpDir, "sessions");
    fs.mkdirSync(emptySessions, { recursive: true });
    const configPath = path.join(tmpDir, "pi-retro.json");
    fs.writeFileSync(configPath, JSON.stringify({
      harnessRepo: harnessDir,
      sessionsDir: emptySessions,
      stateFile: path.join(tmpDir, "state.json"),
      proposer: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m-a", piProvider: "plan-x" },
      judge: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "m-a", piProvider: "plan-x" },
    }), "utf8");

    let component: { render(width: number): string[]; handleInput(data: string): void } | undefined;
    let doneCalled = false;
    const notifications: string[] = [];
    const ctx: PiCommandContext = {
      ui: {
        notify(message) {
          notifications.push(message);
        },
        custom(factory) {
          let resolveDone: (value?: unknown) => void = () => {};
          const promise = new Promise<unknown>((resolve) => {
            resolveDone = resolve;
          });
          component = factory(
            { requestRender() {} },
            undefined,
            { matches: () => false },
            (value) => {
              doneCalled = true;
              resolveDone(value);
            },
          );
          return promise;
        },
      },
      async reload() {},
    };

    await handleRetroCommand("dry-run", ctx, configPath);
    assert.ok(component, "custom blocking component was created");
    assert.ok(doneCalled, "component closed when run settled");
    const lines = component.render(120).join("\n");
    assert.ok(lines.includes("pi-retro"));
    assert.ok(lines.includes("Proposer: plan-x/m-a"));
    assert.ok(lines.includes("Esc"));
    assert.ok(notifications.some((n) => n.includes("no new sessions")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("/retro discard clears a saved checkpoint", async () => {
  const fx = setupFixture();
  try {
    saveCheckpoint(fx.config.stateFile, {
      version: 1,
      nowIso: new Date().toISOString(),
      sessionsScanned: 1,
      totalProposals: 1,
      pending: [],
      adopted: [],
      rejected: [],
      skipped: [],
    });
    assert.ok(loadCheckpoint(fx.config.stateFile));
    const ctx: PiCommandContext = {
      ui: { notify() {} },
      async reload() {},
    };
    await handleRetroCommand("discard", ctx, fx.configPath);
    assert.equal(loadCheckpoint(fx.config.stateFile), null);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("pi extension registers resources_discover, /retro status, and /retro revert with reload", async () => {
  const fx = setupFixture();
  try {
    // Register extension with mock pi API
    let discoverHandler: (() => unknown) | undefined;
    let commandRegistered = false;
    const mockPi: PiExtensionAPI = {
      on(event, handler) {
        if (event === "resources_discover") {
          discoverHandler = handler;
        }
      },
      registerCommand(name) {
        if (name === "retro") {
          commandRegistered = true;
        }
      },
    };
    piRetroExtension(mockPi);
    assert.ok(discoverHandler);
    assert.equal(commandRegistered, true);

    // Test /retro status
    const notifications: Array<{ msg: string; level?: string }> = [];
    let reloadCount = 0;
    const ctx: PiCommandContext = {
      ui: {
        notify(msg, level) {
          notifications.push({ msg, level });
        },
      },
      async reload() {
        reloadCount += 1;
      },
    };

    await handleRetroCommand("status", ctx, fx.configPath);
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0]?.msg.includes("proposer-model-a"));
    assert.ok(notifications[0]?.msg.includes("judge-model-b"));
    assert.ok(notifications[0]?.msg.includes("chore: init harness"));

    // Make a second commit and test /retro revert <sha>
    fs.writeFileSync(path.join(fx.harnessRepo, "AGENTS.md"), "# Harness\n\nTemp change.\n", "utf8");
    execFileSync("git", ["add", "AGENTS.md"], { cwd: fx.harnessRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "retro(update): temp change"], { cwd: fx.harnessRepo, stdio: "ignore" });
    const shaToRevert = getRecentCommits(fx.harnessRepo, 1)[0]!.sha;

    await handleRetroCommand(`revert ${shaToRevert}`, ctx, fx.configPath);
    assert.equal(reloadCount, 1);
    assert.ok(notifications[1]?.msg.includes(`Reverted harness commit ${shaToRevert}`));
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("setup helpers initialize harness repo with optional remote and create safe symlinks", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-setup-"));
  try {
    const harnessDir = path.join(tmpDir, "my-harness");
    const res = setupHarnessRepo(harnessDir, "https://example.com/user/pi-harness.git");
    assert.equal(res.initialized, true);
    assert.equal(res.remoteConfigured, true);

    const origin = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: harnessDir,
      encoding: "utf8",
    }).trim();
    assert.equal(origin, "https://example.com/user/pi-harness.git");

    // Re-running is idempotent
    const res2 = setupHarnessRepo(harnessDir);
    assert.equal(res2.initialized, false);

    // Symlink creation, idempotency, and protection against existing regular files
    const target = path.join(harnessDir, "AGENTS.md");
    const link = path.join(tmpDir, "agent", "AGENTS.md");
    assert.equal(ensureSymlink(link, target), "created");
    assert.equal(ensureSymlink(link, target), "already-linked");

    const existingFile = path.join(tmpDir, "existing.md");
    fs.writeFileSync(existingFile, "keep me", "utf8");
    assert.equal(ensureSymlink(existingFile, target), "skipped-existing");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("/retro setup configures harness repo, remote, config, AGENTS.md symlink, and reloads pi", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-cmd-setup-"));
  try {
    const harnessDir = path.join(tmpDir, "harness");
    const configPath = path.join(tmpDir, "pi-retro.json");
    const agentsLink = path.join(tmpDir, "agent", "AGENTS.md");

    const inputs = [
      harnessDir,
      "https://example.com/user/harness.git",
      "http://localhost:1234/v1",
      "qwen2.5-coder-32b",
      "",
      "https://api.anthropic.com",
      "claude-sonnet-4-20250514",
      "ANTHROPIC_API_KEY",
    ];
    const selects = ["openai-compatible", "anthropic"];
    const notifications: Array<{ msg: string; level?: string }> = [];
    let reloadCount = 0;

    const ctx: PiCommandContext = {
      ui: {
        notify(msg, level) {
          notifications.push({ msg, level });
        },
        async input() {
          return inputs.shift();
        },
        async select() {
          return selects.shift();
        },
        async confirm() {
          return true;
        },
      },
      async reload() {
        reloadCount += 1;
      },
    };

    await handleRetroCommand("setup", ctx, configPath, agentsLink);

    assert.equal(reloadCount, 1);
    assert.ok(fs.existsSync(configPath));
    assert.ok(fs.existsSync(path.join(harnessDir, ".git")));
    assert.ok(fs.lstatSync(agentsLink).isSymbolicLink());
    const written = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      proposer: { model: string };
      judge: { model: string; provider: string };
    };
    assert.equal(written.proposer.model, "qwen2.5-coder-32b");
    assert.equal(written.judge.provider, "anthropic");
    assert.equal(written.judge.model, "claude-sonnet-4-20250514");
    assert.ok(notifications.some((n) => n.msg.includes("pi-retro setup complete!")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("inputWithDefault shows and prefills the default, accepts empty submit, cancels on undefined", async () => {
  const calls: Array<{ prompt: string; placeholder?: string; opts?: { initialValue?: string } }> = [];
  const emptySubmitUi = {
    async input(prompt: string, placeholder?: string, opts?: { initialValue?: string }) {
      calls.push({ prompt, placeholder, opts });
      return "";
    },
  };
  const value = await inputWithDefault(emptySubmitUi, "Harness git repo path", "~/.pi/agent/pi-retro-harness");
  assert.equal(value, "~/.pi/agent/pi-retro-harness");
  assert.ok(calls[0]?.prompt.includes("[~/.pi/agent/pi-retro-harness]"));
  assert.equal(calls[0]?.opts?.initialValue, "~/.pi/agent/pi-retro-harness");

  const cancelUi = { async input() { return undefined; } };
  assert.equal(await inputWithDefault(cancelUi, "p", "d"), undefined);

  const typedUi = { async input() { return "  /custom/path  "; } };
  assert.equal(await inputWithDefault(typedUi, "p", "d"), "/custom/path");
});

test("/retro setup picks proposer and judge from ctx.modelRegistry (same model allowed)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-picker-"));
  try {
    const harnessDir = path.join(tmpDir, "harness");
    const configPath = path.join(tmpDir, "pi-retro.json");
    const agentsLink = path.join(tmpDir, "agent", "AGENTS.md");

    const seenSelectOptions: string[][] = [];
    const inputs = [harnessDir, ""];
    let selectCall = 0;

    const ctx: PiCommandContext = {
      ui: {
        notify() {},
        async input() {
          return inputs.shift();
        },
        async select(_prompt, options) {
          seenSelectOptions.push(options);
          // Pick first available model on each prompt
          return options[selectCall++ === 0 ? 0 : 0];
        },
        async confirm() {
          return false;
        },
      },
      modelRegistry: {
        getAvailable() {
          return [
            { provider: "openai", id: "gpt-4.1", name: "GPT-4.1", api: "openai-completions" },
            { provider: "anthropic", id: "claude-sonnet-4-20250514", api: "anthropic-messages" },
          ];
        },
      },
      async reload() {},
    };

    await handleRetroCommand("setup", ctx, configPath, agentsLink);

    // Both selects show all models + Custom; picking the same model twice is valid
    assert.equal(seenSelectOptions[0]?.length, 3);
    assert.equal(seenSelectOptions[1]?.length, 3);
    assert.ok(seenSelectOptions[1]?.[0]?.includes("gpt-4.1"));

    const written = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      proposer: { provider: string; baseUrl: string; model: string; apiKeyEnv: string };
      judge: { provider: string; baseUrl: string; model: string; apiKeyEnv: string };
    };
    assert.equal(written.proposer.provider, "openai-compatible");
    assert.equal(written.proposer.baseUrl, "https://api.openai.com/v1");
    assert.equal(written.proposer.model, "gpt-4.1");
    assert.equal(written.proposer.apiKeyEnv, "OPENAI_API_KEY");
    assert.equal(written.judge.provider, "openai-compatible");
    assert.equal(written.judge.baseUrl, "https://api.openai.com/v1");
    assert.equal(written.judge.model, "gpt-4.1");
    assert.equal(written.judge.apiKeyEnv, "OPENAI_API_KEY");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("pi_retro_configure tool lets the pi agent write validated config and initialize harness", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-tool-cfg-"));
  try {
    const harnessDir = path.join(tmpDir, "harness");
    const configPath = path.join(tmpDir, "pi-retro.json");
    const agentsLink = path.join(tmpDir, "agent", "AGENTS.md");

    const summary = await handleConfigureTool(
      {
        harnessRepo: harnessDir,
        linkAgentsMd: true,
        proposer: {
          provider: "openai-compatible",
          baseUrl: "http://localhost:1234/v1",
          model: "qwen2.5-coder-32b",
        },
        judge: {
          provider: "anthropic",
          baseUrl: "https://api.anthropic.com",
          model: "claude-sonnet-4-20250514",
          apiKeyEnv: "ANTHROPIC_API_KEY",
        },
      },
      configPath,
      agentsLink,
    );

    assert.ok(summary.includes("Configured pi-retro"));
    assert.ok(fs.existsSync(configPath));
    assert.ok(fs.existsSync(path.join(harnessDir, ".git")));
    assert.ok(fs.lstatSync(agentsLink).isSymbolicLink());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runRetro enforces maxAgentsMdTokens budget, allows shrinking, and passes bounded past-savings brief to Judge", async () => {
  const fx = setupFixture();
  try {
    const tightConfig = validateConfig({
      ...fx.config,
      maxAgentsMdTokens: 60,
      maxHistoryCheckSessions: 5,
    });

    const seenJudgePrompts: string[] = [];
    const mockLlm: LlmClient = {
      async complete(model, prompt) {
        if (model.model === "proposer-model-a") {
          return JSON.stringify([
            {
              id: "bloated-agents",
              action: "expand",
              path: "AGENTS.md",
              title: "Huge wall of text in AGENTS.md",
              rationale: "Run targeted tests before full suite to prevent timeout.",
              evidence: ["session sess-abc: timeout running full suite"],
              historyCheck: "ok",
              content: "# Harness\n\n" + "Very verbose prose about tests. ".repeat(30),
            },
            {
              id: "terse-agents",
              action: "update",
              path: "AGENTS.md",
              title: "Run targeted tests before full suite",
              rationale: "Avoid timeout running full suite.",
              evidence: ["session sess-abc: timeout running full suite"],
              historyCheck: "ok",
              content: "# Harness\n\n- Run targeted tests first.\n",
            },
          ]);
        }
        seenJudgePrompts.push(prompt.user);
        return JSON.stringify({
          verdict: "adopt",
          reason: "Terse and high ROI.",
          oscillationRisk: "none",
        });
      },
    };

    const result = await runRetro(tightConfig, { dryRun: true, llm: mockLlm });
    assert.equal(result.skipped.length, 1);
    assert.ok(result.skipped[0]?.reason.includes("maxAgentsMdTokens"));
    assert.equal(result.adopted.length, 1);
    assert.equal(result.adopted[0]?.id, "terse-agents");

    // Judge received the Token Cost & Bounded Past-Savings Brief
    assert.equal(seenJudgePrompts.length, 1);
    assert.ok(seenJudgePrompts[0]?.includes("TOKEN COST & BOUNDED PAST-SAVINGS BRIEF"));
    assert.ok(seenJudgePrompts[0]?.includes("AGENTS.md budget:"));
    assert.ok(seenJudgePrompts[0]?.includes("Past-history check (bounded to last 1 sessions)"));
    assert.ok(seenJudgePrompts[0]?.includes("1 session(s)"));

    // Unit check for estimateHistoricalSavings
    const est = estimateHistoricalSavings(
      {
        id: "t1",
        action: "update",
        path: "AGENTS.md",
        title: "Run targeted tests before full suite",
        rationale: "Avoid timeout running full suite",
        evidence: ["timeout running full suite"],
        historyCheck: "ok",
        content: "# Harness\n",
      },
      [
        {
          sessionId: "s-past-1",
          filePath: "s1.jsonl",
          mtimeMs: 1,
          turnCount: 3,
          toolErrorCount: 1,
          frictionSignals: [
            { kind: "tool_error", detail: "bash error: timeout running full suite" },
            { kind: "user_correction", detail: "don't run the full suite, run targeted tests" },
          ],
          excerpts: [],
        },
      ],
    );
    assert.equal(est.sessionsChecked, 1);
    assert.equal(est.matchingSessions, 1);
    assert.equal(est.matchingFrictionTurns, 2);
    assert.equal(est.estimatedSavedTokens, 16_000);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});
