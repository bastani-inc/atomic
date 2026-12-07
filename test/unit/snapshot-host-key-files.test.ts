import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	resolveSnapshotStorageConfig,
	toOpenSnapshotBaseStoreOptions,
	toOpenSnapshotObjectStoreOptions,
} from "../../packages/coding-agent/src/core/snapshot-storage/config.js";
import {
	SnapshotConfigError,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import { dataObjectKey, manifestObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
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
		// A base store with its own key opens only in a folder that exists, as a host makes it.
		await mkdir(join(tempDir, "storage"), { mode: 0o700 });
		await mkdir(join(tempDir, "bases"), { mode: 0o700 });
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

	it("refuses a base key for a base store that is the storage itself, however its URL is spelled", () => {
		const refusal = (layer: "cli" | "sdk", main: string, base: string) => {
			try {
				resolveSnapshotStorageConfig({
					[layer]: {
						storage: main,
						baseStorage: base,
						encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
						baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
					},
					env: {},
				});
			} catch (error) {
				return error;
			}
			return undefined;
		};
		for (const [main, base] of [
			[storage(), `${storage()}/`],
			["az://account/container/snapshots", "https://account.blob.core.windows.net/container/snapshots/"],
			["az://account/container/snapshots", "abfss://container@account.dfs.core.windows.net/snapshots"],
		] as const) {
			const error = refusal("cli", main, base);
			assert.ok(error instanceof SnapshotConfigError, `${main} ${base}: ${String(error)}`);
			assert.equal(error.code, "invalid-setting");
			assert.equal(error.field, "--base-encryption-key-file");
			assert.match(error.message, /same store/u);
			assert.match(error.message, /--base-storage/u);
		}
		const sdk = refusal("sdk", storage(), `${storage()}/`);
		assert.ok(sdk instanceof SnapshotConfigError && sdk.field === "baseEncryption", String(sdk));
		// Another store, or another prefix of the same container, is another store.
		assert.equal(refusal("cli", storage(), baseStorage()), undefined);
		assert.equal(refusal("cli", "az://account/container/snapshots", "az://account/container/bases"), undefined);
		// Without a base key the same store keeps the storage key, as before.
		const unkeyed = resolveSnapshotStorageConfig({
			cli: {
				storage: storage(),
				baseStorage: `${storage()}/`,
				encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
			},
			env: {},
		});
		assert.deepEqual(toOpenSnapshotBaseStoreOptions(unkeyed)?.encryption, {
			mode: "aes-256-gcm",
			keyFile: storageKeyFile,
		});
	});

	it("opens a base store with its own key in a local folder only once that folder is sure to be another than the storage's", async () => {
		const open = (base: string) => {
			const config = resolveSnapshotStorageConfig({
				cli: {
					storage: storage(),
					baseStorage: base,
					encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
					baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
				},
				env: {},
			});
			return openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(config)!, cacheMaxBytes: 0 });
		};
		const refused = (pattern: RegExp) => (error: unknown) =>
			error instanceof SnapshotConfigError &&
			error.code === "invalid-setting" &&
			error.field === "--base-encryption-key-file" &&
			pattern.test(error.message);
		// The storage's folder through a link, or under a linked folder: its own URL, the same folder.
		await symlink(join(tempDir, "storage"), join(tempDir, "alias"), "junction");
		await symlink(tempDir, join(tempDir, "parent"), "junction");
		for (const alias of [join(tempDir, "alias"), join(tempDir, "parent", "storage")]) {
			await assert.rejects(() => open(pathToFileURL(alias).toString()), refused(/same folder/u), alias);
		}
		// A folder that isn't there yet can't be told apart from the storage's: refused, saying how to make it.
		const missing = join(tempDir, "missing");
		await assert.rejects(
			() => open(pathToFileURL(missing).toString()),
			(error: unknown) =>
				refused(/isn't there/u)(error) &&
				(error as Error).message.includes(missing) &&
				/Create/u.test((error as Error).message),
		);
		// Another folder that is there opens.
		const bases = await open(baseStorage());
		await bases.close();
	});

	it("holds each store to the folder it opened, so a folder swapped for the other's after both opened gets no write", async () => {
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
		const files = async (folder: string) =>
			(await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
		const record = new TextEncoder().encode('{"a":"base record"}');
		const write = (store: Awaited<ReturnType<typeof openSnapshotObjectStore>>) =>
			store.putIfAbsent(baseMetadataObjectKey(`base-${"b".repeat(32)}`), record, {
				sha256: sha256Bytes(record),
				size: record.byteLength,
			});
		// The base store's folder is replaced by a link to the storage's after both opened: its first write is refused.
		const config = keys("cli");
		const chains = await openSnapshotObjectStore({ ...toOpenSnapshotObjectStoreOptions(config), cacheMaxBytes: 0 });
		const bases = await openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(config)!, cacheMaxBytes: 0 });
		try {
			await rename(join(tempDir, "bases"), join(tempDir, "bases-before"));
			await symlink(join(tempDir, "storage"), join(tempDir, "bases"), "junction");
			await assert.rejects(() => write(bases));
			assert.deepEqual(await files(join(tempDir, "storage")), []);
			assert.deepEqual(await files(join(tempDir, "bases-before")), []);
		} finally {
			await chains.close();
			await bases.close();
		}
		// The storage's folder turned into the base store's open folder before the storage opens: it doesn't open
		// under its key in that folder.
		await rm(join(tempDir, "bases"));
		await rename(join(tempDir, "bases-before"), join(tempDir, "bases"));
		const again = keys("sdk");
		const held = await openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(again)!, cacheMaxBytes: 0 });
		try {
			await rename(join(tempDir, "storage"), join(tempDir, "storage-before"));
			await symlink(join(tempDir, "bases"), join(tempDir, "storage"), "junction");
			await assert.rejects(
				async () => {
					const opened = await openSnapshotObjectStore({
						...toOpenSnapshotObjectStoreOptions(again),
						cacheMaxBytes: 0,
					});
					try {
						await write(opened);
					} finally {
						await opened.close();
					}
				},
				(error: unknown) =>
					error instanceof SnapshotConfigError &&
					error.code === "invalid-setting" &&
					/another key/u.test(error.message),
			);
			assert.deepEqual(await files(join(tempDir, "bases")), []);
		} finally {
			await held.close();
		}
	});

	it("never overwrites an object another key wrote, in the storage or the base store, and that key still reads it", async () => {
		const otherKeyFile = join(tempDir, "other.key");
		await writeFile(otherKeyFile, Buffer.from(randomBytes(32)).toString("base64"), { mode: 0o600 });
		const chunk = new TextEncoder().encode("a chunk written under the first key");
		const sha256 = sha256Bytes(chunk);
		const key = dataObjectKey(sha256);
		const open = (base: boolean, keyFile: string) => {
			const config = resolveSnapshotStorageConfig({
				cli: {
					storage: storage(),
					baseStorage: baseStorage(),
					encryption: { mode: "aes-256-gcm", keyFile: base ? storageKeyFile : keyFile },
					baseEncryption: { mode: "aes-256-gcm", keyFile: base ? keyFile : baseKeyFile },
				},
				env: {},
			});
			const options = base ? toOpenSnapshotBaseStoreOptions(config)! : toOpenSnapshotObjectStoreOptions(config);
			return openSnapshotObjectStore({ ...options, cacheMaxBytes: 0 });
		};
		for (const [base, first] of [
			[false, storageKeyFile],
			[true, baseKeyFile],
		] as const) {
			const folder = join(tempDir, base ? "bases" : "storage");
			const writer = await open(base, first);
			await writer.putIfAbsent(key, chunk, { sha256, size: chunk.byteLength });
			const written = join(folder, ...writer.storedObjectKey!(key).split("/"));
			await writer.close();
			const firstCopy = await readFile(written);
			// Opened again on the same folder under another key: the same chunk has another name there, so that key's
			// write stores its own object, and the first key's object is left as it is.
			const other = await open(base, otherKeyFile);
			try {
				assert.notEqual(other.storedObjectKey!(key), writer.storedObjectKey!(key));
				const stored = await other.putIfAbsent(key, chunk, { sha256, size: chunk.byteLength });
				assert.equal(stored.created, true, base ? "base store" : "storage");
				// The first key's object put under the other key's name: refused, naming the setting, and left as it is.
				const atOther = join(folder, ...other.storedObjectKey!(key).split("/"));
				await copyFile(written, atOther);
				await assert.rejects(
					() => other.putIfAbsent(key, chunk, { sha256, size: chunk.byteLength }),
					(error: unknown) =>
						error instanceof SnapshotStoreError &&
						error.code === "invalid-setting" &&
						error.message.includes(
							`pass its path as ${base ? "--base-encryption-key-file" : "--encryption-key-file"}`,
						),
					base ? "base store" : "storage",
				);
				assert.deepEqual(await readFile(atOther), firstCopy);
			} finally {
				await other.close();
			}
			assert.deepEqual(await readFile(written), firstCopy);
			const reader = await open(base, first);
			try {
				assert.deepEqual(await reader.get(key, { expectedSha256: sha256 }), chunk);
			} finally {
				await reader.close();
			}
		}
	});

	it("names the setting that supplied the key when a write finds an object that key can't read", async () => {
		const chunk = new TextEncoder().encode("a chunk written under a key from a file");
		const sha256 = sha256Bytes(chunk);
		const key = dataObjectKey(sha256);
		const fileKeyed = resolveSnapshotStorageConfig({
			cli: {
				storage: storage(),
				baseStorage: baseStorage(),
				encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
				baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
			},
			env: {},
		});
		const writer = await openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(fileKeyed)!, cacheMaxBytes: 0 });
		await writer.putIfAbsent(key, chunk, { sha256, size: chunk.byteLength });
		const written = join(tempDir, "bases", ...writer.storedObjectKey!(key).split("/"));
		await writer.close();
		// The base store opened again with its key given as bytes, from the SDK.
		const bytesKeyed = resolveSnapshotStorageConfig({
			sdk: {
				storage: storage(),
				baseStorage: baseStorage(),
				encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
				baseEncryption: { mode: "aes-256-gcm", key: new Uint8Array(randomBytes(32)) },
			},
			env: {},
		});
		const reader = await openSnapshotObjectStore({
			...toOpenSnapshotBaseStoreOptions(bytesKeyed)!,
			cacheMaxBytes: 0,
		});
		try {
			// The file key's object under the name the bytes key gives the chunk.
			const atReader = join(tempDir, "bases", ...reader.storedObjectKey!(key).split("/"));
			await mkdir(join(atReader, ".."), { recursive: true });
			await copyFile(written, atReader);
			await assert.rejects(
				() => reader.putIfAbsent(key, chunk, { sha256, size: chunk.byteLength }),
				(error: unknown) =>
					error instanceof SnapshotStoreError &&
					error.code === "invalid-setting" &&
					/Set baseEncryption\.key to the key it was written with/u.test(error.message) &&
					!error.message.includes("keyFile"),
			);
		} finally {
			await reader.close();
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"says which folder a store under a key can't open, and how to fix it, when it isn't allowed",
		async () => {
			const locked = join(tempDir, "locked");
			await mkdir(locked, { mode: 0o500 });
			try {
				await assert.rejects(
					() =>
						openSnapshotObjectStore({
							url: pathToFileURL(join(locked, "storage")).toString(),
							encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
							cacheMaxBytes: 0,
							env: {},
						}),
					(error: unknown) =>
						error instanceof SnapshotStoreError &&
						error.code === "access-denied" &&
						error.message.includes(join(locked, "storage")),
				);
			} finally {
				await chmod(locked, 0o700);
			}
		},
	);

	it("keeps writing into the folder a store opened when a link in its path is pointed elsewhere", async () => {
		await mkdir(join(tempDir, "bases-first"), { mode: 0o700 });
		await mkdir(join(tempDir, "bases-second"), { mode: 0o700 });
		await symlink(join(tempDir, "bases-first"), join(tempDir, "bases-link"), "junction");
		const config = resolveSnapshotStorageConfig({
			cli: {
				storage: storage(),
				baseStorage: pathToFileURL(join(tempDir, "bases-link")).toString(),
				encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
				baseEncryption: { mode: "aes-256-gcm", keyFile: baseKeyFile },
			},
			env: {},
		});
		const bases = await openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(config)!, cacheMaxBytes: 0 });
		try {
			await rm(join(tempDir, "bases-link"));
			await symlink(join(tempDir, "bases-second"), join(tempDir, "bases-link"), "junction");
			const record = new TextEncoder().encode('{"a":"base record"}');
			await bases.putIfAbsent(baseMetadataObjectKey(`base-${"c".repeat(32)}`), record, {
				sha256: sha256Bytes(record),
				size: record.byteLength,
			});
		} finally {
			await bases.close();
		}
		const files = async (folder: string) =>
			(await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).length;
		assert.ok((await files(join(tempDir, "bases-first"))) > 0);
		assert.equal(await files(join(tempDir, "bases-second")), 0);
	});

	it("names the base key's bytes, not a key file, when they were given as bytes", async () => {
		await symlink(join(tempDir, "storage"), join(tempDir, "alias"), "junction");
		const config = resolveSnapshotStorageConfig({
			sdk: {
				storage: storage(),
				baseStorage: pathToFileURL(join(tempDir, "alias")).toString(),
				encryption: { mode: "aes-256-gcm", keyFile: storageKeyFile },
				baseEncryption: { mode: "aes-256-gcm", key: new Uint8Array(randomBytes(32)) },
			},
			env: {},
		});
		await assert.rejects(
			() => openSnapshotObjectStore({ ...toOpenSnapshotBaseStoreOptions(config)!, cacheMaxBytes: 0 }),
			(error: unknown) =>
				error instanceof SnapshotConfigError &&
				error.field === "baseEncryption.key" &&
				!error.message.includes("keyFile"),
		);
	});

	it("tells a host whose key file holds no key to pass the path of a file holding the storage's key, never the key", async () => {
		await writeFile(baseKeyFile, "not a key", { mode: 0o600 });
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
				error.field === "--base-encryption-key-file" &&
				/file's path as --base-encryption-key-file/u.test(error.message) &&
				!/pass it as/u.test(error.message) &&
				!/^Generate/mu.test(error.hint ?? ""),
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
