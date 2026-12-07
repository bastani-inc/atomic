/**
 * Public TypeScript types, error class, mount controller hook, and Manifest v3 schema for
 * Devin-model disk-image worktree snapshots on Cognition's `blockdiff`.
 */

import type { BlockdiffActiveEngine, BlockdiffEngine } from "@bastani/atomic-natives";
import type { SnapshotCallerSurface } from "../snapshot-storage/errors.js";
import {
	type AzureSnapshotStorageOptions,
	type GcsSnapshotStorageOptions,
	isSnapshotConfigError,
	isSnapshotStoreError,
	MAX_SNAPSHOT_CHUNK_SIZE_BYTES,
	type S3SnapshotStorageOptions,
	type SnapshotCredential,
	type SnapshotCredentialProvider,
	type SnapshotEncryptionOptions,
	type SnapshotRemovedSettingNotice,
	type SnapshotSettingLayer,
	type SnapshotStorageKind,
	type SnapshotStorageTuning,
	type SnapshotStoreErrorCode,
} from "../snapshot-storage/index.js";
import type { RestoreFilesProgress, RestoreFilesReport } from "./restore-files.js";

export type {
	BlockdiffActiveEngine,
	BlockdiffEngine,
	SnapshotCredential,
	SnapshotCredentialProvider,
	SnapshotStorageKind,
};

export type SnapshotSaveReason = "turn-end" | "release" | "manual";
export type WorktreeImageFormat = "xfs-raw" | "vhdx-ntfs" | "apfs-sparseimage";
export type SnapshotCompressionMode = "zstd" | "none";
export type SnapshotBlobEncoding = "bdiff" | "bdiff+zstd";

export type SnapshotErrorCode =
	| "snapshots-off"
	| "no-storage"
	| "bad-storage-url"
	| "credential-in-config"
	| "invalid-setting"
	| "credentials-missing"
	| "credentials-invalid"
	| "credentials-expired"
	| "access-denied"
	| "unreachable"
	| "throttled"
	| "no-chain"
	| "chain-conflict"
	| "base-unavailable"
	| "generation-pruned"
	| "generation-not-found"
	| "generation-not-head"
	| "state-folder-not-private"
	| "wrong-base"
	| "os-mismatch"
	| "privileges"
	| "image-too-large"
	| "image-over-limit"
	| "not-mounted"
	| "corrupt"
	| "busy"
	| "restore-incomplete"
	| "changed-during-save"
	| "path-collision"
	| "mount-mismatch"
	| "no-quick-copy"
	| "target-not-empty"
	| "storage-not-found"
	| "request-rejected"
	| "no-space"
	| "missing-tool"
	| "secret-in-diff"
	| "memory-missing"
	| "aborted"
	| "io";

/** Storage problems that mean nothing can be saved until the storage settings change. */
export const UNUSABLE_STORAGE_ERROR_CODES: ReadonlySet<string> = new Set<SnapshotErrorCode>([
	"no-storage",
	"bad-storage-url",
	"credentials-missing",
	"credentials-invalid",
	"credentials-expired",
	"access-denied",
	"storage-not-found",
	"request-rejected",
]);

export type SnapshotChainConflictDetail = "head-missing" | "head-advanced";

export interface SnapshotErrorInit {
	readonly code: SnapshotErrorCode;
	readonly message: string;
	readonly retryable?: boolean;
	readonly conflict?: SnapshotChainConflictDetail;
	/** Remote chain head generation observed on `chain-conflict` (`head-advanced`). */
	readonly headGeneration?: number;
	/** Local expected generation that collided on `chain-conflict` (`head-advanced`). */
	readonly expectedGeneration?: number;
	/** Remote chain head timestamp observed on `chain-conflict`. */
	readonly headUpdatedAt?: string;
	/** The mount helper's own refusal code, when the helper refused (see {@link SnapshotError.helperCode}). */
	readonly helperCode?: string;
	readonly cause?: unknown;
}

export class SnapshotError extends Error {
	readonly code: SnapshotErrorCode;
	readonly retryable: boolean;
	readonly conflict?: SnapshotChainConflictDetail;
	readonly headGeneration?: number;
	readonly expectedGeneration?: number;
	readonly headUpdatedAt?: string;
	/**
	 * When the mount helper refused the request, the code it answered with, exactly as it sent it: lowercase letters,
	 * digits and dashes, at most 64. `code` maps the known ones onto Atomic's own codes and the rest onto `"io"`;
	 * `helperCode` keeps the helper's code either way. It's absent when the error didn't come from a helper's refusal, or
	 * the helper sent no code or one of another form.
	 *
	 * @example
	 * ```typescript
	 * const report = await saveSnapshot({ cwd: "/srv/pool/slots/planner-1.root" });
	 * if (!report.saved && report.error.helperCode === "save-too-large") {
	 *   // report.error.code is "io": the helper's own code says which refusal it was.
	 * }
	 * ```
	 */
	readonly helperCode?: string;

	constructor(init: SnapshotErrorInit) {
		super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined);
		this.name = "SnapshotError";
		this.code = init.code;
		this.retryable = init.retryable ?? false;
		if (init.conflict !== undefined) {
			this.conflict = init.conflict;
		}
		if (init.headGeneration !== undefined) {
			this.headGeneration = init.headGeneration;
		}
		if (init.expectedGeneration !== undefined) {
			this.expectedGeneration = init.expectedGeneration;
		}
		if (init.headUpdatedAt !== undefined) {
			this.headUpdatedAt = init.headUpdatedAt;
		}
		if (init.helperCode !== undefined) {
			this.helperCode = init.helperCode;
		}
	}

	toJSON(): {
		readonly name: string;
		readonly code: SnapshotErrorCode;
		readonly message: string;
		readonly retryable: boolean;
		readonly conflict?: SnapshotChainConflictDetail;
		readonly headGeneration?: number;
		readonly expectedGeneration?: number;
		readonly headUpdatedAt?: string;
		readonly helperCode?: string;
	} {
		return {
			name: this.name,
			code: this.code,
			message: this.message,
			retryable: this.retryable,
			...(this.conflict !== undefined ? { conflict: this.conflict } : {}),
			...(this.headGeneration !== undefined ? { headGeneration: this.headGeneration } : {}),
			...(this.expectedGeneration !== undefined ? { expectedGeneration: this.expectedGeneration } : {}),
			...(this.headUpdatedAt !== undefined ? { headUpdatedAt: this.headUpdatedAt } : {}),
			...(this.helperCode !== undefined ? { helperCode: this.helperCode } : {}),
		};
	}
}

export function isSnapshotError(error: unknown): error is SnapshotError {
	return error instanceof SnapshotError;
}

/** What to say when Atomic can't write a snapshot folder: which folder, why, and the two ways to fix it. */
export function cannotWriteMessage(path: unknown, reason: string): string {
	const where = typeof path === "string" && path !== "" ? path : "a snapshot folder";
	return (
		`Atomic can't write to ${where}: ${reason}. Make that folder writable, or choose a folder you own: ` +
		"for snapshot storage set snapshots.storage (for example `atomic snapshots on --storage file://$HOME/atomic-snapshots`), " +
		"and for worktree images set snapshots.imageDir."
	);
}

/**
 * Storage operations that only read. A precondition that fails during one means the object changed while it was read
 * (a save elsewhere re-stamped it, for example), not that another machine moved a chain's head.
 */
const STORE_READ_OPERATIONS: ReadonlySet<string> = new Set(["head", "get", "getToFile", "list"]);

