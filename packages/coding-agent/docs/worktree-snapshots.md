---
title: "Save and restore worktree snapshots"
sidebarTitle: "Worktree snapshots"
description: "What disk-image worktree snapshots are, why to turn them on, how to configure them on every surface, OS and filesystem support, costs, and what happens to pre-0.11 snapshots."
---

Use this guide if you want Atomic to save your repository working directory—including uncommitted edits, untracked files, and build outputs—so you can wake a session on another machine, roll back to an earlier point, or fork an experiment without losing work. By the end of this page, you can turn worktree snapshots on, run daily save, restore, rollback, and fork workflows, and understand platform requirements and costs.

This page covers how to use worktree snapshots without needing to know how Atomic stores or mounts disk images internally. For cloud storage setup and credentials, see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage). For SDK functions, RPC commands, mount-helper integration, and error codes, see [Worktree snapshots reference](/worktree-snapshots/reference).

<Columns cols={3}>
  <Card title="Configure snapshot storage" href="/worktree-snapshots/cloud-storage">
    Set up Azure Blob or ADLS Gen2, Amazon S3, Google Cloud Storage, or local `file://` storage, credentials, and encryption.
  </Card>
  <Card title="Worktree snapshots reference" href="/worktree-snapshots/reference">
    CLI/SDK/RPC mapping, SDK functions, mount-helper protocol, `SnapshotError` codes, and storage layout.
  </Card>
  <Card title="blockdiff CLI reference" href="/reference/cli#blockdiff">
    Use `atomic blockdiff create|apply|view|probe` directly on files or VM disk images.
  </Card>
</Columns>

## What a worktree snapshot is

A worktree snapshot saves the state of a workspace's disk image at a quiet point so Atomic can recreate that exact disk image later on the same machine or on a fresh machine running the same operating system. Snapshots save a worktree that `atomic snapshots init` created inside a disk image; they don't save an ordinary `git clone` checkout. To move work in progress into a snapshot-backed worktree, commit and push it first, then create the prepared base from that branch (`--ref BRANCH`).

Worktree snapshots separate your environment into three layers:

1. **Host operating system:** The machine's own OS image stays separate and read-only; Atomic never snapshots the host OS.
2. **Prepared repository base:** A shared sparse disk image per repository and OS that holds a checkout and its installed dependencies. Machines on the same OS download this base once and keep a verified read-only local copy.
3. **Per-session diffs:** Compact block-level diffs (`.bdiff`, split into 8 MiB chunks and compressed with zstd) recording only the 4 KiB blocks that changed relative to the prepared base.

**Session storage** (SQLite or PostgreSQL) keeps your conversations and only a small pointer to each snapshot. **Snapshot storage** (`snapshots.storage`) keeps prepared bases, chunked diffs, manifests, and chain heads. Snapshot data never goes into SQLite or PostgreSQL.

Turning worktree snapshots on gives you the following benefits:

- **Fast wakes on fresh machines:** Restoring transfers only changed 8 MiB chunks over a cached prepared base, keeping build outputs and installed dependencies intact.
- **Safe rollback:** Every save adds a new generation without erasing earlier ones, so you can roll back to any saved generation.
- **Safe experiments:** Fork any saved generation—or your current unsaved edits—into a separate chain without modifying the original chain.

## Off by default and the storage requirement

Worktree snapshots are **off by default** on fresh installs and after upgrading from Atomic 0.10.x. In `settings.json`, Atomic 0.11 uses the `snapshots.on` key—a leftover 0.10.x `"snapshots": { "enabled": true }` is ignored and never counts as requested, even after you configure `snapshots.storage`. Nothing carried over from 0.10.x (old settings, removed flags, or pre-0.11 session database entries) turns snapshots on.

Across every surface (`settings.json`, CLI, environment variables, SDK, and RPC), Atomic applies one uniform rule:

- Snapshots are **effectively on** only when you request them on **and** configure a valid, supported `snapshots.storage` location with resolvable credentials.
- If snapshots are requested on without valid storage, Atomic writes **no snapshot data anywhere** (no local fallback, no temporary blobs, and nothing in the session database), shows **one plain message** naming which surface turned snapshots on and leading with that surface's exact fix (or how to turn snapshots off), and lets the session continue normally.
- If configured storage becomes unreachable or refuses access at save time, Atomic skips that save with one message, never falls back locally, and tries again on the next save.

When you run `atomic snapshots status` while snapshots are requested on without storage, Atomic shows both the requested state and the effective state side by side:

```text
Requested: on (global settings: ~/.atomic/agent/settings.json) · Storage: not configured · Snapshots: off, nothing is being saved
```

If your `settings.json` still holds a leftover 0.10.x `snapshots.enabled` key, `atomic snapshots status` prints `Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off` along with one notice pointing to `atomic snapshots on --storage URL`, and interactive or print sessions show that notice at most once per session while the leftover key exists. Running `atomic snapshots on` or `atomic snapshots off` writes `snapshots.on` and removes the old `snapshots.enabled` key.

In a folder that isn't a snapshot worktree yet, `atomic snapshots status` also tells you plainly that nothing in that folder is saved and shows the `base create` and `init` commands to set one up.

## Before you begin

Before turning worktree snapshots on, confirm you have:

- Atomic 0.11.0 or later installed on every machine that saves or restores snapshots.
- An explicit snapshot storage location (Azure Blob Storage or Azure Data Lake Storage Gen2 (ADLS Gen2), Amazon S3 or an S3-compatible store, Google Cloud Storage, or a local `file://` directory).
- Mount permissions for your operating system: root (`sudo -n`) or `snapshots.mountHelper` on Linux, an Administrator shell or `snapshots.mountHelper` on Windows, or standard unprivileged `hdiutil` on macOS.

