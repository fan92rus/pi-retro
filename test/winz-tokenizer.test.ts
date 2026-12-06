import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// @ts-ignore - plain JS module has no declaration file
import { createWinzTokenizer, normalizeWinzling } from "../scripts/winz-tokenizer.mjs";

const golden = JSON.parse(await readFile(new URL("./fixtures/winzling-golden.json", import.meta.url), "utf8"));
const assets = JSON.parse(await readFile(new URL("./fixtures/winzling-tokenizer-assets.json", import.meta.url), "utf8"));
const tokenizer = createWinzTokenizer(assets.vocab, assets.merges);

test("WinzTokenizer reproduces all 657 authoritative token-ID cases", () => {
  const cases = Object.entries(golden.tokenOracle) as Array<[string, number[]]>;
  assert.equal(cases.length, 657);
  const bad: string[] = [];
  for (const [text, expected] of cases) {
    const actual = tokenizer.encode(text) as number[];
    if (actual.length !== expected.length || !actual.every((id, i) => id === expected[i])) {
      bad.push(text.slice(0, 60));
    }
  }
  assert.deepEqual(bad, []);
});

test("normalizer follows the C# contract for spaces and bare newlines", () => {
  assert.equal(normalizeWinzling("a b"), "▁a▁b");
  assert.equal(normalizeWinzling("a\nb"), "▁a\n▁b");
  assert.equal(normalizeWinzling("a\n b"), "▁a\n▁b");
});
