/**
 * Snapshot object store opener and custom provider registry.
 *
 * Cloud SDK adapters (`azure`, `s3`, `gcs`) are loaded via dynamic `import()` so users who
 * keep snapshots off (the default) or use `file://` pay zero startup time for cloud SDKs.
 */

import { createHash } from "node:crypto";
import { AzureSnapshotObjectStore } from "./azure.js";
import { CachedSnapshotObjectStore, DEFAULT_SNAPSHOT_CACHE_MAX_BYTES } from "./cache.js";
import {
	assertSnapshotEncryptionOptions,
	EncryptedSnapshotObjectStore,
	loadSnapshotEncryptionKey,
	SNAPSHOT_ENCRYPTION_KEY_ENV,
} from "./encryption.js";
import { SnapshotConfigError, type SnapshotConfigSource } from "./errors.js";
import { GcsSnapshotObjectStore } from "./gcs.js";
import { LocalSnapshotObjectStore, type LocalSnapshotStoreKey } from "./local.js";
import { S3SnapshotObjectStore } from "./s3.js";
import {
	type OpenSnapshotObjectStoreOptions,
	type SnapshotObjectStore,
	validateSnapshotStorageTuning,
} from "./types.js";
import { type ParsedSnapshotStorageUrl, parseSnapshotStorageUrl } from "./url.js";

export type SnapshotObjectStoreProviderFactory = (
	parsed: ParsedSnapshotStorageUrl,
	options: OpenSnapshotObjectStoreOptions,
) => Promise<SnapshotObjectStore> | SnapshotObjectStore;

const customProviders = new Map<string, SnapshotObjectStoreProviderFactory>();

/**
 * Registers a custom storage factory for the scheme of a canonical storage URL: `az`, `abfss`, `https`, `s3`, `gs`, or
 * `file` (e.g. for custom host storage adapters). An `abfs://` URL opens through the `abfss` factory.
 */
export function registerSnapshotObjectStoreProvider(
	scheme: string,
	factory: SnapshotObjectStoreProviderFactory,
): () => void {
	const normalized = scheme.trim().toLowerCase().replace(/:$/u, "");
	customProviders.set(normalized, factory);
	return () => {
		if (customProviders.get(normalized) === factory) {
			customProviders.delete(normalized);
		}
	};
}

/** The key a local store's objects are written under, by an ID that never reveals it, and the setting it came from. */
function localStoreKey(options: OpenSnapshotObjectStoreOptions, key: Uint8Array | undefined): LocalSnapshotStoreKey {
	if (key === undefined) {
		return { id: "plain", source: options.encryptionKeyNames?.source ?? "sdk", field: "snapshots.storage" };
	}
	const id = `aes-256-gcm:${createHash("sha256").update("atomic snapshot folder key\0").update(key).digest("hex")}`;
	return { id, ...keySetting(options) };
}

/**
 * The setting a store's client-side key came from, as refusals name it: the key's bytes, the environment's key, or the
 * key file, in the order `loadSnapshotEncryptionKey` takes them.
 */
function keySetting(options: OpenSnapshotObjectStoreOptions): { source: SnapshotConfigSource; field: string } {
	const names = options.encryptionKeyNames;
	const source = names?.source ?? "sdk";
	if (options.encryption?.key !== undefined) return { source, field: names?.key ?? "encryption.key" };
	const fromEnv =
		options.encryption?.keyFile === undefined || (options.env ?? process.env)[SNAPSHOT_ENCRYPTION_KEY_ENV]?.trim();
	if (fromEnv) return { source: "env", field: SNAPSHOT_ENCRYPTION_KEY_ENV };
	return { source, field: names?.keyFile ?? "snapshots.encryption.keyFile" };
}

/**
 * For a separate base store opened without a key of its own: the setting that gives it one. With the storage's key,
 * the form that key was given in. None for the environment's key, which can't be given beside a base store key.
 */
function ownKeySetting(options: OpenSnapshotObjectStoreOptions, keyed: boolean): string | undefined {
	const own = options.ownKeyNames;
	if (own === undefined) return undefined;
	if (!keyed) return own.keyFile;
	if (options.encryption?.key !== undefined) return own.key;
	if (options.encryption?.keyFile === undefined || (options.env ?? process.env)[SNAPSHOT_ENCRYPTION_KEY_ENV]?.trim()) {
		return undefined;
	}
	return own.keyFile;
}

