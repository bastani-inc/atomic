# Disk-Image Worktree Snapshots on Cognition's `blockdiff` — Design Document

## 1. Overview and architecture

Atomic 0.11.0 replaces pre-0.11.0 per-file Git-patch worktree snapshots stored in SQLite and PostgreSQL with an opt-in, three-layer disk-image snapshot architecture built on a vendored copy of Cognition's [`blockdiff`](https://github.com/CognitionAI/blockdiff) (pinned at commit `8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c`; see `crates/blockdiff/NOTICE` and `crates/blockdiff/README.md`) and pluggable external object storage (`snapshots.storage`: Azure Blob Storage and ADLS Gen2, Amazon S3 and S3-compatible stores, Google Cloud Storage, or an explicit local `file://` directory).

The three layers separate host, repository, and session state:

1. **Host OS image (read-only):** Owned by the host or workstation; never snapshotted by Atomic.
2. **Prepared repository base (`bases/BASE_ID.json` + compact no-base `.bdiff`):** One content-addressed sparse disk image per repository, environment, and OS (`xfs-raw` on Linux, `vhdx-ntfs` on Windows, `apfs-sparseimage` on macOS). Stored once as a compact no-base `.bdiff` (compressed with zstd level 1 by default) in `snapshots.storage` or an optional separate read-only `snapshots.baseStorage`, and cached locally at mode `0444` under `snapshots.baseCacheDir` scoped per store URL (`STORE_HASH/RAW_SHA256.EXT`, where `STORE_HASH` is the first 16 hex characters of `sha256(storeUrl)`). Cold wakes verify the downloaded compact object byte-for-byte without hashing all 20 GiB of sparse zeros.
3. **Per-session chunked diffs (`manifests/SNAPSHOT_ID.json` + 8 MiB chunks + `heads/CHAIN_ID.json`):** Each save quiesces the mounted worktree disk image, diffs it against its prepared base, splits differing ranges into fixed 4 KiB-aligned 8 MiB logical buckets, compresses each chunk with zstd level 1, uploads only new content-addressed chunks, re-stamps reused objects, writes an immutable Manifest v3, and advances the fenced chain head with conditional compare-and-swap.

### Core behavioral guarantees

