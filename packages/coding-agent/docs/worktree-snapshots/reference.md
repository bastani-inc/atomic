---
title: "Worktree snapshots reference"
sidebarTitle: "Reference"
description: "SDK functions, mount-helper protocol, AgentSession handle, RPC commands and events, SnapshotError codes, Manifest v3 layout, and garbage collection."
---

Use this reference if you integrate Atomic's disk-image worktree snapshots from the TypeScript SDK (`@bastani/atomic`), drive a session over RPC, or operate a host with a privileged mount helper. For a plain-language introduction and day-to-day CLI workflows, see [Save and restore worktree snapshots](/worktree-snapshots). For cloud storage setup and credentials, see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).

## Effective-on gate and provenance

Across the SDK, RPC, CLI, environment variables, and `settings.json`, worktree snapshots use one switch name—`on`—everywhere (`snapshots.on` in `settings.json`, `snapshots: { on: true }` in the SDK, `set_snapshots { on }` in RPC, and `on` in status and `get_state.snapshots` JSON). `on` records whether snapshots were requested on, and `active` records whether snapshots are effectively on (`true` only when `on` is `true` and valid `snapshots.storage` is configured). A leftover 0.10.x `snapshots.enabled` key in `settings.json` is ignored, never counts as requested, and appears in `removedSettings`; passing `enabled` to SDK options or RPC `set_snapshots` is refused with a typed error telling you to use `on`. When `active` is `false`, Atomic writes no snapshot data anywhere, reports one plain notice naming which surface turned snapshots on and leading with that surface's fix (with `configError: { code, message }`), and continues the session normally.

Every provenance field on `SnapshotStatusReport` (`source`, `storageSource`, `baseStorageSource`, `chainSource`, `engineSource`, `imageSizeBytesSource`, `maxDiffBytesSource`, `chunkSizeBytesSource`, `compressionSource`, `keepGenerationsSource`) and `get_state.snapshots` (`source`, `storageSource`, `chainSource`) uses one lowercase enum: `"rpc"`, `"sdk"`, `"cli"`, `"env"`, `"project"`, `"global"`, or `"default"`.

## CLI, SDK, and RPC surface mapping

Every worktree snapshot operation is exposed consistently across the CLI, TypeScript SDK, and RPC mode. The following table maps equivalent commands across surfaces:

| Operation | CLI (`atomic snapshots ...`) | TypeScript SDK (`@bastani/atomic`) | RPC command |
| --- | --- | --- | --- |
| Turn on/off or update config | `on`, `off`, `storage` | `createAgentSession({ snapshots })` | `set_snapshots` |
| Inspect requested and effective status | `status [--check] [--snapshots \| --no-snapshots]` | `snapshotStatus` / `session.snapshots.status()` | `get_state` (`data.snapshots`) |
| Inspect local alignment and head metadata | `head [--snapshots \| --no-snapshots]` | `snapshotHead` / `session.snapshots.head()` | `get_state` (`data.snapshots.last`) |
| Prepare, cache, or verify a base image | `base create\|ensure\|seed\|verify [--all]` | `prepareSnapshotBase`, `ensureSnapshotBase`, `verifyLocalBaseCache` | None (host or CLI) |
| Initialize a worktree from a base | `init --base BASE_ID` | `initSnapshotWorktree` | None (host or CLI) |
| Save a quiesced snapshot | `save [--worktree DIR] [--snapshots \| --no-snapshots] [--force]` | `saveSnapshot` / `session.snapshots.save()` | `save_snapshot` |
| Restore latest or a specific generation | `restore [--snapshots \| --no-snapshots] [--generation N] [--force]` | `restoreSnapshot` | None (handled on open/resume or CLI) |
| List retained generations | `list` | `listSnapshotGenerations` | `list_snapshots` |
| Roll back to an earlier generation | `rollback --generation N [--snapshots \| --no-snapshots] [--force]` | `rollbackSnapshot` | `rollback_snapshot` |
| Fork a stored generation or local edits | `fork (--from-chain SRC_CHAIN_ID \| --new-chain)` | `forkSnapshot` | `fork_snapshot` |
| Collect unreferenced storage objects | `collect [--dry-run] [--grace SECONDS] [--no-active-writers]` | None (CLI) | None (CLI) |

## Standalone SDK functions

Hosts that manage worktree disk images outside or before creating an `AgentSession` (for example, preparing repository bases, waking a worktree before opening the first turn, or saving after closing a session) import the standalone snapshot functions from `@bastani/atomic`.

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

### Complete host workflow

The following example prepares a repository base, initializes a worktree, saves, wakes on a fresh machine with progress updates, lists generations, rolls back, and forks a chain using a host mount helper and rotating credentials:

