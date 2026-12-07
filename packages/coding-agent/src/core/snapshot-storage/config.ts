/**
 * Unified snapshot configuration resolution across every Atomic surface:
 *   RPC / SDK > CLI flag > Environment variable > Project settings (trusted) > Global settings > Default (off).
 *
 * Uses one vocabulary everywhere — "snapshots" and "storage" — with explicit source provenance.
 */

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { SETTINGS_DEFAULTS } from "../settings-defaults.ts";
import { DEFAULT_SNAPSHOT_CACHE_MAX_BYTES } from "./cache.js";
import { assertCredentialObject } from "./credentials.js";
import { assertSnapshotEncryptionKey, SNAPSHOT_ENCRYPTION_KEY_ENV } from "./encryption.js";
import {
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
	type SnapshotConfigSource,
	storageNotConfiguredError,
	storageUnusableError,
} from "./errors.js";
import {
	type AzureSnapshotStorageOptions,
	type GcsSnapshotStorageOptions,
	type OpenSnapshotObjectStoreOptions,
	type S3SnapshotStorageOptions,
	type SnapshotCredential,
	type SnapshotCredentialProvider,
	type SnapshotCredentialSummary,
	type SnapshotEncryptionOptions,
	type SnapshotKeySettingNames,
	type SnapshotStorageKind,
	type SnapshotStorageTuning,
	validateSnapshotStorageTuning,
} from "./types.js";
import { type ParsedSnapshotStorageUrl, parseSnapshotStorageUrl, snapshotStoreLocation } from "./url.js";

export const ENV_SNAPSHOTS = "ATOMIC_SNAPSHOTS";
export const ENV_SNAPSHOTS_STORAGE = "ATOMIC_SNAPSHOTS_STORAGE";
export const ENV_SNAPSHOTS_CREDENTIAL_FILE = "ATOMIC_SNAPSHOTS_CREDENTIAL_FILE";
export const ENV_SNAPSHOTS_BASE_STORAGE = "ATOMIC_SNAPSHOTS_BASE_STORAGE";
export const ENV_SNAPSHOTS_BASE_CREDENTIAL_FILE = "ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE";
export const ENV_SNAPSHOTS_CHAIN = "ATOMIC_SNAPSHOTS_CHAIN";
export const ENV_SNAPSHOTS_COMPRESSION = "ATOMIC_SNAPSHOTS_COMPRESSION";
export const ENV_SNAPSHOTS_BASE_CACHE_DIR = "ATOMIC_SNAPSHOTS_BASE_CACHE_DIR";
export const ENV_SNAPSHOTS_IMAGE_DIR = "ATOMIC_SNAPSHOTS_IMAGE_DIR";
export const ENV_SNAPSHOTS_MOUNT_HELPER = "ATOMIC_SNAPSHOTS_MOUNT_HELPER";
export const ENV_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR = "ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR";
export const ENV_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR = "ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR";
export const ENV_SNAPSHOTS_EXPECT = "ATOMIC_SNAPSHOTS_EXPECT";
export const ENV_SNAPSHOTS_SETTINGS_SOURCES = "ATOMIC_SNAPSHOTS_SETTINGS_SOURCES";

/**
 * Parses `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` (for example `"env,flags"` for host runs where project
 * `.atomic/settings.json` and user `~/.atomic/agent/settings.json` must never be read or applied).
 * Returns `undefined` when unset (all layers allowed).
 */
export function parseAllowedSettingsSources(
	env: NodeJS.ProcessEnv | undefined,
): ReadonlySet<SnapshotSettingLayer> | undefined {
	const raw = env?.[ENV_SNAPSHOTS_SETTINGS_SOURCES]?.trim();
	if (!raw) return undefined;
	const allowed = new Set<SnapshotSettingLayer>();
	for (const part of raw.split(",")) {
		const token = part.trim().toLowerCase();
		if (!token) continue;
		if (token === "flags" || token === "cli") allowed.add("cli");
		else if (token === "env") allowed.add("env");
		else if (token === "user" || token === "global") allowed.add("global");
		else if (token === "project") allowed.add("project");
		else if (token === "sdk") allowed.add("sdk");
		else if (token === "rpc") allowed.add("rpc");
		else {
			throw new SnapshotConfigError({
				code: "invalid-setting",
				source: "env",
				field: ENV_SNAPSHOTS_SETTINGS_SOURCES,
				summary: `Invalid ${ENV_SNAPSHOTS_SETTINGS_SOURCES} token "${token}"`,
				hint: "Use a comma-separated list of: env, flags (or cli), sdk, rpc, project, user (or global).",
			});
		}
	}
	return allowed;
}

export interface SnapshotRemovedSettingNotice {
	readonly key: string;
	readonly source: SnapshotSettingLayer;
	readonly message: string;
}

const REMOVED_SNAPSHOT_SETTING_MESSAGES: Readonly<Record<string, string>> = {
	fullEvery:
		"`snapshots.fullEvery` was removed in 0.11.0; with Atomic's own mount on Linux and macOS a save usually adds a layer on the last save and starts a new diff against the base automatically (pass `--full` to `atomic snapshots save` to store one diff against the base).",
	autoCollect:
		"`snapshots.autoCollect` was removed in 0.11.0; run `atomic snapshots cleanup` (for example on a schedule) to reclaim unreferenced storage.",
	collectIntervalSeconds:
		"`snapshots.collectIntervalSeconds` was removed in 0.11.0; schedule `atomic snapshots cleanup` externally.",
	graceSeconds:
		"`snapshots.graceSeconds` was removed in 0.11.0; pass `--grace <seconds>` to `atomic snapshots cleanup`.",
	pool: "`snapshots.pool` (including `maxIdlePerRepository`) was removed in 0.11.0; disk-image snapshots manage worktree images under `snapshots.imageDir`.",
	includeUntracked:
		"`snapshots.includeUntracked` was removed in 0.11.0; disk-image snapshots capture every file inside the mounted image.",
	includeIgnored:
		"`snapshots.includeIgnored` was removed in 0.11.0; disk-image snapshots capture every file inside the mounted image, including build artifacts.",
	maxFileBytes:
		"`snapshots.maxFileBytes` was removed in 0.11.0; use `snapshots.imageSizeBytes` and `snapshots.maxDiffBytes` instead.",
	maxSnapshotBytes: "`snapshots.maxSnapshotBytes` was removed in 0.11.0; use `snapshots.maxDiffBytes` instead.",
	exclude:
		"`snapshots.exclude` was removed in 0.11.0; disk-image snapshots capture the whole image. Keep credentials outside the mounted image and optionally enable `snapshots.encryption`.",
	baseFrom:
		"`snapshots.baseFrom` was removed in 0.11.0; use `atomic snapshots base create` / `ensure` / `seed` and `snapshots.baseCacheDir` instead.",
	engine:
		"`snapshots.engine` was removed in 0.11.0; Atomic picks how a save finds changed blocks for each file system, and `atomic snapshots status` shows which one it uses.",
};

export type SnapshotSettingLayer = "rpc" | "sdk" | "cli" | "env" | "project" | "global" | "default";

/** The settings.json key that turns worktree snapshots on. Atomic 0.10 never wrote it, so a 0.10 file can't turn them on. */
export const SNAPSHOTS_ON_SETTING = "on";

