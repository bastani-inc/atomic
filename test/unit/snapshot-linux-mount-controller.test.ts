import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statfsSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
	assertImageHostRoom,
	assertNoWorktreeWriteErrorSinceMount,
	assertSaveRoom,
	builtInWorktreeMountState,
	CONTAINER_MOUNT_FIX,
	linuxMountBlocker,
	loopBackingFile,
	persistWorktreeWriteError,
	readBackingFileStamp,
	syncLinuxWorktree,
	withQuiescedImage,
	worktreeWriteErrorDirs,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import {
	createDefaultMountController,
	isSnapshotError,
	quoteShellWord,
	resolveWorktreeStateDir,
	snapshotHead,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { type FakeCommands, type FakeReply, installFakeCommands } from "../helpers/fake-commands.js";

/**
 * The built-in Linux controller, run against fake system commands (`sudo`, `mount`, `umount`, `fuser`, `lsof`,
 * `mkfs.xfs`, ...) and a stand-in for what it reads from /proc and /sys: the mount table, the loop devices behind it,
 * and the owner of a freshly mounted image's root folder. The waits between retries are recorded instead of sat
 * through. What these fakes can't show (that the real tools accept these arguments) the XFS tests in
 * snapshot-image-platform.test.ts check on a real file system.
 */

const host = vi.hoisted(() => ({
	/** What /proc/self/mountinfo reads as, when set. */
	mountinfo: undefined as string | undefined,
	/** Fail /proc/self/mountinfo reads outside overlayLayerRefusal so assertPrivateStateFolder succeeds on overlayfs runners. */
	mountinfoProbeFails: false,
	/** Force statfs to report overlayfs (0x794c7630) so tests exercise the overlayLayerRefusal path locally too. */
	overlayFsType: false,
	/** Folders the mount table also lists, as when a fake mount left something mounted there. */
	extraMountPoints: undefined as (() => readonly string[]) | undefined,
	/** Folders whose lstat reports this owner instead of their own, as the root folder of a freshly mounted image. */
	owners: new Map<string, { readonly uid: number; readonly gid: number }>(),
	/** Files whose names match this fail to have their permissions set, as on a file system that refuses it. */
	chmodFails: undefined as RegExp | undefined,
	/** Folders whose lstat reports them open to other accounts, so Atomic keeps no record in them. */
	notPrivate: new Set<string>(),
	/** Files that read as this text. */
	files: new Map<string, string>(),
	/** Paths that are missing, whatever is there. */
	absent: new Set<string>(),
	/** Paths that are there (as an empty file), whatever is there. */
	present: new Set<string>(),
	/** What /proc/self/status reads as, when set; otherwise a process with every capability. */
	status: undefined as string | undefined,
	/** The host has no loop device: /dev/loop-control is missing. */
	noLoopControl: false,
	/** The block devices /sys/block lists, when set. */
	blockDevices: undefined as string[] | undefined,
	/** What each loop device's backing file reads as (/sys/block/<name>/loop/backing_file), when set; others are missing. */
	loops: undefined as Record<string, string> | undefined,
	/** The file behind every loop device looked up by device number, as if each folder showed the worktree's image. */
	loopBacking: undefined as string | undefined,
	/** Folders whose file system reports this much free space. */
	freeBytes: new Map<string, number>(),
	/** Folders whose file system reports this much in use. */
	usedBytes: new Map<string, number>(),
	/** Files that take this much room on disk. */
	allocatedBytes: new Map<string, number>(),
}));

const waits = vi.hoisted(() => ({
	delays: [] as number[],
	/** A wait lasts until it is stopped, instead of ending at once. */
	hang: false,
	onWait: undefined as (() => void) | undefined,
}));

// Root's programs come only from the system's own folders, where these tests can't put their stand-ins; here they
// come from PATH, where the stand-ins (and the stand-in sudo) are.
vi.mock("../../packages/coding-agent/src/core/snapshots/host-tools.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/host-tools.js")>();
	return { ...real, findPrivilegedProgram: (command: string) => real.findProgram(command) };
});

vi.mock("@bastani/atomic-timers", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@bastani/atomic-timers")>();
	return {
		...actual,
		sleepFor: async (delayMs: number, options?: { readonly signal?: AbortSignal }) => {
			waits.delays.push(delayMs);
			waits.onWait?.();
			options?.signal?.throwIfAborted();
			if (!waits.hang) return;
			await new Promise<void>((_, reject) => {
				options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
			});
		},
	};
});

// A host that can loop-mount images (a loop device and CAP_SYS_ADMIN), whatever this machine or CI container has.
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const lstat = (async (path: Parameters<typeof actual.lstat>[0], ...rest: unknown[]) => {
		if (host.absent.has(String(path))) {
			throw Object.assign(new Error(`ENOENT: no such file or directory, lstat '${String(path)}'`), {
				code: "ENOENT",
			});
		}
		if (host.present.has(String(path))) return actual.lstat("/dev/null");
		if (path === "/dev/loop-control") {
			if (host.noLoopControl) throw Object.assign(new Error("ENOENT: /dev/loop-control"), { code: "ENOENT" });
			return actual.lstat("/dev/null");
		}
		const st = await (actual.lstat as (...args: unknown[]) => Promise<import("node:fs").Stats>)(path, ...rest);
		const owner = host.owners.get(String(path));
		const mode = host.notPrivate.has(String(path)) ? { mode: st.mode | 0o077 } : undefined;
		const allocated = host.allocatedBytes.get(String(path));
		const blocks = allocated === undefined ? undefined : { blocks: allocated / 512 };
		return owner === undefined && mode === undefined && blocks === undefined
			? st
			: Object.assign(Object.create(Object.getPrototypeOf(st)), st, owner, mode, blocks);
	}) as typeof actual.lstat;
	const openFdPaths = new Map<number, string>();
	const open = (async (path: Parameters<typeof actual.open>[0], ...rest: unknown[]) => {
		const handle = await (actual.open as (...args: unknown[]) => Promise<import("node:fs/promises").FileHandle>)(
			path,
			...rest,
		);
		openFdPaths.set(handle.fd, String(path));
		const realClose = handle.close.bind(handle);
		handle.close = async () => {
			openFdPaths.delete(handle.fd);
			return await realClose();
		};
		return handle;
	}) as typeof actual.open;
	const mockedMntIdForFd = (fdNum: number): string | undefined => {
		if (host.mountinfo === undefined) return undefined;
		const opened = openFdPaths.get(fdNum);
		if (opened === undefined) return undefined;
		let canonical = opened;
		try {
			canonical = realpathSync(opened);
		} catch {
			// Keep opened path as-is.
		}
		const table =
			host.mountinfo +
			(host.extraMountPoints?.() ?? [])
				.map((folder, index) => `${500 + index} 22 7:9 / ${folder} rw - xfs /dev/loop9 rw\n`)
				.join("");
		let found: string | undefined;
		for (const line of table.split("\n")) {
			const sep = line.indexOf(" - ");
			if (sep < 0) continue;
			const fields = line.slice(0, sep).split(" ");
			const mp = (fields[4] ?? "").replace(/\\([0-7]{3})/gu, (_, oct: string) =>
				String.fromCharCode(Number.parseInt(oct, 8)),
			);
			if (mp === canonical) found = fields[0];
		}
		return found;
	};
	const readFile = ((path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) => {
		const pathStr = String(path);
		const fdInfoMatch = /^\/proc\/self\/fdinfo\/(\d+)$/u.exec(pathStr);
		if (fdInfoMatch !== null) {
			const mntId = mockedMntIdForFd(Number(fdInfoMatch[1]));
			if (mntId !== undefined) return Promise.resolve(`pos:\t0\nflags:\t02004000\nmnt_id:\t${mntId}\n`);
		}
		const devBlockLoopMatch = /^\/sys\/dev\/block\/7:(\d+)\/loop\/backing_file$/u.exec(pathStr);
		if (devBlockLoopMatch !== null && host.loops !== undefined) {
			return backingFile(`loop${devBlockLoopMatch[1]!}`).then((text) =>
				rest[0] === "utf8" ? text : Buffer.from(text),
			);
		}
		return host.files.has(pathStr)
			? Promise.resolve(
					rest[0] === "utf8" || (rest[0] as { encoding?: unknown } | undefined)?.encoding === "utf8"
						? host.files.get(pathStr)!
						: Buffer.from(host.files.get(pathStr)!),
				)
			: host.absent.has(pathStr)
				? Promise.reject(Object.assign(new Error(`ENOENT: ${pathStr}`), { code: "ENOENT" }))
				: path === "/proc/self/mountinfo" &&
						host.mountinfoProbeFails &&
						!(new Error().stack ?? "").includes("overlayLayerRefusal")
					? Promise.reject(Object.assign(new Error("EACCES: /proc/self/mountinfo"), { code: "EACCES" }))
					: path === "/proc/self/status"
						? Promise.resolve(host.status ?? "CapEff:\t000001ffffffffff\nCapBnd:\t000001ffffffffff\n")
						: host.loops !== undefined && /^\/sys\/block\/[^/]+\/loop\/backing_file$/u.test(pathStr)
							? backingFile(pathStr.split("/")[3]!).then((text) =>
									rest[0] === "utf8" ? text : Buffer.from(text),
								)
							: path === "/proc/self/mountinfo" && host.mountinfo !== undefined
								? Promise.resolve(
										host.mountinfo +
											(host.extraMountPoints?.() ?? [])
												.map(
													(folder, index) => `${500 + index} 22 7:9 / ${folder} rw - xfs /dev/loop9 rw\n`,
												)
												.join(""),
									)
								: host.loopBacking !== undefined &&
										/^\/sys\/dev\/block\/\d+:\d+\/loop\/backing_file$/u.test(pathStr)
									? Promise.resolve(`${host.loopBacking}\n`)
									: (actual.readFile as (...args: unknown[]) => unknown)(path, ...rest);
	}) as typeof actual.readFile;
	const chmod = (async (path: Parameters<typeof actual.chmod>[0], mode: Parameters<typeof actual.chmod>[1]) => {
		if (host.chmodFails?.test(String(path))) {
			throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${String(path)}'`), { code: "EPERM" });
		}
		return actual.chmod(path, mode);
	}) as typeof actual.chmod;
	const backingFile = (name: string): Promise<string> =>
		host.loops?.[name] !== undefined
			? Promise.resolve(host.loops[name]!)
			: Promise.reject(Object.assign(new Error(`ENOENT: /sys/block/${name}/loop/backing_file`), { code: "ENOENT" }));
	const readdir = ((path: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) =>
		path === "/sys/block" && host.blockDevices !== undefined
			? Promise.resolve([...host.blockDevices])
			: (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest)) as typeof actual.readdir;
	const statfs = (async (path: Parameters<typeof actual.statfs>[0], ...rest: unknown[]) => {
		const real = await (actual.statfs as (...args: unknown[]) => Promise<import("node:fs").StatsFs>)(path, ...rest);
		const free = host.freeBytes.get(String(path));
		const used = host.usedBytes.get(String(path));
		const blocks = 1 << 30;
		return {
			...real,
			...(host.overlayFsType ? { type: 0x794c7630 } : {}),
			...(free === undefined ? {} : { bavail: Math.floor(free / Number(real.bsize)) }),
			...(used === undefined ? {} : { blocks, bfree: blocks - used / Number(real.bsize) }),
		};
	}) as typeof actual.statfs;
	return { ...actual, chmod, lstat, open, readdir, readFile, statfs };
});

/** A folder on a file system that makes quick (reflink) copies, as CI's XFS job sets; `undefined` elsewhere. */
const quickCopyRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
/** The installed mkfs.xfs, for the one test that needs what it really writes. */
const realMkfsXfs = ["/usr/sbin/mkfs.xfs", "/sbin/mkfs.xfs", "/usr/bin/mkfs.xfs"].find((path) => existsSync(path));

