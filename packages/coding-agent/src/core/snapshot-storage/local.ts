/**
 * Local filesystem snapshot object store (`file://` — explicit configuration only).
 *
 * Implements the full SnapshotObjectStore contract with:
 * - Strict path confinement under the configured root directory: keys use portable file names on every OS, and the
 *   store refuses symbolic links and junctions along a key and in its own `.tmp`, `.trash` and `.locks` folders.
 *   The checks work on paths and cannot pin a folder, so only the account running Atomic may write under the root
 *   or replace it or a folder above it.
 * - Atomic no-replace conditional create (temp file -> SHA-256 verify -> fsync -> hardlink/COPYFILE_EXCL -> dir fsync).
 * - Atomic conditional delete for GC safety (rename to `.trash/` -> re-stat mtime/etag -> restore if touched -> unlink).
 * - Atomic compare-and-swap for chain heads under the operating system's advisory lock on a lock file, which the
 *   kernel releases when its holder exits, so no writer ever takes over a live writer's lock.
 * - Atomic conditional overwrite (`putConditional`): the ETag check and the replacing rename run under one advisory
 *   lock for the store (`.locks/conditional-overwrite.lock`), so of two writers expecting the same version one
 *   replaces it and the other is refused.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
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
import { constants as osConstants } from "node:os";
import * as path from "node:path";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import { createModuleRequire } from "../../utils/module-require.js";
import { type BoundDirectory, bindDirectory, isSameDirectory } from "./bound-directory.js";
import { SnapshotConfigError, type SnapshotConfigSource, SnapshotStoreError } from "./errors.js";
import {
	assertObjectSize,
	hashFileOffMainThread,
	iterateSourceChunks,
	objectSizeMismatch,
	readExactSize,
	readFileByteRange,
	readOpenFileOfSize,
	renameReplacing,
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
	type SnapshotFolderId,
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

type PrivateDirName = ".tmp" | ".trash" | ".locks";

const INTERNAL_DIRS: ReadonlySet<string> = new Set<PrivateDirName>([".tmp", ".trash", ".locks"]);
const SIBLING_TEMP_PREFIX = ".atomic-tmp-";
const LOCAL_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/u;
const WINDOWS_DEVICE_NAME_PATTERN = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu;
const PROBE_KEY = ".atomic-probe";
const LOCK_WAIT_TIMEOUT_MS = 10_000;
const LOCK_WAIT_SLICE_MS = 25;
const DEFAULT_PAGE_SIZE = 1000;
const STREAM_CHUNK_BYTES = 1024 * 1024;

/** What a `bigint` stat of a local object's file gives: a Number stat drops the low bits of a Windows file id. */
type LocalFileStat = import("node:fs").BigIntStats;

/**
 * A local file's state: its exact file id, size and modification time in nanoseconds. Not its change time: a
 * conditional delete renames the file into `.trash/` before it checks the version, and a rename moves the change time.
 * The `local2-` prefix keeps it from ever equalling a version an earlier Atomic recorded (`local-<ino>-<size>-<µs>`),
 * which has the same fields and, for a file stamped at the epoch, the same values.
 */
function localFileStamp(st: LocalFileStat): string {
	return `local2-${st.ino}-${st.size}-${st.mtimeNs}`;
}

/** How much of a file at a time its digest is read in, so hashing an object of any size takes bounded memory. */
const VERSION_HASH_READ_BYTES = 1024 * 1024;

/** A data object (`data/...`) is stored once and never replaced by other bytes under its key. */
function isDataObjectKey(key: string): boolean {
	return key.startsWith("data/");
}

/**
 * The version of the local object `key` whose file has the state `st` and, for any object but a data object, whose bytes
 * have the SHA-256 `contentSha256`. A chain head, a manifest, a record or a probe can be replaced in place by other bytes,
 * so its version carries their digest: two versions with other bytes never share one, even when the new file reuses
 * the old one's id, size and clock tick, as files can on Windows. A data object's file state alone names it.
 */
function localVersion(key: string, st: LocalFileStat, contentSha256: string | undefined): string {
	if (isDataObjectKey(key)) return `"${localFileStamp(st)}"`;
	if (contentSha256 === undefined)
		throw new Error(`The version of local object "${key}" needs the digest of its bytes`);
	return `"${localFileStamp(st)}-${contentSha256}"`;
}

type LocalRegularOpenAttempt =
	| { readonly kind: "ok"; readonly handle: FileHandle; readonly st: LocalFileStat }
	| { readonly kind: "missing" }
	| { readonly kind: "changed" };

type NonDataLocalVersionAttempt =
	| { readonly kind: "ok"; readonly st: LocalFileStat; readonly etag: string }
	| { readonly kind: "missing" }
	| { readonly kind: "changed" };

function isNonRegularOpenError(error: unknown): boolean {
	if (isErrno(error, "ENXIO", "EOPNOTSUPP", "ENOTSUP")) return true;
	const errno = (error as NodeJS.ErrnoException | undefined)?.errno;
	if (typeof errno !== "number") return false;
	const positive = Math.abs(errno);
	return (
		(typeof osConstants.errno.ENXIO === "number" && positive === osConstants.errno.ENXIO) ||
		(typeof osConstants.errno.EOPNOTSUPP === "number" && positive === osConstants.errno.EOPNOTSUPP) ||
		(typeof osConstants.errno.ENOTSUP === "number" && positive === osConstants.errno.ENOTSUP)
	);
}

