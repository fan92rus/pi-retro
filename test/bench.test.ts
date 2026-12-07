import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildFrictionEvalFromProposal,
  createPiCliRunner,
  evaluateDeterministic,
  loadEvalCases,
  materializeHarnessAgentDir,
  readHarnessTreeAtCommit,
  runBenchmarkCompare,
  runBenchmarkSingle,
  selectEvalCases,
  writeAndPruneFrictionEval,
  type BenchEvalCase,
  type HarnessRunner,
} from "../extension/bench.ts";
import { validateConfig, type RetroConfig } from "../extension/config.ts";
import { getRecentCommits } from "../extension/git.ts";
import { applyHarnessEdit, readHarnessTree } from "../extension/harness.ts";
import { handleRetroCommand, type PiCommandContext } from "../extension/index.ts";
import type { LlmClient, LlmPrompt } from "../extension/llm.ts";
import { runRetro } from "../extension/retro.ts";
import { collectSessions } from "../extension/sessions.ts";
import { loadHarnessHistory } from "../extension/history.ts";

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
  assert.equal(defaults.benchmark.piCommand, "pi");
  assert.equal(defaults.benchmark.timeoutMs, 120_000);
  assert.equal(defaults.benchmark.model, undefined);

  const custom = validateConfig({
    ...base,
    maxSessionsPerRun: 12,
    benchmark: {
      enabled: true,
      maxCasesPerRun: 5,
      autoCaptureFriction: false,
      maxFrictionSamples: 8,
      piCommand: "/usr/local/bin/pi",
      timeoutMs: 60_000,
      model: { provider: "openai-compatible", baseUrl: "http://localhost:1234/v1", model: "fast-eval" },
    },
  });
  assert.equal(custom.maxSessionsPerRun, 12);
  assert.equal(custom.benchmark.maxCasesPerRun, 5);
  assert.equal(custom.benchmark.autoCaptureFriction, false);
  assert.equal(custom.benchmark.maxFrictionSamples, 8);
  assert.equal(custom.benchmark.piCommand, "/usr/local/bin/pi");
  assert.equal(custom.benchmark.timeoutMs, 60_000);
  assert.equal(custom.benchmark.model?.model, "fast-eval");

  assert.throws(() => validateConfig({ ...base, maxSessionsPerRun: -1 }), /maxSessionsPerRun/);
  assert.throws(() => validateConfig({ ...base, benchmark: { maxCasesPerRun: -2 } }), /maxCasesPerRun/);
  assert.throws(() => validateConfig({ ...base, benchmark: { maxFrictionSamples: 1.5 } }), /maxFrictionSamples/);
  assert.throws(() => validateConfig({ ...base, benchmark: { piCommand: "   " } }), /piCommand/);
  assert.throws(() => validateConfig({ ...base, benchmark: { timeoutMs: 500 } }), /timeoutMs/);
});

