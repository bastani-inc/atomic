/**
 * Blockdiff worktree snapshot capture (`saveSnapshot`), read-only state verification
 * (`snapshotState`), and unified status reporting (`snapshotStatus`).
 *
 * Upholds:
 * - `NoTornSnapshot`: pre/post stat per file (up to 3 retries) + post-upload worktree re-stat
 *   before manifest publication and before reporting `saved: true`.
 * - `NoPartialSnapshotVisible`: uploads blobs -> manifest -> post-manifest existence/re-stamp ->
 *   conditional head CAS via `publishSnapshot`.
 * - `SavedImpliesDurable`: reports `saved: true` only when every object, manifest, and chain head
 *   are durably confirmed by storage, zero `omitted` entries exist, and the worktree still equals
 *   the captured state.
 * - `SingleWriterChain`: reads expected fencing generation exclusively from this worktree's own
 *   `<gitDir>/atomic-snapshot-chain.json` marker (never from caller input).
 * - `NeverSavedFromTornRestore`: refuses `save` with `restore-incomplete` while
 *   `<gitDir>/atomic-snapshot-restore.json` exists.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readlink, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type {
	BlockdiffActiveEngine,
	BlockdiffCapabilities,
	BlockdiffCreateOptions,
	BlockdiffCreateResult,
} from "@bastani/atomic-natives";
import { getAgentDir } from "../../config.js";
import { createModuleRequire } from "../../utils/module-require.js";
import { SettingsManager } from "../settings-manager.ts";
import {
	dataObjectKey,
	getManifest,
	manifestObjectKey,
	openSnapshotObjectStore,
	type PublishSnapshotBlobInput,
	publishSnapshot,
	type RawSnapshotSettingsInput,
	type ResolvedSnapshotStorageConfig,
	type SnapshotObjectStore,
	type SnapshotSessionPointer,
	sha256Bytes,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import { hasProjectTrustInputsAsync, ProjectTrustStore } from "../trust-manager.ts";
import {
	captureUnpushedCommitsBundle,
	type InspectedRepository,
	inspectRepository,
	listSpecialWorktreeEntries,
	listWorkingTreeCandidates,
	materializeRawHeadBlob,
	runGitAsync,
} from "./git-base.js";
import { chainMarkerPath, readChainMarker, readRestoreMarker, writeChainMarker } from "./markers.js";
import { compileSnapshotPathPolicy, formatCapOmissionMessage, isSafeRepoRelPath } from "./policy.js";
import {
	type BlockdiffManifestBundleRef,
	type BlockdiffManifestFileEntry,
	type BlockdiffManifestSymlinkEntry,
	type BlockdiffSnapshotManifestV2,
	MAX_WIRE_CHANGED_PATHS,
	MAX_WIRE_OMISSIONS,
	type SaveSnapshotOptions,
	SnapshotError,
	type SnapshotNotPreserved,
	type SnapshotOmission,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	type SnapshotStateOptions,
	type SnapshotStateReport,
	type SnapshotStatusOptions,
	type SnapshotStatusReport,
	toSnapshotError,
} from "./types.js";

interface NativeBlockdiffCaptureBinding {
	blockdiffProbe(directory: string): Promise<BlockdiffCapabilities>;
	blockdiffCreate(options: BlockdiffCreateOptions): Promise<BlockdiffCreateResult>;
}

const NATIVE_PACKAGE = "@bastani/atomic-natives";
let cachedCaptureNative: NativeBlockdiffCaptureBinding | undefined;

function loadNativeBlockdiffCapture(): NativeBlockdiffCaptureBinding {
	if (cachedCaptureNative !== undefined) return cachedCaptureNative;
	const binding = createModuleRequire(import.meta.url)(NATIVE_PACKAGE) as Partial<NativeBlockdiffCaptureBinding>;
	if (typeof binding.blockdiffProbe !== "function" || typeof binding.blockdiffCreate !== "function") {
		throw new Error("Atomic's native module does not export blockdiff bindings. Rebuild or reinstall Atomic.");
	}
	cachedCaptureNative = binding as NativeBlockdiffCaptureBinding;
	return cachedCaptureNative;
}

const MAX_FILE_CAPTURE_RETRIES = 3;
/** Compact `.bdiff` adds a 4 KiB header; store smaller untracked files raw to avoid 4 KiB header bloat. */
const COMPACT_BDIFF_MIN_BYTES = 8192;

interface FileStatFingerprint {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly mtimeNs: bigint;
	readonly ctimeNs: bigint;
	readonly mode: number;
	readonly nlink: bigint;
}

async function statFingerprint(absPath: string): Promise<FileStatFingerprint> {
	const st = await lstat(absPath, { bigint: true });
	return {
		dev: st.dev,
		ino: st.ino,
		size: st.size,
		mtimeNs: st.mtimeNs,
		ctimeNs: st.ctimeNs,
		mode: Number(st.mode),
		nlink: st.nlink,
	};
}

function sameFingerprint(a: FileStatFingerprint, b: FileStatFingerprint): boolean {
	return (
		a.dev === b.dev &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs &&
		a.mode === b.mode
	);
}

async function sha256FileStreaming(filePath: string): Promise<string> {
	return new Promise((resolvePromise, rejectPromise) => {
		const hash = createHash("sha256");
		const stream = createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.once("error", rejectPromise);
		stream.once("end", () => resolvePromise(hash.digest("hex")));
	});
}

function computeEnvHash(repo: InspectedRepository): string {
	return `sha256:${createHash("sha256")
		.update(`atomic-env-v2\0${process.platform}\0${process.arch}\0${repo.remotes.join("\0")}`)
		.digest("hex")}`;
}

/** Generates a random per-worktree chain identifier persisted in `<gitDir>/atomic-snapshot-chain.json`. */
export function mintWorktreeChainId(): string {
	return `wt-${randomBytes(8).toString("hex")}`;
}

/**
 * Resolves the effective chain key in priority order:
 *   1. Configured layer (`rpc > sdk > cli > env > project > global`)
 *   2. Optional session-scoped `defaultChain` (lowest-priority default for `AgentSession`)
 *   3. Existing worktree marker chain (`<gitDir>/atomic-snapshot-chain.json`)
 *   4. On `save` only (`mintIfMissing: true`), mints a fresh random `wt-<hex>` id for this worktree
 *
 * For standalone `restore` / `state` in a fresh clone with no marker and no configured chain,
 * refuses with a plain message pointing to `--chain <id>` and `atomic snapshots status`.
 */