## Turn snapshots on

Snapshots require an explicit storage location: Azure Blob Storage (including ADLS Gen2), Amazon S3 or an S3-compatible store, Google Cloud Storage, or an explicit local directory (`file://`). Never put credentials or SAS tokens in `settings.json` or in storage URLs; see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).

Settings resolve from highest to lowest precedence across every surface:

1. **RPC** (`set_snapshots`)
2. **SDK** (`createAgentSession({ snapshots })`)
3. **CLI flags** (`--snapshots` or `--no-snapshots`, `--snapshots-storage`, `--snapshots-base-storage`, `--snapshots-credential-file`, `--snapshots-base-credential-file`, `--snapshots-chain`, `--snapshots-engine`)
4. **Environment variables** (`ATOMIC_SNAPSHOTS`, `ATOMIC_SNAPSHOTS_STORAGE`, `ATOMIC_SNAPSHOTS_BASE_STORAGE`, `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_CHAIN`, `ATOMIC_SNAPSHOTS_ENGINE`)
5. **Trusted project settings** (`.atomic/settings.json`)
6. **Global settings** (`~/.atomic/agent/settings.json`)
7. **Default** (off)

In the following copy-paste examples, replace `ACCOUNT_NAME` with your Azure storage account name, `BUCKET_NAME` with your S3 bucket name, or `USERNAME` with your Windows user name (or choose any absolute local path for `file://`).

