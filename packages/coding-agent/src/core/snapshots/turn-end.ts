/**
 * Whether a worktree can take automatic turn-end snapshots: a save may pause the worktree only for
 * a point-in-time copy of its disk image, so where the folder holding the image can't make a quick
 * copy (reflink on Linux, a clone on macOS), turn-end snapshots are off and snapshots are saved when
 * the session sleeps or closes. On Windows the copy is a shadow copy (VSS) of the drive holding the image, which
 * pauses nothing.
 */

import { dirname } from "node:path";
import {
	probeQuickImageCopy,
	probeWindowsShadowCopy,
	type QuickImageCopyProbe,
	supportsTurnEndSnapshots,
} from "./image-platform.js";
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
	if (os === "win32" && !controller && !options.mountHelper) {
		// The built-in Windows controller copies a mounted image through a shadow copy of the drive holding it.
		const shadowCopy = await probeWindowsShadowCopy(await worktreeImageFolder(options.imageDir, options.cwd));
		if (shadowCopy.supported) return { supported: true };
		return {
			supported: false,
			note: `Turn-end snapshots are off for this worktree: Windows can't make a shadow copy of its disk image (${shadowCopy.reason ?? "unknown"}). Snapshots are saved when the session ends or when you run \`atomic snapshots save\`.`,
		};
	}
	const needsQuickCopy = controller
		? typeof controller.checkpoint !== "function" &&
			typeof controller.freeze === "function" &&
			typeof controller.thaw === "function"
		: (os === "linux" || os === "darwin") && !options.mountHelper;
	if (!needsQuickCopy) return supportsTurnEndSnapshots(os, controller, undefined, options.mountHelper);

	const imageFolder = await worktreeImageFolder(options.imageDir, options.cwd);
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

/** The folder holding the image of the worktree at `cwd`: from its marker, else its state folder under `imageDir`. */
async function worktreeImageFolder(imageDir: string, cwd: string): Promise<string> {
	try {
		const { stateDir } = await resolveWorktreeStateDir(imageDir, cwd);
		const marker = await readChainMarker(stateDir);
		return marker ? dirname(marker.imagePath) : stateDir;
	} catch {
		return imageDir;
	}
}
