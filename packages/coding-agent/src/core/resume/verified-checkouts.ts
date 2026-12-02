/**
 * Comparisons of checkouts with their snapshots that later resumes on this machine can rely on instead of comparing
 * again (#4660). After a comparison found a checkout exactly equal to its snapshot, its index, which holds the
 * snapshot's tree with Git's own record of each file's `lstat`, is kept with what else decided the comparison. A later
 * resume trusts it only when that index is intact, `git status` against it shows no file changed and no file added,
 * HEAD is the snapshot's, and the settings, Git configuration, ignore and attribute files and the files the comparison
 * left out are as they were. Git reads again every file changed since the comparison began, so an edit made in the
 * same instant as the comparison read a file is still seen. Anything else, or any failure to tell, compares again.
 */
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { copyFile, lstat, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "../../config.js";
import {
	type GitExecutable,
	type GitRunOptions,
	gitEnvironment,
	runGit,
	withWorktreeSnapshotGit,
	worktreeSnapshotGit,
} from "../worktree-snapshot/git.ts";
import { SNAPSHOT_IGNORE_FILE } from "../worktree-snapshot/policy.ts";
import { LFS_PENDING_FILE } from "../worktree-snapshot/restore.ts";
import type { WorktreeSnapshot, WorktreeSnapshotSettings } from "../worktree-snapshot/types.ts";

import {
	CHECKOUT_VERIFICATION_VERSION,
	type CheckoutObservation,
	type CheckoutSurroundings,
	type CheckoutVerification,
	type FileStamp,
	mayRecordVerification,
	type SnapshotIdentity,
	verificationHolds,
} from "./verified-checkout-rules.ts";

/** The record and its index, in the checkout's own Git directory: they go with the checkout. */
const RECORD_FILE = "atomic-verified-checkout.json";
const RECORD_INDEX_FILE = "atomic-verified-checkout.index";
/** How much earlier than the comparison's start Git treats a file as possibly changed unseen. */
const CUTOFF_MARGIN_MS = 2_000;

/** The `status` that compares the working files with a recorded index, with every stat field compared. */
const STATUS_COMMAND = [
	"-c",
	"core.trustctime=true",
	"-c",
	"core.checkStat=default",
	"-c",
	"core.ignoreStat=false",
	"-c",
	"core.untrackedCache=false",
	"-c",
	"core.splitIndex=false",
	"status",
	"--porcelain=v2",
	"--branch",
	"-z",
	"--untracked-files=all",
	"--no-renames",
	"--ignore-submodules=all",
];

/** The files staged in the user's index although an ignore rule covers them: the comparison adds them to the tree. */
const STAGED_IGNORED = ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"];

/**
 * The attribute files anywhere in the working tree, ignored ones inside ignored directories too, that the user's index
 * lacks and an ignore rule covers: `git status` does not show them, and Git applies them to every file it reads. On a
 * filesystem that ignores case, Git reads `.GitAttributes` as `.gitattributes`.
 */
const IGNORED_ATTRIBUTES = [
	"ls-files",
	"-z",
	"--others",
	"--ignored",
	"--exclude-standard",
	"--",
	":(glob,icase)**/.gitattributes",
];
/** Pathspecs as written, whatever the environment says about them. */
const PATHSPEC_ENV = { GIT_LITERAL_PATHSPECS: "0", GIT_NOGLOB_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0" };

/** The first Git that names the attribute files it reads (`git var GIT_ATTR_SYSTEM`, `GIT_ATTR_GLOBAL`). */
const GIT_NAMING_ATTRIBUTE_FILES = [2, 42];

/** A checkout whose comparison cannot be recorded, or a record relied on: whatever decides it cannot all be seen. */
class UnobservableCheckoutError extends Error {}

/** Where a checkout's Git keeps what decides a comparison besides the working files. */
interface CheckoutPlaces {
	readonly root: string;
	readonly gitDir: string;
	readonly commonDir: string;
}

interface RecordFiles {
	readonly json: string;
	readonly index: string;
}

function recordFiles(places: CheckoutPlaces): RecordFiles {
	return { json: join(places.gitDir, RECORD_FILE), index: join(places.gitDir, RECORD_INDEX_FILE) };
}

function sha256(bytes: Uint8Array | string): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** The settings, and the release whose comparison they decide: another release may compare otherwise. */
function settingsHash(settings: WorktreeSnapshotSettings): string {
	return sha256(JSON.stringify([CHECKOUT_VERIFICATION_VERSION, VERSION, settings]));
}

function nulFields(bytes: Uint8Array): string[] {
	return Buffer.from(bytes)
		.toString("utf8")
		.split("\0")
		.filter((field) => field.length > 0);
}

function absent(path: string): FileStamp {
	return {
		path,
		present: false,
		dev: "0",
		ino: "0",
		mode: "0",
		size: "0",
		mtimeNs: "0",
		ctimeNs: "0",
		mtimeMs: 0,
		ctimeMs: 0,
	};
}

function stampOf(path: string, stats: BigIntStats): FileStamp {
	return {
		path,
		present: true,
		dev: stats.dev.toString(),
		ino: stats.ino.toString(),
		mode: stats.mode.toString(),
		size: stats.size.toString(),
		mtimeNs: stats.mtimeNs.toString(),
		ctimeNs: stats.ctimeNs.toString(),
		mtimeMs: Number(stats.mtimeNs / 1_000_000n),
		ctimeMs: Number(stats.ctimeNs / 1_000_000n),
	};
}

/** The `lstat` of `path`, or its absence. */
export async function fileStamp(path: string, name = path): Promise<FileStamp> {
	try {
		return stampOf(name, await lstat(path, { bigint: true }));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return absent(name);
		throw error;
	}
}

/** The `stat` of what `path` leads to through any links, or its absence when nothing is there. */
async function targetStamp(path: string): Promise<FileStamp> {
	try {
		return stampOf(path, await stat(path, { bigint: true }));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return absent(path);
		throw error;
	}
}

/** `path` as itself, then as what it leads to: an edit through a link changes only the second. */
async function linkAndTargetStamps(path: string): Promise<FileStamp[]> {
	return Promise.all([fileStamp(path), targetStamp(path)]);
}

/** The `lstat` of each of `paths`, relative to `root`, in order. */
function stampsUnder(root: string, paths: readonly string[]): Promise<FileStamp[]> {
	return Promise.all([...paths].sort().map((path) => fileStamp(join(root, path), path)));
}

/** The stamp of a file `lstat` already read, as a comparison saw it. */
export function seenStamp(path: string, stats: BigIntStats | undefined): FileStamp {
	return stats === undefined ? absent(path) : stampOf(path, stats);
}

/**
 * What tells the directory at `path` from another one later at the same path: its device, inode and birth time. A
 * filesystem that numbers no inodes tells none apart.
 */
async function identityOf(path: string): Promise<string> {
	const stats = await lstat(path, { bigint: true });
	if (stats.ino === 0n) throw new UnobservableCheckoutError(`${path} has no inode number`);
	return `${stats.dev}:${stats.ino}:${stats.birthtimeNs}`;
}

/** The Git directory of the checkout at `root` and its common directory, from the files Git itself reads. */
async function placesOf(root: string): Promise<CheckoutPlaces | undefined> {
	const dotGit = join(root, ".git");
	let gitDir: string;
	try {
		const stats = await lstat(dotGit);
		if (stats.isDirectory()) gitDir = dotGit;
		else if (stats.isFile()) {
			const match = /^gitdir: (.+)$/m.exec(await readFile(dotGit, "utf8"));
			if (match === null) return undefined;
			gitDir = resolve(root, match[1]!.trim());
		} else return undefined;
	} catch {
		return undefined;
	}
	let commonDir = gitDir;
	try {
		commonDir = resolve(gitDir, (await readFile(join(gitDir, "commondir"), "utf8")).trim());
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
	}
	return { root, gitDir, commonDir };
}

/** The value Git uses for `key` (the last one it lists), from `git config --list -z` output. */
function configValue(listing: string, key: string): string | undefined {
	let value: string | undefined;
	// `--show-origin --show-scope -z` prints scope, origin, then `key\nvalue`, each ending in NUL.
	const fields = listing.split("\0");
	for (let index = 2; index < fields.length; index += 3) {
		const entry = fields[index]!;
		const newline = entry.indexOf("\n");
		const name = newline === -1 ? entry : entry.slice(0, newline);
		if (name.toLowerCase() === key) value = newline === -1 ? "" : entry.slice(newline + 1);
	}
	return value;
}

/** The path Git reads for a configured `path`: only `~` and `~/` are known here, as Git expands them. */
function expandHome(path: string, home: string): string {
	if (path === "~") return home;
	if (path.startsWith("~/")) return join(home, path.slice(2));
	if (path.startsWith("~") || path.startsWith("%(prefix)/")) {
		throw new UnobservableCheckoutError(`Git expands ${path} by its own rules`);
	}
	return path;
}

/**
 * The file Git names for the variable `name` (`git var GIT_ATTR_SYSTEM`), or undefined when it reads none. A Git that
 * does not know the variable fails, and with it what needs the answer.
 */
async function gitVarPath(name: string, git: GitRunOptions): Promise<string | undefined> {
	const { exitCode, stdout } = await runGit(["var", name], { ...git, allowExitCodes: [1] });
	const path = Buffer.from(stdout).toString("utf8").trim();
	return exitCode === 0 && path !== "" ? path : undefined;
}

/** Whether `git version` output names a Git at least `minimum`. */
function gitAtLeast(version: string, minimum: readonly number[]): boolean {
	const parts = /(\d+)\.(\d+)/.exec(version);
	if (parts === null) return false;
	const major = Number(parts[1]);
	const minor = Number(parts[2]);
	return major > minimum[0]! || (major === minimum[0] && minor >= minimum[1]!);
}

/**
 * The filter drivers the configuration defines besides Git LFS's: each runs a program outside the tree, which can
 * start to write other blobs for the same files without any file Git reads changing.
 */
function definesFilterPrograms(listing: string): boolean {
	const fields = listing.split("\0");
	for (let index = 2; index < fields.length; index += 3) {
		const entry = fields[index]!;
		const newline = entry.indexOf("\n");
		const name = newline === -1 ? entry : entry.slice(0, newline);
		const filter = /^filter\.(.+)\.(clean|process)$/i.exec(name);
		if (filter !== null && filter[1] !== "lfs") return true;
	}
	return false;
}

/** The environment Git runs in as it bears on what Git reads: every `GIT_` variable. */
function gitVariables(env: NodeJS.ProcessEnv): string {
	return JSON.stringify(
		Object.entries(env)
			.filter(([name]) => name.toUpperCase().startsWith("GIT_"))
			.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
	);
}

/**
 * Everything besides the working files that decides a comparison of the checkout: the settings and the release, Git's
 * version, environment and every configuration value with its origin, the identities of the checkout and its Git
 * directory, the ignore, attribute and sparse-checkout files Git reads outside the tree and what links among them lead
 * to, a pending LFS download, the snapshot-ignore file, the files staged in the user's index although ignored, and the
 * ignored attribute files in the tree. Throws {@link UnobservableCheckoutError} when Git reads something else that
 * decides it: attributes from a revision (`GIT_ATTR_SOURCE`, `attr.tree`), whose ref can move, a program a filter
 * runs, or a path it expands by its own rules.
 */
async function surroundingsOf(
	places: CheckoutPlaces,
	settings: WorktreeSnapshotSettings,
	signal: AbortSignal | undefined,
): Promise<CheckoutSurroundings> {
	const git = { cwd: places.root, signal };
	const [listing, staged, ignoredAttributes, systemAttributes, globalAttributes, version, env, identities] =
		await Promise.all([
			runGit(["config", "--list", "--show-origin", "--show-scope", "-z"], git),
			runGit(STAGED_IGNORED, git),
			runGit(IGNORED_ATTRIBUTES, { ...git, env: PATHSPEC_ENV }),
			gitVarPath("GIT_ATTR_SYSTEM", git),
			gitVarPath("GIT_ATTR_GLOBAL", git),
			runGit(["version"], git),
			gitEnvironment(signal),
			Promise.all([identityOf(places.root), identityOf(places.gitDir)]),
		]);
	const config = Buffer.from(listing.stdout).toString("utf8");
	const gitVersion = Buffer.from(version.stdout).toString("utf8").trim();
	if (!gitAtLeast(gitVersion, GIT_NAMING_ATTRIBUTE_FILES)) {
		throw new UnobservableCheckoutError(`${gitVersion} does not name the attribute files it reads`);
	}
	if (env.GIT_ATTR_SOURCE !== undefined || configValue(config, "attr.tree") !== undefined) {
		throw new UnobservableCheckoutError("Git reads attributes from a revision");
	}
	if (definesFilterPrograms(config)) throw new UnobservableCheckoutError("a filter runs a program outside the tree");
	const home = env.HOME ?? homedir();
	const xdg = env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(home, ".config");
	const excludesFile = configValue(config, "core.excludesfile");
	const files = [
		// A linked worktree's `.git` file names its Git directory; a `.git` directory is that directory, whose identity
		// is compared, while its time changes with every lock Git takes in it.
		...(places.gitDir === join(places.root, ".git") ? [] : [join(places.root, ".git")]),
		join(places.root, SNAPSHOT_IGNORE_FILE),
		join(places.commonDir, "info", "exclude"),
		join(places.commonDir, "info", "attributes"),
		join(places.commonDir, "info", "sparse-checkout"),
		join(places.gitDir, "info", "sparse-checkout"),
		join(places.gitDir, LFS_PENDING_FILE),
		excludesFile ? resolve(places.root, expandHome(excludesFile, home)) : join(xdg, "git", "ignore"),
		...(globalAttributes ? [resolve(places.root, globalAttributes)] : []),
		...(systemAttributes ? [resolve(places.root, systemAttributes)] : []),
	];
	const [stamps, stagedIgnored, attributes] = await Promise.all([
		Promise.all(files.map(linkAndTargetStamps)),
		stampsUnder(places.root, nulFields(staged.stdout)),
		stampsUnder(places.root, nulFields(ignoredAttributes.stdout)),
	]);
	return {
		settings: settingsHash(settings),
		config: sha256(JSON.stringify([config, gitVersion, gitVariables(env)])),
		identities,
		files: stamps.flat(),
		stagedIgnored,
		ignoredAttributes: attributes,
	};
}

/**
 * What `git status` against a recorded index shows: HEAD, whether any file changed, and the files it lacks; and whether
 * the repository holds the snapshot's `tree`.
 */
async function statusAgainst(
	places: CheckoutPlaces,
	index: string,
	tree: string,
	signal: AbortSignal | undefined,
): Promise<Omit<CheckoutObservation, "surroundings" | "indexSha256">> {
	const [{ stdout }, treeObject] = await Promise.all([
		runGit(STATUS_COMMAND, { cwd: places.root, env: { GIT_INDEX_FILE: index }, signal }),
		runGit(["cat-file", "-e", `${tree}^{tree}`], { cwd: places.root, signal, allowExitCodes: [1, 128] }),
	]);
	let head = "";
	let worktreeChanged = false;
	const untracked: string[] = [];
	for (const field of nulFields(stdout)) {
		if (field.startsWith("# branch.oid ")) head = field.slice("# branch.oid ".length);
		else if (field.startsWith("? ")) untracked.push(field.slice(2));
		else if (field.startsWith("1 ") || field.startsWith("2 ")) {
			if (field[3] !== ".") worktreeChanged = true;
		} else if (!field.startsWith("# ")) worktreeChanged = true;
	}
	untracked.sort();
	return {
		head,
		treePresent: treeObject.exitCode === 0,
		worktreeChanged,
		untracked: await Promise.all(untracked.map((path) => fileStamp(join(places.root, path), path))),
	};
}

/**
 * Runs `use` on a copy of the recorded index for Git to read, its time set to the cutoff so Git reads again what changed
 * since, with the hash of the copy's bytes; the copy is removed however it ends.
 */
async function withIndexCopy<T>(
	index: string,
	cutoffMs: number,
	use: (path: string, sha256: string) => Promise<T>,
): Promise<T> {
	const path = `${index}.${process.pid}.${randomUUID()}.read`;
	try {
		await copyFile(index, path);
		const at = new Date(cutoffMs);
		await utimes(path, at, at);
		return await use(path, sha256(await readFile(path)));
	} finally {
		await rm(path, { force: true });
	}
}

/** What the checkout shows against the recorded `index`; `surroundings` when they were just observed. */
function observe(
	places: CheckoutPlaces,
	index: string,
	cutoffMs: number,
	snapshot: WorktreeSnapshot,
	settings: WorktreeSnapshotSettings,
	signal: AbortSignal | undefined,
	observed?: CheckoutSurroundings,
): Promise<CheckoutObservation> {
	return withIndexCopy(index, cutoffMs, async (copy, indexSha256) => {
		const [surroundings, status] = await Promise.all([
			observed ?? surroundingsOf(places, settings, signal),
			statusAgainst(places, copy, snapshot.tree, signal),
		]);
		return { surroundings, indexSha256, ...status };
	});
}

async function readRecord(json: string): Promise<CheckoutVerification | undefined> {
	try {
		const record = JSON.parse(await readFile(json, "utf8")) as CheckoutVerification;
		return record.version === CHECKOUT_VERIFICATION_VERSION ? record : undefined;
	} catch {
		return undefined;
	}
}

function snapshotIdentity(snapshot: WorktreeSnapshot): SnapshotIdentity {
	return { id: snapshot.id, tree: snapshot.tree, head: snapshot.head };
}

/**
 * Whether a comparison recorded on this machine proves the checkout equal to `snapshot` now, with its surroundings as
 * `pending` just saw them. Any failure to tell is no.
 */
export async function verifiedCheckoutHolds(
	snapshot: WorktreeSnapshot,
	pending: PendingVerification,
	settings: WorktreeSnapshotSettings,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		const files = recordFiles(pending.places);
		const record = await readRecord(files.json);
		if (record === undefined || record.snapshotId !== snapshot.id) return false;
		const observed = await withWorktreeSnapshotGit(pending.executable, () =>
			observe(pending.places, files.index, record.cutoffMs, snapshot, settings, signal, pending.before),
		);
		return verificationHolds(record, snapshotIdentity(snapshot), observed);
	} catch {
		signal?.throwIfAborted();
		return false;
	}
}

/** What a comparison that will record leaves before it reads the checkout. */
export interface PendingVerification {
	readonly places: CheckoutPlaces;
	/** The Git every command about the checkout runs, resolved once. */
	readonly executable: GitExecutable;
	readonly before: CheckoutSurroundings;
	readonly cutoffMs: number;
}

/**
 * Notes what decides the comparison of the checkout at `root` before it reads the working files, and the time on the
 * checkout's own filesystem from which a changed file may go unseen. Undefined when its Git directory cannot be found
 * or written, or what decides the comparison cannot all be seen, so the comparison records nothing and no record is
 * relied on. Git for Windows takes a file's creation time for its change time and has no inode numbers, so there
 * `git status` misses an edit that keeps a file's size and modification time, which the comparison sees in a file the
 * user's index does not hold: Windows records nothing.
 */
export async function beginVerification(
	root: string,
	settings: WorktreeSnapshotSettings,
	signal?: AbortSignal,
): Promise<PendingVerification | undefined> {
	if (process.platform === "win32") return undefined;
	try {
		const [places, executable] = await Promise.all([placesOf(root), worktreeSnapshotGit(signal)]);
		if (places === undefined) return undefined;
		const probe = join(places.gitDir, `atomic-verify-${process.pid}-${randomUUID()}.tmp`);
		let stamp: FileStamp;
		try {
			await writeFile(probe, "");
			stamp = await fileStamp(probe);
		} finally {
			await rm(probe, { force: true });
		}
		const cutoffMs = Math.min(stamp.mtimeMs, stamp.ctimeMs, Date.now()) - CUTOFF_MARGIN_MS;
		const before = await withWorktreeSnapshotGit(executable, () => surroundingsOf(places, settings, signal));
		return { places, executable, before, cutoffMs };
	} catch {
		signal?.throwIfAborted();
		return undefined;
	}
}

/** What a comparison that found the checkout equal kept of its index. */
export interface KeptIndex {
	/** A copy of the comparison's index, in the checkout's Git directory. */
	readonly path: string;
	/** Each file the comparison left out of the tree, as it saw it then. */
	readonly omitted: readonly FileStamp[];
}

/** Copies the index of a comparison that found the checkout equal next to the record it may become. */
export async function keepIndex(
	pending: PendingVerification,
	index: string,
	omitted: readonly FileStamp[],
): Promise<KeptIndex> {
	const path = `${recordFiles(pending.places).index}.${process.pid}.${randomUUID()}.kept`;
	try {
		await copyFile(index, path);
	} catch (error) {
		await rm(path, { force: true });
		throw error;
	}
	return { path, omitted: [...omitted].sort((left, right) => (left.path < right.path ? -1 : 1)) };
}

/** Whether `index` holds an entry Git does not compare: assume-unchanged, skip-worktree, or a submodule. */
async function holdsUncompared(root: string, index: string, signal: AbortSignal | undefined): Promise<boolean> {
	const { stdout } = await runGit(["ls-files", "-z", "-s", "-v"], {
		cwd: root,
		env: { GIT_INDEX_FILE: index },
		signal,
	});
	// `-v` tags assume-unchanged entries in lower case and skip-worktree ones `S`; a submodule has mode 160000.
	return nulFields(stdout).some((line) => /^[a-zS]/.test(line) || line.slice(2).startsWith("160000 "));
}

/**
 * Records a comparison that found the checkout at `root` exactly equal to `snapshot`, when the rules allow: it ends
 * with the kept index named by the record or removed.
 */
export async function finishVerification(
	snapshot: WorktreeSnapshot,
	pending: PendingVerification,
	kept: KeptIndex,
	settings: WorktreeSnapshotSettings,
	options: { readonly partial: boolean; readonly signal?: AbortSignal },
): Promise<void> {
	const files = recordFiles(pending.places);
	const temporary = `${files.json}.${process.pid}.${randomUUID()}.tmp`;
	try {
		const [after, uncompared] = await withWorktreeSnapshotGit(pending.executable, () =>
			Promise.all([
				observe(pending.places, kept.path, pending.cutoffMs, snapshot, settings, options.signal),
				holdsUncompared(pending.places.root, kept.path, options.signal),
			]),
		);
		const record: CheckoutVerification = {
			version: CHECKOUT_VERIFICATION_VERSION,
			snapshotId: snapshot.id,
			tree: snapshot.tree,
			head: snapshot.head,
			surroundings: pending.before,
			indexSha256: after.indexSha256,
			cutoffMs: pending.cutoffMs,
			omitted: kept.omitted,
		};
		const allowed = mayRecordVerification({
			exact: true,
			fromRestore: false,
			partial: options.partial,
			uncompared,
			before: pending.before,
			after,
			record,
			snapshot: snapshotIdentity(snapshot),
		});
		if (!allowed) return;
		// An aborted resume writes no record. One stopped between the two renames leaves an index the record it replaces
		// does not name, which the next resume does not rely on.
		options.signal?.throwIfAborted();
		await writeFile(temporary, JSON.stringify(record));
		options.signal?.throwIfAborted();
		await rename(kept.path, files.index);
		options.signal?.throwIfAborted();
		await rename(temporary, files.json);
	} catch {
		options.signal?.throwIfAborted();
	} finally {
		await Promise.all([rm(kept.path, { force: true }), rm(temporary, { force: true })]);
	}
}
