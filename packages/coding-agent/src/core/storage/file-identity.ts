import { createHash, randomUUID } from "node:crypto";
import {
	type BigIntStats,
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import {
	access,
	chmod,
	link,
	lstat,
	mkdir,
	opendir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, constants as osConstants } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, parse, posix, relative, resolve, sep, win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { memoizeAsync } from "../../utils/memoize-async.js";
import { readTextFileSync } from "../../utils/read-text-file.ts";
import { fileGenerationOf, learnCreationTime, learnCreationTimeSync, legacyFileGenerationOf } from "./creation-time.js";
import type { SqliteDatabase } from "./database.js";
import type { StorageInputSelection, StorageSettingsSelection } from "./selection.js";

const CONFIG_DIR_NAME = ".atomic";
const ENV_AGENT_DIR = "ATOMIC_CODING_AGENT_DIR";
const LEGACY_ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";
const ATOMIC_STORE_FILES = [
	join("workflows", "journal.sqlite"),
	join("workflows", "journal", "catalog.sqlite"),
	join("workflows", "pool", "host-id"),
] as const;
const ADOPTION_CLAIM_FILE = ".adopted-by";
const PARENT_CLAIM_FILE = ".atomic-storage-parent-owner";
const HOME_DECISION_FILE = ".atomic-storage-home";
/**
 * An owner's ID, in its agent directory: a parent claim names its owner by it, and the owners index finds it by it. The
 * file also records the identity of the directory it was written for, so a copy of the directory, which copies the
 * file, does not take the ID for its own.
 */
const OWNER_ID_FILE = ".atomic-storage-owner-id";
/**
 * The owners index, in the default agent directory every profile of a user shares: one file per owner ID, naming where
 * the agent directory with that ID was when it last started.
 */
const OWNERS_INDEX_DIR = "storage-owners";
const OWNER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ADOPTION_NOTICE_SUFFIX = ".notified";
/**
 * When Atomic last warned that a search for a claim's owner stopped at the cap: one file per claim, in the default
 * agent directory every profile of a user shares, so the warning is shown once a day whichever profile starts.
 */
const SEARCH_NOTICES_DIR = "storage-notices";
/** How long a lookup trusts a record that the search for a claim's owner stopped at the cap, and how long a warning about it stays shown: a day. */
const SEARCH_STOP_TTL_MS = 86_400_000;
const CLI_SELECTION = Symbol.for("@bastani/atomic/storage/cli-selection");
const STORAGE_ENV_NAMES = ["ATOMIC_STORAGE", "ATOMIC_SESSIONS_STORAGE", "ATOMIC_WORKFLOWS_JOURNAL"] as const;
const ATOMIC_SETTING_KEYS: ReadonlySet<string> = new Set([
	"defaultProvider",
	"defaultModel",
	"defaultThinkingLevel",
	"enabledModels",
	"thinkingBudgets",
	"branchSummary",
	"sessionSummary",
	"modelRouting",
	"enableSkillCommands",
	"showHardwareCursor",
	"doubleEscapeAction",
	"storage",
	"sessions",
	"workflows",
]);
const AGENT_DIR_STATE_ENTRIES: ReadonlySet<string> = new Set([
	HOME_DECISION_FILE,
	OWNER_ID_FILE,
	OWNERS_INDEX_DIR,
	SEARCH_NOTICES_DIR,
	"open-sessions",
	"extensions",
	"skills",
	"prompts",
	"themes",
	"agents",
	"trust.json",
	"pool-host-id",
	"atomic-debug.log",
	"pi-debug.log",
	"intercom",
	"worktree-snapshots",
	"released-history",
	"compaction-diagnostics",
	"workflow-logs",
	"blueprint-actions",
]);

interface StorageHomeSelection extends StorageSettingsSelection {
	readonly dir?: string;
	readonly database?: SqliteDatabase;
}

export interface StorageHomeSettings {
	readonly storage?: StorageInputSelection | { readonly dir: string };
	readonly sessions?: { readonly storage?: StorageInputSelection | { readonly dir: string } } | null;
	readonly workflows?: { readonly journal?: StorageInputSelection } | string[] | null;
}

interface SettledStorageHome {
	readonly home: string;
	readonly defaultHome?: boolean;
	readonly workflowsDir: string;
	readonly sessionDatabasePath: string;
	readonly sharedStoragePath: string;
	readonly adoptedClaim?: string;
	readonly decisionId?: string;
	readonly canonicalAgentPath?: string;
	readonly provisionalWithoutSettings?: boolean;
	readonly rejectedParentAdoption?: { readonly legacyTargets: readonly string[] };
}

interface StorageHomeCacheKey {
	readonly platform: NodeJS.Platform;
	readonly rawHome: string;
	readonly rawAgentDir: string;
	readonly cwd: string | undefined;
}

interface CachedStorageHome extends StorageHomeCacheKey {
	readonly entry: SettledStorageHome;
}

const fastStorageHomes = new Map<string, CachedStorageHome>();
const settledStorageHomes = new Map<string, SettledStorageHome>();
let lastStorageHome: CachedStorageHome | undefined;

interface StorageFileStat {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	readonly birthtimeNs: bigint;
	readonly symbolicLink: boolean;
	/** The permission bits, with the setuid, setgid and sticky bits. */
	readonly mode: number;
}

interface StorageDirectoryEntry {
	readonly name: string;
	readonly directory: boolean;
	readonly file: boolean;
	readonly symbolicLink: boolean;
}

interface StorageIo {
	stat(path: string): StorageFileStat;
	lstat(path: string): StorageFileStat | undefined;
	realpath(path: string): string;
	exists(path: string): boolean;
	isDirectory(path: string): boolean;
	readFile(path: string): string;
	readdir(path: string): string[];
	/** The directory's first `limit` entries, in the order the file system lists them. */
	listDirectory(path: string, limit: number): StorageDirectoryEntry[];
	writeNewFile(path: string, contents: string, mode: number | undefined): void;
	link(from: string, to: string): void;
	renameNoReplace(from: string, to: string): boolean | undefined;
	rename(from: string, to: string): void;
	chmod(path: string, mode: number): void;
	remove(path: string): void;
	mkdir(path: string): void;
	sleep(ms: number): void;
	/** Learns whether the file system of `directory` keeps creation times; see `creation-time.ts`. */
	learnCreationTime(directory: string): void;
}

type StorageIoOp = keyof StorageIo;
type StorageIoRequest = {
	[Op in StorageIoOp]: { readonly op: Op; readonly args: Parameters<StorageIo[Op]> };
}[StorageIoOp];
type StorageIoResult = ReturnType<StorageIo[StorageIoOp]>;
type StorageSettingsRequest = { readonly op: "settings"; readonly args: readonly [] };
type StorageAllRequest = {
	readonly op: "all";
	readonly args: readonly [readonly unknown[], (item: unknown) => StorageSteps<unknown>];
};
type StorageRequest = StorageIoRequest | StorageSettingsRequest | StorageAllRequest;
type AsyncStorageIo = {
	readonly [Op in StorageIoOp]: (...args: Parameters<StorageIo[Op]>) => Promise<ReturnType<StorageIo[Op]>>;
};

export type StorageSteps<T> = Generator<StorageRequest, T, unknown>;

/** The native addon's no-replace renames, as the addon exports them. */
export interface ClaimRenamer {
	readonly renameNoReplace: (from: string, to: string) => boolean;
	readonly renameNoReplaceAsync?: (from: string, to: string) => Promise<boolean>;
}

let claimRenamer: ClaimRenamer | null | undefined;

function nativeClaimRenamer(): ClaimRenamer | null {
	if (claimRenamer === undefined) {
		claimRenamer = null;
		for (const anchor of [import.meta.url, process.execPath]) {
			try {
				const binding = createRequire(anchor)("@bastani/atomic-natives") as ClaimRenamer;
				if (typeof binding.renameNoReplace === "function") {
					claimRenamer = binding;
					break;
				}
			} catch {}
		}
	}
	return claimRenamer;
}

/**
 * Renames `from` to `to` unless `to` exists, with the addon's non-blocking rename: true when renamed, false when `to`
 * exists. Undefined without that rename, which leaves the claim to exclusive create, as without the addon.
 */
export async function renameNoReplaceWithoutBlocking(
	renamer: ClaimRenamer | null,
	from: string,
	to: string,
): Promise<boolean | undefined> {
	if (typeof renamer?.renameNoReplaceAsync !== "function") return undefined;
	try {
		return await renamer.renameNoReplaceAsync(from, to);
	} catch (error) {
		throw withNativeErrorCode(error);
	}
}

/** Windows system error numbers a native call reports, as the errno codes Node reports for them. */
const WINDOWS_ERROR_CODES: Readonly<Record<number, string>> = {
	2: "ENOENT",
	3: "ENOENT",
	5: "EPERM",
	19: "EROFS",
	32: "EBUSY",
	33: "EBUSY",
	80: "EEXIST",
	183: "EEXIST",
};

/**
 * Native calls fail with a generic status whose message ends with the OS error number (`... (os error 32)`). Gives the
 * error the errno code Node would report for that number, so callers can tell a busy file from a read-only one.
 */
function withNativeErrorCode(error: unknown): unknown {
	if (!(error instanceof Error)) return error;
	const code = (error as NodeJS.ErrnoException).code;
	if (typeof code === "string" && code.startsWith("E")) return error;
	const match = /\(os error (\d+)\)/.exec(error.message);
	if (match === null) return error;
	const number = Number(match[1]);
	const mapped =
		process.platform === "win32"
			? WINDOWS_ERROR_CODES[number]
			: Object.entries(osConstants.errno).find(([, value]) => value === number)?.[0];
	return mapped === undefined ? error : Object.assign(error, { code: mapped, errno: number });
}

function fileStat(stats: BigIntStats): StorageFileStat {
	return {
		dev: stats.dev,
		ino: stats.ino,
		size: stats.size,
		mtimeNs: stats.mtimeNs,
		ctimeNs: stats.ctimeNs,
		birthtimeNs: stats.birthtimeNs,
		symbolicLink: stats.isSymbolicLink(),
		mode: Number(stats.mode & 0o7777n),
	};
}

function isMissingEntry(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Whether a failed operation found nothing at its path: a missing entry, or a parent that is not a directory. */
function isAbsentEntry(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

const syncIo: StorageIo = {
	stat: (path) => fileStat(statSync(path, { bigint: true })),
	lstat: (path) => {
		const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
		return stats === undefined ? undefined : fileStat(stats);
	},
	realpath: (path) => realpathSync.native(path),
	exists: (path) => existsSync(path),
	isDirectory: (path) => {
		try {
			return statSync(path).isDirectory();
		} catch {
			return false;
		}
	},
	readFile: (path) => readTextFileSync(path),
	readdir: (path) => readdirSync(path),
	listDirectory: (path, limit) => {
		const directory = opendirSync(path);
		try {
			const entries: StorageDirectoryEntry[] = [];
			for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
				entries.push({
					name: entry.name,
					directory: entry.isDirectory(),
					file: entry.isFile(),
					symbolicLink: entry.isSymbolicLink(),
				});
				if (entries.length >= limit) break;
			}
			return entries;
		} finally {
			try {
				directory.closeSync();
			} catch {}
		}
	},
	writeNewFile: (path, contents, mode) => {
		writeFileSync(path, contents, mode === undefined ? { flag: "wx" } : { flag: "wx", mode });
	},
	link: (from, to) => linkSync(from, to),
	renameNoReplace: (from, to) => {
		try {
			return nativeClaimRenamer()?.renameNoReplace(from, to);
		} catch (error) {
			throw withNativeErrorCode(error);
		}
	},
	rename: (from, to) => renameSync(from, to),
	chmod: (path, mode) => chmodSync(path, mode),
	remove: (path) => rmSync(path, { force: true }),
	mkdir: (path) => {
		mkdirSync(path, { recursive: true });
	},
	sleep: (ms) => {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	},
	learnCreationTime: (directory) => learnCreationTimeSync(directory),
};

const asyncIo: AsyncStorageIo = {
	stat: async (path) => fileStat(await stat(path, { bigint: true })),
	lstat: async (path) => {
		try {
			return fileStat(await lstat(path, { bigint: true }));
		} catch (error) {
			if (isMissingEntry(error)) return undefined;
			throw error;
		}
	},
	realpath: (path) => realpath(path),
	exists: (path) =>
		access(path).then(
			() => true,
			() => false,
		),
	isDirectory: (path) =>
		stat(path).then(
			(stats) => stats.isDirectory(),
			() => false,
		),
	readFile: (path) => readFile(path, "utf8"),
	readdir: (path) => readdir(path),
	listDirectory: async (path, limit) => {
		const entries: StorageDirectoryEntry[] = [];
		for await (const entry of await opendir(path)) {
			entries.push({
				name: entry.name,
				directory: entry.isDirectory(),
				file: entry.isFile(),
				symbolicLink: entry.isSymbolicLink(),
			});
			if (entries.length >= limit) break;
		}
		return entries;
	},
	writeNewFile: (path, contents, mode) =>
		writeFile(path, contents, mode === undefined ? { flag: "wx" } : { flag: "wx", mode }),
	link: (from, to) => link(from, to),
	renameNoReplace: (from, to) => renameNoReplaceWithoutBlocking(nativeClaimRenamer(), from, to),
	rename: (from, to) => rename(from, to),
	chmod: (path, mode) => chmod(path, mode),
	remove: (path) => rm(path, { force: true }),
	mkdir: async (path) => {
		await mkdir(path, { recursive: true });
	},
	sleep: (ms) => sleep(ms),
	learnCreationTime: (directory) => learnCreationTime(directory),
};

function* io<Op extends StorageIoOp>(
	op: Op,
	...args: Parameters<StorageIo[Op]>
): StorageSteps<ReturnType<StorageIo[Op]>> {
	return (yield { op, args } as StorageIoRequest) as ReturnType<StorageIo[Op]>;
}

export function* storageSettingsSteps<S>(): StorageSteps<S> {
	return (yield { op: "settings", args: [] }) as S;
}

/**
 * Runs `steps` for every item, where the steps only read and do not depend on each other, and returns their results in
 * the order of the items. The blocking driver runs them one after another; the non-blocking one keeps up to
 * `STORAGE_STEPS_IN_FLIGHT` of them waiting on the file system at once. Either way a failure is the one the steps of the
 * first failing item report, as if they had run in order.
 */
function* allStorageSteps<I, T>(items: readonly I[], steps: (item: I) => StorageSteps<T>): StorageSteps<T[]> {
	return (yield { op: "all", args: [items, steps as (item: unknown) => StorageSteps<unknown>] }) as T[];
}

/** How many independent steps the non-blocking driver keeps waiting on the file system at once. */
const STORAGE_STEPS_IN_FLIGHT = 32;

/** The settings a run of storage steps loaded, once, for every step of the run. */
interface LoadedStorageSettings<S> {
	loaded?: { readonly value: S };
}

export function runStorageStepsSync<T>(steps: StorageSteps<T>, loadSettings?: () => unknown): T {
	return driveStorageStepsSync(steps, loadSettings, {});
}

function driveStorageStepsSync<T>(
	steps: StorageSteps<T>,
	loadSettings: (() => unknown) | undefined,
	settings: LoadedStorageSettings<unknown>,
): T {
	let next = steps.next();
	while (!next.done) {
		const request = next.value;
		let result: unknown;
		try {
			if (request.op === "settings") {
				settings.loaded ??= { value: loadSettings?.() };
				result = settings.loaded.value;
			} else if (request.op === "all") {
				const [items, itemSteps] = request.args;
				const results: unknown[] = [];
				for (const item of items) results.push(driveStorageStepsSync(itemSteps(item), loadSettings, settings));
				result = results;
			} else {
				const operation = syncIo[request.op] as (...args: StorageIoRequest["args"]) => StorageIoResult;
				result = operation(...request.args);
			}
		} catch (error) {
			next = steps.throw(error);
			continue;
		}
		next = steps.next(result);
	}
	return next.value;
}

export async function runStorageSteps<T>(steps: StorageSteps<T>, loadSettings?: () => Promise<unknown>): Promise<T> {
	return driveStorageSteps(steps, loadSettings, {}, STORAGE_STEPS_IN_FLIGHT);
}

async function driveStorageSteps<T>(
	steps: StorageSteps<T>,
	loadSettings: (() => Promise<unknown>) | undefined,
	settings: LoadedStorageSettings<Promise<unknown>>,
	inFlight: number,
): Promise<T> {
	let next = steps.next();
	while (!next.done) {
		const request = next.value;
		let result: unknown;
		try {
			if (request.op === "settings") {
				settings.loaded ??= { value: Promise.resolve(loadSettings?.()) };
				result = await settings.loaded.value;
			} else if (request.op === "all") {
				// Steps run here wait on one operation at a time, so the whole run never waits on more than `inFlight`.
				const [items, itemSteps] = request.args;
				result = await settleInOrder(
					items,
					(item) => driveStorageSteps(itemSteps(item), loadSettings, settings, 1),
					inFlight,
				);
			} else {
				const operation = asyncIo[request.op] as (...args: StorageIoRequest["args"]) => Promise<StorageIoResult>;
				result = await operation(...request.args);
			}
		} catch (error) {
			next = steps.throw(error);
			continue;
		}
		next = steps.next(result);
	}
	return next.value;
}

/**
 * Runs `run` on every item, at most `limit` at a time and starting them in order, and returns the results in that order.
 * After a failure no further item starts; once the started ones settle, it rejects with the failure of the earliest
 * item. Every item before a failing one has started by then, so that is the failure running them in order would meet.
 */
async function settleInOrder<I, R>(items: readonly I[], run: (item: I) => Promise<R>, limit: number): Promise<R[]> {
	const results = new Array<R>(items.length);
	const failures: { readonly index: number; readonly error: unknown }[] = [];
	let started = 0;
	const lane = async () => {
		while (failures.length === 0 && started < items.length) {
			const index = started++;
			try {
				results[index] = await run(items[index]!);
			} catch (error) {
				failures.push({ index, error });
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
	if (failures.length > 0) {
		throw failures.reduce((earliest, failure) => (failure.index < earliest.index ? failure : earliest)).error;
	}
	return results;
}

/**
 * How many entries a lookup checks at most when it looks through a directory beside the agent directory, and for how
 * long. Past either bound it stops, decides as if it had found nothing, and logs why.
 */
const DIRECTORY_SCAN_ENTRY_LIMIT = 50_000;
const DIRECTORY_SCAN_TIME_LIMIT_MS = 1_000;

const SCAN_TIMED_OUT = Symbol("scan timed out");
const SCAN_SKIPPED = Symbol("scan skipped");

/**
 * Lists `directory` and runs `steps` for its entries, as `allStorageSteps` does, within the scan bounds. Returns the
 * results of the entries checked, in directory order, and when it stopped before the last one, what stopped it: more than
 * `DIRECTORY_SCAN_ENTRY_LIMIT` entries, of which none is checked, or `DIRECTORY_SCAN_TIME_LIMIT_MS` passing since
 * `startedAt`, after which no further entry is checked. With `decides`, an entry after one whose result decides is not
 * checked either, so the results end with the first that decides.
 */
function* scanDirectoryEntriesSteps<T>(
	directory: string,
	startedAt: number,
	steps: (entry: StorageDirectoryEntry) => StorageSteps<T>,
	decides?: (result: T) => boolean,
): StorageSteps<{ readonly results: readonly T[]; readonly stopped?: string; readonly entries: number }> {
	const entries = yield* io("listDirectory", directory, DIRECTORY_SCAN_ENTRY_LIMIT + 1);
	if (entries.length > DIRECTORY_SCAN_ENTRY_LIMIT) {
		return {
			results: [],
			stopped: `finding more than ${DIRECTORY_SCAN_ENTRY_LIMIT.toLocaleString("en-US")} entries`,
			entries: entries.length,
		};
	}
	const deadline = startedAt + DIRECTORY_SCAN_TIME_LIMIT_MS;
	let decidedAt = entries.length;
	const results = yield* allStorageSteps(
		entries.map((entry, index) => ({ entry, index })),
		function* ({ entry, index }): StorageSteps<T | typeof SCAN_TIMED_OUT | typeof SCAN_SKIPPED> {
			if (index > decidedAt) return SCAN_SKIPPED;
			if (performance.now() > deadline) return SCAN_TIMED_OUT;
			const result = yield* steps(entry);
			if (decides?.(result)) decidedAt = Math.min(decidedAt, index);
			return result;
		},
	);
	// Entries start in order, so the ones not checked, reached too late or after one that decided, are the last ones.
	const skipped = results.indexOf(SCAN_SKIPPED);
	const checked = results.indexOf(SCAN_TIMED_OUT);
	if (checked < 0 || (skipped >= 0 && skipped < checked)) {
		return { results: results.slice(0, skipped < 0 ? results.length : skipped) as T[], entries: entries.length };
	}
	return {
		results: results.slice(0, checked) as T[],
		stopped: `checking ${checked.toLocaleString("en-US")} entries for ${DIRECTORY_SCAN_TIME_LIMIT_MS / 1_000} s`,
		entries: entries.length,
	};
}

/**
 * Whether an agent directory may claim the Atomic store of its parent for itself: not when other users share the
 * parent, nor when the parent has more than `limit` entries.
 */
function mayClaimParentStore(sharedWithOthers: boolean, entries: number, limit: number): boolean {
	return !sharedWithOthers && entries <= limit;
}

/**
 * Whether the store in `parent` may be an agent directory's: its claim is there, or a new one may be made. Every way of
 * finding the storage home asks this before taking the parent's store, so they agree.
 */
function* parentClaimHonoredSteps(parent: string): StorageSteps<boolean> {
	return (yield* io("exists", join(parent, PARENT_CLAIM_FILE))) || (yield* parentStoreClaimableSteps(parent));
}

/**
 * Whether other users share `parent`, as one any user may write to or with the sticky bit set, like /tmp (Windows
 * reports neither); undefined when it cannot be read.
 */
function* sharedWithOthersSteps(parent: string): StorageSteps<boolean | undefined> {
	const stat = yield* statIfReachableSteps(parent);
	if (stat === undefined) return undefined;
	return process.platform !== "win32" && ((stat.mode & 0o002) !== 0 || (stat.mode & 0o1000) !== 0);
}

/**
 * Whether an agent directory may claim the Atomic store in `parent` for itself. Not in a directory other users share,
 * nor in one with more entries than the scans look through. A claim already there is still honored.
 */
function* parentStoreClaimableSteps(parent: string): StorageSteps<boolean> {
	const shared = yield* sharedWithOthersSteps(parent);
	if (shared !== false) return mayClaimParentStore(true, 0, DIRECTORY_SCAN_ENTRY_LIMIT);
	let entries: number;
	try {
		entries = (yield* io("listDirectory", parent, DIRECTORY_SCAN_ENTRY_LIMIT + 1)).length;
	} catch {
		// Whether others may claim it is for the checks of its entries to say, as when they cannot be listed either.
		return true;
	}
	return mayClaimParentStore(false, entries, DIRECTORY_SCAN_ENTRY_LIMIT);
}

/** Loaded the first time a scan stops, so a lookup does not load debug output. */
const loadDebugOutput = memoizeAsync(() => import("../debug.ts"));
const reportedStorageLookups = new Set<string>();

/**
 * Logs once per process what a lookup did about a directory beside the agent directory, in debug mode to the debug log
 * and, with `warn`, as a process warning, with `fields.message` saying why and what to do about it.
 */
function reportStorageLookup(
	key: string,
	event: string,
	warn: boolean,
	fields: { readonly message: string } & Readonly<Record<string, string>>,
): void {
	if (reportedStorageLookups.has(key)) return;
	reportedStorageLookups.add(key);
	if (warn) process.emitWarning(fields.message, { code: "ATOMIC_STORAGE_SCAN_STOPPED" });
	void loadDebugOutput().then(
		({ reportDebugAsync }) => reportDebugAsync("storage", event, fields),
		() => {},
	);
}

/**
 * What a file is, whatever path names it: its device and inode (a hard link shares both, a symlink resolves to them),
 * or its real path on a file system that reports no inode. Undefined when the file does not exist.
 */
export function fileIdentity(path: string): string | undefined {
	try {
		const { dev, ino } = statSync(path, { bigint: true });
		if (ino !== 0n) return `${dev}:${ino}`;
		const real = realpathSync.native(path);
		return realPathIdentity(real);
	} catch {
		return undefined;
	}
}

export async function fileIdentityAsync(path: string): Promise<string | undefined> {
	try {
		const { dev, ino } = await stat(path, { bigint: true });
		if (ino !== 0n) return `${dev}:${ino}`;
		return realPathIdentity(await realpath(path));
	} catch {
		return undefined;
	}
}

interface DecisionFileStamp {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
}

function decisionStampOf(stat: StorageFileStat | undefined): DecisionFileStamp | undefined {
	if (stat === undefined || stat.ino === 0n || (stat.mtimeNs === 0n && stat.ctimeNs === 0n)) return undefined;
	return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs };
}

function sameDecisionStamp(left: DecisionFileStamp, right: DecisionFileStamp): boolean {
	return (
		left.dev === right.dev &&
		left.ino === right.ino &&
		left.size === right.size &&
		left.mtimeNs === right.mtimeNs &&
		left.ctimeNs === right.ctimeNs
	);
}

function* fileIdentityWithStatSteps(
	path: string,
): StorageSteps<{ readonly identity: string; readonly stat?: StorageFileStat } | undefined> {
	const stat = yield* statIfReachableSteps(path);
	return stat === undefined ? undefined : yield* fileIdentityOfStatSteps(path, stat);
}

/** The file's stat, or undefined when it is missing or cannot be reached. */
function* statIfReachableSteps(path: string): StorageSteps<StorageFileStat | undefined> {
	const stat = yield* statOrAbsenceSteps(path);
	return stat === "absent" ? undefined : stat;
}

/** The file's stat, `"absent"` when nothing is at its path, or undefined when it could not be read for another reason. */
function* statOrAbsenceSteps(path: string): StorageSteps<StorageFileStat | "absent" | undefined> {
	try {
		return yield* io("stat", path);
	} catch (error) {
		return isAbsentEntry(error) ? "absent" : undefined;
	}
}

function* fileIdentityOfStatSteps(
	path: string,
	stat: StorageFileStat,
): StorageSteps<{ readonly identity: string; readonly stat?: StorageFileStat } | undefined> {
	if (stat.ino !== 0n) return { identity: `${stat.dev}:${stat.ino}`, stat };
	try {
		return { identity: realPathIdentity(yield* io("realpath", path)) };
	} catch {
		return undefined;
	}
}

function* fileIdentitySteps(path: string): StorageSteps<string | undefined> {
	return (yield* fileIdentityWithStatSteps(path))?.identity;
}

function realPathIdentity(real: string): string {
	return `path:${process.platform === "win32" || process.platform === "darwin" ? real.toLowerCase() : real}`;
}

/** Whether two paths name the same existing file. */
export function isSameFile(left: string, right: string): boolean {
	const identity = fileIdentity(left);
	return identity !== undefined && identity === fileIdentity(right);
}

function* isSameFileSteps(left: string, right: string): StorageSteps<boolean> {
	const identity = yield* fileIdentitySteps(left);
	return identity !== undefined && identity === (yield* fileIdentitySteps(right));
}

function getHomeDir(platform = process.platform): string {
	if (platform === "win32") {
		const profile = process.env.USERPROFILE;
		if (profile) return profile;
		const drive = process.env.HOMEDRIVE;
		const path = process.env.HOMEPATH;
		if (drive && path) return `${drive}${path}`;
		const home = process.env.HOME;
		if (home) return home;
		return homedir();
	}
	return process.env.HOME || process.env.USERPROFILE || homedir();
}

function expandAgentPathInput(input: string, home: string): string {
	let normalized = input;
	if (
		process.platform === "win32" &&
		normalized.startsWith("/") &&
		!normalized.startsWith("//") &&
		!normalized.includes("\\")
	) {
		const match = normalized.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
		if (match) {
			const suffix = match[2]?.replaceAll("/", "\\");
			normalized = `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
		}
	}
	if (normalized === "~") return home;
	if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		return join(home, normalized.slice(2));
	}
	if (/^file:\/\//.test(normalized)) {
		decodeURI(normalized);
		return fileURLToPath(normalized);
	}
	return normalized;
}

let configuredDefaultAgentDir: { readonly home: string; readonly path: string } | undefined;

function resolveConfiguredAgentDir(home: string): string {
	const envDir = process.env[ENV_AGENT_DIR] ?? process.env[LEGACY_ENV_AGENT_DIR];
	if (envDir) return expandAgentPathInput(envDir, home);
	if (configuredDefaultAgentDir?.home !== home) {
		configuredDefaultAgentDir = { home, path: join(home, CONFIG_DIR_NAME, "agent") };
	}
	return configuredDefaultAgentDir.path;
}

function getPathComparisonKey(path: string): string {
	const pathApi = process.platform === "win32" ? win32 : posix;
	const resolvedPath = pathApi.resolve(path);
	return pathApi === win32 ? resolvedPath.toLowerCase() : resolvedPath;
}

function pathsEqual(left: string, right: string): boolean {
	return getPathComparisonKey(left) === getPathComparisonKey(right);
}

function createStorageHomeEntry(
	home: string,
	adoptedClaim?: string,
	provisionalWithoutSettings?: boolean,
	decisionId?: string,
	canonicalAgentPath?: string,
): SettledStorageHome {
	const workflowsDir = join(home, "workflows");
	return {
		home,
		workflowsDir,
		sessionDatabasePath: join(workflowsDir, "journal.sqlite"),
		sharedStoragePath: join(home, "storage.sqlite"),
		...(adoptedClaim === undefined ? {} : { adoptedClaim }),
		...(decisionId === undefined ? {} : { decisionId }),
		...(canonicalAgentPath === undefined ? {} : { canonicalAgentPath }),
		...(provisionalWithoutSettings ? { provisionalWithoutSettings: true } : {}),
	};
}

function createDefaultStorageHomeEntry(
	home: string,
	provisionalWithoutSettings?: boolean,
	decisionId?: string,
	canonicalAgentPath?: string,
): SettledStorageHome {
	return {
		...createStorageHomeEntry(home, undefined, provisionalWithoutSettings, decisionId, canonicalAgentPath),
		defaultHome: true,
	};
}

export function readClaimFile(file: string): string | undefined {
	return runStorageStepsSync(readClaimFileSteps(file));
}

export function readClaimFileAsync(file: string): Promise<string | undefined> {
	return runStorageSteps(readClaimFileSteps(file));
}

function* readClaimFileSteps(file: string): StorageSteps<string | undefined> {
	const claim = yield* readPublishedClaimSteps(file);
	return claim.state === "published" ? claim.contents : undefined;
}

/** How long a reader waits for a claim another process is still publishing before it reports the claim unreadable. */
const CLAIM_PUBLICATION_WAIT_MS = 1_000;
const CLAIM_PUBLICATION_POLL_MS = 10;

type ClaimRead =
	| { readonly state: "absent" }
	| { readonly state: "published"; readonly contents: string }
	| { readonly state: "unreadable" };

/**
 * Errors a reader can see while another process is creating or holding a claim file it will release shortly: a
 * sharing violation, and on Windows the access errors reported for a file another process has open in a conflicting
 * way.
 */
function isTransientClaimError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return (
		code === "EBUSY" || code === "EAGAIN" || (process.platform === "win32" && (code === "EPERM" || code === "EACCES"))
	);
}

/**
 * Reads a claim another process may be publishing at this moment. A claim that does not exist when the reader looks is
 * absent, even if it is published a moment later: the caller then publishes its own claim and reads whichever won.
 * Publishers end every record with a newline. A file that is empty or holds a record without its newline that is not a
 * whole JSON value (the exclusive-create fallback creates the file before writing it), or that is transiently busy, is a
 * publication in progress: the reader polls for up to `CLAIM_PUBLICATION_WAIT_MS` before reporting it unreadable (or,
 * for a record that never gained its newline, returning it for its reader to validate). Any other read error is
 * reported at once.
 */
function* readPublishedClaimSteps(file: string): StorageSteps<ClaimRead> {
	if (!(yield* io("exists", file))) return { state: "absent" };
	let partial: string | undefined;
	for (let waitedMs = 0; ; ) {
		try {
			const raw = yield* io("readFile", file);
			const contents = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
			if (contents.length > 0 && (contents !== raw || isJsonRecord(contents)))
				return { state: "published", contents };
			partial = contents.length > 0 ? contents : undefined;
		} catch (error) {
			if (!(yield* io("exists", file))) return { state: "absent" };
			// A file missing at the read that exists again now is being replaced: read it again.
			if (!isMissingEntry(error) && !isTransientClaimError(error)) return { state: "unreadable" };
		}
		if (waitedMs >= CLAIM_PUBLICATION_WAIT_MS) {
			// Still no terminating newline: a record written without one, which its reader validates as it is.
			return partial === undefined ? { state: "unreadable" } : { state: "published", contents: partial };
		}
		yield* io("sleep", CLAIM_PUBLICATION_POLL_MS);
		waitedMs += CLAIM_PUBLICATION_POLL_MS;
	}
}

function isJsonRecord(contents: string): boolean {
	try {
		JSON.parse(contents);
		return true;
	} catch {
		return false;
	}
}

type ClaimPublication = "claimed" | "exists" | "read-only" | "failed";

function isReadOnlyStorageError(error: NodeJS.ErrnoException): boolean {
	return error.code === "EACCES" || error.code === "EPERM" || error.code === "EROFS";
}

export function claimFileAtomically(file: string, contents: string): boolean {
	return runStorageStepsSync(claimFileAtomicallySteps(file, contents));
}

export function claimFileAtomicallyAsync(file: string, contents: string): Promise<boolean> {
	return runStorageSteps(claimFileAtomicallySteps(file, contents));
}

function* claimFileAtomicallySteps(file: string, contents: string): StorageSteps<boolean> {
	return (yield* publishClaimFileSteps(file, contents)) === "claimed";
}

/**
 * Publishes a claim unless one exists, by hard-linking a fully written staged copy into place, else by a native
 * no-replace rename, else (neither available) by exclusive create, whose record readers recognise as complete only once
 * it is fully written. Writing the staged copy is the write probe: when it fails with a permission or read-only error the
 * store is read-only. Once it succeeded the directory is writable, so a placement that keeps failing is a failure, never
 * a read-only store. A placement another process holds busy (a sharing violation) is retried, for up to
 * `CLAIM_PUBLICATION_WAIT_MS` in all, before the next way is tried.
 */
function* publishClaimFileSteps(file: string, contents: string): StorageSteps<ClaimPublication> {
	const staged = `${file}.${randomUUID()}`;
	let waitedMs = 0;
	function* waitWhileBusy(error: unknown): StorageSteps<boolean> {
		if (!isTransientClaimError(error) || waitedMs >= CLAIM_PUBLICATION_WAIT_MS) return false;
		yield* io("sleep", CLAIM_PUBLICATION_POLL_MS);
		waitedMs += CLAIM_PUBLICATION_POLL_MS;
		return true;
	}
	try {
		try {
			yield* io("writeNewFile", staged, contents, undefined);
		} catch (error) {
			return isReadOnlyStorageError(error as NodeJS.ErrnoException) ? "read-only" : "failed";
		}
		for (;;) {
			try {
				yield* io("link", staged, file);
				return "claimed";
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
				if (!(yield* waitWhileBusy(error))) break;
			}
		}
		for (;;) {
			try {
				const renamed = yield* io("renameNoReplace", staged, file);
				if (renamed !== undefined) return renamed ? "claimed" : "exists";
				yield* io("writeNewFile", file, contents, undefined);
				return "claimed";
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") return "exists";
				if (!(yield* waitWhileBusy(error))) return "failed";
			}
		}
	} finally {
		// The claim is settled either way; a staged copy that cannot be removed yet must not undo the publication.
		try {
			yield* io("remove", staged);
		} catch {}
	}
}

function normalizeAgentDirPath(rawAgentDir: string): string {
	if (!isAbsolute(rawAgentDir)) return resolve(rawAgentDir);
	const normalized = normalize(rawAgentDir);
	const root = parse(normalized).root;
	const hasTrailingSeparator = normalized.endsWith("/") || (process.platform === "win32" && normalized.endsWith("\\"));
	return normalized.length > root.length && hasTrailingSeparator ? normalized.slice(0, -1) : normalized;
}

export function sameDirectory(first: string, second: string): boolean {
	return runStorageStepsSync(sameDirectorySteps(first, second));
}

export function sameDirectoryAsync(first: string, second: string): Promise<boolean> {
	return runStorageSteps(sameDirectorySteps(first, second));
}

function* sameDirectorySteps(first: string, second: string): StorageSteps<boolean> {
	return pathsEqual(first, second) || (yield* isSameFileSteps(first, second));
}

function normalizeRelativeTarget(value: string | undefined, home: string): string | undefined {
	if (typeof value !== "string" || value === "" || value === ":memory:") return undefined;
	try {
		const expanded = expandAgentPathInput(value, home);
		return isAbsolute(expanded) ? undefined : expanded;
	} catch {
		return undefined;
	}
}

function selectsDefaultSharedStorage(selection: StorageHomeSelection): boolean {
	if (selection === null || typeof selection !== "object" || Array.isArray(selection)) return false;
	const record = selection;
	if (
		record.dir !== undefined ||
		record.memory === true ||
		record.adapter !== undefined ||
		record.database !== undefined
	) {
		return false;
	}
	return record.path === undefined || record.path === "";
}

function pushSelectionTargets(
	targets: Set<string>,
	selection: StorageHomeSelection | undefined,
	home: string,
	isShared = false,
): void {
	if (selection === null || typeof selection !== "object" || Array.isArray(selection)) return;
	if (isShared && selectsDefaultSharedStorage(selection)) {
		targets.add("storage.sqlite");
		return;
	}
	const record = selection;
	const pathTarget = normalizeRelativeTarget(record.path, home);
	if (pathTarget !== undefined) targets.add(pathTarget);
	const dirTarget = normalizeRelativeTarget(record.dir, home);
	if (dirTarget !== undefined) targets.add(dirTarget);
}

function pushSettingsTargets(
	targets: Set<string>,
	settings: StorageHomeSettings | null | undefined,
	home: string,
): void {
	if (settings === undefined || settings === null || typeof settings !== "object" || Array.isArray(settings)) return;
	pushSelectionTargets(targets, settings.storage, home, true);
	if (settings.sessions !== null && typeof settings.sessions === "object" && !Array.isArray(settings.sessions)) {
		pushSelectionTargets(targets, settings.sessions.storage, home);
	}
	if (settings.workflows !== null && typeof settings.workflows === "object" && !Array.isArray(settings.workflows)) {
		pushSelectionTargets(targets, settings.workflows.journal, home);
	}
}

function* configuredRelativeTargetsSteps(
	agentPath: string,
	home: string,
	settings?: StorageHomeSettings,
	includeProcessSelections = true,
): StorageSteps<readonly string[]> {
	const targets = new Set<string>();
	const cli = includeProcessSelections
		? (globalThis as Record<symbol, { readonly value?: StorageInputSelection } | undefined>)[CLI_SELECTION]
		: undefined;
	const environment: Partial<Record<(typeof STORAGE_ENV_NAMES)[number], StorageHomeSelection>> = {};
	for (const envName of includeProcessSelections ? STORAGE_ENV_NAMES : []) {
		const raw = process.env[envName];
		if (raw === undefined || raw === "") continue;
		try {
			environment[envName] = JSON.parse(raw) as StorageHomeSelection;
		} catch {}
	}
	let fileSettings: StorageHomeSettings | undefined;
	const settingsPath = join(agentPath, "settings.json");
	if (yield* io("exists", settingsPath)) {
		try {
			const raw = yield* io("readFile", settingsPath);
			const parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw) as StorageHomeSettings | null;
			if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) fileSettings = parsed;
		} catch {}
	}
	const effective = {
		storage: settings?.storage === undefined ? fileSettings?.storage : settings.storage,
		sessions: settings?.sessions === undefined ? fileSettings?.sessions : settings.sessions,
		workflows: settings?.workflows === undefined ? fileSettings?.workflows : settings.workflows,
	};
	const shared = cli?.value ?? environment.ATOMIC_STORAGE ?? effective.storage;
	pushSelectionTargets(targets, shared, home, true);
	const sessions = cli?.value ?? environment.ATOMIC_SESSIONS_STORAGE ?? environment.ATOMIC_STORAGE;
	if (sessions !== undefined) {
		pushSelectionTargets(targets, sessions, home, sessions === shared);
	} else if (!includeProcessSelections || !process.env.ATOMIC_CODING_AGENT_SESSION_DIR) {
		pushSettingsTargets(
			targets,
			{
				sessions: effective.sessions,
				storage: effective.sessions?.storage === undefined ? effective.storage : undefined,
			},
			home,
		);
	}
	// The workflow journal selections of earlier releases select nothing now, but a store they pointed at still marks
	// where this agent directory's earlier stores are.
	const workflows = cli?.value ?? environment.ATOMIC_WORKFLOWS_JOURNAL ?? environment.ATOMIC_STORAGE;
	if (workflows !== undefined) {
		pushSelectionTargets(targets, workflows, home, workflows === shared);
	} else if (!includeProcessSelections || !process.env.ATOMIC_WORKFLOW_JOURNAL_PATH) {
		const journal = Array.isArray(effective.workflows) ? undefined : effective.workflows?.journal;
		pushSettingsTargets(
			targets,
			{ workflows: effective.workflows, storage: journal === undefined ? effective.storage : undefined },
			home,
		);
	}
	return [...targets];
}

function* hasRelativeTargetEntriesSteps(
	baseDir: string,
	agentPath: string,
	relativeTargets: readonly string[],
	forbidSelfBase = false,
): StorageSteps<boolean> {
	for (const target of relativeTargets) {
		const candidate = resolve(baseDir, target);
		if (pathsEqual(candidate, agentPath)) continue;
		if (forbidSelfBase && pathsEqual(candidate, baseDir)) continue;
		if (yield* io("exists", candidate)) return true;
	}
	return false;
}

function* hasOwnTargetEntriesSteps(
	agentPath: string,
	parent: string,
	relativeTargets: readonly string[],
): StorageSteps<boolean> {
	for (const target of relativeTargets) {
		const own = resolve(agentPath, target);
		if (pathsEqual(own, agentPath) || !(yield* io("exists", own))) continue;
		const legacy = resolve(parent, target);
		if (!pathsEqual(legacy, agentPath) && !pathsEqual(legacy, parent) && (yield* io("exists", legacy))) {
			continue;
		}
		return true;
	}
	return false;
}

function* hasOwnStoreEntriesSteps(
	agentPath: string,
	parent: string,
	relativeTargets: readonly string[],
): StorageSteps<boolean> {
	for (const entry of ATOMIC_STORE_FILES) {
		if (yield* io("exists", join(agentPath, entry))) return true;
	}
	return yield* hasOwnTargetEntriesSteps(agentPath, parent, relativeTargets);
}

function* hasParentStoreEntriesSteps(
	parent: string,
	agentPath: string,
	relativeTargets: readonly string[],
): StorageSteps<boolean> {
	for (const entry of ATOMIC_STORE_FILES) {
		if (yield* io("exists", join(parent, entry))) return true;
	}
	return yield* hasRelativeTargetEntriesSteps(parent, agentPath, relativeTargets, true);
}

function parseConfigurationObject(contents: string): object | undefined {
	try {
		const value: object | null = JSON.parse(contents.charCodeAt(0) === 0xfeff ? contents.slice(1) : contents);
		return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function hasAtomicConfiguration(contents: string, name: string): boolean {
	const value = parseConfigurationObject(contents);
	if (value === undefined) return false;
	if (name === "settings.json") return Object.keys(value).some((key) => ATOMIC_SETTING_KEYS.has(key));
	if (name === "models.json") {
		return (
			"providers" in value &&
			value.providers !== null &&
			typeof value.providers === "object" &&
			!Array.isArray(value.providers)
		);
	}
	const credentials = value as Readonly<Record<string, object | null>>;
	return Object.keys(credentials).some((provider) => {
		const credential = credentials[provider];
		if (credential === null || typeof credential !== "object" || Array.isArray(credential)) return false;
		if (!("type" in credential)) return false;
		if (credential.type === "api_key") return true;
		return (
			credential.type === "oauth" &&
			"access" in credential &&
			typeof credential.access === "string" &&
			"refresh" in credential &&
			typeof credential.refresh === "string" &&
			"expires" in credential &&
			typeof credential.expires === "number"
		);
	});
}

interface PriorUseSnapshot {
	readonly directoryVersion: string;
	readonly configurationVersions: readonly string[];
	readonly tier: 1 | 2;
}

const priorUseSnapshots = new Map<string, PriorUseSnapshot>();

function* agentDirectoryPriorUseTierSteps(dirPath: string): StorageSteps<0 | 1 | 2> {
	let names: string[];
	try {
		names = (yield* io("readdir", dirPath)).sort();
	} catch {
		return 0;
	}
	if (names.some((name) => AGENT_DIR_STATE_ENTRIES.has(name) || name.startsWith("storage-token."))) return 2;
	const directoryVersion = names.join("\0");
	const configurations: { name: string; contents: string; version: string }[] = [];
	let cacheable = true;
	for (const name of names) {
		if (!["settings.json", "auth.json", "models.json"].includes(name)) continue;
		try {
			const contents = yield* io("readFile", join(dirPath, name));
			configurations.push({ name, contents, version: createHash("sha256").update(contents).digest("hex") });
		} catch {
			cacheable = false;
		}
	}
	const cached = priorUseSnapshots.get(dirPath);
	if (
		cacheable &&
		cached?.directoryVersion === directoryVersion &&
		cached.configurationVersions.length === configurations.length &&
		cached.configurationVersions.every((version, index) => version === configurations[index]!.version)
	)
		return cached.tier;
	const tier = configurations.some(({ name, contents }) => hasAtomicConfiguration(contents, name)) ? 2 : 1;
	if (cacheable) {
		priorUseSnapshots.set(dirPath, {
			directoryVersion,
			configurationVersions: configurations.map(({ version }) => version),
			tier,
		});
	}
	return tier;
}

function* canClaimParentStoreSteps(
	parent: string,
	agentPath: string,
	defaultAgent: string,
	rawHome: string,
): StorageSteps<boolean> {
	// Never where other users share the parent, nor where it has more entries than the scans look through.
	if ((yield* sharedWithOthersSteps(parent)) !== false)
		return mayClaimParentStore(true, 0, DIRECTORY_SCAN_ENTRY_LIMIT);
	const selfTier = yield* agentDirectoryPriorUseTierSteps(agentPath);
	if (selfTier === 2) return yield* parentStoreClaimableSteps(parent);
	const parentIsDefaultAgent = yield* sameDirectorySteps(parent, defaultAgent);
	/** Whether `entry` is a sibling that used Atomic and keeps no store of its own, so it comes before this directory. */
	function* precedes(entry: StorageDirectoryEntry): StorageSteps<boolean> {
		const name = entry.name;
		if (name === "repos" || name === "worktrees" || (parentIsDefaultAgent && AGENT_DIR_STATE_ENTRIES.has(name))) {
			return false;
		}
		const siblingPath = join(parent, name);
		// A link, or an entry of a type the file system did not report, is a directory only if following it says so.
		const directory =
			entry.directory || ((entry.symbolicLink || !entry.file) && (yield* io("isDirectory", siblingPath)));
		if (!directory) return false;
		if (yield* sameDirectorySteps(siblingPath, agentPath)) return false;
		const siblingDecision = yield* readStorageHomeDecisionSteps(storageHomeDecisionFile(siblingPath));
		if (siblingDecision !== undefined && siblingDecision.parentOwner === undefined) return false;
		const siblingTier = yield* agentDirectoryPriorUseTierSteps(siblingPath);
		if (name === "workflows" && siblingTier < 2) return false;
		return (
			siblingTier === 2 &&
			!(yield* hasOwnStoreEntriesSteps(
				siblingPath,
				parent,
				yield* configuredRelativeTargetsSteps(siblingPath, rawHome, undefined, false),
			))
		);
	}
	const startedAt = performance.now();
	try {
		// Siblings are checked several at a time, so one that fails is kept as a result: the first sibling in directory
		// order that comes before this directory or fails decides, as when they were checked one by one, and no sibling
		// after it is checked.
		const scanned = yield* scanDirectoryEntriesSteps(
			parent,
			startedAt,
			function* (entry) {
				try {
					return yield* precedes(entry);
				} catch {
					return "failed" as const;
				}
			},
			(result) => result !== false,
		);
		for (const result of scanned.results) {
			if (result === "failed") return true;
			if (result) return false;
		}
		if (!mayClaimParentStore(false, scanned.entries, DIRECTORY_SCAN_ENTRY_LIMIT)) return false;
		if (scanned.stopped !== undefined) {
			reportStorageLookup(`parent-store\0${parent}`, "parent-store-scan-stopped", true, {
				message: `Atomic stopped looking for another agent directory that uses the Atomic store in ${parent} after ${scanned.stopped} there, so ${agentPath} uses its own storage. To use that store, select it with an absolute path; to avoid this check, keep agent directories in a directory with fewer entries.`,
				directory: parent,
				agentDir: agentPath,
			});
			return false;
		}
	} catch {}
	return true;
}

function recordSettledStorageHome(
	fastKey: StorageHomeCacheKey,
	cacheKey: string,
	settled: SettledStorageHome,
): SettledStorageHome {
	const recorded = settledStorageHomes.get(cacheKey);
	if (settled.provisionalWithoutSettings && recorded !== undefined && !recorded.provisionalWithoutSettings) {
		return recorded;
	}
	lastStorageHome = undefined;
	if (!settled.provisionalWithoutSettings) {
		for (const [key, entry] of settledStorageHomes) {
			if (entry.provisionalWithoutSettings) settledStorageHomes.delete(key);
		}
		for (const [key, cached] of fastStorageHomes) {
			if (cached.entry.provisionalWithoutSettings) fastStorageHomes.delete(key);
		}
	}
	settledStorageHomes.set(cacheKey, settled);
	fastStorageHomes.set(fastKey.rawAgentDir, { ...fastKey, entry: settled });
	return settled;
}

interface StorageHomeDecision {
	readonly id?: string;
	readonly relativePaths?: boolean;
	readonly home: string;
	readonly defaultHome?: boolean;
	readonly parentOwner?: string;
	readonly targets?: readonly string[];
}

interface StorageTargetDecision {
	readonly agentPath: string;
	readonly canonicalAgentPath?: string;
	readonly target: string;
	readonly decision: StorageHomeDecision;
	readonly decisionId?: string;
	verifiedDecision?: { readonly id: string; readonly stamp: DecisionFileStamp };
}

interface OwnerLookupContext {
	readonly path: string;
	readonly canonicalPath?: string;
	readonly decisionId?: string;
	readonly fresh: boolean;
	readonly onlySelf?: boolean;
	readonly verifiedCache?: {
		verifiedDecision?: { readonly id: string; readonly stamp: DecisionFileStamp };
	};
}

const decisionCanonicalPaths = new WeakMap<StorageHomeDecision, string>();
let storageTargetDecisions = new WeakMap<SettledStorageHome, Map<string, StorageTargetDecision>>();
interface TargetClaims {
	readonly claims: readonly string[];
	readonly older: readonly string[];
}

let defaultTargetClaims = new WeakMap<StorageTargetDecision, { version: string; claims: TargetClaims }>();

function* canonicalPathSteps(path: string): StorageSteps<string> {
	try {
		return yield* io("realpath", path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(yield* canonicalPathSteps(parent), relative(parent, path));
	}
}

function storageHomeDecisionFile(agentPath: string): string {
	return join(agentPath, HOME_DECISION_FILE);
}

function* storageTargetDecisionFileSteps(agentPath: string, target: string): StorageSteps<string> {
	const key = createHash("sha256")
		.update(getPathComparisonKey(resolve(yield* canonicalPathSteps(agentPath), target)))
		.digest("hex");
	return `${storageHomeDecisionFile(agentPath)}.target-${key}`;
}

/**
 * Marks that this directory uses its own copy of `target` because another directory owns the parent one. The marker
 * lives in the directory and is keyed by the target relative to it, so it moves and is copied with the data it marks.
 */
function* localTargetMarkerFileSteps(agentPath: string, target: string): StorageSteps<string> {
	const base = yield* canonicalPathSteps(agentPath);
	const local = relative(base, resolve(base, target));
	const key = createHash("sha256")
		.update(process.platform === "win32" ? local.toLowerCase() : local)
		.digest("hex");
	return `${storageHomeDecisionFile(agentPath)}.local-${key}`;
}

function* isDefaultStorageHomeSteps(home: string, configuredHome: string): StorageSteps<boolean> {
	if (yield* sameDirectorySteps(home, configuredHome)) return true;
	const agent = join(home, "agent");
	if (basename(yield* canonicalPathSteps(home)) !== CONFIG_DIR_NAME || !(yield* io("isDirectory", agent)))
		return false;
	const decision = yield* readStorageHomeDecisionSteps(storageHomeDecisionFile(agent));
	if (decision !== undefined) return decision.defaultHome === true || decision.parentOwner !== undefined;
	return yield* hasParentStoreEntriesSteps(
		home,
		agent,
		yield* configuredRelativeTargetsSteps(agent, getHomeDir(), undefined, false),
	);
}

function* defaultHomeForAgentSteps(agentPath: string, configuredHome: string): StorageSteps<string | undefined> {
	if (yield* sameDirectorySteps(agentPath, join(configuredHome, "agent"))) return configuredHome;
	const physical = yield* canonicalPathSteps(agentPath);
	const parent = dirname(physical);
	return basename(physical) === "agent" && (yield* isDefaultStorageHomeSteps(parent, configuredHome))
		? parent
		: undefined;
}

function* readStorageHomeDecisionSteps(file: string): StorageSteps<StorageHomeDecision | undefined> {
	const claim = yield* readPublishedClaimSteps(file);
	if (claim.state === "absent") return undefined;
	if (claim.state === "unreadable") throw new Error(`Cannot read storage home decision at ${file}`);
	let decision = JSON.parse(claim.contents) as StorageHomeDecision;
	if (
		decision === null ||
		typeof decision !== "object" ||
		typeof decision.home !== "string" ||
		(decision.id !== undefined && typeof decision.id !== "string") ||
		(decision.relativePaths !== undefined && typeof decision.relativePaths !== "boolean") ||
		(!decision.relativePaths && !isAbsolute(decision.home)) ||
		(decision.defaultHome !== undefined && typeof decision.defaultHome !== "boolean") ||
		(decision.parentOwner !== undefined &&
			(typeof decision.parentOwner !== "string" ||
				(!decision.relativePaths && !isAbsolute(decision.parentOwner)))) ||
		(decision.targets !== undefined &&
			(!Array.isArray(decision.targets) || decision.targets.some((target) => typeof target !== "string")))
	) {
		throw new Error(`Invalid storage home decision at ${file}`);
	}
	const agentPath = yield* canonicalPathSteps(dirname(file));
	const parent = yield* canonicalPathSteps(dirname(dirname(file)));
	if (decision.relativePaths) {
		decision = {
			...decision,
			home: resolve(agentPath, decision.home),
			...(decision.parentOwner === undefined ? {} : { parentOwner: resolve(agentPath, decision.parentOwner) }),
		};
	}
	const isHomeDecision = basename(file) === HOME_DECISION_FILE;
	if (decision.parentOwner === undefined) {
		if (isHomeDecision) decisionCanonicalPaths.set(decision, agentPath);
		return decision;
	}
	if (isHomeDecision) {
		const owner = yield* readStorageOwnerSteps(join(parent, PARENT_CLAIM_FILE));
		if (owner !== undefined) {
			const context: OwnerLookupContext = {
				path: dirname(file),
				canonicalPath: agentPath,
				decisionId: decision.id,
				fresh: true,
			};
			const currentOwner = yield* currentStorageOwnerPathSteps(owner, parent, undefined, context);
			if (
				pathsEqual(decision.parentOwner, owner.path) ||
				(currentOwner !== undefined && (yield* sameDirectorySteps(decision.parentOwner, currentOwner)))
			) {
				const resolvedDecision = { ...decision, home: parent, parentOwner: currentOwner ?? owner.path };
				decisionCanonicalPaths.set(resolvedDecision, agentPath);
				return resolvedDecision;
			}
		}
		decisionCanonicalPaths.set(decision, agentPath);
	} else {
		const homeFile = storageHomeDecisionFile(dirname(file));
		const recorded = yield* readClaimFileSteps(homeFile);
		if (recorded !== undefined) {
			const original = JSON.parse(recorded) as StorageHomeDecision;
			const recordedHome = original.relativePaths ? resolve(agentPath, original.home) : original.home;
			if (pathsEqual(decision.home, recordedHome)) {
				const current = yield* readStorageHomeDecisionSteps(homeFile);
				if (current !== undefined && !pathsEqual(current.home, recordedHome)) {
					const originalOwner = original.parentOwner;
					const owner =
						originalOwner === undefined
							? undefined
							: original.relativePaths
								? resolve(agentPath, originalOwner)
								: originalOwner;
					return {
						...decision,
						home: current.home,
						...(owner !== undefined && pathsEqual(decision.parentOwner, owner)
							? { parentOwner: current.parentOwner }
							: {}),
					};
				}
			}
		}
	}
	return decision;
}

function* settleStorageDecisionSteps(file: string, decision: StorageHomeDecision): StorageSteps<StorageHomeDecision> {
	const agentPath = yield* canonicalPathSteps(dirname(file));
	const canonical = {
		...decision,
		id: decision.id ?? randomUUID(),
		relativePaths: true,
		home: relative(agentPath, yield* canonicalPathSteps(decision.home)) || ".",
		...(decision.parentOwner === undefined
			? {}
			: { parentOwner: relative(agentPath, yield* canonicalPathSteps(decision.parentOwner)) || "." }),
	};
	try {
		yield* io("mkdir", dirname(file));
	} catch (error) {
		if (isReadOnlyStorageError(error as NodeJS.ErrnoException)) {
			return (yield* readStorageHomeDecisionSteps(file)) ?? decision;
		}
		throw error;
	}
	const publication = yield* publishClaimFileSteps(file, `${JSON.stringify(canonical)}\n`);
	const winner = yield* readStorageHomeDecisionSteps(file);
	if (winner === undefined) {
		if (publication === "read-only") return decision;
		throw new Error(`Cannot settle storage decision at ${file}`);
	}
	return winner;
}

function* eligibleLegacyHostOwnerSteps(parentWorkflows: string, rawHome: string): StorageSteps<string | undefined> {
	const owner = yield* readClaimFileSteps(join(parentWorkflows, "pool", "host-id.adopted-by"));
	if (owner === undefined || !(yield* io("isDirectory", owner))) return undefined;
	const decision = yield* readStorageHomeDecisionSteps(storageHomeDecisionFile(owner));
	if (decision !== undefined && decision.parentOwner === undefined) return undefined;
	return (yield* hasOwnStoreEntriesSteps(
		owner,
		dirname(owner),
		yield* configuredRelativeTargetsSteps(owner, rawHome, undefined, false),
	))
		? undefined
		: owner;
}

interface StorageOwner {
	readonly path: string;
	readonly relativePath?: string;
	readonly identity?: string;
	readonly directoryIdentity?: string;
	readonly decisionId?: string;
	readonly homeIdentity?: boolean;
	readonly legacyTargets?: readonly string[];
	/** The owner's ID (`OWNER_ID_FILE`), which the owners index resolves to where the owner is now. */
	readonly ownerId?: string;
	/**
	 * Recorded in a parent claim once a lookup looked through every entry of the claim's directory and found no owner:
	 * the identity of that directory then, and when the claim it replaced was created. While the directory keeps that
	 * identity, a lookup that does not find the owner at its recorded path does not look through it again, unless the
	 * caller would itself be a candidate.
	 */
	readonly ownerMissing?: { readonly parent: string; readonly claim?: string; readonly claimBirthtimeNs?: string };
	/**
	 * Recorded in a parent claim when the search for its owner stopped at the cap: the identity of the claim's directory,
	 * the digest of the claim it was made for (`claimDigest`) and when. For a day, a lookup that does not find the owner
	 * at its recorded path does not search again, unless the claim or the directory changed.
	 */
	readonly searchStopped?: {
		readonly parent: string;
		readonly claim: string;
		readonly at: number;
		readonly claimBirthtimeNs?: string;
	};
}

/** When a claim was created, as the record a lookup replaced it with keeps it. */
function recordedClaimBirthtimeNs(owner: StorageOwner): string | undefined {
	return owner.ownerMissing?.claimBirthtimeNs ?? owner.searchStopped?.claimBirthtimeNs;
}

/** When the claim at `file` was created: as its records keep it, else as the file says, if it says. */
function* claimCreationSteps(owner: StorageOwner, file: string): StorageSteps<{ readonly claimBirthtimeNs?: string }> {
	const created = recordedClaimBirthtimeNs(owner) ?? (yield* statIfReachableSteps(file))?.birthtimeNs;
	return created ? { claimBirthtimeNs: String(created) } : {};
}

/** A digest of what a claim says about its owner: its contents without the records lookups add to it. */
function claimDigest(contents: string): string {
	const said = Object.entries(JSON.parse(contents) as Record<string, unknown>).filter(
		([key]) => key !== "ownerMissing" && key !== "searchStopped",
	);
	return createHash("sha256")
		.update(JSON.stringify(Object.fromEntries(said)))
		.digest("hex")
		.slice(0, 32);
}

/** Whether a record that no entry of a claim's directory is its owner was made for this claim and this directory. */
function ownerMissingHolds(
	recordedClaim: string | undefined,
	recordedParent: string,
	claim: string,
	parent: string,
): boolean {
	return recordedClaim === claim && recordedParent === parent;
}

/**
 * Whether a record that the search for a claim's owner stopped still holds: made for this claim and directory, at most
 * `ttlMs` ago.
 */
function searchStopHolds(
	recordedClaim: string,
	recordedParent: string,
	recordedAt: number,
	claim: string,
	parent: string,
	now: number,
	ttlMs: number,
): boolean {
	return recordedClaim === claim && recordedParent === parent && recordedAt <= now && now < recordedAt + ttlMs;
}

/** Whether a warning last shown at `shownAt` is due again at `now`: `ttlMs` or more later, or the clock went back. */
function noticeDue(shownAt: number, now: number, ttlMs: number): boolean {
	return now < shownAt || now >= shownAt + ttlMs;
}

/** The file each owner read from a claim came from, and its contents then, so the claim can be replaced only if unchanged. */
const ownerClaimReads = new WeakMap<StorageOwner, { readonly file: string; readonly contents: string }>();

type StorageDecisionMetadata = Pick<StorageHomeDecision, "id" | "targets" | "parentOwner">;

function* storageDecisionMetadataSteps(path: string): StorageSteps<StorageDecisionMetadata | undefined> {
	const contents = yield* readClaimFileSteps(storageHomeDecisionFile(path));
	if (contents === undefined) return undefined;
	try {
		const decision = JSON.parse(contents) as StorageDecisionMetadata | null;
		if (
			decision === null ||
			typeof decision !== "object" ||
			(decision.id !== undefined && typeof decision.id !== "string") ||
			(decision.parentOwner !== undefined && typeof decision.parentOwner !== "string") ||
			(decision.targets !== undefined &&
				(!Array.isArray(decision.targets) || decision.targets.some((target) => typeof target !== "string")))
		)
			return undefined;
		return decision;
	} catch {
		return undefined;
	}
}

function* storageOwnerSteps(path: string, claimDirectory?: string): StorageSteps<StorageOwner> {
	const physical = yield* canonicalPathSteps(path);
	const homeIdentity = yield* fileIdentitySteps(storageHomeDecisionFile(path));
	const relativePath =
		claimDirectory === undefined ? undefined : relative(yield* canonicalPathSteps(claimDirectory), physical);
	const identity = homeIdentity ?? (yield* fileIdentitySteps(path));
	const decisionId = (yield* storageDecisionMetadataSteps(path))?.id;
	const directoryIdentity = yield* fileIdentitySteps(path);
	const ownerId = yield* readOwnerIdSteps(path);
	return {
		path: physical,
		...(relativePath === undefined || isAbsolute(relativePath) ? {} : { relativePath: relativePath || "." }),
		identity,
		decisionId,
		directoryIdentity,
		homeIdentity: homeIdentity !== undefined,
		...(ownerId === undefined ? {} : { ownerId }),
	};
}

interface OwnerIdRecord {
	readonly id: string;
	readonly directory: string;
}

/** The owner ID file at `path` as it reads, and what it records, whichever directory it was written for. */
function* readOwnerIdFileSteps(
	path: string,
): StorageSteps<{ readonly contents: string; readonly record?: OwnerIdRecord } | undefined> {
	const contents = yield* readClaimFileSteps(join(path, OWNER_ID_FILE));
	if (contents === undefined) return undefined;
	try {
		const record = JSON.parse(contents) as Partial<OwnerIdRecord> | null;
		return record !== null &&
			typeof record === "object" &&
			typeof record.id === "string" &&
			OWNER_ID_PATTERN.test(record.id) &&
			typeof record.directory === "string"
			? { contents, record: { id: record.id, directory: record.directory } }
			: { contents };
	} catch {
		return { contents };
	}
}

/**
 * The owner ID an ID file gives the directory it is in: the ID it records, only if it records that very directory. A
 * copy's ID file records the directory it was copied from, so a copy has no ID until it is given one of its own.
 */
function ownOwnerId(
	recordedId: string | undefined,
	recordedDirectory: string | undefined,
	directory: string | undefined,
): string | undefined {
	return recordedDirectory !== undefined && recordedDirectory === directory ? recordedId : undefined;
}

/** The owner ID of the agent directory at `path`, if it has one of its own. */
function* readOwnerIdSteps(path: string): StorageSteps<string | undefined> {
	const record = (yield* readOwnerIdFileSteps(path))?.record;
	return ownOwnerId(record?.id, record?.directory, yield* directoryStampSteps(path));
}

/**
 * The agent directory's owner ID, which it is given first if it has none of its own: a new one, written in place of an
 * ID file copied from another directory unless another process wrote the file meanwhile. Undefined if it cannot be
 * written, or on a file system without inodes.
 */
function* ensureOwnerIdSteps(path: string): StorageSteps<string | undefined> {
	const existing = yield* readOwnerIdSteps(path);
	if (existing !== undefined) return existing;
	const directory = yield* directoryStampSteps(path);
	if (directory === undefined) return undefined;
	const file = join(path, OWNER_ID_FILE);
	const contents = `${JSON.stringify({ id: randomUUID(), directory })}\n`;
	const copied = yield* readOwnerIdFileSteps(path);
	if (copied === undefined) yield* claimFileAtomicallySteps(file, contents);
	else yield* replaceClaimFileSteps(file, contents, () => claimReadsSteps(file, copied.contents));
	return yield* readOwnerIdSteps(path);
}

/**
 * The directory's device, inode and creation time: a rename keeps them, while a copy, or a new directory given a
 * deleted one's inode, does not. Undefined without an inode or a creation time, where those cannot be told apart. On
 * macOS a backup tool that sets a directory's modified time earlier moves its creation time too (see
 * `creation-time.ts`); such a directory then no longer has its ID, and is found by the search as before, which gives
 * it a new one.
 */
function* directoryStampSteps(path: string): StorageSteps<string | undefined> {
	const stat = yield* statIfReachableSteps(path);
	return stat === undefined || stat.ino === 0n || stat.birthtimeNs <= 0n ? undefined : legacyFileGenerationOf(stat);
}

interface OwnersIndexEntry {
	readonly path: string;
}

function ownersIndexFile(ownerId: string): string {
	return join(getHomeDir(), CONFIG_DIR_NAME, "agent", OWNERS_INDEX_DIR, ownerId);
}

function* readOwnersIndexEntrySteps(ownerId: string): StorageSteps<OwnersIndexEntry | undefined> {
	const contents = yield* readClaimFileSteps(ownersIndexFile(ownerId));
	if (contents === undefined) return undefined;
	try {
		const entry = JSON.parse(contents) as Partial<OwnersIndexEntry> | null;
		return entry !== null && typeof entry === "object" && typeof entry.path === "string" && isAbsolute(entry.path)
			? { path: entry.path }
			: undefined;
	} catch {
		return undefined;
	}
}

/** Whether the agent directory at `path` has the owner ID `ownerId` of its own. */
function* hasOwnerIdSteps(path: string, ownerId: string): StorageSteps<boolean> {
	return (yield* readOwnerIdSteps(path)) === ownerId;
}

/**
 * Records in the owners index that the owner `ownerId` is the agent directory at `agentPath`, unless the index says
 * so already. Each owner has an entry of its own, so owners starting at the same time never write the same file; the
 * entry is replaced only while the directory is still there with that ID, so a process that started before the
 * directory moved does not record where it was.
 */
function* registerOwnerSteps(agentPath: string, ownerId: string): StorageSteps<void> {
	const path = yield* canonicalPathSteps(agentPath);
	if ((yield* readOwnersIndexEntrySteps(ownerId))?.path === path) return;
	const file = ownersIndexFile(ownerId);
	try {
		yield* io("mkdir", dirname(file));
	} catch {
		return;
	}
	yield* replaceClaimFileSteps(file, `${JSON.stringify({ path })}\n`, () => hasOwnerIdSteps(path, ownerId));
}

function* readStorageOwnerSteps(file: string): StorageSteps<StorageOwner | undefined> {
	const claim = yield* readPublishedClaimSteps(file);
	if (claim.state === "absent") return undefined;
	if (claim.state === "unreadable") throw new Error(`Cannot read storage owner at ${file}`);
	const raw = claim.contents;
	if (!raw.startsWith("{")) {
		if (!isAbsolute(raw)) throw new Error(`Invalid storage owner at ${file}`);
		return { path: raw };
	}
	const owner = JSON.parse(raw) as StorageOwner;
	if (
		owner === null ||
		typeof owner !== "object" ||
		typeof owner.path !== "string" ||
		!isAbsolute(owner.path) ||
		(owner.relativePath !== undefined &&
			(typeof owner.relativePath !== "string" || isAbsolute(owner.relativePath))) ||
		(owner.identity !== undefined && typeof owner.identity !== "string") ||
		(owner.directoryIdentity !== undefined && typeof owner.directoryIdentity !== "string") ||
		(owner.decisionId !== undefined && typeof owner.decisionId !== "string") ||
		(owner.homeIdentity !== undefined && typeof owner.homeIdentity !== "boolean") ||
		(owner.legacyTargets !== undefined &&
			(!Array.isArray(owner.legacyTargets) || owner.legacyTargets.some((target) => typeof target !== "string"))) ||
		(owner.ownerId !== undefined && (typeof owner.ownerId !== "string" || !OWNER_ID_PATTERN.test(owner.ownerId))) ||
		(owner.ownerMissing !== undefined &&
			(owner.ownerMissing === null ||
				typeof owner.ownerMissing !== "object" ||
				typeof owner.ownerMissing.parent !== "string" ||
				(owner.ownerMissing.claim !== undefined && typeof owner.ownerMissing.claim !== "string") ||
				(owner.ownerMissing.claimBirthtimeNs !== undefined &&
					(typeof owner.ownerMissing.claimBirthtimeNs !== "string" ||
						!/^\d+$/.test(owner.ownerMissing.claimBirthtimeNs))))) ||
		(owner.searchStopped !== undefined &&
			(owner.searchStopped === null ||
				typeof owner.searchStopped !== "object" ||
				typeof owner.searchStopped.parent !== "string" ||
				typeof owner.searchStopped.claim !== "string" ||
				typeof owner.searchStopped.at !== "number" ||
				(owner.searchStopped.claimBirthtimeNs !== undefined &&
					(typeof owner.searchStopped.claimBirthtimeNs !== "string" ||
						!/^\d+$/.test(owner.searchStopped.claimBirthtimeNs)))))
	) {
		throw new Error(`Invalid storage owner at ${file}`);
	}
	ownerClaimReads.set(owner, { file, contents: raw });
	return owner;
}

/** A copied decision can have both the original decision ID and a recycled inode. */
function* isReusedParentDecisionInodeSteps(
	owner: StorageOwner,
	claimDirectory: string,
	candidate: string,
	decisionStat: StorageFileStat | undefined,
): StorageSteps<boolean> {
	if (
		!owner.homeIdentity ||
		owner.decisionId === undefined ||
		decisionStat === undefined ||
		decisionStat.birthtimeNs <= 0n ||
		pathsEqual(candidate, owner.path)
	)
		return false;
	let claimStat: StorageFileStat;
	try {
		claimStat = yield* io("stat", join(claimDirectory, PARENT_CLAIM_FILE));
	} catch {
		return false;
	}
	// The decision file used to publish the claim already existed when the claim was created. Copying the
	// parent can make the claim file newer, but a subsequent backup can be newer still. A directory inode
	// match does not overturn that evidence: the backup can reuse the original directory's inode too. A claim
	// that records its owner missing, or that the search for its owner stopped, was replaced since it was created,
	// and records when the claim was created.
	const recordedCreation = recordedClaimBirthtimeNs(owner);
	const claimCreatedNs = recordedCreation === undefined ? claimStat.birthtimeNs : BigInt(recordedCreation);
	return (
		claimStat.dev === decisionStat.dev &&
		claimCreatedNs > 0n &&
		decisionStat.birthtimeNs > claimCreatedNs &&
		(yield* storageDecisionMetadataSteps(candidate))?.id === owner.decisionId
	);
}

/** What one entry of a claim's directory turned out to be, before it is compared with the other entries. */
type ScannedOwnerCandidate =
	| { readonly bucket: "exact"; readonly found: { readonly path: string; readonly stat?: StorageFileStat } }
	| {
			readonly bucket: "recorded" | "fallback";
			readonly found: { readonly path: string; readonly metadata?: StorageDecisionMetadata };
	  };

/** What a lookup looks for in a claim's directory: the owner a claim records, at `recordedPath` as the claim names it. */
interface OwnerScan {
	readonly owner: StorageOwner;
	readonly claimDirectory: string;
	readonly claimedTarget: string | undefined;
	readonly recordedPath: string;
	readonly excludedExactCandidate?: string;
}

interface OwnerCandidates {
	readonly exact: readonly { readonly path: string; readonly stat?: StorageFileStat }[];
	readonly recorded: readonly { readonly path: string; readonly metadata?: StorageDecisionMetadata }[];
	readonly fallback: readonly { readonly path: string; readonly metadata?: StorageDecisionMetadata }[];
}

/** Reads what `candidate` is without looking at other candidates, so candidates can be read at the same time. */
function* classifyOwnerCandidateSteps(
	scan: OwnerScan,
	candidate: string,
	listed?: StorageDirectoryEntry,
): StorageSteps<ScannedOwnerCandidate | undefined> {
	const { owner, claimDirectory, claimedTarget, recordedPath, excludedExactCandidate } = scan;
	// The listing says what an entry is, unless it is a link, which only following it tells, or of a type the file
	// system did not report.
	const directory =
		listed === undefined || listed.symbolicLink || (!listed.directory && !listed.file)
			? yield* io("isDirectory", candidate)
			: listed.directory;
	if (!directory) return undefined;
	const identityPath = owner.homeIdentity ? storageHomeDecisionFile(candidate) : candidate;
	const identityStat = yield* statOrAbsenceSteps(identityPath);
	const identityInfo =
		identityStat === undefined || identityStat === "absent"
			? undefined
			: yield* fileIdentityOfStatSteps(identityPath, identityStat);
	const isExcludedExact =
		excludedExactCandidate !== undefined && (yield* sameDirectorySteps(candidate, excludedExactCandidate));
	if (
		!isExcludedExact &&
		identityInfo !== undefined &&
		identityInfo.identity === owner.identity &&
		(claimedTarget !== undefined ||
			!(yield* isReusedParentDecisionInodeSteps(owner, claimDirectory, candidate, identityInfo.stat)))
	) {
		return { bucket: "exact", found: { path: candidate, stat: identityInfo.stat } };
	}
	// A decision file found absent where its identity was read is absent for reading too; any other failure, such as a
	// busy or exhausted file system, is read again as before.
	const decisionReadable = !owner.homeIdentity || identityStat !== "absent";
	// Only an owner that recorded its decision's ID needs the decision before its directory's identity is compared.
	let metadata =
		owner.decisionId !== undefined && decisionReadable ? yield* storageDecisionMetadataSteps(candidate) : undefined;
	if (
		(owner.decisionId === undefined || metadata?.id !== owner.decisionId) &&
		(owner.directoryIdentity === undefined || (yield* fileIdentitySteps(candidate)) !== owner.directoryIdentity)
	)
		return undefined;
	if (owner.decisionId === undefined && decisionReadable) metadata = yield* storageDecisionMetadataSteps(candidate);
	const atRecordedPath = yield* sameDirectorySteps(candidate, recordedPath);
	const targets = [
		...(metadata?.targets ?? []),
		...(yield* configuredRelativeTargetsSteps(candidate, getHomeDir(), undefined, false)),
	];
	const physicalCandidate = yield* canonicalPathSteps(candidate);
	const ownTargets: string[] = [];
	for (const target of targets) {
		if (
			containsPath(physicalCandidate, yield* canonicalPathSteps(resolve(candidate, target))) &&
			(claimedTarget === undefined ||
				!pathsEqual(resolve(candidate, target), resolve(candidate, claimedTarget)) ||
				(yield* io("exists", yield* localTargetMarkerFileSteps(candidate, claimedTarget))))
		)
			ownTargets.push(target);
	}
	const legacyTargets = owner.legacyTargets;
	let unownedTargets = ownTargets;
	if (legacyTargets !== undefined) {
		unownedTargets = [];
		for (const target of ownTargets) {
			if (
				!legacyTargets.some((legacy) => pathsEqual(resolve(candidate, legacy), resolve(candidate, target))) ||
				!(yield* hasRelativeTargetEntriesSteps(claimDirectory, candidate, [target], true))
			)
				unownedTargets.push(target);
		}
	}
	if (
		(yield* hasOwnStoreEntriesSteps(candidate, claimDirectory, [])) ||
		(owner.legacyTargets === undefined && atRecordedPath
			? yield* hasOwnTargetEntriesSteps(candidate, claimDirectory, ownTargets)
			: yield* hasRelativeTargetEntriesSteps(candidate, candidate, unownedTargets, true))
	)
		return undefined;
	return { bucket: atRecordedPath ? "recorded" : "fallback", found: { path: candidate, metadata } };
}

/**
 * The candidates for the owner `scan` looks for: the directory at its recorded path and every entry of its claim's
 * directory. When the claim's directory is too large to look through (see `scanDirectoryEntriesSteps`), what stopped
 * the search, which the caller reports by what it then does; undefined when the directory cannot be read.
 */
function* scanStorageOwnerCandidatesSteps(
	scan: OwnerScan,
): StorageSteps<OwnerCandidates | { readonly stopped: string } | undefined> {
	const { claimDirectory, recordedPath } = scan;
	const exact: { readonly path: string; readonly stat?: StorageFileStat }[] = [];
	const recorded: { readonly path: string; readonly metadata?: StorageDecisionMetadata }[] = [];
	const fallback: { readonly path: string; readonly metadata?: StorageDecisionMetadata }[] = [];
	/** Adds a candidate to its kind, unless one added earlier is the same directory: the first one found stays. */
	function* keep(candidate: ScannedOwnerCandidate): StorageSteps<void> {
		const kept: { readonly path: string }[] =
			candidate.bucket === "exact" ? exact : candidate.bucket === "recorded" ? recorded : fallback;
		for (const match of kept) {
			if (yield* sameDirectorySteps(match.path, candidate.found.path)) return;
		}
		if (candidate.bucket === "exact") exact.push(candidate.found);
		else (candidate.bucket === "recorded" ? recorded : fallback).push(candidate.found);
	}
	const startedAt = performance.now();
	try {
		const atRecordedPath = yield* classifyOwnerCandidateSteps(scan, recordedPath);
		if (atRecordedPath !== undefined) yield* keep(atRecordedPath);
		const scanned = yield* scanDirectoryEntriesSteps(claimDirectory, startedAt, (entry) =>
			classifyOwnerCandidateSteps(scan, join(claimDirectory, entry.name), entry),
		);
		if (scanned.stopped !== undefined) return { stopped: scanned.stopped };
		for (const candidate of scanned.results) {
			if (candidate !== undefined) yield* keep(candidate);
		}
	} catch {
		return undefined;
	}
	return { exact, recorded, fallback };
}

/**
 * When a single inode-matched `.atomic-storage-home` candidate carries a conflicting on-disk `decisionId` and does not
 * still carry the original owner's evidence, check whether demoting it reveals a unique eligible owner with on-disk
 * `decisionId === owner.decisionId` (e.g. a moved/renamed owner whose deleted decision inode was reused by a sibling).
 * If no such unique replacement exists, preserve the inode match unchanged.
 */
function* maybeDisplaceConflictingExactCandidateSteps(
	owner: StorageOwner,
	claimDirectory: string,
	claimedTarget: string | undefined,
	recordedPath: string,
	candidate: string,
	candidateStat: StorageFileStat | undefined,
	context: OwnerLookupContext | undefined,
): StorageSteps<{ readonly ownerPath: string; readonly isSelf?: boolean }> {
	if (
		!owner.homeIdentity ||
		owner.decisionId === undefined ||
		owner.identity === undefined ||
		owner.identity.startsWith("path:")
	) {
		return { ownerPath: candidate };
	}

	const directPathMatchesCaller = context !== undefined && pathsEqual(candidate, context.path);
	const cachedCanonicalMatchesCaller =
		context !== undefined && context.canonicalPath !== undefined && pathsEqual(candidate, context.canonicalPath);
	const pathMatchesCaller = directPathMatchesCaller || cachedCanonicalMatchesCaller;
	// Only trust cached canonicalPath as proving isSelf when freshly resolved in this call; a warm cached
	// symlink may have been repointed to a sibling, so leave isSelf undefined for live sameDirectorySteps verification.
	let isSelf: boolean | undefined =
		directPathMatchesCaller || (context?.fresh && cachedCanonicalMatchesCaller) ? true : undefined;
	if (!pathMatchesCaller && context?.onlySelf) {
		isSelf = yield* sameDirectorySteps(candidate, context.path);
	}

	if (context?.onlySelf && isSelf === false && context.decisionId !== owner.decisionId) {
		return { ownerPath: candidate, isSelf: false };
	}

	const liveStamp = decisionStampOf(candidateStat);
	if (context !== undefined && (pathMatchesCaller || isSelf === true)) {
		if (context.fresh && context.decisionId === owner.decisionId) {
			if (context.verifiedCache !== undefined && liveStamp !== undefined) {
				context.verifiedCache.verifiedDecision = { id: context.decisionId, stamp: liveStamp };
			}
			return { ownerPath: candidate, isSelf };
		}
		const cached = context.verifiedCache?.verifiedDecision;
		if (
			cached !== undefined &&
			cached.id === owner.decisionId &&
			liveStamp !== undefined &&
			sameDecisionStamp(cached.stamp, liveStamp)
		) {
			return { ownerPath: candidate, isSelf };
		}
	}

	const candMetadata = yield* storageDecisionMetadataSteps(candidate);
	if (
		candMetadata?.id !== undefined &&
		context?.verifiedCache !== undefined &&
		liveStamp !== undefined &&
		(pathMatchesCaller || isSelf === true)
	) {
		context.verifiedCache.verifiedDecision = { id: candMetadata.id, stamp: liveStamp };
	}
	if (candMetadata?.id === undefined || candMetadata.id === owner.decisionId) {
		return { ownerPath: candidate, isSelf };
	}

	// Legitimate owners whose decision file was replaced in place keep parentOwner (parent claims) or directoryIdentity (target claims).
	if (claimedTarget === undefined) {
		if (candMetadata.parentOwner !== undefined) return { ownerPath: candidate, isSelf };
	} else if (
		owner.directoryIdentity !== undefined &&
		(yield* fileIdentitySteps(candidate)) === owner.directoryIdentity
	) {
		return { ownerPath: candidate, isSelf };
	}

	const demoted = yield* scanStorageOwnerCandidatesSteps({
		owner,
		claimDirectory,
		claimedTarget,
		recordedPath,
		excludedExactCandidate: candidate,
	});
	if (demoted !== undefined && "stopped" in demoted) {
		const claim = ownerClaimReads.get(owner)?.file ?? `the claim in ${claimDirectory}`;
		reportStorageLookup(`kept\0${claimDirectory}\0${candidate}`, "owner-scan-stopped", true, {
			message: `Atomic stopped looking through ${claimDirectory} for another agent directory that ${claim} could mean after ${demoted.stopped} there, so it keeps ${candidate} as the owner of storage there.`,
			directory: claimDirectory,
			owner: candidate,
		});
	}
	if (demoted === undefined || "stopped" in demoted) return { ownerPath: candidate, isSelf };
	if (demoted.exact.length > 0) {
		if (demoted.exact.length !== 1) return { ownerPath: candidate, isSelf };
		const other = demoted.exact[0]!.path;
		if (yield* sameDirectorySteps(other, candidate)) return { ownerPath: candidate, isSelf };
		const otherMeta = yield* storageDecisionMetadataSteps(other);
		return otherMeta?.id === owner.decisionId ? { ownerPath: other } : { ownerPath: candidate, isSelf };
	}
	const weakMatches = demoted.recorded.length > 0 ? demoted.recorded : demoted.fallback;
	if (weakMatches.length !== 1) return { ownerPath: candidate, isSelf };
	const replacement = weakMatches[0]!;
	if (yield* sameDirectorySteps(replacement.path, candidate)) return { ownerPath: candidate, isSelf };
	return replacement.metadata?.id === owner.decisionId
		? { ownerPath: replacement.path }
		: { ownerPath: candidate, isSelf };
}

function* resolveStorageOwnerForCallerSteps(
	owner: StorageOwner,
	claimDirectory = dirname(owner.path),
	claimedTarget?: string,
	context?: OwnerLookupContext,
): StorageSteps<{ readonly ownerPath: string | undefined; readonly isSelf?: boolean }> {
	if (owner.ownerId !== undefined) {
		// Where the owners index says the owner is, or the caller, whichever is an entry of the claim's directory with the
		// owner's ID of its own. An owner that left the directory, and the original of a copied directory, are not.
		const indexed = yield* readOwnersIndexEntrySteps(owner.ownerId);
		if (
			indexed !== undefined &&
			(yield* sameDirectorySteps(dirname(indexed.path), claimDirectory)) &&
			(yield* hasOwnerIdSteps(indexed.path, owner.ownerId))
		)
			return { ownerPath: indexed.path };
		if (
			context !== undefined &&
			((yield* sameDirectorySteps(dirname(context.path), claimDirectory)) ||
				(yield* sameDirectorySteps(dirname(yield* canonicalPathSteps(context.path)), claimDirectory))) &&
			(yield* hasOwnerIdSteps(context.path, owner.ownerId))
		)
			return { ownerPath: context.path, isSelf: true };
	}
	const path = owner.relativePath === undefined ? owner.path : resolve(claimDirectory, owner.relativePath);
	if (owner.identity === undefined) return { ownerPath: path };
	const fastInfo = yield* fileIdentityWithStatSteps(owner.homeIdentity ? storageHomeDecisionFile(path) : path);
	if (
		fastInfo?.identity === owner.identity &&
		(claimedTarget !== undefined ||
			!(yield* isReusedParentDecisionInodeSteps(owner, claimDirectory, path, fastInfo.stat)))
	) {
		return yield* maybeDisplaceConflictingExactCandidateSteps(
			owner,
			claimDirectory,
			claimedTarget,
			path,
			path,
			fastInfo.stat,
			context,
		);
	}
	const scan: OwnerScan = { owner, claimDirectory, claimedTarget, recordedPath: path };
	const known = yield* knownOwnerScanOutcomeSteps(scan);
	// A caller that would itself be a candidate looks again, so an owner that is back under another name finds itself.
	if (
		known === "stopped" ||
		(known === "missing" &&
			(context === undefined || (yield* classifyOwnerCandidateSteps(scan, context.path)) === undefined))
	)
		return { ownerPath: undefined };
	const version = yield* directoryVersionSteps(claimDirectory);
	const scanned = yield* scanStorageOwnerCandidatesSteps(scan);
	if (scanned === undefined) return { ownerPath: undefined };
	if ("stopped" in scanned) {
		yield* recordSearchStoppedSteps(scan, scanned.stopped);
		return { ownerPath: undefined };
	}
	if (scanned.exact.length === 0 && scanned.recorded.length === 0 && scanned.fallback.length === 0) {
		yield* recordMissingOwnerSteps(scan, version);
		return { ownerPath: undefined };
	}
	if (scanned.exact.length > 0) {
		if (scanned.exact.length !== 1) return { ownerPath: undefined };
		const soleExact = scanned.exact[0]!;
		return yield* maybeDisplaceConflictingExactCandidateSteps(
			owner,
			claimDirectory,
			claimedTarget,
			path,
			soleExact.path,
			soleExact.stat,
			context,
		);
	}
	const weakMatches = scanned.recorded.length > 0 ? scanned.recorded : scanned.fallback;
	return { ownerPath: weakMatches.length === 1 ? weakMatches[0]!.path : undefined };
}

function* currentStorageOwnerPathSteps(
	owner: StorageOwner,
	claimDirectory = dirname(owner.path),
	claimedTarget?: string,
	context?: OwnerLookupContext,
): StorageSteps<string | undefined> {
	return (yield* resolveStorageOwnerForCallerSteps(owner, claimDirectory, claimedTarget, context)).ownerPath;
}

/** Updates the claim of the owner at `agentPath` to describe it as it is now; returns the record the claim holds. */
function* refreshStorageOwnerSteps(
	file: string,
	owner: StorageOwner,
	agentPath: string,
	claimDirectory: string,
): StorageSteps<StorageOwner> {
	const current = {
		...(yield* storageOwnerSteps(agentPath, claimDirectory)),
		path: owner.path,
		legacyTargets: owner.legacyTargets,
	};
	if (
		current.identity === owner.identity &&
		current.directoryIdentity === owner.directoryIdentity &&
		current.decisionId === owner.decisionId &&
		current.relativePath === owner.relativePath &&
		current.homeIdentity === owner.homeIdentity &&
		(owner.ownerId === undefined || current.ownerId === owner.ownerId) &&
		owner.ownerMissing === undefined &&
		owner.searchStopped === undefined
	)
		return owner;
	// A claim that is rewritten anyway names its owner by its ID from then on.
	const ownerId = current.ownerId ?? (yield* ensureOwnerIdSteps(agentPath));
	const record: StorageOwner = ownerId === undefined ? current : { ...current, ownerId };
	return (yield* replaceClaimFileSteps(file, `${JSON.stringify(record)}\n`)) === "replaced" ? record : owner;
}

/**
 * Replaces a file by writing `contents` to a staged file and renaming it over the file, which keeps the permission bits
 * the file had: a claim others read stays readable to them. With `onlyIf`, only while it still holds just before the
 * rename, such as the file still reading as it did, so what another process wrote since is kept. Nothing locks the file
 * between that check and the rename, so a write in that moment can still be replaced. A rename that another process
 * holds busy (a sharing violation, on Windows) is retried, checking again, for up to `CLAIM_PUBLICATION_WAIT_MS` in all.
 */
function* replaceClaimFileSteps(
	file: string,
	contents: string,
	onlyIf?: () => StorageSteps<boolean>,
): StorageSteps<"replaced" | "changed" | "failed"> {
	const staged = `${file}.${randomUUID()}.tmp`;
	try {
		const replaced = yield* statIfReachableSteps(file);
		yield* io("writeNewFile", staged, contents, undefined);
		if (replaced !== undefined) {
			try {
				yield* io("chmod", staged, replaced.mode & 0o777);
			} catch {
				// A file system without permission bits, such as FAT or some network shares, has none to keep.
			}
		}
		for (let waitedMs = 0; ; ) {
			if (onlyIf !== undefined && !(yield* onlyIf())) return "changed";
			try {
				yield* io("rename", staged, file);
				return "replaced";
			} catch (error) {
				if (!isTransientClaimError(error) || waitedMs >= CLAIM_PUBLICATION_WAIT_MS) return "failed";
			}
			yield* io("sleep", CLAIM_PUBLICATION_POLL_MS);
			waitedMs += CLAIM_PUBLICATION_POLL_MS;
		}
	} catch {
		return "failed";
	} finally {
		try {
			yield* io("remove", staged);
		} catch {}
	}
}

/**
 * What lookups in this process concluded about a claim whose owner they did not find in any entry of its directory,
 * with the version of the directory they looked through, or stopped looking for at the cap, with the directory's
 * identity and when, where the claim itself could not record that.
 */
const ownerScanOutcomes = new Map<
	string,
	| { readonly outcome: "missing"; readonly version: string }
	| { readonly outcome: "stopped"; readonly parent: string; readonly at: number }
>();

function ownerScanKey(scan: OwnerScan): string {
	return [scan.claimDirectory, scan.claimedTarget ?? "", scan.recordedPath, JSON.stringify(scan.owner)].join("\0");
}

/** The directory's identity and modification time, which changes when an entry is added, removed or renamed. */
function* directoryVersionSteps(path: string): StorageSteps<string | undefined> {
	const stat = yield* statIfReachableSteps(path);
	return stat === undefined ? undefined : `${stat.dev}:${stat.ino}:${stat.mtimeNs}`;
}

/**
 * Whether looking for `scan`'s owner through its claim's directory is known to find none, or to stop at the cap: the
 * claim records so for its own contents and the directory it is in, or a lookup in this process found so, while the
 * directory has not changed (none found) or for a day in the same directory (stopped).
 */
function* knownOwnerScanOutcomeSteps(scan: OwnerScan): StorageSteps<"missing" | "stopped" | undefined> {
	const { ownerMissing, searchStopped } = scan.owner;
	const contents = ownerClaimReads.get(scan.owner)?.contents;
	const now = Date.now();
	if ((ownerMissing !== undefined || searchStopped !== undefined) && contents !== undefined) {
		const parent = yield* fileIdentitySteps(scan.claimDirectory);
		const claim = claimDigest(contents);
		if (parent !== undefined) {
			if (
				searchStopped !== undefined &&
				searchStopHolds(
					searchStopped.claim,
					searchStopped.parent,
					searchStopped.at,
					claim,
					parent,
					now,
					SEARCH_STOP_TTL_MS,
				)
			)
				return "stopped";
			if (ownerMissing !== undefined && ownerMissingHolds(ownerMissing.claim, ownerMissing.parent, claim, parent))
				return "missing";
		}
	}
	const key = ownerScanKey(scan);
	const known = ownerScanOutcomes.get(key);
	if (known === undefined) return undefined;
	if (known.outcome === "missing")
		return known.version === (yield* directoryVersionSteps(scan.claimDirectory)) ? "missing" : undefined;
	const parent = yield* fileIdentitySteps(scan.claimDirectory);
	return parent !== undefined && searchStopHolds(key, known.parent, known.at, key, parent, now, SEARCH_STOP_TTL_MS)
		? "stopped"
		: undefined;
}

/** Whether the claim at `file` still reads `contents`. */
function* claimReadsSteps(file: string, contents: string): StorageSteps<boolean> {
	const current = yield* readPublishedClaimSteps(file);
	return current.state === "published" && current.contents === contents;
}

/**
 * Records that no entry of a claim's directory is the owner it names, so the next lookup does not look through it again.
 * A parent claim records it itself, replaced only if it still reads as it did when it was read. A claim that cannot be
 * replaced, such as one in a read-only directory, or of a storage target, is remembered in this process instead.
 * `version` is the directory's version from before it was looked through.
 */
function* recordMissingOwnerSteps(scan: OwnerScan, version: string | undefined): StorageSteps<void> {
	const read = ownerClaimReads.get(scan.owner);
	const file = join(scan.claimDirectory, PARENT_CLAIM_FILE);
	const parent = yield* fileIdentitySteps(scan.claimDirectory);
	if (read !== undefined && scan.claimedTarget === undefined && read.file === file && parent !== undefined) {
		const digest = claimDigest(read.contents);
		if (ownerMissingHolds(scan.owner.ownerMissing?.claim, scan.owner.ownerMissing?.parent ?? "", digest, parent))
			return;
		const claim = {
			...claimWithoutRecords(read.contents),
			ownerMissing: { parent, claim: digest, ...(yield* claimCreationSteps(scan.owner, file)) },
		};
		const replaced = yield* replaceClaimFileSteps(file, `${JSON.stringify(claim)}\n`, () =>
			claimReadsSteps(file, read.contents),
		);
		if (replaced === "replaced") {
			reportStorageLookup(`missing\0${file}\0${read.contents}`, "parent-owner-missing-recorded", false, {
				message: `No entry of ${scan.claimDirectory} is ${scan.recordedPath}, which ${file} names as the owner of the Atomic store there, so Atomic recorded that in the claim and no longer looks for it. If that agent directory is back under another name, it uses the store again when it next starts; for other agent directories to see it before that, replace the contents of ${file} with its new absolute path.`,
				claim: file,
				owner: scan.recordedPath,
			});
		}
		if (replaced !== "failed") return;
	}
	if (version !== undefined) ownerScanOutcomes.set(ownerScanKey(scan), { version, outcome: "missing" });
}

/** What a claim says about its owner, without the records lookups added to it. */
function claimWithoutRecords(contents: string): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(JSON.parse(contents) as Record<string, unknown>).filter(
			([key]) => key !== "ownerMissing" && key !== "searchStopped",
		),
	);
}

/**
 * Records that the search for `scan`'s owner stopped at the cap, so lookups for a day do not search again: in a parent
 * claim itself, replaced only if it still reads as it did, else in this process. Then warns, once a day for the claim
 * whichever process gets there first, with why and how to avoid it.
 */
function* recordSearchStoppedSteps(scan: OwnerScan, stopped: string): StorageSteps<void> {
	const read = ownerClaimReads.get(scan.owner);
	const file = join(scan.claimDirectory, PARENT_CLAIM_FILE);
	const parent = yield* fileIdentitySteps(scan.claimDirectory);
	const now = Date.now();
	let recorded = false;
	if (read !== undefined && scan.claimedTarget === undefined && read.file === file && parent !== undefined) {
		const claim = {
			...claimWithoutRecords(read.contents),
			searchStopped: {
				parent,
				claim: claimDigest(read.contents),
				at: now,
				...(yield* claimCreationSteps(scan.owner, file)),
			},
		};
		const replaced = yield* replaceClaimFileSteps(file, `${JSON.stringify(claim)}\n`, () =>
			claimReadsSteps(file, read.contents),
		);
		recorded = replaced !== "failed";
	}
	if (!recorded && parent !== undefined)
		ownerScanOutcomes.set(ownerScanKey(scan), { outcome: "stopped", parent, at: now });
	const named = read?.file ?? `the claim in ${scan.claimDirectory}`;
	// The directory by its identity, so every path that names it shares one notice.
	const directory = parent ?? getPathComparisonKey(yield* canonicalPathSteps(scan.claimDirectory));
	const notice = createHash("sha256")
		.update(`${directory}\0${read === undefined ? scan.recordedPath : claimDigest(read.contents)}`)
		.digest("hex")
		.slice(0, 32);
	if (!(yield* takeSearchNoticeSteps(notice, now))) return;
	// The notice file says when it is due; a process that runs for days warns again when it is.
	reportStorageLookup(`owner\0${notice}\0${now}`, "owner-scan-stopped", true, {
		message: `Atomic stopped looking for the agent directory that ${named} names as the owner of storage in ${scan.claimDirectory} after ${stopped} there, so agent directories there use their own storage; it looks again after a day, or once the claim changes. If ${scan.recordedPath} was deleted, delete ${named}; if it moved, replace that file's contents with its new absolute path.`,
		directory: scan.claimDirectory,
		owner: scan.recordedPath,
	});
}

/**
 * Whether the warning `key` is due, and if so records that it is shown now, so it is shown once a day whichever process
 * gets there first. Where that cannot be recorded, it is due.
 */
function* takeSearchNoticeSteps(key: string, now: number): StorageSteps<boolean> {
	const file = join(getHomeDir(), CONFIG_DIR_NAME, "agent", SEARCH_NOTICES_DIR, key);
	const shown = yield* readPublishedClaimSteps(file);
	const contents = shown.state === "published" ? shown.contents : undefined;
	const shownAt = contents === undefined ? undefined : Number(contents);
	if (shownAt !== undefined && Number.isFinite(shownAt) && !noticeDue(shownAt, now, SEARCH_STOP_TTL_MS)) return false;
	try {
		yield* io("mkdir", dirname(file));
	} catch {
		return true;
	}
	if (contents === undefined) return (yield* publishClaimFileSteps(file, `${now}\n`)) !== "exists";
	return (yield* replaceClaimFileSteps(file, `${now}\n`, () => claimReadsSteps(file, contents))) !== "changed";
}

function* parentStorageOwnerSteps(parent: string, context?: OwnerLookupContext): StorageSteps<string | undefined> {
	const owner = yield* readStorageOwnerSteps(join(parent, PARENT_CLAIM_FILE));
	return owner === undefined
		? yield* readClaimFileSteps(join(parent, "workflows", ADOPTION_CLAIM_FILE))
		: ((yield* currentStorageOwnerPathSteps(owner, parent, undefined, context)) ?? join(parent, PARENT_CLAIM_FILE));
}

function* parentStorageOwnerMatchesSelfSteps(
	parent: string,
	context: OwnerLookupContext,
): StorageSteps<{ readonly existingOwner: string | undefined; readonly isSelf: boolean }> {
	const owner = yield* readStorageOwnerSteps(join(parent, PARENT_CLAIM_FILE));
	if (owner === undefined) {
		const legacy = yield* readClaimFileSteps(join(parent, "workflows", ADOPTION_CLAIM_FILE));
		return {
			existingOwner: legacy,
			isSelf: legacy !== undefined && (yield* sameDirectorySteps(legacy, context.path)),
		};
	}
	const resolved = yield* resolveStorageOwnerForCallerSteps(owner, parent, undefined, context);
	const existingOwner = resolved.ownerPath ?? join(parent, PARENT_CLAIM_FILE);
	const isSelf =
		resolved.isSelf !== undefined
			? resolved.isSelf
			: resolved.ownerPath !== undefined && (yield* sameDirectorySteps(resolved.ownerPath, context.path));
	return { existingOwner, isSelf };
}

function* applyStorageHomeDecisionSteps(
	decision: StorageHomeDecision,
	agentPath: string,
): StorageSteps<SettledStorageHome> {
	const canonicalAgentPath = decisionCanonicalPaths.get(decision);
	if (decision.defaultHome) {
		const home = yield* defaultHomeForAgentSteps(agentPath, join(getHomeDir(), CONFIG_DIR_NAME));
		return home === undefined
			? createStorageHomeEntry(agentPath, undefined, false, decision.id, canonicalAgentPath)
			: createDefaultStorageHomeEntry(home, false, decision.id, canonicalAgentPath);
	}
	if (decision.parentOwner === undefined)
		return createStorageHomeEntry(agentPath, undefined, false, decision.id, canonicalAgentPath);
	const context: OwnerLookupContext = {
		path: agentPath,
		canonicalPath: canonicalAgentPath,
		decisionId: decision.id,
		fresh: true,
	};
	const workflows = join(decision.home, "workflows");
	const claim = join(decision.home, PARENT_CLAIM_FILE);
	const preferred = yield* canonicalPathSteps(
		(yield* parentStorageOwnerSteps(decision.home, context)) ?? decision.parentOwner,
	);
	const ownerTargets = new Set([
		...((yield* storageDecisionMetadataSteps(preferred))?.targets ?? []),
		...(yield* configuredRelativeTargetsSteps(preferred, getHomeDir(), undefined, false)),
	]);
	const legacyTargets: string[] = [];
	for (const target of ownerTargets) {
		if (
			containsPath(yield* canonicalPathSteps(preferred), yield* canonicalPathSteps(resolve(preferred, target))) &&
			(yield* io("exists", resolve(preferred, target))) &&
			(yield* hasRelativeTargetEntriesSteps(decision.home, preferred, [target], true))
		)
			legacyTargets.push(target);
	}
	if (!(yield* io("exists", claim))) {
		// A claim that is gone is made again only where a new one may be made.
		if (!(yield* parentClaimHonoredSteps(decision.home)))
			return createStorageHomeEntry(agentPath, undefined, false, decision.id, canonicalAgentPath);
		// A directory that claims the parent for itself names itself in the claim by an owner ID.
		if (yield* sameDirectorySteps(preferred, agentPath)) yield* ensureOwnerIdSteps(agentPath);
	}
	yield* claimFileAtomicallySteps(
		claim,
		`${JSON.stringify({ ...(yield* storageOwnerSteps(preferred, decision.home)), legacyTargets })}\n`,
	);
	const winner = yield* readStorageOwnerSteps(claim);
	if (winner === undefined) throw new Error(`Cannot claim storage home at ${claim}`);
	const winnerPath = yield* currentStorageOwnerPathSteps(winner, decision.home, undefined, context);
	if (winnerPath !== undefined && (yield* sameDirectorySteps(winnerPath, agentPath))) {
		const record = yield* refreshStorageOwnerSteps(claim, winner, agentPath, decision.home);
		if (record.ownerId !== undefined && (yield* hasOwnerIdSteps(agentPath, record.ownerId)))
			yield* registerOwnerSteps(agentPath, record.ownerId);
	}
	if (
		(yield* io("isDirectory", workflows)) ||
		!pathsEqual(yield* canonicalPathSteps(workflows), yield* canonicalPathSteps(agentPath))
	) {
		yield* io("mkdir", workflows);
		const legacyClaim = join(workflows, ADOPTION_CLAIM_FILE);
		yield* claimFileAtomicallySteps(legacyClaim, `${winner.path}\n`);
		const legacyOwner = yield* readClaimFileSteps(legacyClaim);
		if (
			legacyOwner === undefined ||
			(!(yield* sameDirectorySteps(legacyOwner, winner.path)) &&
				(winnerPath === undefined || !(yield* sameDirectorySteps(legacyOwner, winnerPath))))
		) {
			throw new Error(`Conflicting storage home ownership at ${legacyClaim}`);
		}
	}
	if (winnerPath !== undefined && (yield* sameDirectorySteps(winnerPath, agentPath)))
		return createStorageHomeEntry(decision.home, claim, false, decision.id, canonicalAgentPath);
	const weakCandidate =
		(winner.decisionId !== undefined && (yield* storageDecisionMetadataSteps(agentPath))?.id === winner.decisionId) ||
		(winner.directoryIdentity !== undefined && (yield* fileIdentitySteps(agentPath)) === winner.directoryIdentity);
	return weakCandidate && winner.legacyTargets !== undefined
		? {
				...createStorageHomeEntry(agentPath, undefined, false, decision.id, canonicalAgentPath),
				rejectedParentAdoption: { legacyTargets: winner.legacyTargets },
			}
		: createStorageHomeEntry(agentPath, undefined, false, decision.id, canonicalAgentPath);
}

function* resolveStorageHomeEntrySteps(
	agentDir?: string,
	settings?: StorageHomeSettings,
	freshness?: { fresh: boolean },
): StorageSteps<SettledStorageHome> {
	const platform = process.platform;
	const rawHome = getHomeDir(platform);
	const rawAgentDir = agentDir ?? resolveConfiguredAgentDir(rawHome);
	const cwd = isAbsolute(rawAgentDir) ? undefined : process.cwd();
	const last = lastStorageHome;
	if (
		last !== undefined &&
		last.platform === platform &&
		last.rawHome === rawHome &&
		last.rawAgentDir === rawAgentDir &&
		last.cwd === cwd &&
		(!last.entry.provisionalWithoutSettings || settings === undefined)
	) {
		return last.entry;
	}
	const fastHit = fastStorageHomes.get(rawAgentDir);
	if (
		fastHit !== undefined &&
		fastHit.platform === platform &&
		fastHit.rawHome === rawHome &&
		fastHit.cwd === cwd &&
		(!fastHit.entry.provisionalWithoutSettings || settings === undefined)
	) {
		lastStorageHome = fastHit;
		return fastHit.entry;
	}
	const fastKey = { platform, rawHome, rawAgentDir, cwd };

	const agentPath = normalizeAgentDirPath(rawAgentDir);
	const defaultHome = normalizeAgentDirPath(join(rawHome, CONFIG_DIR_NAME));
	const defaultAgent = join(defaultHome, "agent");
	const cacheKey = `${getPathComparisonKey(defaultHome)}\0${getPathComparisonKey(agentPath)}`;
	const cached = settledStorageHomes.get(cacheKey);
	if (cached !== undefined && (!cached.provisionalWithoutSettings || settings === undefined)) {
		fastStorageHomes.set(rawAgentDir, { ...fastKey, entry: cached });
		return cached;
	}
	if (freshness !== undefined) freshness.fresh = true;

	const matchedDefaultHome = yield* defaultHomeForAgentSteps(agentPath, defaultHome);
	if (matchedDefaultHome !== undefined) {
		const file = storageHomeDecisionFile(agentPath);
		const existing = yield* readStorageHomeDecisionSteps(file);
		if (existing !== undefined) {
			return recordSettledStorageHome(fastKey, cacheKey, yield* applyStorageHomeDecisionSteps(existing, agentPath));
		}
		const aliasParent = dirname(agentPath);
		const targets = yield* configuredRelativeTargetsSteps(agentPath, rawHome, settings);
		const aliasHasHistory =
			!(yield* sameDirectorySteps(aliasParent, matchedDefaultHome)) &&
			(yield* hasParentStoreEntriesSteps(aliasParent, agentPath, targets)) &&
			!(yield* hasParentStoreEntriesSteps(matchedDefaultHome, agentPath, targets));
		if (!aliasHasHistory) {
			const entry =
				settings === undefined || !(yield* io("isDirectory", agentPath))
					? createDefaultStorageHomeEntry(matchedDefaultHome, true)
					: yield* applyStorageHomeDecisionSteps(
							yield* settleStorageDecisionSteps(file, { home: matchedDefaultHome, defaultHome: true }),
							agentPath,
						);
			return recordSettledStorageHome(fastKey, cacheKey, entry);
		}
	}

	const parent = dirname(agentPath);
	if (pathsEqual(parent, agentPath) || (yield* isDefaultStorageHomeSteps(parent, defaultHome))) {
		return recordSettledStorageHome(fastKey, cacheKey, createStorageHomeEntry(agentPath));
	}

	const decisionFile = storageHomeDecisionFile(agentPath);
	const existingDecision = yield* readStorageHomeDecisionSteps(decisionFile);
	if (existingDecision !== undefined) {
		return recordSettledStorageHome(
			fastKey,
			cacheKey,
			yield* applyStorageHomeDecisionSteps(existingDecision, agentPath),
		);
	}
	const relativeTargets = yield* configuredRelativeTargetsSteps(agentPath, rawHome, settings);
	const parentWorkflows = join(parent, "workflows");
	const { existingOwner, isSelf: existingOwnerIsSelf } = yield* parentStorageOwnerMatchesSelfSteps(parent, {
		path: agentPath,
		decisionId: undefined,
		fresh: true,
		onlySelf: true,
	});
	let decision: StorageHomeDecision = { home: agentPath };
	if (!(yield* hasOwnStoreEntriesSteps(agentPath, parent, relativeTargets))) {
		if (existingOwner !== undefined) {
			if (existingOwnerIsSelf && (yield* parentClaimHonoredSteps(parent)))
				decision = { home: parent, parentOwner: existingOwner };
		} else if (yield* hasParentStoreEntriesSteps(parent, agentPath, relativeTargets)) {
			const validHostIdOwner = yield* eligibleLegacyHostOwnerSteps(parentWorkflows, rawHome);
			if (
				validHostIdOwner !== undefined
					? yield* parentStoreClaimableSteps(parent)
					: yield* canClaimParentStoreSteps(parent, agentPath, defaultAgent, rawHome)
			) {
				decision = { home: parent, parentOwner: validHostIdOwner ?? resolve(agentPath) };
			}
		}
	}
	if (settings === undefined || !(yield* io("isDirectory", agentPath))) {
		const provisionalHome =
			decision.parentOwner === undefined || (yield* sameDirectorySteps(decision.parentOwner, agentPath))
				? decision.home
				: agentPath;
		return recordSettledStorageHome(fastKey, cacheKey, createStorageHomeEntry(provisionalHome, undefined, true));
	}
	const winner = yield* settleStorageDecisionSteps(decisionFile, { ...decision, targets: relativeTargets });
	return recordSettledStorageHome(fastKey, cacheKey, yield* applyStorageHomeDecisionSteps(winner, agentPath));
}

export function coLocatesWorkflowStore(agentDir: string, settings?: StorageHomeSettings): boolean {
	return runStorageStepsSync(coLocatesWorkflowStoreSteps(agentDir, settings));
}

export function coLocatesWorkflowStoreAsync(agentDir: string, settings?: StorageHomeSettings): Promise<boolean> {
	return runStorageSteps(coLocatesWorkflowStoreSteps(agentDir, settings));
}

function* coLocatesWorkflowStoreSteps(agentDir: string, settings?: StorageHomeSettings): StorageSteps<boolean> {
	const rawHome = getHomeDir();
	const agentPath = normalizeAgentDirPath(agentDir);
	const defaultHome = normalizeAgentDirPath(join(rawHome, CONFIG_DIR_NAME));
	const defaultAgent = join(defaultHome, "agent");
	const cacheKey = `${getPathComparisonKey(defaultHome)}\0${getPathComparisonKey(agentPath)}`;
	const cached = settledStorageHomes.get(cacheKey);
	if (cached !== undefined && !cached.provisionalWithoutSettings) {
		return yield* sameDirectorySteps(cached.home, agentPath);
	}
	if ((yield* defaultHomeForAgentSteps(agentPath, defaultHome)) !== undefined) return false;
	const decision = yield* readStorageHomeDecisionSteps(storageHomeDecisionFile(agentPath));
	if (decision !== undefined) {
		if (decision.defaultHome || decision.parentOwner === undefined) return true;
		if (!(yield* parentClaimHonoredSteps(decision.home))) return true;
		const { existingOwner, isSelf } = yield* parentStorageOwnerMatchesSelfSteps(decision.home, {
			path: agentPath,
			canonicalPath: decisionCanonicalPaths.get(decision),
			decisionId: decision.id,
			fresh: true,
			onlySelf: true,
		});
		return existingOwner === undefined ? !(yield* sameDirectorySteps(decision.parentOwner, agentPath)) : !isSelf;
	}
	const parent = dirname(agentPath);
	if (pathsEqual(parent, agentPath) || (yield* isDefaultStorageHomeSteps(parent, defaultHome))) return true;
	const relativeTargets = yield* configuredRelativeTargetsSteps(agentPath, rawHome, settings);
	if (yield* hasOwnStoreEntriesSteps(agentPath, parent, relativeTargets)) return true;
	const parentWorkflows = join(parent, "workflows");
	const { existingOwner, isSelf: existingOwnerIsSelf } = yield* parentStorageOwnerMatchesSelfSteps(parent, {
		path: agentPath,
		decisionId: undefined,
		fresh: true,
		onlySelf: true,
	});
	if (existingOwner !== undefined) return !existingOwnerIsSelf || !(yield* parentClaimHonoredSteps(parent));
	if (!(yield* hasParentStoreEntriesSteps(parent, agentPath, relativeTargets))) return true;
	const hostIdOwner = yield* eligibleLegacyHostOwnerSteps(parentWorkflows, rawHome);
	if (hostIdOwner !== undefined) {
		return !(yield* parentStoreClaimableSteps(parent)) || !(yield* sameDirectorySteps(hostIdOwner, agentPath));
	}
	return !(yield* canClaimParentStoreSteps(parent, agentPath, defaultAgent, rawHome));
}

const pendingStorageHomes = new Map<string, Promise<SettledStorageHome>>();

function resolveStorageHomeEntryAsync(agentDir?: string, settings?: StorageHomeSettings): Promise<SettledStorageHome> {
	const cached = resolveStorageHomeEntrySteps(agentDir, settings).next();
	if (cached.done) return Promise.resolve(cached.value);
	const rawHome = getHomeDir();
	const rawAgentDir = agentDir ?? resolveConfiguredAgentDir(rawHome);
	const key = [
		process.platform,
		rawHome,
		rawAgentDir,
		isAbsolute(rawAgentDir) ? "" : process.cwd(),
		settings === undefined ? "provisional" : "settled",
	].join("\0");
	let pending = pendingStorageHomes.get(key);
	if (pending === undefined) {
		pending = runStorageSteps(resolveStorageHomeEntrySteps(agentDir, settings)).finally(() => {
			pendingStorageHomes.delete(key);
		});
		pendingStorageHomes.set(key, pending);
	}
	return pending;
}

export function storageHomeDir(agentDir?: string, settings?: StorageHomeSettings): string {
	return runStorageStepsSync(resolveStorageHomeEntrySteps(agentDir, settings)).home;
}

export async function storageHomeDirAsync(agentDir?: string, settings?: StorageHomeSettings): Promise<string> {
	return (await resolveStorageHomeEntryAsync(agentDir, settings)).home;
}

function containsPath(directory: string, target: string): boolean {
	const inside = relative(directory, target);
	return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * The claim files of `target`: by its path, and by the file itself, so another path to the same file finds the same
 * owner. `older` are the claims an older build named by the file with its creation time in it, where this build leaves
 * that out: they are read, and never made.
 */
function* targetClaimFilesSteps(agentPath: string, home: string, target: string): StorageSteps<TargetClaims> {
	const containers = [dirname(yield* canonicalPathSteps(agentPath))];
	const decisionHome = yield* canonicalPathSteps(home);
	if (!pathsEqual(containers[0]!, decisionHome)) containers.push(decisionHome);
	const physical = yield* canonicalPathSteps(target);
	const identities = [getPathComparisonKey(physical)];
	const older: string[] = [];
	try {
		const stats = yield* io("stat", target);
		if (stats.ino !== 0n) {
			yield* io("learnCreationTime", dirname(physical));
			const generation = fileGenerationOf(stats);
			identities.push(`file:${generation}`);
			if (generation !== legacyFileGenerationOf(stats)) older.push(`file:${legacyFileGenerationOf(stats)}`);
		}
	} catch {}
	const claimFiles = (identity: string) =>
		containers.map((container) =>
			join(container, `.atomic-storage-target-${createHash("sha256").update(identity).digest("hex")}`),
		);
	return { claims: identities.flatMap(claimFiles), older: older.flatMap(claimFiles) };
}

function* preferredTargetOwnerSteps(agentPath: string, parent: string, target: string): StorageSteps<string> {
	const physical = yield* canonicalPathSteps(target);
	const defaultHome = join(getHomeDir(), CONFIG_DIR_NAME);
	const parentOwner =
		(yield* parentStorageOwnerSteps(parent)) ??
		((yield* isDefaultStorageHomeSteps(parent, defaultHome)) ? join(parent, "agent") : undefined);
	if (parentOwner !== undefined && !(yield* sameDirectorySteps(parentOwner, agentPath))) {
		if (containsPath(yield* canonicalPathSteps(parentOwner), physical)) return parentOwner;
		const decision = yield* readStorageHomeDecisionSteps(storageHomeDecisionFile(parentOwner));
		const ownerHome = decision?.defaultHome ? parent : (decision?.home ?? parent);
		if (
			containsPath(yield* canonicalPathSteps(join(ownerHome, "workflows")), physical) ||
			pathsEqual(yield* canonicalPathSteps(join(ownerHome, "storage.sqlite")), physical)
		)
			return parentOwner;
		const targets =
			decision?.targets ?? (yield* configuredRelativeTargetsSteps(parentOwner, getHomeDir(), undefined, false));
		for (const entry of targets) {
			if (pathsEqual(yield* canonicalPathSteps(resolve(ownerHome, entry)), physical)) return parentOwner;
		}
	}
	const physicalParent = yield* canonicalPathSteps(parent);
	const segment = relative(physicalParent, physical).split(sep)[0];
	if (segment !== undefined && segment !== "" && segment !== "..") {
		const sibling = join(physicalParent, segment);
		if (!(yield* sameDirectorySteps(sibling, agentPath)) && (yield* agentDirectoryPriorUseTierSteps(sibling)) === 2)
			return sibling;
	}
	return yield* canonicalPathSteps(agentPath);
}

export function storagePathBaseDir(path: string, agentDir: string, settings?: StorageHomeSettings): string {
	return runStorageStepsSync(storagePathBaseDirSteps(path, agentDir, settings));
}

export async function storagePathBaseDirAsync(
	path: string,
	agentDir: string,
	settings?: StorageHomeSettings,
): Promise<string> {
	await resolveStorageHomeEntryAsync(agentDir, settings);
	return runStorageSteps(storagePathBaseDirSteps(path, agentDir, settings));
}

export function* storagePathBaseDirSteps(
	path: string,
	agentDir: string,
	settings?: StorageHomeSettings,
): StorageSteps<string> {
	const entryFreshness = { fresh: false };
	const entry = yield* resolveStorageHomeEntrySteps(agentDir, settings, entryFreshness);
	const targetCacheKey = `${agentDir}\0${path}`;
	const cached = storageTargetDecisions.get(entry)?.get(targetCacheKey);
	if (cached !== undefined) return yield* applyStorageTargetDecisionSteps(cached, settings, entryFreshness.fresh);
	const home = entry.home;
	const target = normalizeRelativeTarget(path, getHomeDir());
	if (target === undefined) return home;
	const agentPath = normalizeAgentDirPath(agentDir);
	const ownTarget = resolve(agentPath, target);
	const rejected = entry.rejectedParentAdoption;
	if (rejected !== undefined) {
		let rejectedTarget = false;
		for (const legacy of rejected.legacyTargets) {
			if (
				pathsEqual(resolve(agentPath, legacy), ownTarget) &&
				(yield* io("exists", resolve(dirname(yield* canonicalPathSteps(agentPath)), target)))
			) {
				rejectedTarget = true;
				break;
			}
		}
		if (
			!rejectedTarget &&
			!pathsEqual(ownTarget, agentPath) &&
			containsPath(yield* canonicalPathSteps(agentPath), yield* canonicalPathSteps(ownTarget)) &&
			(yield* io("exists", ownTarget))
		)
			return yield* applyStorageTargetDecisionSteps({
				agentPath,
				target,
				decision: { home: agentPath, parentOwner: agentPath },
			});
	}
	const parent = dirname(agentPath);
	const claimDir = (yield* sameDirectorySteps(home, agentPath))
		? dirname(yield* canonicalPathSteps(agentPath))
		: yield* canonicalPathSteps(home);
	const decisionFile = yield* storageTargetDecisionFileSteps(agentPath, target);
	let decision = yield* readStorageHomeDecisionSteps(decisionFile);
	if (decision === undefined) {
		const parentCandidates = (yield* sameDirectorySteps(home, agentPath)) ? [claimDir, parent] : [home, parent];
		let base = home;
		for (const candidate of parentCandidates) {
			if (yield* io("exists", resolve(candidate, target))) {
				base = candidate;
				break;
			}
		}
		const selected = resolve(base, target);
		if (containsPath(yield* canonicalPathSteps(agentPath), yield* canonicalPathSteps(selected))) {
			decision = { home: base };
		} else {
			const reservedOwner = yield* preferredTargetOwnerSteps(agentPath, claimDir, selected);
			const parentOwner =
				(yield* sameDirectorySteps(base, claimDir)) || !(yield* sameDirectorySteps(reservedOwner, agentPath))
					? reservedOwner
					: yield* preferredTargetOwnerSteps(agentPath, base, selected);
			decision = { home: base, parentOwner };
		}
		if (entry.defaultHome && (yield* sameDirectorySteps(base, home))) decision = { ...decision, defaultHome: true };
		if (settings !== undefined && (yield* io("isDirectory", agentPath))) {
			decision = yield* settleStorageDecisionSteps(decisionFile, decision);
		}
	}
	if (entry.defaultHome) {
		const recorded = decision.defaultHome
			? undefined
			: yield* readStorageHomeDecisionSteps(storageHomeDecisionFile(agentPath));
		if (decision.defaultHome || (recorded?.defaultHome && pathsEqual(decision.home, recorded.home))) {
			const selected = resolve(home, target);
			decision = containsPath(yield* canonicalPathSteps(agentPath), yield* canonicalPathSteps(selected))
				? { home, defaultHome: true }
				: {
						home,
						defaultHome: true,
						parentOwner: yield* preferredTargetOwnerSteps(agentPath, claimDir, selected),
					};
		}
	}
	const resolved: StorageTargetDecision = {
		agentPath,
		...(entry.canonicalAgentPath === undefined ? {} : { canonicalAgentPath: entry.canonicalAgentPath }),
		target,
		decision,
		...(entry.decisionId === undefined ? {} : { decisionId: entry.decisionId }),
	};
	if (!entry.provisionalWithoutSettings && settings !== undefined && (yield* io("isDirectory", agentPath))) {
		let targets = storageTargetDecisions.get(entry);
		if (targets === undefined) {
			targets = new Map();
			storageTargetDecisions.set(entry, targets);
		}
		targets.set(targetCacheKey, resolved);
	}
	return yield* applyStorageTargetDecisionSteps(resolved, settings, entryFreshness.fresh);
}

function* defaultTargetVersionSteps({
	agentPath,
	target,
	decision,
}: StorageTargetDecision): StorageSteps<string | undefined> {
	if (!decision.defaultHome) return undefined;
	const selected = resolve(decision.home, target);
	if (!pathsEqual(dirname(selected), decision.home)) return undefined;
	try {
		const home = yield* io("stat", decision.home);
		const agent = yield* io("stat", agentPath);
		if (home.ino === 0n || agent.ino === 0n) return undefined;
		const file = yield* io("lstat", selected);
		if (file !== undefined && (file.symbolicLink || file.ino === 0n)) return undefined;
		const homeVersion = `${home.dev}:${home.ino}:${home.birthtimeNs}:${agent.dev}:${agent.ino}:${agent.birthtimeNs}`;
		return file === undefined
			? `${homeVersion}:missing`
			: `${homeVersion}:${file.dev}:${file.ino}:${file.birthtimeNs}`;
	} catch {
		return undefined;
	}
}

function* applyStorageTargetDecisionSteps(
	targetDecision: StorageTargetDecision,
	settings?: StorageHomeSettings,
	entryFresh = false,
): StorageSteps<string> {
	const { agentPath, canonicalAgentPath, target, decision, decisionId } = targetDecision;
	if (decision.parentOwner === undefined) return decision.home;
	const context: OwnerLookupContext = {
		path: agentPath,
		canonicalPath: canonicalAgentPath,
		decisionId,
		fresh: entryFresh,
		onlySelf: true,
		verifiedCache: targetDecision,
	};
	const version = yield* defaultTargetVersionSteps(targetDecision);
	const cached = defaultTargetClaims.get(targetDecision);
	const selected = resolve(decision.home, target);
	const claims =
		version !== undefined && cached?.version === version
			? cached.claims
			: yield* targetClaimFilesSteps(agentPath, decision.home, selected);
	const older = new Set(claims.older);
	for (const claim of [...claims.claims, ...claims.older]) {
		let owner = yield* readStorageOwnerSteps(claim);
		if (owner === undefined && older.has(claim)) continue;
		if (owner === undefined && settings !== undefined && (yield* io("isDirectory", agentPath))) {
			yield* io("mkdir", dirname(claim));
			yield* claimFileAtomicallySteps(
				claim,
				`${JSON.stringify(yield* storageOwnerSteps(decision.parentOwner, dirname(claim)))}\n`,
			);
			owner = yield* readStorageOwnerSteps(claim);
		}
		if (owner === undefined && (settings === undefined || !(yield* io("isDirectory", agentPath)))) {
			owner = yield* storageOwnerSteps(decision.parentOwner);
		}
		if (owner === undefined) throw new Error(`Cannot claim storage target at ${claim}`);
		const resolved = yield* resolveStorageOwnerForCallerSteps(owner, dirname(claim), target, context);
		const isSelf =
			resolved.isSelf !== undefined
				? resolved.isSelf
				: resolved.ownerPath !== undefined && (yield* sameDirectorySteps(resolved.ownerPath, agentPath));
		if (isSelf) continue;
		const fallback = resolve(agentPath, target);
		if (
			!containsPath(yield* canonicalPathSteps(agentPath), yield* canonicalPathSteps(fallback)) ||
			pathsEqual(yield* canonicalPathSteps(fallback), yield* canonicalPathSteps(selected)) ||
			(yield* isSameFileSteps(fallback, selected))
		) {
			throw new Error(`Relative storage target ${target} is owned by another agent directory`);
		}
		const marker = yield* localTargetMarkerFileSteps(agentPath, target);
		if (settings !== undefined && (yield* io("isDirectory", agentPath)) && !(yield* io("exists", marker))) {
			yield* claimFileAtomicallySteps(marker, `${JSON.stringify({ target })}\n`);
		}
		return agentPath;
	}
	if (version !== undefined && (yield* defaultTargetVersionSteps(targetDecision)) === version) {
		defaultTargetClaims.set(targetDecision, { version, claims });
	}
	return decision.home;
}

export function workflowsStorageDir(agentDir?: string, settings?: StorageHomeSettings): string {
	return runStorageStepsSync(resolveStorageHomeEntrySteps(agentDir, settings)).workflowsDir;
}

export async function workflowsStorageDirAsync(agentDir?: string, settings?: StorageHomeSettings): Promise<string> {
	return (await resolveStorageHomeEntryAsync(agentDir, settings)).workflowsDir;
}

export function defaultSessionDatabasePath(agentDir?: string, settings?: StorageHomeSettings): string {
	return runStorageStepsSync(resolveStorageHomeEntrySteps(agentDir, settings)).sessionDatabasePath;
}

export async function defaultSessionDatabasePathAsync(
	agentDir?: string,
	settings?: StorageHomeSettings,
): Promise<string> {
	return (await resolveStorageHomeEntryAsync(agentDir, settings)).sessionDatabasePath;
}

export function* defaultSessionDatabasePathSteps(
	agentDir?: string,
	settings?: StorageHomeSettings,
): StorageSteps<string> {
	return (yield* resolveStorageHomeEntrySteps(agentDir, settings)).sessionDatabasePath;
}

export function defaultSharedStoragePath(agentDir?: string, settings?: StorageHomeSettings): string {
	return runStorageStepsSync(resolveStorageHomeEntrySteps(agentDir, settings)).sharedStoragePath;
}

export async function defaultSharedStoragePathAsync(
	agentDir?: string,
	settings?: StorageHomeSettings,
): Promise<string> {
	return (await resolveStorageHomeEntryAsync(agentDir, settings)).sharedStoragePath;
}

export function* defaultSharedStoragePathSteps(
	agentDir?: string,
	settings?: StorageHomeSettings,
): StorageSteps<string> {
	return (yield* resolveStorageHomeEntrySteps(agentDir, settings)).sharedStoragePath;
}

export function takeStorageAdoptionNotice(agentDir?: string, settings?: StorageHomeSettings): string | undefined {
	return runStorageStepsSync(takeStorageAdoptionNoticeSteps(agentDir, settings));
}

export function takeStorageAdoptionNoticeAsync(
	agentDir?: string,
	settings?: StorageHomeSettings,
): Promise<string | undefined> {
	return runStorageSteps(takeStorageAdoptionNoticeSteps(agentDir, settings));
}

function* takeStorageAdoptionNoticeSteps(
	agentDir?: string,
	settings?: StorageHomeSettings,
): StorageSteps<string | undefined> {
	const rawHome = getHomeDir();
	const targetAgentDir = normalizeAgentDirPath(agentDir ?? resolveConfiguredAgentDir(rawHome));
	const entry = yield* resolveStorageHomeEntrySteps(targetAgentDir, settings);
	if (entry.adoptedClaim === undefined) return undefined;
	const noticeFile = `${entry.adoptedClaim}${ADOPTION_NOTICE_SUFFIX}`;
	if (
		(yield* io("exists", noticeFile)) ||
		(yield* io("exists", join(entry.workflowsDir, `${ADOPTION_CLAIM_FILE}${ADOPTION_NOTICE_SUFFIX}`)))
	)
		return undefined;
	if (!(yield* claimFileAtomicallySteps(noticeFile, `${resolve(targetAgentDir)}\n`))) return undefined;
	return `Adopted existing storage at ${entry.workflowsDir} for agent directory ${resolve(targetAgentDir)}. Sibling agent directories use their own <agentDir>/workflows store.`;
}

export function resetStorageHomeCacheForTests(): void {
	fastStorageHomes.clear();
	settledStorageHomes.clear();
	storageTargetDecisions = new WeakMap();
	defaultTargetClaims = new WeakMap();
	priorUseSnapshots.clear();
	ownerScanOutcomes.clear();
	reportedStorageLookups.clear();
	lastStorageHome = undefined;
}
