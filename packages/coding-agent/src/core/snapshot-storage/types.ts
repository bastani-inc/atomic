/**
 * Public interfaces, key builders, credential contracts, and configuration types
 * for pluggable snapshot object storage.
 */

import { createHash } from "node:crypto";
import { SnapshotConfigError, type SnapshotConfigSource, SnapshotStoreError } from "./errors.js";

export type SnapshotStorageKind = "local" | "azure" | "s3" | "gcs";

export type SnapshotByteSource =
	| Uint8Array
	| { readonly filePath: string; readonly size: number }
	| { readonly stream: AsyncIterable<Uint8Array>; readonly size: number };

export interface SnapshotObjectMeta {
	readonly key: string;
	readonly size: number;
	readonly lastModified: Date;
	readonly etag?: string;
	readonly sha256?: string;
	readonly generation?: string;
	readonly metageneration?: string;
	/** Server clock reported by the storage response (HTTP Date header), when available. */
	readonly storeNow?: Date;
}

export interface SnapshotListPage {
	readonly objects: readonly SnapshotObjectMeta[];
	readonly nextCursor?: string;
	/** Server clock reported by the storage response (HTTP Date header), when available. */
	readonly storeNow?: Date;
}

export interface SnapshotPutIfAbsentOptions {
	/** Lowercase 64-hex SHA-256 of the content being stored. */
	readonly sha256: string;
	/** Exact byte length of the content being stored. */
	readonly size: number;
	readonly contentType?: string;
	readonly signal?: AbortSignal;
}

export interface SnapshotPutIfAbsentResult {
	readonly created: boolean;
	readonly bytes: number;
	readonly etag?: string;
	readonly generation?: string;
	readonly metageneration?: string;
	/** Object's own Last-Modified / updated timestamp on the store, when returned by the write. */
	readonly lastModified?: Date;
	readonly storeNow?: Date;
}

export interface SnapshotGetOptions {
	readonly range?: { readonly start: number; readonly endInclusive: number };
	/**
	 * Verified against full reads before any byte is returned.
	 * Omit to verify automatically against the SHA-256 embedded in `data/sha256/...` keys;
	 * pass `null` only when an outer wrapper (such as encryption) verifies plaintext bytes itself.
	 */
	readonly expectedSha256?: string | null;
	/**
	 * For a read of the whole object: its exact size in bytes, the length `get` returns, such as a manifest records. A
	 * response that says or carries another size is refused as `corrupt` without holding more than this many bytes.
	 */
	readonly sizeBytes?: number;
	readonly signal?: AbortSignal;
	/**
	 * Called, for a read of the whole object, with the version of the response whose bytes `get` returns (its ETag, or
	 * its GCS generation) when the store reports one. A caller that checks those bytes can then vouch for exactly that
	 * version, never one an earlier `head` saw.
	 */
	readonly onVersion?: (version: { readonly etag?: string; readonly generation?: string }) => void;
}

export interface SnapshotGetToFileOptions {
	readonly expectedSha256?: string | null;
	/** Flush destination file and parent directory with fsync. Default true; pass false for disposable cache staging. */
	readonly sync?: boolean;
	/**
	 * The object's exact size in bytes, the length written to `destPath`, when the caller already knows it, such as from
	 * a manifest. A stored size, `Content-Length` or body of another length is refused as `corrupt` before more than
	 * this many bytes are read, and nothing is written to `destPath`. A store with a read-through cache also downloads
	 * an object too large to keep straight to `destPath` instead of through a staging file and a copy.
	 */
	readonly sizeBytes?: number;
	readonly signal?: AbortSignal;
}

export interface SnapshotListOptions {
	readonly cursor?: string;
	readonly pageSize?: number;
	readonly signal?: AbortSignal;
}

export type SnapshotDeleteTarget =
	| string
	| {
			readonly key: string;
			readonly ifMatchEtag?: string;
			readonly ifGenerationMatch?: string;
			readonly ifMetagenerationMatch?: string;
			readonly ifUnmodifiedSince?: Date;
	  };

export interface SnapshotDeleteFailure {
	readonly key: string;
	readonly code: string;
	readonly message: string;
}

export interface SnapshotDeleteManyResult {
	readonly deleted: readonly string[];
	readonly skippedPrecondition: readonly string[];
	readonly failed: readonly SnapshotDeleteFailure[];
}

export interface SnapshotTouchOptions {
	readonly expectedSha256?: string;
	readonly signal?: AbortSignal;
}