const TOOLS = [
	"sudo",
	"mount",
	"umount",
	"chown",
	"sh",
	"fuser",
	"lsof",
	"mkfs.xfs",
	"fsfreeze",
	"xfs_io",
	"sync",
	"fstrim",
];

let fakes: FakeCommands;
const tempDirs: string[] = [];
const holders: ChildProcess[] = [];
let startFolder = "";

beforeEach(() => {
	if (process.platform !== "linux") return;
	fakes = installFakeCommands(TOOLS);
	waits.delays = [];
	waits.hang = false;
	waits.onWait = undefined;
	startFolder = process.cwd();
});

afterEach(() => {
	if (process.platform !== "linux") return;
	process.chdir(startFolder);
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fakes.dispose();
	host.mountinfo = undefined;
	host.mountinfoProbeFails = false;
	host.overlayFsType = false;
	host.extraMountPoints = undefined;
	host.owners.clear();
	host.loopBacking = undefined;
	host.notPrivate.clear();
	host.chmodFails = undefined;
	host.status = undefined;
	host.files.clear();
	host.absent.clear();
	host.present.clear();
	host.noLoopControl = false;
	host.blockDevices = undefined;
	host.loops = undefined;
	host.freeBytes.clear();
	host.usedBytes.clear();
	host.allocatedBytes.clear();
	for (const holder of holders.splice(0)) holder.kill("SIGKILL");
	for (const dir of tempDirs.splice(0).reverse()) {
		try {
			chmodSync(dir, 0o700);
		} catch {}
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-linux-controller-")));
	tempDirs.push(dir);
	return dir;
}

/** A worktree folder the mount table lists as mounted from `source` (a loop device unless a test says otherwise). */
function mountedWorktree(source = "/dev/loop7"): { readonly imagePath: string; readonly mountPoint: string } {
	return mountedWorktreeIn(makeTempDir(), source);
}

/** {@link mountedWorktree} in the folder `dir`. */
function mountedWorktreeIn(
	dir: string,
	source = "/dev/loop7",
): { readonly imagePath: string; readonly mountPoint: string } {
	const mountPoint = join(dir, "wt");
	mkdirSync(join(mountPoint, "src"), { recursive: true });
	host.mountinfo = [
		"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
		`377 22 7:7 / ${mountPoint} rw,nosuid,nodev,noatime shared:300 - xfs ${source} rw,nouuid`,
		"",
	].join("\n");
	return { imagePath: join(dir, "worktree.img"), mountPoint };
}

function context(worktree: { readonly imagePath: string; readonly mountPoint: string }, signal?: AbortSignal) {
	return { ...worktree, format: "xfs-raw" as const, ...(signal ? { signal } : {}) };
}

async function rejection(promise: Promise<unknown>): Promise<Error & { code?: string; retryable?: boolean }> {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof Error, String(error));
		return error;
	}
	assert.fail("expected a rejection");
}

const BUSY = "umount: target is busy.";
/** The controller's own advice: an SDK or RPC caller can't pass a CLI flag, so `--worktree` is the CLI's to add. */
const ADVICE = "Change directory outside the worktree, close running processes inside it, and retry.";

/** Runs `body` with only the fake commands and the few tools they need on PATH: no system `fuser` or `lsof`. */
async function withOnlyFakesOnPath(body: () => Promise<void>): Promise<void> {
	const tools = makeTempDir();
	for (const tool of ["dirname", "basename", "cat", "ls", "sort", "head", "rm", "sleep"]) {
		for (const dir of ["/usr/bin", "/bin"]) {
			try {
				symlinkSync(join(dir, tool), join(tools, tool));
				break;
			} catch {}
		}
	}
	const saved = process.env.PATH;
	process.env.PATH = `${fakes.dir}${delimiter}${tools}`;
	try {
		await body();
	} finally {
		process.env.PATH = saved;
	}
}

function startHolders(count: number): number[] {
	return Array.from({ length: count }, () => {
		const holder = spawn("sleep", ["60"], { stdio: "ignore" });
		holders.push(holder);
		return holder.pid!;
	});
}

describe.skipIf(process.platform !== "linux")("unmounting a worktree with the built-in Linux controller", () => {
	test("steps out of the worktree first, runs umount from /, and stays out once the worktree is unmounted", async () => {
		const worktree = mountedWorktree();
		process.chdir(join(worktree.mountPoint, "src"));

		await createDefaultMountController("linux").unmount(context(worktree));

		assert.deepEqual(fakes.callsTo("umount"), [[worktree.mountPoint]]);
		assert.deepEqual(fakes.foldersOf("umount"), ["/"]);
		assert.equal(process.cwd(), dirname(worktree.mountPoint));
	});

	test.skipIf(process.getuid?.() === 0)(
		"steps out to / when the folder holding the worktree can't be entered",
		async () => {
			const worktree = mountedWorktree();
			process.chdir(join(worktree.mountPoint, "src"));
			chmodSync(dirname(worktree.mountPoint), 0o600);
			try {
				await createDefaultMountController("linux").unmount(context(worktree));
			} finally {
				chmodSync(dirname(worktree.mountPoint), 0o700);
			}
			assert.equal(process.cwd(), "/");
		},
	);

	test("a failure other than busy goes back into the worktree and reports umount's own words", async () => {
		const worktree = mountedWorktree();
		const inside = join(worktree.mountPoint, "src");
		process.chdir(inside);
		fakes.respond("umount", { code: 32, stderr: `umount: ${worktree.mountPoint}: not mounted.\n` });

		const error = await rejection(createDefaultMountController("linux").unmount(context(worktree)));

		assert.equal(error.code, "io");
		assert.equal(
			error.message,
			`Failed to unmount "${worktree.mountPoint}": umount: ${worktree.mountPoint}: not mounted.`,
		);
		assert.equal(fakes.callsTo("umount").length, 1);
		assert.equal(process.cwd(), inside);
	});

	test("a busy worktree is tried four times, after 0.2, 0.5 and 1 s, and the worktree is entered again before the refusal", async () => {
		const worktree = mountedWorktree();
		const inside = join(worktree.mountPoint, "src");
		process.chdir(inside);
		fakes.respond("umount", { code: 32, stderr: `${BUSY}\n` });
		fakes.respond("fuser", { code: 1 });
		fakes.respond("lsof", { code: 1 });

		const error = await rejection(createDefaultMountController("linux").unmount(context(worktree)));

		assert.ok(isSnapshotError(error) && error.code === "busy" && error.retryable, String(error));
		assert.equal(
			error.message,
			`Cannot unmount "${worktree.mountPoint}" because it is busy. Another process (such as an open shell or running command) still has files or its working directory inside the worktree. ${ADVICE}`,
		);
		assert.equal(fakes.callsTo("umount").length, 4);
		assert.deepEqual(waits.delays, [200, 500, 1000]);
		assert.equal(process.cwd(), inside);
	});

	test("a stopped unmount stops between tries", async () => {
		const worktree = mountedWorktree();
		fakes.respond("umount", { code: 32, stderr: `${BUSY}\n` });
		const stop = new AbortController();
		// The wait lasts until the unmount is stopped, which happens as it starts.
		waits.hang = true;
		waits.onWait = () => setImmediate(() => stop.abort(new Error("stopped by the test")));

		const error = await rejection(createDefaultMountController("linux").unmount(context(worktree, stop.signal)));

		assert.equal(error.message, "stopped by the test");
		assert.equal(fakes.callsTo("umount").length, 1);
	});

	test("names at most six of the programs keeping it busy, asking fuser for the mount, from /", async () => {
		const worktree = mountedWorktree();
		fakes.respond("umount", { code: 32, stderr: `${BUSY}\n` });
		const pids = startHolders(7);
		fakes.respond("fuser", {
			stdout: ` ${pids.join(" ")}`,
			stderr: `${worktree.mountPoint}: ${pids.map((pid) => `${pid}c`).join(" ")}`,
		});

		const error = await rejection(createDefaultMountController("linux").unmount(context(worktree)));

		assert.equal(
			error.message,
			`Cannot unmount "${worktree.mountPoint}" because it is busy. Active processes holding the mount: ${pids
				.slice(0, 6)
				.map((pid) => `sleep (pid ${pid})`)
				.join(", ")}. ${ADVICE}`,
		);
		assert.deepEqual(fakes.callsTo("fuser"), [["-m", worktree.mountPoint]]);
		assert.deepEqual(fakes.foldersOf("fuser"), ["/"]);
		assert.deepEqual(fakes.callsTo("lsof"), []);
	});

	test("asks lsof, from /, when fuser names nobody, and names nobody from an lsof that failed", async () => {
		const worktree = mountedWorktree();
		fakes.respond("umount", { code: 32, stderr: `${BUSY}\n` });
		fakes.respond("fuser", { code: 1 });
		fakes.respond("lsof", { stdout: "p101\nczsh\n" });
		const controller = createDefaultMountController("linux");

		const named = await rejection(controller.unmount(context(worktree)));
		assert.match(named.message, /Active processes holding the mount: zsh \(pid 101\)\./u);
		assert.deepEqual(fakes.callsTo("lsof"), [["-F", "pc", "+f", "--", worktree.mountPoint]]);
		assert.deepEqual(fakes.foldersOf("lsof"), ["/"]);

		// lsof exits 1 when it finds nothing it can show, and what it printed then names no holder.
		fakes.respond("lsof", { code: 1, stdout: "p101\nczsh\n" });
		const unnamed = await rejection(controller.unmount(context(worktree)));
		assert.match(unnamed.message, /Another process \(such as an open shell or running command\)/u);
	});

	test("names from lsof only a program listed under a process ID of digits alone", async () => {
		const worktree = mountedWorktree();
		fakes.respond("umount", { code: 32, stderr: `${BUSY}\n` });
		fakes.respond("fuser", { code: 1 });
		fakes.respond("lsof", { stdout: "cbefore-any-pid\np12x\ncafter-12x\npx12\ncafter-x12\np77\ncvim\n" });

		const error = await rejection(createDefaultMountController("linux").unmount(context(worktree)));

		assert.equal(
			error.message,
			`Cannot unmount "${worktree.mountPoint}" because it is busy. Active processes holding the mount: vim (pid 77). ${ADVICE}`,
		);
	});

	test("refuses as busy, naming nobody, on a system without fuser or lsof", async () => {
		const worktree = mountedWorktree();
		fakes.respond("umount", { code: 32, stderr: `${BUSY}\n` });
		rmSync(join(fakes.dir, "fuser"));
		rmSync(join(fakes.dir, "lsof"));
		await withOnlyFakesOnPath(async () => {
			const error = await rejection(createDefaultMountController("linux").unmount(context(worktree)));
			assert.ok(isSnapshotError(error) && error.code === "busy", String(error));
			assert.match(error.message, /Another process \(such as an open shell or running command\)/u);
		});
	});
});

