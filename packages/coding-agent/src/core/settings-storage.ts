import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import { randomUUID } from "crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	promises as fsPromises,
	fstatSync,
	lstatSync,
	mkdirSync,
	type NoParamCallback,
	openSync,
	type PathLike,
	readlinkSync,
	renameSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "fs";
import { lstat, mkdir, open, readFile, readlink } from "fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME } from "../config.js";
import { parseJsonFileContent } from "../utils/json.ts";
import { pathExists } from "../utils/path-exists.ts";
import { normalizePath, resolvePath } from "../utils/paths.ts";
import { readTextFileSync } from "../utils/read-text-file.ts";
import { realPathAsync, realPathSync } from "../utils/real-path.ts";
import { normalizeAzureSettings } from "./azure-provider-compat.js";
import {
	clearLockHolder,
	clearLockHolderAsync,
	prepareLockTakeover,
	recordLockHolder,
	recordLockHolderAsync,
	takeOverDeadHolder,
	takeOverDeadHolderAsync,
} from "./lock-holder.js";
import { releaseLock, releaseLockSync } from "./lock-release.ts";
import { inLockTurn, type LockFileSystem, type LockWait, waitForLock, waitForLockSync } from "./lock-wait.ts";
import { renameReplacing, renameReplacingAsync } from "./rename-retry.ts";
import { type ReplacedFile, readReplacedFile, readReplacedFileSync } from "./replaced-file-read.ts";
import {
	createLockDirectory,
	type LockDirectoryCreation,
	lockDirectoryCreatedBeforeExit,
} from "./settings-lock-directory.ts";
import { deepMergeSettings } from "./settings-merge.js";
import type {
	AsyncSettingsStorage,
	Settings,
	SettingsFieldOrigin,
	SettingsLayer,
	SettingsScope,
	SettingsStorage,
} from "./settings-types.ts";

/**
 * How long a save waits for one other process to release a settings file's lock. Kept short: a synchronous wait blocks
 * this process, so a lock it holds asynchronously stops being refreshed and would be taken over as stale.
 */
const SETTINGS_LOCK_WAIT_MS = 200;
const SETTINGS_LOCK_POLL_MIN_MS = 10;
const SETTINGS_LOCK_POLL_MAX_MS = 50;
/** How old a settings lock must be before it is judged left by a process that cannot be proven dead. */
const SETTINGS_LOCK_STALE_MS = 10_000;

/**
 * How many times a save is merged again into a settings file that changed after it was read. Editors save without the
 * lock, so a save checks the file is still what it read before replacing it; one that keeps changing is left to the
 * editor.
 */
const SETTINGS_CHANGED_RETRIES = 3;

/** The settings file no longer holds what the save read: something saved it without the lock, such as an editor. */
export class SettingsFileChangedError extends Error {
	readonly code = "ECHANGED";
	constructor(path: string) {
		super(`${path} changed while it was being saved`);
	}
}

/** The content a save read from a settings file: `undefined` when the file did not exist. */
export interface SettingsFileExpectation {
	readonly content: string | undefined;
}

/**
 * How a settings file's folder is made when missing: the agent directory (global settings) is requested with mode 700,
 * so a shell with umask 002 doesn't make it writable by the group, as `main` makes it; a project's folder as before.
 */
function privateAgentFolder(scope: SettingsScope): { recursive: true; mode?: number } {
	return scope === "global" ? { recursive: true, mode: 0o700 } : { recursive: true };
}

/** Whether the layer at `readPath` is the primary settings file at `primaryPath`, the one this storage saves. */
function isPrimary(readPath: string, primaryPath: string): boolean {
	return readPath === normalizePath(primaryPath);
}

/** The primary settings file a read takes without the write lock: saves lock its path, also when it is a link. */
function primarySettingsFileForRead(primaryPath: string, readPath: string): ReplacedFile {
	return {
		path: readPath,
		lockPath: `${primaryPath}.lock`,
		lockStaleMs: SETTINGS_LOCK_STALE_MS,
		isMissing: (error) => error.code === "ENOENT" || error.code === "ENOTDIR",
	};
}

