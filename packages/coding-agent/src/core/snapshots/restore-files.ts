/**
 * Restores an earlier version's files into a worktree that stays mounted (a session's own folder), in place:
 *
 * 1. The caller saves the current files first, so they are a version too; a failed save refuses the restore.
 * 2. The earlier version is downloaded, checked and attached read-only in a private folder.
 * 3. A marker records the target and the version saved in step 1.
 * 4. The worktree's files are made to match it, and the result is compared with it again.
 * 5. The caller saves the result, then the marker is removed.
 *
 * A marker found at the next start means step 4 stopped part way. Nothing finishes it unattended: the session that
 * opens there says so, and restoring again (which saves the files as they are first) finishes it.
 */

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { snapshotStorageError } from "../snapshot-storage/index.js";
import { resolveEffectiveSnapshotConfig } from "./capture.js";
import {
	changedBetween,
	type KeepCheck,
	keepChangedSince,
	makeTreeMatch,
	readTreeStamps,
	type TreeStamps,
	treeDifferences,
} from "./files-in-place.js";
import {
	assertUnmountedFolder,
	attachImageReadOnly,
	attachPrivateLinuxCopyReadOnly,
	commandInFolder,
	detachCopyCommand,
	detachLeftoverReadOnlyCopy,
	imageExtensionForFormat,
	imageMayBeAttached,
	inspectCopyCommand,
	LeftoverCopyRefusal,
	platformImageFormat,
	programsUsingWorktree,
} from "./image-platform.js";
import {
	clearRestoreFilesMarker,
	isProcessAlive,
	readChainMarker,
	readRestoreFilesMarker,
	resolveWorktreeStateDir,
	tempOwnerName,
	tempOwnerTag,
	type WorktreeRestoreFilesMarker,
	writeRestoreFilesMarker,
} from "./markers.js";
import { assertGenerationStored, stageGenerationImage } from "./restore.js";
import { SnapshotError, type SnapshotSdkOptions, toSnapshotError, type WorktreeImageFormat } from "./types.js";

/** A step of `restoreFilesInPlace`, in the order they run. */
export type RestoreFilesPhase = "saving-current" | "downloading" | "restoring-files" | "checking" | "saving-result";

export interface RestoreFilesProgress {
	readonly phase: RestoreFilesPhase;
	/** Files, folders and links handled so far while restoring files. */
	readonly entriesDone?: number;
}

/** The outcome of restoring an earlier version's files in place. */
export interface RestoreFilesReport {
	/**
	 * `restored`: the worktree holds exactly the earlier version's files. `restored-with-differences`: some paths changed
	 * again while or after they were restored, or programs started using the worktree meanwhile; `differences` and
	 * `programs` name them. `already-current`: the worktree already held that version's files, so nothing changed.
	 */
	readonly status: "restored" | "restored-with-differences" | "already-current";
	/** The version whose files were restored. */
	readonly generation: number;
	/** The version saved from the files the worktree held before. Restore it to undo. */
	readonly previousGeneration: number;
	/** The version saved from the result, when one was saved. */
	readonly savedGeneration?: number;
	/**
	 * Paths (relative, with `/`) that don't match the restored version, at most 50, as the last comparison (right after
	 * the result was saved) found them. A change made after that isn't in it.
	 */
	readonly differences: readonly string[];
	/**
	 * A folder at the top of the worktree (relative, with `/`) where Atomic kept files it replaced instead of deleting
	 * them, under `kept/` and their own paths: all of them when programs started using the worktree meanwhile, and any
	 * a program wrote to while it was being replaced. Delete it once nothing needs them.
	 */
	readonly keptIn?: string;
	/**
	 * Programs that started using the worktree while its files were restored, as `name (pid N)`, as found once the files
	 * were restored and compared. What they write may not match the restored version, so the status is
	 * `restored-with-differences` when there are any.
	 */
	readonly programs: readonly string[];
	readonly ms: number;
}

/** What the in-place restore needs from the session that runs it. */
export interface RestoreFilesOptions {
	/** The mounted worktree folder. */
	readonly cwd: string;
	/** The version whose files to restore. */
	readonly generation: number;
	readonly snapshots?: SnapshotSdkOptions;
	/** Settings an RPC client set for this session, which take precedence over `snapshots`. */
	readonly rpc?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: RestoreFilesProgress) => void;
	/** Saves the worktree's current files and returns their version; throws when it can't, which refuses the restore. */
	readonly saveCurrent: () => Promise<number>;
	/** Saves the restored files and returns their version. */
	readonly saveResult: () => Promise<number | undefined>;
}

