# Troubleshooting

## `pi-retro config not found at ~/.pi/agent/pi-retro.json`

Create `~/.pi/agent/pi-retro.json` following [docs/configuration.md](./configuration.md), or point `PI_RETRO_CONFIG` to a custom config file path.

## Can proposer and judge be the same model?

Yes. Proposer and Judge are independent, stateless API calls (separate instances with their own system prompts), so the same `provider`/`model` may be configured for both. A different judge model helps (fewer shared blind spots), but only if it is at least as strong as the proposer — never weaken the judge for diversity.

## `LLM request failed ... HTTP 401` (no API key provided)

Models picked from pi's `/model` list authenticate through pi's own credential resolution (`auth.json` via `/login`, `models.json`, provider env vars). pi-retro resolves these at request time via the model's `piProvider` id; configs written by older versions are matched against the registry by model id + base URL. If it still fails:
- Run `/login` for that provider in pi (or export its env var in the shell that starts pi).
- For manual/custom model entries, set `apiKeyEnv` (or `piProvider`) in `proposer`/`judge`.
- pi-retro never logs or commits keys; `auth.json` stays out of git.

## `pi-retro stopped — progress saved` (after pressing Esc)

The run was aborted and a checkpoint was written next to the state file (`pi-retro-checkpoint.json`). Already-rejected proposals stay committed to `DECISIONS.md`; Judge-adopted proposals are preserved in the checkpoint's staged list until the run completes and passes the end-of-run batch benchmark. Run `/retro` to resume where you left off, or `/retro discard` to drop the checkpoint. The session cursor only advances when a run completes, so no sessions are lost. Aborting during the initial issue-spotting call leaves no checkpoint (nothing was decided yet).

## `pi-retro: no new sessions since last run.`

`pi-retro` only scans `.jsonl` files modified after `lastRunIso` (and whose `mtime` changed since `processedSessions` in `stateFile`).
- Check that `sessionsDir` points to your actual Pi sessions directory (`~/.pi/agent/sessions`).
- To re-scan all previous sessions while preserving harness history, run `/retro reset` (or remove `stateFile` and run `/retro dry-run`).

## Proposals are skipped with `Judge failed (fail-closed)`

By design, `pi-retro` never auto-adopts a proposal if the Judge fails. Common causes:
- **Local model server not running or wrong `baseUrl`**: verify the endpoint responds to `/chat/completions` (OpenAI-compatible) or `/v1/messages` (Anthropic).
- **Missing API key**: verify the environment variable named in `apiKeyEnv` is exported in the shell where `pi` runs.
- **Model returned non-JSON prose**: lower `temperature` (e.g., `0.1`) or use a stronger instruction-following model for `judge`.

## Proposals are skipped with `Unsafe path rejected`

The Proposer tried to edit a file outside `harnessRepo` (such as `../extension/index.ts`, an absolute path, or `.git/`), modify protected `evals/` files, or delete `DECISIONS.md`. This is expected fail-closed behavior protecting the immutable control plane and evaluation suite.

## Staged batch rejected (`Benchmark regression`) or skipped (`Benchmark failed (fail-closed)`)

When `benchmark.enabled` is `true` and `harness/evals/*.json` cases exist, `/retro` benchmarks all Judge-adopted changes together in a real headless `pi` run before committing:
- **`Benchmark regression`**: at least one eval regressed compared to `HEAD`, so the whole staged batch is rejected and logged to `DECISIONS.md` (nothing is applied). Run `/retro bench` to inspect the eval suite.
- **`Benchmark failed (fail-closed)`**: invoking headless `pi` or judging the A/B outputs failed (e.g., `pi` is not on `PATH` or timed out), so the batch is safely skipped. Check `benchmark.piCommand` and `benchmark.timeoutMs` in `~/.pi/agent/pi-retro.json`, or set `"benchmark": { "enabled": false }` to disable the gate.

## Skills or prompts in `harness/` are not discovered by `pi`

1. Confirm the extension symlink exists:
   ```bash
   ls -l ~/.pi/agent/extensions/pi-retro
   ```
2. Confirm `~/.pi/agent/pi-retro.json` is valid JSON (if `loadConfig()` throws during `resources_discover`, the hook returns `{}` rather than crashing `pi`).
3. Run `/retro status` inside `pi` to verify the extension is loaded and pointing at the expected `harnessRepo`.

## `Harness repository has uncommitted changes`

`/retro` refuses to run on a dirty `harness/` working tree so it never overwrites or mixes in uncommitted manual edits. Commit or stash your changes in `harness/` first (or use `/retro dry-run`, which is read-only).

## `/retro revert <sha>` fails with a merge conflict

If later commits modified the same lines as `<sha>`, `git revert` may stop with a conflict. Resolve it manually in `harness/`:

```bash
cd ~/.pi/agent/pi-retro-harness
git status
# Edit conflicted files, then:
git add -A && git revert --continue
# Or abort with:
git revert --abort
```

## `npm run typecheck` reports missing `node:*` types

Node >= 22.18 runs `.ts` files natively without `node_modules`, so `npm test` works out of the box. For `npm run typecheck` (`tsc --noEmit`), install dev dependencies once:

```bash
npm install
npm run typecheck
```
