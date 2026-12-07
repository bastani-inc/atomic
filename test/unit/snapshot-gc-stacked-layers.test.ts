import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	collectSnapshotStoreGarbage,
	dataObjectKey,
	keptLayersStoredBytes,
	LocalSnapshotObjectStore,
	manifestObjectKey,
	publishSnapshot,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import type {
	SnapshotDeleteManyResult,
	SnapshotDeleteTarget,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import { MAX_STACK_LAYERS } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * Garbage collection over stacked generations: a generation's image is its base with one or more `.bdiff` layers
 * applied in order, and its manifest's `blobs` names the base and every layer's chunks. A generation that retention
 * dropped frees a layer only once no retained generation, of any chain, names it.
 */

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newStore(Store: typeof LocalSnapshotObjectStore = LocalSnapshotObjectStore): LocalSnapshotObjectStore {
	const dir = mkdtempSync(join(tmpdir(), "snap-gc-stacks-"));
	tempDirs.push(dir);
	return new Store(join(dir, "store"));
}

/** A small deterministic random source, so a failing sequence can be run again from its seed. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

interface StoredChunk {
	readonly dataKey: string;
	readonly dataSha256: string;
	readonly dataBytes: number;
	readonly bytes: Uint8Array;
}

/** One `.bdiff` layer as a manifest names it: the generation that wrote it, its chunks, and the digest of their bytes. */
interface Layer {
	readonly generation: number;
	readonly snapshotId: string;
	readonly against: "base" | { readonly generation: number; readonly snapshotId: string };
	readonly chunks: readonly StoredChunk[];
	readonly rawBdiffSha256: string;
}

/** A published generation as the chain's head or history names it. */
interface Generation {
	readonly chain: string;
	readonly generation: number;
	readonly snapshotId: string;
	readonly stack: readonly Layer[];
	readonly manifestKey: string;
	readonly manifestSha256: string;
	/** The older generations its manifest's history names, oldest first. */
	readonly history: readonly Generation[];
}

let nextId = 0;

function chunkOf(bytes: Uint8Array): StoredChunk {
	const dataSha256 = sha256Bytes(bytes);
	return { dataKey: dataObjectKey(dataSha256), dataSha256, dataBytes: bytes.byteLength, bytes };
}

function randomBytes(next: () => number, size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	for (let i = 0; i < size; i += 1) bytes[i] = Math.floor(next() * 256);
	return bytes;
}

function layerOf(next: () => number, generation: number, snapshotId: string, against: Layer["against"]): Layer {
	const chunks = Array.from({ length: 1 + Math.floor(next() * 3) }, () =>
		chunkOf(randomBytes(next, 32 + Math.floor(next() * 96))),
	);
	return { generation, snapshotId, against, chunks, rawBdiffSha256: sha256Bytes(concat(chunks)) };
}

function concat(chunks: readonly StoredChunk[]): Uint8Array {
	const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.dataBytes, 0));
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk.bytes, at);
		at += chunk.dataBytes;
	}
	return out;
}

function manifestLayer(layer: Layer) {
	return {
		generation: layer.generation,
		snapshotId: layer.snapshotId,
		against: layer.against,
		chunkSizeBytes: 1024,
		chunks: layer.chunks.map((chunk, bucket) => ({
			bucket,
			ranges: [],
			dataKey: chunk.dataKey,
			dataSha256: chunk.dataSha256,
			dataBytes: chunk.dataBytes,
			encoding: "none",
		})),
		rangeCount: layer.chunks.length,
		diffDataBytes: layer.chunks.reduce((sum, chunk) => sum + chunk.dataBytes, 0),
		storedBytes: layer.chunks.reduce((sum, chunk) => sum + chunk.dataBytes, 0),
		rawBdiffSha256: layer.rawBdiffSha256,
		imageBytes: 1024 * 1024,
	};
}

/** A chain of stacked generations in one store, with the base every generation applies its layers to. */
class Chain {
	head: Generation | undefined;
	keepGenerations: number | undefined;

