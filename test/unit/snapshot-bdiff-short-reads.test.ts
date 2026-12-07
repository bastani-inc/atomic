import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import {
	readBdiffHeader,
	readChainMarker,
	resolveWorktreeStateDir,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * A save reads its raw diff (`diff-*.bdiff`) after checking its size, and reads it again to rebuild a chunk the store
 * lost. Another process (or a disk fault) can shorten the file in between; here that happens on demand, at the point a
 * real one would: after the size check and before the read.
 */
const shrink = vi.hoisted(() => ({
	/** The tail of the path of a store object whose missing check arms `rebuildOpens`. */
	lostObject: undefined as string | undefined,
	/** Opens of a raw diff left before the one that finds it emptied: the rebuild reads its header first. */
	rebuildOpens: undefined as number | undefined,
	/** Files emptied down to a length right after their size is read through an open handle. */
	afterSizeCheck: new Map<string, number>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		stat: (async (...args: Parameters<typeof actual.stat>) => {
			try {
				return await actual.stat(...args);
			} catch (error) {
				if (shrink.lostObject !== undefined && String(args[0]).endsWith(shrink.lostObject)) {
					shrink.rebuildOpens = 1;
				}
				throw error;
			}
		}) as typeof actual.stat,
		open: (async (...args: Parameters<typeof actual.open>) => {
			const path = String(args[0]);
			if (shrink.rebuildOpens !== undefined && /diff-[^/\\]*\.bdiff$/u.test(path)) {
				if (shrink.rebuildOpens === 0) {
					shrink.rebuildOpens = undefined;
					await actual.truncate(path, 0);
				} else {
					shrink.rebuildOpens -= 1;
				}
			}
			const handle = await actual.open(...args);
			const length = shrink.afterSizeCheck.get(path);
			if (length !== undefined) {
				const statOf = handle.stat.bind(handle);
				handle.stat = (async (...statArgs: Parameters<typeof handle.stat>) => {
					const st = await statOf(...statArgs);
					shrink.afterSizeCheck.delete(path);
					await actual.truncate(path, length);
					return st;
				}) as typeof handle.stat;
			}
			return handle;
		}) as typeof actual.open,
	};
});

const tempDirs: string[] = [];

afterEach(() => {
	shrink.lostObject = undefined;
	shrink.rebuildOpens = undefined;
	shrink.afterSizeCheck.clear();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function sha256(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function writeBlock(path: string, offset: number, fill: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fill), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

/** Every object in the store by its key, with a digest of its bytes. */
function storeObjects(storeDir: string): Map<string, string> {
	const objects = new Map<string, string>();
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) walk(path);
			else objects.set(relative(storeDir, path).split(sep).join("/"), sha256(readFileSync(path)));
		}
	};
	walk(storeDir);
	return objects;
}

/** A file-backed host: the worktree's files live in the mount folder and its bytes in the image file. */
function fileBackedController(): SnapshotMountController {
	const mounted = new Set<string>();
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ mountPoint }: SnapshotMountContext) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.add(mountPoint);
		},
		async unmount({ mountPoint }: SnapshotMountContext) {
			mounted.delete(mountPoint);
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

describe("a chunk the store lost, rebuilt from a raw diff that shrank meanwhile", () => {
	test("fails the save as corrupt, publishes nothing and keeps the head", async () => {
		const root = tempDir("atomic-chunk-rebuild-");
		const agentDir = join(root, "agent");
		const storeDir = join(root, "store");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(storeDir, { recursive: true });
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: 16 * 1024 * 1024,
			chunkSizeBytes: 1024 * 1024,
			compression: "none" as const,
			mountController: fileBackedController(),
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: snapshots.imageSizeBytes,
			envHash: "sha256:chunk-rebuild-test",
			snapshots,
			agentDir,
			env: {},
		});
		const mountPoint = join(root, "wt");
		const init = await initSnapshotWorktree({
			cwd: mountPoint,
			baseId: prepared.base.baseId,
			chain: "rebuild",
			snapshots,
			agentDir,
			env: {},
		});
		const save = () =>
			saveSnapshot({ cwd: mountPoint, chain: "rebuild", reason: "manual", snapshots, agentDir, env: {} });
		// One changed block in the bucket at 2 MiB and one in the bucket at 5 MiB.
		writeFileSync(join(mountPoint, "kept.txt"), "kept\n");
		writeBlock(init.imagePath, 2 * 1024 * 1024, 0xc1);
		writeBlock(init.imagePath, 5 * 1024 * 1024, 0xc2);
		const first = await save();
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		if (!first.saved) throw new Error("unreachable");

		// The store loses the 2 MiB bucket's chunk; the next save, which changes only the 5 MiB bucket, rebuilds it. That
		// chunk holds the block written there: just the block, or on macOS APFS the larger unit the file system rewrote
		// around it, which the save's diff by block address stores whole.
		const lostBlock = Buffer.alloc(4096, 0xc1);
		const lostKey = [...storeObjects(storeDir).keys()].find(
			(key) => key.startsWith("data/") && readFileSync(join(storeDir, ...key.split("/"))).includes(lostBlock),
		);
		if (lostKey === undefined) throw new Error("the first save stored no chunk for the 2 MiB bucket");
		assert.ok(lostKey.startsWith("data/"), lostKey);
		unlinkSync(join(storeDir, ...lostKey.split("/")));
		shrink.lostObject = lostKey.split("/").join(sep);
		writeFileSync(join(mountPoint, "changed.txt"), "changed\n");
		writeBlock(init.imagePath, 5 * 1024 * 1024, 0xc3);
		const before = storeObjects(storeDir);

		const second = await save();

		assert.equal(second.saved, false, "a chunk rebuilt from a shortened diff was published");
		if (second.saved) throw new Error("unreachable");
		assert.equal((second.error as { code?: string }).code, "corrupt", second.error.message);
		assert.match(second.error.message, /Unexpected EOF reading bdiff range\./u);
		assert.equal(shrink.rebuildOpens, undefined, "the rebuild read the shortened diff");
		const after = storeObjects(storeDir);
		assert.deepEqual(
			[...after].filter(([key, digest]) => before.get(key) !== digest).map(([key]) => key),
			[],
			"the failed save wrote to the store",
		);
		const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, mountPoint);
		assert.equal((await readChainMarker(stateDir))?.generation, first.generation);
	});
});

