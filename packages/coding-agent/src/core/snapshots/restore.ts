/**
 * Disk-image worktree restore, rollback (`rollbackSnapshot` / `restore --generation N`),
 * and fork (`forkSnapshot` / `atomic snapshots fork`) on chunked Manifest v3:
 *
 * - Refuses cross-OS or mismatched `imageFormat` before touching mounts or chain heads.
 * - Claim-free wakes: waking the current head leaves the store head at generation `G`;
 *   single-writer safety is enforced by save-time CAS (`G -> G+1`) fenced on `chain`,
 *   `generation`, `snapshotId`, and `manifestSha256`.
 * - Restoring an explicit older generation (`head.generation > G`, rollback or skipping an
 *   unacknowledged newer head): verifies objects, applies onto a reflink clone of the base, calls
 *   `mount` first (so a privileged mount helper can verify any signed expected digest), and only
 *   after `mount` succeeds publishes `G`'s content as new head `head + 1` via `publishSnapshot`
 *   and CAS, reporting `skippedUnacknowledged: head.generation`.
 * - Fork supports both stored-generation forks (`fromChain`, same-store or cross-prefix with two
 *   credentials, publishing generation 1 through `publishSnapshot` and refusing if target already
 *   has a head) and local-worktree forks (`newChain: true` without `fromChain`, saving this
 *   worktree's current local state as generation 1 of a new chain without discarding local edits).
 */

import { randomUUID } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { snapshotOptionWords } from "../snapshot-storage/errors.js";
import {
	DEFAULT_SNAPSHOT_GRACE_SECONDS,
	ENV_SNAPSHOTS_EXPECT,
	ENV_SNAPSHOTS_SETTINGS_SOURCES,
	manifestObjectKey,
	openSnapshotObjectStore,
	type PublishSnapshotBlobInput,
	parseAllowedSettingsSources,
	parseSnapshotStorageUrl,
	publishSnapshot,
	type ResolvedSnapshotStorageConfig,
	redactStorageSecrets,
	type SnapshotObjectStore,
	sha256Bytes,
	snapshotStorageError,
	toOpenSnapshotBaseStoreOptions,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import { ensureLocalBaseImage } from "./base-image.js";
import { applyBdiffInPlace, reassembleBdiffsFromChunks, runBounded } from "./bdiff-chunks.js";
import {
	assertHeadMatchesManifest,
	assertHistoryRecordMatchesManifest,
	assertMountPointEmptyBeforeFreshMount,
	assertValidChainHead,
	assertWorktreeImagePathOption,
	callerSurface,
	DEFINITE_REFUSAL_CODES,
	extractChainHistory,
	failureText,
	formatHeadAdvancedMessage,
	loadImageManifest,
	manifestLayers,
	manifestTooLargeMessage,
	mintWorktreeChainId,
	ownChainInStorage,
	recordedImagePath,
	resolveChainKey,
	resolveEffectiveSnapshotConfig,
	resolveEffectiveSnapshotConfigWithAndWithoutChain,
	type SnapshotCliLayerOptions,
	type SnapshotSessionChainOptions,
	saveSnapshotInternal,
	unconfirmedHeadUpdateError,
	validateImageManifestV3,
	validateImageManifestV4,
} from "./capture.js";
import {
	bindStackParentBeforeMount,
	type CheckpointHead,
	checkpointCloneProvesImageWithHandle,
	checkpointCloneShowsImageUnchanged,
	detachedLinuxImageUnchangedAfterUnmountWithHandle,
	mountedImageUnchangedSinceCheckpoint,
	openVerifiedKeptIdleOrParentReference,
	type VerifiedKeptStackParent,
} from "./checkpoint-clone.js";
import { sha256FileStreaming } from "./compression.js";
import { checkLeftAttached, checkStillAttached, detachedImageShowsListing } from "./detached-image.js";
import {
	assertExpectedGeneration,
	assertExpectedSnapshotBase,
	assertGenerationOption,
	assertHeadIsExpected,
	assertMountHelperRecord,
} from "./host-guards.js";
import { readListingBeforeMount, recordsListing } from "./image-listing.js";
import {
	assertImageHostRoom,
	assertMountHelperTarget,
	assertNoReadOnlyCheckMounted,
	assignWorktreeImageIdentity,
	type BackingFileStatStamp,
	backingFileUnchanged,
	builtInImageDetached,
	checkWindowsImageAttachmentState,
	completeWindowsMountCwdRestore,
	defaultMountHelperImagePath,
	deferWindowsMountCwdRestore,
	detachStaleLogReplayCopy,
	getWindowsMountReceipt,
	hostImageDigest,
	ImageAttachedElsewhere,
	imageExtensionForFormat,
	imageMayBeAttached,
	isBuiltInWindowsController,
	isMountHelperRefusal,
	isUnidentifiableLinuxMountSentinel,
	type MountHelperAttachedDisk,
	type MountHelperDiskAttachments,
	macImageAttached,
	markImageClean,
	mountHelperFoldersOf,
	mountHelperImageId,
	platformImageFormat,
	prepareMountFolder,
	quoteShellWord,
	readBackingFileStamp,
	resolveMountController,
	sameBackingFile,
	sameHostDigest,
	type WindowsMountAttemptDelta,
	WindowsReadOnlyCheckSession,
} from "./image-platform.js";
import {
	canonicalWorktreePath,
	clearPendingSaveMarker,
	clearRestoreMarker,
	diskStateDir,
	listingMarkerFields,
	mountHelperSocketAsReached,
	readChainMarker,
	readDiskAttachment,
	readPendingSaveMarker,
	readRestoreMarker,
	recordedListingOf,
	registerMountBinding,
	removeDiskAttachment,
	resolveWorktreeStateDir,
	restoreMarkerPath,
	sweepStaleImageTempFiles,
	sweepStalePidTempEntries,
	sweepStaleWorktreeFolders,
	tempOwnerName,
	type WorktreeChainMarker,
	type WorktreeRestoreMarker,
	worktreeIdForMountPoint,
	writeChainMarker,
	writeDiskAttachment,
	writeRestoreMarker,
} from "./markers.js";
import {
	diskEncryptionKeyOf,
	loadMemoryImageKeys,
	type MemoryImageBinding,
	type RestoredMemoryImage,
	removeMemoryFolder,
	restoreMemoryImage,
} from "./memory-image.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import { ensurePrivateStateFolder } from "./private-state.js";
import {
	lockRestoreSlot,
	lockWorktreeIfSetUp,
	moveNoReplace,
	type RestoreSlotLock,
	sameFileContentStamp,
} from "./restore-slot.js";
import {
	type BlockdiffImageManifestV3,
	type BlockdiffImageManifestV4,
	type BlockdiffManifestLayer,
	type ForkSnapshotOptions,
	type ForkSnapshotReport,
	MAX_MANIFEST_WRITE_BYTES,
	type RestoreSnapshotOptions,
	type RollbackSnapshotOptions,
	SnapshotError,
	type SnapshotErrorInit,
	type SnapshotGenerationRecord,
	type SnapshotMountController,
	type SnapshotRestorePhase,
	type SnapshotRestoreProgress,
	type SnapshotRestoreReport,
	type SnapshotSdkOptions,
	toSnapshotError,
	type WorktreeImageFormat,
} from "./types.js";
import {
	formatWindowsMountRollbackClause,
	reclaimOrRefuseWindowsAttachedChainImage,
	rollbackWindowsMountReceipt,
	verifyAndCleanWindowsAttachedAccessPaths,
	type WindowsMountRollbackOutcome,
} from "./windows-leftover-reclaim.js";
import {
	type RecordedListing,
	readClock,
	readListingToRecord,
	worktreeMatchesRecordedListing,
} from "./worktree-changes.js";

/**
 * Whether the image file at a worktree's path is still the one `recorded` describes, with nothing written to it
 * since. A matching file listing (`filesUnchanged`, or a Linux checkpoint-clone comparison right before unmount) proves
 * the image that was mounted, so then only the file's identity must match: mounting and unmounting move its times
 * without changing a file. An image Atomic can't read itself (a host's mount controller or mount helper owns it) counts
 * as untouched only when its host's content digest says so (`hostDigestUnchanged`). The image's times never decide: a
 * write made while the clock was set back can leave them as they were; Atomic's own images then need their files or
 * checkpoint clone checked.
 */
export function localImageUntouched(
	recorded: BackingFileStatStamp | undefined,
	live: BackingFileStatStamp | undefined,
	filesUnchanged: boolean,
	hostDigestUnchanged: boolean,
): boolean {
	if (live === undefined) return false;
	if (filesUnchanged) return recorded !== undefined && sameBackingFile(recorded, live);
	return hostDigestUnchanged;
}

const PROGRESS_HEARTBEAT_MS = 4000;

/** An opaque per-save writer id: chain heads may sit unencrypted in shared storage, so it names no host. */
function defaultWriterId(): string {
	return `writer-${randomUUID()}`;
}

function parseExpectOption(explicit: unknown, env: NodeJS.ProcessEnv | undefined): unknown {
	if (explicit !== undefined) return explicit;
	const raw = (env ?? process.env)[ENV_SNAPSHOTS_EXPECT]?.trim();
	if (!raw) return undefined;
	try {
		return JSON.parse(raw);
	} catch {
		return raw;
	}
}

type ImageManifest = BlockdiffImageManifestV3 | BlockdiffImageManifestV4;

function withoutLineage<M extends ImageManifest>(
	manifest: M,
): Omit<M, "forkedFrom" | "rolledBackFromGeneration" | "attestation" | "memory"> {
	// A memory image belongs to the generation it was saved with, so a generation made from this one never names it.
	const {
		forkedFrom: _forkedFrom,
		rolledBackFromGeneration: _rolledBackFromGeneration,
		attestation: _attestation,
		memory: _memory,
		...content
	} = manifest;
	return content;
}

/** Checks a manifest this restore built (a rollback's or a fork's) against the rules of its own version. */
function validateBuiltManifest(manifest: ImageManifest, snapshotId: string): void {
	if (manifest.version === 4) validateImageManifestV4(manifest, snapshotId);
	else validateImageManifestV3(manifest, snapshotId);
}

/** Every stored chunk object a generation's layers read, each named once. */
function layerChunkKeys(layers: readonly BlockdiffManifestLayer[]): string[] {
	return [...new Set(layers.flatMap((layer) => layer.chunks.map((c) => c.dataKey)))].sort();
}

/**
 * Builds `stagedImagePath` from the base and a generation's layers, reassembled at `layerBdiffPaths`, applied in order.
 * The first layer starts from a copy of the base, which shares the base's blocks where the file system can (reflink,
 * block clone). With `inPlace`, each later layer is written into that very staged file, so it costs only its own
 * ranges: only for a staging folder no other account can rename or link files in, Atomic's private image folder.
 * Without it (a mount helper's images folder, whose other writers Atomic doesn't know), each later layer is applied
 * into a new file in the restore's own temporary folder, which then replaces the staged image, so no write ever goes
 * through a file someone else could have put at that name. Only staged and temporary files are written, so a stop
 * partway changes nothing that is in use.
 */
export async function applyLayersToStagedImage(options: {
	readonly baseFile: string;
	readonly layerBdiffPaths: readonly string[];
	readonly stagedImagePath: string;
	readonly scratchDir: string;
	readonly inPlace: boolean;
	readonly verify: boolean;
	readonly onLayerApplied: (index: number) => void;
	readonly signal?: AbortSignal;
}): Promise<{ readonly targetSize: number; readonly usedReflink: boolean; readonly targetSha256?: string }> {
	const native = loadNativeBlockdiff();
	const lastIndex = options.layerBdiffPaths.length - 1;
	const first = await native.blockdiffApply({
		bdiffInput: options.layerBdiffPaths[0]!,
		targetFile: options.stagedImagePath,
		baseFile: options.baseFile,
		verify: options.verify && lastIndex === 0,
	});
	options.onLayerApplied(0);
	if (lastIndex === 0) return first;
	let made: { readonly dev: bigint; readonly ino: bigint } | undefined;
	if (options.inPlace) {
		// Cached bases are stored read-only (0444): the staged copy must be writable to take later layers.
		await chmod(options.stagedImagePath, process.platform === "win32" ? 0o666 : 0o600);
		// Every later layer writes into the very file the first one made, and only while it has no other name.
		made = await lstat(options.stagedImagePath, { bigint: true });
	}
	let result: { targetSize: number; usedReflink: boolean; targetSha256?: string } = first;
	for (let index = 1; index <= lastIndex; index += 1) {
		options.signal?.throwIfAborted();
		const bdiffInput = options.layerBdiffPaths[index]!;
		if (made !== undefined) {
			const step = await applyBdiffInPlace(options.stagedImagePath, bdiffInput, {
				signal: options.signal,
				expectFile: { dev: made.dev, ino: made.ino },
			});
			result = { targetSize: step.targetSize, usedReflink: first.usedReflink };
		} else {
			const next = join(options.scratchDir, `layer-${index + 1}${extname(options.stagedImagePath)}`);
			const step = await native.blockdiffApply({
				bdiffInput,
				targetFile: next,
				baseFile: options.stagedImagePath,
				verify: options.verify && index === lastIndex,
			});
			await rename(next, options.stagedImagePath);
			result = {
				targetSize: step.targetSize,
				usedReflink: result.usedReflink && step.usedReflink,
				targetSha256: step.targetSha256,
			};
		}
		options.onLayerApplied(index);
	}
	if (options.verify && result.targetSha256 === undefined) {
		result = { ...result, targetSha256: (await sha256FileStreaming(options.stagedImagePath, options.signal)).sha256 };
	}
	return result;
}

export function findGenerationRecord(
	history: readonly SnapshotGenerationRecord[],
	target: { readonly generation?: number; readonly snapshotId?: string },
	chain: string,
): SnapshotGenerationRecord {
	const found = history.find(
		(entry) =>
			(target.generation !== undefined && entry.generation === target.generation) ||
			(target.snapshotId !== undefined && entry.snapshotId === target.snapshotId),
	);
	const oldestKept = history.reduce((oldest, entry) => Math.min(oldest, entry.generation), Number.POSITIVE_INFINITY);
	if (!found && target.generation !== undefined && target.generation >= 1 && target.generation < oldestKept) {
		throw new SnapshotError({
			code: "generation-pruned",
			message:
				`Generation ${target.generation} of chain "${chain}" is no longer kept (snapshots.keepGenerations removed it); ` +
				`the oldest generation still kept is ${oldestKept}. ` +
				`Run \`atomic snapshots list --chain ${chain}\` to see the generations you can restore or fork.`,
			retryable: false,
		});
	}
	if (!found) {
		const newest = history.reduce((latest, entry) => Math.max(latest, entry.generation), 0);
		const label =
			target.generation !== undefined ? `Generation ${target.generation}` : `Snapshot "${target.snapshotId}"`;
		throw new SnapshotError({
			code: "generation-not-found",
			message:
				`${label} does not exist on chain "${chain}"; its newest generation is ${newest}. ` +
				`Run \`atomic snapshots list --chain ${chain}\` to see the generations you can restore or fork.`,
			retryable: false,
		});
	}
	return found;
}

/** A generation or snapshot asked for by name on a chain that has no snapshots in this storage. */
export function notFoundOnEmptyChain(
	target: { readonly generation?: number; readonly snapshotId?: string },
	chain: string,
): SnapshotError {
	const label =
		target.generation !== undefined ? `Generation ${target.generation}` : `Snapshot "${target.snapshotId}"`;
	return new SnapshotError({
		code: "generation-not-found",
		message:
			`${label} does not exist on chain "${chain}", which has no snapshots in this storage. Check the chain ID and ` +
			"snapshots.storage; `atomic snapshots list --chain CHAIN_ID` lists a chain's generations.",
		retryable: false,
	});
}

export interface InternalRestoreSnapshotOptions extends RestoreSnapshotOptions, SnapshotCliLayerOptions {
	readonly defaultChain?: string;
	/** Take the worktree's recorded chain only when it was recorded with the storage in use (see `ownChainInStorage`). */
	readonly ownChainInStorageOnly?: boolean;
	readonly rpc?: SnapshotSdkOptions;
	readonly hadLegacySnapshots?: boolean;
	readonly legacySnapshotsAlreadyRemoved?: boolean;
	/** When true (automatic session open), map storage/auth/network errors to conversation-only instead of throwing. */
	readonly degradeOnError?: boolean;
	/** When false (automatic session open), never overwrite an existing/dirty local image; return why: "kept". */
	readonly allowOverwrite?: boolean;
	readonly onAfterMarkerWritten?: () => Promise<void> | void;
	/**
	 * When true (`atomic snapshots restore`), a generation older than the head is refused before anything changes:
	 * restoring it would publish it as a new head. `rollbackSnapshot` and host wakes leave this off.
	 */
	readonly refuseOlderGeneration?: boolean;
	/**
	 * Set by `rollbackSnapshot`: publishing an older generation is the point, so `headMustBe` alone allows it, and a
	 * refusal names the rollback to force rather than a restore.
	 */
	readonly rollback?: boolean;
	/**
	 * A host restore of a virtual machine's disk (`host restore --attach-disk`): the image `imagePath` names in the
	 * mount helper's images folder is built as for a slot, then the helper is asked to attach it as the disk
	 * (`attach-disk`), with no slot and nothing mounted on the host. Needs a mount helper, `imagePath` and `expect`;
	 * `into` must be left out. Atomic keeps its record of the disk as the helper slot named by the image ID.
	 */
	readonly attachDisk?: boolean;
	/**
	 * Set for RPC `rollback_snapshot`: RPC takes no `force`, so a refusal that a detached worktree would avoid names the
	 * RPC step that detaches it.
	 */
	readonly overRpc?: boolean;
	/**
	 * With `overRpc`: whether the session's release save saves the chain this rollback reads, in the storage it reads.
	 * Only then does releasing the worktree and rolling back again work.
	 */
	readonly releaseSavesTarget?: boolean;
	/** Set when invoked through `atomic snapshots host restore` / `host rollback`. */
	readonly hostSurface?: boolean;
	/** Raw `--expect` CLI flag token (resolved file path if file, else raw value) preserved for recovery hints. */
	readonly expectCliValue?: string;
	/**
	 * A memory image to write with this restore (a host restore with `--memory-into`): the one the restored
	 * generation names, decrypted with the key in `keyFile` into the new folder `into` before the disk is touched.
	 * `snapshotId`, when given, is the image the caller expects that generation to name.
	 */
	readonly memory?: { readonly into: string; readonly keyFile: string; readonly snapshotId?: string };
}

/**
 * Writes the memory image `target`'s manifest names into the new folder `options.memory.into`, or refuses with
 * `memory-missing` when it names none, or not the one the caller expects. A retry of the same restore keeps the folder
 * it already wrote only for the same image, key, chain, generation and disk snapshot; for anything else it removes that
 * folder and writes the image the new target names, which must be bound to it.
 */
async function restoreMemoryOfGeneration(
	options: InternalRestoreSnapshotOptions,
	store: SnapshotObjectStore,
	config: ResolvedSnapshotStorageConfig,
	restoredMemory: RestoredMemory,
	target: { readonly chain: string; readonly generation: number; readonly manifest: ImageManifest },
): Promise<void> {
	const memory = options.memory!;
	const named = target.manifest.memory;
	if (named === undefined || (memory.snapshotId !== undefined && named.snapshotId !== memory.snapshotId)) {
		throw new SnapshotError({
			code: "memory-missing",
			message:
				named === undefined
					? `Generation ${target.generation} of chain "${target.chain}" has no memory image; nothing was restored. Restore without the memory options to boot the disk.`
					: `Generation ${target.generation} of chain "${target.chain}" names memory image "${named.snapshotId}", not "${memory.snapshotId}"; nothing was restored. Restore without the memory options to boot the disk.`,
			retryable: false,
		});
	}
	const binding: MemoryImageBinding = {
		chain: target.chain,
		generation: target.generation,
		diskSnapshotId: target.manifest.snapshotId,
	};
	const written = restoredMemory.image;
	if (written !== undefined) {
		if (
			written.image.report.snapshotId === named.snapshotId &&
			written.image.report.keyId === named.keyId &&
			written.binding.chain === binding.chain &&
			written.binding.generation === binding.generation &&
			written.binding.diskSnapshotId === binding.diskSnapshotId
		) {
			return;
		}
		restoredMemory.image = undefined;
		await removeMemoryFolder(written.image.folder);
	}
	const keys = await loadMemoryImageKeys(memory.keyFile, {
		diskKey: await diskEncryptionKeyOf(config, options.env),
		env: options.env ?? process.env,
	});
	if (keys.keyId !== named.keyId) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				`Memory image "${named.snapshotId}", which generation ${target.generation} of chain "${target.chain}" names, was written under key ID ${named.keyId}, ` +
				`but --memory-encryption-key-file holds key ID ${keys.keyId}; nothing was restored. Pass the key the image was saved with.`,
			retryable: false,
		});
	}
	const image = await restoreMemoryImage({
		store,
		into: memory.into,
		keys,
		snapshotId: named.snapshotId,
		binding,
		...(options.signal ? { signal: options.signal } : {}),
	});
	restoredMemory.image = { image, binding };
}

/** What a restore's memory step wrote, and for which target, kept across a restore's retry so the image is fetched once. */
interface RestoredMemory {
	image?: { readonly image: RestoredMemoryImage; readonly binding: MemoryImageBinding };
}

/**
 * Restores a chain's latest snapshot (claim-free, leaving store head at `G`) or restores an
 * explicit generation (`options.generation` / `options.snapshotId`). Stages the new image in a
 * sibling temp file and verifies checksums BEFORE touching any existing local image, preserves
 * dirty/unowned local images unless `force: true`, and rolls back to the previous image if
 * mounting or rollback CAS fails.
 */
/**
 * Why a worktree a host's controller or mount helper keeps mounted, with no record of its files, can't be told apart from
 * one with unsaved changes.
 */
const NO_RECORD_WHILE_ATTACHED =
	"its image is attached, and Atomic has no record of its files to compare with. Once the host reports the image unmounted, a content digest from it (`imageDigest`) can show the image untouched.";

/**
 * Why a built-in Linux worktree with no verified checkpoint reference bound to its marker generation can't be told
 * apart from one with unsaved changes.
 */
const NO_LINUX_CHECKPOINT_REFERENCE =
	"Atomic has no verified checkpoint copy of this worktree's image on a reflink file system to compare with (for example, when the image folder can't clone files or the checkpoint binding is missing).";

/**
 * The refusal of an explicit restore over the worktree at `mountPoint` when Atomic can't compare its files with what
 * it recorded (`why`): nothing tells unsaved edits from none, so nothing is restored unless the caller forces it. It
 * names the command that forces what was `asked` on that folder: the head, a generation or snapshot, or a rollback to
 * one, and says when the refusal mounted the worktree again from its image (`host.mountedAgainFrom`).
 */
export function unconfirmedWorktreeError(
	mountPoint: string,
	chain: string,
	generation: number,
	why: string,
	asked: {
		readonly rollback?: boolean;
		readonly generation?: number;
		readonly snapshotId?: string;
		readonly overRpc?: boolean;
		readonly releaseSavesTarget?: boolean;
	},
	/**
	 * For a worktree a host's controller mounted: whether the controller says it is mounted, which a detach would
	 * change, or can't say. `keepAtLeast` is set when a release that saves changes would add a generation that the
	 * `keepGenerations` cap makes drop the one asked for: the cap now, and the least that keeps it.
	 */
	host?: {
		readonly mount?: "mounted" | "unknown";
		readonly keepAtLeast?: { readonly now: number; readonly needed: number };
		/** The chain the restore reads, which a rollback naming another chain sets apart from the worktree's. */
		readonly restoreChain?: string;
		/**
		 * Whether releasing the worktree, then rolling back again, works: the session's release saves the worktree's own
		 * chain in the storage it was recorded in, that chain is the one the rollback reads, and no other save has moved
		 * its head past the worktree's last one (a save would refuse then).
		 */
		readonly releaseWorks?: boolean;
		/** Storage only the session's settings name, which a shell command needs spelled out. */
		readonly sessionStorage?: string;
		/**
		 * The snapshot the restore would apply, which binds a shell command to it whatever chain and storage the shell's
		 * settings choose: there it either finds that very snapshot or refuses.
		 */
		readonly targetSnapshotId?: string;
		/**
		 * The storage the worktree was saved to, when the session uses another: a fork from this session saves there and
		 * finds no base for the worktree's image, so keeping the changes starts by pointing the session back at it.
		 */
		readonly worktreeStorage?: string;
		/** When the refusal mounted a detached worktree again first, the image path it mounted from. */
		readonly mountedAgainFrom?: string;
	},
): SnapshotError {
	const refused =
		`"${mountPoint}" holds a worktree of chain "${chain}" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ${why} Nothing was restored` +
		(host?.mountedAgainFrom === undefined
			? "."
			: `; the worktree is mounted again from its image "${host.mountedAgainFrom}", with any changes it holds.`);
	const restoreChain = host?.restoreChain ?? chain;
	// An RPC rollback takes no force. Once its host's controller reports the worktree detached, Atomic rolls back into it,
	// when the session's release saves the very chain and storage the rollback reads; otherwise the shell's command.
	if (asked.overRpc === true && asked.rollback === true && host?.mount === "mounted" && host.releaseWorks === true) {
		const release = `\`save_snapshot\` with \`"reason": "release"\``;
		const keep = host.keepAtLeast;
		return new SnapshotError({
			code: "chain-conflict",
			message:
				keep === undefined
					? `${refused} Its host's controller keeps it mounted, and Atomic rolls back into it once it is detached: send ` +
						`${release}, which saves any changes and detaches it, then send \`rollback_snapshot\` again.`
					: `${refused} Its host's controller keeps it mounted, and Atomic rolls back into it once it is detached. ` +
						`A release that saves changes adds a generation, and with \`snapshots.keepGenerations\` at ${keep.now} that drops ` +
						`generation ${generation}: raise \`snapshots.keepGenerations\` to at least ${keep.needed}, then send ${release}, ` +
						`which saves any changes and detaches it, and send \`rollback_snapshot\` again.`,
			retryable: false,
		});
	}
	const overRpc = asked.overRpc === true && asked.rollback === true;
	if (overRpc) {
		// A fork onto a new chain saves the worktree as it is whatever chain the session saves to and wherever its head is,
		// to the session's storage, and needs the worktree's base there or in the base storage. The worktree's record says
		// only where it last saved. A storage address with a secret in it is never printed: the message says where it goes.
		const fork = `\`fork_snapshot\` with \`"newChain": true\``;
		const worktreeStorage = host?.worktreeStorage;
		const worktreeStorageShown =
			worktreeStorage !== undefined && redactStorageSecrets(worktreeStorage) === worktreeStorage;
		const keepChanges =
			worktreeStorage === undefined
				? `${refused} To keep any changes, send ${fork} first, which saves them on a new chain`
				: `${refused} It last saved to other snapshot storage than this session uses, where a fork from this session may not find its base. ` +
					`To keep any changes, first send \`set_snapshots\` with \`"storage": ${worktreeStorageShown ? JSON.stringify(worktreeStorage) : '"WORKTREE_STORAGE_URL"'}\` ` +
					`${worktreeStorageShown ? "" : "(the storage the worktree last saved to) "}and, if it needs one, its \`credential\` ` +
					`(a base kept in other storage is set with \`snapshots.baseStorage\` in the environment, the settings or the SDK), ` +
					`then send ${fork}, which saves them on a new chain there, and check that it saved`;
		// RPC takes no force. Without the very snapshot to name, no shell command is given: one built from the shell's own
		// settings could reach another snapshot.
		if (host?.targetSnapshotId === undefined) {
			return new SnapshotError({
				code: "chain-conflict",
				message: `${keepChanges}. RPC takes no \`force\`: discarding them takes a forced rollback with this session's settings, from the SDK or the CLI.`,
				retryable: false,
			});
		}
		// The command names the snapshot itself, the chain the rollback read, and the storage when only the session's
		// settings name it. A storage address with a secret in it is never printed: the command then says where it goes.
		const storageShown =
			host.sessionStorage !== undefined && redactStorageSecrets(host.sessionStorage) === host.sessionStorage;
		const forced = [
			"atomic snapshots rollback",
			"--snapshot",
			quoteShellWord(host.targetSnapshotId),
			"--chain",
			quoteShellWord(restoreChain),
			...(host.sessionStorage === undefined
				? []
				: ["--storage", storageShown ? quoteShellWord(host.sessionStorage) : "SESSION_STORAGE_URL"]),
			"--worktree",
			quoteShellWord(mountPoint),
			"--force",
		].join(" ");
		return new SnapshotError({
			code: "chain-conflict",
			message:
				`${keepChanges}; to discard them and restore generation ${generation} of chain "${restoreChain}", run \`${forced}\` from a shell` +
				(host.sessionStorage !== undefined && !storageShown
					? `, where SESSION_STORAGE_URL is the snapshot storage the session uses.`
					: "."),
			retryable: false,
		});
	}
	const target =
		asked.snapshotId !== undefined
			? ["--snapshot", quoteShellWord(asked.snapshotId)]
			: asked.generation !== undefined
				? ["--generation", String(asked.generation)]
				: [];
	// The folder is named, so the command forces the same worktree from any folder it is run in.
	const folder = [asked.rollback === true ? "--worktree" : "--into", quoteShellWord(mountPoint)];
	const forced = [
		"atomic snapshots",
		asked.rollback === true ? "rollback" : "restore",
		...target,
		...folder,
		"--force",
	].join(" ");
	const message =
		`${refused} To keep any changes, save them first (\`atomic snapshots save --worktree ${quoteShellWord(mountPoint)}\`, or \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountPoint)}\` when the chain's head has moved on); ` +
		`then, or right away to discard them, restore generation ${generation} with \`${forced}\` (force: true).`;
	return new SnapshotError({ code: "chain-conflict", message, retryable: false });
}

