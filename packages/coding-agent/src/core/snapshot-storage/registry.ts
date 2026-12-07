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
import { objectStored } from "./stream-utils.js";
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
			...(options.existingRootOnly === true ? { existingRootOnly: true } : {}),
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
		if (own !== undefined) store = new KeylessBaseStore(store, own);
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

/**
 * A separate base store opened without a key, for this open only: it names `ownKeySetting`, the setting that gives the
 * base store its own key, so a reader of what client-side encryption wrote refuses it naming that setting. Everything
 * else goes to the store it wraps, which is never changed: a provider may hand out one frozen store for every open.
 */
class KeylessBaseStore implements SnapshotObjectStore {
	readonly storageType: SnapshotObjectStore["storageType"];
	readonly url: string;
	readonly cacheNamespace?: string;
	readonly usesHostCredential?: boolean;
	readonly dataObjectPrefix?: string;
	readonly storedObjectKey?: (key: string) => string;
	readonly putConditional?: SnapshotObjectStore["putConditional"];
	readonly writeProbe?: SnapshotObjectStore["writeProbe"];
	private readonly inner: SnapshotObjectStore;
	readonly ownKeySetting: string;

	constructor(inner: SnapshotObjectStore, ownKeySetting: string) {
		this.inner = inner;
		this.ownKeySetting = ownKeySetting;
		this.storageType = inner.storageType;
		this.url = inner.url;
		this.cacheNamespace = inner.cacheNamespace;
		this.usesHostCredential = inner.usesHostCredential;
		this.dataObjectPrefix = inner.dataObjectPrefix;
		const { storedObjectKey, putConditional, writeProbe } = inner;
		if (typeof storedObjectKey === "function") this.storedObjectKey = (key) => storedObjectKey.call(inner, key);
		if (typeof putConditional === "function") {
			this.putConditional = (key, source, options) => putConditional.call(inner, key, source, options);
		}
		if (typeof writeProbe === "function")
			this.writeProbe = (payload, signal) => writeProbe.call(inner, payload, signal);
	}

	putIfAbsent(...args: Parameters<SnapshotObjectStore["putIfAbsent"]>) {
		return this.inner.putIfAbsent(...args);
	}

	head(...args: Parameters<SnapshotObjectStore["head"]>) {
		return this.inner.head(...args);
	}

	exists(key: string, options?: { readonly signal?: AbortSignal }) {
		return objectStored(this.inner, key, options);
	}

	get(...args: Parameters<SnapshotObjectStore["get"]>) {
		return this.inner.get(...args);
	}

	getToFile(...args: Parameters<SnapshotObjectStore["getToFile"]>) {
		return this.inner.getToFile(...args);
	}

	listPage(...args: Parameters<SnapshotObjectStore["listPage"]>) {
		return this.inner.listPage(...args);
	}

	list(...args: Parameters<SnapshotObjectStore["list"]>) {
		return this.inner.list(...args);
	}

	deleteMany(...args: Parameters<SnapshotObjectStore["deleteMany"]>) {
		return this.inner.deleteMany(...args);
	}

	touch(...args: Parameters<SnapshotObjectStore["touch"]>) {
		return this.inner.touch(...args);
	}

	getHead(...args: Parameters<SnapshotObjectStore["getHead"]>) {
		return this.inner.getHead(...args);
	}

	compareAndSwapHead(...args: Parameters<SnapshotObjectStore["compareAndSwapHead"]>) {
		return this.inner.compareAndSwapHead(...args);
	}

	close() {
		return this.inner.close();
	}
}
