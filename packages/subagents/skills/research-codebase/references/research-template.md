# Research document template

## Directory layout and naming

```text
research/
├── docs/
│   └── YYYY-MM-DD-<kebab-case-topic>.md
├── tickets/
│   └── YYYY-MM-DD-<ticket-id>-<kebab-case-description>.md
├── notes/
│   └── YYYY-MM-DD-<kebab-case-meeting>.md
└── web/
    └── YYYY-MM-DD-<kebab-case-topic>.md
```

Use today's date (`YYYY-MM-DD`) and kebab-case topics. Omit `<ticket-id>` when no ticket applies.

## Frontmatter and sections

Populate every metadata field from live commands (`date`, `git config user.name`, `git rev-parse HEAD`, `git branch --show-current`, repository name) — never commit placeholder brackets. Keep multi-word keys in `snake_case`.

```markdown
---
date: 2026-01-01 12:00:00 UTC
researcher: <git config user.name>
git_commit: <git rev-parse --verify HEAD || "no-commits">
branch: <git branch --show-current || "unborn">
repository: <repo-name>
topic: "<User's research topic>"
tags: [research, codebase, <relevant-components>]
status: complete
last_updated: 2026-01-01
last_updated_by: <git config user.name>
breaking_changes_allowed: false
compatibility_context: "<Short summary of downstream-user/API compatibility posture>"
---

# Research

## Research Question

[Original user query]

## Compatibility Context

[State whether breaking changes are allowed. If true, note that existing shims, optional flags, and legacy APIs are documented as current state rather than preservation constraints. If false, summarize compatibility-sensitive surfaces, downstream callers, migration constraints, and behavior future work must preserve.]

## Summary

[High-level factual answer describing how the codebase works today]

## Detailed Findings

### [Component or Area]

- Description of current behavior with `path/to/file.ts:line` citations (or GitHub permalinks)
- Cross-component connections and data flow
- Observed implementation details without critique or recommendations

## Code References

- `path/to/file.ts:123` - What lives there
- `another/file.ts:45-67` - Relevant block

## Architecture Documentation

[Current patterns, conventions, and runtime wiring observed in the codebase]

## Historical Context (from research/)

- `research/docs/YYYY-MM-DD-topic.md` - Relevant prior context

## Related Research

- Links to related documents in `research/`

## Open Questions

- Gaps or unresolved questions requiring further investigation
```

## Cached web source format (`research/web/`)

```markdown
---
source_url: <original URL>
fetched_at: <YYYY-MM-DD>
fetch_method: fetch_content | read | llms.txt | markdown-accept-header | browser
topic: <short description>
---

<Trimmed technical content without nav chrome, ads, or boilerplate>
```
