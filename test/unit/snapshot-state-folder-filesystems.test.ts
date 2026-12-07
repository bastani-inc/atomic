import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	chownSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	readChainMarker,
	readMountsIndex,
	readRestoreMarker,
	registerMountBinding,
	type WorktreeChainMarker,
	worktreeStateDir,
	writeChainMarker,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { assertPrivateStateFolder } from "../../packages/coding-agent/src/core/snapshots/private-state.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";
import { hasCommand, localGroups } from "../helpers/local-groups.js";

/**
 * Atomic trusts a snapshot state folder's permissions only on a local disk whose file system keeps the permissions it
 * checks: on a network share or a userspace file system the server or daemon decides who can rename or replace a
 * folder. On Linux the file system type each folder reports is replaced here to put a folder on one; macOS mounts a
 * FAT disk image; Windows uses a network share path.
 */

const fileSystemTypes = vi.hoisted(() => new Map<string, number>());
/** Folders whose next lstat reports them missing, as if another process had not created them yet. */
const missingOnce = vi.hoisted(() => new Set<string>());
/**
 * What the next realpath of a path gives instead of its real path, as if another process changed a folder on the way
 * meanwhile: another path, or an error code it fails with.
 */
const realpathOnce = vi.hoisted(() => new Map<string, { readonly path: string } | { readonly code: string }>());
/** What the next readlink of a link gives instead of its target, as if another process changed the link meanwhile. */
const readlinkOnce = vi.hoisted(() => new Map<string, string>());
/** What /proc/self/mountinfo reads as, when set, and a folder every path under which reports overlayfs. */
const mountInfo = vi.hoisted(() => ({
	text: undefined as string | undefined,
	overlayUnder: undefined as string | undefined,
	failPasswdOnce: false,
}));
const lstatOverrides = vi.hoisted(
	() => new Map<string, { readonly uid?: number; readonly gid?: number; readonly mode?: number }>(),
);
const statfsErrorOnce = vi.hoisted(() => new Map<string, string>());
const mkdirOnce = vi.hoisted(
	() => new Map<string, { readonly mode?: number; readonly code: string; readonly vanishAfter?: boolean }>(),
);

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: (async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
			const key = String(path);
			if (missingOnce.delete(key)) {
				throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${key}'`), {
					code: "ENOENT",
				});
			}
			const st = await actual.lstat(path, options);
			const override = lstatOverrides.get(key);
			if (override === undefined) return st;
			return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
				...(override.uid !== undefined ? { uid: override.uid } : {}),
				...(override.gid !== undefined ? { gid: override.gid } : {}),
				...(override.mode !== undefined ? { mode: (Number(st.mode) & ~0o7777) | override.mode } : {}),
			});
		}) as typeof actual.lstat,
		mkdir: (async (path: Parameters<typeof actual.mkdir>[0], options?: Parameters<typeof actual.mkdir>[1]) => {
			const key = String(path);
			const once = mkdirOnce.get(key);
			if (once !== undefined) {
				mkdirOnce.delete(key);
				if (once.mode !== undefined) {
					mkdirSync(key);
					chmodSync(key, once.mode);
				}
				if (once.vanishAfter) {
					missingOnce.add(key);
				}
				if (once.code !== "OK") {
					throw Object.assign(new Error(`${once.code}: mkdir '${key}'`), { code: once.code });
				}
				return actual.mkdir(path, options);
			}
			return actual.mkdir(path, options);
		}) as typeof actual.mkdir,
		readlink: (async (
			path: Parameters<typeof actual.readlink>[0],
			options?: Parameters<typeof actual.readlink>[1],
		) => {
			const once = readlinkOnce.get(String(path));
			if (once !== undefined) {
				readlinkOnce.delete(String(path));
				return once;
			}
			return actual.readlink(path, options);
		}) as typeof actual.readlink,
		realpath: (async (
			path: Parameters<typeof actual.realpath>[0],
			options?: Parameters<typeof actual.realpath>[1],
		) => {
			const once = realpathOnce.get(String(path));
			if (once !== undefined) {
				realpathOnce.delete(String(path));
				if ("path" in once) return once.path;
				throw Object.assign(new Error(`${once.code}: realpath '${String(path)}'`), { code: once.code });
			}
			return actual.realpath(path, options);
		}) as typeof actual.realpath,
		readFile: (async (
			path: Parameters<typeof actual.readFile>[0],
			options?: Parameters<typeof actual.readFile>[1],
		) => {
			if (String(path) === "/proc/self/mountinfo" && mountInfo.text !== undefined) return mountInfo.text;
			if (String(path) === "/etc/passwd" && mountInfo.failPasswdOnce) {
				mountInfo.failPasswdOnce = false;
				throw Object.assign(new Error("EACCES: permission denied, open '/etc/passwd'"), { code: "EACCES" });
			}
			return actual.readFile(path, options);
		}) as typeof actual.readFile,
		statfs: async (path: Parameters<typeof actual.statfs>[0]) => {
			const key = String(path);
			const errCode = statfsErrorOnce.get(key);
			if (errCode !== undefined) {
				statfsErrorOnce.delete(key);
				throw Object.assign(new Error(`${errCode}: statfs '${key}'`), { code: errCode });
			}
			const real = await actual.statfs(path);
			const under = mountInfo.overlayUnder;
			const type =
				fileSystemTypes.get(key) ?? (under !== undefined && key.startsWith(`${under}/`) ? 0x794c7630 : undefined);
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
	realpathOnce.clear();
	readlinkOnce.clear();
	lstatOverrides.clear();
	statfsErrorOnce.clear();
	mkdirOnce.clear();
	mountInfo.text = undefined;
	mountInfo.overlayUnder = undefined;
	mountInfo.failPasswdOnce = false;
	for (const mount of mounts.splice(0)) execFileSync("hdiutil", ["detach", mount, "-force"], { stdio: "ignore" });
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRoot(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "snap-fs-")));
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

	test("a private counterpart inside a sticky 1777 ancestor folder of an overlay layer is accepted", async () => {
		const base = tempRoot();
		for (const layer of ["lower", "upper", "work"]) mkdirSync(join(base, layer), { mode: 0o700 });
		mkdirSync(join(base, "lower", "tmp"));
		chmodSync(join(base, "lower", "tmp"), 0o1777);
		mkdirSync(join(base, "lower", "tmp", "images"), { mode: 0o700 });
		mkdirSync(join(base, "upper", "tmp", "images"), { recursive: true, mode: 0o700 });
		const merged = overlayAt(base, { lower: join(base, "lower"), upper: join(base, "upper") });
		mkdirSync(join(merged, "tmp"));
		chmodSync(join(merged, "tmp"), 0o1777);
		fileSystemTypes.set(join(merged, "tmp"), OVERLAYFS);
		const imageDir = join(merged, "tmp", "images");
		mkdirSync(imageDir, { mode: 0o700 });
		fileSystemTypes.set(imageDir, OVERLAYFS);
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		fileSystemTypes.set(stateDir, OVERLAYFS);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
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

	test("a folder on a ZFS build that keeps an NFSv4 access control list is refused, under either name the list has", async () => {
		// What extended attributes a folder carries comes from Atomic's native module; only ZFS and NFS can hold these two.
		const natives = createRequire(import.meta.url)("@bastani/atomic-natives") as {
			hasExtendedAttribute: (path: string, name: string) => Promise<boolean>;
		};
		const original = natives.hasExtendedAttribute;
		try {
			for (const attribute of ["system.nfs4_acl", "system.nfs4_acl_xdr"]) {
				const imageDir = join(tempRoot(), "images");
				const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
				await writeChainMarker(stateDir, marker(imageDir));
				fileSystemTypes.set(stateDir, ZFS);
				natives.hasExtendedAttribute = async (path, name) =>
					(path === stateDir && name === attribute) || original(path, name);
				const message = await refusalFrom(readChainMarker(stateDir), stateDir);
				assert.match(message, /because it has an NFSv4 access control list, which its permissions don't describe/u);
			}
		} finally {
			natives.hasExtendedAttribute = original;
		}
	});

	test("a ZFS folder is refused with a reinstall message when the native extended-attribute check is missing", async () => {
		const natives = createRequire(import.meta.url)("@bastani/atomic-natives") as {
			hasExtendedAttribute?: (path: string, name: string) => Promise<boolean>;
		};
		const original = natives.hasExtendedAttribute;
		try {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			fileSystemTypes.set(stateDir, ZFS);
			natives.hasExtendedAttribute = undefined;
			const message = await refusalFrom(readChainMarker(stateDir), stateDir);
			assert.ok(
				message.includes(
					"because it can't be checked (Error: this build of Atomic can't read extended attributes; reinstall Atomic)",
				),
				message,
			);
		} finally {
			natives.hasExtendedAttribute = original;
		}
	});
});

const groupsHere = localGroups();
const linuxAcls = groupsHere.privateGid !== undefined && hasCommand("setfacl");

/**
 * On a host, whoever can write the folders of an overlay's layers can change what the overlay shows, whatever the
 * merged view's owner and mode say. A folder on an overlay is reported here by its file system type, and the overlays
 * by what /proc/self/mountinfo lists; the layer folders are real folders whose permissions each test sets.
 */
describe.skipIf(process.platform !== "linux")("the layer folders behind a state folder on an overlay", () => {
	const ADD_ENTRIES_FIX = ", or choose a snapshot folder under your home folder (set snapshots.imageDir).";

	/** Private folders `names` under `base`. */
	function privateFolders(base: string, ...names: string[]): string[] {
		return names.map((name) => {
			const folder = join(base, name);
			mkdirSync(folder, { recursive: true, mode: 0o700 });
			return folder;
		});
	}

	/**
	 * Mountinfo listing an ext4 root and then `mounts`, in that order. Each is an overlay with `options` unless it names
	 * another `type`; an overlay reports overlayfs at its mount point.
	 */
	function mountOverlays(...mounts: { at: string; options: string; type?: string }[]): void {
		mountInfo.text = [
			"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
			...mounts.map(
				({ at, options, type }, index) =>
					`${61 + index} 22 0:${52 + index} / ${at} rw,relatime shared:${30 + index} - ${type ?? "overlay"} ${type === undefined ? "overlay" : "/dev/sdb1"} ${["rw", options].filter((option) => option !== "").join(",")}`,
			),
			"",
		].join("\n");
		for (const { at, type } of mounts) if (type === undefined) fileSystemTypes.set(at, OVERLAYFS);
	}

	/** An overlay at `base/merged` with a lower, an upper and a work folder, all private. */
	function plainOverlay(base: string): { lower: string; upper: string; work: string; merged: string } {
		const [lower, upper, work, merged] = privateFolders(base, "lower", "upper", "work", "merged") as [
			string,
			string,
			string,
			string,
		];
		mountOverlays({ at: merged, options: `lowerdir=${lower},upperdir=${upper},workdir=${work}` });
		return { lower, upper, work, merged };
	}

	/** A state folder under `imageDir` with a marker in it, written first and then reported as being on the overlay. */
	async function stateOnOverlay(imageDir: string): Promise<string> {
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		for (const folder of [imageDir, stateDir]) fileSystemTypes.set(folder, OVERLAYFS);
		return stateDir;
	}

	async function refusal(work: Promise<unknown>): Promise<SnapshotError> {
		const error = await work.then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError && error.code === "state-folder-not-private", String(error));
		return error;
	}

	/** A folder `mode` allows, made under `parent`. */
	function folderWithMode(parent: string, name: string, mode: number): string {
		const folder = join(parent, name);
		mkdirSync(folder, { recursive: true });
		chmodSync(folder, mode);
		return folder;
	}

	test("a counterpart in the upper layer that other accounts can add to is refused, and the command given fixes it", async () => {
		const base = realpathSync(tempRoot());
		const { upper, merged } = plainOverlay(base);
		const imageDir = join(merged, "images");
		const stateDir = await stateOnOverlay(imageDir);
		const upperImages = folderWithMode(upper, "images", 0o777);
		const error = await refusal(readChainMarker(stateDir));
		assert.equal(
			error.message,
			`Atomic won't use the snapshot state folder "${imageDir}" because other accounts can add entries to the overlay layer folder "${upperImages}" behind it (mode 0777), so another account could change which disk image a save reads or a restore replaces. Fix it with: chmod go-w '${upperImages}', or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
		);
		assert.equal(error.retryable, false);
		execFileSync("/bin/sh", ["-c", /Fix it with: (.*), or choose/u.exec(error.message)![1]!]);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test("layers given as lowerdir+ and datadir+, as newer kernels list them, are checked like the others", async () => {
		for (const open of ["first", "second", "data"]) {
			const base = realpathSync(tempRoot());
			const [first, second, data, upper, work, merged] = privateFolders(
				base,
				"first",
				"second",
				"data",
				"upper",
				"work",
				"merged",
			) as [string, string, string, string, string, string];
			mountOverlays({
				at: merged,
				options: `lowerdir+=${first},lowerdir+=${second},datadir+=${data},upperdir=${upper},workdir=${work}`,
			});
			const stateDir = await stateOnOverlay(join(merged, "images"));
			const openImages = folderWithMode(join(base, open), "images", 0o777);
			const { message } = await refusal(readChainMarker(stateDir));
			assert.ok(
				message.includes(
					`other accounts can add entries to the overlay layer folder "${openImages}" behind it (mode 0777)`,
				),
				message,
			);
		}
	});

	test("the overlay's work folder and its other options are not taken for layers", async () => {
		const base = realpathSync(tempRoot());
		const [lower, upper, work, merged] = privateFolders(base, "lower", "upper", "work", "merged") as [
			string,
			string,
			string,
			string,
		];
		mountOverlays({
			at: merged,
			options: `lowerdir=${lower},upperdir=${upper},workdir=${work},index=off,redirect_dir=on`,
		});
		const stateDir = await stateOnOverlay(join(merged, "images"));
		folderWithMode(work, "images", 0o777);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test("only the overlay holding the state folder is checked, not one mounted beside it at a longer path", async () => {
		const base = realpathSync(tempRoot());
		const [lower, upper, work, merged, besideLower, besideUpper, besideWork, beside] = privateFolders(
			base,
			"lower",
			"upper",
			"work",
			"merged",
			"beside-lower",
			"beside-upper",
			"beside-work",
			"merged-beside",
		) as [string, string, string, string, string, string, string, string];
		mountOverlays(
			{ at: merged, options: `lowerdir=${lower},upperdir=${upper},workdir=${work}` },
			{ at: beside, options: `lowerdir=${besideLower},upperdir=${besideUpper},workdir=${besideWork}` },
		);
		const stateDir = await stateOnOverlay(join(merged, "images"));
		const openImages = folderWithMode(lower, "images", 0o777);
		const { message } = await refusal(readChainMarker(stateDir));
		assert.ok(message.includes(`the overlay layer folder "${openImages}" behind it`), message);
	});

	test("of overlays mounted one inside another, the innermost one holding the state folder is checked, in either listed order", async () => {
		for (const innerFirst of [true, false]) {
			const base = realpathSync(tempRoot());
			const [outerLower, outerUpper, outerWork, innerLower, innerUpper, innerWork] = privateFolders(
				base,
				"outer-lower",
				"outer-upper",
				"outer-work",
				"inner-lower",
				"inner-upper",
				"inner-work",
			) as [string, string, string, string, string, string];
			const [outer, inner] = privateFolders(base, "outer", join("outer", "inner")) as [string, string];
			const outerMount = {
				at: outer,
				options: `lowerdir=${outerLower},upperdir=${outerUpper},workdir=${outerWork}`,
			};
			const innerMount = {
				at: inner,
				options: `lowerdir=${innerLower},upperdir=${innerUpper},workdir=${innerWork}`,
			};
			mountOverlays(...(innerFirst ? [innerMount, outerMount] : [outerMount, innerMount]));
			const stateDir = await stateOnOverlay(join(inner, "images"));
			const openImages = folderWithMode(innerLower, "images", 0o777);
			const { message } = await refusal(readChainMarker(stateDir));
			assert.ok(message.includes(`the overlay layer folder "${openImages}" behind it`), `${innerFirst}: ${message}`);
		}
	});

	test("an overlay mounted over a folder that already held another mount is checked by its own layers", async () => {
		const base = realpathSync(tempRoot());
		const [lower, upper, work, merged] = privateFolders(base, "lower", "upper", "work", "merged") as [
			string,
			string,
			string,
			string,
		];
		const imageDir = join(merged, "images");
		// The disk mounted at merged/images first is out of sight once the overlay is mounted at merged, but is still listed.
		mountOverlays(
			{ at: imageDir, type: "ext4", options: "" },
			{ at: merged, options: `lowerdir=${lower},upperdir=${upper},workdir=${work}` },
		);
		const stateDir = await stateOnOverlay(imageDir);
		const openImages = folderWithMode(lower, "images", 0o777);
		const { message } = await refusal(readChainMarker(stateDir));
		assert.ok(message.includes(`the overlay layer folder "${openImages}" behind it`), message);
	});

	test("of two overlays mounted on the same folder, only the one mounted last, which hides the other, is checked", async () => {
		const base = realpathSync(tempRoot());
		const [hiddenLower, shownLower, upper, work, merged] = privateFolders(
			base,
			"hidden-lower",
			"shown-lower",
			"upper",
			"work",
			"merged",
		) as [string, string, string, string, string];
		mountOverlays(
			{ at: merged, options: `lowerdir=${hiddenLower},upperdir=${upper},workdir=${work}` },
			{ at: merged, options: `lowerdir=${shownLower},upperdir=${upper},workdir=${work}` },
		);
		const stateDir = await stateOnOverlay(join(merged, "images"));
		folderWithMode(hiddenLower, "images", 0o777);
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test("on a live system whose root is an overlay, a writable layer other accounts can add to is refused", async () => {
		const base = realpathSync(tempRoot());
		const imageDir = join(base, "images");
		const rootfs = join(base, "run", "live", "rootfs");
		const rw = join(base, "run", "live", "overlay", "rw");
		mkdirSync(rootfs, { recursive: true, mode: 0o700 });
		mkdirSync(rw, { recursive: true, mode: 0o700 });
		mountInfo.text = [
			`20 1 0:30 / / rw,relatime shared:1 - overlay overlay rw,lowerdir=${rootfs},upperdir=${rw},workdir=${join(base, "run", "live", "overlay", "work")}`,
			"",
		].join("\n");
		fileSystemTypes.set("/", OVERLAYFS);
		fileSystemTypes.set(base, OVERLAYFS);
		mountInfo.overlayUnder = base;
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		chmodSync(rw, 0o777);
		const { message } = await refusal(readChainMarker(stateDir));
		assert.ok(
			message.includes(`other accounts can add entries to the overlay layer folder "${rw}" behind it (mode 0777)`),
			message,
		);
	});

	test("layers on overlays nested more than eight deep are refused as too deep to check", async () => {
		const base = realpathSync(tempRoot());
		const mounts = privateFolders(base, "m1", "m2", "m3", "m4", "m5", "m6", "m7", "m8", "m9");
		const [lastLayer] = privateFolders(base, "last-layer");
		// Each overlay's layer is the next overlay's mount point; the ninth's is a plain folder.
		mountOverlays(...mounts.map((at, index) => ({ at, options: `lowerdir=${mounts[index + 1] ?? lastLayer}` })));
		const imageDir = join(mounts[0]!, "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		const ninth = mounts[8]!;
		const error = await refusal(writeChainMarker(stateDir, marker(imageDir)));
		assert.equal(
			error.message,
			`Atomic won't use the snapshot state folder "${stateDir}" because Atomic couldn't check who can change the folder "${ninth}" above it (ELOOP), so another account could change which disk image a save reads or a restore replaces. Check that you can open "${ninth}", or choose a snapshot folder under your home folder (set snapshots.imageDir).`,
		);
		assert.deepEqual(readdirSync(mounts[0]!), []);
	});

	test("a layer that names a file rather than a folder is skipped", async () => {
		const base = realpathSync(tempRoot());
		const [upper, work, merged] = privateFolders(base, "upper", "work", "merged") as [string, string, string];
		const file = join(base, "layer-file");
		writeFileSync(file, "");
		mountOverlays({ at: merged, options: `lowerdir=${file},upperdir=${upper},workdir=${work}` });
		const stateDir = await stateOnOverlay(join(merged, "images"));
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test("a layer folder that isn't here is skipped, even inside a folder other accounts can write", async () => {
		const base = realpathSync(tempRoot());
		const [upper, work, merged] = privateFolders(base, "upper", "work", "merged") as [string, string, string];
		const open = folderWithMode(base, "open", 0o777);
		mountOverlays({ at: merged, options: `lowerdir=${join(open, "gone")},upperdir=${upper},workdir=${work}` });
		const stateDir = await stateOnOverlay(join(merged, "images"));
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
	});

	test("a folder above the state folder that a lower layer lacks is refused when the layer folder that would hold it lets others add names, even a sticky one", async () => {
		const base = realpathSync(tempRoot());
		const { lower, upper, merged } = plainOverlay(base);
		const [tmp] = privateFolders(merged, "tmp") as [string];
		privateFolders(upper, "tmp");
		fileSystemTypes.set(tmp, OVERLAYFS);
		// The image folder is on another disk mounted inside the overlay, so only the folders above it are on the overlay.
		const imageDir = join(tmp, "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		chmodSync(lower, 0o1777);
		const { message } = await refusal(readChainMarker(stateDir));
		assert.ok(
			message.startsWith(
				`Atomic won't use the snapshot state folder "${imageDir}" because other accounts can add entries to the overlay layer folder "${lower}" behind it (mode 1777)`,
			),
			message,
		);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a layer folder Atomic can't look into is refused with the reason",
		async () => {
			const base = realpathSync(tempRoot());
			const { lower, merged } = plainOverlay(base);
			const [locked] = privateFolders(lower, "locked") as [string];
			const [mergedLocked] = privateFolders(merged, "locked") as [string];
			fileSystemTypes.set(mergedLocked, OVERLAYFS);
			const stateDir = await stateOnOverlay(join(mergedLocked, "images"));
			chmodSync(locked, 0o000);
			try {
				const { message } = await refusal(readChainMarker(stateDir));
				assert.ok(
					message.includes(
						`because Atomic couldn't check who can change the folder "${join(locked, "images")}" above it (EACCES)`,
					),
					message,
				);
			} finally {
				chmodSync(locked, 0o700);
			}
		},
	);

	test("a state folder whose counterpart in a layer is on a network file system is refused", async () => {
		const base = realpathSync(tempRoot());
		const { lower, merged } = plainOverlay(base);
		const stateDir = await stateOnOverlay(join(merged, "images"));
		const [counterpart] = privateFolders(lower, relative(merged, stateDir)) as [string];
		fileSystemTypes.set(counterpart, NFS);
		const { message } = await refusal(readChainMarker(stateDir));
		assert.ok(
			message.startsWith(
				`Atomic won't use the snapshot state folder "${stateDir}" because the overlay layer folder "${counterpart}" behind it is on an NFS file system, where the permissions Atomic can see don't decide who can change it`,
			),
			message,
		);
	});

	test("a layer inside a folder other accounts can write is refused, naming that folder, before anything is created", async () => {
		const base = realpathSync(tempRoot());
		const open = folderWithMode(base, "open", 0o777);
		const [lower, upper, work, merged] = privateFolders(base, join("open", "lower"), "upper", "work", "merged") as [
			string,
			string,
			string,
			string,
		];
		mountOverlays({ at: merged, options: `lowerdir=${lower},upperdir=${upper},workdir=${work}` });
		const imageDir = join(merged, "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		const error = await refusal(writeChainMarker(stateDir, marker(imageDir)));
		assert.equal(
			error.message,
			`Atomic won't use the snapshot state folder "${stateDir}" because other accounts can write the overlay layer folder "${open}" behind it (mode 0777), so they could rename or replace it, so another account could change which disk image a save reads or a restore replaces. Fix it with: chmod go-w '${open}'${ADD_ENTRIES_FIX}`,
		);
		assert.deepEqual(readdirSync(merged), []);
	});

	test.skipIf(groupsHere.sharedGid === undefined)(
		"a sticky layer folder that a group shared with other accounts can write is refused, since they can add names to it",
		async () => {
			const base = realpathSync(tempRoot());
			const { lower, merged } = plainOverlay(base);
			const stateDir = await stateOnOverlay(join(merged, "images"));
			const [counterpart] = privateFolders(lower, "images") as [string];
			chownSync(counterpart, process.getuid!(), groupsHere.sharedGid!);
			chmodSync(counterpart, 0o1770);
			const { message } = await refusal(readChainMarker(stateDir));
			assert.ok(
				message.includes(
					`the other members of its group can add entries to the overlay layer folder "${counterpart}" behind it, which is group-writable (mode 1770;`,
				),
				message,
			);
		},
	);

	test.skipIf(groupsHere.privateGid === undefined)(
		"a sticky layer folder only the user's own private group can write is refused too, as a shell with umask 002 makes it",
		async () => {
			const base = realpathSync(tempRoot());
			const { lower, merged } = plainOverlay(base);
			const stateDir = await stateOnOverlay(join(merged, "images"));
			const [counterpart] = privateFolders(lower, "images") as [string];
			chownSync(counterpart, process.getuid!(), groupsHere.privateGid!);
			chmodSync(counterpart, 0o1770);
			const { message } = await refusal(readChainMarker(stateDir));
			assert.ok(
				message.includes(
					`the other members of its group can add entries to the overlay layer folder "${counterpart}" behind it, which is group-writable (mode 1770;`,
				),
				message,
			);
			assert.ok(message.includes(`Fix it with: chmod g-w '${counterpart}'`), message);
		},
	);

	test.skipIf(!linuxAcls)(
		"a sticky layer folder the user's private group can write is refused when its access control list names other accounts",
		async () => {
			const base = realpathSync(tempRoot());
			const { lower, merged } = plainOverlay(base);
			const stateDir = await stateOnOverlay(join(merged, "images"));
			const [counterpart] = privateFolders(lower, "images") as [string];
			chownSync(counterpart, process.getuid!(), groupsHere.privateGid!);
			chmodSync(counterpart, 0o1770);
			execFileSync("setfacl", ["-m", "u:65534:rwx", counterpart]);
			const { message } = await refusal(readChainMarker(stateDir));
			// A folder its group can write is refused whatever its access control list says.
			assert.ok(
				message.includes(
					`the other members of its group can add entries to the overlay layer folder "${counterpart}" behind it, which is group-writable (mode 1770;`,
				),
				message,
			);
		},
	);

	test.skipIf(!linuxAcls)(
		"a layer folder its group can't write is accepted, whatever reading its access control list grants",
		async () => {
			const base = realpathSync(tempRoot());
			const { lower, merged } = plainOverlay(base);
			const stateDir = await stateOnOverlay(join(merged, "images"));
			const [counterpart] = privateFolders(lower, "images") as [string];
			chownSync(counterpart, process.getuid!(), groupsHere.privateGid!);
			chmodSync(counterpart, 0o750);
			execFileSync("setfacl", ["-m", "u:65534:rx", counterpart]);
			assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		},
	);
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
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain: "c1",
			snapshotId: "snap-1",
			generation: 1,
			startedAt: "2026-12-05T12:00:00.000Z",
		});
		assert.equal((await readChainMarker(stateDir))?.chain, "c1");
		assert.equal((await readRestoreMarker(stateDir))?.snapshotId, "snap-1");
		missingOnce.add(stateDir);
		assert.equal(await readChainMarker(stateDir), undefined);
		missingOnce.add(stateDir);
		assert.equal(await readRestoreMarker(stateDir), undefined);
		assert.notDeepEqual(await readMountsIndex(imageDir), {});
		missingOnce.add(imageDir);
		assert.deepEqual(await readMountsIndex(imageDir), {});
	},
);