describe.skipIf(process.platform !== "linux")("mounting a worktree with the built-in Linux controller", () => {
	test("gives the image's root folder, which root owns when it is mounted, to the user, and stops XFS retrying writes on a full disk", async () => {
		const worktree = mountedWorktree("/dev/loop12");
		host.owners.set(worktree.mountPoint, { uid: 0, gid: 0 });

		await createDefaultMountController("linux").mount(context(worktree));

		assert.deepEqual(fakes.calls(), [
			["mount", "-w", "-o", "loop,nouuid,nosuid,nodev,noatime", worktree.imagePath, worktree.mountPoint],
			[
				"sh",
				"-c",
				'PATH=/usr/bin:/bin; printf 0 > "$1"',
				"sh",
				"/sys/fs/xfs/loop12/error/metadata/ENOSPC/max_retries",
			],
			["chown", `${process.getuid!()}:${process.getgid!()}`, worktree.mountPoint],
		]);
		// sudo is given each program's path, never a name it would look up on PATH itself.
		assert.deepEqual(
			fakes.sudoTargets().filter((target) => basename(target) !== "true"),
			[join(fakes.dir, "mount"), join(fakes.dir, "sh"), join(fakes.dir, "chown")],
		);
	});

	test("hands over a root folder whose group alone isn't the user's, and leaves one the user owns alone", async () => {
		const worktree = mountedWorktree();
		host.owners.set(worktree.mountPoint, { uid: process.getuid!(), gid: process.getgid!() + 1 });
		const controller = createDefaultMountController("linux");
		await controller.mount(context(worktree));
		assert.deepEqual(fakes.callsTo("chown"), [[`${process.getuid!()}:${process.getgid!()}`, worktree.mountPoint]]);

		fakes.clearCalls();
		host.owners.set(worktree.mountPoint, { uid: 0, gid: process.getgid!() });
		await controller.mount(context(worktree));
		assert.deepEqual(fakes.callsTo("chown"), [[`${process.getuid!()}:${process.getgid!()}`, worktree.mountPoint]]);

		fakes.clearCalls();
		host.owners.delete(worktree.mountPoint);
		await controller.mount(context(worktree));
		assert.deepEqual(fakes.callsTo("chown"), []);
	});

	test("as root, keeps the image's root folder as it is", async () => {
		const worktree = mountedWorktree();
		host.owners.set(worktree.mountPoint, { uid: 1000, gid: 1000 });
		vi.spyOn(process, "getuid").mockReturnValue(0);
		vi.spyOn(process, "getgid").mockReturnValue(0);

		await createDefaultMountController("linux").mount(context(worktree));

		assert.deepEqual(fakes.callsTo("chown"), []);
		assert.deepEqual(fakes.callsTo("mount"), [
			["-w", "-o", "loop,nouuid,nosuid,nodev,noatime", worktree.imagePath, worktree.mountPoint],
		]);
	});

	test("leaves XFS's settings alone for a mount that isn't a whole loop device", async () => {
		for (const source of ["/dev/loop3p1", "/srv/images/dev/loop3", "/dev/mapper/vg-wt"]) {
			const worktree = mountedWorktree(source);
			fakes.clearCalls();
			await createDefaultMountController("linux").mount(context(worktree));
			assert.deepEqual(fakes.callsTo("sh"), [], source);
		}
	});
});

describe.skipIf(process.platform !== "linux")("creating a worktree image with the built-in Linux controller", () => {
	test("refuses an image format Linux can't make, and not as something to retry", async () => {
		const dir = makeTempDir();
		const error = await rejection(
			createDefaultMountController("linux").createImage!({
				imagePath: join(dir, "worktree.vhdx"),
				sizeBytes: 4 * 1024 * 1024,
				format: "vhdx-ntfs",
			}),
		);
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "os-mismatch");
		assert.equal(error.retryable, false);
		assert.equal(error.message, 'Linux cannot create image format "vhdx-ntfs" (expected "xfs-raw").');
	});

	test("reports the first line mkfs.xfs printed, past blank ones, on standard error or else standard output", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "images", "worktree.img");
		const controller = createDefaultMountController("linux");
		for (const [reply, line] of [
			[
				{ code: 1, stderr: "\n  \nmkfs.xfs: cannot open the image\nUsage: mkfs.xfs ...\n" },
				"mkfs.xfs: cannot open the image",
			],
			[{ code: 1, stdout: "\n\nonly on standard output\n" }, "only on standard output"],
		] as const) {
			fakes.respond("mkfs.xfs", reply);
			const error = await rejection(
				controller.createImage!({ imagePath, sizeBytes: 4 * 1024 * 1024, format: "xfs-raw" }),
			);
			assert.equal(error.message, `mkfs.xfs failed for "${imagePath}": ${line}`);
		}
		assert.deepEqual(readdirSync(join(dir, "images")), [], "a failed format left a file behind");
	});

	test.skipIf(quickCopyRoot === undefined || realMkfsXfs === undefined)(
		"on a file system that makes quick copies, a new image doesn't keep the space mkfs.xfs set aside for its log",
		async () => {
			// The real mkfs.xfs, which reserves the log as an unwritten extent; a quick copy of the file leaves it a hole.
			rmSync(join(fakes.dir, "mkfs.xfs"));
			symlinkSync(realMkfsXfs!, join(fakes.dir, "mkfs.xfs"));
			const dir = realpathSync(mkdtempSync(join(quickCopyRoot!, "atomic-linux-mkfs-")));
			tempDirs.push(dir);
			const imagePath = join(dir, "worktree.img");
			await createDefaultMountController("linux").createImage!({
				imagePath,
				sizeBytes: 512 * 1024 * 1024,
				format: "xfs-raw",
			});
			const allocated = statSync(imagePath).blocks * 512;
			assert.ok(allocated < 8 * 1024 * 1024, `the new image takes ${allocated} bytes on disk`);
			assert.equal(statSync(imagePath).mode & 0o777, 0o600);
			assert.deepEqual(readdirSync(dir), ["worktree.img"]);
		},
	);

	test.skipIf(quickCopyRoot === undefined)(
		"a quick copy whose permissions can't be set is removed, and the formatted file is the image",
		async () => {
			const dir = realpathSync(mkdtempSync(join(quickCopyRoot!, "atomic-linux-mkfs-")));
			tempDirs.push(dir);
			const imagePath = join(dir, "worktree.img");
			host.chmodFails = /\.atomic-clean-/u;
			await createDefaultMountController("linux").createImage!({
				imagePath,
				sizeBytes: 4 * 1024 * 1024,
				format: "xfs-raw",
			});
			assert.deepEqual(readdirSync(dir), ["worktree.img"]);
		},
	);

	test("leaves only the new image in its folder", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "images", "worktree.img");
		await createDefaultMountController("linux").createImage!({
			imagePath,
			sizeBytes: 4 * 1024 * 1024,
			format: "xfs-raw",
		});
		assert.deepEqual(readdirSync(join(dir, "images")), ["worktree.img"]);
	});

	test("closes the file it formats", async () => {
		const dir = makeTempDir();
		await createDefaultMountController("linux").createImage!({
			imagePath: join(dir, "worktree.img"),
			sizeBytes: 4 * 1024 * 1024,
			format: "xfs-raw",
		});
		assert.deepEqual(openFilesIn(dir), []);
	});
});

/** The files in `dir` (there now, or removed since) that this process has open. */
function openFilesIn(dir: string): string[] {
	return readdirSync("/proc/self/fd").flatMap((fd) => {
		try {
			const target = readlinkSync(join("/proc/self/fd", fd));
			return target.startsWith(`${dir}/`) ? [target] : [];
		} catch {
			return [];
		}
	});
}

/** The controller of a fresh copy of the module, which checks this host again instead of using its last answers. */
async function freshController() {
	vi.resetModules();
	const fresh = await import("../../packages/coding-agent/src/core/snapshots/image-platform.ts");
	return fresh.createDefaultMountController("linux");
}

describe.skipIf(process.platform !== "linux")("formatting a new image with the mkfs.xfs this host has", () => {
	/** What xfsprogs before 5.19 is given: it has no `nrext64` option, and its file systems have small extent counters. */
	const BEFORE_5_19 = [
		"-f",
		"-q",
		"-b",
		"size=4096",
		"-s",
		"size=4096",
		"-m",
		"crc=1,finobt=1,reflink=1,rmapbt=0,bigtime=1,inobtcount=1",
		"-i",
		"sparse=1",
		"-l",
		"internal=1",
	];

	/** The options a fresh module formats with when `mkfs.xfs -V` prints `version`. */
	async function formatOptions(version: string): Promise<string[]> {
		fakes.clearCalls();
		fakes.queue("mkfs.xfs", [{ stdout: version }]);
		const dir = makeTempDir();
		await (await freshController()).createImage!({
			imagePath: join(dir, "worktree.img"),
			sizeBytes: 4 * 1024 * 1024,
			format: "xfs-raw",
		});
		const [check, format] = fakes.callsTo("mkfs.xfs");
		assert.deepEqual(check, ["-V"]);
		return format!.slice(0, -1);
	}

	test("before xfsprogs 5.19, leaves out the option it doesn't know, however its version is spaced", async () => {
		assert.deepEqual(await formatOptions("mkfs.xfs version  5.18.0\n"), BEFORE_5_19);
	});

	test("from xfsprogs 5.19 on, versions 10 and later too, asks for the small extent counters older kernels read", async () => {
		for (const version of ["mkfs.xfs version 5.19.0\n", "mkfs.xfs version 10.1.0\n"]) {
			assert.deepEqual(
				await formatOptions(version),
				[
					"-f",
					"-q",
					"-b",
					"size=4096",
					"-s",
					"size=4096",
					"-m",
					"crc=1,finobt=1,reflink=1,rmapbt=0,bigtime=1,inobtcount=1",
					"-i",
					"sparse=1,nrext64=0",
					"-l",
					"internal=1",
				],
				version,
			);
		}
	});

	/** Starts making an image in a new folder with a fresh module, and stops it once mkfs.xfs has run `runs` times. */
	async function stopAfter(runs: number): Promise<{ readonly error: Error; readonly dir: string }> {
		const dir = makeTempDir();
		const stop = new AbortController();
		const making = rejection(
			(await freshController()).createImage!({
				imagePath: join(dir, "worktree.img"),
				sizeBytes: 4 * 1024 * 1024,
				format: "xfs-raw",
				signal: stop.signal,
			}),
		);
		await vi.waitFor(() => assert.equal(fakes.callsTo("mkfs.xfs").length, runs), { timeout: 10_000, interval: 20 });
		stop.abort(new Error("stopped by the test"));
		return { error: await making, dir };
	}

	test("a stop while it reads mkfs.xfs's version stops at once, and nothing is formatted", {
		timeout: 20_000,
	}, async () => {
		fakes.queue("mkfs.xfs", [{ sleepSeconds: 30 }]);
		const { error, dir } = await stopAfter(1);
		assert.equal(error.message, "stopped by the test");
		assert.deepEqual(fakes.callsTo("mkfs.xfs"), [["-V"]]);
		assert.deepEqual(readdirSync(dir), []);
	});

	test("a stop while mkfs.xfs formats stops it at once, and leaves nothing behind", { timeout: 20_000 }, async () => {
		fakes.queue("mkfs.xfs", [{ stdout: "mkfs.xfs version 6.5.0\n" }, { sleepSeconds: 30 }]);
		const { error, dir } = await stopAfter(2);
		assert.equal(error.message, "stopped by the test");
		assert.deepEqual(readdirSync(dir), []);
	});
});

/**
 * A folder on a file system that can't make quick copies (tmpfs), for the tests of what a checkpoint does without
 * them, whatever file system the temporary folder is on; `undefined` where there is none.
 */
const noQuickCopyRoot = (() => {
	try {
		return statfsSync("/dev/shm").type === 0x01021994 ? "/dev/shm" : undefined;
	} catch {
		return undefined;
	}
})();

/** A mounted worktree whose image is in `root` and whose folder shows that image, as the checkpoint checks. */
function checkpointedWorktree(root = makeTempDir()) {
	const dir = realpathSync(mkdtempSync(join(root, "atomic-linux-checkpoint-")));
	tempDirs.push(dir);
	const worktree = mountedWorktreeIn(dir);
	writeFileSync(worktree.imagePath, Buffer.alloc(64 * 1024, 7));
	host.loopBacking = worktree.imagePath;
	return { ...context(worktree), chain: "c", generation: 1, baseId: "b" };
}

/** The checkpoint copies, temporary images and log-cleaning folders left beside an image. */
function leftovers(imagePath: string): string[] {
	return readdirSync(dirname(imagePath)).filter((name) => name.startsWith(".atomic-"));
}

