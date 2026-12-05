/**
 * Devin-model disk-image worktree snapshot capture (`saveSnapshot`), prepared-base lifecycle
 * (`prepareSnapshotBase`, `ensureSnapshotBase`, `initSnapshotWorktree`), generation history
 * (`listSnapshotGenerations`), read-only state (`snapshotState`), and status (`snapshotStatus`).
 *
 * Manifest v3 stores `.bdiff` range data as fixed logical-bucket content-addressed chunks
 * (default 8 MiB, 4 KiB-aligned, per-chunk zstd level 1) so unchanged regions across generations
 * are stored once, wakes reassemble in parallel for one `blockdiffApply`, and rollback/fork
 * share chunks safely under `publishSnapshot`'s four store rules.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BlockdiffActiveEngine } from "@bastani/atomic-natives";
import { getAgentDir } from "../../config.js";
import { SettingsManager } from "../settings-manager.ts";
import {
	DEFAULT_SNAPSHOT_GRACE_SECONDS,
	getManifest,
	manifestObjectKey,
	openSnapshotObjectStore,
	type PublishSnapshotBlobInput,
	parseAllowedSettingsSources,
	publishSnapshot,
	type RawSnapshotSettingsInput,
	type ResolvedSnapshotStorageConfig,
	type SnapshotObjectStore,
	type SnapshotRemovedSettingNotice,
	type SnapshotSessionPointer,
	sha256Bytes,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import { hasProjectTrustInputsAsync, ProjectTrustStore } from "../trust-manager.ts";
import {
	buildAndUploadSnapshotBase,
	buildCompactBaseBlobFromLocalImage,
	ensureLocalBaseImage,
	loadBaseRefFromStore,
} from "./base-image.js";
import { materializeSingleChunkFromBdiff, runBounded, splitBdiffIntoAlignedChunks } from "./bdiff-chunks.js";
import { sha256FdStreaming, sha256FileStreaming } from "./compression.js";
import {
	cloneImageReflinkOrCopy,
	fdatasyncFile,
	formatBytesHuman,
	imageExtensionForFormat,
	platformImageFormat,
	readBackingFileStamp,
	readFdStatStamp,
	resolveMountController,
	sameBackingFileStamp,
	supportsTurnEndSnapshots,
	withQuiescedImage,
} from "./image-platform.js";
import {
	chainMarkerPath,
	readChainMarker,
	readRestoreMarker,
	registerMountBinding,
	resolveWorktreeStateDir,
	writeChainMarker,
} from "./markers.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import {
	type BlockdiffImageBaseRef,
	type BlockdiffImageManifestV3,
	type BlockdiffManifestChunk,
	type EnsureSnapshotBaseOptions,
	type InitSnapshotWorktreeOptions,
	type ListSnapshotGenerationsOptions,
	type PrepareSnapshotBaseOptions,
	type SaveSnapshotOptions,
	SnapshotError,
	type SnapshotGenerationRecord,
	type SnapshotHeadSummary,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	type SnapshotStateOptions,
	type SnapshotStateReport,
	type SnapshotStatusOptions,
	type SnapshotStatusReport,
	toSnapshotError,
} from "./types.js";

/** Generates a random per-worktree chain identifier persisted in `chain.json`. */
export function mintWorktreeChainId(): string {
	return `wt-${randomBytes(8).toString("hex")}`;
}