const MAX_REPORTED_DIFFERENCES = 50;

async function resolveWorktree(options: {
	readonly cwd: string;
	readonly snapshots?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
}) {
	const cwd = resolve(options.cwd);
	const config = await resolveEffectiveSnapshotConfig({
		cwd,
		agentDir: options.agentDir,
		env: options.env,
		sdk: options.snapshots,
		rpc: options.rpc,
		requireStorageWhenEnabled: false,
	});
	if (!config.active) throw toSnapshotError(snapshotStorageError(config));
	if (
		options.snapshots?.mountController !== undefined ||
		options.rpc?.mountController !== undefined ||
		config.mountHelper
	) {
		throw new SnapshotError({
			code: "privileges",
			message:
				"Restoring an earlier version's files in place needs Atomic to attach that version read-only itself, and this worktree is mounted by the host's mount helper or controller. Restore it from the host instead.",
			retryable: false,
		});
	}
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd, config);
	const marker = await readChainMarker(stateDir);
	if (marker === undefined) {
		throw new SnapshotError({
			code: "not-mounted",
			message: `"${cwd}" isn't a snapshot worktree, so it has no saved versions to restore.`,
			retryable: false,
		});
	}
	return { cwd, config, stateDir, chain: marker.chain };
}

const STAGING_PREFIX = ".atomic-restore-files-";
/** The two versions a restore attaches read-only: the one it restores, and the one its first save made. */
const STAGED_COPIES = ["target", "saved"] as const;
/**
 * The name a staged copy is given when playing back its VHDX log may have left it attached. The refusal names that
 * path for the person to detach and delete, so the folder that holds it stays.
 */
const KEPT_STAGE_PREFIX = ".atomic-kept-stage-";

/**
 * Refuses while programs other than this session use the worktree: what they write while files change could be
 * replaced. Names them and the two ways out.
 */
async function assertWorktreeToItself(cwd: string, chain: string, generation: number): Promise<void> {
	const programs = await programsUsingWorktree(cwd);
	if (programs.length === 0) return;
	const fork = commandInFolder(
		dirname(cwd),
		`atomic snapshots fork --from-chain ${chain} --generation ${generation} --into <empty-folder>`,
	);
	throw new SnapshotError({
		code: "busy",
		message: `Restoring files needs the worktree to itself, and these programs use it: ${programs.join(", ")}. Stop them (or leave the worktree in other shells), then restore again; or put version ${generation}'s files in a new folder instead with \`${fork}\`.`,
		retryable: true,
	});
}

/** Written beside each read-only copy before it is attached, so a later start knows exactly what to detach. */
const COPY_RECORD = "copy.json";

interface CopyRecord {
	readonly version: 1;
	readonly format: WorktreeImageFormat;
	readonly imagePath: string;
	readonly folder: string;
}

/** A read-only copy a restore of files left attached in the worktree's state folder when its process ended. */
export interface LeftoverRestoreCopy {
	/** Where it was attached. */
	readonly folder: string;
	/** True when Atomic detached it. */
	readonly detached: boolean;
	/** When it is still attached: why, and the command that detaches it. */
	readonly problem?: string;
}

async function readCopyRecord(copyDir: string): Promise<CopyRecord | undefined> {
	const record = await readFile(join(copyDir, COPY_RECORD), "utf8")
		.then((text) => JSON.parse(text) as Partial<CopyRecord>)
		.catch(() => undefined);
	// A record names only what it was written beside; anything else is not this restore's.
	if (
		record?.version !== 1 ||
		typeof record.imagePath !== "string" ||
		dirname(record.imagePath) !== copyDir ||
		record.folder !== join(copyDir, "files") ||
		(record.format !== "xfs-raw" && record.format !== "apfs-sparseimage" && record.format !== "vhdx-ntfs")
	) {
		return undefined;
	}
	return record as CopyRecord;
}

