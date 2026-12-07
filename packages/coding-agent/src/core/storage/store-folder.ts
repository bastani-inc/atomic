import type { Stats } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { macosAclGrant } from "../snapshots/private-state.js";
import { databaseRealPath } from "./database-real-path.js";

/** Why a folder fails {@link folderPermissionProblem}'s rule. */
export type FolderPermissionProblem = "owned-by-another" | "others-can-write" | "group-can-write";

/**
 * The permission rule every folder on the way to a SQLite store must meet before `atomic storage cleanup` writes to it:
 * owned by this account (`me`) or root, and writable by other accounts or by the other members of its group only when
 * it is sticky. A group-writable folder is refused even when the group is the account's own private group, as for the
 * folders above a snapshot state folder and on the way to a blockdiff output: `test/fixtures/folder-permission-vectors.txt`
 * holds the cases all of them are tested on, so they can't drift.
 */
export function folderPermissionProblem(mode: number, owner: number, me: number): FolderPermissionProblem | undefined {
	if (owner !== 0 && owner !== me) return "owned-by-another";
	if ((mode & 0o1000) !== 0) return undefined;
	if ((mode & 0o002) !== 0) return "others-can-write";
	if ((mode & 0o020) !== 0) return "group-can-write";
	return undefined;
}

/** An entry on the way to a store that another account could change, and how. */
export interface StoreFolderRefusal {
	readonly folder: string;
	/** What `folder` is when it isn't a folder: the store file, or a link on the way to it. */
	readonly kind?: "file" | "link";
	/**
	 * The rule it broke: a folder's permissions ({@link FolderPermissionProblem}), a macOS access control entry that
	 * gives another account a right to change a folder (`acl-grant`), a link or the store file itself that belongs to
	 * another account, or an entry that couldn't be read (`cannot-check`).
	 */
	readonly problem:
		| FolderPermissionProblem
		| "acl-grant"
		| "link-owned-by-another"
		| "file-owned-by-another"
		| "cannot-check";
	readonly mode?: number;
	readonly owner?: number;
	/** Why it couldn't be read, for `cannot-check`; the entry that grants, for `acl-grant`. */
	readonly reason?: string;
}

/** Links followed at most, as the kernel follows them. */
const MAX_LINKS = 40;

function errorText(error: unknown): string {
	return (error as NodeJS.ErrnoException | undefined)?.code ?? String(error);
}

/** Where a walk of a path ends, and every entry it looked up on the way, with its `lstat`. */
interface Walk {
	readonly end: string;
	readonly entries: Map<string, Stats>;
}

/**
 * Walks `path` one name at a time in the order the system resolves it: each link is replaced by its target as written
 * before the names after it, and `..` goes up from the folder reached so far, never from the text. Each folder the walk
 * is in is one it looked up, so every entry that decides where the path leads is among the entries; the end is the file
 * the system opens for `path`. A relative path starts at the working folder, walked the same way.
 */
async function walk(path: string): Promise<Walk | StoreFolderRefusal> {
	const entries = new Map<string, Stats>();
	const names = (text: string) => text.split("/").filter((name) => name !== "" && name !== ".");
	let pending = names(isAbsolute(path) ? path : `${process.cwd()}/${path}`);
	let at = "/";
	let links = 0;
	try {
		entries.set(at, await lstat(at));
	} catch (error) {
		return { folder: at, problem: "cannot-check", reason: errorText(error) };
	}
	while (pending.length > 0) {
		const name = pending.shift()!;
		if (name === "..") {
			at = dirname(at);
			continue;
		}
		const entry = join(at, name);
		let st: Stats;
		try {
			st = await lstat(entry);
		} catch (error) {
			return { folder: entry, problem: "cannot-check", reason: errorText(error) };
		}
		entries.set(entry, st);
		if (!st.isSymbolicLink()) {
			at = entry;
			continue;
		}
		if (++links > MAX_LINKS) return { folder: entry, kind: "link", problem: "cannot-check", reason: "ELOOP" };
		let target: string;
		try {
			target = await readlink(entry);
		} catch (error) {
			return { folder: entry, kind: "link", problem: "cannot-check", reason: errorText(error) };
		}
		if (isAbsolute(target)) at = "/";
		pending = [...names(target), ...pending];
	}
	return { end: at, entries };
}

/**
 * The first entry, from `/` down, on the way to the SQLite store that another account could change: rename, replace
 * or remove the store or anything that leads to it; `elsewhere` when every entry passes but `path` no longer leads to
 * `file`, the file the cleanup resolved it to and plans for. The entries are those of a walk of `path` in the order the
 * system resolves it, so the route checked is the one that leads to `file`. Every folder must meet
 * {@link folderPermissionProblem}'s rule; a link on the way, and the store file itself, must belong to this account or
 * root (in a sticky folder an entry's owner can still rename or remove it). On macOS no access control entry on any of
 * them may give another account a right to change it: the kernel asks a file's or a link's own list whether it may be
 * deleted before its folder's mode, sticky bit or list. An entry that can't be read is refused too: the answer fails
 * closed. Undefined when everything passes, and on Windows and other systems without POSIX owners, where SQLite keeps
 * a file it opened from being renamed or removed.
 */
export async function storeFolderRefusal(
	path: string,
	file: string,
): Promise<StoreFolderRefusal | "elsewhere" | undefined> {
	const me = process.getuid?.();
	if (me === undefined || process.platform === "win32") return undefined;
	const route = await walk(path);
	if (!("end" in route)) return route;
	const ordered = [...route.entries].sort(
		([left], [right]) => left.length - right.length || left.localeCompare(right),
	);
	for (const [entry, st] of ordered) {
		const mine = st.uid === 0 || st.uid === me;
		const kind = st.isSymbolicLink() ? "link" : st.isDirectory() ? undefined : "file";
		if (kind === "link" && !mine) return { folder: entry, problem: "link-owned-by-another", owner: st.uid };
		// The store file: in a sticky folder its owner could replace it.
		if (kind === "file" && !mine) return { folder: entry, problem: "file-owned-by-another", owner: st.uid };
		if (kind === undefined) {
			const problem = folderPermissionProblem(st.mode, st.uid, me);
			if (problem !== undefined) return { folder: entry, problem, mode: st.mode & 0o7777, owner: st.uid };
		}
		if (process.platform === "darwin") {
			let grant: Awaited<ReturnType<typeof macosAclGrant>>;
			try {
				grant = await macosAclGrant(entry, kind !== undefined || entry === dirname(route.end));
			} catch (error) {
				return { folder: entry, kind, problem: "cannot-check", reason: errorText(error) };
			}
			if (grant !== undefined) return { folder: entry, kind, problem: "acl-grant", reason: grant.text };
		}
	}
	if (route.end === file) return undefined;
	// A volume that ignores case or Unicode form, as macOS's default does, finds an entry under other spellings too;
	// `file` has each name as the folder lists it. The end's names were each looked up as no link, in folders no other
	// account can change, so its real path is that same end as listed. A hard link of the file keeps its own name.
	try {
		return (await databaseRealPath(route.end)) === file ? undefined : "elsewhere";
	} catch {
		return "elsewhere";
	}
}
