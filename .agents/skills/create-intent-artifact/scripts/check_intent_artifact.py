#!/usr/bin/env python3
"""Check an intent artifact (plan) against the create-intent-artifact template and document rules.

  check_intent_artifact.py plan.md                 # exit 0 when it follows the template, 1 otherwise
  check_intent_artifact.py plan.md --json          # machine-readable findings
  check_intent_artifact.py plan.md --plain-out plain.md   # also write the plain-Markdown rendering

Standard library only. Content a member adds anywhere (a diagram, a picture, a note) is accepted.
"""

from __future__ import annotations

import argparse
import html
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Tuple

MAX_TITLE = 200
EVIDENCE = ("formal-spec", "formal-model", "running-app")
DIAGRAM_LANGUAGES = {
    "mermaid", "dot", "graphviz", "plantuml", "puml", "d2", "svg", "svgbob", "ditaa", "nomnoml", "wavedrom",
}
OPENING_LINE = "Shared vocabulary for humans and agents"
CHECKING_ENTRIES = {
    "Invariant": (
        "A rule about what the code does that must hold in every case, checked by its **tests** and, where the "
        "tools allow, by a **formal spec** or **formal model**.\n_Avoid_: property, guarantee, promise"
    ),
    "Test": (
        "One concrete example of an **invariant**, with real values, checked against a **formal spec**, a "
        "**formal model**, or the running app.\n_Avoid_: SPOT"
    ),
    "Formal spec": "The contract written on the code itself and proved against it.",
    "Formal model": "A description of the code's behaviour in a modelling language, checked in place of the code.",
}
KNOWN_TAGS = {
    "callout", "details", "summary", "figure", "caption", "img", "a", "br", "p", "div", "span", "sub", "sup", "kbd",
    "picture", "source", "video", "table", "thead", "tbody", "tr", "td", "th", "em", "strong", "code", "pre", "hr",
    "ul", "ol", "li", "b", "i", "u", "s", "small", "mark", "abbr", "cite", "q", "dl", "dt", "dd",
}
TEMPLATE_WORDS = {
    "signature", "clause", "language", "file", "a", "b", "author", "tag", "function", "evidence", "word", "x", "y",
    "term", "description",
}

LINK = re.compile(r"\[`([^`]+)`\]\(([^)\s]+)\)")
LABEL = re.compile(r"^(?P<path>[^:\s]+):(?P<a>\d+)(?:-(?P<b>\d+))?$")
SHA = re.compile(r"(?:^|/)([0-9a-f]{40}|[0-9a-f]{64})(?:/|$)")
ANCHOR = re.compile(r"#L(?P<a>\d+)(?:C\d+)?(?:-L?(?P<b>\d+)(?:C\d+)?)?$")
FENCE = re.compile(r"^(?P<indent>\s*)(?P<marks>`{3,}|~{3,})(?P<info>.*)$")
TAG = re.compile(
    r"<(?P<close>/)?(?P<name>Callout|Details|Figure|Caption|details|summary)\b(?P<attrs>(?:\s+[\w-]+(?:=\"[^\"]*\")?)*)\s*>"
)
ATTR = re.compile(r"([\w-]+)(?:=\"([^\"]*)\")?")
INLINE_CODE = re.compile(r"(`+)(.+?)\1")
ENTRYPOINT_HEADING = re.compile(r"^(?P<number>\d+)\.\s+(?P<text>.+)$")
COMMENT = re.compile(r"(?://+|(?<![\w-])--(?!-)|\\\*|\(\*+|#(?![\[!]))\s?(?P<text>.*?)\s*(?:\*+\))?\s*$")


@dataclass
class Finding:
    line: int
    rule: str
    message: str

    def render(self, path: str) -> str:
        return f"{path}:{self.line}: [{self.rule}] {self.message}"


@dataclass
class Fence:
    start: int
    end: int
    language: str
    body: List[str]
    folds: Tuple["Fold", ...]
    figure: Optional["Figure"]


@dataclass
class Figure:
    start: int
    end: int = 0
    pictures: int = 0
    captions: List[str] = field(default_factory=list)
    fold: Optional["Fold"] = None


@dataclass
class Fold:
    kind: str
    start: int
    title: str = ""
    attributes: Dict[str, str] = field(default_factory=dict)
    parent: Optional["Fold"] = None
    end: int = 0
    children: List["Fold"] = field(default_factory=list)

    @property
    def is_scenario(self) -> bool:
        return self.title.startswith("Scenario:")


@dataclass
class Heading:
    line: int
    level: int
    text: str
    inside_fold: bool


@dataclass
class Document:
    lines: List[str]
    mode: str
    folds: List[Fold] = field(default_factory=list)
    fences: List[Fence] = field(default_factory=list)
    figures: List[Figure] = field(default_factory=list)
    headings: List[Heading] = field(default_factory=list)
    plain_captions: List[int] = field(default_factory=list)
    pictures: List[Tuple[int, Optional[Fold]]] = field(default_factory=list)

    def fold_at(self, line: int) -> Optional[Fold]:
        best = None
        for fold in self.folds:
            if fold.start <= line <= fold.end and (best is None or fold.start >= best.start):
                best = fold
        return best


def strip_inline_code(text: str) -> str:
    return INLINE_CODE.sub(lambda match: " " * len(match.group(0)), text)


