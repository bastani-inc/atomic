---
title: "Save and restore worktree snapshots"
sidebarTitle: "Worktree snapshots"
description: "How Atomic saves and restores Git worktrees using block-level diffs (blockdiff), what files are kept, platform support, and how to turn snapshots on."
---

Worktree snapshots let Atomic save the working directory of a Git repository to external object storage and restore it byte-for-byte on another machine (or after a local checkout is discarded). Snapshots are **off by default** and opt-in: turn them on and point `snapshots.storage` at a local folder or cloud bucket (`az://`, `s3://`, `gs://`, or `file://`).

**Session storage** (SQLite or PostgreSQL) keeps your conversations and only a tiny pointer to each snapshot. **Snapshot storage** (`snapshots.storage`) keeps the actual file data and manifests. Snapshot data never goes into the session database.

<Columns cols={3}>
  <Card title="Configure snapshot storage" href="/worktree-snapshots/cloud-storage">
    Set up Azure Blob / ADLS Gen2, Amazon S3, Google Cloud Storage, or local `file://` storage, credentials, cache, and encryption.
  </Card>
  <Card title="Worktree snapshots reference" href="/worktree-snapshots/reference">
    SDK functions (`saveSnapshot`, `restoreSnapshot`, `snapshotState`, `snapshotStatus`), `SnapshotError` codes, fencing, and garbage collection.
  </Card>
  <Card title="blockdiff CLI reference" href="/reference/cli#blockdiff">
    Use `atomic blockdiff create|apply|view|probe` directly on files or VM disk images.
  </Card>
</Columns>

## How blockdiff works (in plain language)

Earlier versions of Atomic saved worktree changes as Git patches inside the session database. That worked well for small text edits, but became slow and bloated on large repositories, compiled binaries, or build outputs.

Atomic now uses Cognition's **`.bdiff` (blockdiff)** format (derived from [`CognitionAI/blockdiff`](https://github.com/CognitionAI/blockdiff)):

1. Every file is split into fixed **4 KiB blocks**.
2. For each modified tracked file, Atomic compares the working file against the exact raw file from `HEAD` (`git cat-file blob`, before any line-ending or LFS filter).
3. Only the 4 KiB blocks that actually changed are written into a compact `.bdiff` file (`BDIFFv1\0` header + list of `(offset, length)` ranges + only the changed block bytes).
4. On restore, Atomic starts from the exact `HEAD` base file, checks its size and SHA-256 checksum, and overlays only the changed ranges into a temporary file, verifies the reconstructed file's SHA-256, syncs it, and atomically renames it into place.

Because every snapshot diffs directly against `HEAD`, there is no patch chain to replay: restoring a snapshot is always a single step, and changing 4 KiB inside a 32 MiB binary uploads roughly 8 KiB instead of 32 MiB.

## Platform support: what needs XFS or btrfs, and what happens elsewhere

Every platform Atomic supports produces and restores the **exact same `.bdiff` format**, so a snapshot created on Linux can be restored on macOS or Windows and vice versa. Only how quickly changed blocks are discovered differs by filesystem:

