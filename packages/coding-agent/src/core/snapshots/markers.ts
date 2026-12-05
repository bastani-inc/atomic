/**
 * Worktree-image local markers & mountpoint registry stored outside the mounted worktree under
 * `<imageDir>` (`SingleWriterChain` + `NeverSavedFromTornRestore`):
 * - `<imageDir>/mounts.json`: maps normalized `mountPoint` paths to `<worktreeId>` directories.
 * - `<imageDir>/<worktreeId>/chain.json`: records chain id, fencing generation, snapshotId,
 *   manifestSha256, base identity, image path, and format for THIS worktree.
 * - `<imageDir>/<worktreeId>/restore.json`: written before wake replaces the worktree image and
 *   removed only after mount succeeds (`NeverSavedFromTornRestore`).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { BlockdiffActiveEngine, WorktreeImageFormat } from "./types.js";

export const CHAIN_MARKER_FILENAME = "chain.json";
export const RESTORE_MARKER_FILENAME = "restore.json";
export const MOUNTS_INDEX_FILENAME = "mounts.json";

export interface WorktreeChainMarker {
	readonly version: 2;
	readonly worktreeId: string;
	readonly chain: string;
	readonly storageUrl?: string;
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestSha256: string;
	readonly baseId: string;
	readonly baseRawSha256: string;
	readonly imagePath: string;
	readonly mountPoint: string;
	readonly imageFormat: WorktreeImageFormat;
	readonly imageBytes: number;
	readonly engine?: BlockdiffActiveEngine;
	readonly lastRawBdiffSha256?: string;
	readonly updatedAt: string;
}

export interface WorktreeRestoreMarker {
	readonly version: 2;
	readonly chain: string;
	readonly snapshotId: string;
	readonly generation: number;
	readonly startedAt: string;
}

interface MountsIndexFile {
	readonly version: 1;
	readonly byMountPoint: Record<string, string>;
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tmp = join(dirname(filePath), `.atomic-marker-${process.pid}-${randomUUID()}.tmp`);
	const bytes = new TextEncoder().encode(`${JSON.stringify(payload, null, 2)}\n`);
	const handle = await open(tmp, "wx", 0o600);
	try {
		await handle.writeFile(bytes);
		await handle.sync();
	} catch (error) {
		await handle.close().catch(() => {});
		await unlink(tmp).catch(() => {});
		throw error;
	}
	await handle.close();
	await rename(tmp, filePath);
}

/** Stable directory identifier derived from a normalized mountPoint path. */
export function worktreeIdForMountPoint(mountPoint: string): string {
	return `wt-${createHash("sha256").update(resolve(mountPoint)).digest("hex").slice(0, 24)}`;
}

export function worktreeStateDir(imageDir: string, worktreeId: string): string {
	return join(imageDir, worktreeId);
}

export function chainMarkerPath(stateDir: string): string {
	return join(stateDir, CHAIN_MARKER_FILENAME);
}

export function restoreMarkerPath(stateDir: string): string {
	return join(stateDir, RESTORE_MARKER_FILENAME);
}

export async function readMountsIndex(imageDir: string): Promise<Record<string, string>> {
	try {
		const raw = await readFile(join(imageDir, MOUNTS_INDEX_FILENAME), "utf8");
		const parsed = JSON.parse(raw) as Partial<MountsIndexFile>;
		if (parsed.version === 1 && parsed.byMountPoint && typeof parsed.byMountPoint === "object") {
			return { ...parsed.byMountPoint };
		}
	} catch {
		// Index absent or corrupt.
	}
	return {};
}

export async function registerMountBinding(imageDir: string, mountPoint: string, worktreeId: string): Promise<void> {
	const index = await readMountsIndex(imageDir);
	const key = resolve(mountPoint);
	if (index[key] === worktreeId) return;
	index[key] = worktreeId;
	await writeJsonAtomic(join(imageDir, MOUNTS_INDEX_FILENAME), { version: 1, byMountPoint: index });
}

export async function resolveWorktreeStateDir(
	imageDir: string,
	mountPoint: string,
): Promise<{
	readonly worktreeId: string;
	readonly stateDir: string;
}> {
	const index = await readMountsIndex(imageDir);
	const key = resolve(mountPoint);
	const existing = index[key];
	const worktreeId = existing || worktreeIdForMountPoint(key);
	return { worktreeId, stateDir: worktreeStateDir(imageDir, worktreeId) };
}

export async function readChainMarker(stateDir: string): Promise<WorktreeChainMarker | undefined> {
	try {
		const raw = await readFile(chainMarkerPath(stateDir), "utf8");
		const parsed = JSON.parse(raw) as Partial<WorktreeChainMarker>;
		if (
			parsed.version === 2 &&
			typeof parsed.chain === "string" &&
			typeof parsed.generation === "number" &&
			Number.isSafeInteger(parsed.generation) &&
			parsed.generation >= 0 &&
			typeof parsed.snapshotId === "string" &&
			typeof parsed.baseId === "string" &&
			typeof parsed.baseRawSha256 === "string" &&
			typeof parsed.imagePath === "string"
		) {
			return parsed as WorktreeChainMarker;
		}
		return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeChainMarker(stateDir: string, marker: WorktreeChainMarker): Promise<void> {
	await writeJsonAtomic(chainMarkerPath(stateDir), marker);
}

export async function readRestoreMarker(stateDir: string): Promise<WorktreeRestoreMarker | undefined> {
	try {
		const raw = await readFile(restoreMarkerPath(stateDir), "utf8");
		const parsed = JSON.parse(raw) as Partial<WorktreeRestoreMarker>;
		if (
			parsed.version === 2 &&
			typeof parsed.chain === "string" &&
			typeof parsed.snapshotId === "string" &&
			typeof parsed.generation === "number"
		) {
			return parsed as WorktreeRestoreMarker;
		}
		return {
			version: 2,
			chain: "",
			snapshotId: "",
			generation: 0,
			startedAt: new Date(0).toISOString(),
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeRestoreMarker(stateDir: string, marker: WorktreeRestoreMarker): Promise<void> {
	await writeJsonAtomic(restoreMarkerPath(stateDir), marker);
}

export async function clearRestoreMarker(stateDir: string): Promise<void> {
	try {
		await unlink(restoreMarkerPath(stateDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
}
