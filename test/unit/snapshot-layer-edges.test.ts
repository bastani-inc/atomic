import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import {
	collectSnapshotStoreGarbage,
	openSnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	assertBucketShape,
	compactPlannedBuckets,
	flattenBucket,
	materializeFullBucketLayer,
	planBucketLayers,
	reassembleBdiffFromBuckets,
} from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { BLOCK_DIGESTS_FILENAME } from "../../packages/coding-agent/src/core/snapshots/block-digests.js";
import { validateImageManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshotGenerations,
	prepareSnapshotBase,
	resolveWorktreeStateDir,
	restoreSnapshot,
	rollbackSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import type { BlockdiffManifestBucket } from "../../packages/coding-agent/src/core/snapshots/types.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	readImageSlice,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

/** Edges of storing a diff in layers that the round-trip and save tests don't reach. */

type FileHandle = Awaited<ReturnType<typeof import("node:fs/promises").open>>;
/**
 * While `opened` is set, every file opened through node:fs/promises, and whether it was closed. While `reads` is set,
 * it answers every positional read of a file opened then, given the file's path and its real handle.
 */
const files = vi.hoisted(() => ({
	opened: undefined as { path: string; closed: boolean }[] | undefined,
	reads: undefined as
		| ((
				path: string,
				handle: FileHandle,
				buffer: Buffer,
				offset: number,
				length: number,
				position: number,
		  ) => Promise<{ bytesRead: number; buffer: Buffer }>)
		| undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...original,
		open: async (...args: Parameters<typeof original.open>) => {
			const handle = await original.open(...args);
			const { opened, reads } = files;
			if (opened === undefined && reads === undefined) return handle;
			const entry = { path: String(args[0]), closed: false };
			opened?.push(entry);
			return new Proxy(handle, {
				get(target, property) {
					if (property === "close") {
						return async () => {
							entry.closed = true;
							await target.close();
						};
					}
					if (property === "read" && reads !== undefined) {
						return (buffer: Buffer, offset: number, length: number, position: number) =>
							reads(entry.path, target, buffer, offset, length, position);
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
	removeSnapshotSandboxes();
});
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "snap-layer-edges-"));
	dirs.push(dir);
	return dir;
}

/** A `.bdiff` whose ranges are the given blocks, each filled with its seed byte. */
function bdiff(blocks: readonly [number, number][], targetBlocks: number): Buffer {
	const ranges = blocks.map(([b]) => ({ offset: b * BLOCK, length: BLOCK }));
	const headerBytes = Math.ceil((32 + 16 * ranges.length) / BLOCK) * BLOCK;
	const header = Buffer.alloc(headerBytes);
	header.write("BDIFFv1\0", 0, "latin1");
	header.writeBigUInt64LE(BigInt(targetBlocks * BLOCK), 8);
	header.writeBigUInt64LE(BigInt(targetBlocks * BLOCK), 16);
	header.writeBigUInt64LE(BigInt(ranges.length), 24);
	ranges.forEach((r, i) => {
		header.writeBigUInt64LE(BigInt(r.offset), 32 + 16 * i);
		header.writeBigUInt64LE(BigInt(r.length), 40 + 16 * i);
	});
	return Buffer.concat([header, ...blocks.map(([, seed]) => Buffer.alloc(BLOCK, seed))]);
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const CHUNK = 4 * BLOCK;

function layer(ranges: { offset: number; length: number }[], generation = 1) {
	const rawBytes = ranges.reduce((n, r) => n + r.length, 0);
	return {
		ranges,
		dataKey: `data/sha256/aa/${"a".repeat(64)}`,
		dataSha256: "a".repeat(64),
		dataBytes: rawBytes,
		encoding: "none" as const,
		rawSha256: "b".repeat(64),
		rawBytes,
		generation,
	};
}

function bucketOf(
	layers: ReturnType<typeof layer>[],
	ranges = [{ offset: 0, length: BLOCK }],
): BlockdiffManifestBucket {
	return { bucket: 0, ranges, rawSha256: "b".repeat(64), rawBytes: ranges.reduce((n, r) => n + r.length, 0), layers };
}

describe("checking a bucket's shape before writing it", () => {
	const refused = (bucket: BlockdiffManifestBucket, message: string) =>
		assert.throws(
			() => assertBucketShape(bucket, -1, CHUNK),
			(error) =>
				isSnapshotError(error) && error.code === "corrupt" && error.message === `Manifest bucket 0 ${message}.`,
		);

	test("refuses no layers and more than 8", () => {
		refused(bucketOf([]), "must have 1 to 8 layers");
		refused(
			bucketOf(Array.from({ length: 9 }, () => layer([{ offset: 0, length: BLOCK }]))),
			"must have 1 to 8 layers",
		);
	});

	test("refuses layers out of generation order, a layer whose size doesn't match its ranges, too many layer bytes, and uncovered blocks", () => {
		refused(
			bucketOf([layer([{ offset: 0, length: BLOCK }], 2), layer([{ offset: 0, length: BLOCK }], 1)]),
			"has layers out of generation order (1)",
		);
		refused(
			bucketOf([{ ...layer([{ offset: 0, length: BLOCK }]), rawBytes: 2 * BLOCK }]),
			"has a layer whose rawBytes (8192) does not match its ranges",
		);
		const whole = layer([{ offset: 0, length: CHUNK }]);
		refused(
			bucketOf([whole, whole, whole], [{ offset: 0, length: CHUNK }]),
			"has layers holding 49152 bytes, more than twice chunkSizeBytes",
		);
		refused(
			bucketOf([layer([{ offset: 0, length: BLOCK }])], [{ offset: 0, length: 2 * BLOCK }]),
			"has blocks that no layer holds",
		);
	});
});

describe("storing a bucket whole again from the diff", () => {
	test("stores exactly the bucket's ranges, and refuses a diff whose ranges, size or bytes changed", async () => {
		const dir = tempDir();
		const path = join(dir, "raw.bdiff");
		writeFileSync(
			path,
			bdiff(
				[
					[0, 1],
					[1, 2],
				],
				8,
			),
		);
		const plan = await planBucketLayers(path, {
			tempDir: join(dir, "t"),
			chunkSizeBytes: CHUNK,
			compression: "none",
			generation: 1,
		});
		const bucket = plan.buckets[0]!.bucket;
		const options = { chunkSizeBytes: CHUNK, tempDir: join(dir, "t"), compression: "none" as const, generation: 4 };
		const whole = await materializeFullBucketLayer(path, bucket, options);
		assert.deepEqual(whole.layer.ranges, bucket.ranges);
		assert.equal(whole.layer.generation, 4);
		assert.deepEqual(readFileSync(whole.filePath), Buffer.concat([Buffer.alloc(BLOCK, 1), Buffer.alloc(BLOCK, 2)]));

		const changed = (error: unknown) =>
			isSnapshotError(error) &&
			error.code === "changed-during-save" &&
			error.retryable === true &&
			error.message === "Bucket 0 of the snapshot diff changed while it was saved; nothing was published.";
		await assert.rejects(
			materializeFullBucketLayer(path, { ...bucket, ranges: [{ offset: 0, length: BLOCK }] }, options),
			changed,
		);
		await assert.rejects(materializeFullBucketLayer(path, { ...bucket, rawBytes: BLOCK }, options), changed);
		await assert.rejects(
			materializeFullBucketLayer(path, { ...bucket, rawSha256: "c".repeat(64) }, options),
			changed,
		);
		// A bucket the diff no longer has at all.
		await assert.rejects(
			materializeFullBucketLayer(path, { ...bucket, bucket: 1 }, options),
			(error) =>
				isSnapshotError(error) &&
				error.code === "changed-during-save" &&
				error.message === "Bucket 1 of the snapshot diff changed while it was saved; nothing was published.",
		);
	});

	test("compaction reads only the buckets that are due, and refuses one whose bytes changed", async () => {
		const dir = tempDir();
		const path = join(dir, "raw.bdiff");
		writeFileSync(
			path,
			bdiff(
				[
					[0, 1],
					[4, 2],
				],
				8,
			),
		);
		const plan = await planBucketLayers(path, {
			tempDir: join(dir, "t"),
			chunkSizeBytes: CHUNK,
			compression: "none",
			generation: 1,
		});
		const patched = plan.buckets.map((p) => ({
			...p,
			bucket: { ...p.bucket, layers: [...p.bucket.layers, { ...p.bucket.layers[0]!, generation: 2 }] },
		}));
		const options = { chunkSizeBytes: CHUNK, tempDir: join(dir, "t"), compression: "none" as const, generation: 5 };
		const notDue = await compactPlannedBuckets(path, patched, { ...options, oldestKeptGeneration: 2 - 1 });
		assert.deepEqual(notDue, patched);
		const due = await compactPlannedBuckets(path, patched, { ...options, oldestKeptGeneration: 2 });
		assert.deepEqual(
			due.map((p) => p.bucket.layers.map((l) => l.generation)),
			[[5], [5]],
		);
		const changedBucket = (n: number) => (error: unknown) =>
			isSnapshotError(error) &&
			error.code === "changed-during-save" &&
			error.retryable === true &&
			error.message === `Bucket ${n} of the snapshot diff changed while it was saved; nothing was published.`;
		const wrong = [{ ...patched[0]!, bucket: { ...patched[0]!.bucket, rawSha256: "c".repeat(64) } }];
		await assert.rejects(
			compactPlannedBuckets(path, wrong, { ...options, oldestKeptGeneration: 2 }),
			changedBucket(0),
		);
		// A bucket whose size or ranges the diff no longer has is refused, also when its bytes would match.
		const resized = [{ ...patched[0]!, bucket: { ...patched[0]!.bucket, rawBytes: 2 * BLOCK } }];
		await assert.rejects(
			compactPlannedBuckets(path, resized, { ...options, oldestKeptGeneration: 2 }),
			changedBucket(0),
		);
		const gone = [{ ...patched[0]!, bucket: { ...patched[0]!.bucket, bucket: 3 } }];
		await assert.rejects(
			compactPlannedBuckets(path, gone, { ...options, oldestKeptGeneration: 2 }),
			changedBucket(3),
		);
	});

	test("planning, compaction and storing a bucket again close every file they open", async () => {
		const dir = tempDir();
		const path = join(dir, "raw.bdiff");
		writeFileSync(path, bdiff([[0, 1]], 8));
		const options = { chunkSizeBytes: CHUNK, tempDir: join(dir, "t"), compression: "none" as const, generation: 1 };
		files.opened = [];
		const plan = await planBucketLayers(path, options);
		const due = plan.buckets.map((p) => ({
			...p,
			bucket: { ...p.bucket, layers: [...p.bucket.layers, { ...p.bucket.layers[0]!, generation: 2 }] },
		}));
		await compactPlannedBuckets(path, due, { ...options, generation: 3, oldestKeptGeneration: 2 });
		await assert.rejects(
			compactPlannedBuckets(path, [{ ...due[0]!, bucket: { ...due[0]!.bucket, rawSha256: "c".repeat(64) } }], {
				...options,
				generation: 3,
				oldestKeptGeneration: 2,
			}),
		);
		await materializeFullBucketLayer(path, plan.buckets[0]!.bucket, options);
		const opened = files.opened;
		files.opened = undefined;
		assert.ok(opened.filter((f) => f.path === path).length >= 4);
		assert.deepEqual(
			opened.filter((f) => !f.closed).map((f) => f.path),
			[],
		);
	});

	test("a patch layer holds the changed blocks and every block no kept layer holds, in order", async () => {
		const dir = tempDir();
		const options = { chunkSizeBytes: CHUNK, tempDir: join(dir, "t"), compression: "none" as const };
		const first = join(dir, "first.bdiff");
		writeFileSync(first, bdiff([[1, 1]], 8));
		const head = (await planBucketLayers(first, { ...options, generation: 1 })).buckets[0]!;
		// Blocks 0 and 2 are new; block 1 keeps the bytes the head's layer holds. The delta reports only block 2, and block
		// 0 goes into the patch anyway, because no kept layer holds it.
		const second = join(dir, "second.bdiff");
		writeFileSync(
			second,
			bdiff(
				[
					[0, 7],
					[1, 1],
					[2, 9],
				],
				8,
			),
		);
		const plan = await planBucketLayers(second, {
			...options,
			generation: 2,
			headBuckets: [head.bucket],
			delta: { changed: [{ offset: 2 * BLOCK, length: BLOCK }] },
		});
		const bucket = plan.buckets[0]!.bucket;
		assert.equal(bucket.layers.length, 2);
		assert.deepEqual(bucket.layers[1]!.ranges, [
			{ offset: 0, length: BLOCK },
			{ offset: 2 * BLOCK, length: BLOCK },
		]);
		assert.deepEqual(
			readFileSync(plan.buckets[0]!.newLayers[0]!.filePath),
			Buffer.concat([Buffer.alloc(BLOCK, 7), Buffer.alloc(BLOCK, 9)]),
		);

		const store = await openSnapshotObjectStore({ url: pathToFileURL(join(dir, "store")).toString() });
		try {
			for (const { layer, filePath } of [...head.newLayers, ...plan.buckets[0]!.newLayers]) {
				const bytes = readFileSync(filePath);
				await store.putIfAbsent(layer.dataKey, bytes, { sha256: layer.dataSha256, size: bytes.byteLength });
			}
			const out = join(dir, "out.bdiff");
			await reassembleBdiffFromBuckets(store, {
				targetSize: plan.targetSize,
				baseSize: plan.baseSize,
				chunkSizeBytes: CHUNK,
				buckets: [bucket],
				outBdiffPath: out,
			});
			assert.deepEqual(readFileSync(out).subarray(BLOCK), readFileSync(second).subarray(BLOCK));
		} finally {
			await store.close();
		}
	});
});

describe("flattening a bucket for another storage location", () => {
	test("gives exactly the bucket's bytes from several layers, and stops on an aborted signal", async () => {
		const dir = tempDir();
		const storeDir = join(dir, "store");
		const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString() });
		try {
			const put = async (bytes: Buffer, ranges: { offset: number; length: number }[], generation: number) => {
				await store.putIfAbsent(`data/sha256/${sha(bytes).slice(0, 2)}/${sha(bytes)}`, bytes, {
					sha256: sha(bytes),
					size: bytes.byteLength,
				});
				return {
					ranges,
					dataKey: `data/sha256/${sha(bytes).slice(0, 2)}/${sha(bytes)}`,
					dataSha256: sha(bytes),
					dataBytes: bytes.byteLength,
					encoding: "none" as const,
					rawSha256: sha(bytes),
					rawBytes: bytes.byteLength,
					generation,
				};
			};
			const base = Buffer.concat([Buffer.alloc(BLOCK, 1), Buffer.alloc(BLOCK, 2)]);
			const expected = Buffer.concat([Buffer.alloc(BLOCK, 1), Buffer.alloc(BLOCK, 9)]);
			const bucket: BlockdiffManifestBucket = {
				bucket: 0,
				ranges: [{ offset: 0, length: 2 * BLOCK }],
				rawSha256: sha(expected),
				rawBytes: 2 * BLOCK,
				layers: [
					await put(base, [{ offset: 0, length: 2 * BLOCK }], 1),
					await put(Buffer.alloc(BLOCK, 9), [{ offset: BLOCK, length: BLOCK }], 2),
				],
			};
			const flat = await flattenBucket(store, bucket, { tempDir: dir, compression: "none", generation: 1 });
			assert.deepEqual(readFileSync(flat.filePath), expected);
			assert.deepEqual(flat.layer.ranges, bucket.ranges);
			assert.equal(flat.layer.rawSha256, sha(expected));
			await assert.rejects(
				flattenBucket(store, bucket, {
					tempDir: dir,
					compression: "none",
					generation: 1,
					signal: AbortSignal.abort(),
				}),
			);
			// Each layer is intact, but together they don't give the bucket's bytes.
			await assert.rejects(
				flattenBucket(
					store,
					{ ...bucket, rawSha256: sha(base) },
					{ tempDir: dir, compression: "none", generation: 1 },
				),
				(error) =>
					isSnapshotError(error) &&
					error.code === "corrupt" &&
					error.message ===
						`Snapshot bucket 0 SHA-256 mismatch after applying its layers (expected ${sha(base)}, got ${sha(expected)}).`,
			);
		} finally {
			await store.close();
		}
	});

	test("refuses the bucket's bytes when reading them back stops early or gives other bytes, even where the rest would be zeros", async () => {
		const dir = tempDir();
		const store = await openSnapshotObjectStore({ url: pathToFileURL(join(dir, "store")).toString() });
		try {
			// One layer holding the whole bucket, whose second block is zeros: a read back that stops after the first block
			// and leaves the rest of the buffer zero-filled would give the bucket's own bytes.
			const bytes = Buffer.concat([Buffer.alloc(BLOCK, 5), Buffer.alloc(BLOCK, 0)]);
			const dataKey = `data/sha256/${sha(bytes).slice(0, 2)}/${sha(bytes)}`;
			await store.putIfAbsent(dataKey, bytes, { sha256: sha(bytes), size: bytes.byteLength });
			const ranges = [{ offset: 0, length: 2 * BLOCK }];
			const bucket: BlockdiffManifestBucket = {
				bucket: 0,
				ranges,
				rawSha256: sha(bytes),
				rawBytes: 2 * BLOCK,
				layers: [
					{
						ranges,
						dataKey,
						dataSha256: sha(bytes),
						dataBytes: bytes.byteLength,
						encoding: "none",
						rawSha256: sha(bytes),
						rawBytes: bytes.byteLength,
						generation: 1,
					},
				],
			};
			const flatten = () => flattenBucket(store, bucket, { tempDir: dir, compression: "none", generation: 1 });
			const combined = (path: string) => basename(path).startsWith(`flatten-${bucket.bucket}-`);
			const flatLayers = () => readdirSync(dir).filter((name) => name.startsWith("layer-flat-"));

			files.reads = (path, handle, buffer, offset, length, position) =>
				handle.read(
					buffer,
					offset,
					combined(path) ? Math.max(0, Math.min(length, BLOCK - position)) : length,
					position,
				);
			await assert.rejects(
				flatten(),
				(error) =>
					isSnapshotError(error) &&
					error.code === "corrupt" &&
					error.message ===
						`Snapshot bucket 0 ended after ${BLOCK} of its ${2 * BLOCK} bytes while its layers were being combined.`,
			);
			assert.deepEqual(flatLayers(), []);

			files.reads = async (path, handle, buffer, offset, length, position) => {
				const read = await handle.read(buffer, offset, length, position);
				if (combined(path) && read.bytesRead > 0) buffer[offset] = 6;
				return read;
			};
			const changed = Buffer.from(bytes);
			changed[0] = 6;
			await assert.rejects(
				flatten(),
				(error) =>
					isSnapshotError(error) &&
					error.code === "corrupt" &&
					error.message ===
						`Snapshot bucket 0 SHA-256 mismatch after combining its layers (expected ${sha(bytes)}, got ${sha(changed)}).`,
			);
			assert.deepEqual(flatLayers(), []);

			files.reads = undefined;
			assert.deepEqual(readFileSync((await flatten()).filePath), bytes);
		} finally {
			files.reads = undefined;
			await store.close();
		}
	});
});

const CHAIN = "edges-chain";
/** Generation 1 of a chain whose worktree changed block 4 (and, with `secondBucket`, a block of the next bucket). */
async function savedChain(options: { readonly secondBucket?: boolean } = {}) {
	const sandbox = createSnapshotSandbox("atomic-layer-edges-");
	const mock = createMockMount({});
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	if (options.secondBucket === true) writeImageBlock(init.imagePath, 8 * 1024 * 1024 + BLOCK, 0xba);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, common, mountA, imageA: init.imagePath, gen1 };
}

/** Every data object under a `file://` store's folder, as its storage key. */
function storedDataKeys(storeDir: string): string[] {
	const root = join(storeDir, "data");
	if (!existsSync(root)) return [];
	return readdirSync(root, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(storeDir, join(entry.parentPath, entry.name)).split(sep).join("/"))
		.sort();
}
const manifestOf = (env: Awaited<ReturnType<typeof savedChain>>, snapshotId: string) =>
	JSON.parse(readFileSync(join(env.sandbox.storeDir, "manifests", `${snapshotId}.json`), "utf8"));

describe("the stored manifest of a save", () => {
	test("lists its objects sorted, and the strict check names what is wrong", async () => {
		const env = await savedChain({ secondBucket: true });
		const manifest = manifestOf(env, env.gen1.snapshotId);
		assert.match(env.gen1.snapshotId, /^snap-[0-9a-f]{32}$/u);
		assert.equal(manifest.blobs.length, 3);
		assert.deepEqual(manifest.blobs, [...manifest.blobs].sort());
		const corrupt = (patch: (m: typeof manifest) => void, detail: string) => {
			const copy = structuredClone(manifest);
			patch(copy);
			assert.throws(
				() => validateImageManifest(copy, copy.snapshotId),
				(error) => isSnapshotError(error) && error.code === "corrupt" && error.message.includes(detail),
			);
		};
		corrupt((m) => {
			m.diff.targetRawSha256 = 123;
		}, "diff header fields are invalid or out of bounds");
		corrupt((m) => {
			m.diff.buckets[0].layers[0].generation = m.generation + 1;
		}, "a layer's generation is out of order or newer than the manifest");
		corrupt((m) => {
			const { buckets, contentSha256: _c, ...diff } = m.diff;
			m.version = 3;
			m.diff = {
				...diff,
				rawBdiffSha256: "d".repeat(64),
				chunks: buckets.map((b: { layers: { ranges: unknown }[] } & Record<string, unknown>) => ({
					...b.layers[0],
					bucket: b.bucket,
					ranges: [{ offset: 1, length: BLOCK }],
				})),
			};
		}, "chunk range is misaligned, overlapping, or out of bucket/image bounds");
	});
});

describe("collecting a store whose head names a manifest that is null", () => {
	test("refuses as corrupt, naming the manifest, and deletes nothing", async () => {
		const env = await savedChain();
		const manifestPath = join(env.sandbox.storeDir, "manifests", `${env.gen1.snapshotId}.json`);
		writeFileSync(manifestPath, "null");
		const headPath = join(env.sandbox.storeDir, "heads", `${CHAIN}.json`);
		writeFileSync(
			headPath,
			JSON.stringify({ ...JSON.parse(readFileSync(headPath, "utf8")), manifestSha256: sha(Buffer.from("null")) }),
		);
		const before = storedDataKeys(env.sandbox.storeDir);
		const store = await openSnapshotObjectStore({ url: pathToFileURL(env.sandbox.storeDir).toString() });
		try {
			await assert.rejects(
				collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }),
				(error: unknown) =>
					error instanceof Error &&
					error.message ===
						`Snapshot manifest "manifests/${env.gen1.snapshotId}.json" must be a JSON object (corrupt). Aborted garbage collection so objects referenced by an unreadable manifest are never deleted.`,
			);
		} finally {
			await store.close();
		}
		assert.deepEqual(storedDataKeys(env.sandbox.storeDir), before);
	});
});

