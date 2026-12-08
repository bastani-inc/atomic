---
title: "Add project instructions"
sidebarTitle: "Add project instructions"
description: "Guide Atomic with repository conventions in AGENTS.md and CLAUDE.md files, including precedence and system prompt overrides."
---

Use this guide to add standing instructions in an `AGENTS.md` or `CLAUDE.md` file. Atomic then follows the build commands, test rules, and conventions of your repository automatically. To change the settings of Atomic, not the instructions for the model, see [Configure Atomic](/guides/configuration).

## Before you begin

Complete [Run your first session](/getting-started/first-session) in a Git repository.

## Create an `AGENTS.md` file

<Steps>
  <Step title="Add `AGENTS.md` at your repository root">
    Make an `AGENTS.md` file. Write the commands and rules that Atomic must follow:

    ```markdown
    # Project instructions

    - Run `npm run typecheck` after code changes.
    - Don't run production migrations locally.
    - Keep responses concise.
    ```
  </Step>
  <Step title="Reload Atomic">
    In an open session, run `/reload`. You can also restart Atomic. The updated instructions then apply.
  </Step>
  <Step title="Verify that Atomic loaded your rules">
    Ask Atomic which project instructions are active:

    ```text
    What project instructions are you following in this repository?
    ```

    Make sure that the answer contains the rules from your file, for example `npm run typecheck`.
  </Step>
</Steps>

## Discovery and precedence

Atomic loads a maximum of **one** instruction file from each directory. It uses the first regular file, or the first symlink to a regular file, in this order:

| Priority | Filename | Behavior |
| --- | --- | --- |
| 1 | `AGENTS.override.md` | Hides all other instruction files in the same directory. |
| 2 | `AGENTS.md` | The recommended default. Hides `CLAUDE.md`. |
| 3 | `AGENTS.MD` | The uppercase fallback. |
| 4 | `CLAUDE.md` | Loaded when the same directory has no `AGENTS*` file. |
| 5 | `CLAUDE.MD` | The uppercase fallback. |

Atomic loads the files from the top down. It starts with your global configuration directory (`~/.atomic/agent/`). Then it loads the files in the ancestor directories, down to your current working directory. Atomic joins the files in that order.

<Note>
**Project trust:** In an untrusted project, Atomic loads your global instruction files from `~/.atomic/agent/`. It does not load project or ancestor instruction files until you trust the project. For more information, see [Security](/security).
</Note>

<Accordion title="Traversal, linked worktrees, and legacy directory details">

- **Traversal from the root to the current directory:** Atomic goes from your current working directory up to the file system root (`/` or the Windows drive root). It does not stop at the Git repository root or at `$HOME`.
- **File matching:** Atomic automatically removes a UTF-8 byte order mark (BOM) at the start of a file. Atomic does not recognize the uppercase name `AGENTS.override.MD`.
- **Global directories:** When `ATOMIC_CODING_AGENT_DIR` is unset, Atomic examines both `~/.pi/agent/` and `~/.atomic/agent/`. If they are different directories, Atomic loads files from both: `~/.pi/agent/` first, then `~/.atomic/agent/`. When `ATOMIC_CODING_AGENT_DIR` is set, Atomic examines only that directory.
- **Nested linked Git worktrees:** Your working directory can be in a linked Git worktree that is nested in a repository, for example `REPO_DIR/.worktrees/feature`. If the worktree root has an instruction file, Atomic does not load the matching file from the main repository root. If the worktree uses `AGENTS.override.md`, Atomic does not load any instruction file from the main repository root. As a result, Atomic does not load instructions two times.
- **Disable for one run:** To skip all instruction files for one run, add `--no-context-files` (`-nc`).

</Accordion>

## Override or append to the system prompt

To replace the base system prompt of Atomic, make a `SYSTEM.md` file. Use this file when you want a different base prompt, not only project conventions. To add standing instructions directly to the end of the base prompt, make an `APPEND_SYSTEM.md` file.

Atomic loads only the **first file that exists** in this order:

1. `.atomic/SYSTEM.md` *(trusted projects only)*
2. `.pi/SYSTEM.md` *(trusted projects only)*
3. `~/.atomic/agent/SYSTEM.md`
4. `~/.pi/agent/SYSTEM.md`

`APPEND_SYSTEM.md` uses the same order of four paths. A project `APPEND_SYSTEM.md` **replaces** a global `APPEND_SYSTEM.md`. Atomic does not join these two files. This behavior is different from `AGENTS.md` context files.

The CLI flags and the system prompt files interact in these ways:

- `--system-prompt TEXT_OR_PATH` overrides `SYSTEM.md`. The value is literal text or the path to a file.
- `--append-system-prompt TEXT_OR_PATH` replaces each `APPEND_SYSTEM.md` that Atomic finds. The value is literal text or the path to a file. You can give this flag more than one time.
- When `SYSTEM.md` or `--system-prompt` replaces the base prompt, Atomic still adds the instruction files (`AGENTS.md` and `CLAUDE.md`) and skills.

## Troubleshoot missing project instructions

If Atomic gives general advice and does not use your `AGENTS.md` rules, examine these causes:

- **The project is not trusted:** To trust the directory, run `/trust` in Atomic. For a non-interactive run, add `--approve` (`-a`). For more information, see [Security](/security).
- **The filename is incorrect, or a different file hides it:** Make sure that the filename is one of the five supported names in the precedence table. Atomic ignores `AGENTS.override.MD`. Also make sure that no file with a higher priority, such as `AGENTS.override.md`, is in the same folder.
- **Atomic cannot read the file, or the symlink is broken:** Make sure that the file is a regular file or a symlink that Atomic can read. Atomic lists instruction files that it cannot read under `[Context warnings]`. It shows this list at startup and after each `/reload`.

## Next steps

For the full model of how Atomic works, read [How Atomic works](/how-atomic-works). You can also continue to [Use interactive mode](/usage) and [Configure Atomic](/guides/configuration).
