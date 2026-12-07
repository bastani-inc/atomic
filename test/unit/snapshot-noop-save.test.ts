import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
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
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
	snapshotHead,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import {
	readBackingFileStamp,
	readChainMarker,
	resolveWorktreeStateDir,
	saveSnapshotInternal,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { CHANGE_TIME_MARGIN_MS } from "../../packages/coding-agent/src/core/snapshots/worktree-changes.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function writeBlock(path: string, offset: number, fill: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fill), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

/**
 * A file-backed host: the worktree's files live in the mount folder and its bytes in the image file.
 * Like a real file system, every mount and detach rewrites a bookkeeping block at the start of the image
 * (XFS's superblock and log, NTFS's $LogFile, a VHDX header) without changing any file.
 */
function churningController(options: { readonly attest?: boolean } = {}): {
	readonly controller: SnapshotMountController;
	readonly mounted: Set<string>;
} {
	const mounted = new Set<string>();
	let bookkeeping = 0;
	const churn = (imagePath: string): void => {
		bookkeeping = (bookkeeping + 1) % 250;
		writeBlock(imagePath, 0, bookkeeping + 1);
	};
	const controller: SnapshotMountController = {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ imagePath, mountPoint }: SnapshotMountContext) {
			mkdirSync(mountPoint, { recursive: true });
			churn(imagePath);
			mounted.add(mountPoint);
		},
		async unmount({ imagePath, mountPoint }: SnapshotMountContext) {
			churn(imagePath);
			mounted.delete(mountPoint);
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
	if (options.attest) {
		let copies = 0;
		controller.checkpoint = async ({ imagePath, generation }) => {
			copies += 1;
			const clonePath = `${imagePath}.ckpt.${copies}`;
			copyFileSync(imagePath, clonePath);
			return { clonePath, handle: clonePath, attestation: { signedGeneration: generation, copy: copies } };
		};
		controller.release = async ({ handle }) => {
			rmSync(String(handle), { force: true });
		};
	}
	return { controller, mounted };
}

/**
 * Every object in the store with a digest of its bytes, to see exactly what a save wrote. A save may
 * re-stamp objects it keeps using (so collection keeps them), which changes no bytes.
 */
function storeObjects(storeDir: string): Map<string, string> {
	const objects = new Map<string, string>();
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			// Keyed like store keys, with "/" on every OS.
			else
				objects.set(
					relative(storeDir, path).split(sep).join("/"),
					createHash("sha256").update(readFileSync(path)).digest("hex"),
				);
		}
	};
	walk(storeDir);
	return objects;
}

function writtenSince(before: Map<string, string>, after: Map<string, string>): string[] {
	return [...after].filter(([key, digest]) => before.get(key) !== digest).map(([key]) => key);
}

async function worktree(controller: SnapshotMountController) {
	const root = mkdtempSync(join(tmpdir(), "atomic-noop-save-"));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 16 * 1024 * 1024,
		chunkSizeBytes: 1024 * 1024,
		compression: "none" as const,
		mountController: controller,
	};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		envHash: "sha256:noop-save-test",
		snapshots,
		agentDir,
		env: {},
	});
	const mountPoint = join(root, "wt");
	const init = await initSnapshotWorktree({
		cwd: mountPoint,
		baseId: prepared.base.baseId,
		chain: "noop",
		snapshots,
		agentDir,
		env: {},
	});
	const edit = (name: string, fill: number, offset: number): void => {
		writeFileSync(join(mountPoint, name), `${name} ${fill}\n`);
		writeBlock(init.imagePath, offset, fill);
	};
	const save = () => saveSnapshot({ cwd: mountPoint, chain: "noop", reason: "manual", snapshots, agentDir, env: {} });
	const head = () => snapshotHead({ cwd: mountPoint, chain: "noop", snapshots, agentDir, env: {} });
	return { root, agentDir, storeDir, snapshots, mountPoint, imagePath: init.imagePath, edit, save, head };
}