export function resolveChainKey(options: {
	readonly config: Pick<ResolvedSnapshotStorageConfig, "chain">;
	readonly defaultChain?: string;
	readonly markerChain?: string;
	readonly mintIfMissing: boolean;
	readonly forceNewRandom?: boolean;
}): string {
	const configured = options.config.chain?.trim();
	if (configured) return configured;
	const sessionDefault = options.defaultChain?.trim();
	if (sessionDefault) return sessionDefault;
	if (!options.forceNewRandom) {
		const fromMarker = options.markerChain?.trim();
		if (fromMarker) return fromMarker;
	}
	if (options.mintIfMissing) return mintWorktreeChainId();
	throw new SnapshotError({
		code: "no-chain",
		message:
			"This checkout has no snapshot chain yet. Pass --chain <id> (or set ATOMIC_SNAPSHOTS_CHAIN); `atomic snapshots status` or the `atomic snapshots save` output in the worktree you saved from prints it.",
		retryable: false,
	});
}

function defaultWriterId(): string {
	const host =
		hostname()
			.replace(/[^A-Za-z0-9._-]/gu, "_")
			.slice(0, 48) || "host";
	return `${host}-${process.pid}-${randomUUID().slice(0, 8)}`;
}

export function computeTreeDigest(input: {
	readonly head: string;
	readonly files: readonly {
		readonly path: string;
		readonly mode: number;
		readonly targetSize: number;
		readonly targetSha256: string;
	}[];
	readonly deleted: readonly string[];
	readonly symlinks: readonly BlockdiffManifestSymlinkEntry[];
}): string {
	const hash = createHash("sha256");
	hash.update(`atomic-tree-v2\0${input.head}\0`);
	for (const del of [...input.deleted].sort()) {
		hash.update(`D\0${del}\0`);
	}
	for (const link of [...input.symlinks].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
		hash.update(`L\0${link.path}\0${link.target}\0`);
	}
	for (const file of [...input.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
		const execFlag = (file.mode & 0o111) !== 0 ? "x" : "-";
		hash.update(`F\0${file.path}\0${execFlag}\0${file.targetSize}\0${file.targetSha256}\0`);
	}
	return `sha256:${hash.digest("hex")}`;
}

function sdkOptionsToRawInput(sdk: SnapshotSdkOptions | undefined): RawSnapshotSettingsInput | undefined {
	if (!sdk) return undefined;
	return {
		...(sdk.enabled !== undefined ? { enabled: sdk.enabled } : {}),
		...(sdk.storage !== undefined ? { storage: sdk.storage } : {}),
		...(sdk.engine !== undefined ? { engine: sdk.engine } : {}),
		...(sdk.chain !== undefined ? { chain: sdk.chain } : {}),
		...(sdk.includeUntracked !== undefined ? { includeUntracked: sdk.includeUntracked } : {}),
		...(sdk.includeIgnored !== undefined ? { includeIgnored: sdk.includeIgnored } : {}),
		...(sdk.maxFileBytes !== undefined ? { maxFileBytes: sdk.maxFileBytes } : {}),
		...(sdk.maxSnapshotBytes !== undefined ? { maxSnapshotBytes: sdk.maxSnapshotBytes } : {}),
		...(sdk.exclude !== undefined ? { exclude: sdk.exclude } : {}),
		...(sdk.baseFrom !== undefined ? { baseFrom: sdk.baseFrom } : {}),
		...(sdk.cacheDir !== undefined ? { cacheDir: sdk.cacheDir } : {}),
		...(sdk.cacheMaxBytes !== undefined ? { cacheMaxBytes: sdk.cacheMaxBytes } : {}),
		...(sdk.credentialFile !== undefined ? { credentialFile: sdk.credentialFile } : {}),
		...(sdk.credential !== undefined ? { credential: sdk.credential } : {}),
	};
}

async function projectTrustAsync(cwd: string, agentDir: string): Promise<boolean> {
	if (!(await hasProjectTrustInputsAsync(cwd))) return true;
	const saved = await new ProjectTrustStore(agentDir).getAsync(cwd);
	if (saved !== null) return saved;
	const globalOnly = await SettingsManager.createAsync(cwd, agentDir, { projectTrusted: false });
	return globalOnly.getDefaultProjectTrust() === "always";
}

/** Loads SettingsManager and resolves unified snapshot configuration across all layers. */
export async function resolveEffectiveSnapshotConfig(options: {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly cli?: SnapshotSdkOptions;
	readonly sdk?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
	readonly chainOverride?: string;
	readonly requireStorageWhenEnabled?: boolean;
}): Promise<ResolvedSnapshotStorageConfig> {
	const agentDir = options.agentDir ?? getAgentDir();
	const trusted = await projectTrustAsync(options.cwd, agentDir);
	const settings = await SettingsManager.createAsync(options.cwd, agentDir, { projectTrusted: trusted });
	const cliInput = sdkOptionsToRawInput(options.cli);
	const sdkInput = sdkOptionsToRawInput(options.sdk);
	const rpcInput = sdkOptionsToRawInput(options.rpc);
	const sdkWithChain: RawSnapshotSettingsInput | undefined =
		options.chainOverride !== undefined ? { ...(sdkInput ?? {}), chain: options.chainOverride } : sdkInput;
	try {
		return settings.getSnapshotStorageConfig(
			{
				env: options.env ?? process.env,
				cwd: options.cwd,
				agentDir,
				...(cliInput ? { cli: cliInput } : {}),
				...(sdkWithChain ? { sdk: sdkWithChain } : {}),
				...(rpcInput ? { rpc: rpcInput } : {}),
			},
			{ requireStorageWhenEnabled: options.requireStorageWhenEnabled ?? true },
		);
	} catch (error) {
		throw toSnapshotError(error);
	}
}

export interface InternalSaveSnapshotOptions extends SaveSnapshotOptions {
	readonly defaultChain?: string;
	readonly cli?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
	/** Internal test hook invoked after blobs are uploaded and before manifest publication / CAS. */
	readonly onAfterBlobUpload?: () => Promise<void> | void;
}

export interface InternalSnapshotStateOptions extends SnapshotStateOptions {
	readonly defaultChain?: string;
	readonly cli?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
}

export interface InternalSnapshotStatusOptions extends SnapshotStatusOptions {
	readonly defaultChain?: string;
	readonly cli?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
}

interface ScannedFileCandidate {
	readonly relPath: string;
	readonly absPath: string;
	readonly preStat: FileStatFingerprint;
	readonly size: number;
	readonly mode: number;
	readonly executable: boolean;
	readonly targetSha256: string;
	readonly baseBlobOid?: string;
}

interface ScannedWorktree {
	readonly repo: InspectedRepository;
	readonly files: readonly ScannedFileCandidate[];
	readonly deleted: readonly string[];
	readonly symlinks: readonly BlockdiffManifestSymlinkEntry[];
	/** Size-cap omissions (`over-file-cap`, `over-snapshot-cap`): save still succeeds partially and reports these. */
	readonly capOmitted: readonly SnapshotOmission[];
	/** Blocking omissions (unreadable file/symlink, dirty submodule): save fails (`saved: false`). */
	readonly blockingOmitted: readonly SnapshotOmission[];
	/** Combined omissions (`[...blockingOmitted, ...capOmitted]`) for callers inspecting everything left out. */
	readonly omitted: readonly SnapshotOmission[];
	readonly notPreserved: readonly SnapshotNotPreserved[];
	readonly totalBytes: number;
	readonly treeDigest: string;
	readonly changedPaths: readonly string[];
}

function pushOmission(list: SnapshotOmission[], omission: SnapshotOmission): void {
	const reason = omission.reason.length <= 64 ? omission.reason : omission.reason.slice(0, 64);
	const path =
		omission.path !== undefined && omission.path.length > 1024 ? omission.path.slice(0, 1024) : omission.path;
	list.push({
		reason,
		...(path !== undefined ? { path } : {}),
		...(omission.bytes !== undefined ? { bytes: omission.bytes } : {}),
		...(omission.commits !== undefined ? { commits: omission.commits } : {}),
		...(omission.message !== undefined ? { message: omission.message } : {}),
	});
}

function sameOmissions(a: readonly SnapshotOmission[], b: readonly SnapshotOmission[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		const x = a[i]!;
		const y = b[i]!;
		if (x.reason !== y.reason || x.path !== y.path || x.bytes !== y.bytes) return false;
	}
	return true;
}

/**
 * Scans the working tree against `HEAD` under the resolved path policy and size caps, computing
 * content SHA-256 digests and stat fingerprints without mutating the worktree or uploading bytes.
 */
export async function scanWorktreeState(
	cwd: string,
	config: ResolvedSnapshotStorageConfig,
	options: { readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal } = {},
): Promise<ScannedWorktree> {
	const repo = await inspectRepository(cwd, options);
	const policy = compileSnapshotPathPolicy(config.exclude);
	const [candidates, specialEntries] = await Promise.all([
		listWorkingTreeCandidates(repo.repoRoot, repo.head, {
			includeUntracked: config.includeUntracked,
			includeIgnored: config.includeIgnored,
			env: options.env,
			signal: options.signal,
		}),
		listSpecialWorktreeEntries(repo.repoRoot, {
			includeIgnored: config.includeIgnored,
			isExcluded: (relPath) => policy.isExcluded(relPath),
			env: options.env,
			signal: options.signal,
		}),
	]);

	const deleted: string[] = [];
	for (const relPath of candidates.deleted) {
		if (!policy.isExcluded(relPath)) deleted.push(relPath);
	}

	const allCandidatePaths = new Set<string>([
		...candidates.modifiedOrAdded,
		...candidates.untracked,
		...candidates.ignored,
	]);
	const sortedCandidatePaths = [...allCandidatePaths].sort();

	const files: ScannedFileCandidate[] = [];
	const symlinks: BlockdiffManifestSymlinkEntry[] = [];
	const capOmitted: SnapshotOmission[] = [];
	const blockingOmitted: SnapshotOmission[] = [];
	const notPreserved: SnapshotNotPreserved[] = [...specialEntries];
	const notPreservedKeys = new Set<string>(specialEntries.map((e) => `${e.kind}:${e.path ?? ""}`));
	const addNotPreserved = (item: SnapshotNotPreserved): void => {
		const k = `${item.kind}:${item.path ?? ""}`;
		if (!notPreservedKeys.has(k)) {
			notPreservedKeys.add(k);
			notPreserved.push(item);
		}
	};
	let totalBytes = 0;

	for (const relPath of sortedCandidatePaths) {
		options.signal?.throwIfAborted();
		if (!isSafeRepoRelPath(relPath) || policy.isExcluded(relPath)) continue;

		const absPath = join(repo.repoRoot, relPath);
		let fp: FileStatFingerprint;
		let st: Awaited<ReturnType<typeof lstat>>;
		try {
			st = await lstat(absPath);
			fp = await statFingerprint(absPath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === "ENOENT") {
				// File vanished between git status and lstat: record deletion if tracked at HEAD, else changed-during-save.
				if (repo.headEntries.has(relPath)) deleted.push(relPath);
				continue;
			}
			pushOmission(blockingOmitted, { reason: code ? `unreadable (${code})` : "unreadable", path: relPath });
			continue;
		}

		if (st.isDirectory()) {
			// Submodule or untracked nested git directory: ignore empty dirs; note dirty submodules if tracked as gitlink.
			const headEntry = repo.headEntries.get(relPath);
			if (headEntry?.isSubmodule) {
				pushOmission(blockingOmitted, { reason: "dirty-submodule", path: relPath });
			}
			continue;
		}

		if (st.isFIFO()) {
			addNotPreserved({ kind: "fifo", path: relPath });
			continue;
		}
		if (st.isSocket()) {
			addNotPreserved({ kind: "socket", path: relPath });
			continue;
		}
		if (st.isBlockDevice() || st.isCharacterDevice()) {
			addNotPreserved({ kind: "device", path: relPath });
			continue;
		}

		if (st.isSymbolicLink()) {
			try {
				const target = await readlink(absPath);
				symlinks.push({ path: relPath, target });
			} catch (error) {
				const code = (error as NodeJS.ErrnoException)?.code;
				pushOmission(blockingOmitted, {
					reason: code ? `unreadable-symlink (${code})` : "unreadable-symlink",
					path: relPath,
				});
			}
			continue;
		}

		if (!st.isFile()) continue;

		if (fp.nlink > 1n) {
			addNotPreserved({ kind: "hard-link", path: relPath });
		}

		const size = st.size;
		if (size > config.maxFileBytes) {
			pushOmission(capOmitted, {
				reason: "over-file-cap",
				path: relPath,
				bytes: size,
				message: formatCapOmissionMessage("maxFileBytes", size, config.maxFileBytes, config.maxFileBytesSource),
			});
			continue;
		}
		if (totalBytes + size > config.maxSnapshotBytes) {
			pushOmission(capOmitted, {
				reason: "over-snapshot-cap",
				path: relPath,
				bytes: size,
				message: formatCapOmissionMessage(
					"maxSnapshotBytes",
					size,
					config.maxSnapshotBytes,
					config.maxSnapshotBytesSource,
				),
			});
			continue;
		}

		let targetSha256: string;
		try {
			targetSha256 = await sha256FileStreaming(absPath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			pushOmission(blockingOmitted, { reason: code ? `unreadable (${code})` : "unreadable", path: relPath });
			continue;
		}

		const headEntry = repo.headEntries.get(relPath);
		const mode = st.mode & 0o777;
		totalBytes += size;
		files.push({
			relPath,
			absPath,
			preStat: fp,
			size,
			mode,
			executable: (mode & 0o111) !== 0,
			targetSha256,
			baseBlobOid: headEntry && !headEntry.isSymlink && !headEntry.isSubmodule ? headEntry.oid : undefined,
		});
	}

	const treeDigest = computeTreeDigest({
		head: repo.head,
		files: files.map((f) => ({
			path: f.relPath,
			mode: f.mode,
			targetSize: f.size,
			targetSha256: f.targetSha256,
		})),
		deleted,
		symlinks,
	});

	const changedPaths = [
		...new Set([...files.map((f) => f.relPath), ...deleted, ...symlinks.map((s) => s.path)]),
	].sort();

	return {
		repo,
		files,
		deleted,
		symlinks,
		capOmitted,
		blockingOmitted,
		omitted: [...blockingOmitted, ...capOmitted],
		notPreserved,
		totalBytes,
		treeDigest,
		changedPaths,
	};
}

/** Re-verifies that HEAD and every scanned file kept its exact pre-capture stat fingerprint. */
async function verifyWorktreeUnchangedSinceScan(
	scan: ScannedWorktree,
	options: { readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal },
): Promise<string | undefined> {
	const headRes = await runGitAsync(["rev-parse", "--verify", "HEAD^{commit}"], {
		cwd: scan.repo.repoRoot,
		env: options.env,
		signal: options.signal,
	});
	if (headRes.exitCode !== 0 || headRes.stdout.toString("utf8").trim() !== scan.repo.head) {
		return "HEAD";
	}
	for (const file of scan.files) {
		try {
			const after = await statFingerprint(file.absPath);
			if (!sameFingerprint(file.preStat, after)) {
				return file.relPath;
			}
		} catch {
			return file.relPath;
		}
	}
	return undefined;
}

/** Loads and verifies a v2 manifest from snapshot storage. */
export async function loadManifestV2(
	store: SnapshotObjectStore,
	snapshotId: string,
	expectedSha256?: string,
	signal?: AbortSignal,
): Promise<BlockdiffSnapshotManifestV2> {
	const bytes = await getManifest(store, snapshotId, { expectedSha256, signal });
	if (!bytes) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot manifest "${snapshotId}" is missing from storage.`,
			retryable: false,
		});
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(new TextDecoder().decode(bytes));
	} catch (error) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot manifest "${snapshotId}" is not valid JSON.`,
			retryable: false,
			cause: error,
		});
	}
	if (typeof parsed !== "object" || parsed === null || (parsed as { version?: unknown }).version !== 2) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot manifest "${snapshotId}" has unsupported version.`,
			retryable: false,
		});
	}
	return parsed as BlockdiffSnapshotManifestV2;
}

/** Builds the tiny v2 session database pointer (`NoSnapshotDataInSessionDB`). */
export function buildSessionSnapshotPointer(
	manifest: BlockdiffSnapshotManifestV2,
	root: string,
	storageUrl: string,
	manifestKey: string,
	manifestSha256: string,
): SnapshotSessionPointer {
	return {
		version: 2,
		snapshotId: manifest.snapshotId,
		root,
		storageUrl,
		manifestKey,
		manifestSha256,
		baseFingerprint: manifest.baseFingerprint,
		head: manifest.head,
		branch: manifest.branch,
		remotes: manifest.remotes,
		engine: manifest.engine,
		envHash: manifest.envHash,
		capturedAt: manifest.createdAt,
	};
}

/**
 * Checks whether the worktree currently matches the chain head without uploading anything.
 * A clean worktree with no chain head returns `{ saved: true, snapshotId: null, chain, generation: 0 }`.
 * Returns `{ saved: false, ..., error }` instead of throwing on snapshots-off or configuration errors.
 */
export async function snapshotState(options: SnapshotStateOptions): Promise<SnapshotStateReport> {
	return snapshotStateInternal(options);
}

export async function snapshotStateInternal(options: InternalSnapshotStateOptions): Promise<SnapshotStateReport> {
	let resolvedChain = options.chain?.trim() || options.snapshots?.chain?.trim() || options.defaultChain?.trim() || "";
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: options.cwd,
			agentDir: options.agentDir,
			env: options.env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
			chainOverride: options.chain,
			requireStorageWhenEnabled: true,
		});
		if (!config.enabled) {
			return {
				saved: false,
				snapshotId: null,
				chain: config.chain ?? resolvedChain,
				omitted: [],
				changedPaths: [],
				changedCount: 0,
				error: new SnapshotError({
					code: "snapshots-off",
					message: "Snapshots are turned off. Enable them with `atomic snapshots on --storage <url>`.",
					retryable: false,
				}),
			};
		}

		const scan = await scanWorktreeState(options.cwd, config, { env: options.env, signal: options.signal });
		const localMarker = await readChainMarker(scan.repo.gitDir);
		const chain = resolveChainKey({
			config,
			defaultChain: options.defaultChain,
			markerChain: localMarker?.chain,
			mintIfMissing: false,
		});
		resolvedChain = chain;
		const restoreMarker = await readRestoreMarker(scan.repo.gitDir);
		if (restoreMarker) {
			return {
				saved: false,
				snapshotId: restoreMarker.snapshotId || null,
				chain,
				omitted: [{ reason: "restore-incomplete" }],
				changedPaths: scan.changedPaths.slice(0, MAX_WIRE_CHANGED_PATHS),
				changedCount: scan.changedPaths.length,
			};
		}

		const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
		try {
			const headState = await store.getHead(chain, { signal: options.signal });
			const wireCapOmitted = scan.capOmitted.slice(0, MAX_WIRE_OMISSIONS);
			if (!headState) {
				if (scan.blockingOmitted.length === 0 && scan.changedPaths.length === 0) {
					return {
						saved: true,
						partial: wireCapOmitted.length > 0,
						snapshotId: null,
						chain,
						generation: 0,
						omitted: wireCapOmitted,
					};
				}
				return {
					saved: false,
					snapshotId: null,
					chain,
					omitted: scan.omitted.slice(0, MAX_WIRE_OMISSIONS),
					changedPaths: scan.changedPaths.slice(0, MAX_WIRE_CHANGED_PATHS),
					changedCount: scan.changedPaths.length,
				};
			}

			const manifest = await loadManifestV2(
				store,
				headState.head.snapshotId,
				headState.head.manifestSha256,
				options.signal,
			);
			if (scan.blockingOmitted.length === 0 && scan.treeDigest === manifest.treeDigest) {
				const effectiveOmitted =
					wireCapOmitted.length > 0 ? wireCapOmitted : (manifest.omitted ?? []).slice(0, MAX_WIRE_OMISSIONS);
				return {
					saved: true,
					partial: effectiveOmitted.length > 0,
					snapshotId: headState.head.snapshotId,
					chain,
					generation: headState.head.generation,
					omitted: effectiveOmitted,
				};
			}
			return {
				saved: false,
				snapshotId: headState.head.snapshotId,
				chain,
				omitted: scan.omitted.slice(0, MAX_WIRE_OMISSIONS),
				changedPaths: scan.changedPaths.slice(0, MAX_WIRE_CHANGED_PATHS),
				changedCount: scan.changedPaths.length,
			};
		} finally {
			await store.close();
		}
	} catch (error) {
		return {
			saved: false,
			snapshotId: null,
			chain: resolvedChain,
			omitted: [],
			changedPaths: [],
			changedCount: 0,
			error: toSnapshotError(error),
		};
	}
}

/**
 * Captures the worktree at a quiescent point using Cognition's blockdiff format, uploads every
 * changed object + manifest, verifies durability and post-upload stability, and advances the
 * fenced chain head.
 */
export async function saveSnapshot(options: SaveSnapshotOptions): Promise<SnapshotSaveReport> {
	return saveSnapshotInternal(options);
}

export async function saveSnapshotInternal(options: InternalSaveSnapshotOptions): Promise<SnapshotSaveReport> {
	const started = performance.now();
	let config: ResolvedSnapshotStorageConfig;
	try {
		config = await resolveEffectiveSnapshotConfig({
			cwd: options.cwd,
			agentDir: options.agentDir,
			env: options.env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
			chainOverride: options.chain,
			requireStorageWhenEnabled: true,
		});
	} catch (error) {
		const err = toSnapshotError(error);
		return { saved: false, omitted: [], error: err, ms: Math.round(performance.now() - started) };
	}

	if (!config.enabled) {
		return {
			saved: false,
			omitted: [],
			error: new SnapshotError({
				code: "snapshots-off",
				message: "Snapshots are turned off. Enable them with `atomic snapshots on --storage <url>`.",
				retryable: false,
			}),
			ms: Math.round(performance.now() - started),
		};
	}

	let store: SnapshotObjectStore | undefined;
	let tempDir: string | undefined;
	try {
		const scan = await scanWorktreeState(options.cwd, config, { env: options.env, signal: options.signal });
		const localMarker = await readChainMarker(scan.repo.gitDir);
		const chain = resolveChainKey({
			config,
			defaultChain: options.defaultChain,
			markerChain: localMarker?.chain,
			mintIfMissing: true,
			forceNewRandom: options.newChain === true,
		});

		// Never report a torn wake as saved (`NeverSavedFromTornRestore`).
		const restoreMarker = await readRestoreMarker(scan.repo.gitDir);
		if (restoreMarker) {
			return {
				saved: false,
				omitted: [{ reason: "restore-incomplete" }],
				error: new SnapshotError({
					code: "restore-incomplete",
					message:
						"An earlier worktree restore did not finish. Re-run restore before saving so a partial worktree is never recorded.",
					retryable: false,
				}),
				ms: Math.round(performance.now() - started),
			};
		}

		// Blocking omissions (unreadable files/symlinks, dirty submodules) fail the save (`saved: false`).
		// Size-cap omissions (`over-file-cap`, `over-snapshot-cap`) proceed and produce a durable partial save (`saved: true, partial: true, omitted`).
		if (scan.blockingOmitted.length > 0) {
			const first = scan.blockingOmitted[0]!;
			return {
				saved: false,
				omitted: scan.omitted.slice(0, MAX_WIRE_OMISSIONS),
				notPreserved: scan.notPreserved,
				error: new SnapshotError({
					code: "io",
					message: `Snapshot could not be saved: ${first.reason}${first.path ? ` (${first.path})` : ""}.`,
					retryable: false,
				}),
				ms: Math.round(performance.now() - started),
			};
		}

		const wireCapOmitted = scan.capOmitted.slice(0, MAX_WIRE_OMISSIONS);
		store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
		const headState = await store.getHead(chain, { signal: options.signal });

		// Enforce SingleWriterChain fencing strictly from this worktree's own local marker.
		let expectedHeadGeneration = 0;
		let expectedEtag: string | undefined;
		let expectedGeneration: string | undefined;
		if (headState) {
			if (options.newChain === true) {
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-advanced",
					message: `Chain "${chain}" already has a live head in storage (generation ${headState.head.generation}, updated ${headState.head.updatedAt}); newChain refuses to overwrite an existing chain.`,
					retryable: false,
				});
			}
			if (
				!localMarker ||
				localMarker.chain !== chain ||
				localMarker.generation !== headState.head.generation ||
				localMarker.snapshotId !== headState.head.snapshotId ||
				localMarker.manifestSha256 !== headState.head.manifestSha256
			) {
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-advanced",
					message: `This worktree was woken on another machine at ${headState.head.updatedAt}; this machine's changes after that were not saved.`,
					retryable: false,
				});
			}
			expectedHeadGeneration = localMarker.generation;
			expectedEtag = headState.etag;
			expectedGeneration = headState.generation;

			// Unchanged fast-path: verify actual content digest AND cap-omitted list against head manifest.
			if (localMarker.treeDigest === scan.treeDigest && localMarker.snapshotId === headState.head.snapshotId) {
				const headManifest = await loadManifestV2(
					store,
					headState.head.snapshotId,
					headState.head.manifestSha256,
					options.signal,
				);
				const headOmitted = headManifest.omitted ?? [];
				if (headManifest.treeDigest === scan.treeDigest && sameOmissions(headOmitted, wireCapOmitted)) {
					return {
						saved: true,
						partial: wireCapOmitted.length > 0,
						snapshotId: headState.head.snapshotId,
						chain,
						generation: headState.head.generation,
						engine: headManifest.engine,
						uploadedBytes: 0,
						totalBytes: scan.totalBytes,
						unchanged: true,
						omitted: wireCapOmitted,
						notPreserved: scan.notPreserved,
						ms: Math.round(performance.now() - started),
					};
				}
			}
		} else if (localMarker && localMarker.chain === chain && localMarker.generation > 0) {
			if (options.newChain !== true) {
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-missing",
					message: `Chain "${chain}" head is missing from storage although this worktree holds generation ${localMarker.generation}. If this storage is new or was emptied on purpose, start a new chain: run \`atomic snapshots save --new-chain\` (or pass \`newChain: true\`), pass --chain <new id> (ATOMIC_SNAPSHOTS_CHAIN), or delete ${chainMarkerPath(scan.repo.gitDir)}.`,
					retryable: false,
				});
			}
		}

		// Create temp staging directory on the worktree's filesystem if possible (so XFS reflinks stay same-device).
		const stagingParent = join(scan.repo.gitDir, "atomic-snapshot-tmp");
		await mkdir(stagingParent, { recursive: true });
		tempDir = await mkdtemp(join(stagingParent, "save-"));

		const nativeBlockdiff = loadNativeBlockdiffCapture();
		const probe = await nativeBlockdiff.blockdiffProbe(scan.repo.repoRoot).catch(() => undefined);
		let activeEngine: BlockdiffActiveEngine = probe?.recommendedEngine ?? "content";
		if (config.engine === "content") activeEngine = "content";
		else if (config.engine === "metadata-only") activeEngine = "metadata-only";
		else if (config.engine === "clone-base") activeEngine = "clone-base";

		const manifestFiles: BlockdiffManifestFileEntry[] = [];
		const blobsToPublish: PublishSnapshotBlobInput[] = [];
		const referencedBlobKeys = new Set<string>();
		let uploadedBytes = 0;

		for (const file of scan.files) {
			options.signal?.throwIfAborted();
			let capturedEntry: BlockdiffManifestFileEntry | undefined;
			let capturedBlob: PublishSnapshotBlobInput | undefined;

			for (let attempt = 0; attempt < MAX_FILE_CAPTURE_RETRIES; attempt += 1) {
				const attemptPre = attempt === 0 ? file.preStat : await statFingerprint(file.absPath);
				const outBdiff = join(tempDir, `${randomUUID()}.bdiff`);

				let entry: BlockdiffManifestFileEntry;
				let blob: PublishSnapshotBlobInput;

				if (file.baseBlobOid) {
					const base = await materializeRawHeadBlob(scan.repo.repoRoot, scan.repo.gitDir, file.baseBlobOid, {
						env: options.env,
						signal: options.signal,
					});
					const created = await nativeBlockdiff.blockdiffCreate({
						bdiffOutput: outBdiff,
						targetFile: file.absPath,
						baseFile: base.filePath,
						engine: config.engine,
						verify: true,
					});
					activeEngine = created.engine;
					const dataSha256 = created.bdiffSha256 ?? (await sha256FileStreaming(outBdiff));
					const dataKey = dataObjectKey(dataSha256);
					entry = {
						path: file.relPath,
						encoding: "bdiff",
						dataKey,
						dataSha256,
						dataSize: created.bdiffFileBytes,
						targetSha256: file.targetSha256,
						targetSize: file.size,
						baseBlobOid: file.baseBlobOid,
						baseSha256: base.sha256,
						baseSize: base.size,
						mode: file.mode,
						executable: file.executable,
					};
					blob = {
						sha256: dataSha256,
						size: created.bdiffFileBytes,
						source: { filePath: outBdiff, size: created.bdiffFileBytes },
					};
				} else if (file.size >= COMPACT_BDIFF_MIN_BYTES) {
					const created = await nativeBlockdiff.blockdiffCreate({
						bdiffOutput: outBdiff,
						targetFile: file.absPath,
						engine: config.engine,
						verify: true,
					});
					activeEngine = created.engine;
					if (created.bdiffFileBytes < file.size) {
						const dataSha256 = created.bdiffSha256 ?? (await sha256FileStreaming(outBdiff));
						const dataKey = dataObjectKey(dataSha256);
						entry = {
							path: file.relPath,
							encoding: "bdiff",
							dataKey,
							dataSha256,
							dataSize: created.bdiffFileBytes,
							targetSha256: file.targetSha256,
							targetSize: file.size,
							baseSize: 0,
							mode: file.mode,
							executable: file.executable,
						};
						blob = {
							sha256: dataSha256,
							size: created.bdiffFileBytes,
							source: { filePath: outBdiff, size: created.bdiffFileBytes },
						};
					} else {
						await rm(outBdiff, { force: true }).catch(() => {});
						const dataKey = dataObjectKey(file.targetSha256);
						entry = {
							path: file.relPath,
							encoding: "raw",
							dataKey,
							dataSha256: file.targetSha256,
							dataSize: file.size,
							targetSha256: file.targetSha256,
							targetSize: file.size,
							baseSize: 0,
							mode: file.mode,
							executable: file.executable,
						};
						blob = {
							sha256: file.targetSha256,
							size: file.size,
							source: { filePath: file.absPath, size: file.size },
						};
					}
				} else {
					const dataKey = dataObjectKey(file.targetSha256);
					entry = {
						path: file.relPath,
						encoding: "raw",
						dataKey,
						dataSha256: file.targetSha256,
						dataSize: file.size,
						targetSha256: file.targetSha256,
						targetSize: file.size,
						baseSize: 0,
						mode: file.mode,
						executable: file.executable,
					};
					blob = {
						sha256: file.targetSha256,
						size: file.size,
						source: { filePath: file.absPath, size: file.size },
					};
				}

				const postFp = await statFingerprint(file.absPath);
				if (sameFingerprint(attemptPre, postFp)) {
					capturedEntry = entry;
					capturedBlob = blob;
					break;
				}
				await rm(outBdiff, { force: true }).catch(() => {});
			}

			if (!capturedEntry || !capturedBlob) {
				const err = new SnapshotError({
					code: "changed-during-save",
					message: `File "${file.relPath}" changed continuously during snapshot capture (retried ${MAX_FILE_CAPTURE_RETRIES} times).`,
					retryable: true,
				});
				return {
					saved: false,
					omitted: [{ reason: "changed-during-save", path: file.relPath }],
					notPreserved: scan.notPreserved,
					error: err,
					ms: Math.round(performance.now() - started),
				};
			}

			manifestFiles.push(capturedEntry);
			if (!referencedBlobKeys.has(capturedEntry.dataKey)) {
				referencedBlobKeys.add(capturedEntry.dataKey);
				blobsToPublish.push(capturedBlob);
				uploadedBytes += capturedBlob.size;
			}
		}

		// Capture unpushed local commits as a bundle if needed.
		let bundleRef: BlockdiffManifestBundleRef | undefined;
		const bundleRes = await captureUnpushedCommitsBundle(
			scan.repo.repoRoot,
			scan.repo.gitDir,
			scan.repo.head,
			tempDir,
			config.maxSnapshotBytes,
			{ env: options.env, signal: options.signal },
		);
		if (bundleRes.kind === "omitted") {
			return {
				saved: false,
				omitted: [
					{
						reason: "unpushed-bundle-too-large",
						...(bundleRes.size !== undefined ? { bytes: bundleRes.size } : {}),
						...(bundleRes.commits !== undefined ? { commits: bundleRes.commits } : {}),
					},
				],
				notPreserved: scan.notPreserved,
				ms: Math.round(performance.now() - started),
			};
		}
		if (bundleRes.kind === "bundle" && bundleRes.filePath && bundleRes.sha256 && bundleRes.size !== undefined) {
			const bundleKey = dataObjectKey(bundleRes.sha256);
			bundleRef = {
				dataKey: bundleKey,
				dataSha256: bundleRes.sha256,
				dataSize: bundleRes.size,
				...(bundleRes.baseCommit ? { baseCommit: bundleRes.baseCommit } : {}),
			};
			if (!referencedBlobKeys.has(bundleKey)) {
				referencedBlobKeys.add(bundleKey);
				blobsToPublish.push({
					sha256: bundleRes.sha256,
					size: bundleRes.size,
					source: { filePath: bundleRes.filePath, size: bundleRes.size },
				});
				uploadedBytes += bundleRes.size;
			}
		}

		const createdAt = new Date().toISOString();
		const envHash = computeEnvHash(scan.repo);
		const snapshotBody = {
			version: 2 as const,
			createdAt,
			os: process.platform,
			head: scan.repo.head,
			tree: scan.repo.tree,
			branch: scan.repo.branch,
			...(bundleRes.baseRef ? { baseRef: bundleRes.baseRef } : {}),
			remotes: scan.repo.remotes,
			baseFingerprint: scan.repo.baseFingerprint,
			engine: activeEngine,
			envHash,
			treeDigest: scan.treeDigest,
			...(bundleRef ? { bundle: bundleRef } : {}),
			files: manifestFiles,
			deleted: scan.deleted,
			symlinks: scan.symlinks,
			...(wireCapOmitted.length > 0 ? { omitted: wireCapOmitted } : {}),
			notPreserved: scan.notPreserved,
			blobs: [...referencedBlobKeys].sort(),
		};
		const contentDigest = sha256Bytes(new TextEncoder().encode(`${JSON.stringify(snapshotBody)}\0${randomUUID()}`));
		const snapshotId = `snap-${contentDigest.slice(0, 32)}`;
		const manifest: BlockdiffSnapshotManifestV2 = {
			...snapshotBody,
			snapshotId,
		};
		const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));

		// Upload blobs -> post-upload worktree re-stat -> manifest PUT -> post-manifest re-stamp -> head CAS.
		const targetManifestKey = manifestObjectKey(snapshotId);
		const verifiedStore: SnapshotObjectStore = {
			storageType: store.storageType,
			url: store.url,
			usesHostCredential: store.usesHostCredential,
			putIfAbsent: async (key, data, putOpts) => {
				if (key === targetManifestKey) {
					if (options.onAfterBlobUpload) {
						await options.onAfterBlobUpload();
					}
					const changedPath = await verifyWorktreeUnchangedSinceScan(scan, {
						env: options.env,
						signal: options.signal,
					});
					if (changedPath !== undefined) {
						throw new SnapshotError({
							code: "changed-during-save",
							message: `Worktree changed at "${changedPath}" during snapshot upload; chain head was not advanced.`,
							retryable: true,
						});
					}
				}
				return store!.putIfAbsent(key, data, putOpts);
			},
			get: (key, opts) => store!.get(key, opts),
			getToFile: (key, dest, opts) => store!.getToFile(key, dest, opts),
			head: (key, opts) => store!.head(key, opts),
			touch: (key, opts) => store!.touch(key, opts),
			list: (prefix, opts) => store!.list(prefix, opts),
			listPage: (prefix, opts) => store!.listPage(prefix, opts),
			deleteMany: (targets, opts) => store!.deleteMany(targets, opts),
			getHead: (chainId, opts) => store!.getHead(chainId, opts),
			compareAndSwapHead: (chainId, headVal, opts) => store!.compareAndSwapHead(chainId, headVal, opts),
			close: () => store!.close(),
		};

		const published = await publishSnapshot(verifiedStore, {
			snapshotId,
			blobs: blobsToPublish,
			manifestBytes,
			chain: {
				chainId: chain,
				writerId: defaultWriterId(),
				baseFingerprint: scan.repo.baseFingerprint,
				expectedHeadGeneration,
				expectedEtag,
				expectedGeneration,
				updatedAt: createdAt,
			},
			signal: options.signal,
		});

		const nextGeneration = published.headGeneration ?? expectedHeadGeneration + 1;
		await writeChainMarker(scan.repo.gitDir, {
			version: 1,
			chain,
			...(config.storage ? { storageUrl: config.storage } : {}),
			generation: nextGeneration,
			snapshotId,
			manifestSha256: published.manifestSha256,
			baseFingerprint: scan.repo.baseFingerprint,
			head: scan.repo.head,
			treeDigest: scan.treeDigest,
			engine: activeEngine,
			updatedAt: createdAt,
			...(wireCapOmitted.length > 0 ? { omitted: wireCapOmitted } : {}),
		});

		// Final re-stat after CAS so a write racing the CAS never reports `saved: true`.
		const lateChanged = await verifyWorktreeUnchangedSinceScan(scan, {
			env: options.env,
			signal: options.signal,
		});
		if (lateChanged !== undefined) {
			const err = new SnapshotError({
				code: "changed-during-save",
				message: `Worktree changed at "${lateChanged}" while finalizing snapshot save.`,
				retryable: true,
			});
			return {
				saved: false,
				omitted: [{ reason: "changed-during-save", path: lateChanged }],
				notPreserved: scan.notPreserved,
				error: err,
				ms: Math.round(performance.now() - started),
			};
		}

		return {
			saved: true,
			partial: wireCapOmitted.length > 0,
			snapshotId,
			chain,
			generation: nextGeneration,
			engine: activeEngine,
			uploadedBytes: published.uploadedBlobs > 0 ? uploadedBytes : 0,
			totalBytes: scan.totalBytes,
			unchanged: false,
			omitted: wireCapOmitted,
			notPreserved: scan.notPreserved,
			ms: Math.round(performance.now() - started),
		};
	} catch (error) {
		const err = toSnapshotError(error);
		const omitted: SnapshotOmission[] = err.code === "changed-during-save" ? [{ reason: "changed-during-save" }] : [];
		return {
			saved: false,
			omitted,
			error: err,
			ms: Math.round(performance.now() - started),
		};
	} finally {
		if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		if (store) await store.close().catch(() => {});
	}
}

