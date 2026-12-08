/**
 * Disk-image worktree snapshot capture (`saveSnapshot`), prepared-base lifecycle
 * (`prepareSnapshotBase`, `ensureSnapshotBase`, `initSnapshotWorktree`), generation history
 * (`listSnapshots`), read-only chain head (`snapshotHead`), and status (`snapshotStatus`).
 *
 * Manifest v3 stores `.bdiff` range data as fixed logical-bucket content-addressed chunks
 * (default 8 MiB, 4 KiB-aligned, per-chunk zstd level 1) so unchanged regions across generations
 * are stored once, wakes reassemble in parallel for one `blockdiffApply`, and rollback/fork
 * share chunks safely alongside concurrent garbage collection.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { BlockdiffActiveEngine, BlockdiffCreateResult, BlockdiffRangeBudget } from "@bastani/atomic-natives";
import { getAgentDir, getProjectConfigPaths } from "../../config.js";
import { parseJsonFileContent } from "../../utils/json.ts";
import { SettingsManager } from "../settings-manager.ts";
import {
	type SnapshotCallerSurface,
	type SnapshotConfigSource,
	snapshotOptionWords,
	snapshotStorageFrom,
} from "../snapshot-storage/errors.js";
import {
	DEFAULT_SNAPSHOT_GRACE_SECONDS,
	dataObjectKey,
	getManifest,
	isSnapshotStoreError,
	MAX_SNAPSHOT_CHUNK_SIZE_BYTES,
	manifestObjectKey,
	objectStored,
	openSnapshotObjectStore,
	type PublishSnapshotBlobInput,
	parseAllowedSettingsSources,
	publishSnapshot,
	type RawSnapshotSettingsInput,
	type ResolvedSnapshotStorageConfig,
	readWithoutKeyRefusal,
	type SnapshotConfigResolutionInput,
	type SnapshotObjectStore,
	type SnapshotRemovedSettingNotice,
	type SnapshotSettingLayer,
	sha256Bytes,
	snapshotStorageError,
	toOpenSnapshotBaseStoreOptions,
	toOpenSnapshotObjectStoreOptions,
} from "../snapshot-storage/index.js";
import { hasProjectTrustInputsAsync, ProjectTrustStore } from "../trust-manager.ts";
import {
	assertRemoteBaseIntact,
	buildAndUploadSnapshotBase,
	buildCompactBaseBlobFromLocalImage,
	computeBaseId,
	ensureLocalBaseImage,
	invalidRawSha256SegmentStates,
	loadBaseRefFromStore,
} from "./base-image.js";
import {
	materializeSingleChunkFromBdiff,
	readBdiffHeader,
	runBounded,
	splitBdiffIntoAlignedChunks,
} from "./bdiff-chunks.js";
import {
	advanceKeptCopy,
	type CheckpointHead,
	captureStagedCheckpointWitness,
	discardCheckpointClone,
	forgetCheckpointClones,
	type KeptCopyIdentity,
	keepCheckpointClone,
	keptLowerLayersCheckedAt,
	keptStackParent,
	mountedImageUnchangedSinceCheckpoint,
	openVerifiedKeptStackParent,
	type StagedCheckpoint,
	sealStagedCheckpoint,
	stageCheckpointClone,
	verifiedKeptCopyHandleUnchanged,
} from "./checkpoint-clone.js";
import { sha256FdStreaming, sha256FileStreaming } from "./compression.js";
import { checkStillAttached, detachedImageShowsListing } from "./detached-image.js";
import {
	assertExpectedSnapshotBase,
	assertGenerationOption,
	assertHeadIsExpected,
	assertMountHelperRecord,
} from "./host-guards.js";
import { LINUX_IMAGE_TOOLS, missingTools, missingToolsError } from "./host-tools.js";
import { readListingBeforeMount, recordsListing, savedContentListing } from "./image-listing.js";
import {
	assertImageHostRoom,
	assertMountHelperTarget,
	assertNoWorktreeWriteErrorSinceMount,
	assertSaveRoom,
	assignWorktreeImageIdentity,
	type BackingFileStatStamp,
	type BuiltInCheckpointContext,
	backingFileUnchanged,
	builtInWorktreeMountState,
	cloneImageReflinkOrCopy,
	closeMountHelperDescriptor,
	completeWindowsMountCwdRestore,
	defaultMountHelperImagePath,
	deferWindowsMountCwdRestore,
	detachStaleLogReplayCopy,
	type FileIdentity,
	fdatasyncFile,
	formatBytesHuman,
	getWindowsMountReceipt,
	hostImageDigest,
	imageExtensionForFormat,
	isBuiltInWindowsController,
	linuxImageUnchangedSince,
	type MountHelperMemoryFile,
	measureImageHostSpace,
	mergedDiffRoom,
	mountFolderKindRefusal,
	mountHelperFoldersOf,
	noQuickCopyStatusNote,
	platformImageFormat,
	prepareMountFolder,
	quoteShellWord,
	readBackingFileStamp,
	readFdStatStamp,
	remountAfterFailedRelease,
	renameNewFile,
	resolveMountController,
	supportsTurnEndSnapshots,
	unprotectedWorktreeFolder,
	type WindowsMountAttemptDelta,
	WindowsReadOnlyCheckSession,
	withQuiescedImage,
	worktreeNotMountedMessage,
} from "./image-platform.js";
import {
	assertConfinedImagePath,
	chainMarkerPath,
	clearPendingSaveMarker,
	isPathConfinedUnder,
	listingMarkerFields,
	readChainMarker,
	readPendingSaveMarker,
	readRestoreMarker,
	recordedListingOf,
	registerMountBinding,
	resolveWorktreeStateDir,
	sweepStaleImageTempFiles,
	sweepStalePidTempEntries,
	sweepStaleWorktreeFolders,
	tempOwnerName,
	type WorktreeChainMarker,
	writeChainMarker,
	writePendingSaveMarker,
} from "./markers.js";
import {
	assertMemorySnapshotId,
	diskEncryptionKeyOf,
	loadMemoryImageKeys,
	MEMORY_SNAPSHOT_ID_PATTERN,
	type MemoryImageKeys,
	type MemoryImageReport,
	newMemorySnapshotId,
	saveMemoryImage,
} from "./memory-image.js";
import { loadNativeBlockdiff } from "./native-blockdiff.js";
import { ensurePrivateStateFolder } from "./private-state.js";
import { lockWorktree, lockWorktreeIfSetUp, publishNewFile, type RestoreSlotLock } from "./restore-slot.js";
import { assertNoSecretsInChangedRanges, readSecretScanValues, type SecretScanSource } from "./secret-scan.js";
import { type TurnEndSupport, turnEndSupportForWorktree } from "./turn-end.js";
import {
	assertValidBaseId,
	type BlockdiffImageBaseRef,
	type BlockdiffImageManifestV3,
	type BlockdiffImageManifestV4,
	type BlockdiffManifestChunk,
	type BlockdiffManifestLayer,
	cannotWriteMessage,
	type EnsureSnapshotBaseOptions,
	type InitSnapshotWorktreeOptions,
	isSnapshotError,
	LAYER_CHUNK_SIZE_BYTES,
	type ListSnapshotsOptions,
	MAX_MANIFEST_JSON_BYTES,
	MAX_MANIFEST_WRITE_BYTES,
	MAX_STACK_BYTES_PER_FULL_DIFF,
	MAX_STACK_LAYERS,
	MAX_STACK_LAYERS_WRITTEN,
	type PreparedSnapshotBase,
	type PrepareSnapshotBaseOptions,
	type PrepareSnapshotBaseResult,
	type SaveSnapshotOptions,
	SCATTERED_LAYER_BUCKET_FILL,
	type SnapshotBaseSummary,
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotGenerationRecord,
	type SnapshotHeadOptions,
	type SnapshotHeadReport,
	type SnapshotHeadSummary,
	type SnapshotImageDiskSpace,
	type SnapshotMountController,
	type SnapshotOmission,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	type SnapshotStatusOptions,
	type SnapshotStatusReport,
	snapshotBaseSummary,
	toSnapshotError,
} from "./types.js";
import {
	reclaimOrRefuseWindowsAttachedChainImage,
	verifyAndCleanWindowsAttachedAccessPaths,
} from "./windows-leftover-reclaim.js";
import {
	type RecordedListing,
	readClock,
	readListingAt,
	readListingToRecord,
	recordableListing,
	waitOutChangeTimeMargin,
	worktreeMatchesRecordedListing,
} from "./worktree-changes.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const SAFE_SNAPSHOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const MAX_MANIFEST_IMAGE_BYTES = 1024 * 1024 * 1024 * 1024; // 1 TiB upper bound against hostile manifests
const ALLOWED_MANIFEST_V3_KEYS = new Set<string>([
	"version",
	"chain",
	"snapshotId",
	"generation",
	"baseId",
	"createdAt",
	"os",
	"arch",
	"imageFormat",
	"imageBytes",
	"attestation",
	"base",
	"diff",
	"engine",
	"rolledBackFromGeneration",
	"forkedFrom",
	"history",
	"blobs",
	"memory",
]);
const ALLOWED_MANIFEST_V4_KEYS = new Set<string>([...ALLOWED_MANIFEST_V3_KEYS, "layers"]);
// A v4 manifest names only known fields at every level, so the last layer can be compared with `diff` field by field.
const ALLOWED_MANIFEST_DIFF_KEYS = new Set<string>([
	"chunkSizeBytes",
	"chunks",
	"rangeCount",
	"diffDataBytes",
	"storedBytes",
	"rawBdiffSha256",
	"targetRawSha256",
]);
const ALLOWED_MANIFEST_LAYER_KEYS = new Set<string>([
	...ALLOWED_MANIFEST_DIFF_KEYS,
	"generation",
	"snapshotId",
	"against",
	"imageBytes",
]);
const ALLOWED_MANIFEST_CHUNK_KEYS = new Set<string>([
	"bucket",
	"ranges",
	"dataKey",
	"dataSha256",
	"dataBytes",
	"encoding",
	"rawSha256",
	"rawBytes",
]);
const ALLOWED_MANIFEST_RANGE_KEYS = new Set<string>(["offset", "length"]);

export function assertValidSnapshotId(snapshotId: string): string {
	if (
		typeof snapshotId !== "string" ||
		snapshotId.length === 0 ||
		snapshotId === "." ||
		snapshotId === ".." ||
		snapshotId.includes("..") ||
		!SAFE_SNAPSHOT_ID_RE.test(snapshotId)
	) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Invalid snapshot identifier "${String(snapshotId)}".`,
			retryable: false,
		});
	}
	return snapshotId;
}

function isValidIsoTimestamp(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 64 && !Number.isNaN(Date.parse(value));
}

function isSafeShortString(value: unknown, maxLen: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= maxLen;
}

/**
 * Refuses mounting a worktree image over a non-empty unmounted directory so existing files are not hidden: a fresh
 * image, or (`released`) the image of a worktree whose folder someone wrote to after the worktree was released.
 */
export async function assertMountPointEmptyBeforeFreshMount(
	mountPoint: string,
	options: {
		readonly released?: boolean;
		readonly surface: SnapshotCallerSurface;
		/** The command can't mount over a folder that holds files (host fork): its refusal names no force option. */
		readonly withoutForce?: boolean;
	},
): Promise<void> {
	const kind = await mountFolderKindRefusal(mountPoint);
	if (kind !== undefined) throw kind;
	let entries: string[];
	try {
		entries = await readdir(mountPoint);
	} catch {
		return;
	}
	if (entries.length > 0) {
		const sample = entries.slice(0, 3).join(", ");
		const suffix = entries.length > 3 ? ` (+${entries.length - 3} more)` : "";
		const force = options.withoutForce === true ? undefined : snapshotOptionWords(options.surface).force;
		throw new SnapshotError({
			code: "target-not-empty",
			message: options.released
				? `The worktree folder "${mountPoint}" has files that were written after the worktree was released (${sample}${suffix}); mounting its image again would hide them, and they aren't in any snapshot. Move them out of the folder, then open the session or run the restore again${force !== undefined ? `, or pass ${force} to mount over them anyway` : ""}.`
				: `The folder "${mountPoint}" is not empty (${sample}${suffix}), and a worktree image mounted there would hide those files. Empty the folder or choose another one${force !== undefined ? `, or pass ${force} to mount over it anyway` : ""}.`,
			retryable: false,
		});
	}
}

export function assertValidChainHead(
	head: {
		readonly version?: unknown;
		readonly generation?: unknown;
		readonly writerId?: unknown;
		readonly snapshotId?: unknown;
		readonly manifestKey?: unknown;
		readonly manifestSha256?: unknown;
		readonly baseFingerprint?: unknown;
		readonly updatedAt?: unknown;
	},
	chain?: string,
): void {
	const prefix = chain ? `Chain "${chain}" head metadata is corrupt` : "Chain head metadata is corrupt";
	const fail = (detail: string): never => {
		throw new SnapshotError({ code: "corrupt", message: `${prefix}: ${detail}`, retryable: false });
	};
	if (typeof head !== "object" || head === null) {
		fail("expected a JSON object");
	}
	if (head.version !== 1) {
		fail(`version must be 1 (got ${String(head.version)})`);
	}
	if (typeof head.generation !== "number" || !Number.isSafeInteger(head.generation) || head.generation < 1) {
		fail(`generation must be a positive integer (got ${String(head.generation)})`);
	}
	if (
		typeof head.snapshotId !== "string" ||
		!SAFE_SNAPSHOT_ID_RE.test(head.snapshotId) ||
		head.snapshotId.includes("..")
	) {
		fail(`snapshotId "${String(head.snapshotId)}" is invalid`);
	}
	const snapId = head.snapshotId as string;
	if (typeof head.manifestSha256 !== "string" || !SHA256_HEX_RE.test(head.manifestSha256)) {
		fail(`manifestSha256 for "${snapId}" is not a valid 64-character hex digest`);
	}
	if (head.manifestKey !== manifestObjectKey(snapId)) {
		fail(`manifestKey "${String(head.manifestKey)}" does not match snapshotId "${snapId}"`);
	}
	if (!isSafeShortString(head.writerId, 128)) {
		fail("writerId must be a non-empty string up to 128 characters");
	}
	if (!isSafeShortString(head.baseFingerprint, 128)) {
		fail("baseFingerprint must be a non-empty string up to 128 characters");
	}
	if (!isValidIsoTimestamp(head.updatedAt)) {
		fail("updatedAt must be a valid timestamp");
	}
}

export function assertHeadMatchesManifest(
	chain: string,
	head: { readonly generation: number; readonly snapshotId: string },
	manifest: BlockdiffImageManifestV3 | BlockdiffImageManifestV4,
): void {
	if (manifest.generation !== head.generation) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Chain "${chain}" head generation (${head.generation}) disagrees with manifest "${manifest.snapshotId}" generation (${manifest.generation}).`,
			retryable: false,
		});
	}
	if (manifest.chain !== undefined && manifest.chain !== chain) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Chain "${chain}" head points to manifest "${manifest.snapshotId}" belonging to chain "${manifest.chain}".`,
			retryable: false,
		});
	}
}

export function assertHistoryRecordMatchesManifest(
	chain: string,
	record: Pick<SnapshotGenerationRecord, "generation" | "snapshotId" | "baseId">,
	manifest: BlockdiffImageManifestV3 | BlockdiffImageManifestV4,
): void {
	if (manifest.snapshotId !== record.snapshotId) {
		throw new SnapshotError({
			code: "corrupt",
			message: `History record for chain "${chain}" generation ${record.generation} names snapshot "${record.snapshotId}", but manifest declares "${manifest.snapshotId}".`,
			retryable: false,
		});
	}
	if (manifest.generation !== record.generation) {
		throw new SnapshotError({
			code: "corrupt",
			message: `History record for chain "${chain}" generation ${record.generation} disagrees with manifest "${manifest.snapshotId}" generation (${manifest.generation}).`,
			retryable: false,
		});
	}
	if (manifest.baseId !== record.baseId || manifest.base.baseId !== record.baseId) {
		throw new SnapshotError({
			code: "corrupt",
			message: `History record for chain "${chain}" generation ${record.generation} names base "${record.baseId}", but manifest "${manifest.snapshotId}" declares "${manifest.baseId}".`,
			retryable: false,
		});
	}
	if (manifest.chain !== undefined && manifest.chain !== chain) {
		throw new SnapshotError({
			code: "corrupt",
			message: `History record for chain "${chain}" generation ${record.generation} points to manifest "${manifest.snapshotId}" belonging to chain "${manifest.chain}".`,
			retryable: false,
		});
	}
}

/**
 * Generates a random per-worktree chain identifier persisted in `chain.json`: `chain-` and 16 hex characters, a
 * prefix of its own so it never reads like a worktree's image folder (`wt-` and 24 hex characters).
 */
export function mintWorktreeChainId(): string {
	return `chain-${randomBytes(8).toString("hex")}`;
}

/**
 * Resolves the effective chain key in priority order:
 *   1. Configured layer (`rpc > sdk > cli > env > project > global`)
 *   2. Existing worktree marker chain (`chain.json`) unless `forceNewRandom` is set (keeps one history per worktree across sessions)
 *   3. Optional session-scoped `defaultChain` (lowest-priority default for `AgentSession` on a worktree with no chain yet)
 *   4. On `save` only (`mintIfMissing: true`), mints a fresh random `chain-<hex>` id for this worktree
 */
export function resolveChainKey(options: {
	readonly config: Pick<ResolvedSnapshotStorageConfig, "chain">;
	readonly defaultChain?: string;
	readonly markerChain?: string;
	readonly mintIfMissing: boolean;
	readonly forceNewRandom?: boolean;
	/** Who asked, so the error names the option that caller passes. */
	readonly surface: SnapshotCallerSurface;
}): string {
	const configured = options.config.chain?.trim();
	if (configured) return configured;
	if (!options.forceNewRandom) {
		const fromMarker = options.markerChain?.trim();
		if (fromMarker) return fromMarker;
	}
	const sessionDefault = options.defaultChain?.trim();
	if (sessionDefault) return sessionDefault;
	if (options.mintIfMissing) return mintWorktreeChainId();
	throw new SnapshotError({
		code: "no-chain",
		message: `This checkout has no snapshot chain yet. Pass ${snapshotOptionWords(options.surface).chain} (or set ATOMIC_SNAPSHOTS_CHAIN); \`atomic snapshots status\` or the \`atomic snapshots save\` output in the worktree you saved from prints it.`,
		retryable: false,
	});
}

/** An opaque per-save writer id: chain heads may sit unencrypted in shared storage, so it names no host. */
function defaultWriterId(): string {
	return `writer-${randomUUID()}`;
}

function sdkOptionsToRawInput(sdk: SnapshotSdkOptions | undefined): RawSnapshotSettingsInput | undefined {
	if (!sdk) return undefined;
	return {
		...(sdk.on !== undefined ? { on: sdk.on } : {}),
		...("enabled" in sdk ? { enabled: (sdk as { readonly enabled?: unknown }).enabled } : {}),
		...(sdk.storage !== undefined ? { storage: sdk.storage } : {}),
		...(sdk.baseStorage !== undefined ? { baseStorage: sdk.baseStorage } : {}),
		...(sdk.chain !== undefined ? { chain: sdk.chain } : {}),
		...(sdk.imageSizeBytes !== undefined ? { imageSizeBytes: sdk.imageSizeBytes } : {}),
		...(sdk.maxDiffBytes !== undefined ? { maxDiffBytes: sdk.maxDiffBytes } : {}),
		...(sdk.chunkSizeBytes !== undefined ? { chunkSizeBytes: sdk.chunkSizeBytes } : {}),
		...(sdk.compression !== undefined ? { compression: sdk.compression } : {}),
		...(sdk.keepGenerations !== undefined ? { keepGenerations: sdk.keepGenerations } : {}),
		...(sdk.baseCacheDir !== undefined ? { baseCacheDir: sdk.baseCacheDir } : {}),
		...(sdk.imageDir !== undefined ? { imageDir: sdk.imageDir } : {}),
		...(sdk.mountHelper !== undefined ? { mountHelper: sdk.mountHelper } : {}),
		...(sdk.mountHelperImageDir !== undefined ? { mountHelperImageDir: sdk.mountHelperImageDir } : {}),
		...(sdk.mountHelperSlotDir !== undefined ? { mountHelperSlotDir: sdk.mountHelperSlotDir } : {}),
		...(sdk.cacheDir !== undefined ? { cacheDir: sdk.cacheDir } : {}),
		...(sdk.cacheMaxBytes !== undefined ? { cacheMaxBytes: sdk.cacheMaxBytes } : {}),
		...(sdk.credentialFile !== undefined ? { credentialFile: sdk.credentialFile } : {}),
		...(sdk.credential !== undefined ? { credential: sdk.credential } : {}),
		...(sdk.baseCredentialFile !== undefined ? { baseCredentialFile: sdk.baseCredentialFile } : {}),
		...(sdk.baseCredential !== undefined ? { baseCredential: sdk.baseCredential } : {}),
		...(sdk.encryption !== undefined ? { encryption: sdk.encryption } : {}),
		...(sdk.baseEncryption !== undefined ? { baseEncryption: sdk.baseEncryption } : {}),
		...(sdk.azure !== undefined ? { azure: sdk.azure } : {}),
		...(sdk.s3 !== undefined ? { s3: sdk.s3 } : {}),
		...(sdk.gcs !== undefined ? { gcs: sdk.gcs } : {}),
		...(sdk.tuning !== undefined ? { tuning: sdk.tuning } : {}),
	};
}

async function projectTrustAsync(cwd: string, agentDir: string): Promise<boolean> {
	if (!(await hasProjectTrustInputsAsync(cwd))) return true;
	const saved = await new ProjectTrustStore(agentDir).getAsync(cwd);
	if (saved !== null) return saved;
	const globalOnly = await SettingsManager.createAsync(cwd, agentDir, { projectTrusted: false });
	return globalOnly.getDefaultProjectTrust() === "always";
}

/**
 * Whether a project settings file of `cwd` sets snapshot settings, or can't be read or parsed to tell. Project trust only
 * decides whether those settings count, so a project without any needs no trust lookup, which reads every folder above
 * `cwd` (a subagent's start pays it for every child).
 */
async function projectMaySetSnapshots(cwd: string): Promise<boolean> {
	const files = await Promise.all(
		getProjectConfigPaths(cwd, "settings.json").map(async (path): Promise<boolean> => {
			let text: string;
			try {
				text = await readFile(path, "utf8");
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				return code !== "ENOENT" && code !== "ENOTDIR";
			}
			try {
				const settings = parseJsonFileContent(text);
				return (
					typeof settings !== "object" || settings === null || Array.isArray(settings) || "snapshots" in settings
				);
			} catch {
				return true;
			}
		}),
	);
	return files.includes(true);
}

/** Whether snapshot settings may come from `cwd`'s `.atomic/settings.json`: the project layer is allowed and trusted. */
async function projectSettingsTrusted(cwd: string, agentDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
	const allowedSources = parseAllowedSettingsSources(env);
	if (allowedSources !== undefined && !allowedSources.has("project")) return false;
	return projectTrustAsync(cwd, agentDir);
}

let cliSnapshotFlags: SnapshotSdkOptions | undefined;

/**
 * Records the `--snapshots`, `--no-snapshots` and `--snapshots-*` flags of this `atomic` run. They are the CLI layer of
 * every session the run opens, unless a caller passes its own `cli` layer.
 */
export function setCliSnapshotFlags(flags: SnapshotSdkOptions | undefined): void {
	cliSnapshotFlags = flags !== undefined && Object.keys(flags).length > 0 ? flags : undefined;
}

interface EffectiveSnapshotConfigOptions {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly cli?: SnapshotSdkOptions;
	readonly sdk?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
	readonly chainOverride?: string;
	readonly requireStorageWhenEnabled?: boolean;
}

/** Loads SettingsManager (unless disabled by `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES`) and the other layers for snapshot settings. */
async function loadSnapshotSettingLayers(options: EffectiveSnapshotConfigOptions): Promise<{
	readonly settings: SettingsManager;
	readonly overrides: Pick<SnapshotConfigResolutionInput, "env" | "cli" | "sdk" | "rpc" | "agentDir" | "cwd">;
}> {
	const settings = await loadSnapshotSettingsFiles(options);
	return { settings, overrides: snapshotSettingOverrides(options) };
}

/** The settings files snapshot settings come from, unless `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` leaves them out. */
async function loadSnapshotSettingsFiles(options: EffectiveSnapshotConfigOptions): Promise<SettingsManager> {
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const allowedSources = parseAllowedSettingsSources(env);
	const readDiskSettings =
		allowedSources === undefined || allowedSources.has("global") || allowedSources.has("project");
	let settings: SettingsManager;
	if (readDiskSettings) {
		// Without project snapshot settings the project layer adds nothing here, trusted or not. A project file the
		// sources leave out isn't opened, not even to see whether it has any.
		const projectReadable = allowedSources === undefined || allowedSources.has("project");
		const trusted =
			projectReadable &&
			(await projectMaySetSnapshots(options.cwd)) &&
			(await projectSettingsTrusted(options.cwd, agentDir, env));
		settings = await SettingsManager.createAsync(options.cwd, agentDir, { projectTrusted: trusted });
	} else {
		settings = SettingsManager.inMemory();
	}
	return settings;
}

type SnapshotSettingOverrides = Pick<SnapshotConfigResolutionInput, "env" | "cli" | "sdk" | "rpc" | "agentDir" | "cwd">;

