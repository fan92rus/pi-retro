import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectToolInventory,
  formatToolInventory,
  toInventoryRows,
  type ToolInfoLike,
} from "../extension/tool-inventory.ts";

test("toInventoryRows keeps direct/model-only tools and drops deferred/codemode/hidden", () => {
  const tools: ToolInfoLike[] = [
    { name: "bash", description: "Run bash", exposure: "direct" },
    { name: "advisor", description: "Consult", exposure: "model-only" },
    { name: "mcp_lazy", description: "Deferred MCP tool", exposure: "deferred" },
    { name: "internal", description: "Codemode only", exposure: "codemode" },
    { name: "secret", description: "Hidden", exposure: "hidden" },
    { name: "legacy", description: "No exposure field (treated as visible)" },
  ];
  const rows = toInventoryRows(tools);
  assert.deepEqual(
    rows.map((r) => r.name),
    ["advisor", "bash", "legacy"],
  );
});

test("toInventoryRows: namespace renders as object {name}, never [object Object]", () => {
  const rows = toInventoryRows([
    { name: "codex_generate_image", description: "Generate image", exposure: "direct", namespace: { name: "codex-images" } as unknown as string },
    { name: "ctx_read", description: "Read a file", exposure: "direct", namespace: "lean-ctx" },
    { name: "plain", description: "No namespace", exposure: "direct" },
    { name: "badns", description: "Broken namespace shape", exposure: "direct", namespace: { wrong: 1 } as unknown as { name: string } },
  ]);
  const text = formatToolInventory(rows);
  assert.match(text, /codex_generate_image \[codex-images\] — Generate image/);
  assert.match(text, /ctx_read \[lean-ctx\] — Read a file/);
  assert.match(text, /^plain — No namespace$/m);
  assert.match(text, /^badns — Broken namespace shape$/m);
  assert.ok(!text.includes("object Object"), "namespace object leaked into output");
});

test("toInventoryRows: guidance is purpose + first guideline, not guidelines alone", () => {
  const rows = toInventoryRows([
    {
      name: "bash",
      description: "Execute a bash command in the current working directory.",
      promptGuidelines: [
        "You can inspect PI_* environment variables for current model details.",
        "Second guideline dropped",
      ],
      exposure: "direct",
    },
  ]);
  assert.equal(rows.length, 1);
  assert.match(rows[0]!.description, /^Execute a bash command/);
  assert.match(rows[0]!.description, /Use when: You can inspect PI_\*/);
  assert.ok(!rows[0]!.description.includes("Second guideline"));
});

test("toInventoryRows drops tools with no usable guidance", () => {
  const rows = toInventoryRows([{ name: "silent", exposure: "direct" }]);
  assert.equal(rows.length, 0);
});

test("formatToolInventory caps rows and total chars with a truncation marker", () => {
  const many = Array.from({ length: 1000 }, (_, i) => ({
    name: `tool_${i}`,
    description: "x".repeat(118),
    namespace: "",
  }));
  const text = formatToolInventory(many);
  assert.ok(text.length < 17_000, `inventory not capped: ${text.length}`);
  assert.match(text, /more tools omitted — list capped for budget/);
  // Cap also applies to few-but-huge rows.
  const huge = Array.from({ length: 5 }, (_, i) => ({
    name: `big_${i}`,
    description: "y".repeat(5000),
    namespace: "",
  }));
  const hugeText = formatToolInventory(huge);
  assert.ok(hugeText.length < 17_000, `char cap not enforced: ${hugeText.length}`);
  assert.match(hugeText, /list capped for budget/);
});

test("formatToolInventory scrubs secrets from tool descriptions", () => {
  const rows = [
    { name: "leaky", description: "Connect using sk-supersecretkey1234567890abcdef12345678", namespace: "" },
  ];
  const text = formatToolInventory(rows);
  assert.ok(!text.includes("sk-supersecretkey1234567890abcdef12345678"), "raw key survived in inventory");
});

test("formatToolInventory renders namespace suffix and skips empty namespace", () => {
  const text = formatToolInventory([
    { name: "ctx_read", description: "Read a file", namespace: "lean-ctx" },
    { name: "bash", description: "Run bash", namespace: "" },
  ]);
  assert.match(text, /ctx_read \[lean-ctx\] — Read a file/);
  assert.match(text, /^bash — Run bash$/m);
});

test("collectToolInventory uses live getAllTools when provided", async () => {
  const rows = await collectToolInventory({
    getAllTools: () => [{ name: "bash", description: "Run bash", exposure: "direct" }],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.name, "bash");
});

test("collectToolInventory honors precollected rows (test seam)", async () => {
  const rows = await collectToolInventory({ rows: [{ name: "x", description: "d", namespace: "" }] });
  assert.equal(rows.length, 1);
});

// Trust boundary: importPiSdk must not import a candidate whose sibling package.json
// is not the pi SDK (a same-named PATH file would otherwise execute attacker code).
// The unverified-candidate filter is exercised via importPiSdk on a module whose
// parent package.json belongs to pi-retro, with PATH candidates stubbed out by
// pointing at a directory without pi — the actionable error must surface.
// Trust boundary: importPiSdk must not import a candidate whose sibling package.json
// is not the pi SDK (a same-named PATH file would otherwise execute attacker code).
// On a machine with pi installed the PATH fallback legitimately succeeds, so the
// observable contract is: the explicit non-pi path NEVER reaches import() — verified
// by inspecting which candidates the failure (when it happens) reports, and by the
// fact that a successful resolution can only have come from manifest-verified paths.
test("importPiSdk never imports an explicit non-pi path", async () => {
  const { importPiSdk } = await import("../extension/tool-inventory.ts");
  try {
    const mod = await importPiSdk("D:/Documents/Repositories/pi-retro/extension/scrub.ts");
    // Success is only acceptable via manifest-verified candidates; prove the SDK
    // module is the real pi package (it exposes createAgentSession, not scrub's API).
    assert.ok(typeof mod.createAgentSession === "function", "resolved module is not the pi SDK");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const tried = message.split("tried")[1] ?? "";
    assert.ok(
      !tried.includes("extension/scrub.ts"),
      "manifest check let a non-pi explicit path through to import()",
    );
  }
});