| Platform & filesystem | Engine selected by `auto` | How worktree capture, restore, and `atomic blockdiff` work |
| --- | --- | --- |
| **Linux XFS (`reflink=1`)** and **Linux btrfs** | `metadata-only` (probe-verified) | Atomic runs a one-time clone-and-divergence probe on the filesystem to confirm copy-on-write reflinks work. For **worktree snapshots**, cold capture from a fresh `git checkout` compares 4 KiB blocks by content (`content` engine) because Git's checked-out files do not share extents with raw `git cat-file` base blobs; **restore** uses `FICLONE` to reflink large base blobs without copying unchanged blocks, and subsequent **in-place** edits on those restored files share extents and capture via `metadata-only` (atomic write-temp-rename editors create new inodes and fall back to `content`). For **`atomic blockdiff`** on reflink-cloned files such as VM disk images, `metadata-only` applies on every capture. |
| **Linux ext4, tmpfs, overlayfs, XFS (`reflink=0`)** | `content` | Portable 4 KiB content diffing. On allowlisted filesystems (`ext4`, `xfs`, `btrfs`, `tmpfs`), skips unallocated sparse holes (`SEEK_DATA`/`SEEK_HOLE` after `fdatasync`) so large sparse files stay fast, and writes only differing blocks. |
| **macOS (APFS, HFS+)** | `content` | Portable 4 KiB content diffing (reads file bytes directly rather than relying on macOS `SEEK_DATA`). |
| **Windows (NTFS, ReFS, Dev Drive)** | `content` | Portable 4 KiB content diffing with sparse-hole skipping (`FSCTL_QUERY_ALLOCATED_RANGES`). Worktree snapshots do not use `clone-base` on ReFS or Dev Drive in this release. |

Check what engine Atomic selects for any directory with:

```bash
atomic blockdiff probe .
atomic snapshots status
```

## Turning snapshots on

Snapshots are off by default so Atomic never uploads repository files unless you ask it to. Choose where snapshot data goes and turn snapshots on:

```bash
# Local directory on disk (good for single-machine testing)
atomic snapshots on --storage file:///var/lib/atomic-snapshots

# Or cloud object storage (Azure Blob / ADLS Gen2, Amazon S3, Google Cloud Storage)
atomic snapshots on --storage az://myaccount/atomic-snapshots/team-a
atomic snapshots on --storage s3://my-bucket/atomic-snapshots
atomic snapshots on --storage gs://my-bucket/atomic-snapshots
```

To inspect the effective configuration—including which layer turned snapshots on, which filesystem engine is active, and which layer set the file-size caps—run:

```bash
atomic snapshots status
atomic snapshots status --check     # verifies read/write access on one probe key
atomic snapshots status --json
```

To turn snapshots off again:

```bash
atomic snapshots off
```

Settings resolve from highest to lowest precedence across every surface:
**SDK / RPC** → **CLI flags** (`--snapshots` / `--no-snapshots`, `--snapshots-storage`, `--snapshots-chain`, `--snapshots-credential-file`, `--snapshots-engine`) → **environment variables** (`ATOMIC_SNAPSHOTS`, `ATOMIC_SNAPSHOTS_STORAGE`, `ATOMIC_SNAPSHOTS_CHAIN`, `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_ENGINE`) → **trusted project `.atomic/settings.json`** → **global `~/.atomic/agent/settings.json`** → **default (`off`)**.

<Warning>
**Never put secrets in `snapshots.storage` or `settings.json`.** Atomic rejects URLs containing SAS query strings (`sig=`), AWS/GCS signatures, or embedded `user:pass@` credentials, and rejects credential keys inside `settings.json`. Use your cloud's standard credential chain or pass short-lived host-rotated credentials via `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `--snapshots-credential-file`, SDK `credential`, or RPC `set_snapshots`. See [Cloud snapshot storage](/worktree-snapshots/cloud-storage).
</Warning>

## What a snapshot keeps, what is omitted, and what is not preserved

Atomic separates paths into three distinct buckets so you always know whether a worktree is durably saved:

