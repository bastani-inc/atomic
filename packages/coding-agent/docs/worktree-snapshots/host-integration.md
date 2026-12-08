---
title: "Host integration for worktree snapshots"
sidebarTitle: "Host integration"
description: "The atomic snapshots host commands, the host SDK functions, what a host keeps between sleep and wake, and how to bring your own mount controller."
---

Use this page if you write a program that runs worktrees for other people, such as a pool host. This program builds bases, wakes worktrees on any machine, and saves them after each turn. It usually does this through its own privileged mount helper. To save and restore your own worktrees, use the commands in the [CLI reference](/reference/cli#snapshots-commands) instead. The mount helper's requests are in the [Worktree snapshots reference](/worktree-snapshots/reference#mount-controller-and-mount-helper-protocol).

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

   Confirm that the output has `"status": "restored"`. If this machine made a worktree in that slot before, the restore refuses with `chain-conflict` until you add `--force`. `--force` discards all that the slot still holds.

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
- `SCAN_FILE`: a file holding `{"values": ["..."]}`, the values that must never be uploaded in a disk image (mode `0600` on Linux and macOS). A sleep save's memory image is not scanned; see [Scan a save for secrets](#scan-a-save-for-secrets).

## Host commands

`atomic snapshots host --help` lists these commands; `atomic snapshots --help` does not. The following syntax covers every `atomic snapshots host` command:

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

The placeholders not named in the preceding steps mean the following:

- `HASH`: the environment hash (`--env-hash`) or blueprint hash (`--blueprint-hash`) recorded with a base.
- `COMMIT`: the commit the base was built from (`--head`).
- `COMPRESSION`: `zstd` (the default) or `none`.
- `FILE_OR_BASE_ID`: an image file to package as a base, or the ID of a base in storage.
- `FILE_OR_JSON`: a file holding the helper's record, or the record itself.
- `SNAPSHOT_ID`: the ID of one saved generation, as `atomic snapshots list --chain CHAIN_ID` shows it.
- `ID`: a memory image ID (`--memory-snapshot`), `mem-` and 32 lowercase hexadecimal digits.
- `N`: a generation number. `HEX`: a SHA-256 in hex. `PATH`, `DIR`, and `URL`: a file, a folder, and a storage URL.

Atomic reads a relative path in these options from the folder that you run the command in: `--expect`, `--scan-secrets-file`, `--encryption-key-file`, `--base-encryption-key-file`, `--mount-helper-image-dir`, and `--mount-helper-slot-dir`. It never reads them from the worktree, also with `--worktree`.

### Keep, publish, and release a built image

`host checkpoint --image HELPER_IMAGE_DIR/IMAGE_ID.img` has the helper copy an image it created and keep the copy. It prints the helper's `handle` and the next commands to run; with `--json`, it prints `handle`, `attestation`, and `position` as the helper sends them.

`host publish --handle HANDLE` publishes that copy as a prepared base. Atomic reads the copy only through the read-only descriptor the helper sends, never by a path. After Atomic stores the base, it prints the base ID, format, and stored size. With `--json`, it prints `{"base": {...}, "reused": BOOLEAN}`, where `base` has the base ID, `rawSha256`, and `compactSha256`.

When you publish the same bytes again, it reports `"reused": true`. When you publish a handle that the helper no longer keeps (it was released), it refuses with `not-mounted`. The message tells you to keep a new copy with `host checkpoint`. With `--scan-secrets-file`, it first reads the whole image for the listed values; see [Scan a base for secrets](#scan-a-base-for-secrets).

`host release --handle HANDLE` has the helper delete the copy. A handle the helper no longer knows counts as released (`"alreadyReleased": true`).

### Fetch a base for the helper

`host fetch BASE_ID --expect-raw-sha256 HEX --output PATH` writes a base read-only (`0444`) at `PATH` on Linux only. It enforces these integrity, cache, and folder-security rules:

- **Verification and idempotency:** Writes only when the base's record matches the exact ID and SHA-256s (`wrong-base` otherwise) and the downloaded image hashes to them. An exact read-only copy already at `PATH` (including one another concurrent `host fetch` placed there) is kept (`already in place base BASE_ID at PATH`; `alreadyPresent: true` in `--json`) without touching the cache. Anything else at `PATH` (another file, unreadable file, socket, or link) refuses with `path-collision`, and a non-directory or unreadable parent refuses with `invalid-setting`.
- **Atomic placement:** Verifies the copy in a private folder through one descriptor, then hard-links it into place. Resolves links in parent folders first, creates missing folders `0755` (minus umask), never overwrites an existing file, and never follows a link at `PATH`.
- **Base cache boundaries:** If one of these rules is not met, Atomic refuses with `invalid-setting` before download:
  - `PATH` must stay outside `snapshots.baseCacheDir`, directly or through a link.
  - When nothing exists at `PATH` yet, `snapshots.baseCacheDir` cannot be inside `PATH`.

  Atomic also refuses a `snapshots.baseCacheDir` with a dangling link on its path. It also refuses one with a link where Atomic makes its internal per-storage or `.tmp` folders.
- **Folder ownership and permissions:** Both `PATH`'s ancestor folders and `snapshots.baseCacheDir` (plus its ancestors and internal folders) are checked before download. These folders refuse with `invalid-setting`:
  - A folder in which a person other than you or root can rename files. This is a folder that a different user owns, or that is group/world-writable without the sticky bit. `/tmp` is fine.
  - A folder on an unsupported file system, which is a file system that is not in the list of supported Linux file systems that follows.

  When group or world write permission caused the refusal, Atomic prints the `chmod` fix. Internal per-storage and `.tmp` folders must not let a different account add files, with or without the sticky bit. Atomic makes them `0700` (minus umask), and refuses folders that a different account made.
- **Supported filesystems:** Runs on Linux only, and only on ext2, ext3, ext4, XFS, btrfs, or tmpfs for the output folder, `snapshots.baseCacheDir`, and every ancestor. Refuses macOS, Windows, overlayfs (such as a container root), and network file systems (NFS, SMB). On these, ACLs or lower layers can allow changes that the file mode bits do not show.

### Cache and check bases

`host ensure BASE_ID` downloads a base and caches it read-only (`0444`) in `snapshots.baseCacheDir`, scoped per storage URL. It checks the SHA-256 of every byte against `rawSha256` first (in parallel, one GiB per CPU core, when the base records segment hashes). `--verify-base` hashes a cached base again.

`host seed FILE_OR_BASE_ID` packages a local image file as a base, or ensures an existing base.

`host fetch` uses the same cache, and first checks that no one but you or root can change it: see [Fetch a base for the helper](#fetch-a-base-for-the-helper).

`host verify` checks the cached bases not checked in the last 24 hours and removes any that no longer match. It prints how many it checked and how many are not due yet; `--all` checks every cached base. A restore downloads and checks the base it needs by itself, so these commands are for warming a cache or an idle-time check.

### Detach an image

`host detach --image PATH` asks the mount helper to detach one image, for example after a host run was killed. The image must be in the helper's images folder. When the helper has nothing attached for the image, it exits `0` and `--json` reports `"alreadyDetached": true`, so running it again is safe. Without a mount helper it fails with `invalid-setting`.

A virtual machine's disk detaches only with its attachment token:

- **Where the token comes from:** a helper that gives attachment tokens answers each `attach-disk` with a new `attachment`. It refuses to detach that disk without it (`other-owner`).
- **Where Atomic keeps it:** in its private record of the disk, in its state folder (`snapshots.imageDir`, or `ATOMIC_SNAPSHOTS_IMAGE_DIR`), readable only by you. Atomic never prints it, in the report or in any message.
- **Detaching:** `host detach` sends the token for a disk a restore here attached, and deletes the record after the helper releases the disk.
  - It sends the token only to the helper that gave it, and only for that image. A detach through another helper fails with `invalid-setting` and names the right one. A record that names another image fails with `corrupt`. Neither sends anything.
  - While a restore of that disk is running, `host detach` fails with `busy` (retryable).
  - The token never appears in a message. When a detach that sent it fails, the error gives the codes of Atomic and of the helper. It does not give the words of the helper.
- **Without a record:** Atomic can have no record of the disk, for example because the answer of the helper to `attach-disk` was lost. Then the helper refuses the detach with `other-owner`, and Atomic says that it has no token to send. The helper then keeps the disk until it is detached with that token, or released on the helper itself.
- **Older helpers:** with a helper that gives no tokens, disks detach by image ID as before.

### Fork a stored generation into a new worktree

Use `host fork` when a worktree must start from a generation that a different chain saved, such as the chain of a template. After that, the worktree saves to a chain of its own. It changes no chain and writes to no store:

1. It reads the generation from `--from-storage` only: the head of `--from-chain`, or `--generation N` or `--snapshot SNAPSHOT_ID`. The worktree's own storage, credentials and keys never reach that store. Pass its credential file and its client-side encryption key file with `--from-credential-file` and `--from-encryption-key-file`.
2. It builds the image of the worktree from the base and the layers of that generation.
   - It reads the base from `--base-storage`, or from `--storage` without it. The base record must match.
   - The layers together must fit `snapshots.maxDiffBytes`. If not, it fails with `image-too-large`.
   - **New worktree only:** Refuses with `chain-conflict`, and changes nothing, in these cases:
     - An image already exists at the image path.
     - A local worktree or unfinished restore record exists.
     - Where Atomic mounts itself, something is mounted at the folder.

     Atomic never looks inside the slot of a helper. The `attach` of the helper refuses occupied slots.
   - **Missing stores and Windows cleanup:** Missing local `--from-storage` or base store folders refuse with `storage-not-found` (separate-key base stores pointing to `--storage` refuse with `invalid-setting`; see [Pass encryption keys in files](#pass-encryption-keys-in-files)). On Windows, where Atomic attaches itself, `fork` detaches all idle attached images of the same chain before it places its image. If it cannot, it refuses with `mount-mismatch`.
3. It attaches the image as a new worktree at generation `0`. `--expect` is the record of generation `0` the helper checks, and `--expect-generation` accepts only `0`. On Windows, where Atomic attaches itself, the images of one chain share a disk identity. As a result, after the attach, `fork` removes all mount points that a different worktree of the chain left. An unexpected folder on the volume refuses with `mount-mismatch`. Atomic then removes only what this attach added.

If the attach fails, the image stays at the image path and Atomic writes no record of the worktree. A helper refusal shows only that this fork did not attach the image. This is also true when Windows confirms a rollback detach after a failed check.

Before you delete the image and try again, make sure that nothing else holds it. Or fork to a different image path. After a different failure, the image can still be attached. Make sure that nothing holds it before you delete it and try again.

After the image attaches, Atomic writes the same worktree record as `host init`. This is generation `0` of `--chain` or of a new chain ID, with no layer to stack on. The next `host save` publishes generation `1` as one diff against the base. As usual, it refuses if that chain already has a head.

For example, with the helper, its folders and the worktree's storage set by `ATOMIC_SNAPSHOTS_*` variables:

1. Fork the head of a template's chain into a slot:

   ```bash
   atomic snapshots host fork --from-chain TEMPLATE_CHAIN --from-storage TEMPLATE_URL --from-credential-file template-credential.json --into HELPER_SLOT_DIR/SLOT.root --expect record.json --expect-generation 0 --json
   ```

2. Save the slot's first turn as generation 1 of its own chain:

   ```bash
   atomic snapshots host save --worktree HELPER_SLOT_DIR/SLOT.root --chain CHAIN_ID --turn TURN_ID --head-must-be 0 --json
   ```

`--json` prints these fields:

- The chain that the next save publishes to, unless that save names a different chain.
- `generation` (`0`), `baseId`, and `forkedFrom` (the chain, generation, and snapshot ID that it forked).
- `imagePath`, `mountPoint`, and `ms`.

`--head-must-be` and `--new-chain` name the next save. For this reason, `host fork` refuses them as usage mistakes. Give them to `host save`.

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
| `--scan-secrets-file PATH` | `save`, `publish` | Refuses with `secret-in-diff` before any upload when a listed value appears, in any of the encodings in [Scan a save for secrets](#scan-a-save-for-secrets): for `save`, in a changed part of the disk image; for `publish`, anywhere in the base image. It does not scan a sleep save's memory image. See [Scan a save for secrets](#scan-a-save-for-secrets) and [Scan a base for secrets](#scan-a-base-for-secrets). |
| `--attach-disk` | `restore` | With a mount helper: builds the disk `--image` names and has the helper attach it to a virtual machine instead of mounting a slot. See [Attach a virtual machine's disk](#attach-a-virtual-machines-disk). |
| `--encryption-key-file PATH` | `init`, `save`, `restore`, `rollback`, and `publish`, `fetch`, `ensure`, `seed`, `fork` | Encrypts and decrypts with the 32-byte key in `PATH` (client-side `aes-256-gcm`). See [Pass encryption keys in files](#pass-encryption-keys-in-files). |
| `--base-encryption-key-file PATH` | the same, with `--base-storage` | Encrypts and decrypts the base store's prepared bases with the base store's own 32-byte key in `PATH`; without it they use the `--encryption-key-file` key. See [Pass encryption keys in files](#pass-encryption-keys-in-files). |
| `--sleep`, `--memory-encryption-key-file PATH`, `--memory-snapshot ID` | `save` (Linux, with a mount helper) | For a virtual machine that goes to sleep: also saves the memory files the helper's checkpoint hands over, as the memory image of the generation the save publishes. See [Save and restore a memory image](#save-and-restore-a-memory-image). |
| `--memory-into DIR`, `--memory-encryption-key-file PATH`, `--memory-snapshot ID` | `restore` (Linux) | Writes the memory image the restored generation names into the new folder `DIR` before the restore touches the disk. See [Save and restore a memory image](#save-and-restore-a-memory-image). |
| `--json-events` | `save` | Prints one `{"type":"event","event":"checkpoint-captured",...}` line after the copy being saved exists, then one `{"type":"result",...}` line, which is always the last. |
| `--mount-helper-image-dir DIR`, `--mount-helper-slot-dir DIR` | `init`, `save`, `restore`, `rollback`, `fork`; `--mount-helper-image-dir` also `checkpoint` and `detach` | The helper's folders. See [Mount helper slots](#mount-helper-slots). |

`host restore` restores into an existing chain only. To start a new chain from a stored generation, run `atomic snapshots fork --from-chain CHAIN_ID`.

A host that restores the head again into a worktree that it already holds gives `--force` (`force: true` in the SDK). Without `--force`, Atomic refuses with `chain-conflict` and keeps the existing state when it cannot verify the worktree files. Examples:

- A mount-helper slot ([Mount helper slots](#mount-helper-slots)).
- An SDK `mountController` that has no recorded file listing or detached `imageDigest`. Atomic first remounts a detached worktree, so that `save` or `fork --new-chain` can keep edits.

For an SDK `mountController`, Atomic records the mounted file list after mount and after each save. If a file changed near that moment, Atomic does not record the list. A write made while the system clock moved back and forward can look older than the save. The built-in macOS and Windows mounts of Atomic read from the saved image instead.

Without `--force`, a mounted worktree compares that recorded file list. A detached worktree continues only when `imageDigest` confirms that the detached image is not changed. See [SDK options and behaviors](/worktree-snapshots/reference#sdk-options-and-behaviors). A session opening there keeps the worktree unchanged.

A usage mistake exits `2`. With `--json-events` alone it prints one line on stderr, with `--json` alone a JSON error on stdout, and with both one `{"type":"result","error":{"code":"usage",...}}` line on stdout.

A failure exits `1`. With `--json`, or in the `--json-events` result line, the command prints the error as JSON, always with `code`, `message`, and `retryable`. Most commands print `{"error": ERROR}`. `save` prints its report instead, with `"saved": false` and the same error object under `"error"`. `restore` and `rollback` do the same when they report their outcome (`"status": "conversation-only"`).

When the mount helper refuses the request, the error also has `helperCode` next to `code`. `helperCode` is the code of the helper, and `code` is the code of Atomic for it. Atomic's code is `io` for a helper code it does not know. For example, `host save --json` prints this for a helper that refuses its checkpoint with `save-too-large`:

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

`--scan-secrets-file PATH` names a JSON file holding `{"values": ["..."]}`. On Linux and macOS, it must be a regular file with mode `0600`, owned by you, and not a link. On Windows, Atomic checks only that it is a regular file.

Each value must be valid Unicode text, with no lone surrogate half such as `\ud800`. It must also be a minimum of 8 bytes in all scanned encodings. If not, the save refuses with `invalid-setting` before it pauses anything. Non-ASCII text can be shorter in UTF-16 than in UTF-8. For example, three Chinese characters are 9 bytes in UTF-8, but 6 in UTF-16. List whole, random credentials (16 bytes or more), because 8-byte values make short 8-character base64 substrings.

The scan looks for each value as:

- text in UTF-8, UTF-16LE (how Windows stores most text), or UTF-16BE;
- hex of its UTF-8 bytes, in lower or upper case;
- base64 or base64url of its UTF-8, UTF-16LE, or UTF-16BE bytes, as in HTTP Basic authentication, Docker and Kubernetes secrets, or JWTs.

Base64 matching works at all byte offsets in encoded data, unless the data is broken across lines (as in PEM or email). It counts a match when the encoded span, or its four adjacent boundary characters, overlap an uploaded byte. Other encodings (such as URL-encoding) need their own entries.

Atomic scans all uploaded ranges in one pass across all encodings. It uses one thread fewer than the CPU cores (clamped `1`–`8`), at below-normal OS priority. If the OS refuses that priority, it uses normal priority. Atomic reads changed data one time, for all list sizes. But the time to build the matcher and examine matches increases with the list size.

A listed value can appear in a part of the image that the save would upload. This part is what changed, and the unchanged bytes between nearby changes when the save merges them to fit the record of one generation. Then the save refuses with `secret-in-diff`, uploads nothing, and does not move the head. The message names the position of the value in the list, the encoding that it was found in, and its byte offset, never the value.

When you delete the file that holds the value, the value stays. The bytes of the file stay in the free space of the image, where the next save finds them again. Overwrite the value in place, or trim the free space of the worktree (for example, `fstrim` on its mount). Then save again with the same scan.

A save with `--scan-secrets-file` that would also upload a new base refuses with `invalid-setting`. The reason is that the scan reads only what changed against the base. First publish the base with `host publish --scan-secrets-file`, which scans the whole base. See [Scan a base for secrets](#scan-a-base-for-secrets). Then save with `--base BASE_ID`.

`atomic snapshots base create` also publishes a base, but it does not scan it. A later scanned save reads only what changed against that base. For this reason, use it only for a base that you already know holds no secret.

The scan reads the disk only. A sleep save (`--sleep`, see [Save and restore a memory image](#save-and-restore-a-memory-image)) also uploads the memory of the machine. Atomic does not scan the memory. The memory can hold listed values, because a running program can keep them in memory. Atomic stores the memory image encrypted with its own key. For this reason, keep that key as safe as the values themselves.

### Scan a base for secrets

`host publish --scan-secrets-file PATH` takes the same file as a save, with the same rules (see [Scan a save for secrets](#scan-a-save-for-secrets)). Atomic reads the file first, before it asks the store or the helper anything. A file that it cannot open, or that breaks those rules, refuses with `invalid-setting`. A failed read of the file also stops the publish. Atomic reads a relative path from the folder that you run the command in.

Before Atomic stores anything, it reads all bytes of the image through the descriptor of the helper, holes included. It looks for each value in all forms that the scan of a save looks for. See [Scan a save for secrets](#scan-a-save-for-secrets).

When a listed value appears in the image, the publish refuses with `secret-in-diff`. Atomic uploads nothing, and does not write or answer a base record. This is also true for bytes that were published before without a scan. The message names the position of the value in the list, the encoding that it was found in, and its byte offset, never the value.

List all credentials that the machine that built the image used, for example the token that it cloned with. To fix a refusal, overwrite the value in the machine that built the image, or trim its free space (for example, `fstrim -a`). Then take a new checkpoint, and publish it with the same scan.

### Attach a virtual machine's disk

If your host runs worktrees in virtual machines, restore a generation into the disk image of a virtual machine. Do not restore it into the folder of a slot. The mount helper attaches the disk image to the machine. You need a mount helper that answers `attach-disk`, its images and slots folders, and the signed record that it checks for the generation.

1. Restore the generation into the disk image and have the helper attach it:

   ```bash
   atomic snapshots host restore --attach-disk --chain CHAIN_ID --image HELPER_IMAGE_DIR/IMAGE_ID.img --expect RECORD_FILE --expect-generation GENERATION --json
   ```

   Confirm that the output has `attachedDisk.resumesFromMemory` and `"status": "restored"`, or `"status": "current"` when the image already held that generation.

Replace `IMAGE_ID` with the name your helper gave the virtual machine's disk image. The other placeholders are as in [Run the host steps from the CLI](#run-the-host-steps-from-the-cli).

What the restore does:

- Atomic builds the image as for a slot, from the base of the generation and its changes. It does the same `--expect`, `--expect-generation`, `--head-must-be`, and `--expect-base` checks, with the same refusals and exit codes. Then it asks the helper to attach the image as the disk of the virtual machine. It sends `attach-disk` with the image ID, the generation, and the record, and no slot. Atomic mounts nothing on the host and makes no folder.
- `--attach-disk` needs a mount helper, `--image` in its images folder, and `--expect`; `--into` is a usage error.
- Atomic keeps its record of the disk (its chain and generation) as the helper slot that has the name of the image ID. It does not make or read the folder of that slot, but it needs `--mount-helper-slot-dir`. Atomic reads the settings one time, where the command runs, and never from the folder of that slot. As a result, the helper that it checks first is the helper that it asks to attach the disk.
- To save the disk later, run `atomic snapshots host save --worktree HELPER_SLOT_DIR/IMAGE_ID.root --image HELPER_IMAGE_DIR/IMAGE_ID.img`.
- Atomic never detaches a virtual machine's disk on the way to a restore, or after the helper refuses to attach one. The helper can still hold a disk under that image ID, such as the disk kept after a failed sleep. Then `attach-disk` refuses (`busy`, with `helperCode` `attached`), and the restore puts the previous image file back. Your host decides if it boots that disk, or detaches it first and restores: detach it with `atomic snapshots host detach --image HELPER_IMAGE_DIR/IMAGE_ID.img`.
- When Atomic cannot tell whether the helper attached the image, it detaches, replaces, and deletes nothing. This occurs when the answer of the helper to `attach-disk` was lost or is not readable. It also occurs when an earlier restore into that disk stopped after it placed the image.
  - The restore keeps the restored image at `HELPER_IMAGE_DIR/IMAGE_ID.img`, your previous image beside it, and its record of the restore, and the error names them. A memory folder that the restore wrote with `--memory-into` also stays, because the helper can start the machine from it. The error also names it.
  - A retry refuses with `chain-conflict`, even with `--force`. So does a restore into the slot `HELPER_SLOT_DIR/IMAGE_ID.root`, which would detach the disk by name.
  - Ask the helper whether it holds the disk. If it does, the machine can use it as it is.
  - To restore again, first detach the disk through the helper that the restore used when it placed the disk. The record of the restore names that helper, and the error gives the command with its socket and images folder: `atomic snapshots host detach --image HELPER_IMAGE_DIR/IMAGE_ID.img --mount-helper PATH --mount-helper-image-dir HELPER_IMAGE_DIR`. Run it where `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` is not set or includes `flags`, so that its flags choose the helper.

    Continue only after that helper reports the image detached or not attached. The "not attached" of a different helper says nothing about this disk. When the record does not name the helper, the error gives no ready-made command. Find that helper, and name it yourself.
  - Then, to keep the images and the memory folder, move them to a different location, or give the next restore a new `--memory-into` folder. Delete the record that the error names. The next restore builds the generation from storage.
- The report (`--json`) has `attachedDisk: { resumesFromMemory }`. This tells if the helper also verified a memory snapshot of the virtual machine. If yes, the machine resumes its running programs, and does not boot the disk. The attachment token of the helper stays in the private record of the disk of Atomic, never in the report. See [Detach an image](#detach-an-image).
- When Atomic cannot keep the attachment token, it detaches the disk again with that token. It does this also when the restore was stopped, and it keeps no copy of the token. After the helper reports the disk detached or not attached, the restore puts the previous image back, as after a refusal. If that detach fails too, the restore keeps everything, as when Atomic cannot tell whether the helper attached the disk.
- With `--memory-into`, Atomic writes the memory image the generation names before it builds the disk. `attach-disk` names only the disk, its generation, and the record, not that image. As a result, `resumesFromMemory` does not confirm that the helper found the image that Atomic wrote. Give `--memory-into` the folder that your helper starts the machine from. See [Save and restore a memory image](#save-and-restore-a-memory-image).

### Pass encryption keys in files

`--encryption-key-file PATH` names a file holding the 32-byte client-side storage key (base64 or hex). With a separate base store (`--base-storage`), `--base-encryption-key-file PATH` names the base store's own key file (without it, prepared bases use the `--encryption-key-file` key). Pass these flags to every host command that reads or writes that storage.

Key files and separate base stores follow these rules:

- **One key per store:** `--base-storage` with `--base-encryption-key-file` must name a different store from `--storage` (matching URLs in any spelling, such as `az://ACCOUNT/CONTAINER` and `https://ACCOUNT.blob.core.windows.net/CONTAINER`, refuse with `invalid-setting`). In one process, a store opened with one key cannot be opened with a different key. A write of an object over the object of a different key refuses with `invalid-setting`, and names both key IDs. It does not overwrite the object.
- **Separate `file://` folders:** Both folders must already exist (for example `mkdir -p -m 700 /srv/snapshots /srv/snapshot-bases`) and resolve to distinct folders after symlinks and bind mounts. After Atomic opens the store, it writes only into the verified folder. If you point a symlink on the path to a different location, the open store does not change. If you remove or replace that folder, or change it into a link, the next operation refuses.
- **File permissions:** Each flag takes a file path, never a key. On Linux and macOS, the file must be a regular file that you own, with mode `0600`, and not a link. Atomic checks mode and owner, not macOS ACLs. Check ACLs with `ls -le FILE`, and remove them with `chmod -N FILE`.

  On Windows, it must be a regular file (Atomic follows links). Invalid files refuse with `invalid-setting` before Atomic reads or writes anything. The error names the flag, and never prints a key.

A host can write the keys to a private folder for one command and delete them afterwards:

1. Read the keys, base64 encoded, into shell variables of your shell, so that they are not in its history. Do not export them. Each `read` waits for you to paste a key and press Enter:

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

Replace `BASE_URL` with the base store's URL, and `CHAIN_ID`, `HELPER_SLOT_DIR`, and `SLOT` as in the preceding steps. On Linux, prefer a folder on a `tmpfs` file system, such as one under `/run/user/$(id -u)`, so the keys never reach a disk.

Pass keys one way only: a command given either flag and `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` refuses with `invalid-setting`, naming both. `--base-encryption-key-file` without `--base-storage` refuses too, because prepared bases are then in the storage, under its key. Through the SDK, `encryption.keyFile` and `baseEncryption` follow the same rules.

A base key that is not the key that wrote the bases of the base store refuses with `invalid-setting`. The error names both key IDs and `--base-encryption-key-file`. A base store can have a key of its own. If you do not give `--base-encryption-key-file` for it, Atomic also refuses with `invalid-setting`, and names that flag. The reason is that the base store then uses the `--encryption-key-file` key, or no key when the storage is not encrypted. A restore that downloads the base refuses before anything is mounted.

### Save and restore a memory image

If your host runs worktrees in virtual machines, save the memory of a machine with its disk when the machine goes to sleep. Then the wake resumes its running programs. You need these items:

- A Linux host.
- A mount helper that answers a sleep checkpoint.
- A file that holds the own key of the memory image. See [Pass encryption keys in files](#pass-encryption-keys-in-files).

Without memory images, a wake boots the disk.

Only a save gives a generation an attestation or a memory image. These commands publish a generation with the same disk layers as its source generation, but with no attestation and no memory image:

- A rollback.
- A fork of a stored generation (`fork --from-chain`).
- `host restore --generation OLDER`.

A save has an attestation only when Atomic records it through a `checkpoint` of the mount helper or of an SDK mount controller. This is also true for the save that `fork --new-chain` makes of the current files of a worktree. Only `host save --sleep` saves a memory image.

1. As the machine goes to sleep, save the generation with `--sleep`:

   ```bash
   atomic snapshots host save --worktree HELPER_SLOT_DIR/SLOT.root --turn TURN_ID --head-must-be GENERATION --sleep --memory-encryption-key-file MEMORY_KEY_FILE --memory-snapshot MEMORY_ID --json
   ```

   Confirm that the output has `"saved": true` and `memory.snapshotId` equal to `MEMORY_ID`. Keep the output's `generation` (`SAVED_GENERATION` below) with `memory.snapshotId` and `memory.keyId`.

2. At the wake, restore that generation against the signed record of your host. Write its memory image into a new folder:

   ```bash
   atomic snapshots host restore --chain CHAIN_ID --into HELPER_SLOT_DIR/SLOT.root --expect SAVED_RECORD_FILE --expect-generation SAVED_GENERATION --memory-into MEMORY_DIR --memory-encryption-key-file MEMORY_KEY_FILE --memory-snapshot MEMORY_ID --json
   ```

   Confirm these items:

   - The output has `"status": "restored"`, or `"status": "current"` when the slot already held that generation, with the same `memory.snapshotId`.
   - `MEMORY_DIR` holds `memory-ranges`, `state.json`, and `config.json`.

   Your mount helper can attach the disk to the virtual machine, and not mount a slot. See [Attach a virtual machine's disk](#attach-a-virtual-machines-disk). Then wake it with `--attach-disk` and `--image`, not `--into`:

   ```bash
   atomic snapshots host restore --chain CHAIN_ID --attach-disk --image HELPER_IMAGE_DIR/IMAGE_ID.img --expect SAVED_RECORD_FILE --expect-generation SAVED_GENERATION --memory-into HELPER_IMAGE_DIR/IMAGE_ID.memory --memory-encryption-key-file MEMORY_KEY_FILE --memory-snapshot MEMORY_ID --json
   ```

   Atomic writes the memory image before it builds the disk. Confirm that the output has `"status": "restored"` or `"status": "current"`, the same `memory.snapshotId`, and `attachedDisk.resumesFromMemory` set to `true`. `IMAGE_ID` is the name your helper gave the virtual machine's disk image.

   `attach-disk` does not name the memory image that Atomic wrote. As a result, `resumesFromMemory` says only that the helper found a memory snapshot, not that it is this one. The folder connects them. Write the image into the folder that your helper starts the machine from. `--memory-into` refuses a folder that exists. As a result, an older image in that folder makes the restore refuse, and the older image is not used.

Replace the following:

- `GENERATION`: the chain head your host last saw, before the save.
- `SAVED_GENERATION`: the `generation` the save in step 1 reported, one more than `GENERATION`.
- `SAVED_RECORD_FILE`: a file holding the signed record your helper checks for `SAVED_GENERATION`.
- `MEMORY_KEY_FILE`: the file holding the memory image's key.
- `MEMORY_ID`: the image's ID, `mem-` and 32 lowercase hexadecimal digits. Leave `--memory-snapshot` out of the save to get a random one.
- `MEMORY_DIR`: a folder that does not exist yet, in a folder that does. For a mount helper that starts the machine from `HELPER_IMAGE_DIR/IMAGE_ID.memory/`, use that folder.
- The other placeholders: as in [Run the host steps from the CLI](#run-the-host-steps-from-the-cli).

**What a sleep save checks:**

- `--sleep` asks the mount helper's checkpoint for the machine's memory (`"sleep": true`). It needs a mount helper, and Atomic saves memory images on Linux only.
- The helper's answer must carry exactly three memory files after the disk's copy, as read-only descriptors: `memory-ranges`, `state.json`, and `config.json`. Atomic refuses an answer with more descriptors than that and closes every descriptor. When the answer names its copy's handle, Atomic also asks the helper to release that copy.
- The attestation in the answer must mark the checkpoint as the last checkpoint of the machine before it sleeps (`terminal: true` in its payload). As a result, Atomic saves only the memory of that checkpoint. It must also give the length of each file (`memory`, `state`, and `config`, each `{ digest, bytes }`). Atomic reads the mark and the lengths from the payload of the attestation. It does not check its signature, and stores the attestation unchanged with the generation.
- Before it reads a memory file, Atomic checks that the file:
  - Is a regular file.
  - Has the length that the attestation gives.
  - Is on `tmpfs`, ext4, or XFS.

  Those file systems tell which parts of a file hold data. As a result, Atomic reads a memory file only where it holds data, and never its holes. It reads each file only through its descriptor, with positioned reads, and never by path. Anything else refuses with `io`, and the save publishes nothing.
- Atomic uploads the image after the diff and before any disk object of the save. If the upload fails, the save fails and publishes nothing. A save with a memory image always publishes a new generation, even when the worktree did not change.
- `--scan-secrets-file` scans the disk only: Atomic does not scan the memory image, and a running machine's memory can hold any value the list names (see [Scan a save for secrets](#scan-a-save-for-secrets)).
- The report (`--json`, and the result line with `--json-events`) carries `memory: { snapshotId, keyId, storedBytes, files: [{ name, bytes }] }`, and the generation's manifest names the image (`memory: { snapshotId, keyId }`). `keyId` identifies the key; Atomic never prints the key itself.

**What a restore with `--memory-into` checks:**

- The restore reads the image the restored generation names and checks every object of it before it touches the disk. Atomic restores memory images on Linux only.
- The folder `MEMORY_DIR` goes in must exist and be one no other account can change or swap out, checked as the snapshot state folders are. Otherwise the restore refuses with `state-folder-not-private`.
- The restore makes `MEMORY_DIR` with mode `0700`, and refuses one that exists. It makes each file through the folder that it made, never through its path. Each file has mode `0600`, its exact length, and its holes kept as holes. If `MEMORY_DIR` names a different folder at the end, the restore removes what it wrote, and refuses with `io`.
- The restore refuses, and changes nothing on the disk, in these cases:
  - `memory-missing`: the generation names no memory image, or another one than `--memory-snapshot`, or the image was dropped.
  - `invalid-setting`: the key is not the one the generation names for the image. The message names both key IDs.
  - `corrupt`: an object is missing or altered, was moved from another name, or was saved with another generation than the one restored.

  Restore again without the memory options to boot the disk alone.
- The restore can continue to a newer generation, because the objects of the first generation were removed. Then it keeps the memory that it already wrote only for the same image, key, chain, generation, and disk snapshot. If not, it removes that memory, and writes the image that the newer generation names.
- If the restore of the disk fails after it wrote the memory image, the restore removes the memory folder. It does this only while its path still names the folder that the restore made.
- A rollback or fork makes a generation that names no memory image: an image belongs to the generation it was saved with.

**The key:** `--memory-encryption-key-file` holds the image's own 32-byte key (read like other key files; see [Pass encryption keys in files](#pass-encryption-keys-in-files)). It cannot match the storage key and refuses alongside `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`. Atomic encrypts each object with AES-256-GCM, with a key derived through HKDF-SHA256 (label `"atomic memory image contents v1"`) and a new random nonce. Authenticated data binds the 8-byte key ID (label `"atomic memory image key id v1"`), object name, and content SHA-256. As a result, objects cannot be decrypted with a different key, or renamed. Only the encrypted manifest stores the content SHA-256.

**In storage:** an image is `memory/MEMORY_ID/manifest.json` and `memory/MEMORY_ID/chunks/000000`, `000001`, and so on, next to the disk chain. The chunks hold each file's data, compressed and encrypted, 8 MiB each before compression. A save writes nothing else, an image shares nothing with another image or with the disk chain, and `atomic snapshots cleanup` never reads or deletes it. To drop an image, delete every object whose name starts with `memory/MEMORY_ID/` (with the slash): that removes all of it and nothing else. Removing a chain does not remove its generations' memory images either: delete their prefixes the same way.

What these rules guarantee:

- A memory image's bytes come only from the descriptors of the helper's last checkpoint before the machine sleeps.
- A memory image's objects can be read only with the key it was saved with.
- Deleting `memory/MEMORY_ID/` removes every object of that image and no object of any other image or of the disk chain.
- A restore writes a memory image only for the generation that it restores. It does this only after all objects of that generation pass their checks, and before anything of the disk changes.
- A save whose memory image cannot be stored moves no chain head.

### Mount helper slots

`--mount-helper-image-dir DIR` and `--mount-helper-slot-dir DIR` (or `snapshots.mountHelperImageDir` and `snapshots.mountHelperSlotDir`) name the helper's folders. With a mount helper:

- The worktree folder must be `HELPER_SLOT_DIR/SLOT.root`.
- The image must be in the helper's images folder: `--image HELPER_IMAGE_DIR/IMAGE_ID.img`, or `HELPER_IMAGE_DIR/SLOT.img` when you leave out `--image`.
- `init` and `restore` refuse any other folder or image with `invalid-setting` before an image is made, naming the folder or image.
- Atomic never makes, empties, lists, or resolves the folder of the slot. The helper owns it. Atomic keeps no listing of its files, and keeps the local state of the worktree under the name of the slot.
- `save` refuses a worktree or image outside those folders before it writes anything. On Linux and macOS, it reads the checkpoint of the helper only through the descriptor that the helper sends. Atomic gives back an answer with only a path, and refuses it with `io`.
- `head` never says a slot's worktree is saved, because Atomic keeps no record of a slot's files. In these cases, it prints `head: unknown` with the stored head, and exits `1` (`saved: false` with an `unverified` omission in the SDK):
  - The local state of the slot names the stored head.
  - The slot has no local state.

  When the local state names an earlier generation than the stored head, it prints `head: unsaved (chain CHAIN_ID, store head gen N)` and exits `1`.
- A restore or rollback into a slot in which this machine made a worktree refuses with `chain-conflict`, and touches nothing, also not the helper. This includes a slot whose first restore stopped after it placed its image, but before it recorded the worktree. Atomic keeps no record of the files of a slot, and the helper can keep them in a copy. As a result, Atomic cannot tell if the worktree there has unsaved edits. Save first to keep them, or pass `--force` to restore over them. A session opening in such a slot keeps the worktree as it is and asks the helper for nothing.
- A restore builds the image again from storage, unless the image file in the images folder holds the head itself. The file holds the head immediately after a restore. A helper can attach a copy of the image, and saves read that copy. As a result, after a save, the file can still hold an older generation.

### Settings and exit codes

Set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` so host commands ignore project and global `settings.json` files and read only environment variables and flags; every command's flags apply under it. Exit codes are those of `atomic snapshots`: `0` done, `1` failed, `2` usage mistake, and `143` (`SIGTERM`) or `130` (`SIGINT`) when stopped. A stop takes effect when the running step ends; a second signal stops it within seconds, without releasing the helper's copy (see the [CLI reference](/reference/cli#snapshots-commands)).

## Host commands and SDK functions

The following table maps each host command to the TypeScript SDK function that does the same, if there is one. Rows marked None (CLI) run only from the CLI. The SDK options are in the [Worktree snapshots reference](/worktree-snapshots/reference#standalone-sdk-functions):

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

A pool host running worktree images through a root mount helper builds bases on one machine and wakes and saves worktrees on others. Dedicated helper base steps (`checkpoint`, `publish`, `release`, and `fetch`) exist only as [host CLI commands](#host-commands). When no helper copy is used, `prepareSnapshotBase` still builds, publishes, and caches repository bases from the SDK.

The following example runs the worktree steps after `host fetch` places the expected base, using the same settings passed as CLI flags or environment variables:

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

A host that stops a machine between turns can wake its worktree on another machine from storage, without anything the first machine kept locally. The new machine must meet these conditions:

- It runs the same operating system and image format as the base. If not, `restore` refuses with `os-mismatch`.
- It can read the storage with its credentials.
- It has the encryption key when client-side encryption is on.

With a mount helper, the host also passes the signed record the helper checks before it attaches (`--expect`). Keep the following:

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

Wake with `atomic snapshots host restore --chain CHAIN_ID --into DIR --head-must-be GENERATION --json`. `DIR` is the worktree folder (with a mount helper, `HELPER_SLOT_DIR/SLOT.root`). `GENERATION` is the head generation that your host last saw (`0` when the chain was never saved). What `restore` does depends on the stored head:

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

A controller needs only `mount` and `unmount`. The following Linux example also implements `isMounted`. Implement it in a controller that detaches the worktree to save it, because a save calls it before and after it detaches the worktree. It answers `false` only in these cases:

- `mountpoint` checked the folder and found no mount (exit code `32`).
- The folder does not exist. Atomic calls it for a worktree folder before `initSnapshotWorktree` makes the folder.

It throws when the check itself fails. As a result, Atomic never takes a failed check as an unmounted worktree.

Before you run the example, you need the following:

- A disk tool that your host installs, and that `sudo` runs without a password:
  - `attach IMAGE FOLDER` attaches the image file, and mounts its file system at the folder.
  - `detach IMAGE FOLDER [--force]` unmounts and detaches it. It refuses while programs still use the folder, unless it gets `--force`.
- A worktree at `/srv/pool/worktrees/doc-42` that `initSnapshotWorktree` made with the same `snapshots` settings, including this `mountController`, so its image is mounted there.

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

With only `mount`, `unmount`, and `isMounted`, a save detaches the worktree while it reads the image, and turn-end saves stay off. To save after each turn, also implement `checkpoint`. It pauses writes, copies the image to a read-only copy, resumes writes, and returns the copy. As a result, a save never detaches or pauses the worktree while it diffs and uploads.

Add `release` to delete each copy after Atomic reads it. Without it, Atomic closes the descriptor of the copy, and does not move the copy. All members, and what Atomic gives them, are in [In-process `SnapshotMountController`](/worktree-snapshots/reference#in-process-snapshotmountcontroller).
