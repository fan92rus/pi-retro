import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const templateDir = path.join(repoRoot, "harness-template");
const targetDir = path.resolve(process.argv[2] ?? path.join(repoRoot, "harness"));

function hasGitConfig(cwd: string, key: string): boolean {
  try {
    const out = execFileSync("git", ["config", "--get", key], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.length > 0;
  } catch {
    return false;
  }
}

if (fs.existsSync(path.join(targetDir, ".git"))) {
  console.log(`Harness git repo already initialized at ${targetDir}`);
  process.exit(0);
}

if (!fs.existsSync(templateDir)) {
  console.error(`Missing harness-template directory at ${templateDir}`);
  process.exit(1);
}

fs.mkdirSync(targetDir, { recursive: true });
fs.cpSync(templateDir, targetDir, { recursive: true, force: false });

execFileSync("git", ["init", "-b", "main"], { cwd: targetDir, stdio: "inherit" });

if (!hasGitConfig(targetDir, "user.name")) {
  execFileSync("git", ["config", "user.name", "pi-retro"], { cwd: targetDir });
}
if (!hasGitConfig(targetDir, "user.email")) {
  execFileSync("git", ["config", "user.email", "pi-retro@local"], { cwd: targetDir });
}

execFileSync("git", ["add", "-A"], { cwd: targetDir, stdio: "inherit" });
execFileSync("git", ["commit", "-m", "chore: initialize pi-retro harness"], {
  cwd: targetDir,
  stdio: "inherit",
});

console.log(`\nInitialized pi-retro harness repo at ${targetDir}`);
