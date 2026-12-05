/**
 * Public TypeScript types, error class, and manifest v2 schema for blockdiff worktree snapshots.
 */

import type { BlockdiffActiveEngine, BlockdiffEngine } from "@bastani/atomic-natives";
import {
	isSnapshotConfigError,
	isSnapshotStoreError,
	type SnapshotCredential,
	type SnapshotCredentialProvider,
	type SnapshotSettingLayer,
	type SnapshotStorageKind,
} from "../snapshot-storage/index.js";

export type {
	BlockdiffActiveEngine,
	BlockdiffEngine,
	SnapshotCredential,
	SnapshotCredentialProvider,
	SnapshotStorageKind,
};

export type SnapshotSaveReason = "turn-end" | "release" | "manual";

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
	| "wrong-base"
	| "corrupt"
	| "busy"
	| "restore-incomplete"
	| "changed-during-save"
	| "not-a-repository"
	| "unborn-head"
	| "cross-os"
	| "io";

export type SnapshotChainConflictDetail = "head-missing" | "head-advanced";

export interface SnapshotErrorInit {
	readonly code: SnapshotErrorCode;
	readonly message: string;
	readonly retryable?: boolean;
	readonly conflict?: SnapshotChainConflictDetail;
	readonly cause?: unknown;
}

export class SnapshotError extends Error {
	readonly code: SnapshotErrorCode;
	readonly retryable: boolean;
	readonly conflict?: SnapshotChainConflictDetail;

	constructor(init: SnapshotErrorInit) {
		super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined);
		this.name = "SnapshotError";
		this.code = init.code;
		this.retryable = init.retryable ?? false;
		if (init.conflict !== undefined) {
			this.conflict = init.conflict;
		}
	}

	toJSON(): {
		readonly name: string;
		readonly code: SnapshotErrorCode;
		readonly message: string;
		readonly retryable: boolean;
		readonly conflict?: SnapshotChainConflictDetail;
	} {
		return {
			name: this.name,
			code: this.code,
			message: this.message,
			retryable: this.retryable,
			...(this.conflict !== undefined ? { conflict: this.conflict } : {}),
		};
	}
}

export function isSnapshotError(error: unknown): error is SnapshotError {
	return error instanceof SnapshotError;
}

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
		const codeMap: Record<string, SnapshotErrorCode> = {
			"credentials-missing": "credentials-missing",
			"credentials-invalid": "credentials-invalid",
			"credentials-expired": "credentials-expired",
			"access-denied": "access-denied",
			unreachable: "unreachable",
			throttled: "throttled",
			"chain-conflict": "chain-conflict",
			corrupt: "corrupt",
			"encryption-key-missing": "invalid-setting",
			"encryption-key-invalid": "invalid-setting",
			"invalid-key": "corrupt",
			"not-found": "corrupt",
			"precondition-failed": "chain-conflict",
			unsupported: "io",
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
		return new SnapshotError({ code: "io", message: error.message, retryable: false, cause: error });
	}
	return new SnapshotError({ code: "io", message: String(error), retryable: false, cause: error });
}

export interface SnapshotOmission {
	readonly reason: string;
	readonly path?: string;
	readonly bytes?: number;
	readonly commits?: number;
	readonly message?: string;
}

export type SnapshotNotPreservedKind =
	| "owner"
	| "acl"
	| "xattr"
	| "hard-link"
	| "fifo"
	| "socket"
	| "device"
	| "symlink"
	| "executable-bit";

export interface SnapshotNotPreserved {
	readonly kind: SnapshotNotPreservedKind;
	readonly path?: string;
	readonly target?: string;
}

export type SnapshotSaveReport =
	| {
			readonly saved: true;
			readonly partial: boolean;
			readonly snapshotId: string;
			readonly chain: string;
			readonly generation: number;
			readonly engine: BlockdiffActiveEngine;
			readonly uploadedBytes: number;
			readonly totalBytes: number;
			readonly unchanged: boolean;
			readonly omitted: readonly SnapshotOmission[];
			readonly notPreserved: readonly SnapshotNotPreserved[];
			readonly ms: number;
	  }
	| {
			readonly saved: false;
			readonly omitted: readonly SnapshotOmission[];
			readonly notPreserved?: readonly SnapshotNotPreserved[];
			readonly error?: SnapshotError;
			readonly ms: number;
	  };

