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
import { copyFile, lstat, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { gitEnvironment, runGit } from "../worktree-snapshot/git.ts";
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

function settingsHash(settings: WorktreeSnapshotSettings): string {
	return sha256(JSON.stringify([CHECKOUT_VERIFICATION_VERSION, settings]));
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

/** The stamp of a file `lstat` already read, as a comparison saw it. */
export function seenStamp(path: string, stats: BigIntStats | undefined): FileStamp {
	return stats === undefined ? absent(path) : stampOf(path, stats);
}

async function identityOf(path: string): Promise<string> {
	const stats = await lstat(path, { bigint: true });
	return `${stats.dev}:${stats.ino}`;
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

function expandHome(path: string, home: string): string {
	if (path === "~") return home;
	return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/**
 * Everything besides the working files that decides a comparison of the checkout: the settings, every Git
 * configuration value and its origin, the identities of the checkout and its Git directory, the ignore, attribute and
 * sparse-checkout files Git reads outside the tree, a pending LFS download, the snapshot-ignore file, and the files
 * staged in the user's index although ignored.
 */
async function surroundingsOf(
	places: CheckoutPlaces,
	settings: WorktreeSnapshotSettings,
	signal: AbortSignal | undefined,
): Promise<CheckoutSurroundings> {
	const git = { cwd: places.root, signal };
	const [listing, staged, env, identities] = await Promise.all([
		runGit(["config", "--list", "--show-origin", "--show-scope", "-z"], git),
		runGit(STAGED_IGNORED, git),
		gitEnvironment(signal),
		Promise.all([identityOf(places.root), identityOf(places.gitDir)]),
	]);
	const config = Buffer.from(listing.stdout).toString("utf8");
	const home = env.HOME ?? homedir();
	const xdg = env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(home, ".config");
	const excludesFile = configValue(config, "core.excludesfile");
	const attributesFile = configValue(config, "core.attributesfile");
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
		attributesFile ? resolve(places.root, expandHome(attributesFile, home)) : join(xdg, "git", "attributes"),
	];
	return {
		settings: settingsHash(settings),
		config: sha256(config),
		identities,
		files: await Promise.all(files.map((path) => fileStamp(path))),
		stagedIgnored: nulFields(staged.stdout).sort(),
	};
}

/** What `git status` against a recorded index shows: HEAD, whether any file changed, and the files it lacks. */
async function statusAgainst(
	places: CheckoutPlaces,
	index: string,
	signal: AbortSignal | undefined,
): Promise<{ readonly head: string; readonly worktreeChanged: boolean; readonly untracked: readonly FileStamp[] }> {
	const { stdout } = await runGit(STATUS_COMMAND, { cwd: places.root, env: { GIT_INDEX_FILE: index }, signal });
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
		worktreeChanged,
		untracked: await Promise.all(untracked.map((path) => fileStamp(join(places.root, path), path))),
	};
}

/** A copy of the recorded index for Git to read, its time set to the cutoff so Git reads again what changed since. */
async function indexCopy(index: string, cutoffMs: number): Promise<{ readonly path: string; readonly sha256: string }> {
	const path = `${index}.${process.pid}.${randomUUID()}.read`;
	await copyFile(index, path);
	const at = new Date(cutoffMs);
	await utimes(path, at, at);
	return { path, sha256: sha256(await readFile(path)) };
}

/** What the checkout shows against the recorded `index`; `surroundings` when they were just observed. */
async function observe(
	places: CheckoutPlaces,
	index: string,
	cutoffMs: number,
	settings: WorktreeSnapshotSettings,
	signal: AbortSignal | undefined,
	observed?: CheckoutSurroundings,
): Promise<CheckoutObservation> {
	const copy = await indexCopy(index, cutoffMs);
	try {
		const [surroundings, status] = await Promise.all([
			observed ?? surroundingsOf(places, settings, signal),
			statusAgainst(places, copy.path, signal),
		]);
		return { surroundings, indexSha256: copy.sha256, ...status };
	} finally {
		await rm(copy.path, { force: true });
	}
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
		const observed = await observe(pending.places, files.index, record.cutoffMs, settings, signal, pending.before);
		return verificationHolds(record, snapshotIdentity(snapshot), observed);
	} catch {
		signal?.throwIfAborted();
		return false;
	}
}

/** What a comparison that will record leaves before it reads the checkout. */
export interface PendingVerification {
	readonly places: CheckoutPlaces;
	readonly before: CheckoutSurroundings;
	readonly cutoffMs: number;
}

/**
 * Notes what decides the comparison of the checkout at `root` before it reads the working files, and the time on the
 * checkout's own filesystem from which a changed file may go unseen. Undefined when its Git directory cannot be found
 * or written, so the comparison records nothing.
 */
export async function beginVerification(
	root: string,
	settings: WorktreeSnapshotSettings,
	signal?: AbortSignal,
): Promise<PendingVerification | undefined> {
	try {
		const places = await placesOf(root);
		if (places === undefined) return undefined;
		const probe = join(places.gitDir, `atomic-verify-${process.pid}-${randomUUID()}.tmp`);
		await writeFile(probe, "");
		let stamp: FileStamp;
		try {
			stamp = await fileStamp(probe);
		} finally {
			await rm(probe, { force: true });
		}
		const cutoffMs = Math.min(stamp.mtimeMs, stamp.ctimeMs, Date.now()) - CUTOFF_MARGIN_MS;
		return { places, before: await surroundingsOf(places, settings, signal), cutoffMs };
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
	try {
		const [after, uncompared] = await Promise.all([
			observe(pending.places, kept.path, pending.cutoffMs, settings, options.signal),
			holdsUncompared(pending.places.root, kept.path, options.signal),
		]);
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
		await rename(kept.path, files.index);
		const temporary = `${files.json}.${process.pid}.${randomUUID()}.tmp`;
		await writeFile(temporary, JSON.stringify(record));
		await rename(temporary, files.json);
	} catch {
		options.signal?.throwIfAborted();
	} finally {
		await rm(kept.path, { force: true });
	}
}