def normalize(text: str) -> str:
    return " ".join(html.unescape(text).split())


def is_picture_line(line: str) -> bool:
    stripped = line.strip()
    return stripped.startswith("![") or stripped.lower().startswith("<img")


def parse(text: str, findings: List[Finding]) -> Document:
    lines = text.split("\n")
    chopin = bool(re.search(r"^\s*<(Callout|Details|Figure)\b", text, re.M))
    plain = bool(re.search(r"^\s*<details\b", text, re.M))
    if chopin and plain:
        first_plain = next(i for i, line in enumerate(lines, 1) if re.match(r"\s*<details\b", line))
        findings.append(Finding(first_plain, "rendering", "mixes Chopin components with plain-Markdown <details>; "
                                "write the whole plan in one rendering"))
    document = Document(lines, "chopin" if chopin or not plain else "plain")
    stack: List[Fold] = []
    figure: Optional[Figure] = None
    pending_summary: Optional[Fold] = None
    open_fence: Optional[Tuple[int, str, str, List[str]]] = None
    caption_open: Optional[Tuple[int, List[str]]] = None

    for number, line in enumerate(lines, 1):
        if open_fence is not None:
            start, marks, language, body = open_fence
            if line.strip().startswith(marks) and set(line.strip()) <= set(marks[0]):
                document.fences.append(Fence(start, number, language, body, tuple(stack), figure))
                if figure is not None and language != "gherkin":
                    figure.pictures += 1
                if language in DIAGRAM_LANGUAGES or figure is not None:
                    document.pictures.append((start, stack[-1] if stack else None))
                open_fence = None
            else:
                body.append(line)
            continue
        fence = FENCE.match(line)
        if fence:
            info = fence.group("info").strip()
            language = info.split()[0].lower() if info else ""
            open_fence = (number, fence.group("marks"), language, [])
            continue
        if caption_open is not None:
            closing = line.find("</Caption>")
            caption_open[1].append(line[:closing] if closing >= 0 else line)
            if closing >= 0:
                if figure is not None:
                    figure.captions.append(normalize(" ".join(caption_open[1])))
                caption_open = None
            continue
        heading = re.match(r"^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$", line)
        if heading:
            document.headings.append(Heading(number, len(heading.group(1)), heading.group(2), bool(stack)))
        if is_picture_line(line):
            if figure is not None:
                figure.pictures += 1
            document.pictures.append((number, stack[-1] if stack else None))
        if line.strip().startswith("**Caption:**"):
            document.plain_captions.append(number)
        scan = strip_inline_code(line)
        for tag in TAG.finditer(scan):
            name, closing = tag.group("name"), bool(tag.group("close"))
            attributes = {key: value or "" for key, value in ATTR.findall(tag.group("attrs") or "")}
            if name in ("Callout", "Details", "details"):
                if closing:
                    if not stack or stack[-1].kind != name:
                        findings.append(Finding(number, "structure", f"</{name}> closes nothing that is open"))
                        continue
                    closed = stack.pop()
                    closed.end = number
                    continue
                fold = Fold(name, number, attributes=attributes, parent=stack[-1] if stack else None)
                if name == "Callout":
                    fold.title = normalize(attributes.get("title", ""))
                elif name == "Details":
                    fold.title = normalize(attributes.get("summary", ""))
                else:
                    pending_summary = fold
                if fold.parent is not None:
                    fold.parent.children.append(fold)
                document.folds.append(fold)
                stack.append(fold)
            elif name == "summary" and not closing:
                rest = line[line.find(tag.group(0)) + len(tag.group(0)):]
                end = rest.find("</summary>")
                if pending_summary is not None:
                    pending_summary.title = normalize(rest[:end] if end >= 0 else rest)
                    pending_summary = None
            elif name == "Figure":
                if closing:
                    if figure is None:
                        findings.append(Finding(number, "structure", "</Figure> closes nothing that is open"))
                    else:
                        figure.end = number
                        figure = None
                else:
                    figure = Figure(number, fold=stack[-1] if stack else None)
                    document.figures.append(figure)
            elif name == "Caption" and not closing:
                rest = line[line.find(tag.group(0)) + len(tag.group(0)):]
                end = rest.find("</Caption>")
                if end >= 0:
                    if figure is not None:
                        figure.captions.append(normalize(rest[:end]))
                    else:
                        findings.append(Finding(number, "rendering", "<Caption> outside a <Figure>"))
                else:
                    caption_open = (number, [rest])
    if open_fence is not None:
        findings.append(Finding(open_fence[0], "structure", "code fence is never closed"))
    for fold in stack:
        fold.end = len(lines)
        findings.append(Finding(fold.start, "structure", f"<{fold.kind}> is never closed"))
    if figure is not None:
        figure.end = len(lines)
        findings.append(Finding(figure.start, "structure", "<Figure> is never closed"))
    return document


def code_link_label(line: str) -> Optional[Tuple[str, str]]:
    match = LINK.search(line)
    if not match:
        return None
    return match.group(1), match.group(2)


