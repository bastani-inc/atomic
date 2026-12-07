import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { afterEach, describe, test, vi } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	type StoredChunkObject,
	streamChunkObject,
} from "../../packages/coding-agent/src/core/snapshots/chunk-download.js";
import {
	type BlockdiffManifestChunk,
	isSnapshotError,
	reassembleBdiffFromChunks,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const hooks = vi.hoisted(() => ({ shortWrites: false }));

/** Opens the reassembled diff through a handle that writes at most 1000 bytes a call when a test asks for it. */
vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...original,
		async open(...args: Parameters<typeof original.open>) {
			const handle = await original.open(...args);
			if (args[1] !== "w" || !hooks.shortWrites) return handle;
			return new Proxy(handle, {
				get(target, property) {
					if (property === "write") {
						return (buffer: Buffer, offset: number, length: number, position: number) =>
							target.write(buffer, offset, Math.min(length, 1000), position);
					}
					const value = Reflect.get(target, property, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
});

const dirs: string[] = [];
const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-chunk-download-"));
	dirs.push(dir);
	return dir;
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

const RAW = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 11 + 5) & 0xff));

async function openStore(dir: string): Promise<SnapshotObjectStore> {
	const store = await openSnapshotObjectStore({ url: pathToFileURL(join(dir, "store")).toString(), cacheMaxBytes: 0 });
	stores.push(store);
	return store;
}

/** Stores `stored` and returns the chunk record that names it, as the uncompressed bytes `raw`. */
async function storedChunk(
	store: SnapshotObjectStore,
	stored: Buffer,
	encoding: "zstd" | "none",
	raw: Buffer = RAW,
): Promise<StoredChunkObject> {
	const dataSha256 = sha256(stored);
	await store.putIfAbsent(dataObjectKey(dataSha256), stored, { sha256: dataSha256, size: stored.byteLength });
	return {
		dataKey: dataObjectKey(dataSha256),
		dataSha256,
		dataBytes: stored.byteLength,
		encoding,
		rawSha256: sha256(raw),
		rawBytes: raw.byteLength,
	};
}

function corrupt(message: string) {
	return (error: unknown) => {
		assert.ok(isSnapshotError(error) && error.code === "corrupt", String(error));
		assert.equal(error.message, message);
		return true;
	};
}

describe("streaming one stored chunk", () => {
	test("hands on a chunk's bytes in order without a caller signal", async () => {
		const dir = tempDir();
		const store = await openStore(dir);
		for (const [encoding, stored] of [
			["zstd", zstdCompressSync(RAW)],
			["none", RAW],
		] as const) {
			const chunk = await storedChunk(store, stored, encoding);
			const pieces: Buffer[] = [];
			assert.equal(
				await streamChunkObject(store, chunk, dir, async (bytes) => {
					pieces.push(Buffer.from(bytes));
				}),
				true,
			);
			assert.deepEqual(Buffer.concat(pieces), RAW, encoding);
		}
	});

	test("fails with the caller's own error when the caller can't take the bytes", async () => {
		const dir = tempDir();
		const store = await openStore(dir);
		for (const [encoding, stored] of [
			["zstd", zstdCompressSync(RAW)],
			["none", RAW],
		] as const) {
			const chunk = await storedChunk(store, stored, encoding);
			const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
			await assert.rejects(
				streamChunkObject(store, chunk, dir, async () => {
					throw full;
				}),
				(error: unknown) => error === full,
				encoding,
			);
		}
	});

	test("stops with the caller's cancellation, not as a damaged chunk", async () => {
		const dir = tempDir();
		const store = await openStore(dir);
		for (const [encoding, stored] of [
			["zstd", zstdCompressSync(RAW)],
			["none", RAW],
		] as const) {
			const chunk = await storedChunk(store, stored, encoding);
			const controller = new AbortController();
			await assert.rejects(
				streamChunkObject(store, chunk, dir, async () => controller.abort(), controller.signal),
				(error: unknown) => error instanceof Error && error.name === "AbortError",
				encoding,
			);
		}
	});

	test("names a stored chunk that isn't zstd as damaged, with the decoder's error as its cause", async () => {
		const dir = tempDir();
		const store = await openStore(dir);
		const chunk = await storedChunk(store, Buffer.from("not a zstd frame at all"), "zstd");
		const error = await streamChunkObject(store, chunk, dir, async () => {}).then(
			() => assert.fail("expected a refusal"),
			(err: unknown) => err,
		);
		assert.ok(isSnapshotError(error) && error.code === "corrupt", String(error));
		assert.match(error.message, /^Failed to decompress snapshot chunk "data\/sha256\/.+": /u);
		assert.ok(error.cause instanceof Error, "the decoder's error is the cause");
	});

	test("refuses a zstd frame that asks for a larger window than its chunk's bytes need, and decodes one that doesn't", async () => {
		const dir = tempDir();
		const store = await openStore(dir);
		/** One frame holding `raw` in a single uncompressed block, declaring a window of 2 ** `windowLog` bytes. */
		const frame = (raw: Buffer, windowLog: number) => {
			const blockHeader = Buffer.alloc(3);
			blockHeader.writeUIntLE(1 | (raw.byteLength << 3), 0, 3);
			return Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, (windowLog - 10) << 3]), blockHeader, raw]);
		};
		// 300 bytes need no more than the 512 KiB window Atomic's own frames ask for: one asking for 8 MiB would make the
		// decoder hold 8 MiB for them.
		const wide = await storedChunk(store, frame(RAW, 23), "zstd");
		const error = await streamChunkObject(store, wide, dir, async () => {}).then(
			() => assert.fail("expected a refusal"),
			(err: unknown) => err,
		);
		assert.ok(isSnapshotError(error) && error.code === "corrupt", String(error));
		assert.match(error.message, /^Failed to decompress snapshot chunk "data\/sha256\/.+": .*too much memory/u);

		for (const windowLog of [10, 19]) {
			const narrow = await storedChunk(store, frame(RAW, windowLog), "zstd");
			const pieces: Buffer[] = [];
			assert.equal(
				await streamChunkObject(store, narrow, dir, async (bytes) => void pieces.push(Buffer.from(bytes))),
				true,
			);
			assert.deepEqual(Buffer.concat(pieces), RAW, `window 2 ** ${windowLog}`);
		}
	});

	test("names an uncompressed chunk longer or shorter than its record, with no cause it doesn't have", async () => {
		const dir = tempDir();
		const store = await openStore(dir);
		const longer = await storedChunk(store, RAW, "none");
		const tooLong = { ...longer, rawBytes: 100 };
		await assert.rejects(
			streamChunkObject(store, tooLong, dir, async () => {}),
			corrupt(`Chunk "${longer.dataKey}" byte length mismatch (expected 100, got more).`),
		);

		const short = RAW.subarray(0, 60);
		const shorter = await storedChunk(store, short, "none", short);
		const error = await streamChunkObject(store, { ...shorter, rawBytes: 100 }, dir, async () => {}).then(
			() => assert.fail("expected a refusal"),
			(err: unknown) => err,
		);
		assert.ok(corrupt(`Chunk "${shorter.dataKey}" byte length mismatch (expected 100, got 60).`)(error));
		assert.equal(Object.hasOwn(error as object, "cause"), false);
	});
});

