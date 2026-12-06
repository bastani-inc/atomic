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

import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { snapshotStorageError } from "../snapshot-storage/index.js";
import { resolveEffectiveSnapshotConfig } from "./capture.js";
import {
	changedBetween,
	inPlaceFilesSupported,
	type KeepCheck,
	keepChangedSince,
	makeTreeMatch,
	readTreeStamps,
	type TreeStamps,
	treeDifferences,
} from "./files-in-place.js";
import { attachImageReadOnly, commandInFolder, quoteShellWord } from "./image-platform.js";
import {
	clearRestoreFilesMarker,
	readChainMarker,
	readRestoreFilesMarker,
	resolveWorktreeStateDir,
	type WorktreeRestoreFilesMarker,
	writeRestoreFilesMarker,
} from "./markers.js";
import { ensurePrivateStateFolder } from "./private-state.js";
import { stageGenerationImage } from "./restore.js";
import { SnapshotError, type SnapshotSdkOptions, toSnapshotError } from "./types.js";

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
	 * again while or after they were restored (a program still running in the worktree); `differences` names them.
	 * `already-current`: the worktree already held that version's files, so nothing changed.
	 */
	readonly status: "restored" | "restored-with-differences" | "already-current";
	/** The version whose files were restored. */
	readonly generation: number;
	/** The version saved from the files the worktree held before. Restore it to undo. */
	readonly previousGeneration: number;
	/** The version saved from the result, when one was saved. */
	readonly savedGeneration?: number;
	/** Paths (relative, with `/`) that don't match the restored version, at most 50. */
	readonly differences: readonly string[];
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
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd);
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

const SYSTEM_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: "macOS", win32: "Windows" };

/**
 * Restoring in place changes every file through a handle on its folder, so a folder swapped for a link can't lead a
 * write outside the worktree; Atomic has those handle operations only on Linux so far.
 */
function assertInPlaceRestoreAvailable(cwd: string, generation: number): void {
	if (inPlaceFilesSupported()) return;
	const rollback = commandInFolder(
		dirname(cwd),
		`atomic snapshots rollback --generation ${generation} --worktree ${quoteShellWord(cwd)}`,
	);
	throw new SnapshotError({
		code: "os-mismatch",
		message: `Restoring files while the worktree stays open isn't available on ${SYSTEM_NAMES[process.platform] ?? process.platform} yet, so nothing changed. To make the worktree hold version ${generation}'s files, quit Atomic (it saves your current files first), then run \`${rollback}\`.`,
		retryable: false,
	});
}

/** Makes the mounted worktree at `cwd` hold `generation`'s files, through a private read-only copy. */
async function syncFromGeneration(options: {
	readonly cwd: string;
	readonly config: Awaited<ReturnType<typeof resolveWorktree>>["config"];
	readonly chain: string;
	readonly generation: number;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
	readonly onProgress?: (progress: RestoreFilesProgress) => void;
	/** Runs once the earlier version is attached, right before the first file changes. */
	readonly beforeFirstChange?: () => Promise<void>;
	/** Paths changed after the last save, which are left as they are (see `keepChangedSince`). */
	readonly keep?: KeepCheck;
}): Promise<{ readonly differences: string[]; readonly stampsAtCheck: TreeStamps }> {
	await ensurePrivateStateFolder(options.config.imageDir);
	const stagingDir = await mkdtemp(join(options.config.imageDir, ".atomic-restore-files-"));
	await chmod(stagingDir, 0o700).catch(() => {});
	let keepStaging = false;
	try {
		options.onProgress?.({ phase: "downloading" });
		const staged = await stageGenerationImage({
			config: options.config,
			chain: options.chain,
			generation: options.generation,
			stagingDir,
			env: options.env,
			signal: options.signal,
		});
		const readOnlyFolder = join(stagingDir, "files");
		await mkdir(readOnlyFolder, { mode: 0o700 });
		const detach = await attachImageReadOnly(staged.imagePath, staged.format, readOnlyFolder, options.signal);
		let differences: string[] = [];
		let stampsAtCheck: TreeStamps = new Map();
		let failure: unknown;
		try {
			await options.beforeFirstChange?.();
			options.onProgress?.({ phase: "restoring-files", entriesDone: 0 });
			const synced = await makeTreeMatch(readOnlyFolder, options.cwd, {
				signal: options.signal,
				keep: options.keep,
				onProgress: (entriesDone) => options.onProgress?.({ phase: "restoring-files", entriesDone }),
			});
			options.onProgress?.({ phase: "checking" });
			// Recorded before the comparison: a change between the two is caught by comparing this with the recording
			// after the final save.
			stampsAtCheck = await readTreeStamps(options.cwd, { signal: options.signal });
			const unequal = await treeDifferences(readOnlyFolder, options.cwd, {
				signal: options.signal,
				confirmed: synced.confirmed,
			});
			differences = [...new Set([...synced.kept, ...unequal])].sort();
		} catch (error) {
			failure = error;
		}
		try {
			await detach();
		} catch (error) {
			// The copy stays attached at its private folder; keep the folder so nothing is removed from under it.
			keepStaging = true;
			failure ??= error;
		}
		if (failure !== undefined) throw failure;
		return { differences, stampsAtCheck };
	} finally {
		if (!keepStaging) await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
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
 * Checks that the worktree can be restored in place and saves its current files first (refusing when that save
 * fails), without changing a file. A caller that moves the conversation does so between this and `finish`, so the
 * saved current files belong to where the conversation was.
 */
export async function beginRestoreFiles(options: RestoreFilesOptions): Promise<PendingRestoreFiles> {
	const started = performance.now();
	assertInPlaceRestoreAvailable(resolve(options.cwd), options.generation);
	const { cwd, config, stateDir, chain } = await resolveWorktree(options);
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
					ms: Math.round(performance.now() - started),
				};
			}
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
				chain,
				generation: options.generation,
				env: options.env,
				signal,
				onProgress,
				beforeFirstChange: async () => {
					await writeRestoreFilesMarker(stateDir, marker);
					changedFiles = true;
				},
				keep: keepChangedSince(saved),
			});
			onProgress?.({ phase: "saving-result" });
			const savedGeneration = await (finishOptions.saveResult ?? options.saveResult)();
			// Anything that changed between the comparison and the end of the save may be in the saved version.
			const afterResult = await readTreeStamps(cwd, { signal });
			const differences = [
				...new Set([...synced.differences, ...changedBetween(synced.stampsAtCheck, afterResult)]),
			].sort();
			await clearRestoreFilesMarker(stateDir);
			return {
				status: differences.length === 0 ? "restored" : "restored-with-differences",
				generation: options.generation,
				previousGeneration,
				...(savedGeneration !== undefined ? { savedGeneration } : {}),
				differences: differences.slice(0, MAX_REPORTED_DIFFERENCES),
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
	return (await resolveWorktreeStateDir(config.imageDir, resolve(options.cwd))).stateDir;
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

/** Forgets a restore that stopped part way, once the worktree's files came back whole from a saved version. */
export async function forgetInterruptedRestoreFiles(options: WorktreeLookup): Promise<void> {
	await clearRestoreFilesMarker(await worktreeStateDir(options));
}
