import assert from "node:assert/strict";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	realpathSync,
	rmSync,
	statfsSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { volumeMountFolder } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	fetchSnapshotBase,
	isSnapshotError,
	platformImageFormat,
	publishSnapshotBaseFromDescriptor,
	type SnapshotMountController,
	toSnapshotError,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	loadMemoryImageKeys,
	newMemorySnapshotId,
	removeMemoryFolder,
	restoreMemoryImage,
	saveMemoryImage,
} from "../../packages/coding-agent/src/core/snapshots/memory-image.js";
import { checkSnapshotMounting } from "../../packages/coding-agent/src/core/snapshots/mount-check.js";
import { makeMemoryFilesFolder, memoryFilesRoot, removeMemoryFilesFolders } from "../helpers/memory-files-folder.js";
import { createSnapshotSandbox, IMAGE_BYTES, removeSnapshotSandboxes } from "../helpers/snapshot-image-fixtures.js";

/**
 * Distinct 64-bit IDs in the range Windows NTFS/ReFS volumes report (~1.75e17), differing only in bits below 2^53 so
 * IEEE-754 `Number` rounds both to the same value while `{ bigint: true }` keeps them distinct.
 */
const COLLIDING_BASE = 175_000_000_000_000_000n;
const ID_A = COLLIDING_BASE + 1n;
const ID_B = COLLIDING_BASE + 2n;

type StatOverride = { readonly dev?: bigint; readonly ino?: bigint; readonly uid?: bigint };
type OverrideResolver = (path: string) => StatOverride | undefined;

const hooks = vi.hoisted(() => ({
	statOverride: undefined as OverrideResolver | undefined,
	lstatOverride: undefined as OverrideResolver | undefined,
	openStatOverride: undefined as OverrideResolver | undefined,
}));

function patchStats<T extends object>(st: T, override: StatOverride | undefined, options: unknown): T {
	if (override === undefined) return st;
	const asBigInt = (options as { readonly bigint?: boolean } | undefined)?.bigint === true;
	const value = (n: bigint): bigint | number => (asBigInt ? n : Number(n));
	return Object.assign(Object.create(Object.getPrototypeOf(st) as object) as T, st, {
		...(override.dev !== undefined ? { dev: value(override.dev) } : {}),
		...(override.ino !== undefined ? { ino: value(override.ino) } : {}),
		...(override.uid !== undefined ? { uid: value(override.uid) } : {}),
	});
}

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...real,
		stat: (async (path: Parameters<typeof real.stat>[0], options?: Parameters<typeof real.stat>[1]) => {
			const st = await real.stat(path, options as never);
			return patchStats(st, hooks.statOverride?.(String(path)), options);
		}) as typeof real.stat,
		lstat: (async (path: Parameters<typeof real.lstat>[0], options?: Parameters<typeof real.lstat>[1]) => {
			const st = await real.lstat(path, options as never);
			return patchStats(st, hooks.lstatOverride?.(String(path)), options);
		}) as typeof real.lstat,
		open: (async (path: Parameters<typeof real.open>[0], flags?: number | string, mode?: number | string) => {
			const handle = await real.open(path, flags, mode);
			const resolver = hooks.openStatOverride;
			const target = String(path);
			if (resolver === undefined) return handle;
			const realStat = handle.stat.bind(handle);
			return Object.assign(handle, {
				stat: async (options?: unknown) => patchStats(await realStat(options as never), resolver(target), options),
			});
		}) as typeof real.open,
	};
});

const tempRoots: string[] = [];
const openFds: number[] = [];
const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	hooks.statOverride = undefined;
	hooks.lstatOverride = undefined;
	hooks.openStatOverride = undefined;
	for (const fd of openFds.splice(0)) closeSync(fd);
	while (stores.length > 0) await stores.pop()!.close();
	while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true });
	removeSnapshotSandboxes();
	removeMemoryFilesFolders();
});

function makeRoot(prefix: string): string {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	tempRoots.push(root);
	return root;
}

function fetchPlacesUnderTmpdir(): boolean {
	if (process.platform !== "linux") return false;
	const placeable = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]);
	for (let folder = realpathSync(tmpdir()); ; folder = dirname(folder)) {
		if (!placeable.has(statfsSync(folder).type)) return false;
		if (dirname(folder) === folder) return true;
	}
}
const canPlaceFetchedBase = fetchPlacesUnderTmpdir();