/** The layers besides the settings files: the environment, and the CLI's, SDK's and RPC's options. */
function snapshotSettingOverrides(options: EffectiveSnapshotConfigOptions): SnapshotSettingOverrides {
	return withChainInCallersLayer(readSnapshotSettingOverrides(options), options).layers;
}

/**
 * The environment and the CLI's, SDK's and RPC's options as they are now, each read once, without the chain a call
 * names.
 */
function readSnapshotSettingOverrides(options: EffectiveSnapshotConfigOptions): SnapshotSettingOverrides {
	const cliInput = sdkOptionsToRawInput(options.cli ?? cliSnapshotFlags);
	const sdkInput = sdkOptionsToRawInput(options.sdk);
	const rpcInput = sdkOptionsToRawInput(options.rpc);
	return {
		env: options.env ?? process.env,
		cwd: options.cwd,
		agentDir: options.agentDir ?? getAgentDir(),
		...(cliInput ? { cli: cliInput } : {}),
		...(sdkInput ? { sdk: sdkInput } : {}),
		...(rpcInput ? { rpc: rpcInput } : {}),
	};
}

/**
 * `layers` with the chain the call names (`chainOverride`) in its caller's layer, so a filter of settings sources keeps
 * it with that caller's other settings: RPC's for an RPC command, which it overrides as the highest layer; the CLI's
 * flags layer for Atomic's CLI; and the SDK's otherwise, or when the SDK layer names a chain of its own, which it
 * overrides as before. It reads none of the caller's options again.
 */
function withChainInCallersLayer(
	layers: SnapshotSettingOverrides,
	options: Pick<EffectiveSnapshotConfigOptions, "chainOverride" | "rpc" | "cli">,
): { readonly layers: SnapshotSettingOverrides; readonly layer?: "rpc" | "cli" | "sdk" } {
	const chain = options.chainOverride;
	if (chain === undefined) return { layers };
	if (options.rpc !== undefined) return { layers: { ...layers, rpc: { ...(layers.rpc ?? {}), chain } }, layer: "rpc" };
	if (options.cli !== undefined && layers.sdk?.chain === undefined) {
		return { layers: { ...layers, cli: { ...(layers.cli ?? {}), chain } }, layer: "cli" };
	}
	return { layers: { ...layers, sdk: { ...(layers.sdk ?? {}), chain } }, layer: "sdk" };
}

/** Loads SettingsManager (unless disabled by `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES`) and resolves unified snapshot configuration. */
export async function resolveEffectiveSnapshotConfig(
	options: EffectiveSnapshotConfigOptions,
): Promise<ResolvedSnapshotStorageConfig> {
	try {
		const { settings, overrides } = await loadSnapshotSettingLayers(options);
		return settings.getSnapshotStorageConfig(overrides, {
			requireStorageWhenEnabled: options.requireStorageWhenEnabled ?? true,
		});
	} catch (error) {
		throw toSnapshotError(error);
	}
}

/**
 * One resolved configuration (`withoutChain`), from one reading of the settings files and of the caller's options, and
 * the same configuration with only its chain resolved again with the chain the call names (`chainOverride`, in its
 * caller's layer, so a filter of settings sources applies to it) (`withChain`). Everything but `chain` and
 * `chainSource` is the same object's. `namedChainKept` says whether the chain the call names is the one `withChain`
 * took, from the layer it was put in: a filter that drops that layer drops it, even when another layer names the same
 * chain.
 */
export async function resolveEffectiveSnapshotConfigWithAndWithoutChain(
	options: EffectiveSnapshotConfigOptions,
): Promise<{
	readonly withChain: ResolvedSnapshotStorageConfig;
	readonly withoutChain: ResolvedSnapshotStorageConfig;
	readonly namedChainKept: boolean;
}> {
	try {
		const settings = await loadSnapshotSettingsFiles(options);
		const resolution = { requireStorageWhenEnabled: options.requireStorageWhenEnabled ?? true };
		const layers = readSnapshotSettingOverrides(options);
		const withoutChain = settings.getSnapshotStorageConfig(layers, resolution);
		if (options.chainOverride === undefined) return { withChain: withoutChain, withoutChain, namedChainKept: false };
		const placed = withChainInCallersLayer(layers, options);
		const chained = settings.getSnapshotStorageConfig(placed.layers, resolution);
		return {
			withChain: {
				...withoutChain,
				...(chained.chain !== undefined ? { chain: chained.chain } : {}),
				chainSource: chained.chainSource,
			},
			withoutChain,
			namedChainKept: placed.layer !== undefined && chained.chainSource === placed.layer,
		};
	} catch (error) {
		throw toSnapshotError(error);
	}
}

/**
 * Whether snapshots were turned on, read leniently through the same trusted layers as `resolveEffectiveSnapshotConfig`,
 * for reports that must still say what was asked for when another snapshot setting does not resolve.
 */
export async function resolveEffectiveSnapshotsOnRequest(
	options: EffectiveSnapshotConfigOptions,
): Promise<{ readonly on: boolean; readonly source: SnapshotSettingLayer }> {
	try {
		const { settings, overrides } = await loadSnapshotSettingLayers(options);
		return settings.getSnapshotsOnRequest(overrides);
	} catch {
		return { on: false, source: "default" };
	}
}

export interface InternalSaveSnapshotOptions extends SaveSnapshotOptions, SnapshotCliLayerOptions {
	/** Processes that may keep the worktree busy without stopping its detach (see `SnapshotMountContext`). */
	readonly forceWhenOnlyHeldBy?: readonly number[];
	/** Called as soon as the save has detached the worktree (before it mounts it again, or fails to). */
	readonly onDetached?: () => void;
	readonly defaultChain?: string;
	readonly rpc?: SnapshotSdkOptions;
	readonly onBeforeManifestPut?: () => Promise<void> | void;
	/**
	 * A sleep save (a host save with `--sleep`): the mount helper's checkpoint is asked for the virtual
	 * machine's memory as it sleeps, and the memory files it hands over are saved as memory image `snapshotId` (a new
	 * random ID when absent), encrypted under the key in `keyFile`. The image is uploaded after the diff and before any
	 * disk object, and the generation's manifest names it; a failure publishes nothing. Needs a mount helper.
	 */
	readonly memory?: { readonly keyFile: string; readonly snapshotId?: string };
}

export interface InternalSnapshotHeadOptions extends SnapshotHeadOptions, SnapshotCliLayerOptions {
	readonly defaultChain?: string;
	readonly rpc?: SnapshotSdkOptions;
}

export interface InternalSnapshotStatusOptions extends SnapshotStatusOptions {
	readonly defaultChain?: string;
	readonly cli?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
}

/** Which chain and generation named a manifest, so a failure to load it can say what to restore instead. */
export interface ManifestLoadContext {
	readonly chain?: string;
	readonly generation?: number;
	/** True when the chain head names this manifest: its history is the only list of the chain's earlier generations. */
	readonly isHead?: boolean;
	/** The worktree whose files are still there to save, when the load is for a save of it. */
	readonly worktree?: string;
}

function corruptManifestError(
	snapshotId: string,
	context: ManifestLoadContext | undefined,
	problem: string,
	cause?: unknown,
): SnapshotError {
	const chain = context?.chain;
	const which =
		chain !== undefined && context?.generation !== undefined
			? `Generation ${context.generation} of chain "${chain}" (snapshot "${snapshotId}")`
			: chain !== undefined
				? `Snapshot "${snapshotId}" on chain "${chain}"`
				: `Snapshot "${snapshotId}"`;
	const chainFlag = chain !== undefined ? chain : "<chain>";
	const worktree = context?.worktree !== undefined ? quoteShellWord(context.worktree) : "<worktree>";
	const advice = context?.isHead
		? `This is the chain's head, and its earlier generations are listed only in it, so none of them can be restored through this chain. ` +
			`${context.worktree !== undefined ? "Save this worktree's files" : "From a worktree that still has the files, save them"} ` +
			`as a new chain with \`atomic snapshots save --new-chain --worktree ${worktree}\` ` +
			`(or \`atomic snapshots fork --new-chain --worktree ${worktree}\`), or start over with \`--chain <new id>\`.`
		: `Run \`atomic snapshots list --chain ${chainFlag}\` to see its other generations, then restore a good one with ` +
			`\`atomic snapshots rollback --chain ${chainFlag} --generation N\`, or continue from it on a new chain with ` +
			`\`atomic snapshots fork --from-chain ${chainFlag} --generation N\`.`;
	return new SnapshotError({
		code: "corrupt",
		message: `${which} cannot be used: ${problem}. ${advice}`,
		retryable: false,
		...(cause !== undefined ? { cause } : {}),
	});
}

/**
 * Refuses a manifest that client-side encryption wrote, read by a store opened without it: a setting to change, not
 * damage. Names the key ID the manifest was written with when it says one.
 */
function refuseEncryptedManifest(raw: Uint8Array, storageUrl: string): void {
	const refusal = readWithoutKeyRefusal(raw, storageUrl);
	if (refusal === undefined) return;
	throw new SnapshotError({
		code: "invalid-setting",
		message: `${refusal.summary}. ${refusal.hint}`,
		retryable: false,
	});
}

/** Loads and strictly validates a v3 chunked disk-image manifest from storage (verifying SHA-256, hashes, keys, and bounds). */
export async function loadImageManifestV3(
	store: SnapshotObjectStore,
	snapshotId: string,
	expectedSha256?: string,
	signal?: AbortSignal,
	context?: ManifestLoadContext,
): Promise<BlockdiffImageManifestV3> {
	const parsed = await readImageManifestJson(store, snapshotId, expectedSha256, signal, context);
	return validateImageManifestV3(parsed as Partial<BlockdiffImageManifestV3>, snapshotId, context);
}

/** Loads and strictly validates a manifest of either version: one diff against the base (v3) or a stack of layers (v4). */
export async function loadImageManifest(
	store: SnapshotObjectStore,
	snapshotId: string,
	expectedSha256?: string,
	signal?: AbortSignal,
	context?: ManifestLoadContext,
): Promise<BlockdiffImageManifestV3 | BlockdiffImageManifestV4> {
	const parsed = await readImageManifestJson(store, snapshotId, expectedSha256, signal, context);
	return typeof parsed === "object" && parsed !== null && (parsed as { version?: unknown }).version === 4
		? validateImageManifestV4(parsed as Partial<BlockdiffImageManifestV4>, snapshotId, context)
		: validateImageManifestV3(parsed as Partial<BlockdiffImageManifestV3>, snapshotId, context);
}

async function readImageManifestJson(
	store: SnapshotObjectStore,
	snapshotId: string,
	expectedSha256: string | undefined,
	signal: AbortSignal | undefined,
	context: ManifestLoadContext | undefined,
): Promise<unknown> {
	assertValidSnapshotId(snapshotId);
	if (expectedSha256 !== undefined && !SHA256_HEX_RE.test(expectedSha256)) {
		throw corruptManifestError(snapshotId, context, "the manifest checksum recorded for it is not a SHA-256 digest");
	}
	let raw: Uint8Array | undefined;
	try {
		const manifestMeta = await store.head(manifestObjectKey(snapshotId), { signal });
		if (!manifestMeta) {
			throw corruptManifestError(snapshotId, context, "its manifest is missing from storage");
		}
		if (manifestMeta.size > MAX_MANIFEST_JSON_BYTES) {
			throw corruptManifestError(
				snapshotId,
				context,
				`its manifest is ${manifestMeta.size} bytes, over the ${MAX_MANIFEST_JSON_BYTES}-byte limit for a manifest`,
			);
		}
		raw = await getManifest(store, snapshotId, { expectedSha256, signal });
	} catch (error) {
		if (error instanceof SnapshotError) throw error;
		if (isSnapshotStoreError(error) && error.code === "corrupt") {
			// Read without encryption, an encrypted manifest fails its checksum: say which setting to change instead.
			const stored = await store
				.get(manifestObjectKey(snapshotId), { expectedSha256: null, signal })
				.catch(() => undefined);
			if (stored !== undefined) refuseEncryptedManifest(stored, store.url);
			throw corruptManifestError(
				snapshotId,
				context,
				"its stored manifest does not match the checksum recorded for it",
				error,
			);
		}
		throw toSnapshotError(error);
	}
	if (!raw) {
		throw corruptManifestError(snapshotId, context, "its manifest is missing from storage");
	}
	refuseEncryptedManifest(raw, store.url);
	try {
		return JSON.parse(new TextDecoder().decode(raw)) as unknown;
	} catch {
		throw corruptManifestError(snapshotId, context, "its manifest is not valid JSON");
	}
}

/** Validates an in-memory or parsed Manifest v3 payload before publication or restore. */
export function validateImageManifestV3(
	parsed: Partial<BlockdiffImageManifestV3>,
	snapshotId: string,
	context?: ManifestLoadContext,
): BlockdiffImageManifestV3 {
	return validateImageManifest(parsed, snapshotId, context, 3) as BlockdiffImageManifestV3;
}

/** Validates an in-memory or parsed Manifest v4 payload (an image stacked from layers) before publication or restore. */
export function validateImageManifestV4(
	parsed: Partial<BlockdiffImageManifestV4>,
	snapshotId: string,
	context?: ManifestLoadContext,
): BlockdiffImageManifestV4 {
	return validateImageManifest(parsed, snapshotId, context, 4) as BlockdiffImageManifestV4;
}

/**
 * The layers that rebuild a generation's image from its base, oldest first. A v3 manifest is one layer: its `diff`
 * against the base, with only the chunk and range fields a v4 layer may hold, so a writer can stack on it as is.
 */
export function manifestLayers(
	manifest: BlockdiffImageManifestV3 | BlockdiffImageManifestV4,
): readonly BlockdiffManifestLayer[] {
	if (manifest.version === 4) return manifest.layers;
	const { diff } = manifest;
	return [
		{
			generation: manifest.generation,
			snapshotId: manifest.snapshotId,
			against: "base",
			chunkSizeBytes: diff.chunkSizeBytes,
			chunks: diff.chunks.map((chunk) => ({
				bucket: chunk.bucket,
				ranges: chunk.ranges.map((range) => ({ offset: range.offset, length: range.length })),
				dataKey: chunk.dataKey,
				dataSha256: chunk.dataSha256,
				dataBytes: chunk.dataBytes,
				encoding: chunk.encoding,
				rawSha256: chunk.rawSha256,
				rawBytes: chunk.rawBytes,
			})),
			rangeCount: diff.rangeCount,
			diffDataBytes: diff.diffDataBytes,
			storedBytes: diff.storedBytes,
			rawBdiffSha256: diff.rawBdiffSha256,
			imageBytes: manifest.imageBytes,
			...(diff.targetRawSha256 === undefined ? {} : { targetRawSha256: diff.targetRawSha256 }),
		},
	];
}

function validateImageManifest(
	parsed: Partial<BlockdiffImageManifestV3> | Partial<BlockdiffImageManifestV4>,
	snapshotId: string,
	context: ManifestLoadContext | undefined,
	version: 3 | 4,
): BlockdiffImageManifestV3 | BlockdiffImageManifestV4 {
	const failCorrupt = (detail: string): never => {
		throw corruptManifestError(snapshotId, context, `its manifest is invalid (${detail})`);
	};
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		failCorrupt("manifest root must be a JSON object");
	}
	const allowedKeys = version === 4 ? ALLOWED_MANIFEST_V4_KEYS : ALLOWED_MANIFEST_V3_KEYS;
	for (const key of Object.keys(parsed as Record<string, unknown>)) {
		if (!allowedKeys.has(key)) {
			failCorrupt(`unexpected top-level field "${key}"`);
		}
	}
	if (
		parsed.version !== version ||
		parsed.snapshotId !== snapshotId ||
		typeof parsed.generation !== "number" ||
		!Number.isSafeInteger(parsed.generation) ||
		parsed.generation < 1 ||
		!isValidIsoTimestamp(parsed.createdAt) ||
		typeof parsed.os !== "string" ||
		!/^[a-z0-9]{1,32}$/u.test(parsed.os) ||
		typeof parsed.arch !== "string" ||
		!/^[a-z0-9_]{1,32}$/u.test(parsed.arch) ||
		(parsed.imageFormat !== "xfs-raw" &&
			parsed.imageFormat !== "vhdx-ntfs" &&
			parsed.imageFormat !== "apfs-sparseimage") ||
		typeof parsed.imageBytes !== "number" ||
		!Number.isSafeInteger(parsed.imageBytes) ||
		parsed.imageBytes < 1 ||
		parsed.imageBytes > MAX_MANIFEST_IMAGE_BYTES ||
		(parsed.engine !== "metadata-only" && parsed.engine !== "clone-base" && parsed.engine !== "content") ||
		(parsed.chain !== undefined &&
			(typeof parsed.chain !== "string" ||
				!SAFE_SNAPSHOT_ID_RE.test(parsed.chain) ||
				parsed.chain.includes(".."))) ||
		!parsed.base ||
		typeof parsed.base !== "object" ||
		!parsed.diff ||
		typeof parsed.diff !== "object" ||
		!Array.isArray(parsed.diff.chunks)
	) {
		failCorrupt(`does not match chunked disk-image schema v${version}`);
	}
	const manifest = parsed as BlockdiffImageManifestV3 | BlockdiffImageManifestV4;
	try {
		assertValidBaseId(manifest.base.baseId);
	} catch {
		failCorrupt(`base.baseId "${String(manifest.base.baseId)}" is invalid`);
	}
	if (manifest.baseId !== manifest.base.baseId) {
		failCorrupt("top-level baseId does not match base.baseId");
	}
	if (
		typeof manifest.base.rawSha256 !== "string" ||
		!SHA256_HEX_RE.test(manifest.base.rawSha256) ||
		typeof manifest.base.compactSha256 !== "string" ||
		!SHA256_HEX_RE.test(manifest.base.compactSha256) ||
		typeof manifest.base.compactRawSha256 !== "string" ||
		!SHA256_HEX_RE.test(manifest.base.compactRawSha256)
	) {
		failCorrupt("base digest fields must be 64-character lowercase hex SHA-256 strings");
	}
	if (manifest.base.baseId !== computeBaseId(manifest.imageFormat, manifest.base.rawSha256)) {
		failCorrupt("base.baseId does not match imageFormat and base.rawSha256");
	}
	if (manifest.base.compactEncoding !== "bdiff" && manifest.base.compactEncoding !== "bdiff+zstd") {
		failCorrupt(`base.compactEncoding "${String(manifest.base.compactEncoding)}" must be "bdiff" or "bdiff+zstd"`);
	}
	if (typeof manifest.base.envHash !== "string" || manifest.base.envHash.length > 256) {
		failCorrupt("base.envHash must be a string up to 256 characters");
	}
	if (manifest.base.compactKey !== dataObjectKey(manifest.base.compactSha256)) {
		failCorrupt("base.compactKey does not match canonical data key for base.compactSha256");
	}
	if (
		typeof manifest.base.imageBytes !== "number" ||
		!Number.isSafeInteger(manifest.base.imageBytes) ||
		manifest.base.imageBytes < 1 ||
		manifest.base.imageBytes > MAX_MANIFEST_IMAGE_BYTES ||
		typeof manifest.base.compactBytes !== "number" ||
		!Number.isSafeInteger(manifest.base.compactBytes) ||
		manifest.base.compactBytes < 0 ||
		typeof manifest.base.compactRawBytes !== "number" ||
		!Number.isSafeInteger(manifest.base.compactRawBytes) ||
		manifest.base.compactRawBytes < 0
	) {
		failCorrupt("base size fields must be bounded non-negative integers");
	}
	// A raw image keeps its base's size. A sparse bundle (macOS) or dynamic disk file (Windows) grows as the worktree
	// fills, so only the 1 TiB bound applies to it.
	if (manifest.imageFormat === "xfs-raw" && manifest.imageBytes !== manifest.base.imageBytes) {
		failCorrupt(
			`the image size (${manifest.imageBytes} bytes) differs from its base's (${manifest.base.imageBytes} bytes)`,
		);
	}
	const segmentStatesProblem = invalidRawSha256SegmentStates(
		manifest.base.rawSha256SegmentStates,
		manifest.base.imageBytes,
	);
	if (segmentStatesProblem !== undefined) failCorrupt(`base.${segmentStatesProblem}`);
	if (manifest.version === 4) {
		for (const key of Object.keys(manifest.diff)) {
			if (!ALLOWED_MANIFEST_DIFF_KEYS.has(key)) failCorrupt(`unexpected diff field "${key}"`);
		}
	}
	const diffChunkKeys = validateManifestDiffBlock(
		manifest.diff,
		manifest.imageBytes,
		failCorrupt,
		manifest.version === 4,
	);
	// Every layer stays stored while this generation is kept, so a stack's blobs name the chunks of all its layers.
	const chunkDataKeys = manifest.version === 4 ? validateManifestLayers(manifest, failCorrupt) : diffChunkKeys;
	if (!Array.isArray(manifest.blobs) || !manifest.blobs.every((b) => typeof b === "string")) {
		failCorrupt("blobs must be an array of canonical data keys");
	}
	const declaredBlobs = new Set(manifest.blobs);
	const expectedWithBase = new Set<string>([manifest.base.compactKey, ...chunkDataKeys]);
	const matchesChunksOnly =
		declaredBlobs.size === chunkDataKeys.size && [...chunkDataKeys].every((k) => declaredBlobs.has(k));
	const matchesWithBase =
		declaredBlobs.size === expectedWithBase.size && [...expectedWithBase].every((k) => declaredBlobs.has(k));
	if (manifest.blobs.length !== declaredBlobs.size || (!matchesWithBase && !matchesChunksOnly)) {
		failCorrupt("blobs must list exactly the referenced chunk keys (and optional base compact key)");
	}
	if (manifest.rolledBackFromGeneration !== undefined) {
		if (
			typeof manifest.rolledBackFromGeneration !== "number" ||
			!Number.isSafeInteger(manifest.rolledBackFromGeneration) ||
			manifest.rolledBackFromGeneration < 1 ||
			manifest.rolledBackFromGeneration >= manifest.generation
		) {
			failCorrupt("rolledBackFromGeneration must be an integer generation older than this manifest");
		}
	}
	if (manifest.forkedFrom !== undefined) {
		const ff = manifest.forkedFrom;
		if (
			typeof ff !== "object" ||
			ff === null ||
			typeof ff.chain !== "string" ||
			!SAFE_SNAPSHOT_ID_RE.test(ff.chain) ||
			ff.chain.includes("..") ||
			typeof ff.generation !== "number" ||
			!Number.isSafeInteger(ff.generation) ||
			ff.generation < 1 ||
			typeof ff.snapshotId !== "string" ||
			!SAFE_SNAPSHOT_ID_RE.test(ff.snapshotId) ||
			ff.snapshotId.includes("..")
		) {
			failCorrupt("forkedFrom must name a valid source chain, generation, and snapshotId");
		}
		if (
			manifest.generation !== 1 ||
			(manifest.history !== undefined && (!Array.isArray(manifest.history) || manifest.history.length > 0)) ||
			manifest.rolledBackFromGeneration !== undefined
		) {
			failCorrupt("forkedFrom is only allowed on generation 1 of a forked chain, with no history and no rollback");
		}
	}
	if (
		manifest.attestation !== undefined &&
		(manifest.rolledBackFromGeneration !== undefined || manifest.forkedFrom !== undefined)
	) {
		failCorrupt("a rollback or fork generation carries an attestation the mount helper never made for it");
	}
	if (manifest.history !== undefined) {
		if (!Array.isArray(manifest.history)) {
			failCorrupt("history must be an array");
		}
		let prevHistGen = 0;
		for (const h of manifest.history) {
			if (
				typeof h !== "object" ||
				h === null ||
				typeof h.generation !== "number" ||
				!Number.isSafeInteger(h.generation) ||
				h.generation <= prevHistGen ||
				h.generation >= manifest.generation ||
				typeof h.snapshotId !== "string" ||
				!SAFE_SNAPSHOT_ID_RE.test(h.snapshotId) ||
				h.snapshotId.includes("..") ||
				typeof h.manifestSha256 !== "string" ||
				!SHA256_HEX_RE.test(h.manifestSha256) ||
				typeof h.baseId !== "string" ||
				typeof h.dataBytes !== "number" ||
				!Number.isSafeInteger(h.dataBytes) ||
				h.dataBytes < 0 ||
				typeof h.diffDataBytes !== "number" ||
				!Number.isSafeInteger(h.diffDataBytes) ||
				h.diffDataBytes < 0 ||
				!isValidIsoTimestamp(h.createdAt)
			) {
				failCorrupt("history entry has invalid generation order, identifiers, sizes, timestamp, or manifestSha256");
			}
			try {
				assertValidBaseId(h.baseId);
			} catch {
				failCorrupt(`history entry baseId "${String(h.baseId)}" is invalid`);
			}
			if (h.manifestKey !== manifestObjectKey(h.snapshotId)) {
				failCorrupt(`history manifestKey "${String(h.manifestKey)}" does not match snapshotId "${h.snapshotId}"`);
			}
			prevHistGen = h.generation;
		}
	}
	if (manifest.memory !== undefined) {
		const memory = manifest.memory as unknown;
		if (
			typeof memory !== "object" ||
			memory === null ||
			Object.keys(memory).sort().join(",") !== "keyId,snapshotId" ||
			!MEMORY_SNAPSHOT_ID_PATTERN.test(String((memory as { snapshotId?: unknown }).snapshotId)) ||
			!/^[0-9a-f]{16}$/u.test(String((memory as { keyId?: unknown }).keyId))
		) {
			failCorrupt("memory must name a memory image ID and a key ID");
		}
	}
	return manifest;
}