function contentIfPresent(path: string): string | undefined {
	try {
		return readTextFileSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
}

function fileModeIfPresent(path: string): number | undefined {
	try {
		const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		try {
			return fstatSync(fd).mode & 0o777;
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
		throw error;
	}
}

async function fileModeIfPresentAsync(path: string): Promise<number | undefined> {
	try {
		const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		try {
			return (await handle.stat()).mode & 0o777;
		} finally {
			await handle.close();
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
		throw error;
	}
}

function isSettingsFileChanged(error: unknown): boolean {
	return error instanceof SettingsFileChangedError;
}

/** A rename that cannot replace the file at all: it is a mount point (EBUSY), or on another device (EXDEV). */
const UNREPLACEABLE_FILE_CODES: ReadonlySet<string> = new Set(["EBUSY", "EXDEV"]);

/** How {@link writeSettingsFile} wrote a file: `replaced` whole, or `in-place` because the file cannot be replaced. */
export type SettingsFileWrite =
	| { readonly mode: "replaced" }
	| { readonly mode: "in-place"; readonly reason: NodeJS.ErrnoException };

const inPlaceWrites = new Map<string, NodeJS.ErrnoException>();

/** The settings files this process wrote in place, each with the rename failure that first required it. */
export function settingsFilesWrittenInPlace(): ReadonlyMap<string, NodeJS.ErrnoException> {
	return inPlaceWrites;
}

/** How many symbolic links a settings path may pass through, as the Linux kernel allows. */
const MAX_SYMLINK_HOPS = 40;

/**
 * The file a settings path names: its real path, or, when the file does not exist yet, the end of its symbolic link
 * chain, each link resolved against its own directory. A cycle or an overlong chain throws `ELOOP`, as writing through
 * the link would.
 */
export function settingsFileTarget(path: string): string {
	if (existsSync(path)) return realPathSync(path);
	let current = path;
	for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
		if (!lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return current;
		const link = readlinkSync(current);
		// Joined without normalizing, so a linked directory resolves before `..` as writing through the link would.
		current = isAbsolute(link) ? link : `${dirname(current)}${sep}${link}`;
	}
	throw tooManySymlinks(path);
}

export async function settingsFileTargetAsync(path: string): Promise<string> {
	if (await pathExists(path)) return realPathAsync(path);
	let current = path;
	for (let hop = 0; hop <= MAX_SYMLINK_HOPS; hop += 1) {
		if (!(await lstatIfPresent(current))?.isSymbolicLink()) return current;
		const link = await readlink(current);
		current = isAbsolute(link) ? link : `${dirname(current)}${sep}${link}`;
	}
	throw tooManySymlinks(path);
}

function tooManySymlinks(path: string): Error {
	return Object.assign(new Error(`ELOOP: too many symbolic links encountered, write '${path}'`), {
		code: "ELOOP",
		path,
	});
}

async function lstatIfPresent(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
}

async function readIfPresent(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf-8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
}

/**
 * Replace a settings file so readers and a killed or out-of-space writer only ever leave the old or the new content:
 * write a sibling temporary file with the same mode, then rename it over the file. A symbolic link stays a link; its
 * target is replaced, or created when it does not exist yet. A file that cannot be replaced, such as a single file
 * mounted into a container, is written in place instead, under the caller's lock; that fallback is returned and
 * recorded in {@link settingsFilesWrittenInPlace}. With `expected`, a file that no longer holds the content the caller
 * read is left as it is and {@link SettingsFileChangedError} is thrown, so a save never replaces an editor's.
 */
export function writeSettingsFile(
	path: string,
	content: string,
	expected?: SettingsFileExpectation,
): SettingsFileWrite {
	const target = settingsFileTarget(path);
	const mode = fileModeIfPresent(target);
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	// Before every attempt to replace it: a rename Windows refuses for a moment is tried again for about two seconds.
	const assertUnchanged = () => {
		if (expected !== undefined && contentIfPresent(target) !== expected.content)
			throw new SettingsFileChangedError(path);
	};
	try {
		writeFileSync(temporary, content, { encoding: "utf-8", ...(mode === undefined ? {} : { mode }) });
		if (mode !== undefined) chmodSync(temporary, mode);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
	try {
		renameReplacing(temporary, target, process.platform, (from, to) => {
			assertUnchanged();
			renameSync(from, to);
		});
		return { mode: "replaced" };
	} catch (error) {
		rmSync(temporary, { force: true });
		const reason = error as NodeJS.ErrnoException;
		if (!UNREPLACEABLE_FILE_CODES.has(reason.code ?? "")) throw error;
		assertUnchanged();
		writeFileSync(target, content, "utf-8");
		if (!inPlaceWrites.has(target)) inPlaceWrites.set(target, reason);
		return { mode: "in-place", reason };
	}
}

export async function writeSettingsFileAsync(
	path: string,
	content: string,
	expected?: SettingsFileExpectation,
): Promise<SettingsFileWrite> {
	const target = await settingsFileTargetAsync(path);
	const mode = await fileModeIfPresentAsync(target);
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	const assertUnchanged = async () => {
		if (expected !== undefined && (await readIfPresent(target)) !== expected.content)
			throw new SettingsFileChangedError(path);
	};
	try {
		await fsPromises.writeFile(temporary, content, { encoding: "utf-8", ...(mode === undefined ? {} : { mode }) });
		if (mode !== undefined) await fsPromises.chmod(temporary, mode);
	} catch (error) {
		await fsPromises.rm(temporary, { force: true });
		throw error;
	}
	try {
		await renameReplacingAsync(temporary, target, process.platform, async (from, to) => {
			await assertUnchanged();
			await fsPromises.rename(from, to);
		});
		return { mode: "replaced" };
	} catch (error) {
		await fsPromises.rm(temporary, { force: true });
		const reason = error as NodeJS.ErrnoException;
		if (!UNREPLACEABLE_FILE_CODES.has(reason.code ?? "")) throw error;
		await assertUnchanged();
		await fsPromises.writeFile(target, content, "utf-8");
		if (!inPlaceWrites.has(target)) inPlaceWrites.set(target, reason);
		return { mode: "in-place", reason };
	}
}

const locksHeldAsynchronously = new Set<string>();
const lockCreations = new Map<string, LockDirectoryCreation>();

function removeCreatedLock(lockPath: string): void {
	try {
		rmdirSync(lockPath);
	} catch {}
}

function stagedLockMkdir(fs: LockFileSystem, path: string, lockPath: string): LockFileSystem["mkdir"] {
	return ((target: PathLike, ...rest: unknown[]) => {
		if (resolve(String(target)) !== resolve(lockPath)) {
			fs.mkdir(target, ...(rest as [NoParamCallback]));
			return;
		}
		const callback = rest.at(-1) as NoParamCallback;
		const creation = createLockDirectory(String(target));
		lockCreations.set(path, creation);
		creation.created.then(
			() => callback(null),
			(error: NodeJS.ErrnoException) => {
				if (lockCreations.get(path) === creation) lockCreations.delete(path);
				callback(error);
			},
		);
	}) as LockFileSystem["mkdir"];
}

function parsesAsJson(content: string): boolean {
	try {
		parseJsonFileContent(content);
		return true;
	} catch {
		return false;
	}
}

const fileSettingsAgentDirs = new WeakMap<FileSettingsStorage, string>();

export function globalSettingsDirectoryOf(storage: unknown): string | undefined {
	return storage instanceof FileSettingsStorage ? fileSettingsAgentDirs.get(storage) : undefined;
}

export class FileSettingsStorage implements SettingsStorage, AsyncSettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;
	private globalReadPaths: string[];
	private projectReadPaths: string[];
	private knownContent = new Map<string, string | undefined>();

	constructor(cwd: string, agentDir: string, options?: { globalReadPaths?: string[]; projectReadPaths?: string[] }) {
		const resolvedCwd = resolvePath(cwd);
		const resolvedAgentDir = resolvePath(agentDir);
		fileSettingsAgentDirs.set(this, resolvedAgentDir);
		this.globalSettingsPath = join(resolvedAgentDir, "settings.json");
		this.projectSettingsPath = join(resolvedCwd, CONFIG_DIR_NAME, "settings.json");
		this.globalReadPaths = (options?.globalReadPaths ?? [this.globalSettingsPath]).map((path) => normalizePath(path));
		this.projectReadPaths = (options?.projectReadPaths ?? [this.projectSettingsPath]).map((path) =>
			normalizePath(path),
		);
	}

	getFieldOrigin(scope: SettingsScope, field: keyof Settings): SettingsFieldOrigin | undefined {
		const index = this.fieldSourceIndex(scope, field);
		if (index === undefined) return undefined;
		return index === 0 ? "primary" : "legacy";
	}

	getFieldPath(scope: SettingsScope, field: string): string | undefined {
		const index = this.fieldSourceIndex(scope, field);
		return index === undefined
			? undefined
			: (scope === "global" ? this.globalReadPaths : this.projectReadPaths)[index];
	}

	private fieldSourceIndex(scope: SettingsScope, field: string): number | undefined {
		const readPaths = scope === "global" ? this.globalReadPaths : this.projectReadPaths;
		for (const [index, readPath] of readPaths.entries()) {
			const content = this.knownContent.get(readPath);
			if (content === undefined) continue;
			try {
				const parsed = parseJsonFileContent(content) as Settings;
				if (Object.hasOwn(parsed, field)) return index;
			} catch {
				return undefined;
			}
		}
		return undefined;
	}

	private remember(path: string, content: string | undefined): void {
		this.knownContent.set(normalizePath(path), content);
	}

	private rememberLayers(scope: SettingsScope, layers: SettingsLayer[]): SettingsLayer[] {
		for (const readPath of scope === "global" ? this.globalReadPaths : this.projectReadPaths)
			this.knownContent.set(readPath, layers.find((layer) => layer.path === readPath)?.content);
		return layers;
	}

	private lockWait(path: string): Omit<LockWait, "takeOver"> {
		return {
			lockPath: `${path}.lock`,
			staleMs: SETTINGS_LOCK_STALE_MS,
			holderWaitMs: SETTINGS_LOCK_WAIT_MS,
			pollMinMs: SETTINGS_LOCK_POLL_MIN_MS,
			pollMaxMs: SETTINGS_LOCK_POLL_MAX_MS,
			retryable: (error) => {
				const code = (error as NodeJS.ErrnoException).code;
				// Windows reports a lock folder another process is creating or removing as EPERM, as for trust.json and auth.json.
				return code === "ELOCKED" || (code === "EPERM" && process.platform === "win32");
			},
			stuck: (error) => error as Error,
			contended: (error, waitedMs) =>
				Object.assign(
					new Error(`Other processes kept saving ${path} for ${formatDurationText(waitedMs)}`, {
						cause: error,
					}),
					{
						code: "ELOCKED",
					},
				),
		};
	}

	/**
	 * Takes the lock of the settings file `path`, waiting while other processes save to it (see {@link waitForLockSync}).
	 * A lock whose holder is proven dead is taken over at once (#5161), and this process is named as the holder.
	 */
	private acquireLockSyncWithRetry(path: string): () => void {
		const lockPath = `${path}.lock`;
		const release = waitForLockSync(
			(fs) => lockfile.lockSync(path, { realpath: false, stale: SETTINGS_LOCK_STALE_MS, fs }),
			{ ...this.lockWait(path), takeOver: () => takeOverDeadHolder(lockPath) },
		);
		recordLockHolder(lockPath);
		return () => {
			clearLockHolder(lockPath);
			release();
		};
	}

	private async acquireLockWithRetry(path: string): Promise<() => Promise<void>> {
		const lockPath = `${path}.lock`;
		let release: () => Promise<void>;
		try {
			release = await waitForLock(
				(fs) =>
					lockfile.lock(path, {
						realpath: false,
						stale: SETTINGS_LOCK_STALE_MS,
						retries: 0,
						fs: { ...fs, mkdir: stagedLockMkdir(fs, path, lockPath) },
					}),
				{ ...this.lockWait(path), takeOver: () => takeOverDeadHolderAsync(lockPath) },
			);
		} finally {
			lockCreations.delete(path);
		}
		locksHeldAsynchronously.add(path);
		await recordLockHolderAsync(lockPath);
		return async () => {
			try {
				await clearLockHolderAsync(lockPath);
				await release();
			} finally {
				locksHeldAsynchronously.delete(path);
			}
		};
	}

	private readMergedSettings(readPaths: string[]): string | undefined {
		let merged: Settings | undefined;
		for (let i = readPaths.length - 1; i >= 0; i--) {
			const readPath = readPaths[i]!;
			merged = this.mergeFile(merged, readPath, contentIfPresent(readPath));
		}
		return merged === undefined ? undefined : JSON.stringify(merged, null, 2);
	}

	private async readMergedSettingsAsync(readPaths: string[]): Promise<string | undefined> {
		let merged: Settings | undefined;
		for (let i = readPaths.length - 1; i >= 0; i--) {
			const readPath = readPaths[i]!;
			merged = this.mergeFile(merged, readPath, await readIfPresent(readPath));
		}
		return merged === undefined ? undefined : JSON.stringify(merged, null, 2);
	}

	private mergeFile(merged: Settings | undefined, path: string, content: string | undefined): Settings | undefined {
		this.remember(path, content);
		if (content === undefined) return merged;
		try {
			const parsed = parseJsonFileContent(content) as Settings;
			return deepMergeSettings(merged ?? {}, normalizeAzureSettings(parsed));
		} catch (error) {
			if (error instanceof Error) (error as Error & { path?: string }).path = path;
			throw error;
		}
	}

	/**
	 * Reads each settings file of `scope` without the write lock (#5161): saves replace a file whole with a rename, so a
	 * read sees the last complete file, and a lock left by a killed process never stops a read. A read that finds the
	 * file missing while a save holds its lock waits for that save (#4952). Only a file written in
	 * place, because it cannot be replaced, may be read halfway; a read that does not parse is repeated under the lock,
	 * and when the lock cannot be had, the file as read stands and its parse error is reported.
	 */
	readLayers(scope: SettingsScope): SettingsLayer[] {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const readPaths = scope === "global" ? this.globalReadPaths : this.projectReadPaths;
		// Without the lock, a read of the primary file waits for a save of it in progress; under the lock none can be.
		const read = (unlocked: boolean) => {
			const layers: SettingsLayer[] = [];
			for (const readPath of readPaths) {
				const content =
					unlocked && isPrimary(readPath, path)
						? readReplacedFileSync(primarySettingsFileForRead(path, readPath))
						: contentIfPresent(readPath);
				if (content !== undefined) layers.push({ path: readPath, content });
			}
			return layers;
		};
		const layers = read(true);
		if (layers.every(({ content }) => parsesAsJson(content)) || !existsSync(path))
			return this.rememberLayers(scope, layers);
		let release: () => void;
		try {
			release = this.acquireLockSyncWithRetry(path);
		} catch {
			return this.rememberLayers(scope, layers);
		}
		try {
			return this.rememberLayers(scope, read(false));
		} finally {
			releaseLockSync(release, path);
		}
	}

	async readLayersAsync(scope: SettingsScope): Promise<SettingsLayer[]> {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const readPaths = scope === "global" ? this.globalReadPaths : this.projectReadPaths;
		const read = async (unlocked: boolean) => {
			const layers: SettingsLayer[] = [];
			for (const readPath of readPaths) {
				const content =
					unlocked && isPrimary(readPath, path)
						? await readReplacedFile(primarySettingsFileForRead(path, readPath))
						: await readIfPresent(readPath);
				if (content !== undefined) layers.push({ path: readPath, content });
			}
			return layers;
		};
		const layers = await read(true);
		if (layers.every(({ content }) => parsesAsJson(content)) || !(await pathExists(path)))
			return this.rememberLayers(scope, layers);
		return inLockTurn(path, async () => {
			let release: () => Promise<void>;
			try {
				release = await this.acquireLockWithRetry(path);
			} catch {
				return this.rememberLayers(scope, layers);
			}
			try {
				return this.rememberLayers(scope, await read(false));
			} finally {
				await releaseLock(release, path);
			}
		});
	}

	async prepareWriteLock(scope: SettingsScope): Promise<void> {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		await prepareLockTakeover(`${path}.lock`);
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const readPaths = scope === "global" ? this.globalReadPaths : this.projectReadPaths;
		const dir = dirname(path);

		let release: (() => void) | undefined;
		try {
			// Only create directory and lock if the primary file exists or we need to write.
			const fileExists = existsSync(path);
			if (fileExists) {
				release = this.acquireLockSyncWithRetry(path);
			}
			for (let attempt = 0; ; attempt += 1) {
				const current = this.readMergedSettings(readPaths);
				const expected = { content: this.primaryContentRead(path, readPaths) };
				const next = fn(current);
				if (next === undefined) break;
				// Only create directory when we actually need to write.
				mkdirSync(dir, privateAgentFolder(scope));
				if (!release) {
					release = this.acquireLockSyncWithRetry(path);
				}
				try {
					writeSettingsFile(path, next, expected);
					this.remember(path, next);
					break;
				} catch (error) {
					if (!isSettingsFileChanged(error) || attempt >= SETTINGS_CHANGED_RETRIES) throw error;
				}
			}
		} finally {
			if (release) {
				releaseLockSync(release, path);
			}
		}
	}

	async withLockAsync(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): Promise<void> {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const readPaths = scope === "global" ? this.globalReadPaths : this.projectReadPaths;
		const dir = dirname(path);

		await inLockTurn(path, async () => {
			let release: (() => Promise<void>) | undefined;
			try {
				if (await pathExists(path)) {
					release = await this.acquireLockWithRetry(path);
				}
				for (let attempt = 0; ; attempt += 1) {
					const current = await this.readMergedSettingsAsync(readPaths);
					const expected = { content: await this.primaryContentReadAsync(path, readPaths) };
					const next = fn(current);
					if (next === undefined) break;
					await mkdir(dir, privateAgentFolder(scope));
					if (!release) {
						release = await this.acquireLockWithRetry(path);
					}
					try {
						await writeSettingsFileAsync(path, next, expected);
						this.remember(path, next);
						break;
					} catch (error) {
						if (!isSettingsFileChanged(error) || attempt >= SETTINGS_CHANGED_RETRIES) throw error;
					}
				}
			} finally {
				if (release) {
					await releaseLock(release, path);
				}
			}
		});
	}

	withPrimaryWriteLock(scope: SettingsScope, fn: (currentPrimary: string | undefined) => string | undefined): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		mkdirSync(dirname(path), privateAgentFolder(scope));

		const release = this.acquireLockSyncWithRetry(path);
		try {
			this.rewritePrimary(path, fn);
		} finally {
			releaseLockSync(release, path);
		}
	}

	/** Write `fn` of the primary file, merged again into it while something saves it without the lock. */
	private rewritePrimary(path: string, fn: (currentPrimary: string | undefined) => string | undefined): void {
		for (let attempt = 0; ; attempt += 1) {
			const currentPrimary = contentIfPresent(path);
			const next = fn(currentPrimary);
			try {
				if (next !== undefined) writeSettingsFile(path, next, { content: currentPrimary });
				this.remember(path, next ?? currentPrimary);
				return;
			} catch (error) {
				if (!isSettingsFileChanged(error) || attempt >= SETTINGS_CHANGED_RETRIES) throw error;
			}
		}
	}

	private primaryContentRead(path: string, readPaths: string[]): string | undefined {
		const key = normalizePath(path);
		return readPaths.includes(key) ? this.knownContent.get(key) : contentIfPresent(path);
	}

	private async primaryContentReadAsync(path: string, readPaths: string[]): Promise<string | undefined> {
		const key = normalizePath(path);
		return readPaths.includes(key) ? this.knownContent.get(key) : readIfPresent(path);
	}

	withPrimaryWriteLockAtExit(
		scope: SettingsScope,
		fn: (currentPrimary: string | undefined) => string | undefined,
	): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const creation = lockCreations.get(path);
		const createdHere = creation !== undefined && lockDirectoryCreatedBeforeExit(creation);
		if (!locksHeldAsynchronously.has(path) && !createdHere) {
			this.withPrimaryWriteLock(scope, fn);
			return;
		}
		try {
			this.rewritePrimary(path, fn);
		} finally {
			if (createdHere) removeCreatedLock(`${path}.lock`);
		}
	}

	async withPrimaryWriteLockAsync(
		scope: SettingsScope,
		fn: (currentPrimary: string | undefined) => string | undefined,
	): Promise<void> {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		await mkdir(dirname(path), privateAgentFolder(scope));

		await inLockTurn(path, async () => {
			const release = await this.acquireLockWithRetry(path);
			try {
				for (let attempt = 0; ; attempt += 1) {
					const currentPrimary = await readIfPresent(path);
					const next = fn(currentPrimary);
					try {
						if (next !== undefined) await writeSettingsFileAsync(path, next, { content: currentPrimary });
						this.remember(path, next ?? currentPrimary);
						break;
					} catch (error) {
						if (!isSettingsFileChanged(error) || attempt >= SETTINGS_CHANGED_RETRIES) throw error;
					}
				}
			} finally {
				await releaseLock(release, path);
			}
		});
	}
}

export class InMemorySettingsStorage implements SettingsStorage, AsyncSettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}

	async withLockAsync(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): Promise<void> {
		this.withLock(scope, fn);
	}

	getFieldOrigin(scope: SettingsScope, field: keyof Settings): SettingsFieldOrigin | undefined {
		const raw = scope === "global" ? this.global : this.project;
		const settings = JSON.parse(raw ?? "{}") as Settings;
		return Object.hasOwn(settings, field) ? "primary" : undefined;
	}
}