/** The removed-setting notice for the 0.10 switch `snapshots.enabled`, which 0.11 ignores in settings.json. */
export const LEGACY_SNAPSHOTS_ENABLED_MESSAGE =
	"`snapshots.enabled` is the switch of Atomic 0.10's older snapshots and no longer turns snapshots on. To turn worktree snapshots on, run `atomic snapshots on --storage <url>` (it writes `snapshots.on` and removes this key); otherwise delete the key.";

/** Whether a settings.json `snapshots` value is a block of settings: an object that isn't a list. */
export function isSnapshotSettingsBlock(raw: unknown): raw is RawSnapshotSettingsInput {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/**
 * The `snapshots` block of a settings file. `null` counts as unset, like a missing key. Any other value that isn't a block
 * is refused, so a file that says `"snapshots": true` can't look like it turned snapshots on.
 */
function settingsFileBlock(
	raw: unknown,
	source: "global" | "project",
	file: string,
): RawSnapshotSettingsInput | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (isSnapshotSettingsBlock(raw)) return raw;
	const command =
		source === "project" ? "atomic snapshots on --project --storage <url>" : "atomic snapshots on --storage <url>";
	throw new SnapshotConfigError({
		code: "invalid-setting",
		source,
		field: "snapshots",
		summary: `"snapshots" in ${file} must be an object, not ${Array.isArray(raw) ? "array" : typeof raw}`,
		hint: `Set it to an object such as "snapshots": { "on": true, "storage": "file:///path/to/snapshots" }, or run \`${command}\`, which writes one. To leave snapshots unset, remove the key or set it to null.`,
	});
}

/** A settings.json `snapshots` block as the resolver reads it: the 0.10 key `enabled` is ignored (and reported). */
function settingsFileLayer(raw: RawSnapshotSettingsInput | undefined): RawSnapshotSettingsInput | undefined {
	if (raw === undefined) return undefined;
	const { enabled: _legacyEnabled, ...rest } = raw;
	return rest;
}

/**
 * A credential an RPC or SDK caller passes is a credential object or a callback that returns one; anything else is
 * refused here, before a reader of its fields trips over it.
 */
function refuseCredentialThatIsNotAnObject(
	picked: { readonly value: unknown; readonly source: SnapshotSettingLayer },
	what: string,
	storageUrl: string | undefined,
): void {
	if (picked.value === undefined || typeof picked.value === "function") return;
	assertCredentialObject(picked.value, storageUrl ?? "", `${picked.source === "rpc" ? "RPC" : "SDK"} ${what}`);
}

/** RPC, SDK and CLI options are new in 0.11 and never had `enabled`: refuse it instead of ignoring it. */
function refuseEnabledOption(layer: RawSnapshotSettingsInput | undefined, source: "rpc" | "sdk" | "cli"): void {
	if (layer === undefined || layer === null || typeof layer !== "object" || !("enabled" in layer)) return;
	if (layer.enabled === undefined) return;
	throw new SnapshotConfigError({
		code: "invalid-setting",
		source,
		field: source === "rpc" ? "set_snapshots.enabled" : "snapshots.enabled",
		summary: `The snapshots option \`enabled\` is named \`${SNAPSHOTS_ON_SETTING}\``,
		hint: `Use \`${SNAPSHOTS_ON_SETTING}: true\` to turn worktree snapshots on, or \`${SNAPSHOTS_ON_SETTING}: false\` to turn them off.`,
	});
}

/** Forbidden secret-looking keys that must never appear inside `snapshots.*` in settings.json. */
const FORBIDDEN_SETTINGS_CREDENTIAL_KEYS = new Set([
	"credential",
	"credentials",
	"credentialFile",
	"baseCredential",
	"baseCredentialFile",
	"sas",
	"sasToken",
	"sasUrl",
	"accessKey",
	"accessKeyId",
	"secretAccessKey",
	"sessionToken",
	"token",
	"accessToken",
	"password",
	"connectionString",
	"accountKey",
	"encryptionKey",
]);

export const DEFAULT_SNAPSHOT_IMAGE_SIZE_BYTES = SETTINGS_DEFAULTS.snapshots.imageSizeBytes;
export const MAX_SNAPSHOT_IMAGE_SIZE_BYTES = 1024 * 1024 * 1024 * 1024;
export const DEFAULT_SNAPSHOT_MAX_DIFF_BYTES = SETTINGS_DEFAULTS.snapshots.maxDiffBytes;
export const DEFAULT_SNAPSHOT_CHUNK_SIZE_BYTES = SETTINGS_DEFAULTS.snapshots.chunkSizeBytes;
export const MAX_SNAPSHOT_CHUNK_SIZE_BYTES = 64 * 1024 * 1024;
const VALID_SNAPSHOT_COMPRESSIONS = new Set<string>(["zstd", "none"]);

/** Raw snapshot settings shape as read from `settings.json` or passed from CLI/SDK/RPC. */
export interface RawSnapshotSettingsInput {
	/** Whether snapshots are turned on. */
	readonly on?: boolean;
	/** The 0.10 settings.json switch: ignored there, and refused as an RPC, SDK or CLI option. */
	readonly enabled?: unknown;
	readonly storage?: string;
	readonly baseStorage?: string;
	readonly chain?: string;
	readonly imageSizeBytes?: number;
	readonly maxDiffBytes?: number;
	readonly chunkSizeBytes?: number;
	readonly compression?: string;
	readonly keepGenerations?: number;
	readonly baseCacheDir?: string;
	readonly imageDir?: string;
	readonly mountHelper?: string;
	readonly mountHelperImageDir?: string;
	readonly mountHelperSlotDir?: string;
	/** Env/CLI/SDK only; refused if placed in settings.json. */
	readonly credentialFile?: string;
	/** SDK/RPC only; refused if placed in settings.json. */
	readonly credential?: SnapshotCredential | SnapshotCredentialProvider;
	/** Env/CLI/SDK only; refused if placed in settings.json. */
	readonly baseCredentialFile?: string;
	/** SDK/RPC only; refused if placed in settings.json. */
	readonly baseCredential?: SnapshotCredential | SnapshotCredentialProvider;
	readonly cacheDir?: string;
	readonly cacheMaxBytes?: number;
	readonly azure?: AzureSnapshotStorageOptions;
	readonly s3?: S3SnapshotStorageOptions;
	readonly gcs?: GcsSnapshotStorageOptions;
	readonly encryption?: SnapshotEncryptionOptions;
	/**
	 * Client-side encryption of the base store (`baseStorage`) with a key of its own. SDK and command-line only;
	 * without it the base store uses `encryption`.
	 */
	readonly baseEncryption?: SnapshotEncryptionOptions;
	readonly tuning?: Partial<SnapshotStorageTuning>;
	readonly [extra: string]: unknown;
}

export interface SnapshotConfigResolutionInput {
	readonly globalSettings?: RawSnapshotSettingsInput;
	readonly projectSettings?: RawSnapshotSettingsInput;
	readonly projectTrusted?: boolean;
	readonly env?: NodeJS.ProcessEnv;
	readonly cli?: RawSnapshotSettingsInput;
	readonly sdk?: RawSnapshotSettingsInput;
	readonly rpc?: RawSnapshotSettingsInput;
	readonly agentDir?: string;
	readonly cwd?: string;
}

