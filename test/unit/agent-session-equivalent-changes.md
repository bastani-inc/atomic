# Agent session: mutation-testing changes that can't change behaviour

Mutation testing changes one piece of code at a time and checks that some test fails. This file lists, one line each, the
changes to the session's snapshot and turn-end code that no test can catch because they can't change what Atomic does,
with the reason. Paths are under `packages/coding-agent/src/`.

## Which turns end with a save (`core/agent-session-boundaries.ts`)

- agent-session-boundaries.ts callsFileWritingTool: changing `block.type !== "toolCall"` to `false` can't change behaviour because only tool-call blocks have a `name`: a text, thinking or image block's name is `undefined`, which is neither a file-writing built-in nor a tool definition.

## The outcome of a session's open (`core/agent-session-snapshots.ts`)

- agent-session-snapshots.ts snapshotsMayBeOnAfterOpen: changing `report.status === "conversation-only"` to `true` can't change behaviour because only a conversation-only report has a `why`; for any other report the `why` checks are false either way.
- agent-session-snapshots.ts openSessionSnapshots (the 0.10 notice): changing `report.status === "conversation-only"` to `true` can't change behaviour, for the same reason.
- agent-session-snapshots.ts openNoticeText: changing `report.status === "current"` to `true` can't change behaviour because only a current report has `mountedAgain`.
- agent-session-snapshots.ts openNoticeText: changing `report.status !== "conversation-only"` to `false` can't change behaviour because the reports that reach it otherwise (restored, or current without `mountedAgain`) have neither a `why` nor a `message`, so the switch's default returns `undefined` too.
- agent-session-snapshots.ts legacyEnabledNotice: changing `requireStorageWhenEnabled: false` to `true` can't change behaviour because it runs only for an open with snapshots off, and storage is required only when they are on.
- agent-session-snapshots.ts legacyEnabledNotice: changing `?.message` to `.message` can't change behaviour because a missing entry then throws inside the `try`, whose `catch` returns `undefined`, as the original does.
- agent-session-snapshots.ts legacyEnabledNotice: emptying the `catch` block can't change behaviour because the function returns `undefined` either way.
- agent-session-snapshots.ts isSnapshotWorktree: changing `requireStorageWhenEnabled: false` to `true` can't change behaviour because it runs for an open that found storage with nothing in it, an open whose storage failed (snapshots on without storage is the separate `no-storage` outcome), and the session-end save, which runs only while snapshots are active.
- agent-session-snapshots.ts otherImageFolderNotice: changing `requireStorageWhenEnabled: false` to `true` can't change behaviour because it runs only for an open that found storage with nothing in it.
- agent-session-snapshots.ts otherImageFolderNotice: changing `elsewhere === undefined` to `false` can't change behaviour because the message then reads the missing image's fields, which throws inside the `try`, whose `catch` returns `undefined`, as the original does.
- agent-session-snapshots.ts otherImageFolderNotice: emptying the `catch` block can't change behaviour because the function returns `undefined` either way.

## Keeping an open's notice once (`openNoticeStored`)

`openNoticeStored` runs only for a non-empty notice, and `hostNoticeForEvent` always makes a `warning` line `Warning: <notice>` for one. So `line` is never `undefined`, the line found is always a line record (the filter keeps only those), and two lines with the same text always have the same level, since no other level stores a text that starts with `Warning: `.

- agent-session-snapshots.ts openNoticeStored: changing `line === undefined` to `false`, the whole `line === undefined || scope === undefined` to `false`, `||` to `&&`, or `scope === undefined` to `false` can't change behaviour because `line` is always set, and with no chat-record scope reading `scope.store` throws inside the `try`, whose `catch` returns `false`, as the early return does.
- agent-session-snapshots.ts openNoticeStored: changing the early `return false` to `return true` can't change behaviour because it is reached only for a session with no chat-record scope (its store is a proxy, or the session was deleted from its store), which never gets one later, so its notice line can't be stored either way.
- agent-session-snapshots.ts openNoticeStored: changing `.at(-1)?.record` to `.at(-1).record` can't change behaviour because with no line at that point reading `.record` throws inside the `try`, whose `catch` returns `false`, as a missing record does.
- agent-session-snapshots.ts openNoticeStored: changing `stored.anchor === anchor` to `true` can't change behaviour because `read` returns only the records kept at the anchors it is given, and it is given this one.
- agent-session-snapshots.ts openNoticeStored: changing `last?.kind === "line"` to `true`, `last?.kind` to `last.kind`, `expected.kind === "line"` to `true`, or `last.level === expected.level` to `true` can't change behaviour because a record found is always a line, `expected` is always a line, and the levels of two lines with the same text are the same; with no record, reading `last.level` or `last.text` throws inside the `try`, whose `catch` returns `false`, as the original does.
- agent-session-snapshots.ts openNoticeStored: changing the first two or three conditions together to `true`, or joining the first two (or the first three) with `||` instead of `&&`, can't change behaviour, for the same reasons.
- agent-session-snapshots.ts openNoticeStored: emptying the `catch` block can't change behaviour because the function then returns `undefined`, and its one caller only tests the result for truth.