export type SnapshotStateReport =
	| {
			readonly saved: true;
			readonly partial?: boolean;
			readonly snapshotId: string | null;
			readonly chain: string;
			readonly generation: number;
			readonly omitted?: readonly SnapshotOmission[];
	  }
	| {
			readonly saved: false;
			readonly snapshotId: string | null;
			readonly chain: string;
			readonly omitted: readonly SnapshotOmission[];
			/** First up to 32 changed repo-relative paths. */
			readonly changedPaths: readonly string[];
			/** Total count of changed paths (may exceed `changedPaths.length`). */
			readonly changedCount: number;
			readonly error?: SnapshotError;
	  };

export interface SnapshotRestoreProgress {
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
			readonly files: number;
			readonly bytes: number;
			readonly ms: number;
			readonly notPreserved: readonly SnapshotNotPreserved[];
			readonly omitted: readonly SnapshotOmission[];
	  }
	| {
			readonly status: "current";
			readonly snapshotId: string;
			readonly chain: string;
			readonly generation: number;
	  }
	| { readonly status: "none"; readonly chain?: string }
	| {
			readonly status: "kept";
			readonly snapshotId: string;
			readonly chain: string;
			readonly why: "own-work";
			readonly message: string;
	  }
	| {
			readonly status: "conversation-only";
			readonly why: "snapshots-off" | "older-format" | "no-storage" | "error";
			readonly message: string;
			readonly error?: SnapshotError;
	  };

export interface SnapshotStatusReport {
	readonly enabled: boolean;
	readonly source: SnapshotSettingLayer;
	readonly storage?: string;
	readonly storageType?: SnapshotStorageKind;
	readonly storageSource?: SnapshotSettingLayer;
	readonly chain?: string;
	readonly chainSource?: SnapshotSettingLayer;
	readonly engine: BlockdiffEngine;
	readonly engineSource?: SnapshotSettingLayer;
	readonly availableEngine?: BlockdiffActiveEngine;
	readonly fsType?: string;
	readonly includeUntracked?: boolean;
	readonly includeIgnored?: boolean;
	readonly maxFileBytes?: number;
	readonly maxFileBytesSource?: SnapshotSettingLayer;
	readonly maxSnapshotBytes?: number;
	readonly maxSnapshotBytesSource?: SnapshotSettingLayer;
	readonly credential?: {
		readonly type: string;
		readonly expiresAt?: string;
		readonly source: "file" | "sdk" | "rpc";
	};
	readonly last?: {
		readonly snapshotId: string;
		readonly savedAt: string;
		readonly generation: number;
		readonly engine?: BlockdiffActiveEngine;
		readonly omitted?: readonly SnapshotOmission[];
	};
	readonly configError?: {
		readonly code: SnapshotErrorCode;
		readonly message: string;
	};
}

export interface SnapshotSdkOptions {
	readonly enabled?: boolean;
	readonly storage?: string;
	readonly engine?: BlockdiffEngine;
	readonly chain?: string;
	readonly includeUntracked?: boolean;
	readonly includeIgnored?: boolean;
	readonly maxFileBytes?: number;
	readonly maxSnapshotBytes?: number;
	readonly exclude?: readonly string[];
	readonly baseFrom?: readonly string[];
	readonly cacheDir?: string;
	readonly cacheMaxBytes?: number;
	readonly credentialFile?: string;
	readonly credential?: SnapshotCredential | SnapshotCredentialProvider;
}