	constructor(
		readonly store: LocalSnapshotObjectStore,
		readonly name: string,
		readonly base: StoredChunk,
	) {}

	/** The generations the head keeps: the history it names and itself. */
	retained(): Generation[] {
		return this.head === undefined ? [] : [...this.head.history, this.head];
	}

	/**
	 * Publishes the next generation with `stack` (oldest layer first) as its layers, as a save, rollback or fork does: a
	 * one-layer stack as v3, a longer one as v4. Every object the manifest names is handed to the publish, so it is
	 * stored or stamped again before the head moves.
	 */
	async publish(stack: readonly Layer[], snapshotId: string): Promise<Generation> {
		const generation = (this.head?.generation ?? 0) + 1;
		// As a save carries the history: the head's own, then the head, the oldest dropped past `keepGenerations`.
		const carried = this.retained();
		const history =
			this.keepGenerations === undefined
				? carried
				: carried.slice(Math.max(0, carried.length - (this.keepGenerations - 1)));
		const chunks = stack.flatMap((layer) => layer.chunks);
		const top = manifestLayer(stack.at(-1)!);
		const manifest = {
			version: stack.length === 1 ? 3 : 4,
			chain: this.name,
			snapshotId,
			generation,
			base: { compactKey: this.base.dataKey },
			diff: top,
			...(stack.length === 1 ? {} : { layers: stack.map(manifestLayer) }),
			history: history.map((kept) => ({
				generation: kept.generation,
				snapshotId: kept.snapshotId,
				manifestKey: kept.manifestKey,
				manifestSha256: kept.manifestSha256,
			})),
			blobs: [this.base.dataKey, ...new Set(chunks.map((chunk) => chunk.dataKey))],
		};
		const unique = new Map([this.base, ...chunks].map((chunk) => [chunk.dataKey, chunk]));
		const published = await publishSnapshot(this.store, {
			snapshotId,
			blobs: [...unique.values()].map((chunk) => ({
				sha256: chunk.dataSha256,
				size: chunk.dataBytes,
				source: chunk.bytes,
			})),
			manifestBytes: new TextEncoder().encode(JSON.stringify(manifest)),
			chain: {
				chainId: this.name,
				writerId: "test",
				baseFingerprint: "b".repeat(64),
				expectedHeadGeneration: this.head?.generation ?? 0,
			},
		});
		const record: Generation = {
			chain: this.name,
			generation,
			snapshotId,
			stack,
			manifestKey: published.manifestKey,
			manifestSha256: published.manifestSha256,
			history,
		};
		this.head = record;
		return record;
	}

	/**
	 * A save: one new layer against the head's image, stacked on the head's layers, or, past the stack bound or when
	 * `reset` is set, one layer against the base.
	 */
	async save(next: () => number, reset = false): Promise<Generation> {
		const generation = (this.head?.generation ?? 0) + 1;
		const snapshotId = `snap-${this.name}-${generation}-${nextId++}`;
		const below = this.head;
		const stacks = !reset && below !== undefined && below.stack.length < MAX_STACK_LAYERS;
		const own = layerOf(
			next,
			generation,
			snapshotId,
			stacks ? { generation: below.generation, snapshotId: below.snapshotId } : "base",
		);
		return await this.publish(stacks ? [...below.stack, own] : [own], snapshotId);
	}
}

/** Every object `generation` needs is stored, and its layers' chunks still reassemble each layer's exact bytes. */
async function assertRestorable(store: LocalSnapshotObjectStore, generation: Generation, base: StoredChunk) {
	const label = `${generation.chain} generation ${generation.generation}`;
	const manifest = await store.get(generation.manifestKey);
	assert.ok(manifest, `${label}: its manifest is kept`);
	assert.equal(sha256Bytes(manifest), generation.manifestSha256, `${label}: its manifest is unchanged`);
	assert.deepEqual(await store.get(base.dataKey), base.bytes, `${label}: its base is kept`);
	for (const layer of generation.stack) {
		const parts: Uint8Array[] = [];
		for (const chunk of layer.chunks) {
			const bytes = await store.get(chunk.dataKey);
			assert.ok(bytes, `${label}: a chunk of the layer generation ${layer.generation} wrote is kept`);
			parts.push(bytes);
		}
		const reassembled = concat(parts.map((bytes) => chunkOf(bytes)));
		assert.equal(sha256Bytes(reassembled), layer.rawBdiffSha256, `${label}: layer ${layer.generation} reassembles`);
	}
}