def check_permalink(label: str, url: str, line: int, findings: List[Finding], *, needs_lines: bool) -> None:
    if not SHA.search(url.split("#")[0]):
        findings.append(Finding(line, "permalink", f"`{label}` must link to the file at a full commit SHA, not a "
                                "branch: " + url))
    anchor = ANCHOR.search(url)
    label_match = LABEL.match(label)
    if needs_lines and not label_match:
        findings.append(Finding(line, "permalink", f"label `{label}` must read `<file>:<a>-<b>`"))
    if not anchor:
        findings.append(Finding(line, "permalink", f"`{label}` must link to its lines (#L<a>-L<b>): {url}"))
        return
    if label_match:
        path = url.split("#")[0].rstrip("/")
        if not path.endswith("/" + label_match.group("path")) and not path.endswith(label_match.group("path")):
            findings.append(Finding(line, "permalink", f"`{label}` names a file the link does not point at: {url}"))
        wanted = (label_match.group("a"), label_match.group("b") or label_match.group("a"))
        got = (anchor.group("a"), anchor.group("b") or anchor.group("a"))
        if wanted != got:
            findings.append(Finding(line, "permalink", f"`{label}` covers lines {wanted[0]}-{wanted[1]} but its "
                                    f"link covers {got[0]}-{got[1]}"))


def comment_stream(body: List[str]) -> str:
    texts = []
    for line in body:
        match = COMMENT.search(line)
        if match:
            texts.append(match.group("text"))
    return " " + normalize(" ".join(texts)) + " "


def mentions(stream: str, title: str) -> bool:
    return bool(title) and normalize(title) in stream


def section_lines(document: Document, title: str) -> Optional[Tuple[int, int]]:
    tops = [h for h in document.headings if h.level == 1 and not h.inside_fold]
    for index, heading in enumerate(tops):
        if heading.text == title:
            end = tops[index + 1].line - 1 if index + 1 < len(tops) else len(document.lines)
            return heading.line, end
    return None


def first_content_line(lines: List[str], start: int, end: int) -> Tuple[int, str]:
    for number in range(start, end + 1):
        if lines[number - 1].strip():
            return number, lines[number - 1].strip()
    return start, ""


def summary_form(text: str) -> str:
    return normalize(LINK.sub(lambda match: f"`{match.group(1)}`", text))


@dataclass
class Entrypoint:
    number: int
    line: int
    text: str
    end: int
    description: str = ""
    subsections: Dict[str, Tuple[int, int]] = field(default_factory=dict)


def check_header(document: Document, findings: List[Finding]) -> None:
    lines = document.lines
    number, first = first_content_line(lines, 1, len(lines))
    if not first.startswith("# "):
        findings.append(Finding(number, "header", "the plan starts with `# <Plan title>`"))
        return
    _, table = first_content_line(lines, number + 1, len(lines))
    if not re.match(r"^\|\s*Author\(s\)\s*\|\s*Tags\s*\|$", table):
        findings.append(Finding(number + 1, "header", "the title is followed by the `| Author(s) | Tags |` table"))
    order = [h.text for h in document.headings if h.level == 1 and not h.inside_fold]
    for name in ("Summary", "Entrypoints", "Glossary"):
        if name not in order:
            findings.append(Finding(number, "header", f"missing `# {name}`"))
    present = [name for name in order if name in ("Summary", "Entrypoints", "Glossary")]
    if present != [name for name in ("Summary", "Entrypoints", "Glossary") if name in present]:
        findings.append(Finding(number, "header", "the top-level sections run Summary, Entrypoints, Glossary"))


def collect_entrypoints(document: Document, findings: List[Finding]) -> List[Entrypoint]:
    bounds = section_lines(document, "Entrypoints")
    if bounds is None:
        return []
    start, end = bounds
    heads = [h for h in document.headings if h.level == 2 and not h.inside_fold and start < h.line <= end]
    entrypoints = []
    for index, heading in enumerate(heads):
        stop = heads[index + 1].line - 1 if index + 1 < len(heads) else end
        match = ENTRYPOINT_HEADING.match(heading.text)
        if not match:
            findings.append(Finding(heading.line, "entrypoint", "an entrypoint heading reads `## <n>. `<entrypoint>` "
                                    "→ [`<function>`](<permalink>)`"))
            continue
        entry = Entrypoint(int(match.group("number")), heading.line, match.group("text"), stop)
        if entry.number != len(entrypoints) + 1:
            findings.append(Finding(heading.line, "entrypoint", f"entrypoints are numbered from 1 in order; expected "
                                    f"{len(entrypoints) + 1}"))
        if not re.match(r"^`[^`]+`\s+→\s+\[`[^`]+`\]\([^)]+\)$", entry.text):
            findings.append(Finding(heading.line, "entrypoint", "the heading reads `` `<entrypoint>` → "
                                    "[`<function>`](<permalink>) ``"))
        else:
            label, url = code_link_label(entry.text) or ("", "")
            check_permalink(label, url, heading.line, findings, needs_lines=False)
        line_number, first = first_content_line(document.lines, heading.line + 1, stop)
        described = re.match(r"^\*\*Description:\*\*\s+(.+)$", first)
        if not described:
            findings.append(Finding(line_number, "entrypoint", "the heading is followed by `**Description:** <one "
                                    "sentence>`"))
        else:
            entry.description = normalize(described.group(1))
        subs = [h for h in document.headings if h.level == 3 and not h.inside_fold and heading.line < h.line <= stop]
        for sub_index, sub in enumerate(subs):
            sub_end = subs[sub_index + 1].line - 1 if sub_index + 1 < len(subs) else stop
            if sub.text in ("Formal Spec", "Formal Model", "Invariants"):
                entry.subsections[sub.text] = (sub.line, sub_end)
        order = [h.text for h in subs if h.text in ("Formal Spec", "Formal Model", "Invariants")]
        if order != [name for name in ("Formal Spec", "Formal Model", "Invariants") if name in order]:
            findings.append(Finding(heading.line, "entrypoint", "subsections run Formal Spec, Formal Model, "
                                    "Invariants"))
        if "Invariants" not in entry.subsections:
            findings.append(Finding(heading.line, "entrypoint", "every entrypoint has `### Invariants` with one fold "
                                    "per invariant"))
        entrypoints.append(entry)
    if not entrypoints:
        findings.append(Finding(start, "entrypoint", "`# Entrypoints` holds at least one numbered `##` entrypoint"))
    return entrypoints