export async function restoreSnapshot(options: RestoreSnapshotOptions): Promise<SnapshotRestoreReport> {
	return restoreSnapshotInternal(options);
}

/**
 * What a restore that mounted the worktree's own image at `folder` again says, in the CLI and when a session opens
 * there.
 */
export function mountedAgainText(
	folder: string,
	report: {
		readonly chain: string;
		readonly generation: number;
		readonly baseId: string;
		readonly mountedAgain: { readonly unsavedChanges: boolean };
	},
): string {
	return report.mountedAgain.unsavedChanges
		? `Mounted ${folder} again; its unsaved changes are kept (changes since generation ${report.generation} of chain ${report.chain}, base ${report.baseId}).`
		: `Mounted ${folder} again (generation ${report.generation} of chain ${report.chain}, base ${report.baseId}, as saved).`;
}

function rollbackForceCommand(
	chain: string,
	mountPoint: string,
	asked: { readonly generation?: number; readonly snapshotId?: string },
): string {
	return [
		"atomic snapshots rollback --chain",
		quoteShellWord(chain),
		...(asked.snapshotId !== undefined
			? ["--snapshot", quoteShellWord(asked.snapshotId)]
			: ["--generation", String(asked.generation)]),
		"--worktree",
		quoteShellWord(mountPoint),
		"--force",
	].join(" ");
}

/**
 * Formats a runnable `--force` retry command preserving the original `rollback` vs `restore` operation, host surface,
 * selected generation/snapshot, target folder flag, supplied `--expect` guard, and ONLY effective CLI overrides
 * (respecting `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` and using validated canonical storage URLs from `config`).
 */
export function recoveryForceCommand(
	chain: string,
	mountPoint: string,
	options: InternalRestoreSnapshotOptions,
	config: ResolvedSnapshotStorageConfig,
): string {
	const cli = options.cli;
	let cliAllowed = false;
	try {
		const allowedSources = parseAllowedSettingsSources(options.env ?? process.env);
		cliAllowed = allowedSources === undefined || allowedSources.has("cli");
	} catch {
		cliAllowed = false;
	}
	const canonicalCliStorageUrl = (
		raw: string | undefined,
		field: "snapshots.storage" | "snapshots.baseStorage",
	): string | undefined => {
		if (raw === undefined) return undefined;
		try {
			return parseSnapshotStorageUrl(raw, "cli", field).canonicalUrl;
		} catch {
			return undefined;
		}
	};
	const effectiveEncKeyFile =
		cliAllowed &&
		typeof cli?.encryption?.keyFile === "string" &&
		config.encryption?.keyFile === cli.encryption.keyFile
			? cli.encryption.keyFile
			: undefined;
	const effectiveBaseEncKeyFile =
		cliAllowed &&
		typeof cli?.baseEncryption?.keyFile === "string" &&
		config.baseEncryption?.keyFile === cli.baseEncryption.keyFile
			? cli.baseEncryption.keyFile
			: undefined;
	const effectiveHelperImageDir =
		cliAllowed && cli?.mountHelperImageDir !== undefined && config.mountHelperImageDir === cli.mountHelperImageDir
			? cli.mountHelperImageDir
			: undefined;
	const effectiveHelperSlotDir =
		cliAllowed && cli?.mountHelperSlotDir !== undefined && config.mountHelperSlotDir === cli.mountHelperSlotDir
			? cli.mountHelperSlotDir
			: undefined;
	const isHostCommand =
		options.hostSurface === true ||
		options.headMustBe !== undefined ||
		options.skipUnacknowledged === true ||
		options.expectGeneration !== undefined ||
		options.expectBase !== undefined ||
		options.memory !== undefined ||
		effectiveHelperImageDir !== undefined ||
		effectiveHelperSlotDir !== undefined ||
		effectiveEncKeyFile !== undefined ||
		effectiveBaseEncKeyFile !== undefined;
	const command = isHostCommand
		? options.rollback === true
			? "atomic snapshots host rollback"
			: "atomic snapshots host restore"
		: options.rollback === true
			? "atomic snapshots rollback"
			: "atomic snapshots restore";
	const parts: string[] = [command, "--chain", quoteShellWord(chain)];
	if (options.snapshotId !== undefined) {
		parts.push("--snapshot", quoteShellWord(options.snapshotId));
	} else if (options.generation !== undefined) {
		parts.push("--generation", String(options.generation));
	}
	if (options.rollback === true && options.into === undefined) {
		parts.push("--worktree", quoteShellWord(mountPoint));
	} else {
		parts.push("--into", quoteShellWord(mountPoint));
	}
	if (options.imagePath !== undefined) parts.push("--image", quoteShellWord(options.imagePath));
	if (options.expectCliValue !== undefined) parts.push("--expect", quoteShellWord(options.expectCliValue));
	if (options.verifyBase === true) parts.push("--verify-base");
	if (cliAllowed && config.onSource === "cli" && config.on === true) parts.push("--snapshots");
	if (cliAllowed && config.storageSource === "cli") {
		const canonicalStorage = canonicalCliStorageUrl(config.storage, "snapshots.storage");
		if (canonicalStorage !== undefined) parts.push("--storage", quoteShellWord(canonicalStorage));
	}
	if (cliAllowed && config.credentialFileSource === "cli" && config.credentialFile !== undefined) {
		parts.push("--credential-file", quoteShellWord(config.credentialFile));
	}
	if (cliAllowed && config.baseStorageSource === "cli") {
		const canonicalBaseStorage = canonicalCliStorageUrl(config.baseStorage, "snapshots.baseStorage");
		if (canonicalBaseStorage !== undefined) parts.push("--base-storage", quoteShellWord(canonicalBaseStorage));
	}
	if (cliAllowed && config.baseCredentialFileSource === "cli" && config.baseCredentialFile !== undefined) {
		parts.push("--base-credential-file", quoteShellWord(config.baseCredentialFile));
	}
	if (effectiveEncKeyFile !== undefined) {
		parts.push("--encryption-key-file", quoteShellWord(effectiveEncKeyFile));
	}
	if (effectiveBaseEncKeyFile !== undefined) {
		parts.push("--base-encryption-key-file", quoteShellWord(effectiveBaseEncKeyFile));
	}
	if (cliAllowed && config.mountHelperSource === "cli" && config.mountHelper !== undefined) {
		parts.push("--mount-helper", quoteShellWord(config.mountHelper));
	}
	if (effectiveHelperImageDir !== undefined) {
		parts.push("--mount-helper-image-dir", quoteShellWord(effectiveHelperImageDir));
	}
	if (effectiveHelperSlotDir !== undefined) {
		parts.push("--mount-helper-slot-dir", quoteShellWord(effectiveHelperSlotDir));
	}
	if (options.headMustBe !== undefined) parts.push("--head-must-be", String(options.headMustBe));
	if (options.skipUnacknowledged === true) parts.push("--skip-unacknowledged");
	if (options.expectGeneration !== undefined) parts.push("--expect-generation", String(options.expectGeneration));
	if (options.expectBase !== undefined) {
		parts.push("--expect-base", quoteShellWord(options.expectBase.baseId));
		parts.push("--expect-raw-sha256", quoteShellWord(options.expectBase.rawSha256));
		if (options.expectBase.compactSha256 !== undefined) {
			parts.push("--expect-compact-sha256", quoteShellWord(options.expectBase.compactSha256));
		}
	}
	if (options.memory !== undefined) {
		parts.push("--memory-into", quoteShellWord(options.memory.into));
		parts.push("--memory-encryption-key-file", quoteShellWord(options.memory.keyFile));
		if (options.memory.snapshotId !== undefined) {
			parts.push("--memory-snapshot", quoteShellWord(options.memory.snapshotId));
		}
	}
	parts.push("--force");
	return parts.join(" ");
}

function keepLocalAdvice(
	chain: string,
	mountPoint: string,
	asked: { readonly rollback?: boolean; readonly generation?: number; readonly snapshotId?: string },
): string {
	const folder = quoteShellWord(mountPoint);
	const discard =
		asked.rollback === true
			? `\`${rollbackForceCommand(chain, mountPoint, asked)}\` (force: true) to discard local edits and roll back.`
			: `\`atomic snapshots restore --chain ${quoteShellWord(chain)} --into ${folder} --force\` (force: true) to discard local edits and restore.`;
	return `Run \`atomic snapshots fork --new-chain --worktree ${folder}\` to save local edits on a new chain, or ${discard}`;
}

function keptChangesConflict(
	chain: string,
	localMarker: WorktreeChainMarker | undefined,
	head: { readonly generation: number; readonly updatedAt: string },
): Pick<SnapshotErrorInit, "conflict" | "headGeneration" | "expectedGeneration" | "headUpdatedAt"> {
	if (localMarker?.chain !== chain || localMarker.generation === head.generation) return {};
	return {
		conflict: "head-advanced",
		headGeneration: head.generation,
		expectedGeneration: localMarker.generation,
		headUpdatedAt: head.updatedAt,
	};
}

/**
 * The one generation a rollback names, checked before anything runs: a caller that isn't typed (RPC, JavaScript) can
 * send both, neither, or a value of the wrong type, and none of those may reach the store.
 */
function rollbackTarget(options: {
	readonly generation?: unknown;
	readonly snapshotId?: unknown;
}): { readonly generation: number } | { readonly snapshotId: string } {
	const { generation, snapshotId } = options;
	if (
		generation !== undefined &&
		snapshotId === undefined &&
		Number.isSafeInteger(generation) &&
		(generation as number) >= 1
	)
		return { generation: generation as number };
	if (
		snapshotId !== undefined &&
		generation === undefined &&
		typeof snapshotId === "string" &&
		snapshotId.trim() !== ""
	)
		return { snapshotId };
	throw new SnapshotError({
		code: "invalid-setting",
		message:
			"A rollback needs exactly one of `generation` (a whole number of 1 or more) or `snapshotId` (a non-empty string): name the generation to roll back to.",
		retryable: false,
	});
}

/** Rolls back (or forward) to one earlier or later generation of the chain, named by `generation` or `snapshotId`. */
export async function rollbackSnapshot(options: RollbackSnapshotOptions): Promise<SnapshotRestoreReport> {
	return rollbackSnapshotInternal(options);
}

export async function rollbackSnapshotInternal(
	options: RollbackSnapshotOptions &
		SnapshotCliLayerOptions &
		SnapshotSessionChainOptions & {
			/** Asked for by RPC `rollback_snapshot` (see `InternalRestoreSnapshotOptions.overRpc`). */
			readonly overRpc?: boolean;
			readonly releaseSavesTarget?: boolean;
		},
): Promise<SnapshotRestoreReport> {
	const target = rollbackTarget(options as { readonly generation?: unknown; readonly snapshotId?: unknown });
	return restoreSnapshotInternal({
		cwd: options.cwd,
		chain: options.chain,
		defaultChain: options.defaultChain,
		...(options.rpc !== undefined ? { rpc: options.rpc } : {}),
		...(options.ownChainInStorageOnly ? { ownChainInStorageOnly: true } : {}),
		...target,
		into: options.into,
		imagePath: options.imagePath,
		expect: options.expect,
		verifyBase: options.verifyBase,
		force: options.force,
		snapshots: options.snapshots,
		cli: options.cli,
		...(options.surface !== undefined ? { surface: options.surface } : {}),
		mountController: options.mountController,
		agentDir: options.agentDir,
		env: options.env,
		onProgress: options.onProgress,
		signal: options.signal,
		...(options.headMustBe !== undefined ? { headMustBe: options.headMustBe } : {}),
		...(options.expectGeneration !== undefined ? { expectGeneration: options.expectGeneration } : {}),
		...(options.expectBase !== undefined ? { expectBase: options.expectBase } : {}),
		...(options.overRpc ? { overRpc: true } : {}),
		...(options.releaseSavesTarget ? { releaseSavesTarget: true } : {}),
		rollback: true,
	});
}

/**
 * Atomically installs `srcPath` at `destPath` ONLY if `destPath` does not exist, removing `srcPath`
 * after the hard link succeeds. Never falls back to an overwriting `rename`.
 */
async function installFileNoClobber(
	srcPath: string,
	destPath: string,
): Promise<{ readonly status: "installed" | "exists" | "unsupported"; readonly code?: string }> {
	try {
		await link(srcPath, destPath);
		await unlink(srcPath).catch(() => {});
		return { status: "installed" };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "EEXIST") return { status: "exists", code };
		return { status: "unsupported", code };
	}
}

const RESTORE_BACKUP_PREFIX = ".atomic-restore-prev-";
/** A restored image a failed restore set aside because it may hold writes: no clean-up or sweep removes it. */
const RESTORE_KEPT_PREFIX = ".atomic-restore-kept-";

/**
 * The refusal for a restore record naming an image an earlier rollback into `targetImagePath` moved aside before it
 * stopped, while that file is there: `undefined` only when the record names none, or the file is gone. A name Atomic
 * doesn't keep images under, a file that can't be looked at, or one that isn't the image it recorded is refused with
 * nothing to delete.
 */
