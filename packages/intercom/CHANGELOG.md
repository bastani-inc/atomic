# Changelog

All notable changes to Atomic's Intercom extension, `@bastani/intercom`, are documented in this file.

## [Unreleased]

## [0.12.10] - 2026-12-13

### Breaking Changes

- Subagents now contact their parent through `intercom({ action: "supervisor", reason, ... })` instead of `contact_supervisor`. Call the action directly, not through codemode. It still selects the immediate parent automatically, including across groups. Resuming an older session keeps past calls and replies without advertising the retired tool.

## [0.12.10-alpha.1] - 2026-12-13

### Breaking Changes

- Subagents now contact their parent through `intercom({ action: "supervisor", reason, ... })` instead of `contact_supervisor`. Call the action directly, not through codemode. It still selects the immediate parent automatically, including across groups. Resuming an older session keeps past calls and replies without advertising the retired tool.

## [0.12.3] - 2026-12-11

### Changed

- A busy interactive main session reads an incoming message at its next step, as a busy session without a UI does. It no longer holds the message until it goes idle or for 30 seconds ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
- An `ask` that waits for delivery or for its reply ends its wait when a message for your session arrives. The ask stays pending, and the reply arrives later as a message ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
- A `send` that waits for delivery returns when a message for your session arrives. The send keeps its place in the order of your sends, and a message gives its outcome ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).

## [0.12.3-alpha.2] - 2026-12-10

### Changed

- A busy interactive main session reads an incoming message at its next step, as a busy session without a UI does. It no longer holds the message until it goes idle or for 30 seconds ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
- An `ask` that waits for delivery or for its reply ends its wait when a message for your session arrives. The ask stays pending, and the reply arrives later as a message ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
- A `send` that waits for delivery returns when a message for your session arrives. The send keeps its place in the order of your sends, and a message gives its outcome ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).

## [0.11.0] - 2026-12-08

### Breaking Changes

- If Atomic crashed just before you upgraded, messages queued for ended subagents are reported as lost once. Each sender is told once that its message was lost, and none of those messages is delivered later. After an orderly exit, an upgrade keeps them as before.

### Changed

- Intercom no longer reads `ATOMIC_SUBAGENT_ORCHESTRATOR_TARGET` or `ATOMIC_SUBAGENT_INTERCOM_SESSION_NAME` (or their `PI_` names). Nothing in Atomic has set them since subagents receive their Intercom identity directly, so subagents are unaffected; a session someone starts with them set no longer gets the `contact_supervisor` tool or that session name.
- Behavior change: an Intercom message that reaches a busy session without a UI (`atomic -p`, `atomic --mode json`, or an SDK session) while it isn't waiting on a task is now read at the session's next step, the way task notices reach it, instead of being refused with "Message not accepted: recipient was busy in non-interactive mode". A busy `atomic -p` main session can now read a subagent's question and answer it in the same run. Once a print run has finished its prompts, a message that arrives starts no turn; a saved session records it.
- Behavior change: Intercom messages that arrive while an interactive main session is busy now reach it as one steering batch at its next step, after at most 30 s, the same way task notices do, not only when the session next becomes idle. The session checks its waiting messages every half second. A session that stays busy, for example one answering notices from many subagents, used to save such messages and never show them; in a smoke test with 100 subagents for 20 minutes, 844 of 963 saved progress updates never reached the model ([#7328](https://github.com/bastani-inc/atomic/pull/7328))
- The `contact_supervisor` description says it is a direct tool to call directly, never from a codemode script.

### Fixed

- A resumed session shows the saved messages it had not shown yet in the order they arrived, even if the machine's clock was set back between them. Their order came from the clock time each was saved at, so a message saved after the clock went back was shown first ([#7302](https://github.com/bastani-inc/atomic/pull/7302))
- A subagent's `contact_supervisor` progress update returns within a second instead of waiting, up to about 2 minutes, for a busy supervisor to save it. An answer within that second is reported as before; a later refusal or unknown outcome reaches the subagent as a message that quotes the update ([#7268](https://github.com/bastani-inc/atomic/pull/7268))
- A send, ask, reply, or `contact_supervisor` message that may have reached its recipient is no longer reported as "not delivered". That covers a recipient that didn't confirm saving it in time, and a retry of a message an earlier attempt may have delivered. The tools say `outcome unknown, it may still arrive` and to check with the recipient before sending it again, and their details carry `outcome: "unknown"`. Pattern sends count such recipients as unknown, not refused, and so do scripts. Before, the "not delivered" wording led agents to send the message again, so their recipients got it twice. The broker marks these answers with `outcomeUnknown`, which older clients ignore ([#7237](https://github.com/bastani-inc/atomic/pull/7237))
- The `intercom` tool schema sent to providers no longer carries TypeBox's internal `~optional` key in the `wait` field of `ask` ([#7188](https://github.com/bastani-inc/atomic/issues/7188))
- A parent with several subagents no longer loses some of their messages. When a foreground subagent run claimed a message that arrived while the parent was busy, the message was taken off the parent's queue before its delivery came, so it was saved but never shown, and its sender was told it was sent. This happened in bursts, such as many subagents reporting progress at once. Such a message is now taken off the queue with its delivery ([#7254](https://github.com/bastani-inc/atomic/pull/7254))
- With brokers on several machines sharing storage, a send to a released subagent that came back no longer reaches it before an earlier send from the same sender that was still being held for it. A sender that sends again without waiting for the first answer could have its next send find the subagent back and be delivered at once, and the earlier send handed on after it ([#7152](https://github.com/bastani-inc/atomic/pull/7152))
- With brokers on several machines sharing storage, a send to a released subagent that is coming back no longer reaches it before an earlier send from the same sender that the subagent's own broker still holds for it. The subagent can be reached before its registration finishes and its held sends are handed on; a send from the same sender in that window now waits behind them ([#7146](https://github.com/bastani-inc/atomic/pull/7146))
- With brokers on several machines sharing storage, the sends a sender's broker held for a released subagent are handed to it in the order they were held. When the subagent came back while that broker was checking its held sends, a later held send could be handed on before an earlier one, such as an ask overtaking the message sent just before it ([#7124](https://github.com/bastani-inc/atomic/pull/7124))
- The bundled `intercom` skill's cmux example starts a side-by-side peer session with `cmux new-split right --command 'cd /path/to/repo && atomic'`. The old example sent the command to a surface named `right`, which cmux doesn't accept because `--surface` takes a surface ID ([#7084](https://github.com/bastani-inc/atomic/pull/7084))
- An Intercom broker that was busy past its 5-second idle window no longer retires with a session's connection already waiting, which made that session register again with a new broker. It now decides whether to retire after it has accepted the connections that are waiting.
- A busy session no longer answers its senders "not delivered" for messages it goes on to save. It saved arriving messages one at a time, one session write each, so when its writes were slow (a session busy with 100 or more subagents) the messages queued behind each other. Senders waited up to two minutes and then heard that the recipient did not confirm in time, though it saved the messages a minute later. On one such run, 87 of 880 progress updates ended that way. Messages that arrive while a save is under way are now saved together in the next write, in the order they arrived. A save that fails is tried again, twice, before anything that arrived after it, so a later message is no longer saved and shown ahead of it. If it still fails, the session drops that connection to Intercom and connects again, and the broker sends every message it did not confirm again, in order ([#7235](https://github.com/bastani-inc/atomic/pull/7235))
- A broker on a busy disk no longer stops answering its sessions in two places. The first is when it gives up on its store of messages for subagents that ended. The second is just after it starts, when it hands on the lock it took to start. The broker now writes the store's retired marker, and the lock's new generation, off its own thread. It still decides within its usual wait whether the store keeps those messages, and the next broker still drops what the store held, even if the marker was never written. A store that opens after the broker gave it up, or after a newer broker took over its directory, is closed unused.
- A broker on a busy disk no longer stops answering every session for seconds when its first session registers. It used to write the tables of `away-asks.sqlite` and `delivered-messages.sqlite` on its own thread: about 50 synced disk writes, each waiting for the disk, while no other request was answered. It now writes them on separate threads, one per file, then opens the ready files with no synced write. The first registration waits for the files, and so does anything that reaches the broker after it, in the order the broker receives it. Health checks on a connection with no request waiting are answered meanwhile, and a broker told to stop during the wait turns those registrations away at once, so their clients register with the next broker. If either thread hasn't made its file ready within 30 seconds of its start, the waiting requests go on, and the broker keeps delivery records and away asks in memory until it exits.
- A session's Intercom `send`, `ask`, and `reply` calls reach the broker in the order the session made them. Each call retried a lost connection on its own timer, so after a reconnect a later call could be sent before an earlier one, and a call made while an earlier one waited to retry could go first. A call now waits until every earlier unfinished call has been sent on the current connection; it doesn't wait for their answers, and an `ask` waiting for its reply holds nothing.
- When the broker can't save a message's delivery record, for example on a full disk, a message the same sender sent after it on that connection is no longer delivered first on it. The broker closes that sender's connection without answering the first message, so the client reconnects, and each unanswered send goes again with the same identity. Before, the broker kept the connection open and delivered the later message, and the first one arrived after it when it was sent again.
- A broker handling many sends no longer answers them seconds late or lets them time out. It saved each message's delivery record twice, each time waiting for the disk, before it could take the next send. With 100 sessions sending 100 messages a second on a Linux VM, half the sends took 2-3.6 s and 8-27% timed out. The broker now saves the records of the sends it handles at the same moment together, still waiting for the disk before it forwards a message or answers `delivered`. The same load now answers half the sends within 15 ms, and every send is delivered. A send is checked again as it is forwarded. It isn't written to a recipient whose registration ended or was replaced while its record was saved. A send that the sender's group reach allowed also isn't written to a recipient whose current groups are outside the reach the sender had when the broker accepted it. The sender is told the send was refused. If an earlier attempt may already have reached the recipient, the sender is told the outcome is unknown instead ([#7192](https://github.com/bastani-inc/atomic/pull/7192))
- A message held for a released subagent is no longer lost when another broker takes the sender's broker for gone. That broker dropped the message's held record from the shared store, and the sender's broker, which still held the message, then neither handed it on nor answered its sender, whose send timed out. The sender's broker now hands on or refuses every message it holds, and later messages from the same sender wait behind it. It also hears that the subagent is back as soon as it is, instead of at its next check about 5 seconds later ([#7372](https://github.com/bastani-inc/atomic/pull/7372))
- A message to a released subagent no longer reaches it ahead of earlier messages from the same sender that are still held for it. A send whose sender held earlier sends for the subagent waited only for the first of them. When that one's hold had ended, for example after the subagent's owner restored it under a reservation that took the released one over, the new message went on at once while the later held ones waited, so the subagent got it first. It now waits behind the latest earlier send still held ([#7372](https://github.com/bastani-inc/atomic/pull/7372))
- A message that may already have reached its recipient is now always reported as outcome unknown, never as refused. A message the broker had forwarded, but whose id another send took before the broker recorded the delivery, was reported as an id conflict, so its sender could send it again ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- A reply to a released subagent that is back on the replier's broker is no longer delivered twice when the shared storage database stops answering. If the reply's stored record may already have been written, the broker used to deliver it on its own broker as well, while the record still delivered it to the subagent's owner. Its sender is now told the outcome is unknown, and the reply arrives once, from its record ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- A subagent result whose Intercom send has an unknown outcome no longer reaches its parent twice. The result relay reported it as not delivered, so the parent's run also returned the result inline, while the message could still arrive. It is now reported as sent but not confirmed, as for a send whose connection dropped ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- The `/intercom` compose overlay no longer offers to send a message again when its outcome is unknown. It closes and says the message may still arrive, and to check with the recipient before sending it again ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- `subagent({ action: "resume" })` of a subagent another session launched no longer calls its id unknown when Intercom can't confirm that the message reached it. It says the message may still arrive and resume the subagent, and to check before resuming it again ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- A notice Intercom makes for the session itself is no longer lost when saving it keeps failing. Three notices come from the session, not from a broker: an ask's failure from a broker of an older Atomic, a subagent's late progress-update outcome, and the loss of a message queued for an ended subagent after Intercom restarted. The session saves each arriving message before it shows it, and gave such a notice up after its third failed try, as it does with a broker's message, but no broker sends these again. The notice was never shown, the ask stayed pending for good, and for a lost queued message the session also dropped its connection to Intercom. Such a notice is now shown even when it could not be saved, the ask ends as failed, and the connection stays up ([#7490](https://github.com/bastani-inc/atomic/pull/7490))
- A reply to a released subagent's question gives the broker more time to report its outcome on a busy machine. Its owner has 8 seconds to confirm the reply, and the broker answers once it does or once that wait ends. The replying call used to give up after its own 10-second wait, so a broker slowed by more than 2 seconds answered too late and the call failed with "Send timeout". The broker now tells the call that the owner is confirming, and the call waits for the owner's 8 seconds plus 5 seconds for the answer to arrive.
- When the broker can't save delivery records, messages from one sender still arrive in order for a recipient that doesn't confirm saves. Take a message that a session sends again on a new connection while the broker is still saving its earlier attempt's record. The broker answered it "outcome unknown" right away and kept the connection open. If that save then failed, the broker could forward a message that the session sent after it on the new connection first, and the first message arrived after it when its call sent it again. The broker now answers only once the save ends. If the save failed, the broker tells the first message's call that the outcome is unknown and also closes that connection, so the later message, still unanswered, goes again after it.
- A busy session no longer stalls for half a second at a time while it takes in Intercom messages. For each arriving message it read its whole session to see which messages it already showed, so a batch of messages saved together read a long session once per message. It now checks nothing while the session hasn't changed, and only the entries added since its last check when it has ([#7386](https://github.com/bastani-inc/atomic/pull/7386)).
- An `atomic -p` run whose own subagent asks it something as the run ends no longer exits about eight seconds late. A session that starts to quit now tells the broker at once, so a sender on the same broker waiting for it to confirm a message hears the uncertain outcome right away instead of after the full wait, while the quitting session keeps its connection for its shutdown work.
- Intercom's broker and its tools no longer crash on Node 24.21 to 24.23 when they read a pid, lock, announcement or settings file that another process is rewriting at that moment: they read such files as bytes and decode them.
- A sender no longer waits the full eight seconds for a recipient on the same broker that exits cleanly before it confirms saving the message: it hears the uncertain outcome as soon as the recipient leaves. The eight-second wait remains for a recipient whose connection drops without exiting, such as a crash, and for a message delivered through another broker with multi-node routing.
- Restoring-recipient and ended-child requests (`mark_ended_children` and siblings) stay pending during the timeout health check so a delayed broker acknowledgement that arrives before the health check completes still settles the request ([#7830](https://github.com/bastani-inc/atomic/pull/7830)).
- On Linux and macOS, Intercom starts when the agent directory, `$XDG_RUNTIME_DIR` and the temp directory are all too deep for a Unix socket path, as on a pool runner: the broker's socket moves to an owner-only `/tmp/atomic-intercom-<uid>` directory. Before, the broker refused to start, and a subagent's first delegation failed. When no path fits, the error names every path, the limit, and the runtime and temp directories it tried ([#7499](https://github.com/bastani-inc/atomic/pull/7499))
- On Linux and macOS, Intercom starts cleanly when a long agent directory falls back to a short Unix socket path and `XDG_RUNTIME_DIR` or `TMPDIR` is relative, blank, or points to a non-sticky group-writable, missing, or read-only temp directory (such as a scratch folder created under Ubuntu's default `0002` umask): relative and blank values are ignored, and unusable custom temp folders fall back to an owner-only `/tmp/atomic-intercom-<uid>` directory without touching the unusable folder. Relocated socket paths resolve aliases such as `/tmp` to `/private/tmp` on macOS, validate every ancestor directory along the resolved path for ownership and sticky-bit safety on both creation and `broker.sock.path` reuse, and still fail closed with actionable recovery instructions on explicit `XDG_RUNTIME_DIR` failures or tampered socket directories.
- Subagents starting against a local Intercom broker with no held startup deliveries no longer send a `list` request across all active sessions before their first model turn. The broker reports whether post-registration deliveries are pending on the `registered` frame and provides a lightweight `barrier` frame when synchronization is needed, falling back to `listSessions` on older brokers ([#7133](https://github.com/bastani-inc/atomic/issues/7133))
- An `ask` to a subagent whose run ended, in a session that can't wake it for one (such as a subagent of an `atomic -p` run), now says when the subagent finished, when the broker saw it end, that its result reaches the session that launched it as its completion notice, and the call that session can make to ask it more: `subagent({ action: "resume", id, message })`, with the subagent's Intercom name as `id`. It used to say only `Target noninteractive child is terminal and cannot reply; launch a fresh child with explicit context` ([#7310](https://github.com/bastani-inc/atomic/pull/7310))
- On Windows, the broker's machine-identity commands still start in a local folder such as `C:\Windows` when the broker runs in a network share folder that stops answering and the broker itself was busy while it checked folders. Before, such a command could start in the share's folder.
- The broker writes `broker.pid`, its start announcement, and the record and marker of the store it keeps for subagents that ended under a name of their own and renames each into place, so another process reading one at that moment finds the old file or the new one, never an empty or half-written file. On Windows, when another program keeps a file open past the rename's retries, the file is written in place as before.
- A broker on a busy disk no longer stops answering every session each time it saves delivery records. It used to sync `delivered-messages.sqlite` on its own thread once for every moment it handled sends, so under disk load each sync held every request for as long as the disk took. The sync now runs on a separate thread. Each message still waits until its record is synced before it is forwarded or answered `delivered`. In a test of 20 sends spread over a second, the broker's own thread made 2 synced writes instead of 42. If a sync fails, the broker treats the records as unreliable. It refuses to forward or confirm anything from them rather than answer from a record that may not be on the disk.
- The broker's lock owner checks read `/proc` without Node's UTF-8 fast path, which Node 24.21 to 24.23 can crash on when a read comes back short ([#7878](https://github.com/bastani-inc/atomic/pull/7878))
- Multi-node Intercom brokers now verify and read their durable away-ask store, drain persisted local shared-route settlements, and durably fence (`publishing = 1`) and publish all locally stored away-ask routes before retiring a crashed predecessor's membership lease or acquiring their own lease, preventing permanent reply refusals during slow-store restarts or unread local store fallbacks and blocking concurrent local restoration or answers while transfer is in flight or uncertain.
- Local replies whose open ask lives in shared storage now deliver directly through the existing shared route instead of transferring ownership back to local memory before settlement; restored-route withdrawals are generation-fenced against the shared row's monotonic `"order"` so a stale or delayed withdrawal can never delete a newer republication of the same still-open ask.
- While away-route publication or retry is in flight, brokers advertise `unpublishedAwayRoutes` on their membership lease (serialized independently of periodic lease renewals), recheck eligible reply routes within the remaining reply budget before any permanent refusal, and retry failed publications and settlements with bounded exponential backoff so transient database errors return retryable `route_unavailable` without authorizing replies on incomplete evidence.
- When a multi-node Intercom broker shuts down while a reconnecting session is claiming its preferred session id or settling an unanswered id claim, the broker now refuses the connection with `broker_retiring` and flushes the refusal before exiting instead of closing the socket silently or registering after shutdown. Clients also treat an unanswered connection close while the broker is draining shutdown as retryable onto the replacement broker instead of failing with `IntercomRoutingUnavailableError`.
- Intercom no longer refuses messages to a finished subagent when it hits its automatic resume rate limit (6 resumes in 10 minutes, or a burst of 2 in 1 minute). Arriving messages now stay queued in arrival order and join one coalesced wake as soon as the rolling window opens, while mutual subagent wake chains still stop at depth 4 (persisting each queued message's admission-time chain depth across deferral and broker restarts; legacy restored messages without recorded chain evidence stay queued for an owner-authorized resume without starting an automatic wake on their own). If a resumed subagent's restore hold ends without registering or the broker restarts after the launching session accepted a wake, reporting the subagent ended triggers a fresh coalesced wake so every queued message delivers once in order instead of stalling until timeout, while duplicate ended reports on reconnect preserve an active wake.
- Upgrading shared Intercom storage now evaluates legacy routes in a single pass over the outbox instead of scanning per route, settles routes left held by an earlier release once the outbox claim staleness bound passes (so new replies get a final refusal instead of retrying indefinitely), and serializes moving a released subagent's open asks against concurrent released-ask writes on PostgreSQL.
- Multi-node Intercom: an ask now gets one answer when brokers share storage. A second reply sent while the first is still on its way is refused as retryable, a reply sent from the asker's own broker can no longer race a reply from another broker, and an ask whose recipient ends gets either its reply or its failure, never both. A broker that stops in the middle of delivering a reply no longer leaves its ask stuck.
- Multi-node Intercom: a reply to an ask that was already answered is refused across brokers for 8 days, instead of arriving as a second answer.
- Upgrading shared Intercom storage: the first upgraded broker moves open asks to a new table, and brokers of earlier releases can no longer use that storage for multi-node messages, leases or asks; they report that every broker sharing the storage must be upgraded. Upgrade every broker that shares the storage to the same version. With a PostgreSQL runtime role that cannot change the schema, run `atomic storage migrate` as the owner role first.

### Security

- When a session can't take an arriving `ask`, its sender now reads a fixed reason, `Recipient could not admit intercom ask: the recipient could not take the message` (`Subagent could not admit intercom ask: …` from a subagent), instead of the session's own error text, which could name local files or host state. The failure reply goes out only on the connection the ask arrived on, and only while the session that received it is still running.

## [0.11.0-alpha.2] - 2026-12-07

### Breaking Changes

- If Atomic crashed just before you upgraded, messages queued for ended subagents are reported as lost once. Each sender is told once that its message was lost, and none of those messages is delivered later. After an orderly exit, an upgrade keeps them as before.

### Changed

- Behavior change: an Intercom message that reaches a busy session without a UI (`atomic -p`, `atomic --mode json`, or an SDK session) while it isn't waiting on a task is now read at the session's next step, the way task notices reach it, instead of being refused with "Message not accepted: recipient was busy in non-interactive mode". A busy `atomic -p` main session can now read a subagent's question and answer it in the same run. Once a print run has finished its prompts, a message that arrives starts no turn; a saved session records it.

### Fixed

- A broker on a busy disk no longer stops answering its sessions in two places. The first is when it gives up on its store of messages for subagents that ended. The second is just after it starts, when it hands on the lock it took to start. The broker now writes the store's retired marker, and the lock's new generation, off its own thread. It still decides within its usual wait whether the store keeps those messages, and the next broker still drops what the store held, even if the marker was never written. A store that opens after the broker gave it up, or after a newer broker took over its directory, is closed unused.
- A broker on a busy disk no longer stops answering every session for seconds when its first session registers. It used to write the tables of `away-asks.sqlite` and `delivered-messages.sqlite` on its own thread: about 50 synced disk writes, each waiting for the disk, while no other request was answered. It now writes them on separate threads, one per file, then opens the ready files with no synced write. The first registration waits for the files, and so does anything that reaches the broker after it, in the order the broker receives it. Health checks on a connection with no request waiting are answered meanwhile, and a broker told to stop during the wait turns those registrations away at once, so their clients register with the next broker. If either thread hasn't made its file ready within 30 seconds of its start, the waiting requests go on, and the broker keeps delivery records and away asks in memory until it exits.
- On Linux and macOS, Intercom starts cleanly when a long agent directory falls back to a short Unix socket path and `XDG_RUNTIME_DIR` or `TMPDIR` is relative, blank, or points to a non-sticky group-writable, missing, or read-only temp directory (such as a scratch folder created under Ubuntu's default `0002` umask): relative and blank values are ignored, and unusable custom temp folders fall back to an owner-only `/tmp/atomic-intercom-<uid>` directory without touching the unusable folder. Relocated socket paths resolve aliases such as `/tmp` to `/private/tmp` on macOS, validate every ancestor directory along the resolved path for ownership and sticky-bit safety on both creation and `broker.sock.path` reuse, and still fail closed with actionable recovery instructions on explicit `XDG_RUNTIME_DIR` failures or tampered socket directories.
- On Windows, the broker's machine-identity commands still start in a local folder such as `C:\Windows` when the broker runs in a network share folder that stops answering and the broker itself was busy while it checked folders. Before, such a command could start in the share's folder.

### Security

- When a session can't take an arriving `ask`, its sender now reads a fixed reason, `Recipient could not admit intercom ask: the recipient could not take the message` (`Subagent could not admit intercom ask: …` from a subagent), instead of the session's own error text, which could name local files or host state. The failure reply goes out only on the connection the ask arrived on, and only while the session that received it is still running.

## [0.11.0-alpha.1] - 2026-12-07

### Changed

- Intercom no longer reads `ATOMIC_SUBAGENT_ORCHESTRATOR_TARGET` or `ATOMIC_SUBAGENT_INTERCOM_SESSION_NAME` (or their `PI_` names). Nothing in Atomic has set them since subagents receive their Intercom identity directly, so subagents are unaffected; a session someone starts with them set no longer gets the `contact_supervisor` tool or that session name.
- Behavior change: Intercom messages that arrive while an interactive main session is busy now reach it as one steering batch at its next step, after at most 30 s, the same way task notices do, not only when the session next becomes idle. The session checks its waiting messages every half second. A session that stays busy, for example one answering notices from many subagents, used to save such messages and never show them; in a smoke test with 100 subagents for 20 minutes, 844 of 963 saved progress updates never reached the model ([#7328](https://github.com/bastani-inc/atomic/pull/7328))

### Fixed

- A resumed session shows the saved messages it had not shown yet in the order they arrived, even if the machine's clock was set back between them. Their order came from the clock time each was saved at, so a message saved after the clock went back was shown first ([#7302](https://github.com/bastani-inc/atomic/pull/7302))
- A subagent's `contact_supervisor` progress update returns within a second instead of waiting, up to about 2 minutes, for a busy supervisor to save it. An answer within that second is reported as before; a later refusal or unknown outcome reaches the subagent as a message that quotes the update ([#7268](https://github.com/bastani-inc/atomic/pull/7268))
- A send, ask, reply, or `contact_supervisor` message that may have reached its recipient is no longer reported as "not delivered". That covers a recipient that didn't confirm saving it in time, and a retry of a message an earlier attempt may have delivered. The tools say `outcome unknown, it may still arrive` and to check with the recipient before sending it again, and their details carry `outcome: "unknown"`. Pattern sends count such recipients as unknown, not refused, and so do scripts. Before, the "not delivered" wording led agents to send the message again, so their recipients got it twice. The broker marks these answers with `outcomeUnknown`, which older clients ignore ([#7237](https://github.com/bastani-inc/atomic/pull/7237))
- The `intercom` tool schema sent to providers no longer carries TypeBox's internal `~optional` key in the `wait` field of `ask` ([#7188](https://github.com/bastani-inc/atomic/issues/7188))
- A parent with several subagents no longer loses some of their messages. When a foreground subagent run claimed a message that arrived while the parent was busy, the message was taken off the parent's queue before its delivery came, so it was saved but never shown, and its sender was told it was sent. This happened in bursts, such as many subagents reporting progress at once. Such a message is now taken off the queue with its delivery ([#7254](https://github.com/bastani-inc/atomic/pull/7254))
- With brokers on several machines sharing storage, a send to a released subagent that came back no longer reaches it before an earlier send from the same sender that was still being held for it. A sender that sends again without waiting for the first answer could have its next send find the subagent back and be delivered at once, and the earlier send handed on after it ([#7152](https://github.com/bastani-inc/atomic/pull/7152))
- With brokers on several machines sharing storage, a send to a released subagent that is coming back no longer reaches it before an earlier send from the same sender that the subagent's own broker still holds for it. The subagent can be reached before its registration finishes and its held sends are handed on; a send from the same sender in that window now waits behind them ([#7146](https://github.com/bastani-inc/atomic/pull/7146))
- With brokers on several machines sharing storage, the sends a sender's broker held for a released subagent are handed to it in the order they were held. When the subagent came back while that broker was checking its held sends, a later held send could be handed on before an earlier one, such as an ask overtaking the message sent just before it ([#7124](https://github.com/bastani-inc/atomic/pull/7124))
- The bundled `intercom` skill's cmux example starts a side-by-side peer session with `cmux new-split right --command 'cd /path/to/repo && atomic'`. The old example sent the command to a surface named `right`, which cmux doesn't accept because `--surface` takes a surface ID ([#7084](https://github.com/bastani-inc/atomic/pull/7084))
- A busy session no longer answers its senders "not delivered" for messages it goes on to save. It saved arriving messages one at a time, one session write each, so when its writes were slow (a session busy with 100 or more subagents) the messages queued behind each other. Senders waited up to two minutes and then heard that the recipient did not confirm in time, though it saved the messages a minute later. On one such run, 87 of 880 progress updates ended that way. Messages that arrive while a save is under way are now saved together in the next write, in the order they arrived. A save that fails is tried again, twice, before anything that arrived after it, so a later message is no longer saved and shown ahead of it. If it still fails, the session drops that connection to Intercom and connects again, and the broker sends every message it did not confirm again, in order ([#7235](https://github.com/bastani-inc/atomic/pull/7235))
- A session's Intercom `send`, `ask`, and `reply` calls reach the broker in the order the session made them. Each call retried a lost connection on its own timer, so after a reconnect a later call could be sent before an earlier one, and a call made while an earlier one waited to retry could go first. A call now waits until every earlier unfinished call has been sent on the current connection; it doesn't wait for their answers, and an `ask` waiting for its reply holds nothing.
- When the broker can't save a message's delivery record, for example on a full disk, a message the same sender sent after it on that connection is no longer delivered first on it. The broker closes that sender's connection without answering the first message, so the client reconnects, and each unanswered send goes again with the same identity. Before, the broker kept the connection open and delivered the later message, and the first one arrived after it when it was sent again.
- A broker handling many sends no longer answers them seconds late or lets them time out. It saved each message's delivery record twice, each time waiting for the disk, before it could take the next send. With 100 sessions sending 100 messages a second on a Linux VM, half the sends took 2-3.6 s and 8-27% timed out. The broker now saves the records of the sends it handles at the same moment together, still waiting for the disk before it forwards a message or answers `delivered`. The same load now answers half the sends within 15 ms, and every send is delivered. A send is checked again as it is forwarded. It isn't written to a recipient whose registration ended or was replaced while its record was saved. A send that the sender's group reach allowed also isn't written to a recipient whose current groups are outside the reach the sender had when the broker accepted it. The sender is told the send was refused. If an earlier attempt may already have reached the recipient, the sender is told the outcome is unknown instead ([#7192](https://github.com/bastani-inc/atomic/pull/7192))
- A message held for a released subagent is no longer lost when another broker takes the sender's broker for gone. That broker dropped the message's held record from the shared store, and the sender's broker, which still held the message, then neither handed it on nor answered its sender, whose send timed out. The sender's broker now hands on or refuses every message it holds, and later messages from the same sender wait behind it. It also hears that the subagent is back as soon as it is, instead of at its next check about 5 seconds later ([#7372](https://github.com/bastani-inc/atomic/pull/7372))
- A message to a released subagent no longer reaches it ahead of earlier messages from the same sender that are still held for it. A send whose sender held earlier sends for the subagent waited only for the first of them. When that one's hold had ended, for example after the subagent's owner restored it under a reservation that took the released one over, the new message went on at once while the later held ones waited, so the subagent got it first. It now waits behind the latest earlier send still held ([#7372](https://github.com/bastani-inc/atomic/pull/7372))
- A message that may already have reached its recipient is now always reported as outcome unknown, never as refused. A message the broker had forwarded, but whose id another send took before the broker recorded the delivery, was reported as an id conflict, so its sender could send it again ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- A reply to a released subagent that is back on the replier's broker is no longer delivered twice when the shared storage database stops answering. If the reply's stored record may already have been written, the broker used to deliver it on its own broker as well, while the record still delivered it to the subagent's owner. Its sender is now told the outcome is unknown, and the reply arrives once, from its record ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- A subagent result whose Intercom send has an unknown outcome no longer reaches its parent twice. The result relay reported it as not delivered, so the parent's run also returned the result inline, while the message could still arrive. It is now reported as sent but not confirmed, as for a send whose connection dropped ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- The `/intercom` compose overlay no longer offers to send a message again when its outcome is unknown. It closes and says the message may still arrive, and to check with the recipient before sending it again ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- `subagent({ action: "resume" })` of a subagent another session launched no longer calls its id unknown when Intercom can't confirm that the message reached it. It says the message may still arrive and resume the subagent, and to check before resuming it again ([#7487](https://github.com/bastani-inc/atomic/pull/7487))
- A notice Intercom makes for the session itself is no longer lost when saving it keeps failing. Three notices come from the session, not from a broker: an ask's failure from a broker of an older Atomic, a subagent's late progress-update outcome, and the loss of a message queued for an ended subagent after Intercom restarted. The session saves each arriving message before it shows it, and gave such a notice up after its third failed try, as it does with a broker's message, but no broker sends these again. The notice was never shown, the ask stayed pending for good, and for a lost queued message the session also dropped its connection to Intercom. Such a notice is now shown even when it could not be saved, the ask ends as failed, and the connection stays up ([#7490](https://github.com/bastani-inc/atomic/pull/7490))
- A reply to a released subagent's question gives the broker more time to report its outcome on a busy machine. Its owner has 8 seconds to confirm the reply, and the broker answers once it does or once that wait ends. The replying call used to give up after its own 10-second wait, so a broker slowed by more than 2 seconds answered too late and the call failed with "Send timeout". The broker now tells the call that the owner is confirming, and the call waits for the owner's 8 seconds plus 5 seconds for the answer to arrive.
- When the broker can't save delivery records, messages from one sender still arrive in order for a recipient that doesn't confirm saves. Take a message that a session sends again on a new connection while the broker is still saving its earlier attempt's record. The broker answered it "outcome unknown" right away and kept the connection open. If that save then failed, the broker could forward a message that the session sent after it on the new connection first, and the first message arrived after it when its call sent it again. The broker now answers only once the save ends. If the save failed, the broker tells the first message's call that the outcome is unknown and also closes that connection, so the later message, still unanswered, goes again after it.
- A busy session no longer stalls for half a second at a time while it takes in Intercom messages. For each arriving message it read its whole session to see which messages it already showed, so a batch of messages saved together read a long session once per message. It now checks nothing while the session hasn't changed, and only the entries added since its last check when it has ([#7386](https://github.com/bastani-inc/atomic/pull/7386)).
- On Linux and macOS, Intercom starts when the agent directory, `$XDG_RUNTIME_DIR` and the temp directory are all too deep for a Unix socket path, as on a pool runner: the broker's socket moves to an owner-only `/tmp/atomic-intercom-<uid>` directory. Before, the broker refused to start, and a subagent's first delegation failed. When no path fits, the error names every path, the limit, and the runtime and temp directories it tried ([#7499](https://github.com/bastani-inc/atomic/pull/7499))
- An `ask` to a subagent whose run ended, in a session that can't wake it for one (such as a subagent of an `atomic -p` run), now says when the subagent finished, when the broker saw it end, that its result reaches the session that launched it as its completion notice, and the call that session can make to ask it more: `subagent({ action: "resume", id, message })`, with the subagent's Intercom name as `id`. It used to say only `Target noninteractive child is terminal and cannot reply; launch a fresh child with explicit context` ([#7310](https://github.com/bastani-inc/atomic/pull/7310))

## [0.10.31] - 2026-12-05

### Fixed

- Restoring reservations now supersede, take wake requests, and consume matching rows in batches. Brokers sharing PostgreSQL spend fewer round trips holding the advisory lock, without changing reservation order or wake deduplication ([#7023](https://github.com/bastani-inc/atomic/issues/7023)).

## [0.10.31-alpha.1] - 2026-12-04

### Fixed

- Restoring reservations now supersede, take wake requests, and consume matching rows in batches. Brokers sharing PostgreSQL spend fewer round trips holding the advisory lock, without changing reservation order or wake deduplication ([#7023](https://github.com/bastani-inc/atomic/issues/7023)).

## [0.10.28] - 2026-12-03

### Fixed

- With multi-node routing, a reply or a failed-ask message addressed to a session's Intercom id now reaches only the session that id is bound to, also while a broker is still opening shared routing, for example right after it restarts. A session that registered under an id bound to another session is disconnected and reconnects with a fresh id once the shared state is checked, also on shared storage whose database role cannot record id owners ([#7004](https://github.com/bastani-inc/atomic/pull/7004))

## [0.10.28-alpha.1] - 2026-12-03

### Fixed

- With multi-node routing, a reply or a failed-ask message addressed to a session's Intercom id now reaches only the session that id is bound to, also while a broker is still opening shared routing, for example right after it restarts. A session that registered under an id bound to another session is disconnected and reconnects with a fresh id once the shared state is checked, also on shared storage whose database role cannot record id owners ([#7004](https://github.com/bastani-inc/atomic/pull/7004))

## [0.10.27] - 2026-12-02

### Fixed

- A session's first Intercom use, such as its first `subagent` launch, no longer fails with `broker-routing-timeout`, or with `Connection timeout` as it registers, when the broker is still starting on a busy machine, as when many sessions or microVMs start at once on one host. A broker accepts connections before it has finished starting, and can then take several seconds to report its routing state and to accept the session's registration. A session now waits for each as long as it waits for a broker to start, `brokerStartupTimeoutMs` (30 seconds by default), instead of 5 seconds for the routing state and 10 for the registration, and never less than those. A broker that stays connected without answering still fails with the same error once that time is up: `broker-routing-timeout` with its hint, or `Connection timeout`. `brokerStartupTimeoutMs` now goes up to 2147483647, the longest delay a timer can wait; a larger value is rejected like any other invalid value, and Intercom keeps its defaults ([#6980](https://github.com/bastani-inc/atomic/issues/6980))
- A session that ends, or begins to quit or reload, while it connects to the Intercom broker now stops connecting at once: it sends the broker nothing more and leaves no timer or connection behind. Before, a connect already past its last check could still send its routing check or registration after the session had ended, and a routing check in progress kept its connection and timer until the broker answered or the wait ran out ([#6980](https://github.com/bastani-inc/atomic/issues/6980))
- Pressing Esc on an `intercom` or `contact_supervisor` call that is waiting for the session to connect to the Intercom broker now ends the call at once as `Cancelled`, instead of waiting out the routing check and registration, up to `brokerStartupTimeoutMs` each. The session keeps connecting in the background for its next use. The `/intercom` overlay likewise stops waiting when its session ends ([#6980](https://github.com/bastani-inc/atomic/issues/6980))
- `intercom` rejects an `ask` with a top-level `budgetMs` or `timeout`, which it used to ignore, with an error that says to pass `wait: { budgetMs }` instead, lists the valid actions for an unknown one, including `"wait"`, and names exactly which of `to` or `message` a `send`, `ask` or `reply` is missing. The `contact_supervisor` `message` description says when it is required ([#6971](https://github.com/bastani-inc/atomic/issues/6971))
- An Intercom `config.json` that cannot be read or is invalid is reported once in the interactive chat, naming the setting at fault, instead of on the console; a JSON syntax error is reported without quoting the file ([#6977](https://github.com/bastani-inc/atomic/issues/6977))

## [0.10.27-alpha.1] - 2026-12-02

### Fixed

- A session's first Intercom use, such as its first `subagent` launch, no longer fails with `broker-routing-timeout`, or with `Connection timeout` as it registers, when the broker is still starting on a busy machine, as when many sessions or microVMs start at once on one host. A broker accepts connections before it has finished starting, and can then take several seconds to report its routing state and to accept the session's registration. A session now waits for each as long as it waits for a broker to start, `brokerStartupTimeoutMs` (30 seconds by default), instead of 5 seconds for the routing state and 10 for the registration, and never less than those. A broker that stays connected without answering still fails with the same error once that time is up: `broker-routing-timeout` with its hint, or `Connection timeout`. `brokerStartupTimeoutMs` now goes up to 2147483647, the longest delay a timer can wait; a larger value is rejected like any other invalid value, and Intercom keeps its defaults ([#6980](https://github.com/bastani-inc/atomic/issues/6980))
- A session that ends, or begins to quit or reload, while it connects to the Intercom broker now stops connecting at once: it sends the broker nothing more and leaves no timer or connection behind. Before, a connect already past its last check could still send its routing check or registration after the session had ended, and a routing check in progress kept its connection and timer until the broker answered or the wait ran out ([#6980](https://github.com/bastani-inc/atomic/issues/6980))
- Pressing Esc on an `intercom` or `contact_supervisor` call that is waiting for the session to connect to the Intercom broker now ends the call at once as `Cancelled`, instead of waiting out the routing check and registration, up to `brokerStartupTimeoutMs` each. The session keeps connecting in the background for its next use. The `/intercom` overlay likewise stops waiting when its session ends ([#6980](https://github.com/bastani-inc/atomic/issues/6980))
- `intercom` rejects an `ask` with a top-level `budgetMs` or `timeout`, which it used to ignore, with an error that says to pass `wait: { budgetMs }` instead, lists the valid actions for an unknown one, including `"wait"`, and names exactly which of `to` or `message` a `send`, `ask` or `reply` is missing. The `contact_supervisor` `message` description says when it is required ([#6971](https://github.com/bastani-inc/atomic/issues/6971))
- An Intercom `config.json` that cannot be read or is invalid is reported once in the interactive chat, naming the setting at fault, instead of on the console; a JSON syntax error is reported without quoting the file ([#6977](https://github.com/bastani-inc/atomic/issues/6977))

## [0.10.24] - 2026-11-30

### Fixed

- Anchored all refusal-message pattern branches in Intercom result renderers ([#6936](https://github.com/bastani-inc/atomic/pull/6936)).
- Eliminated filesystem check-then-act races in Intercom broker startup lock and delivered-message cache helpers ([#6935](https://github.com/bastani-inc/atomic/pull/6935)).

## [0.10.24-alpha.1] - 2026-11-30

### Fixed

- Anchored all refusal-message pattern branches in Intercom result renderers ([#6936](https://github.com/bastani-inc/atomic/pull/6936)).
- Eliminated filesystem check-then-act races in Intercom broker startup lock and delivered-message cache helpers ([#6935](https://github.com/bastani-inc/atomic/pull/6935)).

## [0.10.23] - 2026-11-29

### Changed

- Streamlined the bundled `intercom` skill with a progressive-disclosure reference for visible peer-session setup and proactive trigger description ([#6915](https://github.com/bastani-inc/atomic/pull/6915)).

## [0.10.23-alpha.2] - 2026-11-29

### Changed

- Streamlined the bundled `intercom` skill with a progressive-disclosure reference for visible peer-session setup and proactive trigger description ([#6915](https://github.com/bastani-inc/atomic/pull/6915)).

## [0.10.11] - 2026-11-27

### Changed

- With multi-node routing on SQLite, messages that recipients confirm at about the same time are now recorded as delivered together in one batched statement and commit, matching PostgreSQL. A burst of N confirmations sent in the same turn now takes 3 requests to the connection thread with one write lock instead of 3N + 2 (with per-confirmation savepoints), while preserving per-message answers, call-order resolution, and full durability ([#6724](https://github.com/bastani-inc/atomic/pull/6724), [#6716](https://github.com/bastani-inc/atomic/issues/6716)).
- With multi-node routing, a broker now renews all the messages it is delivering in one statement every 10 seconds. It used to renew them one transaction at a time, waiting for each before the next. A broker delivering 20 messages to sessions that are still saving them now makes 1 round trip per renewal instead of 20. A message whose delivery another broker has taken over, or that was settled meanwhile, is still left alone, as before ([#6693](https://github.com/bastani-inc/atomic/pull/6693), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing, a broker now releases all in-flight message claims for a departing session, an unwritten claim tail, or broker shutdown in one durable statement instead of one transaction per message. On PostgreSQL, releasing N claims takes 1 round trip instead of N, keeps rows locked in sequence order, preserves per-sender message order, and restores attempt counts with a floor of 0 for unwritten rows ([#6725](https://github.com/bastani-inc/atomic/pull/6725), [#6713](https://github.com/bastani-inc/atomic/issues/6713)).
- With multi-node routing, a broker now renews all of its membership and presence leases in one update statement per heartbeat, and all of its mirrored restoring reservations in one update statement per heartbeat, instead of one update per lease (plus a separate read for each stale lease) and one transaction per reservation. On PostgreSQL, each batch finishes in 1 round trip, even when some leases or reservations have gone stale. A lease or reservation whose ownership or fencing token another broker has taken over is never extended. In an interleaved PostgreSQL benchmark with 200 brokers renewing 11 leases and 4 restoring reservations each, round trips dropped from 19.05 to 2 per broker tick, updates dropped from 15 to 2, and median broker tick time dropped from 1,254 ms to 102 ms ([#6726](https://github.com/bastani-inc/atomic/pull/6726), [#6714](https://github.com/bastani-inc/atomic/issues/6714)).
- With multi-node routing, a broker that checks for missed messages for all of its sessions now finds which sessions have any in one read of the shared database. Before, it ran a claim for each session. Only sessions with waiting messages get a claim. A broker hosting a session and its 20 subagents used to send 21 statements every 30 seconds, and on each reconnect, when nothing was waiting. It now sends 1. If the read fails, the broker claims for every session as before ([#6690](https://github.com/bastani-inc/atomic/pull/6690), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on PostgreSQL and SQLite, concurrent wake-up bus publishes now batch into a single transaction and notify each distinct target broker once after commit, reducing a burst of N concurrent hints on PostgreSQL from 2N round trips to 2 while still resolving each publish only after its batch commits (or reporting `unavailable` to every publish in the batch if it fails). In an interleaved benchmark of 20 concurrent hints across 4 brokers at 40 ms latency, median time dropped from 245 ms to 81 ms ([#6722](https://github.com/bastani-inc/atomic/pull/6722), [#6715](https://github.com/bastani-inc/atomic/issues/6715)).
- With multi-node routing on PostgreSQL and SQLite, settling a delivered non-reply message now writes the origin broker's outcome wake-up hint atomically in the settlement transaction itself and notifies after commit, reducing settlement plus origin wake-up on PostgreSQL from 4 round trips (1 settlement + 1 publish, or 2+2N for a batch) to 1 round trip without failing the settlement when the hint table is locked (`NOWAIT`). Replies still clear their shared pending-ask route before waking the origin so a follow-up reply cannot race past route clearance. At 40 ms latency, settling and waking the origin dropped from 162 ms to 41 ms for one delivery and from 244 ms to 41 ms for 10 concurrent deliveries ([#6722](https://github.com/bastani-inc/atomic/pull/6722), [#6715](https://github.com/bastani-inc/atomic/issues/6715)).
- On a shared SQLite database, opening the Intercom broker now batches every store's schema setup, missing columns, generated address columns, indexes, counter seeds and schema stamps into a single write transaction with poll-until-done contention avoidance. Opening a new broker database now takes 1 write lock and 10 thread waits instead of 24 locks and 103 waits, and the second open takes 0 locks and 8 waits instead of 1 lock and 12 waits ([#6730](https://github.com/bastani-inc/atomic/pull/6730), [#6709](https://github.com/bastani-inc/atomic/issues/6709)).
- With multi-node routing, one broker at a time now cleans up the shared database, every 5 minutes, instead of every broker every 30 seconds. Cleanup deletes delivered messages and records past their retention, and expires messages left waiting for 7 days. The checks that recover a stopped broker's sessions still run on every broker every 30 seconds, and now read only the sessions and questions they look for instead of whole tables. The cleanup now finds old rows through indexes and deletes them 1,000 at a time. If the broker doing the cleanup stops, another takes over within about 15 minutes, or within 5 minutes when it shuts down normally. In a test with 200 brokers on PostgreSQL, the database ran 24 cleanup statements a minute, counting each broker's check of which broker cleans up, instead of 3,377, read 0 rows by full table scans instead of 194 million a minute, and spent 0.4 seconds on cleanup over 9 minutes instead of 26 minutes. Older brokers on the same database keep cleaning up as before ([#6675](https://github.com/bastani-inc/atomic/pull/6675)).
- On PostgreSQL and SQLite, the table of messages waiting for delivery has smaller indexes. The index brokers use to find a session's waiting messages now covers only undelivered messages, so it stays the size of what is still to deliver: 0.2 MB instead of 22.6 MB in the same test. On PostgreSQL the table also leaves 15% of each page free, so renewing a message's delivery can stay on its page. `atomic storage migrate`, run as the owner role, or a broker opened as the owner, makes these changes. Older brokers keep working with the new indexes ([#6675](https://github.com/bastani-inc/atomic/pull/6675)).
- On PostgreSQL, the lease renewals each broker sends every 10 seconds, for itself, for each of its sessions and for each message it is delivering, no longer wait for the database server to write them to disk. Losing one in a server crash does no harm, because the next renewal repeats it. In a benchmark the server flushed its log about 90% less often for these writes, and each renewal skips a disk flush that takes about 1 to 3 ms on a typical cloud disk. Messages, registrations and every other write still wait for the disk ([#6633](https://github.com/bastani-inc/atomic/pull/6633), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- On PostgreSQL, the short notices that wake another broker when a message arrives for it are now kept in an unlogged table, which the server does not write to its write-ahead log. Each notice writes about 70% less to the log, and its commit no longer waits for a disk flush. A server crash or failover empties the table, which loses only notices: brokers still check for messages every 30 seconds, so every message arrives. New databases get the unlogged table at once. An existing one switches the next time `atomic storage migrate` runs as the owner role. Older Atomic versions keep working with it ([#6639](https://github.com/bastani-inc/atomic/pull/6639), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- On PostgreSQL, recording several delivered messages together now sends the same statement whatever their number, so the server parses and plans it once per connection, and `pg_stat_statements` shows one line for it instead of one per number of messages ([#6644](https://github.com/bastani-inc/atomic/pull/6644), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on PostgreSQL, a wake-up now reaches only the broker it is for. Each broker listens on a channel of its own as well as the shared one, so a wake-up no longer goes to every broker for each to check and drop. With 20 brokers, each wake-up used to reach all 20. Sends to the same broker that arrive together share one wake-up, so with 50 to 200 senders a send caused 0.4 to 0.8 wake-ups on average. Brokers of earlier releases still listen only on the shared channel. A broker still notifies that channel for any broker whose registration does not say it listens on its own, so brokers of both releases wake each other while an upgrade rolls out ([#6655](https://github.com/bastani-inc/atomic/pull/6655)).
- A wake-up for a queued message now names its recipient, and the broker that receives it reads only that recipient's queue instead of the queues of every session it hosts. A wake-up from a broker of an earlier release names no recipient, and still reads every queue ([#6655](https://github.com/bastani-inc/atomic/pull/6655)).
- On PostgreSQL, a send that wakes another broker no longer makes other such sends wait for it. Its commit used to hold a server-wide lock until it was written to disk. A wake-up now takes 2 round trips instead of 4, and a send to a recipient on another broker takes 1 round trip more than a send that wakes no one, instead of 3 ([#6655](https://github.com/bastani-inc/atomic/pull/6655)).
- With multi-node routing on PostgreSQL, a message to a session its sender found offline now takes 1 round trip instead of about 4, and no longer holds up other messages to that session while it waits on the network. It still wakes the broker that has the session, if there is one. When many senders write to one session at once, each of these messages now waits well under a second: in a test with 50 senders and 80 ms latency, the median went from about 23 s to under 1 s. Registering a session or a broker also takes 1 round trip instead of 3 for the registration itself ([#6636](https://github.com/bastani-inc/atomic/pull/6636)).
- Ended-subagent message queues on a shared database no longer block every other writer of that database while a broker retries deleting messages that were already delivered. The retry now only waits for other writes to the same queue ([#6636](https://github.com/bastani-inc/atomic/pull/6636)).
- With multi-node routing on PostgreSQL, messages that recipients confirm at about the same time are now recorded as delivered together, in one transaction that takes 2 round trips, instead of 2 round trips for each message. Each message still gets its own answer, in the order the confirmations arrived, and a message is never recorded as delivered twice. At 80 ms latency, four confirmations took 0.19 s instead of 0.55 s, and no longer opened extra database connections ([#6606](https://github.com/bastani-inc/atomic/pull/6606), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- Intercom brokers that share a database pick up waiting messages faster. On PostgreSQL, taking a session's waiting messages now takes 1 round trip instead of 3, and takes no lock so it does not wait while another process holds the whole database's lock (at 80 ms from the server, about 100 ms instead of about 280 ms). On a SQLite file it takes 2 calls instead of 5 to 9. A check that finds no messages still takes 1 round trip everywhere ([#6610](https://github.com/bastani-inc/atomic/pull/6610), [#6615](https://github.com/bastani-inc/atomic/pull/6615), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on a shared PostgreSQL database, a broker whose tables are up to date checks them with one read instead of a schema transaction per table and column, which took the database's write lock. A broker now starts in 1 to 3 round trips instead of about 100, so brokers that start together no longer wait for each other or for other writers. The schema checks a broker runs after it starts use the same read. At 80 ms latency, opening every store separately takes 1.5 seconds instead of 8.3. A broker that replaces a dropped database connection runs no schema check, so the reconnect takes 0.8 seconds instead of waiting for a busy writer ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6606](https://github.com/bastani-inc/atomic/pull/6606), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing, a broker on PostgreSQL checks the shared database for new messages every 5 seconds instead of every 500 ms while database notifications reach it, because each notification already starts a check. It still checks every 500 ms on SQLite, behind a transaction pooler such as PgBouncer, and while notifications are down. On PostgreSQL, a check that finds messages takes one round trip instead of two and no longer waits behind the broker's other writes. On every database, a send deletes old notices that no broker read at most once every 10 seconds instead of each time. A busy swarm now sends about two thirds fewer transactions to the shared database ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on a shared PostgreSQL database, brokers that register sessions at the same time no longer wait for each other. `atomic storage migrate` adds what this needs. Until it runs, a runtime role without DDL privileges registers sessions as before ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing, the check each broker runs every 30 seconds for recipients of a stopped broker now reads only the sessions whose broker stopped renewing them, instead of every session of every broker. While every broker is running, it reads nothing. With 50 brokers and 1,250 sessions, five rounds read no rows instead of 312,500, and took 47 ms of server time instead of 299 ms ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on PostgreSQL, `atomic storage migrate` sets `fillfactor = 80` on the table where brokers register themselves and their sessions, which leaves 20% free space on each page, so the update a broker makes to keep a registration current is cheaper. In a test with 600 registrations, about 90% of those updates stayed on their page instead of 70 to 76%, and the table was half the size. It applies to pages written afterwards. `VACUUM FULL` or `pg_repack` applies it to existing pages, which is optional. A runtime role without DDL privileges keeps working and leaves the setting to the table's owner ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing, a send to a session on another broker, and a reply to a released subagent's question, now look up only the sessions that the target name could match, instead of every session in the shared database. A send's cost no longer grows with the number of sessions. On PostgreSQL with 66 sessions, a send read 1 row instead of 66. A runtime role without DDL privileges keeps the old lookup until `atomic storage migrate` adds the new indexes ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).

### Fixed

- On PostgreSQL, the post-commit wake-up notifications sent after a message to an offline recipient no longer enter the database's serial call queue as two separate calls. Before, each notification waited behind and blocked unrelated concurrent transactions on the sender's database handle and checked out two pool connections, raising 95th-percentile send-to-delivery latency under 200 concurrent brokers. Both notifications now go out together through `StorageNotifications.send` in one coalesced round trip without blocking other transactions ([#6734](https://github.com/bastani-inc/atomic/pull/6734), [#6712](https://github.com/bastani-inc/atomic/issues/6712)).
- Fixed an Intercom reply or ask-failure outcome whose durable inbox save failed transiently being silently dropped on subsequent redeliveries over the same connection. Unsaved outcomes are now forgotten when saving fails so a redelivery retries saving and confirms receipt once saved, while already-saved outcomes continue to deduplicate and re-confirm ([#6729](https://github.com/bastani-inc/atomic/pull/6729), [#6712](https://github.com/bastani-inc/atomic/issues/6712)).
- With multi-node routing, plain local sends queued behind an active local `requirePendingReply` reply on a responsive shared store no longer overtake that reply when a single contended database write takes longer than 300 ms; hung databases and hung remote replies still unblock plain local sends within 300 ms ([#6736](https://github.com/bastani-inc/atomic/pull/6736), [#6712](https://github.com/bastani-inc/atomic/issues/6712)).
- With multi-node routing, a wake-up notice that no broker reads, because its broker has stopped, is now deleted within 30 seconds while brokers keep sending messages, the time after which the 30-second check for missed messages has covered it. It could stay up to 40 seconds, because the cleanup runs at most every 10 seconds ([#6667](https://github.com/bastani-inc/atomic/pull/6667), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- When a session moved to the machine of a session sending it messages, a new message from that sender could arrive before older messages that were waiting for the session while it was offline or on another machine. It happened when the session's broker took longer than about a third of a second to pick up the waiting messages, which is common on a remote PostgreSQL database, or when the machine the session left had not let go of them yet. A new message now waits until the older ones from the same sender have reached the session, and the sender is told to keep waiting meanwhile. Senders with no older messages waiting are not slowed down ([#6651](https://github.com/bastani-inc/atomic/pull/6651), [#6637](https://github.com/bastani-inc/atomic/issues/6637)).
- With multi-node routing on PostgreSQL, a broker that started before `atomic storage migrate` added the sequence that numbers new session registrations now uses it as soon as it exists, like a broker started afterwards. Before, the two brokers could give two registrations the same number, and lists of sessions then put those two in name order instead of the order they registered in. If someone drops the sequence, registering a session keeps working instead of failing with `relation does not exist`, and the next `atomic storage migrate` creates the sequence again ([#6630](https://github.com/bastani-inc/atomic/pull/6630), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- Intercom calls on a busy shared PostgreSQL database could fail with a lock timeout instead of retrying. A send, a session's registration renewal, a broker taking waiting messages, or a delivery confirmation that waited too long for a lock, or that the database ended to break a deadlock, failed even though nothing had been written. They now try again after a short random wait, up to 5 times, and a send still keeps its place behind the earlier sends to the same session. A send to a session now takes 1 round trip (down from 8) and holds that session's lock only while the database runs it, so sends to a busy session no longer queue behind each other's network round trips. A registration renewal now gives up waiting for a lock after 2 seconds and tries again, so a session no longer goes stale while one renewal waits ([#6626](https://github.com/bastani-inc/atomic/pull/6626)).
- With multi-node routing, a broker's reads of the shared database now see the writes the broker started before them. These reads cover session presences, known sessions and their bindings. Because they go through a separate reader connection, they could miss a presence the broker had just taken or released, or a session it had just recorded. On PostgreSQL, the poll for wake-up hints no longer deletes through the reader connection, which is meant for reads. The poll still takes 1 round trip ([#6632](https://github.com/bastani-inc/atomic/pull/6632)).
- Messages to one session could arrive out of order on PostgreSQL when a broker was slow to renew its hold on an earlier message. Another broker could take over the earlier message while the slow broker delivered a later one. Brokers taking the same session's messages now take turns, so one broker at a time delivers them, in order ([#6610](https://github.com/bastani-inc/atomic/pull/6610), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on a shared PostgreSQL database, brokers no longer wait behind each other's writes to keep their sessions registered. Each registration update now changes only its own row, and each kind of Intercom record locks only its own table. Listing peers and checking who is online read through a separate connection when one is available, so `intercom list` shows sessions on other hosts while writes are busy, instead of none ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on a shared PostgreSQL database, a send now locks only its recipient's queue, so sends to different sessions no longer wait for each other. Sends to one session still arrive in order, and a resent message is still queued once. With 50 brokers sending at once at 80 ms latency, the median send took 0.27 seconds instead of 12 (measured at 3 round trips, before single-round-trip sends reduced it further to 1) ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6626](https://github.com/bastani-inc/atomic/pull/6626), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- On macOS and Linux, Intercom now connects to the broker when a relative agent directory expands to a path too long for a Unix socket. The launcher and the detached broker now use the same fallback socket ([#6585](https://github.com/bastani-inc/atomic/pull/6585)).

## [0.10.11-alpha.4] - 2026-11-27

### Changed

- With multi-node routing on SQLite, messages that recipients confirm at about the same time are now recorded as delivered together in one batched statement and commit, matching PostgreSQL. A burst of N confirmations sent in the same turn now takes 3 requests to the connection thread with one write lock instead of 3N + 2 (with per-confirmation savepoints), while preserving per-message answers, call-order resolution, and full durability ([#6716](https://github.com/bastani-inc/atomic/issues/6716)).
- With multi-node routing, a broker now renews all the messages it is delivering in one statement every 10 seconds. It used to renew them one transaction at a time, waiting for each before the next. A broker delivering 20 messages to sessions that are still saving them now makes 1 round trip per renewal instead of 20. A message whose delivery another broker has taken over, or that was settled meanwhile, is still left alone, as before ([#6693](https://github.com/bastani-inc/atomic/pull/6693), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing, a broker now releases all in-flight message claims for a departing session, an unwritten claim tail, or broker shutdown in one durable statement instead of one transaction per message. On PostgreSQL, releasing N claims takes 1 round trip instead of N, keeps rows locked in sequence order, preserves per-sender message order, and restores attempt counts with a floor of 0 for unwritten rows ([#6713](https://github.com/bastani-inc/atomic/issues/6713)).
- With multi-node routing, a broker now renews all of its membership and presence leases in one update statement per heartbeat, and all of its mirrored restoring reservations in one update statement per heartbeat, instead of one update per lease (plus a separate read for each stale lease) and one transaction per reservation. On PostgreSQL, each batch finishes in 1 round trip, even when some leases or reservations have gone stale. A lease or reservation whose ownership or fencing token another broker has taken over is never extended. In an interleaved PostgreSQL benchmark with 200 brokers renewing 11 leases and 4 restoring reservations each, round trips dropped from 19.05 to 2 per broker tick, updates dropped from 15 to 2, and median broker tick time dropped from 1,254 ms to 102 ms ([#6714](https://github.com/bastani-inc/atomic/issues/6714)).
- With multi-node routing, a broker that checks for missed messages for all of its sessions now finds which sessions have any in one read of the shared database. Before, it ran a claim for each session. Only sessions with waiting messages get a claim. A broker hosting a session and its 20 subagents used to send 21 statements every 30 seconds, and on each reconnect, when nothing was waiting. It now sends 1. If the read fails, the broker claims for every session as before ([#6690](https://github.com/bastani-inc/atomic/pull/6690), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on PostgreSQL and SQLite, concurrent wake-up bus publishes now batch into a single transaction and notify each distinct target broker once after commit, reducing a burst of N concurrent hints on PostgreSQL from 2N round trips to 2 while still resolving each publish only after its batch commits (or reporting `unavailable` to every publish in the batch if it fails). In an interleaved benchmark of 20 concurrent hints across 4 brokers at 40 ms latency, median time dropped from 245 ms to 81 ms ([#6715](https://github.com/bastani-inc/atomic/issues/6715)).
- With multi-node routing on PostgreSQL and SQLite, settling a delivered non-reply message now writes the origin broker's outcome wake-up hint atomically in the settlement transaction itself and notifies after commit, reducing settlement plus origin wake-up on PostgreSQL from 4 round trips (1 settlement + 1 publish, or 2+2N for a batch) to 1 round trip without failing the settlement when the hint table is locked (`NOWAIT`). Replies still clear their shared pending-ask route before waking the origin so a follow-up reply cannot race past route clearance. At 40 ms latency, settling and waking the origin dropped from 162 ms to 41 ms for one delivery and from 244 ms to 41 ms for 10 concurrent deliveries ([#6715](https://github.com/bastani-inc/atomic/issues/6715)).
- On a shared SQLite database, opening the Intercom broker now batches every store's schema setup, missing columns, generated address columns, indexes, counter seeds and schema stamps into a single write transaction with poll-until-done contention avoidance. Opening a new broker database now takes 1 write lock and 10 thread waits instead of 24 locks and 103 waits, and the second open takes 0 locks and 8 waits instead of 1 lock and 12 waits ([#6709](https://github.com/bastani-inc/atomic/issues/6709)).

### Fixed

- On PostgreSQL, the post-commit wake-up notifications sent after a message to an offline recipient no longer enter the database's serial call queue as two separate calls. Before, each notification waited behind and blocked unrelated concurrent transactions on the sender's database handle and checked out two pool connections, raising 95th-percentile send-to-delivery latency under 200 concurrent brokers. Both notifications now go out together through `StorageNotifications.send` in one coalesced round trip without blocking other transactions ([#6712](https://github.com/bastani-inc/atomic/issues/6712)).
- Fixed an Intercom reply or ask-failure outcome whose durable inbox save failed transiently being silently dropped on subsequent redeliveries over the same connection. Unsaved outcomes are now forgotten when saving fails so a redelivery retries saving and confirms receipt once saved, while already-saved outcomes continue to deduplicate and re-confirm ([#6712](https://github.com/bastani-inc/atomic/issues/6712)).
- With multi-node routing, plain local sends queued behind an active local `requirePendingReply` reply on a responsive shared store no longer overtake that reply when a single contended database write takes longer than 300 ms; hung databases and hung remote replies still unblock plain local sends within 300 ms ([#6712](https://github.com/bastani-inc/atomic/issues/6712)).

## [0.10.11-alpha.3] - 2026-11-26

### Changed

- With multi-node routing, one broker at a time now cleans up the shared database, every 5 minutes, instead of every broker every 30 seconds. Cleanup deletes delivered messages and records past their retention, and expires messages left waiting for 7 days. The checks that recover a stopped broker's sessions still run on every broker every 30 seconds, and now read only the sessions and questions they look for instead of whole tables. The cleanup now finds old rows through indexes and deletes them 1,000 at a time. If the broker doing the cleanup stops, another takes over within about 15 minutes, or within 5 minutes when it shuts down normally. In a test with 200 brokers on PostgreSQL, the database ran 24 cleanup statements a minute, counting each broker's check of which broker cleans up, instead of 3,377, read 0 rows by full table scans instead of 194 million a minute, and spent 0.4 seconds on cleanup over 9 minutes instead of 26 minutes. Older brokers on the same database keep cleaning up as before ([#6675](https://github.com/bastani-inc/atomic/pull/6675)).
- On PostgreSQL and SQLite, the table of messages waiting for delivery has smaller indexes. The index brokers use to find a session's waiting messages now covers only undelivered messages, so it stays the size of what is still to deliver: 0.2 MB instead of 22.6 MB in the same test. On PostgreSQL the table also leaves 15% of each page free, so renewing a message's delivery can stay on its page. `atomic storage migrate`, run as the owner role, or a broker opened as the owner, makes these changes. Older brokers keep working with the new indexes ([#6675](https://github.com/bastani-inc/atomic/pull/6675)).
- On PostgreSQL, the lease renewals each broker sends every 10 seconds, for itself, for each of its sessions and for each message it is delivering, no longer wait for the database server to write them to disk. Losing one in a server crash does no harm, because the next renewal repeats it. In a benchmark the server flushed its log about 90% less often for these writes, and each renewal skips a disk flush that takes about 1 to 3 ms on a typical cloud disk. Messages, registrations and every other write still wait for the disk ([#6633](https://github.com/bastani-inc/atomic/pull/6633), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- On PostgreSQL, the short notices that wake another broker when a message arrives for it are now kept in an unlogged table, which the server does not write to its write-ahead log. Each notice writes about 70% less to the log, and its commit no longer waits for a disk flush. A server crash or failover empties the table, which loses only notices: brokers still check for messages every 30 seconds, so every message arrives. New databases get the unlogged table at once. An existing one switches the next time `atomic storage migrate` runs as the owner role. Older Atomic versions keep working with it ([#6639](https://github.com/bastani-inc/atomic/pull/6639), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- On PostgreSQL, recording several delivered messages together now sends the same statement whatever their number, so the server parses and plans it once per connection, and `pg_stat_statements` shows one line for it instead of one per number of messages ([#6644](https://github.com/bastani-inc/atomic/pull/6644), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on PostgreSQL, a wake-up now reaches only the broker it is for. Each broker listens on a channel of its own as well as the shared one, so a wake-up no longer goes to every broker for each to check and drop. With 20 brokers, each wake-up used to reach all 20. Sends to the same broker that arrive together share one wake-up, so with 50 to 200 senders a send caused 0.4 to 0.8 wake-ups on average. Brokers of earlier releases still listen only on the shared channel. A broker still notifies that channel for any broker whose registration does not say it listens on its own, so brokers of both releases wake each other while an upgrade rolls out ([#6655](https://github.com/bastani-inc/atomic/pull/6655)).
- A wake-up for a queued message now names its recipient, and the broker that receives it reads only that recipient's queue instead of the queues of every session it hosts. A wake-up from a broker of an earlier release names no recipient, and still reads every queue ([#6655](https://github.com/bastani-inc/atomic/pull/6655)).
- On PostgreSQL, a send that wakes another broker no longer makes other such sends wait for it. Its commit used to hold a server-wide lock until it was written to disk. A wake-up now takes 2 round trips instead of 4, and a send to a recipient on another broker takes 1 round trip more than a send that wakes no one, instead of 3 ([#6655](https://github.com/bastani-inc/atomic/pull/6655)).
- With multi-node routing on PostgreSQL, a message to a session its sender found offline now takes 1 round trip instead of about 4, and no longer holds up other messages to that session while it waits on the network. It still wakes the broker that has the session, if there is one. When many senders write to one session at once, each of these messages now waits well under a second: in a test with 50 senders and 80 ms latency, the median went from about 23 s to under 1 s. Registering a session or a broker also takes 1 round trip instead of 3 for the registration itself ([#6636](https://github.com/bastani-inc/atomic/pull/6636)).
- Ended-subagent message queues on a shared database no longer block every other writer of that database while a broker retries deleting messages that were already delivered. The retry now only waits for other writes to the same queue ([#6636](https://github.com/bastani-inc/atomic/pull/6636)).

### Fixed

- With multi-node routing, a wake-up notice that no broker reads, because its broker has stopped, is now deleted within 30 seconds while brokers keep sending messages, the time after which the 30-second check for missed messages has covered it. It could stay up to 40 seconds, because the cleanup runs at most every 10 seconds ([#6667](https://github.com/bastani-inc/atomic/pull/6667), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- When a session moved to the machine of a session sending it messages, a new message from that sender could arrive before older messages that were waiting for the session while it was offline or on another machine. It happened when the session's broker took longer than about a third of a second to pick up the waiting messages, which is common on a remote PostgreSQL database, or when the machine the session left had not let go of them yet. A new message now waits until the older ones from the same sender have reached the session, and the sender is told to keep waiting meanwhile. Senders with no older messages waiting are not slowed down ([#6651](https://github.com/bastani-inc/atomic/pull/6651), [#6637](https://github.com/bastani-inc/atomic/issues/6637)).
- With multi-node routing on PostgreSQL, a broker that started before `atomic storage migrate` added the sequence that numbers new session registrations now uses it as soon as it exists, like a broker started afterwards. Before, the two brokers could give two registrations the same number, and lists of sessions then put those two in name order instead of the order they registered in. If someone drops the sequence, registering a session keeps working instead of failing with `relation does not exist`, and the next `atomic storage migrate` creates the sequence again ([#6630](https://github.com/bastani-inc/atomic/pull/6630), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- Intercom calls on a busy shared PostgreSQL database could fail with a lock timeout instead of retrying. A send, a session's registration renewal, a broker taking waiting messages, or a delivery confirmation that waited too long for a lock, or that the database ended to break a deadlock, failed even though nothing had been written. They now try again after a short random wait, up to 5 times, and a send still keeps its place behind the earlier sends to the same session. A send to a session now takes 1 round trip instead of 3 and holds that session's lock only while the database runs it, so sends to a busy session no longer queue behind each other's network round trips. A registration renewal now gives up waiting for a lock after 2 seconds and tries again, so a session no longer goes stale while one renewal waits ([#6626](https://github.com/bastani-inc/atomic/pull/6626)).
- With multi-node routing, a broker's reads of the shared database now see the writes the broker started before them. These reads cover session presences, known sessions and their bindings. Since 0.10.11-alpha.1 they go through a separate reader connection, so they could miss a presence the broker had just taken or released, or a session it had just recorded. On PostgreSQL, the poll for wake-up hints no longer deletes through the reader connection, which is meant for reads. The poll still takes 1 round trip ([#6632](https://github.com/bastani-inc/atomic/pull/6632)).

## [0.10.11-alpha.2] - 2026-11-26

### Changed

- With multi-node routing on PostgreSQL, messages that recipients confirm at about the same time are now recorded as delivered together, in one transaction that takes 2 round trips, instead of 2 round trips for each message. Each message still gets its own answer, in the order the confirmations arrived, and a message is never recorded as delivered twice. At 80 ms latency, four confirmations took 0.19 s instead of 0.55 s, and no longer opened extra database connections ([#6606](https://github.com/bastani-inc/atomic/pull/6606), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- Intercom brokers that share a database pick up waiting messages faster. On PostgreSQL, taking a session's waiting messages now takes 1 round trip instead of 3. On a libSQL server it takes 2 instead of 3, and on a SQLite file 2 calls instead of 5 to 9. A check that finds no messages still takes 1 round trip everywhere. On PostgreSQL it takes no lock, so it does not wait while another process holds the whole database's lock. At 80 ms from the server, taking waiting messages took about 100 ms on PostgreSQL instead of about 280 ms, and 200 to 280 ms on a libSQL server instead of about 320 ms ([#6610](https://github.com/bastani-inc/atomic/pull/6610), [#6615](https://github.com/bastani-inc/atomic/pull/6615), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).

### Fixed

- Messages to one session could arrive out of order on PostgreSQL when a broker was slow to renew its hold on an earlier message. Another broker could take over the earlier message while the slow broker delivered a later one. Brokers taking the same session's messages now take turns, so one broker at a time delivers them, in order ([#6610](https://github.com/bastani-inc/atomic/pull/6610), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).

## [0.10.11-alpha.1] - 2026-11-25

### Changed

- With multi-node routing on a shared PostgreSQL database, a broker whose tables are up to date checks them with one read instead of a schema transaction per table and column, which took the database's write lock. A broker now starts in about 3 round trips instead of about 100, so brokers that start together no longer wait for each other or for other writers. The schema checks a broker runs after it starts use the same read. At 80 ms latency, opening every store separately takes 1.5 seconds instead of 8.3. A broker that replaces a dropped database connection runs no schema check, so the reconnect takes 0.8 seconds instead of waiting for a busy writer ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing, a broker on PostgreSQL checks the shared database for new messages every 5 seconds instead of every 500 ms while database notifications reach it, because each notification already starts a check. It still checks every 500 ms on SQLite and libSQL, behind a transaction pooler such as PgBouncer, and while notifications are down. On PostgreSQL, a check that finds messages takes one round trip instead of two and no longer waits behind the broker's other writes. On every database, a send deletes old notices that no broker read at most once every 10 seconds instead of each time. A busy swarm now sends about two thirds fewer transactions to the shared database ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on a shared PostgreSQL database, brokers that register sessions at the same time no longer wait for each other. `atomic storage migrate` adds what this needs. Until it runs, a runtime role without DDL privileges registers sessions as before ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing, the check each broker runs every 30 seconds for recipients of a stopped broker now reads only the sessions whose broker stopped renewing them, instead of every session of every broker. While every broker is running, it reads nothing. With 50 brokers and 1,250 sessions, five rounds read no rows instead of 312,500, and took 47 ms of server time instead of 299 ms ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on PostgreSQL, `atomic storage migrate` sets `fillfactor = 80` on the table where brokers register themselves and their sessions, which leaves 20% free space on each page, so the update a broker makes to keep a registration current is cheaper. In a test with 600 registrations, about 90% of those updates stayed on their page instead of 70 to 76%, and the table was half the size. It applies to pages written afterwards. `VACUUM FULL` or `pg_repack` applies it to existing pages, which is optional. A runtime role without DDL privileges keeps working and leaves the setting to the table's owner ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing, a send to a session on another broker, and a reply to a released subagent's question, now look up only the sessions that the target name could match, instead of every session in the shared database. A send's cost no longer grows with the number of sessions. On PostgreSQL with 66 sessions, a send read 1 row instead of 66. A runtime role without DDL privileges keeps the old lookup until `atomic storage migrate` adds the new indexes ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).

### Fixed

- With multi-node routing on a shared PostgreSQL database, brokers no longer wait behind each other's writes to keep their sessions registered. Each registration update now changes only its own row, and each kind of Intercom record locks only its own table. Listing peers and checking who is online read through a separate connection when one is available, so `intercom list` shows sessions on other hosts while writes are busy, instead of none ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- With multi-node routing on a shared PostgreSQL database, a send now locks only its recipient's queue, so sends to different sessions no longer wait for each other. Sends to one session still arrive in order, and a resent message is still queued once. A send takes 3 round trips instead of 8. With 50 brokers sending at once at 80 ms latency, the median send took 0.27 seconds instead of 12 ([#6588](https://github.com/bastani-inc/atomic/pull/6588), [#6560](https://github.com/bastani-inc/atomic/issues/6560)).
- On macOS and Linux, Intercom now connects to the broker when a relative agent directory expands to a path too long for a Unix socket. The launcher and the detached broker now use the same fallback socket ([#6585](https://github.com/bastani-inc/atomic/pull/6585)).


## [0.10.10] - 2026-11-24

### Fixed

- Targeted `intercom({ action: "leave", group })` on a session's last membership now falls back to the session's resolved registration group (such as `project:<owner>/<repo>` under multi-node routing) instead of silently moving the session into `"default"` ([#6552](https://github.com/bastani-inc/atomic/pull/6552)).

## [0.10.10-alpha.1] - 2026-11-24

### Fixed

- Targeted `intercom({ action: "leave", group })` on a session's last membership now falls back to the session's resolved registration group (such as `project:<owner>/<repo>` under multi-node routing) instead of silently moving the session into `"default"` ([#6552](https://github.com/bastani-inc/atomic/pull/6552)).

## [0.10.6] - 2026-11-23

### Changed

- The `/intercom` session list picker now marks the selected session with Atomic's bold accent `∀` cursor instead of `→`, matching Atomic's other pickers ([#6507](https://github.com/bastani-inc/atomic/pull/6507)).

## [0.10.6-alpha.1] - 2026-11-23

### Changed

- The `/intercom` session list picker now marks the selected session with Atomic's bold accent `∀` cursor instead of `→`, matching Atomic's other pickers ([#6507](https://github.com/bastani-inc/atomic/pull/6507)).

## [0.10.5] - 2026-11-23

### Changed

- On Windows, the Intercom broker now starts as a hidden detached process without `wscript.exe`, `cmd.exe`, or `broker-launch.vbs`, staying outside the launching engine's process tree and breaking away from breakaway-allowing parent job objects. Broker startup now works when Windows Script Host is disabled, preserves startup error logs and exit codes even when paths or arguments contain `%`, and keeps `broker.log` appending and capped at 8 KiB ([#6451](https://github.com/bastani-inc/atomic/pull/6451)).

### Fixed

- With multi-node routing, a session that reconnects to the same broker while that broker is still recording the departure of its earlier connection keeps its Intercom ID. Before, when the shared database also answered the ID claim late, the broker waited for that departure to finish before it checked the claim, and the session could get a fresh ID instead ([#6433](https://github.com/bastani-inc/atomic/pull/6433)).
- After an Intercom broker restarts, queued messages for a resumed subagent are now routed to that subagent's registered session ID instead of its display name, so renaming the subagent before queue restoration completes no longer drops its queued messages or misdelivers them to another session using the old name ([#6437](https://github.com/bastani-inc/atomic/pull/6437)).
- Supervisor replies sent across group isolation on the supervisor channel while the restarted broker is still restoring queued messages now wait behind the subagent's queued messages across every addressing form (session ID, prefix, name, or host session ID), without delaying sends to non-subagent peers ([#6437](https://github.com/bastani-inc/atomic/pull/6437)).
- With multi-node routing, an Intercom ID that a reconnecting session asked for back is no longer left held for up to 30 s when the shared database wrote the claim only after the session had already been given a fresh ID. That late write is now given back, so the ID can be claimed again at once. A session waiting to take its ID back after a move now gets it as soon as the hold on that ID ends, rather than up to 30 s later ([#6443](https://github.com/bastani-inc/atomic/pull/6443)).
- With multi-node routing on a shared or pooled database, messages from one sender to the same recipient now stay in send order across local deliveries, cross-node deliveries, mixed replies and plain sends, reconnects, and broker startup, without serializing independent database lookups or blocking sends to other recipients ([#6450](https://github.com/bastani-inc/atomic/pull/6450)).
- On Windows, MCP server shutdown, process-tree kill commands including `taskkill.exe`, and Intercom's host-identity and broker-stop commands now validate their working directory through canonical path resolution and explicit drive-root handling. They resolve junctions, symlinks, short names, `subst` drives, and extended-length path aliases such as `\\?\`, `\\.\`, and `\\?\UNC\` when checking whether a directory is inside the project folder; prefer verified directories shorter than 248 characters outside the project so spawns succeed without `ENOENT` on default `LongPathsEnabled=0` Windows hosts; reject raw volume devices and incomplete UNC roots; fall back to the working directory's drive root when needed; and prefer `SystemRoot` when running from a genuine drive root. `taskkill.exe` and Intercom helper commands never run inside the project folder or fail with `ENOENT` even when `SystemRoot`, `windir`, or `TMP` points to a junction, `subst` drive, long path, extended-length alias, bare drive, or directory inside the project ([#6447](https://github.com/bastani-inc/atomic/pull/6447), [#6483](https://github.com/bastani-inc/atomic/pull/6483)).
- Sessions starting at the same time against an older or retiring Intercom broker no longer warn that the broker cannot verify how it routes (or fail to join with `broker-routing-unavailable` when multi-node storage is configured or during verified registration) if their status check or registration closes while another session replaces or stops the broker. They treat that closed connection as a retiring broker and connect verified to the replacement ([#6470](https://github.com/bastani-inc/atomic/pull/6470)).
- With multi-node routing, sends and replies over a slow shared database no longer fail with `Send timeout` while the broker is still making progress routing or confirming delivery. The broker now extends the sender within its save cap while store progress continues, emits no extra frames on fast stores, and leaves a permanently hung database at its 10 s timeout ([#6465](https://github.com/bastani-inc/atomic/pull/6465)).
- A session answering a sender outside its groups immediately after receiving the sender's message is no longer refused when the answer reaches Intercom before that message's socket write callback or multi-node delivery settlement finishes. Matching answers now wait for the in-flight delivery to settle before deciding return-path access (for initial openings, reopened closed paths, and partially used budgets) without delaying sends to same-group or unrelated targets, and answers that arrived before a newer message in the same clock tick stay counted toward the older message's budget ([#6475](https://github.com/bastani-inc/atomic/pull/6475)).
- With multi-node routing, local plain sends queued behind an actively progressing shared-route reply no longer overtake that reply when cumulative database lookups exceed the 300 ms local lookup bound, while still staying bounded if the shared database hangs ([#6481](https://github.com/bastani-inc/atomic/pull/6481)).
- With multi-node routing, reconnecting sessions on busy shared databases (especially Windows SQLite under heavy disk load) no longer time out their 10 s registration wait when periodic lease renewals or empty outbox scans contend on the write lock or after a broker stall during ID claiming. Periodic broker membership and presence lease renewals now batch into a single shared-store transaction instead of one transaction per session (preserving per-lease unfinished registration retries and partial-failure handling), empty outbox scans check read-only before taking a write lock, post-claim registration waits derive from the client's monotonic remaining connect budget (honouring custom `connectTimeoutMs` without comparing wall clocks across processes or cutting off presence publishing while time remains), client connect timeouts derive from the registration protocol bounds, and client backlog retries stop once `register` has been written ([#6496](https://github.com/bastani-inc/atomic/pull/6496)).
- On Windows, the detached Intercom broker and its startup relay no longer keep their working directory inside `dist\builtin\intercom`, which previously held a Windows directory handle and caused `npm install -g @bastani/atomic` and `npm uninstall -g @bastani/atomic` to fail with `EBUSY` while a broker was running. The broker now starts in a verified short (< 248-char) working directory outside the installation directory, the caller's project directory, and the agent directory (`/` on macOS and Linux), while absolutizing relative broker entrypoints, custom script commands, and `ATOMIC_CODING_AGENT_DIR`/`PI_CODING_AGENT_DIR` values so broker resolution is independent of its working directory ([#6500](https://github.com/bastani-inc/atomic/pull/6500)).

## [0.10.5-alpha.1] - 2026-11-23

### Changed

- On Windows, the Intercom broker now starts as a hidden detached process without `wscript.exe`, `cmd.exe`, or `broker-launch.vbs`, staying outside the launching engine's process tree and breaking away from breakaway-allowing parent job objects. Broker startup now works when Windows Script Host is disabled, preserves startup error logs and exit codes even when paths or arguments contain `%`, and keeps `broker.log` appending and capped at 8 KiB ([#6451](https://github.com/bastani-inc/atomic/pull/6451)).

### Fixed

- With multi-node routing, a session that reconnects to the same broker while that broker is still recording the departure of its earlier connection keeps its Intercom ID. Before, when the shared database also answered the ID claim late, the broker waited for that departure to finish before it checked the claim, and the session could get a fresh ID instead ([#6433](https://github.com/bastani-inc/atomic/pull/6433)).
- After an Intercom broker restarts, queued messages for a resumed subagent are now routed to that subagent's registered session ID instead of its display name, so renaming the subagent before queue restoration completes no longer drops its queued messages or misdelivers them to another session using the old name ([#6437](https://github.com/bastani-inc/atomic/pull/6437)).
- Supervisor replies sent across group isolation on the supervisor channel while the restarted broker is still restoring queued messages now wait behind the subagent's queued messages across every addressing form (session ID, prefix, name, or host session ID), without delaying sends to non-subagent peers ([#6437](https://github.com/bastani-inc/atomic/pull/6437)).
- With multi-node routing, an Intercom ID that a reconnecting session asked for back is no longer left held for up to 30 s when the shared database wrote the claim only after the session had already been given a fresh ID. That late write is now given back, so the ID can be claimed again at once. A session waiting to take its ID back after a move now gets it as soon as the hold on that ID ends, rather than up to 30 s later ([#6443](https://github.com/bastani-inc/atomic/pull/6443)).
- With multi-node routing on a shared or pooled database, messages from one sender to the same recipient now stay in send order across local deliveries, cross-node deliveries, mixed replies and plain sends, reconnects, and broker startup, without serializing independent database lookups or blocking sends to other recipients ([#6450](https://github.com/bastani-inc/atomic/pull/6450)).
- On Windows, MCP server shutdown, process-tree kill commands including `taskkill.exe`, and Intercom's host-identity and broker-stop commands now validate their working directory through canonical path resolution and explicit drive-root handling. They resolve junctions, symlinks, short names, `subst` drives, and extended-length path aliases such as `\\?\`, `\\.\`, and `\\?\UNC\` when checking whether a directory is inside the project folder; prefer verified directories shorter than 248 characters outside the project so spawns succeed without `ENOENT` on default `LongPathsEnabled=0` Windows hosts; reject raw volume devices and incomplete UNC roots; fall back to the working directory's drive root when needed; and prefer `SystemRoot` when running from a genuine drive root. `taskkill.exe` and Intercom helper commands never run inside the project folder or fail with `ENOENT` even when `SystemRoot`, `windir`, or `TMP` points to a junction, `subst` drive, long path, extended-length alias, bare drive, or directory inside the project ([#6447](https://github.com/bastani-inc/atomic/pull/6447), [#6483](https://github.com/bastani-inc/atomic/pull/6483)).
- Sessions starting at the same time against an older or retiring Intercom broker no longer warn that the broker cannot verify how it routes (or fail to join with `broker-routing-unavailable` when multi-node storage is configured or during verified registration) if their status check or registration closes while another session replaces or stops the broker. They treat that closed connection as a retiring broker and connect verified to the replacement ([#6470](https://github.com/bastani-inc/atomic/pull/6470)).
- With multi-node routing, sends and replies over a slow shared database no longer fail with `Send timeout` while the broker is still making progress routing or confirming delivery. The broker now extends the sender within its save cap while store progress continues, emits no extra frames on fast stores, and leaves a permanently hung database at its 10 s timeout ([#6465](https://github.com/bastani-inc/atomic/pull/6465)).
- A session answering a sender outside its groups immediately after receiving the sender's message is no longer refused when the answer reaches Intercom before that message's socket write callback or multi-node delivery settlement finishes. Matching answers now wait for the in-flight delivery to settle before deciding return-path access (for initial openings, reopened closed paths, and partially used budgets) without delaying sends to same-group or unrelated targets, and answers that arrived before a newer message in the same clock tick stay counted toward the older message's budget ([#6475](https://github.com/bastani-inc/atomic/pull/6475)).
- With multi-node routing, local plain sends queued behind an actively progressing shared-route reply no longer overtake that reply when cumulative database lookups exceed the 300 ms local lookup bound, while still staying bounded if the shared database hangs ([#6481](https://github.com/bastani-inc/atomic/pull/6481)).
- With multi-node routing, reconnecting sessions on busy shared databases (especially Windows SQLite under heavy disk load) no longer time out their 10 s registration wait when periodic lease renewals or empty outbox scans contend on the write lock or after a broker stall during ID claiming. Periodic broker membership and presence lease renewals now batch into a single shared-store transaction instead of one transaction per session (preserving per-lease unfinished registration retries and partial-failure handling), empty outbox scans check read-only before taking a write lock, post-claim registration waits derive from the client's monotonic remaining connect budget (honouring custom `connectTimeoutMs` without comparing wall clocks across processes or cutting off presence publishing while time remains), client connect timeouts derive from the registration protocol bounds, and client backlog retries stop once `register` has been written ([#6496](https://github.com/bastani-inc/atomic/pull/6496)).
- On Windows, the detached Intercom broker and its startup relay no longer keep their working directory inside `dist\builtin\intercom`, which previously held a Windows directory handle and caused `npm install -g @bastani/atomic` and `npm uninstall -g @bastani/atomic` to fail with `EBUSY` while a broker was running. The broker now starts in a verified short (< 248-char) working directory outside the installation directory, the caller's project directory, and the agent directory (`/` on macOS and Linux), while absolutizing relative broker entrypoints, custom script commands, and `ATOMIC_CODING_AGENT_DIR`/`PI_CODING_AGENT_DIR` values so broker resolution is independent of its working directory ([#6500](https://github.com/bastani-inc/atomic/pull/6500)).

## [0.10.4] - 2026-11-22

### Added

- `intercom({ action: "cancel", replyTo })` closes an ask sent to you that you will not answer: it leaves `pending` and stays closed after restarts, and nothing is sent to its sender ([#6168](https://github.com/bastani-inc/atomic/issues/6168)).

### Changed

- An installed Atomic starts its Intercom broker from prebuilt JavaScript instead of compiling the broker's TypeScript at every start. The broker is ready in under 0.1 s instead of 0.5 to 2.8 s on Linux and Windows, so the first Intercom use after a session opens waits that much less, and the broker no longer competes with the end of Atomic's startup ([#6193](https://github.com/bastani-inc/atomic/pull/6193)).
- On Windows, closing a session while its Intercom broker is still starting no longer waits about half a second for a PowerShell to stop that broker: Atomic's native module stops it, and what it started, at once, still only while its pid names the broker that announced itself. Without the native module PowerShell stops it as before.
- The notice shown when an ended subagent is woken by an Intercom message now renders as a compact one-line notice card (`↻ Woke <subagent> for a message from <sender> · result arrives here`) with shortened readable IDs instead of a generic `[intercom_subagent_wake]` box. Press Ctrl+O or click anywhere on the notice to expand full subagent and sender IDs; it renders consistently before and after Intercom finishes loading and when resuming sessions ([#6372](https://github.com/bastani-inc/atomic/pull/6372)).

### Fixed

- An ask sent to you no longer stays in `pending` for good once no reply can reach it. A reply that Intercom refuses for good (`Pending question route does not authorize this public reply`) now closes the ask, and so does a refused reply to one of your subagents that has ended. A restart closes the asks of your subagents that ended and lists them once in the recovery notice (the first 20, and a count of the rest), recording many at once in a few entries so the restart does not wait for a write per ask. A released or paused subagent keeps its ask, since a reply still reaches it ([#6168](https://github.com/bastani-inc/atomic/issues/6168)).
- Replies that your waiting asks already received are no longer shown again after a restart of a long session. Once a compaction had left the entry that received a reply out of the reopened session, the reply came back as history, or as a new turn when its sender was still connected ([#6168](https://github.com/bastani-inc/atomic/issues/6168)).
- A session reopened after a compaction no longer keeps every ask you sent that was answered, with its reply, for good. An answered ask is now recorded once its reply is taken, so the next reopened session keeps neither; a session saved by an earlier version records the answers it took at its first restart. An ask whose reply has not been shown yet, a failed ask, and an ask only another session replied to are kept as before. A reopened session with an ask still waiting for its reply connects to Intercom at once, so a reply held for it while it was closed arrives. The same applies to a subagent's `contact_supervisor` questions and their replies.
- Fixed `atomic intercom restart` ending an unrelated process on Windows when the broker did not acknowledge its shutdown request: Windows can give the pid of a broker that has exited to another process within seconds, and the restart ended whatever process had that pid. It now ends the broker only through a handle to the process it found, only if that process is the one that recorded itself as the broker, and only the broker itself, not a process it started. When the agent directory is on a FAT or exFAT volume, whose file times cannot show which process recorded itself, it takes the pid as the broker's, as before, but still ends only the process the pid named when the restart found the broker. On Linux it signals the broker only while its pid still names the process it found. The restart's 10-second wait for the broker to exit, and a session's wait for a broker it is starting on Windows, now end as soon as the broker's pid names another process instead of running to their limit.
- `atomic intercom upgrade`, and a session replacing an older broker, no longer wait up to a minute for the older broker to exit once Windows has given its pid to another process: the wait ends as soon as the pid names another process, and the session goes on to start this version's broker. It tells by the process's start where that can be read without starting a process (Linux, and Windows with Atomic's native module), and otherwise on Windows by `broker.pid`'s write time. A broker spawn lock no longer stays held by a process that was given the pid of the spawner or broker it names: the lock records when that process started and is taken once the pid names a process started at another time. On macOS, `atomic intercom restart` reads the broker's start from Atomic's native module (without starting `ps`), so its wait also ends once the pid names another process, and a broker that did not acknowledge its shutdown is not signalled when its pid names another process.
- With multi-node routing, a reply that no route on its broker authorizes, sent while the shared database answers slowly or not at all, now gets its retryable refusal (`route_unavailable`) within 5 s. Before, its two shared-database checks could each wait 5 s, so the refusal came after the sender had stopped waiting at 10 s: the sender saw `Send timeout`, and a reply it sent right after, which waited behind the first, timed out too. A reply whose check runs past those 5 s is refused as retryable instead of being refused for good later.
- A broker restarted after a crash on a busy machine no longer drops the messages the earlier broker kept for subagents that ended when its first session registers before the store's code has loaded. The broker waits up to 2 s for its store to open, and that wait now starts once the store's code has loaded, so a slow load no longer uses it up. When that load is slow, the first session's registration can now wait up to 5 s in all instead of 2 s. Past that, the broker keeps its queue in memory, as before ([#6249](https://github.com/bastani-inc/atomic/pull/6249)).
- The commands that identify the host for multi-node routing (`reg`, Windows PowerShell, `sysctl` and `ioreg`) run from the operating system's own directories, and the `git` that names a session's project group only from the absolute directories in your PATH; the working directory counts only when PATH names it.
- With multi-node routing, two registrations of the same session on different brokers no longer both use the Intercom ID it had: while one is connected, the other gets a fresh ID. A session that left gets its ID back on any broker at once; one whose broker crashed gets it back at once on another broker of the same machine, or once that broker restarts. On a broker of another machine it gets a fresh ID while the crashed broker's hold on its ID lasts (about 30 seconds), keeps asking for its ID, and is moved back to it once the hold lapses; sends to its ID reach it throughout, and the fresh ID keeps reaching it until it leaves. Asks it got under the fresh ID can still be answered after the move, and the answer comes from the ID the asker asked. When a returning session's claim of its ID was written but answered late, and another session of it on the same broker asked for that ID meanwhile, the returning session now keeps the ID and the other gets a fresh one (it was the other way around). A broker that was paused, or could not reach the shared database, for long enough that another registration took the ID disconnects its own session as soon as the database answers, and that session reconnects with a fresh ID. A session that registered while its broker was still connecting to the shared database is checked the same way once that connection is made. Brokers of earlier versions, and a PostgreSQL runtime role without permission to change tables until `atomic storage migrate` is run as the owner role, behave as before.
- Quitting a session while it is still starting its Intercom broker no longer leaves that broker running for good when the quit takes longer than its 5 s shutdown bound, as it can on a loaded Windows machine. The broker start now stops as soon as the quit begins, instead of when Intercom's own shutdown step runs.
- A session answering a sender outside its groups can no longer send a fourth answer after that sender's latest message when it answered just as that message reached it: an answer that reaches Intercom once a newer message was handed to the session counts toward the newer message's 3, also with multi-node routing. An answer to the older message that crosses the newer one on its way counts toward it too.
- With multi-node routing, a session answering a sender outside its groups can no longer send a fourth answer after that sender's latest message when the shared database failed to record that message as delivered and it was handed to the session again. Answers the session sent since the message first reached it now count toward that message's 3 ([#6300](https://github.com/bastani-inc/atomic/pull/6300)).
- On Windows, an Intercom broker no longer waits for good to start when an earlier broker stopped while it was starting and Windows gave that broker's process ID to another process. Brokers now record when their process was created next to its ID, so a later process with the same ID is not taken for the earlier broker. A broker of an earlier version still goes by the process ID alone ([#6312](https://github.com/bastani-inc/atomic/pull/6312)).
- With multi-node routing, a session that took back its own Intercom ID without the hand-over its broker gave it for the move (for example, after Atomic restarted during the move) is now told at once that its answer to an ask sent to its earlier ID cannot be delivered. It was told to try again shortly for as long as 10 minutes after any broker went down, although no retry could succeed. The refusal is the final one (`Pending question route does not authorize this public reply`), so the ask also leaves `pending` ([#6316](https://github.com/bastani-inc/atomic/pull/6316)).
- The Intercom broker drops the reply routes it keeps for a released subagent's unanswered asks once the session that launched the subagent has been gone for a week, as it drops the asks it keeps for any session that has been away that long. Before, a broker kept them for as long as it ran, and enough of them made later released subagents' asks fail at once with "the Intercom broker's released-subagent reply routes are full" ([#6337](https://github.com/bastani-inc/atomic/pull/6337)).
- An Intercom broker no longer creates its directory again after the agent directory was deleted while it still ran, as when a session was killed and its agent directory removed at once. It recreated the directory when a session registered, when it opened its store of messages for subagents that ended, or, with multi-node routing on macOS and Windows, when it saved an id for this machine, and then took its socket lock there as it shut down. It now keeps what it would have written in memory, and writes nothing into a directory created after it by a later broker ([#6376](https://github.com/bastani-inc/atomic/pull/6376)).
- With multi-node routing, a session that its broker moved back to its earlier Intercom ID keeps the ID it had meanwhile as a second ID when that broker restarts before the session registers again, as it does without the restart. Before, the restart lost that ID. The broker now keeps these moves, for up to about 7 days, with the asks it keeps for away sessions ([#6379](https://github.com/bastani-inc/atomic/pull/6379)).
- Before the builtin Intercom extension loads on first use, its `intercom` and `contact_supervisor` tools and shortcut metadata now match the loaded extension, including the `delivery` parameter, the `groups` action and the full `contact_supervisor` schema ([#6389](https://github.com/bastani-inc/atomic/pull/6389)).
- With multi-node routing, a session whose Intercom broker stopped (for example, it crashed) now gets its Intercom ID back on another broker of the same machine when the shared database answers slowly. Taking the ID from the stopped broker takes four database round trips, and the claim gave up after 2.5 s, so with round trips of about 0.7 s or more the session came back under a fresh ID. The claim now gets up to 2.5 s more while it is taking the ID from a broker that has stopped, and the registration's later wait for the database is shortened by the same time, so the session's connection attempt is not kept waiting any longer ([#6369](https://github.com/bastani-inc/atomic/pull/6369)).
- On macOS, an Intercom broker's spawn and socket locks now record their holder's start beside its process ID, as on Windows and Linux, so a lock whose holder exited while macOS gave its ID to another process is taken over at once rather than when it ages out. A broker found stopped is now checked by that start, read without starting `ps`. A lock written by an earlier version still goes by the process ID alone ([#6394](https://github.com/bastani-inc/atomic/pull/6394), [#6406](https://github.com/bastani-inc/atomic/pull/6406)).
- Database duplicate-column detection and departed-child delivery-failure messages no longer slow down on long error strings with repeated `column ` phrases or leading whitespace, returning the same results in one linear pass ([#6397](https://github.com/bastani-inc/atomic/pull/6397)).
- The Intercom broker now checks Unix socket ownership with exact 64-bit device and inode IDs instead of rounded numbers, preventing a displaced broker on a 64-bit-inode filesystem from mistaking a newer broker's socket for its own or removing it on shutdown ([#6424](https://github.com/bastani-inc/atomic/pull/6424)).
- Right after an Intercom broker restarts, a message sent to a resumed subagent can no longer overtake messages still queued for that subagent from before the restart, including while the restarted broker is identifying which subagents have queued messages or when the send addresses the subagent by its new session ID ([#6420](https://github.com/bastani-inc/atomic/pull/6420)).

## [0.10.4-alpha.2] - 2026-11-22

### Changed

- The notice shown when an ended subagent is woken by an Intercom message now renders as a compact one-line notice card (`↻ Woke <subagent> for a message from <sender> · result arrives here`) with shortened readable IDs instead of a generic `[intercom_subagent_wake]` box. Press Ctrl+O or click anywhere on the notice to expand full subagent and sender IDs; it renders consistently before and after Intercom finishes loading and when resuming sessions ([#6372](https://github.com/bastani-inc/atomic/pull/6372)).

### Fixed

- With multi-node routing, a session answering a sender outside its groups can no longer send a fourth answer after that sender's latest message when the shared database failed to record that message as delivered and it was handed to the session again. Answers the session sent since the message first reached it now count toward that message's 3 ([#6300](https://github.com/bastani-inc/atomic/pull/6300)).
- On Windows, an Intercom broker no longer waits for good to start when an earlier broker stopped while it was starting and Windows gave that broker's process ID to another process. Brokers now record when their process was created next to its ID, so a later process with the same ID is not taken for the earlier broker. A broker of an earlier version still goes by the process ID alone ([#6312](https://github.com/bastani-inc/atomic/pull/6312)).
- With multi-node routing, a session that took back its own Intercom ID without the hand-over its broker gave it for the move (for example, after Atomic restarted during the move) is now told at once that its answer to an ask sent to its earlier ID cannot be delivered. It was told to try again shortly for as long as 10 minutes after any broker went down, although no retry could succeed. The refusal is the final one (`Pending question route does not authorize this public reply`), so the ask also leaves `pending` ([#6316](https://github.com/bastani-inc/atomic/pull/6316)).
- The Intercom broker drops the reply routes it keeps for a released subagent's unanswered asks once the session that launched the subagent has been gone for a week, as it drops the asks it keeps for any session that has been away that long. Before, a broker kept them for as long as it ran, and enough of them made later released subagents' asks fail at once with "the Intercom broker's released-subagent reply routes are full" ([#6337](https://github.com/bastani-inc/atomic/pull/6337)).
- An Intercom broker no longer creates its directory again after the agent directory was deleted while it still ran, as when a session was killed and its agent directory removed at once. It recreated the directory when a session registered, when it opened its store of messages for subagents that ended, or, with multi-node routing on macOS and Windows, when it saved an id for this machine, and then took its socket lock there as it shut down. It now keeps what it would have written in memory, and writes nothing into a directory created after it by a later broker ([#6376](https://github.com/bastani-inc/atomic/pull/6376)).
- With multi-node routing, a session that its broker moved back to its earlier Intercom ID keeps the ID it had meanwhile as a second ID when that broker restarts before the session registers again, as it does without the restart. Before, the restart lost that ID. The broker now keeps these moves, for up to about 7 days, with the asks it keeps for away sessions ([#6379](https://github.com/bastani-inc/atomic/pull/6379)).
- Before the builtin Intercom extension loads on first use, its `intercom` and `contact_supervisor` tools and shortcut metadata now match the loaded extension, including the `delivery` parameter, the `groups` action and the full `contact_supervisor` schema ([#6389](https://github.com/bastani-inc/atomic/pull/6389)).
- With multi-node routing, a session whose Intercom broker stopped (for example, it crashed) now gets its Intercom ID back on another broker of the same machine when the shared database answers slowly. Taking the ID from the stopped broker takes four database round trips, and the claim gave up after 2.5 s, so with round trips of about 0.7 s or more the session came back under a fresh ID. The claim now gets up to 2.5 s more while it is taking the ID from a broker that has stopped, and the registration's later wait for the database is shortened by the same time, so the session's connection attempt is not kept waiting any longer ([#6369](https://github.com/bastani-inc/atomic/pull/6369)).
- On macOS, an Intercom broker's spawn and socket locks now record their holder's start beside its process ID, as on Windows and Linux, so a lock whose holder exited while macOS gave its ID to another process is taken over at once rather than when it ages out. A broker found stopped is now checked by that start, read without starting `ps`. A lock written by an earlier version still goes by the process ID alone ([#6394](https://github.com/bastani-inc/atomic/pull/6394), [#6406](https://github.com/bastani-inc/atomic/pull/6406)).
- Database duplicate-column detection and departed-child delivery-failure messages no longer slow down on long error strings with repeated `column ` phrases or leading whitespace, returning the same results in one linear pass ([#6397](https://github.com/bastani-inc/atomic/pull/6397)).
- The Intercom broker now checks Unix socket ownership with exact 64-bit device and inode IDs instead of rounded numbers, preventing a displaced broker on a 64-bit-inode filesystem from mistaking a newer broker's socket for its own or removing it on shutdown ([#6424](https://github.com/bastani-inc/atomic/pull/6424)).
- Right after an Intercom broker restarts, a message sent to a resumed subagent can no longer overtake messages still queued for that subagent from before the restart, including while the restarted broker is identifying which subagents have queued messages or when the send addresses the subagent by its new session ID ([#6420](https://github.com/bastani-inc/atomic/pull/6420)).

## [0.10.4-alpha.1] - 2026-11-22

### Added

- `intercom({ action: "cancel", replyTo })` closes an ask sent to you that you will not answer: it leaves `pending` and stays closed after restarts, and nothing is sent to its sender ([#6168](https://github.com/bastani-inc/atomic/issues/6168)).

### Changed

- An installed Atomic starts its Intercom broker from prebuilt JavaScript instead of compiling the broker's TypeScript at every start. The broker is ready in under 0.1 s instead of 0.5 to 2.8 s on Linux and Windows, so the first Intercom use after a session opens waits that much less, and the broker no longer competes with the end of Atomic's startup ([#6193](https://github.com/bastani-inc/atomic/pull/6193)).
- On Windows, closing a session while its Intercom broker is still starting no longer waits about half a second for a PowerShell to stop that broker: Atomic's native module stops it, and what it started, at once, still only while its pid names the broker that announced itself. Without the native module PowerShell stops it as before.

### Fixed

- An ask sent to you no longer stays in `pending` for good once no reply can reach it. A reply that Intercom refuses for good (`Pending question route does not authorize this public reply`) now closes the ask, and so does a refused reply to one of your subagents that has ended. A restart closes the asks of your subagents that ended and lists them once in the recovery notice (the first 20, and a count of the rest), recording many at once in a few entries so the restart does not wait for a write per ask. A released or paused subagent keeps its ask, since a reply still reaches it ([#6168](https://github.com/bastani-inc/atomic/issues/6168)).
- Replies that your waiting asks already received are no longer shown again after a restart of a long session. Once a compaction had left the entry that received a reply out of the reopened session, the reply came back as history, or as a new turn when its sender was still connected ([#6168](https://github.com/bastani-inc/atomic/issues/6168)).
- A session reopened after a compaction no longer keeps every ask you sent that was answered, with its reply, for good. An answered ask is now recorded once its reply is taken, so the next reopened session keeps neither; a session saved by an earlier version records the answers it took at its first restart. An ask whose reply has not been shown yet, a failed ask, and an ask only another session replied to are kept as before. A reopened session with an ask still waiting for its reply connects to Intercom at once, so a reply held for it while it was closed arrives. The same applies to a subagent's `contact_supervisor` questions and their replies.
- Fixed `atomic intercom restart` ending an unrelated process on Windows when the broker did not acknowledge its shutdown request: Windows can give the pid of a broker that has exited to another process within seconds, and the restart ended whatever process had that pid. It now ends the broker only through a handle to the process it found, only if that process is the one that recorded itself as the broker, and only the broker itself, not a process it started. When the agent directory is on a FAT or exFAT volume, whose file times cannot show which process recorded itself, it takes the pid as the broker's, as before, but still ends only the process the pid named when the restart found the broker. On Linux it signals the broker only while its pid still names the process it found. The restart's 10-second wait for the broker to exit, and a session's wait for a broker it is starting on Windows, now end as soon as the broker's pid names another process instead of running to their limit.
- `atomic intercom upgrade`, and a session replacing an older broker, no longer wait up to a minute for the older broker to exit once Windows has given its pid to another process: the wait ends as soon as the pid names another process, and the session goes on to start this version's broker. It tells by the process's start where that can be read without starting a process (Linux, and Windows with Atomic's native module), and otherwise on Windows by `broker.pid`'s write time. A broker spawn lock no longer stays held by a process that was given the pid of the spawner or broker it names: the lock records when that process started and is taken once the pid names a process started at another time. On macOS, `atomic intercom restart` reads the broker's start with `ps`, so its wait also ends once the pid names another process, and a broker that did not acknowledge its shutdown is not signalled when its pid names another process.
- With multi-node routing, a reply that no route on its broker authorizes, sent while the shared database answers slowly or not at all, now gets its retryable refusal (`route_unavailable`) within 5 s. Before, its two shared-database checks could each wait 5 s, so the refusal came after the sender had stopped waiting at 10 s: the sender saw `Send timeout`, and a reply it sent right after, which waited behind the first, timed out too. A reply whose check runs past those 5 s is refused as retryable instead of being refused for good later.
- A broker restarted after a crash on a busy machine no longer drops the messages the earlier broker kept for subagents that ended when its first session registers before the store's code has loaded. The broker waits up to 2 s for its store to open, and that wait now starts once the store's code has loaded, so a slow load no longer uses it up. When that load is slow, the first session's registration can now wait up to 5 s in all instead of 2 s. Past that, the broker keeps its queue in memory, as before ([#6126](https://github.com/bastani-inc/atomic/issues/6126)).
- The commands that identify the host for multi-node routing (`reg`, Windows PowerShell, `sysctl` and `ioreg`) run from the operating system's own directories, and the `git` that names a session's project group only from the absolute directories in your PATH; the working directory counts only when PATH names it.
- With multi-node routing, two registrations of the same session on different brokers no longer both use the Intercom ID it had: while one is connected, the other gets a fresh ID. A session that left gets its ID back on any broker at once; one whose broker crashed gets it back at once on another broker of the same machine, or once that broker restarts. On a broker of another machine it gets a fresh ID while the crashed broker's hold on its ID lasts (about 30 seconds), keeps asking for its ID, and is moved back to it once the hold lapses; sends to its ID reach it throughout, and the fresh ID keeps reaching it until it leaves. Asks it got under the fresh ID can still be answered after the move, and the answer comes from the ID the asker asked. When a returning session's claim of its ID was written but answered late, and another session of it on the same broker asked for that ID meanwhile, the returning session now keeps the ID and the other gets a fresh one (it was the other way around). A broker that was paused, or could not reach the shared database, for long enough that another registration took the ID disconnects its own session as soon as the database answers, and that session reconnects with a fresh ID. A session that registered while its broker was still connecting to the shared database is checked the same way once that connection is made. Brokers of earlier versions, and a PostgreSQL runtime role without permission to change tables until `atomic storage migrate` is run as the owner role, behave as before.
- Quitting a session while it is still starting its Intercom broker no longer leaves that broker running for good when the quit takes longer than its 5 s shutdown bound, as it can on a loaded Windows machine. The broker start now stops as soon as the quit begins, instead of when Intercom's own shutdown step runs.
- A session answering a sender outside its groups can no longer send a fourth answer after that sender's latest message when it answered just as that message reached it: an answer that reaches Intercom once a newer message was handed to the session counts toward the newer message's 3, also with multi-node routing. An answer to the older message that crosses the newer one on its way counts toward it too.

## [0.10.3] - 2026-11-21

### Fixed

- When the session that kept a released subagent lets it go, a session whose question to that subagent was still open is told `Session "<subagent>" ended before replying`. It used to get a malformed failure that closed its Intercom connection, or a notice that did not name the subagent ([#6131](https://github.com/bastani-inc/atomic/issues/6131)).
- Fixed the broker watchdog not starting in a broker whose `NODE_OPTIONS` contains `--input-type=module` ([#6110](https://github.com/bastani-inc/atomic/issues/6110))
- A broker restarted after a crash on a busy machine no longer drops the messages the earlier broker kept for subagents that ended when loading the store's code takes up the first session's short wait for the store: a broker that finds such a store loads that code as it starts ([#6126](https://github.com/bastani-inc/atomic/issues/6126)).
- Fixed closing a session on Windows while its Intercom broker was still starting ending an unrelated process: Windows can give the pid of a broker that has exited to another process within seconds, and the broker was stopped by its pid alone. The broker now records when it was created, and is stopped only through a handle to the process created then, with the processes it started; a pid that names another process counts as a broker that has already exited, so closing no longer waits for it either ([#6133](https://github.com/bastani-inc/atomic/issues/6133)).
- With multi-node routing, a session that comes back on another broker keeps its Intercom ID, and with it the asks it had open, when that broker stalls for a few seconds while the shared database confirms the ID. The broker still gives a fresh ID when the database has not written the ID for that session within the registration's usual time, or when a session on another broker presents the ID; registration keeps its existing time bound. A PostgreSQL runtime role without permission to change tables keeps the earlier behavior until `atomic storage migrate` is run as the owner role ([#5607](https://github.com/bastani-inc/atomic/issues/5607)).
- With multi-node routing, a message queued for a session that was offline, such as the failure of an ask whose recipient ended, now reaches that session at once when it registered on another broker just before the message was written, instead of after up to 30 seconds ([#5607](https://github.com/bastani-inc/atomic/issues/5607)).

## [0.10.3-alpha.1] - 2026-11-21

### Fixed

- When the session that kept a released subagent lets it go, a session whose question to that subagent was still open is told `Session "<subagent>" ended before replying`. It used to get a malformed failure that closed its Intercom connection, or a notice that did not name the subagent ([#6131](https://github.com/bastani-inc/atomic/issues/6131)).
- Fixed the broker watchdog not starting in a broker whose `NODE_OPTIONS` contains `--input-type=module` ([#6110](https://github.com/bastani-inc/atomic/issues/6110))
- A broker restarted after a crash on a busy machine no longer drops the messages the earlier broker kept for subagents that ended when loading the store's code takes up the first session's short wait for the store: a broker that finds such a store loads that code as it starts ([#6126](https://github.com/bastani-inc/atomic/issues/6126)).
- Fixed closing a session on Windows while its Intercom broker was still starting ending an unrelated process: Windows can give the pid of a broker that has exited to another process within seconds, and the broker was stopped by its pid alone. The broker now records when it was created, and is stopped only through a handle to the process created then, with the processes it started; a pid that names another process counts as a broker that has already exited, so closing no longer waits for it either ([#6133](https://github.com/bastani-inc/atomic/issues/6133)).
- With multi-node routing, a session that comes back on another broker keeps its Intercom ID, and with it the asks it had open, when that broker stalls for a few seconds while the shared database confirms the ID. The broker still gives a fresh ID when the database has not written the ID for that session within the registration's usual time, or when a session on another broker presents the ID; registration keeps its existing time bound. A PostgreSQL runtime role without permission to change tables keeps the earlier behavior until `atomic storage migrate` is run as the owner role ([#5607](https://github.com/bastani-inc/atomic/issues/5607)).
- With multi-node routing, a message queued for a session that was offline, such as the failure of an ask whose recipient ended, now reaches that session at once when it registered on another broker just before the message was written, instead of after up to 30 seconds ([#5607](https://github.com/bastani-inc/atomic/issues/5607)).

## [0.10.2] - 2026-11-20

### Fixed

- Fixed the broker watchdog not starting in a broker run with Node's `--input-type=module`, and a custom broker command's `--import` and `--require` preloads running again in it ([#6079](https://github.com/bastani-inc/atomic/issues/6079)).

## [0.10.2-alpha.1] - 2026-11-20

### Fixed

- Fixed the broker watchdog not starting in a broker run with Node's `--input-type=module`, and a custom broker command's `--import` and `--require` preloads running again in it ([#6079](https://github.com/bastani-inc/atomic/issues/6079)).

## [0.10.0] - 2026-11-20

### Breaking Changes

- Workflows were removed in Atomic 0.10.0, and with them Intercom's workflow stage targets. `send`, `ask` and `reply` answer a `workflow:<rootRunId>/...` target as any unknown name, with `Session not found`, and never send it on; `intercom list` shows no workflow stage or future-stage rows, and the codemode `list` result no longer has a `workflowStages` field. Send to a session by its name or ID instead ([#5947](https://github.com/bastani-inc/atomic/pull/5947)).
- A `workflow:<rootRunId>` group is now an ordinary group: any session can list, peek at and join it, and no session controls a run's stages without joining. A queued send no longer carries `prediction`, `unexpected` or `suggestion` ([#5947](https://github.com/bastani-inc/atomic/pull/5947)).
- Removed the workflow-only API from `IntercomClient`: `registerPendingStageRoute`, `registerPendingStageRouteAcknowledged`, `withdrawPendingStageRoute`, `claimWorkflowInvocation`, `registerLiveWorkflowStageRoute`, `respondPendingStageMessage`, `respondPendingStageNotification`, `sendPendingStageNotification`, the `multiplexesPendingStageRoutes` option, `IntercomPendingStageRouteRefusedError`, `SessionDirectory.workflowStages` and `workflowFutureStages`, and the `liveRoute` of a hosted session with its `liveRouteRefusal`. `StageRecipientReleasedError`, `isStageRecipientReleasedError` and the `recipient_stage_released` code with its `StageRecipientReleasedCode` type are removed from `@bastani/intercom`, and Intercom no longer raises `IntercomBrokerSuccessorTimeoutError`, which only workflow route connections did ([#5947](https://github.com/bastani-inc/atomic/pull/5947)).

### Added

- A `send` or `ask` to a subagent that completed or failed resumes it instead of being refused: the call returns at once with the message queued, the session that launched the subagent resumes it with its own model, tools and agent, and the subagent gets the message, then a prompt naming its sender. An `ask` gets its reply later as a message. A subagent that was paused or quit is not resumed: the message is queued and reaches it after what its launching session continues it with. Killed subagents, senders outside the subagent's group, pattern sends and older clients get the answers they got before; resumes by messages are bounded per subagent and per chain of agents waking each other, and a message that cannot reach the subagent after all comes back to its sender as a delivery failure ([#5999](https://github.com/bastani-inc/atomic/issues/5999)).
- Messages queued for a subagent that finished or was paused survive an Intercom broker restart, including a crash or a machine restart. The broker writes each one, before it tells its sender it is queued, to `ended-child-queue.sqlite` in the Intercom directory, or to the shared database when a shared `storage` is selected. After a restart, each reaches its subagent once and in order when the session that launched it resumes or continues it, an `ask` still gets its reply, and the limits on how often messages resume a subagent still count. The session that launched a subagent is waited for while it is away, whether it closed or the broker restarted, for 7 days in a row; a message fails before that only if the subagent is cancelled or gone, that session ends, or a size limit is reached. The size limits, 32 MiB per subagent and 256 MiB per broker, count what each message takes in the store, also across a broker restart, and the local file gives that space back once no message waits. When a subagent's queues merge as the session that launched it comes back, every message is kept and new messages to it are refused until it is back under the limit, and a message the local file has no room for is refused with the size-limit reason. Brokers and clients of earlier versions keep working, and ignore the new store ([#5999](https://github.com/bastani-inc/atomic/issues/5999)).

### Changed

- Sessions of Atomic 0.9.x and 0.10.0 keep messaging each other through whichever broker is running: the protocol range is unchanged. 0.9.x workflows keep running while a 0.10.0 broker is running: it acknowledges their stage routes without keeping them, and never closes a 0.9.x session's connection over a workflow request. Their started stages are ordinary sessions in the run's `workflow:<runId>` group, reached by ID and name from that group. Messages sent to a stage that has not started are not queued for it: its `workflow:` path gets `Session not found`. A `workflow:` group is an ordinary group on a 0.10.0 broker. A 0.9.x run's notice that a message an earlier broker queued for a stage will not be delivered goes on as an ordinary send, so it reaches a sender in the run's group. A 0.10.0 session on a 0.9.x broker sends no workflow request and ignores the workflow rows that broker lists. See [Mixed versions and workflows](https://docs.bastani.ai/intercom/operations#mixed-versions-and-workflows) ([#5947](https://github.com/bastani-inc/atomic/pull/5947)).
- An interactive session now joins Intercom in the background a few seconds after it starts, so any other session in its group can list it and `send` or `ask` it before it has used Intercom itself. Before, a session that had never used Intercom was missing from `intercom list` and a send to it returned `Session not found`. Its first screen and first prompt do not wait for the join, and it registers under the same name and group as before. In a folder that is not trusted it joins only once you trust the folder or its first prompt starts. If the broker cannot be reached or started, it tries again silently after 1, 2, 5, 10 and 30 seconds, then joins on its next Intercom use. Print (`-p`), JSON, RPC and SDK sessions, subagents, and interactive sessions whose tool selection leaves out `intercom` still join on first use. Set `"joinAtStartup": false` in Intercom's `config.json`, or `ATOMIC_INTERCOM_JOIN_AT_STARTUP=0`, to keep interactive sessions joining on first use too. Sessions of earlier versions reach these sessions without updating ([#6037](https://github.com/bastani-inc/atomic/pull/6037)).

### Fixed

- Reconnecting to Intercom no longer leaves a false reservation warning for a released subagent when the broker can confirm it still holds sends for that release. Checking the hold does not extend it or send another wake ([#5641](https://github.com/bastani-inc/atomic/issues/5641)).

## [0.10.0-alpha.1] - 2026-11-20

### Breaking Changes

- Workflows were removed in Atomic 0.10.0, and with them Intercom's workflow stage targets. `send`, `ask` and `reply` answer a `workflow:<rootRunId>/...` target as any unknown name, with `Session not found`, and never send it on; `intercom list` shows no workflow stage or future-stage rows, and the codemode `list` result no longer has a `workflowStages` field. Send to a session by its name or ID instead ([#5947](https://github.com/bastani-inc/atomic/pull/5947)).
- A `workflow:<rootRunId>` group is now an ordinary group: any session can list, peek at and join it, and no session controls a run's stages without joining. A queued send no longer carries `prediction`, `unexpected` or `suggestion` ([#5947](https://github.com/bastani-inc/atomic/pull/5947)).
- Removed the workflow-only API from `IntercomClient`: `registerPendingStageRoute`, `registerPendingStageRouteAcknowledged`, `withdrawPendingStageRoute`, `claimWorkflowInvocation`, `registerLiveWorkflowStageRoute`, `respondPendingStageMessage`, `respondPendingStageNotification`, `sendPendingStageNotification`, the `multiplexesPendingStageRoutes` option, `IntercomPendingStageRouteRefusedError`, `SessionDirectory.workflowStages` and `workflowFutureStages`, and the `liveRoute` of a hosted session with its `liveRouteRefusal`. `StageRecipientReleasedError`, `isStageRecipientReleasedError` and the `recipient_stage_released` code with its `StageRecipientReleasedCode` type are removed from `@bastani/intercom`, and Intercom no longer raises `IntercomBrokerSuccessorTimeoutError`, which only workflow route connections did ([#5947](https://github.com/bastani-inc/atomic/pull/5947)).

### Added

- A `send` or `ask` to a subagent that completed or failed resumes it instead of being refused: the call returns at once with the message queued, the session that launched the subagent resumes it with its own model, tools and agent, and the subagent gets the message, then a prompt naming its sender. An `ask` gets its reply later as a message. A subagent that was paused or quit is not resumed: the message is queued and reaches it after what its launching session continues it with. Killed subagents, senders outside the subagent's group, pattern sends and older clients get the answers they got before; resumes by messages are bounded per subagent and per chain of agents waking each other, and a message that cannot reach the subagent after all comes back to its sender as a delivery failure ([#5999](https://github.com/bastani-inc/atomic/issues/5999)).
- Messages queued for a subagent that finished or was paused survive an Intercom broker restart, including a crash or a machine restart. The broker writes each one, before it tells its sender it is queued, to `ended-child-queue.sqlite` in the Intercom directory, or to the shared database when a shared `storage` is selected. After a restart, each reaches its subagent once and in order when the session that launched it resumes or continues it, an `ask` still gets its reply, and the limits on how often messages resume a subagent still count. The session that launched a subagent is waited for while it is away, whether it closed or the broker restarted, for 7 days in a row; a message fails before that only if the subagent is cancelled or gone, that session ends, or a size limit is reached. The size limits, 32 MiB per subagent and 256 MiB per broker, count what each message takes in the store, also across a broker restart, and the local file gives that space back once no message waits. When a subagent's queues merge as the session that launched it comes back, every message is kept and new messages to it are refused until it is back under the limit, and a message the local file has no room for is refused with the size-limit reason. Brokers and clients of earlier versions keep working, and ignore the new store ([#5999](https://github.com/bastani-inc/atomic/issues/5999)).

### Changed

- Sessions of Atomic 0.9.x and 0.10.0 keep messaging each other through whichever broker is running: the protocol range is unchanged. 0.9.x workflows keep running while a 0.10.0 broker is running: it acknowledges their stage routes without keeping them, and never closes a 0.9.x session's connection over a workflow request. Their started stages are ordinary sessions in the run's `workflow:<runId>` group, reached by ID and name from that group. Messages sent to a stage that has not started are not queued for it: its `workflow:` path gets `Session not found`. A `workflow:` group is an ordinary group on a 0.10.0 broker. A 0.9.x run's notice that a message an earlier broker queued for a stage will not be delivered goes on as an ordinary send, so it reaches a sender in the run's group. A 0.10.0 session on a 0.9.x broker sends no workflow request and ignores the workflow rows that broker lists. See [Mixed versions and workflows](https://docs.bastani.ai/intercom/operations#mixed-versions-and-workflows) ([#5947](https://github.com/bastani-inc/atomic/pull/5947)).
- An interactive session now joins Intercom in the background a few seconds after it starts, so any other session in its group can list it and `send` or `ask` it before it has used Intercom itself. Before, a session that had never used Intercom was missing from `intercom list` and a send to it returned `Session not found`. Its first screen and first prompt do not wait for the join, and it registers under the same name and group as before. In a folder that is not trusted it joins only once you trust the folder or its first prompt starts. If the broker cannot be reached or started, it tries again silently after 1, 2, 5, 10 and 30 seconds, then joins on its next Intercom use. Print (`-p`), JSON, RPC and SDK sessions, subagents, and interactive sessions whose tool selection leaves out `intercom` still join on first use. Set `"joinAtStartup": false` in Intercom's `config.json`, or `ATOMIC_INTERCOM_JOIN_AT_STARTUP=0`, to keep interactive sessions joining on first use too. Sessions of earlier versions reach these sessions without updating ([#6037](https://github.com/bastani-inc/atomic/pull/6037)).

### Fixed

- Reconnecting to Intercom no longer leaves a false reservation warning for a released subagent when the broker can confirm it still holds sends for that release. Checking the hold does not extend it or send another wake ([#5641](https://github.com/bastani-inc/atomic/issues/5641)).

## [0.9.90] - 2026-11-19

### Added

- In fullscreen mode, a click on a key in the intercom session list's and message dialog's hint rows, such as `Enter: Send` or `Escape: Close`, presses that key

### Fixed

- The bundled intercom skill now teaches answering a sender outside your groups (up to 3 messages within 30 minutes of its latest message, and the refusal once that path closes), and no longer tells the model that Intercom works on one machine only: with multi-node routing, sessions on machines that share storage message each other, and ungrouped sessions join their project group.
- A finished workflow run's pending-stage route that the workflows extension withdraws is no longer registered again after a broker reconnect, and its route connection closes once no other run's route uses it, so a long session no longer keeps one connection per finished run. Transferring a nested workflow to another host now releases its stage route without disconnecting the parent or siblings. An older broker still retires routes when their connection closes ([#5492](https://github.com/bastani-inc/atomic/issues/5492), [#5561](https://github.com/bastani-inc/atomic/issues/5561))
- A delayed announcement or reconnect no longer registers an earlier workflow stage’s chat route over its successor. Unless replaced, the released stage keeps its listed ID while answering asks in order and after its chat closes again ([#5577](https://github.com/bastani-inc/atomic/issues/5577)).

## [0.9.90-alpha.1] - 2026-11-19

### Added

- In fullscreen mode, a click on a key in the intercom session list's and message dialog's hint rows, such as `Enter: Send` or `Escape: Close`, presses that key

### Fixed

- The bundled intercom skill now teaches answering a sender outside your groups (up to 3 messages within 30 minutes of its latest message, and the refusal once that path closes), and no longer tells the model that Intercom works on one machine only: with multi-node routing, sessions on machines that share storage message each other, and ungrouped sessions join their project group.
- A finished workflow run's pending-stage route that the workflows extension withdraws is no longer registered again after a broker reconnect, and its route connection closes once no other run's route uses it, so a long session no longer keeps one connection per finished run ([#5492](https://github.com/bastani-inc/atomic/issues/5492))
- Transferring a nested workflow to another host now releases its stage route without disconnecting the parent or siblings. An older broker still retires routes when their connection closes ([#5561](https://github.com/bastani-inc/atomic/issues/5561)).
- A delayed announcement or reconnect no longer registers an earlier workflow stage’s chat route over its successor. Unless replaced, the released stage keeps its listed ID while answering asks in order and after its chat closes again ([#5577](https://github.com/bastani-inc/atomic/issues/5577)).

## [0.9.89] - 2026-11-18

### Added

- Reach policies: a session whose SDK host set `createAgentSession({ intercom: { group, reachable } })` registers its home and reachable groups with the broker, which refuses every list, peek, `groups`, join, leave, presence update, send and ask outside them, never queues a refused send, and keeps reach one way while always delivering a reply to a received ask. The policy is registered again after a reconnect or broker restart, a live `setReachable` applies from the session's next call, and the session's workflow stages and subagents reach only their own groups. Sends and asks keep the reach in force when the broker reads them, including while held for a starting or restoring subagent across machines, and an unknown outcome is not retried under a different reach. Narrowing reach during registration does not prevent connecting. Broker protocol 4; an older broker is replaced, and one that can't be fails the session's connection with `IntercomReachUnsupportedError` ([#5352](https://github.com/bastani-inc/atomic/issues/5352))

### Changed

- Incoming messages and Intercom/Supervisor calls use shared compact transcript blocks. Message bodies render Markdown with inert links, long bodies expand with the configured tool-output key, and supervisor framing stays in the header instead of repeating machine instructions in the body. Older peers and saved messages without display metadata retain their full sanitized body ([#5224](https://github.com/bastani-inc/atomic/issues/5224))

### Fixed

- Starting or reaching the broker, its spawn lock and its configuration no longer block the session's event loop
- A supervisor reply with a long run of whitespace after a code fence no longer stalls reply parsing
- Fixed a workflow stage being unable to answer the session that launched its run. The stage saw who had written to it, but `send` to that name failed with `Session not found`, because the launcher is outside the run's group. Now a session that received a message from a sender outside its groups can answer that sender with `send` or `ask`, using the name or ID the message shows. The same applies to a supervisor answering its child and to a child answering its supervisor. The return path leads only to the session that wrote: a different session that later takes its name or ID gets nothing, and the path closes when the sender quits for good. It allows at most 3 messages within 30 minutes of the sender's latest message; a retried or re-delivered message opens nothing, and a stage that started after the message was queued for it counts from its start. A stage that took its route while its host was still queuing the message can answer too. A sibling stage the message did not address gains nothing, pattern sends (a name glob or `subagents:*`) never use the path, and listing is unchanged. It works the same with multi-node routing, including an answer to a sender that went offline.
- Fixed a later message from a sender sometimes reaching a session before an earlier message from the same sender. A message arriving while the session was busy waited until it went idle, while a later one could be admitted at once, for example when the session had started waiting on a task, two messages arrived together, or a closed workflow stage relayed one to its owner. Every way a message reaches a session now keeps one sender's messages in the order they arrived, including when an earlier message takes longer to save, and a finished subagent's completion notice follows every message that reached its parent before it.
- Fixed a multi-node Intercom broker on Windows freezing for seconds as it started, up to 30 s on a loaded host ([#5252](https://github.com/bastani-inc/atomic/issues/5252)). It read its host's identity and the start time of an earlier instance's process by running PowerShell and `reg` synchronously, so nothing else in the broker ran meanwhile, including the sessions connecting to it. These commands now run without blocking it. A process reads its host's identity once and every broker it starts uses it.
- Fixed sends to a subagent that was launching, being resumed, or being relaunched after a restart failing with `Session not found` until it registered, or with "has not reconnected to Intercom" after a restart. Sends to it by name, from its launching session or any session in its group, now wait for it until it registers. They then reach it once each, in order, before its first turn, as context for that turn. A subagent whose start fails tells the waiting senders why. A message to a subagent that was still starting under a supervisor on another machine also no longer fails with `Session not found` instead of waiting for the subagent. With multi-node routing, the broker confirmed the subagent's reservation to its supervisor before other machines' brokers could see it, so a session that sent to the subagent right away, on another machine, found nothing to wait for. The broker now waits up to 2.5 s for other machines to be able to find the reservation, and that of a released subagent, before it confirms it. If the shared database fails the write or does not answer in that time, the confirmation says the reservation is not published yet: it holds sends on the supervisor's machine at once, and the broker writes it again at each lease renewal (every 10 s) until other machines can find it, unless first the subagent connects, the reservation is released, or a newer reservation of the subagent replaces it. Such a reservation is not written afterwards, and a retry that was already writing when that happened ends what it wrote. Before, a failed write was never tried again, so sessions on other machines kept getting `Session not found` for that subagent ([#5352](https://github.com/bastani-inc/atomic/issues/5352))
- Fixed a subagent failing to start with `Extension startup failed: …intercom…: Invalid supervisor authorization` when the session that launched it had released or restarted since, as a workflow stage that finishes its turn does. The broker's refusal of a stale supervisor capability no longer ends the child's start: the child keeps registering with the capability for up to 30 seconds, as after a broker restart where a child reconnects before its supervisor has restored it, and keeps it once its supervisor is back. A capability still refused after that, such as a forged one or one whose supervisor has gone, is dropped: the child registers without it and its start goes on. `contact_supervisor` then reports that its supervisor authorization was refused, and the child offers the capability again on its next connection.
- Fixed sibling custom agent directories (`ATOMIC_CODING_AGENT_DIR`) resolving relative shared `storage` paths and the default `storage.sqlite` file in their parent directory instead of inside `<agentDir>`, while keeping `~/.atomic` for the default `~/.atomic/agent` and preserving an adopted parent store ([#5242](https://github.com/bastani-inc/atomic/issues/5242))
- With multi-node routing, a reply sent right after the broker that kept its question's only route crashed is refused as retryable again (`route_unavailable`, "try again") when the shared database is slow. Before, a slow lookup skipped that check, so the reply got the final "Pending question route does not authorize this public reply" and was never retried. If the database stops answering during that check, the reply is refused as retryable within 5 s, where before it could wait for good. A reply that no route could authorize is still refused for good ([#4997](https://github.com/bastani-inc/atomic/issues/4997)).
- With multi-node routing, a send to a session on another broker that quit cleanly just before is again reported as queued for its return, instead of waiting out the receipt wait and being reported uncertain. The recipient's broker could claim the message for the session in the moment it left, and that claim, which never reached the session, counted as an attempt to deliver it.

## [0.9.89-alpha.2] - 2026-11-18

### Fixed

- With multi-node routing, a reply sent right after the broker that kept its question's only route crashed is refused as retryable again (`route_unavailable`, "try again") when the shared database is slow. Before, a slow lookup skipped that check, so the reply got the final "Pending question route does not authorize this public reply" and was never retried. If the database stops answering during that check, the reply is refused as retryable within 5 s, where before it could wait for good. A reply that no route could authorize is still refused for good ([#4997](https://github.com/bastani-inc/atomic/issues/4997)).
- Fixed a message to a subagent that was still starting under a supervisor on another machine sometimes failing with `Session not found` instead of waiting for the subagent. With multi-node routing, the broker confirmed the subagent's reservation to its supervisor before other machines' brokers could see it, so a session that sent to the subagent right away, on another machine, found nothing to wait for. The broker now waits up to 2.5 s for other machines to be able to find the reservation, and that of a released subagent, before it confirms it. If the shared database fails the write or does not answer in that time, the confirmation says the reservation is not published yet: it holds sends on the supervisor's machine at once, and the broker writes it again at each lease renewal (every 10 s) until other machines can find it, unless first the subagent connects, the reservation is released, or a newer reservation of the subagent replaces it. Such a reservation is not written afterwards, and a retry that was already writing when that happened ends what it wrote. Before, a failed write was never tried again, so sessions on other machines kept getting `Session not found` for that subagent ([#5352](https://github.com/bastani-inc/atomic/issues/5352))
- With multi-node routing, a send to a session on another broker that quit cleanly just before is again reported as queued for its return, instead of waiting out the receipt wait and being reported uncertain. The recipient's broker could claim the message for the session in the moment it left, and that claim, which never reached the session, counted as an attempt to deliver it.

## [0.9.89-alpha.1] - 2026-11-18

### Added

- Reach policies: a session whose SDK host set `createAgentSession({ intercom: { group, reachable } })` registers its home and reachable groups with the broker, which refuses every list, peek, `groups`, join, leave, presence update, send and ask outside them, never queues a refused send, and keeps reach one way while always delivering a reply to a received ask. The policy is registered again after a reconnect or broker restart, a live `setReachable` applies from the session's next call, and the session's workflow stages and subagents reach only their own groups. Sends and asks keep the reach in force when the broker reads them, including while held for a starting or restoring subagent across machines, and an unknown outcome is not retried under a different reach. Narrowing reach during registration does not prevent connecting. Broker protocol 4; an older broker is replaced, and one that can't be fails the session's connection with `IntercomReachUnsupportedError` ([#5352](https://github.com/bastani-inc/atomic/issues/5352))

### Changed

- Incoming messages and Intercom/Supervisor calls use shared compact transcript blocks. Message bodies render Markdown with inert links, long bodies expand with the configured tool-output key, and supervisor framing stays in the header instead of repeating machine instructions in the body. Older peers and saved messages without display metadata retain their full sanitized body ([#5224](https://github.com/bastani-inc/atomic/issues/5224))

### Fixed

- Starting or reaching the broker, its spawn lock and its configuration no longer block the session's event loop
- A supervisor reply with a long run of whitespace after a code fence no longer stalls reply parsing
- Fixed a workflow stage being unable to answer the session that launched its run. The stage saw who had written to it, but `send` to that name failed with `Session not found`, because the launcher is outside the run's group. Now a session that received a message from a sender outside its groups can answer that sender with `send` or `ask`, using the name or ID the message shows. The same applies to a supervisor answering its child and to a child answering its supervisor. The return path leads only to the session that wrote: a different session that later takes its name or ID gets nothing, and the path closes when the sender quits for good. It allows at most 3 messages within 30 minutes of the sender's latest message; a retried or re-delivered message opens nothing, and a stage that started after the message was queued for it counts from its start. A stage that took its route while its host was still queuing the message can answer too. A sibling stage the message did not address gains nothing, pattern sends (a name glob or `subagents:*`) never use the path, and listing is unchanged. It works the same with multi-node routing, including an answer to a sender that went offline.
- Fixed a later message from a sender sometimes reaching a session before an earlier message from the same sender. A message arriving while the session was busy waited until it went idle, while a later one could be admitted at once, for example when the session had started waiting on a task, two messages arrived together, or a closed workflow stage relayed one to its owner. Every way a message reaches a session now keeps one sender's messages in the order they arrived, including when an earlier message takes longer to save, and a finished subagent's completion notice follows every message that reached its parent before it.
- Fixed a multi-node Intercom broker on Windows freezing for seconds as it started, up to 30 s on a loaded host ([#5252](https://github.com/bastani-inc/atomic/issues/5252)). It read its host's identity and the start time of an earlier instance's process by running PowerShell and `reg` synchronously, so nothing else in the broker ran meanwhile, including the sessions connecting to it. These commands now run without blocking it. A process reads its host's identity once and every broker it starts uses it.
- Fixed sends to a subagent that was launching, being resumed, or being relaunched after a restart failing with `Session not found` until it registered, or with "has not reconnected to Intercom" after a restart. Sends to it by name, from its launching session or any session in its group, now wait for it until it registers. They then reach it once each, in order, before its first turn, as context for that turn. A subagent whose start fails tells the waiting senders why.
- Fixed a subagent failing to start with `Extension startup failed: …intercom…: Invalid supervisor authorization` when the session that launched it had released or restarted since, as a workflow stage that finishes its turn does. The broker's refusal of a stale supervisor capability no longer ends the child's start: the child keeps registering with the capability for up to 30 seconds, as after a broker restart where a child reconnects before its supervisor has restored it, and keeps it once its supervisor is back. A capability still refused after that, such as a forged one or one whose supervisor has gone, is dropped: the child registers without it and its start goes on. `contact_supervisor` then reports that its supervisor authorization was refused, and the child offers the capability again on its next connection.
- Fixed sibling custom agent directories (`ATOMIC_CODING_AGENT_DIR`) resolving relative shared `storage` paths and the default `storage.sqlite` file in their parent directory instead of inside `<agentDir>`, while keeping `~/.atomic` for the default `~/.atomic/agent` and preserving an adopted parent store ([#5242](https://github.com/bastani-inc/atomic/issues/5242))

## [0.9.88] - 2026-11-16

### Added

- Codemode scripts can call `intercom` with `list`, `status`, `pending`, and `send`. `list` and `status` resolve to session entries (`sessionId`, `name`, `cwd`, `state`, `groups`, `replyCapability`), and each `send` to its delivery outcome. Scripts may send only to exact targets: globs, `*`, `subagents:` targets and workflow path patterns are refused, and `ask`, `reply`, `join`, `leave` and the other actions fail with a pointer to the direct tool ([#5087](https://github.com/bastani-inc/atomic/issues/5087))
- On PostgreSQL, a broker learns at once that a message or an outcome is waiting for it, through `LISTEN`/`NOTIFY`, instead of at its next half-second check, which stays as the fallback ([#5103](https://github.com/bastani-inc/atomic/issues/5103))

### Changed

- An Intercom `send` to a session-name glob that matches more than one session, `*` alone included, now needs `broadcast: true`. Without it nothing is sent, and the error lists every match so you can send to one by its exact name. A glob that matches exactly one session still sends, and `subagents:*`, `subagents:<runId>/*` and `workflow:` paths still reach every match without the flag. Migration: add `broadcast: true` to sends meant for every match ([#5202](https://github.com/bastani-inc/atomic/issues/5202))

### Fixed

- Fixed concurrent Intercom startups starting duplicate brokers while recovering stale locks. Spawn lock replacement, renewal, handoff and release now share an operating-system advisory mutex and recheck ownership. Lock records are published whole through hard links where supported; otherwise writer markers protect incomplete records without mistaking reused file identities or process IDs for ownership. A resumed spawner refreshes an aged lease before relying on it, and transient lock-read failures are retried so a new lock is not left blocking startup. Broker socket replacement uses generation directories, checks ownership before socket operations, and waits for older brokers' takeover tokens without blocking the event loop. Locks whose holder cannot be checked, including unreadable locks and generation-owner records, are left untouched. When the filesystem can identify the file, they are refused after 30 seconds with recovery advice naming the relevant lock, token, marker files or generation directory. Failures to inspect a file's identity do not accrue a refusal deadline or inherit an earlier one. An idle broker may leave one harmless `broker.sock.replace.lock.gen<N>` directory containing a released marker ([#5220](https://github.com/bastani-inc/atomic/issues/5220))
- Fixed one Intercom broadcast reaching a session many times when the session hosts finished workflow stages. A `send` to a name glob with `broadcast: true` gives each match its own copy. A finished stage, listed as `closed · reply: post-mortem only`, passes its copy on to the session hosting it. So a broadcast that matched that session and 99 of its finished stages was shown to it 100 times. Every copy of one pattern send now carries the same broadcast id, and a session shows each broadcast once. A finished stage does not pass on a copy its host already has, including a stage that has finished but is not yet released, which passes on a message that arrives after it finished by a different route than a released stage uses. Messages from older versions carry no broadcast id and are delivered as before ([#5291](https://github.com/bastani-inc/atomic/pull/5291), [#5297](https://github.com/bastani-inc/atomic/pull/5297))
- Fixed a broker restarted on a loaded host sometimes not superseding the instance it replaced ([#5252](https://github.com/bastani-inc/atomic/issues/5252)). Sends to that instance's sessions came back uncertain after the receipt wait for up to 30 s, and asks to a recipient that ended with it were never failed as unavailable. There were three causes:
  - A broker reads its host's identity when it starts. On Windows that runs PowerShell, which a loaded host can keep from answering within 10 s. A broker that missed the identity got a different instance key than the one before it. Host commands that fail to answer are now run up to three times.
  - The killed instance looked alive when the host had given its process id to another process, which Windows does within seconds when many processes start. On Windows a broker now reads when that process started. An earlier instance whose id now belongs to a process that started after it is retired. So is one whose start cannot be read, as when a short-lived process held the id.
  - A broker restarted more than 30 s after its earlier instance last renewed its leases, as a loaded host can delay it, never retired that instance, because its leases had gone stale. Its recipients were then not failed as lost for an hour. Stale leases of an earlier instance are now retired too.
- Fixed a reply to an ask sometimes being refused with `Pending question route does not authorize this public reply` when the recipient answered at once, for example a released workflow stage answering an ask ([#5252](https://github.com/bastani-inc/atomic/issues/5252)). The broker opens an ask's reply route once its write to the recipient is confirmed, and on a loaded host it could read the reply before that. A reply to an ask whose write is not confirmed yet now waits for the confirmation.
- Intercom's broker stores run no DDL when their schema is current on PostgreSQL, so a broker connects with a runtime role that has only DML privileges ([#5218](https://github.com/bastani-inc/atomic/issues/5218))
- Fixed a subagent whose `contact_supervisor` question failed, for example with `Session "<name>" ended before replying` after its supervisor ended, being shown the failure as its supervisor's reply. The call now fails with `Failed: <reason>` instead, whether the subagent was waiting or was released and woken by the failure, and an `interview_request` no longer tries to read the failure as the supervisor's answers ([#5188](https://github.com/bastani-inc/atomic/issues/5188))
- Fixed an Intercom ask that waited forever, with multi-node routing, when its recipient ended while its broker was killed before recording the departure: no broker learned that the recipient ended, so it looked like a session that might come back. A broker that restarts now marks the sessions its stopped instance hosted as lost until they register again, and an ask to a recipient still lost after 5 minutes (or whose presence went stale with no broker restarting, after an hour, since its host may only be asleep) fails once, for its asker on any broker, with `Session "<name>" is unavailable: its broker stopped and it has not come back within <N> minutes`. The failure carries `retryLater: true`, as asking again later may reach it. A recipient that comes back within that time answers as before, released subagents and sessions that left resumably keep their hold, and a session that comes back after its ask failed cannot answer it a second time ([#5154](https://github.com/bastani-inc/atomic/issues/5154))
- Fixed an Intercom asker that was told twice that its ask failed, with multi-node routing, when the broker of its ended recipient crashed after queueing the asker's failure but before marking the ask as failed. The asker's own broker then failed the ask again, besides delivering the queued failure. A broker now leaves a failure that is already queued for an ask to that queued copy, and a session ignores a second copy of a reply or failure it already received, confirming it again if it saved it ([#5145](https://github.com/bastani-inc/atomic/issues/5145))
- Fixed a released subagent's asks that, with multi-node routing, stayed bound to its old session when a shared-storage error interrupted its registration as it woke: their askers never got `peer_rebound`, and the subagent's replies under its new session were refused until it left again. The broker now records the registration's storage steps (ending the subagent's reservations and moving its parked asks) before it runs them, reports a failed step and retries it at each renewal, about every 10 seconds, until it succeeds, giving up after 30 attempts. Moving the asks no longer waits for the reservations to end. When the reservations' order could not be read as the registration began, only the subagent's own capability reservation ends, so a release made meanwhile is never lost. The same holds for a session that turns terminal: when a storage error interrupted failing the asks delivered to it from other nodes, their askers were never told; the broker now retries that the same way ([#5138](https://github.com/bastani-inc/atomic/issues/5138))
- Fixed Intercom sends answered `queued` or failed with `delivery_failed` although their recipient was connected, in workflows with many stage sessions. The broker sent every presence change to every session of the group at once, so traffic grew with the square of the session count (268,200 frames and 103 MB for one burst of 150 sessions), and receipts and route acknowledgements waited behind it. The broker now gathers presence changes for each recipient for 50 ms and sends one update per changed session with its latest state, holds presence behind a socket's backlog of receipts, acknowledgements and messages for up to a second, and sends nothing for an update that changes nothing a peer sees, such as the identity sync of every Intercom tool call: the same burst now takes 22,350 frames and 8.9 MB. `list` still answers with the latest presence, and the frames keep their shape, so older clients converge on it too ([#5146](https://github.com/bastani-inc/atomic/issues/5146))
- Fixed an Intercom ask that showed both its reply and "Your ask <id> to <name> failed … ended before replying" when its recipient replied and ended at once. The broker now counts an ask as answered as soon as it sends the reply on, so the recipient ending while the asker is still saving the reply no longer fails it, and a session no longer shows a failure for an ask it already got the reply to. An ask whose recipient ends without replying still fails once ([#5095](https://github.com/bastani-inc/atomic/issues/5095))
- Fixed sends to a session that is away getting slower the more messages already waited for it, with multi-node routing: to tell the sender its message's place in the queue, the broker read and parsed every message still queued for that session, up to the 64 MiB queue limit, for each send. It now counts the place without reading any queued message, and a send that wakes a released subagent reads only its oldest waiting message ([#4896](https://github.com/bastani-inc/atomic/issues/4896))
- Fixed two sessions that could both start an Intercom broker when they found the broker gone and its spawn lock left behind at the same moment, for example when every session reconnected after the broker crashed: each could remove the lock the other had just taken. A stale spawn lock is now replaced by one session only, and only while it is still the lock that session found stale, so exactly one broker is started and a broker upgrade still replaces the broker once across sessions. The broker's socket replacement lock now follows the same rule ([#5132](https://github.com/bastani-inc/atomic/issues/5132))
- Fixed an Intercom ask that, with multi-node routing, could no longer be answered after its asker or its recipient resumed on the other broker. The recipient's reply was refused with "Pending question route does not authorize this public reply", and for an ask between two sessions that had shared a broker, a recipient that then ended failed nothing, so the asker waited forever. A reply is now authorized by the ask's route wherever it is recorded, an away session's asks are kept where either broker answers them, and each ask still gets exactly one outcome: the reply, or one failure when the recipient ends. This also holds for an ask between two connected sessions whose broker crashed, when one of them then comes back on the other broker, and for an ask answered on one broker while another broker that still kept a copy of it was down: the shared state remembers answered and failed asks for 8 days, so that copy is dropped instead of failing the ask again. A reply sent while the broker that keeps its ask's route is down is no longer refused for good: it fails with "Try again shortly" (`route_unavailable`), and is delivered once that broker is back ([#4997](https://github.com/bastani-inc/atomic/issues/4997))
- Fixed an Intercom reply refused with "Pending question route does not authorize this public reply" although its ask was still pending, when it reached a broker with multi-node routing right after its asker came back, for example after a broker restart: the broker could route to the asker before it had restored the asker's asks, which happens only once the asker's registration is saved to the shared storage. Such a reply now waits for that, and is delivered once the ask is restored. A reply still waiting after 5 seconds is refused with "Try again shortly" and `reasonCode: "route_unavailable"`, and the `intercom` tool marks it `retryLater`, so the reply can be sent again; a reply that no ask authorizes is still refused for good ([#5101](https://github.com/bastani-inc/atomic/issues/5101))
- Fixed the Intercom broker exiting, disconnecting every session, when it could not remove a delivered-message record because another process held its database write lock (for example an old and a new broker during an upgrade) or the disk failed. The broker now logs the failure and removes the record later, and the delete waits at most 50 ms for the lock instead of stalling every session on the broker for 5 seconds. The sender of a refused or undelivered message still gets its failure at once instead of waiting out its own timeout, and the sender's retry is not refused as uncertain. Fixed a workflow stage that could wait forever for its queued messages when a replaced session's failed Intercom warm-up took the retry slot first: the current session now always keeps its own warm-up retry ([#5096](https://github.com/bastani-inc/atomic/issues/5096))
- Fixed sends from other brokers that stalled for about 30 seconds, and reported their delivery as uncertain, after a broker was killed and restarted, with multi-node routing. A restarted broker now retires the leases and message claims its killed instance left behind as it starts, once that instance's process has exited on the same host, so a session that registers on it again receives sends from other brokers at once, a message that was in flight when the broker was killed is delivered again once, and a send to a session that has not come back yet is queued for it, as for any session that is away. A live broker on another machine with the same host name and home directory is never affected: machines are told apart by the Linux boot id, or on macOS and Windows by the OS machine id (or one Atomic saves once) with the boot (macOS's boot session id, Windows' exact boot time), so even clones of one image started together differ. Where none of these can be read, including other platforms, a restarted broker waits for the old leases to go stale as before, and without a reliable machine id nothing is retired early ([#5038](https://github.com/bastani-inc/atomic/issues/5038))
- Intercom messages and session details no longer pass 8-bit control sequences or bidirectional overrides to the terminal
- Fixed an Intercom ask to a released subagent that never failed when the subagent's owner left. With multi-node routing, an asker connected to another broker was never told; on one broker, an asker that was away, or any asker after a broker restart or crash, was never told either. When the owner ends, goes away or drops the subagent, every asker of an ask the subagent had not answered now gets one "Your ask <id> to <name> failed" message, on whichever broker it is connected to, and an away asker gets it once it is back. Also fixed with multi-node routing: a broker that stopped right after removing an ended recipient's ask route lost the asker's failure; a failure owed for an open ask was dropped when the asker's queue was at its limit; an asker whose replier ended right after replying got both the reply and "ended before replying"; and after a broker restart, a reply held for a released subagent did not wake it. ([#4992](https://github.com/bastani-inc/atomic/issues/4992))
- Fixed the Intercom broker exiting at startup, so no session could reach Intercom, when its agent directory put `intercom/broker.sock` past the Unix socket path limit (107 bytes on Linux, 103 on macOS), for example under a deep `ATOMIC_CODING_AGENT_DIR`. Node 22 silently bound a truncated path and the broker then failed with `ENOENT` on its own socket; Node 24 refused the path. Such a socket now lives in a private per-user directory, `atomic-intercom-<uid>` under the starting broker's `$XDG_RUNTIME_DIR` or temp directory, created owner-only and refused with an error naming it if another user owns it, others can enter it, or it is a symbolic link. The broker records the path it chose in `broker.sock.path` in the agent directory's `intercom` directory, so sessions with a different runtime or temp directory, such as a terminal and a service, reach the same broker; a recorded path that is not this user's socket for that agent directory is ignored; Windows pipe names past 256 characters are shortened the same way. A broker whose socket vanishes right after it binds now binds again instead of exiting, and a retiring broker removes its socket only under the socket lock, after checking the pid file and socket are still its own ([#5040](https://github.com/bastani-inc/atomic/issues/5040))
- Fixed multi-node Intercom routing that never started on PostgreSQL storage: the broker created its wake-up table with SQLite syntax, which Postgres rejects, so it reported "Intercom multi-node routing is unavailable" every time ([#5054](https://github.com/bastani-inc/atomic/issues/5054))
- Fixed Intercom brokers that open multi-node routing state on a new database prefix at the same time failing to start routing: the brokers now take turns creating the tables, indexes and added columns, so each one starts on SQLite, libSQL and PostgreSQL instead of running single-node until a retry succeeds ([#5054](https://github.com/bastani-inc/atomic/issues/5054))
- In multi-node mode, a session id is now granted and delivered to only the session that registered it
- Fixed an Intercom ask that was lost when the broker crashed while it handled its asker's departure, for example a released subagent's between turns, or its recipient's: the broker removed the ask's saved record before it saved the ask again for the asker's return. After the restart the recipient's reply was refused with "Session not found", and if the recipient ended, the subagent never learned of it. The same applied to an ask whose recipient closed to be resumed: its asker was neither answered nor told the ask failed. The broker now removes the old record only after the new one is saved, so the asker gets its reply, or one failure, when both are back ([#4829](https://github.com/bastani-inc/atomic/issues/4829))
- Fixed a failed ask that was lost for good when the asking session crashed after the failure arrived but before it saved it. A failure the broker sends for an ask (its recipient ended or can no longer answer, or the owner of the released subagent it asked left) is now delivered like a reply: it is kept until the asking session confirms it saved it, and sent again, once, when that session comes back. The same holds for a failed ask a woken released subagent is handed. Sessions from before the receipt protocol get the notice they always got ([#5004](https://github.com/bastani-inc/atomic/issues/5004))
- Fixed a failed-ask message that was lost when the Intercom broker crashed after an ask's recipient went away but before the broker handled the asker's own departure, for example a released subagent. When the recipient came back and ended after the restart, the asker never learned of it. The broker now saves the asker's return address with the ask as soon as the recipient goes away, so the asker gets exactly one "ended before replying" failure when it is back. An asker that is still connected when the recipient ends is told at once, as before, and an ask the broker can neither deliver nor hold is kept rather than dropped ([#4950](https://github.com/bastani-inc/atomic/issues/4950))
- Fixed an Intercom ask that never failed when, with multi-node routing, its recipient on another broker ended without replying. The asker now gets one "Your ask <id> to <name> failed" message, as on a single broker, also when it was away and comes back, and `pending` no longer lists the ask. A recipient whose owner released it keeps its asks open as before ([#4842](https://github.com/bastani-inc/atomic/issues/4842))
- Fixed a released subagent's ask that, with multi-node routing, could no longer be answered or failed 10 minutes after the release. Its question is now kept as long as other asks of an away session, so a late reply still reaches the subagent through its owner, and a recipient that ends fails the ask once, through the owner ([#4852](https://github.com/bastani-inc/atomic/issues/4852))
- Fixed sends to a session that reconnected to the same broker before its old connection was noticed gone being queued for up to 20 seconds instead of delivered, with multi-node routing: the old connection leaving no longer ends the live session's presence ([#4842](https://github.com/bastani-inc/atomic/issues/4842))
- Fixed a `workflow:` target with many `**` segments stalling the shared Intercom broker for every session on the machine: stage patterns now match in time proportional to pattern length times stage depth, and a `workflow:` target longer than 1024 characters or with more than 64 segments is refused with an error that states the limit ([#4843](https://github.com/bastani-inc/atomic/issues/4843))
- Fixed Intercom messages and queues that could grow without bound: a message's text is limited to 1 MiB and its text plus attachments to 8 MiB, refused by both the `intercom` tool and the broker; with multi-node routing, one session can have at most 1,000 queued messages or 64 MiB waiting for it, and messages queued for a session that does not return within the 7-day known-session retention expire undelivered. A send past a limit is refused with an error that states it, and messages already queued are kept ([#4896](https://github.com/bastani-inc/atomic/issues/4896))
- Fixed an Intercom ask between two connected sessions that could no longer be answered or failed after the broker restarted, whether through `atomic intercom restart`, a lost socket path, SIGTERM or a crash. The recipient's reply was refused with "Pending question route does not authorize this public reply", and if the recipient ended, the asker waited forever. The broker now writes each live ask to its durable away-ask file when the ask is recorded, including asks parked for a released subagent and failed-ask messages held for one, and removes it once the ask is answered, failed or taken up. The next broker keeps these asks as it keeps away asks. The reply is accepted, or the asker gets exactly one failure when the recipient ends. After a restart, only the session that proves it is the asker or the recipient by its return address takes the ask up, answers it or fails it. A released subagent's unanswered asks are kept the same way, so after a restart the subagent gets its reply, or one failure, when it is back ([#4829](https://github.com/bastani-inc/atomic/issues/4829), [#4852](https://github.com/bastani-inc/atomic/issues/4852))
- Fixed Intercom asks and held replies that the broker silently dropped once 10,000 were waiting for away sessions on the machine: the asker waited forever, and the recipient's later reply was refused. Nothing waiting for an away session is dropped to make room any more. Instead, at most 1,000 asks wait for one away recipient; an ask past that is not kept, and its asker gets one "Your ask <id> to <name> failed" message at once saying the recipient's queue is full. A reply held for an away asker always takes the place of the ask it answers, so it is never refused or dropped. A released subagent's ask refused because the broker's 10,000 released-subagent reply routes are full now fails to the subagent the same way, through its owner, which wakes it, instead of leaving it waiting. A session that ends or leaves with many asks waiting on it no longer stalls the broker for other sessions (on Windows, long enough for them to time out): the broker now saves those asks and their failures in one write instead of one per ask ([#4996](https://github.com/bastani-inc/atomic/issues/4996))
- Security: Intercom messages from other sessions can no longer control your terminal. Message text, headings, sender names and paths, attachments, session lists and tool results are shown without their terminal control sequences, and the broker closes a connection that declares a frame larger than 64 MiB instead of buffering it ([#4889](https://github.com/bastani-inc/atomic/issues/4889))
- Fixed held sends to departed children and sends waiting on a recipient's save being held longer, or released early, after a wall-clock step: their waits now use the monotonic clock ([#5058](https://github.com/bastani-inc/atomic/issues/5058))
- Fixed a received Intercom message being added whole to the recipient's context and saved session: a message whose text and attachments total more than 50 KB, such as one from an older Atomic version without the send limits, is now saved to a file in the session's directory, and the recipient sees a short preview with the file's path, like an oversized tool result. Live, held, and resumed messages are all bounded ([#4907](https://github.com/bastani-inc/atomic/issues/4907))
- Fixed Intercom message previews, pending-ask lists, recovered message bodies and restoring-recipient reasons cutting an emoji in half at the length limit, which showed up as `�` or a raw `\ud83d` escape. The broker log excerpt shown when the broker fails to start no longer opens with `�` ([#5097](https://github.com/bastani-inc/atomic/issues/5097))
- Fixed replies held for an Intercom session from before the receipt protocol being dropped when its connection closed while it registered: they are now kept and delivered when it connects again ([#5149](https://github.com/bastani-inc/atomic/issues/5149))
- Fixed sends to a session that is away slowing down, with multi-node routing, as larger messages queued for it: to check the recipient's queue limit of 1,000 messages or 64 MiB, the broker read every message already queued for it, up to the whole 64 MiB, on each send. It now checks the limit without reading any queued message. Each queued send also takes one database commit instead of two, which halves its disk syncs, and a send refused at the limit writes nothing ([#4896](https://github.com/bastani-inc/atomic/issues/4896))
- Fixed an Intercom broadcast to many sessions missing most of them. A `send` to a name glob with `broadcast: true` looked up the session list again for each recipient, so one broadcast that matched 232 sessions made 232 lookups at once, and 132 of its sends failed with `List sessions timeout`. A pattern send now looks up the session list once, finds every recipient in it, and sends to at most 16 recipients at a time. The result still lists each recipient's outcome ([#5297](https://github.com/bastani-inc/atomic/pull/5297))

## [0.9.88-alpha.1] - 2026-11-16

### Added

- Codemode scripts can call `intercom` with `list`, `status`, `pending`, and `send`. `list` and `status` resolve to session entries (`sessionId`, `name`, `cwd`, `state`, `groups`, `replyCapability`), and each `send` to its delivery outcome. Scripts may send only to exact targets: globs, `*`, `subagents:` targets and workflow path patterns are refused, and `ask`, `reply`, `join`, `leave` and the other actions fail with a pointer to the direct tool ([#5087](https://github.com/bastani-inc/atomic/issues/5087))
- On PostgreSQL, a broker learns at once that a message or an outcome is waiting for it, through `LISTEN`/`NOTIFY`, instead of at its next half-second check, which stays as the fallback ([#5103](https://github.com/bastani-inc/atomic/issues/5103))

### Changed

- An Intercom `send` to a session-name glob that matches more than one session, `*` alone included, now needs `broadcast: true`. Without it nothing is sent, and the error lists every match so you can send to one by its exact name. A glob that matches exactly one session still sends, and `subagents:*`, `subagents:<runId>/*` and `workflow:` paths still reach every match without the flag. Migration: add `broadcast: true` to sends meant for every match ([#5202](https://github.com/bastani-inc/atomic/issues/5202))

### Fixed

- Fixed concurrent Intercom startups starting duplicate brokers while recovering stale locks. Spawn lock replacement, renewal, handoff and release now share an operating-system advisory mutex and recheck ownership. Lock records are published whole through hard links where supported; otherwise writer markers protect incomplete records without mistaking reused file identities or process IDs for ownership. A resumed spawner refreshes an aged lease before relying on it, and transient lock-read failures are retried so a new lock is not left blocking startup. Broker socket replacement uses generation directories, checks ownership before socket operations, and waits for older brokers' takeover tokens without blocking the event loop. Locks whose holder cannot be checked, including unreadable locks and generation-owner records, are left untouched. When the filesystem can identify the file, they are refused after 30 seconds with recovery advice naming the relevant lock, token, marker files or generation directory. Failures to inspect a file's identity do not accrue a refusal deadline or inherit an earlier one. An idle broker may leave one harmless `broker.sock.replace.lock.gen<N>` directory containing a released marker ([#5220](https://github.com/bastani-inc/atomic/issues/5220))
- Fixed one Intercom broadcast reaching a session many times when the session hosts finished workflow stages. A `send` to a name glob with `broadcast: true` gives each match its own copy. A finished stage, listed as `closed · reply: post-mortem only`, passes its copy on to the session hosting it. So a broadcast that matched that session and 99 of its finished stages was shown to it 100 times. Every copy of one pattern send now carries the same broadcast id, and a session shows each broadcast once. A finished stage does not pass on a copy its host already has. Messages from older versions carry no broadcast id and are delivered as before ([#5291](https://github.com/bastani-inc/atomic/pull/5291))
- Fixed a broker restarted on a loaded host sometimes not superseding the instance it replaced ([#5252](https://github.com/bastani-inc/atomic/issues/5252)). Sends to that instance's sessions came back uncertain after the receipt wait for up to 30 s, and asks to a recipient that ended with it were never failed as unavailable. There were three causes:
  - A broker reads its host's identity when it starts. On Windows that runs PowerShell, which a loaded host can keep from answering within 10 s. A broker that missed the identity got a different instance key than the one before it. Host commands that fail to answer are now run up to three times.
  - The killed instance looked alive when the host had given its process id to another process, which Windows does within seconds when many processes start. On Windows a broker now reads when that process started. An earlier instance whose id now belongs to a process that started after it is retired. So is one whose start cannot be read, as when a short-lived process held the id.
  - A broker restarted more than 30 s after its earlier instance last renewed its leases, as a loaded host can delay it, never retired that instance, because its leases had gone stale. Its recipients were then not failed as lost for an hour. Stale leases of an earlier instance are now retired too.
- Fixed a reply to an ask sometimes being refused with `Pending question route does not authorize this public reply` when the recipient answered at once, for example a released workflow stage answering an ask ([#5252](https://github.com/bastani-inc/atomic/issues/5252)). The broker opens an ask's reply route once its write to the recipient is confirmed, and on a loaded host it could read the reply before that. A reply to an ask whose write is not confirmed yet now waits for the confirmation.
- Intercom's broker stores run no DDL when their schema is current on PostgreSQL, so a broker connects with a runtime role that has only DML privileges ([#5218](https://github.com/bastani-inc/atomic/issues/5218))
- Fixed a subagent whose `contact_supervisor` question failed, for example with `Session "<name>" ended before replying` after its supervisor ended, being shown the failure as its supervisor's reply. The call now fails with `Failed: <reason>` instead, whether the subagent was waiting or was released and woken by the failure, and an `interview_request` no longer tries to read the failure as the supervisor's answers ([#5188](https://github.com/bastani-inc/atomic/issues/5188))
- Fixed an Intercom ask that waited forever, with multi-node routing, when its recipient ended while its broker was killed before recording the departure: no broker learned that the recipient ended, so it looked like a session that might come back. A broker that restarts now marks the sessions its stopped instance hosted as lost until they register again, and an ask to a recipient still lost after 5 minutes (or whose presence went stale with no broker restarting, after an hour, since its host may only be asleep) fails once, for its asker on any broker, with `Session "<name>" is unavailable: its broker stopped and it has not come back within <N> minutes`. The failure carries `retryLater: true`, as asking again later may reach it. A recipient that comes back within that time answers as before, released subagents and sessions that left resumably keep their hold, and a session that comes back after its ask failed cannot answer it a second time ([#5154](https://github.com/bastani-inc/atomic/issues/5154))
- Fixed an Intercom asker that was told twice that its ask failed, with multi-node routing, when the broker of its ended recipient crashed after queueing the asker's failure but before marking the ask as failed. The asker's own broker then failed the ask again, besides delivering the queued failure. A broker now leaves a failure that is already queued for an ask to that queued copy, and a session ignores a second copy of a reply or failure it already received, confirming it again if it saved it ([#5145](https://github.com/bastani-inc/atomic/issues/5145))
- Fixed a released subagent's asks that, with multi-node routing, stayed bound to its old session when a shared-storage error interrupted its registration as it woke: their askers never got `peer_rebound`, and the subagent's replies under its new session were refused until it left again. The broker now records the registration's storage steps (ending the subagent's reservations and moving its parked asks) before it runs them, reports a failed step and retries it at each renewal, about every 10 seconds, until it succeeds, giving up after 30 attempts. Moving the asks no longer waits for the reservations to end. When the reservations' order could not be read as the registration began, only the subagent's own capability reservation ends, so a release made meanwhile is never lost. The same holds for a session that turns terminal: when a storage error interrupted failing the asks delivered to it from other nodes, their askers were never told; the broker now retries that the same way ([#5138](https://github.com/bastani-inc/atomic/issues/5138))
- Fixed Intercom sends answered `queued` or failed with `delivery_failed` although their recipient was connected, in workflows with many stage sessions. The broker sent every presence change to every session of the group at once, so traffic grew with the square of the session count (268,200 frames and 103 MB for one burst of 150 sessions), and receipts and route acknowledgements waited behind it. The broker now gathers presence changes for each recipient for 50 ms and sends one update per changed session with its latest state, holds presence behind a socket's backlog of receipts, acknowledgements and messages for up to a second, and sends nothing for an update that changes nothing a peer sees, such as the identity sync of every Intercom tool call: the same burst now takes 22,350 frames and 8.9 MB. `list` still answers with the latest presence, and the frames keep their shape, so older clients converge on it too ([#5146](https://github.com/bastani-inc/atomic/issues/5146))
- Fixed an Intercom ask that showed both its reply and "Your ask <id> to <name> failed … ended before replying" when its recipient replied and ended at once. The broker now counts an ask as answered as soon as it sends the reply on, so the recipient ending while the asker is still saving the reply no longer fails it, and a session no longer shows a failure for an ask it already got the reply to. An ask whose recipient ends without replying still fails once ([#5095](https://github.com/bastani-inc/atomic/issues/5095))
- Fixed sends to a session that is away getting slower the more messages already waited for it, with multi-node routing: to tell the sender its message's place in the queue, the broker read and parsed every message still queued for that session, up to the 64 MiB queue limit, for each send. It now counts the place without reading any queued message, and a send that wakes a released subagent reads only its oldest waiting message ([#4896](https://github.com/bastani-inc/atomic/issues/4896))
- Fixed two sessions that could both start an Intercom broker when they found the broker gone and its spawn lock left behind at the same moment, for example when every session reconnected after the broker crashed: each could remove the lock the other had just taken. A stale spawn lock is now replaced by one session only, and only while it is still the lock that session found stale, so exactly one broker is started and a broker upgrade still replaces the broker once across sessions. The broker's socket replacement lock now follows the same rule ([#5132](https://github.com/bastani-inc/atomic/issues/5132))
- Fixed an Intercom ask that, with multi-node routing, could no longer be answered after its asker or its recipient resumed on the other broker. The recipient's reply was refused with "Pending question route does not authorize this public reply", and for an ask between two sessions that had shared a broker, a recipient that then ended failed nothing, so the asker waited forever. A reply is now authorized by the ask's route wherever it is recorded, an away session's asks are kept where either broker answers them, and each ask still gets exactly one outcome: the reply, or one failure when the recipient ends. This also holds for an ask between two connected sessions whose broker crashed, when one of them then comes back on the other broker, and for an ask answered on one broker while another broker that still kept a copy of it was down: the shared state remembers answered and failed asks for 8 days, so that copy is dropped instead of failing the ask again. A reply sent while the broker that keeps its ask's route is down is no longer refused for good: it fails with "Try again shortly" (`route_unavailable`), and is delivered once that broker is back ([#4997](https://github.com/bastani-inc/atomic/issues/4997))
- Fixed an Intercom reply refused with "Pending question route does not authorize this public reply" although its ask was still pending, when it reached a broker with multi-node routing right after its asker came back, for example after a broker restart: the broker could route to the asker before it had restored the asker's asks, which happens only once the asker's registration is saved to the shared storage. Such a reply now waits for that, and is delivered once the ask is restored. A reply still waiting after 5 seconds is refused with "Try again shortly" and `reasonCode: "route_unavailable"`, and the `intercom` tool marks it `retryLater`, so the reply can be sent again; a reply that no ask authorizes is still refused for good ([#5101](https://github.com/bastani-inc/atomic/issues/5101))
- Fixed the Intercom broker exiting, disconnecting every session, when it could not remove a delivered-message record because another process held its database write lock (for example an old and a new broker during an upgrade) or the disk failed. The broker now logs the failure and removes the record later, and the delete waits at most 50 ms for the lock instead of stalling every session on the broker for 5 seconds. The sender of a refused or undelivered message still gets its failure at once instead of waiting out its own timeout, and the sender's retry is not refused as uncertain. Fixed a workflow stage that could wait forever for its queued messages when a replaced session's failed Intercom warm-up took the retry slot first: the current session now always keeps its own warm-up retry ([#5096](https://github.com/bastani-inc/atomic/issues/5096))
- Fixed sends from other brokers that stalled for about 30 seconds, and reported their delivery as uncertain, after a broker was killed and restarted, with multi-node routing. A restarted broker now retires the leases and message claims its killed instance left behind as it starts, once that instance's process has exited on the same host, so a session that registers on it again receives sends from other brokers at once, a message that was in flight when the broker was killed is delivered again once, and a send to a session that has not come back yet is queued for it, as for any session that is away. A live broker on another machine with the same host name and home directory is never affected: machines are told apart by the Linux boot id, or on macOS and Windows by the OS machine id (or one Atomic saves once) with the boot (macOS's boot session id, Windows' exact boot time), so even clones of one image started together differ. Where none of these can be read, including other platforms, a restarted broker waits for the old leases to go stale as before, and without a reliable machine id nothing is retired early ([#5038](https://github.com/bastani-inc/atomic/issues/5038))
- Intercom messages and session details no longer pass 8-bit control sequences or bidirectional overrides to the terminal
- Fixed an Intercom ask to a released subagent that never failed when the subagent's owner left. With multi-node routing, an asker connected to another broker was never told; on one broker, an asker that was away, or any asker after a broker restart or crash, was never told either. When the owner ends, goes away or drops the subagent, every asker of an ask the subagent had not answered now gets one "Your ask <id> to <name> failed" message, on whichever broker it is connected to, and an away asker gets it once it is back. Also fixed with multi-node routing: a broker that stopped right after removing an ended recipient's ask route lost the asker's failure; a failure owed for an open ask was dropped when the asker's queue was at its limit; an asker whose replier ended right after replying got both the reply and "ended before replying"; and after a broker restart, a reply held for a released subagent did not wake it. ([#4992](https://github.com/bastani-inc/atomic/issues/4992))
- Fixed the Intercom broker exiting at startup, so no session could reach Intercom, when its agent directory put `intercom/broker.sock` past the Unix socket path limit (107 bytes on Linux, 103 on macOS), for example under a deep `ATOMIC_CODING_AGENT_DIR`. Node 22 silently bound a truncated path and the broker then failed with `ENOENT` on its own socket; Node 24 refused the path. Such a socket now lives in a private per-user directory, `atomic-intercom-<uid>` under the starting broker's `$XDG_RUNTIME_DIR` or temp directory, created owner-only and refused with an error naming it if another user owns it, others can enter it, or it is a symbolic link. The broker records the path it chose in `broker.sock.path` in the agent directory's `intercom` directory, so sessions with a different runtime or temp directory, such as a terminal and a service, reach the same broker; a recorded path that is not this user's socket for that agent directory is ignored; Windows pipe names past 256 characters are shortened the same way. A broker whose socket vanishes right after it binds now binds again instead of exiting, and a retiring broker removes its socket only under the socket lock, after checking the pid file and socket are still its own ([#5040](https://github.com/bastani-inc/atomic/issues/5040))
- Fixed multi-node Intercom routing that never started on PostgreSQL storage: the broker created its wake-up table with SQLite syntax, which Postgres rejects, so it reported "Intercom multi-node routing is unavailable" every time ([#5054](https://github.com/bastani-inc/atomic/issues/5054))
- Fixed Intercom brokers that open multi-node routing state on a new database prefix at the same time failing to start routing: the brokers now take turns creating the tables, indexes and added columns, so each one starts on SQLite, libSQL and PostgreSQL instead of running single-node until a retry succeeds ([#5054](https://github.com/bastani-inc/atomic/issues/5054))
- In multi-node mode, a session id is now granted and delivered to only the session that registered it
- Fixed an Intercom ask that was lost when the broker crashed while it handled its asker's departure, for example a released subagent's between turns, or its recipient's: the broker removed the ask's saved record before it saved the ask again for the asker's return. After the restart the recipient's reply was refused with "Session not found", and if the recipient ended, the subagent never learned of it. The same applied to an ask whose recipient closed to be resumed: its asker was neither answered nor told the ask failed. The broker now removes the old record only after the new one is saved, so the asker gets its reply, or one failure, when both are back ([#4829](https://github.com/bastani-inc/atomic/issues/4829))
- Fixed a failed ask that was lost for good when the asking session crashed after the failure arrived but before it saved it. A failure the broker sends for an ask (its recipient ended or can no longer answer, or the owner of the released subagent it asked left) is now delivered like a reply: it is kept until the asking session confirms it saved it, and sent again, once, when that session comes back. The same holds for a failed ask a woken released subagent is handed. Sessions from before the receipt protocol get the notice they always got ([#5004](https://github.com/bastani-inc/atomic/issues/5004))
- Fixed a failed-ask message that was lost when the Intercom broker crashed after an ask's recipient went away but before the broker handled the asker's own departure, for example a released subagent. When the recipient came back and ended after the restart, the asker never learned of it. The broker now saves the asker's return address with the ask as soon as the recipient goes away, so the asker gets exactly one "ended before replying" failure when it is back. An asker that is still connected when the recipient ends is told at once, as before, and an ask the broker can neither deliver nor hold is kept rather than dropped ([#4950](https://github.com/bastani-inc/atomic/issues/4950))
- Fixed an Intercom ask that never failed when, with multi-node routing, its recipient on another broker ended without replying. The asker now gets one "Your ask <id> to <name> failed" message, as on a single broker, also when it was away and comes back, and `pending` no longer lists the ask. A recipient whose owner released it keeps its asks open as before ([#4842](https://github.com/bastani-inc/atomic/issues/4842))
- Fixed a released subagent's ask that, with multi-node routing, could no longer be answered or failed 10 minutes after the release. Its question is now kept as long as other asks of an away session, so a late reply still reaches the subagent through its owner, and a recipient that ends fails the ask once, through the owner ([#4852](https://github.com/bastani-inc/atomic/issues/4852))
- Fixed sends to a session that reconnected to the same broker before its old connection was noticed gone being queued for up to 20 seconds instead of delivered, with multi-node routing: the old connection leaving no longer ends the live session's presence ([#4842](https://github.com/bastani-inc/atomic/issues/4842))
- Fixed a `workflow:` target with many `**` segments stalling the shared Intercom broker for every session on the machine: stage patterns now match in time proportional to pattern length times stage depth, and a `workflow:` target longer than 1024 characters or with more than 64 segments is refused with an error that states the limit ([#4843](https://github.com/bastani-inc/atomic/issues/4843))
- Fixed Intercom messages and queues that could grow without bound: a message's text is limited to 1 MiB and its text plus attachments to 8 MiB, refused by both the `intercom` tool and the broker; with multi-node routing, one session can have at most 1,000 queued messages or 64 MiB waiting for it, and messages queued for a session that does not return within the 7-day known-session retention expire undelivered. A send past a limit is refused with an error that states it, and messages already queued are kept ([#4896](https://github.com/bastani-inc/atomic/issues/4896))
- Fixed an Intercom ask between two connected sessions that could no longer be answered or failed after the broker restarted, whether through `atomic intercom restart`, a lost socket path, SIGTERM or a crash. The recipient's reply was refused with "Pending question route does not authorize this public reply", and if the recipient ended, the asker waited forever. The broker now writes each live ask to its durable away-ask file when the ask is recorded, including asks parked for a released subagent and failed-ask messages held for one, and removes it once the ask is answered, failed or taken up. The next broker keeps these asks as it keeps away asks. The reply is accepted, or the asker gets exactly one failure when the recipient ends. After a restart, only the session that proves it is the asker or the recipient by its return address takes the ask up, answers it or fails it. A released subagent's unanswered asks are kept the same way, so after a restart the subagent gets its reply, or one failure, when it is back ([#4829](https://github.com/bastani-inc/atomic/issues/4829), [#4852](https://github.com/bastani-inc/atomic/issues/4852))
- Fixed Intercom asks and held replies that the broker silently dropped once 10,000 were waiting for away sessions on the machine: the asker waited forever, and the recipient's later reply was refused. Nothing waiting for an away session is dropped to make room any more. Instead, at most 1,000 asks wait for one away recipient; an ask past that is not kept, and its asker gets one "Your ask <id> to <name> failed" message at once saying the recipient's queue is full. A reply held for an away asker always takes the place of the ask it answers, so it is never refused or dropped. A released subagent's ask refused because the broker's 10,000 released-subagent reply routes are full now fails to the subagent the same way, through its owner, which wakes it, instead of leaving it waiting. A session that ends or leaves with many asks waiting on it no longer stalls the broker for other sessions (on Windows, long enough for them to time out): the broker now saves those asks and their failures in one write instead of one per ask ([#4996](https://github.com/bastani-inc/atomic/issues/4996))
- Security: Intercom messages from other sessions can no longer control your terminal. Message text, headings, sender names and paths, attachments, session lists and tool results are shown without their terminal control sequences, and the broker closes a connection that declares a frame larger than 64 MiB instead of buffering it ([#4889](https://github.com/bastani-inc/atomic/issues/4889))
- Fixed held sends to departed children and sends waiting on a recipient's save being held longer, or released early, after a wall-clock step: their waits now use the monotonic clock ([#5058](https://github.com/bastani-inc/atomic/issues/5058))
- Fixed a received Intercom message being added whole to the recipient's context and saved session: a message whose text and attachments total more than 50 KB, such as one from an older Atomic version without the send limits, is now saved to a file in the session's directory, and the recipient sees a short preview with the file's path, like an oversized tool result. Live, held, and resumed messages are all bounded ([#4907](https://github.com/bastani-inc/atomic/issues/4907))
- Fixed Intercom message previews, pending-ask lists, recovered message bodies and restoring-recipient reasons cutting an emoji in half at the length limit, which showed up as `�` or a raw `\ud83d` escape. The broker log excerpt shown when the broker fails to start no longer opens with `�` ([#5097](https://github.com/bastani-inc/atomic/issues/5097))
- Fixed replies held for an Intercom session from before the receipt protocol being dropped when its connection closed while it registered: they are now kept and delivered when it connects again ([#5149](https://github.com/bastani-inc/atomic/issues/5149))
- Fixed sends to a session that is away slowing down, with multi-node routing, as larger messages queued for it: to check the recipient's queue limit of 1,000 messages or 64 MiB, the broker read every message already queued for it, up to the whole 64 MiB, on each send. It now checks the limit without reading any queued message. Each queued send also takes one database commit instead of two, which halves its disk syncs, and a send refused at the limit writes nothing ([#4896](https://github.com/bastani-inc/atomic/issues/4896))

## [0.9.87] - 2026-11-14

Asks from released subagents no longer vanish when their recipient comes and goes.

- **Reliable failed-ask notices for released subagents.** When a released subagent's ask goes to a session that leaves, returns and then ends, the subagent now gets one "Your ask <id> to <name> failed" message instead of losing the ask silently, also after a broker restart, and `pending` stops listing it ([#4765](https://github.com/bastani-inc/atomic/issues/4765), [#4767](https://github.com/bastani-inc/atomic/pull/4767)).

### Fixed

- Fixed an Intercom ask from a released subagent that was dropped with no failed-ask message when its recipient went away before the subagent was released, then came back and ended. The broker now puts that ask on the owner's route for the released subagent, as it does for an ask whose recipient is still connected, so the owner wakes the subagent with one "Your ask <id> to <name> failed" message and `pending` no longer lists it. The ask also stays saved under the subagent's own session, so after a broker restart, or when the subagent reconnects without being released, the subagent still gets the failure once. A workflow stage released between turns already got its failure in this order; a test now covers it ([#4765](https://github.com/bastani-inc/atomic/issues/4765), [#4767](https://github.com/bastani-inc/atomic/pull/4767))

## [0.9.87-alpha.1] - 2026-11-14

Asks from released subagents no longer vanish when their recipient comes and goes.

- **Reliable failed-ask notices for released subagents.** When a released subagent's ask goes to a session that leaves, returns and then ends, the subagent now gets one "Your ask <id> to <name> failed" message instead of losing the ask silently, also after a broker restart, and `pending` stops listing it ([#4765](https://github.com/bastani-inc/atomic/issues/4765), [#4767](https://github.com/bastani-inc/atomic/pull/4767)).

### Fixed

- Fixed an Intercom ask from a released subagent that was dropped with no failed-ask message when its recipient went away before the subagent was released, then came back and ended. The broker now puts that ask on the owner's route for the released subagent, as it does for an ask whose recipient is still connected, so the owner wakes the subagent with one "Your ask <id> to <name> failed" message and `pending` no longer lists it. The ask also stays saved under the subagent's own session, so after a broker restart, or when the subagent reconnects without being released, the subagent still gets the failure once. A workflow stage released between turns already got its failure in this order; a test now covers it ([#4765](https://github.com/bastani-inc/atomic/issues/4765), [#4767](https://github.com/bastani-inc/atomic/pull/4767))

## [0.9.86] - 2026-11-14

Intercom asks stop blocking, and one send can reach many sessions.

- **Non-blocking asks.** `ask` returns at delivery with the recipient's state, waits like `bash` does, and delivers a late reply, refusal or ended recipient as a message. Asks no longer expire, survive restarts on either side, can be listed and cancelled, and no longer stay pending forever when the recipient ends while the asker is closed ([#4751](https://github.com/bastani-inc/atomic/issues/4751), [#4760](https://github.com/bastani-inc/atomic/issues/4760), [#4758](https://github.com/bastani-inc/atomic/pull/4758), [#4761](https://github.com/bastani-inc/atomic/issues/4761), [#4764](https://github.com/bastani-inc/atomic/pull/4764)).
- **Send to many at once.** Name patterns such as `subagent-*` and the `subagents:*` target reach every matching session in your groups in one call, with a per-recipient result ([#4752](https://github.com/bastani-inc/atomic/issues/4752), [#4756](https://github.com/bastani-inc/atomic/pull/4756)).

### Added

- Added name patterns and a children target to Intercom `send`: `subagent-worker-*`, `subagent-*` or `*` reaches every matching live session visible in your groups except you, and `subagents:*` (or `subagents:<runId>/*` for one run) reaches every running, released or paused subagent this session launched, foreground or background. Each recipient gets its own direct send with the usual refusals, receipts and retries, and the result lists every recipient's outcome. A glob that matches nothing is an error listing the closest names, patterns never reach outside your groups, and `ask` still needs one exact target. Workflow-stage paths are unchanged ([#4752](https://github.com/bastani-inc/atomic/issues/4752))

### Changed

- `intercom` `ask` no longer blocks the asker. It returns once the question is delivered, with an ask ID and whether the recipient is idle or busy (and what it is running). It waits for the reply like `bash` waits for a command: up to the automatic yield (10 seconds by default), up to `wait: { kind: "foreground", budgetMs }`, or not at all with `wait: { kind: "background" }`. A reply that misses the wait arrives later as a message starting "Reply to your ask <id> from <name>" with the question quoted; it starts a turn when the asker is idle and arrives after the current tool call when it is busy. A refusal, or a recipient session that ends, arrives the same way as a failed-ask message. Asks no longer expire after 10 minutes. `pending` also lists your own pending asks, the new `cancel` action cancels one (a later reply is shown once, marked late), and restarting the asker or the recipient keeps the ask, with its reply delivered once. A reply to a background subagent or workflow stage that was released after asking wakes it, or waits until the stage reopens, and is shown once. A reply to a closed asker is held and delivered once when it resumes (the recipient sees "delivered (held for …)"), also with multi-node routing, and a recipient that ends or finishes while its asker is away (closed or released) comes back as a failed-ask message ([#4751](https://github.com/bastani-inc/atomic/issues/4751), [#4760](https://github.com/bastani-inc/atomic/issues/4760))

### Fixed

- Fixed an Intercom ask that stayed pending forever, with no failed-ask message, when its recipient went away before its asker closed and then came back and ended while the asker was still closed. The broker now keeps the asker's return address on that ask when the asker closes, so the resumed asker gets one "Your ask <id> to <name> failed" message and `pending` no longer lists it, also when the asker resumed and closed again before the recipient ended ([#4761](https://github.com/bastani-inc/atomic/issues/4761))

## [0.9.86-alpha.1] - 2026-11-14

Intercom asks stop blocking, and one send can reach many sessions.

- **Non-blocking asks.** `ask` returns at delivery with the recipient's state, waits like `bash` does, and delivers a late reply, refusal or ended recipient as a message. Asks no longer expire, survive restarts on either side, and can be listed and cancelled ([#4751](https://github.com/bastani-inc/atomic/issues/4751), [#4760](https://github.com/bastani-inc/atomic/issues/4760), [#4758](https://github.com/bastani-inc/atomic/pull/4758)).
- **Send to many at once.** Name patterns such as `subagent-*` and the `subagents:*` target reach every matching session in your groups in one call, with a per-recipient result ([#4752](https://github.com/bastani-inc/atomic/issues/4752), [#4756](https://github.com/bastani-inc/atomic/pull/4756)).

### Added

- Added name patterns and a children target to Intercom `send`: `subagent-worker-*`, `subagent-*` or `*` reaches every matching live session visible in your groups except you, and `subagents:*` (or `subagents:<runId>/*` for one run) reaches every running, released or paused subagent this session launched, foreground or background. Each recipient gets its own direct send with the usual refusals, receipts and retries, and the result lists every recipient's outcome. A glob that matches nothing is an error listing the closest names, patterns never reach outside your groups, and `ask` still needs one exact target. Workflow-stage paths are unchanged ([#4752](https://github.com/bastani-inc/atomic/issues/4752))

### Changed

- `intercom` `ask` no longer blocks the asker. It returns once the question is delivered, with an ask ID and whether the recipient is idle or busy (and what it is running). It waits for the reply like `bash` waits for a command: up to the automatic yield (10 seconds by default), up to `wait: { kind: "foreground", budgetMs }`, or not at all with `wait: { kind: "background" }`. A reply that misses the wait arrives later as a message starting "Reply to your ask <id> from <name>" with the question quoted; it starts a turn when the asker is idle and arrives after the current tool call when it is busy. A refusal, or a recipient session that ends, arrives the same way as a failed-ask message. Asks no longer expire after 10 minutes. `pending` also lists your own pending asks, the new `cancel` action cancels one (a later reply is shown once, marked late), and restarting the asker or the recipient keeps the ask, with its reply delivered once. A reply to a background subagent or workflow stage that was released after asking wakes it, or waits until the stage reopens, and is shown once. A reply to a closed asker is held and delivered once when it resumes (the recipient sees "delivered (held for …)"), also with multi-node routing, and a recipient that ends or finishes while its asker is away (closed or released) comes back as a failed-ask message ([#4751](https://github.com/bastani-inc/atomic/issues/4751), [#4760](https://github.com/bastani-inc/atomic/issues/4760))

## [0.9.85] - 2026-11-13

Disposed sessions leave the agent directory alone.

- **No writes after `dispose()`.** A disposed session cancels or stops the Intercom broker it started, so hosts that delete a temporary agent directory no longer see it reappear or fail with `ENOTEMPTY` ([#4727](https://github.com/bastani-inc/atomic/issues/4727), [#4737](https://github.com/bastani-inc/atomic/pull/4737)).

### Fixed

- Fixed an Intercom broker started by a session that was then disposed writing into the agent directory after `dispose()` resolved: disposing a session now cancels a broker start it has not launched and waits for one it has (stopping it if it does not start in time), and a broker creates its `delivered-messages` files only when the first session registers, so one that exits without serving a session leaves none behind. Hosts that remove a temporary `ATOMIC_CODING_AGENT_DIR` after disposal no longer see it reappear or fail with `ENOTEMPTY` ([#4727](https://github.com/bastani-inc/atomic/issues/4727))

## [0.9.85-alpha.1] - 2026-11-13

### Fixed

- Fixed an Intercom broker started by a session that was then disposed writing into the agent directory after `dispose()` resolved: disposing a session now cancels a broker start it has not launched and waits for one it has (stopping it if it does not start in time), and a broker creates its `delivered-messages` files only when the first session registers, so one that exits without serving a session leaves none behind. Hosts that remove a temporary `ATOMIC_CODING_AGENT_DIR` after disposal no longer see it reappear or fail with `ENOTEMPTY` ([#4727](https://github.com/bastani-inc/atomic/issues/4727))

## [0.9.81] - 2026-11-13

Subagents start reliably when the Intercom broker is briefly slow.

- **No spurious authorization timeouts.** A timed-out supervisor authorization is retried once on a healthy broker connection before it fails ([#4697](https://github.com/bastani-inc/atomic/issues/4697), [#4698](https://github.com/bastani-inc/atomic/pull/4698)).

### Fixed

- Fixed a subagent failing to start with `Supervisor authorization timeout` when the Intercom broker was briefly slow to answer: a timed-out authorization is now asked once more when the broker connection is still healthy, and fails only if that second request also goes unanswered ([#4697](https://github.com/bastani-inc/atomic/issues/4697))

## [0.9.81-alpha.1] - 2026-11-13

### Fixed

- Fixed a subagent failing to start with `Supervisor authorization timeout` when the Intercom broker was briefly slow to answer: a timed-out authorization is now asked once more when the broker connection is still healthy, and fails only if that second request also goes unanswered ([#4697](https://github.com/bastani-inc/atomic/issues/4697))

## [0.9.79] - 2026-11-12

Released workflow stages share one broker connection, and hosted-session failures say why.

- **One connection for released stages.** Finished workflow stages released from memory share one broker connection per session through the new hosted sessions API, keeping their names, post-mortem asks and plain-send relay. The next session of this version replaces an older running broker ([#4642](https://github.com/bastani-inc/atomic/issues/4642), [#4659](https://github.com/bastani-inc/atomic/pull/4659)).
- **Clear hosted-session errors.** A send to a released stage whose peer is gone, or a hosting request the broker never answers, fails with a typed error that names the reason and, where it helps, the `workflow:` target to use ([#4642](https://github.com/bastani-inc/atomic/issues/4642), [#4659](https://github.com/bastani-inc/atomic/pull/4659)).

### Added

- Added hosted sessions: `IntercomClient.hostSessions` lists and routes many lightweight sessions over one broker connection, with typed `HostedSessionRequestError` and `NotHostedSessionError` refusals. The broker now speaks Intercom protocol 1 to 3, so the next session of this version replaces an older running broker ([#4642](https://github.com/bastani-inc/atomic/issues/4642))
- Added the typed `StageRecipientReleasedError` (`recipient_stage_released`) for a send to a released workflow stage whose hosted peer is gone: it names why and points to the stage's `workflow:` target instead of answering `Session not found` ([#4642](https://github.com/bastani-inc/atomic/issues/4642))
- Added the typed, retryable `IntercomHostedSessionTimeoutError` (`hosted_session_timeout`) for a hosting request the broker never answers ([#4642](https://github.com/bastani-inc/atomic/issues/4642))

### Fixed

- Fixed each finished workflow stage that was released from memory keeping its own broker connection open for the rest of the session: released stages now share one connection per session, keeping their names, `closed · reply: post-mortem only` listing, post-mortem asks and plain-send relay ([#4642](https://github.com/bastani-inc/atomic/issues/4642))

## [0.9.79-alpha.1] - 2026-11-11

### Added

- Added hosted sessions: `IntercomClient.hostSessions` lists and routes many lightweight sessions over one broker connection, with typed `HostedSessionRequestError` and `NotHostedSessionError` refusals. The broker now speaks Intercom protocol 1 to 3, so the next session of this version replaces an older running broker ([#4642](https://github.com/bastani-inc/atomic/issues/4642))
- Added the typed `StageRecipientReleasedError` (`recipient_stage_released`) for a send to a released workflow stage whose hosted peer is gone: it names why and points to the stage's `workflow:` target instead of answering `Session not found` ([#4642](https://github.com/bastani-inc/atomic/issues/4642))
- Added the typed, retryable `IntercomHostedSessionTimeoutError` (`hosted_session_timeout`) for a hosting request the broker never answers ([#4642](https://github.com/bastani-inc/atomic/issues/4642))

### Fixed

- Fixed each finished workflow stage that was released from memory keeping its own broker connection open for the rest of the session: released stages now share one connection per session, keeping their names, `closed · reply: post-mortem only` listing, post-mortem asks and plain-send relay ([#4642](https://github.com/bastani-inc/atomic/issues/4642))

## [0.9.77] - 2026-11-11

Messages to ended, released or replaced sessions arrive or fail with a reason.

- **Explained recipient errors.** Sends to a subagent that ended or disconnected are held briefly and delivered if it returns, otherwise refused with a typed error that says how it ended and how to resume it ([#4639](https://github.com/bastani-inc/atomic/issues/4639), [#4650](https://github.com/bastani-inc/atomic/pull/4650)).
- **Suspended and replaced stages.** Sends to a workflow stage, or to subagents of a stage that is suspended, reach its current session or queue until it reopens instead of answering `Session not found` ([#4639](https://github.com/bastani-inc/atomic/issues/4639), [#4650](https://github.com/bastani-inc/atomic/pull/4650)).

### Fixed

- Fixed sends and asks to a subagent that just ended or dropped its connection failing with a bare `Session not found`: the broker now holds them for up to 20 seconds, delivers them once if the subagent reconnects, and otherwise refuses them with a typed `IntercomRecipientGoneError` that names how the subagent ended (`recipient_completed`, `recipient_failed`, `recipient_stopped`, `recipient_cancelled`, or the retryable `recipient_disconnected`) and the `subagent({ action: "resume" })` call to make. What the launching session reported survives the closing of its connection, as a suspended workflow stage's does, until the session is back ([#4639](https://github.com/bastani-inc/atomic/issues/4639))
- Fixed sends and asks to a released subagent answering `Session not found` once the session that launched it lost its connection, as a workflow stage's does while it is suspended: the broker keeps the subagent's hold for that session, holds each send up to 20 seconds and then refuses it with the retryable `recipient_owner_suspended` error, and the session, once back, takes the subagent over and wakes it for the sends waiting then ([#4639](https://github.com/bastani-inc/atomic/issues/4639))
- Fixed sends to a workflow stage's session name or session ID returning `Session not found` once the stage's session was replaced or released while it waits: they now reach the stage's current session, or queue for the stage until it reopens, for senders in the stage's group and for the session that launched the run. `contact_supervisor` from a subagent of such a stage is queued for the stage the same way instead of failing ([#4639](https://github.com/bastani-inc/atomic/issues/4639))

## [0.9.77-alpha.1] - 2026-11-11

Messages to ended, released or replaced sessions arrive or fail with a reason.

- **Explained recipient errors.** Sends to a subagent that ended or disconnected are held briefly and delivered if it returns, otherwise refused with a typed error that says how it ended and how to resume it ([#4639](https://github.com/bastani-inc/atomic/issues/4639), [#4650](https://github.com/bastani-inc/atomic/pull/4650)).
- **Suspended and replaced stages.** Sends to a workflow stage, or to subagents of a stage that is suspended, reach its current session or queue until it reopens instead of answering `Session not found` ([#4639](https://github.com/bastani-inc/atomic/issues/4639), [#4650](https://github.com/bastani-inc/atomic/pull/4650)).

### Fixed

- Fixed sends and asks to a subagent that just ended or dropped its connection failing with a bare `Session not found`: the broker now holds them for up to 20 seconds, delivers them once if the subagent reconnects, and otherwise refuses them with a typed `IntercomRecipientGoneError` that names how the subagent ended (`recipient_completed`, `recipient_failed`, `recipient_stopped`, `recipient_cancelled`, or the retryable `recipient_disconnected`) and the `subagent({ action: "resume" })` call to make. What the launching session reported survives the closing of its connection, as a suspended workflow stage's does, until the session is back ([#4639](https://github.com/bastani-inc/atomic/issues/4639))
- Fixed sends and asks to a released subagent answering `Session not found` once the session that launched it lost its connection, as a workflow stage's does while it is suspended: the broker keeps the subagent's hold for that session, holds each send up to 20 seconds and then refuses it with the retryable `recipient_owner_suspended` error, and the session, once back, takes the subagent over and wakes it for the sends waiting then ([#4639](https://github.com/bastani-inc/atomic/issues/4639))
- Fixed sends to a workflow stage's session name or session ID returning `Session not found` once the stage's session was replaced or released while it waits: they now reach the stage's current session, or queue for the stage until it reopens, for senders in the stage's group and for the session that launched the run. `contact_supervisor` from a subagent of such a stage is queued for the stage the same way instead of failing ([#4639](https://github.com/bastani-inc/atomic/issues/4639))

## [0.9.73] - 2026-11-08

Intercom connects in every session of a multi-directory process.

- **Intercom per agent directory.** A process that starts a second session with a different `ATOMIC_CODING_AGENT_DIR` now connects that session to its own directory's broker, so messaging works in both sessions instead of never connecting ([#4561](https://github.com/bastani-inc/atomic/issues/4561), [#4562](https://github.com/bastani-inc/atomic/pull/4562)).

### Fixed

- Fixed Intercom never connecting when one process starts a second session with a different agent directory (`ATOMIC_CODING_AGENT_DIR`): the session now starts and connects to the broker for its own directory instead of finding the first directory's broker and then querying a directory with none ([#4561](https://github.com/bastani-inc/atomic/issues/4561))

## [0.9.73-alpha.1] - 2026-11-08

Intercom connects in every session of a multi-directory process.

- **Intercom per agent directory.** A process that starts a second session with a different `ATOMIC_CODING_AGENT_DIR` now connects that session to its own directory's broker, so messaging works in both sessions instead of never connecting ([#4561](https://github.com/bastani-inc/atomic/issues/4561), [#4562](https://github.com/bastani-inc/atomic/pull/4562)).

### Fixed

- Fixed Intercom never connecting when one process starts a second session with a different agent directory (`ATOMIC_CODING_AGENT_DIR`): the session now starts and connects to the broker for its own directory instead of finding the first directory's broker and then querying a directory with none ([#4561](https://github.com/bastani-inc/atomic/issues/4561))

## [0.9.72] - 2026-11-08

Released subagents stay reachable, and newer sessions replace older brokers.

- **Messages reach released subagents.** Sends and asks to a background subagent that released its session are held and delivered once, in order, when it wakes, on this machine or another one that shares the database ([#4326](https://github.com/bastani-inc/atomic/issues/4326), [#4488](https://github.com/bastani-inc/atomic/issues/4488)).
- **Broker upgrades.** A newer Atomic replaces an older running broker instead of failing, and requests that need a newer broker fail early with a typed error ([#4496](https://github.com/bastani-inc/atomic/issues/4496), [#4538](https://github.com/bastani-inc/atomic/issues/4538)).
- **Project groups and quieter sends.** With multi-node routing on, sessions join a group for their repository, and queued workflow sends report a `prediction` instead of a warning ([#4320](https://github.com/bastani-inc/atomic/issues/4320), [#4359](https://github.com/bastani-inc/atomic/issues/4359)).

**Breaking change:** Read `prediction === "unknown"` from a queued workflow send's result where you read `notInKnownSet`.

### Breaking Changes

- A queued workflow send reports how its target relates to the run's stages as `prediction` (`known`, `predicted` or `unknown`) in the send result and the tool's `details`, replacing `notInKnownSet`. Read `prediction === "unknown"` where you read `notInKnownSet` ([#4359](https://github.com/bastani-inc/atomic/issues/4359))

### Added

- While multi-node routing is on, a session with no explicit group joins a project group, `project:<owner>/<repo>` from its `origin` remote (the repository or directory name otherwise), instead of `default`, so sessions of different repositories sharing one database cannot see or message each other. Explicit groups still win, joining `default` explicitly warns that every teammate's sessions can address it (a session without a UI, such as a print run or a workflow stage, writes the warning to stderr once per process), and a missing or failing Git inside a repository fails fast with `ProjectGroupError` ([#4320](https://github.com/bastani-inc/atomic/issues/4320))
- The broker follows `ATOMIC_PROFILE=ci` like `ATOMIC_STORAGE` ([#4320](https://github.com/bastani-inc/atomic/issues/4320))
- `intercom list` labels future rows the decision model predicted as `predicted <probability>`, `confirmed` or `unused` ([#4359](https://github.com/bastani-inc/atomic/issues/4359))
- A released subagent stays addressable without a connection: the broker holds sends and asks to it, asks its owner to wake it, and delivers them once each, in the order they were sent, when it is back ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A released subagent's owner can reserve any number of children by name in one call (`reserveReleasedChildren`, in frames of up to 500) instead of one round trip per child, park a child so sends are held without asking the owner to wake it, and confirm a wake (`acknowledgeReleasedChildWake`) so the sends waiting for it are held for up to 120 seconds instead of 20. A frame with an invalid child is refused whole with a typed error that names the child ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A send or ask held for a released subagent on another machine now wakes it on its owner's machine, and the sender's delivery failure carries a `reasonCode` of `recipient_not_restored` (the hold ended while the subagent was being restored or woken) or `recipient_parked` (the subagent is parked and is not woken for a send) alongside the existing text ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- `broker_status` reports how many reservations the broker holds, how many sends are waiting on them, and how many released-asker reply routes were dropped at capacity since the broker started ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A released subagent's hold belongs to the session that launched it: the session that reserved it first, or that authorized it as its supervisor, and it keeps the hold after reconnecting with the same Intercom session id. Another session's reserve, drop or wake acknowledgement for that child is refused whole with a `not_owner` `ReleasedChildReservationError` and changes nothing, also across machines with multi-node routing. A child reserved in a `workflow:` group that the session is not a member of is refused with `group_not_allowed`. The released-child errors (`IntercomReleasedChildError`, `ReleasedChildReservationError`, `UnknownReleasedChildError`) carry a `code` from a closed set, can be serialized and rehydrated across processes, and are documented in the Intercom reference ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- Sends held for a released subagent go only to the child its owner relaunches, which registers with the supervisor capability that owner issued for it. A session that only shares the child's name and group, or that holds a capability another session issued, receives none of them and does not end the hold. Atomic's `resume` and automatic wakes already register the child this way. An SDK host that relaunches a released child itself must request the child's capability from the owning session's Intercom extension (the `subagent:supervisor-authorization` event) and register the child with it ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A background subagent waiting on an `ask`, or on `contact_supervisor` with `need_decision` or `interview_request`, is released while it waits when its broker uses local routing. Its question stays open: the reply reaches the session that launched it, and the subagent wakes with that reply as the result of its call. Each question takes exactly one reply; a later reply is refused, and the reply is not also queued as an ordinary message. ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- With multi-node routing on, a background subagent waiting on an `ask` or `contact_supervisor` question is released too. A question it asked of a session on another node is kept in the shared database, so a reply through any broker reaches the session that launched it and wakes the subagent once, in the order the replier sent its replies, also after a broker restart in between. A later reply to the same question is refused with a typed `ReleasedReplyAnsweredError` (`released_reply_answered`), or `ReleasedReplyInFlightError` (`released_reply_in_flight`, retryable) while another reply is still being handed over; the send result carries the error as `error` and its code as `reasonCode`. A reply that could not be handed over never keeps the question from the next one. An ask that another node's session sent to a subagent that is then released also stays open, and the subagent answers it once it wakes, on any node. Brokers that share one database must run this version: an older broker cannot hand such a reply over ([#4386](https://github.com/bastani-inc/atomic/issues/4386))
- A request that needs a newer broker than the one the session is connected to, such as keeping released subagents addressable, fails before it is sent with `IntercomBrokerProtocolError` (`broker-protocol-unsupported`) instead of ending the connection ([#4538](https://github.com/bastani-inc/atomic/issues/4538))

### Changed

- A queued workflow send to a path outside the run's known stages no longer shows the "not in the workflow's known stage set" warning; the result is a plain `Message queued for <target>`. A path the decision model judged unlikely gets one `No stage named <x> is expected; did you mean <closest>?` line, and the `intercom.showUnknownTargetWarnings` setting restores the old warning. Delivery is unchanged ([#4359](https://github.com/bastani-inc/atomic/issues/4359))
- A pending workflow-stage route requested after its Intercom runtime ended now fails with `IntercomRuntimeInactiveError` (`code: "intercom_unavailable"`), which workflows treat as a retryable infrastructure fault by its type ([#4327](https://github.com/bastani-inc/atomic/issues/4327))
- A workflow run's pending-stage route registration that the broker does not acknowledge within 10 seconds now fails with `IntercomPendingStageRouteTimeoutError` (`code: "pending_stage_route_timeout"`), which names the run, how many roster stages the registration carried, the bound and how long it waited, and is still a recoverable broker timeout ([#4376](https://github.com/bastani-inc/atomic/issues/4376))
- A message a workflow stage's pending-stage delivery hands over after its Intercom runtime ended fails with `IntercomRuntimeInactiveError` too, and stays queued for the stage ([#4391](https://github.com/bastani-inc/atomic/issues/4391))

### Fixed

- A reconnect re-authorizes only the subagents that are still running. Children that were released, parked, dropped, reported gone or finished are no longer re-authorized one by one on every reconnect, and waking a child again no longer adds another entry for it ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A session of a newer Atomic no longer fails with `broker-routing-unavailable` when an older version's broker is running. It replaces the older broker with its own, waiting up to a minute for the older process to exit (about 30 seconds on Windows with sessions connected) while sessions of either version wait for the successor, and sessions of the older version reconnect to it under their session IDs and keep exchanging messages with the new ones. Each broker reports the range of Intercom protocol versions it accepts, keeps accepting every request an Atomic 0.9.71 session sends, and never sends such a session a message it does not handle. A broker that cannot be replaced is used on this machine only, with one warning, unless multi-node storage is selected or the broker routes across machines; then the session is still refused with `IntercomRoutingUnavailableError` ([#4538](https://github.com/bastani-inc/atomic/issues/4538))
- A message a workflow stage's queue delivered is replayed when the stage's session is recovered, such as by a pooled stage's replacement on another host, instead of being deferred or shown only as history because its sender is not connected there ([#4391](https://github.com/bastani-inc/atomic/issues/4391))
- The intercom broker writes `broker.pid` before its socket accepts connections, so a client that has connected, including one that waited for the broker to answer, always finds the pid file naming the running broker. Brokers that start at the same time take turns, and one that finds a live broker leaves its pid file alone ([#4409](https://github.com/bastani-inc/atomic/issues/4409))
- A send to a recipient on another broker node that is still saving the message no longer ends uncertain because one of the recipient's progress reports arrived late, as happens when its machine is busy. Once the destination broker has claimed the message, a recipient that misses one report gets one more receipt wait to report, so a claimed recipient on another node that neither confirms nor reports is reported uncertain after about 16 seconds instead of 8, while unclaimed sends and same-node sends still end uncertain after about 8 seconds ([#4443](https://github.com/bastani-inc/atomic/issues/4443))
- With multi-node routing on, a send that another machine's broker queued for a released subagent is now delivered after its owner's broker or the owner's process was killed, or while that broker could not reach the shared database. Before, such a send could stay queued forever because nothing woke the subagent. The owner's broker now wakes the subagent when the owner holds sends for it again, for example after either restarts, and otherwise within about 30 seconds, and the subagent receives the queued messages once each, in the order they were queued. This holds even when the owner returns after the brokers stopped remembering the subagent's session, seven days after it last connected ([#4401](https://github.com/bastani-inc/atomic/issues/4401))
- On Windows, an Intercom broker that shuts down, on `atomic intercom restart` or when it retires idle, now exits as soon as it has closed. Before, it could stay alive for about 30 seconds after closing its pipe, and sessions connecting to it in that time waited until their connection timed out ([#4497](https://github.com/bastani-inc/atomic/pull/4497))
- A workflow run whose Intercom registration races a retiring broker, such as a run resumed just as the broker's idle window ends after its previous process was killed, spawns the replacement broker and registers with it instead of failing with `Intercom broker went away before it registered this session`. A run's route connection now retries like a session's own connection, for up to 10 seconds, and fails with `IntercomBrokerSuccessorTimeoutError` (`code: "broker-successor-timeout"`) only if no broker takes over ([#4496](https://github.com/bastani-inc/atomic/issues/4496))
- With multi-node routing on, a released subagent whose broker restarted while it ran is woken by the next send to it. Before, when the subagent reconnected to the restarted broker just as it was released, that late registration could end the reservation its owner had just made, so later sends waited for it without waking it ([#4488](https://github.com/bastani-inc/atomic/issues/4488))
- With multi-node routing on, a send to a released subagent on another machine reaches it when it is sent just as the subagent is released, or arrives while it is being released again. Before, such a send could wait without waking the subagent and fail after 20 seconds with `recipient_parked` ("still being restored after the restart"), or reach it only at the next 30-second check. A send held for a subagent now also reaches it as soon as the wake that restores it registers, instead of at the next outcome check up to 5 seconds later ([#4488](https://github.com/bastani-inc/atomic/issues/4488))
- With multi-node routing on, one send held during a subagent's release wakes it only once, even when both the sender's broker and the owner's broker notice it. Before, their overlapping checks could restore the child a second time without another message. Later sends and subsequent releases still wake it normally ([#4488](https://github.com/bastani-inc/atomic/issues/4488))
- With multi-node routing on, a send to a released subagent on another machine that the sender's broker routed while the subagent was still connected, but queued only after it disconnected, now wakes the subagent right away. Before, nothing woke the subagent for it until the owner's broker's next check, up to 30 seconds later. The send still reaches the subagent once, in order, and wakes it only once ([#4512](https://github.com/bastani-inc/atomic/issues/4512))

## [0.9.72-alpha.1] - 2026-11-08

### Breaking Changes

- A queued workflow send reports how its target relates to the run's stages as `prediction` (`known`, `predicted` or `unknown`) in the send result and the tool's `details`, replacing `notInKnownSet`. Read `prediction === "unknown"` where you read `notInKnownSet` ([#4359](https://github.com/bastani-inc/atomic/issues/4359))

### Added

- While multi-node routing is on, a session with no explicit group joins a project group, `project:<owner>/<repo>` from its `origin` remote (the repository or directory name otherwise), instead of `default`, so sessions of different repositories sharing one database cannot see or message each other. Explicit groups still win, joining `default` explicitly warns that every teammate's sessions can address it (a session without a UI, such as a print run or a workflow stage, writes the warning to stderr once per process), and a missing or failing Git inside a repository fails fast with `ProjectGroupError` ([#4320](https://github.com/bastani-inc/atomic/issues/4320))
- The broker follows `ATOMIC_PROFILE=ci` like `ATOMIC_STORAGE` ([#4320](https://github.com/bastani-inc/atomic/issues/4320))
- `intercom list` labels future rows the decision model predicted as `predicted <probability>`, `confirmed` or `unused` ([#4359](https://github.com/bastani-inc/atomic/issues/4359))
- A released subagent stays addressable without a connection: the broker holds sends and asks to it, asks its owner to wake it, and delivers them once each, in the order they were sent, when it is back ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A released subagent's owner can reserve any number of children by name in one call (`reserveReleasedChildren`, in frames of up to 500) instead of one round trip per child, park a child so sends are held without asking the owner to wake it, and confirm a wake (`acknowledgeReleasedChildWake`) so the sends waiting for it are held for up to 120 seconds instead of 20. A frame with an invalid child is refused whole with a typed error that names the child ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A send or ask held for a released subagent on another machine now wakes it on its owner's machine, and the sender's delivery failure carries a `reasonCode` of `recipient_not_restored` (the hold ended while the subagent was being restored or woken) or `recipient_parked` (the subagent is parked and is not woken for a send) alongside the existing text ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- `broker_status` reports how many reservations the broker holds, how many sends are waiting on them, and how many released-asker reply routes were dropped at capacity since the broker started ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A released subagent's hold belongs to the session that launched it: the session that reserved it first, or that authorized it as its supervisor, and it keeps the hold after reconnecting with the same Intercom session id. Another session's reserve, drop or wake acknowledgement for that child is refused whole with a `not_owner` `ReleasedChildReservationError` and changes nothing, also across machines with multi-node routing. A child reserved in a `workflow:` group that the session is not a member of is refused with `group_not_allowed`. The released-child errors (`IntercomReleasedChildError`, `ReleasedChildReservationError`, `UnknownReleasedChildError`) carry a `code` from a closed set, can be serialized and rehydrated across processes, and are documented in the Intercom reference ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- Sends held for a released subagent go only to the child its owner relaunches, which registers with the supervisor capability that owner issued for it. A session that only shares the child's name and group, or that holds a capability another session issued, receives none of them and does not end the hold. Atomic's `resume` and automatic wakes already register the child this way. An SDK host that relaunches a released child itself must request the child's capability from the owning session's Intercom extension (the `subagent:supervisor-authorization` event) and register the child with it ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A background subagent waiting on an `ask`, or on `contact_supervisor` with `need_decision` or `interview_request`, is released while it waits when its broker uses local routing. Its question stays open: the reply reaches the session that launched it, and the subagent wakes with that reply as the result of its call. Each question takes exactly one reply; a later reply is refused, and the reply is not also queued as an ordinary message. ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- With multi-node routing on, a background subagent waiting on an `ask` or `contact_supervisor` question is released too. A question it asked of a session on another node is kept in the shared database, so a reply through any broker reaches the session that launched it and wakes the subagent once, in the order the replier sent its replies, also after a broker restart in between. A later reply to the same question is refused with a typed `ReleasedReplyAnsweredError` (`released_reply_answered`), or `ReleasedReplyInFlightError` (`released_reply_in_flight`, retryable) while another reply is still being handed over; the send result carries the error as `error` and its code as `reasonCode`. A reply that could not be handed over never keeps the question from the next one. An ask that another node's session sent to a subagent that is then released also stays open, and the subagent answers it once it wakes, on any node. Brokers that share one database must run this version: an older broker cannot hand such a reply over ([#4386](https://github.com/bastani-inc/atomic/issues/4386))
- A request that needs a newer broker than the one the session is connected to, such as keeping released subagents addressable, fails before it is sent with `IntercomBrokerProtocolError` (`broker-protocol-unsupported`) instead of ending the connection ([#4538](https://github.com/bastani-inc/atomic/issues/4538))

### Changed

- A queued workflow send to a path outside the run's known stages no longer shows the "not in the workflow's known stage set" warning; the result is a plain `Message queued for <target>`. A path the decision model judged unlikely gets one `No stage named <x> is expected; did you mean <closest>?` line, and the `intercom.showUnknownTargetWarnings` setting restores the old warning. Delivery is unchanged ([#4359](https://github.com/bastani-inc/atomic/issues/4359))
- A pending workflow-stage route requested after its Intercom runtime ended now fails with `IntercomRuntimeInactiveError` (`code: "intercom_unavailable"`), which workflows treat as a retryable infrastructure fault by its type ([#4327](https://github.com/bastani-inc/atomic/issues/4327))
- A workflow run's pending-stage route registration that the broker does not acknowledge within 10 seconds now fails with `IntercomPendingStageRouteTimeoutError` (`code: "pending_stage_route_timeout"`), which names the run, how many roster stages the registration carried, the bound and how long it waited, and is still a recoverable broker timeout ([#4376](https://github.com/bastani-inc/atomic/issues/4376))
- A message a workflow stage's pending-stage delivery hands over after its Intercom runtime ended fails with `IntercomRuntimeInactiveError` too, and stays queued for the stage ([#4391](https://github.com/bastani-inc/atomic/issues/4391))

### Fixed

- A reconnect re-authorizes only the subagents that are still running. Children that were released, parked, dropped, reported gone or finished are no longer re-authorized one by one on every reconnect, and waking a child again no longer adds another entry for it ([#4326](https://github.com/bastani-inc/atomic/issues/4326))
- A session of a newer Atomic no longer fails with `broker-routing-unavailable` when an older version's broker is running. It replaces the older broker with its own, waiting up to a minute for the older process to exit (about 30 seconds on Windows with sessions connected) while sessions of either version wait for the successor, and sessions of the older version reconnect to it under their session IDs and keep exchanging messages with the new ones. Each broker reports the range of Intercom protocol versions it accepts, keeps accepting every request an Atomic 0.9.71 session sends, and never sends such a session a message it does not handle. A broker that cannot be replaced is used on this machine only, with one warning, unless multi-node storage is selected or the broker routes across machines; then the session is still refused with `IntercomRoutingUnavailableError` ([#4538](https://github.com/bastani-inc/atomic/issues/4538))
- A message a workflow stage's queue delivered is replayed when the stage's session is recovered, such as by a pooled stage's replacement on another host, instead of being deferred or shown only as history because its sender is not connected there ([#4391](https://github.com/bastani-inc/atomic/issues/4391))
- The intercom broker writes `broker.pid` before its socket accepts connections, so a client that has connected, including one that waited for the broker to answer, always finds the pid file naming the running broker. Brokers that start at the same time take turns, and one that finds a live broker leaves its pid file alone ([#4409](https://github.com/bastani-inc/atomic/issues/4409))
- A send to a recipient on another broker node that is still saving the message no longer ends uncertain because one of the recipient's progress reports arrived late, as happens when its machine is busy. Once the destination broker has claimed the message, a recipient that misses one report gets one more receipt wait to report, so a claimed recipient on another node that neither confirms nor reports is reported uncertain after about 16 seconds instead of 8, while unclaimed sends and same-node sends still end uncertain after about 8 seconds ([#4443](https://github.com/bastani-inc/atomic/issues/4443))
- With multi-node routing on, a send that another machine's broker queued for a released subagent is now delivered after its owner's broker or the owner's process was killed, or while that broker could not reach the shared database. Before, such a send could stay queued forever because nothing woke the subagent. The owner's broker now wakes the subagent when the owner holds sends for it again, for example after either restarts, and otherwise within about 30 seconds, and the subagent receives the queued messages once each, in the order they were queued. This holds even when the owner returns after the brokers stopped remembering the subagent's session, seven days after it last connected ([#4401](https://github.com/bastani-inc/atomic/issues/4401))
- On Windows, an Intercom broker that shuts down, on `atomic intercom restart` or when it retires idle, now exits as soon as it has closed. Before, it could stay alive for about 30 seconds after closing its pipe, and sessions connecting to it in that time waited until their connection timed out ([#4497](https://github.com/bastani-inc/atomic/pull/4497))
- A workflow run whose Intercom registration races a retiring broker, such as a run resumed just as the broker's idle window ends after its previous process was killed, spawns the replacement broker and registers with it instead of failing with `Intercom broker went away before it registered this session`. A run's route connection now retries like a session's own connection, for up to 10 seconds, and fails with `IntercomBrokerSuccessorTimeoutError` (`code: "broker-successor-timeout"`) only if no broker takes over ([#4496](https://github.com/bastani-inc/atomic/issues/4496))
- With multi-node routing on, a released subagent whose broker restarted while it ran is woken by the next send to it. Before, when the subagent reconnected to the restarted broker just as it was released, that late registration could end the reservation its owner had just made, so later sends waited for it without waking it ([#4488](https://github.com/bastani-inc/atomic/issues/4488))
- With multi-node routing on, a send to a released subagent on another machine reaches it when it is sent just as the subagent is released, or arrives while it is being released again. Before, such a send could wait without waking the subagent and fail after 20 seconds with `recipient_parked` ("still being restored after the restart"), or reach it only at the next 30-second check. A send held for a subagent now also reaches it as soon as the wake that restores it registers, instead of at the next outcome check up to 5 seconds later ([#4488](https://github.com/bastani-inc/atomic/issues/4488))
- With multi-node routing on, one send held during a subagent's release wakes it only once, even when both the sender's broker and the owner's broker notice it. Before, their overlapping checks could restore the child a second time without another message. Later sends and subsequent releases still wake it normally ([#4488](https://github.com/bastani-inc/atomic/issues/4488))
- With multi-node routing on, a send to a released subagent on another machine that the sender's broker routed while the subagent was still connected, but queued only after it disconnected, now wakes the subagent right away. Before, nothing woke the subagent for it until the owner's broker's next check, up to 30 seconds later. The send still reaches the subagent once, in order, and wakes it only once ([#4512](https://github.com/bastani-inc/atomic/issues/4512))

## [0.9.59] - 2026-11-01

### Fixed

- On Windows, sessions reconnect to a new intercom broker right after the running one dies, instead of waiting out the whole broker start-up timeout and failing with `Broker failed to start within timeout`. The dead broker's hidden `cmd.exe` launcher holds `broker.log` for a moment after the broker exits, and the respawn mistook that for another broker still starting; it now waits up to a second for the log to be released first. ([#4152](https://github.com/bastani-inc/atomic/pull/4152))

## [0.9.59-alpha.1] - 2026-11-01

### Fixed

- On Windows, sessions reconnect to a new intercom broker right after the running one dies, instead of waiting out the whole broker start-up timeout and failing with `Broker failed to start within timeout`. The dead broker's hidden `cmd.exe` launcher holds `broker.log` for a moment after the broker exits, and the respawn mistook that for another broker still starting; it now waits up to a second for the log to be released first. ([#4152](https://github.com/bastani-inc/atomic/pull/4152))

## [0.9.56] - 2026-10-30

### Fixed

- A workflow stage whose session was replaced while it waited for its workflow's owner to register no longer registers a session of its own afterwards. The wait checked that the session was still live before it, not after, so the stage's start-up went on to spawn the broker and register again for a session that was gone, and the connection it opened was never closed. It now stops when the wait ends if the session was replaced ([#4129](https://github.com/bastani-inc/atomic/issues/4129))

## [0.9.56-alpha.1] - 2026-10-30

### Fixed

- A workflow stage whose session was replaced while it waited for its workflow's owner to register no longer registers a session of its own afterwards. The wait checked that the session was still live before it, not after, so the stage's start-up went on to spawn the broker and register again for a session that was gone, and the connection it opened was never closed. It now stops when the wait ends if the session was replaced ([#4129](https://github.com/bastani-inc/atomic/issues/4129))

## [0.9.55] - 2026-10-30

### Fixed

- Intercom no longer fails to start on a busy machine or with an empty jiti cache because the broker was still starting. A new broker now gets 30 seconds, not 5, to answer on its socket. That is sized from measured start-up: 0.5 s on an idle machine, 2.6 s with five processes per core, and 8.7 s, 15 s and 28 s with an empty jiti cache at five, nine and seventeen. `brokerStartupTimeoutMs` in the Intercom `config.json` changes it, and the `Broker failed to start within timeout` error now names that setting. On Windows, a broker that crashes during start-up is reported as soon as it exits, with its log, instead of after that whole budget: the broker writes its own pid to `broker.starting` in the Intercom directory as its first act, and the session that spawned it watches that process. Only a broker that is alive and not yet listening is waited for the full budget.
- A session that connects as the broker retires, whether idle for its window, shut down or replaced, no longer fails with `Connection closed before registration` or `connect ENOENT`. A broker that is closing answers a registration with `broker_retiring` instead of accepting a session it is about to drop, including one still waiting for its multi-node presence write when the shutdown begins. A connection that ended before the broker answered, with nothing answering on its socket any more, is a recoverable disconnect. The session spawns the replacement broker and registers again for up to ten seconds, so a child session's launch and a workflow stage's warm-up no longer fail on the race.

## [0.9.55-alpha.1] - 2026-10-30

### Fixed

- Intercom no longer fails to start on a busy machine or with an empty jiti cache because the broker was still starting. A new broker now gets 30 seconds, not 5, to answer on its socket. That is sized from measured start-up: 0.5 s on an idle machine, 2.6 s with five processes per core, and 8.7 s, 15 s and 28 s with an empty jiti cache at five, nine and seventeen. `brokerStartupTimeoutMs` in the Intercom `config.json` changes it, and the `Broker failed to start within timeout` error now names that setting. On Windows, a broker that crashes during start-up is reported as soon as it exits, with its log, instead of after that whole budget: the broker writes its own pid to `broker.starting` in the Intercom directory as its first act, and the session that spawned it watches that process. Only a broker that is alive and not yet listening is waited for the full budget.
- A session that connects as the broker retires, whether idle for its window, shut down or replaced, no longer fails with `Connection closed before registration` or `connect ENOENT`. A broker that is closing answers a registration with `broker_retiring` instead of accepting a session it is about to drop, including one still waiting for its multi-node presence write when the shutdown begins. A connection that ended before the broker answered, with nothing answering on its socket any more, is a recoverable disconnect. The session spawns the replacement broker and registers again for up to ten seconds, so a child session's launch and a workflow stage's warm-up no longer fail on the race.

## [0.9.48] - 2026-10-27

### Fixed

- A session restored after Atomic restarts now rejoins the Intercom groups it had joined, so it can still reach its restored subagents in those groups without joining again. Each `join` and `leave` is saved with the session, and a restored session rejoins exactly the groups its own last record lists before it first connects. A group it left before the restart is not rejoined, a forked session does not inherit the record, and a session restored under a different home group keeps only its home group. The same holds for a resumed workflow stage, in process or on a replacement local worker: it comes back in its invocation group or subgroup and in every group it joined, so the launcher reaches it by path and its teammates by name ([#4079](https://github.com/bastani-inc/atomic/issues/4079))
- A send to a session that is not in any of the sender's groups, but is live in a group the sender's read-only `intercom list` peek can show, now fails with `<name> is live in group <group>; join it to send` instead of `Session not found`. Workflow groups keep their own rules: a workflow stage never gets the hint, no sender is told to join a `workflow:` group, and a session visible only in a group the peek refuses still gets `Session not found` ([#4079](https://github.com/bastani-inc/atomic/issues/4079))

## [0.9.48-alpha.1] - 2026-10-27

### Fixed

- A session restored after Atomic restarts now rejoins the Intercom groups it had joined, so it can still reach its restored subagents in those groups without joining again. Each `join` and `leave` is saved with the session, and a restored session rejoins exactly the groups its own last record lists before it first connects. A group it left before the restart is not rejoined, a forked session does not inherit the record, and a session restored under a different home group keeps only its home group. The same holds for a resumed workflow stage, in process or on a replacement local worker: it comes back in its invocation group or subgroup and in every group it joined, so the launcher reaches it by path and its teammates by name ([#4079](https://github.com/bastani-inc/atomic/issues/4079))
- A send to a session that is not in any of the sender's groups, but is live in a group the sender's read-only `intercom list` peek can show, now fails with `<name> is live in group <group>; join it to send` instead of `Session not found`. Workflow groups keep their own rules: a workflow stage never gets the hint, no sender is told to join a `workflow:` group, and a session visible only in a group the peek refuses still gets `Session not found` ([#4079](https://github.com/bastani-inc/atomic/issues/4079))

## [0.9.46] - 2026-10-27

### Fixed

- The session that launched a workflow run can now send to that run's stages by exact path (`workflow:<rootRunId>/<stage>`) and by pattern (`workflow:<rootRunId>/**`), and sees them in `intercom list`, without joining the run's invocation group. Before, the send was refused with `Target workflow run is in a different intercom group`, because the run's route is registered on a separate connection and the broker could not tell that the sender had launched the run. The launching session now proves this with a secret that only its own process holds, never the run's stages. Its group memberships do not change, so the run's stages still cannot message it. A session that joins `workflow:<rootRunId>` keeps the same authority, and every other session is still refused, now with an error that names the group to join ([#4006](https://github.com/bastani-inc/atomic/issues/4006))
- A send to a recipient that is still saving the message, such as a stage on a local worker whose journal commit waits behind other writers, now waits for that save instead of reporting after 8 s that the outcome is uncertain. The recipient reports progress while it saves; a recipient that dies stops reporting, so its sender still hears the outcome is uncertain, and no save holds a sender longer than 2 minutes. This also holds when the recipient is connected through another broker node ([#3983](https://github.com/bastani-inc/atomic/issues/3983))
- A connection to the Intercom broker that the operating system refuses because the broker socket's listen backlog is full, as happens when a large pooled fan-out starts many sessions at once, is now retried briefly instead of failing that session's Intercom ([#3904](https://github.com/bastani-inc/atomic/issues/3904))
- A session that launched a workflow run, or that joined `workflow:<rootRunId>` from another group, now receives the failure notice when a message it queued to one of the run's pending stages becomes undeliverable (for example because the stage was skipped). The notice used to reach only senders registered in the run's own group, so these senders never learned their message was dropped. The notice still goes only to the session that sent the message ([#4006](https://github.com/bastani-inc/atomic/issues/4006))
- A send to a session on another broker node that quits cleanly while the send is being routed is now queued for that session and delivered when it reconnects, as a send made after the quit is. Before, when the sender's broker still saw the session as connected, the sender waited 8 s for a receipt that could never come and was told the outcome was uncertain, although the message had not reached anyone.
- A workflow stage registered outside a run (another run's stage, or an isolated subgroup stage of the same run) that tries to send to the run's stages is now told `A workflow stage in <its group> cannot send to stages of workflow:<rootRunId>; joining that group does not grant it control`, instead of being told to join a group that would not help ([#4006](https://github.com/bastani-inc/atomic/issues/4006))

## [0.9.46-alpha.1] - 2026-10-27

### Fixed

- The session that launched a workflow run can now send to that run's stages by exact path (`workflow:<rootRunId>/<stage>`) and by pattern (`workflow:<rootRunId>/**`), and sees them in `intercom list`, without joining the run's invocation group. Before, the send was refused with `Target workflow run is in a different intercom group`, because the run's route is registered on a separate connection and the broker could not tell that the sender had launched the run. The launching session now proves this with a secret that only its own process holds, never the run's stages. Its group memberships do not change, so the run's stages still cannot message it. A session that joins `workflow:<rootRunId>` keeps the same authority, and every other session is still refused, now with an error that names the group to join ([#4006](https://github.com/bastani-inc/atomic/issues/4006))
- A send to a recipient that is still saving the message, such as a stage on a local worker whose journal commit waits behind other writers, now waits for that save instead of reporting after 8 s that the outcome is uncertain. The recipient reports progress while it saves; a recipient that dies stops reporting, so its sender still hears the outcome is uncertain, and no save holds a sender longer than 2 minutes. This also holds when the recipient is connected through another broker node ([#3983](https://github.com/bastani-inc/atomic/issues/3983))
- A connection to the Intercom broker that the operating system refuses because the broker socket's listen backlog is full, as happens when a large pooled fan-out starts many sessions at once, is now retried briefly instead of failing that session's Intercom ([#3904](https://github.com/bastani-inc/atomic/issues/3904))
- A session that launched a workflow run, or that joined `workflow:<rootRunId>` from another group, now receives the failure notice when a message it queued to one of the run's pending stages becomes undeliverable (for example because the stage was skipped). The notice used to reach only senders registered in the run's own group, so these senders never learned their message was dropped. The notice still goes only to the session that sent the message ([#4006](https://github.com/bastani-inc/atomic/issues/4006))
- A send to a session on another broker node that quits cleanly while the send is being routed is now queued for that session and delivered when it reconnects, as a send made after the quit is. Before, when the sender's broker still saw the session as connected, the sender waited 8 s for a receipt that could never come and was told the outcome was uncertain, although the message had not reached anyone.
- A workflow stage registered outside a run (another run's stage, or an isolated subgroup stage of the same run) that tries to send to the run's stages is now told `A workflow stage in <its group> cannot send to stages of workflow:<rootRunId>; joining that group does not grant it control`, instead of being told to join a group that would not help ([#4006](https://github.com/bastani-inc/atomic/issues/4006))

## [0.9.44] - 2026-10-25

### Changed

- `intercom list` lists at most 5 sticky delivery states per workflow row: states that still need action first, then the most recent deliveries. A final line reports how many were omitted and the total in each state, and the row details carry the same totals as `deliveryStateCounts` and `omittedDeliveryStates`. In a 640-child workflow, each list result had stored about 3 MB of delivery states in the session transcript. A test with 8,000 queued messages in 163 rows shrinks the list result from about 4.6 MB to about 0.2 MB. The broker applies the same bound to rows announced by older workflow hosts.
- Intercom `send` and `ask` take a `delivery` option, and the default is now `"steer"`: a message to a working subagent or live workflow stage arrives after the recipient's current tool calls finish instead of cancelling its work, so peers in a swarm no longer abort each other's long-running tool calls. `"followUp"` waits until the recipient finishes and stops. `"interrupt"` keeps the previous behavior of cancelling the recipient's current model call or tool call, and is now opt-in ([#3921](https://github.com/bastani-inc/atomic/issues/3921))
- The `intercom` skill now presents unlimited peer-to-peer (swarm) coordination as the default, with a broadcast example and guidance for agents to discover and talk to peers proactively. It also covers scaling a swarm to hundreds or thousands of agents organized into teams.

### Fixed

- A pooled workflow stage whose Intercom extension delivers queued messages at startup no longer fails with `Extension startup failed: …intercom…: Storage unavailable: node-sqlite at <journal>` while other processes are writing heavily to the workflow journal. The journal write now waits for the lock, and any remaining failure states its SQLite cause
- Intercom `send` and `ask` to a workflow-stage target (`workflow:<rootRunId>/...`, including patterns) no longer fetch the whole session list before sending. The broker resolves those targets itself, so the extra request only added load, and when many stages sent at once some sends failed with `List sessions timeout` ([#3931](https://github.com/bastani-inc/atomic/issues/3931))
- Receiving a large Intercom message (for example a big workflow roster) no longer copies its data again for every chunk that arrives, which made large frames cost quadratic time ([#3931](https://github.com/bastani-inc/atomic/issues/3931))
- An implicit Intercom `reply` no longer answers a message the agent has not seen yet. Before, a queued message (for example a `"followUp"` ask that arrived while a tool ran) could become the reply target as soon as any new turn started, including the continuation after that tool call, so the reply reached the wrong sender or thread. A message now becomes the reply target only when it enters the agent's context, including when Intercom is loaded through its lazy entry point, and every ask that enters the context in the same turn (for example several `"followUp"` asks delivered together) can still be answered with an implicit `reply` after the first one is answered ([#3921](https://github.com/bastani-inc/atomic/issues/3921), follow-up to [#3924](https://github.com/bastani-inc/atomic/pull/3924))
- Workflow stages that start while their run's Intercom route is still registering, or is registering again after its connection dropped, no longer fail every Intercom call with `Live workflow-stage route has no registered workflow owner`. The stage waits for the route to come back before it uses Intercom, instead of giving up after a few quick retries ([#3904](https://github.com/bastani-inc/atomic/issues/3904))
- Workflow route owners now register the routes of every run in a workflow invocation over one broker connection instead of opening one connection per run. The connection is per workflow invocation rather than per host because the broker grants route ownership per invocation group. All child runs of one root share that connection, whatever the fan-out size, so a large fan-out of child workflows no longer builds a connection backlog at the broker, and a run whose route moves to a new capability keeps the connection the other runs use. A run whose route the broker refuses moves to a connection of its own, so it cannot take the other runs' routes down with it. Only refused runs get such a connection, so the number of extra connections is bounded by the refused runs, not by the number of runs ([#3904](https://github.com/bastani-inc/atomic/issues/3904))
- When the Intercom broker refuses one workflow run's route, for example a route that another session owns, it now refuses that route on its own and keeps the shared route connection open, so the routes of the other runs in the same workflow invocation are no longer dropped for a reconnect. Authorization is unchanged: the same registrations are refused for the same reasons. The route owner retries only the refused run, on its own backoff. With an older broker, which still ends the connection, the refused run still moves to a connection of its own. Clients that do not ask for this, including older ones, keep the previous behavior ([#3906](https://github.com/bastani-inc/atomic/issues/3906))

## [0.9.44-alpha.6] - 2026-10-25

### Changed

- `intercom list` lists at most 5 sticky delivery states per workflow row: states that still need action first, then the most recent deliveries. A final line reports how many were omitted and the total in each state, and the row details carry the same totals as `deliveryStateCounts` and `omittedDeliveryStates`. In a 640-child workflow, each list result had stored about 3 MB of delivery states in the session transcript. A test with 8,000 queued messages in 163 rows shrinks the list result from about 4.6 MB to about 0.2 MB. The broker applies the same bound to rows announced by older workflow hosts.

## [0.9.44-alpha.5] - 2026-10-25

### Fixed

- A pooled workflow stage whose Intercom extension delivers queued messages at startup no longer fails with `Extension startup failed: …intercom…: Storage unavailable: node-sqlite at <journal>` while other processes are writing heavily to the workflow journal. The journal write now waits for the lock, and any remaining failure states its SQLite cause

## [0.9.44-alpha.3] - 2026-10-25

### Fixed

- Intercom `send` and `ask` to a workflow-stage target (`workflow:<rootRunId>/...`, including patterns) no longer fetch the whole session list before sending. The broker resolves those targets itself, so the extra request only added load, and when many stages sent at once some sends failed with `List sessions timeout` ([#3931](https://github.com/bastani-inc/atomic/issues/3931))
- Receiving a large Intercom message (for example a big workflow roster) no longer copies its data again for every chunk that arrives, which made large frames cost quadratic time ([#3931](https://github.com/bastani-inc/atomic/issues/3931))

## [0.9.44-alpha.2] - 2026-10-24

### Changed

- Intercom `send` and `ask` take a `delivery` option, and the default is now `"steer"`: a message to a working subagent or live workflow stage arrives after the recipient's current tool calls finish instead of cancelling its work, so peers in a swarm no longer abort each other's long-running tool calls. `"followUp"` waits until the recipient finishes and stops. `"interrupt"` keeps the previous behavior of cancelling the recipient's current model call or tool call, and is now opt-in ([#3921](https://github.com/bastani-inc/atomic/issues/3921))

### Fixed

- An implicit Intercom `reply` no longer answers a message the agent has not seen yet. Before, a queued message (for example a `"followUp"` ask that arrived while a tool ran) could become the reply target as soon as any new turn started, including the continuation after that tool call, so the reply reached the wrong sender or thread. A message now becomes the reply target only when it enters the agent's context, including when Intercom is loaded through its lazy entry point, and every ask that enters the context in the same turn (for example several `"followUp"` asks delivered together) can still be answered with an implicit `reply` after the first one is answered ([#3921](https://github.com/bastani-inc/atomic/issues/3921), follow-up to [#3924](https://github.com/bastani-inc/atomic/pull/3924))

## [0.9.44-alpha.1] - 2026-10-24

### Changed

- The `intercom` skill now presents unlimited peer-to-peer (swarm) coordination as the default, with a broadcast example and guidance for agents to discover and talk to peers proactively. It also covers scaling a swarm to hundreds or thousands of agents organized into teams.

### Fixed

- Workflow stages that start while their run's Intercom route is still registering, or is registering again after its connection dropped, no longer fail every Intercom call with `Live workflow-stage route has no registered workflow owner`. The stage waits for the route to come back before it uses Intercom, instead of giving up after a few quick retries ([#3904](https://github.com/bastani-inc/atomic/issues/3904))
- Workflow route owners now register the routes of every run in a workflow invocation over one broker connection instead of opening one connection per run. The connection is per workflow invocation rather than per host because the broker grants route ownership per invocation group. All child runs of one root share that connection, whatever the fan-out size, so a large fan-out of child workflows no longer builds a connection backlog at the broker, and a run whose route moves to a new capability keeps the connection the other runs use. A run whose route the broker refuses moves to a connection of its own, so it cannot take the other runs' routes down with it. Only refused runs get such a connection, so the number of extra connections is bounded by the refused runs, not by the number of runs ([#3904](https://github.com/bastani-inc/atomic/issues/3904))
- When the Intercom broker refuses one workflow run's route, for example a route that another session owns, it now refuses that route on its own and keeps the shared route connection open, so the routes of the other runs in the same workflow invocation are no longer dropped for a reconnect. Authorization is unchanged: the same registrations are refused for the same reasons. The route owner retries only the refused run, on its own backoff. With an older broker, which still ends the connection, the refused run still moves to a connection of its own. Clients that do not ask for this, including older ones, keep the previous behavior ([#3906](https://github.com/bastani-inc/atomic/issues/3906))

## [0.9.43] - 2026-10-24

### Fixed

- Fixed `Intercom event relay failed (atomic:workflow-pending-stage-route): Intercom runtime no longer active` appearing in the session after a local workflow worker died and its child was replayed. Route updates that arrive while a run's previous route connection is still closing or opening, as they do when the run's route is replaced, no longer race each other: the newest route is registered over one connection and an update the replacement made obsolete ends quietly. A route connection abandoned because the session itself shut down is still reported ([#3887](https://github.com/bastani-inc/atomic/issues/3887))

## [0.9.43-alpha.1] - 2026-10-24

### Fixed

- Fixed `Intercom event relay failed (atomic:workflow-pending-stage-route): Intercom runtime no longer active` appearing in the session after a local workflow worker died and its child was replayed. Route updates that arrive while a run's previous route connection is still closing or opening, as they do when the run's route is replaced, no longer race each other: the newest route is registered over one connection and an update the replacement made obsolete ends quietly. A route connection abandoned because the session itself shut down is still reported ([#3887](https://github.com/bastani-inc/atomic/issues/3887))

## [0.9.42] - 2026-10-23

### Added

- `intercom({ action: "status" })` reports the broker's multi-node routing state, for example `Multi-node routing: on (adapter @bastani/atomic-storage-libsql, prefix none), 1 peer broker live (build-host)`, or why it is off or unavailable ([#3857](https://github.com/bastani-inc/atomic/issues/3857))
- The broker writes a positive line to `broker.log` when it starts: `Intercom multi-node routing is on (adapter <adapter>, prefix <prefix>)`, or `Intercom multi-node routing is off: <reason>`, also for an absent, in-memory, or domain-only selection, so a log without errors is no longer ambiguous ([#3856](https://github.com/bastani-inc/atomic/issues/3856), [#3857](https://github.com/bastani-inc/atomic/issues/3857))
- The broker answers status and shutdown requests from `atomic storage status`, `atomic intercom status`, and `atomic intercom restart`: its storage selection, sessions, multi-node state, and the other brokers live in the shared database. A restart lets connected sessions reconnect to a broker that reads the current storage selection, without closing them ([#3857](https://github.com/bastani-inc/atomic/issues/3857))

### Fixed

- Fixed Intercom remaining stuck on a broker that accepts connections but stops answering. New brokers monitor their own request handling and terminate after about a minute of failed health checks so clients can start one replacement. Timed-out client requests also check connection health before entering reconnect recovery, without restarting a responsive broker. Identical in-flight sends keep sharing one result through the health check. A bounded previous broker log and the latest watchdog diagnosis survive replacement ([#3862](https://github.com/bastani-inc/atomic/issues/3862)).
- Restarting an older broker on Windows no longer mistakes a lingering named pipe for a restarted broker after its process has exited ([#3857](https://github.com/bastani-inc/atomic/issues/3857))

## [0.9.42-alpha.1] - 2026-10-23

### Added

- `intercom({ action: "status" })` reports the broker's multi-node routing state, for example `Multi-node routing: on (adapter @bastani/atomic-storage-libsql, prefix none), 1 peer broker live (build-host)`, or why it is off or unavailable ([#3857](https://github.com/bastani-inc/atomic/issues/3857))
- The broker writes a positive line to `broker.log` when it starts: `Intercom multi-node routing is on (adapter <adapter>, prefix <prefix>)`, or `Intercom multi-node routing is off: <reason>`, also for an absent, in-memory, or domain-only selection, so a log without errors is no longer ambiguous ([#3856](https://github.com/bastani-inc/atomic/issues/3856), [#3857](https://github.com/bastani-inc/atomic/issues/3857))
- The broker answers status and shutdown requests from `atomic storage status`, `atomic intercom status`, and `atomic intercom restart`: its storage selection, sessions, multi-node state, and the other brokers live in the shared database. A restart lets connected sessions reconnect to a broker that reads the current storage selection, without closing them ([#3857](https://github.com/bastani-inc/atomic/issues/3857))

### Fixed

- Fixed Intercom remaining stuck on a broker that accepts connections but stops answering. New brokers monitor their own request handling and terminate after about a minute of failed health checks so clients can start one replacement. Timed-out client requests also check connection health before entering reconnect recovery, without restarting a responsive broker. Identical in-flight sends keep sharing one result through the health check. A bounded previous broker log and the latest watchdog diagnosis survive replacement ([#3862](https://github.com/bastani-inc/atomic/issues/3862)).
- Restarting an older broker on Windows no longer mistakes a lingering named pipe for a restarted broker after its process has exited ([#3857](https://github.com/bastani-inc/atomic/issues/3857))

## [0.9.41] - 2026-10-22

### Changed

- Workflow route updates cost the Intercom broker far less when many runs are active. The broker now acknowledges each route registration itself instead of the session listing the previous version requested after every update, and each run's route connection retries on its own backoff, with limited concurrency, instead of all of them reconnecting at once. A workflow stage that starts while its run's route connection is waiting to retry waits for that retry rather than failing, and a retry that fails is retried by the stage like any other connection timeout. Mixed versions keep working: with an older broker the session listing is still used, and older sessions work with the new broker.

### Fixed

- `intercom list` with a `group` that names a workflow invocation group you are not a member of no longer reports `No sessions or workflow stages in this group.` The group is visible only to its members, so the peek now says that and tells you to `intercom join` it to see its stages, instead of looking like a run whose stages had all disappeared.
- Fixed `Intercom event relay failed (atomic:workflow-pending-stage-route): Connection timeout` repeating for every route update when 50 or more workflows ran at once. A broker that is slow to answer a connection is now a recoverable condition that background relays retry quietly. A broker that stays unresponsive for a minute is reported once, and Intercom tool calls you make still report the failure.
- Fixed a single workflow run's route connection failing to connect and dropping the session's healthy Intercom connection, which re-created every run's connection at the same time.

## [0.9.41-alpha.1] - 2026-10-21

### Changed

- Workflow route updates cost the Intercom broker far less when many runs are active. The broker now acknowledges each route registration itself instead of the session listing the previous version requested after every update, and each run's route connection retries on its own backoff, with limited concurrency, instead of all of them reconnecting at once. A workflow stage that starts while its run's route connection is waiting to retry waits for that retry rather than failing, and a retry that fails is retried by the stage like any other connection timeout. Mixed versions keep working: with an older broker the session listing is still used, and older sessions work with the new broker.

### Fixed

- `intercom list` with a `group` that names a workflow invocation group you are not a member of no longer reports `No sessions or workflow stages in this group.` The group is visible only to its members, so the peek now says that and tells you to `intercom join` it to see its stages, instead of looking like a run whose stages had all disappeared.
- Fixed `Intercom event relay failed (atomic:workflow-pending-stage-route): Connection timeout` repeating for every route update when 50 or more workflows ran at once. A broker that is slow to answer a connection is now a recoverable condition that background relays retry quietly. A broker that stays unresponsive for a minute is reported once, and Intercom tool calls you make still report the failure.
- Fixed a single workflow run's route connection failing to connect and dropping the session's healthy Intercom connection, which re-created every run's connection at the same time.

## [0.9.40] - 2026-10-20

### Added

- Added multi-node routing: Intercom brokers on different machines that select the same shared `storage` (in settings, `ATOMIC_STORAGE`, or `--storage`) now deliver messages to each other through that database. A message to a session on another machine arrives exactly like a local one, with the same sender identity, replies and asks, group rules, supervisor routes and save-before-delivered receipts. A send to a session that is offline, including one that quit cleanly in the last 7 days, is reported as queued for an offline session and delivered when it reconnects on any broker. Brokers coordinate only through the shared database and a polled wake-up signal; there is no broker-to-broker network connection. Without a shared `storage` selection, Intercom behaves as before.

### Fixed

- On resume, Intercom messages interrupted by an exit are replayed only if their sender is connected again. Messages from a peer that is gone no longer start a hidden turn: they appear once as history in a visible notice that tells the agent the peer is gone. A resumed session that used Intercom re-registers right away. A resumed session or restored background subagent also keeps the Intercom session ID it had before the restart (unless a live session holds it), so peers can reach it by its name, by that ID, or by its Atomic session ID instead of getting `Session not found` ([#3760](https://github.com/bastani-inc/atomic/issues/3760)).
- Intercom now keeps an interrupted workflow run's targets with the restarted session that launched the run, so messages sent before `/workflow resume` are queued instead of failing with `Session not found`. If another session resumes the run, it takes over those targets, and the restarted session stops answering for the run ([#3760](https://github.com/bastani-inc/atomic/issues/3760)).
- A `send` or `ask` to a background subagent that its restarted owner has not restored yet now waits for it, whoever sends it: the session that owns it, a sibling subagent, a workflow stage, or another session in the subagent's group. This applies whether the message is addressed by the subagent's name, its Atomic session ID, or the Intercom session ID it had before the restart. The wait starts when the owning session starts, not only once its recovery has restored the subagent, and recovery takes the wait over without dropping or repeating a message. For the subagents of an interrupted workflow run's stages, the session that launched the run holds them while the run waits for `/workflow resume`, and the resumed stage takes the hold over, so a message sent in that interval is delivered once after the subagent reconnects. Waiting messages are delivered once each, in the order each sender sent them, as soon as the subagent registers again, and each sender gets its usual confirmation. A message still waiting after 20 seconds gets a "still being restored, try again" error; the owning session is told instead when the subagent was relaunched but has not reconnected. If the subagent did not survive the restart, waiting and later messages get an explicit "did not survive the restart and is gone" error instead of `Session not found`; senders other than the owner get it while the owning session stays connected to Intercom. If another Atomic session resumes the run, the messages waiting for its subagents get an error saying so. If the owning session disconnects, waiting messages get `Session not found`; a wait that nothing restores also ends after 60 seconds. Messages to a subagent while no Atomic process of its owner is running are not queued and get `Session not found` ([#3760](https://github.com/bastani-inc/atomic/issues/3760)).
- If Intercom cannot be reached when a session resumes, its interrupted Intercom messages are no longer discarded or attributed to peers that are gone. They stay pending without starting a turn, one notice says that Intercom was unreachable and the deliveries were deferred, and the next resume decides about them again. The same applies to messages from a background subagent that was relaunched but has not re-registered with Intercom yet: they are deferred, not dropped, and the subagent is not reported as gone ([#3760](https://github.com/bastani-inc/atomic/issues/3760)).
- Intercom messages that reach a busy session are no longer lost if that session is killed or crashes before it goes idle. The recipient saves each message to its session when it arrives, and the sender sees `delivered` only after that save. Resuming the session with `atomic --session <id>` or `/resume` shows every saved message it never showed or otherwise handled (a reply already returned to a waiting `ask` or a message it refused is not shown again), once each and in arrival order, after the transcript appears. Saved messages pass the same sender check as interrupted Intercom deliveries: only a message whose sender is connected again starts a turn; a message from a sender that is gone is added once, in full, to the session history without starting a turn, and the recovery notice says the sender is gone. A message whose sender cannot be checked is deferred until the session is opened again: Intercom was unreachable, or the sender is a relaunched subagent that has not reconnected yet. When the recipient does not confirm the save in time, the sender gets an explicit failure saying the outcome is uncertain instead of a false `delivered`, and a recipient that reconnects before confirming receives the message again without showing it twice, and its answer to an `ask` still reaches the waiting sender. Recipients from earlier Atomic versions keep the previous behavior, and so does an Intercom broker from an earlier version that is still running after an upgrade: upgraded sessions keep working with it and still save each message on arrival. Sessions started with `--no-session` are still not saved ([#3761](https://github.com/bastani-inc/atomic/issues/3761)).

## [0.9.40-alpha.1] - 2026-10-20

### Added

- Added multi-node routing: Intercom brokers on different machines that select the same shared `storage` (in settings, `ATOMIC_STORAGE`, or `--storage`) now deliver messages to each other through that database. A message to a session on another machine arrives exactly like a local one, with the same sender identity, replies and asks, group rules, supervisor routes and save-before-delivered receipts. A send to a session that is offline, including one that quit cleanly in the last 7 days, is reported as queued for an offline session and delivered when it reconnects on any broker. Brokers coordinate only through the shared database and a polled wake-up signal; there is no broker-to-broker network connection. Without a shared `storage` selection, Intercom behaves as before.

### Fixed

- On resume, Intercom messages interrupted by an exit are replayed only if their sender is connected again. Messages from a peer that is gone no longer start a hidden turn: they appear once as history in a visible notice that tells the agent the peer is gone. A resumed session that used Intercom re-registers right away. A resumed session or restored background subagent also keeps the Intercom session ID it had before the restart (unless a live session holds it), so peers can reach it by its name, by that ID, or by its Atomic session ID instead of getting `Session not found` ([#3760](https://github.com/bastani-inc/atomic/issues/3760)).
- Intercom now keeps an interrupted workflow run's targets with the restarted session that launched the run, so messages sent before `/workflow resume` are queued instead of failing with `Session not found`. If another session resumes the run, it takes over those targets, and the restarted session stops answering for the run ([#3760](https://github.com/bastani-inc/atomic/issues/3760)).
- A `send` or `ask` to a background subagent that its restarted owner has not restored yet now waits for it, whoever sends it: the session that owns it, a sibling subagent, a workflow stage, or another session in the subagent's group. This applies whether the message is addressed by the subagent's name, its Atomic session ID, or the Intercom session ID it had before the restart. The wait starts when the owning session starts, not only once its recovery has restored the subagent, and recovery takes the wait over without dropping or repeating a message. For the subagents of an interrupted workflow run's stages, the session that launched the run holds them while the run waits for `/workflow resume`, and the resumed stage takes the hold over, so a message sent in that interval is delivered once after the subagent reconnects. Waiting messages are delivered once each, in the order each sender sent them, as soon as the subagent registers again, and each sender gets its usual confirmation. A message still waiting after 20 seconds gets a "still being restored, try again" error; the owning session is told instead when the subagent was relaunched but has not reconnected. If the subagent did not survive the restart, waiting and later messages get an explicit "did not survive the restart and is gone" error instead of `Session not found`; senders other than the owner get it while the owning session stays connected to Intercom. If another Atomic session resumes the run, the messages waiting for its subagents get an error saying so. If the owning session disconnects, waiting messages get `Session not found`; a wait that nothing restores also ends after 60 seconds. Messages to a subagent while no Atomic process of its owner is running are not queued and get `Session not found` ([#3760](https://github.com/bastani-inc/atomic/issues/3760)).
- If Intercom cannot be reached when a session resumes, its interrupted Intercom messages are no longer discarded or attributed to peers that are gone. They stay pending without starting a turn, one notice says that Intercom was unreachable and the deliveries were deferred, and the next resume decides about them again. The same applies to messages from a background subagent that was relaunched but has not re-registered with Intercom yet: they are deferred, not dropped, and the subagent is not reported as gone ([#3760](https://github.com/bastani-inc/atomic/issues/3760)).
- Intercom messages that reach a busy session are no longer lost if that session is killed or crashes before it goes idle. The recipient saves each message to its session when it arrives, and the sender sees `delivered` only after that save. Resuming the session with `atomic --session <id>` or `/resume` shows every saved message it never showed or otherwise handled (a reply already returned to a waiting `ask` or a message it refused is not shown again), once each and in arrival order, after the transcript appears. Saved messages pass the same sender check as interrupted Intercom deliveries: only a message whose sender is connected again starts a turn; a message from a sender that is gone is added once, in full, to the session history without starting a turn, and the recovery notice says the sender is gone. A message whose sender cannot be checked is deferred until the session is opened again: Intercom was unreachable, or the sender is a relaunched subagent that has not reconnected yet. When the recipient does not confirm the save in time, the sender gets an explicit failure saying the outcome is uncertain instead of a false `delivered`, and a recipient that reconnects before confirming receives the message again without showing it twice, and its answer to an `ask` still reaches the waiting sender. Recipients from earlier Atomic versions keep the previous behavior, and so does an Intercom broker from an earlier version that is still running after an upgrade: upgraded sessions keep working with it and still save each message on arrival. Sessions started with `--no-session` are still not saved ([#3761](https://github.com/bastani-inc/atomic/issues/3761)).

## [0.9.39] - 2026-10-19

### Added

- A workflow stage whose session was released from memory when its run ended stays in the session list under its previous name, as `closed · reply: post-mortem only`, while the session that ran the workflow is open. An ask to it reopens the stage's saved conversation, runs one turn with the question, and returns that turn's answer, or a failure if the conversation cannot be reopened; a plain send reaches the session that ran the workflow ([#3622](https://github.com/bastani-inc/atomic/issues/3622) by [@vishnu363728](https://github.com/vishnu363728)).

## [0.9.39-alpha.1] - 2026-10-19

### Added

- A workflow stage whose session was released from memory when its run ended stays in the session list under its previous name, as `closed · reply: post-mortem only`, while the session that ran the workflow is open. An ask to it reopens the stage's saved conversation, runs one turn with the question, and returns that turn's answer, or a failure if the conversation cannot be reopened; a plain send reaches the session that ran the workflow ([#3622](https://github.com/bastani-inc/atomic/issues/3622) by [@vishnu363728](https://github.com/vishnu363728)).

## [0.9.38] - 2026-10-18

### Fixed

- Fixed queued workflow instructions being blocked by broker warm-up during model fallback. Stored instructions are admitted before connecting, including sticky messages for replacement sessions ([#3628](https://github.com/bastani-inc/atomic/issues/3628)).
- Intercom tools now await session records before reporting success or clearing pending replies. Failed commits reach the existing error handling, including local subagent relay diagnostics.
- Session-list and compose overlays now close when reload or shutdown begins instead of keeping their commands pending.
- Compose sends already in progress now finish delivery and save exactly one sent-message record even when reload or shutdown dismisses the overlay.
- Fixed retries of answered Intercom asks reopening pending reply routes and allowing a second distinct reply ([#3666](https://github.com/bastani-inc/atomic/issues/3666)).

## [0.9.38-alpha.6] - 2026-10-16

### Fixed

- Intercom tools now await session records before reporting success or clearing pending replies. Failed commits reach the existing error handling, including local subagent relay diagnostics.
- Session-list and compose overlays now close when reload or shutdown begins instead of keeping their commands pending.
- Compose sends already in progress now finish delivery and save exactly one sent-message record even when reload or shutdown dismisses the overlay.
- Fixed retries of answered Intercom asks reopening pending reply routes and allowing a second distinct reply ([#3666](https://github.com/bastani-inc/atomic/issues/3666)).

## [0.9.38-alpha.5] - 2026-10-16

### Fixed

- Fixed queued workflow instructions being blocked by broker warm-up during model fallback. Stored instructions are admitted before connecting, including sticky messages for replacement sessions ([#3628](https://github.com/bastani-inc/atomic/issues/3628)).

## [0.9.28] - 2026-10-08

### Fixed

- Fixed a slow-starting intercom broker taking over a live broker's socket, which left a connected session unreachable by `intercom list` and `send`, so messages to it were silently not delivered ([#3505](https://github.com/bastani-inc/atomic/issues/3505)).
- Fixed intercom occasionally reporting `Intercom not connected: connect ENOENT …/broker.sock` when a session connected just as an idle broker was shutting down.

## [0.9.28-alpha.5] - 2026-10-08

### Fixed

- Fixed a slow-starting intercom broker taking over a live broker's socket, which left a connected session unreachable by `intercom list` and `send`, so messages to it were silently not delivered ([#3505](https://github.com/bastani-inc/atomic/issues/3505)).

## [0.9.28-alpha.1] - 2026-10-05

### Fixed

- Fixed intercom occasionally reporting `Intercom not connected: connect ENOENT …/broker.sock` when a session connected just as an idle broker was shutting down.

## [0.9.27] - 2026-10-05

### Fixed

- Fixed joined workflow groups being lost when extensions reload, including when retiring cleanup fails ([#3425](https://github.com/bastani-inc/atomic/issues/3425)).

## [0.9.27-alpha.1] - 2026-10-04

### Fixed

- Fixed joined workflow groups being lost when extensions reload, including when retiring cleanup fails ([#3425](https://github.com/bastani-inc/atomic/issues/3425)).

## [0.9.26] - 2026-10-04

### Fixed

- Fixed sticky workflow messages disappearing during stage startup, and added per-stage delivery and skip results to `intercom list` so retained future-message counts cannot be mistaken for receipt by every stage ([#3406](https://github.com/bastani-inc/atomic/issues/3406)).

## [0.9.26-alpha.4] - 2026-10-02

### Fixed

- Fixed sticky workflow messages disappearing during stage startup, and added per-stage delivery and skip results to `intercom list` so retained future-message counts cannot be mistaken for receipt by every stage ([#3406](https://github.com/bastani-inc/atomic/issues/3406)).

## [0.9.20] - 2026-09-24

### Added

- Intercom session targets now accept a unique 8-character hexadecimal UUID prefix within the sender's authorized group scope; collisions report every matching full UUID instead of selecting a session by ordering ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).

### Changed

- The `intercom` skill adds a peer-coordination pattern for subagents and workflow stages that share a group, covering connect, coordinate, learn, and debate exchanges alongside the existing supervisor-escalation patterns.

### Fixed

- Admitted subagent children now connect to Intercom when their session starts instead of on their own first Intercom call, so a working child launched from a workflow stage or main chat appears in `intercom list` and can be steered with `send`/`ask` from its supervisor and peers even if it never uses Intercom itself. A recoverable broker disconnect during that warm-up no longer aborts the child's launch; the child falls back to connecting lazily.
- Workflow-stage live route refusals now name the condition that failed — no registered workflow owner, capability mismatch, registrant outside the invocation group, non-agent stage key, or a genuine duplicate live owner — instead of reporting every case as `Live workflow-stage route is owned by another active session`. Each refusal carries a machine-readable `code` ([#3163](https://github.com/bastani-inc/atomic/issues/3163)).
- A stage that starts while its workflow owner is re-registering after a reconnect, or while the previous attempt's session is still being torn down, now recovers through the bounded warm-up retry instead of failing extension startup. Genuine duplicate live owners are still refused on every attempt; authority and configuration mismatches remain terminal ([#3163](https://github.com/bastani-inc/atomic/issues/3163)).
- A stage name reused by a later occurrence in the same run (for example `reviewer-a` in a second review round while the first round's completed session is still connected) no longer collides as a duplicate owner. The later stage registers under its stage id, and the ambiguous name keeps no live alias for either occurrence, so it routes through the workflow owner instead of reaching the earlier round ([#3163](https://github.com/bastani-inc/atomic/issues/3163)).
- The bundled `intercom` skill's optional cmux/tmux peer-launch examples now start `atomic` instead of `pi`, and the troubleshooting step refers to Atomic's bundled Intercom extension ([#3180](https://github.com/bastani-inc/atomic/issues/3180)).
- UUID-prefix targeting now keeps reply discovery within authorized relationships, resolves pending ask UUID prefixes before reply fallback, and accepts an isolated child's authorized supervisor prefix ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).
- Explicit reply names and full session IDs keep their original identity through broker collision checks, unique UUID prefixes still canonicalize to the stored session ID, and hidden same-name collisions refuse regardless of letter case ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).
- Canonicalized Intercom UUID-prefix sends revalidate the original selector against the broker's current authorized sessions, so a newly visible same-prefix UUID, exact name, or custom ID refuses instead of delivering to the previously unique identity ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).
- Prefix ambiguity refusals no longer include unauthorized or hidden session names when a canonicalized UUID-prefix send is rejected ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).
- Workflow children keep separate pending-ask lists from their parent stage and siblings. Stage replacement still preserves the stage's own pending asks ([#3105](https://github.com/bastani-inc/atomic/issues/3105)).
- Configuration, relay and disconnect diagnostics within SDK-owned work now use redacted session diagnostics instead of console output ([#3105](https://github.com/bastani-inc/atomic/issues/3105)).
- Supervisor progress updates show their original send timestamp and are labelled historical snapshots, so delayed hypotheses cannot be mistaken for current activity after a correction or final result ([#3039](https://github.com/bastani-inc/atomic/issues/3039)).

## [0.9.20-alpha.6] - 2026-09-22

### Fixed

- Admitted subagent children now connect to Intercom when their session starts instead of on their own first Intercom call, so a working child launched from a workflow stage or main chat appears in `intercom list` and can be steered with `send`/`ask` from its supervisor and peers even if it never uses Intercom itself. A recoverable broker disconnect during that warm-up no longer aborts the child's launch; the child falls back to connecting lazily.
- Workflow-stage live route refusals now name the condition that failed — no registered workflow owner, capability mismatch, registrant outside the invocation group, non-agent stage key, or a genuine duplicate live owner — instead of reporting every case as `Live workflow-stage route is owned by another active session`. Each refusal carries a machine-readable `code` ([#3163](https://github.com/bastani-inc/atomic/issues/3163)).
- A stage that starts while its workflow owner is re-registering after a reconnect, or while the previous attempt's session is still being torn down, now recovers through the bounded warm-up retry instead of failing extension startup. Genuine duplicate live owners are still refused on every attempt; authority and configuration mismatches remain terminal ([#3163](https://github.com/bastani-inc/atomic/issues/3163)).
- A stage name reused by a later occurrence in the same run (for example `reviewer-a` in a second review round while the first round's completed session is still connected) no longer collides as a duplicate owner. The later stage registers under its stage id, and the ambiguous name keeps no live alias for either occurrence, so it routes through the workflow owner instead of reaching the earlier round ([#3163](https://github.com/bastani-inc/atomic/issues/3163)).
- The bundled `intercom` skill's optional cmux/tmux peer-launch examples now start `atomic` instead of `pi`, and the troubleshooting step refers to Atomic's bundled Intercom extension ([#3180](https://github.com/bastani-inc/atomic/issues/3180)).

## [0.9.20-alpha.5] - 2026-09-20

### Changed

- The `intercom` skill adds a peer-coordination pattern for subagents and workflow stages that share a group, covering connect, coordinate, learn, and debate exchanges alongside the existing supervisor-escalation patterns.

## [0.9.20-alpha.4] - 2026-09-20

### Added

- Intercom session targets now accept a unique 8-character hexadecimal UUID prefix within the sender's authorized group scope; collisions report every matching full UUID instead of selecting a session by ordering ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).

### Fixed

- UUID-prefix targeting now keeps reply discovery within authorized relationships, resolves pending ask UUID prefixes before reply fallback, and accepts an isolated child's authorized supervisor prefix ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).

- Explicit reply names and full session IDs keep their original identity through broker collision checks, unique UUID prefixes still canonicalize to the stored session ID, and hidden same-name collisions refuse regardless of letter case ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).

- Canonicalized Intercom UUID-prefix sends revalidate the original selector against the broker's current authorized sessions, so a newly visible same-prefix UUID, exact name, or custom ID refuses instead of delivering to the previously unique identity ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).

- Prefix ambiguity refusals no longer include unauthorized or hidden session names when a canonicalized UUID-prefix send is rejected ([#2603](https://github.com/bastani-inc/atomic/issues/2603)).
- Workflow children keep separate pending-ask lists from their parent stage and siblings. Stage replacement still preserves the stage's own pending asks ([#3105](https://github.com/bastani-inc/atomic/issues/3105)).
- Configuration, relay and disconnect diagnostics within SDK-owned work now use redacted session diagnostics instead of console output ([#3105](https://github.com/bastani-inc/atomic/issues/3105)).

## [0.9.20-alpha.1] - 2026-09-14

### Fixed

- Supervisor progress updates show their original send timestamp and are labelled historical snapshots, so delayed hypotheses cannot be mistaken for current activity after a correction or final result ([#3039](https://github.com/bastani-inc/atomic/issues/3039)).

## [0.9.19] - 2026-09-13

Cumulative release of the `0.9.19-alpha.2` through `0.9.19-alpha.9` prereleases. Per-change details remain in the unchanged prerelease sections below.

### Breaking Changes

- Removed the model-facing `retryToken` parameter and result field. Intercom owns bounded reconnect retries; each new tool call remains a distinct operation, including identical messages.
- Explicit `replyTo` selectors reject stale, unknown, empty or sender-mismatched threads instead of falling back. Use `pending` to select the exact unresolved question.

### Changed

- Agent lists lead with copyable full session IDs and canonical workflow paths, followed by meaningful names, status, working directory and future queued counts. Live/terminal reply capability is separate from idle activity; closed workflow generations report post-mortem-only or unavailable routing.

### Fixed

- `send` and `ask` interrupt a working subagent or live workflow stage's current model call or cancellable tool and process messages in the same execution. Arrival order, persistence retries, duplicate suppression and exact reply correlation survive cancellation without replaying completed side effects.
- Targeted replies complete the requested ask even when an unrelated message is active. Cancelled turns without a reply retain the pending ask's context.
- Recoverable disconnects retry up to three times within one invocation with the same delivery identity. Cancellation stops retries; unresolved outcomes warn against automatic resending, and client retry state is released on exit.
- Broker refusals reject outstanding registered-client requests with the actual reason instead of timing out or reporting a generic disconnect. Lazy initialization, relay and cleanup diagnostics use the owning interactive session's notifications rather than raw console output.
- Recipient discovery excludes workflow routing/control connections and model-less prompt/tool nodes. Malformed purposes are rejected, legacy omitted purposes remain supported, and roster updates wait for broker processing. Same-name non-agent nodes do not hide genuine duplicate agents or invalidate connected aliases ([#2895](https://github.com/bastani-inc/atomic/pull/2895)).
- Terminal noninteractive children reject asks promptly, including socket-write races. Retained connected workflow stages preserve reply correlation after leaving the active roster; closed stages without post-mortem routing return lifecycle guidance.
- Busy noninteractive refusals return correlated delivery errors without starting another parent turn. Owner-bound completion waits for same-child messages in order, retries failed delivery, and never repeats task execution.
- Parallel child-to-parent requests use correlated replies without ending siblings, preserving empty questions, omitted decision notes and ordered attachments. Sends and progress remain nonblocking; single-child claimed handoffs are unchanged.

## [0.9.19-alpha.9] - 2026-09-12

### Breaking Changes

- Explicit `reply` selectors now fail closed: stale, unknown, empty, or sender-mismatched `replyTo` values no longer fall back to another active or pending thread. Use `pending` to select the exact unresolved question.

### Changed

- Agent-visible Intercom lists lead with copyable full session IDs and canonical workflow paths, keeping status, working directory, meaningful names, and future queued counts without redundant generated aliases.

### Fixed

- Targeted replies select the requested sender's pending ask even when an unrelated message triggered the current turn, so a delivered reply no longer leaves that ask waiting on the wrong thread.

## [0.9.19-alpha.6] - 2026-09-11

### Fixed

- A broker refusal received by an already-registered client now rejects that client's outstanding requests with the broker's own reason instead of being discarded. Previously the refusal was delivered to a listener that `connect()` removes after registration, so pipelined work — notably the session-directory barrier behind workflow route updates — waited out its five-second timer and surfaced `List sessions timeout` or a generic disconnect. Reasons such as `Pending-stage route is not authorized` now reach callers as non-recoverable errors, and the `disconnected` event carries the same cause. Pre-registration rejection, transport-disconnect classification, and explicit shutdown are unchanged.

## [0.9.19-alpha.4] - 2026-09-10

### Fixed

- Route lazy initialization, event-relay, and rejected-candidate cleanup diagnostics through the owning interactive session's notifications, including during shutdown, instead of leaking console output and stacks. Retryable initialization uses warning color; non-interactive console diagnostics (including RPC), original failures, acknowledgements, and retry behavior are preserved even when an error cannot be rendered.
- `send` and `ask` to a working subagent or live workflow stage are delivered as a priority interrupt: the recipient's active model call or cancellable tool is cancelled immediately and the message is processed in the same task instead of waiting for the next natural turn or being refused as busy. Completed side effects are not undone or replayed. Arrival order holds across persistence retries for both receiver kinds; duplicate suppression, exact reply correlation, terminal-child and closed-stage rejection, unrelated headless protection, and group restrictions are unchanged.
- A cancelled turn that produced no reply no longer consumes the pending ask's reply context, so replies to consecutive asks stay correlated with the right sender and message.

## [0.9.19-alpha.3] - 2026-09-09

### Fixed

- Session listings display host-provided live/terminal reply capability separately from idle activity. Closed workflow generations publish `closed` with post-mortem-only or unavailable reply routing rather than remaining misleadingly idle; group isolation and ask rejection rules are unchanged.
- Canonical workflow-path asks correlate replies from connected retained stages even after their active roster rows disappear. Closed stages without post-mortem routing reject asks with lifecycle guidance rather than attempting a model turn.

## [0.9.19-alpha.2] - 2026-09-08

### Breaking Changes

- Removed the model-facing `retryToken` parameter and result field. Callers must stop carrying tokens between calls; Intercom now owns bounded reconnect retries. Each new call remains a distinct operation, including identical messages.

### Fixed

- Reject asks to terminal noninteractive subagent children with an explicit error instead of waiting on retained idle registrations. Termination also settles exact pending asks, including socket-write races; live interactive idle asks, workflow post-mortem conversations, and send delivery remain unchanged.
- Excluded internal workflow route-owner/control connections, model-less `ctx.ui` prompts, and `ctx.tool` nodes from recipient discovery. Broker checks refuse known non-agent targets before delivery or queueing, including retained completed prompts. Genuine agents busy in tools or awaiting human input remain eligible, and connected aliases survive pending-capability changes and completion without same-name controls changing agent ambiguity diagnostics.
- Reject malformed session/roster recipient purposes while preserving omitted-purpose legacy agents. Workflow roster updates now wait for broker processing before reporting completion, preventing stale discovery across connections ([#2895](https://github.com/bastani-inc/atomic/pull/2895)).
- `send`, `ask`, and `reply` now retry recoverable disconnects inside one tool invocation, preserving delivery identity and reply correlation for up to three retries. Cancellation stops retries, unresolved outcomes warn against automatic resending, and client retry state is released on exit. Broker deduplication and durable acceptance safeguards remain unchanged.
- Busy non-interactive recipients now return correlated delivery errors instead of a stale "still working" auto-reply. Unclaimed refusals bypass the parent's idle queue as timestamped delivery feedback without starting another turn; waiting asks retain exact error correlation.
- Owner-bound subagent task completion now participates in same-child message ordering, preserving unrelated queued messages and retrying failed delivery without repeating task execution.
- Parallel child-to-parent requests now use correlated replies instead of terminal fresh-child handoffs, preserving accepted empty parent questions, omitted decision notes, and ordered attachments. Sends and progress updates remain nonblocking; single-child claimed handoffs are unchanged.

## [0.9.18] - 2026-09-05

Cumulative release of the `0.9.18-alpha.3` through `0.9.18-alpha.7` prereleases. Per-change details remain in the unchanged prerelease sections below.

### Breaking Changes

- Workflow-stage targets require root-anchored `workflow:<rootRunId>/<segment>[/<segment>...]` paths. Legacy `<runId>:<stageKey>` targets fail with a migration hint.

### Added

- Added literal, run-ID, and glob stage-path routing, sticky delivery to future matches, and `workflow:<rootRunId>/**` broadcasts to live and future descendants until root termination.
- `intercom list` shows persisted possible future targets and queued counts. Valid unknown paths queue with `notInKnownSet` warnings and produce terminal undeliverable notices only if never delivered. Tool guidance, skills, and docs teach path discovery and live-only asks.

### Fixed

- Fixed invocation control across isolated workflow subgroups, pending-stage roster discovery and delivery, correlated live replies, registration-based authorization, and sibling/cross-run isolation. Queued sends render as successful, not failed ([#2784](https://github.com/bastani-inc/atomic/issues/2784)).
- Background reconnects retry with bounded backoff after releasing ownership, restore stage visibility/routing, and close failed accepted connections instead of accumulating stale registrations. Host sessions retain their startup home group across joins and reconnects, preserving multi-workflow control without granting workers cross-invocation authority.
- Recoverable disconnects during lazy initialization, stage warm-up, advisory subagent authorization, or event relays no longer produce misleading stage/UI failures. Registered transport resets enter typed recovery; unrelated protocol, auth, configuration, and terminal errors remain actionable.
- Stage warm-up owns bounded retries. Exhaustion settles queued delivery with a stage-scoped terminal failure instead of hanging or printing into the host transcript. No model retry/fallback is spent, queued messages remain available, late drains are safe, and stages without queued messages still start.
- Brokers retire ended sockets before routing more traffic. Delivery waits for socket-write acknowledgement, so failed writes cannot claim success, open reply authority, poison retry identity, or inflate sticky-broadcast receipts.
- Recoverable disconnects on send/ask/reply return opaque `retryToken` values for explicit exact-operation retries. Tokenless identical calls remain distinct. Tokens allow three claimed attempts within the original 11-minute deadline, retain identity after inconclusive nondelivery, preserve implicit reply correlation, and reject invalid or mismatched claims before side effects. Capacity is reserved before new operations begin.
- Retry signatures survive reconnects while preserving caller-visible target and argument distinctions. Local subagent result relays reserve deduplication identity before delivery and fail closed on conflicts, capacity, and uncertain acceptance.
- Broker acceptance records use keyed SHA-256 HMACs rather than plaintext signatures, keeping message and attachment text out of SQLite/WAL/SHM. POSIX directories/files use owner-only modes; key/database mismatch and corruption fail closed. The 12-minute durability and 10,000-record/64 MiB limits remain enforced.
- Closed stages suppress late messages from their own cancelled subagents without dropping other stages' traffic; already-submitted sends preserve receipts and retry identities ([#2840](https://github.com/bastani-inc/atomic/issues/2840)).

## [0.9.18-alpha.7] - 2026-09-05

### Fixed

- Host sessions that join multiple workflow groups retain workflow broadcast and pending-stage routing after reconnecting. Registration now preserves the startup home group instead of treating the most recently joined group as the session's origin; workflow workers still cannot gain another invocation's control authority through joins or reconnects.

## [0.9.18-alpha.6] - 2026-09-04

### Breaking Changes

- Workflow-stage targets now accept only root-anchored `workflow:<rootRunId>/<segment>[/<segment>...]` paths. The legacy `<runId>:<stageKey>` form is refused with a canonical-path migration hint.

### Added

- Workflow-stage routing now supports literal, run-id, and glob path segments, sticky delivery to every future match, and `workflow:<rootRunId>/**` broadcast to live and future descendants until root termination.
- `intercom list` now surfaces persisted possible future literals, patterns, and child paths with queued counts. Valid targets outside the known set queue with a `notInKnownSet` warning and produce a terminal undeliverable notification only when never delivered.

### Changed

- Intercom tool guidance, the bundled skill, and workflow-stage discovery documentation now teach canonical path targets, globs, sticky broadcasts, speculative acceptance, terminal settlement, and live-only asks.

### Fixed

- A recoverable broker disconnect no longer surfaces as a workflow-stage failure. Most visibly, a subagent launch no longer aborts with `Client disconnected` as its entire result: the supervisor-authorization request is advisory, so a transient disconnect now lets the launch proceed with supervisor metadata omitted, exactly as a runtime with no provider already did. Eager stage warm-up during `session_start` no longer reports the disconnect through the host extension-error channel, and the background event relays no longer log `Intercom event relay failed …` into the stage output.
- A workflow-stage warm-up that loses the broker now has a retry owner. Previously nothing rescheduled it, so a stage holding queued pending messages could wait indefinitely for a delivery that never came. The wrapper now retries the warm-up on the same bounded reconnect backoff, and the next entry covers what happens when those attempts run out.
- An exhausted workflow-stage warm-up retry no longer writes `Intercom could not reconnect for workflow stage "…" after 5 attempts` into the host session's transcript, and no longer leaves that stage waiting forever. The bounded retry previously ended with a raw `console.error`, which the root session paints into the main chat area, and nothing settled the stage's pending delivery — so the stage stayed running on an untimed `pendingStageDelivery.ready()` with no owner and no signal. The wrapper now hands the delivery a typed `IntercomWarmUpExhaustedError` through the `fail(reason)` member of the `WorkflowPendingStageDelivery` contract, and the workflow side settles `ready()` exactly once with a stage-scoped `WorkflowPendingStageDeliveryFailedError` naming the run, stage id, and stage name, so the stage ends `failed` at its own lifecycle boundary and spends no model retry or fallback candidate on a delivery no candidate could have received. Transient reconnects stay silent and keep retrying, a late success still delivers queued messages in admission order before stage work, and shutdown still cancels the retry silently. Nothing is dropped: after the terminal signal the queue is left untouched rather than marked delivered to a stage that will not read it, a stage with nothing queued still starts normally, and a duplicate `fail()`, a `fail()` before the first `ready()`, and a late drain are all safe. A host whose `fail` implementation throws cannot turn its own contract violation into an uncaught exception or an unhandled rejection in the session, and still gets no transcript output.
- Recoverable-disconnect classification requires the typed error raised inside the broker client rather than message text or a copyable marker property, so protocol, authentication, configuration, non-recoverable initialization, terminal relay, exhausted-retry, user-initiated, and identically worded unrelated failures all stay visible and actionable.
- The broker no longer writes to a departing peer's ended socket. A session was retired only when its connection finally closed, so a peer that half-closed — or one the broker itself ended after refusing a registration — stayed in the routing table and every later broadcast wrote into a socket whose writable side was gone. Node destroys the socket synchronously for such a write, so one departure cascaded into further disconnects and filled the 8 KiB `broker.log` with `ERR_STREAM_WRITE_AFTER_END` traces, leaving no room for any other diagnostic. Sessions are now retired as soon as their socket stops accepting frames, and every broker write checks writability as part of the write itself.
- A session the broker ended is no longer advertised by `intercom list` and no longer acked as `delivered`. Previously a `send` to such a session was answered `delivered` while the peer received nothing, and the fabricated delivery record then refused the honest retry with `message_id_conflict`, leaving the message permanently undeliverable under its stable id. Delivery-producing sends now wait for the socket write callback, so an immediate asynchronous reset cannot be acknowledged before its failure arrives. A send that cannot be handed to its target fails with `Session not found`, keeps the message id retryable, and opens no reply authorization for a message that was never sent. Pending-stage routing and notifications fail the same way instead of stalling for their full acknowledgement timeout, and a sticky broadcast reports only the stages it actually reached.
- A transport reset on an already-registered broker connection now enters the bounded reconnect path instead of failing the caller. `ECONNRESET`, `EPIPE`, and their relatives were stored raw and rejected pending work with the raw error, which the recoverable-disconnect classifier does not recognize, so an ordinary broker restart bypassed recovery. Such a reset is now the typed recoverable disconnect with the original transport error preserved as `cause`; the raw error still reaches `error` listeners, a protocol error that is followed by a socket error keeps its own diagnosis, and pre-registration failures are unchanged.
- A recoverable `Client disconnected` result and both model-visible Intercom tool registrations now return/describe an opaque `retryToken` for the exact failed `send`, `ask`, or `reply`. Only an explicit matching claim reuses identity; a tokenless byte-identical call is always a distinct intentional operation. Concurrent failures receive separate process-local tokens, and invalid, expired, foreign-session, mismatched, concurrent, exhausted, or settled claims fail before sending. Omitted attachments and an explicit empty list remain distinct caller arguments, while attachment object member order is canonical. Each token allows at most three claimed attempts without extending the original 11-minute deadline.
- A claimed retry no longer releases its accepted identity on an intermediate resolved nondelivery. `delivered: false`, `Session not found`, durable-authority uncertainty/capacity refusal, and another typed disconnect preserve and visibly return the same token/ID for the remaining bounded attempts; delivered or queued success settles it. This prevents an accepted operation with a lost acknowledgement from minting a second ID after an inconclusive retry.
- Stable-message retries remain reconnect-safe: retry signatures use reconnect-stable sender/recipient authority and preserve the model-issued target verbatim while transport resolution changes independently. Canonical attachment object member order is ignored, while attachment omission, array order/duplicates, raw target aliases, whitespace, and reply fields remain significant.
- A retry token for an implicit `reply` now retains the originally resolved sender and question route. An exact retry validates its caller-visible arguments before consulting mutable reply state, so a later inbound ask cannot make it ambiguous or steal its correlation. Public implicit `reply` still prefers the recorded exact sender ID while it is live; only a departed ID uses the authorized name fallback, ambiguity fails closed with the still-valid token, and explicit `to`/`replyTo` stay verbatim.
- Retry-token capacity is now reserved before a fresh operation can consume an ID, open a confirmation prompt, resolve a target/reply route, or send. Live token claims still work at full capacity, settled tombstones are discarded, and releasing or expiring an in-flight/retained identity reopens capacity without evicting live authority.
- Local subagent result relay delivery now reserves its process-local deduplication identity before the chat side effect and accepts it before positive acknowledgement. The 10,001st live ID, conflicts, invalid state, and uncertain in-flight replays fail closed without delivery or success acknowledgement; a proven side-effect failure forgets only its exact reservation, while an acceptance failure remains uncertain so replay cannot duplicate it.
- Broker acceptance records now persist as fixed keyed SHA-256 HMAC authority rather than canonical plaintext signatures, so SQLite/WAL/SHM never contain message or attachment text and low-entropy payloads cannot be tested without the paired random key. The configurable Intercom directory and database/key artifacts are corrected to owner-only POSIX modes (`0700`/`0600`), while Windows permission semantics remain unchanged. Missing/malformed key-database pairs, corrupt records, capacity, and uncertain reservations fail closed; digest-based byte accounting, 12-minute restart durability, and 10,000-record/64 MiB bounds remain enforced.
- Closed workflow stages suppress late messages from the subagent runs they own, without dropping messages from other stages' children. Cancelled sends stop before transport when possible; already-submitted sends preserve their delivery receipts and disconnect retry identities ([#2840](https://github.com/bastani-inc/atomic/issues/2840)).

## [0.9.18-alpha.5] - 2026-09-01

### Fixed

- A failed background reconnect no longer strands a live Intercom session. The next attempt is now scheduled after reconnect ownership is released, so a session whose broker restarts recovers on its own with bounded backoff instead of staying invisible until the next explicit Intercom call. A failing explicit `intercom` or overlay connection now leaves the same background retry behind rather than cancelling the one already scheduled, and a connection attempt that fails before it suspends can no longer park a settled promise in the reconnect slot and block every later attempt.
- Running workflow stages regain `intercom list` visibility and live routing on both their `<runId>:<stageName>` and `<runId>:<stageId>` targets after broker churn, instead of returning `Session not found` until something forced the stage session to reconnect.
- A reconnect that fails *after* the broker accepted the connection now closes that connection before the next attempt is scheduled. Previously the failed client stayed registered, so each retry added another entry for the same session: `intercom list` showed duplicates, and a send addressed to one of the stale entries was reported as delivered while the session never received it.

## [0.9.18-alpha.3] - 2026-09-01

### Fixed

- Recoverable Intercom disconnects during lazy initialization no longer print a misleading error and stack trace in the interactive UI; later calls still retry initialization.
- Fixed workflow invocation control across isolated workflow-owned subgroups: canonical pending/running roster discovery, queued pending sends, immediate live send/ask with correlated replies, immutable registration-based directory authorization after mutable joins, directional sibling and cross-run isolation, and invocation-unique group names ([#2784](https://github.com/bastani-inc/atomic/issues/2784)).
- Durably queued pending-stage sends are now rendered as successful sends instead of failed sends ([#2784](https://github.com/bastani-inc/atomic/issues/2784)).

## [0.9.17] - 2026-08-29

Cumulative release of the `0.9.17-alpha.1` prerelease. The summary below covers the user-visible outcome of that work; the per-change detail remains in the prerelease section below.

### Fixed

- Idle brokers now exit after the 5-second shutdown window even when no session ever registered, including sockets that close before `register`. An evicted incumbent does not delete a successor's socket or pid file ([#2765](https://github.com/bastani-inc/atomic/issues/2765)).

## [0.9.17-alpha.1] - 2026-08-29

### Fixed

- Idle brokers now exit after the 5-second shutdown window even when no session ever registered, including sockets that close before `register`. An evicted incumbent does not delete a successor's socket or pid file ([#2765](https://github.com/bastani-inc/atomic/issues/2765)).

## [0.9.16] - 2026-08-29

Cumulative release of the `0.9.16-alpha.1` – `0.9.16-alpha.11` prereleases. The summary below covers the user-visible outcome of that work; the per-change detail remains in the prerelease sections below.

### Breaking Changes

- Parent-targeted blocking asks no longer pause a child for `subagent` resume. They end the child and return a fresh-subagent `[TASK_CONTEXT]` handoff; migrate supervisors to launch a new child with the answer ([#2604](https://github.com/bastani-inc/atomic/issues/2604)).

### Added

- Intercom sessions can now hold multiple group memberships. Runtime `join` is additive, targeted `leave` removes one membership, bare `leave` resets to the startup home group, and the new `groups` action discovers every available group with session counts and membership markers. `list` remains session discovery, `status` reports the complete membership set, legacy single-group clients retain their existing behavior, and `contact_supervisor` keeps its capability-based cross-group route.
- Extended ordinary `send` delivery to known workflow stages whose sessions have not initialized, with durable FIFO queueing, a distinct `queued` acknowledgment, same-group enforcement, bounded per-stage capacity, structured pre-start `ask` refusal, and delivery through the existing Intercom path before the stage's first model turn. ([#2717](https://github.com/bastani-inc/atomic/issues/2717))
- Concurrent blocking asks now use a correlation-keyed waiter registry, with configurable `maxPendingAsks` capacity, exact out-of-order reply and selective-disconnect settlement, and a structured refusal when full. Blocking supervisor decisions remain exclusive per child while coexisting with ordinary peer asks ([#2628](https://github.com/bastani-inc/atomic/issues/2628)).

### Changed

- Intercom can no longer be disabled with `enabled: false`; Atomic always loads and registers the lightweight ordinary `intercom` tool while keeping broker connection and heavy initialization lazy. `contact_supervisor` remains subagent-only.
- `contact_supervisor` decisions/interviews and child-to-parent `intercom.ask` now preserve the original question, ordered duplicate attachments, and agent identity in the fresh-start handoff before broker send or reply-waiter admission ([#2604](https://github.com/bastani-inc/atomic/issues/2604)).
- Session teardown rejects every pending reply waiter while preserving per-waiter reply, timeout, abort, cancel, and peer-disconnect settlement.

### Fixed

- Intercom skill and user docs now tell agents to discover a workflow stage's `workflow:<rootRunId>` invocation group with `groups` and join it before steering the stage.
- Blocking `ask` and `contact_supervisor` waits now fail promptly with the departed session's name when their target disconnects after delivery, instead of hanging until the 10-minute timeout ([#2627](https://github.com/bastani-inc/atomic/issues/2627)).
- Replying to an exact pending ask now removes its queued turn context, preventing the same ask from resurfacing and being answered twice ([#2628](https://github.com/bastani-inc/atomic/issues/2628)).

## [0.9.16-alpha.11] - 2026-08-28

### Changed

- Intercom can no longer be disabled with `enabled: false`; Atomic always loads and registers the lightweight ordinary `intercom` tool while keeping broker connection and heavy initialization lazy. `contact_supervisor` remains subagent-only.

## [0.9.16-alpha.10] - 2026-08-28

### Added

- Intercom sessions can now hold multiple group memberships. Runtime `join` is additive, targeted `leave` removes one membership, bare `leave` resets to the startup home group, and the new `groups` action discovers every available group with session counts and membership markers. `list` remains session discovery, `status` reports the complete membership set, legacy single-group clients retain their existing behavior, and `contact_supervisor` keeps its capability-based cross-group route.

### Fixed

- Intercom skill and user docs now tell agents to discover a workflow stage's `workflow:<rootRunId>` invocation group with `groups` and join it before steering the stage.

## [0.9.16-alpha.8] - 2026-08-27

### Added

- Extended ordinary `send` delivery to known workflow stages whose sessions have not initialized, with durable FIFO queueing, a distinct `queued` acknowledgment, same-group enforcement, bounded per-stage capacity, structured pre-start `ask` refusal, and delivery through the existing Intercom path before the stage's first model turn. ([#2717](https://github.com/bastani-inc/atomic/issues/2717))

## [0.9.16-alpha.5] - 2026-08-26

### Added

- Concurrent blocking asks now use a correlation-keyed waiter registry, with configurable `maxPendingAsks` capacity, exact out-of-order reply and selective-disconnect settlement, and a structured refusal when full. Blocking supervisor decisions remain exclusive per child while coexisting with ordinary peer asks ([#2628](https://github.com/bastani-inc/atomic/issues/2628)).

### Changed

- Session teardown rejects every pending reply waiter while preserving per-waiter reply, timeout, abort, cancel, and peer-disconnect settlement.

### Fixed

- Blocking `ask` and `contact_supervisor` waits now fail promptly with the departed session's name when their target disconnects after delivery, instead of hanging until the 10-minute timeout ([#2627](https://github.com/bastani-inc/atomic/issues/2627)).
- Replying to an exact pending ask now removes its queued turn context, preventing the same ask from resurfacing and being answered twice ([#2628](https://github.com/bastani-inc/atomic/issues/2628)).

## [0.9.16-alpha.1] - 2026-08-23

### Breaking Changes

- Parent-targeted blocking asks no longer pause a child for `subagent` resume. They end the child and return a fresh-subagent `[TASK_CONTEXT]` handoff; migrate supervisors to launch a new child with the answer ([#2604](https://github.com/bastani-inc/atomic/issues/2604)).

### Changed

- `contact_supervisor` decisions/interviews and child-to-parent `intercom.ask` now preserve the original question, ordered duplicate attachments, and agent identity in the fresh-start handoff before broker send or reply-waiter admission ([#2604](https://github.com/bastani-inc/atomic/issues/2604)).

## [0.9.13] - 2026-08-13

Cumulative release of the `0.9.13-alpha.1` – `0.9.13-alpha.3` prereleases. The summary below covers the user-visible outcome of that work; the per-change detail remains in the prerelease sections below.

### Breaking Changes

- Removed unique-ID-prefix targeting. `send`, `ask`, and `reply` now accept only an exact full session ID or an exact case-insensitive session name.

### Added

- Added the runtime `join` and `leave` actions for named group membership. Joining updates broker presence without changing the session ID, keeps `send`/`ask` group-isolated, lets later subagents inherit the joined group, and reports success only after broker acknowledgement. `default` remains explicit, while `true` and `auto` stay reserved for generated subagent groups ([#2334](https://github.com/bastani-inc/atomic/issues/2334)).

### Changed

- Intercom displays full session and message IDs everywhere: list rows, the session-list overlay, inbound message headers, reply-to lines, message-id result badges, and unnamed-session `subagent-chat-<id>` aliases.
- In-process child identities and supervisor capabilities arrive through typed admission policy and are captured on each `IntercomClient` at connect time instead of being read from environment for every message. A descendant cannot inherit a parent's supervisor grant through process environment; legacy Atomic/Pi bridge metadata remains available for older hosts ([#2188](https://github.com/bastani-inc/atomic/issues/2188)).
- Detached broker processes now receive `AI_AGENT=atomic` for generic child-process attribution.

### Fixed

- Fixed the broker failing to start on standalone-binary installs, where every `intercom` call and every `subagent` delegation failed with `Intercom not connected: Intercom broker exited before startup with code 1`. The detached broker never inherits the host extension loader's `@bastani/atomic` alias and release archives ship no physical copy of that optional peer, so group resolution now reads `ATOMIC_INTERCOM_GROUP` (and the legacy `PI_INTERCOM_GROUP`) locally instead of importing the host package ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- Broker startup is far faster on every platform, because dropping that import keeps the whole coding-agent module graph out of it: measured spawn-to-socket-connectable startup went from 1104 ms minimum / 1318 ms average to 85 ms / 96 ms on Node with tsx, and from 252 ms / 260 ms to 17 ms / 18 ms on Bun. Readiness now polls at 10 ms with bounded backoff up to the previous 100 ms interval, and the overall startup timeout is unchanged ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- Broker stderr is no longer discarded. It is captured to `broker.log` in the agent's intercom directory, and both the "exited before startup" error and the readiness-timeout error quote the log path and a bounded tail of that output. The log is capped at 8 KiB by the broker itself, installed by the entrypoint's first import so a dependency cannot write ahead of the cap, and the cap covers `process.stderr.write`, `console.error`/`console.warn`, and default fatal printing for uncaught exceptions and unhandled rejections ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- Fixed the session-list overlay clipping full session IDs at narrow terminal widths by wrapping IDs onto dim rows and marking unavoidable truncation with a visible ellipsis; inline sender and reply-to IDs now also signal overflow.
- Fixed relay and detach-handshake callbacks that finish after an extension reload turning a late delivery into an unhandled rejection. Stale event-bus emissions and subscription cleanup are best-effort, and stale-context detection uses the host's exported predicate instead of a duplicated error-message marker.

## [0.9.13-alpha.3] - 2026-08-13

### Breaking Changes

- Removed unique-ID-prefix targeting. `send`, `ask`, and `reply` now accept only an exact full session ID or an exact case-insensitive session name.

### Changed

- Intercom now displays full session and message IDs everywhere: list rows, the session-list overlay, inbound message headers, reply-to lines, message-id result badges, and unnamed-session `subagent-chat-<id>` aliases.

### Fixed

- Fixed the session-list overlay clipping full session IDs at narrow terminal widths by wrapping IDs onto dim rows and marking unavoidable truncation with a visible ellipsis; inline sender and reply-to IDs now also signal overflow.

## [0.9.13-alpha.2] - 2026-08-12

### Changed

- Detached intercom broker processes now receive `AI_AGENT=atomic` for generic child-process attribution.
- Added runtime `intercom` `join` and `leave` actions for named group membership. Joining updates broker presence without changing the session ID, keeps `send`/`ask` group-isolated, lets later subagents inherit the joined group, and reports success only after broker acknowledgement; `default` remains explicit while `true` and `auto` stay reserved for generated subagent groups ([#2334](https://github.com/bastani-inc/atomic/issues/2334)).

### Fixed
- Fixed Intercom relay and detach-handshake callbacks that finish after an extension reload. Stale event-bus emissions and subscription cleanup are now best-effort, so runtime replacement does not turn a late delivery into an unhandled rejection.
- Fixed late Intercom callbacks using a stale extension runtime by using the host's exported stale-context predicate instead of a duplicated error-message marker.

- Fixed the intercom broker failing to start on standalone-binary installs, where every `intercom` call and every `subagent` delegation failed with `Intercom not connected: Intercom broker exited before startup with code 1`. The broker is a detached subprocess, so it never inherits the host extension loader's `@bastani/atomic` alias, and release archives ship no physical copy of that optional peer; `group.ts` now reads `ATOMIC_INTERCOM_GROUP` (and the legacy `PI_INTERCOM_GROUP`) locally instead of importing the host package. A defined-but-empty `ATOMIC_INTERCOM_GROUP` still shadows the legacy name, exactly as before ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- Removing that import also keeps the entire coding-agent module graph out of broker startup on every platform, not only standalone installs: measured spawn-to-socket-connectable startup went from 1104 ms minimum / 1318 ms average to 85 ms / 96 ms on Node with tsx, and from 252 ms / 260 ms to 17 ms / 18 ms on Bun ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- Broker stderr is no longer discarded. It is captured to `broker.log` in the agent's intercom directory through an already-open file descriptor (not a pipe, which cannot outlive the parent that spawned the detached broker), and both the "exited before startup" error and the readiness-timeout error now quote the log path and a bounded tail of that output. The Windows hidden launcher appends the broker's own stderr to the same file ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- The startup log is capped at 8 KiB rather than growing without limit. The parent truncates it on every spawn, but the parent exits while the detached broker keeps running, so the broker applies the cap itself. External truncation would not work — a POSIX append descriptor writes at the new end of file, and the inherited Windows append handle has no truncate right ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- The cap is installed by the broker entrypoint's first import, before any other module of the broker evaluates. ESM runs a module's static dependencies ahead of the importer's own body, so installing from the entrypoint body left every dependency free to write first: an oversized write while a dependency initialized produced a 32,768-byte log, and a throw during initialization produced 34,372 bytes ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- The cap covers all three routes that reach the log, not only the stream: `process.stderr.write`, `console.error` / `console.warn`, and the default fatal printing for an uncaught exception or an unhandled rejection. Measured against an 8 KiB cap with only the stream patched, a Bun `console.error` left 32,769 bytes, a Bun uncaught error 33,228 bytes, a Bun unhandled rejection 33,326 bytes, and a Node unhandled rejection 33,620 bytes; all four now stay at or below the cap ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).
- Broker readiness now polls at 10 ms with bounded backoff up to the previous 100 ms interval instead of sleeping a flat 100 ms after every attempt, which had become the dominant cost of a startup that finishes in tens of milliseconds. The overall startup timeout is unchanged ([#2208](https://github.com/bastani-inc/atomic/issues/2208)).

## [0.9.13-alpha.1] - 2026-08-05

### Changed

- In-process child identities and supervisor capabilities now arrive through typed admission policy and are captured on each `IntercomClient` at connect time instead of being read from environment for every message. Descendants cannot inherit a parent's supervisor grant through process environment; legacy Atomic/Pi bridge metadata remains available for older hosts ([#2188](https://github.com/bastani-inc/atomic/issues/2188)).

## [0.9.12] - 2026-08-04

### Fixed

- Fixed bundled Intercom resources failing to load on Windows when shared modules used mixed `.ts` and `.js` import spellings.

## [0.9.12-alpha.1] - 2026-08-04

### Fixed

- Fixed bundled Intercom resources failing to load on Windows when shared modules used mixed `.ts` and `.js` import spellings.

## [0.9.11] - 2026-08-03

### Changed

- Released with Atomic 0.9.11. No functional intercom changes since 0.9.10; the extension now runs under the reworked isolated-engine and workflow-group behaviour shipped by the host.

## [0.9.11-alpha.1] - 2026-07-20

### Changed

- Published a synchronized Atomic 0.9.11-alpha.1 prerelease for the intercom extension; no functional intercom changes were made after 0.9.10.

## [0.9.10] - 2026-07-20

### Added

- Added intercom **groups** for broker-enforced session isolation. Every session belongs to exactly one group (implicitly `"default"` when unset), resolved with precedence `orchestrationContext.intercomGroup` (per-session workflow-stage injection) > env `ATOMIC_INTERCOM_GROUP` (legacy `PI_INTERCOM_GROUP`) > intercom `config.json` `"group"` > `"default"`. A session in group G can only message peers in G: cross-group sends are rejected at the broker (unresolvable by name via group-scoped candidate resolution, and rejected by an exact-id defense-in-depth check with reason "Target session is in a different intercom group"), not merely hidden from discovery. `session_joined`/`session_left`/`presence_update` broadcasts and `intercom list` are group-scoped, so a session never sees peers outside its group. The `intercom` tool gains an optional `group` parameter: read-only for `list`/`status` (peek who is in a named group and see your own group), while `send`/`ask` stay locked to your own group and error clearly on a differing group. The subagent-only `contact_supervisor` path uses a dedicated broker protocol plus a supervisor-issued child capability, and only an exact broker-recorded reverse reply may cross back, so isolated children retain their supervisor link without granting peer traffic a general bypass.

### Fixed

- Fixed busy workflow-stage messages being retained solely in Intercom's private wait-until-idle queue. Stage-targeted traffic is now admitted synchronously through the AgentSession generation boundary with stable message IDs, preserving native follow-up ordering and exactly-once delivery; close-winning late traffic is surfaced through the parent/main chat without mutating the terminal stage. Existing non-stage idle batching, terminal barriers, reply correlation, and shutdown generation cleanup are unchanged.
- Fixed closed workflow-stage Intercom routing to avoid source-side pre-admission, reserve destination dedupe entries until main-chat delivery succeeds, roll back reply context on failure, propagate asynchronous route rejection, and permit a failed stable-key delivery to retry without duplicate parent-chat messages. A final retry survives source-stage retirement, and hosts without batch admission now commit successful fallback members individually so a partial failure retries only the undelivered suffix.
- Fixed a cross-group isolation bypass where any registered raw client could forge `channel: "supervisor"` on an ordinary `send` frame. Ordinary sends now reject client-authored channel markers; the broker issues child-scoped supervisor capabilities, binds validated registrations to the issuing supervisor, derives the only authorized cross-group destination, and adds the trusted relay marker itself. Wrong targets/tokens, fabricated `replyTo` values, and ordinary peer sends remain isolated, while legitimate child requests and exact supervisor replies continue to cross groups. Parent-held capability state is restored after broker reconnects, the child uses the broker-confirmed current supervisor ID, and the lightweight wrapper lazy-loads the authorization provider before spawn. Claimed provider failures propagate; hosts without a provider omit supervisor metadata rather than launching a silently broken `contact_supervisor` channel.
- Fixed workflow stages freezing when their active foreground subagent sent Intercom traffic or blocking `contact_supervisor`. Busy open stages give the exact foreground owner probe/commit detach handshake first refusal before model-visible queue insertion; unclaimed traffic and owner loss between probe/commit fall back to normal insertion instead of dropping a broker-delivered message. A commit from one parallel child releases aggregate foreground supervision for all active siblings while their processes and eventual results remain owned.
- Fixed `intercom.ask` hanging when one workflow stage targeted a sibling stage that had already completed. Blocking late asks now retain their exact sender/thread correlation while the workflow runtime schedules the target's retained conversation for a post-mortem turn; only that target's correlated `intercom.reply` resolves the caller. The production workflow and Intercom listeners now preserve the first owner's completion promise regardless of registration order, preventing the lightweight Intercom relay or duplicate listeners from replacing or double-delivering a claimed revival. Missing, deleted, non-resumable, or failed-to-reopen targets return a bounded actionable tool error instead of waiting for the normal ask timeout, while ordinary late notifications retain their existing parent-chat route ([#1854](https://github.com/bastani-inc/atomic/issues/1854)).
- Fixed blocking `intercom.ask` delivery to a sibling workflow stage that is mid-turn. Busy targets now reserve the message synchronously in the open AgentSession generation before awaiting foreground-owner detach, then drain the eventual native queue insertion before terminal snapshot publication. Destination-side admission failures return an exact-thread actionable tool error instead of leaving the asker blocked for the 10-minute reply timeout.

## [0.9.10-alpha.1] - 2026-07-19

### Added

- Added intercom **groups** for broker-enforced session isolation. Every session belongs to exactly one group (implicitly `"default"` when unset), resolved with precedence `orchestrationContext.intercomGroup` (per-session workflow-stage injection) > env `ATOMIC_INTERCOM_GROUP` (legacy `PI_INTERCOM_GROUP`) > intercom `config.json` `"group"` > `"default"`. A session in group G can only message peers in G: cross-group sends are rejected at the broker (unresolvable by name via group-scoped candidate resolution, and rejected by an exact-id defense-in-depth check with reason "Target session is in a different intercom group"), not merely hidden from discovery. `session_joined`/`session_left`/`presence_update` broadcasts and `intercom list` are group-scoped, so a session never sees peers outside its group. The `intercom` tool gains an optional `group` parameter: read-only for `list`/`status` (peek who is in a named group and see your own group), while `send`/`ask` stay locked to your own group and error clearly on a differing group. The subagent-only `contact_supervisor` path uses a dedicated broker protocol plus a supervisor-issued child capability, and only an exact broker-recorded reverse reply may cross back, so isolated children retain their supervisor link without granting peer traffic a general bypass.

### Fixed

- Fixed busy workflow-stage messages being retained solely in Intercom's private wait-until-idle queue. Stage-targeted traffic is now admitted synchronously through the AgentSession generation boundary with stable message IDs, preserving native follow-up ordering and exactly-once delivery; close-winning late traffic is surfaced through the parent/main chat without mutating the terminal stage. Existing non-stage idle batching, terminal barriers, reply correlation, and shutdown generation cleanup are unchanged.
- Fixed closed workflow-stage Intercom routing to avoid source-side pre-admission, reserve destination dedupe entries until main-chat delivery succeeds, roll back reply context on failure, propagate asynchronous route rejection, and permit a failed stable-key delivery to retry without duplicate parent-chat messages. A final retry survives source-stage retirement, and hosts without batch admission now commit successful fallback members individually so a partial failure retries only the undelivered suffix.
- Fixed a cross-group isolation bypass where any registered raw client could forge `channel: "supervisor"` on an ordinary `send` frame. Ordinary sends now reject client-authored channel markers; the broker issues child-scoped supervisor capabilities, binds validated registrations to the issuing supervisor, derives the only authorized cross-group destination, and adds the trusted relay marker itself. Wrong targets/tokens, fabricated `replyTo` values, and ordinary peer sends remain isolated, while legitimate child requests and exact supervisor replies continue to cross groups. Parent-held capability state is restored after broker reconnects, the child uses the broker-confirmed current supervisor ID, and the lightweight wrapper lazy-loads the authorization provider before spawn. Claimed provider failures propagate; hosts without a provider omit supervisor metadata rather than launching a silently broken `contact_supervisor` channel.
- Fixed workflow stages freezing when their active foreground subagent sent Intercom traffic or blocking `contact_supervisor`. Busy open stages give the exact foreground owner probe/commit detach handshake first refusal before model-visible queue insertion; unclaimed traffic and owner loss between probe/commit fall back to normal insertion instead of dropping a broker-delivered message. A commit from one parallel child releases aggregate foreground supervision for all active siblings while their processes and eventual results remain owned.
- Fixed `intercom.ask` hanging when one workflow stage targeted a sibling stage that had already completed. Blocking late asks now retain their exact sender/thread correlation while the workflow runtime schedules the target's retained conversation for a post-mortem turn; only that target's correlated `intercom.reply` resolves the caller. The production workflow and Intercom listeners now preserve the first owner's completion promise regardless of registration order, preventing the lightweight Intercom relay or duplicate listeners from replacing or double-delivering a claimed revival. Missing, deleted, non-resumable, or failed-to-reopen targets return a bounded actionable tool error instead of waiting for the normal ask timeout, while ordinary late notifications retain their existing parent-chat route ([#1854](https://github.com/bastani-inc/atomic/issues/1854)).
- Fixed blocking `intercom.ask` delivery to a sibling workflow stage that is mid-turn. Busy targets now reserve the message synchronously in the open AgentSession generation before awaiting foreground-owner detach, then drain the eventual native queue insertion before terminal snapshot publication. Destination-side admission failures return an exact-thread actionable tool error instead of leaving the asker blocked for the 10-minute reply timeout.

## [0.9.9] - 2026-07-15

### Changed

- Aligned the intercom extension peer dependency with `@earendil-works/pi-tui` `^0.80.7` as part of the consolidated Pi v0.80.7 dependency update; no intercom source changes were needed.
- Updated the runtime `typebox` range to `^1.3.6`.

### Fixed

- Preserved per-child chronology between busy-parent Intercom messages and terminal async subagent notifications: paused, completed, and failed paths now claim pre-terminal ordinary messages from the exact child session/run in FIFO order and atomically admit the prelude plus terminal notice through the custom-message batch API. A process-local bridge complements extension-bus delivery for lazily activated companions; terminal identity deduplicates both paths even when the successful terminal dispatch has an empty prelude, while failed dispatches remain retryable and distinct resumed-run lifecycle terminals remain independent. Idle flushes use the same ordered batch admission, unrelated children remain independent, and ask/reply correlation is unchanged ([#1802](https://github.com/bastani-inc/atomic/issues/1802)).
- Made every short session ID printed by `intercom list` directly actionable in `send`, blocking `ask`, and targeted `reply`. Target resolution now preserves exact full IDs and exact case-insensitive names before accepting unique ID prefixes, reports colliding prefixes with the matching sessions instead of guessing, resolves blocking asks to the full sender ID so threaded replies correlate correctly, and rejects short-form self-targets at both tool and broker routing boundaries.

## [0.9.9-alpha.4] - 2026-07-15

### Changed

- Published a synchronized Atomic 0.9.9-alpha.4 prerelease for the intercom extension; no functional intercom changes were made after 0.9.9-alpha.3.

## [0.9.9-alpha.3] - 2026-07-14

### Fixed

- Preserved per-child chronology between busy-parent Intercom messages and terminal async subagent notifications: paused, completed, and failed paths now claim pre-terminal ordinary messages from the exact child session/run in FIFO order and atomically admit the prelude plus terminal notice through the custom-message batch API. A process-local bridge complements extension-bus delivery for lazily activated companions; terminal identity deduplicates both paths even when the successful terminal dispatch has an empty prelude, while failed dispatches remain retryable and distinct resumed-run lifecycle terminals remain independent. Idle flushes use the same ordered batch admission, unrelated children remain independent, and ask/reply correlation is unchanged ([#1802](https://github.com/bastani-inc/atomic/issues/1802)).
- Made every short session ID printed by `intercom list` directly actionable in `send`, blocking `ask`, and targeted `reply`. Target resolution now preserves exact full IDs and exact case-insensitive names before accepting unique ID prefixes, reports colliding prefixes with the matching sessions instead of guessing, resolves blocking asks to the full sender ID so threaded replies correlate correctly, and rejects short-form self-targets at both tool and broker routing boundaries.

## [0.9.9-alpha.2] - 2026-07-14

### Changed

- Aligned the intercom extension peer dependency with `@earendil-works/pi-tui` `^0.80.7` as part of the consolidated Pi v0.80.7 dependency update; no intercom source changes were needed.
- Updated the runtime `typebox` range to `^1.3.6`.

## [0.9.9-alpha.1] - 2026-07-14

### Changed

- Published a synchronized Atomic 0.9.9-alpha.1 prerelease for the intercom extension; no functional intercom changes were made after 0.9.8.

## [0.9.8] - 2026-07-12

### Changed

- Published the stable Atomic 0.9.8 release for the intercom extension; no functional intercom changes were made after 0.9.7.

## [0.9.8-alpha.1] - 2026-07-12

### Changed

- Published a synchronized Atomic 0.9.8-alpha.1 prerelease for the intercom extension; no functional intercom changes were made after 0.9.7.

## [0.9.7] - 2026-07-12

### Fixed

- Made blocking reply waits race-safe under concurrent tool calls. Waiter admission is now an atomic synchronous check-and-reserve shared by `intercom` `ask` and `contact_supervisor`: when several blocking requests race (parallel tool calls in one turn, same-tool or cross-tool), exactly one wins the reservation and every other call returns a normal structured "Already waiting for a reply" tool error. Previously the loser received an already-rejected promise that could sit unhandled while the winner's question was still being sent, crashing the whole agent process with an unhandled `Error: Already waiting for a reply` rejection.
- Scoped blocking-ask cleanup to the owning call: cancellation, send failures, and delivery errors now settle only that call's own reply waiter instead of rejecting whichever waiter happened to be pending, so a losing or failing concurrent request can no longer tear down another call's in-flight ask. The reply-wait timeout also rejects only its own waiter, threaded replies still resolve the exact winning request, and session shutdown/replacement and broker disconnects continue to reject the currently pending waiter.
- Made the pending reply-wait promise unhandled-rejection-proof: rejections that fire between the owner's awaits (for example a delivery failure racing dispatch) are pre-handled, so blocking coordination can never terminate the process.
- Initialized the lazy Intercom runtime from the most recent turn/tool/model lifecycle context when a subagent result or control relay arrives in a session that never emitted `session_start` to extensions (for example non-interactive in-process child sessions). Such sessions now deliver self-addressed subagent result announcements locally instead of failing every relay.
- Stopped recording misleading `intercom_result_error`/`intercom_control_error` "Intercom shutting down" entries when a relay fires while the runtime is uninitialized and the target is not the local session. The relay now acknowledges the message as undelivered (callers fall back to inline results) without attempting a broker connection that can only fail.

## [0.9.7-alpha.1] - 2026-07-12

### Fixed

- Made blocking reply waits race-safe under concurrent tool calls. Waiter admission is now an atomic synchronous check-and-reserve shared by `intercom` `ask` and `contact_supervisor`: when several blocking requests race (parallel tool calls in one turn, same-tool or cross-tool), exactly one wins the reservation and every other call returns a normal structured "Already waiting for a reply" tool error. Previously the loser received an already-rejected promise that could sit unhandled while the winner's question was still being sent, crashing the whole agent process with an unhandled `Error: Already waiting for a reply` rejection.
- Scoped blocking-ask cleanup to the owning call: cancellation, send failures, and delivery errors now settle only that call's own reply waiter instead of rejecting whichever waiter happened to be pending, so a losing or failing concurrent request can no longer tear down another call's in-flight ask. The reply-wait timeout also rejects only its own waiter, threaded replies still resolve the exact winning request, and session shutdown/replacement and broker disconnects continue to reject the currently pending waiter.
- Made the pending reply-wait promise unhandled-rejection-proof: rejections that fire between the owner's awaits (for example a delivery failure racing dispatch) are pre-handled, so blocking coordination can never terminate the process.
- Initialized the lazy Intercom runtime from the most recent turn/tool/model lifecycle context when a subagent result or control relay arrives in a session that never emitted `session_start` to extensions (for example non-interactive in-process child sessions). Such sessions now deliver self-addressed subagent result announcements locally instead of failing every relay.
- Stopped recording misleading `intercom_result_error`/`intercom_control_error` "Intercom shutting down" entries when a relay fires while the runtime is uninitialized and the target is not the local session. The relay now acknowledges the message as undelivered (callers fall back to inline results) without attempting a broker connection that can only fail.

## [0.9.6] - 2026-07-12

### Changed

- Restored fully tool-driven Intercom connections: parent and bridged child sessions no longer import or connect to the broker merely because a subagent starts. The runtime now connects only when the model or user invokes an Intercom tool, command, shortcut, or relay.

## [0.9.6-alpha.1] - 2026-07-12

### Changed

- Restored fully tool-driven Intercom connections: parent and bridged child sessions no longer import or connect to the broker merely because a subagent starts. The runtime now connects only when the model or user invokes an Intercom tool, command, shortcut, or relay.

## [0.9.5] - 2026-07-11

### Added

- Added preferred `atomic` package manifest metadata alongside the legacy `pi` manifest metadata so Atomic package discovery uses Atomic-branded metadata without breaking pi-compatible installs.

### Changed

- Aligned the intercom extension peer dependency with upstream `pi-tui` `^0.80.6` as part of the consolidated Pi sync; no intercom source behavior changed ([#1703](https://github.com/bastani-inc/atomic/issues/1703)).
- Updated intercom documentation to describe Atomic's `~/.atomic/agent/intercom/` primary config/runtime path and legacy `~/.pi/agent/intercom/` fallback.
- Updated the registered intercom tool description and prompt snippet to use Atomic/Pi-neutral local agent session wording instead of hard-coding Pi-branded session names in model-visible text.

### Fixed

- Made lazy Intercom lifecycle replay generation-safe, session-leased, and serialized with live lifecycle forwarding, so matching end events and newer model selections cannot be overtaken by a blocked stale replay. Shutdown waits for retired replay/initializer cleanup before replacement, calls spanning teardown reject, and failed or invalidated attempts cannot leak stale resources.
- Recover from rejected lazy and delegated-child background initialization and later-generation session replay; later callers retry before executing, and concurrent retries share one initialization or replay attempt while normal sessions remain lazy.
- Made acknowledged subagent result delivery idempotent end to end: lazy initialization failure and retired relay generations emit definitive negative acknowledgements, stable completion request IDs become broker message IDs, concurrent identical client sends coalesce onto one attempt, and a bounded TTL cache confirms identical successful retries without forwarding twice. Canonical target/payload/options signatures reject conflicting ID reuse even after success and across sender sessions, while transport attempt IDs and timestamps remain retry-insensitive. Brokers reject malformed present attempt IDs instead of unsafely downgrading them, and clients accept attempt-less legacy responses only for an ID's original active generation so a delayed legacy acknowledgement cannot settle a timeout/disconnect replacement.
- Fixed foreground `intercom.ask`, `intercom.send`, and supervisor coordination to use an exact-owner probe/reservation plus an acknowledged, generation-scoped detach commit before model-visible steering delivery. This breaks parent/child ask deadlocks, promptly releases supervision for fire-and-forget progress/send, preserves threaded decision replies, leaves unmatched/background messages queued until idle, and prevents orphaned, stale, or duplicate delivery after cancellation or replacement. Interactive parents now await lazy Intercom broker/inbound-handler initialization before a foreground child launches ([#1727](https://github.com/bastani-inc/atomic/issues/1727)).
- Register bridged foreground/background children with Intercom before agent work begins and gate interactive foreground launches on lazy parent broker readiness, while preserving single-flight heavy loading, replacement/shutdown cleanup, and no startup work for unused parents, disabled sessions, or definition/control-only subagent actions. Optional import/broker/connection failures diagnose and degrade without aborting parent or child launch, while later calls retain retry behavior. Adapted from `nicobailon/pi-intercom` commits `3cb5b9c`, `02a6897`, and `9f23b97` while retaining Atomic's lazy proxy and issue #1727 detach protocol.
- Fixed Atomic intercom broker runtime paths to derive from the active Atomic agent directory, so `ATOMIC_CODING_AGENT_DIR` moves the broker socket, PID, spawn lock, and Windows launcher together while the legacy `PI_CODING_AGENT_DIR` alias remains supported.
- Fixed raw TypeScript intercom imports to use the bundled `@earendil-works/pi-tui` package name, matching Atomic's runtime dependency while preserving the public intercom API.
- Hardened default intercom broker startup so the pi-compatible `npx --no-install tsx` sentinel launches through the current runtime (`process.execPath`): Node-based installs use a resolved `tsx` CLI with a bundled `jiti` fallback, Bun source-checkout runs use the current Bun executable directly, and standalone Atomic Bun binaries re-enter the split launcher through a narrow internal broker handoff instead of treating the Atomic executable as a generic Bun interpreter; explicit custom `brokerCommand`/`brokerArgs` configs remain pass-through overrides.

## [0.9.5-alpha.10] - 2026-07-11

### Changed

- Aligned the intercom extension peer dependency with upstream `pi-tui` `^0.80.6` as part of the consolidated Pi sync; no intercom source behavior changed ([#1703](https://github.com/bastani-inc/atomic/issues/1703)).

### Fixed

- Made lazy Intercom lifecycle replay generation-safe, session-leased, and serialized with live lifecycle forwarding, so matching end events and newer model selections cannot be overtaken by a blocked stale replay. Shutdown waits for retired replay/initializer cleanup before replacement, calls spanning teardown reject, and failed or invalidated attempts cannot leak stale resources.
- Recover from rejected lazy and delegated-child background initialization and later-generation session replay; later callers retry before executing, and concurrent retries share one initialization or replay attempt while normal sessions remain lazy.
- Made acknowledged subagent result delivery idempotent end to end: lazy initialization failure and retired relay generations emit definitive negative acknowledgements, stable completion request IDs become broker message IDs, concurrent identical client sends coalesce onto one attempt, and a bounded TTL cache confirms identical successful retries without forwarding twice. Canonical target/payload/options signatures reject conflicting ID reuse even after success and across sender sessions, while transport attempt IDs and timestamps remain retry-insensitive. Brokers reject malformed present attempt IDs instead of unsafely downgrading them, and clients accept attempt-less legacy responses only for an ID's original active generation so a delayed legacy acknowledgement cannot settle a timeout/disconnect replacement.
- Fixed foreground `intercom.ask`, `intercom.send`, and supervisor coordination to use an exact-owner probe/reservation plus an acknowledged, generation-scoped detach commit before model-visible steering delivery. This breaks parent/child ask deadlocks, promptly releases supervision for fire-and-forget progress/send, preserves threaded decision replies, leaves unmatched/background messages queued until idle, and prevents orphaned, stale, or duplicate delivery after cancellation or replacement. Interactive parents now await lazy Intercom broker/inbound-handler initialization before a foreground child launches ([#1727](https://github.com/bastani-inc/atomic/issues/1727)).
- Register bridged foreground/background children with Intercom before agent work begins and gate interactive foreground launches on lazy parent broker readiness, while preserving single-flight heavy loading, replacement/shutdown cleanup, and no startup work for unused parents, disabled sessions, or definition/control-only subagent actions. Optional import/broker/connection failures diagnose and degrade without aborting parent or child launch, while later calls retain retry behavior. Adapted from `nicobailon/pi-intercom` commits `3cb5b9c`, `02a6897`, and `9f23b97` while retaining Atomic's lazy proxy and issue #1727 detach protocol.

## [0.9.5-alpha.8] - 2026-07-08

### Added

- Added preferred `atomic` package manifest metadata alongside the legacy `pi` manifest metadata so Atomic package discovery uses Atomic-branded metadata without breaking pi-compatible installs.

### Changed

- Updated intercom documentation to describe Atomic's `~/.atomic/agent/intercom/` primary config/runtime path and legacy `~/.pi/agent/intercom/` fallback.
- Updated the registered intercom tool description and prompt snippet to use Atomic/Pi-neutral local agent session wording instead of hard-coding Pi-branded session names in model-visible text.

### Fixed

- Fixed Atomic intercom broker runtime paths to derive from the active Atomic agent directory, so `ATOMIC_CODING_AGENT_DIR` moves the broker socket, PID, spawn lock, and Windows launcher together while the legacy `PI_CODING_AGENT_DIR` alias remains supported.
- Fixed raw TypeScript intercom imports to use the bundled `@earendil-works/pi-tui` package name, matching Atomic's runtime dependency while preserving the public intercom API.
- Hardened default intercom broker startup so the pi-compatible `npx --no-install tsx` sentinel launches through the current runtime (`process.execPath`): Node-based installs use a resolved `tsx` CLI with a bundled `jiti` fallback, Bun source-checkout runs use the current Bun executable directly, and standalone Atomic Bun binaries re-enter the split launcher through a narrow internal broker handoff instead of treating the Atomic executable as a generic Bun interpreter; explicit custom `brokerCommand`/`brokerArgs` configs remain pass-through overrides.

## [0.9.4] - 2026-07-03

### Changed

- Published the stable Atomic 0.9.4 release for the intercom extension with its upstream pi TUI peer dependency aligned to `^0.80.3`; no intercom extension source changes were needed after 0.9.3.

## [0.9.4-alpha.6] - 2026-07-01

### Changed

- Aligned the intercom extension peer dependency with upstream pi TUI `^0.80.3`; no intercom extension source changes were needed for this metadata sync.

## [0.9.4-alpha.5] - 2026-07-01

### Changed

- Published a synchronized Atomic 0.9.4-alpha.5 prerelease for the intercom extension; no intercom extension changes were made after 0.9.4-alpha.1.

## [0.9.4-alpha.4] - 2026-06-30

### Changed

- Published a synchronized Atomic 0.9.4-alpha.4 prerelease for the intercom extension; no intercom extension changes were made after 0.9.4-alpha.1.

## [0.9.4-alpha.3] - 2026-06-30

### Changed

- Published a synchronized Atomic 0.9.4-alpha.3 prerelease for the intercom extension; no intercom extension changes were made after 0.9.4-alpha.1.

## [0.9.4-alpha.1] - 2026-06-29

### Changed

- Published a synchronized Atomic 0.9.4-alpha.1 prerelease for the intercom extension; no intercom extension changes were made after 0.9.3.

## [0.9.3] - 2026-06-29

### Changed

- Published the stable Atomic 0.9.3 release for the intercom extension with its upstream pi TUI peer dependency aligned to `^0.80.2`; no intercom extension source changes were needed after 0.9.2.

## [0.9.3-alpha.6] - 2026-06-29

### Changed

- Published a synchronized Atomic 0.9.3-alpha.6 prerelease for the intercom extension; no intercom extension changes were made after 0.9.3-alpha.5.

## [0.9.3-alpha.5] - 2026-06-28

### Changed

- Aligned the intercom extension peer dependency with upstream pi TUI `^0.80.2`; no intercom extension source changes were needed for this metadata sync.

## [0.9.3-alpha.4] - 2026-06-28

### Changed

- Published a synchronized Atomic 0.9.3-alpha.4 prerelease for the intercom extension; no intercom extension changes were made after 0.9.3-alpha.3.

## [0.9.3-alpha.3] - 2026-06-27

### Changed

- Published a synchronized Atomic 0.9.3-alpha.3 prerelease for the intercom extension; no intercom extension changes were made after 0.9.2.

## [0.9.2] - 2026-06-23

### Changed

- Published the stable Atomic 0.9.2 release with the intercom extension peer dependency aligned to upstream pi TUI `^0.79.10`; no intercom extension source changes were needed for this metadata sync.

## [0.9.2-alpha.1] - 2026-06-23

### Changed

- Aligned the intercom extension peer dependency with upstream pi TUI `^0.79.10`; no intercom extension source changes were needed for this metadata sync.

## [0.9.1] - 2026-06-23

### Changed

- Published the stable Atomic 0.9.1 release for the intercom extension; no functional intercom changes were made after 0.9.0.

## [0.9.1-alpha.1] - 2026-06-22

### Changed

- Published a synchronized Atomic 0.9.1-alpha.1 prerelease for the intercom extension; no functional intercom changes were made after 0.9.0.

## [0.9.0] - 2026-06-22

### Changed

- Published the stable Atomic 0.9.0 release with the intercom extension peer dependency aligned through upstream pi TUI `^0.79.9`, so coordination overlays and rendered message surfaces inherit the latest shared TUI compatibility fixes, including stabilized partial code-fence rendering during Markdown streaming.
- Changed contributor validation to include the monorepo-wide file-length gate for tracked TS/JS/Rust files in local `prek` hooks and PR CI, with only documented generated/vendored exclusions and no grandfathered baseline allowlist.
- No intercom extension source changes were needed after the 0.9.0 prerelease line.

## [0.9.0-alpha.2] - 2026-06-21

### Changed

- Aligned the intercom extension peer dependency with upstream pi TUI `^0.79.9` so coordination overlays and rendered message surfaces inherit the latest shared TUI compatibility fixes, including stabilized partial code-fence rendering during Markdown streaming; no intercom extension source changes were needed for this dependency-covered sync.

## [0.9.0-alpha.1] - 2026-06-20

### Changed

- Aligned the intercom extension peer dependency with upstream pi TUI `^0.79.7` so coordination UI surfaces consume the latest shared TUI color-scheme, Warp image capability, and compatibility fixes; no intercom extension code changes were made for this metadata sync ([#1413](https://github.com/bastani-inc/atomic/issues/1413)).
- Changed contributor validation to include the monorepo-wide file-length gate for tracked TS/JS/Rust files in local `prek` hooks and PR CI, with only documented generated/vendored exclusions and no grandfathered baseline allowlist ([#1445](https://github.com/bastani-inc/atomic/issues/1445)).

## [0.8.30] - 2026-06-17

### Changed

- Aligned the intercom extension peer dependency with upstream pi TUI `^0.79.4`; no intercom extension code changes were made.

## [0.8.29] - 2026-06-15

### Changed

- Published a synchronized Atomic 0.8.29 stable release with the upstream pi TUI dependency aligned to `^0.79.3`; no functional changes were made in the intercom extension.

## [0.8.28] - 2026-06-11

### Changed

- Published a synchronized Atomic 0.8.28 stable release; no functional changes were made in the intercom extension.

## [0.8.27] - 2026-06-08

### Changed

- Promoted the 0.8.27 prerelease package version to a stable release.

## [0.8.26] - 2026-06-08

### Changed

- Deferred broker client/spawn and overlay UI modules until intercom connects or the overlay opens, reducing default CLI startup cost ([#1223](https://github.com/bastani-inc/atomic/issues/1223)).

## [0.8.26-alpha.11] - 2026-06-08

### Changed

- Published a synchronized Atomic 0.8.26-alpha.11 prerelease alongside the subagent codebase-agent tool restriction changes; no functional changes were made in the intercom extension.

## [0.8.26-alpha.10] - 2026-06-08

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.10 prerelease.

## [0.8.26-alpha.9] - 2026-06-07

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.9 prerelease.

## [0.8.26-alpha.8] - 2026-06-07

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.8 prerelease.

## [0.8.26-alpha.7] - 2026-06-07

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.7 prerelease.

## [0.8.26-alpha.6] - 2026-06-06

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.6 prerelease.

## [0.8.26-alpha.5] - 2026-06-06

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.5 prerelease.

## [0.8.26-alpha.4] - 2026-06-05

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.4 prerelease.

## [0.8.26-alpha.3] - 2026-06-05

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.3 prerelease.

## [0.8.26-alpha.2] - 2026-06-05

### Changed

- Bumped package version for the Atomic 0.8.26-alpha.2 prerelease.

## [0.8.26-alpha.1] - 2026-06-05

### Changed

- Deferred broker client/spawn and overlay UI modules until intercom connects or the overlay opens, reducing default CLI startup cost ([#1223](https://github.com/bastani-inc/atomic/issues/1223)).

## [0.8.25] - 2026-06-04

### Changed

- Promoted the 0.8.25 prerelease package version to a stable release.

## [0.8.25-alpha.1] - 2026-06-04

### Changed

- Bumped package version for the Atomic 0.8.25-alpha.1 prerelease.

## [0.8.24] - 2026-06-04

### Changed

- Promoted the 0.8.24 prerelease package version to a stable release.

## [0.8.24-alpha.4] - 2026-06-04

### Changed

- Bumped package version for the Atomic 0.8.24-alpha.4 prerelease.

## [0.8.24-alpha.3] - 2026-06-03

### Changed

- Bumped package version for the Atomic 0.8.24-alpha.3 prerelease.

## [0.8.24-alpha.2] - 2026-06-03

### Changed

- Bumped package version for the Atomic 0.8.24-alpha.2 prerelease.

## [0.8.24-alpha.1] - 2026-06-02

### Changed

- Adopted the new `-alpha.N` prerelease version convention (revision starting at 1), replacing the legacy numeric `-N` prerelease suffix in the release tooling (bump script, CI publish validation, and changelog parsing).
- Dropped the leading `v` from release git tags and `release/`/`prerelease/` branch names; the Publish CI now triggers on and validates bare version tags such as `0.8.24` or `0.8.24-alpha.1`.

## [0.8.23] - 2026-06-02

### Changed

- Promoted the 0.8.23 prerelease package version to a stable release.

## [0.8.23-0] - 2026-06-02

### Changed

- Bumped package version for the Atomic 0.8.23 prerelease.

## [0.8.18] - 2026-05-27

### Changed
- Promoted the 0.8.18 prerelease package version to a stable release.

## [0.8.17] - 2026-05-26

### Changed
- Promoted the 0.8.17 prerelease package version to a stable release.

## [0.8.16] - 2026-05-26

### Changed
- Promoted the 0.8.16 prerelease package version to a stable release.

## [0.8.15] - 2026-05-26

### Changed
- Promoted the 0.8.15 prerelease package version to a stable release.

## [0.6.0] - 2026-05-03

### Added
- Added `brokerCommand` and `brokerArgs` config options for choosing the broker runtime command. Thanks to William Fligor for PR #12.

## [0.5.0] - 2026-05-03

### Changed
- Busy interactive sessions now queue inbound intercom messages until the receiver is idle instead of aborting the active turn.
- Sessions now publish automatic lifecycle status (`idle`, `thinking`, or `tool:<name>`) through intercom presence updates.
- Deferred startup connection, delayed inbound flushes, overlay work, reconnect attempts, and relay callbacks now guard against stale session contexts after shutdown or reload.
- `intercom` and `contact_supervisor` tool calls/results now use compact custom transcript renderers.

## [0.4.1] - 2026-05-02

### Added
- Added `contact_supervisor` `reason: "interview_request"` for child subagents to send structured supervisor interviews, wait for a reply, and receive parsed JSON replies in tool result details when available.

### Fixed
- Busy non-interactive sessions now auto-reply to top-level intercom messages instead of aborting and losing the message.

## [0.4.0] - 2026-05-02

### Added
- Added a `contact_supervisor` tool for `pi-subagents` child sessions so delegated agents can request supervisor decisions or send meaningful progress updates with run metadata.
- Documented subagent-to-supervisor escalation in the README and bundled `pi-intercom` skill.

### Fixed
- Made inline intercom message cards use the available terminal width instead of a narrow fixed width.
- Cleared supervisor ask waiters correctly after cancellation or delivery failure so subagents can ask again.

### Changed
- Stopped tracking `package-lock.json` and ignored local `progress.md` memory files.

## [0.3.0] - 2026-04-27

### Added
- Added `pi-subagents` grouped result relay support over `pi-intercom`, including delivery acknowledgments so parent runs can return compact receipts only after the orchestrator receives the result message.

## [0.2.1] - 2026-04-26

### Fixed
- Delivered `pi-subagents` needs-attention control events to the orchestrator over intercom.

## [0.2.0] - 2026-04-22

### Added
- Added receiver-side `reply` ergonomics for inbound asks. Agents can now use `intercom({ action: "reply", message })` in the triggered turn or later against a single pending ask, plus `intercom({ action: "pending" })` to inspect unresolved inbound asks.

### Fixed
- Migrated extension tool schemas from `@sinclair/typebox` to `typebox` 1.x so packaged installs follow Pi's current extension runtime contract.
- Included `reply-tracker.ts` in the published package so installed extensions can load the new reply-tracking helper at runtime.
- Updated the integration test harness to set `USERPROFILE` alongside `HOME`, keeping temp-home isolation reliable on Windows.

### Changed
- Moved TypeBox from `peerDependencies` to a real `dependencies` entry so `pi install` production installs keep the schema package available at runtime.
- Incoming ask reply hints now prefer `intercom({ action: "reply", ... })` instead of exposing raw `to` and `replyTo` identifiers.
- Updated the bundled `pi-intercom` skill and README examples to prefer `reply`/`pending` over manual reply threading.

## [0.1.11] - 2026-04-20

### Added
- Bundled `pi-intercom` skill with coordination patterns, error handling, constraints, and optional cmux/tmux peer-session spawning for visible multi-session workflows.
- `pi.skills` manifest in `package.json` so `pi install` loads the skill automatically.
- AGENTS.md snippet in README recommending a project-level coordination hint for agents.
- Attachments example to Quick Start section in README.

### Changed
- Incoming message reply hints now say "To reply, use the intercom tool:" instead of "— reply:" so agents are more likely to use the intercom tool instead of replying inline.
- `ask` action now documents the one-at-a-time constraint in the Tool Reference.
- `status` action now clarifies that the session count includes the current session.
- Broker startup no longer uses a non-null assertion for sender session lookup in the `send` handler — missing sessions now produce a `delivery_failed` response instead of a crash.
- Broker spawn lock error handling tightened to check `instanceof Error` before accessing `.code`.
- Broker PID parsing now guards against `NaN` from corrupt PID files.
- `isConnected()` readability cleanup in `IntercomClient`.
- README file structure updated to include `broker/paths.ts`, test files, and `skills/` directory.
- README runtime files section now clarifies that `broker.sock` is macOS/Linux only; Windows uses a named pipe.
- README mermaid diagram changed "Unix Socket" to "Local Socket/Pipe" for cross-platform accuracy.
- README broker limitation rephrased from "must be running" to "auto-spawns on first use and exits when idle."
- README Install section now mentions that the bundled skill is registered on startup.

## [0.1.10] - 2026-04-17

### Fixed
- Broker startup now works on Windows by launching the local `tsx` CLI through a hidden `wscript.exe` helper without treating the helper's expected early exit as a broker failure.

### Changed
- The broker now uses a Windows named pipe instead of a Unix socket on Windows, while keeping the existing Unix socket transport on macOS and Linux.

## [0.1.9] - 2026-04-17

### Fixed
- Declared the extension entry in `package.json` via `pi.extensions` so `pi install npm:pi-intercom` can discover and load the extension from the npm package.

### Changed
- Added `pi-package` package metadata plus peer dependency declarations for every Pi runtime package the extension imports, including `@mariozechner/pi-tui`.

## [0.1.8] - 2026-04-14

### Changed
- Intercom sessions now reconnect automatically after broker disconnects or sleep/wake interruptions instead of staying offline until reload or restart.
- Replaced raw runtime `console.error` intercom disconnect logging with silent recovery so transient broker churn no longer splashes stray text into the Pi TUI.

## [0.1.7] - 2026-04-13

### Changed
- Unnamed sessions now register a runtime-only `subagent-chat-<id>` intercom alias instead of persisting a generic session title into Pi session history, so `pi --resume` can keep showing transcript snippets while unnamed sessions remain reachable over intercom.
- Intercom presence updates now refresh the advertised session name during later turn/intercom activity, so renaming a session does not leave subagents and peers targeting a stale startup alias.

## [0.1.6] - 2026-04-13

### Changed
- Busy incoming intercom messages now try a graceful detach handshake with `pi-subagents` before falling back to interrupting the active turn.
- Reply follow-ups are deferred and re-delivered as follow-up wakeups so final confirmation messages stop causing unnecessary `Operation aborted` interruptions.
- Unnamed sessions now auto-register a stable `session-<id>` display name so orchestrators and delegated children can target each other reliably without a manual `/name`.

## [0.1.5] - 2026-04-13

### Changed
- Switched intercom send confirmation to opt-in. `send` now delivers immediately by default, and interactive confirmation only appears when `confirmSend: true` is set in `~/.pi/agent/intercom/config.json`.
- Replaced the old inverted `autoSend` config with `confirmSend` to make the behavior easier to understand.

## [0.1.4] - 2026-04-13

### Added
- Added an MIT `LICENSE` file and set `package.json` `license` to `MIT`.

### Changed
- Updated `README.md` to mention the `pi-subagents` integration and link to https://github.com/nicobailon/pi-subagents.

## [0.1.3] - 2026-04-10

### Changed
- **Clearer self vs peer identity** — `intercom({ action: "list" })` now shows `Current session` and `Other sessions`, includes short session IDs, and marks same-folder peers with `[same cwd]` so agents are less likely to mistake another session in the same repo for themselves.
- **Picker self anchor** — The session picker now shows the current session as a disabled `[self]` row at the top while keeping only peer sessions selectable.

## [0.1.2] - 2026-04-04

### Changed
- **Reply flows skip approval** — `send` calls that include `replyTo` now bypass the confirmation dialog so reply-hint conversations can continue without an extra approval step.
- **Overlay readability** — The session picker now shows session name/model on the first line and the cwd on a second line with middle truncation, making long paths much easier to distinguish.
- **Documentation clarity** — The README now explains which sessions appear in the picker, how sessions become intercom-connected, and the difference between user-facing `/intercom` usage and agent tool calls.

### Fixed
- **Compose overlay crash** — Replaced the invalid `tui.scheduleRender()` calls with `tui.requestRender()`, fixing the compose overlay crash while typing or sending.
- **Overlay panel chrome** — Restored bordered modal rendering for the session picker and compose overlay so they display as proper overlays instead of floating unboxed content.

## [0.1.1] - 2026-04-04

### Changed
- Added a `promptSnippet` for the `intercom` tool so Pi 0.59+ includes it in the default tool prompt section and improves session-to-session coordination discoverability.

### Changed
- **Pi compatibility refresh** — Updated the extension to match current Pi lifecycle and custom UI APIs, including `session_start` / `session_shutdown` and injected `ctx.ui.custom()` keybindings.
- **Overlay keybindings** — The session picker and compose overlay now use injected, namespaced Pi keybindings instead of reading editor-global bindings directly.
- **Session list correlation** — `list` / `sessions` now carry a `requestId`, so a delayed broker reply cannot be mistaken for a newer session-list request.
- **Reply sends skip approval** — `send` calls that include `replyTo` now bypass the confirmation dialog so reply-hint flows work without an extra approval step.
- **Documentation accuracy** — The README now matches the current implementation, including request correlation, persistence behavior, broker disconnect behavior, and the file layout.

### Fixed
- **Protocol state handling** — Broker and client now reject malformed, unknown, duplicate, and out-of-order protocol messages instead of silently accepting them.
- **Duplicate-name routing** — Sends to a duplicated session name now fail with an explicit error instead of routing to the first match.
- **Delivery failure visibility** — `delivery_failed.reason` now flows through the client, tool results, and compose overlay error UI.
- **Disconnect and startup errors** — Broker spawn failures, early broker exits, protocol failures, and disconnects now preserve the real error instead of collapsing to generic messages.
- **Disconnect-time writes** — Client operations now fail cleanly during disconnect instead of writing to a closing socket and triggering `write after end` errors.
- **Late-response handling** — Timed-out send/list requests no longer disconnect the client, and delayed list responses can no longer contaminate a later request with stale data.
- **Config validation** — Invalid intercom config values are now reported and ignored instead of silently producing a broken runtime config.

## [0.1.0] - 2026-03-12

### Added
- **`ask` action** — `intercom({ action: "ask", to, message })` now sends a message and blocks until the recipient replies, returning the reply as the tool result. Includes a 10-minute timeout, abort handling, disconnect handling, and shutdown cleanup.
- **Exact reply hints** — Incoming messages can now include a ready-to-run reply command that uses the sender's exact session ID as `to` and the original message ID as `replyTo`, making synchronous `ask`/reply flows reliable.
- **Attachment body rendering for incoming messages** — Incoming attachment contents are now appended to the agent-visible message body so recipients can read attached file/snippet/context content directly.
- **Planner/worker workflow documentation** — README now documents the intended planner-worker loop, including `send` vs `ask`, clarification patterns, and reply-hint behavior.

### Changed
- **Session target resolution** — `send` and `ask` now resolve a unique case-insensitive session name to its exact session ID before sending. Ambiguous names are rejected instead of guessed.
- **Duplicate-name presentation** — Session labels are now disambiguated consistently across `list`, the session picker, the compose overlay, and send notifications by appending a short session ID when names collide.
- **Send confirmation dialog** — Confirmation text now includes attachment content previews and `replyTo` metadata so outgoing messages are reviewed accurately before sending.
- **Inline message rendering** — The custom inline renderer now shows the fully rendered message body, optional reply command, attachment summaries, and reply metadata consistently with what the agent receives.

### Fixed
- **False `ask` completions from unrelated messages** — Reply matching now requires an exact `replyTo` match and the expected sender, preventing unrelated incoming messages from unblocking a waiting `ask`.
- **Self-targeted messages** — `send` and `ask` now reject attempts to message the current session instead of allowing loops or self-waits.
- **Undelivered `ask` cleanup** — If an `ask` message is not delivered, the waiting state is torn down cleanly instead of lingering.
- **Inline renderer/body mismatch** — The custom message renderer now matches the actual delivered message body for messages with attachments instead of showing a reduced view.
- **Duplicate-name ambiguity when self shares a name** — Duplicate-name detection now considers all connected sessions, so another session is still disambiguated when it shares a name with the current session.
- **`broker/client.ts` `sessions` switch scoping** — Braced the `sessions` case to avoid block-scoping hazards in the message handler.
