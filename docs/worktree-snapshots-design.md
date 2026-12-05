# Worktree Snapshots on Cognition's `blockdiff` — Design Document

## 1. Overview and Goals

Atomic 0.11.0 replaces the pre-0.11.0 Git-patch-in-SQLite worktree snapshot architecture with block-level file diffs powered by a vendored copy of Cognition's [`blockdiff`](https://github.com/CognitionAI/blockdiff) (pinned at commit `8d10a60bfb31a9dd773843395e9ab3d7bb6dff9c`, see `crates/blockdiff/NOTICE` and `crates/blockdiff/README.md`) backed by pluggable external object storage (`snapshots.storage`: local `file://`, Azure Blob / ADLS Gen2, Amazon S3, and Google Cloud Storage).

Key design invariants:
1. **No snapshot data in the session database (`NoSnapshotDataInSessionDB`).** SQLite/PostgreSQL/JSONL session stores hold only a small `custom` entry (`customType: "atomic.snapshot"`, `< 2 KiB`) pointing to `storageUrl`, `manifestKey`, and `manifestSha256`. All `.bdiff` objects, manifests, and chain heads live under `snapshots.storage`.
2. **Opt-in by default.** `snapshots.enabled` defaults to `false`. Enabling snapshots without configuring `snapshots.storage` fails immediately with `SnapshotError("no-storage")`.
3. **Exact, verified restore (`RestoreExact`, `NoWrongBase`, `ChecksumVerifiedOnRead`).** Every base file is materialized from raw Git objects (`git cat-file blob`, never smudge/CRLF/LFS filtered) and verified by size and SHA-256 before `blockdiffApply`. Every stored object and every reconstructed target file is verified by SHA-256 before atomic rename.
4. **Crash-safe sleep and wake (`SavedImpliesDurable`, `SingleWriterChain`, `NeverSavedFromTornRestore`, `NoTornSnapshot`).** Fencing generations live strictly in `<gitDir>/atomic-snapshot-chain.json` (never caller-supplied), wakes claim `generation + 1` via conditional compare-and-swap before mutating the worktree, interrupted wakes leave `<gitDir>/atomic-snapshot-restore.json` (which blocks `save` with `restore-incomplete`), and post-upload worktree re-stat refuses `changed-during-save` before advancing the chain head.
5. **Least-privilege hot path.** Capture and restore require only get, head, conditional create, metadata re-stamp, and conditional head CAS — zero `list` or `delete` calls, supporting prefix-scoped host-rotated credentials (`sp=rcw`).
6. **Lazy deletion of pre-0.11.0 git-format snapshots.** Legacy `worktree_snapshot` entries are never migrated; they are replaced in place with `custom/atomic.snapshot.removed` tombstones (preserving `id`, `parentId`, `timestamp`, and `seq`) outside the startup path, and old shared `snapshot_blobs` rows are deleted only in Phase 2 when unreferenced by every remaining legacy entry anywhere past a 24-hour quiet window and grace period.

## 2. Crate and Wire Format (`crates/blockdiff`)

`crates/blockdiff` preserves upstream's `BDIFFv1\0` wire format:
- 8-byte magic `"BDIFFv1\0"`
- `u64` little-endian `target_size`, `base_size`, `range_count`
- `range_count` pairs of `(u64 logical_offset, u64 length)`
- Zero padding to the next 4 KiB (`4096`-byte) boundary
- Contiguous range payload bytes (`sum(length)` bytes)

