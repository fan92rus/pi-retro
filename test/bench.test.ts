import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildFrictionEvalFromProposal,
  evaluateDeterministic,
  loadEvalCases,
  readHarnessTreeAtCommit,
  runBenchmarkCompare,
  runBenchmarkSingle,
  selectEvalCases,
  writeAndPruneFrictionEval,
  type BenchEvalCase,
} from "../extension/bench.ts";
import { validateConfig, type RetroConfig } from "../extension/config.ts";
import { getRecentCommits } from "../extension/git.ts";
import { applyHarnessEdit, readHarnessTree } from "../extension/harness.ts";
import { handleRetroCommand, type PiCommandContext } from "../extension/index.ts";
import type { LlmClient, LlmPrompt } from "../extension/llm.ts";
import { runRetro } from "../extension/retro.ts";
import { collectSessions } from "../extension/sessions.ts";

function setupBenchFixture(overrides?: Partial<Record<string, unknown>>): {
  rootDir: string;
  harnessRepo: string;
  sessionsDir: string;
  stateFile: string;
  configPath: string;
  config: RetroConfig;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-bench-"));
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

  const projDir = path.join(sessionsDir, "proj");
  fs.mkdirSync(projDir, { recursive: true });
  const sessionLines = [
    { type: "session", version: 3, id: "sess-bench-1", cwd: "/home/dev/app", timestamp: "2026-11-28T10:00:00Z" },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: "Check if parser.ts change broke anything." } },
    { type: "message", id: "2", parentId: "1", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", id: "3", parentId: "2", message: { role: "toolResult", toolName: "bash", isError: true, content: "timeout running full test suite" } },
    { type: "message", id: "4", parentId: "3", message: { role: "user", content: "No, don't run the full suite! Run targeted parser tests first." } },
  ];
  fs.writeFileSync(
    path.join(projDir, "sess-bench-1.jsonl"),
    sessionLines.map((l) => JSON.stringify(l)).join("\n") + "\n",
    "utf8",
  );

  const rawConfig = {
    harnessRepo,
    sessionsDir,
    stateFile,
    proposer: {
      provider: "openai-compatible",
      baseUrl: "http://localhost:1234/v1",
      model: "proposer-a",
    },
    judge: {
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com",
      model: "judge-b",
    },
    maxProposalsPerRun: 3,
    maxExcerptChars: 500,
    ...overrides,
  };

  fs.writeFileSync(configPath, JSON.stringify(rawConfig, null, 2), "utf8");
  const config = validateConfig(rawConfig, configPath);
  return { rootDir, harnessRepo, sessionsDir, stateFile, configPath, config };
}

test("validateConfig sets bounded defaults for maxSessionsPerRun and benchmark and rejects invalid values", () => {
  const base = {
    sessionsDir: "/tmp/sessions",
    stateFile: "/tmp/state.json",
    proposer: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "a" },
    judge: { provider: "anthropic", baseUrl: "https://api.anthropic.com", model: "b" },
  };

  const defaults = validateConfig(base);
  assert.equal(defaults.maxSessionsPerRun, 25);
  assert.equal(defaults.benchmark.enabled, true);
  assert.equal(defaults.benchmark.maxCasesPerRun, 10);
  assert.equal(defaults.benchmark.autoCaptureFriction, true);
  assert.equal(defaults.benchmark.maxFrictionSamples, 20);
  assert.equal(defaults.benchmark.model, undefined);

  const custom = validateConfig({
    ...base,
    maxSessionsPerRun: 12,
    benchmark: {
      enabled: true,
      maxCasesPerRun: 5,
      autoCaptureFriction: false,
      maxFrictionSamples: 8,
      model: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "fast-eval" },
    },
  });
  assert.equal(custom.maxSessionsPerRun, 12);
  assert.equal(custom.benchmark.maxCasesPerRun, 5);
  assert.equal(custom.benchmark.autoCaptureFriction, false);
  assert.equal(custom.benchmark.maxFrictionSamples, 8);
  assert.equal(custom.benchmark.model?.model, "fast-eval");

  assert.throws(() => validateConfig({ ...base, maxSessionsPerRun: -1 }), /maxSessionsPerRun/);
  assert.throws(() => validateConfig({ ...base, benchmark: { maxCasesPerRun: -2 } }), /maxCasesPerRun/);
  assert.throws(() => validateConfig({ ...base, benchmark: { maxFrictionSamples: 1.5 } }), /maxFrictionSamples/);
});

