/**
 * The interactive engine's current folder while the terminal UI saves the worktree at the end of a session.
 *
 * That save may detach the worktree, and an engine whose current folder is inside it keeps it in use. Right before the
 * save the host asks the engine to step out of its own session's worktree (`leave_worktree_folder`), and right after
 * it, whether the save worked or not, to step back (`return_to_worktree_folder`). The engine steps back only once the
 * folder shows the worktree's own image again. From the moment it leaves until it is back, a quit runs only Atomic's own
 * extensions' shutdown hooks, so nothing the others write lands in the bare folder, where the next mount would hide it,
 * or next to it; when the worktree couldn't be mounted again, it stays that way.
 */

import { dirname, relative, resolve } from "node:path";
import type { SessionWorktreeFolder } from "../../core/agent-session-snapshots.js";
import { isPathConfinedUnder } from "../../core/snapshots/markers.js";

let away: { readonly from: string; readonly worktree: SessionWorktreeFolder } | undefined;

function isSameOrInside(folder: string, path: string): boolean {
	return relative(resolve(folder), resolve(path)) === "" || isPathConfinedUnder(folder, path);
}

/**
 * Whether `worktree`'s own image is seen mounted at its folder, as its controller says within 10 seconds: `false` after
 * that, whatever it answers later, so a controller that never answers leaves the engine outside.
 */
function showsWorktreeImageSoon(worktree: SessionWorktreeFolder): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => resolve(false), 10_000);
		timer.unref?.();
		worktree
			.showsWorktreeImage()
			.then(resolve, () => resolve(false))
			.finally(() => clearTimeout(timer));
	});
}

/**
 * Moves this process's current folder to the folder that holds `worktree`, when it is the worktree's folder or inside
 * it, and remembers where it was. Returns whether it moved.
 */
export function leaveWorktreeFolder(worktree: SessionWorktreeFolder | undefined): boolean {
	const current = process.cwd();
	if (worktree === undefined || !isSameOrInside(worktree.folder, current)) return false;
	process.chdir(dirname(resolve(worktree.folder)));
	away = { from: current, worktree };
	return true;
}

/**
 * Moves this process back into the folder {@link leaveWorktreeFolder} left (or the worktree's own folder, when that one
 * is gone) and confirms it is in the worktree: `back`. When the save may have detached the worktree (`checkMount`), the
 * folder must also show the worktree's own image once this process is in it. Otherwise this process stays in the
 * folder that holds the worktree (`outside`) and can try again; `never-left` when it hadn't left.
 */
export async function returnToWorktreeFolder(options: {
	readonly checkMount: boolean;
	/**
	 * Called once this process is seen back in the worktree, in the same step as it settles there: `false` leaves again
	 * for the folder that holds the worktree. What it starts again, it starts with nothing in between.
	 */
	readonly commitBack?: () => boolean;
}): Promise<"back" | "outside" | "never-left"> {
	const left = away;
	if (left === undefined) return "never-left";
	for (const folder of [left.from, left.worktree.folder]) {
		try {
			process.chdir(folder);
		} catch {
			// The folder it was in is gone: the worktree's own folder.
			continue;
		}
		const inWorktree =
			isSameOrInside(left.worktree.folder, process.cwd()) &&
			(!options.checkMount || (await showsWorktreeImageSoon(left.worktree)));
		if (inWorktree && (options.commitBack?.() ?? true)) {
			away = undefined;
			return "back";
		}
		break;
	}
	try {
		process.chdir(dirname(resolve(left.worktree.folder)));
	} catch {
		// The folder that holds the worktree is gone too; this process keeps its folder.
	}
	return "outside";
}