| Bucket | Examples | Makes the save incomplete? | Reported in save/restore output? |
| --- | --- | --- | --- |
| **Saved** | Modified tracked files, deleted tracked files, untracked files (`includeUntracked: true`), gitignored build outputs (`includeIgnored: true`), Unix file modes & executable bits, symlinks, unpushed local Git commits (bundled automatically). | — | Yes (`files`, `totalBytes`, `uploadedBytes`) |
| **Policy-excluded** | Built-in secret deny list (`.env`, `.env.*` except `.example`/`.sample`/`.template`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa`, `id_ed25519`, `.git-credentials`, `.netrc`, `.npmrc`, `service-account*.json`), `.git/config` credentials (only credential-stripped remote URLs are stored), and custom `snapshots.exclude` globs. | **No** (excluded on purpose) | No |
| **Not preserved (`notPreserved`)** | Filesystem metadata that blockdiff does not carry across machines: file ownership (`owner`), ACLs (`acl`), extended attributes (`xattr`), hard links (stored as separate files, `hard-link`), FIFOs, sockets, device nodes; plus Windows cross-OS mapping (dropped executable bits, uncreatable symlinks with their target recorded). | **No** (file content is saved) | Yes (`notPreserved[]`) |
| **Omitted by size cap (`omitted`)** | A file larger than `snapshots.maxFileBytes` (default 50 MiB, `over-file-cap`) or cumulative bytes exceeding `snapshots.maxSnapshotBytes` (default 500 MiB, `over-snapshot-cap`). Everything else in the worktree is still saved and the chain head advances (`saved: true, partial: true`), and both save, restore, and `atomic snapshots status` list the omitted paths along with how to raise the cap or exclude them via `snapshots.exclude`. | **Partial save** (`saved: true, partial: true`) | Yes (`omitted[]`, naming cap, layer, and adjustment hint) |
| **Blocking omissions / failures** | An unreadable or locked file, a dirty submodule, an oversized unpushed commit bundle, a file modified continuously during capture (`changed-during-save`), or a storage/credential/conflict error. | **Yes** (`saved: false`) | Yes (`omitted[]` and `error`) |

## How capture and restore check the base and prevent data loss

### Quiescent capture and fencing

- **Never mid-turn.** Automatic capture runs at the end of a turn that called a file-writing tool, never while tools are still running. Calling `save` while a turn runs returns `busy`.
- **No torn snapshots.** Capture records `(dev, ino, size, mtime, ctime)` before and after diffing each file (retrying up to 3 times on concurrent writes) and re-checks the entire worktree after uploading blobs and before advancing the chain head. If a file changed during upload, capture returns `saved: false` (`changed-during-save`) without advancing the head.
- **One writer per chain (`chain-conflict`).** Each worktree tracks its own chain generation in `.git/atomic-snapshot-chain.json`. Waking on another machine claims the next generation with a conditional compare-and-swap on the chain head. If the older machine tries to save later—or if a chain's head is missing because snapshot storage moved or was cleared—save refuses with `chain-conflict` rather than silently resetting the guard. To intentionally start over on a new or cleared store, run `atomic snapshots save --new-chain` (or pass `newChain: true` in SDK/RPC).
- **Unchanged fast-path.** Saving when the worktree already matches the chain head (verified by file content, never timestamps alone) uploads zero bytes and returns `unchanged: true`.

### How restore checks the base

Before applying any `.bdiff` file, restore guarantees it has the exact base commit and exact base file:

1. **Acquire the base commit** in order:
   1. Already present in the local repository's Git object store.
   2. Local clone sources listed in `snapshots.baseFrom` (checked before hitting the network).
   3. The repository's configured Git remotes, using the process's own Git environment (preserving credential helpers and `url.*.insteadOf` rules).
   4. The manifest's unpushed-commits bundle in snapshot storage (SHA-256 verified before unbundling).
   If the commit still cannot be found, restore refuses with `base-unavailable` naming the commit and every source tried.
2. **Check the tree and base file.** Restore checks that the commit's tree OID matches the manifest, reads raw base blobs via `git cat-file blob`, verifies each base file's size and SHA-256 inside `blockdiffApply`, and verifies the reconstructed target file's SHA-256 before moving it into place. Restore never applies a diff onto the wrong base.
3. **Never overwrite unsaved local work.** If the destination directory already has unsaved local modifications, restore leaves them alone and reports `status: "kept"` (`why: "own-work"`).
4. **Recover from interrupted restores.** Restore writes `.git/atomic-snapshot-restore.json` before modifying worktree files and removes it only after restore finishes. If a machine crashes mid-restore, `save` refuses with `restore-incomplete` and the next restore redoes the full restore cleanly.

### Manual save, restore, and garbage collection

You don't need to pick a chain id before your first save. On the first standalone `atomic snapshots save`, Atomic mints a random per-worktree chain id (for example `wt-7c3f...`), stores it in `.git/atomic-snapshot-chain.json`, and prints it alongside the restore command:

```bash
# First save mints a random per-worktree chain id and prints it
atomic snapshots save
# saved snap-... on chain wt-7c3f... (restore elsewhere with: atomic snapshots restore --chain wt-7c3f...)

# Restore in that same worktree (even after moving it to a different directory) needs no flag
atomic snapshots restore

# Restore into a fresh clone on another machine by passing the printed chain id
atomic snapshots restore --chain wt-7c3f... --into /work/fresh-clone

# Preview and delete unreferenced objects older than the grace window (default 3600 s)
atomic snapshots collect --dry-run
atomic snapshots collect --grace 3600
```

Running `atomic snapshots status` in the worktree you saved from always shows its chain id. Running `atomic snapshots restore` in a fresh clone with no saved chain yet refuses with an error reminding you to pass `--chain <id>`.

<Note>
**Avoid setting `snapshots.chain` in global settings.** Setting one chain globally makes every repository on the machine share the same chain head. Prefer letting standalone saves mint a per-worktree chain, setting `snapshots.chain` only in a project's `.atomic/settings.json`, or passing `ATOMIC_SNAPSHOTS_CHAIN` / `--chain <id>` from a host.
</Note>

## Upgrading from Atomic 0.10.31 (old git-format snapshots)

Atomic 0.11.0 does **not** migrate git-format snapshots created by 0.10.31 or earlier:

- Opening a session that had old git-format snapshots keeps your entire conversation intact (every message, branch, and fork link stays in place) and reports that older-format saved files were removed.
- Old `worktree_snapshot` entries are lazily replaced in place with lightweight tombstones (`custom` entries with `customType: "atomic.snapshot.removed"`), never during startup or before your first prompt, and unreferenced old blobs are swept only after a 24-hour quiet window and grace period so mixed 0.10.31 / 0.11.0 sessions stay safe.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `snapshots.enabled` | `false` | Opt in to worktree snapshots (requires `snapshots.storage`) |
| `snapshots.storage` | unset | Credential-free URL for snapshot objects (`az://`, `s3://`, `gs://`, `file://`) |
| `snapshots.engine` | `"auto"` | Capture engine: `"auto"`, `"metadata-only"` (Linux XFS `reflink=1` / btrfs), or `"content"` |
| `snapshots.chain` | session id (inside a session); random per-worktree id minted on first standalone save | Explicit chain key shared across machines. `ATOMIC_SNAPSHOTS_CHAIN`, `--chain`, and project `.atomic/settings.json` override the defaults; avoid setting `snapshots.chain` globally so unrelated repositories do not share one chain. |
| `snapshots.includeUntracked` | `true` | Capture non-ignored untracked files |
| `snapshots.includeIgnored` | `false` | Also capture gitignored files (such as build outputs) outside the secret deny list |
| `snapshots.maxFileBytes` | `52428800` (50 MiB) | Largest single file captured; larger files are listed as `omitted` with cap provenance |
| `snapshots.maxSnapshotBytes` | `524288000` (500 MiB) | Largest total captured bytes or unpushed bundle size |
| `snapshots.exclude` | `[]` | Additional repo-relative glob patterns excluded silently |
| `snapshots.baseFrom` | `[]` | Local Git repository paths searched for base commits before remote fetch |
| `snapshots.cacheDir` | `~/.atomic/agent/snapshot-cache` | Local read-through cache directory for cloud snapshot storage |
| `snapshots.cacheMaxBytes` | `536870912` (512 MiB) | Maximum local read-through cache size in bytes (`0` disables disk caching) |