def check_summary(document: Document, entrypoints: List[Entrypoint], findings: List[Finding]) -> None:
    bounds = section_lines(document, "Summary")
    if bounds is None:
        return
    start, end = bounds
    lines = document.lines[start:end]
    if not any(re.match(r"^- \*\*What it does:\*\*\s+\S", line) for line in lines):
        findings.append(Finding(start, "summary", "the Summary opens with `- **What it does:** <one line>`"))
    try:
        anchor = next(i for i, line in enumerate(lines) if line.strip() == "- **Entrypoints:**")
    except StopIteration:
        findings.append(Finding(start, "summary", "the Summary lists `- **Entrypoints:**`"))
        return
    items = []
    for offset in range(anchor + 1, len(lines)):
        line = lines[offset]
        if re.match(r"^\s+- ", line):
            items.append((start + offset + 1, line.strip()[2:]))
        elif line.strip() and not line.startswith(" "):
            break
    if len(items) != len(entrypoints):
        findings.append(Finding(start + anchor + 1, "summary", f"the Summary lists {len(items)} entrypoints but "
                                f"`# Entrypoints` has {len(entrypoints)}"))
    for (line, item), entry in zip(items, entrypoints):
        if LINK.search(item):
            findings.append(Finding(line, "summary", "write links as code spans in the Summary (`` `<function>` `` "
                                    "with no URL)"))
        expected = f"{summary_form(entry.text)}: {entry.description}"
        if summary_form(item) != expected:
            findings.append(Finding(line, "summary", f"must read exactly `{expected}` (entrypoint {entry.number}'s "
                                    "heading after its number, then its **Description:**)"))


def folds_in(document: Document, bounds: Tuple[int, int], *, top_only: bool = True) -> List[Fold]:
    start, end = bounds
    return [f for f in document.folds if start <= f.start <= end and (f.parent is None or not top_only)]


def blocks_after(document: Document, fold: Fold, marker: str, stop_markers: Tuple[str, ...]) -> List[Fence]:
    lines = document.lines
    begin = None
    finish = fold.end
    for number in range(fold.start + 1, fold.end):
        stripped = lines[number - 1].strip()
        if stripped == marker and begin is None:
            begin = number
        elif begin is not None and stripped in stop_markers:
            finish = number
            break
    if begin is None:
        return []
    return [f for f in document.fences if begin < f.start < finish and f.folds and f.folds[-1] is fold
            and f.figure is None and f.language not in DIAGRAM_LANGUAGES]


def has_marker(document: Document, fold: Fold, marker: str) -> Optional[int]:
    for number in range(fold.start + 1, fold.end):
        if document.lines[number - 1].strip() == marker:
            inner = document.fold_at(number)
            if inner is fold:
                return number
    return None


def preceding_label(document: Document, fence: Fence) -> Optional[Tuple[str, str, int]]:
    for number in range(fence.start - 1, 0, -1):
        line = document.lines[number - 1].strip()
        if not line:
            continue
        found = code_link_label(line)
        if found and line.startswith("[`"):
            return found[0], found[1], number
        return None
    return None


def figure_in(document: Document, fold: Fold) -> bool:
    if document.mode == "chopin":
        return any(fig.fold is fold and fig.pictures and fig.captions for fig in document.figures)
    for number in document.plain_captions:
        if document.fold_at(number) is fold and caption_follows_picture(document, number):
            return True
    return False


def caption_follows_picture(document: Document, caption_line: int) -> bool:
    for number in range(caption_line - 1, 0, -1):
        line = document.lines[number - 1].strip()
        if not line:
            continue
        if is_picture_line(line):
            return True
        return any(fence.end == number for fence in document.fences)
    return False