export interface ResolvedSnapshotStorageConfig {
	/** Whether the highest layer that turns snapshots on or off asks for them. */
	readonly on: boolean;
	/** The layer `on` came from. */
	readonly onSource: SnapshotSettingLayer;
	/** True only when snapshots are on AND `storage` is a valid snapshot storage URL: snapshots are saved. */
	readonly active: boolean;
	/** Why `storage` is unusable: unset while on, or set to a value that is not a valid storage URL. */
	readonly storageError?: SnapshotConfigError;
	readonly storage?: string;
	readonly storageType?: SnapshotStorageKind;
	readonly storageSource: SnapshotSettingLayer;
	readonly baseStorage?: string;
	readonly baseStorageType?: SnapshotStorageKind;
	readonly baseStorageSource: SnapshotSettingLayer;
	readonly chain?: string;
	readonly chainSource: SnapshotSettingLayer;
	readonly imageSizeBytes: number;
	readonly imageSizeBytesSource: SnapshotSettingLayer;
	readonly maxDiffBytes: number;
	readonly maxDiffBytesSource: SnapshotSettingLayer;
	readonly chunkSizeBytes: number;
	readonly chunkSizeBytesSource: SnapshotSettingLayer;
	readonly compression: "zstd" | "none";
	readonly compressionSource: SnapshotSettingLayer;
	/** Optional cap on retained generations per chain; unset means unlimited (keep every generation). */
	readonly keepGenerations?: number;
	readonly keepGenerationsSource: SnapshotSettingLayer;
	/** The agent directory the settings were resolved for; its `npm` folder holds optional cloud sign-in packages. */
	readonly agentDir: string;
	readonly baseCacheDir: string;
	readonly baseCacheDirSource: SnapshotSettingLayer;
	readonly imageDir: string;
	readonly imageDirSource: SnapshotSettingLayer;
	readonly mountHelper?: string;
	readonly mountHelperSource: SnapshotSettingLayer;
	/** The mount helper's images folder: an image it attaches or checkpoints is `<mountHelperImageDir>/<imageId>.img`. */
	readonly mountHelperImageDir?: string;
	/** The mount helper's slots folder: it mounts an image at `<mountHelperSlotDir>/<slot>.root`. */
	readonly mountHelperSlotDir?: string;
	readonly removedSettings: readonly SnapshotRemovedSettingNotice[];
	readonly credentialFile?: string;
	readonly credentialFileSource: SnapshotSettingLayer;
	readonly credential?: SnapshotCredential | SnapshotCredentialProvider;
	readonly credentialSummary?: SnapshotCredentialSummary;
	readonly baseCredentialFile?: string;
	readonly baseCredentialFileSource: SnapshotSettingLayer;
	readonly baseCredential?: SnapshotCredential | SnapshotCredentialProvider;
	readonly cacheDir?: string;
	readonly cacheMaxBytes: number;
	readonly tuning: SnapshotStorageTuning;
	readonly azure?: AzureSnapshotStorageOptions;
	readonly s3?: S3SnapshotStorageOptions;
	readonly gcs?: GcsSnapshotStorageOptions;
	readonly encryption?: SnapshotEncryptionOptions;
	/** The base store's own encryption; none when it uses `encryption`. */
	readonly baseEncryption?: SnapshotEncryptionOptions;
	/** The settings `encryption`'s key came from, as messages name them; Atomic's settings when unset. */
	readonly encryptionKeyNames?: SnapshotKeySettingNames;
	/** The settings `baseEncryption`'s key came from, as messages name them. */
	readonly baseEncryptionKeyNames?: SnapshotKeySettingNames;
}

/** A local path from snapshot settings, as Atomic finds it: `~` is the home folder, and a relative path is under `cwd`. */
export function resolveSnapshotLocalPath(rawPath: string, cwd: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return resolve(homedir(), trimmed.slice(2));
	}
	return isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
}

function defaultSnapshotAgentDir(env: NodeJS.ProcessEnv): string {
	const configured = env.ATOMIC_CODING_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim();
	if (configured) return resolveSnapshotLocalPath(configured, process.cwd());
	return join(homedir(), ".atomic", "agent");
}

function parseEnvBoolean(raw: string | undefined, name: string): boolean | undefined {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === "") return undefined;
	if (trimmed === "1" || trimmed === "true" || trimmed === "on" || trimmed === "yes") return true;
	if (trimmed === "0" || trimmed === "false" || trimmed === "off" || trimmed === "no") return false;
	throw new SnapshotConfigError({
		code: "invalid-setting",
		source: "env",
		field: name,
		summary: `Invalid boolean value "${raw}" for ${name}`,
		hint: `Set ${name}=1 (or true/on) to enable snapshots, or ${name}=0 (or false/off) to disable them.`,
	});
}

