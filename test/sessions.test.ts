import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildSessionDigest,
  collectSessions,
  formatSessionDigests,
  parseSessionJsonl,
} from "../extension/sessions.ts";

function jsonl(records: unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

test("parseSessionJsonl follows only the active branch and drops non-message entries", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "sess-1", cwd: "/home/alice/repo", timestamp: "2026-11-24T10:00:00Z" },
    { type: "message", id: "m1", parentId: null, message: { role: "user", content: [{ type: "text", text: "Fix bug" }] } },
    // Abandoned branch off m1
    { type: "message", id: "m2-abandoned", parentId: "m1", message: { role: "assistant", content: [{ type: "text", text: "Abandoned reply" }] } },
    // Non-message entries on active branch
    { type: "compaction", id: "c1", parentId: "m1", summary: "compacted" },
    { type: "usage", id: "u1", parentId: "c1", tokens: 1234 },
    { type: "label", id: "l1", parentId: "u1", name: "checkpoint" },
    { type: "custom", id: "x1", parentId: "l1", payload: {} },
    // Active branch continues from x1
    {
      type: "message",
      id: "m2-active",
      parentId: "x1",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Running targeted test" },
          { type: "toolCall", name: "bash" },
        ],
      },
    },
    {
      type: "message",
      id: "m3-tool",
      parentId: "m2-active",
      message: {
        role: "toolResult",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: "FAIL test/foo.test.ts" }],
      },
    },
  ]);

  const { header, messages } = parseSessionJsonl(content);
  assert.equal(header.id, "sess-1");
  assert.equal(messages.length, 3);
  assert.deepEqual(
    messages.map((m) => m.id),
    ["m1", "m2-active", "m3-tool"],
  );
  assert.deepEqual(messages[1]?.toolCalls, ["bash"]);
  assert.equal(messages[2]?.isError, true);
  assert.equal(messages[2]?.toolName, "bash");
});

test("parseSessionJsonl guards against parentId cycles", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "cycle-sess" },
    { type: "message", id: "a", parentId: "b", message: { role: "user", content: "loop A" } },
    { type: "message", id: "b", parentId: "a", message: { role: "assistant", content: "loop B" } },
  ]);

  const { messages } = parseSessionJsonl(content);
  assert.equal(messages.length, 2);
});

test("buildSessionDigest extracts friction signals, truncates excerpts, and scrubs secrets", () => {
  const longText = "A".repeat(400) + " OPENAI_API_KEY=sk-proj-secret12345678901234567890";
  const content = jsonl([
    { type: "session", version: 3, id: "sess-friction", cwd: "/home/bob/app" },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: longText } },
    { type: "message", id: "2", parentId: "1", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", id: "3", parentId: "2", message: { role: "toolResult", toolName: "bash", isError: true, content: "Command failed with exit code 1" } },
    { type: "message", id: "4", parentId: "3", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", id: "5", parentId: "4", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
    { type: "message", id: "6", parentId: "5", message: { role: "user", content: "No, don't run the full test suite, run only unit tests instead." } },
    { type: "message", id: "7", parentId: "6", message: { role: "assistant", content: "Stopping", stopReason: "aborted" } },
  ]);

  const digest = buildSessionDigest(content, "/home/bob/.pi/agent/sessions/proj/s1.jsonl", 1000, 120);
  assert.equal(digest.sessionId, "sess-friction");
  assert.equal(digest.cwd, "~/app");
  assert.equal(digest.toolErrorCount, 1);

  const kinds = new Set(digest.frictionSignals.map((s) => s.kind));
  assert.ok(kinds.has("tool_error"));
  assert.ok(kinds.has("repeated_tool"));
  assert.ok(kinds.has("user_correction"));
  assert.ok(kinds.has("abort"));

  const combined = digest.excerpts.join("\n");
  assert.ok(!combined.includes("sk-proj-secret"));
  assert.ok(digest.excerpts[0]!.length <= 130); // "USER: " + 120 chars
});

