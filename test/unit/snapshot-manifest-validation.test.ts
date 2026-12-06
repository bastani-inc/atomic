import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	manifestObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	assertHeadMatchesManifest,
	assertMountPointEmptyBeforeFreshMount,
	assertValidChainHead,
	assertValidSnapshotId,
} from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	appendGenerationHistory,
	type BlockdiffImageManifest,
	buildHeadSummary,
	extractChainHistory,
	formatHeadAdvancedMessage,
	initSnapshotWorktree,
	isSnapshotError,
	loadImageManifest,
	mintWorktreeChainId,
	removeLinkCommand,
	resolveChainKey,
	type SnapshotGenerationRecord,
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

const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

function corrupt(message: string | RegExp): (error: unknown) => boolean {
	return (error) =>
		isSnapshotError(error) &&
		error.code === "corrupt" &&
		error.retryable === false &&
		(typeof message === "string" ? error.message === message : message.test(error.message));
}

const DIGEST = "a".repeat(64);

/** The message for a manifest loaded without its chain: what is wrong, then how to restore another generation. */
function unusableManifest(id: string, problem: string): string {
	return (
		`Snapshot "${id}" cannot be used: ${problem}. ` +
		"Run `atomic snapshots list --chain <chain>` to see its other generations, then restore a good one with " +
		"`atomic snapshots rollback --chain <chain> --generation N`, or continue from it on a new chain with " +
		"`atomic snapshots fork --from-chain <chain> --generation N`."
	);
}

describe("snapshot identifiers", () => {
	test("accepts plain identifiers up to 128 characters", () => {
		for (const id of ["snap-0123abcd", "a", "A.b_c-9", `s${"x".repeat(127)}`]) {
			assert.equal(assertValidSnapshotId(id), id);
		}
	});

	test("refuses empty, dotted, path-like, oversized or non-string identifiers", () => {
		for (const id of [
			"",
			".",
			"..",
			"snap..1",
			"-snap",
			".snap",
			"snap/1",
			"snap\\1",
			"snap 1",
			`s${"x".repeat(128)}`,
		]) {
			assert.throws(() => assertValidSnapshotId(id), corrupt(`Invalid snapshot identifier "${id}".`), id);
		}
		assert.throws(() => assertValidSnapshotId(7 as unknown as string), corrupt('Invalid snapshot identifier "7".'));
	});
});

describe("chain head records", () => {
	const head = {
		version: 1,
		generation: 2,
		writerId: "host-1-abcd",
		snapshotId: "snap-1",
		manifestKey: manifestObjectKey("snap-1"),
		manifestSha256: DIGEST,
		baseFingerprint: "b".repeat(64),
		updatedAt: "2026-01-01T00:00:00.000Z",
	};
	const prefix = "Chain head metadata is corrupt";

	test("accept a well-formed head", () => {
		assertValidChainHead(head);
		assertValidChainHead({ ...head, writerId: "w".repeat(128), baseFingerprint: "f".repeat(128) }, "c1");
	});

	test("name the first field of a head that is malformed", () => {
		const cases: [Record<string, unknown> | null, string][] = [
			[null, "expected a JSON object"],
			[{ ...head, version: 2 }, "version must be 1 (got 2)"],
			[{ ...head, version: undefined }, "version must be 1 (got undefined)"],
			[{ ...head, generation: 0 }, "generation must be a positive integer (got 0)"],
			[{ ...head, generation: 1.5 }, "generation must be a positive integer (got 1.5)"],
			[{ ...head, generation: "2" }, "generation must be a positive integer (got 2)"],
			[{ ...head, generation: 2 ** 53 }, `generation must be a positive integer (got ${2 ** 53})`],
			[{ ...head, snapshotId: 5 }, 'snapshotId "5" is invalid'],
			[{ ...head, snapshotId: "../escape" }, 'snapshotId "../escape" is invalid'],
			[{ ...head, snapshotId: "a..b" }, 'snapshotId "a..b" is invalid'],
			[
				{ ...head, manifestSha256: "A".repeat(64) },
				'manifestSha256 for "snap-1" is not a valid 64-character hex digest',
			],
			[{ ...head, manifestSha256: undefined }, 'manifestSha256 for "snap-1" is not a valid 64-character hex digest'],
			[
				{ ...head, manifestKey: manifestObjectKey("snap-2") },
				`manifestKey "${manifestObjectKey("snap-2")}" does not match snapshotId "snap-1"`,
			],
			[{ ...head, manifestKey: undefined }, 'manifestKey "undefined" does not match snapshotId "snap-1"'],
			[{ ...head, writerId: "" }, "writerId must be a non-empty string up to 128 characters"],
			[{ ...head, writerId: "w".repeat(129) }, "writerId must be a non-empty string up to 128 characters"],
			[{ ...head, baseFingerprint: 7 }, "baseFingerprint must be a non-empty string up to 128 characters"],
			[
				{ ...head, baseFingerprint: "f".repeat(129) },
				"baseFingerprint must be a non-empty string up to 128 characters",
			],
			[{ ...head, updatedAt: "yesterday" }, "updatedAt must be a valid timestamp"],
			[{ ...head, updatedAt: "" }, "updatedAt must be a valid timestamp"],
			[{ ...head, updatedAt: `2026-01-01T00:00:00.000Z${" ".repeat(60)}` }, "updatedAt must be a valid timestamp"],
		];
		for (const [bad, detail] of cases) {
			assert.throws(() => assertValidChainHead(bad as never), corrupt(`${prefix}: ${detail}`), JSON.stringify(bad));
		}
		assert.throws(
			() => assertValidChainHead({ ...head, version: 3 }, "chain-7"),
			corrupt('Chain "chain-7" head metadata is corrupt: version must be 1 (got 3)'),
		);
	});

	test("check that a head and its manifest agree", () => {
		const manifest = { snapshotId: "snap-1", generation: 2, chain: "c1" } as unknown as BlockdiffImageManifest;
		assertHeadMatchesManifest("c1", { generation: 2, snapshotId: "snap-1" }, manifest);
		assertHeadMatchesManifest("c1", { generation: 2, snapshotId: "snap-1" }, {
			...manifest,
			chain: undefined,
		} as never);
		assert.throws(
			() => assertHeadMatchesManifest("c1", { generation: 3, snapshotId: "snap-1" }, manifest),
			corrupt('Chain "c1" head generation (3) disagrees with manifest "snap-1" generation (2).'),
		);
		assert.throws(
			() => assertHeadMatchesManifest("other", { generation: 2, snapshotId: "snap-1" }, manifest),
			corrupt('Chain "other" head points to manifest "snap-1" belonging to chain "c1".'),
		);
	});
});

