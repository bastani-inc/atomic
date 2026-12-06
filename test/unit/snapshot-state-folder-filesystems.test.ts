import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	readChainMarker,
	readMountsIndex,
	readRestoreMarker,
	registerMountBinding,
	type WorktreeChainMarker,
	worktreeStateDir,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * Atomic trusts a snapshot state folder's permissions only on a local disk whose file system keeps the permissions it
 * checks: on a network share or a userspace file system the server or daemon decides who can rename or replace a
 * folder. On Linux the file system type each folder reports is replaced here to put a folder on one; macOS mounts a
 * FAT disk image; Windows uses a network share path.
 */

const fileSystemTypes = vi.hoisted(() => new Map<string, number>());
/** Folders whose next lstat reports them missing, as if another process had not created them yet. */
const missingOnce = vi.hoisted(() => new Set<string>());
/** What /proc/self/mountinfo reads as, when set, and a folder every path under which reports overlayfs. */
const mountInfo = vi.hoisted(() => ({
	text: undefined as string | undefined,
	overlayUnder: undefined as string | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: (async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
			if (missingOnce.delete(String(path))) {
				throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${String(path)}'`), {
					code: "ENOENT",
				});
			}
			return actual.lstat(path, options);
		}) as typeof actual.lstat,
		readFile: (async (
			path: Parameters<typeof actual.readFile>[0],
			options?: Parameters<typeof actual.readFile>[1],
		) => {
			if (String(path) === "/proc/self/mountinfo" && mountInfo.text !== undefined) return mountInfo.text;
			return actual.readFile(path, options);
		}) as typeof actual.readFile,
		statfs: async (path: Parameters<typeof actual.statfs>[0]) => {
			const real = await actual.statfs(path);
			const under = mountInfo.overlayUnder;
			const type =
				fileSystemTypes.get(String(path)) ??
				(under !== undefined && String(path).startsWith(`${under}/`) ? 0x794c7630 : undefined);
			return type === undefined ? real : { ...real, type };
		},
	};
});

const NFS = 0x6969;
const FUSE = 0x65735546;
const OVERLAYFS = 0x794c7630;
const SQUASHFS = 0x73717368;
const ZFS = 0x2fc12fc1;
const UNKNOWN = 0x12345678;
const ECRYPTFS = 0xf15f;
const WORKTREE_ID = "wt-0123456789abcdef01234567";