async function keptImageRefusal(
	marker: WorktreeRestoreMarker,
	targetImagePath: string,
	imageExtension: string,
	record: string,
): Promise<SnapshotError | undefined> {
	const kept: unknown = marker.keptImagePath;
	if (kept === undefined) return undefined;
	const inspect = (why: string) =>
		new SnapshotError({
			code: "chain-conflict",
			message:
				`"${record}" names "${String(kept)}" as the image an earlier rollback into "${targetImagePath}" moved aside, but ${why}. ` +
				`Nothing was moved or deleted; check that file and "${record}" before you change either.`,
			retryable: false,
		});
	if (
		typeof kept !== "string" ||
		dirname(kept) !== dirname(targetImagePath) ||
		!basename(kept).startsWith(RESTORE_KEPT_PREFIX) ||
		!basename(kept).endsWith(imageExtension)
	) {
		return inspect("that isn't a name Atomic keeps an image under beside it");
	}
	let file: Awaited<ReturnType<typeof lstat>> & { dev: bigint; ino: bigint };
	try {
		file = await lstat(kept, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		return inspect(`it can't be looked at (${error instanceof Error ? error.message : String(error)})`);
	}
	const recorded = marker.installedStamp;
	if (
		!file.isFile() ||
		recorded === undefined ||
		file.dev.toString() !== recorded.dev ||
		file.ino.toString() !== recorded.ino
	) {
		return inspect("the file there isn't the image it moved");
	}
	return new SnapshotError({
		code: "chain-conflict",
		message:
			`An earlier rollback into "${targetImagePath}" stopped after it moved the image it restored to "${kept}", ` +
			"which may have been written to while mounted. Delete that file once you don't need it, then run the command again.",
		retryable: false,
	});
}

/** Refuses when the controller reports another image mounted at `mountPoint`: restoring would hide or detach it. */
async function assertNoOtherImageMounted(
	controller: SnapshotMountController,
	mountPoint: string,
	targetImagePath: string,
	into: string | undefined,
): Promise<void> {
	if (typeof controller.mountedImagePath !== "function") return;
	const mounted = await controller.mountedImagePath(mountPoint);
	if (mounted === undefined) return;
	if (isUnidentifiableLinuxMountSentinel(mounted)) {
		throw new SnapshotError({
			code: "chain-conflict",
			message: `"${mountPoint}" already has a mounted filesystem whose backing image could not be identified ("${mounted}"); restoring here would hide or detach it. Unmount it first${into !== undefined ? `, or restore into another directory with ${into}` : ""}.`,
			retryable: false,
		});
	}
	const [actual, expected] = await Promise.all([
		canonicalWorktreePath(mounted),
		canonicalWorktreePath(targetImagePath),
	]);
	if (actual !== expected) {
		throw new SnapshotError({
			code: "chain-conflict",
			message: `"${mountPoint}" already has another disk image mounted ("${mounted}"); restoring here would hide or detach it. Unmount it first${into !== undefined ? `, or restore into another directory with ${into}` : ""}.`,
			retryable: false,
		});
	}
}

/** The marker of an interrupted restore into exactly this target, or `undefined` when it names another or none. */
function boundRestoreMarker(
	marker: WorktreeRestoreMarker | undefined,
	targetImagePath: string,
): WorktreeRestoreMarker | undefined {
	if (!marker?.targetImagePath) return undefined;
	return resolve(marker.targetImagePath) === resolve(targetImagePath) ? marker : undefined;
}

type RecordedBackup =
	| { readonly kind: "none" }
	| { readonly kind: "ours"; readonly path: string }
	| { readonly kind: "unsafe"; readonly path: string; readonly reason: string };

const BACKUP_NAME_BODY = /^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const RESTORE_HOLD_PREFIX = ".atomic-restore-hold-";
const HOLD_NAME_BODY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * Inspection-only refusal when an earlier restore or cleanup recorded a private `.atomic-restore-hold-` holding path
 * (`holdBackupPath`) before moving a backup there for disposal and that holding file is still on disk.
 * Never authorizes automatic move, overwrite, or deletion; returns `undefined` only when no holding path is recorded
 * or the holding file is already gone (`ENOENT`).
 */
async function holdBackupRefusal(
	marker: WorktreeRestoreMarker,
	targetImagePath: string,
	imageExtension: string,
	record: string,
): Promise<SnapshotError | undefined> {
	const held: unknown = marker.holdBackupPath;
	if (held === undefined) return undefined;
	const inspect = (why: string) =>
		new SnapshotError({
			code: "chain-conflict",
			message:
				`"${record}" names "${String(held)}" as a held backup from an earlier restore into "${targetImagePath}", but ${why}. ` +
				`Nothing was moved or deleted; inspect "${String(held)}", "${targetImagePath}", and "${record}" before changing any of them.`,
			retryable: false,
		});
	if (typeof held !== "string") {
		return inspect("that isn't a valid path");
	}
	const resolvedHold = resolve(held);
	const holdName = basename(resolvedHold);
	if (
		dirname(resolvedHold) !== dirname(resolve(targetImagePath)) ||
		!holdName.startsWith(RESTORE_HOLD_PREFIX) ||
		!holdName.endsWith(imageExtension) ||
		!HOLD_NAME_BODY.test(holdName.slice(RESTORE_HOLD_PREFIX.length, holdName.length - imageExtension.length))
	) {
		return inspect("that isn't a holding path Atomic writes beside this image");
	}
	try {
		await lstat(resolvedHold);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		return inspect(`it can't be inspected (${error instanceof Error ? error.message : String(error)})`);
	}
	const rawBackup: unknown = marker.backupImagePath;
	let confinedBackup: string | undefined;
	if (typeof rawBackup === "string") {
		const resolvedBackup = resolve(rawBackup);
		const backupName = basename(resolvedBackup);
		if (
			dirname(resolvedBackup) === dirname(resolve(targetImagePath)) &&
			backupName.startsWith(RESTORE_BACKUP_PREFIX) &&
			backupName.endsWith(imageExtension) &&
			BACKUP_NAME_BODY.test(
				backupName.slice(RESTORE_BACKUP_PREFIX.length, backupName.length - imageExtension.length),
			)
		) {
			const exists = await lstat(resolvedBackup)
				.then(() => true)
				.catch(() => false);
			if (exists) confinedBackup = resolvedBackup;
		}
	}
	const alsoBackup = confinedBackup !== undefined ? ` (and a file also sits at "${confinedBackup}")` : "";
	const inspectBackup = confinedBackup !== undefined ? ` and inspect "${confinedBackup}" before changing it` : "";
	return new SnapshotError({
		code: "chain-conflict",
		message:
			`An earlier restore into "${targetImagePath}" stopped after moving its backup to "${resolvedHold}" for cleanup, ` +
			`and "${resolvedHold}" still exists${alsoBackup} alongside the live image at "${targetImagePath}" and the restore record at "${record}". ` +
			`Nothing was moved, mounted, or deleted. Inspect "${resolvedHold}" against "${targetImagePath}"${inspectBackup}; ` +
			`once nothing holds "${resolvedHold}" and you no longer need it, delete "${resolvedHold}" and run the command again.`,
		retryable: false,
	});
}

/**
 * The image a bound marker says was moved aside: none when the marker names none or nothing is there; ours only when it
 * is a regular file beside the target, named as a restore of this image names its backup, and unchanged since the move
 * (`originalStamp`); unsafe otherwise, so it is neither moved nor deleted.
 */
async function recordedBackup(
	marker: WorktreeRestoreMarker,
	targetImagePath: string,
	imageExtension: string,
): Promise<RecordedBackup> {
	if (!marker.backupImagePath) return { kind: "none" };
	const backup = resolve(marker.backupImagePath);
	let st: Awaited<ReturnType<typeof lstat>>;
	try {
		st = await lstat(backup);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { kind: "none" };
		return { kind: "unsafe", path: backup, reason: `it can't be inspected (${(error as Error).message})` };
	}
	const name = basename(backup);
	if (
		dirname(backup) !== dirname(resolve(targetImagePath)) ||
		!name.startsWith(RESTORE_BACKUP_PREFIX) ||
		!name.endsWith(imageExtension) ||
		!BACKUP_NAME_BODY.test(name.slice(RESTORE_BACKUP_PREFIX.length, name.length - imageExtension.length))
	) {
		return { kind: "unsafe", path: backup, reason: "it isn't where or how a restore of this image names its backup" };
	}
	if (!st.isFile()) return { kind: "unsafe", path: backup, reason: "it isn't a regular file" };
	if (
		marker.originalStamp === undefined ||
		!sameFileContentStamp(await readBackingFileStamp(backup), marker.originalStamp)
	) {
		return { kind: "unsafe", path: backup, reason: "it isn't the image that restore moved aside, unchanged" };
	}
	return { kind: "ours", path: backup };
}

function unsafeBackupKept(
	targetImagePath: string,
	backup: { readonly path: string; readonly reason: string },
): SnapshotError {
	return new SnapshotError({
		code: "chain-conflict",
		message:
			`An earlier restore into "${targetImagePath}" names "${backup.path}" as the image it moved aside, but ${backup.reason}; ` +
			`nothing was moved or deleted. Check that file: move it back to "${targetImagePath}" if it holds your work, or delete it, then retry.`,
		retryable: false,
	});
}

/** A restore that moved the worktree's image aside and couldn't be sure what it would put back: it moved nothing more. */
function backupNotPutBack(cause: string, backupPath: string, targetImagePath: string): SnapshotError {
	return new SnapshotError({
		code: "chain-conflict",
		message:
			`${cause}, and the image it moved aside to "${backupPath}" couldn't be put back safely: that name no longer holds ` +
			`the file the restore moved there, or a file took its place at "${targetImagePath}". Nothing was mounted or deleted. ` +
			`Check the files at both names: keep the one that holds your work at "${targetImagePath}", then retry.`,
		retryable: false,
	});
}

function interruptedRestoreKept(
	targetImagePath: string,
	backupPath: string,
	marker: WorktreeRestoreMarker,
	force: string | undefined,
): SnapshotError {
	const atTarget =
		marker.phase === "installed"
			? `the restored generation ${marker.generation} of chain "${marker.chain}", changed since that restore placed it`
			: `the restored generation ${marker.generation} of chain "${marker.chain}", or a file that appeared there`;
	return new SnapshotError({
		code: "chain-conflict",
		message:
			`An earlier restore into "${targetImagePath}" was interrupted. The image at that path is ${atTarget}; ` +
			`your previous image is kept at "${backupPath}". Keep the one you want at "${targetImagePath}", delete the other, then retry` +
			(force !== undefined
				? `, or pass ${force} to restore over "${targetImagePath}" and delete "${backupPath}".`
				: "."),
		retryable: false,
	});
}

function interruptedInstalledNoBackupKept(
	targetImagePath: string,
	marker: WorktreeRestoreMarker,
	record: string,
	force: string | undefined,
): SnapshotError {
	return new SnapshotError({
		code: "chain-conflict",
		message:
			`An earlier restore of generation ${marker.generation} of chain "${marker.chain}" into "${targetImagePath}" was interrupted after placing the image, ` +
			`and Atomic can't verify that it wasn't edited since. Atomic kept "${targetImagePath}" and its restore record at "${record}". ` +
			`Inspect or save what you want from "${targetImagePath}", then remove it and "${record}" to retry` +
			(force !== undefined ? `, or pass ${force} to restore over "${targetImagePath}".` : "."),
		retryable: false,
	});
}

/** A mount helper as a restore resolved it: its socket, an absolute path, and its images folder. */
interface MountHelperRoute {
	readonly socket: string;
	readonly imageDir?: string;
}

/** The mount helper an interrupted restore recorded that it went through, when its record names one. */
function recordedMountHelper(marker: WorktreeRestoreMarker): MountHelperRoute | undefined {
	const route = marker.mountHelper as { readonly socket?: unknown; readonly imageDir?: unknown } | undefined;
	if (typeof route?.socket !== "string" || route.socket === "") return undefined;
	if (route.imageDir !== undefined && typeof route.imageDir !== "string") return undefined;
	return { socket: route.socket, ...(route.imageDir !== undefined ? { imageDir: route.imageDir } : {}) };
}

/**
 * Keeps the token a mount helper gives for each virtual machine's disk this restore attaches in Atomic's record of that
 * disk, under `imageDir`, with the helper `route` that gave it. A token is only ever sent back to that same helper.
 */
function diskAttachmentsKeptIn(imageDir: string, route: MountHelperRoute): MountHelperDiskAttachments {
	return {
		keep: (imageId, attachment) =>
			writeDiskAttachment(diskStateDir(imageDir, imageId), { version: 1, imageId, attachment, mountHelper: route }),
		find: async (imageId) => {
			const record = await readDiskAttachment(diskStateDir(imageDir, imageId));
			if (record === undefined) return undefined;
			// A record of another disk, or from another helper, is no "no record": nothing is detached by name instead.
			if (record.imageId !== imageId || record.mountHelper.socket !== route.socket) {
				throw new SnapshotError({
					code: "corrupt",
					message:
						`Atomic's record of the disk "${imageId}" names the image ID "${record.imageId}" and the mount helper at ` +
						`"${record.mountHelper.socket}", not this restore's "${route.socket}", so Atomic detaches nothing.`,
					retryable: false,
				});
			}
			return record.attachment;
		},
		forget: (imageId) => removeDiskAttachment(diskStateDir(imageDir, imageId)),
	};
}

/**
 * What a restore through a mount helper left for the host to settle when the helper may hold the image it placed: the
 * image, the previous one beside it, the memory folder it wrote, its record, and the helper it went through.
 */
interface HeldImage {
	readonly targetImagePath: string;
	readonly backupPath: string | undefined;
	readonly record: string;
	/** A virtual machine's disk (`--attach-disk`), not a slot. */
	readonly disk: boolean;
	/**
	 * The helper the restore that placed the image went through, `undefined` when Atomic has no record of it: only that
	 * helper's answer counts.
	 */
	readonly helper: MountHelperRoute | undefined;
	/** The `--memory-into` folder this restore wrote and kept, when it did. */
	readonly memoryFolder?: string;
}

/**
 * How a host goes on when the mount helper may hold the image a restore placed: nothing in it detaches or deletes that
 * image, the previous one or a memory folder before the same helper confirms the detach and the host has kept copies.
 */
function heldImageAdvice(held: HeldImage): string {
	const what = held.disk ? "that disk" : "that image";
	const detach = `atomic snapshots host detach --image ${quoteShellWord(held.targetImagePath)}`;
	const confirmed = "and go on only once it reports the image detached or not attached";
	const helper =
		held.helper !== undefined
			? `Ask the mount helper the restore that placed it went through whether it holds ${what}: if it does, it stays usable as it is. ` +
				`To restore again, detach it first through that same helper with \`${detach} ${mountHelperFlags(held.helper)}\`, ` +
				`run where ${ENV_SNAPSHOTS_SETTINGS_SOURCES} is unset or includes flags so that helper is the one asked, ${confirmed}. `
			: `Atomic has no record of the mount helper the restore that placed it went through. Find that helper and ask it whether it holds ${what}: ` +
				`if it does, it stays usable as it is. To restore again, detach "${held.targetImagePath}" first through that helper, with the atomic snapshots host detach command ` +
				`and that helper's socket and images folder as --mount-helper and --mount-helper-image-dir, where ${ENV_SNAPSHOTS_SETTINGS_SOURCES} is unset or includes flags, ` +
				`${confirmed}: another helper's answer says nothing about it. `;
	const kept = [held.targetImagePath, held.backupPath, held.memoryFolder]
		.filter((path): path is string => path !== undefined)
		.map((path) => `"${path}"`);
	const keptList = kept.length > 1 ? `${kept.slice(0, -1).join(", ")} and ${kept.at(-1)}` : kept[0];
	return (
		helper +
		`Then move ${keptList} somewhere else to keep ${kept.length > 1 ? "them" : "it"}, delete the record "${held.record}", ` +
		`and run the restore again: it builds the generation from storage.` +
		(held.disk && held.memoryFolder === undefined
			? " A memory folder a restore of that disk wrote with --memory-into stays as well: move it too, or name a new one."
			: "")
	);
}

/** The `--mount-helper` and `--mount-helper-image-dir` flags that name `route`. */
function mountHelperFlags(route: MountHelperRoute): string {
	return [
		"--mount-helper",
		quoteShellWord(route.socket),
		...(route.imageDir !== undefined ? ["--mount-helper-image-dir", quoteShellWord(route.imageDir)] : []),
	].join(" ");
}

/**
 * The error of a restore through a mount helper whose attach failed without the helper's own refusal (its answer was
 * lost, or wasn't one Atomic could read): the helper may hold the restored image, so it, the previous one beside it and
 * the restore's record all stay.
 */
function attachOutcomeUnknownKept(failure: unknown, held: HeldImage): SnapshotError {
	const cause = toSnapshotError(failure);
	const previous = held.backupPath !== undefined ? `, your previous image at "${held.backupPath}"` : "";
	const memory = held.memoryFolder !== undefined ? `, the memory folder "${held.memoryFolder}"` : "";
	return new SnapshotError({
		code: cause.code,
		message:
			`${cause.message} The mount helper may have ${held.disk ? "attached" : "mounted"} the restored image at "${held.targetImagePath}" all the same, so Atomic left it there` +
			`${previous}${memory} and its record of the restore at "${held.record}". ${heldImageAdvice(held)}`,
		retryable: false,
		cause: failure,
	});
}

/**
 * The refusal of a restore at a virtual machine's disk after an earlier restore into it was interrupted once the image
 * was placed: the mount helper may have attached it, and Atomic can't tell, so it keeps every image and the record.
 */
function interruptedDiskRestoreKept(marker: WorktreeRestoreMarker, held: HeldImage): SnapshotError {
	return new SnapshotError({
		code: "chain-conflict",
		message:
			`An earlier restore of generation ${marker.generation} of chain "${marker.chain}" into the virtual machine's disk "${held.targetImagePath}" was interrupted ` +
			`after it placed the image, and the mount helper may have attached it, so Atomic doesn't detach, replace or delete anything there, even with --force (force: true). ` +
			heldImageAdvice(held),
		retryable: false,
	});
}

/**
 * Refusal when an interrupted built-in Windows VHDX restore left an `installed` restore marker and positive readback
 * cannot confirm the image is detached (`attached` or `unknown`): Atomic never detaches, deletes, or overwrites the
 * image or marker (even with `--force`), and never offers a detach or deletion shortcut on unknown attachment state.
 */
function interruptedWindowsRestoreAttachmentKept(options: {
	readonly targetImagePath: string;
	readonly backupPath: string | undefined;
	readonly record: string;
	readonly marker: WorktreeRestoreMarker;
	readonly state: "attached" | "unknown";
}): SnapshotError {
	const { targetImagePath, backupPath, record, marker, state } = options;
	const stateDesc =
		state === "attached"
			? "is still attached"
			: "has an unknown attachment state (Windows could not confirm it is detached)";
	const backupNote = backupPath !== undefined ? `, your previous image at "${backupPath}",` : "";
	const quotedImage = quoteShellWord(targetImagePath, "win32");
	const guidance =
		state === "unknown"
			? `Check whether Windows has "${targetImagePath}" attached (for example with \`Get-DiskImage -ImagePath ${quotedImage}\` in an administrator PowerShell) ` +
				`and verify who owns it before taking any action; once confirmed detached, keep any image you want to preserve and retry.`
			: `Verify who owns the live attachment of "${targetImagePath}" (for example with \`Get-DiskImage -ImagePath ${quotedImage}\` in an administrator PowerShell) ` +
				`and copy aside any changes you want to keep before detaching it; once confirmed detached, retry.`;
	return new SnapshotError({
		code: "chain-conflict",
		message:
			`An earlier restore of generation ${marker.generation} of chain "${marker.chain}" placed "${targetImagePath}", which ${stateDesc}. ` +
			`Atomic kept "${targetImagePath}"${backupNote} and its restore record at "${record}" unchanged, without detaching, replacing, or deleting anything (even with --force). ` +
			guidance,
		retryable: false,
	});
}

/**
 * Moves an interrupted restore's backup back to the target, never replacing anything there. When it is the image the
 * worktree's last clean save recorded, unchanged, the chain marker is stamped again so it still counts as clean
 * (moving a file changes its change time, not its bytes).
 */
async function putOriginalBack(
	stateDir: string,
	backupPath: string,
	targetImagePath: string,
	marker: WorktreeRestoreMarker,
	localMarker: WorktreeChainMarker | undefined,
	force: string | undefined,
	hostDigest: (() => Promise<string | undefined>) | undefined,
): Promise<WorktreeChainMarker | undefined> {
	if (!(await moveNoReplace(backupPath, targetImagePath, force))) {
		throw new SnapshotError({
			code: "chain-conflict",
			message: `A file appeared at "${targetImagePath}" while putting back the image an interrupted restore had moved aside; both are kept. Your previous image is at "${backupPath}".`,
			retryable: false,
		});
	}
	return await readoptCleanOriginal(stateDir, targetImagePath, marker, localMarker, hostDigest);
}

/**
 * `hostDigest`, for an image a host owns, gives its content digest now: such an image counts as clean again only when
 * that digest equals the one recorded right before it was moved aside.
 */
async function readoptCleanOriginal(
	stateDir: string,
	targetImagePath: string,
	marker: WorktreeRestoreMarker,
	localMarker: WorktreeChainMarker | undefined,
	hostDigest: (() => Promise<string | undefined>) | undefined,
): Promise<WorktreeChainMarker | undefined> {
	if (
		marker.originalClean !== true ||
		marker.originalStamp === undefined ||
		localMarker === undefined ||
		resolve(localMarker.imagePath) !== resolve(targetImagePath)
	) {
		return localMarker;
	}
	if (!sameFileContentStamp(await readBackingFileStamp(targetImagePath), marker.originalStamp)) return localMarker;
	if (hostDigest !== undefined && !sameHostDigest(marker.originalDigest, await hostDigest())) return localMarker;
	const readopted: WorktreeChainMarker = {
		...localMarker,
		imageStamp: await markImageClean(targetImagePath),
		savedWhileMounted: true,
	};
	await writeChainMarker(stateDir, readopted);
	return readopted;
}

export async function restoreSnapshotInternal(options: InternalRestoreSnapshotOptions): Promise<SnapshotRestoreReport> {
	let attemptOptions = options;
	let attachedDisk: AttachedDiskAttempt | undefined;
	let attached: MountHelperAttachedDisk | undefined;
	let askedToAttach = false;
	let detachedAfterAsking = false;
	if (options.attachDisk === true) {
		let target: { readonly into: string; readonly config: ResolvedSnapshotStorageConfig };
		try {
			target = await attachedDiskTarget(options);
		} catch (error) {
			const err = toSnapshotError(error);
			return { status: "conversation-only", why: "error", message: err.message, error: err };
		}
		attemptOptions = { ...options, into: target.into };
		attachedDisk = {
			config: target.config,
			onAsk: () => {
				askedToAttach = true;
				detachedAfterAsking = false;
			},
			onDetached: () => {
				if (askedToAttach) detachedAfterAsking = true;
			},
			onAnswer: (answer) => {
				attached = answer;
			},
		};
	}
	// The memory folder is this restore's own: one whose disk wasn't restored is no use to anyone. Unless the helper may
	// hold the disk: it was asked to attach it, didn't refuse, and nothing detached it since. Then the helper may start
	// the machine from that folder, so the folder stays.
	const memoryMayBeInUse = (failure: unknown): boolean =>
		askedToAttach && !detachedAfterAsking && !isMountHelperRefusal(failure);
	const restoredMemory: RestoredMemory = {};
	let report: SnapshotRestoreReport;
	try {
		report = await restoreSnapshotAttempt(attemptOptions, true, restoredMemory, attachedDisk);
	} catch (error) {
		if (restoredMemory.image !== undefined && !memoryMayBeInUse(error)) {
			await removeMemoryFolder(restoredMemory.image.image.folder).catch(() => {});
		}
		throw error;
	}
	const written = restoredMemory.image;
	if (report.status !== "restored" && report.status !== "current") {
		const failure = report.status === "conversation-only" ? report.error : undefined;
		if (written !== undefined && !memoryMayBeInUse(failure)) await removeMemoryFolder(written.image.folder);
		return report;
	}
	return {
		...report,
		...(written !== undefined ? { memory: written.image.report } : {}),
		...(attached !== undefined ? { attachedDisk: attached } : {}),
	};
}

/** How a restore attaches a virtual machine's disk: the settings it runs with, and what the helper answered. */
interface AttachedDiskAttempt {
	/** The settings resolved once, where the restore was asked from, with the mount helper they name checked. */
	readonly config: ResolvedSnapshotStorageConfig;
	/** Called right before the restore asks the helper to attach the disk. */
	readonly onAsk: () => void;
	/** Called once the helper detached the disk the restore attached. */
	readonly onDetached: () => void;
	readonly onAnswer: (answer: MountHelperAttachedDisk) => void;
}

/**
 * The settings a restore that attaches a virtual machine's disk runs with, resolved once where the restore was asked
 * from and naming a mount helper with its slots folder, and where Atomic keeps its record of the disk: the helper slot
 * named by the image's ID, `<slotDir>/<imageId>.root`. That folder is only the record's name: it is never made, read
 * or resolved, and no settings are read from it. `host save --worktree` names the same one.
 */
async function attachedDiskTarget(
	options: InternalRestoreSnapshotOptions,
): Promise<{ readonly into: string; readonly config: ResolvedSnapshotStorageConfig }> {
	const refuse = (message: string): never => {
		throw new SnapshotError({ code: "invalid-setting", message, retryable: false });
	};
	if (options.into !== undefined) {
		refuse(
			"A virtual machine's disk is attached with no worktree folder: leave out --into (into) with --attach-disk.",
		);
	}
	if (options.imagePath === undefined) {
		refuse(
			"Name the disk with --image <mountHelperImageDir>/<imageId>.img (imagePath): the mount helper attaches only images in its images folder.",
		);
	}
	const config = await resolveEffectiveSnapshotConfig({
		cwd: options.cwd,
		agentDir: options.agentDir,
		env: options.env,
		cli: options.cli,
		sdk: options.snapshots,
		rpc: options.rpc,
		chainOverride: options.chain,
		requireStorageWhenEnabled: false,
	});
	if (
		config.mountHelper === undefined ||
		(options.mountController ?? options.snapshots?.mountController) !== undefined
	) {
		refuse("--attach-disk asks a mount helper to attach the disk: set --mount-helper (snapshots.mountHelper).");
	}
	if (config.mountHelperSlotDir === undefined) {
		refuse(
			"Atomic keeps its record of an attached disk under the mount helper's slots folder, named by the image ID: set " +
				"--mount-helper-slot-dir (snapshots.mountHelperSlotDir).",
		);
	}
	const imageId = mountHelperImageId(options.imagePath!, mountHelperFoldersOf(config));
	return { into: join(config.mountHelperSlotDir!, `${imageId}.root`), config };
}

/**
 * Deletes the worktree image at `imagePath` once it is proven to be the file `proof` describes (same file, same size
 * and modification time). It is first moved to a private holding name next to it that no sweep of leftovers ever
 * deletes (`.atomic-restore-hold-`), so an image moved there that isn't proven yet, as after a kill right after the
 * move, is kept. `true` once the proven image is gone from `imagePath`; `false`, with the image back at `imagePath`,
 * when it can't be moved or isn't that file. Throws `chain-conflict` naming both when it isn't that file and can't be
 * put back, because another file took `imagePath` meanwhile or the move back failed: it stays at the holding name, and
 * nothing goes on to replace or delete either.
 */
async function deleteProvenImage(imagePath: string, proof: BackingFileStatStamp): Promise<boolean> {
	const holdPath = join(dirname(imagePath), `.atomic-restore-hold-${randomUUID()}${extname(imagePath)}`);
	try {
		await rename(imagePath, holdPath);
	} catch {
		return false;
	}
	const held = await readBackingFileStamp(holdPath).catch(() => undefined);
	if (held !== undefined && sameBackingFile(proof, held) && held.mtimeNs === proof.mtimeNs) {
		// A proven image that can't be deleted stays at the holding name, out of the way.
		await unlink(holdPath).catch(() => {});
		return true;
	}
	let notBack: string;
	let cause: unknown;
	try {
		if (await moveNoReplace(holdPath, imagePath)) return false;
		notBack = `another file is at "${imagePath}" now. Both are kept: the image moved aside is at "${holdPath}"`;
	} catch (error) {
		cause = error;
		// The file system's own reason: the move's advice to force a replace doesn't apply, as this stops forced restores
		// too.
		const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
		notBack =
			`Atomic couldn't move it back safely (${reason instanceof Error ? reason.message : String(reason)}). It is kept ` +
			`at "${holdPath}"`;
	}
	throw new SnapshotError({
		code: "chain-conflict",
		message:
			`The worktree image Atomic moved aside from "${imagePath}" to delete it isn't the image a restore placed there, ` +
			`and ${notBack}. Keep the image that holds your work at "${imagePath}", then restore again.`,
		retryable: false,
		...(cause !== undefined ? { cause } : {}),
	});
}

type DeleteProvenBackupOutcome =
	| { readonly deleted: true }
	| { readonly deleted: false; readonly holdPath?: string; readonly conflict?: SnapshotError };

/**
 * Deletes a moved-aside backup image at `backupPath` once it is proven to be the file `proof` describes:
 * journals `holdBackupPath` into `restore.json` BEFORE moving `backupPath` to that private `.atomic-restore-hold-`
 * name, verifies identity and `mtimeNs` on the moved file, and unlinks it.
 * Surfaces `unlink(holdPath)` failures and put-back conflicts with clear next steps naming all retained files;
 * never overwrites `backupImagePath` with the holding name and never runs an untracked rename.
 */
async function deleteProvenBackup(options: {
	readonly stateDir: string;
	readonly marker: WorktreeRestoreMarker;
	readonly targetImagePath: string;
	readonly backupPath: string;
	readonly proof: BackingFileStatStamp;
}): Promise<DeleteProvenBackupOutcome> {
	const { stateDir, marker, targetImagePath, backupPath, proof } = options;
	const record = restoreMarkerPath(stateDir);
	const holdPath = join(dirname(backupPath), `${RESTORE_HOLD_PREFIX}${randomUUID()}${extname(backupPath)}`);
	try {
		await writeRestoreMarker(stateDir, { ...marker, holdBackupPath: holdPath });
	} catch {
		// Could not durably journal holdBackupPath before rename: leave backup at backupPath untouched.
		return { deleted: false };
	}
	try {
		await rename(backupPath, holdPath);
	} catch (renameErr) {
		const holdAbsent = await lstat(holdPath).then(
			() => false,
			(statErr) => (statErr as NodeJS.ErrnoException)?.code === "ENOENT",
		);
		if (holdAbsent) {
			const { holdBackupPath: _clear, ...withoutHold } = marker;
			await writeRestoreMarker(stateDir, withoutHold).catch(() => {});
			return { deleted: false };
		}
		return {
			deleted: false,
			holdPath,
			conflict: new SnapshotError({
				code: "chain-conflict",
				message:
					`Atomic moved the backup from "${backupPath}" to "${holdPath}" to remove it, but stopped before deleting "${holdPath}" ` +
					`(${renameErr instanceof Error ? renameErr.message : String(renameErr)}). Both "${holdPath}" and the restore record at "${record}" were kept. ` +
					`Inspect "${holdPath}" against the live image at "${targetImagePath}"; once nothing holds "${holdPath}" and you no longer need it, delete "${holdPath}" and run the command again.`,
				retryable: false,
				cause: renameErr,
			}),
		};
	}
	const held = await readBackingFileStamp(holdPath).catch(() => undefined);
	if (held !== undefined && sameBackingFile(proof, held) && held.mtimeNs === proof.mtimeNs) {
		try {
			await unlink(holdPath);
			return { deleted: true };
		} catch (unlinkErr) {
			return {
				deleted: false,
				holdPath,
				conflict: new SnapshotError({
					code: "chain-conflict",
					message:
						`Atomic moved the backup from "${backupPath}" to "${holdPath}" to remove it, but could not delete "${holdPath}" ` +
						`(${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}). Both "${holdPath}" and the restore record at "${record}" were kept. ` +
						`Inspect "${holdPath}" against the live image at "${targetImagePath}"; once nothing holds "${holdPath}" and you no longer need it, delete "${holdPath}" and run the command again.`,
					retryable: false,
					cause: unlinkErr,
				}),
			};
		}
	}
	let conflictMessage: string;
	let cause: unknown;
	try {
		if (await moveNoReplace(holdPath, backupPath)) {
			const { holdBackupPath: _clear, ...withoutHold } = marker;
			await writeRestoreMarker(stateDir, withoutHold).catch(() => {});
			return { deleted: false };
		}
		conflictMessage =
			`The backup image Atomic moved aside from "${backupPath}" to "${holdPath}" to delete it changed or isn't the proven backup, ` +
			`and another file is at "${backupPath}" now. Both "${holdPath}" and "${backupPath}" were kept, along with the live image at "${targetImagePath}" and the restore record at "${record}". ` +
			`Inspect "${holdPath}" and "${backupPath}" against "${targetImagePath}", delete the ones you no longer need, then run the command again.`;
	} catch (error) {
		cause = error;
		const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
		conflictMessage =
			`The backup image Atomic moved aside from "${backupPath}" to "${holdPath}" to delete it changed or isn't the proven backup, ` +
			`and Atomic couldn't move "${holdPath}" back to "${backupPath}" safely (${reason instanceof Error ? reason.message : String(reason)}). ` +
			`Both "${holdPath}" and the restore record at "${record}" were kept alongside the live image at "${targetImagePath}". ` +
			`Inspect "${holdPath}" against "${targetImagePath}", delete "${holdPath}" once you no longer need it, then run the command again.`;
	}
	return {
		deleted: false,
		holdPath,
		conflict: new SnapshotError({
			code: "chain-conflict",
			message: conflictMessage,
			retryable: false,
			...(cause !== undefined ? { cause } : {}),
		}),
	};
}

async function restoreSnapshotAttempt(
	options: InternalRestoreSnapshotOptions,
	allowStaleHeadRetry: boolean,
	restoredMemory: RestoredMemory,
	attachedDisk?: AttachedDiskAttempt,
): Promise<SnapshotRestoreReport> {
	const started = performance.now();
	const mountPoint = resolve(options.into ?? options.cwd);
	const requestedSpecific = options.generation !== undefined || options.snapshotId !== undefined;

	let config: ResolvedSnapshotStorageConfig;
	try {
		config =
			attachedDisk?.config ??
			(await resolveEffectiveSnapshotConfig({
				cwd: mountPoint,
				agentDir: options.agentDir,
				env: options.env,
				cli: options.cli,
				sdk: options.snapshots,
				rpc: options.rpc,
				chainOverride: options.chain,
				requireStorageWhenEnabled: false,
			}));
	} catch (error) {
		const err = toSnapshotError(error);
		return { status: "conversation-only", why: "error", message: err.message, error: err };
	}

	if (!config.on) {
		return {
			status: "conversation-only",
			why: "snapshots-off",
			message:
				"Worktree snapshots are turned off, so only the conversation was opened; files in this directory were left unchanged.",
		};
	}

	if (!config.active) {
		const err = toSnapshotError(snapshotStorageError(config));
		return {
			status: "conversation-only",
			why: "no-storage",
			message: `The conversation continues without restoring files. ${err.message}`,
			error: err,
		};
	}

	const localFormat = platformImageFormat();
	const explicitController = options.mountController ?? options.snapshots?.mountController;
	// A mount helper's image is checked against the helper's own folders once the target is known.
	if (options.imagePath !== undefined && (explicitController !== undefined || config.mountHelper === undefined)) {
		await assertWorktreeImagePathOption(config.imageDir, options.imagePath, explicitController === undefined);
	}
	// The host's mount helper owns its slot folder: Atomic never makes, lists or resolves it.
	const usesMountHelper = explicitController === undefined && config.mountHelper !== undefined;
	// The helper this restore goes through, as its records name it: a later restore's advice must name this one.
	const mountHelperRoute: MountHelperRoute | undefined =
		usesMountHelper && config.mountHelper !== undefined
			? {
					socket: mountHelperSocketAsReached(config.mountHelper),
					...(config.mountHelperImageDir !== undefined ? { imageDir: config.mountHelperImageDir } : {}),
				}
			: undefined;
	const resolvedController = resolveMountController({
		mountController: explicitController,
		// The socket as its records name it, so the helper asked is the one recorded even if the working folder changes.
		mountHelper: mountHelperRoute?.socket ?? config.mountHelper,
		mountHelperImageDir: config.mountHelperImageDir,
		mountHelperSlotDir: config.mountHelperSlotDir,
		...(attachedDisk !== undefined ? { attachDisk: attachedDisk.onAnswer } : {}),
		...(attachedDisk !== undefined && mountHelperRoute !== undefined
			? { diskAttachments: diskAttachmentsKeptIn(config.imageDir, mountHelperRoute) }
			: {}),
	});
	// Every attach of the disk is noted before it is asked for, and every detach once it is done (see
	// `AttachedDiskAttempt`).
	const controller: SnapshotMountController =
		attachedDisk === undefined
			? resolvedController
			: Object.assign(Object.create(resolvedController) as SnapshotMountController, {
					mount: async (context: Parameters<SnapshotMountController["mount"]>[0]) => {
						attachedDisk.onAsk();
						return await resolvedController.mount(context);
					},
					unmount: async (context: Parameters<SnapshotMountController["unmount"]>[0]) => {
						const outcome = await resolvedController.unmount(context);
						attachedDisk.onDetached();
						return outcome;
					},
				});
	const expectPayload = parseExpectOption(options.expect, options.env);
	try {
		assertGenerationOption("headMustBe", options.headMustBe);
		assertGenerationOption("expectGeneration", options.expectGeneration);
		if (options.skipUnacknowledged === true && options.headMustBe === undefined) {
			throw new SnapshotError({
				code: "invalid-setting",
				message:
					"skipUnacknowledged needs headMustBe: name the unacknowledged head you expect, so no other head is replaced.",
				retryable: false,
			});
		}
		assertMountHelperRecord(expectPayload, config.mountHelper);
	} catch (error) {
		const err = toSnapshotError(error);
		return { status: "conversation-only", why: "error", message: err.message, error: err };
	}
	let store: SnapshotObjectStore | undefined;
	let baseStore: SnapshotObjectStore | undefined;
	let tempDir: string | undefined;
	let stagedImagePath: string | undefined;
	let backupImagePath: string | undefined;
	let discardedBackupPath: string | undefined;
	let worktreeLock: RestoreSlotLock | undefined;
	let slotLock: RestoreSlotLock | undefined;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	// On Windows, the session of the read-only check before the mount, started before the download (see below).
	let windowsCheck: WindowsReadOnlyCheckSession | undefined;
	// On built-in Linux, keeps the previous generation's verified idle checkpoint open across Step 4 so backup
	// disposal can re-prove the moved-aside backup even after bindStackParentBeforeMount unlinks the old clone path.
	let heldOldIdleRef: VerifiedKeptStackParent | undefined;
	// The listing of the restored generation as it was mounted.
	let mountedListing: RecordedListing | undefined;
	const filesCheck = {
		...(typeof controller.isMounted === "function" ? { isMounted: controller.isMounted.bind(controller) } : {}),
		signal: options.signal,
	};

	try {
		const { worktreeId, stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint, config);
		// One save or restore of the worktree at a time, from before its markers and the chain head are read. A folder
		// Atomic hasn't set up yet is locked once this restore creates its state folder.
		worktreeLock = await lockWorktreeIfSetUp(mountPoint, stateDir, "restore");
		let localMarker = await readChainMarker(stateDir);
		const pendingSaveMarker = await readPendingSaveMarker(stateDir);
		const chain = resolveChainKey({
			config,
			defaultChain: options.defaultChain,
			markerChain: options.ownChainInStorageOnly
				? ownChainInStorage(localMarker, config.storage)
				: localMarker?.chain,
			mintIfMissing: false,
			surface: callerSurface(options),
		});

		// Authorize and read storage BEFORE creating local state directories or touching mounts.
		store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
		const baseStoreOpts = toOpenSnapshotBaseStoreOptions(config, options.env);
		const hasExternalBaseStore = baseStoreOpts !== undefined;
		baseStore = baseStoreOpts ? await openSnapshotObjectStore(baseStoreOpts) : store;

		const headState = await store.getHead(chain, { signal: options.signal });
		assertHeadIsExpected({
			chain,
			headMustBe: options.headMustBe,
			observed: headState?.head.generation,
			...(headState ? { headUpdatedAt: headState.head.updatedAt } : {}),
			action: "restore",
		});
		if (!headState) {
			if (requestedSpecific) {
				throw notFoundOnEmptyChain({ generation: options.generation, snapshotId: options.snapshotId }, chain);
			}
			if (options.hadLegacySnapshots) {
				return {
					status: "conversation-only",
					why: "older-format",
					message: options.legacySnapshotsAlreadyRemoved
						? "This session's saved files were made by an older Atomic and were removed; the conversation continues without them."
						: "This session's earlier worktree snapshots use an older format and are no longer restored; the conversation continues without them, and old snapshot data will be cleared after your first prompt.",
				};
			}
			return { status: "none", chain, ...(config.storage ? { storage: config.storage } : {}) };
		}
		assertValidChainHead(headState.head, chain);
		if (
			pendingSaveMarker &&
			pendingSaveMarker.chain === chain &&
			pendingSaveMarker.generation === headState.head.generation &&
			pendingSaveMarker.snapshotId === headState.head.snapshotId &&
			pendingSaveMarker.manifestSha256 === headState.head.manifestSha256
		) {
			await writeChainMarker(stateDir, pendingSaveMarker).catch(() => {});
			await clearPendingSaveMarker(stateDir).catch(() => {});
			localMarker = pendingSaveMarker;
		} else if (pendingSaveMarker) {
			await clearPendingSaveMarker(stateDir).catch(() => {});
		}

		const shouldRetryStalePrunedRead = async (err: unknown): Promise<boolean> => {
			if (!allowStaleHeadRetry || requestedSpecific || !store) return false;
			const mapped = toSnapshotError(err);
			if (mapped.code !== "corrupt" || !mapped.message.includes("missing from storage")) return false;
			const latest = await store.getHead(chain, { signal: options.signal }).catch(() => undefined);
			return Boolean(
				latest &&
					(latest.head.generation !== headState.head.generation ||
						latest.head.snapshotId !== headState.head.snapshotId ||
						latest.head.manifestSha256 !== headState.head.manifestSha256),
			);
		};

		let headManifest: ImageManifest;
		try {
			headManifest = await loadImageManifest(
				store,
				headState.head.snapshotId,
				headState.head.manifestSha256,
				options.signal,
				{ chain, generation: headState.head.generation, isHead: true },
			);
		} catch (loadErr) {
			if (await shouldRetryStalePrunedRead(loadErr)) {
				await worktreeLock?.release();
				worktreeLock = undefined;
				return await restoreSnapshotAttempt(options, false, restoredMemory, attachedDisk);
			}
			throw loadErr;
		}
		assertHeadMatchesManifest(chain, headState.head, headManifest);
		const fullHistory = extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256);

		let manifestToApply = headManifest;
		let targetGenNumber = headState.head.generation;
		if (requestedSpecific) {
			const record = findGenerationRecord(
				fullHistory,
				{ generation: options.generation, snapshotId: options.snapshotId },
				chain,
			);
			targetGenNumber = record.generation;
			manifestToApply =
				record.snapshotId === headManifest.snapshotId
					? headManifest
					: await loadImageManifest(store, record.snapshotId, record.manifestSha256, options.signal, {
							chain,
							generation: record.generation,
						});
			assertHistoryRecordMatchesManifest(chain, record, manifestToApply);
		}

		const isOlderThanHead =
			requestedSpecific &&
			(targetGenNumber !== headState.head.generation || manifestToApply.snapshotId !== headManifest.snapshotId);
		if (isOlderThanHead && options.refuseOlderGeneration === true) {
			const fork = [
				"atomic snapshots fork --from-chain",
				quoteShellWord(chain),
				"--generation",
				String(targetGenNumber),
				"--into",
				options.into !== undefined ? quoteShellWord(mountPoint) : "<empty-folder>",
			].join(" ");
			const rollback = [
				"atomic snapshots rollback --generation",
				String(targetGenNumber),
				"--worktree",
				localMarker?.chain === chain ? quoteShellWord(mountPoint) : "<worktree>",
			].join(" ");
			throw new SnapshotError({
				code: "generation-not-head",
				message:
					`Generation ${targetGenNumber} is older than the head of chain ${chain} (generation ${headState.head.generation}), ` +
					"and restore only brings back the head; nothing was restored and the chain was not changed. " +
					`To look at generation ${targetGenNumber}, or keep working from it on a new chain, run \`${fork}\`. ` +
					`To move chain ${chain} back to it on purpose, run \`${rollback}\`.`,
				retryable: false,
			});
		}
		// Under `headMustBe`, a restore publishes an older generation over the head only when the caller says so.
		if (
			isOlderThanHead &&
			options.headMustBe !== undefined &&
			options.skipUnacknowledged !== true &&
			options.rollback !== true
		) {
			const skipUnacknowledged = snapshotOptionWords(callerSurface(options)).skipUnacknowledged;
			throw new SnapshotError({
				code: "chain-conflict",
				conflict: "head-advanced",
				headGeneration: headState.head.generation,
				expectedGeneration: options.headMustBe,
				headUpdatedAt: headState.head.updatedAt,
				message:
					`Restoring generation ${targetGenNumber} of chain "${chain}" would publish it over head generation ${headState.head.generation}; ` +
					"nothing was mounted or changed." +
					(skipUnacknowledged !== undefined ? ` Pass ${skipUnacknowledged} to replace that head on purpose.` : ""),
				retryable: false,
			});
		}
		assertExpectedGeneration({ chain, expectGeneration: options.expectGeneration, generation: targetGenNumber });
		if (options.expectBase !== undefined) {
			assertExpectedSnapshotBase(
				manifestToApply.base,
				options.expectBase,
				`Generation ${targetGenNumber} of chain "${chain}"`,
			);
		}
		// The generation the host's record names: the one asked for, else the one restored.
		const attachGeneration = options.expectGeneration ?? targetGenNumber;

		// Same-OS enforcement: refuse before touching mounts, local files, or chain heads.
		if (manifestToApply.os !== process.platform || manifestToApply.imageFormat !== localFormat) {
			const osErr = new SnapshotError({
				code: "os-mismatch",
				message:
					`This worktree snapshot was created on ${manifestToApply.os} (${manifestToApply.imageFormat}) and cannot be mounted on ${process.platform} (${localFormat}). ` +
					"Continuing conversation-only.",
				retryable: false,
			});
			return {
				status: "conversation-only",
				why: "os-mismatch",
				message: osErr.message,
				error: osErr,
			};
		}

		// The generation's image is its base with these diffs applied in order: one for a generation saved against its
		// base, several for one stacked on earlier saves.
		const layers = manifestLayers(manifestToApply);
		const layersDiffBytes = layers.reduce((sum, layer) => sum + layer.diffDataBytes, 0);
		const layersStoredBytes = layers.reduce((sum, layer) => sum + layer.storedBytes, 0);
		// Enforce configured maxDiffBytes BEFORE downloading chunks or allocating staging space. snapshots.imageSizeBytes
		// sizes only images this machine creates, so a stored snapshot of any valid size wakes here.
		if (layersDiffBytes > config.maxDiffBytes || layersStoredBytes > config.maxDiffBytes) {
			throw new SnapshotError({
				code: "image-too-large",
				message: `Snapshot "${manifestToApply.snapshotId}" needs ${layersDiffBytes} diff bytes (${layersStoredBytes} stored), exceeding snapshots.maxDiffBytes (${config.maxDiffBytes} bytes, ${config.maxDiffBytesSource}). Raise snapshots.maxDiffBytes to restore it.`,
				retryable: false,
			});
		}

		// The memory image, whole and checked, before anything of the disk changes: a refusal here leaves the disk as it was.
		if (options.memory !== undefined) {
			await restoreMemoryOfGeneration(options, store, config, restoredMemory, {
				chain,
				generation: targetGenNumber,
				manifest: manifestToApply,
			});
		}

		const targetImagePath = options.imagePath
			? resolve(options.imagePath)
			: localMarker?.imagePath
				? await recordedImagePath(usesMountHelper ? config : { imageDir: config.imageDir }, localMarker, mountPoint)
				: ((usesMountHelper ? defaultMountHelperImagePath(mountHelperFoldersOf(config), mountPoint) : undefined) ??
					join(stateDir, `worktree${imageExtensionForFormat(localFormat)}`));
		if (usesMountHelper) {
			assertMountHelperTarget(mountHelperFoldersOf(config), {
				imagePath: targetImagePath,
				mountPoint,
				...(expectPayload !== undefined ? { chain } : {}),
			});
			// A slot Atomic set a worktree up in may still hold that worktree with edits no save holds, in the image or in
			// a copy the helper keeps, and Atomic keeps no record of a slot's files to tell. Without force nothing there is
			// touched: no image is built, and the helper is asked for nothing. Opening a session keeps the worktree as it
			// is; an explicit restore refuses. A restore into the slot that stopped after it placed its image, before it
			// recorded the worktree, set it up too: the helper may have attached that image and taken edits in its copy.
			// That marker is the slot's, whichever image this restore names.
			const interrupted =
				localMarker === undefined && options.force !== true ? await readRestoreMarker(stateDir) : undefined;
			const setUpChain = localMarker?.chain ?? (interrupted?.phase === "installed" ? interrupted.chain : undefined);
			if (setUpChain !== undefined && options.force !== true) {
				const why =
					"it keeps no record of the files in a mount helper's slot, and the helper may keep them in a copy of the image.";
				if (options.allowOverwrite === false) {
					return {
						status: "conversation-only",
						why: "kept",
						message: `"${mountPoint}" holds a worktree of chain "${setUpChain}" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ${why} Atomic kept it as it is.`,
					};
				}
				throw unconfirmedWorktreeError(mountPoint, setUpChain, targetGenNumber, why, options);
			}
		}
		// An image a host's mount controller or mount helper owns: Atomic can't read its files, so only the content digest
		// its host gives (when it gives one) shows that it holds nothing unsaved; its times never do.
		const hostOwnsImage =
			options.mountController !== undefined ||
			options.snapshots?.mountController !== undefined ||
			Boolean(config.mountHelper);
		const hostDigestNow = hostOwnsImage
			? () => hostImageDigest(controller, { imagePath: targetImagePath, mountPoint, signal: options.signal })
			: undefined;
		const localCheckpointHeadOf = (marker: WorktreeChainMarker | undefined): CheckpointHead | undefined =>
			marker !== undefined &&
			marker.generation >= 1 &&
			marker.snapshotId.length > 0 &&
			marker.manifestSha256.length > 0
				? {
						chain: marker.chain,
						generation: marker.generation,
						snapshotId: marker.snapshotId,
						manifestSha256: marker.manifestSha256,
					}
				: undefined;
		// A worktree a host's controller mounted, with no record of its files, leaves nothing to tell unsaved edits from
		// none, whichever generation is asked for: an explicit restore or rollback without force touches nothing while
		// the controller says it is mounted, or can't say. One the controller reports unmounted holds no live files, so its
		// own image is mounted again or replaced as usual (a current one keeps its changes and says so below).
		if (
			localMarker !== undefined &&
			localMarker.worktreeListingDigest === undefined &&
			(options.mountController ?? options.snapshots?.mountController) !== undefined &&
			options.allowOverwrite !== false &&
			options.force !== true
		) {
			const live =
				typeof controller.mountedImagePath === "function"
					? (await controller.mountedImagePath(mountPoint)) !== undefined
					: typeof controller.isMounted === "function"
						? await controller.isMounted(mountPoint)
						: undefined;
			if (live !== false) {
				// The head a save checks the worktree's record against, as a save does: it refuses over any other.
				const releaseWorks =
					options.releaseSavesTarget === true &&
					ownChainInStorage(localMarker, config.storage) === chain &&
					localMarker.generation === headState.head.generation &&
					localMarker.snapshotId === headState.head.snapshotId &&
					localMarker.manifestSha256 === headState.head.manifestSha256;
				throw unconfirmedWorktreeError(
					mountPoint,
					localMarker.chain,
					targetGenNumber,
					NO_RECORD_WHILE_ATTACHED,
					options,
					{
						mount: live === true ? "mounted" : "unknown",
						restoreChain: chain,
						releaseWorks,
						targetSnapshotId: manifestToApply.snapshotId,
						...(localMarker.storageUrl !== undefined && localMarker.storageUrl !== config.storage
							? { worktreeStorage: localMarker.storageUrl }
							: {}),
						...(config.storage !== undefined && (config.storageSource === "rpc" || config.storageSource === "sdk")
							? { sessionStorage: config.storage }
							: {}),
						// A release that saves changes publishes the head's next generation of the worktree's chain; the cap
						// then keeps the newest ones.
						...(releaseWorks &&
						config.keepGenerations !== undefined &&
						targetGenNumber < headState.head.generation - config.keepGenerations + 2
							? {
									keepAtLeast: {
										now: config.keepGenerations,
										needed: headState.head.generation - targetGenNumber + 2,
									},
								}
							: {}),
					},
				);
			}
		}
		slotLock = await lockRestoreSlot(mountPoint, stateDir, targetImagePath, worktreeLock);
		// Reclaim stale temporary directories, staged images and markers left by dead crashed processes, on every
		// restore including one that finds the worktree already current (never sweep `.atomic-restore-prev-*` blindly;
		// an orphaned backup may hold unsaved local work).
		await sweepStalePidTempEntries(dirname(targetImagePath), [".atomic-restore-stage-", ".atomic-restore-discard-"]);
		await sweepStaleImageTempFiles([dirname(targetImagePath), stateDir], {
			reclaimStaleMount: detachStaleLogReplayCopy,
		});
		await sweepStalePidTempEntries(join(dirname(targetImagePath), ".atomic-restore-tmp"), "wake-");
		await sweepStaleWorktreeFolders(config.imageDir, { reclaimStaleMount: detachStaleLogReplayCopy });
		await assertNoOtherImageMounted(
			controller,
			mountPoint,
			targetImagePath,
			snapshotOptionWords(callerSurface(options)).into,
		);
		// While a read-only check of this Linux image may still be mounted beside it, nothing below runs: no recovery of
		// an interrupted restore, no staging or swap, and no mount (that would mount one file system twice).
		if (
			localFormat === "xfs-raw" &&
			options.mountController === undefined &&
			options.snapshots?.mountController === undefined &&
			!config.mountHelper
		) {
			await assertNoReadOnlyCheckMounted(targetImagePath, options.signal);
		}
		let pendingRestoreMarker = await readRestoreMarker(stateDir);
		let targetImageStat: Awaited<ReturnType<typeof lstat>> | undefined;
		try {
			targetImageStat = await lstat(targetImagePath);
		} catch (statErr) {
			if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
				throw new SnapshotError({
					code: "chain-conflict",
					message: `Cannot inspect existing target image "${targetImagePath}": ${statErr instanceof Error ? statErr.message : String(statErr)}`,
					retryable: false,
					cause: statErr,
				});
			}
		}
		if (targetImageStat && !targetImageStat.isFile()) {
			throw new SnapshotError({
				code: "chain-conflict",
				message: `Target image path "${targetImagePath}" exists and is not a regular file; refusing to overwrite it.`,
				retryable: false,
			});
		}
		let targetImageExists = Boolean(targetImageStat?.isFile());

		const usesBuiltInMount =
			options.mountController === undefined &&
			options.snapshots?.mountController === undefined &&
			!config.mountHelper;
		const isWindowsBuiltIn = isBuiltInWindowsController(controller) && localFormat === "vhdx-ntfs";

		// An interrupted restore into this target: only the backup its own marker names is ever moved, never replacing
		// anything there; what can't be settled is kept and named, and no marker stands in for the dirty guards below.
		const boundMarker = boundRestoreMarker(pendingRestoreMarker, targetImagePath);
		if (boundMarker) {
			// An earlier rollback stopped while it put the previous image back, after it moved the image it restored aside.
			const keptRefusal = await keptImageRefusal(
				boundMarker,
				targetImagePath,
				imageExtensionForFormat(localFormat),
				restoreMarkerPath(stateDir),
			);
			if (keptRefusal !== undefined) {
				if (options.allowOverwrite === false) {
					return { status: "conversation-only", why: "kept", message: keptRefusal.message };
				}
				throw keptRefusal;
			}
			const holdRefusal = await holdBackupRefusal(
				boundMarker,
				targetImagePath,
				imageExtensionForFormat(localFormat),
				restoreMarkerPath(stateDir),
			);
			if (holdRefusal !== undefined) {
				if (options.allowOverwrite === false) {
					return { status: "conversation-only", why: "kept", message: holdRefusal.message };
				}
				throw holdRefusal;
			}
			const imageExtension = imageExtensionForFormat(localFormat);
			const backup = await recordedBackup(boundMarker, targetImagePath, imageExtension);
			if (backup.kind === "unsafe") {
				throw unsafeBackupKept(targetImagePath, backup);
			}
			const backupPath = backup.kind === "ours" ? backup.path : undefined;
			const finishedButNotCleaned =
				targetImageExists &&
				boundMarker.phase === "installed" &&
				localMarker !== undefined &&
				localMarker.chain === boundMarker.chain &&
				localMarker.generation === boundMarker.generation &&
				resolve(localMarker.imagePath) === resolve(targetImagePath) &&
				localMarker.imageStamp !== undefined &&
				backingFileUnchanged(localMarker.imageStamp, await readBackingFileStamp(targetImagePath));
			if (finishedButNotCleaned) {
				// The restore finished and recorded its image; delete the previous backup only if it still matches its
				// recorded content stamp and either that restore was forced or its content proof still holds on the backup.
				if (backupPath) {
					const liveBackup = await readBackingFileStamp(backupPath).catch(() => undefined);
					const backupStampIntact =
						boundMarker.originalStamp !== undefined &&
						liveBackup !== undefined &&
						sameFileContentStamp(liveBackup, boundMarker.originalStamp);
					let canDeleteBackup = false;
					if (backupStampIntact && liveBackup !== undefined) {
						if (boundMarker.forced === true) {
							canDeleteBackup = true;
						} else if (
							boundMarker.originalClean === true &&
							hostDigestNow !== undefined &&
							boundMarker.originalDigest !== undefined
						) {
							const backupDigest = await hostImageDigest(controller, {
								imagePath: backupPath,
								mountPoint,
								signal: options.signal,
							});
							canDeleteBackup = sameHostDigest(boundMarker.originalDigest, backupDigest);
						}
					}
					const disposal: DeleteProvenBackupOutcome =
						canDeleteBackup && liveBackup !== undefined
							? await deleteProvenBackup({
									stateDir,
									marker: boundMarker,
									targetImagePath,
									backupPath,
									proof: liveBackup,
								})
							: { deleted: false };
					if (!disposal.deleted) {
						const record = restoreMarkerPath(stateDir);
						const kept =
							disposal.conflict ??
							new SnapshotError({
								code: "chain-conflict",
								message:
									`An earlier restore into "${targetImagePath}" recorded the new image, but its previous backup at "${backupPath}" ` +
									`could not be verified unchanged before cleanup (it may have been modified since). Atomic kept "${backupPath}" ` +
									`and "${record}". Inspect "${backupPath}", then remove it and "${record}" once you no longer need it.`,
								retryable: false,
							});
						if (options.allowOverwrite === false) {
							return { status: "conversation-only", why: "kept", message: kept.message };
						}
						throw kept;
					}
				}
			} else if (
				targetImageExists &&
				boundMarker.phase === "installed" &&
				(attachedDisk !== undefined || boundMarker.attachedDisk === true)
			) {
				// The helper may have attached the disk the interrupted restore placed, and Atomic can't tell: nothing here is
				// detached, replaced or deleted, even with force, until the host has checked the helper and set the images
				// aside. That holds for a slot restore too, which shares the disk's record and would detach it by name.
				const kept = interruptedDiskRestoreKept(boundMarker, {
					targetImagePath,
					backupPath,
					record: restoreMarkerPath(stateDir),
					disk: true,
					helper: recordedMountHelper(boundMarker),
				});
				if (options.allowOverwrite === false) {
					return { status: "conversation-only", why: "kept", message: kept.message };
				}
				throw kept;
			} else if (
				targetImageExists &&
				boundMarker.phase === "installed" &&
				usesBuiltInMount &&
				localFormat === "vhdx-ntfs"
			) {
				// A file stamp does not establish attachment ownership on Windows: require positive detached readback
				// before touching the installed image, and preserve both the image and restore.json whenever attached
				// or unknown (even with --force).
				const attachState = await checkWindowsImageAttachmentState(targetImagePath, options.signal, "win32");
				if (attachState !== "detached") {
					const kept = interruptedWindowsRestoreAttachmentKept({
						targetImagePath,
						backupPath,
						record: restoreMarkerPath(stateDir),
						marker: boundMarker,
						state: attachState,
					});
					if (options.allowOverwrite === false) {
						return { status: "conversation-only", why: "kept", message: kept.message };
					}
					throw kept;
				}
				// Positive detachment says where the VHDX is, not whether it was edited: never unlink on timestamps
				// alone. Preserve the installed image, any backup, and restore.json unless --force is passed.
				if (options.force !== true) {
					const kept = backupPath
						? interruptedRestoreKept(
								targetImagePath,
								backupPath,
								boundMarker,
								snapshotOptionWords(callerSurface(options)).force,
							)
						: interruptedInstalledNoBackupKept(
								targetImagePath,
								boundMarker,
								restoreMarkerPath(stateDir),
								snapshotOptionWords(callerSurface(options)).force,
							);
					if (options.allowOverwrite === false) {
						return { status: "conversation-only", why: "kept", message: kept.message };
					}
					throw kept;
				}
				if (backupPath) {
					discardedBackupPath = backupPath;
				}
			} else if (targetImageExists) {
				const installedStamp = boundMarker.phase === "installed" ? boundMarker.installedStamp : undefined;
				const installedDigest = boundMarker.phase === "installed" ? boundMarker.installedDigest : undefined;
				// On macOS, the read-only check of the image the interrupted restore placed may still hold it privately (on
				// Linux the gate above refuses then, and a Windows image it placed takes the branch above, which asks Windows
				// first). Nothing that would delete or replace that image runs until macOS confirms it is attached nowhere,
				// whatever its stamp says: both images and the restore record stay.
				const fencedByAttach =
					usesBuiltInMount && localFormat === "apfs-sparseimage" && boundMarker.phase === "installed";
				const nothingUndone = (refusal: SnapshotError): SnapshotError =>
					new SnapshotError({
						code: refusal.code,
						message:
							`${refusal.message} An earlier restore into this worktree was interrupted, and nothing was undone: the ` +
							`image it placed stays at "${targetImagePath}"${backupPath ? `, your previous image stays at "${backupPath}"` : ""}.`,
						retryable: refusal.retryable,
						cause: refusal,
					});
				if (fencedByAttach) {
					// macOS's detach names the folder, not the image: check mount identity first, and only detach when
					// --force will actually replace the image; never detach on an unforced retry that keeps both images.
					if (typeof controller.verifyMountIdentity === "function") {
						await controller
							.verifyMountIdentity({ imagePath: targetImagePath, mountPoint, format: localFormat })
							.catch((error: unknown) => {
								throw nothingUndone(toSnapshotError(error));
							});
					}
					if (options.force === true) {
						await controller.unmount({ imagePath: targetImagePath, mountPoint, format: localFormat });
					}
					if ((await macImageAttached(targetImagePath)) !== false) {
						throw nothingUndone(new ImageAttachedElsewhere(targetImagePath, localFormat));
					}
				}
				// Only an image a host owns is taken for this restore's own untouched copy, and only when both its
				// recorded installed file identity and the content digest its host gives now match what was recorded
				// when the restore placed it (checked both before and after unmount). On Atomic's own mount nothing
				// proves the placed image unedited, so it stays and both are named.
				const matchesInstalledIdentity = async (): Promise<BackingFileStatStamp | undefined> => {
					if (installedStamp === undefined) return undefined;
					const live = await readBackingFileStamp(targetImagePath).catch(() => undefined);
					return live !== undefined && sameBackingFile(installedStamp, live) ? live : undefined;
				};
				let ownReplacement =
					hostDigestNow !== undefined &&
					installedStamp !== undefined &&
					sameHostDigest(installedDigest, await hostDigestNow()) &&
					(await matchesInstalledIdentity()) !== undefined;
				if (ownReplacement && hostDigestNow !== undefined) {
					// Unmounting can flush writes into the image, so it counts as untouched only if both its content digest
					// and installed file identity still match after unmount. A virtual machine's disk never gets here: the
					// branch above refuses any interrupted restore that placed an image when this restore or the interrupted
					// one attaches a disk, so this never detaches one by name.
					await controller.unmount({ imagePath: targetImagePath, mountPoint, format: localFormat });
					ownReplacement =
						sameHostDigest(installedDigest, await hostDigestNow()) &&
						(await matchesInstalledIdentity()) !== undefined;
				}
				if (ownReplacement && installedStamp !== undefined && hostDigestNow !== undefined) {
					// Deleted only once it is proven to be the installed file with the recorded content digest: a write or
					// replacement with another inode (even with identical bytes) keeps both images and the record.
					const before = await matchesInstalledIdentity();
					if (
						before !== undefined &&
						sameHostDigest(installedDigest, await hostDigestNow()) &&
						(await deleteProvenImage(targetImagePath, before))
					) {
						targetImageExists = false;
					} else {
						ownReplacement = false;
					}
				}
				if (!ownReplacement && backupPath) {
					if (options.force !== true) {
						const kept = interruptedRestoreKept(
							targetImagePath,
							backupPath,
							boundMarker,
							snapshotOptionWords(callerSurface(options)).force,
						);
						if (options.allowOverwrite === false) {
							return { status: "conversation-only", why: "kept", message: kept.message };
						}
						throw kept;
					}
					discardedBackupPath = backupPath;
				} else if (!ownReplacement && boundMarker.phase === "installed" && options.force !== true) {
					const kept = interruptedInstalledNoBackupKept(
						targetImagePath,
						boundMarker,
						restoreMarkerPath(stateDir),
						snapshotOptionWords(callerSurface(options)).force,
					);
					if (options.allowOverwrite === false) {
						return { status: "conversation-only", why: "kept", message: kept.message };
					}
					throw kept;
				}
			}
			const recoveredInstalled = !targetImageExists;
			if (!targetImageExists && backupPath) {
				localMarker = await putOriginalBack(
					stateDir,
					backupPath,
					targetImagePath,
					boundMarker,
					localMarker,
					snapshotOptionWords(callerSurface(options)).force,
					hostDigestNow,
				);
				targetImageStat = await lstat(targetImagePath).catch(() => undefined);
				targetImageExists = Boolean(targetImageStat?.isFile());
			}
			const keepUnrecoveredInstalled =
				!finishedButNotCleaned && !recoveredInstalled && targetImageExists && boundMarker.phase === "installed";
			if (
				!keepUnrecoveredInstalled &&
				(await recordedBackup(boundMarker, targetImagePath, imageExtension)).kind === "none"
			) {
				await clearRestoreMarker(stateDir);
				pendingRestoreMarker = undefined;
			}
		}

		const markerMatchesHead =
			localMarker !== undefined &&
			localMarker.chain === chain &&
			localMarker.generation === headState.head.generation &&
			localMarker.snapshotId === headState.head.snapshotId &&
			localMarker.manifestSha256 === headState.head.manifestSha256 &&
			resolve(localMarker.imagePath) === resolve(targetImagePath);

		const ensureNoWindowsChainLeftover = async (): Promise<void> => {
			if (!isWindowsBuiltIn) return;
			await reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: config.imageDir,
				chain,
				targetImagePath,
				targetMountPoint: mountPoint,
				signal: options.signal,
				platform: "win32",
			});
		};
		type WindowsMountLifecycle =
			| { readonly stage: "before-mount" }
			| { readonly stage: "mount-failed" }
			| { readonly stage: "audit-failed"; readonly confirmedDetached: boolean }
			| { readonly stage: "mounted"; readonly receipt: WindowsMountAttemptDelta | undefined };
		const mountAndVerifyWindows = async (
			mountCtx: Parameters<typeof controller.mount>[0],
			onLifecycle?: (state: WindowsMountLifecycle) => void,
		): Promise<void> => {
			const checkWindows = isWindowsBuiltIn;
			if (checkWindows) {
				deferWindowsMountCwdRestore(mountCtx);
				onLifecycle?.({ stage: "mount-failed" });
			}
			await controller.mount(mountCtx);
			if (checkWindows) {
				const receipt = getWindowsMountReceipt(mountCtx);
				let auditRollback: WindowsMountRollbackOutcome | undefined;
				try {
					await verifyAndCleanWindowsAttachedAccessPaths({
						imageDir: config.imageDir,
						chain,
						targetImagePath,
						targetMountPoint: mountPoint,
						signal: mountCtx.signal,
						platform: "win32",
						mountDelta: receipt,
						onRollbackOutcome: (outcome) => {
							auditRollback = outcome;
						},
					});
				} catch (auditErr) {
					onLifecycle?.({
						stage: "audit-failed",
						confirmedDetached:
							receipt?.attachedNow === true && auditRollback?.ok === true && auditRollback.detached === true,
					});
					throw auditErr;
				}
				completeWindowsMountCwdRestore(mountCtx);
				onLifecycle?.({ stage: "mounted", receipt });
			}
		};

		// Already current fast-path: ONLY when the target image actually exists on disk AND we confirm
		// that THIS exact backing image is mounted (or mount it now if unmounted). With a mount helper, only when the file
		// itself holds the head: the helper may attach a copy and its saves read that copy, so after one the file here
		// can still hold the generation restored into it. Otherwise the image is built again from storage.
		const willRebuildWithoutListing =
			options.force === true &&
			options.allowOverwrite !== false &&
			(usesMountHelper || localMarker?.worktreeListingDigest === undefined);
		const imageHoldsHead = !usesMountHelper || localMarker?.imageGeneration === headState.head.generation;
		if (
			!isOlderThanHead &&
			!pendingRestoreMarker &&
			markerMatchesHead &&
			targetImageExists &&
			imageHoldsHead &&
			!willRebuildWithoutListing
		) {
			let confirmedMounted = false;
			let mountedAgain = false;
			if (typeof controller.mountedImagePath === "function") {
				const actualBacking = await controller.mountedImagePath(mountPoint);
				if (actualBacking !== undefined) {
					if (isUnidentifiableLinuxMountSentinel(actualBacking)) {
						throw new SnapshotError({
							code: "chain-conflict",
							message: `Mount point "${mountPoint}" is currently mounted from an unidentifiable backing device ("${actualBacking}") instead of "${targetImagePath}"; refusing to treat it as current or overwrite it.`,
							retryable: false,
						});
					}
					const [actualCanon, expectedCanon] = await Promise.all([
						canonicalWorktreePath(actualBacking),
						canonicalWorktreePath(targetImagePath),
					]);
					if (worktreeIdForMountPoint(actualCanon) !== worktreeIdForMountPoint(expectedCanon)) {
						throw new SnapshotError({
							code: "chain-conflict",
							message: `Mount point "${mountPoint}" is currently mounted from "${actualBacking}" instead of "${targetImagePath}"; refusing to treat it as current or overwrite it.`,
							retryable: false,
						});
					}
					confirmedMounted = true;
				}
			} else if (typeof controller.isMounted === "function") {
				confirmedMounted = await controller.isMounted(mountPoint, targetImagePath);
			}
			const recordedListing = recordedListingOf(localMarker);
			const builtInLinuxSameHead = !hostOwnsImage && localFormat === "xfs-raw" && process.platform === "linux";
			const sameHeadLinuxRef =
				builtInLinuxSameHead && localMarker !== undefined ? localCheckpointHeadOf(localMarker) : undefined;
			const controllerTells =
				typeof controller.mountedImagePath === "function" || typeof controller.isMounted === "function";
			let linuxDetachedClean: boolean | undefined;
			if (!confirmedMounted && builtInLinuxSameHead && sameHeadLinuxRef !== undefined) {
				linuxDetachedClean = await checkpointCloneShowsImageUnchanged({
					stateDir,
					imagePath: targetImagePath,
					marker: sameHeadLinuxRef,
					expectedStamp: localMarker?.imageStamp,
					requireDetached: true,
					...(options.signal ? { signal: options.signal } : {}),
				});
			}
			if (!confirmedMounted) {
				// Files written into the folder while the worktree was released would vanish under the mount. A helper's slot
				// is the helper's: Atomic never reads it.
				if (options.force !== true && !usesMountHelper) {
					await assertMountPointEmptyBeforeFreshMount(mountPoint, {
						released: true,
						surface: callerSurface(options),
					});
				}
				// Mounting writes bookkeeping into the image, so its stamp no longer matches the marker's; the marker
				// keeps its clean stamp and file listing, and the listing tells that bookkeeping from a write.
				await ensureNoWindowsChainLeftover();
				if (!usesMountHelper) await prepareMountFolder(controller, mountPoint);
				await mountAndVerifyWindows({
					imagePath: targetImagePath,
					mountPoint,
					format: localFormat,
					...(expectPayload !== undefined ? { expect: expectPayload, generation: attachGeneration, chain } : {}),
					signal: options.signal,
				});
				// Only a controller that can tell says the image wasn't mounted; one that can't is asked to mount it anyway.
				mountedAgain = controllerTells;
			}
			// On built-in Linux, use the checkpoint proof (never return `current` without proof on an explicit unforced
			// restore; an unproven worktree refuses with `unconfirmedWorktreeError`, matching newer-head Step 1).
			if (builtInLinuxSameHead) {
				if (options.allowOverwrite === false || (mountedAgain && options.force !== true)) {
					return {
						status: "current",
						snapshotId: headManifest.snapshotId,
						chain,
						generation: headState.head.generation,
						baseId: headManifest.base.baseId,
						...(mountedAgain ? { mountedAgain: { unsavedChanges: linuxDetachedClean !== true } } : {}),
					};
				}
				const linuxUnchanged =
					sameHeadLinuxRef === undefined
						? undefined
						: await mountedImageUnchangedSinceCheckpoint({
								stateDir,
								imagePath: targetImagePath,
								mountPoint,
								format: localFormat,
								head: sameHeadLinuxRef,
								...(options.signal ? { signal: options.signal } : {}),
							});
				if (linuxUnchanged === true) {
					return {
						status: "current",
						snapshotId: headManifest.snapshotId,
						chain,
						generation: headState.head.generation,
						baseId: headManifest.base.baseId,
					};
				}
				if (options.force !== true) {
					if (linuxUnchanged === undefined) {
						throw unconfirmedWorktreeError(
							mountPoint,
							chain,
							headState.head.generation,
							NO_LINUX_CHECKPOINT_REFERENCE,
							options,
						);
					}
					const folder = quoteShellWord(mountPoint);
					const forced =
						options.rollback === true
							? rollbackForceCommand(chain, mountPoint, options)
							: `atomic snapshots restore --force --into ${folder}`;
					throw new SnapshotError({
						code: "chain-conflict",
						message:
							`"${mountPoint}" already holds generation ${headState.head.generation} of chain "${chain}", and it has unsaved changes; nothing was restored, and its files are as they were. ` +
							`Run \`atomic snapshots save --worktree ${folder} --chain ${quoteShellWord(chain)}\` to keep them in this chain, \`atomic snapshots fork --new-chain --worktree ${folder}\` to keep them on a new chain, or \`${forced}\` (force: true) to discard them and restore generation ${headState.head.generation}.`,
						retryable: false,
					});
				}
			} else {
				// An explicit restore answers `current` when the files are those the head recorded, and when it mounted the
				// worktree's own image again (as after a save stopped while the image was detached): the changes since are the
				// worktree's own, kept. Over unsaved edits of a mounted worktree it refuses, or with force restores the head over
				// them below. Opening a session (allowOverwrite: false) keeps the worktree as it is, and so does a restore without
				// force when no listing was recorded to compare with.
				const filesAsRecorded =
					recordedListing !== undefined &&
					(await worktreeMatchesRecordedListing(mountPoint, recordedListing, filesCheck));
				if (
					options.allowOverwrite === false ||
					filesAsRecorded ||
					(mountedAgain && options.force !== true) ||
					(recordedListing === undefined && options.force !== true)
				) {
					return {
						status: "current",
						snapshotId: headManifest.snapshotId,
						chain,
						generation: headState.head.generation,
						baseId: headManifest.base.baseId,
						...(mountedAgain ? { mountedAgain: { unsavedChanges: !filesAsRecorded } } : {}),
					};
				}
				if (options.force !== true) {
					const folder = quoteShellWord(mountPoint);
					const forced =
						options.rollback === true
							? rollbackForceCommand(chain, mountPoint, options)
							: `atomic snapshots restore --force --into ${folder}`;
					throw new SnapshotError({
						code: "chain-conflict",
						message:
							`"${mountPoint}" already holds generation ${headState.head.generation} of chain "${chain}", and it has unsaved changes; nothing was restored, and its files are as they were. ` +
							`Run \`atomic snapshots save --worktree ${folder} --chain ${quoteShellWord(chain)}\` to keep them in this chain, \`atomic snapshots fork --new-chain --worktree ${folder}\` to keep them on a new chain, or \`${forced}\` (force: true) to discard them and restore generation ${headState.head.generation}.`,
						retryable: false,
					});
				}
			}
		}

		// Protect non-empty unmounted target directories from being hidden by a fresh mount unless `force: true`.
		if (options.force !== true && !usesMountHelper) {
			const alreadyMounted =
				typeof controller.isMounted === "function"
					? await controller.isMounted(mountPoint, targetImagePath)
					: false;
			if (!alreadyMounted) {
				await assertMountPointEmptyBeforeFreshMount(mountPoint, {
					released: targetImageExists,
					surface: callerSurface(options),
				});
			}
		}

		// Rolling back (`isOlderThanHead`) from a worktree whose chain marker no longer matches the chain's head always
		// refuses with `head-advanced`, even without `--force` and before checking local image cleanliness.
		if (
			isOlderThanHead &&
			localMarker &&
			localMarker.chain === chain &&
			localMarker.generation > 0 &&
			(localMarker.generation !== headState.head.generation ||
				localMarker.snapshotId !== headState.head.snapshotId ||
				localMarker.manifestSha256 !== headState.head.manifestSha256)
		) {
			throw new SnapshotError({
				code: "chain-conflict",
				conflict: "head-advanced",
				headGeneration: headState.head.generation,
				expectedGeneration: localMarker.generation,
				headUpdatedAt: headState.head.updatedAt,
				message: formatHeadAdvancedMessage({
					chain,
					worktree: mountPoint,
					headGeneration: headState.head.generation,
					expectedGeneration: localMarker.generation,
					headUpdatedAt: headState.head.updatedAt,
				}),
				retryable: false,
			});
		}

		// Protect existing / dirty local images from silent overwrite unless `force: true` is passed.
		// No restore marker, in any phase, stands in for this check.
		if (targetImageExists && options.force !== true) {
			const ownedByMarker = localMarker !== undefined && resolve(localMarker.imagePath) === resolve(targetImagePath);
			const builtInMount = !hostOwnsImage;
			const builtInLinux = builtInMount && localFormat === "xfs-raw" && process.platform === "linux";
			const usesBuiltInImageCheck =
				builtInMount && (localFormat === "apfs-sparseimage" || localFormat === "vhdx-ntfs");
			const hasRecordedDeviceInode = (stamp: BackingFileStatStamp | undefined): boolean =>
				stamp !== undefined &&
				localMarker?.imageStamp !== undefined &&
				stamp.dev === localMarker.imageStamp.dev &&
				stamp.ino === localMarker.imageStamp.ino;
			let liveStamp: BackingFileStatStamp | undefined;
			// Only content evidence proves an image holds nothing unsaved; file timestamps never do.
			let hasUnsavedLocalEdits = true;
			let cantTell: string | undefined;
			if (ownedByMarker && localMarker && localMarker.chain === chain) {
				liveStamp = await readBackingFileStamp(targetImagePath).catch(() => undefined);
				const mounted =
					typeof controller.mountedImagePath === "function"
						? (await controller.mountedImagePath(mountPoint)) !== undefined
						: typeof controller.isMounted === "function"
							? await controller.isMounted(mountPoint, targetImagePath)
							: undefined;
				if (builtInLinux) {
					// On built-in Linux, compare the live image against the checkpoint clone bound to this worktree's own
					// local marker generation (never the store head, never timestamps, and never a Linux file listing).
					if (hasRecordedDeviceInode(liveStamp)) {
						const localHead = localCheckpointHeadOf(localMarker);
						const unchanged =
							localHead === undefined
								? undefined
								: mounted === true
									? await mountedImageUnchangedSinceCheckpoint({
											stateDir,
											imagePath: targetImagePath,
											mountPoint,
											format: localFormat,
											head: localHead,
											...(options.signal ? { signal: options.signal } : {}),
										})
									: mounted === false
										? await checkpointCloneShowsImageUnchanged({
												stateDir,
												imagePath: targetImagePath,
												marker: localHead,
												expectedStamp: localMarker.imageStamp,
												requireDetached: true,
												...(options.signal ? { signal: options.signal } : {}),
											})
										: undefined;
						if (unchanged === true) {
							hasUnsavedLocalEdits = false;
						} else if (unchanged === undefined) {
							cantTell = NO_LINUX_CHECKPOINT_REFERENCE;
						}
					}
				} else if (usesBuiltInImageCheck) {
					// Built-in macOS / Windows: only the image's files decide, never its timestamps.
					if (hasRecordedDeviceInode(liveStamp)) {
						hasUnsavedLocalEdits =
							mounted === true
								? !(await worktreeMatchesRecordedListing(
										mountPoint,
										recordedListingOf(localMarker),
										filesCheck,
									))
								: mounted === false
									? (await detachedImageShowsListing(
											targetImagePath,
											localFormat,
											recordedListingOf(localMarker),
											localMarker.imageStamp,
											options.signal,
										)) === undefined
									: true;
					}
				} else {
					// SDK mountController (mountHelper already guarded above):
					// mounted (or unknown mount state with a listing) keeps the live-walk listing when backing-file
					// identity matches; detached requires the host's content digest (`imageDigest`) to match.
					if (mounted !== false) {
						const recordedListing = recordedListingOf(localMarker);
						if (recordedListing === undefined) {
							cantTell = NO_RECORD_WHILE_ATTACHED;
						} else if (
							liveStamp !== undefined &&
							localMarker.imageStamp !== undefined &&
							sameBackingFile(localMarker.imageStamp, liveStamp)
						) {
							const listingMatches = await worktreeMatchesRecordedListing(
								mountPoint,
								recordedListing,
								filesCheck,
							);
							if (listingMatches) {
								if (localMarker.imageDigest !== undefined) {
									hasUnsavedLocalEdits = false;
								} else {
									// Step 4 cannot verify the detached host image without a recorded content digest.
									cantTell =
										"this worktree's saves keep its image attached, so no save recorded a content digest of it to compare with.";
								}
							}
						}
					} else if (hasRecordedDeviceInode(liveStamp)) {
						const digestNow = await hostImageDigest(controller, {
							imagePath: targetImagePath,
							mountPoint,
							signal: options.signal,
						});
						hasUnsavedLocalEdits = !sameHostDigest(localMarker.imageDigest, digestNow);
						if (digestNow === undefined) {
							cantTell =
								"its host gives no content digest for its image (the mount controller's `imageDigest`, or the mount helper's `image-digest`, gave none).";
						} else if (localMarker.imageDigest === undefined) {
							cantTell =
								"this worktree's saves keep its image attached, so no save recorded a content digest of it to compare with.";
						}
					}
				}
			}
			if (hasUnsavedLocalEdits) {
				// The worktree's own image, detached (as by a save stopped while it was detached) while the chain moved on:
				// an explicit restore mounts it again with its unsaved changes, or what it may hold, before refusing, as when
				// the head hasn't moved, so the folder is the worktree again and a save or a fork onto a new chain can keep them.
				let mountedAgain = false;
				if (
					options.allowOverwrite !== false &&
					ownedByMarker &&
					localMarker?.chain === chain &&
					!pendingRestoreMarker &&
					hasRecordedDeviceInode(liveStamp) &&
					(typeof controller.mountedImagePath === "function"
						? (await controller.mountedImagePath(mountPoint)) === undefined
						: typeof controller.isMounted === "function" && !(await controller.isMounted(mountPoint)))
				) {
					await ensureNoWindowsChainLeftover();
					await prepareMountFolder(controller, mountPoint);
					const currentStamp = await readBackingFileStamp(targetImagePath).catch(() => undefined);
					if (hasRecordedDeviceInode(currentStamp)) {
						await mountAndVerifyWindows({
							imagePath: targetImagePath,
							mountPoint,
							format: localFormat,
							...(expectPayload !== undefined ? { expect: expectPayload } : {}),
							signal: options.signal,
						});
						mountedAgain = true;
					}
				}
				if (cantTell !== undefined && options.allowOverwrite !== false) {
					throw unconfirmedWorktreeError(mountPoint, chain, targetGenNumber, cantTell, options, {
						...(mountedAgain ? { mountedAgainFrom: targetImagePath } : {}),
					});
				}
				const headMoved =
					localMarker?.chain === chain && localMarker.generation !== headState.head.generation
						? `Chain "${chain}" moved on to generation ${headState.head.generation} (saved ${headState.head.updatedAt} from another worktree or machine) since this worktree's generation ${localMarker.generation}. `
						: "";
				const keepMessage = mountedAgain
					? `Mounted the worktree at "${mountPoint}" again from its image "${targetImagePath}", with its unsaved changes; nothing was restored. ${headMoved}${keepLocalAdvice(chain, mountPoint, options)}`
					: `Local worktree image "${targetImagePath}" has unsaved changes or belongs to another state; keeping local files unchanged. ${headMoved}${keepLocalAdvice(chain, mountPoint, options)}`;
				if (options.allowOverwrite === false) {
					return {
						status: "conversation-only",
						why: "kept",
						message: keepMessage,
					};
				}
				throw new SnapshotError({
					code: "chain-conflict",
					...keptChangesConflict(chain, localMarker, headState.head),
					message: keepMessage,
					retryable: false,
				});
			}
		}

		// When restoring an explicit older generation (`head.generation > G`):
		// Pre-touch base (single-store only) + every chunk before touching mounts so missing objects fail cleanly.
		const requiredRollbackObjects: { readonly key: string; readonly sha256: string }[] = [];
		const rollbackStampMap = new Map<string, number | undefined>();
		if (isOlderThanHead) {
			if (!hasExternalBaseStore) {
				requiredRollbackObjects.push({
					key: manifestToApply.base.compactKey,
					sha256: manifestToApply.base.compactSha256,
				});
			}
			requiredRollbackObjects.push(
				...new Map(
					layers.flatMap((layer) =>
						layer.chunks.map((c) => [c.dataKey, { key: c.dataKey, sha256: c.dataSha256 }]),
					),
				).values(),
			);
			const storeRef = store;
			await runBounded(
				requiredRollbackObjects,
				16,
				async (obj): Promise<void> => {
					const touched = await storeRef.touch(obj.key, {
						expectedSha256: obj.sha256,
						signal: options.signal,
					});
					if (!touched) {
						throw new SnapshotError({
							code: "base-unavailable",
							message: `Cannot restore chain "${chain}" generation ${targetGenNumber}: object "${obj.key}" is no longer in storage.`,
							retryable: false,
						});
					}
					const meta = await storeRef.head(obj.key, { signal: options.signal });
					rollbackStampMap.set(obj.key, meta?.lastModified ? meta.lastModified.getTime() : undefined);
				},
				options.signal,
			);
		}

		const restoreTimeIso = new Date().toISOString();
		// A rollback publishes the older generation's layers as a new head with the chain's latest history, which can come
		// to more than a reader accepts. Its manifest is built and checked here, before anything is staged or detached: a
		// head no reader accepts would stop every later save and wake, so such a rollback changes nothing.
		const rollbackPublish = isOlderThanHead
			? (() => {
					const newGen = headState.head.generation + 1;
					const newSnapshotId = `snap-${sha256Bytes(new TextEncoder().encode(`rollback\0${restoreTimeIso}\0${manifestToApply.snapshotId}\0${randomUUID()}`)).slice(0, 32)}`;
					const keptHistory =
						config.keepGenerations !== undefined
							? fullHistory.slice(Math.max(0, fullHistory.length - Math.max(0, config.keepGenerations - 1)))
							: fullHistory;
					const rollbackManifest = {
						...withoutLineage(manifestToApply),
						chain,
						snapshotId: newSnapshotId,
						generation: newGen,
						baseId: manifestToApply.base.baseId,
						createdAt: restoreTimeIso,
						rolledBackFromGeneration: targetGenNumber,
						history: keptHistory,
						blobs: hasExternalBaseStore ? layerChunkKeys(layers) : manifestToApply.blobs,
					} as ImageManifest;
					validateBuiltManifest(rollbackManifest, newSnapshotId);
					const rollbackManifestBytes = new TextEncoder().encode(JSON.stringify(rollbackManifest));
					if (rollbackManifestBytes.byteLength > MAX_MANIFEST_WRITE_BYTES) {
						throw new SnapshotError({
							code: "image-too-large",
							message: manifestTooLargeMessage({
								manifest: rollbackManifest,
								bytes: rollbackManifestBytes.byteLength,
								what: `Rolling back to generation ${targetGenNumber}`,
								outcome: "the chain and the worktree are unchanged",
							}),
							retryable: false,
						});
					}
					return { newGen, newSnapshotId, rollbackManifestBytes };
				})()
			: undefined;
		const targetFinalGeneration = isOlderThanHead ? headState.head.generation + 1 : headState.head.generation;

		let currentPhase: SnapshotRestorePhase = "base-download";
		let bytesDone = 0;
		let bytesTotal = layersStoredBytes;
		const emitProgress = (override?: Partial<SnapshotRestoreProgress>): void => {
			if (!options.onProgress) return;
			if (override?.phase !== undefined) currentPhase = override.phase;
			if (override?.bytesDone !== undefined) bytesDone = override.bytesDone;
			if (override?.bytesTotal !== undefined) bytesTotal = override.bytesTotal;
			options.onProgress({
				phase: currentPhase,
				bytesDone,
				bytesTotal,
				filesDone: currentPhase === "mount" ? 1 : 0,
				filesTotal: 1,
			});
		};
		// On Windows the image is read read-only before the mount (see below) through a PowerShell session, which takes a
		// second or two to load: started now, it loads while the restore downloads and applies the generation.
		if (
			localFormat === "vhdx-ntfs" &&
			options.mountController === undefined &&
			options.snapshots?.mountController === undefined &&
			!config.mountHelper
		) {
			windowsCheck = await WindowsReadOnlyCheckSession.start(targetImagePath);
		}
		emitProgress({ phase: "base-download", bytesDone: 0, bytesTotal: manifestToApply.base.compactBytes });
		if (options.onProgress) {
			heartbeat = setInterval(() => emitProgress(), PROGRESS_HEARTBEAT_MS);
			heartbeat.unref?.();
		}

		// Before downloading, writing restore.json, or touching the target folder, reclaim a verified Windows leftover
		// attached for this chain or refuse cleanly without modifying the target folder.
		await ensureNoWindowsChainLeftover();

		// The restored image takes disk space as the worktree fills; refuse now, before any download, when its disk can't hold it.
		await assertImageHostRoom(dirname(targetImagePath), manifestToApply.imageBytes);

		// Step 1: ensure local verified base image (from baseStore if configured, else store) BEFORE touching live mounts.
		const ensuredBase = await ensureLocalBaseImage(
			baseStore,
			{ ...manifestToApply.base, imageFormat: manifestToApply.imageFormat },
			{
				baseCacheDir: config.baseCacheDir,
				verifyBase: options.verifyBase,
				onProgress: (p) => emitProgress(p),
				signal: options.signal,
			},
		);

		// Step 2: for each layer, download its chunks in parallel, verify every chunk, and reassemble its `BDIFFv1\0` on
		// the same filesystem as `targetImagePath` so `blockdiffApply` uses `copy_file_range` reflinks. Every layer is
		// fetched and checked before any is applied, so a missing or corrupt layer changes nothing.
		await ensurePrivateStateFolder(stateDir);
		await mkdir(dirname(targetImagePath), { recursive: true, mode: 0o700 });
		const tmpRoot = join(dirname(targetImagePath), ".atomic-restore-tmp");
		await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
		tempDir = await mkdtemp(join(tmpRoot, `wake-${await tempOwnerName()}-`));

		const layerBdiffPaths = layers.map((_layer, index) => join(tempDir!, `layer-${index + 1}.bdiff`));
		emitProgress({ phase: "diff-download", bytesDone: 0, bytesTotal: layersStoredBytes });
		try {
			// One pool fetches every layer's chunks: a stack's cost is its number of requests, not its depth.
			await reassembleBdiffsFromChunks(store, {
				bdiffs: layers.map((layer, index) => ({
					targetSize: layer.imageBytes,
					baseSize: index === 0 ? manifestToApply.base.imageBytes : layers[index - 1]!.imageBytes,
					chunkSizeBytes: layer.chunkSizeBytes,
					chunks: layer.chunks,
					outBdiffPath: layerBdiffPaths[index]!,
				})),
				maxDiffBytes: config.maxDiffBytes,
				onChunkDone: (_chunk, done) =>
					emitProgress({ phase: "diff-download", bytesDone: done, bytesTotal: layersStoredBytes }),
				signal: options.signal,
			});
		} catch (chunkErr) {
			if (await shouldRetryStalePrunedRead(chunkErr)) {
				await slotLock.release();
				slotLock = undefined;
				await worktreeLock?.release();
				worktreeLock = undefined;
				return await restoreSnapshotAttempt(options, false, restoredMemory, attachedDisk);
			}
			throw chunkErr;
		}
		emitProgress({ phase: "diff-download", bytesDone: layersStoredBytes, bytesTotal: layersStoredBytes });

		// Step 3: apply the layers in order into a STAGED sibling image and verify its checksum BEFORE unmounting or
		// modifying `targetImagePath`.
		emitProgress({ phase: "apply", bytesDone: 0, bytesTotal: layersDiffBytes });
		stagedImagePath = join(
			dirname(targetImagePath),
			`.atomic-restore-stage-${await tempOwnerName()}-${randomUUID()}${imageExtensionForFormat(localFormat)}`,
		);
		let appliedDiffBytes = 0;
		const applied = await applyLayersToStagedImage({
			baseFile: ensuredBase.filePath,
			layerBdiffPaths,
			stagedImagePath,
			scratchDir: tempDir,
			// Only the worktree's private state folder, checked above, is known to be renamed and linked in by no other
			// account: a mount helper's images folder is the host's, and another folder isn't checked.
			inPlace: !usesMountHelper && resolve(dirname(stagedImagePath)) === resolve(stateDir),
			verify: Boolean(manifestToApply.diff.targetRawSha256),
			onLayerApplied: (index) => {
				appliedDiffBytes += layers[index]!.diffDataBytes;
				emitProgress({ phase: "apply", bytesDone: appliedDiffBytes, bytesTotal: layersDiffBytes });
			},
			signal: options.signal,
		});
		if (manifestToApply.diff.targetRawSha256 && applied.targetSha256 !== manifestToApply.diff.targetRawSha256) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Restored worktree image checksum mismatch (expected ${manifestToApply.diff.targetRawSha256}, got ${applied.targetSha256 ?? "none"}).`,
				retryable: false,
			});
		}
		// Cached bases are stored read-only (0444); ensure the staged worktree image is writable.
		await chmod(stagedImagePath, process.platform === "win32" ? 0o666 : 0o600);
		// Only after the checksum check: this changes the image's disk identity fields to the chain's own.
		// Only images Atomic's own controller attaches get the chain's disk identity: a host's controller or mount helper
		// owns its image bytes.
		if ((options.mountController ?? options.snapshots?.mountController) === undefined && !config.mountHelper) {
			await assignWorktreeImageIdentity({
				imagePath: stagedImagePath,
				format: localFormat,
				chain,
				signal: options.signal,
			});
		}
		emitProgress({ phase: "apply", bytesDone: layersDiffBytes, bytesTotal: layersDiffBytes });
		// The last chance to stop before the worktree changes: everything up to here wrote only the staged image.
		options.signal?.throwIfAborted();

		// Step 4: serialize writes to this worktree slot, record a pre-swap `staged` marker,
		// unmount and re-verify live target cleanliness, promote the marker to `swapping`, atomically
		// back up and install without clobbering, and mount (rolling back cleanly on failure).
		{
			const plannedBackupPath = join(
				dirname(targetImagePath),
				`.atomic-restore-prev-${process.pid}-${randomUUID()}${imageExtensionForFormat(localFormat)}`,
			);
			await ensurePrivateStateFolder(stateDir);
			// With --force, the image an interrupted restore had moved aside is discarded here, before the new marker
			// stops naming it, so no backup is ever left on disk that no marker names.
			if (discardedBackupPath) {
				await unlink(discardedBackupPath);
				discardedBackupPath = undefined;
			}
			await writeRestoreMarker(stateDir, {
				version: 2,
				chain,
				snapshotId: manifestToApply.snapshotId,
				generation: targetFinalGeneration,
				targetImagePath,
				backupImagePath: plannedBackupPath,
				phase: "staged",
				...(attachedDisk !== undefined ? { attachedDisk: true as const } : {}),
				...(mountHelperRoute !== undefined ? { mountHelper: mountHelperRoute } : {}),
				startedAt: restoreTimeIso,
			});
			if (options.onAfterMarkerWritten) {
				await options.onAfterMarkerWritten();
			}

			const wasMounted =
				typeof controller.isMounted === "function"
					? await controller.isMounted(mountPoint, targetImagePath)
					: false;
			// Capture the verified pre-detach image identity BEFORE unmounting: if post-detach checks fail because
			// another file took targetImagePath, abortKeepLocal only ever remounts the file verified before detach.
			const preDetachStamp =
				wasMounted && localMarker !== undefined && resolve(localMarker.imagePath) === resolve(targetImagePath)
					? await readBackingFileStamp(targetImagePath).catch(() => undefined)
					: undefined;
			const preDetachIdentity =
				preDetachStamp !== undefined &&
				localMarker?.imageStamp !== undefined &&
				preDetachStamp.dev === localMarker.imageStamp.dev &&
				preDetachStamp.ino === localMarker.imageStamp.ino &&
				(localFormat !== "xfs-raw" ||
					(preDetachStamp.size === localMarker.imageStamp.size &&
						preDetachStamp.mode === localMarker.imageStamp.mode))
					? preDetachStamp
					: undefined;
			const usesBuiltInMount = !hostOwnsImage;
			const usesBuiltInLinux = usesBuiltInMount && localFormat === "xfs-raw" && process.platform === "linux";
			const step4LinuxHead =
				usesBuiltInLinux &&
				localMarker !== undefined &&
				localMarker.chain === chain &&
				resolve(localMarker.imagePath) === resolve(targetImagePath)
					? localCheckpointHeadOf(localMarker)
					: undefined;
			// Built-in Linux, mounted at start: fail fast before unmounting if the worktree already changed during
			// staging, using the verified open worktree root descriptor. Never treat this pre-unmount check as
			// post-unmount content proof: after controller.unmount finishes below, detachedLinuxImageUnchangedAfterUnmount
			// proves that every write accepted up through detachment matches the verified idle checkpoint reference.
			if (wasMounted && usesBuiltInLinux && options.force !== true) {
				const preUnmount =
					step4LinuxHead === undefined
						? undefined
						: await mountedImageUnchangedSinceCheckpoint({
								stateDir,
								imagePath: targetImagePath,
								mountPoint,
								format: localFormat,
								head: step4LinuxHead,
								...(options.signal ? { signal: options.signal } : {}),
							});
				if (preUnmount !== true) {
					await clearRestoreMarker(stateDir).catch(() => {});
					if (preUnmount === undefined) {
						if (options.allowOverwrite === false) {
							return {
								status: "conversation-only",
								why: "kept",
								message: `"${mountPoint}" holds a worktree of chain "${chain}" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ${NO_LINUX_CHECKPOINT_REFERENCE} Atomic kept it as it is.`,
							};
						}
						throw unconfirmedWorktreeError(
							mountPoint,
							chain,
							targetGenNumber,
							NO_LINUX_CHECKPOINT_REFERENCE,
							options,
						);
					}
					const keepMessage = `Local worktree image "${targetImagePath}" changed during restore staging; keeping local files unchanged. ${keepLocalAdvice(chain, mountPoint, options)}`;
					if (options.allowOverwrite === false) {
						return { status: "conversation-only", why: "kept", message: keepMessage };
					}
					throw new SnapshotError({
						code: "chain-conflict",
						...keptChangesConflict(chain, localMarker, headState.head),
						message: keepMessage,
						retryable: false,
					});
				}
			}
			// A virtual machine's disk is never detached on the way to a restore: the helper detaches one only by its
			// image ID, and the disk it holds there may be one a host still needs, such as the disk kept after a failed
			// sleep. If the helper holds one, its attach-disk refuses below, and the restore puts the previous image back.
			if (attachedDisk === undefined) {
				await controller.unmount({
					imagePath: targetImagePath,
					mountPoint,
					format: localFormat,
					signal: options.signal,
				});
			}

			// Post-unmount live re-check: unmounting flushes any mounted filesystem page-cache writes
			// into the backing image, and a concurrent actor may have created or modified targetImagePath
			// while chunks were downloading and staging. Re-verify identity & clean content right before swap.
			let liveTargetStat: Awaited<ReturnType<typeof lstat>> | undefined;
			try {
				liveTargetStat = await lstat(targetImagePath);
			} catch (statErr) {
				if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
					// Never remount an unverified pathname when lstat fails: leave the worktree unmounted and keep restore.json.
					throw new SnapshotError({
						code: "chain-conflict",
						message: `Cannot stat target image "${targetImagePath}" before swap: ${statErr instanceof Error ? statErr.message : String(statErr)}`,
						retryable: false,
						cause: statErr,
					});
				}
			}
			if (liveTargetStat && !liveTargetStat.isFile()) {
				throw new SnapshotError({
					code: "chain-conflict",
					message: `Target image path "${targetImagePath}" is not a regular file; refusing to overwrite it.`,
					retryable: false,
				});
			}
			const liveTargetExists = Boolean(liveTargetStat?.isFile());

			// The image the checks below found at the path: only that file is ever moved aside, deleted or mounted again.
			let checkedStamp: BackingFileStatStamp | undefined;
			let checkedHostDigest: string | undefined;
			// Set when the image's own files or checkpoint clone, not its stamp, showed it holds the worktree's recorded generation.
			let filesShowedCleanStamp: BackingFileStatStamp | undefined;
			const abortKeepLocal = async (
				keepMessage: string,
				options_: { readonly mountAgain?: boolean } = {},
			): Promise<SnapshotRestoreReport> => {
				let remountOk = true;
				if (options_.mountAgain === false) {
					// A read-only check of the image may still have it attached: mounting it writable now could put two views
					// of one file system on it. Everything stays, restore.json too, until the check is detached by hand.
					remountOk = false;
					keepMessage += ` "${mountPoint}" isn't mounted again until the image is detached as above.`;
				} else if (wasMounted && liveTargetExists) {
					const atPath = await readBackingFileStamp(targetImagePath).catch(() => undefined);
					const matchesPreDetach =
						preDetachIdentity !== undefined &&
						atPath !== undefined &&
						atPath.dev === preDetachIdentity.dev &&
						atPath.ino === preDetachIdentity.ino &&
						(localFormat !== "xfs-raw" || sameBackingFile(preDetachIdentity, atPath));
					const matchesChecked =
						checkedStamp === undefined || (atPath !== undefined && sameBackingFile(checkedStamp, atPath));
					if (!matchesPreDetach || !matchesChecked) {
						// restore.json stays, so a save refuses until a restore settles what is at the path.
						remountOk = false;
						keepMessage += ` "${mountPoint}" isn't mounted again, because "${targetImagePath}" isn't the image that was mounted there.`;
					} else {
						try {
							await mountAndVerifyWindows({ imagePath: targetImagePath, mountPoint, format: localFormat });
						} catch {
							remountOk = false;
						}
					}
				}
				if (remountOk) {
					await clearRestoreMarker(stateDir).catch(() => {});
				}
				if (options.allowOverwrite === false) {
					return { status: "conversation-only", why: "kept", message: keepMessage };
				}
				throw new SnapshotError({
					code: "chain-conflict",
					...keptChangesConflict(chain, localMarker, headState.head),
					message: keepMessage,
					retryable: false,
				});
			};

			if (liveTargetExists && options.force !== true) {
				if (!targetImageExists) {
					return await abortKeepLocal(
						`A local file appeared at "${targetImagePath}" during restore staging; keeping it unchanged.${passForce(options, "to replace it")}`,
					);
				}
				const flushedStamp = await readBackingFileStamp(targetImagePath).catch(() => undefined);
				let contentVerifiedUnchanged = false;
				let linuxStillAttached = false;
				if (usesBuiltInLinux) {
					if (step4LinuxHead !== undefined) {
						heldOldIdleRef = await openVerifiedKeptIdleOrParentReference(
							stateDir,
							step4LinuxHead,
							targetImagePath,
						);
					}
					if (wasMounted) {
						// Post-detach content proof covering every write accepted until detachment: verifies no loop
						// device holds the image anywhere, the XFS journal is <CLEAN>, and every changed range vs the
						// verified idle checkpoint lies strictly in XFS clean-unmount superblock fields or internal log.
						const verified =
							heldOldIdleRef === undefined || localMarker?.imageStamp === undefined
								? undefined
								: await detachedLinuxImageUnchangedAfterUnmountWithHandle({
										stateDir,
										imagePath: targetImagePath,
										verifiedIdle: heldOldIdleRef,
										expectedStamp: localMarker.imageStamp,
										...(options.signal ? { signal: options.signal } : {}),
									});
						if (verified !== undefined) {
							contentVerifiedUnchanged = true;
							checkedStamp = verified;
						} else {
							linuxStillAttached = await imageMayBeAttached(targetImagePath).catch(() => true);
						}
					} else {
						// Detached built-in Linux image: confirm no loop device holds it anywhere both before and after
						// descriptor-only extent comparison right before swap.
						const detachedProof =
							heldOldIdleRef === undefined || localMarker?.imageStamp === undefined
								? undefined
								: await checkpointCloneProvesImageWithHandle({
										stateDir,
										imagePath: targetImagePath,
										verifiedIdle: heldOldIdleRef,
										expectedStamp: localMarker.imageStamp,
										requireDetached: true,
										...(options.signal ? { signal: options.signal } : {}),
									});
						if (detachedProof === undefined) {
							await clearRestoreMarker(stateDir).catch(() => {});
							if (options.allowOverwrite === false) {
								return {
									status: "conversation-only",
									why: "kept",
									message: `"${mountPoint}" holds a worktree of chain "${chain}" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ${NO_LINUX_CHECKPOINT_REFERENCE} Atomic kept it as it is.`,
								};
							}
							throw unconfirmedWorktreeError(
								mountPoint,
								chain,
								targetGenNumber,
								NO_LINUX_CHECKPOINT_REFERENCE,
								options,
							);
						}
						if (detachedProof !== false) {
							contentVerifiedUnchanged = true;
							checkedStamp = detachedProof;
						} else {
							linuxStillAttached = await imageMayBeAttached(targetImagePath).catch(() => true);
						}
					}
				}
				// The content digest a host gives for its image, detached now, against the one recorded when a save left
				// it detached or when a restore placed it.
				checkedHostDigest = hostDigestNow === undefined ? undefined : await hostDigestNow();
				const hostDigestUnchanged =
					localMarker !== undefined &&
					resolve(localMarker.imagePath) === resolve(targetImagePath) &&
					sameHostDigest(localMarker.imageDigest, checkedHostDigest);
				const stampToVerify = checkedStamp ?? flushedStamp;
				if (
					!localImageUntouched(
						localMarker?.imageStamp,
						stampToVerify,
						contentVerifiedUnchanged,
						hostDigestUnchanged,
					)
				) {
					// Detaching on Windows and macOS rewrites the image's own bookkeeping, and its stamp never proves it
					// untouched, so there the files decide, read from a private read-only attach of the detached image.
					let leftAttached: string | undefined = linuxStillAttached
						? `"${targetImagePath}" is still attached to a loop device elsewhere.`
						: undefined;
					const shownUntouched =
						usesBuiltInMount &&
						!usesBuiltInLinux &&
						localMarker !== undefined &&
						localMarker.chain === chain &&
						resolve(localMarker.imagePath) === resolve(targetImagePath)
							? await detachedImageShowsListing(
									targetImagePath,
									localFormat,
									recordedListingOf(localMarker),
									localMarker.imageStamp,
									options.signal,
								).catch((error: unknown) => {
									leftAttached = checkLeftAttached(error);
									return undefined;
								})
							: undefined;
					if (shownUntouched === undefined) {
						return await abortKeepLocal(
							`Local worktree image "${targetImagePath}" had uncommitted writes flushed on unmount or changed during staging; keeping local files unchanged. ${leftAttached !== undefined ? `${leftAttached} ` : ""}${keepLocalAdvice(chain, mountPoint, options)}`,
							{ mountAgain: leftAttached === undefined },
						);
					}
					checkedStamp = shownUntouched;
					filesShowedCleanStamp = shownUntouched;
				} else if (contentVerifiedUnchanged) {
					filesShowedCleanStamp = checkedStamp;
				} else if (hostDigestUnchanged) {
					checkedStamp = flushedStamp;
				}
			}

			// Promote restore marker to `swapping` immediately before touching `targetImagePath`, recording the
			// image about to move aside so a retry can tell it, unchanged, from anything written since.
			const originalStamp = liveTargetExists ? await readBackingFileStamp(targetImagePath) : undefined;
			const originalDigest =
				liveTargetExists &&
				hostDigestNow !== undefined &&
				!usesMountHelper &&
				localMarker?.imageDigest !== undefined
					? (checkedHostDigest ?? (await hostDigestNow()))
					: undefined;
			if (
				checkedStamp !== undefined &&
				(originalStamp === undefined || !sameFileContentStamp(checkedStamp, originalStamp))
			) {
				return await abortKeepLocal(
					`A different file appeared at "${targetImagePath}" while the restore checked it; keeping it unchanged.${passForce(options, "to replace it")}`,
				);
			}
			const swappingMarker: WorktreeRestoreMarker = {
				version: 2,
				chain,
				snapshotId: manifestToApply.snapshotId,
				generation: targetFinalGeneration,
				targetImagePath,
				backupImagePath: plannedBackupPath,
				phase: "swapping",
				...(options.force === true ? { forced: true as const } : {}),
				...(attachedDisk !== undefined ? { attachedDisk: true as const } : {}),
				...(mountHelperRoute !== undefined ? { mountHelper: mountHelperRoute } : {}),
				...(originalStamp
					? {
							originalStamp,
							originalClean:
								(filesShowedCleanStamp !== undefined &&
									sameFileContentStamp(filesShowedCleanStamp, originalStamp)) ||
								(checkedStamp !== undefined &&
									sameFileContentStamp(checkedStamp, originalStamp) &&
									localMarker !== undefined &&
									resolve(localMarker.imagePath) === resolve(targetImagePath) &&
									sameHostDigest(localMarker.imageDigest, originalDigest)),
							...(originalDigest !== undefined ? { originalDigest } : {}),
						}
					: {}),
				startedAt: restoreTimeIso,
			};
			await writeRestoreMarker(stateDir, swappingMarker);

			const stagedPath = stagedImagePath!;
			// The file moved aside, as found right after the move: only that file is ever put back or deleted.
			let backupStamp: BackingFileStatStamp | undefined;
			const backupStillOurs = async (path: string): Promise<boolean> => {
				const now = await readBackingFileStamp(path).catch(() => undefined);
				return backupStamp !== undefined && now !== undefined && sameBackingFile(backupStamp, now);
			};
			// Puts back only the file that was moved aside, never replacing anything: `false` when its name no longer holds
			// it or the path doesn't hold it after the move. Then nothing is mounted and restore.json keeps naming the backup.
			const putBackupBack = async (): Promise<boolean> => {
				const prevPath = backupImagePath;
				if (!prevPath) return true;
				if (!(await backupStillOurs(prevPath))) return false;
				if (!(await moveNoReplace(prevPath, targetImagePath).catch(() => false))) return false;
				if (!(await backupStillOurs(targetImagePath))) {
					await moveNoReplace(targetImagePath, prevPath).catch(() => false);
					return false;
				}
				backupImagePath = undefined;
				return true;
			};
			if (liveTargetExists) {
				backupImagePath = plannedBackupPath;
				await rename(targetImagePath, backupImagePath);
				const movedStamp = await readBackingFileStamp(backupImagePath).catch(() => undefined);
				backupStamp = movedStamp;
				if (checkedStamp !== undefined) {
					if (movedStamp === undefined || !sameFileContentStamp(checkedStamp, movedStamp)) {
						// The image changed or was replaced between the check and the move: put it back and touch nothing else.
						if (await putBackupBack()) {
							return await abortKeepLocal(
								`A different file appeared at "${targetImagePath}" while the restore moved it aside; keeping it unchanged.${passForce(options, "to replace it")}`,
							);
						}
						throw backupNotPutBack(
							`A different file appeared at "${targetImagePath}" while the restore moved it aside`,
							backupImagePath,
							targetImagePath,
						);
					}
				}
				const installed = await installFileNoClobber(stagedPath, targetImagePath);
				if (installed.status === "installed") {
					stagedImagePath = undefined;
				} else if (installed.status === "exists") {
					// A concurrent actor created a brand-new target in the gap after rename(target -> backup).
					// Preserve BOTH the concurrent target and our backup, and abort without overwriting either.
					throw new SnapshotError({
						code: "chain-conflict",
						...keptChangesConflict(chain, localMarker, headState.head),
						message: `A concurrent file appeared at "${targetImagePath}" during swap; keeping both it and backup "${backupImagePath}" unchanged.`,
						retryable: false,
					});
				} else if (options.force === true) {
					await rename(stagedPath, targetImagePath);
					stagedImagePath = undefined;
				} else {
					if (!(await putBackupBack())) {
						throw backupNotPutBack(
							`Filesystem for "${targetImagePath}" does not support atomic no-replace install (${installed.code ?? "unsupported"})`,
							backupImagePath,
							targetImagePath,
						);
					}
					return await abortKeepLocal(
						`Filesystem for "${targetImagePath}" does not support atomic no-replace install (${installed.code ?? "unsupported"}); keeping local image unchanged.${passForce(options, "to allow overwrite")}`,
					);
				}
			} else if (options.force !== true) {
				const installed = await installFileNoClobber(stagedPath, targetImagePath);
				if (installed.status === "installed") {
					stagedImagePath = undefined;
				} else if (installed.status === "exists") {
					return await abortKeepLocal(
						`A local file appeared at "${targetImagePath}" right before install; keeping it unchanged.${passForce(options, "to replace it")}`,
					);
				} else {
					return await abortKeepLocal(
						`Filesystem for "${targetImagePath}" does not support atomic no-replace install (${installed.code ?? "unsupported"}); refusing to clobber "${targetImagePath}".${passForce(options, "to allow overwrite")}`,
					);
				}
			} else {
				await rename(stagedPath, targetImagePath);
				stagedImagePath = undefined;
			}
			// Marked clean before anything mounts it, so a retry can tell this untouched replacement from an image
			// anyone wrote to since: on Atomic's own mount by its stamp and files, for a host's image by the content digest
			// its host gives now.
			const installedStamp = await markImageClean(targetImagePath);
			const installedDigest = hostDigestNow === undefined ? undefined : await hostDigestNow();
			const installedMarker: WorktreeRestoreMarker = {
				...swappingMarker,
				...(backupImagePath ? {} : { backupImagePath: undefined }),
				phase: "installed",
				installedStamp,
				...(installedDigest !== undefined ? { installedDigest } : {}),
			};
			await writeRestoreMarker(stateDir, installedMarker);
			// The installed image is exactly the head's until the mount writes into it: keep a copy of it as the image the
			// next save's layer is diffed against (see checkpoint-clone.ts). A rollback has no head for it until it publishes.
			// On macOS an APFS clone of the image is that copy too; where the folder can't clone, none is kept until a save.
			const keptCheckpoints = usesBuiltInMount && (process.platform === "linux" || process.platform === "darwin");
			const boundStackParent =
				keptCheckpoints && !isOlderThanHead
					? await bindStackParentBeforeMount({
							stateDir,
							imagePath: targetImagePath,
							head: {
								chain,
								generation: headState.head.generation,
								snapshotId: headState.head.snapshotId,
								manifestSha256: headState.head.manifestSha256,
							},
							expectedSource: installedStamp,
							signal: options.signal,
						})
					: false;
			// On built-in Linux with a verified pre-mount parent clone, skip the post-mount file listing walk:
			// head, save, and restore verify against that pre-mount parent directly via FIEMAP under a bounded freeze.
			const skipLinuxWakeListingWalk = usesBuiltInLinux && boundStackParent;

			let finalSnapshotId = headState.head.snapshotId;
			let finalManifestSha256 = headState.head.manifestSha256;
			let finalGeneration = headState.head.generation;
			let skippedUnacknowledged: number | undefined;
			let mountPointExistedBefore = true;
			const windowsMountLifecycle: { current: WindowsMountLifecycle } = { current: { stage: "before-mount" } };
			let windowsRollbackClause: string | undefined;

			// Whether this restore's own mount of the restored image went through. A mount helper that refused it may hold
			// another owner's disk or worktree under the same image ID, so only a mount that went through is detached.
			let mountedHere = false;
			// Puts the previous image back, `false` when it can't be sure the restored image is still untouched (it
			// stays, the previous image stays aside, and restore.json keeps naming both). A read-only check it left
			// attached is named in the error the restore fails with.
			let rollbackLeftAttached: string | undefined;
			// After its own mount went through, a restored image Atomic can't show untouched is kept here, under a name no
			// clean-up removes, so that the previous image can go back and be mounted again; the error names it.
			let keptRestoredPath: string | undefined;
			// The previous image is back, but couldn't be mounted again where it was: restore.json stays.
			let previousLeftUnmounted = false;
			// Set when the read-only check of the placed image, before its mount, may still hold it: then nothing is undone.
			let heldByCheck: SnapshotError | undefined;
			const rollbackLocalSwap = async (clearFreshRefusal = false): Promise<boolean> => {
				const installedStamp = installedMarker.installedStamp!;
				if (isWindowsBuiltIn) {
					const mountState = windowsMountLifecycle.current;
					if (mountState.stage === "before-mount") {
						// Error happened before controller.mount() ran: nothing was attached by this attempt.
					} else if (mountState.stage === "mount-failed") {
						// controller.mount() threw without a verified receipt: attachment ownership is unconfirmed,
						// so never unconditionally detach or delete the image/marker.
						return false;
					} else if (mountState.stage === "audit-failed") {
						// Audit already rolled back and confirmed detach -> do not detach again; otherwise ownership
						// or cleanup was unconfirmed (or inherited attachment was kept) -> preserve image and marker.
						if (!mountState.confirmedDetached) return false;
					} else {
						// Mounted and audited, then a later step (e.g. rollback CAS) failed: undo ONLY what this
						// mount receipt recorded for this attempt, rechecking attachment identity + volume lock.
						const receipt = mountState.receipt;
						if (receipt === undefined || !receipt.attachedNow) {
							const outcome = receipt?.addedPath
								? await rollbackWindowsMountReceipt({
										targetImagePath,
										targetMountPoint: mountPoint,
										mountDelta: receipt,
									})
								: { ok: receipt !== undefined, detached: false, removedPath: false };
							windowsRollbackClause = formatWindowsMountRollbackClause({
								targetImagePath,
								targetMountPoint: mountPoint,
								mountDelta: receipt,
								rollback: outcome,
							});
							return false;
						}
						const outcome = await rollbackWindowsMountReceipt({
							targetImagePath,
							targetMountPoint: mountPoint,
							mountDelta: receipt,
						});
						if (!outcome.ok || !outcome.detached) {
							windowsRollbackClause = formatWindowsMountRollbackClause({
								targetImagePath,
								targetMountPoint: mountPoint,
								mountDelta: receipt,
								rollback: outcome,
							});
							return false;
						}
					}
				} else {
					try {
						// A helper names what it detaches only by the image ID: after a refused attach, what it holds there isn't
						// this restore's, and detaching it would throw away another owner's disk.
						if (!usesMountHelper || mountedHere) {
							await controller.unmount({ imagePath: targetImagePath, mountPoint, format: localFormat });
						}
					} catch {
						return false;
					}
				}
				// Built-in Linux has no idle checkpoint clone for the newly mounted image, and never trusts a Linux
				// listing or file timestamps: keep both images and restore.json so nothing written while mounted is lost.
				if (usesBuiltInLinux) return false;
				let liveStamp: BackingFileStatStamp | undefined;
				try {
					liveStamp = await readBackingFileStamp(targetImagePath);
				} catch (statErr) {
					if ((statErr as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
				}
				if (liveStamp !== undefined) {
					// The restored image's file, as checked: its installed stamp, or what a read-only attach showed.
					let checkedFile = installedStamp;
					const hostDigestUnchanged =
						hostDigestNow !== undefined && sameHostDigest(installedMarker.installedDigest, await hostDigestNow());
					if (!localImageUntouched(installedStamp, liveStamp, false, hostDigestUnchanged)) {
						// Detaching on Windows and macOS rewrites the image's own bookkeeping, and its stamp never proves it
						// untouched: there its files decide, read from a private read-only attach, against the listing read
						// right after it was mounted.
						const shown = usesBuiltInMount
							? await detachedImageShowsListing(
									targetImagePath,
									localFormat,
									mountedListing,
									installedStamp,
									options.signal,
								).catch((error: unknown) => {
									rollbackLeftAttached = checkLeftAttached(error);
									return undefined;
								})
							: undefined;
						if (shown === undefined) {
							// Detached by this restore after its own mount, it may hold what was written meanwhile: kept aside
							// instead of deleted. Otherwise, or when it can't be moved, it stays where it is.
							if (usesMountHelper || !mountedHere || rollbackLeftAttached !== undefined || !backupImagePath) {
								return false;
							}
							// Only the file this restore installed, which its platform shows attached nowhere.
							const sameFile = (stamp: BackingFileStatStamp | undefined) =>
								stamp !== undefined && stamp.dev === installedStamp.dev && stamp.ino === installedStamp.ino;
							if (!sameFile(liveStamp)) return false;
							if (
								usesBuiltInMount &&
								!(await builtInImageDetached(
									targetImagePath,
									localFormat,
									installedStamp,
									options.signal,
								).catch(() => false))
							) {
								return false;
							}
							const keptPath = join(
								dirname(targetImagePath),
								`${RESTORE_KEPT_PREFIX}${process.pid}-${randomUUID()}${imageExtensionForFormat(localFormat)}`,
							);
							// Recorded before the move, so a later restore names the kept file if this one stops midway.
							await writeRestoreMarker(stateDir, { ...installedMarker, keptImagePath: keptPath });
							if (!(await moveNoReplace(targetImagePath, keptPath).catch(() => false))) return false;
							if (!sameFile(await readBackingFileStamp(keptPath).catch(() => undefined))) {
								// Not the file it checked: back where it was, or else named where it is now.
								if (!(await moveNoReplace(keptPath, targetImagePath).catch(() => false)))
									keptRestoredPath = keptPath;
								return false;
							}
							keptRestoredPath = keptPath;
						} else {
							checkedFile = shown;
						}
					}
					if (keptRestoredPath === undefined && !(await deleteProvenImage(targetImagePath, checkedFile)))
						return false;
				}
				if (!backupImagePath) {
					if (clearFreshRefusal) {
						await clearRestoreMarker(stateDir).catch(() => {});
						if (!usesMountHelper && !mountPointExistedBefore) {
							const entries = await readdir(mountPoint).catch(() => undefined);
							if (entries !== undefined && entries.length === 0) {
								await rmdir(mountPoint).catch(() => {});
							}
						}
					}
					return true;
				}
				// Mount the previous image only once the path holds it.
				if (!(await putBackupBack())) {
					// The restored image goes back to the path the error names, when nothing took it meanwhile.
					if (
						keptRestoredPath !== undefined &&
						(await moveNoReplace(keptRestoredPath, targetImagePath).catch(() => false))
					) {
						keptRestoredPath = undefined;
					}
					return false;
				}
				localMarker = await readoptCleanOriginal(
					stateDir,
					targetImagePath,
					installedMarker,
					localMarker,
					hostDigestNow,
				).catch(() => localMarker);
				let remountedPrev = true;
				if (wasMounted) {
					// Read again right before the mount: only the image put back is mounted; otherwise restore.json stays.
					if (!(await backupStillOurs(targetImagePath))) {
						remountedPrev = false;
					} else {
						try {
							await mountAndVerifyWindows({ imagePath: targetImagePath, mountPoint, format: localFormat });
						} catch {
							remountedPrev = false;
						}
					}
				}
				if (remountedPrev) {
					await clearRestoreMarker(stateDir).catch(() => {});
				}
				previousLeftUnmounted = !remountedPrev;
				return true;
			};

			try {
				emitProgress({ phase: "mount", bytesDone: layersDiffBytes, bytesTotal: layersDiffBytes });
				if (!usesMountHelper) {
					mountPointExistedBefore = (await lstat(mountPoint).catch(() => undefined)) !== undefined;
					await prepareMountFolder(controller, mountPoint);
				}
				// On macOS and Windows the restored generation's listing comes from the image as it is before the mount,
				// which nothing writes: a write that lands after the mount (while a rollback publishes, say) is never taken
				// for the generation. Only Atomic's own mount there: a host's controller or mount helper owns its image.
				if (usesBuiltInMount) {
					try {
						const session = windowsCheck;
						windowsCheck = undefined;
						mountedListing = await readListingBeforeMount(targetImagePath, localFormat, options.signal, session);
					} catch (error) {
						const attached = checkStillAttached(error);
						if (attached === undefined) throw error;
						// Undoing the swap would rename or delete an image the check may still hold, and mount the previous one
						// over the worktree while it can't be told apart: both images and the restore record stay as they are,
						// and the next restore finishes or undoes this one once the image is detached.
						heldByCheck = new SnapshotError({
							code: attached.code,
							message:
								`${attached.message} Nothing was undone: the restored image stays at "${targetImagePath}"` +
								(backupImagePath ? `, your previous image stays at "${backupImagePath}"` : "") +
								", and the worktree stays unmounted. Once the image is detached, run the restore again: it finishes or undoes this one.",
							retryable: false,
							cause: attached,
						});
						throw heldByCheck;
					}
				}
				const mountedAt = usesBuiltInMount && recordsListing(localFormat) ? undefined : await readClock();
				await mountAndVerifyWindows(
					{
						imagePath: targetImagePath,
						mountPoint,
						format: localFormat,
						...(expectPayload !== undefined
							? { expect: expectPayload, generation: attachGeneration, chain }
							: {}),
						signal: options.signal,
					},
					(state) => {
						windowsMountLifecycle.current = state;
					},
				);
				mountedHere = true;
				// Otherwise (Linux, or a host's controller) the restored generation's files, read before anything below
				// waits on storage: a write that lands while a rollback publishes is not part of the generation, so it
				// must not become the baseline.
				// A helper's slot is the helper's: the host never walks it, so it keeps no listing of it.
				if (mountedAt !== undefined && !usesMountHelper && !skipLinuxWakeListingWalk) {
					mountedListing = await readListingToRecord(mountPoint, mountedAt, { signal: options.signal }).catch(
						() => undefined,
					);
				}

				// Step 5: ONLY AFTER `mount` succeeds, if restoring an explicit older generation (`head > G`),
				// publish `G`'s content as new head `head + 1` via `publishSnapshot` + CAS.
				if (isOlderThanHead) {
					const storeRef = store!;
					const { newGen, newSnapshotId, rollbackManifestBytes } = rollbackPublish!;
					const rollbackManifestKey = manifestObjectKey(newSnapshotId);
					const halfGraceMs = Math.floor((DEFAULT_SNAPSHOT_GRACE_SECONDS * 1000) / 2);
					let manifestTimeMs: number | undefined;

					let headSwapSent = false;
					const guardedStore: SnapshotObjectStore = {
						storageType: storeRef.storageType,
						url: storeRef.url,
						usesHostCredential: storeRef.usesHostCredential,
						putIfAbsent: async (key, data, putOpts) => {
							const res = await storeRef.putIfAbsent(key, data, putOpts);
							if (key === rollbackManifestKey) {
								if (res.storeNow !== undefined) {
									manifestTimeMs = res.storeNow.getTime();
								} else {
									const mHead = await storeRef
										.head(rollbackManifestKey, { signal: options.signal })
										.catch(() => undefined);
									manifestTimeMs = mHead?.lastModified
										? mHead.lastModified.getTime()
										: Number.POSITIVE_INFINITY;
								}
							}
							return res;
						},
						get: (key, opts) => storeRef.get(key, opts),
						getToFile: (key, dest, opts) => storeRef.getToFile(key, dest, opts),
						head: (key, opts) => storeRef.head(key, opts),
						touch: (key, opts) => storeRef.touch(key, opts),
						list: (prefix, opts) => storeRef.list(prefix, opts),
						listPage: (prefix, opts) => storeRef.listPage(prefix, opts),
						deleteMany: (targets, opts) => storeRef.deleteMany(targets, opts),
						getHead: (c, opts) => storeRef.getHead(c, opts),
						compareAndSwapHead: async (c, headVal, opts) => {
							if (manifestTimeMs !== undefined && requiredRollbackObjects.length > 0) {
								await runBounded(
									requiredRollbackObjects,
									16,
									async (obj): Promise<void> => {
										const prevMs = rollbackStampMap.get(obj.key);
										if (
											Number.isFinite(manifestTimeMs) &&
											prevMs !== undefined &&
											manifestTimeMs! - prevMs < halfGraceMs
										) {
											return;
										}
										const ok = await storeRef.touch(obj.key, {
											expectedSha256: obj.sha256,
											signal: options.signal,
										});
										if (!ok) {
											throw new SnapshotError({
												code: "base-unavailable",
												message: `Rollback object "${obj.key}" disappeared before head CAS; rollback aborted safely.`,
												retryable: false,
											});
										}
									},
									options.signal,
								);
							}
							headSwapSent = true;
							return storeRef.compareAndSwapHead(c, headVal, opts);
						},
						close: () => storeRef.close(),
					};

					try {
						const published = await publishSnapshot(guardedStore, {
							snapshotId: newSnapshotId,
							blobs: [],
							manifestBytes: rollbackManifestBytes,
							chain: {
								chainId: chain,
								writerId: defaultWriterId(),
								baseFingerprint: manifestToApply.base.rawSha256,
								expectedHeadGeneration: headState.head.generation,
								expectedEtag: headState.etag,
								expectedGeneration: headState.generation,
								updatedAt: restoreTimeIso,
							},
							signal: options.signal,
						});
						finalSnapshotId = newSnapshotId;
						finalManifestSha256 = published.manifestSha256;
						finalGeneration = published.headGeneration ?? newGen;
						skippedUnacknowledged = headState.head.generation;
					} catch (casErr) {
						const mapped = toSnapshotError(casErr);
						if (mapped.code === "chain-conflict") {
							const latest = await storeRef.getHead(chain, { signal: options.signal }).catch(() => undefined);
							const latestGen = latest?.head.generation ?? headState.head.generation + 1;
							throw new SnapshotError({
								code: "chain-conflict",
								conflict: "head-advanced",
								headGeneration: latestGen,
								expectedGeneration: headState.head.generation,
								...(latest?.head.updatedAt ? { headUpdatedAt: latest.head.updatedAt } : {}),
								message: formatHeadAdvancedMessage({
									chain,
									worktree: mountPoint,
									headGeneration: latestGen,
									expectedGeneration: headState.head.generation,
									headUpdatedAt: latest?.head.updatedAt,
								}),
								retryable: false,
								cause: casErr,
							});
						}
						throw headSwapSent && !DEFINITE_REFUSAL_CODES.has(mapped.code)
							? unconfirmedHeadUpdateError(casErr, chain, newGen, mountPoint)
							: casErr;
					}
				}
			} catch (mountOrCasErr) {
				// A mount through a helper that failed without the helper's own refusal (its answer was lost, or wasn't one
				// Atomic could read) may have attached the restored image all the same: everything stays as it is.
				if (usesMountHelper && !mountedHere && !isMountHelperRefusal(mountOrCasErr)) {
					const disk = attachedDisk !== undefined;
					throw attachOutcomeUnknownKept(mountOrCasErr, {
						targetImagePath,
						backupPath: backupImagePath,
						record: restoreMarkerPath(stateDir),
						disk,
						helper: mountHelperRoute,
						...(disk && restoredMemory.image !== undefined
							? { memoryFolder: restoredMemory.image.image.folder.path }
							: {}),
					});
				}
				if (heldByCheck !== undefined) throw heldByCheck;
				const clearFreshRefusal = toSnapshotError(mountOrCasErr).code === "mount-mismatch";
				const rolledBack = await rollbackLocalSwap(clearFreshRefusal).catch((kept: unknown) => {
					const failure = toSnapshotError(mountOrCasErr);
					const keptError = toSnapshotError(kept);
					throw new SnapshotError({
						code: keptError.code,
						message: `${failure.message} ${keptError.message}`,
						retryable: false,
						cause: mountOrCasErr,
					});
				});
				const stillAttached = rollbackLeftAttached !== undefined ? ` ${rollbackLeftAttached}` : "";
				if (keptRestoredPath !== undefined) {
					const failure = toSnapshotError(mountOrCasErr);
					throw new SnapshotError({
						code: failure.code,
						...(failure.conflict !== undefined ? { conflict: failure.conflict } : {}),
						...(failure.headGeneration !== undefined ? { headGeneration: failure.headGeneration } : {}),
						...(failure.expectedGeneration !== undefined
							? { expectedGeneration: failure.expectedGeneration }
							: {}),
						...(failure.headUpdatedAt !== undefined ? { headUpdatedAt: failure.headUpdatedAt } : {}),
						message: !rolledBack
							? `${failure.message} The file that was at "${targetImagePath}" is now at "${keptRestoredPath}", and your previous image is at "${backupImagePath}"; ` +
								`"${restoreMarkerPath(stateDir)}" records both. Nothing else was moved or deleted; check these files before you change any of them.`
							: previousLeftUnmounted
								? `${failure.message} Your previous image is back at "${targetImagePath}" but couldn't be mounted at "${mountPoint}" again; the rolled-back image may have been written to while mounted, so it is kept at "${keptRestoredPath}". Delete it once you don't need it, then run the command again.`
								: `${failure.message} Your previous image is back at "${targetImagePath}"; the rolled-back image may have been written to while mounted, so it is kept at "${keptRestoredPath}" for you to delete once you don't need it.`,
						retryable: false,
						cause: mountOrCasErr,
					});
				}
				if (!rolledBack && (backupImagePath !== undefined || isWindowsBuiltIn || clearFreshRefusal)) {
					const failure = toSnapshotError(mountOrCasErr);
					const mountState = windowsMountLifecycle.current;
					const attachmentUnconfirmed =
						isWindowsBuiltIn &&
						(rollbackLeftAttached !== undefined ||
							mountState.stage === "mount-failed" ||
							(mountState.stage === "audit-failed" && !mountState.confirmedDetached) ||
							(mountState.stage === "mounted" && windowsRollbackClause !== undefined));
					const quotedTargetImage = quoteShellWord(targetImagePath, "win32");
					const recoveryCmd = recoveryForceCommand(chain, mountPoint, options, config);
					const recoveryNote = backupImagePath
						? attachmentUnconfirmed
							? `The restored image stays at "${targetImagePath}" and your previous image is kept at "${backupImagePath}" (with the restore marker in "${stateDir}") because Windows attachment state is not confirmed detached. ` +
								`Inspect attachment state with \`Get-DiskImage -ImagePath ${quotedTargetImage}\` in an administrator PowerShell and confirm ownership before detaching or moving anything.`
							: `The restored image stays at "${targetImagePath}" because it may have been written to while mounted; ` +
								`your previous image is kept at "${backupImagePath}". Keep the one you want at "${targetImagePath}", delete the other, then retry.`
						: attachmentUnconfirmed
							? `The restored image stays at "${targetImagePath}" (with its restore marker in "${stateDir}") because Windows attachment state is not confirmed detached. ` +
								`Inspect attachment state with \`Get-DiskImage -ImagePath ${quotedTargetImage}\` in an administrator PowerShell and confirm ownership before detaching or moving anything.`
							: `The restored image stays at "${targetImagePath}" (with its restore marker in "${stateDir}") because it may have been written to while attached. ` +
								`If it may hold changes you want to keep, copy "${targetImagePath}" aside first before clearing the conflicting mount point; ` +
								`running \`${recoveryCmd}\` replaces that kept image.`;
					const rollbackNote = windowsRollbackClause ? ` ${windowsRollbackClause}` : "";
					throw new SnapshotError({
						code: failure.code,
						...(failure.conflict !== undefined ? { conflict: failure.conflict } : {}),
						...(failure.headGeneration !== undefined ? { headGeneration: failure.headGeneration } : {}),
						...(failure.expectedGeneration !== undefined
							? { expectedGeneration: failure.expectedGeneration }
							: {}),
						...(failure.headUpdatedAt !== undefined ? { headUpdatedAt: failure.headUpdatedAt } : {}),
						...(failure.helperCode !== undefined ? { helperCode: failure.helperCode } : {}),
						message: `${failure.message}${rollbackNote} ${recoveryNote}${stillAttached}`,
						retryable: false,
						cause: mountOrCasErr,
					});
				}
				if (stillAttached !== "") {
					const failure = toSnapshotError(mountOrCasErr);
					throw new SnapshotError({
						code: failure.code,
						...(failure.conflict !== undefined ? { conflict: failure.conflict } : {}),
						...(failure.headGeneration !== undefined ? { headGeneration: failure.headGeneration } : {}),
						...(failure.expectedGeneration !== undefined
							? { expectedGeneration: failure.expectedGeneration }
							: {}),
						...(failure.headUpdatedAt !== undefined ? { headUpdatedAt: failure.headUpdatedAt } : {}),
						message: `${failure.message}${stillAttached}`,
						retryable: false,
						cause: mountOrCasErr,
					});
				}
				throw mountOrCasErr;
			}

			// The clean stamp is the one taken before the mount, while nothing could write the image; the mount's
			// bookkeeping moves it, and the listing of the image as it was mounted tells that from a write.
			const restoredStamp = installedMarker.installedStamp;
			await writeChainMarker(stateDir, {
				version: 2,
				worktreeId,
				chain,
				...(config.storage ? { storageUrl: config.storage } : {}),
				generation: finalGeneration,
				snapshotId: finalSnapshotId,
				manifestSha256: finalManifestSha256,
				baseId: manifestToApply.base.baseId,
				baseRawSha256: manifestToApply.base.rawSha256,
				imagePath: targetImagePath,
				mountPoint,
				imageFormat: localFormat,
				imageBytes: applied.targetSize,
				engine: manifestToApply.engine,
				lastRawBdiffSha256: manifestToApply.diff.rawBdiffSha256,
				...(restoredStamp ? { imageStamp: restoredStamp } : {}),
				...listingMarkerFields(mountedListing),
				...(installedDigest !== undefined ? { imageDigest: installedDigest } : {}),
				imageGeneration: finalGeneration,
				savedWhileMounted: true,
				updatedAt: isOlderThanHead ? restoreTimeIso : manifestToApply.createdAt,
			});
			await registerMountBinding(config.imageDir, mountPoint, worktreeId, config);
			// The previous image is deleted only once the chain marker durably records the restored one, and only while
			// its content stamp hasn't moved AND (for unforced restores) content proof still holds on the held backup;
			// otherwise backup and restore.json stay on disk so the next open reports them.
			let backupKept = false;
			if (backupImagePath) {
				const liveBackup = await readBackingFileStamp(backupImagePath).catch(() => undefined);
				let provenBackupStamp: BackingFileStatStamp | undefined;
				if (
					backupStamp !== undefined &&
					liveBackup !== undefined &&
					sameFileContentStamp(backupStamp, liveBackup)
				) {
					if (options.force === true) {
						provenBackupStamp = liveBackup;
					} else if (usesBuiltInLinux) {
						if (heldOldIdleRef !== undefined) {
							if (wasMounted) {
								const verified = await detachedLinuxImageUnchangedAfterUnmountWithHandle({
									stateDir,
									imagePath: backupImagePath,
									verifiedIdle: heldOldIdleRef,
									expectedStamp: backupStamp,
									allowUnlinkedIdlePath: true,
									...(options.signal ? { signal: options.signal } : {}),
								});
								if (verified !== undefined && sameFileContentStamp(backupStamp, verified)) {
									provenBackupStamp = verified;
								}
							} else {
								const verified = await checkpointCloneProvesImageWithHandle({
									stateDir,
									imagePath: backupImagePath,
									verifiedIdle: heldOldIdleRef,
									expectedStamp: backupStamp,
									allowUnlinkedIdlePath: true,
									requireDetached: true,
									...(options.signal ? { signal: options.signal } : {}),
								});
								if (
									verified !== undefined &&
									verified !== false &&
									sameFileContentStamp(backupStamp, verified)
								) {
									provenBackupStamp = verified;
								}
							}
						}
					} else if (usesBuiltInMount) {
						const shown = await detachedImageShowsListing(
							backupImagePath,
							localFormat,
							recordedListingOf(localMarker),
							backupStamp,
							options.signal,
						).catch(() => undefined);
						if (shown !== undefined && sameFileContentStamp(backupStamp, shown)) {
							provenBackupStamp = shown;
						}
					} else if (hostDigestNow !== undefined && localMarker?.imageDigest !== undefined) {
						const backupDigest = await hostImageDigest(controller, {
							imagePath: backupImagePath,
							mountPoint,
							signal: options.signal,
						});
						const afterDigest = await readBackingFileStamp(backupImagePath).catch(() => undefined);
						if (
							sameHostDigest(localMarker.imageDigest, backupDigest) &&
							afterDigest !== undefined &&
							sameFileContentStamp(backupStamp, afterDigest)
						) {
							provenBackupStamp = afterDigest;
						}
					}
				}
				const disposal: DeleteProvenBackupOutcome =
					provenBackupStamp !== undefined
						? await deleteProvenBackup({
								stateDir,
								marker: installedMarker,
								targetImagePath,
								backupPath: backupImagePath,
								proof: provenBackupStamp,
							})
						: { deleted: false };
				if (!disposal.deleted) {
					backupKept = true;
					if (disposal.conflict !== undefined) {
						backupImagePath = undefined;
						throw disposal.conflict;
					}
				}
				backupImagePath = undefined;
			}
			if (!backupKept) await clearRestoreMarker(stateDir);

			return {
				status: "restored",
				snapshotId: finalSnapshotId,
				chain,
				generation: finalGeneration,
				baseId: manifestToApply.base.baseId,
				imagePath: targetImagePath,
				bytes: layersStoredBytes,
				usedReflink: applied.usedReflink,
				baseCacheHit: ensuredBase.cacheHit,
				files: 1,
				ms: Math.round(performance.now() - started),
				...(skippedUnacknowledged !== undefined ? { skippedUnacknowledged } : {}),
				omitted: [],
				notPreserved: [],
			};
		}
	} catch (error) {
		const err = toSnapshotError(error);
		if (options.degradeOnError === true) {
			return {
				status: "conversation-only",
				why: "error",
				message: err.message,
				error: err,
			};
		}
		if (
			err.code === "chain-conflict" ||
			err.code === "base-unavailable" ||
			err.code === "generation-pruned" ||
			err.code === "generation-not-found" ||
			err.code === "generation-not-head" ||
			err.code === "wrong-base" ||
			err.code === "corrupt" ||
			err.code === "privileges" ||
			err.code === "credentials-missing" ||
			err.code === "credentials-invalid" ||
			err.code === "credentials-expired" ||
			err.code === "access-denied" ||
			err.code === "unreachable" ||
			err.code === "throttled" ||
			err.code === "target-not-empty" ||
			err.code === "mount-mismatch" ||
			err.code === "busy" ||
			err.code === "storage-not-found" ||
			err.code === "request-rejected"
		) {
			throw err;
		}
		return {
			status: "conversation-only",
			why: "error",
			message: err.message,
			error: err,
		};
	} finally {
		if (heartbeat) clearInterval(heartbeat);
		// A session the restore started and never used ends with nothing attached.
		windowsCheck?.close();
		await heldOldIdleRef?.handle.close().catch(() => {});
		if (stagedImagePath) await unlink(stagedImagePath).catch(() => {});
		await slotLock?.release();
		await worktreeLock?.release();
		if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		if (baseStore && baseStore !== store) await baseStore.close().catch(() => {});
		if (store) await store.close().catch(() => {});
	}
}