/**
 * Detaches the read-only copies a restore left attached in the worktree's state folder when its process ended before
 * it could (the copy records written beside them name them), and removes their folders. Only folders named by a
 * process of this machine that no longer runs are touched; a copy that can't be detached safely stays, with its
 * folder, and comes back with the reason and the command that detaches it.
 */
async function detachLeftoverStaging(stateDir: string): Promise<LeftoverRestoreCopy[]> {
	const tag = await tempOwnerTag();
	const leftovers: LeftoverRestoreCopy[] = [];
	for (const name of await readdir(stateDir).catch(() => [] as string[])) {
		const owner = name.startsWith(STAGING_PREFIX)
			? /^(\d+)-([0-9a-f]{8})-/u.exec(name.slice(STAGING_PREFIX.length))
			: null;
		if (owner === null || owner[2] !== tag || isProcessAlive(Number(owner[1]))) continue;
		const staging = join(stateDir, name);
		let allGone = true;
		for (const copy of STAGED_COPIES) {
			const copyDir = join(staging, copy);
			const folder = join(copyDir, "files");
			const record = await readCopyRecord(copyDir);
			const format = record?.format ?? platformImageFormat();
			const imagePath = record?.imagePath ?? join(copyDir, `generation${imageExtensionForFormat(format)}`);
			try {
				const detached = await detachLeftoverReadOnlyCopy(folder, imagePath, format);
				// Whatever a lookup of attached images said, the tree goes only while nothing is mounted at the folder.
				await assertUnmountedFolder(folder);
				if (detached) leftovers.push({ folder, detached: true });
			} catch (error) {
				allGone = false;
				// Only the restore's own copy, identified as such, is to be detached by hand; anything else is to be looked at.
				const advice =
					error instanceof LeftoverCopyRefusal && error.detachable
						? `To detach it, run \`${detachCopyCommand(folder, imagePath)}\`. Leave the folder in place: the next session here, or \`atomic snapshots status\`, checks it again and removes it only when that is safe.`
						: `To see what is attached there, run \`${inspectCopyCommand(folder, imagePath)}\`.`;
				leftovers.push({
					folder,
					detached: false,
					problem: `${error instanceof Error ? error.message : String(error)} ${advice}`,
				});
			}
		}
		// Never remove a folder tree with a copy still mounted in it.
		if (allGone && !(await mayHoldMount(staging))) await rm(staging, { recursive: true, force: true });
	}
	return leftovers;
}

interface SyncResult {
	readonly differences: string[];
	readonly programs: string[];
	readonly keptIn: string | undefined;
	readonly savedGeneration: number | undefined;
}

/**
 * Whether anything may still be attached in `stagingDir`: a copy's folder is on another device than the folder holding
 * it, a copy's image is attached as an image whatever its folder shows (`imageMayBeAttached`: an attach that failed
 * part way can leave it so), a copy folder holds a kept staged copy (`KEPT_STAGE_PREFIX`), or that can't be checked. A copy whose attach or detach failed part way can still be
 * attached without a detacher for it, so the staging folder is removed only once this says no.
 */
async function mayHoldMount(stagingDir: string): Promise<boolean> {
	for (const copy of STAGED_COPIES) {
		const copyDir = join(stagingDir, copy);
		const [folder, parent] = await Promise.all([
			stat(join(copyDir, "files")).catch((error: NodeJS.ErrnoException) =>
				error.code === "ENOENT" ? null : undefined,
			),
			stat(copyDir).catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : undefined)),
		]);
		if (folder === undefined || parent === undefined) return true;
		if (folder !== null && parent !== null && folder.dev !== parent.dev) return true;
		const names = await readdir(copyDir).catch((error: NodeJS.ErrnoException) =>
			error.code === "ENOENT" ? [] : undefined,
		);
		if (names === undefined) return true;
		for (const name of names) {
			// A copy kept under its own name because it may still be attached stays where its refusal says it is.
			if (name.startsWith(KEPT_STAGE_PREFIX)) return true;
			if (/^generation\.(?!bdiff$)[^.]+$/u.test(name) && (await imageMayBeAttached(join(copyDir, name))))
				return true;
		}
	}
	return false;
}

/** Detaches every copy, each whatever happens to the others; returns the first failure. */
async function detachEach(detachers: ReadonlyArray<() => Promise<void>>): Promise<unknown> {
	let failure: unknown;
	for (const detachOne of detachers) {
		try {
			await detachOne();
		} catch (error) {
			failure ??= error;
		}
	}
	return failure;
}

