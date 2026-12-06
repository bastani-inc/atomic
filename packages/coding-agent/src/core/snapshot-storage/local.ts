/**
 * Local filesystem snapshot object store (`file://` — explicit configuration only).
 *
 * Implements the full SnapshotObjectStore contract with:
 * - Strict path confinement under the configured root directory (rejecting traversal and escaping symlinks).
 * - Atomic no-replace conditional create (temp file -> SHA-256 verify -> fsync -> hardlink/COPYFILE_EXCL -> dir fsync).
 * - Atomic conditional delete for GC safety (rename to `.trash/` -> re-stat mtime/etag -> restore if touched -> unlink).
 * - Atomic compare-and-swap for chain heads under a short-lived exclusive lock file.
 */

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	copyFile,
	link,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	stat,
	unlink,
	utimes,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { SnapshotStoreError } from "./errors.js";
import { sleepAbortable } from "./retry.js";
import {
	hashFileStreaming,
	iterateSourceChunks,
	readFileByteRange,
	sha256Bytes,
	syncDirectoryBestEffort,
	verifyFileIntegrity,
	writeStreamToFileAtomic,
} from "./stream-utils.js";
import {
	assertSha256Hex,
	type CompareAndSwapHeadOptions,
	type CompareAndSwapHeadResult,
	chainHeadObjectKey,
	type SnapshotByteSource,
	type SnapshotChainHead,
	type SnapshotChainHeadState,
	type SnapshotDeleteFailure,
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
	type SnapshotTouchOptions,
	sha256FromDataObjectKey,
	validateRelativeKey,
	validateRelativePrefix,
} from "./types.js";

const INTERNAL_DIRS = new Set([".tmp", ".trash", ".locks"]);
const PROBE_KEY = ".atomic-probe";
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_TIMEOUT_MS = 10_000;
const DEFAULT_PAGE_SIZE = 1000;
const STREAM_CHUNK_BYTES = 1024 * 1024;

function formatLocalEtag(info: { readonly ino: number; readonly size: number; readonly mtimeMs: number }): string {
	return `"local-${info.ino}-${info.size}-${Math.trunc(info.mtimeMs * 1000)}"`;
}

function isErrno(error: unknown, ...codes: readonly string[]): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && codes.includes(code);
}

/**
 * Attempts to publish `tmpPath` at `destPath` ONLY if `destPath` does not exist.
 * Returns `true` if created (cleaning up `tmpPath`), or `false` if `destPath` already existed (`EEXIST`).
 * On `EEXIST`, leaves `tmpPath` intact so the caller can perform an atomic conditional repair if the
 * existing CAS object is corrupt, and must unlink `tmpPath` in a `finally` block.
 */
async function publishExclusiveKeepTmpOnConflict(tmpPath: string, destPath: string): Promise<boolean> {
	try {
		await link(tmpPath, destPath);
		await unlink(tmpPath).catch(() => {});
		return true;
	} catch (error) {
		if (isErrno(error, "EEXIST")) {
			return false;
		}
		// Some filesystems (e.g. FAT/FUSE/Windows shares) forbid hard links; fall back to COPYFILE_EXCL.
		if (isErrno(error, "EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EINVAL")) {
			try {
				await copyFile(tmpPath, destPath, constants.COPYFILE_EXCL);
				await unlink(tmpPath).catch(() => {});
				return true;
			} catch (copyError) {
				if (isErrno(copyError, "EEXIST")) return false;
				await unlink(tmpPath).catch(() => {});
				throw copyError;
			}
		}
		await unlink(tmpPath).catch(() => {});
		throw error;
	}
}

