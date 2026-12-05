#!/usr/bin/env python3
"""Unit tests for check_intent_artifact.py: python3 -m unittest discover -s scripts -p 'test_*.py'"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import check_intent_artifact as checker  # noqa: E402

SKILL = Path(__file__).resolve().parent.parent
SHA = "3d2f8b5655f6aafcf9c69afc7b292812bf52b879"
FUNCTIONAL = "A live link opens exactly the note it was created for."
SECURITY = "A revoked or expired link opens no note."


def worked_example() -> str:
    text = (SKILL / "references" / "sections.md").read_text(encoding="utf-8")
    start = text.index("````markdown\n", text.index("## Complete worked example")) + len("````markdown\n")
    return text[start:text.index("\n````", start) + 1]


def rules(text: str) -> set:
    return {finding.rule for finding in checker.check(text)}


def replace_once(text: str, old: str, new: str) -> str:
    assert old in text, old
    return text.replace(old, new, 1)


def invariant_fold(text: str, title: str) -> tuple:
    start = text.index(f'<Callout type="note" title="{title}" fold="0">')
    end = text.index("\n</Callout>\n", start) + len("\n</Callout>\n")
    return start, end


MINIMAL = f"""# Session folders stay inside the agent directory

| Author(s) | Tags |
| --- | --- |
| Ada Okafor | `storage` |

# Summary

- **What it does:** Picks the folder where a project's sessions are saved.
- **Entrypoints:**
  - `getDefaultSessionDirPath(cwd)` → `getDefaultSessionDirPath`: Returns the folder that holds the sessions for one working directory.

# Entrypoints

## 1. `getDefaultSessionDirPath(cwd)` → [`getDefaultSessionDirPath`](https://github.com/acme/agent/blob/{SHA}/src/paths.ts#L11-L16)

**Description:** Returns the folder that holds the sessions for one working directory.

### Invariants

<Callout type="note" title="The folder is always a direct child of the sessions directory." fold="0">

<Figure>
```mermaid
flowchart LR
    C["/Users/ada/../x"] --> R[resolve] --> E["--x--"] --> J["agent/sessions/--x--"]
```
<Caption>A path with dots resolves before encoding, so the result stays under sessions.</Caption>
</Figure>

**Tests**

<Details summary="Scenario: A path with dot-dot stays inside sessions">
```gherkin
@test @running-app @keeps_dotdot_inside
Scenario: A path with dot-dot stays inside sessions
  Given the agent directory /home/ada/.atomic/agent
  When the session folder for /home/ada/../../etc is computed
  Then it is /home/ada/.atomic/agent/sessions/--etc--
```
</Details>

</Callout>

# Glossary

<Callout type="note" title="Glossary" fold="1">
Shared vocabulary for humans and agents

## Storage

**Session folder**:
The directory that holds one project's saved sessions.
_Avoid_: session dir

## Checking

**Invariant**:
A rule about what the code does that must hold in every case, checked by its **tests** and, where the tools allow, by a **formal spec** or **formal model**.
_Avoid_: property, guarantee, promise

**Test**:
One concrete example of an **invariant**, with real values, checked against a **formal spec**, a **formal model**, or the running app.
_Avoid_: SPOT

## Relationships

