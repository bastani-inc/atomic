/**
 * Makes the files of a mounted worktree match another tree (an earlier version attached read-only), in place, without
 * detaching the worktree: a session's own process and the shell it runs in keep their current folder inside it.
 *
 * Every folder is opened as a handle that refuses links (Atomic's native `WorktreeFolder`: `openat` with `O_NOFOLLOW`
 * on Linux and macOS, `NtCreateFile` with `FILE_OPEN_REPARSE_POINT` on Windows), and every look, create, link, move,
 * removal, permission and time change happens relative to the handle of the folder it belongs to. A folder swapped
 * for a link while this runs makes the next open fail instead of leading the writes elsewhere.
 *
 * Another program may still write while this runs. No write of its is lost without being reported:
 *
 * - A path that changed after the caller's last save is never replaced or removed (`keep`).
 * - A file or link is never replaced or removed in one step. It is first moved into a private folder at the top of
 *   the worktree, then compared with what the check saw and with the bytes the last save holds; a write that landed in
 *   between puts it back and reports the path. New entries arrive by a link (or a creation) that refuses to replace
 *   anything, so an entry a program made in the meantime stays.
 * - The moved entries stay in that folder until the caller's `check` ran (the caller compares the result and looks
 *   for programs that started using the worktree). Then each is compared again: one a program wrote through a handle
 *   it still had open is put back and reported. Only the unchanged ones are removed, and none while another program
 *   uses the worktree.
 */

import { randomUUID } from "node:crypto";
import type { WorktreeEntryStat, WorktreeFolder } from "@bastani/atomic-natives";
import { createModuleRequire } from "../../utils/module-require.js";
import { volumeRootGitExcludes } from "./repo-checkout.js";
import { SnapshotError } from "./types.js";

/** What making a worktree match another tree did. */
export interface TreeSyncReport {
	/** Files, links and folders written or created. */
	readonly written: number;
	/** Entries removed because the other tree doesn't have them. */
	readonly removed: number;
	/**
	 * Paths (relative, with `/`; `.` for the worktree folder itself) left as they were because they changed after the
	 * last save, or while this ran.
	 */
	readonly kept: readonly string[];
	/**
	 * The private folder at the top of the worktree, when it stayed: it holds, under `kept/` and their own paths, files
	 * this replaced or removed that it couldn't delete safely. That is every one when `check` found another program
	 * using the worktree (or failed), and one a program wrote to while it was out of the way whose path is taken again.
	 */
	readonly keptIn?: string;
}

/** Options shared by the tree walks. */
export interface TreeWalkOptions {
	readonly signal?: AbortSignal;
	/** Called with the number of entries handled so far. */
	readonly onProgress?: (entriesDone: number) => void;
	/** A name at the top of the tree to leave out (the private folder `makeTreeMatch` works in). */
	readonly skipTop?: string;
}

/** One entry's identity and last change, as `readTreeStamps` records it. */
export type TreeStamps = ReadonlyMap<string, string>;

/** One entry as a folder handle shows it: a link is never followed. */
export interface EntryStat {
	readonly kind: "file" | "folder" | "link" | "other";
	readonly id: bigint;
	readonly size: number;
	readonly atimeNs: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	/** Permission bits (on Windows only whether it is read-only). */
	readonly mode: number;
	readonly links: number;
	/** For a link on Windows: whether it points to a folder. */
	readonly folderLink: boolean;
}

/**
 * Whether a path must be left as it is, given what is there now (`undefined` when nothing is there). The worktree
 * folder itself is asked about as `.`.
 */
export type KeepCheck = (relPath: string, now: EntryStat | undefined) => boolean;

const TEMP_PREFIX = ".atomic-restore-files-";
const ROOT = ".";

interface NativeFolders {
	openWorktreeFolder(path: string): Promise<WorktreeFolder>;
}

let cachedNative: NativeFolders | undefined;

