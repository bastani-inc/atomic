import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockdiffCreate } from "@bastani/atomic-natives";
import { afterEach, describe, test } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import type { SnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import {
	applyBdiffInPlace,
	reassembleBdiffsFromChunks,
	runWithinBudget,
	splitBdiffIntoAlignedChunks,
} from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";

const KIB4 = 4096;
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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
});
