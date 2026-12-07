import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { CachedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/cache.js";
import {
	EncryptedSnapshotObjectStore,
	hkdfSha256,
} from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import {
	collectSnapshotStoreGarbage,
	publishSnapshot,
} from "../../packages/coding-agent/src/core/snapshot-storage/gc.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import { dataObjectKey, manifestObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import { verifySnapshotManifests } from "../../packages/coding-agent/src/core/snapshot-storage/verify.js";
import { loadBaseRefFromStore } from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import { loadImageManifestV3 } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import { baseMetadataObjectKey, SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

async function filesUnder(root: string): Promise<string[]> {
	const out: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) await walk(path);
			else out.push(relative(root, path).split(sep).join("/"));
		}
	};
	await walk(root);
	return out.sort();
}

function bytes(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

describe("client-side encrypted snapshot storage names objects without revealing their content", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-keyed-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("derives keys with HKDF-SHA256 as RFC 5869 defines it", () => {
		// RFC 5869 appendix A.3: SHA-256, 22 bytes of 0x0b, no salt, no info, 42 bytes.
		const okm = hkdfSha256(new Uint8Array(22).fill(0x0b), "", 42);
		assert.equal(
			Buffer.from(okm).toString("hex"),
			"8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
		);
	});

	it("stores a data object under a name that doesn't contain its SHA-256, and reads it back by its usual key", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(1));
		const payload = bytes("memory page of a guest that holds a launch token");
		const sha = sha256Bytes(payload);

		await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });

		const stored = (await filesUnder(root)).filter((name) => name.startsWith("data/"));
		assert.equal(stored.length, 1);
		assert.match(stored[0]!, /^data\/keyed\/[0-9a-f]{2}\/[0-9a-f]{64}$/u);
		assert.equal(stored[0]!.includes(sha), false);
		assert.deepEqual(await store.get(dataObjectKey(sha)), payload);
		assert.ok(await store.head(dataObjectKey(sha)));
		assert.equal(await store.touch(dataObjectKey(sha)), true);
	});

	it("gives the same content the same name under one key and different names under two keys", async () => {
		const payload = bytes("the same chunk saved by two documents");
		const sha = sha256Bytes(payload);
		const save = async (folder: string, fill: number) => {
			const root = join(tempDir, folder);
			const store = new EncryptedSnapshotObjectStore(
				new LocalSnapshotObjectStore(root),
				new Uint8Array(32).fill(fill),
			);
			const first = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
			const again = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
			assert.equal(first.created, true);
			assert.equal(again.created, false);
			return (await filesUnder(root)).filter((name) => name.startsWith("data/"));
		};

		const one = await save("one", 2);
		const two = await save("two", 3);
		assert.equal(one.length, 1);
		assert.equal(two.length, 1);
		assert.notEqual(one[0], two[0]);
	});

	it("refuses an object another key wrote, naming both keys' fingerprints", async () => {
		const root = join(tempDir, "store");
		const writer = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(4));
		const manifest = bytes(JSON.stringify({ version: 2, files: [] }));
		await writer.putIfAbsent(manifestObjectKey("snap-a"), manifest, {
			sha256: sha256Bytes(manifest),
			size: manifest.byteLength,
		});

		const reader = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(5));
		await assert.rejects(
			() => reader.get(manifestObjectKey("snap-a")),
			(error: unknown) =>
				error instanceof SnapshotStoreError &&
				error.code === "invalid-setting" &&
				error.message.includes(writer.keyFingerprint) &&
				error.message.includes(reader.keyFingerprint) &&
				writer.keyFingerprint !== reader.keyFingerprint,
		);
	});

	it("refuses an object moved under another object's name", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(6));
		const first = bytes("first chunk");
		const second = bytes("second chunk");
		for (const payload of [first, second]) {
			const sha = sha256Bytes(payload);
			await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		}
		const [a, b] = (await filesUnder(root)).filter((name) => name.startsWith("data/"));
		await writeFile(join(root, b!), await readFile(join(root, a!)));

		const results = await Promise.allSettled([
			store.get(dataObjectKey(sha256Bytes(first))),
			store.get(dataObjectKey(sha256Bytes(second))),
		]);
		const refused = results.filter(
			(result) =>
				result.status === "rejected" &&
				result.reason instanceof SnapshotStoreError &&
				result.reason.code === "corrupt",
		);
		assert.equal(refused.length, 1);
	});

	it("refuses a store written before object names were keyed, saying to create a new one", async () => {
		const root = join(tempDir, "store");
		const oldEnvelope = new Uint8Array([
			...bytes("ATENC1\0\0"),
			...randomBytes(12),
			...randomBytes(16),
			...randomBytes(40),
		]);
		const path = join(root, manifestObjectKey("snap-old"));
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, oldEnvelope);

		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(7));
		await assert.rejects(
			() => store.get(manifestObjectKey("snap-old")),
			(error: unknown) =>
				error instanceof SnapshotStoreError &&
				error.code === "invalid-setting" &&
				/earlier version of Atomic/u.test(error.message) &&
				/new, empty snapshots\.storage location/u.test(error.hint),
		);
	});

	it("collects an unreferenced encrypted data object and keeps the ones a manifest names", async () => {
		const root = join(tempDir, "store");
		const store = new CachedSnapshotObjectStore(
			new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(8)),
			{ cacheDir: join(tempDir, "cache") },
		);
		const live = bytes("a chunk a saved snapshot uses");
		const orphan = bytes("a chunk nothing uses");
		await publishSnapshot(store, {
			snapshotId: "snap-live",
			blobs: [{ sha256: sha256Bytes(live), size: live.byteLength, source: live }],
			manifestBytes: bytes(JSON.stringify({ version: 2, files: [{ path: "a", blobSha256: sha256Bytes(live) }] })),
			graceSeconds: 3600,
		});
		await store.putIfAbsent(dataObjectKey(sha256Bytes(orphan)), orphan, {
			sha256: sha256Bytes(orphan),
			size: orphan.byteLength,
		});
		assert.equal((await filesUnder(root)).filter((name) => name.startsWith("data/")).length, 2);

		const result = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });

		assert.equal(result.status, "collected");
		assert.equal(result.deleted.length, 1);
		assert.match(result.deleted[0]!, /^data\/keyed\//u);
		assert.deepEqual(await store.get(dataObjectKey(sha256Bytes(live))), live);
		assert.equal(await store.head(dataObjectKey(sha256Bytes(orphan))), undefined);
	});

	it("refuses reading or writing a data object by its stored name, and lets collection list, stat and delete it", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(9));
		const payload = bytes("a chunk");
		const sha = sha256Bytes(payload);
		await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		const stored = store.storedObjectKey(dataObjectKey(sha));
		const refused = (error: unknown) => error instanceof SnapshotStoreError && error.code === "invalid-key";
		await assert.rejects(
			() => store.putIfAbsent(stored, bytes("plaintext"), { sha256: sha256Bytes(bytes("plaintext")), size: 9 }),
			refused,
		);
		await assert.rejects(() => store.get(stored), refused);
		await assert.rejects(() => store.getToFile(stored, join(tempDir, "out.bin")), refused);
		await assert.rejects(() => store.touch(stored), refused);
		assert.ok(await store.head(stored));
		const deleted = await store.deleteMany([stored]);
		assert.deepEqual(deleted.deleted, [stored]);
		assert.equal(await store.head(dataObjectKey(sha)), undefined);
	});

	it("names the setting to change when a manifest is read without its key, or with another key, never damage", async () => {
		const root = join(tempDir, "store");
		const writer = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(10));
		const manifest = bytes(JSON.stringify({ version: 3 }));
		const sha = sha256Bytes(manifest);
		await writer.putIfAbsent(manifestObjectKey("snap-x"), manifest, { sha256: sha, size: manifest.byteLength });
		const isSetting = (fingerprints: readonly string[]) => (error: unknown) =>
			error instanceof SnapshotError &&
			error.code === "invalid-setting" &&
			fingerprints.every((fingerprint) => error.message.includes(fingerprint)) &&
			!error.message.includes("new chain");
		await assert.rejects(
			() => loadImageManifestV3(new LocalSnapshotObjectStore(root), "snap-x", sha),
			isSetting([writer.keyFingerprint]),
		);
		const other = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(11));
		await assert.rejects(
			() => loadImageManifestV3(other, "snap-x", sha),
			isSetting([writer.keyFingerprint, other.keyFingerprint]),
		);
	});

	it("names the setting to change when a base record is read without its key, or with another key, never damage", async () => {
		const root = join(tempDir, "store");
		const writer = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(16));
		const baseId = `base-${"a".repeat(32)}`;
		const record = bytes(JSON.stringify({ version: 1, baseId }));
		await writer.putIfAbsent(baseMetadataObjectKey(baseId), record, {
			sha256: sha256Bytes(record),
			size: record.byteLength,
		});
		const other = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(17));
		for (const [reader, fingerprints] of [
			[new LocalSnapshotObjectStore(root), [writer.keyFingerprint]],
			[other, [writer.keyFingerprint, other.keyFingerprint]],
		] as const) {
			const error = await loadBaseRefFromStore(reader, baseId).then(
				() => undefined,
				(caught: unknown) => caught as { code?: string; message: string },
			);
			assert.equal(error?.code, "invalid-setting");
			for (const fingerprint of fingerprints) assert.match(error!.message, new RegExp(fingerprint, "u"));
			assert.match(error!.message, /ATOMIC_SNAPSHOTS_ENCRYPTION_KEY/u);
			assert.doesNotMatch(error!.message, /new chain|damaged|not valid JSON/u);
		}
	});

	it("stops collection and verification on the key setting, deleting nothing, when storage is read without its key or with another", async () => {
		const root = join(tempDir, "store");
		const writer = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(18));
		const live = bytes("a chunk a saved snapshot uses");
		await publishSnapshot(writer, {
			snapshotId: "snap-live",
			blobs: [{ sha256: sha256Bytes(live), size: live.byteLength, source: live }],
			manifestBytes: bytes(JSON.stringify({ version: 2, files: [{ path: "a", blobSha256: sha256Bytes(live) }] })),
			graceSeconds: 3600,
		});
		const before = await filesUnder(root);
		const other = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(19));
		const isSetting = (error: unknown) =>
			error instanceof SnapshotStoreError &&
			error.code === "invalid-setting" &&
			error.message.includes(writer.keyFingerprint);
		for (const reader of [new LocalSnapshotObjectStore(root), other]) {
			await assert.rejects(
				() => collectSnapshotStoreGarbage(reader, { graceSeconds: 0, noActiveWriters: true }),
				isSetting,
			);
			await assert.rejects(() => verifySnapshotManifests(reader), isSetting);
		}
		assert.deepEqual(await filesUnder(root), before);
	});

	it("still calls a manifest damaged under the right key damage", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(20));
		const manifest = bytes(JSON.stringify({ version: 3 }));
		const sha = sha256Bytes(manifest);
		await store.putIfAbsent(manifestObjectKey("snap-x"), manifest, { sha256: sha, size: manifest.byteLength });
		const path = join(root, "manifests", "snap-x.json");
		const stored = await readFile(path);
		stored[stored.byteLength - 1] ^= 0xff;
		await writeFile(path, stored);
		await assert.rejects(
			() => loadImageManifestV3(store, "snap-x", sha),
			(error: unknown) =>
				error instanceof SnapshotError &&
				error.code === "corrupt" &&
				/does not match the checksum/u.test(error.message),
		);
	});

	it("names a damaged local file by the folder the store reads, in a remove command its shell takes literally", async () => {
		// A folder a URL would read differently (#, %20), with a typographic apostrophe and shell metacharacters.
		const root = join(tempDir, "store #1 %20 it\u2019s $HOME;echo x");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(17));
		const payload = bytes("a chunk in an awkwardly named folder");
		const sha = sha256Bytes(payload);
		await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		const path = join(root, ...store.storedObjectKey(dataObjectKey(sha)).split("/"));
		const damaged = await readFile(path);
		damaged[damaged.byteLength - 1] ^= 0xff;
		await writeFile(path, damaged);
		const refusal = await store
			.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength })
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		assert.ok(refusal instanceof SnapshotStoreError && refusal.message.includes(path), String(refusal));
		const command = /Remove it with `(.+?)`, then run/u.exec(refusal.message)?.[1];
		assert.ok(command !== undefined, refusal.message);
		// The command, pasted into the shell it is for, removes exactly that file.
		const shell =
			process.platform === "win32"
				? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" })
				: spawnSync("sh", ["-c", command], { encoding: "utf8" });
		assert.equal(shell.status, 0, `${shell.stdout}${shell.stderr}`);
		await assert.rejects(readFile(path), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
		const again = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		assert.equal(again.created, true);
	});

	it("names the damaged file in the folder the store bound, not where a link to it points since", async () => {
		const first = join(tempDir, "first");
		const second = join(tempDir, "second");
		const link = join(tempDir, "link");
		await mkdir(first);
		await symlink(first, link, "junction");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(link), new Uint8Array(32).fill(18));
		const payload = bytes("a chunk stored through a link");
		const sha = sha256Bytes(payload);
		await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		const stored = store.storedObjectKey(dataObjectKey(sha)).split("/");
		const inFirst = join(await realpath(first), ...stored);
		const healthy = await readFile(inFirst);
		const damaged = Buffer.from(healthy);
		damaged[damaged.byteLength - 1] ^= 0xff;
		await writeFile(inFirst, damaged);
		// The link now points at another folder holding a healthy copy; the store keeps the folder it bound.
		await mkdir(dirname(join(second, ...stored)), { recursive: true });
		await writeFile(join(second, ...stored), healthy);
		await rm(link);
		await symlink(second, link, "junction");
		await assert.rejects(
			() => store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
			(error: unknown) =>
				error instanceof SnapshotStoreError && error.message.includes(inFirst) && !error.message.includes(second),
		);
		assert.deepEqual(await readFile(join(second, ...stored)), healthy);
	});

	it("refuses, and never overwrites, a data object whose stored copy names another key ID, naming both key IDs", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(12));
		const payload = bytes("a chunk whose header names another key");
		const sha = sha256Bytes(payload);
		await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		const path = join(root, store.storedObjectKey(dataObjectKey(sha)));
		const otherKey = await readFile(path);
		otherKey.fill(0xee, 8, 16);
		await writeFile(path, otherKey);
		await assert.rejects(
			() => store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
			(error: unknown) =>
				error instanceof SnapshotStoreError &&
				error.code === "invalid-setting" &&
				error.message.includes("eeeeeeeeeeeeeeee") &&
				error.message.includes(store.keyFingerprint),
		);
		assert.deepEqual(await readFile(path), otherKey);
	});

	it("leaves a local data object damaged under its own key, naming its file and how to remove it, and one it can't place", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(14));
		const payload = bytes("a chunk damaged under its own key");
		const sha = sha256Bytes(payload);
		await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		const path = join(root, ...store.storedObjectKey(dataObjectKey(sha)).split("/"));
		const good = await readFile(path);
		// Damaged under this key: its header names this key, and its last byte fails authentication.
		const damaged = Buffer.from(good);
		damaged[damaged.byteLength - 1] ^= 0xff;
		await writeFile(path, damaged);
		// Local storage repairs nothing: the save is refused, naming the file and the command that removes it.
		await assert.rejects(
			() => store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
			(error: unknown) =>
				error instanceof SnapshotStoreError &&
				error.code === "corrupt" &&
				error.message.includes(path) &&
				error.message.includes(process.platform === "win32" ? "Remove-Item -LiteralPath" : "rm ") &&
				error.message.includes("atomic snapshots save"),
		);
		assert.deepEqual(await readFile(path), damaged);
		// Once it is removed, the save stores the chunk again.
		await rm(path);
		const again = await store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		assert.equal(again.created, true);
		assert.deepEqual(await store.get(dataObjectKey(sha)), payload);
		// Truncated, or not an envelope at all: no key can be told, so it is left as it is.
		for (const unknown of [good.subarray(0, 20), Buffer.from("not an envelope at all, of any key")]) {
			await writeFile(path, unknown);
			await assert.rejects(
				() => store.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
				(error: unknown) => error instanceof SnapshotStoreError && /doesn't overwrite it/u.test(error.message),
			);
			assert.deepEqual(await readFile(path), Buffer.from(unknown));
		}
	});

	it("leaves an object another key wrote as it is when its folder is opened again under another key, in the storage and a base store", async () => {
		const keyA = new Uint8Array(32).fill(15);
		const keyB = new Uint8Array(32).fill(16);
		const payload = bytes("a chunk written under key A");
		const sha = sha256Bytes(payload);
		for (const folder of ["storage", "bases"]) {
			const root = join(tempDir, folder);
			const first = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), keyA);
			await first.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
			await first.close();
			const fromA = join(root, first.storedObjectKey(dataObjectKey(sha)));
			const writtenByA = await readFile(fromA);
			// Under key B the same chunk has another keyed name: B's write is its own object, and A's stays.
			const second = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), keyB);
			await second.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
			// Key A's ciphertext at key B's name: refused, naming both key IDs, and left as it is.
			const atB = join(root, second.storedObjectKey(dataObjectKey(sha)));
			await writeFile(atB, writtenByA);
			await assert.rejects(
				() => second.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength }),
				(error: unknown) =>
					error instanceof SnapshotStoreError &&
					error.code === "invalid-setting" &&
					error.message.includes(first.keyFingerprint) &&
					error.message.includes(second.keyFingerprint),
				folder,
			);
			assert.deepEqual(await readFile(atB), writtenByA);
			await second.close();
			const again = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), keyA);
			assert.deepEqual(await again.get(dataObjectKey(sha)), payload);
			assert.deepEqual(await readFile(fromA), writtenByA);
			await again.close();
		}
	});

	it("refuses another spelling of a protected namespace, which a store that ignores case would resolve to it", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(13));
		const payload = bytes("plaintext someone tries to slip past the encryption");
		const sha = sha256Bytes(payload);
		const stored = store.storedObjectKey(dataObjectKey(sha));
		const refused = (error: unknown) => error instanceof SnapshotStoreError && error.code === "invalid-key";
		for (const key of [
			stored.toUpperCase().replace(/[0-9A-F]{64}$/u, (name) => name.toLowerCase()),
			`Data/Keyed/${stored.slice("data/keyed/".length)}`,
			`data/SHA256/${sha.slice(0, 2)}/${sha}`,
			"Manifests/snap-x.json",
			"BASES/base-x.json",
		]) {
			await assert.rejects(
				() => store.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength }),
				refused,
			);
			await assert.rejects(() => store.get(key), refused);
			await assert.rejects(() => store.getToFile(key, join(tempDir, "out.bin")), refused);
			await assert.rejects(() => store.touch(key), refused);
			await assert.rejects(() => store.head(key), refused);
		}
		assert.deepEqual(
			(await filesUnder(root)).filter((name) => !name.startsWith(".")),
			[],
		);
	});

	it("refuses another spelling of a base record's or manifest's .json suffix, which a store that ignores case would resolve to the record", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(15));
		const payload = bytes('{"a base record someone tries to write unencrypted":true}');
		const sha = sha256Bytes(payload);
		const refused = (error: unknown) => error instanceof SnapshotStoreError && error.code === "invalid-key";
		for (const key of [
			"bases/base-x.JSON",
			"bases/base-x.Json",
			"bases/base-x.jsoN",
			`bases/sources/${sha}.JSON`,
			"manifests/snap-x.JSON",
			"manifests/snap-x.Json",
		]) {
			await assert.rejects(
				() => store.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength }),
				refused,
			);
			await assert.rejects(() => store.get(key), refused);
			await assert.rejects(() => store.getToFile(key, join(tempDir, "out.bin")), refused);
			await assert.rejects(() => store.touch(key), refused);
			await assert.rejects(() => store.head(key), refused);
		}
		assert.deepEqual(
			(await filesUnder(root)).filter((name) => !name.startsWith(".")),
			[],
		);
	});

	it("refuses a malformed data object address, which would otherwise be stored under a name holding its digest", async () => {
		const root = join(tempDir, "store");
		const store = new EncryptedSnapshotObjectStore(new LocalSnapshotObjectStore(root), new Uint8Array(32).fill(14));
		const payload = bytes("a chunk under a malformed address");
		const sha = sha256Bytes(payload);
		const wrongShard = sha.startsWith("00") ? "01" : "00";
		const refused = (error: unknown) => error instanceof SnapshotStoreError && error.code === "invalid-key";
		for (const key of [
			`data/sha256/${wrongShard}/${sha}`,
			`data/sha256/${sha.slice(0, 2)}/${sha.slice(0, 63)}`,
			`data/sha256/${sha.slice(0, 2)}/${sha}0`,
			`data/sha256/${sha.slice(0, 2)}/${sha.slice(0, 2)}${sha.slice(2).toUpperCase()}`,
			`data/sha256/${sha.slice(0, 2)}/${sha}/extra`,
			`data/sha256/${sha}`,
			`data/keyed/${wrongShard}/${sha}`,
			`data/keyed/${sha.slice(0, 2)}/${sha}/extra`,
			"data/other/object",
		]) {
			await assert.rejects(
				() => store.putIfAbsent(key, payload, { sha256: sha, size: payload.byteLength }),
				refused,
			);
			await assert.rejects(() => store.get(key), refused);
			await assert.rejects(() => store.getToFile(key, join(tempDir, "out.bin")), refused);
			await assert.rejects(() => store.touch(key), refused);
			await assert.rejects(() => store.head(key), refused);
		}
		assert.deepEqual(
			(await filesUnder(root)).filter((name) => !name.startsWith(".")),
			[],
		);
	});
});
