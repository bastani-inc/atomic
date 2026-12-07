import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	downloadRangesToFileAtomic,
	readFileByteRange,
	readFileRangeVerified,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";

describe("stream-utils single-handle file reads and atomic downloads", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-stream-utils-range-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("reads exact byte slices and returns empty for empty files or out-of-range starts", async () => {
		const file = join(tempDir, "sample.bin");
		await writeFile(file, Buffer.from("0123456789"));
		const slice = await readFileByteRange(file, { start: 2, endInclusive: 5 }, "file://test", "k");
		assert.equal(Buffer.from(slice).toString("utf8"), "2345");

		const clamped = await readFileByteRange(file, { start: 7, endInclusive: 99 }, "file://test", "k");
		assert.equal(Buffer.from(clamped).toString("utf8"), "789");

		const pastEnd = await readFileByteRange(file, { start: 10, endInclusive: 20 }, "file://test", "k");
		assert.equal(pastEnd.byteLength, 0);

		const empty = join(tempDir, "empty.bin");
		await writeFile(empty, Buffer.alloc(0));
		const emptySlice = await readFileByteRange(empty, { start: 0, endInclusive: 4 }, "file://test", "k");
		assert.equal(emptySlice.byteLength, 0);
	});

	it.skipIf(process.platform === "win32")(
		"refuses symlinks, FIFOs, and directories without following links or blocking",
		async () => {
			const target = join(tempDir, "secret.bin");
			const payload = Buffer.from("secret-payload");
			await writeFile(target, payload);
			const link = join(tempDir, "link.bin");
			await symlink(target, link, "file");

			await assert.rejects(() => readFileByteRange(link, { start: 0, endInclusive: 5 }, "file://test", "k"));
			await assert.rejects(() =>
				readFileRangeVerified(link, { start: 0, endInclusive: 5 }, sha256Bytes(payload), "file://test", "k"),
			);

			const fifo = join(tempDir, "pipe.bin");
			execFileSync("mkfifo", [fifo]);
			await assert.rejects(() => readFileByteRange(fifo, { start: 0, endInclusive: 5 }, "file://test", "k"));
			await assert.rejects(() =>
				readFileRangeVerified(fifo, { start: 0, endInclusive: 5 }, sha256Bytes(payload), "file://test", "k"),
			);

			const sub = join(tempDir, "subdir");
			await mkdir(sub);
			await assert.rejects(() => readFileByteRange(sub, { start: 0, endInclusive: 5 }, "file://test", "k"));
		},
	);

	it("returns bytes consistent with the opened file's own size under concurrent replacement", async () => {
		const target = join(tempDir, "swapped.bin");
		const shortContent = Buffer.from("AAAA");
		const longContent = Buffer.alloc(4096, 0x42); // "BBBB..."
		await writeFile(target, shortContent);

		let swapping = true;
		const swapper = (async () => {
			let turn = 0;
			while (swapping) {
				turn += 1;
				const staged = join(tempDir, `stage-${turn % 2}.bin`);
				await writeFile(staged, turn % 2 === 0 ? shortContent : longContent);
				try {
					await rename(staged, target);
				} catch {
					// Transient rename contention on Windows is fine while testing.
				}
				await new Promise((resolve) => setImmediate(resolve));
			}
		})();

		try {
			for (let i = 0; i < 200; i += 1) {
				const slice = await readFileByteRange(target, { start: 0, endInclusive: 4095 }, "file://test", "k");
				const isShort = slice.byteLength === shortContent.byteLength && Buffer.from(slice).equals(shortContent);
				const isLong = slice.byteLength === longContent.byteLength && Buffer.from(slice).equals(longContent);
				assert.ok(
					isShort || isLong,
					`iteration ${i}: got mismatched slice of length ${slice.byteLength} (first byte ${slice[0]})`,
				);
			}
		} finally {
			swapping = false;
			await swapper;
		}
	});

	it("downloads ranged payloads atomically into destination", async () => {
		const dest = join(tempDir, "assembled.bin");
		const expected = Buffer.from("chunk-one-and-chunk-two");
		const result = await downloadRangesToFileAtomic({
			destPath: dest,
			totalSize: expected.byteLength,
			expectedSha256: sha256Bytes(expected),
			storageUrl: "file://test",
			key: "data/assembled",
			rangeBytes: 8,
			concurrency: 2,
			// Each range arrives in two pieces, which are written in place one after the other, never joined.
			fetchRange: async (start, endInclusive) => {
				const range = new Uint8Array(expected.subarray(start, endInclusive + 1));
				return { pieces: [range.subarray(0, 3), range.subarray(3)], status: 206 };
			},
		});
		assert.equal(result.bytes, expected.byteLength);
		const readBack = await readFileByteRange(
			dest,
			{ start: 0, endInclusive: expected.byteLength - 1 },
			"file://test",
			"data/assembled",
		);
		assert.deepEqual(Buffer.from(readBack), expected);
	});
});
