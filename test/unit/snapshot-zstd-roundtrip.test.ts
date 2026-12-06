import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { constants as zlibConstants, zstdCompress } from "node:zlib";
import { afterEach, describe, test } from "vitest";
import {
	compressFileZstd,
	decompressFileZstd,
	isSnapshotError,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const MiB = 1024 * 1024;
const zstdCompressAsync = promisify(zstdCompress);
const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-zstd-roundtrip-"));
	tempDirs.push(dir);
	return dir;
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function nextRandom(state: { value: number }): number {
	state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0;
	return state.value;
}

/** Text that compresses well but takes zstd real work, like source files and logs in a disk image. */
function textLike(bytes: number, seed: number): Buffer {
	const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];
	const out = Buffer.alloc(bytes);
	const state = { value: seed };
	let offset = 0;
	while (offset < bytes) {
		const r = nextRandom(state);
		const word = `${words[r >>> 29]}${(r & 0xff).toString(16)}${(r >>> 8) & 3 ? " " : "\n"}`;
		offset += out.write(word, offset);
	}
	return out;
}

/** Text, zero runs and incompressible bytes mixed in random-length runs, like a disk image with holes. */
function mixed(bytes: number, seed: number): Buffer {
	const out = Buffer.alloc(bytes);
	const state = { value: seed };
	let offset = 0;
	while (offset < bytes) {
		const r = nextRandom(state);
		const length = Math.min(bytes - offset, 1 + (r % (256 * 1024)));
		const kind = r >>> 30;
		if (kind === 1) {
			textLike(length, r).copy(out, offset);
		} else if (kind === 2) {
			for (let i = 0; i < length; i += 1) {
				out[offset + i] = nextRandom(state) & 0xff;
			}
		}
		offset += length;
	}
	return out;
}

