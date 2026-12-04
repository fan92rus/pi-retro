# pi-retro — Blueprint

A lean, Harness²-inspired offline improvement loop for `pi` (and optionally `opencode`), implemented as a self-contained TypeScript pi extension with a git-versioned harness repo.

## 1. Core Principles

1. **No change to normal sessions** — you use `pi` normally; improvements happen offline when you run `/retro`.
2. **Judge model gates changes (no human diff review)** — a separate Judge model (`judge !== proposer`) decides `adopt` or `reject`. Adopted proposals are auto-committed and reloaded; you only see a concise summary + commit SHAs.
3. **Full git history for anti-oscillation** — the harness lives in its own dedicated git repo (pure harness evolution, zero extension-code commits). Both Proposer and Judge receive the **complete git history** (commits, rationales, diffs, reverts) plus `DECISIONS.md` (rejected proposals) so the loop never bounces between solutions.
4. **Harness²-style editable surface, kept lean** — not limited to `AGENTS.md`: supports instructions, guardrails, skills, prompts, and scripts inside the harness repo. No heavy live multi-arm replay sweeps or SQLite databases — **git is the state store**.
5. **Model-agnostic** — supports any OpenAI-compatible endpoint (LM Studio, llama.cpp, OpenRouter, OpenAI) and Anthropic via Node's built-in `fetch`. No hardcoded provider.
6. **Safety boundaries**:
   - The extension is the **immutable control plane** — it never edits itself.
   - `~/.pi/agent/auth.json` is never inside any git repo.
   - Secrets are scrubbed from session transcripts before any LLM call.
   - Judge failure / invalid output ⇒ **never auto-adopted**.
   - Every adopted proposal is **one atomic commit on `main`** so rollback is always a single `/retro revert <sha>` (which itself enters git history).

---

## 2. Project Layout (`~/Projekte/pi-retro`)

```
~/Projekte/pi-retro/
├── PLAN.md                    # This blueprint
├── package.json               # TypeScript + node:test (zero heavy SDKs)
├── tsconfig.json
├── extension/                 # Immutable pi extension (control plane)
│   ├── index.ts               # Factory: /retro commands + resources_discover
│   ├── config.ts              # Loads ~/.pi/agent/pi-retro.json + validation
│   ├── sessions.ts            # Pi JSONL v3 active-branch parser + friction extractor
│   ├── scrub.ts               # Secret redaction (keys, tokens, auth headers, paths)
│   ├── history.ts             # Reads FULL git history + DECISIONS.md from harness/
│   ├── llm.ts                 # Model-agnostic HTTP client (OpenAI-compat + Anthropic)
│   ├── retro.ts               # Propose (Model A) → Judge (Model B) → Apply/Log loop
│   ├── git.ts                 # Atomic commits (1 per adopted proposal) + revert
│   └── harness.ts             # Reads/validates/applies edits to the harness tree
├── test/                      # Unit + integration tests (mock LLM, temp git repo)
│   ├── sessions.test.ts
│   ├── scrub.test.ts
│   ├── history.test.ts
│   └── retro.test.ts
└── harness/                   # SEPARATE git repo (initialized with its own .git)
    ├── AGENTS.md              # Core instructions, guardrails, tool guidance
    ├── DECISIONS.md           # Judge-rejected proposals + reasons (anti-oscillation)
    ├── skills/                # Auto-discovered by pi via resources_discover
    └── prompts/               # Auto-discovered by pi via resources_discover
```

### Wiring into `pi`
- **Extension discovery**: symlink `~/.pi/agent/extensions/pi-retro` → `~/Projekte/pi-retro/extension` (or pass `--extension ~/Projekte/pi-retro/extension/index.ts`).
- **Skills & prompts**: dynamically exposed via `pi.on("resources_discover", ...)` returning `{ skillPaths: ["<harnessRepo>/skills"], promptPaths: ["<harnessRepo>/prompts"] }`.
- **AGENTS.md**: symlink `~/.pi/agent/AGENTS.md` → `~/Projekte/pi-retro/harness/AGENTS.md` (keeps `~/.pi/agent/auth.json` untouched and out of git).