describe.skipIf(process.platform !== "linux")("checkpointing a worktree with the built-in Linux controller", () => {
	test.skipIf(quickCopyRoot === undefined)(
		"flushes, pauses through its guard, copies the image quickly, resumes, then replays the copy's log on a private mount from /",
		async () => {
			const checkpoint = checkpointedWorktree(quickCopyRoot);
			const controller = createDefaultMountController("linux");

			const result = await controller.checkpoint!(checkpoint);

			const calls = fakes.calls();
			const guardRoot = calls.find(([tool, flag]) => tool === "fsfreeze" && flag === "--freeze")?.[2];
			assert.match(guardRoot ?? "", /^\/proc\/\d+\/fd\/3$/u);
			const clone = (result.handle as { readonly clonePath: string }).clonePath;
			const logDir = calls.find(([tool]) => tool === "umount")?.[1] ?? "";
			assert.deepEqual(calls, [
				["sync", "-f", checkpoint.mountPoint],
				["fsfreeze", "--freeze", guardRoot],
				["fsfreeze", "--unfreeze", guardRoot],
				["mount", "-o", "loop,nouuid,nosuid,nodev,noexec,noatime", clone, logDir],
				["umount", logDir],
			]);
			assert.deepEqual(fakes.foldersOf("mount"), ["/"]);
			assert.deepEqual(fakes.foldersOf("umount"), ["/"]);
			assert.equal(basename(logDir), "mnt");
			assert.equal(dirname(dirname(logDir)), dirname(checkpoint.imagePath));
			assert.equal(statSync(clone).mode & 0o777, 0o600);
			assert.deepEqual(readFileSync(`/proc/self/fd/${result.fd}`), readFileSync(checkpoint.imagePath));
			assert.deepEqual(leftovers(checkpoint.imagePath), [basename(clone)]);

			await controller.release!({ handle: result.handle });
			assert.deepEqual(leftovers(checkpoint.imagePath), []);
			assert.throws(() => fstatSync(result.fd!), { code: "EBADF" });
		},
	);

	test.skipIf(noQuickCopyRoot === undefined)(
		"on a file system without quick copies, refuses instead of copying the whole image while the worktree is paused, and resumes it",
		async () => {
			const checkpoint = checkpointedWorktree(noQuickCopyRoot);
			const error = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
			assert.ok(!isSnapshotError(error) || error.code !== "busy", String(error));
			assert.equal((error as NodeJS.ErrnoException).syscall, "copyfile", "the quick copy's own error");
			const freezes = fakes.callsTo("fsfreeze").map(([flag]) => flag);
			assert.deepEqual(freezes, ["--freeze", "--unfreeze"]);
			assert.deepEqual(fakes.callsTo("mount"), []);
			assert.deepEqual(leftovers(checkpoint.imagePath), []);
		},
	);

	test.skipIf(quickCopyRoot === undefined)(
		"a copy whose log can't be replayed is removed, and the checkpoint fails with mount's words",
		async () => {
			const checkpoint = checkpointedWorktree(quickCopyRoot);
			fakes.respond("mount", { code: 32, stderr: "mount: wrong fs type, bad option, bad superblock\n" });
			const error = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
			assert.match(
				error.message,
				/^Failed to replay XFS log on checkpoint ".*\.atomic-checkpoint-[^"]*": mount: wrong fs type, bad option, bad superblock$/u,
			);
			assert.deepEqual(fakes.callsTo("umount"), []);
			assert.deepEqual(leftovers(checkpoint.imagePath), []);
		},
	);

	test.skipIf(quickCopyRoot === undefined)(
		"a copy whose private mount the first unmount leaves is unmounted once more, removed, and the checkpoint fails with the first error",
		async () => {
			const checkpoint = checkpointedWorktree(quickCopyRoot);
			fakes.queue("umount", [{ code: 32, stderr: "umount: target is busy.\n" }, {}]);
			// The private mount stays in the mount table until the second unmount.
			host.extraMountPoints = () =>
				fakes.callsTo("umount").length < 2 ? fakes.callsTo("mount").map((args) => args.at(-1)!) : [];
			const error = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
			assert.match(
				error.message,
				/^Failed to unmount log-cleaned checkpoint ".*\.atomic-checkpoint-[^"]*": umount: target is busy\.$/u,
			);
			const unmounts = fakes.callsTo("umount");
			assert.equal(unmounts.length, 2);
			assert.deepEqual(unmounts[0], unmounts[1]);
			assert.deepEqual(fakes.foldersOf("umount"), ["/", "/"]);
			assert.deepEqual(leftovers(checkpoint.imagePath), []);
		},
	);

	test.skipIf(quickCopyRoot === undefined)(
		"a copy that stays mounted is not published, and the refusal says a later save detaches it and how to do it sooner",
		async () => {
			const checkpoint = checkpointedWorktree(quickCopyRoot);
			fakes.respond("umount", { code: 32, stderr: "umount: target is busy.\n" });
			host.extraMountPoints = () => fakes.callsTo("mount").map((args) => args.at(-1)!);
			const error = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
			const logDir = fakes.callsTo("mount")[0]!.at(-1)!;
			assert.equal(fakes.callsTo("umount").length, 2);
			assert.ok(isSnapshotError(error) && error.code === "io" && !error.retryable, String(error));
			assert.equal(
				error.message,
				`A private copy of the worktree image is still mounted at "${logDir}", so this save was not published. You can save again now; a save after this process has ended detaches the copy and removes "${dirname(logDir)}". To detach it sooner, run \`sudo umount ${quoteShellWord(logDir)}\`.`,
			);
			// The copy is removed; the folder it is mounted in, private to this user, stays until it is unmounted, with the
			// record naming the copy that is mounted there.
			assert.deepEqual(leftovers(checkpoint.imagePath), [basename(dirname(logDir))]);
			assert.deepEqual(readdirSync(dirname(logDir)).sort(), ["image", "mnt"]);
			assert.equal(statSync(logDir).mode & 0o777, 0o700);
		},
	);

	test.skipIf(quickCopyRoot === undefined)(
		"a worktree that can't be resumed fails the checkpoint with the command that resumes it, and leaves no copy",
		async () => {
			const checkpoint = checkpointedWorktree(quickCopyRoot);
			fakes.queue("fsfreeze", [
				{},
				{ code: 1, stderr: "fsfreeze: cannot unfreeze\n" },
				{ code: 1, stderr: "fsfreeze: cannot unfreeze\n" },
			]);
			const error = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
			assert.equal(
				error.message,
				`The worktree at "${checkpoint.mountPoint}" may still be paused: unfreezing it failed (Failed to unfreeze "${checkpoint.mountPoint}": fsfreeze: cannot unfreeze). Run \`sudo fsfreeze --unfreeze ${checkpoint.mountPoint}\` to resume writes.`,
			);
			assert.deepEqual(leftovers(checkpoint.imagePath), []);
		},
	);

	test("releasing nothing is fine", async () => {
		await createDefaultMountController("linux").release!({});
	});

	test("a worktree another save keeps paused is refused as busy, with how to resume it", async () => {
		const checkpoint = checkpointedWorktree();
		fakes.respond("fsfreeze", {
			code: 1,
			stderr: "fsfreeze: /proc/1/fd/3: freeze failed: Device or resource busy\n",
		});

		const error = await rejection(createDefaultMountController("linux").freeze!(checkpoint));

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "busy");
		assert.equal(error.retryable, true);
		assert.equal(
			error.message,
			`The worktree at "${checkpoint.mountPoint}" is already paused, so this save can't pause it: another save may be running, or one stopped while it was paused. If no save is running, run \`sudo fsfreeze --unfreeze ${quoteShellWord(checkpoint.mountPoint)}\` to resume writes, then save again.`,
		);
		assert.match(String((error.cause as Error | undefined)?.message), /Device or resource busy/u);
	});

	test("a pause that fails for another reason reports fsfreeze's words", async () => {
		const checkpoint = checkpointedWorktree();
		fakes.respond("fsfreeze", { code: 1, stderr: "fsfreeze: freeze failed: Operation not supported\n" });

		const error = await rejection(createDefaultMountController("linux").freeze!(checkpoint));

		assert.ok(error.message.startsWith(`Failed to freeze "${checkpoint.mountPoint}": `), error.message);
		assert.match(error.message, /fsfreeze: freeze failed: Operation not supported/u);
		assert.match(String((error.cause as Error | undefined)?.message), /Operation not supported/u);
	});

	test("a pause that is stopped while fsfreeze runs reports the stop", { timeout: 20_000 }, async () => {
		const checkpoint = checkpointedWorktree();
		fakes.respond("fsfreeze", { sleepSeconds: 30 });
		const stop = new AbortController();
		const pausing = rejection(createDefaultMountController("linux").freeze!({ ...checkpoint, signal: stop.signal }));
		await vi.waitFor(() => assert.equal(fakes.callsTo("fsfreeze").length, 1), { timeout: 10_000, interval: 20 });
		stop.abort(new Error("stopped by the test"));

		assert.equal((await pausing).message, "stopped by the test");
	});

	test("resuming a worktree it didn't pause names the folder, and says how when that fails", async () => {
		const checkpoint = checkpointedWorktree();
		const controller = createDefaultMountController("linux");
		await controller.freeze!(checkpoint);
		await controller.thaw!(checkpoint);
		fakes.respond("fsfreeze", { code: 1, stderr: "fsfreeze: cannot unfreeze\n" });

		const error = await rejection(controller.thaw!(checkpoint));

		const guardRoot = fakes.callsTo("fsfreeze")[0]![1];
		assert.deepEqual(fakes.callsTo("fsfreeze"), [
			["--freeze", guardRoot],
			["--unfreeze", guardRoot],
			["--unfreeze", checkpoint.mountPoint],
			["--unfreeze", checkpoint.mountPoint],
		]);
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "io");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`The worktree at "${checkpoint.mountPoint}" may still be paused: unfreezing it failed (Failed to unfreeze "${checkpoint.mountPoint}": fsfreeze: cannot unfreeze). Run \`sudo fsfreeze --unfreeze ${checkpoint.mountPoint}\` to resume writes.`,
		);
	});
});

describe.skipIf(process.platform !== "linux")("trimming a worktree before a save that keeps it mounted", () => {
	const MiB = 1024 * 1024;

	/**
	 * The fstrim runs of a save that keeps the worktree mounted, where its image takes `imageBytes` on disk and its file
	 * system uses `usedBytes`. Its folder can't make quick copies, so the save is refused right after it trims.
	 */
	async function trimsOfSave(imageBytes: number, usedBytes: number): Promise<string[][]> {
		fakes.clearCalls();
		const checkpoint = checkpointedWorktree(noQuickCopyRoot);
		host.allocatedBytes.set(checkpoint.imagePath, imageBytes);
		host.usedBytes.set(checkpoint.mountPoint, usedBytes);
		const error = await rejection(
			withQuiescedImage(
				createDefaultMountController("linux"),
				checkpoint,
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => 1,
			),
		);
		assert.equal(error.code, "no-quick-copy", String(error));
		return fakes.callsTo("fstrim");
	}

	test.skipIf(noQuickCopyRoot === undefined)(
		"trims first only when the image takes 256 MiB or more beyond what its file system uses",
		async () => {
			assert.deepEqual(await trimsOfSave(300 * MiB + 256 * MiB - 4096, 300 * MiB), [], "less than 256 MiB of waste");
			const trims = await trimsOfSave(300 * MiB + 256 * MiB, 300 * MiB);
			assert.equal(trims.length, 1, "256 MiB of waste");
			assert.match(trims[0]![0]!, /^\/proc\/\d+\/fd\/\d+$/u);
		},
	);

	test("a worktree whose controller can't pause it is trimmed once before it is detached, whether or not the save may detach", async () => {
		for (const allowDetach of [true, false]) {
			fakes.clearCalls();
			const checkpoint = checkpointedWorktree();
			const linux = createDefaultMountController("linux");
			// Only what detaches and mounts the worktree: no pause, and no copy of its own.
			let mounted = true;
			const controller = {
				async mount(context: Parameters<typeof linux.mount>[0]) {
					await linux.mount(context);
					mounted = true;
				},
				async unmount(context: Parameters<typeof linux.unmount>[0]) {
					await linux.unmount(context);
					mounted = false;
				},
				isMounted: async () => mounted,
			};

			const outcome = await withQuiescedImage(
				controller,
				checkpoint,
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach },
				async () => 1,
			);

			assert.equal(outcome.value, 1, `allowDetach: ${allowDetach}`);
			assert.equal(fakes.callsTo("fstrim").length, 1, `allowDetach: ${allowDetach}`);
		}
	});
});

