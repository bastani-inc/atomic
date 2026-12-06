import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshotGenerations,
	resolveWorktreeStateDir,
	restoreSnapshot,
	saveSnapshot,
	saveSnapshotInternal,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	readImageSlice,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	vi.useRealTimers();
	removeSnapshotSandboxes();
});

const CHAIN = "aging-chain";
const FAR = BLOCK * 3000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

function objectPath(sandbox: SnapshotSandbox, key: string): string {
	return join(sandbox.storeDir, ...key.split("/"));
}

/** Each bucket of a stored manifest with the key of its first stored layer. */
function manifestChunks(sandbox: SnapshotSandbox, snapshotId: string): { bucket: number; dataKey: string }[] {
	const manifest = JSON.parse(readFileSync(join(sandbox.storeDir, "manifests", `${snapshotId}.json`), "utf8")) as {
		diff: { buckets: { bucket: number; layers: { dataKey: string }[] }[] };
	};
	return manifest.diff.buckets.map((b) => ({ bucket: b.bucket, dataKey: b.layers[0]!.dataKey }));
}

async function savedChain() {
	const sandbox = createSnapshotSandbox("atomic-aging-");
	const hooks: { onMount?: (mountPoint: string) => void } = {};
	const mock = createMockMount({
		failMount: (ctx) => {
			hooks.onMount?.(ctx.mountPoint);
			return undefined;
		},
	});
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, mock, hooks, snapshots, common, prepared, mountA, imageA: initA.imagePath, gen1 };
}