function assertNoInlineSecretsInSettingsLayer(
	layer: RawSnapshotSettingsInput | undefined,
	source: "global" | "project",
): void {
	if (layer === undefined) return;
	for (const key of Object.keys(layer)) {
		if (FORBIDDEN_SETTINGS_CREDENTIAL_KEYS.has(key)) {
			throw new SnapshotConfigError({
				code: "credential-in-config",
				source,
				field: `snapshots.${key}`,
				summary: `Credentials or credential file paths ("snapshots.${key}") must not be stored in settings.json`,
				hint:
					"Use your cloud's standard credential chain (DefaultAzureCredential, AWS credentials/profile/IMDS, or Google ADC), " +
					`or pass host-rotated credentials via ATOMIC_SNAPSHOTS_CREDENTIAL_FILE (or --credential-file on an atomic snapshots command). See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
			});
		}
	}
	if (layer.encryption !== undefined && typeof layer.encryption === "object" && layer.encryption !== null) {
		const enc = layer.encryption as unknown as Record<string, unknown>;
		if ("key" in enc && enc.key !== undefined) {
			throw new SnapshotConfigError({
				code: "credential-in-config",
				source,
				field: "snapshots.encryption.key",
				summary: 'Inline encryption key ("snapshots.encryption.key") must not be stored in settings.json',
				hint: "Provide the 32-byte key via ATOMIC_SNAPSHOTS_ENCRYPTION_KEY or a mode-0600 file referenced by snapshots.encryption.keyFile.",
			});
		}
	}
}

function validateNonNegativeInt(value: unknown, source: SnapshotConfigSource, field: string, min: number): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
		throw new SnapshotConfigError({
			code: "invalid-setting",
			source,
			field,
			summary: `Invalid ${field} value "${String(value)}"`,
			hint: `${field} must be an integer >= ${min}.`,
		});
	}
	return value;
}

/**
 * Resolves snapshot storage configuration across all layers using strict precedence:
 *   RPC / SDK > CLI > Env > Project (trusted) > Global > Default (on: false, storage: undefined).
 *
 * `on` is what the highest layer that sets it asks for. `active` is true only when snapshots are on AND `storage` is a
 * valid storage URL; otherwise `storageError` says why. When `requireStorageWhenEnabled` is true (default), turning
 * snapshots on without valid storage throws that error.
 */
export function resolveSnapshotStorageConfig(
	input: SnapshotConfigResolutionInput,
	options: { readonly requireStorageWhenEnabled?: boolean } = {},
): ResolvedSnapshotStorageConfig {
	const env = input.env ?? process.env;
	const allowedSources = parseAllowedSettingsSources(env);
	const layerAllowed = (source: SnapshotSettingLayer): boolean =>
		allowedSources === undefined || allowedSources.has(source);
	const cwd = input.cwd ?? process.cwd();
	const agentDir = input.agentDir ?? defaultSnapshotAgentDir(env);
	const globalFile = settingsFileBlock(
		layerAllowed("global") ? input.globalSettings : undefined,
		"global",
		join(agentDir, "settings.json"),
	);
	const projectFile = settingsFileBlock(
		layerAllowed("project") && input.projectTrusted === true ? input.projectSettings : undefined,
		"project",
		join(cwd, ".atomic", "settings.json"),
	);

	assertNoInlineSecretsInSettingsLayer(globalFile, "global");
	assertNoInlineSecretsInSettingsLayer(projectFile, "project");
	const effectiveGlobal = settingsFileLayer(globalFile);
	const trustedProject = settingsFileLayer(projectFile);

	const envLayer: RawSnapshotSettingsInput = {
		on: parseEnvBoolean(env[ENV_SNAPSHOTS], ENV_SNAPSHOTS),
		storage: env[ENV_SNAPSHOTS_STORAGE]?.trim() || undefined,
		credentialFile: env[ENV_SNAPSHOTS_CREDENTIAL_FILE]?.trim() || undefined,
		baseStorage: env[ENV_SNAPSHOTS_BASE_STORAGE]?.trim() || undefined,
		baseCredentialFile: env[ENV_SNAPSHOTS_BASE_CREDENTIAL_FILE]?.trim() || undefined,
		chain: env[ENV_SNAPSHOTS_CHAIN]?.trim() || undefined,
		compression: env[ENV_SNAPSHOTS_COMPRESSION]?.trim() || undefined,
		baseCacheDir: env[ENV_SNAPSHOTS_BASE_CACHE_DIR]?.trim() || undefined,
		imageDir: env[ENV_SNAPSHOTS_IMAGE_DIR]?.trim() || undefined,
		mountHelper: env[ENV_SNAPSHOTS_MOUNT_HELPER]?.trim() || undefined,
		mountHelperImageDir: env[ENV_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR]?.trim() || undefined,
		mountHelperSlotDir: env[ENV_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR]?.trim() || undefined,
	};

	const layers: readonly {
		readonly source: Exclude<SnapshotSettingLayer, "default">;
		readonly data: RawSnapshotSettingsInput | undefined;
	}[] = [
		{ source: "rpc", data: layerAllowed("rpc") ? input.rpc : undefined },
		{ source: "sdk", data: layerAllowed("sdk") ? input.sdk : undefined },
		{ source: "cli", data: layerAllowed("cli") ? input.cli : undefined },
		{ source: "env", data: layerAllowed("env") ? envLayer : undefined },
		{ source: "project", data: trustedProject },
		{ source: "global", data: effectiveGlobal },
	];

	function pick<K extends keyof RawSnapshotSettingsInput>(
		key: K,
	): { readonly value: RawSnapshotSettingsInput[K] | undefined; readonly source: SnapshotSettingLayer } {
		for (const layer of layers) {
			const val = layer.data?.[key];
			if (val !== undefined) {
				return { value: val, source: layer.source };
			}
		}
		return { value: undefined, source: "default" };
	}

	refuseEnabledOption(layerAllowed("rpc") ? input.rpc : undefined, "rpc");
	refuseEnabledOption(layerAllowed("sdk") ? input.sdk : undefined, "sdk");
	refuseEnabledOption(layerAllowed("cli") ? input.cli : undefined, "cli");
	const onPicked = pick("on");
	if (onPicked.value !== undefined && typeof onPicked.value !== "boolean") {
		throw new SnapshotConfigError({
			code: "invalid-setting",
			source: onPicked.source === "default" ? "settings" : onPicked.source,
			field: `snapshots.${SNAPSHOTS_ON_SETTING}`,
			summary: `Invalid snapshots.${SNAPSHOTS_ON_SETTING} value "${String(onPicked.value)}"`,
			hint: `Set snapshots.${SNAPSHOTS_ON_SETTING} to true or false.`,
		});
	}
	const on = (onPicked.value as boolean | undefined) ?? SETTINGS_DEFAULTS.snapshots.on;
	const onSource: SnapshotConfigSource = onPicked.source === "default" ? "settings" : onPicked.source;

	const storagePicked = pick("storage");
	const checkedStorage =
		storagePicked.value !== undefined ? checkSnapshotStorage(storagePicked.value, storagePicked.source) : undefined;
	const canonicalStorage = checkedStorage?.storage;
	const parsedStorage = checkedStorage?.parsed;
	const storageType = checkedStorage?.storageType;
	const storageError =
		checkedStorage !== undefined ? checkedStorage.storageError : on ? storageNotConfiguredError(onSource) : undefined;

	const requireStorage = options.requireStorageWhenEnabled ?? true;
	if (on && storageError !== undefined && requireStorage) {
		// The same words as `snapshotStorageError`: who turned snapshots on, and where an unusable URL came from.
		throw storageError.code === "no-storage" ? storageError : storageUnusableError(storageError, onSource);
	}

	const baseStoragePicked = pick("baseStorage");
	let parsedBaseStorage: ParsedSnapshotStorageUrl | undefined;
	let canonicalBaseStorage: string | undefined;
	let baseStorageType: SnapshotStorageKind | undefined;
	if (baseStoragePicked.value !== undefined) {
		if (typeof baseStoragePicked.value !== "string") {
			throw new SnapshotConfigError({
				code: "bad-storage-url",
				source: baseStoragePicked.source === "default" ? "settings" : baseStoragePicked.source,
				field: "snapshots.baseStorage",
				summary: "snapshots.baseStorage must be a URL string",
				hint: `Set snapshots.baseStorage to an az://, s3://, gs://, or file:// URL. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
			});
		}
		const parsedBase = parseSnapshotStorageUrl(
			baseStoragePicked.value,
			baseStoragePicked.source === "default" ? "settings" : baseStoragePicked.source,
			"snapshots.baseStorage",
		);
		parsedBaseStorage = parsedBase;
		canonicalBaseStorage = parsedBase.canonicalUrl;
		baseStorageType = parsedBase.storageType;
	}

	const chainPicked = pick("chain");

	const imageSizePicked = pick("imageSizeBytes");
	const imageSizeBytes =
		imageSizePicked.value !== undefined
			? validateNonNegativeInt(
					imageSizePicked.value,
					imageSizePicked.source === "default" ? "settings" : imageSizePicked.source,
					"snapshots.imageSizeBytes",
					16 * 1024 * 1024,
				)
			: DEFAULT_SNAPSHOT_IMAGE_SIZE_BYTES;
	if (imageSizeBytes > MAX_SNAPSHOT_IMAGE_SIZE_BYTES) {
		throw new SnapshotConfigError({
			code: "invalid-setting",
			source: imageSizePicked.source === "default" ? "settings" : imageSizePicked.source,
			field: "snapshots.imageSizeBytes",
			summary: `Invalid snapshots.imageSizeBytes value "${imageSizeBytes}"`,
			hint: `snapshots.imageSizeBytes must be at most 1 TiB (${MAX_SNAPSHOT_IMAGE_SIZE_BYTES} bytes).`,
		});
	}

	const maxDiffPicked = pick("maxDiffBytes");
	const maxDiffBytes =
		maxDiffPicked.value !== undefined
			? validateNonNegativeInt(
					maxDiffPicked.value,
					maxDiffPicked.source === "default" ? "settings" : maxDiffPicked.source,
					"snapshots.maxDiffBytes",
					1,
				)
			: DEFAULT_SNAPSHOT_MAX_DIFF_BYTES;

	const chunkSizePicked = pick("chunkSizeBytes");
	const chunkSizeBytes =
		chunkSizePicked.value !== undefined
			? validateNonNegativeInt(
					chunkSizePicked.value,
					chunkSizePicked.source === "default" ? "settings" : chunkSizePicked.source,
					"snapshots.chunkSizeBytes",
					4096,
				)
			: DEFAULT_SNAPSHOT_CHUNK_SIZE_BYTES;
	if (chunkSizeBytes % 4096 !== 0 || chunkSizeBytes > MAX_SNAPSHOT_CHUNK_SIZE_BYTES) {
		throw new SnapshotConfigError({
			code: "invalid-setting",
			source: chunkSizePicked.source === "default" ? "settings" : chunkSizePicked.source,
			field: "snapshots.chunkSizeBytes",
			summary: `Invalid snapshots.chunkSizeBytes value "${chunkSizeBytes}"`,
			hint: `snapshots.chunkSizeBytes must be a multiple of 4096 bytes between 4096 and ${MAX_SNAPSHOT_CHUNK_SIZE_BYTES}.`,
		});
	}

	const compressionPicked = pick("compression");
	const rawCompression =
		compressionPicked.value === undefined
			? SETTINGS_DEFAULTS.snapshots.compression
			: String(compressionPicked.value).trim().toLowerCase();
	if (!VALID_SNAPSHOT_COMPRESSIONS.has(rawCompression)) {
		throw new SnapshotConfigError({
			code: "invalid-setting",
			source: compressionPicked.source === "default" ? "settings" : compressionPicked.source,
			field: "snapshots.compression",
			summary: `Invalid snapshots.compression value "${rawCompression}"`,
			hint: 'Set snapshots.compression to "zstd" or "none".',
		});
	}
	const compression = rawCompression as "zstd" | "none";

	const keepGenerationsPicked = pick("keepGenerations");
	const keepGenerations =
		keepGenerationsPicked.value !== undefined
			? validateNonNegativeInt(
					keepGenerationsPicked.value,
					keepGenerationsPicked.source === "default" ? "settings" : keepGenerationsPicked.source,
					"snapshots.keepGenerations",
					1,
				)
			: undefined;

	const baseCacheDirPicked = pick("baseCacheDir");
	const baseCacheDir =
		typeof baseCacheDirPicked.value === "string" && baseCacheDirPicked.value.trim() !== ""
			? resolveSnapshotLocalPath(baseCacheDirPicked.value, cwd)
			: join(agentDir, "snapshot-bases");

	const imageDirPicked = pick("imageDir");
	const imageDir =
		typeof imageDirPicked.value === "string" && imageDirPicked.value.trim() !== ""
			? resolveSnapshotLocalPath(imageDirPicked.value, cwd)
			: join(agentDir, "snapshot-images");

	const credFilePicked = pick("credentialFile");
	const credPicked = pick("credential");
	const baseCredFilePicked = pick("baseCredentialFile");
	const baseCredPicked = pick("baseCredential");
	refuseCredentialThatIsNotAnObject(credPicked, "snapshot credential", canonicalStorage);
	refuseCredentialThatIsNotAnObject(baseCredPicked, "base storage credential", canonicalBaseStorage);

	const cacheDirPicked = pick("cacheDir");
	const cacheDir =
		typeof cacheDirPicked.value === "string" && cacheDirPicked.value.trim() !== ""
			? resolveSnapshotLocalPath(cacheDirPicked.value, cwd)
			: storageType !== undefined && storageType !== "local"
				? join(agentDir, "snapshot-cache")
				: undefined;

	const cacheMaxPicked = pick("cacheMaxBytes");
	const cacheMaxBytes =
		cacheMaxPicked.value !== undefined
			? validateNonNegativeInt(
					cacheMaxPicked.value,
					cacheMaxPicked.source === "default" ? "settings" : cacheMaxPicked.source,
					"snapshots.cacheMaxBytes",
					0,
				)
			: DEFAULT_SNAPSHOT_CACHE_MAX_BYTES;

	const tuningPicked = pick("tuning");
	const tuning = validateSnapshotStorageTuning(
		tuningPicked.value as Partial<SnapshotStorageTuning> | undefined,
		storageType,
		tuningPicked.source === "default" ? "settings" : tuningPicked.source,
	);

	const mountHelperPicked = pick("mountHelper");
	const mountHelper =
		typeof mountHelperPicked.value === "string" && mountHelperPicked.value.trim() !== ""
			? mountHelperPicked.value.trim()
			: undefined;

	const mountHelperDir = (key: "mountHelperImageDir" | "mountHelperSlotDir"): string | undefined => {
		const picked = pick(key);
		return typeof picked.value === "string" && picked.value.trim() !== ""
			? resolveSnapshotLocalPath(picked.value, cwd)
			: undefined;
	};
	const mountHelperImageDir = mountHelperDir("mountHelperImageDir");
	const mountHelperSlotDir = mountHelperDir("mountHelperSlotDir");

	const removedSettings: SnapshotRemovedSettingNotice[] = [];
	const collectRemovedFrom = (raw: RawSnapshotSettingsInput | undefined, source: SnapshotSettingLayer): void => {
		if (raw === undefined) return;
		for (const [k, msg] of Object.entries(REMOVED_SNAPSHOT_SETTING_MESSAGES)) {
			if (raw[k] !== undefined) {
				removedSettings.push({ key: `snapshots.${k}`, source, message: msg });
			}
		}
	};
	const collectLegacyEnabled = (raw: RawSnapshotSettingsInput | undefined, source: SnapshotSettingLayer): void => {
		if (raw?.enabled !== undefined) {
			removedSettings.push({ key: "snapshots.enabled", source, message: LEGACY_SNAPSHOTS_ENABLED_MESSAGE });
		}
	};
	collectLegacyEnabled(globalFile, "global");
	collectRemovedFrom(globalFile, "global");
	collectLegacyEnabled(projectFile, "project");
	collectRemovedFrom(projectFile, "project");

	const credentialFile =
		typeof credFilePicked.value === "string" && credFilePicked.value.trim() !== ""
			? resolveSnapshotLocalPath(credFilePicked.value, cwd)
			: undefined;
	const baseCredentialFile =
		typeof baseCredFilePicked.value === "string" && baseCredFilePicked.value.trim() !== ""
			? resolveSnapshotLocalPath(baseCredFilePicked.value, cwd)
			: undefined;

	let credentialSummary: SnapshotCredentialSummary | undefined;
	if (credPicked.value !== undefined && typeof credPicked.value !== "function") {
		const staticCred = credPicked.value as SnapshotCredential;
		credentialSummary = {
			type: staticCred.type,
			...(staticCred.expiresAt !== undefined ? { expiresAt: staticCred.expiresAt } : {}),
			source: credPicked.source === "rpc" ? "rpc" : "sdk",
		};
	}

	return {
		on,
		onSource: onPicked.source,
		active: on && canonicalStorage !== undefined,
		...(storageError !== undefined ? { storageError } : {}),
		storage: canonicalStorage,
		storageType,
		storageSource: storagePicked.source,
		...(canonicalBaseStorage !== undefined ? { baseStorage: canonicalBaseStorage } : {}),
		...(baseStorageType !== undefined ? { baseStorageType } : {}),
		baseStorageSource: baseStoragePicked.source,
		chain: typeof chainPicked.value === "string" ? chainPicked.value : undefined,
		chainSource: chainPicked.source,
		imageSizeBytes,
		imageSizeBytesSource: imageSizePicked.source,
		maxDiffBytes,
		maxDiffBytesSource: maxDiffPicked.source,
		chunkSizeBytes,
		chunkSizeBytesSource: chunkSizePicked.source,
		compression,
		compressionSource: compressionPicked.source,
		...(keepGenerations !== undefined ? { keepGenerations } : {}),
		keepGenerationsSource: keepGenerationsPicked.source,
		agentDir,
		baseCacheDir,
		baseCacheDirSource: baseCacheDirPicked.source,
		imageDir,
		imageDirSource: imageDirPicked.source,
		...(mountHelper !== undefined ? { mountHelper } : {}),
		mountHelperSource: mountHelperPicked.source,
		...(mountHelperImageDir !== undefined ? { mountHelperImageDir } : {}),
		...(mountHelperSlotDir !== undefined ? { mountHelperSlotDir } : {}),
		removedSettings,
		credentialFile,
		credentialFileSource: credFilePicked.source,
		credential: credPicked.value as SnapshotCredential | SnapshotCredentialProvider | undefined,
		credentialSummary,
		...(baseCredentialFile !== undefined ? { baseCredentialFile } : {}),
		baseCredentialFileSource: baseCredFilePicked.source,
		...(baseCredPicked.value !== undefined
			? { baseCredential: baseCredPicked.value as SnapshotCredential | SnapshotCredentialProvider }
			: {}),
		cacheDir,
		cacheMaxBytes,
		tuning,
		azure: pick("azure").value as AzureSnapshotStorageOptions | undefined,
		s3: pick("s3").value as S3SnapshotStorageOptions | undefined,
		gcs: pick("gcs").value as GcsSnapshotStorageOptions | undefined,
		encryption: resolveEncryption(pick("encryption"), env),
		...keyNames(encryptionSource(pick("encryption").source), "encryption"),
		...resolveBaseEncryption(layers, parsedBaseStorage, parsedStorage, env),
	};
}