## Saves (`runSessionSnapshotSave`, `recordSessionSnapshotPointer`, `sessionCwdIsSnapshotWorktree`)

- agent-session-snapshots.ts recordSessionSnapshotPointer: changing `requireStorageWhenEnabled: false` to `true` can't change behaviour because it runs only after a save succeeded, which needs storage.
- agent-session-snapshots.ts recordSessionSnapshotPointer: changing `!config.storage || !marker` to `false`, or its `||` to `&&`, can't change behaviour because storage is always set after a successful save, and a missing marker then makes reading `marker.snapshotId` throw, which the caller's `catch` turns into recording nothing, as the original return does.
- agent-session-snapshots.ts runSessionSnapshotSave: changing `options.keepMounted !== undefined` to `true` can't change behaviour because the save reads `keepMounted ?? …`, so an explicit `undefined` is the same as none.
- agent-session-snapshots.ts runSessionSnapshotSave: changing `failureNotice !== undefined` to `true` (before adding the failure's code) can't change behaviour because `failureNotice` is given only by the session-end save, whose notice is `undefined` only for a code the session already reported, which is already in `reportedCodes`.
- agent-session-snapshots.ts sessionCwdIsSnapshotWorktree: changing `requireStorageWhenEnabled: false` to `true` can't change behaviour because it runs only after a turn-end save failed, and turn-end saves run only while snapshots are active, with valid storage.

## The session's worktree (`sessionSnapshotWorktree`, `returnIntoWorktree`, `reportSkippedQuitHooks`)

- agent-session-snapshots.ts sessionSnapshotWorktree: changing `requireStorageWhenEnabled: false` to `true` can't change behaviour because with snapshots on and no storage the settings then fail to resolve, and the `catch` returns `undefined`, as the original does when it finds them not active.
- agent-session-snapshots.ts sessionSnapshotWorktree: changing `marker === undefined` to `false` can't change behaviour because reading `marker.chain` then throws inside the `try`, whose `catch` returns `undefined`.
- agent-session-snapshots.ts sessionSnapshotWorktree: emptying the `catch` block can't change behaviour because the function returns `undefined` either way.
- agent-session-snapshots.ts returnIntoWorktree: changing `.catch(() => false)` to `.catch(() => undefined)` can't change behaviour because every caller only tests the result for truth.
- agent-session-snapshots.ts reportSkippedQuitHooks: changing `runner.hasUI()` to `true` can't change behaviour because without a screen the runner's UI context does nothing, and a failure to show the line is caught.
- agent-session-snapshots.ts reportSkippedQuitHooks: changing `scope === undefined` to `false` can't change behaviour because `saveChatRecord` catches the failure of a missing scope and keeps nothing, as the early return does.

## The save when a person ends the session (`saveSnapshotAtSessionEnd`, `hooksSkippedNotice`)

A worktree is not mounted after the save only after a save that detached it, and that needs the session's snapshot worktree: without one, `saveMayDetach` is false, so `back` is true, and no engine left the worktree.

- agent-session-snapshots.ts saveSnapshotAtSessionEnd: changing `internal._snapshotNotices === undefined` to `false` can't change behaviour because every `AgentSession` sets `_snapshotNotices` in its constructor.
- agent-session-snapshots.ts saveSnapshotAtSessionEnd: changing `requireStorageWhenEnabled: false` to `true` can't change behaviour because with snapshots on and no storage the settings then fail to resolve, and the `catch` leaves `active` false, as the original reads it.
- agent-session-snapshots.ts saveSnapshotAtSessionEnd: changing `session.isStreaming` to `true` can't change behaviour because stopping a session that runs no turn does nothing.
- agent-session-snapshots.ts saveSnapshotAtSessionEnd: changing `endWorktree !== undefined` to `true`, the whole `endWorktree !== undefined && saveMayDetach` to `true`, or its `&&` to `||` can't change behaviour because the shutdown hooks it holds back when the save can't detach the worktree are let go right after the save (`back` is true when `saveMayDetach` is false), before anything quits.
- agent-session-snapshots.ts saveSnapshotAtSessionEnd: changing `.catch(() => false)` to `.catch(() => undefined)` after asking the engine to leave can't change behaviour because the result is only tested for truth.
- agent-session-snapshots.ts saveSnapshotAtSessionEnd: changing `options.engine?.returnToWorktreeFolder` to `options.engine.returnToWorktreeFolder` can't change behaviour because it runs only when the engine left, which needs `options.engine`.
- agent-session-snapshots.ts saveSnapshotAtSessionEnd: changing `endWorktree === undefined` to `false` can't change behaviour because without a worktree `saveMayDetach` is false, so `!saveMayDetach` is true either way.
- agent-session-snapshots.ts saveSnapshotAtSessionEnd: changing `endWorktree?.chain` to `endWorktree.chain` can't change behaviour because it is read only when the worktree isn't mounted after the save, which needs the worktree.
- agent-session-snapshots.ts hooksSkippedNotice: changing `chain === undefined` to `false`, or the `""` it gives to any other text, can't change behaviour because the notice is made only when the worktree isn't mounted after the save, which needs the worktree, whose chain is always set.
