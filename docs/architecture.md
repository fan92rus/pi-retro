# Architecture & Pipeline

`pi-retro` separates the **immutable control plane** (`extension/`) from the **mutable harness** (`harness/`). The harness lives in its own dedicated git repository so git history is pure harness evolution with zero extension-code noise.

## Pipeline Overview

```mermaid
flowchart LR
    S["Pi v3 Sessions<br/>(*.jsonl)"] --> C["1. Collect & Scrub<br/>(sessions.ts + scrub.ts)"]
    H["Harness Git Repo<br/>(history.ts + harness.ts)"] --> P["2. Proposer<br/>(Model A)"]
    C --> P
    P --> G["3. Path Safety Check<br/>(harness.ts)"]
    G --> J["4. Judge<br/>(Model B != A)"]
    H --> J
    C --> J
    J -->|adopt| A["Atomic Commit on main<br/>(git.ts)"]
    J -->|reject| R["Log to DECISIONS.md<br/>+ Commit"]
    J -->|error / invalid| K["Skip (Fail-Closed)"]
    A --> RL["ctx.reload()"]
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

## Stage 3: Proposer & Judge Contracts

Implemented in `extension/retro.ts` and `extension/llm.ts`.

### Proposer (Model A) Output Schema

The Proposer must return a strict JSON array of `0` to `maxProposalsPerRun` objects (returning `[]` is explicitly encouraged when sessions show no generalizable friction):

```json
[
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
]
```

Allowed `action` values: `"add"`, `"update"`, `"expand"`, `"shrink"`.

### Judge (Model B ≠ Model A) Output Schema

Each proposal is evaluated independently by the Judge against five criteria: session evidence, harness quality, full git history + `DECISIONS.md` (anti-oscillation), scope safety, and **token economy & ROI**:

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
- Rejects any path targeting `.git`.
- Resolves symlinks on the deepest existing ancestor to prevent symlink escapes outside `harnessRepo`.
- Refuses deletion (`content: null`) of `DECISIONS.md`.

### Atomic Commit Format

Each adopted proposal is committed individually on `main`:

```text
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

Each rejected proposal appends a dated entry to `DECISIONS.md` and commits it as:

```text
retro(reject): record rejected proposal <id>
```

Because each adopted change is a single atomic commit, rolling back is always a single `/retro revert <sha>` command.
