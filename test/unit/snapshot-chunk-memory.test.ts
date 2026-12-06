import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { afterAll, describe, test } from "vitest";
import { dataObjectKey, openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { bucketFromV3Chunk, reassembleBdiffFromBuckets } from "../../packages/coding-agent/src/core/snapshots/index.js";

/**
 * A stored snapshot can name chunks as large as the chunk size allows. Reassembling them must stream each
 * chunk through a small buffer, so peak memory stays far below the chunks' total size (reading them whole
 * grows it by several hundred MiB). This file holds only this test, so no other test in the same process
 * adds to the peak it measures.
 */

const MIB = 1024 * 1024;
const caseRoots: string[] = [];
afterAll(() => {
	for (const dir of caseRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Linux lets a process reset its own peak resident size, which makes the peak of one call measurable. */
function canMeasurePeakMemory(): boolean {
	if (process.platform !== "linux") return false;
	try {
		writeFileSync("/proc/self/clear_refs", "5");
		return true;
	} catch {
		return false;
	}
}

function residentBytes(field: "VmRSS" | "VmHWM"): number {
	const match = new RegExp(`${field}:\\s+(\\d+) kB`, "u").exec(readFileSync("/proc/self/status", "utf8"));
	return Number(match?.[1] ?? 0) * 1024;
}

describe("reassembling stored chunks", () => {
	test.skipIf(!canMeasurePeakMemory())(
		"reassembling four 64 MiB chunks keeps peak memory well below their total size",
		async () => {
			const chunkSize = 64 * MIB;
			const root = mkdtempSync(join(tmpdir(), "snap-hostile-chunks-"));
			caseRoots.push(root);
			const storeDir = join(root, "store");
			const zeros = zstdCompressSync(Buffer.alloc(chunkSize, 0));
			const zerosDigest = sha(zeros);
			mkdirSync(join(storeDir, "data", "sha256", zerosDigest.slice(0, 2)), { recursive: true });
			writeFileSync(join(storeDir, dataObjectKey(zerosDigest)), zeros);
			const rawDigest = sha(Buffer.alloc(chunkSize, 0));
			const chunks = [0, 1, 2, 3].map((bucket) => ({
				bucket,
				ranges: [{ offset: bucket * chunkSize, length: chunkSize }],
				dataKey: dataObjectKey(zerosDigest),
				dataSha256: zerosDigest,
				dataBytes: zeros.byteLength,
				encoding: "zstd" as const,
				rawSha256: rawDigest,
				rawBytes: chunkSize,
			}));
			const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString() });
			try {
				const rssBefore = residentBytes("VmRSS");
				writeFileSync("/proc/self/clear_refs", "5");
				await reassembleBdiffFromBuckets(store, {
					targetSize: 4 * chunkSize,
					baseSize: 4 * chunkSize,
					chunkSizeBytes: chunkSize,
					buckets: chunks.map((c) => bucketFromV3Chunk(c, 1)),
					outBdiffPath: join(root, "out.bdiff"),
				});
				const growth = residentBytes("VmHWM") - rssBefore;
				assert.ok(
					growth < 2 * chunkSize,
					`peak memory grew by ${Math.round(growth / MIB)} MiB while reassembling ${(4 * chunkSize) / MIB} MiB of chunks`,
				);
			} finally {
				await store.close();
			}
		},
		120_000,
	);
});
