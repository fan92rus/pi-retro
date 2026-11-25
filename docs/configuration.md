# Configuration Reference

`pi-retro` reads its configuration from `~/.pi/agent/pi-retro.json` by default.
You can override the config file path with the `PI_RETRO_CONFIG` environment variable.

## Schema

```json
{
  "harnessRepo": "~/pi-retro/harness",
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
  "maxExcerptChars": 500,
  "maxHistoryChars": 60000,
  "maxAgentsMdTokens": 400,
  "maxHistoryCheckSessions": 10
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
| `maxExcerptChars` | No | `500` | Maximum characters kept per turn excerpt in session digests (`>= 50`). |
| `maxHistoryChars` | No | `60000` | Character budget for full git diff history (`>= 1000`). Above this budget, all commit headers/rationales/stats are kept and full diffs are restricted to the 10 most recent commits plus all revert commits. |
| `maxAgentsMdTokens` | No | `400` | Always-on token budget cap for `AGENTS.md` (`>= 50`, estimated at ~4 chars/token). Proposals that grow `AGENTS.md` beyond this cap are blocked unless they prune or move details to on-demand `skills/`. |
| `maxHistoryCheckSessions` | No | `10` | Max number of recent sessions scanned per proposal to estimate past friction tokens that could have been saved (`0`–`50`; `0` disables). |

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

- **Distinct Proposer & Judge**: `proposer` and `judge` cannot share the same `provider` + `model` pair (case-insensitive). This guarantees a model never grades its own proposals.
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
- To re-process all sessions from scratch, delete `stateFile`.
- **Interrupted runs**: pressing Esc during `/retro` saves a checkpoint (`pi-retro-checkpoint.json` next to `stateFile`) with the pending proposals and outcomes so far. The cursor above only advances when a run completes. `/retro` resumes the checkpoint automatically; `/retro discard` drops it.