describe("mounting over an existing directory", () => {
	test("refuses a link or a file where the worktree's folder should be, saying which", async () => {
		const sandbox = createSnapshotSandbox("atomic-mountpoint-");
		const target = join(sandbox.root, "elsewhere");
		mkdirSync(target);
		writeFileSync(join(target, "keep.txt"), "x");
		const link = join(sandbox.root, "linked");
		symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
		await assert.rejects(
			assertMountPointEmptyBeforeFreshMount(link),
			(error) =>
				isSnapshotError(error) &&
				error.code === "target-not-empty" &&
				error.message ===
					`"${link}" is a link (a junction or symbolic link) to "${target}", so Atomic won't mount a worktree there. ` +
						`Remove the link itself (\`${removeLinkCommand(link)}\`), which leaves "${target}" as it is, or choose another folder.`,
		);
		const file = join(sandbox.root, "file");
		writeFileSync(file, "x");
		await assert.rejects(
			assertMountPointEmptyBeforeFreshMount(file),
			(error) =>
				isSnapshotError(error) &&
				error.code === "target-not-empty" &&
				error.message ===
					`"${file}" is a file, not a folder, so Atomic won't mount a worktree there. Move it aside or choose another folder.`,
		);
	});

	test("refuses a directory that already holds files and allows an empty or missing one", async () => {
		const sandbox = createSnapshotSandbox("atomic-mountpoint-");
		const dir = join(sandbox.root, "target");
		await assertMountPointEmptyBeforeFreshMount(dir);
		mkdirSync(dir);
		await assertMountPointEmptyBeforeFreshMount(dir);
		for (const name of ["a.txt", "b.txt", "c.txt"]) writeFileSync(join(dir, name), "x");
		await assert.rejects(
			assertMountPointEmptyBeforeFreshMount(dir),
			(error) =>
				isSnapshotError(error) &&
				error.code === "target-not-empty" &&
				error.message ===
					`The folder "${dir}" is not empty (a.txt, b.txt, c.txt), and a worktree image mounted there would hide those files. Empty the folder or choose another one, or pass --force (force: true in the SDK) to mount over it anyway.`,
		);
		writeFileSync(join(dir, "d.txt"), "x");
		writeFileSync(join(dir, "e.txt"), "x");
		await assert.rejects(
			assertMountPointEmptyBeforeFreshMount(dir),
			/\(a\.txt, b\.txt, c\.txt \(\+2 more\)\), and /u,
		);
	});
});

describe("chain key choice", () => {
	const noChain =
		"This checkout has no snapshot chain yet. Pass --chain <id> (or set ATOMIC_SNAPSHOTS_CHAIN); `atomic snapshots status` or the `atomic snapshots save` output in the worktree you saved from prints it.";

	test("prefers the configured chain, then the worktree marker, then the session default", () => {
		const all = { defaultChain: " session ", markerChain: " marker ", mintIfMissing: true };
		assert.equal(resolveChainKey({ config: { chain: " configured " }, ...all }), "configured");
		assert.equal(resolveChainKey({ config: { chain: "   " }, ...all }), "marker");
		assert.equal(resolveChainKey({ config: {}, ...all }), "marker");
		assert.equal(resolveChainKey({ config: {}, ...all, markerChain: "  " }), "session");
		assert.equal(resolveChainKey({ config: {}, ...all, defaultChain: "  " }), "marker");
		assert.equal(resolveChainKey({ config: {}, markerChain: "marker", mintIfMissing: false }), "marker");
	});

	test("mints a fresh chain id only when allowed and when the marker is set aside", () => {
		const minted = resolveChainKey({ config: {}, markerChain: "marker", forceNewRandom: true, mintIfMissing: true });
		assert.match(minted, /^chain-[0-9a-f]{16}$/u);
		assert.match(resolveChainKey({ config: {}, markerChain: "  ", mintIfMissing: true }), /^chain-[0-9a-f]{16}$/u);
		assert.equal(
			resolveChainKey({ config: {}, defaultChain: "session", forceNewRandom: true, mintIfMissing: true }),
			"session",
		);
		assert.match(mintWorktreeChainId(), /^chain-[0-9a-f]{16}$/u);
		assert.notEqual(mintWorktreeChainId(), mintWorktreeChainId());
		// Image folders under snapshots.imageDir are named `wt-<24 hex>`; a chain ID never looks like one.
		assert.doesNotMatch(mintWorktreeChainId(), /^wt-/u);
	});

	test("explains how to pick a chain when none is known and minting is not allowed", () => {
		for (const options of [
			{ config: {}, mintIfMissing: false },
			{ config: {}, markerChain: "marker", forceNewRandom: true, mintIfMissing: false },
		]) {
			assert.throws(
				() => resolveChainKey(options),
				(error) =>
					isSnapshotError(error) &&
					error.code === "no-chain" &&
					error.retryable === false &&
					error.message === noChain,
			);
		}
	});
});