/**
 * Forks either:
 * 1. A stored generation from `options.fromChain` into a brand-new chain (`options.chain` or
 *    minted `chain-<16-hex>`), leaving the source chain untouched (supporting same-store and
 *    cross-prefix / two-credential forks safely alongside concurrent garbage collection); OR
 * 2. This worktree's current local image state (`options.newChain: true` without `options.fromChain`)
 *    into generation 1 of a brand-new chain — the one-step recovery after `head-advanced`.
 */
/** `forkSnapshot` options only the CLI uses. */
export interface InternalForkSnapshotOptions extends ForkSnapshotOptions, SnapshotCliLayerOptions {
	/** A session's RPC layer, apart from its SDK options, for a fork an RPC command asks for. */
	readonly rpc?: SnapshotSdkOptions;
	/** The folder whose settings the fork reads when it puts the fork in no folder (`cwd` and `into` put it in theirs). */
	readonly configCwd?: string;
	/**
	 * Without `fromChain` or `newChain`: fork a generation of the session's chain, a chain a setting names, then the
	 * worktree's own when it was recorded with the storage in use, then `defaultChain` (the session ID). The chain and
	 * the storage it is read from come from one reading of the settings.
	 */
	readonly sourceFromSession?: { readonly defaultChain?: string };
	/** The flags naming the storage to fork from, a settings layer of their own as `cli` is for the target. */
	readonly fromCli?: SnapshotSdkOptions;
	/**
	 * For `newChain`: detach the worktree to save it and mount it again, as a save run from outside the worktree does,
	 * where its image folder can't make a quick copy.
	 */
	readonly detachToSave?: boolean;
}

