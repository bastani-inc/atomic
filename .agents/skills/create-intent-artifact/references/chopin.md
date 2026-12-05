# Document rules

The plan is written for Chopin, which renders folds, figures and scenario folds as components. The same plan must also read correctly as plain Markdown (on GitHub, in a terminal, in a diff), so each component has a fixed plain rendering. `scripts/check_intent_artifact.py` checks every rule here that a program can check; `--plain-out <file>` writes the plain rendering of a Chopin plan and checks it too.

## Components

| Component | Chopin | Plain Markdown |
| --- | --- | --- |
| Fold | `<Callout type="note" title="<title>" fold="0">` … `</Callout>` | `<details>`, then `<summary><title></summary>`, a blank line, the content, `</details>` |
| Scenario fold | `<Details summary="Scenario: <name>">` … `</Details>` | `<details>`, then `<summary>Scenario: <name></summary>`, a blank line, the content, `</details>` |
| Figure | `<Figure>`, the picture, `<Caption><text></Caption>`, `</Figure>` | the picture, a blank line, then `**Caption:** <text>`; no `<Figure>`, and no fold of its own |
| Decision card | a blockquote starting `> **Decision:**` | the same blockquote |

- **`type`** is `note` for every fold the template defines. A member's free-standing remark uses another type (`info`, `tip`, `warning`) or a blockquote, so it is never mistaken for an invariant.
- **`title`** is plain text: no Markdown, no line breaks, `&quot;` for a double quote.
- **A picture** is a fenced diagram (`mermaid`, `dot`, `plantuml`, `d2`, ...), a Markdown image `![alt](url)`, or an `<img>`.
- Leave a blank line after `<summary>…</summary>` and before `</details>`; GitHub renders the Markdown inside a `<details>` only with those blank lines.
- Write the whole plan in one rendering. Chopin components and plain `<details>` folds in one file are refused.

## Fold semantics

`fold` says how much of a Callout shows before the reader opens it.

| Fold | `fold` | Shows closed |
| --- | --- | --- |
| An entrypoint's Formal spec and Formal model | `"0"` | its title only |
| Each invariant | `"0"` | its title only, which is the invariant itself |
| The Glossary | `"1"` | its title and its opening line, `Shared vocabulary for humans and agents` |

Plain `<details>` starts closed, which matches `fold="0"`; never add `open`. Plain Markdown cannot keep a line in view, so the Glossary's opening line is the first line inside its `<details>`.

## Content rules

1. **What the plan holds.** Outside the Summary: headings, each entrypoint's `**Description:**`, folds, diagrams, Decision cards and Gherkin. No prose explanations between parts; what needs explaining goes into a caption, a glossary term, a Decision card or a flagged ambiguity.
2. **The only code is formal.** The only code blocks are the formal spec or model, inside folds, each preceded by its permalink line `` [`<file>:<a>-<b>`](<permalink>) ``. Gherkin lives only inside scenario folds; diagrams live in figures (or wherever a member put one). Implementation code, shell commands and test bodies stay out; link them instead.
3. **Permalinks pin a commit.** Every link to code names the file and line range in its label and points at the full 40-character commit SHA with a matching `#L<a>-L<b>` anchor, never a branch. If you edited a file (for example to add an invariant comment), commit first and link that commit.
4. **Titles.** Each invariant's title is one plain sentence of at most 200 characters, unique in the plan.
5. **The contract, whole and per invariant.** An entrypoint's Formal spec fold shows its whole contract with every invariant's comment. Each invariant's fold shows that same contract again (same permalink) with that invariant's comment alone, above the clause that states it, and the other clauses without their comments. Model folds follow the same rule for the invariants the model states.
6. **Comments word for word.** An invariant's comment in the contract or model is its title, character for character. A comment may wrap over several comment lines.
7. **Invariants that only tests check.** When the entrypoint has a contract but an invariant is checked only by running tests, its fold still quotes the contract the proofs assume, with the invariant's comment on the clause the tests stand in for, followed by **Tests**. With no contract or model anywhere for the entrypoint, the fold holds its diagram and **Tests** only.
8. **Scenarios.** One fold per test; one `Scenario:` per fold, with the fold's summary repeating it; real values, no `<placeholders>` and no Scenario Outline; tags on the line above (`@test @<evidence> @<function>` or `@<tool> @<evidence>`); a computer-use scenario carries its storyboard figure.
9. **Summary lines match headings.** Each Summary entrypoint line is its heading's text after the number, with links written as code spans, then `: ` and the **Description:** word for word.
10. **Placeholders.** Every `<...>` from the template is replaced. Route parameters use `{braces}`.
11. **Members' content stays.** A member can add a diagram, a picture or a note anywhere. It stays where they put it, a revision keeps it, and the checks accept it.

## Rendering a Chopin plan as plain Markdown

```bash
python3 scripts/check_intent_artifact.py plan.md --plain-out plan.plain.md
```

The conversion is mechanical: each `<Callout>` or `<Details>` becomes `<details>` with its title or summary in `<summary>`; `<Figure>` and `</Figure>` disappear; `<Caption>text</Caption>` becomes `**Caption:** text` under the picture. Everything else is unchanged, so the two renderings never drift.
