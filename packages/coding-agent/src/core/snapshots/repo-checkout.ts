/**
 * Checks out a prepared base's repository into the root of a freshly mounted worktree image.
 *
 * `git clone <url> .` refuses a folder that already has entries, and an image's volume root often does: macOS
 * writes `.fseventsd/` as soon as the volume mounts, and Git for Windows cannot clone into an empty NTFS volume
 * root. `git init` + `git fetch` + `git checkout` works in both, gives the same HEAD, branches, tags and upstream
 * as a clone, and lets Atomic check the tree for paths the image's filesystem would merge before writing any file.
 */

import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { quoteShellWord } from "../../utils/shell-word.ts";
import { isWindowsChangedOrReservedName } from "../../utils/windows-file-names.js";
import { type SnapshotCallerSurface, snapshotOptionWords } from "../snapshot-storage/errors.js";
import { type CommandResult, runCommandAsync } from "./image-platform.js";
import { SnapshotError } from "./types.js";

export interface CheckoutBaseRepositoryOptions {
	/** Root folder of the mounted image; the repository's files land directly in it. */
	readonly dir: string;
	/** URL to fetch from; may carry credentials and is never written into the repository. */
	readonly repoUrl: string;
	/**
	 * URL recorded as `origin` in the repository's config, with credentials removed by the caller; `undefined`
	 * when the URL can't be recorded without its credential, in which case no `origin` remote is configured.
	 */
	readonly originUrl: string | undefined;
	/** Branch, tag or commit to check out; defaults to the remote's default branch. */
	readonly ref?: string;
	/** The surface whose name for `ref` an error's advice uses; the SDK's when unset. */
	readonly surface?: SnapshotCallerSurface;
	readonly env?: NodeJS.ProcessEnv;
	readonly signal?: AbortSignal;
}

export interface PathCollisionRules {
	/** The filesystem treats names that differ only in letter case as the same name. */
	readonly ignoreCase: boolean;
	/** The filesystem treats names that differ only in Unicode normalization as the same name. */
	readonly ignoreNormalization: boolean;
}

const MAX_REPORTED_COLLISIONS = 10;

/** Folders the operating system creates at the root of a volume it mounts; never part of the repository. */
export function volumeRootGitExcludes(os: NodeJS.Platform = process.platform): readonly string[] {
	if (os === "darwin") return ["/.fseventsd/", "/.Spotlight-V100/", "/.Trashes/", "/.TemporaryItems/"];
	if (os === "win32") return ["/System Volume Information/", "/$RECYCLE.BIN/"];
	return [];
}

function upperCaseEachCharacter(value: string): string {
	let out = "";
	for (const ch of value) {
		const upper = ch.toUpperCase();
		out += upper.length === ch.length ? upper : ch;
	}
	return out;
}

function foldName(name: string, rules: PathCollisionRules): string {
	const normalized = rules.ignoreNormalization ? name.normalize("NFD") : name;
	return rules.ignoreCase ? upperCaseEachCharacter(normalized) : normalized;
}

function parentOf(path: string): string {
	const slash = path.lastIndexOf("/");
	return slash === -1 ? "" : path.slice(0, slash);
}

/**
 * Returns each group of distinct repository paths (files or folders) in one folder that a filesystem following `rules`
 * may store as one name. Paths in different folders aren't grouped: their folders' own group names them. The groups are
 * candidates for `namesStoredAsOne` to check against the filesystem itself.
 */