describe.skipIf(process.platform !== "linux")("flushing a worktree's writes before a checkpoint", () => {
	test("a write error the flush reports is kept beside the image and refuses the save with how to recover", async () => {
		const checkpoint = checkpointedWorktree();
		fakes.respond("sync", {
			code: 1,
			stderr: `sync: error syncing '${checkpoint.mountPoint}': Input/output error\n`,
		});
		// With the shared-memory folder not private and no runtime folder, the record is kept beside the image.
		vi.stubEnv("XDG_RUNTIME_DIR", "");
		host.notPrivate.add(dirname(worktreeWriteErrorDirs(checkpoint.imagePath)[0]!));

		const error = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));

		assert.ok(isSnapshotError(error) && error.code === "corrupt" && !error.retryable, String(error));
		assert.match(
			error.message,
			new RegExp(
				`^Writes to the worktree at "${regexpText(checkpoint.mountPoint)}" failed \\(sync: error syncing '${regexpText(checkpoint.mountPoint)}': Input/output error, \\d{4}-\\d\\d-\\d\\dT[^)]*\\), usually because the disk holding its image was full`,
				"u",
			),
		);
		assert.deepEqual(fakes.callsTo("fsfreeze"), [], "a worktree whose writes failed was paused");
		assert.deepEqual(fakes.callsTo("xfs_io"), []);
		const records = readdirSync(join(dirname(checkpoint.imagePath), ".atomic-write-errors"));
		assert.equal(records.length, 1);
		const record = JSON.parse(
			readFileSync(join(dirname(checkpoint.imagePath), ".atomic-write-errors", records[0]!), "utf8"),
		);
		assert.deepEqual(Object.keys(record).sort(), ["at", "detail", "mountId", "version"]);
		assert.equal(record.mountId, "377");
		assert.equal(record.detail, `sync: error syncing '${checkpoint.mountPoint}': Input/output error`);
	});

	test("a write error on a worktree the mount table doesn't list, or that can't be read, is kept with an unknown mount", async () => {
		vi.stubEnv("XDG_RUNTIME_DIR", "");
		for (const unreadable of [false, true]) {
			const checkpoint = checkpointedWorktree();
			fakes.respond("sync", { code: 1, stderr: "sync: error syncing: Input/output error\n" });
			host.notPrivate.add(dirname(worktreeWriteErrorDirs(checkpoint.imagePath)[0]!));
			host.mountinfo = "21 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n";
			if (unreadable) host.absent.add("/proc/self/mountinfo");

			const error = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));

			assert.ok(isSnapshotError(error) && error.code === "corrupt", String(error));
			const folder = join(dirname(checkpoint.imagePath), ".atomic-write-errors");
			const record = JSON.parse(readFileSync(join(folder, readdirSync(folder)[0]!), "utf8"));
			assert.equal(record.mountId, "unknown", `mount table unreadable: ${unreadable}`);
		}
	});

	test("records only the first line of what sync printed, past blank lines, on standard error or else standard output", async () => {
		vi.stubEnv("XDG_RUNTIME_DIR", "");
		for (const [reply, detail] of [
			[
				{ code: 1, stderr: "\n  sync: error syncing: Input/output error\nsync: more\r\n" },
				"sync: error syncing: Input/output error",
			],
			[{ code: 1, stdout: "\n\nsync: only on standard output\n" }, "sync: only on standard output"],
		] as const) {
			const checkpoint = checkpointedWorktree();
			host.notPrivate.add(dirname(worktreeWriteErrorDirs(checkpoint.imagePath)[0]!));
			fakes.respond("sync", reply);
			await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
			const folder = join(dirname(checkpoint.imagePath), ".atomic-write-errors");
			const record = JSON.parse(readFileSync(join(folder, readdirSync(folder)[0]!), "utf8"));
			assert.equal(record.detail, detail);
		}
	});

	test.skipIf(noQuickCopyRoot === undefined)("a flush that can't run at all doesn't stop the checkpoint", async () => {
		// Without quick copies the checkpoint ends at the copy, after it paused the worktree.
		const checkpoint = checkpointedWorktree(noQuickCopyRoot);
		rmSync(join(fakes.dir, "sync"));
		await withOnlyFakesOnPath(async () => {
			await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
		});
		assert.deepEqual(
			fakes.callsTo("fsfreeze").map(([flag]) => flag),
			["--freeze", "--unfreeze"],
			"the checkpoint went on to pause the worktree",
		);
	});

	test("a stopped checkpoint stops waiting for the flush", { timeout: 20_000 }, async () => {
		const checkpoint = checkpointedWorktree();
		fakes.respond("sync", { sleepSeconds: 30 });
		const stop = new AbortController();
		const stopped = rejection(
			createDefaultMountController("linux").checkpoint!({ ...checkpoint, signal: stop.signal }),
		);
		// The fake records its run before it starts to wait, so the checkpoint is waiting for the flush from here on.
		await vi.waitFor(() => assert.deepEqual(fakes.callsTo("sync"), [["-f", checkpoint.mountPoint]]), {
			timeout: 10_000,
			interval: 20,
		});
		const abortedAt = performance.now();
		stop.abort(new Error("stopped by the test"));
		const error = await stopped;
		assert.equal(error.message, "stopped by the test");
		assert.ok(
			performance.now() - abortedAt < 10_000,
			`the checkpoint waited ${Math.round(performance.now() - abortedAt)} ms after the abort`,
		);
		assert.deepEqual(fakes.callsTo("fsfreeze"), []);
	});

	/** Whether a process with `pid` exists, one that exited and wasn't waited for yet included. */
	function processExists(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ESRCH";
		}
	}

	/**
	 * Stops a checkpoint whose flush (`sync`) answers with `reply` and leaves a process holding its output, once
	 * `flushing` says the flush is where the case needs it, and returns how long the checkpoint took to stop.
	 */
	async function stoppedCheckpointMs(reply: FakeReply, flushing: () => boolean): Promise<number> {
		const checkpoint = checkpointedWorktree();
		fakes.respond("sync", { ...reply, leftBehindSeconds: 30 });
		const stop = new AbortController();
		const stopped = rejection(
			createDefaultMountController("linux").checkpoint!({ ...checkpoint, signal: stop.signal }),
		);
		await vi.waitFor(() => assert.ok(fakes.leftBehind("sync").length === 1 && flushing()), {
			timeout: 10_000,
			interval: 20,
		});
		const abortedAt = performance.now();
		stop.abort(new Error("stopped by the test"));
		const error = await stopped;
		assert.equal(error.message, "stopped by the test");
		assert.deepEqual(fakes.callsTo("fsfreeze"), []);
		return performance.now() - abortedAt;
	}

	test("a stopped checkpoint stops waiting for the flush, though a process the flush started still holds its output", {
		timeout: 20_000,
	}, async () => {
		const waited = await stoppedCheckpointMs({ sleepSeconds: 30 }, () => true);
		assert.ok(waited < 10_000, `the checkpoint waited ${Math.round(waited)} ms after the abort`);
	});

	test("a checkpoint stopped after its flush exited stops waiting, though a process the flush started still holds its output", {
		timeout: 20_000,
	}, async () => {
		// The flush answers at once, and the stop comes once its process is gone: this process has seen it exit.
		const waited = await stoppedCheckpointMs({}, () => {
			const [flush] = fakes.ended("sync");
			return flush !== undefined && !processExists(flush);
		});
		assert.ok(waited < 10_000, `the checkpoint waited ${Math.round(waited)} ms after the abort`);
	});

	test.skipIf(process.getuid?.() === 0)(
		"with nowhere to keep the record, the worktree's file system is stopped instead, or else the error says only this process knows",
		async () => {
			const checkpoint = checkpointedWorktree();
			fakes.respond("sync", { code: 1 });
			const savedRuntime = process.env.XDG_RUNTIME_DIR;
			delete process.env.XDG_RUNTIME_DIR;
			host.notPrivate.add(dirname(worktreeWriteErrorDirs(checkpoint.imagePath)[0]!));
			chmodSync(dirname(checkpoint.imagePath), 0o500);
			try {
				const stopped = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
				assert.match(stopped.message, /^Writes to the worktree at .* failed \(sync exited 1, /u);
				assert.doesNotMatch(stopped.message, /could neither record/u);
				assert.deepEqual(fakes.callsTo("xfs_io"), [["-x", "-c", "shutdown", checkpoint.mountPoint]]);
				// Kept nowhere, the error is still known to this process: its next save of this mount is refused.
				await assert.rejects(
					assertNoWorktreeWriteErrorSinceMount(checkpoint.imagePath, checkpoint.mountPoint),
					(error) => isSnapshotError(error) && error.code === "corrupt" && /sync exited 1/u.test(error.message),
				);

				fakes.respond("xfs_io", { code: 1, stderr: "xfs_io: shutdown failed\n" });
				const unrecorded = await rejection(createDefaultMountController("linux").checkpoint!(checkpoint));
				assert.ok(isSnapshotError(unrecorded) && unrecorded.code === "corrupt" && !unrecorded.retryable);
				assert.ok(
					unrecorded.message.endsWith(
						" Atomic could neither record this error nor stop the worktree's file system, so only this process knows about it: don't save this worktree from another Atomic until it is mounted again.",
					),
					unrecorded.message,
				);
			} finally {
				chmodSync(dirname(checkpoint.imagePath), 0o700);
				if (savedRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
				else process.env.XDG_RUNTIME_DIR = savedRuntime;
			}
		},
	);
});

