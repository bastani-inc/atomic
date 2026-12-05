---
name: gh-commit
description: Create a Git commit from the changes the user asks to commit. Use to inspect staged changes, split independent changes, or write a Conventional Commits message with model attribution.
metadata:
    internal: true
---

# Create a Git commit

Use this skill to commit the requested changes without including unrelated work. It doesn't push or amend commits.

## Select the changes

1. Run `git status --short` to see staged, unstaged, and untracked files.
2. Read `git diff --cached` for the staged changes and `git diff` for unstaged changes. Inspect any untracked file before you add it.
3. If unrelated work is already staged, stop and clarify what belongs in the commit. Don't unstage or discard work on someone else's behalf.
4. Stage only the requested paths with `git add -- PATH`. Replace `PATH` with a path you reviewed. If only some changes in a tracked file belong in the commit, use `git add -p -- PATH` in an interactive terminal. In a non-interactive shell, save the wanted hunks from `git diff -- PATH` as a patch and apply it with `git apply --cached PATCH_FILE`. Replace `PATCH_FILE` with the saved patch path. If independent changes need separate commits, select and review one set at a time.
5. Run `git diff --cached` again. Commit only if the staged diff is nonempty and contains exactly the intended changes.

## Write and verify the commit

Use a Conventional Commits subject: a lowercase type, an optional scope in parentheses, a colon and space, then a short description. Use `fix` for a bug fix and `feat` for a feature. Use other types, such as `docs`, `test`, or `refactor`, when they describe the change better.

For a breaking change, put `!` directly before the colon, as in `feat(api)!: require an explicit timeout`. Use a `BREAKING CHANGE:` footer if you need to explain who must migrate and how. Separate a longer body and any footers with blank lines.

Keep pre-commit checks enabled. If this checkout doesn't have the repository's hooks installed, see `DEV_SETUP.md`. If a hook fails or changes files, inspect its output and the diff before retrying. Never bypass the hook to finish a commit.

For an assisted commit, record the model with an `Assistant-model` trailer. For example, in a shell, run:

```sh
git commit -m 'docs: clarify config paths' --trailer 'Assistant-model: MODEL_NAME'
```

Replace `MODEL_NAME` with the model that assisted the change. Use a subject that matches the staged diff.

After the commit, run `git show --stat HEAD` to confirm the commit and `git status --short` to see what remains uncommitted.