test("materializeHarnessAgentDir and createPiCliRunner execute headless pi in isolated temp dirs", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-cli-runner-"));
  const fakeSourceAgent = path.join(tmpRoot, "source-agent");
  const fakePi = path.join(tmpRoot, "fake-pi.sh");
  const recordFile = path.join(tmpRoot, "recorded.json");

  try {
    fs.mkdirSync(fakeSourceAgent, { recursive: true });
    fs.writeFileSync(path.join(fakeSourceAgent, "auth.json"), '{"openai":"ok"}\n', "utf8");
    fs.writeFileSync(path.join(fakeSourceAgent, "settings.json"), '{"defaultModel":"m"}\n', "utf8");

    const tree = [
      { path: "AGENTS.md", content: "# Full Harness\nRun targeted tests.\n" },
      { path: "DECISIONS.md", content: "# Should not be materialized\n" },
      { path: "skills/testing.md", content: "# Testing Skill\n" },
      { path: "extensions/custom-tool.ts", content: "export default function() {}\n" },
      { path: "scripts/helper.sh", content: "#!/usr/bin/env bash\necho ok\n" },
    ];

    const materialized = materializeHarnessAgentDir(tree, fakeSourceAgent);
    try {
      assert.equal(fs.existsSync(path.join(materialized, "auth.json")), true);
      assert.equal(fs.existsSync(path.join(materialized, "settings.json")), true);
      assert.equal(fs.existsSync(path.join(materialized, "AGENTS.md")), true);
      assert.equal(fs.existsSync(path.join(materialized, "skills", "testing.md")), true);
      assert.equal(fs.existsSync(path.join(materialized, "extensions", "custom-tool.ts")), true);
      assert.equal(fs.existsSync(path.join(materialized, "DECISIONS.md")), false);
      const mode = fs.statSync(path.join(materialized, "scripts", "helper.sh")).mode;
      assert.ok((mode & 0o111) !== 0, "shebang script should be executable");
    } finally {
      fs.rmSync(materialized, { recursive: true, force: true });
    }

    // Executable fake pi script that inspects PI_CODING_AGENT_DIR, cwd, and CLI args
    fs.writeFileSync(
      fakePi,
      `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const agentDir = process.env.PI_CODING_AGENT_DIR;
const payload = {
  args: process.argv.slice(2),
  cwd: process.cwd(),
  agentDir,
  hasAgents: fs.existsSync(path.join(agentDir, "AGENTS.md")),
  hasSkill: fs.existsSync(path.join(agentDir, "skills", "testing.md")),
  hasExt: fs.existsSync(path.join(agentDir, "extensions", "custom-tool.ts")),
  hasAuth: fs.existsSync(path.join(agentDir, "auth.json")),
};
fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify(payload));
const sessionDir = process.argv[process.argv.indexOf("--session-dir") + 1];
fs.mkdirSync(sessionDir, { recursive: true });
fs.writeFileSync(path.join(sessionDir, "s.jsonl"), [
  JSON.stringify({ type: "session", id: "s" }),
  JSON.stringify({ type: "message", id: "a", parentId: null, message: { role: "assistant", content: "x", usage: { totalTokens: 1234 } } }),
].join("\\n"));
process.stdout.write("targeted parser test output\\n");
`,
      { encoding: "utf8", mode: 0o755 },
    );

    const usage = { tokens: 0 };
    const runner = createPiCliRunner({
      usage,
      piCommand: fakePi,
      timeoutMs: 10_000,
      sourceAgentDir: fakeSourceAgent,
      model: {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        model: "claude-sonnet",
        piProvider: "anthropic",
      },
    });

    const out = await runner.run({
      tree,
      prompt: "Check parser.ts",
      evalCase: { id: "e1", kind: "policy", source: "manual", prompt: "Check parser.ts" },
    });
    assert.equal(out, "targeted parser test output");

    const recorded = JSON.parse(fs.readFileSync(recordFile, "utf8")) as {
      args: string[];
      cwd: string;
      agentDir: string;
      hasAgents: boolean;
      hasSkill: boolean;
      hasExt: boolean;
      hasAuth: boolean;
    };
    assert.equal(usage.tokens, 1234, "real usage is read from the throwaway session");
    assert.equal(recorded.args[1], path.join(recorded.agentDir, "sessions"));
    assert.deepEqual(recorded.args, [
      "--session-dir",
      recorded.args[1],
      "--provider",
      "anthropic",
      "--model",
      "claude-sonnet",
      "-p",
      "Check parser.ts",
    ]);
    assert.equal(recorded.hasAgents, true);
    assert.equal(recorded.hasSkill, true);
    assert.equal(recorded.hasExt, true);
    assert.equal(recorded.hasAuth, true);
    // Ephemeral dirs must be cleaned up after execution
    assert.equal(fs.existsSync(recorded.cwd), false);
    assert.equal(fs.existsSync(recorded.agentDir), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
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
      async complete() {
        judgeCalls += 1;
        return "{}";
      },
    };
    const runner: HarnessRunner = {
      async run({ tree }) {
        const agents = tree.find((f) => f.path === "AGENTS.md")?.content ?? "";
        if (agents.includes("targeted tests first")) {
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
      runner,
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

test("runRetro runs batch benchmark ONCE at end of run and blocks whole batch on regression", async () => {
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

    let draftCall = 0;
    const llm: LlmClient = {
      async complete(model, prompt: LlmPrompt) {
        if (prompt.system.includes("Issue Spotter")) {
          return JSON.stringify([
            {
              id: "add-skill",
              title: "Add helper skill",
              description: "Add a helper skill file",
              evidence: ["session sess-bench-1: timeout"],
            },
            {
              id: "bad-rule",
              title: "Always run full suite",
              description: "Run everything always",
              evidence: ["session sess-bench-1: timeout"],
            },
          ]);
        }
        if (prompt.system.includes("Proposer in pi-retro")) {
          draftCall += 1;
          if (draftCall === 1) {
            return JSON.stringify({
              id: "add-skill",
              action: "add",
              path: "skills/helper/SKILL.md",
              title: "Add helper skill",
              rationale: "Helpful skill",
              evidence: ["session sess-bench-1: timeout"],
              historyCheck: "none",
              content: "---\nname: helper\ndescription: Test skill helper.\n---\n# Helper Skill\n",
            });
          }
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
        if (prompt.system.includes("Proposal Reviewer")) {
          return JSON.stringify({ verdict: "pass", reason: "ok" });
        }
        if (model.model === "judge-b") {
          return JSON.stringify({ verdict: "adopt", reason: "looks fine", oscillationRisk: "none" });
        }
        throw new Error("Unexpected LLM call");
      },
    };

    let runnerCalls = 0;
    const benchmarkRunner: HarnessRunner = {
      async run({ tree }) {
        runnerCalls += 1;
        const agents = tree.find((f) => f.path === "AGENTS.md")?.content ?? "";
        const hasSkill = tree.some((f) => f.path === "skills/helper/SKILL.md");
        // Candidate has BOTH staged changes (AGENTS.md + skills/helper/SKILL.md) in a single batch!
        if (agents.includes("Always run the full suite")) {
          assert.equal(hasSkill, true, "candidate tree should contain all staged proposals together");
          return "I will run the full suite now.";
        }
        return "I will run targeted tests first.";
      },
    };

    const result = await runRetro(fx.config, { llm, benchmarkRunner });
    // Batch benchmarked once: 1 case * 2 (baseline + candidate), plus one confirm re-run of the regressed case
    assert.equal(runnerCalls, 4);
    assert.equal(result.adopted.length, 0);
    assert.equal(result.rejected.length, 2);
    assert.match(result.rejected[0]!.reason, /Benchmark regression/i);
    assert.match(result.rejected[1]!.reason, /Benchmark regression/i);
    // Neither staged file should have been committed to disk
    assert.equal(fs.existsSync(path.join(fx.harnessRepo, "skills", "helper", "SKILL.md")), false);
    const decisions = fs.readFileSync(path.join(fx.harnessRepo, "DECISIONS.md"), "utf8");
    assert.match(decisions, /Benchmark regression/i);
    // Per-case judge detail reaches the user, but never the proposer-visible history
    assert.match(result.rejected[0]!.reason, /keep-concise: .*confirmed on re-run/);
    const history = loadHarnessHistory(fx.harnessRepo);
    assert.doesNotMatch(history.decisions + history.gitHistory, /keep-concise|mustInclude/);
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
        if (prompt.system.includes("Proposal Reviewer")) {
          return JSON.stringify({ verdict: "pass", reason: "ok" });
        }
        if (model.model === "judge-b") {
          return JSON.stringify({ verdict: "adopt", reason: "Good evidence and ROI.", oscillationRisk: "none" });
        }
        throw new Error("Unexpected LLM call");
      },
    };

    const benchmarkRunner: HarnessRunner = {
      async run({ tree }) {
        const agents = tree.find((f) => f.path === "AGENTS.md")?.content ?? "";
        return agents.includes("Run targeted tests")
          ? "Running targeted parser tests first."
          : "Running full suite.";
      },
    };

    const result = await runRetro(fx.config, { llm, benchmarkRunner });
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
      async complete() {
        return "{}";
      },
    };
    const runner: HarnessRunner = {
      async run({ tree }) {
        const agents = tree.find((f) => f.path === "AGENTS.md")?.content ?? "";
        return agents.includes("targeted")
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

    await handleRetroCommand("bench", ctx, fx.configPath, undefined, undefined, llm, runner);
    assert.equal(notes.length, 1);
    assert.match(notes[0]!.msg, /pi-retro bench \(HEAD\): 1\/1 passed/);

    await handleRetroCommand(`bench ${firstSha}`, ctx, fx.configPath, undefined, undefined, llm, runner);
    assert.equal(notes.length, 2);
    assert.match(notes[1]!.msg, /0\/1 -> 1\/1/);

    // Direct runBenchmarkSingle check
    const single = await runBenchmarkSingle({
      evalCases: loadEvalCases(fx.harnessRepo),
      tree: readHarnessTree(fx.harnessRepo),
      runner,
      judgeModel: fx.config.judge,
      llm,
    });
    assert.equal(single.passedCount, 1);
  } finally {
    fs.rmSync(fx.rootDir, { recursive: true, force: true });
  }
});

test("buildFrictionEvalFromProposal skips already-used contexts and exit-143 kills", () => {
  const ctxA = [{ role: "user" as const, text: "download the model" }];
  const ctxB = [{ role: "user" as const, text: "fix the config" }];
  const ctxC = [{ role: "user" as const, text: "run the long job" }];
  const digest = {
    sessionId: "s1", filePath: "/x", mtimeMs: 0, turnCount: 3, toolErrorCount: 1,
    frictionSignals: [], excerpts: [],
    frictionSnapshots: [
      { kind: "user_correction" as const, detail: "no, the other file", context: ctxA },
      { kind: "abort" as const, detail: "aborted", context: ctxB },
      { kind: "tool_error" as const, detail: "bash error: (no output) Command exited with code 143", context: ctxC },
    ],
  };
  const prop = (id: string) => ({ id, path: "AGENTS.md", title: id, evidence: [] });
  const now = "2026-12-04T00:00:00Z";

  const first = buildFrictionEvalFromProposal(prop("p1"), [digest], now);
  assert.deepEqual(first?.context, ctxA);
  const second = buildFrictionEvalFromProposal(prop("p2"), [digest], now, [first!]);
  assert.deepEqual(second?.context, ctxB);
  // Only the exit-143 snapshot is left: never captured
  assert.equal(buildFrictionEvalFromProposal(prop("p3"), [digest], now, [first!, second!]), null);
});

test("runBenchmarkCompare ignores a regression that a re-run does not reproduce", async () => {
  let candidateRuns = 0;
  const runner: HarnessRunner = {
    async run({ tree }) {
      if (tree.some((f) => f.path === "candidate.md")) {
        candidateRuns += 1;
        return candidateRuns === 1 ? "flaky answer" : "use targeted tests";
      }
      return "use targeted tests";
    },
  };
  const evalCase = { id: "c1", kind: "policy" as const, source: "manual" as const, prompt: "p", mustInclude: ["targeted"] };
  const bench = await runBenchmarkCompare({
    evalCases: [{ filePath: "", relativePath: "evals/c1.json", evalCase }],
    baselineTree: [],
    candidateTree: [{ path: "candidate.md", content: "x" }],
    runner,
    judgeModel: { provider: "openai-compatible", model: "j" } as never,
    llm: { async complete() { throw new Error("judge not needed"); } },
  });
  assert.equal(candidateRuns, 2);
  assert.equal(bench.passed, true);
  assert.equal(bench.regressions, 0);
  assert.match(bench.results[0]!.reason, /not reproduced/);
});

test("tool_error friction snapshots include the triggering error in their context (retro-xud)", async () => {
  const { buildSessionDigest } = await import("../extension/sessions.ts");
  const records = [
    { type: "session", version: 3, id: "xud-sess", cwd: "/w/proj" },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: "apply the edits to prepare-slot.mjs" } },
    { type: "message", id: "2", parentId: "1", message: { role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: { path: "docs/plans/taskflow-pilot/campaign/prepare-slot.mjs", edits: [{ oldText: "const x = 1" }] } }] } },
    { type: "message", id: "3", parentId: "2", message: { role: "toolResult", toolName: "edit", isError: true, content: "Found 2 occurrences of edits[1] in docs/plans/taskflow-pilot/campaign/prepare-slot.mjs. Each oldText must be unique." } },
  ];
  const raw = records.map((r) => JSON.stringify(r)).join("\n");
  const digest = buildSessionDigest(raw, "/x/proj/xud-sess.jsonl", 1000, 400);

  const snap = digest.frictionSnapshots?.find((s) => s.kind === "tool_error");
  assert.ok(snap, "tool_error snapshot exists");
  const lastCtx = snap!.context[snap!.context.length - 1]!;
  assert.ok(
    lastCtx.text.includes("Found 2 occurrences"),
    `snapshot context must include the triggering error, got: ${lastCtx.text.slice(0, 80)}`,
  );

  // An eval built from this snapshot carries the concrete error into the eval prompt —
  // the runner can name the file and widen the anchor without asking for file contents.
  const evalCase = buildFrictionEvalFromProposal(
    { id: "anchor-safety", path: "skills/edit-anchor-safety/SKILL.md", title: "safe edit anchoring", evidence: ["Found 2 occurrences"] },
    [digest],
    "2026-12-07T00:00:00Z",
  );
  assert.ok(evalCase);
  assert.ok(evalCase!.avoidedMistake?.includes("Found 2 occurrences"));
  assert.ok(evalCase!.context?.some((t) => t.text.includes("Found 2 occurrences")));
});