/**
 * The settings a fork sets for the save or restore it runs, in the layer its caller's settings came in: RPC's for an RPC
 * command, the CLI's flags layer for Atomic's CLI, the SDK's otherwise, so a filter of settings sources keeps them with
 * the caller's own.
 */
function withForkSettings(
	options: InternalForkSnapshotOptions,
	values: SnapshotSdkOptions,
): SnapshotCliLayerOptions & { readonly snapshots?: SnapshotSdkOptions; readonly rpc?: SnapshotSdkOptions } {
	const surface = options.surface !== undefined ? { surface: options.surface } : {};
	if (options.rpc !== undefined) {
		return {
			rpc: { ...options.rpc, ...values },
			...(options.snapshots !== undefined ? { snapshots: options.snapshots } : {}),
			...(options.cli !== undefined ? { cli: options.cli } : {}),
			...surface,
		};
	}
	return options.cli !== undefined
		? {
				cli: { ...options.cli, ...values },
				...(options.snapshots !== undefined ? { snapshots: options.snapshots } : {}),
				...surface,
			}
		: { snapshots: { ...(options.snapshots ?? {}), ...values }, ...surface };
}

/** The advice to pass the caller's force option for `purpose`, or nothing where its surface can't force. */
function passForce(options: SnapshotCliLayerOptions, purpose: string): string {
	const force = snapshotOptionWords(callerSurface(options)).force;
	return force === undefined ? "" : ` Pass ${force} ${purpose}.`;
}

