/**
 * A read that names the object's size, as a manifest records it, refuses a stored object of another size as damaged in
 * the local store, through client-side encryption and through the object cache, and leaves no file behind. Encrypted,
 * the size is the plaintext's, and the stored envelope must be exactly that plus its fixed header.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { CachedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/cache.js";
import { EncryptedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

/** Runs once a `stat` or `lstat` of a path has answered, before the caller goes on. */
const fsHooks = vi.hoisted(() => ({ afterStat: undefined as ((path: string) => Promise<void>) | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		stat: (async (...args: Parameters<typeof actual.stat>) => {
			const answer = await actual.stat(...args);
			await fsHooks.afterStat?.(String(args[0]));
			return answer;
		}) as typeof actual.stat,
		lstat: (async (...args: Parameters<typeof actual.lstat>) => {
			const answer = await actual.lstat(...args);
			await fsHooks.afterStat?.(String(args[0]));
			return answer;
		}) as typeof actual.lstat,
	};
});

const dirs: string[] = [];

afterEach(async () => {
	fsHooks.afterStat = undefined;
	while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "atomic-read-limit-"));
	dirs.push(dir);
	return dir;
}

function sizeRefusal(key: string, expected: number, got: number) {
	return (error: unknown): boolean =>
		error instanceof SnapshotStoreError &&
		error.code === "corrupt" &&
		error.retryable === false &&
		error.message.startsWith(`Size mismatch for snapshot object "${key}": expected ${expected} bytes, got ${got} `);
}

/** A local store holding one 4 KiB object, and an empty folder to read it into. */
async function storedObject() {
	const dir = await tempDir();
	const store = new LocalSnapshotObjectStore(join(dir, "store"));
	const bytes = randomBytes(4096);
	const sha = sha256Bytes(bytes);
	const key = dataObjectKey(sha);
	await store.putIfAbsent(key, bytes, { sha256: sha, size: bytes.byteLength });
	const out = join(dir, "out");
	await mkdir(out);
	return { dir, store, bytes, sha, key, out };
}

