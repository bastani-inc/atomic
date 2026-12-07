import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	manifestObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	loadImageManifest,
	loadImageManifestV3,
	manifestLayers,
} from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	initSnapshotWorktree,
	isSnapshotError,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

type Json = Record<string, unknown>;

const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

function corrupt(problem: string): (error: unknown) => boolean {
	return (error) =>
		isSnapshotError(error) &&
		error.code === "corrupt" &&
		error.retryable === false &&
		error.message.includes(`its manifest is invalid (${problem})`);
}

/** Two generations written by real saves, and a store to put hand-built manifests in. */
async function twoSavedGenerations(): Promise<{
	readonly store: SnapshotObjectStore;
	readonly first: Json;
	readonly second: Json;
}> {
	const sandbox = createSnapshotSandbox("atomic-stacked-manifest-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mount = sandbox.mount("a");
	const init = await initSnapshotWorktree({
		cwd: mount,
		baseId: prepared.base.baseId,
		chain: "s",
		snapshots,
		agentDir: sandbox.agentDir,
		env: {},
	});
	writeImageBlock(init.imagePath, BLOCK * 3, 0x31);
	const first = await saveSnapshot({ cwd: mount, chain: "s", snapshots, agentDir: sandbox.agentDir, env: {} });
	if (!first.saved) throw first.error;
	// Generation 2 rewrites generation 1's block, so each layer stores chunks the other doesn't.
	writeImageBlock(init.imagePath, BLOCK * 3, 0x33);
	writeImageBlock(init.imagePath, BLOCK * 3000, 0x32);
	const second = await saveSnapshot({
		cwd: mount,
		chain: "s",
		verifyTarget: true,
		snapshots,
		agentDir: sandbox.agentDir,
		env: {},
	});
	if (!second.saved) throw second.error;
	const read = (id: string): Json =>
		JSON.parse(readFileSync(join(sandbox.storeDir, "manifests", `${id}.json`), "utf8")) as Json;
	const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
	stores.push(store);
	return { store, first: read(first.snapshotId), second: read(second.snapshotId) };
}

function layerOf(manifest: Json, against: unknown): Json {
	return {
		generation: manifest.generation,
		snapshotId: manifest.snapshotId,
		against,
		...(manifest.diff as Json),
		imageBytes: manifest.imageBytes,
	};
}

function chunkKeys(layer: Json): string[] {
	return (layer.chunks as Json[]).map((chunk) => chunk.dataKey as string);
}

/** Generation 2 written as a stack: generation 1's diff against the base, then generation 2's diff on top of it. */
function stackOf(first: Json, second: Json): Json {
	const layers = [
		layerOf(first, "base"),
		layerOf(second, { generation: first.generation, snapshotId: first.snapshotId }),
	];
	return withLayers(second, layers);
}

function withLayers(manifest: Json, layers: Json[]): Json {
	const base = manifest.base as Json;
	const blobs = [...new Set([base.compactKey as string, ...layers.flatMap(chunkKeys)])];
	return { ...manifest, version: 4, layers, blobs };
}

let counter = 0;
async function put(
	store: SnapshotObjectStore,
	manifest: Json,
	edit: (json: string) => string = (json) => json,
): Promise<{ id: string; sha: string }> {
	counter += 1;
	const id = `snap-stack-${counter}`;
	const bytes = new TextEncoder().encode(edit(JSON.stringify({ ...manifest, snapshotId: id })));
	const sha = sha256Bytes(bytes);
	await store.putIfAbsent(manifestObjectKey(id), bytes, { sha256: sha, size: bytes.byteLength });
	return { id, sha };
}

describe("stacked snapshot manifests", () => {
	test("load a generation stacked from layers and list its layers oldest first", async () => {
		const { store, first, second } = await twoSavedGenerations();
		const { id, sha } = await put(store, stackOf(first, second));
		const loaded = await loadImageManifest(store, id, sha);
		assert.equal(loaded.version, 4);
		assert.deepEqual(
			manifestLayers(loaded).map((layer) => [layer.generation, layer.snapshotId, layer.against]),
			[
				[1, first.snapshotId, "base"],
				[2, second.snapshotId, { generation: 1, snapshotId: first.snapshotId }],
			],
		);
	});

	test("read a generation saved as one diff as a single layer against the base", async () => {
		const { store, second } = await twoSavedGenerations();
		const { id } = await put(store, second);
		const loaded = await loadImageManifest(store, id);
		assert.equal(loaded.version, 3);
		const diff = second.diff as Json;
		assert.deepEqual(manifestLayers(loaded), [
			{
				generation: 2,
				snapshotId: id,
				against: "base",
				chunkSizeBytes: diff.chunkSizeBytes,
				chunks: diff.chunks,
				rangeCount: diff.rangeCount,
				diffDataBytes: diff.diffDataBytes,
				storedBytes: diff.storedBytes,
				rawBdiffSha256: diff.rawBdiffSha256,
				imageBytes: second.imageBytes,
				targetRawSha256: diff.targetRawSha256,
			},
		]);
		assert.match(String(diff.targetRawSha256), /^[0-9a-f]{64}$/u);
	});

	test("a single-diff generation with fields a stack doesn't define reads as a layer a stack can build on", async () => {
		const { store, first, second } = await twoSavedGenerations();
		const diff = first.diff as Json;
		const [chunk0, ...rest] = diff.chunks as Json[];
		const [range0, ...otherRanges] = chunk0!.ranges as Json[];
		const extended = {
			...first,
			diff: {
				...diff,
				chunks: [{ ...chunk0, note: "kept by v3", ranges: [{ ...range0, zero: false }, ...otherRanges] }, ...rest],
			},
		};
		const single = await put(store, extended);
		const [lower] = manifestLayers(await loadImageManifest(store, single.id));
		const stacked = await put(
			store,
			withLayers(second, [lower as unknown as Json, layerOf(second, { generation: 1, snapshotId: single.id })]),
		);
		assert.deepEqual(
			manifestLayers(await loadImageManifest(store, stacked.id)).map((layer) => layer.chunks),
			[(first.diff as Json).chunks, (second.diff as Json).chunks],
		);
	});

	test("the single-diff reader refuses a stacked generation instead of applying its last layer alone", async () => {
		const { store, first, second } = await twoSavedGenerations();
		const { id } = await put(store, stackOf(first, second));
		await assert.rejects(loadImageManifestV3(store, id), corrupt('unexpected top-level field "layers"'));
	});

	test("accept up to 16 layers and refuse more", async () => {
		const { store, first, second } = await twoSavedGenerations();
		const stackOfDepth = (depth: number): Json => {
			const layers: Json[] = [];
			for (let generation = 1; generation <= depth; generation++) {
				const from = generation === depth ? second : first;
				const previous = layers.at(-1);
				layers.push({
					...layerOf(
						from,
						previous ? { generation: previous.generation, snapshotId: previous.snapshotId } : "base",
					),
					generation,
					snapshotId: `layer-${generation}`,
				});
			}
			return withLayers({ ...second, generation: depth }, layers);
		};
		const sixteen = await put(store, stackOfDepth(16));
		assert.equal(manifestLayers(await loadImageManifest(store, sixteen.id)).length, 16);
		const seventeen = await put(store, stackOfDepth(17));
		await assert.rejects(loadImageManifest(store, seventeen.id), corrupt("layers must be a list of 2 to 16 layers"));
	});

	test("refuse a stack whose layers don't chain from the base to this generation's diff", async () => {
		const { store, first, second } = await twoSavedGenerations();
		const stack = stackOf(first, second);
		const [lower, upper] = stack.layers as [Json, Json];
		const withUpper = (changes: Json): Json => ({ ...stack, layers: [lower, { ...upper, ...changes }] });
		const withLower = (changes: Json): Json => ({ ...stack, layers: [{ ...lower, ...changes }, upper] });
		const otherDigest = "e".repeat(64);
		const baseKey = (second.base as Json).compactKey as string;
		const cases: [string, Json, string][] = [
			["one layer", { ...stack, layers: [upper] }, "layers must be a list of 2 to 16 layers"],
			["layers not a list", { ...stack, layers: {} }, "layers must be a list of 2 to 16 layers"],
			["layer not an object", { ...stack, layers: [lower, "upper"] }, "layer 2: must be a JSON object"],
			["unexpected layer field", withUpper({ padding: 1 }), 'layer 2: unexpected field "padding"'],
			[
				"first layer on another layer",
				withLower({ against: { generation: 1, snapshotId: "x" } }),
				'layer 1: the first layer must apply against "base"',
			],
			[
				"later layer on the base",
				withUpper({ against: "base" }),
				"layer 2: against must name the generation and snapshotId of the layer before it",
			],
			[
				"later layer on another generation",
				withUpper({ against: { generation: 7, snapshotId: first.snapshotId } }),
				"layer 2: against must name the generation and snapshotId of the layer before it",
			],
			[
				"later layer on another snapshot",
				withUpper({ against: { generation: 1, snapshotId: "snap-other" } }),
				"layer 2: against must name the generation and snapshotId of the layer before it",
			],
			[
				"later layer naming extra fields",
				withUpper({ against: { generation: 1, snapshotId: first.snapshotId, chain: "s" } }),
				"layer 2: against must name the generation and snapshotId of the layer before it",
			],
			[
				"repeated layer snapshot",
				withUpper({ snapshotId: first.snapshotId }),
				"layer 2: snapshotId repeats an earlier layer's",
			],
			["layer generation zero", withLower({ generation: 0 }), "layer 1: generation must be a positive integer"],
			["layer snapshot id", withLower({ snapshotId: "../x" }), "layer 1: snapshotId is invalid"],
			["layer image size", withLower({ imageBytes: 0 }), "layer 1: imageBytes must be a bounded positive integer"],
			["layer chunks not a list", withLower({ chunks: {} }), "layer 1: chunks must be a list"],
			[
				"layer diff header",
				withLower({ rawBdiffSha256: "zz" }),
				"layer 1: diff header fields are invalid or out of bounds",
			],
			[
				"layer totals",
				withLower({ rangeCount: (lower.rangeCount as number) + 1 }),
				"layer 1: manifest diff totals or rangeCount do not match chunks",
			],
			[
				"last layer is not this generation's diff",
				withUpper({ rawBdiffSha256: otherDigest }),
				"the last layer must be this generation's diff and image size",
			],
			[
				"last layer with other chunks",
				withUpper({
					chunks: lower.chunks,
					rangeCount: lower.rangeCount,
					diffDataBytes: lower.diffDataBytes,
					storedBytes: lower.storedBytes,
				}),
				"the last layer must be this generation's diff and image size",
			],
			[
				"last layer without the recorded image digest",
				withUpper({ targetRawSha256: undefined }),
				"the last layer must be this generation's diff and image size",
			],
			[
				"blobs missing a lower layer's chunks",
				{ ...stack, blobs: [baseKey, ...chunkKeys(upper)] },
				"blobs must list exactly the referenced chunk keys (and optional base compact key)",
			],
			[
				"blobs repeated",
				{ ...stack, blobs: [...(stack.blobs as string[]), baseKey] },
				"blobs must list exactly the referenced chunk keys (and optional base compact key)",
			],
			["version", { ...stack, version: 5 }, 'unexpected top-level field "layers"'],
		];
		for (const [label, variant, problem] of cases) {
			const { id } = await put(store, variant);
			await assert.rejects(loadImageManifest(store, id), corrupt(problem), label);
		}
	});

	test("refuse fields a stack's diff, chunks or ranges don't define, even when both copies of the last layer carry them", async () => {
		const { store, first, second } = await twoSavedGenerations();
		const stack = stackOf(first, second);
		const [lower, upper] = stack.layers as [Json, Json];
		const diff = stack.diff as Json;
		const withChunk0 = (owner: Json, changes: Json): Json => {
			const chunks = owner.chunks as Json[];
			return { ...owner, chunks: [{ ...chunks[0], ...changes }, ...chunks.slice(1)] };
		};
		const withRange0 = (owner: Json, changes: Json): Json => {
			const chunk = (owner.chunks as Json[])[0]!;
			const ranges = chunk.ranges as Json[];
			return withChunk0(owner, { ranges: [{ ...ranges[0], ...changes }, ...ranges.slice(1)] });
		};
		const cases: [string, Json, string][] = [
			["diff field", { ...stack, diff: { ...diff, note: 1 } }, 'unexpected diff field "note"'],
			[
				"same chunk field in the diff and its layer",
				{
					...stack,
					diff: withChunk0(diff, { meta: { a: [1] } }),
					layers: [lower, withChunk0(upper, { meta: { a: [1] } })],
				},
				'unexpected chunk field "meta"',
			],
			[
				"prototype-looking chunk field in a lower layer",
				{ ...stack, layers: [withChunk0(lower, { ["__proto__"]: { polluted: true } }), upper] },
				'layer 1: unexpected chunk field "__proto__"',
			],
			[
				"range field in a lower layer",
				{ ...stack, layers: [withRange0(lower, { zero: true }), upper] },
				'layer 1: unexpected range field "zero"',
			],
		];
		for (const [label, variant, problem] of cases) {
			const { id } = await put(store, variant);
			await assert.rejects(loadImageManifest(store, id), corrupt(problem), label);
		}
		// Nested past what a recursive comparison could walk, and refused as corrupt before anything walks it.
		const deep = `${"[".repeat(100_000)}${"]".repeat(100_000)}`;
		const nested = await put(
			store,
			{ ...stack, diff: withChunk0(diff, { meta: "DEEP" }), layers: [lower, withChunk0(upper, { meta: "DEEP" })] },
			(json) => json.replaceAll('"DEEP"', deep),
		);
		await assert.rejects(loadImageManifest(store, nested.id), corrupt('unexpected chunk field "meta"'));
	});

	test("accept a fork's carried layer labels, a rollback's copied stack, and blobs without the base", async () => {
		const { store, first, second } = await twoSavedGenerations();
		const stack = stackOf(first, second);
		const [lower, upper] = stack.layers as [Json, Json];
		// A fork's generation 1 carried its source chain's layers up to generation 5; the new chain's generation 2
		// then stacked its own layer on them.
		const carried = {
			...lower,
			generation: 5,
			snapshotId: "snap-source-5",
			against: { generation: 1, snapshotId: first.snapshotId },
		};
		const forkThenSave = withLayers(second, [
			lower,
			carried,
			{ ...upper, against: { generation: 5, snapshotId: "snap-source-5" } },
		]);
		// Rolling that chain back to its generation 1 publishes generation 4 with those carried layers.
		const rollbackCopy = {
			...withLayers(second, [lower, { ...carried, ...pickDiff(upper) }]),
			generation: 4,
			rolledBackFromGeneration: 1,
		};
		const withoutBase = { ...stack, blobs: [...new Set([...chunkKeys(lower), ...chunkKeys(upper)])] };
		for (const [label, variant, labels] of [
			["fork then save", forkThenSave, [1, 5, 2]],
			["rollback copy", rollbackCopy, [1, 5]],
			["blobs without the base", withoutBase, [1, 2]],
		] as const) {
			const { id } = await put(store, variant);
			const loaded = await loadImageManifest(store, id);
			assert.deepEqual(
				manifestLayers(loaded).map((layer) => layer.generation),
				labels,
				label,
			);
		}
	});
});

/** The fields that make a layer this generation's diff. */
function pickDiff(layer: Json): Json {
	const { chunkSizeBytes, chunks, rangeCount, diffDataBytes, storedBytes, rawBdiffSha256, targetRawSha256 } = layer;
	return { chunkSizeBytes, chunks, rangeCount, diffDataBytes, storedBytes, rawBdiffSha256, targetRawSha256 };
}
