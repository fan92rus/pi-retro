import assert from "node:assert/strict";
import test from "node:test";
import {
  benchTier,
  runBenchmarkCompare,
  SATURATION_STREAK,
  selectEvalCases,
  updateCaseStats,
  type BenchState,
  type HarnessRunner,
  type LoadedEvalCase,
} from "../extension/bench.ts";
import type { LlmClient } from "../extension/llm.ts";
import { formatPayback } from "../extension/roi.ts";
import { buildSessionDigest } from "../extension/sessions.ts";

const evalCase = (id: string, targetPath?: string): LoadedEvalCase => ({
  filePath: `/x/${id}.json`,
  relativePath: `evals/${id}.json`,
  evalCase: { id, kind: "policy", source: "manual", prompt: id, targetPath, mustInclude: ["ok"] },
});

test("benchTier: AGENTS.md or new files get the full gate, scoped edits a targeted one", () => {
  assert.equal(benchTier([{ path: "AGENTS.md", action: "update" }]), "full");
  assert.equal(benchTier([{ path: "skills/x/SKILL.md", action: "add" }]), "full");
  assert.equal(benchTier([{ path: "skills/x/SKILL.md", action: "shrink" }]), "targeted");
});

test("selectEvalCases: targeted = relevant + rotation sample, saturated and recently-run go last", () => {
  const cases = [evalCase("rel", "skills/a/SKILL.md"), evalCase("b"), evalCase("c"), evalCase("d")];
  const stats = {
    b: { passStreak: SATURATION_STREAK, lastRunAt: "2026-01-01T00:00:00Z" }, // saturated
    c: { passStreak: 0, lastRunAt: "2026-02-01T00:00:00Z" }, // ran recently
  };
  const ids = (sel: LoadedEvalCase[]) => sel.map((s) => s.evalCase.id);

  // d never ran -> first; c ran -> next; saturated b drops out of a 2-slot rotation
  assert.deepEqual(
    ids(selectEvalCases(cases, { maxCases: 10, targetPaths: ["skills/a/SKILL.md"], tier: "targeted", stats })),
    ["rel", "d", "c"],
  );
  // full tier fills the budget, saturated last
  assert.deepEqual(
    ids(selectEvalCases(cases, { maxCases: 0, targetPaths: ["skills/a/SKILL.md"], tier: "full", stats })),
    ["rel", "d", "c", "b"],
  );
});

test("updateCaseStats: streak grows on both-pass, resets otherwise", () => {
  const state: BenchState = { baselineTreeHash: "", baselines: {}, cases: { a: { passStreak: 2, lastRunAt: "x" } } };
  const r = { kind: "policy" as const, winner: "tie" as const, improved: false, reason: "" };
  updateCaseStats(
    state,
    [
      { ...r, id: "a", baselinePass: true, candidatePass: true, regressed: false },
      { ...r, id: "b", baselinePass: false, candidatePass: true, regressed: false },
    ],
    "now",
  );
  assert.deepEqual(state.cases.a, { passStreak: 3, lastRunAt: "now" });
  assert.deepEqual(state.cases.b, { passStreak: 0, lastRunAt: "now" });
});

test("runBenchmarkCompare reuses cached baselines, but re-checks a regression fresh on both sides", async () => {
  const llm: LlmClient = { complete: async () => "{}" };
  const calls: string[] = [];
  const runner: HarnessRunner = {
    async run({ tree }) {
      const side = tree[0]!.content;
      calls.push(side);
      return side === "candidate" ? "nope" : "ok";
    },
  };
  const cache: Record<string, string> = {};
  const candidateResponses: Record<string, string> = {};
  const run = () =>
    runBenchmarkCompare({
      evalCases: [evalCase("a")],
      baselineTree: [{ path: "AGENTS.md", content: "baseline" }],
      candidateTree: [{ path: "AGENTS.md", content: "candidate" }],
      runner,
      judgeModel: { provider: "anthropic", baseUrl: "http://x", model: "j" },
      llm,
      baselineCache: cache,
      candidateResponses,
    });

  const first = await run();
  assert.equal(first.regressions, 1);
  // first run: baseline + candidate, then fresh re-run of both
  assert.deepEqual(calls, ["baseline", "candidate", "baseline", "candidate"]);
  assert.equal(Object.keys(cache).length, 1);
  assert.deepEqual(Object.values(candidateResponses), ["nope"]);

  calls.length = 0;
  await run();
  // cached baseline skipped on first pass; the confirming re-run is still fresh
  assert.deepEqual(calls, ["candidate", "baseline", "candidate"]);
});

test("formatPayback compares friction per session between earliest and latest runs", () => {
  const run = (sessions: number, frictionTurns: number) => ({
    at: "x",
    sessions,
    frictionTurns,
    sessionTokens: sessions * 50_000,
    retroTokens: 100_000,
    adopted: 1,
  });
  assert.match(formatPayback([run(4, 8)]), /needs 2\+ runs/);
  const out = formatPayback([run(4, 8), run(4, 4)]);
  assert.match(out, /Retro spend: 200k tokens over 2 run/);
  assert.match(out, /friction\/session 2\.00 -> 1\.00 \(-50%\)/);
  assert.match(out, /~32k tokens/); // 1 fewer friction/session x 4 sessions x 8k
});

test("buildSessionDigest sums real provider usage on the active branch", () => {
  const raw = [
    { type: "session", id: "s" },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: "hi" } },
    { type: "message", id: "2", parentId: "1", message: { role: "assistant", content: "yo", usage: { totalTokens: 500 } } },
    { type: "message", id: "3", parentId: "2", message: { role: "assistant", content: "more", usage: { totalTokens: 250 } } },
  ]
    .map((e) => JSON.stringify(e))
    .join("\n");
  assert.equal(buildSessionDigest(raw, "/s.jsonl", 0, 200).totalTokens, 750);
});