describe("a save with no changes since the last one", () => {
	test("uploads nothing and keeps the head, though detaching and mounting rewrote image bookkeeping", async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xa1, 2 * 1024 * 1024);
		const first = await wt.save();
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		if (!first.saved) throw new Error("unreachable");
		assert.equal(first.unchanged, false);

		const before = storeObjects(wt.storeDir);
		for (const _ of [1, 2]) {
			const again = await wt.save();
			assert.equal(again.saved, true, again.saved ? "" : again.error.message);
			if (!again.saved) throw new Error("unreachable");
			assert.equal(again.unchanged, true);
			assert.equal(again.generation, first.generation);
			assert.equal(again.snapshotId, first.snapshotId);
			assert.equal(again.uploadedBytes, 0);
		}
		assert.deepEqual(writtenSince(before, storeObjects(wt.storeDir)), []);
	});

	test("says the worktree is saved right after a save and after a while, and not after an edit", async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xa2, 2 * 1024 * 1024);
		const saved = await wt.save();
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");

		const now = await wt.head();
		assert.equal(now.saved, true);
		if (!now.saved) throw new Error("unreachable");
		assert.equal(now.generation, saved.generation);
		await sleep(CHANGE_TIME_MARGIN_MS * 2);
		assert.equal((await wt.head()).saved, true);

		wt.edit("notes.txt", 0xa3, 2 * 1024 * 1024);
		assert.equal((await wt.head()).saved, false);
	});

	test("head may call a worktree saved after a write that left the image's times as recorded; the save a session ends with still saves the write", async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xa6, 2 * 1024 * 1024);
		const first = await wt.save();
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		if (!first.saved) throw new Error("unreachable");

		// A write made while the clock was set back to the tick of the last one can leave the image's times as recorded.
		wt.edit("notes.txt", 0xa7, 2 * 1024 * 1024);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir, wt.mountPoint);
		const marker = await readChainMarker(stateDir);
		assert.ok(marker, "the save recorded the worktree's chain");
		await writeChainMarker(stateDir, { ...marker, imageStamp: await readBackingFileStamp(wt.imagePath) });
		// head is a quick status read that trusts the image's times.
		assert.equal((await wt.head()).saved, true);

		// The save that ends a session (closing it with snapshots: "save", quitting, or the end of `atomic -p`) never
		// asks head: it compares the worktree's content, and stores the write.
		const released = await saveSnapshotInternal({
			cwd: wt.mountPoint,
			chain: "noop",
			reason: "release",
			keepMounted: true,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
		});
		assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		if (!released.saved) throw new Error("unreachable");
		assert.equal(released.unchanged, false);
		assert.equal(released.generation, first.generation + 1);
		assert.ok(released.uploadedBytes > 0, "the new generation stores the write's data");
	});

	test("a worktree whose record holds no image stamp and no file list isn't called saved", async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xa4, 2 * 1024 * 1024);
		const saved = await wt.save();
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir, wt.mountPoint);
		const marker = await readChainMarker(stateDir);
		assert.ok(marker, "the save recorded the worktree's chain");
		const { imageStamp: _stamp, worktreeListingDigest: _listing, ...withoutEvidence } = marker;
		await writeChainMarker(stateDir, withoutEvidence);

		wt.edit("notes.txt", 0xa5, 2 * 1024 * 1024);
		assert.equal((await wt.head()).saved, false);
	});

	test("an edit made after the clock stepped back is still saved", async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xc1, 2 * 1024 * 1024);
		const realNow = Date.now.bind(Date);
		const clockAhead = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
		let first: Awaited<ReturnType<typeof wt.save>>;
		try {
			first = await wt.save();
		} finally {
			clockAhead.mockRestore();
		}
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		if (!first.saved) throw new Error("unreachable");

		wt.edit("notes.txt", 0xc2, 2 * 1024 * 1024);
		assert.equal((await wt.head()).saved, false);
		const second = await wt.save();
		assert.equal(second.saved, true, second.saved ? "" : second.error.message);
		if (!second.saved) throw new Error("unreachable");
		assert.equal(second.unchanged, false);
		assert.equal(second.generation, first.generation + 1);
	});

	test("a save during which the wall clock steps back two hours still finishes in seconds", {
		timeout: 30_000,
	}, async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xd1, 2 * 1024 * 1024);
		const realNow = Date.now.bind(Date);
		let readings = 0;
		// The save's first reading of the wall clock is the real time; every later one is two hours behind it.
		const steppedBack = vi
			.spyOn(Date, "now")
			.mockImplementation(() => (readings++ === 0 ? realNow() : realNow() - 2 * 60 * 60 * 1000));
		const started = performance.now();
		let saved: Awaited<ReturnType<typeof wt.save>>;
		try {
			saved = await wt.save();
		} finally {
			steppedBack.mockRestore();
		}
		assert.ok(readings > 1, "the save read the wall clock after it started");
		assert.ok(performance.now() - started < 10_000, `the save took ${Math.round(performance.now() - started)} ms`);
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
	});

	test("a real edit after a save is saved as a new generation", async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xa4, 2 * 1024 * 1024);
		const first = await wt.save();
		if (!first.saved) throw new Error(first.error.message);
		wt.edit("more.txt", 0xa5, 3 * 1024 * 1024);
		const second = await wt.save();
		assert.equal(second.saved, true, second.saved ? "" : second.error.message);
		if (!second.saved) throw new Error("unreachable");
		assert.equal(second.unchanged, false);
		assert.equal(second.generation, first.generation + 1);
		assert.ok(second.uploadedBytes > 0);
	});

	test("a host mount that can't block writes during a restore keeps refusing to roll back over a moved image", async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xa6, 2 * 1024 * 1024);
		const first = await wt.save();
		if (!first.saved) throw new Error(first.error.message);
		wt.edit("notes.txt", 0xa7, 2 * 1024 * 1024);
		const second = await wt.save();
		if (!second.saved) throw new Error(second.error.message);

		await assert.rejects(
			restoreSnapshot({
				cwd: wt.mountPoint,
				chain: "noop",
				generation: first.generation,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
			}),
			/uncommitted writes flushed on unmount|unsaved changes/,
		);
	});

	test("rolling back in place after an unsaved edit is still refused", async () => {
		const { controller } = churningController();
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xa8, 2 * 1024 * 1024);
		const first = await wt.save();
		if (!first.saved) throw new Error(first.error.message);
		wt.edit("notes.txt", 0xa9, 2 * 1024 * 1024);
		const second = await wt.save();
		if (!second.saved) throw new Error(second.error.message);
		wt.edit("unsaved.txt", 0xaa, 3 * 1024 * 1024);

		await assert.rejects(
			restoreSnapshot({
				cwd: wt.mountPoint,
				chain: "noop",
				generation: first.generation,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
			}),
			/unsaved changes/,
		);
	});
});

describe("a host that attests each checkpoint", () => {
	test("gets a new generation for an unchanged save: one manifest and the head, no data", async () => {
		const { controller } = churningController({ attest: true });
		const wt = await worktree(controller);
		wt.edit("notes.txt", 0xb1, 2 * 1024 * 1024);
		const first = await wt.save();
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		if (!first.saved) throw new Error("unreachable");

		const before = storeObjects(wt.storeDir);
		const again = await wt.save();
		assert.equal(again.saved, true, again.saved ? "" : again.error.message);
		if (!again.saved) throw new Error("unreachable");
		assert.equal(again.generation, first.generation + 1);
		assert.equal(again.uploadedBytes, 0);
		assert.deepEqual(again.attestation, { signedGeneration: first.generation + 1, copy: 2 });
		const written = writtenSince(before, storeObjects(wt.storeDir)).sort();
		assert.equal(written.filter((key) => key.startsWith("manifests/")).length, 1, written.join(", "));
		assert.equal(written.filter((key) => key.startsWith("heads/")).length, 1, written.join(", "));
		assert.deepEqual(
			written.filter((key) => !key.startsWith("manifests/") && !key.startsWith("heads/")),
			[],
		);
	});
});