test("assistant turns carry a scrubbed argument preview for every tool call", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "sess-preview" },
    {
      type: "message",
      id: "1",
      parentId: null,
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", name: "bash", arguments: { command: "grep -rn 'health' ReLampa/src", timeout: 60 } },
          { type: "toolCall", name: "ffgrep", arguments: { pattern: "health", path: "src" } },
          { type: "toolCall", name: "read", arguments: { path: "/etc/keys", token: "sk-proj-secret" } },
        ],
      },
    },
  ]);

  const digest = buildSessionDigest(content, "/home/bob/.pi/agent/sessions/proj/s2.jsonl", 1000, 400);
  const assistant = digest.excerpts.find((e) => e.startsWith("ASSISTANT"));
  assert.ok(assistant, "assistant excerpt expected");
  assert.ok(assistant!.includes("bash(command=\"grep -rn 'health' ReLampa/src\", timeout=60)"), assistant);
  assert.ok(assistant!.includes("ffgrep(pattern=\"health\", path=\"src\")"), assistant);
  assert.ok(assistant!.includes("read(path=\"/etc/keys\""), assistant);
  assert.ok(assistant!.includes("[REDACTED_SECRET]"), assistant);
  // Calls without arguments stay plain names
  const plain = jsonl([
    { type: "session", version: 3, id: "sess-plain" },
    { type: "message", id: "1", parentId: null, message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
  ]);
  const plainDigest = buildSessionDigest(plain, "/tmp/p.jsonl", 1000, 200);
  assert.ok(plainDigest.excerpts.some((e) => e.includes("[tools: bash]")));
});

test("tool-argument previews redact secrets in nested, camelCase, and hyphenated shapes", () => {
  const secret = "s3cr3t-value-123456";
  const content = jsonl([
    { type: "session", version: 3, id: "sess-nested" },
    {
      type: "message",
      id: "1",
      parentId: null,
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", name: "safe", arguments: { totalTokens: 12345, path: "/tmp/x" } },
          { type: "toolCall", name: "bash", arguments: { env: { API_KEY: secret } } },
          { type: "toolCall", name: "bash", arguments: { env: { apiKey: secret } } },
          { type: "toolCall", name: "fetch", arguments: { headers: { "X-Api-Key": secret } } },
          { type: "toolCall", name: "batch", arguments: { calls: [{ token: secret }] } },
        ],
      },
    },
  ]);

  const digest = buildSessionDigest(content, "/home/bob/.pi/agent/sessions/proj/s3.jsonl", 1000, 200);
  const assistant = digest.excerpts.find((e) => e.startsWith("ASSISTANT"));
  assert.ok(assistant, "assistant excerpt expected");
  assert.ok(!assistant!.includes(secret), `secret leaked: ${assistant}`);
  assert.ok(assistant!.includes("totalTokens=12345"), "benign numeric values must survive");
});

test("scrub runs before truncation: secrets straddling the preview cut are fully redacted", () => {
  // Geometry (computed on the SUMMARIZED preview = command=<JSON.stringify(command)>):
  // with 60 dashes the sk- secret occupies offsets 69..113 of the preview string, so it
  // STRADDLES the 80-char preview cut: scrub-then-truncate redacts it before cutting;
  // truncate-then-scrub would leave the first ~11 chars of the secret visible.
  const secret = "sk-Q7w6E5zR2tY8uI9oP0aS1dF2gH3jK4lZ5xC6vB7nM";
  const command = "-".repeat(60) + secret;
  const content = jsonl([
    { type: "session", version: 3, id: "sess-straddle" },
    {
      type: "message",
      id: "1",
      parentId: null,
      message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command } }] },
    },
  ]);

  const digest = buildSessionDigest(content, "/home/bob/.pi/agent/sessions/proj/s4.jsonl", 1000, 200);
  const assistant = digest.excerpts.find((e) => e.startsWith("ASSISTANT"));
  assert.ok(assistant, "assistant excerpt expected");
  assert.ok(!assistant!.includes(secret.slice(0, 8)), `secret prefix leaked: ${assistant}`);
  // The wrong-order mutation leaves a visible sk- prefix right before the cut.
  assert.ok(!/sk-[A-Za-z0-9]{4}/.test(assistant!), `partial secret shape leaked: ${assistant}`);
});