describe("a chain whose base is in separate base storage", () => {
	test("a rollback and a fork list only their data objects, sorted, and the fork restores", async () => {
		const sandbox = createSnapshotSandbox("atomic-layer-split-");
		const mock = createMockMount({});
		const baseStorage = pathToFileURL(join(sandbox.root, "base-store")).toString();
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots: snapshotSettings(sandbox, mock.controller, { storage: baseStorage }),
			agentDir: sandbox.agentDir,
			env: {},
		});
		const common = {
			snapshots: snapshotSettings(sandbox, mock.controller, { baseStorage }),
			agentDir: sandbox.agentDir,
			env: {},
		};
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
		writeImageBlock(init.imagePath, 8 * 1024 * 1024 + BLOCK, 0xba);
		const gen1 = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		if (!gen1.saved) throw gen1.error;
		writeImageBlock(init.imagePath, BLOCK * 4, 0xab);
		const gen2 = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		if (!gen2.saved) throw gen2.error;
		const listsItsData = (snapshotId: string) => {
			const manifest = JSON.parse(readFileSync(join(sandbox.storeDir, "manifests", `${snapshotId}.json`), "utf8"));
			const data = (manifest.diff.buckets as { layers: { dataKey: string }[] }[]).flatMap((b) =>
				b.layers.map((l) => l.dataKey),
			);
			assert.deepEqual(manifest.blobs, [...new Set(data)].sort());
			assert.equal(manifest.blobs.includes(prepared.base.compactKey), false);
		};

		listsItsData(gen1.snapshotId);
		listsItsData(gen2.snapshotId);

		const rolled = await rollbackSnapshot({ cwd: mount, chain: CHAIN, to: 1, force: true, ...common });
		if (rolled.status !== "restored") throw new Error(`unexpected ${rolled.status}`);
		const listed = await listSnapshotGenerations({ cwd: mount, chain: CHAIN, ...common });
		assert.equal(listed.head?.generation, 3);
		assert.match(listed.head!.snapshotId, /^snap-[0-9a-f]{32}$/u);
		listsItsData(listed.head!.snapshotId);

		const forked = await forkSnapshot({ fromChain: CHAIN, chain: "split-copy", generation: 2, ...common });
		assert.match(forked.snapshotId, /^snap-[0-9a-f]{32}$/u);
		listsItsData(forked.snapshotId);
		const woke = await restoreSnapshot({ cwd: sandbox.mount("b"), chain: "split-copy", ...common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xab));
		assert.deepEqual(readImageSlice(woke.imagePath, 8 * 1024 * 1024 + BLOCK), Buffer.alloc(BLOCK, 0xba));
	});
});

