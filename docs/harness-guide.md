# Harness Repository Guide

The `harness/` directory is a **standalone git repository** (with its own `.git/` on branch `main`). Keeping it separate from the extension code ensures its git log reflects only harness evolution.

## Layout

```text
harness/
├── AGENTS.md       # Core instructions, guardrails, and tool guidance
├── DECISIONS.md    # Anti-oscillation log of Judge-rejected proposals
├── skills/         # Reusable skills (auto-discovered by pi)
└── prompts/        # Prompt templates (auto-discovered by pi)
```

Proposers are not restricted to `AGENTS.md` — they can also add, update, expand, or shrink files under `skills/`, `prompts/`, or helper scripts inside `harness/`.

## How `pi` Loads the Harness

- **`AGENTS.md`**: symlinked to `~/.pi/agent/AGENTS.md` so `pi` loads it globally while `~/.pi/agent/auth.json` stays untouched and outside git.
- **`skills/` and `prompts/`**: dynamically exposed by `extension/index.ts` via the `resources_discover` hook:
  ```ts
  {
    skillPaths: ["<harnessRepo>/skills"],
    promptPaths: ["<harnessRepo>/prompts"]
  }
  ```
- **Live reload**: whenever `/retro` adopts at least one proposal (or `/retro revert <sha>` runs), the extension calls `await ctx.reload()` so `pi` picks up the updated harness immediately.

## Inspecting Harness Evolution

Because git is the sole state store, standard git tools give you full visibility:

```bash
# Compact history of all harness changes, rejections, and reverts
git -C ~/pi-retro/harness log --oneline

# Full commit message (including Rationale, Evidence, and Judge-Notes) + diff
git -C ~/pi-retro/harness show <sha>

# History of AGENTS.md only
git -C ~/pi-retro/harness log -p -- AGENTS.md
```

Inside `pi`, `/retro status` shows the last 5 harness commits at a glance.

## Rolling Back a Change

If an adopted harness change hurts performance or feels too rigid:

```text
/retro revert <sha>
```

This runs `git revert --no-edit <sha>` inside `harness/` and reloads `pi`.

**Why revert instead of `git reset`?**
A revert commit preserves both the original change and the fact that you reverted it in git history. Future `/retro` runs read that revert commit and will not re-propose the reverted rule unless new session evidence directly addresses why it failed.

## Making Manual Edits

You can edit files in `harness/` directly at any time. Commit your manual edits with a clear message explaining **why** you made the change:

```bash
git -C ~/pi-retro/harness add AGENTS.md
git -C ~/pi-retro/harness commit -m "manual: keep test commands scoped to changed packages"
```

Both Proposer and Judge read your manual commit messages on the next `/retro` run and respect them.