function leftovers(dir: string): string[] {
	return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

async function roundTrip(
	dir: string,
	raw: Buffer,
	options: { readonly level?: number; readonly workers?: number },
): Promise<void> {
	const src = join(dir, "raw.bin");
	const zst = join(dir, "raw.bin.zst");
	const back = join(dir, "back.bin");
	writeFileSync(src, raw);

	const compressed = await compressFileZstd(src, zst, options);
	const written = readFileSync(zst);
	const label = `size ${raw.byteLength}, level ${options.level ?? "default"}, workers ${options.workers ?? "default"}`;
	assert.deepEqual(compressed, { size: written.byteLength, sha256: sha256(written) }, label);

	const restored = await decompressFileZstd(zst, back, {
		maxOutputBytes: raw.byteLength,
		expectedRawSha256: sha256(raw),
	});
	assert.deepEqual(restored, { size: raw.byteLength, sha256: sha256(raw) }, label);
	assert.ok(readFileSync(back).equals(raw), label);
	assert.deepEqual(leftovers(dir), [], label);
	rmSync(zst);
	rmSync(back);
}

describe("zstd file compression round trip", () => {
	test("compresses a 16 MiB text-heavy file with one or two workers and restores it byte for byte", async () => {
		const dir = makeTempDir();
		const raw = textLike(16 * MiB, 7);
		for (const workers of [1, 2, 4]) {
			await roundTrip(dir, raw, { level: 1, workers });
		}
	});

	test("restores every size around read and segment boundaries exactly, for every worker count", async () => {
		const dir = makeTempDir();
		const sizes = [
			0,
			1,
			2,
			64 * 1024 - 1,
			64 * 1024,
			64 * 1024 + 1,
			MiB + 3,
			8 * MiB - 1,
			8 * MiB,
			8 * MiB + 1,
			16 * MiB + 1,
			24 * MiB + 4097,
		];
		for (const [index, size] of sizes.entries()) {
			const raw = mixed(size, 1000 + index);
			for (const workers of [1, 2, 4, 8]) {
				await roundTrip(dir, raw, { workers });
			}
		}
	});

	test("restores exactly at fast, default and high compression levels", async () => {
		const dir = makeTempDir();
		const cases: ReadonlyArray<{ readonly size: number; readonly level: number }> = [
			{ size: 9 * MiB + 17, level: 1 },
			{ size: 9 * MiB + 17, level: 3 },
			{ size: 9 * MiB + 17, level: -5 },
			{ size: 300 * 1024 + 5, level: 19 },
		];
		for (const [index, { size, level }] of cases.entries()) {
			const raw = mixed(size, 2000 + index);
			for (const workers of [1, 3]) {
				await roundTrip(dir, raw, { level, workers });
			}
		}
	});

	test("writes one independent frame per 8 MiB of input and nothing after the last one", async () => {
		const dir = makeTempDir();
		const level = { params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 } };
		const cases: ReadonlyArray<{
			readonly name: string;
			readonly raw: Buffer;
			readonly segments: readonly Buffer[];
		}> = (() => {
			const exact = mixed(8 * MiB, 6000);
			const twoAndABit = mixed(16 * MiB + 5, 6001);
			return [
				{ name: "empty", raw: Buffer.alloc(0), segments: [Buffer.alloc(0)] },
				{ name: "exactly 8 MiB", raw: exact, segments: [exact] },
				{
					name: "16 MiB and 5 bytes",
					raw: twoAndABit,
					segments: [
						twoAndABit.subarray(0, 8 * MiB),
						twoAndABit.subarray(8 * MiB, 16 * MiB),
						twoAndABit.subarray(16 * MiB),
					],
				},
			];
		})();
		for (const { name, raw, segments } of cases) {
			const src = join(dir, "raw.bin");
			writeFileSync(src, raw);
			await compressFileZstd(src, join(dir, "raw.zst"), { workers: 2 });
			const expected = Buffer.concat(
				await Promise.all(segments.map((segment) => zstdCompressAsync(segment, level))),
			);
			assert.ok(readFileSync(join(dir, "raw.zst")).equals(expected), name);
		}
	});

	test("writes the same bytes whatever the worker count", async () => {
		const dir = makeTempDir();
		const src = join(dir, "raw.bin");
		writeFileSync(src, mixed(17 * MiB + 9, 3000));
		const one = await compressFileZstd(src, join(dir, "one.zst"), { workers: 1 });
		const four = await compressFileZstd(src, join(dir, "four.zst"), { workers: 4 });
		assert.deepEqual(four, one);
	});

	test("refuses to keep output when the input does not match the expected raw digest", async () => {
		const dir = makeTempDir();
		const raw = mixed(9 * MiB, 4000);
		const src = join(dir, "raw.bin");
		writeFileSync(src, raw);
		const outDir = join(dir, "out");
		const wrong = "1".repeat(64);

		await assert.rejects(
			compressFileZstd(src, join(outDir, "raw.zst"), { expectedRawSha256: wrong }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "corrupt" &&
				error.retryable === false &&
				error.message ===
					`The .bdiff file changed while it was being compressed (expected SHA-256 ${wrong}, read ${sha256(raw)}); nothing was written.`,
		);
		assert.equal(existsSync(join(outDir, "raw.zst")), false);
		assert.deepEqual(leftovers(outDir), []);

		const kept = await compressFileZstd(src, join(outDir, "raw.zst"), { expectedRawSha256: sha256(raw) });
		assert.equal(kept.sha256, sha256(readFileSync(join(outDir, "raw.zst"))));
	});

	test("leaves no output or temporary file when stopped while compressing", async () => {
		const dir = makeTempDir();
		const src = join(dir, "raw.bin");
		const block = textLike(MiB, 5000);
		writeFileSync(src, Buffer.concat(Array.from({ length: 48 }, () => block)));
		const outDir = join(dir, "out");
		mkdirSync(outDir);
		const controller = new AbortController();
		const reason = new Error("caller stopped");
		let publishedBeforeAbort: boolean | undefined;
		const watcher = watch(outDir, (_event, name) => {
			if (typeof name === "string" && name.endsWith(".tmp") && !controller.signal.aborted) {
				publishedBeforeAbort = existsSync(join(outDir, "raw.zst"));
				controller.abort(reason);
			}
		});

		const outcome = await compressFileZstd(src, join(outDir, "raw.zst"), {
			workers: 1,
			signal: controller.signal,
		}).then(
			() => "resolved" as const,
			(error: unknown) => error,
		);
		watcher.close();

		if (publishedBeforeAbort === false) {
			assert.equal(outcome, reason);
			assert.deepEqual(readdirSync(outDir), []);
		} else {
			assert.equal(outcome, "resolved");
			assert.deepEqual(readdirSync(outDir), ["raw.zst"]);
		}
	});

	test("leaves no output or temporary file when the input cannot be read", async () => {
		const dir = makeTempDir();
		const outDir = join(dir, "out");
		await assert.rejects(compressFileZstd(join(dir, "missing.bin"), join(outDir, "raw.zst")), { code: "ENOENT" });
		assert.equal(existsSync(join(outDir, "raw.zst")), false);
		assert.deepEqual(leftovers(outDir), []);
	});
});