def check_scenarios(document: Document, fold: Fold, findings: List[Finding]) -> int:
    count = 0
    tests_line = has_marker(document, fold, "**Tests**")
    for child in fold.children:
        if not child.is_scenario:
            continue
        count += 1
        if tests_line is None or child.start < tests_line:
            findings.append(Finding(child.start, "scenario", "scenarios sit under the invariant's **Tests**"))
        fences = [f for f in document.fences if f.folds and f.folds[-1] is child and f.language == "gherkin"]
        if len(fences) != 1:
            findings.append(Finding(child.start, "scenario", "each scenario fold holds exactly one ```gherkin block"))
            continue
        gherkin = fences[0]
        name = child.title[len("Scenario:"):].strip()
        steps = [line.strip() for line in gherkin.body if line.strip()]
        scenario_lines = [i for i, line in enumerate(steps) if re.match(r"^Scenario( Outline)?:", line)]
        if len(scenario_lines) != 1:
            findings.append(Finding(gherkin.start, "scenario", "one test is one `Scenario:`"))
            continue
        index = scenario_lines[0]
        if steps[index].startswith("Scenario Outline"):
            findings.append(Finding(gherkin.start, "scenario", "use a `Scenario:` with real values, not an Outline"))
        if normalize(steps[index][len("Scenario:"):]) != normalize(name):
            findings.append(Finding(gherkin.start, "scenario", f"the fold reads `Scenario: {name}` but the Gherkin "
                                    f"reads `{steps[index]}`"))
        tags = steps[index - 1].split() if index > 0 and steps[index - 1].startswith("@") else []
        if not tags or not all(tag.startswith("@") and len(tag) > 1 for tag in tags):
            findings.append(Finding(gherkin.start, "scenario", "the Scenario line is preceded by its tags "
                                    "(`@test @<evidence> @<function>` or `@<tool> @<evidence>`)"))
        elif tags[0] == "@test":
            if len(tags) != 3:
                findings.append(Finding(gherkin.start, "scenario", "a test scenario is tagged exactly `@test "
                                        "@<evidence> @<the test's function name>`"))
            elif tags[1][1:] not in EVIDENCE:
                findings.append(Finding(gherkin.start, "scenario", f"evidence tag `{tags[1]}` is not one of "
                                        + ", ".join("@" + e for e in EVIDENCE)))
        else:
            if len(tags) != 2 or tags[1][1:] not in EVIDENCE:
                findings.append(Finding(gherkin.start, "scenario", "a computer-use scenario is tagged `@<tool> "
                                        "@<evidence>` with evidence one of " + ", ".join("@" + e for e in EVIDENCE)))
            if not figure_in(document, child):
                findings.append(Finding(child.start, "scenario", "a computer-use scenario carries its storyboard "
                                        "figure (screenshots, or a Mermaid flow of its steps) with a caption"))
        keywords = {line.split()[0] for line in steps[index + 1:]}
        for keyword in ("Given", "When", "Then"):
            if keyword not in keywords:
                findings.append(Finding(gherkin.start, "scenario", f"the scenario has a `{keyword}` step"))
    return count


def check_formal_blocks(document: Document, fold: Fold, marker: str, stops: Tuple[str, ...], title: str,
                        others: List[str], contract_label: Optional[str], findings: List[Finding]) -> bool:
    blocks = blocks_after(document, fold, marker, stops)
    if not blocks:
        findings.append(Finding(fold.start, "invariant", f"{marker} is followed by its permalinked code"))
        return False
    quoted = False
    contract_seen = contract_label is None
    for block in blocks:
        label = preceding_label(document, block)
        if label is None:
            findings.append(Finding(block.start, "invariant", "each formal block is preceded by its "
                                    "[`<file>:<a>-<b>`](<permalink>) line"))
            continue
        stream = comment_stream(block.body)
        if label[0] == contract_label:
            contract_seen = True
            if not mentions(stream, title):
                findings.append(Finding(block.start, "comment", f"the entrypoint's contract `{label[0]}` shown here "
                                        f"carries this invariant's comment, word for word: `// {title}`"))
        quoted = quoted or mentions(stream, title)
        for other in others:
            if mentions(stream, other):
                findings.append(Finding(block.start, "comment", "an invariant's fold shows only its own comment; "
                                        f"drop the comment `{other}` from this block (keep its clause)"))
    if not contract_seen:
        findings.append(Finding(fold.start, "contract", f"{marker} shows the entrypoint's contract again, with the "
                                f"same permalink label `{contract_label}`, carrying only this invariant's comment"))
    if not quoted:
        findings.append(Finding(fold.start, "comment", f"no block under {marker} carries this invariant as a comment "
                                f"word for word (the fold title): `{title}`; put it above the clause or definition "
                                "that states it, in the source and in the quote"))
    return quoted


