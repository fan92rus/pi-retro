import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { materializeHarnessAgentDir } from "../extension/bench.ts";
import {
  defaultAgentDir,
  defaultAgentPath,
  defaultPiCommand,
  isOhMyPi,
} from "../extension/config.ts";

test("host detection defaults to upstream pi and detects oh-my-pi cleanly", () => {
  // Upstream pi (default)
  assert.equal(isOhMyPi({}, ["node", "/usr/local/bin/pi"]), false);
  assert.equal(defaultAgentDir({}, ["node", "/usr/local/bin/pi"]), "~/.pi/agent");
  assert.equal(defaultAgentPath("sessions", {}, ["node", "/usr/local/bin/pi"]), "~/.pi/agent/sessions");
  assert.equal(defaultPiCommand({}, ["node", "/usr/local/bin/pi"]), "pi");

  // oh-my-pi via omp executable or package path
  assert.equal(isOhMyPi({}, ["/usr/local/bin/omp"]), true);
  assert.equal(isOhMyPi({}, ["bun", "/home/u/.bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js"]), true);
  assert.equal(defaultAgentDir({}, ["/usr/local/bin/omp"]), "~/.omp/agent");
  assert.equal(defaultAgentPath("sessions", {}, ["/usr/local/bin/omp"]), "~/.omp/agent/sessions");
  assert.equal(defaultAgentPath("AGENTS.md", {}, ["/usr/local/bin/omp"]), "~/.omp/agent/AGENTS.md");
  assert.equal(defaultPiCommand({}, ["/usr/local/bin/omp"]), "omp");

  // Explicit PI_CODING_AGENT_DIR always wins for agent dir
  assert.equal(
    defaultAgentDir({ PI_CODING_AGENT_DIR: "/custom/agent" }, ["node", "/usr/local/bin/pi"]),
    "/custom/agent",
  );
  assert.equal(
    defaultAgentPath("pi-retro.json", { PI_CODING_AGENT_DIR: "/custom/agent" }, ["node", "/usr/local/bin/pi"]),
    path.join("/custom/agent", "pi-retro.json"),
  );
  assert.equal(
    isOhMyPi({ PI_CODING_AGENT_DIR: "/home/u/.omp/agent" }, ["node", "script.js"]),
    true,
  );
  assert.equal(
    defaultPiCommand({ PI_CODING_AGENT_DIR: "/home/u/.omp/agent" }, ["node", "script.js"]),
    "omp",
  );
});

test("materializeHarnessAgentDir copies oh-my-pi config/db files when present", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-retro-omp-bench-"));
  const fakeOmpAgent = path.join(tmpRoot, "omp-agent");

  try {
    fs.mkdirSync(fakeOmpAgent, { recursive: true });
    fs.writeFileSync(path.join(fakeOmpAgent, "config.yml"), "model: default\n", "utf8");
    fs.writeFileSync(path.join(fakeOmpAgent, "models.yml"), "providers: {}\n", "utf8");
    fs.writeFileSync(path.join(fakeOmpAgent, "agent.db"), "sqlite-placeholder", "utf8");
    fs.writeFileSync(path.join(fakeOmpAgent, "agent.db-wal"), "wal-placeholder", "utf8");
    // Unrelated files must not be copied
    fs.writeFileSync(path.join(fakeOmpAgent, "pi-retro.json"), "{}\n", "utf8");

    const materialized = materializeHarnessAgentDir(
      [{ path: "AGENTS.md", content: "# Harness\n" }],
      fakeOmpAgent,
    );
    try {
      assert.equal(fs.existsSync(path.join(materialized, "config.yml")), true);
      assert.equal(fs.existsSync(path.join(materialized, "models.yml")), true);
      assert.equal(fs.existsSync(path.join(materialized, "agent.db")), true);
      assert.equal(fs.existsSync(path.join(materialized, "agent.db-wal")), true);
      assert.equal(fs.existsSync(path.join(materialized, "agent.db-shm")), false);
      assert.equal(fs.existsSync(path.join(materialized, "pi-retro.json")), false);
      assert.equal(fs.existsSync(path.join(materialized, "AGENTS.md")), true);
    } finally {
      fs.rmSync(materialized, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