<Tabs>
  <Tab title="CLI">
    Turn snapshots on in global settings (add `--project` to save in `.atomic/settings.json`), then verify connectivity:

    ```bash
    # Local directory on one machine (Linux/macOS;
    # on Windows use file:///C:/Users/USERNAME/atomic-snapshots):
    atomic snapshots on --storage "file://$HOME/atomic-snapshots"

    # Or cloud object storage (Azure Blob, Amazon S3, or Google Cloud Storage):
    atomic snapshots on \
      --storage az://ACCOUNT_NAME/atomic-snapshots/team-a
    atomic snapshots status --check

    # Turn snapshots off again:
    atomic snapshots off
    ```

    To override settings for one run without editing `settings.json`:

    ```bash
    atomic --snapshots \
      --snapshots-storage s3://BUCKET_NAME/atomic-snapshots
    atomic --no-snapshots
    ```
  </Tab>
  <Tab title="settings.json">
    Add `snapshots.on` and `snapshots.storage` to `~/.atomic/agent/settings.json` (or `.atomic/settings.json` in a trusted project):

    ```json
    {
      "snapshots": {
        "on": true,
        "storage": "az://ACCOUNT_NAME/atomic-snapshots/team-a"
      }
    }
    ```
  </Tab>
  <Tab title="Environment">
    Export the snapshot environment variables before starting Atomic:

    ```bash
    export ATOMIC_SNAPSHOTS=1
    export ATOMIC_SNAPSHOTS_STORAGE="az://ACCOUNT_NAME/atomic-snapshots/team-a"
    ```

    On hosted machines running inside untrusted workspaces, set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` so Atomic ignores project and global `settings.json` files completely.
  </Tab>
  <Tab title="TypeScript SDK">
    Pass `snapshots` when creating a session:

    ```typescript
    import { createAgentSession } from "@bastani/atomic";

    const { session, snapshotRestore } = await createAgentSession({
      snapshots: {
        on: true,
        storage: "az://ACCOUNT_NAME/atomic-snapshots/team-a",
      },
    });
    ```
  </Tab>
  <Tab title="RPC">
    Configure snapshots for the active RPC session (pass `"persist": true` to write `settings.json`):

    ```json
    {
      "id": "1",
      "type": "set_snapshots",
      "on": true,
      "storage": "az://ACCOUNT_NAME/atomic-snapshots/team-a"
    }
    { "id": "2", "type": "get_state" }
    ```
  </Tab>
</Tabs>

If you share read-only prepared bases across many workspaces or tenants, point `snapshots.baseStorage` (`ATOMIC_SNAPSHOTS_BASE_STORAGE` or `--snapshots-base-storage`) at a shared read-only base store so each per-session prefix stores only diffs.

## Save, restore, roll back, and fork

Follow these workflows for prepared bases, daily snapshots, rollbacks, forks, and multi-machine work.

### Prepare a base and initialize a worktree

Snapshots save a worktree that `atomic snapshots init` created inside a disk image—they don't save an existing `git clone` checkout. To move uncommitted work in progress, commit and push it first, then pass `--ref BRANCH` when creating the base.

1. Build and upload a prepared repository base image once for your repository and operating system:

   ```bash
   atomic snapshots base create \
     --repo https://github.com/ORG_NAME/REPO_NAME.git \
     --ref BRANCH
   ```

   Replace `ORG_NAME` and `REPO_NAME` with your repository owner and name, and `BRANCH` with a branch, tag, or commit SHA (such as `main`). The command shows each step on stderr (creating the image, checking out, hashing, uploading) and prints `created base BASE_ID (...)`, where `BASE_ID` looks like `base-9f2a...`.

   Running the same command again while `BRANCH` still points at the same commit prints `reused base BASE_ID, prepared before from commit COMMIT (...)` with the same `BASE_ID`, on any machine that uses the same snapshot storage and environment hash (by default one per operating system, CPU architecture, and runtime version; set it with `--env-hash`). It still checks out the repository to learn the commit, but doesn't hash or upload another image, so a setup script can run it every time. A new commit, another branch or `--size`, or client-side encryption (`snapshots.encryption.mode: "aes-256-gcm"`) makes a new base.

2. Optional: Pre-warm the local base cache on another machine before opening a session, or verify cached bases on disk:

   ```bash
   atomic snapshots base ensure BASE_ID
   atomic snapshots base verify
   ```

3. Initialize the worktree from outside the target folder, then `cd` into it after the mount finishes:

   ```bash
   atomic snapshots init --base BASE_ID --worktree "$HOME/work/REPO_NAME"
   cd "$HOME/work/REPO_NAME"
   ```

   Replace `REPO_NAME` with your target directory name (the directory must be empty or not exist yet). Always `cd` into the directory **after** `init`, `restore --into`, or `fork --into` finishes—if your shell is already inside the folder when Linux mounts the image over it, the shell stays pinned to the covered directory underneath and edits there aren't saved.

   Confirm that `atomic snapshots init` prints `initialized worktree on chain ...` and `atomic snapshots status` reports the active chain and image format.

### Save and inspect snapshots {#inspecting-snapshots}

Save the worktree state manually at any quiet point (when no agent turn is running). On Linux XFS (`reflink=1`) or btrfs, run `save` inside the worktree:

```bash
atomic snapshots save
```

On Windows, macOS, and Linux when `snapshots.imageDir` isn't on XFS (`reflink=1`) or btrfs, saving detaches the worktree image, saves, and mounts it again. How a shell or program inside the worktree affects `atomic snapshots save` depends on the operating system:

- **Linux (non-reflink image folder):** When your shell or another program is inside the worktree, `save` pauses the worktree for at most 10 seconds while it copies the image, and saves from the copy; only when that copy can't finish in time or has no room does it fail with `busy`, naming the programs as `name (pid N)` and, when your shell is inside, printing the exact `cd PARENT_DIR && atomic snapshots save ... --worktree WORKTREE_DIR` command to run from outside.
- **macOS:** Any shell (including the shell you ran `save` from), editor, or dev server inside the worktree holds an open handle on the mounted volume and blocks `hdiutil detach` with `busy` (naming the blocking programs as `name (pid N)`). Close them and run `save` from outside the worktree.
- **Windows:** Atomic moves its own process off the volume and locks the VHDX exclusively before detaching. Because PowerShell tracks its current location without pinning a Win32 handle on the volume, running `atomic snapshots save` from a PowerShell prompt inside the worktree succeeds when no other program holds an open file or directory handle inside it. Any program holding a handle inside the worktree (`cmd.exe`, Git Bash, editors, dev servers, or file watchers) blocks `save` with `busy` (naming the blocking programs as `name (pid N)`). Close those programs and run `save` from outside the worktree:

```bash
atomic snapshots save --worktree "$HOME/work/REPO_NAME"
```

A save that detaches the worktree always mounts it again before it uploads. If mounting it again fails, nothing is saved and `save` fails with `not-mounted`, naming the folder and the `atomic snapshots restore --chain CHAIN_ID --into WORKTREE_DIR` command that mounts it; until then, the folder isn't your worktree and files written there aren't saved.

When you quit Atomic (`/quit`) or an `atomic -p` run ends inside a snapshot worktree, Atomic saves the worktree and keeps it mounted. If that save detaches the worktree and Atomic can't confirm that it's mounted again afterwards, Atomic skips the shutdown hooks of extensions you added, so the files they write don't land in the folder under the worktree. Atomic's own extensions still run their hooks. Atomic prints what failed and the command that mounts the worktree again (`cd PARENT_DIR && atomic snapshots restore --chain CHAIN --into WORKTREE_DIR`), and keeps a line in the session that names the skipped extensions. If the worktree is mounted again before those hooks run, they run as usual. If Atomic can't tell whether the worktree is mounted (a custom mount controller that doesn't report it), it skips those hooks too, even when the session ends before anything was detached. On Windows, a program that only has a folder in the worktree open, as its current folder or to watch it, isn't named when the save can't detach the worktree. Atomic then says that an extension running in Atomic, with its process ID, may be watching a folder there. On Linux this save, any save that detaches the worktree or copies its whole image, and any other save when files you deleted take 256 MiB or more of the image, first trims the worktree's free space (`fstrim`), so blocks of deleted files stop taking room in the image and aren't read, copied, or stored. After a save fails with `image-too-large`, deleting the large file is enough for the next save to succeed. On Linux when `snapshots.imageDir` can't make a quick copy, it detaches the worktree for the save and mounts it again. If your shell or another program is inside the worktree, it instead pauses the worktree while it copies the image, resumes it, and saves from the copy. The worktree stays paused for at most 10 seconds: a copy that hasn't finished by then is stopped, the worktree resumes, nothing is saved, and Atomic prints why, the programs that hold the worktree, and the `cd PARENT_DIR && atomic snapshots save --worktree WORKTREE_DIR` command to save from outside (the same happens when there is no room for the copy).

On macOS and Windows this save detaches the worktree. The shell you started Atomic from, still inside the worktree, doesn't stop it: when the only programs using the worktree are Atomic, the processes that started it (the shell and any launcher in between), and processes it started, Atomic detaches it anyway, saves, mounts it again, and prints the command that shows the worktree again (`cd "WORKTREE_DIR"`; on Windows the PowerShell command `Set-Location -LiteralPath 'WORKTREE_DIR'`), because your shell is left in the folder underneath until it changes directory. Every command Atomic prints on Windows is a PowerShell command that works in Windows PowerShell 5.1 and PowerShell 7. Any other program using the worktree (an editor, a dev server, a file watcher) still stops the save with `busy`, naming the programs as `name (pid N)`. Saves at a turn end and `atomic snapshots save` never detach a worktree other programs are using unless you pass `--force`.

Replace `REPO_NAME` with your worktree folder name (on Windows, pass a full path such as `C:\Users\USERNAME\work\REPO_NAME`, replacing `USERNAME` with your Windows user name). On Windows and macOS, passing `--force` detaches the image even while programs are using the folder—those programs then keep dead file handles (reads and writes fail until restarted), the saved image is crash-consistent, and `atomic snapshots save --force` prints the cut-off programs (`name (pid N)`) on stderr (`--force` has no effect on Linux).

On the first standalone save without a configured chain, Atomic mints a random per-worktree chain ID (`chain-HEX`) and prints the exact restore command to use on another machine:

```text
saved snap-01j... on chain chain-7c3f... generation 1 (metadata-only), 4.2 KiB uploaded; restore elsewhere with: atomic snapshots restore --chain chain-7c3f... --into <empty-folder>
```

A save reports success only after every changed chunk, the manifest, and the chain head are durably stored and checksum-verified. If a machine fails mid-save, the previous completed generation remains the active head. Saving a mounted worktree in which no file changed since the last save returns `unchanged: true` with zero bytes uploaded and the same generation, without pausing the worktree. A file counts as changed when it was written, created, deleted, renamed, or had its mode, owner, or links changed; reads, and the bookkeeping a filesystem writes when Atomic pauses, detaches, or mounts the image, don't count. The folders an operating system keeps at the top of a volume (`System Volume Information` and `$RECYCLE.BIN` on Windows; `.fseventsd`, `.Spotlight-V100`, `.Trashes`, and `.TemporaryItems` on macOS) are ignored.

Inspect requested versus effective status, the active filesystem engine, turn-end support, behind-head warnings, and the last saved snapshot:

```bash
atomic snapshots status
atomic snapshots status --check
atomic snapshots status --json
```

Inside an interactive session, run `/session snapshot` to view snapshot status and resume timings.

<Note>
Avoid setting `snapshots.chain` in global `~/.atomic/agent/settings.json`, because one global chain makes unrelated repositories share a single chain head. Let standalone saves mint a per-worktree chain, set `snapshots.chain` in a trusted project's `.atomic/settings.json`, or pass `--chain` / `ATOMIC_SNAPSHOTS_CHAIN` from a host.
</Note>

### Restore safely and roll back

Restore the latest snapshot for a chain onto a machine running the same operating system, then `cd` into the folder after the restore finishes:

```bash
atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"
cd "$HOME/work/REPO_NAME"
```

Replace `CHAIN_ID` with the chain ID printed by `save` or `status`, and `REPO_NAME` with your target folder name (run `restore` from outside the target folder and `cd` into it afterward so your shell isn't left pinned to the directory underneath the mount).

On Windows, restore into a folder on another machine rather than a second folder on the same host while the original worktree is still attached: two copies of the same chain share one disk identity, so Windows refuses the second attach with `mount-mismatch` (close the session that uses the other worktree so its save detaches it, or run `atomic snapshots fork` to use both on one machine at once).

Atomic verifies the cached base's size and SHA-256 and checks every downloaded chunk before applying onto a writable image. Restoring never discards unsaved local edits silently (any write to the image since the last save or restore—even one made in the same second or touching only file metadata—counts as unsaved):

- If your local image already has unsaved edits (or belongs to an unowned target), automatic session open keeps your local files untouched (`kept`), and explicit `atomic snapshots restore` refuses and suggests `atomic snapshots fork --new-chain` or `--force`.
- To discard unsaved local edits intentionally, pass `--force`: `atomic snapshots restore --force --into "$HOME/work/REPO_NAME"`, or `atomic snapshots rollback --generation N --force --worktree "$HOME/work/REPO_NAME"`.

Restoring over a worktree or rolling it back replaces its mounted image, so run these commands from outside the worktree. If your shell is inside it, Atomic refuses with `busy` before changing anything and prints the exact command to run from the parent folder (`cd PARENT_DIR && atomic snapshots ...` on Linux and macOS, or the PowerShell command `Set-Location -LiteralPath 'PARENT_DIR' -ErrorAction Stop; atomic snapshots ...` on Windows).

To list all retained generations and roll a worktree back to an earlier generation, run the following commands from outside the worktree:

```bash
atomic snapshots list --worktree "$HOME/work/REPO_NAME"
atomic snapshots rollback --generation 1 --worktree "$HOME/work/REPO_NAME"
```

Replace `REPO_NAME` with your worktree folder name. Rolling back verifies and mounts generation `1` first, then publishes its content as a new latest head (`head + 1`). Earlier generations stay intact and aren't deleted.

### Fork a chain or work across two machines

To branch an experiment from any saved generation without touching the source chain:

```bash
atomic snapshots fork \
  --from-chain CHAIN_ID \
  --generation 1 \
  --chain EXPERIMENT_CHAIN
