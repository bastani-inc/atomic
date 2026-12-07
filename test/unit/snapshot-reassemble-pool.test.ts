import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { blockdiffCreate } from "@bastani/atomic-natives";
import { afterEach, describe, test, vi } from "vitest";
import { CachedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/cache.js";
import { EncryptedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	dataObjectKey,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import {
	applyBdiffInPlace,
	reassembleBdiffsFromChunks,
	runWithinBudget,
	splitBdiffIntoAlignedChunks,
} from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import type { BlockdiffManifestChunk } from "../../packages/coding-agent/src/core/snapshots/types.js";

/** The zstd decoders running now and at most, and a delay each one's first input waits, so decoders overlap. */
const decoders = vi.hoisted(() => ({ running: 0, max: 0, firstInputDelayMs: 0 }));
/** The name of a rebuilt diff whose file fails to close, after closing. */
const closing = vi.hoisted(() => ({ failFor: undefined as string | undefined, closed: [] as string[] }));

vi.mock("node:zlib", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:zlib")>();
	const { Transform } = await import("node:stream");
	// `compose` is in Node 16.9 and later, but not in the types this repository uses.
	const { compose } = (await import("node:stream")) as unknown as {
		compose: (...streams: NodeJS.ReadWriteStream[]) => import("node:stream").Duplex;
	};
	return {
		...actual,
		createZstdDecompress: (...args: Parameters<typeof actual.createZstdDecompress>) => {
			decoders.running += 1;
			decoders.max = Math.max(decoders.max, decoders.running);
			let waited = false;
			const delay = new Transform({
				transform(piece, _encoding, done) {
					if (waited || decoders.firstInputDelayMs === 0) return done(null, piece);
					waited = true;
					setTimeout(() => done(null, piece), decoders.firstInputDelayMs);
				},
			});
			const stream = compose(delay, actual.createZstdDecompress(...args));
			stream.once("close", () => {
				decoders.running -= 1;
			});
			return stream;
		},
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: async (...args: Parameters<typeof actual.open>) => {
			const handle = await actual.open(...args);
			const name = basename(String(args[0]));
			if (args[1] !== "w" || !name.endsWith(".bdiff")) return handle;
			return new Proxy(handle, {
				get(target, property) {
					if (property === "close") {
						return async () => {
							await target.close();
							closing.closed.push(name);
							if (name === closing.failFor) throw new Error(`can't close ${name}`);
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
});

const KIB4 = 4096;
const MIB = 1024 * 1024;
const tempDirs: string[] = [];

afterEach(() => {
	decoders.running = 0;
	decoders.max = 0;
	decoders.firstInputDelayMs = 0;
	closing.failFor = undefined;
	closing.closed = [];
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * A store holding `count` chunks of `rawBytes` each, one per bucket of `chunkSizeBytes`, and the diff they rebuild. Each
 * is a zstd frame that compresses its bytes to almost nothing.
 */
async function storedLayer(dir: string, count: number, rawBytes: number, chunkSizeBytes: number) {
	const store = new LocalSnapshotObjectStore(join(dir, "store"));
	const chunks: BlockdiffManifestChunk[] = [];
	for (let bucket = 0; bucket < count; bucket += 1) {
		const raw = Buffer.alloc(rawBytes, bucket + 1);
		const stored = zstdCompressSync(raw);
		const dataSha256 = createHash("sha256").update(stored).digest("hex");
		await store.putIfAbsent(dataObjectKey(dataSha256), stored, { sha256: dataSha256, size: stored.byteLength });
		chunks.push({
			bucket,
			ranges: [{ offset: bucket * chunkSizeBytes, length: rawBytes }],
			dataKey: dataObjectKey(dataSha256),
			dataSha256,
			dataBytes: stored.byteLength,
			encoding: "zstd",
			rawSha256: createHash("sha256").update(raw).digest("hex"),
			rawBytes,
		});
	}
	const layer = (name: string) => ({
		targetSize: count * chunkSizeBytes,
		baseSize: count * chunkSizeBytes,
		chunkSizeBytes,
		chunks,
		outBdiffPath: join(dir, name),
	});
	return { store, chunks, layer };
}

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-reassemble-pool-"));
	tempDirs.push(dir);
	return dir;
}

/** Runs `run` and reports the most calls of it that were running at once. */
function concurrencyProbe(): { readonly track: <T>(run: () => Promise<T>) => Promise<T>; readonly max: () => number } {
	let running = 0;
	let max = 0;
	return {
		track: async (run) => {
			running += 1;
			max = Math.max(max, running);
			try {
				// Every call waits a moment, so the calls the pool lets run together overlap.
				await new Promise((resolve) => setTimeout(resolve, 5));
				return await run();
			} finally {
				running -= 1;
			}
		},
		max: () => max,
	};
}

describe("a pool bounded by count and by cost", () => {
	test("keeps the cost in flight within the budget, runs as many as the count allows when items are cheap, and an item over the budget alone", async () => {
		for (const [costs, maxInFlight, expected, expectedCost] of [
			[[1], 8, 8, 8],
			[[10], 8, 3, 30],
			[[7, 13, 4, 9, 11], 8, 4, 30],
			[[50], 8, 1, 50],
		] as const) {
			const probe = concurrencyProbe();
			const ran: number[] = [];
			let inFlightCost = 0;
			let maxInFlightCost = 0;
			const costOf = (item: number) => costs[item % costs.length]!;
			await runWithinBudget(
				Array.from({ length: 40 }, (_, i) => i),
				{ maxInFlight, maxCost: 30, cost: costOf },
				(item) =>
					probe.track(async () => {
						inFlightCost += costOf(item);
						maxInFlightCost = Math.max(maxInFlightCost, inFlightCost);
						await new Promise((resolve) => setTimeout(resolve, 1));
						inFlightCost -= costOf(item);
						ran.push(item);
					}),
			);
			assert.ok(probe.max() <= expected, `costs ${costs.join(",")}: ${probe.max()} at once`);
			if (costs.length === 1) assert.equal(probe.max(), expected, `cost ${costs[0]}`);
			// The budget holds, except for an item that costs more than all of it on its own, which runs alone.
			assert.ok(maxInFlightCost <= expectedCost, `costs ${costs.join(",")}: ${maxInFlightCost} in flight`);
			assert.deepEqual(
				ran.sort((a, b) => a - b),
				Array.from({ length: 40 }, (_, i) => i),
			);
		}
	});

	test("starts nothing after a failure and rejects once the items running have settled", async () => {
		const started: number[] = [];
		let settledAfterFailure = 0;
		await assert.rejects(
			runWithinBudget(
				Array.from({ length: 40 }, (_, i) => i),
				{ maxInFlight: 4, maxCost: 100, cost: () => 1 },
				async (item) => {
					started.push(item);
					if (item === 2) throw new Error("bucket 2 failed");
					await new Promise((resolve) => setTimeout(resolve, 10));
					settledAfterFailure += 1;
				},
			),
			/bucket 2 failed/u,
		);
		assert.ok(started.length < 40, `${started.length} items started`);
		assert.equal(
			settledAfterFailure,
			started.length - 1,
			"every item that started, but the failed one, finished first",
		);
	});
});

describe("rebuilding a stack's layers from stored chunks", () => {
	test("a chunk that fails in one layer stops every layer's downloads and removes every file it was writing", async () => {
		const dir = tempDir();
		const store = new LocalSnapshotObjectStore(join(dir, "store"));
		const bucketBytes = 16 * KIB4;
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		writeFileSync(base, Buffer.alloc(64 * bucketBytes, 1));
		const changed = readFileSync(base);
		for (let bucket = 0; bucket < 64; bucket += 1) changed.fill(2, bucket * bucketBytes, bucket * bucketBytes + KIB4);
		writeFileSync(target, changed);
		const raw = join(dir, "layer.raw.bdiff");
		await blockdiffCreate({ bdiffOutput: raw, targetFile: target, baseFile: base, engine: "content" });
		const split = await splitBdiffIntoAlignedChunks(raw, {
			tempDir: dir,
			chunkSizeBytes: bucketBytes,
			compression: "zstd",
		});
		for (const piece of split.chunks) {
			const bytes = readFileSync(piece.filePath!);
			await store.putIfAbsent(piece.chunk.dataKey, bytes, {
				sha256: piece.chunk.dataSha256,
				size: bytes.byteLength,
			});
		}
		const failing = split.chunks[10]!.chunk.dataKey;
		let started = 0;
		const broken = new Proxy<SnapshotObjectStore>(store, {
			get(target, property) {
				if (property === "getToFile") {
					return async (...args: Parameters<SnapshotObjectStore["getToFile"]>) => {
						started += 1;
						await new Promise((resolve) => setTimeout(resolve, 2));
						if (args[0] === failing) throw new Error("storage went away");
						return target.getToFile(...args);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const layer = (name: string) => ({
			targetSize: split.targetSize,
			baseSize: split.baseSize,
			chunkSizeBytes: bucketBytes,
			chunks: split.chunks.map((piece) => piece.chunk),
			outBdiffPath: join(dir, name),
		});
		const bdiffs = [layer("one.bdiff"), layer("two.bdiff"), layer("three.bdiff")];
		await assert.rejects(reassembleBdiffsFromChunks(broken, { bdiffs, concurrency: 4 }), /storage went away/u);
		assert.ok(started < 3 * 64, `${started} of ${3 * 64} downloads started`);
		for (const bdiff of bdiffs) assert.equal(existsSync(bdiff.outBdiffPath), false, bdiff.outBdiffPath);
	});

	test("keeps many small chunks in flight across every layer, and each rebuilt layer applies exactly", async () => {
		const dir = tempDir();
		const store = new LocalSnapshotObjectStore(join(dir, "store"));
		// A 4 MiB image in 64 KiB buckets, with one block changed in every bucket by each layer: many tiny chunks.
		const bucketBytes = 16 * KIB4;
		const images = [join(dir, "base.img"), join(dir, "one.img"), join(dir, "two.img")];
		writeFileSync(images[0]!, Buffer.alloc(64 * bucketBytes, 1));
		for (const [index, path] of images.slice(1).entries()) {
			const bytes = readFileSync(images[index]!);
			for (let bucket = 0; bucket < 64; bucket += 1)
				bytes.fill(index + 2, bucket * bucketBytes, bucket * bucketBytes + KIB4);
			writeFileSync(path, bytes);
		}
		const bdiffs = [];
		for (const [index, target] of images.slice(1).entries()) {
			const raw = join(dir, `layer-${index + 1}.raw.bdiff`);
			await blockdiffCreate({ bdiffOutput: raw, targetFile: target, baseFile: images[index]!, engine: "content" });
			const split = await splitBdiffIntoAlignedChunks(raw, {
				tempDir: dir,
				chunkSizeBytes: bucketBytes,
				compression: "zstd",
			});
			for (const piece of split.chunks) {
				const bytes = readFileSync(piece.filePath!);
				await store.putIfAbsent(piece.chunk.dataKey, bytes, {
					sha256: piece.chunk.dataSha256,
					size: bytes.byteLength,
				});
			}
			bdiffs.push({
				targetSize: split.targetSize,
				baseSize: split.baseSize,
				chunkSizeBytes: bucketBytes,
				chunks: split.chunks.map((piece) => piece.chunk),
				outBdiffPath: join(dir, `layer-${index + 1}.bdiff`),
			});
		}
		assert.equal(
			bdiffs.reduce((sum, bdiff) => sum + bdiff.chunks.length, 0),
			128,
		);

		const probe = concurrencyProbe();
		const counted = new Proxy<SnapshotObjectStore>(store, {
			get(target, property) {
				if (property === "getToFile") {
					return (...args: Parameters<SnapshotObjectStore["getToFile"]>) =>
						probe.track(() => target.getToFile(...args));
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		await reassembleBdiffsFromChunks(counted, { bdiffs });

		// Far more than the 28 a count fixed for 8 MiB buckets allowed, since these chunks are a few hundred bytes.
		assert.ok(probe.max() > 28, `${probe.max()} requests in flight`);
		const rebuilt = join(dir, "rebuilt.img");
		copyFileSync(images[0]!, rebuilt);
		for (const bdiff of bdiffs) await applyBdiffInPlace(rebuilt, bdiff.outBdiffPath);
		assert.ok(readFileSync(rebuilt).equals(readFileSync(images[2]!)));
	});

	test("a progress report that fails stops the downloads still running, and removes every file it was writing", async () => {
		const dir = tempDir();
		const { store, chunks, layer } = await storedLayer(dir, 16, KIB4, 16 * KIB4);
		const stoppedEarly: boolean[] = [];
		const held = new Proxy<SnapshotObjectStore>(store, {
			get(target, property) {
				if (property === "getToFile") {
					return async (...args: Parameters<SnapshotObjectStore["getToFile"]>) => {
						if (args[0] === chunks[0]!.dataKey) return target.getToFile(...args);
						// Every other download waits for the first to be reported, or for a second at most.
						const signal = args[2]!.signal!;
						await new Promise((resolve) => {
							signal.addEventListener("abort", resolve, { once: true });
							setTimeout(resolve, 1000);
						});
						stoppedEarly.push(signal.aborted);
						signal.throwIfAborted();
						return target.getToFile(...args);
					};
				}
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const bdiffs = [layer("one.bdiff"), layer("two.bdiff")];
		await assert.rejects(
			reassembleBdiffsFromChunks(held, {
				bdiffs,
				concurrency: 4,
				onChunkDone: () => {
					throw new Error("progress went away");
				},
			}),
			/progress went away/u,
		);
		assert.ok(stoppedEarly.length > 0 && stoppedEarly.every(Boolean), `stopped early: ${stoppedEarly.join(", ")}`);
		for (const bdiff of bdiffs) assert.equal(existsSync(bdiff.outBdiffPath), false, bdiff.outBdiffPath);
	});

	test("a rebuilt file that fails to close still has every other file closed, and every file removed", async () => {
		const dir = tempDir();
		const { store, layer } = await storedLayer(dir, 4, KIB4, 16 * KIB4);
		const bdiffs = [layer("one.bdiff"), layer("two.bdiff"), layer("three.bdiff")];
		closing.failFor = "two.bdiff";
		await assert.rejects(reassembleBdiffsFromChunks(store, { bdiffs }), /can't close two\.bdiff/u);
		assert.deepEqual(closing.closed.sort(), ["one.bdiff", "three.bdiff", "two.bdiff"]);
		for (const bdiff of bdiffs) assert.equal(existsSync(bdiff.outBdiffPath), false, bdiff.outBdiffPath);
	});

	test("decodes only as many chunks at once as their zstd windows fit in the decoding budget, and rebuilds them all", async () => {
		const dir = tempDir();
		// 2 MiB and a byte each, so each chunk's frames may ask for a 4 MiB window: 7.25 MiB with the decoder's buffers.
		const { store, chunks, layer } = await storedLayer(dir, 16, 2 * MIB + 1, 4 * MIB);
		decoders.firstInputDelayMs = 20;
		const bdiff = layer("wide.bdiff");
		await reassembleBdiffsFromChunks(store, { bdiffs: [bdiff] });
		// 32 MiB of decoding budget holds 4 of them; the downloads, each a few hundred bytes, aren't held back by it.
		assert.ok(decoders.max >= 2 && decoders.max <= 4, `${decoders.max} decoders at once`);
		const rebuilt = readFileSync(bdiff.outBdiffPath);
		assert.ok(
			rebuilt
				.subarray(rebuilt.byteLength - chunks.length * (2 * MIB + 1))
				.equals(Buffer.concat(chunks.map((_, bucket) => Buffer.alloc(2 * MIB + 1, bucket + 1)))),
			"every chunk's bytes are in place",
		);
	});

	test("charges a download twice its stored bytes only where the store holds whole objects, as encryption does", async () => {
		const dir = tempDir();
		const store = new LocalSnapshotObjectStore(join(dir, "store"));
		// Client-side encryption holds whole objects, through the object cache too; a plain store doesn't.
		const cacheDir = join(dir, "cache");
		const encrypted = new EncryptedSnapshotObjectStore(store, new Uint8Array(randomBytes(32)));
		assert.equal(new CachedSnapshotObjectStore(encrypted, { cacheDir }).materializesReads, true);
		assert.equal(new CachedSnapshotObjectStore(store, { cacheDir }).materializesReads ?? false, false);
		// 40 chunks of 4 MiB stored: 4.25 MiB each against 128 MiB is 30 at once, and 8.25 MiB each is 15.
		const chunkSizeBytes = 4 * MIB;
		const chunks: BlockdiffManifestChunk[] = Array.from({ length: 40 }, (_, bucket) => {
			const sha = createHash("sha256").update(`chunk ${bucket}`).digest("hex");
			return {
				bucket,
				ranges: [{ offset: bucket * chunkSizeBytes, length: KIB4 }],
				dataKey: dataObjectKey(sha),
				dataSha256: sha,
				dataBytes: 4 * MIB,
				encoding: "zstd",
				rawSha256: sha,
				rawBytes: KIB4,
			};
		});
		for (const [materializesReads, expected] of [
			[false, 30],
			[true, 15],
		] as const) {
			let started = 0;
			const firstStarted = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const held: SnapshotObjectStore = Object.assign(Object.create(store) as SnapshotObjectStore, {
				materializesReads,
				getToFile: async () => {
					started += 1;
					firstStarted.resolve();
					await release.promise;
					throw new Error("stop");
				},
			});
			const rebuilt = reassembleBdiffsFromChunks(held, {
				bdiffs: [
					{
						targetSize: chunks.length * chunkSizeBytes,
						baseSize: chunks.length * chunkSizeBytes,
						chunkSizeBytes,
						chunks,
						outBdiffPath: join(dir, `layer-${materializesReads}.bdiff`),
					},
				],
			});
			await firstStarted.promise;
			// Every download the pool admits starts in the same turn as the first.
			await new Promise((resolve) => setImmediate(resolve));
			const admitted = started;
			release.resolve();
			await assert.rejects(rebuilt, /stop/u);
			assert.equal(admitted, expected, `materializesReads ${materializesReads}`);
		}
	});
});