describe.skipIf(process.platform !== "linux")("what the Linux controller reads from the system", () => {
	test("a mount point whose name has a space is found in the mount table, which writes the space as \\040", async () => {
		const dir = makeTempDir();
		const mountPoint = join(dir, "my worktree");
		mkdirSync(mountPoint);
		host.mountinfo = [
			"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
			`377 22 7:7 / ${mountPoint.replaceAll(" ", "\\040")} rw,noatime shared:300 - xfs /dev/loop9 rw,nouuid`,
			"",
		].join("\n");
		const controller = createDefaultMountController("linux");
		const worktree = { imagePath: join(dir, "worktree.img"), mountPoint };

		assert.equal(await controller.isMounted!(mountPoint), true);
		await controller.mount(context(worktree));
		assert.deepEqual(fakes.callsTo("sh"), [
			["-c", 'PATH=/usr/bin:/bin; printf 0 > "$1"', "sh", "/sys/fs/xfs/loop9/error/metadata/ENOSPC/max_retries"],
		]);
		await controller.unmount(context(worktree));
		assert.deepEqual(fakes.callsTo("umount"), [[mountPoint]]);
	});

	test("a mount point that is gone from the disk is still found in the mount table under the path it was given as", async () => {
		const dir = makeTempDir();
		const mountPoint = join(dir, "gone");
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, "");
		host.mountinfo = [
			"22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
			`377 22 7:7 / ${mountPoint} rw,noatime shared:300 - xfs /dev/loop9 rw,nouuid`,
			"",
		].join("\n");
		// A write error from an earlier mount (999) no longer counts once the current mount (377) is known.
		const records = join(dir, "records");
		const earlier = { version: 1 as const, mountId: "999", at: "2026-12-05T00:00:00Z", detail: "EIO" };
		assert.equal(await persistWorktreeWriteError(imagePath, earlier, [records]), true);
		await assertNoWorktreeWriteErrorSinceMount(imagePath, mountPoint, [records]);
		assert.deepEqual(readdirSync(records), []);
	});

	test("the image mounted at a folder is the loop device's backing file, the last mount there wins, and other sources name themselves", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, "");
		const linkToImage = join(dir, "image-link.img");
		symlinkSync(imagePath, linkToImage);
		const mountPoint = join(dir, "wt");
		mkdirSync(mountPoint);
		host.loops = { loop4: `${linkToImage}\n`, loop5: "\n" };
		const devFor = (source: string): string => {
			const loop = /^\/dev\/loop(\d+)$/u.exec(source);
			if (loop) return `7:${loop[1]}`;
			if (source === "/dev/loop4p1") return "259:1";
			return "8:17";
		};
		const table = (...sources: string[]) =>
			[
				"",
				...sources.map(
					(source, index) => `${380 + index} 22 ${devFor(source)} / ${mountPoint} rw - xfs ${source} rw`,
				),
				"",
			].join("\n");
		const controller = createDefaultMountController("linux");

		host.mountinfo = table("/dev/loop4");
		assert.equal(await controller.mountedImagePath!(mountPoint), imagePath, "the backing file, resolved");
		host.mountinfo = table("/dev/loop4", "/dev/sdb1");
		assert.equal(await controller.mountedImagePath!(mountPoint), "/dev/sdb1", "the mount on top");
		host.mountinfo = table("/dev/loop5");
		assert.equal(
			await controller.mountedImagePath!(mountPoint),
			"loop-device:7:5",
			"a loop device with no backing file returns the unknown loop sentinel rather than a device-node path",
		);
		host.mountinfo = table("/dev/loop4p1");
		assert.equal(await controller.mountedImagePath!(mountPoint), "/dev/loop4p1", "a partition isn't the image");
		host.mountinfo = table("/srv/images/dev/loop4");
		assert.equal(
			await controller.mountedImagePath!(mountPoint),
			"/srv/images/dev/loop4",
			"a source that only ends like a loop device isn't one",
		);
		host.loops = { loop4: `${join(dir, "gone.img")}\n` };
		host.mountinfo = table("/dev/loop4");
		assert.equal(await controller.mountedImagePath!(mountPoint), join(dir, "gone.img"), "a backing file that's gone");
		host.mountinfo = table();
		assert.equal(await controller.mountedImagePath!(mountPoint), undefined);
		assert.equal(await controller.isMounted!(mountPoint), false);
	});

	test("lists the loop devices whose backing file is the image, under its real path or as written, deleted or not", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, "");
		const viaLink = join(dir, "link.img");
		symlinkSync(imagePath, viaLink);
		host.blockDevices = ["sda", "loop0", "loop1", "loop2", "loop3", "xloop4", "loop5p1", "nbd0"];
		host.loops = {
			loop0: `${imagePath}\n`,
			loop1: `${imagePath} (deleted)\n`,
			loop2: `${dir}/other.img\n`,
			loop3: `${imagePath} (deleted) copy\n`,
			xloop4: `${imagePath}\n`,
			loop5p1: `${imagePath}\n`,
		};
		const controller = createDefaultMountController("linux");
		assert.deepEqual(await controller.attachedDevices!(viaLink), ["/dev/loop0", "/dev/loop1"]);
		// Attached under the path it was given as, not its real path.
		host.loops = { loop0: `${viaLink}\n` };
		host.blockDevices = ["loop0"];
		assert.deepEqual(await controller.attachedDevices!(viaLink), ["/dev/loop0"]);
		// Only a " (deleted)" at the end is the kernel's: one inside the image's own name is part of it.
		const oddName = join(dir, "odd (deleted) name.img");
		writeFileSync(oddName, "");
		host.loops = { loop0: `${oddName}\n` };
		assert.deepEqual(await controller.attachedDevices!(oddName), ["/dev/loop0"]);
		// An image that is gone is matched by the path it was attached under.
		rmSync(imagePath);
		host.loops = { loop0: `${viaLink}\n` };
		host.blockDevices = ["loop0"];
		assert.deepEqual(await controller.attachedDevices!(viaLink), ["/dev/loop0"]);
	});

	test("finds the image on a loop device with a number of more than one digit", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, "");
		host.blockDevices = ["loop12"];
		host.loops = { loop12: `${imagePath}\n` };
		assert.deepEqual(await createDefaultMountController("linux").attachedDevices!(imagePath), ["/dev/loop12"]);
	});
});

describe.skipIf(process.platform !== "linux")("telling whether this process can mount images", () => {
	test("says what this process lacks, in one sentence, and not as something to retry", () => {
		const loop = linuxMountBlocker({
			isRoot: true,
			sudoAvailable: false,
			hasLoopControl: false,
			capEff: ~0n,
			capBnd: ~0n,
		});
		assert.equal(
			loop?.message,
			`Linux disk-image snapshots mount the worktree from a disk image, which needs a loop device (/dev/loop-control); this process has no access to it, as in a container started without extra privileges, so it can't mount disk images. ${CONTAINER_MOUNT_FIX}`,
		);
		assert.equal(loop?.retryable, false);
		const both = linuxMountBlocker({
			isRoot: true,
			sudoAvailable: false,
			hasLoopControl: false,
			capEff: 0n,
			capBnd: 0n,
		});
		assert.match(
			both?.message ?? "",
			/needs a loop device \(\/dev\/loop-control\) and the CAP_SYS_ADMIN capability; this process has no access to them,/u,
		);
		const noSudo = linuxMountBlocker({
			isRoot: false,
			sudoAvailable: false,
			hasLoopControl: true,
			capEff: 0n,
			capBnd: ~0n,
		});
		assert.equal(noSudo?.code, "privileges");
		assert.equal(
			noSudo?.message,
			"Linux disk-image mount requires root privileges (or CAP_SYS_ADMIN). Run with sudo, configure snapshots.mountHelper, or supply a custom mountController hook.",
		);
		assert.equal(
			linuxMountBlocker({ isRoot: false, sudoAvailable: true, hasLoopControl: true, capEff: 0n, capBnd: ~0n }),
			undefined,
			"through sudo the bounding set counts, not this process's own capabilities",
		);
	});
});

describe.skipIf(process.platform !== "linux")("keeping a worktree's write errors", () => {
	test("makes the record folder, and the folders above it, private to this user", async () => {
		const dir = makeTempDir();
		const dirs = [join(dir, "missing-parent", "records")];
		const record = { version: 1 as const, mountId: "377", at: "2026-12-05T00:00:00Z", detail: "EIO" };
		assert.equal(await persistWorktreeWriteError(join(dir, "worktree.img"), record, dirs), true);
		assert.equal(statSync(dirs[0]!).mode & 0o777, 0o700);
		assert.equal(readdirSync(dirs[0]!).length, 1);
		assert.equal(
			statSync(join(dirs[0]!, readdirSync(dirs[0]!)[0]!)).mode & 0o777,
			0o600,
			"the record is private too",
		);
	});

	test("keeps records in shared memory, in the runtime folder when there is one, and beside the image", () => {
		const uid = String(process.getuid!());
		vi.stubEnv("XDG_RUNTIME_DIR", "");
		assert.deepEqual(worktreeWriteErrorDirs("/images/worktree.img"), [
			`/dev/shm/atomic-${uid}/worktree-write-errors`,
			"/images/.atomic-write-errors",
		]);
		vi.stubEnv("XDG_RUNTIME_DIR", "/run/user/1000");
		assert.deepEqual(worktreeWriteErrorDirs("/images/worktree.img"), [
			`/dev/shm/atomic-${uid}/worktree-write-errors`,
			"/run/user/1000/atomic/worktree-write-errors",
			"/images/.atomic-write-errors",
		]);
	});

	test("a write error refuses the save with how to unmount the worktree and mount it again, on its chain when it has one", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		const mountPoint = join(dir, "wt");
		const records = join(dir, "records");
		const record = {
			version: 1 as const,
			mountId: "unknown",
			at: "2026-12-05T00:00:00Z",
			detail: "sync: error syncing: Input/output error",
		};
		assert.equal(await persistWorktreeWriteError(imagePath, record, [records]), true);
		const refusal = async (chain?: string) =>
			await rejection(assertNoWorktreeWriteErrorSinceMount(imagePath, mountPoint, [records], chain));
		const said = (restore: string) =>
			`Writes to the worktree at "${mountPoint}" failed (sync: error syncing: Input/output error, 2026-12-05T00:00:00Z), ` +
			"usually because the disk holding its image was full, so files changed since then may be incomplete. Atomic doesn't " +
			"save it while this mount is in use. Free up disk space, close programs that use the worktree, and unmount it " +
			`(\`sudo umount ${mountPoint}\`). Then mount it again with \`${restore} --into ${mountPoint}\` and \`cd ${mountPoint}\` ` +
			`to save what the disk really holds, or discard the changes since the last save with \`${restore} --force --into ${mountPoint}\`.`;

		const error = await refusal();
		assert.ok(isSnapshotError(error) && error.code === "corrupt" && !error.retryable, String(error));
		assert.equal(error.message, said(`cd ${dir} && atomic snapshots restore`));
		assert.equal((await refusal("wt-chain")).message, said(`cd ${dir} && atomic snapshots restore --chain wt-chain`));
	});

	test("off Linux, a save isn't refused for a write error kept for the image", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		const records = join(dir, "records");
		const record = { version: 1 as const, mountId: "unknown", at: "2026-12-05T00:00:00Z", detail: "EIO" };
		assert.equal(await persistWorktreeWriteError(imagePath, record, [records]), true);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
		try {
			await assertNoWorktreeWriteErrorSinceMount(imagePath, join(dir, "wt"), [records]);
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
		assert.equal(readdirSync(records).length, 1, "the record is left alone");
	});

	test("leaves an unreadable write-error record file untouched when no valid record is read", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		const records = join(dir, "records");
		const record = { version: 1 as const, mountId: "377", at: "2026-12-05T00:00:00Z", detail: "EIO" };
		assert.equal(await persistWorktreeWriteError(imagePath, record, [records]), true);
		const [name] = readdirSync(records);
		writeFileSync(join(records, name!), "not-json\n");

		await assertNoWorktreeWriteErrorSinceMount(imagePath, join(dir, "wt"), [records]);

		assert.equal(existsSync(join(records, name!)), true, "no valid record means no clear sweep runs");
	});

	test("syncLinuxWorktree returns false off Linux and when sync can't be started", async () => {
		const worktree = mountedWorktree();
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
		try {
			assert.equal(await syncLinuxWorktree(context(worktree)), false);
		} finally {
			Object.defineProperty(process, "platform", platform);
		}

		writeFileSync(join(fakes.dir, "sync"), "#!/nonexistent/atomic-test-interp\n", { mode: 0o755 });
		await withOnlyFakesOnPath(async () => {
			assert.equal(await syncLinuxWorktree(context(worktree)), false);
		});
	});

	test("keeps no record through a link in place of its folder", async () => {
		const dir = makeTempDir();
		const elsewhere = join(dir, "elsewhere");
		mkdirSync(elsewhere, { mode: 0o700 });
		mkdirSync(join(dir, "parent"), { mode: 0o700 });
		symlinkSync(elsewhere, join(dir, "parent", "records"));
		const record = { version: 1 as const, mountId: "377", at: "2026-12-05T00:00:00Z", detail: "EIO" };

		assert.equal(
			await persistWorktreeWriteError(join(dir, "worktree.img"), record, [join(dir, "parent", "records")]),
			false,
		);
		assert.deepEqual(readdirSync(elsewhere), []);
	});

	test("a record that can't be put in place in one folder leaves nothing there, and is kept in the next", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		const [first, second] = [join(dir, "first"), join(dir, "second")];
		const record = { version: 1 as const, mountId: "377", at: "2026-12-05T00:00:00Z", detail: "EIO" };
		assert.equal(await persistWorktreeWriteError(imagePath, record, [first]), true);
		const name = readdirSync(first)[0]!;
		// A folder that isn't empty where the record goes, so it can't replace it.
		rmSync(join(first, name));
		mkdirSync(join(first, name, "in-the-way"), { recursive: true });

		assert.equal(await persistWorktreeWriteError(imagePath, record, [first, second]), true);

		assert.deepEqual(readdirSync(first), [name]);
		assert.deepEqual(readdirSync(second), [name]);
	});

	test("keeps no record where the folder is a file, or belongs to another account", async () => {
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		const record = { version: 1 as const, mountId: "377", at: "2026-12-05T00:00:00Z", detail: "EIO" };
		writeFileSync(join(dir, "a-file"), "");
		assert.equal(await persistWorktreeWriteError(imagePath, record, [join(dir, "a-file")]), false);
		const others = join(dir, "others", "records");
		mkdirSync(others, { recursive: true, mode: 0o700 });
		host.owners.set(others, { uid: process.getuid!() + 1, gid: process.getgid!() });
		assert.equal(await persistWorktreeWriteError(imagePath, record, [others]), false);
		host.owners.set(join(dir, "others"), { uid: process.getuid!() + 1, gid: process.getgid!() });
		host.owners.delete(others);
		assert.equal(await persistWorktreeWriteError(imagePath, record, [others]), false);
		assert.deepEqual(readdirSync(others), []);
	});

	test("reads only well-formed records, giving a record without a time an empty one", async () => {
		// The folder isn't in the mount table, so any record read counts against it.
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		const mountPoint = join(dir, "wt");
		const records = join(dir, "records");
		const record = { version: 1 as const, mountId: "377", at: "2026-12-05T00:00:00Z", detail: "EIO" };
		assert.equal(await persistWorktreeWriteError(imagePath, record, [records]), true);
		const file = join(records, readdirSync(records)[0]!);
		await assert.rejects(
			assertNoWorktreeWriteErrorSinceMount(imagePath, mountPoint, [records]),
			(error) =>
				error instanceof Error && error.message.includes("failed (EIO, 2026-12-05T00:00:00Z), usually because"),
		);
		for (const broken of [
			{ ...record, version: 2 },
			{ ...record, mountId: 377 },
			{ ...record, detail: ["EIO"] },
			{ version: 1, mountId: "377" },
		]) {
			writeFileSync(file, JSON.stringify(broken));
			await assertNoWorktreeWriteErrorSinceMount(imagePath, mountPoint, [records]);
		}
		writeFileSync(file, JSON.stringify({ version: 1, mountId: "377", detail: "EIO" }));
		await assert.rejects(
			assertNoWorktreeWriteErrorSinceMount(imagePath, mountPoint, [records]),
			(error) => error instanceof Error && error.message.includes("failed (EIO, ), usually because"),
		);
	});
});

