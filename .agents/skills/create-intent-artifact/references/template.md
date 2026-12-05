# <Plan title>

| Author(s) | Tags |
| --- | --- |
| <author> | <tag> <tag> |

# Summary

- **What it does:** <one line: what the code does for its callers, in their words>
- **Entrypoints:**
  - <each entrypoint exactly as its `##` heading writes it after the number, `→` and function included, links as code spans>: <its description, word for word as its **Description:** says it>

# Entrypoints

## 1. `<entrypoint as its caller sees it>` → [`<function>`](<permalink to the function's lines at its commit>)

**Description:** <one sentence: what this entrypoint does for its caller, in their words>

### Formal Spec

<Callout type="note" title="Formal spec" fold="0">
[`<file>:<a>-<b>`](<permalink to the lines at their commit>)
```<language>
<signature>
  <clause>
  <clause>
  // <an invariant of this entrypoint, word for word>
  // <another invariant of this entrypoint, word for word>
```
</Callout>

### Formal Model

<Callout type="note" title="Formal model" fold="0">
[`<file>:<a>-<b>`](<permalink to the lines at their commit>)
```<language>
<the model's statement of each invariant, its comment that invariant word for word>
```
</Callout>

### Invariants

<Callout type="note" title="<the invariant as one plain sentence, at most 200 characters>" fold="0">

<Figure>
<a diagram that shows this invariant best: any kind, chosen for its rule>
<Caption><what it shows and the one thing to notice; each color it uses, in plain words></Caption>
</Figure>

**Formal spec**

[`<file>:<a>-<b>`](<permalink to the lines at their commit>)
```<language>
<signature>
  // <this invariant, word for word>
  <the clause that states it>
  <the other clauses, without their comments>
```

[`<file>:<a>-<b>`](<permalink to the lines at their commit>)
```<language>
<a helper's contract, only when the entrypoint's contract or a test here relies on it, this invariant's comment alone>
```

[`<file>:<a>-<b>`](<permalink to the lines at their commit>)
```<language>
<each spec function or lemma this invariant uses: the clauses it is about, "..." for the rest>
```

**Formal model**

[`<file>:<a>-<b>`](<permalink to the lines at their commit>)
```<language>
<the model's statement of this invariant, its comment this invariant word for word, and the definitions it needs>
```

**Tests**

<Details summary="Scenario: <a concrete example, named in plain words>">
```gherkin
@test @<evidence> @<the test's function name>
Scenario: <a concrete example, named in plain words>
  Given <real starting values>
  When <the action>
  Then <the result the invariant forces>
```
</Details>

<Details summary="Scenario: <a computer use test, named in plain words>">
```gherkin
@<the test's tool> @<evidence>
Scenario: <a computer use test, named in plain words>
  Given <real starting values>
  When <the action>
  Then <what the screen shows>
```
<Figure>
<its storyboard: its screenshots, or a Mermaid flow of its steps until it runs>
<Caption><what the steps show, in plain words></Caption>
</Figure>
</Details>

</Callout>

<Decision card about this invariant, if there is one, after its fold>

<the next invariant's fold; one with no contract or model anywhere holds its diagram and **Tests**>

## 2. `<next entrypoint>` → [`<function>`](<permalink to the function's lines at its commit>)

**Description:** <its one sentence>

<its subsections and folds, the same shape>

# Glossary

<Callout type="note" title="Glossary" fold="1">
Shared vocabulary for humans and agents

## <Term cluster>

**<Term>**:
<One or two sentences on what it IS, using other glossary terms in **bold**, at the level of the domain.>
_Avoid_: <other words for the same thing>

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

- <A **term** relates to many/one **term**>

## Flagged ambiguities

- "<word>" meant both <X> and <Y>. Settled: <which term means what>.

## Trusted Computing Base

**<Trusted piece>** _(assumed)_:
<What the proofs assume about it, in plain words.> → [`<file>:<a>-<b>`](<permalink to its contract at its commit>)
</Callout>