/**
 * Checks one diff (a v3 `diff` or one layer of a v4 stack) against the size of the image it produces; returns its chunk
 * keys. With `knownKeysOnly` (v4), a chunk or range naming any field this build doesn't know is refused.
 */
function validateManifestDiffBlock(
	diff: BlockdiffImageManifestV3["diff"],
	imageBytes: number,
	failCorrupt: (detail: string) => never,
	knownKeysOnly: boolean,
): Set<string> {
	if (
		typeof diff.chunkSizeBytes !== "number" ||
		!Number.isSafeInteger(diff.chunkSizeBytes) ||
		diff.chunkSizeBytes < 4096 ||
		diff.chunkSizeBytes > MAX_SNAPSHOT_CHUNK_SIZE_BYTES ||
		diff.chunkSizeBytes % 4096 !== 0 ||
		typeof diff.rangeCount !== "number" ||
		!Number.isSafeInteger(diff.rangeCount) ||
		diff.rangeCount < 0 ||
		typeof diff.rawBdiffSha256 !== "string" ||
		!SHA256_HEX_RE.test(diff.rawBdiffSha256) ||
		(diff.targetRawSha256 !== undefined &&
			(typeof diff.targetRawSha256 !== "string" || !SHA256_HEX_RE.test(diff.targetRawSha256))) ||
		typeof diff.diffDataBytes !== "number" ||
		!Number.isSafeInteger(diff.diffDataBytes) ||
		diff.diffDataBytes < 0 ||
		diff.diffDataBytes > imageBytes ||
		typeof diff.storedBytes !== "number" ||
		!Number.isSafeInteger(diff.storedBytes) ||
		diff.storedBytes < 0
	) {
		failCorrupt("diff header fields are invalid or out of bounds");
	}
	let prevBucket = -1;
	let totalChunkRawBytes = 0;
	let totalChunkDataBytes = 0;
	let totalRangeCount = 0;
	const chunkDataKeys = new Set<string>();
	for (const chunk of diff.chunks) {
		const zstdMaxBytes =
			typeof chunk?.rawBytes === "number" && Number.isSafeInteger(chunk.rawBytes)
				? chunk.rawBytes + Math.floor(chunk.rawBytes / 128) + 512
				: -1;
		if (
			typeof chunk !== "object" ||
			chunk === null ||
			typeof chunk.bucket !== "number" ||
			!Number.isSafeInteger(chunk.bucket) ||
			chunk.bucket <= prevBucket ||
			typeof chunk.dataSha256 !== "string" ||
			!SHA256_HEX_RE.test(chunk.dataSha256) ||
			typeof chunk.rawSha256 !== "string" ||
			!SHA256_HEX_RE.test(chunk.rawSha256) ||
			chunk.dataKey !== dataObjectKey(chunk.dataSha256) ||
			(chunk.encoding !== "zstd" && chunk.encoding !== "none") ||
			typeof chunk.dataBytes !== "number" ||
			!Number.isSafeInteger(chunk.dataBytes) ||
			chunk.dataBytes < 0 ||
			typeof chunk.rawBytes !== "number" ||
			!Number.isSafeInteger(chunk.rawBytes) ||
			chunk.rawBytes < 0 ||
			chunk.rawBytes > diff.chunkSizeBytes ||
			(chunk.encoding === "none" && chunk.dataBytes !== chunk.rawBytes) ||
			(chunk.encoding === "zstd" && (chunk.dataBytes < 1 || chunk.dataBytes > zstdMaxBytes)) ||
			!Array.isArray(chunk.ranges) ||
			chunk.ranges.length === 0
		) {
			failCorrupt("chunk entry has invalid bucket, digest, key namespace, encoding, or size bounds");
		}
		if (knownKeysOnly) {
			for (const key of Object.keys(chunk)) {
				if (!ALLOWED_MANIFEST_CHUNK_KEYS.has(key)) failCorrupt(`unexpected chunk field "${key}"`);
			}
		}
		prevBucket = chunk.bucket;
		chunkDataKeys.add(chunk.dataKey);
		const bucketStart = chunk.bucket * diff.chunkSizeBytes;
		const bucketEnd = Math.min(bucketStart + diff.chunkSizeBytes, imageBytes);
		if (!(bucketStart < bucketEnd)) {
			failCorrupt("chunk bucket lies outside imageBytes");
		}
		let sumRangeBytes = 0;
		let prevEnd = -1;
		for (const r of chunk.ranges) {
			if (
				typeof r !== "object" ||
				r === null ||
				typeof r.offset !== "number" ||
				!Number.isSafeInteger(r.offset) ||
				r.offset < bucketStart ||
				r.offset % 4096 !== 0 ||
				typeof r.length !== "number" ||
				!Number.isSafeInteger(r.length) ||
				r.length <= 0 ||
				(r.length % 4096 !== 0 && r.offset + r.length !== imageBytes) ||
				r.offset < prevEnd ||
				r.offset + r.length > bucketEnd
			) {
				failCorrupt("chunk range is misaligned, overlapping, or out of bucket/image bounds");
			}
			if (knownKeysOnly) {
				for (const key of Object.keys(r)) {
					if (!ALLOWED_MANIFEST_RANGE_KEYS.has(key)) failCorrupt(`unexpected range field "${key}"`);
				}
			}
			prevEnd = r.offset + r.length;
			sumRangeBytes += r.length;
			totalRangeCount += 1;
		}
		if (sumRangeBytes !== chunk.rawBytes) {
			failCorrupt("chunk rawBytes does not match sum of range lengths");
		}
		totalChunkRawBytes += chunk.rawBytes;
		totalChunkDataBytes += chunk.dataBytes;
	}
	if (
		totalRangeCount !== diff.rangeCount ||
		totalChunkRawBytes !== diff.diffDataBytes ||
		totalChunkDataBytes !== diff.storedBytes
	) {
		failCorrupt("manifest diff totals or rangeCount do not match chunks");
	}
	return chunkDataKeys;
}

/**
 * Checks that a v4 manifest's layers form one stack on its base: 2 to MAX_STACK_LAYERS layers with distinct snapshots,
 * the first against the base, each later one against the layer before it, and the last layer this manifest's `diff`.
 * Layer generations are labels from the chain that wrote each layer (a fork carries its source chain's), so their
 * order isn't checked. Returns every layer's chunk keys.
 */
function validateManifestLayers(
	manifest: BlockdiffImageManifestV4,
	failCorrupt: (detail: string) => never,
): Set<string> {
	const { layers } = manifest;
	if (!Array.isArray(layers) || layers.length < 2 || layers.length > MAX_STACK_LAYERS) {
		failCorrupt(`layers must be a list of 2 to ${MAX_STACK_LAYERS} layers`);
	}
	const keys = new Set<string>();
	const snapshotIds = new Set<string>();
	let previous: BlockdiffManifestLayer | undefined;
	for (const [index, layer] of layers.entries()) {
		const failLayer = (detail: string): never => failCorrupt(`layer ${index + 1}: ${detail}`);
		if (typeof layer !== "object" || layer === null || Array.isArray(layer)) {
			failLayer("must be a JSON object");
		}
		for (const key of Object.keys(layer)) {
			if (!ALLOWED_MANIFEST_LAYER_KEYS.has(key)) failLayer(`unexpected field "${key}"`);
		}
		if (typeof layer.generation !== "number" || !Number.isSafeInteger(layer.generation) || layer.generation < 1) {
			failLayer("generation must be a positive integer");
		}
		if (
			typeof layer.snapshotId !== "string" ||
			!SAFE_SNAPSHOT_ID_RE.test(layer.snapshotId) ||
			layer.snapshotId.includes("..")
		) {
			failLayer("snapshotId is invalid");
		}
		if (snapshotIds.has(layer.snapshotId)) failLayer("snapshotId repeats an earlier layer's");
		snapshotIds.add(layer.snapshotId);
		const against = layer.against as unknown;
		if (previous === undefined) {
			if (against !== "base") failLayer('the first layer must apply against "base"');
		} else if (
			typeof against !== "object" ||
			against === null ||
			Object.keys(against).length !== 2 ||
			(against as { generation?: unknown }).generation !== previous.generation ||
			(against as { snapshotId?: unknown }).snapshotId !== previous.snapshotId
		) {
			failLayer("against must name the generation and snapshotId of the layer before it");
		}
		if (
			typeof layer.imageBytes !== "number" ||
			!Number.isSafeInteger(layer.imageBytes) ||
			layer.imageBytes < 1 ||
			layer.imageBytes > MAX_MANIFEST_IMAGE_BYTES
		) {
			failLayer("imageBytes must be a bounded positive integer");
		}
		if (manifest.imageFormat === "xfs-raw" && layer.imageBytes !== manifest.base.imageBytes) {
			failLayer(
				`the image size (${layer.imageBytes} bytes) differs from its base's (${manifest.base.imageBytes} bytes)`,
			);
		}
		if (!Array.isArray(layer.chunks)) failLayer("chunks must be a list");
		for (const key of validateManifestDiffBlock(layer, layer.imageBytes, failLayer, true)) keys.add(key);
		previous = layer;
	}
	const last = layers[layers.length - 1]!;
	const { diff } = manifest;
	if (
		last.imageBytes !== manifest.imageBytes ||
		last.chunkSizeBytes !== diff.chunkSizeBytes ||
		last.rangeCount !== diff.rangeCount ||
		last.diffDataBytes !== diff.diffDataBytes ||
		last.storedBytes !== diff.storedBytes ||
		last.rawBdiffSha256 !== diff.rawBdiffSha256 ||
		last.targetRawSha256 !== diff.targetRawSha256 ||
		!sameChunks(last.chunks, diff.chunks)
	) {
		failCorrupt("the last layer must be this generation's diff and image size");
	}
	return keys;
}

/** Compares two chunk lists already checked to hold only known fields. */
function sameChunks(a: readonly BlockdiffManifestChunk[], b: readonly BlockdiffManifestChunk[]): boolean {
	return (
		a.length === b.length &&
		a.every((chunk, i) => {
			const other = b[i]!;
			return (
				chunk.bucket === other.bucket &&
				chunk.dataKey === other.dataKey &&
				chunk.dataSha256 === other.dataSha256 &&
				chunk.dataBytes === other.dataBytes &&
				chunk.encoding === other.encoding &&
				chunk.rawSha256 === other.rawSha256 &&
				chunk.rawBytes === other.rawBytes &&
				chunk.ranges.length === other.ranges.length &&
				chunk.ranges.every((r, j) => r.offset === other.ranges[j]!.offset && r.length === other.ranges[j]!.length)
			);
		})
	);
}

/**
 * Why a manifest is more than a save, rollback or fork writes (MAX_MANIFEST_WRITE_BYTES), and what helps: the list of
 * the chain's earlier generations it carries, or the places its own diff changed (`changedPlaces`, given by a save,
 * which may also start a new chain). `what` names the operation; `outcome` says what it left unchanged.
 */
export function manifestTooLargeMessage(options: {
	readonly manifest: { readonly history?: readonly unknown[] };
	readonly bytes: number;
	readonly changedPlaces?: number;
	readonly what: string;
	readonly outcome: string;
}): string {
	const history = options.manifest.history ?? [];
	const historyBytes = Buffer.byteLength(JSON.stringify(history));
	const tooMuch =
		`${options.what} would record ${formatBytesHuman(options.bytes)}, over the ` +
		`${formatBytesHuman(MAX_MANIFEST_WRITE_BYTES)} Atomic can write for one generation`;
	if (options.changedPlaces === undefined && history.length === 0) return `${tooMuch}, so ${options.outcome}.`;
	if (options.changedPlaces === undefined || historyBytes * 2 > options.bytes) {
		return (
			`${tooMuch}, of which the list of the chain's ${history.length} earlier generations takes ` +
			`${formatBytesHuman(historyBytes)}, so ${options.outcome}. Keep fewer generations with snapshots.keepGenerations` +
			(options.changedPlaces === undefined
				? ""
				: ", or save the worktree as a new chain (`atomic snapshots save --new-chain`)") +
			", then try again."
		);
	}
	return (
		`${options.what} changed the worktree image in ${options.changedPlaces} separate places, more than one save can ` +
		`record, so ${options.outcome}. Files rewritten in many small places at once (a large database or cache, for ` +
		"example) cause it. Use the application's own compact or rewrite operation, or remove disposable files (such as " +
		"caches or build output), then save again."
	);
}

/**
 * At most how many bytes a stacked manifest grows by when a layer of `rangeCount` ranges holding `dataBytes` of an
 * `imageBytes` image is added: every range entry and chunk record twice (in the layer and in the manifest's own `diff`),
 * every chunk's key in `blobs`, and the generation's history record. A layer has at most one chunk per bucket of the
 * image, and per bucket it touches (a range crosses into a new bucket at most once per bucket), and a range splits once
 * per bucket boundary it crosses.
 */
function stackedManifestGrowthBound(
	rangeCount: number,
	dataBytes: number,
	imageBytes: number,
	chunkSizeBytes: number,
): number {
	const chunks = Math.min(
		2 * rangeCount + Math.ceil(dataBytes / chunkSizeBytes),
		Math.ceil(imageBytes / chunkSizeBytes),
	);
	const rangeEntries = rangeCount + chunks;
	const rangeEntryBytes = 48; // {"offset":1099511627776,"length":8388608}, at most 42 for an image up to 1 TiB
	const chunkRecordBytes = 512; // a chunk's keys, two SHA-256s, its object key and sizes, at most about 340
	const blobKeyBytes = 128; // "data/sha256/xx/<64 hex>", 81 quoted
	return 2 * (rangeEntries * rangeEntryBytes + chunks * chunkRecordBytes + 1024) + chunks * blobKeyBytes + 4096;
}

/**
 * The chunk size of a layer with `ranges`: LAYER_CHUNK_SIZE_BYTES when its writes are scattered thinly across the image
 * (filling less than SCATTERED_LAYER_BUCKET_FILL of each `chunkSizeBytes` bucket it touches, on average), where a wake
 * would otherwise request a small chunk for each of thousands of buckets; `chunkSizeBytes` when they're dense, whose
 * chunks are already large and would only hold more in memory at once as 64 MiB ones.
 */
function layerChunkSizeBytes(
	ranges: readonly { readonly offset: number; readonly length: number }[],
	chunkSizeBytes: number,
): number {
	let touched = 0;
	let lastTouched = -1;
	let dataBytes = 0;
	for (const range of ranges) {
		if (range.length <= 0) continue;
		const first = Math.max(Math.floor(range.offset / chunkSizeBytes), lastTouched + 1);
		const last = Math.floor((range.offset + range.length - 1) / chunkSizeBytes);
		if (last >= first) touched += last - first + 1;
		lastTouched = Math.max(lastTouched, last);
		dataBytes += range.length;
	}
	return touched > 0 && dataBytes < touched * chunkSizeBytes * SCATTERED_LAYER_BUCKET_FILL
		? LAYER_CHUNK_SIZE_BYTES
		: chunkSizeBytes;
}

/**
 * What the record of one diff against the base's ranges may take in its manifest, within MAX_MANIFEST_WRITE_BYTES: what
 * is left after the fixed fields and the earlier generations the manifest lists (`historyBytes`), at 48 bytes a range
 * piece (a range is split at every chunk boundary it crosses) and 640 a chunk (its record and blob key). Its `.bdiff`
 * stays within `maxDiffBytes`. Undefined when that leaves nothing: merging can't help then, and the save refuses as it
 * would anyway.
 */
function rangeBudgetForOneDiff(options: {
	readonly historyBytes: number;
	readonly chunkSizeBytes: number;
	readonly maxDiffBytes: number;
}): BlockdiffRangeBudget | undefined {
	const maxRecordBytes = MAX_MANIFEST_WRITE_BYTES - 64 * 1024 - options.historyBytes;
	return maxRecordBytes > 0
		? {
				bucketSize: options.chunkSizeBytes,
				pieceBytes: 48,
				bucketRecordBytes: 512 + 128,
				maxRecordBytes,
				maxDiffBytes: options.maxDiffBytes,
			}
		: undefined;
}

/**
 * The manifest of a generation stacked from `layers`, oldest first, the last one its own diff: `manifest`'s fields as
 * version 4, its blobs also naming every layer's chunks, which all stay stored while the generation is kept.
 */
function stackedManifest(
	manifest: BlockdiffImageManifestV3,
	layers: readonly BlockdiffManifestLayer[],
): BlockdiffImageManifestV4 {
	return {
		...manifest,
		version: 4,
		layers,
		blobs: [...new Set([...manifest.blobs, ...layers.flatMap((layer) => layer.chunks.map((c) => c.dataKey))])].sort(),
	};
}

/** Normalizes chronological chain history records, falling back to the head itself if absent. */
export function extractChainHistory(
	headManifest: BlockdiffImageManifestV3 | BlockdiffImageManifestV4,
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
	headManifest: BlockdiffImageManifestV3 | BlockdiffImageManifestV4,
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

/**
 * Why a save, restore or rollback of the worktree at `worktree` was refused: the chain's head in storage is past the
 * generation the worktree holds. Whatever moved the head may have run on this machine or another one.
 */
export function formatHeadAdvancedMessage(options: {
	readonly chain: string;
	readonly worktree: string;
	readonly headGeneration: number;
	readonly expectedGeneration: number;
	readonly headUpdatedAt?: string;
}): string {
	const when = options.headUpdatedAt ? ` (updated ${options.headUpdatedAt})` : "";
	const folder = quoteShellWord(options.worktree);
	return (
		`The head of chain "${options.chain}" is generation ${options.headGeneration}${when}, but the worktree at ` +
		`${options.worktree} is at generation ${options.expectedGeneration}: another save, restore or rollback of the ` +
		"chain, on this machine or another, moved the head since. " +
		`Your local changes are untouched in this worktree and were not saved to "${options.chain}". ` +
		`Run \`atomic snapshots fork --new-chain --worktree ${folder}\` to save this worktree as generation 1 of a new chain, ` +
		`or move your local changes aside and run \`atomic snapshots restore --chain ${quoteShellWord(options.chain)} --into ${folder}\` ` +
		`to switch to generation ${options.headGeneration}.`
	);
}

/**
 * The words of `failure` for a message that goes on after them: a storage error's summary and hint, without the code
 * its own message carries, or else the failure's message.
 */
export function failureText(failure: SnapshotError): string {
	const store =
		isSnapshotStoreError(failure.cause) && failure.cause.message === failure.message ? failure.cause : undefined;
	if (store === undefined) return failure.message;
	return store.hint === "" ? `${store.summary}.` : `${store.summary}. ${store.hint}`;
}

/**
 * The failure of a save or fork after it sent the update that makes generation `generation` the head of chain `chain`,
 * when nothing says whether the storage took it: a reply can be lost after the storage took the update, and the tries
 * after it can then fail. It keeps the failure's code and `retryable`, and says to look at the chain before running
 * the command again, with the settings of `folder`, the one the command read its settings in.
 */
export function unconfirmedHeadUpdateError(
	error: unknown,
	chain: string,
	generation: number,
	folder: string,
): SnapshotError {
	const failure = toSnapshotError(error);
	return new SnapshotError({
		code: failure.code,
		message:
			`${failureText(failure)} Atomic sent the update that makes generation ${generation} the head of chain "${chain}", but can't tell ` +
			`whether the storage took it. Run \`atomic snapshots list --chain ${quoteShellWord(chain)} --worktree ${quoteShellWord(folder)}\` ` +
			"to see, before you run the command again.",
		retryable: failure.retryable,
		cause: error,
	});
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

/** What Atomic's own CLI passes besides the SDK options: its flags, a settings layer of their own. */
export interface SnapshotCliLayerOptions {
	readonly cli?: SnapshotSdkOptions;
	/** The surface that called, when it isn't the CLI (which passes `cli`) or the SDK: the RPC host passes `"rpc"`. */
	readonly surface?: SnapshotCallerSurface;
}

/** The surface whose option names an operation's errors use: the CLI's when it passed its flags, else the SDK's. */
export function callerSurface(options: SnapshotCliLayerOptions): SnapshotCallerSurface {
	return options.surface ?? (options.cli !== undefined ? "cli" : "sdk");
}

/**
 * How a caller on `surface` starts another chain when the one its worktree recorded is gone from storage, retrying with
 * the options this save ran with: a bare save could read other storage, or another worktree, than an override chose.
 * `newChain` keeps a chain the caller named (a chain setting or option, or the session's own), so then only a new
 * chain ID starts another chain.
 */
function newChainAdvice(surface: SnapshotCallerSurface, chainNamed: boolean): string {
	if (surface === "cli") {
		return chainNamed
			? "run the save again with --chain <new id> and its other options kept"
			: "run the save again with --new-chain added and its other options kept";
	}
	if (!chainNamed) return `pass ${snapshotOptionWords(surface).newChain} with the same options`;
	return surface === "rpc"
		? "send set_snapshots with a new `chain`, then save_snapshot again"
		: `pass a new ${snapshotOptionWords(surface).chain} with the same options`;
}

/**
 * What a session's command passes besides its SDK options: its RPC layer, and the chain it falls back to, the session
 * ID, when no setting names a chain and the worktree has none of its own in the storage in use.
 */
export interface SnapshotSessionChainOptions {
	readonly rpc?: SnapshotSdkOptions;
	readonly defaultChain?: string;
	/** Take the worktree's recorded chain only when it was recorded with the storage in use (see `ownChainInStorage`). */
	readonly ownChainInStorageOnly?: boolean;
}

/**
 * The worktree's own chain, from its marker, when the marker was written with `storage`: the same chain name in another
 * storage is another chain, so a command that names no chain must not act on it there.
 */
export function ownChainInStorage(
	marker: Pick<WorktreeChainMarker, "chain" | "storageUrl"> | undefined,
	storage: string | undefined,
): string | undefined {
	return marker !== undefined && storage !== undefined && marker.storageUrl === storage ? marker.chain : undefined;
}

/**
 * Lists every retained generation on a chain (`atomic snapshots list --json`), requiring only
 * hot-path read permissions (no `list` permission needed).
 */
export async function listSnapshots(options: ListSnapshotsOptions = {}): Promise<{
	readonly chain: string;
	readonly head?: SnapshotHeadSummary;
	readonly generations: readonly SnapshotGenerationRecord[];
}> {
	return listSnapshotsInternal(options);
}

export async function listSnapshotsInternal(
	options: ListSnapshotsOptions & SnapshotCliLayerOptions & SnapshotSessionChainOptions = {},
): Promise<{
	readonly chain: string;
	readonly head?: SnapshotHeadSummary;
	readonly generations: readonly SnapshotGenerationRecord[];
}> {
	const cwd = resolve(options.cwd ?? process.cwd());
	const config = await resolveEffectiveSnapshotConfig({
		cwd,
		agentDir: options.agentDir,
		env: options.env,
		cli: options.cli,
		sdk: options.snapshots,
		rpc: options.rpc,
		chainOverride: options.chain,
		requireStorageWhenEnabled: false,
	});
	if (!config.storage) {
		throw toSnapshotError(snapshotStorageError(config));
	}
	const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd, config);
	const localMarker = await readChainMarker(stateDir);
	const chain = resolveChainKey({
		config,
		markerChain: options.ownChainInStorageOnly ? ownChainInStorage(localMarker, config.storage) : localMarker?.chain,
		defaultChain: options.defaultChain,
		mintIfMissing: false,
		surface: callerSurface(options),
	});
	const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
	try {
		const headState = await store.getHead(chain, { signal: options.signal });
		if (!headState) {
			return { chain, generations: [] };
		}
		assertValidChainHead(headState.head, chain);
		const headManifest = await loadImageManifest(
			store,
			headState.head.snapshotId,
			headState.head.manifestSha256,
			options.signal,
			{ chain, generation: headState.head.generation, isHead: true },
		);
		assertHeadMatchesManifest(chain, headState.head, headManifest);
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
/** Store errors that mean a request was refused, so it changed nothing. */
/** Codes of a refusal that says the storage didn't take the request: a head update refused so left the head as it was. */
export const DEFINITE_REFUSAL_CODES: ReadonlySet<string> = new Set([
	"access-denied",
	"credentials-missing",
	"credentials-invalid",
	"credentials-expired",
]);

/** A worktree image mounted at a folder from an image folder other than the configured `snapshots.imageDir`. */
export interface WorktreeImageInOtherFolder {
	readonly imagePath: string;
	/** The image folder that holds it. */
	readonly imageDir: string;
	/** The chain its marker there names, when the marker can be read. */
	readonly chain?: string;
}

/**
 * When `mountPoint` holds a worktree image from another image folder than `imageDir`, as after `snapshots.imageDir`
 * changed while worktrees were set up, that image, its folder and its chain. `undefined` for any other folder.
 */
export async function worktreeImageInOtherFolder(
	mountPoint: string,
	imageDir: string,
	controller: SnapshotMountController,
): Promise<WorktreeImageInOtherFolder | undefined> {
	if (typeof controller.mountedImagePath !== "function") return undefined;
	const imagePath = await controller.mountedImagePath(mountPoint).catch(() => undefined);
	if (imagePath === undefined || !isAbsolute(imagePath)) return undefined;
	const stateDir = dirname(imagePath);
	const otherImageDir = dirname(stateDir);
	if (resolve(otherImageDir) === resolve(imageDir) || !/^wt-[0-9a-f]{24}$/u.test(basename(stateDir))) return undefined;
	const marker = await readChainMarker(stateDir).catch(() => undefined);
	return { imagePath, imageDir: otherImageDir, ...(marker !== undefined ? { chain: marker.chain } : {}) };
}

/** What to do about a worktree whose image is in another image folder than `snapshots.imageDir`. */
export function worktreeInOtherImageFolderMessage(
	mountPoint: string,
	imageDir: string,
	elsewhere: WorktreeImageInOtherFolder,
): string {
	const unmount =
		process.platform === "darwin"
			? `hdiutil detach ${quoteShellWord(mountPoint)}`
			: process.platform === "win32"
				? `Dismount-DiskImage -ImagePath ${quoteShellWord(elsewhere.imagePath)}`
				: `sudo umount ${quoteShellWord(mountPoint)}`;
	const chain = elsewhere.chain ?? "CHAIN_ID";
	return (
		`${mountPoint} is a snapshot worktree whose image is in ${elsewhere.imageDir}, but snapshots.imageDir is now ` +
		`${imageDir}, so Atomic doesn't save it. To keep using it, set snapshots.imageDir back to ${elsewhere.imageDir}. ` +
		`To move it to ${imageDir}: with snapshots.imageDir set back, save it, set snapshots.imageDir to ${imageDir} again, ` +
		`unmount it (\`${unmount}\`), and from outside it run \`atomic snapshots restore --chain ${quoteShellWord(chain)} --into ${quoteShellWord(mountPoint)}\`.`
	);
}

/**
 * Where the way from `folder` down to `path` (`path` included) leaves `folder` in fact: the first part of it that is a
 * link, or the deepest part that exists when it resolves outside `folder`'s real path. `undefined` when every part that
 * exists is a real folder (or file) inside `folder`; parts that don't exist yet are created inside the last one that does.
 */
async function wayOutOf(
	folder: string,
	path: string,
): Promise<{ readonly link: string } | { readonly at: string; readonly resolved: string } | undefined> {
	let at = folder;
	let deepest: string | undefined;
	for (const part of relative(folder, path).split(sep)) {
		at = join(at, part);
		let entry: Awaited<ReturnType<typeof lstat>>;
		try {
			entry = await lstat(at);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") break;
			throw error;
		}
		if (entry.isSymbolicLink()) return { link: at };
		deepest = at;
	}
	if (deepest === undefined) return undefined;
	const [folderReal, deepestReal] = await Promise.all([realpath(folder), realpath(deepest)]);
	return isPathConfinedUnder(folderReal, deepestReal) ? undefined : { at: deepest, resolved: deepestReal };
}

/**
 * Refuses `imagePath`, given for a worktree image that init or restore is about to write, unless it is inside
 * `imageDir`, through folders that are really there: a later save or restore uses the image path a worktree records
 * only inside that folder, and a link on the way would have the image written elsewhere. (A mount helper's image is
 * checked against the helper's folders instead.) When Atomic's own disk tools attach the image (`builtInController`), it must also end in this machine's image extension: Windows mounts an image
 * by its extension, and hdiutil adds its own to any other name.
 */
export async function assertWorktreeImagePathOption(
	imageDir: string,
	imagePath: string,
	builtInController: boolean,
): Promise<void> {
	const folder = resolve(imageDir);
	const path = resolve(imagePath);
	if (!isPathConfinedUnder(folder, path)) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				`The image path "${path}" is outside snapshots.imageDir (${folder}), where Atomic keeps worktree images. ` +
				`Choose a path in ${folder}, leave --image (imagePath) out to use the default one there, or set ` +
				`snapshots.imageDir to ${dirname(path)}.`,
			retryable: false,
		});
	}
	const way = await wayOutOf(folder, path);
	if (way !== undefined) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				("link" in way
					? `The image path "${path}" goes through "${way.link}", a link, and Atomic writes worktree images only into `
					: `The image path "${path}" goes through "${way.at}", which is "${way.resolved}", and Atomic writes worktree images only into `) +
				`folders inside snapshots.imageDir (${folder}). Choose a path in ${folder} that goes through no link, or leave ` +
				"--image (imagePath) out to use the default one there.",
			retryable: false,
		});
	}
	if (!builtInController) return;
	const format = platformImageFormat();
	const extension = imageExtensionForFormat(format);
	if (extname(path).toLowerCase() === extension) return;
	throw new SnapshotError({
		code: "invalid-setting",
		message:
			`The image path "${path}" doesn't end in "${extension}", the extension of worktree images on this machine ` +
			`(${format}), which the disk tools use to tell the image type. Use ` +
			`"${path.slice(0, path.length - extname(path).length)}${extension}", or leave --image (imagePath) out to use ` +
			"the default one.",
		retryable: false,
	});
}

