import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	forkSnapshot,
	initSnapshotWorktree,
	listSnapshotGenerations,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	type SnapshotMountController,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const MIB = 1024 * 1024;
const IMAGE = 32 * MIB;
const BLOCK = 4096;

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
			const fd = openSync(clonePath, "r");
			return { fd, handle: { fd, clonePath } };
		},
		async release({ handle }) {
			const h = handle as { fd: number; clonePath: string };
			try {
				closeSync(h.fd);
			} catch {}
			rmSync(h.clonePath, { force: true });
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

function writeBlock(path: string, offset: number, byte: number, length = BLOCK): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(length, byte), 0, length, offset);
	} finally {
		closeSync(fd);
	}
}

const imageDigest = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("forking and rolling back record only the lineage they create", () => {
	test("a fork of a rolled-back generation restores, and a rollback on the fork is not recorded as a fork", async () => {
		const root = mkdtempSync(join(tmpdir(), "snap-fork-rollback-"));
		tempDirs.push(root);
		const store = join(root, "store");
		mkdirSync(store, { recursive: true });
		const machine = (name: string) => {
			mkdirSync(join(root, name, "agent"), { recursive: true });
			return {
				cwd: join(root, name, "mnt"),
				agentDir: join(root, name, "agent"),
				env: {},
				snapshots: {
					enabled: true,
					storage: pathToFileURL(store).toString(),
					imageSizeBytes: IMAGE,
					compression: "zstd" as const,
					mountController: mockMountController(),
					baseCacheDir: join(root, name, "bases"),
					imageDir: join(root, name, "images"),
				},
			};
		};

		const a = machine("a");
		const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
		const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
		writeBlock(init.imagePath, BLOCK * 4, 0xaa);
		const first = await saveSnapshot({ ...a, chain: "c1" });
		assert.ok(first.saved, first.saved ? "" : first.error.message);
		const firstImage = imageDigest(init.imagePath);
		writeBlock(init.imagePath, 20 * MIB, 0xbb, 2 * BLOCK);
		const second = await saveSnapshot({ ...a, chain: "c1" });
		assert.ok(second.saved, second.saved ? "" : second.error.message);

		const rolledBack = await rollbackSnapshot({ ...machine("b"), chain: "c1", to: 1 });
		assert.equal(rolledBack.status, "restored");
		assert.ok(rolledBack.status === "restored" && rolledBack.generation === 3);

		const fork = await forkSnapshot({
			...machine("c"),
			fromChain: "c1",
			generation: 3,
			chain: "c1-fork",
		});
		assert.equal(fork.restored?.status, "restored", JSON.stringify(fork.restored));
		assert.ok(fork.restored?.status === "restored");
		assert.equal(imageDigest(fork.restored.imagePath), firstImage);

		const d = machine("d");
		const wake = await restoreSnapshot({ ...d, chain: "c1-fork" });
		assert.equal(wake.status, "restored", JSON.stringify(wake));
		assert.ok(wake.status === "restored");
		assert.equal(wake.generation, 1);
		assert.equal(imageDigest(wake.imagePath), firstImage);

		const listed = await listSnapshotGenerations({ ...machine("e"), chain: "c1-fork" });
		assert.equal(listed.generations.length, 1);
		const generation = listed.generations[0]!;
		assert.deepEqual(generation.forkedFrom, { chain: "c1", generation: 3, snapshotId: rolledBack.snapshotId });
		assert.equal(generation.rolledBackFromGeneration, undefined);

		writeBlock(wake.imagePath, 24 * MIB, 0xcc);
		const forkSecond = await saveSnapshot({ ...d, chain: "c1-fork" });
		assert.ok(forkSecond.saved, forkSecond.saved ? "" : forkSecond.error.message);
		const forkRolledBack = await rollbackSnapshot({ ...machine("f"), chain: "c1-fork", to: 1 });
		assert.equal(forkRolledBack.status, "restored", JSON.stringify(forkRolledBack));
		assert.ok(forkRolledBack.status === "restored");
		assert.equal(imageDigest(forkRolledBack.imagePath), firstImage);
		const rewoken = await restoreSnapshot({ ...machine("g"), chain: "c1-fork" });
		assert.ok(rewoken.status === "restored", JSON.stringify(rewoken));
		assert.equal(rewoken.generation, 3);
		assert.equal(imageDigest(rewoken.imagePath), firstImage);
		const afterRollback = await listSnapshotGenerations({ ...machine("h"), chain: "c1-fork" });
		const latest = afterRollback.generations[afterRollback.generations.length - 1]!;
		assert.equal(latest.generation, 3);
		assert.equal(latest.rolledBackFromGeneration, 1);
		assert.equal(latest.forkedFrom, undefined, "a rollback on the forked chain is not itself a fork");
	}, 120_000);
});
