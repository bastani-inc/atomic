---
title: "Coordinate sessions with Intercom"
sidebarTitle: "Coordinate sessions"
description: "Send messages, ask non-blocking questions, and escalate subagent decisions between Atomic sessions."
---

Use Intercom to message other Atomic sessions on your machine, coordinate subagent swarms, or connect sessions across machines sharing a [PostgreSQL database](/storage#sharing-storage-across-hosts). No separate install is required. For multi-machine setup, broker upgrades, and disconnect recovery, see [Operate Intercom](/intercom/operations). For the full tool schema, `config.json` keys, and SDK error classes, see [Intercom reference](/intercom/reference).

The following table matches each coordination task to the right tool or shortcut:

| What you want | Use this |
| --- | --- |
| Send a message from the terminal UI | Press `Alt+M` or run `/intercom`. |
| Send a fire-and-forget update or handoff | `intercom({ action: "send", to, message })` |
| Ask a question without blocking the caller | `intercom({ action: "ask", to, message })` |
| Answer an incoming ask | `intercom({ action: "reply", message })` |
| Escalate a subagent decision or interview | `contact_supervisor({ reason, message, interview? })` |
| Coordinate sessions across machines or teams | [Run Intercom across machines](/intercom/operations#running-intercom-across-machines) |

## How sessions join

The `/intercom` command, `Alt+M` shortcut, and `intercom` tool are available when Atomic starts. Interactive sessions join Intercom in the background three seconds after startup so other sessions in their group can list and message them without slowing startup.

Print (`-p`), JSON, remote procedure call (RPC), and SDK sessions connect on first Intercom use or when launching a subagent with Intercom. Interactive sessions do the same when startup join is disabled (`joinAtStartup: false` in [Intercom configuration](/intercom/reference#configuration), or `ATOMIC_INTERCOM_JOIN_AT_STARTUP=0` / `false`). Subagents launched with Intercom connect immediately before their first turn and inherit the launching session's group unless the launch sets `group`.

Atomic enables `intercom` by default unless excluded by tool allowlists, exclusions, or `noTools: "all"`. For programmatic setup, `builtins: { intercom: false }`, and group reach policies, see [SDK tools](/sdk/reference#tools) and [Reach policies](/intercom/reference#reach-policies).

## Quick start

You can message another session interactively from the keyboard or let your agent call the `intercom` tool directly.

### Before you begin

Confirm the following before sending your first message:

- At least two Atomic sessions are open on the same machine (or across machines with [multi-node routing](/intercom/operations#running-intercom-across-machines) enabled).
- Neither session excludes the `intercom` tool (check `/tools` if Intercom is unavailable).

### Send a message from the keyboard

<Steps>
  <Step title="Optional: Name your sessions">
    Run `/name planner` in one terminal and `/name worker` in another so each session has a readable target name.
  </Step>
  <Step title="Open the Intercom overlay">
    Press `Alt+M` or run `/intercom` to open the session list overlay (`Alt+M` is bound by the Intercom extension rather than `keybindings.json`; `/intercom` always works as a fallback).
  </Step>
  <Step title="Select a session and send">
    Use `↑` and `↓` to pick a target session, press `Enter`, type your message, and press `Enter` to send (or `Esc` to cancel). Confirm that the notification reports delivery and the message appears in the target session's chat.
  </Step>
</Steps>

Sent messages are saved in session history.

### Send and ask from the agent

Agents discover peers and exchange messages through the `intercom` tool. Chat displays a short preview and delivery status. When an expand hint appears, press `Ctrl+O` (or your custom expand binding) to read the full message and delivery details; in fullscreen mode, you can also click to expand it. When a message wakes a subagent, expand the notice in the launching chat to see the full message, sender, and woken subagent.

The following examples cover listing sessions, sending, broadcasting, asking, cancelling, checking status, and sending attachments:

```typescript
// List active sessions
intercom({ action: "list" });
// Output:
// **Current session** (groups: default):
// - `20d43841-1111-4222-8333-123456789abc` [self, idle] ~/projects/api (claude-sonnet-4) name: executor
// **Other visible sessions:**
// - `6332faab-1111-4222-8333-123456789abc` [same cwd, thinking] ~/projects/api (claude-sonnet-4) name: research

// Send a fire-and-forget message
intercom({
  action: "send",
  to: "research",
  message: "Check if UserService.validate() handles null",
});
// Output: Message sent to research

// Broadcast to matching sessions (requires broadcast: true) or
// to all launched subagents
intercom({
  action: "send",
  to: "subagent-worker-*",
  message: "Scope changed: skip the migration",
  broadcast: true,
});
intercom({
  action: "send",
  to: "subagents:*",
  message: "Stop and report what you have",
});
// Output lists each recipient's outcome: delivered, queued, or
// not delivered with the reason

// Ask a non-blocking question (session IDs from list work too)
intercom({
  action: "ask",
  to: "6332faab-1111-4222-8333-123456789abc",
  message: "Which validation path should I use?",
});
// Quick replies return inline. Otherwise:
// Ask 4c4d8427-... delivered to research (busy: running bash).
// The reply arrives later as a message starting:
// "Reply to your ask 4c4d8427-... from research".

// Control how long ask waits for an inline reply (same shape as bash)
intercom({
  action: "ask",
  to: "research",
  message: "Any blockers?",
  wait: { kind: "background" },
});
intercom({
  action: "ask",
  to: "research",
  message: "Any blockers?",
  wait: { kind: "foreground", budgetMs: 60000 },
});

// Inspect pending asks, cancel an outbound ask, or close an inbound ask
intercom({ action: "pending" });
intercom({ action: "cancel", askId: "4c4d8427" });
intercom({ action: "cancel", replyTo: "9f2c1e07" });

// Check connection and routing status
intercom({ action: "status" });
// Output:
// **Intercom Status:**
// Connected: Yes
// Session ID: abc12345-1111-4222-8333-123456789abc
// Groups: default
// Active visible sessions: 3
// Multi-node routing: off: the shared storage selection names no database
// Your asks awaiting a reply: 0

// Send with attachments (file, snippet, or context)
intercom({
  action: "send",
  to: "worker",
  message: "Here is the fix:",
  attachments: [
    {
      type: "snippet",
      name: "auth.ts",
      language: "typescript",
      content: "function validate(user: User) { ... }",
    },
  ],
});
```

### Receive messages

Incoming messages appear inline in chat with the sender's details. An ask also carries a reply hint and its pending ask ID:

```text
**From research** (~/projects/api)

To reply, use the intercom tool: intercom({ action: "reply", message: "..." })
Pending ask ID: 4c4d8427-0f6e-4f4a-9a52-2f0c8e1b7d31 (pass it as replyTo when more than one ask is pending; to names a session, not an ask).

Found the issue: UserService.validate() does not check for null input.
Should I patch it or leave it for you?
```

Because the reply hint is enabled by default, recipients can answer with `intercom({ action: "reply", message: "..." })` without tracking raw message IDs. With more than one pending ask, pass the ask's ID as `replyTo`; a run ID, task ID, or tool-call ID is not an ask ID. In the chat, the ask's card shows its ID beside the reply hint when you expand it (`Ctrl+O`). Idle recipients start a new turn immediately; busy interactive main sessions receive incoming messages when they become idle. While such a session stays busy, the messages waiting for it arrive as one steering batch at its next step, after at most 30 s, the same way task notices do: the session checks its waiting messages every half second. A busy session without a UI, such as `atomic -p`, `atomic --mode json`, or an SDK session, doesn't wait for an idle moment: it reads each message at its next step. So a busy `atomic -p` main session can read a subagent's question and answer it in the same run. Once a print run (`-p` or `--mode json`) has finished its prompts, a message that arrives starts nothing: a saved session records it, and the run doesn't reply to an ask. A subagent of the run is stopped when the run exits, which ends a question it is still asking. A run started with `--no-session` can't keep it after it exits, so an ask to it fails with a message that the recipient ended before replying. An idle SDK session starts a turn for a message, like any idle recipient. Any session in the run's Intercom group can add a step this way, as it already can while the run is idle or waiting on a task. To keep a headless run isolated, start it in its own group, for example `ATOMIC_INTERCOM_GROUP=nightly-check atomic -p "..."`, or give an SDK session its own `intercom` group. Attachment content appears inside the model-visible body, and messages are stored in session history.

The recipient saves each message before confirming `delivered` to the sender. The recipient saves the messages that arrive during a save together in its next write, in arrival order, so a busy recipient keeps up with many senders. If a busy recipient closes or crashes before displaying a saved message, resuming it with `atomic --session <id|prefix>` or `/resume` replays unread messages once in arrival order when the sender is still connected. Messages from a sender that is gone are recorded once without starting a turn, and sessions started with `--no-session` can't recover unread messages after exit.

### Delivery modes for working subagents

Working subagents act on incoming `send` and `ask` messages in their active session according to the sender's case-sensitive `delivery` option (busy interactive main sessions wait until idle, or until a message has waited 30 seconds; busy sessions without a UI read it at their next step). The following table lists the three delivery modes:

| `delivery` | When a working subagent receives it | Use it for |
| --- | --- | --- |
| `"steer"` (default) | After its current tool calls finish, without cancelling current work. | Ordinary coordination, findings, and updates. |
| `"followUp"` | After the subagent finishes and stops, or, while other messages keep it working, after three turns they started. | Low-priority notes or follow-up tasks. |
| `"interrupt"` | Immediately; cancels the current model call or cancellable tool call, then runs the message next. | Urgent corrections or stop orders. |

Any sender can set `delivery` per `send` or `ask` call, and an idle recipient starts a turn under any mode. For example, `intercom({ action: "send", to: "worker", message: "Stop; the spec changed", delivery: "interrupt" })` cancels the worker's active cancellable tool call. Tools that ignore cancellation finish first, and completed side effects aren't undone.

Messages from one sender always arrive in order, whether delivered immediately, queued for idle, or replayed on resume. Subagent `pause` and `quit`, session cancellation, host stop, and permanent cancellation take precedence over later messages.

### Offline and finished subagents

Sending or asking a completed or failed subagent resumes it automatically. The call returns immediately with the message queued, the launching session resumes the subagent, and the subagent receives the message as its next prompt. Messages to a paused or quit subagent wait in a queue with no time limit until the launching session continues it.

Queued messages survive broker restarts and deliver once in order. If delivery becomes impossible—because the subagent was cancelled, the launching session ended, or the launching session stayed away for seven consecutive days—the sender receives one delivery failure (see [Messages that resume a finished subagent](/intercom/reference#messages-that-resume-a-finished-subagent)).

A subagent whose run is ending refuses a message that arrives too late for it, without interrupting its work. Refusals preserve the reply thread: an `ask` receives a failed-ask message (or an inline error while waiting), and a `send` delivers an **Intercom delivery failed** notice with a `Sent:` timestamp without starting a standalone turn. A refused `ask` names only the recipient's state, such as `Subagent could not admit intercom ask: Subagent execution is terminal and cannot accept messages`. For any other failure the asker reads `Recipient could not admit intercom ask: the recipient could not take the message` (`Subagent could not admit intercom ask: the recipient could not take the message` when the recipient is a subagent); the recipient keeps the underlying error to itself.

## Coordination patterns

A common setup splits a task between two terminal sessions: one holds the plan and review scope, and the other edits code. Start Atomic in both terminals and name them with `/name`:

```text
# Terminal 1                    # Terminal 2
/name planner                   /name worker
```

Confirm both sessions appear in `intercom({ action: "list" })`, then coordinate:

```typescript
// Planner delegates with send (fire-and-forget)
intercom({
  action: "send",
  to: "worker",
  message:
    "Task-3: Add retry logic to API client. " +
    "Key files: src/api/client.ts, src/api/types.ts. " +
    "Ask if anything is unclear.",
});

// Worker hits an ambiguity, asks, and continues unblocked work
intercom({
  action: "ask",
  to: "planner",
  message:
    "Should retry apply to all endpoints or only idempotent ones? " +
    "Also, max retry count and backoff strategy?",
});
// If planner replies within the wait budget, the answer returns inline.
// Otherwise the ask stays pending and arrives later as a message:
// Reply to your ask 4c4d8427-... from planner
// Only GET/PUT/DELETE, never POST.
// Max 3 retries, exponential backoff starting at 100ms.
```

The following table matches common coordination patterns to the right Intercom action:

| Pattern | Action | Why |
| --- | --- | --- |
| **Task delegation** | Planner uses `send` | Fire-and-forget. The planner doesn't need to wait for an answer. |
| **Clarification request** | Worker uses `ask` | The worker needs an answer and keeps doing unblocked work until the reply arrives. |
| **Discovery escalation** | Worker uses `ask` | The worker requests approval before changing direction. |
| **Completion report** | Worker uses `ask` | The planner might have follow-up instructions or the next task. |
| **Peer handoff** | Sibling uses `send` | A researcher or debugger passes file paths, evidence, or a reproduction straight to the sibling that needs it. |
| **Peer challenge** | Sibling uses `ask` | One reviewer or worker challenges another's finding with evidence while each returns its own verdict. |
| **Ownership claim** | Sibling uses `send` | Parallel writers divide file ownership or serialize a shared build, test suite, or migration. |
| **Broadcast** | Sibling uses `send` with a pattern | One agent shares a confirmed finding with every live sibling at once. |

Peer-to-peer coordination is the default for subagent swarms. Subagents launched together share an Intercom group, so they list each other and coordinate directly without routing peer messages through the supervisor. Reserve `contact_supervisor` for supervisor decisions (see [Peer coordination](/subagents#peer-coordination) and [Scale a swarm](/subagents#scaling-a-swarm)).

<Tip>
Run `/skill:intercom` for ready-to-use planner-worker, group, broadcast, attachment, and escalation patterns.
</Tip>

To guide when agents should coordinate across sessions, add the following snippet to your project's `AGENTS.md`:

```xml
<intercom>
Coordinate with other local Atomic sessions on related codebases. Use `/skill:intercom` for patterns.

**When:** Same codebase (parallel work), reference codebase (consulting patterns), related repos (shared libraries).

**Not when:** Unrelated codebases, trivial questions, or when you can proceed independently.

**Principle:** Prefer `send` for notifications; `ask` when you need an answer. `ask` never blocks: its reply arrives as a message.
</intercom>
```

## Escalate subagent decisions with `contact_supervisor`

By default (`intercomBridge.mode: "always"` in [Subagent `config.json` reference](/subagents/reference#subagent-config-json-reference)), every subagent launched by a session with Intercom active receives the subagent-only `contact_supervisor` tool alongside `intercom`. Atomic wires up the supervisor target automatically; normal sessions never see `contact_supervisor`.

Setting `intercomBridge.mode` to `"off"` (or `"fork-only"` for fresh subagents) limits `contact_supervisor` to agents that explicitly list it in their frontmatter tools.

### Parameters and reasons

The following table lists the parameters accepted by `contact_supervisor`:

| Parameter | Type | Description |
| --- | --- | --- |
| `reason` | string | `"need_decision"` (blocking), `"interview_request"` (blocking structured questions), or `"progress_update"` (expects no reply). |
| `message` | string | Required for `progress_update`. Optional for `need_decision` (omitting it sends an empty question, so always pass a clear question) and optional note for `interview_request`. |
| `interview` | object | Required for `interview_request`: `{ title?, description?, questions: [...] }`. |

The following table summarizes how each `reason` behaves:

| Reason | Behavior | Use when |
| --- | --- | --- |
| `need_decision` | Waits inside the requesting subagent (up to 10 minutes) for the supervisor's correlated reply, then continues in that same subagent. | The subagent is blocked, uncertain, needs approval, or faces a product, API, or scope decision. |
| `interview_request` | Waits inside the requesting subagent (up to 10 minutes) for structured answers from the supervisor, then continues in that same subagent. | The subagent needs multiple machine-readable answers in one exchange. |
| `progress_update` | Sends an update to the supervisor without waiting for a reply or disrupting siblings. The call waits at most about a second for the supervisor's session to confirm it saved the update. If the session confirms or refuses in that second, the result says so; otherwise the result says the update was sent and isn't confirmed yet, and the subagent goes on. If the update then doesn't arrive as sent while the subagent's session is still open, a message in the subagent's chat says so, quoting the update: refused, or outcome unknown, in which case it may still arrive, so don't send it again. The message is saved like any arriving one, so a restart before it shows still shows it once. Under multi-node routing, queues automatically (`queued: true`) if the supervisor has no live session and delivers when the supervisor reconnects. | Meaningful progress or unexpected discoveries change the plan. |

Don't use `contact_supervisor` for routine completion handoffs; return the final subagent result normally. A parent's `subagent({ action: "wait", id })` call yields so the supervisor can reply without cancelling active or queued siblings. If the broker refused a subagent's supervisor authorization when it registered, `contact_supervisor` retries that authorization once on the next call.

The following examples show a blocking decision request and a progress update, which waits for no reply:

```typescript
// Blocked subagent asks for guidance
contact_supervisor({
  reason: "need_decision",
  message:
    "The auth service returns 403 instead of 401 for expired tokens. " +
    "Should I treat 403 as a re-auth trigger or a hard failure?",
});

// Progress update: no reply expected
contact_supervisor({
  reason: "progress_update",
  message:
    "Discovered the bug is in the retry wrapper, not the API client. " +
    "Fixing the wrapper also closes issue #42.",
});
// Output: Progress update sent to supervisor planner
```

### Answer a subagent as the supervisor

The supervisor receives the question with child and run identity, a reply hint, and its pending ask ID. Answer through `intercom({ action: "reply", message: "..." })`. If several questions are pending, pass that ID as `replyTo` (`intercom({ action: "pending" })` lists every pending ask). Your answer returns as the subagent's tool result; don't launch a replacement subagent just to answer it.

### Structured interview replies

`interview_request` questions use `{ id, type, question, options?, context? }` and follow these rules:

- `questions` must be a non-empty array with unique, non-empty `id` strings.
- `type` must be `"single"`, `"multi"`, `"text"`, `"image"`, or `"info"` (`info` items provide context only and need no answer).
- `options` is required (non-empty array of strings or `{ label: string }` objects) for `single` and `multi`, and rejected for `text`, `image`, and `info`.
- `message` is optional.

The following example sends a two-question structured interview to the supervisor:

```typescript
contact_supervisor({
  reason: "interview_request",
  message: "Answer these before I continue the migration.",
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
});
```

Questions arrive without reordering or rewriting. Reply with plain JSON or a fenced code block (if a reply contains multiple fenced blocks, only the first is parsed):

```json
{
  "responses": [
    { "id": "api", "value": "Stable API" },
    { "id": "constraints", "value": "Keep the public error shape unchanged." }
  ]
}
```

The subagent's tool result keeps the raw reply text and populates `details.structuredReply` when the JSON matches the expected question IDs and options. If parsing or validation fails, `details.structuredReply` is omitted and `details.structuredReplyParseError` describes the error while keeping the raw reply text.

<Note>
**Embedded SDK sessions without background task management.** When an embedded SDK session launches a single subagent directly without background task management, a blocking `need_decision` or `interview_request` ends that subagent instead of waiting in place. The caller receives terminal run metadata, ordered attachments, the original delegated task (including any structured interview questions), and a fresh-start `[TASK_CONTEXT]` `subagent(...)` call to launch with the supervisor's answer.
</Note>

## Troubleshoot Intercom

The following table lists common messaging issues and how to resolve them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| A running Atomic session doesn't appear in `intercom list` | Print (`-p`), JSON, RPC, SDK, or untrusted-folder sessions connect on first use rather than at startup, or the session is in a different group. | Run `intercom({ action: "status" })` in that session and confirm both sessions share a group. |
| Pattern `send` is refused with a match list | Name globs matching more than one session require `broadcast: true`. | Pick one exact target name, or resend with `broadcast: true`. |
| A send, ask, reply, or `contact_supervisor` call says `outcome unknown, it may still arrive` (`outcome: "unknown"`) | The message may have reached its recipient: the recipient didn't confirm saving it within the receipt window or, on the same broker, was quitting or exited before it confirmed, an earlier attempt of it may have arrived, or the broker forwarded or stored it for delivery and then couldn't record what happened, for example because the shared storage database stopped answering. | Don't send it again yet: a new send is a new message, so the recipient could get it twice. Check with the recipient first. |
| An `ask` to a subagent fails with `Subagent "<name>" finished … and can't reply in this mode` | The ask reached the subagent as its run ended: it was waiting for an answer when the run ended, or arrived while the finished subagent was still connected, in a session that can't keep an ask waiting for a resume, such as an `atomic -p` run. The error names when it finished when the broker saw it end. | Read its result in its completion notice in the session that launched it. To ask it more, call `subagent({ action: "resume", id, message })` from that session, with the subagent's Intercom name as `id`, as the error shows. Asking it again can get the same error, so use `resume`. |
| `Already waiting for a supervisor reply` | A subagent can hold only one blocking `contact_supervisor` wait at a time. | Wait for the open supervisor reply, or use `progress_update` / ordinary peer `intercom` calls instead. |
| Message rejected as over 1 MiB or 8 MiB | Text exceeds 1 MiB or text plus attachments exceeds 8 MiB. | Write large payloads to a file and send its path instead. |

## Next steps

<Columns cols={2}>
  <Card title="Operate Intercom" href="/intercom/operations">
    Broker lifecycles, multi-machine routing over PostgreSQL, zero-downtime upgrades, and connection recovery.
  </Card>
  <Card title="Intercom reference" href="/intercom/reference">
    Complete `intercom` tool specification, targeting rules, groups, wake queues, `config.json`, and SDK errors.
  </Card>
  <Card title="Set up teams and CI" href="/guides/team-setup">
    Share Intercom across a team with PostgreSQL while keeping personal sessions local, plus continuous integration (CI) runner setup.
  </Card>
  <Card title="Run subagents" href="/subagents">
    Delegated subagent runs, peer coordination, worktrees, run control, and released subagents.
  </Card>
</Columns>

For related SDK, CLI, and configuration details, see:

- [Intercom group and reach in the SDK](/sdk#intercom-group-and-reach) and [SDK tools](/sdk/reference#tools) for programmatic reach policies and `builtins.intercom`
- [Storage and Intercom CLI commands](/reference/cli#storage-and-intercom-commands) for `atomic intercom` and `atomic storage` subcommands
- [Orchestrate multi-step work](/orchestration) for scripted multi-step workflows
- [Environment variables](/environment-variables) for Intercom environment overrides
