---
title: "Worktree snapshots reference"
sidebarTitle: "Reference"
description: "SDK functions, mount-helper protocol, AgentSession handle, RPC commands and events, SnapshotError codes, manifest layout, and garbage collection."
---

Use this reference in these cases:

- You integrate the disk-image worktree snapshots of Atomic from the TypeScript SDK (`@bastani/atomic`).
- You drive a session over RPC.
- You operate a host with a privileged mount helper. The `atomic snapshots host` commands are on [Host integration](/worktree-snapshots/host-integration).

For a plain-language introduction and day-to-day CLI workflows, see [Save and restore worktree snapshots](/worktree-snapshots). For cloud storage setup and credentials, see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).

## Effective-on gate and provenance

Across the SDK, RPC, CLI, environment variables, and `settings.json`, worktree snapshots use one switch name: `on`. It is `snapshots.on` in `settings.json`, `snapshots: { on: true }` in the SDK, `set_snapshots { on }` in RPC, and `on` in status and `get_state.snapshots` JSON.

- `on` records if snapshots were requested on.
- `active` records if snapshots are effectively on. It is `true` only when `on` is `true`, and valid `snapshots.storage` is configured.

Atomic ignores a leftover 0.10.x `snapshots.enabled` key in `settings.json`. That key never counts as requested. If you give `enabled` to the SDK options or to RPC `set_snapshots`, Atomic refuses it with a typed error that tells you to use `on`.

When `active` is `false`, Atomic writes no snapshot data. Atomic shows one plain notice with `configError: { code, message }`. The notice names the surface that requested snapshots and its fix. The session then continues as usual.

Every provenance field on `SnapshotStatusReport` (`source`, `storageSource`, `baseStorageSource`, `chainSource`, `imageSizeBytesSource`, `maxDiffBytesSource`, `chunkSizeBytesSource`, `compressionSource`, `keepGenerationsSource`) and `get_state.snapshots` (`source`, `storageSource`, `chainSource`) uses one lowercase enum: `"rpc"`, `"sdk"`, `"cli"`, `"env"`, `"project"`, `"global"`, or `"default"`.

## CLI, SDK, and RPC surface mapping

Every worktree snapshot operation is exposed consistently across the CLI, TypeScript SDK, and RPC mode. The following table maps equivalent commands across surfaces:

| Operation | CLI (`atomic snapshots ...`) | TypeScript SDK (`@bastani/atomic`) | RPC command |
| --- | --- | --- | --- |
| Turn on/off or update config | `on`, `off`, `storage` | `createAgentSession({ snapshots })` | `set_snapshots` |
| Inspect requested and effective status | `status [--check] [--snapshots \| --no-snapshots]` | `snapshotStatus` / `session.snapshots.status()` | `get_state` (`data.snapshots`) |
| Inspect local alignment and head metadata | `head [--snapshots \| --no-snapshots]` | `snapshotHead` / `session.snapshots.head()` | `get_state` (`data.snapshots.last`) |
| Prepare a base image | `base create` | `prepareSnapshotBase` | None (host or CLI) |
| Initialize a worktree from a base | `init --base BASE_ID` | `initSnapshotWorktree` | None (host or CLI) |
| Save a quiesced snapshot | `save [--worktree DIR] [--snapshots \| --no-snapshots] [--full] [--force]` | `saveSnapshot` / `session.snapshots.save()` | `save_snapshot` |
| Restore latest or a specific generation | `restore [--snapshots \| --no-snapshots] [--generation N] [--force]` | `restoreSnapshot` | None (handled on open/resume or CLI) |
| List retained generations | `list` | `listSnapshots` | `list_snapshots` |
| Roll back to an earlier generation | `rollback --generation N [--snapshots \| --no-snapshots] [--force]` | `rollbackSnapshot` | `rollback_snapshot` |
| Restore an earlier point's files in a live session | `/tree` or `/fork` in the terminal UI | `session.snapshots.restoreFiles()`, `navigateTree(id, { restoreFiles: true })`, `fork(id, { restoreFiles: true })` | `restore_files`, `navigate_tree` or `fork` with `restoreFiles` |
| Get the saved files at a conversation entry | None (the terminal UI asks) | `session.snapshots.savedFilesAt()` | `get_saved_files` |
| Fork a stored generation or local edits | `fork (--from-chain SRC_CHAIN_ID \| --new-chain)` | `forkSnapshot` | `fork_snapshot` |
| Delete unreferenced storage objects | `cleanup [-n \| --dry-run] [--grace SECONDS] [--no-active-writers]` | None (CLI) | None (CLI) |

`head` (SDK `snapshotHead`) is the check to run before releasing a worktree or machine. It reports saved (`atomic snapshots head` exits `0`, SDK `saved: true`) only in one case. Atomic compared the worktree against what `init`, a restore, or a save last recorded on this machine, and found no change.

Every other case reports `saved: false` and exit `1`, including an uninitialized folder, a mount helper's slot, or no snapshot chain. Atomic compares what it recorded (the image file's stamp or the worktree's file listing), not file contents. `status` reports configuration and the last save, but does not check worktree files.

## Standalone SDK functions

Some hosts manage worktree disk images outside an `AgentSession`, or before they make one. Examples are the preparation of repository bases, a wake of a worktree before the first turn, or a save after a session closes. These hosts import the standalone snapshot functions from `@bastani/atomic`.

### Minimal example

The following minimal example checks effective snapshot status and saves a worktree snapshot to local `file://` storage:

```typescript
import { saveSnapshot, snapshotStatus } from "@bastani/atomic";

const snapshots = { on: true, storage: "file:///tmp/atomic-snapshots" };
const status = await snapshotStatus({ cwd: "/work/repo", snapshots });
if (status.active) {
  const report = await saveSnapshot({ cwd: "/work/repo", snapshots });
  console.log(report.saved ? report.snapshotId : report.error.code);
}
```

The following minimal example shows what removing a chain would delete, then removes it and prints the command that deletes its stored objects:

```typescript
import { removeSnapshotChain } from "@bastani/atomic";

const snapshots = { storage: "file:///tmp/atomic-snapshots" };
const preview = await removeSnapshotChain({ chain: "old-chain", snapshots, dryRun: true });
console.log(preview.generations.length, preview.reclaimableBytes);
const removed = await removeSnapshotChain({ chain: "old-chain", snapshots, expectHead: preview.head });
console.log(removed.cleanupCommand);
```

### Complete host workflow

The following example uses a host mount helper and rotating credentials. It does these steps:

1. It prepares a repository base, and initializes a worktree.
2. It saves.
3. It wakes on a new machine, with progress updates.
4. It lists generations, rolls back, and forks a chain.

```typescript
import {
  prepareSnapshotBase,
  initSnapshotWorktree,
  saveSnapshot,
  restoreSnapshot,
  rollbackSnapshot,
  forkSnapshot,
  listSnapshots,
  snapshotHead,
  snapshotStatus,
  SnapshotError,
} from "@bastani/atomic";

const snapshots = {
  on: true,
  storage: "az://ACCOUNT_NAME/snapshots/workspace-42",
  credentialFile: "/run/secrets/snapshot-sas.json",
  baseStorage: "az://ACCOUNT_NAME/snapshots/_bases",
  baseCredentialFile: "/run/secrets/base-sas.json",
  mountHelper: "/run/atomic/mount-helper.sock",
};

// Prepare a content-addressed repository base image once per repo/OS
const { base } = await prepareSnapshotBase({
  repoUrl: "https://github.com/org/repo.git",
  ref: "main",
  snapshots,
});

// Clone and mount the base into a worktree directory
await initSnapshotWorktree({
  cwd: "/work/repo",
  baseId: base.baseId,
  chain: "workspace-42",
  snapshots,
});

// Save a quiesced, chunked .bdiff snapshot and advance the chain head
const saved = await saveSnapshot({
  cwd: "/work/repo",
  chain: "workspace-42",
  reason: "release",
  snapshots,
});

// Restore on a fresh machine with progress updates
const restored = await restoreSnapshot({
  cwd: "/work/repo",
  chain: "workspace-42",
  expect: { digest: "SIGNED_DIGEST" },
  snapshots,
  onProgress: ({ phase, bytesDone, bytesTotal }) => {
    console.log(`${phase}: ${bytesDone}/${bytesTotal} bytes`);
  },
});

// List generations, roll back to generation 1, or fork to a new chain
const history = await listSnapshots({
  chain: "workspace-42",
  snapshots,
});
await rollbackSnapshot({
  cwd: "/work/repo",
  chain: "workspace-42",
  generation: 1,
  snapshots,
});
await forkSnapshot({
  fromChain: "workspace-42",
  generation: 1,
  chain: "workspace-42-experiment",
  snapshots,
});

// Inspect effective settings, provenance, and head alignment
const status = await snapshotStatus({ cwd: "/work/repo", snapshots });
const head = await snapshotHead({
  cwd: "/work/repo",
  chain: "workspace-42",
  snapshots,
});
```

Replace `ACCOUNT_NAME` with your storage account name and `SIGNED_DIGEST` with your host's expected digest payload (when using a mount helper).

A pool host running worktrees through its own mount helper uses the `atomic snapshots host` commands and the host options of the following functions. Only the CLI runs the dedicated host base steps (`host checkpoint`, `host publish`, `host release`, `host fetch`, and cache commands `host ensure`, `host seed`, and `host verify`). In the SDK, `prepareSnapshotBase` builds, publishes, and caches a repository base. `initSnapshotWorktree` and `restoreSnapshot` download and verify the base that they need. For a complete example and sleep-and-wake state, see [Host integration](/worktree-snapshots/host-integration).

The following table summarizes every standalone snapshot function exported from `@bastani/atomic` (every async function also accepts optional `snapshots?: SnapshotSdkOptions`, `agentDir?: string`, `env?: NodeJS.ProcessEnv`, and `signal?: AbortSignal`):

