/**
 * Content-addressed local read-through disk cache for SnapshotObjectStore.
 *
 * Modeled on kopia's content cache, with restic's one cache space per repository:
 * - Only content-addressed `data/sha256/<hex>` objects are cached, in one space per storage location,
 *   `<cacheDir>/stores/<snapshotCacheNamespace(inner)>/`, so stores that share `cacheDir` never read each other's
 *   entries. Keys and expected digests are validated before any cache path is built.
 * - An object enters the cache only after a full download to a private staging file and SHA-256 verification,
 *   followed by an atomic rename. Every read hashes the bytes it serves (full reads, the whole file around a range,
 *   or the caller's copy); an entry that fails is deleted and fetched again from the origin store.
 * - LRU eviction keeps the total bytes of every space under `cacheDir` bounded by `cacheMaxBytes`. Caches in one
 *   process that share `cacheDir` share their accounting; entries a read is using are never evicted, and an object
 *   larger than `cacheMaxBytes` is served from its staging file and never kept.
 */

import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
	access,
	copyFile,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	stat,
	unlink,
	utimes,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { boundCacheRoot } from "./cache-root.js";
import { SnapshotStoreError } from "./errors.js";
import {
	assertObjectSize,
	iterateSourceChunks,
	objectSizeMismatch,
	objectStored,
	readExactSize,
	readFileRangeVerified,
	readOpenFileOfSize,
	sha256Bytes,
	syncDirectoryBestEffort,
	verifyFileIntegrity,
	writeStreamToFileAtomic,
} from "./stream-utils.js";
import {
	assertSha256Hex,
	type CompareAndSwapHeadOptions,
	type CompareAndSwapHeadResult,
	type SnapshotByteSource,
	type SnapshotChainHead,
	type SnapshotChainHeadState,
	type SnapshotDeleteManyResult,
	type SnapshotDeleteTarget,
	type SnapshotFolderId,
	type SnapshotGetOptions,
	type SnapshotGetToFileOptions,
	type SnapshotListOptions,
	type SnapshotListPage,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	type SnapshotPutIfAbsentOptions,
	type SnapshotPutIfAbsentResult,
	type SnapshotStorageKind,
	type SnapshotTouchOptions,
	sha256FromDataObjectKey,
	snapshotCacheNamespace,
	validateRelativeKey,
} from "./types.js";

export const DEFAULT_SNAPSHOT_CACHE_MAX_BYTES = 512 * 1024 * 1024;

export interface CachedSnapshotObjectStoreOptions {
	readonly cacheDir: string;
	readonly cacheMaxBytes?: number;
	readonly writeThrough?: boolean;
}

export interface SnapshotCacheStats {
	readonly dir: string;
	readonly files: number;
	readonly bytes: number;
	readonly maxBytes: number;
	readonly hits: number;
	readonly misses: number;
}

/** Outcome of serving a read from this store's cache space; `bypass` means read from the store instead. */
type CacheUse<T> =
	| { readonly kind: "used"; readonly value: T }
	| { readonly kind: "missing" }
	| { readonly kind: "bypass" }
	| { readonly kind: "retry" };

/** Where a fill left the object: `kept` at its cache path, `staged` in a staging file deleted after use. */
type FillOutcome = "kept" | "staged" | "missing";

interface CacheEntry {
	readonly path: string;
	readonly size: number;
	readonly mtimeMs: number;
}

const HEX64 = /^[0-9a-f]{64}$/u;
const HEX2 = /^[0-9a-f]{2}$/u;
/** Downloads and copies in progress; eviction removes ones a crashed process left behind after a day. */
const STAGING_PREFIXES = [".atomic-fill-", ".atomic-tmp-"] as const;
const STALE_STAGING_MS = 24 * 60 * 60 * 1000;

