/**
 * Worktree-local markers stored inside `<gitDir>` (`SingleWriterChain` + `NeverSavedFromTornRestore`):
 * - `atomic-snapshot-chain.json`: records the chain id, fencing generation, and last saved/woken
 *   snapshot id and tree digest for THIS worktree. `saveSnapshot` reads its expected generation
 *   exclusively from this file (never from caller input).
 * - `atomic-snapshot-restore.json`: written before a wake modifies worktree files and removed only
 *   after the restore completes. While present, `saveSnapshot` refuses with `restore-incomplete`
 *   and the next `restoreSnapshot` redoes the full restore.
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BlockdiffActiveEngine, SnapshotOmission } from "./types.js";

export const CHAIN_MARKER_FILENAME = "atomic-snapshot-chain.json";
export const RESTORE_MARKER_FILENAME = "atomic-snapshot-restore.json";

export interface WorktreeChainMarker {
	readonly version: 1;
	readonly chain: string;
	readonly storageUrl?: string;
	readonly generation: number;
	readonly snapshotId: string;
	readonly manifestSha256: string;
	readonly baseFingerprint: string;
	readonly head: string;
	readonly treeDigest: string;
	readonly engine?: BlockdiffActiveEngine;
	readonly updatedAt: string;
	readonly omitted?: readonly SnapshotOmission[];
}

export interface WorktreeRestoreMarker {
	readonly version: 1;
	readonly chain: string;
	readonly snapshotId: string;
	readonly generation: number;
	readonly startedAt: string;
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

export function chainMarkerPath(gitDir: string): string {
	return join(gitDir, CHAIN_MARKER_FILENAME);
}

export function restoreMarkerPath(gitDir: string): string {
	return join(gitDir, RESTORE_MARKER_FILENAME);
}

export async function readChainMarker(gitDir: string): Promise<WorktreeChainMarker | undefined> {
	try {
		const raw = await readFile(chainMarkerPath(gitDir), "utf8");
		const parsed = JSON.parse(raw) as Partial<WorktreeChainMarker>;
		if (
			parsed.version === 1 &&
			typeof parsed.chain === "string" &&
			typeof parsed.generation === "number" &&
			Number.isSafeInteger(parsed.generation) &&
			parsed.generation >= 0 &&
			typeof parsed.snapshotId === "string" &&
			typeof parsed.head === "string" &&
			typeof parsed.treeDigest === "string"
		) {
			return parsed as WorktreeChainMarker;
		}
		return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeChainMarker(gitDir: string, marker: WorktreeChainMarker): Promise<void> {
	await writeJsonAtomic(chainMarkerPath(gitDir), marker);
}

export async function readRestoreMarker(gitDir: string): Promise<WorktreeRestoreMarker | undefined> {
	try {
		const raw = await readFile(restoreMarkerPath(gitDir), "utf8");
		const parsed = JSON.parse(raw) as Partial<WorktreeRestoreMarker>;
		if (
			parsed.version === 1 &&
			typeof parsed.chain === "string" &&
			typeof parsed.snapshotId === "string" &&
			typeof parsed.generation === "number"
		) {
			return parsed as WorktreeRestoreMarker;
		}
		// Any unreadable/partial marker file is still an incomplete restore marker.
		return {
			version: 1,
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

export async function writeRestoreMarker(gitDir: string, marker: WorktreeRestoreMarker): Promise<void> {
	await writeJsonAtomic(restoreMarkerPath(gitDir), marker);
}

export async function clearRestoreMarker(gitDir: string): Promise<void> {
	try {
		await unlink(restoreMarkerPath(gitDir));
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
	}
}
