/**
 * How garbage collection marks what a chain still needs and prunes manifests a chain has moved past. A chain head names
 * its snapshot's manifest, and a v3 manifest's history names earlier manifests the chain keeps. Any other manifest whose
 * chain's head has moved past its generation is pruned once it is older than the grace, with the objects only it named.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	type CollectSnapshotStoreGarbageResult,
	collectSnapshotStoreGarbage,
	dataObjectKey,
	LocalSnapshotObjectStore,
	manifestObjectKey,
	type SnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const HOUR = 3600;
const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface Stored {
	readonly key: string;
	readonly sha256: string;
	readonly size: number;
}

/** A local store, and a way to put an object in it whose last-modified time is `ageSeconds` before `now`. */
function newStore(now = Date.now()) {
	const dir = mkdtempSync(join(tmpdir(), "atomic-gc-manifests-"));
	dirs.push(dir);
	const root = join(dir, "store");
	const store = new LocalSnapshotObjectStore(root);
	const put = async (key: string, value: unknown, ageSeconds = 0): Promise<Stored> => {
		const bytes = new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
		const sha256 = sha256Bytes(bytes);
		await store.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
		const at = new Date(now - ageSeconds * 1000);
		utimesSync(join(root, ...key.split("/")), at, at);
		return { key, sha256, size: bytes.byteLength };
	};
	const data = async (text: string, ageSeconds = 2 * HOUR): Promise<Stored> => {
		const bytes = new TextEncoder().encode(text);
		return put(dataObjectKey(sha256Bytes(bytes)), text, ageSeconds);
	};
	const exists = async (key: string): Promise<boolean> => (await store.head(key)) !== undefined;
	/** Sets the last-modified time of an object already in the store to `ageSeconds` before `now`. */
	const age = (key: string, ageSeconds: number): void => {
		const at = new Date(now - ageSeconds * 1000);
		utimesSync(join(root, ...key.split("/")), at, at);
	};
	return { store, put, data, exists, age };
}

function v3Manifest(
	snapshotId: string,
	generation: unknown,
	blobs: readonly Stored[],
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return { version: 3, chain: "c1", snapshotId, generation, blobs: blobs.map((blob) => blob.sha256), ...extra };
}

function historyRecord(snapshotId: string, manifest: Stored, generation?: unknown): Record<string, unknown> {
	return {
		...(generation !== undefined ? { generation } : {}),
		snapshotId,
		manifestKey: manifestObjectKey(snapshotId),
		manifestSha256: manifest.sha256,
	};
}

function chainHead(snapshotId: string, manifestSha256: unknown, generation: number): Record<string, unknown> {
	return {
		version: 1,
		generation,
		writerId: "host-1",
		snapshotId,
		manifestKey: manifestObjectKey(snapshotId),
		manifestSha256,
		baseFingerprint: "b".repeat(64),
		updatedAt: "2026-12-06T12:00:00.000Z",
	};
}

/**
 * Chain c1 at generation 2: `manifests/s1.json` (generation 1, naming only `old`) and `manifests/s2.json` (the head's,
 * naming only `kept`). Without `history`, s2's manifest doesn't name s1, so s1 is superseded.
 */
async function supersededChain(options: { readonly s1AgeSeconds?: number; readonly history?: boolean } = {}) {
	const s = newStore();
	const old = await s.data("only the superseded manifest names this");
	const kept = await s.data("the head's manifest names this");
	const m1 = await s.put(manifestObjectKey("s1"), v3Manifest("s1", 1, [old]), options.s1AgeSeconds ?? 2 * HOUR);
	const m2 = await s.put(
		manifestObjectKey("s2"),
		v3Manifest("s2", 2, [kept], options.history === true ? { history: [historyRecord("s1", m1, 1)] } : {}),
		2 * HOUR,
	);
	await s.put("heads/c1.json", chainHead("s2", m2.sha256, 2));
	return { ...s, old, kept, m1, m2 };
}