/**
 * The image `marker` records for the worktree at `mountPoint`, which must be inside `imageDir`, or, when `settings`
 * name the mount helper in use, directly in the helper's images folder. One outside it, as
 * when an earlier build set the worktree up with an image path there, is refused with how to save it; a path that
 * leaves `imageDir` through a link is refused as corrupt.
 */
export async function recordedImagePath(
	settings: { readonly imageDir: string; readonly mountHelper?: string; readonly mountHelperImageDir?: string },
	marker: WorktreeChainMarker,
	mountPoint: string,
): Promise<string> {
	// A worktree in a mount helper's slot keeps its image in the helper's images folder.
	const helperImages = settings.mountHelper ? settings.mountHelperImageDir : undefined;
	if (helperImages !== undefined && dirname(resolve(marker.imagePath)) === resolve(helperImages)) {
		return await assertConfinedImagePath(helperImages, marker.imagePath);
	}
	const folder = resolve(settings.imageDir);
	const path = resolve(marker.imagePath);
	if (!isPathConfinedUnder(folder, path)) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				`The worktree at ${mountPoint} keeps its image at "${path}", outside snapshots.imageDir (${folder}), so ` +
				`Atomic doesn't use that image from the worktree's record. Save it by naming the image: ` +
				`\`atomic snapshots save --worktree ${quoteShellWord(mountPoint)} --image ${quoteShellWord(path)}\` ` +
				`(imagePath in the SDK). Then restore the chain into a new folder, which keeps its image in ${folder}: ` +
				`\`atomic snapshots restore --chain ${quoteShellWord(marker.chain)} --into NEW_DIR\`.`,
			retryable: false,
		});
	}
	return await assertConfinedImagePath(folder, path);
}

/**
 * A missing base for a worktree that was set up with other snapshot storage than the one configured now: says the base
 * is still in that earlier storage and how to reach it. Any other error passes through unchanged.
 */
function baseInEarlierStorageError(
	error: unknown,
	where: {
		readonly baseId: string;
		readonly setUpWith: string | undefined;
		readonly storage: string | undefined;
		/** Where the storage in use comes from, which is where the caller sets it back. */
		readonly storageFrom: SnapshotConfigSource;
		readonly hasBaseStorage: boolean;
		readonly surface: SnapshotCallerSurface;
	},
): unknown {
	if (
		!isSnapshotError(error) ||
		error.code !== "base-unavailable" ||
		where.hasBaseStorage ||
		where.setUpWith === undefined ||
		where.storage === undefined ||
		where.setUpWith === where.storage
	) {
		return error;
	}
	return new SnapshotError({
		code: "base-unavailable",
		message:
			`This worktree's base "${where.baseId}" isn't in snapshot storage ${where.storage}; the worktree was set up with ` +
			`${where.setUpWith}. Set ${snapshotOptionWords(where.surface).baseStorage} to the storage that holds that base ` +
			`(${where.setUpWith}, if it still does) so saves read the base from there, or set the snapshot storage from ` +
			`${snapshotStorageFrom(where.storageFrom)} back to ${where.setUpWith}.`,
		retryable: false,
		cause: error,
	});
}

/**
 * The refusal for a worktree whose chain has no head in the snapshot storage now configured, after that storage changed
 * since the worktree last saved: where it saved, and whether the base a new chain here needs is in the base storage now
 * in use. It names only what the worktree's record and that one read show; the record doesn't say where the base was.
 */
async function storageChangedHeadMissing(where: {
	readonly chain: string;
	readonly generation: number;
	readonly baseId: string;
	readonly savedTo: string;
	readonly storage: string;
	/** Where the storage in use comes from: settings, a variable, a flag, an SDK option or the RPC session. */
	readonly storageFrom: SnapshotConfigSource;
	readonly baseStorage: string;
	readonly baseStore: SnapshotObjectStore;
	readonly surface: SnapshotCallerSurface;
	/** Whether the caller named the chain, so that `newChain` would keep it. */
	readonly chainNamed: boolean;
	readonly signal?: AbortSignal;
}): Promise<SnapshotError> {
	const baseFound = await (async (): Promise<boolean | undefined> => {
		try {
			const base = await loadBaseRefFromStore(where.baseStore, where.baseId, where.signal);
			// The record alone doesn't show the base can be read: its data object has to be there too.
			return (await where.baseStore.head(base.compactKey, { signal: where.signal })) !== undefined;
		} catch (error) {
			return isSnapshotError(error) && error.code === "base-unavailable" ? false : undefined;
		}
	})();
	where.signal?.throwIfAborted();
	const words = snapshotOptionWords(where.surface);
	const newChain = newChainAdvice(where.surface, where.chainNamed);
	const startNew =
		baseFound === true
			? `To start a new chain in ${where.storage} from this worktree instead, ${newChain}; its base "${where.baseId}" is in ${where.baseStorage}.`
			: `To start a new chain in ${where.storage} from this worktree instead, Atomic needs its base "${where.baseId}", ` +
				`which it ${baseFound === false ? "didn't find" : "couldn't check"} in ${where.baseStorage}: set ${words.baseStorage} ` +
				`to the storage that held that base when this worktree last saved, then ${newChain}.`;
	return new SnapshotError({
		code: "chain-conflict",
		conflict: "head-missing",
		expectedGeneration: where.generation,
		message:
			`Chain "${where.chain}" has no head in snapshot storage ${where.storage}, and this worktree last saved generation ` +
			`${where.generation} of it to ${where.savedTo}. To keep saving to that chain, set the snapshot storage from ` +
			`${snapshotStorageFrom(where.storageFrom)} back to ${where.savedTo}, with the base storage it used then, if any. ` +
			startNew,
		retryable: false,
	});
}

export async function prepareSnapshotBase(options: PrepareSnapshotBaseOptions): Promise<PrepareSnapshotBaseResult> {
	const prepared = await prepareSnapshotBaseInternal(options);
	return { ...prepared, base: snapshotBaseSummary(prepared.base) };
}

export async function prepareSnapshotBaseInternal(
	options: PrepareSnapshotBaseOptions & SnapshotCliLayerOptions,
): Promise<PreparedSnapshotBase> {
	if (
		options.rebuild === true &&
		(!options.repoUrl ||
			options.sourceImagePath !== undefined ||
			(options.setup !== undefined && options.blueprintHash === undefined))
	) {
		throw new SnapshotError({
			code: "invalid-setting",
			message:
				"rebuild replaces the stored base of a repository source, and only a base made from repoUrl, without " +
				"sourceImagePath, and with a blueprintHash when setup runs is looked up by its source, so there is no stored " +
				"base to replace. Pass repoUrl (and blueprintHash with setup) without sourceImagePath, or leave rebuild out.",
			retryable: false,
		});
	}
	const config = await resolveEffectiveSnapshotConfig({
		cwd: process.cwd(),
		agentDir: options.agentDir,
		env: options.env,
		cli: options.cli,
		sdk: options.snapshots,
		requireStorageWhenEnabled: false,
	});
	const baseStoreOpts = toOpenSnapshotBaseStoreOptions(config, options.env);
	if (!baseStoreOpts && !config.storage) {
		throw toSnapshotError(snapshotStorageError(config));
	}
	const mountController = options.mountController ?? options.snapshots?.mountController;
	if (process.platform === "linux") {
		// Every program the build and later saves run here, named at once before anything is made or cloned.
		const missing = [
			...(mountController === undefined && options.sourceImagePath === undefined
				? await missingTools(LINUX_IMAGE_TOOLS)
				: []),
			...(options.repoUrl !== undefined ? await missingTools(["git"], options.env ?? process.env) : []),
		];
		if (missing.length > 0) throw await missingToolsError(missing);
	}
	const store = await openSnapshotObjectStore(baseStoreOpts ?? toOpenSnapshotObjectStoreOptions(config, options.env));
	try {
		// Fail fast on missing credentials, missing optional cloud auth SDKs, or unreachable/denied
		// storage BEFORE formatting or cloning a repository (read-only HEAD avoids racing on shared probe keys).
		await store.head("bases/.atomic-preflight", { signal: options.signal });
		return await buildAndUploadSnapshotBase(store, {
			baseCacheDir: config.baseCacheDir,
			imageSizeBytes: options.imageSizeBytes ?? config.imageSizeBytes,
			maxImageBytes: config.imageSizeBytes,
			compression: config.compression,
			repoUrl: options.repoUrl,
			ref: options.ref,
			surface: callerSurface(options),
			setup: options.setup,
			sourceImagePath: options.sourceImagePath,
			envHash: options.envHash,
			blueprintHash: options.blueprintHash,
			...(options.rebuild === true ? { rebuild: true } : {}),
			mountController,
			env: options.env,
			// A source record's name is a digest of the repository and commit that storage can see and guess at; with
			// client-side encryption, storage learns nothing about either, so bases aren't looked up by source there.
			reuseSameSource: config.encryption?.mode !== "aes-256-gcm",
			...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
			signal: options.signal,
		});
	} catch (error) {
		throw toSnapshotError(error);
	} finally {
		await store.close();
	}
}

/**
 * Ensures a prepared base (`baseId`) is downloaded, SHA-256 verified, and cached read-only locally
 * (`atomic snapshots host ensure <baseId>`).
 */
export async function ensureSnapshotBase(
	options: EnsureSnapshotBaseOptions,
): Promise<{ readonly base: BlockdiffImageBaseRef; readonly localBasePath: string; readonly cacheHit: boolean }> {
	return ensureSnapshotBaseInternal(options);
}

export async function ensureSnapshotBaseInternal(
	options: EnsureSnapshotBaseOptions & SnapshotCliLayerOptions,
): Promise<{ readonly base: BlockdiffImageBaseRef; readonly localBasePath: string; readonly cacheHit: boolean }> {
	const config = await resolveEffectiveSnapshotConfig({
		cwd: process.cwd(),
		agentDir: options.agentDir,
		env: options.env,
		cli: options.cli,
		sdk: options.snapshots,
		requireStorageWhenEnabled: false,
	});
	const baseStoreOpts = toOpenSnapshotBaseStoreOptions(config, options.env);
	if (!baseStoreOpts && !config.storage) {
		throw toSnapshotError(snapshotStorageError(config));
	}
	const store = await openSnapshotObjectStore(baseStoreOpts ?? toOpenSnapshotObjectStoreOptions(config, options.env));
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
			fromBaseRecord: true,
		});
		return { base, localBasePath: ensured.filePath, cacheHit: ensured.cacheHit };
	} catch (error) {
		throw toSnapshotError(error);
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
	readonly base: SnapshotBaseSummary;
	readonly imagePath: string;
	readonly mountPoint: string;
	readonly usedReflink: boolean;
	readonly baseCacheHit: boolean;
}> {
	const initialized = await initSnapshotWorktreeInternal(options);
	return { ...initialized, base: snapshotBaseSummary(initialized.base) };
}

export async function initSnapshotWorktreeInternal(
	options: InitSnapshotWorktreeOptions & SnapshotCliLayerOptions,
): Promise<{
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
		cli: options.cli,
		sdk: options.snapshots,
		chainOverride: options.chain,
		requireStorageWhenEnabled: false,
	});
	const explicitController = options.mountController ?? options.snapshots?.mountController;
	// The host's mount helper owns its slot folder: Atomic never makes, lists or resolves it.
	const usesMountHelper = explicitController === undefined && config.mountHelper !== undefined;
	// A mount helper's image is checked against the helper's own folders below.
	if (options.imagePath !== undefined && !usesMountHelper) {
		await assertWorktreeImagePathOption(config.imageDir, options.imagePath, explicitController === undefined);
	}
	assertGenerationOption("headMustBe", options.headMustBe);
	assertGenerationOption("expectGeneration", options.expectGeneration);
	for (const [name, value] of [
		["headMustBe", options.headMustBe],
		["expectGeneration", options.expectGeneration],
	] as const) {
		if (value !== undefined && value !== 0) {
			throw new SnapshotError({
				code: "invalid-setting",
				message: `${name} on init must be 0: a new worktree starts at generation 0, before its chain has a head.`,
				retryable: false,
			});
		}
	}
	assertMountHelperRecord(options.expect, config.mountHelper);
	const baseStoreOpts = toOpenSnapshotBaseStoreOptions(config, options.env);
	if (!baseStoreOpts && !config.storage) {
		throw toSnapshotError(snapshotStorageError(config));
	}
	const chain = resolveChainKey({ config, mintIfMissing: true, surface: callerSurface(options) });
	const namedImagePath =
		options.imagePath ??
		(usesMountHelper ? defaultMountHelperImagePath(mountHelperFoldersOf(config), mountPoint) : undefined);
	if (usesMountHelper) {
		assertMountHelperTarget(mountHelperFoldersOf(config), {
			imagePath: namedImagePath,
			mountPoint,
			...(options.expect !== undefined ? { chain } : {}),
		});
	}
	if (options.headMustBe !== undefined) {
		if (!config.storage) throw toSnapshotError(snapshotStorageError(config));
		const chainStore = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
		try {
			const headState = await chainStore.getHead(chain, { signal: options.signal });
			assertHeadIsExpected({
				chain,
				headMustBe: options.headMustBe,
				observed: headState?.head.generation,
				...(headState ? { headUpdatedAt: headState.head.updatedAt } : {}),
				action: "init",
			});
		} finally {
			await chainStore.close();
		}
	}
	const format = platformImageFormat();
	const controller = resolveMountController({
		mountController: explicitController,
		mountHelper: config.mountHelper,
		mountHelperImageDir: config.mountHelperImageDir,
		mountHelperSlotDir: config.mountHelperSlotDir,
	});
	let worktreeLock: RestoreSlotLock | undefined;
	const baseStore = await openSnapshotObjectStore(
		baseStoreOpts ?? toOpenSnapshotObjectStoreOptions(config, options.env),
	);
	try {
		const base = await loadBaseRefFromStore(baseStore, options.baseId, options.signal);
		if (options.expectBase !== undefined) {
			assertExpectedSnapshotBase(base, options.expectBase, `bases/${options.baseId}.json`);
		}
		if (base.os !== process.platform || base.imageFormat !== format) {
			throw new SnapshotError({
				code: "os-mismatch",
				message: `Prepared base "${base.baseId}" is for ${base.os} (${base.imageFormat}) and cannot be initialized on ${process.platform} (${format}).`,
				retryable: false,
			});
		}
		const ensured = await ensureLocalBaseImage(baseStore, base, {
			baseCacheDir: config.baseCacheDir,
			maxImageBytes: config.imageSizeBytes,
			onProgress: options.onProgress,
			signal: options.signal,
			fromBaseRecord: true,
		});

		const { worktreeId, stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint, config);
		// No save or restore of the folder runs while init checks it, replaces its image and mounts it.
		worktreeLock = await lockWorktree(mountPoint, stateDir, "init");
		const alreadyMounted =
			typeof controller.isMounted === "function" ? await controller.isMounted(mountPoint) : false;
		if (!alreadyMounted && options.force !== true && !usesMountHelper) {
			await assertMountPointEmptyBeforeFreshMount(mountPoint, { surface: callerSurface(options) });
		}
		const imagePath = namedImagePath
			? resolve(namedImagePath)
			: join(stateDir, `worktree${imageExtensionForFormat(format)}`);
		// Only images Atomic's own controller attaches get the chain's disk identity: a host's controller or mount
		// helper owns its image bytes.
		const isWindowsBuiltIn = isBuiltInWindowsController(controller) && format === "vhdx-ntfs";
		if (isWindowsBuiltIn) {
			await reclaimOrRefuseWindowsAttachedChainImage({
				imageDir: config.imageDir,
				chain,
				targetImagePath: imagePath,
				targetMountPoint: mountPoint,
				signal: options.signal,
			});
		}
		await ensurePrivateStateFolder(stateDir);
		await assertImageHostRoom(dirname(imagePath), base.imageBytes);
		// The chain's disk identity goes into a staged copy, so the worktree's image path only ever holds a whole image.
		const stagedImagePath = join(dirname(imagePath), `.atomic-clone-${await tempOwnerName()}-${randomUUID()}.tmp`);
		const cloned = await cloneImageReflinkOrCopy(ensured.filePath, stagedImagePath, { mode: 0o600 });
		// Only images Atomic's own controller attaches get the chain's disk identity and a recorded listing: a host's
		// controller or mount helper owns its image bytes.
		const builtInController =
			(options.mountController ?? options.snapshots?.mountController) === undefined && !config.mountHelper;
		const initMarker: WorktreeChainMarker = {
			version: 2,
			worktreeId,
			chain,
			...(config.storage ? { storageUrl: config.storage } : {}),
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
		};
		// Before the image path holds the fresh copy, nothing may still describe the image it replaces: the chain marker,
		// or a pending marker of a save that stopped before recording its generation. Otherwise an init that stops after
		// the copy is in place (a failed mount, a crash) would leave a later save adopting that generation for the copy.
		// The chain marker goes first: while the pending marker still names a listing, replacing the chain marker keeps
		// it, so the pending marker can be put back whole if the copy never takes the image path. Until the pending marker
		// is cleared, the image is still the one it describes.
		const supersedeMarkers = async (): Promise<void> => {
			await writeChainMarker(stateDir, initMarker);
			await clearPendingSaveMarker(stateDir);
		};
		try {
			if (builtInController) {
				await assignWorktreeImageIdentity({ imagePath: stagedImagePath, format, chain, signal: options.signal });
			}
			// The image path never has another image replaced by surprise: one there (an earlier init, or a file that
			// appeared meanwhile) is kept unless the caller forces a fresh copy of the base.
			if (options.force === true) {
				const previousChain = await readChainMarker(stateDir).catch(() => undefined);
				const previousPending = await readPendingSaveMarker(stateDir).catch(() => undefined);
				await supersedeMarkers();
				try {
					await renameNewFile(stagedImagePath, imagePath, options.signal);
				} catch (error) {
					// While the copy is still at its staged name, the image path still holds the image it would have replaced,
					// so that image's markers go back: its chain marker without its listing (the listing it named may be gone),
					// and the pending marker a later save may still adopt.
					if ((await lstat(stagedImagePath).catch(() => undefined))?.isFile() === true) {
						// The pending marker goes back first, so replacing the chain marker keeps the listing it names.
						if (previousPending !== undefined) {
							await writePendingSaveMarker(stateDir, previousPending).catch(() => {});
						}
						if (previousChain !== undefined) {
							const {
								worktreeListingDigest: _digest,
								worktreeListingFixedAt: _fixedAt,
								...withoutListing
							} = previousChain;
							await writeChainMarker(stateDir, withoutListing).catch(() => {});
						} else {
							await unlink(chainMarkerPath(stateDir)).catch(() => {});
						}
					}
					throw error;
				}
			} else if (
				await publishNewFile(
					stagedImagePath,
					imagePath,
					options.signal,
					snapshotOptionWords(callerSurface(options)).force,
				)
			) {
				await supersedeMarkers();
			} else {
				throw new SnapshotError({
					code: "chain-conflict",
					message:
						`"${imagePath}" already holds a worktree image, so init left it as it is. To keep it, mount it with ` +
						`\`atomic snapshots restore --into ${quoteShellWord(mountPoint)}\`; to replace it with a fresh copy of base ` +
						`${base.baseId}, losing what it holds that no snapshot saved, ${snapshotOptionWords(callerSurface(options)).initAgain}.`,
					retryable: false,
				});
			}
		} catch (error) {
			await unlink(stagedImagePath).catch(() => {});
			throw error;
		}
		if (!usesMountHelper) await prepareMountFolder(controller, mountPoint);
		// With Atomic's own mount on macOS and Windows, the listing of the image as it is before the mount, which nothing
		// writes (see image-listing.ts). Otherwise (Linux, or a host's controller) the listing is read from the worktree
		// once the mount has fixed its content.
		const readsSavedImage = builtInController && recordsListing(format);
		const listingBeforeMount = readsSavedImage
			? await readListingBeforeMount(imagePath, format, options.signal)
			: undefined;
		const mountedAt = readsSavedImage ? undefined : await readClock();
		const initMountCtx: Parameters<typeof controller.mount>[0] = {
			imagePath,
			mountPoint,
			format,
			// A new worktree is generation 0, the generation its record names.
			...(options.expect !== undefined
				? { expect: options.expect, generation: options.expectGeneration ?? 0, chain }
				: {}),
			signal: options.signal,
		};
		const checkInitWindows = isWindowsBuiltIn;
		if (checkInitWindows) deferWindowsMountCwdRestore(initMountCtx);
		await controller.mount(initMountCtx);
		if (checkInitWindows) {
			await verifyAndCleanWindowsAttachedAccessPaths({
				imageDir: config.imageDir,
				chain,
				targetImagePath: imagePath,
				targetMountPoint: mountPoint,
				signal: options.signal,
				mountDelta: getWindowsMountReceipt(initMountCtx),
			});
			completeWindowsMountCwdRestore(initMountCtx);
		}
		const imageStamp = await readBackingFileStamp(imagePath).catch(() => undefined);
		// A helper's slot is the helper's: the host never walks it, so it keeps no listing of it.
		const mountedListing =
			mountedAt === undefined || usesMountHelper
				? listingBeforeMount
				: await readListingToRecord(mountPoint, mountedAt, { signal: options.signal }).catch(() => undefined);
		await writeChainMarker(stateDir, {
			...initMarker,
			...(imageStamp ? { imageStamp } : {}),
			...listingMarkerFields(mountedListing),
			imageGeneration: 0,
			updatedAt: new Date().toISOString(),
		});
		await registerMountBinding(config.imageDir, mountPoint, worktreeId, config);

		return {
			chain,
			base,
			imagePath,
			mountPoint,
			usedReflink: cloned.usedReflink,
			baseCacheHit: ensured.cacheHit,
		};
	} finally {
		await worktreeLock?.release();
		await baseStore.close();
	}
}