function nativeFolders(): NativeFolders {
	if (cachedNative !== undefined) return cachedNative;
	const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as Partial<NativeFolders>;
	if (typeof binding.openWorktreeFolder !== "function") {
		throw new SnapshotError({
			code: "os-mismatch",
			message: "Atomic's native module can't change a worktree's files in place. Rebuild or reinstall Atomic.",
			retryable: false,
		});
	}
	cachedNative = binding as NativeFolders;
	return cachedNative;
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Native errors start with the POSIX name of what happened (`EEXIST: …`); give them that `code`. */
function withCode(error: unknown): unknown {
	if (!(error instanceof Error)) return error;
	const code = /^(E[A-Z0-9]+): /u.exec(error.message)?.[1];
	// A native error's own `code` is its N-API status; the POSIX name in its message says what happened.
	if (code !== undefined) Object.defineProperty(error, "code", { value: code, configurable: true, writable: true });
	return error;
}

async function call<T>(work: () => Promise<T>): Promise<T> {
	try {
		return await work();
	} catch (error) {
		throw withCode(error);
	}
}

function busy(where: string, cause: unknown): SnapshotError {
	return new SnapshotError({
		code: "busy",
		message: `A folder in the worktree was replaced while its files were restored ("${where}"), so Atomic stopped instead of following it. Stop the programs writing in the worktree, then restore again.`,
		retryable: true,
		cause,
	});
}

function toEntry(stat: WorktreeEntryStat): EntryStat {
	return {
		kind: stat.kind as EntryStat["kind"],
		id: BigInt(stat.id),
		size: stat.size,
		atimeNs: BigInt(stat.atimeNs),
		mtimeNs: BigInt(stat.mtimeNs),
		ctimeNs: BigInt(stat.ctimeNs),
		mode: stat.mode,
		links: stat.links,
		folderLink: stat.folderLink,
	};
}

/** An open handle on one folder; every operation is relative to it and never follows a link at the name. */
class Folder {
	private readonly native: WorktreeFolder;
	readonly where: string;

	private constructor(native: WorktreeFolder, where: string) {
		this.native = native;
		this.where = where;
	}

	static async open(path: string): Promise<Folder> {
		try {
			return new Folder(await nativeFolders().openWorktreeFolder(path), path);
		} catch (error) {
			const code = errorCode(withCode(error));
			if (code === "ELOOP" || code === "ENOTDIR") throw busy(path, error);
			throw error;
		}
	}

	async child(name: string): Promise<Folder> {
		const where = `${this.where}/${name}`;
		try {
			return new Folder(await this.native.openChild(name), where);
		} catch (error) {
			const code = errorCode(withCode(error));
			if (code === "ELOOP" || code === "ENOTDIR") throw busy(where, error);
			throw error;
		}
	}

	/** Opens `relFolder` below this one step at a time, each step through a handle that refuses links. */
	async descend<T>(relFolder: string, use: (folder: Folder) => Promise<T>): Promise<T> {
		if (relFolder === "") return await use(this);
		const slash = relFolder.indexOf("/");
		const first = slash === -1 ? relFolder : relFolder.slice(0, slash);
		return await withChild(this, first, (child) =>
			child.descend(slash === -1 ? "" : relFolder.slice(slash + 1), use),
		);
	}

	async names(skip?: ReadonlySet<string>): Promise<string[]> {
		const names = await call(() => this.native.names());
		return (skip === undefined ? names : names.filter((name) => !skip.has(name))).sort();
	}

	async stat(name?: string): Promise<EntryStat | undefined> {
		const stat = await call(() => this.native.stat(name));
		return stat === null || stat === undefined ? undefined : toEntry(stat);
	}

	makeFolder(name: string, mode: number): Promise<undefined> {
		return call(() => this.native.makeFolder(name, mode));
	}

	removeFolder(name: string): Promise<undefined> {
		return call(() => this.native.removeFolder(name));
	}

	removeFile(name: string): Promise<undefined> {
		return call(() => this.native.removeFile(name));
	}

	/** Moves `name` to `toName` in `to`; `EEXIST` when anything is there. */
	moveInto(name: string, to: Folder, toName: string): Promise<undefined> {
		return call(() => this.native.moveInto(name, to.native, toName));
	}

	/** Adds the name `toName` in `to` for the file `name`; `EEXIST` when anything is there. */
	linkInto(name: string, to: Folder, toName: string): Promise<undefined> {
		return call(() => this.native.linkInto(name, to.native, toName));
	}

	makeLink(target: string, name: string, folderLink: boolean): Promise<undefined> {
		return call(() => this.native.makeLink(target, name, folderLink));
	}

	readLink(name: string): Promise<string> {
		return call(() => this.native.readLink(name));
	}

	copyFileFrom(source: Folder, sourceName: string, name: string, stat: EntryStat): Promise<undefined> {
		return call(() =>
			this.native.copyFileFrom(
				source.native,
				sourceName,
				name,
				stat.mode,
				String(stat.atimeNs),
				String(stat.mtimeNs),
			),
		);
	}

	/** Whether the regular file `name` holds the same bytes as `otherName` in `other` (false unless both are). */
	async sameContent(name: string, other: Folder, otherName: string): Promise<boolean> {
		return (await call(() => this.native.sameContent(name, other.native, otherName))) === true;
	}

	setMode(mode: number): Promise<undefined> {
		return call(() => this.native.setMode(mode));
	}

	setTimes(stat: EntryStat): Promise<undefined> {
		return call(() => this.native.setTimes(String(stat.atimeNs), String(stat.mtimeNs)));
	}

	close(): void {
		this.native.close();
	}
}

async function withFolder<T>(path: string, use: (folder: Folder) => Promise<T>): Promise<T> {
	const folder = await Folder.open(path);
	try {
		return await use(folder);
	} finally {
		folder.close();
	}
}

async function withChild<T>(parent: Folder, name: string, use: (folder: Folder) => Promise<T>): Promise<T> {
	const folder = await parent.child(name);
	try {
		return await use(folder);
	} finally {
		folder.close();
	}
}

function childRel(rel: string, name: string): string {
	return rel === "" ? name : `${rel}/${name}`;
}

function parentRel(rel: string): string {
	const slash = rel.lastIndexOf("/");
	return slash === -1 ? "" : rel.slice(0, slash);
}

function baseName(rel: string): string {
	return rel.slice(rel.lastIndexOf("/") + 1);
}

/** Windows keeps no permission bits, only whether a file is read-only. */
function sameModes(a: EntryStat, b: EntryStat): boolean {
	return process.platform === "win32" ? (a.mode & 0o200) === (b.mode & 0o200) : a.mode === b.mode;
}

function sameFile(a: EntryStat, b: EntryStat): boolean {
	return a.size === b.size && a.mtimeNs === b.mtimeNs && sameModes(a, b);
}

/**
 * Whether an entry is still the one seen before: the same identity, kind, size, permissions and modification time. A
 * move changes none of these; a write, truncate or permission change changes at least one.
 */
function sameEntry(a: EntryStat, b: EntryStat): boolean {
	return a.id === b.id && a.kind === b.kind && sameFile(a, b);
}

/** The folders an operating system keeps at the top of a volume: never restored, removed or compared. */
function bookkeepingAtTop(): ReadonlySet<string> {
	return new Set(volumeRootGitExcludes(process.platform).map((pattern) => pattern.replaceAll("/", "")));
}

/**
 * A folder's stamp is its identity and permissions: its change time moves whenever an entry inside it changes, and
 * the entries are stamped on their own.
 */
function stampOf(stat: EntryStat): string {
	return stat.kind === "folder"
		? `d:${stat.id}:${stat.mode}`
		: `${stat.kind}:${stat.id}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}

/**
 * Records every entry under `root` with its kind and identity, and for files and links their change and modification
 * times and size, for folders their permissions; the worktree folder itself is recorded as `.`. Any write, create,
 * rename, permission or link change of a file moves its change time; a folder replaced by another gets another
 * identity. Two recordings differ wherever something changed.
 */
export async function readTreeStamps(root: string, options: TreeWalkOptions = {}): Promise<Map<string, string>> {
	const stamps = new Map<string, string>();
	const skipTop = new Set([...bookkeepingAtTop(), ...(options.skipTop === undefined ? [] : [options.skipTop])]);
	const visit = async (folder: Folder, rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		for (const name of await folder.names(rel === "" ? skipTop : undefined)) {
			const path = childRel(rel, name);
			const stat = await folder.stat(name);
			if (stat === undefined) continue;
			stamps.set(path, stampOf(stat));
			if (stat.kind === "folder") await withChild(folder, name, (child) => visit(child, path));
		}
	};
	await withFolder(root, async (folder) => {
		const top = await folder.stat();
		if (top !== undefined) stamps.set(ROOT, stampOf(top));
		await visit(folder, "");
	});
	return stamps;
}

/** The paths whose stamps differ between two recordings, including paths only one of them has. */
export function changedBetween(before: TreeStamps, after: TreeStamps): string[] {
	const changed: string[] = [];
	for (const [path, stamp] of before) if (after.get(path) !== stamp) changed.push(path);
	for (const path of after.keys()) if (!before.has(path)) changed.push(path);
	return changed.sort();
}

/**
 * A `keep` check for `makeTreeMatch`: keeps every path whose entry now differs from `saved`, the recording taken when
 * the files were last saved, and every path that exists now but not then, or then but not now.
 */
export function keepChangedSince(saved: TreeStamps): KeepCheck {
	return (relPath, now) => {
		const recorded = saved.get(relPath);
		return now === undefined ? recorded !== undefined : recorded !== stampOf(now);
	};
}

/** A file or link moved out of the way, kept until the caller's check ran. */
interface MovedAside {
	readonly rel: string;
	/** Its name in the private folder. */
	readonly name: string;
	/** What it was right after the move. */
	readonly seen: EntryStat;
}

/**
 * Makes `dest` hold exactly the entries of `source` (paths, types, contents, permissions, modification times and link
 * targets), removing what `source` lacks. A regular file with the same size, modification time, permissions and bytes
 * is left alone. An entry `keep` keeps, or one this pass sees change while it works on it, is left as it is and
 * reported in `kept` (a folder with everything inside it). A change made after this pass handled a path isn't in
 * `kept`: the caller finds it by comparing the result (see `treeDifferences`). `check` runs once the files match, before the entries moved out of the way
 * are compared again and removed; it receives the name of the private folder at the top of `dest`, which a tree walk
 * it makes should skip. Throws on the first failure; what it changed until then stays changed, and the entries moved
 * out of the way are put back or kept as after a failed `check`.
 */
export async function makeTreeMatch(
	source: string,
	dest: string,
	options: TreeWalkOptions & {
		readonly keep?: KeepCheck;
		/**
		 * The files as last saved (that version attached read-only). An entry is replaced or removed only while it still
		 * holds the bytes or link target saved there.
		 */
		readonly saved: string;
		/** Returns whether no other program uses the worktree now; see `TreeSyncReport.keptIn`. */
		readonly check?: (privateFolder: string) => Promise<boolean>;
	},
): Promise<TreeSyncReport> {
	const keep: KeepCheck = options.keep ?? (() => false);
	const kept = new Set<string>();
	const privateName = `${TEMP_PREFIX}${randomUUID()}`;
	const skipTop = new Set([...bookkeepingAtTop(), privateName]);
	const movedAside: MovedAside[] = [];
	/** For a file the source holds under several names: the copy written for the first, kept in the private folder. */
	const copiesByIdentity = new Map<bigint, string>();
	let tempCount = 0;
	let written = 0;
	let removed = 0;
	let done = 0;

	const tick = (): void => {
		done += 1;
		if (options.onProgress && done % 256 === 0) options.onProgress(done);
	};
	const keptHere = (rel: string, now: EntryStat | undefined): boolean => {
		if (!keep(rel, now)) return false;
		kept.add(rel);
		return true;
	};

	return await withFolder(source, (sourceRoot) =>
		withFolder(dest, async (destRoot) => {
			const savedRoot = await Folder.open(options.saved);
			let privateFolder: Folder;
			try {
				await destRoot.makeFolder(privateName, 0o700);
				privateFolder = await destRoot.child(privateName);
			} catch (error) {
				savedRoot.close();
				throw error;
			}
			let keptPrivateFolder = false;
			let alone = false;
			const tempName = (): string => String(tempCount++);

			/**
			 * Whether the entry `name` in the private folder is still as `seen` showed it and, given the files as last
			 * saved, holds the bytes or link target saved at `rel`. A time stamp only ever says "look again": an equal
			 * one can hide a write made in the same clock tick, or after the clock stepped back.
			 */
			const unchanged = async (name: string, rel: string, seen: EntryStat): Promise<boolean> => {
				const now = await privateFolder.stat(name);
				if (now === undefined || !sameEntry(now, seen)) return false;
				return await savedRoot
					.descend(parentRel(rel), async (folder) => {
						const saved = await folder.stat(baseName(rel));
						if (now.kind === "link") {
							return (
								saved?.kind === "link" &&
								(await folder.readLink(baseName(rel))) === (await privateFolder.readLink(name))
							);
						}
						return (
							now.kind === "file" &&
							saved?.kind === "file" &&
							(await privateFolder.sameContent(name, folder, baseName(rel)))
						);
					})
					.catch(() => false);
			};

			/**
			 * Keeps an entry moved out of the way in the private folder, under `kept/` and its own path, instead of
			 * removing it; the folder then stays and is reported.
			 */
			const keepInPrivateFolder = async (asideName: string, rel: string): Promise<void> => {
				const segments = [
					"kept",
					...parentRel(rel)
						.split("/")
						.filter((part) => part !== ""),
				];
				const placeIn = async (folder: Folder, index: number): Promise<void> => {
					if (index < segments.length) {
						await folder.makeFolder(segments[index]!, 0o700).catch((error: unknown) => {
							if (errorCode(error) !== "EEXIST") throw error;
						});
						await withChild(folder, segments[index]!, (child) => placeIn(child, index + 1));
						return;
					}
					for (let attempt = 0; ; attempt += 1) {
						const name = attempt === 0 ? baseName(rel) : `${baseName(rel)}.${attempt}`;
						try {
							await privateFolder.moveInto(asideName, folder, name);
							return;
						} catch (error) {
							if (errorCode(error) !== "EEXIST") throw error;
						}
					}
				};
				await placeIn(privateFolder, 0);
				keptPrivateFolder = true;
			};

			/**
			 * Puts an entry moved out of the way back at `rel` where the path is free. Where anything is there by now,
			 * both stay: that, and this entry in the private folder (see `keepInPrivateFolder`).
			 */
			const putBack = async (asideName: string, rel: string): Promise<void> => {
				kept.add(rel);
				// A name taken again, a folder that refuses the move (its permissions changed), or anything else that keeps
				// the entry from going back: it stays in the private folder, where the report points, never lost.
				const back = await destRoot
					.descend(parentRel(rel), async (folder) => {
						try {
							await privateFolder.moveInto(asideName, folder, baseName(rel));
							return true;
						} catch {
							return false;
						}
					})
					.catch((error: unknown) => {
						// Its folder is gone or was swapped for something else: keep it here rather than follow.
						if (errorCode(error) === "ENOENT" || (error instanceof SnapshotError && error.code === "busy")) {
							return false;
						}
						throw error;
					});
				if (!back) await keepInPrivateFolder(asideName, rel);
			};

			/**
			 * Moves the file or link at `name` into the private folder if it is still what `seen` showed; returns
			 * whether it did. One that changed meanwhile goes back (see `putBack`) and is reported. One another program
			 * holds open where that forbids moving it (Windows) stays where it is and is reported.
			 */
			const moveAside = async (folder: Folder, name: string, rel: string, seen: EntryStat): Promise<boolean> => {
				const asideName = tempName();
				try {
					await folder.moveInto(name, privateFolder, asideName);
				} catch (error) {
					const code = errorCode(error);
					if (code !== "ENOENT" && code !== "EBUSY" && code !== "EACCES") throw error;
					kept.add(rel);
					return false;
				}
				if (await unchanged(asideName, rel, seen)) {
					const moved = await privateFolder.stat(asideName);
					movedAside.push({ rel, name: asideName, seen: moved ?? seen });
					return true;
				}
				await putBack(asideName, rel);
				return false;
			};

			/** Links the private entry `temp` in as `name`, unless something is there by now; returns whether it did. */
			const linkIn = async (temp: string, folder: Folder, name: string, rel: string): Promise<boolean> => {
				try {
					await privateFolder.linkInto(temp, folder, name);
					return true;
				} catch (error) {
					if (errorCode(error) !== "EEXIST") throw error;
					kept.add(rel);
					return false;
				}
			};

			/** Removes the entry unless it, or for a folder anything inside it, is kept; returns whether it is gone. */
			const removeUnlessKept = async (folder: Folder, name: string, rel: string): Promise<boolean> => {
				options.signal?.throwIfAborted();
				const now = await folder.stat(name);
				if (now === undefined) return true;
				if (keptHere(rel, now)) return false;
				if (now.kind !== "folder") {
					if (!(await moveAside(folder, name, rel, now))) return false;
					removed += 1;
					return true;
				}
				const emptied = await withChild(folder, name, async (child) => {
					if ((await child.stat())?.id !== now.id) {
						kept.add(rel);
						return false;
					}
					let all = true;
					for (const childName of await child.names()) {
						if (!(await removeUnlessKept(child, childName, childRel(rel, childName)))) all = false;
					}
					return all;
				});
				if (!emptied) return false;
				try {
					await folder.removeFolder(name);
				} catch (error) {
					const code = errorCode(error);
					if (code === "ENOENT") return true;
					if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "EBUSY") throw error;
					kept.add(rel);
					return false;
				}
				removed += 1;
				return true;
			};

			/** Sets a folder's permissions and times to the source's, unless they changed since `seen`. */
			const settleFolder = async (folder: Folder, src: EntryStat, rel: string, seen: EntryStat | undefined) => {
				const now = await folder.stat();
				if (now === undefined) return;
				if (seen !== undefined && now.mode !== seen.mode) {
					kept.add(rel);
					return;
				}
				if (!sameModes(now, src)) await folder.setMode(src.mode);
				await folder.setTimes(src);
			};

			const syncEntry = async (sourceFolder: Folder, folder: Folder, name: string, rel: string): Promise<void> => {
				options.signal?.throwIfAborted();
				const src = await sourceFolder.stat(name);
				if (src === undefined) return tick();
				const existing = await folder.stat(name);
				if (src.kind === "folder") {
					let seen = existing;
					if (existing?.kind === "folder") {
						if (keptHere(rel, existing)) return tick();
					} else {
						if (keptHere(rel, existing)) return tick();
						if (existing !== undefined && !(await removeUnlessKept(folder, name, rel))) return tick();
						try {
							await folder.makeFolder(name, 0o700);
						} catch (error) {
							if (errorCode(error) !== "EEXIST") throw error;
							kept.add(rel);
							return tick();
						}
						seen = await folder.stat(name);
						written += 1;
					}
					await withChild(sourceFolder, name, (sourceChild) =>
						withChild(folder, name, async (child) => {
							if ((await child.stat())?.id !== seen?.id) {
								kept.add(rel);
								return;
							}
							await syncFolder(sourceChild, child, rel);
							await settleFolder(child, src, rel, existing?.kind === "folder" ? existing : undefined);
						}),
					);
					return tick();
				}
				if (src.kind === "link") {
					const target = await sourceFolder.readLink(name);
					if (existing?.kind === "link" && (await folder.readLink(name)) === target) return tick();
				} else if (src.kind === "file") {
					if (
						existing?.kind === "file" &&
						sameFile(existing, src) &&
						(await folder.sameContent(name, sourceFolder, name))
					) {
						return tick();
					}
				} else {
					throw new Error(`"${rel}" is not a file, folder or link, so it can't be restored.`);
				}
				if (keptHere(rel, existing)) return tick();
				if (existing?.kind === "folder") {
					if (!(await removeUnlessKept(folder, name, rel))) return tick();
				} else if (existing !== undefined && !(await moveAside(folder, name, rel, existing))) {
					return tick();
				}
				if (src.kind === "link") {
					// Making a link refuses a name that is taken, as linking a file in does.
					try {
						await folder.makeLink(await sourceFolder.readLink(name), name, src.folderLink);
						written += 1;
					} catch (error) {
						if (errorCode(error) !== "EEXIST") throw error;
						kept.add(rel);
					}
					return tick();
				}
				const identity = src.links > 1 ? src.id : undefined;
				const first = identity === undefined ? undefined : copiesByIdentity.get(identity);
				const temp = first ?? tempName();
				if (first === undefined) {
					await privateFolder.copyFileFrom(sourceFolder, name, temp, src);
					if (identity !== undefined) copiesByIdentity.set(identity, temp);
				}
				if (await linkIn(temp, folder, name, rel)) written += 1;
				if (identity === undefined) await privateFolder.removeFile(temp);
				tick();
			};

			const syncFolder = async (sourceFolder: Folder, folder: Folder, rel: string): Promise<void> => {
				const top = rel === "" ? skipTop : undefined;
				const [sourceNames, destNames] = await Promise.all([sourceFolder.names(top), folder.names(top)]);
				const wanted = new Set(sourceNames);
				for (const name of destNames) {
					if (!wanted.has(name)) await removeUnlessKept(folder, name, childRel(rel, name));
				}
				for (const name of sourceNames) await syncEntry(sourceFolder, folder, name, childRel(rel, name));
			};

			/**
			 * Compares each entry moved out of the way again: a changed one goes back (see `putBack`). Unchanged ones go,
			 * unless another program may still hold one open (`keepAll`): then they stay in the private folder too.
			 */
			const settleMovedAside = async (keepAll: boolean): Promise<void> => {
				for (const entry of movedAside) {
					if ((await privateFolder.stat(entry.name)) === undefined) continue;
					if (!(await unchanged(entry.name, entry.rel, entry.seen))) await putBack(entry.name, entry.rel);
					else if (keepAll) await keepInPrivateFolder(entry.name, entry.rel);
					else await privateFolder.removeFile(entry.name);
				}
				for (const temp of new Set(copiesByIdentity.values())) {
					await privateFolder.removeFile(temp).catch(() => {});
				}
				privateFolder.close();
				savedRoot.close();
				if (!keptPrivateFolder) await destRoot.removeFolder(privateName);
			};

			try {
				await syncFolder(sourceRoot, destRoot, "");
				const [sourceTop, destTop] = await Promise.all([sourceRoot.stat(), destRoot.stat()]);
				if (sourceTop !== undefined && destTop !== undefined && !keptHere(ROOT, destTop)) {
					if (!sameModes(destTop, sourceTop)) await destRoot.setMode(sourceTop.mode);
				}
				options.onProgress?.(done);
				alone = (await options.check?.(privateName)) ?? true;
			} catch (error) {
				await settleMovedAside(true).catch(() => {});
				throw error;
			}
			await settleMovedAside(!alone);
			return {
				written,
				removed,
				kept: [...kept].sort(),
				...(keptPrivateFolder ? { keptIn: privateName } : {}),
			};
		}),
	);
}