/**
 * Resolves the effective chain key in priority order:
 *   1. Configured layer (`rpc > sdk > cli > env > project > global`)
 *   2. Optional session-scoped `defaultChain` (lowest-priority default for `AgentSession`)
 *   3. Existing worktree marker chain (`chain.json`) unless `forceNewRandom` is set
 *   4. On `save` only (`mintIfMissing: true`), mints a fresh random `wt-<hex>` id for this worktree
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

function sdkOptionsToRawInput(sdk: SnapshotSdkOptions | undefined): RawSnapshotSettingsInput | undefined {
	if (!sdk) return undefined;
	return {
		...(sdk.enabled !== undefined ? { enabled: sdk.enabled } : {}),
		...(sdk.storage !== undefined ? { storage: sdk.storage } : {}),
		...(sdk.engine !== undefined ? { engine: sdk.engine } : {}),
		...(sdk.chain !== undefined ? { chain: sdk.chain } : {}),
		...(sdk.imageSizeBytes !== undefined ? { imageSizeBytes: sdk.imageSizeBytes } : {}),
		...(sdk.maxDiffBytes !== undefined ? { maxDiffBytes: sdk.maxDiffBytes } : {}),
		...(sdk.chunkSizeBytes !== undefined ? { chunkSizeBytes: sdk.chunkSizeBytes } : {}),
		...(sdk.compression !== undefined ? { compression: sdk.compression } : {}),
		...(sdk.keepGenerations !== undefined ? { keepGenerations: sdk.keepGenerations } : {}),
		...(sdk.baseCacheDir !== undefined ? { baseCacheDir: sdk.baseCacheDir } : {}),
		...(sdk.imageDir !== undefined ? { imageDir: sdk.imageDir } : {}),
		...(sdk.mountHelper !== undefined ? { mountHelper: sdk.mountHelper } : {}),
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

/** Loads SettingsManager (unless disabled by `ATOMIC_SETTINGS_SOURCES`) and resolves unified snapshot configuration. */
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
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const allowedSources = parseAllowedSettingsSources(env);
	const readDiskSettings =
		allowedSources === undefined || allowedSources.has("global") || allowedSources.has("project");
	let settings: SettingsManager;
	if (readDiskSettings) {
		const trusted =
			allowedSources === undefined || allowedSources.has("project")
				? await projectTrustAsync(options.cwd, agentDir)
				: false;
		settings = await SettingsManager.createAsync(options.cwd, agentDir, { projectTrusted: trusted });
	} else {
		settings = SettingsManager.inMemory();
	}
	const cliInput = sdkOptionsToRawInput(options.cli);
	const sdkInput = sdkOptionsToRawInput(options.sdk);
	const rpcInput = sdkOptionsToRawInput(options.rpc);
	const sdkWithChain: RawSnapshotSettingsInput | undefined =
		options.chainOverride !== undefined ? { ...(sdkInput ?? {}), chain: options.chainOverride } : sdkInput;
	try {
		return settings.getSnapshotStorageConfig(
			{
				env,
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
	readonly onBeforeManifestPut?: () => Promise<void> | void;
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

/** Loads and validates a v3 chunked disk-image manifest from storage (verifying its SHA-256). */
export async function loadImageManifestV3(
	store: SnapshotObjectStore,
	snapshotId: string,
	expectedSha256?: string,
	signal?: AbortSignal,
): Promise<BlockdiffImageManifestV3> {
	const raw = await getManifest(store, snapshotId, { expectedSha256, signal });
	if (!raw) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot manifest "${snapshotId}" is missing from storage.`,
			retryable: false,
		});
	}
	let parsed: Partial<BlockdiffImageManifestV3>;
	try {
		parsed = JSON.parse(new TextDecoder().decode(raw)) as Partial<BlockdiffImageManifestV3>;
	} catch (error) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot manifest "${snapshotId}" is not valid JSON.`,
			retryable: false,
			cause: error,
		});
	}
	if (
		parsed.version !== 3 ||
		parsed.snapshotId !== snapshotId ||
		typeof parsed.os !== "string" ||
		typeof parsed.imageFormat !== "string" ||
		typeof parsed.imageBytes !== "number" ||
		!parsed.base ||
		typeof parsed.base.baseId !== "string" ||
		typeof parsed.base.rawSha256 !== "string" ||
		typeof parsed.base.compactKey !== "string" ||
		!parsed.diff ||
		typeof parsed.diff.chunkSizeBytes !== "number" ||
		!Array.isArray(parsed.diff.chunks)
	) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot manifest "${snapshotId}" does not match chunked disk-image schema v3.`,
			retryable: false,
		});
	}
	return parsed as BlockdiffImageManifestV3;
}

/** Normalizes chronological chain history records, falling back to the head itself if absent. */
export function extractChainHistory(
	headManifest: BlockdiffImageManifestV3,
	headGeneration: number,
	headManifestSha256: string,
): readonly SnapshotGenerationRecord[] {
	const prior = (headManifest.history ?? []).filter(
		(r) => !(r.generation === headGeneration && r.snapshotId === headManifest.snapshotId),
	);
	return [
		...prior,
		{
			generation: headGeneration,
			snapshotId: headManifest.snapshotId,
			manifestKey: manifestObjectKey(headManifest.snapshotId),
			manifestSha256: headManifestSha256,
			baseId: headManifest.base.baseId,
			dataBytes: headManifest.diff.storedBytes,
			diffDataBytes: headManifest.diff.diffDataBytes,
			createdAt: headManifest.createdAt,
			...(headManifest.attestation !== undefined ? { attestation: headManifest.attestation } : {}),
			...(headManifest.rolledBackFromGeneration !== undefined
				? { rolledBackFromGeneration: headManifest.rolledBackFromGeneration }
				: {}),
			...(headManifest.forkedFrom !== undefined ? { forkedFrom: headManifest.forkedFrom } : {}),
		},
	];
}

export function buildHeadSummary(
	headState: {
		readonly head: {
			readonly generation: number;
			readonly snapshotId: string;
			readonly manifestSha256: string;
			readonly updatedAt: string;
		};
	},
	headManifest: BlockdiffImageManifestV3,
): SnapshotHeadSummary {
	return {
		generation: headState.head.generation,
		snapshotId: headState.head.snapshotId,
		manifestSha256: headState.head.manifestSha256,
		baseId: headManifest.base.baseId,
		updatedAt: headState.head.updatedAt,
		...(headManifest.attestation !== undefined ? { attestation: headManifest.attestation } : {}),
	};
}

export function formatHeadAdvancedMessage(options: {
	readonly chain: string;
	readonly headGeneration: number;
	readonly expectedGeneration: number;
	readonly headUpdatedAt?: string;
}): string {
	const when = options.headUpdatedAt ? `, updated ${options.headUpdatedAt}` : "";
	return (
		`Chain "${options.chain}" moved ahead on another machine (store head is generation ${options.headGeneration}${when}; ` +
		`this worktree is at generation ${options.expectedGeneration}). ` +
		`Your local changes are untouched in this worktree and were not saved to "${options.chain}". ` +
		`Run \`atomic snapshots fork --new-chain\` to save this worktree as generation 1 of a new chain, ` +
		`or move your local changes aside and run \`atomic snapshots restore\` to switch to generation ${options.headGeneration}.`
	);
}

/** Appends a new generation record and applies optional `keepGenerations` retention cap. */
export function appendGenerationHistory(
	prior: readonly SnapshotGenerationRecord[],
	next: SnapshotGenerationRecord,
	keepGenerations?: number,
): readonly SnapshotGenerationRecord[] {
	const combined = [...prior, next];
	if (keepGenerations !== undefined && combined.length > keepGenerations) {
		return combined.slice(combined.length - keepGenerations);
	}
	return combined;
}

/** Builds the tiny session-DB pointer (`custom/atomic.snapshot`, zero snapshot payload in SQLite/Postgres). */
export function buildSessionSnapshotPointer(
	manifest: BlockdiffImageManifestV3,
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
		baseFingerprint: manifest.base.rawSha256,
		head: manifest.base.head ?? manifest.base.baseId,
		branch: null,
		remotes: manifest.base.repoUrl ? [manifest.base.repoUrl] : [],
		engine: manifest.engine,
		envHash: manifest.base.envHash,
		capturedAt: manifest.createdAt,
	};
}

/**
 * Lists every retained generation on a chain (`atomic snapshots list --json`), requiring only
 * hot-path read permissions (no `list` permission needed).
 */
export async function listSnapshotGenerations(options: ListSnapshotGenerationsOptions = {}): Promise<{
	readonly chain: string;
	readonly head?: SnapshotHeadSummary;
	readonly generations: readonly SnapshotGenerationRecord[];
}> {
	const cwd = resolve(options.cwd ?? process.cwd());
	const config = await resolveEffectiveSnapshotConfig({
		cwd,
		agentDir: options.agentDir,
		env: options.env,
		sdk: options.snapshots,
		chainOverride: options.chain,
		requireStorageWhenEnabled: false,
	});
	if (!config.storage) {
		throw new SnapshotError({
			code: "no-storage",
			message: "Configure snapshots.storage (or pass --storage <url>) to list snapshot generations.",
			retryable: false,
		});
	}
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd);
	const localMarker = await readChainMarker(stateDir);
	const chain = resolveChainKey({
		config,
		markerChain: localMarker?.chain,
		mintIfMissing: false,
	});
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
	try {
		const headState = await store.getHead(chain, { signal: options.signal });
		if (!headState) {
			return { chain, generations: [] };
		}
		const headManifest = await loadImageManifestV3(
			store,
			headState.head.snapshotId,
			headState.head.manifestSha256,
			options.signal,
		);
		return {
			chain,
			head: buildHeadSummary(headState, headManifest),
			generations: extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256),
		};
	} finally {
		await store.close();
	}
}