/** Makes the mounted worktree at `cwd` hold `generation`'s files, through a private read-only copy. */
async function syncFromGeneration(options: {
	readonly cwd: string;
	readonly config: Awaited<ReturnType<typeof resolveWorktree>>["config"];
	readonly stateDir: string;
	readonly chain: string;
	readonly generation: number;
	/** The version the first save made: a path is replaced only while it still holds what that save holds. */
	readonly savedGeneration: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: RestoreFilesProgress) => void;
	/** Runs once the earlier version is attached, right before the first file changes. */
	readonly beforeFirstChange?: () => Promise<void>;
	/** Paths changed after the last save, which are left as they are (see `keepChangedSince`). */
	readonly keep?: KeepCheck;
	/** Saves the result and returns its version. */
	readonly saveResult: () => Promise<number | undefined>;
}): Promise<SyncResult> {
	await detachLeftoverStaging(options.stateDir);
	const stagingDir = await mkdtemp(join(options.stateDir, `${STAGING_PREFIX}${await tempOwnerName()}-`));
	await chmod(stagingDir, 0o700).catch(() => {});
	let keepStaging = false;
	const detachers: Array<() => Promise<void>> = [];
	try {
		options.onProgress?.({ phase: "downloading" });
		const attachCopy = async (copy: (typeof STAGED_COPIES)[number], generation: number): Promise<string> => {
			const copyDir = join(stagingDir, copy);
			await mkdir(copyDir, { mode: 0o700 });
			const staged = await stageGenerationImage({
				config: options.config,
				chain: options.chain,
				generation,
				stagingDir: copyDir,
				env: options.env,
				signal: options.signal,
			});
			const folder = join(copyDir, "files");
			await mkdir(folder, { mode: 0o700 });
			const record: CopyRecord = { version: 1, format: staged.format, imagePath: staged.imagePath, folder };
			await writeFile(join(copyDir, COPY_RECORD), JSON.stringify(record), { mode: 0o600 });
			// On Linux the staged image is this restore's own copy, which a save's freeze can leave with a log to replay: it
			// is attached read-write first, so XFS replays that log, then made read-only.
			detachers.push(
				staged.format === "xfs-raw" && process.platform === "linux"
					? await attachPrivateLinuxCopyReadOnly(staged.imagePath, folder, options.signal)
					: (await attachImageReadOnly(staged.imagePath, staged.format, folder, options.signal)).detach,
			);
			return folder;
		};
		const readOnlyFolder = await attachCopy("target", options.generation);
		const savedFolder = await attachCopy("saved", options.savedGeneration);
		let result: SyncResult = { differences: [], programs: [], keptIn: undefined, savedGeneration: undefined };
		let failure: unknown;
		try {
			await options.beforeFirstChange?.();
			options.onProgress?.({ phase: "restoring-files", entriesDone: 0 });
			let unequal: string[] = [];
			let programs: string[] = [];
			let stampsAtCheck: TreeStamps = new Map();
			const synced = await makeTreeMatch(readOnlyFolder, options.cwd, {
				signal: options.signal,
				keep: options.keep,
				saved: savedFolder,
				onProgress: (entriesDone) => options.onProgress?.({ phase: "restoring-files", entriesDone }),
				// Runs while the entries moved out of the way are still kept: a program that wrote one through a handle it
				// had open is either still running now, or done writing before they are compared again.
				check: async (privateFolder) => {
					options.onProgress?.({ phase: "checking" });
					// Recorded before the comparison: a change between the two is caught by comparing this with the
					// recording after the final save.
					stampsAtCheck = await readTreeStamps(options.cwd, { signal: options.signal, skipTop: privateFolder });
					unequal = await treeDifferences(readOnlyFolder, options.cwd, {
						signal: options.signal,
						skipTop: privateFolder,
					});
					// On Windows the programs holding a moved file are found by asking about those files.
					const moved =
						process.platform === "win32"
							? (await readdir(join(options.cwd, privateFolder)).catch(() => [] as string[])).map((name) =>
									join(options.cwd, privateFolder, name),
								)
							: [];
					programs = await programsUsingWorktree(options.cwd, moved);
					return programs.length === 0;
				},
			});
			options.onProgress?.({ phase: "saving-result" });
			const savedGeneration = await options.saveResult();
			// What the result's save holds: the files compared again after it, byte for byte, and anything whose stamp
			// moved since the first comparison (it may be in the saved version but changed back since).
			const afterSave = await treeDifferences(readOnlyFolder, options.cwd, { signal: options.signal });
			const movedSince = changedBetween(
				stampsAtCheck,
				await readTreeStamps(options.cwd, { signal: options.signal }),
			);
			// The folder of kept files isn't a difference of its own: `keptIn` names it.
			const ownFolder = (path: string) =>
				synced.keptIn !== undefined && (path === synced.keptIn || path.startsWith(`${synced.keptIn}/`));
			result = {
				differences: [...new Set([...synced.kept, ...unequal, ...afterSave, ...movedSince])]
					.filter((path) => !ownFolder(path))
					.sort(),
				programs,
				keptIn: synced.keptIn,
				savedGeneration,
			};
		} catch (error) {
			failure = error;
		}
		// A copy that stays attached keeps its private folder, so nothing is removed from under it; a later restore in
		// this worktree removes it once this process has ended. The files are restored either way.
		if ((await detachEach(detachers.splice(0))) !== undefined) keepStaging = true;
		if (failure !== undefined) throw failure;
		return result;
	} catch (error) {
		// A copy attached before a later step failed: detach it before its folder goes.
		if ((await detachEach(detachers.splice(0))) !== undefined) keepStaging = true;
		throw error;
	} finally {
		// Never remove a folder tree with a copy still mounted in it: the next restore here removes it once it is detached.
		// Nor one that holds a kept copy, whose path a refusal gave.
		if (!keepStaging && !(await mayHoldMount(stagingDir))) {
			await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

/** A restore whose current files are already saved as a version; `finish` changes the files. */
export interface PendingRestoreFiles {
	/** The version saved from the files the worktree holds now. */
	readonly previousGeneration: number;
	/**
	 * True once `finish` started changing files: after a failure from then on, some files are from the restored version
	 * and some from before, and the next session that opens in the worktree says so.
	 */
	readonly changedFiles: boolean;
	finish(options?: {
		readonly signal?: AbortSignal;
		readonly onProgress?: (progress: RestoreFilesProgress) => void;
		/** Saves the restored files and returns their version (the session that now owns the conversation). */
		readonly saveResult?: () => Promise<number | undefined>;
	}): Promise<RestoreFilesReport>;
}

/**
 * How a refusal names the `generation` it was given: a number, string, boolean, `null` or `undefined` as written, and
 * any other value (a BigInt, a symbol, an object that may refer to itself) by its type only, since turning those into
 * text can throw.
 */
function describeGivenGeneration(generation: unknown): string {
	if (typeof generation === "string") return JSON.stringify(generation);
	if (typeof generation === "number" || typeof generation === "boolean" || generation == null)
		return String(generation);
	return `a value of type ${typeof generation}`;
}

/**
 * Checks that the worktree can be restored in place and saves its current files first (refusing when that save
 * fails), without changing a file. A caller that moves the conversation does so between this and `finish`, so the
 * saved current files belong to where the conversation was.
 */
export async function beginRestoreFiles(options: RestoreFilesOptions): Promise<PendingRestoreFiles> {
	const started = performance.now();
	// A generation that can't be one, or one storage doesn't hold, is refused before anything is saved.
	const generation: unknown = options.generation;
	if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: `Restoring files needs \`generation\`, a whole number of 1 or more naming a saved version, not ${describeGivenGeneration(generation)}.`,
			retryable: false,
		});
	}
	const { cwd, config, stateDir, chain } = await resolveWorktree(options);
	await assertGenerationStored({
		config,
		chain,
		generation: options.generation,
		env: options.env,
		signal: options.signal,
	});
	options.onProgress?.({ phase: "saving-current" });
	const beforeSave = await readTreeStamps(cwd, { signal: options.signal });
	const previousGeneration = await options.saveCurrent();
	const afterSave = await readTreeStamps(cwd, { signal: options.signal });
	// What the save holds: entries that changed while it ran may or may not be in it, so they count as changed since.
	const saved = new Map(afterSave);
	for (const path of changedBetween(beforeSave, afterSave)) saved.set(path, "changed-while-saving");
	let changedFiles = false;
	return {
		previousGeneration,
		get changedFiles() {
			return changedFiles;
		},
		finish: async (finishOptions = {}) => {
			const signal = finishOptions.signal ?? options.signal;
			const onProgress = finishOptions.onProgress ?? options.onProgress;
			if (previousGeneration === options.generation) {
				return {
					status: "already-current",
					generation: options.generation,
					previousGeneration,
					differences: [],
					programs: [],
					ms: Math.round(performance.now() - started),
				};
			}
			// The version asked for comes first: a refusal names it in the command it suggests.
			await assertGenerationStored({ config, chain, generation: options.generation, env: options.env, signal });
			await assertWorktreeToItself(cwd, chain, options.generation);
			const marker: WorktreeRestoreFilesMarker = {
				version: 1,
				chain,
				targetGeneration: options.generation,
				previousGeneration,
				startedAt: new Date().toISOString(),
			};
			const synced = await syncFromGeneration({
				cwd,
				config,
				stateDir,
				chain,
				generation: options.generation,
				savedGeneration: previousGeneration,
				env: options.env,
				signal,
				onProgress,
				beforeFirstChange: async () => {
					// Again right before the first change: the download may have taken a while.
					await assertWorktreeToItself(cwd, chain, options.generation);
					await writeRestoreFilesMarker(stateDir, marker);
					changedFiles = true;
				},
				keep: keepChangedSince(saved),
				saveResult: finishOptions.saveResult ?? options.saveResult,
			});
			const { differences, savedGeneration } = synced;
			const clean = differences.length === 0 && synced.programs.length === 0 && synced.keptIn === undefined;
			await clearRestoreFilesMarker(stateDir);
			return {
				status: clean ? "restored" : "restored-with-differences",
				generation: options.generation,
				previousGeneration,
				...(savedGeneration !== undefined ? { savedGeneration } : {}),
				differences: differences.slice(0, MAX_REPORTED_DIFFERENCES),
				programs: synced.programs,
				...(synced.keptIn !== undefined ? { keptIn: synced.keptIn } : {}),
				ms: Math.round(performance.now() - started),
			};
		},
	};
}