Hardening changes over upstream `8d10a60` (detailed in `crates/blockdiff/README.md`):
- Streaming 64 KiB header validation rejecting unaligned, overlapping, out-of-bounds, oversized (`count > ceil(target_size / 4096)` or `count > 1 << 24`), or truncated files before allocating.
- Full two-pointer extent sweep covering target holes punched over base data and non-4 KiB-aligned file sizes.
- Pure, no-I/O `select_engine(os, fs_type, probe_facts, requested)` shared by `probe_capabilities` and `create_diff`.
- Cached 2-block CoW clone-and-divergence probe (`EngineSelectionProbed`) on Linux XFS/btrfs: clones an 8 KiB file, verifies 0 diff ranges, overwrites block 1, syncs, and requires `diff_ranges` to return `[4096, 8192)`. Only probe-confirmed Linux XFS (`reflink=1`) and btrfs run `metadata-only` in 0.11.0; macOS and Windows use the portable `content` engine.
- Sparse hole skipping in both `content` create (`SEEK_DATA`/`SEEK_HOLE` on allowlisted Linux `ext4`/`xfs`/`btrfs`/`tmpfs` after `fdatasync`/`fsync`, disabled on macOS to avoid APFS `SEEK_DATA` data-loss bugs, and `FSCTL_QUERY_ALLOCATED_RANGES` on Windows) and non-reflink apply so 10–100 GiB sparse images complete in milliseconds without materializing holes.
- Crash-atomic temp outputs (`O_TMPFILE` + `linkat` on Linux where supported; mode-`0600` `O_EXCL` temp with advisory lock held across rename and dead-PID orphan reaping elsewhere), Unix mode preservation via `fchmod`, and `--verify` read-back SHA-256 hashing performed **before** publishing `final_path`.
- Async N-API bindings in `crates/atomic-natives/src/blockdiff.rs` dispatch blocking filesystem I/O onto Tokio's blocking thread pool (`spawn_blocking` via `Env::spawn_future_with_callback`), avoiding libuv thread-pool starvation and rejecting with typed `error.code`.

## 3. Worktree Snapshot Engine (`packages/coding-agent/src/core/snapshots/`)