/** The data objects in the store. */
async function storedDataKeys(store: LocalSnapshotObjectStore): Promise<Set<string>> {
	const keys = new Set<string>();
	let cursor: string | undefined;
	do {
		const page = await store.listPage("data/", cursor === undefined ? {} : { cursor });
		for (const meta of page.objects) keys.add(meta.key);
		cursor = page.nextCursor;
	} while (cursor !== undefined);
	return keys;
}

const collect = (store: LocalSnapshotObjectStore) =>
	collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });

describe("collecting stacked generations", () => {
	test("keeps a v3 generation that only a v4 head's history names", async () => {
		const store = newStore();
		const next = random(1);
		const chain = new Chain(store, "c1", chunkOf(randomBytes(next, 64)));
		const first = await chain.save(next);
		const second = await chain.save(next);
		assert.equal(second.stack.length, 2, "the head stacks on generation 1");

		const result = await collect(store);

		assert.equal(result.status, "collected");
		assert.deepEqual(result.prunedManifests ?? [], []);
		await assertRestorable(store, first, chain.base);
		await assertRestorable(store, second, chain.base);
	});

	test("drops retention's older generations but keeps every layer a younger one stacks on", async () => {
		const store = newStore();
		const next = random(2);
		const chain = new Chain(store, "c1", chunkOf(randomBytes(next, 64)));
		const dropped = [await chain.save(next), await chain.save(next)];
		chain.keepGenerations = 2;
		const kept = [await chain.save(next), await chain.save(next)];

		const result = await collect(store);

		assert.deepEqual(
			[...(result.prunedManifests ?? [])].sort(),
			dropped.map((generation) => generation.manifestKey).sort(),
			"the dropped generations' manifests go",
		);
		for (const generation of kept) await assertRestorable(store, generation, chain.base);
		assert.deepEqual(result.deleted, [], "generations 3 and 4 still stack on the layers generations 1 and 2 wrote");
		const keptBy = kept.map((generation) => ({
			chain: "c1",
			generation: generation.generation,
			snapshotId: generation.snapshotId,
		}));
		const byLayer = (a: { readonly rawBdiffSha256: string }, b: { readonly rawBdiffSha256: string }) =>
			a.rawBdiffSha256.localeCompare(b.rawBdiffSha256);
		assert.deepEqual(
			[...(result.keptLayers ?? [])].sort(byLayer),
			dropped
				.map((generation) => ({
					rawBdiffSha256: generation.stack.at(-1)!.rawBdiffSha256,
					storedBytes: generation.stack.at(-1)!.chunks.reduce((sum, chunk) => sum + chunk.bytes.byteLength, 0),
					keptBy,
				}))
				.sort(byLayer),
			"each layer the dropped generations' manifests name, once, with the kept generations that stack on it",
		);
		// A save that starts a new stack against the base, and one on top of it: no retained generation names the old
		// stack's layers any more, so they go.
		const fresh = [await chain.save(next, true), await chain.save(next)];
		const after = await collect(store);
		for (const generation of fresh) await assertRestorable(store, generation, chain.base);
		const oldChunks = kept.at(-1)!.stack.flatMap((layer) => layer.chunks.map((chunk) => chunk.dataKey));
		assert.deepEqual([...after.deleted].sort(), [...new Set(oldChunks)].sort());
	});

	test("removing a chain that a fork stacks on frees only the layers the fork doesn't name", async () => {
		const store = newStore();
		const next = random(6);
		const base = chunkOf(randomBytes(next, 64));
		const source = new Chain(store, "src", base);
		await source.save(next);
		const forkedFrom = await source.save(next);
		const top = await source.save(next);
		const fork = new Chain(store, "fork", base);
		const forked = await fork.publish(forkedFrom.stack, "snap-fork-1");

		// What `atomic snapshots remove` measures: a dry run as if the source chain had no head and no manifests.
		const result = await collectSnapshotStoreGarbage(store, {
			dryRun: true,
			graceSeconds: 0,
			excludeChains: new Set(["src"]),
		});

		assert.deepEqual(
			[...result.candidateObjects].sort(),
			top.stack
				.at(-1)!
				.chunks.map((chunk) => chunk.dataKey)
				.sort(),
		);
		await assertRestorable(store, forked, base);
		// The source's layers the fork names stay, each reported once with the fork's generation that names it.
		assert.deepEqual(
			[...(result.keptLayers ?? [])].sort((a, b) => a.rawBdiffSha256.localeCompare(b.rawBdiffSha256)),
			forkedFrom.stack
				.map((layer) => ({
					rawBdiffSha256: layer.rawBdiffSha256,
					storedBytes: layer.chunks.reduce((sum, chunk) => sum + chunk.bytes.byteLength, 0),
					keptBy: [{ chain: "fork", generation: 1, snapshotId: "snap-fork-1" }],
				}))
				.sort((a, b) => a.rawBdiffSha256.localeCompare(b.rawBdiffSha256)),
		);
	});

	test("reports a layer a dropped rollback only copied once, by the kept generations that name it", async () => {
		const store = newStore();
		const next = random(8);
		const chain = new Chain(store, "c1", chunkOf(randomBytes(next, 64)));
		const first = await chain.save(next);
		await chain.save(next, true);
		// A rollback to generation 1 publishes its one layer again, as a single-diff generation of its own.
		await chain.publish(first.stack, "snap-c1-rollback");
		chain.keepGenerations = 1;
		// A save stacked on the rollback: the only generation kept, and it names generation 1's layer.
		const top = await chain.save(next);

		const result = await collect(store);

		assert.equal(result.prunedManifests?.length, 3, "generations 1 to 3 are dropped");
		assert.deepEqual(result.keptLayers, [
			{
				rawBdiffSha256: first.stack[0]!.rawBdiffSha256,
				storedBytes: first.stack[0]!.chunks.reduce((sum, chunk) => sum + chunk.bytes.byteLength, 0),
				keptBy: [{ chain: "c1", generation: 4, snapshotId: top.snapshotId }],
			},
		]);
	});

	test("counts a repeated chunk once in storedBytes, lists a kept generation once in keptBy, and orders keptLayers by digest", async () => {
		const store = newStore();
		const next = random(11);
		const chain = new Chain(store, "c1", chunkOf(randomBytes(next, 64)));
		const repeatedChunk = chunkOf(randomBytes(next, 48));
		const dupLayer: Layer = {
			generation: 1,
			snapshotId: "snap-dup-1",
			against: "base",
			chunks: [repeatedChunk, repeatedChunk],
			rawBdiffSha256: sha256Bytes(concat([repeatedChunk, repeatedChunk])),
		};
		const secondLayer = layerOf(next, 2, "snap-dup-2", { generation: 1, snapshotId: "snap-dup-1" });
		await chain.publish([dupLayer], "snap-dup-1");
		await chain.publish([dupLayer, secondLayer], "snap-dup-2");
		chain.keepGenerations = 1;
		const keptGen = await chain.publish([dupLayer, dupLayer, secondLayer], "snap-dup-3");

		const result = await collect(store);

		const expected = [
			{
				rawBdiffSha256: dupLayer.rawBdiffSha256,
				storedBytes: repeatedChunk.dataBytes,
				keptBy: [{ chain: "c1", generation: 3, snapshotId: keptGen.snapshotId }],
			},
			{
				rawBdiffSha256: secondLayer.rawBdiffSha256,
				storedBytes: [...new Set(secondLayer.chunks.map((c) => c.dataKey))].reduce(
					(sum, k) => sum + secondLayer.chunks.find((c) => c.dataKey === k)!.dataBytes,
					0,
				),
				keptBy: [{ chain: "c1", generation: 3, snapshotId: keptGen.snapshotId }],
			},
		].sort((a, b) => a.rawBdiffSha256.localeCompare(b.rawBdiffSha256));
		assert.deepEqual(result.keptLayers, expected);
	});

	test("counts a chunk shared across distinct kept layers once in keptLayersStoredBytes while keeping per-layer storedBytes", async () => {
		const store = newStore();
		const next = random(17);
		const chain = new Chain(store, "c1", chunkOf(randomBytes(next, 64)));
		const sharedChunk = chunkOf(randomBytes(next, 48));
		const uniqueA = chunkOf(randomBytes(next, 32));
		const uniqueB = chunkOf(randomBytes(next, 40));
		const layerA: Layer = {
			generation: 1,
			snapshotId: "snap-shared-1",
			against: "base",
			chunks: [sharedChunk, uniqueA],
			rawBdiffSha256: sha256Bytes(concat([sharedChunk, uniqueA])),
		};
		const layerB: Layer = {
			generation: 2,
			snapshotId: "snap-shared-2",
			against: { generation: 1, snapshotId: "snap-shared-1" },
			chunks: [sharedChunk, uniqueB],
			rawBdiffSha256: sha256Bytes(concat([sharedChunk, uniqueB])),
		};
		await chain.publish([layerA], "snap-shared-1");
		await chain.publish([layerA, layerB], "snap-shared-2");
		chain.keepGenerations = 1;
		await chain.publish([layerA, layerB], "snap-shared-3");

		const result = await collect(store);

		assert.equal(result.keptLayers?.length, 2);
		assert.deepEqual(
			result.keptLayers?.map((l) => l.storedBytes).sort((a, b) => a - b),
			[sharedChunk.dataBytes + uniqueA.dataBytes, sharedChunk.dataBytes + uniqueB.dataBytes],
		);
		assert.equal(
			keptLayersStoredBytes(result.keptLayers ?? []),
			sharedChunk.dataBytes + uniqueA.dataBytes + uniqueB.dataBytes,
		);
	});

	test("ignores non-canonical chunk keys and kept manifests whose embedded snapshotId disagrees with their manifest key", async () => {
		const store = newStore();
		const next = random(23);
		const base = chunkOf(randomBytes(next, 64));
		const chain = new Chain(store, "c1", base);
		const gen1 = await chain.save(next);
		const realChunk = gen1.stack[0]!.chunks[0]!;
		const rawBdiffSha256 = gen1.stack[0]!.rawBdiffSha256;

		const directKeyed = `data/keyed/${"a".repeat(64)}`;
		const directKeyedBytes = randomBytes(next, 99);
		await store.putIfAbsent(directKeyed, directKeyedBytes, {
			sha256: sha256Bytes(directKeyedBytes),
			size: directKeyedBytes.byteLength,
		});

		const m2Obj = {
			version: 4,
			chain: "c1",
			generation: 2,
			snapshotId: "snap-c1-2",
			createdAt: "2026-12-07T00:00:00.000Z",
			os: "linux",
			arch: "x64",
			imageFormat: "xfs-raw",
			base: {
				baseId: "base-test",
				baseRawSha256: base.dataSha256,
				compactKey: base.dataKey,
				compactSha256: base.dataSha256,
				compactBytes: base.dataBytes,
				imageBytes: 1024 * 1024,
			},
			layers: [
				{
					generation: 1,
					snapshotId: gen1.snapshotId,
					against: "base",
					chunkSizeBytes: 1024,
					chunks: [
						{
							bucket: 0,
							ranges: [],
							dataKey: realChunk.dataKey,
							dataSha256: realChunk.dataSha256,
							dataBytes: realChunk.dataBytes,
							encoding: "none",
						},
						{
							bucket: 1,
							ranges: [],
							dataKey: directKeyed,
							dataSha256: sha256Bytes(directKeyedBytes),
							dataBytes: directKeyedBytes.byteLength,
							encoding: "none",
						},
					],
					rangeCount: 2,
					diffDataBytes: realChunk.dataBytes + directKeyedBytes.byteLength,
					storedBytes: realChunk.dataBytes + directKeyedBytes.byteLength,
					rawBdiffSha256,
					imageBytes: 1024 * 1024,
				},
			],
			targetRawSha256: base.dataSha256,
			blobs: [base.dataKey, realChunk.dataKey],
			history: [],
		};
		const m2Bytes = new TextEncoder().encode(JSON.stringify(m2Obj));
		await publishSnapshot(store, {
			snapshotId: "snap-c1-2",
			blobs: [],
			manifestBytes: m2Bytes,
			chain: {
				chainId: "c1",
				writerId: "test",
				baseFingerprint: "b".repeat(64),
				expectedHeadGeneration: 1,
			},
		});

		const forgedObj = { ...m2Obj, chain: "forged", generation: 1, snapshotId: "snap-spoofed" };
		const forgedBytes = new TextEncoder().encode(JSON.stringify(forgedObj));
		await publishSnapshot(store, {
			snapshotId: "snap-forged-real",
			blobs: [],
			manifestBytes: forgedBytes,
			chain: {
				chainId: "forged",
				writerId: "test",
				baseFingerprint: "b".repeat(64),
				expectedHeadGeneration: 0,
			},
		});

		const result = await collect(store);

		assert.deepEqual(result.keptLayers, [
			{
				rawBdiffSha256,
				storedBytes: realChunk.dataBytes,
				keptBy: [{ chain: "c1", generation: 2, snapshotId: "snap-c1-2" }],
			},
		]);
		assert.equal(keptLayersStoredBytes(result.keptLayers ?? []), realChunk.dataBytes);
	});

	test("resolves exact storedBytes for chunks published after the data scan and discovered in mark pass 2, and refuses before deleting on head errors or missing chunks", async () => {
		const rawBytes = new TextEncoder().encode("abcd");
		const rawBdiffSha256 = sha256Bytes(rawBytes);
		const wholeChunk = chunkOf(rawBytes);
		const splitA = chunkOf(rawBytes.subarray(0, 2));
		const splitB = chunkOf(rawBytes.subarray(2, 4));
		assert.equal(sha256Bytes(concat([splitA, splitB])), rawBdiffSha256);

		const runScenario = async (headMode: "ok" | "throw" | "missing") => {
			const next = random(31);
			const base = chunkOf(randomBytes(next, 64));
			let onDataList: (() => Promise<void>) | undefined;
			let headHookActive = false;
			const lateKeys = new Set([splitA.dataKey, splitB.dataKey]);
			class LatePublishStore extends LocalSnapshotObjectStore {
				override async listPage(
					prefix: string,
					options?: { readonly cursor?: string; readonly maxKeys?: number; readonly signal?: AbortSignal },
				) {
					const page = await super.listPage(prefix, options);
					if (prefix === "data/sha256/" && onDataList !== undefined) {
						const hook = onDataList;
						onDataList = undefined;
						await hook();
						headHookActive = true;
					}
					return page;
				}

				override async head(key: string, options?: { readonly signal?: AbortSignal }) {
					if (headHookActive && lateKeys.has(key)) {
						if (headMode === "throw") throw new Error(`transient metadata error for ${key}`);
						if (headMode === "missing") return undefined;
					}
					return await super.head(key, options);
				}
			}

			const store = newStore(LatePublishStore);
			const chain = new Chain(store, "c1", base);
			const gen1Layer: Layer = {
				generation: 1,
				snapshotId: "snap-orig-1",
				against: "base",
				chunks: [wholeChunk],
				rawBdiffSha256,
			};
			const gen1 = await chain.publish([gen1Layer], "snap-orig-1");
			// Advance c1 so gen 1 is superseded and prunable.
			chain.keepGenerations = 1;
			await chain.save(next, true);

			// A second chain publishes a valid alternate chunk split of the exact same raw layer right after Step 3's data scan.
			const lateLayer: Layer = {
				generation: 1,
				snapshotId: "snap-late-1",
				against: "base",
				chunks: [splitA, splitB],
				rawBdiffSha256,
			};
			const lateChain = new Chain(store, "late", base);
			onDataList = async () => {
				await lateChain.publish([lateLayer], "snap-late-1");
			};
			return { store, gen1 };
		};

		// 1. Happy path: head resolves both late chunks (2 + 2 = 4 bytes) and deletes superseded gen1.
		{
			const { store, gen1 } = await runScenario("ok");
			const result = await collect(store);
			assert.deepEqual(result.keptLayers, [
				{
					rawBdiffSha256,
					storedBytes: splitA.dataBytes + splitB.dataBytes,
					keptBy: [{ chain: "late", generation: 1, snapshotId: "snap-late-1" }],
				},
			]);
			assert.equal(keptLayersStoredBytes(result.keptLayers ?? []), 4);
			assert.equal(await store.head(gen1.manifestKey), undefined);
		}

		// 2. Transient head failure: rejects before deleting any object or manifest (never reports 0 bytes).
		{
			const { store, gen1 } = await runScenario("throw");
			await assert.rejects(() => collect(store), /transient metadata error/u);
			assert.ok(await store.head(gen1.manifestKey), "superseded manifest must stay intact on head failure");
			assert.ok(await store.head(wholeChunk.dataKey), "unreferenced chunk must stay intact on head failure");
		}

		// 3. Missing late chunk metadata (head returns undefined): rejects as corrupt before deleting anything.
		{
			const { store, gen1 } = await runScenario("missing");
			await assert.rejects(
				() => collect(store),
				(err: unknown) => typeof err === "object" && err !== null && (err as { code?: string }).code === "corrupt",
			);
			assert.ok(
				await store.head(gen1.manifestKey),
				"superseded manifest must stay intact when chunk metadata is missing",
			);
			assert.ok(
				await store.head(wholeChunk.dataKey),
				"unreferenced chunk must stay intact when chunk metadata is missing",
			);
		}
	});

	test("keeps an uploading save's layer until its manifest is published, inside the grace period", async () => {
		const store = newStore();
		const next = random(3);
		const chain = new Chain(store, "c1", chunkOf(randomBytes(next, 64)));
		await chain.save(next);
		// The save has uploaded its layer's chunks, but its manifest and head aren't published yet.
		const pending = layerOf(next, 2, "snap-pending", { generation: 1, snapshotId: chain.head!.snapshotId });
		for (const chunk of pending.chunks) {
			await store.putIfAbsent(chunk.dataKey, chunk.bytes, { sha256: chunk.dataSha256, size: chunk.dataBytes });
		}

		const result = await collectSnapshotStoreGarbage(store, {});

		assert.equal(result.status, "collected");
		assert.deepEqual(result.deleted, []);
		const published = await chain.publish([...chain.head!.stack, pending], "snap-pending");
		await assertRestorable(store, published, chain.base);
	});

	test("stopped part way through deleting, leaves every retained generation restorable, and a later run finishes", async () => {
		/** A store whose first batch of deletes removes one object and then fails, as a collector killed mid-run would. */
		class StoppedMidDelete extends LocalSnapshotObjectStore {
			stopped = false;
			override async deleteMany(
				keys: readonly SnapshotDeleteTarget[],
				options?: { readonly signal?: AbortSignal },
			): Promise<SnapshotDeleteManyResult> {
				if (this.stopped || keys.length === 0) return await super.deleteMany(keys, options);
				this.stopped = true;
				await super.deleteMany(keys.slice(0, 1), options);
				throw new Error("the collector was killed");
			}
		}
		const store = newStore(StoppedMidDelete) as StoppedMidDelete;
		const next = random(4);
		const chain = new Chain(store, "c1", chunkOf(randomBytes(next, 64)));
		await chain.save(next);
		await chain.save(next, true);
		chain.keepGenerations = 1;
		await chain.save(next, true);
		await chain.save(next);

		await assert.rejects(collect(store), /killed/u);
		for (const generation of chain.retained()) await assertRestorable(store, generation, chain.base);

		await collect(store);
		for (const generation of chain.retained()) await assertRestorable(store, generation, chain.base);
		const named = new Set([
			chain.base.dataKey,
			...chain.retained().flatMap((generation) => generation.stack.flatMap((l) => l.chunks.map((c) => c.dataKey))),
		]);
		assert.deepEqual([...(await storedDataKeys(store))].sort(), [...named].sort(), "nothing else is left");
	});

	test("random saves, resets, rollbacks, forks, retention and collections never lose a retained generation", async () => {
		for (const seed of [11, 12, 13]) {
			const store = newStore();
			const next = random(seed);
			const base = chunkOf(randomBytes(next, 64));
			const chains = [new Chain(store, `c${seed}`, base)];
			await chains[0]!.save(next);
			for (let step = 0; step < 30; step += 1) {
				const chain = chains[Math.floor(next() * chains.length)]!;
				const roll = next();
				if (roll < 0.5) {
					await chain.save(next);
				} else if (roll < 0.58) {
					await chain.save(next, true);
				} else if (roll < 0.66) {
					// A rollback publishes a retained generation's layers again as the next generation.
					const retained = chain.retained();
					const back = retained[Math.floor(next() * retained.length)]!;
					await chain.publish(back.stack, `snap-${chain.name}-rollback-${nextId++}`);
				} else if (roll < 0.72) {
					// A fork starts a new chain on a retained generation's layers.
					const retained = chain.retained();
					const from = retained[Math.floor(next() * retained.length)]!;
					const fork = new Chain(store, `${chain.name}-f${chains.length}`, base);
					await fork.publish(from.stack, `snap-${fork.name}-1-${nextId++}`);
					chains.push(fork);
				} else if (roll < 0.82) {
					chain.keepGenerations = 1 + Math.floor(next() * 4);
				} else {
					await collect(store);
					for (const each of chains) {
						for (const generation of each.retained()) await assertRestorable(store, generation, base);
					}
				}
			}
			await collect(store);
			const named = new Set<string>([base.dataKey]);
			for (const each of chains) {
				for (const generation of each.retained()) {
					await assertRestorable(store, generation, base);
					for (const layer of generation.stack) for (const chunk of layer.chunks) named.add(chunk.dataKey);
				}
			}
			assert.deepEqual(
				[...(await storedDataKeys(store))].sort(),
				[...named].sort(),
				`seed ${seed}: the store keeps exactly what the retained generations name`,
			);
		}
	}, 180_000);
});

