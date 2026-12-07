import assert from "node:assert/strict";
import {
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";

/**
 * Opens of `path` in turn: `true` opens `from` in its place, as a chain head read just before another save moved it,
 * and `false` opens the real file. Once the list is used up, every open is real.
 */
const staleRead = vi.hoisted(() => ({
	of: undefined as { path: string; from: string; reads: boolean[] } | undefined,
	/** Runs before every open, stat or lstat. */
	beforeAccess: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		open: (async (path: string, ...rest: unknown[]) => {
			staleRead.beforeAccess?.(String(path));
			const stale = staleRead.of;
			if (stale !== undefined && String(path) === stale.path && stale.reads.shift() === true) {
				return (fs.open as (...args: unknown[]) => unknown)(stale.from, ...rest);
			}
			return (fs.open as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof fs.open,
		stat: ((path: string, ...rest: unknown[]) => {
			staleRead.beforeAccess?.(String(path));
			return (fs.stat as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof fs.stat,
		// The local store checks an object with `lstat` before it opens it.
		lstat: ((path: string, ...rest: unknown[]) => {
			staleRead.beforeAccess?.(String(path));
			return (fs.lstat as (...args: unknown[]) => unknown)(path, ...rest);
		}) as typeof fs.lstat,
	};
});

const { initSnapshotWorktree, listSnapshots, prepareSnapshotBase, restoreSnapshot, SnapshotError, saveSnapshot } =
	await import("../../packages/coding-agent/src/core/snapshots/index.js");
type SnapshotMountController =
	import("../../packages/coding-agent/src/core/snapshots/index.js").SnapshotMountController;
const { checkpointOfCopy, releaseCheckpointCopy } = await import("../helpers/snapshot-image-fixtures.js");

const IMAGE = 32 * 1024 * 1024;
const BLOCK = 4096;
const roots: string[] = [];

afterEach(() => {
	staleRead.of = undefined;
	staleRead.beforeAccess = undefined;
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mockMountController(): SnapshotMountController {
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
		},
		async unmount() {},
		async checkpoint({ imagePath }) {
			const clonePath = `${imagePath}.checkpoint.${process.hrtime.bigint()}`;
			copyFileSync(imagePath, clonePath);
			return checkpointOfCopy(clonePath);
		},
		async release({ handle }) {
			releaseCheckpointCopy(handle);
		},
		async isMounted() {
			return false;
		},
	};
}

function writeBlock(path: string, index: number, byte: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(BLOCK, byte), 0, BLOCK, BLOCK * index);
	} finally {
		closeSync(fd);
	}
}

function blockByte(path: string, index: number): number {
	const fd = openSync(path, "r");
	try {
		const byte = Buffer.alloc(1);
		readSync(fd, byte, 0, 1, BLOCK * index);
		return byte[0]!;
	} finally {
		closeSync(fd);
	}
}

function machineIn(root: string, store: string, name: string) {
	mkdirSync(join(root, name, "agent"), { recursive: true });
	return {
		cwd: join(root, name, "mnt"),
		agentDir: join(root, name, "agent"),
		env: {},
		snapshots: {
			on: true,
			storage: pathToFileURL(store).toString(),
			imageSizeBytes: IMAGE,
			mountController: mockMountController(),
			baseCacheDir: join(root, name, "bases"),
			imageDir: join(root, name, "images"),
		},
	};
}

/**
 * A chain saved at generations 1 to 3 by machine A, where machine B's next head read finds generation 2: the head as it
 * was just before generation 3 was saved, whose manifest the cleanup of old generations has removed since.
 */
async function headReadJustBeforeASave() {
	// The store reads the head by its real path; on macOS the temporary folder is reached through the /var link.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "snap-stale-head-")));
	roots.push(root);
	const store = join(root, "store");
	mkdirSync(store, { recursive: true });
	const a = machineIn(root, store, "a");
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
	const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
	const headPath = join(store, "heads", "c1.json");
	const staleHead = join(root, "stale-head.json");
	for (let generation = 1; generation <= 3; generation += 1) {
		writeBlock(init.imagePath, 1, 0x10 + generation);
		const saved = await saveSnapshot({ ...a, chain: "c1" });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		if (generation === 2) copyFileSync(headPath, staleHead);
	}
	const generations = (await listSnapshots({ ...a, chain: "c1" })).generations;
	const second = generations.find((g) => g.generation === 2);
	assert.ok(second, "generation 2 is listed");
	const secondManifest = readFileSync(join(store, second.manifestKey), "utf8");
	rmSync(join(store, second.manifestKey));
	return { root, store, headPath, staleHead, secondSnapshot: second.snapshotId, secondManifest };
}

describe("a restore whose head read was overtaken by a save and a cleanup", () => {
	test("reads the head again and restores the new head", async () => {
		const env = await headReadJustBeforeASave();
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true] };
		const restored = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1" });
		assert.equal(restored.status, "restored", JSON.stringify(restored));
		if (restored.status !== "restored") return;
		assert.equal(restored.generation, 3);
		assert.equal(blockByte(restored.imagePath, 1), 0x13);
	}, 120_000);

	test("a head read that names only another snapshot than the head now does is read again too", async () => {
		const env = await headReadJustBeforeASave();
		// The head as read: the current head's generation and manifest checksum, but the removed snapshot.
		const head = JSON.parse(readFileSync(env.headPath, "utf8")) as object;
		writeFileSync(
			env.staleHead,
			JSON.stringify({
				...head,
				snapshotId: env.secondSnapshot,
				manifestKey: `manifests/${env.secondSnapshot}.json`,
			}),
		);
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true] };
		const restored = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1" });
		assert.equal(restored.status, "restored", JSON.stringify(restored));
		if (restored.status !== "restored") return;
		assert.equal(restored.generation, 3);
	}, 120_000);

	test("a head gone by the time it is read again leaves the missing manifest reported", async () => {
		const env = await headReadJustBeforeASave();
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true] };
		rmSync(env.headPath);
		const error = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1" }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "corrupt");
		assert.match(error.message, /its manifest is missing from storage/u);
	}, 120_000);

	test("reads it again too when the head's manifest is there but a chunk of it is gone", async () => {
		const env = await headReadJustBeforeASave();
		// Put generation 2's manifest back, so only a chunk it names is missing.
		writeFileSync(join(env.store, "manifests", `${env.secondSnapshot}.json`), env.secondManifest);
		const manifest = JSON.parse(env.secondManifest) as { diff: { chunks: { dataKey: string }[] } };
		for (const chunk of manifest.diff.chunks) rmSync(join(env.store, chunk.dataKey), { force: true });
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true] };
		const restored = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1" });
		assert.equal(restored.status, "restored", JSON.stringify(restored));
		if (restored.status !== "restored") return;
		assert.equal(restored.generation, 3);
		assert.equal(blockByte(restored.imagePath, 1), 0x13);
	}, 120_000);

	test("reads it again once only when a chunk is gone: a second read still behind is reported as the missing chunk", async () => {
		const env = await headReadJustBeforeASave();
		writeFileSync(join(env.store, "manifests", `${env.secondSnapshot}.json`), env.secondManifest);
		const manifest = JSON.parse(env.secondManifest) as { diff: { chunks: { dataKey: string }[] } };
		for (const chunk of manifest.diff.chunks) rmSync(join(env.store, chunk.dataKey), { force: true });
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true, false, true] };
		const error = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1" }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "corrupt");
		assert.match(error.message, /is missing from storage/u);
	}, 120_000);

	test("reads it again once only: a second read still behind is reported as the missing manifest", async () => {
		const env = await headReadJustBeforeASave();
		// The first read is behind, the check finds the head moved, and the second read is behind again.
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true, false, true] };
		const error = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1" }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "corrupt");
		assert.match(
			error.message,
			new RegExp(`snapshot "${env.secondSnapshot}"\\)?.*its manifest is missing from storage`, "u"),
		);
	}, 120_000);

	test("cancelled as it finds the manifest missing, it doesn't read the head again and reports the missing manifest", async () => {
		const env = await headReadJustBeforeASave();
		const missing = join(env.store, "manifests", `${env.secondSnapshot}.json`);
		const cancel = new AbortController();
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true] };
		staleRead.beforeAccess = (path) => {
			if (path === missing) cancel.abort();
		};
		const error = await restoreSnapshot({
			...machineIn(env.root, env.store, "b"),
			chain: "c1",
			signal: cancel.signal,
		}).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "corrupt");
		assert.match(error.message, /its manifest is missing from storage/u);
	}, 120_000);

	test("asked for a generation by number, it reports the missing manifest instead of moving to the new head", async () => {
		const env = await headReadJustBeforeASave();
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true] };
		const error = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1", generation: 3 }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "corrupt");
	}, 120_000);

	test("a head that hasn't moved since is not read again: the missing manifest is reported", async () => {
		const env = await headReadJustBeforeASave();
		// The head itself is generation 2 again, as if generation 3 had never been saved.
		copyFileSync(env.staleHead, env.headPath);
		const error = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1" }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "corrupt");
	}, 120_000);

	test("a manifest that is damaged rather than missing is reported, not read past", async () => {
		const env = await headReadJustBeforeASave();
		writeFileSync(join(env.store, "manifests", `${env.secondSnapshot}.json`), "{ not a manifest");
		staleRead.of = { path: env.headPath, from: env.staleHead, reads: [true] };
		const error = await restoreSnapshot({ ...machineIn(env.root, env.store, "b"), chain: "c1" }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "corrupt");
		assert.doesNotMatch(error.message, /missing from storage/u);
	}, 120_000);
});