- A **session folder** belongs to one working directory.
</Callout>
"""


class WorkedExample(unittest.TestCase):
    def test_worked_example_follows_the_template(self):
        self.assertEqual([], [f.render("example") for f in checker.check(worked_example())])

    def test_plain_rendering_of_the_worked_example_follows_the_template(self):
        plain = checker.to_plain_markdown(worked_example())
        self.assertNotIn("<Callout", plain)
        self.assertNotIn("<Figure>", plain)
        self.assertIn("<details>\n<summary>A revoked or expired link opens no note.</summary>", plain)
        self.assertIn("**Caption:** The life of one share link.", plain)
        self.assertEqual([], [f.render("plain") for f in checker.check(plain)])

    def test_minimal_plan_without_formal_checks_follows_the_template(self):
        self.assertEqual([], [f.render("minimal") for f in checker.check(MINIMAL)])


class Template(unittest.TestCase):
    def test_every_template_placeholder_is_reported(self):
        lines = (SKILL / "references" / "template.md").read_text(encoding="utf-8").split("\n")
        for line in lines:
            reported = " ".join(checker.placeholder_spans(line))
            for span in re.findall(r"<[^<>\n]*>", line):
                if re.match(r"</?(Callout|Details|Figure|Caption)\b", span) or span in ("<a>", "<b>"):
                    continue
                self.assertIn(span, reported, line)

    def test_code_and_markup_are_not_placeholders(self):
        for line in [
            "live(store@, token@, now) ==> r == Ok::<DocId, LinkError>(store@[token@].doc),",
            "fn decode(input: &[u8]) -> Option<Vec<u8>>",
            "Pairs == {<<a, b>> : a \\in A, b \\in B}",
            "if a < b && c > d { return; }",
            "export function f(x: Readonly<Record<string, boolean>>): Promise<string | undefined>",
            '<Callout type="note" title="Formal spec" fold="0">',
            "<details open>",
            "See <https://example.com/x> and <!-- a member note -->",
            "x<br/>y",
        ]:
            self.assertEqual([], checker.placeholder_spans(line), line)

    def test_unfilled_values_in_gherkin_are_placeholders(self):
        self.assertEqual(["<the token>"], checker.placeholder_spans('  Given link "<the token>" for note 812'))


class Violations(unittest.TestCase):
    def setUp(self):
        self.text = worked_example()

    def test_summary_line_must_match_heading_and_description(self):
        text = replace_once(self.text, "  - `GET /s/{token}` → `resolve_link`: Opens the note",
                            "  - `GET /s/{token}` → `resolve_link`: Shows the note")
        self.assertIn("summary", rules(text))

    def test_summary_writes_links_as_code_spans(self):
        text = replace_once(self.text, "  - `GET /s/{token}` → `resolve_link`:",
                            f"  - `GET /s/{{token}}` → [`resolve_link`](https://github.com/acme/notes/blob/{SHA}/"
                            "crates/share/src/link.rs#L41-L58):")
        self.assertIn("summary", rules(text))

    def test_invariant_fold_closes_completely(self):
        text = replace_once(self.text, f'title="{SECURITY}" fold="0"', f'title="{SECURITY}" fold="1"')
        self.assertIn("fold", rules(text))

    def test_glossary_keeps_its_opening_line_in_view(self):
        text = replace_once(self.text, 'title="Glossary" fold="1"', 'title="Glossary" fold="0"')
        self.assertIn("fold", rules(text))

    def test_invariant_title_is_at_most_200_characters(self):
        long_title = "A revoked or expired link opens no note, " + "and nothing else either, " * 8 + "ever."
        text = self.text.replace(SECURITY, long_title)
        self.assertGreater(len(long_title), 200)
        self.assertIn("invariant", rules(text))

    def test_invariant_fold_needs_a_figure(self):
        start, end = invariant_fold(self.text, SECURITY)
        fold = self.text[start:end]
        without = fold[:fold.index("<Figure>")] + fold[fold.index("</Figure>") + len("</Figure>"):]
        self.assertIn("invariant", rules(self.text[:start] + without + self.text[end:]))

    def test_invariant_fold_needs_tests(self):
        start, end = invariant_fold(self.text, FUNCTIONAL)
        fold = self.text[start:end]
        without = fold[:fold.index("**Tests**")] + "</Callout>\n"
        self.assertIn("invariant", rules(self.text[:start] + without + self.text[end:]))

    def test_code_outside_folds_is_refused(self):
        text = replace_once(self.text, "### Formal Spec\n", "```rust\nfn helper() {}\n```\n\n### Formal Spec\n")
        self.assertIn("code", rules(text))

    def test_scenario_needs_its_tags(self):
        text = replace_once(self.text, "@test @formal-spec @live_link_opens_its_note\n", "")
        self.assertIn("scenario", rules(text))

    def test_evidence_tag_comes_from_the_checking_words(self):
        text = replace_once(self.text, "@test @formal-spec @live_link_opens_its_note",
                            "@test @unit @live_link_opens_its_note")
        self.assertIn("scenario", rules(text))

    def test_computer_use_scenario_needs_its_storyboard(self):
        start = self.text.index("@agent-browser @running-app")
        figure = self.text.index("<Figure>", start)
        end = self.text.index("</Figure>", figure) + len("</Figure>")
        self.assertIn("scenario", rules(self.text[:figure] + self.text[end:]))

    def test_invariant_fold_shows_its_own_comment_alone(self):
        start, end = invariant_fold(self.text, FUNCTIONAL)
        fold = self.text[start:end].replace(
            "        !live(store@, token@, now) ==> r.is_err(),\n",
            f"        // {SECURITY}\n        !live(store@, token@, now) ==> r.is_err(),\n", 1)
        self.assertIn("comment", rules(self.text[:start] + fold + self.text[end:]))

    def test_invariant_fold_quotes_its_comment_word_for_word(self):
        start, end = invariant_fold(self.text, FUNCTIONAL)
        fold = self.text[start:end].replace(f"// {FUNCTIONAL}", "// A live link opens its note.", 1)
        self.assertIn("comment", rules(self.text[:start] + fold + self.text[end:]))

    def test_model_definitions_may_come_before_the_invariant_statement(self):
        start, end = invariant_fold(self.text, FUNCTIONAL)
        fold = self.text[start:end]
        definitions = (f"[`models/tla/ShareLinks.tla:20-24`](https://github.com/acme/notes/blob/{SHA}/models/tla/"
                       "ShareLinks.tla#L20-L24)\n```tla\nNoDoc == CHOOSE d : d \\notin Docs\n```\n\n")
        fold = fold.replace("**Formal model**\n\n", "**Formal model**\n\n" + definitions, 1)
        self.assertEqual([], [f.render("x") for f in checker.check(self.text[:start] + fold + self.text[end:])])

    def test_invariant_fold_shows_the_entrypoint_contract_again(self):
        start, end = invariant_fold(self.text, FUNCTIONAL)
        fold = self.text[start:end]
        spec = fold.index("[`crates/share/src/link.rs:41-58`]")
        after = fold.index("[`crates/share/src/link.rs:20-27`]")
        fold = fold[:spec] + fold[after:]
        self.assertIn("contract", rules(self.text[:start] + fold + self.text[end:]))

    def test_entrypoint_contract_shows_every_invariant_comment(self):
        text = replace_once(self.text, f"        // {SECURITY}\n        !live(store@, token@, now) ==> r.is_err(),\n"
                            "```\n</Callout>", "        !live(store@, token@, now) ==> r.is_err(),\n```\n</Callout>")
        self.assertIn("contract", rules(text))

    def test_permalinks_pin_a_commit(self):
        text = self.text.replace(f"blob/{SHA}/crates/share/src/clock.rs", "blob/main/crates/share/src/clock.rs")
        self.assertIn("permalink", rules(text))

    def test_permalink_lines_match_the_label(self):
        text = self.text.replace("store.rs#L58-L66", "store.rs#L58-L70")
        self.assertIn("permalink", rules(text))

    def test_checking_lists_only_the_checks_used(self):
        text = MINIMAL.replace("## Relationships", "**Formal model**:\nA description of the code's behaviour in a "
                               "modelling language, checked in place of the code.\n\n## Relationships")
        self.assertIn("glossary", rules(text))

    def test_checking_entries_are_copied_word_for_word(self):
        text = MINIMAL.replace("_Avoid_: SPOT", "_Avoid_: spot test")
        self.assertIn("glossary", rules(text))

    def test_mixed_renderings_are_refused(self):
        text = replace_once(self.text, "<Details summary=\"Scenario: A fresh link opens note 812\">",
                            "<details>\n<summary>Scenario: A fresh link opens note 812</summary>")
        self.assertIn("rendering", rules(text))

    def test_plain_rendering_gives_a_figure_no_fold_of_its_own(self):
        plain = checker.to_plain_markdown(MINIMAL)
        plain = replace_once(plain, "```mermaid", "<details>\n<summary>Diagram</summary>\n\n```mermaid")
        plain = replace_once(plain, "result stays under sessions.\n", "result stays under sessions.\n\n</details>\n")
        self.assertIn("rendering", rules(plain))

    def test_plain_rendering_starts_folds_closed(self):
        plain = checker.to_plain_markdown(MINIMAL)
        plain = replace_once(plain, "<details>\n<summary>The folder", "<details open>\n<summary>The folder")
        self.assertIn("fold", rules(plain))


class MemberContent(unittest.TestCase):
    def test_member_additions_are_accepted(self):
        text = worked_example()
        text = replace_once(text, "# Entrypoints\n", "![Share dialog](https://notes.acme.test/img/share.png)\n\n"
                            "# Entrypoints\n")
        text = replace_once(text, "### Invariants\n", "### Invariants\n\n> Note from Ada: the expiry window is "
                            "24 hours by default.\n\n<Callout type=\"info\" title=\"Rollout\">\nShips behind the "
                            "`share_links` flag.\n</Callout>\n")
        text = replace_once(text, "> **Decision:**", "```mermaid\nflowchart LR\n    A[owner] --> B[link]\n```\n\n"
                            "> **Decision:**")
        self.assertEqual([], [f.render("member") for f in checker.check(text)])


class CommandLine(unittest.TestCase):
    def test_exit_status_reports_the_result(self):
        import contextlib
        import io
        import tempfile
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()):
            good = Path(folder) / "good.md"
            good.write_text(worked_example(), encoding="utf-8")
            plain = Path(folder) / "plain.md"
            self.assertEqual(0, checker.main([str(good), "--plain-out", str(plain)]))
            self.assertTrue(plain.read_text(encoding="utf-8").startswith("# Share links"))
            bad = Path(folder) / "bad.md"
            bad.write_text((SKILL / "references" / "template.md").read_text(encoding="utf-8"), encoding="utf-8")
            self.assertEqual(1, checker.main([str(bad), "--json"]))


if __name__ == "__main__":
    unittest.main()