```

Replace `CHAIN_ID` with your source chain ID and `EXPERIMENT_CHAIN` with a new chain ID of your choice, such as `experiment-1` (chain IDs may contain ASCII letters, digits, `.`, `_`, and `-`, and can't be `.` or `..`).

When two machines share one chain without a coordinator (such as two laptops):

1. Waking on machine B reads the chain head without modifying it (claim-free wake), so machine A isn't disrupted until machine B saves.
2. After machine B saves generation `G + 1`, running `atomic snapshots status` on machine A warns that machine A is behind the store head.
3. If machine A tries to save, Atomic refuses with `head-advanced` and keeps machine A's local files intact. Nothing is silently overwritten or merged.
4. On machine A, either pull machine B's work from outside the worktree with `atomic snapshots restore --into "$HOME/work/REPO_NAME"` (add `--force` if machine A has unsaved edits you want to discard), or keep machine A's local edits on a separate chain:

   ```bash
   atomic snapshots fork --new-chain
   ```

## Operating system and filesystem support

Snapshots restore only on the **same operating system**. Restoring a Linux snapshot on Windows or macOS (or vice versa) is refused immediately with `os-mismatch` before touching mounts or local files, and the session continues conversation-only.

The following table summarizes how worktree snapshots run on each operating system and filesystem:

| OS and filesystem | Image format | Diff engine (`auto`) | Privileges or helper | Automatic turn-end saves | Notes |
| --- | --- | --- | --- | --- | --- |
| **Linux, image folder supports reflink** (XFS `reflink=1`, btrfs, or overlayfs backed by XFS `reflink=1`) | `xfs-raw` (`.img`) | `metadata-only` (probe-verified) | Root (`sudo -n`) or `snapshots.mountHelper` | **On** (flush pending writes, brief freeze and reflink copy, immediate thaw) | Recommended for Linux hosts and workstations. Atomic probes `snapshots.imageDir` with a test reflink copy rather than guessing by filesystem name, so writes pause only for the flush and clone, never for diff or upload. A separate guard process ensures a killed save never leaves the worktree paused. Works on Ubuntu 22.04 (`xfsprogs 5.13`) and newer. |
| **Linux, image folder can't reflink** (ext4, XFS `reflink=0`, tmpfs) | `xfs-raw` (`.img`) | `content` | Root (`sudo -n`) or `snapshots.mountHelper` | **Off** (saves on `/quit`, end of `atomic -p`, release, close, or manual `atomic snapshots save`) | Automatic turn-end saves stay off so saves never freeze the worktree across a full content diff (`atomic snapshots status` notes this and recommends moving `snapshots.imageDir` to XFS `reflink=1` or btrfs). Running `atomic snapshots save` detaches the image, saves, and mounts it again (SDK live-mounted manual saves without `release` return `no-quick-copy`). Quitting with `/quit` or ending `atomic -p` saves the same way while keeping the worktree mounted. When your shell or another program holds the worktree open so it can't detach, the save trims free space, pauses the worktree for at most 10 seconds to copy the image, resumes it, and saves from the copy; it fails with `busy` (giving the `cd` command to save from outside when your shell is inside) only when the copy can't finish in time or has no room. Release saves detach the image before diffing and remount it with your edits if diff, size check, upload, or head update fails. Sparse copies preserve holes so host disk usage stays proportional to written data. `snapshots.imageDir` must be on a local disk: on NFS, SMB, FUSE and other network or userspace file systems the server, not the permissions Atomic can see, decides who can change a folder, so Atomic refuses one there (`state-folder-not-private`). Snapshot storage (`file://`, `s3://`, …) can still live on a network share. |
| **Windows (NTFS, ReFS, Dev Drive)** | `vhdx-ntfs` (`.vhdx`) | `content` | Administrator shell or `snapshots.mountHelper` | **Off** (saves on `/quit`, end of `atomic -p`, release, close, or manual `save`; turn-end skips with a notice) | Uses built-in `diskpart` and Storage module `Mount-DiskImage` / `Dismount-DiskImage` (no Hyper-V PowerShell module required). Saving detaches the VHDX after moving Atomic's own process off the volume and locking the volume exclusively: `atomic snapshots save` from a PowerShell prompt inside the worktree succeeds when no other program holds an open file or directory handle inside it, while `cmd.exe`, Git Bash, editors, or dev servers holding handles inside the worktree make `save` refuse with `busy` naming the blocking programs without detaching. Close them and run `atomic snapshots save --worktree WORKTREE_DIR` from outside the folder, or pass `--force` to detach anyway (open programs keep dead handles and fail reads/writes until restarted). Atomic sets an explicit VHDX ACL before attaching so your user can write, and passes `safe.directory` to its own session Git shells without editing `~/.gitconfig` (if an external terminal reports `dubious ownership` on a worktree woken from another machine, run `git config --global --add safe.directory WORKTREE_DIR`). Because NTFS is case-insensitive, `base create --repo` refuses repositories with case-colliding paths (`path-collision`) naming each colliding group. `System Volume Information` and `$RECYCLE.BIN` are ignored by Git automatically. Each worktree image Atomic attaches with its built-in controller carries a disk identity derived from its own snapshot chain (set before first attach; a `snapshots.mountController` or mount helper owns its image bytes and keeps its own), so a folder only ever shows its own chain's files even after a crash or power cut leaves a mount point behind (Atomic removes such a leftover before reusing the folder). Two worktrees of the same chain can't be attached at once (`mount-mismatch`); fork one into a new chain instead. When real-time antivirus or search indexing holds a newly written image open during `init` or an image copy, Atomic retries moving it into place for about 7 seconds before failing with a retryable `io` error suggesting excluding `snapshots.imageDir` from real-time scanning. `snapshots.imageDir` and every folder above it must be safe from other accounts (`state-folder-not-private` otherwise): an NTFS data volume formatted with `Format-Volume` gets a root owned by `NETWORK SERVICE`, which could rename the folders on it, so Atomic refuses an image folder anywhere on it. Keep `snapshots.imageDir` under your profile (the default), put it on a Dev Drive or ReFS volume (`Format-Volume` gives their roots to Administrators), or make Administrators the NTFS root's owner from an Administrator shell (`icacls 'D:\' /setowner '*S-1-5-32-544'`, replacing `D:` with the volume). A junction or symbolic link anywhere on the path is refused too; set `snapshots.imageDir` to the real path. So are a network share (`\\server\share\...`), a mapped network drive, and a volume not formatted NTFS or ReFS: on a share the server decides who can change a folder, and FAT and exFAT keep no permissions. Snapshot storage (`file://`, `s3://`, …) can still live on a network share. |
| **macOS (APFS, HFS+)** | `apfs-sparseimage` (`.sparseimage`) | `content` | Unprivileged (`hdiutil`) | **Off** (saves on `/quit`, end of `atomic -p`, release, close, or manual `save`; turn-end skips with a notice) | Because `hdiutil` detaches the sparse image to save, shells, editors, and dev servers open inside the worktree block it with `busy` (naming the open processes); close them and run `atomic snapshots save --worktree "$HOME/work/REPO_NAME"` from outside the folder, or pass `--force` to force-detach (programs using the folder then lose open handles and fail writes). Images are formatted as **Case-sensitive APFS** (matching Linux and Git; note that the worktree is case-sensitive even when your startup disk isn't, so imports relying on case-insensitivity behave as on Linux CI), and only Unicode-normalization collisions are refused (`path-collision`). Place the worktree, `snapshots.imageDir`, and `snapshots.baseCacheDir` on the macOS startup disk (macOS refuses to mount disk images on some volumes such as exFAT or case-sensitive APFS volumes, and Atomic prints this requirement plainly). `.fseventsd`, `.Spotlight-V100`, `.Trashes`, and `.TemporaryItems` are ignored by Git automatically. `snapshots.imageDir` and every folder above it must be on a local APFS or HFS+ disk: a mount without the `local` flag (SMB, NFS, AFP, WebDAV, or macFUSE) or another file system (such as FAT or exFAT) is refused with `state-folder-not-private`, because there the server or the file system, not the permissions Atomic checks, decides who can change a folder. Snapshot storage (`file://`, `s3://`, …) can still live on a network share. |

Run the following commands to check which engine, image format, and turn-end mode Atomic selects for your directory:

```bash
atomic blockdiff probe .
atomic snapshots status
```

Inside a Linux container started without extra privileges, Atomic checks for `/dev/loop-control` and `CAP_SYS_ADMIN` up front and fails with `privileges` naming what is missing—run the container with `--privileged` or configure `snapshots.mountHelper` so the host mounts worktree images.

### Who can change the snapshot state folders {#state-folder-security}

Atomic uses the folders in `snapshots.imageDir` only while no other account can change them, because their markers choose which disk image a save reads and a restore replaces. Like OpenSSH (`StrictModes`), PostgreSQL and GnuPG, it checks owner and permissions:

- The image folder, each worktree's folder inside it, and every folder above them belong to you or root. On Windows they belong to you, `SYSTEM`, Administrators or TrustedInstaller. Accounts with the backup, restore or take-ownership privileges, such as Backup Operators, can change any folder whatever its permissions.
- No other account can write, rename or replace any of them.
- They're on a local disk. On a network share or a userspace file system (NFS, SMB, FUSE and the like), a server decides who can change a folder, whatever its permissions say, so Atomic refuses one there.

When a check fails, Atomic refuses with `state-folder-not-private`. The message names the folder and gives the command that fixes it.

Keep `snapshots.imageDir` out of folders a sync client mirrors (OneDrive, Dropbox, iCloud Drive, Google Drive). The client changes them as you whenever the synced copy changes elsewhere, so anyone who can write that copy can change your state folders.

Overlayfs, the root file system of most containers, is accepted on the same owner and permission checks. Those checks see the permissions the overlay shows, not the folders it's built from (its layers). Whoever can write a layer folder can add, remove or rename entries in a state folder, or replace a folder above it, whatever the overlay's permissions say. The kernel's [overlayfs documentation](https://docs.kernel.org/filesystems/overlayfs.html) calls changes to the layers of a mounted overlay unsupported, with undefined results, but the kernel doesn't stop them. Who can write the layers depends on what set up the overlay:

- Docker, containerd and Kubernetes: the host's root account, and anyone the host lets control the container engine, such as members of the `docker` group (Docker documents this as root-level access) or users who may run privileged or `hostPath` pods on that node.
- Rootless Podman or Docker: the host account that runs it, whose home folder holds the layers, and the host's root account.
- An overlay mounted on the host itself (a live system, `systemd-sysext`, or one mounted in a user namespace): whoever can write the `lowerdir` and `upperdir` folders that `/proc/self/mountinfo` lists for it. Atomic checks those folders when it can see them, as on a plain host. It applies the same checks to the state folder's counterpart in each layer and to every folder above it, and refuses, naming the layer folder, if another account could change one or add a name to it. Inside a container the layer folders are paths on the host that Atomic can't see, so there it checks only the overlay's own permissions.
- A layer on a network file system, such as a Podman additional image store on NFS: anyone who can write that share. Atomic can't detect this, because a folder on the overlay reports overlayfs, not the network file system. Don't keep `snapshots.imageDir` in a container whose image comes from a network share.

If you don't trust whoever can write the layers, set `snapshots.imageDir` to a folder on a local volume. Then whoever can write the volume's folder on the host can change the state folders: for a named Docker volume, the host's root account; for a bind mount, whoever that host folder's permissions let in (in a container without a user namespace, that includes the host account with your user ID).

### Faster Linux saves with an XFS (`reflink=1`) image directory

On stock Linux ext4 hosts, snapshots save by detaching the image when a session closes or you quit Atomic (or when you run `atomic snapshots save --worktree DIR` from outside), and mount it again right after. When your shell or another program is inside the worktree, quitting saves it without detaching instead: Atomic pauses the worktree and copies the image, stopping the copy and resuming the worktree within 10 seconds of the pause if it hasn't finished. Moving `snapshots.imageDir` and `snapshots.baseCacheDir` onto an XFS (`reflink=1`) volume unlocks **automatic turn-end saves during the session** (not only at close) and metadata-only diffs, because Atomic can copy-on-write clone the frozen image in milliseconds instead of detaching or reading every block.

Use a spare disk (such as `/dev/nvme1n1`) or a loop-backed image file on your existing disk, mount it, and point Atomic at it:

```bash
# Option A: format a spare disk (replace /dev/nvme1n1 with your unmounted disk)
sudo mkfs.xfs -m reflink=1 /dev/nvme1n1
sudo mkdir -p /mnt/atomic-snapshots
sudo mount /dev/nvme1n1 /mnt/atomic-snapshots

# Option B: create a 50 GiB sparse XFS loop file on an existing ext4 disk
truncate -s 50G "$HOME/atomic-snapshots-xfs.img"
mkfs.xfs -m reflink=1 "$HOME/atomic-snapshots-xfs.img"
sudo mkdir -p /mnt/atomic-snapshots
sudo mount -o loop "$HOME/atomic-snapshots-xfs.img" /mnt/atomic-snapshots

sudo chown -R "$USER:$USER" /mnt/atomic-snapshots
mkdir -p /mnt/atomic-snapshots/images /mnt/atomic-snapshots/bases
```

Then set both directories in `~/.atomic/agent/settings.json` (keeping both on the same XFS filesystem lets `init` and `restore` reflink-clone bases directly):

```json
{
  "snapshots": {
    "imageDir": "/mnt/atomic-snapshots/images",
    "baseCacheDir": "/mnt/atomic-snapshots/bases"
  }
}
```

Verify that `atomic snapshots status` reports `metadata-only` and turn-end saves enabled.

## What is saved and what is left out {#what-is-left-out}

Because snapshots operate on the mounted worktree disk image, everything inside the image is saved and restored byte-for-byte on the same OS. The following table summarizes what is included and excluded:

| Category | Included in snapshots | Details |
| --- | --- | --- |
| **Files inside the worktree image** | Yes | Tracked files, untracked files, gitignored build outputs, installed dependencies inside the image, local Git commits, file permissions, executable bits, symlinks, and submodules inside the image. |
| **Windows local-account file ACLs** | No (per-machine SIDs don't resolve elsewhere) | Files that keep inherited permissions (the default) work on every machine because Atomic gives the current user Modify on the worktree image. Custom permissions restricting a file to a local account of the saving machine (for example with `icacls`) don't carry their meaning to another Windows machine because that account doesn't exist there, which can make the file unreadable even to administrators. Don't narrow permissions on files inside a worktree you plan to wake elsewhere, or reset them with `icacls PATH /reset /T` after the wake. |
| **Running processes and memory** | No | Snapshots are disk-only; running dev servers, watchers, and shell processes restart after a wake. |
| **Files outside the worktree image** | No | Global Atomic state (`~/.atomic/agent/`), home directory files outside the mounted image, and host-injected credentials kept outside the image aren't captured. |

<Warning>
Because a disk-image snapshot captures every file inside the mounted worktree image, keep secrets and cloud credentials outside the worktree directory (and never inside `settings.json` or `snapshots.storage`). If you want snapshot chunks, manifests, and prepared base descriptors encrypted before upload, turn on optional client-side AES-256-GCM encryption; see [Configure encryption](/worktree-snapshots/cloud-storage#configure-encryption) and [What stays visible with client-side encryption](/worktree-snapshots/cloud-storage#what-stays-visible-with-client-side-encryption).
</Warning>

## What snapshots cost

Worktree snapshots use both local disk space and external object storage:

- **Local disk space:** New sparse worktree images default to a virtual size of `20 GiB` (`snapshots.imageSizeBytes`), but actual disk usage stays proportional to written data because Atomic uses copy-on-write reflinks on XFS (`reflink=1`) and btrfs and hole-preserving sparse copies on other filesystems. Atomic also caches verified prepared base images in `snapshots.baseCacheDir` (default `~/.atomic/agent/snapshot-bases`) and cloud objects in `snapshots.cacheDir` (default cap `512 MiB`).
- **Free disk space for the image:** A sparse image takes disk space as the worktree fills, and when the disk under it fills up, the worktree's writes fail. So `init`, `restore`, `fork --into`, and `base create` refuse with `image-too-large` unless the disk holding `snapshots.imageDir` has room for the image at its full size plus `1 GiB` spare; the message names what is needed, what is free, and the fix (free up space, or point `snapshots.imageDir` at a disk with room). A save reports `lowDiskSpace` (and a session warns once) when free space later drops below what the image may still take.
- **When the disk fills anyway:** On Linux the worktree's XFS file system stops at the first metadata write that fails for lack of space instead of retrying it, and Atomic saves nothing while a write error from the current mount is on record: each save first checks the copy it is about to upload with `xfs_repair -n` and publishes only a copy that passes. Free up space, close programs that use the worktree, unmount it (`sudo umount DIR`), and from its parent folder run `atomic snapshots restore --into DIR` to mount it again and save what the disk holds (then `cd DIR`), or `atomic snapshots restore --force --into DIR` to discard the changes since the last save. On Windows, writes to a worktree whose image's disk is full fail and Windows detaches the image, so the worktree folder looks empty; `save` then says the disk is full. Free space on that drive, then run `atomic snapshots restore --chain CHAIN_ID --into DIR` from outside the folder to mount it again.
- **When snapshot storage is full:** When the disk that holds a `file://` storage folder is full, a save fails with `no-space`, names the storage, and changes nothing that was saved before. A save that stopped partway leaves the chunks it already stored; `atomic snapshots collect` deletes them after they are older than its grace period (1 hour by default), or right away with `atomic snapshots collect --grace 0 --no-active-writers` while nothing else saves to that storage. Free space on that disk, then save again.
- **Cloud storage and transfer:** Only changed 4 KiB blocks grouped into 8 MiB zstd-compressed chunks are uploaded, capped at `4 GiB` per snapshot diff (`snapshots.maxDiffBytes`). Identical chunks deduplicate across generations by SHA-256. Keep snapshot storage in the same cloud region as your machines to avoid cross-region egress fees.
- **Typical speed on Linux XFS (`reflink=1`) with cloud storage:** On a medium TypeScript repository (such as `nestjs/nest`) backed by Azure Blob Storage, initializing a worktree from a cached base takes about 1–2 seconds, saving takes about 1–5 seconds (uploading about 3.5 MB for small edits or proportional bytes for new build output), and waking on a fresh machine takes about 3 seconds with a warm base cache (or 40–60 seconds on a cold machine that downloads the base first).
- **Retention and cleanup:** By default, Atomic keeps every generation of every live chain (`snapshots.keepGenerations` unset). Set `snapshots.keepGenerations` to cap retained history per chain, and run `atomic snapshots collect` periodically (default `--grace 3600` seconds; values under `1800` seconds—and stores that can't refuse a stale delete, which otherwise exit `3` without deleting anything—require `--no-active-writers`, an assertion that no machine is saving to that storage during collection). See [Manage the local cache and run garbage collection](/worktree-snapshots/cloud-storage#manage-the-local-cache-and-run-garbage-collection).

## Snapshots from Atomic 0.10.x

Atomic 0.11.0 doesn't migrate Git-patch snapshots written by 0.10.31 or earlier. Instead, the upgrade behaves as follows:

- **Off by default after upgrade:** Upgrading from 0.10.x leaves worktree snapshots off until you turn them on with the 0.11 setting (`atomic snapshots on --storage URL`). A leftover 0.10.x `snapshots.enabled: true` in `settings.json` is ignored and never counts as requested, even after `snapshots.storage` is configured; `atomic snapshots status` shows `Requested: off` and names the leftover key once, sessions show the notice at most once per session while it exists, and `atomic snapshots on` or `off` writes `snapshots.on` and deletes `snapshots.enabled`.
- **Lazy deletion, never blocking startup or the first prompt:** When you open a session containing pre-0.11 `worktree_snapshot` entries, Atomic opens your entire conversation intact (every message, branch, and fork link stays untouched) and shows a plain notice that older-format saved files aren't restored. Old snapshot entries are replaced in place in the background after your first prompt—never during startup and never holding the first prompt—with lightweight tombstones (`custom` entries with `customType: "atomic.snapshot.removed"`), and old blob rows are removed only after a resumable background sweep has tombstoned every legacy entry (past a 24-hour quiet window and grace period).
- **Mixed-version safety:** Older 0.10.31 clients sharing the same database still open tombstoned sessions cleanly (conversation-only), while 0.10.31 clients that continue writing old snapshots have those entries cleaned up later by 0.11.0.
- **Removed settings:** Old `settings.json` keys (`snapshots.enabled`, `snapshots.includeUntracked`, `snapshots.includeIgnored`, `snapshots.maxFileBytes`, `snapshots.maxSnapshotBytes`, `snapshots.exclude`, `snapshots.baseFrom`, `snapshots.fullEvery`, `snapshots.pool`, `snapshots.autoCollect`, `snapshots.collectIntervalSeconds`, `snapshots.graceSeconds`, and `resume.setupCommand`) don't crash Atomic; `atomic snapshots status` prints one plain notice per key naming its replacement.

## Key settings

The following table lists the most common `snapshots.*` settings (see [Settings](/settings#snapshots) for the full list):

| Setting | Default | Meaning |
| --- | --- | --- |
| `snapshots.on` | `false` | Request worktree snapshots on (`true`) or off (`false`) in `settings.json`; requires valid `snapshots.storage` to take effect. |
| `snapshots.storage` | None | Credential-free URL for snapshot objects (`az://`, `abfss://`, `https://...`, `s3://`, `gs://`, or `file://`). |
| `snapshots.baseStorage` | None | Optional separate read-only storage URL for shared prepared repository bases. |
| `snapshots.engine` | `"auto"` | Diff engine: `"auto"`, `"metadata-only"`, or `"content"`. |
| `snapshots.imageSizeBytes` | `21474836480` (20 GiB) | Virtual size in bytes for newly created sparse disk images. Restore and fork don't check it. |
| `snapshots.maxDiffBytes` | `4294967296` (4 GiB) | Maximum stored snapshot diff size in bytes before save refuses with `image-too-large`. |
| `snapshots.chunkSizeBytes` | `8388608` (8 MiB) | 4 KiB-aligned logical bucket size for chunking `.bdiff` data across generations. |
| `snapshots.compression` | `"zstd"` | Per-chunk compression (`"zstd"` level 1 or `"none"`). |
| `snapshots.keepGenerations` | None (unlimited) | Optional cap on retained generations per chain. |
| `snapshots.baseCacheDir` | `~/.atomic/agent/snapshot-bases` | Local directory for verified read-only prepared base images. |
| `snapshots.imageDir` | `~/.atomic/agent/snapshot-images` | Local directory for active worktree disk images and chain markers. It and every folder above it must be on a local disk (not a network share); snapshot storage can still be on one. |
| `snapshots.mountHelper` | None | Unix socket or Windows named pipe path for an out-of-process privileged mount helper. |

## What's next

- [Store snapshots in the cloud](/worktree-snapshots/cloud-storage) — configure Azure Blob, Amazon S3, Google Cloud Storage, local `file://`, host credential rotation, and encryption.
- [Worktree snapshots reference](/worktree-snapshots/reference) — inspect the CLI/SDK/RPC mapping, SDK functions, mount-helper protocol, and error codes.
- [Resume sessions on any machine](/guides/resume-on-any-machine) — combine shared PostgreSQL session storage, worktree snapshots, and `.atomic/blueprint.yaml` environment blueprints.