/** Saves the worktree's current files, then makes it hold `generation`'s files in place and saves the result. */
export async function restoreFilesInPlace(options: RestoreFilesOptions): Promise<RestoreFilesReport> {
	return await (await beginRestoreFiles(options)).finish();
}

interface WorktreeLookup {
	readonly cwd: string;
	readonly snapshots?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
}

async function worktreeStateDir(options: WorktreeLookup): Promise<string> {
	const config = await resolveEffectiveSnapshotConfig({
		cwd: resolve(options.cwd),
		agentDir: options.agentDir,
		env: options.env,
		sdk: options.snapshots,
		rpc: options.rpc,
		requireStorageWhenEnabled: false,
	});
	return (await resolveWorktreeStateDir(config.imageDir, resolve(options.cwd), config)).stateDir;
}

/**
 * The restore that stopped part way in the worktree at `cwd` (its files are partly from the restored version and
 * partly from before), or `undefined` when none did. Nothing here changes a file.
 */
export async function interruptedRestoreFiles(
	options: WorktreeLookup,
): Promise<WorktreeRestoreFilesMarker | undefined> {
	const stateDir = await worktreeStateDir(options);
	const [marker, chainMarker] = await Promise.all([readRestoreFilesMarker(stateDir), readChainMarker(stateDir)]);
	return marker !== undefined && marker.chain === chainMarker?.chain ? marker : undefined;
}

/**
 * Detaches the read-only copies restores left attached in the worktree at `cwd` when their process ended, and removes
 * their folders; see `LeftoverRestoreCopy`. A session does this when it opens there, and so does `atomic snapshots
 * status`.
 */
export async function detachLeftoverRestoreCopies(options: WorktreeLookup): Promise<LeftoverRestoreCopy[]> {
	return await detachLeftoverStaging(await worktreeStateDir(options));
}

/** Forgets a restore that stopped part way, once the worktree's files came back whole from a saved version. */
export async function forgetInterruptedRestoreFiles(options: WorktreeLookup): Promise<void> {
	await clearRestoreFilesMarker(await worktreeStateDir(options));
}