/**
 * Conditional chain-head payload written to `heads/<chainId>.json` so one writer advances a chain at a time.
 */
export interface SnapshotChainHead {
	readonly version: 1;
	readonly generation: number;
	readonly writerId: string;
	readonly snapshotId: string;
	readonly manifestKey: string;
	readonly manifestSha256: string;
	readonly baseFingerprint: string;
	readonly updatedAt: string;
}

export interface SnapshotChainHeadState {
	readonly head: SnapshotChainHead;
	readonly etag?: string;
	readonly generation?: string;
	readonly metageneration?: string;
	readonly storeNow?: Date;
}

export interface CompareAndSwapHeadOptions {
	/** Expected previous chain generation (0 when creating a new chain head). */
	readonly expectedHeadGeneration: number;
	readonly expectedEtag?: string;
	readonly expectedGeneration?: string;
	readonly signal?: AbortSignal;
}

export interface CompareAndSwapHeadResult {
	readonly etag?: string;
	readonly generation?: string;
	readonly storeNow?: Date;
}

/**
 * Content-addressed object storage contract shared by local filesystem, Azure Blob / ADLS Gen2,
 * Amazon S3 (and S3-compatible stores), and Google Cloud Storage.
 */
export interface SnapshotObjectStore {
	readonly storageType: SnapshotStorageKind;
	/** Canonical, credential-free URL describing this store and its prefix. */
	readonly url: string;
	/**
	 * What else, besides `storageType` and `url`, identifies the data this store reads: the service endpoint
	 * of a cloud store, plus a key fingerprint under client-side encryption. Local caches never share entries
	 * between stores whose `snapshotCacheNamespace` differs.
	 */
	readonly cacheNamespace?: string;
	/** True when configured with a host-supplied, prefix-scoped credential (auto-collect defaults off). */
	readonly usesHostCredential?: boolean;
	/**
	 * For a separate base store opened without a key of its own, with the storage's key or with none: the setting that
	 * gives it one. A refusal of an object it can't read names it, rather than only the storage key's settings.
	 */
	readonly ownKeySetting?: string;
	/**
	 * True when a read holds a whole object in memory twice, as client-side encryption does with the envelope and the
	 * plaintext; absent, a read streams to its destination and holds at most one copy of the parts in flight.
	 */
	readonly materializesReads?: boolean;
	/**
	 * Where this store keeps data objects, for collection to list: `data/keyed/` under client-side encryption, which
	 * stores each data object under a keyed name. Absent means `data/sha256/`.
	 */
	readonly dataObjectPrefix?: string;
	/**
	 * The name the object `key` is stored under, as a listing of `dataObjectPrefix` shows it: under client-side
	 * encryption, a data object's keyed name. Absent means every object is stored under its own key.
	 */
	storedObjectKey?(key: string): string;
	putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult>;
	head(key: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined>;
	/**
	 * Whether the object `key` is stored, as the storage itself answers, never a local cache. A store over HTTP asks
	 * with a GET of the object's first byte: its connection is kept for the next request, where one a HEAD used is
	 * closed. A store without it is asked `head` instead.
	 */
	exists?(key: string, options?: { readonly signal?: AbortSignal }): Promise<boolean>;
	get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined>;
	getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean>;
	listPage(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage>;
	list(
		prefix: string,
		options?: { readonly pageSize?: number; readonly signal?: AbortSignal },
	): AsyncIterable<SnapshotObjectMeta>;
	deleteMany(
		keys: readonly SnapshotDeleteTarget[],
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotDeleteManyResult>;
	touch(key: string, options?: SnapshotTouchOptions): Promise<boolean>;
	getHead(chainId: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotChainHeadState | undefined>;
	compareAndSwapHead(
		chainId: string,
		nextHead: SnapshotChainHead,
		options: CompareAndSwapHeadOptions,
	): Promise<CompareAndSwapHeadResult>;
	/** Conditional overwrite matching an existing ETag or generation (used for corrupt CAS repair without delete). */
	putConditional?(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & {
			readonly ifMatchEtag?: string;
			readonly ifGenerationMatch?: string;
		},
	): Promise<SnapshotPutIfAbsentResult>;
	/** Overwrites one fixed `.atomic-probe` key under the prefix without listing or deleting (`sp=rcw` safe). */
	writeProbe?(payload: Uint8Array, signal?: AbortSignal): Promise<void>;
	/**
	 * Storage in a local folder only: the device and file ID of the folder this store reads and writes, the one it
	 * bound at first use (binding it now if nothing has used the store yet). A folder replaced since is refused, as on
	 * every other call.
	 */
	rootFolderId?(): Promise<SnapshotFolderId>;
	close(): Promise<void>;
}

/** A folder's identity on this machine: its device ID and file ID, as 64-bit numbers. */
export interface SnapshotFolderId {
	readonly dev: bigint;
	readonly ino: bigint;
}

export interface SnapshotStorageTuning {
	/** Upload payloads strictly larger than this use multipart/block upload. Default 8 MiB. */
	readonly multipartThresholdBytes: number;
	/** Chunk size for multipart/block uploads. Default 8 MiB (S3 minimum is 5 MiB for non-final parts). */
	readonly multipartPartBytes: number;
	/** Maximum retry attempts on 429/5xx/transient transport failures. Default 5. */
	readonly maxRetries: number;
	/** Initial retry backoff delay in milliseconds. Default 200. */
	readonly retryBaseDelayMs: number;
	/** Maximum retry backoff cap in milliseconds. Default 30_000. */
	readonly retryMaxDelayMs: number;
	/** Per-request overall timeout in milliseconds. Default 60_000. */
	readonly requestTimeoutMs: number;
	/**
	 * Per-request stall timeout in milliseconds, on direct and proxied connections. The store abandons an attempt, and
	 * retries it as `unreachable`, when no headers or body bytes arrive, or the server stops reading the request body,
	 * for this long. Default 30_000.
	 */
	readonly idleTimeoutMs?: number;
	/** Maximum concurrent parts for multipart uploads and ranged downloads. Default 16. */
	readonly multipartConcurrency?: number;
	/** Maximum concurrent object uploads/re-stamps in `publishSnapshot`. Default 32. */
	readonly objectConcurrency?: number;
}

export const S3_MIN_MULTIPART_PART_BYTES = 5 * 1024 * 1024;
export const DEFAULT_MULTIPART_CONCURRENCY = 16;

export const DEFAULT_SNAPSHOT_STORAGE_TUNING: SnapshotStorageTuning = Object.freeze({
	multipartThresholdBytes: 8 * 1024 * 1024,
	multipartPartBytes: 8 * 1024 * 1024,
	maxRetries: 5,
	retryBaseDelayMs: 200,
	retryMaxDelayMs: 30_000,
	requestTimeoutMs: 60_000,
	idleTimeoutMs: 30_000,
	multipartConcurrency: DEFAULT_MULTIPART_CONCURRENCY,
	objectConcurrency: 32,
});

function requireTuningInt(value: unknown, field: string, min: number, source: SnapshotConfigSource): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
		throw new SnapshotConfigError({
			code: "invalid-setting",
			source,
			field: `snapshots.tuning.${field}`,
			summary: `Invalid snapshots.tuning.${field} value "${String(value)}"`,
			hint: `snapshots.tuning.${field} must be an integer >= ${min}.`,
		});
	}
	return value;
}

/** Validates and normalizes `SnapshotStorageTuning`, enforcing positive bounds and S3's 5 MiB minimum part size. */
export function validateSnapshotStorageTuning(
	tuning: Partial<SnapshotStorageTuning> | undefined,
	storageType?: SnapshotStorageKind,
	source: SnapshotConfigSource = "sdk",
): SnapshotStorageTuning {
	const merged: SnapshotStorageTuning = {
		...DEFAULT_SNAPSHOT_STORAGE_TUNING,
		...(tuning ?? {}),
	};
	const multipartThresholdBytes = requireTuningInt(
		merged.multipartThresholdBytes,
		"multipartThresholdBytes",
		1,
		source,
	);
	const minPartBytes = storageType === "s3" ? S3_MIN_MULTIPART_PART_BYTES : 1;
	const multipartPartBytes = requireTuningInt(merged.multipartPartBytes, "multipartPartBytes", minPartBytes, source);
	const maxRetries = requireTuningInt(merged.maxRetries, "maxRetries", 0, source);
	const retryBaseDelayMs = requireTuningInt(merged.retryBaseDelayMs, "retryBaseDelayMs", 1, source);
	const retryMaxDelayMs = requireTuningInt(merged.retryMaxDelayMs, "retryMaxDelayMs", retryBaseDelayMs, source);
	const requestTimeoutMs = requireTuningInt(merged.requestTimeoutMs, "requestTimeoutMs", 1, source);
	const idleTimeoutMs = requireTuningInt(merged.idleTimeoutMs ?? 30_000, "idleTimeoutMs", 1, source);
	const multipartConcurrency = requireTuningInt(
		merged.multipartConcurrency ?? DEFAULT_MULTIPART_CONCURRENCY,
		"multipartConcurrency",
		1,
		source,
	);
	const objectConcurrency = requireTuningInt(merged.objectConcurrency ?? 32, "objectConcurrency", 1, source);
	return {
		multipartThresholdBytes,
		multipartPartBytes,
		maxRetries,
		retryBaseDelayMs,
		retryMaxDelayMs,
		requestTimeoutMs,
		idleTimeoutMs,
		multipartConcurrency,
		objectConcurrency,
	};
}

export interface AzureSnapshotStorageOptions {
	/** Custom Azure Blob endpoint URL (e.g., Azurite or sovereign/proxy endpoint). */
	readonly endpoint?: string;
	/** Optional Azure Storage encryption scope for server-side encryption. */
	readonly encryptionScope?: string;
}

export interface S3SnapshotStorageOptions {
	/** Custom S3-compatible endpoint URL (MinIO, Cloudflare R2, Backblaze B2, proxy). */
	readonly endpoint?: string;
	/** Bucket region (e.g., "us-east-1", "auto" for R2). */
	readonly region?: string;
	/** Use path-style URLs (required for MinIO and many S3-compatible endpoints). */
	readonly forcePathStyle?: boolean;
	/** Optional AWS KMS key ID or ARN for SSE-KMS (defaults to SSE-S3 AES-256). */
	readonly kmsKeyId?: string;
}

export interface GcsSnapshotStorageOptions {
	/** Custom GCS API endpoint URL (e.g., fake-gcs-server or proxy). */
	readonly endpoint?: string;
	/** Optional Cloud KMS key name for CMEK (defaults to Google-managed AES-256). */
	readonly kmsKeyName?: string;
}

export interface SnapshotEncryptionOptions {
	/** "sse" (default server-side encryption) or "aes-256-gcm" (opt-in client-side encryption). */
	readonly mode: "sse" | "aes-256-gcm";
	/** Path to a 32-byte key file (raw, base64, or hex). Never put key material inline in settings.json. */
	readonly keyFile?: string;
	/** SDK-only in-memory 32-byte encryption key. */
	readonly key?: Uint8Array;
}

/**
 * Host-provided, prefix-scoped Azure user-delegation SAS credential:
 * `{ type: "azure-sas", sas: "sv=...&sr=d&sdd=...&sp=rcw&...&sig=...", expiresAt: "2026-12-05T13:00:00Z" }`
 */
export interface AzureHostCredential {
	readonly type: "azure-sas";
	readonly sas: string;
	readonly expiresAt?: string;
}

/**
 * Request metadata passed to an S3 presigned URL provider callback. The store sends exactly `headers` (plus
 * `Content-Length`) with the returned URL, so the callback must sign every header it is given.
 */
export interface S3PresignRequest {
	readonly method: "PUT" | "GET" | "HEAD" | "DELETE";
	readonly bucket: string;
	readonly key: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly query?: Readonly<Record<string, string>>;
}

/** Host-provided, prefix-scoped S3 credential (STS session-policy credentials or presigned URL callback). */
export type S3HostCredential =
	| {
			readonly type: "aws-session";
			readonly accessKeyId: string;
			readonly secretAccessKey: string;
			readonly sessionToken?: string;
			readonly expiresAt?: string;
	  }
	| {
			readonly type: "aws-presigned";
			readonly presign: (request: S3PresignRequest) => Promise<string>;
			readonly expiresAt?: string;
	  };

/** Host-provided, prefix-scoped GCS downscoped OAuth2 access token. */
export interface GcsHostCredential {
	readonly type: "gcs-token";
	readonly accessToken: string;
	readonly expiresAt?: string;
}

export type SnapshotCredential = AzureHostCredential | S3HostCredential | GcsHostCredential;

export type SnapshotCredentialProvider = (options?: {
	readonly forceRefresh?: boolean;
	readonly signal?: AbortSignal;
}) => Promise<SnapshotCredential>;

/** Non-secret metadata exposed by `status` and RPC `get_state`. */
export interface SnapshotCredentialSummary {
	readonly type: SnapshotCredential["type"];
	readonly expiresAt?: string;
	readonly source: "file" | "sdk" | "rpc";
}

/** Where a store's client-side key came from, as a refusal names it: its layer, and its flag, SDK option or setting. */
export interface SnapshotKeySettingNames {
	/** The layer the key came from. */
	readonly source: SnapshotConfigSource;
	/** The key file's setting, such as `--base-encryption-key-file` or `snapshots.encryption.keyFile`. */
	readonly keyFile: string;
	/** The key bytes' setting, such as `encryption.key`. */
	readonly key: string;
}

export interface OpenSnapshotObjectStoreOptions {
	readonly url: string;
	/** Optional local read-through cache directory. When set, range reads and gets use verified disk cache. */
	readonly cacheDir?: string;
	/** Maximum local read-through cache size in bytes. Default 512 MiB. */
	readonly cacheMaxBytes?: number;
	/** Populate local read-through cache on successful writes. Default true when cacheDir is set. */
	readonly cacheWriteThrough?: boolean;
	/** Host-rotated JSON credential file path for prefix-scoped short-lived credentials. */
	readonly credentialFile?: string;
	/** SDK/RPC callback or static object supplying prefix-scoped short-lived credentials. */
	readonly credential?: SnapshotCredential | SnapshotCredentialProvider;
	readonly azure?: AzureSnapshotStorageOptions;
	readonly s3?: S3SnapshotStorageOptions;
	readonly gcs?: GcsSnapshotStorageOptions;
	readonly encryption?: SnapshotEncryptionOptions;
	/** The settings `encryption`'s key came from, as messages name them; Atomic's settings by default. */
	readonly encryptionKeyNames?: SnapshotKeySettingNames;
	/**
	 * For a separate base store opened without a key of its own, with the storage's key or with none: the settings that
	 * give it one. A refusal of a base the store can't read with the key it has, or without a key, names them.
	 */
	readonly ownKeyNames?: { readonly keyFile: string; readonly key: string };
	/**
	 * The URL of a store under another key that this store must not be: the storage, for a base store with its own key.
	 * A local folder opens only once both folders exist and are different directories.
	 */
	readonly distinctFrom?: string;
	/** For a local folder store: bind its folder only when it is already there, and never make it (a read that must
	 * write nothing). */
	readonly existingRootOnly?: boolean;
	readonly tuning?: Partial<SnapshotStorageTuning>;
	/** Optional HTTP/HTTPS proxy override (otherwise honors HTTP_PROXY, HTTPS_PROXY, NO_PROXY). */
	readonly proxyUrl?: string;
	/** Optional Atomic agent directory (used to locate optional cloud auth packages under `<agentDir>/npm`). */
	readonly agentDir?: string;
	/** Optional explicit search paths for optional cloud auth packages (overrides `<agentDir>/npm`). */
	readonly sdkSearchPaths?: readonly string[];
	/** Environment map override for deterministic testing. */
	readonly env?: NodeJS.ProcessEnv;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const SAFE_SEGMENT_ID_PATTERN = /^[A-Za-z0-9._-]+$/u;

/** Validates a lowercase 64-hex SHA-256 string. */
export function assertSha256Hex(sha256: string, storageUrl = "", key?: string): string {
	if (typeof sha256 !== "string" || !SHA256_HEX_PATTERN.test(sha256)) {
		throw new SnapshotStoreError({
			code: "invalid-key",
			storageUrl,
			...(key !== undefined ? { key } : {}),
			summary: `Invalid SHA-256 hash "${sha256}"`,
			hint: "Content hashes must be 64 lowercase hexadecimal characters.",
			retryable: false,
		});
	}
	return sha256;
}

/**
 * Validates that a relative object key cannot escape its configured storage prefix.
 * Rejects empty keys, leading/trailing slashes, empty segments, `.` / `..`, backslashes, and NUL bytes.
 */
export function validateRelativeKey(key: string, storageUrl = ""): string {
	if (
		key.length === 0 ||
		key.startsWith("/") ||
		key.endsWith("/") ||
		key.includes("\\") ||
		key.includes("\0") ||
		key.includes("//")
	) {
		throw new SnapshotStoreError({
			code: "invalid-key",
			storageUrl,
			key,
			summary: `Invalid snapshot object key "${key}"`,
			hint: "Object keys must be relative POSIX paths without leading slashes, backslashes, or NUL bytes.",
			retryable: false,
		});
	}
	for (const segment of key.split("/")) {
		if (segment.length === 0 || segment === "." || segment === "..") {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl,
				key,
				summary: `Snapshot object key "${key}" escapes the configured storage prefix`,
				hint: "Remove '.' and '..' path segments so keys stay confined to the configured prefix.",
				retryable: false,
			});
		}
	}
	return key;
}

/**
 * Names the local cache space of one storage location as 64 lowercase hex characters: the SHA-256 of the
 * store's `storageType`, `url` and `cacheNamespace`. Stores that differ in any of the three get different names.
 */
export function snapshotCacheNamespace(
	store: Pick<SnapshotObjectStore, "storageType" | "url" | "cacheNamespace">,
): string {
	return createHash("sha256")
		.update(`${store.storageType}\0${store.url}\0${store.cacheNamespace ?? ""}`)
		.digest("hex");
}

/** Validates a relative prefix for listing (empty string lists everything under the store's prefix). */
export function validateRelativePrefix(prefix: string, storageUrl = ""): string {
	if (prefix === "") return "";
	const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
	validateRelativeKey(trimmed, storageUrl);
	return prefix;
}

/**
 * Content-addressed immutable data object key: `data/sha256/<hex[0..2]>/<hex>`.
 * Two-character hex sharding avoids flat-directory bottlenecks while staying injective on SHA-256.
 */
export function dataObjectKey(sha256: string): string {
	const clean = assertSha256Hex(sha256);
	return `data/sha256/${clean.slice(0, 2)}/${clean}`;
}

/** Where client-side encrypted storage keeps data objects: `data/keyed/<2-hex>/<64-hex>`. */
export const KEYED_DATA_OBJECT_PREFIX = "data/keyed/";

const KEYED_DATA_OBJECT_KEY = /^data\/keyed\/([0-9a-f]{2})\/([0-9a-f]{64})$/u;

/** Whether `key` is a data object's stored name: its content address, or its keyed name under client-side encryption. */
export function isDataObjectKey(key: string): boolean {
	if (sha256FromDataObjectKey(key) !== undefined) return true;
	const keyed = KEYED_DATA_OBJECT_KEY.exec(key);
	return keyed !== null && keyed[2]!.startsWith(keyed[1]!);
}

/** Extracts the expected SHA-256 hex digest from a `data/sha256/<2-hex>/<64-hex>` key, if applicable. */
export function sha256FromDataObjectKey(key: string): string | undefined {
	const parts = key.split("/");
	if (parts.length !== 4 || parts[0] !== "data" || parts[1] !== "sha256") return undefined;
	const shard = parts[2];
	const digest = parts[3];
	if (digest === undefined || !SHA256_HEX_PATTERN.test(digest) || shard !== digest.slice(0, 2)) return undefined;
	return digest;
}

/** Immutable snapshot manifest key: `manifests/<snapshotId>.json`. */
export function manifestObjectKey(snapshotId: string): string {
	if (
		snapshotId.length === 0 ||
		snapshotId === "." ||
		snapshotId === ".." ||
		!SAFE_SEGMENT_ID_PATTERN.test(snapshotId)
	) {
		throw new SnapshotStoreError({
			code: "invalid-key",
			storageUrl: "",
			key: snapshotId,
			summary: `Invalid snapshot ID "${snapshotId}"`,
			hint: "Snapshot IDs may only contain ASCII letters, digits, '.', '_', and '-'.",
			retryable: false,
		});
	}
	return `manifests/${snapshotId}.json`;
}

/** Conditional chain-head key: `heads/<chainId>.json`. */
export function chainHeadObjectKey(chainId: string): string {
	if (chainId.length === 0 || chainId === "." || chainId === ".." || !SAFE_SEGMENT_ID_PATTERN.test(chainId)) {
		throw new SnapshotStoreError({
			code: "invalid-key",
			storageUrl: "",
			key: chainId,
			summary: `Invalid snapshot chain ID "${chainId}"`,
			hint: "Chain IDs may only contain ASCII letters, digits, '.', '_', and '-'.",
			retryable: false,
		});
	}
	return `heads/${chainId}.json`;
}

/** Coordination lock key for operator GC: `locks/gc-<lockId>.json`. */
export function gcLockObjectKey(lockId: string): string {
	if (lockId.length === 0 || lockId === "." || lockId === ".." || !SAFE_SEGMENT_ID_PATTERN.test(lockId)) {
		throw new SnapshotStoreError({
			code: "invalid-key",
			storageUrl: "",
			key: lockId,
			summary: `Invalid snapshot GC lock ID "${lockId}"`,
			hint: "Lock IDs may only contain ASCII letters, digits, '.', '_', and '-'.",
			retryable: false,
		});
	}
	return `locks/gc-${lockId}.json`;
}
