/**
 * Whether a worktree can take automatic turn-end snapshots: a save may pause the worktree only for
 * a point-in-time copy of its disk image, so where the folder holding the image can't make a quick
 * copy (reflink on Linux, a clone on macOS), turn-end snapshots are off and snapshots are saved when
 * the session sleeps or closes.
 */

import { dirname } from "node:path";
import { probeQuickImageCopy, type QuickImageCopyProbe, supportsTurnEndSnapshots } from "./image-platform.js";
import { readChainMarker, resolveWorktreeStateDir } from "./markers.js";
import type { SnapshotMountController } from "./types.js";

export interface TurnEndSupport {
	readonly supported: boolean;
	readonly note?: string;
	/** Whether the folder that holds the image can make a quick copy, when the decision depended on it. */
	readonly quickCopy?: QuickImageCopyProbe;
}

/**
 * Decides turn-end support for the worktree mounted at `cwd`, probing the folder that holds its
 * image (from the worktree's marker, else its state folder under `imageDir`) when the decision
 * depends on a quick copy.
 */
export async function turnEndSupportForWorktree(options: {
	readonly cwd: string;
	readonly imageDir: string;
	readonly mountHelper?: string;
	readonly controller?: SnapshotMountController;
	readonly os?: NodeJS.Platform;
}): Promise<TurnEndSupport> {
	const os = options.os ?? process.platform;
	const controller = options.controller;
	const needsQuickCopy = controller
		? typeof controller.checkpoint !== "function" &&
			typeof controller.freeze === "function" &&
			typeof controller.thaw === "function"
		: (os === "linux" || os === "darwin") && !options.mountHelper;
	if (!needsQuickCopy) return supportsTurnEndSnapshots(os, controller, undefined, options.mountHelper);

	let imageFolder: string;
	try {
		const { stateDir } = await resolveWorktreeStateDir(options.imageDir, options.cwd);
		const marker = await readChainMarker(stateDir);
		imageFolder = marker ? dirname(marker.imagePath) : stateDir;
	} catch {
		imageFolder = options.imageDir;
	}
	let quickCopy: Awaited<ReturnType<typeof probeQuickImageCopy>> | undefined;
	try {
		quickCopy = await probeQuickImageCopy(imageFolder);
	} catch {
		quickCopy = undefined;
	}
	return {
		...supportsTurnEndSnapshots(os, controller, quickCopy, options.mountHelper),
		...(quickCopy !== undefined ? { quickCopy } : {}),
	};
}