/** `store` with some of its methods replaced; everything else is the store's own. */
function withOverrides(store: SnapshotObjectStore, overrides: Partial<SnapshotObjectStore>): SnapshotObjectStore {
	return new Proxy(store, {
		get(target, property) {
			if (Object.hasOwn(overrides, property)) return overrides[property as keyof SnapshotObjectStore];
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** `store`, but every listing reports the store clock `storeNow`, as a store that sends a Date header does. */
function withStoreClock(store: SnapshotObjectStore, storeNow: Date): SnapshotObjectStore {
	return withOverrides(store, {
		listPage: async (prefix, options) => ({ ...(await store.listPage(prefix, options)), storeNow }),
	});
}

async function refusal(run: Promise<unknown>): Promise<SnapshotStoreError> {
	try {
		await run;
	} catch (error) {
		assert.ok(error instanceof SnapshotStoreError, String(error));
		return error;
	}
	assert.fail("expected garbage collection to refuse");
}

const collect = (store: SnapshotObjectStore, options: Parameters<typeof collectSnapshotStoreGarbage>[1] = {}) =>
	collectSnapshotStoreGarbage(store, { graceSeconds: HOUR, noActiveWriters: true, ...options });

describe("pruning manifests a chain has moved past", () => {
	test("prunes a superseded manifest past the grace with the objects only it named, and counts the bytes of both", async () => {
		const c = await supersededChain();
		const dry = await collect(c.store, { dryRun: true });
		assert.deepEqual(
			[dry.candidateObjects, dry.prunedManifests, dry.bytesReclaimed],
			[[c.old.key], [c.m1.key], c.old.size + c.m1.size],
		);

		const result = await collect(c.store);
		assert.deepEqual(
			{
				deleted: result.deleted,
				prunedManifests: result.prunedManifests,
				bytesReclaimed: result.bytesReclaimed,
				manifestsScanned: result.manifestsScanned,
				liveObjects: result.liveObjects,
				failed: result.failed,
			},
			{
				deleted: [c.old.key],
				prunedManifests: [c.m1.key],
				bytesReclaimed: c.old.size + c.m1.size,
				manifestsScanned: 1,
				liveObjects: 1,
				failed: [],
			},
		);
		assert.deepEqual(await Promise.all([c.old.key, c.m1.key, c.kept.key, c.m2.key].map(c.exists)), [
			false,
			false,
			true,
			true,
		]);
	});

	test("reports no pruned manifests when it prunes none", async () => {
		const c = await supersededChain({ history: true });
		const result = await collect(c.store);
		assert.equal("prunedManifests" in result, false, JSON.stringify(result));
		assert.deepEqual([result.deleted, result.bytesReclaimed, result.manifestsScanned], [[], 0, 2]);
	});

	test("keeps a manifest the head's history names however old it is, and what it names", async () => {
		const c = await supersededChain({ history: true });
		await collect(c.store);
		assert.deepEqual(await Promise.all([c.old.key, c.m1.key].map(c.exists)), [true, true]);
	});

	test("keeps a superseded manifest younger than the grace, with what it names; grace 0 prunes it at any age", async () => {
		const young = await supersededChain({ s1AgeSeconds: 10 });
		await collect(young.store);
		assert.deepEqual(await Promise.all([young.old.key, young.m1.key].map(young.exists)), [true, true]);

		const result = await collect(young.store, { graceSeconds: 0 });
		assert.deepEqual([result.deleted, result.prunedManifests], [[young.old.key], [young.m1.key]]);
	});

	test("prunes a superseded manifest exactly as old as the grace on the store's clock", async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		const s = newStore(now);
		const old = await s.data("named only by s1");
		const m1 = await s.put(manifestObjectKey("s1"), v3Manifest("s1", 1, [old]), HOUR);
		const m2 = await s.put(manifestObjectKey("s2"), v3Manifest("s2", 2, []), 2 * HOUR);
		await s.put("heads/c1.json", chainHead("s2", m2.sha256, 2));
		const result = await collect(withStoreClock(s.store, new Date(now)));
		assert.deepEqual(result.prunedManifests, [m1.key]);
	});

	test("with grace 0 prunes a superseded manifest even when the store's clock reads earlier than its time", async () => {
		const now = Math.floor(Date.now() / 1000) * 1000;
		const s = newStore(now + 500);
		const old = await s.data("named only by s1");
		const m1 = await s.put(manifestObjectKey("s1"), v3Manifest("s1", 1, [old]));
		const m2 = await s.put(manifestObjectKey("s2"), v3Manifest("s2", 2, []));
		await s.put("heads/c1.json", chainHead("s2", m2.sha256, 2));
		const result = await collect(withStoreClock(s.store, new Date(now)), { graceSeconds: 0 });
		assert.deepEqual(result.prunedManifests, [m1.key]);
	});

	test("keeps what a head and its history name when they are published after the second pass lists the manifests", async () => {
		const s = newStore();
		const headOnly = await s.data("named only by the new head's manifest");
		const historyOnly = await s.data("named only by the new head's history");
		let manifestListings = 0;
		let headListings = 0;
		let published!: () => void;
		const publishing = new Promise<void>((resolve) => {
			published = resolve;
		});
		const racing = withOverrides(s.store, {
			listPage: async (prefix, options) => {
				// The second pass lists heads only after the save, and manifests just before it.
				if (prefix === "heads/" && ++headListings === 2) await publishing;
				const page = await s.store.listPage(prefix, options);
				if (prefix === "manifests/" && ++manifestListings === 2) {
					try {
						const older = await s.put(manifestObjectKey("s1"), v3Manifest("s1", 1, [historyOnly]));
						const current = await s.put(
							manifestObjectKey("s2"),
							v3Manifest("s2", 2, [headOnly], { history: [historyRecord("s1", older, 1)] }),
						);
						await s.put("heads/c1.json", chainHead("s2", current.sha256, 2));
					} finally {
						published();
					}
				}
				return page;
			},
		});
		const result = await collect(racing, { dryRun: true });
		assert.deepEqual([result.candidateObjects, result.liveObjects], [[], 2]);
	});

	test("keeps a superseded manifest a save re-stamps between the two passes, deleting it only with the first pass's condition", async () => {
		const c = await supersededChain();
		let restamped = false;
		const restamping = withOverrides(c.store, {
			listPage: async (prefix, options) => {
				if (prefix === "data/sha256/" && !restamped) {
					// Still older than the grace, but no longer the time the first pass recorded.
					restamped = true;
					c.age(c.m1.key, 2 * HOUR - 10);
				}
				return c.store.listPage(prefix, options);
			},
		});
		const result = await collect(restamping);
		assert.deepEqual(result.skippedPrecondition, [c.m1.key]);
		assert.equal("prunedManifests" in result, false, JSON.stringify(result));
		assert.equal(await c.exists(c.m1.key), true);
	});

	test("keeps a manifest that appears between its two mark passes, and the objects it names", async () => {
		const c = await supersededChain({ history: true });
		const late = await c.data("named only by a manifest that appears after the first mark pass");
		let appeared = false;
		const lateManifest = manifestObjectKey("s1b");
		const appearing = withOverrides(c.store, {
			listPage: async (prefix, options) => {
				if (prefix === "data/sha256/" && !appeared) {
					appeared = true;
					await c.put(lateManifest, v3Manifest("s1b", 1, [late]), 0);
				}
				return c.store.listPage(prefix, options);
			},
		});
		const result = await collect(appearing, { graceSeconds: 0 });
		assert.equal("prunedManifests" in result, false, JSON.stringify(result));
		assert.deepEqual(result.deleted, []);
		assert.deepEqual(await Promise.all([lateManifest, late.key].map(c.exists)), [true, true]);
	});

	test("counts only the objects and manifests it deleted, and reports every failure", async () => {
		const c = await supersededChain();
		const failing = withOverrides(c.store, {
			deleteMany: async (targets, options) => {
				const keys = targets.map((target) => (typeof target === "string" ? target : target.key));
				if (keys.includes(c.old.key) || keys.includes(c.m1.key)) {
					return {
						deleted: [],
						skippedPrecondition: [],
						failed: keys.map((key) => ({ key, code: "access-denied", message: "the storage refused" })),
					};
				}
				return c.store.deleteMany(targets, options);
			},
		});
		const result = await collect(failing);
		assert.deepEqual([result.deleted, result.bytesReclaimed, "prunedManifests" in result], [[], 0, false]);
		assert.deepEqual(result.failed, [
			{ key: c.old.key, code: "access-denied", message: "the storage refused" },
			{ key: c.m1.key, code: "access-denied", message: "the storage refused" },
		]);
	});

	test("skips a manifest it listed that is gone when it reads it", async () => {
		const c = await supersededChain();
		const gone = await c.put(manifestObjectKey("gone"), v3Manifest("gone", 1, []), 2 * HOUR);
		const vanishing = withOverrides(c.store, {
			get: async (key, options) => (key === gone.key ? undefined : c.store.get(key, options)),
		});
		const result = await collect(vanishing);
		assert.deepEqual(result.prunedManifests, [c.m1.key]);
	});

	test("keeps manifests the head hasn't moved past, of other chains, or not in the v3 format, with what they name", async () => {
		const c = await supersededChain();
		const sameGeneration = await c.data("named by another save at the head's generation");
		const otherChain = await c.data("named by a manifest of a chain with no head");
		const v2 = await c.data("named by a v2 manifest");
		const textGeneration = await c.data("named by a manifest whose generation isn't a number");
		const kept = [
			await c.put(manifestObjectKey("s2b"), v3Manifest("s2b", 2, [sameGeneration]), 2 * HOUR),
			await c.put(manifestObjectKey("o1"), { ...v3Manifest("o1", 1, [otherChain]), chain: "c9" }, 2 * HOUR),
			await c.put(manifestObjectKey("v2"), { ...v3Manifest("v2", 1, [v2]), version: 2 }, 2 * HOUR),
			await c.put(manifestObjectKey("t1"), v3Manifest("t1", "1", [textGeneration]), 2 * HOUR),
			await c.put(manifestObjectKey("f1"), v3Manifest("f1", 1.5, []), 2 * HOUR),
		];
		const result = await collect(c.store);
		assert.deepEqual(result.prunedManifests, [c.m1.key]);
		assert.deepEqual(result.deleted, [c.old.key]);
		assert.equal(result.manifestsScanned, 1 + kept.length);
		assert.deepEqual(
			await Promise.all(
				[...kept.map((m) => m.key), sameGeneration.key, otherChain.key, v2.key, textGeneration.key].map(c.exists),
			),
			[true, true, true, true, true, true, true, true, true],
		);
	});
});

describe("what a chain head and its manifest's history must name", () => {
	const corruptSummary = async (store: SnapshotObjectStore): Promise<string> => {
		const error = await refusal(collect(store));
		assert.equal(error.code, "corrupt");
		return error.summary;
	};

	test("refuses a head that names no snapshot, or whose manifest SHA-256 isn't text", async () => {
		const noSnapshot = newStore();
		const { snapshotId: _id, manifestKey: _key, ...nameless } = chainHead("s1", "a".repeat(64), 1);
		await noSnapshot.put("heads/c1.json", nameless);
		assert.equal(
			await corruptSummary(noSnapshot.store),
			'Chain head "heads/c1.json" does not name a valid snapshot manifest',
		);

		const listSha = newStore();
		await listSha.put("heads/c1.json", chainHead("s1", ["a".repeat(64)], 1));
		assert.equal(
			await corruptSummary(listSha.store),
			'Chain head "heads/c1.json" does not name a valid snapshot manifest',
		);
	});

	test("refuses, naming what is wrong, a head manifest that is missing, isn't JSON, or isn't an object", async () => {
		const missing = newStore();
		await missing.put("heads/c1.json", chainHead("s1", "a".repeat(64), 1));
		const error = await refusal(collect(missing.store));
		assert.deepEqual(
			[error.code, error.summary, error.hint, error.retryable],
			[
				"corrupt",
				'Snapshot manifest "manifests/s1.json", named by chain head "heads/c1.json", is missing',
				"Nothing was deleted, because the collector can't tell which objects that snapshot still needs. Restore the manifest, or remove the chain head that names it if that snapshot is lost.",
				false,
			],
		);

		for (const [text, summary] of [
			["{ not json", 'Snapshot manifest "manifests/s1.json" is not valid JSON'],
			["null", 'Snapshot manifest "manifests/s1.json" must be a JSON object'],
		] as const) {
			const s = newStore();
			const m = await s.put(manifestObjectKey("s1"), text, 2 * HOUR);
			await s.put("heads/c1.json", chainHead("s1", m.sha256, 1));
			assert.equal(await corruptSummary(s.store), summary, text);
		}
	});

	test("refuses a history record that names no manifest, a SHA-256 that isn't text, or a generation below 1", async () => {
		for (const [name, record] of [
			["no snapshot", (m: Stored) => ({ manifestSha256: m.sha256, generation: 1 })],
			["listed SHA-256", (m: Stored) => ({ ...historyRecord("s1", m, 1), manifestSha256: [m.sha256] })],
			["generation 0", (m: Stored) => historyRecord("s1", m, 0)],
			[
				"another manifest's key",
				(m: Stored) => ({ ...historyRecord("s1", m, 1), manifestKey: manifestObjectKey("s9") }),
			],
		] as const) {
			const s = newStore();
			const m1 = await s.put(manifestObjectKey("s1"), v3Manifest("s1", 1, []), 2 * HOUR);
			const m2 = await s.put(manifestObjectKey("s2"), v3Manifest("s2", 2, [], { history: [record(m1)] }), 2 * HOUR);
			await s.put("heads/c1.json", chainHead("s2", m2.sha256, 2));
			assert.equal(
				await corruptSummary(s.store),
				'Snapshot manifest "manifests/s2.json" has a history record that does not name a valid manifest',
				name,
			);
		}
	});

	test("refuses a history record whose manifest has another generation, and accepts one that gives none", async () => {
		const s = newStore();
		const m1 = await s.put(manifestObjectKey("s1"), v3Manifest("s1", 5, []), 2 * HOUR);
		const m2 = await s.put(
			manifestObjectKey("s2"),
			v3Manifest("s2", 6, [], { history: [historyRecord("s1", m1, 1)] }),
			2 * HOUR,
		);
		await s.put("heads/c1.json", chainHead("s2", m2.sha256, 6));
		assert.equal(
			await corruptSummary(s.store),
			'Snapshot manifest "manifests/s1.json", named by the history in "manifests/s2.json", has generation 5 instead of 1',
		);

		const ok = newStore();
		const n1 = await ok.put(manifestObjectKey("s1"), v3Manifest("s1", 5, []), 2 * HOUR);
		const n2 = await ok.put(
			manifestObjectKey("s2"),
			v3Manifest("s2", 6, [], { history: [historyRecord("s1", n1)] }),
			2 * HOUR,
		);
		await ok.put("heads/c1.json", chainHead("s2", n2.sha256, 6));
		const result = await collect(ok.store);
		assert.deepEqual([result.manifestsScanned, "prunedManifests" in result], [2, false]);
	});

	test("refuses a manifest of another chain, and accepts one that names no chain", async () => {
		const other = newStore();
		const m = await other.put(manifestObjectKey("s1"), { ...v3Manifest("s1", 1, []), chain: "c2" }, 2 * HOUR);
		await other.put("heads/c1.json", chainHead("s1", m.sha256, 1));
		assert.equal(
			await corruptSummary(other.store),
			'Snapshot manifest "manifests/s1.json", named by chain head "heads/c1.json", belongs to chain "c2" instead of "c1"',
		);

		for (const chain of ["", null]) {
			const unnamed = newStore();
			const n = await unnamed.put(manifestObjectKey("s1"), { ...v3Manifest("s1", 1, []), chain }, 2 * HOUR);
			await unnamed.put("heads/c1.json", chainHead("s1", n.sha256, 1));
			assert.equal((await collect(unnamed.store)).status, "collected", String(chain));
		}
	});

	test("ignores a history field in a manifest that isn't in the v3 format", async () => {
		const s = newStore();
		const m1 = await s.put(
			manifestObjectKey("s1"),
			{ ...v3Manifest("s1", 1, []), version: 2, history: "not a list" },
			2 * HOUR,
		);
		await s.put("heads/c1.json", chainHead("s1", m1.sha256, 1));
		const result: CollectSnapshotStoreGarbageResult = await collect(s.store);
		assert.equal(result.status, "collected");
	});
});