async function tryOpenLocalRegularFileOnce(path: string): Promise<LocalRegularOpenAttempt> {
	const noFollow = process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
	const nonBlock = process.platform !== "win32" && typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
	let handle: FileHandle;
	try {
		handle = await open(path, constants.O_RDONLY | noFollow | nonBlock);
	} catch (error) {
		if (isErrno(error, "ENOENT", "ENOTDIR", "EISDIR", "ELOOP")) return { kind: "missing" };
		if (isNonRegularOpenError(error)) {
			const failed = await lstat(path).catch((statError: unknown) => {
				if (isErrno(statError, "ENOENT", "ENOTDIR")) return undefined;
				throw error;
			});
			if (!failed?.isFile()) return { kind: "missing" };
		}
		throw error;
	}
	try {
		const opened = await handle.stat({ bigint: true });
		if (!opened.isFile()) {
			await handle.close();
			return { kind: "missing" };
		}
		if (process.platform === "win32") {
			const listed = await lstat(path, { bigint: true }).catch((error: unknown) => {
				if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
				throw error;
			});
			if (listed === undefined || listed.isSymbolicLink() || !listed.isFile()) {
				await handle.close();
				return { kind: "missing" };
			}
			if (listed.dev !== opened.dev || listed.ino !== opened.ino) {
				await handle.close();
				return { kind: "changed" };
			}
		}
		return { kind: "ok", handle, st: opened };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

async function tryReadNonDataLocalVersionOnce(
	key: string,
	path: string,
	signal?: AbortSignal,
): Promise<NonDataLocalVersionAttempt> {
	const openedResult = await tryOpenLocalRegularFileOnce(path);
	if (openedResult.kind !== "ok") return openedResult;
	const { handle, st: opened } = openedResult;
	try {
		const hash = createHash("sha256");
		const buffer = Buffer.alloc(VERSION_HASH_READ_BYTES);
		for (let position = 0; ; ) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
			if (bytesRead === 0) break;
			hash.update(buffer.subarray(0, bytesRead));
			position += bytesRead;
		}
		const st = await handle.stat({ bigint: true });
		if (localFileStamp(opened) !== localFileStamp(st) || opened.ctimeNs !== st.ctimeNs) return { kind: "changed" };
		return { kind: "ok", st, etag: localVersion(key, st, hash.digest("hex")) };
	} finally {
		await handle.close();
	}
}

/**
 * The state and version of the regular file at `path`, which holds object `key`, or undefined when it is missing or isn't
 * a regular file. Data objects use `lstat` alone. For other objects, the file is opened directly (without following a
 * link or waiting on a named pipe on POSIX, and verified against post-open `lstat` device/inode identity on Windows),
 * then hashed and statted through that open handle; if the file changed while being opened or hashed, it is tried again.
 */
async function readLocalVersion(
	key: string,
	path: string,
	signal?: AbortSignal,
): Promise<{ readonly st: LocalFileStat; readonly etag: string } | undefined> {
	if (isDataObjectKey(key)) {
		const found = await lstat(path, { bigint: true }).catch((error: unknown) => {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
			throw error;
		});
		if (!found?.isFile()) return undefined;
		return { st: found, etag: localVersion(key, found, undefined) };
	}
	for (let attempt = 0; attempt < 3; attempt += 1) {
		if (attempt > 0) signal?.throwIfAborted();
		const read = await tryReadNonDataLocalVersionOnce(key, path, signal);
		if (read.kind === "ok") return { st: read.st, etag: read.etag };
		if (read.kind === "missing") return undefined;
	}
	return undefined;
}

function isErrno(error: unknown, ...codes: readonly string[]): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && codes.includes(code);
}

const READ_OPERATIONS: ReadonlySet<string> = new Set(["head", "get", "getToFile", "list", "getHead"]);

function isFsError(error: unknown): error is NodeJS.ErrnoException {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return typeof code === "string" && /^E[A-Z0-9]+$/u.test(code);
}

interface NativeAdvisoryLock {
	release(): void;
}

/** The native module's advisory lock and no-replace rename, which the local store needs for its locks and trash. */
interface LocalStoreNatives {
	tryAdvisoryLockAsync(path: string, waitMs: number): Promise<NativeAdvisoryLock | null>;
	renameNoReplaceAsync(from: string, to: string): Promise<boolean>;
}

let loadedNatives: LocalStoreNatives | undefined;

function localStoreNatives(storageUrl: string): LocalStoreNatives {
	if (loadedNatives !== undefined) return loadedNatives;
	let binding: Partial<LocalStoreNatives> | undefined;
	try {
		binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as Partial<LocalStoreNatives>;
	} catch {
		binding = undefined;
	}
	const { tryAdvisoryLockAsync, renameNoReplaceAsync } = binding ?? {};
	if (typeof tryAdvisoryLockAsync !== "function" || typeof renameNoReplaceAsync !== "function") {
		throw new SnapshotStoreError({
			code: "unreachable",
			storageUrl,
			summary: "Local snapshot storage needs Atomic's native module, which is missing or out of date",
			hint: "Reinstall Atomic so its native module matches this version.",
			retryable: false,
		});
	}
	loadedNatives = {
		tryAdvisoryLockAsync: (path, waitMs) => tryAdvisoryLockAsync.call(binding, path, waitMs),
		renameNoReplaceAsync: (from, to) => renameNoReplaceAsync.call(binding, from, to),
	};
	return loadedNatives;
}

/** Whether `target` is strictly below `root`: not `root` itself, not a parent, and not on another drive or share. */
export function isStrictlyInside(
	root: string,
	target: string,
	pathApi: Pick<path.PlatformPath, "relative" | "isAbsolute" | "sep"> = path,
): boolean {
	const rel = pathApi.relative(root, target);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel);
}

function localSegmentProblem(segment: string, isFirst: boolean): string | undefined {
	if (!LOCAL_SEGMENT_PATTERN.test(segment))
		return "uses characters other than ASCII letters, digits, '.', '_' and '-'";
	if (segment.endsWith(".")) return "ends with '.'";
	if (WINDOWS_DEVICE_NAME_PATTERN.test(segment.split(".")[0] ?? "")) return "is a Windows device name";
	const folded = segment.toLowerCase();
	if (folded.startsWith(SIBLING_TEMP_PREFIX) || (isFirst && INTERNAL_DIRS.has(folded))) {
		return "is reserved for the store's own files";
	}
	return undefined;
}

/**
 * Validates a key for a local folder. Beyond the shared key rules, every segment must be a file name that means the
 * same file on Linux, macOS and Windows: Windows drops a trailing `.` or space, reads `:` as a stream or drive and
 * `CON`, `NUL`, `COM1` and the like as devices, and matches names without regard to case.
 */
function validateLocalKey(key: string, storageUrl: string): readonly string[] {
	validateRelativeKey(key, storageUrl);
	const segments = key.split("/");
	for (const [index, segment] of segments.entries()) {
		const problem = localSegmentProblem(segment, index === 0);
		if (problem !== undefined) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl,
				key,
				summary: `Snapshot object key "${key}" can't be stored in a local folder: "${segment}" ${problem}`,
				hint: "Local snapshot storage keys use ASCII letters, digits, '.', '_' and '-', never end a name with '.', and never use Windows device names such as CON or NUL.",
				retryable: false,
			});
		}
	}
	return segments;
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

/** The key a local store's objects are written under, and the setting it came from, as a refusal names it. */
export interface LocalSnapshotStoreKey {
	/** `plain`, or an ID of the client-side key that never reveals it. */
	readonly id: string;
	readonly source: SnapshotConfigSource;
	readonly field: string;
}

/**
 * The key of each local folder a store with a key (`LocalSnapshotStoreKey`) holds bound, by its device and file IDs,
 * and how many such stores hold it: one folder holds one key's objects.
 */
const folderKeys = new Map<string, { readonly key: string; stores: number }>();

export class LocalSnapshotObjectStore implements SnapshotObjectStore {
	readonly storageType = "local" as const;
	readonly url: string;
	readonly usesHostCredential = false;
	readonly rootDir: string;
	private boundRoot?: BoundDirectory;
	private rootBinding?: Promise<BoundDirectory>;
	/** A root bound before the store was made, which its first binding takes as it is. */
	private adoptedRoot?: BoundDirectory;
	private readonly key?: LocalSnapshotStoreKey;
	/** Bind only a root folder that is already there, and never make one. */
	private readonly existingRootOnly: boolean;
	/** The folder this store holds under its key in `folderKeys`. */
	private claimedFolder?: string;
	private closed = false;
	private activeOperations = 0;
	private readonly idleWaiters: (() => void)[] = [];

