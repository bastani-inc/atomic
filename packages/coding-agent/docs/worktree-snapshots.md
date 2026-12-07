---
title: "Save and restore worktree snapshots"
sidebarTitle: "Worktree snapshots"
description: "Turn on disk-image worktree snapshots, save and restore workspaces across machines on the same OS, roll back or fork chains, and speed up saves on Linux."
---

Turn worktree snapshots on with `atomic snapshots on --storage URL` (setting `snapshots.on` and `snapshots.storage`). Atomic saves your mounted worktree disk image—including uncommitted edits, untracked files, and build outputs—so waking a session on another machine of the same operating system restores those files where you left off.

This page is a task guide for everyday snapshot workflows. For cloud storage setup, roles, and encryption, see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage). For SDK functions, RPC commands, mount helpers, error codes, and 0.10.x migration details, see [Worktree snapshots reference](/worktree-snapshots/reference).

<Columns cols={2}>
  <Card title="Configure snapshot storage" href="/worktree-snapshots/cloud-storage">
    Set up Azure Blob or ADLS Gen2, Amazon S3, Google Cloud Storage, or local `file://` storage, credentials, and encryption.
  </Card>
  <Card title="Worktree snapshots reference" href="/worktree-snapshots/reference">
    CLI/SDK/RPC mapping, SDK functions, mount-helper protocol, platform details, `SnapshotError` codes, and storage layout.
  </Card>
</Columns>

## Before you begin

Worktree snapshots are **off by default** on fresh installs and after upgrading from Atomic 0.10.x (a leftover 0.10.x `snapshots.enabled` key is ignored). Before turning them on, confirm you have:

- Atomic 0.11.0 or later installed on every machine that saves or restores snapshots.
- An explicit snapshot storage location (Azure Blob Storage or Azure Data Lake Storage Gen2 (ADLS Gen2), Amazon S3 or an S3-compatible store, Google Cloud Storage, or a local `file://` directory). Snapshot data is stored there, never in SQLite or PostgreSQL session storage.
- Mount permissions for your operating system: root (`sudo -n`) or `snapshots.mountHelper` on Linux, an Administrator shell or `snapshots.mountHelper` on Windows, or standard unprivileged `hdiutil` on macOS.
- On Linux, `git` and `xfsprogs` (`mkfs.xfs`). Install them with `sudo apt-get update && sudo apt-get install -y git xfsprogs` on Debian and Ubuntu, `sudo dnf install -y git xfsprogs` on Fedora and RHEL, or `apk add git xfsprogs` on Alpine. Containers also need loop-device access; see [Run snapshots in a container](#containers).

Snapshots save worktrees created with `atomic snapshots init`, not ordinary `git clone` checkouts. To move work in progress into a snapshot worktree, commit and push it first, then prepare a base from that branch (`--ref BRANCH`).

## Turn snapshots on

Snapshots take effect only when requested on **and** configured with valid `snapshots.storage` and credentials. Never put credentials or Shared Access Signature (SAS) tokens in `settings.json` or storage URLs; see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).

If snapshots are turned on without valid storage, Atomic writes no snapshot data, shows a plain notice naming the enabling surface and its fix, and continues normally:

```text
Requested: on (global settings: ~/.atomic/agent/settings.json) · Storage: not configured · Snapshots: off, nothing is being saved
```

Settings resolve from highest to lowest precedence across surfaces: **RPC** (`set_snapshots`) → **SDK** (`createAgentSession({ snapshots })`) → **CLI flags** (`--snapshots*`) → **environment variables** (`ATOMIC_SNAPSHOTS*`) → **trusted project `.atomic/settings.json`** → **global `~/.atomic/agent/settings.json`** → **default (off)**. Changing settings from another shell starts turn-end saves in new sessions or after `/reload`; session-end saves and turning snapshots off use current settings immediately.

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

       Confirm that it prints `Snapshots turned on in global settings (storage: URL).` If it prints `Saved snapshots on` instead, an environment variable or project setting overrides it; the message names which one.

    2. Verify storage connectivity and local mounting:

       ```bash
       atomic snapshots status --check
       ```

       `--check` writes and reads back one test object, then creates, mounts, detaches, and deletes a small test image in `snapshots.imageDir`. Confirm that it prints `Check: ok` and exits `0`. If `Mount check: failed` appears, the line names what's missing; in a container, see [Run snapshots in a container](#containers).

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

To share read-only prepared bases across workspaces or tenants, set `snapshots.baseStorage` (`ATOMIC_SNAPSHOTS_BASE_STORAGE` or `--base-storage`) so each session's storage prefix holds only diffs.

## Save, restore, roll back, and fork

Follow these procedures for prepared bases, daily saves, restores, rollbacks, and forks.

### Prepare a base and initialize a worktree

