import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readdir: ((...args: Parameters<typeof actual.readdir>) => {
			if (basename(String(args[0])) === "stores") scans.count += 1;
			return actual.readdir(...args);
		}) as typeof actual.readdir,
	};
});

let tempDir: string;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "atomic-cache-over-cap-"));
	scans.count = 0;
});

afterEach(async () => {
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
});
