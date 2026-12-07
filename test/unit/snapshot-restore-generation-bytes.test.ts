import assert from "node:assert/strict";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	initSnapshotWorktree,
	listSnapshots,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	SnapshotError,
	type SnapshotMountController,
	type SnapshotRestoreProgress,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { quoteShellWord } from "../../packages/coding-agent/src/utils/shell-word.ts";
import { checkpointOfCopy, releaseCheckpointCopy } from "../helpers/snapshot-image-fixtures.js";

const MIB = 1024 * 1024;
const IMAGE = 32 * MIB;
const BLOCK = 4096;

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mockMountController(): SnapshotMountController {
	const mounted = new Map<string, string>();
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ imagePath, mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(mountPoint, imagePath);
		},
		async unmount({ mountPoint }) {
			mounted.delete(mountPoint);
		},
		async checkpoint({ imagePath }) {
			const clonePath = `${imagePath}.checkpoint.${process.hrtime.bigint()}`;
			copyFileSync(imagePath, clonePath);
			return checkpointOfCopy(clonePath);
		},
		async release({ handle }) {
			releaseCheckpointCopy(handle);
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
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

/** The first byte of each of the image's first `count` blocks. */
function blockBytes(path: string, count: number): number[] {
	const fd = openSync(path, "r");
	try {
		return Array.from({ length: count }, (_, index) => {
			const byte = Buffer.alloc(1);
			readSync(fd, byte, 0, 1, BLOCK * index);
			return byte[0]!;
		});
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
			compression: "zstd" as const,
			mountController: mockMountController(),
			baseCacheDir: join(root, name, "bases"),
			imageDir: join(root, name, "images"),
		},
	};
}

