---
title: "Skill format reference"
sidebarTitle: "Skill format"
description: "Reference for SKILL.md frontmatter fields, naming rules, validation behavior, collision qualifiers, and XML expansion format."
---

Use this reference to check exact `SKILL.md` frontmatter fields, naming and validation rules, collision qualifiers, and the XML expansion format Atomic sends to the model.

To install and invoke skills, see [Use and organize skills](/skills). To build a skill step by step, see [Write a custom skill](/skills/authoring).

## Frontmatter

Atomic implements the [Agent Skills specification](https://agentskills.io/specification#frontmatter-required). The following table lists every frontmatter field and how Atomic handles it:

| Field | Required | Used by Atomic | Description |
| --- | --- | --- | --- |
| `name` | Spec required (optional in Atomic) | Yes | Skill identifier, up to 64 characters using lowercase `a-z`, `0-9`, and hyphens. Defaults to the parent directory name if omitted. Standalone root `.md` files must set `name` explicitly or they default to `skills` and collide. |
| `description` | Yes | Yes | Non-empty summary of what the skill does and when to use it, up to 1,024 characters. |
| `disable-model-invocation` | No | Yes | If strictly boolean `true`, hides the skill from the automatic system prompt list so it runs only through `/skill:<name>`. A string `"true"` doesn't disable model invocation. |
| `license` | No | Ignored | License name or reference to a bundled file. Accepted for spec portability. |
| `compatibility` | No | Ignored | Environment requirements (spec max 500 characters; not enforced by Atomic). |
| `metadata` | No | Ignored | Arbitrary key-value mapping. Accepted for spec portability. |
| `allowed-tools` | No | Ignored | Space-delimited tool list from the Agent Skills spec. Parsed without error; doesn't grant or pre-approve tool permissions in Atomic. |

### Name rules

Skill names follow these constraints:

- Contain 1 to 64 characters.
- Use lowercase ASCII letters (`a-z`), digits (`0-9`), and hyphens (`-`) only.
- Don't start or end with a hyphen, and don't contain consecutive hyphens (`--`).
- Match the parent directory name for portability with the Agent Skills specification (Atomic doesn't warn when `name` differs from the parent directory).

Valid names include `pdf-processing`, `data-analysis`, and `code-review`. Invalid names include `PDF-Processing`, `-pdf`, and `pdf--processing`.

### Description guidelines

The description determines when the model decides to load the skill. Name concrete triggers and quote any value containing `: ` so YAML parses cleanly:

```yaml
# Good: specific capabilities and clear trigger
description: Extracts text and tables from PDF files, fills PDF forms, and merges multiple PDFs. Use when working with PDF documents.

# Poor: too vague to trigger reliably
description: Helps with PDFs.
```

## Validation

Atomic validates `name` and `description` against the Agent Skills standard. The following constraint violations emit warnings while still loading the skill:

- `name` exceeds 64 characters or contains invalid characters.
- `name` starts or ends with a hyphen, or contains consecutive hyphens.
- `description` exceeds 1,024 characters (the full description still loads).

Atomic ignores unknown frontmatter fields.

Missing descriptions and malformed YAML behave differently for `SKILL.md` files compared with other Markdown files:

- A `SKILL.md` file with a missing, empty, or whitespace-only `description`—or with malformed YAML frontmatter—emits a warning and is skipped.
- Any other `.md` file (such as `README.md` or a root `.md` file) without a valid non-empty string `description` or with malformed frontmatter is ignored silently.

Symlinks pointing to the same real file are deduplicated silently. Name collisions (the same `name` declared by two or more distinct real files) emit diagnostics, keep the first skill in [resource precedence order](/packages/reference#resource-precedence-order) for bare `/skill:<name>`, and generate `@source` qualified aliases for the colliding candidates.

## Collision qualifiers and expansion

When multiple distinct skill files declare the same `name`, Atomic assigns unambiguous qualifiers and records both the address and candidate ID when expanding the skill.

### Source-qualifier resolution

Qualified aliases (`<name>@<qualifier>`) exist only while two or more distinct files share the same skill name. Atomic assigns qualifiers in the following order until every candidate is unique:

1. **Source family:** Uses `project`, `user`, or `builtin` when that family has only one colliding candidate.
2. **Package name:** If one family has multiple candidates from packages, uses the npm package name without a leading `@` or the Git `owner/repo` path.
3. **Shortest unique parent path:** If multiple candidates remain in the same family, uses the shortest unique parent directory suffix.
4. **Hash fallback:** If paths still collide, falls back to `<family>-<8-hex-hash>`.
5. **Cross-family disambiguation:** If two different families produce the same qualifier, prefixes each as `<family>/<qualifier>`.

Aliases recalculate on `/reload`, so a qualified alias disappears as soon as its name collision is resolved.

### Expansion format and error behavior

When a `/skill:<selector>` command expands, Atomic strips the YAML frontmatter and wraps the skill body in a `<skill>` XML block recording the selector, its `skill://` address, a stable candidate ID, and the base folder for relative paths:

```xml
<skill name="brave-search" location="skill://brave-search" candidate="skill_0123456789abcdef0123">
References are relative to skill://brave-search/.

...skill instructions...
</skill>
```

Any arguments after `/skill:<selector>` are trimmed and appended after `</skill>`, separated by a blank line with no `User:` prefix.

Qualified selectors are exact: an unknown or ambiguous `/skill:<name>@<qualifier>` never falls back to the bare winner. Atomic reports an expansion diagnostic and returns the original prompt text unchanged, sending it verbatim to the model.

### Programmatic and RPC catalog access

Use the following APIs to inspect loaded skills and skill commands from code or RPC clients:

- **Extensions:** `ctx.getSkillCatalog()` exposes the loaded `SkillCatalog`, and `atomic.getCommands()` returns the advertised `/skill:<name>` and `/skill:<name>@<qualifier>` command names (see [Extension API reference](/extensions/api-reference)).
- **RPC:** `get_commands` returns the same advertised skill command names (see [RPC protocol](/rpc/protocol)).
- **SDK:** Use `DefaultResourceLoader` (`additionalSkillPaths`, `noSkills`, and `skillsOverride`) to inspect or override loaded skills (see [SDK skills](/sdk/reference#skills)).