describe("reassembling chunks for a caller that cancels", () => {
	const KIB4 = 4096;

	async function oneChunkBdiff(dir: string) {
		const store = await openStore(dir);
		const raw = Buffer.alloc(KIB4, 7);
		const chunk: BlockdiffManifestChunk = {
			...(await storedChunk(store, zstdCompressSync(raw), "zstd", raw)),
			bucket: 0,
			ranges: [{ offset: 0, length: KIB4 }],
		};
		return { store, chunk };
	}

	test("stops at once for a caller that already cancelled, and leaves nothing behind", async () => {
		const dir = tempDir();
		const { store, chunk } = await oneChunkBdiff(dir);
		const out = join(dir, "out.bdiff");
		const reason = new Error("the caller gave up");
		await assert.rejects(
			reassembleBdiffFromChunks(store, {
				targetSize: 2 * KIB4,
				baseSize: 2 * KIB4,
				chunkSizeBytes: 2 * KIB4,
				chunks: [chunk],
				outBdiffPath: out,
				signal: AbortSignal.abort(reason),
			}),
			(error: unknown) => error === reason,
		);
		assert.equal(existsSync(out), false);
	});

	test("stops downloads already running when the caller cancels", async () => {
		const dir = tempDir();
		const { store, chunk } = await oneChunkBdiff(dir);
		let started!: () => void;
		const downloading = new Promise<void>((resolve) => {
			started = resolve;
		});
		const waitsForCancel: SnapshotObjectStore = Object.assign(Object.create(store) as SnapshotObjectStore, {
			getToFile: (_key: string, _dest: string, options?: { readonly signal?: AbortSignal }) =>
				new Promise<boolean>((_resolve, reject) => {
					started();
					options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
				}),
		});
		const controller = new AbortController();
		const reason = new Error("the caller gave up");
		const reassembling = reassembleBdiffFromChunks(waitsForCancel, {
			targetSize: 2 * KIB4,
			baseSize: 2 * KIB4,
			chunkSizeBytes: 2 * KIB4,
			chunks: [chunk],
			outBdiffPath: join(dir, "out.bdiff"),
			signal: controller.signal,
		}).then(
			() => "finished",
			(error: unknown) => error,
		);
		await downloading;
		controller.abort(reason);
		const outcome = await Promise.race([
			reassembling,
			new Promise((resolve) => setTimeout(() => resolve("still downloading"), 2000)),
		]);
		assert.equal(outcome, reason);
	});

	test("writes every chunk byte in place even when each write takes only part of it", async () => {
		const dir = tempDir();
		const { store, chunk } = await oneChunkBdiff(dir);
		const out = join(dir, "out.bdiff");
		hooks.shortWrites = true;
		try {
			await reassembleBdiffFromChunks(store, {
				targetSize: 2 * KIB4,
				baseSize: 2 * KIB4,
				chunkSizeBytes: 2 * KIB4,
				chunks: [chunk],
				outBdiffPath: out,
			});
		} finally {
			hooks.shortWrites = false;
		}
		const written = readFileSync(out);
		assert.equal(written.subarray(0, 8).toString("latin1"), "BDIFFv1\0");
		assert.deepEqual(written.subarray(KIB4), Buffer.alloc(KIB4, 7));
	});

	test("lets go of the caller's signal when it finishes", async () => {
		const dir = tempDir();
		const { store, chunk } = await oneChunkBdiff(dir);
		const controller = new AbortController();
		await reassembleBdiffFromChunks(store, {
			targetSize: 2 * KIB4,
			baseSize: 2 * KIB4,
			chunkSizeBytes: 2 * KIB4,
			chunks: [chunk],
			outBdiffPath: join(dir, "out.bdiff"),
			signal: controller.signal,
		});
		assert.equal(getEventListeners(controller.signal, "abort").length, 0);
	});
});
