---
name: how
description: "Use for \"how does X work\", code walkthroughs before changing something, and placement / ownership / layering questions (\"where should this live\", \"which package owns this\", \"is this the right layer\"). Explains subsystem architecture, runtime flow, onboarding mental models. Use why for motivation."
license: MIT. LICENSE.txt has complete terms
metadata:
    author: Lauren Tan
    github-repo: https://github.com/cursor/plugins
    github-path: pstack/skills/how
    github-ref: refs/heads/main
    github-tree-sha: bf0c7cd80abdbf7fe47b634978a7d1b4071f71a7
---

# How

Explore the codebase to answer "how does X work?" questions.

If the scope is ambiguous, state your interpretation and explore. The user can redirect.

## 1. Explain

Run one read-only explainer in fresh context that explores and explains in one pass:

1. Check with `subagent({ action: "get", agent: "codebase-analyzer" })` that every tool it lists is on this read-only list: `read`, `search`, `find`, `ls`, `todo`, `intercom`. A project agent of the same name replaces the bundled one.
2. If every listed tool is on the list, run `subagent({ agent: "codebase-analyzer", task, context: "fresh" })` with the user's question and the brief below.
3. If it lists another tool or no tools, or no `subagent` tool is available, as inside a subagent, explore and explain yourself without changing anything, following the same brief.

The brief:

> You are writing an architectural explanation for a senior engineer. Explore the codebase and write an explanation that a senior engineer unfamiliar with this area could read and walk away with a solid mental model. They should understand the architecture well enough to start working in it confidently. You have read-only access to the codebase.

## 2. Present

Present the subagent's output. Light edits for clarity or context from the conversation are fine. Do not substantially rewrite it.
