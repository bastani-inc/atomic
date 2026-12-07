---
title: "Host integration for worktree snapshots"
sidebarTitle: "Host integration"
description: "The atomic snapshots host commands, the host SDK functions, what a host keeps between sleep and wake, and how to bring your own mount controller."
---

Use this page if you write a program that runs worktrees for other people, such as a pool host: it builds bases, wakes worktrees on any machine, and saves them after each turn, usually through its own privileged mount helper. To save and restore your own worktrees, use the commands in the [CLI reference](/reference/cli#snapshots-commands) instead. The mount helper's requests are in the [Worktree snapshots reference](/worktree-snapshots/reference#mount-controller-and-mount-helper-protocol).

## Before you begin

You need the following:

- A Linux machine for `host fetch`; the other host commands also run on macOS and Windows.
- A mount helper that speaks the requests in [Out-of-process `snapshots.mountHelper`](/worktree-snapshots/reference#out-of-process-snapshotsmounthelper), with its socket, its images folder, and its slots folder. To try the commands without one, the repository's stand-in helper (`test/helpers/stand-in-mount-helper.ts`) answers the same requests.
- Snapshot storage and its credentials (see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage)).
- The signed records your helper checks before it attaches a generation. Your host's control plane makes them.
- These environment variables on every host command, so no `settings.json` file changes what runs: `ATOMIC_SNAPSHOTS=1`, `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags`, `ATOMIC_SNAPSHOTS_STORAGE`, `ATOMIC_SNAPSHOTS_MOUNT_HELPER`, `ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR`, and `ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR`. Each one can also be passed as a flag.

## Run the host steps from the CLI

The following steps build a base on one machine, then start, save, and wake a worktree in a helper slot. Each command prints one JSON document with `--json`.

1. On the build machine, after your helper made and filled `HELPER_IMAGE_DIR/IMAGE_ID.img`, have the helper keep a copy of it:

   ```bash
   atomic snapshots host checkpoint --image HELPER_IMAGE_DIR/IMAGE_ID.img --json
   ```

   The output names the copy's `handle`, for example `{"handle": "hb-1.1", ...}`.

2. Publish the copy as a base:

   ```bash
   atomic snapshots host publish --handle HANDLE --repo-url REPOSITORY_URL --scan-secrets-file SCAN_FILE --json
   ```

   Confirm that the output has `base.baseId`, `base.rawSha256`, and `base.compactSha256`. Keep all three: every later step checks them.

3. Have the helper delete its copy:

   ```bash
   atomic snapshots host release --handle HANDLE --json
   ```

4. Optional: On a machine that runs worktrees, if your helper adopts bases from a file, place the base there:

   ```bash
   atomic snapshots host fetch BASE_ID --expect-raw-sha256 RAW_SHA256 --expect-compact-sha256 COMPACT_SHA256 --output BASE_FILE --json
   ```

5. Start generation 0 of a chain in a slot:

   ```bash
   atomic snapshots host init --base BASE_ID --worktree HELPER_SLOT_DIR/SLOT.root --chain CHAIN_ID --expect RECORD_FILE --expect-generation 0 --head-must-be 0 --expect-base BASE_ID --expect-raw-sha256 RAW_SHA256 --json
   ```

6. After each turn, save the next generation:

   ```bash
   atomic snapshots host save --worktree HELPER_SLOT_DIR/SLOT.root --turn TURN_ID --head-must-be GENERATION --scan-secrets-file SCAN_FILE --json --json-events
   ```

   Confirm that the last line is `{"type":"result","saved":true,...}` with `"generation"` one more than `GENERATION`.

7. To wake the worktree, on this machine or another, restore the generation your host last saw into a slot:

   ```bash
   atomic snapshots host restore --chain CHAIN_ID --into HELPER_SLOT_DIR/SLOT.root --generation GENERATION --expect RECORD_FILE --expect-generation GENERATION --head-must-be GENERATION --json
   ```

   Confirm that the output has `"status": "restored"`. If this machine set a worktree up in that slot before, the restore refuses with `chain-conflict` until you add `--force`, which discards whatever the slot still holds.

8. When the worktree sleeps, or after a host run was killed, detach its image:

   ```bash
   atomic snapshots host detach --image HELPER_IMAGE_DIR/SLOT.img --json
   ```

   Confirm that the output has `"detached": true`. Running it again is safe: `"alreadyDetached": true`.

Replace the following:

- `HELPER_IMAGE_DIR` and `HELPER_SLOT_DIR`: your helper's images and slots folders.
- `IMAGE_ID` and `SLOT`: the names your helper gave the built image and the worktree's slot.
- `HANDLE`: the `handle` from step 1. It can be passed as JSON (`'"hb-1.1"'`) or as the bare string.
- `REPOSITORY_URL`: the repository the base was built from.
- `BASE_ID`, `RAW_SHA256`, and `COMPACT_SHA256`: the `baseId`, `rawSha256`, and `compactSha256` from step 2.
- `BASE_FILE`: where your helper reads a base from.
- `CHAIN_ID`: the ID of the worktree's chain.
- `RECORD_FILE`: a file holding the signed record your helper checks for the generation it attaches.
- `TURN_ID`: your host's ID for the turn the save records.
- `GENERATION`: the chain head your host last saw (`0` before the first save).
- `SCAN_FILE`: a file holding `{"values": ["..."]}`, the values that must never be uploaded in a disk image (mode `0600` on Linux and macOS). A sleep save's memory image isn't scanned; see [Scan a save for secrets](#scan-a-save-for-secrets).

## Host commands

`atomic snapshots host --help` lists these commands; `atomic snapshots --help` doesn't. The following syntax covers every `atomic snapshots host` command:

```bash
atomic snapshots host checkpoint --image HELPER_IMAGE_DIR/IMAGE_ID.img [--mount-helper PATH] [--mount-helper-image-dir DIR] [--json]
atomic snapshots host publish --handle HANDLE [--mount-helper PATH] [--env-hash HASH] [--repo-url URL] [--head COMMIT] [--blueprint-hash HASH] [--compression COMPRESSION] [--storage URL] [--credential-file PATH] [--base-storage URL] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--scan-secrets-file PATH] [--json]
atomic snapshots host release --handle HANDLE [--mount-helper PATH] [--json]
atomic snapshots host fetch BASE_ID --expect-raw-sha256 HEX [--expect-compact-sha256 HEX] --output PATH [--storage URL] [--credential-file PATH] [--base-storage URL] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--json]
atomic snapshots host ensure BASE_ID [--verify-base] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--json]
atomic snapshots host seed FILE_OR_BASE_ID [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--json]
atomic snapshots host verify [--all] [--json]
atomic snapshots host detach --image PATH [--mount-helper PATH] [--mount-helper-image-dir DIR] [--json]
atomic snapshots host fork --from-chain CHAIN_ID [--generation N | --snapshot SNAPSHOT_ID] --from-storage URL [--from-credential-file PATH] [--from-encryption-key-file PATH] --into DIR [--chain CHAIN_ID] [--image PATH] [--mount-helper PATH] [--mount-helper-image-dir DIR] [--mount-helper-slot-dir DIR] [--expect FILE_OR_JSON] [--expect-generation N] [--expect-base BASE_ID --expect-raw-sha256 HEX [--expect-compact-sha256 HEX]] [--verify-base] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--json]
atomic snapshots host init --base BASE_ID [--worktree DIR] [--chain CHAIN_ID] [--image PATH] [--force] [--mount-helper PATH] [--mount-helper-image-dir DIR] [--mount-helper-slot-dir DIR] [--expect FILE_OR_JSON] [--expect-generation N] [--head-must-be N] [--expect-base BASE_ID --expect-raw-sha256 HEX [--expect-compact-sha256 HEX]] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--json]
atomic snapshots host save [--worktree DIR] [--snapshots | --no-snapshots] [--chain CHAIN_ID] [--new-chain] [--force] [--base BASE_ID] [--image PATH] [--base-image PATH] [--mount-helper PATH] [--mount-helper-image-dir DIR] [--mount-helper-slot-dir DIR] [--turn TURN_ID] [--helper-base-id HELPER_BASE_ID] [--head-must-be N] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--scan-secrets-file PATH] [--sleep --memory-encryption-key-file PATH [--memory-snapshot ID]] [--json] [--json-events]
atomic snapshots host restore [--snapshots | --no-snapshots] [--chain CHAIN_ID] [--generation N | --snapshot SNAPSHOT_ID] [--force] [--expect FILE_OR_JSON] [--expect-generation N] [--head-must-be N [--skip-unacknowledged]] [--expect-base BASE_ID --expect-raw-sha256 HEX [--expect-compact-sha256 HEX]] [--mount-helper PATH] [--mount-helper-image-dir DIR] [--mount-helper-slot-dir DIR] [--into DIR | --attach-disk] [--image PATH] [--verify-base] [--memory-into DIR --memory-encryption-key-file PATH [--memory-snapshot ID]] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--json]
atomic snapshots host rollback (--generation N | --snapshot SNAPSHOT_ID) [--worktree DIR] [--snapshots | --no-snapshots] [--chain CHAIN_ID] [--force] [--expect FILE_OR_JSON] [--expect-generation N] [--head-must-be N] [--expect-base BASE_ID --expect-raw-sha256 HEX [--expect-compact-sha256 HEX]] [--mount-helper PATH] [--mount-helper-image-dir DIR] [--mount-helper-slot-dir DIR] [--into DIR] [--image PATH] [--verify-base] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--encryption-key-file PATH] [--base-encryption-key-file PATH] [--json]
```

The placeholders not named in the steps above mean the following:

- `HASH`: the environment hash (`--env-hash`) or blueprint hash (`--blueprint-hash`) recorded with a base.
- `COMMIT`: the commit the base was built from (`--head`).
- `COMPRESSION`: `zstd` (the default) or `none`.
- `FILE_OR_BASE_ID`: an image file to package as a base, or the ID of a base in storage.
- `FILE_OR_JSON`: a file holding the helper's record, or the record itself.
- `SNAPSHOT_ID`: the ID of one saved generation, as `atomic snapshots list --chain CHAIN_ID` shows it.
- `ID`: a memory image ID (`--memory-snapshot`), `mem-` and 32 lowercase hexadecimal digits.
- `N`: a generation number. `HEX`: a SHA-256 in hex. `PATH`, `DIR`, and `URL`: a file, a folder, and a storage URL.

A relative `--expect` file, `--scan-secrets-file`, `--encryption-key-file`, `--base-encryption-key-file`, `--mount-helper-image-dir`, or `--mount-helper-slot-dir` is read from the folder you run the command in, even with `--worktree`, never from the worktree.

### Keep, publish, and release a built image

`host checkpoint --image HELPER_IMAGE_DIR/IMAGE_ID.img` has the helper copy an image it created and keep the copy. It prints the helper's `handle` and the next commands to run; with `--json`, it prints `handle`, `attestation`, and `position` as the helper sends them.

`host publish --handle HANDLE` publishes that copy as a prepared base. Atomic reads the copy only through the read-only descriptor the helper sends, never by a path. Once the base is stored, it prints the base ID, format, and stored size; with `--json`, it prints `{"base": {...}, "reused": BOOLEAN}`, where `base` has the base ID, `rawSha256`, and `compactSha256`. Publishing the same bytes again reports `"reused": true`. Publishing a handle the helper no longer keeps (it was released) refuses with `not-mounted` and says to keep a new copy with `host checkpoint`. With `--scan-secrets-file`, it first reads the whole image for the listed values; see [Scan a base for secrets](#scan-a-base-for-secrets).

`host release --handle HANDLE` has the helper delete the copy. A handle the helper no longer knows counts as released (`"alreadyReleased": true`).

### Fetch a base for the helper

`host fetch BASE_ID --expect-raw-sha256 HEX --output PATH` writes a base read-only (`0444`) at `PATH`. It does so only when the base's record names exactly that ID and those SHA-256s (otherwise `wrong-base`) and the downloaded image hashes to them. An exact read-only copy of that base already at `PATH` is kept, and it prints `already in place base BASE_ID at PATH` (`alreadyPresent: true` with `--json`). That includes a copy another `host fetch` of the same base placed there while this one ran, so two fetches to one `PATH` both succeed. It never writes over anything else at `PATH`: another file, a file it can't read, a socket, or a link there is refused with `path-collision`. A part of `PATH`'s folder that is a file, or a folder it may not look inside, is refused with `invalid-setting`. `PATH` must be outside the base cache folder (`snapshots.baseCacheDir`), where Atomic keeps and replaces its own copies of bases: a `PATH` in it, by its path or through a link, is refused with `invalid-setting` before the base image is downloaded. When nothing is at `PATH` yet, a base cache folder inside it (such as `PATH/cache`), by its path or through a link, is refused with `invalid-setting` too, before Atomic makes a folder or downloads the base image. An exact read-only copy of the base already at `PATH` needs no cache and is kept. Atomic also refuses, with `invalid-setting`, a `snapshots.baseCacheDir` that leads through a link that doesn't lead to an existing folder, since making a folder could move the cache there; point that link at an existing folder, or set `snapshots.baseCacheDir` to one that exists. Atomic makes the folders it writes in inside the base cache itself (one per storage, and `.tmp`), so a link in place of one of them is refused too: remove it, and Atomic makes the folder again. The base cache folder, each folder above it, and the folders Atomic makes in it are checked the way the output's folders are, before the base image is downloaded. One that anyone but you or root could rename files in is refused with `invalid-setting`, naming that folder and, when its group or others can write to it, the `chmod go-w -- FOLDER` that fixes it. So is one on another file system than those below. The folder for the storage and `.tmp`, which hold the cache's files, may not let anyone else add files at all, sticky bit or not. Atomic makes its cache folders itself, `0700` (less what your umask removes), and refuses a folder someone else made at one of those names first.

It checks a copy in a private folder through one descriptor, then links that file into place. It never replaces an existing file, and never follows a link at `PATH` itself. Links in the folders above `PATH` are resolved first; it makes missing folders `0755` (less what your umask removes) and prints where it placed the file.

It refuses with `invalid-setting` an output folder, or a folder above it, that anyone but you or root could rename files in: one owned by another user, or writable by its group or by others without the sticky bit (`/tmp` is fine). The message prints the `chmod` that fixes it.

It works on Linux only, and only on ext4, XFS, btrfs, or tmpfs, for the output folder and each folder above it. On macOS, Windows, overlayfs (such as a container's root), and network file systems such as NFS or SMB it refuses: ACLs or lower layers there can let others change a folder in ways its mode doesn't show.

### Cache and check bases

`host ensure BASE_ID` downloads a base and caches it read-only (`0444`) in `snapshots.baseCacheDir`, scoped per storage URL. It checks the SHA-256 of every byte against `rawSha256` first (in parallel, one GiB per CPU core, when the base records segment hashes). `--verify-base` hashes a cached base again.

`host seed FILE_OR_BASE_ID` packages a local image file as a base, or ensures an existing base.

`host fetch` uses the same cache, and first checks that no one but you or root can change it: see [Fetch a base for the helper](#fetch-a-base-for-the-helper).

`host verify` checks the cached bases not checked in the last 24 hours and removes any that no longer match. It prints how many it checked and how many aren't due yet; `--all` checks every cached base. A restore downloads and checks the base it needs by itself, so these commands are for warming a cache or an idle-time check.

### Detach an image

`host detach --image PATH` asks the mount helper to detach one image, for example after a host run was killed. The image must be in the helper's images folder. When the helper has nothing attached for the image, it exits `0` and `--json` reports `"alreadyDetached": true`, so running it again is safe. Without a mount helper it fails with `invalid-setting`.

A virtual machine's disk detaches only with its attachment token:

- **Where the token comes from:** a helper that hands out attachment tokens answers each `attach-disk` with a fresh `attachment`, and refuses to detach that disk without it (`other-owner`).
- **Where Atomic keeps it:** in its private record of the disk, in its state folder (`snapshots.imageDir`, or `ATOMIC_SNAPSHOTS_IMAGE_DIR`), readable only by you. Atomic never prints it, in the report or in any message.
- **Detaching:** `host detach` sends the token for a disk a restore here attached, and deletes the record once the helper has let the disk go.
  - It sends the token only to the helper that gave it, and only for that image. A detach through another helper fails with `invalid-setting` and names the right one. A record that names another image fails with `corrupt`. Neither sends anything.
  - While a restore of that disk is running, `host detach` fails with `busy` (retryable).
  - The token never appears in a message: when a detach that carried it fails, the error gives Atomic's code and the helper's, but not the helper's words.
- **Without a record:** when Atomic holds no record of the disk, for example because the helper's answer to `attach-disk` was lost, the helper refuses the detach with `other-owner` and Atomic says it has no token to send. The helper then keeps the disk until it is detached with that token, or released on the helper itself.
- **Older helpers:** with a helper that gives no tokens, disks detach by image ID as before.

### Fork a stored generation into a new worktree

Use `host fork` when a worktree should start from a generation another chain saved, such as a template's, and from then on save to a chain of its own. It changes no chain and writes to no store:

1. It reads the generation from `--from-storage` only: the head of `--from-chain`, or `--generation N` or `--snapshot SNAPSHOT_ID`. The worktree's own storage, credentials and keys never reach that store. Pass its credential file and its client-side encryption key file with `--from-credential-file` and `--from-encryption-key-file`.
2. It builds the worktree's image from that generation's base, read from the worktree's own base store (`--base-storage`, or `--storage` without it), and the generation's layers. The base's record there must be the base the generation names. The worktree must be new, so a fork never replaces anything. It refuses with `chain-conflict`, and changes nothing, when there is an image at its image path, a record of it here (a worktree, or a restore that isn't settled), or, where Atomic mounts it itself, something mounted at its folder. Atomic never looks inside a helper's slot: whether a slot already holds another image is for the helper's `attach` to refuse. A local `--from-storage` or base store folder that doesn't exist refuses with `storage-not-found`, since a fork makes no folder in a store. A base store with its own key that must be another folder than the storage refuses with `invalid-setting` instead, as on every command (see [Pass encryption keys in files](#pass-encryption-keys-in-files)). The generation's layers together must fit `snapshots.maxDiffBytes`, as for a restore (`image-too-large`). On Windows, where Atomic attaches the image itself, the fork then detaches an image of the same chain that is still attached with nothing mounted from it, as `init` does, and refuses with `mount-mismatch`, before it places its image, when it can't.
3. It attaches the image as a new worktree at generation 0. `--expect` is the record of generation 0 the helper checks, and `--expect-generation` accepts only `0`. On Windows, where Atomic attaches the image itself, images of one chain share a disk identity, so Windows can bind a folder another worktree of the chain left mounted to the new volume too. The fork removes such folders' mount points once it has attached the image, as `init` does. Any other folder the volume shows refuses with `mount-mismatch`: Atomic tries to undo only what this attach added, and leaves that folder as it is.

If the attach fails, the image stays at the image path and Atomic writes no record of the worktree. The helper's own refusal shows only that this fork didn't attach the image, and so does Windows confirming, after a refused check, that the image was detached when the fork rolled back its attach: check that nothing else holds it before you delete it and fork again, or fork to another image path. After any other failure the image may be attached by this fork too: make sure nothing holds it first, then delete it and fork again.

Once the image is attached, Atomic's record of the worktree is the one `host init` writes on that base: generation 0 of `--chain` (or a new chain ID), with nothing to stack on. So the worktree's next `host save` publishes generation 1 of the chain it names. That generation holds the forked files, with any edits since, as one diff against the base. A save refuses as usual if that chain already has a head.

For example, with the helper, its folders and the worktree's storage set by `ATOMIC_SNAPSHOTS_*` variables:

1. Fork the head of a template's chain into a slot:

   ```bash
   atomic snapshots host fork --from-chain TEMPLATE_CHAIN --from-storage TEMPLATE_URL --from-credential-file template-credential.json --into HELPER_SLOT_DIR/SLOT.root --expect record.json --expect-generation 0 --json
   ```

2. Save the slot's first turn as generation 1 of its own chain:

   ```bash
   atomic snapshots host save --worktree HELPER_SLOT_DIR/SLOT.root --chain CHAIN_ID --turn TURN_ID --head-must-be 0 --json
   ```

`--json` prints the chain the next save publishes to unless it names another, `generation` (`0`), `baseId`, `forkedFrom` (the chain, generation and snapshot ID forked), `imagePath`, `mountPoint`, and `ms`. `--head-must-be` and `--new-chain` name the next save, so `host fork` refuses them as usage mistakes: pass them to `host save`.

### Start, save, restore, and roll back with checks

`host init`, `host save`, `host restore`, and `host rollback` run the commands of the same name with the host options in the following table. Its Commands column also names the other host commands that take each option. The same commands without `host` refuse a host option with exit `2`, for example `Error: --head-must-be is a host option. Use "atomic snapshots host save …"`, before anything runs. Environment variables (`ATOMIC_SNAPSHOTS_*`) apply to both.

| Option | Commands | What it does |
| --- | --- | --- |
| `--head-must-be N` | `init`, `save`, `restore`, `rollback` | Refuses with `chain-conflict` unless the stored head is generation `N` (`0` means no head), before anything is mounted, checkpointed, or written. A save then publishes `N + 1` or nothing. `init` accepts only `0`: any other value is a usage mistake (exit `2`). |
| `--skip-unacknowledged` | `restore` | With `--head-must-be`, lets `--generation OLDER` replace that head: its files become the next generation. Without it, restore refuses. Without `--head-must-be`, `host restore --generation OLDER` publishes it as the next generation anyway, as `rollback` does; a person's `atomic snapshots restore` refuses an older generation. |
| `--expect FILE_OR_JSON` | `init`, `fork`, `restore`, `rollback` | The record the helper checks before it attaches. With a mount helper it must be JSON. The helper's `attach` carries the record, the generation, and the chain. |
| `--expect-generation N` | `init`, `fork`, `restore`, `rollback` | The generation the record names. For `restore` and `rollback`, any other generation than the one about to be mounted refuses with `chain-conflict` before anything is mounted. For `rollback`, `--expect-generation` is the generation it rolls back to (`--generation` or `--snapshot`), not the one it publishes. `init` and `fork` accept only `0`: any other value is a usage mistake (exit `2`). |
| `--expect-base BASE_ID --expect-raw-sha256 HEX [--expect-compact-sha256 HEX]` | `init`, `fork`, `restore`, `rollback` | Refuses with `wrong-base` before any image is made unless the base (for `fork`, `restore` and `rollback`, the base of the generation forked or restored) is exactly this one. |
| `--turn TURN_ID`, `--helper-base-id HELPER_BASE_ID` | `save` | Go into the helper's `checkpoint`: your host's ID for the turn, and the base ID the helper knows the worktree's base by. |
| `--scan-secrets-file PATH` | `save`, `publish` | Refuses with `secret-in-diff` before any upload when a listed value appears, in any of the encodings in [Scan a save for secrets](#scan-a-save-for-secrets): for `save`, in a changed part of the disk image; for `publish`, anywhere in the base image. It doesn't scan a sleep save's memory image. See [Scan a save for secrets](#scan-a-save-for-secrets) and [Scan a base for secrets](#scan-a-base-for-secrets). |
| `--attach-disk` | `restore` | With a mount helper: builds the disk `--image` names and has the helper attach it to a virtual machine instead of mounting a slot. See [Attach a virtual machine's disk](#attach-a-virtual-machines-disk). |
| `--encryption-key-file PATH` | `init`, `save`, `restore`, `rollback`, and `publish`, `fetch`, `ensure`, `seed`, `fork` | Encrypts and decrypts with the 32-byte key in `PATH` (client-side `aes-256-gcm`). See [Pass encryption keys in files](#pass-encryption-keys-in-files). |
| `--base-encryption-key-file PATH` | the same, with `--base-storage` | Encrypts and decrypts the base store's prepared bases with the base store's own 32-byte key in `PATH`; without it they use the `--encryption-key-file` key. See [Pass encryption keys in files](#pass-encryption-keys-in-files). |
| `--sleep`, `--memory-encryption-key-file PATH`, `--memory-snapshot ID` | `save` (Linux, with a mount helper) | For a virtual machine that goes to sleep: also saves the memory files the helper's checkpoint hands over, as the memory image of the generation the save publishes. See [Save and restore a memory image](#save-and-restore-a-memory-image). |
| `--memory-into DIR`, `--memory-encryption-key-file PATH`, `--memory-snapshot ID` | `restore` (Linux) | Writes the memory image the restored generation names into the new folder `DIR` before the restore touches the disk. See [Save and restore a memory image](#save-and-restore-a-memory-image). |
| `--json-events` | `save` | Prints one `{"type":"event","event":"checkpoint-captured",...}` line once the copy being saved exists, then one `{"type":"result",...}` line, which is always the last. |
| `--mount-helper-image-dir DIR`, `--mount-helper-slot-dir DIR` | `init`, `save`, `restore`, `rollback`, `fork`; `--mount-helper-image-dir` also `checkpoint` and `detach` | The helper's folders. See [Mount helper slots](#mount-helper-slots). |

`host restore` restores into an existing chain only. To start a new chain from a stored generation, run `atomic snapshots fork --from-chain CHAIN_ID`.

A host re-restoring the head into a worktree it already holds passes `--force` (`force: true` in the SDK). Atomic can't confirm that worktree's files when a mount helper mounted it (see [Mount helper slots](#mount-helper-slots)), or when an SDK `mountController` did and Atomic has no record of its files or detached content digest, so without `--force` the restore refuses with `chain-conflict` and keeps what the worktree holds: a helper's slot is left as it is, and a worktree your controller reports detached is mounted again first, so a save or `fork --new-chain` can keep its changes. For a worktree an SDK `mountController` mounts, Atomic records the list of its files from the mounted worktree right after the mount and after each save (leaving it out when any file changed close to that moment; a file written while the system clock was set back, and then forward again, can look older than the save, whereas Atomic's own mount on macOS and Windows reads the list from the saved image instead), and a restore without `--force` goes ahead only when the controller's `imageDigest` also shows the detached image untouched (see [SDK options and behaviors](/worktree-snapshots/reference#sdk-options-and-behaviors)). A session opening there keeps the worktree as it is.

A usage mistake exits `2`. With `--json-events` alone it prints one line on stderr, with `--json` alone a JSON error on stdout, and with both one `{"type":"result","error":{"code":"usage",...}}` line on stdout.

A failure exits `1`. With `--json`, or in the `--json-events` result line, the command prints the error as JSON, always with `code`, `message`, and `retryable`. Most commands print `{"error": ERROR}`. `save` prints its report instead, with `"saved": false` and the same error object under `"error"`, and so do `restore` and `rollback` when they report their outcome (`"status": "conversation-only"`). When the mount helper refuses the request, the error also has `helperCode`, the helper's own code, beside `code`, Atomic's code for it. Atomic's code is `io` for a helper code it doesn't know. For example, `host save --json` prints this for a helper that refuses its checkpoint with `save-too-large`:

```json
{
  "saved": false,
  "omitted": [],
  "error": {
    "code": "io",
    "message": "The save is over the document's 2 GiB limit.",
    "retryable": false,
    "helperCode": "save-too-large"
  },
  "ms": 122
}
```

In text mode, without `--json` or `--json-events`, the command prints only Atomic's code and the helper's message. See [`SnapshotError` codes](/worktree-snapshots/reference#errors).

### Scan a save for secrets

`--scan-secrets-file PATH` names a file holding `{"values": ["..."]}`. On Linux and macOS it must be a regular file with mode `0600`, owned by you, and not a link. On Windows, Atomic checks only that it is a regular file, not its permissions, its owner, or whether it is a link. Each value must be valid Unicode text, with no half of a surrogate pair (as `\ud800` alone in JSON), and at least 8 bytes in every form the scan looks for, since a shorter one would match ordinary data. Text outside ASCII can be shorter in UTF-16 than in UTF-8: three Chinese characters are 9 bytes in UTF-8 but 6 in UTF-16, and refuse. Otherwise the save refuses with `invalid-setting` before anything is paused. List whole credentials: long, random values (16 bytes or more) rarely appear in ordinary data, while an 8-byte value's base64 forms are only 8 characters long.

The scan looks for each value as:

- text in UTF-8, UTF-16LE (how Windows stores most text) or UTF-16BE;
- hex of its UTF-8 bytes, in lower or upper case;
- base64 or base64url of its UTF-8, UTF-16LE or UTF-16BE bytes, as in HTTP Basic authentication, Docker and Kubernetes secrets, or JWTs.

It finds base64 text whatever the value's byte offset in the encoded data, as long as the text isn't broken across lines (as in PEM or email). In base64, the first and last groups of four characters can also encode the bytes next to the value, so the scan matches the characters between them, and counts a match when it, or the four characters on either side of it, overlaps a byte the save would upload. Any other form of a value, such as URL-encoding, needs its own entry in the list. One pass over each part of the image the save would upload, on one thread fewer than the machine's cores (at most 8, at least 1), looks for every form of every value at once. Each of those threads asks the operating system for below-normal priority, so the scan gives way to other work; if the operating system refuses, the thread runs at the priority it already had. The changed data is read once however many values you list. Building the matcher, and going through the matches it finds, still take longer as the list grows.

When a listed value appears in a part of the image the save would upload (what changed, plus the unchanged bytes between nearby changes when the save merges them to fit one generation's record), the save refuses with `secret-in-diff`, uploads nothing, and leaves the head where it was. The message names the value's position in the list, the encoding it was found in, and its byte offset, never the value.

Deleting the file that holds the value doesn't clear it: the file's bytes stay in the image's free space, where the next save finds them again. Overwrite the value in place, or trim the worktree's free space (for example `fstrim` on its mount), then save again with the same scan.

A save with `--scan-secrets-file` that would also upload a new base refuses with `invalid-setting`, because the scan reads only what changed against the base. Publish the base first with `host publish --scan-secrets-file`, which scans the whole base (see [Scan a base for secrets](#scan-a-base-for-secrets)), then save with `--base BASE_ID`. `atomic snapshots base create` also publishes a base, but it doesn't scan it, and a later scanned save reads only what changed against that base, so use it only for a base you already know holds no secret.

The scan reads the disk only. A sleep save (`--sleep`, see [Save and restore a memory image](#save-and-restore-a-memory-image)) also uploads the machine's memory, which Atomic doesn't scan and which can hold any of the listed values, since a running program may have them in memory. Atomic stores the memory image encrypted under its own key, so keep that key as safe as the values themselves.

### Scan a base for secrets

`host publish --scan-secrets-file PATH` takes the same file as a save, with the same rules (see [Scan a save for secrets](#scan-a-save-for-secrets)). Atomic reads the file first, before the store or the helper is asked anything: a file it can't open, or one that breaks those rules, refuses with `invalid-setting`, and one whose read fails stops the publish too. A relative path is read from the folder you run the command in.

Before anything is stored, Atomic reads every byte of the image through the helper's descriptor, holes included, and looks for each value in every form a save's scan looks for (see [Scan a save for secrets](#scan-a-save-for-secrets)). When a listed value appears anywhere in the image, the publish refuses with `secret-in-diff`: nothing is uploaded, and no base record is written or answered, even for bytes published before without a scan. The message names the value's position in the list, the encoding it was found in, and its byte offset, never the value.

List every credential the machine that built the image handled, for example the token it cloned with. To fix a refusal, overwrite the value in the machine that built the image, or trim its free space (for example `fstrim -a`), then take a new checkpoint and publish it with the same scan.

### Attach a virtual machine's disk

If your host runs worktrees in virtual machines, restore a generation into a virtual machine's disk image, which the mount helper attaches to the machine, instead of into a slot's folder. You need a mount helper that answers `attach-disk`, its images and slots folders, and the signed record it checks for the generation.

1. Restore the generation into the disk image and have the helper attach it:

   ```bash
   atomic snapshots host restore --attach-disk --chain CHAIN_ID --image HELPER_IMAGE_DIR/IMAGE_ID.img --expect RECORD_FILE --expect-generation GENERATION --json
   ```

   Confirm that the output has `attachedDisk.resumesFromMemory` and `"status": "restored"`, or `"status": "current"` when the image already held that generation.

Replace `IMAGE_ID` with the name your helper gave the virtual machine's disk image. The other placeholders are as in [Run the host steps from the CLI](#run-the-host-steps-from-the-cli).

What the restore does:

- Atomic builds the image as for a slot: from the generation's base and its changes, with the same `--expect`, `--expect-generation`, `--head-must-be`, and `--expect-base` checks, and the same refusals and exit codes. Then it asks the helper to attach the image as the virtual machine's disk: `attach-disk` with the image ID, the generation, and the record, and no slot. Atomic mounts nothing on the host and makes no folder.
- `--attach-disk` needs a mount helper, `--image` in its images folder, and `--expect`; `--into` is a usage error.
- Atomic keeps its record of the disk (its chain and generation) as the helper slot named by the image ID, without making or reading that slot's folder, so it needs `--mount-helper-slot-dir`. Atomic reads the settings once, where the command runs, and never from that slot's folder, so the helper it checks before anything happens is the one it asks to attach the disk.
- To save the disk later, run `atomic snapshots host save --worktree HELPER_SLOT_DIR/IMAGE_ID.root --image HELPER_IMAGE_DIR/IMAGE_ID.img`.
- Atomic never detaches a virtual machine's disk on the way to a restore, or after the helper refuses to attach one. If the helper still holds a disk under that image ID, such as the disk kept after a failed sleep, `attach-disk` refuses (`busy`, with `helperCode` `attached`), and the restore puts the previous image file back. Whether to boot that disk or to detach it first and restore is your host's decision: detach it with `atomic snapshots host detach --image HELPER_IMAGE_DIR/IMAGE_ID.img`.
- When Atomic can't tell whether the helper attached the image, it detaches, replaces, and deletes nothing. That happens when the helper's answer to `attach-disk` was lost or isn't one Atomic can read, or when an earlier restore into that disk was interrupted after it placed the image.
  - The restore keeps the restored image at `HELPER_IMAGE_DIR/IMAGE_ID.img`, your previous image beside it, and its record of the restore, and the error names them. A memory folder the restore wrote with `--memory-into` stays as well, since the helper may start the machine from it, and the error names it too.
  - A retry refuses with `chain-conflict`, even with `--force`. So does a restore into the slot `HELPER_SLOT_DIR/IMAGE_ID.root`, which would detach the disk by name.
  - Ask the helper whether it holds the disk. If it does, the machine can use it as it is.
  - To restore again, first detach the disk through the helper the restore that placed it went through. The restore's record names that helper, and the error gives the command with its socket and images folder: `atomic snapshots host detach --image HELPER_IMAGE_DIR/IMAGE_ID.img --mount-helper PATH --mount-helper-image-dir HELPER_IMAGE_DIR`. Run it where `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` is unset or includes `flags`, so its flags choose the helper, and go on only once that helper reports the image detached or not attached. Another helper's "not attached" says nothing about this disk. When the record doesn't name the helper, the error gives no ready-made command: find that helper and name it yourself.
  - Then move the images and the memory folder out of the way to keep them, or give the next restore a new `--memory-into` folder, and delete the record the error names. The next restore builds the generation from storage.
- The report (`--json`) carries `attachedDisk: { resumesFromMemory }`: whether the helper also verified a memory snapshot of the virtual machine, so it resumes its running programs rather than booting the disk. The helper's attachment token stays in Atomic's private record of the disk, never in the report (see [Detach an image](#detach-an-image)).
- When Atomic can't keep the attachment token, it detaches the disk again with that token, even when the restore was stopped, and leaves no copy of the token behind. Once the helper reports the disk detached or not attached, the restore puts the previous image back, as after a refusal. If that detach fails too, the restore keeps everything, as when Atomic can't tell whether the helper attached the disk.
- With `--memory-into`, Atomic writes the memory image the generation names before it builds the disk. `attach-disk` names only the disk, its generation, and the record, not that image, so `resumesFromMemory` doesn't confirm that the helper found the image Atomic wrote: give `--memory-into` the folder your helper starts the machine from. See [Save and restore a memory image](#save-and-restore-a-memory-image).

### Pass encryption keys in files

`--encryption-key-file PATH` names a file holding the storage key: the 32-byte client-side encryption key, base64 or hex encoded. With a separate base store (`--base-storage`), `--base-encryption-key-file PATH` names the file holding the base store's own key, which its prepared bases are encrypted with; without it they use the `--encryption-key-file` key. Pass them to every host command that reads or writes that storage. The base store must be another store than `--storage`: one store's objects are all under one key, so `--base-encryption-key-file` with `--base-storage` naming the storage itself, in any spelling of its URL (such as `az://ACCOUNT/CONTAINER` and `https://ACCOUNT.blob.core.windows.net/CONTAINER`), refuses with `invalid-setting`. With `file://` stores, both folders must already exist, since a folder that isn't there can't be told apart from the other; the base store opens only when its folder is another folder than the storage's, after following links and bind mounts, and from then on writes only into the folder it checked: if a link in its path is pointed elsewhere it keeps using that folder, and if that folder is removed, replaced or turned into a link its next operation is refused. While a store is open on a folder under one key, a store under another key can't use that folder in the same program, and an object another key wrote is never overwritten, in any program: each key stores a chunk under a name of its own, and a write that finds another key's object under its name refuses with `invalid-setting`, naming both key IDs, and leaves it as it is. Create both folders first, for example `mkdir -p -m 700 /srv/snapshots /srv/snapshot-bases` for `--storage file:///srv/snapshots --base-storage file:///srv/snapshot-bases`. Each flag takes the path of the file, never the key. On Linux and macOS each file must be a regular file you own with mode `0600`, not a link; on Windows it must be a regular file, and a link to one is followed. Anything else refuses with `invalid-setting` before anything is read or written, naming the flag, and the message never shows a key. Atomic checks the mode and owner, not ACLs: on macOS an ACL can still let others read a `0600` file, so check with `ls -le FILE` and remove any with `chmod -N FILE`.

A host can write the keys to a private folder for one command and delete them afterwards:

1. Read the keys, base64 encoded, into shell variables of your shell, so they stay out of its history (don't export them). Each `read` waits for you to paste a key and press Enter:

   ```bash
   read -rs STORAGE_KEY_BASE64
   read -rs BASE_KEY_BASE64
   ```

2. Write each key to a file only you can read:

   ```bash
   umask 077
   KEY_DIR="$(mktemp -d)"
   printf '%s' "$STORAGE_KEY_BASE64" > "$KEY_DIR/storage.key"
   printf '%s' "$BASE_KEY_BASE64" > "$KEY_DIR/base.key"
   ls -l "$KEY_DIR"
   ```

   Confirm that `ls -l` shows `-rw-------` for both files.

3. Run the host command with them:

   ```bash
   atomic snapshots host restore --chain CHAIN_ID --into HELPER_SLOT_DIR/SLOT.root --base-storage BASE_URL --encryption-key-file "$KEY_DIR/storage.key" --base-encryption-key-file "$KEY_DIR/base.key" --json
   ```

4. Delete the folder:

   ```bash
   rm -rf "$KEY_DIR"
   ```

Replace `BASE_URL` with the base store's URL, and `CHAIN_ID`, `HELPER_SLOT_DIR` and `SLOT` as in the steps above. On Linux, prefer a folder on a `tmpfs` file system, such as one under `/run/user/$(id -u)`, so the keys never reach a disk.

Pass keys one way only: a command given either flag and `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` refuses with `invalid-setting`, naming both. `--base-encryption-key-file` without `--base-storage` refuses too, because prepared bases are then in the storage, under its key. Through the SDK, `encryption.keyFile` and `baseEncryption` follow the same rules.

A base key that isn't the one the base store's bases were written with refuses with `invalid-setting`, naming both key IDs and `--base-encryption-key-file`. Leaving out `--base-encryption-key-file` for a base store that has a key of its own also refuses with `invalid-setting` naming that flag, since the base store then uses the `--encryption-key-file` key, or no key when the storage isn't encrypted. A restore that downloads the base refuses before anything is mounted.

### Save and restore a memory image

If your host runs worktrees in virtual machines, save a machine's memory with its disk as the machine goes to sleep, so the wake resumes its running programs. You need a Linux host, a mount helper that answers a sleep checkpoint, and a file holding the memory image's own key (see [Pass encryption keys in files](#pass-encryption-keys-in-files)). Without memory images, a wake boots the disk.

Only a save gives a generation an attestation or a memory image. A generation that a rollback, a fork of a stored generation (`fork --from-chain`), or `host restore --generation OLDER` publishes names the same disk layers as the generation it came from, but carries no attestation and no memory image. A save, including the one `fork --new-chain` makes of a worktree's current files, has an attestation only when it is recorded through a `checkpoint` (the mount helper's, or an SDK mount controller's), and only `host save --sleep` saves a memory image.

1. As the machine goes to sleep, save the generation with `--sleep`:

   ```bash
   atomic snapshots host save --worktree HELPER_SLOT_DIR/SLOT.root --turn TURN_ID --head-must-be GENERATION --sleep --memory-encryption-key-file MEMORY_KEY_FILE --memory-snapshot MEMORY_ID --json
   ```

   Confirm that the output has `"saved": true` and `memory.snapshotId` equal to `MEMORY_ID`. Keep the output's `generation` (`SAVED_GENERATION` below) with `memory.snapshotId` and `memory.keyId`.

2. At the wake, restore that generation against your host's signed record of it, and write its memory image into a new folder:

   ```bash
   atomic snapshots host restore --chain CHAIN_ID --into HELPER_SLOT_DIR/SLOT.root --expect SAVED_RECORD_FILE --expect-generation SAVED_GENERATION --memory-into MEMORY_DIR --memory-encryption-key-file MEMORY_KEY_FILE --memory-snapshot MEMORY_ID --json
   ```

   Confirm that the output has `"status": "restored"`, or `"status": "current"` when the slot already held that generation, with the same `memory.snapshotId`, and that `MEMORY_DIR` holds `memory-ranges`, `state.json`, and `config.json`.

   If your mount helper attaches the disk to the virtual machine instead of mounting a slot (see [Attach a virtual machine's disk](#attach-a-virtual-machines-disk)), wake it with `--attach-disk` and `--image` instead of `--into`:

   ```bash
   atomic snapshots host restore --chain CHAIN_ID --attach-disk --image HELPER_IMAGE_DIR/IMAGE_ID.img --expect SAVED_RECORD_FILE --expect-generation SAVED_GENERATION --memory-into HELPER_IMAGE_DIR/IMAGE_ID.memory --memory-encryption-key-file MEMORY_KEY_FILE --memory-snapshot MEMORY_ID --json
   ```

   Atomic writes the memory image before it builds the disk. Confirm that the output has `"status": "restored"` or `"status": "current"`, the same `memory.snapshotId`, and `attachedDisk.resumesFromMemory` set to `true`. `IMAGE_ID` is the name your helper gave the virtual machine's disk image.

   `attach-disk` doesn't name the memory image Atomic wrote, so `resumesFromMemory` says only that the helper found a memory snapshot, not that it's this one. What ties them together is the folder: write the image into the folder your helper starts the machine from. `--memory-into` refuses a folder that exists, so an older image left in that folder makes the restore refuse rather than stay in place.

Replace the following:

- `GENERATION`: the chain head your host last saw, before the save.
- `SAVED_GENERATION`: the `generation` the save in step 1 reported, one more than `GENERATION`.
- `SAVED_RECORD_FILE`: a file holding the signed record your helper checks for `SAVED_GENERATION`.
- `MEMORY_KEY_FILE`: the file holding the memory image's key.
- `MEMORY_ID`: the image's ID, `mem-` and 32 lowercase hexadecimal digits. Leave `--memory-snapshot` out of the save to get a random one.
- `MEMORY_DIR`: a folder that doesn't exist yet, in a folder that does. For a mount helper that starts the machine from `HELPER_IMAGE_DIR/IMAGE_ID.memory/`, use that folder.
- The other placeholders: as in [Run the host steps from the CLI](#run-the-host-steps-from-the-cli).

**What a sleep save checks:**

- `--sleep` asks the mount helper's checkpoint for the machine's memory (`"sleep": true`). It needs a mount helper, and Atomic saves memory images on Linux only.
- The helper's answer must carry exactly three memory files after the disk's copy, as read-only descriptors: `memory-ranges`, `state.json`, and `config.json`. Atomic refuses an answer with more descriptors than that and closes every descriptor. When the answer names its copy's handle, Atomic also asks the helper to release that copy.
- The attestation in the answer must mark the checkpoint as the machine's last before it sleeps (`terminal: true` in its payload), so Atomic saves only that checkpoint's memory. It must also give each file's length (`memory`, `state`, and `config`, each `{ digest, bytes }`). Atomic reads the mark and the lengths from the attestation's payload, doesn't check its signature, and stores the attestation unchanged with the generation.
- Before it reads a memory file, Atomic checks that the file is a regular file, has the length the attestation gives, and is on `tmpfs`, ext4, or XFS. Those file systems report which parts of a file hold data, so Atomic reads a memory file only where it holds data, and never its holes. It reads each file only through its descriptor, with positioned reads, and never by path. Anything else refuses with `io`, and the save publishes nothing.
- Atomic uploads the image after the diff and before any disk object of the save. If the upload fails, the save fails and publishes nothing. A save with a memory image always publishes a new generation, even when the worktree didn't change.
- `--scan-secrets-file` scans the disk only: Atomic doesn't scan the memory image, and a running machine's memory can hold any value the list names (see [Scan a save for secrets](#scan-a-save-for-secrets)).
- The report (`--json`, and the result line with `--json-events`) carries `memory: { snapshotId, keyId, storedBytes, files: [{ name, bytes }] }`, and the generation's manifest names the image (`memory: { snapshotId, keyId }`). `keyId` identifies the key; Atomic never prints the key itself.

**What a restore with `--memory-into` checks:**

- The restore reads the image the restored generation names and checks every object of it before it touches the disk. Atomic restores memory images on Linux only.
- The folder `MEMORY_DIR` goes in must exist and be one no other account can change or swap out, checked as the snapshot state folders are. Otherwise the restore refuses with `state-folder-not-private`.
- The restore makes `MEMORY_DIR` with mode `0700`, and refuses one that exists. It creates each file through the folder it made, never through its path, with mode `0600`, at its exact length, and with its holes left as holes. If `MEMORY_DIR` names another folder by the end, the restore removes what it wrote and refuses with `io`.
- The restore refuses, and changes nothing on the disk, in these cases:
  - `memory-missing`: the generation names no memory image, or another one than `--memory-snapshot`, or the image was dropped.
  - `invalid-setting`: the key isn't the one the generation names for the image. The message names both key IDs.
  - `corrupt`: an object is missing or altered, was moved from another name, or was saved with another generation than the one restored.

  Restore again without the memory options to boot the disk alone.
- If the restore moves on to a newer generation because the objects of the one it started with were removed, it keeps the memory it already wrote only for the same image, under the same key, for the same chain, generation, and disk snapshot. Otherwise it removes that memory and writes the image the newer generation names.
- If the restore of the disk fails after the memory image was written, the restore removes the memory folder, but only while its path still names the folder the restore made.
- A rollback or fork makes a generation that names no memory image: an image belongs to the generation it was saved with.

**The key:** `--memory-encryption-key-file` holds the image's own 32-byte key, and Atomic reads it like the other key files (see [Pass encryption keys in files](#pass-encryption-keys-in-files)). It can't be the storage's key, and a command refuses it next to `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`. Atomic encrypts each object with AES-256-GCM under a key derived from it with HKDF-SHA256 (label "atomic memory image contents v1"), with a fresh random nonce. The object's authenticated data binds the key ID (label "atomic memory image key id v1", 8 bytes), the object's full name, and the SHA-256 of its contents, so no one can read an object under another key or move it to another name. Only the image's encrypted manifest keeps the SHA-256 of its contents.

**In storage:** an image is `memory/MEMORY_ID/manifest.json` and `memory/MEMORY_ID/chunks/000000`, `000001`, and so on, next to the disk chain. The chunks hold each file's data, compressed and encrypted, 8 MiB each before compression. A save writes nothing else, an image shares nothing with another image or with the disk chain, and `atomic snapshots cleanup` never reads or deletes it. To drop an image, delete every object whose name starts with `memory/MEMORY_ID/` (with the slash): that removes all of it and nothing else. Removing a chain doesn't remove its generations' memory images either: delete their prefixes the same way.

What these rules guarantee:

- A memory image's bytes come only from the descriptors of the helper's last checkpoint before the machine sleeps.
- A memory image's objects can be read only with the key it was saved with.
- Deleting `memory/MEMORY_ID/` removes every object of that image and no object of any other image or of the disk chain.
- A restore writes a memory image only for the generation it restores, only after every object of it checked out, and before anything of the disk changes.
- A save whose memory image can't be stored moves no chain head.

### Mount helper slots

`--mount-helper-image-dir DIR` and `--mount-helper-slot-dir DIR` (or `snapshots.mountHelperImageDir` and `snapshots.mountHelperSlotDir`) name the helper's folders. With a mount helper:

- The worktree folder must be `HELPER_SLOT_DIR/SLOT.root`.
- The image must be in the helper's images folder: `--image HELPER_IMAGE_DIR/IMAGE_ID.img`, or `HELPER_IMAGE_DIR/SLOT.img` when you leave out `--image`.
- `init` and `restore` refuse any other folder or image with `invalid-setting` before an image is made, naming the folder or image.
- Atomic never creates, empties, lists, or resolves the slot's folder (the helper owns it), keeps no listing of its files, and keeps the worktree's local state under the slot's name.
- `save` refuses a worktree or image outside those folders before it writes anything. On Linux and macOS it reads the helper's checkpoint only through the descriptor the helper sends; an answer with only a path is given back and refused with `io`.
- `head` never says a slot's worktree is saved, because Atomic keeps no record of a slot's files. When the slot's local state names the stored head, or the slot has no local state, it prints `head: unknown` with the stored head and exits `1` (`saved: false` with an `unverified` omission in the SDK). When the local state names an earlier generation than the stored head, it prints `head: unsaved (chain CHAIN_ID, store head gen N)` and exits `1`.
- A restore or rollback into a slot this machine set a worktree up in refuses with `chain-conflict` and touches nothing, not even the helper. That includes a slot whose first restore stopped after it placed its image, before it recorded the worktree: Atomic keeps no record of a slot's files, and the helper may keep them in a copy, so it can't tell whether the worktree there has unsaved edits. Save first to keep them, or pass `--force` to restore over them. A session opening in such a slot keeps the worktree as it is and asks the helper for nothing.
- A restore builds the image again from storage unless the image file in the images folder holds the head itself, as it does right after a restore. A helper may attach a copy of the image, and saves read that copy, so after a save the file can still hold an older generation.

### Settings and exit codes

Set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` so host commands ignore project and global `settings.json` files and read only environment variables and flags; every command's flags apply under it. Exit codes are those of `atomic snapshots`: `0` done, `1` failed, `2` usage mistake, and `143` (`SIGTERM`) or `130` (`SIGINT`) when stopped. A stop takes effect when the running step ends; a second signal stops it within seconds, without releasing the helper's copy (see the [CLI reference](/reference/cli#snapshots-commands)).

## Host commands and SDK functions

The following table maps each host command to the TypeScript SDK function that does the same, where there is one; rows marked None (CLI) run only from the CLI. The SDK options are in the [Worktree snapshots reference](/worktree-snapshots/reference#standalone-sdk-functions):

| Operation | CLI (`atomic snapshots ...`) | TypeScript SDK (`@bastani/atomic`) | RPC command |
| --- | --- | --- | --- |
| Cache or verify a base image | `host ensure\|seed\|verify [--all]` | None (CLI) | None (CLI) |
| Detach one image through the mount helper | `host detach --image PATH --mount-helper PATH` | None (CLI) | None (CLI) |
| Start a worktree from a stored generation of another chain, publishing nothing | `host fork --from-chain CHAIN_ID --from-storage URL --into DIR` | None (CLI) | None (CLI) |
| Keep, publish, or release a mount helper's copy of a base | `host checkpoint\|publish\|release` | None (CLI) | None (CLI) |
| Fetch the base a host expects | `host fetch BASE_ID --expect-raw-sha256 HEX --output PATH` | None (CLI) | None (CLI) |
| Save or restore a virtual machine's memory with a generation | `host save --sleep`, `host restore --memory-into DIR` | None (CLI) | None (CLI) |
| Start, save, restore, or roll back with host checks | `host init\|save\|restore\|rollback` | `initSnapshotWorktree`, `restoreSnapshot`, and `rollbackSnapshot` with `expect`, `expectGeneration`, `headMustBe`, and `expectBase`; `saveSnapshot` with `headMustBe`, `scanSecretsFile`, and `onEvent` | None (CLI) |

## Run the host steps from the SDK

A pool host that runs worktree images through its own root mount helper builds bases on one machine, wakes and saves worktrees on others, and expects each step to touch only what it names. The SDK has no functions for the host base steps that go through the helper: keeping, publishing, and releasing the helper's copy of a base, and fetching an expected base to a path you name. Run those with the [host commands](#host-commands) (`atomic snapshots host checkpoint`, `publish`, `release`, and `fetch`). `prepareSnapshotBase` still builds, publishes, and caches a repository base from the SDK when no helper's copy is involved. The following example starts after `host fetch` wrote the base the host expects, and runs the worktree steps with the same settings a host passes to the CLI as flags or environment variables:

```typescript
import {
  initSnapshotWorktree,
  saveSnapshot,
  restoreSnapshot,
  isSnapshotError,
} from "@bastani/atomic";

const snapshots = {
  on: true,
  storage: "az://ACCOUNT_NAME/snapshots/doc-42",
  credentialFile: "/run/pool/store.json",
  baseStorage: "az://ACCOUNT_NAME/snapshots/_bases",
  baseCredentialFile: "/run/pool/bases.json",
  mountHelper: "/run/pool/helper.sock",
  mountHelperImageDir: "/srv/pool/images",
  mountHelperSlotDir: "/srv/pool/slots",
  chain: "doc-42",
};

// The base `atomic snapshots host publish` printed and `atomic snapshots host fetch` wrote on this machine.
const expectBase = { baseId: "BASE_ID", rawSha256: "RAW_SHA256", compactSha256: "COMPACT_SHA256" };

// 1. Start generation 0 in a slot against the host's signed record.
await initSnapshotWorktree({
  cwd: "/srv/pool/slots/planner-1.root",
  baseId: expectBase.baseId,
  expect: SIGNED_RECORD,
  expectGeneration: 0,
  headMustBe: 0,
  expectBase,
  snapshots,
});

// 2. After a turn: save generation 1 only, refuse if a launch credential is in the changed data.
const saved = await saveSnapshot({
  cwd: "/srv/pool/slots/planner-1.root",
  turn: "TURN_ID",
  helperBaseId: "HELPER_BASE_ID",
  headMustBe: 0,
  scanSecretsFile: "/run/pool/scan.json",
  onEvent: (event) => console.log(event.type, event.generation),
  snapshots,
});
if (!saved.saved) console.error(saved.error.code); // for example "secret-in-diff" or "chain-conflict"

// Later, on another machine: wake generation 1 into another slot.
try {
  await restoreSnapshot({
    cwd: "/srv/pool/slots/planner-2.root",
    generation: 1,
    expect: SIGNED_RECORD_OF_GENERATION_1,
    expectGeneration: 1,
    headMustBe: 1,
    expectBase,
    snapshots,
  });
} catch (error) {
  if (isSnapshotError(error) && error.code === "chain-conflict") console.error(error.headGeneration);
  else throw error;
}
```

Replace the following:

- `ACCOUNT_NAME`: your storage account name.
- `BASE_ID`, `RAW_SHA256`, and `COMPACT_SHA256`: the base ID and SHA-256s that `host publish` printed.
- `SIGNED_RECORD` and `SIGNED_RECORD_OF_GENERATION_1`: the signed records your host's helper checks before it attaches generation 0 and generation 1.
- `TURN_ID` and `HELPER_BASE_ID`: the host's ID for the turn and the base ID the helper adopted, which the helper signs into the checkpoint.

The CLI runs the same worktree steps with `atomic snapshots host init`, `host save`, and `host restore`.

## What a host keeps between sleep and wake

A host that stops a machine between turns can wake its worktree on another machine from storage, without anything the first machine kept locally. The new machine must run the same operating system and image format as the base (otherwise `restore` refuses with `os-mismatch`), be able to read the storage with its credentials, and have the encryption key when client-side encryption is on. With a mount helper, the host also passes the signed record the helper checks before it attaches (`--expect`). Keep the following:

| Keep | Why |
| --- | --- |
| Snapshot storage (`snapshots.storage`) | It holds each chain's head, its generations, and their changed chunks. |
| Base storage (`snapshots.baseStorage`, when it is separate) | It holds the bases that every generation applies on top of. |
| Each worktree's chain ID and the head generation your host last saw | A wake passes them as `--chain` and `--head-must-be`. |

You can drop the following; a wake rebuilds them:

| Drop | What a wake does instead |
| --- | --- |
| `snapshots.imageDir` (worktree images and their state folders) | `restore` builds the image again from storage. Edits made since the last save are lost. |
| `snapshots.baseCacheDir` | `restore` fetches the base again from base storage and checks it before use. |
| `snapshots.cacheDir` | `restore` reads the snapshot objects from storage again. |
| The mount helper's images and slots folders | `restore` writes a new image into the helper's images folder, and the helper attaches it in the slot. |

Wake with `atomic snapshots host restore --chain CHAIN_ID --into DIR --head-must-be GENERATION --json`, where `DIR` is the worktree folder (with a mount helper, `HELPER_SLOT_DIR/SLOT.root`) and `GENERATION` is the head generation your host last saw (`0` when the chain was never saved). What `restore` does depends on the stored head:

| Stored head | Without `--head-must-be` | With `--head-must-be 0` | With `--head-must-be GENERATION` (`1` or more) |
| --- | --- | --- | --- |
| No head | Refuses with `no-chain`: the chain named with `--chain` or `--into` has nothing to restore. | Prints `no snapshots found for chain CHAIN_ID` (`"status": "none"` with `--json`) and exits `0`. | Refuses with `chain-conflict` and `conflict: "head-missing"`. |
| A head at generation `GENERATION` | Restores it. | Refuses with `chain-conflict` and `conflict: "head-advanced"`. | Restores it. |
| A head at any other generation | Restores that head. | Refuses with `chain-conflict` and `conflict: "head-advanced"`. | Refuses with `chain-conflict` and `conflict: "head-advanced"`. |

A refusal happens before `restore` mounts or writes anything, and exits `1`. A `chain-conflict` refusal carries `expectedGeneration` (the `--head-must-be` value) and, when the chain has a head, `headGeneration` (that head's generation). The messages are:

- **No head:** ``Chain "CHAIN_ID" has no head, but this restore expected generation GENERATION (--head-must-be GENERATION); nothing was mounted or changed. Run `atomic snapshots list --chain CHAIN_ID` to see the chain.``
- **Another head:** the message starts `Chain "CHAIN_ID" head is at generation HEAD_GENERATION, but this restore expected generation GENERATION`, or `expected no head` with `--head-must-be 0`.

## Bring your own mount controller

Pass a `SnapshotMountController` as `snapshots.mountController` when your host attaches worktree images itself, from the same process as Atomic, instead of running a mount helper. Atomic then makes its mount calls through your controller instead of its built-in one (Linux `mount`, Windows `diskpart`, macOS `hdiutil`) or a mount helper. Leave `snapshots.mountHelper`, `snapshots.mountHelperImageDir`, and `snapshots.mountHelperSlotDir` unset: with them set, Atomic still names a worktree in the helper's slots folder by its slot.

A controller needs only `mount` and `unmount`. The following Linux example also implements `isMounted`, which a controller that detaches the worktree to save it should have: a save calls it before and after it detaches the worktree. It answers `false` only when `mountpoint` checked the folder and found no mount (exit code `32`) or the folder doesn't exist (Atomic calls it for a worktree folder before `initSnapshotWorktree` creates it). It throws when the check itself fails, so a failed check is never taken for an unmounted worktree.

Before you run the example, you need the following:

- A disk tool your host installs, that `sudo` runs without a password: `attach IMAGE FOLDER` attaches the image file and mounts its file system at the folder, and `detach IMAGE FOLDER [--force]` unmounts and detaches it, refusing while programs still use the folder unless it gets `--force`.
- A worktree at `/srv/pool/worktrees/doc-42` that `initSnapshotWorktree` set up with the same `snapshots` settings, including this `mountController`, so its image is mounted there.

The example saves that worktree:

```typescript
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { type SnapshotMountController, saveSnapshot } from "@bastani/atomic";

const run = promisify(execFile);
const diskTool = "/usr/local/sbin/pool-disk";
const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined);

const mountController: SnapshotMountController = {
  async mount({ imagePath, mountPoint }) {
    await run("sudo", [diskTool, "attach", imagePath, mountPoint]);
  },
  async unmount({ imagePath, mountPoint, force }) {
    await run("sudo", [diskTool, "detach", imagePath, mountPoint, ...(force ? ["--force"] : [])]);
  },
  async isMounted(mountPoint) {
    try {
      await run("mountpoint", ["--quiet", mountPoint]);
      return true;
    } catch (error) {
      if (codeOf(error) === 32) return false;
      const folderMissing = await stat(mountPoint).then(
        () => false,
        (statError: unknown) => codeOf(statError) === "ENOENT",
      );
      if (folderMissing) return false;
      throw error;
    }
  },
};

const report = await saveSnapshot({
  cwd: "/srv/pool/worktrees/doc-42",
  snapshots: { on: true, storage: "file:///srv/pool/snapshots", chain: "doc-42", mountController },
});
if (!report.saved) console.error(report.error.code);
```

Replace `/usr/local/sbin/pool-disk` with your disk tool's path. A save that succeeds returns `saved: true` and the generation it saved, and leaves the worktree mounted. When nothing changed since the last save, it reports `unchanged: true` and returns the existing generation.

With only `mount`, `unmount`, and `isMounted`, a save detaches the worktree while it reads the image, and turn-end saves stay off. To save after every turn, also implement `checkpoint`: it pauses writes, copies the image to a read-only copy, resumes writes, and returns the copy, so a save never detaches or pauses the worktree while it diffs and uploads. Add `release` to delete each copy once Atomic has read it; without it, Atomic closes the copy's descriptor and leaves the copy where it is. Every member and what Atomic passes it are in [In-process `SnapshotMountController`](/worktree-snapshots/reference#in-process-snapshotmountcontroller).
