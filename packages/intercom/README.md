# @bastani/intercom

`@bastani/intercom` is Atomic's bundled extension for direct messaging between live Atomic sessions on one machine, or across machines that share session storage. Use it to coordinate separate terminals, hand off context without copy-pasting, and let parent, child, and peer agents exchange messages directly. For delegating bounded tasks to isolated child agents, see [Subagents](https://docs.bastani.ai/subagents).

For full usage guides and operational details, see [Intercom](https://docs.bastani.ai/intercom), [Intercom operations](https://docs.bastani.ai/intercom/operations), and [Intercom reference](https://docs.bastani.ai/intercom/reference).

## Overview

When you run multiple Atomic sessions at the same time—for example, one researching and another implementing—Intercom connects them through three workflows:

- **User-driven orchestration:** Press `Alt+M` or run `/intercom` to pick a session and send context or instructions.
- **Agent collaboration:** Agents list live peers, send notifications, ask questions, and exchange file or code attachments.
- **Subagent escalation:** Delegated subagents launched with supervisor coordination receive a `contact_supervisor` tool scoped to their parent session. Regular sessions have only the `intercom` tool.

## Setup

Atomic bundles `@bastani/intercom` with `@bastani/atomic`, so no separate installation is required.

At startup, the extension registers the `intercom` tool, the `/intercom` command, the `Alt+M` shortcut, and the bundled `intercom` skill (`/skill:intercom`). An interactive session connects to the local broker in the background 3 seconds after startup so other sessions in its group can list and message it immediately. Print (`-p`), JSON, Remote Procedure Call (RPC), and SDK sessions connect on first use or when they launch a subagent with Intercom. Interactive sessions also wait for first use when `intercom` is excluded from the session's tools, or when startup join is disabled (`joinAtStartup: false` in config, or `ATOMIC_INTERCOM_JOIN_AT_STARTUP=0` or `false`; legacy alias `PI_INTERCOM_JOIN_AT_STARTUP`). Setting `ATOMIC_INTERCOM_JOIN_AT_STARTUP=1` or `true` forces startup join even when config sets `joinAtStartup` to `false`.

A subagent launched with Intercom connects as soon as its session starts so sessions in its group can list and message it immediately. Its group matches the launching session's group unless the launch specifies `group`.

To guide when agents should coordinate across sessions, add the following snippet to your project's `AGENTS.md`:

```xml
<intercom>
Coordinate with other local Atomic sessions on related codebases. Use `/skill:intercom` for patterns.

When: same codebase (parallel work), reference codebase (consulting patterns), related repos (shared libraries).
Not when: unrelated codebases, trivial questions, or work you can complete independently.
Principle: use `send` for notifications and `ask` when you need an answer. `ask` does not block forever; its reply arrives as a message.
</intercom>
```

The session list, `Alt+M` picker, and group counts include connected agent sessions only. An agent running a tool or waiting for user input stays visible and messageable.

Unnamed sessions receive a runtime alias for name lookup. Session listings omit that generated alias and lead with the copyable full session ID while keeping user-chosen names as metadata.

## Quick start

Send messages from the keyboard or let the agent call the `intercom` tool.

### Send from the keyboard

To send a message from the terminal UI:

1. Press `Alt+M` or run `/intercom` to open the session list overlay.
2. Select a target session with the Up and Down arrow keys.
3. Enter your message in the compose overlay.
4. Press **Enter** to send (or press **Escape** to cancel). Confirm that the message appears inline in the target session's chat.

### Send from the agent

Agents list sessions, manage groups, and exchange messages with the `intercom` tool. The bundled `/skill:intercom` skill includes reusable coordination patterns. The following examples show common tool calls:

```typescript
// List active sessions in your groups
intercom({ action: "list" })

// Add a named group membership (creates the group if no session is in it yet)
intercom({ action: "join", group: "api-review" })

// Discover all active groups and see which ones you belong to
intercom({ action: "groups" })

// Leave one membership, or omit group to reset to your resolved home group
intercom({ action: "leave", group: "api-review" })

// Send a message to a named session
intercom({
	action: "send",
	to: "research",
	message: "Check whether UserService.validate() handles null.",
})

// Broadcast to matching sessions in your groups, or to subagents you launched
intercom({
	action: "send",
	to: "review-*",
	message: "Scope changed; skip the migration.",
	broadcast: true,
})
intercom({
	action: "send",
	to: "subagents:*",
	message: "Wrap up and report what you have.",
})

// Ask by exact full session ID or name; replies return inline or later
intercom({
	action: "ask",
	to: "6332faab-1111-4222-8333-123456789abc",
	message: "Which validation path should I use?",
})

// Ask without waiting, or wait up to a custom budget
intercom({
	action: "ask",
	to: "research",
	message: "Any blockers?",
	wait: { kind: "background" },
})
intercom({
	action: "ask",
	to: "research",
	message: "Any blockers?",
	wait: { kind: "foreground", budgetMs: 60000 },
})

// Inspect pending asks and cancel one
intercom({ action: "pending" })
intercom({ action: "cancel", askId: "4c4d8427" })

// Check connection state, group memberships, and multi-node routing
intercom({ action: "status" })

// Send with attachments (file, snippet, or context)
intercom({
	action: "send",
	to: "implementer",
	message: "Here is the fix:",
	attachments: [
		{
			type: "snippet",
			name: "auth.ts",
			language: "typescript",
			content: "function validate(user: User) { ... }",
		},
	],
})
```

### Receive messages

Incoming messages appear inline in chat with the sender's details and a reply hint:

```text
**📨 From research** (~/projects/api)

To reply, use the intercom tool: intercom({ action: "reply", message: "..." })

Found the issue. UserService.validate() does not check for null input.
See auth.ts:142-156.
```

The reply hint is enabled by default and points to `intercom({ action: "reply", ... })` so recipients don't have to reconstruct raw sender or message IDs. Idle recipients start a new turn immediately. How a busy recipient handles an incoming message depends on `delivery` (default `"steer"`, which arrives after current tool calls finish without cancelling work). Attachment contents appear in the agent-visible body, and messages save in Atomic session history.

Recipients save each message to their session before the sender receives `delivered`. A recipient saves the messages that arrive during a save together in its next write, in arrival order, so a busy recipient keeps up with its senders. A save that fails is tried again before any later message is saved. If it keeps failing, the recipient reconnects, and Intercom sends the unsaved messages again in their original order. If a recipient closes or crashes before showing a saved message, reopening that session recovers the message in arrival order.

For `send` and `ask`, the following `delivery` values control how a busy recipient handles the message:

| `delivery` | Behavior for a busy recipient | Use when |
| --- | --- | --- |
| `"steer"` (default) | Arrives after current tool calls finish without cancelling work. | Sharing findings, updates, and normal coordination. |
| `"followUp"` | Waits until the recipient finishes and stops. | Sending low-priority notes meant for after the current task. |
| `"interrupt"` | Cancels the current model call or cancellable tool call immediately. | Sending an urgent correction or stop order. |

A single-target `send` or `ask` to a subagent that completed or failed queues the message and has its launching session resume it. A message to a paused or quit subagent waits without expiring until its launching session continues it. Queued messages survive broker restarts in `ended-child-queue.sqlite`, or in the shared database when multi-node routing is active. Permanently cancelled children reject new messages.

For delegated children, queued messages and completion notices stay ordered per child, and each child's completion notice is delivered once.

## Planner-implementer coordination

A common setup splits a task across two terminals running `atomic`, one holding the plan and the other doing the implementation. Name each session so they can address each other:

```text
# Terminal 1                    # Terminal 2
/name planner                   /name implementer
```

Confirm both sessions appear in `intercom({ action: "list" })`, then coordinate:

```typescript
// Planner delegates with send
intercom({
	action: "send",
	to: "implementer",
	message:
		"Task-3: Add retry logic to src/api/client.ts and src/api/types.ts. " +
		"Ask if anything is unclear.",
})

// Implementer asks for clarification and keeps working while waiting
intercom({
	action: "ask",
	to: "planner",
	message:
		"Should retry apply to all endpoints or only idempotent ones? " +
		"What max retry count and backoff should I use?",
})
```

If the planner replies within the wait budget, the reply returns inline as the tool result. Otherwise the ask stays pending with no expiry, and the answer arrives later as a message starting `"Reply to your ask <id> from planner"`.

To coordinate two chat sessions privately without changing startup settings, have both call `intercom({ action: "join", group: "api-review" })`. Joining adds a membership without changing the session ID or removing existing memberships. Joined memberships survive broker reconnects and Atomic restarts; groups you leave aren't rejoined. Sending to a session that is live only in another group fails with `<name> is live in group <group>; join it to send`.

### Communication patterns

The following table matches common coordination patterns to the right Intercom action:

| Pattern | Action | Reason |
| --- | --- | --- |
| Task delegation | `send` | Fire-and-forget; the sender doesn't need an answer to continue. |
| Clarification request | `ask` | The sender needs an answer and keeps working while waiting. |
| Discovery escalation | `ask` | The sender needs approval before changing course. |
| Peer handoff | `send` | A sibling subagent passes file paths, evidence, or a reproduction directly to another sibling. |
| Peer challenge | `ask` | One reviewer questions another sibling's finding with evidence. |
| Broadcast | `send` with glob or `subagents:*` | One agent shares an update with every matching live session at once. |

### `send`, `ask`, and `reply`

`send` delivers a message and returns after the recipient saves it. Sends run immediately by default. Set `"confirmSend": true` in config to require an interactive approval dialog before non-reply sends; replies carrying `replyTo` always skip confirmation.

`ask` delivers a question to one exact target and returns at delivery, including `askId`, `delivered`, and the recipient's state (`idle` or `busy`, plus `currentAction` when known). The `wait` object matches bash's `wait` parameter; Intercom has no `action: "wait"`, and an `ask` that passes a top-level `budgetMs` or `timeout` is rejected. Omitting `wait` waits up to the automatic yield (default 10 seconds), `{ kind: "foreground", budgetMs }` waits up to that budget, and `{ kind: "background" }` returns at delivery. If a reply arrives within the wait, `ask` returns it inline. Otherwise the ask stays pending with no expiry until the reply arrives as a message, or until a refusal or recipient exit arrives as a failed-ask message.

`reply` answers an inbound ask. In the turn triggered by an incoming message, `intercom({ action: "reply", message: "..." })` targets that sender and thread automatically. Outside that turn, omitting selectors falls back to the single unresolved inbound ask. When several asks are pending, call `intercom({ action: "pending" })` and pass `to` or the exact `replyTo` message ID (or unique 8-hex UUID prefix). Explicit selectors never silently fall back to another thread.

## Subagent escalation with `contact_supervisor`

When you launch a [subagent](https://docs.bastani.ai/subagents) with supervisor coordination, it receives the `contact_supervisor` tool alongside `intercom`. Regular sessions don't include `contact_supervisor`.

In interactive and standard sessions, blocking `contact_supervisor` requests wait inside the requesting child and continue that same child after the supervisor replies. Active and queued siblings keep running with their original identities and worktrees. In custom SDK sessions without background task support, a blocking request ends the child with a `[TASK_CONTEXT]` handoff.

The following table describes each `reason` value:

| Reason | Behavior | Use when |
| --- | --- | --- |
| `need_decision` | Requires `message`. Waits for a correlated reply in the same child (or returns a `[TASK_CONTEXT]` handoff in custom SDK sessions without background task support). | The child is blocked or faces an unapproved product, API, or scope decision. |
| `interview_request` | Waits for structured JSON answers in the same child (or returns a `[TASK_CONTEXT]` handoff in custom SDK sessions without background task support). | The child needs multiple machine-readable answers in one exchange. |
| `progress_update` | Sends a non-blocking update and returns at delivery. | A discovery changes the plan or merits an explicit update. |

Don't use `contact_supervisor` for routine completion handoffs; return the child's normal final result instead.

Cross-group supervisor delivery is restricted strictly to the parent-child pair. Ordinary `send` calls stay group-isolated, and replies cross back only when `replyTo` matches a recorded supervisor message in the reverse direction.

The following examples show each `contact_supervisor` reason:

```typescript
// Blocked subagent asks for a decision
contact_supervisor({
	reason: "need_decision",
	message:
		"The auth service returns 403 instead of 401 for expired tokens. " +
		"Should I treat 403 as a re-auth trigger or a hard failure?",
})

// Structured supervisor interview
contact_supervisor({
	reason: "interview_request",
	message: "Answer these questions before I continue the migration.",
	interview: {
		title: "API migration choices",
		questions: [
			{
				id: "api",
				type: "single",
				question: "Which API should I target?",
				options: ["Stable API", "Experimental API"],
			},
			{
				id: "constraints",
				type: "text",
				question: "What constraints should I preserve?",
			},
		],
	},
})

// Non-blocking progress update
contact_supervisor({
	reason: "progress_update",
	message: "The bug is in the retry wrapper rather than the API client.",
})
```

### What the supervisor receives

The supervisor receives the child identity, run metadata, and question:

```text
**📨 From subagent-worker-78f659a3-1**

Subagent needs a supervisor decision.
Run: 78f659a3
Agent: worker
Child index: 0
Child intercom target: subagent-worker-78f659a3-1

Which API should I use?
```

The supervisor answers with `intercom({ action: "reply", message: "..." })`. For `interview_request`, questions use `{ id, type, question, options?, context? }` where `type` is `single`, `multi`, `text`, `image`, or `info` (`info` questions need no response). The supervisor replies with plain JSON or a fenced `json` block matching the following shape:

```json
{
  "responses": [
    { "id": "api", "value": "Stable API" },
    { "id": "constraints", "value": "Keep the public error shape unchanged." }
  ]
}
```

When the reply matches valid question IDs and options, the child tool result includes the parsed object in `details.structuredReply` alongside the raw reply text.

## Tool reference

Use the following parameter and action references when scripting or authoring skills.

### `intercom`

The following table lists the parameters for the `intercom` tool:

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | string | `"list"`, `"groups"`, `"join"`, `"leave"`, `"send"`, `"ask"`, `"reply"`, `"pending"`, `"cancel"`, or `"status"`. |
| `to` | string | Live session name, exact full session ID, or unique 8-hex UUID prefix. `send` also accepts a session-name glob (`review-*`, `*`) or `subagents:*` / `subagents:<runId>/*`. `ask` requires one exact target. |
| `message` | string | Message body for `send`, `ask`, or `reply`. |
| `broadcast` | boolean | Required with `send` when a session-name glob matches more than one session. `subagents:` targets broadcast without it. |
| `attachments` | array | Optional `file`, `snippet`, or `context` attachments (`{ type, name, content, language? }`). |
| `delivery` | string | Optional urgency for `send` or `ask`: `"steer"` (default), `"followUp"`, or `"interrupt"`. |
| `wait` | object | Optional wait policy for `ask`: omitted uses the automatic yield (default 10 seconds), `{ kind: "foreground", budgetMs }` waits up to a budget, and `{ kind: "background" }` returns at delivery. |
| `askId` | string | For `cancel`, the ID or unique prefix of one of your pending asks. |
| `replyTo` | string | Exact pending-ask message ID or unique 8-hex UUID prefix. With `cancel`, closes an inbound ask sent to you without replying. |
| `group` | string | Group name for `join` or targeted `leave`, or read-only group filter for `list` and `status`. |

### `contact_supervisor`

Registered only in subagent sessions launched with supervisor coordination. The following table lists its parameters:

| Parameter | Type | Description |
| --- | --- | --- |
| `reason` | string | `"need_decision"`, `"interview_request"`, or `"progress_update"`. |
| `message` | string | Required for `progress_update`. For `need_decision`, the question for the supervisor; leaving it out sends an empty question, so always supply one. For `interview_request`, an optional note. |
| `interview` | object | Required for `interview_request`: `{ title?, description?, questions: [...] }`. |

### Actions

The `intercom` tool supports the following actions:

- **`list`:** Returns the current session and every active session sharing at least one membership. Pass `group` for a read-only view of one group.
- **`groups`:** Lists every group represented by a connected session with connected counts and membership markers.
- **`join`:** Adds a trimmed named membership and creates that group if empty. `default` is shared; `true` and `auto` are reserved for subagent auto-groups.
- **`leave`:** Removes the specified `group`, or resets memberships to your resolved home group when `group` is omitted. Leaving your last remaining group also returns you to your resolved home group (such as `project:<owner>/<repo>` under multi-node routing, or `default` otherwise).
- **`send`:** Delivers a message to one target or every live match of a pattern within your groups. A session-name glob matching multiple sessions requires `broadcast: true`; without it, nothing is sent and the error lists all matches.
- **`ask`:** Sends a question to one exact target, waits according to `wait`, and keeps the ask open until answered or cancelled. Up to `maxPendingAsks` (default `6`) calls can wait concurrently; further asks still deliver and receive replies as messages.
- **`reply`:** Answers the active incoming message or single pending inbound ask, or an explicit `to` / `replyTo` thread.
- **`pending`:** Lists unresolved inbound asks and your own outbound asks still waiting for replies.
- **`cancel`:** Cancels one of your outbound asks by `askId` (any later reply appears once, marked late), or closes an inbound ask sent to you by `replyTo` without notifying its sender.
- **`status`:** Reports connection status, session ID, memberships, visible session count, and the `Multi-node routing:` state (including live peer brokers in shared storage).

Target lookup accepts an exact full Intercom session ID, an exact case-insensitive session name, a unique 8-hex UUID prefix, or a connected session's Atomic session ID when unambiguous.

A session outside your groups whose message reached you (such as through a supervisor exchange) can be answered directly without joining a group, up to three messages within 30 minutes of its latest message. Pattern sends never use this return path.

Only one blocking `contact_supervisor` request can wait at a time per child. One supervisor wait can coexist with peer asks, while a second concurrent supervisor wait fails with `Already waiting for a supervisor reply`.

### CLI broker commands

Use the following commands to inspect, restart, or upgrade the local Intercom broker:

```bash
# Inspect the running broker, storage alignment, and protocol version
atomic intercom status
# Shut down the broker so sessions reconnect to a fresh broker
atomic intercom restart
# Replace an older broker when safe
atomic intercom upgrade
```

## Keyboard shortcuts

The following shortcuts apply in the Intercom overlay:

| Key | Action |
| --- | --- |
| `Alt+M` | Open the session list overlay. |
| `Up` / `Down` | Move through the session list. |
| `Enter` | Select a session or send a message. |
| `Escape` | Cancel or close the overlay. |

## Configuration

Create `~/.atomic/agent/intercom/config.json`. When that file is absent and neither `ATOMIC_CODING_AGENT_DIR` nor `PI_CODING_AGENT_DIR` is set, Atomic also checks legacy `~/.pi/agent/intercom/config.json`.

The following example sets common Intercom preferences:

```json
{
  "confirmSend": false,
  "group": "api-review",
  "joinAtStartup": true,
  "maxPendingAsks": 6,
  "replyHint": true,
  "status": "researching"
}
```

The following table lists every configuration option:

| Setting | Default | Description |
| --- | --- | --- |
| `confirmSend` | `false` | Prompt for interactive confirmation before non-reply sends. |
| `group` | None | Optional default home group. `ATOMIC_INTERCOM_GROUP` (or legacy `PI_INTERCOM_GROUP`) overrides it. |
| `joinAtStartup` | `true` | Connect interactive sessions in the background 3 seconds after startup. `ATOMIC_INTERCOM_JOIN_AT_STARTUP=0` or `false` disables startup join; `1` or `true` forces it on (legacy `PI_INTERCOM_JOIN_AT_STARTUP`). |
| `maxPendingAsks` | `6` | Maximum concurrent waiting asks per session (minimum `1`). |
| `replyHint` | `true` | Include the `intercom({ action: "reply", ... })` hint in incoming messages. |
| `status` | None | Optional status suffix appended after automatic lifecycle states (`idle`, `thinking`, `tool:<name>`). |
| `brokerStartupTimeoutMs` | `30000` | Maximum milliseconds a session waits for a newly spawned broker to answer on its socket (from `1000` to `2147483647`), and for a broker to report its routing state (at least 5 seconds) and accept the session's registration (at least 10 seconds). Raise this if slow source-checkout starts time out; a higher value also makes an unresponsive broker hold up a connection longer before failing. |
| `brokerCommand` | `"npx"` | Advanced override for the broker spawn command. By default Atomic spawns the broker with its own runtime without invoking `npx` or `tsx` from `PATH`. |
| `brokerArgs` | `["--no-install", "tsx"]` | Arguments passed to a custom `brokerCommand` before the broker script path. |

### Custom broker runtime

To launch the broker explicitly with a custom runtime such as Bun from `PATH`, set `brokerCommand` and `brokerArgs`:

```json
{
  "brokerCommand": "bun",
  "brokerArgs": []
}
```

## How it works

The Intercom broker is a standalone process that manages session registration and message routing over a local Unix domain socket (macOS and Linux) or named pipe (Windows). The following diagram shows how sessions connect through the broker:

```mermaid
graph TB
    subgraph A["Atomic Session A"]
        A1[Intercom Client]
        A2[intercom tool]
        A3[UI overlays]
    end

    subgraph Broker["Intercom Broker"]
        B1[Session Registry]
        B2[Message Router]
    end

    subgraph B["Atomic Session B"]
        B3[Intercom Client]
        B4[intercom tool]
        B5[UI overlays]
    end

    A1 <-->|Local Socket/Pipe| B1
    B1 --- B2
    B2 <-->|Local Socket/Pipe| B3
```

When [shared session storage](https://docs.bastani.ai/storage) is configured through [`@bastani/atomic-storage-postgres`](https://docs.bastani.ai/libraries/storage-postgres), brokers also enable multi-node routing so sessions on different machines can list and message each other, and ungrouped sessions default to their repository's `project:<owner>/<repo>` group instead of `default`.

### Broker lifecycle and recovery

The broker manages its own startup, reconnection, and delivery guarantees:

- **Auto-spawn and idle exit:** The broker starts automatically when needed and exits after 5 seconds with no registered sessions.
- **Reconnects:** Clients reconnect automatically with bounded backoff (1s, 2s, 5s, 10s, then 30s) if the broker restarts or retires.
- **Internal delivery retries:** Each `send`, `ask`, or `reply` call retries recoverable disconnects internally up to three times (after 1, 2, and 5 seconds) with the same operation identity within an 11-minute deadline. If recovery can't confirm the outcome, the tool returns an error with `outcome: "unknown"` so callers check with the recipient instead of duplicating automatically.
- **Call order:** A session's `send`, `ask`, and `reply` calls reach the broker in the order the session made them, also after a reconnect and while Intercom is still starting. A call made while an earlier call waits to retry goes after it. A call doesn't wait for earlier calls' answers, and an `ask` waiting for its reply doesn't hold later calls.
- **Delivery deduplication:** Accepted operations are recorded for 12 minutes in `delivered-messages.sqlite` as keyed SHA-256 hash-based message authentication code (HMAC) digests (never plaintext bodies or attachments). The broker saves a message's record to disk before it forwards the message. It saves the record that the message arrived before it tells the sender `delivered`, also when it answers a retry. Records of the sends it handles at the same moment are saved together, with one disk sync. That sync runs on a separate thread, so a slow disk doesn't stop the broker from answering other sessions while it waits; a message whose record is still being synced waits with it. A message is checked again as it's forwarded. It isn't forwarded if the recipient's registration ended or was replaced while its record was being saved. A message that the sender's group reach allowed also isn't forwarded if, by then, the recipient's current groups are outside the reach the sender had when the broker accepted the message. Either way, the sender is told it was refused and can send it again. The exception is a retry whose earlier attempt may already have reached the recipient: its outcome is reported unknown instead. If a record can't be saved, the sender gets one of two errors:
  - A new message whose record can't be saved isn't forwarded. The broker closes the sender's connection without answering it, so nothing the sender sent after it on that connection is delivered ahead of it there. The client reconnects, and each unanswered call sends its message again with the same identity; once a retry is answered `delivered`, its message has been delivered once. The calls send their messages again in the order they were made (see **Call order**). A broker that can't close the connection answers "Intercom could not save this message's delivery record, so it was not sent; send it again".
  - "Intercom could not save the record that this message reached its recipient, so it may or may not have arrived; check with the recipient before you send it again": the message, or an earlier attempt of it, may have arrived, so sending it again could deliver it twice. For a recipient that doesn't confirm saves, when a session sends a message again on a new connection while the broker is still saving its earlier attempt's record, the broker answers it only once that save ends. If the save failed, the broker answers that call with this error and also closes the new connection, so the calls still unanswered on it go again, in order, after it. On POSIX systems, the Intercom directory uses mode `0700` and database and key files use mode `0600`.
- **Session teardown safety:** Async startup, reconnect, overlay, and relay tasks stop safely if the session shuts down or reloads before they finish.

### Runtime files

Intercom stores runtime files in `~/.atomic/agent/intercom/`. Setting [`ATOMIC_CODING_AGENT_DIR`](https://docs.bastani.ai/environment-variables) (or legacy `PI_CODING_AGENT_DIR` when unset) relocates this directory. The main files for inspection and troubleshooting are:

- `config.json`: User configuration.
- `broker.sock`: Unix domain socket on macOS and Linux (Windows uses a named pipe). If the path exceeds the platform socket length limit, the broker resolves an owner-only (`0700`) socket directory under an absolute `$XDG_RUNTIME_DIR`, else under an absolute temp directory whose resolved ancestor chain meets the ownership and sticky-bit checks, else under `/tmp`, and records the resolved socket path in `broker.sock.path`.
- `broker.log`, `broker.log.previous`, and `broker-watchdog.log`: Diagnostic logs.
- `delivered-messages.sqlite`, `away-asks.sqlite`, and `ended-child-queue.sqlite`: Local deduplication, held away-ask, and ended-subagent queue stores.

## Troubleshooting

Use these checks to diagnose group, broker, and delivery issues:

- **Target session is in another group:** If `send` fails with `<name> is live in group <group>; join it to send`, run `intercom({ action: "join", group: "<group>" })` before sending again.
- **Broker won't start or sessions can't see each other:** Run `atomic intercom status` to inspect broker health and storage alignment, or run `atomic intercom restart` to recycle the broker.
- **Slow source-checkout startup times out:** Raise `brokerStartupTimeoutMs` in `~/.atomic/agent/intercom/config.json`.
- **Disconnect returned `outcome: "unknown"`:** Check with the recipient before resending so you don't deliver a duplicate message.

## Limitations

Intercom has the following limitations:

- **Local inter-process communication (IPC) by default:** Without [shared storage](https://docs.bastani.ai/storage), Intercom connects sessions on the same machine only. Cross-machine messaging requires configuring the PostgreSQL storage adapter ([`@bastani/atomic-storage-postgres`](https://docs.bastani.ai/libraries/storage-postgres)).
- **No separate transcript file:** Messages save in Atomic session history rather than a dedicated Intercom inbox file.
- **No attachments UI:** The `intercom` tool supports `file`, `snippet`, and `context` attachments, while the `Alt+M` compose overlay sends plain text only.
- **Connected sessions only:** `intercom({ action: "list" })` shows sessions registered with the broker, not disconnected or offline Atomic processes.

## License

MIT. See [LICENSE](LICENSE).