describe("the size limit of a save with layers", () => {
	test("counts every stored layer, not only the diff, against snapshots.maxDiffBytes", async () => {
		const sandbox = createSnapshotSandbox("atomic-layer-limit-");
		const mock = createMockMount({});
		const snapshots = snapshotSettings(sandbox, mock.controller, { compression: "none" });
		const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		for (const block of [4, 5, 6]) writeImageBlock(init.imagePath, BLOCK * block, 0xaa);
		const gen1 = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		if (!gen1.saved) throw gen1.error;
		// The next diff is 16 KiB (a 4 KiB header and three blocks); its bucket stores three blocks plus a patch of two.
		for (const block of [4, 5]) writeImageBlock(init.imagePath, BLOCK * block, 0xab);
		const limited = await saveSnapshot({
			cwd: mount,
			chain: CHAIN,
			...common,
			snapshots: { ...snapshots, maxDiffBytes: 4 * BLOCK },
		});
		assert.equal(limited.saved, false);
		if (limited.saved) throw new Error("unreachable");
		assert.equal(limited.error.code, "image-too-large");
		assert.match(
			limited.error.message,
			/^Chunked snapshot diff is .+, exceeding snapshots\.maxDiffBytes \(.+, sdk\)\. Raise snapshots\.maxDiffBytes to allow larger snapshots\.$/u,
		);
		assert.equal((await listSnapshotGenerations({ cwd: mount, chain: CHAIN, ...common })).head?.generation, 1);
		const allowed = await saveSnapshot({ cwd: mount, chain: CHAIN, ...common });
		assert.equal(allowed.saved && allowed.generation, 2);
	});
});

