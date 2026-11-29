# pi-retro

A lean, Harness²-inspired offline improvement loop for `pi`. Normal sessions stay untouched; when you run `/retro`, a **Proposer** model analyzes scrubbed session friction against your full harness git history, and a separate **Judge** model gates every change (`adopt` or `reject`) before auto-committing and reloading `pi`.

## Quickstart

Requires **Node.js >= 22.6** (zero runtime dependencies).

### 1. Install into `pi`

> Copy & run in your terminal (use GitHub's copy button on the right):

```bash
pi install git:github.com/lifetime42/pi-retro
```

*(For local development, you can also load directly via `pi --extension ~/pi-retro/extension/index.ts` or symlink `~/.pi/agent/extensions/pi-retro` → `~/pi-retro/extension`.)*

### 2. Configure inside `pi`

Run `/retro setup` inside `pi` to pick your **Proposer** and **Judge** models directly from `pi`'s model list (just like `/model`), set your harness repo path (default `~/.pi/agent/pi-retro-harness`), add an optional external git remote, and link `AGENTS.md`:

```text
/retro setup
```

> **Tip:** You can also just ask `pi` in chat (e.g., *"Configure pi-retro with Qwen 32B as proposer and Claude Sonnet as judge"*) — the extension registers a `pi_retro_configure` tool so `pi` can write and validate `~/.pi/agent/pi-retro.json` for you.

*(Prefer terminal setup? `npm run setup` is also available when cloned locally.)*

### 3. Verify & Run

Inside `pi`:

```text
/retro status    # Verify config, models, and recent harness commits
/retro dry-run   # Preview proposals & judge verdicts without committing
/retro           # Run the loop, commit adopted changes, log rejections, and reload
```

If an adopted change isn't helpful, roll it back cleanly with one command:

```text
/retro revert <sha>
```

The revert commit enters git history so future `/retro` runs won't oscillate back to it.

---

## Commands

| Command | Behavior |
|---|---|
| `/retro` | Collect new sessions since last run → Propose → Judge → auto-commit adopted changes (1 atomic commit each), log rejections to `DECISIONS.md`, reload `pi`, and print a summary with the conclusion and per-proposal judge reasons. Shows a blocking live progress screen (step, active model, elapsed, ETA) that previews the proposals under discussion, what is being judged right now, and the latest verdict; **Esc stops and saves a checkpoint** — run `/retro` again to resume. If a checkpoint exists, `/retro` resumes it automatically. The final outcome — including stops and failures — is also persisted as a permanent entry in the session transcript (like tool output), so nothing is lost when the progress screen closes; it survives reloads and session resume. The proposer's proposals and each judge verdict are streamed into the transcript **live** as expandable entries (compact header by default, full rationale/evidence/reasoning on expand, just like pi tool calls/results) — without ever being sent to the main model. |
| `/retro setup` | Interactive in-`pi` setup wizard for harness repo, optional external git remote, Proposer & Judge models, config, and `AGENTS.md` symlink |
| `/retro dry-run` | Run Collect → Propose → Judge without committing or advancing the session cursor |
| `/retro bench [sha]` | Run the lightweight policy + friction replay benchmark in `harness/evals/` (or A/B compare `HEAD` against commit `<sha>`) |
| `/retro status` | Show harness repo path, proposer/judge models, limits, eval counts, last run timestamp, and last 5 harness commits |
| `/retro revert <sha>` | Run `git revert --no-edit <sha>` in the harness repo and reload `pi` |
| `/retro discard` | Drop the saved checkpoint of an interrupted run (next `/retro` starts fresh) |
| `/retro reset` | Clear the session cursor (`lastRunIso` + processed map) and any checkpoint so the next `/retro` re-scans **all** sessions. Harness history (adopted commits + `DECISIONS.md`) is preserved, so anti-oscillation stays intact. |

## How It Works

1. **Collect & Scrub** (`extension/sessions.ts`, `extension/scrub.ts`): Scans new Pi JSONL v3 sessions, walks only the active `parentId` branch, extracts friction signals (tool errors, repeated retries, user corrections, aborts), truncates excerpts, and redacts API keys, JWTs, auth headers, private keys, `.env` secrets, and local usernames.
2. **Full History Anti-Oscillation** (`extension/history.ts`): Loads the complete git history of `harness/` (including reverts and diffs) plus `harness/DECISIONS.md` (all previously rejected proposals).
3. **Issues → Proposals → Judge** (`extension/retro.ts`, `extension/llm.ts`): Model A first spots a list of generalizable **issues** (problems + evidence), shown to you so you know what's coming. Then, per issue, Model A drafts one **proposal** (solution: `add`/`update`/`expand`/`shrink`) and Model B independently rules on it for evidence, harness quality, oscillation risk, path safety, and token ROI — before the next issue is drafted. Uncapped by default (`maxProposalsPerRun: 0`).
4. **Apply & Reload** (`extension/harness.ts`, `extension/git.ts`, `extension/index.ts`): Adopted proposals become individual atomic commits on `main`; rejected proposals are logged to `DECISIONS.md` and committed; `pi` reloads automatically.

## Safety Boundaries

- The extension (`extension/`) is an immutable control plane and never edits itself.
- All edits are strictly path-checked inside `harness/` (no `..`, absolute paths, `.git`, symlink escapes, editing `evals/`, or deleting `DECISIONS.md`).
- `~/.pi/agent/auth.json` is never placed in git.
- Judge failures (network errors, malformed JSON, unsafe paths) **fail closed** — proposals are skipped and never auto-adopted.

## Documentation

- [Configuration Reference](./docs/configuration.md) — all config options, provider recipes (LM Studio, llama.cpp, Ollama, OpenRouter, OpenAI, Anthropic), and state cursor details
- [Architecture & Pipeline](./docs/architecture.md) — active-branch JSONL v3 parsing, friction heuristics, secret scrubbing, anti-oscillation git history, and Proposer/Judge contracts
- [Harness Repository Guide](./docs/harness-guide.md) — managing `AGENTS.md`, `skills/`, `prompts/`, manual commits, and rollbacks
- [Troubleshooting](./docs/troubleshooting.md) — common config, provider, fail-closed judge, and revert issues
- [Blueprint](./PLAN.md) — original design specification

## Development

Requires Node.js >= 22.6 (zero runtime dependencies).

```bash
npm test          # Run unit & integration tests (node --test)
npm install       # Optional: install @types/node + typescript for typechecking
npm run typecheck # Run tsc --noEmit
```

See [PLAN.md](./PLAN.md) for the full architecture blueprint.
