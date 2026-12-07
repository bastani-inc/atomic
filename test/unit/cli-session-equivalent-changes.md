# Command line, sessions and extensions: mutation-testing changes that can't change behaviour

Mutation testing changes one piece of code at a time and checks that some test fails. This file lists, one line each, the
changes that no test can catch because they can't change what Atomic does, with the reason. Paths are under
`packages/coding-agent/src/`.

## Snapshot flags of a run (`main.ts`)

- main.ts (the snapshot flags of a run): making `parsed.snapshotsEnabled !== undefined` always true can't change
  behaviour because the key `on` then holds `undefined`, and every settings layer skips a key whose value is
  `undefined`, the same as a key left out.

## Session tree (`core/session-manager-core.ts`, `core/session-history-index.ts`)

- session-manager-core.ts sweepLegacySnapshots (the check before the mutation is queued): dropping it, or any part of
  it, can't change behaviour because the queued mutation checks the same things again on the store current then and
  returns `undefined`, as the early return does.
- session-manager-core.ts sweepLegacySnapshots: changing `entry.type !== "session"` to `true`, or `"session"` to `""`,
  can't change behaviour because the session's header is never a 0.10.31 snapshot entry, so the next test skips it
  anyway.
- session-manager-core.ts sweepLegacySnapshots: changing `this.byId.get(entry.id) === entry` to `true` can't change
  behaviour because a session holds one entry per id: a load keeps the last line with an id, and every append adds the
  same object to both the entries and the map.
- session-history-index.ts (the scan for completion intents): changing `entry.type === "custom"` to `true` can't
  change behaviour because only custom entries are written with the completion intent's custom type.

## Interactive screen (`modes/interactive/interactive-agent-events.ts`)

- interactive-agent-events.ts subscribeToAgent: announcing the session's snapshot outcome on an isolated host too
  (`!(… instanceof IsolatedInteractiveRuntime)` to `true`) can't change behaviour because that host's session is the
  engine's stand-in, which holds no snapshot outcome, so `announceSessionSnapshots` returns at once for it.
- interactive-agent-events.ts subscribeToAgent: dropping `onlyWithNotice` (`{}`, or `false`) can't change behaviour
  because an outcome without a line shows nothing on the screen, and no extension or other listener in that process
  receives `snapshot_restored`.

## Footer (`core/footer-data-provider.ts`)

- footer-data-provider.ts pauseGitWatching: changing `provider !== this` to `true` can't change behaviour because
  pausing this provider again returns at once: it has already stopped its watchers.
- footer-data-provider.ts resumeGitWatching: leaving `gitWatchingPaused` set can't change behaviour because only a
  pause stops this provider's watchers, and a pause sets it again anyway; with the watchers running, a later resume
  starts nothing.

## Extensions (`core/extensions/runner.ts`)

- runner.ts settleWithheldQuitHooks: changing the failed check's `false` to `undefined` or `true` can't change
  behaviour because both checks Atomic holds hooks back with (`returnIntoWorktree` and the engine's
  `returnToWorktreeFolder`) catch their own failures, so the check never rejects.
- runner.ts shutdownAudience: changing `event.type !== "session_shutdown"` to `false` can't change behaviour because
  no other event has the reason `"quit"`, so the next test still lets every other event reach every extension.

## SDK and settings (`core/sdk.ts`, `core/settings-manager-basic-accessors.ts`)

- sdk.ts createUnstartedAgentSession: changing the default of `restoreSnapshots` to `false` can't change behaviour
  because its only caller, `createUnstartedAgentSessionFromServices`, always passes a value.
- settings-manager-basic-accessors.ts setSnapshotStorageSettings: changing the default scope `"global"` to `""` can't
  change behaviour because every branch tests `scope === "project"`, so any other scope is the global one.