/**
 * The paths (relative, with `/`; `.` for `dest` itself) where `dest` differs from `source`: missing, extra, another
 * type, other bytes (always read and compared), size, modification time or permissions for a file, another link
 * target, or other permissions for a folder.
 */
export async function treeDifferences(source: string, dest: string, options: TreeWalkOptions = {}): Promise<string[]> {
	const differences: string[] = [];
	const bookkeeping = bookkeepingAtTop();
	const skipTop = new Set([...bookkeeping, ...(options.skipTop === undefined ? [] : [options.skipTop])]);
	const compare = async (sourceFolder: Folder, folder: Folder, rel: string): Promise<void> => {
		options.signal?.throwIfAborted();
		const top = rel === "" ? skipTop : undefined;
		const [sourceNames, destNames] = await Promise.all([sourceFolder.names(top), folder.names(top)]);
		const sourceSet = new Set(sourceNames);
		for (const name of destNames) if (!sourceSet.has(name)) differences.push(childRel(rel, name));
		for (const name of sourceNames) {
			const path = childRel(rel, name);
			const src = await sourceFolder.stat(name);
			const dst = await folder.stat(name);
			if (src === undefined) continue;
			if (dst === undefined) {
				differences.push(path);
			} else if (src.kind === "folder") {
				if (dst.kind !== "folder" || !sameModes(dst, src)) differences.push(path);
				if (dst.kind === "folder") {
					await withChild(sourceFolder, name, (sourceChild) =>
						withChild(folder, name, (child) => compare(sourceChild, child, path)),
					);
				}
			} else if (src.kind === "link") {
				if (dst.kind !== "link" || (await sourceFolder.readLink(name)) !== (await folder.readLink(name))) {
					differences.push(path);
				}
			} else if (
				dst.kind !== "file" ||
				!sameFile(dst, src) ||
				!(await folder.sameContent(name, sourceFolder, name))
			) {
				differences.push(path);
			}
		}
	};
	await withFolder(source, (sourceRoot) =>
		withFolder(dest, async (destRoot) => {
			const [sourceTop, destTop] = await Promise.all([sourceRoot.stat(), destRoot.stat()]);
			if (sourceTop !== undefined && destTop !== undefined && !sameModes(sourceTop, destTop)) {
				differences.push(ROOT);
			}
			await compare(sourceRoot, destRoot, "");
		}),
	);
	return differences.sort();
}
