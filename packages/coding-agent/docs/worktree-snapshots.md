---
title: "Save and restore worktree snapshots"
sidebarTitle: "Worktree snapshots"
description: "Enable disk-image worktree snapshots. Save and restore workspaces on machines with the same OS, roll back or fork chains, and make saves faster on Linux."
---

To turn worktree snapshots on, run `atomic snapshots on --storage URL`. This sets `snapshots.on` and `snapshots.storage`. Atomic saves the disk image of your mounted worktree, with uncommitted edits, untracked files, and build outputs. When you resume a session on a different machine with the same operating system, Atomic restores those files as you left them.

This page is a task guide for daily snapshot workflows.

- For cloud storage setup, roles, and encryption, see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).
- For SDK functions, RPC commands, mount helpers, error codes, and 0.10.x migration details, see [Worktree snapshots reference](/worktree-snapshots/reference).

<Columns cols={2}>
  <Card title="Configure snapshot storage" href="/worktree-snapshots/cloud-storage">
    Configure Azure Blob or ADLS Gen2, Amazon S3, Google Cloud Storage, or local `file://` storage, credentials, and encryption.
  </Card>
  <Card title="Worktree snapshots reference" href="/worktree-snapshots/reference">
    CLI/SDK/RPC mapping, SDK functions, mount-helper protocol, platform details, `SnapshotError` codes, and storage layout.
  </Card>
</Columns>

## Before you begin

Worktree snapshots are **off by default** on new installs and after an upgrade from Atomic 0.10.x. Atomic ignores a leftover 0.10.x `snapshots.enabled` key. Before you turn them on, make sure that you have these items:

- Atomic 0.11.0 or later on each machine that saves or restores snapshots.
- An explicit snapshot storage location:
  - Azure Blob Storage or Azure Data Lake Storage Gen2 (ADLS Gen2).
  - Amazon S3 or an S3-compatible store.
  - Google Cloud Storage.
  - A local `file://` directory.

  Atomic stores snapshot data there, never in SQLite or PostgreSQL session storage.
- Mount permissions for your operating system:
  - Linux: root (`sudo -n`) or `snapshots.mountHelper`.
  - Windows: an Administrator shell or `snapshots.mountHelper`.
  - macOS: the standard unprivileged `hdiutil`.