export async function forkSnapshot(options: ForkSnapshotOptions): Promise<ForkSnapshotReport> {
	return forkSnapshotInternal(options);
}

export async function forkSnapshotInternal(options: InternalForkSnapshotOptions): Promise<ForkSnapshotReport> {
	const started = performance.now();
	const cwd = resolve(options.into ?? options.cwd ?? options.configCwd ?? process.cwd());
	const sessionSource =
		options.fromChain === undefined && options.newChain !== true && options.sourceFromSession !== undefined;

	// Local worktree fork (`atomic snapshots fork --new-chain`): save this worktree's current state
	// onto generation 1 of a brand-new chain without touching or overwriting the advanced chain!
	if (!options.fromChain && !sessionSource) {
		if (!options.newChain) {
			const forkWords = snapshotOptionWords(callerSurface(options));
			throw new SnapshotError({
				code: "no-chain",
				message: `Specify ${forkWords.fromChain} to fork a stored generation, or ${forkWords.newChain} to fork this worktree's local state into a new chain.`,
				retryable: false,
			});
		}
		const targetConfig = await resolveEffectiveSnapshotConfig({
			cwd,
			agentDir: options.agentDir,
			env: options.env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
			chainOverride: options.chain,
			requireStorageWhenEnabled: false,
		});
		const { stateDir } = await resolveWorktreeStateDir(targetConfig.imageDir, cwd, targetConfig);
		const priorMarker = await readChainMarker(stateDir);
		const targetChain = options.chain?.trim() || mintWorktreeChainId();
		const saved = await saveSnapshotInternal({
			cwd,
			chain: targetChain,
			newChain: true,
			...(options.detachToSave === true
				? { reason: "release" as const, keepMounted: true }
				: { reason: "manual" as const }),
			imagePath: options.imagePath,
			baseImagePath: options.baseImagePath,
			...withForkSettings(options, { on: true, chain: targetChain }),
			mountController: options.mountController,
			agentDir: options.agentDir,
			env: options.env,
			signal: options.signal,
		});
		if (!saved.saved) {
			throw saved.error;
		}
		return {
			chain: saved.chain,
			generation: 1,
			snapshotId: saved.snapshotId,
			baseId: saved.baseId,
			forkedFrom: {
				chain: priorMarker?.chain ?? "local",
				generation: priorMarker?.generation ?? 0,
				snapshotId: priorMarker?.snapshotId ?? "",
			},
			ms: Math.round(performance.now() - started),
		};
	}

	const fromElsewhere = options.fromSnapshots !== undefined || options.fromCli !== undefined;
	// A fork from the session's chain reads the settings once: the chain to copy, the storage it is read from and the
	// storage the fork is written to all come from that one reading, so a chain name is never carried into another
	// storage. The target is the chain the call names, in its caller's layer as for any fork, or a new one.
	const oneReading = sessionSource
		? await resolveEffectiveSnapshotConfigWithAndWithoutChain({
				cwd,
				agentDir: options.agentDir,
				env: options.env,
				cli: options.cli,
				sdk: options.snapshots,
				rpc: options.rpc,
				chainOverride: options.chain,
				requireStorageWhenEnabled: false,
			})
		: undefined;
	const sessionConfig = oneReading?.withoutChain;
	const targetConfig =
		oneReading?.withChain ??
		(await resolveEffectiveSnapshotConfig({
			cwd,
			agentDir: options.agentDir,
			env: options.env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
			chainOverride: options.chain,
			requireStorageWhenEnabled: false,
		}));
	if (!targetConfig.storage) {
		throw toSnapshotError(snapshotStorageError(targetConfig));
	}
	// The fork is restored into the folder after its chain is published, so its image path is checked first.
	const forkController = options.mountController ?? options.snapshots?.mountController;
	if (
		options.imagePath !== undefined &&
		(options.cwd !== undefined || options.into !== undefined) &&
		(forkController !== undefined || targetConfig.mountHelper === undefined)
	) {
		await assertWorktreeImagePathOption(targetConfig.imageDir, options.imagePath, forkController === undefined);
	}

	let sourceChain = options.fromChain;
	let sourceConfig = targetConfig;
	if (sessionConfig !== undefined) {
		const { stateDir } = await resolveWorktreeStateDir(sessionConfig.imageDir, cwd, sessionConfig);
		sourceChain = resolveChainKey({
			config: sessionConfig,
			markerChain: ownChainInStorage(await readChainMarker(stateDir), sessionConfig.storage),
			defaultChain: options.sourceFromSession?.defaultChain,
			mintIfMissing: false,
			surface: callerSurface(options),
		});
	} else if (fromElsewhere) {
		sourceConfig = await resolveEffectiveSnapshotConfig({
			cwd,
			agentDir: options.agentDir,
			env: options.env,
			cli: options.fromCli,
			sdk: options.fromSnapshots,
			requireStorageWhenEnabled: false,
		});
	}
	if (!sourceConfig.storage || sourceChain === undefined) {
		throw toSnapshotError(snapshotStorageError(sourceConfig));
	}

	const hasExternalBaseStore = targetConfig.baseStorage !== undefined;

	// A fork from the session's chain goes to the chain the call names, when the settings-source filter keeps the layer
	// it is put in, and otherwise to a new one: never to the session's own chain, which it copies from.
	const targetChain =
		(oneReading !== undefined
			? oneReading.namedChainKept
				? targetConfig.chain?.trim()
				: undefined
			: targetConfig.chain?.trim()) || mintWorktreeChainId();
	const targetStore = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(targetConfig, options.env));
	const sameStore = sourceConfig.storage === targetConfig.storage && !fromElsewhere;
	const sourceStore = sameStore
		? targetStore
		: await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(sourceConfig, options.env));

	const tmpRoot = join(targetConfig.imageDir, ".atomic-fork-tmp");
	let tempDir: string | undefined;

	try {
		// 1. Refuse immediately if target chain already has a live head!
		const existingTargetHead = await targetStore.getHead(targetChain, { signal: options.signal });
		if (existingTargetHead) {
			throw new SnapshotError({
				code: "chain-conflict",
				conflict: "head-advanced",
				headGeneration: existingTargetHead.head.generation,
				expectedGeneration: 0,
				headUpdatedAt: existingTargetHead.head.updatedAt,
				message: `Target fork chain "${targetChain}" already has a live head (generation ${existingTargetHead.head.generation}); fork refuses to overwrite an existing chain.`,
				retryable: false,
			});
		}

		// 2. Read source chain head & resolve target generation manifest.
		const sourceHead = await sourceStore.getHead(sourceChain, { signal: options.signal });
		if (!sourceHead) {
			if (options.generation !== undefined || options.snapshotId !== undefined) {
				throw notFoundOnEmptyChain({ generation: options.generation, snapshotId: options.snapshotId }, sourceChain);
			}
			throw new SnapshotError({
				code: "base-unavailable",
				message: `Source chain "${sourceChain}" has no snapshots to fork.`,
				retryable: false,
			});
		}
		assertValidChainHead(sourceHead.head, sourceChain);
		const sourceHeadManifest = await loadImageManifest(
			sourceStore,
			sourceHead.head.snapshotId,
			sourceHead.head.manifestSha256,
			options.signal,
			{ chain: sourceChain, generation: sourceHead.head.generation, isHead: true },
		);
		assertHeadMatchesManifest(sourceChain, sourceHead.head, sourceHeadManifest);
		const sourceHistory = extractChainHistory(
			sourceHeadManifest,
			sourceHead.head.generation,
			sourceHead.head.manifestSha256,
		);
		const sourceRecord =
			options.generation !== undefined || options.snapshotId !== undefined
				? findGenerationRecord(
						sourceHistory,
						{ generation: options.generation, snapshotId: options.snapshotId },
						sourceChain,
					)
				: sourceHistory[sourceHistory.length - 1]!;

		const sourceManifest =
			sourceRecord.snapshotId === sourceHeadManifest.snapshotId
				? sourceHeadManifest
				: await loadImageManifest(
						sourceStore,
						sourceRecord.snapshotId,
						sourceRecord.manifestSha256,
						options.signal,
						{ chain: sourceChain, generation: sourceRecord.generation },
					);
		assertHistoryRecordMatchesManifest(sourceChain, sourceRecord, sourceManifest);
		if (options.cwd !== undefined || options.into !== undefined) {
			// The fork is restored into a worktree below: refuse before publishing anything when its disk can't hold the image.
			const restoredImageFolder = options.imagePath
				? dirname(resolve(options.imagePath))
				: (await resolveWorktreeStateDir(targetConfig.imageDir, cwd, targetConfig)).stateDir;
			await assertImageHostRoom(restoredImageFolder, sourceManifest.imageBytes);
		}

		// 3. Copy missing objects (chunks, plus base when using single-prefix storage) into target prefix
		//    with SHA-256 verification and publish through `publishSnapshot` (manifest last, post-manifest
		//    re-stamp, gen-1 `If-None-Match` head CAS).
		await ensurePrivateStateFolder(targetConfig.imageDir);
		await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
		await sweepStalePidTempEntries(tmpRoot, "fork-");
		tempDir = await mkdtemp(join(tmpRoot, `fork-${await tempOwnerName()}-`));

		const requiredObjects: { readonly key: string; readonly sha256: string; readonly size: number }[] = [
			...(hasExternalBaseStore
				? []
				: [
						{
							key: sourceManifest.base.compactKey,
							sha256: sourceManifest.base.compactSha256,
							size: sourceManifest.base.compactBytes,
						},
					]),
			...manifestLayers(sourceManifest).flatMap((layer) =>
				layer.chunks.map((c) => ({
					key: c.dataKey,
					sha256: c.dataSha256,
					size: c.dataBytes,
				})),
			),
		];
		const uniqueObjects = [...new Map(requiredObjects.map((o) => [o.key, o])).values()];

		const blobsToPublish: PublishSnapshotBlobInput[] = [];
		const restampTrackers: {
			readonly key: string;
			readonly sha256: string;
			readonly size: number;
			readonly stampMs: number | undefined;
		}[] = [];

		await runBounded(
			uniqueObjects,
			16,
			async (obj): Promise<void> => {
				// If object ALREADY exists in target prefix, re-stamp it (Rule 1) instead of copying!
				const targetTouched = await targetStore.touch(obj.key, {
					expectedSha256: obj.sha256,
					signal: options.signal,
				});
				if (targetTouched) {
					const meta = await targetStore.head(obj.key, { signal: options.signal });
					restampTrackers.push({
						key: obj.key,
						sha256: obj.sha256,
						size: obj.size,
						stampMs: meta?.lastModified ? meta.lastModified.getTime() : undefined,
					});
					return;
				}
				// Missing from target prefix: fetch & verify exact SHA-256 from source store, aborting if missing!
				const tmpObjPath = join(tempDir!, `obj-${randomUUID()}.tmp`);
				const found = await sourceStore.getToFile(obj.key, tmpObjPath, {
					expectedSha256: obj.sha256,
					sizeBytes: obj.size,
					signal: options.signal,
				});
				if (!found) {
					throw new SnapshotError({
						code: "base-unavailable",
						message: `Cannot fork chain "${sourceChain}" generation ${sourceRecord.generation}: source object "${obj.key}" is missing (it may have been pruned; retry the fork).`,
						retryable: true,
					});
				}
				blobsToPublish.push({
					sha256: obj.sha256,
					size: obj.size,
					source: { filePath: tmpObjPath, size: obj.size },
				});
			},
			options.signal,
		);

		const createdAt = new Date().toISOString();
		const forkedSnapshotId = `snap-${sha256Bytes(new TextEncoder().encode(`fork\0${createdAt}\0${sourceManifest.snapshotId}\0${randomUUID()}`)).slice(0, 32)}`;
		const forkedFrom = {
			chain: sourceChain,
			generation: sourceRecord.generation,
			snapshotId: sourceRecord.snapshotId,
		};
		const forkedManifest = {
			...withoutLineage(sourceManifest),
			chain: targetChain,
			snapshotId: forkedSnapshotId,
			generation: 1,
			baseId: sourceManifest.base.baseId,
			createdAt,
			forkedFrom,
			history: [],
			blobs: hasExternalBaseStore ? layerChunkKeys(manifestLayers(sourceManifest)) : sourceManifest.blobs,
		} as ImageManifest;
		validateBuiltManifest(forkedManifest, forkedSnapshotId);
		const forkedManifestBytes = new TextEncoder().encode(JSON.stringify(forkedManifest));
		if (forkedManifestBytes.byteLength > MAX_MANIFEST_WRITE_BYTES) {
			throw new SnapshotError({
				code: "image-too-large",
				message: manifestTooLargeMessage({
					manifest: forkedManifest,
					bytes: forkedManifestBytes.byteLength,
					what: `Forking generation ${sourceRecord.generation} of chain "${sourceChain}"`,
					outcome: "nothing was forked",
				}),
				retryable: false,
			});
		}
		const forkedManifestKey = manifestObjectKey(forkedSnapshotId);
		const halfGraceMs = Math.floor((DEFAULT_SNAPSHOT_GRACE_SECONDS * 1000) / 2);
		let manifestTimeMs: number | undefined;

		let headSwapSent = false;
		const guardedTargetStore: SnapshotObjectStore = {
			storageType: targetStore.storageType,
			url: targetStore.url,
			usesHostCredential: targetStore.usesHostCredential,
			putIfAbsent: async (key, data, putOpts) => {
				const res = await targetStore.putIfAbsent(key, data, putOpts);
				if (key === forkedManifestKey) {
					if (res.storeNow !== undefined) {
						manifestTimeMs = res.storeNow.getTime();
					} else {
						const mHead = await targetStore
							.head(forkedManifestKey, { signal: options.signal })
							.catch(() => undefined);
						manifestTimeMs = mHead?.lastModified ? mHead.lastModified.getTime() : Number.POSITIVE_INFINITY;
					}
				}
				return res;
			},
			get: (key, opts) => targetStore.get(key, opts),
			getToFile: (key, dest, opts) => targetStore.getToFile(key, dest, opts),
			head: (key, opts) => targetStore.head(key, opts),
			touch: (key, opts) => targetStore.touch(key, opts),
			list: (prefix, opts) => targetStore.list(prefix, opts),
			listPage: (prefix, opts) => targetStore.listPage(prefix, opts),
			deleteMany: (targets, opts) => targetStore.deleteMany(targets, opts),
			getHead: (c, opts) => targetStore.getHead(c, opts),
			compareAndSwapHead: async (c, headVal, opts) => {
				if (manifestTimeMs !== undefined && restampTrackers.length > 0) {
					await runBounded(
						restampTrackers,
						16,
						async (t): Promise<void> => {
							if (
								Number.isFinite(manifestTimeMs) &&
								t.stampMs !== undefined &&
								manifestTimeMs! - t.stampMs < halfGraceMs
							) {
								return;
							}
							const ok = await targetStore.touch(t.key, {
								expectedSha256: t.sha256,
								signal: options.signal,
							});
							if (!ok) {
								throw new SnapshotError({
									code: "base-unavailable",
									message: `Fork target object "${t.key}" disappeared before head publish; fork aborted safely.`,
									retryable: true,
								});
							}
						},
						options.signal,
					);
				}
				headSwapSent = true;
				return targetStore.compareAndSwapHead(c, headVal, opts);
			},
			close: () => targetStore.close(),
		};

		try {
			await publishSnapshot(guardedTargetStore, {
				snapshotId: forkedSnapshotId,
				blobs: blobsToPublish,
				manifestBytes: forkedManifestBytes,
				chain: {
					chainId: targetChain,
					writerId: defaultWriterId(),
					baseFingerprint: sourceManifest.base.rawSha256,
					expectedHeadGeneration: 0,
					updatedAt: createdAt,
				},
				signal: options.signal,
			});
		} catch (publishErr) {
			const code = toSnapshotError(publishErr).code;
			if (!headSwapSent || code === "chain-conflict" || DEFINITE_REFUSAL_CODES.has(code)) throw publishErr;
			throw unconfirmedHeadUpdateError(publishErr, targetChain, 1, cwd);
		}

		// The new chain is published now: a restore into the folder that then fails names it, so the caller learns the
		// chain it made and can restore it there later, never takes it for a fork that made nothing.
		let restored: SnapshotRestoreReport | undefined;
		if (options.cwd !== undefined || options.into !== undefined) {
			restored = await restoreSnapshotInternal({
				cwd: options.cwd ?? cwd,
				into: options.into,
				chain: targetChain,
				imagePath: options.imagePath,
				expect: options.expect,
				verifyBase: options.verifyBase,
				...withForkSettings(options, { on: true, storage: targetConfig.storage }),
				mountController: options.mountController,
				agentDir: options.agentDir,
				env: options.env,
				onProgress: options.onProgress,
				signal: options.signal,
			}).catch((error: unknown): never => {
				if (options.signal?.aborted) throw error;
				const failure = toSnapshotError(error);
				const folder = resolve(options.into ?? options.cwd ?? cwd);
				throw new SnapshotError({
					code: failure.code,
					...(failure.conflict !== undefined ? { conflict: failure.conflict } : {}),
					...(failure.headGeneration !== undefined ? { headGeneration: failure.headGeneration } : {}),
					...(failure.expectedGeneration !== undefined ? { expectedGeneration: failure.expectedGeneration } : {}),
					...(failure.headUpdatedAt !== undefined ? { headUpdatedAt: failure.headUpdatedAt } : {}),
					...(failure.helperCode !== undefined ? { helperCode: failure.helperCode } : {}),
					message:
						`Forked chain ${forkedFrom.chain} generation ${forkedFrom.generation} to the new chain ${targetChain} ` +
						`(${forkedSnapshotId}), but its files couldn't be put in ${folder}: ${failureText(failure)} Fix that, then run ` +
						`\`atomic snapshots restore --snapshots --chain ${quoteShellWord(targetChain)} --into ${quoteShellWord(folder)}` +
						`${options.imagePath !== undefined ? ` --image ${quoteShellWord(resolve(options.imagePath))}` : ""}` +
						`${options.verifyBase === true ? " --verify-base" : ""}\`.`,
					retryable: failure.retryable,
					cause: error,
				});
			});
		}

		return {
			chain: targetChain,
			generation: 1,
			snapshotId: forkedSnapshotId,
			baseId: sourceManifest.base.baseId,
			forkedFrom,
			...(restored ? { restored } : {}),
			ms: Math.round(performance.now() - started),
		};
	} finally {
		// Windows refuses to remove a file another program still holds, such as an antivirus scan of a download that
		// just finished: retry for about a second and a half before giving up.
		if (tempDir) await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
		await targetStore.close().catch(() => {});
		if (!sameStore) await sourceStore.close().catch(() => {});
	}
}

