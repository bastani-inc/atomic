/**
 * Content-addressed local read-through disk cache for SnapshotObjectStore.
 *
 * Modeled on kopia's content cache:
 * - Every cached file enters the cache ONLY after a full download to a temporary file,
 *   full SHA-256 verification, fsync, and atomic rename, so every read is checksum-verified.
 * - Range reads on content-addressed objects are served strictly from verified cached bytes.
 * - Corrupt local cache entries are evicted automatically and re-fetched from the origin store.
 * - LRU eviction keeps total cache bytes bounded by `cacheMaxBytes`.
 */

import { constants } from "node:fs";
import { copyFile, mkdir, readdir, readFile, stat, unlink, utimes } from "node:fs/promises";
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

function isErrno(error: unknown, ...codes: readonly string[]): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && codes.includes(code);
}

export class CachedSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType: SnapshotStorageKind;
	readonly url: string;
	readonly usesHostCredential?: boolean;
	private readonly inner: SnapshotObjectStore;
	private readonly cacheDir: string;
	private readonly objectsDir: string;
	private readonly cacheMaxBytes: number;
	private readonly writeThrough: boolean;
	private hits = 0;
	private misses = 0;
	private readonly inFlightFills = new Map<string, Promise<boolean>>();
	private estimatedBytes: number | undefined;
	private bytesAddedSinceScan = 0;
	private pendingEviction: Promise<number> | undefined;
	private evictionNeedsRescan = false;

	constructor(inner: SnapshotObjectStore, options: CachedSnapshotObjectStoreOptions) {
		this.inner = inner;
		this.storageType = inner.storageType;
		this.url = inner.url;
		this.usesHostCredential = inner.usesHostCredential;
		this.cacheDir = resolve(options.cacheDir);
		this.objectsDir = join(this.cacheDir, "objects");
		this.cacheMaxBytes = Math.max(0, options.cacheMaxBytes ?? DEFAULT_SNAPSHOT_CACHE_MAX_BYTES);
		this.writeThrough = options.writeThrough ?? true;
	}

	private cachePathFor(sha256: string): string {
		return join(this.objectsDir, sha256.slice(0, 2), sha256);
	}

	private async touchCacheEntry(path: string): Promise<void> {
		const now = new Date();
		await utimes(path, now, now).catch(() => {});
	}

	private async readVerifiedCacheFile(sha256: string, key: string, signal?: AbortSignal): Promise<string | undefined> {
		const path = this.cachePathFor(sha256);
		let fileSize = 0;
		try {
			const st = await stat(path);
			if (!st.isFile()) return undefined;
			fileSize = st.size;
			await verifyFileIntegrity(path, {
				expectedSha256: sha256,
				storageUrl: this.url,
				key,
				signal,
			});
			await this.touchCacheEntry(path);
			return path;
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
			if (error instanceof SnapshotStoreError && error.code === "corrupt") {
				// Evict corrupted local cache file so caller re-fetches clean bytes from origin.
				await unlink(path).catch(() => {});
				if (this.estimatedBytes !== undefined && fileSize > 0) {
					this.estimatedBytes = Math.max(0, this.estimatedBytes - fileSize);
				}
				return undefined;
			}
			return undefined;
		}
	}

	private async ensureCached(key: string, sha256: string, signal?: AbortSignal): Promise<string | undefined> {
		const existing = await this.readVerifiedCacheFile(sha256, key, signal);
		if (existing !== undefined) {
			this.hits += 1;
			return existing;
		}
		this.misses += 1;
		const path = this.cachePathFor(sha256);
		let pending = this.inFlightFills.get(sha256);
		if (pending === undefined) {
			pending = (async () => {
				await mkdir(dirname(path), { recursive: true, mode: 0o700 });
				const found = await this.inner.getToFile(key, path, { expectedSha256: sha256, sync: false, signal });
				if (found) {
					const st = await stat(path).catch(() => undefined);
					await this.noteCachedBytesAdded(st?.size ?? 0);
				}
				return found;
			})().finally(() => {
				if (this.inFlightFills.get(sha256) === pending) {
					this.inFlightFills.delete(sha256);
				}
			});
			this.inFlightFills.set(sha256, pending);
		}
		const fetched = await pending;
		if (!fetched) return undefined;
		return path;
	}

	async putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		const result = await this.inner.putIfAbsent(key, source, options);
		if (
			key !== ".atomic-probe" &&
			this.writeThrough &&
			this.cacheMaxBytes > 0 &&
			options.size <= this.cacheMaxBytes
		) {
			const cacheSha = sha256FromDataObjectKey(key) ?? options.sha256;
			await this.populateCacheBestEffort(key, cacheSha, source, options.signal);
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
			const existing = await stat(path).catch(() => undefined);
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

	head(key: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined> {
		return this.inner.head(key, options);
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		if (key === ".atomic-probe") {
			return this.inner.get(key, options);
		}
		const cacheSha =
			options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		if (cacheSha === undefined || this.cacheMaxBytes === 0) {
			if (options?.range !== undefined && cacheSha !== undefined) {
				// Even with cacheMaxBytes=0, verify full object before slicing range so no unverified byte is returned.
				const full = await this.inner.get(key, { expectedSha256: cacheSha, signal: options.signal });
				if (full === undefined) return undefined;
				const { start, endInclusive } = options.range;
				if (start >= full.byteLength) return new Uint8Array(0);
				return full.subarray(start, Math.min(endInclusive + 1, full.byteLength));
			}
			return this.inner.get(key, options);
		}

		const cachedPath = await this.ensureCached(key, cacheSha, options?.signal);
		if (cachedPath === undefined) return undefined;

		if (options?.range !== undefined) {
			return readFileByteRange(cachedPath, options.range, this.url, key, options.signal);
		}
		const raw = await readFile(cachedPath);
		const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
		if (sha256Bytes(bytes) !== cacheSha) {
			await unlink(cachedPath).catch(() => {});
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
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		if (key === ".atomic-probe") {
			return this.inner.getToFile(key, destPath, options);
		}
		const cacheSha =
			options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		if (cacheSha === undefined || this.cacheMaxBytes === 0) {
			return this.inner.getToFile(key, destPath, options);
		}
		const cachedPath = await this.ensureCached(key, cacheSha, options?.signal);
		if (cachedPath === undefined) return false;
		await mkdir(dirname(destPath), { recursive: true });
		// Prefer reflink/copy to temp file beside destPath + atomic rename so destPath is never half-written.
		const tempDest = join(
			dirname(destPath),
			`.atomic-cache-copy-${Date.now()}-${Math.random().toString(16).slice(2)}`,
		);
		try {
			await copyFile(cachedPath, tempDest, constants.COPYFILE_FICLONE).catch(() => copyFile(cachedPath, tempDest));
			const { rename } = await import("node:fs/promises");
			await rename(tempDest, destPath);
			return true;
		} catch (error) {
			await unlink(tempDest).catch(() => {});
			throw error;
		}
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

	writeProbe(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
		if (typeof this.inner.writeProbe === "function") {
			return this.inner.writeProbe(payload, signal);
		}
		throw new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			operation: "writeProbe",
			summary: `Snapshot storage ${this.url} does not implement fixed-key writeProbe`,
			hint: "Implement writeProbe() on custom SnapshotObjectStore providers.",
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

	private async scanCacheEntries(): Promise<
		{ readonly path: string; readonly size: number; readonly mtimeMs: number }[]
	> {
		const entries: { readonly path: string; readonly size: number; readonly mtimeMs: number }[] = [];
		let shards: import("node:fs").Dirent[];
		try {
			shards = await readdir(this.objectsDir, { withFileTypes: true });
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return entries;
			throw error;
		}
		for (const shard of shards) {
			if (!shard.isDirectory()) continue;
			const shardDir = join(this.objectsDir, shard.name);
			let files: import("node:fs").Dirent[];
			try {
				files = await readdir(shardDir, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const file of files) {
				if (!file.isFile() || file.name.startsWith(".atomic-tmp-")) continue;
				const fullPath = join(shardDir, file.name);
				try {
					const st = await stat(fullPath);
					entries.push({ path: fullPath, size: st.size, mtimeMs: st.mtimeMs });
				} catch {
					// Ignore races during concurrent eviction.
				}
			}
		}
		return entries;
	}
}
