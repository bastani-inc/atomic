import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants as zlibConstants, zstdCompressSync } from "node:zlib";
import { afterEach, describe, test, vi } from "vitest";
import {
	compressFileZstd,
	decompressFileZstd,
	sha256FileStreaming,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const fixedUuid = vi.hoisted(() => ({ value: undefined as string | undefined }));
const handleHook = vi.hoisted(() => ({
	fn: undefined as ((path: string, handle: FileHandle) => void) | undefined,
}));

vi.mock("node:crypto", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:crypto")>();
	return {
		...real,
		randomUUID: (...args: Parameters<typeof real.randomUUID>) => fixedUuid.value ?? real.randomUUID(...args),
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...real,
		open: async (...args: Parameters<typeof real.open>) => {
			const handle = await real.open(...args);
			handleHook.fn?.(String(args[0]), handle);
			return handle;
		},
	};
});

const tempDirs: string[] = [];

afterEach(() => {
	fixedUuid.value = undefined;
	handleHook.fn = undefined;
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

describe("zstd compression and decompression stop checks and worker bound", () => {
	test("decompression never publishes the output when the caller stops after the stream finishes and before rename", async () => {
		const dir = makeTempDir();
		const outDir = join(dir, "out");
		mkdirSync(outDir);
		const raw = text(64 * 1024);
		writeFileSync(join(dir, "raw.zst"), zstdCompressSync(raw));

		const controller = new AbortController();
		const reason = new Error("stopped during close");
		let abortedOnClose = false;
		handleHook.fn = (path, handle) => {
			if (path.endsWith(".tmp") && !abortedOnClose) {
				const origClose = handle.close.bind(handle);
				handle.close = async () => {
					await origClose();
					abortedOnClose = true;
					controller.abort(reason);
				};
			}
		};

		await assert.rejects(
			decompressFileZstd(join(dir, "raw.zst"), join(outDir, "out.bin"), {
				maxOutputBytes: raw.byteLength,
				signal: controller.signal,
			}),
			(error) => error === reason,
		);

		assert.equal(abortedOnClose, true);
		assert.deepEqual(readdirSync(outDir), []);
	});

	test("compression stops with the caller's reason before reading the next segment when aborted", async () => {
		const dir = makeTempDir();
		const outDir = join(dir, "out");
		mkdirSync(outDir);
		const rawPath = join(dir, "raw.bin");
		writeFileSync(rawPath, "");

		const controller = new AbortController();
		const reason = new Error("stopped before next read");
		let readCalls = 0;
		handleHook.fn = (path, handle) => {
			if (path !== rawPath) return;
			handle.read = (async (buffer: Uint8Array, offset: number, length: number) => {
				readCalls += 1;
				if (readCalls === 1) {
					buffer.fill(0x61, offset, offset + length);
					controller.abort(reason);
					return { bytesRead: length, buffer };
				}
				const err = Object.assign(new Error("simulated read failure"), { code: "EIO" });
				throw err;
			}) as FileHandle["read"];
		};

		await assert.rejects(
			compressFileZstd(rawPath, join(outDir, "out.zst"), { workers: 2, signal: controller.signal }),
			(error) => error === reason,
		);

		assert.equal(readCalls, 1);
		assert.deepEqual(readdirSync(outDir), []);
	});

	test("compression stops with the caller's reason before writing a frame when aborted during compression", async () => {
		const dir = makeTempDir();
		const outDir = join(dir, "out");
		mkdirSync(outDir);
		const rawPath = join(dir, "raw.bin");
		writeFileSync(rawPath, text(64 * 1024));

		const controller = new AbortController();
		const reason = new Error("stopped before write");
		let writeCalls = 0;
		handleHook.fn = (path, handle) => {
			if (path === rawPath) {
				const origRead = handle.read.bind(handle);
				handle.read = (async (...args: Parameters<FileHandle["read"]>) => {
					const result = await origRead(...args);
					if (!controller.signal.aborted) controller.abort(reason);
					return result;
				}) as FileHandle["read"];
			} else if (path.endsWith(".tmp")) {
				handle.write = (async () => {
					writeCalls += 1;
					throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
				}) as FileHandle["write"];
			}
		};

		await assert.rejects(
			compressFileZstd(rawPath, join(outDir, "out.zst"), { workers: 1, signal: controller.signal }),
			(error) => error === reason,
		);

		assert.equal(writeCalls, 0);
		assert.deepEqual(readdirSync(outDir), []);
	});

	test("compression with one worker finishes the first segment before reading the second", async () => {
		const dir = makeTempDir();
		const outDir = join(dir, "out");
		mkdirSync(outDir);
		const rawPath = join(dir, "raw.bin");
		writeFileSync(rawPath, "");

		const diskFull = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
		let readCalls = 0;
		handleHook.fn = (path, handle) => {
			if (path === rawPath) {
				handle.read = (async (buffer: Uint8Array, offset: number, length: number) => {
					readCalls += 1;
					if (readCalls === 1) {
						buffer.fill(0x62, offset, offset + length);
						return { bytesRead: length, buffer };
					}
					throw Object.assign(new Error("simulated second-segment read failure"), { code: "EIO" });
				}) as FileHandle["read"];
			} else if (path.endsWith(".tmp")) {
				handle.write = (async () => {
					throw diskFull;
				}) as FileHandle["write"];
			}
		};

		await assert.rejects(
			compressFileZstd(rawPath, join(outDir, "out.zst"), { workers: 1 }),
			(error) => error === diskFull,
		);

		assert.equal(readCalls, 1);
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

describe("zstd files and hashing before any work", () => {
	test("an already aborted call rejects with the caller's reason before it opens the input", async () => {
		const dir = makeTempDir();
		const reason = new Error("caller stopped");
		const controller = new AbortController();
		controller.abort(reason);
		const missing = join(dir, "missing.bin");

		await assert.rejects(sha256FileStreaming(missing, controller.signal), (error) => error === reason);
		await assert.rejects(
			compressFileZstd(missing, join(dir, "out", "raw.zst"), { signal: controller.signal }),
			(error) => error === reason,
		);
		assert.deepEqual(readdirSync(join(dir, "out")), []);
	});
});

describe.skipIf(process.platform !== "linux")("zstd files and open descriptors", () => {
	test("closes every descriptor it opens, whether the call succeeds or fails", async () => {
		const dir = makeTempDir();
		const raw = text(256 * 1024);
		writeFileSync(join(dir, "raw.bin"), raw);
		writeFileSync(join(dir, "raw.zst"), zstdCompressSync(raw));
		writeFileSync(join(dir, "garbage.zst"), "this is not a zstd frame at all");
		const openDescriptors = (): number => readdirSync("/proc/self/fd").length;
		const before = openDescriptors();

		for (let round = 0; round < 10; round += 1) {
			await sha256FileStreaming(join(dir, "raw.bin"));
			await compressFileZstd(join(dir, "raw.bin"), join(dir, "out", `${round}.zst`));
			await decompressFileZstd(join(dir, "raw.zst"), join(dir, "out", `${round}.bin`), {
				maxOutputBytes: raw.byteLength,
			});
			await assert.rejects(
				compressFileZstd(join(dir, "raw.bin"), join(dir, "out", "bad.zst"), {
					expectedRawSha256: "3".repeat(64),
				}),
			);
			await assert.rejects(
				decompressFileZstd(join(dir, "garbage.zst"), join(dir, "out", "bad.bin"), { maxOutputBytes: 1024 }),
			);
		}

		assert.ok(openDescriptors() - before < 5, `descriptors grew from ${before} to ${openDescriptors()}`);
	});
});

describe("zstd decompression memory", () => {
	/** 18 MiB whose second half repeats the first, so only a window over 8 MiB can find the repeat. */
	function repeatingFarApart(): Buffer {
		const half = Buffer.alloc(9 * 1024 * 1024);
		for (let i = 0; i < half.length; i += 4) half.writeUInt32LE(Math.imul(i, 2654435761) >>> 0, i);
		return Buffer.concat([half, half]);
	}

	test("refuses a frame that asks for a window over 8 MiB, and decodes the same bytes framed with a smaller window", async () => {
		const dir = makeTempDir();
		const raw = repeatingFarApart();
		const level = { [zlibConstants.ZSTD_c_compressionLevel]: 1 };
		writeFileSync(
			join(dir, "wide.zst"),
			zstdCompressSync(raw, { params: { ...level, [zlibConstants.ZSTD_c_windowLog]: 25 } }),
		);
		writeFileSync(join(dir, "narrow.zst"), zstdCompressSync(raw, { params: level }));

		await assert.rejects(
			decompressFileZstd(join(dir, "wide.zst"), join(dir, "wide.bin"), { maxOutputBytes: raw.length }),
			/too much memory|window/iu,
		);
		assert.deepEqual(readdirSync(dir).sort(), ["narrow.zst", "wide.zst"]);

		const narrow = await decompressFileZstd(join(dir, "narrow.zst"), join(dir, "narrow.bin"), {
			maxOutputBytes: raw.length,
		});
		assert.equal(narrow.size, raw.length);
		assert.equal(narrow.sha256, createHash("sha256").update(raw).digest("hex"));
	});
});
