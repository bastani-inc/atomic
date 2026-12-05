---
title: "Worktree snapshots reference"
sidebarTitle: "Reference"
description: "SDK functions, AgentSession handle, RPC commands and events, SnapshotError codes, manifest v2 layout, and garbage collection."
---

This reference documents Atomic's blockdiff worktree snapshot APIs across the SDK (`@bastani/atomic`), `AgentSession`, RPC mode, and storage layout. For a plain-language introduction, see [Save and restore worktree snapshots](/worktree-snapshots).

## Standalone SDK functions

Hosts that manage worktrees outside or before creating an `AgentSession` (for example, restoring a worktree on VM wake before opening the first turn, or saving after disposing the session) can call these standalone functions exported from `@bastani/atomic`:

```ts
import {
  saveSnapshot,
  restoreSnapshot,
  snapshotState,
  snapshotStatus,
  SnapshotError,
} from "@bastani/atomic";

// Save the worktree durably and advance the fenced chain head
const saved = await saveSnapshot({
  cwd: "/work/repo",
  chain: "workspace-42",
  reason: "release",
  snapshots: {
    enabled: true,
    storage: "az://myaccount/snapshots/workspace-42",
    credentialFile: "/run/secrets/snapshot-sas.json",
  },
});

// Check whether the worktree matches the chain head without uploading anything
const state = await snapshotState({ cwd: "/work/repo", chain: "workspace-42" });

// Restore in place on a fresh machine with progress updates
const restored = await restoreSnapshot({
  cwd: "/work/repo",
  chain: "workspace-42",
  onProgress: ({ bytesDone, bytesTotal, filesDone, filesTotal }) => {
    console.log(`${filesDone}/${filesTotal} files (${bytesDone}/${bytesTotal} bytes)`);
  },
});

// Inspect effective settings, provenance, active engine, and last saved generation
const status = await snapshotStatus({ cwd: "/work/repo" });
```

### Options and portability notes

- **Chain identity (`chain`).** Explicit host or user configuration (`rpc > sdk > cli > env (ATOMIC_SNAPSHOTS_CHAIN) > project > global`) always wins over defaults and local markers. When unset:
  - Inside an `AgentSession`, the session defaults to its `sessionId` (`chainSource: "default"`).
  - For standalone `saveSnapshot` / `atomic snapshots save`, Atomic reuses the chain id stored in `<gitDir>/atomic-snapshot-chain.json` (surviving moves of the worktree directory) or mints a new random `wt-<hex>` id on the first save, and `snapshotStatus` / `atomic snapshots status` prints it.
  - For standalone `restoreSnapshot` / `snapshotState` / `atomic snapshots restore` in a fresh clone that has no marker and no explicit chain, Atomic refuses with `code: "no-chain"` naming `--chain <id>` and telling you to read it from `atomic snapshots status` or the `save` output in the source worktree. Avoid setting `snapshots.chain` globally because it causes unrelated repositories on the machine to share one chain.
- **Reports, not throws.** `saveSnapshot`, `restoreSnapshot`, and `snapshotState` all return structured reports rather than throwing on `snapshots-off`, missing storage, missing chain, or storage errors (for example, `snapshotState` returns `{ saved: false, ..., error }` with `error.code === "snapshots-off"`).
- **Partial saves for size-cap omissions.** If one or more files exceed `snapshots.maxFileBytes` (`reason: "over-file-cap"`) or push total snapshot bytes past `snapshots.maxSnapshotBytes` (`reason: "over-snapshot-cap"`), Atomic still saves everything else, advances the chain head, and returns `{ saved: true, partial: true, omitted: [{ reason, path, bytes, message }], ... }`. Each `message` names the cap, which settings layer set it, and how to raise it or exclude the path via `snapshots.exclude`. `restoreSnapshot`, `snapshotState`, `snapshotStatus`, `snapshot_saved`, and `atomic snapshots status` all surface the same `omitted` list. Real failures (unreadable files, dirty submodules, `changed-during-save`, credentials, conflicts, I/O) still return `{ saved: false, error, ... }` without advancing the chain head.
- **Upgraded 0.10.31 sessions (`hadLegacySnapshots`).** `RestoreSnapshotOptions` accepts `hadLegacySnapshots?: boolean` (and optional `legacySnapshotsAlreadyRemoved?: boolean`). Pass `hadLegacySnapshots: true` on standalone wakes when the host knows the session contained pre-0.11.0 git-format snapshot entries (for example via `isLegacySnapshotEntry(entry)`), so an empty v2 chain reports `{ status: "conversation-only", why: "older-format", ... }` instead of `{ status: "none" }`. `createAgentSession` detects both unswept legacy entries and already-removed tombstones and passes accurate flags automatically.
- **Lowercase provenance.** All `source`, `storageSource`, `chainSource`, `engineSource`, `maxFileBytesSource`, and `maxSnapshotBytesSource` fields across `snapshotStatus`, `session.snapshots.status()`, RPC `get_state.snapshots`, and `atomic snapshots status --json` use one lowercase layer enum: `"rpc" | "sdk" | "cli" | "env" | "project" | "global" | "default"`.

