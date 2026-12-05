/**
 * Unified snapshot configuration resolution across every Atomic surface:
 *   RPC / SDK > CLI flag > Environment variable > Project settings (trusted) > Global settings > Default (off).
 *
 * Uses one vocabulary everywhere — "snapshots" and "storage" — with explicit source provenance.
 */

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DEFAULT_SNAPSHOT_CACHE_MAX_BYTES } from "./cache.js";
import {
	SNAPSHOT_CLOUD_STORAGE_DOCS_URL,
	SnapshotConfigError,
	type SnapshotConfigSource,
	storageNotConfiguredError,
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
	type SnapshotStorageKind,
	type SnapshotStorageTuning,
	validateSnapshotStorageTuning,
} from "./types.js";
import { parseSnapshotStorageUrl } from "./url.js";

export const ENV_SNAPSHOTS = "ATOMIC_SNAPSHOTS";
export const ENV_SNAPSHOTS_STORAGE = "ATOMIC_SNAPSHOTS_STORAGE";
export const ENV_SNAPSHOTS_CREDENTIAL_FILE = "ATOMIC_SNAPSHOTS_CREDENTIAL_FILE";
export const ENV_SNAPSHOTS_CHAIN = "ATOMIC_SNAPSHOTS_CHAIN";
export const ENV_SNAPSHOTS_ENGINE = "ATOMIC_SNAPSHOTS_ENGINE";

export type SnapshotSettingLayer = "rpc" | "sdk" | "cli" | "env" | "project" | "global" | "default";

/** Forbidden secret-looking keys that must never appear inside `snapshots.*` in settings.json. */
const FORBIDDEN_SETTINGS_CREDENTIAL_KEYS = new Set([
	"credential",
	"credentials",
	"credentialFile",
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

/** Raw snapshot settings shape as read from `settings.json` or passed from CLI/SDK/RPC. */
export interface RawSnapshotSettingsInput {
	readonly enabled?: boolean;
	readonly storage?: string;
	readonly chain?: string;
	readonly engine?: string;
	/** Env/CLI/SDK only; refused if placed in settings.json. */
	readonly credentialFile?: string;
	/** SDK/RPC only; refused if placed in settings.json. */
	readonly credential?: SnapshotCredential | SnapshotCredentialProvider;
	readonly cacheDir?: string;
	readonly cacheMaxBytes?: number;
	readonly azure?: AzureSnapshotStorageOptions;
	readonly s3?: S3SnapshotStorageOptions;
	readonly gcs?: GcsSnapshotStorageOptions;
	readonly encryption?: SnapshotEncryptionOptions;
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
	readonly enabled: boolean;
	readonly enabledSource: SnapshotSettingLayer;
	readonly storage?: string;
	readonly storageType?: SnapshotStorageKind;
	readonly storageSource: SnapshotSettingLayer;
	readonly chain?: string;
	readonly chainSource: SnapshotSettingLayer;
	readonly engine: string;
	readonly engineSource: SnapshotSettingLayer;
	readonly credentialFile?: string;
	readonly credentialFileSource: SnapshotSettingLayer;
	readonly credential?: SnapshotCredential | SnapshotCredentialProvider;
	readonly credentialSummary?: SnapshotCredentialSummary;
	readonly cacheDir?: string;
	readonly cacheMaxBytes: number;
	readonly tuning: SnapshotStorageTuning;
	readonly azure?: AzureSnapshotStorageOptions;
	readonly s3?: S3SnapshotStorageOptions;
	readonly gcs?: GcsSnapshotStorageOptions;
	readonly encryption?: SnapshotEncryptionOptions;
}

function resolveSnapshotLocalPath(rawPath: string, cwd: string): string {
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
					`or pass host-rotated credentials via ATOMIC_SNAPSHOTS_CREDENTIAL_FILE / --snapshots-credential-file. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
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
 * Resolves effective snapshot storage configuration across all layers using strict precedence:
 *   RPC / SDK > CLI > Env > Project (trusted) > Global > Default (enabled: false, storage: undefined).
 *
 * When `requireStorageWhenEnabled` is true (default), enabling snapshots without a configured
 * `snapshots.storage` throws `SnapshotConfigError("no-storage")`.
 */
export function resolveSnapshotStorageConfig(
	input: SnapshotConfigResolutionInput,
	options: { readonly requireStorageWhenEnabled?: boolean } = {},
): ResolvedSnapshotStorageConfig {
	assertNoInlineSecretsInSettingsLayer(input.globalSettings, "global");
	const trustedProject = input.projectTrusted === true ? input.projectSettings : undefined;
	assertNoInlineSecretsInSettingsLayer(trustedProject, "project");

	const env = input.env ?? process.env;
	const cwd = input.cwd ?? process.cwd();
	const agentDir = input.agentDir ?? defaultSnapshotAgentDir(env);

	const envLayer: RawSnapshotSettingsInput = {
		enabled: parseEnvBoolean(env[ENV_SNAPSHOTS], ENV_SNAPSHOTS),
		storage: env[ENV_SNAPSHOTS_STORAGE]?.trim() || undefined,
		credentialFile: env[ENV_SNAPSHOTS_CREDENTIAL_FILE]?.trim() || undefined,
		chain: env[ENV_SNAPSHOTS_CHAIN]?.trim() || undefined,
		engine: env[ENV_SNAPSHOTS_ENGINE]?.trim() || undefined,
	};

	const layers: readonly {
		readonly source: Exclude<SnapshotSettingLayer, "default">;
		readonly data: RawSnapshotSettingsInput | undefined;
	}[] = [
		{ source: "rpc", data: input.rpc },
		{ source: "sdk", data: input.sdk },
		{ source: "cli", data: input.cli },
		{ source: "env", data: envLayer },
		{ source: "project", data: trustedProject },
		{ source: "global", data: input.globalSettings },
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

	const enabledPicked = pick("enabled");
	if (enabledPicked.value !== undefined && typeof enabledPicked.value !== "boolean") {
		throw new SnapshotConfigError({
			code: "invalid-setting",
			source: enabledPicked.source === "default" ? "settings" : enabledPicked.source,
			field: "snapshots.enabled",
			summary: `Invalid snapshots.enabled value "${String(enabledPicked.value)}"`,
			hint: "Set snapshots.enabled to true or false.",
		});
	}
	const enabled = (enabledPicked.value as boolean | undefined) ?? false;

	const storagePicked = pick("storage");
	let canonicalStorage: string | undefined;
	let storageType: SnapshotStorageKind | undefined;
	if (storagePicked.value !== undefined) {
		if (typeof storagePicked.value !== "string") {
			throw new SnapshotConfigError({
				code: "bad-storage-url",
				source: storagePicked.source === "default" ? "settings" : storagePicked.source,
				field: "snapshots.storage",
				summary: "snapshots.storage must be a URL string",
				hint: `Set snapshots.storage to an az://, s3://, gs://, or file:// URL. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`,
			});
		}
		const parsed = parseSnapshotStorageUrl(
			storagePicked.value,
			storagePicked.source === "default" ? "settings" : storagePicked.source,
			"snapshots.storage",
		);
		canonicalStorage = parsed.canonicalUrl;
		storageType = parsed.storageType;
	}

	const requireStorage = options.requireStorageWhenEnabled ?? true;
	if (enabled && canonicalStorage === undefined && requireStorage) {
		const enabledSource: SnapshotConfigSource =
			enabledPicked.source === "default" ? "settings" : enabledPicked.source;
		throw storageNotConfiguredError(enabledSource);
	}

	const chainPicked = pick("chain");
	const enginePicked = pick("engine");
	const credFilePicked = pick("credentialFile");
	const credPicked = pick("credential");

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

	const credentialFile =
		typeof credFilePicked.value === "string" && credFilePicked.value.trim() !== ""
			? resolveSnapshotLocalPath(credFilePicked.value, cwd)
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
		enabled,
		enabledSource: enabledPicked.source,
		storage: canonicalStorage,
		storageType,
		storageSource: storagePicked.source,
		chain: typeof chainPicked.value === "string" ? chainPicked.value : undefined,
		chainSource: chainPicked.source,
		engine: typeof enginePicked.value === "string" ? enginePicked.value : "auto",
		engineSource: enginePicked.source,
		credentialFile,
		credentialFileSource: credFilePicked.source,
		credential: credPicked.value as SnapshotCredential | SnapshotCredentialProvider | undefined,
		credentialSummary,
		cacheDir,
		cacheMaxBytes,
		tuning,
		azure: pick("azure").value as AzureSnapshotStorageOptions | undefined,
		s3: pick("s3").value as S3SnapshotStorageOptions | undefined,
		gcs: pick("gcs").value as GcsSnapshotStorageOptions | undefined,
		encryption: pick("encryption").value as SnapshotEncryptionOptions | undefined,
	};
}

