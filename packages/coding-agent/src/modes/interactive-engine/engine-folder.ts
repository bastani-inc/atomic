/**
 * The interactive engine's current folder while the terminal UI saves the worktree at the end of a session.
 *
 * On macOS and Windows that save detaches the worktree, and an engine whose current folder is inside it keeps it in
 * use. The host asks the engine to step out (`leave_worktree_folder`) right before the save and back
 * (`return_to_worktree_folder`) right after it, whether the save worked or not.
 */

import { dirname, isAbsolute, relative, resolve } from "node:path";

let returnTo: string | undefined;

function isSameOrInside(folder: string, path: string): boolean {
	const inside = relative(resolve(folder), resolve(path));
	return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
}

/**
 * Moves this process's current folder to the folder that holds `folder`, when it is `folder` or inside it, and
 * remembers where it was. Returns whether it moved.
 */
export function leaveWorktreeFolder(folder: string): boolean {
	const current = process.cwd();
	if (!isSameOrInside(folder, current)) return false;
	process.chdir(dirname(resolve(folder)));
	returnTo = current;
	return true;
}

/** Moves this process back to the folder {@link leaveWorktreeFolder} left, if it left one and the folder is there. */
export function returnToWorktreeFolder(): void {
	const target = returnTo;
	returnTo = undefined;
	if (target === undefined) return;
	try {
		process.chdir(target);
	} catch {
		// The worktree isn't there (it couldn't be mounted again): the engine stays in the folder that holds it.
	}
}