| Function | Key options (types and defaults) | Description | Return / error behavior |
| --- | --- | --- | --- |
| `prepareSnapshotBase(options)` | `repoUrl?: string`, `ref?: string`, `setup?: (mountPoint: string) => Promise<void> \| void`, `sourceImagePath?: string`, `envHash?: string`, `blueprintHash?: string`, `rebuild?: boolean` (default `false`), `imageSizeBytes?: number` (default `20 GiB`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotBaseProgress) => void` | Creates (or packages `sourceImagePath`), compresses as a compact no-base `.bdiff`, uploads, and caches a prepared repository base image (max virtual size 1 TiB, `1099511627776` bytes). Reuses matching source records or byte-identical stored bases unless `rebuild: true` is passed. See [Base preparation and reuse](#base-preparation-and-reuse). | Returns `PrepareSnapshotBaseResult`: `{ base: SnapshotBaseSummary, localBasePath, reused, replacedBaseId? }` (`base` holds `{ baseId, os, arch, imageFormat, imageBytes, rawSha256, repoUrl?, commit?, createdAt }`). Pass `base.baseId` to `initSnapshotWorktree` and `{ baseId, rawSha256 }` as `expectBase`. Throws `SnapshotError` (`image-too-large` over 1 TiB, or storage, privilege, or corrupt-record errors). |
| `initSnapshotWorktree(options)` | `cwd: string`, `baseId: string`, `chain?: string`, `imagePath?: string`, `force?: boolean` (default `false`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotRestoreProgress) => void`, `expect?: unknown`, `expectGeneration?: 0`, `headMustBe?: 0`, `expectBase?: ExpectedSnapshotBase` | Reflink-clones a verified prepared base into `imageDir`, mounts it at `cwd`, and writes the local chain marker at generation `0`. | Returns `{ chain, base: SnapshotBaseSummary, imagePath, mountPoint, usedReflink, baseCacheHit }`, where `baseCacheHit` is `true` when the base was already in the local cache. Throws `SnapshotError` on failure. |
| `saveSnapshot(options)` | `cwd: string`, `chain?: string`, `newChain?: boolean` (default `false`), `full?: boolean` (default `false`), `reason?: "turn-end" \| "release" \| "manual"` (default `"manual"`), `imagePath?: string`, `baseImagePath?: string`, `baseId?: string`, `keepMounted?: boolean` (default `true` for turn-end/manual, `false` for release), `verifyTarget?: boolean` (default `false`), `force?: boolean` (default `false`), `mountController?: SnapshotMountController`, `turn?: string`, `helperBaseId?: string`, `headMustBe?: number`, `scanSecretsFile?: string`, `onEvent?: (event: SnapshotSaveEvent) => void` | Quiesces the workspace image, computes one `.bdiff` layer against the prior save copy (or against the base on a new stack, `full: true`, Windows, or with a mount helper or `mountController`), uploads chunks, re-stamps reused objects, and advances the fenced chain head (`G` to `G + 1`). See [Save behavior (`full` and `force`)](#save-behavior-full-and-force). | Returns `SnapshotSaveReport` (`saved: true` or `{ saved: false, error: SnapshotError }`) instead of throwing on configuration, conflict, or storage errors. |
| `restoreSnapshot(options)` | `cwd: string`, `chain?: string`, `generation?: number`, `snapshotId?: string`, `into?: string`, `imagePath?: string`, `expect?: unknown`, `verifyBase?: boolean` (default `false`), `force?: boolean` (default `false`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotRestoreProgress) => void`, `expectGeneration?: number`, `headMustBe?: number`, `skipUnacknowledged?: boolean` (default `false`), `expectBase?: ExpectedSnapshotBase` | Verifies OS and format match, ensures the cached base, reassembles chunks, applies onto a writable (`0600`) image, and mounts. Claim-free on the latest head; pass `generation` or `snapshotId` to roll back (mounts first, then publishes `head + 1`). Pass `force: true` to overwrite an existing local image with unsaved edits. | Returns `SnapshotRestoreReport` (`restored`, `current`, `none`, or `conversation-only` with `why`: `"snapshots-off"`, `"older-format"`, `"no-storage"`, `"os-mismatch"`, `"kept"`, or `"error"`). `current` carries `mountedAgain: { unsavedChanges }` when an unmounted worktree image was remounted with its changes kept. |
| `rollbackSnapshot(options)` | `cwd: string`, exactly one of `generation?: number` or `snapshotId?: string` (both, neither, or wrong type throws `invalid-setting`), `chain?: string`, `into?: string`, `imagePath?: string`, `expect?: unknown`, `verifyBase?: boolean` (default `false`), `force?: boolean` (default `false`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotRestoreProgress) => void`, `expectGeneration?: number`, `headMustBe?: number`, `expectBase?: ExpectedSnapshotBase` | Convenience wrapper for `restoreSnapshot` targeting one generation, named by `generation` or `snapshotId`, with optional `force: true`. | Returns `SnapshotRestoreReport`. |
| `forkSnapshot(options)` | `fromChain?: string`, `generation?: number`, `snapshotId?: string`, `newChain?: boolean` (default `false`), `fromSnapshots?: SnapshotSdkOptions`, `chain?: string` (mints `chain-HEX` when omitted), `cwd?: string`, `into?: string`, `imagePath?: string`, `baseImagePath?: string`, `expect?: unknown`, `verifyBase?: boolean` (default `false`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotRestoreProgress) => void` | Creates generation 1 of a target chain either from a stored generation (`fromChain`, optional `fromSnapshots` for cross-prefix forks, copying base and chunks before publishing) or from this worktree's current local image (`newChain: true`). Refuses if the target chain already has a live head. | Returns `ForkSnapshotReport`. Throws `SnapshotError` (`chain-conflict` if target exists) on failure. If the chain publishes and only placing files in `cwd` or `into` fails, the error keeps that code and names the new chain and `atomic snapshots restore` command. |
| `removeSnapshotChain(options)` | `chain: string`, `cwd?: string`, `dryRun?: boolean` (default `false`), `force?: boolean` (default `false`), `noActiveWriters?: boolean` (default `false`), `expectHead?: { generation, snapshotId } \| null`, `snapshots?: SnapshotSdkOptions`, `agentDir?: string`, `env?: Record<string, string \| undefined>`, `signal?: AbortSignal` | Deletes a chain's head (fenced against concurrent saves) and its manifests from snapshot storage without deleting data objects; follow with `atomic snapshots cleanup`. See [Chain removal (`removeSnapshotChain`)](#chain-removal-removesnapshotchain). | Returns `RemoveSnapshotChainReport` (`chain`, `storage`, `removed`, `dryRun`, `head`, `generations`, `manifestKeys`, `reclaimableBytes`, `keptLayers`, `worktreeChain`, `cleanupCommand`). Throws `SnapshotError` (`no-chain`, `busy`, `chain-conflict`, `request-rejected`). |
| `listSnapshots(options)` | `cwd?: string`, `chain?: string` | Reads the chain head and its manifest generation history without modifying storage. | Returns `{ chain: string, head?: SnapshotHeadSummary, generations: readonly SnapshotGenerationRecord[] }`. Throws `SnapshotError` on storage or config errors. |
| `snapshotHead(options)` | `cwd: string`, `chain?: string`, `imagePath?: string` | Checks whether the local worktree matches the store head and returns head metadata (including opaque `attestation`) without uploading. See [Head checks (`snapshotHead`)](#head-checks-snapshothead). | Returns `SnapshotHeadReport` (never throws on `snapshots-off` or missing storage). |
| `snapshotStatus(options)` | `cwd?: string` | Resolves requested (`on`) and effective (`active`) snapshot state, storage URLs, `availableEngine`, probed `fsType`, size limits, compression, turn-end support, behind-head warning, removed pre-0.11 notices, `configError`, and last snapshot. | Returns `SnapshotStatusReport`. |

#### Base preparation and reuse

- **Source lookup and reuse:** After checkout, `prepareSnapshotBase` checks `bases/sources/SOURCE_DIGEST.json`. A prior base can match `repoUrl`, commit, branch (or detached commit), `imageSizeBytes`, `envHash`, `blueprintHash`, OS, and arch. Then it caches and returns that base, and does not hash or upload. This is disabled under client-side encryption, or when `setup` runs without `blueprintHash`. Byte-identical images also reuse their `bases/BASE_ID.json` record.
- **`rebuild` and progress:** `rebuild: true` builds a new base, and replaces the source record, so that later calls return it. `replacedBaseId` names the earlier base, unless a concurrent call recorded a different base first. Existing worktrees keep the earlier base. `rebuild` throws `invalid-setting` without `repoUrl`, with `sourceImagePath`, or with `setup` and no `blueprintHash`. `onProgress` gets `{ phase, bytes?, baseId? }` across these phases: `"copying-image"`, `"creating-image"`, `"checking-out"`, `"running-setup"`, `"reusing"`, `"hashing"`, `"packing"`, `"uploading"`, and `"caching"`.

#### Save behavior (`full` and `force`)

- **Detaching and `force`:** A manual save where the image folder lacks quick reflink copies (such as ext4) detaches, saves, and remounts. On busy Windows (without VSS) or non-APFS macOS volumes, `force: true` detaches anyway. Open handles break, and writes fail. Copy-based saves (APFS clones, Windows shadow copies) stay mounted. A release save (`reason: "release"` without `keepMounted: true`) still detaches afterward if mounted, and `force` applies to that detach (`force` has no effect on Linux).
- **`full: true`:** Stores all changes since the base as one diff, and does not stack a layer. It resets the layer stack, also if nothing changed since the last save. As a result, `cleanup` can drop older generations that hold deleted data. See [How saves stack](/worktree-snapshots#how-saves-stack).

  It erases nothing itself. Deleted blocks stay until the file system trims free space. Other kept generations and chains keep their copies.

#### Chain removal (`removeSnapshotChain`)

- **Fenced deletion:** Deletes the head only while it still matches the head read, and `expectHead`, or no head for `null`. Then it deletes all manifests for `chain` stored before the head read. After an interrupted removal, run it again with `noActiveWriters: true` to clear remaining headless manifests. Without it, Atomic refuses with `request-rejected`, because a first save writes its manifest before its head. `collectSnapshotStoreGarbage` (`atomic snapshots cleanup`) later deletes unreferenced data objects. `dryRun: true` reports what would be removed without deleting.
- **Active worktrees (`worktreeChain`) and `signal`:** With `force: true`, it removes chains whose `worktreeChain` has one of these values:
  - `"yes"`: the `cwd` worktree saves to this chain in this storage, or the generation of its legacy marker appears in this chain. Its next save starts at generation 1.
  - `"unknown"`: the marker names the chain, but Atomic cannot confirm the storage. The marker stays untouched. If the next save gets `head-missing`, `saveSnapshot({ newChain: true })` starts again.

  `keptLayers` lists the `{ rawBdiffSha256, storedBytes, keptBy: [{ chain, generation, snapshotId }] }` that Atomic keeps for other chains. `reclaimableBytes` does not count them. An abort of `signal` before head deletion removes nothing, and rejects. After head deletion starts, the removal finishes.

#### Head checks (`snapshotHead`)

- **Saved vs. unverified:** A worktree counts as saved when no file changed since the last save or restore. Atomic must be able to confirm this from its recorded stamp or file listing.
- **Out-of-band unmount and mount helpers:**
  - A mounted-save worktree can be unmounted outside a release save: `umount`, detach, restart, or crash. The unmount moves the image stamp. Then `snapshotHead` returns `saved: false`, `omitted: [{ reason: "unverified", message }]`, and `changedPaths: []`. Behind-head worktrees report unsaved without omission. Replaced backing files can report changed paths.
  - In the slot of a mount helper (no file record), `snapshotHead` returns `saved: false` with `"unverified"` when local state matches head or is absent. When the worktree is behind head, it reports unsaved without omission.

### SDK options and behaviors

- **Configuration (`SnapshotSdkOptions`):** Accepts these fields. `enabled` fails with `invalid-setting`.
  - `on`, `storage`, `baseStorage`, `chain`, `imageSizeBytes`, `maxDiffBytes`, `chunkSizeBytes`, `compression`, `keepGenerations`, and `baseCacheDir`.
  - `imageDir`, `mountHelper`, `mountHelperImageDir`, `mountHelperSlotDir`, `cacheDir`, `cacheMaxBytes`, `azure`, `s3`, `gcs`, `tuning`, `credentialFile`, `credential`, `baseCredentialFile`, `baseCredential`, and `mountController`.
  - `encryption`, with a 32-byte `Uint8Array` `key`. Misconfigured encryption fails with `invalid-setting`, and never writes plaintext.
  - `baseEncryption`: separate key bytes or `keyFile` for `baseStorage` when it is different from `storage`. It has no settings-file equivalent.
- **Chain identity (`chain`):** Explicit configuration (`rpc > sdk > cli > env > project > global`) wins over defaults and markers. In an `AgentSession`, the default chain is `IMAGE_DIR/WORKTREE_ID/chain.json` when it is present. If not, it is `sessionId`. RPC `get_state`, `list_snapshots`, `rollback_snapshot`, and `fork_snapshot` without `fromChain`/`newChain` use the chain of the worktree only when it was recorded with the active storage.
- **Layer filtering and standalone defaults:** An RPC command's `chain` belongs to the `rpc` layer (`ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` filters `rpc` and `sdk` independently). Standalone `saveSnapshot` reuses `IMAGE_DIR/WORKTREE_ID/chain.json` or mints `chain-HEX` on the first save; standalone `restoreSnapshot` or `snapshotHead` in an uninitialized directory without a chain returns `no-chain`.

#### Save report (`SnapshotSaveReport`)

- **Engine fallback and forced detach:** `fallbackReason` names any engine downgrade (for example `metadata-only` to `content`). Optional `forcedWhileInUse` (`"name (pid N)"[]`) lists cut-off programs in these cases:
  - `--force`/`force: true` detached a busy Windows or macOS worktree.
  - A session-end or file-restore save detached while only Atomic and its ancestor processes, such as the shell, had `cwd` there.
- **Unprotected Windows folder:** `unprotectedFolder` (`{ folder, reason }`) reports the first time that a Windows worktree folder would not block new files while it is detached. Causes are an earlier Allow rule, an `icacls` failure, or a link/file/other volume at the folder.
  - The save saves the entries that it can move out next to the worktree.
  - Entries that it cannot move stay hidden under the remount (`writtenWhileDetached`).
  - Neither goes into the worktree until you move it there.
- **Unchanged mounted worktrees:** A save of a mounted worktree with no file changes returns `unchanged: true`, with zero bytes uploaded and the same generation. After a save is recorded, it does not pause the worktree. On Linux, an idle save immediately after a walk-free wake pauses the worktree briefly, to check the image against its pre-mount copy.
- **Release saves on macOS and Windows:** A release save (`reason: "release"` without `keepMounted: true`) detaches. If files look unchanged, it checks them on a private read-only attach of the detached image.
  - Matching files return `unchanged: true`.
  - Changed files, or a refused attach, diff and upload normally.
  - A different program that holds the image, or an unconfirmed detach, fails with `busy`. The worktree stays detached. Atomic shows inspection, detach, and `atomic snapshots restore` commands.

  Releases through an SDK `mountController` or mount helper always save in full; Linux releases save as usual.
- **What counts as changed:** File writes, creates, deletes, renames, or mode/owner/link changes count; reads, pause/detach/mount bookkeeping, and top-level OS volume folders (`System Volume Information`, `$RECYCLE.BIN`, `.fseventsd`, `.Spotlight-V100`, `.Trashes`, `.TemporaryItems`) do not.
- **Recorded file lists:**
  - Built-in macOS and Windows mounts read the list from a private read-only attach of the saved/restored image. They do this before `init`/restore mounts, and after detaching-save diffs. Release saves record immediately before detach.
  - On Linux, the own mount of Atomic can be on a reflink file system (XFS with `reflink=1` or btrfs). There, a save that keeps a sealed checkpoint copy also skips the walk of the worktree files. It checks the image against that kept copy by extent maps.
  - Non-reflink Linux file systems, SDK `mountController` mounts, and copy-based saves read from the mounted worktree immediately after they fix content. Copy-based saves are macOS APFS clones, Windows shadow copies, or ReFS/Dev Drive block clones. A write made while the clock moved back and forward again can appear older.
  - Mount-helper slots record none.
  - If an entry changed in 100 ms of capture, Atomic does not record the full list. It does not compare a list from before a backward clock jump. The next save then runs in full.
- **Disk space warnings:**
  - `lowDiskSpace` (`{ dir, freeBytes, neededBytes, loopFile? }`) fires when free space on the disk of the image, or the loop-file backing disk, decreases below potential image growth plus `1 GiB`. `AgentSession` attaches `notice` on `snapshot_saved` one time for each session.
  - `noRoomForSaveCopy` (`{ dir, freeBytes, neededBytes, loopFile?, copyBytes }`) fires on non-cloning folders when there is no space to keep a diff copy. It warns that the next save stores the full worktree diff against the base.
- **Files written while detached:** `writtenWhileDetached` (`{ keptIn?: { folder, entries }, leftUnderMount?: { folder, entries } }`) records stray writes made while detached. `keptIn` is a private sibling folder that holds entries moved out. `leftUnderMount` lists entries that the save could not move out, which stay hidden under the remount until it is unmounted. None of these entries enters the worktree or future saves until you move them there. On Linux, `unchecked` (`{ folder, reason }`) reports when the underlying folder could not be checked before remounting. Session-end saves include these facts in `notice`.

#### Dirty-image protection (`force`)

By default, a restore or rollback refuses with `chain-conflict` in two cases. The first case is an existing local image with unsaved edits, also same-second or metadata-only writes. The second case is an unowned target.

- Automatic session open keeps local edits with `why: "kept"`.
- Explicit calls suggest `atomic snapshots fork --new-chain` or `--force`.
- `conflict: "head-advanced"` appears only when the store head advanced.

File timestamps never authorize an overwrite or delete of an image without `force`:

- **Atomic's own mount on Linux (comparison):** Compares extent maps (`FIEMAP`) against the checkpoint copy bound to the local marker generation:
  - After a save, this is the idle checkpoint copy.
  - After a wake on a reflink file system, this is the verified pre-mount parent clone. Atomic skips a full file walk. Under a limited freeze, it verifies unchanged state: only `sb_fdblocks`, `sb_crc`, `sb_lsn`, and the internal log of XFS differ.
- **Atomic's own mount on Linux (outcomes):**
  - When the image is unchanged, the replace continues without `--force`. Atomic checks again before it unmounts. After it unmounts, it verifies three conditions:
    - No loop device holds the image.
    - The XFS journal is clean.
    - No blocks changed outside the superblock fields and the internal log.

    Atomic checks an already-detached image again directly against the idle checkpoint, with zero differing blocks.
  - Differing blocks outside those fields refuse as dirty. Causes are user writes, dirty-log recovery, or open-unlinked inode cleanup.
  - A missing verified checkpoint reference refuses with `chain-conflict`, and names save, fork, and `--force`. Causes are a non-reflink file system or a missing binding.
  - If a rollback's head compare-and-swap fails after mounting, both images and `restore.json` stay on disk and are named in the error.
- **Atomic's own mount on macOS and Windows:** Only the image's files decide (the mounted file list, or a read-only attach for a detached image). Interrupted-restore recovery checks that the image is detached first (refusing even with `--force` while attached or unknown) and keeps both images and `restore.json` until `--force`.
- **An image your SDK `mountController` owns:**
  - Mounted worktrees compare recorded live file lists.
  - Detached images compare `imageDigest`. Atomic records it when restore places an image before mount, and when a save detaches to diff. It never records it on mounted checkpoint diffs. Recovery also checks installed file identity.
  - Without a listing or digest, an explicit restore or rollback refuses with `chain-conflict`. It first remounts a detached worktree, so that `save` or `fork --new-chain` can keep it. Recovery keeps both images. Automatic session open keeps the worktree unchanged.
- **A worktree in a mount helper's slot:** Atomic keeps no file record, and the helper can copy files. For this reason, an explicit restore or rollback into a slot that this machine initialized refuses with `chain-conflict` before it calls the helper. This is also true after an interrupted first restore. Session open keeps it (`why: "kept"`). With `--force`, interrupted-restore recovery deletes the placed replacement only when `image-digest` and installed file identity both match. If not, it keeps both images.
- **`force` and image `mtime`:** Pass `force: true` (`--force` on CLI) to discard unsaved edits. While the save pauses the worktree, Atomic sets the backing image `mtime` 10 seconds in the past, so that same-second writes advance it. Do not make external tools depend on image `mtime`.

#### Secret scan, verification, and fencing options

- **Raw unmounted image saves (`imagePath` without a mount controller):** Atomic pauses nothing; ensure nothing writes to the image during save. Atomic checks file stat metadata before and after diffing and fails with `changed-during-save` if it changed.
- **Target verification (`verifyTarget`):** Pass `verifyTarget: true` on `saveSnapshot` to record the quiesced image's full SHA-256 (`diff.targetRawSha256`) in the manifest so restores detect silent corruption loudly.
- **Secret scan before upload (`scanSecretsFile`):** Give a `{"values": ["..."]}` file on `saveSnapshot` (`atomic snapshots host save --scan-secrets-file PATH`). On Linux/macOS, it must be a regular file with mode `0600`, owned by the caller, and not a link. On Windows, it must be a regular file. These problems refuse with `invalid-setting` before Atomic pauses anything:
  - Invalid files.
  - Values under 8 bytes in a scanned form. Non-ASCII can be shorter in UTF-16 than in UTF-8.
  - Lone surrogate halves.

  List whole random credentials (16+ bytes recommended) and separate entries for other encodings such as URL-encoding.
- **Secret scan matching and remediation:**
  - Scans all uploaded ranges from the diffed point-in-time copy in one pass, across `min(8, max(1, cores - 1))` below-normal-priority threads. The ranges are the changed ranges, and merged nearby gaps. Each range is wider on both sides by the max encoded length plus four base64 chars.
  - Matches UTF-8, UTF-16LE, UTF-16BE, upper/lower UTF-8 hex, and unsplit base64/base64url of those three encodings, at all byte offsets. It counts adjacent 4-char boundary overlap.
  - Refuses with `secret-in-diff`, and uploads nothing. The error names the index, encoding, and byte offset, never the value.
  - Deleted files stay in free space. Overwrite them in place, or trim free space. Then save again.
- **Checkpoint event (`onEvent`):** `saveSnapshot` calls `onEvent({ type: "checkpoint-captured", generation, attestation? })` after the point-in-time copy exists and before diffing or uploading (`atomic snapshots host save --json-events` prints that line then `{"type":"result", ...}`).
- **Expected head (`headMustBe`, `skipUnacknowledged`, `expectGeneration`):** `headMustBe: N` (`0` = no head) on `restoreSnapshot`, `rollbackSnapshot`, `initSnapshotWorktree`, or `saveSnapshot` refuses with `chain-conflict` (`headGeneration`, `expectedGeneration`) before it mounts, checkpoints, or writes. On save, the head update uses the same fence. As a result, it publishes `N + 1` or nothing. With `headMustBe`, `restoreSnapshot` requires `skipUnacknowledged: true` to publish an older generation (`rollbackSnapshot` publishes without it). `expectGeneration: N` checks the generation against the helper's signed record (`initSnapshotWorktree` accepts only `0` for both).
- **Expected base (`expectBase`) and record (`expect`):** `expectBase: { baseId, rawSha256, compactSha256? }` refuses with `wrong-base` before making any image unless the base record matches. `expect` forwards to `mount` / helper `attach` (with a mount helper, must be valid JSON or fails with `invalid-setting` before contacting the helper).
- **Stopping a run (`signal`):** `saveSnapshot`, `restoreSnapshot`, `rollbackSnapshot`, `forkSnapshot`, and `initSnapshotWorktree` accept an `AbortSignal`. Aborting releases any held checkpoint and reports or throws `aborted` (CLI `SIGTERM`/`SIGINT` exits `143`/`130`; a second signal exits within seconds without waiting). An already-committed head update stays (`atomic snapshots head` shows it).
- **Upgraded 0.10.x sessions:** Opening a session with pre-0.11.0 `worktree_snapshot` entries (or `atomic.snapshot.removed` tombstones) and no 0.11 chain head reports `{ status: "conversation-only", why: "older-format" }` in `createAgentSession` (standalone `restoreSnapshot` reports `{ status: "none" }`).

## Mount controller and mount-helper protocol

By default, Atomic uses its built-in OS mount controller (Linux `mount` and `fsfreeze`, Windows `diskpart` and `Mount-DiskImage`, macOS `hdiutil`). Hosts running Atomic unprivileged can supply either an in-process SDK `SnapshotMountController` or an out-of-process privileged service through `snapshots.mountHelper` (`ATOMIC_SNAPSHOTS_MOUNT_HELPER` or `--mount-helper PATH`).

### In-process `SnapshotMountController`

Implement `SnapshotMountController` to override OS image creation, mounting, and quiescing:

- `mount({ imagePath, mountPoint, format, chain?, expect?, generation?, signal? })`: Attaches and mounts the disk image. Forward opaque `expect` to verify host-signed digests before attach. With `expect`, `generation` is the generation the record names, and a mount helper keeps `chain` with the attach.
- `unmount({ imagePath, mountPoint, format, chain?, force?, forceWhenOnlyHeldBy?, signal? })`: Detaches and unmounts the disk image (optionally returning `{ forcedWhileInUse?: string[] }` when `force: true` cut off open programs).
  - **`forceWhenOnlyHeldBy`:** Lists PIDs that can hold the worktree busy without blocking detach. Atomic uses it only on session-end saves, for Atomic, its ancestor shell/launchers, and its children. Custom controllers can ignore it. On Windows, built-in checks re-read ancestor processes and verify process start times to guard against PID reuse.
  - **Release-save safety:** On release saves (`reason: "release"` or `keepMounted: false`), the diff, size check, upload, or head update can fail after the detach. Then Atomic remounts the worktree with edits intact. With a `checkpoint` controller, Atomic detaches only after the new head is stored.
- `checkpoint?({ imagePath, mountPoint, format, chain, generation, baseId, signal? })`: Atomically freezes, clones `imagePath` to a read-only copy, thaws immediately, and returns `{ fd?, clonePath?, handle?, attestation? }`. Enables turn-end snapshots on all OSes. Atomic diffs from `fd` (Unix) or `clonePath` (Windows), and does not hold a freeze across diffing or uploads. It records opaque `attestation` verbatim. When `attestation` is returned, every save publishes a new generation even with zero changes (reusing all stored chunks).
- `release?({ fd?, handle?, signal? })`: Cleans up the checkpoint clone after diffing finishes.
- `checkImage?({ path?, fd?, imagePath, format, signal? })`: Checks the file system in the copy that a save will diff: the `checkpoint` copy, a frozen clone, or a detached image. It throws to refuse the save. As a result, nothing is published from a damaged file system.

  The built-in Linux controller has no such check. It takes all copies that it saves while the worktree is frozen with `fsfreeze`, or after it is unmounted. XFS replays the log of a frozen copy when the restored image is next mounted.
- `freeze?`, `thaw?`, `createImage?`, `isMounted?`, `mountedImagePath?`: Optional fallback and inspection hooks when `checkpoint` is not implemented (`mountedImagePath(mountPoint)` returns the backing image path or device, or `undefined`). Controllers with only `freeze`/`thaw` still require reflink quick copies. Implement `isMounted` in a detaching controller. `mountedImagePath` does not replace it. Without `isMounted` or `mountedImagePath`, Atomic cannot confirm mount state at session end. Then it skips user extension shutdown hooks, with a notice.
- `attachedDevices?(imagePath)`: Returns the devices that the image is attached as, also when no folder shows its volume. Returns an empty list when it is not attached. Throws when it cannot tell. The built-in controllers read the loop devices' backing files on Linux (`/dev/loop5`), `hdiutil info` on macOS (`/dev/disk5`), and `Get-DiskImage` on Windows. `atomic snapshots status --check` and `on` ask it before they delete their test image. As a result, they do not delete an image that a failed mount left attached.
- `prepareMountPoint?(mountPoint)`: Makes the folder ready to mount at. Without it, Atomic creates the folder. The built-in Windows controller also removes a mount point whose volume is gone, which a crash or power cut leaves behind.
- `verifyMountIdentity?(context)`: Called before a save detaches the image. Throws `mount-mismatch` when the folder shows another image's volume. The built-in Windows controller implements it.
- `imageDigest?({ imagePath, mountPoint, signal? })` (experimental): Returns a digest of every byte of the image your controller owns, as it is now, or `undefined` when you cannot tell. Atomic asks for one immediately after a save detaches the image to diff it, and immediately after a restore places an image. It asks again before it replaces or deletes that image. Without it, a restore or rollback over an existing image refuses unless forced. A digest must meet these rules, because a matching one lets Atomic replace or delete the image:
  - **Collision-resistant:** Hash the whole image with a hash such as SHA-256, so two images get the same digest only when they hold the same bytes. A value that different contents can share (a size, a time, a sample of blocks) can lose unsaved changes.
  - **Compared as exact strings:** Atomic never parses a digest and only compares two values your controller returned for the same image, so keep one algorithm and one encoding.
  - **Of exactly that image, detached:** Return `undefined`, unless the digest covers the image at `imagePath` as it is now. Nothing must write to it while you read it, for example while it is attached. A digest your host keeps must be dropped after the image is attached again.

  The following example is a controller whose images change only while mounted. It reads all bytes on each call. For this reason, in a real host, return a digest that you already keep. After a restart, ask the OS if the image is attached:

  ```ts
  import { createHash } from "node:crypto";
  import { createReadStream } from "node:fs";
  import type { SnapshotMountController } from "@bastani/atomic";

  const mounted = new Set<string>();

  const controller: SnapshotMountController = {
    async mount({ imagePath }) {
      /* attach and mount the image */
      mounted.add(imagePath);
    },
    async unmount({ imagePath }) {
      /* unmount and detach the image */
      mounted.delete(imagePath);
    },
    async imageDigest({ imagePath }) {
      if (mounted.has(imagePath)) return undefined;
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(imagePath)) hash.update(chunk);
      return hash.digest("hex");
    },
  };
  ```

### Out-of-process `snapshots.mountHelper`

`snapshots.mountHelper` can be a Unix domain socket path (Linux and macOS), or a Windows named pipe path. Then Atomic sends one newline-delimited JSON request for each connection, and reads one JSON response. On Unix, it can also get an optional `SCM_RIGHTS` read-only file descriptor with `MSG_CMSG_CLOEXEC`.

Atomic sends the helper only IDs, never paths, using these layout and transport rules:

- **Identifiers and folders:** Images live at `IMAGE_ID.img` inside `snapshots.mountHelperImageDir` (defaulting to `SLOT.img` without `imagePath`), and worktrees mount at `SLOT.root` inside `snapshots.mountHelperSlotDir`. Each ID and chain name must be 1 to 63 lowercase letters, digits, or dashes, and must not start with a dash. If not, Atomic refuses with `invalid-setting` before it connects. Atomic never creates, lists, walks, or resolves links inside a slot folder and keys local state by slot name.
- **Checkpoints and restores:**
  - On Linux and macOS, the `checkpoint` response of a save must give a read-only `fd`. Atomic releases and refuses a `clonePath`-only answer with `io`. As a result, Atomic never reads a path that could change. Only Windows helpers use `clonePath`.
  - A helper can attach a copy, not `IMAGE_ID.img` in place. For this reason, restores rebuild from storage, unless local state confirms that the file already holds the head.

The following table lists the JSON-line requests and responses for `snapshots.mountHelper`:

| Request `op` | Request fields | Response fields |
| --- | --- | --- |
| `attach` | `imageId`, `slot`; with an expected record, also `generation`, `record` (the `expect` value), and `chain` | `{ "ok": true }` |
| `detach` | `imageId` | `{ "ok": true }` |
| `checkpoint` | A save: `imageId`, `generation` (the one the save publishes), `baseId` (`helperBaseId` when given, else Atomic's base ID), `chain`, `turn?`. A base: `imageId` | `{ "ok": true, "handle"?, "attestation"?, "position"?, "clonePath"? }` (and an `SCM_RIGHTS` read-only `fd` on Unix) |
| `open` | `handle` | As `checkpoint`: the kept copy's read-only `fd` |
| `release` | `handle` | `{ "ok": true }` |
| `image-digest` | `imageId` | `{ "ok": true, "digest": DIGEST }`, by the same rules as the controller's `imageDigest`; answer with an error (such as `attached`) when you cannot tell |

A mount helper usually runs with privileges that the account of the agent does not have. As a result, the IDs in a request name an image and a slot, but they authorize nothing.

Before the helper attaches, detaches, checkpoints, or reads an image, it checks these items:

- Who connected: the peer credentials of the socket, or the account of the pipe client.
- That it manages the image and slot for that account.

It answers all other requests with an error such as `access-denied`. As a result, an `image-digest` request cannot make the helper read an image that it does not manage for the caller.

Error responses return `{ "ok": false, "code": ERROR_CODE, "message": MESSAGE }`. Atomic maps helper error codes as follows (any other code becomes `io` with the helper's message):

- `privileges`, `permission-denied`, `access-denied` -> `privileges`
- `digest-mismatch`, `corrupt`, `dirty-log` -> `corrupt`
- `not-mounted`, `not-found`, `not-attached` -> `not-mounted` (counted as done on `detach` and `host release`)
- `not-adopted` -> `wrong-base`; `bad-generation` -> `chain-conflict`
- `enospc` -> `image-too-large`; `image-too-large` -> `image-over-limit`
- `checkpoint-timeout`, `busy`, `attached` -> `busy` (retryable)

A Windows host can attach worktree images through a mount helper that runs as a different account, such as `SYSTEM`, while Atomic runs unprivileged. Then, before the attach, give the agent account Modify on the image file. Windows applies the ACL of the image file to the attached VHDX. Inside Atomic, Git trusts the worktree automatically through `GIT_CONFIG_COUNT` / `safe.directory`; external `git` calls need `git config --global --add safe.directory WORKTREE_DIR`.

## `AgentSession` integration

The following methods and options integrate snapshots into a live `AgentSession`:

- **`createAgentSession({ snapshots, ... })`:** Accepts `SnapshotSdkOptions` (including `credential` / `baseCredential` callbacks and `mountController`) and returns `{ session, ..., snapshotRestore }`. Missing or invalid snapshot storage never rejects `createAgentSession`; it reports a `conversation-only` restore outcome and emits one plain notice so the session stays usable.
- **`session.snapshots.save({ reason?, stopBackgroundWork?, newChain?, full?, signal? })`:** Refuses with `busy` while a turn streams. Optionally, it first stops background subagents and shells (`stopBackgroundWork: true`). It uploads durably, and appends a small `custom` `"atomic.snapshot"` pointer to the session. It emits `snapshot_saved` or `snapshot_save_failed`.
- **`session.snapshots.status()` and `session.snapshots.head({ signal? })`:** Inspect requested (`on`) and effective (`active`) snapshot settings and head alignment for the live session. Without a checkpoint copy to compare extent maps against, `head` is a quick status read that trusts the times of the image file. As a result, after a write made while the system clock was set back, it can still report `saved: true`. Do not skip a save because of it. `session.snapshots.save()` and `session.close({ snapshots: "save" })` compare the worktree content themselves.
- **`session.snapshots.savedFilesAt(entryId)`:** Gets the saved version of the files at a conversation entry. This is the last version saved while the conversation was at the point where a move to that entry lands. For a prompt that the person sent, it is the point before it. If there is no such version, it is the last one saved before it. Rejects when the session has no such entry.

  It returns `{ generation, snapshotId, savedAt, isCurrent }`. `isCurrent` is `true` when the worktree files were last saved as that version. It is `false` while a restore of files that stopped before it was complete is unfinished. It returns `undefined` when nothing was saved until then in this worktree.
- **`session.snapshots.restoreFiles({ generation, signal?, onProgress? })`:** Restores the files of a saved version into the mounted worktree in place. It saves the current files first, so that nothing changes if the save fails. Before that, invalid generation numbers fail with `invalid-setting`, and missing generations fail with `generation-not-found`.

  It refuses in these cases:
  - With `busy`, while a turn runs, or while a different program uses the worktree. It names `name (pid N)`, and suggests `atomic snapshots fork`.
  - With `privileges`, when a `mountController` or `snapshots.mountHelper` mounts the worktree.
  - **Return value and progress:** Returns `RestoreFilesReport`: `{ status, generation, previousGeneration, savedGeneration?, differences, programs, keptIn?, ms }`. `status` is `"restored"`, `"already-current"`, or `"restored-with-differences"`. `"restored-with-differences"` means that paths changed during or after restore. Or programs listed in `programs` as `name (pid N)` started to use the worktree during that time. Stop them, and restore again.
    - Paths changed after the pre-save stay untouched in `differences`.
    - Atomic keeps replaced files under `.atomic-restore-files-…/kept/` at their original paths (`keptIn`). When `programs` is not empty, it keeps all replaced files.
    - `previousGeneration` enables undo.

    `onProgress` receives `{ phase, entriesDone? }` (`"saving-current"`, `"downloading"`, `"restoring-files"`, `"checking"`, `"saving-result"`).
- **`session.navigateTree(targetId, { restoreFiles: true })` and `runtime.fork(entryId, { restoreFiles: true })`:** Move the conversation. If `savedFilesAt` returns a non-current version, they save current files first, and restore the files of that version. The result has `filesRestored` (`RestoreFilesReport`) or `filesRestoreError` (`{ code, message, previousGeneration? }`). The conversation moves in both cases.
  - `previousGeneration` appears when files started to change.
  - A retry with `restoreFiles: true` finishes a partial restore.
  - When you open a session after a partial restore, Atomic does not change files, and shows a `snapshot_restored` notice.

The following example offers to restore a point's files before moving to it:

```typescript
const saved = await session.snapshots.savedFilesAt(entryId);
const restoreFiles = saved !== undefined && !saved.isCurrent;
const result = await session.navigateTree(entryId, { restoreFiles });
if (result.filesRestored) {
  console.log(`Restored version ${result.filesRestored.generation}.`);
  console.log(`Undo: restore version ${result.filesRestored.previousGeneration}.`);
}
```
- **`session.close({ snapshots: "save" | "skip", signal? })`:** Stops background work, saves a final `"release"` snapshot when `snapshots: "save"`, and disposes the session.
- **Automatic turn-end capture (when it triggers):** Runs after each turn that calls a file-writing tool: `bash`, `edit`, `write`, `powershell`, or an extension tool with `writesFiles: true`. It also runs after a tool-free reply, so that it also captures external shell edits. It skips immediately after a turn that already saved in the same run. Unchanged worktrees upload nothing.
- **Automatic turn-end capture (platform availability):** Enabled only when a quick point-in-time copy is available: Linux reflink `snapshots.imageDir`, macOS APFS clone, elevated Windows with VSS on a local drive-letter NTFS/ReFS/Dev Drive, or a `mountHelper`/`mountController` implementing `checkpoint`. If not, `turnEndSupported` is `false`. Then snapshots save on sleep/close (`session.close({ snapshots: "save" })`), `/quit`, or the end of `atomic -p`. They keep the worktree mounted with `reason: "release"` and `keepMounted: true`, and report a failure one time through `snapshot_save_failed`.

## RPC commands and events

The following table lists every snapshot command and streamed event in RPC mode:

| Command or event | Wire shape | Behavior |
| --- | --- | --- |
| `set_snapshots` | `{ "type": "set_snapshots", "on"?, "storage"?, "chain"?, "credential"?, "scope"?, "persist"? }` | Updates session-scoped snapshot configuration (default `persist: false`, reporting `source: "rpc"`) or persists to `settings.json` when `persist: true` (writing `snapshots.on`). Refuses `enabled` (directing you to `on`) and unsupported fields such as `encryption` (configure encryption through `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `settings.json`, or the SDK before session start) instead of ignoring them. Rotates in-memory host credentials without writing secrets to disk. When snapshots are active afterward, runs a storage write/read check (up to 15 seconds) and returns `check` (`{ ok: boolean, code?: string, message: string, latencyMs?: number }`) and `lastCheck` without changing `active` or `configError` on refusal. |
| `save_snapshot` | `{ "type": "save_snapshot", "reason"?: "manual" \| "release", "stopBackgroundWork"?, "newChain"?, "full"? }` | Runs `session.snapshots.save(...)` and responds only after objects, manifest, and chain head are durable. |
| `list_snapshots` | `{ "type": "list_snapshots", "chain"? }` | Returns `{ chain, head?, generations }` for the named chain, or else the session's chain: a configured chain, then the worktree's own when it was recorded with the storage in use, then the session ID. |
| `rollback_snapshot` | `{ "type": "rollback_snapshot", "generation"?: NUMBER, "snapshotId"?: ID, "chain"? }` (exactly one of `generation` or `snapshotId`) | Rolls back the named chain, or else the session's chain (as for `list_snapshots`), to that generation, mounting it first; a generation older than the head is then published as `head + 1`. |
| `fork_snapshot` | `{ "type": "fork_snapshot", "fromChain"?, "newChain"?, "generation"?, "snapshotId"?, "chain"? }` | Forks a stored generation (of `fromChain`, or else of the session's chain, as for `list_snapshots`) or, with `newChain: true`, the current local worktree into generation 1 of a target chain. |
| `get_saved_files` | `{ "type": "get_saved_files", "entryId": ENTRY_ID }` | Runs `session.snapshots.savedFilesAt(entryId)` and returns `{ saved }`, with `saved` set to `null` when nothing was saved by then. |
| `restore_files` | `{ "type": "restore_files", "generation": NUMBER }` | Runs `session.snapshots.restoreFiles({ generation })` and returns the `RestoreFilesReport`. |
| `navigate_tree`, `fork` with `restoreFiles` | `{ "type": "navigate_tree", "targetId": ENTRY_ID, "options": { "restoreFiles": true } }`, `{ "type": "fork", "entryId": ENTRY_ID, "restoreFiles": true }` | Moves the conversation and restores that point's files; the response adds `filesRestored` or `filesRestoreError`. |
| `get_state` | `data.snapshots` | Reports `on` (requested), `active` (effective: `true` only when `on` is `true` and valid storage is configured), `source`, `storage`, `storageType`, `storageSource`, `chain`, `chainSource`, non-secret `credential` summary, `last` snapshot info, `lastCheck` (`{ ok: boolean, code?: string, message: string, at: string }`, recording the session's last storage check or save), and `configError` when misconfigured. |
| `snapshot_saved` | `{ "type": "snapshot_saved", "reason", "report", "notice"? }` | Emitted after every durable save (automatic turn-end, manual, or release); carries an optional `notice` once per session when `report.lowDiskSpace` triggers, and whenever a save other than the session's last one has `report.forcedWhileInUse`: the save detached the worktree from under the shell that started Atomic, and the notice gives the `cd` command that takes it back after Atomic quits. |
| `snapshot_save_failed` | `{ "type": "snapshot_save_failed", "reason", "report", "notice"? }` | Emitted once per error code (until a save succeeds or `set_snapshots` changes settings) when a save fails, conflicts, or is rejected as `busy`; carries optional `notice` and `report.error` (`{ name, code, message, retryable, conflict?, headGeneration?, expectedGeneration?, headUpdatedAt?, helperCode? }`). |
| `snapshot_restored` | `{ "type": "snapshot_restored", "report", "notice"? }` | Emitted once per session after a mode subscribes (interactive mode emits it only when it has a `notice` to show), carrying the session open report (`restored`, `current`, `none`, or `conversation-only` with `why` and `message`) plus optional `notice` (the line shown in interactive mode or written to stderr in print mode). For restore progress updates in the SDK, pass `onProgress` to `restoreSnapshot`. |

## `SnapshotError` codes {#errors}

Every snapshot failure throws or returns a `SnapshotError` with a stable `code`, plain `message`, and `retryable` boolean. When a message tells you to give an option, it names the option for the place that you called from. Examples are `--force` on the command line, `force: true` in the SDK, or the RPC field `fromChain`. It leaves out an option that your surface does not have.

When a mount helper refuses a request, the error also has `helperCode`. This is the code that the helper answers with, exactly as it sends it, such as `save-too-large` or `other-document`.

- Atomic maps the helper codes that it knows onto its own codes in the following table. It maps all other codes onto `io`.
- `helperCode` keeps the code of the helper in both cases. As a result, a host can tell the refusals of its helper apart.
- It is absent when the error did not come from a refusal of a helper. It is also absent when the helper sent no code. It is absent when the code is not lowercase letters, digits, and dashes, or is longer than 64.

The following table lists every `SnapshotError` code:

| `code` | `retryable` | Meaning |
| --- | --- | --- |
| `snapshots-off` | `false` | A save was requested while snapshots are off. `atomic snapshots restore` and `rollback` report it too, with `--json`, when snapshots are off. |
| `no-storage` | `false` | Snapshots are requested on, but `snapshots.storage` is unset on every layer. |
| `bad-storage-url` | `false` | `snapshots.storage` or `snapshots.baseStorage` failed to parse or uses an unsupported scheme (such as `postgres://` or `sqlite://`). |
| `credential-in-config` | `false` | A credential, SAS query string, or credential file key was placed in `settings.json` or a storage URL. |
| `invalid-setting` | `false` | Invalid `snapshots.*` setting, env var, `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` token, encryption key, or runtime option. Also fires when `--image`/`imagePath` is outside `snapshots.imageDir`, goes through a symlink, or (with built-in mounts) lacks the platform extension (`.img`/`.vhdx`/`.sparseimage`), or when reading client-side encrypted storage with a missing or wrong key (naming both key IDs; see [Encryption that cannot be applied](/worktree-snapshots/cloud-storage#encryption-that-cant-be-applied-stops-the-save-or-restore)). |
| `credentials-missing` | `false` | The configured credential file does not exist (access withdrawn), an optional cloud auth SDK is not installed, or the ambient cloud chain found no identity. |
| `credentials-invalid` | `false` | The credential file is empty, malformed JSON, wrong `type` for the storage URL, or has a non-ISO-8601 `expiresAt`. |
| `credentials-expired` | `true` | The host credential remained expired after one reread and retry. |
| `access-denied` | `false` | Storage rejected the operation with HTTP `403` outside credential expiry. |
| `unreachable` | `true` | Network or storage endpoint unreachable after retries, or the request for a cloud identity token (Azure managed identity, AWS instance metadata, or Google metadata server) timed out or failed; the message names the token request. |
| `throttled` | `true` | Storage kept answering HTTP `429` or `503` (such as S3 `503 SlowDown`) until Atomic gave up retrying, or the identity endpoint throttled the token request. The message reports the retry count. |
| `no-chain` | `false` | Standalone `restore` or `head` ran without a chain marker or configured chain, CLI `restore` with `--chain` or `--into` found no snapshots (naming chain, storage, and `atomic snapshots list`), or `removeSnapshotChain` named a chain with no head. |
| `chain-conflict` | `false` | Carries `conflict`: `"head-advanced"` when another writer advanced the store head (`headGeneration`, `expectedGeneration`, `headUpdatedAt`) or `newChain: true` targeted a live head; `"head-missing"` when the local marker is `>= 1` but storage has no head. Auto-recover only on `"head-missing"` by re-running the save with its other options (such as worktree and storage): pass `newChain: true` (`--new-chain`) when the chain came from the worktree's record and the session has no chain of its own, or pass a fresh chain ID when a chain is explicitly configured or owned by the session (`newChain: true` keeps a named or session-owned chain). If storage changed, the message names the prior storage and whether the base exists in the active base store. |
| `base-unavailable` | `false` | Requested `baseId` or needed object is not found in storage. If storage changed after `init`, names the setup storage so you can point `snapshots.baseStorage` (`--base-storage`) there or restore `snapshots.storage`. |
| `generation-pruned` | `false` | A rollback or fork named a generation dropped by `snapshots.keepGenerations`. The message names the oldest retained generation; `atomic snapshots list` shows the rest. |
| `generation-not-found` | `false` | A restore, rollback, or fork named a generation newer than head, a snapshot ID absent from history, or a generation on an empty chain. The message names the newest generation (`atomic snapshots list` shows the rest). |
| `generation-not-head` | `false` | `atomic snapshots restore` named a generation or snapshot ID older than head (nothing changed; suggests `fork` or `rollback`). SDK `restoreSnapshot` and `rollbackSnapshot` still restore and publish older generations. |
| `state-folder-not-private` | `false` | `snapshots.imageDir` or a worktree state folder is a link, owned by another account, or writable by group or others (even with the sticky bit; includes umask 002, macOS ACLs, and Linux write ACLs); an ancestor is owned by another account (other than root on POSIX, even if sticky) or is writable by group or others without the sticky bit; any folder is on a network/unsupported filesystem; or ownership cannot be checked. Message prints the `chmod`/`chown`/`icacls` fix. See [State-folder ownership, local disks, and overlayfs](#state-folder-ownership-local-disks-and-overlayfs). |
| `wrong-base` | `false` | A supplied or cached base image failed size or SHA-256 verification before diff or apply, or a worktree image's size differs from its base's, so it cannot be saved. |
| `os-mismatch` | `false` | The snapshot's `os` or `imageFormat` does not match this machine (same-OS restore only). |
| `privileges` | `false` | Mounting, freezing, or creating an image needs root/`sudo -n` (Linux), Administrator (Windows), or `snapshots.mountHelper`. In containers missing loop devices, `CAP_SYS_ADMIN`, or AppArmor permission, gives the Docker flags ([Run snapshots in a container](/worktree-snapshots#containers)). Also returned by `restoreFiles` on a `mountController` or `mountHelper` worktree. |
| `missing-tool` | `false` | A required tool (such as `mkfs.xfs` or `git`) is not installed or is not in fully qualified `PATH` folders (never searches `.` or relative entries). On Linux, `sudo` and privileged commands (`mount`, `umount`, `fsfreeze`, `fstrim`, `chown`, `xfs_io`, `sh`, `true`) resolve only from system directories (`/usr/local/sbin`, `/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin`, plus NixOS wrappers), and Windows runs PowerShell only from `System32` under `SystemRoot`. Names the package and install command. |
| `image-too-large` | `false` | Diff exceeded `snapshots.maxDiffBytes`, generation exceeded single-generation metadata limits, prepared base exceeded 1 TiB (`1099511627776` bytes), `snapshots.imageDir` disk lacks image size plus `1 GiB` spare, mount helper returned `enospc`, or storage returned `size-limit-exceeded`. |
| `image-over-limit` | `false` | Mount helper refused an image exceeding its verification read cap (helper code `image-too-large`). Message gives the helper's size and cap; keep less data in the worktree (a full helper disk returns `image-too-large` instead). |
| `not-mounted` | `false` | Target is not a mounted snapshot worktree (or shares a device with its backing image), or a worktree was detached (after a release save, restart, full disk under 256 MiB free, or failed remount). Prints `base create`/`init` for non-worktrees, or `atomic snapshots restore --chain CHAIN_ID --into WORKTREE_DIR` (PowerShell syntax on Windows) to remount keeping unsaved edits (`snapshotStatus` reports `notMounted`). |
| `no-quick-copy` | `false` | A turn-end save (`reason: "turn-end"`) ran on a filesystem without reflink/clone support (ext4, XFS `reflink=0`, tmpfs, non-reflink overlayfs) or a macOS worktree missing its image `(dev, ino)` record. Manual saves still detach and save; place `snapshots.imageDir` on XFS (`reflink=1`), btrfs, or APFS for turn-end saves. |
| `target-not-empty` | `false` | `init` or `restore` targeted a non-empty folder (naming sample entries; use `--force` on `restore`/`rollback`), a symlink (naming target and unlink command), or a file. Windows refuses links or files even with `force`. |
| `storage-not-found` | `false` | The configured bucket or container does not exist in the storage service. `atomic snapshots status --check` reports this as `configError` with `active: false`. |
| `no-space` | `false` | Disk holding `file://` storage or image files filled up, or cloud storage returned full/quota (`HTTP 507`). Nothing was saved; free space and run `atomic snapshots cleanup`. On macOS/Windows, refuses up front if free space is under write size plus `1 GiB`. |
| `request-rejected` | `false` | Storage rejected the request as malformed, disallowed, or clock-skewed (S3 `RequestTimeTooSkewed`, Azure stale date; `status --check` sets `active: false`). Also returned by `removeSnapshotChain` when storage lacks conditional delete and `noActiveWriters` is not set. |
| `corrupt` | `false` | A stored object, manifest, base record, `.bdiff` chunk, identifier, or reconstructed image failed validation or SHA-256 verification (wrong/missing key is `invalid-setting`), or the worktree filesystem failed pre-upload checks or reported a write error since mount. |
| `busy` | `true` (except CLI shell-in-worktree, release-check attach leak, and active-worktree `removeSnapshotChain`: `false`) | Conflicting operation on the worktree or image (streaming turn, concurrent command holding advisory lock naming `atomic, pid N`, mount-helper lock, CLI `restore`/`rollback` from inside worktree, open handles `name (pid N)` on detach, Linux leftover check mount or loop device, Linux non-reflink 10-second pause copy timeout or already-frozen worktree, or `removeSnapshotChain` on active chain without `force`). See [Busy and I/O recovery details](#busy-and-io-recovery-details). |
| `path-collision` | `false` | Repository paths differ only by case (Windows NTFS) or Unicode normalization (macOS Case-sensitive APFS), checked directly against the filesystem; `base create --repo` lists each colliding group. Also returned by `host fetch` if another file/link already occupies `--output`. |
| `mount-mismatch` | `false` | Windows only. Worktree folder shows another image's volume, two worktrees of one chain are attached simultaneously, or `host fork` sees an unexpected folder on the new volume (names fix: close other session, `fork`, or `mountvol FOLDER /D`). |
| `restore-incomplete` | `false` | An earlier restore crashed mid-flight, or stopped without knowing which image belongs at the path, and left `restore.json` behind; rerun `restore` before saving. |
| `secret-in-diff` | `false` | `scanSecretsFile` (`--scan-secrets-file`) matched a listed secret in uploaded diff ranges (or anywhere in a `host publish` base); nothing was uploaded. Overwrite in place or trim free space, then re-save or re-checkpoint and publish. |
| `memory-missing` | `false` | A host restore with `--memory-into` found no memory image for the generation it restores: the generation was saved without one, names another than `--memory-snapshot`, or its image was dropped. Nothing was restored; restore again without the memory options to boot the disk alone. |
| `aborted` | `true` | The run's `AbortSignal` fired, or the CLI received `SIGTERM` or `SIGINT`. Any checkpoint it held was released and nothing was reported as done. |
| `changed-during-save` | `true` | The backing image file changed while diffing outside a checkpoint; chain head was not advanced. |
| `io` | `false` (`true` on Windows antivirus-held rename timeout, object changed mid-read, or base default branch moved mid-fetch) | Underlying filesystem, `mkfs.xfs`, `diskpart`, `hdiutil`, or helper I/O failure; storage object changed mid-read; `base create` default-branch fetch race or broken `HEAD`; Windows 7-second antivirus rename timeout; or unresponsive macOS disk image. See [Busy and I/O recovery details](#busy-and-io-recovery-details). |

### Busy and I/O recovery details

Keep these platform-specific `busy` and `io` error behaviors in mind:

- **Linux `busy` (check mounts and pause copies):**
  - Atomic refuses to mount while something is mounted in its sibling check folder (`busy`, which names the folder). On the next check/mount, Atomic unmounts stale read-only loop checks from killed processes automatically. It does not touch non-check mounts.
  - A failed loop detach shows `sudo losetup --detach DEVICE`. A release save leaves the worktree detached. An already-unmounted restore keeps the local image, and adds the check error to `chain-conflict`.
  - Without quick copies, a mounted save trims free space (`fstrim`), and pauses a maximum of 10 seconds to copy. If space or time is not sufficient, it fails with `busy`. Already-frozen worktrees show `sudo fsfreeze --unfreeze`.
- **Windows and macOS `busy` (open handles and release checks):** Blocking programs print as `name (pid N)` (control chars replaced with `?`, names capped at 64 chars).
  - On Windows, PowerShell in the worktree does not block detach if no other program holds handles. Restart Manager names file/executable holders. Folder-only holders (`cmd.exe`, Git Bash, editors, watchers) show a hint. Unnamed detach refusals retry for ~7 seconds, for antivirus/search indexing.
  - On the read-only check of a detached image during a release save, a leaked or foreign attach fails with non-retryable `busy`. The worktree stays detached. Atomic shows the detach command: `hdiutil info`/`hdiutil detach -force`, `Get-DiskImage`/`Dismount-DiskImage`, or `findmnt`/`sudo umount`.
- **Windows and macOS `io` errors:** On Windows, antivirus/indexing `EPERM`/`EBUSY`/`EACCES` rename locks retry ~7 seconds. Then they fail with retryable `io`, which suggests that you exclude `snapshots.imageDir`. On macOS, a disk image that does not respond fails with non-retryable `io`, and does not detach. If its `hdiutil` helper exited, a restart clears it. On `EIO`/`ENXIO`, the message gives `hdiutil detach -force` and `atomic snapshots restore` commands. Unreadable folders (`EACCES`) report the read error directly.

## Storage layout and garbage collection

Every snapshot object lives under the configured `snapshots.storage` prefix (and prepared bases can optionally live under `snapshots.baseStorage`):

- **`bases/BASE_ID.json`:** Prepared repository base metadata (`version: 1`, `baseId`, `os`, `arch`, `imageFormat`, `imageBytes`, `rawSha256`, `rawSha256SegmentStates`, `compactKey`, `compactSha256`, `compactBytes`, `compactEncoding`, `compactRawSha256`, `compactRawBytes`, `envHash`, sanitized `repoUrl`, `head`, `blueprintHash`, `createdAt`). Machines admit a downloaded base to cache only after they verify `rawSha256` across all bytes. With `rawSha256SegmentStates`, they verify in parallel at 1 GiB for each core. Without it, they verify in a single pass. A wrong segment state fails verification.
- **`bases/sources/SOURCE_DIGEST.json`:** Source-keyed index that `prepareSnapshotBase` / `atomic snapshots base create` write when client-side encryption is off. A repeat of `base create` for the same repository, commit, branch, image size, environment hash, OS, and architecture uses the existing `BASE_ID` again. It does not hash or upload a different image.
- **`data/sha256/XX/SHA256`:** Immutable content-addressed objects (compact no-base `.bdiff` base images, and `.bdiff` chunks by logical bucket: `snapshots.chunkSizeBytes` (8 MiB default), or 64 MiB for thinly scattered layers; zstd level 1 by default). Under `aes-256-gcm` client-side encryption, objects store as `data/keyed/XX/NAME` derived from the key and SHA-256 so storage never reveals the SHA-256; manifests still reference `data/sha256/XX/SHA256`.
- **`manifests/SNAPSHOT_ID.json` (Manifest v3):** Immutable JSON with these fields:
  - `version: 3`, `chain`, `snapshotId`, `generation`, `baseId`, `createdAt`, `os`, `arch`, and `imageFormat`.
  - `imageBytes`: always equal to `base.imageBytes`, with a maximum of 1 TiB.
  - Optional `attestation`: checkpoint saves only.
  - `base`, and `diff`: chunks, range count, sizes, `rawBdiffSha256`, and optional `targetRawSha256`.
  - `engine`, optional `rolledBackFromGeneration`, and optional `forkedFrom`.
  - Chronological `history[]`, and flat `blobs[]`.
  - Optional `memory` (`{ snapshotId, keyId }`). It is never in `blobs`, and never goes to rollbacks/forks.
- **`manifests/SNAPSHOT_ID.json` (Manifest v4 layered saves):** Layered generations use `version: 4`. See [How saves stack](/worktree-snapshots#how-saves-stack). They add `layers[]`: 2 to 16 layers, with a maximum of 4 written for each save. Atomic applies them oldest-first onto the base.
  - Each layer records its `generation`, `snapshotId`, `against` (`"base"` or prior layer), chunks, range count, and sizes. It also records `rawBdiffSha256`, `imageBytes`, and optional `targetRawSha256`.
  - `diff` is the last layer. `blobs[]` lists the chunks of all layers.
  - Each reassembled layer is a standard `BDIFFv1` file.
  - A manifest that violates these rules, fails head checksum verification, or contains invalid JSON reports `corrupt` with its chain and generation.
- **`memory/MEMORY_ID/manifest.json` and `memory/MEMORY_ID/chunks/NNNNNN`:** A memory image a host saved with a generation (`host save --sleep`), encrypted under its own key; see [Save and restore a memory image](/worktree-snapshots/host-integration#save-and-restore-a-memory-image). Garbage collection never reads or deletes these; a host drops an image by deleting everything under `memory/MEMORY_ID/`.
- **`heads/CHAIN_ID.json`:** Conditional compare-and-swap chain head (`version: 1`, `generation`, `writerId`, `snapshotId`, `manifestKey`, `manifestSha256`, `baseFingerprint`, `updatedAt`).
- **`locks/gc-LOCK_ID.json`:** Coordination lock written by operator garbage collection runs.

Local machine state lives outside the mounted worktree so guest processes cannot overwrite markers or cached bases:

- **`snapshots.baseCacheDir` (default `~/.atomic/agent/snapshot-bases`):** Read-only (`0444`) cached base images scoped per store URL (`STORE_HASH/RAW_SHA256.EXT`) and atomic stat stamps (`STORE_HASH/RAW_SHA256.stamp.json`) storing `(dev, ino, size, mtimeNs, ctimeNs, mode)` plus the last 24-hour idle re-verification timestamp. Scoping by store URL ensures a base cached from one store is never reused for another.
- **`snapshots.imageDir` (default `~/.atomic/agent/snapshot-images`):** Active sparse worktree images, `mounts.json` (mount-point index), `WORKTREE_ID/chain.json` (local chain and generation fence), and `WORKTREE_ID/restore.json` (in-flight restore guard).

In the preceding paths, the placeholders have these meanings:

- `STORE_HASH`: the first 16 hex characters of `sha256(storeUrl)`.
- `RAW_SHA256`: the SHA-256 hex digest of the base image.
- `EXT`: `.img`, `.vhdx`, or `.sparseimage`.
- `WORKTREE_ID`: `wt-` and 24 hex characters from the mount point. Chain IDs that Atomic makes start with `chain-`.

The save and restore hot path uses only get-by-key, head-by-key, conditional create (`If-None-Match`), metadata re-stamp (`touch`), and conditional head compare-and-swap (`If-Match`). It makes zero `list` or `delete` calls. As a result, prefix-scoped read/create/write credentials (`sp=rcw`) work directly.

Run `atomic snapshots cleanup [-n | --dry-run] [--grace SECONDS] [--no-active-writers] [--storage URL] [--credential-file PATH] [--json]` from an operator identity with list and delete permissions. Collection does these steps:

1. In two mark passes, it marks live chain heads, retained generations of each chain, and published `bases/BASE_ID.json` records.
2. It prunes superseded v3 and v4 manifests after the grace window.
3. It deletes unreferenced data objects older than `--grace` seconds on the storage clock (default `3600`).

These cases need `--no-active-writers` (SDK `noActiveWriters: true`). It asserts that no machine saves snapshots during collection.

- `--grace` under `1800` seconds, also `0`, except with `--dry-run`. Without the flag, it exits `1`.
- A real collection on a store without conditional delete. Without the flag, it exits `3` with `conditional-delete-unsupported`. `--dry-run` skips the capability probe.

See [Stores that cannot refuse a stale delete](/worktree-snapshots/cloud-storage#stores-that-cant-refuse-a-stale-delete).

## Platform details and state-folder security {#platform-details}

The following sections describe platform behaviors for Atomic's built-in mount controllers and local state-folder checks.

### Linux (`xfs-raw`)

- **With reflink (XFS `reflink=1`, btrfs, or overlayfs on XFS `reflink=1`):** Atomic probes `snapshots.imageDir` with a test reflink copy rather than guessing by filesystem name. Writes pause only for flush and clone, never across diff or upload; a separate guard process ensures a killed save never leaves the worktree paused. Works on Ubuntu 22.04 (`xfsprogs 5.13`) and newer. Unprivileged containers missing `/dev/loop-control` or `CAP_SYS_ADMIN` fail up front with `privileges` suggesting `--privileged` or `snapshots.mountHelper`.
- **Without reflink (ext4, XFS `reflink=0`, tmpfs):** Automatic turn-end saves stay off (`no-quick-copy`) so saves never freeze across a full content diff. Manual saves, `/quit`, and end of `atomic -p` detach, save, and remount—or run `fstrim` and pause up to 10 seconds to copy if busy. Release saves remount with edits intact on failure; sparse copies preserve holes.
- **4 KiB image sectors:** New base images format with 4 KiB sectors (`mkfs.xfs -s size=4096`) for 4 KiB loop blocks and direct I/O. Pre-release 512-byte bases continue to work unchanged. To replace the stored 512-byte base of a source with a 4 KiB base, run `base create` again with `--rebuild` (`rebuild: true` in `prepareSnapshotBase`). See [`atomic snapshots base create`](/reference/cli#snapshots-commands). Existing worktrees keep using the earlier base.

### Windows (`vhdx-ntfs` on local NTFS, ReFS, and Dev Drive)

- **Image creation and identity:**
  - Uses built-in `diskpart` to make the VHDX, and the Storage module (`Mount-DiskImage`/`Dismount-DiskImage`). It needs no Hyper-V module.
  - Verifies the volume/file ID and an empty disk before `Initialize-Disk`/`New-Partition`/`Format-Volume`. On partial failure, it detaches.
  - Gives the current user Modify on the VHDX.
  - Gives `safe.directory` to the Git shells of Atomic. External shells run `git config --global --add safe.directory WORKTREE_DIR`.
  - Refuses case collisions (`path-collision`), and excludes `System Volume Information` and `$RECYCLE.BIN`.
  - Assigns a per-chain disk identity. It removes dangling mount points, and refuses two worktrees of one chain with `mount-mismatch`.
- **Shadow-copy turn-end saves (VSS):** Atomic can be elevated with VSS enabled, with the image on a local drive-letter NTFS/ReFS/Dev Drive. Then `save` flushes (`Write-VolumeCache`), takes a writer-free `Win32_ShadowCopy`, diffs from it, and deletes it without a detach. This enables turn-end saves.
  - Each save records its shadow ID in `.IMAGE.shadow.PID-UUID.json`. As a result, the next save deletes stale IDs from ended saves only on that drive.
  - It never touches System Restore or backup shadows. A crash before the record leaves a shadow visible in `vssadmin list shadows`.
- **Detaching saves and ReFS/Dev Drive block cloning:** Without VSS, saves detach the worktree. On ReFS or Dev Drive, `save` uses [ReFS block cloning](https://learn.microsoft.com/en-us/windows-server/storage/refs/block-cloning) (`FSCTL_DUPLICATE_EXTENTS_TO_FILE`) into a hidden `.atomic-checkpoint-*.vhdx`. It remounts immediately, and diffs the clone. If a different writer holds it, it fails with `busy`/`io`, and remounts. On ReFS/Dev Drive, `init`, `restore`, and `fork` also block-clone cached bases on the same volume (`restore` still verifies the restored image in full). Antivirus/indexing rename locks retry ~7 seconds before retryable `io`.
- **VHDX log replay after crashes or shadow-copy saves:**
  - A crash can leave a VHDX log pending. Then Atomic plays it back before a writable attach, with system `diskpart` (`attach vdisk`, `detach vdisk` from a private script folder). It does this only when the image is unattached (exclusive open), and has the disk identity of its chain. The path must be plain ASCII without quotes.
  - Read-only checks never replay logs. Failures show manual `diskpart` and `restore` commands.
  - A restore or fork of a shadow-copy generation replays the log of its unpacked copy in a private folder. It does this across separate `diskpart` attach/detach runs, before it sets chain identity. If the detach fails, it shows `Dismount-DiskImage`.

### macOS (`apfs-sparseimage` on local APFS or HFS+ startup disk)

- **Format and APFS clone saves:** Uses unprivileged `hdiutil` with **Case-sensitive APFS** (refusing only Unicode-normalization collisions with `path-collision`). Mounted saves do these steps:
  1. They flush (`sync_volume_np` with `SYNC_VOLUME_FULLSYNC | SYNC_VOLUME_WAIT`), and `fsync` the image.
  2. They clone it with `clonefile` (`.atomic-checkpoint-PID-TAG-ID.sparseimage`).
  3. They diff with `metadata-only` (`F_LOG2PHYS_EXT`). Before this, they probe block sharing, and read empty regions as zero.
  4. They delete the clone, and do not write to the mounted image.
- **Fallbacks, restores, and volume placement:** Cross-volume or non-sharing bases use a `content` diff instead (`fallbackReason` explains why). If clone or diff fails, turn-end/manual saves fail without publishing, while session-end saves detach and save. Restores clone the cached base with `fclonefileat`. Built-in macOS has no `freeze`/`thaw` (custom `mountController` can still supply `checkpoint`).

  Keep worktrees, `snapshots.imageDir`, and `snapshots.baseCacheDir` on the startup disk. macOS blocks mounts on exFAT and some case-sensitive volumes. Git ignores `.fseventsd`, `.Spotlight-V100`, `.Trashes`, and `.TemporaryItems`.

### State-folder ownership, local disks, and overlayfs

- **Private state folders vs. ancestors:**
  - On POSIX, the current account (`uid`) must own `snapshots.imageDir` and each worktree state folder. They must never be group- or world-writable, also with the sticky bit.
  - On POSIX, the current account or root can own existing ancestors. They can be group/world-writable only when sticky, such as `/tmp`.
  - On Windows, folders must belong to you, `SYSTEM`, Administrators, or TrustedInstaller. Other accounts must have no write/rename/replace access.
  - All folders must be on a local disk: not NFS, SMB, FUSE, 9p, AFP, WebDAV, mapped drives, FAT, or exFAT. Linux also allows read-only SquashFS, EROFS, and ISO 9660. Snapshot storage itself can be on a network share.
- **Windows volumes and Linux overlayfs:** On Windows, Atomic refuses links/junctions on the path. `Format-Volume` NTFS data roots that `NETWORK SERVICE` owns fail with `state-folder-not-private`. Use your profile, Dev Drive/ReFS, or `icacls 'D:\' /setowner '*S-1-5-32-544'`. On Linux, overlayfs passes under the same owner/mode checks, and Atomic checks `lowerdir`/`upperdir` layers exposed in `/proc/self/mountinfo`; see [Who can change the snapshot state folders](/worktree-snapshots#state-folder-security).

## Upgrade from Atomic 0.10.x {#upgrading-from-atomic-010x}

Atomic 0.11.0 does not migrate Git-patch snapshots written by 0.10.31 or earlier:

- **Off by default after upgrade:** After an upgrade, worktree snapshots stay off until you run `atomic snapshots on --storage URL`. Atomic ignores a leftover 0.10.x `snapshots.enabled: true`, also when `snapshots.storage` is set. In that case, `status` shows `Snapshots: off (default)`. `atomic snapshots on` and `off` write `snapshots.on`.
- **Lazy background deletion:** Opening a session with pre-0.11 `worktree_snapshot` entries preserves the conversation, branches, and forks intact with one plain notice. After your first prompt, never during startup, background sweeps replace legacy entries with `custom` tombstones (`customType: "atomic.snapshot.removed"`). After all legacy entries are tombstoned, and a 1-hour grace period, they remove old blob rows.
- **24-hour unchanged window (clock safety):**
  - The sweep records a shared mark for each legacy session: the latest entry, revision, recorded modification time, a reading fork, and the mark time. A session change replaces the mark.
  - Atomic replaces entries only after a later check finds the session unchanged for a minimum of 24 hours. On PostgreSQL, Atomic measures this on the server clock. On SQLite, it uses the machine clock, and two unchanged checks by one process a minimum of 15 minutes apart on its own monotonic clock.
  - The timestamps of older clients only signal possible changes. They never clear active 0.10.31 sessions, also with clock skew.
  - On SQLite, a forward clock jump can make the 24 hours shorter only after 15 minutes of inactivity.
- **Mixed-version safety:** Older 0.10.31 clients that share the same database still open tombstoned sessions cleanly, with only the conversation. Some 0.10.31 clients continue to write old snapshots. 0.11.0 removes those entries later.
- **Removed settings:** Atomic ignores the old `settings.json` keys, as it ignores any unknown key. These keys are `snapshots.enabled`, `snapshots.includeUntracked`, `snapshots.includeIgnored`, `snapshots.maxFileBytes`, and `snapshots.maxSnapshotBytes`. The other keys are `snapshots.exclude`, `snapshots.baseFrom`, `snapshots.fullEvery`, `snapshots.pool`, and `snapshots.autoCollect`. The last keys are `snapshots.collectIntervalSeconds`, `snapshots.graceSeconds`, `snapshots.engine`, and `resume.setupCommand`. For their replacements, see [Settings](/settings#snapshots).
