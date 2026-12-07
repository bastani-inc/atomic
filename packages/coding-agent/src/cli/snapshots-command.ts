/**
 * `atomic snapshots` CLI command for disk-image worktree snapshots. Run `atomic snapshots --help` for every
 * subcommand and option. Usage mistakes print one line and exit 2; failures print one line and exit 1.
 */

import { existsSync, statSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { APP_NAME } from "../config.js";
import { SettingsManager } from "../core/settings-manager.ts";
import { resolveSnapshotLocalPath } from "../core/snapshot-storage/config.js";
import {
	CachedSnapshotObjectStore,
	collectSnapshotStoreGarbage,
	DEFAULT_SNAPSHOT_GRACE_SECONDS,
	ENV_SNAPSHOTS,
	ENV_SNAPSHOTS_SETTINGS_SOURCES,
	ENV_SNAPSHOTS_STORAGE,
	formatSnapshotSettingSource,
	isSnapshotConfigError,
	isSnapshotStoreError,
	keptLayersStoredBytes,
	MIN_SAFE_SNAPSHOT_GRACE_SECONDS,
	openSnapshotObjectStore,
	parseAllowedSettingsSources,
	parseSnapshotStorageUrl,
	probeSnapshotStorage,
	type RawSnapshotSettingsInput,
	type ResolvedSnapshotStorageConfig,
	resolveSnapshotStorageRequest,
	type SnapshotConfigError,
	type SnapshotSettingLayer,
	type SnapshotStorageProbeResult,
	snapshotStorageError,
	toOpenSnapshotObjectStoreOptions,
} from "../core/snapshot-storage/index.js";
import { displayedBaseRepoUrl, verifyLocalBaseCache } from "../core/snapshots/base-image.js";
import {
	changeFolderCommand,
	checkpointSnapshotBase,
	commandInFolder,
	detachLeftoverRestoreCopies,
	detachSnapshotImage,
	ensureSnapshotBaseInternal,
	fetchSnapshotBase,
	forkSnapshotInternal,
	formatBytesHuman,
	hostForkSnapshot,
	initSnapshotWorktreeInternal,
	isSnapshotError,
	listSnapshotsInternal,
	lowDiskSpaceNotice,
	mountedAgainText,
	noRoomForSaveCopyNotice,
	prepareSnapshotBaseInternal,
	publishSnapshotBaseFromHandle,
	quoteShellWord,
	type RemoveSnapshotChainReport,
	readChainMarker,
	releaseSnapshotBaseCheckpoint,
	removeSnapshotChain,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	rollbackSnapshotInternal,
	SnapshotError,
	saveSnapshotInternal,
	saveSnapshotOrDetachToSave,
	snapshotHeadInternal,
	snapshotStatusInternal,
	toSnapshotError,
	unprotectedFolderNotice,
	unprotectedWorktreeFolder,
	WORKTREE_UNMOUNTED_SINCE_SAVE,
	writtenWhileDetachedNotice,
} from "../core/snapshots/index.js";
import { MEMORY_SNAPSHOT_ID_PATTERN } from "../core/snapshots/memory-image.js";
import { checkSnapshotMounting, type SnapshotMountCheck } from "../core/snapshots/mount-check.js";
import {
	type ExpectedSnapshotBase,
	type ForkSnapshotReport,
	type SnapshotBaseProgress,
	type SnapshotErrorCode,
	type SnapshotRestoreReport,
	type SnapshotSaveEvent,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	type SnapshotStatusReport,
	UNUSABLE_STORAGE_ERROR_CODES,
} from "../core/snapshots/types.js";
import { projectTrust } from "../core/storage/storage-status.js";
import { readTextFileSync } from "../utils/read-text-file.ts";
import { realPathSync } from "../utils/real-path.ts";

const HELP = `Usage:
  ${APP_NAME} snapshots status [--check] [--json] [--worktree <dir>] [--snapshots | --no-snapshots] [--storage <url>] [--base-storage <url>] [--chain <chain-id>] [--credential-file <path>] [--base-credential-file <path>] [--mount-helper <path>]
  ${APP_NAME} snapshots on [--storage <url>] [--project]
  ${APP_NAME} snapshots off [--project]
  ${APP_NAME} snapshots storage <url> [--project]
  ${APP_NAME} snapshots base create [--repo <url|path>] [--ref <ref>] [--source-image <path>] [--size <bytes>] [--env-hash <hash>] [--rebuild] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots init --base <baseId> [--worktree <dir>] [--chain <chain-id>] [--image <path>] [--force] [--mount-helper <path>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots save [--worktree <dir>] [--snapshots | --no-snapshots] [--chain <chain-id>] [--new-chain] [--full] [--force] [--base <baseId>] [--image <path>] [--base-image <path>] [--mount-helper <path>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots restore [--snapshots | --no-snapshots] [--chain <chain-id>] [--generation <n> | --snapshot <id>] [--force] [--mount-helper <path>] [--from-chain <chain-id> --new-chain] [--into <dir>] [--image <path>] [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots head [--worktree <dir>] [--snapshots | --no-snapshots] [--chain <chain-id>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots list [--worktree <dir>] [--chain <chain-id>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots rollback (--generation <n> | --snapshot <id>) [--worktree <dir>] [--snapshots | --no-snapshots] [--chain <chain-id>] [--force] [--mount-helper <path>] [--into <dir>] [--image <path>] [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--json]
  ${APP_NAME} snapshots fork (--from-chain <chain-id> [--generation <n> | --snapshot <id>] | --new-chain) [--worktree <dir>] [--chain <new-chain-id>] [--from-storage <url>] [--from-credential-file <path>] [--mount-helper <path>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--into <dir>] [--image <path>] [--verify-base] [--json]
  ${APP_NAME} snapshots remove --chain <chain-id> [--dry-run] [--yes] [--force] [--no-active-writers] [--worktree <dir>] [--storage <url>] [--credential-file <path>] [--json]
  ${APP_NAME} snapshots cleanup [-n | --dry-run] [--grace <seconds>] [--no-active-writers] [--storage <url>] [--credential-file <path>] [--json]

Commands:
  status   Show whether worktree snapshots are turned on and whether they are being saved, the storage URL, the
           chain, image format, engine and file system, size limits, compression, turn-end support, a warning when
           this worktree is behind the stored head, notices for removed pre-0.11 settings, and the last snapshot.
           Pass --check to write and read one fixed key under the storage prefix, and to make, mount and detach a
           small test disk image in the image folder (exit 1 if either fails).
  on       Turn worktree snapshots on in global settings (or project settings with --project), then check the
           storage and that a test disk image mounts here, and warn about what fails.
  off      Turn worktree snapshots off in global settings (or project settings with --project).
  storage  Validate and save snapshots.storage (az://, abfss://, https://<acct>.blob.core.windows.net/...,
           s3://, gs://, or file://) without storing any credentials.
  base     \`base create\` prepares a disk-image base from a repository (or packages --source-image) and stores it.
           For a repository source that already has a stored base it returns that base; --rebuild (with --repo)
           doesn't reuse it but makes a new one, in the current image format, and records it for the source, so
           later creates return it (unless another create recorded one meanwhile); it names the base it replaced.
  init     Clone a prepared base image into an empty worktree folder and mount it ready for snapshots. Run it
           from outside that folder (--worktree <dir>), then cd into it.
  save     Quiesce the worktree image, compute one .bdiff of what changed since the last save (or against its
           base, when a new stack starts), upload durably, and advance the fenced chain head.
           Pass --new-chain to recover when a head is missing.
           On macOS a save clones the mounted image (APFS) and diffs the clone, so the worktree stays mounted.
           On Windows a save copies the image through a shadow copy (Volume Shadow Copy) when Windows can make one,
           so the worktree stays mounted too. That needs Atomic running elevated, the Volume Shadow Copy service on,
           and the image on a local NTFS, ReFS or Dev Drive volume with a drive letter. On Windows without a shadow
           copy, and on macOS where the image folder can't clone files, a save detaches the image and
           refuses while programs use the worktree; pass --force to detach anyway (those programs lose their
           open files and fail their writes).
           On Linux without quick copies (ext4, XFS without reflink) a save detaches the image and mounts it
           again; while your shell or another program is inside the worktree it pauses the worktree instead,
           for at most 10 seconds, to copy its image.
  restore  Download the verified base and the generation's layers, apply them in order onto a writable copy of
           the base (a reflink clone where supported), and mount.
           Pass --generation <n> or --snapshot <id> to name the head explicitly; an older generation is refused,
           and the chain isn't changed: fork it (fork --from-chain <chain-id> --generation <n> --into <dir>) to look
           at it, or roll back to it (rollback --generation <n>) to move the chain back.
           Pass --force to replace a local image that has unsaved changes.
  head     Show whether this worktree matches the stored chain head, with the head's metadata (including attestation).
           It exits 0 only when Atomic compared the worktree with what it recorded when init, a restore or a save
           last set it up here and found nothing changed, and 1 otherwise: a script can check it before letting the
           worktree go. status doesn't check the worktree's files.
  list     List every retained generation on a chain (plus store head summary and attestation).
  rollback Publish a new generation equal to an earlier generation (after mount succeeds) under the usual fence.
  fork     Start a new chain (generation 1) from a stored generation (--from-chain) or this worktree (--new-chain).
  remove   Remove a chain from snapshot storage: its head and the manifests of its generations. Then
           \`${APP_NAME} snapshots cleanup\` deletes the stored objects no other chain uses. Pass --dry-run to see the
           head, the generations and about how many bytes cleanup would free. It can't be undone: on a terminal it
           asks first; elsewhere it needs --yes. It refuses the chain this worktree saves to unless you pass --force;
           that worktree's next save then starts the chain afresh. When it can't tell whether this worktree saves to
           the chain in this storage, it refuses too and says what to run. --no-active-writers: you assert that nothing
           saves to this storage, for storage that can't refuse deleting a head a save just changed.
  cleanup  Delete stored objects that no chain head, kept generation or prepared base uses any more, once
           they are older than --grace seconds (default ${DEFAULT_SNAPSHOT_GRACE_SECONDS}, at least ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS}). Pass -n or --dry-run to preview.
           --no-active-writers: you assert that no save runs against this storage while cleanup runs; it allows
           a shorter --grace and stores that can't refuse a stale delete.
           It exits 3 when it deleted nothing because saves might be running (run it again with
           --no-active-writers when nothing saves to this storage) or another cleanup holds its lock.
           It frees snapshot storage only; \`${APP_NAME} storage cleanup\` frees the session store.

Examples:
  Save a worktree; it prints how to restore it:
  $ ${APP_NAME} snapshots save --worktree ~/work/repo
  Restore that chain's head into another folder:
  $ ${APP_NAME} snapshots restore --chain <chain-id> --into ~/work/copy

Options:
  --worktree <dir>      The worktree folder (default: the current directory). Use it to save or inspect a worktree
                        without making it your shell's current directory. Relative paths in other options, such
                        as --credential-file, still name files in the current directory.
  --storage <url>       Snapshot storage for this command (default: snapshots.storage).
  --base-storage <url>  Separate snapshot storage for shared prepared bases (default: --storage).
  --credential-file <path>  A credential file a host writes for --storage (instead of your own sign-in).
  --base-credential-file <path>  Credential file for --base-storage.
  --from-storage <url>  (fork) Read the source chain from other storage.
  --from-credential-file <path>  (fork) Credential file for --from-storage; it needs --from-storage.
  --full                (save) Store everything that changed since the base, not only what changed since the last
                        save, so cleanup can then drop older saves that hold data you've since deleted. It erases
                        nothing itself.
  --mount-helper <path> Program that mounts and unmounts worktree images (default: snapshots.mountHelper).
  --snapshots, --no-snapshots  Turn snapshots on or off for this command only, as they do for an \`${APP_NAME}\`
                        session. Only the commands that refuse while snapshots are off take them: status, save,
                        restore, rollback and head.
  --json                Print one JSON document on stdout, errors included: {"error": {"code", "message",
                        "retryable"}}, and a save's, restore's or rollback's report carries the same error object
                        under "error". A usage mistake has code "usage".

Exit codes:
  0  Done, a dry run included.
  1  Failed, you answered no when remove asked to confirm, or head didn't find the worktree saved.
  2  Usage mistake, including remove without --yes where there is no terminal to confirm on.
  3  cleanup deleted nothing because saves or another cleanup might be running.

SIGTERM or SIGINT stops a running command cleanly: it releases any checkpoint it holds, reports code "aborted", and
exits 143 (SIGTERM) or 130 (SIGINT). It stops when the step it is in ends, which on a large save can take as long
as that step (tens of seconds for gigabytes of changes). A second signal stops it within seconds, without waiting
for the step and without releasing a checkpoint, which the mount helper then keeps until it lets it go.
`;

/** `atomic snapshots host --help`: the commands and options a host program (such as a pool runner) uses. */
const HOST_HELP = `Usage:
  ${APP_NAME} snapshots host checkpoint --image <helper image dir>/<imageId>.img [--mount-helper <socket>] [--mount-helper-image-dir <dir>] [--json]
  ${APP_NAME} snapshots host publish --handle <handle> [--mount-helper <socket>] [--env-hash <hash>] [--repo-url <url>] [--head <commit>] [--blueprint-hash <hash>] [--compression <zstd|none>] [--storage <url>] [--credential-file <path>] [--base-storage <url>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--scan-secrets-file <path>] [--json]
  ${APP_NAME} snapshots host release --handle <handle> [--mount-helper <socket>] [--json]
  ${APP_NAME} snapshots host fetch <baseId> --expect-raw-sha256 <hex> [--expect-compact-sha256 <hex>] --output <path> [--storage <url>] [--credential-file <path>] [--base-storage <url>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--json]
  ${APP_NAME} snapshots host ensure <baseId> [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--json]
  ${APP_NAME} snapshots host seed <file|baseId> [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--json]
  ${APP_NAME} snapshots host verify [--all] [--json]
  ${APP_NAME} snapshots host detach --image <path> [--mount-helper <socket>] [--mount-helper-image-dir <dir>] [--json]
  ${APP_NAME} snapshots host fork --from-chain <chain-id> [--generation <n> | --snapshot <id>] --from-storage <url> [--from-credential-file <path>] [--from-encryption-key-file <path>] --into <dir> [--chain <chain-id>] [--image <path>] [--mount-helper <path>] [--mount-helper-image-dir <dir>] [--mount-helper-slot-dir <dir>] [--expect <file|json>] [--expect-generation <n>] [--expect-base <baseId> --expect-raw-sha256 <hex> [--expect-compact-sha256 <hex>]] [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--json]
  ${APP_NAME} snapshots host init --base <baseId> [--worktree <dir>] [--chain <chain-id>] [--image <path>] [--force] [--mount-helper <path>] [--mount-helper-image-dir <dir>] [--mount-helper-slot-dir <dir>] [--expect <file|json>] [--expect-generation <n>] [--head-must-be <n>] [--expect-base <baseId> --expect-raw-sha256 <hex> [--expect-compact-sha256 <hex>]] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--json]
  ${APP_NAME} snapshots host save [--worktree <dir>] [--snapshots | --no-snapshots] [--chain <chain-id>] [--new-chain] [--force] [--base <baseId>] [--image <path>] [--base-image <path>] [--mount-helper <path>] [--mount-helper-image-dir <dir>] [--mount-helper-slot-dir <dir>] [--turn <id>] [--helper-base-id <id>] [--head-must-be <n>] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--scan-secrets-file <path>] [--sleep --memory-encryption-key-file <path> [--memory-snapshot <id>]] [--json] [--json-events]
  ${APP_NAME} snapshots host restore [--snapshots | --no-snapshots] [--chain <chain-id>] [--generation <n> | --snapshot <id>] [--force] [--expect <file|json>] [--expect-generation <n>] [--head-must-be <n> [--skip-unacknowledged]] [--expect-base <baseId> --expect-raw-sha256 <hex> [--expect-compact-sha256 <hex>]] [--mount-helper <path>] [--mount-helper-image-dir <dir>] [--mount-helper-slot-dir <dir>] [--into <dir> | --attach-disk] [--image <path>] [--verify-base] [--memory-into <dir> --memory-encryption-key-file <path> [--memory-snapshot <id>]] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--json]
  ${APP_NAME} snapshots host rollback (--generation <n> | --snapshot <id>) [--worktree <dir>] [--snapshots | --no-snapshots] [--chain <chain-id>] [--force] [--expect <file|json>] [--expect-generation <n>] [--head-must-be <n>] [--expect-base <baseId> --expect-raw-sha256 <hex> [--expect-compact-sha256 <hex>]] [--mount-helper <path>] [--mount-helper-image-dir <dir>] [--mount-helper-slot-dir <dir>] [--into <dir>] [--image <path>] [--verify-base] [--storage <url>] [--base-storage <url>] [--credential-file <path>] [--base-credential-file <path>] [--encryption-key-file <path>] [--base-encryption-key-file <path>] [--json]

Commands for a program that runs worktrees for others (a pool host), usually with a mount helper:
  checkpoint  Have the mount helper copy an image it created and keep the copy; prints the helper's handle and the
              commands to run next (with --json, the handle, attestation and position as the helper sends them).
  publish     Publish the helper's kept copy (--handle) as a prepared base, reading it only through the descriptor
              the helper sends; prints the base ID, format and stored size (with --json, the base's record with
              its SHA-256s, and whether it was already published). With --scan-secrets-file, it first reads the
              whole image and refuses if a listed value appears.
  release     Have the helper delete its kept copy (--handle). Running it again is safe.
  fetch       Write a prepared base read-only at --output, only when its ID and SHA-256s are the expected ones and
              only in a folder no one but you or root can change (Linux only). --output must be outside
              snapshots.baseCacheDir, where Atomic keeps and replaces its own copies of bases, and an --output
              that isn't there yet must not hold snapshots.baseCacheDir.
  ensure      Download and verify a prepared base into snapshots.baseCacheDir.
  seed        Add a prepared base file (or a base already in storage) to snapshots.baseCacheDir.
  verify      Re-hash the cached bases that are due (all of them with --all) and remove any that no longer match.
  detach      Ask the mount helper to detach one image, for example after a host run was killed. An image the
              helper has nothing attached for counts as detached. It needs --mount-helper (or
              ATOMIC_SNAPSHOTS_MOUNT_HELPER).
  fork        Start a worktree at generation 0 from a stored generation of another chain (the head without
              --generation or --snapshot), read from --from-storage only: the image is that generation's base with
              its layers, attached against the record of generation 0 (--expect). It publishes nothing and writes to
              no store; the worktree's next host save publishes generation 1 of the chain it names, diffed against
              the base. The worktree must be new: nothing at its image path, no record of it, and nothing
              mounted at a folder Atomic mounts itself (a helper's attach decides for its slots), so a fork never
              replaces anything.
  init, save, restore, rollback
              The commands of the same name, with the host options below. host restore doesn't fork: host fork
              does, publishing nothing.

Examples:
  Start generation 0 in a helper slot, then save one turn (helper, folders and storage set by flags or
  ATOMIC_SNAPSHOTS_* variables):
  $ ${APP_NAME} snapshots host init --base <baseId> --worktree <slot dir>/<slot>.root --expect record.json --expect-generation 0 --head-must-be 0 --json
  $ ${APP_NAME} snapshots host save --worktree <slot dir>/<slot>.root --turn <id> --head-must-be 0 --scan-secrets-file scan.json --json --json-events
  Restore a chain whose storage and base store are encrypted with separate keys, each in a 0600 file:
  $ ${APP_NAME} snapshots host restore --chain <chain-id> --into <slot dir>/<slot>.root --base-storage <url> --encryption-key-file storage.key --base-encryption-key-file base.key --json
  Wake a virtual machine: write its memory image where the helper starts it from, then attach its disk:
  $ ${APP_NAME} snapshots host restore --chain <chain-id> --attach-disk --image <image dir>/<imageId>.img --expect record.json --expect-generation <n> --memory-into <image dir>/<imageId>.memory --memory-encryption-key-file memory.key --json

Host options (only these commands take them; the same commands without \`host\` refuse them):
  --mount-helper-image-dir <dir>  The mount helper's images folder: an image is <dir>/<imageId>.img. The helper is sent
                        only IDs.
  --mount-helper-slot-dir <dir>  The mount helper's slots folder: a worktree is <dir>/<slot>.root, and Atomic never
                        creates, lists or resolves it. Without --image, a slot's worktree uses <image dir>/<slot>.img.
  --expect <file|json>  (init, fork, restore, rollback) The record the mount helper checks before it attaches: a
                        file holding it, or the value itself. With a mount helper it must be JSON.
  --expect-generation <n>  (init, fork, restore, rollback) The generation that record names; any other generation
                        refuses before anything is mounted. init and fork accept only 0. For rollback, it is the
                        generation it rolls back to (--generation or --snapshot), not the one it publishes.
  --head-must-be <n>    (init, restore, rollback, save) Refuse unless the stored chain head is generation <n> (0 = no
                        head), before anything is mounted, checkpointed or written. init accepts only 0.
  --expect-base <baseId> --expect-raw-sha256 <hex> [--expect-compact-sha256 <hex>]
                        (init, fork, restore, rollback) Refuse with wrong-base before any image is made unless the
                        base is exactly this one.
  --from-storage <url> [--from-credential-file <path>] [--from-encryption-key-file <path>]
                        (fork) The storage the forked chain is read from, its credential file, and its client-side
                        encryption key file. Only these reach it: the worktree's own storage, credentials and keys
                        don't, and nothing is written to it.
  --skip-unacknowledged  (restore, with --head-must-be) Restore an older --generation over that newer head: its
                        files become the next generation. Without it, restore refuses rather than replace the head.
  --scan-secrets-file <path>  (save, publish) A file listing values that must never be uploaded in a disk image:
                        JSON {"values": ["..."]}; each value at least 8 bytes in every form scanned. On Linux and macOS it
                        must be a regular file with mode 0600, owned by you, and not a link; on Windows only that it is
                        a regular file is checked. Before uploading, save reads every changed part of the disk image,
                        and publish reads the whole base image; either refuses with secret-in-diff if a listed value
                        appears in UTF-8, UTF-16LE or UTF-16BE, as hex, or as base64 or base64url of any of those
                        three. It never prints a value. It scans the disk only: with --sleep, a save uploads the
                        machine's memory, which can hold these values, unscanned, encrypted under the memory key.
  --json-events         (save) Print JSON lines: one {"type":"event","event":"checkpoint-captured",...} as soon as the
                        copy being saved exists, then one {"type":"result",...} with the report.
  --attach-disk         (restore, with a mount helper) Build the disk --image names in the helper's images folder,
                        then have the helper attach it to a virtual machine (attach-disk) instead of mounting a slot:
                        no --into, and --expect is required. Atomic keeps its record of the disk as the slot named
                        by the image ID, so save it with --worktree <slot dir>/<imageId>.root. The report's
                        "attachedDisk" says whether the machine resumes from a memory snapshot the helper also
                        verified ("resumesFromMemory"). With --memory-into, Atomic writes the memory image before it
                        builds the disk. attach-disk doesn't name that image, so "resumesFromMemory" doesn't say the
                        helper found this one: point --memory-into at the folder the helper starts the machine from.
  --sleep               (save, Linux, with a mount helper) The virtual machine is going to sleep: ask the helper's
                        checkpoint for its memory too, and save the three memory files the helper hands over as the
                        memory image of the generation this save publishes, encrypted under
                        --memory-encryption-key-file. Only the helper's last checkpoint before the machine sleeps
                        is saved. The image is uploaded before the head moves; if it fails, nothing is published.
                        The report's "memory" names its ID and key ID.
  --memory-into <dir>   (restore) Write the memory image the restored generation names into <dir>, a new folder
                        (mode 0700, files 0600), checked whole before the disk is touched. A generation without one,
                        or with another than --memory-snapshot, refuses with memory-missing and changes nothing.
  --memory-encryption-key-file <path>  (with --sleep or --memory-into) The memory image's own 32-byte key, read
                        like the other key files; it can't be the storage's key.
  --memory-snapshot <id>  (with --sleep) The image's ID, mem- and 32 hex digits; a new random one without it. (With
                        --memory-into) The ID the restored generation must name.
  --encryption-key-file <path>  (publish, fetch, ensure, seed, fork, init, save, restore, rollback) Encrypt and
                        decrypt snapshot storage with the 32-byte key in this file (client-side "aes-256-gcm").
  --base-encryption-key-file <path>  (the same commands, with a base store: --base-storage, another store than
                        --storage) Encrypt and decrypt the base store's prepared bases with the 32-byte key in this
                        file; without it they use the --encryption-key-file key. Each flag takes the file's path,
                        never the key. On Linux and macOS each key file is read only when it is a regular file you
                        own with mode 0600, not a link; on Windows it must be a regular file, and a link to one is
                        followed. Either flag next to ATOMIC_SNAPSHOTS_ENCRYPTION_KEY refuses.

The other options are those of \`${APP_NAME} snapshots --help\`.

Exit status: 0 done, 1 failed, 2 usage mistake.

SIGTERM or SIGINT stops a running command cleanly: it releases any checkpoint it holds, reports code "aborted", and
exits 143 (SIGTERM) or 130 (SIGINT). It stops when the step it is in ends, which on a large save can take as long
as that step (tens of seconds for gigabytes of changes). A second signal stops it within seconds, without waiting
for the step and without releasing a checkpoint, which the mount helper then keeps until it lets it go.
`;

export interface SnapshotsCommandContext {
	readonly cwd: string;
	readonly agentDir: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly stdout?: (line: string) => void;
	readonly stderr?: (line: string) => void;
	/** Where SIGTERM and SIGINT arrive (default: this process). Either one stops the running command cleanly. */
	readonly signals?: SnapshotsCommandSignals;
	/**
	 * Asks a yes-or-no question for a command that can't be undone. Default: asks on the terminal when stdin and stdout
	 * are both terminals; otherwise there is nobody to ask and the command needs --yes.
	 */
	readonly confirm?: (question: string) => Promise<boolean>;
}

/** The part of `process` the command listens on for SIGTERM and SIGINT. */
export interface SnapshotsCommandSignals {
	on(event: StopSignal, listener: (signal: StopSignal) => void): unknown;
	off(event: StopSignal, listener: (signal: StopSignal) => void): unknown;
}

type StopSignal = "SIGTERM" | "SIGINT";

/** The exit code a shell reports for a command stopped by this signal. */
const STOP_EXIT_CODE: Readonly<Record<StopSignal, number>> = { SIGINT: 130, SIGTERM: 143 };

type SubcommandContext = SnapshotsCommandContext & {
	readonly signal: AbortSignal;
	/**
	 * Called by a command whose result stands although a stop arrived while it ran, because the step the stop came in
	 * can't be left half done: the command exits with its own code instead of the stop's.
	 */
	readonly finishedDespiteStop: () => void;
	/** The signal that stopped the command, once one has. */
	readonly stoppedBy: () => StopSignal | undefined;
	/** The verb after `snapshots host`, when the command is a host command. */
	readonly hostVerb?: string;
};

/** The host commands (the verbs after `snapshots host`) and the command each one runs. */
const HOST_VERBS: ReadonlyMap<string, readonly string[]> = new Map(
	Object.entries({
		checkpoint: ["base", "checkpoint"],
		publish: ["base", "publish"],
		release: ["base", "release"],
		fetch: ["base", "fetch"],
		ensure: ["base", "ensure"],
		seed: ["base", "seed"],
		verify: ["base", "verify"],
		detach: ["detach"],
		fork: ["host-fork"],
		init: ["init"],
		save: ["save"],
		restore: ["restore"],
		rollback: ["rollback"],
	}),
);

/**
 * The path options of `restore` that the command printed after a fork that published but couldn't mount its chain
 * carries, each with the folder the fork found it from: the image and the helper's socket from this process's folder,
 * credential files (and `~`) from the worktree's folder, as snapshot settings are. The printed command spells each one
 * from the root, so it selects the same file whatever folder it runs from.
 */
export const FORK_MOUNT_PATH_OPTIONS = {
	"--image": "process",
	"--mount-helper": "process",
	"--credential-file": "worktree",
	"--base-credential-file": "worktree",
} as const satisfies Readonly<Record<string, "process" | "worktree">>;

/** The line a host restore with `--attach-disk` prints about the disk it had the mount helper attach. */
/**
 * What the mount helper answered when it attached a virtual machine's disk. With `--memory-into`, `memoryInto` names the
 * folder Atomic wrote the memory image into: attach-disk doesn't name that image, so what the helper found is said
 * apart from it.
 */
function attachedDiskText(
	imagePath: string | undefined,
	attached: { readonly resumesFromMemory: boolean },
	memoryInto: string | undefined,
): string {
	const said = `The mount helper attached ${imagePath ?? "the disk"} as a virtual machine's disk; ${attached.resumesFromMemory ? "the machine resumes from a memory snapshot the helper also verified" : "the machine boots the disk, with no memory snapshot"}.`;
	if (memoryInto === undefined) return said;
	return attached.resumesFromMemory
		? `${said} attach-disk doesn't name that snapshot, so this doesn't say it's the memory image Atomic wrote into ${memoryInto}.`
		: `${said} The helper didn't use the memory image Atomic wrote into ${memoryInto}.`;
}

/**
 * `--encryption-key-file` and `--base-encryption-key-file` as the client-side encryption settings they stand for, in a
 * command's flags layer: the document store's key, and the base store's own.
 */
function encryptionKeyFileLayer(
	keyFile: string | undefined,
	baseKeyFile?: string,
): Pick<SnapshotSdkOptions, "encryption" | "baseEncryption"> {
	return {
		...(keyFile === undefined ? {} : { encryption: { mode: "aes-256-gcm", keyFile } }),
		...(baseKeyFile === undefined ? {} : { baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile } }),
	};
}