describe("restoring or rolling back to one generation of a chain that keeps several", () => {
	test("brings back that generation's bytes, not another kept generation's", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-generation-bytes-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		// Generation g writes byte 0x10 + g into block g.
		for (let generation = 1; generation <= 3; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}

		const rolledBack = await rollbackSnapshot({ ...machineIn(root, store, "b"), chain: "c1", generation: 2 });
		assert.equal(rolledBack.status, "restored", JSON.stringify(rolledBack));
		assert.ok(rolledBack.status === "restored");
		assert.deepEqual(blockBytes(rolledBack.imagePath, 4), [0, 0x11, 0x12, 0]);

		const restored = await restoreSnapshot({ ...machineIn(root, store, "c"), chain: "c1", generation: 1 });
		assert.ok(restored.status === "restored", JSON.stringify(restored));
		assert.deepEqual(blockBytes(restored.imagePath, 4), [0, 0x11, 0, 0]);
	}, 120_000);

	test("a rollback keeps only as many generations as the chain keeps, the new one included", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-rollback-kept-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const keeping = (name: string) => {
			const machine = machineIn(root, store, name);
			return { ...machine, snapshots: { ...machine.snapshots, keepGenerations: 3 } };
		};
		const a = keeping("a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 3; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}

		const rolledBack = await rollbackSnapshot({ ...keeping("b"), chain: "c1", generation: 2 });
		assert.equal(rolledBack.status, "restored", JSON.stringify(rolledBack));
		const listed = await listSnapshots({ ...keeping("c"), chain: "c1" });
		assert.deepEqual(
			listed.generations.map((g) => g.generation),
			[2, 3, 4],
		);
	}, 120_000);

	test("an older generation whose data is gone from storage is refused before anything is restored, naming the object", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-generation-gone-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 2; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}
		const first = (await listSnapshots({ ...a, chain: "c1" })).generations.find((g) => g.generation === 1);
		assert.ok(first, "generation 1 is listed");
		const manifest = JSON.parse(readFileSync(join(store, first.manifestKey), "utf8")) as {
			diff: { chunks: { dataKey: string }[] };
		};
		const [chunk] = manifest.diff.chunks;
		assert.ok(chunk && manifest.diff.chunks.length === 1, "generation 1 keeps its one changed block in one object");
		rmSync(join(store, chunk.dataKey));

		const b = machineIn(root, store, "b");
		const error = await restoreSnapshot({ ...b, chain: "c1", generation: 1 }).then(
			() => assert.fail("the restore went ahead"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "base-unavailable");
		assert.equal(
			error.message,
			`Cannot restore chain "c1" generation 1: object "${chunk.dataKey}" is no longer in storage.`,
		);
		assert.equal(error.retryable, false);
		assert.equal((await listSnapshots({ ...b, chain: "c1" })).head?.generation, 2);
		assert.equal(existsSync(b.cwd), false, "nothing was mounted");
	}, 120_000);

	test("an older generation published as the head after another save moved it is refused, naming the new head", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-generation-raced-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 2; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}

		// While machine B mounts generation 1 to publish it as the head, machine A saves generations 3 and 4.
		const b = machineIn(root, store, "b");
		const controller = b.snapshots.mountController;
		const mount = controller.mount.bind(controller);
		let raced = false;
		controller.mount = async (request) => {
			await mount(request);
			if (raced) return;
			raced = true;
			for (let generation = 3; generation <= 4; generation += 1) {
				writeBlock(init.imagePath, generation, 0x10 + generation);
				const saved = await saveSnapshot({ ...a, chain: "c1" });
				assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			}
		};
		const error = await restoreSnapshot({ ...b, chain: "c1", generation: 1 }).then(
			() => assert.fail("the restore published over the new head"),
			(caught: unknown) => caught,
		);
		const listed = await listSnapshots({ ...a, chain: "c1" });
		assert.equal(listed.head?.generation, 4);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.deepEqual([error.headGeneration, error.expectedGeneration], [4, 2]);
		assert.equal(error.retryable, false);
		assert.equal(error.headUpdatedAt, listed.head?.updatedAt);
		assert.equal(
			error.message,
			`The head of chain "c1" is generation 4 (updated ${listed.head?.updatedAt}), but the worktree at ${b.cwd} is at ` +
				"generation 2: another save, restore or rollback of the chain, on this machine or another, moved the head since. " +
				'Your local changes are untouched in this worktree and were not saved to "c1". Run `atomic snapshots fork ' +
				`--new-chain --worktree ${quoteShellWord(b.cwd)}\` to save this worktree as generation 1 of a new chain, or move ` +
				`your local changes aside and run \`atomic snapshots restore --chain c1 --into ${quoteShellWord(b.cwd)}\` to ` +
				"switch to generation 4.",
		);
	}, 120_000);

	test("an older generation refused after another save moved the head names the next generation when the new head can't be read", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-generation-raced-unread-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 2; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}

		// While machine B mounts generation 1 to publish it as the head, machine A saves generation 3; after that,
		// storage answers the next read of the head with an error.
		const b = machineIn(root, store, "b");
		const controller = b.snapshots.mountController;
		const mount = controller.mount.bind(controller);
		let raced = false;
		controller.mount = async (request) => {
			await mount(request);
			if (raced) return;
			raced = true;
			writeBlock(init.imagePath, 3, 0x13);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			const getHead = LocalSnapshotObjectStore.prototype.getHead;
			const unread = vi.spyOn(LocalSnapshotObjectStore.prototype, "getHead");
			unread.mockImplementationOnce(async () => {
				throw new Error("storage didn't answer");
			});
			unread.mockImplementation(async function (this: LocalSnapshotObjectStore, ...args) {
				return await getHead.apply(this, args);
			});
		};
		const error = await restoreSnapshot({ ...b, chain: "c1", generation: 1 }).then(
			() => assert.fail("the restore published over the new head"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.deepEqual([error.headGeneration, error.expectedGeneration], [3, 2]);
		assert.equal(error.headUpdatedAt, undefined);
		assert.ok(error.message.startsWith('The head of chain "c1" is generation 3'), error.message);
	}, 120_000);

	test("an older generation refused after another save moved the head reads no more from storage once it is cancelled", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-generation-raced-cancelled-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 2; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}

		// While machine B mounts generation 1 to publish it as the head, machine A saves generations 3 and 4; B is
		// cancelled as storage refuses its publish.
		const b = machineIn(root, store, "b");
		const stop = new AbortController();
		const controller = b.snapshots.mountController;
		const mount = controller.mount.bind(controller);
		let raced = false;
		controller.mount = async (request) => {
			await mount(request);
			if (raced) return;
			raced = true;
			for (let generation = 3; generation <= 4; generation += 1) {
				writeBlock(init.imagePath, generation, 0x10 + generation);
				const saved = await saveSnapshot({ ...a, chain: "c1" });
				assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			}
			const swap = LocalSnapshotObjectStore.prototype.compareAndSwapHead;
			vi.spyOn(LocalSnapshotObjectStore.prototype, "compareAndSwapHead").mockImplementation(async function (
				this: LocalSnapshotObjectStore,
				...args
			) {
				try {
					return await swap.apply(this, args);
				} catch (error) {
					stop.abort();
					throw error;
				}
			});
		};
		const error = await restoreSnapshot({ ...b, chain: "c1", generation: 1, signal: stop.signal }).then(
			() => assert.fail("the restore published over the new head"),
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		// Only a read of the new head tells when it was updated: none was made after the cancel.
		assert.equal(error.headUpdatedAt, undefined);
		assert.equal((await listSnapshots({ ...a, chain: "c1" })).head?.generation, 4);
	}, 120_000);

	test("a rollback raced by another save, whose image was written while mounted, keeps that image aside, puts the previous one back, and names the new head", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-generation-raced-kept-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 2; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}
		const b = machineIn(root, store, "b");
		const current = await restoreSnapshot({ ...b, chain: "c1" });
		assert.ok(current.status === "restored", JSON.stringify(current));

		// While B mounts generation 1 to publish it as the head, A saves generations 3 and 4, and B's image is written.
		const controller = b.snapshots.mountController;
		const mount = controller.mount.bind(controller);
		let raced = false;
		controller.mount = async (request) => {
			await mount(request);
			if (raced) return;
			raced = true;
			writeBlock(request.imagePath, 6, 0x66);
			for (let generation = 3; generation <= 4; generation += 1) {
				writeBlock(init.imagePath, generation, 0x10 + generation);
				const saved = await saveSnapshot({ ...a, chain: "c1" });
				assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			}
		};
		const error = await restoreSnapshot({ ...b, chain: "c1", generation: 1, force: true }).then(
			() => assert.fail("the restore published over the new head"),
			(caught: unknown) => caught,
		);
		const listed = await listSnapshots({ ...a, chain: "c1" });
		const folder = dirname(current.imagePath);
		const [keptName] = readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-kept-"));
		assert.ok(keptName, "the image written while mounted is kept");
		const kept = join(folder, keptName);
		assert.ok(error instanceof SnapshotError, String(error));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.deepEqual([error.headGeneration, error.expectedGeneration], [4, 2]);
		assert.equal(error.headUpdatedAt, listed.head?.updatedAt);
		assert.equal(error.retryable, false);
		assert.ok(
			error.message.endsWith(
				`\`atomic snapshots restore --chain c1 --into ${quoteShellWord(b.cwd)}\` to switch to generation 4. ` +
					`Your previous image is back at "${current.imagePath}"; the rolled-back image may have been written to while mounted, ` +
					`so it is kept at "${kept}" for you to delete once you don't need it.`,
			),
			error.message,
		);
		assert.deepEqual(blockBytes(current.imagePath, 7), [0, 0x11, 0x12, 0, 0, 0, 0]);
		assert.equal(blockBytes(kept, 7)[6], 0x66);
		assert.deepEqual(
			readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-prev-")),
			[],
		);
		assert.equal(await controller.isMounted?.(b.cwd), true);
	}, 120_000);

	test("a rollback whose publish fails after its mount rewrote the image's bookkeeping keeps that image aside, and mounts the previous one again", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-rollback-publish-failed-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 2; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}
		const b = machineIn(root, store, "b");
		const current = await restoreSnapshot({ ...b, chain: "c1" });
		assert.ok(current.status === "restored", JSON.stringify(current));

		// As on Windows, mounting the rolled-back image rewrites its file's bookkeeping, and the clock can't tell whether
		// anything was written meanwhile; then the store refuses the new manifest.
		const controller = b.snapshots.mountController;
		const mount = controller.mount.bind(controller);
		let rewritten = false;
		controller.mount = async (request) => {
			await mount(request);
			if (rewritten) return;
			rewritten = true;
			const later = new Date(Date.now() + 60_000);
			utimesSync(request.imagePath, later, later);
		};
		const put = LocalSnapshotObjectStore.prototype.putIfAbsent;
		vi.spyOn(LocalSnapshotObjectStore.prototype, "putIfAbsent").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			...args
		) {
			if (args[0].startsWith("manifests/")) throw new Error("RequestTimeTooSkewed");
			return await put.apply(this, args);
		});

		const outcome = await rollbackSnapshot({ ...b, chain: "c1", generation: 1, force: true });

		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const folder = dirname(current.imagePath);
		const [kept] = readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-kept-"));
		assert.ok(kept, `the rolled-back image is kept: ${outcome.message}`);
		assert.equal(
			outcome.message,
			`RequestTimeTooSkewed Your previous image is back at "${current.imagePath}"; the rolled-back image may have been ` +
				`written to while mounted, so it is kept at "${join(folder, kept)}" for you to delete once you don't need it.`,
		);
		assert.deepEqual(blockBytes(current.imagePath, 3), [0, 0x11, 0x12]);
		assert.deepEqual(blockBytes(join(folder, kept), 3), [0, 0x11, 0]);
		assert.deepEqual(
			readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-prev-")),
			[],
		);
		assert.equal(await controller.isMounted?.(b.cwd), true);
	}, 120_000);

	test("a rollback whose publish fails after another file took the image's path leaves that file and the previous image where they are", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-rollback-replaced-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 2; generation += 1) {
			writeBlock(init.imagePath, generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}
		const b = machineIn(root, store, "b");
		const current = await restoreSnapshot({ ...b, chain: "c1" });
		assert.ok(current.status === "restored", JSON.stringify(current));

		// While the rollback publishes, another program puts a file of its own at the image's path.
		const controller = b.snapshots.mountController;
		const mount = controller.mount.bind(controller);
		let replaced = false;
		controller.mount = async (request) => {
			await mount(request);
			if (replaced) return;
			replaced = true;
			const other = join(root, "other.img");
			copyFileSync(request.imagePath, other);
			writeBlock(other, 5, 0x55);
			rmSync(request.imagePath);
			renameSync(other, request.imagePath);
		};
		const put = LocalSnapshotObjectStore.prototype.putIfAbsent;
		vi.spyOn(LocalSnapshotObjectStore.prototype, "putIfAbsent").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			...args
		) {
			if (args[0].startsWith("manifests/")) throw new Error("RequestTimeTooSkewed");
			return await put.apply(this, args);
		});

		const outcome = await rollbackSnapshot({ ...b, chain: "c1", generation: 1, force: true });

		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const folder = dirname(current.imagePath);
		const [prev] = readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-prev-"));
		assert.ok(prev, outcome.message);
		assert.equal(
			outcome.message,
			`RequestTimeTooSkewed The restored image stays at "${current.imagePath}" because it may have been written to while ` +
				`mounted; your previous image is kept at "${join(folder, prev)}". Keep the one you want at "${current.imagePath}", ` +
				"delete the other, then retry.",
		);
		assert.equal(blockBytes(current.imagePath, 6)[5], 0x55);
		assert.deepEqual(blockBytes(join(folder, prev), 3), [0, 0x11, 0x12]);
		assert.deepEqual(
			readdirSync(folder).filter((name) => name.startsWith(".atomic-restore-kept-")),
			[],
		);
	}, 120_000);

	test("while it runs, a restore repeats its latest progress on a timer", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-restore-heartbeat-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		writeBlock(init.imagePath, 1, 0x11);
		const saved = await saveSnapshot({ ...a, chain: "c1" });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);

		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const events: SnapshotRestoreProgress[] = [];
			let waited = false;
			const restored = await restoreSnapshot({
				...machineIn(root, store, "b"),
				chain: "c1",
				onProgress: (progress) => {
					events.push(progress);
					// The apply step takes as long as the heartbeat: the same progress is reported again.
					if (progress.phase === "apply" && !waited) {
						waited = true;
						vi.advanceTimersByTime(4_000);
					}
				},
			});
			assert.equal(restored.status, "restored");
			const applying = events.findIndex((progress) => progress.phase === "apply");
			assert.ok(applying >= 0);
			assert.deepEqual(events[applying + 1], events[applying]);
		} finally {
			vi.useRealTimers();
		}
	}, 120_000);

	test("a restore reports no progress once it has returned", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-restore-progress-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		writeBlock(init.imagePath, 1, 0x11);
		const saved = await saveSnapshot({ ...a, chain: "c1" });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);

		// Its progress repeats on a timer while it runs, which stops when it returns.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const events: SnapshotRestoreProgress[] = [];
			const restored = await restoreSnapshot({
				...machineIn(root, store, "b"),
				chain: "c1",
				onProgress: (progress) => events.push(progress),
			});
			assert.equal(restored.status, "restored");
			const reported = events.length;
			assert.ok(reported > 0);
			vi.advanceTimersByTime(60_000);
			assert.equal(events.length, reported);
		} finally {
			vi.useRealTimers();
		}
	}, 120_000);

	// Saved on this Linux machine, then restored as if on macOS.
	test.skipIf(process.platform !== "linux")(
		"a snapshot saved on another operating system is not mounted, and the restore goes on conversation-only, saying why",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "snap-restore-other-os-"));
			roots.push(root);
			const store = join(root, "store");
			mkdirSync(store, { recursive: true });
			const a = machineIn(root, store, "a");
			const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
			const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
			writeBlock(init.imagePath, 1, 0x11);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);

			const b = machineIn(root, store, "b");
			const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
			Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
			let report: Awaited<ReturnType<typeof restoreSnapshot>>;
			try {
				report = await restoreSnapshot({ ...b, chain: "c1" });
			} finally {
				Object.defineProperty(process, "platform", platform);
			}
			assert.equal(report.status, "conversation-only", JSON.stringify(report));
			if (report.status !== "conversation-only") return;
			assert.equal(report.why, "os-mismatch");
			assert.equal(report.error?.code, "os-mismatch");
			assert.equal(report.error?.retryable, false);
			assert.equal(
				report.message,
				"This worktree snapshot was created on linux (xfs-raw) and cannot be mounted on darwin (apfs-sparseimage). " +
					"Continuing conversation-only.",
			);
			assert.equal(existsSync(b.cwd), false, "nothing was mounted");
		},
		120_000,
	);
});
