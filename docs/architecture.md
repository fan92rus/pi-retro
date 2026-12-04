# Architecture & Pipeline

`pi-retro` separates the **immutable control plane** (`extension/`) from the **mutable harness** (`harness/`). The harness lives in its own dedicated git repository so git history is pure harness evolution with zero extension-code noise.

## Pipeline Overview

```mermaid
flowchart TD
    S["Pi v3 Sessions<br/>(*.jsonl)"] --> C["1. Collect & Scrub<br/>(sessions.ts + scrub.ts)"]
    H["Harness Git Repo<br/>(history.ts + harness.ts)"] --> I["2. Issue Spotter (Model A)<br/>spot issues & save checkpoint"]
    C --> I

    subgraph Loop ["3. Per-Issue Loop (sequential, checkpointed)"]
        D["Draft Proposal (Model A)<br/>against staged candidate tree"]
        G{"Safety & Token Budget<br/>path check · AGENTS.md cap · ROI brief"}
        J{"Independent Judge (Model B)<br/>evidence · quality · anti-oscillation · ROI"}
        ST["Stage in Memory<br/>update candidate tree"]
        RJ["Log to DECISIONS.md<br/>& commit rejection"]
        SK1["Skip<br/>(Fail-Closed)"]

        D --> G
        G -->|unsafe / over budget| SK1
        G -->|pass| J
        J -->|adopt| ST
        J -->|reject| RJ
        J -->|error / invalid| SK1
    end

    I -->|"for each issue"| D
    H -.->|"history & rules"| D
    H -.->|"history & rules"| J

    ST -->|"after loop: all staged changes"| B{"4. Batch A/B Benchmark Gate<br/>(bench.ts: headless pi HEAD vs candidate)"}
    B -->|"pass (or no evals)"| A["5. Apply & Commit<br/>1 atomic commit per change<br/>+ auto-capture friction evals"]
    B -->|regression| RB["Reject Whole Batch<br/>log all to DECISIONS.md"]
    B -->|error| SK2["Skip Batch<br/>(Fail-Closed)"]

    A --> RL["Save Cursor, Clear Checkpoint<br/>& ctx.reload()"]
    RB --> SC["Save Cursor &<br/>Clear Checkpoint"]
    SK2 --> SC
```

---

## Stage 1: Session Collection & Secret Scrubbing

Implemented in `extension/sessions.ts` and `extension/scrub.ts`.

### Active-Branch Parsing (Pi JSONL v3)

Pi v3 session files store a tree of entries linked by `id` and `parentId`. When a user branches or retries mid-session, abandoned branches remain in the file.

`parseSessionJsonl()`:
1. Reads the `{"type": "session", "version": 3, ...}` header.
2. Indexes all entries by `id` and walks backwards from the last entry via `parentId` to the root, using a `Set<string>` cycle guard.
3. Reverses to chronological order so **only the active branch** is analyzed.
4. Keeps `type === "message"` entries for roles `user`, `assistant` (text + `toolCall` names), and `toolResult` (`toolName`, `isError`, text). Drops `compaction`, `usage`, `label`, `custom`, and metadata records.

### Friction Signal Extraction

To keep prompts compact and high-signal, `buildSessionDigest()` extracts:
- **`tool_error`**: any `toolResult` with `isError: true`.
- **`repeated_tool`**: 3+ consecutive assistant turns invoking the same tool call signature.
- **`user_correction`**: user messages matching correction/abort patterns (e.g., *"no, don't..."*, *"instead of"*, *"try again"*, *"revert that"*) or short follow-ups immediately after a tool error.
- **`abort`**: assistant turns with `stopReason: "aborted"` or `"error"`.

Every turn excerpt is truncated to `maxExcerptChars`.

### Secret Scrubbing

Before any session text reaches an LLM, `scrubSecrets()` redacts:
- PEM / OpenSSH private key blocks (`[REDACTED_PRIVATE_KEY]`)
- JWTs (`[REDACTED_JWT]`)
- `Authorization: Bearer|Basic|Token` headers (`[REDACTED_AUTH]`) and standalone Bearer tokens (`[REDACTED_TOKEN]`)
- URLs with embedded `user:pass@` credentials (`[REDACTED_CREDENTIALS]@`)
- Provider API keys: OpenAI (`sk-...`), Anthropic (`sk-ant-...`), OpenRouter (`sk-or-v1-...`), GitHub (`ghp_...`, `github_pat_...`), GitLab (`glpat-...`), AWS (`AKIA...`), Google (`AIza...`), Slack (`xox...`), Stripe (`pk_live_`, `rk_live_`), HuggingFace (`hf_...`), npm (`npm_...`)
- `.env` / config assignments matching `API_KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PRIVATE_KEY`, `DATABASE_URL`, etc. (`[REDACTED_SECRET]`)
- Local usernames in `/home/<user>/` and `/Users/<user>/` paths (`~/`)