---

## 3. Configuration (`~/.pi/agent/pi-retro.json`)

```json
{
  "harnessRepo": "~/Projekte/pi-retro/harness",
  "sessionsDir": "~/.pi/agent/sessions",
  "stateFile": "~/.pi/agent/pi-retro-state.json",
  "proposer": {
    "provider": "openai-compatible",
    "baseUrl": "http://localhost:1234/v1",
    "model": "qwen2.5-coder-32b",
    "apiKeyEnv": "OPENAI_API_KEY"
  },
  "judge": {
    "provider": "openai-compatible",
    "baseUrl": "http://localhost:1234/v1",
    "model": "llama-3.3-70b",
    "apiKeyEnv": "OPENAI_API_KEY"
  },
  "maxProposalsPerRun": 3,
  "maxExcerptChars": 500
}
```

- Supported `provider` values: `"openai-compatible"` (works with OpenAI, OpenRouter, LM Studio, llama.cpp, vLLM, Ollama) and `"anthropic"`.
- Validation enforces **`proposer.model !== judge.model`** (or different provider+model) so a model never grades its own homework.
- `stateFile` stores only the last-processed session cursor (`lastRunIso`, processed session IDs/mtimes).

---

## 4. Pipeline Specification

### Step 1: Collect Sessions (`sessions.ts` + `scrub.ts`)
- Scan `~/.pi/agent/sessions/<project-dir>/*.jsonl` modified since `lastRunIso`.
- Parse Pi v3 JSONL format:
  - Header line: `{"type": "session", "version": 3, "id": "...", "cwd": "...", "timestamp": "..."}`
  - Entries form a tree via `id` / `parentId`. Walk backwards from the last entry to root to get the **active branch** only (guards against cycles).
  - Keep `type === "message"` for roles `user`, `assistant` (text + `toolCall` names), and `toolResult` (`toolName`, `isError`, text). Drop `compaction`, `usage`, `label`, `custom`, etc.
- Extract compact session digests focusing on **friction signals**:
  - Tool errors (`isError: true`)
  - Repeated retries / user corrections / rephrases / aborts
  - Truncated excerpts (`maxExcerptChars` per turn)
- Run `scrub.ts` over all extracted text to redact API keys, JWTs, bearer tokens, private key blocks, `.env` secrets, and passwords before any LLM call.

### Step 2: Load Full Git History (`history.ts`)
- Run in `harnessRepo`:
  - `git log --reverse --stat --format="=== COMMIT %H %aI ===%n%B"` (and include diffs `-p` for full visibility; if total history ever exceeds a configurable token budget, keep **all** commit headers/rationales/stats + full diffs for the most recent commits and any reverted commits).
  - Read `DECISIONS.md` in full (every previously rejected proposal + judge reason).
- Read the current harness tree (all files under `harnessRepo`, excluding `.git/`).

### Step 3: Propose (`Model A`, `retro.ts`)
- Input: current harness tree + full git history + `DECISIONS.md` + scrubbed session friction digests.
- Prompt rules:
  - Propose `0` to `maxProposalsPerRun` small, targeted changes: `add`, `update`, `expand`, or `shrink` (explicitly allowed to prune bloat or propose 0 changes).
  - Every proposal must cite concrete session evidence (session ID + quote/pattern) and state why it is general (not one-off).
  - **Anti-oscillation rule**: check the entire git history and `DECISIONS.md`; never re-introduce a reverted or rejected idea unless new evidence directly addresses the original failure reason.