const roots: string[] = [];
const mounts: string[] = [];
afterEach(() => {
	fileSystemTypes.clear();
	missingOnce.clear();
	mountInfo.text = undefined;
	mountInfo.overlayUnder = undefined;
	for (const mount of mounts.splice(0)) execFileSync("hdiutil", ["detach", mount, "-force"], { stdio: "ignore" });
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
	const dir = mkdtempSync(join(tmpdir(), "snap-fs-"));
	roots.push(dir);
	return dir;
}

function marker(imageDir: string): WorktreeChainMarker {
	return {
		version: 2,
		worktreeId: WORKTREE_ID,
		chain: "c1",
		generation: 0,
		snapshotId: "",
		manifestSha256: "",
		baseId: "base-0123456789abcdef0123456789abcdef",
		baseRawSha256: "a".repeat(64),
		imagePath: join(imageDir, WORKTREE_ID, "worktree.img"),
		mountPoint: join(imageDir, "mnt"),
		imageFormat: "xfs-raw",
		imageBytes: 32 * 1024 * 1024,
		updatedAt: "2026-12-05T12:00:00.000Z",
	};
}

async function refusalFrom(work: Promise<unknown>, folder: string): Promise<string> {
	const error = await work.then(
		() => undefined,
		(caught: unknown) => caught,
	);
	assert.ok(error instanceof SnapshotError, String(error));
	assert.equal(error.code, "state-folder-not-private", error.message);
	assert.ok(error.message.includes(`"${folder}"`), error.message);
	assert.ok(
		error.message.includes(
			"Set snapshots.imageDir to a folder on a local disk; snapshot storage (file://, s3://, …) can still live on a network share.",
		),
		error.message,
	);
	return error.message;
}

describe.skipIf(process.platform !== "linux")("snapshot state folders on Linux file systems", () => {
	test("a state folder on an NFS file system is refused, naming the file system", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(stateDir, NFS);
		const message = await refusalFrom(readChainMarker(stateDir), stateDir);
		assert.match(message, /because it is on an NFS file system/u);
	});

	test("a folder above on a FUSE file system is refused before anything is created in it", async () => {
		const shared = join(tempRoot(), "shared");
		mkdirSync(shared, { mode: 0o700 });
		fileSystemTypes.set(shared, FUSE);
		const imageDir = join(shared, "images");
		const message = await refusalFrom(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			shared,
		);
		assert.match(message, /above it is on a FUSE file system/u);
		assert.deepEqual(readdirSync(shared), []);
	});

	test("a private state folder on overlayfs, as in a container, is accepted on its owner and permissions", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		for (const folder of [imageDir, stateDir, dirname(imageDir)]) fileSystemTypes.set(folder, OVERLAYFS);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		chmodSync(stateDir, 0o777);
		const message = await readChainMarker(stateDir).then(
			() => "",
			(caught: unknown) => (caught as Error).message,
		);
		assert.match(message, /other accounts can write it \(mode 0777\)/u);
	});

	test("a folder on eCryptfs is refused, naming eCryptfs", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(stateDir, ECRYPTFS);
		const message = await refusalFrom(readChainMarker(stateDir), stateDir);
		assert.match(message, /because it is on an eCryptfs file system/u);
	});

	/** An overlay mounted at `base/merged` from `base/lower` and `base/upper`, as /proc/self/mountinfo lists it. */
	function overlayAt(base: string, layers: { lower: string; upper: string }): string {
		const merged = join(base, "merged");
		mkdirSync(merged, { mode: 0o700 });
		mountInfo.text = [
			"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
			`61 22 0:52 / ${merged} rw,relatime shared:30 - overlay overlay rw,lowerdir=${layers.lower},upperdir=${layers.upper},workdir=${join(base, "work")}`,
			"",
		].join("\n");
		fileSystemTypes.set(merged, OVERLAYFS);
		return merged;
	}

	async function refusalNaming(work: Promise<unknown>, text: string): Promise<void> {
		const error = await work.then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError && error.code === "state-folder-not-private", String(error));
		assert.ok(error.message.includes(text), error.message);
	}

	test("a state folder whose counterpart in a lower layer anyone can add to (sticky 1777) is refused", async () => {
		const base = tempRoot();
		for (const layer of ["lower", "upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		mkdirSync(join(base, "lower", "images"));
		chmodSync(join(base, "lower", "images"), 0o1777);
		mkdirSync(join(base, "upper", "images"), { mode: 0o700 });
		const merged = overlayAt(base, { lower: join(base, "lower"), upper: join(base, "upper") });
		const imageDir = join(merged, "images");
		mkdirSync(imageDir, { mode: 0o700 });
		fileSystemTypes.set(imageDir, OVERLAYFS);
		await refusalNaming(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			`other accounts can add entries to the overlay layer folder "${join(base, "lower", "images")}" behind it (mode 1777)`,
		);
	});

	test("a state folder missing from a lower layer whose folder above it anyone can add to is refused", async () => {
		const base = tempRoot();
		for (const layer of ["lower", "upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		mkdirSync(join(base, "lower", "tmp"));
		chmodSync(join(base, "lower", "tmp"), 0o1777);
		mkdirSync(join(base, "upper", "tmp", "images"), { recursive: true, mode: 0o700 });
		const merged = overlayAt(base, { lower: join(base, "lower"), upper: join(base, "upper") });
		mkdirSync(join(merged, "tmp"));
		chmodSync(join(merged, "tmp"), 0o1777);
		fileSystemTypes.set(join(merged, "tmp"), OVERLAYFS);
		const imageDir = join(merged, "tmp", "images");
		fileSystemTypes.set(imageDir, OVERLAYFS);
		await refusalNaming(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			`other accounts can add entries to the overlay layer folder "${join(base, "lower", "tmp")}" behind it (mode 1777)`,
		);
	});

	test("a layer folder whose name holds a colon is checked under its full name", async () => {
		const base = tempRoot();
		for (const layer of ["lo:w", "upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		chmodSync(join(base, "lo:w"), 0o777);
		const merged = overlayAt(base, { lower: `${join(base, "lo")}\\134:w`, upper: join(base, "upper") });
		const imageDir = join(merged, "images");
		await refusalNaming(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			`the overlay layer folder "${join(base, "lo:w")}" behind it`,
		);
	});

	test("a layer named by a relative path, as Docker passes long layer lists, isn't looked up from Atomic's folder", async () => {
		const base = tempRoot();
		for (const layer of ["upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		mkdirSync(join(base, "l"));
		chmodSync(join(base, "l"), 0o777);
		const merged = overlayAt(base, { lower: "l", upper: join(base, "upper") });
		const imageDir = join(merged, "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		for (const folder of [imageDir, stateDir]) fileSystemTypes.set(folder, OVERLAYFS);
		const cwd = process.cwd();
		process.chdir(base);
		try {
			await writeChainMarker(stateDir, marker(imageDir));
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		} finally {
			process.chdir(cwd);
		}
	});

	test("a live system, whose root is an overlay of a read-only image and layers inside it, is accepted", async () => {
		const base = tempRoot();
		const imageDir = join(base, "images");
		// The image folder's real path, as the overlay at "/" would hold it, inside each layer.
		const inside = realpathSync(base);
		const rootfs = join(base, "run", "live", "rootfs");
		const rw = join(base, "run", "live", "overlay", "rw");
		mkdirSync(join(rootfs, dirname(inside)), { recursive: true, mode: 0o700 });
		chmodSync(join(rootfs, dirname(inside)), 0o1777);
		fileSystemTypes.set(join(rootfs, dirname(inside)), SQUASHFS);
		mkdirSync(rw, { recursive: true, mode: 0o700 });
		mountInfo.text = [
			`20 1 0:30 / / rw,relatime shared:1 - overlay overlay rw,lowerdir=${rootfs},upperdir=${rw},workdir=${join(base, "run", "live", "overlay", "work")}`,
			"",
		].join("\n");
		// Everything here sits on the overlay at "/", the layer folders included, as on a runner whose "/" is an overlay.
		fileSystemTypes.set("/", OVERLAYFS);
		fileSystemTypes.set(base, OVERLAYFS);
		mountInfo.overlayUnder = base;
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test("on a host, an overlay whose layer folder other accounts can write is refused, naming that folder", async () => {
		const base = tempRoot();
		for (const layer of ["lower", "upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		chmodSync(join(base, "lower"), 0o777);
		const merged = overlayAt(base, { lower: join(base, "lower"), upper: join(base, "upper") });
		const imageDir = join(merged, "images");
		const error = await writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError && error.code === "state-folder-not-private", String(error));
		assert.ok(
			error.message.includes(
				`other accounts can write the overlay layer folder "${join(base, "lower")}" behind it (mode 0777)`,
			),
			error.message,
		);
		assert.deepEqual(readdirSync(merged), []);
	});

	test("on a host, a layer named through a link is checked where the link leads", async () => {
		const base = tempRoot();
		for (const layer of ["real-lower", "upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		chmodSync(join(base, "real-lower"), 0o777);
		symlinkSync(join(base, "real-lower"), join(base, "lower"));
		const merged = overlayAt(base, { lower: join(base, "lower"), upper: join(base, "upper") });
		const imageDir = join(merged, "images");
		await refusalNaming(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			`other accounts can write the folder "${join(base, "real-lower")}" on the way to an overlay layer behind it (mode 0777)`,
		);
		assert.deepEqual(readdirSync(merged), []);
	});

	test("every folder a layer path passes through its links is checked, also one only a link's target reaches", async () => {
		const base = tempRoot();
		for (const layer of ["real-lower", "upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		// l1 -> hop, then hop/b/l2 -> real-lower: hop is on neither the path as written nor its real path.
		mkdirSync(join(base, "hop", "b"), { recursive: true, mode: 0o700 });
		chmodSync(join(base, "hop"), 0o777);
		symlinkSync(join(base, "real-lower"), join(base, "hop", "b", "l2"));
		symlinkSync(join(base, "hop"), join(base, "l1"));
		const merged = overlayAt(base, { lower: join(base, "l1", "b", "l2"), upper: join(base, "upper") });
		const imageDir = join(merged, "images");
		await refusalNaming(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			`other accounts can write the folder "${join(base, "hop")}" on the way to an overlay layer behind it (mode 0777)`,
		);
	});

	test("the no-added-entries rule for a state folder's layer folder carries into a nested overlay", async () => {
		const base = tempRoot();
		for (const layer of ["upper", "work", "x"]) mkdirSync(join(base, layer), { mode: 0o700 });
		// The merged image folder's lower layer, base/n/l, sits on another overlay at base/n made from base/x, where
		// anyone can add entries to the folder behind the image folder (sticky 1777).
		mkdirSync(join(base, "n", "l", "images"), { recursive: true, mode: 0o700 });
		mkdirSync(join(base, "x", "l", "images"), { recursive: true, mode: 0o700 });
		chmodSync(join(base, "x", "l", "images"), 0o1777);
		const merged = overlayAt(base, { lower: join(base, "n", "l"), upper: join(base, "upper") });
		mountInfo.text = `${mountInfo.text}62 22 0:53 / ${join(base, "n")} rw - overlay overlay rw,lowerdir=${join(base, "x")},upperdir=${join(base, "u2")},workdir=${join(base, "w2")}\n`;
		mountInfo.overlayUnder = join(base, "n");
		const imageDir = join(merged, "images");
		mkdirSync(imageDir, { mode: 0o700 });
		fileSystemTypes.set(imageDir, OVERLAYFS);
		await refusalNaming(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			`other accounts can add entries to the overlay layer folder "${join(base, "x", "l", "images")}" behind it (mode 1777)`,
		);
	});

	test("on a host, an overlay whose layer folders are private is accepted", async () => {
		const base = tempRoot();
		for (const layer of ["lower", "upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		const merged = overlayAt(base, { lower: join(base, "lower"), upper: join(base, "upper") });
		const imageDir = join(merged, "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		for (const folder of [imageDir, stateDir]) fileSystemTypes.set(folder, OVERLAYFS);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test("an overlay whose layers aren't visible here, as in a container, is accepted on its own permissions", async () => {
		const base = tempRoot();
		const merged = overlayAt(base, {
			lower: "/var/lib/atomic-test-not-here/l/ABC:/var/lib/atomic-test-not-here/l/DEF",
			upper: "/var/lib/atomic-test-not-here/upper",
		});
		const imageDir = join(merged, "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		for (const folder of [imageDir, stateDir]) fileSystemTypes.set(folder, OVERLAYFS);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test("a file system Atomic doesn't know to be a local disk is refused, giving its type", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(imageDir, UNKNOWN);
		const message = await refusalFrom(readChainMarker(stateDir), imageDir);
		assert.match(message, /type 0x12345678/u);
	});

	test("ZFS, whose Linux builds keep only POSIX access control lists, is accepted", async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(imageDir, ZFS);
		fileSystemTypes.set(stateDir, ZFS);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});
});

test.skipIf(process.platform !== "darwin")(
	"on macOS, a folder above on a file system without the permissions Atomic checks (FAT) is refused before anything is created",
	async () => {
		const root = tempRoot();
		const image = join(root, "fat.dmg");
		execFileSync("hdiutil", ["create", "-size", "32m", "-fs", "MS-DOS", "-volname", "ATOMICFAT", image], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		const mount = join(root, "mnt");
		mkdirSync(mount);
		execFileSync("hdiutil", ["attach", "-nobrowse", "-mountpoint", mount, image], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		mounts.push(mount);
		const imageDir = join(mount, "images");
		const message = await refusalFrom(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			mount,
		);
		assert.match(message, /above it is on a file system that doesn't keep the permissions Atomic checks \(msdos\)/u);
		assert.ok(!readdirSync(mount).includes("images"), "a folder was created on the refused file system");
	},
);

test.skipIf(process.platform !== "darwin")(
	"on macOS, a state folder on a volume mounted to ignore ownership is refused before anything is created",
	async () => {
		const root = tempRoot();
		const image = join(root, "owners-off.dmg");
		execFileSync("hdiutil", ["create", "-size", "32m", "-fs", "APFS", "-volname", "ATOMICOWNERS", image], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		const mount = join(root, "mnt");
		mkdirSync(mount);
		// Finder's "Ignore ownership on this volume": every file reads as owned by whoever looks.
		execFileSync("hdiutil", ["attach", "-nobrowse", "-owners", "off", "-mountpoint", mount, image], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		mounts.push(mount);
		const imageDir = join(mount, "images");
		const message = await refusalFrom(
			writeChainMarker(worktreeStateDir(imageDir, WORKTREE_ID), marker(imageDir)),
			mount,
		);
		assert.match(message, /above it is on a volume that ignores ownership/u);
		assert.ok(!readdirSync(mount).includes("images"), "a folder was created on the refused volume");
	},
);

test.skipIf(process.platform !== "win32")(
	"on Windows, a state folder on a network share is refused before Atomic opens anything there",
	async () => {
		const imageDir = "\\\\atomic-test.invalid\\share\\images";
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		const message = await refusalFrom(writeChainMarker(stateDir, marker(imageDir)), stateDir);
		assert.match(message, /because it is on a network share/u);
		assert.match(await refusalFrom(readChainMarker(stateDir), imageDir), /because it is on a network share/u);
	},
);

test.skipIf(process.platform === "win32")(
	"a marker in a state folder that appears after Atomic found it missing is not read",
	async () => {
		const imageDir = join(tempRoot(), "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		await registerMountBinding(imageDir, join(imageDir, "mnt"), WORKTREE_ID);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		missingOnce.add(stateDir);
		assert.equal(await readChainMarker(stateDir), undefined);
		missingOnce.add(stateDir);
		assert.equal(await readRestoreMarker(stateDir), undefined);
		assert.notDeepEqual(await readMountsIndex(imageDir), {});
		missingOnce.add(imageDir);
		assert.deepEqual(await readMountsIndex(imageDir), {});
	},
);