def check_entrypoint(document: Document, entry: Entrypoint, titles: Dict[str, int],
                     findings: List[Finding]) -> Tuple[bool, bool]:
    used_spec = used_model = False
    contract: Dict[str, Tuple[str, str]] = {}
    for section, expected_title in (("Formal Spec", "Formal spec"), ("Formal Model", "Formal model")):
        if section not in entry.subsections:
            continue
        folds = folds_in(document, entry.subsections[section])
        if not folds or folds[0].title != expected_title:
            findings.append(Finding(entry.subsections[section][0], "fold", f"### {section} holds one fold titled "
                                    f"\"{expected_title}\""))
            continue
        fold = folds[0]
        check_fold_closed(document, fold, findings)
        fences = [f for f in document.fences if f.folds and f.folds[-1] is fold]
        if not fences:
            findings.append(Finding(fold.start, "contract", f"the {expected_title} fold quotes the code"))
            continue
        streams = []
        for fence in fences:
            label = preceding_label(document, fence)
            if label is None:
                findings.append(Finding(fence.start, "contract", "each formal block is preceded by its "
                                        "[`<file>:<a>-<b>`](<permalink>) line"))
                continue
            streams.append((label[0], comment_stream(fence.body)))
        if streams:
            contract[section] = (streams[0][0], " ".join(stream for _, stream in streams))
        used_spec = used_spec or section == "Formal Spec"
        used_model = used_model or section == "Formal Model"

    invariants = []
    if "Invariants" in entry.subsections:
        candidates = folds_in(document, entry.subsections["Invariants"])
        invariants = [f for f in candidates if f.kind != "Callout" or f.attributes.get("type", "note") == "note"]
        if not invariants:
            findings.append(Finding(entry.subsections["Invariants"][0], "invariant", "### Invariants holds one fold "
                                    "per invariant"))
    own_titles = [fold.title for fold in invariants]
    for fold in invariants:
        check_fold_closed(document, fold, findings)
        title = fold.title
        if not title:
            findings.append(Finding(fold.start, "invariant", "the invariant's fold is titled with the invariant"))
        if len(title) > MAX_TITLE:
            findings.append(Finding(fold.start, "invariant", f"the invariant title is {len(title)} characters; "
                                    f"keep it at most {MAX_TITLE}"))
        if title in titles:
            findings.append(Finding(fold.start, "invariant", f"the same invariant title is already used on line "
                                    f"{titles[title]}"))
        titles.setdefault(title, fold.start)
        if not figure_in(document, fold):
            findings.append(Finding(fold.start, "invariant", "every invariant fold opens with a diagram and its "
                                    "caption"))
        if has_marker(document, fold, "**Tests**") is None:
            findings.append(Finding(fold.start, "invariant", "every invariant fold has **Tests**"))
        if check_scenarios(document, fold, findings) == 0:
            findings.append(Finding(fold.start, "invariant", "**Tests** holds at least one scenario fold"))
        others = [other for other in own_titles if other != title]
        stops = ("**Formal spec**", "**Formal model**", "**Tests**")
        spec_line = has_marker(document, fold, "**Formal spec**")
        model_line = has_marker(document, fold, "**Formal model**")
        if "Formal Spec" in entry.subsections and spec_line is None:
            findings.append(Finding(fold.start, "contract", "this entrypoint has a formal spec, so the fold shows the "
                                    "contract again with this invariant's comment alone (an invariant checked only "
                                    "by tests quotes the contract the proofs assume)"))
        if spec_line is not None:
            used_spec = True
            check_formal_blocks(document, fold, "**Formal spec**", stops, title, others,
                                contract.get("Formal Spec", (None, ""))[0], findings)
        if model_line is not None:
            used_model = True
            quoted = check_formal_blocks(document, fold, "**Formal model**", stops, title, others, None, findings)
            if quoted and "Formal Model" in contract and not mentions(contract["Formal Model"][1], title):
                findings.append(Finding(entry.subsections["Formal Model"][0], "contract", "the entrypoint's Formal "
                                        f"model fold states every modelled invariant with its comment; missing "
                                        f"`{title}`"))
    if "Formal Spec" in contract:
        for title in own_titles:
            if title and not mentions(contract["Formal Spec"][1], title):
                findings.append(Finding(entry.subsections["Formal Spec"][0], "contract", "the entrypoint's Formal spec"
                                        f" fold shows every invariant's comment; missing `{title}`"))
    return used_spec, used_model


def check_fold_closed(document: Document, fold: Fold, findings: List[Finding]) -> None:
    if fold.kind == "Callout":
        if fold.attributes.get("fold") != "0":
            findings.append(Finding(fold.start, "fold", "entrypoint and invariant folds close completely: "
                                    "fold=\"0\""))
        if fold.attributes.get("type") != "note":
            findings.append(Finding(fold.start, "fold", "plan folds are Callouts with type=\"note\""))
    elif fold.kind == "details" and "open" in fold.attributes:
        findings.append(Finding(fold.start, "fold", "entrypoint and invariant folds start closed: drop `open`"))