/** A verified private copy of one stored generation's disk image, made without touching any mounted worktree. */
export interface StagedGenerationImage {
	readonly imagePath: string;
	readonly format: WorktreeImageFormat;
	readonly generation: number;
	readonly snapshotId: string;
}

/** The history record and manifest of generation `generation` of `chain`; `generation-not-found` when there is none. */
async function findStoredGeneration(
	store: Awaited<ReturnType<typeof openSnapshotObjectStore>>,
	chain: string,
	generation: number,
	signal: AbortSignal | undefined,
) {
	const headState = await store.getHead(chain, { signal });
	if (!headState) {
		throw new SnapshotError({
			code: "generation-not-found",
			message: `Chain "${chain}" has no saved versions in snapshot storage.`,
			retryable: false,
		});
	}
	assertValidChainHead(headState.head, chain);
	const headManifest = await loadImageManifest(
		store,
		headState.head.snapshotId,
		headState.head.manifestSha256,
		signal,
		{ chain, generation: headState.head.generation, isHead: true },
	);
	assertHeadMatchesManifest(chain, headState.head, headManifest);
	const history = extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256);
	const record = findGenerationRecord(history, { generation }, chain);
	const manifest =
		record.snapshotId === headManifest.snapshotId
			? headManifest
			: await loadImageManifest(store, record.snapshotId, record.manifestSha256, signal, {
					chain,
					generation: record.generation,
				});
	assertHistoryRecordMatchesManifest(chain, record, manifest);
	return { record, manifest };
}