## `AgentSession` integration

- `createAgentSession({ snapshots, ... })` accepts `SnapshotSdkOptions` (including an in-memory `credential` object or async `() => Promise<SnapshotCredential>` rotation callback) and returns `{ session, ..., snapshotRestore }`.
- `session.snapshots.save({ reason?, stopBackgroundWork?, signal? })` refuses with `busy` if a turn is currently streaming, optionally stops background subagents and shells first (`stopBackgroundWork: true`), uploads durably, appends a tiny `custom` `"atomic.snapshot"` pointer to the session, and emits `snapshot_saved` or `snapshot_save_failed`.
- `session.snapshots.status()` and `session.snapshots.state({ signal? })` inspect the live session's snapshot config and state.
- `session.close({ snapshots: "save" | "skip", signal? })` stops background work, saves a final `"release"` snapshot when `snapshots: "save"`, and disposes the session.

## RPC commands and events

| Command / Event | Shape | Behavior |
| --- | --- | --- |
| `set_snapshots` | `{ type: "set_snapshots", enabled?, storage?, chain?, credential?, scope?, persist? }` | Updates session-scoped (or persisted with `persist: true`) snapshot config and rotates host credentials without writing secrets to disk. |
| `save_snapshot` | `{ type: "save_snapshot", reason?: "manual" \| "release", stopBackgroundWork?: boolean, newChain?: boolean }` | Runs `session.snapshots.save(...)` and answers only after every object, manifest, and chain head are durable. Pass `newChain: true` to start a fresh chain if the head is missing from a new or cleared store. |
| `get_state` | `state.snapshots` | Reports `enabled`, `source`, `storage`, `storageType`, `storageSource`, `chain`, `chainSource`, `engine`, credential summary (`{ type, expiresAt, source }` — never the secret), `last` snapshot info, and `configError` when misconfigured. |
| `snapshot_saved` | `{ type: "snapshot_saved", reason, report }` | Emitted after every durable save (automatic turn-end, manual, or release). |
| `snapshot_save_failed` | `{ type: "snapshot_save_failed", reason, report }` | Emitted when a save is omitted, busy, conflicted, or fails (`report.error` serializes `{ name, code, message, retryable, conflict? }`). |
| `snapshot_restored` | `{ type: "snapshot_restored", report }` | Emitted when a session wake finishes. |
| `snapshot_restore_progress` | `{ type: "snapshot_restore_progress", bytesDone, bytesTotal, filesDone, filesTotal }` | Emitted at least every 5 seconds while restore downloads and applies files. |

## `SnapshotError` codes

Every snapshot failure throws or reports a `SnapshotError` with a stable `code`, plain `message`, and `retryable` boolean:

