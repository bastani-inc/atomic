# What each part of the plan holds

Read this while filling `template.md`. Each part below says what it holds, why it is there, and shows it filled in. Every filled-in piece comes from one running example: the share-link service of a notes app (`acme/notes` at commit `3d2f8b5655f6aafcf9c69afc7b292812bf52b879`). The complete plan is at the end, under [Complete worked example](#complete-worked-example), and `scripts/check_intent_artifact.py` passes on it.

## Contents

- [Header](#header)
- [Summary](#summary)
- [Entrypoint heading and description](#entrypoint-heading-and-description)
- [Formal Spec fold](#formal-spec-fold)
- [Formal Model fold](#formal-model-fold)
- [Invariant fold](#invariant-fold)
- [Tests](#tests)
- [Decision card](#decision-card)
- [Invariants with less evidence](#invariants-with-less-evidence)
- [Glossary](#glossary)
- [Member-added content](#member-added-content)
- [Complete worked example](#complete-worked-example)

## Header

The plan's title names the behaviour, not the files. The table credits the people who own the plan and tags it so it can be found.

```markdown
# Share links open only what they were made for

| Author(s) | Tags |
| --- | --- |
| Ada Okafor | `security` `sharing` |
```

## Summary

Two bullets. **What it does** is one line in the callers' words. **Entrypoints** has one line per `##` heading: the heading's text after its number (entrypoint, `→`, function), with the function's link written as a plain code span, then a colon and the heading's **Description:** word for word. The checker compares them character for character, so copy them rather than retyping.

```markdown
- **What it does:** Lets someone open a note through a link its owner shared, until the owner revokes it or it expires.
- **Entrypoints:**
  - `GET /s/{token}` → `resolve_link`: Opens the note a share link points to, or refuses the request when the link is no longer live.
```

## Entrypoint heading and description

An entrypoint is a door a caller uses: an HTTP route, a CLI command, a public library function, an RPC, a message handler, a UI action. Name it the way the caller sees it, then link the function that implements it at the exact commit (a permalink with the full SHA and the function's line range). Route parameters use braces (`{token}`), never angle brackets, which read as unfilled placeholders.

The description is one sentence of what the caller gets, in their words.

```markdown
## 1. `GET /s/{token}` → [`resolve_link`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L41-L58)

**Description:** Opens the note a share link points to, or refuses the request when the link is no longer live.
```

## Formal Spec fold

Present when the code carries a contract that a verifier proves (Verus `requires`/`ensures`, F*/Pulse or PAL contracts, Lean theorems about the real function, Dafny, Prusti, Creusot, SPARK, ...). It shows the entrypoint's **whole** contract, with each invariant's comment on the clause that states it. Each comment is the invariant's fold title, word for word, so a reader can go from the title to the exact clause and back. If the source does not carry those comments yet, add them to the source as part of the work, commit, and link the new commit.

```markdown
### Formal Spec

<Callout type="note" title="Formal spec" fold="0">
[`crates/share/src/link.rs:41-58`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L41-L58)
```rust
pub fn resolve_link(store: &LinkStore, token: &[u8], now: u64) -> (r: Result<DocId, LinkError>)
    requires
        store.wf(),
    ensures
        token@.len() > MAX_TOKEN ==> r == Err::<DocId, LinkError>(LinkError::Malformed),
        // A live link opens exactly the note it was created for.
        live(store@, token@, now) ==> r == Ok::<DocId, LinkError>(store@[token@].doc),
        // A revoked or expired link opens no note.
        !live(store@, token@, now) ==> r.is_err(),
```
</Callout>
```

## Formal Model fold

Present when a model of the behaviour is checked in place of the code: TLA+ checked by TLC or Apalache, a Lean or Verus model of code that cannot be verified in place (the neuro-formal-verification route), an F* model. It shows the model's statement of each invariant the model covers, each with its comment word for word.

```markdown
### Formal Model

<Callout type="note" title="Formal model" fold="0">
[`models/tla/ShareLinks.tla:30-44`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/models/tla/ShareLinks.tla#L30-L44)
```tla
Live(t) == /\ t \in DOMAIN links
           /\ ~links[t].revoked
           /\ now < links[t].expires

\* A live link opens exactly the note it was created for.
LiveOpensOwnNote == \A r \in served : r.live => r.doc = links[r.token].doc

\* A revoked or expired link opens no note.
DeadOpensNothing == \A r \in served : ~r.live => r.doc = NoDoc
```
</Callout>
```

## Invariant fold

One fold per invariant, under `### Invariants`. The fold's title is the invariant as one plain sentence of at most 200 characters, and it is the same sentence the contract and model carry as comments. Pick invariants a reviewer would care about: what the caller is promised (functional correctness) and what an attacker must not get (security: authorization, input validation, resource bounds, secrets, isolation). The fold holds, in order:

1. **A figure.** A diagram that shows this rule best: a flowchart for a decision, a state diagram for a lifecycle, a sequence diagram for a race, a table-like grid for a matrix of cases, a number line for a bound. Its caption says what it shows, the one thing to notice, and what each colour means in plain words.
2. **Formal spec** (when the entrypoint has one): the entrypoint's contract again, this time with only this invariant's comment, above the clause that states it; the other clauses stay, without their comments. Then, only if the contract or a test here relies on it, a helper's contract with this invariant's comment alone. Then each spec function or lemma the invariant uses, showing the clauses it is about and `...` for the rest.
3. **Formal model** (when a model states it): the model's statement of this invariant, its comment, and the definitions it needs.
4. **Tests**: one scenario fold per test.

```markdown
<Callout type="note" title="A revoked or expired link opens no note." fold="0">

<Figure>
```mermaid
stateDiagram-v2
    [*] --> Live: owner shares note 812
    Live --> Revoked: owner revokes
    Live --> Expired: clock reaches expires
    Live --> Live: GET opens note 812
    Revoked --> Revoked: GET refused (404)
    Expired --> Expired: GET refused (404)
    classDef dead fill:#f8d7da,stroke:#842029
    class Revoked,Expired dead
```
<Caption>The life of one share link. Notice that both ways out of Live are one-way: nothing returns a link to Live, so every later request is refused. Red states open no note.</Caption>
</Figure>

**Formal spec**

[`crates/share/src/link.rs:41-58`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L41-L58)
```rust
pub fn resolve_link(store: &LinkStore, token: &[u8], now: u64) -> (r: Result<DocId, LinkError>)
    requires
        store.wf(),
    ensures
        // A revoked or expired link opens no note.
        !live(store@, token@, now) ==> r.is_err(),
        token@.len() > MAX_TOKEN ==> r == Err::<DocId, LinkError>(LinkError::Malformed),
        live(store@, token@, now) ==> r == Ok::<DocId, LinkError>(store@[token@].doc),
```

[`crates/share/src/store.rs:58-66`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/store.rs#L58-L66)
```rust
pub fn revoke(&mut self, token: &[u8])
    requires
        old(self).wf(),
    ensures
        self.wf(),
        // A revoked or expired link opens no note.
        forall|t: u64| !live(self@, token@, t),
```

[`crates/share/src/link.rs:20-27`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L20-L27)
```rust
pub open spec fn live(links: Map<Seq<u8>, Link>, token: Seq<u8>, now: u64) -> bool {
    &&& links.contains_key(token)
    &&& !links[token].revoked
    &&& now < links[token].expires
}
```

**Formal model**

[`models/tla/ShareLinks.tla:30-44`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/models/tla/ShareLinks.tla#L30-L44)
```tla
Live(t) == /\ t \in DOMAIN links
           /\ ~links[t].revoked
           /\ now < links[t].expires

\* A revoked or expired link opens no note.
DeadOpensNothing == \A r \in served : ~r.live => r.doc = NoDoc
```

**Tests**

... scenario folds, see Tests ...

</Callout>
```

## Tests

One scenario per test, each in its own fold whose summary is `Scenario: <name>` and whose Gherkin starts with the same `Scenario:` line. Name the example in plain words and use the real values the test uses (tokens, ids, timestamps, sizes), never `<placeholders>` or a Scenario Outline; the point is that a reader can run the example in their head.

Tag every scenario on the line above `Scenario:`.

- A test in code: `@test @<evidence> @<the test's function name>`, exactly three tags.
- A computer-use test (a browser, desktop or terminal run of the real app): `@<the test's tool> @<evidence>`, for example `@agent-browser`, `@agent-desktop`, `@bombadil`, `@herdr`, `@tmux`. It carries a storyboard figure inside its fold: its screenshots once it has run, or a Mermaid flow of its steps until it runs.

`<evidence>` names what checks the test, using the Glossary's Checking words:

| Tag | The test is checked by |
| --- | --- |
| `@formal-spec` | the verifier, against the code's contract (for example a Verus proof test or Lean `example` with concrete values) |
| `@formal-model` | the model checker or prover, against the model (for example a TLC trace or a `#guard` on a Lean model) |
| `@running-app` | executing the real code: a unit or integration test, or a computer-use run |

```markdown
<Details summary="Scenario: A revoked link is refused a minute later">
```gherkin
@test @formal-spec @revoked_link_is_refused
Scenario: A revoked link is refused a minute later
  Given link "k3J9xQ" was created for note 812 with expires 1700086400
  And the owner revoked "k3J9xQ" at 1700000100
  When GET /s/k3J9xQ arrives at 1700000160
  Then resolve_link returns Err(LinkError::NotFound)
  And the response is 404 with no note body
```
</Details>

<Details summary="Scenario: Bob opens the link Ada shared">
```gherkin
@agent-browser @running-app
Scenario: Bob opens the link Ada shared
  Given Ada shared note 812 "Q3 plan" as https://notes.acme.test/s/k3J9xQ
  When Bob opens https://notes.acme.test/s/k3J9xQ in a signed-out browser
  Then the page shows the heading "Q3 plan" with a "Read only" badge
```
<Figure>
```mermaid
flowchart LR
    A[Signed-out browser] --> B[Open /s/k3J9xQ]
    B --> C[Page loads note 812]
    C --> D[Heading reads Q3 plan]
    D --> E[Read only badge visible]
```
<Caption>The steps the browser run takes, from a signed-out window to the read-only note; screenshots replace this flow once it has run.</Caption>
</Figure>
</Details>
```

## Decision card

A Decision card records a choice someone made about this invariant that a reviewer would otherwise question: what was chosen, why, and what was turned down. It goes right after the invariant's fold, outside it. Write it as a blockquote that starts with `**Decision:**`, which reads the same in Chopin and in plain Markdown.

```markdown
> **Decision:** Expiry is checked against the server clock when the request is served, not when it was received.
> **Why:** A request that waits in the queue past `expires` must not open the note.
> **Instead of:** Stamping the arrival time at the load balancer, which would let a slow request through after expiry.
```

## Invariants with less evidence

Keep every invariant the plan needs, even where the tools stop short:

- **Checked only by running tests, while the entrypoint has a contract.** The fold still shows the contract, with this invariant's comment on the clause the proofs assume for it (often a `requires`, or a trusted helper's contract), followed by its **Tests**. That way the reader sees which assumption the tests stand in for.
- **No contract or model anywhere for this entrypoint** (for example a TypeScript or Python function nobody has modelled yet). The fold holds the diagram and **Tests** only. Prefer writing a model first (see the neuro-formal-verification skill); use this shape when that is out of scope, and say so in the Glossary's Flagged ambiguities or a Decision card.

```markdown
<Callout type="note" title="A token longer than 64 bytes is refused before any lookup." fold="0">

<Figure>
```mermaid
flowchart LR
    T[token bytes] --> L{length <= 64?}
    L -- no --> R[400 Malformed]
    L -- yes --> S[lookup in store]
    style R fill:#f8d7da,stroke:#842029
```
<Caption>The length gate runs first. Notice the red refusal never touches the store, so an oversized token costs no lookup.</Caption>
</Figure>

**Tests**

<Details summary="Scenario: A 65-byte token is refused">
```gherkin
@test @running-app @oversized_token_is_malformed
Scenario: A 65-byte token is refused
  Given a token of 65 "a" characters
  When GET /s/ followed by that token arrives
  Then the response is 400 Malformed and the store is not read
```
</Details>

</Callout>
```

## Glossary

The Glossary fold is the only one with `fold="1"`: it keeps its opening line, `Shared vocabulary for humans and agents`, in view. It has:

- **Term clusters** (`## Sharing`, `## Storage`, ...): each term is what it IS in one or two sentences at the level of the domain, using other glossary terms in **bold**, and an `_Avoid_:` line with the other words people use for it. These are the words the plan's titles, descriptions and scenarios use; if a scenario says "revoked", the Glossary defines **Revoked**.
- **`## Checking`**: copy the template's **Invariant** and **Test** entries word for word, plus **Formal spec** only if the plan has a formal spec, and **Formal model** only if it has a formal model. Leaving out an unused one tells the reader that kind of check is absent.
- **`## Relationships`**: how the terms relate, with cardinality (`A **share link** opens one **note**; a **note** has many **share links**`).
- **`## Flagged ambiguities`**: each word that meant two things in the code, the tickets or the conversation, and which term now means what.
- **`## Trusted Computing Base`**: every piece the proofs or model assume rather than check (a library, the OS clock, a hash, a `#[verifier::external_body]` wrapper, the model-to-code correspondence), each `_(assumed)_`, with what is assumed in plain words and a permalink to its contract.

```markdown
## Trusted Computing Base

**Server clock** _(assumed)_:
`now` never runs backwards between two requests on one server; the expiry proof assumes it. → [`crates/share/src/clock.rs:9-14`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/clock.rs#L9-L14)
```

## Member-added content

A member can add a diagram, a picture or a note anywhere: between invariants, inside a fold, under the Summary. Leave it where they put it when you revise the plan, and do not count it as a missing or extra part. The checker accepts it. Use a blockquote or a Callout with a type other than `note` for a free-standing remark, so it is not mistaken for an invariant's fold.

## Complete worked example

The whole plan for one entrypoint with two invariants: one functional (a live link opens its note), one security (a dead link opens nothing). It has a Verus contract, a TLA+ model and Gherkin tests of all three evidence kinds, including a computer-use test with its storyboard. `python3 scripts/check_intent_artifact.py` passes on it, and so does its plain-Markdown rendering (`--plain-out`).

````markdown
# Share links open only what they were made for

| Author(s) | Tags |
| --- | --- |
| Ada Okafor | `security` `sharing` |

# Summary

- **What it does:** Lets someone open a note through a link its owner shared, until the owner revokes it or it expires.
- **Entrypoints:**
  - `GET /s/{token}` → `resolve_link`: Opens the note a share link points to, or refuses the request when the link is no longer live.

# Entrypoints

## 1. `GET /s/{token}` → [`resolve_link`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L41-L58)

**Description:** Opens the note a share link points to, or refuses the request when the link is no longer live.

### Formal Spec

<Callout type="note" title="Formal spec" fold="0">
[`crates/share/src/link.rs:41-58`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L41-L58)
```rust
pub fn resolve_link(store: &LinkStore, token: &[u8], now: u64) -> (r: Result<DocId, LinkError>)
    requires
        store.wf(),
    ensures
        token@.len() > MAX_TOKEN ==> r == Err::<DocId, LinkError>(LinkError::Malformed),
        // A live link opens exactly the note it was created for.
        live(store@, token@, now) ==> r == Ok::<DocId, LinkError>(store@[token@].doc),
        // A revoked or expired link opens no note.
        !live(store@, token@, now) ==> r.is_err(),
```
</Callout>

### Formal Model

<Callout type="note" title="Formal model" fold="0">
[`models/tla/ShareLinks.tla:30-44`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/models/tla/ShareLinks.tla#L30-L44)
```tla
Live(t) == /\ t \in DOMAIN links
           /\ ~links[t].revoked
           /\ now < links[t].expires

\* A live link opens exactly the note it was created for.
LiveOpensOwnNote == \A r \in served : r.live => r.doc = links[r.token].doc

\* A revoked or expired link opens no note.
DeadOpensNothing == \A r \in served : ~r.live => r.doc = NoDoc
```
</Callout>

### Invariants

<Callout type="note" title="A live link opens exactly the note it was created for." fold="0">

<Figure>
```mermaid
flowchart LR
    R["GET /s/k3J9xQ at 1700000000"] --> L{"live? exists, not revoked, before 1700086400"}
    L -- yes --> D["note 812, the note k3J9xQ was made for"]
    L -- no --> X["refused"]
    style D fill:#d1e7dd,stroke:#0f5132
```
<Caption>How a request finds its note. Notice that a live link leads to one note only, the one stored with its token; green marks the note the link was made for.</Caption>
</Figure>

**Formal spec**

[`crates/share/src/link.rs:41-58`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L41-L58)
```rust
pub fn resolve_link(store: &LinkStore, token: &[u8], now: u64) -> (r: Result<DocId, LinkError>)
    requires
        store.wf(),
    ensures
        // A live link opens exactly the note it was created for.
        live(store@, token@, now) ==> r == Ok::<DocId, LinkError>(store@[token@].doc),
        token@.len() > MAX_TOKEN ==> r == Err::<DocId, LinkError>(LinkError::Malformed),
        !live(store@, token@, now) ==> r.is_err(),
```

[`crates/share/src/link.rs:20-27`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L20-L27)
```rust
pub open spec fn live(links: Map<Seq<u8>, Link>, token: Seq<u8>, now: u64) -> bool {
    &&& links.contains_key(token)
    &&& !links[token].revoked
    &&& now < links[token].expires
}
```

**Formal model**

[`models/tla/ShareLinks.tla:30-38`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/models/tla/ShareLinks.tla#L30-L38)
```tla
Live(t) == /\ t \in DOMAIN links
           /\ ~links[t].revoked
           /\ now < links[t].expires

\* A live link opens exactly the note it was created for.
LiveOpensOwnNote == \A r \in served : r.live => r.doc = links[r.token].doc
```

**Tests**

<Details summary="Scenario: A fresh link opens note 812">
```gherkin
@test @formal-spec @live_link_opens_its_note
Scenario: A fresh link opens note 812
  Given link "k3J9xQ" was created for note 812 with expires 1700086400
  When GET /s/k3J9xQ arrives at 1700000000
  Then resolve_link returns Ok(812)
```
</Details>

<Details summary="Scenario: Bob opens the link Ada shared">
```gherkin
@agent-browser @running-app
Scenario: Bob opens the link Ada shared
  Given Ada shared note 812 "Q3 plan" as https://notes.acme.test/s/k3J9xQ
  When Bob opens https://notes.acme.test/s/k3J9xQ in a signed-out browser
  Then the page shows the heading "Q3 plan" with a "Read only" badge
```
<Figure>
```mermaid
flowchart LR
    A[Signed-out browser] --> B[Open /s/k3J9xQ]
    B --> C[Page loads note 812]
    C --> D[Heading reads Q3 plan]
    D --> E[Read only badge visible]
```
<Caption>The steps the browser run takes, from a signed-out window to the read-only note; screenshots replace this flow once it has run.</Caption>
</Figure>
</Details>

</Callout>

<Callout type="note" title="A revoked or expired link opens no note." fold="0">

<Figure>
```mermaid
stateDiagram-v2
    [*] --> Live: owner shares note 812
    Live --> Revoked: owner revokes
    Live --> Expired: clock reaches expires
    Live --> Live: GET opens note 812
    Revoked --> Revoked: GET refused (404)
    Expired --> Expired: GET refused (404)
    classDef dead fill:#f8d7da,stroke:#842029
    class Revoked,Expired dead
```
<Caption>The life of one share link. Notice that both ways out of Live are one-way: nothing returns a link to Live, so every later request is refused. Red states open no note.</Caption>
</Figure>

**Formal spec**

[`crates/share/src/link.rs:41-58`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L41-L58)
```rust
pub fn resolve_link(store: &LinkStore, token: &[u8], now: u64) -> (r: Result<DocId, LinkError>)
    requires
        store.wf(),
    ensures
        // A revoked or expired link opens no note.
        !live(store@, token@, now) ==> r.is_err(),
        token@.len() > MAX_TOKEN ==> r == Err::<DocId, LinkError>(LinkError::Malformed),
        live(store@, token@, now) ==> r == Ok::<DocId, LinkError>(store@[token@].doc),
```

[`crates/share/src/store.rs:58-66`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/store.rs#L58-L66)
```rust
pub fn revoke(&mut self, token: &[u8])
    requires
        old(self).wf(),
    ensures
        self.wf(),
        // A revoked or expired link opens no note.
        forall|t: u64| !live(self@, token@, t),
```

[`crates/share/src/link.rs:20-27`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/link.rs#L20-L27)
```rust
pub open spec fn live(links: Map<Seq<u8>, Link>, token: Seq<u8>, now: u64) -> bool {
    &&& links.contains_key(token)
    &&& !links[token].revoked
    &&& now < links[token].expires
}
```

**Formal model**

[`models/tla/ShareLinks.tla:30-44`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/models/tla/ShareLinks.tla#L30-L44)
```tla
Live(t) == /\ t \in DOMAIN links
           /\ ~links[t].revoked
           /\ now < links[t].expires

\* A revoked or expired link opens no note.
DeadOpensNothing == \A r \in served : ~r.live => r.doc = NoDoc
```

**Tests**

<Details summary="Scenario: A revoked link is refused a minute later">
```gherkin
@test @formal-spec @revoked_link_is_refused
Scenario: A revoked link is refused a minute later
  Given link "k3J9xQ" was created for note 812 with expires 1700086400
  And the owner revoked "k3J9xQ" at 1700000100
  When GET /s/k3J9xQ arrives at 1700000160
  Then resolve_link returns Err(LinkError::NotFound)
```
</Details>

<Details summary="Scenario: A revoke that races an open never serves the note afterwards">
```gherkin
@test @formal-model @RevokeRacesOpen
Scenario: A revoke that races an open never serves the note afterwards
  Given link "k3J9xQ" for note 812 is live at time 0
  And requests R1 and R2 for "k3J9xQ" are in flight
  When R1 is served, then the owner revokes "k3J9xQ", then R2 is served
  Then R1 opened note 812 and R2 was refused
```
</Details>

<Details summary="Scenario: A link one second past its expiry returns 404">
```gherkin
@test @running-app @expired_link_returns_404
Scenario: A link one second past its expiry returns 404
  Given link "p7Lm2W" was created for note 97 with expires 1700000600
  When GET /s/p7Lm2W arrives at 1700000601
  Then the response is 404 with no note body
```
</Details>

</Callout>

> **Decision:** Expiry is checked against the server clock when the request is served, not when it was received.
> **Why:** A request that waits in the queue past `expires` must not open the note.
> **Instead of:** Stamping the arrival time at the load balancer, which would let a slow request through after expiry.

# Glossary

<Callout type="note" title="Glossary" fold="1">
Shared vocabulary for humans and agents

## Sharing

**Share link**:
A URL with a random **token** that opens one **note** for anyone who has it, while it is **live**.
_Avoid_: public link, invite

**Token**:
The random string in a **share link** that the store maps to the **note** it was made for.
_Avoid_: key, slug, id

**Live**:
A **share link** whose **token** exists in the store, has not been **revoked**, and whose expiry is still in the future.
_Avoid_: active, valid, enabled

**Revoked**:
A **share link** its owner turned off; it is never **live** again.
_Avoid_: deleted, disabled

## Checking

**Invariant**:
A rule about what the code does that must hold in every case, checked by its **tests** and, where the tools allow, by a **formal spec** or **formal model**.
_Avoid_: property, guarantee, promise

**Test**:
One concrete example of an **invariant**, with real values, checked against a **formal spec**, a **formal model**, or the running app.
_Avoid_: SPOT

**Formal spec**:
The contract written on the code itself and proved against it.

**Formal model**:
A description of the code's behaviour in a modelling language, checked in place of the code.

## Relationships

- A **share link** opens exactly one **note**; a **note** can have many **share links**.
- A **share link** has one **token**, and a **token** belongs to one **share link**.

## Flagged ambiguities

- "expired" meant both past the expiry time and revoked by the owner. Settled: a link past its expiry is expired, a link its owner turned off is **revoked**, and either one is not **live**.

## Trusted Computing Base

**Server clock** _(assumed)_:
`now` never runs backwards between two requests on one server; the expiry proof assumes it. → [`crates/share/src/clock.rs:9-14`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/clock.rs#L9-L14)

**Model-to-code correspondence** _(assumed)_:
Each TLA+ `Open` step is one call of `resolve_link` under the store's lock, so the race model covers the real interleavings. → [`crates/share/src/store.rs:30-41`](https://github.com/acme/notes/blob/3d2f8b5655f6aafcf9c69afc7b292812bf52b879/crates/share/src/store.rs#L30-L41)
</Callout>
````