```typescript
import {
  prepareSnapshotBase,
  ensureSnapshotBase,
  initSnapshotWorktree,
  saveSnapshot,
  restoreSnapshot,
  rollbackSnapshot,
  forkSnapshot,
  listSnapshotGenerations,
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
const history = await listSnapshotGenerations({
  chain: "workspace-42",
  snapshots,
});
await rollbackSnapshot({
  cwd: "/work/repo",
  chain: "workspace-42",
  to: 1,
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

The following table documents every standalone snapshot function exported from `@bastani/atomic` with its options, types, defaults, return value, and error behavior (every async function also accepts optional `snapshots?: SnapshotSdkOptions`, `agentDir?: string`, `env?: NodeJS.ProcessEnv`, and `signal?: AbortSignal`):

| Function | Key options (types and defaults) | Description | Return / error behavior |
| --- | --- | --- | --- |
| `prepareSnapshotBase(options)` | `repoUrl?: string`, `ref?: string`, `setup?: (mountPoint: string) => Promise<void> \| void`, `sourceImagePath?: string`, `envHash?: string`, `blueprintHash?: string`, `imageSizeBytes?: number` (default `20 GiB`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotBaseProgress) => void` | Creates (or packages `sourceImagePath`), compresses as a compact no-base `.bdiff`, uploads, and caches a prepared repository base image (maximum virtual size 1 TiB, `1099511627776` bytes). After the checkout, it looks up `bases/sources/SOURCE_DIGEST.json`: when a base was prepared before from the same `repoUrl`, commit, branch (or detached commit), `imageSizeBytes`, `envHash`, `blueprintHash`, OS, and architecture, it caches and returns that base without hashing or uploading (not under client-side encryption, and not when `setup` runs without a `blueprintHash`). An image that is byte-identical to a stored base also reuses its `bases/BASE_ID.json` record. `onProgress` receives `{ phase, bytes?, baseId? }` as each step starts; `phase` is `"copying-image"`, `"creating-image"`, `"checking-out"`, `"running-setup"`, `"reusing"`, `"hashing"`, `"packing"`, `"uploading"`, or `"caching"`. | Returns `PrepareSnapshotBaseResult`: `{ base: BlockdiffImageBaseRef, localBasePath: string, reused: boolean }`, where `reused` is `true` when an existing base was returned. Throws `SnapshotError` (`image-too-large` over 1 TiB, or storage, privilege, or corrupt-record errors). |
| `ensureSnapshotBase(options)` | `baseId: string`, `verifyBase?: boolean` (default `false`), `onProgress?: (progress: SnapshotRestoreProgress) => void` | Ensures `baseId` is present in `baseCacheDir` (checking the read-only `0444` file and full stat stamp; pass `verifyBase: true` to rehash). Cold wakes verify the downloaded compact object and check the SHA-256 of every byte of the materialized image against `rawSha256` (in parallel, one GiB per CPU core, when `rawSha256SegmentStates` is present; otherwise in one pass) before admitting it to the base cache. | Returns `{ base: BlockdiffImageBaseRef, localBasePath: string, cacheHit: boolean }`. Throws `SnapshotError` if the base is missing or corrupt. |
| `verifyLocalBaseCache(baseCacheDir, options?)` | `baseCacheDir: string`; `options?: { all?: boolean, signal?: AbortSignal }` (`all` defaults to `false`) | Re-verifies cached base images on disk (skipping entries verified within 24 hours unless `all: true`) and evicts any corrupt entry. Useful for host idle jobs where short-lived CLI processes don't run background timers. | Returns `{ cached: number, checked: number, valid: number, evicted: number }`: `cached` counts every cached base image, and `checked` the ones that were due (or all of them with `all: true`). |
| `initSnapshotWorktree(options)` | `cwd: string`, `baseId: string`, `chain?: string`, `imagePath?: string`, `force?: boolean` (default `false`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotRestoreProgress) => void` | Reflink-clones a verified prepared base into `imageDir`, mounts it at `cwd`, and writes the local chain marker at generation `0`. | Returns `{ chain: string, base: BlockdiffImageBaseRef, imagePath: string, mountPoint: string, usedReflink: boolean }`. Throws `SnapshotError` on failure. |
| `saveSnapshot(options)` | `cwd: string`, `chain?: string`, `newChain?: boolean` (default `false`), `reason?: "turn-end" \| "release" \| "manual"` (default `"manual"`), `imagePath?: string`, `baseImagePath?: string`, `baseId?: string`, `keepMounted?: boolean` (default `true` for turn-end/manual, `false` for release), `verifyTarget?: boolean` (default `false`), `force?: boolean` (default `false`), `mountController?: SnapshotMountController` | Quiesces the workspace image, diffs against its prepared base into 8 MiB aligned chunks, re-stamps reused objects, and advances the fenced chain head (`G` to `G + 1`). Pass `force: true` on Windows or macOS to force-detach a busy volume (programs holding files inside the folder lose open handles and fail writes). | Returns `SnapshotSaveReport` (`saved: true` or `{ saved: false, error: SnapshotError }`) instead of throwing on configuration, conflict, or storage errors. |
| `restoreSnapshot(options)` | `cwd: string`, `chain?: string`, `generation?: number`, `snapshotId?: string`, `into?: string`, `imagePath?: string`, `expect?: unknown`, `verifyBase?: boolean` (default `false`), `force?: boolean` (default `false`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotRestoreProgress) => void` | Verifies OS and format match, ensures the cached base, reassembles chunks, applies onto a writable (`0600`) image, and mounts. Claim-free on the latest head; pass `generation` or `snapshotId` to roll back (mounts first, then publishes `head + 1`). Pass `force: true` to overwrite an existing local image with unsaved edits. | Returns `SnapshotRestoreReport` (`restored`, `current`, `none`, or `conversation-only` with `why`: `"snapshots-off"`, `"older-format"`, `"no-storage"`, `"os-mismatch"`, `"kept"`, or `"error"`). `current` carries `mountedAgain: { unsavedChanges }` when the worktree's own image wasn't mounted at its folder and the restore mounted it again, keeping the changes made since. |
| `rollbackSnapshot(options)` | `cwd: string`, `to: number \| string`, `chain?: string`, `into?: string`, `imagePath?: string`, `expect?: unknown`, `verifyBase?: boolean` (default `false`), `force?: boolean` (default `false`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotRestoreProgress) => void` | Convenience wrapper for `restoreSnapshot` targeting a specific generation number or snapshot ID (`to`), with optional `force: true`. | Returns `SnapshotRestoreReport`. |
| `forkSnapshot(options)` | `fromChain?: string`, `generation?: number`, `snapshotId?: string`, `newChain?: boolean` (default `false`), `fromSnapshots?: SnapshotSdkOptions`, `chain?: string` (mints `chain-HEX` when omitted), `cwd?: string`, `into?: string`, `imagePath?: string`, `baseImagePath?: string`, `expect?: unknown`, `verifyBase?: boolean` (default `false`), `mountController?: SnapshotMountController`, `onProgress?: (progress: SnapshotRestoreProgress) => void` | Creates generation 1 of a target chain either from a stored generation (`fromChain`, optional `fromSnapshots` for cross-prefix forks, copying base and chunks before publishing) or from this worktree's current local image (`newChain: true`). Refuses if the target chain already has a live head. | Returns `ForkSnapshotReport`. Throws `SnapshotError` (`chain-conflict` if target exists) on failure. |
| `listSnapshotGenerations(options)` | `cwd?: string`, `chain?: string` | Reads the chain head and its manifest generation history without modifying storage. | Returns `{ chain: string, head?: SnapshotHeadSummary, generations: readonly SnapshotGenerationRecord[] }`. Throws `SnapshotError` on storage or config errors. |
| `snapshotHead(options)` | `cwd: string`, `chain?: string`, `imagePath?: string` | Checks whether the local worktree matches the store head and returns head metadata (including opaque `attestation`) without uploading. A worktree counts as saved when no file changed since the last save or restore. | Returns `SnapshotHeadReport` (never throws on `snapshots-off` or missing storage). |
| `snapshotStatus(options)` | `cwd?: string` | Resolves requested (`on`) and effective (`active`) snapshot state, storage URLs, engine/filesystem probe, size limits, compression, turn-end support, behind-head warning, removed pre-0.11 setting notices, `configError`, and last snapshot. | Returns `SnapshotStatusReport`. |

### SDK options and behaviors

- **Configuration (`SnapshotSdkOptions`):** Accepts `on` (passing `enabled` fails with a typed `invalid-setting` error directing you to use `on`), `storage`, `baseStorage`, `engine`, `chain`, `imageSizeBytes`, `maxDiffBytes`, `chunkSizeBytes`, `compression`, `keepGenerations`, `baseCacheDir`, `imageDir`, `mountHelper`, `cacheDir`, `cacheMaxBytes`, `azure`, `s3`, `gcs`, `encryption` (including 32-byte `Uint8Array` `key`; misconfigured encryption fails with `invalid-setting` and never writes plaintext), `tuning`, `credentialFile`, `credential`, `baseCredentialFile`, `baseCredential`, and `mountController`.
- **Chain identity (`chain`):** Explicit configuration (`rpc > sdk > cli > env > project > global`) wins over defaults and markers. Inside an `AgentSession`, the default chain is `sessionId`. For standalone `saveSnapshot`, Atomic reuses the chain in `IMAGE_DIR/WORKTREE_ID/chain.json` or mints a random `chain-HEX` ID on the first save. Standalone `restoreSnapshot` or `snapshotHead` in an uninitialized directory with no chain returns `no-chain`.
- **Save report (`SnapshotSaveReport`):** Includes `fallbackReason` when capture falls back from a faster engine (for example, `metadata-only` to `content`) so engine downgrades are never silent, and optional `forcedWhileInUse` (`string[]`, entries formatted as `"name (pid N)"`) when `--force` / `force: true` detached a busy Windows or macOS worktree while programs were using it. Saving a mounted worktree in which no file changed since the last save returns `unchanged: true` with zero bytes uploaded and the same generation, without pausing the worktree. A file counts as changed when it was written, created, deleted, renamed, or had its mode, owner, or links changed; reads, and the bookkeeping a filesystem writes when Atomic pauses, detaches, or mounts the image, don't count. The folders an operating system keeps at the top of a volume (`System Volume Information` and `$RECYCLE.BIN` on Windows; `.fseventsd`, `.Spotlight-V100`, `.Trashes`, and `.TemporaryItems` on macOS) are ignored. Atomic compares the files with the list of files it recorded from the saved or restored content itself, read from a copy that nothing else could write: on Linux, where the image folder can make quick (reflink) copies, a private copy of the disk image, read in the background; on macOS, Windows, and other Linux image folders, the detached image, attached read-only. File times never decide that a file is unchanged. Without such a list, a save runs in full: it pauses the worktree (or detaches it, or asks the host for a copy) and compares the image itself, and it returns `unchanged: true` only when the image's bytes match the last save; any other difference, even file system bookkeeping, stores a new generation. A save runs in full with `snapshots.mountHelper` or an SDK `mountController`, which record no list, when it starts while the list is still being read (such as right after a restore of a large worktree), and after the system clock moves back. A process that ends while a list is still being read loses it, so the next save runs in full; `atomic snapshots` commands end only once the lists they started are recorded, and a release save that keeps the worktree mounted (the save that ends a session) records its list before it returns. Includes `lowDiskSpace` (`{ dir, freeBytes, neededBytes, loopFile? }`) when the disk holding the worktree image has less free space than the image may still take plus `1 GiB`; when the image folder is stored in a loop file on another disk and that disk is the shorter of room, `loopFile` is that file and `dir` is the folder holding it; `AgentSession` then sets `notice` on that `snapshot_saved` event once per session. Includes `writtenWhileDetached` (`{ keptIn?: { folder, entries }, leftUnderMount?: { folder, entries } }`) when something was written into the worktree folder while the save had the image detached: `keptIn` names the new folder next to the worktree (only this user can open it) that keeps what the save took out, with those entries' paths (`1/NAME`, `2/NAME` when it looked more than once). None of it is put into the worktree, so saves don't include it until you move it there. `leftUnderMount` names entries the save couldn't take out, which the worktree's mount hides until it is unmounted. On Linux, `unchecked` (`{ folder, reason }`) says the save couldn't check the folder under the mount for files written just before it mounted the worktree again, and why. A session-end save puts the same facts in its `notice`.
- **Dirty-image protection (`force`):** A restore or rollback over an existing local image with unsaved edits (including writes made in the same second as a save or metadata-only writes), or over a target the worktree's record doesn't own, refuses by default with `chain-conflict`: automatic session open keeps local edits with `why: "kept"`, and an explicit restore suggests `atomic snapshots fork --new-chain` or `--force`. What counts as unsaved:
  - **Atomic's own mount:** only the image's files decide: the mounted worktree's file list, or, for a detached image, the file list it shows when Atomic attaches it read-only, compared with the list recorded from the saved content (a save that detaches the worktree records it the same way). The image file's own times never decide it, so a write made while the system clock was set back is still found.
  - **An image your mount controller or mount helper owns:** Atomic can't read its files, so only the content digest your host reports decides (see `imageDigest` below). Atomic records one when a save detaches the image to read it, and right after a restore places an image, and a restore, rollback, or recovery of an interrupted restore replaces or deletes the image only when your host reports the same digest again. A host that reports none, or an image that is still mounted, counts as possibly changed: an explicit restore or rollback refuses without changing it, whichever generation it asks for (a detached worktree is mounted again first, so a save or `fork --new-chain` can keep what it holds), and a recovery keeps both images. A worktree your controller reports unmounted is mounted again, or replaced when your host's `imageDigest` shows it untouched. Automatic session open still answers `current`.
  - **`force`:** pass `force: true` on `restoreSnapshot` or `rollbackSnapshot` (`--force` on the command line) to discard unsaved local edits.
  - **Image `mtime`:** while the worktree is paused during a save, Atomic sets the backing image file's modification time (`mtime`) 10 seconds in the past so same-second writes always advance it; external tools watching the image file's `mtime` shouldn't rely on it.
- **Raw unmounted image saves (`imagePath` without a mount controller):** When saving an explicit unmounted `imagePath` directly (with no `mountController` or `mountHelper`), Atomic doesn't pause any filesystem. The caller must ensure nothing writes to the image file during the save; Atomic checks the file's stat metadata before and after diffing and fails with `changed-during-save` if it changed.
- **Target verification (`verifyTarget`):** Pass `verifyTarget: true` on `saveSnapshot` to record the quiesced image's full SHA-256 (`diff.targetRawSha256`) in Manifest v3 so restores detect silent corruption loudly.
- **Upgraded 0.10.x sessions:** When `createAgentSession` opens a session that contains pre-0.11.0 `worktree_snapshot` entries (or `LEGACY_SNAPSHOT_TOMBSTONE_TYPE` tombstones) and has no 0.11 chain head yet, it automatically reports `{ status: "conversation-only", why: "older-format" }` instead of `{ status: "none" }`. Standalone `restoreSnapshot` calls report `{ status: "none" }` when no chain head exists.

## Mount controller and mount-helper protocol

By default, Atomic uses its built-in OS mount controller (Linux `mount` and `fsfreeze`, Windows `diskpart` and `Mount-DiskImage`, macOS `hdiutil`). Hosts running Atomic unprivileged can supply either an in-process SDK `SnapshotMountController` or an out-of-process privileged service through `snapshots.mountHelper` (`ATOMIC_SNAPSHOTS_MOUNT_HELPER` or `--mount-helper PATH`).

### In-process `SnapshotMountController`

Implement `SnapshotMountController` to override OS image creation, mounting, and quiescing:

- `mount({ imagePath, mountPoint, format, chain?, expect?, signal? })`: Attaches and mounts the disk image. Forward opaque `expect` to verify host-signed digests before attach.
- `unmount({ imagePath, mountPoint, format, chain?, force?, forceWhenOnlyHeldBy?, signal? })`: Detaches and unmounts the disk image (optionally returning `{ forcedWhileInUse?: string[] }` when `force: true` cut off open programs). `forceWhenOnlyHeldBy` lists process IDs that may keep the worktree busy without stopping the detach: when every program using the worktree is one of them, the built-in macOS and Windows controllers detach as with `force`. Atomic passes it only for the save that ends a session, with Atomic's own process, the processes that started it (the shell and any launcher in between), and processes it started; a custom controller may ignore it. On release saves (`reason: "release"` or `keepMounted: false`), if the diff, size check, upload, or head update fails after detaching, Atomic remounts the worktree with its edits intact; with a `checkpoint` controller, Atomic detaches the live mount only after the new head is stored.
- `checkpoint?({ imagePath, mountPoint, format, chain, generation, baseId, signal? })`: Atomically freezes, clones `imagePath` to a read-only copy, thaws immediately, and returns `{ fd?, clonePath?, handle?, attestation? }`. Turn-end snapshots are enabled whenever `checkpoint` is provided (on Linux mount helpers or any OS SDK `mountController`). Atomic diffs from `fd` (Unix) or `clonePath` (Windows) without holding a freeze across diffing or network uploads, and records opaque `attestation` verbatim in Manifest v3. When `checkpoint` returns an `attestation`, every save publishes a new generation, even when nothing changed: the generation reuses every stored chunk, uploads no data, and records this checkpoint's attestation, so each attested checkpoint has a generation of its own.
- `release?({ fd?, handle?, signal? })`: Cleans up the checkpoint clone after diffing finishes.
- `checkImage?({ path?, fd?, imagePath, format, signal? })`: Checks the file system in the copy a save is about to diff (the `checkpoint` copy, a frozen clone, or a detached image) and throws to refuse the save, so nothing is published from a damaged file system. The built-in Linux controller has no such check: every copy it saves is taken while the worktree is frozen with `fsfreeze` or after it is unmounted, and XFS replays a frozen copy's log when the restored image is next mounted.
- `freeze?`, `thaw?`, `createImage?`, `isMounted?`, `mountedImagePath?`: Optional fallback and inspection hooks when `checkpoint` isn't implemented (`mountedImagePath(mountPoint)` returns the backing image path or device mounted at `mountPoint`, or `undefined`). An SDK `mountController` that provides only `freeze` and `thaw` follows the same quick-copy rule as built-in Linux (requires reflink copy support in the image directory so writes never pause across diff or upload). A controller that detaches the worktree to save it should implement `isMounted` or `mountedImagePath`. Without them, Atomic can't confirm that the worktree is mounted when a session that saves at its end stops, so it skips the shutdown hooks of extensions the person added and says so, even when nothing was detached.
- `attachedDevices?(imagePath)`: Returns the devices the image is attached as, whether or not a folder shows its volume, or an empty list when it isn't attached; throws when it can't tell. The built-in controllers read the loop devices' backing files on Linux (`/dev/loop5`), `hdiutil info` on macOS (`/dev/disk5`), and `Get-DiskImage` on Windows. `atomic snapshots status --check` and `on` ask it before they delete their test image, so an image that a failed mount left attached isn't deleted from under it.
- `prepareMountPoint?(mountPoint)`: Makes the folder ready to mount at. Without it, Atomic creates the folder. The built-in Windows controller also removes a mount point whose volume is gone, which a crash or power cut leaves behind.
- `verifyMountIdentity?(context)`: Called before a save detaches the image. Throws `mount-mismatch` when the folder shows another image's volume. The built-in Windows controller implements it.
- `imageDigest?({ imagePath, mountPoint, signal? })` (experimental): Returns a digest of every byte of the image your controller owns, as it is now, or `undefined` when you can't tell. Atomic asks for one right after a save leaves the image detached and right after a restore places an image, and again before it replaces or deletes that image. Without it, a restore or rollback over an existing image refuses unless forced. A digest must meet these rules, because a matching one lets Atomic replace or delete the image:
  - **Collision-resistant:** hash the whole image with a hash such as SHA-256, so two images get the same digest only when they hold the same bytes. A value that different contents can share (a size, a time, a sample of blocks) can lose unsaved changes.
  - **Compared as exact strings:** Atomic never parses a digest and only compares two values your controller returned for the same image, so keep one algorithm and one encoding.
  - **Of exactly that image, detached:** return `undefined` unless the digest covers the image at `imagePath` as it is now, with nothing writing to it while you read it: for example, while it is attached. A digest your host keeps must be dropped once the image is attached again.

  For example, a controller whose images can only change while they are mounted. It reads every byte of the image on each call (about 20 seconds for a 20 GiB sparse image), so a real host should return a digest it already keeps, and it assumes one long-lived process that remembers what it mounted: after a restart, ask the operating system whether the image is attached, as `isMounted` does.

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

When `snapshots.mountHelper` is set to a Unix domain socket path (Linux and macOS) or Windows named pipe path, Atomic sends one newline-delimited JSON request per connection and reads one JSON response (plus an optional `SCM_RIGHTS` read-only file descriptor with `MSG_CMSG_CLOEXEC` on Unix).

The following table lists the JSON-line requests and responses for `snapshots.mountHelper`:

| Request `op` | Request fields | Response fields |
| --- | --- | --- |
| `attach` | `imagePath`, `mountPoint`, `format`, `expect?` | `{ "ok": true }` |
| `detach` | `imagePath`, `mountPoint` | `{ "ok": true }` |
| `checkpoint` | `imagePath`, `mountPoint`, `format`, `chain`, `generation`, `baseId` | `{ "ok": true, "handle"?, "attestation"?, "clonePath"? }` (and an `SCM_RIGHTS` read-only `fd` on Unix) |
| `release` | `handle?` | `{ "ok": true }` |
| `image-digest` | `imagePath`, `mountPoint` | `{ "ok": true, "digest": DIGEST }`, by the same rules as the controller's `imageDigest`; answer with an error (such as `attached`) when you can't tell |

A mount helper usually runs with privileges the agent's account doesn't have, so the paths in a request name an image; they authorize nothing. Before it attaches, detaches, checkpoints, or reads an image, the helper checks who connected (the socket's peer credentials, or the pipe client's account) and that `imagePath` and `mountPoint` are a pair it manages for that account, and answers any other request with an error such as `access-denied`. That way an `image-digest` request can't make the helper read an arbitrary file for the caller.

Error responses return `{ "ok": false, "code": ERROR_CODE, "message": MESSAGE }`. Atomic maps helper error codes `privileges`, `permission-denied`, and `access-denied` to `privileges`; `digest-mismatch`, `corrupt`, and `dirty-log` to `corrupt`; `not-mounted` and `not-attached` to `not-mounted`; `image-too-large` and `enospc` to `image-too-large`; and `checkpoint-timeout`, `busy`, and `attached` to `busy` (retryable). A `detach` answered with `not-mounted` or `not-attached` counts as done, since nothing is attached: for example, a `restore` into a folder this machine never mounted detaches first and then attaches. When a session ends, Atomic never asks a mount helper anything: a save through a helper copies the image without detaching the worktree, so the worktree stays mounted and every extension's shutdown hooks run as usual.

When a Windows host attaches worktree images through a mount helper running as another account (such as `SYSTEM`) while Atomic runs as a non-admin account, the helper must grant that agent account write access to the attached disk (Windows gives an attached VHDX the image file's ACL, so grant the agent account Modify on the image file before attaching). Inside the Atomic session, Git trusts the restored worktree automatically through Atomic's environment config (`GIT_CONFIG_COUNT` / `safe.directory`) for Atomic's own Git calls and tool shells; a `git` command run outside any Atomic session in that folder still reports `dubious ownership` and needs `git config --global --add safe.directory WORKTREE_DIR` for that account.

## `AgentSession` integration

The following methods and options integrate snapshots into a live `AgentSession`:

- **`createAgentSession({ snapshots, ... })`:** Accepts `SnapshotSdkOptions` (including `credential` / `baseCredential` callbacks and `mountController`) and returns `{ session, ..., snapshotRestore }`. Missing or invalid snapshot storage never rejects `createAgentSession`; it reports a `conversation-only` restore outcome and emits one plain notice so the session stays usable.
- **`session.snapshots.save({ reason?, stopBackgroundWork?, newChain?, signal? })`:** Refuses with `busy` while a turn is streaming, optionally stops background subagents and shells first (`stopBackgroundWork: true`), uploads durably, appends a small `custom` `"atomic.snapshot"` pointer to the session, and emits `snapshot_saved` or `snapshot_save_failed`.
- **`session.snapshots.status()` and `session.snapshots.head({ signal? })`:** Inspect requested (`on`) and effective (`active`) snapshot settings and head alignment for the live session.
- **`session.close({ snapshots: "save" | "skip", signal? })`:** Stops background work, saves a final `"release"` snapshot when `snapshots: "save"`, and disposes the session.
- **Automatic turn-end capture:** Runs after each turn that calls a file-writing tool (`bash`, `edit`, `write`, `powershell`, or an extension tool with `writesFiles: true`), and after each reply that calls no tool, so files you changed from your own shell since the last save are saved too (a reply after a turn that already saved in the same run is skipped, so writes a background process started by that turn makes after its save wait for the next save; a save that finds the worktree's files unchanged uploads nothing). It runs only when a quick point-in-time copy is available: on Linux when the image directory supports reflink copies (probed directly in `snapshots.imageDir`), or when a host `mountHelper` or SDK `mountController` implements `checkpoint`. On Linux directories without reflink (ext4, XFS `reflink=0`, tmpfs), Windows, and macOS, turn-end capture stays off (`turnEndSupported: false`); snapshots save when the session sleeps or closes (`session.close({ snapshots: "save" })`), and when a person quits the terminal UI (`/quit`) or an `atomic -p` run ends. That last save keeps the worktree mounted (`reason: "release"`, `keepMounted: true`) and reports a failure once, as a `snapshot_save_failed` event with a notice.

## RPC commands and events

The following table lists every snapshot command and streamed event in RPC mode:

| Command or event | Wire shape | Behavior |
| --- | --- | --- |
| `set_snapshots` | `{ "type": "set_snapshots", "on"?, "storage"?, "chain"?, "credential"?, "scope"?, "persist"? }` | Updates session-scoped snapshot configuration (default `persist: false`, reporting `source: "rpc"`) or persists to `settings.json` when `persist: true` (writing `snapshots.on` and removing any leftover 0.10.x `snapshots.enabled`). Refuses `enabled` (directing you to `on`) and unsupported fields such as `encryption` (configure encryption through `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `settings.json`, or the SDK before session start) instead of ignoring them. Rotates in-memory host credentials without writing secrets to disk. When snapshots are active afterward, runs a storage write/read check (up to 15 seconds) and returns `check` (`{ ok: boolean, code?: string, message: string, latencyMs?: number }`) and `lastCheck` without changing `active` or `configError` on refusal. |
| `save_snapshot` | `{ "type": "save_snapshot", "reason"?: "manual" \| "release", "stopBackgroundWork"?, "newChain"? }` | Runs `session.snapshots.save(...)` and responds only after objects, manifest, and chain head are durable. |
| `list_snapshots` | `{ "type": "list_snapshots", "chain"? }` | Returns `{ chain, head?, generations }` for the active or named chain. |
| `rollback_snapshot` | `{ "type": "rollback_snapshot", "to": NUMBER_OR_ID, "chain"? }` | Rolls back the active or named chain to generation `to`, mounting before publishing `head + 1`. |
| `fork_snapshot` | `{ "type": "fork_snapshot", "fromChain"?, "newChain"?, "generation"?, "snapshotId"?, "chain"? }` | Forks a stored generation or the current local worktree into generation 1 of a target chain. |
| `get_state` | `data.snapshots` | Reports `on` (requested), `active` (effective: `true` only when `on` is `true` and valid storage is configured), `source`, `storage`, `storageType`, `storageSource`, `chain`, `chainSource`, `engine`, non-secret `credential` summary, `last` snapshot info, `lastCheck` (`{ ok: boolean, code?: string, message: string, at: string }`, recording the session's last storage check or save), and `configError` when misconfigured. |
| `snapshot_saved` | `{ "type": "snapshot_saved", "reason", "report", "notice"? }` | Emitted after every durable save (automatic turn-end, manual, or release); carries an optional `notice` once per session when `report.lowDiskSpace` triggers. |
| `snapshot_save_failed` | `{ "type": "snapshot_save_failed", "reason", "report", "notice"? }` | Emitted once per error code (until a save succeeds or `set_snapshots` changes settings) when a save fails, conflicts, or is rejected as `busy`; carries optional `notice` and `report.error` (`{ name, code, message, retryable, conflict?, headGeneration?, expectedGeneration?, headUpdatedAt? }`). |
| `snapshot_restored` | `{ "type": "snapshot_restored", "report", "notice"? }` | Emitted once per session after a mode subscribes (interactive mode emits it only when it has a `notice` to show), carrying the session open report (`restored`, `current`, `none`, or `conversation-only` with `why` and `message`) plus optional `notice` (the line shown in interactive mode or written to stderr in print mode). For restore progress updates in the SDK, pass `onProgress` to `restoreSnapshot`. |

## `SnapshotError` codes {#errors}

Every snapshot failure throws or returns a `SnapshotError` with a stable `code`, plain `message`, and `retryable` boolean. The following table lists every `SnapshotError` code:

| `code` | `retryable` | Meaning |
| --- | --- | --- |
| `snapshots-off` | `false` | A save was requested while snapshots are off. |
| `no-storage` | `false` | Snapshots are requested on, but `snapshots.storage` is unset on every layer. |
| `bad-storage-url` | `false` | `snapshots.storage` or `snapshots.baseStorage` failed to parse or uses an unsupported scheme (such as `postgres://` or `sqlite://`). |
| `credential-in-config` | `false` | A credential, SAS query string, or credential file key was placed in `settings.json` or a storage URL. |
| `invalid-setting` | `false` | A `snapshots.*` setting, environment variable, `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` token, encryption key, or runtime option has an invalid value. This includes an image path (`--image`, `imagePath`) outside `snapshots.imageDir` given to `init`, `restore`, `rollback`, or `fork` into a folder, or one inside it that goes through a link (a linked folder, or a link at the path itself), which is refused before anything changes; choose a path inside `snapshots.imageDir` or set `snapshots.imageDir` to the image's folder. When Atomic's own disk tools attach the image (no `mountHelper` or `mountController`), such a path must also end in this machine's image extension (`.img` on Linux, `.vhdx` on Windows, `.sparseimage` on macOS); the message names the path to use. A save or restore of a worktree that an earlier build set up with its image outside `snapshots.imageDir` also fails with it, giving the `atomic snapshots save --worktree DIR --image PATH` command that saves that worktree; restore the chain into a new folder afterwards to keep working with an image inside `snapshots.imageDir`. |
| `credentials-missing` | `false` | The configured credential file doesn't exist (access withdrawn), an optional cloud auth SDK isn't installed, or the ambient cloud chain found no identity. |
| `credentials-invalid` | `false` | The credential file is empty, malformed JSON, wrong `type` for the storage URL, or has a non-ISO-8601 `expiresAt`. |
| `credentials-expired` | `true` | The host credential remained expired after one reread and retry. |
| `access-denied` | `false` | Storage rejected the operation with HTTP `403` outside credential expiry. |
| `unreachable` | `true` | Network or storage endpoint unreachable after retries, or the request for a cloud identity token (Azure managed identity, AWS instance metadata, or the Google metadata server) timed out or failed on the identity endpoint's side; the message then names the token request. |
| `throttled` | `true` | Storage returned HTTP `429` or `503` after automatic jittered retries, or the identity endpoint throttled the token request. |
| `no-chain` | `false` | Standalone `restore` or `head` ran without a local chain marker or configured chain (`--chain` or `ATOMIC_SNAPSHOTS_CHAIN`), or a CLI `restore` that names a chain (`--chain`) or a folder (`--into`) found no snapshots of the chain in the storage (an empty chain or a mistyped ID): it restores and creates nothing, and the message names the chain, the storage, and `atomic snapshots list --chain CHAIN_ID`. A restore that names neither, a session open, and the SDK report `status: "none"` instead. |
| `chain-conflict` | `false` | Carries `conflict`: `"head-advanced"` when another writer advanced the store head (with `headGeneration`, `expectedGeneration`, and `headUpdatedAt`), or when `newChain: true` targets an existing live head; `"head-missing"` when the local marker has generation `>= 1` but storage has no head for that chain. Auto-recover with `newChain: true` only when `conflict === "head-missing"`. |
| `base-unavailable` | `false` | The requested `baseId`, or an object a generation needs, isn't found in storage. When `snapshots.storage` changed after `init`, a save names the storage the worktree was set up with, where its base still is: set `snapshots.baseStorage` (or `--base-storage`) to that storage, or set `snapshots.storage` back to it. |
| `generation-pruned` | `false` | A rollback or fork named a generation that `snapshots.keepGenerations` no longer keeps. The message names the oldest generation still kept; `atomic snapshots list` shows the rest. |
| `generation-not-found` | `false` | A restore, rollback, or fork named a generation newer than the chain's head, or a snapshot ID that isn't in its history. The message names the newest generation; `atomic snapshots list` shows the rest. A generation or snapshot ID named on a chain that has no snapshots in the storage fails with it too, saying the chain has none, where a restore that names neither reports `none`. |
| `generation-not-head` | `false` | `atomic snapshots restore` named a generation (or snapshot ID) older than the chain's head. Nothing was restored and the chain wasn't changed. The message gives `atomic snapshots fork --from-chain CHAIN_ID --generation N --into DIR` to look at that generation, and `atomic snapshots rollback --generation N --worktree DIR` to move the chain back to it. `restoreSnapshot` and `rollbackSnapshot` in the SDK still restore an older generation and publish it as the new head. |
| `state-folder-not-private` | `false` | `snapshots.imageDir` or a worktree's state folder inside it is a link, is owned by another account, or can be written by another account, or another account could rename or replace a folder above it (one it owns, can write, or, on Windows, can delete or change the permissions of). Access control entries count too: on macOS an entry giving another account `add_file`, `add_subdirectory`, `delete`, `delete_child`, `writesecurity`, or `chown`, and on Linux any named entry on a folder only your own group can write. The folder and every folder above it must be on a local disk whose file system keeps the permissions Atomic checks: on Linux ext4, XFS, btrfs, tmpfs, F2FS, bcachefs, overlayfs, ZFS, or the read-only SquashFS, EROFS or ISO 9660 (not NFS, SMB, FUSE, 9p or another network or userspace file system); on macOS an APFS or HFS+ volume with the `local` flag (not SMB, NFS, AFP, WebDAV or macFUSE); on Windows an NTFS or ReFS volume on a local drive (not a `\\server\share` path or a mapped network drive). On a network share the server decides who can change a folder, so one there is refused; snapshot storage (`file://`, `s3://`, …) can still live on a network share. Overlayfs (a container's root file system) is accepted on the same owner and permission checks, which see the overlay's permissions, not its layers (on a host where `/proc/self/mountinfo` shows the layer folders, Atomic checks those too and refuses one another account could change): whoever can write the layer folders (for Docker and containerd, the host's root account and whoever controls the engine, such as the `docker` group; for rootless Podman or Docker, the host account that runs it; for a layer on a network share, anyone who can write the share) can still change a state folder (see [Who can change the snapshot state folders](/worktree-snapshots#state-folder-security)). On Windows a link (junction or symbolic link) anywhere on the path is refused, and the stock `C:\`, `C:\Users`, your profile folder, and ReFS and Dev Drive roots pass. A folder Atomic can't check is refused too. Atomic creates these folders private to you (`0700` on Linux and macOS; on Windows only you, `SYSTEM`, and `Administrators`), checks the folders above before it creates anything, and never changes a folder it didn't create. The message names the folder and the command that fixes it (`chmod go-w`, `chmod g-w`, `chmod -a#`, `chown`, or `icacls`), or tells you to choose a folder under your home folder or on a local disk. |
| `wrong-base` | `false` | A supplied or cached base image failed size or SHA-256 verification before diff or apply, or a worktree image's size differs from its base's, so it can't be saved. |
| `os-mismatch` | `false` | The snapshot's `os` or `imageFormat` doesn't match this machine (same-OS restore only). |
| `privileges` | `false` | Mounting, freezing, or creating an image requires root/`sudo -n` (Linux), Administrator (Windows), or access to `snapshots.mountHelper`. Inside a Linux container missing `/dev/loop-control`, the loop devices (`/dev/loop0` and so on), or `CAP_SYS_ADMIN`, or whose AppArmor profile blocks mounts, the error says which and gives the fix: `--privileged`, or `--cap-add SYS_ADMIN --device /dev/loop-control --device /dev/loop0` through `--device /dev/loop7` with `--security-opt apparmor=unconfined`, or `snapshots.mountHelper`. See [Run snapshots in a container](/worktree-snapshots#containers). |
| `missing-tool` | `false` | A program Atomic runs for snapshots isn't installed or isn't on `PATH`, such as `mkfs.xfs` (the `xfsprogs` package) or `git` on Linux. The message names each missing program, its package, and what Atomic runs it for, and on Linux gives the command that installs it on this distribution (`apt-get`, `dnf`, `yum`, `apk`, `pacman`, or `zypper`). `atomic snapshots base create` looks for `mkfs.xfs` and (with `--repo`) `git` before it makes anything, and `atomic snapshots on` and `status --check` look for `mkfs.xfs`, so each names every missing program at once. |
| `image-too-large` | `false` | The snapshot diff exceeded `snapshots.maxDiffBytes`, a prepared base exceeded the 1 TiB (`1099511627776`-byte) cap, the disk holding `snapshots.imageDir` can't hold a new, restored, or forked image at its full size plus `1 GiB` spare, the mount helper reported out-of-space, or storage returned `size-limit-exceeded` (such as S3 presigned 5 GiB limit). |
| `not-mounted` | `false` | A freeze, checkpoint, or save targeted a directory that isn't a mounted snapshot worktree (or resides on the same filesystem device as its backing image). On `save`, the error states that the directory isn't a snapshot worktree and prints the `base create` and `init` commands to make one. A save that keeps the worktree mounted (including a turn-end, manual, or CLI save) also fails with it when the worktree's folder isn't mounted, for example after a release save or a session closed with a save detached it, after a restart, or after the disk holding the image filled up (when under 256 MiB is free, the message says the disk is full and on Windows that Windows detached the image), or when mounting the image again after detaching it failed (nothing is saved); every case names the folder and the recovery command from outside the folder (`atomic snapshots restore --chain CHAIN_ID --into WORKTREE_DIR`, using PowerShell `Set-Location -LiteralPath 'PARENT_DIR' -ErrorAction Stop; ...` on Windows). That restore mounts the worktree's own image again and keeps its unsaved changes (it reports `current` with `mountedAgain`). When another worktree or machine saved a newer generation of the chain since, it still mounts the image again with its unsaved changes, then fails with `chain-conflict` (`head-advanced`) naming that generation and the `atomic snapshots fork --new-chain --worktree WORKTREE_DIR` and `atomic snapshots restore --chain CHAIN_ID --into WORKTREE_DIR --force` commands. `snapshotStatus` reports such a folder as `notMounted` with the same message. |
| `no-quick-copy` | `false` | A live-mounted SDK save (`saveSnapshot` without `reason: "release"`) ran on a directory whose filesystem can't make a quick reflink copy (such as ext4, XFS `reflink=0`, tmpfs, or non-reflink overlayfs). Save on sleep or close (`reason: "release"`; add `keepMounted: true` to detach, save, and mount the worktree again), run `atomic snapshots save --worktree DIR` from outside the worktree (which does the same), or place `snapshots.imageDir` on XFS (`reflink=1`) or btrfs. |
| `target-not-empty` | `false` | Mounting a fresh worktree image (`init` or `restore`) targeted a folder that already contains files; names the folder and sample entries and directs you to empty it or choose another folder (SDK hosts can pass `force: true`). |
| `storage-not-found` | `false` | The configured bucket or container doesn't exist in the storage service. `atomic snapshots status --check` reports this as `configError` with `active: false`. |
| `no-space` | `false` | The disk that holds `file://` snapshot storage, or a file Atomic was writing such as the worktree image folder, is full, or cloud snapshot storage answered that it's full or over its quota (HTTP `507`, or an S3-compatible server's storage-full or quota code); the message names it. Nothing was saved. Free space on that disk or in that storage, or raise the storage's quota; chunks a stopped save already stored are deleted by `atomic snapshots collect` after the grace period. On macOS and Windows, a save refuses with `no-space` before it detaches the worktree when the image's disk can't take what the save may write plus `1 GiB` spare. |
| `request-rejected` | `false` | The storage service rejected the request as malformed or disallowed by bucket or container configuration. `atomic snapshots status --check` reports this as `configError` with `active: false`. |
| `corrupt` | `false` | A stored object, manifest, base record, `.bdiff` chunk, identifier, or reconstructed image failed validation or SHA-256 verification; or, on save, the worktree's file system failed the check before upload or reported a write error since it was mounted (mount it again to clear the write error). |
| `busy` | `true` (except shell-inside-worktree CLI refusals: `false`) | `save` ran while a turn was streaming, another init, save, restore, rollback, or fork of the same worktree folder is running (each holds the folder's OS advisory lock from before it reads the chain head or checks the folder to its end; the message names the running one and its process, as in `Another save of the worktree at DIR is running (atomic, pid N). Wait for it to finish, then run the command again.`), another restore holds the lock for the target image, the mount helper reported an active checkpoint or attach lock, a CLI `restore` or `rollback` needed to detach a mounted worktree your shell is inside on Linux or macOS (printing `cd PARENT_DIR && atomic snapshots ...`), another program still holds the mounted worktree open during detach, or, on Windows, another program opened the worktree's image file while the save detached it (nothing is saved; the save mounts the worktree again, or names the command that does). On Linux and macOS, blocking programs are listed as `name (pid N)` (with control characters replaced by `?` and names capped at 64 characters). On Windows, PowerShell inside the worktree doesn't block `save`, `restore`, or `rollback` when no other program holds a handle inside it; when another program holds an open file or runs from inside the worktree, Windows Restart Manager names it as `name (pid N)`, and when a shell (`cmd.exe`, Git Bash), editor, or watcher holds only a folder handle—which Restart Manager can't see—the message prints a hint naming those common causes instead. On Linux without a quick copy, a save that keeps the worktree mounted and can't detach it pauses the worktree to copy its image instead (after trimming its free space with `fstrim`), resuming it within 10 seconds of the pause; it fails with `busy` when the copy can't finish by then or there is no room for it (a CLI `save` run from inside the worktree then also prints `cd PARENT_DIR && atomic snapshots save ... --worktree DIR`). A save also fails with `busy` when the worktree is already paused, naming the `sudo fsfreeze --unfreeze` command that resumes it. |
| `path-collision` | `false` | The repository has paths that differ only in letter case (Windows NTFS) or Unicode normalization (macOS Case-sensitive APFS), which the worktree image's filesystem stores as one name. `atomic snapshots base create --repo` refuses before checking out and names each colliding group; rename one path of each pair in the repository. |
| `mount-mismatch` | `false` | Windows only. The worktree folder shows another disk image's volume, or another attached image has this image's disk identity (two worktrees of one snapshot chain attached at once). Nothing is attached or saved. The message names the other image or volume and the fix: close the session that uses the other worktree, fork one into a new chain with `atomic snapshots fork`, or remove a leftover mount point with `mountvol FOLDER /D` in an administrator shell. |
| `restore-incomplete` | `false` | An earlier restore crashed mid-flight, or stopped without knowing which image belongs at the path, and left `restore.json` behind; rerun `restore` before saving. |
| `changed-during-save` | `true` | The backing image file changed while diffing outside a checkpoint; chain head wasn't advanced. |
| `io` | `false` (`true` on Windows antivirus-held rename timeout, and when a storage object changed while it was read) | Underlying filesystem, `mkfs.xfs`, `diskpart`, `hdiutil`, or helper I/O failure. Also returned, with `retryable: true`, when an object in snapshot storage changed while Atomic was reading it; run the command again. On Windows, if another program (such as real-time antivirus or search indexing) keeps a newly written image open (`EPERM`, `EBUSY`, or `EACCES`) while moving it into place, Atomic retries for about 7 seconds before failing with `retryable: true`, naming the file and suggesting excluding `snapshots.imageDir` from real-time scanning. |

## Storage layout and garbage collection

Every snapshot object lives under the configured `snapshots.storage` prefix (and prepared bases may optionally live under `snapshots.baseStorage`):

- **`bases/BASE_ID.json`:** Prepared repository base metadata (`version: 1`, `baseId`, `os`, `arch`, `imageFormat`, `imageBytes`, `rawSha256`, `rawSha256SegmentStates`, `compactKey`, `compactSha256`, `compactBytes`, `compactEncoding`, `compactRawSha256`, `compactRawBytes`, `envHash`, sanitized `repoUrl`, `head`, `blueprintHash`, `createdAt`). A machine that downloads a base admits it to its base cache only after the SHA-256 of every byte of the image equals `rawSha256`. `rawSha256SegmentStates` (one entry per whole GiB of the image, 19 for a 20 GiB image) lets that check run one GiB per CPU core. A wrong entry makes the check fail, so it is never trusted. A base prepared without it is checked in one pass.
- **`bases/sources/SOURCE_DIGEST.json`:** Source-keyed index written by `prepareSnapshotBase` / `atomic snapshots base create` (when client-side encryption is off) so repeating `base create` for the same repository, commit, branch, image size, environment hash, OS, and architecture reuses the existing `BASE_ID` without hashing or uploading another image.
- **`data/sha256/XX/SHA256`:** Immutable content-addressed objects (compact no-base `.bdiff` base images and 8 MiB logical-bucket `.bdiff` chunks, compressed with zstd level 1 by default).
- **`manifests/SNAPSHOT_ID.json`:** Immutable Manifest v3 JSON naming `version: 3`, `chain`, `snapshotId`, `generation`, `baseId`, `createdAt`, `os`, `arch`, `imageFormat`, `imageBytes`, optional opaque `attestation` (only on a generation a save recorded through the mount helper's `checkpoint`), `base`, `diff` (chunks, range count, sizes, `rawBdiffSha256`, optional `targetRawSha256`), `engine`, `rolledBackFromGeneration` (only on a generation a rollback published), `forkedFrom` (only on generation 1 of a forked chain, which has an empty history), chronological `history[]`, and flat `blobs[]`. `imageBytes` always equals `base.imageBytes` and is at most 1 TiB. A manifest that breaks these rules, doesn't match the checksum its chain head recorded, or isn't valid JSON is reported as `corrupt` with the chain and generation it belongs to.
- **`heads/CHAIN_ID.json`:** Conditional compare-and-swap chain head (`version: 1`, `generation`, `writerId`, `snapshotId`, `manifestKey`, `manifestSha256`, `baseFingerprint`, `updatedAt`).
- **`locks/gc-LOCK_ID.json`:** Coordination lock written by operator garbage collection runs.

Local machine state lives outside the mounted worktree so guest processes can't overwrite markers or cached bases:

- **`snapshots.baseCacheDir` (default `~/.atomic/agent/snapshot-bases`):** Read-only (`0444`) cached base images scoped per store URL (`STORE_HASH/RAW_SHA256.EXT`) and atomic stat stamps (`STORE_HASH/RAW_SHA256.stamp.json`) storing `(dev, ino, size, mtimeNs, ctimeNs, mode)` plus the last 24-hour idle re-verification timestamp. Scoping by store URL ensures a base cached from one store is never reused for another.
- **`snapshots.imageDir` (default `~/.atomic/agent/snapshot-images`):** Active sparse worktree images, `mounts.json` (mount-point index), `WORKTREE_ID/chain.json` (local chain and generation fence), and `WORKTREE_ID/restore.json` (in-flight restore guard).

In the preceding paths, `STORE_HASH` is the first 16 hex characters of `sha256(storeUrl)`, `RAW_SHA256` is the base image's SHA-256 hex digest, `EXT` is `.img`, `.vhdx`, or `.sparseimage`, and `WORKTREE_ID` is `wt-` and 24 hex characters derived from the mount point (chain IDs that Atomic mints start with `chain-` instead).

The save and restore hot path uses only get-by-key, head-by-key, conditional create (`If-None-Match`), metadata re-stamp (`touch`), and conditional head compare-and-swap (`If-Match`) — zero `list` or `delete` calls, so prefix-scoped read/create/write credentials (`sp=rcw`) work directly.

Run `atomic snapshots collect [--dry-run] [--grace SECONDS] [--no-active-writers] [--storage URL] [--credential-file PATH] [--json]` from an operator identity with list and delete permissions. Collection marks every live chain head, every retained generation in each chain's history, and every published `bases/BASE_ID.json` record across two mark passes, prunes superseded version-3 manifests past the grace window, and deletes unreferenced data objects older than `--grace` seconds on the storage service's clock (default `3600` seconds). Passing `--grace` under `1800` seconds (including `0`, except with `--dry-run`; exits `1` without deleting) or collecting on a store that can't refuse a stale delete (which exits `3` with `conditional-delete-unsupported` without deleting) requires `--no-active-writers` (SDK `noActiveWriters: true`), an explicit assertion that no machine is saving snapshots to that storage during collection. See [Stores that can't refuse a stale delete](/worktree-snapshots/cloud-storage#stores-that-cant-refuse-a-stale-delete).

## Platform details and state-folder security {#platform-details}

The following platform behaviors apply to Atomic's built-in mount controllers and local state-folder checks:

- **Linux with reflink (`xfs-raw` on XFS `reflink=1`, btrfs, or overlayfs backed by XFS `reflink=1`):** Atomic probes `snapshots.imageDir` with a test reflink copy rather than guessing by filesystem name. Writes pause only for flush and clone, never across diff or upload. A separate guard process ensures a killed save never leaves the worktree paused. Works on Ubuntu 22.04 (`xfsprogs 5.13`) and newer. Inside an unprivileged container missing `/dev/loop-control` or `CAP_SYS_ADMIN`, Atomic fails up front with `privileges` suggesting `--privileged` or `snapshots.mountHelper`.
- **Linux without reflink (`xfs-raw` on ext4, XFS `reflink=0`, tmpfs):** Automatic turn-end saves stay off so saves never freeze the worktree across a full content diff (SDK live-mounted manual saves without `reason: "release"` return `no-quick-copy`). CLI `save`, `/quit`, and end of `atomic -p` detach, save, and mount again—or trim free space (`fstrim`) and pause for at most 10 seconds to copy the image if busy. Release saves remount the worktree with your edits intact if diff, size check, upload, or head update fails. Sparse copies preserve holes so disk usage stays proportional to written data.
- **Windows (`vhdx-ntfs` on local NTFS, ReFS, Dev Drive):** Uses built-in `diskpart` and Storage module `Mount-DiskImage` / `Dismount-DiskImage` (no Hyper-V PowerShell module required). Atomic grants the current user Modify on the VHDX before attaching and passes `safe.directory` to its own Git shells without editing `~/.gitconfig` (external terminals waking a worktree from another machine run `git config --global --add safe.directory WORKTREE_DIR`). `base create --repo` refuses case-colliding paths (`path-collision`) and excludes `System Volume Information` and `$RECYCLE.BIN` in Git automatically. Each image attached by the built-in controller gets a disk identity derived from its snapshot chain (custom `mountController` / `mountHelper` owns its own image bytes), so a folder never shows another chain's files even after a crash or power cut (Atomic removes dangling mount points before reusing the folder), and two worktrees of one chain can't be attached at once (`mount-mismatch`). When real-time antivirus or search indexing holds a newly written image open during `init` or a copy, Atomic retries moving it for about 7 seconds before failing with retryable `io` suggesting excluding `snapshots.imageDir` from real-time scanning.
- **macOS (`apfs-sparseimage` on local APFS or HFS+ startup disk):** Uses unprivileged `hdiutil` and formats images as **Case-sensitive APFS** (matching Linux and Git, refusing only Unicode-normalization collisions with `path-collision`). Place the worktree, `snapshots.imageDir`, and `snapshots.baseCacheDir` on the macOS startup disk (macOS refuses mounting images on some volumes such as exFAT or case-sensitive APFS volumes). `.fseventsd`, `.Spotlight-V100`, `.Trashes`, and `.TemporaryItems` are ignored by Git automatically.
- **State-folder ownership, local disks, and overlayfs:** `snapshots.imageDir`, each worktree state folder, and every ancestor folder must belong to you or root (on Windows: you, `SYSTEM`, Administrators, or TrustedInstaller) with no write, rename, or replace access for other accounts, and must live on a local disk (not NFS, SMB, FUSE, 9p, AFP, WebDAV, mapped network drives, FAT, or exFAT; Linux also accepts read-only SquashFS, EROFS, and ISO 9660, which nobody can change through the mount, though whoever can write the image file or device behind one can change what it shows; snapshot storage itself can still live on a network share). On Windows, an NTFS data volume formatted with `Format-Volume` gets a root owned by `NETWORK SERVICE` and is refused (`state-folder-not-private`); keep `snapshots.imageDir` under your profile, use a Dev Drive or ReFS volume, or set Administrators as root owner from an Administrator shell (`icacls 'D:\' /setowner '*S-1-5-32-544'`, replacing `D:` with the drive). Links and junctions anywhere on the Windows path are refused. On Linux, overlayfs is accepted on the same owner and permission checks, and on a host where `/proc/self/mountinfo` exposes the layer folders (`lowerdir`/`upperdir`), Atomic checks those too; see [Who can change the snapshot state folders](/worktree-snapshots#state-folder-security) for container layer trust boundaries and sync-client guidance.

## Upgrading from Atomic 0.10.x {#upgrading-from-atomic-010x}

Atomic 0.11.0 doesn't migrate Git-patch snapshots written by 0.10.31 or earlier:

- **Off by default after upgrade:** Upgrading from 0.10.x leaves worktree snapshots off until you turn them on with `atomic snapshots on --storage URL`. A leftover 0.10.x `snapshots.enabled: true` in `settings.json` is ignored and never counts as requested, even after `snapshots.storage` is configured; `atomic snapshots status` prints `Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off` with one notice, interactive and print sessions show the notice at most once per session while the key exists, and `atomic snapshots on` or `off` writes `snapshots.on` and removes `snapshots.enabled`.
- **Lazy background deletion:** When you open a session containing pre-0.11 `worktree_snapshot` entries, Atomic opens the entire conversation, branches, and fork links intact and prints one plain notice that older-format saved files aren't restored. Old snapshot entries are replaced in place in the background after your first prompt—never during startup and never holding the first prompt—with lightweight `custom` tombstones (`customType: "atomic.snapshot.removed"`), and old blob rows are removed only after a resumable background sweep tombstones every legacy entry and a 1-hour grace period has passed. The background sweep marks each session with old entries as it finds it: its latest entry, revision and recorded modification time, the same for any fork that reads its history, and the time of the mark. Every Atomic process using the store shares the mark, and only a change to the session replaces it. The sweep replaces the session's old entries only once a later look finds it unchanged at least 24 hours after the mark: on PostgreSQL measured on the server's clock, at the mark and at the look; on SQLite on the machine's clock, with two looks of one Atomic process at least 15 minutes apart on that process's own clock also finding it unchanged. A time an older client recorded only tells that its session may have changed, never how long ago, so a session an older client keeps using is never cleared, whatever its clock says. On SQLite, a forward step of the machine's clock can shorten the 24 hours, but only for a session nobody has changed for at least 15 minutes.
- **Mixed-version safety:** Older 0.10.31 clients sharing the same database still open tombstoned sessions cleanly (conversation-only), while 0.10.31 clients that keep writing old snapshots have those entries cleaned up later by 0.11.0.
- **Removed settings:** Old `settings.json` keys (`snapshots.enabled`, `snapshots.includeUntracked`, `snapshots.includeIgnored`, `snapshots.maxFileBytes`, `snapshots.maxSnapshotBytes`, `snapshots.exclude`, `snapshots.baseFrom`, `snapshots.fullEvery`, `snapshots.pool`, `snapshots.autoCollect`, `snapshots.collectIntervalSeconds`, `snapshots.graceSeconds`, and `resume.setupCommand`) don't crash Atomic; `atomic snapshots status` prints one plain notice per key naming its replacement (see [Settings](/settings#snapshots)).
