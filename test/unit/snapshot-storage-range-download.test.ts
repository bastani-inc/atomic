import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { downloadRangesToFileAtomic } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";

describe("downloadRangesToFileAtomic when the download stops early", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "atomic-snap-ranges-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("rejects a caller abort between ranges, keeps the old file, and leaves no temporary file", async () => {
		const destPath = join(dir, "object.bin");
		await writeFile(destPath, "previous contents");
		const controller = new AbortController();
		const served: number[] = [];

		const outcome = await downloadRangesToFileAtomic({
			destPath,
			totalSize: 100,
			rangeBytes: 50,
			concurrency: 1,
			storageUrl: "s3://bucket/p",
			key: "data/object",
			signal: controller.signal,
			fetchRange: async (start, endInclusive) => {
				served.push(start);
				if (start === 0) queueMicrotask(() => controller.abort(new Error("caller stopped")));
				return { pieces: [new Uint8Array(endInclusive - start + 1).fill(7)], status: 206 };
			},
		}).then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);

		assert.ok("error" in outcome, `expected a rejection, got ${JSON.stringify(outcome)}`);
		assert.ok(outcome.error instanceof SnapshotStoreError, String(outcome.error));
		assert.equal(outcome.error.code, "aborted");
		assert.deepEqual(served, [0], "the second range was never requested");
		assert.equal(await readFile(destPath, "utf8"), "previous contents");
		assert.deepEqual(await readdir(dir), ["object.bin"]);
	});

	it("rejects a call canceled before it starts without requesting any range", async () => {
		const destPath = join(dir, "object.bin");
		await writeFile(destPath, "previous contents");
		let requests = 0;

		const outcome = await downloadRangesToFileAtomic({
			destPath,
			totalSize: 100,
			rangeBytes: 50,
			concurrency: 2,
			storageUrl: "s3://bucket/p",
			key: "data/object",
			signal: AbortSignal.abort(new Error("caller stopped")),
			fetchRange: async (start, endInclusive) => {
				requests += 1;
				return { pieces: [new Uint8Array(endInclusive - start + 1)], status: 206 };
			},
		}).then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);

		assert.ok("error" in outcome && outcome.error instanceof SnapshotStoreError, JSON.stringify(outcome));
		assert.equal(outcome.error.code, "aborted");
		assert.equal(requests, 0);
		assert.equal(await readFile(destPath, "utf8"), "previous contents");
		assert.deepEqual(await readdir(dir), ["object.bin"]);
	});

	it("reports a storage failure as itself when the caller cancels while it is cleaned up", async () => {
		const controller = new AbortController();
		const ioError = Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });

		const outcome = await downloadRangesToFileAtomic({
			destPath: join(dir, "object.bin"),
			totalSize: 100,
			rangeBytes: 50,
			concurrency: 1,
			storageUrl: "s3://bucket/p",
			key: "data/object",
			signal: controller.signal,
			fetchRange: async () => {
				controller.abort(new Error("caller stopped"));
				throw ioError;
			},
		}).then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);

		assert.ok("error" in outcome, JSON.stringify(outcome));
		assert.equal(outcome.error, ioError);
		assert.deepEqual(await readdir(dir), []);
	});
	it("checks the SHA-256 of the whole object when its ranges land in any order", async () => {
		const object = randomBytes(8 * 4096 + 123);
		const digest = createHash("sha256").update(object).digest("hex");
		const destPath = join(dir, "object.bin");
		const order: number[] = [];

		await downloadRangesToFileAtomic({
			destPath,
			totalSize: object.byteLength,
			rangeBytes: 4096,
			concurrency: 9,
			expectedSha256: digest,
			storageUrl: "s3://bucket/p",
			key: "data/object",
			fetchRange: async (start, endInclusive) => {
				// The first range lands last.
				await new Promise((resolve) => setTimeout(resolve, start === 0 ? 30 : (9 - start / 4096) * 2));
				order.push(start / 4096);
				return { pieces: [object.subarray(start, endInclusive + 1)], status: 206 };
			},
		});

		assert.equal(order.at(-1), 0, `ranges landed in the order ${order.join(",")}`);
		assert.deepEqual(await readFile(destPath), object);
	});

	it("refuses an object with one byte changed in a range that lands early, and leaves no file", async () => {
		const object = randomBytes(8 * 4096);
		const digest = createHash("sha256").update(object).digest("hex");
		const destPath = join(dir, "object.bin");

		const outcome = await downloadRangesToFileAtomic({
			destPath,
			totalSize: object.byteLength,
			rangeBytes: 4096,
			concurrency: 8,
			expectedSha256: digest,
			storageUrl: "s3://bucket/p",
			key: "data/object",
			fetchRange: async (start, endInclusive) => {
				const bytes = Buffer.from(object.subarray(start, endInclusive + 1));
				if (start === 5 * 4096) bytes[17] = bytes[17]! ^ 0x01;
				else await new Promise((resolve) => setTimeout(resolve, 10));
				return { pieces: [bytes], status: 206 };
			},
		}).then(
			(value) => ({ value }),
			(error: unknown) => ({ error }),
		);

		assert.ok("error" in outcome && outcome.error instanceof SnapshotStoreError, JSON.stringify(outcome));
		assert.equal(outcome.error.code, "corrupt");
		assert.match(outcome.error.message, /Checksum mismatch for snapshot object "data\/object"/u);
		assert.deepEqual(await readdir(dir), []);
	});
});