/**
 * The layer test the lenient readers below use: an unreadable source list reads only the RPC, SDK, CLI and environment
 * layers.
 */
function lenientLayerAllowed(env: NodeJS.ProcessEnv): (source: SnapshotSettingLayer) => boolean {
	let allowedSources: ReadonlySet<SnapshotSettingLayer> | undefined;
	try {
		allowedSources = parseAllowedSettingsSources(env);
	} catch {
		allowedSources = new Set<SnapshotSettingLayer>(["rpc", "sdk", "cli", "env"]);
	}
	return (source) => allowedSources === undefined || allowedSources.has(source);
}

/**
 * The base store's own encryption, from the SDK or a command-line flag (never RPC, a settings file or the environment):
 * a key file or key bytes for client-side encryption. It needs a base store to apply to, other than the storage itself:
 * one store's objects are under one key, so the storage's own prepared bases are under the storage key. It refuses a
 * key in `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` beside it, which would leave unclear which key the caller meant.
 */
function resolveBaseEncryption(
	layers: readonly {
		readonly source: Exclude<SnapshotSettingLayer, "default">;
		readonly data: RawSnapshotSettingsInput | undefined;
	}[],
	baseStorage: ParsedSnapshotStorageUrl | undefined,
	storage: ParsedSnapshotStorageUrl | undefined,
	env: NodeJS.ProcessEnv,
): { readonly baseEncryption?: SnapshotEncryptionOptions } {
	const layer = layers.find(
		(found) => (found.source === "sdk" || found.source === "cli") && found.data?.baseEncryption !== undefined,
	);
	if (layer === undefined) return {};
	const source: SnapshotConfigSource = layer.source;
	const field = layer.source === "cli" ? "--base-encryption-key-file" : "baseEncryption";
	const refuse = (summary: string, hint: string): never => {
		throw new SnapshotConfigError({ code: "invalid-setting", source, field, summary, hint });
	};
	if (baseStorage === undefined) {
		return refuse(
			`${field} is set, but there is no base store for it: prepared bases are in snapshots.storage, under its key`,
			"Pass the base store with --base-storage (snapshots.baseStorage), or leave the base key out.",
		);
	}
	if (storage !== undefined && snapshotStoreLocation(baseStorage) === snapshotStoreLocation(storage)) {
		refuse(
			`${field} is set, but the base store is the same store as snapshots.storage, so its prepared bases are under the storage key`,
			`Drop ${field}, or point --base-storage (snapshots.baseStorage) at another store.`,
		);
	}
	if (env[SNAPSHOT_ENCRYPTION_KEY_ENV]?.trim()) {
		refuse(
			`Both ${field} and ${SNAPSHOT_ENCRYPTION_KEY_ENV} are set, so it isn't clear which keys to use`,
			`Pass keys one way only: in files (--encryption-key-file, --base-encryption-key-file) or in ${SNAPSHOT_ENCRYPTION_KEY_ENV}, not both.`,
		);
	}
	const encryption = layer.data!.baseEncryption as Partial<SnapshotEncryptionOptions> | null;
	const hasKeyFile = typeof encryption?.keyFile === "string" && encryption.keyFile.trim() !== "";
	if (
		encryption === null ||
		encryption.mode !== "aes-256-gcm" ||
		(!hasKeyFile && !(encryption.key instanceof Uint8Array))
	) {
		return refuse(
			`${field} must be client-side encryption ("aes-256-gcm") with a key file or the key's bytes`,
			'Pass { mode: "aes-256-gcm", keyFile } or { mode: "aes-256-gcm", key }, or leave the base key out.',
		);
	}
	if (encryption.key instanceof Uint8Array) assertSnapshotEncryptionKey(encryption.key, source, field);
	return {
		baseEncryption: {
			mode: "aes-256-gcm",
			...(encryption.key !== undefined ? { key: encryption.key } : {}),
			...(hasKeyFile ? { keyFile: encryption.keyFile } : {}),
		},
		...keyNames(layer.source, "baseEncryption"),
	};
}