- Output: strict JSON array of proposals:
  ```json
  [
    {
      "id": "tighten-test-rule",
      "action": "update",
      "path": "AGENTS.md",
      "title": "Run targeted tests before full suite",
      "rationale": "...",
      "evidence": ["session abc: user corrected agent for running full suite 3x"],
      "historyCheck": "No prior commit or rejected decision conflicts with this.",
      "content": "<full new file content, or null for delete>"
    }
  ]
  ```

### Step 4: Judge (separate agent, `retro.ts`)
- The judge is always a **separate agent**: its own stateless call, its own system prompt, no shared context with the proposer.
- A different model than the proposer helps (fewer shared blind spots), but never at the cost of judge strength: a weaker judge is worse than the same strong model judging independently.
- Evaluates each proposal independently against:
  1. Session evidence (is the problem real and recurring, or a one-off?)
  2. Current harness tree (does it contradict or bloat existing rules?)
  3. **Full git history + `DECISIONS.md`** (is this oscillating back to a reverted/rejected state?)
  4. Scope safety (relative path inside `harnessRepo`, no `.git` or path traversal, no self-editing extension code).
- Output: strict JSON `{ "verdict": "adopt" | "reject", "reason": "...", "oscillationRisk": "none" | "low" | "high" }`.
- **Fail-closed**: network error, malformed JSON, or invalid path ⇒ skip proposal (never auto-adopt).

### Step 5: Apply, Commit, Reload (`git.ts` + `index.ts`)
- For each **`adopt`** proposal:
  - Write/delete the file inside `harnessRepo`.
  - Stage and commit **one atomic commit on `main`**:
    ```
    retro(<action>): <title>

    Component: <path>
    Action: <action>
    Proposer: <proposer.model>
    Judge: <judge.model> (verdict: adopt)

    Rationale:
    <rationale>

    Evidence:
    - <evidence...>

    Judge-Notes:
    <judge.reason>
    ```
- For each **`reject`** proposal:
  - Append a structured entry to `DECISIONS.md` (date, title, path, rationale summary, judge rejection reason) and commit it (`retro(reject): record rejected proposal <id>`) so future runs see it in git history.
- Update `stateFile` cursor.
- If any proposal was adopted, call `await ctx.reload(); return;` so `pi` immediately picks up the updated harness.
- Notify user with a compact summary (adopted titles + short SHAs, rejected count, skipped count — **no diffs**).

---

## 5. Commands (`extension/index.ts`)

| Command | Behavior |
|---|---|
| `/retro` | Run the full loop on sessions since last run; auto-commit judge-approved changes, log rejections, reload, print concise summary |
| `/retro dry-run` | Run Collect → Propose → Judge without committing anything; print verdicts |
| `/retro status` | Show harness repo path, proposer/judge models, last run timestamp, and last 5 harness commits |
| `/retro revert <sha>` | Run `git revert --no-edit <sha>` in `harnessRepo`, reload pi, confirm revert (now visible to future `/retro` runs) |

---

## 6. Milestones

- **M1 — Scaffold & Harness Repo**: `package.json`, `tsconfig.json`, `harness/` git repo (`AGENTS.md`, `DECISIONS.md`, `skills/`, `prompts/`), `config.ts`, `scrub.ts`, `sessions.ts` + unit tests.
- **M2 — Git History & Apply Engine**: `history.ts` (full git log reader) + `git.ts` (atomic commit + revert) + `harness.ts` (path-safe tree read/write) + integration tests on a temp git repo.
- **M3 — LLM Client & Retro Loop**: `llm.ts` (OpenAI-compatible + Anthropic via Node `fetch`) + `retro.ts` (Propose → Judge → Apply/Reject loop) + end-to-end tests with mock LLM responses (including anti-oscillation & judge-failure cases).
- **M4 — Pi Extension Wiring**: `extension/index.ts` (`/retro`, `/retro dry-run`, `/retro status`, `/retro revert <sha>`, `resources_discover`, `ctx.reload()`), symlink setup instructions, and live smoke test.