1. Build and upload a prepared repository base image once for your repository and operating system:

   ```bash
   atomic snapshots base create \
     --repo https://github.com/ORG_NAME/REPO_NAME.git \
     --ref BRANCH
   ```

   Replace `ORG_NAME` and `REPO_NAME` with your repository owner and name, and `BRANCH` with a branch, tag, or commit SHA (such as `main`). Confirm that stdout prints `created base BASE_ID (...)` (or `reused base BASE_ID, prepared before from commit COMMIT (...)` when an identical unencrypted base already exists for that commit, OS, architecture, `--size`, and `--env-hash`).

2. From outside the target folder, initialize the worktree and change into it after the mount finishes:

   ```bash
   atomic snapshots init --base BASE_ID --worktree "$HOME/work/REPO_NAME"
   cd "$HOME/work/REPO_NAME"
   ```

   Replace `REPO_NAME` with an empty or non-existent directory name. On Linux and macOS, always run `cd` **after** `init`, `restore --into`, or `fork --into` finishes so your shell isn't pinned to the covered directory underneath.

   Confirm that `atomic snapshots init` prints `initialized worktree on chain ...` and `atomic snapshots status` reports the active chain and image format.

### Save and inspect snapshots {#inspecting-snapshots}

Save the worktree at any quiet point (when no agent turn is running):