/**
 * The settings a store's client-side key came from, as messages name them: a flag, or an SDK option. Settings files
 * and the environment use Atomic's own names, so none are given for them.
 */
/** The layer a store's key came from: with no `encryption` set, the environment's key is the only one. */
function encryptionSource(layer: SnapshotSettingLayer): SnapshotConfigSource {
	return layer === "default" ? "env" : layer;
}

function keyNames(
	source: SnapshotConfigSource,
	option: "encryption" | "baseEncryption",
): {
	readonly encryptionKeyNames?: SnapshotKeySettingNames;
	readonly baseEncryptionKeyNames?: SnapshotKeySettingNames;
} {
	const flag = option === "encryption" ? "--encryption-key-file" : "--base-encryption-key-file";
	const names: SnapshotKeySettingNames =
		source === "cli"
			? { source, keyFile: flag, key: flag }
			: source === "sdk" || source === "rpc"
				? { source, keyFile: `${option}.keyFile`, key: `${option}.key` }
				: { source, keyFile: "snapshots.encryption.keyFile", key: "snapshots.encryption.key" };
	return option === "encryption" ? { encryptionKeyNames: names } : { baseEncryptionKeyNames: names };
}

/**
 * Whether the highest layer turns snapshots on, read leniently: a value that is not a boolean counts as unset. `status`
 * uses it to say what was asked for even when another snapshot setting does not resolve. Layers excluded by
 * `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES`, or untrusted project settings, are never read; an unreadable source list reads only the
 * RPC, SDK, CLI and environment layers.
 */
