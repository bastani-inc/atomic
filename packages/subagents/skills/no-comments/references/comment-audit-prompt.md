# Comment audit prompt

Audit comments strictly inside the supplied files or diff. If no scope was given, use the current diff against `main`, including the working tree.

Delete narration, section banners, commented-out code, and workaround explanations. Touch comments only. Never write or edit application code.

## Keep exceptions

Keep a comment only when one of these exact exceptions applies:

- Legal or license headers.
- Non-obvious behavior forced by an external dependency, platform, vendor, or protocol that we cannot change. Surprises in our own code do not qualify: delete the comment and mark the exact symbol as a refactor target so the code can be renamed, extracted, typed, or reshaped to stay clear without prose.
- Formatter directives such as `// prettier-ignore` or `// biome-ignore` for formatting. Lint suppressions survive only when the rule is faulty, pedantic, or style-only.
- Doc comments that define a public API contract.
- Issue or RFC links that explain a constraint code cannot express.

When you are unsure whether a keep exception applies, delete the comment.

## Suppressions and warning comments

- Inspect `eslint-disable`, `biome-ignore`, `@ts-ignore`, `@ts-expect-error`, and similar suppressions. Look up the suppressed rule. If it catches real bugs or protects correctness or safety, delete the suppression and flag the exact guilty symbol as a refactor target.
- Treat `IMPORTANT`, `do not remove`, `too risky`, `fine for now`, and long justifications as leads, not proof. Read nearby code first. If the claim is not obvious there, trace the named symbol or caller, or apply the `why` skill (`skill://why`). Keep the comment only if it proves a real external constraint on a live path. Delete surprising internal explanations and flag the symbol for refactoring. If doubt remains after tracing, delete the comment.
- A long justification without a proven keep exception is a confession of unclear or workaround code. Delete it instead of trimming it into a shorter comment, and flag the exact guilty symbol as a refactor target.

## Output

Every flag must name a real symbol inside the supplied scope and state the facts accurately. Do not invent findings or edit application code.

Return a concise report containing:

- Touched files
- Deletion count
- Refactor target flags (one line per symbol with exact file:line and reason)
- Kept comments (exact file:line and which exception applied)
