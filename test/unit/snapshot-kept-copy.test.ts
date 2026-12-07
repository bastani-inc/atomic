import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	constants as fsConstants,
	linkSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	truncateSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blockdiffApply, blockdiffCreate } from "@bastani/atomic-natives";
import { afterEach, describe, test, vi } from "vitest";
import {
	advanceKeptCopy,
	type CheckpointHead,
	keptStackParent,
	readKeptCopyIdentity,
} from "../../packages/coding-agent/src/core/snapshots/checkpoint-clone.js";
import { spawnSyncCollect } from "../helpers/runtime.js";

const KIB4 = 4096;

/** Free space the disk under a state folder reports, when a test sets it. */
const disk = vi.hoisted(() => ({ freeBytes: undefined as number | undefined }));

/**
 * What a process killed at any moment would leave, checked at every step that changes it: `onOpen` before a file is
 * opened, `onRename` before a file is renamed into place.
 */
const watch = vi.hoisted(() => ({
	onOpen: undefined as ((path: string, flags: unknown) => void) | undefined,
	onRename: undefined as ((from: string, to: string) => void) | undefined,
	/** A path whose removal fails with this error code. */
	failUnlink: undefined as { path: string; code: string } | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		open: (async (...args: Parameters<typeof actual.open>) => {
			watch.onOpen?.(String(args[0]), args[1]);
			return actual.open(...args);
		}) as typeof actual.open,
		rename: (async (...args: Parameters<typeof actual.rename>) => {
			watch.onRename?.(String(args[0]), String(args[1]));
			return actual.rename(...args);
		}) as typeof actual.rename,
		unlink: (async (...args: Parameters<typeof actual.unlink>) => {
			if (watch.failUnlink !== undefined && String(args[0]) === watch.failUnlink.path) {
				throw Object.assign(new Error(`${watch.failUnlink.code}: simulated failure, unlink '${String(args[0])}'`), {
					code: watch.failUnlink.code,
				});
			}
			return actual.unlink(...args);
		}) as typeof actual.unlink,
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...actual,
		measureImageHostSpace: async (...args: Parameters<typeof actual.measureImageHostSpace>) => {
			const space = await actual.measureImageHostSpace(...args);
			return disk.freeBytes === undefined ? space : { ...space, freeBytes: disk.freeBytes };
		},
	};
});

const tempDirs: string[] = [];

afterEach(() => {
	disk.freeBytes = undefined;
	watch.onOpen = undefined;
	watch.onRename = undefined;
	watch.failUnlink = undefined;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A worktree's private state folder with its image in it, and a base image beside it, on a folder that can't clone. */
function worktree(blocks: number): { dir: string; stateDir: string; imagePath: string; basePath: string } {
	const dir = mkdtempSync(join(tmpdir(), "atomic-kept-copy-"));
	tempDirs.push(dir);
	const stateDir = join(dir, "wt-state");
	mkdirSync(stateDir, { mode: 0o700 });
	const basePath = join(dir, "base.img");
	const base = Buffer.alloc(blocks * KIB4);
	for (let i = 0; i < base.byteLength; i += 1) base[i] = (i * 13 + (i >>> 12)) & 0xff;
	writeFileSync(basePath, base);
	const imagePath = join(stateDir, "worktree.img");
	copyFileSync(basePath, imagePath);
	return { dir, stateDir, imagePath, basePath };
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function head(generation: number, label = "s"): CheckpointHead {
	return {
		chain: "chain-a",
		generation,
		snapshotId: `${label}${generation}`,
		manifestSha256: createHash("sha256").update(`${label}${generation}`).digest("hex"),
	};
}

function writeAt(path: string, offset: number, bytes: Buffer): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, bytes, 0, bytes.byteLength, offset);
	} finally {
		closeSync(fd);
	}
}

/** Makes 4 KiB at `offset` a hole where the file system can (Linux), and zeros elsewhere. */
function punch(path: string, offset: number): void {
	if (process.platform === "linux") {
		const punched = spawnSyncCollect(["fallocate", "-p", "-o", String(offset), "-l", String(KIB4), path]);
		if (punched.exitCode === 0) return;
	}
	writeAt(path, offset, Buffer.alloc(KIB4));
}

function keptFiles(stateDir: string): string[] {
	return readdirSync(stateDir).filter((name) => name.startsWith("checkpoint-"));
}