| Module | Responsibility |
| --- | --- |
| `types.ts` | Public SDK types, `SnapshotError` + `toSnapshotError` mapping, `BlockdiffSnapshotManifestV2` schema. |
| `policy.ts` | Built-in secret deny list, `.git/config` remote URL credential stripping, glob exclusions, Windows reserved-name / case-collision checks, cap-provenance reason formatting. |
| `markers.ts` | Crash-atomic JSON read/write for `<gitDir>/atomic-snapshot-chain.json` and `<gitDir>/atomic-snapshot-restore.json`. |
| `git-base.ts` | Async Git inspection, raw blob materialization (`git cat-file blob`) into `<gitDir>/atomic-snapshot-bases/<2>/<oid>` (cold capture from a normal `git checkout` runs `content` on every filesystem because Git's working files do not share extents with `git cat-file` blobs; on Linux XFS `reflink=1`/btrfs, restore reflinks base blobs via `FICLONE` and subsequent in-place edits hit `metadata-only`), `listSpecialWorktreeEntries` (detecting FIFOs, sockets, and devices that `git ls-files` skips), unpushed commits bundle creation, and 4-step base commit acquisition (`local ODB` → `baseFrom` → process git remote fetch → manifest bundle). |
| `capture.ts` | `saveSnapshot`, `snapshotState`, `snapshotStatus`, `scanWorktreeState`, per-worktree random chain minting (`wt-<hex>`) persisted in the chain marker, deterministic content `treeDigest`, partial saves for size-cap omissions (`over-file-cap`, `over-snapshot-cap`) while keeping blocking omissions/errors `saved: false`, pre/post per-file re-stat (up to 3 retries), post-upload worktree re-stat before manifest PUT and before reporting `saved: true`, and `publishSnapshot` integration. |
| `restore.ts` | In-place `restoreSnapshot` with `kept` / `current` / `none` / `conversation-only` outcomes, CAS fencing claim before mutation, wake marker lifecycle, 4-second progress heartbeat, verified `blockdiffApply`, and cross-OS mapping. |
| `legacy-cleanup.ts` & `legacy-sql-adapter.ts` | Opaque `isLegacySnapshotEntry` classifier (the only code naming `"worktree_snapshot"`), `custom/atomic.snapshot.removed` tombstone rewriter, SQLite/PostgreSQL transactional per-session and 24-hour quiet-window background sweepers, Phase 2 reachability-only blob collector, and lock-guarded JSONL rewriter. |

## 4. Lazy Deletion Table Matrix (Pre-0.11.0 Snapshots)

| Storage Artifact | Per-Session Open Sweep (post-open, non-blocking) | Background Sweep (skips sessions modified < 24h) |
| --- | --- | --- |
| `entries` | Rewrites legacy `worktree_snapshot` row in place to `custom/atomic.snapshot.removed` (`chunks = 0`), preserving `id`, `parentId`, `timestamp`, `seq`. | Same, in budgeted batches for older sessions. |
| `entry_chunks`, `capture_headings`, `snapshot_session_records` | Deletes rows for rewritten `(session_id, seq)` in same transaction. | Same. |
| `snapshot_session_refs` | Deletes rewritten entry rows and sets `prev_seq = NULL` where referencing them. | Same. |
| `snapshot_session_links` | Sets `anchor_seq = NULL` where referencing rewritten entries. | Same. |
| `sessions` | Strips cached snapshot/resume fields from valid `summary_state` JSON and rotates `revision` (plus fork children). | Same. |
| `snapshot_blobs`, `snapshot_blob_chunks` | **Untouched** (blobs are shared across sessions). | Phase 2 (under `snapshot_collection` lease + grace period) deletes blobs referenced by zero remaining legacy entries or ref tables anywhere. |
| `snapshot_run_refs`, `snapshot_run_state`, `snapshot_carried_refs`, `snapshot_index_sources` | Untouched. | Emptied (tables retained, never dropped) once zero legacy entries remain. |
| JSONL session files & `.idx` | Rewritten in place only while holding OS advisory `.session.lock`; `.idx` unlinked under lock; skipped if advisory lock unavailable. | Same (respecting 24h mtime quiet window). |

## 5. Benchmarks: Blockdiff vs. Legacy Git Snapshots

Measured on Linux x86_64 against local object storage on both native **XFS (`reflink=1`)** and **ext4** across three repository shapes:
- **Small repo:** 50 tracked TypeScript files, 1 modified tracked file + 1 new untracked file.
- **Large repo:** 2,000 tracked TypeScript files + 16 MiB (4 × 4 MiB) high-entropy tracked binary assets, 4 KiB in-place edit inside one 4 MiB asset.
- **Build-artifacts repo:** 20 source files + 32 MiB high-entropy binary build artifact, 4 KiB in-place edit inside the 32 MiB artifact.

*Warm capture* measures a capture after a wake on the same host (where restored files on XFS `reflink=1` share CoW extents with the materialized base blobs in `.git/atomic-snapshot-bases/`).

| Filesystem | Scenario | Blockdiff cold capture | Blockdiff warm capture | Warm engine | Blockdiff restore | Blockdiff store size | Legacy Git capture | Legacy Git restore | Legacy Git size |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| XFS (`reflink=1`) | Small repo (50 files) | 69 ms | 36 ms | `content` | 75 ms | 6.7 KB | 75 ms | 158 ms | 1.3 KB |
| XFS (`reflink=1`) | Large repo (2,000 files + 16 MiB assets) | 68 ms | 83 ms | `metadata-only` | 200 ms | 9.9 KB | 330 ms | 563 ms | 11.3 KB |
| XFS (`reflink=1`) | Build artifacts (32 MiB binary + 4 KiB edit) | 181 ms | 125 ms | `metadata-only` | 324 ms | 9.9 KB | 2,188 ms | 2,424 ms | 13.6 KB |
| ext4 | Small repo (50 files) | 160 ms | 116 ms | `content` | 145 ms | 6.7 KB | 51 ms | 143 ms | 1.3 KB |
| ext4 | Large repo (2,000 files + 16 MiB assets) | 185 ms | 116 ms | `content` | 295 ms | 9.9 KB | 380 ms | 580 ms | 11.3 KB |
| ext4 | Build artifacts (32 MiB binary + 4 KiB edit) | 254 ms | 180 ms | `content` | 659 ms | 9.9 KB | 2,260 ms | 2,593 ms | 13.6 KB |

Key takeaways:
- On the 32 MiB build-artifact scenario, blockdiff capture is **17.5× faster** on XFS (`reflink=1`, `metadata-only`: 125 ms vs. 2,188 ms) and **12.5× faster** on ext4 (`content`: 180 ms vs. 2,260 ms), while restore is **7.5× faster** on XFS (324 ms vs. 2,424 ms) and **3.9× faster** on ext4 (659 ms vs. 2,593 ms), with **27% smaller** stored footprint (9.9 KB vs. 13.6 KB).
- On the 2,000-file large repo, blockdiff capture is **4.0× faster** on XFS (83 ms vs. 330 ms) and restore is **2.8× faster** (200 ms vs. 563 ms).
- On tiny 50-file text repos, overhead stays around ~35–75 ms on XFS (comparable to Git), with small untracked files stored raw to avoid 4 KiB `.bdiff` header overhead.
