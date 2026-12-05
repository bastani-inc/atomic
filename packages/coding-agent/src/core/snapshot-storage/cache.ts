/**
 * Content-addressed local read-through disk cache for SnapshotObjectStore.
 *
 * Modeled on kopia's content cache, with restic's one cache space per repository:
 * - Every storage location gets its own space, `<cacheDir>/stores/<snapshotCacheNamespace(inner)>/`,
 *   so stores that share `cacheDir` never read each other's entries.
 * - Every cached file enters the cache ONLY after a full download to a temporary file,
 *   full SHA-256 verification, and atomic rename (`ChecksumVerifiedOnRead`).
 * - Keys and expected digests are validated before any cache path is built.
 * - Range reads on content-addressed objects are served strictly from verified cached bytes.
 * - Corrupt local cache entries are evicted automatically and re-fetched from the origin store.
 * - LRU eviction keeps the total bytes of every space under `cacheDir` bounded by `cacheMaxBytes`.
 */

import { constants, type Dirent } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rename, stat, unlink, utimes } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { SnapshotStoreError } from "./errors.js";
import {
	iterateSourceChunks,
	readFileByteRange,
	sha256Bytes,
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
	| { readonly kind: "bypass" };

function isErrno(error: unknown, ...codes: readonly string[]): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && codes.includes(code);
}

/** Storage health probes write and read these keys; their answers must always come from the store itself. */
function isProbeKey(key: string): boolean {
	return key === ".atomic-probe" || key.startsWith(".probe/");
}

/** Real subdirectories of `dir` (links excluded); none when `dir` is missing. */
async function listSubdirectories(dir: string): Promise<string[]> {
	let children: Dirent[];
	try {
		children = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		if (isErrno(error, "ENOENT", "ENOTDIR")) return [];
		throw error;
	}
	return children.filter((child) => child.isDirectory()).map((child) => join(dir, child.name));
}

