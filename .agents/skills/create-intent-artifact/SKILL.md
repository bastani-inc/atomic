---
name: create-intent-artifact
description: >-
  Use this skill whenever a user wants a codebase's guarantees stated formally: writing a new Verus, Lean, F* or TLA+
  spec, contract, proof or model of real code (a module, crate, service, API, CLI, or a protocol like leader election,
  locking, leases or retries in a source file), including model-checking it with TLC or proving it, or asking which
  invariants or correctness/security properties (authorization, input validation, resource bounds, secrets, isolation)
  an entrypoint keeps. Also use it to write or update a plan, intent or spec artifact, or document entrypoints for
  auditors. It produces the team's intent artifact (invariants, formal spec or model, Gherkin tests, diagrams,
  permalinks, glossary, validator) and works alongside the tlaplus, verus, lean and fstar-pulse skills, which still do
  the proving. Not for toolchain setup, fixing one failing proof whose promise is unchanged, plain unit or Gherkin
  tests, diagrams, PR reviews or threat models.
metadata:
  internal: true
---

# Create an intent artifact

An intent artifact is a plan a reviewer can trust without reading the code: every door into the code, every rule it promises at that door, the formal contract or model that states each rule, and concrete tests that pin each rule down. It is organised by **entrypoints** because that is where intent lives: a caller sees a route, a command or an exported function, not a helper three calls deep. It covers **functional correctness and security together**, because a parser that returns the right value but reads past its buffer, or an authorization check that is correct for honest callers only, is not correct.

The shape is fixed by `references/template.md`; follow it exactly. A checker, `scripts/check_intent_artifact.py`, verifies the parts a program can check. The judgment, which invariants matter, what the spec must say, and which tests prove it, is yours.

## Files in this skill

- `references/template.md`: the skeleton to copy. Every `<...>` gets replaced.
- `references/sections.md`: what each part holds, with filled-in examples and one complete worked plan (one entrypoint, a functional and a security invariant, a Verus contract, a TLA+ model and Gherkin tests). Read it before writing your first plan.
- `references/chopin.md`: the document rules: Chopin components, fold values, the plain-Markdown rendering, and what may appear where. Read it before filling the skeleton.
- `scripts/check_intent_artifact.py`: the checker (Python 3 standard library only). `scripts/test_check_intent_artifact.py` holds its unit tests.

## Workflow

### 0. Pin the code

Work at one commit. Record `git rev-parse HEAD` and the remote's web URL; every link in the plan is a permalink to that commit (`https://github.com/<owner>/<repo>/blob/<full sha>/<path>#L<a>-L<b>`). If you change code or specs during the work (adding invariant comments, writing a model), commit them and link the new commit. Uncommitted files cannot be linked, so a plan built on them is unreviewable. Commit through the repository's normal hooks; if a hook cannot run in your checkout, say so in your hand-off rather than skipping it silently. If the repository has no remote, use the URL it will have and say so in your hand-off.

### 1. Find the entrypoints as callers see them

List the doors a caller uses, then trace each inward to the function that implements it:

- HTTP or RPC routes (router tables, handler attributes, OpenAPI files), CLI commands and flags, message or event handlers, UI actions;
- the public surface of a library: `pub` items re-exported from `lib.rs`, `index.ts` exports, `__all__`, header files;
- whatever existing tests, docs, issues and specs call or describe.

Name each entrypoint the way its caller would write it (`` `POST /v1/links` ``, `` `hoosh auth login` ``, `` `decode_base64(encoded)` ``), use `{braces}` for parameters, and link the implementing function's lines. Keep the scope to what the user asked about; one or two well-chosen entrypoints beat a shallow tour of twenty. Order them the way a caller meets them.

### 2. Pick the invariants

For each entrypoint, write the rules it must keep **in every case** as one plain sentence each, at most 200 characters, about what a caller can observe. Aim for both kinds:

- **Functional correctness:** the result is right (round trips, exact values, ordering, idempotence, totality: every input gets an answer, and failures are reported, not hidden).
- **Security:** pick the classes the entrypoint is exposed to.
  - *Authorization:* only the right principal acts; deny by default; no confused deputy.
  - *Input validation:* malformed, oversized, non-canonical, traversal (`..`, NUL, absolute paths) or injection input is refused before it is used.
  - *Resource bounds:* time, memory, output size, recursion and retries stay bounded by the input or a fixed limit.
  - *Secrets:* credentials and tokens never reach logs, errors, output or other tenants; comparisons do not leak them.
  - *Isolation:* one user's, project's, tenant's or sandbox's data and effects stay inside it, including through paths, caches and shared state.

