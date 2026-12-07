import assert from "node:assert/strict";
import { cp, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { CachedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/cache.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

/** Every listing of a cache's `stores` folder: one per full scan of the cache. */
const scans = vi.hoisted(() => ({ count: 0 }));

/** Waits a test can put before reading, after touching, and before removing a file, by its name. */
const fsHooks = vi.hoisted(() => ({
	beforeReadFile: undefined as ((name: string) => Promise<void>) | undefined,
	afterUtimes: undefined as ((name: string) => void) | undefined,
	beforeUnlink: undefined as ((name: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readdir: ((...args: Parameters<typeof actual.readdir>) => {
			if (basename(String(args[0])) === "stores") scans.count += 1;
			return actual.readdir(...args);
		}) as typeof actual.readdir,
		readFile: (async (...args: Parameters<typeof actual.readFile>) => {
			await fsHooks.beforeReadFile?.(basename(String(args[0])));
			return actual.readFile(...args);
		}) as typeof actual.readFile,
		utimes: (async (...args: Parameters<typeof actual.utimes>) => {
			await actual.utimes(...args);
			fsHooks.afterUtimes?.(basename(String(args[0])));
		}) as typeof actual.utimes,
		unlink: (async (...args: Parameters<typeof actual.unlink>) => {
			await fsHooks.beforeUnlink?.(basename(String(args[0])));
			return actual.unlink(...args);
		}) as typeof actual.unlink,
	};
});

let tempDir: string;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "atomic-cache-over-cap-"));
	scans.count = 0;
});

afterEach(async () => {
	fsHooks.beforeReadFile = undefined;
	fsHooks.afterUtimes = undefined;
	fsHooks.beforeUnlink = undefined;
	await rm(tempDir, { recursive: true, force: true });
});

/** A store whose downloads all wait at one gate, so their fills reach the cache together while every one is in use. */
function gatedStore(inner: SnapshotObjectStore): { readonly store: SnapshotObjectStore; open(): void } {
	let open = () => {};
	const gate = new Promise<void>((resolve) => {
		open = resolve;
	});
	return {
		store: {
			...inner,
			storageType: inner.storageType,
			url: inner.url,
			getToFile: async (key, dest, options) => {
				const found = await inner.getToFile(key, dest, options);
				await gate;
				return found;
			},
		} as SnapshotObjectStore,
		open: () => open(),
	};
}

