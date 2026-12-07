/**
 * Git refuses a repository whose folder another account owns ("detected dubious ownership"). A worktree restored
 * from snapshots on another machine, or built by another account (a host service, an elevated shell), is owned by
 * an account that the session's user is not, even though Atomic itself just restored that folder from its own
 * verified chain. Atomic trusts exactly that folder for the git commands of its own session, the way
 * actions/checkout does for a job's workspace, through Git's environment config (`GIT_CONFIG_COUNT`,
 * `GIT_CONFIG_KEY_<n>`, `GIT_CONFIG_VALUE_<n>`), which Git reads like command-line config. It never edits the
 * user's global or system Git config.
 */

import { resolve } from "node:path";
import { canonicalWorktreePath } from "./markers.js";

function normalizeGitSafeDirectory(worktree: string): string {
	const normalized = worktree.replaceAll("\\", "/");
	let end = normalized.length;
	while (end > 1 && normalized.charCodeAt(end - 1) === 0x2f) end -= 1;
	return end === normalized.length ? normalized : normalized.slice(0, end);
}

/** Returns `env` with `safe.directory` set to `worktree` for Git, added after any config entries already there. */
export function withSnapshotWorktreeTrustedByGit(env: NodeJS.ProcessEnv, worktree: string): NodeJS.ProcessEnv {
	const value = normalizeGitSafeDirectory(worktree);
	const count = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
	const existing = Number.isSafeInteger(count) && count > 0 ? count : 0;
	for (let index = 0; index < existing; index += 1) {
		if (env[`GIT_CONFIG_KEY_${index}`] === "safe.directory" && env[`GIT_CONFIG_VALUE_${index}`] === value) return env;
	}
	return {
		...env,
		GIT_CONFIG_COUNT: String(existing + 1),
		[`GIT_CONFIG_KEY_${existing}`]: "safe.directory",
		[`GIT_CONFIG_VALUE_${existing}`]: value,
	};
}

/**
 * Makes this process's git commands, and every program it starts (the session's tool shells), trust the snapshot
 * worktree at `worktree`: both the path as given and its canonical path, since Git compares the folder it resolved.
 */
export async function trustSnapshotWorktreeForGit(
	worktree: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	let next = withSnapshotWorktreeTrustedByGit(env, resolve(worktree));
	next = withSnapshotWorktreeTrustedByGit(next, await canonicalWorktreePath(worktree));
	for (const [key, value] of Object.entries(next)) {
		if (env[key] !== value) env[key] = value;
	}
}
