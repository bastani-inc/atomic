import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterAll, describe, test } from "vitest";
import { writeImageFromCompactBase } from "../../packages/coding-agent/src/core/snapshots/compact-base.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

const KIB4 = 4096;
const roots: string[] = [];
afterAll(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "compact-base-"));
	roots.push(dir);
	return dir;
}

interface Range {
	readonly offset: number;
	readonly bytes: Buffer;
}

/** A no-base `.bdiff` of an `imageBytes` image holding `ranges` (written the way the blockdiff format lays it out). */
function compactBdiff(imageBytes: number, ranges: readonly Range[], header?: { baseSize?: number; magic?: string }) {
	const headerLen = Math.ceil((32 + ranges.length * 16) / KIB4) * KIB4;
	const head = Buffer.alloc(headerLen);
	head.write(header?.magic ?? "BDIFFv1\0", 0, "ascii");
	head.writeBigUInt64LE(BigInt(imageBytes), 8);
	head.writeBigUInt64LE(BigInt(header?.baseSize ?? 0), 16);
	head.writeBigUInt64LE(BigInt(ranges.length), 24);
	ranges.forEach((range, i) => {
		head.writeBigUInt64LE(BigInt(range.offset), 32 + i * 16);
		head.writeBigUInt64LE(BigInt(range.bytes.byteLength), 40 + i * 16);
	});
	return Buffer.concat([head, ...ranges.map((range) => range.bytes)]);
}

function expectedImage(imageBytes: number, ranges: readonly Range[]): Buffer {
	const image = Buffer.alloc(imageBytes);
	for (const range of ranges) range.bytes.copy(image, range.offset);
	return image;
}

async function build(
	dir: string,
	compact: Buffer,
	imageBytes: number,
	encoding: "bdiff" | "bdiff+zstd" = "bdiff",
	maxRawBytes = compact.byteLength,
) {
	const compactPath = join(dir, encoding === "bdiff" ? "base.bdiff" : "base.bdiff.zst");
	writeFileSync(compactPath, encoding === "bdiff" ? compact : zstdCompressSync(compact));
	const imageDir = join(dir, "cache");
	const imagePath = join(imageDir, "image.tmp");
	let prepared = 0;
	await writeImageFromCompactBase(compactPath, imagePath, {
		encoding,
		imageBytes,
		maxRawBytes,
		source: "Base object",
		prepare: async () => {
			prepared += 1;
			const { mkdir } = await import("node:fs/promises");
			await mkdir(imageDir, { recursive: true });
		},
	});
	return { imagePath, imageDir, prepared };
}

const corruptWith = (pattern: RegExp) => (error: unknown) =>
	error instanceof SnapshotError && error.code === "corrupt" && pattern.test(error.message);

