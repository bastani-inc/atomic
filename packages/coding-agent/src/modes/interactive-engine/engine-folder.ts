/**
 * The interactive engine's current folder while the terminal UI saves the worktree at the end of a session.
 *
 * That save may detach the worktree, and an engine whose current folder is inside it keeps it in use. Right before the
 * save the host asks the engine to step out of its own session's worktree (`leave_worktree_folder`), and right after
 * it, whether the save worked or not, to step back (`return_to_worktree_folder`). The engine steps back only once the
 * folder shows the worktree's own image again. Otherwise (the worktree couldn't be mounted again) it stays in the folder
 * that holds the worktree, so nothing it does while it shuts down lands in the bare folder, where the next mount would
 * hide it.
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
 * Moves this process back to the folder {@link leaveWorktreeFolder} left, once that folder shows the worktree's own
 * image again. Returns whether it moved back.
 */
export async function returnToWorktreeFolder(): Promise<boolean> {
	const left = away;
	away = undefined;
	if (left === undefined) return false;
	if (!(await left.worktree.showsWorktreeImage().catch(() => false))) return false;
	try {
		process.chdir(left.from);
		return true;
	} catch {
		return false;
	}
}
