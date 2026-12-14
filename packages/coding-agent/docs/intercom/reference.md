---
title: "Intercom reference"
sidebarTitle: "Intercom"
description: "Complete specification of the intercom tool, targeting rules, groups, delivery limits, config.json, and exported SDK errors."
---

This reference specifies these items:

- The `intercom` tool parameters and actions.
- Targeting and group rules, and wake queues.
- `config.json`, codemode access, and reach policies.
- SDK error classes exported from `@bastani/atomic`.

For daily usage and supervisor requests, see [Coordinate sessions with Intercom](/intercom). For multi-machine setup, broker upgrades, and troubleshooting, see [Operate Intercom](/intercom/operations). For programmatic group and reach setup, see [Intercom group and reach in the SDK](/sdk#intercom-group-and-reach).

## The `intercom` tool {#the-intercom-tool}

The following table lists every parameter accepted by the `intercom` tool:

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | string | The operation to perform: `"list"`, `"groups"`, `"join"`, `"leave"`, `"send"`, `"ask"`, `"reply"`, `"pending"`, `"cancel"`, `"status"`, or `"supervisor"`. |
| `to` | string | Optional. The target session: an exact session name, full session ID, or unique 8-hex universally unique identifier (UUID) prefix. `send` also accepts a session-name glob (`*` only) or `subagents:` target (see [Send to several sessions at once](#sending-to-several-sessions-at-once)). `ask` requires one exact target. |
| `message` | string | Message text for `send`, `ask`, or `reply`. For `supervisor`, supply a question, a progress update, or an optional interview note. |
| `reason` | string | Required for `supervisor`. Use `"need_decision"`, `"interview_request"`, or `"progress_update"`. |
| `interview` | object | Required for `reason: "interview_request"`. See [Structured interview replies](/intercom#structured-interview-replies). |
| `broadcast` | boolean | Optional. For `send` to a session-name glob: if true, sends to every matching session; if false or omitted, a glob matching more than one session is refused with the match list. `subagents:` targets broadcast without this flag. |
| `attachments` | array | Optional. An array of `file`, `snippet`, or `context` attachments (`{ type, name, content, language? }`). |
| `delivery` | string | Optional. The case-sensitive delivery mode for `send` and `ask`: `"steer"` (arrives after active tool calls without cancelling work), `"followUp"` (arrives after the recipient finishes and stops), or `"interrupt"` (cancels the current model call or cancellable tool call immediately). Default: `"steer"`. |
| `wait` | object | Optional. For `ask`, the wait policy controlling how long to wait for an inline reply before yielding, matching `bash`'s `wait` parameter. Intercom has no `action: "wait"`, and top-level `budgetMs` or `timeout` on `ask` is rejected. Omit for the owner wait policy (default 10-second yield, or wait until reply when an SDK host sets `tasks.wait.kind: "until-settled"`), pass `{ kind: "foreground", budgetMs }` to wait up to a budget, or pass `{ kind: "background" }` to return at delivery. |
| `askId` | string | Optional. For `cancel`, a unique case-sensitive prefix or full ID of one of your pending outbound asks. If both `askId` and `replyTo` are passed to `cancel`, `askId` wins and `replyTo` is ignored. |
| `replyTo` | string | Optional. The exact message ID or exact 8-hex UUID prefix of an unresolved inbound ask. With `reply`, overrides current-turn and pending-ask fallback. With `send`, skips `confirmSend` confirmation and marks that inbound ask replied. With `cancel`, closes that inbound ask without notifying its sender. |
| `group` | string | Optional. The group name for `join` or targeted `leave`, or a read-only group filter for `list` and `status`. Passing `group` on `send` or `ask` fails if the session is not a member of that group, and is ignored if it is (`send` and `ask` always route within your memberships or reach policy). |

### Actions

The following table describes each `intercom` action:

| Action | Behavior |
| --- | --- |
| `join` | Adds a trimmed named group membership, creating the group if needed. Waits for broker confirmation and reports the resulting membership set. Joining `default` while multi-node routing is on adds a warning. `"true"` and `"auto"` are reserved (case-insensitively) for subagent auto-groups. |
| `leave` | Removes `group` from your memberships while keeping all others, or resets all memberships to your resolved startup home group (such as `project:<path>` under multi-node routing, or `"default"` locally) when `group` is omitted or was your only remaining group. Reports the resulting membership set. |
| `groups` | Lists every group with at least one connected session, its session count, and whether this session belongs to it. |
| `list` | Lists the current session and active sessions visible through your memberships. Pass `group` for a read-only view of one group. |
| `send` | Sends a fire-and-forget message through ordinary Intercom. Requires `to` and `message`; cannot message the current session. |
| `ask` | Sends a question to a live recipient and returns at delivery with `askId`, `delivered`, and `recipient` (`name`, `state`, and `currentAction` when known). A reply within `wait` returns inline; otherwise the ask stays pending with no expiry and its reply arrives later as a message (see [Compare `send`, `ask`, and `reply`](#send-vs-ask-vs-reply)). |
| `supervisor` | Sends a decision request, interview, or progress update to the authorized parent. Call `intercom` directly. Omit `to`, `group`, `replyTo`, and `broadcast`. |
| `reply` | Answers the Intercom message that triggered the current turn, or falls back to the sole unresolved inbound ask. With multiple pending asks, pass `to` or inspect with `pending` and pass `replyTo`. |
| `pending` | Lists unresolved inbound asks (sender, message ID, elapsed time, and preview) and your pending outbound asks (ask ID, target, elapsed time, and question). |
| `cancel` | Cancels one of your pending outbound asks when `askId` (any unique case-sensitive prefix) is passed (a late reply still appears once, marked late), or closes an inbound ask without replying when `replyTo` (exact full ID or exact 8-hex prefix) is passed; the closed ask leaves `pending`, stays closed across restarts, and sends nothing to the asker. If both `askId` and `replyTo` are passed, `askId` wins. |
| `status` | Reports connection state, session ID, all group memberships (plus reachable groups when a [reach policy](#reach-policies) applies), visible active session count, broker multi-node routing state with live peer broker count, and pending outbound ask count. Passing `group` performs a read-only peek. |

To put two sessions in a private shared group, have both call `join`:

```typescript
intercom({ action: "join", group: "api-review" });
```

Joining is additive and keeps existing memberships and the current session ID. Call `intercom({ action: "leave", group: "api-review" })` to remove one group, or `intercom({ action: "leave" })` to reset to the startup home group. Rejected or unacknowledged changes leave membership state unchanged. Reconnection preserves the startup home identity separately from joined memberships, so groups you left stay absent after reconnect.

Intercom records sent and received messages as custom entries in session history (see [CustomEntry in Session file format](/session-format#customentry)).

### Target sessions

Live session lookup checks targets in this order:

1. **Exact full Intercom session ID** (case-sensitive).
2. **Exact session name** (case-insensitive). If multiple local sessions share the name, lookup fails with `Multiple sessions named "<target>" are connected. Use the session ID instead.`
3. **Unique 8-character hexadecimal prefix** (`^[0-9a-f]{8}$/i`) of a standard UUID-format (`8-4-4-4-12`) session ID. Prefixes of 6, 7, or 9+ characters do not match.
4. **Atomic session ID** (case-sensitive; the ID given to `atomic --session`). Atomic checks it only when the preceding rules match nothing, and exactly one visible session registered it.

Ambiguous prefixes list only authorized candidates and require the full UUID. Isolated subagents can target their authorized supervisor by a unique 8-hex UUID prefix without gaining access to unrelated groups.

Reopened sessions and restored background subagents get their previous Intercom session ID back. Atomic saves it as a custom session entry. See [Session file format](/session-format#customentry). As a result, peers can continue to use the ID from `intercom list`.

While a live session holds an ID, a different registration gets a new ID. After release, only that same Atomic session can get it back, while the broker remembers its previous holder.

With [multi-node routing](/intercom/operations#running-intercom-across-machines), session ID reclaim works across machines after the shared database has the current schema. On [PostgreSQL](/storage/postgres), run `atomic storage migrate` as the schema owner role:

- A session that disconnects cleanly reclaims its ID immediately on any machine.
- A session whose broker crashed gets its ID back immediately on the same machine. On a different machine, it gets the ID back after the 30-second lease of the crashed broker expires. Until then, it gets a new ID, and automatically binds again after the lease expires.
- Messages addressed to either the reclaimed ID or the temporary fresh ID reach the session, and replies keep the ID the asker used.
- If a paused or disconnected broker reconnects after another host already reclaimed the session's ID, the stale registration disconnects and reconnects with a fresh ID.
- While a newly started or disconnected broker has not enabled multi-node routing yet, it grants a returning session its requested ID locally. After routing connects, shared storage can bind that ID to a different Atomic session. Then the registration disconnects, and reconnects with a new ID. Until that check completes, same-broker messages to that ID go to the locally registered session. But replies and failed-ask notices for the asks of the other session still go only to that other session. Atomic sessions request only IDs they previously registered under.

#### Send to several sessions at once {#sending-to-several-sessions-at-once}

The following table lists the multi-recipient targets supported by `send`:

| Target | Reaches |
| --- | --- |
| `subagent-worker-*`, `subagent-*`, `*` | Every visible live session in your groups whose name (or session ID if unnamed) matches, excluding yourself. Only `*` is a wildcard (case-insensitive); `?` and `[...]` match literally. |
| `subagents:*` | Every running, released, or paused subagent launched by this session across all runs. Excludes `quit` subagents. |
| `subagents:<runId>/*` | Every running, released, or paused subagent in one `subagent` run (`subagents:` prefix is case-sensitive; `<runId>` cannot contain `/` or `*`). Excludes `quit` subagents. |

Each recipient receives its own direct send (dispatched up to 16 concurrently) with standard receipts, refusals, and reconnect retries. Pattern sends never [resume a finished subagent](#messages-that-resume-a-finished-subagent): a copy targeting an ended subagent returns the refusal in [Subagents with no live session](#subagents-with-no-live-session). The result lists every recipient's outcome (`delivered`, `queued`, `not delivered` with reason, or `outcome unknown`) and errors only if zero recipients were reached. A glob matching no visible session returns an error listing up to five closest visible names.

A name glob matching more than one session (including `*`) requires `broadcast: true`. Without it, nothing is sent and the error lists every match so you can pick one exact name or repeat with `broadcast: true`. A glob matching one session sends without the flag, and `subagents:*` and `subagents:<runId>/*` never require `broadcast: true`. When `confirmSend: true` is set in an interactive session, a pattern send shows one confirmation prompt listing all matched recipients before sending.

The following example broadcasts an update to every matching worker session:

```typescript
intercom({
  action: "send",
  to: "subagent-worker-*",
  message: "Scope changed",
  broadcast: true,
});
```

Patterns match only live sessions visible in `intercom list` and never cross group boundaries. `ask` and `replyTo` require one exact target and reject patterns.

Session list rows display the copyable session ID first, followed by status and working directory. Generated fallback aliases are hidden in list formatting while remaining valid lookup targets. Non-agent connections (such as internal control connections) are always refused as message targets.

### Groups {#groups}

Every session belongs to a non-empty set of Intercom groups. Sessions with no explicit group belong only to `"default"` locally (or their [project group](/intercom/operations#project-groups) when multi-node routing is on). Ordinary discovery and messaging require at least one shared group membership; cross-group sends are rejected by the broker. Group membership follows these rules:

- **Case sensitivity.** Group names are case-sensitive (`"Team"` and `"team"` are separate groups). The reserved names `"true"` and `"auto"` are rejected case-insensitively by `join` and `leave`.
- **Leaving your last group.** Calling `leave` with `group` naming your only group returns you to your resolved startup home group (`project:<path>` under multi-node routing, or `"default"` locally). Calling `leave` with no `group` resets all memberships to your startup home group.
- **Persistence.** Joined and left memberships persist across restarts of the same session under the same home group, and are not inherited by forked sessions.
- **Commands.**
  - `list` returns the union of sessions visible through your memberships, or a read-only peek of one `group`.
  - `groups` lists all active groups.
  - `status` reports your complete membership set.

Home group resolution follows this precedence (highest first):

1. Explicit task or subagent `group`
2. Inherited launching-session group
3. SDK host `group` passed to [`createAgentSession({ intercom })`](/sdk#intercom-group-and-reach)
4. Environment variable `ATOMIC_INTERCOM_GROUP` (setting `ATOMIC_INTERCOM_GROUP=""` shadows legacy `PI_INTERCOM_GROUP` and falls through to `config.json`)
5. `"group"` in Intercom `config.json`
6. Project group `project:<path>` while multi-node routing is on
7. `"default"`

Only a subagent can use `supervisor`, and only to contact its immediate parent. The request can cross group boundaries. Joining a group does not grant supervisor access.

### Answer a sender outside your groups {#answering-a-sender-outside-your-groups}

A session can get a message from outside its groups, for example from a session with a [reach policy](#reach-policies), or through supervisor escalation. Then it can answer that sender directly with `send` or `ask`, without a join of a new group. Strict return-path limits apply:

- **Single-session scope.** The return path reaches only that specific sender by explicit `send` or `ask`—never by pattern send (`*`, `subagents:*`)—and does not add the sender to `intercom list`.
- **Session-bound.** Both sessions must have a stable session identity (return address) to open or use a return path. When the sender quits permanently, the path closes; another session taking the same name or ID later cannot be reached through it.
- **Count, window, and broker cap.** Up to **3 messages** within **30 minutes** of the sender's latest message to you. Each new message from that sender resets the count and 30-minute window; retried deliveries do not reopen it, and retried answers count once. Each broker keeps up to **10,000** active return paths, dropping and closing the oldest when full.
- **Multi-node support.** Return paths work identically across machines, including offline-session queueing if the sender disconnects.
- **Reach-policy exclusion.** A session with its own [reach policy](#reach-policies) never uses return paths; recipients without a reach policy can still answer it through a return path.

After a return path closes, sends to that sender fail with `<sender> is outside your intercom groups and its return path has closed`. Return paths live in broker memory and clear on broker restart. If a session inside your own groups shares the same name, address the external sender by session ID. For longer exchanges, join a shared group.

### Compare `send`, `ask`, and `reply` {#send-vs-ask-vs-reply}

- **`send`** returns immediately after delivery (or queueing). By default, it sends without a prompt. To prompt one time before single or broadcast non-reply sends in interactive sessions, set `confirmSend: true` in `config.json`. Replies with `replyTo` skip confirmation.
- **`ask`** never blocks the caller indefinitely. It returns after delivery with `askId`, recipient state (`idle` or `busy`), and `currentAction` when known. Wait behavior matches `bash`, as shown in the following table:

| `wait` | Behavior |
| --- | --- |
| Omitted | Waits up to the owner's automatic yield (default 10 seconds; waits until reply if an SDK host configures `tasks.wait.kind: "until-settled"`) and returns the reply inline if it arrives in time. |
| `{ kind: "foreground", budgetMs }` | Waits up to `budgetMs`, then yields. |
| `{ kind: "background" }` | Returns immediately after delivery. |

If an `ask` yields or is interrupted, it stays pending with no expiry. Its reply arrives later as a message starting `Reply to your ask <id> from <name>` (starting a turn when idle, or arriving after the current tool call when busy). Refusals and recipient exits arrive as failed-ask messages starting `Your ask <id> to <name> failed`. Saved sessions that close (anything other than `--no-session`) count as away rather than ended, so their asks stay pending until they reopen.

Pending asks follow these persistence and capacity rules:

- Use `pending` to view waiting asks and `cancel` (`askId`) to cancel one. Replies arriving after cancellation still appear once, marked late.
- Restarting either session preserves open asks and delivers each reply once (holding replies for closed askers with `Reply delivered (held for <asker> until it is back)`).
- Asks waiting on a session that stays away for more than seven days, or ends permanently, are dropped. Forked sessions do not inherit their parent's asks.
- Each closed recipient holds at most 1,000 waiting asks; asks beyond that fail immediately with `Session "<name>" went away and its queue of asks waiting for its return is full (limit 1000); this ask was not kept`. Existing asks and held replies are never evicted.
- Only the asked recipient can answer an ask; messages naming the ask from another session arrive as ordinary messages.
- Up to `maxPendingAsks` asks (default `6`, shared with blocking `supervisor` requests) can wait inline concurrently; further asks still send and deliver their replies as messages.

An inbound ask stays in `pending` until you reply to it or close it with `intercom({ action: "cancel", replyTo })`. It also closes automatically when no reply can reach the asker. For example, the asker was one of your subagents and ended, or the broker rejects the route.

**Subagents and terminal children.** Single-target `send` and `ask` calls from `intercom` to completed or failed subagents queue immediately and resume the subagent through its launching session. Calls to paused or quit subagents queue without resuming until the launching session continues them. Only these cases reject asks immediately:

- Permanently cancelled (`killed`) subagents.
- Pattern sends, and calls after the wake chain limit.
- A live non-interactive child whose host marks it terminal (`replyCapability: "terminal"` in session metadata).

The terminal refusal names the subagent, and when it finished, if the broker saw it end. It tells where its result goes. It gives the call that its launching session can make to continue it, with the Intercom name of the subagent as `id`. For example: `Subagent "subagent-scout-ab12cd34-2" finished at 2026-12-06T12:00:00.000Z and can't reply in this mode. Its result reaches the session that launched it as its completion notice; to ask it more, call subagent({ action: "resume", id: "subagent-scout-ab12cd34-2", message: "<your message>" }) from that session.` In-flight pending asks fail explicitly if the recipient stops permanently before replying. Live interactive idle sessions remain askable.

**`supervisor`** allows one blocking `need_decision` or `interview_request` wait for each subagent at a time. It can exist with ordinary peer asks, and shares the `maxPendingAsks` capacity. These rules apply to `message`:

- Only `progress_update` always needs `message`.
- `need_decision` allows you to omit `message`. Then it sends an empty question. For this reason, always give a clear question.
- `interview_request` needs `interview`, with an optional `message`.

A second concurrent blocking supervisor wait fails with `Already waiting for a supervisor reply`. Blocking waits time out after 10 minutes. When a blocking request is claimed, only one case uses the terminal `[TASK_CONTEXT]` fresh-child handoff. This is a direct single-child launch in an embedded SDK session without background task management.

**`reply`** targets the incoming Intercom message that triggered the current turn, or falls back to the single unresolved inbound ask. When multiple asks are pending, pass `to` or the exact `replyTo` message ID (required when one sender has multiple open asks). Each ask's card names that ID as `Pending ask ID`, and `pending` lists them all. Explicit `to` and `replyTo` selectors override the active turn, must match each other if both are provided, and fail without fallback when unknown or stale.

### Attachments

`send`, `ask`, and `reply` accept `attachments`: an array of `{ type, name, content, language? }` objects where `type` is `"file"`, `"snippet"`, or `"context"`. Attachment content appears inside the recipient's model-visible message body. In an embedded SDK session without background task management, a claimed direct single-child handoff preserves the same ordered attachments verbatim. Attachments are not exposed in the `Alt+M` compose overlay.

### Message size limits

Message text is capped at **1 MiB** (UTF-8 bytes), and text plus all attachment names, languages, and content is capped at **8 MiB**. Larger messages are refused without sending:

- Text over 1 MiB: `Intercom message text is <n> bytes, over the limit of 1048576 bytes (1 MiB); the message was not sent`
- Total over 8 MiB: `Intercom message text and attachments total <n> bytes, over the limit of 8388608 bytes (8 MiB); the message was not sent`

For larger payloads, write a file and send its path.

A received message can have text and attachments larger than **50 KiB** (51,200 UTF-8 bytes). Then Atomic saves it to a file in the session directory of the recipient, or in a temporary directory when the session is not saved. The full message does not go into context. The chat card displays a preview and the file path, matching oversized tool output.

## Configuration {#configuration}

Create `~/.atomic/agent/intercom/config.json` (or under `ATOMIC_CODING_AGENT_DIR`, falling back to `PI_CODING_AGENT_DIR`; when `ATOMIC_CODING_AGENT_DIR` is unset, Atomic falls back to `~/.pi/agent/intercom/config.json` if the Atomic file is absent).

The following example shows the default configuration values:

```json
{
  "brokerStartupTimeoutMs": 30000,
  "confirmSend": false,
  "maxPendingAsks": 6,
  "replyHint": true,
  "status": "researching",
  "group": "default",
  "joinAtStartup": true
}
```

The following table lists all nine recognized settings in `config.json`:

| Setting | Default | Description |
| --- | --- | --- |
| `brokerStartupTimeoutMs` | `30000` | Integer from `1000` to `2147483647`. Milliseconds a spawn attempt waits for a newly started broker to answer on its socket. Sessions also wait this long for the broker's routing state (at least 5 seconds) and registration (at least 10 seconds). Raising it also lengthens how long an unresponsive broker holds up a connection before failing. |
| `confirmSend` | `false` | If true, shows a confirmation dialog before single or broadcast non-reply sends in interactive sessions with a UI. If false, sends without prompting. |
| `maxPendingAsks` | `6` | Integer `>= 1`. Maximum concurrent blocking reply waits per session (shared by `ask` and `supervisor`); further asks still send and deliver replies as messages. |
| `replyHint` | `true` | If true, the text the model reads for an incoming ask includes the `intercom({ action: "reply", ... })` hint and the ask's `Pending ask ID`. If false, that text omits both. Either way, the ask's card in the chat shows its reply line, and its ask ID when you expand it. |
| `status` | None | Optional custom string suffix appended after automatic lifecycle status (for example `thinking · researching`). |
| `group` | `"default"`, or project group with multi-node routing | Default home Intercom group (see [Groups](#groups)). An empty string `""` falls through to the project group or `"default"`. Overridden by `ATOMIC_INTERCOM_GROUP` / `PI_INTERCOM_GROUP`, SDK host `intercom` policy, and subagent group injection. |
| `joinAtStartup` | `true` | If true, interactive sessions join Intercom three seconds after startup. If false, they join on first Intercom use. Overridden by `ATOMIC_INTERCOM_JOIN_AT_STARTUP` (`0`/`false` disables, `1`/`true` enables; legacy `PI_INTERCOM_JOIN_AT_STARTUP`). |
| `brokerCommand` | Bundled runtime | Optional non-empty trimmed command overriding the runtime used to spawn the local broker. Leave unset to use Atomic's bundled runtime (`npx` and `tsx` are not required on `PATH`). |
| `brokerArgs` | Bundled runtime | Optional string array of arguments passed to `brokerCommand` before the broker script path. Set together with `brokerCommand` when using a custom runtime. |

For example, to run the local broker with Bun from `PATH` instead of Atomic's bundled runtime, add the following keys to `config.json`:

```json
{
  "brokerCommand": "bun",
  "brokerArgs": []
}
```

Config validation is strict for the nine recognized keys. Atomic ignores unknown extra keys. If `config.json` is invalid JSON, or a recognized key has an invalid type or range, Atomic rejects the full file. It logs an error, and all defaults apply.

Intercom publishes live session status automatically. Sessions register as `idle`. They change to `thinking` while they run, show `tool:<name>` during tool calls, and go back to `idle` on completion. Any configured `status` string is appended rather than replacing lifecycle status. Session rows might also include host-supplied `replyCapability` (`"live"` or `"terminal"`) showing whether a live non-interactive child can answer interactive asks.

## Subagent delivery and wake queues

Intercom tracks released, disconnected, completed, failed, and paused subagents so messages either wake them cleanly or return explicit refusal codes.

### Released subagents {#released-subagents}

A [released subagent](/subagents#released-subagents) stays addressable through its launching session. That session asks the broker to hold sends targeting the subagent's name and IDs and wakes the subagent when a message arrives. Only the launching session owns that hold. If its connection closes, sends wait a maximum of 20 seconds. They fail with `recipient_owner_suspended` until the same Atomic session reconnects and gets the hold back.

A background subagent can wait for an `ask` or a `supervisor` request (`need_decision` or `interview_request`). Atomic can release it while its question stays open, under local and [multi-node routing](/intercom/operations#running-intercom-across-machines). While multi-node routing is starting or unavailable, the subagent stays live instead.

Atomic can release a subagent after Intercom delivers the question or queues a `supervisor` request for an absent parent. Do not send the question again only because the subagent was released. An `ask` to a recipient that is away returns at once with the question queued, so its subagent is not released on it. Released-subagent delivery follows these rules:

- **Reply delivery.** Reply normally using `reply` or `send` with `replyTo`. The reply routes to the launching session, which wakes the subagent with the answer as its tool result.
- **Exactly-once replies.** Each question accepts one reply across all nodes. Later replies to the same question are refused and never queued as ordinary messages. Retries with the same message ID return the first attempt's outcome.
- **When a reply is refused.** A reply fails without reaching the subagent if the launching session disconnected, dropped the hold, or ended, or if the subagent ended or was stopped. If the `ask` of the subagent already yielded before release, Atomic holds the reply or refusal as it holds an ordinary send. It wakes the subagent as a `Reply to your ask` message.
- **Wake pacing and chain limits.** Messages from other sessions, replies included, wake a released subagent within the limits for [finished subagents](#messages-that-resume-a-finished-subagent). These limits are **2** wakes each minute and **6** each **10 minutes**, counted together for released and finished subagents.
  - **Over the rate.** A `send` or `ask` over the limit returns at once with `queued: true`, `target: "released subagent"`, and `timeoutMs`, how long the broker holds the message until the deferred wake goes out. After that, the message is kept as described in **Slow to come back**. The subagent gets the message, in order, when it comes back from its next allowed wake. An `ask` stays open, and its answer arrives later as `Reply to your ask <id> from <name>`.
  - **Slow to come back.** Within the limit, a `send` or `ask` waits while the subagent is woken. It returns `delivered` when the subagent comes back within the hold: 20 seconds, or 2 minutes once the launching session confirms the wake. If the subagent takes longer and its wake went out, the `send` or `ask` returns `queued: true` and `target: "released subagent"` instead of failing. The broker keeps the message, across a restart too, until one of these happens: the subagent registers, the launching session gives it up, or the launching session has been away for 7 days.
  - **If it cannot be delivered.** The sender gets one delivery failure as a message (a failed ask or `Intercom delivery failed`). For example, the subagent's wake could not go out before the hold ran out, its launching session gave it up, or that session was away for 7 days.
  - **Chain limit.** A wake chain past depth **4** is refused. The sender gets `Subagent "NAME" was not woken for this message: WHY. The message was not delivered.`
  - **Broker restarts.** The broker of the launching session keeps these messages with the messages for finished subagents. After a restart, the launching session reserves the subagent again, and the subagent gets the messages in order at its next allowed wake. If the queue store fails to open when the next broker starts, that broker keeps the queue in memory only (see [Across restarts](#across-restarts)), and the sender gets `Intercom restarted before NAME was woken for this message, and the message queued for it was lost, unless it had just reached it.` A reply to the subagent's own `ask` that was held before a broker restart does not wake it after the restart, because the broker no longer knows the replier's wake chain. The subagent gets the reply at its next wake, or its `ask` fails at its deadline. A reply that arrives after the restart wakes it as usual.
  - **Multi-node routing.** The launching session's broker applies these limits, also to sends from other hosts. A send from another host is answered by its own broker, which holds it. Once the subagent's wake has gone out to its launching session, or is deferred over the limit, the sender gets `queued: true` and `target: "released subagent"`. After the wake went out, the answer has no `timeoutMs`, and the send waits for the subagent with no fixed deadline, as long as its launching session comes back within 7 days, also across a restart of that broker. It reaches only the subagent it was queued for, by that subagent's IDs, under the same launching session. If the wake cannot go out, the send fails after the usual hold.
    - If the launching session gives the subagent up, or another session takes its place, the sender gets `Subagent "NAME" this message was queued for no longer waits for it: the session that launched it gave it up, or another session took its place. The message was not delivered.`
    - If the launching session has not been back for 7 days, the sender gets `Subagent "NAME" did not come back for this message: the session that launched it has not been back for 7 days. The message was not delivered; send it again if it is still needed.`
- **Authorized receiver only.** Only the relaunched subagent presenting the launching session's supervisor capability receives held sends. Unrelated sessions registering the same name receive nothing and do not end the hold.
- **Save confirmation.** The launching session confirms the reply after saving it. If it does not confirm within about eight seconds, the replier gets an [uncertain-outcome failure](/intercom/operations#delivery-receipts-and-crash-recovery) and can retry. Reusing a message ID already awaiting confirmation for another reply fails with `message_id_conflict`.
- **How long a question stays open.** A reply route backed by a live launching session stays open until answered or until the question's original deadline expires. A launching session can disconnect, or never reserve the subagent. Then Atomic drops the reply route after the launching session was away for seven days. This is the same as the away-session ask retention.
- **Multi-node and restarts.** Without multi-node routing, the replier and launching session must share a local broker. A broker restart drops local reply routes, and delivers a timeout to the subagent. With multi-node routing on, questions asked of remote peers live in the shared database and survive both session reopens and broker restarts.
- **Capacity limits.**
  - Each local broker keeps a maximum of **10,000** local released-asker reply routes. Shared-database routes do not count. After 10,000, Atomic refuses new routes, and the subagent wakes with a failed-ask message.
  - Restoring and released holds accept a maximum of **256** held sends for each child.
  - They remember a maximum of **4,096** orphaned reservations for disconnected launching sessions. When full, they remove the oldest.

The following table lists the reply and hold refusal `reasonCode` values:

| `reasonCode` | Retryable | When | What to do |
| --- | --- | --- | --- |
| `released_reply_answered` | No | The launching session already accepted another reply to this question, or refused a duplicate handoff after a lost confirmation. | Do not resend this reply. Send a new ordinary message if the subagent needs follow-up. |
| `released_reply_in_flight` | Yes | Another reply to this question is being handed to the launching session. | Wait briefly, then reply again if the question is still unanswered. |
| `route_unavailable` | Yes | The ask's reply route is still being restored or its broker is temporarily unreachable (`details.retryLater: true`). | Try replying again shortly. |
| `message_id_conflict` | No | The message ID is already awaiting confirmation for another reply or was already delivered with a different target or payload. | Send a new reply with a fresh message ID. |
| `recipient_not_restored` | Yes | A send or ask was held while the subagent was restoring or waking, and the hold ended first. | Retry shortly if the subagent is still restoring, or launch a fresh subagent if it did not survive. |
| `recipient_parked` | No | The launching session keeps the subagent parked (paused or quit) and does not wake it automatically for sends. | Ask the launching session to resume the subagent. |
| `recipient_owner_suspended` | Yes | The subagent is released, but its launching session is disconnected or suspended. | Retry after the launching session reconnects. |

### Subagents with no live session {#subagents-with-no-live-session}

When a non-released subagent disconnects or ends, the broker holds sends and asks to its name, Atomic session ID, or Intercom session ID. It holds them for a maximum of 20 seconds. If it reconnects under its launching session's authorization, held messages deliver once in order.

The launching session reports how the run ended. After that, senders in the group of the subagent, and the launching session, get one of these results:

- Automatic resume queueing. See [Messages that resume a finished subagent](#messages-that-resume-a-finished-subagent).
- A delivery refusal that explains why the subagent is gone.

Senders in other groups get `Session not found`. If no owner report arrives in 20 seconds, senders receive a retryable `recipient_disconnected` refusal.

When a delivery is refused, the tool result reports the human-readable reason and guidance. The following table lists the underlying broker `reasonCode` values:

| `reasonCode` | Retryable | When | What to do |
| --- | --- | --- | --- |
| `recipient_completed` | No | The subagent completed and the send did not trigger automatic resume (for example, a pattern send or a wake-chain refusal). | Ask the launching session to run `subagent({ action: "resume", id: "<childId>", message })`. |
| `recipient_failed` | No | The subagent failed and was not queued for resume. | Ask the launching session to run `subagent({ action: "resume", id: "<childId>", message })`. |
| `recipient_stopped` | No | The subagent was paused, quit, or interrupted and was not queued for resume. | Ask the launching session to run `subagent({ action: "resume", id: "<childId>", message })`. |
| `recipient_cancelled` | No | The subagent was permanently cancelled. | Launch a fresh subagent if its work is still needed. |
| `recipient_disconnected` | Yes | The subagent disconnected, did not reconnect within 20 seconds, and no owner report arrived. | Check `subagent({ action: "status" })` in the launching session, or retry shortly. |
| `recipient_owner_suspended` | Yes | The subagent is released, but its launching session is disconnected or suspended. | Retry after the launching session reconnects. |
| `recipient_not_restored` | Yes | The hold ended while the subagent was being restored or woken. | Retry shortly, or launch a fresh subagent if it did not survive. |
| `recipient_parked` | No | The launching session parked the subagent (paused or quit) and does not auto-wake it. | Ask the launching session to resume the subagent. |

### Messages that resume a finished subagent {#messages-that-resume-a-finished-subagent}

A single-target `send` or `ask` from the `intercom` tool to a subagent by name or ID wakes a completed or failed subagent automatically. The following table shows how each subagent state behaves:

| Subagent state | Immediate tool result | What happens next |
| --- | --- | --- |
| Completed or failed | Returns at once with `queued: true` and `target: "resuming subagent"`. | The launching session resumes the subagent in its own session (same model, tools, and agent) and delivers your message as its next prompt. |
| Live subagent paused mid-turn (`Esc`) | Returns at once with `queued: true` and `target: "paused subagent (saved)"`. | Held by the live subagent itself and delivered when continued. |
| Stopped/paused or quit (or interrupted with its parent) | Returns at once with `queued: true` and `target: "paused subagent"`. | Held by the broker without auto-resuming. Delivered after the continuation prompt when the launching session resumes it. |
| Permanently cancelled or gone | Refused immediately (`recipient_cancelled`). | Nothing is queued. |

An Intercom message does not transfer the task. The owning chat keeps the completion notice, `/tasks` entry, budget, and `pause` and `quit` controls. Its transcript records who sent the message. An `ask` stays open and delivers its answer later as `Reply to your ask <id> from <name>`.

To receive the next run's updates in your own chat, [resume with the exact child ID](/subagents#resume-a-subagent-in-another-chat).

If a queued message can no longer be delivered, the sender receives one delivery failure (a failed ask or `Intercom delivery failed`). These are common causes:

- The subagent was cancelled.
- The launching session declined or missed the 20-second wake reply window.
- The resumed subagent failed to start in one hour.
- The launching session ended, or was away for seven consecutive days.

Messages for paused subagents have no wait limit while the launching session stays connected. Senders outside the subagent's group still receive `Session not found`.

#### Across restarts {#across-restarts}

Atomic saves queued messages for finished or paused subagents before the broker reports `queued`. Locally, it saves them in `ended-child-queue.sqlite` (owner-only, in the Intercom directory). When [multi-node routing](/intercom/operations#running-intercom-across-machines) is on, it saves them in the [shared database](/storage#sharing-storage-across-hosts) under the configured `prefix`.

After a broker restart, crash, or reboot, the next broker restores queued messages in order:

- When the launching session reconnects and reports the subagent, completed or failed subagents resume one time for their queued messages. Paused or quit subagents continue to wait until you continue them.
- A restored message can have no recorded wake-chain evidence, for example when an older broker queued it before an upgrade. It stays queued, and delivers when the subagent registers after an owner-authorized resume. It does not cause an automatic wake by itself.
- The broker waits a maximum of seven consecutive days while the launching session is away. A reconnect resets that 7-day counter. Connected launching sessions have no wait limit.
- A message that the broker gave to the subagent immediately before a broker crash is delivered again on reconnect. It does not cause a duplicate resume. Atomic ignores a copy that is already saved.
- A sender retrying the same message ID after a disconnect receives `queued` again without duplicating the stored message.

The queue store can fail to open at startup. Locally, this occurs after two seconds. With a shared database, it occurs after a maximum of five seconds of wait. Then the broker falls back to memory. If a queued message was lost, it tells senders after a restart. Switching `storage` between local and shared also discards old unconsumed queues rather than redelivering messages already reported lost.

A write blocked by another process's lock for five seconds fails immediately. Local disk space is reclaimed automatically after the queue empties; shared databases reclaim deleted rows through their own maintenance, such as PostgreSQL autovacuum.

Wake, deduplication, and queue limits:

- **Wake pacing and chain limits.**
  - Resumes that messages cause have a rate limit for each subagent: **2** immediate wakes each **1 minute**, and **6** each **10 minutes**. The broker remembers a maximum of **4,096** children.
  - A subagent can already have a wake pending, or reach one of the rolling windows. Then arriving messages in queue capacity are not refused for the wake rate. They stay queued in arrival order, and join the next combined wake when the window opens.
  - A wake chain still refuses after depth **4**, and returns the ended refusal of the subagent with the reason. As a result, subagents cannot wake each other indefinitely.
- **Queue capacity.** Up to **256 messages** and **32 MiB** per subagent, **256 MiB** across one broker, and a **1,088 MiB** local-file cap. Queued messages are never dropped to make room; new messages past a cap are refused until space frees up.
- **Delivered-message cache.** `delivered-messages.sqlite` tracks up to **10,000** entries and **64 MiB** for cross-restart deduplication.
- **Scope.** Pattern sends (`subagents:*`, `name-*`), replies, and older clients never wake an ended subagent. Under [multi-node routing](/intercom/operations#running-intercom-across-machines), only senders on the launching session's broker trigger this wake queue; senders on other hosts use the [offline-session queue](/intercom/operations#offline-sessions).

## Programmatic and SDK reference

Call Intercom from codemode scripts, enforce reach policies in embedded SDK sessions, and branch on typed broker or routing errors.

### Call Intercom from codemode scripts {#from-codemode-scripts}

[Codemode](/codemode) scripts can call `tools.intercom` with `list`, `status`, `pending`, and `send`. Calls run through standard validation and hooks and return structured values. The following table lists the return shape of each script action:

| Action | Resolves to |
| --- | --- |
| `list` (optional `group`) | `{ action, groups, peekGroup?, sessions }` |
| `status` (optional `group`) | `{ action, sessionId, groups, sessions, outboundAsks }` |
| `pending` | `{ action, inbound: [{ messageId, from, fromSessionId, receivedAt, text }], outbound: [{ askId, to, askedAt }] }` |
| `send` | `{ action, target, outcome, messageId?, reason? }` |

Each session object is `{ sessionId, name?, cwd, state, activity?, groups, replyCapability?, self }` (`state` is `"idle"`, `"busy"`, or `"unknown"`). A `send` outcome is `"delivered"`, `"queued"`, `"refused"` (with `reason`), `"unknown"` (do not automatically resend), or `"cancelled"`; refused sends resolve with their outcome rather than throwing.

Script `send` requires an exact target (session name, full session ID, or unique 8-hex prefix) and rejects globs, `*`, `subagents:`, and `replyTo`. Call `supervisor`, `ask`, `reply`, `cancel`, `join`, `leave`, and `groups` directly. Scripts cannot call these actions.

The following script sends a rebase notice to every peer working in an `/api` directory:

```js
const { sessions } = await tools.intercom({ action: "list" });
const workers = sessions.filter(
  (session) => !session.self && session.cwd.endsWith("/api"),
);
return Promise.all(
  workers.map((session) =>
    tools.intercom({
      action: "send",
      to: session.sessionId,
      message: "Rebase on main",
    }),
  ),
);
```

### Reach policies {#reach-policies}

An SDK host can assign a reach policy through [`createAgentSession({ intercom: { group, reachable } })`](/sdk#intercom-group-and-reach) and update `reachable` dynamically with `session.intercom.setReachable(groups)`. To disable Intercom completely in an SDK session, pass `builtins: { intercom: false }` (see [SDK tools](/sdk/reference#tools)). Invalid group names, exceeding policy limits, or calling `setReachable()` on a session created without an `intercom` policy throw `IntercomPolicyError` from `@bastani/atomic`.

The following example configures a reach policy, updates reachable groups, and creates an isolated session without Intercom:

```typescript
import { createAgentSession, IntercomPolicyError } from "@bastani/atomic";

try {
  const { session } = await createAgentSession({
    intercom: { group: "team-api", reachable: ["team-shared"] },
  });
  await session.intercom.setReachable(["team-shared", "team-qa"]);
} catch (error) {
  if (error instanceof IntercomPolicyError) {
    console.error("Invalid Intercom policy:", error.message);
  }
}

// Disable the bundled Intercom package entirely for this session
const isolated = await createAgentSession({
  builtins: { intercom: false },
});
```

Reach policies enforce these rules:

- **Allowed targets.** The session can list, send to, and ask only sessions in these groups:
  - Its home group, and its `reachable` groups.
  - Subgroups under its home group (`<group>/...`), where its subagents run.

  Out-of-policy targets fail with `Target session is outside this session's Intercom reach (...)`, or with `Session not found` for unseen names. Atomic never queues or holds them.
- **Validation limits.** `reachable` accepts at most **1,000** groups (`MAX_INTERCOM_REACHABLE_GROUPS`, exported from `@bastani/atomic`). Group names must be non-empty trimmed strings up to **1,024** characters and cannot be the reserved names `"true"` or `"auto"` (case-insensitively).
- **One-way reach.** Reaching group B does not let group B initiate messages back unless B's own memberships or policy allow it. Replies to asks received by B are always allowed.
- **Group actions.**
  - `groups` lists only home and reachable groups, also empty ones.
  - `join` accepts only those groups.
  - `leave` cannot remove the home group.
  - `list`/`status` peeks stay in reach.
- **Dynamic narrowing.**
  - Narrowing `reachable` automatically leaves removed groups from the next call onward. In-flight sends already accepted by the broker keep their original reach.
  - Atomic checks a send that group reach allowed again when it forwards it. A recipient whose current groups are now outside that reach does not get it. Replies to asks and supervisor sends do not depend on group reach, so this check does not apply to them.
  - Separately, no send reaches a recipient whose registration ended or was replaced while the send was being recorded.
  - Sends with unknown outcomes after a disconnect are never retried under a changed reach.
- **Subagent confinement.** Subagents of a policy-constrained session get a reach policy with their own group as home, and no additional reachable groups. A custom group goes under the home group of the parent. Launching a subagent in a group equal to or parenting one of the parent's `reachable` groups throws `IntercomPolicyError`. The `supervisor` action keeps its authorized route.

The broker enforces reach policies server-side. Sessions with a reach policy need a current broker. If Atomic cannot replace an older broker automatically, the connection fails with a reach-policy unsupported error (`code: "reach_policy_unsupported"`). It fails until you run `atomic intercom restart`.

### Broker errors {#broker-errors}

These classes belong to the `IntercomBrokerError` family and are exported from `@bastani/atomic` alongside `isIntercomBrokerError()`, `isIntercomBrokerProtocolError()`, `isIntercomBrokerUpgradeError()`, `isIntercomBrokerStopTimeoutError()`, `isIntercomBrokerSuccessorTimeoutError()`, `isRetryableIntercomBrokerError()`, `serializeIntercomBrokerError()`, and `rehydrateIntercomBrokerError()`.

The following table lists every broker error class:

| Class | `code` | When it happens | Fields | What to do |
| --- | --- | --- | --- | --- |
| `IntercomBrokerProtocolError` | `broker-protocol-unsupported` | The connected older broker does not support the requested feature (such as released-subagent holds or reach policies). | `feature`, `brokerProtocolMin`, `brokerProtocolMax`, `requiredProtocol`, `hint`, `retryable: false` | Run `atomic intercom restart` to replace the broker, then retry. |
| `IntercomBrokerUpgradeError` | `broker-upgrade-failed` | Replacing an older broker failed while stopping it (`phase: "stop"`) or starting its successor (`phase: "start"`). `atomic intercom upgrade` exits with status `1`; active sessions retry on reconnect backoff after the previous broker exits. | `phase`, `previousPid`, `previousProtocolMax`, `hint`, `retryable: true`, `cause` | For `"stop"`, run `atomic intercom restart`. For `"start"`, wait for reconnect or run `atomic intercom restart`. |
| `IntercomBrokerStopTimeoutError` | `broker-stop-timeout` | A broker asked to shut down did not exit before the timeout (1 minute for upgrades, 10 seconds for `atomic intercom restart`). | `phase: "stop"`, `pid`, `timeoutMs`, `elapsedMs`, `hint`, `retryable: true` | Wait for the broker process to exit, or stop it manually, then retry. |
| `IntercomBrokerSuccessorTimeoutError` | `broker-successor-timeout` | The broker retired during session registration and no replacement broker accepted registration before `timeoutMs`. | `phase: "registration"`, `timeoutMs`, `elapsedMs`, `attempts`, `hint`, `retryable: true`, `cause` | Wait for automatic retry or retry registration; inspect `broker.log` if it persists. |

### Routing and project-group errors {#routing-and-project-group-errors}

These classes are exported from `@bastani/atomic` alongside `isProjectGroupError()`, `isIntercomRoutingError()`, `isIntercomRoutingMismatchError()`, `isIntercomRoutingUnavailableError()`, `isIntercomRoutingTimeoutError()`, `isIntercomRoutingChangedError()`, and `isRetryableIntercomRoutingError()`. The `intercom` tool reports the error message and `hint` once with `code` in result details.

The following table lists every routing and project-group error class:

| Class | `code` | When it happens | Fields | What to do |
| --- | --- | --- | --- | --- |
| `ProjectGroupError` | `git-unavailable` or `git-failed` | Multi-node routing tried to derive `project:<path>` inside a Git repository, but `git` is missing or failed. Not retried in the background. | `cwd`, `detail`, `hint` | Install Git, fix the repository error, or set `ATOMIC_INTERCOM_GROUP` to skip the lookup. |
| `IntercomRoutingMismatchError` | `broker-routing-mismatch` | The broker routes across machines while the session joined implicitly as `default` (`reason: "implicit-default-on-remote-broker"`), or the session selected shared storage (`storage`) while the running broker started without it (`reason: "shared-storage-not-on-broker"`). Terminal until session restart. | `reason`, `group`, `hint`, `retryable: false` | Run `atomic intercom restart` (if the broker lacks shared storage), then restart the session or set `ATOMIC_INTERCOM_GROUP`. |
| `IntercomRoutingUnavailableError` | `broker-routing-unavailable` | The broker closed status without answering (`reason: "unsupported"`), sent an unreadable report (`"malformed"`), or is an older broker that could not be replaced while multi-node storage is active. | `reason`, `phase`, `hint`, `retryable: true`, optional `cause` | Run `atomic intercom restart` to replace the broker. |
| `IntercomRoutingTimeoutError` | `broker-routing-timeout` | The broker accepted the routing status check but did not answer within `brokerStartupTimeoutMs` (at least 5 seconds). | `timeoutMs`, `elapsedMs`, `phase`, `hint`, `retryable: true` | Wait for reconnect backoff, or run `atomic intercom restart` if it persists. |
| `IntercomRoutingChangedError` | `broker-routing-changed` | The broker's routing mode changed between the session's status check and registration, so registration was refused. | `expectedAcrossMachines`, `hint`, `retryable: true` | Wait for automatic retry, or run `atomic intercom restart` if it persists. |