/**
 * The memory image options of `host save` (`--sleep`) or `host restore` (`--memory-into <dir>`), refused unless the
 * option and the key come together: a memory image is always encrypted under a key of its own.
 */
function memoryImageFlags(
	command: string,
	trigger: { readonly flag: "--sleep" | "--memory-into"; readonly given: boolean },
	keyFile: string | undefined,
	snapshotId: string | undefined,
): { readonly keyFile: string; readonly snapshotId?: string } | undefined {
	if (!trigger.given && keyFile === undefined && snapshotId === undefined) return undefined;
	if (!trigger.given) {
		const given = keyFile !== undefined ? "--memory-encryption-key-file" : "--memory-snapshot";
		throw new SnapshotsUsageError(`${given} needs ${trigger.flag} on "${command}"`);
	}
	if (keyFile === undefined) {
		throw new SnapshotsUsageError(
			`${trigger.flag} needs --memory-encryption-key-file on "${command}": a memory image is always encrypted under a key of its own`,
		);
	}
	if (snapshotId !== undefined && !MEMORY_SNAPSHOT_ID_PATTERN.test(snapshotId)) {
		throw new SnapshotsUsageError(
			`--memory-snapshot "${snapshotId}" isn't a memory image ID: it must be "mem-" and 32 lowercase hexadecimal digits`,
		);
	}
	return { keyFile, ...(snapshotId !== undefined ? { snapshotId } : {}) };
}

/** The line a host save or restore prints about its memory image. */
function memoryImageText(
	done: "saved" | "restored",
	memory: {
		readonly snapshotId: string;
		readonly keyId: string;
		readonly storedBytes: number;
		readonly files: readonly unknown[];
	},
	into?: string,
): string {
	const where = into !== undefined ? ` into ${into}` : "";
	return `${done} memory image ${memory.snapshotId}${where} (${memory.files.length} files, ${formatBytesHuman(memory.storedBytes)} stored, key ID ${memory.keyId})`;
}

/** The commands that take the host options under `snapshots host`, and refuse them without it. */
const HOST_OPTION_COMMANDS: ReadonlySet<string> = new Set(["init", "save", "restore", "rollback"]);

/** The `base` actions only a host command reaches. */
const HOST_BASE_ACTIONS: ReadonlySet<string> = new Set([
	"checkpoint",
	"publish",
	"release",
	"fetch",
	"ensure",
	"seed",
	"verify",
]);

/**
 * The options only the host commands init, save, restore and rollback take: the guards and channels a host program
 * uses. The same verbs without `host` refuse them, so a guard is never ignored.
 */
const HOST_ONLY_FLAGS: ReadonlySet<string> = new Set([
	"--expect",
	"--expect-generation",
	"--head-must-be",
	"--skip-unacknowledged",
	"--expect-base",
	"--expect-raw-sha256",
	"--expect-compact-sha256",
	"--scan-secrets-file",
	"--encryption-key-file",
	"--base-encryption-key-file",
	"--json-events",
	"--turn",
	"--helper-base-id",
	"--mount-helper-image-dir",
	"--mount-helper-slot-dir",
	"--attach-disk",
	"--sleep",
	"--memory-into",
	"--memory-encryption-key-file",
	"--memory-snapshot",
]);

function stoppedError(signal: StopSignal): SnapshotError {
	return new SnapshotError({
		code: "aborted",
		message:
			`Stopped by ${signal} before it finished. Any checkpoint it held was released and nothing was reported as done; ` +
			`if it got as far as updating the chain head, \`${APP_NAME} snapshots head\` shows it.`,
		retryable: true,
	});
}

/** The report of a run that a second signal stopped without the cleanup the first one started. */
function stoppedAtOnceError(signal: StopSignal): SnapshotError {
	return new SnapshotError({
		code: "aborted",
		message:
			`Stopped by a second ${signal}, before it finished and before it released any checkpoint it held: the ` +
			`mount helper keeps that copy until it lets it go. If it got as far as updating the chain head, ` +
			`\`${APP_NAME} snapshots head\` shows it.`,
		retryable: true,
	});
}

/**
 * Asks `question` with a `[y/N]` hint and reads one answer: `y` or `yes` (any case) is yes; anything else, an empty
 * line or Ctrl+D is no. Ctrl+C, which the terminal hands to the question instead of sending SIGINT, closes it as a no
 * and calls `onInterrupt`, so the caller can stop as SIGINT would. A `signal` that aborts closes the question, as a
 * no, so nothing keeps reading the terminal after a stop.
 */
export async function confirmOnTerminal(
	question: string,
	streams: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream } = {
		input: process.stdin,
		output: process.stdout,
	},
	signal?: AbortSignal,
	onInterrupt?: () => void,
): Promise<boolean> {
	if (signal?.aborted) return false;
	const rl = createInterface({ input: streams.input, output: streams.output });
	// Input that ends before a line is answered (Ctrl+D, a closed pipe) is a no, not a question left waiting.
	const ended = new Promise<string>((resolve) => rl.once("close", () => resolve("")));
	const onStop = () => rl.close();
	signal?.addEventListener("abort", onStop, { once: true });
	rl.once("SIGINT", () => {
		rl.close();
		onInterrupt?.();
	});
	try {
		return /^y(es)?$/iu.test((await Promise.race([rl.question(`${question} [y/N] `), ended])).trim());
	} catch {
		// Ctrl+D or Ctrl+C at the question is a no.
		return false;
	} finally {
		signal?.removeEventListener("abort", onStop);
		rl.close();
	}
}

/** What `atomic snapshots remove` shows before it removes anything, or after a dry run. */
function describeChainRemoval(report: RemoveSnapshotChainReport): string[] {
	const lines = [
		report.head
			? `Chain ${report.chain} in ${report.storage}: head generation ${report.head.generation} (snapshot ${report.head.snapshotId}, saved ${report.head.updatedAt}), ${report.generations.length} generation(s) kept (${report.generations[0]?.generation ?? report.head.generation}–${report.head.generation}).`
			: `Chain ${report.chain} in ${report.storage} has no head; an earlier removal left ${report.manifestKeys.length} of its manifest(s).`,
		`Removing it deletes ${report.head ? "its head and " : ""}its ${report.manifestKeys.length} manifest(s). \`${APP_NAME} snapshots cleanup\` then deletes about ${formatBytesHuman(report.reclaimableBytes)} of stored objects that no other chain or prepared base uses.`,
	];
	if (report.keptLayers.length > 0) {
		lines.push(
			`${report.keptLayers.length} of its layer(s) (${formatBytesHuman(keptLayersStoredBytes(report.keptLayers))}) stay, because generations of other chains stack on them.`,
		);
	}
	if (report.worktreeChain === "yes") {
		lines.push(
			`This worktree saves to this chain: removing it needs --force, and the worktree's next save then starts the chain afresh at generation 1.`,
		);
	} else if (report.worktreeChain === "unknown") {
		lines.push(
			`This worktree's marker names this chain, but Atomic can't tell whether it saves to it in this storage: removing it needs --force and leaves the marker as it is. If the worktree's next save then stops with head-missing, run \`${APP_NAME} snapshots save --new-chain\` in it.`,
		);
	}
	return lines;
}

/** A mistake in how a subcommand was called: reported in one line with a pointer to `--help`, exit code 2. */
class SnapshotsUsageError extends Error {
	/** Whether the message already says what to run, so no pointer to `--help` follows it. */
	readonly complete: boolean;
	constructor(message: string, options: { readonly complete?: boolean } = {}) {
		super(message);
		this.complete = options.complete === true;
	}
}

function parseFlagValue(args: readonly string[], index: number, flag: string): string {
	const value = args[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new SnapshotsUsageError(`${flag} requires a value`);
	}
	return value;
}

/** Reads the positive generation number that follows `flag`. */
function parseGenerationValue(args: readonly string[], index: number, flag: string): number {
	const raw = args[index + 1];
	if (raw === undefined) throw new SnapshotsUsageError(`${flag} requires a value`);
	if (!/^\d+$/u.test(raw) || Number(raw) < 1) {
		throw new SnapshotsUsageError(`Invalid ${flag} value "${raw}": expected a positive integer`);
	}
	return Number(raw);
}

/** An error's human line: `Error (code): message`, or `Error: message` for an error without a stable code. */
function errorLine(code: string, message: string): string {
	return code === "error" ? `Error: ${message}` : `Error (${code}): ${message}`;
}

/**
 * What a person reads for an error whose message is `message`. A storage or settings error writes its code into its own
 * message (`summary (code). hint`), and the line names that code in front, so it reads as the error's summary and hint.
 * Any other message is shown as it is.
 */
function humanMessage(error: unknown, message: string): string {
	const passed = passedThrough(error, message);
	if (passed === undefined) return message;
	return passed.hint === "" ? `${passed.summary}.` : `${passed.summary}. ${passed.hint}`;
}

/** The storage or settings error behind `error` whose message is `message`: one that reached the command unchanged. */
function passedThrough(
	error: unknown,
	message: string,
): { readonly summary: string; readonly hint: string } | undefined {
	let current: unknown = error;
	for (let depth = 0; current instanceof Error && depth < 8; depth++) {
		if ((isSnapshotStoreError(current) || isSnapshotConfigError(current)) && current.message === message) {
			return current;
		}
		current = current.cause;
	}
	return undefined;
}

function errorPayload(error: unknown): Record<string, unknown> & {
	readonly code: string;
	readonly message: string;
	readonly retryable: boolean;
} {
	if (isSnapshotError(error)) {
		const { name: _name, ...fields } = error.toJSON();
		return fields;
	}
	return {
		code: isSnapshotConfigError(error) || isSnapshotStoreError(error) ? error.code : "error",
		message: error instanceof Error ? error.message : String(error),
		// Whether running the command again may succeed: a store that throttled or couldn't be reached may answer later.
		retryable: isSnapshotStoreError(error) ? error.retryable : false,
	};
}

/**
 * A restore or rollback report as `--json` prints it: one that ends `conversation-only` (exit 1) always carries an
 * error, so a script reads every failure the same way. Of the reports with no error of their own, only snapshots turned
 * off reaches a command: "older-format" and "kept" come back error-less only to a session opening its worktree
 * (`hadLegacySnapshots`, `allowOverwrite: false`), which no command passes. `snapshots-off` is a code of its own.
 */
function withReportedError(report: SnapshotRestoreReport) {
	if (report.status !== "conversation-only" || report.error !== undefined || report.why !== "snapshots-off") {
		return report;
	}
	return { ...report, error: { code: report.why, message: report.message, retryable: false } };
}

/** What a command had done when the storage throttled it until Atomic gave up. */
const THROTTLED_OUTCOME: Readonly<Partial<Record<string, string>>> = {
	save: "Nothing was saved.",
	restore: "Nothing was restored.",
	rollback: "Nothing was restored.",
	fork: "No new chain was made.",
	cleanup: "Cleanup stopped before it finished.",
};

/**
 * `failure`, when the storage throttled the command `subcommand` until Atomic gave up, with what the command had done
 * and to run it again after a short wait. It keeps the code `throttled` and `retryable`, so a script runs it again too.
 * Only the storage's own error, as it reached the command, gets them: a command that wrote its own words for the
 * failure, such as a save that can't tell whether the storage took its head update, already says what happened.
 */
function withThrottledAdvice<T>(failure: T, subcommand: string | undefined): T | SnapshotError {
	if (
		!(isSnapshotError(failure) || isSnapshotStoreError(failure)) ||
		failure.code !== "throttled" ||
		!failure.retryable
	) {
		return failure;
	}
	if (passedThrough(failure, failure.message) === undefined) return failure;
	const outcome = THROTTLED_OUTCOME[subcommand ?? ""];
	return new SnapshotError({
		code: "throttled",
		message: `${humanMessage(failure, failure.message)} ${outcome !== undefined ? `${outcome} ` : ""}Wait a minute, then run the command again.`,
		retryable: true,
		cause: failure,
	});
}

function isUnusableStorageCode(code: string | undefined): code is SnapshotErrorCode {
	return code !== undefined && UNUSABLE_STORAGE_ERROR_CODES.has(code);
}

/** Every key `atomic snapshots status --json` prints, so a missing value is an explicit `null`, never a missing key. */
const STATUS_JSON_KEYS = [
	"on",
	"active",
	"source",
	"configError",
	"storage",
	"storageType",
	"storageSource",
	"baseStorage",
	"baseStorageType",
	"baseStorageSource",
	"chain",
	"chainSource",
	"availableEngine",
	"fsType",
	"imageFormat",
	"imageSizeBytes",
	"imageSizeBytesSource",
	"maxDiffBytes",
	"maxDiffBytesSource",
	"chunkSizeBytes",
	"chunkSizeBytesSource",
	"compression",
	"compressionSource",
	"keepGenerations",
	"keepGenerationsSource",
	"baseCacheDir",
	"imageDir",
	"mountHelper",
	"turnEndSupported",
	"turnEndNote",
	"quickCopy",
	"quickCopyNote",
	"behind",
	"removedSettings",
	"credential",
	"last",
	"imageInOtherFolder",
	"notMounted",
] as const satisfies readonly (keyof SnapshotStatusReport)[];

/** The line `status --check` and `on` print to stderr as the mount check starts, which takes seconds on Windows. */
function mountCheckStartLine(imageDir: string): string {
	return `Checking that this machine can mount a worktree image in "${imageDir}"${process.platform === "win32" ? " (about 10 seconds on Windows)" : ""}...`;
}

/** The `Mount check:` line of `status --check` and `on`. */
function mountCheckLine(mountCheck: SnapshotMountCheck): string {
	if (mountCheck.ok === null) return `Mount check: ${mountCheck.message}`;
	// An ASCII separator: Windows PowerShell 5.1 shows a dash outside ASCII in captured output as other characters.
	return `Mount check: ${mountCheck.ok ? "ok" : "failed"} (${mountCheck.ms} ms) - ${mountCheck.message}`;
}