Start from what exists: contracts and comments already in the code, tests (each test's assertion is often an invariant in disguise), issues, docs and the user's own words. Prefer the rule a reviewer would argue about over the one nobody doubts. A rule that names a helper or a data structure is usually an implementation detail; restate it as what the caller sees. If no security class applies to an entrypoint, say why in the Glossary's Flagged ambiguities rather than inventing one.

### 3. Locate or write the formal spec or model

Each invariant should be stated formally wherever the tools allow, and the statement's comment is the invariant's sentence, word for word. Choose by what the code is:

| The code | State the invariant as | Use the skill |
| --- | --- | --- |
| Rust that can be verified in place | a Verus contract (`requires`/`ensures`) on the entry function, plus spec functions and lemmas | `verus` |
| Lean code, or a pure algorithm worth a mechanised proof | Lean theorems about the function | `lean` |
| F*, Pulse, or C annotated with PAL | an F*/Pulse/PAL contract | `fstar-pulse` |
| Concurrency, protocols, retries, leases, queues, multi-step state | a TLA+ model with invariants and temporal properties, checked by TLC | `tlaplus` |
| Code that cannot be verified in place: TypeScript, Python, Go, FFI, I/O, third-party calls | a frozen, faithful model in Verus, Lean or TLA+, kept apart from the code | `neuro-formal-verification` |

Load the matching skill before writing or changing a spec, and the `pl-research` skill when you need an established proof strategy. Where a named skill is not installed, follow the tool's own documentation and the same discipline: no `assume`/`admit`/`sorry` to get a proof through, and a model kept faithful to the code. Put the invariant's sentence as a comment directly above the clause or definition that states it, in the source file itself, so the plan can quote it. An entrypoint can have both a spec (the contract on the code) and a model (for example a TLA+ race model of the same rule).

Be honest about evidence. A plan describes checks; it must not claim a proof that did not run. Run the verifier, model checker or tests where the environment allows, and if it does not (no toolchain, or a policy of hosted CI only), write the spec, say in your hand-off exactly what still has to run, and keep anything the proofs assume in the Glossary's Trusted Computing Base.

### 4. Map each test to a Gherkin scenario

Every invariant gets at least one test; each test gets one scenario fold. Use existing tests where they pin the invariant, and add a test where none does (a proof-mode test with concrete values, a model-checker trace, a unit or integration test, or a computer-use run of the real app). For each:

- name the example in plain words, and use the test's real values: the exact token, size, timestamp, path or user;
- tag it `@test @<evidence> @<the test's function name>`, or `@<tool> @<evidence>` for a computer-use test (`@agent-browser`, `@agent-desktop`, `@bombadil`, `@herdr`, `@tmux`), where evidence is `@formal-spec`, `@formal-model` or `@running-app` (the table in `references/sections.md` says which);
- give a computer-use scenario its storyboard: screenshots once it has run, or a Mermaid flow of its steps until then.

Include at least one adversarial example per security invariant: the input or caller the rule exists to stop.

### 5. Choose a diagram for each invariant

Pick the picture that makes the rule obvious at a glance, not a generic architecture box diagram:

| The rule is about | Draw |
| --- | --- |
| a decision (allow or deny, accept or refuse) | a flowchart with the refusal paths marked |
| a lifecycle (live, revoked, expired) | a state diagram where the forbidden transition is visibly absent |
| a race or a protocol | a sequence diagram of the dangerous interleaving |
| a bound or a range | a number line or a flowchart with the limit on the edge |
| a mapping or round trip | a flow from input to output and back |
| a matrix of cases | a flowchart with one branch per case |

Mermaid is the default because it renders in Chopin and on GitHub. The caption says what the diagram shows, the one thing to notice, and what each colour means in plain words.

### 6. Fill the skeleton

Copy `references/template.md` to the plan's file and replace every `<...>`. The parts that trip people up:

- **Permalinks at the commit** for the heading's function, every formal block, and every Trusted Computing Base entry; each label `<file>:<a>-<b>` matches its link's `#L<a>-L<b>`.
- **Invariant comments word for word.** The entrypoint's Formal spec fold shows the whole contract with every invariant's comment; each invariant's fold shows the same contract (same permalink) with only its own comment, the other clauses without comments. Same for the model.
- **Folds.** Entrypoint and invariant folds are `fold="0"`; the Glossary is `fold="1"`. Everything else in `references/chopin.md` applies.
- **Summary.** Write it last: one line per entrypoint, exactly its `##` heading after the number (links written as code spans), then `: ` and its **Description:** word for word.
- **Glossary.** Define every domain word the plan uses; include in `## Checking` the **Invariant** and **Test** entries word for word, and **Formal spec** or **Formal model** only if the plan has one; then Relationships, Flagged ambiguities and the Trusted Computing Base (every assumed library, clock, wrapper or model-to-code correspondence, with a permalink to its contract).
- **Decision cards** go after the invariant's fold they are about.

Save the plan where the repository keeps specs or plans (for example `specs/`); if it has no convention, use `specs/<area>-intent.md`.

Respect file custody. When the task limits which files it may change (an issue or lane that owns specific paths, a review-only request), write or update the plan only at a path the task owns. If none fits, put the plan in the PR body or your hand-off and propose where it should live; never create a file the task does not own. The same holds for invariant comments you would add to source: add them only to files the task owns, and otherwise list them in the hand-off as proposed changes.

### 7. Check it

```bash
python3 <this skill>/scripts/check_intent_artifact.py <plan>.md --plain-out /tmp/<plan>.plain.md
```

Fix every finding and run it again until it prints `OK`. Each finding names the line and the rule it broke, so fix the plan (or the source comment it quotes) rather than reading the checker's code. The checker covers the structure (Summary against headings, folds and their values, figures and Tests in every invariant fold, title lengths, code only where allowed, scenario tags, placeholders, permalinks, glossary entries, the plain rendering). It cannot judge whether the invariants are the right ones or whether a spec says what its comment claims; reread the plan once as a skeptical reviewer for that.

### 8. Hand off

Report the plan's path, the commit it pins, each entrypoint with its invariants, which checks actually ran and their results, which still need to run, and any decision the user should make (for example an invariant the code currently violates). If you found a real bug while specifying, say so first.

## Revising an existing plan

Update permalinks to the new commit, keep every entrypoint, invariant and scenario that still holds, and leave members' additions (diagrams, pictures, notes) where they are. When an invariant changes, change its title, its comment in the source, and its tests together, then rerun the checker.
