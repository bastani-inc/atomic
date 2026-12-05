import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, test, vi } from "vitest";
import { compressFileZstd, decompressFileZstd } from "../../packages/coding-agent/src/core/snapshots/index.js";

const fixedUuid = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("node:crypto", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:crypto")>();
	return {
		...real,
		randomUUID: (...args: Parameters<typeof real.randomUUID>) => fixedUuid.value ?? real.randomUUID(...args),
	};
});

const tempDirs: string[] = [];

afterEach(() => {
	fixedUuid.value = undefined;
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-zstd-cleanup-"));
	tempDirs.push(dir);
	return dir;
}

function text(bytes: number): Buffer {
	return Buffer.from("alpha bravo charlie delta echo foxtrot\n".repeat(Math.ceil(bytes / 39)).slice(0, bytes));
}

/**
 * Aborts as soon as the temporary output file is first written, which for a one-segment input is
 * the last write, and records whether the destination already existed at that moment.
 */
function abortOnFirstWrite(dir: string): { readonly signal: AbortSignal; readonly outcome: () => string } {
	const controller = new AbortController();
	let state = "not aborted";
	const watcher = watch(dir, (event, name) => {
		if (event === "change" && typeof name === "string" && name.endsWith(".tmp") && !controller.signal.aborted) {
			state = existsSync(join(dir, "out.bin")) ? "aborted after publication" : "aborted before publication";
			controller.abort(new Error("caller stopped"));
			watcher.close();
		}
	});
	return {
		signal: controller.signal,
		outcome: () => {
			watcher.close();
			return state;
		},
	};
}

describe.skipIf(process.platform !== "linux")("zstd files stopped after the last write", () => {
	test("compression stopped after its last write never publishes the output", async () => {
		const dir = makeTempDir();
		const outDir = join(dir, "out");
		mkdirSync(outDir);
		writeFileSync(join(dir, "raw.bin"), text(64 * 1024));
		const { signal, outcome } = abortOnFirstWrite(outDir);

		const result = await compressFileZstd(join(dir, "raw.bin"), join(outDir, "out.bin"), { signal }).then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		assert.equal(outcome(), "aborted before publication");
		assert.equal(result, "caller stopped");
		assert.deepEqual(readdirSync(outDir), []);
	});

	test("decompression stopped after its last write never publishes the output", async () => {
		const dir = makeTempDir();
		const outDir = join(dir, "out");
		mkdirSync(outDir);
		const raw = text(64 * 1024);
		writeFileSync(join(dir, "raw.zst"), zstdCompressSync(raw));
		const { signal, outcome } = abortOnFirstWrite(outDir);

		const result = await decompressFileZstd(join(dir, "raw.zst"), join(outDir, "out.bin"), {
			maxOutputBytes: raw.byteLength,
			signal,
		}).then(
			() => "resolved",
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);

		assert.equal(outcome(), "aborted before publication");
		assert.equal(result, "caller stopped");
		assert.deepEqual(readdirSync(outDir), []);
	});
});

describe("zstd file options and temporary names", () => {
	test("refuses a worker count that is not a positive whole number, before touching any file", async () => {
		const dir = makeTempDir();
		writeFileSync(join(dir, "raw.bin"), text(4096));
		for (const workers of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
			const outDir = join(dir, `out-${String(workers)}`);
			await assert.rejects(
				compressFileZstd(join(dir, "raw.bin"), join(outDir, "raw.zst"), { workers }),
				(error) =>
					error instanceof RangeError &&
					error.message === `zstd workers must be a positive whole number (got ${workers}).`,
			);
			assert.equal(existsSync(outDir), false);
		}
	});

	test("leaves an existing file alone when its name collides with the temporary name", async () => {
		const dir = makeTempDir();
		const raw = text(4096);
		writeFileSync(join(dir, "raw.bin"), raw);
		writeFileSync(join(dir, "raw.zst"), zstdCompressSync(raw));
		const outDir = join(dir, "out");
		mkdirSync(outDir);
		fixedUuid.value = "00000000-0000-4000-8000-000000000000";
		const squatted = [
			join(outDir, `.atomic-zst-${process.pid}-${fixedUuid.value}.tmp`),
			join(outDir, `.atomic-unzst-${process.pid}-${fixedUuid.value}.tmp`),
		];
		for (const path of squatted) {
			writeFileSync(path, "someone else's file");
		}

		await assert.rejects(compressFileZstd(join(dir, "raw.bin"), join(outDir, "a.zst")), { code: "EEXIST" });
		await assert.rejects(
			decompressFileZstd(join(dir, "raw.zst"), join(outDir, "b.bin"), { maxOutputBytes: raw.byteLength }),
			{ code: "EEXIST" },
		);
		for (const path of squatted) {
			assert.equal(readFileSync(path, "utf8"), "someone else's file");
		}
		assert.equal(existsSync(join(outDir, "a.zst")), false);
		assert.equal(existsSync(join(outDir, "b.bin")), false);
	});
});