/** Why `snapshotHead` can't tell whether a folder that `init`, a restore or a save never set up is saved. */
export const WORKTREE_NOT_SET_UP =
	"Atomic has no record of this folder's files on this chain, because `atomic snapshots init`, `restore` or a save didn't set it up here for it, so it can't tell whether they're saved.";

/** Why `snapshotHead` can't tell whether a worktree unmounted since a mounted save changed. */
export const WORKTREE_UNMOUNTED_SINCE_SAVE =
	"The worktree image was unmounted since the last save (by `umount`, detaching, a restart, or a crash), which rewrites part of it, so Atomic can't tell whether its files changed. Mount it again and save it, which stores only what changed.";

/**
 * Checks whether the worktree's chain marker matches the remote chain head without creating a diff.
 * Returns a report rather than throwing on `snapshots-off` or configuration errors.
 */
export async function snapshotHead(options: SnapshotHeadOptions): Promise<SnapshotHeadReport> {
	return snapshotHeadInternal(options);
}

export async function snapshotHeadInternal(options: InternalSnapshotHeadOptions): Promise<SnapshotHeadReport> {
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
		if (!config.on) {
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

		const { stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint, config);
		const localMarker = await readChainMarker(stateDir);
		const chain = resolveChainKey({
			config,
			defaultChain: options.defaultChain,
			markerChain: localMarker?.chain,
			mintIfMissing: false,
			surface: callerSurface(options),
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

		/**
		 * A mount helper's slot is the helper's: Atomic keeps no record of its files, and the helper may mount a copy of
		 * the image, so neither the image file nor anything else tells whether the worktree changed. Head then keeps the
		 * stored head's details but never claims the worktree is saved.
		 */
		const usesMountHelper = config.mountHelper !== undefined && options.snapshots?.mountController === undefined;
		const unverified: SnapshotOmission = {
			reason: "unverified",
			message:
				"Atomic keeps no record of the files in a mount helper's slot, so it can't tell whether this worktree changed since it was last saved or restored.",
		};
		/** A folder `init`, a restore or a save never set up here: there is nothing to compare its files with. */
		const notSetUp: SnapshotOmission = { reason: "unverified", message: WORKTREE_NOT_SET_UP };
		/**
		 * A worktree that was left mounted by a save or restore and then unmounted outside a save (`umount`, detaching,
		 * a restart, or a crash): unmounting rewrites part of the image, so Atomic can't tell whether its files changed
		 * from the moved stamp alone.
		 */
		const unmountedSinceSave: SnapshotOmission = {
			reason: "unverified",
			message: WORKTREE_UNMOUNTED_SINCE_SAVE,
		};
		const mountUnknown: SnapshotOmission = {
			reason: "unverified",
			message:
				"Atomic couldn't tell whether this worktree's image is mounted, so it can't tell whether its files changed since the last save or restore.",
		};
		const noMountedBaseline: SnapshotOmission = {
			reason: "unverified",
			message:
				"Atomic has no checkpoint copy or recorded file listing for this mounted worktree, so it can't tell whether its files changed since the last save or restore.",
		};
		/**
		 * Whether the worktree holds what `marker` recorded. With Atomic's own mount: a tri-state probe
		 * (`builtInWorktreeMountState`) keeps lookup failures separate from confirmed detachment. While mounted, Linux
		 * checks the verified checkpoint clone first (see checkpoint-clone.ts), then every platform compares the mounted
		 * files against the recorded listing and reports `"no-baseline"` (unverified) if neither is usable — never
		 * trusting an unsynced backing-file timestamp while mounted. Only when confirmed detached (or for an SDK
		 * `mountController`) does an untouched backing image stamp prove unchanged; when a worktree saved/set up while
		 * mounted is now confirmed detached with the same backing image file whose stamp moved, Atomic reports
		 * `"unmounted-after-mounted-save"`.
		 */
		const checkWorktreeState = async (
			marker: WorktreeChainMarker,
		): Promise<"unchanged" | "changed" | "unmounted-after-mounted-save" | "mount-unknown" | "no-baseline"> => {
			const controller = resolveMountController({
				mountController: options.snapshots?.mountController,
				mountHelper: config.mountHelper,
			});
			const hasIsMounted = typeof controller.isMounted === "function";
			const usesBuiltIn = options.snapshots?.mountController === undefined && config.mountHelper === undefined;
			let mounted: boolean | undefined;
			if (usesBuiltIn) {
				const state = await builtInWorktreeMountState(mountPoint, controller, options.signal);
				if (state === "unknown") return "mount-unknown";
				if (state === "mounted") {
					if (process.platform === "linux" && marker.imageFormat === "xfs-raw") {
						const byCheckpoint = await mountedImageUnchangedSinceCheckpoint({
							stateDir,
							imagePath: marker.imagePath,
							mountPoint,
							format: marker.imageFormat,
							head: marker,
							signal: options.signal,
						});
						if (byCheckpoint !== undefined) return byCheckpoint ? "unchanged" : "changed";
					}
					const recorded = recordedListingOf(marker);
					if (recorded === undefined) return "no-baseline";
					return (await worktreeMatchesRecordedListing(mountPoint, recorded, {
						isMounted: (mp) =>
							builtInWorktreeMountState(mp, controller, options.signal).then((s) => s === "mounted"),
						signal: options.signal,
					}))
						? "unchanged"
						: "changed";
				}
				mounted = false;
			} else {
				mounted = hasIsMounted ? await controller.isMounted!(mountPoint).catch(() => undefined) : undefined;
			}
			// A marker that recorded no image stamp proves nothing by itself: only a matching listing says unchanged.
			const liveStamp: BackingFileStatStamp | undefined = await readBackingFileStamp(marker.imagePath).catch(
				() => undefined,
			);
			if (
				marker.imageStamp !== undefined &&
				liveStamp !== undefined &&
				backingFileUnchanged(marker.imageStamp, liveStamp)
			) {
				return "unchanged";
			}
			if (hasIsMounted) {
				if (mounted === true) {
					return (await worktreeMatchesRecordedListing(mountPoint, recordedListingOf(marker), {
						isMounted: controller.isMounted!.bind(controller),
						signal: options.signal,
					}))
						? "unchanged"
						: "changed";
				}
				if (mounted === false) {
					const stampTakenWhileMounted =
						typeof marker.savedWhileMounted === "boolean"
							? marker.savedWhileMounted
							: marker.worktreeListingDigest !== undefined;
					const sameFile =
						liveStamp !== undefined &&
						marker.imageStamp !== undefined &&
						liveStamp.dev === marker.imageStamp.dev &&
						liveStamp.ino === marker.imageStamp.ino &&
						(marker.imageFormat !== "xfs-raw" || liveStamp.size === marker.imageStamp.size);
					if (stampTakenWhileMounted && sameFile) return "unmounted-after-mounted-save";
					return "changed";
				}
				return "changed";
			}
			return (await worktreeMatchesRecordedListing(mountPoint, recordedListingOf(marker), {
				signal: options.signal,
			}))
				? "unchanged"
				: "changed";
		};

		const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
		try {
			const headState = await store.getHead(chain, { signal: options.signal });
			if (!headState) {
				// A marker another chain's init, restore or save wrote records nothing about the chain asked for.
				if (localMarker === undefined || localMarker.chain !== chain) {
					return {
						saved: false,
						snapshotId: null,
						chain,
						omitted: [usesMountHelper ? unverified : notSetUp],
						changedPaths: [],
						changedCount: 0,
					};
				}
				if (localMarker.generation === 0) {
					// Nothing saved yet: the worktree is "saved" only while it still holds the base it was set up from.
					if (usesMountHelper) {
						return {
							saved: false,
							snapshotId: null,
							chain,
							baseId: localMarker.baseId,
							omitted: [unverified],
							changedPaths: [],
							changedCount: 0,
						};
					}
					const gen0State = await checkWorktreeState(localMarker);
					if (gen0State !== "unchanged") {
						const omission =
							gen0State === "mount-unknown"
								? mountUnknown
								: gen0State === "no-baseline"
									? noMountedBaseline
									: undefined;
						return {
							saved: false,
							snapshotId: null,
							chain,
							baseId: localMarker.baseId,
							omitted: omission ? [omission] : [],
							changedPaths: omission ? [] : [localMarker.imagePath],
							changedCount: omission ? 0 : 1,
						};
					}
					return {
						saved: true,
						snapshotId: null,
						chain,
						generation: 0,
						...(localMarker.baseId ? { baseId: localMarker.baseId } : {}),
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
			let headManifestError: SnapshotError | undefined;
			const headManifest = await loadImageManifest(
				store,
				headState.head.snapshotId,
				headState.head.manifestSha256,
				options.signal,
				// A worktree of this chain still has the files the advice tells how to save.
				{
					chain,
					generation: headState.head.generation,
					isHead: true,
					...(localMarker?.chain === chain ? { worktree: mountPoint } : {}),
				},
			).catch((error: unknown) => {
				headManifestError = toSnapshotError(error);
				return undefined;
			});
			const headSummary = headManifest ? buildHeadSummary(headState, headManifest) : undefined;
			let effectiveMarker = localMarker;
			const pendingSave = await readPendingSaveMarker(stateDir);
			if (
				pendingSave &&
				pendingSave.chain === chain &&
				pendingSave.generation === headState.head.generation &&
				pendingSave.snapshotId === headState.head.snapshotId &&
				pendingSave.manifestSha256 === headState.head.manifestSha256
			) {
				// Our previous save's head swap succeeded before chain.json was updated. The report goes by the pending
				// marker; the next save or restore, which holds the worktree's lock, makes it the chain marker.
				effectiveMarker = pendingSave;
			}
			const matchesHead =
				effectiveMarker !== undefined &&
				effectiveMarker.chain === chain &&
				effectiveMarker.generation === headState.head.generation &&
				effectiveMarker.snapshotId === headState.head.snapshotId &&
				effectiveMarker.manifestSha256 === headState.head.manifestSha256;
			if (matchesHead && effectiveMarker && usesMountHelper) {
				return {
					saved: false,
					snapshotId: headState.head.snapshotId,
					chain,
					baseId: effectiveMarker.baseId,
					...(headSummary ? { head: headSummary } : {}),
					omitted: [unverified],
					changedPaths: [],
					changedCount: 0,
					...(headManifestError ? { error: headManifestError } : {}),
				};
			}
			if (matchesHead && effectiveMarker) {
				// Verify the local backing image has not been modified since the marker's last save/restore
				// so hosts never treat an image with unsaved local edits as already saved.
				const state = await checkWorktreeState(effectiveMarker);
				if (state === "unchanged" && !headManifestError) {
					return {
						saved: true,
						snapshotId: headState.head.snapshotId,
						chain,
						generation: headState.head.generation,
						baseId: effectiveMarker.baseId,
						...(headSummary ? { head: headSummary } : {}),
					};
				}
				if (state === "unmounted-after-mounted-save" || state === "mount-unknown" || state === "no-baseline") {
					const omission =
						state === "mount-unknown"
							? mountUnknown
							: state === "no-baseline"
								? noMountedBaseline
								: unmountedSinceSave;
					return {
						saved: false,
						snapshotId: headState.head.snapshotId,
						chain,
						baseId: effectiveMarker.baseId,
						...(headSummary ? { head: headSummary } : {}),
						omitted: [omission],
						changedPaths: [],
						changedCount: 0,
						...(headManifestError ? { error: headManifestError } : {}),
					};
				}
				return {
					saved: false,
					snapshotId: headState.head.snapshotId,
					chain,
					baseId: effectiveMarker.baseId,
					...(headSummary ? { head: headSummary } : {}),
					omitted: [],
					changedPaths: state === "unchanged" ? [] : [effectiveMarker.imagePath],
					changedCount: state === "unchanged" ? 0 : 1,
					...(headManifestError ? { error: headManifestError } : {}),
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
				// A helper's slot Atomic set nothing up in may still hold a worktree the helper mounted.
				omitted:
					localMarker === undefined || localMarker.chain !== chain
						? [usesMountHelper ? unverified : notSetUp]
						: [],
				changedPaths: [],
				changedCount: 0,
				...(headManifestError ? { error: headManifestError } : {}),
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
 * unchanged chunks against the current chain head, re-stamps the base and reused chunks safely
 * against concurrent garbage collection, and advances the fenced chain head with history.
 */
export async function saveSnapshot(options: SaveSnapshotOptions): Promise<SnapshotSaveReport> {
	return (await saveSnapshotOrDetachToSave(saveSnapshotInternal, options)).report;
}

/**
 * A save made with `save` (`saveSnapshotInternal`), except that a manual save whose worktree image folder can't make
 * a quick copy (`no-quick-copy`) detaches the worktree, saves it and mounts it again, as a release save that keeps it
 * mounted does, so the same call saves on every file system. Atomic's CLI, the SDK's `saveSnapshot` and a session's
 * save all go through it. `detachedToSave` says whether it took that second path.
 */
export async function saveSnapshotOrDetachToSave(
	save: (options: InternalSaveSnapshotOptions) => Promise<SnapshotSaveReport>,
	options: InternalSaveSnapshotOptions,
): Promise<{ readonly report: SnapshotSaveReport; readonly detachedToSave: boolean }> {
	const report = await save(options);
	if (report.saved || report.error.code !== "no-quick-copy" || (options.reason ?? "manual") !== "manual") {
		return { report, detachedToSave: false };
	}
	return { report: await save({ ...options, reason: "release", keepMounted: true }), detachedToSave: true };
}

/** `unprotectedFolder` for a save report: the first time Windows wouldn't make the worktree's folder refuse new files. */
function unprotectedFolderOf(mountPoint: string | undefined): {
	readonly unprotectedFolder?: { readonly folder: string; readonly reason: string };
} {
	if (mountPoint === undefined) return {};
	const reason = unprotectedWorktreeFolder(mountPoint);
	return reason === undefined ? {} : { unprotectedFolder: { folder: mountPoint, reason } };
}

/**
 * `lowDiskSpace` for a save report when the disk holding the worktree image no longer has room for the image to
 * reach its full size plus the spare (see `measureImageHostSpace`); empty when it does or can't be measured.
 */
async function lowDiskSpaceOf(imagePath: string): Promise<{ readonly lowDiskSpace?: SnapshotImageDiskSpace }> {
	try {
		const st = await stat(imagePath);
		const space = await measureImageHostSpace(dirname(imagePath), st.size, st.blocks * 512);
		return space.freeBytes < space.neededBytes ? { lowDiskSpace: space } : {};
	} catch {
		return {};
	}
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

	if (!config.on) {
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

	let secretValues: readonly Buffer[] = [];
	if (options.scanSecretsFile !== undefined) {
		try {
			secretValues = await readSecretScanValues(options.scanSecretsFile);
		} catch (error) {
			return {
				saved: false,
				omitted: [],
				error: toSnapshotError(error),
				ms: Math.round(performance.now() - started),
			};
		}
	}
	let memoryToSave: { readonly keys: MemoryImageKeys; readonly snapshotId: string } | undefined;
	/** The memory files the sleep checkpoint handed over: this save closes them when it ends. */
	let memoryFiles: readonly MountHelperMemoryFile[] | undefined;
	if (options.memory !== undefined) {
		try {
			if (config.mountHelper === undefined || (options.mountController ?? options.snapshots?.mountController)) {
				throw new SnapshotError({
					code: "invalid-setting",
					message:
						"A sleep save takes the virtual machine's memory from the mount helper's checkpoint: set --mount-helper (snapshots.mountHelper).",
					retryable: false,
				});
			}
			const snapshotId = options.memory.snapshotId ?? newMemorySnapshotId();
			assertMemorySnapshotId(snapshotId);
			memoryToSave = {
				keys: await loadMemoryImageKeys(options.memory.keyFile, {
					diskKey: await diskEncryptionKeyOf(config, options.env),
					env: options.env ?? process.env,
				}),
				snapshotId,
			};
		} catch (error) {
			return {
				saved: false,
				omitted: [],
				error: toSnapshotError(error),
				ms: Math.round(performance.now() - started),
			};
		}
	}
	/** Refuses before any upload when a listed value overlaps a range the save would upload. */
	const scanChangedRanges = async (source: SecretScanSource, bdiffPath: string): Promise<void> => {
		if (secretValues.length === 0) return;
		const header = await readBdiffHeader(bdiffPath);
		await assertNoSecretsInChangedRanges({
			source,
			ranges: header.ranges,
			size: header.targetSize,
			values: secretValues,
			signal: options.signal,
		});
	};
	const reportCheckpoint = (generation: number, attestation: unknown): void => {
		try {
			options.onEvent?.({
				type: "checkpoint-captured",
				generation,
				...(attestation !== undefined ? { attestation } : {}),
			});
		} catch {
			// A listener's failure never changes what the save does.
		}
	};

	const format = platformImageFormat();
	const controller = resolveMountController({
		mountController: options.mountController ?? options.snapshots?.mountController,
		mountHelper: config.mountHelper,
		mountHelperImageDir: config.mountHelperImageDir,
		mountHelperSlotDir: config.mountHelperSlotDir,
		...(memoryToSave !== undefined
			? {
					sleepCheckpoint: (files: readonly MountHelperMemoryFile[]) => {
						memoryFiles = files;
					},
				}
			: {}),
	});
	const hasExplicitCheckpointHost = Boolean(
		config.mountHelper || options.mountController?.checkpoint || options.snapshots?.mountController?.checkpoint,
	);
	// The host's mount helper owns its slot folder and images: Atomic never walks the slot.
	const usesMountHelper =
		config.mountHelper !== undefined &&
		options.mountController === undefined &&
		options.snapshots?.mountController === undefined;
	/**
	 * What a save records about the generation the image file holds: the saved one when the save diffed that file, the
	 * earlier value when a mount helper's copy, which may live elsewhere, was read instead.
	 */
	const imageGenerationAfterSave = (generation: number): { imageGeneration?: number } => {
		if (!usesMountHelper) return { imageGeneration: generation };
		return localMarkerImageGeneration !== undefined ? { imageGeneration: localMarkerImageGeneration } : {};
	};
	let localMarkerImageGeneration: number | undefined;
	let store: SnapshotObjectStore | undefined;
	let baseStore: SnapshotObjectStore | undefined;
	let tempDir: string | undefined;
	/** This save's copy of the image and its staging witness, kept as the next save's parent once its head is published, else deleted. */
	let stagedCheckpoint: StagedCheckpoint | undefined;
	/** Whether this save diffed the image in place where it couldn't clone it, so the kept copy is advanced instead. */
	let advanceKeptCopyAfterPublish = false;
	let releaseDismount: SnapshotCheckpointContext | undefined;
	let releaseExpectedIdentity: FileIdentity | undefined;
	let releaseVerifiedHandle: { close(): Promise<void> } | undefined;
	// The PowerShell session of an idle release's read-only check on Windows, started before the detach.
	let windowsCheck: WindowsReadOnlyCheckSession | undefined;
	let releaseBareFolder = false;
	let releaseAfterMount: ((mountDelta: WindowsMountAttemptDelta | undefined) => Promise<void>) | undefined;
	let worktreeLock: RestoreSlotLock | undefined;

	try {
		assertGenerationOption("headMustBe", options.headMustBe);
		const { worktreeId, stateDir } = await resolveWorktreeStateDir(config.imageDir, mountPoint, config);
		// One save or restore of the worktree at a time, from before its markers and the chain head are read.
		worktreeLock = await lockWorktreeIfSetUp(mountPoint, stateDir, "save");
		let localMarker = await readChainMarker(stateDir);
		localMarkerImageGeneration = localMarker?.imageGeneration;
		const pendingSaveMarker = await readPendingSaveMarker(stateDir);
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
			surface: callerSurface(options),
		});

		const imagePath = options.imagePath
			? resolve(options.imagePath)
			: localMarker?.imagePath
				? await recordedImagePath(usesMountHelper ? config : { imageDir: config.imageDir }, localMarker, mountPoint)
				: undefined;
		if (!imagePath) {
			const elsewhere = await worktreeImageInOtherFolder(
				mountPoint,
				config.imageDir,
				resolveMountController({
					mountController: options.mountController ?? options.snapshots?.mountController,
					mountHelper: config.mountHelper,
				}),
			);
			throw new SnapshotError({
				code: "not-mounted",
				message:
					elsewhere !== undefined
						? worktreeInOtherImageFolderMessage(mountPoint, config.imageDir, elsewhere)
						: `${mountPoint} isn't a snapshot worktree, so there is nothing to save. To make one, create a base with \`atomic snapshots base create --repo <url>\`, then run \`atomic snapshots init --base <baseId> --worktree <dir>\` and work in that folder.`,
				retryable: false,
			});
		}
		// Refuse what the helper would refuse before any scratch file, download or upload.
		if (usesMountHelper) assertMountHelperTarget(mountHelperFoldersOf(config), { imagePath, mountPoint, chain });
		await assertNoWorktreeWriteErrorSinceMount(imagePath, mountPoint, undefined, chain);
		// The room check guards the detach of a mounted worktree. One that isn't mounted (a full disk detached it, a save
		// released it, the machine restarted) has nothing to detach, and the save refuses it below with what happened.
		const measuredWrites = await assertSaveRoom(imagePath, config.maxDiffBytes).catch(async (error: unknown) => {
			if (typeof controller.isMounted === "function" && !(await controller.isMounted(mountPoint))) return undefined;
			throw error;
		});

		// Open and authorize storage BEFORE creating local state or temporary directories.
		store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(config, options.env));
		const baseStoreOpts = toOpenSnapshotBaseStoreOptions(config, options.env);
		const hasExternalBaseStore = baseStoreOpts !== undefined;
		baseStore = baseStoreOpts ? await openSnapshotObjectStore(baseStoreOpts) : store;
		const headState = await store.getHead(chain, { signal: options.signal });
		// The head the caller expects; the head swap below expects this same head, so the save publishes only the next one.
		assertHeadIsExpected({
			chain,
			headMustBe: options.headMustBe,
			observed: headState?.head.generation,
			...(headState ? { headUpdatedAt: headState.head.updatedAt } : {}),
			action: "save",
		});

		// Enforce single-writer ABA fencing (`chain`, `generation`, `snapshotId`, `manifestSha256`).
		let expectedHeadGeneration = 0;
		let expectedEtag: string | undefined;
		let expectedGeneration: string | undefined;
		let headManifest: BlockdiffImageManifestV3 | BlockdiffImageManifestV4 | undefined;

		if (headState) {
			assertValidChainHead(headState.head, chain);
			// Crash recovery: if our previous process committed the head CAS and exited before
			// updating chain.json, pending-save.json matches this exact head -> repair chain.json idempotently.
			if (
				pendingSaveMarker &&
				pendingSaveMarker.chain === chain &&
				pendingSaveMarker.generation === headState.head.generation &&
				pendingSaveMarker.snapshotId === headState.head.snapshotId &&
				pendingSaveMarker.manifestSha256 === headState.head.manifestSha256
			) {
				await writeChainMarker(stateDir, pendingSaveMarker);
				await clearPendingSaveMarker(stateDir);
				localMarker = pendingSaveMarker;
			} else if (pendingSaveMarker) {
				await clearPendingSaveMarker(stateDir).catch(() => {});
			}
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
						worktree: mountPoint,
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
			try {
				headManifest = await loadImageManifest(
					store,
					headState.head.snapshotId,
					headState.head.manifestSha256,
					options.signal,
					{ chain, generation: headState.head.generation, isHead: true, worktree: mountPoint },
				);
			} catch (loadErr) {
				const mapped = toSnapshotError(loadErr);
				if (mapped.code === "corrupt" && mapped.message.includes("missing from storage")) {
					const latest = await store.getHead(chain, { signal: options.signal });
					if (!latest) {
						throw new SnapshotError({
							code: "chain-conflict",
							conflict: "head-missing",
							expectedGeneration: localMarker.generation,
							message: `Chain "${chain}" head disappeared while loading generation ${headState.head.generation}.`,
							retryable: false,
							cause: loadErr,
						});
					}
					if (
						latest.head.generation !== headState.head.generation ||
						latest.head.snapshotId !== headState.head.snapshotId ||
						latest.head.manifestSha256 !== headState.head.manifestSha256
					) {
						throw new SnapshotError({
							code: "chain-conflict",
							conflict: "head-advanced",
							headGeneration: latest.head.generation,
							expectedGeneration: localMarker.generation,
							headUpdatedAt: latest.head.updatedAt,
							message: formatHeadAdvancedMessage({
								chain,
								worktree: mountPoint,
								headGeneration: latest.head.generation,
								expectedGeneration: localMarker.generation,
								headUpdatedAt: latest.head.updatedAt,
							}),
							retryable: false,
							cause: loadErr,
						});
					}
				}
				throw loadErr;
			}
			assertHeadMatchesManifest(chain, headState.head, headManifest);
		} else if (localMarker && localMarker.chain === chain && localMarker.generation > 0) {
			if (options.newChain !== true) {
				// `newChain` keeps a chain named by a setting or an option, and moves to the session's own chain when there is
				// one (which may hold a head already), so then the advice asks for a new ID.
				const chainNamed = (config.chain?.trim() ?? "") !== "" || (options.defaultChain?.trim() ?? "") !== "";
				const savedTo = localMarker.storageUrl;
				if (savedTo !== undefined && config.storage !== undefined && savedTo !== config.storage) {
					// Snapshot storage changed since this worktree last saved. Say where it saved, and whether the base a new
					// chain here needs is in the base storage now in use; never where it might be, which the marker can't tell.
					throw await storageChangedHeadMissing({
						chain,
						generation: localMarker.generation,
						baseId: localMarker.baseId,
						savedTo,
						storage: config.storage,
						storageFrom: config.storageSource === "default" ? "settings" : config.storageSource,
						baseStorage: config.baseStorage ?? config.storage,
						baseStore,
						surface: callerSurface(options),
						chainNamed,
						signal: options.signal,
					});
				}
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-missing",
					expectedGeneration: localMarker.generation,
					message: `Chain "${chain}" head is missing from storage although this worktree holds generation ${localMarker.generation}. If this storage is new or was emptied on purpose, start a new chain: ${newChainAdvice(callerSurface(options), chainNamed)}.`,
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
		let baseRefFromRecord = false;
		let localBasePath: string;
		await ensurePrivateStateFolder(stateDir);
		// With a mount helper the image folder is the helper's: keep this save's scratch files in the worktree's state folder.
		const scratchParent = config.mountHelper ? stateDir : dirname(imagePath);
		const tmpRoot = join(scratchParent, ".atomic-save-tmp");
		if (!config.mountHelper) await ensurePrivateStateFolder(dirname(imagePath));
		await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
		// Reclaim any stale temporary directories, image copies and probe files left by dead crashed save processes.
		await sweepStalePidTempEntries(tmpRoot, "save-");
		await sweepStaleImageTempFiles(config.mountHelper ? [stateDir] : [dirname(imagePath), stateDir], {
			reclaimStaleMount: detachStaleLogReplayCopy,
		});
		await sweepStaleWorktreeFolders(config.imageDir, { reclaimStaleMount: detachStaleLogReplayCopy });
		tempDir = await mkdtemp(join(tmpRoot, `save-${await tempOwnerName()}-`));

		if (targetBaseId) {
			assertValidBaseId(targetBaseId);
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
				baseRef = await loadBaseRefFromStore(baseStore, targetBaseId, options.signal).catch((error: unknown) => {
					throw baseInEarlierStorageError(error, {
						baseId: targetBaseId,
						setUpWith: localMarker?.storageUrl,
						storage: config.storage,
						storageFrom: config.storageSource === "default" ? "settings" : config.storageSource,
						hasBaseStorage: hasExternalBaseStore,
						surface: callerSurface(options),
					});
				});
				baseRefFromRecord = true;
			}
			if (options.baseImagePath) {
				const srcBasePath = resolve(options.baseImagePath);
				// Clone caller-supplied explicit base into a private read-only sibling temp file FIRST,
				// then verify size + SHA-256 on THAT immutable copy and pass THAT copy to blockdiffCreate
				// so a concurrent modification to the caller's path can never produce a silent wrong diff.
				const baseStat = await lstat(srcBasePath).catch(() => undefined);
				if (!baseStat?.isFile()) {
					throw new SnapshotError({
						code: "wrong-base",
						message: `Explicit base image "${srcBasePath}" does not exist or is not a regular file.`,
						retryable: false,
					});
				}
				if (baseStat.size !== baseRef.imageBytes) {
					throw new SnapshotError({
						code: "wrong-base",
						message: `Explicit base image "${srcBasePath}" size (${baseStat.size} bytes) does not match base "${baseRef.baseId}" (${baseRef.imageBytes} bytes).`,
						retryable: false,
					});
				}
				const privateBaseCopy = join(tempDir, `explicit-base-${randomUUID()}${imageExtensionForFormat(format)}`);
				await cloneImageReflinkOrCopy(srcBasePath, privateBaseCopy, { mode: 0o444 });
				const actualBaseHash = await sha256FileStreaming(privateBaseCopy, options.signal);
				if (actualBaseHash.size !== baseRef.imageBytes || actualBaseHash.sha256 !== baseRef.rawSha256) {
					throw new SnapshotError({
						code: "wrong-base",
						message: `Explicit base image "${srcBasePath}" digest (${actualBaseHash.sha256}) does not match base "${baseRef.baseId}" (${baseRef.rawSha256}).`,
						retryable: false,
					});
				}
				localBasePath = privateBaseCopy;
			} else {
				const ensured = await ensureLocalBaseImage(baseStore, baseRef, {
					baseCacheDir: config.baseCacheDir,
					signal: options.signal,
					fromBaseRecord: baseRefFromRecord,
				});
				localBasePath = ensured.filePath;
			}
			// A separate, read-only base store: check the remote compact base before publishing a head that names it, even
			// when the local cache already holds the base.
			if (hasExternalBaseStore && baseStoreOpts) {
				const { cacheDir: _readThroughCache, ...originOpts } = baseStoreOpts;
				const originStore = await openSnapshotObjectStore(originOpts);
				try {
					await assertRemoteBaseIntact(originStore, baseRef, {
						baseCacheDir: config.baseCacheDir,
						scope: sha256Bytes(
							new TextEncoder().encode(
								JSON.stringify({
									url: originOpts.url,
									credentialFile: originOpts.credentialFile ?? null,
									credential: originOpts.credential ?? null,
									encryption: originOpts.encryption ?? null,
								}),
							),
						),
						encrypted: originOpts.encryption?.mode === "aes-256-gcm",
						workDir: tempDir,
						signal: options.signal,
					});
				} finally {
					await originStore.close().catch(() => {});
				}
			}
		} else {
			if (hasExternalBaseStore) {
				throw new SnapshotError({
					code: "base-unavailable",
					message:
						"When snapshots.baseStorage is configured, pass an existing prepared baseId instead of uploading a base from a document save.",
					retryable: false,
				});
			}
			if (secretValues.length > 0) {
				// The scan reads only what changed against the base, so a base this save would upload is never scanned.
				throw new SnapshotError({
					code: "invalid-setting",
					message:
						"A save that scans for secrets can't also upload a new base, because the scan reads only what changed against the base. " +
						`Publish the base first (\`atomic snapshots base create\`), then save with ${snapshotOptionWords(callerSurface(options)).baseId}. Nothing was uploaded.`,
					retryable: false,
				});
			}
			const built = await buildAndUploadSnapshotBase(store, {
				baseCacheDir: config.baseCacheDir,
				imageSizeBytes: config.imageSizeBytes,
				maxImageBytes: config.imageSizeBytes,
				compression: config.compression,
				sourceImagePath: resolve(options.baseImagePath!),
				mountController: controller,
				env: options.env,
				signal: options.signal,
			});
			baseRef = built.base;
			localBasePath = built.localBasePath;
		}

		// A release save leaves the worktree detached unless its caller keeps it mounted; then, like a save a person
		// runs from outside the worktree, it may still detach it to diff it where no quick copy is possible, and
		// mounts it again.
		const keepMountedAfterSave = options.keepMounted ?? options.reason !== "release";
		const releaseMount = !keepMountedAfterSave;

		// Nothing in the worktree changed since the head generation's content was fixed: skip the pause, the
		// diff and the upload, so an idle worktree does not add a generation (pausing, detaching and mounting
		// alone rewrite file system bookkeeping in the image). With the built-in Linux mount, the image is
		// compared with the copy of it this worktree keeps by extent maps alone, so no clock can make a write
		// look old (see checkpoint-clone.ts); elsewhere the files themselves (see worktree-changes.ts). A host
		// that attests each checkpoint always gets a checkpoint, and so a generation of its own.
		const usesBuiltInMount =
			options.mountController === undefined &&
			options.snapshots?.mountController === undefined &&
			!config.mountHelper;
		const linuxCheckpoints = usesBuiltInMount && process.platform === "linux";
		// Linux and macOS keep a copy of the head's image to diff the next save against (see checkpoint-clone.ts).
		const keptCheckpoints = usesBuiltInMount && (process.platform === "linux" || process.platform === "darwin");
		const headCheckpoint: CheckpointHead | undefined = headState
			? {
					chain,
					generation: headState.head.generation,
					snapshotId: headState.head.snapshotId,
					manifestSha256: headState.head.manifestSha256,
				}
			: undefined;
		const idleContext: SnapshotCheckpointContext = {
			imagePath,
			mountPoint,
			format,
			chain,
			generation: expectedHeadGeneration,
			baseId: baseRef.baseId,
			signal: options.signal,
		};
		const unchangedSinceHead = async (marker: WorktreeChainMarker): Promise<boolean> => {
			if (linuxCheckpoints && headCheckpoint !== undefined) {
				const byCheckpoint = await mountedImageUnchangedSinceCheckpoint({
					stateDir,
					imagePath,
					mountPoint,
					format,
					head: headCheckpoint,
					signal: options.signal,
				});
				if (byCheckpoint !== undefined) return byCheckpoint;
			}
			const recordedListing = recordedListingOf(marker);
			return (
				(usesBuiltInMount &&
					marker.imageStamp !== undefined &&
					(!linuxCheckpoints || recordedListing !== undefined) &&
					(await linuxImageUnchangedSince(idleContext, marker.imageStamp))) ||
				(await worktreeMatchesRecordedListing(mountPoint, recordedListing, {
					...(typeof controller.isMounted === "function"
						? { isMounted: controller.isMounted.bind(controller) }
						: {}),
					signal: options.signal,
				}))
			);
		};
		if (
			headState &&
			headManifest &&
			memoryToSave === undefined &&
			!hasExplicitCheckpointHost &&
			!releaseMount &&
			// A full save of a stacked head stores it as one diff even with nothing written since: starting the stack over
			// is what it is for.
			!(options.full === true && headManifest.version === 4) &&
			localMarker !== undefined &&
			localMarker.chain === chain &&
			localMarker.generation === headState.head.generation &&
			localMarker.snapshotId === headState.head.snapshotId &&
			resolve(localMarker.imagePath) === imagePath &&
			headManifest.base.rawSha256 === baseRef.rawSha256 &&
			(await unchangedSinceHead(localMarker))
		) {
			const liveHead = await store.getHead(chain, { signal: options.signal });
			const baseAlive =
				liveHead !== undefined &&
				liveHead.head.generation === headState.head.generation &&
				liveHead.head.snapshotId === headState.head.snapshotId &&
				liveHead.head.manifestSha256 === headState.head.manifestSha256 &&
				(hasExternalBaseStore ||
					(await store.touch(baseRef.compactKey, {
						expectedSha256: baseRef.compactSha256,
						signal: options.signal,
					})));
			if (baseAlive) {
				return {
					saved: true,
					partial: false,
					snapshotId: headState.head.snapshotId,
					chain,
					generation: headState.head.generation,
					baseId: baseRef.baseId,
					engine: headManifest.engine,
					compression: config.compression,
					diffDataBytes: headManifest.diff.diffDataBytes,
					uploadedBytes: 0,
					totalBytes: headManifest.imageBytes,
					unchanged: true,
					...(headManifest.attestation !== undefined ? { attestation: headManifest.attestation } : {}),
					omitted: [],
					notPreserved: [],
					...unprotectedFolderOf(mountPoint),
					...(await lowDiskSpaceOf(imagePath)),
					ms: Math.round(performance.now() - started),
				};
			}
		}

		// A release save of a worktree that still holds its head generation's files still detaches it, but publishes
		// nothing: detaching alone rewrites the image's own bookkeeping, which would otherwise make a new generation.
		// The mounted listing is only the first sign. The proof is the detached image itself, attached read-only: a
		// write that lands before the detach shows there, and then the save diffs and publishes as before. So this
		// can only skip work, never lose a write. Only on macOS and Windows (a Linux release takes the usual save path),
		// and only for a worktree Atomic mounts itself: a host's mount controller or mount helper owns its image, and
		// Atomic neither attaches it nor stops the host's writers, so such a release saves in full.
		const checksIdleRelease =
			releaseMount && usesBuiltInMount && (format === "apfs-sparseimage" || format === "vhdx-ntfs");
		const idleRecorded =
			checksIdleRelease &&
			headState &&
			headManifest &&
			!hasExplicitCheckpointHost &&
			localMarker !== undefined &&
			localMarker.chain === chain &&
			localMarker.generation === headState.head.generation &&
			localMarker.snapshotId === headState.head.snapshotId &&
			resolve(localMarker.imagePath) === imagePath &&
			headManifest.base.rawSha256 === baseRef.rawSha256
				? recordedListingOf(localMarker)
				: undefined;
		const idleCandidate =
			idleRecorded !== undefined && localMarker !== undefined && headState && headManifest
				? { recorded: idleRecorded, marker: localMarker, head: headState.head, manifest: headManifest }
				: undefined;
		// On Windows, PowerShell and its Storage module load while the release reads the files and detaches the worktree.
		if (idleCandidate !== undefined && format === "vhdx-ntfs") {
			windowsCheck = await WindowsReadOnlyCheckSession.start(imagePath);
		}

		const rawBdiffPath = join(tempDir, `diff-${randomUUID()}.bdiff`);
		const native = loadNativeBlockdiff();
		const nextGenNumber = expectedHeadGeneration + 1;

		// With the built-in Linux or macOS mount, this save diffs against the copy of the head's image this worktree
		// keeps, so it stores only what was written since: one more layer on the head's stack. It writes a full .bdiff
		// against the base instead when no verified single-link copy matching the binding's recorded stamp is present,
		// when the stack would pass MAX_STACK_LAYERS_WRITTEN, or when the stack's layers would hold more than
		// MAX_STACK_BYTES_PER_FULL_DIFF times a full diff's bytes or more than snapshots.maxDiffBytes (see the bounds
		// below for where extent maps can't measure).
		const headLayers = headManifest ? manifestLayers(headManifest) : [];
		const retryableIoFallback = (error: unknown): undefined => {
			if (isSnapshotError(error) && error.code === "io" && error.retryable) return undefined;
			throw error;
		};
		let canStack =
			options.full !== true &&
			keptCheckpoints &&
			headCheckpoint !== undefined &&
			headManifest !== undefined &&
			headManifest.base.rawSha256 === baseRef.rawSha256 &&
			headLayers.length < MAX_STACK_LAYERS_WRITTEN &&
			(await keptStackParent(stateDir, headCheckpoint, imagePath).catch(retryableIoFallback)) !== undefined;
		// The layers under the head stay stored while it is kept (a collection marks its manifest whole), but something
		// outside Atomic can delete one. Once per grace period a stacked save checks that every chunk of them is still
		// there, and when one isn't, stores one diff against the base instead of a layer on a stack that can't be
		// restored. A check that can't reach storage fails the save.
		let lowerLayersCheckedAt: string | undefined;
		if (canStack && headCheckpoint !== undefined) {
			const checkedAt = await keptLowerLayersCheckedAt(stateDir, headCheckpoint, imagePath).catch(
				retryableIoFallback,
			);
			const age = checkedAt === undefined ? undefined : Date.now() - checkedAt.getTime();
			if (age !== undefined && age >= 0 && age < DEFAULT_SNAPSHOT_GRACE_SECONDS * 1000) {
				lowerLayersCheckedAt = checkedAt!.toISOString();
			} else {
				const checkStartedAt = new Date().toISOString();
				const keys = [...new Set(headLayers.flatMap((layer) => layer.chunks.map((chunk) => chunk.dataKey)))];
				const layerStore = store;
				const found = await runBounded(
					keys,
					16,
					// A one-byte read on a pooled connection where storage has one, rather than reading the object's metadata (a
					// HEAD, on Azure Blob and S3, closes its connection).
					async (key) => await objectStored(layerStore, key, { signal: options.signal }),
					options.signal,
				);
				if (found.every(Boolean)) {
					lowerLayersCheckedAt = checkStartedAt;
				} else {
					await forgetCheckpointClones(stateDir);
					canStack = false;
				}
			}
		}
		const stageCheckpoint = async (
			targetPath: string,
			expectedCopy?: BackingFileStatStamp,
			verifiedFd?: number,
		): Promise<void> => {
			if (!keptCheckpoints) return;
			if (verifiedFd === undefined && targetPath !== imagePath) {
				stagedCheckpoint = await stageCheckpointClone(stateDir, targetPath, expectedCopy);
				return;
			}
			// The image itself, detached or never mounted, is diffed in place: keep a reflink (or APFS) clone of it as it is
			// now. When a Linux verified fd is open, clone through `/proc/self/fd/<fd>` so ancestor renames cannot swap it.
			const sourcePath = verifiedFd !== undefined ? `/proc/self/fd/${verifiedFd}` : imagePath;
			const stagedPath = join(stateDir, `checkpoint-staged-${randomUUID()}.img`);
			stagedCheckpoint = await cloneImageReflinkOrCopy(sourcePath, stagedPath, { requireReflink: true, mode: 0o400 })
				.then(async () => {
					const staged = await captureStagedCheckpointWitness(stagedPath, { requireSingleLink: true });
					if (staged === undefined) await discardCheckpointClone(stagedPath);
					return staged;
				})
				.catch(async () => {
					await discardCheckpointClone(stagedPath);
					return undefined;
				});
			advanceKeptCopyAfterPublish = stagedCheckpoint === undefined;
		};
		// The earlier generations the new manifest lists: every one before it, or the last keepGenerations - 1 of them.
		const priorHistory =
			headState && headManifest
				? extractChainHistory(headManifest, headState.head.generation, headState.head.manifestSha256)
				: [];
		const keptHistory =
			config.keepGenerations !== undefined
				? priorHistory.slice(Math.max(0, priorHistory.length - Math.max(0, config.keepGenerations - 1)))
				: priorHistory;
		// When the record of one diff against the base wouldn't fit in what a save writes beside that list, the diff
		// merges nearby ranges within a chunk, writing the unchanged bytes between them, as far as the record needs and
		// while the diff stays within what the room check measured the save may write and the room on the disk it's
		// written to, measured just before: a worktree changed in more separate places than one record can list still
		// saves, uploading a little more. Not when the room check measured nothing, nor with a separate base storage: the
		// bytes between changes are the base's, which that storage keeps under its own access.
		const historyBytes = Buffer.byteLength(JSON.stringify(keptHistory));
		const fullDiffRangeBudget = async (): Promise<BlockdiffRangeBudget | undefined> => {
			if (hasExternalBaseStore || measuredWrites === undefined) return undefined;
			const room = await mergedDiffRoom(dirname(rawBdiffPath), measuredWrites);
			return room === undefined
				? undefined
				: rangeBudgetForOneDiff({ historyBytes, chunkSizeBytes: config.chunkSizeBytes, maxDiffBytes: room });
		};
		/** Diffs the image at `targetPath` (or directly via `verifiedFd` when pinned) against the verified kept parent descriptor when stacking is right, else against the base. */
		const diffAgainstParentOrBase = async (
			targetPath: string,
			verifiedFd?: number,
		): Promise<{
			readonly created: BlockdiffCreateResult;
			readonly stacked: boolean;
			readonly parentPath?: string;
			readonly parentIdentity?: KeptCopyIdentity;
		}> => {
			const measureTarget =
				verifiedFd !== undefined ? { targetFd: verifiedFd, targetFile: stateDir } : { targetFile: targetPath };
			const createTarget = verifiedFd !== undefined ? { targetFd: verifiedFd } : { targetFile: targetPath };
			if (verifiedFd !== undefined) {
				// Populate the per-device CoW probe cache from `stateDir` so extent-map diffing never depends on `dirname(targetPath)`.
				await native.blockdiffProbe(stateDir).catch(() => undefined);
			}
			const verifiedParent =
				canStack && headCheckpoint !== undefined
					? await openVerifiedKeptStackParent(stateDir, headCheckpoint, imagePath)
					: undefined;
			if (verifiedParent !== undefined) {
				try {
					const { path: parentPath, handle: parentHandle, identity: parentIdentity } = verifiedParent;
					let measurable = true;
					// Omit baseFile so an older native binary that doesn't recognize baseFd fails argument validation
					// instead of silently reopening parentPath, and require explicit usedBaseFd confirmation on results.
					const delta = await native
						.blockdiffMeasure({ ...measureTarget, baseFd: parentHandle.fd })
						.catch((error: unknown) => {
							measurable = (error as { code?: unknown } | undefined)?.code !== "UNSUPPORTED";
							return undefined;
						});
					const full =
						delta === undefined || delta.usedBaseFd !== true
							? undefined
							: await native
									.blockdiffMeasure({ ...measureTarget, baseFile: localBasePath })
									.catch(() => undefined);
					// On macOS a worktree image made by a full copy (before Atomic cloned images there) shares no blocks with
					// its base, and a base cache on another volume can't be measured against: the stack is bounded as where
					// extent maps can't measure, rather than every save storing one diff against the base.
					if (process.platform === "darwin" && delta !== undefined && full?.sharedExtentsFound !== true) {
						measurable = false;
					}
					// Where extent maps can't measure the layer (no reflink, a Mac volume that isn't APFS, a copy that shares
					// no blocks), it is made against the verified open parent descriptor by whichever engine the files allow.
					// A full diff isn't measured there (that would read the whole image again), so the stack's first layer, the
					// full diff when the stack began, stands in for it: the stack's raw bytes stay within
					// MAX_STACK_BYTES_PER_FULL_DIFF times that layer's. The stack must also fit in snapshots.maxDiffBytes, raw
					// and stored (the new layer counted raw), as restore checks, and its manifest must stay within what a save
					// writes.
					if (!measurable) {
						const created = await native
							.blockdiffCreate({
								bdiffOutput: rawBdiffPath,
								...createTarget,
								baseFd: parentHandle.fd,
								engine: "auto",
								verify: true,
							})
							.catch(() => undefined);
						if (created !== undefined) {
							const stillMatches =
								created.usedBaseFd === true &&
								(await verifiedKeptCopyHandleUnchanged(parentHandle, parentPath, parentIdentity));
							const stackBytes =
								headLayers.reduce((sum, layer) => sum + layer.diffDataBytes, 0) + created.diffDataBytes;
							const stackStoredBytes =
								headLayers.reduce((sum, layer) => sum + layer.storedBytes, 0) + created.diffDataBytes;
							// As below, the head's manifest grown by what this layer can add must stay within what a save writes.
							const manifestFits =
								Buffer.byteLength(JSON.stringify(headManifest)) +
									stackedManifestGrowthBound(
										created.rangeCount,
										created.diffDataBytes,
										created.targetSize,
										config.chunkSizeBytes,
									) <=
								MAX_MANIFEST_WRITE_BYTES;
							if (
								stillMatches &&
								stackBytes <= MAX_STACK_BYTES_PER_FULL_DIFF * (headLayers[0]?.diffDataBytes ?? 0) &&
								stackBytes <= config.maxDiffBytes &&
								stackStoredBytes <= config.maxDiffBytes &&
								manifestFits
							) {
								return { created, stacked: true, parentPath, parentIdentity };
							}
							await unlink(rawBdiffPath).catch(() => {});
						}
					}
					// The bounds need both measures: without the one against the base (a base cache on another file system), or
					// when the image shares no blocks with the base (then a full diff compares contents, and can be smaller than
					// the extent maps say), the save stores one diff against the base. A wake downloads every layer, so the
					// stack must also fit in snapshots.maxDiffBytes, as restore checks: raw bytes, and stored bytes counting
					// the new layer's as raw.
					const stackBytes =
						headLayers.reduce((sum, layer) => sum + layer.diffDataBytes, 0) + (delta?.diffDataBytes ?? 0);
					const stackStoredBytes =
						headLayers.reduce((sum, layer) => sum + layer.storedBytes, 0) + (delta?.diffDataBytes ?? 0);
					// A reader refuses a manifest over MAX_MANIFEST_JSON_BYTES, and a stacked manifest holds every layer's chunk
					// records: the save stacks only while the head's manifest, grown by at most what the new layer can add,
					// stays within what a save writes.
					const stackManifestFits =
						delta !== undefined &&
						Buffer.byteLength(JSON.stringify(headManifest)) +
							stackedManifestGrowthBound(
								delta.rangeCount,
								delta.diffDataBytes,
								delta.targetSize,
								config.chunkSizeBytes,
							) <=
							MAX_MANIFEST_WRITE_BYTES;
					if (
						delta !== undefined &&
						delta.usedBaseFd === true &&
						full?.sharedExtentsFound === true &&
						stackBytes <= MAX_STACK_BYTES_PER_FULL_DIFF * full.diffDataBytes &&
						stackBytes <= config.maxDiffBytes &&
						stackStoredBytes <= config.maxDiffBytes &&
						stackManifestFits
					) {
						const created = await native
							.blockdiffCreate({
								bdiffOutput: rawBdiffPath,
								...createTarget,
								baseFd: parentHandle.fd,
								engine: "metadata-only",
								verify: true,
							})
							.catch(() => undefined);
						if (created !== undefined) {
							if (
								created.usedBaseFd === true &&
								(await verifiedKeptCopyHandleUnchanged(parentHandle, parentPath, parentIdentity))
							) {
								return { created, stacked: true, parentPath, parentIdentity };
							}
							await unlink(rawBdiffPath).catch(() => {});
						}
					}
				} finally {
					await verifiedParent.handle.close().catch(() => {});
				}
			}
			const created = await native.blockdiffCreate({
				bdiffOutput: rawBdiffPath,
				...createTarget,
				baseFile: localBasePath,
				engine: "auto",
				verify: true,
				rangeBudget: await fullDiffRangeBudget(),
			});
			return { created, stacked: false };
		};

		const preMountedRawOnly = Boolean(
			options.imagePath &&
				options.mountController === undefined &&
				options.snapshots?.mountController === undefined &&
				!config.mountHelper &&
				!(typeof controller.isMounted === "function" ? await controller.isMounted(mountPoint) : false),
		);
		// The moment this save fixes the worktree's content, read before the pause or detach: a listing holding an entry
		// changed near it is not recorded (see recordableListing). Waiting out the margin first keeps every write the
		// caller made before this save older than that moment.
		let fixedAt: Awaited<ReturnType<typeof readClock>> | undefined;
		if (!preMountedRawOnly) {
			await waitOutChangeTimeMargin(started);
			fixedAt = await readClock();
		}
		// A macOS or Windows release that detaches a worktree Atomic mounts itself reads its files once, just before the
		// detach and after `fixedAt`. The listing tells whether they are still the head generation's (only a sign; see
		// above), and is what the release records with a generation it saves (a later write to any file changes what it
		// shows), so that once the worktree is mounted again, the next save or release of the same files finds nothing
		// changed. A write between this read and the detach is saved with the generation but not recorded, and only
		// makes the next save run in full. It doesn't ask the controller whether the folder is the mounted worktree (a
		// PowerShell call on Windows): a folder that isn't shows other files, so at worst the next save runs in full.
		const listing =
			checksIdleRelease && fixedAt !== undefined && !hasExplicitCheckpointHost
				? await readListingAt(mountPoint, fixedAt, { signal: options.signal }).catch(() => undefined)
				: undefined;
		const idleRelease =
			idleCandidate !== undefined && listing?.digest === idleCandidate.recorded.digest
				? { ...idleCandidate, file: await readBackingFileStamp(imagePath).catch(() => undefined) }
				: undefined;
		if (idleRelease === undefined) {
			windowsCheck?.close();
			windowsCheck = undefined;
		}
		// A release whose files show nothing changed records the listing already recorded: the files the check below
		// confirms, or, when a write lands first, a listing the next save finds stale and so runs in full.
		const listingBeforeDetach = idleRelease !== undefined ? idleRelease.recorded : listing?.toRecord;
		const headStore = store;
		/** Whether the chain head is still the generation the release started from, and its base is still stored. */
		const headAndBaseCurrent = async (head: NonNullable<typeof idleRelease>["head"]): Promise<boolean> => {
			const liveHead = await headStore.getHead(chain, { signal: options.signal });
			return (
				liveHead !== undefined &&
				liveHead.head.generation === head.generation &&
				liveHead.head.snapshotId === head.snapshotId &&
				liveHead.head.manifestSha256 === head.manifestSha256 &&
				(hasExternalBaseStore ||
					(await headStore.touch(baseRef.compactKey, {
						expectedSha256: baseRef.compactSha256,
						signal: options.signal,
					})))
			);
		};
		const verifyWindowsRemountAccessPaths =
			isBuiltInWindowsController(controller) && format === "vhdx-ntfs"
				? (mountDelta: WindowsMountAttemptDelta | undefined) =>
						verifyAndCleanWindowsAttachedAccessPaths({
							imageDir: config.imageDir,
							chain,
							targetImagePath: imagePath,
							targetMountPoint: mountPoint,
							mountDelta,
						})
				: undefined;
		const quiescedOutcome = await (preMountedRawOnly
			? (async () => {
					await fdatasyncFile(imagePath);
					const pre = await readBackingFileStamp(imagePath);
					reportCheckpoint(nextGenNumber, undefined);
					await stageCheckpoint(imagePath);
					const { created, stacked, parentPath, parentIdentity } = await diffAgainstParentOrBase(imagePath);
					await scanChangedRanges({ path: imagePath }, rawBdiffPath);
					const post = await readBackingFileStamp(imagePath);
					if (!backingFileUnchanged(pre, post)) {
						throw new SnapshotError({
							code: "changed-during-save",
							message: `Backing image "${imagePath}" changed during blockdiff creation; chain head was not advanced.`,
							retryable: true,
						});
					}
					const targetRawSha256 = options.verifyTarget
						? (await sha256FileStreaming(imagePath, options.signal)).sha256
						: undefined;
					return {
						value: {
							kind: "diffed" as const,
							created,
							stacked,
							parentPath,
							parentIdentity,
							targetRawSha256,
							attestation: undefined as unknown,
						},
						liveStillMounted: false,
						cleanImageStamp: pre,
					};
				})()
			: withQuiescedImage(
					controller,
					{
						imagePath,
						mountPoint,
						format,
						chain,
						...(localMarker !== undefined && localMarker.chain !== chain
							? { restoreChain: localMarker.chain }
							: {}),
						generation: nextGenNumber,
						baseId: baseRef.baseId,
						...(options.force ? { force: true } : {}),
						...(options.forceWhenOnlyHeldBy ? { forceWhenOnlyHeldBy: options.forceWhenOnlyHeldBy } : {}),
						...(options.turn !== undefined ? { turn: options.turn } : {}),
						...(options.helperBaseId !== undefined ? { helperBaseId: options.helperBaseId } : {}),
						...(localMarker?.imageStamp !== undefined && resolve(localMarker.imagePath) === imagePath
							? {
									imageIdentity: {
										dev: BigInt(localMarker.imageStamp.dev),
										ino: BigInt(localMarker.imageStamp.ino),
									},
								}
							: {}),
						signal: options.signal,
					} satisfies BuiltInCheckpointContext,
					{
						releaseMount,
						keepMountedAfterSave,
						strictCheckpoint: hasExplicitCheckpointHost,
						allowDetach: options.reason === "release",
						...(usesBuiltInMount
							? {}
							: {
									hostDigestOnDetach: () =>
										hostImageDigest(controller, { imagePath, mountPoint, signal: options.signal }),
								}),
						...(options.onDetached ? { onDetached: options.onDetached } : {}),
						// The saved content's listing, read from the detached image, which nothing writes. Only macOS and
						// Windows images Atomic mounts itself: a host's controller or mount helper owns its image, and Linux
						// records no listing, so there the next save takes the full path.
						...(usesBuiltInMount && recordsListing(format)
							? { listingOf: savedContentListing(format, options.signal) }
							: {}),
						...(verifyWindowsRemountAccessPaths ? { afterMount: verifyWindowsRemountAccessPaths } : {}),
						...(releaseMount ? { keepVerifiedHandle: true } : {}),
					},
					async (target) => {
						// The release detached the worktree: confirm on the image it leaves behind that nothing changed.
						if (
							idleRelease !== undefined &&
							target.fd === undefined &&
							(target.path ?? imagePath) === imagePath
						) {
							// Rejects when stopped, and when the image may still be attached (its own check left it attached,
							// or another program attached it): then the release stops, and leaves the worktree detached
							// instead of mounting an image that may still be attached a second time.
							let shown: Awaited<ReturnType<typeof detachedImageShowsListing>>;
							try {
								shown = await detachedImageShowsListing(
									imagePath,
									format,
									idleRelease.recorded,
									idleRelease.file,
									options.signal,
									windowsCheck,
								);
							} catch (error) {
								const stopped = checkStillAttached(error);
								if (stopped === undefined) throw error;
								return { kind: "check-stopped" as const, error: stopped };
							}
							if (shown !== undefined && (await headAndBaseCurrent(idleRelease.head).catch(() => false))) {
								return { kind: "unchanged-release" as const, imageStamp: shown, idle: idleRelease };
							}
						}
						reportCheckpoint(nextGenNumber, target.attestation);
						if (target.fd !== undefined) {
							const pre = await readFdStatStamp(target.fd);
							const created = await native.blockdiffCreate({
								bdiffOutput: rawBdiffPath,
								targetFd: target.fd,
								baseFile: localBasePath,
								engine: "auto",
								verify: true,
								rangeBudget: await fullDiffRangeBudget(),
							});
							await scanChangedRanges({ fd: target.fd }, rawBdiffPath);
							const post = await readFdStatStamp(target.fd);
							if (!backingFileUnchanged(pre, post)) {
								throw new SnapshotError({
									code: "changed-during-save",
									message: `Checkpoint descriptor fd:${target.fd} changed during blockdiff creation; chain head was not advanced.`,
									retryable: true,
								});
							}
							const targetRawSha256 = options.verifyTarget
								? (await sha256FdStreaming(target.fd, options.signal)).sha256
								: undefined;
							return {
								kind: "diffed" as const,
								created,
								stacked: false,
								parentPath: undefined,
								parentIdentity: undefined,
								targetRawSha256,
								attestation: target.attestation,
							};
						}
						const targetPath = target.path ?? imagePath;
						if (target.verifiedFd !== undefined) {
							const verifiedFd = target.verifiedFd;
							const pre = await readFdStatStamp(verifiedFd);
							if (
								target.expectedIdentity !== undefined &&
								(BigInt(pre.dev) !== target.expectedIdentity.dev ||
									BigInt(pre.ino) !== target.expectedIdentity.ino)
							) {
								throw new SnapshotError({
									code: "changed-during-save",
									message: `Backing image "${targetPath}" was replaced before blockdiff creation; chain head was not advanced.`,
									retryable: false,
								});
							}
							await stageCheckpoint(targetPath, undefined, verifiedFd);
							const { created, stacked, parentPath, parentIdentity } = await diffAgainstParentOrBase(
								targetPath,
								verifiedFd,
							);
							await scanChangedRanges({ fd: verifiedFd }, rawBdiffPath);
							const post = await readFdStatStamp(verifiedFd);
							if (!backingFileUnchanged(pre, post)) {
								throw new SnapshotError({
									code: "changed-during-save",
									message: `Backing image "${targetPath}" changed during blockdiff creation; chain head was not advanced.`,
									retryable: true,
								});
							}
							const targetRawSha256 = options.verifyTarget
								? (await sha256FdStreaming(verifiedFd, options.signal)).sha256
								: undefined;
							if (targetRawSha256 !== undefined) {
								const postHash = await readFdStatStamp(verifiedFd);
								if (!backingFileUnchanged(pre, postHash)) {
									throw new SnapshotError({
										code: "changed-during-save",
										message: `Backing image "${targetPath}" changed during verification; chain head was not advanced.`,
										retryable: true,
									});
								}
							}
							return {
								kind: "diffed" as const,
								created,
								stacked,
								parentPath,
								parentIdentity,
								targetRawSha256,
								attestation: target.attestation,
							};
						}
						const pre = await readBackingFileStamp(targetPath);
						if (
							target.expectedIdentity !== undefined &&
							(BigInt(pre.dev) !== target.expectedIdentity.dev ||
								BigInt(pre.ino) !== target.expectedIdentity.ino)
						) {
							throw new SnapshotError({
								code: "changed-during-save",
								message: `Backing image "${targetPath}" was replaced before blockdiff creation; chain head was not advanced.`,
								retryable: false,
							});
						}
						// The image itself is copied inside the window the two stamps check; a private copy only once it is
						// known unchanged, since giving it a second name moves its change time.
						if (targetPath === imagePath) await stageCheckpoint(targetPath);
						const { created, stacked, parentPath, parentIdentity } = await diffAgainstParentOrBase(targetPath);
						await scanChangedRanges({ path: targetPath }, rawBdiffPath);
						const post = await readBackingFileStamp(targetPath);
						if (!backingFileUnchanged(pre, post)) {
							throw new SnapshotError({
								code: "changed-during-save",
								message: `Backing image "${targetPath}" changed during blockdiff creation; chain head was not advanced.`,
								retryable: true,
							});
						}
						if (targetPath !== imagePath) await stageCheckpoint(targetPath, post);
						const targetRawSha256 = options.verifyTarget
							? (await sha256FileStreaming(targetPath, options.signal)).sha256
							: undefined;
						if (target.expectedIdentity !== undefined && targetRawSha256 !== undefined) {
							const postHash = await readBackingFileStamp(targetPath);
							if (!backingFileUnchanged(pre, postHash)) {
								throw new SnapshotError({
									code: "changed-during-save",
									message: `Backing image "${targetPath}" changed during verification; chain head was not advanced.`,
									retryable: true,
								});
							}
						}
						return {
							kind: "diffed" as const,
							created,
							stacked,
							parentPath,
							parentIdentity,
							targetRawSha256,
							attestation: target.attestation,
						};
					},
				));

		if ("verifiedHandle" in quiescedOutcome && quiescedOutcome.verifiedHandle !== undefined) {
			releaseVerifiedHandle = quiescedOutcome.verifiedHandle;
		}
		const quiescedValue = quiescedOutcome.value;
		if (quiescedValue.kind === "check-stopped") {
			// The image may still be attached: the worktree stays detached, and the error says how to mount it again.
			throw new SnapshotError({
				code: quiescedValue.error.code,
				message:
					`${quiescedValue.error.message} The worktree stays detached; once the image is detached, mount it again ` +
					`with \`atomic snapshots restore --chain ${quoteShellWord(chain)} --into ${quoteShellWord(mountPoint)}\`.`,
				retryable: false,
				cause: quiescedValue.error,
			});
		}
		// From here on a failure mounts the worktree again if this save detached it.
		if (releaseMount && "detachedForDiff" in quiescedOutcome && quiescedOutcome.detachedForDiff === true) {
			releaseDismount = { imagePath, mountPoint, format, chain, generation: nextGenNumber, baseId: baseRef.baseId };
			releaseExpectedIdentity = "verifiedIdentity" in quiescedOutcome ? quiescedOutcome.verifiedIdentity : undefined;
			releaseBareFolder = quiescedOutcome.bareFolder === true;
			releaseAfterMount = verifyWindowsRemountAccessPaths;
		}
		if (quiescedValue.kind === "unchanged-release") {
			const { imageStamp, idle } = quiescedValue;
			// The detached image shows the head generation's files: nothing to publish. The marker keeps the listing it
			// was shown to hold and takes the image's stamp after the detach.
			await writeChainMarker(stateDir, { ...idle.marker, imageStamp, savedWhileMounted: false });
			const forcedWhileInUse = "forcedWhileInUse" in quiescedOutcome ? quiescedOutcome.forcedWhileInUse : undefined;
			return {
				saved: true,
				partial: false,
				snapshotId: idle.head.snapshotId,
				chain,
				generation: idle.head.generation,
				baseId: baseRef.baseId,
				engine: idle.manifest.engine,
				compression: config.compression,
				diffDataBytes: idle.manifest.diff.diffDataBytes,
				uploadedBytes: 0,
				totalBytes: idle.manifest.imageBytes,
				unchanged: true,
				...(idle.manifest.attestation !== undefined ? { attestation: idle.manifest.attestation } : {}),
				omitted: [],
				notPreserved: [],
				...(forcedWhileInUse?.length ? { forcedWhileInUse } : {}),
				...unprotectedFolderOf(mountPoint),
				...(await lowDiskSpaceOf(imagePath)),
				ms: Math.round(performance.now() - started),
			};
		}
		const { created, stacked, parentPath, parentIdentity, targetRawSha256, attestation } = quiescedValue;
		// Seal the staged checkpoint now that withQuiescedImage has unlinked its temporary copy and before remote upload
		// starts, locking nlink === 1 and ctimeNs against upload-gap tampering.
		if (stagedCheckpoint !== undefined) {
			stagedCheckpoint = await sealStagedCheckpoint(stagedCheckpoint);
		}
		// The clean stamp is the image's stamp when the diffed content was fixed (see withQuiescedImage), so
		// a write made while the snapshot uploads still counts as unsaved, also when a restart adopts the
		// pending save below.
		const cleanImageStamp = quiescedOutcome.cleanImageStamp;
		const liveStillMounted = quiescedOutcome.liveStillMounted;
		// For an image a host owns that this save detached to diff: the host's content digest of the bytes the save
		// stored, taken while detached right before the diff read them. Nothing is recorded when the save diffed a copy
		// while the image stayed mounted: writes can land between the copy and a later detach.
		const detachedDigest = "detachedDigest" in quiescedOutcome ? quiescedOutcome.detachedDigest : undefined;
		// A mount helper's copy is read through its descriptor, which has no folder to probe for shared extents: changes
		// are found by reading the image, which is the expected way here, not a fallback from a folder's limits.
		const fallbackReason =
			usesMountHelper && created.fallbackReason !== undefined
				? "the mount helper's copy is read through its descriptor, which has no folder to probe for shared extents; using content diffing"
				: created.fallbackReason;
		const rawBdiffSha256 = created.bdiffSha256 ?? (await sha256FileStreaming(rawBdiffPath, options.signal)).sha256;
		const rawBdiffBytes = created.bdiffFileBytes;

		// Only a raw image must keep its base's size; a sparse bundle or dynamic disk file grows as the worktree fills.
		if (format === "xfs-raw" && created.targetSize !== baseRef.imageBytes) {
			throw new SnapshotError({
				code: "wrong-base",
				message:
					`Worktree image "${imagePath}" is ${created.targetSize} bytes, but its base "${baseRef.baseId}" is ${baseRef.imageBytes} bytes. ` +
					"A snapshot stores an image as changes to its base, so the image must stay the size of its base, and this one can't be saved. " +
					"Restore the chain to get an image of the right size, or start a new chain from a base of this size.",
				retryable: false,
			});
		}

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
		// Revalidate that the live store head still matches generation G, return G's committed attestation,
		// and detach only after verifying durability. A checkpoint the host attested never takes this exit:
		// it publishes G+1 below, reusing every chunk, so each attested checkpoint has its own generation. Nor does a save
		// with a memory image: the image belongs to the generation it is saved with.
		// A layer is unchanged only when it is empty against the head's own image; a full diff only against a v3 head,
		// whose `diff` is the whole image's: a v4 head's `diff` is its last layer, so a full diff equal to it proves nothing.
		const diffShowsNoChange = stacked
			? created.rangeCount === 0 && created.targetSize === created.baseSize
			: headManifest?.version === 3 && headManifest.diff.rawBdiffSha256 === rawBdiffSha256;
		const isUnchangedFastPath = Boolean(
			headState &&
				headManifest &&
				attestation === undefined &&
				memoryToSave === undefined &&
				headManifest.base.rawSha256 === baseRef.rawSha256 &&
				diffShowsNoChange,
		);
		// On Linux with Atomic's own mount on a verified reflink/metadata-only filesystem (XFS reflink=1 or btrfs), a
		// publishing save that already holds a sealed same-device checkpoint clone promotes that clone as the head's
		// `idle` and `parent` reference right after publish (`keepCheckpointClone`), and subsequent `head`, `save`, and
		// `restore` checks compare extent maps against it directly instead of walking the worktree's files. Skip the
		// file-listing walk there; keep it on non-reflink filesystems (where extent measurement is unsupported), when
		// staging/sealing failed, on the unchanged fast-path (which discards `stagedCheckpoint`), and for SDK controllers.
		const skipLinuxSaveListingWalk =
			linuxCheckpoints &&
			format === "xfs-raw" &&
			liveStillMounted &&
			!releaseMount &&
			!isUnchangedFastPath &&
			"reflinkCopyMeasurable" in quiescedOutcome &&
			quiescedOutcome.reflinkCopyMeasurable === true &&
			stagedCheckpoint !== undefined &&
			cleanImageStamp !== undefined &&
			String(stagedCheckpoint.witness.dev) === cleanImageStamp.dev;
		// The listing recorded with the generation. With Atomic's own mount on macOS and Windows, a save that detached the
		// worktree to diff it and mounted it again records the listing of the content it saved, read from the detached
		// image, which nothing writes (see withQuiescedImage). Otherwise (non-reflink Linux, a host's controller, or a
		// macOS or Windows save that diffed a copy of the image while the worktree was mounted: macOS's APFS clone of the
		// mounted image, Windows' shadow copy of the drive holding the image, or a block clone of the detached image on
		// ReFS or a Dev Drive, none of which a read of the worktree's files can attach beside it) the listing of the
		// worktree the snapshot was taken from, read now that it runs again: recorded only when no entry in it changed
		// since just before `fixedAt`, so it holds nothing written after the copy. It reads only file metadata, so it runs
		// while the diff is split and uploaded. A release that left the worktree detached records the listing read just
		// before the detach (see above).
		const listingRead = "listing" in quiescedOutcome ? quiescedOutcome.listing : undefined;
		const copiedWhileMounted = "checkpointCopy" in quiescedOutcome && quiescedOutcome.checkpointCopy === true;
		const listingToRecord: Promise<RecordedListing | undefined> = !liveStillMounted
			? Promise.resolve(listingBeforeDetach)
			: fixedAt === undefined || skipLinuxSaveListingWalk
				? Promise.resolve(undefined)
				: listingRead !== undefined
					? recordableListing(listingRead, fixedAt).catch(() => undefined)
					: (!(usesBuiltInMount && recordsListing(format)) || copiedWhileMounted) && !usesMountHelper
						? readListingToRecord(mountPoint, fixedAt, { signal: options.signal }).catch(() => undefined)
						: Promise.resolve(undefined);
		if (isUnchangedFastPath && headState && headManifest) {
			const liveHead = await store.getHead(chain, { signal: options.signal });
			if (!liveHead) {
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-missing",
					expectedGeneration: headState.head.generation,
					message: `Chain "${chain}" head disappeared while verifying unchanged save (expected generation ${headState.head.generation}).`,
					retryable: false,
				});
			}
			assertValidChainHead(liveHead.head, chain);
			if (
				liveHead.head.generation !== headState.head.generation ||
				liveHead.head.snapshotId !== headState.head.snapshotId ||
				liveHead.head.manifestSha256 !== headState.head.manifestSha256
			) {
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-advanced",
					headGeneration: liveHead.head.generation,
					expectedGeneration: headState.head.generation,
					headUpdatedAt: liveHead.head.updatedAt,
					message: formatHeadAdvancedMessage({
						chain,
						worktree: mountPoint,
						headGeneration: liveHead.head.generation,
						expectedGeneration: headState.head.generation,
						headUpdatedAt: liveHead.head.updatedAt,
					}),
					retryable: false,
				});
			}
			const baseAlive = hasExternalBaseStore
				? true
				: await store.touch(baseRef.compactKey, {
						expectedSha256: baseRef.compactSha256,
						signal: options.signal,
					});
			if (baseAlive) {
				if (localMarker) {
					const {
						worktreeListingDigest: _previousDigest,
						worktreeListingFixedAt: _previousFixedAt,
						imageDigest: _previousImageDigest,
						...markerFields
					} = localMarker;
					await writeChainMarker(stateDir, {
						...markerFields,
						...(quiescedOutcome.cleanImageStamp ? { imageStamp: quiescedOutcome.cleanImageStamp } : {}),
						...listingMarkerFields(await listingToRecord),
						savedWhileMounted: liveStillMounted && !releaseMount,
						...(detachedDigest !== undefined ? { imageDigest: detachedDigest } : {}),
					});
					if (
						stagedCheckpoint !== undefined &&
						headCheckpoint !== undefined &&
						localMarker.chain === chain &&
						localMarker.generation === headCheckpoint.generation &&
						localMarker.snapshotId === headCheckpoint.snapshotId &&
						resolve(localMarker.imagePath) === imagePath
					) {
						const staged = stagedCheckpoint;
						try {
							await keepCheckpointClone(stateDir, staged, headCheckpoint, imagePath, lowerLayersCheckedAt);
							stagedCheckpoint = undefined;
						} catch {
							stagedCheckpoint = undefined;
							await discardCheckpointClone(staged.path);
							await forgetCheckpointClones(stateDir);
						}
					}
				}
				const detached =
					releaseMount && liveStillMounted
						? await controller.unmount({
								imagePath,
								mountPoint,
								format,
								...(options.force ? { force: true } : {}),
							})
						: undefined;
				const forcedWhileInUse = [
					...(("forcedWhileInUse" in quiescedOutcome ? quiescedOutcome.forcedWhileInUse : undefined) ?? []),
					...(detached?.forcedWhileInUse ?? []),
				];
				return {
					saved: true,
					partial: false,
					snapshotId: headState.head.snapshotId,
					chain,
					generation: headState.head.generation,
					baseId: baseRef.baseId,
					engine: created.engine,
					...(fallbackReason ? { fallbackReason } : {}),
					compression: config.compression,
					diffDataBytes: created.diffDataBytes,
					uploadedBytes: 0,
					totalBytes: created.targetSize,
					unchanged: true,
					...(headManifest.attestation !== undefined ? { attestation: headManifest.attestation } : {}),
					omitted: [],
					notPreserved: [],
					...(forcedWhileInUse.length > 0 ? { forcedWhileInUse } : {}),
					...("writtenWhileDetached" in quiescedOutcome && quiescedOutcome.writtenWhileDetached
						? { writtenWhileDetached: quiescedOutcome.writtenWhileDetached }
						: {}),
					...unprotectedFolderOf(mountPoint),
					...(await lowDiskSpaceOf(imagePath)),
					ms: Math.round(performance.now() - started),
				};
			}
		}

		// Split `.bdiff` into fixed logical-bucket chunks (reusing unchanged chunks from the head's layers): a layer of
		// scattered writes in LAYER_CHUNK_SIZE_BYTES ones, any other diff in snapshots.chunkSizeBytes ones.
		const ownChunkSizeBytes = stacked
			? layerChunkSizeBytes((await readBdiffHeader(rawBdiffPath)).ranges, config.chunkSizeBytes)
			: config.chunkSizeBytes;
		const split = await splitBdiffIntoAlignedChunks(rawBdiffPath, {
			tempDir,
			chunkSizeBytes: ownChunkSizeBytes,
			compression: config.compression,
			previousChunks: headLayers.flatMap((layer) =>
				layer.chunkSizeBytes === ownChunkSizeBytes ? layer.chunks : [],
			),
			concurrency: 16,
			signal: options.signal,
		});

		// A wake downloads every layer, so a stacked generation must fit in snapshots.maxDiffBytes as a whole, as restore
		// checks. The stack was planned to fit with the new layer counted at its raw size; compressing can't make it
		// larger by more than the encoding's framing, but if it did, the next save stores one diff against the base.
		if (
			stacked &&
			headLayers.reduce((sum, layer) => sum + layer.storedBytes, 0) + split.totalStoredBytes > config.maxDiffBytes
		) {
			await forgetCheckpointClones(stateDir);
			throw new SnapshotError({
				code: "image-too-large",
				message:
					`Generation ${nextGenNumber} would need more than snapshots.maxDiffBytes ` +
					`(${formatBytesHuman(config.maxDiffBytes)}, ${config.maxDiffBytesSource}) stored across its layers, so a wake couldn't restore it. ` +
					"Nothing was saved. Save again to store the worktree as one diff against its base.",
				retryable: true,
			});
		}
		if (split.totalStoredBytes > config.maxDiffBytes) {
			throw new SnapshotError({
				code: "image-too-large",
				message:
					`Chunked snapshot diff is ${formatBytesHuman(split.totalStoredBytes)}, exceeding snapshots.maxDiffBytes ` +
					`(${formatBytesHuman(config.maxDiffBytes)}, ${config.maxDiffBytesSource}). Raise snapshots.maxDiffBytes to allow larger snapshots.`,
				retryable: false,
			});
		}

		// Re-stamp reused objects (and `base.compactKey` when using single-prefix storage) so concurrent
		// garbage collection cannot collect them. Missing objects are rebuilt and uploaded under their
		// freshly computed content hash before the manifest is written.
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

		// 1. Base object re-stamp / recovery (single-prefix storage only; external baseStorage is read-only).
		if (!hasExternalBaseStore) {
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
		}

		// 2. Chunks re-stamp / upload (parallel touch for reused chunks; upload fresh hash if rebuilt).
		const finalChunks: BlockdiffManifestChunk[] = split.chunks.map((m) => m.chunk);
		await runBounded(
			split.chunks,
			16,
			async (item, idx): Promise<void> => {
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
								materializeSingleChunkFromBdiff(rawBdiffPath, item.chunk, ownChunkSizeBytes, tempDir!),
						});
						return;
					}
					// Reused chunk was deleted from storage: materialize and publish under its freshly computed hash
					// so compression differences across zstd/runtime versions never trigger a hash mismatch.
					const rebuiltPath = await materializeSingleChunkFromBdiff(
						rawBdiffPath,
						item.chunk,
						ownChunkSizeBytes,
						tempDir!,
					);
					const rebuiltDigest = await sha256FileStreaming(rebuiltPath, options.signal);
					const rebuiltKey = dataObjectKey(rebuiltDigest.sha256);
					finalChunks[idx] = {
						...item.chunk,
						dataKey: rebuiltKey,
						dataSha256: rebuiltDigest.sha256,
						dataBytes: rebuiltDigest.size,
					};
					addBlobToPublish(rebuiltDigest.sha256, rebuiltDigest.size, rebuiltPath);
					return;
				}
				if (item.filePath) {
					addBlobToPublish(item.chunk.dataSha256, item.chunk.dataBytes, item.filePath);
				}
			},
			options.signal,
		);
		// A stacked save doesn't touch the layers under its own: the head it read names every one of them, so a collection
		// keeps them while that head is kept, and a head that moved meanwhile makes this save's compare-and-swap fail.

		const createdAt = new Date().toISOString();
		const manifestBlobs = hasExternalBaseStore
			? [...new Set(finalChunks.map((c) => c.dataKey))].sort()
			: [...new Set([effectiveBase.compactKey, ...finalChunks.map((c) => c.dataKey)])].sort();
		const snapshotId = `snap-${sha256Bytes(new TextEncoder().encode(`${createdAt}\0${rawBdiffSha256}\0${randomUUID()}`)).slice(0, 32)}`;
		const manifestKey = manifestObjectKey(snapshotId);

		const totalStoredBytes = finalChunks.reduce((sum, c) => sum + c.dataBytes, 0);
		// What the manifest records is what a wake downloads: the stored bytes after any reused chunk that was missing
		// from storage was compressed again, which can differ from the split's. Checked here, before anything is published.
		const lowerStoredBytes = stacked ? headLayers.reduce((sum, layer) => sum + layer.storedBytes, 0) : 0;
		if (lowerStoredBytes + totalStoredBytes > config.maxDiffBytes) {
			if (stacked) await forgetCheckpointClones(stateDir);
			throw new SnapshotError({
				code: "image-too-large",
				message: stacked
					? `Generation ${nextGenNumber} would need more than snapshots.maxDiffBytes ` +
						`(${formatBytesHuman(config.maxDiffBytes)}, ${config.maxDiffBytesSource}) stored across its layers, so a wake couldn't restore it. ` +
						"Nothing was saved. Save again to store the worktree as one diff against its base."
					: `Chunked snapshot diff is ${formatBytesHuman(totalStoredBytes)}, exceeding snapshots.maxDiffBytes ` +
						`(${formatBytesHuman(config.maxDiffBytes)}, ${config.maxDiffBytesSource}). Raise snapshots.maxDiffBytes to allow larger snapshots.`,
				retryable: stacked,
			});
		}
		const ownDiff = {
			chunkSizeBytes: ownChunkSizeBytes,
			chunks: finalChunks,
			rangeCount: split.totalRangeCount,
			diffDataBytes: split.totalDiffDataBytes,
			storedBytes: totalStoredBytes,
			rawBdiffSha256,
			...(targetRawSha256 ? { targetRawSha256 } : {}),
		};
		const manifestV3: BlockdiffImageManifestV3 = {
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
				...(effectiveBase.rawSha256SegmentStates
					? { rawSha256SegmentStates: effectiveBase.rawSha256SegmentStates }
					: {}),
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
			diff: ownDiff,
			engine: created.engine,
			...(keptHistory.length > 0 ? { history: keptHistory } : {}),
			blobs: manifestBlobs,
			...(memoryToSave !== undefined
				? { memory: { snapshotId: memoryToSave.snapshotId, keyId: memoryToSave.keys.keyId } }
				: {}),
		};
		// A layer stacks on the head's layers; its `against` names the image it was diffed against, the head's own.
		const previousLayer = headLayers.at(-1);
		const manifest: BlockdiffImageManifestV3 | BlockdiffImageManifestV4 =
			stacked && previousLayer !== undefined
				? stackedManifest(manifestV3, [
						...headLayers,
						{
							generation: nextGenNumber,
							snapshotId,
							against: { generation: previousLayer.generation, snapshotId: previousLayer.snapshotId },
							...ownDiff,
							imageBytes: created.targetSize,
						},
					])
				: manifestV3;
		if (manifest.version === 4) validateImageManifestV4(manifest, snapshotId);
		else validateImageManifestV3(manifest, snapshotId);
		const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
		// A head whose manifest a reader refuses would stop every later save and wake of the chain: nothing is published
		// with one. A stacked save plans its layer to fit (see stackedManifestGrowthBound), so a stack over it is a
		// misestimate: the next save stores one diff against the base.
		if (manifestBytes.byteLength > MAX_MANIFEST_WRITE_BYTES) {
			if (manifest.version === 4) {
				await forgetCheckpointClones(stateDir);
				throw new SnapshotError({
					code: "image-too-large",
					message:
						`Generation ${nextGenNumber}'s record of its layers would be ${formatBytesHuman(manifestBytes.byteLength)}, ` +
						`over the ${formatBytesHuman(MAX_MANIFEST_WRITE_BYTES)} a save writes, so it can't be stored as one more layer. ` +
						"Nothing was saved. Save again to store the worktree as one diff against its base.",
					retryable: true,
				});
			}
			throw new SnapshotError({
				code: "image-too-large",
				message: manifestTooLargeMessage({
					manifest,
					bytes: manifestBytes.byteLength,
					changedPlaces: ownDiff.rangeCount,
					what: "This save",
					outcome: "nothing was saved; the last saved generation and every one before it stay restorable",
				}),
				retryable: false,
			});
		}
		// The memory image goes up before any disk object of this save, and is complete before the head can move.
		if (memoryToSave !== undefined && memoryFiles === undefined) {
			throw new SnapshotError({
				code: "io",
				message:
					"The save didn't go through the mount helper's checkpoint, so it has no memory files; nothing was published.",
				retryable: false,
			});
		}
		const memoryReport: MemoryImageReport | undefined =
			memoryToSave === undefined
				? undefined
				: await saveMemoryImage({
						store: storeRef,
						files: memoryFiles!,
						keys: memoryToSave.keys,
						snapshotId: memoryToSave.snapshotId,
						binding: { chain, generation: nextGenNumber, diskSnapshotId: snapshotId },
						tempDir,
						...(options.signal ? { signal: options.signal } : {}),
					});
		const expectedManifestSha256 = sha256Bytes(manifestBytes);
		// Record pending save intent BEFORE head CAS so a crash or lost reply after CAS succeeds
		// is recognized as this worktree's own write and repairs chain.json idempotently on restart.
		await writePendingSaveMarker(stateDir, {
			version: 2,
			worktreeId,
			chain,
			...(config.storage ? { storageUrl: config.storage } : {}),
			generation: nextGenNumber,
			snapshotId,
			manifestSha256: expectedManifestSha256,
			baseId: effectiveBase.baseId,
			baseRawSha256: effectiveBase.rawSha256,
			imagePath,
			mountPoint,
			imageFormat: format,
			imageBytes: created.targetSize,
			engine: created.engine,
			lastRawBdiffSha256: rawBdiffSha256,
			...(cleanImageStamp ? { imageStamp: cleanImageStamp } : {}),
			...listingMarkerFields(await listingToRecord),
			...imageGenerationAfterSave(nextGenNumber),
			savedWhileMounted: liveStillMounted && !releaseMount,
			...(detachedDigest !== undefined ? { imageDigest: detachedDigest } : {}),
			updatedAt: createdAt,
		});

		const halfGraceMs = Math.floor((DEFAULT_SNAPSHOT_GRACE_SECONDS * 1000) / 2);
		let manifestStoreTimeMs: number | undefined;
		let headSwapSent = false;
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
					if (res.storeNow !== undefined) {
						manifestStoreTimeMs = res.storeNow.getTime();
					} else {
						const mHead = await storeRef.head(manifestKey, { signal: options.signal }).catch(() => undefined);
						manifestStoreTimeMs = mHead?.lastModified ? mHead.lastModified.getTime() : Number.POSITIVE_INFINITY;
					}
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
							if (
								Number.isFinite(manifestStoreTimeMs) &&
								tracker.stampMs !== undefined &&
								manifestStoreTimeMs! - tracker.stampMs < halfGraceMs
							) {
								return;
							}
							const restamped = await storeRef.touch(tracker.key, {
								expectedSha256: tracker.sha256,
								signal: options.signal,
							});
							if (!restamped) {
								const rebuiltPath = await tracker.rebuildPath();
								const rebuiltDigest = await sha256FileStreaming(rebuiltPath, options.signal);
								if (rebuiltDigest.sha256 !== tracker.sha256 || rebuiltDigest.size !== tracker.size) {
									throw new SnapshotError({
										code: "unreachable",
										message: `Object "${tracker.key}" was deleted before commit and rebuilt with different compressed bytes; retry save to publish cleanly.`,
										retryable: true,
									});
								}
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
				headSwapSent = true;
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
			const latest =
				mapped.code === "chain-conflict"
					? await storeRef.getHead(chain, { signal: options.signal }).catch(() => undefined)
					: undefined;
			// Keep pending-save.json only while the head may hold this save: the head swap was sent and its outcome is
			// unknown, or the head now names this snapshot. A refused or never-sent swap left the head untouched.
			const headUntouched =
				!headSwapSent ||
				(mapped.code === "chain-conflict" && latest !== undefined && latest.head.snapshotId !== snapshotId) ||
				DEFINITE_REFUSAL_CODES.has(mapped.code);
			if (headUntouched) {
				await clearPendingSaveMarker(stateDir).catch(() => {});
			}
			if (mapped.code === "chain-conflict") {
				const latestGen = latest?.head.generation ?? expectedHeadGeneration + 1;
				throw new SnapshotError({
					code: "chain-conflict",
					conflict: "head-advanced",
					headGeneration: latestGen,
					expectedGeneration: expectedHeadGeneration,
					...(latest?.head.updatedAt ? { headUpdatedAt: latest.head.updatedAt } : {}),
					message: formatHeadAdvancedMessage({
						chain,
						worktree: mountPoint,
						headGeneration: latestGen,
						expectedGeneration: expectedHeadGeneration,
						headUpdatedAt: latest?.head.updatedAt,
					}),
					retryable: false,
					cause: publishErr,
				});
			}
			throw headUntouched ? publishErr : unconfirmedHeadUpdateError(publishErr, chain, nextGenNumber, mountPoint);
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
			...(cleanImageStamp ? { imageStamp: cleanImageStamp } : {}),
			...listingMarkerFields(await listingToRecord),
			...imageGenerationAfterSave(nextGeneration),
			savedWhileMounted: liveStillMounted && !releaseMount,
			...(detachedDigest !== undefined ? { imageDigest: detachedDigest } : {}),
			updatedAt: createdAt,
		});
		await clearPendingSaveMarker(stateDir);
		await registerMountBinding(config.imageDir, mountPoint, worktreeId, config);
		// Only now, with the head published, does this save's copy become the one the next save diffs against. One diff
		// against the base needs no other layer; a layer needs those its parent's check found.
		const layersCheckedAt = stacked ? lowerLayersCheckedAt : createdAt;
		if (stagedCheckpoint !== undefined) {
			const staged = stagedCheckpoint;
			try {
				await keepCheckpointClone(
					stateDir,
					staged,
					{ chain, generation: nextGeneration, snapshotId, manifestSha256: published.manifestSha256 },
					imagePath,
					layersCheckedAt,
				);
				stagedCheckpoint = undefined;
			} catch {
				stagedCheckpoint = undefined;
				await discardCheckpointClone(staged.path);
				await forgetCheckpointClones(stateDir);
			}
		}
		const keptCopy = advanceKeptCopyAfterPublish
			? await advanceKeptCopy({
					stateDir,
					imagePath,
					head: { chain, generation: nextGeneration, snapshotId, manifestSha256: published.manifestSha256 },
					bdiffPath: rawBdiffPath,
					...(stacked && parentPath !== undefined && parentIdentity !== undefined
						? { parent: parentPath, parentIdentity }
						: {}),
					basePath: localBasePath,
					baseRawSha256: baseRef.rawSha256,
					...(layersCheckedAt !== undefined ? { lowerLayersCheckedAt: layersCheckedAt } : {}),
					...(options.signal ? { signal: options.signal } : {}),
				})
			: undefined;

		// Detach the live mount on release only after the new head and this worktree's marker are written,
		// so a failed detach can be retried as an unchanged save.
		const detached =
			releaseMount && liveStillMounted
				? await controller.unmount({ imagePath, mountPoint, format, ...(options.force ? { force: true } : {}) })
				: undefined;
		const forcedWhileInUse = [
			...(("forcedWhileInUse" in quiescedOutcome ? quiescedOutcome.forcedWhileInUse : undefined) ?? []),
			...(detached?.forcedWhileInUse ?? []),
		];

		return {
			saved: true,
			partial: false,
			snapshotId,
			chain,
			generation: nextGeneration,
			baseId: effectiveBase.baseId,
			engine: created.engine,
			...(fallbackReason ? { fallbackReason } : {}),
			compression: config.compression,
			diffDataBytes: split.totalDiffDataBytes,
			uploadedBytes: published.uploadedBlobs > 0 ? newBytesUploaded : 0,
			totalBytes: created.targetSize,
			unchanged: false,
			...(attestation !== undefined ? { attestation } : {}),
			...(memoryReport !== undefined ? { memory: memoryReport } : {}),
			omitted: [],
			notPreserved: [],
			...(forcedWhileInUse.length > 0 ? { forcedWhileInUse } : {}),
			...("writtenWhileDetached" in quiescedOutcome && quiescedOutcome.writtenWhileDetached
				? { writtenWhileDetached: quiescedOutcome.writtenWhileDetached }
				: {}),
			...unprotectedFolderOf(mountPoint),
			...(await lowDiskSpaceOf(imagePath)),
			...(keptCopy?.kept === false && keptCopy.noRoom ? { noRoomForSaveCopy: keptCopy.noRoom } : {}),
			ms: Math.round(performance.now() - started),
		};
	} catch (error) {
		const err = releaseDismount
			? await remountAfterFailedRelease(controller, releaseDismount, toSnapshotError(error), {
					bareFolder: releaseBareFolder,
					...(releaseAfterMount ? { afterMount: releaseAfterMount } : {}),
					...(releaseExpectedIdentity ? { expectedIdentity: releaseExpectedIdentity } : {}),
				})
			: toSnapshotError(error);
		return {
			saved: false,
			omitted: err.code === "changed-during-save" ? [{ reason: "changed-during-save" }] : [],
			error: err,
			ms: Math.round(performance.now() - started),
		};
	} finally {
		await releaseVerifiedHandle?.close().catch(() => {});
		for (const file of memoryFiles ?? []) closeMountHelperDescriptor(file.fd);
		if (stagedCheckpoint !== undefined) await discardCheckpointClone(stagedCheckpoint.path);
		if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
		if (baseStore && baseStore !== store) await baseStore.close().catch(() => {});
		if (store) await store.close().catch(() => {});
		windowsCheck?.close();
		await worktreeLock?.release();
	}
}