def check_glossary(document: Document, used_spec: bool, used_model: bool, findings: List[Finding]) -> None:
    bounds = section_lines(document, "Glossary")
    if bounds is None:
        return
    folds = folds_in(document, bounds)
    if not folds or folds[0].title != "Glossary":
        findings.append(Finding(bounds[0], "glossary", "# Glossary holds one fold titled \"Glossary\""))
        return
    fold = folds[0]
    if fold.kind == "Callout":
        if fold.attributes.get("fold") != "1":
            findings.append(Finding(fold.start, "fold", "the Glossary keeps its opening line in view: fold=\"1\""))
        if fold.attributes.get("type") != "note":
            findings.append(Finding(fold.start, "fold", "the Glossary is a Callout with type=\"note\""))
    lines = document.lines
    start = fold.start + 1
    if fold.kind == "details":
        while start < fold.end and "<summary>" not in lines[start - 2]:
            start += 1
    _, opening = first_content_line(lines, start, fold.end - 1)
    if opening != OPENING_LINE:
        findings.append(Finding(fold.start, "glossary", f"the Glossary's opening line is `{OPENING_LINE}`"))
    body = "\n".join(lines[fold.start:fold.end - 1])
    clusters = [h for h in document.headings if h.level == 2 and fold.start < h.line < fold.end]
    names = [h.text for h in clusters]
    for required in ("Checking", "Relationships"):
        if required not in names:
            findings.append(Finding(fold.start, "glossary", f"the Glossary has `## {required}`"))
    entries = glossary_entries(lines, clusters, fold.end, "Checking")
    wanted = {"Invariant", "Test"} | ({"Formal spec"} if used_spec else set()) | ({"Formal model"} if used_model
                                                                                   else set())
    for name in sorted(wanted):
        if name not in entries:
            findings.append(Finding(fold.start, "glossary", f"## Checking defines **{name}**, a check the plan uses"))
        elif normalize(entries[name][1]) != normalize(CHECKING_ENTRIES[name]):
            findings.append(Finding(entries[name][0], "glossary", f"copy the **{name}** Checking entry word for word "
                                    "from the template"))
    for name in sorted(set(entries) - wanted):
        if name in CHECKING_ENTRIES:
            findings.append(Finding(entries[name][0], "glossary", f"## Checking lists only the checks the plan uses; "
                                    f"the plan has no {name.lower()}"))
    tcb = glossary_entries(lines, clusters, fold.end, "Trusted Computing Base", raw=True)
    for name, (line, text) in tcb.items():
        if "_(assumed)_" not in name and "_(assumed)_" not in text.split("\n")[0]:
            findings.append(Finding(line, "glossary", f"a Trusted Computing Base entry reads `**{name}** _(assumed)_:`"))
        found = LINK.search(text)
        if not found:
            findings.append(Finding(line, "glossary", f"the Trusted Computing Base entry for {name} links its "
                                    "contract: → [`<file>:<a>-<b>`](<permalink>)"))
    if "Relationships" in names and not re.search(r"^## Relationships\s*\n+\s*- ", body, re.M):
        findings.append(Finding(fold.start, "glossary", "## Relationships lists at least one relationship"))


def glossary_entries(lines: List[str], clusters: List[Heading], end: int, cluster: str, *,
                     raw: bool = False) -> Dict[str, Tuple[int, str]]:
    heading = next((h for h in clusters if h.text == cluster), None)
    if heading is None:
        return {}
    later = [h.line for h in clusters if h.line > heading.line]
    stop = later[0] if later else end
    entries: Dict[str, Tuple[int, str]] = {}
    current = None
    for number in range(heading.line + 1, stop):
        line = lines[number - 1]
        term = re.match(r"^\*\*(?P<name>[^*]+)\*\*(?P<rest>.*):\s*$", line.strip())
        if term:
            name = term.group("name").strip()
            current = name
            entries[name] = (number, term.group("rest").strip() if raw else "")
            continue
        if current is not None and line.strip():
            line_no, text = entries[current]
            entries[current] = (line_no, (text + "\n" + line.strip()).strip())
    return entries


def check_code(document: Document, findings: List[Finding]) -> None:
    summary = section_lines(document, "Summary")
    for fence in document.fences:
        inside_summary = summary is not None and summary[0] <= fence.start <= summary[1]
        if fence.figure is not None or fence.language in DIAGRAM_LANGUAGES:
            continue
        if fence.language == "gherkin":
            if not fence.folds or not fence.folds[-1].is_scenario:
                findings.append(Finding(fence.start, "code", "Gherkin sits inside its scenario's fold"))
            continue
        if inside_summary:
            continue
        if not fence.folds:
            findings.append(Finding(fence.start, "code", "outside the Summary the only code is the formal spec or "
                                    "model, inside a fold"))
            continue
        if fence.folds[-1].is_scenario:
            findings.append(Finding(fence.start, "code", "a scenario fold holds its Gherkin and storyboard only"))
            continue
        if preceding_label(document, fence) is None:
            findings.append(Finding(fence.start, "code", "formal code is preceded by its "
                                    "[`<file>:<a>-<b>`](<permalink>) line"))


HTML_TAG = re.compile(r"^/?(?P<name>[A-Za-z][\w-]*)(?:\s+(?:open|[\w:-]+=(?:\"[^\"]*\"|'[^']*'|[^\s\"'>]+)))*\s*/?$")
TEMPLATE_RANGE = re.compile(r"<a>-<b>")


def placeholder_spans(line: str) -> List[str]:
    found = [match.group(0) for match in TEMPLATE_RANGE.finditer(line)]
    for match in re.finditer(r"<([^<>\n]+)>", line):
        content, before, after = match.group(1), line[:match.start()], line[match.end():]
        if before.endswith("<") or after.startswith(">") or before.endswith("-") or after.startswith("-<"):
            continue
        if content[0].isspace() or content[-1].isspace() or content[0] in "!/=-?|;":
            continue
        tag = HTML_TAG.match(content)
        if tag and tag.group("name").lower() in KNOWN_TAGS:
            continue
        if re.match(r"^[a-z][a-z0-9+.-]*:\S+$", content, re.I):
            continue
        if re.search(r"(?:\w|::)$", before):
            continue
        if " " in content or content.lower() in TEMPLATE_WORDS:
            found.append(match.group(0))
    return found


def check_placeholders(document: Document, findings: List[Finding]) -> None:
    for number, line in enumerate(document.lines, 1):
        for span in placeholder_spans(line):
            findings.append(Finding(number, "placeholder", f"replace the template placeholder {span}"))