	/**
	 * With `key`, the store holds its folder under that key once bound, and no other key's store can bind it meanwhile.
	 * With `root`, it uses that bound folder, already checked, instead of binding `rootDir` again.
	 */
	constructor(
		rootDir: string,
		canonicalUrl?: string,
		options: {
			readonly key?: LocalSnapshotStoreKey;
			readonly root?: BoundDirectory;
			readonly existingRootOnly?: boolean;
		} = {},
	) {
		this.rootDir = resolve(rootDir);
		const normalized = this.rootDir.replaceAll("\\", "/");
		this.url = canonicalUrl ?? (normalized.startsWith("/") ? `file://${normalized}` : `file:///${normalized}`);
		this.key = options.key;
		this.adoptedRoot = options.root;
		this.existingRootOnly = options.existingRootOnly === true;
	}

	/**
	 * Binds the root folder now rather than at first use, so the store writes only into the folder it was opened on;
	 * a link in its path pointed elsewhere later doesn't move it. With `anotherThan`, the storage's folder, the root
	 * must already be there and be another directory, as their real paths and device and file IDs say (a link, a
	 * linked folder above it or a bind mount reach one folder by two paths); a folder that isn't there can't be told
	 * apart, so it is refused too.
	 */
	async open(anotherThan?: string): Promise<void> {
		await this.mapFsErrors("open", "", async () => {
			if (anotherThan !== undefined) this.adoptedRoot = await this.bindAnotherFolder(anotherThan);
			await this.ensureRoot();
		});
	}

	private async bindAnotherFolder(storage: string): Promise<BoundDirectory> {
		const field = this.key?.field ?? "baseEncryption";
		const refuse = (summary: string, hint: string): never => {
			throw new SnapshotConfigError({
				code: "invalid-setting",
				source: this.key?.source ?? "sdk",
				field,
				summary,
				hint,
			});
		};
		const bind = async (folder: string) => {
			try {
				return await bindDirectory(await realpath(folder));
			} catch (error) {
				if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
				throw error;
			}
		};
		const base = await bind(this.rootDir);
		try {
			const main = await bind(storage);
			await main?.release();
			for (const [found, folder] of [
				[base, this.rootDir],
				[main, storage],
			] as const) {
				if (found === undefined) {
					refuse(
						`${field} is set, but the folder ${folder} isn't there or isn't a folder, so Atomic can't tell the base store's folder from the storage's`,
						`Create it (${process.platform === "win32" ? "New-Item -ItemType Directory -Path" : "mkdir -p -m 700"} ${folder}) and run the command again, or drop ${field}.`,
					);
				}
			}
			if (base!.dev === main!.dev && base!.ino === main!.ino) {
				refuse(
					`${field} is set, but the base store's folder ${this.rootDir} is the same folder as the storage's ${storage}, so its prepared bases are under the storage key`,
					`Drop ${field}, or point --base-storage (snapshots.baseStorage) at another folder.`,
				);
			}
		} catch (error) {
			await base?.release();
			throw error;
		}
		return base!;
	}

	/**
	 * The file a stored object `key` is in, under the folder this store bound (its real path, which every operation
	 * uses, whatever a link in `rootDir` points at since); none before the folder is bound.
	 */
	boundFilePath(key: string): string | undefined {
		return this.boundRoot === undefined ? undefined : join(this.boundRoot.path, ...key.split("/"));
	}