/** A `BDIFFv1` file with one changed block at offset 0 of an 8 KiB target. */
function oneRangeBdiff(path: string): void {
	const header = Buffer.alloc(4096);
	header.write("BDIFFv1\0", 0, "ascii");
	header.writeBigUInt64LE(8192n, 8);
	header.writeBigUInt64LE(8192n, 16);
	header.writeBigUInt64LE(1n, 24);
	header.writeBigUInt64LE(0n, 32);
	header.writeBigUInt64LE(4096n, 40);
	writeFileSync(path, Buffer.concat([header, Buffer.alloc(4096, 0x5a)]));
}

describe("a bdiff that shrinks after its size was checked", () => {
	test("is reported truncated, whether its fixed header or its range table is cut", async () => {
		const dir = tempDir("atomic-bdiff-shrink-");
		const path = join(dir, "diff.bdiff");
		oneRangeBdiff(path);
		assert.deepEqual((await readBdiffHeader(path)).ranges, [{ offset: 0, length: 4096 }]);
		for (const length of [0, 32]) {
			oneRangeBdiff(path);
			shrink.afterSizeCheck.set(path, length);
			await assert.rejects(readBdiffHeader(path), (error: unknown) => {
				assert.ok(error instanceof SnapshotError, String(error));
				assert.equal(error.code, "corrupt", `cut to ${length} bytes`);
				assert.equal(error.message, `bdiff "${path}" is truncated.`, `cut to ${length} bytes`);
				return true;
			});
		}
	});
});
