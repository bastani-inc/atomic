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
 * Moves this process back to the folder {@link leaveWorktreeFolder} left (or the worktree's own folder, when that one
 * is gone), once the worktree's folder shows its own image again: `back`. `outside` when it stays in the folder that
 * holds the worktree, and `never-left` when it hadn't left.
 */
export async function returnToWorktreeFolder(): Promise<"back" | "outside" | "never-left"> {
	const left = away;
	away = undefined;
	if (left === undefined) return "never-left";
	if (!(await left.worktree.showsWorktreeImage().catch(() => false))) return "outside";
	for (const folder of [left.from, left.worktree.folder]) {
		try {
			process.chdir(folder);
			return "back";
		} catch {
			// The folder it was in is gone: the worktree's own folder.
		}
	}
	return "outside";
}