/**
 * Returns the unified snapshot status report (used by SDK `snapshotStatus()`, `session.snapshots.status()`,
 * RPC `get_state.snapshots`, and `atomic snapshots status`).
 */
export async function snapshotStatus(options: SnapshotStatusOptions = {}): Promise<SnapshotStatusReport> {
	return snapshotStatusInternal(options);
}

export async function snapshotStatusInternal(
	options: InternalSnapshotStatusOptions = {},
): Promise<SnapshotStatusReport> {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;

	let config: ResolvedSnapshotStorageConfig;
	try {
		config = await resolveEffectiveSnapshotConfig({
			cwd,
			agentDir,
			env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
			requireStorageWhenEnabled: false,
		});
	} catch (error) {
		const err = toSnapshotError(error);
		return {
			enabled: false,
			source: "default",
			engine: "auto",
			configError: { code: err.code, message: err.message },
		};
	}

	let availableEngine: BlockdiffActiveEngine | undefined;
	let fsType: string | undefined;
	try {
		const probed = await loadNativeBlockdiffCapture().blockdiffProbe(cwd);
		availableEngine = probed.recommendedEngine;
		fsType = probed.fsType;
	} catch {
		// Directory may not exist or be unreadable; leave probe fields undefined.
	}

	let last: SnapshotStatusReport["last"];
	let markerChain: string | undefined;
	try {
		const repo = await inspectRepository(cwd, { env });
		const marker = await readChainMarker(repo.gitDir);
		if (marker) {
			markerChain = marker.chain;
			last = {
				snapshotId: marker.snapshotId,
				savedAt: marker.updatedAt,
				generation: marker.generation,
				...(marker.engine ? { engine: marker.engine } : {}),
				...(marker.omitted && marker.omitted.length > 0 ? { omitted: marker.omitted } : {}),
			};
		}
	} catch {
		// Not a git repo or unborn HEAD: `last` stays undefined.
	}

	const configError =
		config.enabled && !config.storage
			? {
					code: "no-storage" as const,
					message:
						"Snapshots are enabled, but no snapshot storage URL is configured. Set snapshots.storage, ATOMIC_SNAPSHOTS_STORAGE, or pass --snapshots-storage <url>.",
				}
			: undefined;

	const effectiveChain = config.chain ?? options.defaultChain ?? markerChain;
	const effectiveChainSource = config.chain !== undefined ? config.chainSource : "default";

	return {
		enabled: config.enabled,
		source: config.enabledSource,
		...(config.storage ? { storage: config.storage } : {}),
		...(config.storageType ? { storageType: config.storageType } : {}),
		storageSource: config.storageSource,
		...(effectiveChain ? { chain: effectiveChain } : {}),
		chainSource: effectiveChainSource,
		engine: config.engine,
		engineSource: config.engineSource,
		...(availableEngine ? { availableEngine } : {}),
		...(fsType ? { fsType } : {}),
		includeUntracked: config.includeUntracked,
		includeIgnored: config.includeIgnored,
		maxFileBytes: config.maxFileBytes,
		maxFileBytesSource: config.maxFileBytesSource,
		maxSnapshotBytes: config.maxSnapshotBytes,
		maxSnapshotBytesSource: config.maxSnapshotBytesSource,
		...(config.credentialSummary
			? { credential: config.credentialSummary }
			: config.credentialFile
				? { credential: { type: "file", source: "file" as const } }
				: {}),
		...(last ? { last } : {}),
		...(configError ? { configError } : {}),
	};
}

/** Optional helper used by benchmarks and tests to inspect a staging temp path. */
export function snapshotTempRoot(): string {
	return tmpdir();
}