1. **No snapshot data in the session database.** SQLite, PostgreSQL, and JSONL session stores keep conversations and at most a small `custom` pointer (`customType: "atomic.snapshot"`, under 2 KiB) referencing the storage URL, manifest key, manifest SHA-256, and base identity. All bases, chunks, manifests, and heads live in external object storage.
2. **Opt-in by default and uniform effective-on gating.** `snapshots.enabled` defaults to `false` on fresh installs and stays effectively off after upgrading from any 0.10.x release—even when a 0.10.x `settings.json` contains `"snapshots": { "enabled": true }` without `snapshots.storage`. Across every surface (`settings.json`, CLI, env, SDK, RPC), snapshots take effect (`requested: true` and effective `enabled: true` in status and `get_state`) only when requested on and backed by valid, configured snapshot storage. Otherwise Atomic writes zero snapshot data anywhere (no local fallback, no temporary blobs, nothing in the session database), emits one clear notice naming how to configure storage on that surface, and continues the session normally. Unreachable or unauthorized storage at save time skips that save with one notice and retries on the next save without falling back locally.
3. **Exact, verified, same-OS restore.** Restores verify that `manifest.os` and `manifest.imageFormat` match the local platform before touching mounts or heads (`os-mismatch` continues conversation-only). Base images are verified by size and SHA-256 at admission, guarded by full stat stamps and daily idle re-verification, and every downloaded chunk and manifest is SHA-256 verified before `blockdiffApply` produces a writable (`0600`) worktree image.
4. **Crash-safe sleep, wake, rollback, and fork.** Normal wakes are claim-free and leave the store head at generation `G`. Saves advance `G` to `G + 1` with compare-and-swap fenced on `(chain, generation, snapshotId, manifestSha256)`. Restores refuse to overwrite an existing dirty or unowned local image unless `force: true` (`--force`) is explicitly passed; interrupted restores leave `IMAGE_DIR/WORKTREE_ID/restore.json`, which blocks `save` with `restore-incomplete` until a clean restore completes. Explicit rollbacks (`--generation N`) mount and verify the target image first—allowing a privileged mount helper to validate signed expected digests—before publishing `head + 1`. Forks copy missing base and chunk objects before publishing generation 1 and refuse if the target chain already has a live head.
5. **Least-privilege writer hot path and host isolation.** Capture and restore run only get, head, conditional create (`If-None-Match`), metadata re-stamp (`touch`), and conditional head compare-and-swap (`If-Match`)—zero `list` or `delete` calls—so prefix-scoped read/create/write credentials (such as Azure user-delegation SAS with `sp=rcw`) work directly. Hosts set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` so untrusted workspace or user `settings.json` files are ignored completely, and pass `snapshots.baseStorage` + `baseCredentialFile` to read shared prepared bases without duplicating them per tenant.
6. **Lazy deletion of pre-0.11.0 Git-patch snapshots.** Legacy `worktree_snapshot` entries are never migrated. They are replaced in place with `custom` (`atomic.snapshot.removed`) tombstones (preserving `id`, `parentId`, `timestamp`, and `seq`) outside the startup path after the first prompt, and unreferenced legacy `snapshot_blobs` rows are collected only in Phase 2 after a 24-hour quiet window and grace period so mixed 0.10.31 / 0.11.0 databases stay safe.

## 2. Crate and wire format (`crates/blockdiff` and `crates/atomic-natives`)

`crates/blockdiff` preserves upstream's `BDIFFv1\0` wire format:

- 8-byte magic `"BDIFFv1\0"`
- Little-endian `u64` `target_size`, `base_size`, and `range_count`
- `range_count` pairs of `(u64 logical_offset, u64 length)`
- Zero padding to the next 4 KiB (`4096`-byte) boundary
- Contiguous range payload bytes (`sum(length)` bytes)

Key engineering additions over upstream `8d10a60` (detailed in `crates/blockdiff/README.md`):

- **Streaming validation:** Parses headers in 64 KiB chunks with fallible allocation, rejecting unaligned, overlapping, out-of-bounds, oversized (`count > ceil(target_size / 4096)` or `count > 1 << 24`), or truncated files before allocating.
- **Complete two-pointer extent sweep & unwritten extents:** Sweeps both target and base extents so target sparse holes punched over base data emit zero ranges, rounds non-4 KiB tails outward, and treats `FIEMAP_EXTENT_UNWRITTEN` extents as zero bytes (matching kernel read semantics for `mkfs.xfs` log preallocation and `fallocate`/`discard` ranges rather than forcing content fallbacks).
- **Descriptor-based diffs (`create_diff_from_file`):** Runs both `metadata-only` and `content` engines directly on an open read-only file descriptor (`targetFd`), avoiding path reopens when a privileged mount helper passes an `SCM_RIGHTS` descriptor.
- **Engine selection and non-silent fallback (`fallbackReason`):** Pure `select_engine` shared by `probe_capabilities` and `create_diff` accepts `auto`, `metadata-only`, or `content`. On Linux XFS (`reflink=1`) and btrfs, `auto` runs a cached 2-block clone-and-divergence probe before selecting `metadata-only`; any downgrade under `auto` populates `fallbackReason`.
- **Buffered parallel content engine:** Scans 4 MiB aligned windows with OS read-ahead hints (`POSIX_FADV_SEQUENTIAL` on Linux, `F_RDAHEAD` on macOS, `FILE_FLAG_SEQUENTIAL_SCAN` on Windows), skips unallocated holes (`SEEK_DATA`/`SEEK_HOLE` on allowlisted Linux filesystems after `fdatasync`; `FSCTL_QUERY_ALLOCATED_RANGES` on Windows; direct reads on macOS to avoid APFS `SEEK_DATA` hazards), and overlaps base and target reads across two threads for spans of 64 KiB or more.
- **Crash-atomic outputs and verification:** Uses Linux `O_TMPFILE` + `linkat` where supported (else mode-`0600` `O_EXCL` temp files with advisory locks and dead-PID orphan reaping), sets Unix permissions with `fchmod`, and performs `--verify` read-back SHA-256 checks before atomic rename.
- **Async N-API bindings (`crates/atomic-natives/src/blockdiff.rs`):** Dispatches blocking filesystem and socket I/O onto Tokio's blocking pool (`spawn_blocking`), exposing `blockdiffProbe`, `blockdiffCreate` (including `targetFd` and `fallbackReason`), `blockdiffApply`, `blockdiffView`, `blockdiffBlockHashes`, `mountHelperRequest` (Unix `SCM_RIGHTS` with `MSG_CMSG_CLOEXEC` and Windows named pipe), and `closeNativeFd`.

## 3. Platform image lifecycle and mount helpers (`image-platform.ts`)

| Platform | Image format | Default controller | Quiesce & turn-end behavior |
| --- | --- | --- | --- |
| **Linux (XFS `reflink=1`, btrfs)** | `xfs-raw` (`.img`) | `mkfs.xfs` (probing `mkfs.xfs -V` to drop `-i nrext64=0` on `xfsprogs < 5.19` such as Ubuntu 22.04's `5.13`) + reflink clean copy; `mount -o loop,nouuid,nosuid,nodev,noatime` with root or `sudo -n` | Flushes pending writes before pausing, then runs `fsfreeze --freeze` → `fdatasync` → `FICLONE` to sibling → immediate `fsfreeze --unfreeze`, diffing the read-only fd. `/proc/self/mountinfo` and distinct-device checks refuse freezing unmounted host directories. Automatic turn-end capture enabled (decided by probing reflink copy in `snapshots.imageDir`). |
| **Linux (ext4, XFS `reflink=0`, tmpfs, NFS, SMB, overlayfs)** | `xfs-raw` (`.img`) | Same loop mount controller; `cloneImageReflinkOrCopy` preserves holes using `cp --sparse=always --reflink=auto` (or portable 1 MiB zero-skipping sparse copy) so 20 GiB virtual images never allocate 20 GiB of zeros | Automatic turn-end capture is **off** and live-mounted saves refuse with `no-quick-copy` before pausing anything, because without a cheap CoW clone, saving while mounted would freeze the worktree for the entire content diff (`atomic snapshots status` reports this and suggests placing `snapshots.imageDir` on XFS `reflink=1` or btrfs). Release saves unmount, sync, diff, and remount the worktree unchanged if upload or head update fails. NFSv4.2 works correctly but takes minutes per operation. |
| **Windows (NTFS, ReFS, Dev Drive)** | `vhdx-ntfs` (`.vhdx`) | Built-in `diskpart` (`create vdisk ... type=expandable`, GPT, NTFS) + Storage module `Mount-DiskImage`, `Add-PartitionAccessPath`, `Remove-PartitionAccessPath`, and `Dismount-DiskImage` (Administrator shell; no Hyper-V PowerShell module required) | Automatic turn-end capture is **off** because quiescing requires dismounting the VHDX; saves run on release, close, or manual `save`. `base create --repo` checks for case-colliding paths before checkout (`path-collision`). `System Volume Information` and `$RECYCLE.BIN` are excluded from Git automatically. |
| **macOS (APFS, HFS+)** | `apfs-sparseimage` (`.sparseimage`) | Unprivileged `hdiutil create -type SPARSE -fs "Case-sensitive APFS"`, `hdiutil attach -nobrowse -mountpoint`, and `hdiutil detach` (worktree, `snapshots.imageDir`, and `snapshots.baseCacheDir` must live on the macOS startup disk; Permission denied on external or exFAT volumes returns a plain message naming those directories) | Automatic turn-end capture is **off** because macOS has no unprivileged live freeze/checkpoint; saves move `process.cwd()` off the volume before `hdiutil detach` on release, close, or manual `save` (reporting `busy` with `lsof` holder names if another process keeps the worktree open). Case-sensitive APFS preserves case-differing files (refusing only Unicode-normalization collisions with `path-collision`). On mount, Atomic writes `.fseventsd/no_log` and excludes `.fseventsd/`, `.Spotlight-V100/`, `.Trashes/`, and `.TemporaryItems/` in `.git/info/exclude`. |

### Out-of-process privileged mount helper (`snapshots.mountHelper`)

Unprivileged hosts avoid granting `CAP_SYS_ADMIN` or Administrator rights to Atomic by pointing `snapshots.mountHelper` (`ATOMIC_SNAPSHOTS_MOUNT_HELPER`) at a Unix domain socket or Windows named pipe. Each request opens one connection, writes one JSON line (`attach`, `detach`, `checkpoint`, or `release`), and reads one JSON response (plus an `SCM_RIGHTS` read-only fd on Unix, or a SYSTEM-owned read-only `clonePath` on Windows).

- **`expect` and `attestation`:** `attach` forwards an opaque `expect` payload (such as a signed digest) to the helper; `checkpoint` returns an opaque `attestation` stored verbatim in Manifest v3 and returned in `save` / `head` / `list` reports.
- **Release ordering:** When saving with `reason: "release"` through a checkpoint controller, Atomic releases the checkpoint clone in `finally` and detaches the live mount **only after** upload and head compare-and-swap succeed, so a failed upload or size-cap rejection leaves the live image intact for retry.

## 4. Module layout (`packages/coding-agent/src/core/`)

| Module | Responsibility |
| --- | --- |
| `snapshot-storage/config.ts`, `url.ts`, `errors.ts` | Unified precedence (`rpc > sdk > cli > env > trusted project > global > default`), `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` filtering, `snapshots.storage` and `snapshots.baseStorage` URL parsing, forbidden inline credential checks, removed pre-0.11 setting notices, and credential redaction. |
| `snapshot-storage/azure.ts`, `s3.ts`, `gcs.ts`, `local.ts`, `cache.ts`, `encryption.ts`, `credentials.ts` | Pluggable object stores with SHA-256 verification on upload and read, resumable parallel multipart upload, jittered retries, rotating prefix-scoped host credential files (proactive 5-minute refresh, immediate fail on `ENOENT`), verified local read-through cache, and optional client-side AES-256-GCM encryption. |
| `snapshot-storage/gc.ts` | `publishSnapshot` (parallel chunk upload, dedup re-stamp, manifest write last, post-manifest re-stamp for blobs aged `>= graceSeconds / 2`, conditional head CAS) and two-pass `collectSnapshotStoreGarbage` (marks live heads, retained histories, and `bases/*.json`; prunes superseded v3 manifests past grace; deletes unreferenced objects older than server-clock grace). |
| `snapshots/types.ts` | Public SDK types, `SnapshotError`, `SnapshotMountController`, `BlockdiffImageBaseRef`, and `BlockdiffImageManifestV3` (`version: 3`, `history[]`, `blobs[]`, `attestation`). |
| `snapshots/base-image.ts` | Prepared base creation (`prepareSnapshotBase`, enforcing a 1 TiB / `1099511627776`-byte cap with `image-too-large` and refusing larger stored base/manifest records as `corrupt`), idempotent reuse on identical bytes (re-uploading if the compact blob is missing), compact no-base `.bdiff` upload, store-URL-scoped local `0444` cache admission (`STORE_HASH/RAW_SHA256.EXT`) with full stat stamp `(dev, ino, size, mtimeNs, ctimeNs, mode)`, byte-for-byte compact verification on cold wake without hashing sparse zeros, explicit `--verify-base` / `verifyLocalBaseCache(baseCacheDir, { force })` / `atomic snapshots base verify [--force]`, and 24-hour non-blocking idle re-verification in long-lived processes. |
| `snapshots/bdiff-chunks.ts`, `compression.ts` | Fixed 8 MiB logical-bucket chunk splitting (reusing unchanged chunks from the previous head without re-compressing), parallel bounded chunk reassembly, streaming multi-threaded Node 24 built-in `zstd` level 1 compression/decompression with bomb caps, and streaming fd/file SHA-256. |
| `snapshots/image-platform.ts`, `markers.ts` | OS mount controllers, socket/pipe mount-helper client, hole-preserving sparse cloning, and crash-atomic local state outside the worktree (`IMAGE_DIR/mounts.json`, `WORKTREE_ID/chain.json`, `WORKTREE_ID/restore.json`). |
| `snapshots/capture.ts`, `restore.ts` | `saveSnapshot`, `restoreSnapshot`, `rollbackSnapshot`, `forkSnapshot`, `listSnapshotGenerations`, `snapshotHead`, `snapshotStatus`, `initSnapshotWorktree`, dirty-image `--force` gating, explicit base validation, and claim-free wake / mount-before-publish rollback semantics. |
| `snapshots/legacy-cleanup.ts`, `legacy-sql-adapter.ts`, `legacy-sweep-scheduler.ts` | Opaque `isLegacySnapshotEntry` classifier, in-place `custom/atomic.snapshot.removed` tombstone rewriter, SQLite/PostgreSQL transactional per-session and 24-hour quiet-window background sweepers, Phase 2 reachability-only blob collector, and advisory-lock JSONL rewriter. |

## 5. Publication and garbage collection coordination

Writers never list or delete objects. Safe concurrency between writers and `atomic snapshots collect` relies on four coordinated steps:

1. **Dedup re-stamp:** When `putIfAbsent` finds an existing chunk or compact base blob, the writer calls `touch()` to refresh its server-side timestamp and precondition token.
2. **Post-manifest re-stamp:** After the manifest `PUT` succeeds at store time `m`, the writer re-stamps (or re-uploads if absent) any blob whose prior put/touch time `t` satisfies `m - t >= graceSeconds / 2` before advancing the chain head and reporting `saved: true`.
3. **Two-pass mark:** `collectSnapshotStoreGarbage` lists `heads/`, `manifests/`, and `bases/` in a first mark pass, identifies candidates older than `graceSeconds` on the storage service's clock, and repeats the `heads/` + `manifests/` + `bases/` mark pass before deleting anything. Any unreadable or malformed manifest, head, history entry, or base record aborts collection with zero deletions. Superseded v3 manifests whose chain head is strictly newer are pruned after the grace window; published `bases/BASE_ID.json` payloads remain live until manually retired.
4. **Conditional delete and grace floor:** Collectors pass observed precondition tokens on delete and use only the storage service's clock for re-stamps, grace checks, and GC locks. Passing `--grace` under `1800` seconds (half the 3600-second default, the age past which writers re-stamp reused objects) requires `--force` (safe only when no machine is actively saving; `--dry-run` doesn't require `--force`). Concurrent collection while writers are active is safe on Azure Blob, Azurite, and `file://`; on Amazon S3 and S3-compatible stores (such as MinIO), run `collect` only when no writer is active until server-side conditional-delete enforcement is confirmed for your store.

## 6. Pre-0.11.0 lazy deletion matrix

| Storage artifact | Per-session open sweep (post-first-prompt, non-blocking) | Background sweep (skips sessions modified within 24 hours) |
| --- | --- | --- |
| `entries` | Rewrites legacy `worktree_snapshot` row in place to `custom` (`atomic.snapshot.removed`, `chunks = 0`), preserving `id`, `parentId`, `timestamp`, and `seq`. | Same, in budgeted primary-key cursor batches for older sessions. |
| `entry_chunks`, `capture_headings`, `snapshot_session_records` | Deletes rows for rewritten `(session_id, seq)` in the same transaction. | Same. |
| `snapshot_session_refs` | Deletes rewritten entry rows and sets `prev_seq = NULL` where referencing them. | Same. |
| `snapshot_session_links` | Sets `anchor_seq = NULL` where referencing rewritten entries (retaining non-snapshot entry-link rows). | Same. |
| `sessions` | Strips cached snapshot/resume fields from valid `summary_state` JSON and rotates `revision` (plus fork children). | Same. |
| `snapshot_blobs`, `snapshot_blob_chunks` | Untouched (blobs are shared across sessions). | Phase 2 (under `snapshot_collection` lease and grace period) deletes blobs referenced by zero remaining legacy entries or ref tables anywhere. |
| `snapshot_run_refs`, `snapshot_run_state`, `snapshot_carried_refs`, `snapshot_index_sources` | Untouched. | Emptied (tables retained, never dropped) after zero legacy entries remain. |
| JSONL session files and `.idx` | Rewritten in place only while holding OS advisory `.session.lock`; `.idx` unlinked under lock; skipped if advisory lock is unavailable. | Same (respecting the 24-hour mtime quiet window). |

## 7. Measured disk-image performance (Linux XFS + Azure Blob Storage)

Measured on a 4-vCPU Linux VM (`Standard_D4ds_v5`) with an XFS (`reflink=1`) data disk against Azure Blob Storage using `nestjs/nest` (`engine: "metadata-only"`, zstd level 1, 8 MiB aligned chunks):

| Operation | Measured latency | Stored / transferred size |
| --- | --- | --- |
| `base create` (one-time per repo and OS) | 91–106 s | Compact no-base `.bdiff` + zstd |
| `init` (clone cached base + mount) | 0.7–1.7 s | 0 B (local reflink clone) |
| `save` (small edits) | 1.2–5.1 s | ~3.5 MB |
| `save` (136 MB of new build output) | 1.2–5.1 s | ~140 MB |
| `restore` on a fresh VM (warm base cache) | ~3.1 s | Changed 8 MiB chunks only |
| `restore` on a fresh VM (cold base cache) | 38–58 s | Compact base + changed chunks |
