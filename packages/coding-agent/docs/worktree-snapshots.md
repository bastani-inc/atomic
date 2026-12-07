---
title: "Save and restore worktree snapshots"
sidebarTitle: "Worktree snapshots"
description: "Turn on disk-image worktree snapshots, save and restore workspaces across machines on the same OS, roll back or fork chains, and speed up saves on Linux."
---

Turn worktree snapshots on with one setting (`snapshots.on`, or `atomic snapshots on --storage URL`): Atomic saves your worktree automatically—including uncommitted edits, untracked files, and build outputs—and waking a session on another machine of the same operating system restores those files so you can keep working, roll back, or fork without losing changes. Use this guide to turn snapshots on, run daily save, restore, rollback, and fork workflows, and speed up saves on Linux.

This page is a task guide for day-to-day workflows. For cloud storage setup, roles, and encryption, see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage). For SDK functions, RPC commands, platform internals, error codes, and 0.10.x migration details, see [Worktree snapshots reference](/worktree-snapshots/reference).

<Columns cols={2}>
  <Card title="Configure snapshot storage" href="/worktree-snapshots/cloud-storage">
    Set up Azure Blob or ADLS Gen2, Amazon S3, Google Cloud Storage, or local `file://` storage, credentials, and encryption.
  </Card>
  <Card title="Worktree snapshots reference" href="/worktree-snapshots/reference">
    CLI/SDK/RPC mapping, SDK functions, mount-helper protocol, platform details, `SnapshotError` codes, and storage layout.
  </Card>
</Columns>

## How disk-image snapshots work