def check_rendering(document: Document, findings: List[Finding]) -> None:
    if document.mode == "chopin":
        for number in document.plain_captions:
            findings.append(Finding(number, "rendering", "a Chopin plan captions figures with <Caption>, not "
                                    "**Caption:**"))
        for figure in document.figures:
            if not figure.pictures:
                findings.append(Finding(figure.start, "rendering", "a <Figure> holds its picture or diagram"))
            if len(figure.captions) != 1:
                findings.append(Finding(figure.start, "rendering", "a <Figure> has exactly one <Caption>"))
        return
    for fold in document.folds:
        if fold.kind != "details":
            continue
        if not fold.title:
            findings.append(Finding(fold.start, "rendering", "each <details> carries its title in <summary>"))
        if not fold.children and only_figure(document, fold):
            findings.append(Finding(fold.start, "rendering", "a figure is its picture plus a **Caption:** line, "
                                    "with no fold of its own"))
    for number in document.plain_captions:
        if not caption_follows_picture(document, number):
            findings.append(Finding(number, "rendering", "a **Caption:** line sits right under its picture"))


def only_figure(document: Document, fold: Fold) -> bool:
    fenced = set()
    for fence in document.fences:
        if fold.start < fence.start < fold.end:
            if fence.language not in DIAGRAM_LANGUAGES:
                return False
            fenced.update(range(fence.start, fence.end + 1))
    rest = [document.lines[n - 1].strip() for n in range(fold.start + 1, fold.end)
            if n not in fenced and document.lines[n - 1].strip()]
    rest = [line for line in rest if not line.startswith("<summary>")]
    has_picture = bool(fenced) or any(is_picture_line(line) for line in rest)
    captions = [line for line in rest if line.startswith("**Caption:**")]
    return has_picture and bool(captions) and all(
        line.startswith("**Caption:**") or is_picture_line(line) for line in rest)


def check_links(document: Document, findings: List[Finding]) -> None:
    fenced = set()
    for fence in document.fences:
        fenced.update(range(fence.start, fence.end + 1))
    for number, line in enumerate(document.lines, 1):
        if number in fenced:
            continue
        for match in LINK.finditer(line):
            if LABEL.match(match.group(1)):
                check_permalink(match.group(1), match.group(2), number, findings, needs_lines=True)


def check(text: str) -> List[Finding]:
    findings: List[Finding] = []
    document = parse(text, findings)
    check_header(document, findings)
    entrypoints = collect_entrypoints(document, findings)
    check_summary(document, entrypoints, findings)
    titles: Dict[str, int] = {}
    used_spec = used_model = False
    for entry in entrypoints:
        spec, model = check_entrypoint(document, entry, titles, findings)
        used_spec, used_model = used_spec or spec, used_model or model
    check_glossary(document, used_spec, used_model, findings)
    check_code(document, findings)
    check_links(document, findings)
    check_placeholders(document, findings)
    check_rendering(document, findings)
    unique = {(f.line, f.rule, f.message): f for f in findings}
    return sorted(unique.values(), key=lambda f: (f.line, f.rule, f.message))


def to_plain_markdown(text: str) -> str:
    out = []
    in_fence: Optional[str] = None
    for line in text.split("\n"):
        stripped = line.strip()
        if in_fence is not None:
            out.append(line)
            if stripped.startswith(in_fence) and set(stripped) <= set(in_fence[0]):
                in_fence = None
            continue
        fence = FENCE.match(line)
        if fence:
            in_fence = fence.group("marks")
            out.append(line)
            continue
        callout = re.match(r"^(\s*)<Callout\b(.*)>\s*$", line)
        details = re.match(r"^(\s*)<Details\b(.*)>\s*$", line)
        if callout or details:
            match = callout or details
            attributes = dict(ATTR.findall(match.group(2)))
            title = attributes.get("title" if callout else "summary", "")
            out.extend([f"{match.group(1)}<details>", f"{match.group(1)}<summary>{title}</summary>", ""])
            continue
        if stripped in ("</Callout>", "</Details>"):
            out.extend(["", line.replace(stripped, "</details>")])
            continue
        if stripped in ("<Figure>", "</Figure>"):
            if out and out[-1].strip():
                out.append("")
            continue
        caption = re.match(r"^(\s*)<Caption>(.*)</Caption>\s*$", line)
        if caption:
            out.extend(["", f"{caption.group(1)}**Caption:** {caption.group(2).strip()}"])
            continue
        out.append(line)
    return "\n".join(out)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("plan", type=Path)
    parser.add_argument("--json", action="store_true", help="print findings as JSON")
    parser.add_argument("--plain-out", type=Path, help="write the plain-Markdown rendering of a Chopin plan here")
    args = parser.parse_args(argv)
    text = args.plan.read_text(encoding="utf-8")
    findings = check(text)
    if args.plain_out:
        plain = to_plain_markdown(text)
        args.plain_out.write_text(plain, encoding="utf-8")
        for finding in check(plain):
            findings.append(Finding(finding.line, "plain-" + finding.rule, finding.message + " (in the plain-Markdown "
                                    "rendering)"))
    if args.json:
        print(json.dumps([f.__dict__ for f in findings], indent=2))
    else:
        for finding in findings:
            print(finding.render(str(args.plan)))
        print(f"{len(findings)} finding(s)" if findings else "OK: the plan follows the template")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