/** Converts storage, config, native blockdiff, or OS errors into the unified `SnapshotError` contract. */
export function toSnapshotError(error: unknown): SnapshotError {
	if (error instanceof SnapshotError) return error;
	if (isSnapshotConfigError(error)) {
		return new SnapshotError({
			code: error.code,
			message: error.message,
			retryable: false,
			cause: error,
		});
	}
	if (isSnapshotStoreError(error)) {
		if (error.code === "precondition-failed" && STORE_READ_OPERATIONS.has(error.operation ?? "")) {
			return new SnapshotError({
				code: "io",
				message:
					`${error.key === undefined ? "An object" : `"${error.key}"`} in snapshot storage changed while Atomic was ` +
					"reading it, so the read stopped. Run the command again.",
				retryable: true,
				cause: error,
			});
		}
		const codeMap: Partial<Record<SnapshotStoreErrorCode, SnapshotErrorCode>> = {
			"credentials-missing": "credentials-missing",
			"credentials-invalid": "credentials-invalid",
			"credentials-expired": "credentials-expired",
			"access-denied": "access-denied",
			unreachable: "unreachable",
			throttled: "throttled",
			"chain-conflict": "chain-conflict",
			corrupt: "corrupt",
			"invalid-setting": "invalid-setting",
			"size-limit-exceeded": "image-too-large",
			"invalid-key": "corrupt",
			"not-found": "corrupt",
			"precondition-failed": "chain-conflict",
			"storage-not-found": "storage-not-found",
			"no-space": "no-space",
			"request-rejected": "request-rejected",
		};
		const mappedCode = codeMap[error.code] ?? "io";
		return new SnapshotError({
			code: mappedCode,
			message: error.message,
			retryable: error.retryable,
			...(mappedCode === "chain-conflict" ? { conflict: "head-advanced" as const } : {}),
			cause: error,
		});
	}
	if (error instanceof Error && error.name === "AbortError") {
		return new SnapshotError({
			code: "aborted",
			message: "The snapshot operation was stopped before it finished.",
			retryable: true,
			cause: error,
		});
	}
	if (error instanceof Error) {
		const nativeCode =
			"code" in error && typeof (error as Error & { code?: unknown }).code === "string"
				? (error as Error & { code: string }).code
				: undefined;
		if (nativeCode === "BASE_SIZE_MISMATCH" || nativeCode === "BASE_HASH_MISMATCH") {
			return new SnapshotError({ code: "wrong-base", message: error.message, retryable: false, cause: error });
		}
		if (nativeCode === "CORRUPT") {
			return new SnapshotError({ code: "corrupt", message: error.message, retryable: false, cause: error });
		}
		if (nativeCode === "ENOSPC" || nativeCode === "EDQUOT") {
			const path = (error as Error & { path?: unknown }).path;
			return new SnapshotError({
				code: "no-space",
				message:
					`There's no space left on the disk that holds ${typeof path === "string" ? `"${path}"` : "a file Atomic was writing"} ` +
					`(${nativeCode}), so nothing was saved. Free space on that disk and try again.`,
				retryable: false,
				cause: error,
			});
		}
		if (nativeCode === "EACCES" || nativeCode === "EPERM" || nativeCode === "EROFS") {
			return new SnapshotError({
				code: "access-denied",
				message: cannotWriteMessage(
					(error as Error & { path?: unknown }).path,
					nativeCode === "EROFS" ? "the file system is read-only" : "permission denied",
				),
				retryable: false,
				cause: error,
			});
		}
		return new SnapshotError({ code: "io", message: error.message, retryable: false, cause: error });
	}
	return new SnapshotError({ code: "io", message: String(error), retryable: false, cause: error });
}

export interface SnapshotOmission {
	readonly reason: string;
	readonly path?: string;
	readonly bytes?: number;
	readonly message?: string;
}

/**
 * What a save found written into the worktree's folder while it had the image detached (macOS, Windows, and Linux
 * without a quick copy): mounting the image again would have hidden it. None of it is put into the worktree, so saves
 * don't include it until it is moved there.
 */
export interface SnapshotWrittenWhileDetached {
	/**
	 * The new folder next to the worktree, only this user's, that keeps what was taken out, and those entries' paths in
	 * it. When the save looked more than once, each look has its own numbered subfolder (`1/notes.md`, `2/notes.md`).
	 */
	readonly keptIn?: { readonly folder: string; readonly entries: readonly string[] };
	/**
	 * Entries that couldn't be taken out of the folder under the mount (`folder`, the worktree's folder): the mount
	 * hides them until the worktree is unmounted. A copy of each one Atomic could read is in `keptIn`.
	 */
	readonly leftUnderMount?: { readonly folder: string; readonly entries: readonly string[] };
	/**
	 * Set on Linux when the save couldn't check the folder under the mount (`folder`, the worktree's folder) for what
	 * was written just before the image was mounted again, and why: what landed there then may be hidden by the mount.
	 */
	readonly unchecked?: { readonly folder: string; readonly reason: string };
}

export interface SnapshotNotPreserved {
	readonly kind: string;
	readonly path?: string;
	readonly target?: string;
}

/** The worktree a {@link SnapshotMountController} call acts on: its disk image and the folder it is mounted at. */
export interface SnapshotMountContext {
	/** The worktree's disk image file. */
	readonly imagePath: string;
	/** The worktree folder, where the image's file system is mounted. */
	readonly mountPoint: string;
	/** The image's format: `xfs-raw` on Linux, `vhdx-ntfs` on Windows, `apfs-sparseimage` on macOS. */
	readonly format: WorktreeImageFormat;
	/**
	 * The snapshot chain the image belongs to, when the caller knows it. Before attaching a detached image, the built-in
	 * Windows controller gives it this chain's disk identity if it carries another one (a worktree forked into a new
	 * chain). A mount helper keeps it with an attach made against a record.
	 */
	readonly chain?: string;
	/** Optional opaque host expectation payload (e.g. signed expected digest) passed straight through to attach/mount. */
	readonly expect?: unknown;
	/**
	 * Detach even when programs are using the worktree (macOS and Windows). Those programs lose their open files and
	 * fail their writes; without it, a detach refuses with `busy` and names them.
	 */
	readonly force?: boolean;
	/**
	 * Processes that may keep the worktree busy without stopping a detach (macOS and Windows): when every program the
	 * system names as using the worktree is one of these, the built-in controllers detach it as with `force`. The save
	 * that ends a session passes Atomic's own process and the shells that started it, which only have their current
	 * folder there. Any other program still makes the detach refuse with `busy`. Windows gives the ID of a process that has
	 * exited to later processes, so the built-in Windows controller counts a process other than Atomic's own only while
	 * it is one of the processes that started Atomic, read again when the detach is refused, and started when Windows
	 * says the process using the worktree did.
	 */
	readonly forceWhenOnlyHeldBy?: readonly number[];
	/**
	 * The generation whose bytes `expect` vouches for. A mount helper's `attach` carries it next to the record; for a
	 * checkpoint it is the generation the save publishes.
	 */
	readonly generation?: number;
	/** Aborted when the Atomic command or session that made the call is stopped. */
	readonly signal?: AbortSignal;
}

/** What a detach reports besides success. */
export interface SnapshotDetachOutcome {
	/** Programs that were using the worktree when `force` detached it anyway; they lost their open files. */
	readonly forcedWhileInUse?: readonly string[];
}

/** What Atomic passes to {@link SnapshotMountController.checkpoint} for the copy a save reads. */
export interface SnapshotCheckpointContext extends SnapshotMountContext {
	/** The chain the save writes. */
	readonly chain: string;
	/**
	 * The generation the save publishes from this copy. A save that finds nothing changed publishes none and keeps the
	 * existing generation, unless the copy carries an `attestation`.
	 */
	readonly generation: number;
	/** Atomic's ID of the base the chain's generations apply onto. */
	readonly baseId: string;
	/**
	 * The chain the worktree holds, when the save writes another (`fork --new-chain`): a restore of it into the folder
	 * mounts the image again, while the new chain has no generation until the save succeeds.
	 */
	readonly restoreChain?: string;
	/** The host's ID for the turn this save records; a mount helper signs it into the checkpoint's attestation. */
	readonly turn?: string;
	/** The base ID the host's mount helper knows the image's base by, when it differs from Atomic's `baseId`. */
	readonly helperBaseId?: string;
}

/**
 * The read-only copy a {@link SnapshotMountController.checkpoint} made. Give `fd` or `clonePath`: Atomic reads the copy
 * through `fd` when it is set, and through `clonePath` otherwise.
 */
export interface SnapshotCheckpointResult {
	/** A read-only file descriptor of the copy, such as one a privileged helper sent over a Unix socket (`SCM_RIGHTS`). */
	readonly fd?: number;
	/** The copy's path, for a controller that can't hand over a descriptor (as on Windows). Nothing may write to it. */
	readonly clonePath?: string;
	/** Anything the controller needs to delete the copy; Atomic passes it back to `release` unchanged. */
	readonly handle?: unknown;
	/** Optional opaque host attestation stored verbatim in the manifest and returned in save reports. */
	readonly attestation?: unknown;
}

