# [Project Name] Technical Design Document / RFC

| Document Metadata | Details |
| --- | --- |
| Author(s) | _Output of `git config user.name`_ |
| Status | Draft (WIP) / In Review (RFC) / Approved / Implemented / Deprecated / Rejected |
| Team / Owner | |
| Created / Last Updated | |
| Breaking Changes Allowed | true / false |

## 1. Executive Summary

_Under 200 words for a reader with 2 minutes: state the context (problem), proposal (naming the 1–2 core doors), and impact._

> **Example:** This RFC replaces nightly batch billing with an event-driven flow centered on two money doors: `authorize_charge` (reversible hold) and `settle_payment` (irreversible capture, the sole chokepoint for outbound money). Billing latency drops from 24 hours to under 5 minutes while making double-charges structurally impossible.

## 2. Context and Motivation

_Cite the PRD and relevant `research/` documents._

### 2.1 Current State

_Describe existing architecture and leaking doors (tool-named functions, dishonest compression, scattered danger). Pair with the smallest clear visual (shallow file tree, call tree, component tree, or Mermaid)._

- **Architecture:** ...
- **Limitations:** ...
- **Leaking doors today:** e.g., `chargeCard(token, cents)` is callable from checkout, retry jobs, and admin tools; `processPayment(...) -> bool` collapses declines, network errors, and duplicates into `false`.

### 2.2 The Problem

- **User impact:** ...
- **Business impact:** ...
- **Technical debt:** ...

## 3. Goals, Non-Goals, and Backwards Compatibility

### 3.1 Functional Goals

- [ ] ...

### 3.2 Non-Goals (Out of Scope)

_State what the doors intentionally refuse to prevent scope creep._

- [ ] ...

### 3.3 Backwards Compatibility

_Reflect the agreed posture: either list compatibility-sensitive APIs, downstream callers, and migration constraints that must be preserved, or note that breaking changes are allowed and legacy shims are documented as current state only._

## 4. Proposed Solution (High-Level Design)

### 4.1 System Architecture Diagram

_Mark the airlock where untrusted input becomes a trusted request._

```mermaid
flowchart TB
    User((User)) -->|untrusted request| Gateway["Gateway<br/>auth · validate · authorize<br/>airlock"]
    Gateway -->|trusted request| API["Core service<br/>trusts its invariants"]
    API --> DB[(Primary DB)]
    API -.-> Worker[Worker]
    Worker -.-> Ext["External provider<br/>irreversible effect"]
```

### 4.2 Architectural Pattern

_Name the pattern and why it fits._

### 4.3 Key Components and File Ownership

| Component | Responsibility | Technology | Justification |
| --- | --- | --- | --- |
| ... | ... | ... | ... |

| Path | Action | Owns |
| --- | --- | --- |
| `src/feature/door.ts` | change | Public door and boundary contract |
| `test/feature/door.test.ts` | add | Vertical behavior slice through the door |

### 4.4 The Door Set at a Glance (Stranger-Across-Time View)

_List entrypoint names alone, marking irreversible doors with ⚠. A stranger reading only this list should understand the system's purpose._

> **Example:** `register_account`, `authenticate`, `authorize_charge`, `settle_payment` ⚠, `grant_access` ⚠, `revoke_access`, `publish_draft`.

## 5. Detailed Design

### 5.1 The Doors (Entrypoint Contracts)

_For each non-trivial entrypoint: typed signature, one-sentence guarantee (no "and"), named failures, type-level refusals, cited `research/` evidence, and rubric audit._

```text
authorize_charge(
  account: AccountId,
  amount: Money,
  idempotency_key: IdempotencyKey,
): Result<AuthorizedCharge, ChargeError>
// Guarantee: places a reversible hold and returns proof an authorization exists.
// ChargeError = InsufficientFunds | CardDeclined | NetworkError | DuplicateKey

settle_payment(
  authorized: AuthorizedCharge, // constructible only by authorize_charge
  idempotency_key: IdempotencyKey,
): Result<Settlement, SettlementError>
// Guarantee: captures held funds. IRREVERSIBLE. Single chokepoint for outbound money.
```

| Door | (1) Joint | (2) One sentence | (3) Honest name | (5) Every exit | (6) Real refusals | (7) Trust edge | (8) Chokepoint |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `authorize_charge` | Yes | Places a reversible hold | Yes | Retry → `DuplicateKey`; timeout → `NetworkError` | Currency mismatch unrepresentable | n/a | Reversible |
| `settle_payment` ⚠ | Yes | Captures held funds | Yes | Replay converges via key | Requires `AuthorizedCharge` | n/a | Sole money door |

### 5.2 Wire Interfaces (Same Doors on the Wire)

_Match transport verbs, status codes, and names to §5.1. Never return `200 OK` wrapping an error._

```text
POST   /v1/sessions                     201 Created    # authenticate; 401 on bad credentials
DELETE /v1/sessions/current             204 No Content # log out
POST   /v1/payment_intents              201 Idempotency-Key: <key> # authorize_charge
POST   /v1/payment_intents/{id}/capture 200 Idempotency-Key: <key> # settle_payment (409/422 on conflict/unprepared)
POST   /v1/drafts/{id}/publish          200 If-Match: <etag>       # publish_draft (412 on concurrent edit)
```

### 5.3 Data Model / Schema

_Prefer sum-type status enums over independent boolean flags._

| Column | Type | Constraints | Description |
| --- | --- | --- | --- |
| `id` | UUID | PK | |
| `user_id` | UUID | FK → Users | Partition key |
| `status` | ENUM | `'DRAFT','LOCKED','PROCESSING','PAID'` | Sum type |

### 5.4 Algorithms and State Management

_Tie each state transition to its door. Include failure, retry, cancellation, idempotency, and concurrency paths where reachable._

```text
on(settle_payment)
  if request is a replay
    return recorded settlement
  validate authorized charge
  if provider fails
    return named retryable error
  persist settlement
  return settlement
```

## 6. Alternatives Considered

_Compare materially different boundary shapes, seam placements, ownership, or topologies._

| Option | Pros | Cons | Decision |
| --- | --- | --- | --- |
| Option A: Single `POST /execute {action}` | One route | Hides intent; unfunneled danger | Rejected |
| Option B: One-step `chargeCard()` | Fewer calls | Retries risk double-charge | Rejected |
| Option C: `authorize` + `settle` | Reversible hold, single chokepoint, idempotent | Two steps | **Selected** |

## 7. Cross-Cutting Concerns

### 7.1 Security and Privacy

- **Singular trust transition:** ...
- **Capability-bearing authority:** ...
- **Single chokepoint for irreversible effects:** ...
- **Data protection & threat model:** ...

## 8. Implementation Phases and Test Plan

_Plan vertical red-green-refactor slices grouped by explicit phases (`Phase 1`, `Phase 2`), never concrete calendar estimates._

- **Unit tests:** named failure variants and structural refusals for each door.
- **Integration & E2E tests:** domain flows through real wire doors, replay idempotency, concurrent-edit refusals, trust-edge checks.
- **Property / fuzz tests:** adversarial inputs at the airlock and invariants under arbitrary interleavings.
- **Interactive verification:** exact commands or requests with pass/fail conditions observable from the boundary alone.

## 9. Open Questions / Unresolved Issues

_Include any door whose rubric check did not resolve cleanly._

- [ ] ...