interface SynchronousSettingsStorage {
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
	withPrimaryWriteLock?(scope: SettingsScope, fn: (currentPrimary: string | undefined) => string | undefined): void;
	readLayers?(scope: SettingsScope): SettingsLayer[];
}

class SynchronousSettingsStorageAdapter implements AsyncSettingsStorage {
	readonly withPrimaryWriteLockAsync?: (
		scope: SettingsScope,
		fn: (currentPrimary: string | undefined) => string | undefined,
	) => Promise<void>;
	readonly readLayersAsync?: (scope: SettingsScope) => Promise<SettingsLayer[]>;
	private readonly storage: SynchronousSettingsStorage;

	constructor(storage: SynchronousSettingsStorage) {
		this.storage = storage;
		if (storage.withPrimaryWriteLock) {
			this.withPrimaryWriteLockAsync = async (scope, fn) => {
				storage.withPrimaryWriteLock?.(scope, fn);
			};
		}
		if (storage.readLayers) this.readLayersAsync = async (scope) => storage.readLayers?.(scope) ?? [];
	}

	async withLockAsync(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): Promise<void> {
		this.storage.withLock(scope, fn);
	}
}

export function asyncSettingsStorage(storage: SettingsStorage): AsyncSettingsStorage {
	return hasAsyncMembers(storage) ? storage : new SynchronousSettingsStorageAdapter(storage);
}

function hasAsyncMembers(storage: SettingsStorage): storage is SettingsStorage & AsyncSettingsStorage {
	if (typeof storage.withLockAsync !== "function") return false;
	if (
		storage instanceof FileSettingsStorage &&
		storage.withPrimaryWriteLock !== FileSettingsStorage.prototype.withPrimaryWriteLock &&
		storage.withPrimaryWriteLockAsync === FileSettingsStorage.prototype.withPrimaryWriteLockAsync
	) {
		return false;
	}
	return true;
}
