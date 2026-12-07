import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

/** How many chunk rebuilds hold their bytes at once: from allocating the chunk's bytes to writing the rebuilt chunk. */
const rebuilds = vi.hoisted(() => ({ counting: false, holding: 0, most: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const writeFile = (async (...args: Parameters<typeof actual.writeFile>) => {
		await actual.writeFile(...args);
		if (rebuilds.counting && String(args[0]).includes("rebuilt-chunk-")) rebuilds.holding -= 1;
	}) as typeof actual.writeFile;
	return { ...actual, default: { ...actual, writeFile }, writeFile };
});

const { materializeSingleChunkFromBdiff, splitBdiffIntoAlignedChunks } = await import(
	"../../packages/coding-agent/src/core/snapshots/index.js"
);

const MIB = 1024 * 1024;
const dirs: string[] = [];

afterEach(() => {
	rebuilds.counting = false;
	vi.restoreAllMocks();
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A `.bdiff` of a 192 MiB image with one changed block in each 64 MiB bucket. */
function threeBucketBdiff(dir: string): string {
	const offsets = [0, 64 * MIB, 128 * MIB];
	const header = Buffer.alloc(4096);
	header.write("BDIFFv1\0", 0, "ascii");
	header.writeBigUInt64LE(BigInt(192 * MIB), 8);
	header.writeBigUInt64LE(BigInt(192 * MIB), 16);
	header.writeBigUInt64LE(BigInt(offsets.length), 24);
	offsets.forEach((offset, i) => {
		header.writeBigUInt64LE(BigInt(offset), 32 + i * 16);
		header.writeBigUInt64LE(4096n, 40 + i * 16);
	});
	const path = join(dir, "layer.bdiff");
	writeFileSync(path, Buffer.concat([header, ...offsets.map((_, i) => Buffer.alloc(4096, i + 1))]));
	return path;
}

describe("rebuilding chunks a save finds missing from storage", () => {
	test("holds no more chunk bytes at once than a split does, so whole 64 MiB chunks rebuild one at a time", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-chunk-rebuild-"));
		dirs.push(dir);
		const bdiff = threeBucketBdiff(dir);
		const split = await splitBdiffIntoAlignedChunks(bdiff, {
			tempDir: join(dir, "split"),
			chunkSizeBytes: 64 * MIB,
			compression: "zstd",
		});
		assert.equal(split.chunks.length, 3);
		mkdirSync(join(dir, "rebuilt"));
		// Each chunk as a full 64 MiB bucket of data: its bytes and their compressed copy take about 129 MiB.
		const alloc = Buffer.alloc.bind(Buffer);
		vi.spyOn(Buffer, "alloc").mockImplementation((size, ...rest) => {
			if (rebuilds.counting && size === 64 * MIB) {
				rebuilds.holding += 1;
				rebuilds.most = Math.max(rebuilds.most, rebuilds.holding);
			}
			return alloc(size, ...rest);
		});
		rebuilds.counting = true;
		await Promise.all(
			split.chunks.map((m) =>
				materializeSingleChunkFromBdiff(bdiff, { ...m.chunk, rawBytes: 64 * MIB }, 64 * MIB, join(dir, "rebuilt")),
			),
		);
		assert.equal(rebuilds.holding, 0);
		assert.equal(rebuilds.most, 1, "rebuilds that would pass 256 MiB together wait for each other");
	});
});
