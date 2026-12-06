import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	BLOCK_DIGESTS_FILENAME,
	blockCountOf,
	deltaFromBlockDigests,
	forgetBlockDigests,
	readBlockDigests,
	writeBlockDigests,
} from "../../packages/coding-agent/src/core/snapshots/block-digests.js";

const BLOCK = 4096;

/** While `failWrite` is set, writing a file through a node:fs/promises handle fails with it. */
const writes = vi.hoisted(() => ({ failWrite: undefined as Error | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...original,
		open: async (...args: Parameters<typeof original.open>) => {
			const handle = await original.open(...args);
			return new Proxy(handle, {
				get(target, property) {
					if (property === "writeFile" && writes.failWrite !== undefined) {
						const error = writes.failWrite;
						return async () => {
							throw error;
						};
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
});
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function stateDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "snap-digests-"));
	dirs.push(dir);
	return dir;
}

function digest(label: string): Buffer {
	return createHash("sha256").update(label).digest();
}

const binding = { chain: "c1", generation: 3, snapshotId: "snap-3", manifestSha256: "a".repeat(64) };
const ranges = [
	{ offset: 0, length: 2 * BLOCK },
	{ offset: 5 * BLOCK, length: BLOCK },
];

describe("block digests kept for the head generation", () => {
	test("read back only for the generation they were written for and the ranges they describe", async () => {
		const dir = stateDir();
		const digests = Buffer.concat([digest("a"), digest("b"), digest("c")]);
		await writeBlockDigests(dir, binding, digests);
		if (process.platform !== "win32") assert.equal(statSync(join(dir, BLOCK_DIGESTS_FILENAME)).mode & 0o777, 0o600);

		assert.deepEqual(await readBlockDigests(dir, binding, ranges), digests);
		for (const other of [
			{ ...binding, chain: "c2" },
			{ ...binding, generation: 4 },
			{ ...binding, snapshotId: "snap-4" },
			{ ...binding, manifestSha256: "b".repeat(64) },
		]) {
			assert.equal(await readBlockDigests(dir, other, ranges), undefined, JSON.stringify(other));
		}
		assert.equal(await readBlockDigests(dir, binding, [{ offset: 0, length: BLOCK }]), undefined);
		assert.equal(await readBlockDigests(stateDir(), binding, ranges), undefined);
	});

	test("a damaged file reads as no digests", async () => {
		const dir = stateDir();
		await writeBlockDigests(dir, binding, Buffer.concat([digest("a"), digest("b"), digest("c")]));
		const path = join(dir, BLOCK_DIGESTS_FILENAME);
		const good = readFileSync(path);
		for (const bad of [
			Buffer.alloc(0),
			Buffer.from("not digests"),
			good.subarray(0, good.byteLength - 1),
			Buffer.concat([good, Buffer.alloc(1)]),
			Buffer.concat([good.subarray(0, 8), Buffer.from([0xff, 0xff, 0xff, 0x7f]), good.subarray(12)]),
		]) {
			writeFileSync(path, bad);
			assert.equal(await readBlockDigests(dir, binding, ranges), undefined);
		}
	});

	test("a header that is not JSON, or JSON but not an object, reads as no digests", async () => {
		const dir = stateDir();
		const path = join(dir, BLOCK_DIGESTS_FILENAME);
		const body = Buffer.concat([digest("a"), digest("b"), digest("c")]);
		for (const json of ["{", "null", "7", '"snap-3"', "[]", "true"]) {
			const header = Buffer.from(json, "utf8");
			const length = Buffer.alloc(4);
			length.writeUInt32LE(header.byteLength);
			writeFileSync(path, Buffer.concat([Buffer.from("ATBLKD1\n", "ascii"), length, header, body]));
			assert.equal(await readBlockDigests(dir, binding, ranges), undefined, json);
		}
	});

	test("forgetting removes the file, and a write that can't put its file in place leaves no temporary file", async () => {
		const dir = stateDir();
		await forgetBlockDigests(dir);
		await writeBlockDigests(dir, binding, Buffer.concat([digest("a"), digest("b"), digest("c")]));
		await forgetBlockDigests(dir);
		assert.deepEqual(readdirSync(dir), []);

		mkdirSync(join(dir, BLOCK_DIGESTS_FILENAME));
		await assert.rejects(writeBlockDigests(dir, binding, Buffer.concat([digest("a"), digest("b"), digest("c")])));
		assert.deepEqual(readdirSync(dir), [BLOCK_DIGESTS_FILENAME]);
	});

	test("a write that fails part way leaves no file behind and reports the failure", async () => {
		const dir = stateDir();
		const full = new Error("ENOSPC: no space left on device");
		writes.failWrite = full;
		try {
			await assert.rejects(
				writeBlockDigests(dir, binding, Buffer.concat([digest("a"), digest("b"), digest("c")])),
				(error) => error === full,
			);
		} finally {
			writes.failWrite = undefined;
		}
		assert.deepEqual(readdirSync(dir), []);
	});

	test("counts a partial last block as a block", () => {
		assert.equal(blockCountOf([]), 0);
		assert.equal(blockCountOf(ranges), 3);
		assert.equal(blockCountOf([{ offset: 0, length: BLOCK + 100 }]), 2);
	});
});

describe("finding the blocks that changed", () => {
	test("names blocks whose digest changed, blocks the head did not hold, and joins touching ones", () => {
		const oldRanges = [{ offset: 0, length: 4 * BLOCK }];
		const oldDigests = Buffer.concat(["0", "1", "2", "3"].map(digest));
		const newRanges = [
			{ offset: 0, length: 4 * BLOCK },
			{ offset: 6 * BLOCK, length: 2 * BLOCK },
		];
		const newDigests = Buffer.concat(["0", "x", "y", "3", "6", "7"].map(digest));
		assert.deepEqual(deltaFromBlockDigests(newRanges, newDigests, oldRanges, oldDigests).changed, [
			{ offset: BLOCK, length: 2 * BLOCK },
			{ offset: 6 * BLOCK, length: 2 * BLOCK },
		]);
		assert.deepEqual(deltaFromBlockDigests(oldRanges, oldDigests, oldRanges, oldDigests).changed, []);
		assert.deepEqual(deltaFromBlockDigests(oldRanges, oldDigests, [], Buffer.alloc(0)).changed, oldRanges);
	});

	test("compares a block only with the digest of the same image block", () => {
		// The head held blocks 2 and 3; the new diff holds blocks 1 and 2 with the head's digests shifted by one.
		const oldRanges = [{ offset: 2 * BLOCK, length: 2 * BLOCK }];
		const oldDigests = Buffer.concat([digest("p"), digest("q")]);
		const newRanges = [{ offset: BLOCK, length: 2 * BLOCK }];
		const newDigests = Buffer.concat([digest("p"), digest("q")]);
		assert.deepEqual(deltaFromBlockDigests(newRanges, newDigests, oldRanges, oldDigests).changed, [
			{ offset: BLOCK, length: 2 * BLOCK },
		]);
	});

	test("keeps the exact length of a changed partial last block", () => {
		const newRanges = [{ offset: 0, length: BLOCK + 100 }];
		const newDigests = Buffer.concat([digest("a"), digest("tail")]);
		const oldDigests = Buffer.concat([digest("a"), digest("old tail")]);
		assert.deepEqual(deltaFromBlockDigests(newRanges, newDigests, newRanges, oldDigests).changed, [
			{ offset: BLOCK, length: 100 },
		]);
	});
});