export interface SaveSnapshotOptions {
	readonly cwd: string;
	readonly chain?: string;
	readonly newChain?: boolean;
	readonly reason?: SnapshotSaveReason;
	readonly snapshots?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

export interface RestoreSnapshotOptions {
	readonly cwd: string;
	readonly chain?: string;
	readonly into?: string;
	readonly snapshots?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly hadLegacySnapshots?: boolean;
	readonly legacySnapshotsAlreadyRemoved?: boolean;
	readonly onProgress?: (progress: SnapshotRestoreProgress) => void;
	readonly signal?: AbortSignal;
}

export interface SnapshotStateOptions {
	readonly cwd: string;
	readonly chain?: string;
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

export interface AgentSessionSnapshotsHandle {
	save(options?: {
		readonly reason?: SnapshotSaveReason;
		readonly stopBackgroundWork?: boolean;
		readonly newChain?: boolean;
		readonly signal?: AbortSignal;
	}): Promise<SnapshotSaveReport>;
	status(): Promise<SnapshotStatusReport>;
	state(options?: { readonly signal?: AbortSignal }): Promise<SnapshotStateReport>;
}

export interface AgentSessionCloseOptions {
	readonly snapshots?: "save" | "skip";
	readonly signal?: AbortSignal;
}

export interface BlockdiffManifestFileEntry {
	readonly path: string;
	/** `"bdiff"` when stored as a Cognition BDIFFv1 file; `"raw"` for small/empty raw blobs. */
	readonly encoding: "bdiff" | "raw";
	/** Content-addressed object key `data/sha256/<2>/<64>` for the stored `.bdiff` or raw blob. */
	readonly dataKey: string;
	/** Lowercase hex SHA-256 of the stored object bytes. */
	readonly dataSha256: string;
	/** Byte length of the stored object. */
	readonly dataSize: number;
	/** Lowercase hex SHA-256 of the reconstructed target file bytes. */
	readonly targetSha256: string;
	/** Exact byte length of the target file. */
	readonly targetSize: number;
	/** Raw `git cat-file blob` OID in `HEAD` when diffed against a tracked base file. */
	readonly baseBlobOid?: string;
	/** Lowercase hex SHA-256 of the raw base blob bytes (verified before `blockdiffApply`). */
	readonly baseSha256?: string;
	/** Exact byte length of the raw base blob. */
	readonly baseSize: number;
	/** Unix file mode bits (`mode & 0o777`). */
	readonly mode: number;
	/** True when the file is executable (`(mode & 0o111) !== 0`). */
	readonly executable: boolean;
}

export interface BlockdiffManifestSymlinkEntry {
	readonly path: string;
	readonly target: string;
}

export interface BlockdiffManifestBundleRef {
	readonly dataKey: string;
	readonly dataSha256: string;
	readonly dataSize: number;
	/** Optional published boundary commit OID this delta bundle builds on top of. */
	readonly baseCommit?: string;
}

export interface BlockdiffSnapshotManifestV2 {
	readonly version: 2;
	readonly snapshotId: string;
	readonly createdAt: string;
	readonly os: NodeJS.Platform;
	readonly head: string;
	readonly tree: string;
	readonly branch: string | null;
	/** Optional remote-confirmed ref (e.g. `refs/tags/v12.6.3`) that advertises `head` or `bundle.baseCommit`. */
	readonly baseRef?: string;
	readonly remotes: readonly string[];
	readonly baseFingerprint: string;
	readonly engine: BlockdiffActiveEngine;
	readonly envHash: string;
	readonly treeDigest: string;
	readonly bundle?: BlockdiffManifestBundleRef;
	readonly files: readonly BlockdiffManifestFileEntry[];
	readonly deleted: readonly string[];
	readonly symlinks: readonly BlockdiffManifestSymlinkEntry[];
	readonly omitted?: readonly SnapshotOmission[];
	readonly notPreserved: readonly SnapshotNotPreserved[];
	/** Flat list of every `data/sha256/...` object key referenced by this manifest (for GC mark). */
	readonly blobs: readonly string[];
}

export const SNAPSHOT_POINTER_CUSTOM_TYPE = "atomic.snapshot";
export const LEGACY_SNAPSHOT_TOMBSTONE_TYPE = "atomic.snapshot.removed";
export const MAX_WIRE_OMISSIONS = 32;
export const MAX_WIRE_CHANGED_PATHS = 32;