/**
 * Mounts, detaches, and copies worktree disk images for Atomic, in place of its built-in OS controller (Linux `mount`
 * and `fsfreeze`, Windows `diskpart` and `Mount-DiskImage`, macOS `hdiutil`). A host that runs Atomic without the
 * privileges those need passes one in-process as `snapshots.mountController`, or runs a privileged service as
 * `snapshots.mountHelper`.
 *
 * `mount` and `unmount` are required; every other member is optional. With `checkpoint`, saves take a point-in-time copy
 * without pausing writes across diffing or uploads, and turn-end saves can run. A controller that detaches the worktree
 * to save it should also implement `isMounted`, which Atomic calls before and after the detach.
 */
export interface SnapshotMountController {
	/**
	 * Attaches `imagePath` and mounts its file system at `mountPoint`. With `expect`, check it first (for example, a
	 * record your host signed for `generation`) and throw to refuse the attach.
	 */
	mount(context: SnapshotMountContext): Promise<void>;
	/**
	 * Unmounts `mountPoint` and detaches `imagePath`. When programs still use the worktree and `force` isn't set, throw
	 * rather than cut them off; when `force` cut programs off, return their names as `forcedWhileInUse`.
	 */
	// biome-ignore lint/suspicious/noConfusingVoidType: a host controller's unmount may return nothing
	unmount(context: SnapshotMountContext): Promise<void | SnapshotDetachOutcome>;
	/**
	 * Pauses writes to the mounted file system, copies `imagePath` to a read-only copy, resumes writes, and returns the
	 * copy. Keep the pause to the copy itself: Atomic diffs and uploads from the copy after this returns.
	 */
	checkpoint?(context: SnapshotCheckpointContext): Promise<SnapshotCheckpointResult>;
	/**
	 * Deletes a copy `checkpoint` returned, once Atomic has read it, and closes its `fd`. Atomic ignores a rejection of the
	 * promise it returns. Without `release`, Atomic closes `fd` itself and leaves the copy where it is.
	 */
	release?(options: { readonly fd?: number; readonly handle?: unknown; readonly signal?: AbortSignal }): Promise<void>;
	/**
	 * Pauses writes to the file system mounted at `mountPoint`. A save calls `freeze` and `thaw` only when this controller
	 * has no `checkpoint`: with one, every save goes through `checkpoint`. It pauses only around a copy of `imagePath`,
	 * never while it diffs or uploads; where the image folder can't make a reflink copy, turn-end saves stay off.
	 */
	freeze?(context: SnapshotMountContext): Promise<void>;
	/** Resumes writes that `freeze` paused. */
	thaw?(context: SnapshotMountContext): Promise<void>;
	/**
	 * Creates an image of `sizeBytes` bytes at `imagePath` that holds an empty file system of `format`. Preparing a base
	 * without a source image needs it; without it, that fails with `io`.
	 */
	createImage?(options: {
		readonly imagePath: string;
		readonly sizeBytes: number;
		readonly format: WorktreeImageFormat;
		readonly signal?: AbortSignal;
	}): Promise<void>;
	/**
	 * Whether a file system is mounted at `mountPoint`. A save calls it before and after it detaches the worktree.
	 * Answer `false` only when you checked and nothing is mounted there, or the folder doesn't exist (Atomic calls it for
	 * a worktree folder before `initSnapshotWorktree` creates it); throw when you can't tell.
	 * `expectedImagePath` is the image Atomic expects there, when it knows; the built-in controllers answer for any image.
	 */
	isMounted?(mountPoint: string, expectedImagePath?: string): Promise<boolean>;
	/**
	 * The image (or device) mounted at `mountPoint`, or `undefined` when nothing is. Atomic uses it to tell which image a
	 * folder shows: a restore refuses to hide another image there, and when a session ends, the shutdown hooks of
	 * extensions the person added run only if the folder shows the worktree's image. It doesn't replace `isMounted` for
	 * a save's detach checks.
	 */
	mountedImagePath?(mountPoint: string): Promise<string | undefined>;
	/**
	 * The devices `imagePath` is attached as, whether or not a folder shows its volume: loop devices on Linux
	 * (`/dev/loop5`), whole-disk devices on macOS (`/dev/disk5`), and the image itself on Windows. Empty when it isn't
	 * attached; throws when that can't be read. The mount check asks it before removing its test image, so an image a
	 * failed mount left attached isn't deleted from under it.
	 */
	attachedDevices?(imagePath: string): Promise<readonly string[]>;
	/**
	 * Checks the file system in an image copy that nothing writes (`path`, or the read-only `fd` from `checkpoint`)
	 * before a save publishes it, and throws to refuse the save. `imagePath` is the live image the copy was taken from.
	 */
	checkImage?(options: {
		readonly path?: string;
		readonly fd?: number;
		readonly imagePath: string;
		readonly format: WorktreeImageFormat;
		readonly signal?: AbortSignal;
	}): Promise<void>;
	/**
	 * Makes `mountPoint` ready to mount at: creates the folder, and removes what an earlier attach left there after a
	 * crash or power cut (a mount point whose volume is gone). Without it, Atomic creates the folder itself.
	 */
	prepareMountPoint?(mountPoint: string): Promise<void>;
	/**
	 * Checks that the folder shows the volume of `imagePath`, or no volume. Throws `mount-mismatch` when it shows
	 * another disk image's volume, so a save never stores the wrong image.
	 */
	verifyMountIdentity?(context: SnapshotMountContext): Promise<void>;
	/**
	 * Experimental. A digest of every byte of the image this controller owns at `imagePath`, as it is now, from a
	 * collision-resistant hash such as SHA-256, so two images get the same digest only when they hold the same bytes.
	 * Atomic replaces or deletes an image whose digest still matches the one it recorded, so a value that different
	 * contents can share (a size, a time, a sample of blocks) can lose unsaved changes. Atomic never parses it and
	 * compares two values this controller returned for the same image as exact strings: keep one algorithm and one
	 * encoding. Return `undefined` unless the digest is of exactly that image, detached, with nothing writing to it while
	 * you read it: for example, while it is attached. A digest you keep must be dropped once the image is attached again.
	 * Atomic records one right after it detached or placed the image, and compares it with a new one before it replaces
	 * or deletes that image.
	 * Without one, an existing image counts as possibly changed, and a restore or rollback over it refuses unless forced.
	 */
	imageDigest?(context: {
		readonly imagePath: string;
		readonly mountPoint: string;
		readonly signal?: AbortSignal;
	}): Promise<string | undefined>;
}

/** Content-addressed prepared repository base metadata stored at `bases/<baseId>.json`. */
export interface BlockdiffImageBaseRef {
	readonly version: 1;
	readonly baseId: string;
	readonly os: NodeJS.Platform;
	readonly arch: string;
	readonly imageFormat: WorktreeImageFormat;
	readonly imageBytes: number;
	readonly rawSha256: string;
	/**
	 * SHA-256's running state after every whole GiB of the image before its end (19 states for a 20 GiB image), as 64
	 * lowercase hex characters each. They let a machine check `rawSha256` on several threads at once; a wrong state
	 * makes that check fail, so they are never trusted. Bases prepared without them are checked in one pass.
	 */
	readonly rawSha256SegmentStates?: readonly string[];
	readonly compactKey: string;
	readonly compactSha256: string;
	readonly compactBytes: number;
	readonly compactEncoding: SnapshotBlobEncoding;
	readonly compactRawSha256: string;
	readonly compactRawBytes: number;
	readonly envHash: string;
	readonly repoUrl?: string;
	readonly head?: string;
	readonly blueprintHash?: string;
	readonly createdAt: string;
}

export interface BlockdiffChunkRange {
	readonly offset: number;
	readonly length: number;
}