function statusJson(
	status: SnapshotStatusReport,
	extra: Readonly<Record<"worktree" | "cache" | "check" | "checkError" | "mountCheck" | "leftoverCopies", unknown>>,
): Record<string, unknown> {
	const json: Record<string, unknown> = {};
	for (const key of STATUS_JSON_KEYS) json[key] = status[key] ?? null;
	return { ...json, ...extra };
}

/** Subcommands that act on one worktree and take `--worktree <dir>` in place of the current directory. */
const WORKTREE_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"status",
	"save",
	"head",
	"init",
	"list",
	"rollback",
	"fork",
]);

/**
 * The folder a mount at `mountPoint` would cover while this process (and the shell that started it) is inside it, on
 * systems where a shell keeps its old folder after something is mounted over it. The folders are compared by their
 * real path, as the system reports the current folder (on macOS the temporary folder under `/var` is reported under
 * `/private/var`). `mountPoint`'s own name is kept: a link there is not a folder a worktree is mounted on, and the
 * mount refuses it.
 */
function mountCoversShell(mountPoint: string): string | undefined {
	if (process.platform === "win32") return undefined;
	const target = resolve(mountPoint);
	const realTarget = inRealParent(target);
	const shellCwd = realPathOr(process.cwd());
	return shellCwd === realTarget || shellCwd.startsWith(`${realTarget}${sep}`) ? target : undefined;
}

/** `path` with the folders that hold it replaced by their real path, or `path` as it is when they can't be resolved. */
function inRealParent(path: string): string {
	const parent = dirname(path);
	return parent === path ? path : join(realPathOr(parent), basename(path));
}

/** The real path of `path`, or `path` resolved as it is when a part of it doesn't exist or can't be read. */
function realPathOr(path: string): string {
	try {
		return realPathSync(path);
	} catch {
		return resolve(path);
	}
}

/** Whether `folder` is where a file system is mounted (its device differs from its parent's). */
async function isMountPoint(folder: string): Promise<boolean> {
	try {
		const [self, parent] = await Promise.all([stat(folder), stat(dirname(folder))]);
		return self.dev !== parent.dev;
	} catch {
		return false;
	}
}

/** `args` without `flag` and the value after it. */
function withoutFlag(args: readonly string[], flag: string): readonly string[] {
	const at = args.indexOf(flag);
	return at < 0 ? args : [...args.slice(0, at), ...args.slice(at + 2)];
}

/**
 * The refusal for a command that must detach the worktree image while the shell that ran it is inside the worktree,
 * which keeps the image busy. It gives the command to run from the parent folder instead.
 */
function shellInsideWorktreeError(
	command: string,
	args: readonly string[],
	dirFlag: string,
	worktree: string,
	ranIn: string,
) {
	return new SnapshotError({
		code: "busy",
		message: `Your shell is inside the worktree ${worktree}, so its image can't be detached for this. Run it from outside instead: \`${commandFromOutside(command, args, dirFlag, worktree, ranIn)}\`.`,
		retryable: false,
	});
}

/** Options whose value is a file or folder path, which a command run from another folder must give in full. */
const PATH_VALUED_OPTIONS: ReadonlySet<string> = new Set([
	"--image",
	"--base-image",
	"--into",
	"--credential-file",
	"--base-credential-file",
	"--from-credential-file",
	"--mount-helper",
	"--mount-helper-image-dir",
	"--mount-helper-slot-dir",
	"--scan-secrets-file",
	"--encryption-key-file",
	"--base-encryption-key-file",
	"--memory-into",
	"--memory-encryption-key-file",
]);

/** A path option's value given in full from `ranIn`; `--expect` only when it names a file there, as it is read. */
function pathFromOutside(option: string | undefined, value: string, ranIn: string): string {
	if (option !== undefined && PATH_VALUED_OPTIONS.has(option)) return resolve(ranIn, value);
	if (option === "--expect" && expectFileAt(value, ranIn) !== undefined) return resolve(ranIn, value);
	return value;
}

/**
 * The command that runs `command` (for example `atomic snapshots save`) with `args` on `worktree` from the folder that
 * holds it. Path values the person typed relative to `ranIn`, the folder the command ran in, are given in full, because
 * they'd mean another file there.
 */
function commandFromOutside(
	command: string,
	args: readonly string[],
	dirFlag: string,
	worktree: string,
	ranIn: string,
): string {
	const rest = args
		.slice(1)
		.map((arg, i, all) => pathFromOutside(i > 0 ? all[i - 1] : undefined, arg, ranIn))
		.map((arg) => quoteShellWord(arg))
		.join(" ");
	return commandInFolder(
		dirname(worktree),
		`${command}${rest ? ` ${rest}` : ""} ${dirFlag} ${quoteShellWord(worktree)}`,
	);
}

/**
 * A folder as the engine writes it into a suggested command (`quoteShellWord`): a POSIX single-quoted word, whose `'`
 * is written `'\''`, a PowerShell single-quoted word, whose `'` is doubled, a double-quoted word, or a bare word.
 */
const ENGINE_QUOTED_WORD = String.raw`(?:'[^']*'(?:\\''[^']*')*|"(?:[^"\\]|\\.)*"|'(?:[^'\u2018-\u201b]|['\u2018-\u201b]{2})*'|[^\s\x60'"]+)`;

function replacePhraseToDelimiter(
	text: string,
	options: {
		readonly marker: string;
		readonly suffixes?: readonly string[];
		readonly optionalLeadingCharCode?: number;
		readonly delimiter: string;
		readonly replacement: string;
		readonly global: boolean;
	},
): string {
	const { marker, suffixes = [""], optionalLeadingCharCode, delimiter, replacement, global } = options;
	let cursor = 0;
	let searchFrom = 0;
	let output = "";
	let changed = false;
	while (searchFrom <= text.length) {
		const idx = text.indexOf(marker, searchFrom);
		if (idx === -1) break;
		const afterMarker = idx + marker.length;
		let matchedSuffixLength = -1;
		for (const suffix of suffixes) {
			if (text.startsWith(suffix, afterMarker)) {
				matchedSuffixLength = suffix.length;
				break;
			}
		}
		if (matchedSuffixLength === -1) {
			searchFrom = idx + 1;
			continue;
		}
		const end = text.indexOf(delimiter, afterMarker + matchedSuffixLength);
		if (end === -1) break;
		const start =
			optionalLeadingCharCode !== undefined && idx > cursor && text.charCodeAt(idx - 1) === optionalLeadingCharCode
				? idx - 1
				: idx;
		output += text.slice(cursor, start) + replacement;
		changed = true;
		cursor = end + delimiter.length;
		searchFrom = cursor;
		if (!global) break;
	}
	return changed ? output + text.slice(cursor) : text;
}

/**
 * A refusal to detach the worktree for `fork --new-chain`, in fork's words: the engine's busy text suggests saving,
 * and `save --force`, which fork doesn't take. It gives the fork command to run from outside the worktree instead,
 * and says so first when the shell running fork is inside it.
 */
function forkBusyError(error: SnapshotError, args: readonly string[], worktree: string, ranIn: string): SnapshotError {
	const shellInside = mountCoversShell(worktree);
	// With the shell inside, the sentence added below gives the command; otherwise this one does.
	const forkFromOutside =
		shellInside === undefined
			? `run \`${commandFromOutside(`${APP_NAME} snapshots fork`, args, "--worktree", worktree, ranIn)}\``
			: "fork it from outside the worktree";
	const withoutSentenceForce = replacePhraseToDelimiter(error.message, {
		marker: "To detach anyway, run `atomic snapshots save --force`: ",
		optionalLeadingCharCode: 0x20,
		delimiter: ".",
		replacement: "",
		global: false,
	});
	const withoutParenForce = replacePhraseToDelimiter(withoutSentenceForce, {
		marker: "; to detach anyway, run `atomic snapshots save --force` (",
		delimiter: ")",
		replacement: "",
		global: false,
	});
	const message = withoutParenForce
		.replace(
			new RegExp(
				String.raw`run \x60atomic snapshots save --worktree ${ENGINE_QUOTED_WORD}\x60 from outside the worktree`,
				"u",
			),
			() => forkFromOutside,
		)
		.replace("then save again.", "then run the fork again.");
	return new SnapshotError({
		code: "busy",
		message:
			shellInside === undefined
				? message
				: `${message} Your shell is inside the worktree; to fork it from outside instead, run \`${commandFromOutside(`${APP_NAME} snapshots fork`, args, "--worktree", shellInside, ranIn)}\`.`,
		retryable: error.retryable,
		cause: error,
	});
}

/** The refusal to change an untrusted project's settings; `orGlobal` offers the global settings when they can be changed. */
function untrustedProjectMessage(orGlobal: string): string {
	return (
		"This project is not trusted, so Atomic won't change its .atomic/settings.json. Open Atomic in this folder " +
		`and choose to trust the project${orGlobal}.`
	);
}

/**
 * The line `status` starts with when no storage check ran: what is requested, from where, and whether anything is
 * being saved. `on` ends with it when nothing is being saved.
 */
function snapshotsStateLine(
	state: {
		readonly on: boolean;
		readonly active: boolean;
		readonly configError?: { readonly code: string } | undefined;
		readonly removedSettings?: readonly { readonly key: string }[] | undefined;
	},
	requestLabel: string,
): string {
	if (state.on && !state.active) {
		const storageState =
			state.configError?.code === "no-storage" || state.configError === undefined
				? "not configured"
				: state.configError.code === "access-denied"
					? "not writable"
					: `invalid (${state.configError.code})`;
		return `Requested: on (${requestLabel}) · Storage: ${storageState} · Snapshots: off, nothing is being saved`;
	}
	if (!state.on && state.removedSettings?.some((removed) => removed.key === "snapshots.enabled")) {
		return "Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off";
	}
	return `Snapshots: ${state.active ? "on" : "off"} (${requestLabel})`;
}

/**
 * Why `snapshots.on`, just saved as `saved`, isn't what applies here, in a sentence that names what overrides it and how
 * to use the setting; `undefined` when it applies. `requested` is read leniently, so an invalid unrelated setting
 * doesn't hide it. Only the environment, or trusted project settings over global settings, rank above the file `on`
 * and `off` write.
 */
function onOverrideNotice(
	saved: boolean,
	requested: { readonly on: boolean; readonly source: SnapshotSettingLayer },
	env: NodeJS.ProcessEnv,
	cwd: string,
): string | undefined {
	if (requested.on === saved) return undefined;
	const kept = requested.on ? "on" : "off";
	const wanted = saved ? "on" : "off";
	return requested.source === "env"
		? `${ENV_SNAPSHOTS}=${env[ENV_SNAPSHOTS]?.trim()} in this shell keeps snapshots ${kept} here; unset it to use the setting.`
		: `The project settings in ${join(cwd, ".atomic", "settings.json")} keep snapshots ${kept} here; run \`${APP_NAME} snapshots ${wanted} --project\` to turn them ${wanted} here too.`;
}

/**
 * Why the storage just saved as `saved` isn't the one used here, as {@link onOverrideNotice} words it. The overriding
 * value isn't shown: an environment variable that doesn't parse as a storage URL may carry a credential.
 */
function storageOverrideNotice(
	saved: string,
	requested: { readonly storage?: string; readonly source: SnapshotSettingLayer },
	cwd: string,
): string | undefined {
	if (requested.storage === saved) return undefined;
	return requested.source === "env"
		? `${ENV_SNAPSHOTS_STORAGE} in this shell sets another storage here; unset it to use the setting.`
		: `The project settings in ${join(cwd, ".atomic", "settings.json")} set another storage here; run \`${APP_NAME} snapshots storage --project ${quoteShellWord(saved)}\` to use this one here too.`;
}

/** The stderr line `base create` prints as each step of preparing a base starts. */
function baseProgressLine(step: SnapshotBaseProgress, repo: string | undefined, ref: string | undefined): string {
	switch (step.phase) {
		case "copying-image":
			return "Copying the source image...";
		case "creating-image":
			return `Creating a ${formatBytesHuman(step.bytes ?? 0)} disk image...`;
		case "checking-out":
			return `Checking out ${repo ?? "the repository"}${ref !== undefined ? ` at ${ref}` : ""}...`;
		case "running-setup":
			return "Running setup in the image...";
		case "reusing":
			return `Base ${step.baseId} already holds this; reusing it...`;
		case "hashing":
			return "Hashing the image (it reads the whole image, so a large one takes a while)...";
		case "packing":
			return "Packing the image for upload...";
		case "uploading":
			return `Uploading ${formatBytesHuman(step.bytes ?? 0)}...`;
		case "caching":
			return "Caching the base on this machine...";
	}
}

/** A duration for people: milliseconds under a second, then seconds with one decimal ("10.2 s"). */
function formatDuration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/** A value given inline: JSON when it parses, otherwise the text itself. */
function parseJsonOrText(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

/**
 * Lets a snapshots command piped into a reader such as head end quietly: once the reader closes the pipe, output that can no longer be
 * delivered is dropped instead of crashing with an unhandled `write EPIPE`. Any other stream error is thrown as before.
 */
export function endQuietlyWhenReaderCloses(stream: NodeJS.WritableStream & { destroy(): void }): void {
	stream.on("error", (error: NodeJS.ErrnoException) => {
		if (error.code !== "EPIPE") throw error;
		stream.destroy();
	});
}

/**
 * Engine messages serve the SDK too: they offer `--force (force: true)` and suggest a bare
 * `atomic snapshots restore --force`. On the command line, name only the flag, and only for a command that takes it,
 * and suggest the command that was run, with `--force`.
 */
function commandLineText(
	message: string,
	typedArgs: readonly string[],
	ranIn: string,
	env: NodeJS.ProcessEnv | undefined,
): string {
	// A host command is spelled `host VERB`.
	const subcommand = (typedArgs[0] === "host" ? typedArgs[1] : typedArgs[0]) ?? "";
	let text =
		subcommand === "save" || subcommand === "restore" || subcommand === "rollback"
			? message.replace(/ \(force: true(?: in the SDK)?\)/gu, "")
			: replacePhraseToDelimiter(
					replacePhraseToDelimiter(message, {
						marker: " or pass --force",
						suffixes: [" (force: true) to ", " (force: true in the SDK) to ", " to "],
						optionalLeadingCharCode: 0x2c,
						delimiter: ".",
						replacement: ".",
						global: true,
					}),
					{
						marker: "Pass --force",
						suffixes: [" (force: true) to ", " to "],
						optionalLeadingCharCode: 0x20,
						delimiter: ".",
						replacement: "",
						global: true,
					},
				)
					// A restore the message gives in full is a command of its own, whatever command refused.
					.replace(/(\x60atomic snapshots restore [^\x60]*\x60) \(force: true(?: in the SDK)?\)/gu, "$1");
	// A command run from inside a busy worktree can name it from outside instead.
	text = text.replace(
		"Change directory outside the worktree, close running processes inside it, and retry.",
		"Change directory outside the worktree (or pass --worktree <dir>), close running processes inside it, and retry.",
	);
	if (subcommand === "restore" || subcommand === "rollback") {
		const forced = typedArgs.includes("--force") ? typedArgs : [...typedArgs, "--force"];
		const rerun = [
			`${APP_NAME} snapshots`,
			...suggestedArgs(
				forced.filter((arg) => arg !== "--json"),
				env,
			).map((arg) => quoteShellWord(arg)),
		];
		// A callback keeps `$` sequences in the suggested command literal.
		const suggested = `\`${rerun.join(" ")}\``;
		// The engine names the restore or rollback it would force: the head, or a generation or snapshot.
		text = text.replace(
			new RegExp(
				String.raw`\x60atomic snapshots (?:restore|rollback)(?: --chain ${ENGINE_QUOTED_WORD})?(?: --(?:generation|snapshot) ${ENGINE_QUOTED_WORD})?(?: --(?:into|worktree) ${ENGINE_QUOTED_WORD})? --force(?: --into ${ENGINE_QUOTED_WORD})?\x60`,
				"gu",
			),
			() => suggested,
		);
	}
	return withTypedStorageOptions(text, typedArgs, ranIn, env);
}

/**
 * The options that pick the storage and mount helper a command works with, as a command without `host` takes them: the
 * key file and mount helper folder options are a host's own.
 */
const STORAGE_OPTIONS = [
	"--storage",
	"--credential-file",
	"--base-storage",
	"--base-credential-file",
	"--mount-helper",
] as const;

/** Of the storage options and `--snapshots`, the ones each command a message suggests takes. */
const SUGGESTED_COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
	save: [...STORAGE_OPTIONS, "--snapshots"],
	restore: [...STORAGE_OPTIONS, "--snapshots"],
	fork: STORAGE_OPTIONS,
	list: ["--storage", "--credential-file"],
};

/** Whether the options typed on the command line are used: `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` doesn't leave them out. */
function typedOptionsUsed(env: NodeJS.ProcessEnv | undefined): boolean {
	try {
		return parseAllowedSettingsSources(env ?? process.env)?.has("cli") ?? true;
	} catch {
		return false;
	}
}

/** The longest suggested command `rewriteSuggestedCommands` reads; text past it is left as it is. */
const MAX_SUGGESTED_COMMAND_LENGTH = 8192;

/**
 * `text` with each `atomic snapshots save`, `restore`, `fork` or `list` command it suggests (between backticks) replaced
 * by what `rewrite` returns for it, given its verb and its words as the engine quotes them (`quoteShellWord`). It reads
 * the text once, forward, a word at a time, so its time grows only with the text's length.
 */
function rewriteSuggestedCommands(
	text: string,
	rewrite: (command: string, verb: string, words: readonly string[]) => string,
): string {
	const prefix = "\x60atomic snapshots ";
	let out = "";
	let from = 0;
	for (let at = text.indexOf(prefix); at !== -1; at = text.indexOf(prefix, at + 1)) {
		if (at < from) continue;
		const verb = ["save", "restore", "fork", "list"].find((name) => {
			const after = text[at + prefix.length + name.length];
			return text.startsWith(name, at + prefix.length) && (after === " " || after === "\x60");
		});
		if (verb === undefined) continue;
		const limit = Math.min(text.length, at + MAX_SUGGESTED_COMMAND_LENGTH);
		const words: string[] = [];
		let i = at + prefix.length + verb.length;
		while (i < limit && text[i] === " ") {
			const end = engineWordEnd(text, i + 1, limit);
			if (end === undefined) break;
			words.push(text.slice(i + 1, end));
			i = end;
		}
		if (i >= limit || text[i] !== "\x60") continue;
		out += text.slice(from, at) + rewrite(text.slice(at, i + 1), verb, words);
		from = i + 1;
	}
	return out + text.slice(from);
}

/**
 * Where the word starting at `start` ends, as `quoteShellWord` writes one: single-quoted (a POSIX `'\''` or a
 * PowerShell `''` inside), double-quoted (with backslash escapes), or bare. `undefined` when there is no word there, or
 * it doesn't end before `limit`.
 */