/** Throws `generation-not-found` unless generation `generation` of `chain` is in snapshot storage. */
export async function assertGenerationStored(options: {
	readonly config: ResolvedSnapshotStorageConfig;
	readonly chain: string;
	readonly generation: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}): Promise<void> {
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(options.config, options.env));
	try {
		await findStoredGeneration(store, options.chain, options.generation, options.signal);
	} finally {
		await store.close().catch(() => {});
	}
}

/**
 * Downloads, checks and applies generation `generation` of `chain` into a new image inside `stagingDir` (which the
 * caller made private), with a disk identity of its own, so it can be attached read-only while the chain's worktree
 * stays mounted. Every chunk and the resulting image are checked against the stored checksums.
 */
export async function stageGenerationImage(options: {
	readonly config: ResolvedSnapshotStorageConfig;
	readonly chain: string;
	readonly generation: number;
	readonly stagingDir: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: SnapshotRestoreProgress) => void;
}): Promise<StagedGenerationImage> {
	const { config, chain, signal } = options;
	const localFormat = platformImageFormat();
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
	const baseStoreOpts = toOpenSnapshotBaseStoreOptions(config, options.env);
	const baseStore = baseStoreOpts ? await openSnapshotObjectStore(baseStoreOpts) : store;
	try {
		const { record, manifest } = await findStoredGeneration(store, chain, options.generation, signal);
		if (manifest.os !== process.platform || manifest.imageFormat !== localFormat) {
			throw new SnapshotError({
				code: "os-mismatch",
				message: `Version ${record.generation} was saved on ${manifest.os} (${manifest.imageFormat}) and can't be read on ${process.platform} (${localFormat}).`,
				retryable: false,
			});
		}
		// The version's image is its base with these diffs applied in order, as a restore rebuilds it.
		const layers = manifestLayers(manifest);
		const layersDiffBytes = layers.reduce((sum, layer) => sum + layer.diffDataBytes, 0);
		const layersStoredBytes = layers.reduce((sum, layer) => sum + layer.storedBytes, 0);
		if (layersDiffBytes > config.maxDiffBytes || layersStoredBytes > config.maxDiffBytes) {
			throw new SnapshotError({
				code: "image-too-large",
				message: `Version ${record.generation} needs ${layersDiffBytes} diff bytes (${layersStoredBytes} stored), more than snapshots.maxDiffBytes (${config.maxDiffBytes}) allows. Raise snapshots.maxDiffBytes to restore it.`,
				retryable: false,
			});
		}
		await assertImageHostRoom(options.stagingDir, manifest.imageBytes);
		const ensuredBase = await ensureLocalBaseImage(
			baseStore,
			{ ...manifest.base, imageFormat: manifest.imageFormat },
			{ baseCacheDir: config.baseCacheDir, onProgress: options.onProgress, signal },
		);
		// Every layer is fetched and checked before any is applied, all of them in one pool, as a restore does.
		const layerBdiffPaths = layers.map((_, index) => join(options.stagingDir, `layer-${index + 1}.bdiff`));
		await reassembleBdiffsFromChunks(store, {
			bdiffs: layers.map((layer, index) => ({
				targetSize: layer.imageBytes,
				baseSize: index === 0 ? manifest.base.imageBytes : layers[index - 1]!.imageBytes,
				chunkSizeBytes: layer.chunkSizeBytes,
				chunks: layer.chunks,
				outBdiffPath: layerBdiffPaths[index]!,
			})),
			maxDiffBytes: config.maxDiffBytes,
			concurrency: 16,
			signal,
		});
		const imagePath = join(options.stagingDir, `generation${imageExtensionForFormat(localFormat)}`);
		const applied = await applyLayersToStagedImage({
			baseFile: ensuredBase.filePath,
			layerBdiffPaths,
			stagedImagePath: imagePath,
			scratchDir: options.stagingDir,
			// The caller made the staging folder private to this account, so no one else can rename or link files in it.
			inPlace: true,
			verify: Boolean(manifest.diff.targetRawSha256),
			onLayerApplied: () => {},
			signal,
		});
		for (const path of layerBdiffPaths) await rm(path, { force: true });
		if (manifest.diff.targetRawSha256 && applied.targetSha256 !== manifest.diff.targetRawSha256) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Version ${record.generation}'s image doesn't match its stored checksum (expected ${manifest.diff.targetRawSha256}, got ${applied.targetSha256 ?? "none"}).`,
				retryable: false,
			});
		}
		await chmod(imagePath, process.platform === "win32" ? 0o666 : 0o600);
		await assignWorktreeImageIdentity({ imagePath, format: localFormat });
		return { imagePath, format: localFormat, generation: record.generation, snapshotId: record.snapshotId };
	} finally {
		await store.close().catch(() => {});
		if (baseStore !== store) await baseStore.close().catch(() => {});
	}
}