describe("objects shared with earlier generations that age while a save or rollback runs", () => {
	test("a save re-stamps or re-uploads them before moving the head", async () => {
		const env = await savedChain();
		const reusedChunk = manifestChunks(env.sandbox, env.gen1.snapshotId).find((c) => c.bucket === 0)!;
		writeImageBlock(env.imageA, FAR, 0xcc);
		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });

		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onBeforeManifestPut: () => {
				vi.setSystemTime(Date.now() + TWO_HOURS_MS);
				rmSync(objectPath(env.sandbox, reusedChunk.dataKey));
				rmSync(objectPath(env.sandbox, env.prepared.base.compactKey));
			},
			...env.common,
		});
		vi.useRealTimers();

		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		assert.ok(existsSync(objectPath(env.sandbox, reusedChunk.dataKey)));
		assert.ok(existsSync(objectPath(env.sandbox, env.prepared.base.compactKey)));
		assert.ok(manifestChunks(env.sandbox, saved.snapshotId).some((c) => c.dataKey === reusedChunk.dataKey));

		const woke = await restoreSnapshot({
			cwd: env.sandbox.mount("fresh"),
			chain: CHAIN,
			...env.common,
			snapshots: { ...env.snapshots, baseCacheDir: join(env.sandbox.root, "fresh-bases") },
		});
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.equal(woke.generation, 2);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, FAR), Buffer.alloc(BLOCK, 0xcc));
	});

	test("a save stores again the whole bucket whose kept layer aged away, and not another bucket's bytes", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, FAR, 0xcc);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		const farLayer = manifestChunks(env.sandbox, gen2.snapshotId).find((c) => c.bucket === 1)!;
		// Bucket 0 gets a second layer, so bucket 1 is the only bucket that is still one whole layer.
		writeImageBlock(env.imageA, BLOCK * 5, 0xab);
		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onBeforeManifestPut: () => {
				vi.setSystemTime(Date.now() + TWO_HOURS_MS);
				rmSync(objectPath(env.sandbox, farLayer.dataKey));
			},
			...env.common,
		});
		vi.useRealTimers();
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);

		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("fresh"), chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 5), Buffer.alloc(BLOCK, 0xab));
		assert.deepEqual(readImageSlice(woke.imagePath, FAR), Buffer.alloc(BLOCK, 0xcc));
	});

	test("a save whose kept patch layer aged away stops before moving the head, and the next save stores its bucket anew", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xab);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		const manifest = JSON.parse(
			readFileSync(join(env.sandbox.storeDir, "manifests", `${gen2.snapshotId}.json`), "utf8"),
		) as { diff: { buckets: { layers: { dataKey: string }[] }[] } };
		const patch = manifest.diff.buckets[0]!.layers[1]!.dataKey;
		writeImageBlock(env.imageA, FAR, 0xcc);
		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
		const stopped = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onBeforeManifestPut: () => {
				vi.setSystemTime(Date.now() + TWO_HOURS_MS);
				rmSync(objectPath(env.sandbox, patch));
			},
			...env.common,
		});
		vi.useRealTimers();
		assert.equal(stopped.saved, false);
		if (stopped.saved) throw new Error("unreachable");
		assert.equal(stopped.error.code, "unreachable");
		assert.equal(stopped.error.retryable, true);
		assert.equal(
			stopped.error.message,
			`Stored layer "${patch}" was deleted before this save committed; save again to store its bucket anew.`,
		);
		assert.equal(
			(await listSnapshotGenerations({ cwd: env.mountA, chain: CHAIN, ...env.common })).head?.generation,
			2,
		);

		const again = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!again.saved) throw again.error;
		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("fresh"), chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.equal(woke.generation, 3);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 5), Buffer.alloc(BLOCK, 0xab));
		assert.deepEqual(readImageSlice(woke.imagePath, FAR), Buffer.alloc(BLOCK, 0xcc));
	});

	test("a save doesn't depend on a kept layer it stopped naming, even when that layer ages away before the head moves", async () => {
		const env = await savedChain();
		const base = manifestChunks(env.sandbox, env.gen1.snapshotId).find((c) => c.bucket === 0)!.dataKey;
		writeImageBlock(env.imageA, BLOCK * 5, 0xab);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		const manifest = JSON.parse(
			readFileSync(join(env.sandbox.storeDir, "manifests", `${gen2.snapshotId}.json`), "utf8"),
		) as { diff: { buckets: { layers: { dataKey: string }[] }[] } };
		// Bucket 0's patch layer is gone, so the next save stores the bucket whole and stops naming its first layer.
		rmSync(objectPath(env.sandbox, manifest.diff.buckets[0]!.layers[1]!.dataKey));
		writeImageBlock(env.imageA, FAR, 0xcc);
		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
		const saved = await saveSnapshotInternal({
			cwd: env.mountA,
			chain: CHAIN,
			onBeforeManifestPut: () => {
				vi.setSystemTime(Date.now() + TWO_HOURS_MS);
				rmSync(objectPath(env.sandbox, base));
			},
			...env.common,
		});
		vi.useRealTimers();
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		assert.equal(
			manifestChunks(env.sandbox, saved.snapshotId).some((c) => c.dataKey === base),
			false,
		);

		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("fresh"), chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 5), Buffer.alloc(BLOCK, 0xab));
		assert.deepEqual(readImageSlice(woke.imagePath, FAR), Buffer.alloc(BLOCK, 0xcc));
	});

	test("a rollback stops before moving the head when an object it needs vanished meanwhile", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 4, 0xbb);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(gen2.saved, true);
		const gen1Chunk = manifestChunks(env.sandbox, env.gen1.snapshotId).find((c) => c.bucket === 0)!;
		const mountD = env.sandbox.mount("d");
		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
		env.hooks.onMount = (mountPoint) => {
			if (mountPoint !== mountD) return;
			vi.setSystemTime(Date.now() + TWO_HOURS_MS);
			rmSync(objectPath(env.sandbox, gen1Chunk.dataKey), { force: true });
		};

		await assert.rejects(
			restoreSnapshot({ cwd: mountD, chain: CHAIN, generation: 1, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "base-unavailable" &&
				error.message ===
					`Rollback object "${gen1Chunk.dataKey}" disappeared before head CAS; rollback aborted safely.`,
		);
		vi.useRealTimers();
		env.hooks.onMount = undefined;

		const listed = await listSnapshotGenerations({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(listed.head?.generation, 2);
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, mountD);
		assert.equal(existsSync(join(stateDir, "worktree.img")), false);
		assert.equal(env.mock.mounted.has(mountD), false);
	});
});
