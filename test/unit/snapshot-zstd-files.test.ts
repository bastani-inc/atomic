import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, test, vi } from "vitest";
import {
	compressFileZstd,
	DEFAULT_ZSTD_LEVEL,
	decompressFileZstd,
	isSnapshotError,
	sha256FdStreaming,
	sha256FileStreaming,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const tempDirs: string[] = [];
const openFds: number[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-zstd-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (openFds.length > 0) {
		try {
			closeSync(openFds.pop()!);
		} catch {}
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function sampleText(lines: number): Buffer {
	const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];
	const parts: string[] = [];
	let state = 7;
	for (let i = 0; i < lines; i += 1) {
		state = (state * 1103515245 + 12345) % 2147483648;
		const a = words[state % words.length]!;
		const b = words[Math.floor(state / 16) % words.length]!;
		parts.push(`${i % 97} ${a} ${b} ${a}-${b} ${(state % 1000).toString().padStart(3, "0")}\n`);
	}
	return Buffer.from(parts.join(""));
}

function leftoverTemps(dir: string): string[] {
	return readdirSync(dir).filter((name) => name.endsWith(".tmp"));
}

function isCorrupt(error: unknown): boolean {
	return isSnapshotError(error) && error.code === "corrupt" && error.retryable === false;
}

/** `promise`, or a failure naming `what` once `ms` have passed without it settling. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`${what} took more than ${ms} ms`)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

describe("streaming SHA-256", () => {
	test("reports the exact size and digest of a file and of an empty file", async () => {
		const dir = makeTempDir();
		const data = sampleText(5000);
		writeFileSync(join(dir, "data.bin"), data);
		writeFileSync(join(dir, "empty.bin"), "");

		assert.deepEqual(await sha256FileStreaming(join(dir, "data.bin")), {
			size: data.byteLength,
			sha256: sha256(data),
		});
		assert.deepEqual(await sha256FileStreaming(join(dir, "empty.bin")), { size: 0, sha256: sha256(Buffer.alloc(0)) });
	});

	test("hashes an open descriptor from its first byte and leaves it open", async () => {
		const dir = makeTempDir();
		const data = sampleText(3000);
		const path = join(dir, "data.bin");
		writeFileSync(path, data);
		const fd = openSync(path, "r");
		openFds.push(fd);
		readSync(fd, Buffer.alloc(100), 0, 100, null);

		const first = await sha256FdStreaming(fd);
		assert.deepEqual(first, { size: data.byteLength, sha256: sha256(data) });
		assert.equal(fstatSync(fd).size, data.byteLength);
		assert.deepEqual(await sha256FdStreaming(fd), first);
	});

	test("rejects with the caller's reason when the signal is already aborted", async () => {
		const dir = makeTempDir();
		const path = join(dir, "data.bin");
		writeFileSync(path, sampleText(10));
		const reason = new Error("caller stopped");
		const controller = new AbortController();
		controller.abort(reason);
		const fd = openSync(path, "r");
		openFds.push(fd);

		await assert.rejects(sha256FileStreaming(path, controller.signal), (error) => error === reason);
		await assert.rejects(sha256FdStreaming(fd, controller.signal), (error) => error === reason);
	});

	test("stops reading when the signal aborts mid-stream", async () => {
		const dir = makeTempDir();
		const path = join(dir, "data.bin");
		writeFileSync(path, sampleText(20000));
		const openReader = (): number => {
			const fd = openSync(path, "r");
			openFds.push(fd);
			return fd;
		};

		const fileAbort = new AbortController();
		const filePending = sha256FileStreaming(path, fileAbort.signal);
		const fileReason = new Error("file stopped");
		fileAbort.abort(fileReason);
		await assert.rejects(filePending, (error) => error === fileReason);

		const fdAbort = new AbortController();
		const fdPending = sha256FdStreaming(openReader(), fdAbort.signal);
		const fdReason = new Error("fd stopped");
		fdAbort.abort(fdReason);
		await assert.rejects(fdPending, (error) => error === fdReason);

		const plainAbort = new AbortController();
		const plainPending = sha256FileStreaming(path, plainAbort.signal);
		plainAbort.abort("not an error");
		await assert.rejects(plainPending, (error) => error instanceof Error && error.message === "Aborted");

		const plainFdAbort = new AbortController();
		const plainFdPending = sha256FdStreaming(openReader(), plainFdAbort.signal);
		plainFdAbort.abort("not an error");
		await assert.rejects(plainFdPending, (error) => error instanceof Error && error.message === "Aborted");
	});

	test("leaves the descriptor open when the signal aborts after hashing finished or failed", async () => {
		const dir = makeTempDir();
		const path = join(dir, "data.bin");
		const data = sampleText(200);
		writeFileSync(path, data);
		const reader = openSync(path, "r");
		openFds.push(reader);
		const finished = new AbortController();
		assert.equal((await sha256FdStreaming(reader, finished.signal)).size, data.byteLength);
		finished.abort(new Error("late"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(fstatSync(reader).size, data.byteLength);

		const writeOnly = openSync(join(dir, "write-only.bin"), "w");
		openFds.push(writeOnly);
		const failed = new AbortController();
		await assert.rejects(sha256FdStreaming(writeOnly, failed.signal), { code: "EBADF" });
		failed.abort(new Error("late"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(fstatSync(writeOnly).size, 0);
	});

	test("rejects when the file or descriptor cannot be read", async () => {
		const dir = makeTempDir();
		await assert.rejects(sha256FileStreaming(join(dir, "missing.bin")), { code: "ENOENT" });

		const writeOnly = openSync(join(dir, "write-only.bin"), "w");
		openFds.push(writeOnly);
		await assert.rejects(sha256FdStreaming(writeOnly), { code: "EBADF" });
	});
});

describe("zstd file compression", () => {
	test("round-trips a file through nested destinations with exact sizes and digests", async () => {
		const dir = makeTempDir();
		const raw = sampleText(40000);
		const src = join(dir, "raw.bin");
		writeFileSync(src, raw);
		const zst = join(dir, "out", "deeper", "raw.bin.zst");
		const back = join(dir, "back", "raw.bin");

		const compressed = await compressFileZstd(src, zst);
		const zstBytes = readFileSync(zst);
		assert.deepEqual(compressed, { size: zstBytes.byteLength, sha256: sha256(zstBytes) });
		assert.ok(compressed.size < raw.byteLength / 2, `expected real compression, got ${compressed.size}`);

		const restored = await decompressFileZstd(zst, back, {
			maxOutputBytes: raw.byteLength,
			expectedRawSha256: sha256(raw),
		});
		assert.deepEqual(restored, { size: raw.byteLength, sha256: sha256(raw) });
		assert.deepEqual(readFileSync(back), raw);
		assert.deepEqual(leftoverTemps(join(dir, "out", "deeper")), []);
		assert.deepEqual(leftoverTemps(join(dir, "back")), []);
	});

	test("writes the whole compressed file when the system writes only part of what it is given each time", async () => {
		const dir = makeTempDir();
		const raw = sampleText(40000);
		const src = join(dir, "raw.bin");
		writeFileSync(src, raw);
		const probe = await open(src, "r");
		const fileHandle = Object.getPrototypeOf(probe) as { write: (...args: unknown[]) => Promise<unknown> };
		await probe.close();
		const write = fileHandle.write;
		const partial = vi.spyOn(fileHandle, "write").mockImplementation(function (this: unknown, ...args: unknown[]) {
			const [buffer, offset, length, ...rest] = args;
			if (!Buffer.isBuffer(buffer) || typeof length !== "number") return write.apply(this, args);
			return write.call(this, buffer, offset, Math.max(1, Math.floor(length / 2)), ...rest);
		});
		let compressed: { readonly size: number; readonly sha256: string };
		let writes: number;
		try {
			compressed = await compressFileZstd(src, join(dir, "raw.zst"));
			writes = partial.mock.calls.length;
		} finally {
			partial.mockRestore();
		}

		assert.ok(writes > 1, "the file was written in parts");
		const zstBytes = readFileSync(join(dir, "raw.zst"));
		assert.deepEqual(compressed, { size: zstBytes.byteLength, sha256: sha256(zstBytes) });
		await decompressFileZstd(join(dir, "raw.zst"), join(dir, "back.bin"), { maxOutputBytes: raw.byteLength });
		assert.deepEqual(readFileSync(join(dir, "back.bin")), raw);
	});

	test.skipIf(process.platform === "win32")(
		"writes compressed and decompressed files readable only by the owner",
		async () => {
			const dir = makeTempDir();
			const src = join(dir, "raw.bin");
			writeFileSync(src, sampleText(100));
			await compressFileZstd(src, join(dir, "raw.zst"));
			await decompressFileZstd(join(dir, "raw.zst"), join(dir, "back.bin"), { maxOutputBytes: 1024 * 1024 });

			assert.equal(statSync(join(dir, "raw.zst")).mode & 0o777, 0o600);
			assert.equal(statSync(join(dir, "back.bin")).mode & 0o777, 0o600);
		},
	);

	test("uses the fast level by default and honours an explicit level", async () => {
		const dir = makeTempDir();
		const src = join(dir, "raw.bin");
		const raw = sampleText(60000);
		writeFileSync(src, raw);

		const byDefault = await compressFileZstd(src, join(dir, "default.zst"), { workers: 1 });
		const levelOne = await compressFileZstd(src, join(dir, "one.zst"), { level: 1, workers: 1 });
		const levelNineteen = await compressFileZstd(src, join(dir, "nineteen.zst"), { level: 19, workers: 1 });

		assert.equal(DEFAULT_ZSTD_LEVEL, 1);
		assert.equal(byDefault.sha256, levelOne.sha256);
		assert.ok(
			levelNineteen.size < levelOne.size,
			`level 19 (${levelNineteen.size}) must be smaller than level 1 (${levelOne.size})`,
		);
		const back = join(dir, "back.bin");
		await decompressFileZstd(join(dir, "nineteen.zst"), back, { maxOutputBytes: raw.byteLength });
		assert.deepEqual(readFileSync(back), raw);
	});

	test("leaves no output or temporary file when compression is aborted", async () => {
		const dir = makeTempDir();
		const src = join(dir, "raw.bin");
		writeFileSync(src, sampleText(20000));
		const outDir = join(dir, "out");
		const controller = new AbortController();
		controller.abort(new Error("stop"));

		await assert.rejects(compressFileZstd(src, join(outDir, "raw.zst"), { signal: controller.signal }));
		assert.equal(existsSync(join(outDir, "raw.zst")), false);
		assert.deepEqual(leftoverTemps(outDir), []);

		await compressFileZstd(src, join(outDir, "raw.zst"), { signal: new AbortController().signal });
		assert.ok(existsSync(join(outDir, "raw.zst")));
	});

	test("accepts output exactly at the size limit and refuses one byte more without leaving files", async () => {
		const dir = makeTempDir();
		const raw = sampleText(2000);
		writeFileSync(join(dir, "raw.zst"), zstdCompressSync(raw));

		const atLimit = await decompressFileZstd(join(dir, "raw.zst"), join(dir, "ok", "raw.bin"), {
			maxOutputBytes: raw.byteLength,
		});
		assert.equal(atLimit.size, raw.byteLength);

		const outDir = join(dir, "refused");
		await assert.rejects(
			decompressFileZstd(join(dir, "raw.zst"), join(outDir, "raw.bin"), { maxOutputBytes: raw.byteLength - 1 }),
			(error) =>
				isCorrupt(error) &&
				(error as Error).message ===
					`Decompressed .bdiff exceeded maximum allowed size (${raw.byteLength - 1} bytes).`,
		);
		assert.equal(existsSync(join(outDir, "raw.bin")), false);
		assert.deepEqual(leftoverTemps(outDir), []);
	});

	test("refuses output whose digest differs from the expected one without leaving files", async () => {
		const dir = makeTempDir();
		const raw = sampleText(500);
		writeFileSync(join(dir, "raw.zst"), zstdCompressSync(raw));
		const wrong = "0".repeat(64);
		const outDir = join(dir, "out");

		await assert.rejects(
			decompressFileZstd(join(dir, "raw.zst"), join(outDir, "raw.bin"), {
				maxOutputBytes: 1024 * 1024,
				expectedRawSha256: wrong,
			}),
			(error) =>
				isCorrupt(error) &&
				(error as Error).message ===
					`Decompressed .bdiff SHA-256 mismatch (expected ${wrong}, got ${sha256(raw)}).`,
		);
		assert.equal(existsSync(join(outDir, "raw.bin")), false);
		assert.deepEqual(leftoverTemps(outDir), []);

		const noExpectation = await decompressFileZstd(join(dir, "raw.zst"), join(outDir, "raw.bin"), {
			maxOutputBytes: 1024 * 1024,
		});
		assert.deepEqual(noExpectation, { size: raw.byteLength, sha256: sha256(raw) });
	});

	test("refuses input that is not zstd and honours an aborted signal without leaving files", async () => {
		const dir = makeTempDir();
		writeFileSync(join(dir, "garbage.zst"), Buffer.from("this is not a zstd frame at all"));
		const outDir = join(dir, "out");
		mkdirSync(outDir);

		await assert.rejects(
			decompressFileZstd(join(dir, "garbage.zst"), join(outDir, "raw.bin"), { maxOutputBytes: 1024 }),
		);
		assert.deepEqual(readdirSync(outDir), []);

		writeFileSync(join(dir, "raw.zst"), zstdCompressSync(sampleText(100)));
		const controller = new AbortController();
		controller.abort(new Error("stop"));
		await assert.rejects(
			decompressFileZstd(join(dir, "raw.zst"), join(outDir, "raw.bin"), {
				maxOutputBytes: 1024 * 1024,
				signal: controller.signal,
			}),
		);
		assert.deepEqual(readdirSync(outDir), []);

		await decompressFileZstd(join(dir, "raw.zst"), join(outDir, "raw.bin"), {
			maxOutputBytes: 1024 * 1024,
			signal: new AbortController().signal,
		});
		assert.deepEqual(readdirSync(outDir), ["raw.bin"]);
	});

	test.skipIf(process.platform === "win32")(
		"stops a decompression that is waiting for more of its input as soon as it is stopped",
		{ timeout: 30_000 },
		async () => {
			const dir = makeTempDir();
			const compressed = join(dir, "raw.zst");
			const raw = randomBytes(2 * 1024 * 1024);
			writeFileSync(compressed, zstdCompressSync(raw));
			// A named pipe a feeder writes the input into, 16 KiB every 50 ms (about six seconds in all), saying when it has
			// written the first piece. It never closes the pipe, so the input never ends, and once the pipe has no reader it
			// stops writing but stays. (A read waiting on a pipe that gets no more data would hold up any stream's close; the
			// files a decompression reads always answer.)
			const fifo = join(dir, "slow.zst");
			execFileSync("mkfifo", [fifo]);
			const feeder = spawn(
				process.execPath,
				[
					"-e",
					`const fs = require("node:fs"); const data = fs.readFileSync(${JSON.stringify(compressed)}); const fd = fs.openSync(${JSON.stringify(fifo)}, "w"); let at = 0; setInterval(() => { if (at >= data.length) return; try { fs.writeSync(fd, data.subarray(at, at + 16384)); } catch { at = data.length; return; } at += 16384; if (at === 16384) process.stdout.write("fed\\n"); }, 50);`,
				],
				{ stdio: ["ignore", "pipe", "ignore"] },
			);
			const gone = new Promise<void>((resolve) => {
				feeder.once("close", () => resolve());
				feeder.once("error", () => resolve());
			});
			const fed = new Promise<void>((resolve, reject) => {
				feeder.stdout.on("data", (chunk: Buffer) => {
					if (chunk.toString().includes("fed")) resolve();
				});
				feeder.once("error", reject);
				feeder.once("exit", (code) => reject(new Error(`the feeder exited (${code}) before it wrote`)));
			});
			// Rejected before it is awaited (a feeder that never started), it is reported where the start is awaited.
			fed.catch(() => {});
			try {
				// A feeder that never started would leave the decompression waiting to open the pipe.
				await within(
					new Promise<void>((resolve, reject) => {
						feeder.once("spawn", resolve);
						feeder.once("error", reject);
					}),
					10_000,
					"the feeder's start",
				);
				const outDir = join(dir, "out");
				mkdirSync(outDir);
				const stop = new AbortController();
				const reason = new Error("caller stopped");
				const decompressing = assert.rejects(
					decompressFileZstd(fifo, join(outDir, "raw.bin"), {
						maxOutputBytes: 4 * 1024 * 1024,
						signal: stop.signal,
					}),
					(error) => error === reason,
				);
				// Settled before the stop, it is reported where it is awaited below.
				decompressing.catch(() => {});
				// The feeder opens the pipe for writing only once the decompression has opened it to read.
				await within(fed, 10_000, "the feeder's first write");
				stop.abort(reason);
				await within(decompressing, 3_000, "the decompression after it was stopped");
				assert.equal(feeder.exitCode, null, "the feeder still holds the pipe open");
				assert.deepEqual(readdirSync(outDir), []);
			} finally {
				feeder.kill("SIGKILL");
				await within(gone, 5_000, "the feeder's exit");
			}
		},
	);
});