/**
 * Builds, uploads, and locally caches a prepared repository disk-image base (`atomic snapshots base create`).
 */
export async function prepareSnapshotBase(
	options: PrepareSnapshotBaseOptions,
): Promise<{ readonly base: BlockdiffImageBaseRef; readonly localBasePath: string }> {
	const config = await resolveEffectiveSnapshotConfig({
		cwd: process.cwd(),
		agentDir: options.agentDir,
		env: options.env,
		sdk: options.snapshots,
		requireStorageWhenEnabled: false,
	});
	if (!config.storage) {
		throw new SnapshotError({
			code: "no-storage",
			message: "Configure snapshots.storage (or pass --storage <url>) before creating a prepared base.",
			retryable: false,
		});
	}
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
	try {
		return await buildAndUploadSnapshotBase(store, {
			baseCacheDir: config.baseCacheDir,
			imageSizeBytes: options.imageSizeBytes ?? config.imageSizeBytes,
			compression: config.compression,
			repoUrl: options.repoUrl,
			ref: options.ref,
			setup: options.setup,
			sourceImagePath: options.sourceImagePath,
			envHash: options.envHash,
			blueprintHash: options.blueprintHash,
			mountController: options.mountController ?? options.snapshots?.mountController,
			env: options.env,
			signal: options.signal,
		});
	} finally {
		await store.close();
	}
}

/**
 * Ensures a prepared base (`baseId`) is downloaded, SHA-256 verified, and cached read-only locally
 * (`atomic snapshots base ensure <baseId>`).
 */
export async function ensureSnapshotBase(
	options: EnsureSnapshotBaseOptions,
): Promise<{ readonly base: BlockdiffImageBaseRef; readonly localBasePath: string; readonly cacheHit: boolean }> {
	const config = await resolveEffectiveSnapshotConfig({
		cwd: process.cwd(),
		agentDir: options.agentDir,
		env: options.env,
		sdk: options.snapshots,
		requireStorageWhenEnabled: false,
	});
	if (!config.storage) {
		throw new SnapshotError({
			code: "no-storage",
			message: "Configure snapshots.storage (or pass --storage <url>) before ensuring a prepared base.",
			retryable: false,
		});
	}
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
	try {
		const base = await loadBaseRefFromStore(store, options.baseId, options.signal);
		const localFormat = platformImageFormat();
		if (base.os !== process.platform || base.imageFormat !== localFormat) {
			throw new SnapshotError({
				code: "os-mismatch",
				message: `Prepared base "${base.baseId}" is for ${base.os} (${base.imageFormat}) and cannot be used on ${process.platform} (${localFormat}).`,
				retryable: false,
			});
		}
		const ensured = await ensureLocalBaseImage(store, base, {
			baseCacheDir: config.baseCacheDir,
			verifyBase: options.verifyBase,
			onProgress: options.onProgress,
			signal: options.signal,
		});
		return { base, localBasePath: ensured.filePath, cacheHit: ensured.cacheHit };
	} finally {
		await store.close();
	}
}

/**
 * Initializes a snapshot-enabled worktree at `options.cwd` by reflink-cloning the prepared base
 * `options.baseId`, mounting it at `options.cwd`, and writing its initial `chain.json` marker.
 */
export async function initSnapshotWorktree(options: InitSnapshotWorktreeOptions): Promise<{
	readonly chain: string;
	readonly base: BlockdiffImageBaseRef;
	readonly imagePath: string;
	readonly mountPoint: string;
	readonly usedReflink: boolean;
	readonly baseCacheHit: boolean;
}> {
	const mountPoint = resolve(options.cwd);
	const config = await resolveEffectiveSnapshotConfig({
		cwd: mountPoint,
		agentDir: options.agentDir,
		env: options.env,
		sdk: options.snapshots,
		chainOverride: options.chain,
		requireStorageWhenEnabled: false,
	});
	if (!config.storage) {
		throw new SnapshotError({
			code: "no-storage",
			message: "Configure snapshots.storage (or pass --storage <url>) before initializing a snapshot worktree.",
			retryable: false,
		});
	}
	const format = platformImageFormat();
	const controller = resolveMountController({
		mountController: options.mountController ?? options.snapshots?.mountController,
		mountHelper: config.mountHelper,
	});
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
	try {
		const base = await loadBaseRefFromStore(store, options.baseId, options.signal);
		if (base.os !== process.platform || base.imageFormat !== format) {
			throw new SnapshotError({
				code: "os-mismatch",
				message: `Prepared base "${base.baseId}" is for ${base.os} (${base.imageFormat}) and cannot be initialized on ${process.platform} (${format}).`,
				retryable: false,
			});
		}
		const ensured = await ensureLocalBaseImage(store, base, {
			baseCacheDir: config.baseCacheDir,
			onProgress: options.onProgress,
			signal: options.signal,
		});

		const { worktreeId, stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint);
		await mkdir(stateDir, { recursive: true });
		const imagePath = options.imagePath
			? resolve(options.imagePath)
			: join(stateDir, `worktree${imageExtensionForFormat(format)}`);
		const cloned = await cloneImageReflinkOrCopy(ensured.filePath, imagePath, { mode: 0o600 });
		await mkdir(mountPoint, { recursive: true });
		await controller.mount({ imagePath, mountPoint, format, signal: options.signal });

		const chain = resolveChainKey({ config, mintIfMissing: true });
		await writeChainMarker(stateDir, {
			version: 2,
			worktreeId,
			chain,
			storageUrl: config.storage,
			generation: 0,
			snapshotId: "",
			manifestSha256: "",
			baseId: base.baseId,
			baseRawSha256: base.rawSha256,
			imagePath,
			mountPoint,
			imageFormat: format,
			imageBytes: base.imageBytes,
			updatedAt: new Date().toISOString(),
		});
		await registerMountBinding(config.imageDir, mountPoint, worktreeId);

		return {
			chain,
			base,
			imagePath,
			mountPoint,
			usedReflink: cloned.usedReflink,
			baseCacheHit: ensured.cacheHit,
		};
	} finally {
		await store.close();
	}
}

/**
 * Checks whether the worktree's chain marker matches the remote chain head without creating a diff.
 * Returns a report rather than throwing on `snapshots-off` or configuration errors.
 */
export async function snapshotState(options: SnapshotStateOptions): Promise<SnapshotStateReport> {
	return snapshotStateInternal(options);
}