/** Converts a resolved config into options for `openSnapshotObjectStore()`. */
export function toOpenSnapshotObjectStoreOptions(
	config: ResolvedSnapshotStorageConfig,
	env?: NodeJS.ProcessEnv,
): OpenSnapshotObjectStoreOptions {
	if (!config.storage) {
		throw storageNotConfiguredError(config.enabledSource === "default" ? "settings" : config.enabledSource);
	}
	return {
		url: config.storage,
		...(config.cacheDir !== undefined ? { cacheDir: config.cacheDir } : {}),
		cacheMaxBytes: config.cacheMaxBytes,
		...(config.credentialFile !== undefined ? { credentialFile: config.credentialFile } : {}),
		...(config.credential !== undefined ? { credential: config.credential } : {}),
		...(config.azure !== undefined ? { azure: config.azure } : {}),
		...(config.s3 !== undefined ? { s3: config.s3 } : {}),
		...(config.gcs !== undefined ? { gcs: config.gcs } : {}),
		...(config.encryption !== undefined ? { encryption: config.encryption } : {}),
		tuning: config.tuning,
		...(env !== undefined ? { env } : {}),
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
			return paths?.cwd
				? `project settings (${join(paths.cwd, ".atomic", "settings.json")})`
				: "project settings (.atomic/settings.json)";
		case "global":
			return paths?.agentDir
				? `global settings (${join(paths.agentDir, "settings.json")})`
				: "global settings (~/.atomic/agent/settings.json)";
		case "default":
			return "default";
	}
}