describe("64-bit bigint file and device identity checks", () => {
	test("precondition: ID_A and ID_B collide as JS numbers but differ as bigints", () => {
		assert.notEqual(ID_A, ID_B);
		assert.equal(Number(ID_A), Number(ID_B));
	});

	test("volumeMountFolder stops at a mount whose 64-bit device ID differs only in bits below 2^53", async () => {
		const root = makeRoot("atomic-vol-bigint-");
		const mount = join(root, "mount");
		const sub = join(mount, "sub");
		mkdirSync(sub, { recursive: true });

		const resolvedMount = resolve(mount);
		const resolvedSub = resolve(sub);
		hooks.statOverride = (p) => {
			const r = resolve(p);
			if (r === resolvedSub || r === resolvedMount) return { dev: ID_B };
			return { dev: ID_A };
		};

		assert.equal(await volumeMountFolder(sub), resolvedMount);

		// When mount and root share the exact same 64-bit device ID, the walk continues to root.
		const resolvedRoot = resolve(root);
		hooks.statOverride = (p) => {
			const r = resolve(p);
			if (r === resolvedSub || r === resolvedMount || r === resolvedRoot) return { dev: ID_B };
			return { dev: ID_A };
		};
		assert.equal(await volumeMountFolder(sub), resolvedRoot);
	});

	test("checkSnapshotMounting treats a mount folder whose 64-bit device ID differs only below 2^53 as still mounted", async () => {
		const root = makeRoot("atomic-mnt-bigint-");
		const dir = join(root, "images");
		mkdirSync(dir);

		const controller: SnapshotMountController = {
			async createImage({ imagePath }) {
				writeFileSync(imagePath, "image");
			},
			async mount() {},
			async unmount() {},
			async isMounted() {
				return false;
			},
			async attachedDevices() {
				return [];
			},
		};

		// Mount folder (`.../mnt`) has ID_B, its holder folder has ID_A (colliding as numbers).
		hooks.statOverride = (p) => ({ dev: basename(p) === "mnt" ? ID_B : ID_A });

		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false, result.message);
		assert.equal(result.code, "io");
		assert.match(result.message, /is still mounted at/u);
		const kept = readdirSync(dir).filter((name) => name.startsWith(".atomic-mount-check-"));
		assert.equal(kept.length, 1, "staging folder stays untouched while mount point is on another device");

		// When mount folder and holder report the exact same 64-bit device ID, the check succeeds cleanly.
		const dirSame = join(root, "images-same");
		mkdirSync(dirSame);
		hooks.statOverride = () => ({ dev: ID_A });
		const ok = await checkSnapshotMounting({ imageDir: dirSame, mountController: controller });
		assert.equal(ok.ok, true, ok.message);
		assert.deepEqual(readdirSync(dirSame), []);
	});

	test.skipIf(!canPlaceFetchedBase)(
		"fetchSnapshotBase refuses when output is replaced by a file whose 64-bit inode or device differs only below 2^53",
		async () => {
			const sandbox = createSnapshotSandbox();
			const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
			stores.push(store);
			const rawBase = join(sandbox.root, "raw-base.img");
			writeFileSync(rawBase, Buffer.alloc(IMAGE_BYTES, 0x5a));
			const fd = openSync(rawBase, "r");
			openFds.push(fd);
			const published = await publishSnapshotBaseFromDescriptor(store, {
				fd,
				format: platformImageFormat(),
				repoUrl: "https://example.invalid/repo.git",
				head: "a".repeat(40),
				tempDir: join(sandbox.root, "temp"),
				compression: "zstd",
			});
			const base = published.base;
			const fetchBase = (output: string) =>
				fetchSnapshotBase({
					snapshots: {
						on: true,
						storage: sandbox.storeUrl,
						baseCacheDir: sandbox.baseCacheDir,
						imageDir: sandbox.imageDir,
						cacheDir: join(sandbox.root, "cache"),
					},
					env: {},
					expected: { baseId: base.baseId, rawSha256: base.rawSha256 },
					output,
				});

			// 1. Fresh placement (`writeVerifiedReadOnlyCopy` -> `assertStillNames`): colliding 64-bit inode.
			const outPlace = join(realpathSync(sandbox.root), "out-place", "base.img");
			hooks.openStatOverride = (p) => (p.includes(".atomic-base-fetch-") ? { dev: ID_A, ino: ID_A } : undefined);
			hooks.lstatOverride = (p) => (p === outPlace ? { dev: ID_A, ino: ID_B } : undefined);
			await assert.rejects(
				() => fetchBase(outPlace),
				(error: unknown) =>
					isSnapshotError(error) &&
					error.code === "path-collision" &&
					/was replaced while base/u.test(error.message),
			);

			// 2. Existing read-only base (`holdsExactReadOnlyBase` -> `assertStillNames`): colliding 64-bit inode & device.
			const outReuse = join(realpathSync(sandbox.root), "out-reuse", "base.img");
			hooks.openStatOverride = (p) =>
				p.includes(".atomic-base-fetch-") || p === outReuse ? { dev: ID_A, ino: ID_A } : undefined;
			hooks.lstatOverride = (p) => (p === outReuse ? { dev: ID_A, ino: ID_A } : undefined);
			const placed = await fetchBase(outReuse);
			assert.equal(placed.alreadyPresent, false);

			// Same 64-bit IDs on reuse succeeds (including root-owned 0n).
			const reused = await fetchBase(outReuse);
			assert.equal(reused.alreadyPresent, true);
			hooks.openStatOverride = (p) => (p === outReuse ? { dev: ID_A, ino: ID_A, uid: 0n } : undefined);
			const reusedRoot = await fetchBase(outReuse);
			assert.equal(reusedRoot.alreadyPresent, true);
			hooks.openStatOverride = (p) =>
				p.includes(".atomic-base-fetch-") || p === outReuse ? { dev: ID_A, ino: ID_A } : undefined;

			// Colliding 64-bit inode on post-check lstat refuses.
			hooks.lstatOverride = (p) => (p === outReuse ? { dev: ID_A, ino: ID_B } : undefined);
			await assert.rejects(
				() => fetchBase(outReuse),
				(error: unknown) =>
					isSnapshotError(error) &&
					error.code === "path-collision" &&
					/was replaced while base/u.test(error.message),
			);

			// Colliding 64-bit device on post-check lstat refuses.
			hooks.lstatOverride = (p) => (p === outReuse ? { dev: ID_B, ino: ID_A } : undefined);
			await assert.rejects(
				() => fetchBase(outReuse),
				(error: unknown) =>
					isSnapshotError(error) &&
					error.code === "path-collision" &&
					/was replaced while base/u.test(error.message),
			);
		},
	);

	test.skipIf(memoryFilesRoot === undefined)(
		"restoreMemoryImage refuses a folder swapped with a colliding 64-bit inode, and keeps exact IDs",
		async () => {
			const sandbox = createSnapshotSandbox();
			const srcDir = makeMemoryFilesFolder("atomic-mem-bigint-");
			chmodSync(srcDir, 0o700);
			const filePath = join(srcDir, "state.json");
			writeFileSync(filePath, JSON.stringify({ ok: true }), { mode: 0o600 });
			const fd = openSync(filePath, "r");
			openFds.push(fd);

			const store = await openSnapshotObjectStore({
				url: pathToFileURL(sandbox.storeDir).toString(),
				cacheMaxBytes: 0,
			});
			stores.push(store);
			const keyPath = join(sandbox.root, "memory.key");
			writeFileSync(keyPath, Buffer.alloc(32, 0x42).toString("hex"), { mode: 0o600 });
			const keys = await loadMemoryImageKeys(keyPath, { env: {} });
			const snapshotId = newMemorySnapshotId();
			const binding = {
				chain: "mem-bigint",
				generation: 1,
				diskSnapshotId: "snap-0123456789abcdef0123456789abcdef",
			};
			const tempDir = join(sandbox.root, "temp");
			mkdirSync(tempDir);
			await saveMemoryImage({
				store,
				files: [{ name: "state.json", fd, bytes: statSync(filePath).size }],
				keys,
				snapshotId,
				binding,
				tempDir,
			});

			// Swapped folder with colliding 64-bit inode at end of restoreMemoryImage must refuse and not rmdir it.
			const intoSwapped = join(realpathSync(sandbox.root), "mem-swapped");
			hooks.openStatOverride = (p) => (p === intoSwapped ? { dev: ID_A, ino: ID_A } : undefined);
			hooks.lstatOverride = (p) => (p === intoSwapped ? { dev: ID_A, ino: ID_B } : undefined);
			const err = await restoreMemoryImage({ store, into: intoSwapped, keys, snapshotId, binding }).then(
				() => undefined,
				(e: unknown) => toSnapshotError(e),
			);
			assert.equal(err?.code, "io");
			assert.match(err?.message ?? "", /was replaced while the restore wrote it/u);
			assert.equal(existsSync(intoSwapped), true, "the replacement folder must not be removed");

			// Positive case: identical 64-bit IDs succeed and removeMemoryFolder cleans it up.
			const intoExact = join(realpathSync(sandbox.root), "mem-exact");
			hooks.openStatOverride = (p) => (p === intoExact ? { dev: ID_A, ino: ID_A } : undefined);
			hooks.lstatOverride = (p) => (p === intoExact ? { dev: ID_A, ino: ID_A } : undefined);
			const restored = await restoreMemoryImage({ store, into: intoExact, keys, snapshotId, binding });
			assert.equal(restored.folder.dev, ID_A);
			assert.equal(restored.folder.ino, ID_A);
			await removeMemoryFolder(restored.folder);
			assert.equal(existsSync(intoExact), false);
		},
	);

	test.skipIf(process.platform !== "linux")(
		"removeMemoryFolder leaves a swapped folder and its files untouched when 64-bit IDs differ only below 2^53",
		async () => {
			const root = makeRoot("atomic-rmmem-bigint-");

			// 1. Swapped before `open` / `dir.stat`: colliding 64-bit inode must NOT unlink files or rmdir folder.
			const dirA = join(root, "swapped-before-open");
			mkdirSync(dirA);
			const sentinel = join(dirA, "keep.txt");
			writeFileSync(sentinel, "precious");
			hooks.openStatOverride = (p) => (p === dirA ? { dev: ID_A, ino: ID_B } : undefined);
			hooks.lstatOverride = (p) => (p === dirA ? { dev: ID_A, ino: ID_B } : undefined);
			await removeMemoryFolder({ path: dirA, dev: ID_A, ino: ID_A, names: ["keep.txt"] });
			assert.equal(existsSync(sentinel), true, "files in a swapped folder must not be unlinked");
			assert.equal(existsSync(dirA), true, "a swapped folder must not be removed");

			// 2. Swapped between `dir.stat` and `removeEmptiedFolder`'s `lstat`: colliding 64-bit inode must NOT rmdir.
			const dirB = join(root, "swapped-before-rmdir");
			mkdirSync(dirB);
			hooks.openStatOverride = (p) => (p === dirB ? { dev: ID_A, ino: ID_A } : undefined);
			hooks.lstatOverride = (p) => (p === dirB ? { dev: ID_A, ino: ID_B } : undefined);
			await removeMemoryFolder({ path: dirB, dev: ID_A, ino: ID_A, names: [] });
			assert.equal(
				existsSync(dirB),
				true,
				"removeEmptiedFolder must not remove a folder with a colliding 64-bit inode",
			);

			// 3. Colliding 64-bit device ID on `removeEmptiedFolder` must NOT rmdir either.
			hooks.lstatOverride = (p) => (p === dirB ? { dev: ID_B, ino: ID_A } : undefined);
			await removeMemoryFolder({ path: dirB, dev: ID_A, ino: ID_A, names: [] });
			assert.equal(
				existsSync(dirB),
				true,
				"removeEmptiedFolder must not remove a folder with a colliding 64-bit device",
			);

			// 4. Exact matching 64-bit `(dev, ino)` removes both the files and the folder.
			const dirC = join(root, "exact-match");
			mkdirSync(dirC);
			writeFileSync(join(dirC, "state.json"), "{}");
			hooks.openStatOverride = (p) => (p === dirC ? { dev: ID_A, ino: ID_A } : undefined);
			hooks.lstatOverride = (p) => (p === dirC ? { dev: ID_A, ino: ID_A } : undefined);
			await removeMemoryFolder({ path: dirC, dev: ID_A, ino: ID_A, names: ["state.json"] });
			assert.equal(existsSync(dirC), false);
		},
	);
});