export async function snapshotStateInternal(options: InternalSnapshotStateOptions): Promise<SnapshotStateReport> {
	const mountPoint = resolve(options.cwd);
	let resolvedChain = options.chain?.trim() || options.snapshots?.chain?.trim() || options.defaultChain?.trim() || "";
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: mountPoint,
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

		const { stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint);
		const localMarker = await readChainMarker(stateDir);
		const chain = resolveChainKey({
			config,
			defaultChain: options.defaultChain,
			markerChain: localMarker?.chain,
			mintIfMissing: false,
		});
		resolvedChain = chain;

		const restoreMarker = await readRestoreMarker(stateDir);
		if (restoreMarker) {
			return {
				saved: false,
				snapshotId: restoreMarker.snapshotId || null,
				chain,
				...(localMarker?.baseId ? { baseId: localMarker.baseId } : {}),
				omitted: [{ reason: "restore-incomplete" }],
				changedPaths: [],
				changedCount: 0,
			};
		}

		const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
		try {
			const headState = await store.getHead(chain, { signal: options.signal });
			if (!headState) {
				if (!localMarker || localMarker.generation === 0) {
					return {
						saved: true,
						snapshotId: null,
						chain,
						generation: 0,
						...(localMarker?.baseId ? { baseId: localMarker.baseId } : {}),
					};
				}
				return {
					saved: false,
					snapshotId: localMarker.snapshotId || null,
					chain,
					baseId: localMarker.baseId,
					omitted: [],
					changedPaths: [],
					changedCount: 0,
				};
			}
			const headManifest = await loadImageManifestV3(
				store,
				headState.head.snapshotId,
				headState.head.manifestSha256,
				options.signal,
			).catch(() => undefined);
			const headSummary = headManifest ? buildHeadSummary(headState, headManifest) : undefined;
			const matchesHead =
				localMarker !== undefined &&
				localMarker.chain === chain &&
				localMarker.generation === headState.head.generation &&
				localMarker.snapshotId === headState.head.snapshotId &&
				localMarker.manifestSha256 === headState.head.manifestSha256;
			if (matchesHead) {
				return {
					saved: true,
					snapshotId: headState.head.snapshotId,
					chain,
					generation: headState.head.generation,
					baseId: localMarker.baseId,
					...(headSummary ? { head: headSummary } : {}),
				};
			}
			return {
				saved: false,
				snapshotId: headState.head.snapshotId,
				chain,
				...(localMarker?.baseId
					? { baseId: localMarker.baseId }
					: headManifest
						? { baseId: headManifest.base.baseId }
						: {}),
				...(headSummary ? { head: headSummary } : {}),
				omitted: [],
				changedPaths: [],
				changedCount: 0,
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
 * Quiesces the worktree's sparse disk image, computes `.bdiff` against its prepared base, splits
 * into fixed logical-bucket content-addressed chunks (~8 MiB, zstd level 1), deduplicates
 * unchanged chunks against the current chain head, re-stamps the base and reused chunks under
 * `publishSnapshot`'s four store rules, and advances the fenced chain head with history.
 */
export async function saveSnapshot(options: SaveSnapshotOptions): Promise<SnapshotSaveReport> {
	return saveSnapshotInternal(options);
}

export async function saveSnapshotInternal(options: InternalSaveSnapshotOptions): Promise<SnapshotSaveReport> {
	const started = performance.now();
	const mountPoint = resolve(options.cwd);

	let config: ResolvedSnapshotStorageConfig;
	try {
		config = await resolveEffectiveSnapshotConfig({
			cwd: mountPoint,
			agentDir: options.agentDir,
			env: options.env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
			chainOverride: options.chain,
			requireStorageWhenEnabled: true,
		});
	} catch (error) {
		return { saved: false, omitted: [], error: toSnapshotError(error), ms: Math.round(performance.now() - started) };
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

	const format = platformImageFormat();
	const controller = resolveMountController({
		mountController: options.mountController ?? options.snapshots?.mountController,
		mountHelper: config.mountHelper,
	});
	const hasExplicitCheckpointHost = Boolean(
		config.mountHelper || options.mountController?.checkpoint || options.snapshots?.mountController?.checkpoint,
	);
	let store: SnapshotObjectStore | undefined;
	let tempDir: string | undefined;

	try {
		const { worktreeId, stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint);
		await mkdir(stateDir, { recursive: true });
		const localMarker = await readChainMarker(stateDir);
		const restoreMarker = await readRestoreMarker(stateDir);

		if (restoreMarker) {
			return {
				saved: false,
				omitted: [{ reason: "restore-incomplete" }],
				error: new SnapshotError({
					code: "restore-incomplete",
					message:
						"An earlier worktree restore did not finish. Re-run restore before saving so a partial image is never recorded.",
					retryable: false,
				}),
				ms: Math.round(performance.now() - started),
			};
		}

		const chain = resolveChainKey({
			config,
			defaultChain: options.defaultChain,
			markerChain: localMarker?.chain,
			mintIfMissing: true,
			forceNewRandom: options.newChain === true,
		});

		const imagePath = options.imagePath ? resolve(options.imagePath) : localMarker?.imagePath;
		if (!imagePath) {
			throw new SnapshotError({
				code: "not-mounted",
				message: `No disk image is initialized for "${mountPoint}". Run \`atomic snapshots init --base <baseId>\` or pass an explicit imagePath.`,
				retryable: false,
			});
		}

		store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
		const headState = await store.getHead(chain, { signal: options.signal });

		// Enforce single-writer ABA fencing (`chain`, `generation`, `snapshotId`, `manifestSha256`).
		let expectedHeadGeneration = 0;
		let expectedEtag: string | undefined;
		let expectedGeneration: string | undefined;
		let headManifest: BlockdiffImageManifestV3 | undefined;

		if (headState) {
			if (options.newChain === true) {
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-advanced",
					headGeneration: headState.head.generation,
					expectedGeneration: 0,
					headUpdatedAt: headState.head.updatedAt,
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
				const expectedGen = localMarker?.chain === chain ? localMarker.generation : 0;
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-advanced",
					headGeneration: headState.head.generation,
					expectedGeneration: expectedGen,
					headUpdatedAt: headState.head.updatedAt,
					message: formatHeadAdvancedMessage({
						chain,
						headGeneration: headState.head.generation,
						expectedGeneration: expectedGen,
						headUpdatedAt: headState.head.updatedAt,
					}),
					retryable: false,
				});
			}
			expectedHeadGeneration = localMarker.generation;
			expectedEtag = headState.etag;
			expectedGeneration = headState.generation;
			headManifest = await loadImageManifestV3(
				store,
				headState.head.snapshotId,
				headState.head.manifestSha256,
				options.signal,
			);
		} else if (localMarker && localMarker.chain === chain && localMarker.generation > 0) {
			if (options.newChain !== true) {
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-missing",
					expectedGeneration: localMarker.generation,
					message: `Chain "${chain}" head is missing from storage although this worktree holds generation ${localMarker.generation}. If this storage is new or was emptied on purpose, start a new chain: run \`atomic snapshots save --new-chain\` (or pass \`newChain: true\`), pass --chain <new id> (ATOMIC_SNAPSHOTS_CHAIN), or delete ${chainMarkerPath(stateDir)}.`,
					retryable: false,
				});
			}
		}

		// Resolve base metadata + verified local base image path.
		const targetBaseId = options.baseId ?? localMarker?.baseId ?? headManifest?.base.baseId;
		if (!targetBaseId && !options.baseImagePath) {
			throw new SnapshotError({
				code: "base-unavailable",
				message:
					"No prepared base image is associated with this worktree. Initialize with `atomic snapshots init --base <baseId>` or pass `baseId`.",
				retryable: false,
			});
		}

		let baseRef: BlockdiffImageBaseRef;
		let localBasePath: string;
		if (targetBaseId) {
			if (headManifest && headManifest.base.baseId === targetBaseId) {
				baseRef = {
					version: 1,
					os: headManifest.os,
					arch: headManifest.arch,
					imageFormat: headManifest.imageFormat,
					createdAt: headManifest.createdAt,
					...headManifest.base,
				};
			} else {
				baseRef = await loadBaseRefFromStore(store, targetBaseId, options.signal);
			}
			if (options.baseImagePath) {
				localBasePath = resolve(options.baseImagePath);
			} else {
				const ensured = await ensureLocalBaseImage(store, baseRef, {
					baseCacheDir: config.baseCacheDir,
					signal: options.signal,
				});
				localBasePath = ensured.filePath;
			}
		} else {
			const built = await buildAndUploadSnapshotBase(store, {
				baseCacheDir: config.baseCacheDir,
				imageSizeBytes: config.imageSizeBytes,
				compression: config.compression,
				sourceImagePath: resolve(options.baseImagePath!),
				mountController: controller,
				env: options.env,
				signal: options.signal,
			});
			baseRef = built.base;
			localBasePath = built.localBasePath;
		}

		const tmpRoot = join(dirname(imagePath), ".atomic-save-tmp");
		await mkdir(tmpRoot, { recursive: true });
		tempDir = await mkdtemp(join(tmpRoot, "save-"));

		const releaseMount = options.reason === "release" || options.keepMounted === false;
		const keepMountedAfterSave = options.keepMounted ?? options.reason !== "release";
		const rawBdiffPath = join(tempDir, `diff-${randomUUID()}.bdiff`);
		const native = loadNativeBlockdiff();
		const nextGenNumber = expectedHeadGeneration + 1;

		const preMountedRawOnly = Boolean(
			options.imagePath &&
				options.mountController === undefined &&
				options.snapshots?.mountController === undefined &&
				!config.mountHelper &&
				!(typeof controller.isMounted === "function" ? await controller.isMounted(mountPoint) : false),
		);
		const diffResult = await (preMountedRawOnly
			? (async () => {
					await fdatasyncFile(imagePath);
					const pre = await readBackingFileStamp(imagePath);
					const created = await native.blockdiffCreate({
						bdiffOutput: rawBdiffPath,
						targetFile: imagePath,
						baseFile: localBasePath,
						engine: config.engine,
						verify: true,
					});
					const post = await readBackingFileStamp(imagePath);
					if (!sameBackingFileStamp(pre, post)) {
						throw new SnapshotError({
							code: "changed-during-save",
							message: `Backing image "${imagePath}" changed during blockdiff creation; chain head was not advanced.`,
							retryable: true,
						});
					}
					const targetRawSha256 = options.verifyTarget
						? (await sha256FileStreaming(imagePath, options.signal)).sha256
						: undefined;
					return { created, targetRawSha256, attestation: undefined as unknown };
				})()
			: withQuiescedImage(
					controller,
					{
						imagePath,
						mountPoint,
						format,
						chain,
						generation: nextGenNumber,
						baseId: baseRef.baseId,
						signal: options.signal,
					},
					{ releaseMount, keepMountedAfterSave, strictCheckpoint: hasExplicitCheckpointHost },
					async (target) => {
						if (target.fd !== undefined) {
							const pre = await readFdStatStamp(target.fd);
							const created = await native.blockdiffCreate({
								bdiffOutput: rawBdiffPath,
								targetFd: target.fd,
								baseFile: localBasePath,
								engine: config.engine,
								verify: true,
							});
							const post = await readFdStatStamp(target.fd);
							if (!sameBackingFileStamp(pre, post)) {
								throw new SnapshotError({
									code: "changed-during-save",
									message: `Checkpoint descriptor fd:${target.fd} changed during blockdiff creation; chain head was not advanced.`,
									retryable: true,
								});
							}
							const targetRawSha256 = options.verifyTarget
								? (await sha256FdStreaming(target.fd, options.signal)).sha256
								: undefined;
							return { created, targetRawSha256, attestation: target.attestation };
						}
						const targetPath = target.path ?? imagePath;
						const pre = await readBackingFileStamp(targetPath);
						const created = await native.blockdiffCreate({
							bdiffOutput: rawBdiffPath,
							targetFile: targetPath,
							baseFile: localBasePath,
							engine: config.engine,
							verify: true,
						});
						const post = await readBackingFileStamp(targetPath);
						if (!sameBackingFileStamp(pre, post)) {
							throw new SnapshotError({
								code: "changed-during-save",
								message: `Backing image "${targetPath}" changed during blockdiff creation; chain head was not advanced.`,
								retryable: true,
							});
						}
						const targetRawSha256 = options.verifyTarget
							? (await sha256FileStreaming(targetPath, options.signal)).sha256
							: undefined;
						return { created, targetRawSha256, attestation: target.attestation };
					},
				));

		const { created, targetRawSha256, attestation } = diffResult;
		const engineReason = created.engineReason ?? created.fallbackReason;
		const rawBdiffSha256 = created.bdiffSha256 ?? (await sha256FileStreaming(rawBdiffPath, options.signal)).sha256;
		const rawBdiffBytes = created.bdiffFileBytes;

		if (rawBdiffBytes > config.maxDiffBytes) {
			throw new SnapshotError({
				code: "image-too-large",
				message:
					`Snapshot diff is ${formatBytesHuman(rawBdiffBytes)}, exceeding snapshots.maxDiffBytes ` +
					`(${formatBytesHuman(config.maxDiffBytes)}, ${config.maxDiffBytesSource}). ` +
					"Raise snapshots.maxDiffBytes or clean large temporary files inside the worktree.",
				retryable: false,
			});
		}

		// Unchanged fast-path: identical raw .bdiff + identical base against the current head manifest.
		if (
			headState &&
			headManifest &&
			headManifest.base.rawSha256 === baseRef.rawSha256 &&
			headManifest.diff.rawBdiffSha256 === rawBdiffSha256
		) {
			const baseAlive = await store.touch(baseRef.compactKey, {
				expectedSha256: baseRef.compactSha256,
				signal: options.signal,
			});
			if (baseAlive) {
				const effectiveAttestation = attestation !== undefined ? attestation : headManifest.attestation;
				return {
					saved: true,
					partial: false,
					snapshotId: headState.head.snapshotId,
					chain,
					generation: headState.head.generation,
					baseId: baseRef.baseId,
					engine: created.engine,
					...(engineReason ? { engineReason } : {}),
					compression: config.compression,
					diffDataBytes: created.diffDataBytes,
					uploadedBytes: 0,
					totalBytes: created.targetSize,
					unchanged: true,
					...(effectiveAttestation !== undefined ? { attestation: effectiveAttestation } : {}),
					omitted: [],
					notPreserved: [],
					ms: Math.round(performance.now() - started),
				};
			}
		}

		// Split `.bdiff` into fixed logical-bucket chunks (reusing unchanged chunks from `headManifest`!).
		const split = await splitBdiffIntoAlignedChunks(rawBdiffPath, {
			tempDir,
			chunkSizeBytes: config.chunkSizeBytes,
			compression: config.compression,
			previousChunks:
				headManifest && headManifest.diff.chunkSizeBytes === config.chunkSizeBytes
					? headManifest.diff.chunks
					: undefined,
			concurrency: 16,
			signal: options.signal,
		});

		if (split.totalStoredBytes > config.maxDiffBytes) {
			throw new SnapshotError({
				code: "image-too-large",
				message:
					`Chunked snapshot diff is ${formatBytesHuman(split.totalStoredBytes)}, exceeding snapshots.maxDiffBytes ` +
					`(${formatBytesHuman(config.maxDiffBytes)}, ${config.maxDiffBytesSource}). Raise snapshots.maxDiffBytes to allow larger snapshots.`,
				retryable: false,
			});
		}

		// Re-stamp `base.compactKey` and every reused chunk under the four store rules.
		// Any object whose `touch` returns false is rebuilt and added to `blobsToPublish` before manifest PUT.
		const storeRef = store;
		let effectiveBase = baseRef;
		const restampTrackers: {
			readonly key: string;
			readonly sha256: string;
			readonly size: number;
			stampMs: number | undefined;
			readonly rebuildPath: () => Promise<string>;
		}[] = [];
		const blobsToPublish: PublishSnapshotBlobInput[] = [];
		const publishedKeys = new Set<string>();
		let newBytesUploaded = 0;

		const addBlobToPublish = (sha256: string, size: number, filePath: string): void => {
			if (publishedKeys.has(sha256)) return;
			publishedKeys.add(sha256);
			blobsToPublish.push({ sha256, size, source: { filePath, size } });
			newBytesUploaded += size;
		};

		// 1. Base object Rule 1 check
		const baseTouched = await storeRef.touch(effectiveBase.compactKey, {
			expectedSha256: effectiveBase.compactSha256,
			signal: options.signal,
		});
		if (baseTouched) {
			const meta = await storeRef.head(effectiveBase.compactKey, { signal: options.signal });
			restampTrackers.push({
				key: effectiveBase.compactKey,
				sha256: effectiveBase.compactSha256,
				size: effectiveBase.compactBytes,
				stampMs: meta?.lastModified ? meta.lastModified.getTime() : undefined,
				rebuildPath: async () =>
					(
						await buildCompactBaseBlobFromLocalImage(
							localBasePath,
							tempDir!,
							effectiveBase.compactEncoding === "bdiff+zstd" ? "zstd" : "none",
							options.signal,
						)
					).uploadPath,
			});
		} else {
			const rebuilt = await buildCompactBaseBlobFromLocalImage(
				localBasePath,
				tempDir,
				effectiveBase.compactEncoding === "bdiff+zstd" ? "zstd" : "none",
				options.signal,
			);
			effectiveBase = {
				...effectiveBase,
				compactKey: rebuilt.compactKey,
				compactSha256: rebuilt.compactSha256,
				compactBytes: rebuilt.compactBytes,
				compactEncoding: rebuilt.compactEncoding,
				compactRawSha256: rebuilt.compactRawSha256,
				compactRawBytes: rebuilt.compactRawBytes,
			};
			addBlobToPublish(rebuilt.compactSha256, rebuilt.compactBytes, rebuilt.uploadPath);
		}

		// 2. Chunks Rule 1 check (parallel touch for reused chunks; upload for new or missing chunks)
		const finalChunks: BlockdiffManifestChunk[] = split.chunks.map((m) => m.chunk);
		await runBounded(
			split.chunks,
			16,
			async (item): Promise<void> => {
				if (item.reusedFromHead) {
					const touched = await storeRef.touch(item.chunk.dataKey, {
						expectedSha256: item.chunk.dataSha256,
						signal: options.signal,
					});
					if (touched) {
						const meta = await storeRef.head(item.chunk.dataKey, { signal: options.signal });
						restampTrackers.push({
							key: item.chunk.dataKey,
							sha256: item.chunk.dataSha256,
							size: item.chunk.dataBytes,
							stampMs: meta?.lastModified ? meta.lastModified.getTime() : undefined,
							rebuildPath: () =>
								materializeSingleChunkFromBdiff(rawBdiffPath, item.chunk, config.chunkSizeBytes, tempDir!),
						});
						return;
					}
					// Reused chunk was deleted from storage: materialize and upload fresh!
					const rebuiltPath = await materializeSingleChunkFromBdiff(
						rawBdiffPath,
						item.chunk,
						config.chunkSizeBytes,
						tempDir!,
					);
					addBlobToPublish(item.chunk.dataSha256, item.chunk.dataBytes, rebuiltPath);
					return;
				}
				if (item.filePath) {
					addBlobToPublish(item.chunk.dataSha256, item.chunk.dataBytes, item.filePath);
				}
			},
			options.signal,
		);

		const createdAt = new Date().toISOString();
		const manifestBlobs = [...new Set([effectiveBase.compactKey, ...finalChunks.map((c) => c.dataKey)])].sort();
		const priorHistory =
			headState && headManifest
				? extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256)
				: [];

		const snapshotId = `snap-${sha256Bytes(new TextEncoder().encode(`${createdAt}\0${rawBdiffSha256}\0${randomUUID()}`)).slice(0, 32)}`;
		const manifestKey = manifestObjectKey(snapshotId);

		// History stores all PRIOR generations with their verified manifestSha256; current generation is read from head!
		const keptHistory =
			config.keepGenerations !== undefined
				? priorHistory.slice(Math.max(0, priorHistory.length - Math.max(0, config.keepGenerations - 1)))
				: priorHistory;

		const manifest: BlockdiffImageManifestV3 = {
			version: 3,
			chain,
			snapshotId,
			generation: nextGenNumber,
			baseId: effectiveBase.baseId,
			createdAt,
			os: process.platform,
			arch: process.arch,
			imageFormat: format,
			imageBytes: created.targetSize,
			...(attestation !== undefined ? { attestation } : {}),
			base: {
				baseId: effectiveBase.baseId,
				rawSha256: effectiveBase.rawSha256,
				imageBytes: effectiveBase.imageBytes,
				compactKey: effectiveBase.compactKey,
				compactSha256: effectiveBase.compactSha256,
				compactBytes: effectiveBase.compactBytes,
				compactEncoding: effectiveBase.compactEncoding,
				compactRawSha256: effectiveBase.compactRawSha256,
				compactRawBytes: effectiveBase.compactRawBytes,
				envHash: effectiveBase.envHash,
				...(effectiveBase.repoUrl ? { repoUrl: effectiveBase.repoUrl } : {}),
				...(effectiveBase.head ? { head: effectiveBase.head } : {}),
				...(effectiveBase.blueprintHash ? { blueprintHash: effectiveBase.blueprintHash } : {}),
			},
			diff: {
				chunkSizeBytes: config.chunkSizeBytes,
				chunks: finalChunks,
				rangeCount: split.totalRangeCount,
				diffDataBytes: split.totalDiffDataBytes,
				storedBytes: split.totalStoredBytes,
				rawBdiffSha256,
				...(targetRawSha256 ? { targetRawSha256 } : {}),
			},
			engine: created.engine,
			...(keptHistory.length > 0 ? { history: keptHistory } : {}),
			blobs: manifestBlobs,
		};
		const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));

		const halfGraceMs = Math.floor((DEFAULT_SNAPSHOT_GRACE_SECONDS * 1000) / 2);
		let manifestStoreTimeMs: number | undefined;
		const guardedStore: SnapshotObjectStore = {
			storageType: storeRef.storageType,
			url: storeRef.url,
			usesHostCredential: storeRef.usesHostCredential,
			putIfAbsent: async (key, data, putOpts) => {
				if (key === manifestKey && options.onBeforeManifestPut) {
					await options.onBeforeManifestPut();
				}
				const res = await storeRef.putIfAbsent(key, data, putOpts);
				if (key === manifestKey) {
					manifestStoreTimeMs = res.storeNow?.getTime() ?? Date.now();
				}
				return res;
			},
			get: (key, opts) => storeRef.get(key, opts),
			getToFile: (key, dest, opts) => storeRef.getToFile(key, dest, opts),
			head: (key, opts) => storeRef.head(key, opts),
			touch: (key, opts) => storeRef.touch(key, opts),
			list: (prefix, opts) => storeRef.list(prefix, opts),
			listPage: (prefix, opts) => storeRef.listPage(prefix, opts),
			deleteMany: (targets, opts) => storeRef.deleteMany(targets, opts),
			getHead: (chainId, opts) => storeRef.getHead(chainId, opts),
			compareAndSwapHead: async (chainId, headVal, opts) => {
				// Post-manifest re-stamp (or recreate if gone) for base and every reused chunk before CAS.
				if (manifestStoreTimeMs !== undefined && restampTrackers.length > 0) {
					await runBounded(
						restampTrackers,
						16,
						async (tracker): Promise<void> => {
							if (tracker.stampMs !== undefined && manifestStoreTimeMs! - tracker.stampMs < halfGraceMs) {
								return;
							}
							const restamped = await storeRef.touch(tracker.key, {
								expectedSha256: tracker.sha256,
								signal: options.signal,
							});
							if (!restamped) {
								const rebuiltPath = await tracker.rebuildPath();
								await storeRef.putIfAbsent(
									tracker.key,
									{ filePath: rebuiltPath, size: tracker.size },
									{ sha256: tracker.sha256, size: tracker.size, signal: options.signal },
								);
							}
						},
						options.signal,
					);
				}
				return storeRef.compareAndSwapHead(chainId, headVal, opts);
			},
			close: () => storeRef.close(),
		};

		let published: Awaited<ReturnType<typeof publishSnapshot>>;
		try {
			published = await publishSnapshot(guardedStore, {
				snapshotId,
				blobs: blobsToPublish,
				manifestBytes,
				chain: {
					chainId: chain,
					writerId: defaultWriterId(),
					baseFingerprint: effectiveBase.rawSha256,
					expectedHeadGeneration,
					expectedEtag,
					expectedGeneration,
					updatedAt: createdAt,
				},
				signal: options.signal,
			});
		} catch (publishErr) {
			const mapped = toSnapshotError(publishErr);
			if (mapped.code === "chain-conflict") {
				const latest = await storeRef.getHead(chain, { signal: options.signal }).catch(() => undefined);
				const latestGen = latest?.head.generation ?? expectedHeadGeneration + 1;
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-advanced",
					headGeneration: latestGen,
					expectedGeneration: expectedHeadGeneration,
					...(latest?.head.updatedAt ? { headUpdatedAt: latest.head.updatedAt } : {}),
					message: formatHeadAdvancedMessage({
						chain,
						headGeneration: latestGen,
						expectedGeneration: expectedHeadGeneration,
						headUpdatedAt: latest?.head.updatedAt,
					}),
					retryable: false,
					cause: publishErr,
				});
			}
			throw publishErr;
		}

		const nextGeneration = published.headGeneration ?? nextGenNumber;
		await writeChainMarker(stateDir, {
			version: 2,
			worktreeId,
			chain,
			...(config.storage ? { storageUrl: config.storage } : {}),
			generation: nextGeneration,
			snapshotId,
			manifestSha256: published.manifestSha256,
			baseId: effectiveBase.baseId,
			baseRawSha256: effectiveBase.rawSha256,
			imagePath,
			mountPoint,
			imageFormat: format,
			imageBytes: created.targetSize,
			engine: created.engine,
			lastRawBdiffSha256: rawBdiffSha256,
			updatedAt: createdAt,
		});
		await registerMountBinding(config.imageDir, mountPoint, worktreeId);

		return {
			saved: true,
			partial: false,
			snapshotId,
			chain,
			generation: nextGeneration,
			baseId: effectiveBase.baseId,
			engine: created.engine,
			...(engineReason ? { engineReason } : {}),
			compression: config.compression,
			diffDataBytes: split.totalDiffDataBytes,
			uploadedBytes: published.uploadedBlobs > 0 ? newBytesUploaded : 0,
			totalBytes: created.targetSize,
			unchanged: false,
			...(attestation !== undefined ? { attestation } : {}),
			omitted: [],
			notPreserved: [],
			ms: Math.round(performance.now() - started),
		};
	} catch (error) {
		const err = toSnapshotError(error);
		return {
			saved: false,
			omitted: err.code === "changed-during-save" ? [{ reason: "changed-during-save" }] : [],
			error: err,
			ms: Math.round(performance.now() - started),
		};
	} finally {
		if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		if (store) await store.close().catch(() => {});
	}
}