1. Run `atomic snapshots save` for your operating system:

   - **Linux (reflink image folder: XFS `reflink=1` or btrfs) or macOS (image folder on APFS):** Run inside the worktree, or pass `--worktree WORKTREE_DIR` from outside. Shells, editors, and dev servers inside the worktree keep running:

     ```bash
     atomic snapshots save
     ```

   - **Linux (non-reflink image folder: ext4, XFS `reflink=0`, tmpfs):** Run inside the worktree or with `--worktree WORKTREE_DIR`. When nothing holds the worktree open, Atomic detaches, saves, and remounts it; when busy, it pauses the worktree for up to 10 seconds to copy the image, or refuses with `busy` naming blocking programs (`name (pid N)`).
   - **Windows:** From an Administrator shell with Volume Shadow Copy available on a local drive-letter volume (NTFS, ReFS, or Dev Drive), `atomic snapshots save` saves from a shadow copy without detaching. Without a shadow copy, run from PowerShell inside the worktree (when no other program holds handles there) or from outside with `--worktree WORKTREE_DIR`; other holders refuse with `busy` unless you pass `--force`.
   - **macOS (image folder that can't clone files, such as HFS+):** Close shells, editors, and dev servers inside the worktree and run from outside:

     ```bash
     atomic snapshots save --worktree "$HOME/work/REPO_NAME"
     ```

   Replace `REPO_NAME` with your worktree folder name. On Windows without a shadow copy or macOS without clones, `--force` detaches while programs are inside (leaving those programs with dead handles until restarted; `--force` has no effect on Linux).

   Confirm that `save` prints a `saved` line (on the first save without a configured chain, Atomic mints a `chain-HEX` ID):

   ```text
   saved snap-01j... on chain chain-7c3f... generation 1 (metadata-only), 4.2 KiB uploaded; restore elsewhere with: atomic snapshots restore --chain chain-7c3f... --into <empty-folder>
   ```

   If no file changed since the last save, `save` uploads nothing, keeps the same generation, avoids pausing or detaching the worktree, and prints `Nothing changed since generation N on chain CHAIN_ID; nothing uploaded.` (`unchanged: true` with `--json`). For details on change detection and save reports, see [Save report](/worktree-snapshots/reference#sdk-options-and-behaviors).

2. Inspect status, storage connectivity, or session timings:

   ```bash
   atomic snapshots status
   atomic snapshots status --check
   atomic snapshots status --json
   ```

   Inside an interactive session, run `/session snapshot`. Confirm that `atomic snapshots status` prints `Snapshots: on` and your latest generation.

**While a worktree is detached:** When a save detaches a worktree, Atomic protects the underlying folder against hidden writes:

- The underlying folder is kept read-only on Linux and macOS, and refuses new files and folders on Windows.
- Anything written there anyway (for example by `root`) is moved into a private sibling folder named `.REPO_NAME.written-while-detached-XXXXXX` and reported in a warning so nothing is lost or silently hidden under the mount.
- If a program keeps writing while remounting fails, `save` exits with `not-mounted` and prints the recovery `atomic snapshots restore` command; your worktree image keeps every edit.

**Session-end saves:** Quitting Atomic (`/quit`) or finishing `atomic -p` inside a snapshot worktree saves the worktree and keeps it mounted:

- **Linux:** Trims free space (`fstrim`) when needed. Non-reflink folders detach and remount, or pause up to 10 seconds to copy when busy.
- **macOS on APFS and Windows with a shadow copy:** Save from a clone or shadow copy without detaching.
- **macOS without clones and Windows without a shadow copy:** Detach even while Atomic, your shell, and child processes are inside, then print the `cd` or PowerShell `Set-Location` command to re-enter the worktree. Other programs holding the worktree still refuse with `busy`.
- **Extension shutdown hooks:** If a save detaches the worktree and can't confirm it's mounted again afterward, Atomic skips user extension shutdown hooks so they don't write into the folder underneath, and prints the remount command.
- **Detaching releases on Linux:** A release save (such as `session.close({ snapshots: "save" })`) refuses with `busy` without saving if another mount namespace holds an unremovable mount of the worktree (naming identifiable programs as `name (pid N)`) or if the worktree's loop device doesn't detach afterward.

<Note>
Avoid setting `snapshots.chain` in global `~/.atomic/agent/settings.json`, because one global chain makes unrelated repositories share a single chain head. Let standalone saves mint a per-worktree chain, set `snapshots.chain` in a trusted project's `.atomic/settings.json`, or pass `--chain` / `ATOMIC_SNAPSHOTS_CHAIN` from a host.
</Note>

### Restore safely and roll back

Snapshots restore only onto a machine running the **same operating system** (`os-mismatch` continues conversation-only). Restoring never discards unsaved local edits silently: opening a session keeps local files (`kept`), and explicit `restore` or `rollback` requires `--force` to discard unsaved edits (or `atomic snapshots fork --new-chain` to keep them on a separate chain).

To restore a chain into a folder on another machine (or after releasing the original worktree):

1. Run `restore` from outside the target folder:

   ```bash
   atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"
   ```

   Replace `CHAIN_ID` with the chain ID printed by `save` or `status`, and `REPO_NAME` with your target folder name. On Windows, don't restore the same chain into a second folder on the same host while the first is still attached (`mount-mismatch`; close the first session or use `atomic snapshots fork` instead).

2. Change into the restored folder after the mount finishes:

   ```bash
   cd "$HOME/work/REPO_NAME"
   ```

   Confirm that `atomic snapshots restore` prints `Restored snap-... (chain ...)` and `atomic snapshots head` exits `0`.

`restore` brings back the chain's head. To inspect an earlier generation without changing the chain, fork it instead (passing `--generation N` older than the head to `restore` refuses with `generation-not-head` and prints both commands).

To roll an existing worktree back to an earlier generation:

1. List the retained generations for the worktree:

   ```bash
   atomic snapshots list --worktree "$HOME/work/REPO_NAME"
   ```

2. Roll back to the target generation (add `--force` to discard unsaved local edits):

   ```bash
   atomic snapshots rollback --generation 1 --worktree "$HOME/work/REPO_NAME"
   ```

   - **Linux and macOS:** Run `restore` and `rollback` over a mounted worktree from outside it (`busy` if your shell is inside, printing the exact `cd PARENT_DIR && ...` command).
   - **Windows:** Running from PowerShell inside the worktree succeeds when no other program holds handles there; other holders refuse with `busy`.

   Confirm that `atomic snapshots rollback` prints `rolled back chain ... -> generation ...` (earlier generations stay intact; rollback mounts generation `1` first, then publishes it as `head + 1`).

### Fork a chain or work across two machines

To branch an experiment from any saved generation without changing the source chain:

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
2. After machine B saves generation `G + 1`, `atomic snapshots status` on machine A warns that machine A is behind the head, and saving on machine A refuses with `head-advanced` while keeping local files intact.
3. On machine A, either pull machine B's work from outside the worktree with `atomic snapshots restore --into "$HOME/work/REPO_NAME"` (add `--force` to discard unsaved edits), or keep machine A's edits on a new chain:

   ```bash
   atomic snapshots fork --new-chain --worktree "$HOME/work/REPO_NAME"
   ```

   If machine A's worktree isn't mounted yet, run `atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"` first to remount it with its unsaved edits (`head-advanced`), then run either command.

### Go back to an earlier point's files {#restore-files-from-a-point}

When you navigate back in a conversation with `/tree` or `/fork`, Atomic can restore the worktree's files to that point in place (keeping the worktree mounted). Atomic saves your current files first so you can always return to them.

Before you begin:

- Stop dev servers, file watchers, editors, and other programs using the worktree, and leave the worktree in other shells. If another program holds the worktree open, Atomic restores nothing and names it (for example `vim (pid 4127)`).
- Host-mounted worktrees (`snapshots.mountHelper` or SDK `mountController`) aren't supported here (`privileges`); use `atomic snapshots rollback` from the host instead.

To restore an earlier point's files from the terminal UI:

1. Run `/tree` to go back in this session (or press `Esc` twice on an empty prompt), or `/fork` to branch a new session from an earlier prompt.
2. Select the target point. If Atomic asks **Summarize branch?**, answer as usual.
3. When Atomic asks **Restore the files from this point?**, select **Restore files (version N, saved …)** (or select **Keep current files** / press `Esc`). Atomic prompts only when files were saved at or before that point and differ from the latest saved version.

Confirm that the status line says `Restored the files saved as version N.` and names the version holding your previous files.

**Safety and recovery:**

- **Preserves concurrent edits:** Files modified after Atomic's pre-restore save are kept untouched; replaced files are staged in a private `.atomic-restore-files-…` folder and removed only after the restore succeeds. If a program enters the worktree mid-restore, Atomic reports it and keeps the staging folder so you can recover files before deleting it.
- **Interrupted restores:** If Atomic stops mid-restore, open `/tree` and choose **Restore files** on either your target point or your previous point to finish or revert. Any leftover read-only copies from a killed restore are detached automatically on the next session open or `atomic snapshots status`.
- **Platform notes:** On macOS without APFS clones or Windows without Volume Shadow Copy, the saves before and after the restore briefly detach the worktree (leaving other open shells outside it). On Windows, creating symlinks needs Developer Mode or Administrator rights, and files locked by another program are kept and listed.

### Start programs again after a wake {#start-programs-again-after-a-wake}

A wake brings back everything on disk—edits, untracked files, build outputs, and dependencies—but doesn't restart running programs. Restart dev servers, watchers, and simulators after a wake using `.atomic/blueprint.yaml` or a [`session_start`](/extensions/events#session_start) extension (`reason: "resume"`).

To start a dev server automatically on every wake, save the following extension as `.atomic/extensions/restart-dev-server.ts` in the repository:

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

Replace `npm run dev` with your command. Project extensions load after you trust the project (`/trust`); save in `~/.atomic/agent/extensions/` to apply across every repository.

### Remove a deleted file from your snapshots

Deleting a file from the worktree doesn't remove it from earlier snapshots, stacked layers, or (on macOS and Windows) unfreed image blocks. If the file held a credential, revoke or rotate the credential first.

Choose the steps for your OS:

- **Linux:** Keep one generation, trim freed blocks, and run a full save on the same chain; see [On Linux](#on-linux).
- **macOS and Windows:** Move to a fresh chain and remove the old one; see [Start a fresh chain and remove the old one](#start-a-fresh-chain-and-remove-the-old-one).

#### On Linux

A full save (`atomic snapshots save --full`) starts a new stack from the prepared base so cleanup can drop older layers. If the file was already in the prepared base, follow [Start a fresh chain and remove the old one](#start-a-fresh-chain-and-remove-the-old-one) with a new base instead.

1. In `~/.atomic/agent/settings.json`, temporarily add `"keepGenerations": 1` under `snapshots` so the next save retains only itself.
2. Delete the file, then confirm `WORKTREE_DIR` is the mounted worktree (`/dev/loop` with `xfs`):

   ```bash
   findmnt --mountpoint WORKTREE_DIR
   ```

   Replace `WORKTREE_DIR` with the worktree's full path. Stop if it doesn't show a `/dev/loop` `xfs` mount.

3. From the parent folder, trim freed space and run a full save:

   ```bash
   sudo fstrim WORKTREE_DIR && atomic snapshots save --full --worktree WORKTREE_DIR
   ```

   If it prints `Nothing changed since generation N`, create a small marker file (`touch WORKTREE_DIR/.snapshot-prune`) and run the command again. Confirm `atomic snapshots list --worktree WORKTREE_DIR` shows only the new generation, then restore your previous `keepGenerations` setting in `settings.json`.

4. Change into `WORKTREE_DIR` and run [Delete what removed generations and chains leave](#delete-what-removed-generations-and-chains-leave) (or pass the same `--storage`, `--credential-file`, and encryption key from another folder).

#### Start a fresh chain and remove the old one

1. Run `atomic snapshots list --json` in the old worktree and note its `chain` and `head.baseId` (prepare a new base first if the base itself contained the file).
2. From the parent folder, initialize a fresh worktree on a new chain:

   ```bash
   atomic snapshots init --base BASE_ID --worktree NEW_DIR --chain NEW_CHAIN
   ```

   Replace `BASE_ID` with the base ID, `NEW_DIR` with a non-existent folder, and `NEW_CHAIN` with a new chain ID.

3. Copy your files from the old worktree to `NEW_DIR`, omitting the deleted file (and scrub Git history first if it was committed).
4. From `NEW_DIR`'s parent folder, save the new worktree and confirm generation 1 is saved:

   ```bash
   atomic snapshots save --worktree NEW_DIR
   ```

5. From outside the old worktree, preview and remove the old chain (add `--force` if inside, or `--no-active-writers` to finish an interrupted removal):

   ```bash
   atomic snapshots remove --chain OLD_CHAIN --dry-run
   atomic snapshots remove --chain OLD_CHAIN --yes
   ```

   Replace `OLD_CHAIN` with the old chain ID. Delete the old worktree folder when you no longer need its local disk image.

6. Run [Delete what removed generations and chains leave](#delete-what-removed-generations-and-chains-leave).

#### Delete what removed generations and chains leave

1. From an identity with list and delete permissions on snapshot storage, run:

   ```bash
   atomic snapshots cleanup
   ```

   `cleanup` deletes unreferenced objects older than 1 hour by default. To delete them immediately while nothing saves to this storage, run `atomic snapshots cleanup --grace 0 --no-active-writers`.

2. Confirm `candidateObjects` and `prunedManifests` are empty:

   ```bash
   atomic snapshots cleanup --dry-run --grace 0 --json
   ```

   If either list isn't empty, repeat step 1.

Cleanup never deletes objects still referenced by other places:

- **Forked chains:** Repeat the removal steps for any chain forked before you deleted the file.
- **Prepared bases:** `cleanup` never deletes published bases; see [Manage the local cache and run garbage collection](/worktree-snapshots/cloud-storage#manage-the-local-cache-and-run-garbage-collection).
- **Local caches:** Delete `snapshots.cacheDir` (`~/.atomic/agent/snapshot-cache`) on machines that restored the old chain.
- **Storage soft delete or versioning:** Your cloud bucket's retention policy still keeps deleted objects until expiry.

## Operating system and filesystem summary

The following table summarizes snapshot support across platforms. For full platform details, see [Platform details and state-folder security](/worktree-snapshots/reference#platform-details):

| OS and image folder filesystem | Image format | Default engine | Privileges or helper | Automatic turn-end saves | Save behavior |
| --- | --- | --- | --- | --- | --- |
| **Linux with reflink** (XFS `reflink=1`, btrfs, or overlayfs on XFS `reflink=1`) | `xfs-raw` (`.img`) | `metadata-only` | Root (`sudo -n`) or `snapshots.mountHelper` | **On** | Brief freeze and reflink copy; never pauses across diff or upload. |
| **Linux without reflink** (ext4, XFS `reflink=0`, tmpfs) | `xfs-raw` (`.img`) | `content` | Root (`sudo -n`) or `snapshots.mountHelper` | **Off** | Saves on `/quit`, end of `atomic -p`, close, or `save`. Detaches and remounts, or pauses up to 10 s to copy if busy. |
| **Windows** (local NTFS, ReFS, Dev Drive) | `vhdx-ntfs` (`.vhdx`) | `content` | Administrator shell or `snapshots.mountHelper` | **On** when elevated with Volume Shadow Copy available; otherwise **Off** | Saves from a shadow copy without detaching. Without one, detaches (Dev Drive/ReFS remounts after a block clone; NTFS remounts after diff). |
| **macOS with APFS** (image folder on an APFS volume, such as the startup disk) | `apfs-sparseimage` (`.sparseimage`) | `metadata-only` | Unprivileged (`hdiutil`) | **On** | Clones the mounted image and diffs the clone; never detaches. See [Turn-end saves on macOS](#macos-turn-end-saves). |
| **macOS without APFS** (image folder on HFS+) | `apfs-sparseimage` (`.sparseimage`) | `content` | Unprivileged (`hdiutil`) | **Off** | Saves on `/quit`, end of `atomic -p`, close, or `save`. Run `save` from outside the worktree. |

Where automatic turn-end saves are on, Atomic saves after turns that call file-writing tools (`bash`, `edit`, `write`, `powershell`, or extension tools marked `writesFiles`) and after replies with no tool calls (catching edits made in your own shell between prompts). Unchanged worktrees skip uploading.

To check which engine, format, and turn-end mode Atomic selects for your folder, run:

```bash
atomic snapshots status
```

### Turn-end saves on macOS {#macos-turn-end-saves}

On macOS, turn-end saves work automatically when `snapshots.imageDir` lives on an APFS volume (the default under `~/.atomic/agent` is on the APFS startup disk). Atomic flushes the worktree volume, takes a fast APFS clone of the disk image, diffs changed blocks against the cached base, uploads them, and deletes the clone—so your shell, editor, and dev server stay running with no detach.

To confirm turn-end saves are active for a worktree, run:

```bash
atomic snapshots status --worktree "$HOME/work/REPO_NAME"
```

Replace `REPO_NAME` with your worktree folder name. Confirm that the output shows `Turn-end snapshots: on` and `on apfs: metadata-only` (keeping `snapshots.baseCacheDir` on the same APFS volume avoids falling back to `content` diffing). If a turn-end clone fails, Atomic shows one notice per cause and saves when the session sleeps or closes.

### Run snapshots in a container {#containers}

On Linux, Atomic mounts worktrees through loop devices, so containers need loop-device access, `CAP_SYS_ADMIN`, `git`, and `xfsprogs`. GitHub Actions `ubuntu-latest` runners already have all of these.

1. Add `git` and `xfsprogs` to the image (for Debian or Ubuntu):

   ```dockerfile
   RUN apt-get update && apt-get install -y git xfsprogs
   ```

2. Start the container with `--privileged` (replace `IMAGE` with your image name):

   ```bash
   docker run --privileged -it IMAGE
   ```

   Or pass only the required capability, loop devices, and AppArmor override (Docker's default AppArmor profile blocks mounts even with `SYS_ADMIN`):

   ```bash
   docker run --cap-add SYS_ADMIN --device /dev/loop-control \
     --device /dev/loop0 --device /dev/loop1 --device /dev/loop2 --device /dev/loop3 \
     --device /dev/loop4 --device /dev/loop5 --device /dev/loop6 --device /dev/loop7 \
     --security-opt apparmor=unconfined -it IMAGE
   ```

   If the host already uses `loop0`–`loop7` (`losetup -a`), pass the next free device (such as `--device /dev/loop8`). If the container can't mount images, use a host `snapshots.mountHelper` instead (see [Mount controller and mount-helper protocol](/worktree-snapshots/reference#mount-controller-and-mount-helper-protocol)).

3. For a VS Code dev container, put the same flags in `.devcontainer/devcontainer.json`:

   ```json
   {
     "image": "mcr.microsoft.com/devcontainers/base:ubuntu-24.04",
     "features": { "ghcr.io/devcontainers/features/node:1": { "version": "24" } },
     "runArgs": ["--privileged"],
     "postCreateCommand": "sudo apt-get update && sudo apt-get install -y xfsprogs && npm install -g @bastani/atomic"
   }
   ```

4. Confirm Atomic is 0.11.0 or later and passes the mount check:

   ```bash
   atomic --version
   atomic snapshots status --check
   ```

   Confirm that `status --check` prints `Mount check: ok` and `Check: ok`. If loop devices, capabilities, AppArmor, or `xfsprogs` are missing, the error names what's missing and prints the exact fix.

### Who can change the snapshot state folders {#state-folder-security}

Atomic uses `snapshots.imageDir` only when no other account can write, rename, or replace the image folder, a worktree's state folder, or any ancestor directory:

- **Owner:** Every directory on the path must belong to you or `root` (on Windows: you, `SYSTEM`, Administrators, or TrustedInstaller).
- **Permissions:** No other account (including your group—watch for umask `002`) may have write, rename, or replace access, except sticky shared parents such as `/tmp`.
- **Local disk:** State folders must live on a local disk, never a network share or FUSE mount (snapshot storage itself can still live on a share).

If a check fails, Atomic refuses with `state-folder-not-private` and prints the folder and exact fix (`chmod`, `chown`, or `icacls`).

Keep `snapshots.imageDir` out of folders mirrored by sync clients (OneDrive, Dropbox, iCloud Drive, Google Drive). Inside Linux containers on overlayfs, whoever controls the container engine or can write the host's overlay layers (or a network-backed image store) can change state folders; set `snapshots.imageDir` to a local volume if you need stricter isolation.

### Use a reflink file system for your snapshot folders {#reflink-folders}

Use **XFS (`reflink=1`)** or **btrfs** for `snapshots.imageDir` and `snapshots.baseCacheDir` on Linux. On a filesystem without reflink copies (such as ext4 or XFS with `reflink=0`), automatic turn-end saves are off and restores copy the full image (taking about **51.5 seconds instead of 2.5 seconds** for a 1 GB worktree with a cached base).

When `snapshots.imageDir` can't make quick copies on Linux, `atomic snapshots status` prints this notice:

```text
Image folder: /home/me/.atomic/agent/snapshot-images (ext4) can't make quick copies, so there are no turn-end saves and a restore copies the whole image: about 51.5 s instead of 2.5 s for a 1 GB worktree with its base cached. Use XFS (reflink=1) or btrfs for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#reflink-folders
```

To move your snapshot folders onto XFS (`reflink=1`) or btrfs:

1. Save and unmount any existing snapshot worktrees under the old `snapshots.imageDir` (and record each chain ID):

   ```bash
   atomic snapshots save --worktree "$HOME/work/REPO_NAME"
   atomic snapshots status --worktree "$HOME/work/REPO_NAME"
   sudo umount "$HOME/work/REPO_NAME"
   ```

2. Mount an XFS (`reflink=1`) or btrfs filesystem at `/mnt/atomic-snapshots`:

   <Tabs>
     <Tab title="Option A: Spare disk or partition (recommended)">
       Format an unmounted spare disk or partition (replace `/dev/nvme1n1` with your device) with XFS (`reflink=1`) and mount it:

       ```bash
       sudo mkfs.xfs -m reflink=1 /dev/nvme1n1
       sudo mkdir -p /mnt/atomic-snapshots
       sudo mount /dev/nvme1n1 /mnt/atomic-snapshots
       ```
     </Tab>
     <Tab title="Option B: Loop file (for a quick trial)">
       To try reflink saves on an existing ext4 disk without repartitioning, create a 50 GiB sparse XFS loop file in a root-owned `0700` folder (never in `$HOME`):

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

       Optional: Add a `nofail` entry to `/etc/fstab` to keep the mount across reboots:

       ```text
       /var/lib/atomic/images.xfs /mnt/atomic-snapshots xfs loop,nosuid,nodev,noatime,nofail 0 0
       ```

       Keep enough free space on the disk holding `/var/lib/atomic` for your worktrees' full size.
     </Tab>
   </Tabs>

3. Set ownership to your user and create `images` and `bases` on the same filesystem so `init` and `restore` reflink-clone bases directly:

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

5. Restore any saved worktrees and verify:

   ```bash
   atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"
   atomic snapshots status --worktree "$HOME/work/REPO_NAME"
   ```

   Confirm that `atomic snapshots status` prints `on xfs: metadata-only` (or `on btrfs: metadata-only`) and `Turn-end snapshots: on`.

## What is saved and what is left out {#what-is-left-out}

Snapshots capture everything inside the mounted worktree disk image byte-for-byte on the same OS. The following table summarizes what is included and excluded:

| Category | Included in snapshots | Details |
| --- | --- | --- |
| **Files inside the worktree image** | Yes | Tracked files, untracked files, gitignored build outputs, installed dependencies inside the image, local Git commits, file permissions, executable bits, symlinks, and submodules inside the image. |
| **Windows local-account file ACLs** | No (per-machine SIDs don't resolve elsewhere) | Inherited permissions work everywhere. Custom per-file ACLs restricted to a local account don't resolve on another machine; reset with `icacls PATH /reset /T` after wake. |
| **Running processes and memory** | No | Snapshots cover the disk image, not running processes; restart dev servers and watchers after a wake (see [Start programs again after a wake](#start-programs-again-after-a-wake)). |
| **Files outside the worktree image** | No | Global Atomic state (`~/.atomic/agent/`), home directory files outside the mounted image, and host-injected credentials kept outside the image aren't captured. |

<Warning>
Because a disk-image snapshot captures every file inside the mounted worktree image—and deleted files' blocks until reused or trimmed—keep secrets and cloud credentials outside the worktree directory. For optional client-side AES-256-GCM encryption, see [Configure encryption](/worktree-snapshots/cloud-storage#configure-encryption) and [What stays visible with client-side encryption](/worktree-snapshots/cloud-storage#what-stays-visible-with-client-side-encryption).
</Warning>

### Keep package caches inside the worktree (optional)

Package managers usually store download caches in your home directory (outside the worktree image). To carry warm download caches inside snapshots across fresh machines, point cache-only variables into a gitignored folder inside the worktree through `.atomic/blueprint.yaml` (see [Set the environment up with a blueprint](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint)):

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

Add `.atomic-cache/` to `.gitignore` (or `.git/info/exclude`). Keep credential-bearing tool homes and config files (`~/.npmrc`, `~/.cargo/credentials.toml`, `~/.docker`, `~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gcloud`) in your home directory outside the worktree.

## How snapshots work and stack {#how-saves-stack}

Disk-image snapshots use Cognition's open `BDIFFv1` format ([blockdiff](https://github.com/CognitionAI/blockdiff)):

- **Shared base image:** Atomic builds one sparse disk image per repository and OS (`base create`), stores it once, and caches a verified read-only copy locally.
- **Writable per-worktree copy:** `init` and `restore` copy the cached base (with a reflink clone where supported) into a writable image for the worktree.
- **Layered saves:** On Linux and macOS, each save writes only the 4 KiB blocks changed since the previous save as a new *layer*, compressed with zstd and deduplicated by SHA-256.
- **Atomic head updates:** Generations are immutable and chain heads advance with compare-and-swap (CAS), so concurrent machines can't overwrite each other's saves.
- **Same-OS restores:** Every OS writes `BDIFFv1` layers, but each image holds its OS's native filesystem (`xfs-raw`, `vhdx-ntfs`, or `apfs-sparseimage`), so restores require the same OS.

The following example shows six 300 KB saves in a Linux XFS (`reflink=1`) worktree:

| Generation | What its save wrote | Layers the generation is made of | Stored |
| --- | --- | --- | --- |
| 1 | One `.bdiff` against the base | 1 | 304.3 KiB |
| 2 | Blocks written since generation 1 | 1, 2 | 295.8 KiB |
| 3 | Blocks written since generation 2 | 1, 2, 3 | 296.0 KiB |
| 4 | Blocks written since generation 3 | 1, 2, 3, 4 | 296.0 KiB |
| 5 | One `.bdiff` against the base (stack limit reached) | 5 | 1.4 MiB |
| 6 | Blocks written since generation 5 | 5, 6 | 296.3 KiB |

A save writes a single `.bdiff` against the base (starting a fresh stack) when any of the following applies:

- You pass `--full` (`saveSnapshot({ full: true })` or RPC `full: true`).
- The previous generation already has 4 layers, or adding another layer would exceed twice a single diff against the base, `snapshots.maxDiffBytes`, or the manifest size limit.
- The worktree has no local copy of the previous save (first save after `init` or `rollback`, after a low-space warning, or when `snapshots.baseCacheDir` is on a different Linux filesystem than `snapshots.imageDir`).
- The worktree runs on Windows or uses a mount helper or SDK mount controller.

For manifest fields, chunking details, and contributor architecture notes, see [Storage layout and garbage collection](/worktree-snapshots/reference#storage-layout-and-garbage-collection).

## What snapshots cost {#what-snapshots-cost}

Worktree snapshots use local disk space and external object storage:

- **Local disk space:** Sparse worktree images default to a `20 GiB` virtual size (`snapshots.imageSizeBytes`), using disk proportional to written data. Prepared bases cache in `snapshots.baseCacheDir` (`~/.atomic/agent/snapshot-bases`) and cloud chunks cache in `snapshots.cacheDir` (`512 MiB` default cap). On Linux and macOS, each worktree also keeps a copy of its last save (block-sharing on reflink/APFS; full used size on non-reflink filesystems, skipped with a warning if disk space is tight).
- **Free-space guards:** `init`, `restore`, `fork --into`, and `base create` refuse with `image-too-large` unless `snapshots.imageDir` has room for the full image size plus `1 GiB`. Saves warn on low free space (`lowDiskSpace`) and refuse with `no-space` before writing if room runs out (including on the host disk backing a Linux loop file).
- **If a disk or store fills anyway:** On Linux, free space, close programs in the worktree, unmount (`sudo umount DIR`), and run `atomic snapshots restore --into DIR` (or `--force` to discard edits). On Windows, free space on the image drive and run `atomic snapshots restore --chain CHAIN_ID --into DIR`. If object storage is full (`no-space`), free space or raise quota, then retry and run `atomic snapshots cleanup`.
- **Cloud transfer and speed:** Only changed 4 KiB blocks upload (zstd-compressed, SHA-256 deduplicated, capped at `4 GiB` per diff by `snapshots.maxDiffBytes`). On Linux XFS (`reflink=1`) with Azure Blob, typical `init` takes ~1–2 s, `save` takes ~1–5 s, and warm `restore` takes ~3 s (40–60 s cold). Keep storage in the same cloud region to avoid egress fees.
- **Retention and cleanup:** Every generation stays until you configure `snapshots.keepGenerations` and run `atomic snapshots cleanup` (default `--grace 3600` s; stores without conditional delete or `--grace` under `1800` s require `--no-active-writers`). Layers stay stored while any kept generation depends on them; run `atomic snapshots save --full` to start a new stack so older layers can be reclaimed.

## Upgrade from Atomic 0.10.x {#upgrading-from-atomic-010x}

Atomic 0.11.0 doesn't migrate pre-0.11 Git-patch snapshots and leaves snapshots **off by default** until you run `atomic snapshots on --storage URL`. Existing sessions keep all conversations, branches, and forks while legacy snapshot entries clean up lazily in the background after your first prompt. For migration details and removed settings, see [Upgrading from Atomic 0.10.x](/worktree-snapshots/reference#upgrading-from-atomic-010x) and [Settings](/settings#snapshots).

Upgrade every machine that runs snapshot cleanup on shared snapshot storage to 0.11.0 before 0.11.0 machines save to it, so an older prerelease's cleanup doesn't prune older generations of a newer chain.

## What's next

- [Store snapshots in the cloud](/worktree-snapshots/cloud-storage) — configure Azure Blob, Amazon S3, Google Cloud Storage, local `file://`, host credential rotation, and encryption.
- [Worktree snapshots reference](/worktree-snapshots/reference) — inspect the CLI/SDK/RPC mapping, SDK functions, platform details, mount-helper protocol, and error codes.
- [Settings](/settings#snapshots) — review every `snapshots.*` key, type, and default.
- [Resume sessions on any machine](/guides/resume-on-any-machine) — combine shared PostgreSQL session storage, worktree snapshots, and `.atomic/blueprint.yaml` environment blueprints.
