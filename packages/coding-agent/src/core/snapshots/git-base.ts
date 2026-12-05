/**
 * Git repository inspection, raw blob base materialization (`git cat-file blob`, never
 * smudge/CRLF/LFS filtered), unpushed-commits bundle capture, and 4-step base acquisition
 * (`local ODB` -> `snapshots.baseFrom` -> process git fetch -> manifest bundle).
 */

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, type Dirent } from "node:fs";
import { lstat, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import type { SnapshotObjectStore } from "../snapshot-storage/index.js";
import { sanitizeRemoteUrl, toPosixRelPath } from "./policy.js";
import { type BlockdiffSnapshotManifestV2, SnapshotError, type SnapshotNotPreserved } from "./types.js";

export interface GitCommandResult {
	readonly stdout: Buffer;
	readonly stderr: string;
	readonly exitCode: number;
}

/**
 * Runs a Git command asynchronously, preserving the process's own git environment
 * (`GIT_CONFIG_COUNT`, credential helpers, `url.*.insteadOf`) while preventing interactive prompts.
 */
export function runGitAsync(
	args: readonly string[],
	options: {
		readonly cwd: string;
		readonly env?: NodeJS.ProcessEnv;
		readonly signal?: AbortSignal;
	},
): Promise<GitCommandResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (options.signal?.aborted) {
			rejectPromise(options.signal.reason ?? new Error("Aborted"));
			return;
		}
		const child = spawn("git", args, {
			cwd: options.cwd,
			env: {
				...(options.env ?? process.env),
				GIT_TERMINAL_PROMPT: "0",
			},
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

		const onAbort = (): void => {
			child.kill("SIGTERM");
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.once("error", (err) => {
			options.signal?.removeEventListener("abort", onAbort);
			rejectPromise(
				new SnapshotError({
					code: "io",
					message: `Failed to execute git ${args[0] ?? ""}: ${err.message}`,
					retryable: false,
					cause: err,
				}),
			);
		});

		child.once("close", (code) => {
			options.signal?.removeEventListener("abort", onAbort);
			if (options.signal?.aborted) {
				rejectPromise(options.signal.reason ?? new Error("Aborted"));
				return;
			}
			resolvePromise({
				stdout: Buffer.concat(stdoutChunks),
				stderr: Buffer.concat(stderrChunks).toString("utf8").trim(),
				exitCode: code ?? 1,
			});
		});
	});
}

export interface HeadTreeEntry {
	readonly path: string;
	readonly mode: string;
	readonly oid: string;
	readonly isSymlink: boolean;
	readonly isSubmodule: boolean;
}

export interface InspectedRepository {
	readonly repoRoot: string;
	readonly gitDir: string;
	readonly head: string;
	readonly tree: string;
	readonly branch: string | null;
	readonly remotes: readonly string[];
	readonly remoteNames: readonly string[];
	readonly baseFingerprint: string;
	readonly headEntries: ReadonlyMap<string, HeadTreeEntry>;
}

/**
 * Inspects a Git worktree and returns its HEAD commit, tree OID, branch, credential-stripped
 * remotes, deterministic `baseFingerprint`, and the complete `HEAD` blob map.
 */
export async function inspectRepository(
	cwd: string,
	options: { readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal } = {},
): Promise<InspectedRepository> {
	const topRes = await runGitAsync(["rev-parse", "--show-toplevel", "--git-dir"], {
		cwd,
		env: options.env,
		signal: options.signal,
	});
	if (topRes.exitCode !== 0) {
		throw new SnapshotError({
			code: "not-a-repository",
			message: `"${cwd}" is not inside a Git repository (${topRes.stderr || "git rev-parse failed"}).`,
			retryable: false,
		});
	}
	const topLines = topRes.stdout.toString("utf8").trim().split(/\r?\n/u);
	const repoRoot = resolve(topLines[0] ?? cwd);
	const rawGitDir = topLines[1] ?? ".git";
	const gitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(cwd, rawGitDir);

	const headRes = await runGitAsync(["rev-parse", "--verify", "HEAD^{commit}"], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	if (headRes.exitCode !== 0) {
		throw new SnapshotError({
			code: "unborn-head",
			message: `Repository "${repoRoot}" has no commits yet (unborn HEAD); make an initial commit before saving a snapshot.`,
			retryable: false,
		});
	}
	const head = headRes.stdout.toString("utf8").trim();

	const treeRes = await runGitAsync(["rev-parse", "--verify", `${head}^{tree}`], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	if (treeRes.exitCode !== 0) {
		throw new SnapshotError({
			code: "io",
			message: `Failed to resolve tree for HEAD ${head}: ${treeRes.stderr}`,
			retryable: false,
		});
	}
	const tree = treeRes.stdout.toString("utf8").trim();

	const branchRes = await runGitAsync(["symbolic-ref", "--short", "-q", "HEAD"], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	const branch = branchRes.exitCode === 0 ? branchRes.stdout.toString("utf8").trim() || null : null;

	const remoteRes = await runGitAsync(["remote", "-v"], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	const remoteUrls = new Set<string>();
	const remoteNames = new Set<string>();
	if (remoteRes.exitCode === 0) {
		for (const line of remoteRes.stdout.toString("utf8").split(/\r?\n/u)) {
			const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/u);
			if (match) {
				remoteNames.add(match[1]!);
				const clean = sanitizeRemoteUrl(match[2]!);
				if (clean) remoteUrls.add(clean);
			}
		}
	}

	const lsRes = await runGitAsync(["ls-tree", "-r", "-z", head], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	if (lsRes.exitCode !== 0) {
		throw new SnapshotError({
			code: "io",
			message: `Failed to list HEAD tree for ${head}: ${lsRes.stderr}`,
			retryable: false,
		});
	}
	const headEntries = new Map<string, HeadTreeEntry>();
	const rawText = lsRes.stdout.toString("utf8");
	for (const record of rawText.split("\0")) {
		if (!record) continue;
		const tab = record.indexOf("\t");
		if (tab < 0) continue;
		const meta = record.slice(0, tab).split(" ");
		const mode = meta[0] ?? "";
		const oid = meta[2] ?? "";
		const relPath = toPosixRelPath(record.slice(tab + 1));
		if (!relPath || !oid) continue;
		headEntries.set(relPath, {
			path: relPath,
			mode,
			oid,
			isSymlink: mode === "120000",
			isSubmodule: mode === "160000",
		});
	}

	const baseFingerprint = `sha256:${createHash("sha256")
		.update(`atomic-blockdiff-base-v2\0${head}\0${tree}`)
		.digest("hex")}`;

	return {
		repoRoot,
		gitDir,
		head,
		tree,
		branch,
		remotes: [...remoteUrls].sort(),
		remoteNames: [...remoteNames].sort(),
		baseFingerprint,
		headEntries,
	};
}

export interface WorkingTreeCandidates {
	/** Tracked paths modified, added, or type-changed compared to HEAD. */
	readonly modifiedOrAdded: readonly string[];
	/** Tracked paths deleted from the working tree compared to HEAD. */
	readonly deleted: readonly string[];
	/** Untracked (non-ignored) paths when `includeUntracked` is true. */
	readonly untracked: readonly string[];
	/** Ignored paths when `includeIgnored` is true. */
	readonly ignored: readonly string[];
}

/**
 * Enumerates every working tree path that differs from `HEAD` plus untracked/ignored files
 * according to the configured path policy.
 */
export async function listWorkingTreeCandidates(
	repoRoot: string,
	head: string,
	options: {
		readonly includeUntracked: boolean;
		readonly includeIgnored: boolean;
		readonly env?: NodeJS.ProcessEnv;
		readonly signal?: AbortSignal;
	},
): Promise<WorkingTreeCandidates> {
	// `git diff-index --name-status -z <head>` compares HEAD directly against the working tree.
	// Wait: `git diff --name-status -z <head>` catches both staged and unstaged changes vs HEAD!
	const diffRes = await runGitAsync(["diff", "--name-status", "--no-renames", "-z", head], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	if (diffRes.exitCode !== 0) {
		throw new SnapshotError({
			code: "io",
			message: `Failed to diff working tree against HEAD: ${diffRes.stderr}`,
			retryable: false,
		});
	}

	const modifiedOrAdded = new Set<string>();
	const deleted = new Set<string>();
	const diffTokens = diffRes.stdout.toString("utf8").split("\0");
	for (let i = 0; i + 1 < diffTokens.length; i += 2) {
		const status = diffTokens[i]!;
		const relPath = toPosixRelPath(diffTokens[i + 1]!);
		if (!status || !relPath) continue;
		if (status.startsWith("D")) {
			deleted.add(relPath);
		} else {
			modifiedOrAdded.add(relPath);
		}
	}

	const untracked = new Set<string>();
	if (options.includeUntracked) {
		const uRes = await runGitAsync(["ls-files", "--others", "--exclude-standard", "-z"], {
			cwd: repoRoot,
			env: options.env,
			signal: options.signal,
		});
		if (uRes.exitCode !== 0) {
			throw new SnapshotError({
				code: "io",
				message: `Failed to list untracked files: ${uRes.stderr}`,
				retryable: false,
			});
		}
		for (const raw of uRes.stdout.toString("utf8").split("\0")) {
			const relPath = toPosixRelPath(raw);
			if (relPath) untracked.add(relPath);
		}
	}

	const ignored = new Set<string>();
	if (options.includeIgnored) {
		const iRes = await runGitAsync(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], {
			cwd: repoRoot,
			env: options.env,
			signal: options.signal,
		});
		if (iRes.exitCode !== 0) {
			throw new SnapshotError({
				code: "io",
				message: `Failed to list ignored files: ${iRes.stderr}`,
				retryable: false,
			});
		}
		for (const raw of iRes.stdout.toString("utf8").split("\0")) {
			const relPath = toPosixRelPath(raw);
			if (relPath) ignored.add(relPath);
		}
	}

	return {
		modifiedOrAdded: [...modifiedOrAdded].sort(),
		deleted: [...deleted].sort(),
		untracked: [...untracked].sort(),
		ignored: [...ignored].sort(),
	};
}

/**
 * Walks the worktree with `readdir(..., { withFileTypes: true })` (skipping `.git`, nested repos,
 * and gitignored directories when `!includeIgnored`) to detect special non-regular filesystem
 * entries (FIFOs, Unix sockets, block/character devices) that `git ls-files` silently ignores.
 */
export async function listSpecialWorktreeEntries(
	repoRoot: string,
	options: {
		readonly includeIgnored: boolean;
		readonly isExcluded: (relPath: string) => boolean;
		readonly env?: NodeJS.ProcessEnv;
		readonly signal?: AbortSignal;
	},
): Promise<readonly SnapshotNotPreserved[]> {
	const ignoredDirs = new Set<string>();
	const ignoredFiles = new Set<string>();
	if (!options.includeIgnored) {
		const igRes = await runGitAsync(
			["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
			{ cwd: repoRoot, env: options.env, signal: options.signal },
		);
		if (igRes.exitCode === 0) {
			for (const raw of igRes.stdout.toString("utf8").split("\0")) {
				if (!raw) continue;
				const isDir = raw.endsWith("/");
				const clean = toPosixRelPath(isDir ? raw.slice(0, -1) : raw);
				if (!clean) continue;
				if (isDir) ignoredDirs.add(clean);
				else ignoredFiles.add(clean);
			}
		}
	}

	const found: SnapshotNotPreserved[] = [];
	const queue: string[] = [""];

	while (queue.length > 0) {
		options.signal?.throwIfAborted();
		const relDir = queue.pop()!;
		const absDir = relDir ? join(repoRoot, relDir) : repoRoot;
		let entries: Dirent[];
		try {
			entries = await readdir(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const dirent of entries) {
			const name = String(dirent.name);
			if (name === ".git") continue;
			const relPath = relDir ? `${relDir}/${name}` : name;
			if (options.isExcluded(relPath)) continue;

			if (dirent.isDirectory()) {
				if (!options.includeIgnored && ignoredDirs.has(relPath)) continue;
				try {
					await stat(join(absDir, name, ".git"));
					continue;
				} catch {
					// Not a nested git repository; descend into it.
				}
				queue.push(relPath);
				continue;
			}

			if (!options.includeIgnored && ignoredFiles.has(relPath)) continue;

			if (dirent.isFIFO()) {
				found.push({ kind: "fifo", path: relPath });
			} else if (dirent.isSocket()) {
				found.push({ kind: "socket", path: relPath });
			} else if (dirent.isBlockDevice() || dirent.isCharacterDevice()) {
				found.push({ kind: "device", path: relPath });
			} else if (!dirent.isFile() && !dirent.isSymbolicLink()) {
				try {
					const st = await lstat(join(absDir, name));
					if (st.isFIFO()) found.push({ kind: "fifo", path: relPath });
					else if (st.isSocket()) found.push({ kind: "socket", path: relPath });
					else if (st.isBlockDevice() || st.isCharacterDevice()) found.push({ kind: "device", path: relPath });
				} catch {
					// Entry vanished during scan.
				}
			}
		}
	}

	found.sort((a, b) => ((a.path ?? "") < (b.path ?? "") ? -1 : (a.path ?? "") > (b.path ?? "") ? 1 : 0));
	return found;
}

export interface MaterializedBaseBlob {
	readonly filePath: string;
	readonly size: number;
	readonly sha256: string;
}

/**
 * Materializes the exact raw git blob bytes (`git cat-file blob`, never smudge/CRLF/LFS filtered)
 * into `<gitDir>/atomic-snapshot-bases/<2>/<oid>` on the worktree's own filesystem so CoW
 * filesystems (XFS `reflink=1`, btrfs) can share extents between base and worktree files.
 */
export async function materializeRawHeadBlob(
	repoRoot: string,
	gitDir: string,
	blobOid: string,
	options: { readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal } = {},
): Promise<MaterializedBaseBlob> {
	if (!/^[0-9a-f]{40,64}$/iu.test(blobOid)) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Invalid Git blob OID "${blobOid}".`,
			retryable: false,
		});
	}
	const baseDir = join(gitDir, "atomic-snapshot-bases", blobOid.slice(0, 2));
	const finalPath = join(baseDir, blobOid);
	const shaPath = `${finalPath}.sha256`;

	// Fast path: cached base blob + its sidecar SHA-256 already exist on this worktree's filesystem.
	try {
		const [st, shaRaw] = await Promise.all([
			stat(finalPath),
			open(shaPath, "r").then(async (h) => {
				try {
					return (await h.readFile("utf8")).trim();
				} finally {
					await h.close();
				}
			}),
		]);
		if (st.isFile() && /^[0-9a-f]{64}$/u.test(shaRaw)) {
			return { filePath: finalPath, size: st.size, sha256: shaRaw };
		}
	} catch {
		// Cache miss: materialize from git ODB below.
	}

	await mkdir(baseDir, { recursive: true });
	const tmpPath = join(baseDir, `.tmp-${blobOid}-${process.pid}-${randomUUID()}`);

	const { size, sha256 } = await new Promise<{ size: number; sha256: string }>((resolvePromise, rejectPromise) => {
		const child = spawn("git", ["cat-file", "blob", blobOid], {
			cwd: repoRoot,
			env: { ...(options.env ?? process.env), GIT_TERMINAL_PROMPT: "0" },
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const hash = createHash("sha256");
		const out = createWriteStream(tmpPath, { flags: "wx", mode: 0o600 });
		let totalBytes = 0;
		const stderrChunks: Buffer[] = [];
		let settled = false;

		const fail = (err: unknown): void => {
			if (settled) return;
			settled = true;
			out.destroy();
			void unlink(tmpPath).catch(() => {});
			rejectPromise(err);
		};

		const onAbort = (): void => {
			child.kill("SIGTERM");
			fail(options.signal?.reason ?? new Error("Aborted"));
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });

		child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
		child.stdout.on("data", (chunk: Buffer) => {
			totalBytes += chunk.byteLength;
			hash.update(chunk);
			if (!out.write(chunk)) {
				child.stdout.pause();
				out.once("drain", () => child.stdout.resume());
			}
		});
		out.on("error", (err) => fail(err));
		child.on("error", (err) => fail(err));

		let childCode: number | null = null;
		let stdoutEnded = false;
		const maybeFinish = (): void => {
			if (settled || childCode === null || !stdoutEnded) return;
			options.signal?.removeEventListener("abort", onAbort);
			if (childCode !== 0) {
				const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
				fail(
					new SnapshotError({
						code: "base-unavailable",
						message: `Failed to read raw base blob ${blobOid} from Git: ${stderr || `exit ${childCode}`}`,
						retryable: false,
					}),
				);
				return;
			}
			out.end(() => {
				if (settled) return;
				settled = true;
				resolvePromise({ size: totalBytes, sha256: hash.digest("hex") });
			});
		};

		child.stdout.on("end", () => {
			stdoutEnded = true;
			maybeFinish();
		});
		child.on("close", (code) => {
			childCode = code ?? 1;
			maybeFinish();
		});
	});

	try {
		await rename(tmpPath, finalPath);
	} catch {
		await unlink(tmpPath).catch(() => {});
	}
	const tmpSha = `${shaPath}.${process.pid}.${randomUUID()}.tmp`;
	const h = await open(tmpSha, "wx", 0o600);
	try {
		await h.writeFile(`${sha256}\n`, "utf8");
		await h.sync();
	} finally {
		await h.close();
	}
	await rename(tmpSha, shaPath).catch(() => unlink(tmpSha).catch(() => {}));

	return { filePath: finalPath, size, sha256 };
}

export interface UnpushedBundleCaptureResult {
	readonly kind: "none" | "bundle" | "omitted";
	readonly filePath?: string;
	readonly size?: number;
	readonly sha256?: string;
	readonly commits?: number;
}

/**
 * Captures local commits not yet present on any remote tracking ref as a compact Git bundle so
 * another machine can materialize the base commit even when the user has not pushed.
 */
export async function captureUnpushedCommitsBundle(
	repoRoot: string,
	head: string,
	tempDir: string,
	maxBytes: number,
	options: { readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal } = {},
): Promise<UnpushedBundleCaptureResult> {
	const countRes = await runGitAsync(["rev-list", "--count", head, "--not", "--remotes"], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	if (countRes.exitCode !== 0) return { kind: "none" };
	const unpushedCount = Number.parseInt(countRes.stdout.toString("utf8").trim(), 10);
	if (!Number.isFinite(unpushedCount) || unpushedCount <= 0) {
		return { kind: "none" };
	}

	const bundlePath = join(tempDir, `unpushed-${head.slice(0, 12)}.bundle`);
	// `git bundle create` requires a symbolic ref name (`HEAD`), not a raw commit OID.
	const bundleRes = await runGitAsync(["bundle", "create", bundlePath, "HEAD", "--not", "--remotes"], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	if (bundleRes.exitCode !== 0) {
		// Repository might have zero remote refs at all: bundle full HEAD history.
		const fullRes = await runGitAsync(["bundle", "create", bundlePath, "HEAD"], {
			cwd: repoRoot,
			env: options.env,
			signal: options.signal,
		});
		if (fullRes.exitCode !== 0) {
			return { kind: "omitted", commits: unpushedCount };
		}
	}

	const st = await stat(bundlePath);
	if (st.size > maxBytes) {
		await unlink(bundlePath).catch(() => {});
		return { kind: "omitted", size: st.size, commits: unpushedCount };
	}

	const hash = createHash("sha256");
	const handle = await open(bundlePath, "r");
	try {
		const buf = Buffer.alloc(256 * 1024);
		for (;;) {
			const { bytesRead } = await handle.read(buf, 0, buf.length, null);
			if (bytesRead === 0) break;
			hash.update(buf.subarray(0, bytesRead));
		}
	} finally {
		await handle.close();
	}
	return {
		kind: "bundle",
		filePath: bundlePath,
		size: st.size,
		sha256: hash.digest("hex"),
		commits: unpushedCount,
	};
}

/**
 * Ensures `manifest.head` exists in the local repository's Git object database, trying in order:
 * 1. Already present locally (`git cat-file -e <head>^{commit}`)
 * 2. Each local repository in `baseFrom`
 * 3. Configured Git remotes using the process's own Git environment (inheriting credential helpers / `insteadOf`)
 * 4. The manifest's unpushed-commits bundle in snapshot storage (verified by SHA-256)
 *
 * Refuses with `SnapshotError("base-unavailable")` if the exact commit cannot be obtained.
 */
export async function acquireBaseCommit(
	repoRoot: string,
	manifest: BlockdiffSnapshotManifestV2,
	options: {
		readonly baseFrom: readonly string[];
		readonly store: SnapshotObjectStore;
		readonly tempDir: string;
		readonly env?: NodeJS.ProcessEnv;
		readonly signal?: AbortSignal;
	},
): Promise<void> {
	const head = manifest.head;
	const hasCommit = async (): Promise<boolean> => {
		const check = await runGitAsync(["cat-file", "-e", `${head}^{commit}`], {
			cwd: repoRoot,
			env: options.env,
			signal: options.signal,
		});
		return check.exitCode === 0;
	};

	if (await hasCommit()) return;

	const tried: string[] = ["local git object store"];

	// 2. Local baseFrom repositories (e.g., host's read-only clone source)
	for (const sourceRepo of options.baseFrom) {
		tried.push(`baseFrom:${sourceRepo}`);
		const res = await runGitAsync(["fetch", "--no-tags", sourceRepo, head], {
			cwd: repoRoot,
			env: options.env,
			signal: options.signal,
		});
		if (res.exitCode === 0 && (await hasCommit())) return;
	}

	// 3. Process's own configured remotes (preserving credential helpers and url.*.insteadOf)
	const remotesRes = await runGitAsync(["remote"], {
		cwd: repoRoot,
		env: options.env,
		signal: options.signal,
	});
	const localRemotes =
		remotesRes.exitCode === 0
			? remotesRes.stdout
					.toString("utf8")
					.split(/\r?\n/u)
					.map((r) => r.trim())
					.filter(Boolean)
			: [];
	for (const remote of localRemotes) {
		tried.push(`remote:${remote}`);
		const res = await runGitAsync(["fetch", "--no-tags", remote, head], {
			cwd: repoRoot,
			env: options.env,
			signal: options.signal,
		});
		if (res.exitCode === 0 && (await hasCommit())) return;
	}

	// 4. Manifest's unpushed commits bundle (SHA-256 verified before unbundling)
	if (manifest.bundle) {
		tried.push(`snapshot-bundle:${manifest.bundle.dataKey}`);
		const bundlePath = join(options.tempDir, `restore-bundle-${head.slice(0, 12)}.bundle`);
		const found = await options.store.getToFile(manifest.bundle.dataKey, bundlePath, {
			expectedSha256: manifest.bundle.dataSha256,
			signal: options.signal,
		});
		if (found) {
			try {
				await runGitAsync(["fetch", "--no-tags", bundlePath, "HEAD"], {
					cwd: repoRoot,
					env: options.env,
					signal: options.signal,
				});
				if (await hasCommit()) return;
			} finally {
				await unlink(bundlePath).catch(() => {});
			}
		}
	}

	throw new SnapshotError({
		code: "base-unavailable",
		message: `Base commit ${head} is not available locally and could not be fetched (tried: ${tried.join(", ")}). Push the commit or configure snapshots.baseFrom, then restore again.`,
		retryable: false,
	});
}