test("tool summary stays inside the excerpt budget for many tool calls", () => {
  const longCommand = "x".repeat(200);
  const calls = Array.from({ length: 10 }, (_, i) => ({
    type: "toolCall",
    name: `bash${i}`,
    arguments: { command: longCommand },
  }));
  const content = jsonl([
    { type: "session", version: 3, id: "sess-budget" },
    { type: "message", id: "1", parentId: null, message: { role: "assistant", content: calls } },
  ]);

  const digest = buildSessionDigest(content, "/tmp/budget.jsonl", 1000, 500);
  const assistant = digest.excerpts.find((e) => e.startsWith("ASSISTANT"));
  assert.ok(assistant, "assistant excerpt expected");
  assert.ok(assistant!.length <= 520, `excerpt over budget: ${assistant!.length}`);
  assert.ok(assistant!.includes("…]"), "truncated summary must be marked");
});

test("long assistant text shrinks to keep the excerpt within budget alongside previews", () => {
  const longCommand = "y".repeat(150);
  const calls = Array.from({ length: 10 }, (_, i) => ({
    type: "toolCall",
    name: `bash${i}`,
    arguments: { command: longCommand },
  }));
  const longText = "z".repeat(500);
  const content = jsonl([
    { type: "session", version: 3, id: "sess-text-budget" },
    {
      type: "message",
      id: "1",
      parentId: null,
      message: { role: "assistant", content: [...calls, { type: "text", text: longText }] },
    },
  ]);

  const digest = buildSessionDigest(content, "/tmp/text-budget.jsonl", 1000, 500);
  const assistant = digest.excerpts.find((e) => e.startsWith("ASSISTANT"));
  assert.ok(assistant, "assistant excerpt expected");
  assert.ok(assistant!.length <= 520, `excerpt over budget: ${assistant!.length}`);
  assert.ok(assistant!.includes("z"), "some text must survive alongside the tool summary");
});

test("tiny maxExcerptChars falls back to bare tool names instead of erasing them", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "sess-tiny" },
    {
      type: "message",
      id: "1",
      parentId: null,
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "ffgrep", arguments: { pattern: "x".repeat(120), path: "src" } }],
      },
    },
  ]);

  const digest = buildSessionDigest(content, "/tmp/tiny.jsonl", 1000, 55);
  const assistant = digest.excerpts.find((e) => e.startsWith("ASSISTANT"));
  assert.ok(assistant, "assistant excerpt expected");
  assert.ok(assistant!.includes("ffgrep"), `tool name must survive tiny budget: ${assistant}`);
});

test("collectSessions scans nested project dirs and respects lastRunIso + processedSessions", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-sessions-"));
  try {
    const projDir = path.join(tmpDir, "project-a");
    fs.mkdirSync(projDir, { recursive: true });

    const oldFile = path.join(projDir, "old.jsonl");
    const newFile = path.join(projDir, "new.jsonl");
    const sample = jsonl([
      { type: "session", version: 3, id: "s-old" },
      { type: "message", id: "1", parentId: null, message: { role: "user", content: "hello" } },
    ]);
    fs.writeFileSync(oldFile, sample, "utf8");
    fs.writeFileSync(newFile, sample.replace("s-old", "s-new"), "utf8");

    const oldTime = new Date("2026-11-20T10:00:00Z");
    const newTime = new Date("2026-11-24T12:00:00Z");
    fs.utimesSync(oldFile, oldTime, oldTime);
    fs.utimesSync(newFile, newTime, newTime);

    const first = collectSessions({
      sessionsDir: tmpDir,
      lastRunIso: "2026-11-22T00:00:00Z",
      maxExcerptChars: 200,
    });
    assert.equal(first.digests.length, 1);
    assert.equal(first.digests[0]?.sessionId, "s-new");

    // Re-running with processedMap should skip already-processed file
    const second = collectSessions({
      sessionsDir: tmpDir,
      lastRunIso: "2026-11-22T00:00:00Z",
      processedSessions: first.processedMap,
      maxExcerptChars: 200,
    });
    assert.equal(second.digests.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// retro-zzl.4: mechanical inefficiency metrics surface as friction without errors.
// Real NewLampac geometry: repeated offset windows over one .cs file, repeated bash
// grep probes on the same target, multi-tool churn, context bloat measured by
// usage.totalTokens deltas. Thresholds: paging >=3 windows, probes >=3, churn
// calls>=4 && tools>=3, bloat delta > 15000.
const assistantTurn = (
  id: string,
  parentId: string | null,
  calls: Array<{ name: string; arguments?: unknown }>,
  tokens = 0,
  text = "",
) => ({
  type: "message",
  id,
  parentId,
  message: {
    role: "assistant",
    ...(tokens > 0 ? { usage: { totalTokens: tokens } } : {}),
    content: [
      ...calls.map((c) => ({ type: "toolCall", name: c.name, arguments: c.arguments })),
      ...(text ? [{ type: "text", text }] : []),
    ],
  },
});

test("inefficiency: repeated offset reads of one normalized file emit one paging signal", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "sess-paging" },
    assistantTurn("1", null, [{ name: "read", arguments: { path: "C:\\repo\\src\\Foo.cs", offset: 500, limit: 100 } }], 100000),
    assistantTurn("2", "1", [{ name: "ctx_read", arguments: { path: "C:/repo/src/foo.cs", offset: 710, limit: 100 } }], 108000),
    assistantTurn("3", "2", [{ name: "read", arguments: { path: "./repo/src/Foo.cs", offset: 900, limit: 100 } }], 116000),
  ]);

  const digest = buildSessionDigest(content, "/x/s-paging.jsonl", 1000, 300);
  const ineff = digest.frictionSignals.filter((s) => s.kind === "inefficiency");
  assert.equal(ineff.length, 1, `one normalized target expected: ${JSON.stringify(digest.frictionSignals)}`);
  assert.ok(ineff[0]!.detail.includes("paging windows=3"), ineff[0]!.detail);
  assert.ok(ineff[0]!.detail.includes("500"), ineff[0]!.detail);
  assert.ok(ineff[0]!.detail.includes("710"), ineff[0]!.detail);
  assert.ok(ineff[0]!.detail.includes("900"), ineff[0]!.detail);
  assert.ok(ineff[0]!.detail.includes("hint: a ranged read tool"), ineff[0]!.detail);
  assert.ok(ineff[0]!.detail.includes("context growth tokens=16000"), ineff[0]!.detail);
});