export function findPathCollisions(paths: Iterable<string>, rules: PathCollisionRules): string[][] {
	if (!rules.ignoreCase && !rules.ignoreNormalization) return [];
	const namesByKey = new Map<string, Set<string>>();
	const seen = new Set<string>();
	for (const path of paths) {
		let end = path.indexOf("/");
		while (true) {
			const prefix = end === -1 ? path : path.slice(0, end);
			if (!seen.has(prefix)) {
				seen.add(prefix);
				const key = foldName(prefix, rules);
				const names = namesByKey.get(key);
				if (names) names.add(prefix);
				else namesByKey.set(key, new Set([prefix]));
			}
			if (end === -1) break;
			end = path.indexOf("/", end + 1);
		}
	}
	const groups: string[][] = [];
	for (const names of namesByKey.values()) {
		if (names.size < 2) continue;
		const siblingsByParent = new Map<string, string[]>();
		for (const name of names) {
			const parent = parentOf(name);
			siblingsByParent.set(parent, [...(siblingsByParent.get(parent) ?? []), name]);
		}
		for (const siblings of siblingsByParent.values()) if (siblings.length > 1) groups.push(siblings.sort());
	}
	return groups.sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0));
}

function describeCollisionRules(rules: PathCollisionRules): string {
	if (rules.ignoreCase && rules.ignoreNormalization) return "letter case or Unicode normalization";
	return rules.ignoreCase ? "letter case" : "Unicode normalization";
}

function pathCollisionError(groups: readonly string[][], rules: PathCollisionRules, commit: string): SnapshotError {
	const shown = groups.slice(0, MAX_REPORTED_COLLISIONS).map((group) => group.map((p) => `"${p}"`).join(" and "));
	const more = groups.length > shown.length ? `; and ${groups.length - shown.length} more` : "";
	const differ = describeCollisionRules(rules);
	return new SnapshotError({
		code: "path-collision",
		message:
			`The repository at ${commit.slice(0, 12)} has paths that differ only in ${differ}, which this ` +
			`worktree image's filesystem stores as one name: ${shown.join("; ")}${more}. Nothing was checked out. ` +
			"Rename one path of each pair in the repository, then run the command again.",
		retryable: false,
	});
}

/** The last component of a repository path: the name a file or folder of it has in its own folder. */
const nameInFolder = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/**
 * Why this system would not store `name` as itself in the folder it is created in, or `undefined` when it would. On
 * Windows that rules out what Git for Windows refuses too: a separator, a control character, a stream (`:`), a
 * trailing "." or space, and device names such as CON or NUL.
 */
function notAnOrdinaryName(name: string): string | undefined {
	if (name === "." || name === "..") return "a name for a folder itself";
	if (process.platform !== "win32") return undefined;
	if (/[\\\p{Cc}]/u.test(name) || isWindowsChangedOrReservedName(name)) {
		return 'a name Windows changes or reserves (a "\\", a control character, one of < > : " | ? *, a trailing "." or space, or a device name such as CON or NUL)';
	}
	return undefined;
}

/**
 * Of the candidate `groups` (paths of one folder each), the paths the filesystem under `folder` really stores as one
 * name, grouped the same way. Each group's names are created, never overwritten, in a private scratch folder there:
 * names that land on one file are one name. A name the system wouldn't store as itself is refused before anything is
 * created, and the scratch folder is removed whatever happens.
 */
async function namesStoredAsOne(folder: string, groups: readonly string[][]): Promise<string[][]> {
	let scratch: string | undefined;
	let checking = groups[0]!;
	try {
		for (const group of groups) {
			checking = group;
			for (const path of group) {
				const why = notAnOrdinaryName(nameInFolder(path));
				if (why !== undefined) throw new Error(`"${path}" is ${why}`);
			}
		}
		scratch = await mkdtemp(join(folder, "atomic-names-"));
		const merged: string[][] = [];
		for (const [index, group] of groups.entries()) {
			checking = group;
			const groupFolder = join(scratch, String(index));
			await mkdir(groupFolder);
			const files: string[][] = [];
			for (const path of group) {
				const file = join(groupFolder, nameInFolder(path));
				try {
					await writeFile(file, String(files.length), { flag: "wx" });
					files.push([path]);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					files[Number(await readFile(file, "utf8"))]!.push(path);
				}
			}
			merged.push(...files.filter((paths) => paths.length > 1));
		}
		await rm(scratch, { recursive: true, force: true });
		return merged;
	} catch (error) {
		if (scratch !== undefined) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
		throw new SnapshotError({
			code: "io",
			message:
				`Atomic couldn't check whether this worktree image's filesystem stores ` +
				`${checking.map((p) => `"${p}"`).join(" and ")} as one name: ` +
				`${error instanceof Error ? error.message : String(error)}. Nothing was checked out.`,
			retryable: false,
		});
	}
}