Disk-image snapshots follow the design Cognition describes in [Blockdiff: How we built our own file format for VM disk snapshots](https://cognition.com/blog/blockdiff), and store every save in the open `BDIFFv1` file format of Cognition's [blockdiff](https://github.com/CognitionAI/blockdiff) tool:

1. **One prepared base image per repository and OS:** Atomic builds one shared sparse disk image holding a checkout and installed dependencies, stores it once as a compact `.bdiff`, and caches a verified read-only copy on each machine running that OS.
2. **Copy-on-write worktrees:** Initializing or restoring a worktree makes a writable copy of the cached base image, so each worktree gets its own writable disk image. Where the file system supports reflink clones, the copy is one, and shares the base's unchanged blocks instead of duplicating them.
3. **One `.bdiff` per save, against the save before it:** Each save writes one `BDIFFv1` file (a `.bdiff`) that holds the 4 KiB blocks of the worktree image written since the last save. Atomic finds them by comparing the image with a copy of it that the worktree kept from that save. On Linux with an XFS (`reflink=1`) or btrfs image folder, the comparison reads only the file system's block maps, never the blocks themselves. That `.bdiff` is a *layer*.
4. **A generation is a stack of layers on its base:** Each save publishes a new generation made of the layers of the generation before it plus its own. After 4 layers, or when the worktree has no copy of the last save to compare with, a save writes one `.bdiff` against the base instead, which starts a new stack; see [How saves stack](#how-saves-stack). Saved generations never change, so a rollback or fork never alters an earlier one. The chain head moves to the new generation atomically by compare-and-swap (CAS), so two machines can't overwrite each other's saves.
5. **Wake, restore, rollback, and fork apply the layers in order:** Atomic downloads a generation's layers, makes a writable copy of the cached base (a reflink clone where the file system supports it), and applies the layers to it, oldest first. A rollback, or a fork in the same snapshot storage, publishes a new generation that names the same layers, so it uploads no data.
6. **Chunks and compression only store and move a layer:** To upload a layer, Atomic groups its changed blocks into chunks by where they are in the image: one chunk per 8 MiB of the image by default (`snapshots.chunkSizeBytes`), or one per 64 MiB for a layer on the last save whose writes are scattered thinly across the image (filling under an eighth of each `snapshots.chunkSizeBytes` bucket it touches, on average: 1 MiB of 8 MiB by default), which can otherwise make a wake download thousands of small chunks. It compresses each chunk with zstd by default (`snapshots.compression`), and names it by its SHA-256, so a chunk that's already stored isn't uploaded again. Putting a layer's chunks back together gives one standard `BDIFFv1` file, the format upstream `blockdiff` reads. When one `.bdiff` against the base changed the image in more separate places than one generation can record, Atomic tries to merge nearby changes that share a chunk, uploading the unchanged bytes between them. That can't help when too few changes share a chunk (with a small `snapshots.chunkSizeBytes`, for example), when merging would take the diff past `snapshots.maxDiffBytes` or past the disk space the save found for it (on btrfs, which can span disks its mount doesn't name, Atomic doesn't merge), or with a separate `snapshots.baseStorage`, where Atomic never merges so the base's bytes stay only there; the save is then refused with `image-too-large`.
7. **One format on every OS:** Saves on Linux, macOS, and Windows all write `BDIFFv1` layers. A snapshot still restores only on the OS that saved it, because its image holds that OS's own file system (see the next list).

Atomic differs from whole-VM snapshot systems in three intentional ways:

- **Per-worktree images, not whole machines or processes:** Atomic snapshots only the mounted worktree disk image, leaving the host OS and your home directory separate; after a wake, dev servers, watchers, and background shells must be restarted (you can automate startup through `.atomic/blueprint.yaml` or extension `session_start` hooks).
- **Opt-in by default:** Snapshots stay off on fresh installs and after upgrading from Atomic 0.10.x until you turn them on with an explicit `snapshots.storage` location, so Atomic never creates disk images or uploads workspace files unasked.
- **Same-OS restore only:** Because each disk image carries a native filesystem (`xfs-raw` on Linux, `vhdx-ntfs` on Windows, `apfs-sparseimage` on macOS) for byte-for-byte fidelity, a snapshot restores only on the same operating system (`os-mismatch` continues conversation-only).

Snapshots save a worktree that `atomic snapshots init` created inside a disk image; they don't save an ordinary `git clone` checkout. To move work in progress into a snapshot-backed worktree, commit and push it first, then create a prepared base from that branch (`--ref BRANCH`).

**Session storage** (SQLite or PostgreSQL) keeps conversations and a small pointer to each snapshot. **Snapshot storage** (`snapshots.storage`) keeps prepared bases, chunked diffs, manifests, and chain heads. Snapshot data never goes into SQLite or PostgreSQL.

Worktree snapshots are **off by default** on fresh installs and after upgrading from Atomic 0.10.x (a leftover 0.10.x `snapshots.enabled` key is ignored and never turns snapshots on). Across every surface (`settings.json`, CLI, environment variables, SDK, and RPC), snapshots are effectively on only when you request them on **and** configure valid `snapshots.storage` with resolvable credentials. If snapshots are requested on without valid storage, Atomic writes no snapshot data anywhere, shows one plain notice naming the enabling surface and its fix, and continues the session normally:

```text
Requested: on (global settings: ~/.atomic/agent/settings.json) · Storage: not configured · Snapshots: off, nothing is being saved
```

Running `atomic snapshots status` in a folder that isn't a snapshot worktree yet tells you plainly that nothing in that folder is saved and prints the `base create` and `init` commands to set one up, whether snapshots are on or off.

### How saves stack {#how-saves-stack}

The following table shows the generations that six saves make in a new worktree on Linux with an XFS (`reflink=1`) image folder. Before each save, a 300 KB file of random bytes was added, so each layer holds about 300 KB. The **Stored** column is what `atomic snapshots list` prints for each generation: the stored size of the layer its own save wrote. A save can upload less, because a chunk that's already stored isn't uploaded again.

| Generation | What its save wrote | Layers the generation is made of | Stored |
| --- | --- | --- | --- |
| 1 | One `.bdiff` against the base | 1 | 304.3 KiB |
| 2 | The blocks written since generation 1 | 1, 2 | 295.8 KiB |
| 3 | The blocks written since generation 2 | 1, 2, 3 | 296.0 KiB |
| 4 | The blocks written since generation 3 | 1, 2, 3, 4 | 296.0 KiB |
| 5 | One `.bdiff` against the base, because generation 4 already has 4 layers | 5 | 1.4 MiB |
| 6 | The blocks written since generation 5 | 5, 6 | 296.3 KiB |

Restoring a generation downloads every layer it's made of: generation 4 needs the layers of generations 1 to 4. A save writes one `.bdiff` against the base, which starts a new stack, when any of the following is true:

- You ran `atomic snapshots save --full` (SDK `saveSnapshot({ full: true })`, RPC `save_snapshot` with `full`). When the generation it builds on is made of more than one layer, it saves even if no file changed since the last save; when that generation is one `.bdiff` against the base, a save with no change still reports that nothing changed.
- The generation it builds on already has 4 layers.
- The layers would hold more than twice what one `.bdiff` against the base holds, or more than `snapshots.maxDiffBytes` together.
- The generation's manifest, which lists every layer's chunks, would grow past the most a save writes as one manifest (just under 16 MiB). That takes a stack of saves that each changed the image in very many separate places.
- The worktree has no copy of the last save to compare with: on the first save after `init`, the first save after a rollback, and the save after one that warned that the disk had no room for the copy (see [What snapshots cost](#what-snapshots-cost)).
- The worktree is on Windows, or uses a mount helper or an SDK mount controller. Every save there writes one `.bdiff` against the base.

On Linux with a reflink image folder, layers also need `snapshots.baseCacheDir` on the same file system as the image folder, as [Use a reflink file system for your snapshot folders](#reflink-folders) recommends; otherwise every save writes one `.bdiff` against the base.

On Linux with an XFS (`reflink=1`) or btrfs image folder, a wake, a restore, or a fork into a folder keeps a copy of the image taken before it mounts it, so the first save after it can add a layer too, unless the generation already has 4 layers or the copy couldn't be made. That layer also holds the blocks that mounting the image rewrote in its XFS log, which compress well: after a wake, a save of a one-line edit wrote 2.1 MB of blocks and uploaded 11 KB. Where the image folder can't clone files, no copy is kept until a save, so the first save after a wake writes one `.bdiff` against the base.

To see which layers a generation is made of when snapshot storage is a `file://` folder without client-side encryption (which encrypts manifests), read the generation's manifest with `jq`. From inside the worktree, run the following commands:

```bash
manifest=$(atomic snapshots list --json | jq -r '.generations[-1].manifestKey')
jq -c '.layers[]? | {generation, storedBytes}' "STORE_DIR/$manifest"
```

Replace `STORE_DIR` with the folder in your storage URL, such as `/srv/atomic-snapshots` for `file:///srv/atomic-snapshots`. When generation 4 of the example is the newest, the output is:

```text
{"generation":1,"storedBytes":311606}
{"generation":2,"storedBytes":302880}
{"generation":3,"storedBytes":303120}
{"generation":4,"storedBytes":303143}
```

A generation stored as one `.bdiff` against its base (manifest `version` 3) prints nothing. For every manifest field, see [Storage layout and garbage collection](/worktree-snapshots/reference#storage-layout-and-garbage-collection).

## Before you begin

Before turning worktree snapshots on, confirm you have:

- Atomic 0.11.0 or later installed on every machine that saves or restores snapshots.
- An explicit snapshot storage location (Azure Blob Storage or Azure Data Lake Storage Gen2 (ADLS Gen2), Amazon S3 or an S3-compatible store, Google Cloud Storage, or a local `file://` directory).
- Mount permissions for your operating system: root (`sudo -n`) or `snapshots.mountHelper` on Linux, an Administrator shell or `snapshots.mountHelper` on Windows, or standard unprivileged `hdiutil` on macOS.
- On Linux, `git` and the `xfsprogs` package (`mkfs.xfs`), which minimal images such as containers often leave out. Install them with `sudo apt-get update && sudo apt-get install -y git xfsprogs` on Debian and Ubuntu, `sudo dnf install -y git xfsprogs` on Fedora and RHEL, or `apk add git xfsprogs` on Alpine. A container also needs access to loop devices; see [Run snapshots in a container](#containers).

## Turn snapshots on

Snapshots require an explicit storage URL. Never put credentials or Shared Access Signature (SAS) tokens in `settings.json` or storage URLs; see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).

A running session decides whether to save at the end of a turn with the snapshot settings it opened with: turning snapshots on from another shell (or by editing `settings.json`) starts turn-end saves in sessions opened afterwards, or after `/reload`. Saves at session end, and turning snapshots off, use the current settings.

Settings resolve from highest to lowest precedence across surfaces: **RPC** (`set_snapshots`) → **SDK** (`createAgentSession({ snapshots })`) → **CLI flags** (`--snapshots*`) → **environment variables** (`ATOMIC_SNAPSHOTS*`) → **trusted project `.atomic/settings.json`** → **global `~/.atomic/agent/settings.json`** → **default (off)**.

In the following copy-paste examples, replace `ACCOUNT_NAME` with your Azure storage account name, `BUCKET_NAME` with your S3 bucket name, or `USERNAME` with your Windows user name (or choose any absolute local path for `file://`).

<Tabs>
  <Tab title="CLI">
    1. Turn snapshots on in global settings (add `--project` to save in `.atomic/settings.json`):

       ```bash
       # Local directory on one machine (Linux/macOS;
       # on Windows use file:///C:/Users/USERNAME/atomic-snapshots):
       atomic snapshots on --storage "file://$HOME/atomic-snapshots"

       # Or cloud object storage (Azure Blob, Amazon S3, or Google Cloud Storage):
       atomic snapshots on \
         --storage az://ACCOUNT_NAME/atomic-snapshots/team-a
       ```

       Confirm that it prints `Snapshots turned on in global settings (storage: URL).` If it prints `Saved snapshots on` instead, an environment variable such as `ATOMIC_SNAPSHOTS=0`, or the project's settings, keeps your setting from applying here; the same line names which one and how to use your setting.

    2. Check the storage, and check that this machine can mount worktree images:

       ```bash
       atomic snapshots status --check
       ```

       `--check` writes and reads back one object in the storage, then makes, mounts, detaches, and deletes a small test disk image in `snapshots.imageDir`. Confirm that it prints `Check: ok` and exits `0`. If it prints `Mount check: failed`, that line names what's missing and how to fix it; in a container, see [Run snapshots in a container](#containers). `atomic snapshots on` runs the same checks and prints a warning for each one that fails.

    3. Optional: Override settings for one run without editing `settings.json`, or turn snapshots off later:

       ```bash
       ATOMIC_SNAPSHOTS_STORAGE=s3://BUCKET_NAME/atomic-snapshots atomic --snapshots
       atomic --no-snapshots
       atomic snapshots off
       ```
  </Tab>
  <Tab title="settings.json">
    Add `snapshots.on` and `snapshots.storage` to `~/.atomic/agent/settings.json` (or `.atomic/settings.json` in a trusted project), then run `atomic snapshots status --check`:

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
    Export the snapshot environment variables before starting Atomic, then run `atomic snapshots status --check`:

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

To share read-only prepared bases across many workspaces or tenants, point `snapshots.baseStorage` (`ATOMIC_SNAPSHOTS_BASE_STORAGE`, or `--base-storage` on an `atomic snapshots` command) at a shared read-only base store so each per-session prefix stores only diffs.

## Save, restore, roll back, and fork

Follow these procedures for prepared bases, daily saves, restores, rollbacks, and forks.

### Prepare a base and initialize a worktree

1. Build and upload a prepared repository base image once for your repository and operating system:

   ```bash
   atomic snapshots base create \
     --repo https://github.com/ORG_NAME/REPO_NAME.git \
     --ref BRANCH
   ```

   Replace `ORG_NAME` and `REPO_NAME` with your repository owner and name, and `BRANCH` with a branch, tag, or commit SHA (such as `main`). Each step prints on stderr, and stdout prints `created base BASE_ID (...)`, where `BASE_ID` looks like `base-9f2a...`.

   Running the same command again while `BRANCH` points at the same commit prints `reused base BASE_ID, prepared before from commit COMMIT (...)` without hashing or uploading another image (for the same storage, OS, architecture, `--size`, and `--env-hash`, when client-side encryption is off).

2. From outside the target folder, initialize the worktree and then change into it after the mount finishes:

   ```bash
   atomic snapshots init --base BASE_ID --worktree "$HOME/work/REPO_NAME"
   cd "$HOME/work/REPO_NAME"
   ```

   Replace `REPO_NAME` with an empty or non-existent directory name. On Linux and macOS, always run `cd` **after** `init`, `restore --into`, or `fork --into` finishes so your shell isn't pinned to the covered folder underneath.

   Confirm that `atomic snapshots init` prints `initialized worktree on chain ...` and `atomic snapshots status` reports the active chain and image format.

### Save and inspect snapshots {#inspecting-snapshots}

Save the worktree at any quiet point (when no agent turn is running):

1. Run `atomic snapshots save` according to your operating system:

   - **Linux (reflink image folder: XFS `reflink=1` or btrfs):** Run inside the worktree:

     ```bash
     atomic snapshots save
     ```

   - **Linux (non-reflink image folder: ext4, XFS `reflink=0`, tmpfs):** Run `atomic snapshots save` from outside (`--worktree DIR`) or inside the worktree. When nothing uses the worktree, Atomic detaches the image, saves, and mounts it again. When your shell or another program is inside, Atomic pauses the worktree for at most 10 seconds to copy its image and saves from the copy; if the copy can't finish in time or lacks room, `save` fails with `busy` naming blocking programs as `name (pid N)` and printing `cd PARENT_DIR && atomic snapshots save ... --worktree WORKTREE_DIR`.
   - **Windows:** From an Administrator shell, `atomic snapshots save` doesn't detach the worktree: Atomic flushes it, takes a shadow copy (Volume Shadow Copy) of the drive that holds its image, saves from that copy and deletes it, so programs keep working in the worktree, with files open or a shell inside it. That needs Atomic to run elevated, the Volume Shadow Copy service not to be disabled, and the image on a local NTFS, ReFS or Dev Drive volume with a drive letter. Otherwise the save detaches the worktree as before, and a refusal says why it couldn't use a shadow copy: run `atomic snapshots save` from a PowerShell prompt inside the worktree (succeeds when no other program holds a file or folder handle inside it), or from outside with `--worktree WORKTREE_DIR` (for example `C:\Users\USERNAME\work\REPO_NAME`). If another program (`cmd.exe`, Git Bash, an editor, a dev server, or a watcher) holds the worktree open, `save` refuses with `busy` without detaching: programs holding open files or running from inside the worktree are named as `name (pid N)`, while a shell, editor, or watcher holding only a folder handle can't be enumerated by Windows Restart Manager, so the error prints a hint naming those common causes instead. Close them and run from outside, or pass `--force` to detach anyway.
   - **macOS (image folder on APFS, such as the startup disk):** Run inside the worktree, or from outside with `--worktree WORKTREE_DIR`. Atomic clones the mounted image and saves from the clone, so shells, editors, and dev servers inside the worktree keep running (see [Turn-end saves on macOS](#macos-turn-end-saves)):

     ```bash
     atomic snapshots save
     ```

   - **macOS (image folder that can't clone files, such as HFS+):** Close any shells, editors, or dev servers inside the worktree (a shell inside the folder holds an open working-directory handle that blocks `hdiutil detach` with `busy`, naming processes as `name (pid N)`), and run `save` from outside:

     ```bash
     atomic snapshots save --worktree "$HOME/work/REPO_NAME"
     ```

   Replace `REPO_NAME` with your worktree folder name. On Windows without a shadow copy, and on macOS when the image folder can't clone files, passing `--force` detaches the image even while programs are using the folder—those programs then keep dead handles and fail writes until restarted, and `save --force` prints any identified cut-off programs (`name (pid N)`) on stderr (`--force` has no effect on Linux).

   While the image is detached (during a save, or after one that ended a session), a program that writes into the worktree folder gets a permission error: Atomic keeps the folder under the image read-only on Linux and macOS, and on Windows refuses everyone new files and folders in it ("Access is denied"), so nothing lands where mounting the image again would hide it. While the worktree is mounted, its own permissions apply as usual. On Windows a save sets that refusal before the image leaves the folder, also on a worktree an earlier version of Atomic mounted, and a program running with its backup or restore privilege turned on can still make a folder there (new files stay refused). If Windows won't set the refusal, Atomic says so, with why (for example an Allow rule ahead of it that still lets a named account write there, or icacls's own error), once in each command or session that finds it (each `atomic snapshots` command runs on its own; `--json` has `unprotectedFolder`), and saves keep what they find there beside the worktree as described next. If something writes there anyway (a program running as root, or on Windows a folder made by a program with its backup or restore privilege turned on), the save takes it out before it mounts the image again and keeps it next to the worktree, in a new folder only you can open named `.REPO_NAME.written-while-detached-XXXXXX` (with a numbered subfolder for each look the save took, so a file written twice keeps both copies). It isn't put into the worktree, so saves don't include it. The save prints a warning that names that folder, the entries in it, and the command to look at them (`ls -la FOLDER`, or `Get-ChildItem -Force -LiteralPath FOLDER` on Windows); move what you want to keep into the worktree. An entry the save can't take out stays hidden under the worktree, and the warning names it with how to reach it (on Linux, so does a save that couldn't check that folder right after mounting the worktree again): leave the worktree, unmount it (`sudo umount WORKTREE_DIR` on Linux, `hdiutil detach WORKTREE_DIR` on macOS), move the entry out, then mount the worktree again with `cd PARENT_DIR && atomic snapshots restore --into WORKTREE_DIR`. If something keeps writing into the folder for the whole save, or (on Windows, which mounts a volume only at an empty folder) writes there just before the save mounts the worktree again, the save leaves the worktree detached and fails with `not-mounted`. The error names what is in the folder and where the save kept the rest; stop the program writing there, move everything in the folder aside, then run the `atomic snapshots restore --chain CHAIN_ID --into WORKTREE_DIR` command it prints. The worktree image still holds every change, and no file is lost.

   Confirm that `save` prints a `saved` line (on the first standalone save without a configured chain, Atomic mints a `chain-HEX` ID):

   ```text
   saved snap-01j... on chain chain-7c3f... generation 1 (metadata-only), 4.2 KiB uploaded; restore elsewhere with: atomic snapshots restore --chain chain-7c3f... --into <empty-folder>
   ```

   If no file changed since the last save, `save` uploads nothing, keeps the same generation, and doesn't pause or detach the worktree. It prints:

   ```text
   Nothing changed since generation 2 on chain CHAIN_ID; nothing uploaded. Restore elsewhere with: atomic snapshots restore --chain CHAIN_ID --into <empty-folder>
   ```

   With `--json`, and in the SDK's save report, that's `unchanged: true` with zero bytes uploaded. Atomic decides that from the worktree's files, compared with the list of files it recorded for the last save or restore. On macOS and Windows that list is read from the saved or restored image itself, attached read-only, so a write made after the save is never in it. On Linux, for a worktree an SDK `mountController` mounts, and for a macOS or Windows save that diffs a copy of the image with the worktree mounted (an APFS clone on macOS; a shadow copy, or a block clone on ReFS or a Dev Drive, on Windows), the list is read from the mounted worktree right after the save, and kept only when no file in it changed after the save began. With `snapshots.mountHelper`, Atomic records no list, so the save runs in full and returns `unchanged: true` only when the image's bytes match the last save. For details, see [Save report](/worktree-snapshots/reference#sdk-options-and-behaviors).

2. Inspect status, storage connectivity, or session snapshot timings:

   ```bash
   atomic snapshots status
   atomic snapshots status --check
   atomic snapshots status --json
   ```

   Inside an interactive session, run `/session snapshot`. Confirm that `atomic snapshots status` reports `Snapshots: on` and your latest generation.

**Session-end saves:** When you quit Atomic (`/quit`) or an `atomic -p` run ends inside a snapshot worktree, Atomic saves the worktree and keeps it mounted:

- **Extension shutdown hooks:** If that save detaches the worktree and Atomic can't confirm that it's mounted again afterward, Atomic skips the shutdown hooks of extensions you added, so the files they write don't land in the folder under the worktree. Atomic's own extensions still run their hooks. Atomic prints what failed and the command that mounts the worktree again (`cd PARENT_DIR && atomic snapshots restore --chain CHAIN --into WORKTREE_DIR`), and keeps a line in the session that names the skipped extensions. If the worktree is mounted again before those hooks run, they run as usual. If Atomic can't tell whether the worktree is mounted (a custom mount controller that doesn't report it), it skips those hooks too, even when the session ends before anything was detached.
- **Linux:** Trims free space (`fstrim`) before detaching or copying (and before any save when deleted files take 256 MiB or more, so deleting a large file after `image-too-large` lets the next save succeed). When `snapshots.imageDir` can't make a quick copy, Atomic detaches the worktree for the save and mounts it again; if your shell or another program is inside, or another mount namespace has a mount of it that detaching here can't remove, it pauses the worktree for at most 10 seconds to copy the image, resumes it, and saves from the copy.
- **macOS, and Windows without a shadow copy:** (With one, the save that ends a session doesn't detach the worktree at all.) Detaches even while Atomic, the processes that started it (your shell and any launcher in between), and processes it started are inside the worktree, then prints the command to re-enter the folder (`cd 'WORKTREE_DIR'`, or PowerShell `Set-Location -LiteralPath 'WORKTREE_DIR'` on Windows). Any other program holding the worktree still stops the save with `busy`. Windows gives the ID of a process that has exited to later processes, so there a process counts as one that started Atomic only while Windows lists it as starting before the process it started, and as starting when the process using the worktree did. On Windows, a program that only has a folder in the worktree open, as its current folder or to watch it, isn't named when the save can't detach the worktree; Atomic then says that an extension running in Atomic, with its process ID, may be watching a folder there. Every command Atomic prints on Windows is a PowerShell command that works in Windows PowerShell 5.1 and PowerShell 7.
- **macOS with the image folder on APFS:** Saves from a clone of the mounted image, so nothing is detached and nothing is skipped. Only if the clone or its diff fails does the save detach the worktree, as the next item describes.
- **macOS without clones, and Windows:** Detaches even while Atomic, the processes that started it (your shell and any launcher in between), and processes it started are inside the worktree, then prints the command to re-enter the folder (`cd 'WORKTREE_DIR'`, or PowerShell `Set-Location -LiteralPath 'WORKTREE_DIR'` on Windows). Any other program holding the worktree still stops the save with `busy`. Windows gives the ID of a process that has exited to later processes, so there a process counts as one that started Atomic only while Windows lists it as starting before the process it started, and as starting when the process using the worktree did. On Windows, a program that only has a folder in the worktree open, as its current folder or to watch it, isn't named when the save can't detach the worktree; Atomic then says that an extension running in Atomic, with its process ID, may be watching a folder there. Every command Atomic prints on Windows is a PowerShell command that works in Windows PowerShell 5.1 and PowerShell 7.

**Saves that leave the worktree detached on Linux:** A release, such as the SDK's `session.close({ snapshots: "save" })`, writes the worktree's latest changes to its image before it detaches it. If another mount namespace has a mount of the worktree that this release can't remove (such as one a container or sandbox made while the worktree was mounted), the release refuses with `busy` without saving anything, leaves the worktree mounted, and names the programs it can identify as `name (pid N)`. Stop them, then run it again. If Atomic can't confirm after the detach that the file system ended, the release refuses with `busy` and Atomic tries to mount the worktree again. A release of a worktree that isn't mounted (for example after a manual `umount`) saves only while no loop device still holds its image.

<Note>
Avoid setting `snapshots.chain` in global `~/.atomic/agent/settings.json`, because one global chain makes unrelated repositories share a single chain head. Let standalone saves mint a per-worktree chain, set `snapshots.chain` in a trusted project's `.atomic/settings.json`, or pass `--chain` / `ATOMIC_SNAPSHOTS_CHAIN` from a host.
</Note>

### Restore safely and roll back

Snapshots restore only onto a machine running the **same operating system** (`os-mismatch` continues conversation-only). Restoring never discards unsaved local edits silently: automatic session open keeps local files untouched (`kept`), and explicit `restore` or `rollback` requires `--force` to discard unsaved edits (or `atomic snapshots fork --new-chain` to keep them on a separate chain).

To restore a chain into a folder on another machine (or after releasing the original worktree):

1. Run `restore` from outside the target folder:

   ```bash
   atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"
   ```

   Replace `CHAIN_ID` with the chain ID printed by `save` or `status`, and `REPO_NAME` with your target folder name. On Windows, restore into a folder on another machine rather than a second folder on the same host while the original worktree is still attached: two copies of the same chain share one disk identity, so Windows refuses the second attach with `mount-mismatch` (close the session using the other worktree so its save detaches it, or run `atomic snapshots fork` to use both on one machine at once).

2. Change into the restored folder after the mount finishes:

   ```bash
   cd "$HOME/work/REPO_NAME"
   ```

   Confirm that `atomic snapshots restore` prints `Restored snap-... (chain ...)` and `atomic snapshots head` exits `0`.

`restore` brings back the chain's head. To look at an earlier generation, fork it into a new folder; the chain stays as it is (see [Fork a chain or work across two machines](#fork-a-chain-or-work-across-two-machines)). `atomic snapshots restore --generation N` with a generation older than the head is refused with `generation-not-head`, prints both commands, and changes nothing.

To roll an existing worktree back to an earlier generation:

1. List the retained generations for the worktree:

   ```bash
   atomic snapshots list --worktree "$HOME/work/REPO_NAME"
   ```

2. Roll back to the target generation (add `--force` to discard unsaved local edits):

   ```bash
   atomic snapshots rollback --generation 1 --worktree "$HOME/work/REPO_NAME"
   ```

   - **Linux and macOS:** Run `restore` and `rollback` over a mounted worktree from outside it; if your shell is inside, Atomic refuses up front with `busy` and prints `cd PARENT_DIR && atomic snapshots ...`.
   - **Windows:** Running `restore` or `rollback` from a PowerShell prompt inside the worktree succeeds when no other program holds a file or folder handle inside it (as `save` does); any other program holding a handle inside the worktree still blocks detach with `busy`.

   Confirm that `atomic snapshots rollback` prints `rolled back chain ... -> generation ...` (earlier generations stay intact; the rollback mounts generation `1` first, then publishes it as `head + 1`).

### Fork a chain or work across two machines

To branch an experiment from any saved generation without modifying the source chain:

1. Create the forked chain from a source chain and generation:

   ```bash
   atomic snapshots fork \
     --from-chain CHAIN_ID \
     --generation 1 \
     --chain EXPERIMENT_CHAIN
   ```

   Replace `CHAIN_ID` with your source chain ID and `EXPERIMENT_CHAIN` with a new chain ID (ASCII letters, digits, `.`, `_`, and `-`; can't be `.` or `..`).

2. Confirm that `atomic snapshots fork` prints `forked CHAIN_ID gen 1 -> new chain EXPERIMENT_CHAIN`.

When two machines share one chain without a coordinator (such as two laptops):

1. Waking on machine B reads the chain head without modifying it (claim-free wake), so machine A isn't disrupted until machine B saves.
2. After machine B saves generation `G + 1`, running `atomic snapshots status` on machine A warns that machine A is behind the store head.
3. If machine A tries to save, Atomic refuses with `head-advanced` and keeps machine A's local files intact.
4. On machine A, either pull machine B's work from outside the worktree with `atomic snapshots restore --into "$HOME/work/REPO_NAME"` (add `--force` to discard unsaved edits), or keep machine A's local edits on a new chain:

   ```bash
   atomic snapshots fork --new-chain --worktree "$HOME/work/REPO_NAME"
   ```

   If machine A's worktree isn't mounted (for example, a save there was stopped while it had the image detached), run `atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"` first. It mounts the worktree again with its unsaved changes, restores nothing, and exits `1` with `head-advanced`, naming the generation machine B saved; then run either command above.

### Go back to an earlier point's files {#restore-files-from-a-point}

When you go back in a conversation, you can also take the worktree's files back to that point. Atomic saves your current files first, so nothing is lost: you can always return to them.

Before you begin:

- Stop the dev servers, file watchers, editors, and other programs that use the worktree, and leave the worktree in your other shells. The shell you started Atomic from can stay where it is, but programs you started from it count, such as a dev server an extension started after a wake. If another program has a file open in the worktree, its current folder there, or its program file there, Atomic restores nothing and names it, for example `vim (pid 4127)`. Atomic can only see the programs your account runs and may inspect, so stop programs that other accounts or containers run in the worktree yourself.

To restore an earlier point's files from the terminal UI:

1. Run `/tree` to go back in this session, or `/fork` to start a new session from an earlier prompt. Pressing `Esc` twice on an empty prompt also opens `/tree` unless you changed `doubleEscapeAction`.
2. Select the point to go back to. If Atomic asks **Summarize branch?**, answer it as usual.
3. When Atomic asks **Restore the files from this point?**, select **Restore files (version N, saved …)**. To keep your current files, select **Keep current files** or press `Esc`.

Atomic asks only when it saved the worktree's files at that point or earlier, and that isn't the version the worktree's files were last saved as. For a prompt you sent, the files at that point are the last version the conversation saved before you sent it.

Confirm that the status line says `Restored the files saved as version N.` It also names the version that holds your files from before and how to go back to them: open `/tree`, select where you were, and choose **Restore files** again. After `/fork`, those files were saved in the session you forked from, so switch to it with `/resume` first.

#### What Atomic checks while it restores

Atomic restores the files in place, so the worktree stays mounted. It keeps every change it can't account for:

- A file or folder that changed after Atomic saved your current files stays as it is. Atomic compares a file's contents with the saved ones before it replaces or removes it; an equal size and time never count as unchanged.
- Atomic moves each file it replaces into a private folder at the top of the worktree first (`.atomic-restore-files-…`), checks it there, and removes it only at the end. A file a program wrote meanwhile, even through a file it already had open, goes back where it was. If something else is at that path by then, Atomic keeps both: the file stays in the private folder under `kept/` and its own path.
- If a program starts using the worktree during the restore, Atomic names it, doesn't call the restore a success, and keeps every file it replaced or removed in the private folder instead of deleting it, since the program may still write to one. Delete the folder once that program is done.
- Atomic never follows a link out of the worktree. If a program swaps a folder for a link during the restore, Atomic stops or keeps writing inside the worktree, and the swapped path shows up as a difference.
- One race is left: a program that changes a folder's permissions at the very moment Atomic sets them can have its change replaced. No file content is affected.

When any of this happens, the warning lists the paths and programs. Stop those programs, then restore again.

Restoring attaches two saved versions read-only, so it needs what attaching a worktree needs: root or `sudo` on Linux, an administrator account on Windows. A worktree that a host mounts through `snapshots.mountHelper` or an SDK `mountController` is refused with `privileges`; restore it from the host with `atomic snapshots rollback`.

#### If a restore stops part way

If Atomic can't save your current files first, it restores nothing and says why; the conversation still moves. If a restore stops after it started changing files (an error, or Atomic's process is killed), some files are from the restored version and some from before. Atomic doesn't finish it by itself, because a program may have written some files since: the error, or the next session that opens in the worktree, tells you and names the version that holds your files from before.

To finish the restore, open `/tree`, select the point you went to (it can be the point you're at), and choose **Restore files**. To go back instead, select where you were and choose **Restore files**. Either way, Atomic saves the files as they are first. A restore at the point you're at has no other point holding the files from before it, so its status line gives the way back as a rollback command to run after you quit Atomic.

A restore whose process was killed can also leave its read-only copies of saved versions attached in Atomic's state folder. The next session that opens in the worktree, or `atomic snapshots status`, detaches them and says so. A copy it can't detach safely stays, and the message names it. When it is the restore's own read-only copy and detaching it failed, the message gives the command that detaches it. When something else is attached at its folder, or it is attached writable, or its state can't be read, the message gives the command that shows what is attached there, and doesn't tell you to detach it.

#### How it differs by operating system

Restoring files works the same way on Linux, macOS, and Windows, except for how Atomic finds the programs using the worktree and a few limits of each system:

- **Linux:** Atomic finds the programs using the worktree in `/proc`.
- **macOS:** Atomic asks `lsof` which programs have a file, their current folder, or their program on the worktree's volume. Atomic's terminal UI steps outside the worktree during the saves before and after the restore. With the image folder on APFS, those saves are made from a clone, and the worktree stays mounted when Atomic can make one. When a quick copy isn't available, because the image folder can't clone files (HFS+, for example) or for another reason, the save tries detaching the worktree for a moment instead. If the shell that started Atomic is inside the worktree when that happens, it's left in the folder underneath; Atomic says so and gives the `cd` command that takes it back after you quit.
- **Windows:** Atomic finds programs whose program file is in the worktree and, through the Restart Manager, programs holding its most recently written files or any file the restore moved out of the way. Windows also refuses to move a file a program opened without allowing that; Atomic leaves that file as it is and lists it. Making a link needs Developer Mode or an administrator account; a link Atomic can't make is listed as a difference. Atomic's terminal UI steps outside the worktree during the saves before and after the restore. When Atomic runs elevated, the Volume Shadow Copy service isn't disabled, and the image is on a local NTFS, ReFS, or Dev Drive volume with a drive letter, those saves are made from a shadow copy, and the worktree stays mounted when Windows makes one. Otherwise, or when Windows reports that it can't make a shadow copy, the save tries detaching the worktree for a moment instead. Then a program whose current folder is inside the worktree, for example a Command Prompt started there, keeps Windows from detaching it, and Windows doesn't say which program it is. At the save before the restore, that refuses the restore and nothing changes. At the save after it, the files are restored but not saved as a version until a later save succeeds. Leave the worktree in other shells first.

### Start programs again after a wake {#start-programs-again-after-a-wake}

A wake brings back everything on disk: your edits, untracked files, build outputs, and installed dependencies. It doesn't bring back running programs. Dev servers, file watchers, and simulators that were running before the session slept are stopped, and you start them again after the wake.

When a session opens and Atomic restores its worktree from a snapshot (or finds the files that session saved already in place), extensions receive [`session_start`](/extensions/events#session_start) with `reason: "resume"`. A session opened for the first time receives `reason: "startup"`, as it does when snapshots are off.

To start a dev server again on every wake, save the following extension as `.atomic/extensions/restart-dev-server.ts` in the repository:

```typescript
import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@bastani/atomic";

export default function (atomic: ExtensionAPI) {
  atomic.on("session_start", (event, ctx) => {
    if (event.reason !== "resume") return;
    const server = spawn("npm run dev", { cwd: ctx.cwd, shell: true, detached: true, stdio: "ignore" });
    server.unref();
    ctx.ui.notify("Started the dev server again after the wake (npm run dev).", "info");
  });
}
```

Replace `npm run dev` with the command that starts your program. Project extensions load only after you trust the project (`/trust`); to use the extension in every repository, save it in `~/.atomic/agent/extensions/` instead.

### Remove a deleted file from your snapshots

A file you delete from the worktree can stay in snapshot storage: the generations saved before you deleted it still hold it, a generation saved after it can be made of layers saved before (see [How saves stack](#how-saves-stack)), and on macOS and Windows its blocks can stay in the worktree's image, so later generations hold it too. If the file held a credential, revoke or rotate the credential first; removing the file from storage doesn't undo a copy someone already made.

Choose the steps for your case:

- **Linux:** Keep one generation, trim the deleted file's blocks, and save the whole worktree again on the same chain; see [On Linux](#on-linux).
- **macOS and Windows:** Atomic can't remove a deleted file's blocks from the image, so move to a fresh chain and remove the old one; see [Start a fresh chain and remove the old one](#start-a-fresh-chain-and-remove-the-old-one).

#### On Linux

Keeping fewer generations alone doesn't remove the file: once saves stack, the generation you keep is made of layers that earlier saves wrote, and those still hold the file's bytes. A full save (`atomic snapshots save --full`) stores the whole worktree as one `.bdiff` against the base and starts the stack over, so cleanup can then delete those older layers. The full save erases nothing itself and stores the image as it is, so trim the deleted file's blocks first. The chain stays the same.

The full save still builds on the worktree's prepared base. If the file was in the repository when that base was prepared, the base holds it too: follow [Start a fresh chain and remove the old one](#start-a-fresh-chain-and-remove-the-old-one) with a new base instead.

1. In `~/.atomic/agent/settings.json`, add `"keepGenerations": 1` to the `snapshots` object, next to any snapshot settings you already have, so the next save keeps only its own generation. Set it before the save in step 3: a generation's record of the earlier generations it keeps is written when it's saved. The setting applies to every worktree that saves from this machine until you remove it in step 3.
2. Delete the file. Then check that the worktree folder is the mounted worktree:

   ```bash
   findmnt --mountpoint WORKTREE_DIR
   ```

   Replace `WORKTREE_DIR` with the worktree folder's full path. Confirm that the output shows a `/dev/loop` device with file system `xfs`. If it prints nothing or shows another device, stop: the folder isn't the mounted worktree.

3. From the worktree's parent folder, trim the worktree's free space, which frees the deleted file's blocks in the image, and save the whole worktree; the save runs only if the trim succeeded:

   ```bash
   sudo fstrim WORKTREE_DIR && atomic snapshots save --full --worktree WORKTREE_DIR
   ```

   If it prints `Nothing changed since generation N` instead of a `saved` line, the generation it would build on is already one `.bdiff` against the base, and the save found no change since it: the trim alone doesn't always count as one. Create any file in the worktree, for example with `touch WORKTREE_DIR/.snapshot-prune`, and run the same `save --full` command again. Then confirm that `atomic snapshots list --worktree WORKTREE_DIR` shows only the generation that save made, and remove `"keepGenerations": 1` from `settings.json` again (or set it back to the value you had), so other worktrees keep their generations.

4. Change into the worktree (`cd WORKTREE_DIR`) and delete the objects no kept generation refers to any more, as described in [Delete what removed generations and chains leave](#delete-what-removed-generations-and-chains-leave). Inside the worktree, those commands use the worktree's snapshot storage, credentials, and client-side encryption key, including those set in a project's `.atomic/settings.json` there. To run them from another folder or machine instead, give them the same storage (`--storage URL`), the same credentials (`--credential-file PATH`, if the storage needs one), and the same client-side encryption key, if the storage uses one (see [Opt in to client-side encryption](/worktree-snapshots/cloud-storage#opt-in-to-client-side-encryption)).

#### Start a fresh chain and remove the old one

1. Run `atomic snapshots list --json` in the old worktree, and note its `chain` and `head.baseId`. If the file was in the repository when that base was prepared, the base holds it too: prepare a new base from a commit without it, and use that base ID instead.
2. From the old worktree's parent folder, create a new worktree from the base on a new chain:

   ```bash
   atomic snapshots init --base BASE_ID --worktree NEW_DIR --chain NEW_CHAIN
   ```

   Replace `BASE_ID` with the base ID you noted, `NEW_DIR` with a folder that doesn't exist yet, and `NEW_CHAIN` with a new chain ID.

3. Copy your files from the old worktree to `NEW_DIR`, leaving out the file. If you committed the file to Git, it is in the repository's history too; remove it from the history before you copy the `.git` folder.
4. From `NEW_DIR`'s parent folder, save the new worktree:

   ```bash
   atomic snapshots save --worktree NEW_DIR
   ```

   On macOS and Windows a save refuses with `busy` while your shell is inside the worktree, so run it from outside. Confirm that it prints the new chain at generation 1 before you remove the old chain.
5. From outside the old worktree, see what removing the old chain removes, and then remove it:

   ```bash
   atomic snapshots remove --chain OLD_CHAIN --dry-run
   atomic snapshots remove --chain OLD_CHAIN --yes
   ```

   Replace `OLD_CHAIN` with the chain you noted. From inside the old worktree, the command also needs `--force`. If the removal stops partway, run the same command again with `--no-active-writers` while nothing saves to the old chain: it deletes what the first run left.

   Removing the chain deletes nothing on this machine: the old worktree's disk image in `snapshots.imageDir` (default `~/.atomic/agent/snapshot-images`) still holds the file until you delete the old worktree.

6. Delete the objects no chain refers to any more, as described in [Delete what removed generations and chains leave](#delete-what-removed-generations-and-chains-leave).

#### Delete what removed generations and chains leave

1. From an identity that can list and delete objects in snapshot storage, run:

   ```bash
   atomic snapshots cleanup
   ```

   `cleanup` deletes only objects older than its grace period, 1 hour by default. To delete them now, run `atomic snapshots cleanup --grace 0 --no-active-writers` while no machine saves to this storage.

2. Run `atomic snapshots cleanup --dry-run --grace 0 --json` and confirm that both `candidateObjects` and `prunedManifests` are empty. If a list isn't empty, the objects were too new for step 1, a collection was refused or failed, or a save ran meanwhile: run step 1 again.

Empty lists mean `cleanup` has nothing left to delete, not that no stored object holds the file's bytes: `cleanup` keeps every object that a kept generation, a published base, or a manifest it can't prune yet refers to. The file can also still be in these places, which the steps don't change:

- **Chains forked before you deleted the file:** A fork keeps the generation it forked, the file included. Follow the same steps for each forked chain.
- **The prepared base:** A file that was in the repository when the base was prepared is part of the base. `cleanup` never deletes a published base; see [Manage the local cache and run garbage collection](/worktree-snapshots/cloud-storage#manage-the-local-cache-and-run-garbage-collection) for how to retire one.
- **Local caches:** Machines that restored the chain keep downloaded objects in `snapshots.cacheDir` (default `~/.atomic/agent/snapshot-cache`). Delete that folder on those machines.
- **The storage service:** Soft delete or versioning on your bucket or container keeps deleted objects for its retention period.

## Operating system and filesystem summary

The following table summarizes snapshot support across operating systems. For full platform details (Windows VHDX ACLs, `NETWORK SERVICE` volume roots, antivirus rename retries, `path-collision`, macOS Case-sensitive APFS, and Linux containers/overlayfs), see [Platform details and state-folder security](/worktree-snapshots/reference#platform-details):

| OS and image folder filesystem | Image format | Default engine | Privileges or helper | Automatic turn-end saves | Save behavior |
| --- | --- | --- | --- | --- | --- |
| **Linux with reflink** (XFS `reflink=1`, btrfs, or overlayfs on XFS `reflink=1`) | `xfs-raw` (`.img`) | `metadata-only` | Root (`sudo -n`) or `snapshots.mountHelper` | **On** | Brief freeze and reflink copy (guard process guarantees unfreeze on crash); never pauses across diff or upload. |
| **Linux without reflink** (ext4, XFS `reflink=0`, tmpfs) | `xfs-raw` (`.img`) | `content` | Root (`sudo -n`) or `snapshots.mountHelper` | **Off** | Saves on `/quit`, end of `atomic -p`, close, or `save`. Detaches and remounts, or pauses up to 10 s to copy if busy. |
| **Windows** (local NTFS, ReFS, Dev Drive) | `vhdx-ntfs` (`.vhdx`) | `content` | Administrator shell or `snapshots.mountHelper` | **On** when elevated with the Volume Shadow Copy service available; otherwise **Off** | Saves from a shadow copy of the image's drive without detaching, so programs keep working. Without one, detaches: PowerShell inside the worktree succeeds when no other program holds handles; other holders refuse with `busy`. On a Dev Drive or ReFS volume the worktree is mounted again right after a block clone of its image, before the diff; on NTFS it stays detached until the diff ends. |
| **macOS with APFS** (image folder on an APFS volume, such as the startup disk) | `apfs-sparseimage` (`.sparseimage`) | `metadata-only` | Unprivileged (`hdiutil`) | **On** | Clones the mounted image and diffs the clone; never detaches the worktree. See [Turn-end saves on macOS](#macos-turn-end-saves). |
| **macOS without APFS** (image folder on HFS+) | `apfs-sparseimage` (`.sparseimage`) | `content` | Unprivileged (`hdiutil`) | **Off** | Saves on `/quit`, end of `atomic -p`, close, or `save`. Run `save` from outside the worktree (shells inside refuse with `busy`). |

Automatic turn-end saves don't run on Windows without a shadow copy (Atomic not elevated, or the Volume Shadow Copy service disabled), on Linux without reflink, or on macOS when the image folder isn't on APFS: on those systems, snapshots save automatically at session end (`/quit` or the end of `atomic -p`), on session release or close, or whenever you run `atomic snapshots save --worktree DIR`.

Where automatic turn-end saves are on (Linux with reflink, macOS with the image folder on APFS, Windows with a shadow copy, or a host `checkpoint` helper), Atomic saves after each turn that calls a file-writing tool (`bash`, `edit`, `write`, `powershell`, or an extension tool marked `writesFiles`) and after each reply that calls no tool, so files you change from your own shell between prompts are saved at the end of the next reply. A save decides whether anything changed since the last save, on Linux with reflink by comparing the image's block maps with the copy of it kept at that save, and otherwise (elsewhere, or after a wake until the first save) from the worktree's files; if nothing did, it uploads nothing and makes no new generation. A reply that calls no tool isn't saved again when an earlier turn of the same reply already saved, so a program that turn started in the background (a dev server or a long build) can still be writing after that save: its writes are saved by the next save, or run `atomic snapshots save` to save them right away.

To check which engine, image format, and turn-end mode Atomic selects for your directory, run the following command:

```bash
atomic snapshots status
```

### Turn-end saves on macOS {#macos-turn-end-saves}

On macOS, Atomic saves your worktree at the end of each turn while it stays mounted, so your shell, editor, and dev server keep running in it. A turn-end save takes these steps:

1. **Flush:** Atomic writes everything the worktree's volume still holds in memory to its disk image (`.sparseimage`) and waits until the image file is on disk.
2. **Clone:** Atomic clones the image file beside it with an APFS clone (`clonefile`). A clone copies no data, because it shares the image's blocks, so it takes milliseconds: 12 ms on Apple silicon and 86 ms on an Intel Mac for a 1.1 GB image.
3. **Diff:** Atomic compares where the clone and the cached base image store each block (`F_LOG2PHYS_EXT`). Blocks the two files share are unchanged, so Atomic reads only the blocks that differ, plus any region both files report as empty, which it checks reads as zeros. It writes the changed blocks in the `BDIFFv1` format, uploads them, and then deletes the clone. This needs the base cached on the same volume as the image, which the default folders are, because `init` and `restore` make each worktree image as a clone of that base. With `snapshots.baseCacheDir` on another volume, Atomic compares the two images' contents instead, which reads both in full.

Your tools can keep writing while the save runs. The clone holds the worktree as it was at one instant, the way a power cut would leave a disk, and APFS opens it at its last consistent state when you restore it. This is the crash-consistent copy that [Amazon EBS snapshots](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-creating-snapshot.html) make of a disk in use, and the same APFS clone that [Tart](https://github.com/cirruslabs/tart) uses to copy virtual machine disks. The diff follows [Cognition's blockdiff design](https://cognition.com/blog/blockdiff), which compares the block maps of two files instead of reading them; Atomic applies it to an APFS clone on macOS and to a reflink copy on Linux. A save never writes to the mounted image or inside the worktree.

A restore on macOS starts from a clone of the cached base image too, so a worktree you restore keeps sharing the base's blocks and its next save stays fast.

Turn-end saves need no setup: they're on when `snapshots.imageDir` is on a volume that can clone files, as every APFS volume can. The default folders under `~/.atomic/agent` are on the startup disk, which is APFS. To confirm that turn-end saves are on for a worktree, run:

```bash
atomic snapshots status --worktree "$HOME/work/REPO_NAME"
```

Replace `REPO_NAME` with your worktree folder name. Confirm that the output includes `Turn-end snapshots: on`. The `Engine` line normally ends with `on apfs: metadata-only`. If it ends with `on apfs: content` instead, or a save's report has a `fallbackReason`, saves still run at every turn end and never detach the worktree, but each save reads the whole image and its base to find what changed.

When a turn-end save fails, for example because the clone fails, Atomic saves nothing for that turn, shows one notice per cause, and keeps working. The worktree is still saved when the session sleeps or closes, as it is on Windows; that save clones the image too, and detaches the worktree to save it only when the clone fails. A clone that a stopped save leaves behind is deleted by the next save.

### Run snapshots in a container {#containers}

Follow these steps to use worktree snapshots inside a Docker or Podman container, a dev container, or a CI job that runs in a container. On Linux, Atomic mounts each worktree from a disk image through a loop device, so the container needs access to loop devices and the `CAP_SYS_ADMIN` capability, and its image needs `git` and `xfsprogs`. GitHub Actions `ubuntu-latest` runners already have all of this, so snapshots work there with no extra setup.

1. Add `git` and `xfsprogs` to the image, for example in a Dockerfile based on Debian or Ubuntu:

   ```dockerfile
   RUN apt-get update && apt-get install -y git xfsprogs
   ```

2. Start the container with access to loop devices. The simplest way is `--privileged` (replace `IMAGE` with your image's name):

   ```bash
   docker run --privileged -it IMAGE
   ```

   To grant only what mounting needs, pass the `SYS_ADMIN` capability, the loop control device, the host's first eight loop devices, and `--security-opt apparmor=unconfined`, because Docker's default AppArmor profile blocks mounts even with `SYS_ADMIN`:

   ```bash
   docker run --cap-add SYS_ADMIN --device /dev/loop-control \
     --device /dev/loop0 --device /dev/loop1 --device /dev/loop2 --device /dev/loop3 \
     --device /dev/loop4 --device /dev/loop5 --device /dev/loop6 --device /dev/loop7 \
     --security-opt apparmor=unconfined -it IMAGE
   ```

   A mount uses the first free loop device on the host. If the host already uses all eight (`losetup -a` lists the ones in use), pass the next ones too, such as `--device /dev/loop8`.

   If the container can't have either, set `snapshots.mountHelper` to a helper on the host that mounts the images (see [Mount controller and mount-helper protocol](/worktree-snapshots/reference#mount-controller-and-mount-helper-protocol)).

3. For a VS Code dev container, put the same in `.devcontainer/devcontainer.json`. This one also adds Node.js and installs Atomic, since the base image has neither:

   ```json
   {
     "image": "mcr.microsoft.com/devcontainers/base:ubuntu-24.04",
     "features": { "ghcr.io/devcontainers/features/node:1": { "version": "24" } },
     "runArgs": ["--privileged"],
     "postCreateCommand": "sudo apt-get update && sudo apt-get install -y xfsprogs && npm install -g @bastani/atomic"
   }
   ```

4. Inside the container, check that Atomic is 0.11.0 or later, which worktree snapshots need:

   ```bash
   atomic --version
   ```

   If it prints an earlier version, update it with `npm install -g @bastani/atomic@latest`.

5. Run `atomic snapshots status --check`. Confirm that it prints `Mount check: ok` and `Check: ok`.

Without access to loop devices, the check fails and says why, for example `Mount check: failed (12 ms) - Linux disk-image snapshots mount the worktree from a disk image, which needs a loop device (/dev/loop-control) and the CAP_SYS_ADMIN capability; …`, followed by the exact flags from the preceding steps. It says so too when the container has `/dev/loop-control` but not the loop devices, or when its AppArmor profile blocks mounts; `init`, `restore`, and the other commands that mount refuse with `privileges` and the same flags. When the container has loop devices but the host uses every one of them, it says that instead, and to pass the host's next free one, which `sudo losetup -f` on the host prints. Without `xfsprogs`, the check names the missing programs and the command that installs them on the container's distribution.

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
- An overlay mounted on the host itself (a live system, `systemd-sysext`, or one mounted in a user namespace): whoever can write the `lowerdir` and `upperdir` folders that `/proc/self/mountinfo` lists for it. Atomic checks those folders when it can see them, as on a plain host. It applies the same checks to the state folder's counterpart in each layer and to every folder above it, and refuses, naming the layer folder, if another account could change one or add a name to it. Inside a container the layer folders are paths on the host that Atomic can't see, so there it checks only the overlay's own permissions. A read-only image under it (SquashFS, EROFS or ISO 9660, as on a live system) can't be changed through the mount, but the mount doesn't vouch for it: whoever can write the image file or device it's read from can change what it shows.
- A layer on a network file system, such as a Podman additional image store on NFS: anyone who can write that share. Atomic can't detect this, because a folder on the overlay reports overlayfs, not the network file system. Don't keep `snapshots.imageDir` in a container whose image comes from a network share.

If you don't trust whoever can write the layers, set `snapshots.imageDir` to a folder on a local volume. Then whoever can write the volume's folder on the host can change the state folders: for a named Docker volume, the host's root account; for a bind mount, whoever that host folder's permissions let in (in a container without a user namespace, that includes the host account with your user ID).

### Use a reflink file system for your snapshot folders {#reflink-folders}

Use **XFS (`reflink=1`)** or **btrfs** for `snapshots.imageDir` and `snapshots.baseCacheDir` on Linux—the same copy-on-write filesystems that Docker, containerd, and Incus recommend for their storage.

On a filesystem without reflink copies (such as stock ext4 or XFS formatted with `reflink=0`), Atomic falls back with two real costs:

- **No automatic turn-end saves:** Saves happen only at session end (`/quit` or the end of `atomic -p`), on release or close, or when you run `atomic snapshots save`.
- **Slower saves and restores:** Every save detaches and copies the worktree image (or pauses up to 10 seconds to copy when busy), and every restore copies the whole base image rather than cloning it in milliseconds—taking about **51.5 seconds instead of 2.5 seconds** for a 1 GB worktree with its base cached.

When `snapshots.imageDir` can't make quick copies on Linux, `atomic snapshots status` prints this fallback cost and links directly here:

```text
Image folder: /home/me/.atomic/agent/snapshot-images (ext4) can't make quick copies, so there are no turn-end saves and a restore copies the whole image: about 51.5 s instead of 2.5 s for a 1 GB worktree with its base cached. Use XFS (reflink=1) or btrfs for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#reflink-folders
```

To move your snapshot folders onto XFS (`reflink=1`) or btrfs:

1. If you already have snapshot worktrees under the current `snapshots.imageDir`, save each one and record its chain ID before moving `snapshots.imageDir` (moving `snapshots.imageDir` leaves earlier worktrees mounted from the old folder, and Atomic doesn't save them until you restore them under the new one; `status`, `save`, and a session opened there say whose image folder they belong to and give the restore command):

   ```bash
   atomic snapshots save --worktree "$HOME/work/REPO_NAME"
   atomic snapshots status --worktree "$HOME/work/REPO_NAME"
   sudo umount "$HOME/work/REPO_NAME"
   ```

2. Mount an XFS (`reflink=1`) or btrfs filesystem at `/mnt/atomic-snapshots`. Use a spare disk or partition for everyday use, or try a root-owned loop file to test on an existing ext4 machine:

   <Tabs>
     <Tab title="Option A: Spare disk or partition (recommended)">
       Format an unmounted spare disk or partition (replace `/dev/nvme1n1` with your device) with XFS (`reflink=1`) and mount it (or mount an existing btrfs partition):

       ```bash
       sudo mkfs.xfs -m reflink=1 /dev/nvme1n1
       sudo mkdir -p /mnt/atomic-snapshots
       sudo mount /dev/nvme1n1 /mnt/atomic-snapshots
       ```
     </Tab>
     <Tab title="Option B: Loop file (for a quick trial)">
       To try reflink saves on an existing ext4 disk without repartitioning, create a 50 GiB sparse XFS loop file in a root-owned folder (never in `$HOME`). The kernel reads the filesystem from this file, so keeping it owned by `root` (`0600`) inside a `0700` root-owned folder stops other processes from handing the kernel a damaged filesystem:

       ```bash
       sudo install -d -m 0700 -o root -g root /var/lib/atomic
       sudo truncate -s 50G /var/lib/atomic/images.xfs
       sudo chmod 0600 /var/lib/atomic/images.xfs
       sudo mkfs.xfs -m reflink=1 /var/lib/atomic/images.xfs
       sudo mkdir -p /mnt/atomic-snapshots
       sudo mount -o loop,nosuid,nodev,noatime \
         /var/lib/atomic/images.xfs /mnt/atomic-snapshots
       ```

       Confirm that `sudo stat -c '%U %a' /var/lib/atomic/images.xfs` prints `root 600` and `findmnt -n -o SOURCE,FSTYPE /mnt/atomic-snapshots` prints a `/dev/loop` device and `xfs`.

       Optional: To keep the trial mount across reboots without risking a boot failure if the file is removed, add a line with `nofail` to `/etc/fstab`:

       ```text
       /var/lib/atomic/images.xfs /mnt/atomic-snapshots xfs loop,nosuid,nodev,noatime,nofail 0 0
       ```

       The disk that holds `/var/lib/atomic` fills as your worktrees fill, and when it is full the worktrees' writes are lost without an error. Atomic checks that disk's free space too (see "Free disk space for the image" in [What snapshots cost](#what-snapshots-cost)), so keep room on it for the images' full size.
     </Tab>
   </Tabs>

3. Set ownership to your user and create the `images` and `bases` subdirectories (keeping both on the same XFS or btrfs filesystem lets `init` and `restore` reflink-clone bases directly):

   ```bash
   sudo chown -R "$USER:$USER" /mnt/atomic-snapshots
   mkdir -p /mnt/atomic-snapshots/images /mnt/atomic-snapshots/bases
   ```

4. Point `~/.atomic/agent/settings.json` at the new folders:

   ```json
   {
     "snapshots": {
       "imageDir": "/mnt/atomic-snapshots/images",
       "baseCacheDir": "/mnt/atomic-snapshots/bases"
     }
   }
   ```

5. Restore any worktrees you saved in step 1, then check one of them:

   ```bash
   atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"
   atomic snapshots status --worktree "$HOME/work/REPO_NAME"
   ```

   Confirm that `atomic snapshots status` prints `on xfs: metadata-only` (or `on btrfs: metadata-only`) and `Turn-end snapshots: on`. The turn-end line appears only for a snapshot worktree, so pass `--worktree` (or run it inside the worktree); for a worktree you set up after the move with `atomic snapshots init`, check that one the same way.

## What is saved and what is left out {#what-is-left-out}

Because snapshots operate on the mounted worktree disk image, everything inside the image is saved and restored byte-for-byte on the same OS. The following table summarizes what is included and excluded:

| Category | Included in snapshots | Details |
| --- | --- | --- |
| **Files inside the worktree image** | Yes | Tracked files, untracked files, gitignored build outputs, installed dependencies inside the image, local Git commits, file permissions, executable bits, symlinks, and submodules inside the image. |
| **Windows local-account file ACLs** | No (per-machine SIDs don't resolve elsewhere) | Inherited permissions (default) work everywhere. Custom per-file ACLs restricted to a local account of the saving machine don't resolve on another machine; reset with `icacls PATH /reset /T` after wake. |
| **Running processes and memory** | No | Snapshots cover the worktree disk image, not the whole machine or running processes; dev servers, watchers, and shell processes must be restarted after a wake (for example through `.atomic/blueprint.yaml`, or an extension: see [Start programs again after a wake](#start-programs-again-after-a-wake)). |
| **Files outside the worktree image** | No | Global Atomic state (`~/.atomic/agent/`), home directory files outside the mounted image, and host-injected credentials kept outside the image aren't captured. |

<Warning>
Because a disk-image snapshot captures every file inside the mounted worktree image, and the contents of deleted files until their space is reused or trimmed, keep secrets and cloud credentials outside the worktree directory (and never inside `settings.json` or `snapshots.storage`). For optional client-side AES-256-GCM encryption, see [Configure encryption](/worktree-snapshots/cloud-storage#configure-encryption) and [What stays visible with client-side encryption](/worktree-snapshots/cloud-storage#what-stays-visible-with-client-side-encryption).
</Warning>

### Keep package caches inside the worktree (optional)

Package managers normally store download caches in your home directory, which sits outside the worktree disk image. If you want warm download caches to travel inside your worktree snapshots across fresh machines, opt in by pointing cache-only environment variables into a gitignored folder inside the worktree through `.atomic/blueprint.yaml` (appending `KEY=VALUE` lines to `"$ENVRC"` exports them to later blueprint steps and to the session's shell tools; see [Set the environment up with a blueprint](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint)):

```yaml
runs-on: [linux, macos, windows]
initialize:
  - name: Keep package download caches inside the worktree
    run: |
      CACHE_DIR="$PWD/.atomic-cache"
      mkdir -p "$CACHE_DIR"/{npm,pip,uv,nuget,go/mod,go/build}
      cat <<EOF >> "$ENVRC"
      npm_config_cache=$CACHE_DIR/npm
      PIP_CACHE_DIR=$CACHE_DIR/pip
      UV_CACHE_DIR=$CACHE_DIR/uv
      NUGET_PACKAGES=$CACHE_DIR/nuget
      GOMODCACHE=$CACHE_DIR/go/mod
      GOCACHE=$CACHE_DIR/go/build
      EOF
```

Add `.atomic-cache/` to `.gitignore` (or `.git/info/exclude`) so cached packages don't show as untracked files in `git status`.

To keep Cargo's downloaded crate cache (`registry/` and `git/`) inside the worktree too, create `$CACHE_DIR/cargo` and add `CARGO_HOME=$CACHE_DIR/cargo` only if you authenticate registries through environment variables (`CARGO_REGISTRY_TOKEN`) rather than `cargo login`, so no credentials file is ever written inside `$CACHE_DIR/cargo`.

Never point credential-bearing tool homes or config files into the worktree—keep `~/.npmrc`, `~/.cargo/credentials` / `~/.cargo/credentials.toml`, `~/.docker`, `~/.ssh`, and cloud CLI directories (`~/.aws`, `~/.azure`, `~/.config/gcloud`) in your home directory outside the worktree.

## What snapshots cost

Worktree snapshots use both local disk space and external object storage:

- **Local disk space:** New sparse worktree images default to a virtual size of `20 GiB` (`snapshots.imageSizeBytes`), while actual disk usage stays proportional to written data. Atomic caches prepared bases in `snapshots.baseCacheDir` (default `~/.atomic/agent/snapshot-bases`) and cloud objects in `snapshots.cacheDir` (default cap `512 MiB`). On Linux with reflink, each worktree also keeps one copy-on-write copy of its image as of the last save, next to the image in `snapshots.imageDir`: it shares every block with the image, so it takes room only for blocks written in the worktree since that save.
- **Free disk space for the image:** `init`, `restore`, `fork --into`, and `base create` refuse with `image-too-large` unless the disk holding `snapshots.imageDir` has room for the image at its full size plus `1 GiB` spare. A save reports `lowDiskSpace` (and a session warns once) if free space drops below what the image can still take. On macOS and Windows, a save also refuses with `no-space` before it copies or detaches the worktree when that disk can't take what the save may write (up to the image's used size, at most `snapshots.maxDiffBytes`) plus `1 GiB` spare, and says how much it needs and how much is free; nothing is saved or detached. When `snapshots.imageDir` is stored in a file on another disk (a trial loop file, as in [Option B of Use a reflink file system for your snapshot folders](#reflink-folders)), that disk fills as the worktrees fill, and when it is full the worktrees' writes are lost without an error. Atomic checks that disk too: the refusals and the warning name it and the file. On Linux a save also refuses with `no-space` when that disk can't take what the save may write plus `1 GiB` spare.
- **The copy of the last save:** With Atomic's own mount on Linux and macOS, a save usually stores only what changed since the save before it, compared with a copy of the last save that the worktree keeps in its state folder under `snapshots.imageDir`. It stores everything that changed since the base instead when there's no copy of the last save to compare with (as for the first save), or when the stack of saves on the base would pass its limits: 4 saves, twice the size of a full diff, or `snapshots.maxDiffBytes`. Where the file system can't measure a full diff without reading the whole image (Linux without reflink, a Mac volume that isn't APFS), the stack's first save, a full diff when the stack began, stands in for it. On Windows, and with a mount helper or your own mount controller, each save stores everything that changed since the base. Where the image folder can clone files (Linux XFS `reflink=1` or btrfs, APFS on macOS), the copy shares the image's blocks and costs only what changed since. Elsewhere (such as Linux ext4) it is a full copy, as large as the image's used size, which Atomic brings up to date after each save by writing only the changed blocks into it. When the disk doesn't have room for it, Atomic keeps no copy, the next save stores the whole worktree again, and `atomic snapshots save` warns, for example: "Not enough room in /home/me/.atomic/agent/snapshot-images/wt-5c1e0d9a7b3f4e2a1c6d8b0e to keep a copy of this save (needs 21.4 GiB, 8.0 GiB free), so the next save stores the whole worktree again instead of only what changed. Free up space there, or set snapshots.imageDir to a folder on a disk with room."
- **When the disk fills anyway:** On Linux, XFS stops on the first out-of-space metadata write and Atomic publishes nothing while a write error is on record. Free space, close programs using the worktree, unmount (`sudo umount DIR`), and from the parent folder run `atomic snapshots restore --into DIR` (then `cd DIR`) to save what the disk holds, or `atomic snapshots restore --force --into DIR` to discard edits since the last save. On Windows, a full image disk causes Windows to detach the image so the folder looks empty; `save` reports the full disk—free space on that drive, then run `atomic snapshots restore --chain CHAIN_ID --into DIR` from outside the folder.
- **When snapshot storage is full:** A full disk under `file://` snapshot storage, or cloud storage that answers it's full or over its quota (HTTP `507`, or a MinIO or Ceph storage-full or quota code), fails `save` with `no-space` without changing earlier saves; Atomic doesn't retry it. Free space (or raise the storage's quota), then save again; run `atomic snapshots cleanup` (or `atomic snapshots cleanup --grace 0 --no-active-writers` while nothing saves) to delete chunks left by a stopped save.
- **Cloud storage and transfer:** Only changed 4 KiB blocks grouped into zstd-compressed chunks (8 MiB of the image by default, 64 MiB for a layer of writes scattered thinly across it) upload, capped at `4 GiB` per diff (`snapshots.maxDiffBytes`) and deduplicated by SHA-256. On Linux with reflink, a save during a session stores only the blocks written since the last save: for a one-line edit, 32 KB of blocks, of which 2 KB was uploaded after compression. The first save after a wake also stores the blocks that mounting the image rewrote in its XFS log: 2.1 MB of blocks, of which 11 KB was uploaded. Keep storage in the same cloud region as your machines to avoid egress charges.
- **Typical speed (Linux XFS `reflink=1` + Azure Blob):** On a medium TypeScript repository (such as `nestjs/nest`), `init` from a cached base takes ~1–2 s, `save` takes ~1–5 s (~3.5 MB for small edits when the save writes one `.bdiff` against the base, and far less when it adds a layer), and `restore` on a fresh VM takes ~3 s warm (or 40–60 s cold).
- **Retention and cleanup:** Every generation of a live chain is kept unless you set `snapshots.keepGenerations`. Run `atomic snapshots cleanup` periodically (default `--grace 3600` s; `--grace` under `1800` s or stores that can't refuse a stale delete—which exit `3` without deleting—require `--no-active-writers`). See [Manage the local cache and run garbage collection](/worktree-snapshots/cloud-storage#manage-the-local-cache-and-run-garbage-collection). A file you delete can stay in snapshot storage; see [Remove a deleted file from your snapshots](#remove-a-deleted-file-from-your-snapshots).
- **Layers outlive the generation that wrote them:** A generation's layers stay stored while any kept generation is made of them, even after `snapshots.keepGenerations` drops the generation whose save wrote them. With the example in [How saves stack](#how-saves-stack), keeping only generation 4 still keeps the layers of generations 1 to 4. Cleanup deletes them only when no kept generation is made of them any more, such as after generation 5 starts a new stack, or after `atomic snapshots save --full` does, and `snapshots.keepGenerations: 1` drops generation 4.

## Upgrading from Atomic 0.10.x

Atomic 0.11.0 doesn't migrate pre-0.11 Git-patch snapshots and leaves snapshots **off by default** after upgrading (a leftover `snapshots.enabled: true` is ignored until you run `atomic snapshots on --storage URL`). Existing sessions keep all conversations, branches, and forks intact while legacy snapshot entries are cleaned up lazily in the background after your first prompt. For tombstone details, mixed-version safety, and removed settings mappings, see [Upgrading from Atomic 0.10.x](/worktree-snapshots/reference#upgrading-from-atomic-010x) and [Settings](/settings#snapshots).

Upgrade every machine that runs snapshot cleanup on a shared snapshot storage to 0.11.0 before 0.11.0 machines save to it. An older prerelease's cleanup can remove older saved points of a chain that a later build saved; it keeps the latest saved point and its data, which 0.11.0 restores.

## What's next

- [Store snapshots in the cloud](/worktree-snapshots/cloud-storage) — configure Azure Blob, Amazon S3, Google Cloud Storage, local `file://`, host credential rotation, and encryption.
- [Worktree snapshots reference](/worktree-snapshots/reference) — inspect the CLI/SDK/RPC mapping, SDK functions, platform details, mount-helper protocol, and error codes.
- [Settings](/settings#snapshots) — review every `snapshots.*` key, type, and default.
- [Resume sessions on any machine](/guides/resume-on-any-machine) — combine shared PostgreSQL session storage, worktree snapshots, and `.atomic/blueprint.yaml` environment blueprints.