test("inefficiency: repeated equivalent bash probes on one file emit one probe-repetition signal", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "sess-probes" },
    assistantTurn("1", null, [{ name: "bash", arguments: { command: 'grep "error" src/Foo.cs' } }]),
    assistantTurn("2", "1", [{ name: "bash", arguments: { command: 'grep "warn" src/Foo.cs' } }]),
    assistantTurn("3", "2", [{ name: "bash", arguments: { command: 'grep "TODO" src/Foo.cs' } }]),
    assistantTurn("4", "3", [{ name: "bash", arguments: { command: 'grep "alpha" src/Bar.cs' } }]),
    assistantTurn("5", "4", [{ name: "bash", arguments: { command: 'grep "beta" src/Bar.cs' } }]),
  ]);

  const digest = buildSessionDigest(content, "/x/s-probes.jsonl", 1000, 300);
  const ineff = digest.frictionSignals.filter((s) => s.kind === "inefficiency");
  assert.equal(ineff.length, 1, `only Foo.cs reaches 3 probes: ${JSON.stringify(digest.frictionSignals)}`);
  assert.ok(ineff[0]!.detail.includes("probe repetition count=3"), ineff[0]!.detail);
  assert.ok(ineff[0]!.detail.toLowerCase().includes("foo.cs"), ineff[0]!.detail);
  assert.ok(ineff[0]!.detail.includes("hint: a dedicated search tool"), ineff[0]!.detail);
});

test("inefficiency: multi-tool churn over one target reports total calls and distinct tools", () => {
  const content = jsonl([
    { type: "session", version: 3, id: "sess-churn" },
    assistantTurn("1", null, [{ name: "bash", arguments: { command: 'grep "err" src/Foo.cs' } }]),
    assistantTurn("2", "1", [{ name: "read", arguments: { path: "src/Foo.cs", offset: 10, limit: 80 } }]),
    assistantTurn("3", "2", [{ name: "ctx_read", arguments: { path: "src/Foo.cs", offset: 200, limit: 80 } }]),
    assistantTurn("4", "3", [{ name: "edit", arguments: { file_path: "src/Foo.cs" } }]),
  ]);

  const digest = buildSessionDigest(content, "/x/s-churn.jsonl", 1000, 300);
  const ineff = digest.frictionSignals.filter((s) => s.kind === "inefficiency");
  assert.equal(ineff.length, 1, `churn expected: ${JSON.stringify(digest.frictionSignals)}`);
  // bash + read + ctx_read + edit = 4 distinct tool names over one target.
  assert.ok(ineff[0]!.detail.includes("target churn calls=4 tools=4"), ineff[0]!.detail);
  assert.ok(ineff[0]!.detail.includes("hint: one ranged read or a targeted edit"), ineff[0]!.detail);
});