/** Bookkeeping shared by every cache in this process that uses the same cache directory. */
class CacheDirectoryState {
	/** Files a reader is still using: eviction leaves them alone. */
	readonly pins = new Map<string, number>();
	/** Downloads into the cache under way, with the size each was asked to hold to, if any. */
	readonly inFlightFills = new Map<
		string,
		{ readonly staging: string; readonly done: Promise<FillOutcome>; readonly sizeBytes: number | undefined }
	>();
	estimatedBytes: number | undefined;
	bytesAddedSinceScan = 0;
	/** Bytes ever added in this process; a scan compares it before and after to catch fills it didn't list. */
	bytesAddedTotal = 0;
	/**
	 * The cap the last scan used, when it couldn't bring the cache under it because readers were using the entries it
	 * would have removed or fills landed while it ran. While entries are still in use, another scan for that cap or a
	 * larger one would find the same: it then waits until more bytes have come in, or until no entry is in use, instead
	 * of running for every fill, since each scan lists every entry.
	 */
	overCapAfterScan: number | undefined;
	pendingEviction: Promise<number> | undefined;
}

const cacheDirectoryStates = new Map<string, CacheDirectoryState>();

function cacheDirectoryState(cacheDir: string): CacheDirectoryState {
	let state = cacheDirectoryStates.get(cacheDir);
	if (state === undefined) {
		state = new CacheDirectoryState();
		cacheDirectoryStates.set(cacheDir, state);
	}
	return state;
}

function isErrno(error: unknown, ...codes: readonly string[]): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && codes.includes(code);
}

async function readdirIfPresent(dir: string): Promise<Dirent[]> {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (isErrno(error, "ENOENT", "ENOTDIR")) return [];
		throw error;
	}
}