function engineWordEnd(text: string, start: number, limit: number): number | undefined {
	const first = text[start];
	if (first === "'") {
		for (let i = start + 1; i < limit; i++) {
			if (text[i] !== "'") continue;
			if (text.startsWith("\\''", i + 1)) i += 3;
			else if (text[i + 1] === "'") i += 1;
			else return i + 1;
		}
		return undefined;
	}
	if (first === '"') {
		for (let i = start + 1; i < limit; i++) {
			if (text[i] === "\\") i += 1;
			else if (text[i] === '"') return i + 1;
		}
		return undefined;
	}
	let i = start;
	while (i < limit && !/[\s\x60'"]/u.test(text[i]!)) i += 1;
	return i > start ? i : undefined;
}

/**
 * The storage URL `value` of `--storage` or `--base-storage` as a command a message suggests may name it: its canonical
 * form, which never holds the credentials a typed URL can carry, or `undefined` when it has none.
 */
function suggestedStorageUrl(option: string, value: string): string | undefined {
	try {
		return parseSnapshotStorageUrl(
			value,
			"cli",
			option === "--base-storage" ? "snapshots.baseStorage" : "snapshots.storage",
		).canonicalUrl;
	} catch {
		return undefined;
	}
}

/** The options that set a snapshot setting from the command line, each with whether it takes a value. */
const CLI_SETTING_OPTIONS: ReadonlyMap<string, boolean> = new Map([
	["--snapshots", false],
	["--no-snapshots", false],
	["--storage", true],
	["--credential-file", true],
	["--base-storage", true],
	["--base-credential-file", true],
	["--from-storage", true],
	["--from-credential-file", true],
	["--encryption-key-file", true],
	["--base-encryption-key-file", true],
	["--mount-helper", true],
	["--mount-helper-image-dir", true],
	["--mount-helper-slot-dir", true],
]);

/**
 * `args`, typed on the command line, as a command a message suggests may give them: without the setting options when
 * `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` leaves the command line out (`env`), since the command never used them, and with
 * each storage URL in its canonical form, or left out when it has none. Every other word stays.
 */
function suggestedArgs(args: readonly string[], env: NodeJS.ProcessEnv | undefined): string[] {
	const used = typedOptionsUsed(env);
	const shown: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const takesValue = CLI_SETTING_OPTIONS.get(arg);
		if (takesValue === undefined) {
			shown.push(arg);
			continue;
		}
		const value = takesValue ? args[i + 1] : undefined;
		if (takesValue) i += 1;
		if (!used) continue;
		if (arg === "--storage" || arg === "--base-storage" || arg === "--from-storage") {
			const url = value === undefined ? undefined : suggestedStorageUrl(arg, value);
			if (url !== undefined) shown.push(arg, url);
		} else shown.push(arg, ...(value !== undefined ? [value] : []));
	}
	return shown;
}

/**
 * `text` with each `atomic snapshots save`, `restore`, `fork` or `list` command it suggests given the storage options
 * the person typed (`typedArgs`) that the command takes, so it works with the same storage from any folder. A path is
 * given in full, as the command that ran used it: with `--worktree`, relative to `ranIn`, the folder the command ran
 * in; otherwise a credential file from the folder whose settings it read (the `--into` folder when there is one, else
 * `ranIn`), and the mount helper from this process's folder. An option the suggested command already names keeps its
 * value there. A key file option, which only a host command takes, is said after them: the setting that names the same
 * file, or that only a host command reads a base encrypted with it.
 */
function withTypedStorageOptions(
	text: string,
	typedArgs: readonly string[],
	ranIn: string,
	env: NodeJS.ProcessEnv | undefined,
): string {
	// Options typed on the command line that `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` leaves out were never used: no suggested
	// command repeats them.
	if (!typedOptionsUsed(env)) return text;
	const host = typedArgs[0] === "host";
	const subcommand = (host ? HOST_VERBS.get(typedArgs[1] ?? "")?.[0] : typedArgs[0]) ?? "";
	// The last of a repeated option is the one the command parsed.
	const typedValue = (option: string): string | undefined => {
		const at = typedArgs.lastIndexOf(option);
		return at > 0 ? typedArgs[at + 1] : undefined;
	};
	const worktreeNamed = WORKTREE_SUBCOMMANDS.has(subcommand) && typedValue("--worktree") !== undefined;
	const into = typedValue("--into");
	const settingsFolder = into !== undefined ? resolve(into) : ranIn;
	const asUsed = (option: string, value: string): string | undefined =>
		option === "--storage" || option === "--base-storage"
			? suggestedStorageUrl(option, value)
			: worktreeNamed && PATH_VALUED_OPTIONS.has(option)
				? resolve(ranIn, value)
				: option === "--mount-helper"
					? resolve(value)
					: resolveSnapshotLocalPath(value, settingsFolder);
	const typed: string[][] = [];
	for (let i = 0; i < typedArgs.length; i++) {
		const arg = typedArgs[i]!;
		const value = typedArgs[i + 1];
		if (arg === "--snapshots") typed.push([arg]);
		else if ((STORAGE_OPTIONS as readonly string[]).includes(arg) && value !== undefined) {
			const used = asUsed(arg, value);
			if (used !== undefined) typed.push([arg, used]);
			i += 1;
		}
	}
	const keyFile = typedValue("--encryption-key-file");
	const baseKeyFile = typedValue("--base-encryption-key-file");
	if (typed.length === 0 && keyFile === undefined && baseKeyFile === undefined) return text;
	let suggested = 0;
	const withOptions = rewriteSuggestedCommands(text, (command, verb, words) => {
		suggested += 1;
		const takes = SUGGESTED_COMMAND_OPTIONS[verb]!;
		// A quoted word is a value, never an option, whatever it holds.
		const added = typed.filter(([option]) => takes.includes(option!) && !words.includes(option!)).flat();
		if (added.length === 0) return command;
		return `${command.slice(0, -1)} ${added.map((word) => quoteShellWord(word)).join(" ")}\``;
	});
	if (suggested === 0) return withOptions;
	// The key options are a host's own, so a suggested command reads the key from the settings instead: never the key.
	const subject = suggested === 1 ? "That command doesn't" : "Those commands don't";
	const notes = [
		...(keyFile !== undefined
			? [
					`${subject} take --encryption-key-file: first set snapshots.encryption to ` +
						`${JSON.stringify({ mode: "aes-256-gcm", keyFile: resolve(ranIn, keyFile) })} in your settings.`,
				]
			: []),
		...(baseKeyFile !== undefined
			? [
					`${subject} take --base-encryption-key-file: only \`atomic snapshots host\` commands read a base ` +
						"encrypted with it.",
				]
			: []),
	].filter((note) => !withOptions.includes(note));
	return notes.length === 0 ? withOptions : `${withOptions} ${notes.join(" ")}`;
}

/** The file `--expect RAW` names, relative to `ranIn`, the folder the command ran in; `undefined` when there is none. */
function expectFileAt(raw: string, ranIn: string): string | undefined {
	const path = resolve(ranIn, raw);
	return existsSync(path) && statSync(path).isFile() ? path : undefined;
}

/**
 * `--expect`: the path of a file holding the expected record, or the record itself (JSON, else plain text). A relative
 * path is read from `ranIn`, the folder the command ran in, never from the worktree.
 */
function parseExpectArg(raw: string, ranIn: string): unknown {
	const file = expectFileAt(raw, ranIn);
	const text = file !== undefined ? readTextFileSync(file) : raw;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

/** The flags that name the base a host expects: `--expect-base`, `--expect-raw-sha256` and `--expect-compact-sha256`. */
const EXPECT_BASE_FLAGS = {
	"--expect-base": "baseId",
	"--expect-raw-sha256": "rawSha256",
	"--expect-compact-sha256": "compactSha256",
} as const;

type ExpectBaseFlags = { -readonly [K in keyof ExpectedSnapshotBase]?: string };

function isExpectBaseFlag(arg: string): arg is keyof typeof EXPECT_BASE_FLAGS {
	return Object.hasOwn(EXPECT_BASE_FLAGS, arg);
}

/** The expected base the flags name, or `undefined` when none was given; the base ID and raw SHA-256 go together. */
function expectBaseOption(flags: ExpectBaseFlags, command: string): ExpectedSnapshotBase | undefined {
	if (flags.baseId === undefined && flags.rawSha256 === undefined && flags.compactSha256 === undefined)
		return undefined;
	if (flags.baseId === undefined || flags.rawSha256 === undefined) {
		throw new SnapshotsUsageError(`"${command}" needs --expect-base <baseId> and --expect-raw-sha256 <hex> together`);
	}
	return {
		baseId: flags.baseId,
		rawSha256: flags.rawSha256,
		...(flags.compactSha256 !== undefined ? { compactSha256: flags.compactSha256 } : {}),
	};
}

/** Reads the whole number of 0 or more that follows `flag`. */
function parseCountValue(args: readonly string[], index: number, flag: string): number {
	const raw = args[index + 1];
	if (raw === undefined) throw new SnapshotsUsageError(`${flag} requires a value`);
	if (!/^\d+$/u.test(raw)) throw new SnapshotsUsageError(`Invalid ${flag} value "${raw}": expected a whole number`);
	return Number(raw);
}

export async function runSnapshotsCommand(args: readonly string[], context: SnapshotsCommandContext): Promise<number> {
	const out = context.stdout ?? ((line: string) => console.log(line));
	const errOut = context.stderr ?? ((line: string) => console.error(line));
	const signals: SnapshotsCommandSignals = context.signals ?? process;
	const stop = new AbortController();
	let stoppedBy: StopSignal | undefined;
	let finishedDespiteStop = false;
	const onStopSignal = (signal: StopSignal): void => {
		if (stoppedBy !== undefined) {
			// A second signal while the first one's cleanup runs: stop now, still with the one report a run prints.
			// Exiting here doesn't wait for whatever the first signal is waiting for.
			if (signals === process) {
				const failure = errorPayload(stoppedAtOnceError(signal));
				if (args.includes("--json-events")) out(JSON.stringify({ type: "result", error: failure }));
				else if (args.includes("--json")) out(JSON.stringify({ error: failure }, null, 2));
				else errOut(errorLine(failure.code, failure.message));
				process.exit(STOP_EXIT_CODE[signal]);
			}
			return;
		}
		stoppedBy = signal;
		stop.abort(stoppedError(signal));
	};
	signals.on("SIGTERM", onStopSignal);
	signals.on("SIGINT", onStopSignal);
	const hostVerb = args[0] === "host" ? (args[1] ?? "") : undefined;
	try {
		let commandArgs = args;
		if (hostVerb !== undefined) {
			if (hostVerb === "" || hostVerb === "--help" || hostVerb === "-h" || hostVerb === "help") {
				(context.stdout ?? ((line: string) => console.log(line)))(HOST_HELP.trimEnd());
				return 0;
			}
			const command = HOST_VERBS.get(hostVerb);
			if (command === undefined) throw new SnapshotsUsageError(`Unknown snapshots host command "${hostVerb}"`);
			commandArgs = [...command, ...args.slice(2)];
		}
		let cwd = context.cwd;
		const worktreeAt = commandArgs.indexOf("--worktree");
		if (worktreeAt > 0 && WORKTREE_SUBCOMMANDS.has(commandArgs[0] ?? "")) {
			cwd = resolve(context.cwd, parseFlagValue(commandArgs, worktreeAt, "--worktree"));
			// A relative path the person typed names a file in the folder the command ran in, not in the worktree.
			commandArgs = [...commandArgs.slice(0, worktreeAt), ...commandArgs.slice(worktreeAt + 2)].map((arg, i, all) =>
				i > 0 && PATH_VALUED_OPTIONS.has(all[i - 1]!) && !arg.startsWith("-") ? resolve(context.cwd, arg) : arg,
			);
		}
		const code = await runSnapshotsSubcommand(
			commandArgs,
			{
				...context,
				cwd,
				signal: stop.signal,
				finishedDespiteStop: () => {
					finishedDespiteStop = true;
				},
				stoppedBy: () => stoppedBy,
				...(hostVerb !== undefined ? { hostVerb } : {}),
			},
			args,
			context.cwd,
		);
		return stoppedBy !== undefined && !finishedDespiteStop ? STOP_EXIT_CODE[stoppedBy] : code;
	} catch (error) {
		if (error instanceof SnapshotsUsageError) {
			const message = error.complete
				? error.message
				: `${error.message}. Run "${APP_NAME} snapshots ${hostVerb !== undefined ? "host " : ""}--help" for usage.`;
			// With --json-events too, a host reads JSON lines, so the refusal is one result line.
			if (args.includes("--json") && args.includes("--json-events")) {
				out(JSON.stringify({ type: "result", error: { code: "usage", message, retryable: false } }));
			} else if (args.includes("--json")) {
				out(JSON.stringify({ error: { code: "usage", message, retryable: false } }, null, 2));
			} else errOut(`Error: ${message}`);
			return 2;
		}
		const failure =
			stoppedBy !== undefined
				? stoppedError(stoppedBy)
				: withThrottledAdvice(error, hostVerb !== undefined ? HOST_VERBS.get(hostVerb)?.[0] : args[0]);
		const payload = errorPayload(failure);
		const message = commandLineText(payload.message, args, context.cwd, context.env);
		if (args.includes("--json-events")) out(JSON.stringify({ type: "result", error: { ...payload, message } }));
		else if (args.includes("--json")) out(JSON.stringify({ error: { ...payload, message } }, null, 2));
		else
			errOut(
				errorLine(
					payload.code,
					commandLineText(humanMessage(failure, payload.message), args, context.cwd, context.env),
				),
			);
		return stoppedBy !== undefined ? STOP_EXIT_CODE[stoppedBy] : 1;
	} finally {
		signals.off("SIGTERM", onStopSignal);
		signals.off("SIGINT", onStopSignal);
	}
}

/** Says once, on standard error, when Windows wouldn't make the worktree folder `folder` refuse new files. */
function warnUnprotectedFolder(folder: string, errOut: (line: string) => void): void {
	const reason = unprotectedWorktreeFolder(folder);
	if (reason !== undefined) errOut(`Warning: ${unprotectedFolderNotice(folder, reason)}`);
}

async function runSnapshotsSubcommand(
	args: readonly string[],
	context: SubcommandContext,
	typedArgs: readonly string[],
	/** The folder the command ran in, which relative paths the person typed are relative to. */
	ranIn: string,
): Promise<number> {
	const out = context.stdout ?? ((line: string) => console.log(line));
	const errOut = context.stderr ?? ((line: string) => console.error(line));
	const subcommand = args[0];
	const cliText = (message: string): string => commandLineText(message, typedArgs, ranIn, context.env);
	/**
	 * How a value is written as JSON: every error in it as the one error shape `--json` prints (`errorPayload`), and
	 * every `message` in command-line words.
	 */
	const cliReplacer = function (this: unknown, key: string, field: unknown): unknown {
		// Before its own toJSON ran: an error a report carries is written as every other error is.
		const original = typeof this === "object" && this !== null ? (this as Record<string, unknown>)[key] : undefined;
		if (original instanceof Error) return errorPayload(original);
		return key === "message" && typeof field === "string" ? cliText(field) : field;
	};
	/** JSON output, with every `message` in command-line words. */
	const cliJson = (value: unknown): string => JSON.stringify(value, cliReplacer, 2);
	/** Prints `failure` as this run's error and returns the exit code `1`. */
	const printFailure = (error: unknown, asJson: boolean): number => {
		const failure = withThrottledAdvice(error, subcommand);
		const payload = errorPayload(failure);
		if (asJson) out(cliJson({ error: payload }));
		else errOut(errorLine(payload.code, cliText(humanMessage(failure, payload.message))));
		return 1;
	};
	const reportFailure = (error: unknown, asJson: boolean): number =>
		// What a signal stopped reports the stop, as the top-level handler does, whatever the step it was in then failed with.
		printFailure(context.signal.aborted ? toSnapshotError(context.signal.reason) : error, asJson);
	/** A run stopped by SIGTERM or SIGINT never reports success, even when its last step finished. */
	const reportIfStopped = (asJson: boolean): number | undefined =>
		context.signal.aborted ? reportFailure(toSnapshotError(context.signal.reason), asJson) : undefined;
	/**
	 * A fork's outcome. A fork that published the new chain but couldn't mount it in `folder` fails (exit 1), so a
	 * script never takes the chain as mounted, and says how to mount it.
	 */
	const reportForked = (
		forked: ForkSnapshotReport,
		done: string,
		folder: string,
		/** The options of the fork that the mount needs too: where the chain is stored, its path options, and `--verify-base`. */
		mountOptions: {
			readonly storage?: string;
			readonly baseStorage?: string;
			readonly paths: Readonly<Partial<Record<keyof typeof FORK_MOUNT_PATH_OPTIONS, string>>>;
			readonly verifyBase?: boolean;
		},
		asJson: boolean,
	): number => {
		const stopped = reportIfStopped(asJson);
		if (stopped !== undefined) return stopped;
		const unmounted = forked.restored?.status === "conversation-only" ? forked.restored : undefined;
		if (unmounted === undefined) {
			out(asJson ? cliJson(forked) : done);
			return 0;
		}
		// The fork turned snapshots on for its own mount, so the command that mounts it does too.
		const worktree = resolve(folder);
		const paths = Object.entries(FORK_MOUNT_PATH_OPTIONS).flatMap(([option, from]) => {
			const value = mountOptions.paths[option as keyof typeof FORK_MOUNT_PATH_OPTIONS];
			if (value === undefined) return [];
			return [option, from === "process" ? resolve(value) : resolveSnapshotLocalPath(value, worktree)];
		});
		const words = [
			"--snapshots",
			"--chain",
			forked.chain,
			"--into",
			worktree,
			...suggestedArgs(
				[
					...(mountOptions.storage !== undefined ? ["--storage", mountOptions.storage] : []),
					...(mountOptions.baseStorage !== undefined ? ["--base-storage", mountOptions.baseStorage] : []),
					...paths,
				],
				context.env,
			),
			...(mountOptions.verifyBase === true ? ["--verify-base"] : []),
		];
		const mount = commandInFolder(
			dirname(resolve(folder)),
			`${APP_NAME} snapshots restore ${words.map((word) => quoteShellWord(word)).join(" ")}`,
		);
		const message = (unmountedText: string): string =>
			`Forked chain ${forked.forkedFrom.chain} generation ${forked.forkedFrom.generation} to the new chain ${forked.chain} ` +
			`(${forked.snapshotId}), but its files couldn't be put in ${worktree}: ${cliText(unmountedText)} ` +
			`Fix that, then run \`${mount}\`.`;
		const code = unmounted.error?.code ?? unmounted.why;
		if (asJson) {
			const retryable = unmounted.error?.retryable ?? false;
			out(cliJson({ ...forked, error: { code, message: message(unmounted.message), retryable } }));
		} else errOut(errorLine(code, message(humanMessage(unmounted.error, unmounted.message))));
		return 1;
	};

	/** The help for this command: `snapshots host --help` for a host command. */
	const help = (context.hostVerb !== undefined ? HOST_HELP : HELP).trimEnd();
	if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
		out(help);
		return 0;
	}
	if (context.hostVerb === undefined) {
		// Host commands have one spelling, under `snapshots host`.
		if (subcommand === "detach" || subcommand === "host-fork") {
			throw new SnapshotsUsageError(`Unknown snapshots subcommand "${subcommand}"`);
		}
		if (subcommand === "base" && HOST_BASE_ACTIONS.has(args[1] ?? "")) {
			throw new SnapshotsUsageError(`Unknown "${APP_NAME} snapshots base" action "${args[1]}"; expected create`);
		}
		// A value never starts with "-", so any host option in the arguments is one the person passed.
		const hostOption = HOST_OPTION_COMMANDS.has(subcommand ?? "")
			? args.find((arg) => HOST_ONLY_FLAGS.has(arg))
			: undefined;
		if (hostOption !== undefined) {
			throw new SnapshotsUsageError(
				`${hostOption} is a host option. Use "${APP_NAME} snapshots host ${subcommand} …"`,
				{ complete: true },
			);
		}
	}
	/** How a message spells this command: `snapshots host save` for a host command. */
	const named = (command: string): string =>
		`${APP_NAME} snapshots ${context.hostVerb !== undefined ? `host ${context.hostVerb}` : command}`;

	const allowedSources = parseAllowedSettingsSources(context.env ?? process.env);
	const globalReadable = allowedSources === undefined || allowedSources.has("global");
	const projectReadable = allowedSources === undefined || allowedSources.has("project");
	let settings: SettingsManager;
	let projectTrusted = false;
	if (globalReadable || projectReadable) {
		projectTrusted = projectReadable ? projectTrust(context.cwd, context.agentDir) : false;
		settings = await SettingsManager.createAsync(context.cwd, context.agentDir, { projectTrusted });
	} else {
		settings = SettingsManager.inMemory();
	}
	/** The ATOMIC_SNAPSHOTS_SETTINGS_SOURCES setting that adds `source` to the sources it names. */
	const sourcesWith = (source: "user" | "project"): string =>
		`${ENV_SNAPSHOTS_SETTINGS_SOURCES}=${[
			...(context.env ?? process.env)
				[ENV_SNAPSHOTS_SETTINGS_SOURCES]!.split(",")
				.map((part) => part.trim())
				.filter((part) => part !== ""),
			source,
		].join(",")}`;
	/**
	 * Why `scope`'s settings file can't be changed here, or `undefined` when it can: a file Atomic doesn't read here
	 * isn't changed. Each refusal offers only fixes that make the command work.
	 */
	const settingsWriteRefusal = (scope: "global" | "project"): string | undefined => {
		if (scope === "global") {
			if (globalReadable) return undefined;
			const orProject =
				projectReadable && projectTrusted ? ", or add --project to change this project's settings" : "";
			return `${ENV_SNAPSHOTS_SETTINGS_SOURCES} leaves out user settings, so Atomic won't change ${join(context.agentDir, "settings.json")} here. Unset ${ENV_SNAPSHOTS_SETTINGS_SOURCES} or add user to it (${sourcesWith("user")})${orProject}.`;
		}
		const orGlobal = globalReadable ? ", or leave out --project to change your global settings" : "";
		if (!projectReadable) {
			return `${ENV_SNAPSHOTS_SETTINGS_SOURCES} leaves out project settings, so Atomic won't change .atomic/settings.json here. Unset ${ENV_SNAPSHOTS_SETTINGS_SOURCES} or add project to it (${sourcesWith("project")})${orGlobal}.`;
		}
		return projectTrusted ? undefined : untrustedProjectMessage(orGlobal);
	};
	/** The layers `on`, `off` and `storage` read what applies here from, besides the settings files. */
	const settingsHere = { env: context.env, cwd: context.cwd, agentDir: context.agentDir };
	/** The storage the highest layer here names, read without resolving the other snapshot settings. */
	const storageRequest = () =>
		resolveSnapshotStorageRequest({
			globalSettings: settings.getGlobalSettings().snapshots as RawSnapshotSettingsInput | undefined,
			projectSettings: settings.getProjectSettings().snapshots as RawSnapshotSettingsInput | undefined,
			projectTrusted: settings.isProjectTrusted(),
			...settingsHere,
		});

	if (subcommand === "status") {
		let check = false;
		let asJson = false;
		const cliLayer: {
			on?: boolean;
			storage?: string;
			baseStorage?: string;
			chain?: string;
			credentialFile?: string;
			baseCredentialFile?: string;
			mountHelper?: string;
		} = {};
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--check") check = true;
			else if (arg === "--json") asJson = true;
			else if (arg === "--snapshots") cliLayer.on = true;
			else if (arg === "--no-snapshots") cliLayer.on = false;
			else if (arg === "--storage") {
				cliLayer.storage = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				cliLayer.baseStorage = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain") {
				cliLayer.chain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				cliLayer.credentialFile = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				cliLayer.baseCredentialFile = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper") {
				cliLayer.mountHelper = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots status": ${arg}`);
			}
		}

		const sourcePaths = { agentDir: context.agentDir, cwd: context.cwd };
		const liveStatus = await snapshotStatusInternal({
			cwd: context.cwd,
			agentDir: context.agentDir,
			env: context.env,
			cli: cliLayer,
		});
		const requestLabel = formatSnapshotSettingSource(liveStatus.source, sourcePaths);

		let config: ReturnType<SettingsManager["getSnapshotStorageConfig"]> | undefined;
		try {
			config = settings.getSnapshotStorageConfig(
				{ env: context.env, cwd: context.cwd, agentDir: context.agentDir, cli: cliLayer },
				{ requireStorageWhenEnabled: false },
			);
		} catch {
			// liveStatus.configError already says why the settings do not resolve.
		}
		let isWorktree = false;
		if (liveStatus.imageDir !== undefined) {
			const { stateDir } = await resolveWorktreeStateDir(liveStatus.imageDir, context.cwd, config);
			isWorktree = (await readChainMarker(stateDir)) !== undefined;
		}
		// Read-only copies a restore of files left attached when its process ended: detached here, as at a session's start.
		const leftoverCopies = isWorktree
			? await detachLeftoverRestoreCopies({ cwd: context.cwd, agentDir: context.agentDir, env: context.env }).catch(
					() => [],
				)
			: [];

		let probe: SnapshotStorageProbeResult | undefined;
		let cacheStats:
			| { readonly dir: string; readonly files: number; readonly bytes: number; readonly maxBytes: number }
			| undefined;
		let checkError: { readonly code: string; readonly message: string } | undefined;
		if (check) {
			try {
				if (config === undefined)
					throw new Error(liveStatus.configError?.message ?? "Snapshot settings do not resolve");
				const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, context.env));
				try {
					probe = await probeSnapshotStorage(store);
					if (store instanceof CachedSnapshotObjectStore) {
						const stats = await store.cacheStats();
						cacheStats = { dir: stats.dir, files: stats.files, bytes: stats.bytes, maxBytes: stats.maxBytes };
					}
				} finally {
					await store.close();
				}
			} catch (error) {
				checkError = errorPayload(error);
			}
		}

		if (check && liveStatus.imageDir !== undefined && !liveStatus.mountHelper && !asJson) {
			errOut(mountCheckStartLine(liveStatus.imageDir));
		}
		const mountCheck =
			check && liveStatus.imageDir !== undefined
				? await checkSnapshotMounting({
						imageDir: liveStatus.imageDir,
						...(liveStatus.mountHelper ? { mountHelper: liveStatus.mountHelper } : {}),
					})
				: undefined;
		const stoppedDuringChecks = reportIfStopped(asJson);
		if (stoppedDuringChecks !== undefined) return stoppedDuringChecks;

		// A check that finds the storage unusable (missing container, refused credentials) means nothing is saved.
		const checkCode = checkError?.code ?? (probe?.ok === false ? probe.errorCode : undefined);
		const shown: SnapshotStatusReport = isUnusableStorageCode(checkCode)
			? {
					...liveStatus,
					active: false,
					configError: { code: checkCode, message: checkError?.message ?? probe?.message ?? "" },
				}
			: liveStatus;

		if (asJson) {
			out(
				JSON.stringify(
					statusJson(shown, {
						worktree: isWorktree,
						cache:
							cacheStats ??
							(config?.cacheDir !== undefined ? { dir: config.cacheDir, maxBytes: config.cacheMaxBytes } : null),
						check: probe ?? null,
						checkError: checkError ?? null,
						mountCheck: mountCheck ?? null,
						leftoverCopies,
					}),
					null,
					2,
				),
			);
		} else {
			if (shown.active && check && checkCode !== undefined) {
				// The settings are usable, but this check couldn't reach or use the storage: nothing saves until it can.
				const storageState = checkCode === "unreachable" ? "unreachable" : `failing (${checkCode})`;
				out(
					`Requested: on (${requestLabel}) · Storage: ${storageState} · Snapshots: not saving until the storage answers`,
				);
			} else {
				out(snapshotsStateLine(shown, requestLabel));
			}
			if (shown.storage !== undefined) {
				out(
					`Snapshot storage: ${shown.storage} (${shown.storageType}, from ${formatSnapshotSettingSource(shown.storageSource ?? "default", sourcePaths)})`,
				);
			} else if (!shown.on) {
				out("Snapshot storage: not configured");
			}
			if (shown.configError !== undefined) out(shown.configError.message);
			if (shown.baseStorage !== undefined) {
				out(
					`Base storage: ${shown.baseStorage} (${shown.baseStorageType}, from ${formatSnapshotSettingSource(shown.baseStorageSource ?? "default", sourcePaths)})`,
				);
			}
			const engine = shown.availableEngine
				? ` | Engine: ${shown.availableEngine} (on ${shown.fsType ?? "this file system"})`
				: "";
			out(
				`Image format: ${shown.imageFormat}${engine}${shown.compression ? ` | Compression: ${shown.compression}` : ""}`,
			);
			if (shown.imageSizeBytes !== undefined && shown.maxDiffBytes !== undefined) {
				out(
					`Limits: imageSizeBytes ${formatBytesHuman(shown.imageSizeBytes)} (${formatSnapshotSettingSource(shown.imageSizeBytesSource ?? "default", sourcePaths)}), ` +
						`maxDiffBytes ${formatBytesHuman(shown.maxDiffBytes)} (${formatSnapshotSettingSource(shown.maxDiffBytesSource ?? "default", sourcePaths)})`,
				);
			}
			// Turn-end saves are a property of a worktree; a plain folder gets the line that says how to make one.
			if (shown.on && isWorktree) {
				out(
					shown.turnEndSupported
						? "Turn-end snapshots: on (after each turn that writes files, and after a reply that runs no tool unless an earlier turn of that reply saved)"
						: `Turn-end snapshots: ${shown.turnEndNote?.replace(/^Turn-end snapshots are /u, "") ?? "off"}`,
				);
			}
			if (shown.on && shown.quickCopyNote !== undefined) out(shown.quickCopyNote);
			if (shown.mountHelper) out(`Mount helper: ${shown.mountHelper}`);
			for (const copy of leftoverCopies) {
				out(
					copy.detached
						? `Detached the read-only copy a stopped restore of files had left at "${copy.folder}".`
						: `A stopped restore of files left a read-only copy attached at "${copy.folder}": ${copy.problem}`,
				);
			}
			if (shown.behind) {
				const folder = quoteShellWord(context.cwd);
				const restore = `${APP_NAME} snapshots restore ${shown.chain !== undefined ? `--chain ${quoteShellWord(shown.chain)} ` : ""}--into ${folder}`;
				out(
					cliText(
						`Warning: this worktree is behind the store head (local generation ${shown.behind.localGeneration}, store head generation ${shown.behind.headGeneration} updated ${shown.behind.headUpdatedAt}). Run \`${restore}\` to pull the newer head, or \`${APP_NAME} snapshots fork --new-chain --worktree ${folder}\` to keep local work separately.`,
					),
				);
			}
			for (const removed of shown.removedSettings ?? []) {
				out(`Removed setting (${removed.key}, ${removed.source}): ${removed.message}`);
			}
			if (shown.last) {
				const enginePart = shown.last.engine ? `, engine ${shown.last.engine}` : "";
				const basePart = shown.last.baseId ? `, base ${shown.last.baseId}` : "";
				out(
					`Last snapshot: ${shown.last.snapshotId} (generation ${shown.last.generation}${enginePart}${basePart}, saved ${shown.last.savedAt})`,
				);
			}
			if (shown.chain && shown.chainSource !== undefined && shown.chainSource !== "default") {
				out(`Chain: ${shown.chain} (${formatSnapshotSettingSource(shown.chainSource, sourcePaths)})`);
			} else if (shown.chain) {
				out(`Chain: ${shown.chain} (this worktree's saved chain; restore elsewhere with --chain ${shown.chain})`);
			} else if (isWorktree) {
				out("Chain: none yet (made on the first save, or pass --chain <chain-id> / ATOMIC_SNAPSHOTS_CHAIN)");
			}
			if (shown.notMounted !== undefined) {
				out(`This folder: ${shown.notMounted.message}`);
			}
			if (!isWorktree && shown.imageInOtherFolder !== undefined) {
				out(`This folder: ${shown.imageInOtherFolder.message}`);
			} else if (!isWorktree) {
				out(
					`This folder: not a snapshot worktree, so nothing here is saved. To make one, prepare a base with \`${APP_NAME} snapshots base create --repo <url>\`, then run \`${APP_NAME} snapshots init --base <baseId> --worktree <empty-folder>\` and \`cd\` into that folder.`,
				);
			}
			if (shown.credential !== undefined) {
				out(`Credential: ${shown.credential.type} (from ${shown.credential.source})`);
			}
			const cacheLine =
				cacheStats ??
				(config?.cacheDir !== undefined ? { dir: config.cacheDir, maxBytes: config.cacheMaxBytes } : undefined);
			if (cacheLine !== undefined) {
				out(`Read-through cache: ${cacheLine.dir} (limit ${Math.round(cacheLine.maxBytes / (1024 * 1024))} MiB)`);
			}
			if (shown.active && !check) {
				out(
					`Run \`${APP_NAME} snapshots status --check\` to test that Atomic can reach and write to this storage and mount worktree images here.`,
				);
			}
			if (probe !== undefined)
				out(`Storage check: ${probe.ok ? "ok" : "failed"} (${probe.latencyMs} ms) - ${probe.message}`);
			if (checkError !== undefined) errOut(`Check failed: ${checkError.message}`);
			if (mountCheck !== undefined) out(mountCheckLine(mountCheck));
			if (check) {
				const storageOk = checkError === undefined && probe?.ok === true;
				out(
					!storageOk || mountCheck?.ok === false
						? "Check: failed"
						: mountCheck?.ok === true
							? "Check: ok"
							: "Check: storage ok; mounting not checked",
				);
			}
		}

		if (check && (checkError !== undefined || !probe?.ok || mountCheck?.ok === false || (shown.on && !shown.active)))
			return 1;
		return 0;
	}

	if (subcommand === "on") {
		let storageUrl: string | undefined;
		let scope: "global" | "project" = "global";
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--storage") {
				storageUrl = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--project") {
				scope = "project";
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots on": ${arg}`);
			}
		}
		const refusal = settingsWriteRefusal(scope);
		if (refusal !== undefined) {
			errOut(`Error: ${refusal}`);
			return 1;
		}

		const sourcePaths = { agentDir: context.agentDir, cwd: context.cwd };
		// The storage the setting uses: the one given, or the one already configured, named with where it comes from
		// when that isn't the file this writes.
		let canonicalStorage: string | undefined;
		let storageText: string;
		if (storageUrl !== undefined) {
			canonicalStorage = parseSnapshotStorageUrl(storageUrl, "cli", "snapshots.storage").canonicalUrl;
			storageText = canonicalStorage;
		} else {
			const configured = storageRequest();
			if (configured.storage === undefined) {
				const onSource = settings.getSnapshotsOnRequest(settingsHere).source;
				const why = snapshotStorageError({ on: false, onSource, storageError: configured.storageError });
				errOut(`Snapshots weren't turned on. ${why.message}`);
				return 1;
			}
			storageText =
				configured.source === scope
					? configured.storage
					: `${configured.storage}, from ${formatSnapshotSettingSource(configured.source, sourcePaths)}`;
		}

		settings.setSnapshotStorageSettings(
			{
				on: true,
				...(canonicalStorage !== undefined ? { storage: canonicalStorage } : {}),
			},
			scope,
		);
		await settings.flush();
		// What applies here: read in full for the checks below, and leniently for the notices, so that another snapshot
		// setting that doesn't resolve can't hide them.
		let effective: ResolvedSnapshotStorageConfig | undefined;
		let unresolved: SnapshotConfigError | undefined;
		try {
			effective = settings.getSnapshotStorageConfig(settingsHere, { requireStorageWhenEnabled: false });
		} catch (error) {
			if (!isSnapshotConfigError(error)) throw error;
			unresolved = error;
		}
		const requested = settings.getSnapshotsOnRequest(settingsHere);
		const overridden = [
			onOverrideNotice(true, requested, context.env ?? process.env, context.cwd),
			canonicalStorage !== undefined
				? storageOverrideNotice(canonicalStorage, storageRequest(), context.cwd)
				: undefined,
		].filter((notice) => notice !== undefined);
		out(
			overridden.length === 0 && unresolved === undefined
				? `Snapshots turned on in ${scope} settings (storage: ${storageText}).`
				: `Saved snapshots on in ${scope} settings (storage: ${storageText}).${overridden.map((notice) => ` ${notice}`).join("")}`,
		);
		// A stop that came meanwhile is reported once the saved setting is said, before any warning or check.
		const stoppedAfterSave = reportIfStopped(false);
		if (stoppedAfterSave !== undefined) return stoppedAfterSave;
		if (effective === undefined) {
			errOut(
				`Warning: Atomic can't read the snapshot settings here, so nothing is saved until they're fixed: ${unresolved?.message} Check again with \`${APP_NAME} snapshots status --check\`.`,
			);
			const label = formatSnapshotSettingSource(requested.source, sourcePaths);
			out(snapshotsStateLine({ on: requested.on, active: false, configError: unresolved }, label));
			return 0;
		}
		if (effective.active) {
			let problem: string | undefined;
			try {
				const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(effective, context.env));
				try {
					const probe = await probeSnapshotStorage(store);
					if (!probe.ok) problem = probe.message;
				} finally {
					await store.close();
				}
			} catch (error) {
				problem = errorPayload(error).message;
			}
			const stoppedDuringProbe = reportIfStopped(false);
			if (stoppedDuringProbe !== undefined) return stoppedDuringProbe;
			if (problem !== undefined) {
				errOut(
					`Warning: Atomic can't use this storage yet, so nothing is saved until it can: ${problem} Check again with \`${APP_NAME} snapshots status --check\`.`,
				);
			}
		}
		if (!effective.mountHelper) errOut(mountCheckStartLine(effective.imageDir));
		const mountCheck = await checkSnapshotMounting({
			imageDir: effective.imageDir,
			...(effective.mountHelper ? { mountHelper: effective.mountHelper } : {}),
		});
		const stoppedDuringMountCheck = reportIfStopped(false);
		if (stoppedDuringMountCheck !== undefined) return stoppedDuringMountCheck;
		if (mountCheck.ok === false) {
			errOut(
				`Warning: ${mountCheck.message} Until then, Atomic can't make, restore or save worktrees. Check again with \`${APP_NAME} snapshots status --check\`.`,
			);
		} else {
			out(mountCheckLine(mountCheck));
		}
		if (!effective.active) {
			const label = formatSnapshotSettingSource(effective.onSource, sourcePaths);
			out(snapshotsStateLine({ ...effective, configError: effective.storageError }, label));
		}
		return 0;
	}

	if (subcommand === "off") {
		let scope: "global" | "project" = "global";
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--project") scope = "project";
			else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots off": ${arg}`);
			}
		}
		const refusal = settingsWriteRefusal(scope);
		if (refusal !== undefined) {
			errOut(`Error: ${refusal}`);
			return 1;
		}
		settings.setSnapshotStorageSettings({ on: false }, scope);
		await settings.flush();
		const overridden = onOverrideNotice(
			false,
			settings.getSnapshotsOnRequest(settingsHere),
			context.env ?? process.env,
			context.cwd,
		);
		out(
			overridden === undefined
				? `Snapshots turned off in ${scope} settings.`
				: `Saved snapshots off in ${scope} settings. ${overridden}`,
		);
		// A stop that came meanwhile is reported once the saved setting is said, as `on` does.
		const stopped = reportIfStopped(false);
		if (stopped !== undefined) return stopped;
		return 0;
	}

	if (subcommand === "storage") {
		let urlArg: string | undefined;
		let scope: "global" | "project" = "global";
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--project") scope = "project";
			else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else if (arg.startsWith("-")) {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots storage": ${arg}`);
			} else if (urlArg === undefined) {
				urlArg = arg;
			} else {
				throw new SnapshotsUsageError(`Unexpected argument for "${APP_NAME} snapshots storage": ${arg}`);
			}
		}
		if (!urlArg) throw new SnapshotsUsageError(`"${APP_NAME} snapshots storage" needs a storage URL`);
		const refusal = settingsWriteRefusal(scope);
		if (refusal !== undefined) {
			errOut(`Error: ${refusal}`);
			return 1;
		}
		try {
			const parsed = parseSnapshotStorageUrl(urlArg, "cli", "snapshots.storage");
			settings.setSnapshotStorageSettings({ storage: parsed.canonicalUrl }, scope);
			await settings.flush();
			const overridden = storageOverrideNotice(parsed.canonicalUrl, storageRequest(), context.cwd);
			out(
				`Saved snapshot storage ${parsed.canonicalUrl} (${parsed.storageType}) in ${scope} settings.${overridden !== undefined ? ` ${overridden}` : ""}`,
			);
			// A stop that came meanwhile is reported once the saved setting is said, as `on` does.
			const stopped = reportIfStopped(false);
			if (stopped !== undefined) return stopped;
			return 0;
		} catch (error) {
			return reportFailure(error, false);
		}
	}

	if (subcommand === "base") {
		const action = args[1];
		if (!action || action === "--help" || action === "-h") {
			out(help);
			return 0;
		}

		if (action === "create") {
			let asJson = false;
			let repoUrl: string | undefined;
			let ref: string | undefined;
			let sourceImagePath: string | undefined;
			let sizeBytes: number | undefined;
			let envHash: string | undefined;
			let storageOverride: string | undefined;
			let credFileOverride: string | undefined;
			let baseStorageOverride: string | undefined;
			let baseCredFileOverride: string | undefined;
			let rebuild = false;
			for (let i = 2; i < args.length; i++) {
				const arg = args[i]!;
				if (arg === "--json") asJson = true;
				else if (arg === "--rebuild") rebuild = true;
				else if (arg === "--repo") {
					repoUrl = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--ref") {
					ref = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--source-image") {
					sourceImagePath = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--size") {
					const raw = parseFlagValue(args, i, arg);
					i += 1;
					if (!/^\d+$/u.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
						throw new SnapshotsUsageError(
							`Invalid --size value "${raw}": expected a positive whole number of bytes`,
						);
					}
					sizeBytes = Number(raw);
				} else if (arg === "--env-hash") {
					envHash = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--storage") {
					storageOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--credential-file") {
					credFileOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--base-storage") {
					baseStorageOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--base-credential-file") {
					baseCredFileOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--help" || arg === "-h") {
					out(help);
					return 0;
				} else {
					throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots base create": ${arg}`);
				}
			}
			if (rebuild && (repoUrl === undefined || sourceImagePath !== undefined)) {
				throw new SnapshotsUsageError(
					"--rebuild replaces the stored base of a --repo source, so it needs --repo and can't be used with --source-image: " +
						"a base packaged from --source-image is never looked up by its source, so there is no stored base to replace. " +
						"Pass --repo <url|path> (with --ref <ref>), or leave --rebuild out",
				);
			}
			try {
				const res = await prepareSnapshotBaseInternal({
					repoUrl,
					ref,
					sourceImagePath,
					imageSizeBytes: sizeBytes,
					envHash,
					...(rebuild ? { rebuild: true } : {}),
					agentDir: context.agentDir,
					env: context.env,
					...(asJson
						? {}
						: {
								onProgress: (step: SnapshotBaseProgress) =>
									errOut(baseProgressLine(step, displayedBaseRepoUrl(repoUrl), ref)),
							}),
					cli: {
						...(storageOverride ? { storage: storageOverride } : {}),
						...(credFileOverride ? { credentialFile: credFileOverride } : {}),
						...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
						...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					},
				});
				const stopped = reportIfStopped(asJson);
				if (stopped !== undefined) return stopped;
				if (asJson) {
					out(
						JSON.stringify(
							{
								base: res.base,
								localBasePath: res.localBasePath,
								reused: res.reused,
								...(res.replacedBaseId !== undefined ? { replacedBaseId: res.replacedBaseId } : {}),
							},
							null,
							2,
						),
					);
				} else {
					const commit = res.base.head !== undefined ? ` from commit ${res.base.head.slice(0, 12)}` : "";
					const replaced =
						res.replacedBaseId !== undefined
							? `, replacing base ${res.replacedBaseId} for this source; worktrees made from ${res.replacedBaseId} keep using it`
							: "";
					out(
						`${res.reused ? `reused base ${res.base.baseId}, prepared before${commit}` : `created base ${res.base.baseId}`} (${res.base.imageFormat}, ${formatBytesHuman(res.base.compactBytes)} stored, cached at ${res.localBasePath})${replaced}`,
					);
				}
				return 0;
			} catch (error) {
				return reportFailure(error, asJson);
			}
		}

		if (action === "verify") {
			let asJson = false;
			let all = false;
			for (let i = 2; i < args.length; i++) {
				const arg = args[i]!;
				if (arg === "--json") asJson = true;
				else if (arg === "--all") all = true;
				else if (arg === "--help" || arg === "-h") {
					out(help);
					return 0;
				} else {
					throw new SnapshotsUsageError(`Unknown option for "${named("base verify")}": ${arg}`);
				}
			}
			const config = settings.getSnapshotStorageConfig(
				{ env: context.env, cwd: context.cwd, agentDir: context.agentDir },
				{ requireStorageWhenEnabled: false },
			);
			const result = await verifyLocalBaseCache(config.baseCacheDir, { all });
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) {
				out(JSON.stringify({ baseCacheDir: config.baseCacheDir, ...result }, null, 2));
			} else if (result.cached === 0) {
				out(`No base images are cached in ${config.baseCacheDir}.`);
			} else {
				const notDue = result.cached - result.checked;
				out(
					`Checked ${result.checked} of ${result.cached} cached base image(s) in ${config.baseCacheDir}: ${result.valid} intact, ${result.evicted} removed because they no longer matched their recorded hash (they are downloaded again when needed).` +
						(notDue > 0
							? ` ${notDue} ${notDue === 1 ? "was" : "were"} checked in the last 24 hours and ${notDue === 1 ? "isn't" : "aren't"} due yet; run \`${named("base verify")} --all\` to check ${notDue === 1 ? "it" : "them"} now.`
							: ""),
				);
			}
			return 0;
		}

		if (action === "ensure" || action === "seed") {
			const target = args[2];
			if (target === "--help" || target === "-h") {
				out(help);
				return 0;
			}
			if (!target || target.startsWith("-")) {
				throw new SnapshotsUsageError(
					`"${named(`base ${action}`)}" needs a ${action === "ensure" ? "base ID" : "base image file or base ID"}`,
				);
			}
			let asJson = false;
			let verifyBase = false;
			let storageOverride: string | undefined;
			let credFileOverride: string | undefined;
			let baseStorageOverride: string | undefined;
			let baseCredFileOverride: string | undefined;
			let encryptionKeyFile: string | undefined;
			let baseEncryptionKeyFile: string | undefined;
			for (let i = 3; i < args.length; i++) {
				const arg = args[i]!;
				if (arg === "--json") asJson = true;
				else if (arg === "--verify-base" && action === "ensure") verifyBase = true;
				else if (arg === "--storage") {
					storageOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--credential-file") {
					credFileOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--base-storage") {
					baseStorageOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--base-credential-file") {
					baseCredFileOverride = parseFlagValue(args, i, arg);
					i += 1;
				} else if (arg === "--encryption-key-file") {
					encryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
					i += 1;
				} else if (arg === "--base-encryption-key-file") {
					baseEncryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
					i += 1;
				} else if (arg === "--help" || arg === "-h") {
					out(help);
					return 0;
				} else {
					throw new SnapshotsUsageError(`Unknown option for "${named(`base ${action}`)}": ${arg}`);
				}
			}
			try {
				if (action === "seed" && existsSync(target)) {
					const seeded = await prepareSnapshotBaseInternal({
						sourceImagePath: target,
						agentDir: context.agentDir,
						env: context.env,
						cli: {
							...(storageOverride ? { storage: storageOverride } : {}),
							...(credFileOverride ? { credentialFile: credFileOverride } : {}),
							...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
							...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
							...encryptionKeyFileLayer(encryptionKeyFile, baseEncryptionKeyFile),
						},
					});
					const stopped = reportIfStopped(asJson);
					if (stopped !== undefined) return stopped;
					if (asJson) out(JSON.stringify({ base: seeded.base, localBasePath: seeded.localBasePath }, null, 2));
					else out(`seeded base ${seeded.base.baseId} at ${seeded.localBasePath}`);
					return 0;
				}
				const ensured = await ensureSnapshotBaseInternal({
					baseId: target,
					verifyBase,
					agentDir: context.agentDir,
					env: context.env,
					cli: {
						...(storageOverride ? { storage: storageOverride } : {}),
						...(credFileOverride ? { credentialFile: credFileOverride } : {}),
						...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
						...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
						...encryptionKeyFileLayer(encryptionKeyFile, baseEncryptionKeyFile),
					},
				});
				const stopped = reportIfStopped(asJson);
				if (stopped !== undefined) return stopped;
				if (asJson) {
					out(
						JSON.stringify(
							{ base: ensured.base, localBasePath: ensured.localBasePath, cacheHit: ensured.cacheHit },
							null,
							2,
						),
					);
				} else {
					out(
						`ensured base ${ensured.base.baseId} (${ensured.cacheHit ? "cache hit" : "downloaded"}) at ${ensured.localBasePath}`,
					);
				}
				return 0;
			} catch (error) {
				return reportFailure(error, asJson);
			}
		}

		if (action === "checkpoint" || action === "publish" || action === "release" || action === "fetch") {
			let asJson = false;
			let imagePath: string | undefined;
			let handleText: string | undefined;
			let output: string | undefined;
			let expectRawSha256: string | undefined;
			let expectCompactSha256: string | undefined;
			let scanSecretsFile: string | undefined;
			const metadata: { envHash?: string; repoUrl?: string; head?: string; blueprintHash?: string } = {};
			const layer: { -readonly [K in keyof SnapshotSdkOptions]?: SnapshotSdkOptions[K] } = {};
			const fetchBaseId = action === "fetch" ? args[2] : undefined;
			if (action === "fetch" && (!fetchBaseId || fetchBaseId.startsWith("-"))) {
				if (fetchBaseId === "--help" || fetchBaseId === "-h") {
					out(help);
					return 0;
				}
				throw new SnapshotsUsageError(`"${named("base fetch")}" needs a base ID`);
			}
			// Each action takes only the settings it uses: the helper for the helper's copy, storage to publish or fetch.
			const talksToHelper = action !== "fetch";
			const usesStorage = action === "publish" || action === "fetch";
			for (let i = action === "fetch" ? 3 : 2; i < args.length; i++) {
				const arg = args[i]!;
				const value = () => {
					const v = parseFlagValue(args, i, arg);
					i += 1;
					return v;
				};
				if (arg === "--json") asJson = true;
				else if (arg === "--image" && action === "checkpoint") imagePath = value();
				else if (arg === "--handle" && (action === "publish" || action === "release")) handleText = value();
				else if (arg === "--output" && action === "fetch") output = value();
				else if (arg === "--expect-raw-sha256" && action === "fetch") expectRawSha256 = value();
				else if (arg === "--expect-compact-sha256" && action === "fetch") expectCompactSha256 = value();
				else if (arg === "--env-hash" && action === "publish") metadata.envHash = value();
				else if (arg === "--repo-url" && action === "publish") metadata.repoUrl = value();
				else if (arg === "--head" && action === "publish") metadata.head = value();
				else if (arg === "--blueprint-hash" && action === "publish") metadata.blueprintHash = value();
				else if (arg === "--scan-secrets-file" && action === "publish") scanSecretsFile = resolve(ranIn, value());
				else if (arg === "--compression" && action === "publish")
					layer.compression = value() as SnapshotSdkOptions["compression"];
				else if (arg === "--mount-helper" && talksToHelper) layer.mountHelper = value();
				else if (arg === "--mount-helper-image-dir" && action === "checkpoint") layer.mountHelperImageDir = value();
				else if (arg === "--storage" && usesStorage) layer.storage = value();
				else if (arg === "--credential-file" && usesStorage) layer.credentialFile = value();
				else if (arg === "--base-storage" && usesStorage) layer.baseStorage = value();
				else if (arg === "--base-credential-file" && usesStorage) layer.baseCredentialFile = value();
				else if (arg === "--encryption-key-file" && usesStorage)
					layer.encryption = encryptionKeyFileLayer(resolve(ranIn, value())).encryption;
				else if (arg === "--base-encryption-key-file" && usesStorage)
					layer.baseEncryption = encryptionKeyFileLayer(undefined, resolve(ranIn, value())).baseEncryption;
				else if (arg === "--help" || arg === "-h") {
					out(help);
					return 0;
				} else {
					throw new SnapshotsUsageError(`Unknown option for "${named(`base ${action}`)}": ${arg}`);
				}
			}
			const hostOptions = { cli: layer, agentDir: context.agentDir, env: context.env, signal: context.signal };
			try {
				if (action === "checkpoint") {
					if (!imagePath) {
						throw new SnapshotsUsageError(`"${named("base checkpoint")}" needs --image <path>`);
					}
					const ckpt = await checkpointSnapshotBase({ ...hostOptions, imagePath });
					// Reported even after a stop: only this handle lets the mount helper release the copy it now keeps.
					if (asJson) out(JSON.stringify(ckpt, null, 2));
					else {
						const handle = JSON.stringify(ckpt.handle ?? null);
						out(`checkpoint kept by the mount helper as ${handle}`);
						out(
							`Publish it with \`${APP_NAME} snapshots host publish --handle ${quoteShellWord(handle)}\`, or let the helper delete it with \`${APP_NAME} snapshots host release --handle ${quoteShellWord(handle)}\`.`,
						);
					}
					return 0;
				}
				if (action === "publish" || action === "release") {
					if (handleText === undefined) {
						throw new SnapshotsUsageError(`"${named(`base ${action}`)}" needs --handle <handle>`);
					}
					const handle = parseJsonOrText(handleText);
					if (action === "release") {
						const released = await releaseSnapshotBaseCheckpoint({ ...hostOptions, handle });
						const stopped = reportIfStopped(asJson);
						if (stopped !== undefined) return stopped;
						if (asJson) out(JSON.stringify(released, null, 2));
						else out(released.alreadyReleased ? "the mount helper had already released it" : "released");
						return 0;
					}
					const published = await publishSnapshotBaseFromHandle({
						...hostOptions,
						handle,
						...metadata,
						...(scanSecretsFile !== undefined ? { scanSecretsFile } : {}),
					});
					const stopped = reportIfStopped(asJson);
					if (stopped !== undefined) return stopped;
					if (asJson) out(JSON.stringify(published, null, 2));
					else
						out(
							`${published.reused ? "base already published" : "published base"} ${published.base.baseId} (${published.base.imageFormat}, ${formatBytesHuman(published.base.compactBytes)} stored)`,
						);
					return 0;
				}
				if (!output || !expectRawSha256) {
					throw new SnapshotsUsageError(
						`"${named("base fetch")}" needs --output <path> and --expect-raw-sha256 <hex>`,
					);
				}
				const fetched = await fetchSnapshotBase({
					...hostOptions,
					output,
					expected: {
						baseId: fetchBaseId!,
						rawSha256: expectRawSha256,
						...(expectCompactSha256 !== undefined ? { compactSha256: expectCompactSha256 } : {}),
					},
				});
				const stopped = reportIfStopped(asJson);
				if (stopped !== undefined) return stopped;
				if (asJson) out(JSON.stringify(fetched, null, 2));
				else
					out(
						`${fetched.alreadyPresent ? "already in place" : "fetched"} base ${fetched.base.baseId} at ${fetched.path}`,
					);
				return 0;
			} catch (error) {
				if (error instanceof SnapshotsUsageError) throw error;
				return reportFailure(error, asJson);
			}
		}

		throw new SnapshotsUsageError(`Unknown "${APP_NAME} snapshots base" action "${action}"; expected create`);
	}

	if (subcommand === "init") {
		let asJson = false;
		let force = false;
		let baseId: string | undefined;
		let chainOverride: string | undefined;
		let imagePath: string | undefined;
		let expectValue: unknown;
		let expectGeneration: number | undefined;
		let headMustBe: number | undefined;
		let mountHelperOverride: string | undefined;
		const helperDirs: { mountHelperImageDir?: string; mountHelperSlotDir?: string } = {};
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		let encryptionKeyFile: string | undefined;
		let baseEncryptionKeyFile: string | undefined;
		const expectBaseFlags: ExpectBaseFlags = {};
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--force") force = true;
			else if (arg === "--base") {
				baseId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--encryption-key-file") {
				encryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--base-encryption-key-file") {
				baseEncryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--expect") {
				expectValue = parseExpectArg(parseFlagValue(args, i, arg), ranIn);
				i += 1;
			} else if (arg === "--expect-generation" || arg === "--head-must-be") {
				const value = parseCountValue(args, i, arg);
				if (value !== 0) {
					throw new SnapshotsUsageError(
						`${arg} on init must be 0: a new worktree starts at generation 0, before its chain has a head`,
					);
				}
				if (arg === "--expect-generation") expectGeneration = value;
				else headMustBe = value;
				i += 1;
			} else if (arg === "--mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper-image-dir" || arg === "--mount-helper-slot-dir") {
				helperDirs[arg === "--mount-helper-image-dir" ? "mountHelperImageDir" : "mountHelperSlotDir"] = resolve(
					ranIn,
					parseFlagValue(args, i, arg),
				);
				i += 1;
			} else if (isExpectBaseFlag(arg)) {
				expectBaseFlags[EXPECT_BASE_FLAGS[arg]] = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${named("init")}": ${arg}`);
			}
		}
		if (!baseId) throw new SnapshotsUsageError(`"${named("init")}" needs --base <baseId>`);
		const expectBase = expectBaseOption(expectBaseFlags, named("init"));
		const shellInside = mountCoversShell(context.cwd);
		if (shellInside !== undefined) {
			errOut(
				`Error: Atomic would mount the worktree image over ${shellInside}, the folder your shell is in. Your shell would keep showing the empty folder underneath, and edits made there would never be saved. Run it from another folder instead: \`${commandInFolder(dirname(context.cwd), `${APP_NAME} snapshots init --base ${quoteShellWord(baseId)} --worktree ${quoteShellWord(context.cwd)}`)}\`, then \`${changeFolderCommand(context.cwd)}\`.`,
			);
			return 1;
		}
		try {
			const res = await initSnapshotWorktreeInternal({
				cwd: context.cwd,
				baseId,
				imagePath,
				...(force ? { force: true } : {}),
				agentDir: context.agentDir,
				env: context.env,
				signal: context.signal,
				...(expectValue !== undefined ? { expect: expectValue } : {}),
				...(expectGeneration !== undefined ? { expectGeneration } : {}),
				...(headMustBe !== undefined ? { headMustBe } : {}),
				...(expectBase !== undefined ? { expectBase } : {}),
				cli: {
					...(chainOverride !== undefined ? { chain: chainOverride } : {}),
					...(storageOverride ? { storage: storageOverride } : {}),
					...(credFileOverride ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					...encryptionKeyFileLayer(encryptionKeyFile, baseEncryptionKeyFile),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
					...helperDirs,
				},
			});
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) out(cliJson(res));
			else out(`initialized worktree on chain ${res.chain} from base ${res.base.baseId} at ${res.mountPoint}`);
			warnUnprotectedFolder(res.mountPoint, errOut);
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "save") {
		let asJson = false;
		let jsonEvents = false;
		let scanSecretsFile: string | undefined;
		let newChain = false;
		let full = false;
		let force = false;
		let chainOverride: string | undefined;
		let baseId: string | undefined;
		let imagePath: string | undefined;
		let baseImagePath: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		let encryptionKeyFile: string | undefined;
		let baseEncryptionKeyFile: string | undefined;
		let mountHelperOverride: string | undefined;
		const helperDirs: { mountHelperImageDir?: string; mountHelperSlotDir?: string } = {};
		let turn: string | undefined;
		let helperBaseId: string | undefined;
		let headMustBe: number | undefined;
		let onOverride: boolean | undefined;
		let sleep = false;
		let memoryKeyFile: string | undefined;
		let memorySnapshot: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--json-events") jsonEvents = true;
			else if (arg === "--sleep") sleep = true;
			else if (arg === "--memory-encryption-key-file") {
				memoryKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--memory-snapshot") {
				memorySnapshot = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--snapshots") onOverride = true;
			else if (arg === "--no-snapshots") onOverride = false;
			else if (arg === "--head-must-be") {
				headMustBe = parseCountValue(args, i, arg);
				i += 1;
			} else if (arg === "--scan-secrets-file") {
				scanSecretsFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--new-chain") newChain = true;
			else if (arg === "--full") full = true;
			else if (arg === "--force") force = true;
			else if (arg === "--chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base") {
				baseId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-image") {
				baseImagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--encryption-key-file") {
				encryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--base-encryption-key-file") {
				baseEncryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper-image-dir" || arg === "--mount-helper-slot-dir") {
				helperDirs[arg === "--mount-helper-image-dir" ? "mountHelperImageDir" : "mountHelperSlotDir"] = resolve(
					ranIn,
					parseFlagValue(args, i, arg),
				);
				i += 1;
			} else if (arg === "--turn") {
				turn = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--helper-base-id") {
				helperBaseId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${named("save")}": ${arg}`);
			}
		}

		const memory = memoryImageFlags(named("save"), { flag: "--sleep", given: sleep }, memoryKeyFile, memorySnapshot);
		if (force) {
			errOut(
				"--force: where this save detaches the worktree (on Windows without a shadow copy, or on macOS when the image folder can't clone files), it detaches it even if programs are using it, and those programs lose their open files and fail their writes." +
					" A save from a clone, a shadow copy or a quick copy doesn't detach the worktree, so --force changes nothing there.",
			);
		}
		const saveOptions = {
			cwd: context.cwd,
			newChain,
			...(full ? { full: true } : {}),
			...(force ? { force: true } : {}),
			baseId,
			imagePath,
			baseImagePath,
			...(turn !== undefined ? { turn } : {}),
			...(helperBaseId !== undefined ? { helperBaseId } : {}),
			...(headMustBe !== undefined ? { headMustBe } : {}),
			agentDir: context.agentDir,
			env: context.env,
			signal: context.signal,
			...(scanSecretsFile !== undefined ? { scanSecretsFile } : {}),
			...(memory !== undefined
				? {
						memory: {
							keyFile: memory.keyFile,
							...(memory.snapshotId !== undefined ? { snapshotId: memory.snapshotId } : {}),
						},
					}
				: {}),
			...(jsonEvents
				? {
						onEvent: (event: SnapshotSaveEvent) =>
							out(
								JSON.stringify({
									type: "event",
									event: event.type,
									generation: event.generation,
									...(event.attestation !== undefined ? { attestation: event.attestation } : {}),
								}),
							),
					}
				: {}),
			cli: {
				...(onOverride !== undefined ? { on: onOverride } : {}),
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
				...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				...encryptionKeyFileLayer(encryptionKeyFile, baseEncryptionKeyFile),
				...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				...helperDirs,
			},
		};
		// Without a quick copy the worktree can't stay mounted while it saves: the save detaches it, saves, and mounts it
		// again, as a save on macOS or Windows does. When the shell running this or another program keeps the worktree
		// busy, the save pauses it briefly to copy its image instead, as the save at the end of a session does.
		const attempt = await saveSnapshotOrDetachToSave(saveSnapshotInternal, { ...saveOptions, reason: "manual" });
		let saved = attempt.report;
		if (attempt.detachedToSave) {
			const shellInside = mountCoversShell(context.cwd);
			if (!saved.saved && saved.error.code === "busy" && shellInside !== undefined) {
				saved = {
					...saved,
					error: new SnapshotError({
						code: "busy",
						message: `${saved.error.message} Your shell is inside the worktree; to save it from outside instead, run \`${commandFromOutside(named("save"), suggestedArgs(args, context.env), "--worktree", shellInside, ranIn)}\`.`,
						retryable: saved.error.retryable,
						cause: saved.error,
					}),
				};
			}
		}
		if (!saved.saved) saved = { ...saved, error: withThrottledAdvice(saved.error, subcommand) };
		// A stopped save never reports success: a head update that already committed stays, and `head` shows it.
		const report: SnapshotSaveReport =
			context.signal.aborted && !(saved.saved === false && saved.error.code === "aborted")
				? { saved: false, omitted: [], error: toSnapshotError(context.signal.reason), ms: saved.ms }
				: saved;
		if (jsonEvents) {
			out(JSON.stringify({ type: "result", ...(JSON.parse(JSON.stringify(report, cliReplacer)) as object) }));
			return report.saved ? 0 : 1;
		}
		if (asJson) {
			out(cliJson(report));
			return report.saved ? 0 : 1;
		}
		if (report.saved && report.unchanged) {
			out(
				`Nothing changed since generation ${report.generation} on chain ${report.chain}; nothing uploaded. Restore elsewhere with: ${APP_NAME} snapshots restore --chain ${report.chain} --into <empty-folder>`,
			);
			return 0;
		}
		if (report.saved) {
			// The engine's own fallback reason is for --json and bug reports; people get what it means.
			const engineNote = report.fallbackReason
				? ` (${report.engine}: this file system can't report which blocks changed, so Atomic compared them all)`
				: ` (${report.engine})`;
			out(
				`saved ${report.snapshotId} on chain ${report.chain} generation ${report.generation}${engineNote}, ${formatBytesHuman(report.uploadedBytes)} uploaded; restore elsewhere with: ${APP_NAME} snapshots restore --chain ${report.chain} --into <empty-folder>`,
			);
			if (report.memory !== undefined) out(memoryImageText("saved", report.memory));
			if (report.forcedWhileInUse?.length) {
				errOut(
					`--force detached the worktree while these programs used it; they lost their open files: ${report.forcedWhileInUse.join(", ")}.`,
				);
			}
			if (report.lowDiskSpace) errOut(`Warning: ${lowDiskSpaceNotice(report.lowDiskSpace)}`);
			if (report.noRoomForSaveCopy) {
				errOut(`Warning: ${noRoomForSaveCopyNotice(report.noRoomForSaveCopy)}`);
			}
			if (report.writtenWhileDetached) errOut(`Warning: ${writtenWhileDetachedNotice(report.writtenWhileDetached)}`);
			if (report.unprotectedFolder) {
				errOut(
					`Warning: ${unprotectedFolderNotice(report.unprotectedFolder.folder, report.unprotectedFolder.reason)}`,
				);
			}
			return 0;
		}
		errOut(errorLine(report.error.code, cliText(humanMessage(report.error, report.error.message))));
		return 1;
	}

	if (subcommand === "head") {
		let asJson = false;
		let onOverride: boolean | undefined;
		let chainOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--snapshots") onOverride = true;
			else if (arg === "--no-snapshots") onOverride = false;
			else if (arg === "--chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots head": ${arg}`);
			}
		}
		const report = await snapshotHeadInternal({
			cwd: context.cwd,
			agentDir: context.agentDir,
			env: context.env,
			cli: {
				...(onOverride !== undefined ? { on: onOverride } : {}),
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
				...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
			},
		});
		const stopped = reportIfStopped(asJson);
		if (stopped !== undefined) return stopped;
		if (!report.saved && !report.chain) {
			out(
				asJson
					? cliJson(report)
					: `head: unknown (no snapshot chain)${report.error ? `: ${cliText(report.error.message)}` : "."}`,
			);
			return 1;
		}
		const unverified = report.saved ? undefined : report.omitted.find((omission) => omission.reason === "unverified");
		const cliAllowed = allowedSources === undefined || allowedSources.has("cli");
		const validatedCliStorage = (
			raw: string | undefined,
			field: "snapshots.storage" | "snapshots.baseStorage",
		): string | undefined => {
			if (!cliAllowed || raw === undefined) return undefined;
			try {
				return parseSnapshotStorageUrl(raw, "cli", field).canonicalUrl;
			} catch {
				return undefined;
			}
		};
		let cliUnmountedMessage: string | undefined;
		if (!report.saved && unverified?.message === WORKTREE_UNMOUNTED_SINCE_SAVE) {
			const worktree = resolve(context.cwd);
			const activeStorage = validatedCliStorage(storageOverride, "snapshots.storage");
			const activeBaseStorage = validatedCliStorage(baseStorageOverride, "snapshots.baseStorage");
			const sharedFlags = [
				...(cliAllowed && onOverride === true ? ["--snapshots"] : []),
				"--chain",
				report.chain,
				...(activeStorage !== undefined ? ["--storage", activeStorage] : []),
				...(cliAllowed && credFileOverride !== undefined
					? ["--credential-file", resolveSnapshotLocalPath(credFileOverride, ranIn)]
					: []),
				...(activeBaseStorage !== undefined ? ["--base-storage", activeBaseStorage] : []),
				...(cliAllowed && baseCredFileOverride !== undefined
					? ["--base-credential-file", resolveSnapshotLocalPath(baseCredFileOverride, ranIn)]
					: []),
			];
			const rawRestore = `${APP_NAME} snapshots restore ${[...sharedFlags, "--into", worktree]
				.map((word) => quoteShellWord(word))
				.join(" ")}`;
			const resolvedRanIn = resolve(ranIn);
			const insideWorktree = resolvedRanIn === worktree || resolvedRanIn.startsWith(`${worktree}${sep}`);
			const restoreCmd = insideWorktree ? commandInFolder(dirname(worktree), rawRestore) : rawRestore;
			const saveCmd = `${APP_NAME} snapshots save ${[...sharedFlags, "--worktree", worktree]
				.map((word) => quoteShellWord(word))
				.join(" ")}`;
			cliUnmountedMessage =
				"The worktree image was unmounted since the last save (by `umount`, detaching, a restart, or a crash), which rewrites part of it, so Atomic can't tell whether its files changed. " +
				`Mount it again with \`${restoreCmd}\` and run \`${saveCmd}\`, which stores only what changed.`;
		}
		const cliReport =
			!report.saved && cliUnmountedMessage !== undefined
				? {
						...report,
						omitted: report.omitted.map((omission) =>
							omission === unverified ? { ...omission, message: cliUnmountedMessage } : omission,
						),
					}
				: report;
		if (asJson) {
			out(cliJson(cliReport));
		} else if (report.saved && report.snapshotId === null) {
			out(
				`head: nothing saved yet (chain ${report.chain}), and nothing to save: this worktree still holds base ${report.baseId ?? "its base"} as \`${APP_NAME} snapshots init\` set it up.`,
			);
		} else if (report.saved) {
			out(
				`head: saved (chain ${report.chain}, generation ${report.generation}, snapshot ${report.snapshotId ?? "none"})`,
			);
		} else if (unverified !== undefined && report.error === undefined) {
			const stored = report.head ? `store head gen ${report.head.generation}` : "nothing saved yet";
			const why =
				cliUnmountedMessage ??
				(unverified.message === undefined ||
				unverified.message.startsWith("Atomic keeps no record of the files in a mount helper's slot")
					? "Atomic keeps no record of the files in a mount helper's slot, so it can't tell whether this worktree changed. Save it to be sure."
					: unverified.message);
			out(`head: unknown (chain ${report.chain}, ${stored}): ${why}`);
		} else if (report.snapshotId === null && report.head === undefined && report.error === undefined) {
			out(
				`head: unsaved (chain ${report.chain}, nothing saved yet): files changed since \`${APP_NAME} snapshots init\` set this worktree up from base ${report.baseId ?? "its base"}. Run \`${APP_NAME} snapshots save\` to save them as generation 1.`,
			);
		} else {
			out(
				`head: unsaved (chain ${report.chain}${report.head ? `, store head gen ${report.head.generation}` : ""}${report.error ? `, error: ${report.error.message}` : ""})`,
			);
		}
		return report.saved ? 0 : 1;
	}

	if (subcommand === "list") {
		let asJson = false;
		let chainOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots list": ${arg}`);
			}
		}
		try {
			const listed = await listSnapshotsInternal({
				cwd: context.cwd,
				chain: chainOverride,
				agentDir: context.agentDir,
				env: context.env,
				cli: {
					...(chainOverride !== undefined ? { chain: chainOverride } : {}),
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				},
			});
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) {
				out(cliJson(listed));
			} else if (listed.generations.length === 0) {
				out(`no generations found on chain ${listed.chain}`);
			} else {
				for (const g of listed.generations) {
					const suffix =
						g.rolledBackFromGeneration !== undefined
							? ` (rolled back from gen ${g.rolledBackFromGeneration})`
							: g.forkedFrom !== undefined
								? ` (forked from ${g.forkedFrom.chain} gen ${g.forkedFrom.generation})`
								: "";
					out(
						`gen ${g.generation}\t${g.snapshotId}\t${g.createdAt}\t${formatBytesHuman(g.dataBytes)}\t${g.baseId}${suffix}`,
					);
				}
			}
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "rollback") {
		let asJson = false;
		let onOverride: boolean | undefined;
		let verifyBase = false;
		let force = false;
		let headMustBe: number | undefined;
		let expectGeneration: number | undefined;
		const expectBaseFlags: ExpectBaseFlags = {};
		let chainOverride: string | undefined;
		let generationNum: number | undefined;
		let snapshotId: string | undefined;
		let intoDir: string | undefined;
		let imagePath: string | undefined;
		let expectValue: unknown;
		let expectCliValue: string | undefined;
		let mountHelperOverride: string | undefined;
		const helperDirs: { mountHelperImageDir?: string; mountHelperSlotDir?: string } = {};
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		let encryptionKeyFile: string | undefined;
		let baseEncryptionKeyFile: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--snapshots") onOverride = true;
			else if (arg === "--no-snapshots") onOverride = false;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--force") force = true;
			else if (arg === "--chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation") {
				generationNum = parseGenerationValue(args, i, arg);
				i += 1;
			} else if (arg === "--snapshot") {
				snapshotId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--into") {
				intoDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--expect") {
				const rawExpect = parseFlagValue(args, i, arg);
				expectValue = parseExpectArg(rawExpect, ranIn);
				expectCliValue = expectFileAt(rawExpect, ranIn) ?? rawExpect;
				i += 1;
			} else if (arg === "--mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper-image-dir" || arg === "--mount-helper-slot-dir") {
				helperDirs[arg === "--mount-helper-image-dir" ? "mountHelperImageDir" : "mountHelperSlotDir"] = resolve(
					ranIn,
					parseFlagValue(args, i, arg),
				);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--encryption-key-file") {
				encryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--base-encryption-key-file") {
				baseEncryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--head-must-be") {
				headMustBe = parseCountValue(args, i, arg);
				i += 1;
			} else if (arg === "--expect-generation") {
				expectGeneration = parseCountValue(args, i, arg);
				i += 1;
			} else if (isExpectBaseFlag(arg)) {
				expectBaseFlags[EXPECT_BASE_FLAGS[arg]] = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${named("rollback")}": ${arg}`);
			}
		}
		const expectBase = expectBaseOption(expectBaseFlags, named("rollback"));
		if (generationNum === undefined && snapshotId === undefined) {
			throw new SnapshotsUsageError(`"${named("rollback")}" needs --generation <n> or --snapshot <id>`);
		}
		if (generationNum !== undefined && snapshotId !== undefined) {
			throw new SnapshotsUsageError(
				`"${named("rollback")}" takes --generation <n> or --snapshot <id>, not both: name one generation to roll back to`,
			);
		}
		const rollbackTarget = resolve(intoDir ?? context.cwd);
		if (mountCoversShell(rollbackTarget) !== undefined && (await isMountPoint(rollbackTarget))) {
			return reportFailure(
				shellInsideWorktreeError(
					named("rollback"),
					suggestedArgs(intoDir === undefined ? args : withoutFlag(args, "--into"), context.env),
					intoDir === undefined ? "--worktree" : "--into",
					rollbackTarget,
					ranIn,
				),
				asJson,
			);
		}
		try {
			const report = await rollbackSnapshotInternal({
				cwd: context.cwd,
				...(generationNum !== undefined ? { generation: generationNum } : { snapshotId: snapshotId! }),
				into: intoDir,
				imagePath,
				expect: expectValue,
				...(expectCliValue !== undefined ? { expectCliValue } : {}),
				...(context.hostVerb !== undefined ? { hostSurface: true } : {}),
				verifyBase,
				force,
				agentDir: context.agentDir,
				env: context.env,
				signal: context.signal,
				...(headMustBe !== undefined ? { headMustBe } : {}),
				...(expectGeneration !== undefined ? { expectGeneration } : {}),
				...(expectBase !== undefined ? { expectBase } : {}),
				cli: {
					...(onOverride !== undefined ? { on: onOverride } : {}),
					...(chainOverride !== undefined ? { chain: chainOverride } : {}),
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					...encryptionKeyFileLayer(encryptionKeyFile, baseEncryptionKeyFile),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
					...helperDirs,
				},
			});
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) {
				out(cliJson(withReportedError(report)));
				return report.status === "conversation-only" ? 1 : 0;
			}
			if (report.status === "restored") {
				out(
					`rolled back chain ${report.chain} -> generation ${report.generation} (${report.snapshotId} in ${formatDuration(report.ms)})`,
				);
				return 0;
			}
			errOut(
				report.status === "conversation-only"
					? errorLine(report.error?.code ?? report.why, cliText(humanMessage(report.error, report.message)))
					: `Rollback status: ${report.status}`,
			);
			return 1;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "fork") {
		let asJson = false;
		let verifyBase = false;
		let newChainFlag = false;
		let fromChain: string | undefined;
		let generationNum: number | undefined;
		let snapshotId: string | undefined;
		let targetChain: string | undefined;
		let fromStorage: string | undefined;
		let fromCredFile: string | undefined;
		let mountHelperOverride: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		let intoDir: string | undefined;
		let imagePath: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--new-chain") newChainFlag = true;
			else if (arg === "--from-chain") {
				fromChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation") {
				generationNum = parseGenerationValue(args, i, arg);
				i += 1;
			} else if (arg === "--snapshot") {
				snapshotId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain") {
				targetChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--from-storage") {
				fromStorage = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--from-credential-file") {
				fromCredFile = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--into") {
				intoDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots fork": ${arg}`);
			}
		}
		if (!fromChain && !newChainFlag) {
			throw new SnapshotsUsageError(`"${APP_NAME} snapshots fork" needs --from-chain <chain-id> or --new-chain`);
		}
		if (fromCredFile !== undefined && fromStorage === undefined) {
			throw new SnapshotsUsageError("--from-credential-file needs --from-storage <url>");
		}
		const fork = (detachToSave: boolean) =>
			forkSnapshotInternal({
				...(detachToSave ? { detachToSave: true } : {}),
				...(fromChain ? { fromChain } : {}),
				...(newChainFlag ? { newChain: true, cwd: intoDir ?? context.cwd } : {}),
				generation: generationNum,
				snapshotId,
				chain: targetChain,
				...(intoDir !== undefined ? { cwd: intoDir, into: intoDir } : {}),
				imagePath,
				verifyBase,
				agentDir: context.agentDir,
				env: context.env,
				...(fromStorage !== undefined || fromCredFile !== undefined
					? {
							fromCli: {
								...(fromStorage !== undefined ? { storage: fromStorage } : {}),
								...(fromCredFile !== undefined ? { credentialFile: fromCredFile } : {}),
							},
						}
					: {}),
				cli: {
					...(targetChain !== undefined ? { chain: targetChain } : {}),
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				},
				signal: context.signal,
			});
		try {
			let forked: Awaited<ReturnType<typeof fork>>;
			try {
				forked = await fork(false);
			} catch (error) {
				// Without a quick copy the worktree can't stay mounted while its files are saved: detach it, save, and
				// mount it again, as `save` does.
				if (!newChainFlag || !isSnapshotError(error) || error.code !== "no-quick-copy") throw error;
				forked = await fork(true);
			}
			const from = forked.forkedFrom;
			const edits =
				from.generation > 0 ? `, edits since generation ${from.generation} of chain ${from.chain} included,` : "";
			return reportForked(
				forked,
				newChainFlag
					? `Saved this worktree's current files${edits} as generation 1 of the new chain ${forked.chain} (${forked.snapshotId} in ${formatDuration(forked.ms)}). ` +
							`This worktree now saves to ${forked.chain}; restore it elsewhere with: ${APP_NAME} snapshots restore --chain ${forked.chain} --into <empty-folder>`
					: `forked ${forked.forkedFrom.chain} gen ${forked.forkedFrom.generation} -> new chain ${forked.chain} (${forked.snapshotId} in ${formatDuration(forked.ms)})`,
				intoDir ?? context.cwd,
				{
					...(storageOverride !== undefined ? { storage: storageOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					paths: {
						"--image": imagePath,
						"--mount-helper": mountHelperOverride,
						"--credential-file": credFileOverride,
						"--base-credential-file": baseCredFileOverride,
					},
					verifyBase,
				},
				asJson,
			);
		} catch (error) {
			if (newChainFlag && isSnapshotError(error) && error.code === "busy") {
				return reportFailure(
					forkBusyError(error, suggestedArgs(args, context.env), intoDir ?? context.cwd, ranIn),
					asJson,
				);
			}
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "restore") {
		let asJson = false;
		let onOverride: boolean | undefined;
		let verifyBase = false;
		let force = false;
		let newChainFlag = false;
		let headMustBe: number | undefined;
		let skipUnacknowledged = false;
		let expectGeneration: number | undefined;
		const expectBaseFlags: ExpectBaseFlags = {};
		let fromChain: string | undefined;
		let generationNum: number | undefined;
		let snapshotId: string | undefined;
		let chainOverride: string | undefined;
		let intoDir: string | undefined;
		let imagePath: string | undefined;
		let expectValue: unknown;
		let expectCliValue: string | undefined;
		let mountHelperOverride: string | undefined;
		const helperDirs: { mountHelperImageDir?: string; mountHelperSlotDir?: string } = {};
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		let attachDisk = false;
		let encryptionKeyFile: string | undefined;
		let baseEncryptionKeyFile: string | undefined;
		let memoryInto: string | undefined;
		let memoryKeyFile: string | undefined;
		let memorySnapshot: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if ((arg === "--from-chain" || arg === "--new-chain") && context.hostVerb !== undefined) {
				// A host restores the generation it expects into its slot; forking starts a chain with none of those checks.
				throw new SnapshotsUsageError(
					`Unknown option for "${named("restore")}": ${arg}. It doesn't fork a chain; to start a new chain from a stored generation, run "${APP_NAME} snapshots fork --from-chain <chain-id>"`,
				);
			}
			if (arg === "--json") asJson = true;
			else if (arg === "--attach-disk") attachDisk = true;
			else if (arg === "--snapshots") onOverride = true;
			else if (arg === "--no-snapshots") onOverride = false;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--force") force = true;
			else if (arg === "--new-chain") newChainFlag = true;
			else if (arg === "--from-chain") {
				fromChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation") {
				generationNum = parseGenerationValue(args, i, arg);
				i += 1;
			} else if (arg === "--snapshot") {
				snapshotId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--into") {
				intoDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--expect") {
				const rawExpect = parseFlagValue(args, i, arg);
				expectValue = parseExpectArg(rawExpect, ranIn);
				expectCliValue = expectFileAt(rawExpect, ranIn) ?? rawExpect;
				i += 1;
			} else if (arg === "--mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper-image-dir" || arg === "--mount-helper-slot-dir") {
				helperDirs[arg === "--mount-helper-image-dir" ? "mountHelperImageDir" : "mountHelperSlotDir"] = resolve(
					ranIn,
					parseFlagValue(args, i, arg),
				);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--encryption-key-file") {
				encryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--base-encryption-key-file") {
				baseEncryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--memory-into") {
				memoryInto = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--memory-encryption-key-file") {
				memoryKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--memory-snapshot") {
				memorySnapshot = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--head-must-be") {
				headMustBe = parseCountValue(args, i, arg);
				i += 1;
			} else if (arg === "--skip-unacknowledged") skipUnacknowledged = true;
			else if (arg === "--expect-generation") {
				expectGeneration = parseCountValue(args, i, arg);
				i += 1;
			} else if (isExpectBaseFlag(arg)) {
				expectBaseFlags[EXPECT_BASE_FLAGS[arg]] = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${named("restore")}": ${arg}`);
			}
		}
		const expectBase = expectBaseOption(expectBaseFlags, named("restore"));
		if (skipUnacknowledged && headMustBe === undefined) {
			throw new SnapshotsUsageError(
				"--skip-unacknowledged needs --head-must-be <n>: name the unacknowledged head you expect, so no other head is replaced",
			);
		}

		// Support `atomic snapshots restore --from-chain X [--generation N] --new-chain` fork form!
		if (fromChain || newChainFlag) {
			if (!fromChain) throw new SnapshotsUsageError("--new-chain on restore needs --from-chain <chain-id>");
			try {
				const forked = await forkSnapshotInternal({
					fromChain,
					generation: generationNum,
					snapshotId,
					chain: chainOverride,
					cwd: context.cwd,
					into: intoDir,
					imagePath,
					expect: expectValue,
					verifyBase,
					agentDir: context.agentDir,
					env: context.env,
					cli: {
						...(chainOverride !== undefined ? { chain: chainOverride } : {}),
						...(storageOverride !== undefined ? { storage: storageOverride } : {}),
						...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
						...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
						...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
						...encryptionKeyFileLayer(encryptionKeyFile, baseEncryptionKeyFile),
						...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
					},
					signal: context.signal,
				});
				return reportForked(
					forked,
					`forked ${forked.forkedFrom.chain} gen ${forked.forkedFrom.generation} -> new chain ${forked.chain} (${forked.snapshotId})`,
					intoDir ?? context.cwd,
					{
						...(storageOverride !== undefined ? { storage: storageOverride } : {}),
						...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
						paths: {
							"--image": imagePath,
							"--mount-helper": mountHelperOverride,
							"--credential-file": credFileOverride,
							"--base-credential-file": baseCredFileOverride,
						},
						verifyBase,
					},
					asJson,
				);
			} catch (error) {
				return reportFailure(error, asJson);
			}
		}

		const restoreTarget = resolve(intoDir ?? context.cwd);
		if (mountCoversShell(restoreTarget) !== undefined && (await isMountPoint(restoreTarget))) {
			return reportFailure(
				shellInsideWorktreeError(
					named("restore"),
					suggestedArgs(withoutFlag(args, "--into"), context.env),
					"--into",
					restoreTarget,
					ranIn,
				),
				asJson,
			);
		}
		if (attachDisk) {
			if (intoDir !== undefined) {
				throw new SnapshotsUsageError(
					"--attach-disk attaches a virtual machine's disk, with no worktree folder: leave out --into",
				);
			}
			if (imagePath === undefined) {
				throw new SnapshotsUsageError(
					"--attach-disk needs --image <mount helper images folder>/<imageId>.img: the disk to build and attach",
				);
			}
			if (expectValue === undefined) {
				throw new SnapshotsUsageError(
					"--attach-disk needs --expect: the mount helper attaches a disk only against the host's record of its generation",
				);
			}
		}
		const memory = memoryImageFlags(
			named("restore"),
			{ flag: "--memory-into", given: memoryInto !== undefined },
			memoryKeyFile,
			memorySnapshot,
		);
		const report = await restoreSnapshotInternal({
			cwd: context.cwd,
			generation: generationNum,
			snapshotId,
			// A person's restore brings back only the head; a host's wake may publish an older generation it names.
			...(context.hostVerb === undefined ? { refuseOlderGeneration: true } : { hostSurface: true }),
			into: intoDir,
			imagePath,
			expect: expectValue,
			...(expectCliValue !== undefined ? { expectCliValue } : {}),
			...(attachDisk ? { attachDisk: true } : {}),
			verifyBase,
			force,
			agentDir: context.agentDir,
			env: context.env,
			signal: context.signal,
			...(headMustBe !== undefined ? { headMustBe } : {}),
			...(skipUnacknowledged ? { skipUnacknowledged } : {}),
			...(expectGeneration !== undefined ? { expectGeneration } : {}),
			...(expectBase !== undefined ? { expectBase } : {}),
			...(memory !== undefined
				? {
						memory: {
							into: memoryInto!,
							keyFile: memory.keyFile,
							...(memory.snapshotId !== undefined ? { snapshotId: memory.snapshotId } : {}),
						},
					}
				: {}),
			cli: {
				...(onOverride !== undefined ? { on: onOverride } : {}),
				...(chainOverride !== undefined ? { chain: chainOverride } : {}),
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
				...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
				...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
				...encryptionKeyFileLayer(encryptionKeyFile, baseEncryptionKeyFile),
				...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
				...helperDirs,
			},
		});
		const stopped = reportIfStopped(asJson);
		if (stopped !== undefined) return stopped;
		// A chain or folder named on the command line with nothing to restore is a failed request, not an idle one,
		// unless a host said it expects no head (--head-must-be 0).
		if (report.status === "none" && (chainOverride !== undefined || intoDir !== undefined) && headMustBe !== 0) {
			const chain = report.chain ?? chainOverride ?? "";
			// The storage options the restore was given, so the command reads the same storage.
			const list = [
				`${APP_NAME} snapshots list --chain ${quoteShellWord(chain)}`,
				...suggestedArgs(
					[
						...(storageOverride !== undefined ? ["--storage", storageOverride] : []),
						...(credFileOverride !== undefined ? ["--credential-file", credFileOverride] : []),
					],
					context.env,
				).map((word) => quoteShellWord(word)),
			].join(" ");
			return reportFailure(
				new SnapshotError({
					code: "no-chain",
					message:
						`Chain ${chain} has no snapshots in ${report.storage ?? "the configured snapshot storage"}, so nothing was ` +
						`restored. Check the chain ID (\`${list}\`) and snapshots.storage.`,
					retryable: false,
				}),
				asJson,
			);
		}
		// A host reads one error shape: a restore that couldn't mount reports its error as every refusal does.
		if (context.hostVerb !== undefined && report.status === "conversation-only") {
			return reportFailure(
				report.error ?? new SnapshotError({ code: "io", message: report.message, retryable: false }),
				asJson,
			);
		}
		if (!attachDisk) warnUnprotectedFolder(resolve(intoDir ?? context.cwd), errOut);
		if (asJson) {
			out(cliJson(withReportedError(report)));
			return report.status === "conversation-only" ? 1 : 0;
		}
		switch (report.status) {
			case "restored": {
				const skippedNote =
					report.skippedUnacknowledged !== undefined
						? `, skipping the unacknowledged head generation ${report.skippedUnacknowledged}`
						: "";
				const copied = report.usedReflink
					? "Atomic made a quick copy of the base image"
					: "Atomic copied the whole base image (this file system has no quick copy)";
				out(
					`Restored ${report.snapshotId} (chain ${report.chain}, generation ${report.generation}${skippedNote}, base ${report.baseId}) in ${formatDuration(report.ms)}: ${copied} and applied ${formatBytesHuman(report.bytes)} of changes.`,
				);
				if (report.memory !== undefined) out(memoryImageText("restored", report.memory, memoryInto));
				if (report.attachedDisk !== undefined) {
					out(
						attachedDiskText(
							imagePath,
							report.attachedDisk,
							report.memory !== undefined ? memoryInto : undefined,
						),
					);
					return 0;
				}
				const covered = mountCoversShell(intoDir ?? context.cwd);
				if (covered !== undefined) {
					out(
						`Run \`${changeFolderCommand(covered)}\` before you edit: your shell is still in the folder the restored image now covers.`,
					);
				}
				return 0;
			}
			case "current": {
				if (report.memory !== undefined) out(memoryImageText("restored", report.memory, memoryInto));
				if (report.mountedAgain === undefined) {
					out(`current ${report.snapshotId} (generation ${report.generation}, base ${report.baseId})`);
					if (report.attachedDisk !== undefined) {
						out(
							attachedDiskText(
								imagePath,
								report.attachedDisk,
								report.memory !== undefined ? memoryInto : undefined,
							),
						);
					}
					return 0;
				}
				const folder = resolve(intoDir ?? context.cwd);
				out(mountedAgainText(folder, { ...report, mountedAgain: report.mountedAgain }));
				const covered = mountCoversShell(folder);
				if (covered !== undefined) {
					out(
						`Run \`${changeFolderCommand(covered)}\` before you edit: your shell is still in the folder the mounted image now covers.`,
					);
				}
				return 0;
			}
			case "none":
				out(`no snapshots found${report.chain ? ` for chain ${report.chain}` : ""}`);
				return 0;
			case "conversation-only":
				errOut(errorLine(report.error?.code ?? report.why, cliText(humanMessage(report.error, report.message))));
				return 1;
		}
	}

	if (subcommand === "host-fork") {
		let asJson = false;
		let verifyBase = false;
		let fromChain: string | undefined;
		let generation: number | undefined;
		let snapshotId: string | undefined;
		let fromStorage: string | undefined;
		let fromCredentialFile: string | undefined;
		let fromEncryptionKeyFile: string | undefined;
		let into: string | undefined;
		let chainOverride: string | undefined;
		let imagePath: string | undefined;
		let expectValue: unknown;
		let expectGeneration: number | undefined;
		let mountHelperOverride: string | undefined;
		const helperDirs: { mountHelperImageDir?: string; mountHelperSlotDir?: string } = {};
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		let baseStorageOverride: string | undefined;
		let baseCredFileOverride: string | undefined;
		let encryptionKeyFile: string | undefined;
		let baseEncryptionKeyFile: string | undefined;
		const expectBaseFlags: ExpectBaseFlags = {};
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--verify-base") verifyBase = true;
			else if (arg === "--from-chain") {
				fromChain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--generation") {
				generation = parseGenerationValue(args, i, arg);
				i += 1;
			} else if (arg === "--snapshot") {
				snapshotId = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--from-storage") {
				fromStorage = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--from-credential-file") {
				fromCredentialFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--from-encryption-key-file") {
				fromEncryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--into") {
				into = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--chain") {
				chainOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--image") {
				imagePath = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-storage") {
				baseStorageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--base-credential-file") {
				baseCredFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--encryption-key-file") {
				encryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--base-encryption-key-file") {
				baseEncryptionKeyFile = resolve(ranIn, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--expect") {
				expectValue = parseExpectArg(parseFlagValue(args, i, arg), ranIn);
				i += 1;
			} else if (arg === "--expect-generation") {
				const value = parseCountValue(args, i, arg);
				if (value !== 0) {
					throw new SnapshotsUsageError(
						`--expect-generation on fork must be 0: the forked worktree starts at generation 0, before its chain has a head`,
					);
				}
				expectGeneration = value;
				i += 1;
			} else if (arg === "--mount-helper") {
				mountHelperOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper-image-dir" || arg === "--mount-helper-slot-dir") {
				helperDirs[arg === "--mount-helper-image-dir" ? "mountHelperImageDir" : "mountHelperSlotDir"] = resolve(
					ranIn,
					parseFlagValue(args, i, arg),
				);
				i += 1;
			} else if (isExpectBaseFlag(arg)) {
				expectBaseFlags[EXPECT_BASE_FLAGS[arg]] = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--head-must-be" || arg === "--new-chain") {
				throw new SnapshotsUsageError(
					`${arg} names the forked worktree's next save, not the fork, which publishes nothing: pass it to "${APP_NAME} snapshots host save"`,
				);
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${named("fork")}": ${arg}`);
			}
		}
		if (fromChain === undefined) throw new SnapshotsUsageError(`"${named("fork")}" needs --from-chain <chain-id>`);
		if (fromStorage === undefined) throw new SnapshotsUsageError(`"${named("fork")}" needs --from-storage <url>`);
		if (into === undefined) throw new SnapshotsUsageError(`"${named("fork")}" needs --into <dir>`);
		if (generation !== undefined && snapshotId !== undefined) {
			throw new SnapshotsUsageError(`"${named("fork")}" takes --generation or --snapshot, not both`);
		}
		const expectBase = expectBaseOption(expectBaseFlags, named("fork"));
		const shellInside = mountHelperOverride === undefined ? mountCoversShell(into) : undefined;
		if (shellInside !== undefined) {
			errOut(
				`Error: Atomic would mount the worktree image over ${shellInside}, the folder your shell is in. Your shell would keep showing the empty folder underneath, and edits made there would never be saved. Run it from another folder instead.`,
			);
			return 1;
		}
		try {
			const res = await hostForkSnapshot({
				into,
				fromChain,
				...(generation !== undefined ? { generation } : {}),
				...(snapshotId !== undefined ? { snapshotId } : {}),
				from: {
					storage: fromStorage,
					...(fromCredentialFile !== undefined ? { credentialFile: fromCredentialFile } : {}),
					...(fromEncryptionKeyFile !== undefined ? { encryptionKeyFile: fromEncryptionKeyFile } : {}),
				},
				...(imagePath !== undefined ? { imagePath } : {}),
				...(verifyBase ? { verifyBase: true } : {}),
				...(expectValue !== undefined ? { expect: expectValue } : {}),
				...(expectGeneration !== undefined ? { expectGeneration } : {}),
				...(expectBase !== undefined ? { expectBase } : {}),
				agentDir: context.agentDir,
				env: context.env,
				signal: context.signal,
				cli: {
					...(chainOverride !== undefined ? { chain: chainOverride } : {}),
					...(storageOverride ? { storage: storageOverride } : {}),
					...(credFileOverride ? { credentialFile: credFileOverride } : {}),
					...(baseStorageOverride !== undefined ? { baseStorage: baseStorageOverride } : {}),
					...(baseCredFileOverride !== undefined ? { baseCredentialFile: baseCredFileOverride } : {}),
					...encryptionKeyFileLayer(encryptionKeyFile, baseEncryptionKeyFile),
					...(mountHelperOverride !== undefined ? { mountHelper: mountHelperOverride } : {}),
					...helperDirs,
				},
			});
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) out(cliJson(res));
			else {
				out(
					`forked ${res.forkedFrom.chain} gen ${res.forkedFrom.generation} into ${res.mountPoint} as generation 0 of chain ${res.chain}; ` +
						`nothing was published. Its next save publishes generation 1: ${APP_NAME} snapshots host save --worktree ${quoteShellWord(res.mountPoint)}`,
				);
			}
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "detach") {
		let asJson = false;
		let imagePath: string | undefined;
		const layer: { -readonly [K in keyof SnapshotSdkOptions]?: SnapshotSdkOptions[K] } = {};
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--image") {
				imagePath = resolve(context.cwd, parseFlagValue(args, i, arg));
				i += 1;
			} else if (arg === "--mount-helper") {
				layer.mountHelper = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--mount-helper-image-dir") {
				layer.mountHelperImageDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${named("detach")}": ${arg}`);
			}
		}
		if (!imagePath) throw new SnapshotsUsageError(`"${named("detach")}" needs --image <path>`);
		try {
			const { alreadyDetached } = await detachSnapshotImage({
				imagePath,
				cli: layer,
				agentDir: context.agentDir,
				env: context.env,
				signal: context.signal,
			});
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			if (asJson) out(JSON.stringify({ detached: true, alreadyDetached, imagePath }, null, 2));
			else out(alreadyDetached ? `${imagePath} was not attached; nothing to detach` : `detached ${imagePath}`);
			return 0;
		} catch (error) {
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "remove") {
		let asJson = false;
		let dryRun = false;
		let yes = false;
		let force = false;
		let noActiveWriters = false;
		let chain: string | undefined;
		let worktreeDir: string | undefined;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--json") asJson = true;
			else if (arg === "--dry-run") dryRun = true;
			else if (arg === "--yes") yes = true;
			else if (arg === "--force") force = true;
			else if (arg === "--no-active-writers") noActiveWriters = true;
			else if (arg === "--chain") {
				chain = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--worktree") {
				worktreeDir = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(HELP.trimEnd());
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots remove": ${arg}`);
			}
		}
		if (chain === undefined) {
			throw new SnapshotsUsageError(
				`"${APP_NAME} snapshots remove" needs --chain <chain-id>; \`${APP_NAME} snapshots list\` shows this worktree's chain`,
			);
		}
		const confirm =
			context.confirm ??
			(process.stdin.isTTY && process.stdout.isTTY && !asJson
				? (q: string) =>
						// Ctrl+C at the question stops the command as SIGINT does (exit 130), not as an answer of no.
						confirmOnTerminal(q, undefined, context.signal, () => process.emit("SIGINT", "SIGINT"))
				: undefined);
		if (!dryRun && !yes && confirm === undefined) {
			throw new SnapshotsUsageError(
				`"${APP_NAME} snapshots remove" can't be undone and there is no terminal to confirm it on: run it with --dry-run to see what it removes, then with --yes`,
			);
		}
		// Suggested commands keep the storage, credential file and worktree this run used.
		const targetArgs = [
			...(worktreeDir !== undefined ? ["--worktree", quoteShellWord(worktreeDir)] : []),
			...suggestedArgs(
				[
					...(storageOverride !== undefined ? ["--storage", storageOverride] : []),
					...(credFileOverride !== undefined ? ["--credential-file", credFileOverride] : []),
				],
				context.env,
			).map((word) => quoteShellWord(word)),
		].join(" ");
		const withTarget = (command: string) => (targetArgs === "" ? command : `${command} ${targetArgs}`);
		/** The report of a removal stopped before it deleted anything: the stop, saying that nothing was removed. */
		const reportStoppedBeforeRemoving = (): number | undefined => {
			if (!context.signal.aborted) return undefined;
			const by = context.stoppedBy();
			return printFailure(
				new SnapshotError({
					code: "aborted",
					message: `Stopped${by ? ` by ${by}` : ""} before removing anything; nothing was removed.`,
					retryable: true,
				}),
				asJson,
			);
		};
		const printChainRemoval = (report: RemoveSnapshotChainReport) => {
			if (asJson) {
				out(cliJson(report));
				return;
			}
			out(
				`Removed chain ${report.chain} from ${report.storage}: ${report.head ? `its head (generation ${report.head.generation}) and ` : ""}${report.manifestKeys.length} manifest(s).${report.worktreeChain === "yes" && report.head ? " This worktree's next save starts the chain afresh at generation 1." : ""}${report.worktreeChain === "unknown" ? ` This worktree's marker was left as it is: if its next save stops with head-missing, run \`${APP_NAME} snapshots save --new-chain\` in it.` : ""}`,
			);
			if (report.keptLayers.length > 0) {
				out(
					`${report.keptLayers.length} of its layer(s) (${formatBytesHuman(keptLayersStoredBytes(report.keptLayers))}) stay, because generations of other chains stack on them.`,
				);
			}
			out(
				`To delete its stored objects, run: ${APP_NAME} snapshots cleanup --storage ${quoteShellWord(report.storage)}${credFileOverride !== undefined ? ` --credential-file ${quoteShellWord(credFileOverride)}` : ""}`,
			);
		};
		const request = {
			chain,
			cwd: worktreeDir !== undefined ? resolve(context.cwd, worktreeDir) : context.cwd,
			force,
			noActiveWriters,
			agentDir: context.agentDir,
			env: context.env,
			snapshots: {
				...(storageOverride !== undefined ? { storage: storageOverride } : {}),
				...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
			},
			signal: context.signal,
		};
		try {
			if (!dryRun && !yes && confirm !== undefined) {
				const preview = await removeSnapshotChain({ ...request, dryRun: true });
				const stoppedBeforeAsking = reportStoppedBeforeRemoving();
				if (stoppedBeforeAsking !== undefined) return stoppedBeforeAsking;
				for (const line of describeChainRemoval(preview)) out(line);
				// A stop while the question waits is not an answer: nothing is removed, and the command reports the stop.
				const answered = await new Promise<boolean>((resolveAnswer) => {
					const onStop = () => resolveAnswer(false);
					context.signal.addEventListener("abort", onStop, { once: true });
					confirm(`Remove chain ${chain}?`).then(
						(yes) => {
							context.signal.removeEventListener("abort", onStop);
							resolveAnswer(yes);
						},
						() => {
							context.signal.removeEventListener("abort", onStop);
							resolveAnswer(false);
						},
					);
				});
				const stoppedWhileAsking = reportStoppedBeforeRemoving();
				if (stoppedWhileAsking !== undefined) return stoppedWhileAsking;
				if (!answered) {
					out("Nothing was removed.");
					return 1;
				}
				// Remove exactly what was shown: a save that moved the head meanwhile makes the removal refuse.
				const report = await removeSnapshotChain({ ...request, expectHead: preview.head ?? null });
				// A stop that came once deleting had started didn't interrupt it: the chain is removed.
				context.finishedDespiteStop();
				printChainRemoval(report);
				return 0;
			}
			const report = await removeSnapshotChain({ ...request, dryRun });
			if (report.dryRun) {
				const stopped = reportStoppedBeforeRemoving();
				if (stopped !== undefined) return stopped;
			} else {
				context.finishedDespiteStop();
			}
			if (asJson) {
				out(cliJson(report));
			} else if (report.dryRun) {
				for (const line of describeChainRemoval(report)) out(line);
				out(
					`Nothing was removed. To remove it, run: ${withTarget(`${APP_NAME} snapshots remove --chain ${quoteShellWord(chain)}`)}${report.worktreeChain === "no" ? "" : " --force"} --yes`,
				);
			} else {
				printChainRemoval(report);
			}
			return 0;
		} catch (error) {
			// The removal takes a stop only before it starts deleting, so a stop it reports removed nothing.
			if (context.signal.aborted && toSnapshotError(error).code === "aborted") {
				return reportStoppedBeforeRemoving() ?? reportFailure(error, asJson);
			}
			return reportFailure(error, asJson);
		}
	}

	if (subcommand === "cleanup") {
		let dryRun = false;
		let noActiveWriters = false;
		let asJson = false;
		let graceSeconds = DEFAULT_SNAPSHOT_GRACE_SECONDS;
		let storageOverride: string | undefined;
		let credFileOverride: string | undefined;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--dry-run" || arg === "-n") dryRun = true;
			else if (arg === "--no-active-writers") noActiveWriters = true;
			else if (arg === "--json") asJson = true;
			else if (arg === "--grace") {
				const raw = args[i + 1];
				if (raw === undefined) throw new SnapshotsUsageError(`${arg} requires a value`);
				i += 1;
				if (!/^\d+$/u.test(raw)) {
					throw new SnapshotsUsageError(
						`Invalid --grace value "${raw}": expected a non-negative integer number of seconds`,
					);
				}
				graceSeconds = Number(raw);
			} else if (arg === "--storage") {
				storageOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--credential-file") {
				credFileOverride = parseFlagValue(args, i, arg);
				i += 1;
			} else if (arg === "--help" || arg === "-h") {
				out(help);
				return 0;
			} else {
				throw new SnapshotsUsageError(`Unknown option for "${APP_NAME} snapshots cleanup": ${arg}`);
			}
		}

		try {
			const config = settings.getSnapshotStorageConfig(
				{
					env: context.env,
					cwd: context.cwd,
					agentDir: context.agentDir,
					cli: {
						...(storageOverride !== undefined ? { storage: storageOverride } : {}),
						...(credFileOverride !== undefined ? { credentialFile: credFileOverride } : {}),
					},
				},
				{ requireStorageWhenEnabled: false },
			);
			const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, context.env));
			const storeUrl = store.url;
			let result: Awaited<ReturnType<typeof collectSnapshotStoreGarbage>>;
			try {
				result = await collectSnapshotStoreGarbage(store, { graceSeconds, dryRun, noActiveWriters });
			} finally {
				await store.close();
			}
			// After the store is closed, so a signal during the close is reported too.
			const stopped = reportIfStopped(asJson);
			if (stopped !== undefined) return stopped;
			const keptLayers = result.keptLayers ?? [];
			const keptLayersNote =
				keptLayers.length === 0
					? ""
					: result.dryRun
						? ` ${keptLayers.length} layer(s) (${keptLayersStoredBytes(keptLayers)} bytes) of the generations a real run drops would stay stored, because kept generations stack on them.`
						: ` ${keptLayers.length} layer(s) (${keptLayersStoredBytes(keptLayers)} bytes) of the dropped generations stay stored, because kept generations stack on them.`;
			if (asJson) {
				out(JSON.stringify(result, null, 2));
			} else if (result.status === "skipped") {
				out(
					`No snapshot data was deleted by this run: another cleanup holds the lock on ${storeUrl}. ` +
						"Run this command again after it finishes.",
				);
			} else if (result.dryRun) {
				out(
					`Dry run on ${storeUrl}: scanned ${result.manifestsScanned} manifest(s) and ${result.dataObjectsScanned} data object(s); ` +
						`${result.liveObjects} live, ${result.candidateObjects.length} eligible for deletion (${result.bytesReclaimed} bytes) with grace ${graceSeconds}s.` +
						keptLayersNote +
						(noActiveWriters ? "" : " A real run checks whether this storage needs --no-active-writers."),
				);
			} else {
				out(
					`Deleted ${result.deleted.length} unreferenced object(s) (${result.bytesReclaimed} bytes) from ${storeUrl} ` +
						`(${result.liveObjects} live retained, ${result.skippedPrecondition.length} kept because a save was using them, ${result.failed.length} failed).` +
						keptLayersNote,
				);
			}
			if (result.status === "skipped") return 3;
			return result.failed.length > 0 ? 1 : 0;
		} catch (error) {
			if (
				!context.signal.aborted &&
				!noActiveWriters &&
				isSnapshotStoreError(error) &&
				error.operation === "collectGarbage"
			) {
				const command = [
					`${APP_NAME} snapshots cleanup`,
					...suggestedArgs(args.slice(1), context.env).map((arg) => quoteShellWord(arg)),
					"--no-active-writers",
				].join(" ");
				if (error.code === "conditional-delete-unsupported") {
					// Refused safely: a scheduled job can tell this from a failure by its exit status.
					const message =
						`Nothing was deleted. ${error.storageUrl} can't refuse a delete that happens while a save reuses the same object, ` +
						`so cleanup won't delete while saves might run (${error.code}). ` +
						`When no machine is saving snapshots to this storage, run \`${command}\`.`;
					out(
						asJson
							? JSON.stringify({ error: { code: error.code, message, retryable: false } }, null, 2)
							: message,
					);
					return 3;
				}
				if (error.code === "invalid-setting" && graceSeconds < MIN_SAFE_SNAPSHOT_GRACE_SECONDS) {
					const message =
						`--grace ${graceSeconds} is shorter than ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS} seconds, the shortest grace that is safe while saves might run (${error.code}). ` +
						`Nothing was deleted. Use --grace ${MIN_SAFE_SNAPSHOT_GRACE_SECONDS} or longer, or, when no machine is saving snapshots to this storage, run \`${command}\`.`;
					if (asJson) out(JSON.stringify({ error: { code: error.code, message, retryable: false } }, null, 2));
					else errOut(`Error: ${message}`);
					return 1;
				}
			}
			return reportFailure(error, asJson);
		}
	}

	throw new SnapshotsUsageError(`Unknown snapshots subcommand "${subcommand}"`);
}