- On Linux, `git` and `xfsprogs` (`mkfs.xfs`). To install them, run one of these commands:
  - Debian and Ubuntu: `sudo apt-get update && sudo apt-get install -y git xfsprogs`.
  - Fedora and RHEL: `sudo dnf install -y git xfsprogs`.
  - Alpine: `apk add git xfsprogs`.

  Containers also need access to loop devices. See [Run snapshots in a container](#containers).

Snapshots save worktrees that `atomic snapshots init` created, not usual `git clone` checkouts. To move work in progress into a snapshot worktree, commit and push it first. Then prepare a base from that branch (`--ref BRANCH`).

## Turn snapshots on

Snapshots work only when you request them **and** configure a valid `snapshots.storage` and credentials. Never put credentials or Shared Access Signature (SAS) tokens in `settings.json` or in storage URLs. See [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).

If you turn snapshots on without valid storage, Atomic writes no snapshot data. It shows a plain notice that names the source of the setting and the correction, and it continues normally:

```text
Requested: on (global settings: ~/.atomic/agent/settings.json) · Storage: not configured · Snapshots: off, nothing is being saved
```

Atomic resolves settings in this order, from the highest to the lowest precedence: **RPC** (`set_snapshots`) → **SDK** (`createAgentSession({ snapshots })`) → **CLI flags** (`--snapshots*`) → **environment variables** (`ATOMIC_SNAPSHOTS*`) → **trusted project `.atomic/settings.json`** → **global `~/.atomic/agent/settings.json`** → **default (off)**.

- When you change settings from a different shell, turn-end saves start in new sessions, or after `/reload`.
- Session-end saves, and turning snapshots off, use the current settings immediately.

In the following examples that you can copy, replace these values:

- `ACCOUNT_NAME`: your Azure storage account name.
- `BUCKET_NAME`: your S3 bucket name.
- `USERNAME`: your Windows user name. You can also use any absolute local path for `file://`.

<Tabs>
  <Tab title="CLI">
    1. Turn snapshots on in the global settings. To save in `.atomic/settings.json`, add `--project`:

       ```bash
       # Local directory on one machine (Linux/macOS;
       # on Windows use file:///C:/Users/USERNAME/atomic-snapshots):
       atomic snapshots on --storage "file://$HOME/atomic-snapshots"

       # Or cloud object storage (Azure Blob, Amazon S3, or Google Cloud Storage):
       atomic snapshots on \
         --storage az://ACCOUNT_NAME/atomic-snapshots/team-a
       ```

       Make sure that it shows `Snapshots turned on in global settings (storage: URL).` If it shows `Saved snapshots on`, an environment variable or a project setting overrides it. The message names the source.

    2. Verify the storage connection and the local mount:

       ```bash
       atomic snapshots status --check
       ```

       `--check` writes one test object and reads it back. Then it creates, mounts, detaches, and deletes a small test image in `snapshots.imageDir`. Make sure that it shows `Check: ok` and exits with `0`. If `Mount check: failed` shows, the line names the missing item. In a container, see [Run snapshots in a container](#containers).

    3. Optional: Override settings for one run without a change to `settings.json`, or turn snapshots off later:

       ```bash
       ATOMIC_SNAPSHOTS_STORAGE=s3://BUCKET_NAME/atomic-snapshots atomic --snapshots
       atomic --no-snapshots
       atomic snapshots off
       ```
  </Tab>
  <Tab title="settings.json">
    Add `snapshots.on` and `snapshots.storage` to `~/.atomic/agent/settings.json`, or to `.atomic/settings.json` in a trusted project. Then run `atomic snapshots status --check`:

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
    Export the snapshot environment variables before you start Atomic. Then run `atomic snapshots status --check`:

    ```bash
    export ATOMIC_SNAPSHOTS=1
    export ATOMIC_SNAPSHOTS_STORAGE="az://ACCOUNT_NAME/atomic-snapshots/team-a"
    ```

    On hosted machines that run in untrusted workspaces, set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags`. Then Atomic fully ignores the project and global `settings.json` files.
  </Tab>
  <Tab title="TypeScript SDK">
    Give `snapshots` when you create a session:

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
    Configure snapshots for the active RPC session. To write `settings.json`, add `"persist": true`:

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

To share read-only prepared bases across workspaces or tenants, set `snapshots.baseStorage` (`ATOMIC_SNAPSHOTS_BASE_STORAGE` or `--base-storage`). Then the storage prefix of each session holds only diffs.

## Save, restore, roll back, and fork

Use these procedures for prepared bases, daily saves, restores, rollbacks, and forks.

### Prepare a base and initialize a worktree

1. Build and upload a prepared repository base image one time for your repository and operating system:

   ```bash
   atomic snapshots base create \
     --repo https://github.com/ORG_NAME/REPO_NAME.git \
     --ref BRANCH
   ```

   Replace `ORG_NAME` and `REPO_NAME` with the owner and the name of your repository. Replace `BRANCH` with a branch, tag, or commit SHA, such as `main`.

   Make sure that stdout shows `created base BASE_ID (...)`. An identical unencrypted base can already exist for that commit, OS, architecture, `--size`, and `--env-hash`. Then stdout shows `reused base BASE_ID, prepared before from commit COMMIT (...)`.

2. From outside the target folder, initialize the worktree. After the mount is complete, go into it:

   ```bash
   atomic snapshots init --base BASE_ID --worktree "$HOME/work/REPO_NAME"
   cd "$HOME/work/REPO_NAME"
   ```

   Replace `REPO_NAME` with the name of an empty directory, or of a directory that does not exist. On Linux and macOS, always run `cd` **after** `init`, `restore --into`, or `fork --into` is complete. If you do not, your shell stays in the covered directory below the mount.

   Make sure that `atomic snapshots init` shows `initialized worktree on chain ...`, and that `atomic snapshots status` reports the active chain and the image format.

### Save and inspect snapshots {#inspecting-snapshots}

Save the worktree at a quiet point, when no agent turn runs:

1. Run `atomic snapshots save` for your operating system:

   - **Linux (reflink image folder: XFS `reflink=1` or btrfs) or macOS (image folder on APFS):** Run it in the worktree, or use `--worktree WORKTREE_DIR` from outside. Shells, editors, and dev servers in the worktree continue to run:

     ```bash
     atomic snapshots save
     ```

   - **Linux (image folder without reflink: ext4, XFS `reflink=0`, tmpfs):** Run it in the worktree, or with `--worktree WORKTREE_DIR`.
     - When nothing holds the worktree open, Atomic detaches, saves, and mounts it again.
     - When the worktree is busy, Atomic pauses it for a maximum of 10 seconds to copy the image. Or it refuses with `busy`, and names the programs that block it (`name (pid N)`).
   - **Windows:** Use an Administrator shell with Volume Shadow Copy available on a local drive-letter volume (NTFS, ReFS, or Dev Drive). Then `atomic snapshots save` saves from a shadow copy, and it does not detach.
     - Without a shadow copy, run it from PowerShell in the worktree when no other program holds handles there. You can also run it from outside with `--worktree WORKTREE_DIR`.
     - If other programs hold handles, the save refuses with `busy`, unless you add `--force`.
   - **macOS (image folder that cannot clone files, such as HFS+):** Close shells, editors, and dev servers in the worktree, and run it from outside:

     ```bash
     atomic snapshots save --worktree "$HOME/work/REPO_NAME"
     ```

   Replace `REPO_NAME` with your worktree folder name. On Windows without a shadow copy, or on macOS without clones, `--force` detaches while programs are in the worktree. Those programs then have dead handles until they restart. `--force` has no effect on Linux.

   Make sure that `save` shows a `saved` line. On the first save without a configured chain, Atomic makes a `chain-HEX` ID:

   ```text
   saved snap-01j... on chain chain-7c3f... generation 1 (metadata-only), 4.2 KiB uploaded; restore elsewhere with: atomic snapshots restore --chain chain-7c3f... --into <empty-folder>
   ```

   If no file changed since the last save, `save` does these actions:

   - It uploads nothing, and keeps the same generation.
   - It does not pause or detach the worktree.
   - It shows `Nothing changed since generation N on chain CHAIN_ID; nothing uploaded.` With `--json`, it reports `unchanged: true`.

   For details about change detection and save reports, see [Save report](/worktree-snapshots/reference#sdk-options-and-behaviors).

2. Examine the status, the storage connection, or the session timings:

   ```bash
   atomic snapshots status
   atomic snapshots status --check
   atomic snapshots status --json
   ```

   In an interactive session, run `/session snapshot`. Make sure that `atomic snapshots status` shows `Snapshots: on` and your latest generation.

**While a worktree is detached:** When a save detaches a worktree, Atomic protects the folder below the mount against hidden writes:

- On Linux and macOS, the folder below stays read-only. On Windows, it refuses new files and folders.
- If something writes there anyway, for example `root`, Atomic moves it into a private sibling folder named `.REPO_NAME.written-while-detached-XXXXXX`. A warning reports it. As a result, nothing is lost or silently hidden below the mount.
- If a program continues to write and the new mount fails, `save` exits with `not-mounted`. It shows the recovery command `atomic snapshots restore`. Your worktree image keeps all edits.

**Session-end saves:** When you quit Atomic (`/quit`), or when `atomic -p` ends in a snapshot worktree, Atomic saves the worktree and keeps it mounted:

- **Linux:** Trims free space (`fstrim`) when necessary. Folders without reflink detach and mount again. When they are busy, they pause for a maximum of 10 seconds to copy.
- **macOS on APFS and Windows with a shadow copy:** Save from a clone or a shadow copy, without a detach.
- **macOS without clones and Windows without a shadow copy:** Detach, also while Atomic, your shell, and child processes are in the worktree. Then Atomic shows the `cd` or PowerShell `Set-Location` command to go back into the worktree. Other programs that hold the worktree still cause `busy`.
- **Extension shutdown hooks:** A save can detach the worktree and then fail to confirm that it is mounted again. Then Atomic skips the shutdown hooks of user extensions, so that they do not write into the folder below. It shows the command to mount again.
- **Releases that detach on Linux:** A release save, such as `session.close({ snapshots: "save" })`, refuses with `busy` and does not save in these cases:
  - A different mount namespace holds a mount of the worktree that Atomic cannot remove. Atomic names the programs that it can identify as `name (pid N)`.
  - The loop device of the worktree does not detach after the save.

<Note>
Do not set `snapshots.chain` in the global `~/.atomic/agent/settings.json`. One global chain makes unrelated repositories share one chain head. Use one of these methods:

- Let standalone saves make a chain for each worktree.
- Set `snapshots.chain` in the `.atomic/settings.json` of a trusted project.
- Use `--chain` or `ATOMIC_SNAPSHOTS_CHAIN` from a host.
</Note>

### Restore safely and roll back

Snapshots restore only on a machine that runs the **same operating system**. With `os-mismatch`, the session continues with the conversation only. A restore never discards unsaved local edits silently:

- When you open a session, Atomic keeps the local files (`kept`).
- An explicit `restore` or `rollback` needs `--force` to discard unsaved edits. To keep them on a separate chain, use `atomic snapshots fork --new-chain`.

To restore a chain into a folder on a different machine, or after you release the original worktree, do these steps:

1. Run `restore` from outside the target folder:

   ```bash
   atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"
   ```

   Replace `CHAIN_ID` with the chain ID that `save` or `status` shows. Replace `REPO_NAME` with the name of your target folder. On Windows, do not restore the same chain into a second folder on the same host while the first folder is still attached (`mount-mismatch`). Close the first session, or use `atomic snapshots fork`.

2. After the mount is complete, go into the restored folder:

   ```bash
   cd "$HOME/work/REPO_NAME"
   ```

   Make sure that `atomic snapshots restore` shows `Restored snap-... (chain ...)`, and that `atomic snapshots head` exits with `0`.

`restore` brings back the head of the chain. To examine an earlier generation without a change to the chain, fork it. If you give `restore` a `--generation N` that is older than the head, it refuses with `generation-not-head`, and it shows both commands.

To roll a worktree back to an earlier generation, do these steps:

1. List the retained generations for the worktree:

   ```bash
   atomic snapshots list --worktree "$HOME/work/REPO_NAME"
   ```

2. Roll back to the target generation. To discard unsaved local edits, add `--force`:

   ```bash
   atomic snapshots rollback --generation 1 --worktree "$HOME/work/REPO_NAME"
   ```

   - **Linux and macOS:** Run `restore` and `rollback` on a mounted worktree from outside it. If your shell is in it, the command refuses with `busy`, and it shows the exact `cd PARENT_DIR && ...` command.
   - **Windows:** A run from PowerShell in the worktree is successful when no other program holds handles there. If other programs hold handles, it refuses with `busy`.

   Make sure that `atomic snapshots rollback` shows `rolled back chain ... -> generation ...`. Earlier generations do not change. The rollback mounts generation `1` first, then publishes it as `head + 1`.

### Fork a chain or work across two machines

To branch an experiment from a saved generation without a change to the source chain, do these steps:

1. Create the forked chain from a source chain and generation:

   ```bash
   atomic snapshots fork \
     --from-chain CHAIN_ID \
     --generation 1 \
     --chain EXPERIMENT_CHAIN
   ```

   Replace `CHAIN_ID` with your source chain ID. Replace `EXPERIMENT_CHAIN` with a new chain ID. A chain ID can contain ASCII letters, digits, `.`, `_`, and `-`. It cannot be `.` or `..`.

2. Make sure that `atomic snapshots fork` shows `forked CHAIN_ID gen 1 -> new chain EXPERIMENT_CHAIN`.

Two machines can share one chain without a coordinator, for example two laptops:

1. A wake on machine B reads the chain head, and does not change it (claim-free wake). As a result, machine A has no interruption until machine B saves.
2. After machine B saves generation `G + 1`, `atomic snapshots status` on machine A shows a warning that machine A is behind the head. A save on machine A refuses with `head-advanced`, and the local files do not change.
3. On machine A, do one of these steps:
   - To get the work of machine B, run `atomic snapshots restore --into "$HOME/work/REPO_NAME"` from outside the worktree. To discard unsaved edits, add `--force`.
   - To keep the edits of machine A on a new chain, run this command:

   ```bash
   atomic snapshots fork --new-chain --worktree "$HOME/work/REPO_NAME"
   ```

   If the worktree of machine A is not mounted yet, first run `atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"`. This mounts it again with its unsaved edits (`head-advanced`). Then run one of the two commands.

### Go back to an earlier point's files {#restore-files-from-a-point}

When you go back in a conversation with `/tree` or `/fork`, Atomic can restore the files of the worktree to that point, in place. The worktree stays mounted. Atomic saves your current files first, so that you can always go back to them.

Before you start, do these steps:

- Stop dev servers, file watchers, editors, and other programs that use the worktree. Leave the worktree in other shells. If a different program holds the worktree open, Atomic restores nothing, and names the program, for example `vim (pid 4127)`.
- This procedure does not support host-mounted worktrees (`snapshots.mountHelper` or SDK `mountController`), and it reports `privileges`. For them, use `atomic snapshots rollback` from the host.

To restore the files of an earlier point from the terminal UI, do these steps:

1. To go back in this session, run `/tree`, or press `Esc` two times on an empty prompt. To branch a new session from an earlier prompt, run `/fork`.
2. Select the target point. If Atomic asks **Summarize branch?**, answer as usual.
3. When Atomic asks **Restore the files from this point?**, select **Restore files (version N, saved …)**. To keep the files, select **Keep current files**, or press `Esc`. Atomic asks only when files were saved at or before that point, and differ from the latest save.

Make sure that the status line shows `Restored the files saved as version N.` It also names the version that holds your previous files.

**Safety and recovery:**

- **Keeps edits that occur at the same time:** Atomic does not change files that changed after its save before the restore. It puts the replaced files in a private `.atomic-restore-files-…` folder, and removes them only after the restore is successful. If a program goes into the worktree during the restore, Atomic reports it. It keeps the staging folder, so that you can recover files before you delete it.
- **Interrupted restores:** If Atomic stops during a restore, open `/tree`. Select **Restore files** on your target point to complete the restore, or on your previous point to revert it. Atomic automatically detaches leftover read-only copies from a stopped restore when you open the next session, or when you run `atomic snapshots status`.
- **Platform notes:** Without APFS clones on macOS, or Volume Shadow Copy on Windows, the saves around the restore detach the worktree for a short time. Other open shells are then outside it. On Windows, symlinks need Developer Mode or Administrator rights. Atomic keeps the files that a different program locks, and lists them.

### Start programs again after a wake {#start-programs-again-after-a-wake}

A wake brings back all data on disk: edits, untracked files, build outputs, and dependencies. It does not start running programs again. After a wake, start dev servers, watchers, and simulators again with `.atomic/blueprint.yaml` or a [`session_start`](/extensions/events#session_start) extension (`reason: "resume"`).

To start a dev server automatically on each wake, save this extension as `.atomic/extensions/restart-dev-server.ts` in the repository:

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

Replace `npm run dev` with your command. Project extensions load after you trust the project (`/trust`). To apply the extension to all repositories, save it in `~/.atomic/agent/extensions/`.

### Remove a deleted file from your snapshots

When you delete a file from the worktree, Atomic does not remove it from earlier snapshots or stacked layers. On macOS and Windows, it also stays in image blocks that are not freed. If the file held a credential, revoke or rotate the credential first.

Select the steps for your OS:

- **Linux:** Keep one generation, trim the freed blocks, and do a full save on the same chain. See [On Linux](#on-linux).
- **macOS and Windows:** Move to a new chain, and remove the old chain. See [Start a fresh chain and remove the old one](#start-a-fresh-chain-and-remove-the-old-one).

#### On Linux

A full save (`atomic snapshots save --full`) starts a new stack from the prepared base. As a result, cleanup can remove older layers. If the file was already in the prepared base, do [Start a fresh chain and remove the old one](#start-a-fresh-chain-and-remove-the-old-one) with a new base.

1. In `~/.atomic/agent/settings.json`, add `"keepGenerations": 1` in `snapshots` for a short time. Then the next save keeps only itself.
2. Delete the file. Then make sure that `WORKTREE_DIR` is the mounted worktree (`/dev/loop` with `xfs`):

   ```bash
   findmnt --mountpoint WORKTREE_DIR
   ```

   Replace `WORKTREE_DIR` with the full path of the worktree. If it does not show a `/dev/loop` `xfs` mount, stop.

3. From the parent folder, trim the freed space, and do a full save:

   ```bash
   sudo fstrim WORKTREE_DIR && atomic snapshots save --full --worktree WORKTREE_DIR
   ```

   If it shows `Nothing changed since generation N`, create a small marker file (`touch WORKTREE_DIR/.snapshot-prune`), and run the command again. Make sure that `atomic snapshots list --worktree WORKTREE_DIR` shows only the new generation. Then restore your previous `keepGenerations` setting in `settings.json`.

4. Go into `WORKTREE_DIR`, and do [Delete what removed generations and chains leave](#delete-what-removed-generations-and-chains-leave). From a different folder, use the same `--storage`, `--credential-file`, and encryption key.

#### Start a fresh chain and remove the old one

1. Run `atomic snapshots list --json` in the old worktree. Write down its `chain` and `head.baseId`. If the base itself contained the file, prepare a new base first.
2. From the parent folder, initialize a new worktree on a new chain:

   ```bash
   atomic snapshots init --base BASE_ID --worktree NEW_DIR --chain NEW_CHAIN
   ```

   Replace `BASE_ID` with the base ID, `NEW_DIR` with a folder that does not exist, and `NEW_CHAIN` with a new chain ID.

3. Copy your files from the old worktree to `NEW_DIR`. Do not copy the deleted file. If you committed the file, clean the Git history first.
4. From the parent folder of `NEW_DIR`, save the new worktree. Make sure that generation 1 is saved:

   ```bash
   atomic snapshots save --worktree NEW_DIR
   ```

5. From outside the old worktree, preview and remove the old chain. If you are in the old worktree, add `--force`. To complete an interrupted removal, add `--no-active-writers`:

   ```bash
   atomic snapshots remove --chain OLD_CHAIN --dry-run
   atomic snapshots remove --chain OLD_CHAIN --yes
   ```

   Replace `OLD_CHAIN` with the old chain ID. When you do not need the local disk image of the old worktree folder, delete the folder.

6. Do [Delete what removed generations and chains leave](#delete-what-removed-generations-and-chains-leave).

#### Delete what removed generations and chains leave

1. From an identity with list and delete permissions on snapshot storage, run this command:

   ```bash
   atomic snapshots cleanup
   ```

   By default, `cleanup` deletes unreferenced objects that are older than 1 hour. To delete them immediately while nothing saves to this storage, run `atomic snapshots cleanup --grace 0 --no-active-writers`.

2. Make sure that `candidateObjects` and `prunedManifests` are empty:

   ```bash
   atomic snapshots cleanup --dry-run --grace 0 --json
   ```

   If one of the lists is not empty, do step 1 again.

Cleanup never deletes objects that other locations still refer to:

- **Forked chains:** Do the removal steps again for each chain that you forked before you deleted the file.
- **Prepared bases:** `cleanup` never deletes published bases. See [Manage the local cache and run garbage collection](/worktree-snapshots/cloud-storage#manage-the-local-cache-and-run-garbage-collection).
- **Local caches:** Delete `snapshots.cacheDir` (`~/.atomic/agent/snapshot-cache`) on the machines that restored the old chain.
- **Storage soft delete or versioning:** The retention policy of your cloud bucket still keeps deleted objects until they expire.

## Operating system and filesystem summary

The following table shows the snapshot support on each platform. For all platform details, see [Platform details and state-folder security](/worktree-snapshots/reference#platform-details):

| OS and image folder filesystem | Image format | Default engine | Privileges or helper | Automatic turn-end saves | Save behavior |
| --- | --- | --- | --- | --- | --- |
| **Linux with reflink** (XFS `reflink=1`, btrfs, or overlayfs on XFS `reflink=1`) | `xfs-raw` (`.img`) | `metadata-only` | Root (`sudo -n`) or `snapshots.mountHelper` | **On** | A short freeze and a reflink copy. Never pauses during the diff or the upload. |
| **Linux without reflink** (ext4, XFS `reflink=0`, tmpfs) | `xfs-raw` (`.img`) | `content` | Root (`sudo -n`) or `snapshots.mountHelper` | **Off** | Saves on `/quit`, at the end of `atomic -p`, on close, or on `save`. Detaches and mounts again. When busy, pauses for a maximum of 10 s to copy. |
| **Windows** (local NTFS, ReFS, Dev Drive) | `vhdx-ntfs` (`.vhdx`) | `content` | Administrator shell or `snapshots.mountHelper` | **On** when elevated with Volume Shadow Copy available. If not, **Off**. | Saves from a shadow copy, without a detach. Without a shadow copy, detaches. Dev Drive and ReFS mount again after a block clone. NTFS mounts again after the diff. |
| **macOS with APFS** (image folder on an APFS volume, such as the startup disk) | `apfs-sparseimage` (`.sparseimage`) | `metadata-only` | Unprivileged (`hdiutil`) | **On** | Clones the mounted image, and diffs the clone. Never detaches. See [Turn-end saves on macOS](#macos-turn-end-saves). |
| **macOS without APFS** (image folder on HFS+) | `apfs-sparseimage` (`.sparseimage`) | `content` | Unprivileged (`hdiutil`) | **Off** | Saves on `/quit`, at the end of `atomic -p`, on close, or on `save`. Run `save` from outside the worktree. |

When automatic turn-end saves are on, Atomic saves at these times:

- After turns that call file-writing tools: `bash`, `edit`, `write`, `powershell`, or extension tools marked `writesFiles`.
- After replies with no tool calls. This catches the edits that you make in your own shell between prompts.

Worktrees with no changes skip the upload.

To see the engine, the format, and the turn-end mode that Atomic selects for your folder, run this command:

```bash
atomic snapshots status
```

### Turn-end saves on macOS {#macos-turn-end-saves}

On macOS, turn-end saves work automatically when `snapshots.imageDir` is on an APFS volume. The default in `~/.atomic/agent` is on the APFS startup disk. Atomic does these steps:

1. It flushes the worktree volume.
2. It makes a fast APFS clone of the disk image.
3. It diffs the changed blocks against the cached base, and uploads them.
4. It deletes the clone.

As a result, your shell, editor, and dev server continue to run, with no detach.

To make sure that turn-end saves are active for a worktree, run this command:

```bash
atomic snapshots status --worktree "$HOME/work/REPO_NAME"
```

Replace `REPO_NAME` with your worktree folder name. Make sure that the output shows `Turn-end snapshots: on` and `on apfs: metadata-only`. Keep `snapshots.baseCacheDir` on the same APFS volume. If you do not, Atomic uses `content` diffing. If a turn-end clone fails, Atomic shows one notice for each cause. It then saves when the session sleeps or closes.

### Run snapshots in a container {#containers}

On Linux, Atomic mounts worktrees through loop devices. For this reason, containers need access to loop devices, `CAP_SYS_ADMIN`, `git`, and `xfsprogs`. GitHub Actions `ubuntu-latest` runners already have all of these.

1. Add `git` and `xfsprogs` to the image. For Debian or Ubuntu, use this line:

   ```dockerfile
   RUN apt-get update && apt-get install -y git xfsprogs
   ```

2. Start the container with `--privileged`. Replace `IMAGE` with your image name:

   ```bash
   docker run --privileged -it IMAGE
   ```

   You can also give only the necessary capability, the loop devices, and the AppArmor override. The default AppArmor profile of Docker blocks mounts, also with `SYS_ADMIN`:

   ```bash
   docker run --cap-add SYS_ADMIN --device /dev/loop-control \
     --device /dev/loop0 --device /dev/loop1 --device /dev/loop2 --device /dev/loop3 \
     --device /dev/loop4 --device /dev/loop5 --device /dev/loop6 --device /dev/loop7 \
     --security-opt apparmor=unconfined -it IMAGE
   ```

   If the host already uses `loop0`–`loop7` (`losetup -a`), give the next free device, such as `--device /dev/loop8`. If the container cannot mount images, use a host `snapshots.mountHelper`. See [Mount controller and mount-helper protocol](/worktree-snapshots/reference#mount-controller-and-mount-helper-protocol).

3. For a VS Code dev container, put the same flags in `.devcontainer/devcontainer.json`:

   ```json
   {
     "image": "mcr.microsoft.com/devcontainers/base:ubuntu-24.04",
     "features": { "ghcr.io/devcontainers/features/node:1": { "version": "24" } },
     "runArgs": ["--privileged"],
     "postCreateCommand": "sudo apt-get update && sudo apt-get install -y xfsprogs && npm install -g @bastani/atomic"
   }
   ```

4. Make sure that Atomic is 0.11.0 or later, and that it passes the mount check:

   ```bash
   atomic --version
   atomic snapshots status --check
   ```

   Make sure that `status --check` shows `Mount check: ok` and `Check: ok`. If loop devices, capabilities, AppArmor, or `xfsprogs` are missing, the error names the missing item, and shows the exact correction.

### Who can change the snapshot state folders {#state-folder-security}

Atomic uses `snapshots.imageDir` only when no other account can write, rename, or replace these folders:

- The image folder.
- The state folder of a worktree.
- A parent directory of these folders.

Atomic applies these rules:

- **Owner:** Each directory on the path must belong to you or to `root`. On Windows, it must belong to you, `SYSTEM`, Administrators, or TrustedInstaller.
- **Permissions:** No other account can have write, rename, or replace access. This includes your group, so be careful with umask `002`. The exception is shared parents with the sticky bit, such as `/tmp`.
- **Local disk:** State folders must be on a local disk, never on a network share or a FUSE mount. The snapshot storage itself can be on a share.

If a check fails, Atomic refuses with `state-folder-not-private`. It shows the folder and the exact correction (`chmod`, `chown`, or `icacls`).

Keep `snapshots.imageDir` out of folders that sync clients mirror, such as OneDrive, Dropbox, iCloud Drive, and Google Drive. In Linux containers on overlayfs, other people can change state folders. One is the person who controls the container engine. Another is a person who can write the overlay layers of the host, or a network-backed image store. If you need more isolation, set `snapshots.imageDir` to a local volume.

### Use a reflink file system for your snapshot folders {#reflink-folders}

On Linux, use **XFS (`reflink=1`)** or **btrfs** for `snapshots.imageDir` and `snapshots.baseCacheDir`. On a file system without reflink copies, such as ext4 or XFS with `reflink=0`, automatic turn-end saves are off. Restores then copy the full image. For a 1 GB worktree with a cached base, this takes approximately **51.5 seconds instead of 2.5 seconds**.

When `snapshots.imageDir` cannot make quick copies on Linux, `atomic snapshots status` shows this notice:

```text
Image folder: /home/me/.atomic/agent/snapshot-images (ext4) can't make quick copies, so there are no turn-end saves and a restore copies the whole image: about 51.5 s instead of 2.5 s for a 1 GB worktree with its base cached. Use XFS (reflink=1) or btrfs for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#reflink-folders
```

To move your snapshot folders to XFS (`reflink=1`) or btrfs, do these steps:

1. Save and unmount the snapshot worktrees in the old `snapshots.imageDir`. Write down each chain ID:

   ```bash
   atomic snapshots save --worktree "$HOME/work/REPO_NAME"
   atomic snapshots status --worktree "$HOME/work/REPO_NAME"
   sudo umount "$HOME/work/REPO_NAME"
   ```

2. Mount an XFS (`reflink=1`) or btrfs file system at `/mnt/atomic-snapshots`:

   <Tabs>
     <Tab title="Option A: Spare disk or partition (recommended)">
       Format an unmounted spare disk or partition with XFS (`reflink=1`), and mount it. Replace `/dev/nvme1n1` with your device:

       ```bash
       sudo mkfs.xfs -m reflink=1 /dev/nvme1n1
       sudo mkdir -p /mnt/atomic-snapshots
       sudo mount /dev/nvme1n1 /mnt/atomic-snapshots
       ```
     </Tab>
     <Tab title="Option B: Loop file (for a quick trial)">
       To try reflink saves on an ext4 disk without a new partition, create a 50 GiB sparse XFS loop file. Put it in a `0700` folder that `root` owns, never in `$HOME`:

       ```bash
       sudo install -d -m 0700 -o root -g root /var/lib/atomic
       sudo truncate -s 50G /var/lib/atomic/images.xfs
       sudo chmod 0600 /var/lib/atomic/images.xfs
       sudo mkfs.xfs -m reflink=1 /var/lib/atomic/images.xfs
       sudo mkdir -p /mnt/atomic-snapshots
       sudo mount -o loop,nosuid,nodev,noatime \
         /var/lib/atomic/images.xfs /mnt/atomic-snapshots
       ```

       Make sure that `sudo stat -c '%U %a' /var/lib/atomic/images.xfs` shows `root 600`. Also make sure that `findmnt -n -o SOURCE,FSTYPE /mnt/atomic-snapshots` shows a `/dev/loop` device and `xfs`.

       Optional: To keep the mount across reboots, add a `nofail` entry to `/etc/fstab`:

       ```text
       /var/lib/atomic/images.xfs /mnt/atomic-snapshots xfs loop,nosuid,nodev,noatime,nofail 0 0
       ```

       Keep sufficient free space on the disk that holds `/var/lib/atomic` for the full size of your worktrees.
     </Tab>
   </Tabs>

3. Give ownership to your user, and create `images` and `bases` on the same file system. Then `init` and `restore` can make reflink clones of bases directly:

   ```bash
   sudo chown -R "$USER:$USER" /mnt/atomic-snapshots
   mkdir -p /mnt/atomic-snapshots/images /mnt/atomic-snapshots/bases
   ```

4. Set the new folders in `~/.atomic/agent/settings.json`:

   ```json
   {
     "snapshots": {
       "imageDir": "/mnt/atomic-snapshots/images",
       "baseCacheDir": "/mnt/atomic-snapshots/bases"
     }
   }
   ```

5. Restore the saved worktrees, and verify them:

   ```bash
   atomic snapshots restore --chain CHAIN_ID --into "$HOME/work/REPO_NAME"
   atomic snapshots status --worktree "$HOME/work/REPO_NAME"
   ```

   Make sure that `atomic snapshots status` shows `on xfs: metadata-only` (or `on btrfs: metadata-only`) and `Turn-end snapshots: on`.

## What is saved and what is left out {#what-is-left-out}

Snapshots capture all data in the mounted worktree disk image, byte for byte, on the same OS. The following table shows what is included and what is not included:

| Category | Included in snapshots | Details |
| --- | --- | --- |
| **Files in the worktree image** | Yes | Tracked files, untracked files, gitignored build outputs, installed dependencies in the image, local Git commits, file permissions, executable bits, symlinks, and submodules in the image. |
| **Windows local-account file ACLs** | No. The SIDs of one machine do not resolve on other machines. | Inherited permissions work on all machines. Custom ACLs for each file that are limited to a local account do not resolve on a different machine. After a wake, reset them with `icacls PATH /reset /T`. |
| **Running processes and memory** | No | Snapshots include the disk image, not running processes. After a wake, start dev servers and watchers again. See [Start programs again after a wake](#start-programs-again-after-a-wake). |
| **Files outside the worktree image** | No | Snapshots do not capture the global Atomic state (`~/.atomic/agent/`), home directory files outside the mounted image, or host-injected credentials outside the image. |

<Warning>
A disk-image snapshot captures all files in the mounted worktree image. It also captures the blocks of deleted files until something uses or trims them again. For this reason, keep secrets and cloud credentials outside the worktree directory. For optional client-side AES-256-GCM encryption, see [Configure encryption](/worktree-snapshots/cloud-storage#configure-encryption) and [What stays visible with client-side encryption](/worktree-snapshots/cloud-storage#what-stays-visible-with-client-side-encryption).
</Warning>

### Keep package caches inside the worktree (optional)

Package managers usually keep download caches in your home directory, outside the worktree image. To keep warm download caches in snapshots across new machines, set the cache-only variables to a gitignored folder in the worktree. Do this through `.atomic/blueprint.yaml`. See [Set the environment up with a blueprint](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint):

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

Add `.atomic-cache/` to `.gitignore` or `.git/info/exclude`. Keep tool homes and configuration files that hold credentials in your home directory, outside the worktree. Examples are `~/.npmrc`, `~/.cargo/credentials.toml`, `~/.docker`, `~/.ssh`, `~/.aws`, `~/.azure`, and `~/.config/gcloud`.

## How snapshots work and stack {#how-saves-stack}

Disk-image snapshots use the open `BDIFFv1` format of Cognition ([blockdiff](https://github.com/CognitionAI/blockdiff)):

- **Shared base image:** Atomic builds one sparse disk image for each repository and OS (`base create`). It stores the image one time, and caches a verified read-only copy locally.
- **Writable copy for each worktree:** `init` and `restore` copy the cached base into a writable image for the worktree. Where the file system supports it, they use a reflink clone.
- **Layered saves:** On Linux and macOS, each save writes only the 4 KiB blocks that changed since the previous save, as a new *layer*. Atomic compresses the layer with zstd, and deduplicates it by SHA-256.
- **Atomic head updates:** Generations never change. Chain heads advance with compare-and-swap (CAS). As a result, machines that save at the same time cannot overwrite the saves of other machines.
- **Restores on the same OS:** All operating systems write `BDIFFv1` layers. But each image holds the native file system of its OS (`xfs-raw`, `vhdx-ntfs`, or `apfs-sparseimage`). For this reason, restores need the same OS.

The following example shows six 300 KB saves in a Linux XFS (`reflink=1`) worktree:

| Generation | What its save wrote | Layers the generation is made of | Stored |
| --- | --- | --- | --- |
| 1 | One `.bdiff` against the base | 1 | 304.3 KiB |
| 2 | Blocks written since generation 1 | 1, 2 | 295.8 KiB |
| 3 | Blocks written since generation 2 | 1, 2, 3 | 296.0 KiB |
| 4 | Blocks written since generation 3 | 1, 2, 3, 4 | 296.0 KiB |
| 5 | One `.bdiff` against the base (stack limit reached) | 5 | 1.4 MiB |
| 6 | Blocks written since generation 5 | 5, 6 | 296.3 KiB |

A save writes one `.bdiff` against the base, and starts a new stack, in these cases:

- You use `--full` (`saveSnapshot({ full: true })` or RPC `full: true`).
- The previous generation already has 4 layers.
- One more layer would be larger than one of these limits: two times one diff against the base, `snapshots.maxDiffBytes`, or the manifest size limit.
- The worktree has no local copy of the previous save. This occurs on the first save after `init` or `rollback`, and after a low-space warning. It also occurs when `snapshots.baseCacheDir` and `snapshots.imageDir` are on different Linux file systems.
- The worktree runs on Windows, or it uses a mount helper or an SDK mount controller.

For manifest fields, chunking details, and architecture notes for contributors, see [Storage layout and garbage collection](/worktree-snapshots/reference#storage-layout-and-garbage-collection).

## What snapshots cost {#what-snapshots-cost}

Worktree snapshots use local disk space and external object storage:

- **Local disk space:**
  - By default, sparse worktree images have a virtual size of `20 GiB` (`snapshots.imageSizeBytes`). They use disk space in proportion to the written data.
  - Prepared bases are cached in `snapshots.baseCacheDir` (`~/.atomic/agent/snapshot-bases`). Cloud chunks are cached in `snapshots.cacheDir`, with a default limit of `512 MiB`.
  - On Linux and macOS, each worktree also keeps a copy of its last save. On reflink and APFS, the copy shares blocks. On file systems without reflink, it uses the full used size. If disk space is low, Atomic skips the copy and shows a warning.
- **Free-space guards:**
  - `init`, `restore`, `fork --into`, and `base create` refuse with `image-too-large` unless `snapshots.imageDir` has space for the full image size plus `1 GiB`.
  - Saves show a warning when free space is low (`lowDiskSpace`). If space runs out, they refuse with `no-space` before they write. This also applies to the host disk under a Linux loop file.
- **If a disk or a store becomes full anyway:**
  - On Linux, free space, close programs in the worktree, and unmount it (`sudo umount DIR`). Then run `atomic snapshots restore --into DIR`. To discard edits, add `--force`.
  - On Windows, free space on the image drive, and run `atomic snapshots restore --chain CHAIN_ID --into DIR`.
  - If the object storage is full (`no-space`), free space or increase the quota. Then try again, and run `atomic snapshots cleanup`.
- **Cloud transfer and speed:** Only changed 4 KiB blocks upload. They are compressed with zstd, deduplicated by SHA-256, and limited to `4 GiB` for each diff by `snapshots.maxDiffBytes`. On Linux XFS (`reflink=1`) with Azure Blob, a usual `init` takes ~1–2 s, and `save` takes ~1–5 s. A warm `restore` takes ~3 s (40–60 s cold). To prevent egress fees, keep storage in the same cloud region.
- **Retention and cleanup:** All generations stay until you configure `snapshots.keepGenerations` and run `atomic snapshots cleanup`.
  - The default is `--grace 3600` s. Stores without conditional delete, or a `--grace` of less than `1800` s, need `--no-active-writers`.
  - Layers stay stored while a kept generation needs them. To start a new stack, so that Atomic can remove older layers, run `atomic snapshots save --full`.

## Upgrade from Atomic 0.10.x {#upgrading-from-atomic-010x}

Atomic 0.11.0 does not migrate Git-patch snapshots from before 0.11. Snapshots stay **off by default** until you run `atomic snapshots on --storage URL`. Sessions that you have keep all conversations, branches, and forks. Atomic removes legacy snapshot entries slowly in the background, after your first prompt. For migration details and removed settings, see [Upgrading from Atomic 0.10.x](/worktree-snapshots/reference#upgrading-from-atomic-010x) and [Settings](/settings#snapshots).

Upgrade each machine that runs snapshot cleanup on shared snapshot storage to 0.11.0, before 0.11.0 machines save to that storage. If you do not, the cleanup of an older prerelease can remove older generations of a newer chain.

## Next steps

- [Store snapshots in the cloud](/worktree-snapshots/cloud-storage): configure Azure Blob, Amazon S3, Google Cloud Storage, local `file://`, host credential rotation, and encryption.
- [Worktree snapshots reference](/worktree-snapshots/reference): the CLI, SDK, and RPC mapping, SDK functions, platform details, the mount-helper protocol, and error codes.
- [Settings](/settings#snapshots): all `snapshots.*` keys, with their types and defaults.
- [Resume sessions on any machine](/guides/resume-on-any-machine): use shared PostgreSQL session storage, worktree snapshots, and `.atomic/blueprint.yaml` environment blueprints together.