describe("building a base image from its compact object", () => {
	const imageBytes = 64 * KIB4 + 100;
	const ranges: Range[] = [
		{ offset: 0, bytes: randomBytes(KIB4) },
		{ offset: 5 * KIB4, bytes: randomBytes(3 * KIB4) },
		{ offset: 40 * KIB4, bytes: randomBytes(2 * KIB4) },
		{ offset: 64 * KIB4, bytes: randomBytes(100) },
	];

	for (const encoding of ["bdiff", "bdiff+zstd"] as const) {
		test(`writes every range at its place and leaves the rest zero (${encoding})`, async () => {
			const dir = tempDir();
			const { imagePath, prepared } = await build(dir, compactBdiff(imageBytes, ranges), imageBytes, encoding);
			assert.equal(prepared, 1);
			assert.equal(statSync(imagePath).size, imageBytes);
			assert.deepEqual(readFileSync(imagePath), expectedImage(imageBytes, ranges));
		});
	}

	for (const encoding of ["bdiff", "bdiff+zstd"] as const) {
		test(`reads a range table that spans three reads intact (${encoding})`, async () => {
			const dir = tempDir();
			// 131,330 one-block ranges make a 2,105,344-byte header: more than two 1 MiB reads. The data is left out, so
			// an intact table is refused only for the data it names.
			const count = 131_330;
			const tableOnly = Buffer.alloc(2_105_344);
			tableOnly.write("BDIFFv1\0", 0, "ascii");
			tableOnly.writeBigUInt64LE(BigInt(count * KIB4), 8);
			tableOnly.writeBigUInt64LE(BigInt(count), 24);
			for (let i = 0; i < count; i += 1) {
				tableOnly.writeBigUInt64LE(BigInt(i * KIB4), 32 + i * 16);
				tableOnly.writeBigUInt64LE(BigInt(KIB4), 40 + i * 16);
			}
			await assert.rejects(
				build(dir, tableOnly, count * KIB4, encoding),
				corruptWith(/ended before the data its range table names/u),
			);
		});
	}

	test("builds an all-zero image from an object with no ranges", async () => {
		const dir = tempDir();
		const { imagePath } = await build(dir, compactBdiff(8 * KIB4, []), 8 * KIB4);
		assert.deepEqual(readFileSync(imagePath), Buffer.alloc(8 * KIB4));
	});

	const refusals: [string, () => { compact: Buffer; imageBytes: number; maxRawBytes?: number }, RegExp][] = [
		[
			"wrong magic bytes",
			() => ({ compact: compactBdiff(imageBytes, ranges, { magic: "NOTBDIFF" }), imageBytes }),
			/not a \.bdiff file/u,
		],
		[
			"another image size",
			() => ({ compact: compactBdiff(imageBytes + KIB4, ranges), imageBytes }),
			/describes a 266340-byte image/u,
		],
		[
			"a base it depends on",
			() => ({ compact: compactBdiff(imageBytes, ranges, { baseSize: 7 }), imageBytes }),
			/with a 7-byte base/u,
		],
		[
			"a range past the image's end",
			() => ({ compact: compactBdiff(imageBytes, [{ offset: 64 * KIB4, bytes: randomBytes(KIB4) }]), imageBytes }),
			/does not fit a 262244-byte image/u,
		],
		[
			"ranges out of order",
			() => ({
				compact: compactBdiff(imageBytes, [
					{ offset: 8 * KIB4, bytes: randomBytes(KIB4) },
					{ offset: 4 * KIB4, bytes: randomBytes(KIB4) },
				]),
				imageBytes,
			}),
			/does not fit/u,
		],
		[
			"an unaligned range",
			() => ({ compact: compactBdiff(imageBytes, [{ offset: 100, bytes: randomBytes(KIB4) }]), imageBytes }),
			/does not fit/u,
		],
		[
			"bytes after the last range",
			() => ({ compact: Buffer.concat([compactBdiff(imageBytes, ranges), Buffer.alloc(10)]), imageBytes }),
			/holds bytes after the data its range table names/u,
		],
		[
			"data that ends early",
			() => {
				const whole = compactBdiff(imageBytes, ranges);
				return { compact: whole.subarray(0, whole.byteLength - 50), imageBytes };
			},
			/ended before the data its range table names/u,
		],
		[
			"more bytes than its record allows",
			() => {
				const whole = compactBdiff(imageBytes, ranges);
				return { compact: whole, imageBytes, maxRawBytes: whole.byteLength - 1 };
			},
			/holds more than the \d+ bytes its record allows/u,
		],
	];

	for (const [what, make, pattern] of refusals) {
		test(`refuses an object with ${what} and leaves no image behind`, async () => {
			const dir = tempDir();
			const { compact, imageBytes: size, maxRawBytes } = make();
			await assert.rejects(
				build(dir, compact, size, "bdiff", maxRawBytes ?? compact.byteLength),
				corruptWith(pattern),
			);
			const left = existsSync(join(dir, "cache")) ? readdirSync(join(dir, "cache")) : [];
			assert.deepEqual(left, []);
		});
	}

	test("creates nothing when the header is refused", async () => {
		const dir = tempDir();
		await assert.rejects(
			build(dir, compactBdiff(imageBytes + KIB4, ranges), imageBytes),
			corruptWith(/describes a/u),
		);
		assert.equal(existsSync(join(dir, "cache")), false);
	});

	test("refuses a compressed object that is not zstd", async () => {
		const dir = tempDir();
		const compactPath = join(dir, "base.bdiff.zst");
		writeFileSync(compactPath, randomBytes(1000));
		await assert.rejects(
			writeImageFromCompactBase(compactPath, join(dir, "image.tmp"), {
				encoding: "bdiff+zstd",
				imageBytes,
				maxRawBytes: 1 << 20,
				source: "Base object",
			}),
			corruptWith(/^Base object could not be decompressed: /u),
		);
		assert.equal(existsSync(join(dir, "image.tmp")), false);
	});
});