/**
 * Returns the unified disk-image snapshot status report.
 */
export async function snapshotStatus(options: SnapshotStatusOptions = {}): Promise<SnapshotStatusReport> {
	return snapshotStatusInternal(options);
}

export async function snapshotStatusInternal(
	options: InternalSnapshotStatusOptions = {},
): Promise<SnapshotStatusReport> {
	const cwd = resolve(options.cwd ?? process.cwd());
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	const imageFormat = platformImageFormat();
	const turnEnd = supportsTurnEndSnapshots(process.platform, options.snapshots?.mountController);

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
			imageFormat,
			turnEndSupported: turnEnd.supported,
			...(turnEnd.note ? { turnEndNote: turnEnd.note } : {}),
			configError: { code: err.code, message: err.message },
		};
	}

	let availableEngine: BlockdiffActiveEngine | undefined;
	let fsType: string | undefined;
	try {
		const probeDir = (await stat(config.imageDir).catch(() => undefined)) ? config.imageDir : cwd;
		const probed = await loadNativeBlockdiff().blockdiffProbe(probeDir);
		availableEngine = probed.recommendedEngine;
		fsType = probed.fsType;
	} catch {
		// Directory may not exist or be unreadable.
	}

	let last: SnapshotStatusReport["last"];
	let markerChain: string | undefined;
	let localMarker: Awaited<ReturnType<typeof readChainMarker>>;
	try {
		const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd);
		localMarker = await readChainMarker(stateDir);
		if (localMarker) {
			markerChain = localMarker.chain;
			if (localMarker.snapshotId) {
				last = {
					snapshotId: localMarker.snapshotId,
					savedAt: localMarker.updatedAt,
					generation: localMarker.generation,
					baseId: localMarker.baseId,
					...(localMarker.engine ? { engine: localMarker.engine } : {}),
				};
			}
		}
	} catch {
		// No marker yet.
	}

	// Collect any removed pre-0.11 `resume.setupCommand` keys alongside removed `snapshots.*` keys (G1).
	const removedSettings: SnapshotRemovedSettingNotice[] = [...config.removedSettings];
	const allowedSources = parseAllowedSettingsSources(env);
	const checkRemovedResumeKey = async (filePath: string, source: "global" | "project"): Promise<void> => {
		if (allowedSources !== undefined && !allowedSources.has(source)) return;
		try {
			const raw = JSON.parse(await readFile(filePath, "utf8")) as {
				readonly resume?: { readonly setupCommand?: unknown };
			};
			if (raw?.resume && raw.resume.setupCommand !== undefined) {
				removedSettings.push({
					key: "resume.setupCommand",
					source,
					message:
						"`resume.setupCommand` was removed in 0.11.0; move setup commands into `.atomic/blueprint.yaml` (or `~/.atomic/agent/blueprint.yaml`) under `maintenance`.",
				});
			}
		} catch {
			// File absent or unreadable.
		}
	};
	await Promise.all([
		checkRemovedResumeKey(join(agentDir, "settings.json"), "global"),
		checkRemovedResumeKey(join(cwd, ".atomic", "settings.json"), "project"),
	]);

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

	// Check if this worktree's local marker is behind the remote store head (claim-free wake UX).
	let behind: SnapshotStatusReport["behind"];
	if (config.storage && effectiveChain && localMarker && localMarker.chain === effectiveChain) {
		try {
			const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, env));
			try {
				const headState = await store.getHead(effectiveChain);
				if (
					headState &&
					(headState.head.generation > localMarker.generation ||
						(headState.head.generation === localMarker.generation &&
							headState.head.snapshotId !== localMarker.snapshotId))
				) {
					behind = {
						localGeneration: localMarker.generation,
						headGeneration: headState.head.generation,
						headSnapshotId: headState.head.snapshotId,
						headUpdatedAt: headState.head.updatedAt,
					};
				}
			} finally {
				await store.close();
			}
		} catch {
			// Offline or credential unavailable: omit `behind` cleanly rather than failing `status`.
		}
	}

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
		imageFormat,
		imageSizeBytes: config.imageSizeBytes,
		imageSizeBytesSource: config.imageSizeBytesSource,
		maxDiffBytes: config.maxDiffBytes,
		maxDiffBytesSource: config.maxDiffBytesSource,
		chunkSizeBytes: config.chunkSizeBytes,
		chunkSizeBytesSource: config.chunkSizeBytesSource,
		compression: config.compression,
		compressionSource: config.compressionSource,
		...(config.keepGenerations !== undefined ? { keepGenerations: config.keepGenerations } : {}),
		keepGenerationsSource: config.keepGenerationsSource,
		baseCacheDir: config.baseCacheDir,
		imageDir: config.imageDir,
		...(config.mountHelper ? { mountHelper: config.mountHelper } : {}),
		turnEndSupported: turnEnd.supported,
		...(turnEnd.note ? { turnEndNote: turnEnd.note } : {}),
		...(behind ? { behind } : {}),
		...(removedSettings.length > 0 ? { removedSettings } : {}),
		...(config.credentialSummary
			? { credential: config.credentialSummary }
			: config.credentialFile
				? { credential: { type: "file", source: "file" as const } }
				: {}),
		...(last ? { last } : {}),
		...(configError ? { configError } : {}),
	};
}

export function snapshotTempRoot(): string {
	return tmpdir();
}