---

## Stage 2: Full Git History & Anti-Oscillation

Implemented in `extension/history.ts`.

To prevent the improvement loop from bouncing between conflicting rules, **both** Proposer and Judge receive:
1. **Complete git history** of `harness/` in chronological order (`git log --reverse -p --stat`), including commit rationales, evidence, judge notes, and any `/retro revert` commits.
2. **`DECISIONS.md`** in full, recording every proposal previously rejected by the Judge and why.
3. **Current harness tree** (every file in `harness/`, excluding `.git/` and `.gitkeep`).

### History Budget Fallback

If the full diff log exceeds `maxHistoryChars` (default `60,000`), `loadHarnessHistory()` automatically switches to budgeted mode:
- Keeps **all** commit headers, rationales, and `--stat` summaries across the entire history.
- Includes **full diffs** for the 10 most recent commits **and** every revert commit (commits whose body starts with `Revert ` or mentions `This reverts commit`).

---

## Stage 3: Issue Spotter, Proposer & Judge Contracts

Implemented in `extension/retro.ts`, `extension/prompts.ts`, `extension/roi.ts`, and `extension/llm.ts`. Model A runs in **two phases**:

1. **Issue spotting** — collect a list of distinct, generalizable *problems* (with session evidence), not solutions. The count and list are shown to the user and saved to the checkpoint before any drafting begins, so they know what is coming and can stop/resume with `Esc`.
2. **Drafting & Judging** — for each issue, in order, draft one complete *proposal* (solution) against the staged candidate tree; path safety, the `AGENTS.md` token budget, and the historical-savings ROI brief are evaluated; then the Judge rules on it before the next issue is drafted. Judge-adopted proposals are staged in memory (for the end-of-run batch benchmark), while rejections are committed immediately to `DECISIONS.md`.

### Issue Spotter (Model A, phase 1) Output Schema

A strict JSON array of `0` to `maxProposalsPerRun` issues (`0` = unlimited; `[]` is encouraged when there is no generalizable friction). Issues describe the problem only — no file, action, or solution:

```json
[
  {
    "id": "full-suite-timeouts",
    "title": "Agent runs the full test suite and times out",
    "description": "Recurring across projects: iterating on one module triggers the whole suite, causing slow timeouts and user corrections.",
    "evidence": ["session abc: user corrected agent for running full suite"]
  }
]
```

### Proposer (Model A, phase 2) Output Schema

For each issue the Proposer returns a single strict JSON object — the full proposal (solution), choosing the action and path itself:

```json
{
  "id": "tighten-test-rule",
  "action": "update",
  "path": "AGENTS.md",
  "title": "Run targeted tests before full suite",
  "rationale": "Avoids slow timeouts when iterating on a single module.",
  "evidence": ["session abc: user corrected agent for running full suite"],
  "historyCheck": "No prior commit or rejected decision conflicts with this.",
  "content": "<full new file content, or null to delete>"
}
```

Allowed `action` values: `"add"`, `"update"`, `"expand"`, `"shrink"`.

### Judge (Model B) Output Schema

Each proposal is evaluated independently by the Judge (which may be a different model or an independent, stateless call of the same model) against five criteria: session evidence, harness quality, full git history + `DECISIONS.md` (anti-oscillation), scope safety, and **token economy & ROI**:

- **Always-on vs. on-demand awareness**: `AGENTS.md` is loaded on every `pi` turn (capped by `maxAgentsMdTokens`, default `400` est. tokens — shrinking an over-budget `AGENTS.md` is always allowed), while `skills/` and `prompts/` are loaded on demand with ~0 idle token cost.
- **Generous future-savings framing**: Every avoided user correction or tool-error retry saves ~8–10k tokens of a full `pi` round-trip, so terse high-leverage rules pay for themselves quickly while verbose prose does not.
- **Bounded past-history savings check**: Before calling the Judge, `estimateHistoricalSavings()` scans at most `maxHistoryCheckSessions` (default `10`) recent scrubbed sessions per proposal to count matching past friction turns and estimate tokens that could have been saved — with zero extra LLM calls.

The Judge returns strict JSON:

```json
{
  "verdict": "adopt",
  "reason": "Directly supported by recurring session friction; concise and general.",
  "oscillationRisk": "none"
}
```

- Allowed `verdict`: `"adopt"` or `"reject"`.
- Allowed `oscillationRisk`: `"none"`, `"low"`, or `"high"`.
- **Fail-closed**: Any network error, HTTP error, malformed JSON, invalid verdict, or unsafe path causes the proposal to be **skipped** — it is never auto-adopted.