/**
 * Whether the worktree at `cwd` takes automatic turn-end snapshots, and a plain note when it does
 * not. The session's turn-end gate and `snapshots status` both use this, so they always agree.
 * Never throws: settings that fail to load mean no turn-end snapshots.
 */
export async function turnEndSnapshotSupport(options: {
	readonly cwd: string;
	readonly agentDir?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly cli?: SnapshotSdkOptions;
	readonly snapshots?: SnapshotSdkOptions;
	readonly rpc?: SnapshotSdkOptions;
}): Promise<TurnEndSupport> {
	const controller = options.snapshots?.mountController;
	try {
		const config = await resolveEffectiveSnapshotConfig({
			cwd: resolve(options.cwd),
			agentDir: options.agentDir ?? getAgentDir(),
			env: options.env ?? process.env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
			requireStorageWhenEnabled: false,
		});
		return await turnEndSupportForWorktree({
			cwd: resolve(options.cwd),
			imageDir: config.imageDir,
			...(config.mountHelper ? { mountHelper: config.mountHelper } : {}),
			...(controller ? { controller } : {}),
		});
	} catch {
		return supportsTurnEndSnapshots(process.platform, controller);
	}
}

/** The status report's `quickCopy` fields, from the probe the turn-end decision made. */
function quickCopyFields(turnEnd: TurnEndSupport): Pick<SnapshotStatusReport, "quickCopy" | "quickCopyNote"> {
	const probe = turnEnd.quickCopy;
	if (probe === undefined) return {};
	return probe.supported ? { quickCopy: true } : { quickCopy: false, quickCopyNote: noQuickCopyStatusNote(probe) };
}