/** Waits for `promise`, but rejects as soon as this caller's own `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return promise;
	signal.throwIfAborted();
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

async function isRealDirectory(path: string): Promise<boolean> {
	return (await lstat(path).catch(() => undefined))?.isDirectory() ?? false;
}

export class CachedSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType: SnapshotStorageKind;
	readonly url: string;
	readonly cacheNamespace?: string;
	readonly usesHostCredential?: boolean;
	readonly materializesReads?: boolean;
	readonly ownKeySetting?: string;
	readonly dataObjectPrefix?: string;
	/** Present only when the wrapped store has one, so probes fall back to put/get/delete otherwise. */
	readonly writeProbe?: (payload: Uint8Array, signal?: AbortSignal) => Promise<void>;
	/** Present only when the wrapped store renames objects (client-side encryption). */
	readonly storedObjectKey?: (key: string) => string;
	/** Present only when the wrapped store has one: the folder of a local store. */
	readonly rootFolderId?: () => Promise<SnapshotFolderId>;
	private readonly inner: SnapshotObjectStore;
	private readonly cacheDir: string;
	private readonly namespace: string;
	private readonly cacheMaxBytes: number;
	private readonly writeThrough: boolean;
	private readonly shared: CacheDirectoryState;
	private hits = 0;
	private misses = 0;

	constructor(inner: SnapshotObjectStore, options: CachedSnapshotObjectStoreOptions) {
		this.inner = inner;
		this.storageType = inner.storageType;
		this.url = inner.url;
		this.cacheNamespace = inner.cacheNamespace;
		this.usesHostCredential = inner.usesHostCredential;
		this.materializesReads = inner.materializesReads;
		this.ownKeySetting = inner.ownKeySetting;
		this.dataObjectPrefix = inner.dataObjectPrefix;
		const innerWriteProbe = inner.writeProbe;
		if (typeof innerWriteProbe === "function") {
			this.writeProbe = (payload, signal) => innerWriteProbe.call(inner, payload, signal);
		}
		const innerStoredObjectKey = inner.storedObjectKey;
		if (typeof innerStoredObjectKey === "function") {
			this.storedObjectKey = (key) => innerStoredObjectKey.call(inner, key);
		}
		const innerRootFolderId = inner.rootFolderId;
		if (typeof innerRootFolderId === "function") {
			this.rootFolderId = () => innerRootFolderId.call(inner);
		}
		this.cacheDir = resolve(options.cacheDir);
		this.namespace = snapshotCacheNamespace(inner);
		this.cacheMaxBytes = Math.max(0, options.cacheMaxBytes ?? DEFAULT_SNAPSHOT_CACHE_MAX_BYTES);
		this.writeThrough = options.writeThrough ?? true;
		this.shared = cacheDirectoryState(this.cacheDir);
	}

	/**
	 * Validates the key and expected digest, then returns the SHA-256 the returned bytes must have
	 * (`undefined` when the caller passed `null` or the key names no content).
	 */
	private requestDigest(key: string, expectedSha256: string | null | undefined): string | undefined {
		validateRelativeKey(key, this.url);
		if (expectedSha256 === null) return undefined;
		if (expectedSha256 !== undefined) return assertSha256Hex(expectedSha256, this.url, key);
		return sha256FromDataObjectKey(key);
	}

	/**
	 * Only content-addressed `data/sha256/<hex>` objects read for the digest their key names are cached: for any
	 * other key, a cached copy could answer for a key the store doesn't hold, so those reads go to the store.
	 */
	private usesCache(key: string, digest: string | undefined): digest is string {
		return digest !== undefined && this.cacheMaxBytes > 0 && sha256FromDataObjectKey(key) === digest;
	}

	/**
	 * Returns the cache file path for `sha256` after checking, on this operation, that the bound cache root and each
	 * directory level below it are real directories (creating missing levels one at a time). Returns undefined when
	 * the cache can't be used safely, so the read or write goes to the store: a link planted inside the cache, or a
	 * cache root replaced after first use, never sends a read, write, or unlink outside it.
	 */
	private async entryPath(sha256: string): Promise<string | undefined> {
		try {
			const root = await boundCacheRoot(this.cacheDir);
			if (root === undefined) return undefined;
			const storesDir = join(root, "stores");
			const namespaceDir = join(storesDir, this.namespace);
			const shardDir = join(namespaceDir, sha256.slice(0, 2));
			for (const level of [storesDir, namespaceDir, shardDir]) {
				let info = await lstat(level).catch(() => undefined);
				if (info === undefined) {
					await mkdir(level, { mode: 0o700 }).catch((error: unknown) => {
						if (!isErrno(error, "EEXIST")) throw error;
					});
					info = await lstat(level);
				}
				if (!info.isDirectory()) return undefined;
			}
			return join(shardDir, sha256);
		} catch {
			// An unusable cache directory only costs the cache: reads go to the store.
			return undefined;
		}
	}

	private async touchCacheEntry(path: string): Promise<void> {
		const now = new Date();
		await utimes(path, now, now).catch(() => {});
	}

	/**
	 * Whether a scan now would find what the last one did: it ended over a cap no larger than this cache's, and entries
	 * are still in use. Once none is, the entries it skipped can go.
	 */
	private lastScanStillHolds(): boolean {
		const cap = this.shared.overCapAfterScan;
		return cap !== undefined && cap <= this.cacheMaxBytes && this.shared.pins.size > 0;
	}

	/**
	 * The cap a scan now brings the cache under: this cache's own, or, once no entry is in use, a smaller one that the
	 * last scan ended over because reads held the entries it would have removed. The read that ends last owes that scan
	 * its second pass, whatever its own cache's cap.
	 */
	private capToScanFor(): number {
		const owed = this.shared.overCapAfterScan;
		return owed !== undefined && this.shared.pins.size === 0
			? Math.min(owed, this.cacheMaxBytes)
			: this.cacheMaxBytes;
	}

	private pin(path: string): void {
		this.shared.pins.set(path, (this.shared.pins.get(path) ?? 0) + 1);
	}

	/** Drops one pin; the last reader of a staging file deletes it, and the last reader of an entry re-checks the cap. */
	private async release(path: string, staging: boolean): Promise<void> {
		const remaining = (this.shared.pins.get(path) ?? 1) - 1;
		if (remaining > 0) {
			this.shared.pins.set(path, remaining);
			return;
		}
		this.shared.pins.delete(path);
		if (staging) {
			await unlink(path).catch(() => {});
		} else if (
			// A scan still running, or the last one, may have skipped this entry: the last read to end waits for it and
			// scans again for its cap if that left the cache over it, even before the first scan has measured the cache.
			(this.shared.pins.size === 0 &&
				(this.shared.pendingEviction !== undefined || this.shared.overCapAfterScan !== undefined)) ||
			(this.shared.estimatedBytes !== undefined &&
				this.shared.estimatedBytes > this.cacheMaxBytes &&
				!this.lastScanStillHolds())
		) {
			// Pinned entries were skipped while in use; bring what is kept back under the cap.
			await this.evictIfNeeded();
		}
	}

	/**
	 * Runs `use` on the cache file for `sha256`, filling it from the store on a miss. `use` must verify the bytes it
	 * serves. When it reports `corrupt`, or the file is unreadable or gone, the entry is dropped and the read starts
	 * over once; after that the caller reads from the store.
	 */
	private async withCachedFile<T>(
		key: string,
		sha256: string,
		signal: AbortSignal | undefined,
		sizeBytes: number | undefined,
		use: (path: string) => Promise<T>,
	): Promise<CacheUse<T>> {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const result = await this.tryCachedFile(key, sha256, signal, sizeBytes, use);
			if (result.kind !== "retry") return result;
		}
		return { kind: "bypass" };
	}

	private async tryCachedFile<T>(
		key: string,
		sha256: string,
		signal: AbortSignal | undefined,
		sizeBytes: number | undefined,
		use: (path: string) => Promise<T>,
	): Promise<CacheUse<T>> {
		const path = await this.entryPath(sha256);
		if (path === undefined) return { kind: "bypass" };
		this.pin(path);
		let staging: string | undefined;
		try {
			let servePath = path;
			if ((await lstat(path).catch(() => undefined))?.isFile()) {
				this.hits += 1;
			} else {
				this.misses += 1;
				const fill = this.fill(key, sha256, path, signal, sizeBytes);
				staging = fill.staging;
				this.pin(staging);
				let outcome: FillOutcome;
				try {
					outcome = fill.joined ? await untilAborted(fill.done, signal) : await fill.done;
				} catch (error) {
					// A download started by another reader can fail for that reader's own reasons (its cancellation or
					// credential); this read then starts its own download.
					if (fill.joined && !signal?.aborted) return { kind: "retry" };
					throw error;
				}
				// Another reader's "not found" can come from its own credential or view of the store: ask this one's.
				if (outcome === "missing") return fill.joined ? { kind: "retry" } : { kind: "missing" };
				if (outcome === "staged") servePath = staging;
			}
			try {
				await access(servePath, constants.R_OK);
			} catch (error) {
				// An entry this process can't read is useless: drop it and fetch the object again.
				if (servePath === path && !isErrno(error, "ENOENT")) await this.dropEntry(path);
				return { kind: "retry" };
			}
			signal?.throwIfAborted();
			try {
				const value = await use(servePath);
				if (servePath === path) await this.touchCacheEntry(path);
				return { kind: "used", value };
			} catch (error) {
				if (error instanceof SnapshotStoreError && error.code === "corrupt") {
					// The local file changed after it was downloaded: drop it and fetch the object again.
					if (servePath === path) await this.dropEntry(path);
					return { kind: "retry" };
				}
				// Another process sharing cacheDir evicted the entry before it was used.
				if (isErrno(error, "ENOENT")) return { kind: "retry" };
				throw error;
			}
		} finally {
			if (staging !== undefined) await this.release(staging, true);
			await this.release(path, false);
		}
	}

	/** Reads a kept entry that must be `sizeBytes` long, never holding more of it than that and one byte. */
	private async readKept(path: string, key: string, sizeBytes: number): Promise<Buffer> {
		const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		try {
			const kept = (await handle.stat()).size;
			if (kept !== sizeBytes) throw objectSizeMismatch(this.url, key, sizeBytes, kept);
			return await readExactSize(handle, sizeBytes, this.url, key);
		} finally {
			await handle.close();
		}
	}

	private async dropEntry(path: string): Promise<void> {
		const size = (await lstat(path).catch(() => undefined))?.size ?? 0;
		await unlink(path).catch(() => {});
		if (this.shared.estimatedBytes !== undefined) {
			this.shared.estimatedBytes = Math.max(0, this.shared.estimatedBytes - size);
		}
	}

	/**
	 * Downloads the object into a staging file that eviction never sees, then renames it into the cache when it
	 * fits under `cacheMaxBytes`. Concurrent reads of one object share a single download.
	 */
	private fill(
		key: string,
		sha256: string,
		path: string,
		signal: AbortSignal | undefined,
		sizeBytes: number | undefined,
	): { readonly staging: string; readonly done: Promise<FillOutcome>; readonly joined: boolean } {
		// A read that names a size joins only a download held to that same size.
		const existing = this.shared.inFlightFills.get(path);
		if (existing !== undefined && (sizeBytes === undefined || existing.sizeBytes === sizeBytes)) {
			return { ...existing, joined: true };
		}
		const staging = join(dirname(path), `${STAGING_PREFIXES[0]}${randomUUID()}`);
		const done = (async (): Promise<FillOutcome> => {
			const found = await this.inner.getToFile(key, staging, {
				expectedSha256: sha256,
				sizeBytes,
				sync: false,
				signal,
			});
			if (!found) return "missing";
			const size = (await stat(staging)).size;
			// An object over the cap is handed out once from its staging file and never kept.
			if (size > this.cacheMaxBytes) return "staged";
			try {
				await rename(staging, path);
			} catch {
				return "staged";
			}
			await this.noteCachedBytesAdded(size);
			return "kept";
		})().finally(() => {
			if (this.shared.inFlightFills.get(path)?.done === done) {
				this.shared.inFlightFills.delete(path);
			}
		});
		this.shared.inFlightFills.set(path, { staging, done, sizeBytes });
		return { staging, done, joined: false };
	}

	async putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		validateRelativeKey(key, this.url);
		assertSha256Hex(options.sha256, this.url, key);
		const result = await this.inner.putIfAbsent(key, source, options);
		if (this.writeThrough && options.size <= this.cacheMaxBytes && this.usesCache(key, options.sha256)) {
			await this.populateCacheBestEffort(key, options.sha256, source, options.signal);
		}
		return result;
	}

	private async populateCacheBestEffort(
		key: string,
		sha256: string,
		source: SnapshotByteSource,
		signal?: AbortSignal,
	): Promise<void> {
		try {
			const path = await this.entryPath(sha256);
			if (path === undefined) return;
			const existing = await lstat(path).catch(() => undefined);
			if (existing?.isFile()) {
				await this.touchCacheEntry(path);
				return;
			}
			if (source instanceof Uint8Array || "filePath" in source) {
				const written = await writeStreamToFileAtomic(
					(async function* () {
						for await (const chunk of iterateSourceChunks(source, 1024 * 1024, signal)) {
							yield chunk.data;
						}
					})(),
					path,
					{ expectedSha256: sha256, storageUrl: this.url, key, mode: 0o600, sync: false, signal },
				);
				await this.noteCachedBytesAdded(written.bytes);
			}
		} catch {
			// Cache population is best-effort and must never fail a durable upload.
		}
	}

	/** Reads from the store without the cache, verifying a full object before slicing a range from it. */
	private async getFromStore(
		key: string,
		digest: string | undefined,
		options?: SnapshotGetOptions,
	): Promise<Uint8Array | undefined> {
		if (options?.range !== undefined && digest !== undefined) {
			const full = await this.inner.get(key, { expectedSha256: digest, signal: options.signal });
			if (full === undefined) return undefined;
			const { start, endInclusive } = options.range;
			if (start >= full.byteLength) return new Uint8Array(0);
			return full.subarray(start, Math.min(endInclusive + 1, full.byteLength));
		}
		return this.inner.get(key, options);
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		assertObjectSize(options?.sizeBytes, this.url, key);
		const digest = this.requestDigest(key, options?.expectedSha256);
		options?.signal?.throwIfAborted();
		if (!this.usesCache(key, digest)) {
			return this.getFromStore(key, digest, options);
		}
		const sizeBytes = options?.range === undefined ? options?.sizeBytes : undefined;
		const result = await this.withCachedFile(key, digest, options?.signal, sizeBytes, async (path) => {
			if (options?.range !== undefined) {
				return readFileRangeVerified(path, options.range, digest, this.url, key, options.signal);
			}
			const raw =
				sizeBytes === undefined
					? await readFile(path, { signal: options?.signal })
					: await this.readKept(path, key, sizeBytes);
			const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
			if (sha256Bytes(bytes) !== digest) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "get",
					summary: `Cached object "${key}" failed SHA-256 verification`,
					hint: "The corrupt cache entry was removed; retry the read.",
					retryable: true,
				});
			}
			return bytes;
		});
		if (result.kind === "missing") return undefined;
		if (result.kind === "used") return result.value;
		return this.getFromStore(key, digest, options);
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		assertObjectSize(options?.sizeBytes, this.url, key);
		const digest = this.requestDigest(key, options?.expectedSha256);
		options?.signal?.throwIfAborted();
		if (!this.usesCache(key, digest) || (options?.sizeBytes ?? 0) > this.cacheMaxBytes) {
			return this.inner.getToFile(key, destPath, options);
		}
		const sync = options?.sync !== false;
		const result = await this.withCachedFile(key, digest, options?.signal, options?.sizeBytes, async (path) => {
			const sizeBytes = options?.sizeBytes;
			if (sizeBytes !== undefined) {
				// A read that names a size copies exactly that many bytes through one descriptor, so a kept copy replaced or
				// grown since it was checked can't pass, and nothing past the size is read.
				const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
				try {
					const kept = (await handle.stat()).size;
					if (kept !== sizeBytes) throw objectSizeMismatch(this.url, key, sizeBytes, kept);
					await writeStreamToFileAtomic(
						readOpenFileOfSize(handle, sizeBytes, this.url, key, options?.signal),
						destPath,
						{
							expectedSha256: digest,
							expectedSize: sizeBytes,
							storageUrl: this.url,
							key,
							sync,
							signal: options?.signal,
						},
					);
				} finally {
					await handle.close();
				}
				return true;
			}
			const destDir = dirname(destPath);
			await mkdir(destDir, { recursive: true });
			// Reflink or copy beside destPath, verify the copy itself, then rename: destPath only ever holds verified bytes.
			const tempDest = join(destDir, `.atomic-cache-copy-${randomUUID()}`);
			try {
				await copyFile(path, tempDest, constants.COPYFILE_FICLONE).catch(() => copyFile(path, tempDest));
				await verifyFileIntegrity(tempDest, {
					expectedSha256: digest,
					storageUrl: this.url,
					key,
					signal: options?.signal,
				});
				if (sync) {
					const handle = await open(tempDest, "r+");
					try {
						await handle.sync();
					} finally {
						await handle.close();
					}
				}
				await rename(tempDest, destPath);
			} catch (error) {
				await unlink(tempDest).catch(() => {});
				throw error;
			}
			if (sync) await syncDirectoryBestEffort(destDir);
			return true;
		});
		if (result.kind === "missing") return false;
		if (result.kind === "used") return result.value;
		return this.inner.getToFile(key, destPath, options);
	}

	/** Asked of the storage, never of this cache: a copy kept here says nothing about whether the storage still holds it. */
	exists(key: string, options?: { readonly signal?: AbortSignal }): Promise<boolean> {
		return objectStored(this.inner, key, options);
	}

	head(key: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined> {
		return this.inner.head(key, options);
	}

	listPage(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage> {
		return this.inner.listPage(prefix, options);
	}

	list(
		prefix: string,
		options?: { readonly pageSize?: number; readonly signal?: AbortSignal },
	): AsyncIterable<SnapshotObjectMeta> {
		return this.inner.list(prefix, options);
	}

	deleteMany(
		keys: readonly SnapshotDeleteTarget[],
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotDeleteManyResult> {
		return this.inner.deleteMany(keys, options);
	}

	touch(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		return this.inner.touch(key, options);
	}

	getHead(chainId: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotChainHeadState | undefined> {
		return this.inner.getHead(chainId, options);
	}

	compareAndSwapHead(
		chainId: string,
		nextHead: SnapshotChainHead,
		options: CompareAndSwapHeadOptions,
	): Promise<CompareAndSwapHeadResult> {
		return this.inner.compareAndSwapHead(chainId, nextHead, options);
	}

	putConditional(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & { readonly ifMatchEtag?: string; readonly ifGenerationMatch?: string },
	): Promise<SnapshotPutIfAbsentResult> {
		if (typeof this.inner.putConditional === "function") {
			return this.inner.putConditional(key, source, options);
		}
		throw new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			key,
			operation: "putConditional",
			summary: `Snapshot storage ${this.url} does not implement conditional overwrite`,
			hint: "Implement putConditional() on custom SnapshotObjectStore providers.",
			retryable: false,
		});
	}

	async close(): Promise<void> {
		await this.inner.close();
	}

	/** Scans cache entries and returns current size and hit/miss counters. */
	async cacheStats(): Promise<SnapshotCacheStats> {
		const entries = await this.scanCacheEntries(false);
		const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
		return {
			dir: this.cacheDir,
			files: entries.length,
			bytes,
			maxBytes: this.cacheMaxBytes,
			hits: this.hits,
			misses: this.misses,
		};
	}

	/**
	 * Tracks cached disk usage incrementally in O(1) per put/fill and triggers a
	 * coalesced eviction scan only on initial calibration, when `estimatedBytes > cacheMaxBytes`,
	 * or periodically after significant new bytes are written (avoiding O(N²) directory walks).
	 * After a scan that couldn't get under the cap, only the periodic scan runs, so fills while readers hold
	 * many entries don't each list the whole cache.
	 */
	private async noteCachedBytesAdded(addedBytes: number): Promise<void> {
		if (this.cacheMaxBytes <= 0) return;
		const shared = this.shared;
		const delta = Math.max(0, addedBytes);
		shared.bytesAddedTotal += delta;
		if (shared.estimatedBytes === undefined) {
			await this.evictIfNeeded();
			return;
		}
		shared.estimatedBytes += delta;
		shared.bytesAddedSinceScan += delta;
		const periodicResyncBytes = Math.max(4 * 1024 * 1024, Math.floor(this.cacheMaxBytes * 0.2));
		if (
			(shared.estimatedBytes > this.cacheMaxBytes && !this.lastScanStillHolds()) ||
			shared.bytesAddedSinceScan >= periodicResyncBytes
		) {
			await this.evictIfNeeded();
		}
	}

	/**
	 * Evicts the oldest entries of every storage location under `cacheDir` until the total fits within
	 * `cacheMaxBytes`, skipping entries a read is using. Scans in one process run one at a time; a caller that waited
	 * for another cache's scan still applies its own cap.
	 */
	async evictIfNeeded(): Promise<number> {
		if (this.cacheMaxBytes <= 0) return 0;
		const shared = this.shared;
		if (shared.pendingEviction !== undefined) {
			while (shared.pendingEviction !== undefined) {
				await shared.pendingEviction.catch(() => 0);
			}
			// The scan this waited for has just listed every entry: when it couldn't get under the cap, running another
			// now would find the same entries in use, unless its cap was larger or the reads using them have ended.
			if (
				shared.estimatedBytes !== undefined &&
				(shared.estimatedBytes <= this.capToScanFor() || this.lastScanStillHolds())
			) {
				return 0;
			}
		}
		const cap = this.capToScanFor();
		const owedBefore = shared.overCapAfterScan;
		const run = (async (): Promise<number> => {
			let totalRemoved = 0;
			for (let pass = 0; pass < 3; pass += 1) {
				const addedBefore = shared.bytesAddedTotal;
				const entries = await this.scanCacheEntries(true);
				let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
				const skipped: string[] = [];
				if (totalBytes > cap) {
					const targetBytes = Math.floor(cap * 0.85);
					entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
					for (const entry of entries) {
						if (totalBytes <= targetBytes) break;
						if (shared.pins.has(entry.path)) {
							skipped.push(entry.path);
							continue;
						}
						try {
							await unlink(entry.path);
							totalBytes -= entry.size;
							totalRemoved += 1;
						} catch {
							// Ignore concurrent deletion.
						}
					}
				}
				const addedDuringScan = shared.bytesAddedTotal - addedBefore;
				// Fills that landed after the scan listed their directory aren't in its total: count them, scan again.
				shared.estimatedBytes = Math.max(0, totalBytes) + addedDuringScan;
				shared.bytesAddedSinceScan = 0;
				// An entry skipped because a read held it may have been let go while this pass went on, by a read on a
				// cache with a larger cap that won't scan for this one: scan again for this cap.
				const freedSince = skipped.some((path) => !shared.pins.has(path));
				if ((addedDuringScan === 0 && !freedSince) || shared.estimatedBytes <= cap) break;
			}
			// A smaller cap an earlier scan still owes stays owed until a scan gets under it.
			const left = shared.estimatedBytes ?? 0;
			shared.overCapAfterScan =
				owedBefore !== undefined && owedBefore < cap && left > owedBefore
					? owedBefore
					: left > cap
						? cap
						: undefined;
			return totalRemoved;
		})().finally(() => {
			if (shared.pendingEviction === run) {
				shared.pendingEviction = undefined;
			}
		});
		shared.pendingEviction = run;
		return run;
	}

	/**
	 * Lists the cached objects of every storage location under `cacheDir`. Only real directories named like a
	 * location and a shard, and regular files named like a digest, count; links are never followed. With
	 * `removeStaleStaging`, staging files a crashed process left behind for over a day are deleted.
	 */
	private async scanCacheEntries(removeStaleStaging: boolean): Promise<CacheEntry[]> {
		const entries: CacheEntry[] = [];
		const root = await boundCacheRoot(this.cacheDir);
		if (root === undefined) return entries;
		const storesDir = join(root, "stores");
		if (!(await isRealDirectory(storesDir))) return entries;
		for (const location of await readdirIfPresent(storesDir)) {
			if (!location.isDirectory() || !HEX64.test(location.name)) continue;
			const locationDir = join(storesDir, location.name);
			for (const shard of await readdirIfPresent(locationDir)) {
				if (!shard.isDirectory() || !HEX2.test(shard.name)) continue;
				const shardDir = join(locationDir, shard.name);
				for (const file of await readdirIfPresent(shardDir).catch(() => [])) {
					if (!file.isFile()) continue;
					const fullPath = join(shardDir, file.name);
					const info = await lstat(fullPath).catch(() => undefined);
					if (!info?.isFile()) continue;
					if (HEX64.test(file.name) && file.name.startsWith(shard.name)) {
						entries.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
					} else if (
						removeStaleStaging &&
						STAGING_PREFIXES.some((prefix) => file.name.startsWith(prefix)) &&
						!this.shared.pins.has(fullPath) &&
						Date.now() - info.mtimeMs > STALE_STAGING_MS
					) {
						await unlink(fullPath).catch(() => {});
					}
				}
			}
		}
		return entries;
	}
}