describe("the copy a worktree keeps where its folder can't clone", () => {
	test("holds each saved image, so every save after the first is a layer against it that rebuilds the image", async () => {
		const { dir, stateDir, imagePath, basePath } = worktree(48);
		const saved: Buffer[] = [];
		const layers: string[] = [];
		const edits: Array<(path: string) => void> = [
			(path) => writeAt(path, 3 * KIB4 + 100, Buffer.alloc(9000, 0x41)),
			(path) => punch(path, 7 * KIB4),
			(path) => {
				writeAt(path, 20 * KIB4, Buffer.alloc(KIB4, 0x42));
				punch(path, 3 * KIB4);
			},
			(path) => truncateSync(path, 56 * KIB4),
			(path) => writeAt(path, 50 * KIB4, Buffer.alloc(3 * KIB4, 0x43)),
		];
		for (const [i, edit] of edits.entries()) {
			const generation = i + 1;
			edit(imagePath);
			const parent = generation === 1 ? undefined : await keptStackParent(stateDir, head(generation - 1), imagePath);
			if (generation > 1) assert.ok(parent !== undefined, `generation ${generation} stacks on the kept copy`);
			const layer = join(dir, `layer-${generation}.bdiff`);
			await blockdiffCreate({
				bdiffOutput: layer,
				targetFile: imagePath,
				baseFile: parent ?? basePath,
				engine: "auto",
			});
			const advanced = await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(generation),
				bdiffPath: layer,
				...(parent !== undefined ? { parent } : {}),
				basePath,
				baseRawSha256: sha256File(basePath),
			});
			assert.deepEqual(advanced, { kept: true });
			const kept = await keptStackParent(stateDir, head(generation), imagePath);
			assert.ok(kept !== undefined);
			assert.ok(readFileSync(kept).equals(readFileSync(imagePath)), `generation ${generation}: the kept copy`);
			assert.equal(keptFiles(stateDir).length, 1);
			saved.push(readFileSync(imagePath));
			layers.push(layer);
		}

		// The base and the layers rebuild every generation, holes and growth included.
		let rebuilt = basePath;
		for (const [i, layer] of layers.entries()) {
			const out = join(dir, `rebuilt-${i + 1}.img`);
			await blockdiffApply({ bdiffInput: layer, targetFile: out, baseFile: rebuilt });
			assert.ok(readFileSync(out).equals(saved[i]!), `generation ${i + 1} rebuilt from the base and its layers`);
			rebuilt = out;
		}

		// A head with the same generation number but another snapshot gets no parent.
		assert.equal(await keptStackParent(stateDir, head(edits.length, "other"), imagePath), undefined);
	});

	test("is never written while a binding names it, and is bound only once it holds its generation's image", async () => {
		const { dir, stateDir, imagePath, basePath } = worktree(32);
		const bindingFile = join(stateDir, "checkpoint.json");
		const bound = (): { readonly snapshotId: string; readonly parent?: string } | undefined => {
			try {
				return JSON.parse(readFileSync(bindingFile, "utf8")) as { snapshotId: string; parent?: string };
			} catch {
				return undefined;
			}
		};
		const checked = { writes: 0, bindings: 0 };
		watch.onOpen = (path, flags) => {
			const writable =
				typeof flags === "number" ? (flags & (fsConstants.O_WRONLY | fsConstants.O_RDWR)) !== 0 : flags !== "r";
			if (!writable || !path.startsWith(join(stateDir, "checkpoint-"))) return;
			checked.writes += 1;
			assert.equal(bound(), undefined, `"${path}" opened for writing while a binding names a copy`);
		};
		let expected: Buffer | undefined;
		watch.onRename = (_from, to) => {
			if (to !== bindingFile) return;
			checked.bindings += 1;
			const binding = JSON.parse(readFileSync(_from, "utf8")) as { snapshotId: string; parent: string };
			assert.ok(readFileSync(join(stateDir, binding.parent)).equals(expected!), `${binding.snapshotId} bound early`);
		};
		let parent: string | undefined;
		for (let generation = 1; generation <= 3; generation += 1) {
			writeAt(imagePath, generation * 5 * KIB4, Buffer.alloc(2 * KIB4, 0x70 + generation));
			const layer = join(dir, `layer-${generation}.bdiff`);
			await blockdiffCreate({
				bdiffOutput: layer,
				targetFile: imagePath,
				baseFile: parent ?? basePath,
				engine: "auto",
			});
			expected = readFileSync(imagePath);
			const advanced = await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(generation),
				bdiffPath: layer,
				...(parent !== undefined ? { parent } : {}),
				basePath,
				baseRawSha256: sha256File(basePath),
			});
			assert.deepEqual(advanced, { kept: true });
			parent = await keptStackParent(stateDir, head(generation), imagePath);
			assert.ok(parent !== undefined);
		}
		// Two in-place advances opened the copy for writing, and every advance wrote one binding.
		assert.equal(checked.writes, 2);
		assert.equal(checked.bindings, 3);
	});

	test("a stop or a failure while it is brought up to date leaves no copy bound, so the next save is full", async () => {
		const { dir, stateDir, imagePath, basePath } = worktree(16);
		writeAt(imagePath, 0, Buffer.alloc(KIB4, 0x51));
		const first = join(dir, "first.bdiff");
		await blockdiffCreate({ bdiffOutput: first, targetFile: imagePath, baseFile: basePath, engine: "auto" });
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(1),
				bdiffPath: first,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{
				kept: true,
			},
		);
		const parent = await keptStackParent(stateDir, head(1), imagePath);
		assert.ok(parent !== undefined);

		writeAt(imagePath, 5 * KIB4, Buffer.alloc(KIB4, 0x52));
		const second = join(dir, "second.bdiff");
		await blockdiffCreate({ bdiffOutput: second, targetFile: imagePath, baseFile: parent, engine: "auto" });
		const stop = new AbortController();
		stop.abort(new Error("stopped"));
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(2),
				bdiffPath: second,
				parent,
				basePath,
				baseRawSha256: sha256File(basePath),
				signal: stop.signal,
			}),
			{ kept: false },
		);
		assert.equal(await keptStackParent(stateDir, head(1), imagePath), undefined);
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);

		// A layer made against another image is refused by the copy's size, and leaves nothing bound either.
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(1),
				bdiffPath: first,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{
				kept: true,
			},
		);
		const kept = await keptStackParent(stateDir, head(1), imagePath);
		assert.ok(kept !== undefined);
		const other = join(dir, "other.img");
		writeFileSync(other, Buffer.alloc(8 * KIB4, 0x53));
		const foreign = join(dir, "foreign.bdiff");
		await blockdiffCreate({ bdiffOutput: foreign, targetFile: imagePath, baseFile: other, engine: "auto" });
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(2),
				bdiffPath: foreign,
				parent: kept,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{ kept: false },
		);
		assert.equal(await keptStackParent(stateDir, head(1), imagePath), undefined);
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);
	});

	test("leaves the copy and its binding as they are when the binding can't be removed", async () => {
		const { dir, stateDir, imagePath, basePath } = worktree(16);
		writeAt(imagePath, 0, Buffer.alloc(KIB4, 0x81));
		const first = join(dir, "first.bdiff");
		await blockdiffCreate({ bdiffOutput: first, targetFile: imagePath, baseFile: basePath, engine: "auto" });
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(1),
				bdiffPath: first,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{
				kept: true,
			},
		);
		const parent = await keptStackParent(stateDir, head(1), imagePath);
		assert.ok(parent !== undefined);
		const before = readFileSync(parent);

		writeAt(imagePath, 6 * KIB4, Buffer.alloc(KIB4, 0x82));
		const second = join(dir, "second.bdiff");
		await blockdiffCreate({ bdiffOutput: second, targetFile: imagePath, baseFile: parent, engine: "auto" });
		watch.failUnlink = { path: join(stateDir, "checkpoint.json"), code: "EACCES" };
		let writes = 0;
		watch.onOpen = (path, flags) => {
			if (path === parent && flags !== "r") writes += 1;
		};
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(2),
				bdiffPath: second,
				parent,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{ kept: false },
		);
		assert.equal(writes, 0);
		assert.ok(readFileSync(parent).equals(before));
		assert.equal(await keptStackParent(stateDir, head(1), imagePath), parent);
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);
	});

	test("a new copy checks the base it reads against the base's digest, and a read-only copy is never made writable", async () => {
		const { dir, stateDir, imagePath, basePath } = worktree(16);
		writeAt(imagePath, 0, Buffer.alloc(KIB4, 0x91));
		const full = join(dir, "full.bdiff");
		await blockdiffCreate({ bdiffOutput: full, targetFile: imagePath, baseFile: basePath, engine: "auto" });
		const otherDigest = createHash("sha256").update("another base").digest("hex");
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(1),
				bdiffPath: full,
				basePath,
				baseRawSha256: otherDigest,
			}),
			{ kept: false },
		);
		assert.equal(await keptStackParent(stateDir, head(1), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);

		// A clone kept read-only (as a reflink host keeps it) is dropped rather than written.
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(1),
				bdiffPath: full,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{ kept: true },
		);
		const parent = await keptStackParent(stateDir, head(1), imagePath);
		assert.ok(parent !== undefined);
		chmodSync(parent, 0o400);
		const before = readFileSync(parent);
		writeAt(imagePath, 3 * KIB4, Buffer.alloc(KIB4, 0x92));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: imagePath, baseFile: parent, engine: "auto" });
		const advanced = await advanceKeptCopy({
			stateDir,
			imagePath,
			head: head(2),
			bdiffPath: layer,
			parent,
			basePath,
			baseRawSha256: sha256File(basePath),
		});
		if (process.getuid?.() === 0) return;
		assert.deepEqual(advanced, { kept: false });
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);
		assert.equal(before.byteLength, 16 * KIB4);
	});

	test("keeps no copy, and says so, when the disk hasn't room for one on top of what the image may still take", async () => {
		const { dir, stateDir, imagePath, basePath } = worktree(16);
		writeAt(imagePath, 0, Buffer.alloc(KIB4, 0x61));
		const full = join(dir, "full.bdiff");
		await blockdiffCreate({ bdiffOutput: full, targetFile: imagePath, baseFile: basePath, engine: "auto" });
		disk.freeBytes = 1024 * 1024;
		const advanced = await advanceKeptCopy({
			stateDir,
			imagePath,
			head: head(1),
			bdiffPath: full,
			basePath,
			baseRawSha256: sha256File(basePath),
		});
		assert.equal(advanced.kept, false);
		assert.ok(!advanced.kept && advanced.noRoom !== undefined);
		assert.equal(advanced.noRoom.copyBytes, 16 * KIB4);
		assert.equal(advanced.noRoom.freeBytes, 1024 * 1024);
		assert.equal(await keptStackParent(stateDir, head(1), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);
	});

	test("refuses a writable hard-linked or replaced kept copy without writing it or binding it", async () => {
		const { dir, stateDir, imagePath, basePath } = worktree(16);
		writeAt(imagePath, 0, Buffer.alloc(KIB4, 0xa1));
		const first = join(dir, "first.bdiff");
		await blockdiffCreate({ bdiffOutput: first, targetFile: imagePath, baseFile: basePath, engine: "auto" });
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(1),
				bdiffPath: first,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{ kept: true },
		);
		const parent = await keptStackParent(stateDir, head(1), imagePath);
		assert.ok(parent !== undefined);
		const parentId = await readKeptCopyIdentity(parent);
		assert.ok(parentId !== undefined);
		const parentBefore = readFileSync(parent);

		writeAt(imagePath, 4 * KIB4, Buffer.alloc(KIB4, 0xa2));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: imagePath, baseFile: parent, engine: "auto" });

		// Hard-linked copy (even while writable): refused before any write, external link untouched, nothing bound.
		const externalLink = join(dir, "external-hardlink.img");
		linkSync(parent, externalLink);
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(2),
				bdiffPath: layer,
				parent,
				parentIdentity: parentId,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{ kept: false },
		);
		assert.ok(readFileSync(externalLink).equals(parentBefore), "external hard link is byte-identical");
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);

		// Replaced file (same size, same pathname, different inode): refused before any write, nothing bound.
		const replacement = join(dir, "replacement.img");
		const replacedBytes = Buffer.alloc(parentBefore.byteLength, 0xbb);
		writeFileSync(replacement, replacedBytes);
		renameSync(replacement, parent);
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(2),
				bdiffPath: layer,
				parent,
				parentIdentity: parentId,
				basePath,
				baseRawSha256: sha256File(basePath),
			}),
			{ kept: false },
		);
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);
	});
});