describe("saving with block digests and kept layers", () => {
	test("an unchanged save writes the head's block digests back when they are missing", async () => {
		const env = await savedChain();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		const digests = join(stateDir, BLOCK_DIGESTS_FILENAME);
		rmSync(digests);
		const unchanged = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(unchanged.saved && unchanged.unchanged, true);
		assert.equal(existsSync(digests), true);
	});

	test("a kept layer gone from storage makes the save store its bucket again, and the wake gets every block", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xab);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		const kept = manifestOf(env, gen2.snapshotId).diff.buckets[0].layers[0].dataKey as string;
		rmSync(join(env.sandbox.storeDir, ...kept.split("/")));
		writeImageBlock(env.imageA, BLOCK * 6, 0xac);
		const gen3 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen3.saved) throw gen3.error;
		const bucket = manifestOf(env, gen3.snapshotId).diff.buckets[0];
		assert.equal(bucket.layers.length, 1);
		assert.notEqual(bucket.layers[0].dataKey, kept);
		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("b"), chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 5), Buffer.alloc(BLOCK, 0xab));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xac));
		// The patch layer planned on top of the missing layer is not uploaded: every stored object is named by a manifest.
		const named = new Set(
			[env.gen1.snapshotId, gen2.snapshotId, gen3.snapshotId].flatMap((id) => manifestOf(env, id).blobs as string[]),
		);
		assert.deepEqual(
			storedDataKeys(env.sandbox.storeDir).filter((key) => !named.has(key)),
			[],
		);
	});
});