export class LocalSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType = "local" as const;
	readonly url: string;
	readonly usesHostCredential = false;
	readonly rootDir: string;
	private resolvedRoot?: string;

	constructor(rootDir: string, canonicalUrl?: string) {
		this.rootDir = resolve(rootDir);
		const normalized = this.rootDir.replaceAll("\\", "/");
		this.url = canonicalUrl ?? (normalized.startsWith("/") ? `file://${normalized}` : `file:///${normalized}`);
	}

	private async ensureRoot(): Promise<string> {
		if (this.resolvedRoot !== undefined) return this.resolvedRoot;
		await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
		this.resolvedRoot = await realpath(this.rootDir);
		return this.resolvedRoot;
	}

	private async resolveConfinedPath(key: string): Promise<string> {
		validateRelativeKey(key, this.url);
		const root = await this.ensureRoot();
		const target = resolve(root, ...key.split("/"));
		const rel = relative(root, target);
		if (rel === "" || rel.startsWith("..") || rel.includes(`..${sep}`)) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl: this.url,
				key,
				summary: `Key "${key}" resolves outside local snapshot storage root`,
				hint: "Use relative keys without traversal segments.",
				retryable: false,
			});
		}
		// Guard against symlinks inside the root escaping outside the storage prefix.
		let current = root;
		for (const segment of key.split("/")) {
			current = join(current, segment);
			try {
				const st = await lstat(current);
				if (st.isSymbolicLink()) {
					throw new SnapshotStoreError({
						code: "invalid-key",
						storageUrl: this.url,
						key,
						summary: `Symbolic link encountered along local snapshot storage key "${key}"`,
						hint: "Snapshot storage directories must not contain symlinks.",
						retryable: false,
					});
				}
			} catch (error) {
				if (isErrno(error, "ENOENT")) break;
				throw error;
			}
		}
		return target;
	}

	async putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		return this.reportFullDisk("putIfAbsent", key, () => this.putIfAbsentOnDisk(key, source, options));
	}

	private async putIfAbsentOnDisk(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256 = assertSha256Hex(options.sha256, this.url);
		const destPath = await this.resolveConfinedPath(key);
		const parentDir = dirname(destPath);
		await mkdir(parentDir, { recursive: true, mode: 0o700 });

		const tmpDir = join(await this.ensureRoot(), ".tmp");
		await mkdir(tmpDir, { recursive: true, mode: 0o700 });
		const tmpPath = join(tmpDir, `.put-${randomUUID()}`);

		const handle = await open(tmpPath, "wx", 0o600);
		let closed = false;
		let bytes = 0;
		let actualSha256 = "";
		try {
			const { createHash } = await import("node:crypto");
			const hash = createHash("sha256");
			for await (const chunk of iterateSourceChunks(source, STREAM_CHUNK_BYTES, options.signal)) {
				options.signal?.throwIfAborted();
				if (chunk.data.byteLength > 0) {
					hash.update(chunk.data);
					let written = 0;
					while (written < chunk.data.byteLength) {
						const res = await handle.write(chunk.data, written, chunk.data.byteLength - written);
						written += res.bytesWritten;
					}
					bytes += chunk.data.byteLength;
				}
			}
			actualSha256 = hash.digest("hex");
			if (bytes !== options.size) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `Byte length mismatch uploading "${key}": declared ${options.size} bytes, actual ${bytes}`,
					hint: "Ensure the payload size matches before uploading.",
					retryable: false,
				});
			}
			if (actualSha256 !== expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "putIfAbsent",
					summary: `SHA-256 mismatch uploading "${key}": expected ${expectedSha256}, actual ${actualSha256}`,
					hint: "The payload changed or was corrupted before upload; aborting write.",
					retryable: false,
				});
			}
			await handle.sync();
			await handle.close();
			closed = true;
		} catch (error) {
			if (!closed) await handle.close().catch(() => {});
			await unlink(tmpPath).catch(() => {});
			throw error;
		}

		const created = await publishExclusiveKeepTmpOnConflict(tmpPath, destPath);
		if (created) {
			await syncDirectoryBestEffort(parentDir);
			const st = await stat(destPath);
			return {
				created: true,
				bytes: st.size,
				etag: formatLocalEtag(st),
				lastModified: st.mtime,
				storeNow: new Date(),
			};
		}

		// Object already exists: verify existing content matches size + SHA-256.
		// Never trust existence alone! For content-addressed keys (`data/sha256/...`),
		// atomically repair a corrupt existing file via conditional rename (no delete on hot path).
		try {
			const existing = await verifyFileIntegrity(destPath, {
				expectedSha256,
				expectedSize: options.size,
				storageUrl: this.url,
				key,
				signal: options.signal,
			});
			const st = await stat(destPath);
			return {
				created: false,
				bytes: existing.bytes,
				etag: formatLocalEtag(st),
				lastModified: st.mtime,
				storeNow: new Date(),
			};
		} catch (error) {
			if (
				error instanceof SnapshotStoreError &&
				error.code === "corrupt" &&
				sha256FromDataObjectKey(key) === expectedSha256
			) {
				const badStat = await stat(destPath).catch(() => undefined);
				const badEtag = badStat ? formatLocalEtag(badStat) : undefined;
				// Re-check before replacing so we only overwrite the observed corrupt file version.
				const currentStat = await stat(destPath).catch(() => undefined);
				if (badEtag !== undefined && currentStat !== undefined && formatLocalEtag(currentStat) === badEtag) {
					await rename(tmpPath, destPath);
					await syncDirectoryBestEffort(parentDir);
					const verified = await verifyFileIntegrity(destPath, {
						expectedSha256,
						expectedSize: options.size,
						storageUrl: this.url,
						key,
						signal: options.signal,
					});
					const st = await stat(destPath);
					return {
						created: true,
						bytes: verified.bytes,
						etag: formatLocalEtag(st),
						lastModified: st.mtime,
						storeNow: new Date(),
					};
				}
				// Concurrent writer changed the file; re-verify before deciding.
				const rechecked = await verifyFileIntegrity(destPath, {
					expectedSha256,
					expectedSize: options.size,
					storageUrl: this.url,
					key,
					signal: options.signal,
				});
				const st = await stat(destPath);
				return {
					created: false,
					bytes: rechecked.bytes,
					etag: formatLocalEtag(st),
					lastModified: st.mtime,
					storeNow: new Date(),
				};
			}
			throw error;
		} finally {
			await unlink(tmpPath).catch(() => {});
		}
	}

	async head(key: string, options?: { readonly signal?: AbortSignal }): Promise<SnapshotObjectMeta | undefined> {
		options?.signal?.throwIfAborted();
		const target = await this.resolveConfinedPath(key);
		try {
			const st = await stat(target);
			if (!st.isFile()) return undefined;
			return {
				key,
				size: st.size,
				lastModified: st.mtime,
				etag: formatLocalEtag(st),
				sha256: sha256FromDataObjectKey(key),
				storeNow: new Date(),
			};
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
			throw this.wrapFsError("head", key, error);
		}
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		options?.signal?.throwIfAborted();
		const target = await this.resolveConfinedPath(key);
		try {
			if (options?.range !== undefined) {
				return await readFileByteRange(target, options.range, this.url, key, options.signal);
			}
			const raw = await readFile(target);
			const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
			const expectedSha256 =
				options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
			if (expectedSha256 !== undefined) {
				const actual = sha256Bytes(bytes);
				if (actual !== expectedSha256) {
					throw new SnapshotStoreError({
						code: "corrupt",
						storageUrl: this.url,
						key,
						operation: "get",
						summary: `Checksum mismatch reading "${key}": expected SHA-256 ${expectedSha256}, got ${actual}`,
						hint: "The local snapshot object is corrupt and was rejected.",
						retryable: false,
					});
				}
			}
			return bytes;
		} catch (error) {
			if (error instanceof SnapshotStoreError) throw error;
			if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
			throw this.wrapFsError("get", key, error);
		}
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		options?.signal?.throwIfAborted();
		const sourcePath = await this.resolveConfinedPath(key);
		let sourceSize: number;
		try {
			const st = await stat(sourcePath);
			if (!st.isFile()) return false;
			sourceSize = st.size;
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return false;
			throw this.wrapFsError("getToFile", key, error);
		}
		const expectedSha256 =
			options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
		const stream = async function* (signal?: AbortSignal): AsyncIterable<Uint8Array> {
			for await (const chunk of iterateSourceChunks(
				{ filePath: sourcePath, size: sourceSize },
				STREAM_CHUNK_BYTES,
				signal,
			)) {
				yield chunk.data;
			}
		};
		await writeStreamToFileAtomic(stream(options?.signal), destPath, {
			expectedSha256,
			storageUrl: this.url,
			key,
			signal: options?.signal,
		});
		return true;
	}

	async listPage(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage> {
		options?.signal?.throwIfAborted();
		const cleanPrefix = validateRelativePrefix(prefix, this.url);
		const root = await this.ensureRoot();
		const pageSize = Math.max(1, options?.pageSize ?? DEFAULT_PAGE_SIZE);
		const cursor = options?.cursor;
		const allKeys: SnapshotObjectMeta[] = [];

		const walk = async (dir: string, relBase: string): Promise<void> => {
			options?.signal?.throwIfAborted();
			let entries: import("node:fs").Dirent[];
			try {
				entries = await readdir(dir, { withFileTypes: true });
			} catch (error) {
				if (isErrno(error, "ENOENT", "ENOTDIR")) return;
				throw this.wrapFsError("list", prefix, error);
			}
			entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			for (const entry of entries) {
				if (relBase === "" && (INTERNAL_DIRS.has(entry.name) || entry.name === PROBE_KEY)) continue;
				if (entry.name.startsWith(".atomic-tmp-")) continue;
				const relKey = relBase === "" ? entry.name : `${relBase}/${entry.name}`;
				if (entry.isDirectory()) {
					if (cleanPrefix !== "" && !cleanPrefix.startsWith(`${relKey}/`) && !relKey.startsWith(cleanPrefix)) {
						continue;
					}
					await walk(join(dir, entry.name), relKey);
				} else if (entry.isFile()) {
					if (cleanPrefix !== "" && !relKey.startsWith(cleanPrefix)) continue;
					if (cursor !== undefined && relKey <= cursor) continue;
					try {
						const st = await stat(join(dir, entry.name));
						allKeys.push({
							key: relKey,
							size: st.size,
							lastModified: st.mtime,
							etag: formatLocalEtag(st),
							sha256: sha256FromDataObjectKey(relKey),
						});
					} catch (error) {
						if (!isErrno(error, "ENOENT")) throw error;
					}
				}
			}
		};

		await walk(root, "");
		allKeys.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
		const page = allKeys.slice(0, pageSize);
		const hasMore = allKeys.length > pageSize;
		return {
			objects: page,
			nextCursor: hasMore ? page.at(-1)?.key : undefined,
			storeNow: new Date(),
		};
	}

	async *list(
		prefix: string,
		options?: { readonly pageSize?: number; readonly signal?: AbortSignal },
	): AsyncIterable<SnapshotObjectMeta> {
		let cursor: string | undefined;
		for (;;) {
			const page = await this.listPage(prefix, { cursor, pageSize: options?.pageSize, signal: options?.signal });
			for (const obj of page.objects) yield obj;
			if (page.nextCursor === undefined) break;
			cursor = page.nextCursor;
		}
	}

	async deleteMany(
		keys: readonly SnapshotDeleteTarget[],
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotDeleteManyResult> {
		const deleted: string[] = [];
		const skippedPrecondition: string[] = [];
		const failed: SnapshotDeleteFailure[] = [];
		const root = await this.ensureRoot();
		const trashDir = join(root, ".trash");

		for (const item of keys) {
			options?.signal?.throwIfAborted();
			const targetSpec = typeof item === "string" ? { key: item } : item;
			let targetPath: string;
			try {
				targetPath = await this.resolveConfinedPath(targetSpec.key);
			} catch (error) {
				failed.push({
					key: targetSpec.key,
					code: error instanceof SnapshotStoreError ? error.code : "invalid-key",
					message: error instanceof Error ? error.message : String(error),
				});
				continue;
			}

			const hasPrecondition = targetSpec.ifMatchEtag !== undefined || targetSpec.ifUnmodifiedSince !== undefined;

			if (!hasPrecondition) {
				try {
					await unlink(targetPath);
					deleted.push(targetSpec.key);
				} catch (error) {
					if (isErrno(error, "ENOENT", "ENOTDIR")) {
						deleted.push(targetSpec.key);
					} else {
						failed.push({
							key: targetSpec.key,
							code: "unreachable",
							message: error instanceof Error ? error.message : String(error),
						});
					}
				}
				continue;
			}

			// Atomic rename-to-trash + re-stat + restore-if-touched avoids check-then-unlink race.
			await mkdir(trashDir, { recursive: true, mode: 0o700 });
			const trashPath = join(trashDir, `${randomUUID()}`);
			try {
				await rename(targetPath, trashPath);
			} catch (error) {
				if (isErrno(error, "ENOENT", "ENOTDIR")) {
					deleted.push(targetSpec.key);
				} else {
					failed.push({
						key: targetSpec.key,
						code: "unreachable",
						message: error instanceof Error ? error.message : String(error),
					});
				}
				continue;
			}

			try {
				const st = await stat(trashPath);
				const currentEtag = formatLocalEtag(st);
				const etagMismatch = targetSpec.ifMatchEtag !== undefined && currentEtag !== targetSpec.ifMatchEtag;
				const modifiedAfter =
					targetSpec.ifUnmodifiedSince !== undefined &&
					st.mtime.getTime() > targetSpec.ifUnmodifiedSince.getTime();
				if (etagMismatch || modifiedAfter) {
					// Restore without overwriting if another writer already recreated the path.
					const restored = await publishExclusiveKeepTmpOnConflict(trashPath, targetPath);
					if (!restored) await unlink(trashPath).catch(() => {});
					await syncDirectoryBestEffort(dirname(targetPath));
					skippedPrecondition.push(targetSpec.key);
				} else {
					await unlink(trashPath).catch(() => {});
					deleted.push(targetSpec.key);
				}
			} catch (error) {
				await unlink(trashPath).catch(() => {});
				failed.push({
					key: targetSpec.key,
					code: "unreachable",
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return { deleted, skippedPrecondition, failed };
	}

	async touch(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		options?.signal?.throwIfAborted();
		const target = await this.resolveConfinedPath(key);
		let st: import("node:fs").Stats;
		try {
			st = await stat(target);
			if (!st.isFile()) return false;
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return false;
			throw this.wrapFsError("touch", key, error);
		}
		if (options?.expectedSha256 !== undefined) {
			const actual = await hashFileStreaming(target, options.signal);
			if (actual.sha256 !== options.expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "touch",
					summary: `Checksum mismatch touching "${key}": expected SHA-256 ${options.expectedSha256}, got ${actual.sha256}`,
					hint: "The existing object does not match the expected hash and was not re-stamped.",
					retryable: false,
				});
			}
		}
		// Advance mtime strictly past the previous value so the local ETag token always rotates,
		// even on filesystems with coarse (10ms or 1s) mtime resolution.
		const prevEtag = formatLocalEtag(st);
		const candidateOffsets = [Math.max(Date.now(), Math.ceil(st.mtimeMs) + 20), Math.ceil(st.mtimeMs) + 1000];
		try {
			for (const nextMs of candidateOffsets) {
				const nextDate = new Date(nextMs);
				await utimes(target, nextDate, nextDate);
				const updated = await stat(target);
				if (formatLocalEtag(updated) !== prevEtag && updated.mtimeMs > st.mtimeMs) {
					return true;
				}
			}
			return true;
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return false;
			throw this.wrapFsError("touch", key, error);
		}
	}

	async getHead(
		chainId: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotChainHeadState | undefined> {
		options?.signal?.throwIfAborted();
		const key = chainHeadObjectKey(chainId);
		const target = await this.resolveConfinedPath(key);
		try {
			const [raw, st] = await Promise.all([readFile(target, "utf8"), stat(target)]);
			const head = JSON.parse(raw) as SnapshotChainHead;
			return {
				head,
				etag: formatLocalEtag(st),
				storeNow: new Date(),
			};
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
			if (error instanceof SyntaxError) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "getHead",
					summary: `Chain head "${key}" is corrupt JSON`,
					hint: "Inspect or repair the chain head object before resuming.",
					retryable: false,
					cause: error,
				});
			}
			throw this.wrapFsError("getHead", key, error);
		}
	}

	async compareAndSwapHead(
		chainId: string,
		nextHead: SnapshotChainHead,
		options: CompareAndSwapHeadOptions,
	): Promise<CompareAndSwapHeadResult> {
		return this.reportFullDisk("compareAndSwapHead", chainId, () =>
			this.compareAndSwapHeadOnDisk(chainId, nextHead, options),
		);
	}

	private async compareAndSwapHeadOnDisk(
		chainId: string,
		nextHead: SnapshotChainHead,
		options: CompareAndSwapHeadOptions,
	): Promise<CompareAndSwapHeadResult> {
		options.signal?.throwIfAborted();
		if (nextHead.generation !== options.expectedHeadGeneration + 1) {
			throw new SnapshotStoreError({
				code: "chain-conflict",
				storageUrl: this.url,
				key: chainHeadObjectKey(chainId),
				operation: "compareAndSwapHead",
				summary: `Invalid chain head generation transition: expected ${options.expectedHeadGeneration + 1}, got ${nextHead.generation}`,
				hint: "Reload the chain head and advance its generation by exactly 1.",
				retryable: false,
			});
		}
		const key = chainHeadObjectKey(chainId);
		const target = await this.resolveConfinedPath(key);
		await mkdir(dirname(target), { recursive: true, mode: 0o700 });

		return this.withHeadLock(chainId, options.signal, async () => {
			let existing: SnapshotChainHeadState | undefined;
			try {
				const [raw, st] = await Promise.all([readFile(target, "utf8"), stat(target)]);
				existing = { head: JSON.parse(raw) as SnapshotChainHead, etag: formatLocalEtag(st) };
			} catch (error) {
				if (!isErrno(error, "ENOENT", "ENOTDIR")) throw this.wrapFsError("compareAndSwapHead", key, error);
			}

			if (options.expectedHeadGeneration === 0) {
				if (existing !== undefined) {
					if (isSameChainHeadWrite(existing.head, nextHead)) {
						return { etag: existing.etag, storeNow: new Date() };
					}
					throw chainConflictError(this.url, key, existing.head);
				}
			} else {
				if (existing === undefined) {
					throw new SnapshotStoreError({
						code: "chain-conflict",
						storageUrl: this.url,
						key,
						operation: "compareAndSwapHead",
						summary: `Chain head "${key}" was expected at generation ${options.expectedHeadGeneration} but does not exist`,
						hint: "Reload the chain head before saving again.",
						retryable: false,
					});
				}
				if (isSameChainHeadWrite(existing.head, nextHead)) {
					return { etag: existing.etag, storeNow: new Date() };
				}
				if (
					existing.head.generation !== options.expectedHeadGeneration ||
					(options.expectedEtag !== undefined && existing.etag !== options.expectedEtag)
				) {
					throw chainConflictError(this.url, key, existing.head);
				}
			}

			const payload = new TextEncoder().encode(`${JSON.stringify(nextHead)}\n`);
			await writeStreamToFileAtomic(
				(async function* () {
					yield payload;
				})(),
				target,
				{ storageUrl: this.url, key, signal: options.signal },
			);
			const st = await stat(target);
			return { etag: formatLocalEtag(st), storeNow: new Date() };
		});
	}

	/** Conditional overwrite matching an existing local ETag (used for encrypted CAS corrupt-key repair). */
	async putConditional(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & { readonly ifMatchEtag?: string; readonly ifGenerationMatch?: string },
	): Promise<SnapshotPutIfAbsentResult> {
		return this.reportFullDisk("putConditional", key, () => this.putConditionalOnDisk(key, source, options));
	}

	private async putConditionalOnDisk(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & { readonly ifMatchEtag?: string; readonly ifGenerationMatch?: string },
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256 = assertSha256Hex(options.sha256, this.url);
		const destPath = await this.resolveConfinedPath(key);
		const parentDir = dirname(destPath);
		await mkdir(parentDir, { recursive: true, mode: 0o700 });

		const existingStat = await stat(destPath).catch(() => undefined);
		if (
			existingStat === undefined ||
			(options.ifMatchEtag !== undefined && formatLocalEtag(existingStat) !== options.ifMatchEtag)
		) {
			throw new SnapshotStoreError({
				code: "precondition-failed",
				storageUrl: this.url,
				key,
				operation: "putConditional",
				summary: `Local object "${key}" changed before conditional overwrite`,
				hint: "Re-read object state and retry.",
				retryable: false,
			});
		}

		const tmpDir = join(await this.ensureRoot(), ".tmp");
		await mkdir(tmpDir, { recursive: true, mode: 0o700 });
		const tmpPath = join(tmpDir, `.put-${randomUUID()}`);
		await writeStreamToFileAtomic(
			(async function* () {
				for await (const chunk of iterateSourceChunks(source, STREAM_CHUNK_BYTES, options.signal)) {
					yield chunk.data;
				}
			})(),
			tmpPath,
			{ expectedSha256, storageUrl: this.url, key, mode: 0o600, signal: options.signal },
		);
		try {
			const recheck = await stat(destPath).catch(() => undefined);
			if (
				recheck === undefined ||
				(options.ifMatchEtag !== undefined && formatLocalEtag(recheck) !== options.ifMatchEtag)
			) {
				throw new SnapshotStoreError({
					code: "precondition-failed",
					storageUrl: this.url,
					key,
					operation: "putConditional",
					summary: `Local object "${key}" changed before conditional overwrite`,
					hint: "Re-read object state and retry.",
					retryable: false,
				});
			}
			await rename(tmpPath, destPath);
			await syncDirectoryBestEffort(parentDir);
			const st = await stat(destPath);
			return {
				created: true,
				bytes: st.size,
				etag: formatLocalEtag(st),
				lastModified: st.mtime,
				storeNow: new Date(),
			};
		} catch (error) {
			await unlink(tmpPath).catch(() => {});
			throw error;
		}
	}

	/** Overwrites and reads back one fixed probe object under the root without listing or deleting. */
	async writeProbe(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		try {
			const target = await this.resolveConfinedPath(PROBE_KEY);
			await writeStreamToFileAtomic(
				(async function* () {
					yield payload;
				})(),
				target,
				{ storageUrl: this.url, key: PROBE_KEY, signal },
			);
		} catch (error) {
			if (error instanceof SnapshotStoreError) throw error;
			throw this.wrapFsError("writeProbe", PROBE_KEY, error);
		}
	}

	async close(): Promise<void> {
		// Nothing to close for local filesystem handles.
	}

	private async withHeadLock<T>(chainId: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
		const root = await this.ensureRoot();
		const locksDir = join(root, ".locks");
		await mkdir(locksDir, { recursive: true, mode: 0o700 });
		const lockPath = join(locksDir, `head-${chainId}.lock`);
		const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
		for (;;) {
			signal?.throwIfAborted();
			try {
				const handle = await open(lockPath, "wx", 0o600);
				await handle.close();
				break;
			} catch (error) {
				if (!isErrno(error, "EEXIST")) throw this.wrapFsError("compareAndSwapHead", lockPath, error);
				try {
					const st = await stat(lockPath);
					if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
						await unlink(lockPath).catch(() => {});
						continue;
					}
				} catch {
					continue;
				}
				if (Date.now() >= deadline) {
					throw new SnapshotStoreError({
						code: "unreachable",
						storageUrl: this.url,
						key: chainHeadObjectKey(chainId),
						operation: "compareAndSwapHead",
						summary: `Timed out waiting for local chain head lock on "${chainId}"`,
						hint: "Another process is holding the local snapshot head lock; retry shortly.",
						retryable: true,
					});
				}
				await sleepAbortable(15 + Math.floor(Math.random() * 25), signal);
			}
		}
		try {
			return await fn();
		} finally {
			await unlink(lockPath).catch(() => {});
		}
	}

	/** Runs a write, reporting a full disk as `no-space`; any other failure passes through unchanged. */
	private async reportFullDisk<T>(operation: string, key: string, write: () => Promise<T>): Promise<T> {
		try {
			return await write();
		} catch (error) {
			throw isErrno(error, "ENOSPC", "EDQUOT") ? this.wrapFsError(operation, key, error) : error;
		}
	}

	private wrapFsError(operation: string, key: string, error: unknown): SnapshotStoreError {
		const errno = (error as NodeJS.ErrnoException | undefined)?.code;
		if (errno === "ENOSPC" || errno === "EDQUOT") {
			return new SnapshotStoreError({
				code: "no-space",
				storageUrl: this.url,
				key,
				operation,
				summary: `The disk that holds snapshot storage ${this.url} is full (${errno}), so nothing was saved`,
				hint:
					"Free space on that disk, then save again. A save that stopped partway leaves the chunks it already stored; " +
					"`atomic snapshots collect` deletes them once they are older than its grace period (1 hour by default), or right " +
					"away with `atomic snapshots collect --grace 0 --no-active-writers` while nothing else saves to this storage.",
				retryable: false,
				cause: error,
			});
		}
		if (errno === "EACCES" || errno === "EPERM" || errno === "EROFS") {
			return new SnapshotStoreError({
				code: "access-denied",
				storageUrl: this.url,
				key,
				operation,
				summary: `Permission denied during ${operation} on "${key}" in ${this.url}`,
				hint: "Check filesystem permissions on the configured snapshots.storage directory.",
				retryable: false,
				cause: error,
			});
		}
		return new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			key,
			operation,
			summary: `Local snapshot storage ${operation} failed on "${key}" (${errno ?? "I/O error"})`,
			hint: "Verify that the configured snapshots.storage path exists, is writable, is mounted, and has free space.",
			retryable: false,
			cause: error,
		});
	}
}

export function isSameChainHeadWrite(existing: SnapshotChainHead, candidate: SnapshotChainHead): boolean {
	return (
		existing.generation === candidate.generation &&
		existing.writerId === candidate.writerId &&
		existing.snapshotId === candidate.snapshotId &&
		existing.manifestSha256 === candidate.manifestSha256
	);
}

export function chainConflictError(storageUrl: string, key: string, winner: SnapshotChainHead): SnapshotStoreError {
	return new SnapshotStoreError({
		code: "chain-conflict",
		storageUrl,
		key,
		operation: "compareAndSwapHead",
		summary: `This worktree chain was advanced to generation ${winner.generation} by another machine at ${winner.updatedAt}; this machine's changes were not saved`,
		hint: "Reload the chain head from snapshot storage before attempting to save again.",
		retryable: false,
	});
}