describe.skipIf(process.platform !== "linux")(
	"refusing, before anything is made, a host that can't mount images",
	() => {
		async function refusalOfCreate(controller: Awaited<ReturnType<typeof freshController>>): Promise<string> {
			const dir = makeTempDir();
			const error = await rejection(
				controller.createImage!({
					imagePath: join(dir, "worktree.img"),
					sizeBytes: 4 * 1024 * 1024,
					format: "xfs-raw",
				}),
			);
			assert.deepEqual(readdirSync(dir), [], "something was made on a host that can't mount it");
			// The fresh module has its own error class, so the refusal is told by its code.
			assert.equal(error.code, "privileges", String(error));
			assert.equal(error.retryable, false);
			return error.message;
		}

		test("through sudo, a host whose capability bounding set lacks CAP_SYS_ADMIN is refused, whatever this process holds", async () => {
			host.status = "Name:\tnode\nCapEff:\t000001ffffffffff\nCapBnd:\t00000000a80425fb\n";
			assert.match(
				await refusalOfCreate(await freshController()),
				/which needs the CAP_SYS_ADMIN capability; this process has no access to it,/u,
			);
		});

		test("as root, the capabilities this process holds decide, not the bounding set", async () => {
			vi.spyOn(process, "getuid").mockReturnValue(0);
			host.status = "Name:\tnode\nCapEff:\t00000000a80425fb\nCapBnd:\t000001ffffffffff\n";
			assert.match(await refusalOfCreate(await freshController()), /CAP_SYS_ADMIN/u);
			host.status = "Name:\tnode\nCapEff:\t000001ffffffffff\nCapBnd:\t00000000a80425fb\n";
			const dir = makeTempDir();
			await (await freshController()).createImage!({
				imagePath: join(dir, "worktree.img"),
				sizeBytes: 4 * 1024 * 1024,
				format: "xfs-raw",
			});
			assert.deepEqual(readdirSync(dir), ["worktree.img"]);
		});

		test("a host without a loop device is refused, and capabilities it can't read aren't held against it", async () => {
			host.noLoopControl = true;
			host.status = "Name:\tnode\n";
			const message = await refusalOfCreate(await freshController());
			assert.match(message, /which needs a loop device \(\/dev\/loop-control\); this process has no access to it,/u);
		});

		test("without root or sudo, mounting is refused with what to do", async () => {
			rmSync(join(fakes.dir, "sudo"));
			await withOnlyFakesOnPath(async () => {
				assert.equal(
					await refusalOfCreate(await freshController()),
					"Linux disk-image mount requires root privileges (or CAP_SYS_ADMIN). Run with sudo, configure snapshots.mountHelper, or supply a custom mountController hook.",
				);
			});
		});

		test("a user sudo won't run commands for without a password is refused the same way", async () => {
			writeFileSync(join(fakes.dir, "sudo"), "#!/bin/sh\necho 'sudo: a password is required' >&2\nexit 1\n");
			assert.equal(
				await refusalOfCreate(await freshController()),
				"Linux disk-image mount requires root privileges (or CAP_SYS_ADMIN). Run with sudo, configure snapshots.mountHelper, or supply a custom mountController hook.",
			);
		});

		test("as root, mounts without sudo", async () => {
			vi.spyOn(process, "getuid").mockReturnValue(0);
			vi.spyOn(process, "getgid").mockReturnValue(0);
			rmSync(join(fakes.dir, "sudo"));
			const worktree = mountedWorktree();
			await withOnlyFakesOnPath(async () => {
				await (await freshController()).mount(context(worktree));
			});
			assert.deepEqual(fakes.callsTo("mount"), [
				["-w", "-o", "loop,nouuid,nosuid,nodev,noatime", worktree.imagePath, worktree.mountPoint],
			]);
		});

		test("looks for sudo once, and a sudo installed afterwards is used only once Atomic restarts", async () => {
			const worktree = mountedWorktree();
			const controller = await freshController();
			const fakeSudo = readFileSync(join(fakes.dir, "sudo"));
			rmSync(join(fakes.dir, "sudo"));
			await withOnlyFakesOnPath(async () => {
				const refusal = await rejection(controller.unmount(context(worktree)));
				assert.equal(refusal.code, "privileges");
				assert.equal(refusal.retryable, false);
				assert.equal(
					refusal.message,
					`Linux disk-image unmount "${worktree.mountPoint}" requires root privileges (or CAP_SYS_ADMIN). Run with sudo, configure snapshots.mountHelper, or supply a custom mountController hook.`,
				);

				writeFileSync(join(fakes.dir, "sudo"), fakeSudo, { mode: 0o755 });
				assert.equal((await rejection(controller.unmount(context(worktree)))).message, refusal.message);
			});
			assert.deepEqual(fakes.callsTo("umount"), []);
		});

		test("a sudo that can't be started is refused and remembered until Atomic restarts", async () => {
			const worktree = mountedWorktree();
			const controller = await freshController();
			const fakeSudo = readFileSync(join(fakes.dir, "sudo"));
			writeFileSync(join(fakes.dir, "sudo"), "#!/nonexistent/atomic-test-interp\n", { mode: 0o755 });
			const refusal = await rejection(controller.unmount(context(worktree)));
			assert.equal(refusal.code, "privileges");

			writeFileSync(join(fakes.dir, "sudo"), fakeSudo, { mode: 0o755 });
			assert.equal((await rejection(controller.unmount(context(worktree)))).message, refusal.message);
			assert.deepEqual(fakes.callsTo("umount"), []);
		});
	},
);

describe.skipIf(process.platform !== "linux")("a loop mount a container's setup refuses", () => {
	// The words a person reads to fix the container, written out rather than taken from the code.
	const flags =
		"Run the container with --privileged, or with --cap-add SYS_ADMIN --device /dev/loop-control " +
		"--device /dev/loop0 --device /dev/loop1 --device /dev/loop2 --device /dev/loop3 --device /dev/loop4 " +
		"--device /dev/loop5 --device /dev/loop6 --device /dev/loop7 --security-opt apparmor=unconfined; " +
		"or set snapshots.mountHelper to a helper on the host that mounts the images.";
	const permissionDenied = "mount: /wt: mount failed: Unknown error 5005.";

	async function mountFailure(detail: string): Promise<Error & { code?: string }> {
		const worktree = mountedWorktree();
		fakes.respond("mount", { code: 32, stderr: `${detail}\n` });
		return await rejection(createDefaultMountController("linux").mount(context(worktree)));
	}

	test("a container is told by its container variable, or by the file Docker or Podman leaves at the root", async () => {
		const noLoopNodes = "mount: /wt: failed to setup loop device for /images/worktree.img.";
		vi.stubEnv("container", "");
		host.absent.add("/.dockerenv");
		host.absent.add("/run/.containerenv");
		assert.equal((await mountFailure(noLoopNodes)).code, "io", "an empty container variable and no marker file");
		for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
			host.absent.delete(marker);
			host.present.add(marker);
			const refusal = await mountFailure(noLoopNodes);
			assert.equal(refusal.code, "privileges", marker);
			assert.match(refusal.message, /^This container has /u);
			host.present.delete(marker);
			host.absent.add(marker);
		}
	});

	test("an AppArmor profile in force refuses mounts, read from either place the kernel shows it", async () => {
		vi.stubEnv("container", "docker");
		const blocked = (profile: string) =>
			`This container's AppArmor profile (${profile}) blocks mounts, so mount was refused the worktree image (${permissionDenied}); Docker's default profile does this even with --cap-add SYS_ADMIN. ${flags}`;
		host.files.set("/proc/self/attr/apparmor/current", "docker-default (enforce)\0\n");
		assert.equal((await mountFailure(permissionDenied)).message, blocked("docker-default"));
		host.files.delete("/proc/self/attr/apparmor/current");
		host.absent.add("/proc/self/attr/apparmor/current");
		host.files.set("/proc/self/attr/current", "lxc-container-default-cgns (enforce)\n");
		assert.equal((await mountFailure(permissionDenied)).message, blocked("lxc-container-default-cgns"));
		for (const label of [
			"unconfined",
			"docker-default (complain)",
			"my docker-default (enforce)",
			"docker-default (enforce) extra",
		]) {
			host.files.set("/proc/self/attr/current", `${label}\n`);
			assert.equal((await mountFailure(permissionDenied)).code, "io", label);
		}
	});

	test("a read-only refusal of any loop device is the AppArmor refusal, even where no profile can be read", async () => {
		vi.stubEnv("container", "docker");
		host.absent.add("/proc/self/attr/apparmor/current");
		host.absent.add("/proc/self/attr/current");
		const readOnly = "mount: /wt: cannot mount /dev/loop12 read-only.";
		assert.equal(
			(await mountFailure(readOnly)).message,
			`This container's AppArmor profile blocks mounts, so mount was refused the worktree image (${readOnly}); Docker's default profile does this even with --cap-add SYS_ADMIN. ${flags}`,
		);
	});

	test("quotes the first line of mount's error, without the spaces after it", async () => {
		vi.stubEnv("container", "docker");
		const refusal = await mountFailure(
			"mount: /wt: failed to setup loop device for /images/worktree.img.  \nmount: more about it",
		);
		assert.equal(refusal.code, "privileges");
		assert.ok(
			refusal.message.includes("(mount: /wt: failed to setup loop device for /images/worktree.img.)"),
			refusal.message,
		);
	});

	test("only mount's own errors are read as a container's refusal: another command's failure is reported as it is", async () => {
		vi.stubEnv("container", "docker");
		host.files.set("/proc/self/attr/apparmor/current", "docker-default (enforce)\n");
		const worktree = mountedWorktree();
		fakes.respond("umount", { code: 32, stderr: "umount: /wt: not mounted.\n" });

		const error = await rejection(createDefaultMountController("linux").unmount(context(worktree)));

		assert.equal(error.message, `Failed to unmount "${worktree.mountPoint}": umount: /wt: not mounted.`);
	});
});