export class CachedSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType: SnapshotStorageKind;
	readonly url: string;
	readonly cacheNamespace?: string;
	readonly usesHostCredential?: boolean;
	readonly writeProbe?: (payload: Uint8Array, signal?: AbortSignal) => Promise<void>;
	private readonly inner: SnapshotObjectStore;
	private readonly cacheDir: string;
	private readonly storesDir: string;
	private readonly namespaceDir: string;
	private readonly cacheMaxBytes: number;
	private readonly writeThrough: boolean;
	private hits = 0;
	private misses = 0;
	private readonly inFlightFills = new Map<string, Promise<boolean>>();
	/** Entries handed to a reader that has not finished with them; eviction leaves them alone. */
	private readonly pins = new Map<string, number>();
	private readonly realDirs = new Set<string>();
	private estimatedBytes: number | undefined;
	private bytesAddedSinceScan = 0;
	private pendingEviction: Promise<number> | undefined;
	private evictionNeedsRescan = false;

	constructor(inner: SnapshotObjectStore, options: CachedSnapshotObjectStoreOptions) {
		this.inner = inner;
		this.storageType = inner.storageType;
		this.url = inner.url;
		this.cacheNamespace = inner.cacheNamespace;
		this.usesHostCredential = inner.usesHostCredential;
		const innerWriteProbe = inner.writeProbe;
		if (typeof innerWriteProbe === "function") {
			this.writeProbe = (payload, signal) => innerWriteProbe.call(inner, payload, signal);
		}
		this.cacheDir = resolve(options.cacheDir);
		this.storesDir = join(this.cacheDir, "stores");
		this.namespaceDir = join(this.storesDir, snapshotCacheNamespace(inner));
		this.cacheMaxBytes = Math.max(0, options.cacheMaxBytes ?? DEFAULT_SNAPSHOT_CACHE_MAX_BYTES);
		this.writeThrough = options.writeThrough ?? true;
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

	/** A cache entry answers only for its own content address: a data key naming other content goes to the store. */
	private usesCache(key: string, digest: string | undefined): digest is string {
		if (digest === undefined || this.cacheMaxBytes === 0 || isProbeKey(key)) return false;
		const keyDigest = sha256FromDataObjectKey(key);
		return keyDigest === undefined || keyDigest === digest;
	}

	private cachePathFor(sha256: string): string {
		return join(this.namespaceDir, sha256.slice(0, 2), sha256);
	}

	/**
	 * Creates `dir` one level at a time below the cache root and confirms every level is a real directory,
	 * so a link planted inside the cache can never send a read, write or unlink outside it.
	 */
	private async ensureRealCacheDir(dir: string): Promise<boolean> {
		if (this.realDirs.has(dir)) return true;
		try {
			await mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
			for (const level of [this.storesDir, this.namespaceDir, dir]) {
				await mkdir(level, { mode: 0o700 }).catch((error: unknown) => {
					if (!isErrno(error, "EEXIST")) throw error;
				});
				if (!(await lstat(level)).isDirectory()) return false;
			}
		} catch {
			// An unusable cache directory only costs the cache: reads go to the store.
			return false;
		}
		this.realDirs.add(dir);
		return true;
	}

	private async touchCacheEntry(path: string): Promise<void> {
		const now = new Date();
		await utimes(path, now, now).catch(() => {});
	}

	private async readVerifiedCacheFile(
		path: string,
		sha256: string,
		key: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		let fileSize = 0;
		try {
			const info = await lstat(path);
			if (!info.isFile()) return false;
			fileSize = info.size;
			await verifyFileIntegrity(path, {
				expectedSha256: sha256,
				storageUrl: this.url,
				key,
				signal,
			});
			await this.touchCacheEntry(path);
			return true;
		} catch (error) {
			if (error instanceof SnapshotStoreError && error.code === "corrupt") {
				// Evict corrupted local cache file so caller re-fetches clean bytes from origin.
				await unlink(path).catch(() => {});
				if (this.estimatedBytes !== undefined && fileSize > 0) {
					this.estimatedBytes = Math.max(0, this.estimatedBytes - fileSize);
				}
			}
			return false;
		}
	}

	/**
	 * Runs `use` on the verified cache file for `sha256`, filling it from the store on a miss. The entry stays
	 * pinned against eviction until `use` settles; an object larger than `cacheMaxBytes` is then deleted, never kept.
	 */
	private async withCachedFile<T>(
		key: string,
		sha256: string,
		signal: AbortSignal | undefined,
		use: (path: string) => Promise<T>,
	): Promise<CacheUse<T>> {
		const path = this.cachePathFor(sha256);
		if (!(await this.ensureRealCacheDir(dirname(path)))) return { kind: "bypass" };
		this.pins.set(path, (this.pins.get(path) ?? 0) + 1);
		try {
			if (await this.readVerifiedCacheFile(path, sha256, key, signal)) {
				this.hits += 1;
			} else {
				this.misses += 1;
				if (!(await this.fill(key, sha256, path, signal))) return { kind: "missing" };
			}
			try {
				return { kind: "used", value: await use(path) };
			} catch (error) {
				// Another store or process sharing cacheDir evicted the entry after it was verified.
				if (isErrno(error, "ENOENT")) return { kind: "bypass" };
				throw error;
			}
		} finally {
			await this.unpin(path);
		}
	}

	private fill(key: string, sha256: string, path: string, signal: AbortSignal | undefined): Promise<boolean> {
		const fillId = `${sha256}\0${key}`;
		let pending = this.inFlightFills.get(fillId);
		if (pending === undefined) {
			pending = (async () => {
				const found = await this.inner.getToFile(key, path, { expectedSha256: sha256, sync: false, signal });
				if (found) {
					const size = (await stat(path).catch(() => undefined))?.size ?? 0;
					// An object over the cap is handed out once and never kept, so it must not evict other entries.
					if (size <= this.cacheMaxBytes) await this.noteCachedBytesAdded(size);
				}
				return found;
			})().finally(() => {
				if (this.inFlightFills.get(fillId) === pending) {
					this.inFlightFills.delete(fillId);
				}
			});
			this.inFlightFills.set(fillId, pending);
		}
		return pending;
	}

	private async unpin(path: string): Promise<void> {
		const remaining = (this.pins.get(path) ?? 1) - 1;
		if (remaining > 0) {
			this.pins.set(path, remaining);
			return;
		}
		this.pins.delete(path);
		const info = await lstat(path).catch(() => undefined);
		if (info?.isFile() && info.size > this.cacheMaxBytes) {
			await unlink(path).catch(() => {});
		} else if (this.estimatedBytes !== undefined && this.estimatedBytes > this.cacheMaxBytes) {
			// Pinned entries were skipped while in use; bring what is kept back under the cap.
			await this.evictIfNeeded();
		}
	}

	async putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		assertSha256Hex(options.sha256, this.url, key);
		const result = await this.inner.putIfAbsent(key, source, options);
		if (
			this.writeThrough &&
			this.cacheMaxBytes > 0 &&
			options.size <= this.cacheMaxBytes &&
			this.usesCache(key, options.sha256)
		) {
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
		const path = this.cachePathFor(sha256);
		try {
			if (!(await this.ensureRealCacheDir(dirname(path)))) return;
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
		const digest = this.requestDigest(key, options?.expectedSha256);
		if (!this.usesCache(key, digest)) {
			return this.getFromStore(key, digest, options);
		}
		const result = await this.withCachedFile(key, digest, options?.signal, async (path) => {
			if (options?.range !== undefined) {
				return readFileByteRange(path, options.range, this.url, key, options.signal);
			}
			const raw = await readFile(path);
			const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
			if (sha256Bytes(bytes) !== digest) {
				await unlink(path).catch(() => {});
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
		if (result.kind === "bypass") return this.getFromStore(key, digest, options);
		return result.value;
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		const digest = this.requestDigest(key, options?.expectedSha256);
		if (!this.usesCache(key, digest)) {
			return this.inner.getToFile(key, destPath, options);
		}
		const result = await this.withCachedFile(key, digest, options?.signal, async (path) => {
			await mkdir(dirname(destPath), { recursive: true });
			// Prefer reflink/copy to temp file beside destPath + atomic rename so destPath is never half-written.
			const tempDest = join(
				dirname(destPath),
				`.atomic-cache-copy-${Date.now()}-${Math.random().toString(16).slice(2)}`,
			);
			try {
				await copyFile(path, tempDest, constants.COPYFILE_FICLONE).catch(() => copyFile(path, tempDest));
				await rename(tempDest, destPath);
			} catch (error) {
				await unlink(tempDest).catch(() => {});
				throw error;
			}
			return true;
		});
		if (result.kind === "missing") return false;
		if (result.kind === "bypass") return this.inner.getToFile(key, destPath, options);
		return result.value;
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
		const entries = await this.scanCacheEntries();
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
	 */
	private async noteCachedBytesAdded(addedBytes: number): Promise<void> {
		if (this.cacheMaxBytes <= 0) return;
		const delta = Math.max(0, addedBytes);
		if (this.estimatedBytes === undefined) {
			await this.evictIfNeeded();
			return;
		}
		this.estimatedBytes += delta;
		this.bytesAddedSinceScan += delta;
		const periodicResyncBytes = Math.max(4 * 1024 * 1024, Math.floor(this.cacheMaxBytes * 0.2));
		if (this.estimatedBytes > this.cacheMaxBytes || this.bytesAddedSinceScan >= periodicResyncBytes) {
			await this.evictIfNeeded();
		}
	}

	/** Evicts oldest cached entries until total disk usage fits within `cacheMaxBytes` (coalescing concurrent calls). */
	async evictIfNeeded(): Promise<number> {
		if (this.cacheMaxBytes <= 0) return 0;
		if (this.pendingEviction !== undefined) {
			this.evictionNeedsRescan = true;
			return this.pendingEviction;
		}
		const run = (async (): Promise<number> => {
			let totalRemoved = 0;
			for (;;) {
				this.evictionNeedsRescan = false;
				const entries = await this.scanCacheEntries();
				let totalBytes = entries.reduce((sum, entry) => sum + entry.size, 0);
				if (totalBytes > this.cacheMaxBytes) {
					const targetBytes = Math.floor(this.cacheMaxBytes * 0.85);
					entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
					for (const entry of entries) {
						if (totalBytes <= targetBytes) break;
						if (this.pins.has(entry.path)) continue;
						try {
							await unlink(entry.path);
							totalBytes -= entry.size;
							totalRemoved += 1;
						} catch {
							// Ignore concurrent deletion.
						}
					}
				}
				this.estimatedBytes = Math.max(0, totalBytes);
				this.bytesAddedSinceScan = 0;
				if (!this.evictionNeedsRescan || this.estimatedBytes <= this.cacheMaxBytes) {
					break;
				}
			}
			return totalRemoved;
		})().finally(() => {
			if (this.pendingEviction === run) {
				this.pendingEviction = undefined;
			}
		});
		this.pendingEviction = run;
		return run;
	}

	/** Lists the cached objects of every storage location under `cacheDir`; links are never followed. */
	private async scanCacheEntries(): Promise<
		{ readonly path: string; readonly size: number; readonly mtimeMs: number }[]
	> {
		const entries: { readonly path: string; readonly size: number; readonly mtimeMs: number }[] = [];
		for (const namespaceDir of await listSubdirectories(this.storesDir)) {
			for (const shardDir of await listSubdirectories(namespaceDir)) {
				let files: Dirent[];
				try {
					files = await readdir(shardDir, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const file of files) {
					if (!file.isFile() || file.name.startsWith(".atomic-tmp-")) continue;
					const fullPath = join(shardDir, file.name);
					try {
						const st = await lstat(fullPath);
						if (st.isFile()) entries.push({ path: fullPath, size: st.size, mtimeMs: st.mtimeMs });
					} catch {
						// Ignore races during concurrent eviction.
					}
				}
			}
		}
		return entries;
	}
}