test("inefficiency: context bloat uses measured totalTokens deltas; absent usage fabricates nothing", () => {
  const withUsage = jsonl([
    { type: "session", version: 3, id: "sess-bloat" },
    assistantTurn("1", null, [{ name: "bash", arguments: { command: 'grep "a" src/Foo.cs' } }], 200000),
    assistantTurn("2", "1", [{ name: "bash", arguments: { command: 'grep "b" src/Foo.cs' } }], 208000),
    assistantTurn("3", "2", [{ name: "bash", arguments: { command: 'grep "c" src/Foo.cs' } }], 216500),
  ]);
  const digest = buildSessionDigest(withUsage, "/x/s-bloat.jsonl", 1000, 300);
  const ineff = digest.frictionSignals.filter((s) => s.kind === "inefficiency");
  assert.equal(ineff.length, 1, JSON.stringify(digest.frictionSignals));
  assert.ok(ineff[0]!.detail.includes("context growth tokens=16500"), ineff[0]!.detail);

  const noUsage = jsonl([
    { type: "session", version: 3, id: "sess-no-bloat" },
    assistantTurn("1", null, [{ name: "bash", arguments: { command: 'grep "a" src/Foo.cs' } }]),
    assistantTurn("2", "1", [{ name: "bash", arguments: { command: 'grep "b" src/Foo.cs' } }]),
    assistantTurn("3", "2", [{ name: "bash", arguments: { command: 'grep "c" src/Foo.cs' } }]),
  ]);
  const cleanDigest = buildSessionDigest(noUsage, "/x/s-no-bloat.jsonl", 1000, 300);
  // Without usage there is no measured bloat: the signal (probe repetition) may fire,
  // but it must NOT carry a fabricated context-growth metric.
  for (const sig of cleanDigest.frictionSignals.filter((s) => s.kind === "inefficiency")) {
    assert.ok(!sig.detail.includes("context growth"), `fabricated bloat: ${sig.detail}`);
  }
});

test("inefficiency signals never displace existing friction snapshots (cap 8 stands)", () => {
  const records: unknown[] = [{ type: "session", version: 3, id: "sess-cap" }];
  // 9 assistant→error pairs on the ACTIVE branch (each assistant's parent is the
  // previous toolResult) → 9 tool_error signals; only the first 8 take snapshots (cap).
  let prev: string | null = null;
  for (let i = 0; i < 9; i++) {
    const aid = `a${i}`;
    const eid = `e${i}`;
    records.push(assistantTurn(aid, prev, [{ name: "bash", arguments: { command: `cat unique-file-${i}.txt` } }]));
    records.push({
      type: "message",
      id: eid,
      parentId: aid,
      message: { role: "toolResult", toolName: "bash", isError: true, content: [{ type: "text", text: `boom ${i}` }] },
    });
    prev = eid;
  }
  records.push(assistantTurn("final", prev, [{ name: "read", arguments: { path: "C:\\repo\\src\\Foo.cs", offset: 100, limit: 100 } }], 50000));
  records.push(assistantTurn("final2", "final", [{ name: "read", arguments: { path: "C:/repo/src/Foo.cs", offset: 300, limit: 100 } }], 66000));
  records.push(assistantTurn("final3", "final2", [{ name: "read", arguments: { path: "repo/src/Foo.cs", offset: 500, limit: 100 } }], 70000));

  const digest = buildSessionDigest(jsonl(records), "/x/s-cap.jsonl", 1000, 200);
  assert.ok(digest.frictionSignals.some((s) => s.kind === "inefficiency"), "inefficiency signal must survive even at cap");
  assert.equal(digest.frictionSnapshots?.length, 8);
  // The 9 error pairs (plus one repeated_tool among them) fill all 8 slots before the
  // inefficiency target is evaluated — nothing may be displaced.
  assert.ok(!digest.frictionSnapshots!.some((s) => s.kind === "inefficiency"), "inefficiency must not displace existing snapshots");
});