export interface BlockdiffManifestChunk {
	/** Logical alignment bucket index (`Math.floor(ranges[0].offset / chunkSizeBytes)`). */
	readonly bucket: number;
	/** Sorted, non-overlapping ranges contained in this chunk. */
	readonly ranges: readonly BlockdiffChunkRange[];
	/** Content-addressed storage key `data/sha256/<2>/<dataSha256>`. */
	readonly dataKey: string;
	/** SHA-256 of the stored chunk bytes (compressed if `encoding === "zstd"`). */
	readonly dataSha256: string;
	/** Byte length of the stored chunk object. */
	readonly dataBytes: number;
	/** Per-chunk compression (`"zstd"` or `"none"`). */
	readonly encoding: SnapshotCompressionMode;
	/** SHA-256 of the uncompressed concatenated range bytes for this chunk. */
	readonly rawSha256: string;
	/** Exact uncompressed byte length (`sum(r.length for r in ranges)`). */
	readonly rawBytes: number;
}

export interface SnapshotGenerationRecord {
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestKey: string;
	readonly manifestSha256: string;
	readonly baseId: string;
	readonly dataBytes: number;
	readonly diffDataBytes: number;
	readonly createdAt: string;
	readonly attestation?: unknown;
	readonly rolledBackFromGeneration?: number;
	readonly forkedFrom?: {
		readonly chain: string;
		readonly generation: number;
		readonly snapshotId: string;
	};
}

/** Read-only summary of a chain's current store head, including its opaque manifest attestation. */
export interface SnapshotHeadSummary {
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestSha256: string;
	readonly baseId: string;
	readonly updatedAt: string;
	readonly attestation?: unknown;
}

/**
 * Manifest v3 stored at `manifests/<snapshotId>.json` for a chunked disk-image `.bdiff` snapshot.
 *
 * Stable read-only top-level host fields: `version`, `chain`, `snapshotId`, `generation`, `baseId`,
 * `createdAt`, `os`, `arch`, `imageFormat`, and opaque `attestation`.
 */
export interface BlockdiffImageManifestV3 {
	readonly version: 3;
	readonly chain?: string;
	readonly snapshotId: string;
	readonly generation: number;
	readonly baseId: string;
	readonly createdAt: string;
	readonly os: NodeJS.Platform;
	readonly arch: string;
	readonly imageFormat: WorktreeImageFormat;
	readonly imageBytes: number;
	/**
	 * Optional opaque host attestation returned by `mountController.checkpoint`, stored verbatim. Atomic reads from it
	 * only a mount helper's sleep checkpoint's `terminal` mark and memory file lengths.
	 */
	readonly attestation?: unknown;
	readonly base: {
		readonly baseId: string;
		readonly rawSha256: string;
		/** The base's recorded SHA-256 segment states, copied from its record when it has them. */
		readonly rawSha256SegmentStates?: readonly string[];
		readonly imageBytes: number;
		readonly compactKey: string;
		readonly compactSha256: string;
		readonly compactBytes: number;
		readonly compactEncoding: SnapshotBlobEncoding;
		readonly compactRawSha256: string;
		readonly compactRawBytes: number;
		readonly envHash: string;
		readonly repoUrl?: string;
		readonly head?: string;
		readonly blueprintHash?: string;
	};
	readonly diff: {
		readonly chunkSizeBytes: number;
		readonly chunks: readonly BlockdiffManifestChunk[];
		readonly rangeCount: number;
		readonly diffDataBytes: number;
		readonly storedBytes: number;
		readonly rawBdiffSha256: string;
		/** Optional full SHA-256 of the quiesced target image (populated when `verifyTarget: true`). */
		readonly targetRawSha256?: string;
	};
	readonly engine: BlockdiffActiveEngine;
	readonly rolledBackFromGeneration?: number;
	readonly forkedFrom?: {
		readonly chain: string;
		readonly generation: number;
		readonly snapshotId: string;
	};
	/** Chronological history of prior generations on this chain (all retained unless `snapshots.keepGenerations` is set). */
	readonly history?: readonly SnapshotGenerationRecord[];
	/** Every referenced `data/sha256/...` object key (`[base.compactKey, ...chunks.map(c => c.dataKey)]`) for GC mark. */
	readonly blobs: readonly string[];
	/**
	 * The memory image a host saved with this generation (`host save --sleep`), stored under `memory/<snapshotId>/`
	 * and encrypted under the key `keyId` names. Never in `blobs`: collection neither keeps nor deletes it.
	 */
	readonly memory?: { readonly snapshotId: string; readonly keyId: string };
}

/**
 * One `.bdiff` of a stacked image: the diff one save made of its image against the image the layers before it rebuild
 * (the base for the first layer). Its chunks reassemble one upstream-readable `BDIFFv1` file, as a v3 `diff` does.
 */
export interface BlockdiffManifestLayer {
	/**
	 * The generation whose save wrote this layer, on the chain that wrote it. With `snapshotId`, it labels the layer for
	 * `against` links and for people reading the manifest; a fork carries its source chain's labels. Readers never look
	 * stored bytes up by it: a layer's bytes are its chunks, checked against their digests.
	 */
	readonly generation: number;
	/** That generation's snapshot; distinct across one manifest's layers. */
	readonly snapshotId: string;
	/** The image this layer applies to: the base, or the image the layer before it rebuilds. */
	readonly against: "base" | { readonly generation: number; readonly snapshotId: string };
	readonly chunkSizeBytes: number;
	readonly chunks: readonly BlockdiffManifestChunk[];
	readonly rangeCount: number;
	readonly diffDataBytes: number;
	readonly storedBytes: number;
	readonly rawBdiffSha256: string;
	/** Size of the image after this layer is applied. */
	readonly imageBytes: number;
	/** Optional full SHA-256 of the image after this layer is applied. */
	readonly targetRawSha256?: string;
}

/**
 * A generation whose image is its base with two or more layers applied in order, oldest first. `diff` is the last
 * layer. A generation saved as one diff against its base is written as v3, so builds that read only v3 still read it.
 */
export interface BlockdiffImageManifestV4 extends Omit<BlockdiffImageManifestV3, "version"> {
	readonly version: 4;
	readonly layers: readonly BlockdiffManifestLayer[];
}

/** Most layers one generation's image may stack on its base; a save past it writes one diff against the base instead. */
export const MAX_STACK_LAYERS = 16;

/** Most bytes of a stored manifest a reader accepts, a bound on what it buffers into memory. */
export const MAX_MANIFEST_JSON_BYTES = 16 * 1024 * 1024;

/**
 * Most bytes of JSON a save writes as one manifest: what every reader accepts, less room for what storing it adds (the
 * framing of client-side encryption), so no reader ever refuses a head a save published.
 */
export const MAX_MANIFEST_WRITE_BYTES = MAX_MANIFEST_JSON_BYTES - 64 * 1024;

/**
 * Most layers a save stacks before it writes one diff against the base again; builds read up to MAX_STACK_LAYERS, so
 * this can rise to it without breaking older readers. 4 while a wake applies each layer after the first through a copy
 * of the whole image it rebuilt so far, which makes a wake's apply grow with the square of the depth on XFS (1.0,
 * 3.9, 13.6 and 36 s at depths 1, 2, 4 and 8).
 */
export const MAX_STACK_LAYERS_WRITTEN = 4;

/**
 * Chunk size of a stacked save's own layer when its writes are scattered: the largest a reader accepts. A wake requests
 * every chunk of every layer, and scattered writes touch nearly every bucket of the image, so 8 MiB buckets made such a
 * layer thousands of small requests. A layer of dense writes, and one diff against the base, keep
 * snapshots.chunkSizeBytes.
 */
export const LAYER_CHUNK_SIZE_BYTES = MAX_SNAPSHOT_CHUNK_SIZE_BYTES;

/**
 * The share of each snapshots.chunkSizeBytes bucket it touches a layer may fill, on average, and still count as
 * scattered (see LAYER_CHUNK_SIZE_BYTES): an eighth, 1 MiB of the default 8 MiB bucket.
 */
export const SCATTERED_LAYER_BUCKET_FILL = 1 / 8;

/**
 * How many times the bytes of one diff against the base a generation's layers may hold; a save past it writes one diff
 * against the base instead. Each save rewrites some blocks a lower layer already holds (file system metadata at
 * least), so a stack always holds a little more than one diff: on XFS, a save that writes one small file adds a 61 KB
 * layer to a 5.29 MB one while one diff grows by 4 KB. Past this bound a restore would download too much for what the
 * image holds.
 */
export const MAX_STACK_BYTES_PER_FULL_DIFF = 2;

