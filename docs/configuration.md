# Configuration Reference

`pi-retro` reads its configuration from `~/.pi/agent/pi-retro.json` by default.
You can override the config file path with the `PI_RETRO_CONFIG` environment variable.

## Schema

```json
{
  "harnessRepo": "~/.pi/agent/pi-retro-harness",
  "sessionsDir": "~/.pi/agent/sessions",
  "stateFile": "~/.pi/agent/pi-retro-state.json",
  "proposer": {
    "provider": "openai-compatible",
    "baseUrl": "http://localhost:1234/v1",
    "model": "qwen2.5-coder-32b",
    "apiKeyEnv": "OPENAI_API_KEY",
    "maxTokens": 4096,
    "temperature": 0.2
  },
  "judge": {
    "provider": "anthropic",
    "baseUrl": "https://api.anthropic.com",
    "model": "claude-sonnet-4-20250514",
    "apiKeyEnv": "ANTHROPIC_API_KEY",
    "maxTokens": 4096,
    "temperature": 0.1
  },
  "maxProposalsPerRun": 0,
  "maxSessionsPerRun": 25,
  "maxExcerptChars": 500,
  "maxHistoryChars": 60000,
  "maxAgentsMdTokens": 400,
  "maxHistoryCheckSessions": 10,
  "benchmark": {
    "enabled": true,
    "maxCasesPerRun": 10,
    "autoCaptureFriction": true,
    "maxFrictionSamples": 20,
    "piCommand": "pi",
    "timeoutMs": 120000
  }
}
```

### Top-Level Fields

| Field | Required | Default | Description |
|---|---|---|---|
| `harnessRepo` | No | `<config-dir>/pi-retro-harness` | Path to the dedicated harness git repository (`~` expanded). Defaults to `pi-retro-harness` next to the config file (e.g. `~/.pi/agent/pi-retro-harness`). |
| `sessionsDir` | Yes | — | Directory containing Pi v3 `.jsonl` session files (supports nested `<project-dir>/*.jsonl`). |
| `stateFile` | Yes | — | Path to the JSON cursor file tracking processed sessions (`~` expanded). |
| `proposer` | Yes | — | Model configuration for proposing harness edits (Model A). |
| `judge` | Yes | — | Model configuration for gating proposals (Model B). May be the same model as `proposer` — each call is an independent, stateless instance. |
| `maxProposalsPerRun` | No | `0` | Cap on proposals accepted from the Proposer per `/retro` run. `0` (default) = **unlimited** — propose one per distinct generalizable friction; the Judge gates each on evidence and token ROI. Set a positive integer to impose a hard cap. |
| `maxSessionsPerRun` | No | `25` | Cap on new sessions scanned per `/retro` run (`0` = unlimited). Keeps prompts bounded when many sessions accumulate between runs. |
| `maxExcerptChars` | No | `500` | Maximum characters kept per turn excerpt in session digests (`>= 50`). |
| `maxHistoryChars` | No | `60000` | Character budget for full git diff history (`>= 1000`). Above this budget, all commit headers/rationales/stats are kept and full diffs are restricted to the 10 most recent commits plus all revert commits. |
| `maxAgentsMdTokens` | No | `400` | Always-on token budget cap for `AGENTS.md` (`>= 50`, estimated at ~4 chars/token). Proposals that grow `AGENTS.md` beyond this cap are blocked unless they prune or move details to on-demand `skills/`. |
| `maxHistoryCheckSessions` | No | `10` | Max number of recent sessions scanned per proposal to estimate past friction tokens that could have been saved (`0`–`50`; `0` disables). |
| `benchmark` | No | *(see below)* | Settings for the end-of-run real headless `pi` batch A/B benchmark gate and counterfactual friction eval auto-capture. |
| `enforcement` | No | *(see below)* | Settings for enforcement-signal tickets: judge/skip duplicate rejections become bd tasks because "the rule already exists" means the rule is being violated. |

### Tool Inventory

Every `/retro` run shows the machine's live pi tool arsenal to all four LLM phases (issue spotter, proposer, reviewer, judge) as an `AVAILABLE TOOLS (THIS MACHINE)` section: name, usage guidance and namespace for every tool with `direct`/`model-only` exposure. Live `/retro` reads the host session's tools (`ctx.getAllTools()`, zero cost); node drivers can pass the same data via `runRetro` option `toolInventory` (rendered string from `collectToolInventory()` in `extension/tool-inventory.ts`, which falls back to a throwaway headless pi session via `createAgentSession`). This lets tool-choice friction (e.g. chained bash grep where `ffgrep`/`ctx_grep` exist) be reported with the better tool named from the real inventory, and lets proposals name only tools that actually exist on the machine. The section renders as `(not collected)` for callers that do not pass it.

### Enforcement Config Fields (`enforcement`)

