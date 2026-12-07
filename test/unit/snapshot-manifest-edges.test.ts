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
import { assertHistoryRecordMatchesManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	type BlockdiffImageManifestV3,
	extractChainHistory,
	initSnapshotWorktree,
	isSnapshotError,
	loadImageManifestV3,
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

/** A manifest a real save wrote, generation 2 of chain "m", and the store it is in. */
async function realManifest(): Promise<{ readonly store: SnapshotObjectStore; readonly manifest: Json }> {
	const sandbox = createSnapshotSandbox("atomic-manifest-edges-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mount = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mount, baseId: prepared.base.baseId, chain: "m", ...common });
	writeImageBlock(init.imagePath, BLOCK * 3, 0x31);
	const first = await saveSnapshot({ cwd: mount, chain: "m", ...common });
	if (!first.saved) throw first.error;
	writeImageBlock(init.imagePath, BLOCK * 5, 0x33);
	const saved = await saveSnapshot({ cwd: mount, chain: "m", ...common });
	if (!saved.saved) throw saved.error;
	const manifest = JSON.parse(
		readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
	) as Json;
	const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
	stores.push(store);
	return { store, manifest };
}

let counter = 0;
async function put(store: SnapshotObjectStore, manifest: Json | string): Promise<string> {
	counter += 1;
	const id = `snap-edge-${counter}`;
	const body = typeof manifest === "string" ? manifest : JSON.stringify({ ...manifest, snapshotId: id });
	const bytes = new TextEncoder().encode(body);
	await store.putIfAbsent(manifestObjectKey(id), bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength });
	return id;
}

function with_(manifest: Json, changes: Json, base: Json = {}, diff: Json = {}): Json {
	return {
		...structuredClone(manifest),
		...changes,
		base: { ...(manifest.base as Json), ...base },
		diff: { ...(manifest.diff as Json), ...diff },
	};
}

/** The detail of the error a manifest is refused with, between "its manifest is invalid (" and ")". */
async function refusal(store: SnapshotObjectStore, manifest: Json | string): Promise<string> {
	const id = await put(store, manifest);
	const error = await loadImageManifestV3(store, id).then(
		() => assert.fail("the manifest loaded"),
		(caught: unknown) => caught,
	);
	assert.ok(isSnapshotError(error), String(error));
	assert.equal(error.code, "corrupt");
	return /its manifest is invalid \((.*)\)\. Run/u.exec(error.message)?.[1] ?? error.message;
}

describe("a stored manifest", () => {
	test("is refused when it isn't a JSON object", async () => {
		const { store } = await realManifest();
		for (const text of ["[1]", "null", "7"]) {
			assert.equal(await refusal(store, text), "manifest root must be a JSON object", text);
		}
	});

	test("of another platform's image passes the format check and is held to its base's identity", async () => {
		const { store, manifest } = await realManifest();
		const other = manifest.imageFormat === "apfs-sparseimage" ? "vhdx-ntfs" : "apfs-sparseimage";
		assert.equal(
			await refusal(store, with_(manifest, { imageFormat: other })),
			"base.baseId does not match imageFormat and base.rawSha256",
		);
	});

	// Only Linux makes raw images; a sparse bundle or dynamic disk grows as the worktree fills.
	test.skipIf(process.platform !== "linux")(
		"of a raw image is refused when its size differs from its base's",
		async () => {
			const { store, manifest } = await realManifest();
			assert.equal(
				await refusal(store, with_(manifest, { imageBytes: 16781312 })),
				"the image size (16781312 bytes) differs from its base's (16777216 bytes)",
			);
		},
	);

	test("is refused when its base's segment states don't fit the base's size", async () => {
		const { store, manifest } = await realManifest();
		assert.equal(
			await refusal(store, with_(manifest, {}, { rawSha256SegmentStates: ["a".repeat(64)] })),
			"base.rawSha256SegmentStates has 1 states, but a 16777216-byte image has 0",
		);
	});

	test("is refused when the SHA-256 of its whole image isn't text", async () => {
		const { store, manifest } = await realManifest();
		assert.equal(
			await refusal(store, with_(manifest, {}, {}, { targetRawSha256: ["a".repeat(64)] })),
			"diff header fields are invalid or out of bounds",
		);
	});

	describe("that says it was forked", () => {
		const forked = "forkedFrom must name a valid source chain, generation, and snapshotId";
		const valid = { chain: "other-chain", generation: 4, snapshotId: "snap-x" };
		const firstGeneration = (manifest: Json, changes: Json) =>
			with_(manifest, { history: undefined, generation: 1, ...changes });

		test("is refused when the source it names isn't a chain, generation and snapshot ID", async () => {
			const { store, manifest } = await realManifest();
			for (const forkedFrom of [null, { ...valid, chain: 123 }, { ...valid, snapshotId: 123 }]) {
				assert.equal(
					await refusal(store, firstGeneration(manifest, { forkedFrom })),
					forked,
					JSON.stringify(forkedFrom),
				);
			}
		});

		test("is refused past its chain's first generation", async () => {
			const { store, manifest } = await realManifest();
			assert.equal(
				await refusal(store, with_(manifest, { history: undefined, forkedFrom: valid })),
				"forkedFrom is only allowed on generation 1 of a forked chain, with no history and no rollback",
			);
		});

		test("is refused on a first generation that lists earlier generations", async () => {
			const { store, manifest } = await realManifest();
			assert.equal(
				await refusal(store, with_(manifest, { generation: 1, forkedFrom: valid })),
				"forkedFrom is only allowed on generation 1 of a forked chain, with no history and no rollback",
			);
		});

		test("is refused with an attestation, as is a rollback", async () => {
			const { store, manifest } = await realManifest();
			const attested = "a rollback or fork generation carries an attestation the mount helper never made for it";
			assert.equal(
				await refusal(store, firstGeneration(manifest, { forkedFrom: valid, attestation: { sig: "s" } })),
				attested,
			);
			assert.equal(
				await refusal(store, with_(manifest, { rolledBackFromGeneration: 1, attestation: { sig: "s" } })),
				attested,
			);
		});
	});
});

describe("a history record checked against the manifest it names", () => {
	const manifest = {
		snapshotId: "snap-3",
		generation: 3,
		chain: "c",
		baseId: "base-x",
		base: { baseId: "base-x" },
	} as unknown as BlockdiffImageManifestV3;
	const record = { generation: 3, snapshotId: "snap-3", baseId: "base-x" };

	test("passes when they agree", () => {
		assertHistoryRecordMatchesManifest("c", record, manifest);
		assertHistoryRecordMatchesManifest("c", record, { ...manifest, chain: undefined } as BlockdiffImageManifestV3);
	});

	for (const [label, recordChanges, manifestChanges, message] of [
		[
			"another snapshot",
			{ snapshotId: "snap-9" },
			{},
			'History record for chain "c" generation 3 names snapshot "snap-9", but manifest declares "snap-3".',
		],
		[
			"another generation",
			{ generation: 4 },
			{},
			'History record for chain "c" generation 4 disagrees with manifest "snap-3" generation (3).',
		],
		[
			"another base",
			{ baseId: "base-y" },
			{},
			'History record for chain "c" generation 3 names base "base-y", but manifest "snap-3" declares "base-x".',
		],
		[
			"a base the manifest's own base record doesn't name",
			{},
			{ base: { baseId: "base-y" } },
			'History record for chain "c" generation 3 names base "base-x", but manifest "snap-3" declares "base-x".',
		],
		[
			"another chain",
			{},
			{ chain: "d" },
			'History record for chain "c" generation 3 points to manifest "snap-3" belonging to chain "d".',
		],
	] as const) {
		test(`is refused for ${label}`, () => {
			assert.throws(
				() =>
					assertHistoryRecordMatchesManifest("c", { ...record, ...recordChanges }, {
						...manifest,
						...manifestChanges,
					} as BlockdiffImageManifestV3),
				(error) =>
					isSnapshotError(error) &&
					error.code === "corrupt" &&
					error.message === message &&
					error.retryable === false,
			);
		});
	}
});

describe("a chain's history", () => {
	test("keeps an earlier record of the head's snapshot that has another generation", () => {
		const manifest = {
			snapshotId: "snap-2",
			createdAt: "2026-03-03T00:00:00Z",
			base: { baseId: "base-x" },
			diff: { storedBytes: 10, diffDataBytes: 20 },
			history: [
				{ generation: 1, snapshotId: "snap-1" },
				{ generation: 2, snapshotId: "snap-2" },
			],
		} as unknown as BlockdiffImageManifestV3;
		assert.deepEqual(
			extractChainHistory(manifest, 3, "a".repeat(64)).map((record) => [record.generation, record.snapshotId]),
			[
				[1, "snap-1"],
				[2, "snap-2"],
				[3, "snap-2"],
			],
		);
	});

	test("keeps an earlier record that has the head's generation but another snapshot", () => {
		const manifest = {
			snapshotId: "snap-3",
			createdAt: "2026-03-03T00:00:00Z",
			base: { baseId: "base-x" },
			diff: { storedBytes: 10, diffDataBytes: 20 },
			history: [
				{ generation: 2, snapshotId: "snap-2" },
				{ generation: 3, snapshotId: "snap-3-before" },
			],
		} as unknown as BlockdiffImageManifestV3;
		assert.deepEqual(
			extractChainHistory(manifest, 3, "a".repeat(64)).map((record) => [record.generation, record.snapshotId]),
			[
				[2, "snap-2"],
				[3, "snap-3-before"],
				[3, "snap-3"],
			],
		);
	});
});