/** Folders on the way to a state folder that another process changes while Atomic checks them, which it refuses. */
describe.skipIf(process.platform === "win32")("folders on the way that change while Atomic checks them", () => {
	/** A state folder with a marker, reached through the link `base/a` to `base/t`. */
	async function stateThroughLink(base: string): Promise<string> {
		mkdirSync(join(base, "t"), { mode: 0o700 });
		symlinkSync("t", join(base, "a"));
		const imageDir = join(base, "a", "images");
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		await writeChainMarker(stateDir, marker(imageDir));
		return stateDir;
	}

	async function refusalMessage(work: Promise<unknown>): Promise<string> {
		const error = await work.then(
			() => undefined,
			(caught: unknown) => caught,
		);
		assert.ok(error instanceof SnapshotError && error.code === "state-folder-not-private", String(error));
		return error.message;
	}

	test("a folder on a link's real path that is gone when Atomic looks at it is refused, naming it", async () => {
		const base = realpathSync(tempRoot());
		const stateDir = await stateThroughLink(base);
		missingOnce.add(join(base, "t"));
		const message = await refusalMessage(readChainMarker(stateDir));
		assert.ok(
			message.includes(`Atomic couldn't check who can change the folder "${join(base, "t")}" above it (ENOENT)`),
			message,
		);
	});

	test("a link whose target can no longer be resolved is refused with the error's code", async () => {
		const base = realpathSync(tempRoot());
		const stateDir = await stateThroughLink(base);
		realpathOnce.set(join(base, "t"), { code: "EACCES" });
		const message = await refusalMessage(readChainMarker(stateDir));
		assert.ok(
			message.includes(
				`Atomic couldn't check who can change the folder "${join(base, "a")}" above it (EACCES), so another account`,
			),
			message,
		);
	});

	// The 40 links each resolve on their own only where the system follows 40 links in one path, as Linux does; macOS
	// stops at 32, so there the walk fails at a link of its own before Atomic's count is reached.
	test.skipIf(process.platform !== "linux")(
		"a link changed to lead through more links than the system follows is refused once Atomic has followed 40",
		async () => {
			const base = realpathSync(tempRoot());
			symlinkSync(".", join(base, "a"));
			const imageDir = join(base, "a", "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			// After Atomic resolved the path, base/a is changed to lead through 40 more links, each of them back to base.
			const names = [...Array.from({ length: 39 }, (_, index) => `n${index + 1}`), "x"];
			for (const name of names) symlinkSync(".", join(base, name));
			readlinkOnce.set(join(base, "a"), names.join("/"));
			const message = await refusalMessage(readChainMarker(stateDir));
			assert.ok(
				message.includes(
					`Atomic couldn't check who can change the folder "${join(base, ...names)}" above it (ELOOP)`,
				),
				message,
			);
		},
	);

	test("a link whose target resolves elsewhere than the link itself by the time Atomic checks it is refused", async () => {
		const base = realpathSync(tempRoot());
		const stateDir = await stateThroughLink(base);
		realpathOnce.set(join(base, "t"), { path: join(base, "elsewhere") });
		const message = await refusalMessage(readChainMarker(stateDir));
		assert.ok(
			message.includes(
				`Atomic couldn't check who can change the folder "${join(base, "a")}" above it (a link whose target resolves differently from how it is written)`,
			),
			message,
		);
	});

	test.skipIf(process.platform !== "linux")(
		"a state folder whose file system cannot be read is refused with the error code",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			statfsErrorOnce.set(stateDir, "EIO");
			const message = await refusalMessage(readChainMarker(stateDir));
			assert.ok(message.includes("because it can't be checked (EIO),"), message);
		},
	);

	test("a nearest existing folder above whose real path cannot be resolved is refused", async () => {
		const base = realpathSync(tempRoot());
		const imageDir = join(base, "images");
		mkdirSync(imageDir, { mode: 0o700 });
		const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
		realpathOnce.set(imageDir, { code: "EACCES" });
		const message = await refusalMessage(writeChainMarker(stateDir, marker(imageDir)));
		assert.ok(
			message.includes(`Atomic couldn't check who can change the folder "${imageDir}" above it (EACCES)`),
			message,
		);
	});

	test.skipIf(process.platform !== "linux" || groupsHere.privateGid === undefined)(
		"on Linux, a group-writable folder under the user's private group is refused when extended attributes cannot be read",
		async () => {
			const natives = createRequire(import.meta.url)("@bastani/atomic-natives") as {
				hasExtendedAttribute?: (path: string, name: string) => Promise<boolean>;
			};
			const original = natives.hasExtendedAttribute;
			try {
				const imageDir = join(tempRoot(), "images");
				const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
				await writeChainMarker(stateDir, marker(imageDir));
				chownSync(stateDir, process.getuid!(), groupsHere.privateGid!);
				chmodSync(stateDir, 0o775);
				natives.hasExtendedAttribute = undefined;
				const message = await refusalMessage(assertPrivateStateFolder(stateDir));
				// A folder its group can write is refused whatever its access control list says, so nothing needs reading.
				assert.ok(message.includes("because it is group-writable (mode 0775;"), message);
			} finally {
				natives.hasExtendedAttribute = original;
			}
		},
	);

	test.skipIf(process.platform !== "linux" || groupsHere.privateGid === undefined)(
		"on Linux, a root-owned sticky overlay layer folder writable by the user's private group is still refused",
		async () => {
			const base = realpathSync(tempRoot());
			for (const layer of ["lower", "upper", "work", "merged"]) {
				mkdirSync(join(base, layer), { mode: 0o700 });
			}
			const lower = join(base, "lower");
			const upper = join(base, "upper");
			const work = join(base, "work");
			const merged = join(base, "merged");
			mountInfo.text = [
				"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
				`61 22 0:52 / ${merged} rw,relatime shared:30 - overlay overlay rw,lowerdir=${lower},upperdir=${upper},workdir=${work}`,
				"",
			].join("\n");
			fileSystemTypes.set(merged, OVERLAYFS);
			const imageDir = join(merged, "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			for (const folder of [imageDir, stateDir]) fileSystemTypes.set(folder, OVERLAYFS);
			const counterpart = join(lower, "images");
			mkdirSync(counterpart, { mode: 0o700 });
			lstatOverrides.set(counterpart, { uid: 0, gid: groupsHere.privateGid!, mode: 0o1770 });
			const message = await refusalMessage(readChainMarker(stateDir));
			assert.ok(
				message.includes(
					`the other members of its group can add entries to the overlay layer folder "${counterpart}" behind it, which is group-writable (mode 1770;`,
				),
				message,
			);
		},
	);

	test.skipIf(process.platform !== "linux")(
		"on Linux, a group-writable folder is refused when /etc/passwd cannot be read to verify its group",
		async () => {
			const imageDir = join(tempRoot(), "images");
			const stateDir = worktreeStateDir(imageDir, WORKTREE_ID);
			await writeChainMarker(stateDir, marker(imageDir));
			lstatOverrides.set(stateDir, { uid: process.getuid!(), gid: 987_654, mode: 0o775 });
			mountInfo.failPasswdOnce = true;
			const message = await refusalMessage(readChainMarker(stateDir));
			// Refused as group-writable before its group needs checking.
			assert.ok(message.includes("because it is group-writable (mode 0775;"), message);
		},
	);

	test("creating a state folder tolerates a concurrent private creation, rethrows real mkdir errors, and refuses if the folder vanishes", async () => {
		const base = realpathSync(tempRoot());

		const imageDirOk = join(base, "race-ok", "images");
		const stateDirOk = worktreeStateDir(imageDirOk, WORKTREE_ID);
		mkdirSync(imageDirOk, { recursive: true, mode: 0o700 });
		mkdirOnce.set(stateDirOk, { mode: 0o700, code: "EEXIST" });
		await writeChainMarker(stateDirOk, marker(imageDirOk));
		assert.equal((await readChainMarker(stateDirOk))?.chain, "c1");

		const imageDirOpen = join(base, "race-open", "images");
		const stateDirOpen = worktreeStateDir(imageDirOpen, WORKTREE_ID);
		mkdirSync(imageDirOpen, { recursive: true, mode: 0o700 });
		mkdirOnce.set(stateDirOpen, { mode: 0o777, code: "EEXIST" });
		const openMessage = await refusalMessage(writeChainMarker(stateDirOpen, marker(imageDirOpen)));
		assert.ok(openMessage.includes("other accounts can write it (mode 0777)"), openMessage);

		const imageDirFull = join(base, "mkdir-enospc", "images");
		const stateDirFull = worktreeStateDir(imageDirFull, WORKTREE_ID);
		mkdirSync(imageDirFull, { recursive: true, mode: 0o700 });
		mkdirOnce.set(stateDirFull, { code: "ENOSPC" });
		await assert.rejects(writeChainMarker(stateDirFull, marker(imageDirFull)), (caught: unknown) => {
			assert.equal((caught as NodeJS.ErrnoException)?.code, "ENOSPC");
			assert.ok(!(caught instanceof SnapshotError));
			return true;
		});

		const imageDirGone = join(base, "vanished", "images");
		const stateDirGone = worktreeStateDir(imageDirGone, WORKTREE_ID);
		mkdirSync(imageDirGone, { recursive: true, mode: 0o700 });
		mkdirOnce.set(stateDirGone, { code: "OK", vanishAfter: true });
		const goneMessage = await refusalMessage(writeChainMarker(stateDirGone, marker(imageDirGone)));
		assert.ok(goneMessage.includes("Atomic couldn't check who can change it (ENOENT)"), goneMessage);
	});
});
