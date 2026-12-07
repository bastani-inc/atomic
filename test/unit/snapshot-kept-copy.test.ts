import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	constants as fsConstants,
	linkSync,
	lstatSync,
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
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { loadImageManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	advanceKeptCopy,
	type CheckpointHead,
	keptLowerLayersCheckedAt,
	keptStackParent,
} from "../../packages/coding-agent/src/core/snapshots/checkpoint-clone.js";
import {
	initSnapshotWorktree,
	resolveWorktreeStateDir,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { MAX_STACK_LAYERS_WRITTEN } from "../../packages/coding-agent/src/core/snapshots/types.js";
import { spawnSyncCollect } from "../helpers/runtime.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const KIB4 = 4096;

/** When a test's saves found the layers under them stored. */
const CHECKED_AT = "2026-12-07T10:00:00.000Z";

/** Free space the disk under a state folder reports, when a test sets it. */
const disk = vi.hoisted(() => ({ freeBytes: undefined as number | undefined }));

/**
 * What a process killed at any moment would leave, checked at every step that changes it: `onOpen` before a file is
 * opened, `onRename` before a file is renamed into place.
 */
const watch = vi.hoisted(() => ({
	onOpen: undefined as ((path: string, flags: unknown) => void) | undefined,
	onRename: undefined as ((from: string, to: string) => void) | undefined,
	onBlockdiffCreate: undefined as
		| ((opts: { readonly baseFile?: string; readonly baseFd?: number }) => void)
		| undefined,
	/** When true, strip usedBaseFd from blockdiffCreate results to simulate an older native binary. */
	stripUsedBaseFd: false,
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

vi.mock("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/native-blockdiff.js")>();
	return {
		...actual,
		loadNativeBlockdiff: () => {
			const native = actual.loadNativeBlockdiff();
			return {
				...native,
				blockdiffCreate: async (opts: Parameters<typeof native.blockdiffCreate>[0]) => {
					const res = await native.blockdiffCreate(opts);
					watch.onBlockdiffCreate?.({ baseFile: opts.baseFile, baseFd: opts.baseFd });
					if (watch.stripUsedBaseFd) {
						const { usedBaseFd: _omitted, ...legacy } = res;
						return legacy;
					}
					return res;
				},
			};
		},
	};
});

const tempDirs: string[] = [];
const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	disk.freeBytes = undefined;
	watch.onOpen = undefined;
	watch.onRename = undefined;
	watch.onBlockdiffCreate = undefined;
	watch.stripUsedBaseFd = false;
	watch.failUnlink = undefined;
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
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
				lowerLayersCheckedAt: CHECKED_AT,
			});
			assert.deepEqual(advanced, { kept: true });
			assert.equal(
				(await keptLowerLayersCheckedAt(stateDir, head(generation), imagePath))?.toISOString(),
				CHECKED_AT,
				`generation ${generation}: the next save knows when the layers under it were last found`,
			);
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
				lowerLayersCheckedAt: CHECKED_AT,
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
				lowerLayersCheckedAt: CHECKED_AT,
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
				lowerLayersCheckedAt: CHECKED_AT,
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
				lowerLayersCheckedAt: CHECKED_AT,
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
				lowerLayersCheckedAt: CHECKED_AT,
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
				lowerLayersCheckedAt: CHECKED_AT,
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
				lowerLayersCheckedAt: CHECKED_AT,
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
				lowerLayersCheckedAt: CHECKED_AT,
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
				lowerLayersCheckedAt: CHECKED_AT,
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
			lowerLayersCheckedAt: CHECKED_AT,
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
			lowerLayersCheckedAt: CHECKED_AT,
		});
		assert.equal(advanced.kept, false);
		assert.ok(!advanced.kept && advanced.noRoom !== undefined);
		assert.equal(advanced.noRoom.copyBytes, 16 * KIB4);
		assert.equal(advanced.noRoom.freeBytes, 1024 * 1024);
		assert.equal(await keptStackParent(stateDir, head(1), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);
	});

	test("refuses a writable hard-linked, replaced, or out-of-folder kept copy without writing it or binding it", async (context) => {
		const { dir, stateDir, imagePath, basePath } = worktree(16);
		writeAt(imagePath, 0, Buffer.alloc(KIB4, 0x41));
		const full = join(dir, "full.bdiff");
		await blockdiffCreate({ bdiffOutput: full, targetFile: imagePath, baseFile: basePath, engine: "auto" });
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(1),
				bdiffPath: full,
				basePath,
				baseRawSha256: sha256File(basePath),
				lowerLayersCheckedAt: CHECKED_AT,
			}),
			{ kept: true },
		);
		const parent = await keptStackParent(stateDir, head(1), imagePath);
		assert.ok(parent !== undefined);
		const parentBefore = readFileSync(parent);
		writeAt(imagePath, 2 * KIB4, Buffer.alloc(KIB4, 0x42));
		const layer = join(dir, "layer.bdiff");
		await blockdiffCreate({ bdiffOutput: layer, targetFile: imagePath, baseFile: parent, engine: "auto" });

		// 1. Writable hard-linked kept copy: refused before writing, leaving both links untouched and nothing bound.
		const alias = join(dir, "external-hardlink.img");
		try {
			linkSync(parent, alias);
		} catch {
			context.skip("this account can't make hard links here");
		}
		const hardlinkResult = await advanceKeptCopy({
			stateDir,
			imagePath,
			head: head(2),
			bdiffPath: layer,
			parent,
			basePath,
			baseRawSha256: sha256File(basePath),
			lowerLayersCheckedAt: CHECKED_AT,
		});
		assert.deepEqual(hardlinkResult, { kept: false });
		assert.ok(readFileSync(alias).equals(parentBefore), "hard-linked external file was never modified");
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);

		// 2. Parent path outside stateDir: refused without touching the outside file.
		const outside = join(dir, "checkpoint-outside.img");
		writeFileSync(outside, parentBefore);
		const outsideResult = await advanceKeptCopy({
			stateDir,
			imagePath,
			head: head(2),
			bdiffPath: layer,
			parent: outside,
			basePath,
			baseRawSha256: sha256File(basePath),
			lowerLayersCheckedAt: CHECKED_AT,
		});
		assert.deepEqual(outsideResult, { kept: false });
		assert.ok(readFileSync(outside).equals(parentBefore), "out-of-folder file was never modified");
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);

		// 3. Re-establish clean kept copy, then replace it with a same-size file after capturing identity.
		assert.deepEqual(
			await advanceKeptCopy({
				stateDir,
				imagePath,
				head: head(1),
				bdiffPath: full,
				basePath,
				baseRawSha256: sha256File(basePath),
				lowerLayersCheckedAt: CHECKED_AT,
			}),
			{ kept: true },
		);
		const parent2 = await keptStackParent(stateDir, head(1), imagePath);
		assert.ok(parent2 !== undefined);
		const parent2Stat = lstatSync(parent2, { bigint: true });
		const swappedBytes = Buffer.alloc(parentBefore.byteLength, 0x5a);
		const swapTmp = join(dir, "swap.img");
		writeFileSync(swapTmp, swappedBytes);
		renameSync(swapTmp, parent2);
		const swapResult = await advanceKeptCopy({
			stateDir,
			imagePath,
			head: head(2),
			bdiffPath: layer,
			parent: parent2,
			parentIdentity: {
				dev: parent2Stat.dev,
				ino: parent2Stat.ino,
				size: parent2Stat.size,
				mtimeNs: parent2Stat.mtimeNs,
				ctimeNs: parent2Stat.ctimeNs,
			},
			basePath,
			baseRawSha256: sha256File(basePath),
			lowerLayersCheckedAt: CHECKED_AT,
		});
		assert.deepEqual(swapResult, { kept: false });
		assert.equal(await keptStackParent(stateDir, head(2), imagePath), undefined);
		assert.deepEqual(keptFiles(stateDir), []);
	});

	// H-640: stacked saves are off in 0.11.0 (MAX_STACK_LAYERS_WRITTEN = 1).
	test.skipIf(process.platform === "win32" || MAX_STACK_LAYERS_WRITTEN < 2)(
		"saveSnapshot falls back to a full diff without stacking when the kept parent changes mid-save",
		async () => {
			const sandbox = createSnapshotSandbox("atomic-parent-mid-save-");
			const mock = createMockMount();
			const prepared = await prepareTestBase(sandbox, mock.controller);
			const { mountController: _, ...builtIn } = snapshotSettings(sandbox, mock.controller);
			const common = { agentDir: sandbox.agentDir, env: {} };
			const cwd = sandbox.mount("a");
			const init = await initSnapshotWorktree({
				cwd,
				baseId: prepared.base.baseId,
				chain: "mid-save",
				snapshots: snapshotSettings(sandbox, mock.controller),
				...common,
			});
			await mock.controller.unmount({
				imagePath: init.imagePath,
				mountPoint: cwd,
				format: prepared.base.imageFormat,
			});
			const { stateDir } = await resolveWorktreeStateDir(builtIn.imageDir, cwd);

			// Save 1 establishes the kept copy bound to generation 1.
			writeImageBlock(init.imagePath, 40 * BLOCK, 0xa1, 3 * BLOCK);
			const first = await saveSnapshot({
				cwd,
				chain: "mid-save",
				imagePath: init.imagePath,
				snapshots: builtIn,
				...common,
			});
			if (!first.saved) throw first.error;
			const keptBefore = readdirSync(stateDir).filter(
				(name) => name.startsWith("checkpoint-") && name.endsWith(".img"),
			);
			assert.equal(keptBefore.length, 1);
			const parentPath = join(stateDir, keptBefore[0]!);

			// Save 2: while blockdiffCreate diffs against the verified open parent FD (with baseFile omitted),
			// atomically swap the kept parent pathname with a same-size file.
			writeImageBlock(init.imagePath, 100 * BLOCK, 0xa2);
			let swapped = false;
			let sawBaseFd = false;
			watch.onBlockdiffCreate = (opts) => {
				if (!swapped && typeof opts.baseFd === "number") {
					assert.equal(opts.baseFile, undefined, "stacked diff omits baseFile when passing baseFd");
					sawBaseFd = true;
					swapped = true;
					const replacement = join(sandbox.root, "parent-swapped.img");
					writeFileSync(replacement, Buffer.alloc(readFileSync(parentPath).byteLength, 0xee));
					renameSync(replacement, parentPath);
				}
			};
			const second = await saveSnapshot({
				cwd,
				chain: "mid-save",
				imagePath: init.imagePath,
				snapshots: builtIn,
				...common,
			});
			if (!second.saved) throw second.error;
			assert.equal(sawBaseFd, true, "stacked save passed baseFd for the opened kept parent");
			assert.equal(swapped, true, "hook observed save diffing against the kept parent");

			const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
			stores.push(store);
			const manifest = await loadImageManifest(store, second.snapshotId);
			assert.equal(
				manifest.version,
				3,
				"a kept parent replaced mid-diff must not be stacked; save falls back to a full v3 diff against base",
			);

			// Save 3: replace the bound kept copy with a different regular single-link file of the exact same size
			// BEFORE saveSnapshot starts — binding.parentStamp must reject it and fall back to a full v3 diff against base.
			const keptAfterSecond = readdirSync(stateDir).filter(
				(name) => name.startsWith("checkpoint-") && name.endsWith(".img"),
			);
			assert.equal(keptAfterSecond.length, 1);
			const preSwapParent = join(stateDir, keptAfterSecond[0]!);
			const preSwapTmp = join(sandbox.root, "pre-save-swapped-parent.img");
			writeFileSync(preSwapTmp, Buffer.alloc(readFileSync(preSwapParent).byteLength, 0xdd));
			renameSync(preSwapTmp, preSwapParent);

			writeImageBlock(init.imagePath, 120 * BLOCK, 0xa3);
			let diffedWithBaseFd = false;
			watch.onBlockdiffCreate = (opts) => {
				if (typeof opts.baseFd === "number") diffedWithBaseFd = true;
			};
			const third = await saveSnapshot({
				cwd,
				chain: "mid-save",
				imagePath: init.imagePath,
				snapshots: builtIn,
				...common,
			});
			if (!third.saved) throw third.error;
			assert.equal(
				diffedWithBaseFd,
				false,
				"a kept copy replaced before save starts must fail binding.parentStamp before diffing",
			);
			const manifest3 = await loadImageManifest(store, third.snapshotId);
			assert.equal(manifest3.version, 3, "pre-save swapped kept copy falls back to a full v3 diff against base");

			// Save 4: simulate an older native binary that does not confirm usedBaseFd: stacking is refused and falls
			// back to a full v3 diff against the base.
			writeImageBlock(init.imagePath, 140 * BLOCK, 0xa4);
			watch.onBlockdiffCreate = undefined;
			watch.stripUsedBaseFd = true;
			const fourth = await saveSnapshot({
				cwd,
				chain: "mid-save",
				imagePath: init.imagePath,
				snapshots: builtIn,
				...common,
			});
			watch.stripUsedBaseFd = false;
			if (!fourth.saved) throw fourth.error;
			const manifest4 = await loadImageManifest(store, fourth.snapshotId);
			assert.equal(
				manifest4.version,
				3,
				"an older native binary that omits usedBaseFd must not stack; save falls back to a full v3 diff",
			);
		},
	);
});