/**
 * Opens a configured SnapshotObjectStore for `options.url`, layering optional client-side
 * AES-256-GCM encryption underneath an optional verified local read-through disk cache.
 *
 * Throws `SnapshotConfigError("no-storage")` if `url` is empty, `bad-storage-url` for
 * unsupported URLs, and `credential-in-config` if credentials appear in the URL.
 */
export async function openSnapshotObjectStore(options: OpenSnapshotObjectStoreOptions): Promise<SnapshotObjectStore> {
	const parsed = parseSnapshotStorageUrl(options.url, "sdk", "snapshots.storage");
	const validatedTuning = validateSnapshotStorageTuning(options.tuning, parsed.storageType, "sdk");
	const normalizedOptions: OpenSnapshotObjectStoreOptions = {
		...options,
		url: parsed.canonicalUrl,
		tuning: validatedTuning,
	};

	assertSnapshotEncryptionOptions(options.encryption);
	const encryptionKey =
		options.encryption !== undefined && options.encryption.mode === "aes-256-gcm"
			? await loadSnapshotEncryptionKey(
					options.encryption,
					options.env,
					options.encryptionKeyNames?.source,
					options.encryptionKeyNames,
				)
			: undefined;

	let rawStore: SnapshotObjectStore;
	const customFactory = customProviders.get(parsed.canonicalUrl.slice(0, parsed.canonicalUrl.indexOf(":")));
	if (customFactory !== undefined) {
		rawStore = await customFactory(parsed, normalizedOptions);
	} else if (parsed.storageType === "local") {
		const other =
			options.distinctFrom === undefined
				? undefined
				: parseSnapshotStorageUrl(options.distinctFrom, "sdk", "snapshots.storage");
		const local = new LocalSnapshotObjectStore(parsed.rootDir, parsed.canonicalUrl, {
			key: localStoreKey(options, encryptionKey),
		});
		// A store under a key holds its folder from the start, so a path changed before its first write can't move it.
		if (encryptionKey !== undefined || other?.storageType === "local") {
			try {
				await local.open(other?.storageType === "local" ? other.rootDir : undefined);
			} catch (error) {
				await local.close();
				throw error;
			}
		}
		rawStore = local;
	} else if (parsed.storageType === "azure") {
		rawStore = new AzureSnapshotObjectStore(parsed, normalizedOptions);
	} else if (parsed.storageType === "s3") {
		rawStore = new S3SnapshotObjectStore(parsed, normalizedOptions);
	} else if (parsed.storageType === "gcs") {
		rawStore = new GcsSnapshotObjectStore(parsed, normalizedOptions);
	} else {
		throw new SnapshotConfigError({
			code: "bad-storage-url",
			source: "sdk",
			field: "snapshots.storage",
			summary: "Unsupported snapshot storage URL",
			hint: "Use an az://, abfss://, https://<acct>.blob.core.windows.net/..., s3://, gs://, or file:// URL.",
		});
	}

	let store: SnapshotObjectStore = rawStore;

	if (encryptionKey !== undefined) {
		store = new EncryptedSnapshotObjectStore(
			store,
			encryptionKey,
			options.cacheDir,
			options.encryptionKeyNames === undefined ? undefined : keySetting(options).field,
			ownKeySetting(options, true),
		);
	} else {
		const own = ownKeySetting(options, false);
		// A store without a key reads what client-side encryption wrote as bytes; its readers refuse them, naming this.
		if (own !== undefined) Object.defineProperty(store, "ownKeySetting", { value: own, enumerable: true });
	}

	if (options.cacheDir !== undefined && options.cacheDir.trim() !== "") {
		store = new CachedSnapshotObjectStore(store, {
			cacheDir: options.cacheDir,
			cacheMaxBytes: options.cacheMaxBytes ?? DEFAULT_SNAPSHOT_CACHE_MAX_BYTES,
			writeThrough: options.cacheWriteThrough ?? true,
		});
	}

	return store;
}
