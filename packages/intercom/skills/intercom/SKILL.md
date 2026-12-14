---
name: intercom
description: "Coordinate live Atomic sessions and subagents through the Intercom extension: discover peers, send notifications, ask non-blocking questions, reply to pending asks, manage named groups, handle supervisor escalations, and run peer-to-peer swarms across one machine or multiple machines that share storage. Apply proactively whenever work spans multiple Atomic sessions, planner-worker splits, sibling subagent collaboration, constructive-quorum reviews, or cross-session handoffs."
---

# Intercom

Coordinate directly between live Atomic sessions running on one machine, or across machines that share storage with multi-node routing on. This skill covers session-to-session delegation, named groups, peer-to-peer subagent swarms, and handling `supervisor` requests on the orchestrator side.

## Actions at a glance

| Action | Behavior | When to use |
| --- | --- | --- |
| `list` | List visible sessions sharing any group (full UUIDs, live status, names) | Discover targets or find an idle peer |
| `groups` | List all available groups with counts and membership markers | Find a group before joining |
| `join` | Add or create a named group membership in place (additive) | Join a shared coordination group |
| `leave` | Leave one named group, or reset to home group when omitted | Stop sharing a group |
| `send` | Fire-and-forget message; accepts exact target, name glob, or `subagents:*` | Notifications, task handoffs, broadcasts |
| `ask` | Non-blocking question to one exact target; inline reply if fast, else arrives later | When you need an answer without stalling |
| `reply` | Reply to the active or pending inbound ask (`to` or `replyTo` disambiguates) | Answering an incoming ask or escalation |
| `pending` | List unresolved inbound asks and your own pending asks | Inspect waiting threads or get exact IDs |
| `cancel` | Cancel an outbound ask (`askId`) or close an inbound ask (`replyTo`) | Stop waiting or close without replying |
| `status` | Show connection state, groups, and multi-node routing status | Troubleshooting connectivity |

## Addressing and delivery