/** `text` with the characters a regular expression gives meaning escaped. */
function regexpText(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

describe.skipIf(process.platform !== "linux")("the disk behind an image folder that is itself a file", () => {
	/** A folder whose file system is loop device 9, backed by `backing` (a file in another temporary folder). */
	function loopBackedFolder(backing = "disk.img"): { readonly folder: string; readonly backingFile: string } {
		const folder = makeTempDir();
		const outside = makeTempDir();
		const backingFile = join(outside, backing);
		writeFileSync(backingFile, "");
		host.mountinfo = `21 1 8:1 / / rw - ext4 /dev/sda1 rw\n500 21 7:9 / ${folder} rw - xfs /dev/loop9 rw\n`;
		host.loops = { loop9: `${backingFile}\n` };
		// The disk holding the file has less room than the folder's own file system shows.
		host.freeBytes.set(outside, 1024 * 1024);
		return { folder, backingFile };
	}

	test("is the loop device's backing file, read as text and trimmed, and none for an empty one or another device", async () => {
		const { folder, backingFile } = loopBackedFolder();
		assert.equal(await loopBackingFile(join(folder, "images")), backingFile);
		host.loops = { loop9: "\n" };
		assert.equal(await loopBackingFile(folder), undefined);
		host.loops = { loop8: `${backingFile}\n` };
		assert.equal(await loopBackingFile(folder), undefined);
	});

	test("refuses an image its disk can't hold, naming that disk and the file the folder is stored in", async () => {
		const { folder, backingFile } = loopBackedFolder();

		const error = await rejection(assertImageHostRoom(folder, 2 ** 50));

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "image-too-large");
		assert.equal(error.retryable, false);
		assert.match(
			error.message,
			new RegExp(
				`^Not enough free disk space for a 1048576 GiB worktree image in "${regexpText(folder)}": that folder is stored in the file "${regexpText(backingFile)}", and the disk holding it \\("${regexpText(dirname(backingFile))}"\\) needs .+ free \\(the image's full size plus 1 GiB spare\\), and .+ is free\\. When that disk fills up, the worktree's writes are lost without an error\\. Free up space on that disk, or set snapshots\\.imageDir to a folder on a disk with room\\.$`,
				"u",
			),
		);
	});

	test("refuses a save whose writes its disk can't hold, naming that disk and the file", async () => {
		const { folder, backingFile } = loopBackedFolder();
		const image = join(folder, "worktree.img");
		// An image that has 64 KiB written: a save may write that much, which with the spare is more than the 1 MiB free.
		writeFileSync(image, Buffer.alloc(64 * 1024, 1));

		const error = await rejection(assertSaveRoom(image, 2 ** 50, "linux"));

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "no-space");
		assert.equal(error.retryable, false);
		assert.match(
			error.message,
			new RegExp(
				`^Not enough free disk space to save the worktree image "${regexpText(image)}": its folder is stored in the file "${regexpText(backingFile)}", and a save needs .+ free on the disk holding it \\("${regexpText(dirname(backingFile))}"\\) \\(what it may write, up to the image's used size and snapshots\\.maxDiffBytes, plus 1 GiB spare\\), and .+ is free\\. Nothing was saved\\. When that disk fills up, the worktree's writes are lost without an error\\. Free up space on that disk\\.$`,
				"u",
			),
		);
	});
});

describe("the disk an image folder is on", () => {
	test("refuses an image it can't hold, with what it needs and has", async () => {
		const folder = makeTempDir();

		const error = await rejection(assertImageHostRoom(folder, 2 ** 50));

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "image-too-large");
		assert.equal(error.retryable, false);
		assert.match(
			error.message,
			/^Not enough free disk space for a 1048576 GiB worktree image in ".+": it needs .+ free \(the image's full size plus 1 GiB spare\), and .+ is free\. The image takes disk space as the worktree fills, and a full disk stops the worktree's writes\. Free up space on that disk, or set snapshots\.imageDir to a folder on a disk with room\.$/u,
		);
	});

	test("refuses, on macOS, a save whose writes it can't hold, before detaching anything", async () => {
		const folder = makeTempDir();
		const image = join(folder, "worktree.sparseimage");
		writeFileSync(image, Buffer.alloc(64 * 1024, 1));
		host.freeBytes.set(folder, 1024 * 1024);

		const error = await rejection(assertSaveRoom(image, 2 ** 50, "darwin"));

		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "no-space");
		assert.equal(error.retryable, false);
		assert.match(
			error.message,
			/^Not enough free disk space to save the worktree image ".+": a save needs .+ free in ".+" \(what it may write, up to the image's used size and snapshots\.maxDiffBytes, plus 1 GiB spare\), and .+ is free\. Nothing was saved or detached\. Free up space on that disk, or set snapshots\.imageDir to a folder on a disk with room\.$/u,
		);
	});
});

describe.skipIf(process.platform !== "linux")(
	"built-in Linux tri-state mount lookup and /proc/self/mountinfo escape handling",
	() => {
		test("reports unknown (not detached) on /proc/self/mountinfo read failure, decodes backslash escapes, and fails closed in snapshotHead", async () => {
			const root = makeTempDir();
			const wt = join(root, "dir a\\b");
			mkdirSync(wt, { recursive: true });
			const imageDir = join(root, "images");
			const storeDir = join(root, "store");
			const agentDir = join(root, "agent");
			mkdirSync(imageDir, { recursive: true });
			mkdirSync(storeDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const { worktreeId, stateDir } = await resolveWorktreeStateDir(imageDir, wt);
			mkdirSync(stateDir, { recursive: true });
			const imagePath = join(stateDir, "worktree.img");
			writeFileSync(imagePath, Buffer.alloc(4096, 1));
			const stamp = await readBackingFileStamp(imagePath);
			await writeChainMarker(stateDir, {
				version: 2,
				worktreeId,
				chain: "linux-probe",
				storageUrl: pathToFileURL(storeDir).href,
				generation: 0,
				snapshotId: "",
				manifestSha256: "",
				baseId: "base-test",
				baseRawSha256: "0".repeat(64),
				imagePath,
				mountPoint: wt,
				imageFormat: "xfs-raw",
				imageBytes: 4096,
				engine: "content",
				lastRawBdiffSha256: "0".repeat(64),
				imageStamp: stamp,
				imageGeneration: 0,
				savedWhileMounted: false,
				updatedAt: new Date().toISOString(),
			});

			const controller = createDefaultMountController("linux");
			const headOptions = {
				cwd: wt,
				chain: "linux-probe",
				snapshots: { on: true, storage: pathToFileURL(storeDir).href, imageDir },
				agentDir,
				env: {},
			};

			// 1. Unreadable /proc/self/mountinfo in the mount probe (including when statfs reports overlayfs and
			//    assertPrivateStateFolder reads the real mount table): must report "unknown" and fail closed in snapshotHead.
			host.mountinfoProbeFails = true;
			try {
				for (const overlayFsType of [false, true]) {
					host.overlayFsType = overlayFsType;
					assert.equal(await builtInWorktreeMountState(wt, controller), "unknown");
					const unknownHead = await snapshotHead(headOptions);
					assert.equal(unknownHead.saved, false, "unreadable mountinfo must not trust detached imageStamp");
					assert.equal(unknownHead.omitted?.[0]?.reason, "unverified", JSON.stringify(unknownHead));
					assert.deepEqual(unknownHead.changedPaths, []);
				}
			} finally {
				host.mountinfoProbeFails = false;
				host.overlayFsType = false;
			}

			// 2. Readable /proc/self/mountinfo with no matching mount: confirmed detached preserves clean-stamp head check.
			host.mountinfo = "22 1 8:1 / / rw - ext4 /dev/sda1 rw\n";
			assert.equal(await builtInWorktreeMountState(wt, controller), "detached");
			const detachedHead = await snapshotHead(headOptions);
			assert.equal(detachedHead.saved, true, JSON.stringify(detachedHead));

			// 3. Readable /proc/self/mountinfo containing space (\040) and backslash (\134) escapes: recognized as mounted.
			const escapedWt = wt.replaceAll("\\", "\\134").replaceAll(" ", "\\040");
			host.mountinfo = `22 1 8:1 / / rw - ext4 /dev/sda1 rw\n401 22 7:9 / ${escapedWt} rw - xfs /dev/loop9 rw\n`;
			host.loops = { loop9: `${imagePath}\n` };
			assert.equal(await builtInWorktreeMountState(wt, controller), "mounted");
			assert.equal(await controller.mountedImagePath!(wt), imagePath);

			// 4. Unresolvable leaf (dangling symlink, dangling-symlink ancestor, or ELOOP) absent from mountinfo:
			//    must report "unknown" (never "detached") and fail closed in snapshotHead even with untouched imageStamp.
			host.mountinfo = "22 1 8:1 / / rw - ext4 /dev/sda1 rw\n";
			const danglingLeaf = join(root, "dangling-wt");
			symlinkSync(join(root, "no-such-target"), danglingLeaf);
			assert.equal(await builtInWorktreeMountState(danglingLeaf, controller), "unknown");
			assert.equal(await builtInWorktreeMountState(join(danglingLeaf, "child"), controller), "unknown");
			const loopA = join(root, "loop-a");
			const loopB = join(root, "loop-b");
			symlinkSync(loopB, loopA);
			symlinkSync(loopA, loopB);
			assert.equal(await builtInWorktreeMountState(loopA, controller), "unknown");
			const { worktreeId: danglingId, stateDir: danglingStateDir } = await resolveWorktreeStateDir(
				imageDir,
				danglingLeaf,
			);
			mkdirSync(danglingStateDir, { recursive: true });
			const danglingImagePath = join(danglingStateDir, "worktree.img");
			writeFileSync(danglingImagePath, Buffer.alloc(4096, 2));
			const danglingStamp = await readBackingFileStamp(danglingImagePath);
			await writeChainMarker(danglingStateDir, {
				version: 2,
				worktreeId: danglingId,
				chain: "linux-dangling",
				storageUrl: pathToFileURL(storeDir).href,
				generation: 0,
				snapshotId: "",
				manifestSha256: "",
				baseId: "base-test",
				baseRawSha256: "0".repeat(64),
				imagePath: danglingImagePath,
				mountPoint: danglingLeaf,
				imageFormat: "xfs-raw",
				imageBytes: 4096,
				engine: "content",
				lastRawBdiffSha256: "0".repeat(64),
				imageStamp: danglingStamp,
				imageGeneration: 0,
				savedWhileMounted: false,
				updatedAt: new Date().toISOString(),
			});
			const danglingHead = await snapshotHead({
				cwd: danglingLeaf,
				chain: "linux-dangling",
				snapshots: { on: true, storage: pathToFileURL(storeDir).href, imageDir },
				agentDir,
				env: {},
			});
			assert.equal(danglingHead.saved, false, "unresolvable mount target must not trust detached imageStamp");
			assert.equal(danglingHead.omitted?.[0]?.reason, "unverified", JSON.stringify(danglingHead));
			assert.deepEqual(danglingHead.changedPaths, []);
		});
	},
);
