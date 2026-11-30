import path from "node:path";
import { fileURLToPath } from "node:url";
import { setupHarnessRepo } from "../extension/setup.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const targetDir = path.resolve(process.argv[2] ?? path.join(repoRoot, "harness"));

const result = setupHarnessRepo(targetDir);
if (result.initialized) {
  console.log(`\nInitialized pi-retro harness repo at ${result.harnessRepo}`);
} else {
  console.log(`Harness git repo already initialized at ${result.harnessRepo}`);
}