/**
 * Settings every Git command of a base checkout runs with. The checkout fills an image that is detached as soon as it
 * returns, so Git must leave no process working in it: by default `git fetch` starts a detached `git maintenance run
 * --auto`, and a user's `core.fsmonitor` starts a file system monitor daemon. Either keeps the volume busy, and on
 * Windows the detach then fails.
 */
const BASE_CHECKOUT_GIT_SETTINGS = ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "core.fsmonitor=false"];

/** The first `count` lines of `text` that hold anything, trimmed and joined by spaces. */
function firstLines(text: string, count = 3): string {
	return text
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
		.slice(0, count)
		.join(" ");
}

/** A URL in a message: a scheme, `://`, and everything up to a space, a quote or an angle bracket. */
const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>`]+/giu;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//iu;

/** Where `url` points, without credentials, query, fragment or a final slash; `undefined` when it isn't a URL. */
function urlLocation(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/u, "")}`;
	} catch {
		return undefined;
	}
}

/**
 * What a message may show of the repository URL `origin` (already without credentials): the URL without its query or
 * fragment, which may still carry a token under a name no filter knows. `undefined` when it can't be shown.
 */
export function displayedRepoUrl(origin: string | undefined): string | undefined {
	if (origin === undefined) return undefined;
	if (!HAS_SCHEME.test(origin)) {
		// A remote helper's `transport::address` is a URL Git reads its own way; a path or `user@host:path` loses its query.
		return origin.includes("::") ? undefined : origin.replace(/[?#].*$/su, "");
	}
	try {
		const parsed = new URL(origin);
		parsed.username = "";
		parsed.password = "";
		parsed.search = "";
		parsed.hash = "";
		return parsed.toString().replace(/\/$/u, "");
	} catch {
		return undefined;
	}
}

/**
 * Whether `repoUrl` may carry something secret. A URL does when it has a user name, a password, a query or a fragment;
 * `user@host:path` when it has a query or a fragment; and anything else Git may read as a remote (a remote helper's
 * `transport::address`, a password before `@`, a URL that doesn't parse) is taken to.
 */
function carriesCredentials(repoUrl: string): boolean {
	if (HAS_SCHEME.test(repoUrl)) {
		try {
			const parsed = new URL(repoUrl);
			return parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "";
		} catch {
			return true;
		}
	}
	if (/^[^/:@\s]+@[^/:@\s]+:(?!\/\/)/u.test(repoUrl)) return /[?#]/u.test(repoUrl);
	return /::|:\/\/|@|[?#]/u.test(repoUrl);
}

/** The line of `git ls-remote --symref <url> HEAD` that gives the commit HEAD names. */
const HEAD_COMMIT_LINE = /^([0-9a-f]{40,64})\s+HEAD$/mu;

/** Whether `value` holds a character Git can't take in an argument, such as NUL or a line break. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

/**
 * What a failed Git command printed, as an error may show it: its first lines, with every mention of the repository URL
 * replaced by `shown`. Git names the URL its own way (without the credentials, with the query, maybe with a final
 * slash), so any URL that points where `repoUrl` points is replaced whole.
 */
function gitOutputShown(text: string, repoUrl: string, shown: string): string {
	const location = urlLocation(repoUrl);
	return firstLines(text.split(repoUrl).join(shown)).replace(URL_IN_TEXT, (found) =>
		location !== undefined && urlLocation(found) === location ? shown : found,
	);
}

/**
 * Initialises a repository in `dir`, fetches every branch and tag of `repoUrl`, refuses before checkout when two
 * tracked paths would be one name on `dir`'s filesystem, then checks out `ref` (or the remote's default branch)
 * the way `git clone --branch` would. Returns the checked-out commit (`undefined` for an empty remote) and the local
 * branch checked out at it (`undefined` when the commit is checked out detached).
 */
export async function checkoutBaseRepository(
	options: CheckoutBaseRepositoryOptions,
): Promise<{ readonly head: string | undefined; readonly branch: string | undefined }> {
	const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), GIT_TERMINAL_PROMPT: "0" };
	const fetchEnv: NodeJS.ProcessEnv = { ...env, GIT_REFLOG_ACTION: "fetch origin" };
	const displayedUrl = displayedRepoUrl(options.originUrl);
	const credentialed = carriesCredentials(options.repoUrl);
	/** Why a Git command failed. What a command that talked to the remote printed can hold anything the remote sent. */
	const detail = (res: CommandResult, fromRemote: boolean): string =>
		fromRemote && credentialed
			? `git exited with ${res.exitCode}; what Git printed isn't shown because the repository URL carries credentials`
			: gitOutputShown(res.stderr || res.stdout, options.repoUrl, displayedUrl ?? "the base repository URL") ||
				`git exited with ${res.exitCode}`;
	const git = (args: readonly string[], gitEnv = env): Promise<CommandResult> =>
		runCommandAsync("git", [...BASE_CHECKOUT_GIT_SETTINGS, ...args], {
			cwd: options.dir,
			env: gitEnv,
			signal: options.signal,
		}).catch((error: unknown) => {
			// A command that never started carries its arguments, which hold the URL and its credentials.
			if (!credentialed || options.signal?.aborted) throw error;
			if (error instanceof SnapshotError && error.code === "missing-tool") {
				throw new SnapshotError({ code: error.code, message: error.message, retryable: error.retryable });
			}
			throw new SnapshotError({
				code: "io",
				message: "Git didn't start; the command isn't shown because the repository URL carries credentials.",
				retryable: false,
			});
		});
	const gitOrThrow = async (
		args: readonly string[],
		what: string,
		gitEnv = env,
		fromRemote = false,
	): Promise<CommandResult> => {
		const res = await git(args, gitEnv);
		if (res.exitCode !== 0) {
			throw new SnapshotError({
				code: "io",
				message: `${what}: ${detail(res, fromRemote)}`,
				retryable: false,
			});
		}
		return res;
	};
	const resolveCommit = async (rev: string): Promise<string | undefined> => {
		const res = await git(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
		return res.exitCode === 0 ? res.stdout.trim() || undefined : undefined;
	};

	if (CONTROL_CHARACTER.test(options.repoUrl) || CONTROL_CHARACTER.test(options.originUrl ?? "")) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: "The base repository URL holds a control character, such as a line break, which Git can't take.",
			retryable: false,
		});
	}
	if (options.ref !== undefined && CONTROL_CHARACTER.test(options.ref)) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: "The base ref holds a control character, such as a line break, which Git can't take.",
			retryable: false,
		});
	}
	if (options.ref?.startsWith("-")) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: `Base ref "${options.ref}" is not a branch, tag or commit name.`,
			retryable: false,
		});
	}
	if (options.repoUrl.startsWith("-") || options.originUrl?.startsWith("-")) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: 'The base repository URL can\'t start with "-"; Git would read it as an option.',
			retryable: false,
		});
	}

	const fetchWhat = `Failed to fetch base repository ${displayedUrl ? `"${displayedUrl}"` : "(URL not shown)"}`;
	await gitOrThrow(["init", "--quiet"], `Failed to create the base repository in "${options.dir}"`);
	if (options.originUrl) await gitOrThrow(["remote", "add", "origin", options.originUrl], fetchWhat);
	const remoteHead = await gitOrThrow(["ls-remote", "--symref", options.repoUrl, "HEAD"], fetchWhat, env, true);
	const defaultBranch = remoteHead.stdout.match(/^ref: refs\/heads\/(\S+)\s+HEAD$/mu)?.[1];
	const detachedRemoteHead = remoteHead.stdout.match(HEAD_COMMIT_LINE)?.[1];
	await gitOrThrow(
		["fetch", "--quiet", options.repoUrl, "+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"],
		fetchWhat,
		fetchEnv,
		true,
	);

	let branch: string | undefined;
	let commit: string | undefined;
	if (options.ref === undefined) {
		if (defaultBranch) {
			commit = await resolveCommit(`refs/remotes/origin/${defaultBranch}`);
			if (commit) branch = defaultBranch;
		}
		if (!commit && detachedRemoteHead) commit = await resolveCommit(detachedRemoteHead);
		if (!commit && detachedRemoteHead) {
			// No branch or tag holds the commit HEAD named (a detached HEAD can name any commit): fetch HEAD itself.
			const fetched = await git(["fetch", "--quiet", options.repoUrl, "HEAD"], fetchEnv);
			if (fetched.exitCode === 0) commit = await resolveCommit("FETCH_HEAD");
			if (!commit) {
				// The remote is listed again: only a HEAD that names another commit, or none, now says it changed.
				const listedAgain = await git(["ls-remote", "--symref", options.repoUrl, "HEAD"]);
				if (listedAgain.exitCode === 0 && listedAgain.stdout.match(HEAD_COMMIT_LINE)?.[1] !== detachedRemoteHead) {
					const what = defaultBranch ? "default branch" : "HEAD";
					throw new SnapshotError({
						code: "io",
						message: `The ${what} of ${displayedUrl ? `"${displayedUrl}"` : "the base repository"} changed while Atomic fetched it. Nothing was checked out. Run the command again.`,
						retryable: true,
					});
				}
				throw new SnapshotError({
					code: "io",
					message: `${fetchWhat}: ${detail(fetched, true)}`,
					retryable: false,
				});
			}
		}
		if (!commit) {
			// HEAD names no commit. Without a branch or tag the remote is empty; with them, it names a branch it doesn't have.
			const listed = await gitOrThrow(
				["for-each-ref", "--format=%(refname)", "refs/remotes/origin/", "refs/tags/"],
				`Failed to list the branches and tags of the base repository in "${options.dir}"`,
			);
			const refs = listed.stdout.split("\n").filter(Boolean);
			const named = (prefix: string): string[] =>
				refs.filter((ref) => ref.startsWith(prefix)).map((ref) => ref.slice(prefix.length));
			const branches = named("refs/remotes/origin/");
			const tags = named("refs/tags/");
			if (branches.length > 0 || tags.length > 0) {
				// The example is one the caller can pass as the ref and that checks out a commit the way that ref would: a
				// branch Git can check out as a branch, or a tag no branch of that name, checking out a commit, takes first.
				const usable = async (name: string, isBranch: boolean): Promise<boolean> => {
					if (name.startsWith("-")) return false;
					if (isBranch) {
						const valid = await git(["check-ref-format", "--branch", name]);
						return valid.exitCode === 0 && (await resolveCommit(`refs/remotes/origin/${name}`)) !== undefined;
					}
					return (
						(await resolveCommit(`refs/remotes/origin/${name}`)) === undefined &&
						(await resolveCommit(`refs/tags/${name}`)) !== undefined
					);
				};
				let example: string | undefined;
				for (const [name, isBranch] of [
					...(branches.includes("main") ? [["main", true] as const] : []),
					...branches.map((name) => [name, true] as const),
					...tags.map((name) => [name, false] as const),
				]) {
					if (await usable(name, isBranch)) {
						example = name;
						break;
					}
				}
				const surface = options.surface ?? "sdk";
				const ref = snapshotOptionWords(surface).ref;
				const cli = surface === "cli";
				const suchAs =
					example === undefined
						? ""
						: `, such as ${cli ? `${ref} ${quoteShellWord(example)}` : JSON.stringify(example)}`;
				const advice =
					ref === undefined
						? ""
						: cli
							? ` Pass ${ref} with the branch, tag or commit to check out${suchAs}.`
							: ` Pass the branch, tag or commit to check out as ${ref}${suchAs}.`;
				throw new SnapshotError({
					code: "io",
					message:
						`${displayedUrl ? `The base repository "${displayedUrl}"` : "The base repository"} has ` +
						`${branches.length > 0 ? "branches" : "tags"}, but its default branch (HEAD) names a branch it doesn't ` +
						`have, so Atomic can't tell what to check out. Nothing was checked out.${advice}`,
					retryable: false,
				});
			}
		}
	} else {
		commit = await resolveCommit(`refs/remotes/origin/${options.ref}`);
		if (commit) branch = options.ref;
		else commit = (await resolveCommit(`refs/tags/${options.ref}`)) ?? (await resolveCommit(options.ref));
		if (!commit) {
			const fetched = await git(["fetch", "--quiet", options.repoUrl, options.ref], fetchEnv);
			if (fetched.exitCode === 0) commit = await resolveCommit("FETCH_HEAD");
		}
		if (!commit) {
			throw new SnapshotError({
				code: "io",
				message: `Base ref "${options.ref}" is not a branch, tag or commit of ${displayedUrl ? `"${displayedUrl}"` : "the base repository"}.`,
				retryable: false,
			});
		}
	}

	if (commit) {
		const ignoreCase = (await git(["config", "--bool", "core.ignorecase"])).stdout.trim() === "true";
		const ignoreNormalization = (await git(["config", "--bool", "core.precomposeunicode"])).stdout.trim() === "true";
		const rules = { ignoreCase, ignoreNormalization };
		if (ignoreCase || ignoreNormalization) {
			const tree = await gitOrThrow(
				["ls-tree", "-r", "-z", "--name-only", commit],
				`Failed to list the files of base ref "${options.ref ?? defaultBranch ?? commit}"`,
			);
			const candidates = findPathCollisions(tree.stdout.split("\0").filter(Boolean), rules);
			const groups = candidates.length > 0 ? await namesStoredAsOne(join(options.dir, ".git"), candidates) : [];
			if (groups.length > 0) throw pathCollisionError(groups, rules, commit);
		}
		const checkoutWhat = `Failed to check out base ref "${options.ref ?? defaultBranch ?? commit}"`;
		if (branch) {
			const track = options.originUrl ? ["--track", `origin/${branch}`] : [commit];
			await gitOrThrow(["checkout", "--quiet", "-B", branch, ...track], checkoutWhat);
		} else {
			await gitOrThrow(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit], checkoutWhat);
		}
	}

	if (defaultBranch && (await resolveCommit(`refs/remotes/origin/${defaultBranch}`))) {
		await git(["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${defaultBranch}`]);
	}
	await rm(join(options.dir, ".git", "FETCH_HEAD"), { force: true });
	await addVolumeRootExcludes(options.dir);
	// Git for Windows records the volume's temporary mount folder as `core.worktree` when it initialises a
	// repository at a volume root; every later mount of the image is at another folder.
	await git(["config", "--unset-all", "core.worktree"]);
	return { head: commit, branch: commit ? branch : undefined };
}

async function addVolumeRootExcludes(dir: string): Promise<void> {
	const wanted = volumeRootGitExcludes();
	if (wanted.length === 0) return;
	const infoDir = join(dir, ".git", "info");
	const excludePath = join(infoDir, "exclude");
	await mkdir(infoDir, { recursive: true });
	const existing = await readFile(excludePath, "utf8").catch(() => "");
	const lines = new Set(existing.split(/\r?\n/u));
	const missing = wanted.filter((entry) => !lines.has(entry));
	if (missing.length === 0) return;
	const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
	await appendFile(excludePath, `${separator}${missing.join("\n")}\n`);
}