describe("chain history helpers", () => {
	test("explain a head that moved ahead, with and without its update time", () => {
		const base = { chain: "c1", worktree: "/work/wt", headGeneration: 5, expectedGeneration: 3 };
		const tail =
			'Your local changes are untouched in this worktree and were not saved to "c1". ' +
			"Run `atomic snapshots fork --new-chain` to save this worktree as generation 1 of a new chain, " +
			"or move your local changes aside and run `atomic snapshots restore` to switch to generation 5.";
		const why = "another save, restore or rollback of the chain, on this machine or another, moved the head since.";
		assert.equal(
			formatHeadAdvancedMessage({ ...base, headUpdatedAt: "2026-01-02T03:04:05Z" }),
			'The head of chain "c1" is generation 5 (updated 2026-01-02T03:04:05Z), but the worktree at /work/wt is at ' +
				`generation 3: ${why} ${tail}`,
		);
		assert.equal(
			formatHeadAdvancedMessage(base),
			`The head of chain "c1" is generation 5, but the worktree at /work/wt is at generation 3: ${why} ${tail}`,
		);
	});

	test("keep only the newest generations when a cap is set", () => {
		const rec = (generation: number) => ({ generation }) as unknown as SnapshotGenerationRecord;
		const prior = [rec(1), rec(2), rec(3)];
		assert.deepEqual(
			appendGenerationHistory(prior, rec(4)).map((r) => r.generation),
			[1, 2, 3, 4],
		);
		assert.deepEqual(
			appendGenerationHistory(prior, rec(4), 2).map((r) => r.generation),
			[3, 4],
		);
		assert.deepEqual(
			appendGenerationHistory(prior, rec(4), 4).map((r) => r.generation),
			[1, 2, 3, 4],
		);
		assert.deepEqual(
			appendGenerationHistory(prior, rec(4), 1).map((r) => r.generation),
			[4],
		);
	});

	const manifest = {
		snapshotId: "snap-3",
		createdAt: "2026-03-03T00:00:00Z",
		engine: "content",
		base: { baseId: "base-x", rawSha256: "r".repeat(64), envHash: "sha256:env" },
		diff: { storedBytes: 10, diffDataBytes: 20 },
		history: [
			{ generation: 1, snapshotId: "snap-1" },
			{ generation: 2, snapshotId: "snap-2" },
			{ generation: 3, snapshotId: "snap-3" },
		],
	} as unknown as BlockdiffImageManifest;

	test("append the head to its recorded history without repeating it", () => {
		const history = extractChainHistory(manifest, 3, DIGEST);
		assert.deepEqual(
			history.map((h) => [h.generation, h.snapshotId]),
			[
				[1, "snap-1"],
				[2, "snap-2"],
				[3, "snap-3"],
			],
		);
		assert.deepEqual(history[2], {
			generation: 3,
			snapshotId: "snap-3",
			manifestKey: manifestObjectKey("snap-3"),
			manifestSha256: DIGEST,
			baseId: "base-x",
			dataBytes: 10,
			diffDataBytes: 20,
			createdAt: "2026-03-03T00:00:00Z",
		});

		const decorated = {
			...manifest,
			history: undefined,
			attestation: { sig: "s" },
			rolledBackFromGeneration: 1,
			forkedFrom: { chain: "other", generation: 4, snapshotId: "snap-o" },
		} as unknown as BlockdiffImageManifest;
		const only = extractChainHistory(decorated, 7, DIGEST);
		assert.equal(only.length, 1);
		assert.deepEqual(only[0]!.attestation, { sig: "s" });
		assert.equal(only[0]!.rolledBackFromGeneration, 1);
		assert.deepEqual(only[0]!.forkedFrom, { chain: "other", generation: 4, snapshotId: "snap-o" });
		assert.equal(only[0]!.generation, 7);
	});

	test("summarise the head from the manifest", () => {
		const headState = { head: { generation: 3, snapshotId: "snap-3", manifestSha256: DIGEST, updatedAt: "t" } };
		assert.deepEqual(buildHeadSummary(headState, manifest), {
			generation: 3,
			snapshotId: "snap-3",
			manifestSha256: DIGEST,
			baseId: "base-x",
			updatedAt: "t",
		});
		assert.deepEqual(
			buildHeadSummary(headState, { ...manifest, attestation: { a: 1 } } as BlockdiffImageManifest).attestation,
			{ a: 1 },
		);
	});
});