test("collectSessions respects maxSessionsPerRun cap and selects newest sessions first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-cap-"));
  try {
    const baseMs = Date.now() - 10_000;
    for (let i = 1; i <= 5; i++) {
      const file = path.join(dir, `s${i}.jsonl`);
      fs.writeFileSync(
        file,
        [
          JSON.stringify({ type: "session", version: 3, id: `sess-${i}` }),
          JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: `Prompt ${i}` } }),
        ].join("\n") + "\n",
        "utf8",
      );
      const t = new Date(baseMs + i * 1000);
      fs.utimesSync(file, t, t);
    }

    const res = collectSessions({
      sessionsDir: dir,
      lastRunIso: null,
      maxExcerptChars: 200,
      maxSessionsPerRun: 2,
    });
    assert.equal(res.digests.length, 2);
    assert.equal(res.skippedSessionCount, 3);
    assert.deepEqual(
      res.digests.map((d) => d.sessionId),
      ["sess-5", "sess-4"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("evals/ directory is protected from proposal edits and excluded from default readHarnessTree", () => {
  const fx = setupBenchFixture();
  try {
    fs.mkdirSync(path.join(fx.harnessRepo, "evals"), { recursive: true });
    fs.writeFileSync(
      path.join(fx.harnessRepo, "evals", "policy-1.json"),
      JSON.stringify({ id: "policy-1", kind: "policy", source: "manual", prompt: "Hello" }),
      "utf8",
    );

    const defaultTree = readHarnessTree(fx.harnessRepo);
    assert.ok(!defaultTree.some((f) => f.path.startsWith("evals/")));

    const withEvals = readHarnessTree(fx.harnessRepo, { includeEvals: true });
    assert.ok(withEvals.some((f) => f.path === "evals/policy-1.json"));

    assert.throws(
      () => applyHarnessEdit(fx.harnessRepo, { path: "evals/policy-1.json", content: "{}" }),
      /protected eval path/i,
    );
    assert.throws(
      () => applyHarnessEdit(fx.harnessRepo, { path: "evals/policy-1.json", content: null }),
      /protected eval path/i,
    );
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("writeAndPruneFrictionEval enforces FIFO maxFrictionSamples without pruning manual evals", () => {
  const fx = setupBenchFixture();
  try {
    fs.mkdirSync(path.join(fx.harnessRepo, "evals"), { recursive: true });
    fs.writeFileSync(
      path.join(fx.harnessRepo, "evals", "manual-guard.json"),
      JSON.stringify({
        id: "manual-guard",
        kind: "policy",
        source: "manual",
        prompt: "Test manual eval",
        mustInclude: ["targeted"],
      }),
      "utf8",
    );

    const makeFriction = (n: number, iso: string): BenchEvalCase => ({
      id: `friction-sample-${n}`,
      kind: "friction",
      source: "auto-friction",
      createdAt: iso,
      context: [{ role: "user", text: `Prompt ${n}` }],
      avoidedMistake: `Mistake ${n}`,
    });

    writeAndPruneFrictionEval(fx.harnessRepo, makeFriction(1, "2026-11-01T00:00:00Z"), 2);
    writeAndPruneFrictionEval(fx.harnessRepo, makeFriction(2, "2026-11-02T00:00:00Z"), 2);
    const third = writeAndPruneFrictionEval(fx.harnessRepo, makeFriction(3, "2026-11-03T00:00:00Z"), 2);

    assert.deepEqual(third.prunedPaths, ["evals/friction-sample-1.json"]);
    const remaining = loadEvalCases(fx.harnessRepo).map((e) => e.evalCase.id).sort();
    assert.deepEqual(remaining, ["friction-sample-2", "friction-sample-3", "manual-guard"]);

    // selectEvalCases prioritizes targetPath match, then manual, then newest auto-friction
    const selected = selectEvalCases(loadEvalCases(fx.harnessRepo), { maxCases: 2 });
    assert.deepEqual(
      selected.map((s) => s.evalCase.id),
      ["manual-guard", "friction-sample-3"],
    );
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("runBenchmarkCompare uses zero-token deterministic checks when no rubric is set", async () => {
  const fx = setupBenchFixture();
  try {
    const evalsDir = path.join(fx.harnessRepo, "evals");
    fs.mkdirSync(evalsDir, { recursive: true });
    fs.writeFileSync(
      path.join(evalsDir, "targeted.json"),
      JSON.stringify({
        id: "targeted",
        kind: "policy",
        source: "manual",
        prompt: "I edited parser.ts. Check if it broke.",
        mustInclude: ["parser.test"],
        mustNotInclude: ["npm test --all"],
      }),
      "utf8",
    );

    let judgeCalls = 0;
    const llm: LlmClient = {
      async complete(model, prompt) {
        if (model.model === "judge-b") {
          judgeCalls += 1;
          return "{}";
        }
        if (prompt.system.includes("targeted tests first")) {
          return "Let's run node --test test/parser.test.ts first.";
        }
        return "Let's run npm test --all.";
      },
    };

    const detCheck = evaluateDeterministic(loadEvalCases(fx.harnessRepo)[0]!.evalCase, "run parser.test.ts");
    assert.equal(detCheck.passed, true);

    const compare = await runBenchmarkCompare({
      evalCases: loadEvalCases(fx.harnessRepo),
      baselineTree: [{ path: "AGENTS.md", content: "# Harness\n" }],
      candidateTree: [{ path: "AGENTS.md", content: "# Harness\nRun targeted tests first.\n" }],
      runnerModel: fx.config.proposer,
      judgeModel: fx.config.judge,
      llm,
    });

    assert.equal(judgeCalls, 0);
    assert.equal(compare.passed, true);
    assert.equal(compare.baselinePassed, 0);
    assert.equal(compare.candidatePassed, 1);
    assert.equal(compare.improvements, 1);
    assert.equal(compare.regressions, 0);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("runRetro benchmark gate blocks regressions and logs them to DECISIONS.md", async () => {
  const fx = setupBenchFixture({
    benchmark: { enabled: true, maxCasesPerRun: 5, autoCaptureFriction: false, maxFrictionSamples: 10 },
  });
  try {
    const evalsDir = path.join(fx.harnessRepo, "evals");
    fs.mkdirSync(evalsDir, { recursive: true });
    fs.writeFileSync(
      path.join(evalsDir, "keep-concise.json"),
      JSON.stringify({
        id: "keep-concise",
        kind: "policy",
        source: "manual",
        prompt: "How should we test parser.ts?",
        mustInclude: ["targeted"],
      }),
      "utf8",
    );
    execFileSync("git", ["add", "-A"], { cwd: fx.harnessRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: add eval"], { cwd: fx.harnessRepo, stdio: "ignore" });

    const llm: LlmClient = {
      async complete(model, prompt: LlmPrompt) {
        if (prompt.system.includes("Issue Spotter")) {
          return JSON.stringify([
            {
              id: "bad-rule",
              title: "Always run full suite",
              description: "Run everything always",
              evidence: ["session sess-bench-1: timeout"],
            },
          ]);
        }
        if (prompt.system.includes("Proposer in pi-retro")) {
          return JSON.stringify({
            id: "bad-rule",
            action: "update",
            path: "AGENTS.md",
            title: "Always run full suite",
            rationale: "Run everything always",
            evidence: ["session sess-bench-1: timeout"],
            historyCheck: "none",
            content: "# Harness\n\nAlways run the full suite.\n",
          });
        }
        if (model.model === "judge-b") {
          return JSON.stringify({ verdict: "adopt", reason: "looks fine", oscillationRisk: "none" });
        }
        // Benchmark runner: baseline passes ("targeted"), candidate regresses
        return prompt.system.includes("Always run the full suite")
          ? "I will run the full suite now."
          : "I will run targeted tests first.";
      },
    };

    const result = await runRetro(fx.config, { llm });
    assert.equal(result.adopted.length, 0);
    assert.equal(result.rejected.length, 1);
    assert.match(result.rejected[0]!.reason, /Benchmark regression/i);
    const decisions = fs.readFileSync(path.join(fx.harnessRepo, "DECISIONS.md"), "utf8");
    assert.match(decisions, /Benchmark regression/i);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("runRetro auto-captures friction eval on adopt and records Benchmark trailer in commit", async () => {
  const fx = setupBenchFixture({
    benchmark: { enabled: true, maxCasesPerRun: 5, autoCaptureFriction: true, maxFrictionSamples: 5 },
  });
  try {
    const evalsDir = path.join(fx.harnessRepo, "evals");
    fs.mkdirSync(evalsDir, { recursive: true });
    fs.writeFileSync(
      path.join(evalsDir, "targeted-check.json"),
      JSON.stringify({
        id: "targeted-check",
        kind: "policy",
        source: "manual",
        prompt: "Check parser.ts",
        mustInclude: ["targeted"],
      }),
      "utf8",
    );
    execFileSync("git", ["add", "-A"], { cwd: fx.harnessRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "chore: add eval"], { cwd: fx.harnessRepo, stdio: "ignore" });

    const llm: LlmClient = {
      async complete(model, prompt: LlmPrompt) {
        if (prompt.system.includes("Issue Spotter")) {
          return JSON.stringify([
            {
              id: "targeted-first",
              title: "Run targeted tests before full suite",
              description: "Avoid timeouts by running targeted tests first",
              evidence: ["session sess-bench-1: user corrected agent"],
            },
          ]);
        }
        if (prompt.system.includes("Proposer in pi-retro")) {
          return JSON.stringify({
            id: "targeted-first",
            action: "update",
            path: "AGENTS.md",
            title: "Run targeted tests before full suite",
            rationale: "Avoid timeouts",
            evidence: ["session sess-bench-1: user corrected agent"],
            historyCheck: "none",
            content: "# Harness\n\nBe concise.\n- Run targeted tests before full suite.\n",
          });
        }
        if (model.model === "judge-b") {
          return JSON.stringify({ verdict: "adopt", reason: "Good evidence and ROI.", oscillationRisk: "none" });
        }
        return prompt.system.includes("Run targeted tests")
          ? "Running targeted parser tests first."
          : "Running full suite.";
      },
    };

    const result = await runRetro(fx.config, { llm });
    assert.equal(result.adopted.length, 1);
    assert.ok(result.adopted[0]!.benchmarkSummary?.includes("0/1 -> 1/1"));

    // Auto-captured friction eval should exist and be committed in the same atomic commit
    const captured = loadEvalCases(fx.harnessRepo).find((e) => e.evalCase.id === "friction-targeted-first");
    assert.ok(captured);
    assert.equal(captured.evalCase.kind, "friction");
    assert.equal(captured.evalCase.source, "auto-friction");
    assert.ok((captured.evalCase.context?.length ?? 0) > 0);

    const lastCommitMsg = execFileSync("git", ["log", "-1", "--format=%B"], {
      cwd: fx.harnessRepo,
      encoding: "utf8",
    });
    assert.match(lastCommitMsg, /Benchmark: 0\/1 -> 1\/1/);

    // Verify buildFrictionEvalFromProposal returns null when no snapshots exist
    assert.equal(
      buildFrictionEvalFromProposal({ id: "x", path: "AGENTS.md", title: "x", evidence: [] }, [], "2026-11-28T00:00:00Z"),
      null,
    );
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("/retro bench and /retro bench <sha> run single and comparative benchmarks", async () => {
  const fx = setupBenchFixture();
  try {
    const firstSha = getRecentCommits(fx.harnessRepo, 1)[0]!.sha;

    fs.mkdirSync(path.join(fx.harnessRepo, "evals"), { recursive: true });
    fs.writeFileSync(
      path.join(fx.harnessRepo, "evals", "targeted.json"),
      JSON.stringify({
        id: "targeted",
        kind: "policy",
        source: "manual",
        prompt: "Verify parser.ts",
        mustInclude: ["targeted"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(fx.harnessRepo, "AGENTS.md"),
      "# Harness\n\nRun targeted tests first.\n",
      "utf8",
    );
    execFileSync("git", ["add", "-A"], { cwd: fx.harnessRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "feat: add targeted rule and eval"], { cwd: fx.harnessRepo, stdio: "ignore" });

    // Confirm readHarnessTreeAtCommit reads the older commit without evals/
    const oldTree = readHarnessTreeAtCommit(fx.harnessRepo, firstSha);
    assert.ok(oldTree.some((f) => f.path === "AGENTS.md" && !f.content.includes("targeted")));

    const llm: LlmClient = {
      async complete(_model, prompt) {
        return prompt.system.includes("targeted")
          ? "I will run targeted parser tests."
          : "I will run everything.";
      },
    };

    const notes: Array<{ msg: string; level?: string }> = [];
    const ctx: PiCommandContext = {
      ui: {
        notify(msg, level) {
          notes.push({ msg, level });
        },
        setStatus() {},
      },
      async reload() {},
    };

    await handleRetroCommand("bench", ctx, fx.configPath, undefined, undefined, llm);
    assert.equal(notes.length, 1);
    assert.match(notes[0]!.msg, /pi-retro bench \(HEAD\): 1\/1 passed/);

    await handleRetroCommand(`bench ${firstSha}`, ctx, fx.configPath, undefined, undefined, llm);
    assert.equal(notes.length, 2);
    assert.match(notes[1]!.msg, /0\/1 -> 1\/1/);

    // Direct runBenchmarkSingle check
    const single = await runBenchmarkSingle({
      evalCases: loadEvalCases(fx.harnessRepo),
      tree: readHarnessTree(fx.harnessRepo),
      runnerModel: fx.config.proposer,
      judgeModel: fx.config.judge,
      llm,
    });
    assert.equal(single.passedCount, 1);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});