/** Free space on the disk that holds a worktree image, and the space the image may still take there. */
export interface SnapshotImageDiskSpace {
	/** The folder measured: the nearest existing folder at or above the image's folder. */
	readonly dir: string;
	readonly freeBytes: number;
	/** What the image can still take as it fills (its full size less what it already holds), plus 1 GiB spare. */
	readonly neededBytes: number;
	/**
	 * When the image folder's file system is itself a file on another disk (a loop device, as for an XFS `reflink=1`
	 * folder kept in a file) and that disk is the shorter of room: that file. `dir` is then the folder holding it.
	 */
	readonly loopFile?: string;
}

/** A memory image a host save uploaded or a host restore wrote. `keyId` names its key, never the key's bytes. */
export interface SnapshotMemoryImageReport {
	readonly snapshotId: string;
	readonly keyId: string;
	readonly storedBytes: number;
	readonly files: readonly { readonly name: string; readonly bytes: number }[];
}

export type SnapshotSaveReport =
	| {
			readonly saved: true;
			readonly partial: false;
			readonly snapshotId: string;
			readonly chain: string;
			readonly generation: number;
			readonly baseId: string;
			readonly engine: BlockdiffActiveEngine;
			/** Present when capture fell back from a faster engine (for example `metadata-only` -> `content`). */
			readonly fallbackReason?: string;
			readonly compression: SnapshotCompressionMode;
			readonly diffDataBytes: number;
			readonly uploadedBytes: number;
			readonly totalBytes: number;
			readonly unchanged: boolean;
			/** Opaque host attestation recorded with this generation when supplied by the mount helper. */
			readonly attestation?: unknown;
			/** The memory image saved with this generation (`host save --sleep`). */
			readonly memory?: SnapshotMemoryImageReport;
			readonly omitted: readonly SnapshotOmission[];
			readonly notPreserved: readonly SnapshotNotPreserved[];
			/**
			 * Programs that were using the worktree when `force` detached it to save (macOS and Windows); they lost
			 * their open files. Absent when nothing was using it.
			 */
			readonly forcedWhileInUse?: readonly string[];
			/**
			 * Present when the disk holding the worktree image has less free space than the image may still take:
			 * when that disk fills, the worktree's writes fail and Atomic stops saving it.
			 */
			readonly lowDiskSpace?: SnapshotImageDiskSpace;
			/**
			 * Present when Atomic kept no copy of this save to diff the next save against, because the disk under the
			 * worktree's image folder didn't have room for it on top of what the image may still take (`neededBytes`): the next
			 * save stores the whole worktree again as a diff against the base. `copyBytes` is the room keeping the copy
			 * needed: the size of a new copy, or, for the copy kept since the last save, the bytes this save changed. Only
			 * where the image folder can't clone files.
			 */
			readonly noRoomForSaveCopy?: SnapshotImageDiskSpace & { readonly copyBytes: number };
			/**
			 * Present when something was written into the worktree's folder while this save had the image detached.
			 * Mounting the image again would have hidden it, so it was kept in a new folder next to the worktree (or,
			 * when it couldn't be taken out, is named as hidden under the mount); saves don't include it.
			 */
			readonly writtenWhileDetached?: SnapshotWrittenWhileDetached;
			/**
			 * Present on Windows, once, when Windows wouldn't make the worktree's folder refuse new files while the image
			 * is detached, with why. Saves still keep beside the worktree what is written there meanwhile.
			 */
			readonly unprotectedFolder?: { readonly folder: string; readonly reason: string };
			readonly ms: number;
	  }
	| {
			readonly saved: false;
			readonly omitted: readonly SnapshotOmission[];
			readonly notPreserved?: readonly SnapshotNotPreserved[];
			readonly error: SnapshotError;
			readonly ms: number;
	  };

export type SnapshotHeadReport =
	| {
			readonly saved: true;
			readonly snapshotId: string | null;
			readonly chain: string;
			readonly generation: number;
			readonly baseId?: string;
			readonly head?: SnapshotHeadSummary;
	  }
	| {
			readonly saved: false;
			readonly snapshotId: string | null;
			readonly chain: string;
			readonly baseId?: string;
			readonly head?: SnapshotHeadSummary;
			readonly omitted: readonly SnapshotOmission[];
			readonly changedPaths: readonly string[];
			readonly changedCount: number;
			readonly error?: SnapshotError;
	  };

export type SnapshotRestorePhase = "base-download" | "diff-download" | "apply" | "mount";

export interface SnapshotRestoreProgress {
	readonly phase: SnapshotRestorePhase;
	readonly bytesDone: number;
	readonly bytesTotal: number;
	readonly filesDone: number;
	readonly filesTotal: number;
}

export type SnapshotRestoreReport =
	| {
			readonly status: "restored";
			readonly snapshotId: string;
			readonly chain: string;
			readonly generation: number;
			readonly baseId: string;
			readonly imagePath: string;
			readonly bytes: number;
			readonly usedReflink: boolean;
			readonly baseCacheHit: boolean;
			readonly files: number;
			readonly ms: number;
			/** Set when restoring an explicit older generation skipped a newer store head (contains the skipped head generation). */
			readonly skippedUnacknowledged?: number;
			readonly omitted: readonly SnapshotOmission[];
			readonly notPreserved: readonly SnapshotNotPreserved[];
			/** A host restore with `--attach-disk`: what the mount helper answered when it attached the disk. */
			readonly attachedDisk?: { readonly resumesFromMemory: boolean };
			/** The memory image written with this restore (`host restore --memory-into`). */
			readonly memory?: SnapshotMemoryImageReport;
	  }
	| {
			readonly status: "current";
			readonly snapshotId: string;
			readonly chain: string;
			readonly generation: number;
			readonly baseId: string;
			/**
			 * Set when the worktree's own image wasn't mounted at its folder and the restore mounted it again, keeping the
			 * changes made since that generation (`unsavedChanges`).
			 */
			readonly mountedAgain?: { readonly unsavedChanges: boolean };
			/** A host restore with `--attach-disk`: what the mount helper answered when it attached the disk. */
			readonly attachedDisk?: { readonly resumesFromMemory: boolean };
			/** The memory image written with this restore (`host restore --memory-into`). */
			readonly memory?: SnapshotMemoryImageReport;
	  }
	| {
			readonly status: "none";
			readonly chain?: string;
			/** The snapshot storage that has no snapshots of `chain`. */
			readonly storage?: string;
	  }
	| {
			readonly status: "conversation-only";
			readonly why: "snapshots-off" | "older-format" | "no-storage" | "os-mismatch" | "kept" | "error";
			readonly message: string;
			readonly error?: SnapshotError;
	  };