describe("the layers a manifest names", () => {
	test("are kept even when its blobs list leaves one out", async () => {
		const store = newStore();
		const next = random(5);
		const base = chunkOf(randomBytes(next, 64));
		// A fork's first generation, on the two layers the chain it was forked from wrote.
		const lower = layerOf(next, 1, "snap-src-1", "base");
		const upper = layerOf(next, 2, "snap-src-2", { generation: 1, snapshotId: "snap-src-1" });
		for (const chunk of [base, ...lower.chunks, ...upper.chunks]) {
			await store.putIfAbsent(chunk.dataKey, chunk.bytes, { sha256: chunk.dataSha256, size: chunk.dataBytes });
		}
		const manifestBytes = new TextEncoder().encode(
			JSON.stringify({
				version: 4,
				chain: "c1",
				snapshotId: "snap-2",
				generation: 1,
				base: { compactKey: base.dataKey },
				diff: manifestLayer(upper),
				layers: [manifestLayer(lower), manifestLayer(upper)],
				history: [],
				blobs: [base.dataKey, ...upper.chunks.map((chunk) => chunk.dataKey)],
			}),
		);
		await publishSnapshot(store, {
			snapshotId: "snap-2",
			blobs: [],
			manifestBytes,
			chain: { chainId: "c1", writerId: "test", baseFingerprint: "b".repeat(64), expectedHeadGeneration: 0 },
		});

		const result = await collect(store);

		assert.deepEqual(result.deleted, []);
		assert.equal((await store.getHead("c1"))?.head.manifestKey, manifestObjectKey("snap-2"));
		for (const chunk of lower.chunks) assert.ok(await store.head(chunk.dataKey), "the lower layer's chunks stay");
	});
});