describe("stored manifest validation", () => {
	type Json = Record<string, unknown>;

	/** Two saves: the first stores each bucket whole, the second adds a layer with only the block it changed. */
	async function realManifests(): Promise<{
		readonly store: SnapshotObjectStore;
		readonly manifest: Json;
		readonly first: Json;
	}> {
		const sandbox = createSnapshotSandbox("atomic-manifest-");
		const mock = createMockMount();
		const snapshots = snapshotSettings(sandbox, mock.controller);
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mount = sandbox.mount("a");
		const init = await initSnapshotWorktree({
			cwd: mount,
			baseId: prepared.base.baseId,
			chain: "m",
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		writeImageBlock(init.imagePath, BLOCK * 3, 0x31);
		writeImageBlock(init.imagePath, BLOCK * 3000, 0x32);
		const first = await saveSnapshot({ cwd: mount, chain: "m", snapshots, agentDir: sandbox.agentDir, env: {} });
		if (!first.saved) throw first.error;
		writeImageBlock(init.imagePath, BLOCK * 5, 0x33);
		const saved = await saveSnapshot({
			cwd: mount,
			chain: "m",
			verifyTarget: true,
			snapshots,
			agentDir: sandbox.agentDir,
			env: {},
		});
		if (!saved.saved) throw saved.error;
		const read = (id: string): Json =>
			JSON.parse(readFileSync(join(sandbox.storeDir, "manifests", `${id}.json`), "utf8")) as Json;
		const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
		stores.push(store);
		return { store, manifest: read(saved.snapshotId), first: read(first.snapshotId) };
	}

	/** The manifest an earlier build wrote for the same snapshot: one stored object per bucket, under `diff.chunks`. */
	function asEarlierManifest(manifest: Json): Json {
		const diff = manifest.diff as Json & { buckets: Json[] };
		const { buckets, contentSha256: _digest, ...rest } = diff;
		return {
			...manifest,
			version: 3,
			diff: {
				...rest,
				rawBdiffSha256: "c".repeat(64),
				chunks: buckets.map((b) => {
					const [layer] = b.layers as Json[];
					return {
						bucket: b.bucket,
						ranges: b.ranges,
						dataKey: layer!.dataKey,
						dataSha256: layer!.dataSha256,
						dataBytes: layer!.dataBytes,
						encoding: layer!.encoding,
						rawSha256: b.rawSha256,
						rawBytes: b.rawBytes,
					};
				}),
			},
		};
	}

	let counter = 0;
	async function put(store: SnapshotObjectStore, manifest: Json | string): Promise<{ id: string; sha: string }> {
		counter += 1;
		const id = `snap-test-${counter}`;
		const body = typeof manifest === "string" ? manifest : JSON.stringify({ ...manifest, snapshotId: id });
		const bytes = new TextEncoder().encode(body);
		const sha = sha256Bytes(bytes);
		await store.putIfAbsent(manifestObjectKey(id), bytes, { sha256: sha, size: bytes.byteLength });
		return { id, sha };
	}

	function patch(manifest: Json, path: string, value: unknown): Json {
		const copy = structuredClone(manifest);
		const parts = path.split(".");
		let node: Record<string, unknown> = copy;
		for (const part of parts.slice(0, -1)) node = node[part] as Record<string, unknown>;
		const last = parts.at(-1)!;
		if (value === undefined) delete node[last];
		else node[last] = value;
		return copy;
	}

	test("loads a manifest written by a real save, by id and by digest", async () => {
		const { store, manifest } = await realManifests();
		const { id, sha } = await put(store, manifest);
		const loaded = await loadImageManifest(store, id, sha);
		assert.equal(loaded.snapshotId, id);
		assert.equal(loaded.version, 4);
		assert.equal(loaded.generation, 2);
		assert.equal(((loaded.history ?? []) as unknown[]).length, 1);
		assert.equal((await loadImageManifest(store, id)).snapshotId, id);
	});

	test("stores a small change to a bucket as a layer holding only the changed block", async () => {
		const { manifest, first } = await realManifests();
		const bucketOf = (m: Json): Json => (m.diff as { buckets: Json[] }).buckets[0]!;
		const before = bucketOf(first);
		const after = bucketOf(manifest);
		assert.deepEqual(before.ranges, [{ offset: BLOCK * 3, length: BLOCK }]);
		assert.equal((before.layers as Json[]).length, 1);
		assert.deepEqual(after.ranges, [
			{ offset: BLOCK * 3, length: BLOCK },
			{ offset: BLOCK * 5, length: BLOCK },
		]);
		const layers = after.layers as Json[];
		assert.equal(layers.length, 2);
		assert.deepEqual(layers[0], (before.layers as Json[])[0]);
		assert.deepEqual(layers[1]!.ranges, [{ offset: BLOCK * 5, length: BLOCK }]);
		assert.equal(layers[1]!.rawBytes, BLOCK);
		// The other bucket did not change, so the second save names the same stored object for it.
		assert.deepEqual(
			(manifest.diff as { buckets: Json[] }).buckets[1],
			(first.diff as { buckets: Json[] }).buckets[1],
		);
	});

	test("reads a manifest an earlier build wrote, as buckets of one layer each", async () => {
		const { store, first } = await realManifests();
		const earlier = asEarlierManifest(first);
		const { id } = await put(store, earlier);
		const loaded = await loadImageManifest(store, id);
		assert.equal(loaded.version, 4);
		const current = first.diff as { buckets: Json[]; contentSha256: string };
		assert.deepEqual(loaded.diff.buckets, current.buckets);
		assert.equal(loaded.diff.contentSha256, current.contentSha256);
		assert.deepEqual(loaded.blobs, first.blobs);

		const chunks = (earlier.diff as { chunks: Json[] }).chunks;
		const entry = "chunk entry has an invalid digest, key namespace, encoding, or size";
		const cases: [string, Json, string][] = [
			["chunks not list", patch(earlier, "diff.chunks", {}), "does not match chunked disk-image schema v3"],
			[
				"raw bdiff digest",
				patch(earlier, "diff.rawBdiffSha256", "zz"),
				"diff header fields are invalid or out of bounds",
			],
			[
				"chunk key",
				patch(earlier, "diff.chunks", [{ ...chunks[0], dataKey: "data/sha256/zz/x" }, ...chunks.slice(1)]),
				entry,
			],
			[
				"chunk order",
				patch(earlier, "diff.chunks", [chunks[0], chunks[0]]),
				"buckets are not in strictly increasing order",
			],
			[
				"chunk raw bytes sum",
				patch(earlier, "diff.chunks", [
					{ ...chunks[0], rawBytes: (chunks[0]!.rawBytes as number) + BLOCK },
					...chunks.slice(1),
				]),
				"chunk rawBytes does not match sum of range lengths",
			],
		];
		for (const [label, variant, detail] of cases) {
			const put1 = await put(store, variant);
			await assert.rejects(
				loadImageManifest(store, put1.id),
				corrupt(unusableManifest(put1.id, `its manifest is invalid (${detail})`)),
				label,
			);
		}
	});

	test("refuses a bad digest argument, a missing manifest and text that is not JSON", async () => {
		const { store, manifest } = await realManifests();
		const { id } = await put(store, manifest);
		await assert.rejects(
			loadImageManifest(store, id, "XYZ"),
			corrupt(unusableManifest(id, "the manifest checksum recorded for it is not a SHA-256 digest")),
		);
		await assert.rejects(loadImageManifest(store, id, "b".repeat(64)));
		await assert.rejects(
			loadImageManifest(store, "../manifests/x"),
			corrupt('Invalid snapshot identifier "../manifests/x".'),
		);
		await assert.rejects(
			loadImageManifest(store, "snap-never-written"),
			corrupt(unusableManifest("snap-never-written", "its manifest is missing from storage")),
		);
		const notJson = await put(store, "{ not json");
		await assert.rejects(
			loadImageManifest(store, notJson.id),
			corrupt(unusableManifest(notJson.id, "its manifest is not valid JSON")),
		);
	});

	test("refuses manifests that break the schema, digests, keys or bounds", async () => {
		const { store, manifest } = await realManifests();
		const diff = manifest.diff as { buckets: Json[]; chunkSizeBytes: number; rangeCount: number };
		const bucket0 = diff.buckets[0]!;
		const layers0 = bucket0.layers as Json[];
		const layer0 = layers0[0]!;
		const ranges0 = bucket0.ranges as { offset: number; length: number }[];
		const history0 = (manifest.history as Json[])[0]!;
		const base = manifest.base as Json;
		const imageBytes = manifest.imageBytes as number;
		const schema = "does not match chunked disk-image schema v4";
		const baseDigests = "base digest fields must be 64-character lowercase hex SHA-256 strings";
		const baseSizes = "base size fields must be bounded non-negative integers";
		const diffHeader = "diff header fields are invalid or out of bounds";
		const order = "buckets are not in strictly increasing order";
		const bucketEntry = "bucket entry has an invalid digest or size";
		const bucketRange = "bucket range is misaligned, overlapping, or out of bucket/image bounds";
		const layerCount = "a bucket must have 1 to 8 layers";
		const layerEntry = "layer entry has an invalid digest, key namespace, encoding, or size";
		const layerRange = "layer range is misaligned, overlapping, or out of bucket/image bounds";
		const totals = "manifest diff totals or rangeCount do not match its buckets";
		const blobs = "blobs must list exactly the referenced layer keys (and optional base compact key)";
		const historyEntry =
			"history entry has invalid generation order, identifiers, sizes, timestamp, or manifestSha256";
		const forked = "forkedFrom must name a valid source chain, generation, and snapshotId";
		const rolledBack = "rolledBackFromGeneration must be an integer generation older than this manifest";
		const withBucket = (changes: Json): Json =>
			patch(manifest, "diff.buckets", [{ ...bucket0, ...changes }, ...diff.buckets.slice(1)]);
		const withRanges = (ranges: unknown): Json => withBucket({ ranges });
		const withLayers = (layers: unknown): Json => withBucket({ layers });
		const withLayer = (changes: Json): Json => withLayers([{ ...layer0, ...changes }, ...layers0.slice(1)]);
		const withHistory = (changes: Json): Json => patch(manifest, "history", [{ ...history0, ...changes }]);
		const layerKeys = [...new Set(diff.buckets.flatMap((b) => (b.layers as Json[]).map((l) => l.dataKey as string)))];
		const bucketStart = (bucket0.bucket as number) * diff.chunkSizeBytes;

		const cases: [string, Json, string][] = [
			["version", patch(manifest, "version", 2), schema],
			["generation zero", patch(manifest, "generation", 0), schema],
			["generation fraction", patch(manifest, "generation", 1.5), schema],
			["generation text", patch(manifest, "generation", "2"), schema],
			["created at", patch(manifest, "createdAt", "not a time"), schema],
			["created at missing", patch(manifest, "createdAt", undefined), schema],
			["os", patch(manifest, "os", "Linux"), schema],
			["os number", patch(manifest, "os", 5), schema],
			["arch", patch(manifest, "arch", "x86-64"), schema],
			["arch missing", patch(manifest, "arch", undefined), schema],
			["format", patch(manifest, "imageFormat", "ext4-raw"), schema],
			["image bytes text", patch(manifest, "imageBytes", "1"), schema],
			["image bytes fraction", patch(manifest, "imageBytes", 1.5), schema],
			["image bytes zero", patch(manifest, "imageBytes", 0), schema],
			["image bytes huge", patch(manifest, "imageBytes", 1024 ** 4 + 1), schema],
			["engine", patch(manifest, "engine", "fast"), schema],
			["chain", patch(manifest, "chain", "../c"), schema],
			["chain number", patch(manifest, "chain", 4), schema],
			["no base", patch(manifest, "base", undefined), schema],
			["base text", patch(manifest, "base", "base"), schema],
			["no diff", patch(manifest, "diff", undefined), schema],
			["buckets not list", patch(manifest, "diff.buckets", {}), schema],
			[
				"base id invalid",
				patch(patch(manifest, "base.baseId", "../b"), "baseId", "../b"),
				'base.baseId "../b" is invalid',
			],
			["base id mismatch", patch(manifest, "baseId", "base-other"), "top-level baseId does not match base.baseId"],
			["raw digest", patch(manifest, "base.rawSha256", "A".repeat(64)), baseDigests],
			["compact digest", patch(manifest, "base.compactSha256", 7), baseDigests],
			["compact raw digest", patch(manifest, "base.compactRawSha256", "c".repeat(65)), baseDigests],
			[
				"base id for other image",
				patch(manifest, "base.rawSha256", "e".repeat(64)),
				"base.baseId does not match imageFormat and base.rawSha256",
			],
			[
				"base id for other format",
				// Another platform's format than the one this manifest was saved with.
				patch(manifest, "imageFormat", manifest.imageFormat === "vhdx-ntfs" ? "apfs-sparseimage" : "vhdx-ntfs"),
				"base.baseId does not match imageFormat and base.rawSha256",
			],
			[
				"compact encoding",
				patch(manifest, "base.compactEncoding", "gzip"),
				'base.compactEncoding "gzip" must be "bdiff" or "bdiff+zstd"',
			],
			["env hash", patch(manifest, "base.envHash", 7), "base.envHash must be a string up to 256 characters"],
			[
				"env hash long",
				patch(manifest, "base.envHash", "e".repeat(257)),
				"base.envHash must be a string up to 256 characters",
			],
			[
				"compact key",
				patch(manifest, "base.compactKey", "data/sha256/00/other"),
				"base.compactKey does not match canonical data key for base.compactSha256",
			],
			["base image bytes zero", patch(manifest, "base.imageBytes", 0), baseSizes],
			["base image bytes huge", patch(manifest, "base.imageBytes", 1024 ** 4 + 1), baseSizes],
			["base image bytes text", patch(manifest, "base.imageBytes", "1"), baseSizes],
			["compact bytes", patch(manifest, "base.compactBytes", 1.5), baseSizes],
			["compact bytes negative", patch(manifest, "base.compactBytes", -2), baseSizes],
			["compact raw bytes", patch(manifest, "base.compactRawBytes", -1), baseSizes],
			["compact raw bytes text", patch(manifest, "base.compactRawBytes", "9"), baseSizes],
			["chunk size small", patch(manifest, "diff.chunkSizeBytes", 2048), diffHeader],
			["chunk size unaligned", patch(manifest, "diff.chunkSizeBytes", 4096 + 512), diffHeader],
			["chunk size large", patch(manifest, "diff.chunkSizeBytes", 64 * 1024 * 1024 + 4096), diffHeader],
			["chunk size text", patch(manifest, "diff.chunkSizeBytes", "4096"), diffHeader],
			["range count", patch(manifest, "diff.rangeCount", -1), diffHeader],
			["range count text", patch(manifest, "diff.rangeCount", "1"), diffHeader],
			["content digest", patch(manifest, "diff.contentSha256", "zz"), diffHeader],
			["content digest missing", patch(manifest, "diff.contentSha256", undefined), diffHeader],
			["target digest", patch(manifest, "diff.targetRawSha256", "B".repeat(64)), diffHeader],
			["target digest number", patch(manifest, "diff.targetRawSha256", 3), diffHeader],
			["diff data bytes", patch(manifest, "diff.diffDataBytes", -1), diffHeader],
			["diff data bytes text", patch(manifest, "diff.diffDataBytes", "1"), diffHeader],
			["diff data bytes past image", patch(manifest, "diff.diffDataBytes", imageBytes + 1), diffHeader],
			["stored bytes", patch(manifest, "diff.storedBytes", 0.5), diffHeader],
			["stored bytes negative", patch(manifest, "diff.storedBytes", -3), diffHeader],
			["bucket null", patch(manifest, "diff.buckets", [null]), "bucket entry is not an object"],
			["bucket index text", withBucket({ bucket: "0" }), order],
			["bucket order", patch(manifest, "diff.buckets", [bucket0, bucket0]), order],
			[
				"bucket past image",
				withBucket({ bucket: imageBytes / diff.chunkSizeBytes + 5 }),
				"a bucket lies outside imageBytes",
			],
			["bucket digest", withBucket({ rawSha256: "Q".repeat(64) }), bucketEntry],
			["bucket raw bytes", withBucket({ rawBytes: 1.5 }), bucketEntry],
			["bucket raw bytes past bucket", withBucket({ rawBytes: diff.chunkSizeBytes + 4096 }), bucketEntry],
			["bucket ranges missing", withBucket({ ranges: undefined }), bucketRange],
			["bucket ranges empty", withRanges([]), bucketRange],
			["range null", withRanges([null]), bucketRange],
			["range offset text", withRanges([{ ...ranges0[0], offset: "0" }]), bucketRange],
			["range before bucket", withRanges([{ offset: bucketStart - 4096, length: 4096 }]), bucketRange],
			["range offset unaligned", withRanges([{ ...ranges0[0], offset: ranges0[0]!.offset + 1 }]), bucketRange],
			["range length zero", withRanges([{ ...ranges0[0], length: 0 }]), bucketRange],
			["range length short", withRanges([{ ...ranges0[0], length: 100 }]), bucketRange],
			[
				"range overlap",
				withRanges([
					{ offset: ranges0[0]!.offset, length: 8192 },
					{ offset: ranges0[0]!.offset + 4096, length: 4096 },
				]),
				bucketRange,
			],
			[
				"range past bucket",
				withRanges([{ offset: bucketStart + diff.chunkSizeBytes - 4096, length: 8192 }]),
				bucketRange,
			],
			[
				"bucket raw bytes sum",
				withBucket({ rawBytes: (bucket0.rawBytes as number) + 4096 }),
				"bucket rawBytes does not match sum of range lengths",
			],
			["layers missing", withBucket({ layers: undefined }), layerCount],
			["layers empty", withLayers([]), layerCount],
			["nine layers", withLayers(Array.from({ length: 9 }, () => layer0)), layerCount],
			["layer null", withLayers([null]), "layer entry is not an object"],
			["layer data digest", withLayer({ dataSha256: "Q".repeat(64) }), layerEntry],
			["layer raw digest", withLayer({ rawSha256: 1 }), layerEntry],
			["layer key", withLayer({ dataKey: `data/sha256/zz/${layer0.dataSha256 as string}` }), layerEntry],
			["layer encoding", withLayer({ encoding: "gzip" }), layerEntry],
			["layer data bytes", withLayer({ dataBytes: -1 }), layerEntry],
			["layer zstd empty", withLayer({ dataBytes: 0 }), layerEntry],
			[
				"layer zstd too large",
				withLayer({ dataBytes: (layer0.rawBytes as number) + Math.floor((layer0.rawBytes as number) / 128) + 513 }),
				layerEntry,
			],
			[
				"layer stored differs when not compressed",
				withLayer({ encoding: "none", dataBytes: (layer0.rawBytes as number) + 1 }),
				layerEntry,
			],
			["layer raw bytes past bucket", withLayer({ rawBytes: diff.chunkSizeBytes + 4096 }), layerEntry],
			["layer ranges empty", withLayer({ ranges: [] }), layerRange],
			[
				"layer range outside bucket",
				withLayer({ ranges: [{ offset: bucketStart + diff.chunkSizeBytes, length: 4096 }] }),
				layerRange,
			],
			[
				"layer raw bytes sum",
				withLayer({ rawBytes: (layer0.rawBytes as number) + 4096 }),
				"layer rawBytes does not match sum of range lengths",
			],
			[
				"layers hold too much",
				withLayers(
					Array.from({ length: 3 }, () => ({
						...layer0,
						ranges: [{ offset: bucketStart, length: diff.chunkSizeBytes }],
						rawBytes: diff.chunkSizeBytes,
					})),
				),
				"a bucket's layers hold more than twice chunkSizeBytes",
			],
			["block no layer holds", withLayers(layers0.slice(0, 1)), "a bucket has blocks that no layer holds"],
			[
				"content digest of other content",
				withBucket({ rawSha256: "d".repeat(64) }),
				"diff.contentSha256 does not match its buckets",
			],
			[
				"total raw bytes",
				patch(manifest, "diff.diffDataBytes", (diff as unknown as { diffDataBytes: number }).diffDataBytes + 1),
				totals,
			],
			[
				"total stored bytes",
				patch(manifest, "diff.storedBytes", (diff as unknown as { storedBytes: number }).storedBytes + 1),
				totals,
			],
			["total range count", patch(manifest, "diff.rangeCount", diff.rangeCount + 1), totals],
			["blobs missing", patch(manifest, "blobs", undefined), "blobs must be an array of canonical data keys"],
			["blobs numbers", patch(manifest, "blobs", [1]), "blobs must be an array of canonical data keys"],
			["blobs short", patch(manifest, "blobs", layerKeys.slice(1)), blobs],
			["blobs extra", patch(manifest, "blobs", [...layerKeys, `data/sha256/00/${"0".repeat(64)}`]), blobs],
			["blobs repeated", patch(manifest, "blobs", [...layerKeys, layerKeys[0]]), blobs],
			["rolled back zero", patch(manifest, "rolledBackFromGeneration", 0), rolledBack],
			["rolled back same", patch(manifest, "rolledBackFromGeneration", manifest.generation), rolledBack],
			["rolled back text", patch(manifest, "rolledBackFromGeneration", "1"), rolledBack],
			["forked from text", patch(manifest, "forkedFrom", "c"), forked],
			[
				"forked from chain",
				patch(manifest, "forkedFrom", { chain: "../c", generation: 1, snapshotId: "s" }),
				forked,
			],
			[
				"forked from generation",
				patch(manifest, "forkedFrom", { chain: "c", generation: 0, snapshotId: "s" }),
				forked,
			],
			[
				"forked from snapshot",
				patch(manifest, "forkedFrom", { chain: "c", generation: 1, snapshotId: ".." }),
				forked,
			],
			[
				"forked from on a later generation",
				patch(manifest, "forkedFrom", { chain: "c", generation: 1, snapshotId: "s" }),
				"forkedFrom is only allowed on generation 1 of a forked chain, with no history and no rollback",
			],
			["history not list", patch(manifest, "history", {}), "history must be an array"],
			["history null", patch(manifest, "history", [null]), historyEntry],
			["history generation", withHistory({ generation: 0 }), historyEntry],
			["history generation text", withHistory({ generation: "1" }), historyEntry],
			["history generation not older", withHistory({ generation: manifest.generation }), historyEntry],
			["history order", patch(manifest, "history", [history0, history0]), historyEntry],
			["history snapshot id", withHistory({ snapshotId: "../x" }), historyEntry],
			["history digest", withHistory({ manifestSha256: "nope" }), historyEntry],
			["history base id", withHistory({ baseId: null }), historyEntry],
			["history data bytes", withHistory({ dataBytes: -1 }), historyEntry],
			["history diff bytes", withHistory({ diffDataBytes: "1" }), historyEntry],
			["history time", withHistory({ createdAt: "later" }), historyEntry],
			["history base id invalid", withHistory({ baseId: "../b" }), 'history entry baseId "../b" is invalid'],
			[
				"history key",
				withHistory({ manifestKey: "manifests/other.json" }),
				`history manifestKey "manifests/other.json" does not match snapshotId "${history0.snapshotId as string}"`,
			],
		];
		for (const [label, variant, detail] of cases) {
			const { id } = await put(store, variant);
			await assert.rejects(
				loadImageManifest(store, id),
				corrupt(unusableManifest(id, `its manifest is invalid (${detail})`)),
				label,
			);
		}

		const wrongId = await put(store, manifest);
		const renamed = await put(store, JSON.stringify({ ...manifest, snapshotId: wrongId.id }));
		await assert.rejects(
			loadImageManifest(store, renamed.id),
			corrupt(unusableManifest(renamed.id, `its manifest is invalid (${schema})`)),
		);
		assert.ok(base);
	});

	test("accepts the optional fields at their edges", async () => {
		const { store, manifest } = await realManifests();
		const diff = manifest.diff as { buckets: Json[] };
		const layerKeys = [...new Set(diff.buckets.flatMap((b) => (b.layers as Json[]).map((l) => l.dataKey as string)))];
		// A fork is generation 1 of its chain, and so is every layer it names.
		const generationOne = patch(
			manifest,
			"diff.buckets",
			diff.buckets.map((b) => ({ ...b, layers: (b.layers as Json[]).map((l) => ({ ...l, generation: 1 })) })),
		);
		const accepted: Json[] = [
			patch(manifest, "history", undefined),
			patch(manifest, "history", []),
			patch(manifest, "chain", undefined),
			patch(manifest, "diff.targetRawSha256", undefined),
			patch(manifest, "base.compactBytes", 0),
			patch(manifest, "base.envHash", "e".repeat(256)),
			patch(manifest, "blobs", [...layerKeys].reverse()),
			patch(manifest, "rolledBackFromGeneration", 1),
			patch(patch(patch(generationOne, "history", undefined), "generation", 1), "forkedFrom", {
				chain: "other-chain",
				generation: 4,
				snapshotId: "snap-x",
			}),
		];
		for (const variant of accepted) {
			const { id } = await put(store, variant);
			assert.equal((await loadImageManifest(store, id)).snapshotId, id);
		}
	});
});