describe("forking a layered generation in the same storage", () => {
	test("reuses the generation's stored layers and stores no new data object", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xab);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		const before = storedDataKeys(env.sandbox.storeDir);
		const forked = await forkSnapshot({ fromChain: CHAIN, chain: "same-store", ...env.common });
		const source = manifestOf(env, gen2.snapshotId).diff.buckets as { layers: { dataKey: string }[] }[];
		const target = manifestOf(env, forked.snapshotId).diff.buckets as {
			layers: { dataKey: string; generation: number }[];
		}[];
		assert.deepEqual(
			target.map((b) => b.layers.map((l) => l.dataKey)),
			source.map((b) => b.layers.map((l) => l.dataKey)),
		);
		assert.ok(target.every((b) => b.layers.every((l) => l.generation === 1)));
		assert.deepEqual(storedDataKeys(env.sandbox.storeDir), before);
	});
});

describe("forking a layered generation into other storage", () => {
	test("stores each bucket as one layer of its composed bytes, which the other storage restores alone", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xab);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		const source = manifestOf(env, gen2.snapshotId).diff.buckets[0];
		assert.equal(source.layers.length, 2);

		const otherDir = join(env.sandbox.root, "other-store");
		const other = { ...env.common.snapshots, storage: pathToFileURL(otherDir).toString() };
		const forked = await forkSnapshot({
			fromChain: CHAIN,
			chain: "moved",
			fromSnapshots: env.common.snapshots,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		const target = JSON.parse(readFileSync(join(otherDir, "manifests", `${forked.snapshotId}.json`), "utf8"));
		const layers = target.diff.buckets[0].layers as { dataKey: string }[];
		assert.equal(layers.length, 1);
		for (const l of source.layers as { dataKey: string }[]) assert.notEqual(layers[0]!.dataKey, l.dataKey);
		assert.deepEqual(storedDataKeys(otherDir), [...target.blobs].sort());

		rmSync(env.sandbox.storeDir, { recursive: true, force: true });
		const woke = await restoreSnapshot({
			cwd: env.sandbox.mount("far"),
			chain: "moved",
			snapshots: { ...other, baseCacheDir: join(env.sandbox.root, "far-bases") },
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 5), Buffer.alloc(BLOCK, 0xab));
	});

	test("stops and names the object when the source storage lost one it must copy", async () => {
		const env = await savedChain();
		const compactKey = manifestOf(env, env.gen1.snapshotId).base.compactKey as string;
		rmSync(join(env.sandbox.storeDir, ...compactKey.split("/")));
		await assert.rejects(
			forkSnapshot({
				fromChain: CHAIN,
				chain: "moved",
				fromSnapshots: env.common.snapshots,
				snapshots: { ...env.common.snapshots, storage: pathToFileURL(join(env.sandbox.root, "other")).toString() },
				agentDir: env.sandbox.agentDir,
				env: {},
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "base-unavailable" &&
				error.message ===
					`Cannot fork chain "${CHAIN}" generation 1: source object "${compactKey}" is missing (it may have been pruned; retry the fork).`,
		);
	});
});