export interface SnapshotStatusReport {
	/**
	 * Whether snapshots are turned on, as the highest layer that says so asks: RPC or SDK `on`, `--snapshots`,
	 * `ATOMIC_SNAPSHOTS`, or `snapshots.on` in settings.json.
	 */
	readonly on: boolean;
	/**
	 * True only when snapshots are turned on AND snapshot storage is valid: snapshots are being saved. When `on` is true
	 * and `active` is false, nothing is saved and `configError` says why.
	 */
	readonly active: boolean;
	/** The layer `on` came from. */
	readonly source: SnapshotSettingLayer;
	readonly storage?: string;
	readonly storageType?: SnapshotStorageKind;
	readonly storageSource?: SnapshotSettingLayer;
	readonly baseStorage?: string;
	readonly baseStorageType?: SnapshotStorageKind;
	readonly baseStorageSource?: SnapshotSettingLayer;
	readonly chain?: string;
	readonly chainSource?: SnapshotSettingLayer;
	readonly availableEngine?: BlockdiffActiveEngine;
	readonly fsType?: string;
	readonly imageFormat: WorktreeImageFormat;
	readonly imageSizeBytes?: number;
	readonly imageSizeBytesSource?: SnapshotSettingLayer;
	readonly maxDiffBytes?: number;
	readonly maxDiffBytesSource?: SnapshotSettingLayer;
	readonly chunkSizeBytes?: number;
	readonly chunkSizeBytesSource?: SnapshotSettingLayer;
	readonly compression?: SnapshotCompressionMode;
	readonly compressionSource?: SnapshotSettingLayer;
	readonly keepGenerations?: number;
	readonly keepGenerationsSource?: SnapshotSettingLayer;
	readonly baseCacheDir?: string;
	readonly imageDir?: string;
	readonly mountHelper?: string;
	readonly turnEndSupported: boolean;
	readonly turnEndNote?: string;
	/**
	 * Whether the folder that holds worktree images can make quick copies: reflink copies on Linux, clones on macOS.
	 * Absent when it doesn't matter: on Windows, or with a mount helper or a mount controller that copies the image
	 * itself.
	 */
	readonly quickCopy?: boolean;
	/** When `quickCopy` is false: what that costs and how to fix it, in one line. */
	readonly quickCopyNote?: string;
	/** Present when this worktree's local marker is behind the remote store head. */
	readonly behind?: {
		readonly localGeneration: number;
		readonly headGeneration: number;
		readonly headSnapshotId: string;
		readonly headUpdatedAt: string;
	};
	/** Plain notices for any removed pre-0.11 snapshot or resume settings present in settings files. */
	readonly removedSettings?: readonly SnapshotRemovedSettingNotice[];
	readonly credential?: {
		readonly type: string;
		readonly expiresAt?: string;
		readonly source: "file" | "sdk" | "rpc";
	};
	readonly last?: {
		readonly snapshotId: string;
		readonly savedAt: string;
		readonly generation: number;
		readonly baseId?: string;
		readonly engine?: BlockdiffActiveEngine;
	};
	/** Why snapshots are not active although turned on, why the storage URL is invalid, or which setting does not resolve. */
	readonly configError?: {
		readonly code: SnapshotErrorCode;
		readonly message: string;
	};
	/**
	 * Set when the folder holds a worktree image from another image folder than `imageDir`, as after
	 * `snapshots.imageDir` changed: Atomic doesn't save that worktree until it is set up under `imageDir` again.
	 */
	readonly imageInOtherFolder?: {
		readonly imagePath: string;
		/** The image folder that holds it. */
		readonly imageDir: string;
		/** The chain its marker there names, when the marker can be read. */
		readonly chain?: string;
		/** What to do about it, as the CLI prints it. */
		readonly message: string;
	};
	/**
	 * Set when the folder is a worktree set up here whose image isn't mounted there, as after a save that released it or
	 * was stopped while the image was detached: its files, unsaved changes included, are in the image, and a restore into
	 * the folder mounts it again.
	 */
	readonly notMounted?: {
		readonly imagePath: string;
		readonly chain: string;
		/** What happened and the command that mounts it again, as the CLI prints it. */
		readonly message: string;
	};
}

export interface SnapshotSdkOptions {
	/** Turn worktree snapshots on (or off) for this session or call. */
	readonly on?: boolean;
	readonly storage?: string;
	readonly baseStorage?: string;
	readonly chain?: string;
	readonly imageSizeBytes?: number;
	readonly maxDiffBytes?: number;
	readonly chunkSizeBytes?: number;
	readonly compression?: SnapshotCompressionMode;
	readonly keepGenerations?: number;
	readonly baseCacheDir?: string;
	readonly imageDir?: string;
	readonly mountHelper?: string;
	/** The mount helper's images folder; with a mount helper, an image must be `<mountHelperImageDir>/<imageId>.img`. */
	readonly mountHelperImageDir?: string;
	/** The mount helper's slots folder; with a mount helper, a worktree mounts at `<mountHelperSlotDir>/<slot>.root`. */
	readonly mountHelperSlotDir?: string;
	readonly cacheDir?: string;
	readonly cacheMaxBytes?: number;
	readonly credentialFile?: string;
	readonly credential?: SnapshotCredential | SnapshotCredentialProvider;
	readonly baseCredentialFile?: string;
	readonly baseCredential?: SnapshotCredential | SnapshotCredentialProvider;
	/** Client-side encryption of stored snapshot data, with the key given as bytes, a key file or the environment. */
	readonly encryption?: SnapshotEncryptionOptions;
	/**
	 * Client-side encryption of the base store (`baseStorage`) with a key of its own, as bytes or a key file; without
	 * it the base store uses `encryption`. Not read from settings files or the environment.
	 */
	readonly baseEncryption?: SnapshotEncryptionOptions;
	readonly azure?: AzureSnapshotStorageOptions;
	readonly s3?: S3SnapshotStorageOptions;
	readonly gcs?: GcsSnapshotStorageOptions;
	readonly tuning?: Partial<SnapshotStorageTuning>;
	/**
	 * Your own mount controller: Atomic makes its mount calls through it instead of `mountHelper` or the built-in one.
	 * Leave `mountHelper` and its folder settings unset when your host mounts in-process: with them set, Atomic still
	 * names a worktree in the helper's slots folder by its slot.
	 */
	readonly mountController?: SnapshotMountController;
}

export interface SaveSnapshotOptions {
	readonly cwd: string;
	/** The chain to use; takes precedence over `snapshots.chain`. */
	readonly chain?: string;
	readonly newChain?: boolean;
	/**
	 * Store everything that changed since the base, not only what changed since the last save: one diff against the base,
	 * which starts the chain's stack of layers over, even when nothing changed since a stacked save, so cleanup can then
	 * drop the older generations whose layers hold data deleted since. It erases nothing itself. It stores the image as
	 * it is: a deleted file's blocks are still in it until the file system trims its free space (`fstrim` on Linux), and
	 * other kept generations and chains keep their own copies.
	 */
	readonly full?: boolean;
	readonly reason?: SnapshotSaveReason;
	/** Pre-mounted / host-managed mode: explicit backing image path. */
	readonly imagePath?: string;
	/** Pre-mounted / host-managed mode: explicit local base image path. */
	readonly baseImagePath?: string;
	/** Explicit prepared base id when moving a worktree onto a rebuilt base or on first save. */
	readonly baseId?: string;
	/**
	 * Keep the worktree mounted after `save` (defaults to true for turn-end/manual, false for release). A release save
	 * that keeps it mounted may detach it to save it where no quick copy is possible, and mounts it again before it
	 * uploads.
	 */
	readonly keepMounted?: boolean;
	/** Optional: hash the entire quiesced target image and store `diff.targetRawSha256` in the manifest. */
	readonly verifyTarget?: boolean;
	/**
	 * Save even when programs are using the worktree (macOS and Windows, where a save detaches the image). Those
	 * programs lose their open files and fail their writes; without it, the save refuses with `busy` and names them.
	 */
	readonly force?: boolean;
	/**
	 * The host's ID for the turn this save records. A mount helper's `checkpoint` signs it into the attestation, so
	 * each turn's save has its own signed generation.
	 */
	readonly turn?: string;
	/** The ID the host's mount helper knows the worktree's base by, sent in its `checkpoint` instead of Atomic's base ID. */
	readonly helperBaseId?: string;
	readonly snapshots?: SnapshotSdkOptions;
	/** The mount hook to use; takes precedence over `snapshots.mountController`. */
	readonly mountController?: SnapshotMountController;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
	/**
	 * A file listing values that must never be uploaded: JSON `{"values": ["..."]}`. On Linux and macOS it must be a
	 * regular file with mode 0600, owned by the caller, and not a link; on Windows only that it is a regular file is
	 * checked. Before any upload, the save reads every changed range of the image (widened so a value crossing a range
	 * edge is found) and refuses with `secret-in-diff` when a value appears in UTF-8, UTF-16LE or UTF-16BE, as hex, or
	 * as base64 or base64url of any of those three. A file that can't be read or checked, or a value shorter than 8
	 * bytes in any of those forms, refuses with `invalid-setting`. No value is ever printed.
	 */
	readonly scanSecretsFile?: string;
	/** Called once the point-in-time copy the save reads from exists, before the diff and before any upload. */
	readonly onEvent?: (event: SnapshotSaveEvent) => void;
	/**
	 * The store head generation the caller expects (0 for no head). Any other head refuses with `chain-conflict`
	 * before the checkpoint, so the save publishes `headMustBe + 1` or nothing.
	 */
	readonly headMustBe?: number;
}

/** Progress a save reports to its caller while it runs. */
export interface SnapshotSaveEvent {
	readonly type: "checkpoint-captured";
	/** The generation this save will publish. */
	readonly generation: number;
	/** The host attestation the mount helper returned with the checkpoint, when it returned one. */
	readonly attestation?: unknown;
}