test("orchestration frames (taskflow task briefs) do not count as user corrections", () => {
  const brief = [
    "Task: Continue the SAME worker session. Cycle 1. HARD RULES: never call bd, never commit,",
    "never edit .beads/. If needsRepair is true, inspect .taskflow-mvp/gates.log and fix blockers.",
    "Status: {\"cycle\":1,\"done\":false,\"blockers\":[\"[-correctness] Acceptance requires a regression\"]}",
  ].join("\n");
  const content = jsonl([
    { type: "session", version: 3, id: "sess-orch" },
    { type: "message", id: "1", parentId: null, message: { role: "user", content: brief } },
    { type: "message", id: "2", parentId: "1", message: { role: "assistant", content: "ok" } },
    { type: "message", id: "3", parentId: "2", message: { role: "user", content: "wrong file — edit the skill, not the source" } },
  ]);

  const digest = buildSessionDigest(content, "/x/proj/s-orch.jsonl", 1000, 300);
  const corrections = digest.frictionSignals.filter((s) => s.kind === "user_correction");
  assert.equal(corrections.length, 1, "the real correction must still fire");
  assert.ok(corrections[0]!.detail.includes("wrong file"));
  assert.ok(!digest.frictionSignals.some((s) => s.kind === "user_correction" && s.detail.startsWith("Task:")));
});

function renderSignals(frictionSignals: { kind: "inefficiency" | "tool_error"; detail: string }[]): string {
  return formatSessionDigests([{ sessionId: "render", filePath: "", mtimeMs: 0, turnCount: 1, toolErrorCount: 0, frictionSignals, excerpts: [] }]);
}

test("digest rendering aggregates inefficiency signals beyond the cap", () => {
  const signals = Array.from({ length: 25 }, (_, i) => ({ kind: "inefficiency" as const, detail: `target churn calls=${i} context growth tokens=${i * 100} target-${i}` }));
  const output = renderSignals(signals);
  assert.equal((output.match(/  - \[inefficiency\]/g) ?? []).length, 21);
  assert.match(output, /\+5 more inefficiency signals \(worst: .*target-4/);
});

test("digest rendering leaves three inefficiency signals unaggregated", () => {
  const output = renderSignals([1, 2, 3].map(i => ({ kind: "inefficiency" as const, detail: `target-${i}` })));
  assert.equal((output.match(/  - \[inefficiency\]/g) ?? []).length, 3);
  assert.doesNotMatch(output, /more inefficiency signals/);
});

test("digest rendering leaves twenty inefficiency signals unaggregated (cap is inclusive)", () => {
  const signals = Array.from({ length: 20 }, (_, i) => ({ kind: "inefficiency" as const, detail: `context growth tokens=${1000 - i} target-${i}` }));
  const output = renderSignals(signals);
  assert.equal((output.match(/  - \[inefficiency\]/g) ?? []).length, 20);
  assert.doesNotMatch(output, /more inefficiency signals/);
});

test("digest rendering prioritizes context growth tokens", () => {
  // The call-heavy signal (calls=12, growth=50) sorts below every pure-growth signal;
  // swapping the sort keys would invert the order and fail this test.
  const output = renderSignals([
    { kind: "inefficiency" as const, detail: "context growth tokens=100 target-a" },
    { kind: "inefficiency" as const, detail: "context growth tokens=9 target-b" },
    { kind: "inefficiency" as const, detail: "context growth tokens=3 target-c" },
    { kind: "inefficiency" as const, detail: "context growth tokens=8 target-d" },
    { kind: "inefficiency" as const, detail: "context growth tokens=5 target-e" },
    { kind: "inefficiency" as const, detail: "context growth tokens=7 target-f" },
    { kind: "inefficiency" as const, detail: "context growth tokens=6 target-g" },
    { kind: "inefficiency" as const, detail: "context growth tokens=2 target-h" },
    { kind: "inefficiency" as const, detail: "target churn calls=12 context growth tokens=50 target-i" },
  ]);
  assert.deepEqual([...output.matchAll(/target-([a-i])/g)].map(m => m[1]), ["a", "i", "b", "d", "f", "g", "e", "c", "h"]);
});

test("digest rendering preserves non-inefficiency signals", () => {
  const output = renderSignals([{ kind: "tool_error", detail: "failure" }, ...Array.from({ length: 6 }, (_, i) => ({ kind: "inefficiency" as const, detail: `signal-${i}` }))]);
  assert.equal((output.match(/  - \[tool_error\] failure/g) ?? []).length, 1);
});
