import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	resolveSnapshotStorageConfig,
	toOpenSnapshotBaseStoreOptions,
	toOpenSnapshotObjectStoreOptions,
} from "../../packages/coding-agent/src/core/snapshot-storage/config.js";
import { SnapshotConfigError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import { manifestObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import { baseMetadataObjectKey } from "../../packages/coding-agent/src/core/snapshots/types.js";

/** The two keys a host passes in files: the storage key, and the base store's own. */
describe("a host's storage key and base store key, each from its own file", () => {
	let tempDir: string;
	let storageKeyFile: string;
	let baseKeyFile: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-two-keys-"));
		storageKeyFile = join(tempDir, "storage.key");
		baseKeyFile = join(tempDir, "base.key");
		await writeFile(storageKeyFile, Buffer.from(randomBytes(32)).toString("base64"), { mode: 0o600 });
		await writeFile(baseKeyFile, Buffer.from(randomBytes(32)).toString("base64"), { mode: 0o600 });
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	const storage = () => pathToFileURL(join(tempDir, "storage")).toString();
	const baseStorage = () => pathToFileURL(join(tempDir, "bases")).toString();

	it("keeps the base store on the storage key when no base key is given, as before", () => {
		const config = resolveSnapshotStorageConfig({
			cli: {
				storage: storage(),
				baseStorage: baseStorage(),
				encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
			},
			env: {},
		});
		assert.deepEqual(toOpenSnapshotBaseStoreOptions(config)?.encryption, {
			mode: "aes-256-gcm",
			keyFile: storageKeyFile,
		});
	});

	it("opens the base store with its own key and the storage with the storage key", async () => {
		const config = resolveSnapshotStorageConfig({
			cli: {
				storage: storage(),
				baseStorage: baseStorage(),
				encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
				baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
			},
			env: {},
		});
		assert.deepEqual(toOpenSnapshotObjectStoreOptions(config).encryption, {
			mode: "aes-256-gcm",
			keyFile: storageKeyFile,
		});
		assert.deepEqual(toOpenSnapshotBaseStoreOptions(config)?.encryption, {
			mode: "aes-256-gcm",
			keyFile: baseKeyFile,
		});

		// A restore reads both at once: the base's record from the base store, the generation's manifest from the storage.
		const chains = await openSnapshotObjectStore({
			...toOpenSnapshotObjectStoreOptions(config),
			cacheMaxBytes: 0,
		});
		const bases = await openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(config)!, cacheMaxBytes: 0 });
		try {
			const record = new TextEncoder().encode('{"a":"base record"}');
			const manifest = new TextEncoder().encode('{"a":"manifest"}');
			const baseKey = baseMetadataObjectKey(`base-${"a".repeat(32)}`);
			await bases.putIfAbsent(baseKey, record, { sha256: sha256Bytes(record), size: record.byteLength });
			await chains.putIfAbsent(manifestObjectKey("snap-x"), manifest, {
				sha256: sha256Bytes(manifest),
				size: manifest.byteLength,
			});
			assert.deepEqual(await bases.get(baseKey), record);
			assert.deepEqual(await chains.get(manifestObjectKey("snap-x")), manifest);
		} finally {
			await chains.close();
			await bases.close();
		}
		// Each was written under its own key: the base store, opened with the storage key, can't read it.
		const crossed = await openSnapshotObjectStore({
			...toOpenSnapshotBaseStoreOptions(config)!,
			encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
			cacheMaxBytes: 0,
		});
		try {
			await assert.rejects(() => crossed.get(baseMetadataObjectKey(`base-${"a".repeat(32)}`)));
		} finally {
			await crossed.close();
		}
	});

	it.skipIf(process.platform === "win32")(
		"reads the base key file with the same checks as any key file: a file others can read is refused",
		async () => {
			await chmod(baseKeyFile, 0o644);
			const config = resolveSnapshotStorageConfig({
				cli: {
					storage: storage(),
					baseStorage: baseStorage(),
					encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
					baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
				},
				env: {},
			});
			await assert.rejects(
				() => openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(config)!, cacheMaxBytes: 0 }),
				(error: unknown) =>
					error instanceof SnapshotConfigError &&
					error.code === "invalid-setting" &&
					error.field === "--base-encryption-key-file" &&
					/chmod 600/u.test(error.message) &&
					!error.message.includes("snapshots.encryption.keyFile"),
			);
			// From the SDK, the refusal names the SDK option.
			const sdk = resolveSnapshotStorageConfig({
				sdk: {
					storage: storage(),
					baseStorage: baseStorage(),
					baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
				},
				env: {},
			});
			await assert.rejects(
				() => openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(sdk)!, cacheMaxBytes: 0 }),
				(error: unknown) => error instanceof SnapshotConfigError && error.field === "baseEncryption.keyFile",
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"names where a refused key file came from, its layer and its flag or SDK option, for either store",
		async () => {
			await chmod(storageKeyFile, 0o644);
			await chmod(baseKeyFile, 0o644);
			const refusal = async (config: ReturnType<typeof resolveSnapshotStorageConfig>, base: boolean) => {
				const options = base ? toOpenSnapshotBaseStoreOptions(config)! : toOpenSnapshotObjectStoreOptions(config);
				const error = await openSnapshotObjectStore({ ...options, cacheMaxBytes: 0 }).then(
					() => undefined,
					(caught: unknown) => caught,
				);
				assert.ok(error instanceof SnapshotConfigError, String(error));
				return { source: error.source, field: error.field };
			};
			const keys = (layer: "cli" | "sdk") =>
				resolveSnapshotStorageConfig({
					[layer]: {
						storage: storage(),
						baseStorage: baseStorage(),
						encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
						baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
					},
					env: {},
				});
			assert.deepEqual(await refusal(keys("cli"), false), { source: "cli", field: "--encryption-key-file" });
			assert.deepEqual(await refusal(keys("cli"), true), { source: "cli", field: "--base-encryption-key-file" });
			assert.deepEqual(await refusal(keys("sdk"), false), { source: "sdk", field: "encryption.keyFile" });
			assert.deepEqual(await refusal(keys("sdk"), true), { source: "sdk", field: "baseEncryption.keyFile" });
		},
	);

	it("refuses an SDK base key of null as it refuses encryption: null, naming baseEncryption", () => {
		assert.throws(
			() =>
				resolveSnapshotStorageConfig({
					sdk: {
						storage: storage(),
						baseStorage: baseStorage(),
						baseEncryption: null as unknown as undefined,
					},
					env: {},
				}),
			(error: unknown) =>
				error instanceof SnapshotConfigError &&
				error.code === "invalid-setting" &&
				error.source === "sdk" &&
				error.field === "baseEncryption" &&
				/leave the base key out/u.test(error.message),
		);
	});

	it("refuses a base key with no base store to use it on", () => {
		assert.throws(
			() =>
				resolveSnapshotStorageConfig({
					cli: {
						storage: storage(),
						encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
						baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
					},
					env: {},
				}),
			(error: unknown) =>
				error instanceof SnapshotConfigError &&
				error.code === "invalid-setting" &&
				/--base-encryption-key-file/u.test(error.message) &&
				/--base-storage/u.test(error.message),
		);
	});

	it("refuses an SDK key file next to a key in ATOMIC_SNAPSHOTS_ENCRYPTION_KEY, which the environment would win against its rank", () => {
		const env = { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: Buffer.from(randomBytes(32)).toString("base64") };
		assert.throws(
			() =>
				resolveSnapshotStorageConfig({
					sdk: { storage: storage(), encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile } },
					env,
				}),
			(error: unknown) =>
				error instanceof SnapshotConfigError &&
				error.code === "invalid-setting" &&
				error.field === "encryption.keyFile" &&
				error.message.includes("ATOMIC_SNAPSHOTS_ENCRYPTION_KEY") &&
				/one way only/u.test(error.message),
		);
		// An SDK base key without a base store names the SDK option, not a setting.
		assert.throws(
			() =>
				resolveSnapshotStorageConfig({
					sdk: { storage: storage(), baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile } },
					env: {},
				}),
			(error: unknown) => error instanceof SnapshotConfigError && error.field === "baseEncryption",
		);
	});

	it("refuses either key file next to a key in ATOMIC_SNAPSHOTS_ENCRYPTION_KEY, naming both and saying to use one", () => {
		const env = { ATOMIC_SNAPSHOTS_ENCRYPTION_KEY: Buffer.from(randomBytes(32)).toString("base64") };
		for (const [flag, cli] of [
			["--encryption-key-file", { encryption: { mode: "aes-256-gcm" as const, keyFile: storageKeyFile } }],
			[
				"--base-encryption-key-file",
				{ baseStorage: baseStorage(), baseEncryption: { mode: "aes-256-gcm" as const, keyFile: baseKeyFile } },
			],
		] as const) {
			assert.throws(
				() => resolveSnapshotStorageConfig({ cli: { storage: storage(), ...cli }, env }),
				(error: unknown) =>
					error instanceof SnapshotConfigError &&
					error.code === "invalid-setting" &&
					error.message.includes(flag) &&
					error.message.includes("ATOMIC_SNAPSHOTS_ENCRYPTION_KEY") &&
					/one way|only one|not both/u.test(error.message),
				flag,
			);
		}
	});
});