describe("a read that names the object's size", () => {
	test("the local store refuses an object of another size and reads one of the right size", async () => {
		const { store, bytes, sha, key, out } = await storedObject();
		const dest = join(out, "object");
		for (const sizeBytes of [bytes.length - 1, bytes.length + 1]) {
			await assert.rejects(
				store.getToFile(key, dest, { expectedSha256: sha, sizeBytes }),
				sizeRefusal(key, sizeBytes, bytes.length),
			);
			await assert.rejects(
				store.get(key, { expectedSha256: sha, sizeBytes }),
				sizeRefusal(key, sizeBytes, bytes.length),
			);
		}
		assert.deepEqual(await readdir(out), [], "no file is left behind");

		assert.equal(await store.getToFile(key, dest, { expectedSha256: sha, sizeBytes: bytes.length }), true);
		assert.deepEqual(await readFile(dest), bytes);
		assert.deepEqual(await store.get(key, { expectedSha256: sha, sizeBytes: bytes.length }), new Uint8Array(bytes));
	});

	test("the encrypted store refuses an envelope longer than the plaintext's size and its header, before decrypting", async () => {
		const dir = await tempDir();
		const origin = new LocalSnapshotObjectStore(join(dir, "origin"));
		const encrypted = new EncryptedSnapshotObjectStore(origin, new Uint8Array(randomBytes(32)));
		const plaintext = randomBytes(4096);
		const sha = sha256Bytes(plaintext);
		const key = dataObjectKey(sha);
		await encrypted.putIfAbsent(key, plaintext, { sha256: sha, size: plaintext.byteLength });
		const out = join(dir, "out");
		await mkdir(out);
		const dest = join(out, "object");

		assert.equal(await encrypted.getToFile(key, dest, { expectedSha256: sha, sizeBytes: plaintext.length }), true);
		assert.deepEqual(await readFile(dest), plaintext);
		await rm(dest);

		const storedKey = encrypted.storedObjectKey(key);
		const envelopeBytes = (await origin.head(storedKey))?.size;
		assert.equal(envelopeBytes, plaintext.length + 44, "the envelope is the plaintext and a 44-byte header");
		await appendFile(join(dir, "origin", storedKey), Buffer.alloc(1024, 1));
		await assert.rejects(
			encrypted.getToFile(key, dest, { expectedSha256: sha, sizeBytes: plaintext.length }),
			sizeRefusal(storedKey, plaintext.length + 44, plaintext.length + 44 + 1024),
		);
		await assert.rejects(
			encrypted.get(key, { expectedSha256: sha, sizeBytes: plaintext.length }),
			sizeRefusal(storedKey, plaintext.length + 44, plaintext.length + 44 + 1024),
		);
		assert.deepEqual(await readdir(out), [], "no file is left behind");
		await assert.rejects(
			encrypted.getToFile(key, dest, { expectedSha256: sha }),
			(error: unknown) => error instanceof SnapshotStoreError && !error.message.startsWith("Size mismatch"),
			"without a size, the longer envelope fails to decrypt instead",
		);
	});

	test("the object cache refuses an object of another size, keeps nothing, and keeps one of the right size", async () => {
		const { dir, store, bytes, sha, key, out } = await storedObject();
		const cached = new CachedSnapshotObjectStore(store, { cacheDir: join(dir, "cache"), cacheMaxBytes: 1024 * 1024 });
		const dest = join(out, "object");

		await assert.rejects(
			cached.getToFile(key, dest, { expectedSha256: sha, sizeBytes: bytes.length + 1 }),
			sizeRefusal(key, bytes.length + 1, bytes.length),
		);
		assert.equal((await cached.cacheStats()).files, 0, "nothing is kept in the cache");
		assert.deepEqual(await readdir(out), [], "no file is left behind");

		assert.equal(await cached.getToFile(key, dest, { expectedSha256: sha, sizeBytes: bytes.length }), true);
		assert.deepEqual(await readFile(dest), bytes);
		assert.equal((await cached.cacheStats()).files, 1);
		await rm(dest);

		// The kept copy is the right object, so a read naming another size is still refused, and nothing is written.
		await assert.rejects(
			cached.getToFile(key, dest, { expectedSha256: sha, sizeBytes: bytes.length - 1 }),
			sizeRefusal(key, bytes.length - 1, bytes.length),
		);
		assert.deepEqual(await readdir(out), [], "no file is left behind");
	});

	test("the local store refuses a file that grew after it was first looked at, instead of reading the old length of it", async () => {
		const { store, bytes, sha, key, out } = await storedObject();
		const dest = join(out, "object");
		let grown = false;
		fsHooks.afterStat = async (path) => {
			if (grown || !path.endsWith(sha)) return;
			grown = true;
			// Replace the object with a longer file that starts with the same bytes.
			await rm(path);
			await writeFile(path, Buffer.concat([bytes, Buffer.alloc(100, 1)]));
		};
		await assert.rejects(store.getToFile(key, dest, { expectedSha256: sha }), (error: unknown) => {
			return error instanceof SnapshotStoreError && error.code === "corrupt";
		});
		assert.equal(grown, true);
		assert.deepEqual(await readdir(out), [], "no file is left behind");
	});

	test("the object cache drops a kept copy of another size and reads the object again", async () => {
		const { dir, store, bytes, sha, key, out } = await storedObject();
		const cacheDir = join(dir, "cache");
		const cached = new CachedSnapshotObjectStore(store, { cacheDir, cacheMaxBytes: 1024 * 1024 });
		assert.deepEqual(await cached.get(key, { expectedSha256: sha, sizeBytes: bytes.length }), new Uint8Array(bytes));
		const stores = join(cacheDir, "stores");
		const kept = join(stores, (await readdir(stores))[0]!, sha.slice(0, 2), sha);
		await appendFile(kept, Buffer.alloc(1024, 1));

		assert.deepEqual(await cached.get(key, { expectedSha256: sha, sizeBytes: bytes.length }), new Uint8Array(bytes));
		assert.deepEqual(await readFile(kept), bytes, "the kept copy is the object again");
		await appendFile(kept, Buffer.alloc(1024, 1));
		const dest = join(out, "object");
		assert.equal(await cached.getToFile(key, dest, { expectedSha256: sha, sizeBytes: bytes.length }), true);
		assert.deepEqual(await readFile(dest), bytes);
	});

	test("every store refuses a size that isn't a whole number of bytes before reading anything", async () => {
		const { dir, store, sha, key, out } = await storedObject();
		const encrypted = new EncryptedSnapshotObjectStore(store, new Uint8Array(randomBytes(32)));
		const cached = new CachedSnapshotObjectStore(store, { cacheDir: join(dir, "cache"), cacheMaxBytes: 1024 * 1024 });
		const dest = join(out, "object");
		for (const target of [store, encrypted, cached]) {
			for (const sizeBytes of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
				const isRefusal = (error: unknown) =>
					error instanceof SnapshotStoreError &&
					error.code === "corrupt" &&
					error.message.includes("whole number of bytes");
				await assert.rejects(target.getToFile(key, dest, { expectedSha256: sha, sizeBytes }), isRefusal);
				await assert.rejects(target.get(key, { expectedSha256: sha, sizeBytes }), isRefusal);
			}
		}
		assert.deepEqual(await readdir(out), []);
		assert.equal((await cached.cacheStats()).files, 0, "nothing was read into the cache");
	});

	test("the object cache never hands a read that names a size the download of one that doesn't", async () => {
		const { dir, store, bytes, sha, key, out } = await storedObject();
		const asked: (number | undefined)[] = [];
		const arrived = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const release = Promise.withResolvers<void>();
		const gated: SnapshotObjectStore = Object.assign(Object.create(store) as SnapshotObjectStore, {
			getToFile: async (...args: Parameters<SnapshotObjectStore["getToFile"]>) => {
				asked.push(args[2]?.sizeBytes);
				arrived[asked.length - 1]?.resolve();
				await release.promise;
				return store.getToFile(...args);
			},
		});
		const cached = new CachedSnapshotObjectStore(gated, { cacheDir: join(dir, "cache"), cacheMaxBytes: 1024 * 1024 });
		try {
			const unsized = cached.get(key, { expectedSha256: sha });
			await arrived[0]!.promise;
			const sized = cached.getToFile(key, join(out, "object"), { expectedSha256: sha, sizeBytes: bytes.length });
			// Joining the first download would never reach the store: wait for the second, a while at most.
			let timer: ReturnType<typeof setTimeout> | undefined;
			const second = await Promise.race([
				arrived[1]!.promise.then(() => "arrived"),
				new Promise((resolve) => {
					timer = setTimeout(() => resolve("timed out"), 10_000);
				}),
			]);
			clearTimeout(timer);
			assert.equal(second, "arrived", "the sized read started its own download");
			release.resolve();
			assert.deepEqual(await unsized, new Uint8Array(bytes));
			assert.equal(await sized, true);
			assert.deepEqual(asked, [undefined, bytes.length], "the second download is held to the read's size");
			assert.deepEqual(await readFile(join(out, "object")), bytes);
		} finally {
			release.resolve();
		}
	});
});