- **Targets:** live sessions accept an exact full session UUID, a unique 8-hex UUID prefix, or an exact case-insensitive name (set with `/name <label>`). Ambiguous prefixes require the full UUID.
- **Broadcasts (`send` only):** name globs (`worker-*`, `*`) matching more than one session refuse delivery without `broadcast: true` and list the matches instead; `subagents:*` and `subagents:<runId>/*` broadcast without `broadcast: true`. Patterns never reach outside your groups. `ask` takes only one exact target.
- **Delivery urgency:** choose `delivery` per `send`/`ask`: `"steer"` (default — arrives after current tool calls, never cancels work), `"interrupt"` (urgent correction or stop order — cancels the recipient's current model/tool call), or `"followUp"` (low priority — waits until the recipient finishes).
- **Attachments:** include `attachments: [{ type: "file" | "snippet" | "context", name, language?, content }]` to share code or context cleanly.

## Core patterns

### 1. Discover, send, ask, and reply

```typescript
intercom({ action: "list" })
intercom({ action: "send", to: "worker", message: "Take src/api/client.ts retry logic. Ask if unclear." })
intercom({ action: "ask", to: "planner", message: "Exponential backoff or fixed intervals?" })
// Reply arrives inline within wait (default 10s), else later as "Reply to your ask <id> from planner".
// Keep working meanwhile; pass wait: { kind: "background" } to return immediately.
```

Reply naturally to inbound asks without reconstructing raw IDs:

```typescript
intercom({ action: "reply", message: "Use exponential backoff starting at 100ms." })
// When multiple asks are open, inspect pending first and pass `to` or exact `replyTo` (8-hex prefix or full ID):
intercom({ action: "pending" })
intercom({ action: "reply", to: "planner", replyTo: "9f2c1e07", message: "Use 100ms base delay." })
```

Explicit `to` or `replyTo` fails closed on unknown, stale, colliding, or mismatched threads rather than replying to the wrong ask.

### 2. Named groups and cross-group return paths

Sessions share `"default"` by default (or `project:<owner>/<repo>` with multi-node routing on); `"true"` and `"auto"` are reserved. `join` is additive and later subagents inherit the most recently joined group:

```typescript
intercom({ action: "join", group: "api-review" })
intercom({ action: "groups" })
intercom({ action: "leave", group: "api-review" }) // or omit group to return home
```

Ordinary `send` and `ask` require a shared group unless you answer a sender outside your groups whose message reached you. For that return path, reply directly to the sender's shown name or ID without joining a group — it allows up to 3 messages within 30 minutes of its latest message to you (reopening with a fresh count whenever it writes again; pattern sends and host-set reach policies never use it). Once exhausted, sends fail with `<sender> is outside your intercom groups and its return path has closed`.

### 3. Handle subagent escalations (orchestrator side)

By default, a fork can contact its launching parent immediately, even across groups. Only the runtime's typed subagent policy authorizes this route. Group membership alone does not grant access.

Call `intercom({ action: "supervisor", reason: "need_decision", message })` directly, not through codemode. Omit `to`. For structured questions, pass `interview` with `reason: "interview_request"`. Handle each reason as follows:

| Type | Meaning | Response |
| --- | --- | --- |
| `need_decision` | Blocking question (10-minute timeout) | Reply promptly via `intercom({ action: "reply", message })`. |
| `interview_request` | Blocking structured questionnaire (10-minute timeout) | Reply with JSON `{ "responses": [{ "id": "...", "value": "..." }] }` (omit `info` entries). |
| `progress_update` | Non-blocking milestone or discovery | Read; reply only if redirecting. |

### 4. Peer-to-peer subagent swarms

Default to peer-to-peer coordination inside delegated batches: siblings launched in the same parallel set or named `group` share an Intercom group. The supervisor is not a message relay — siblings call `intercom({ action: "list" })` and message each other directly to broadcast confirmed findings (`to: "*", broadcast: true`), hand off file paths/reproductions, claim shared files or expensive test suites, and challenge disagreements with evidence. Decide on evidence rather than deference, reserve the `supervisor` action for the launching parent, and organize large runs into named team groups.

### 5. Constructive quorum (multi-reviewer convergence)

1. Each reviewer inspects independently and records a preliminary verdict first.
2. Run exactly one bounded evidence-exchange round in the shared group to share concrete evidence, challenge blockers, and correct objective misreadings (never a second round).
3. Revise a verdict only on evidence, never deference; each reviewer returns its own final verdict noting any evidence-driven change for the orchestrator to tally.

## Constraints and reliability

- **Terminal noninteractive children:** completed, failed, interrupted, or cancelled subagents cannot answer `ask`, even if listed as `idle`. Use `subagent({ action: "resume", id, message })` or a fresh child. Live interactive idle sessions remain askable.
- **Ask concurrency:** `ask` never blocks or expires; up to `maxPendingAsks` (default 6) wait inline at once, and excess asks still deliver their replies as messages. A session cannot target itself, and only one blocking `supervisor` wait runs per child (`"Already waiting for a supervisor reply"`).
- **Confirmations:** `confirmSend: true` prompts interactive sessions on new sends; replies (`replyTo`) skip confirmation.
- **Disconnect recovery:** a single `send`, `ask`, or `reply` retries recoverable disconnects internally up to 3 times (1s, 2s, 5s) with the same message ID and within the 11-minute deadline (broker retains acceptance for 12 minutes; 1,000 client slots / 10,000 live delivery records / 64 MiB broker authority cap). Each new tool call is a new operation — if recovery ends with `outcome: "unknown"`, do not automatically resend; check with the recipient first.
- **Troubleshooting:** run `intercom({ action: "status" })` to verify broker connectivity, group memberships, and multi-node storage routing; run `intercom({ action: "pending" })` and `intercom({ action: "cancel", askId | replyTo })` to inspect or close stale asks.

## Bundled reference

- `references/peer-sessions.md` — spawning visible peer Atomic sessions side-by-side via `cmux` or `tmux`/`psmux`, plus worked planner-worker, research-handoff, and pair-debugging examples. Read when launching a new visible peer session or reviewing full message templates.
