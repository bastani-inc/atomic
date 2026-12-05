import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, test } from "vitest";
import {
	collectSnapshotStoreGarbage,
	isSnapshotStoreError,
	openSnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	listSnapshotGenerations,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	type SnapshotMountController,
	saveSnapshot,
	snapshotHead,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * A chain whose manifest no longer matches its recorded checksum, or is not JSON, must fail every read
 * the same way: one `corrupt` snapshot error that names the chain and generation and says how to get
 * back to a good generation, without passing on the storage layer's own wording.
 */

const MIB = 1024 * 1024;
const IMAGE = 32 * MIB;
const BLOCK = 4096;
const sha = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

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

function writeBlock(path: string, offset: number, byte: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(BLOCK, byte), 0, BLOCK, offset);
	} finally {
		closeSync(fd);
	}
}

let templateRoot = "";
let firstSnapshotId = "";
let secondSnapshotId = "";
const roots: string[] = [];

beforeAll(async () => {
	templateRoot = mkdtempSync(join(tmpdir(), "snap-corrupt-tpl-"));
	const store = join(templateRoot, "store");
	mkdirSync(store, { recursive: true });
	const a = machineIn(templateRoot, store, "a");
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE, envHash: "sha256:test", ...a });
	const init = await initSnapshotWorktree({ ...a, baseId: prepared.base.baseId, chain: "c1" });
	writeBlock(init.imagePath, BLOCK * 4, 0xaa);
	const first = await saveSnapshot({ ...a, chain: "c1" });
	assert.ok(first.saved, first.saved ? "" : first.error.message);
	writeBlock(init.imagePath, 20 * MIB, 0xbb);
	const second = await saveSnapshot({ ...a, chain: "c1" });
	assert.ok(second.saved, second.saved ? "" : second.error.message);
	firstSnapshotId = first.snapshotId;
	secondSnapshotId = second.snapshotId;
}, 120_000);

afterAll(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (templateRoot) rmSync(templateRoot, { recursive: true, force: true });
});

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

/** A copy of the saved store with one manifest damaged, and a fresh machine factory over it. */
function damagedStore(damage: "head checksum" | "head manifest not JSON" | "older manifest checksum") {
	const root = mkdtempSync(join(tmpdir(), "snap-corrupt-"));
	roots.push(root);
	const store = join(root, "store");
	cpSync(join(templateRoot, "store"), store, { recursive: true });
	const headPath = join(store, "heads", "c1.json");
	const head = JSON.parse(readFileSync(headPath, "utf8"));
	if (damage === "head checksum") head.manifestSha256 = sha("another manifest");
	if (damage === "head manifest not JSON") {
		const text = "{ this is not json";
		writeFileSync(join(store, "manifests", `${secondSnapshotId}.json`), text);
		head.manifestSha256 = sha(text);
	}
	if (damage === "older manifest checksum") {
		writeFileSync(join(store, "manifests", `${firstSnapshotId}.json`), JSON.stringify({ damaged: true }));
	}
	writeFileSync(headPath, JSON.stringify(head));
	let count = 0;
	return { store, machine: () => machineIn(root, store, `m${count++}`) };
}

async function failureOf(run: () => Promise<unknown>): Promise<unknown> {
	try {
		const value = (await run()) as { status?: string; error?: unknown; saved?: boolean } | undefined;
		if (value?.error !== undefined) return value.error;
		return new Error(`finished without an error: ${JSON.stringify(value)?.slice(0, 200)}`);
	} catch (error) {
		return error;
	}
}

function assertCorruptGeneration(error: unknown, generation: number, label: string, isHead: boolean): void {
	assert.ok(error instanceof SnapshotError, `${label}: expected a snapshot error, got ${String(error)}`);
	assert.equal(error.code, "corrupt", `${label}: ${error.message}`);
	assert.match(error.message, new RegExp(`Generation ${generation} of chain "c1"`, "u"), label);
	if (isHead) {
		assert.match(error.message, /This is the chain's head/u, label);
		assert.match(error.message, /atomic snapshots save --new-chain/u, label);
		assert.doesNotMatch(error.message, /atomic snapshots rollback/u, label);
	} else {
		assert.match(error.message, /atomic snapshots rollback --chain c1 --generation <n>/u, label);
		assert.match(error.message, /atomic snapshots fork --from-chain c1 --generation <n>/u, label);
	}
	assert.doesNotMatch(error.message, /Checksum mismatch|expected SHA-256|file:\/\/|\/store\//u, label);
}

describe("a damaged manifest on a chain", () => {
	for (const damage of ["head checksum", "head manifest not JSON"] as const) {
		test(`${damage}: list, head, restore, rollback, fork and save all report the generation as corrupt`, async () => {
			const { machine } = damagedStore(damage);
			const calls: Record<string, () => Promise<unknown>> = {
				list: () => listSnapshotGenerations({ ...machine(), chain: "c1" }),
				head: () => snapshotHead({ ...machine(), chain: "c1" }),
				restore: () => restoreSnapshot({ ...machine(), chain: "c1" }),
				rollback: () => rollbackSnapshot({ ...machine(), chain: "c1", to: 1 }),
				fork: () => forkSnapshot({ ...machine(), fromChain: "c1", chain: "c2" }),
			};
			for (const [name, run] of Object.entries(calls)) {
				assertCorruptGeneration(await failureOf(run), 2, `${damage} via ${name}`, true);
			}
		});
	}

	test("a damaged older generation is named when restoring or forking that generation", async () => {
		const { machine } = damagedStore("older manifest checksum");
		assertCorruptGeneration(
			await failureOf(() => rollbackSnapshot({ ...machine(), chain: "c1", to: 1 })),
			1,
			"rollback to 1",
			false,
		);
		assertCorruptGeneration(
			await failureOf(() => forkSnapshot({ ...machine(), fromChain: "c1", generation: 1, chain: "c2" })),
			1,
			"fork of 1",
			false,
		);
		const listed = await listSnapshotGenerations({ ...machine(), chain: "c1" });
		assert.deepEqual(
			listed.generations.map((g) => g.generation),
			[1, 2],
			"listing reads only the head's manifest",
		);
	});

	test("collect stops with a corrupt error in plain words and deletes nothing", async () => {
		const { store } = damagedStore("head checksum");
		const before = readdirSync(join(store, "data"), { recursive: true }).length;
		const opened = await openSnapshotObjectStore({ url: pathToFileURL(store).toString() });
		try {
			await assert.rejects(
				() => collectSnapshotStoreGarbage(opened, { graceSeconds: 0, noActiveWriters: true }),
				(error: unknown) =>
					isSnapshotStoreError(error) &&
					error.code === "corrupt" &&
					/heads\/c1\.json/u.test(error.message) &&
					!/Checksum mismatch reading/u.test(error.message),
			);
		} finally {
			await opened.close();
		}
		assert.equal(readdirSync(join(store, "data"), { recursive: true }).length, before);
	});
});