export interface RestoreSnapshotOptions {
	readonly cwd: string;
	/** The chain to use; takes precedence over `snapshots.chain`. */
	readonly chain?: string;
	/** Optional earlier generation number (or snapshotId) to roll back to — publishes a new head at `head + 1`. */
	readonly generation?: number;
	readonly snapshotId?: string;
	readonly into?: string;
	/** Pre-mounted / host-managed mode: explicit target image path to materialize into. */
	readonly imagePath?: string;
	/** Opaque host expectation payload passed straight through to `mount` / helper `attach`. */
	readonly expect?: unknown;
	/** Re-hash the cached base image before applying instead of trusting its read-only stat stamp. */
	readonly verifyBase?: boolean;
	/** Allow replacing an existing local image that has unsaved edits or belongs to an unowned target. */
	readonly force?: boolean;
	readonly snapshots?: SnapshotSdkOptions;
	/** The mount hook to use; takes precedence over `snapshots.mountController`. */
	readonly mountController?: SnapshotMountController;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly onProgress?: (progress: SnapshotRestoreProgress) => void;
	readonly signal?: AbortSignal;
	/**
	 * The store head generation the caller expects (0 for no head). Any other head refuses with `chain-conflict`
	 * (`head-advanced`, `headGeneration` = the observed head) before anything is mounted or written.
	 */
	readonly headMustBe?: number;
	/**
	 * With `headMustBe`, allows restoring an older generation while a newer head is unacknowledged: its content is
	 * published as the next generation (`rolledBackFromGeneration` names it) and the report carries
	 * `skippedUnacknowledged`. Without this, restoring an older generation under `headMustBe` refuses.
	 */
	readonly skipUnacknowledged?: boolean;
	/** The generation the mount helper's signed record names; a restore of any other generation refuses. */
	readonly expectGeneration?: number;
	/**
	 * The base the host expects the generation to be built on; any other base refuses with `wrong-base` before
	 * anything is downloaded, mounted or written.
	 */
	readonly expectBase?: ExpectedSnapshotBase;
}

