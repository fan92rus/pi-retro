// Zero-token gate for the review-fix-loop: typecheck + full suite with the
// two known pre-existing Windows failures allowed. Exits 0 only when the
// branch diff, typecheck and the expected test baseline all hold.
import { execFileSync } from "node:child_process";

const repo = "D:/Documents/Repositories/pi-retro";
const shell = (script) => execFileSync("cmd.exe", ["/d", "/s", "/c", script], {
  cwd: repo, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
});
const run = (cmd, args) =>
  execFileSync(cmd, args, { cwd: repo, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });

const diff = run("git", ["diff", "--stat", "main...HEAD"]);
if (!diff.includes("files changed")) throw new Error("no branch diff vs main");

const typecheck = shell("npm run typecheck");
if (!typecheck.includes("tsc --noEmit")) throw new Error("typecheck did not run");

let tests = "";
try {
  tests = shell("node --test test/*.test.ts");
} catch (error) {
  tests = `${error.stdout ?? ""}${error.stderr ?? ""}`;
}
tests = tests.replace(/\r\n/g, "\n");
const failures = [...tests.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
const allowed = [
  "materializeHarnessAgentDir and createPiCliRunner execute headless pi in isolated temp dirs",
  "validateSkillEdit enforces pi's SKILL.md layout; scripts land executable inside a skill",
];
const unexpected = failures.filter((f) => !allowed.includes(f));
if (unexpected.length) throw new Error(`unexpected test failures: ${unexpected.join(", ")}`);
if (failures.length !== allowed.length) throw new Error(`expected ${allowed.length} known Windows failures, got ${failures.length}`);
const totals = tests.match(/^# tests (\d+)\n(?:# .*\n)*?# pass (\d+)\n# fail (\d+)/m);
if (!totals || Number(totals[3]) !== failures.length) {
  throw new Error(`unexpected test totals: ${totals?.slice(1).join("/") ?? "none"}`);
}
console.log(`GATES_OK typecheck=0 tests=${totals[1]}/${totals[2]}/${totals[3]} known-windows=${failures.length}`);
