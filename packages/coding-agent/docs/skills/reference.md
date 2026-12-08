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
| `name` | Spec required (optional in Atomic) | Yes | The skill identifier, up to 64 characters using lowercase `a-z`, `0-9`, and hyphens. Defaults to the parent directory name when omitted. Standalone root `.md` files must set `name` explicitly or they default to `skills` and collide. |
| `description` | Yes | Yes | A non-empty summary of what the skill does and when to use it, up to 1,024 characters. |
| `disable-model-invocation` | No | Yes | If strictly boolean `true`, hides the skill from the automatic system prompt list so it runs only through `/skill:<name>`. If `false`, omitted, or a string such as `"true"`, keeps the skill eligible for automatic model invocation. |
| `license` | No | Ignored | The license name or reference to a bundled license file. Accepted for spec portability. |
| `compatibility` | No | Ignored | The environment requirements for the skill (spec max 500 characters; not enforced by Atomic). |
| `metadata` | No | Ignored | An arbitrary key-value mapping. Accepted for spec portability. |
| `allowed-tools` | No | Ignored | A space-delimited tool list from the Agent Skills spec. Parsed without error; does not grant or pre-approve tool permissions in Atomic. |

### Name rules

Skill names follow these constraints:

- Contain 1 to 64 characters.
- Use lowercase ASCII letters (`a-z`), digits (`0-9`), and hyphens (`-`) only.
- Do not start or end with a hyphen, and do not contain consecutive hyphens (`--`).
- Match the parent directory name for portability with the Agent Skills specification (Atomic does not warn when `name` differs from the parent directory).

Valid names include `pdf-processing`, `data-analysis`, and `code-review`. Invalid names include `PDF-Processing`, `-pdf`, and `pdf--processing`.

### Description guidelines

The description determines when the model decides to load the skill. Name concrete triggers and quote any value containing `: ` so YAML parses cleanly:

```yaml
# Good: specific capabilities and clear trigger
description: >-
  Extracts text and tables from PDF files, fills PDF forms, and merges
  multiple PDFs. Use when working with PDF documents.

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

- If a `SKILL.md` file has a missing, empty, or whitespace-only `description`—or malformed YAML frontmatter—Atomic emits a warning and skips the file.
- Atomic silently ignores other `.md` files, such as `README.md` or a root `.md` file, when they have no valid non-empty string `description`. It also ignores them when their frontmatter is malformed.

Atomic deduplicates symlinks pointing to the same real file silently. Two or more different real files can declare the same `name`. Then Atomic emits collision diagnostics. It keeps the first skill in [resource precedence order](/packages/reference#resource-precedence-order) for bare `/skill:<name>`. It makes `@source` qualified aliases for the colliding candidates.

## Collision qualifiers and expansion

When multiple distinct skill files declare the same `name`, Atomic assigns unambiguous qualifiers and records both the address and candidate ID when expanding the skill.

### Source-qualifier resolution

Qualified aliases (`<name>@<qualifier>`) exist only while two or more distinct files share the same skill name. Atomic assigns qualifiers in the following order until every candidate is unique:

1. **Source family:** Uses `project`, `user`, or `builtin` when that family has only one colliding candidate.
2. **Package name:** One family can have many candidates from packages. Then it uses the npm package name without a leading `@`, or the Git `owner/repo` path.
3. **Shortest unique parent path:** If multiple candidates remain in the same family, uses the shortest unique parent directory suffix.
4. **Hash fallback:** If paths still collide, falls back to `<family>-<8-hex-hash>`.
5. **Cross-family disambiguation:** If two different families produce the same qualifier, prefixes each as `<family>/<qualifier>`.

Aliases recalculate on `/reload`, so a qualified alias disappears as soon as its name collision is resolved.

### Expansion format and error behavior

When a `/skill:<selector>` command expands, Atomic removes the YAML frontmatter. It wraps the skill body in a `<skill>` XML block. The block records the selector, its `skill://` address, a stable candidate ID, and the base folder for relative paths:

```xml
<skill name="brave-search" location="skill://brave-search" candidate="skill_0123456789abcdef0123">
References are relative to skill://brave-search/.

...skill instructions...
</skill>
```

Atomic trims any arguments after `/skill:<selector>` and appends them after `</skill>`, separated by a blank line with no `User:` prefix.

Qualified selectors are exact: an unknown or ambiguous `/skill:<name>@<qualifier>` never falls back to the bare winner. Atomic reports an expansion diagnostic and returns the original prompt text unchanged, sending it verbatim to the model.

### Programmatic and RPC catalog access

Use the following APIs to inspect loaded skills and skill commands from extensions, Remote Procedure Call (RPC) clients, or the SDK:

- **Extensions:** `ctx.getSkillCatalog()` exposes the loaded `SkillCatalog`, and `atomic.getCommands()` returns the advertised `/skill:<name>` and `/skill:<name>@<qualifier>` command names (see [Extension API reference](/extensions/api-reference)).
- **RPC:** `get_commands` returns the same advertised skill command names (see [RPC protocol](/rpc/protocol)).
- **SDK:** Use `DefaultResourceLoader` (`additionalSkillPaths`, `noSkills`, and `skillsOverride`) to inspect or override loaded skills (see [SDK skills](/sdk/reference#skills)).
