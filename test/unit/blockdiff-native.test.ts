import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	blockdiffApply,
	blockdiffBlockHashes,
	blockdiffCreate,
	blockdiffProbe,
	blockdiffView,
} from "@bastani/atomic-natives";
import { afterEach, describe, test } from "vitest";
import { spawnSyncCollect } from "../helpers/runtime.js";

const createdDirs: string[] = [];

function makeTempDir(prefix: string, baseDir = tmpdir()): string {
	const dir = mkdtempSync(join(baseDir, prefix));
	createdDirs.push(dir);
	return dir;
}

function sha256(data: Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

function writeU64LE(buf: Buffer, offset: number, value: bigint): void {
	buf.writeBigUInt64LE(value, offset);
}

afterEach(() => {
	while (createdDirs.length > 0) {
		const dir = createdDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("blockdiff native bindings", () => {
	test("probes capabilities of a directory and recommends a valid engine", async () => {
		const dir = makeTempDir("atomic-blockdiff-probe-");
		const cap = await blockdiffProbe(dir);
		assert.equal(cap.blockSize, 4096);
		assert.ok(cap.clusterSize >= 512);
		assert.ok(["metadata-only", "clone-base", "content"].includes(cap.recommendedEngine));
		assert.equal(typeof cap.platform, "string");
		assert.equal(typeof cap.fsType, "string");
		if (process.platform === "darwin" && cap.fsType.toLowerCase() === "apfs") {
			assert.equal(cap.wholeFileClone, true);
			assert.equal(cap.recommendedEngine, "clone-base");
		}
	});

	test("round-trips unaligned, empty, sparse, grown, shrunk, and block-hashed files", async () => {
		const dir = makeTempDir("atomic-blockdiff-rt-");

		// 1. Empty target (0 bytes)
		const emptyTarget = join(dir, "empty.bin");
		const emptyBdiff = join(dir, "empty.bdiff");
		const emptyOut = join(dir, "empty.out");
		writeFileSync(emptyTarget, Buffer.alloc(0));
		const emptyCreated = await blockdiffCreate({
			bdiffOutput: emptyBdiff,
			targetFile: emptyTarget,
			engine: "content",
		});
		assert.equal(emptyCreated.targetSize, 0);
		assert.equal(emptyCreated.rangeCount, 0);
		assert.equal(emptyCreated.bdiffFileBytes, 4096);
		// Pre-populate output with stale data to verify unconditional truncation (bug B3)
		writeFileSync(emptyOut, Buffer.alloc(8192, 0x78));
		await blockdiffApply({ bdiffInput: emptyBdiff, targetFile: emptyOut });
		assert.equal(readFileSync(emptyOut).byteLength, 0);

		// 2. Unaligned target against unaligned base (bug B2 / U1) + block-hash diffing
		const base = join(dir, "base.bin");
		const target = join(dir, "target.bin");
		const bdiff = join(dir, "delta.bdiff");
		const bdiffFromHashes = join(dir, "delta-hashed.bdiff");
		const restored = join(dir, "restored.bin");

		const baseBytes = Buffer.alloc(10_000, 0x41);
		baseBytes.fill(0x42, 4096, 8192);
		writeFileSync(base, baseBytes);

		const targetBytes = Buffer.concat([baseBytes, Buffer.from("extra-unaligned-tail")]);
		targetBytes[5000] = 0x5a;
		writeFileSync(target, targetBytes);

		const created = await blockdiffCreate({
			bdiffOutput: bdiff,
			targetFile: target,
			baseFile: base,
			engine: "content",
		});
		assert.equal(created.engine, "content");
		assert.equal(created.targetSize, targetBytes.byteLength);
		assert.equal(created.baseSize, baseBytes.byteLength);

		const hashes = await blockdiffBlockHashes(base);
		assert.equal(hashes.fileSize, baseBytes.byteLength);
		assert.equal(hashes.blockSize, 4096);
		assert.equal(hashes.blockCount, 3);
		assert.equal(hashes.fileSha256, sha256(baseBytes));
		assert.equal(hashes.blockHashes.byteLength, 3 * 32);

		const hashedCreated = await blockdiffCreate({
			bdiffOutput: bdiffFromHashes,
			targetFile: target,
			engine: "content",
			baseBlockHashes: hashes.blockHashes,
			baseSize: hashes.fileSize,
		});
		assert.equal(hashedCreated.rangeCount, created.rangeCount);
		assert.deepEqual(readFileSync(bdiff), readFileSync(bdiffFromHashes));

		// Pre-populate restored with longer stale data
		writeFileSync(restored, Buffer.alloc(24_576, 0x58));
		const applied = await blockdiffApply({
			bdiffInput: bdiff,
			targetFile: restored,
			baseFile: base,
			expectedBaseSha256: hashes.fileSha256,
		});
		assert.equal(applied.targetSize, targetBytes.byteLength);
		assert.deepEqual(readFileSync(restored), targetBytes);

		// 3. View inspects .bdiff header and supports hex offset filtering
		const view = await blockdiffView(bdiff, "0x1000");
		assert.equal(view.kind, "bdiff");
		assert.equal(view.targetSize, targetBytes.byteLength);
		assert.equal(view.baseSize, baseBytes.byteLength);
		assert.ok(view.formatted.includes("BDiff File:"));
		assert.ok(view.formatted.includes(">0:"));

		// 4. Shrinking target against larger base
		const shrunk = join(dir, "shrunk.bin");
		const shrunkBdiff = join(dir, "shrunk.bdiff");
		const shrunkOut = join(dir, "shrunk.out");
		const shrunkBytes = baseBytes.subarray(0, 300);
		writeFileSync(shrunk, shrunkBytes);
		await blockdiffCreate({ bdiffOutput: shrunkBdiff, targetFile: shrunk, baseFile: base, engine: "content" });
		await blockdiffApply({ bdiffInput: shrunkBdiff, targetFile: shrunkOut, baseFile: base });
		assert.deepEqual(readFileSync(shrunkOut), shrunkBytes);
	});

	test("rejects corrupt, hostile, and wrong-base inputs without modifying the target", async () => {
		const dir = makeTempDir("atomic-blockdiff-corrupt-");
		const base = join(dir, "base.bin");
		const target = join(dir, "target.bin");
		const sentinel = Buffer.from("untouched-existing-target-data");
		writeFileSync(base, Buffer.alloc(8192, 0x41));
		writeFileSync(target, sentinel);

		// Hostile .bdiff cases
		const hostileCases: Array<{ name: string; bytes: Buffer }> = [
			{
				name: "bad-magic",
				bytes: (() => {
					const b = Buffer.alloc(4096);
					b.write("NOTBDIFF", 0, "ascii");
					return b;
				})(),
			},
			{
				name: "dos-huge-count",
				bytes: (() => {
					const b = Buffer.alloc(4096);
					b.write("BDIFFv1\0", 0, "ascii");
					writeU64LE(b, 8, 4096n);
					writeU64LE(b, 24, 0xffffffffffffffffn);
					return b;
				})(),
			},
			{
				name: "range-past-target-size",
				bytes: (() => {
					const b = Buffer.alloc(8192);
					b.write("BDIFFv1\0", 0, "ascii");
					writeU64LE(b, 8, 4096n);
					writeU64LE(b, 16, 4096n);
					writeU64LE(b, 24, 1n);
					writeU64LE(b, 32, 1048576n);
					writeU64LE(b, 40, 4096n);
					return b;
				})(),
			},
			{
				name: "overlapping-ranges",
				bytes: (() => {
					const b = Buffer.alloc(4096 + 8192);
					b.write("BDIFFv1\0", 0, "ascii");
					writeU64LE(b, 8, 16384n);
					writeU64LE(b, 16, 8192n);
					writeU64LE(b, 24, 2n);
					writeU64LE(b, 32, 4096n);
					writeU64LE(b, 40, 4096n);
					writeU64LE(b, 48, 4096n);
					writeU64LE(b, 56, 4096n);
					return b;
				})(),
			},
			{
				name: "truncated-data",
				bytes: (() => {
					const b = Buffer.alloc(4096 + 4095);
					b.write("BDIFFv1\0", 0, "ascii");
					writeU64LE(b, 8, 8192n);
					writeU64LE(b, 16, 8192n);
					writeU64LE(b, 24, 1n);
					writeU64LE(b, 32, 0n);
					writeU64LE(b, 40, 4096n);
					return b;
				})(),
			},
		];

		for (const { name, bytes } of hostileCases) {
			const badFile = join(dir, `${name}.bdiff`);
			writeFileSync(badFile, bytes);
			await assert.rejects(
				() => blockdiffApply({ bdiffInput: badFile, targetFile: target, baseFile: base }),
				/\[CORRUPT\]/,
				`${name} apply must reject with [CORRUPT]`,
			);
			await assert.rejects(() => blockdiffView(badFile), /\[CORRUPT\]/, `${name} view must reject with [CORRUPT]`);
			assert.deepEqual(readFileSync(target), sentinel, `${name} must not modify target`);
		}

		// Valid .bdiff with wrong base size and wrong base hash
		const validTarget = join(dir, "valid-target.bin");
		const validBdiff = join(dir, "valid.bdiff");
		const wrongSizeBase = join(dir, "wrong-size-base.bin");
		const wrongHashBase = join(dir, "wrong-hash-base.bin");
		writeFileSync(validTarget, Buffer.alloc(8192, 0x42));
		writeFileSync(wrongSizeBase, Buffer.alloc(4096, 0x41));
		writeFileSync(wrongHashBase, Buffer.alloc(8192, 0x57));
		await blockdiffCreate({ bdiffOutput: validBdiff, targetFile: validTarget, baseFile: base, engine: "content" });

		await assert.rejects(
			() => blockdiffApply({ bdiffInput: validBdiff, targetFile: target, baseFile: wrongSizeBase }),
			/\[BASE_SIZE_MISMATCH\]/,
		);
		await assert.rejects(
			() => blockdiffApply({ bdiffInput: validBdiff, targetFile: target }),
			/\[BASE_SIZE_MISMATCH\]/,
		);
		await assert.rejects(
			() =>
				blockdiffApply({
					bdiffInput: validBdiff,
					targetFile: target,
					baseFile: wrongHashBase,
					expectedBaseSha256: sha256(readFileSync(base)),
				}),
			/\[BASE_HASH_MISMATCH\]/,
		);
		assert.deepEqual(readFileSync(target), sentinel);
	});

	test("runs metadata-only reflink diff, hole preservation, and unaligned EOF on XFS when ATOMIC_BLOCKDIFF_XFS_DIR is set", async () => {
		const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
		if (!xfsRoot) return;
		assert.equal(process.platform, "linux");

		mkdirSync(xfsRoot, { recursive: true });
		const dir = makeTempDir("atomic-blockdiff-xfs-", xfsRoot);
		const cap = await blockdiffProbe(dir);
		assert.equal(cap.fsType, "xfs");
		assert.equal(cap.blockMap, true);
		assert.equal(cap.wholeFileClone, true);
		assert.equal(cap.rangeClone, true);
		assert.equal(cap.recommendedEngine, "metadata-only");

		// Base = 3 blocks of 'A'; target = reflink clone with middle block punched to a hole
		const base = join(dir, "base.img");
		const target = join(dir, "target.img");
		const bdiff = join(dir, "hole.bdiff");
		const restored = join(dir, "restored.img");

		writeFileSync(base, Buffer.alloc(12_288, 0x41));
		const cp = spawnSyncCollect(["cp", "--reflink=always", base, target]);
		assert.equal(cp.exitCode, 0, cp.stderr.toString());
		const punch = spawnSyncCollect(["fallocate", "-p", "-o", "4096", "-l", "4096", target]);
		assert.equal(punch.exitCode, 0, punch.stderr.toString());

		const created = await blockdiffCreate({
			bdiffOutput: bdiff,
			targetFile: target,
			baseFile: base,
			engine: "auto",
		});
		assert.equal(created.engine, "metadata-only");
		assert.equal(created.sharedExtentsFound, true);
		assert.equal(created.rangeCount, 1);
		assert.equal(created.diffDataBytes, 4096);

		const applied = await blockdiffApply({
			bdiffInput: bdiff,
			targetFile: restored,
			baseFile: base,
		});
		assert.equal(applied.usedReflink, true);
		assert.deepEqual(readFileSync(restored), readFileSync(target));

		// View on regular file returns Linux FIEMAP extents
		const extView = await blockdiffView(restored);
		assert.equal(extView.kind, "extents");
		assert.ok((extView.extents?.length ?? 0) >= 2);
		assert.ok(extView.extents!.some((ext) => ext.shared));

		// SIGKILL during a large apply leaves no temp files behind (O_TMPFILE on Linux + reaper)
		const bigBase = join(dir, "big-base.img");
		const bigTarget = join(dir, "big-target.img");
		const bigBdiff = join(dir, "big.bdiff");
		const bigOut = join(dir, "big-out.img");
		writeFileSync(bigBase, Buffer.alloc(4 * 1024 * 1024, 0x11));
		writeFileSync(bigTarget, Buffer.alloc(4 * 1024 * 1024, 0x22));
		await blockdiffCreate({
			bdiffOutput: bigBdiff,
			targetFile: bigTarget,
			baseFile: bigBase,
			engine: "content",
			verify: true,
		});
		// Plant a dead-PID sibling temp file and confirm the next apply reaps it
		const orphan = join(dir, ".blockdiff-apply-99999999-0-abcdef.tmp");
		writeFileSync(orphan, Buffer.from("orphan"));
		await blockdiffApply({ bdiffInput: bigBdiff, targetFile: bigOut, baseFile: bigBase });
		const leftovers = readdirSync(dir).filter((name) => name.startsWith(".blockdiff-") && name.endsWith(".tmp"));
		assert.deepEqual(leftovers, []);
	});
});