export function resolveSnapshotsOnRequest(input: SnapshotConfigResolutionInput): {
	readonly on: boolean;
	readonly source: SnapshotSettingLayer;
} {
	const env = input.env ?? process.env;
	const layerAllowed = lenientLayerAllowed(env);
	let envOn: boolean | undefined;
	try {
		envOn = parseEnvBoolean(env[ENV_SNAPSHOTS], ENV_SNAPSHOTS);
	} catch {
		envOn = undefined;
	}
	const candidates: readonly (readonly [Exclude<SnapshotSettingLayer, "default">, unknown])[] = [
		["rpc", input.rpc?.on],
		["sdk", input.sdk?.on],
		["cli", input.cli?.on],
		["env", envOn],
		["project", input.projectTrusted === true ? input.projectSettings?.[SNAPSHOTS_ON_SETTING] : undefined],
		["global", input.globalSettings?.[SNAPSHOTS_ON_SETTING]],
	];
	for (const [source, value] of candidates) {
		if (layerAllowed(source) && typeof value === "boolean") return { on: value, source };
	}
	return { on: SETTINGS_DEFAULTS.snapshots.on, source: "default" };
}

/**
 * `snapshots.storage` as set in `source`, checked: its canonical URL, kind and parsed form, or why it isn't a storage URL.
 */