---

## Stage 4: Atomic Commits & Safety Boundaries

Implemented in `extension/harness.ts`, `extension/git.ts`, and `extension/index.ts`.

### Path Safety (`resolveHarnessPath`)

Every proposed file path is validated before touching disk:
- Must be a non-empty relative path (rejects `/...`, `~/...`, drive letters, null bytes).
- Rejects `.` and `..` path traversal segments.
- Rejects any path targeting `.git` or protected `evals/` (`isProtectedEvalPath`).
- Resolves symlinks on the deepest existing ancestor to prevent symlink escapes outside `harnessRepo`.
- Refuses deletion (`content: null`) of `DECISIONS.md`.

### Atomic Commit Format

Each adopted proposal (once it passes the optional end-of-run batch benchmark gate) is committed individually on `main`:

```text
retro(<action>): <title>

Component: <path>
Action: <action>
Proposer: <proposer.model>
Judge: <judge.model> (verdict: adopt)
Benchmark: <optional batch benchmark summary>

Rationale:
<rationale>

Evidence:
- <evidence...>

Judge-Notes:
<judge.reason>
```

Each rejected proposal appends a dated entry to `DECISIONS.md` and commits it as:

```text
retro(reject): record rejected proposal <id>
```

Because each adopted change is a single atomic commit, rolling back is always a single `/retro revert <sha>` command.

---

## Stage 5: Real-Harness Batch Benchmark Gate & Counterfactual Friction Evals

Implemented in `extension/bench.ts`.

Judge-adopted proposals are staged in memory during the proposal loop (so subsequent proposals in the same run see earlier staged edits). At the end of `/retro`, when `benchmark.enabled` is `true` and `harness/evals/*.json` cases exist, **one** A/B benchmark compares the full baseline harness (`HEAD`) against the full candidate harness (all staged proposals applied together):
- **Real headless `pi` execution (`createPiCliRunner`)**: Materializes each harness tree (`AGENTS.md`, `skills/`, `prompts/`, `extensions/`, helper scripts) into an isolated temp `PI_CODING_AGENT_DIR` (with `auth.json` / `models.json` / `settings.json` copied from the user's agent dir) and runs `pi --session-dir <tmp> -p <prompt>` (the throwaway session supplies real token usage) inside a fresh ephemeral temp workspace with full tools enabled.
- **Deterministic checks** (`mustInclude` / `mustNotInclude`) run with zero extra LLM calls.
- **Blinded A/B judging** compares baseline vs. candidate responses using deterministic order-swapping (`shouldSwapOrder`) to reduce position bias.
- **Whole-batch regression gating**: A regression that a fresh re-run reproduces rejects the whole staged batch (nothing committed) and logs only the aggregate score to `DECISIONS.md` (per-case judge reasons are shown to the user, never fed back to the proposer; `evals/` diffs are excluded from proposer history); benchmark/CLI errors fail closed (skip). When the batch passes, each proposal is committed individually as an atomic commit with a `Benchmark:` trailer.
- **Auto-captured friction evals**: When `benchmark.autoCaptureFriction` is enabled, adopted proposals distill a scrubbed counterfactual eval case into `harness/evals/` (protected from proposal edits) with FIFO pruning capped by `maxFrictionSamples`.

---

## Module Map (`extension/`)

- `index.ts` — Extension registration, `/retro` subcommand dispatch, setup wizard, and `pi_retro_configure` tool.
- `pi-types.ts` — Structural `pi` host interfaces and request-time `createPiAuthResolver`.
- `ui.ts` — TUI transcript renderers, status formatting, and input helpers.
- `retro.ts` — Main improvement loop orchestrator (`runRetro`) and run summary formatting.
- `prompts.ts` — Issue Spotter, Proposer, and Judge prompt builders and schema parsers.
- `roi.ts` — Token estimation and bounded historical-savings ROI briefs.
- `checkpoint.ts` — Atomic mid-run checkpoint persistence for abort/resume.
- `bench.ts` — Eval loading, blinded A/B benchmarking, and auto-captured friction evals.
- `llm.ts` / `json-extract.ts` — OpenAI-compatible & Anthropic HTTP/SSE client and resilient JSON extraction/repair.
- `sessions.ts` / `scrub.ts` — Pi v3 active-branch JSONL parsing, friction extraction, and secret scrubbing.
- `harness.ts` / `git.ts` / `history.ts` — Safe harness path resolution, atomic commits/reverts/rollback, and budgeted git history loading.
- `config.ts` / `setup.ts` / `utils.ts` — Config validation, atomic state persistence, harness initialization, and shared helpers.