export interface ListSnapshotsOptions {
	readonly cwd?: string;
	/** The chain to use; takes precedence over `snapshots.chain`. */
	readonly chain?: string;
	readonly snapshots?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

/**
 * The generation a rollback goes to: exactly one of `generation` or `snapshotId`, as a fork names its source. Both or
 * neither, or a value of the wrong type, is refused with `invalid-setting` before anything else runs.
 */
export type SnapshotRollbackTarget =
	| {
			/** The generation on the chain to roll back (or forward) to. */
			readonly generation: number;
			readonly snapshotId?: never;
	  }
	| {
			/** The snapshot ID on the chain to roll back (or forward) to. */
			readonly snapshotId: string;
			readonly generation?: never;
	  };

export type RollbackSnapshotOptions = RollbackSnapshotBaseOptions & SnapshotRollbackTarget;

/** The options of {@link RollbackSnapshotOptions} other than its target. */
export interface RollbackSnapshotBaseOptions {
	readonly cwd: string;
	/** The chain to use; takes precedence over `snapshots.chain`. */
	readonly chain?: string;
	readonly into?: string;
	readonly imagePath?: string;
	readonly expect?: unknown;
	readonly verifyBase?: boolean;
	/** Allow replacing an existing local image that has unsaved edits. */
	readonly force?: boolean;
	readonly snapshots?: SnapshotSdkOptions;
	/** The mount hook to use; takes precedence over `snapshots.mountController`. */
	readonly mountController?: SnapshotMountController;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly onProgress?: (progress: SnapshotRestoreProgress) => void;
	readonly signal?: AbortSignal;
	/** As for restore: the store head generation the caller expects; any other head refuses before anything changes. */
	readonly headMustBe?: number;
	/** As for restore: the generation the mount helper's signed record names. */
	readonly expectGeneration?: number;
	/** As for restore: the base the host expects the generation to be built on. */
	readonly expectBase?: ExpectedSnapshotBase;
}

export interface ForkSnapshotOptions {
	/** Source chain to fork from (omit together with `newChain: true` to fork this worktree's current local state). */
	readonly fromChain?: string;
	readonly generation?: number;
	readonly snapshotId?: string;
	/** Save this worktree's current local image state as generation 1 of a brand-new chain (`atomic snapshots fork --new-chain`). */
	readonly newChain?: boolean;
	/** Optional source storage/credentials when forking across storage prefixes (e.g., two prefix-scoped SAS tokens). */
	readonly fromSnapshots?: SnapshotSdkOptions;
	/** Target chain id (optional: mints a random `chain-<16-hex>` chain id when omitted). */
	readonly chain?: string;
	/** Optional local worktree directory to materialize and mount the forked chain into (or read from when `newChain: true`). */
	readonly cwd?: string;
	readonly into?: string;
	readonly imagePath?: string;
	readonly baseImagePath?: string;
	readonly expect?: unknown;
	readonly verifyBase?: boolean;
	readonly snapshots?: SnapshotSdkOptions;
	/** The mount hook to use; takes precedence over `snapshots.mountController`. */
	readonly mountController?: SnapshotMountController;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly onProgress?: (progress: SnapshotRestoreProgress) => void;
	readonly signal?: AbortSignal;
}

export interface ForkSnapshotReport {
	readonly chain: string;
	readonly generation: 1;
	readonly snapshotId: string;
	readonly baseId: string;
	readonly forkedFrom: {
		readonly chain: string;
		readonly generation: number;
		readonly snapshotId: string;
	};
	readonly restored?: SnapshotRestoreReport;
	readonly ms: number;
}

export interface SnapshotHeadOptions {
	readonly cwd: string;
	/** The chain to use; takes precedence over `snapshots.chain`. */
	readonly chain?: string;
	readonly imagePath?: string;
	readonly snapshots?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

export interface SnapshotStatusOptions {
	readonly cwd?: string;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly snapshots?: SnapshotSdkOptions;
}

/** A step of `prepareSnapshotBase`, in the order they run. */
export type SnapshotBasePhase =
	| "copying-image"
	| "creating-image"
	| "checking-out"
	| "running-setup"
	| "reusing"
	| "hashing"
	| "packing"
	| "uploading"
	| "caching";

/** Reported to `PrepareSnapshotBaseOptions.onProgress` as each step of preparing a base starts. */
export interface SnapshotBaseProgress {
	readonly phase: SnapshotBasePhase;
	/** The image size for `creating-image`, and the size of the packed base for `uploading`. */
	readonly bytes?: number;
	/** The base being reused, for `reusing`. */
	readonly baseId?: string;
}

/**
 * A prepared base, as `prepareSnapshotBase` and `initSnapshotWorktree` report it: what identifies the base and its image. Pass `baseId` to
 * `initSnapshotWorktree`, and `baseId` with `rawSha256` as `expectBase` to check a host gets exactly this base.
 */
export interface SnapshotBaseSummary {
	readonly baseId: string;
	readonly os: NodeJS.Platform;
	readonly arch: string;
	readonly imageFormat: WorktreeImageFormat;
	/** The size of the base's disk image, in bytes. */
	readonly imageBytes: number;
	/** SHA-256 of the whole disk image, as 64 lowercase hex characters. */
	readonly rawSha256: string;
	/** The `repoUrl` the base was prepared with, when one was given (with `sourceImagePath`, nothing is cloned from it). */
	readonly repoUrl?: string;
	/** The commit the base records, when it records one. */
	readonly commit?: string;
	/** When the base was prepared, as an ISO 8601 timestamp. */
	readonly createdAt: string;
}

/** The summary of a stored base record: the fields of {@link SnapshotBaseSummary}, nothing about how it is stored. */
export function snapshotBaseSummary(base: BlockdiffImageBaseRef): SnapshotBaseSummary {
	return {
		baseId: base.baseId,
		os: base.os,
		arch: base.arch,
		imageFormat: base.imageFormat,
		imageBytes: base.imageBytes,
		rawSha256: base.rawSha256,
		...(base.repoUrl !== undefined ? { repoUrl: base.repoUrl } : {}),
		...(base.head !== undefined ? { commit: base.head } : {}),
		createdAt: base.createdAt,
	};
}

/** What `prepareSnapshotBase` prepared. */
export interface PrepareSnapshotBaseResult {
	readonly base: SnapshotBaseSummary;
	/** The base image in this machine's base cache. */
	readonly localBasePath: string;
	/**
	 * True when the base already existed in storage and was returned unchanged: it was prepared before from the same
	 * repository commit and branch, image size, environment, OS and architecture, or from an identical image.
	 */
	readonly reused: boolean;
	/**
	 * With `rebuild`: the base the source's record named before this create's record took its place. Absent when another
	 * create changed the record meanwhile, since that record stays. Worktrees made from the replaced base keep using it.
	 */
	readonly replacedBaseId?: string;
}

/** {@link PrepareSnapshotBaseResult} with the whole stored base record, for the CLI and Atomic's own callers. */
export interface PreparedSnapshotBase extends Omit<PrepareSnapshotBaseResult, "base"> {
	readonly base: BlockdiffImageBaseRef;
}

export interface PrepareSnapshotBaseOptions {
	/** Repository URL or local Git directory to clone into the fresh base image (optional if `setup` populates the image). */
	readonly repoUrl?: string;
	/** Branch, tag or commit to check out inside the prepared base image; without it, the repository's default branch. */
	readonly ref?: string;
	/** Optional callback invoked while the fresh base image is mounted at `mountPoint` (e.g. run blueprint/install). */
	readonly setup?: (mountPoint: string) => Promise<void> | void;
	/** Optional pre-existing local image file to package and upload as a base without creating/mounting a new one. */
	readonly sourceImagePath?: string;
	/** Optional explicit environment/toolchain hash recorded in the base manifest. */
	readonly envHash?: string;
	/** Optional blueprint digest recorded in the base manifest. */
	readonly blueprintHash?: string;
	/**
	 * Don't reuse a base made before from the same repository source (for example to get a base in the current image
	 * format): build a new one and record it for the source, so later creates return it, unless another create records
	 * a base for the source meanwhile, whose record then stays. The earlier base stays
	 * stored for the worktrees made from it. Only a base looked up by its source can be rebuilt: one made from
	 * `repoUrl`, without `sourceImagePath`, and with a `blueprintHash` when `setup` runs; anything else refuses with
	 * `invalid-setting`.
	 */
	readonly rebuild?: boolean;
	readonly imageSizeBytes?: number;
	readonly snapshots?: SnapshotSdkOptions;
	readonly mountController?: SnapshotMountController;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	/** Called as each step starts, so a caller can show progress; preparing a base can take minutes. */
	readonly onProgress?: (progress: SnapshotBaseProgress) => void;
	readonly signal?: AbortSignal;
}

export interface EnsureSnapshotBaseOptions {
	readonly baseId: string;
	readonly verifyBase?: boolean;
	readonly snapshots?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly onProgress?: (progress: SnapshotRestoreProgress) => void;
	readonly signal?: AbortSignal;
}

/** The base a host expects: the content-derived base ID and the evidence it recorded when the base was published. */
export interface ExpectedSnapshotBase {
	readonly baseId: string;
	readonly rawSha256: string;
	readonly compactSha256?: string;
}

export interface InitSnapshotWorktreeOptions {
	readonly cwd: string;
	readonly baseId: string;
	/** The chain to use; takes precedence over `snapshots.chain`. */
	readonly chain?: string;
	readonly imagePath?: string;
	readonly force?: boolean;
	readonly snapshots?: SnapshotSdkOptions;
	/** The mount hook to use; takes precedence over `snapshots.mountController`. */
	readonly mountController?: SnapshotMountController;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly onProgress?: (progress: SnapshotRestoreProgress) => void;
	readonly signal?: AbortSignal;
	/** Opaque host expectation passed to `mount` / the helper's `attach` (with a mount helper: the signed JSON record). */
	readonly expect?: unknown;
	/** 0 requires that the chain has no head in storage yet; a live head refuses before the image is created. */
	readonly headMustBe?: number;
	/** The generation the mount helper's signed record names; init attaches generation 0, so only 0 is accepted. */
	readonly expectGeneration?: number;
	/** The base the host expects; any other base record refuses with `wrong-base` before the image is made. */
	readonly expectBase?: ExpectedSnapshotBase;
}

export interface AgentSessionSnapshotsHandle {
	save(options?: {
		readonly reason?: SnapshotSaveReason;
		readonly stopBackgroundWork?: boolean;
		readonly newChain?: boolean;
		/** Store everything that changed since the base (see `SaveSnapshotOptions.full`). */
		readonly full?: boolean;
		readonly signal?: AbortSignal;
	}): Promise<SnapshotSaveReport>;
	status(): Promise<SnapshotStatusReport>;
	head(options?: { readonly signal?: AbortSignal }): Promise<SnapshotHeadReport>;
	/**
	 * Restores an earlier saved version's files into this session's worktree, in place, while it stays mounted. Saves
	 * the current files first (refusing with that save's error when it fails), so they can be restored again later.
	 * Refuses with `busy`, naming them, while other programs use the worktree; programs that start using it meanwhile
	 * are named in `programs`, and paths they change in `differences`.
	 *
	 * @example
	 * const saved = await session.snapshots.savedFilesAt(entryId);
	 * if (saved && !saved.isCurrent) {
	 *   const report = await session.snapshots.restoreFiles({ generation: saved.generation });
	 *   console.log(`Restored version ${report.generation}; undo with version ${report.previousGeneration}`);
	 * }
	 */
	restoreFiles(options: {
		readonly generation: number;
		readonly signal?: AbortSignal;
		readonly onProgress?: (progress: RestoreFilesProgress) => void;
		/**
		 * @internal The surface that asked, when it isn't the SDK: the RPC host passes "rpc", so a refused save names the
		 * options an RPC client sends.
		 */
		readonly surface?: SnapshotCallerSurface;
	}): Promise<RestoreFilesReport>;
	/**
	 * Gets the saved version of the files at a conversation entry: the last version saved at or before the point a move
	 * to that entry lands on (for a user message, the point before it). `undefined` when nothing was saved by then in
	 * this worktree.
	 */
	savedFilesAt(entryId: string): Promise<SavedFilesAtEntry | undefined>;
}

/** The saved version of the files at a conversation entry. */
export interface SavedFilesAtEntry {
	readonly generation: number;
	readonly snapshotId: string;
	/** When that version was saved, as an ISO 8601 time. */
	readonly savedAt: string;
	/**
	 * True when the worktree's files were last saved as this version, so restoring it would change nothing but edits
	 * made since. False while a restore of files that stopped part way is unfinished, since the files are then partly
	 * from another version.
	 */
	readonly isCurrent: boolean;
}

export type { RestoreFilesPhase, RestoreFilesProgress, RestoreFilesReport } from "./restore-files.js";

export interface AgentSessionCloseOptions {
	readonly snapshots?: "save" | "skip";
	readonly signal?: AbortSignal;
}

export const SNAPSHOT_POINTER_CUSTOM_TYPE = "atomic.snapshot";

/**
 * The small record a session keeps for each saved generation (custom entry `atomic.snapshot`). It names where the
 * snapshot lives; the snapshot data itself stays in snapshot storage.
 */
export interface SessionSnapshotPointer {
	readonly version: 3;
	readonly snapshotId: string;
	readonly chain: string;
	readonly generation: number;
	readonly storageUrl: string;
	readonly manifestKey: string;
	readonly manifestSha256: string;
	readonly baseId: string;
	readonly baseRawSha256: string;
	readonly savedAt: string;
}
export { LEGACY_SNAPSHOT_TOMBSTONE_TYPE } from "./legacy-cleanup.js";
export const DEFAULT_WORKTREE_IMAGE_BYTES = 20 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_DIFF_BYTES = 4 * 1024 * 1024 * 1024;
export const MAX_WIRE_OMISSIONS = 32;
export const MAX_WIRE_CHANGED_PATHS = 32;

const SAFE_BASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export function assertValidBaseId(baseId: string): string {
	if (
		typeof baseId !== "string" ||
		baseId.length === 0 ||
		baseId === "." ||
		baseId === ".." ||
		baseId.includes("..") ||
		!SAFE_BASE_ID_PATTERN.test(baseId)
	) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Invalid snapshot base identifier "${String(baseId)}".`,
			retryable: false,
		});
	}
	return baseId;
}

export function baseMetadataObjectKey(baseId: string): string {
	return `bases/${assertValidBaseId(baseId)}.json`;
}