| Field | Required | Default | Description |
|---|---|---|---|
| `bdParentEpic` | No | `""` (disabled) | bd parent epic for enforcement-signal tickets. Default is empty: signals are **summary-only**. Set it to a real bd epic (created once with `bd create "..." --description "..."`) to file duplicate-rejection friction as bd tickets. |
| `bdCwd` | No | *(current directory)* | Working directory for `bd create` (selects which project's `.beads` database receives the tickets). Point it at a stable repo, e.g. the pi-retro checkout, so tickets do not scatter across unrelated project databases. |

Note: unlike the rest of a dry-run, enforcement-signal bd filing happens in dry-run mode too — a duplicate rejection is real friction regardless of whether harness changes are committed. Signals rejected by a failed `bd create` are still reported in the summary marked `[bd: not filed]`.

### Benchmark Config Fields (`benchmark`)

| Field | Required | Default | Description |
|---|---|---|---|
| `enabled` | No | `true` | Run the end-of-run batch A/B benchmark gate whenever `harness/evals/*.json` cases exist. |
| `maxCasesPerRun` | No | `10` | Maximum eval cases per benchmark gate (`0` = unlimited). Batches touching `AGENTS.md` or adding a file get the full gate up to this cap; scoped edits run only the cases targeting the changed paths plus a 2-case rotation sample. Cases that passed on both sides 5 runs in a row move to the back of the rotation. Baseline responses are cached in `<stateFile>.bench.json` while the harness tree is unchanged; a suspected regression is always re-run fresh on both sides. |
| `autoCaptureFriction` | No | `true` | When a staged proposal passes and is committed, distill a scrubbed counterfactual friction eval into `harness/evals/`. |
| `maxFrictionSamples` | No | `20` | FIFO cap on auto-captured friction eval files in `harness/evals/` (`0` = unlimited). |
| `piCommand` | No | `"pi"` | CLI executable invoked to run real headless `pi --session-dir <tmp> -p ...` benchmark cases. |
| `timeoutMs` | No | `120000` | Per-eval-case timeout in milliseconds (`>= 1000`). |
| `model` | No | — | Optional dedicated model config (same schema as `proposer`/`judge`) passed to headless `pi` via `--provider` / `--model`. |

### Model Config Fields (`proposer` and `judge`)

| Field | Required | Default | Description |
|---|---|---|---|
| `provider` | Yes | — | `"openai-compatible"` or `"anthropic"`. |
| `baseUrl` | Yes | — | Base URL of the API endpoint (trailing slashes are normalized automatically). |
| `model` | Yes | — | Model identifier sent to the API. |
| `piProvider` | No | — | pi provider id from the `/model` list (e.g. `qwen-token-plan`). When set, pi resolves stored credentials (`auth.json`, `models.json`, provider env) at request time — no key copy needed. Captured automatically by `/retro setup` when picking from the model list. |
| `apiKeyEnv` | No | — | Environment variable name holding the API key (recommended over `apiKey`). |
| `apiKey` | No | — | Inline API key string (optional; prefer `apiKeyEnv` so secrets stay out of config files). |
| `maxTokens` | No | `4096` | Max output tokens requested from the model. |
| `temperature` | No | `0.2` | Sampling temperature (`0`–`2`). |
| `timeoutMs` | No | `120000` | Per-request HTTP timeout in milliseconds (`>= 1000`). |

### Validation Rules

- **Independent Proposer & Judge**: `proposer` and `judge` may use the same `provider` + `model` — each call is an independent, stateless request with its own system prompt. A different `judge` model helps independence, but only pick one that is at least as strong — never downgrade the judge for diversity.
- **Tilde Expansion**: `harnessRepo`, `sessionsDir`, and `stateFile` all expand leading `~/` to your home directory.

---

## Provider Recipes

### LM Studio (local)

```json
{
  "provider": "openai-compatible",
  "baseUrl": "http://localhost:1234/v1",
  "model": "qwen2.5-coder-32b-instruct"
}
```

### llama.cpp server (local)

```json
{
  "provider": "openai-compatible",
  "baseUrl": "http://127.0.0.1:8080/v1",
  "model": "local-model"
}
```

### Ollama (local)

```json
{
  "provider": "openai-compatible",
  "baseUrl": "http://localhost:11434/v1",
  "model": "llama3.3:70b"
}
```

### OpenRouter

```json
{
  "provider": "openai-compatible",
  "baseUrl": "https://openrouter.ai/api/v1",
  "model": "anthropic/claude-sonnet-4",
  "apiKeyEnv": "OPENROUTER_API_KEY"
}
```

### OpenAI

```json
{
  "provider": "openai-compatible",
  "baseUrl": "https://api.openai.com/v1",
  "model": "gpt-4.1",
  "apiKeyEnv": "OPENAI_API_KEY"
}
```

### Anthropic

```json
{
  "provider": "anthropic",
  "baseUrl": "https://api.anthropic.com",
  "model": "claude-sonnet-4-20250514",
  "apiKeyEnv": "ANTHROPIC_API_KEY"
}
```

---

## State File (`stateFile`)

`pi-retro` stores only a lightweight cursor in `stateFile` (never transcripts or diffs):

```json
{
  "lastRunIso": "2026-11-24T18:30:00.000Z",
  "processedSessions": {
    "/home/user/.pi/agent/sessions/my-project/abc.jsonl": 1795458000000
  }
}
```

- A session file is scanned if it has never been processed and its `mtime` is newer than `lastRunIso`, or if its `mtime` increased since it was last recorded in `processedSessions`.
- `/retro dry-run` never modifies `stateFile`.
- To re-process all sessions from scratch while keeping harness history intact, run `/retro reset` (or delete `stateFile`).
- **Interrupted runs**: pressing Esc during `/retro` saves a checkpoint (`pi-retro-checkpoint.json` next to `stateFile`) with the pending issues, staged proposals awaiting the end-of-run batch benchmark, and outcomes so far. The cursor above only advances when a run completes. `/retro` resumes the checkpoint automatically; `/retro discard` drops it.