function checkSnapshotStorage(
	value: unknown,
	source: SnapshotSettingLayer,
): {
	readonly storage?: string;
	readonly storageType?: SnapshotStorageKind;
	readonly parsed?: ParsedSnapshotStorageUrl;
	readonly storageError?: SnapshotConfigError;
} {
	const storageSource: SnapshotConfigSource = source === "default" ? "settings" : source;
	if (typeof value !== "string") {
		return {
			storageError: new SnapshotConfigError({
				code: "bad-storage-url",
				source: storageSource,
				field: "snapshots.storage",
				summary: "snapshots.storage must be a URL string",
				hint: `Set snapshots.storage to an az://, s3://, gs://, or file:// URL. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
			}),
		};
	}
	try {
		const parsed = parseSnapshotStorageUrl(value, storageSource, "snapshots.storage");
		return { storage: parsed.canonicalUrl, storageType: parsed.storageType, parsed };
	} catch (error) {
		if (!(error instanceof SnapshotConfigError)) throw error;
		return { storageError: error };
	}
}

/**
 * The storage the highest layer that sets `snapshots.storage` names, checked, read as {@link resolveSnapshotsOnRequest}
 * reads `on`: no other snapshot setting has to resolve. `atomic snapshots on` and `storage` use it to say when another
 * storage applies than the one they saved. A settings file whose `snapshots` value isn't a block sets nothing here.
 */
export function resolveSnapshotStorageRequest(input: SnapshotConfigResolutionInput): {
	readonly storage?: string;
	readonly storageError?: SnapshotConfigError;
	readonly source: SnapshotSettingLayer;
} {
	const env = input.env ?? process.env;
	const layerAllowed = lenientLayerAllowed(env);
	const candidates: readonly (readonly [Exclude<SnapshotSettingLayer, "default">, unknown])[] = [
		["rpc", input.rpc?.storage],
		["sdk", input.sdk?.storage],
		["cli", input.cli?.storage],
		["env", env[ENV_SNAPSHOTS_STORAGE]?.trim() || undefined],
		["project", input.projectTrusted === true ? input.projectSettings?.storage : undefined],
		["global", input.globalSettings?.storage],
	];
	for (const [source, value] of candidates) {
		if (layerAllowed(source) && value !== undefined) {
			const checked = checkSnapshotStorage(value, source);
			return {
				...(checked.storage !== undefined ? { storage: checked.storage } : {}),
				...(checked.storageError !== undefined ? { storageError: checked.storageError } : {}),
				source,
			};
		}
	}
	return { source: "default" };
}

/**
 * Why `config` has no usable storage: the URL's own error when it is not a valid storage URL, otherwise the standard
 * no-storage error that names every way to set it.
 */
export function snapshotStorageError(
	config: Pick<ResolvedSnapshotStorageConfig, "storageError" | "onSource" | "on">,
): SnapshotConfigError {
	if (config.storageError !== undefined && config.storageError.code !== "no-storage") {
		return config.on
			? storageUnusableError(config.storageError, config.onSource === "default" ? "settings" : config.onSource)
			: config.storageError;
	}
	return storageNotConfiguredError(config.onSource === "default" ? "settings" : config.onSource, config.on);
}

/** Returns the configured storage URL, or throws `snapshotStorageError(config)`. */
export function requireSnapshotStorage(
	config: Pick<ResolvedSnapshotStorageConfig, "storage" | "storageError" | "onSource" | "on">,
): string {
	if (config.storage !== undefined) return config.storage;
	throw snapshotStorageError(config);
}

/**
 * The encryption to apply. Anything that could end in plaintext, or in a key that can't be loaded, is refused here,
 * before any store is opened: an unknown or missing mode, a key next to server-side mode, client-side mode with no key,
 * or a key given as bytes or in `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` that isn't 32 bytes. A key file is read when the store
 * opens. The key alone in `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` turns client-side encryption on.
 */
function resolveEncryption(
	picked: { readonly value: unknown; readonly source: SnapshotSettingLayer },
	env: NodeJS.ProcessEnv,
): SnapshotEncryptionOptions | undefined {
	const envKey = env[SNAPSHOT_ENCRYPTION_KEY_ENV]?.trim() || undefined;
	if (envKey !== undefined) assertSnapshotEncryptionKey(envKey, "env", SNAPSHOT_ENCRYPTION_KEY_ENV);
	const source: SnapshotConfigSource = picked.source === "default" ? "env" : picked.source;
	const refuse = (field: string, summary: string, hint: string): never => {
		throw new SnapshotConfigError({ code: "invalid-setting", source, field, summary, hint });
	};
	if (picked.value === undefined) return envKey === undefined ? undefined : { mode: "aes-256-gcm" };
	if (typeof picked.value !== "object" || picked.value === null) {
		return refuse(
			"snapshots.encryption",
			"snapshots.encryption must be an object",
			'Set snapshots.encryption to { "mode": "aes-256-gcm", "keyFile": "<path>" } or { "mode": "sse" }.',
		);
	}
	const encryption = picked.value as Partial<SnapshotEncryptionOptions>;
	const hasKey = encryption.key !== undefined || encryption.keyFile !== undefined;
	if (encryption.mode === undefined) {
		return hasKey
			? refuse(
					"snapshots.encryption.mode",
					"An encryption key is set, but snapshots.encryption.mode is missing",
					'Set snapshots.encryption.mode to "aes-256-gcm" to encrypt with that key.',
				)
			: refuse(
					"snapshots.encryption.mode",
					"snapshots.encryption is set without a mode",
					'Set snapshots.encryption.mode to "aes-256-gcm" for client-side encryption, or "sse" for the store\'s own.',
				);
	}
	if (encryption.mode !== "aes-256-gcm" && encryption.mode !== "sse") {
		return refuse(
			"snapshots.encryption.mode",
			`Invalid snapshots.encryption.mode "${String(encryption.mode)}"`,
			'Set snapshots.encryption.mode to "aes-256-gcm" for client-side encryption, or "sse" for the store\'s own.',
		);
	}
	if (encryption.mode === "sse") {
		if (hasKey || envKey !== undefined) {
			return refuse(
				"snapshots.encryption.mode",
				'An encryption key is set, but snapshots.encryption.mode is "sse", so it would not be used',
				'Set snapshots.encryption.mode to "aes-256-gcm" to encrypt with that key, or remove the key.',
			);
		}
		return { mode: "sse" };
	}
	if (
		encryption.keyFile !== undefined &&
		(typeof encryption.keyFile !== "string" || encryption.keyFile.trim() === "")
	) {
		return refuse(
			"snapshots.encryption.keyFile",
			"snapshots.encryption.keyFile must be a path",
			"Set snapshots.encryption.keyFile to the path of a mode-0600 file holding a 32-byte key.",
		);
	}
	// A key file from the SDK, RPC or a flag ranks above the environment, but the key in the environment is the one
	// that would be read: either could be meant, so neither is used.
	if (
		(picked.source === "rpc" || picked.source === "sdk" || picked.source === "cli") &&
		encryption.keyFile !== undefined &&
		envKey !== undefined
	) {
		const field = picked.source === "cli" ? "--encryption-key-file" : "encryption.keyFile";
		return refuse(
			field,
			`Both ${field} and ${SNAPSHOT_ENCRYPTION_KEY_ENV} are set, so it isn't clear which key to use`,
			`Pass keys one way only: in a key file (${field}) or in ${SNAPSHOT_ENCRYPTION_KEY_ENV}, not both.`,
		);
	}
	if (encryption.key !== undefined) {
		if (!(encryption.key instanceof Uint8Array)) {
			return refuse(
				"snapshots.encryption.key",
				"snapshots.encryption.key must be the key's bytes (a Uint8Array)",
				`Pass the 32 key bytes as a Uint8Array, or set ${SNAPSHOT_ENCRYPTION_KEY_ENV} or snapshots.encryption.keyFile.`,
			);
		}
		assertSnapshotEncryptionKey(encryption.key, source, "snapshots.encryption.key");
	} else if (envKey === undefined && encryption.keyFile === undefined) {
		return refuse(
			"snapshots.encryption",
			'Client-side snapshot encryption ("aes-256-gcm") is on, but no encryption key is configured',
			`Set ${SNAPSHOT_ENCRYPTION_KEY_ENV} or snapshots.encryption.keyFile to a 32-byte key (generate one with \`openssl rand -base64 32\`), or set snapshots.encryption.mode to "sse". See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
		);
	}
	return {
		mode: "aes-256-gcm",
		...(encryption.key !== undefined ? { key: encryption.key } : {}),
		...(encryption.keyFile !== undefined ? { keyFile: encryption.keyFile } : {}),
	};
}

/** Converts a resolved config into options for `openSnapshotObjectStore()`. */
export function toOpenSnapshotObjectStoreOptions(
	config: ResolvedSnapshotStorageConfig,
	env?: NodeJS.ProcessEnv,
): OpenSnapshotObjectStoreOptions {
	return {
		url: requireSnapshotStorage(config),
		agentDir: config.agentDir,
		...(config.cacheDir !== undefined ? { cacheDir: config.cacheDir } : {}),
		cacheMaxBytes: config.cacheMaxBytes,
		...(config.credentialFile !== undefined ? { credentialFile: config.credentialFile } : {}),
		...(config.credential !== undefined ? { credential: config.credential } : {}),
		...(config.azure !== undefined ? { azure: config.azure } : {}),
		...(config.s3 !== undefined ? { s3: config.s3 } : {}),
		...(config.gcs !== undefined ? { gcs: config.gcs } : {}),
		...(config.encryption !== undefined ? { encryption: config.encryption } : {}),
		...(config.encryptionKeyNames !== undefined ? { encryptionKeyNames: config.encryptionKeyNames } : {}),
		tuning: config.tuning,
		...(env !== undefined ? { env } : {}),
	};
}

/** Converts a resolved config into options for opening the separate prepared-base store, if configured. */
export function toOpenSnapshotBaseStoreOptions(
	config: ResolvedSnapshotStorageConfig,
	env?: NodeJS.ProcessEnv,
): OpenSnapshotObjectStoreOptions | undefined {
	if (!config.baseStorage) return undefined;
	return {
		url: config.baseStorage,
		agentDir: config.agentDir,
		...(config.cacheDir !== undefined ? { cacheDir: config.cacheDir } : {}),
		cacheMaxBytes: config.cacheMaxBytes,
		...(config.baseCredentialFile !== undefined ? { credentialFile: config.baseCredentialFile } : {}),
		...(config.baseCredential !== undefined ? { credential: config.baseCredential } : {}),
		...(config.azure !== undefined ? { azure: config.azure } : {}),
		...(config.s3 !== undefined ? { s3: config.s3 } : {}),
		...(config.gcs !== undefined ? { gcs: config.gcs } : {}),
		...(config.baseEncryption !== undefined
			? {
					encryption: config.baseEncryption,
					...(config.baseEncryptionKeyNames !== undefined
						? { encryptionKeyNames: config.baseEncryptionKeyNames }
						: {}),
					...(config.storage !== undefined ? { distinctFrom: config.storage } : {}),
				}
			: config.encryption !== undefined
				? {
						encryption: config.encryption,
						...(config.encryptionKeyNames !== undefined ? { encryptionKeyNames: config.encryptionKeyNames } : {}),
					}
				: {}),
		...(config.baseEncryption === undefined ? ownKeyNamesForBaseStore(config) : {}),
		tuning: config.tuning,
		...(env !== undefined ? { env } : {}),
	};
}

/**
 * The settings that give a separate base store its own key, for one opened without it, so a refusal of a base it can't
 * read names them. Only the SDK and host flags give one. Opened with the storage's key, the base store gets the kind
 * that key came from, and none for a key from the environment or a settings file: that key's settings stay the fix.
 * Opened without a key, the storage's settings would encrypt the storage too, so it always gets them: the kind its URL
 * came from, or both. A base store that is the storage itself takes no key of its own.
 */
function ownKeyNamesForBaseStore(config: ResolvedSnapshotStorageConfig): {
	readonly ownKeyNames?: { readonly keyFile: string; readonly key: string };
} {
	if (!config.baseStorage) return {};
	const location = (url: string) => snapshotStoreLocation(parseSnapshotStorageUrl(url, "sdk", "snapshots.storage"));
	if (config.storage !== undefined && location(config.baseStorage) === location(config.storage)) return {};
	const keyed = config.encryption?.mode === "aes-256-gcm";
	const source = keyed ? config.encryptionKeyNames?.source : config.baseStorageSource;
	if (source === "cli" || source === "sdk") {
		const { keyFile, key } = keyNames(source, "baseEncryption").baseEncryptionKeyNames!;
		return { ownKeyNames: { keyFile, key } };
	}
	if (keyed) return {};
	return {
		ownKeyNames: {
			keyFile: "--base-encryption-key-file or the SDK's baseEncryption.keyFile",
			key: "the SDK's baseEncryption.key",
		},
	};
}

/** Formats a human-readable provenance label for `atomic snapshots status`. */
export function formatSnapshotSettingSource(
	source: SnapshotSettingLayer,
	paths?: { readonly agentDir?: string; readonly cwd?: string },
): string {
	switch (source) {
		case "rpc":
			return "RPC";
		case "sdk":
			return "SDK";
		case "cli":
			return "CLI flag";
		case "env":
			return "environment variable";
		case "project":
			return `project settings: ${paths?.cwd ? join(paths.cwd, ".atomic", "settings.json") : ".atomic/settings.json"}`;
		case "global":
			return `global settings: ${paths?.agentDir ? join(paths.agentDir, "settings.json") : "~/.atomic/agent/settings.json"}`;
		case "default":
			return "default";
	}
}