| `code` | `retryable` | Meaning |
| --- | --- | --- |
| `snapshots-off` | `false` | Save was requested while snapshots are turned off. |
| `no-storage` | `false` | Snapshots are enabled, but `snapshots.storage` is not set on any layer. |
| `bad-storage-url` | `false` | `snapshots.storage` URL failed to parse or contained an embedded credential. |
| `credential-in-config` | `false` | A credential or credential-file key was placed in `settings.json`. |
| `invalid-setting` | `false` | A `snapshots.*` setting had an invalid type or value. |
| `credentials-missing` | `false` | Configured credential file does not exist (access withdrawn) or default cloud chain found no identity. |
| `credentials-invalid` | `false` | Credential file is empty, malformed JSON, unknown type, or mismatched with storage URL. |
| `credentials-expired` | `true` | Host credential remained expired after one re-read and retry. |
| `access-denied` | `false` | Storage rejected the operation with 403 outside expiry (names operation and prefix). |
| `unreachable` | `true` | Network or storage endpoint unreachable after retries. |
| `throttled` | `true` | Storage returned 429/503 after retries. |
| `no-chain` | `false` | Standalone `restore` or `state` ran in a fresh checkout with no local chain marker and no configured chain (`--chain <id>` or `ATOMIC_SNAPSHOTS_CHAIN`). |
| `chain-conflict` | `false` | Carries machine-readable `conflict`: `"head-advanced"` when storage has a live head from another writer (or when `newChain: true` is passed against a chain with an existing live head, or on a double-wake CAS race), or `"head-missing"` when the local marker holds generation `>= 1` but storage has no head for that chain (for example after moving or clearing snapshot storage). Hosts should auto-recover with `newChain: true` **only** when `conflict === "head-missing"`; `newChain: true` always refuses when a live head exists. The same `conflict` field is carried on SDK `SnapshotError.conflict`, CLI `--json` `error.conflict`, RPC `errorDetails.conflict`, and RPC event payloads. |
| `base-unavailable` | `false` | Base `HEAD` commit could not be found locally, in `baseFrom`, on remotes, or in the manifest bundle. |
| `wrong-base` | `false` | Local base tree OID or base file size/SHA-256 did not match the manifest. |
| `corrupt` | `false` | Stored object, manifest, or reconstructed file failed SHA-256 verification or `.bdiff` validation. |
| `busy` | `true` | `save` was called while an agent turn was streaming. |
| `restore-incomplete` | `false` | An earlier wake left `.git/atomic-snapshot-restore.json` behind; re-run restore before saving. |
| `changed-during-save` | `true` | Worktree files changed during capture or upload; chain head was not advanced. |
| `not-a-repository` | `false` | Working directory is not inside a Git repository. |
| `unborn-head` | `false` | Repository has no commits yet (`HEAD` is unborn). |
| `cross-os` | `false` | Cross-OS restore could not map a path. |
| `io` | `false` | Underlying filesystem or Git I/O failure. |

## Storage layout and garbage collection

Every object written for a snapshot lives under the configured storage URL prefix:

- `data/sha256/<2-hex>/<64-hex>`: immutable content-addressed `.bdiff` files, small raw files, and optional unpushed-commits bundles.
- `manifests/<snapshotId>.json`: version 2 JSON manifest listing `head`, `tree`, sanitized `remotes`, `baseFingerprint`, `treeDigest`, file entries (`encoding`, `dataKey`, `dataSha256`, `targetSha256`, `baseBlobOid`, `baseSha256`, `mode`), `deleted`, `symlinks`, `notPreserved`, and flat `blobs` reference list.
- `heads/<chainId>.json`: fenced chain head `{ version: 1, generation, writerId, snapshotId, manifestKey, manifestSha256, baseFingerprint, updatedAt }`, updated strictly via conditional compare-and-swap.

The save and restore hot path uses **only** get-by-key, head-by-key, conditional create (`If-None-Match: *`), metadata re-stamp, and conditional head update (`If-Match`) — zero `list` or `delete` calls, so prefix-scoped read/create/write credentials (`sp=rcw`) work directly.

Run `atomic snapshots collect [--dry-run] [--grace <seconds>]` from an identity with list and delete permissions to sweep unreferenced data objects older than the grace period (default 3600 seconds). See [Cloud snapshot storage](/worktree-snapshots/cloud-storage) for full storage details.