	/**
	 * Returns the real root folder bound at first use after checking that it is still that folder, by its 64-bit device
	 * and file IDs (ReFS IDs exceed 2^53). The bound folder stays open on Linux and macOS until `close()`, so a folder
	 * created at the same path after it was removed can't take its IDs. A root that was removed, replaced or turned
	 * into a link since is refused.
	 */
	private async ensureRoot(): Promise<string> {
		if (this.closed) throw this.closedError();
		this.rootBinding ??= this.bindRoot().catch((error: unknown) => {
			this.rootBinding = undefined;
			throw error;
		});
		const bound = await this.rootBinding;
		// close() may have released the folder while it was being bound; it is no longer pinned.
		if (this.closed) throw this.closedError();
		let st: import("node:fs").BigIntStats;
		try {
			st = await lstat(bound.path, { bigint: true });
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) throw this.rootReplacedError();
			throw error;
		}
		if (!isSameDirectory(bound, st)) throw this.rootReplacedError();
		return bound.path;
	}

	private async bindRoot(): Promise<BoundDirectory> {
		let bound = this.adoptedRoot;
		this.adoptedRoot = undefined;
		if (bound === undefined) {
			if (!this.existingRootOnly) await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
			const real = await realpath(this.rootDir).catch((error: unknown) => {
				if (this.existingRootOnly && isErrno(error, "ENOENT", "ENOTDIR")) throw this.rootMissingError();
				throw error;
			});
			bound = await bindDirectory(real);
			if (bound === undefined) throw this.rootReplacedError();
		}
		try {
			this.claimFolder(bound);
		} catch (error) {
			await bound.release();
			throw error;
		}
		this.boundRoot = bound;
		return bound;
	}

	/** Holds `bound` under this store's key, refusing a folder another store holds under another key. */
	private claimFolder(bound: BoundDirectory): void {
		if (this.key === undefined) return;
		const folder = `${bound.dev}:${bound.ino}`;
		const held = folderKeys.get(folder);
		if (held !== undefined && held.key !== this.key.id) {
			throw new SnapshotConfigError({
				code: "invalid-setting",
				source: this.key.source,
				field: this.key.field,
				summary: `The folder ${bound.path} is open as snapshot storage under another key, so ${this.url} can't use it under this one`,
				hint: "One folder holds one key's objects: point --storage (snapshots.storage) and --base-storage (snapshots.baseStorage) at different folders.",
			});
		}
		if (held === undefined) folderKeys.set(folder, { key: this.key.id, stores: 1 });
		else held.stores += 1;
		this.claimedFolder = folder;
	}

	private releaseFolder(): void {
		const folder = this.claimedFolder;
		if (folder === undefined) return;
		this.claimedFolder = undefined;
		const held = folderKeys.get(folder);
		if (held !== undefined && --held.stores === 0) folderKeys.delete(folder);
	}

	private closedError(): SnapshotStoreError {
		return new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			summary: `Local snapshot storage folder ${this.rootDir} was used after its store was closed`,
			hint: "Open the store again with openSnapshotObjectStore() to keep using it.",
			retryable: false,
		});
	}

	private rootMissingError(): SnapshotStoreError {
		return new SnapshotStoreError({
			code: "storage-not-found",
			storageUrl: this.url,
			summary: `Local snapshot storage folder ${this.rootDir} isn't there, and this store makes no folder`,
			hint: "Check the storage URL: it must name a folder that exists.",
			retryable: false,
		});
	}

	private rootReplacedError(): SnapshotStoreError {
		return new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			summary: `Local snapshot storage folder ${this.rootDir} was removed, replaced or turned into a link while Atomic was using it`,
			hint: "Check the folder set in snapshots.storage, then restart Atomic to use the folder that is there now.",
			retryable: false,
		});
	}

	private async resolveConfinedPath(key: string): Promise<string> {
		return this.confinedPath(validateLocalKey(key, this.url), key);
	}

	/**
	 * Joins `segments` under the root and refuses a result outside it, or one whose existing components include a
	 * symbolic link or junction (Node's `lstat` reports both as links).
	 */
	private async confinedPath(segments: readonly string[], key: string): Promise<string> {
		const root = await this.ensureRoot();
		const target = resolve(root, ...segments);
		if (!isStrictlyInside(root, target)) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl: this.url,
				key,
				summary: `Key "${key}" resolves outside local snapshot storage root`,
				hint: "Use relative keys without traversal segments.",
				retryable: false,
			});
		}
		let current = root;
		for (const segment of segments) {
			current = join(current, segment);
			let st: import("node:fs").Stats;
			try {
				st = await lstat(current);
			} catch (error) {
				if (isErrno(error, "ENOENT", "ENOTDIR")) break;
				throw error;
			}
			if (st.isSymbolicLink()) throw this.linkError(key);
		}
		return target;
	}

	/** Returns one of the store's own folders, refusing it when it is a link, a junction or not a folder. */
	private async privateDir(name: PrivateDirName): Promise<string> {
		const dir = await this.confinedPath([name], name);
		try {
			await mkdir(dir, { recursive: true, mode: 0o700 });
		} catch (error) {
			if (!isErrno(error, "EEXIST", "ENOENT", "ENOTDIR")) throw error;
		}
		const st = await lstat(dir);
		if (!st.isDirectory()) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl: this.url,
				key: name,
				summary: `Local snapshot storage folder "${name}" is not a folder`,
				hint: `Remove "${name}" from the snapshots.storage directory; Atomic recreates it as a private folder.`,
				retryable: false,
			});
		}
		return dir;
	}

	private linkError(key: string): SnapshotStoreError {
		return new SnapshotStoreError({
			code: "invalid-key",
			storageUrl: this.url,
			key,
			summary: `Symbolic link or junction encountered along local snapshot storage path "${key}"`,
			hint: "Snapshot storage directories must not contain symbolic links or junctions.",
			retryable: false,
		});
	}

	async putIfAbsent(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		return this.tracked(() => this.putIfAbsentOperation(key, source, options));
	}

	private async putIfAbsentOperation(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		return this.mapFsErrors("putIfAbsent", key, () => this.putIfAbsentInner(key, source, options));
	}

	private async putIfAbsentInner(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions,
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256 = assertSha256Hex(options.sha256, this.url);
		const destPath = await this.resolveConfinedPath(key);
		const tmpPath = join(await this.privateDir(".tmp"), `.put-${randomUUID()}`);
		const parentDir = dirname(destPath);
		await mkdir(parentDir, { recursive: true, mode: 0o700 });

		const handle = await open(tmpPath, "wx", 0o600);
		try {
			let bytes = 0;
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
			const actualSha256 = hash.digest("hex");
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
		} catch (error) {
			await handle.close().catch(() => {});
			await unlink(tmpPath).catch(() => {});
			throw error;
		}

		try {
			await handle.close();
			// The upload can take long, so check the path again right before publishing.
			await this.resolveConfinedPath(key);
		} catch (error) {
			await unlink(tmpPath).catch(() => {});
			throw error;
		}
		const created = await publishExclusiveKeepTmpOnConflict(tmpPath, destPath);
		if (created) {
			await syncDirectoryBestEffort(parentDir);
			const st = await stat(destPath, { bigint: true });
			return {
				created: true,
				bytes: Number(st.size),
				etag: localVersion(key, st, expectedSha256),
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
			const st = await stat(destPath, { bigint: true });
			return {
				created: false,
				bytes: existing.bytes,
				etag: localVersion(key, st, expectedSha256),
				lastModified: st.mtime,
				storeNow: new Date(),
			};
		} catch (error) {
			if (
				error instanceof SnapshotStoreError &&
				error.code === "corrupt" &&
				sha256FromDataObjectKey(key) === expectedSha256
			) {
				const badStat = await stat(destPath, { bigint: true }).catch(() => undefined);
				// Only a data object is repaired here, so its file state names the version.
				const badEtag = badStat ? localVersion(key, badStat, undefined) : undefined;
				// Replace only the corrupt version observed. It is checked again before every attempt: on Windows a rename
				// held back by an open handle is tried again later, and another writer may have put a copy in place by then.
				const stillCorrupt = async (): Promise<boolean> => {
					await this.resolveConfinedPath(key);
					const current = await stat(destPath, { bigint: true }).catch(() => undefined);
					return current !== undefined && localVersion(key, current, undefined) === badEtag;
				};
				if (
					badEtag !== undefined &&
					(await renameReplacing(tmpPath, destPath, { signal: options.signal, beforeEachAttempt: stillCorrupt }))
				) {
					await syncDirectoryBestEffort(parentDir);
					const verified = await verifyFileIntegrity(destPath, {
						expectedSha256,
						expectedSize: options.size,
						storageUrl: this.url,
						key,
						signal: options.signal,
					});
					const st = await stat(destPath, { bigint: true });
					return {
						created: true,
						bytes: verified.bytes,
						etag: localVersion(key, st, expectedSha256),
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
				const st = await stat(destPath, { bigint: true });
				return {
					created: false,
					bytes: rechecked.bytes,
					etag: localVersion(key, st, expectedSha256),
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
		return this.tracked(() => this.headOperation(key, options));
	}

	private async headOperation(
		key: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotObjectMeta | undefined> {
		return this.mapFsErrors("head", key, () => this.headInner(key, options));
	}

	private async headInner(
		key: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotObjectMeta | undefined> {
		options?.signal?.throwIfAborted();
		const target = await this.resolveConfinedPath(key);
		try {
			const read = await readLocalVersion(key, target, options?.signal);
			if (read === undefined) return undefined;
			const { st, etag } = read;
			return {
				key,
				size: Number(st.size),
				lastModified: st.mtime,
				etag,
				sha256: sha256FromDataObjectKey(key),
				storeNow: new Date(),
			};
		} catch (error) {
			// A stop while the object is being hashed is the caller's stop, as at the start, not a storage failure.
			if (options?.signal?.aborted) throw options.signal.reason;
			if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
			throw this.wrapFsError("head", key, error);
		}
	}

	async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		return this.tracked(() => this.getOperation(key, options));
	}

	private async getOperation(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		return this.mapFsErrors("get", key, () => this.getInner(key, options));
	}

	private async getInner(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
		options?.signal?.throwIfAborted();
		assertObjectSize(options?.sizeBytes, this.url, key);
		const target = await this.resolveConfinedPath(key);
		try {
			if (options?.range !== undefined) {
				return await readFileByteRange(target, options.range, this.url, key, options.signal);
			}
			// Read through one handle, so the version announced is the file these bytes came from: one replaced since
			// is another file, and a file changed while it was read announces none.
			const handle = await open(target, "r");
			let raw: Buffer;
			let version: string | undefined;
			try {
				const before = await handle.stat({ bigint: true });
				const sizeBytes = options?.sizeBytes;
				if (sizeBytes !== undefined && before.size !== BigInt(sizeBytes)) {
					throw objectSizeMismatch(this.url, key, sizeBytes, before.size.toString());
				}
				raw =
					sizeBytes === undefined
						? await handle.readFile()
						: await readExactSize(handle, sizeBytes, this.url, key);
				const after = await handle.stat({ bigint: true });
				if (localFileStamp(before) === localFileStamp(after))
					version = localVersion(key, after, isDataObjectKey(key) ? undefined : sha256Bytes(raw));
			} finally {
				await handle.close();
			}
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
			if (version !== undefined) options?.onVersion?.({ etag: version });
			return bytes;
		} catch (error) {
			if (error instanceof SnapshotStoreError) throw error;
			if (isErrno(error, "ENOENT", "ENOTDIR")) return undefined;
			throw this.wrapFsError("get", key, error);
		}
	}

	async getToFile(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		return this.tracked(() => this.getToFileOperation(key, destPath, options));
	}

	private async getToFileOperation(
		key: string,
		destPath: string,
		options?: SnapshotGetToFileOptions,
	): Promise<boolean> {
		return this.mapFsErrors("getToFile", key, () => this.getToFileInner(key, destPath, options));
	}

	private async getToFileInner(key: string, destPath: string, options?: SnapshotGetToFileOptions): Promise<boolean> {
		options?.signal?.throwIfAborted();
		assertObjectSize(options?.sizeBytes, this.url, key);
		const sourcePath = await this.resolveConfinedPath(key);
		// One descriptor for the size check and every byte read, so a file replaced or grown since can't pass as this one.
		let opened: { readonly handle: FileHandle; readonly st: LocalFileStat } | undefined;
		try {
			for (let attempt = 0; attempt < 3; attempt += 1) {
				if (attempt > 0) options?.signal?.throwIfAborted();
				const attemptResult = await tryOpenLocalRegularFileOnce(sourcePath);
				if (attemptResult.kind === "ok") {
					opened = attemptResult;
					break;
				}
				if (attemptResult.kind === "missing") return false;
			}
		} catch (error) {
			if (options?.signal?.aborted) throw options.signal.reason;
			throw this.wrapFsError("getToFile", key, error);
		}
		if (opened === undefined) return false;
		const { handle, st } = opened;
		try {
			const size = Number(st.size);
			if (options?.sizeBytes !== undefined && st.size !== BigInt(options.sizeBytes)) {
				throw objectSizeMismatch(this.url, key, options.sizeBytes, st.size.toString());
			}
			const expectedSha256 =
				options?.expectedSha256 === null ? undefined : (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
			await writeStreamToFileAtomic(readOpenFileOfSize(handle, size, this.url, key, options?.signal), destPath, {
				expectedSha256,
				expectedSize: size,
				storageUrl: this.url,
				key,
				signal: options?.signal,
			});
			return true;
		} finally {
			await handle.close();
		}
	}

	async listPage(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage> {
		return this.tracked(() => this.listPageOperation(prefix, options));
	}

	private async listPageOperation(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage> {
		return this.mapFsErrors("list", prefix, () => this.listPageInner(prefix, options));
	}

	private async listPageInner(prefix: string, options?: SnapshotListOptions): Promise<SnapshotListPage> {
		options?.signal?.throwIfAborted();
		const cleanPrefix = validateRelativePrefix(prefix, this.url);
		const root = await this.ensureRoot();
		const pageSize = Math.max(1, options?.pageSize ?? DEFAULT_PAGE_SIZE);
		const cursor = options?.cursor;
		// The files under the prefix, by key; only the ones a page returns are read for their versions.
		const files: { readonly key: string; readonly path: string }[] = [];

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
				if (relBase === "" && entry.name === PROBE_KEY) continue;
				// Only names the keyed methods accept, which leaves out the store's own folders and temporary files.
				if (localSegmentProblem(entry.name, relBase === "") !== undefined) continue;
				const relKey = relBase === "" ? entry.name : `${relBase}/${entry.name}`;
				if (entry.isDirectory()) {
					if (cleanPrefix !== "" && !cleanPrefix.startsWith(`${relKey}/`) && !relKey.startsWith(cleanPrefix)) {
						continue;
					}
					await walk(join(dir, entry.name), relKey);
				} else if (entry.isFile()) {
					if (cleanPrefix !== "" && !relKey.startsWith(cleanPrefix)) continue;
					if (cursor !== undefined && relKey <= cursor) continue;
					files.push({ key: relKey, path: join(dir, entry.name) });
				}
			}
		};

		await walk(root, "");
		files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
		const page: SnapshotObjectMeta[] = [];
		let next = 0;
		for (; next < files.length && page.length < pageSize; next += 1) {
			const file = files[next]!;
			// A file gone or replaced by something else since the folder was read isn't an object.
			const read = await readLocalVersion(file.key, file.path, options?.signal);
			if (read === undefined) continue;
			page.push({
				key: file.key,
				size: Number(read.st.size),
				lastModified: read.st.mtime,
				etag: read.etag,
				sha256: sha256FromDataObjectKey(file.key),
			});
		}
		const hasMore = next < files.length;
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
		return this.tracked(() => this.deleteManyOperation(keys, options));
	}

	private async deleteManyOperation(
		keys: readonly SnapshotDeleteTarget[],
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotDeleteManyResult> {
		return this.mapFsErrors("deleteMany", "", () => this.deleteManyInner(keys, options));
	}

	private async deleteManyInner(
		keys: readonly SnapshotDeleteTarget[],
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotDeleteManyResult> {
		const deleted: string[] = [];
		const skippedPrecondition: string[] = [];
		const failed: SnapshotDeleteFailure[] = [];

		for (const item of keys) {
			options?.signal?.throwIfAborted();
			const targetSpec = typeof item === "string" ? { key: item } : item;
			let targetPath: string;
			try {
				targetPath = await this.resolveConfinedPath(targetSpec.key);
			} catch (error) {
				failed.push(this.deleteFailure(targetSpec.key, error));
				continue;
			}

			const hasPrecondition = targetSpec.ifMatchEtag !== undefined || targetSpec.ifUnmodifiedSince !== undefined;

			// Only a regular file is an object: a folder key would otherwise take every object below it along.
			let targetStat: import("node:fs").Stats;
			try {
				targetStat = await lstat(targetPath);
			} catch (error) {
				if (isErrno(error, "ENOENT", "ENOTDIR")) {
					deleted.push(targetSpec.key);
				} else {
					failed.push(this.deleteFailure(targetSpec.key, error));
				}
				continue;
			}
			if (!targetStat.isFile()) {
				const notAFile = new SnapshotStoreError({
					code: "invalid-key",
					storageUrl: this.url,
					key: targetSpec.key,
					operation: "deleteMany",
					summary: `Local snapshot storage key "${targetSpec.key}" is not a file`,
					hint: "deleteMany removes single objects; nothing was deleted.",
					retryable: false,
				});
				failed.push({ key: targetSpec.key, code: notAFile.code, message: notAFile.message });
				continue;
			}

			if (!hasPrecondition) {
				try {
					await unlink(targetPath);
					deleted.push(targetSpec.key);
				} catch (error) {
					if (isErrno(error, "ENOENT", "ENOTDIR")) {
						deleted.push(targetSpec.key);
					} else {
						failed.push(this.deleteFailure(targetSpec.key, error));
					}
				}
				continue;
			}

			// Atomic rename-to-trash + re-stat + restore-if-touched avoids check-then-unlink race.
			let trashPath: string;
			try {
				trashPath = join(await this.privateDir(".trash"), randomUUID());
			} catch (error) {
				failed.push(this.deleteFailure(targetSpec.key, error));
				continue;
			}
			try {
				await rename(targetPath, trashPath);
			} catch (error) {
				if (isErrno(error, "ENOENT", "ENOTDIR")) {
					deleted.push(targetSpec.key);
				} else {
					failed.push(this.deleteFailure(targetSpec.key, error));
				}
				continue;
			}

			try {
				const st = await lstat(trashPath, { bigint: true });
				if (!st.isFile()) {
					// Another writer replaced the object with a folder after the check above: put it back untouched.
					failed.push({
						key: targetSpec.key,
						code: "invalid-key",
						message: await this.restoreFromTrashForFailure(
							trashPath,
							targetPath,
							`Local snapshot storage key "${targetSpec.key}" changed into a folder while it was being deleted`,
						),
					});
					continue;
				}
				// The file moved to .trash is the object's own file, so its version is the object's.
				const etagMismatch =
					targetSpec.ifMatchEtag !== undefined &&
					(await readLocalVersion(targetSpec.key, trashPath))?.etag !== targetSpec.ifMatchEtag;
				const modifiedAfter =
					targetSpec.ifUnmodifiedSince !== undefined &&
					st.mtime.getTime() > targetSpec.ifUnmodifiedSince.getTime();
				if (!etagMismatch && !modifiedAfter) {
					await unlink(trashPath);
					deleted.push(targetSpec.key);
					continue;
				}
			} catch (error) {
				// The precondition was not checked or the object not removed: put it back rather than lose it.
				failed.push({
					key: targetSpec.key,
					code: "unreachable",
					message: await this.restoreFromTrashForFailure(trashPath, targetPath, error),
				});
				continue;
			}
			try {
				await this.restoreFromTrash(trashPath, targetPath);
				skippedPrecondition.push(targetSpec.key);
			} catch (error) {
				failed.push({
					key: targetSpec.key,
					code: "unreachable",
					message: `${error instanceof Error ? error.message : String(error)}; the object stays in .trash`,
				});
			}
		}
		return { deleted, skippedPrecondition, failed };
	}

	/**
	 * Moves a trashed object, or a folder moved there by mistake, back to its key without replacing anything there, and
	 * returns `true`; returns `false` when a newer object already holds the key, which then stays and a trashed file
	 * is dropped. A trashed folder is never dropped, and on any other failure the trashed item stays where it is.
	 */
	private async restoreFromTrash(trashPath: string, targetPath: string): Promise<boolean> {
		const restored = await localStoreNatives(this.url).renameNoReplaceAsync(
			toNamespacedPath(trashPath),
			toNamespacedPath(targetPath),
		);
		if (!restored) {
			if (!(await lstat(trashPath)).isFile())
				throw new Error(`a newer object holds the key; the folder stays at ${trashPath}`);
			await unlink(trashPath).catch(() => {});
		}
		await syncDirectoryBestEffort(dirname(targetPath));
		return restored;
	}

	private async restoreFromTrashForFailure(trashPath: string, targetPath: string, cause: unknown): Promise<string> {
		const message = cause instanceof Error ? cause.message : String(cause);
		try {
			const restored = await this.restoreFromTrash(trashPath, targetPath);
			return restored
				? `${message}; the object was put back`
				: `${message}; a newer object already holds the key and was kept`;
		} catch (restoreError) {
			const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError);
			return `${message}; the object stays in .trash because putting it back failed: ${restoreMessage}`;
		}
	}

	async touch(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		return this.tracked(() => this.touchOperation(key, options));
	}

	private async touchOperation(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		return this.mapFsErrors("touch", key, () => this.touchInner(key, options));
	}

	private async touchInner(key: string, options?: SnapshotTouchOptions): Promise<boolean> {
		options?.signal?.throwIfAborted();
		const target = await this.resolveConfinedPath(key);
		let st: import("node:fs").BigIntStats;
		try {
			st = await stat(target, { bigint: true });
			if (!st.isFile()) return false;
		} catch (error) {
			if (isErrno(error, "ENOENT", "ENOTDIR")) return false;
			throw this.wrapFsError("touch", key, error);
		}
		if (options?.expectedSha256 !== undefined) {
			const actualSha256 = (await hashFileOffMainThread(target, options.signal)).sha256;
			if (actualSha256 !== options.expectedSha256) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl: this.url,
					key,
					operation: "touch",
					summary: `Checksum mismatch touching "${key}": expected SHA-256 ${options.expectedSha256}, got ${actualSha256}`,
					hint: "The existing object does not match the expected hash and was not re-stamped.",
					retryable: false,
				});
			}
		}
		// Advance mtime strictly past the previous value so the local ETag token always rotates,
		// even on filesystems with coarse (10ms or 1s) mtime resolution.
		const prevStamp = localFileStamp(st);
		const prevMs = Math.ceil(Number(st.mtimeNs) / 1_000_000);
		const candidateOffsets = [Math.max(Date.now(), prevMs + 20), prevMs + 1000];
		try {
			for (const nextMs of candidateOffsets) {
				const nextDate = new Date(nextMs);
				await utimes(target, nextDate, nextDate);
				const updated = await stat(target, { bigint: true });
				if (localFileStamp(updated) !== prevStamp && updated.mtimeNs > st.mtimeNs) {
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
		return this.tracked(() => this.getHeadOperation(chainId, options));
	}

	private async getHeadOperation(
		chainId: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotChainHeadState | undefined> {
		return this.mapFsErrors("getHead", chainId, () => this.getHeadInner(chainId, options));
	}

	private async getHeadInner(
		chainId: string,
		options?: { readonly signal?: AbortSignal },
	): Promise<SnapshotChainHeadState | undefined> {
		options?.signal?.throwIfAborted();
		const key = chainHeadObjectKey(chainId);
		const target = await this.resolveConfinedPath(key);
		try {
			// Read the bytes and the version from one open file: a head swap renames a new file into place, so a separate
			// stat could give the next head's ETag with this head's bytes.
			const handle = await open(target, "r");
			let bytes: Buffer;
			let st: LocalFileStat;
			try {
				st = await handle.stat({ bigint: true });
				bytes = await handle.readFile();
			} finally {
				await handle.close();
			}
			const head = JSON.parse(bytes.toString("utf8")) as SnapshotChainHead;
			return {
				head,
				etag: localVersion(key, st, sha256Bytes(bytes)),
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
		return this.tracked(() => this.compareAndSwapHeadOperation(chainId, nextHead, options));
	}

	private async compareAndSwapHeadOperation(
		chainId: string,
		nextHead: SnapshotChainHead,
		options: CompareAndSwapHeadOptions,
	): Promise<CompareAndSwapHeadResult> {
		return this.mapFsErrors("compareAndSwapHead", chainId, () =>
			this.compareAndSwapHeadInner(chainId, nextHead, options),
		);
	}

	private async compareAndSwapHeadInner(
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
		await mkdir(dirname(await this.resolveConfinedPath(key)), { recursive: true, mode: 0o700 });

		return this.withHeadLock(chainId, options.signal, async () => {
			// The wait for the lock can be long, so check the signal and the path again before any head I/O.
			options.signal?.throwIfAborted();
			const target = await this.resolveConfinedPath(key);
			let existing: SnapshotChainHeadState | undefined;
			try {
				// Under the head lock nothing else replaces the head, so the bytes and the state are of one file.
				const [bytes, st] = await Promise.all([readFile(target), stat(target, { bigint: true })]);
				existing = {
					head: JSON.parse(bytes.toString("utf8")) as SnapshotChainHead,
					etag: localVersion(key, st, sha256Bytes(bytes)),
				};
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
			await this.resolveConfinedPath(key);
			await writeStreamToFileAtomic(
				(async function* () {
					yield payload;
				})(),
				target,
				{ storageUrl: this.url, key, signal: options.signal },
			);
			const st = await stat(target, { bigint: true });
			return { etag: localVersion(key, st, sha256Bytes(payload)), storeNow: new Date() };
		});
	}

	/** Conditional overwrite matching an existing local ETag (used for encrypted CAS corrupt-key repair). */
	async putConditional(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & { readonly ifMatchEtag?: string; readonly ifGenerationMatch?: string },
	): Promise<SnapshotPutIfAbsentResult> {
		return this.tracked(() => this.putConditionalOperation(key, source, options));
	}

	private async putConditionalOperation(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & { readonly ifMatchEtag?: string; readonly ifGenerationMatch?: string },
	): Promise<SnapshotPutIfAbsentResult> {
		return this.mapFsErrors("putConditional", key, () => this.putConditionalInner(key, source, options));
	}

	private async putConditionalInner(
		key: string,
		source: SnapshotByteSource,
		options: SnapshotPutIfAbsentOptions & { readonly ifMatchEtag?: string; readonly ifGenerationMatch?: string },
	): Promise<SnapshotPutIfAbsentResult> {
		const expectedSha256 = assertSha256Hex(options.sha256, this.url);
		const destPath = await this.resolveConfinedPath(key);
		const parentDir = dirname(destPath);
		await mkdir(parentDir, { recursive: true, mode: 0o700 });

		const existing = await readLocalVersion(key, destPath).catch(() => undefined);
		if (existing === undefined || (options.ifMatchEtag !== undefined && existing.etag !== options.ifMatchEtag)) {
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

		const tmpPath = join(await this.privateDir(".tmp"), `.put-${randomUUID()}`);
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
			// The condition and the path are checked again right before every attempt to rename: on Windows a rename held
			// back by an open handle is tried again later, and another writer may have replaced the object by then.
			const stillExpected = async (): Promise<boolean> => {
				await this.resolveConfinedPath(key);
				const current = await readLocalVersion(key, destPath).catch(() => undefined);
				return current !== undefined && (options.ifMatchEtag === undefined || current.etag === options.ifMatchEtag);
			};
			// One lock for every conditional overwrite in this store, held from the last check through the replacing
			// rename: two writers that both found the version they expected can't both replace it. Conditional overwrites
			// are rare (repairs), so one lock file serves them all rather than one per object left in .locks.
			const replaced = await this.withAdvisoryLock(
				"conditional-overwrite.lock",
				{
					operation: "putConditional",
					lock: "conditional overwrite lock",
					key,
					timedOut: `Timed out waiting for the local conditional overwrite lock to replace "${key}"`,
					waitHint: "Another Atomic process is replacing an object in this storage; retry shortly.",
				},
				options.signal,
				() => renameReplacing(tmpPath, destPath, { signal: options.signal, beforeEachAttempt: stillExpected }),
			);
			if (!replaced) {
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
			await syncDirectoryBestEffort(parentDir);
			const st = await stat(destPath, { bigint: true });
			return {
				created: true,
				bytes: Number(st.size),
				etag: localVersion(key, st, expectedSha256),
				lastModified: st.mtime,
				storeNow: new Date(),
			};
		} catch (error) {
			await unlink(tmpPath).catch(() => {});
			throw error;
		}
	}

	async rootFolderId(): Promise<SnapshotFolderId> {
		await this.ensureRoot();
		const { dev, ino } = this.boundRoot!;
		return { dev, ino };
	}

	/** Overwrites and reads back one fixed probe object under the root without listing or deleting. */
	async writeProbe(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
		return this.tracked(() => this.writeProbeOperation(payload, signal));
	}

	private async writeProbeOperation(payload: Uint8Array, signal?: AbortSignal): Promise<void> {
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

	/**
	 * Refuses new operations, waits for the ones in progress to settle (they keep the root folder held), then releases
	 * the folder.
	 */
	async close(): Promise<void> {
		this.closed = true;
		if (this.activeOperations > 0) await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
		const bound = await this.rootBinding?.catch(() => undefined);
		this.releaseFolder();
		await bound?.release();
		// A root adopted but never bound is released here.
		await this.adoptedRoot?.release();
		this.adoptedRoot = undefined;
	}

	/** Runs one public operation, counted so that `close()` releases the root folder only once none is in progress. */
	private async tracked<T>(operation: () => Promise<T>): Promise<T> {
		this.activeOperations += 1;
		try {
			return await operation();
		} finally {
			this.activeOperations -= 1;
			if (this.activeOperations === 0) for (const resolve of this.idleWaiters.splice(0)) resolve();
		}
	}

	/**
	 * Runs `fn` while holding the operating-system advisory lock (`flock`, `LockFileEx`) on the chain head's lock file.
	 * The kernel releases it when its holder exits, so no writer ever judges another's lock stale and takes it over:
	 * a slow holder keeps it, and a waiter gives up at the deadline. The lock file stays in place.
	 */
	private withHeadLock<T>(chainId: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
		return this.withAdvisoryLock(
			`head-${chainId}.lock`,
			{
				operation: "compareAndSwapHead",
				lock: "chain head lock",
				key: chainHeadObjectKey(chainId),
				timedOut: `Timed out waiting for local chain head lock on "${chainId}"`,
				waitHint: "Another Atomic process is saving this worktree chain; retry shortly.",
			},
			signal,
			fn,
		);
	}

	/**
	 * Runs `fn` while holding the operating-system advisory lock on the lock file `.locks/<lockName>`, as
	 * `withHeadLock` describes. `about` names what the lock is for in a refusal.
	 */
	private async withAdvisoryLock<T>(
		lockName: string,
		about: {
			readonly operation: string;
			readonly lock: string;
			readonly key: string;
			readonly timedOut: string;
			readonly waitHint: string;
		},
		signal: AbortSignal | undefined,
		fn: () => Promise<T>,
	): Promise<T> {
		const lockPath = join(await this.privateDir(".locks"), lockName);
		const native = localStoreNatives(this.url);
		// On the clock that never steps, so a wall clock stepped back or forward neither stretches nor cuts the wait.
		const deadline = performance.now() + LOCK_WAIT_TIMEOUT_MS;
		let lock: NativeAdvisoryLock | null = null;
		while (lock === null) {
			signal?.throwIfAborted();
			await this.ensureRoot();
			// The native call opens the path and would follow a link or junction there, so look at it first.
			let held: import("node:fs").Stats | undefined;
			try {
				held = await lstat(lockPath);
			} catch (error) {
				if (!isErrno(error, "ENOENT")) throw error;
			}
			if (held !== undefined && !held.isFile()) {
				throw new SnapshotStoreError({
					code: "invalid-key",
					storageUrl: this.url,
					key: `.locks/${lockName}`,
					operation: about.operation,
					summary: `Local ${about.lock} ".locks/${lockName}" is a symbolic link, junction or folder, not a file`,
					hint: `Remove ".locks/${lockName}" from the snapshots.storage directory; Atomic creates its locks as plain files.`,
					retryable: false,
				});
			}
			const waitMs = Math.max(0, Math.min(LOCK_WAIT_SLICE_MS, deadline - performance.now()));
			try {
				lock = await native.tryAdvisoryLockAsync(toNamespacedPath(lockPath), waitMs);
			} catch (error) {
				await this.ensureRoot();
				throw new SnapshotStoreError({
					code: "unreachable",
					storageUrl: this.url,
					key: `.locks/${lockName}`,
					operation: about.operation,
					summary: `Atomic can't lock ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
					hint: "Check that the folder set in snapshots.storage is writable and on a file system that supports file locks.",
					retryable: false,
					cause: error,
				});
			}
			if (lock === null && performance.now() >= deadline) {
				throw new SnapshotStoreError({
					code: "unreachable",
					storageUrl: this.url,
					key: about.key,
					operation: about.operation,
					summary: about.timedOut,
					hint: about.waitHint,
					retryable: true,
				});
			}
		}
		try {
			return await fn();
		} finally {
			lock.release();
		}
	}

	private deleteFailure(key: string, error: unknown): SnapshotDeleteFailure {
		const mapped =
			error instanceof SnapshotStoreError || !isFsError(error) ? error : this.wrapFsError("deleteMany", key, error);
		return {
			key,
			code: mapped instanceof SnapshotStoreError ? mapped.code : "unreachable",
			message: mapped instanceof Error ? mapped.message : String(mapped),
		};
	}

	/** Turns a raw file-system error from `work` into a {@link SnapshotStoreError}, once, for every public method. */
	private async mapFsErrors<T>(operation: string, key: string, work: () => Promise<T>): Promise<T> {
		try {
			return await work();
		} catch (error) {
			if (error instanceof SnapshotStoreError || !isFsError(error)) throw error;
			throw this.wrapFsError(operation, key, error);
		}
	}

	private wrapFsError(operation: string, key: string, error: unknown): SnapshotStoreError {
		const errno = (error as NodeJS.ErrnoException | undefined)?.code;
		const errorPath = (error as NodeJS.ErrnoException | undefined)?.path;
		const inStore =
			errorPath === undefined ||
			resolve(errorPath) === this.rootDir ||
			isStrictlyInside(this.rootDir, resolve(errorPath)) ||
			(this.boundRoot !== undefined &&
				(resolve(errorPath) === this.boundRoot.path || isStrictlyInside(this.boundRoot.path, resolve(errorPath))));
		const folder = inStore ? this.rootDir : resolve(errorPath);
		const example =
			process.platform === "win32" ? "file:///C:/Users/<you>/atomic-snapshots" : "file://$HOME/atomic-snapshots";
		if (errno === "EACCES" || errno === "EPERM" || errno === "EROFS") {
			const verb = !inStore ? "use" : READ_OPERATIONS.has(operation) ? "read" : "write to";
			const reason = errno === "EROFS" ? "the file system is read-only" : "permission denied";
			const fix =
				errno === "EROFS"
					? `Choose a folder on a writable file system, for example ${example}.`
					: process.platform === "win32"
						? `Choose a folder you own, for example ${example}, or give your account access to ${folder}.`
						: `Choose a folder you own, for example ${example}, or make it writable: sudo mkdir -p ${folder} && sudo chown "$USER" ${folder}`;
			return new SnapshotStoreError({
				code: "access-denied",
				storageUrl: this.url,
				key,
				operation,
				summary: `Atomic can't ${verb} ${folder}: ${reason}`,
				hint: inStore ? fix : `Give your account access to ${folder}, or use another folder.`,
				retryable: false,
				cause: error,
			});
		}
		if (errno === "ENOSPC" || errno === "EDQUOT") {
			return new SnapshotStoreError({
				code: "no-space",
				storageUrl: this.url,
				key,
				operation,
				summary: `The disk that holds snapshot storage ${this.url} is full (${errno}), so nothing was saved`,
				hint:
					"Free space on that disk, then save again. A save that stopped partway leaves the chunks it already stored; " +
					"`atomic snapshots cleanup` deletes them once they are older than its grace period (1 hour by default), or right " +
					"away with `atomic snapshots cleanup --grace 0 --no-active-writers` while nothing else saves to this storage.",
				retryable: false,
				cause: error,
			});
		}
		return new SnapshotStoreError({
			code: "unreachable",
			storageUrl: this.url,
			key,
			operation,
			summary: `Atomic can't use ${folder} (${errno ?? "I/O error"})`,
			hint: "Check that the folder set in snapshots.storage exists, is mounted, is writable and has free space.",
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
