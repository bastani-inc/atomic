---
title: "Add project instructions"
sidebarTitle: "Add project instructions"
description: "Guide Atomic with repository conventions in AGENTS.md and CLAUDE.md files, including precedence and system prompt overrides."
---

This guide shows how to add standing instructions (`AGENTS.md` or `CLAUDE.md`) so Atomic automatically follows your repository's build commands, test rules, and conventions. To customize Atomic's settings instead of model instructions, see [Configure Atomic](/guides/configuration).

## Before you begin

Complete [Run your first session](/getting-started/first-session) inside a Git repository.

## Create an `AGENTS.md` file

<Steps>
  <Step title="Add `AGENTS.md` at your repository root">
    Create an `AGENTS.md` file with the commands and rules you want Atomic to follow:

    ```markdown
    # Project instructions

    - Run `npm run typecheck` after code changes.
    - Don't run production migrations locally.
    - Keep responses concise.
    ```
  </Step>
  <Step title="Reload Atomic">
    Inside an open session, run `/reload` (or restart Atomic) so the updated instructions take effect.
  </Step>
  <Step title="Verify Atomic loaded your rules">
    Ask Atomic which project instructions are active:

    ```text
    What project instructions are you following in this repository?
    ```

    Confirm that Atomic cites the rules from your file, such as `npm run typecheck`.
  </Step>
</Steps>

## Discovery and precedence

Atomic loads at most **one** instruction file per directory, choosing the first regular file (or symlink to one) in this order:

| Priority | Filename | Behavior |
| --- | --- | --- |
| 1 | `AGENTS.override.md` | Shadows all other instruction files in the same directory. |
| 2 | `AGENTS.md` | Recommended default; shadows `CLAUDE.md`. |
| 3 | `AGENTS.MD` | Uppercase fallback. |
| 4 | `CLAUDE.md` | Loaded when no `AGENTS*` file exists in the same directory. |
| 5 | `CLAUDE.MD` | Uppercase fallback. |

Atomic loads files top-down—starting with your global config directory (`~/.atomic/agent/`), then ancestor directories down to your current working directory—and concatenates them in that order.

<Note>
**Project trust:** In an untrusted project, Atomic loads your global instruction files from `~/.atomic/agent/` and skips all project and ancestor instruction files until you trust the project. See [Security](/security).
</Note>

<Accordion title="Traversal, linked worktrees, and legacy directory details">

- **Root-to-cwd traversal:** Atomic walks from your current working directory up to the filesystem root (`/` or the Windows drive root); it doesn't stop at the Git repository root or `$HOME`.
- **File matching:** Leading UTF-8 byte order marks (BOMs) are stripped automatically. Uppercase `AGENTS.override.MD` isn't recognized.
- **Global directories:** When `ATOMIC_CODING_AGENT_DIR` is unset, Atomic checks both `~/.pi/agent/` and `~/.atomic/agent/` and loads both when they resolve to different directories (`~/.pi/agent/` first, then `~/.atomic/agent/`). When `ATOMIC_CODING_AGENT_DIR` is set, Atomic checks only that directory.
- **Nested linked Git worktrees:** When your working directory is inside a linked Git worktree nested under a repository (for example `REPO_DIR/.worktrees/feature`) and the worktree root has an instruction file, Atomic skips the matching file from the main repository root (or any file in the main repository root when the worktree uses `AGENTS.override.md`) so instructions aren't loaded twice.
- **Disable for one run:** Pass `--no-context-files` (`-nc`) to skip all instruction files for a single run.

</Accordion>

## Override or append to the system prompt

To replace Atomic's base system prompt (instead of adding project conventions), create `SYSTEM.md`. To append standing instructions directly to the base prompt, create `APPEND_SYSTEM.md`.

Atomic loads only the **first existing file** in this order:

1. `.atomic/SYSTEM.md` *(trusted projects only)*
2. `.pi/SYSTEM.md` *(trusted projects only)*
3. `~/.atomic/agent/SYSTEM.md`
4. `~/.pi/agent/SYSTEM.md`

`APPEND_SYSTEM.md` uses the same four-path order. Unlike `AGENTS.md` context files, a project `APPEND_SYSTEM.md` **replaces** a global `APPEND_SYSTEM.md` rather than concatenating with it.

CLI flags interact with system prompt files as follows:

- `--system-prompt TEXT_OR_PATH` (literal text or a path to a file) overrides `SYSTEM.md`.
- `--append-system-prompt TEXT_OR_PATH` (literal text or a path to a file) replaces any discovered `APPEND_SYSTEM.md` (and can be repeated).
- Instruction files (`AGENTS.md` and `CLAUDE.md`) and skills still append when `SYSTEM.md` or `--system-prompt` replaces the base prompt.

## Troubleshoot missing project instructions

If Atomic gives generic advice instead of citing your `AGENTS.md` rules, check these causes:

- **Project isn't trusted:** Run `/trust` inside Atomic to trust the directory, or pass `--approve` (`-a`) for a non-interactive run. See [Security](/security).
- **Filename mismatch or shadowing:** Confirm the filename matches one of the five supported names in the precedence table (`AGENTS.override.MD` is ignored) and isn't shadowed by a higher-priority file such as `AGENTS.override.md` in the same folder.
- **Unreadable file or broken symlink:** Confirm the file is a readable regular file or symlink. Atomic lists unreadable instruction files under `[Context warnings]` at startup and after each `/reload`.

## Next steps

Read [How Atomic works](/how-atomic-works) for the full mental model, or continue to [Use interactive mode](/usage) and [Configure Atomic](/guides/configuration).