describe("a cache its readers keep over the cap", () => {
	test("scans again as bytes are added, not on every fill, and evicts back under the cap once the reads end", async () => {
		const origin = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const objects = Array.from({ length: 192 }, (_, i) => new Uint8Array(100).fill(i + 1));
		for (const bytes of objects) {
			const sha = sha256Bytes(bytes);
			await origin.putIfAbsent(dataObjectKey(sha), bytes, { sha256: sha, size: bytes.byteLength });
		}
		const gated = gatedStore(origin);
		// 192 objects of 100 bytes against a 1,000-byte cap: while all are being read, no scan can evict any of them.
		const cached = new CachedSnapshotObjectStore(gated.store, {
			cacheDir: join(tempDir, "cache"),
			cacheMaxBytes: 1000,
		});
		await cached.evictIfNeeded();
		scans.count = 0;

		const reads = objects.map((bytes, i) =>
			cached.getToFile(dataObjectKey(sha256Bytes(bytes)), join(tempDir, `out-${i}.bin`)),
		);
		gated.open();
		assert.deepEqual(await Promise.all(reads), Array(objects.length).fill(true));

		// 19,200 bytes went in while every entry was in use. Each scan lists the whole cache, so one per fill is quadratic:
		// it took 174 scans here. Now it's one for the first fill over the cap, one for each further 20% of the cap (at
		// least 4 MiB, so none here), and one once the last read lets go.
		assert.ok(scans.count <= 4, `${scans.count} full scans for ${objects.length} fills`);
		assert.ok((await cached.cacheStats()).bytes <= 1000, "the reads are over, so the cache is back under its cap");
	});

	for (const [measured, readerCap] of [
		[true, 100],
		[false, 100],
		[true, 1000],
	] as const) {
		const variant = !measured
			? ", before this process has measured the cache"
			: readerCap > 100
				? ", when the reads came through a cache with a larger cap"
				: "";
		test(`the last read to end during a scan that skipped its entry scans again, and the cache ends under its cap${variant}`, async () => {
			const filled = join(tempDir, "filled");
			const cacheDir = measured ? filled : join(tempDir, "cache");
			const origin = new LocalSnapshotObjectStore(join(tempDir, "origin"));
			// Another store on the same folder keeps a larger cap, so filling the cache through it removes nothing.
			const roomy = new CachedSnapshotObjectStore(origin, { cacheDir: filled, cacheMaxBytes: 1000 });
			const objects = [1, 2, 3].map((fill) => new Uint8Array(100).fill(fill));
			const shas = objects.map((bytes) => sha256Bytes(bytes));
			for (const [i, bytes] of objects.entries()) {
				await roomy.putIfAbsent(dataObjectKey(shas[i]!), bytes, { sha256: shas[i]!, size: bytes.byteLength });
			}
			// A copy of the filled folder is one this process has never scanned: its first scan is still to come.
			if (!measured) await cp(filled, cacheDir, { recursive: true });
			const cached = new CachedSnapshotObjectStore(origin, { cacheDir, cacheMaxBytes: 100 });
			// Oldest first, so a scan would remove the first two before the third.
			const stores = join(cacheDir, "stores");
			const location = join(stores, (await readdir(stores))[0]!);
			for (const [i, sha] of shas.entries()) {
				const at = new Date(1_700_000_000_000 + 5_000 * i);
				await utimes(join(location, sha.slice(0, 2), sha), at, at);
			}

			// Two reads hold the first two entries while a scan for the 100-byte cap skips them and removes the third.
			const read = Promise.withResolvers<void>();
			let reading = 0;
			const bothReading = Promise.withResolvers<void>();
			fsHooks.beforeReadFile = async (name) => {
				if (name !== shas[0] && name !== shas[1]) return;
				if (++reading === 2) bothReading.resolve();
				await read.promise;
			};
			// A reader with a larger cap never scans for this cache's: only this cache's own scan can bring it under.
			const reader = readerCap > 100 ? roomy : cached;
			const reads = Promise.all([reader.get(dataObjectKey(shas[0]!)), reader.get(dataObjectKey(shas[1]!))]);
			await bothReading.promise;
			const removing = Promise.withResolvers<void>();
			const remove = Promise.withResolvers<void>();
			fsHooks.beforeUnlink = async (name) => {
				if (name !== shas[2]) return;
				removing.resolve();
				await remove.promise;
			};
			const scan = cached.evictIfNeeded();
			await removing.promise;

			// Both reads end while that scan is still removing the third entry, so they wait for it.
			let touched = 0;
			const bothTouched = Promise.withResolvers<void>();
			fsHooks.afterUtimes = (name) => {
				if ((name === shas[0] || name === shas[1]) && ++touched === 2) bothTouched.resolve();
			};
			read.resolve();
			await bothTouched.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			remove.resolve();

			const [bytes] = await Promise.all([reads, scan]);
			assert.deepEqual(bytes, objects.slice(0, 2));
			// The scan ended over the cap with the first two entries in use; the last read to end scans again once it has.
			assert.ok((await cached.cacheStats()).bytes <= 100, "no read holds an entry, so the cache is under its cap");
		});
	}

	test("reads through a cache with a larger cap that end after a smaller cap's scan let that scan finish its work", async () => {
		const cacheDir = join(tempDir, "cache");
		const origin = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const roomy = new CachedSnapshotObjectStore(origin, { cacheDir, cacheMaxBytes: 1000 });
		const cached = new CachedSnapshotObjectStore(origin, { cacheDir, cacheMaxBytes: 100 });
		const objects = [1, 2, 3].map((fill) => new Uint8Array(100).fill(fill));
		const shas = objects.map((bytes) => sha256Bytes(bytes));
		for (const [i, bytes] of objects.entries()) {
			await roomy.putIfAbsent(dataObjectKey(shas[i]!), bytes, { sha256: shas[i]!, size: bytes.byteLength });
		}
		const stores = join(cacheDir, "stores");
		const location = join(stores, (await readdir(stores))[0]!);
		for (const [i, sha] of shas.entries()) {
			const at = new Date(1_700_000_000_000 + 5_000 * i);
			await utimes(join(location, sha.slice(0, 2), sha), at, at);
		}

		// Two reads through the 1,000-byte cache hold the first two entries for the whole of the 100-byte cache's scan.
		const read = Promise.withResolvers<void>();
		let reading = 0;
		const bothReading = Promise.withResolvers<void>();
		fsHooks.beforeReadFile = async (name) => {
			if (name !== shas[0] && name !== shas[1]) return;
			if (++reading === 2) bothReading.resolve();
			await read.promise;
		};
		const reads = Promise.all([roomy.get(dataObjectKey(shas[0]!)), roomy.get(dataObjectKey(shas[1]!))]);
		await bothReading.promise;
		await cached.evictIfNeeded();
		assert.equal((await cached.cacheStats()).bytes, 200, "the scan could remove only the entry no read held");

		// Only then do they end: 200 bytes are well under 1,000, but the last of them still scans for 100.
		read.resolve();
		assert.deepEqual(await reads, objects.slice(0, 2));
		assert.ok((await cached.cacheStats()).bytes <= 100, "no read holds an entry, so the cache is under 100 bytes");
	});
});