/**
 * Returns the unified disk-image snapshot status report.
 */
export async function snapshotStatus(options: SnapshotStatusOptions = {}): Promise<SnapshotStatusReport> {
	return snapshotStatusInternal(options);
}

/** Why Atomic can't write to a file:// snapshot storage folder (or the parent it would be created in), if it can't. */
async function localStorageWriteProblem(storageUrl: string): Promise<SnapshotError | undefined> {
	const folder = await nearestExistingFolder(fileURLToPath(storageUrl));
	try {
		await access(folder, fsConstants.W_OK);
		return undefined;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return new SnapshotError({
			code: "access-denied",
			message: cannotWriteMessage(folder, code === "EROFS" ? "the file system is read-only" : "permission denied"),
			retryable: false,
		});
	}
}

/** `folder`, or its nearest parent that exists: the file system a folder that will be created ends up on. */
async function nearestExistingFolder(folder: string): Promise<string> {
	let current = resolve(folder);
	while (!(await stat(current).catch(() => undefined))) {
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return current;
}

export async function snapshotStatusInternal(
	options: InternalSnapshotStatusOptions = {},
): Promise<SnapshotStatusReport> {
	const cwd = resolve(options.cwd ?? process.cwd());
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	const imageFormat = platformImageFormat();
	// Whether turn-end saves work here can take Windows a PowerShell start to tell, so it runs alongside the rest.
	const turnEndAnswer = turnEndSnapshotSupport({
		cwd,
		agentDir,
		env,
		cli: options.cli,
		snapshots: options.snapshots,
		rpc: options.rpc,
	});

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
		const request = await resolveEffectiveSnapshotsOnRequest({
			cwd,
			agentDir,
			env,
			cli: options.cli,
			sdk: options.snapshots,
			rpc: options.rpc,
		});
		const turnEnd = await turnEndAnswer;
		return {
			on: request.on,
			active: false,
			source: request.source,
			imageFormat,
			turnEndSupported: turnEnd.supported,
			...(turnEnd.note ? { turnEndNote: turnEnd.note } : {}),
			...quickCopyFields(turnEnd),
			configError: { code: err.code, message: err.message },
		};
	}

	let availableEngine: BlockdiffActiveEngine | undefined;
	let fsType: string | undefined;
	try {
		const probed = await loadNativeBlockdiff().blockdiffProbe(await nearestExistingFolder(config.imageDir));
		availableEngine = probed.recommendedEngine;
		fsType = probed.fsType;
	} catch {
		// Directory may not exist or be unreadable.
	}

	let last: SnapshotStatusReport["last"];
	let markerChain: string | undefined;
	let localMarker: Awaited<ReturnType<typeof readChainMarker>>;
	try {
		const { stateDir } = await resolveWorktreeStateDir(config.imageDir, cwd, config);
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

	let imageInOtherFolder: SnapshotStatusReport["imageInOtherFolder"];
	if (localMarker === undefined) {
		const elsewhere = await worktreeImageInOtherFolder(
			cwd,
			config.imageDir,
			resolveMountController({
				mountController: options.snapshots?.mountController,
				mountHelper: config.mountHelper,
			}),
		).catch(() => undefined);
		if (elsewhere !== undefined) {
			imageInOtherFolder = {
				...elsewhere,
				message: worktreeInOtherImageFolderMessage(cwd, config.imageDir, elsewhere),
			};
		}
	}

	// A worktree set up here whose image is there but isn't mounted at its folder, as after a save that was stopped while
	// the image was detached. Only a controller that can tell is asked.
	let notMounted: SnapshotStatusReport["notMounted"];
	if (localMarker !== undefined) {
		const marker = localMarker;
		const controller = resolveMountController({
			mountController: options.snapshots?.mountController,
			mountHelper: config.mountHelper,
		});
		const imageThere = await lstat(marker.imagePath).then(
			(image) => image.isFile(),
			() => false,
		);
		if (
			imageThere &&
			typeof controller.isMounted === "function" &&
			!(await controller.isMounted(cwd, marker.imagePath).catch(() => true))
		) {
			notMounted = {
				imagePath: marker.imagePath,
				chain: marker.chain,
				message: worktreeNotMountedMessage({ mountPoint: cwd, imagePath: marker.imagePath, chain: marker.chain }),
			};
		}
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
		(await projectSettingsTrusted(cwd, agentDir, env))
			? checkRemovedResumeKey(join(cwd, ".atomic", "settings.json"), "project")
			: undefined,
	]);

	const storageErr = config.storageError
		? toSnapshotError(config.storageError)
		: config.storageType === "local" && config.storage !== undefined
			? await localStorageWriteProblem(config.storage)
			: undefined;
	const configError = storageErr ? { code: storageErr.code, message: storageErr.message } : undefined;

	const turnEnd = await turnEndAnswer;
	const effectiveChain = config.chain ?? markerChain ?? options.defaultChain;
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
		on: config.on,
		active: config.active && storageErr === undefined,
		source: config.onSource,
		...(config.storage ? { storage: config.storage } : {}),
		...(config.storageType ? { storageType: config.storageType } : {}),
		storageSource: config.storageSource,
		...(config.baseStorage ? { baseStorage: config.baseStorage } : {}),
		...(config.baseStorageType ? { baseStorageType: config.baseStorageType } : {}),
		baseStorageSource: config.baseStorageSource,
		...(effectiveChain ? { chain: effectiveChain } : {}),
		chainSource: effectiveChainSource,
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
		...quickCopyFields(turnEnd),
		...(behind ? { behind } : {}),
		...(removedSettings.length > 0 ? { removedSettings } : {}),
		...(config.credentialSummary
			? { credential: config.credentialSummary }
			: config.credentialFile
				? { credential: { type: "file", source: "file" as const } }
				: {}),
		...(last ? { last } : {}),
		...(configError ? { configError } : {}),
		...(imageInOtherFolder ? { imageInOtherFolder } : {}),
		...(notMounted ? { notMounted } : {}),
	};
}
