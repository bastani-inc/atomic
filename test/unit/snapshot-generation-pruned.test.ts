import assert from "node:assert/strict";
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	forkSnapshot,
	initSnapshotWorktree,
	listSnapshots,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	type SnapshotMountController,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";
import { checkpointOfCopy, releaseCheckpointCopy } from "../helpers/snapshot-image-fixtures.js";

const MIB = 1024 * 1024;
const IMAGE = 32 * MIB;
const BLOCK = 4096;

const roots: string[] = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function mockMountController(): SnapshotMountController {
	const mounted = new Map<string, string>();
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(BLOCK, 0x11), 0, BLOCK, 0);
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

function writeBlock(path: string, offset: number, byte: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(BLOCK, byte), 0, BLOCK, offset);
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
			keepGenerations: 2,
			mountController: mockMountController(),
			baseCacheDir: join(root, name, "bases"),
			imageDir: join(root, name, "images"),
		},
	};
}

describe("rolling back or forking to a generation the chain does not have", () => {
	test("a pruned generation is generation-pruned and one above the head is generation-not-found, each naming what exists", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-pruned-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const a = machineIn(root, store, "a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		for (let generation = 1; generation <= 4; generation += 1) {
			writeBlock(init.imagePath, BLOCK * generation, 0x10 + generation);
			const saved = await saveSnapshot({ ...a, chain: "c1" });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}
		const listed = await listSnapshots({ ...machineIn(root, store, "b"), chain: "c1" });
		assert.deepEqual(
			listed.generations.map((g) => g.generation),
			[3, 4],
		);

		const refusals = [
			() => rollbackSnapshot({ ...machineIn(root, store, "c"), chain: "c1", generation: 1 }),
			() => forkSnapshot({ ...machineIn(root, store, "d"), fromChain: "c1", generation: 2, chain: "c2" }),
		];
		for (const [index, run] of refusals.entries()) {
			const generation = index + 1;
			await assert.rejects(run, (error: unknown) => {
				assert.ok(error instanceof SnapshotError, String(error));
				assert.equal(error.code, "generation-pruned", error.message);
				assert.equal(error.retryable, false);
				assert.match(error.message, new RegExp(`Generation ${generation} of chain "c1" is no longer kept`, "u"));
				assert.match(error.message, /oldest generation still kept is 3/u);
				assert.match(error.message, /atomic snapshots list --chain c1/u);
				return true;
			});
		}

		const kept = await rollbackSnapshot({ ...machineIn(root, store, "e"), chain: "c1", generation: 3 });
		assert.equal(kept.status, "restored", JSON.stringify(kept));

		const missing = [
			() => rollbackSnapshot({ ...machineIn(root, store, "f"), chain: "c1", generation: 9 }),
			() => forkSnapshot({ ...machineIn(root, store, "g"), fromChain: "c1", generation: 9, chain: "c3" }),
		];
		for (const run of missing) {
			await assert.rejects(run, (error: unknown) => {
				assert.ok(error instanceof SnapshotError, String(error));
				assert.equal(error.code, "generation-not-found", error.message);
				assert.equal(error.retryable, false);
				assert.match(error.message, /Generation 9 does not exist on chain "c1"; its newest generation is 5/u);
				assert.match(error.message, /atomic snapshots list --chain c1/u);
				return true;
			});
		}

		// No generation comes before the first, so generation 0 was never kept, not pruned.
		await assert.rejects(
			forkSnapshot({ ...machineIn(root, store, "h"), fromChain: "c1", generation: 0, chain: "c4" }),
			(error: unknown) => {
				assert.ok(error instanceof SnapshotError, String(error));
				assert.equal(error.code, "generation-not-found", error.message);
				assert.match(error.message, /^Generation 0 does not exist on chain "c1"; its newest generation is 5/u);
				return true;
			},
		);
	}, 120_000);
});

describe("a generation of a chain that has no snapshots", () => {
	test("restore, rollback and fork of one are generation-not-found, and a plain restore finds nothing", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-empty-chain-"));
		roots.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const notFound = (label: string) =>
			`${label} does not exist on chain "empty", which has no snapshots in this storage. Check the chain ID ` +
			"and snapshots.storage; `atomic snapshots list --chain CHAIN_ID` lists a chain's generations.";

		const refusals: [string, () => Promise<unknown>][] = [
			["Generation 99", () => restoreSnapshot({ ...machineIn(root, store, "a"), chain: "empty", generation: 99 })],
			[
				'Snapshot "snap-missing"',
				() => restoreSnapshot({ ...machineIn(root, store, "b"), chain: "empty", snapshotId: "snap-missing" }),
			],
			["Generation 99", () => rollbackSnapshot({ ...machineIn(root, store, "c"), chain: "empty", generation: 99 })],
			[
				"Generation 99",
				() => forkSnapshot({ ...machineIn(root, store, "d"), fromChain: "empty", generation: 99, chain: "c2" }),
			],
			[
				'Snapshot "snap-missing"',
				() =>
					forkSnapshot({
						...machineIn(root, store, "f"),
						fromChain: "empty",
						snapshotId: "snap-missing",
						chain: "c3",
					}),
			],
		];
		for (const [label, run] of refusals) {
			await assert.rejects(run, (error: unknown) => {
				assert.ok(error instanceof SnapshotError, String(error));
				assert.equal(error.code, "generation-not-found", error.message);
				assert.equal(error.retryable, false);
				assert.equal(error.message, notFound(label));
				return true;
			});
		}

		const plain = await restoreSnapshot({ ...machineIn(root, store, "e"), chain: "empty" });
		assert.equal(plain.status, "none");
	});
});
