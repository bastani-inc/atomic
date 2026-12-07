import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { processStartTokenAsync } from "../../packages/coding-agent/src/core/process-start-token.js";
import { readDetachedImageListing } from "../../packages/coding-agent/src/core/snapshots/detached-image.ts";
import {
	attachPrivateLinuxCopyReadOnly,
	detachStaleLogReplayCopy,
	getWindowsMountReceipt,
	readWindowsAttachment,
	windowsRefuseNewEntriesScript,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import {
	createDefaultMountController,
	isSnapshotError,
	isUnnamedHolderRefusal,
	quoteShellWord,
	runCommandAsync,
	unprotectedWorktreeFolder,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { verifyAndCleanWindowsAttachedAccessPaths } from "../../packages/coding-agent/src/core/snapshots/windows-leftover-reclaim.js";

/** The AppArmor label this process seems to run under while a test sets it; otherwise the machine's own. */
const appArmor = vi.hoisted(() => ({ label: undefined as string | undefined }));

/**
 * The loop devices /sys/block seems to list while a test sets them, each with what reading its backing file gives: a
 * path, or the error code the read fails with.
 */
const sysBlock = vi.hoisted(() => ({
	loops: undefined as Record<string, { path: string } | { code: string }> | undefined,
}));

/**
 * While a test sets them: the `/dev/loopN` entries a container seems to have (a block device with its major and minor
 * numbers, or a plain file of that name), and the host's `/sys/dev/block/MAJOR:MINOR/loop/backing_file` for each device
 * number in use (or an error code reading it). As in Linux, a loop device not in use has no `loop` folder: not listed.
 */
const devFolder = vi.hoisted(() => ({
	loops: undefined as Record<string, { block: [number, number] } | { file: true }> | undefined,
	sysfs: {} as Record<string, { backing: string } | { code: string }>,
}));

/** What `/proc/self/mountinfo` shows the code under test, when set (`null`: it can't be read); the real list otherwise. */
const fakeMountInfo = vi.hoisted(() => ({ value: undefined as string | null | undefined }));

// The commands run through fake tools, so the Linux controller's host check must see a host that can loop-mount images
// (a loop device and CAP_SYS_ADMIN), whatever this machine or CI container has.
// Root's programs come only from the system's own folders, where these tests can't put their stand-ins; here they
// come from PATH, where the stand-ins (and the stand-in sudo) are.
vi.mock("../../packages/coding-agent/src/core/snapshots/host-tools.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/host-tools.js")>();
	return { ...real, findPrivilegedProgram: (command: string) => real.findProgram(command) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const lstat = ((path: Parameters<typeof actual.lstat>[0], ...rest: unknown[]) =>
		path === "/dev/loop-control"
			? actual.lstat("/dev/null")
			: (actual.lstat as (...args: unknown[]) => unknown)(path, ...rest)) as typeof actual.lstat;
	const notFound = (path: string) => Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }));
	/** What the stand-in /dev and /sys/dev/block give for `path`, or `undefined` to ask the real file system. */
	const containerDevice = (path: string): Promise<unknown> | undefined => {
		if (devFolder.loops === undefined) return undefined;
		const loop = /^\/dev\/(loop\d+)$/u.exec(path)?.[1];
		if (loop !== undefined) {
			const entry = devFolder.loops[loop];
			if (entry === undefined) return notFound(path);
			const rdev = "block" in entry ? BigInt((entry.block[0] << 8) | entry.block[1]) : 0n;
			return Promise.resolve({ isBlockDevice: () => "block" in entry, isDirectory: () => false, rdev });
		}
		const sys = /^\/sys\/dev\/block\/(\d+:\d+)\/loop(\/backing_file)?$/u.exec(path);
		if (sys === null) return undefined;
		const entry = devFolder.sysfs[sys[1]!];
		if (entry === undefined) return notFound(path);
		if ("code" in entry) {
			return Promise.reject(Object.assign(new Error(`${entry.code}: ${path}`), { code: entry.code }));
		}
		if (sys[2] === undefined) return Promise.resolve({ isDirectory: () => true, isBlockDevice: () => false });
		return Promise.resolve(`${entry.backing}\n`);
	};
	const stat = ((path: Parameters<typeof actual.stat>[0], ...rest: unknown[]) =>
		containerDevice(String(path)) ??
		(actual.stat as (...args: unknown[]) => unknown)(path, ...rest)) as typeof actual.stat;
	const backingFile = (path: string): Promise<string> | undefined => {
		const loop = /^\/sys\/block\/([^/]+)\/loop\/backing_file$/u.exec(path)?.[1];
		const entry = loop === undefined ? undefined : sysBlock.loops?.[loop];
		if (entry === undefined) return undefined;
		if ("path" in entry) return Promise.resolve(`${entry.path}\n`);
		return Promise.reject(Object.assign(new Error(`${entry.code}: ${path}`), { code: entry.code }));
	};
	const readFile = ((path: Parameters<typeof actual.readFile>[0], ...rest: unknown[]) =>
		path === "/proc/self/status"
			? Promise.resolve("CapEff:\t000001ffffffffff\nCapBnd:\t000001ffffffffff\n")
			: path === "/proc/self/attr/apparmor/current" && appArmor.label !== undefined
				? Promise.resolve(`${appArmor.label}\n`)
				: path === "/proc/self/mountinfo" && fakeMountInfo.value !== undefined
					? fakeMountInfo.value === null
						? Promise.reject(Object.assign(new Error("EACCES: /proc/self/mountinfo"), { code: "EACCES" }))
						: Promise.resolve(fakeMountInfo.value)
					: (backingFile(String(path)) ??
						containerDevice(String(path)) ??
						(actual.readFile as (...args: unknown[]) => unknown)(path, ...rest))) as typeof actual.readFile;
	const readdir = ((path: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) =>
		path === "/sys/block" && sysBlock.loops !== undefined
			? Promise.resolve(["sda", ...Object.keys(sysBlock.loops)])
			: path === "/dev" && devFolder.loops !== undefined
				? Promise.resolve(["null", "loop-control", ...Object.keys(devFolder.loops)])
				: (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest)) as typeof actual.readdir;
	return { ...actual, lstat, readFile, readdir, stat };
});

const tempDirs: string[] = [];
const cleanupsAfter: (() => void)[] = [];
let fakeBin = "";
let savedPath: string | undefined;

function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-mount-cmd-")));
	tempDirs.push(dir);
	return dir;
}

const FAKE_TOOL = `#!/bin/sh
d=$(dirname "$0"); n=$(basename "$0")
if [ "$n" = sudo ]; then
  if [ "$1" = "-n" ]; then shift; fi
  if [ "$(basename "$1")" = "true" ]; then exit 0; fi
  n=$(basename "$1"); shift
fi
{ printf '%s\\037' "$n"; for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$d/calls.log"
[ -f "$d/$n.stdout" ] && cat "$d/$n.stdout"
[ -f "$d/$n.stderr" ] && cat "$d/$n.stderr" >&2
code=0; [ -f "$d/$n.code" ] && code=$(cat "$d/$n.code")
if [ -s "$d/$n.codeseq" ]; then
  code=$(head -n 1 "$d/$n.codeseq")
  tail -n +2 "$d/$n.codeseq" > "$d/$n.codeseq.next" && mv "$d/$n.codeseq.next" "$d/$n.codeseq"
fi
exit $code
`;

const TOOLS = [
	"sudo",
	"mount",
	"umount",
	"chown",
	"fsfreeze",
	"mkfs.xfs",
	"powershell.exe",
	"icacls.exe",
	"hdiutil",
	"lsof",
	"fuser",
];

beforeEach(() => {
	if (process.platform === "win32") return;
	fakeBin = makeTempDir();
	for (const tool of TOOLS) {
		writeFileSync(join(fakeBin, tool), FAKE_TOOL);
		chmodSync(join(fakeBin, tool), 0o755);
	}
	savedPath = process.env.PATH;
	process.env.PATH = `${fakeBin}${delimiter}${savedPath ?? ""}`;
});

afterEach(() => {
	fakeMountInfo.value = undefined;
	sysBlock.loops = undefined;
	while (cleanupsAfter.length > 0) cleanupsAfter.pop()!();
	vi.restoreAllMocks();
	if (savedPath !== undefined) process.env.PATH = savedPath;
	savedPath = undefined;
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function respond(tool: string, reply: { readonly code?: number; readonly stdout?: string; readonly stderr?: string }) {
	for (const name of ["code", "stdout", "stderr"] as const) {
		const path = join(fakeBin, `${tool}.${name}`);
		rmSync(path, { force: true });
		const value = reply[name];
		if (value !== undefined) writeFileSync(path, String(value));
	}
}

function calls(): string[][] {
	const path = join(fakeBin, "calls.log");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\x1e")
		.filter(Boolean)
		.map((record) => record.split("\x1f").slice(0, -1));
}

function clearCalls(): void {
	rmSync(join(fakeBin, "calls.log"), { force: true });
}

function snapshotErrorWith(code: string, message: string | RegExp, retryable = false): (error: unknown) => boolean {
	return (error) =>
		isSnapshotError(error) &&
		error.code === code &&
		error.retryable === retryable &&
		(typeof message === "string" ? error.message === message : message.test(error.message));
}

async function fakesAnswer(): Promise<boolean> {
	respond("hdiutil", { stdout: "FAKE-TOOL" });
	const res = await runCommandAsync("hdiutil", ["probe"]);
	clearCalls();
	respond("hdiutil", {});
	return res.stdout === "FAKE-TOOL";
}

describe.skipIf(process.platform !== "linux")("Linux mount controller commands", () => {
	test("mounts read-write loop images with safe options and leaves an owned mount point alone", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("linux");
		const imagePath = join(dir, "worktree.img");
		const mountPoint = join(dir, "mnt", "tree");

		await controller.mount({ imagePath, mountPoint, format: "xfs-raw" });

		assert.ok(statSync(mountPoint).isDirectory());
		assert.deepEqual(calls(), [["mount", "-w", "-o", "loop,nouuid,nosuid,nodev,noatime", imagePath, mountPoint]]);
	});

	test("reports refused privileged commands as privilege errors, a tool sudo can't find as missing-tool, and other failures as io", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("linux");
		const imagePath = join(dir, "worktree.img");
		const mountPoint = join(dir, "mnt");
		const action = `mount "${imagePath}" at "${mountPoint}"`;
		const hint = "Run with sudo, configure snapshots.mountHelper, or supply a custom mountController hook.";

		for (const denial of [
			"mount: Operation not permitted",
			"Permission denied",
			"must be superuser",
			"sudo: a password is required",
		]) {
			respond("mount", { code: 1, stderr: `${denial}\n` });
			await assert.rejects(
				controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
				snapshotErrorWith(
					"privileges",
					`Linux disk-image ${action} requires root privileges (or CAP_SYS_ADMIN). ${hint} (${denial})`,
				),
				denial,
			);
		}
		respond("mount", { code: 1, stderr: "sudo: mount: command not found\n" });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
			snapshotErrorWith(
				"missing-tool",
				/^Atomic needs `mount` \(from the util-linux package\) to mount worktree images, and it isn't installed or on PATH\. Install it.*, then run the command again\.$/u,
			),
		);
		respond("mount", { code: 32, stderr: "mount: wrong fs type\n" });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
			snapshotErrorWith("io", `Failed to ${action}: mount: wrong fs type`),
		);
		respond("mount", { code: 32, stdout: "only on stdout\n" });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
			snapshotErrorWith("io", `Failed to ${action}: only on stdout`),
		);
		respond("mount", { code: 32 });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
			snapshotErrorWith("io", `Failed to ${action}: exit 32`),
		);
	});

	test("lists the loop devices an image is attached as, and can't tell when a backing file can't be read", async () => {
		const controller = createDefaultMountController("linux");
		const imagePath = join(makeTempDir(), "test.img");
		writeFileSync(imagePath, "");
		try {
			sysBlock.loops = {
				loop0: { path: "/other.img" },
				loop3: { path: `${imagePath} (deleted)` },
				loop4: { code: "ENOENT" },
			};
			assert.deepEqual(
				await controller.attachedDevices!(imagePath),
				["/dev/loop3"],
				"an unbound loop device is skipped",
			);
			sysBlock.loops = { loop0: { path: "/other.img" }, loop4: { code: "ENOENT" } };
			assert.deepEqual(await controller.attachedDevices!(imagePath), []);
			for (const code of ["EACCES", "EIO"]) {
				sysBlock.loops = { loop0: { path: "/other.img" }, loop5: { code } };
				await assert.rejects(controller.attachedDevices!(imagePath), { code }, `${code} isn't "not attached"`);
			}
		} finally {
			sysBlock.loops = undefined;
		}
	});

	test("in a container, a loop mount its setup blocks is a privileges refusal that gives the exact flags", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("linux");
		const imagePath = join(dir, "worktree.img");
		const mountPoint = join(dir, "mnt");
		const flags =
			"Run the container with --privileged, or with --cap-add SYS_ADMIN --device /dev/loop-control --device /dev/loop0 --device /dev/loop1 --device /dev/loop2 --device /dev/loop3 --device /dev/loop4 --device /dev/loop5 --device /dev/loop6 --device /dev/loop7 --security-opt apparmor=unconfined; or set snapshots.mountHelper to a helper on the host that mounts the images.";
		const noLoopNodes = `mount: ${mountPoint}: failed to setup loop device for ${imagePath}.`;
		const readOnly = `mount: ${mountPoint}: cannot mount /dev/loop2 read-only.\n       dmesg(1) may have more information after failed mount system call.`;
		const busy = `mount: ${mountPoint}: /dev/loop5 already mounted or mount point busy.\n       dmesg(1) may have more information after failed mount system call.`;
		const saved = process.env.container;
		process.env.container = "docker";
		devFolder.loops = {};
		try {
			respond("mount", { code: 32, stderr: `${noLoopNodes}\n` });
			await assert.rejects(
				controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
				snapshotErrorWith(
					"privileges",
					`This container has /dev/loop-control but not the loop devices themselves (/dev/loop0 and so on), so mount couldn't set one up for the worktree image (${noLoopNodes}). ${flags}`,
				),
			);
			appArmor.label = "unconfined";
			respond("mount", { code: 32, stderr: `${readOnly}\n` });
			await assert.rejects(
				controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
				snapshotErrorWith(
					"privileges",
					`This container's AppArmor profile blocks mounts, so mount was refused the worktree image (mount: ${mountPoint}: cannot mount /dev/loop2 read-only.); Docker's default profile does this even with --cap-add SYS_ADMIN. ${flags}`,
				),
			);
			// Under Docker's default profile, every mount fails, whatever mount makes of the refusal.
			appArmor.label = "docker-default (enforce)";
			respond("mount", { code: 32, stderr: `${busy}\n` });
			await assert.rejects(
				controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
				snapshotErrorWith(
					"privileges",
					`This container's AppArmor profile (docker-default) blocks mounts, so mount was refused the worktree image (mount: ${mountPoint}: /dev/loop5 already mounted or mount point busy.); Docker's default profile does this even with --cap-add SYS_ADMIN. ${flags}`,
				),
			);
			// Unconfined, or in complain mode, the same error is mount's own.
			for (const label of ["unconfined", "docker-default (complain)"]) {
				appArmor.label = label;
				await assert.rejects(
					controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
					snapshotErrorWith("io", /already mounted or mount point busy/u),
					label,
				);
			}
		} finally {
			appArmor.label = undefined;
			devFolder.loops = undefined;
			if (saved === undefined) delete process.env.container;
			else process.env.container = saved;
		}
		if (existsSync("/.dockerenv") || existsSync("/run/.containerenv")) return;
		// Outside a container the same errors have other causes, so they stay io errors with mount's own words.
		respond("mount", { code: 32, stderr: `${noLoopNodes}\n` });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
			snapshotErrorWith("io", `Failed to mount "${imagePath}" at "${mountPoint}": ${noLoopNodes}`),
		);
	});

	test("in a container whose loop devices are all in use, the refusal says so and how to add one, not the flags it has", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("linux");
		const imagePath = join(dir, "worktree.img");
		const mountPoint = join(dir, "mnt");
		const setupFailed = `mount: ${mountPoint}: failed to setup loop device for ${imagePath}.`;
		const fix =
			"Give the container the host's next free loop device as well: on the host, `sudo losetup -f` prints it, creating it if it doesn't exist yet; add the device it printed to the container's flags, for example --device /dev/loop8.";
		const someHave = (devices: string) =>
			`This container has loop devices (${devices}), but mount couldn't set one up for the worktree image (${setupFailed}), as when the host already uses each of them. ${fix}`;
		const saved = process.env.container;
		process.env.container = "docker";
		try {
			respond("mount", { code: 32, stderr: `${setupFailed}\n` });
			// Eight block devices, and the host's sysfs shows each of their device numbers as a loop device in use.
			devFolder.loops = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`loop${i}`, { block: [7, i] }]));
			devFolder.sysfs = Object.fromEntries(
				Array.from({ length: 8 }, (_, i) => [`7:${i}`, { backing: `/var/lib/images/${i}.img` }]),
			);
			await assert.rejects(
				controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
				snapshotErrorWith(
					"privileges",
					`Every loop device this container has (/dev/loop0 to /dev/loop7) is in use, so mount couldn't set one up for the worktree image (${setupFailed}). ${fix}`,
				),
			);
			// A name doesn't make a device: /dev/loop1 maps the host's 7:12, which sysfs doesn't show, so it can't be
			// told in use.
			devFolder.loops = { loop0: { block: [7, 9] }, loop1: { block: [7, 12] } };
			devFolder.sysfs = { "7:9": { backing: "/var/lib/images/a.img" } };
			await assert.rejects(
				controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
				snapshotErrorWith("privileges", someHave("/dev/loop0 to /dev/loop1")),
			);
			// One the host doesn't use, among devices that aren't in a row: Linux shows it with no `loop` folder, which
			// can't be told from a device that isn't a loop device, so it isn't counted as in use.
			devFolder.loops = { loop0: { block: [7, 0] }, loop2: { block: [7, 2] } };
			devFolder.sysfs = { "7:0": { backing: "/var/lib/images/a.img" } };
			await assert.rejects(
				controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
				snapshotErrorWith("privileges", someHave("/dev/loop0, /dev/loop2")),
			);
			// A plain file named like a loop device isn't one: the container has none.
			devFolder.loops = { loop3: { file: true } };
			devFolder.sysfs = {};
			await assert.rejects(
				controller.mount({ imagePath, mountPoint, format: "xfs-raw" }),
				snapshotErrorWith(
					"privileges",
					/^This container has \/dev\/loop-control but not the loop devices themselves \(\/dev\/loop0 and so on\)/u,
				),
			);
		} finally {
			devFolder.loops = undefined;
			devFolder.sysfs = {};
			if (saved === undefined) delete process.env.container;
			else process.env.container = saved;
		}
	});

	test("unmounts and thaws only real mount points, and pauses only the worktree's own image", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("linux");
		const context = { imagePath: join(dir, "worktree.img"), mountPoint: "/proc", format: "xfs-raw" as const };
		writeFileSync(context.imagePath, Buffer.alloc(4096, 1));

		await controller.unmount(context);
		await assert.rejects(
			controller.freeze!(context),
			snapshotErrorWith(
				"not-mounted",
				`Refusing to pause "/proc": it shows "proc", not this worktree's disk image "${context.imagePath}".`,
			),
		);
		await controller.thaw!(context);
		await controller.unmount({ ...context, mountPoint: dir });
		await controller.thaw!({ ...context, mountPoint: dir });
		assert.deepEqual(calls(), [
			["umount", "/proc"],
			["fsfreeze", "--unfreeze", "/proc"],
		]);

		clearCalls();
		await assert.rejects(
			controller.freeze!({ ...context, mountPoint: dir }),
			snapshotErrorWith("not-mounted", `Refusing to pause "${dir}": no disk image is mounted there.`),
		);
		assert.deepEqual(calls(), []);

		respond("umount", { code: 32, stderr: "umount: target is busy" });
		respond("fuser", { stdout: "/proc: 4242c" });
		await assert.rejects(
			controller.unmount(context),
			snapshotErrorWith(
				"busy",
				'Cannot unmount "/proc" because it is busy. Another process (such as an open shell or running command) still has files or its working directory inside the worktree. Change directory outside the worktree, close running processes inside it, and retry.',
				true,
			),
		);
		assert.equal(calls().filter((c) => c[0] === "umount").length, 4);
	});

	test("names the programs that keep a worktree busy by command and process ID", async () => {
		assert.equal(await fakesAnswer(), true);
		const holder = spawn("sleep", ["30"], { stdio: "ignore" });
		try {
			const context = { imagePath: "/proc", mountPoint: "/proc", format: "xfs-raw" as const };
			const controller = createDefaultMountController("linux");
			respond("umount", { code: 32, stderr: "umount: target is busy" });
			// fuser prints the process IDs on standard output, and its table and access letters on standard error.
			respond("fuser", { stdout: ` ${holder.pid} 999999999`, stderr: "/proc:c" });
			await assert.rejects(
				controller.unmount(context),
				snapshotErrorWith(
					"busy",
					`Cannot unmount "/proc" because it is busy. Active processes holding the mount: sleep (pid ${holder.pid}). Change directory outside the worktree, close running processes inside it, and retry.`,
					true,
				),
			);

			respond("fuser", { code: 1 });
			respond("lsof", { stdout: "p101\nczsh\nf3\npnot-a-pid\ncfake\np202\ncvim\x1b[2J\n" });
			await assert.rejects(
				controller.unmount(context),
				snapshotErrorWith(
					"busy",
					/Active processes holding the mount: zsh \(pid 101\), vim\?\[2J \(pid 202\)\./u,
					true,
				),
			);
		} finally {
			holder.kill("SIGKILL");
		}
	});

	test("shows a program that names itself with control characters without them", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		// A program's name is the name of the file it was started from, which anyone can choose.
		const named = join(dir, "x\u001b[2Jy");
		writeFileSync(named, "#!/bin/sh\nwhile :; do sleep 1; done\n", { mode: 0o755 });
		const holder = spawn(named, [], { stdio: "ignore" });
		try {
			await new Promise((resolveSpawn) => holder.once("spawn", resolveSpawn));
			const context = { imagePath: "/proc", mountPoint: "/proc", format: "xfs-raw" as const };
			respond("umount", { code: 32, stderr: "umount: target is busy" });
			respond("fuser", { stdout: ` ${holder.pid}`, stderr: "/proc:c" });
			await assert.rejects(
				createDefaultMountController("linux").unmount(context),
				snapshotErrorWith(
					"busy",
					`Cannot unmount "/proc" because it is busy. Active processes holding the mount: x?[2Jy (pid ${holder.pid}). Change directory outside the worktree, close running processes inside it, and retry.`,
					true,
				),
			);
		} finally {
			holder.kill("SIGKILL");
		}
	});

	test("refuses a checkpoint of a folder that shows another file system, and leaves no clone behind", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("linux");
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, Buffer.alloc(8192, 2));
		const context = {
			imagePath,
			mountPoint: "/proc",
			format: "xfs-raw" as const,
			chain: "c",
			generation: 1,
			baseId: "b",
		};

		await assert.rejects(
			controller.checkpoint!(context),
			snapshotErrorWith(
				"not-mounted",
				`Refusing to pause "/proc": it shows "proc", not this worktree's disk image "${imagePath}".`,
			),
		);
		assert.deepEqual(calls(), [], "nothing is paused");
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.startsWith(".atomic-checkpoint-")),
			[],
		);
	});

	test("formats images with options the installed mkfs understands and reports only the first error line", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("linux");
		respond("mkfs.xfs", { stdout: "mkfs.xfs version 5.13.0\n" });
		const imagePath = join(dir, "images", "base.img");

		await controller.createImage!({ imagePath, sizeBytes: 4 * 1024 * 1024, format: "xfs-raw" });

		const mkfsCalls = calls().filter((c) => c[0] === "mkfs.xfs");
		assert.deepEqual(mkfsCalls[0], ["mkfs.xfs", "-V"]);
		const formatArgs = mkfsCalls[1]!.slice(1, -1);
		assert.deepEqual(formatArgs, [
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
		]);
		assert.equal(statSync(imagePath).size, 4 * 1024 * 1024);
		assert.equal(statSync(imagePath).mode & 0o777, 0o600);
		assert.deepEqual(readdirSync(join(dir, "images")), ["base.img"]);

		respond("mkfs.xfs", { code: 1, stderr: "agsize too small\nsecond line\n" });
		const failed = join(dir, "images", "failed.img");
		await assert.rejects(
			controller.createImage!({ imagePath: failed, sizeBytes: 1024 * 1024, format: "xfs-raw" }),
			snapshotErrorWith("io", `mkfs.xfs failed for "${failed}": agsize too small`),
		);
		assert.deepEqual(readdirSync(join(dir, "images")), ["base.img"]);
	});

	test("chooses the format arguments by the reported xfsprogs version, before 5.19 or from it, asking mkfs once per process", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		// The arguments for a version before 5.19: the pinned ones without `nrext64=0`, which 5.19 added, with the same
		// 4 KiB sectors. This checks which arguments are chosen, not that every older mkfs understands them.
		const older = [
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
		for (const [version, expectOlder] of [
			["4.20.0", true],
			["5.18.0", true],
			["5.19.0", false],
			["6.0.0", false],
			["something else", false],
		] as const) {
			// A fresh copy of the module, which hasn't asked mkfs for its version yet.
			vi.resetModules();
			const fresh = await import("../../packages/coding-agent/src/core/snapshots/index.js");
			const { PINNED_XFS_MKFS_ARGS } = await import(
				"../../packages/coding-agent/src/core/snapshots/image-platform.js"
			);
			clearCalls();
			respond("mkfs.xfs", { stdout: `mkfs.xfs version ${version}\n` });
			const controller = fresh.createDefaultMountController("linux");

			for (const name of ["a", "b"]) {
				await controller.createImage!({
					imagePath: join(dir, version, `${name}.img`),
					sizeBytes: 4 * 1024 * 1024,
					format: "xfs-raw",
				});
			}

			const mkfsCalls = calls().filter((c) => c[0] === "mkfs.xfs");
			assert.deepEqual(
				mkfsCalls.filter((c) => c[1] === "-V"),
				[["mkfs.xfs", "-V"]],
				`${version}: asked once`,
			);
			const formats = mkfsCalls.filter((c) => c[1] !== "-V").map((c) => c.slice(1, -1));
			assert.equal(formats.length, 2);
			for (const format of formats)
				assert.deepEqual(format, expectOlder ? older : [...PINNED_XFS_MKFS_ARGS], version);
		}
	});
});

describe.skipIf(process.platform === "win32")("Windows mount controller scripts", () => {
	function lastScript(): string {
		const ps = calls().filter((c) => c[0] === "powershell.exe");
		const last = ps.at(-1)!;
		assert.deepEqual(last.slice(1, 6), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
		return last[6]!;
	}

	test("creates an expandable disk sized in whole MiB with paths quoted for PowerShell", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "it's", "image.vhdx");

		// The stand-in PowerShell answers without making the image, so putting it in place fails; the script is what counts.
		const noImage = /Could not move the new image/u;
		await assert.rejects(
			controller.createImage!({ imagePath, sizeBytes: 100 * 1024 * 1024 + 1, format: "vhdx-ntfs" }),
			noImage,
		);
		const script = lastScript();
		assert.ok(existsSync(dirname(imagePath)));
		assert.ok(script.includes(`$img = '${imagePath.replace(/'/gu, "''")}'`), script);
		assert.ok(script.includes(" maximum=101 type=expandable"), script);
		assert.ok(script.includes("Format-Volume -FileSystem NTFS -NewFileSystemLabel AtomicWorktree"), script);
		assert.ok(script.startsWith("$ErrorActionPreference = 'Stop'"), script);

		await assert.rejects(controller.createImage!({ imagePath, sizeBytes: 1024, format: "vhdx-ntfs" }), noImage);
		assert.ok(lastScript().includes(" maximum=16 type=expandable"));
	});

	test("mounts and unmounts at a folder path ending in one backslash", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "image.vhdx");
		const mountPoint = join(dir, "o'mnt");
		const ownedReceipt = "MOUNTED\t1\t1\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\n";
		respond("powershell.exe", { stdout: ownedReceipt });

		await controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" });
		const mountScript = lastScript();
		assert.ok(statSync(mountPoint).isDirectory());
		assert.ok(mountScript.includes(`$img = '${imagePath}'`), mountScript);
		assert.ok(mountScript.includes(`$mp = '${mountPoint.replace(/'/gu, "''")}\\'`), mountScript);
		assert.ok(mountScript.includes("Add-PartitionAccessPath -InputObject $part -AccessPath $mp"), mountScript);

		await controller.mount({ imagePath, mountPoint: `${mountPoint}\\`, format: "vhdx-ntfs" });
		assert.ok(lastScript().includes(`$mp = '${mountPoint.replace(/'/gu, "''")}\\'`));

		await controller.unmount({ imagePath, mountPoint, format: "vhdx-ntfs" });
		// After the detach the folder's refusal of new entries is set again (see below): the detach is the call before.
		const unmountScript = calls()
			.filter((call) => call[0] === "powershell.exe" && call[6]!.includes("Dismount-DiskImage"))
			.at(-1)![6]!;
		assert.ok(unmountScript.includes(`$mp = '${mountPoint.replace(/'/gu, "''")}\\'`), unmountScript);
		assert.ok(unmountScript.includes("Dismount-DiskImage -ImagePath $img"), unmountScript);
	});

	test("a worktree's own folder refuses new files and folders for everyone from before its image is mounted there", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "image.vhdx");
		const mountPoint = join(dir, "wt");
		/** Each PowerShell call, as "deny" (the script that refuses new entries, then reads the folder's rules back) or "other". */
		const scripts = () =>
			calls()
				.filter((call) => call[0] === "powershell.exe")
				.map((call) =>
					call[6]!.includes("icacls.exe") && call[6]!.includes("'*S-1-1-0:(OI)(CI)(WD,AD)'") ? "deny" : "other",
				);
		respond("powershell.exe", {
			stdout: "MOUNTED\t1\t1\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\nDENIED\n",
		});

		await controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" });
		assert.deepEqual(scripts(), ["deny", "other"], "refused before the image is mounted, and kept");
		const denyScript = calls().find((call) => call[6]?.includes("icacls.exe"))![6]!;
		assert.ok(denyScript.includes("& icacls.exe $mp /save $saved /L"), "the folder's own rules are read back");

		// A folder an earlier version mounted at gets it on the folder itself before the worktree's volume leaves it.
		clearCalls();
		await controller.unmount({ imagePath, mountPoint, format: "vhdx-ntfs" });
		assert.deepEqual(scripts(), ["deny", "other"]);
		const beforeDetach = calls().find((call) => call[6]?.includes("icacls.exe"))![6]!;
		assert.ok(beforeDetach.includes(`$img = '${imagePath}'`), "only with the worktree's own image mounted there");

		// When that doesn't take while the volume is mounted, the folder gets it once the volume has left.
		respond("powershell.exe", { stdout: "NOT_DENIED\ta volume Atomic didn't mount there is mounted at it\n" });
		clearCalls();
		await controller.unmount({ imagePath, mountPoint, format: "vhdx-ntfs" });
		assert.deepEqual(scripts(), ["deny", "other", "deny"]);
		assert.equal(
			unprotectedWorktreeFolder(mountPoint),
			"a volume Atomic didn't mount there is mounted at it",
			"neither took: said once",
		);
		respond("powershell.exe", { stdout: "DENIED\n" });

		clearCalls();
		await controller.prepareMountPoint!(mountPoint);
		assert.deepEqual(scripts(), ["deny"]);
		assert.equal(
			calls().some((call) => call.some((arg) => arg.includes("/remove:d"))),
			false,
			"never lifted",
		);
		assert.equal(unprotectedWorktreeFolder(mountPoint), undefined);
	});

	test("requires a MOUNTED receipt from Windows mount and passes inherited MOUNTED\\t0\\t0 to access-path verification without detaching", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "image.vhdx");
		const mountPoint = join(dir, "wt");

		// Missing MOUNTED receipt (or one lacking attachment identity) fails closed right from controller.mount.
		respond("powershell.exe", { stdout: "" });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" }),
			(e: unknown) => isSnapshotError(e) && e.code === "io" && /mount receipt/u.test(e.message),
		);
		respond("powershell.exe", { stdout: "MOUNTED\t1\t1\n" });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" }),
			(e: unknown) => isSnapshotError(e) && e.code === "io" && /mount receipt/u.test(e.message),
		);

		// Inherited attachment (MOUNTED\t0\t0 + identity) flows through getWindowsMountReceipt to verifier without dismounting.
		const unknownPath = join(dir, "foreign-alias");
		respond("powershell.exe", {
			stdout: "MOUNTED\t0\t0\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\nDENIED\n",
		});
		const mountCtx = { imagePath, mountPoint, format: "vhdx-ntfs" as const };
		await controller.mount(mountCtx);
		const receipt = getWindowsMountReceipt(mountCtx);
		assert.deepEqual(receipt, {
			attachedNow: false,
			addedPath: false,
			diskNumber: 3,
			diskGuid: "{D3}",
			partitionGuid: "{P3}",
			volumePath: "\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\",
		});

		clearCalls();
		respond("powershell.exe", { stdout: `ACCESS\t2\t${unknownPath}\\\nACCESS\t2\t${mountPoint}\\\nCHECKED\n` });
		const refusal = await verifyAndCleanWindowsAttachedAccessPaths({
			imageDir: join(dir, "images"),
			chain: "c-inherited",
			targetImagePath: imagePath,
			targetMountPoint: mountPoint,
			mountDelta: receipt,
			platform: "win32",
		}).then(
			() => assert.fail("expected mount-mismatch refusal"),
			(e: unknown) => e,
		);
		assert.ok(isSnapshotError(refusal) && refusal.code === "mount-mismatch");
		assert.match(refusal.message, /left the previously attached image/u);
		assert.equal(
			calls().some((call) => call.some((arg) => arg.includes("Dismount-DiskImage"))),
			false,
			"verifier never dismounted the inherited attachment",
		);
	});

	test("a folder Windows won't make refuse new files is still mounted, and says why once", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "image.vhdx");
		const mountPoint = join(dir, "wt");
		respond("powershell.exe", {
			stdout:
				"MOUNTED\t1\t1\t3\t{D3}\t{P3}\t\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\\n" +
				"NOT_DENIED\ticacls exited 5: Access is denied.\n",
		});

		await controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" });
		assert.equal(
			calls().filter((call) => call[0] === "powershell.exe").length,
			2,
			"the mount went ahead after the refusal couldn't be set",
		);
		assert.equal(unprotectedWorktreeFolder(mountPoint), "icacls exited 5: Access is denied.");
		assert.equal(unprotectedWorktreeFolder(mountPoint), undefined, "said once");
		await controller.unmount({ imagePath, mountPoint, format: "vhdx-ntfs" });
		assert.equal(unprotectedWorktreeFolder(mountPoint), undefined, "and not again for the same folder");
	});

	test("a detach the folder didn't refuse new files through is reported, even when the refusal takes afterwards", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const mountPoint = join(dir, "wt");
		// The refusal before the detach fails; the detach and the refusal after it work.
		respond("powershell.exe", { stdout: "DENIED\n", stderr: "icacls: Access is denied." });
		writeFileSync(join(fakeBin, "powershell.exe.codeseq"), "1\n0\n0\n");
		await controller.unmount({ imagePath: join(dir, "image.vhdx"), mountPoint, format: "vhdx-ntfs" });
		assert.equal(calls().filter((call) => call[0] === "powershell.exe").length, 3);
		assert.equal(
			unprotectedWorktreeFolder(mountPoint),
			"icacls: Access is denied.",
			"the detach itself ran with the folder taking new files",
		);
	});

	test("a detach Windows refused stops there, with the folder's own refusal set first", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		respond("powershell.exe", { code: 1, stderr: "boom" });
		await assert.rejects(
			controller.unmount({ imagePath: join(dir, "image.vhdx"), mountPoint: join(dir, "wt"), format: "vhdx-ntfs" }),
		);
		const scripts = calls()
			.filter((call) => call[0] === "powershell.exe")
			.map((call) => (call[6]!.includes("icacls.exe") ? "deny" : "other"));
		assert.deepEqual(scripts, ["deny", "other"]);
	});

	test("asks PowerShell whether a folder is mounted, and says it can't tell when PowerShell fails", async () => {
		assert.equal(await fakesAnswer(), true);
		const controller = createDefaultMountController("win32");
		// A link stands in for a folder with a volume mounted at it: both are reparse points, which Windows asks about.
		const dir = makeTempDir();
		mkdirSync(join(dir, "volume"));
		const tree = join(dir, "tree");
		symlinkSync(join(dir, "volume"), tree, "dir");
		respond("powershell.exe", { stdout: "MOUNTED\n" });
		assert.equal(await controller.isMounted!(`${tree}\\\\`), true);
		assert.ok(lastScript().includes(`$target = '${tree}'`), lastScript());
		assert.ok(!lastScript().includes("SilentlyContinue"), "an error is never read as nothing mounted");
		respond("powershell.exe", { stdout: "\n" });
		assert.equal(await controller.isMounted!(tree), false);
		respond("powershell.exe", { code: 5, stdout: "UNKNOWN\tThe RPC server is unavailable.\n" });
		await assert.rejects(
			controller.isMounted!(tree),
			snapshotErrorWith(
				"io",
				`Windows couldn't tell whether a worktree image is mounted at "${tree}": The RPC server is unavailable.`,
				true,
			),
		);
		respond("powershell.exe", { code: 1, stdout: "MOUNTED", stderr: "boom" });
		await assert.rejects(
			controller.isMounted!(tree),
			snapshotErrorWith("io", `Windows couldn't tell whether a worktree image is mounted at "${tree}": boom`, true),
		);
	});

	test("asks in one PowerShell run whether a folder shows a volume and whether an image is attached", async () => {
		assert.equal(await fakesAnswer(), true);
		const imagePath = "C:\\images\\it's\\test.vhdx";
		const mountPoint = "C:\\images\\it's\\mnt\\";
		const verdicts: [string, { folderMounted: boolean | undefined; devices: readonly string[] | undefined }][] = [
			["folder:mounted\r\nimage:attached\r\n", { folderMounted: true, devices: [imagePath] }],
			["folder:empty\r\nimage:attached\r\n", { folderMounted: false, devices: [imagePath] }],
			["folder:empty\r\nimage:detached\r\n", { folderMounted: false, devices: [] }],
			// A question PowerShell couldn't answer prints nothing: can't tell.
			["image:detached\r\n", { folderMounted: undefined, devices: [] }],
			["", { folderMounted: undefined, devices: undefined }],
			// Lines ended by a line feed alone, and answers with spaces around them, read the same.
			["folder:mounted\nimage:attached\n", { folderMounted: true, devices: [imagePath] }],
			["  folder:empty \t\r\n image:detached  \r\n", { folderMounted: false, devices: [] }],
		];
		for (const [stdout, expected] of verdicts) {
			clearCalls();
			respond("powershell.exe", { stdout });
			assert.deepEqual(await readWindowsAttachment(imagePath, mountPoint), expected, stdout);
			assert.equal(calls().filter((c) => c[0] === "powershell.exe").length, 1, "one PowerShell run");
		}
		const script = lastScript();
		assert.ok(script.includes("$target = 'C:\\images\\it''s\\mnt'"), script);
		assert.ok(script.includes("$img = 'C:\\images\\it''s\\test.vhdx'"), script);
		assert.ok(script.includes("MSFT_Partition") && script.includes("Get-DiskImage -ImagePath $img"), script);
		respond("powershell.exe", { code: 1, stdout: "folder:empty\nimage:detached\n" });
		assert.deepEqual(await readWindowsAttachment(imagePath, mountPoint), {
			folderMounted: undefined,
			devices: undefined,
		});
	});

	test("a shell that isn't elevated is told at once to run as Administrator or use a mount helper", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "image.vhdx");
		const mountPoint = join(dir, "m");
		const guard =
			"if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Write-Output 'NOTADMIN'; exit 9 }";
		const refusal =
			"Mounting worktree images on Windows needs an Administrator shell or a mount helper: run Atomic as Administrator, or set snapshots.mountHelper (see https://docs.bastani.ai/worktree-snapshots#before-you-begin).";
		respond("powershell.exe", { code: 9, stdout: "NOTADMIN\n" });
		await assert.rejects(
			controller.createImage!({ imagePath, sizeBytes: 1024, format: "vhdx-ntfs" }),
			snapshotErrorWith("privileges", refusal),
		);
		const createScript = lastScript();
		assert.ok(createScript.indexOf(guard) > 0, createScript);
		assert.ok(createScript.indexOf(guard) < createScript.indexOf("Dismount-DiskImage"), "checked before anything");
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" }),
			snapshotErrorWith("privileges", refusal),
		);
		const mountScript = lastScript();
		assert.ok(mountScript.indexOf(guard) > 0, mountScript);
		assert.ok(mountScript.indexOf(guard) < mountScript.indexOf("Mount-DiskImage"), "checked before anything");
	});

	test("reports what a PowerShell error says, without its error record, and a CIM access denial as privileges", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "image.vhdx");
		const record = [
			"Dismount-DiskImage : Cannot connect to CIM server. Access denied ",
			"At line:1 char:923",
			"+ ... inally {; Dismount-DiskImage -ImagePath $img -ErrorAction SilentlyC ...",
			"+                ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~",
			"    + CategoryInfo          : ResourceUnavailable: (MSFT_DiskImage:String) [Dismount-DiskImage], CimJobException",
			"    + FullyQualifiedErrorId : CimJob_BrokenCimSession,Dismount-DiskImage",
		].join("\r\n");
		respond("powershell.exe", { code: 1, stderr: record });
		await assert.rejects(
			controller.createImage!({ imagePath, sizeBytes: 1024, format: "vhdx-ntfs" }),
			snapshotErrorWith(
				"privileges",
				`Windows VHDX create VHDX "${imagePath}" requires Administrator privileges. Run in an elevated shell, configure snapshots.mountHelper, or supply a custom mountController hook. (Dismount-DiskImage : Cannot connect to CIM server. Access denied)`,
			),
		);
		respond("powershell.exe", {
			code: 1,
			stderr:
				"Get-Partition : No matching MSFT_Partition objects found At line:1 char:40\r\n+ CategoryInfo : ObjectNotFound",
		});
		await assert.rejects(
			controller.unmount({ imagePath, mountPoint: join(dir, "m"), format: "vhdx-ntfs" }),
			snapshotErrorWith(
				"io",
				`Failed to dismount VHDX "${imagePath}": Get-Partition : No matching MSFT_Partition objects found`,
			),
		);
	});

	test("reports elevation failures as privilege errors and others as io", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "image.vhdx");
		const hint =
			"Run in an elevated shell, configure snapshots.mountHelper, or supply a custom mountController hook.";
		for (const denial of [
			"Access is denied.",
			"The requested operation requires elevation.",
			"Run as Administrator",
			"Unauthorized",
		]) {
			respond("powershell.exe", { code: 1, stderr: denial });
			await assert.rejects(
				controller.createImage!({ imagePath, sizeBytes: 1024, format: "vhdx-ntfs" }),
				snapshotErrorWith(
					"privileges",
					`Windows VHDX create VHDX "${imagePath}" requires Administrator privileges. ${hint} (${denial})`,
				),
				denial,
			);
		}
		respond("powershell.exe", { code: 1, stdout: "diskpart failed (exit 87)" });
		await assert.rejects(
			controller.unmount({ imagePath, mountPoint: join(dir, "m"), format: "vhdx-ntfs" }),
			snapshotErrorWith("io", `Failed to dismount VHDX "${imagePath}": diskpart failed (exit 87)`),
		);
		respond("powershell.exe", { code: 5 });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint: join(dir, "m"), format: "vhdx-ntfs" }),
			snapshotErrorWith("io", `Failed to mount VHDX "${imagePath}" at "${join(dir, "m")}": exit 5`),
		);
	});

	describe("shadow copies a save left behind", () => {
		const firstId = "{11111111-2222-3333-4444-555555555555}";
		const secondId = "{66666666-7777-8888-9999-AAAAAAAAAAAA}";
		const thirdId = "{BBBBBBBB-CCCC-DDDD-EEEE-FFFFFFFFFFFF}";
		/** The shadow copy ids the cleanup scripts this test ran named. */
		const cleaned = () =>
			calls()
				.filter((c) => c[0] === "powershell.exe" && c[6]!.includes("$_.ID -eq $id"))
				.map((c) => /\$id = '([^']*)'/u.exec(c[6]!)?.[1]);
		/** The answers to the cleanup calls (code 0), then the shadow copy of this save: not possible (code 4). */
		const answer = (stdout: string, cleanups: number) => {
			respond("powershell.exe", { stdout });
			writeFileSync(join(fakeBin, "powershell.exe.codeseq"), `${"0\n".repeat(cleanups)}4\n`);
		};
		const record = (dir: string, name: string, fields: unknown) =>
			writeFileSync(join(dir, name), typeof fields === "string" ? fields : JSON.stringify(fields));
		/** A process id no process has any more, and one a running process has, with its start. */
		const processes = async () => {
			const ended = spawnSync(process.execPath, ["-e", "0"]).pid;
			const running = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
			cleanupsAfter.push(() => running.kill());
			await new Promise((resolve) => setTimeout(resolve, 200));
			const started = await processStartTokenAsync(running.pid!);
			assert.ok(started, "the test can read a running process's start");
			return { ended, running: { pid: running.pid!, started } };
		};

		test("a save deletes only what a save proven over recorded, and keeps every record it can't be sure of", async () => {
			assert.equal(await fakesAnswer(), true);
			const dir = makeTempDir();
			const controller = createDefaultMountController("win32");
			const imagePath = join(dir, "image.vhdx");
			const { ended, running } = await processes();
			const own = await processStartTokenAsync(process.pid);
			// Over: its process ended, or another process has its id now.
			record(dir, ".image.vhdx.shadow.1-a.json", { pid: ended, started: "1:ended", shadowId: firstId });
			record(dir, ".image.vhdx.shadow.2-b.json", {
				pid: running.pid,
				started: `${running.started}x`,
				shadowId: thirdId,
			});
			record(dir, ".image.vhdx.shadow.3-c.json", { pid: ended, started: "1:ended" });
			// Not proven over: its process runs (this one too), or the record doesn't say which process made it.
			record(dir, ".image.vhdx.shadow.4-d.json", { pid: running.pid, started: running.started, shadowId: secondId });
			record(dir, ".image.vhdx.shadow.5-e.json", { pid: process.pid, started: own, shadowId: secondId });
			record(dir, ".image.vhdx.shadow.6-f.json", { pid: ended, shadowId: secondId });
			record(dir, ".image.vhdx.shadow.7-g.json", "{ not json");
			record(dir, ".image.vhdx.shadow.8-h.json", { pid: ended, started: "1:ended", shadowId: "C:\\not-an-id" });
			record(dir, ".other.vhdx.shadow.9-i.json", { pid: ended, started: "1:ended", shadowId: firstId });
			answer("DELETED\n", 2);

			await assert.rejects(
				controller.checkpoint!({ imagePath, mountPoint: join(dir, "m"), format: "vhdx-ntfs" } as never),
				snapshotErrorWith("no-quick-copy", /.*/u),
			);
			assert.deepEqual(cleaned().sort(), [firstId, thirdId].sort());
			assert.deepEqual(readdirSync(dir).sort(), [
				".image.vhdx.shadow.4-d.json",
				".image.vhdx.shadow.5-e.json",
				".image.vhdx.shadow.6-f.json",
				".image.vhdx.shadow.7-g.json",
				".image.vhdx.shadow.8-h.json",
				".other.vhdx.shadow.9-i.json",
			]);
		});

		// Root reads and writes a record whatever its mode.
		test.skipIf(process.getuid?.() === 0)(
			"a shadow copy whose record can't be rewritten is deleted by the id Windows returned, and the save fails with the write's error",
			async () => {
				assert.equal(await fakesAnswer(), true);
				const dir = makeTempDir();
				const controller = createDefaultMountController("win32");
				const imagePath = join(dir, "image.vhdx");
				// The stand-in makes the shadow copy and leaves its record unreadable and unwritable, as a scanner holding it
				// or a permission change can.
				writeFileSync(
					join(fakeBin, "powershell.exe"),
					FAKE_TOOL.replace(
						"#!/bin/sh\n",
						`#!/bin/sh\ncase "$6" in *"MethodName Create"*) chmod 000 '${dir}'/.image.vhdx.shadow.*.json;; esac\n`,
					),
				);
				respond("powershell.exe", { stdout: `SHADOW\t${firstId}\t${join(dir, "copy.vhdx")}\n` });

				await assert.rejects(
					controller.checkpoint!({ imagePath, mountPoint: join(dir, "m"), format: "vhdx-ntfs" } as never),
					{ code: "EACCES" },
				);
				assert.deepEqual(cleaned(), [firstId]);
				assert.deepEqual(
					readdirSync(dir).filter((name) => name.startsWith(".image.vhdx.shadow.")),
					[],
					"the record of a deleted shadow copy goes with it",
				);
			},
		);

		test("a detach the folder didn't refuse new files through sets the refusal again before it deletes leftover shadow copies", async () => {
			assert.equal(await fakesAnswer(), true);
			const dir = makeTempDir();
			const controller = createDefaultMountController("win32");
			const { ended } = await processes();
			record(dir, ".image.vhdx.shadow.1-a.json", { pid: ended, started: "1:ended", shadowId: firstId });
			// The refusal before the detach doesn't take, so the folder is left taking new files until it is set again.
			respond("powershell.exe", { stdout: "NOT_DENIED\ticacls exited 5: Access is denied.\n" });
			await controller.unmount({
				imagePath: join(dir, "image.vhdx"),
				mountPoint: join(dir, "m"),
				format: "vhdx-ntfs",
			});
			const steps = calls()
				.filter((c) => c[0] === "powershell.exe")
				.map((c) =>
					c[6]!.includes("'*S-1-1-0:(OI)(CI)(WD,AD)'")
						? "refuse"
						: c[6]!.includes("$_.ID -eq $id")
							? "cleanup"
							: "other",
				);
			assert.deepEqual(steps, ["refuse", "other", "refuse", "cleanup"]);
		});

		test("a record stays when its shadow copy isn't one a save makes of the image's volume", async () => {
			assert.equal(await fakesAnswer(), true);
			const dir = makeTempDir();
			const controller = createDefaultMountController("win32");
			const { ended } = await processes();
			record(dir, ".image.vhdx.shadow.1-a.json", { pid: ended, started: "1:ended", shadowId: firstId });
			answer("KEPT\n", 1);
			await assert.rejects(
				controller.checkpoint!({
					imagePath: join(dir, "image.vhdx"),
					mountPoint: join(dir, "m"),
					format: "vhdx-ntfs",
				} as never),
				snapshotErrorWith("no-quick-copy", /.*/u),
			);
			assert.deepEqual(cleaned(), [firstId]);
			assert.deepEqual(readdirSync(dir), [".image.vhdx.shadow.1-a.json"]);
		});

		test("a shadow copy is handed out only for the image file itself, never through a link", async () => {
			assert.equal(await fakesAnswer(), true);
			const dir = makeTempDir();
			const controller = createDefaultMountController("win32");
			answer("UNAVAILABLE\tC:\\images\\wt.vhdx is a link\n", 0);
			await assert.rejects(
				controller.checkpoint!({
					imagePath: join(dir, "image.vhdx"),
					mountPoint: join(dir, "m"),
					format: "vhdx-ntfs",
				} as never),
				snapshotErrorWith("no-quick-copy", /C:\\images\\wt\.vhdx is a link/u),
			);
			const script = calls()
				.filter((c) => c[0] === "powershell.exe")
				.at(-1)![6]!;
			const linkChecks = script.match(/-band \[System\.IO\.FileAttributes\]::ReparsePoint/gu) ?? [];
			assert.ok(script.includes("$leaf = Get-Item -LiteralPath $full -Force"), "the image itself is looked at");
			assert.ok(
				script.includes("([System.IO.File]::GetAttributes($copy) -band [System.IO.FileAttributes]::ReparsePoint)"),
				"so is the image in the shadow copy",
			);
			assert.ok(
				script.includes(
					"$walk = $walk + '\\' + $part; if ([System.IO.File]::GetAttributes($walk) -band [System.IO.FileAttributes]::ReparsePoint)",
				),
				"and every folder down to the image inside the shadow copy, which may differ from the live one",
			);
			assert.equal(
				linkChecks.length,
				4,
				"the folders down to the image, the image, the folders in the copy, and the image in the copy",
			);
		});

		test("a save records itself, by its process and that process's start, before Windows makes its shadow copy", async () => {
			assert.equal(await fakesAnswer(), true);
			const dir = makeTempDir();
			const controller = createDefaultMountController("win32");
			answer("UNAVAILABLE\tthe Volume Shadow Copy service is disabled\n", 0);
			const own = await processStartTokenAsync(process.pid);
			await assert.rejects(
				controller.checkpoint!({
					imagePath: join(dir, "image.vhdx"),
					mountPoint: join(dir, "m"),
					format: "vhdx-ntfs",
				} as never),
				snapshotErrorWith("no-quick-copy", /the Volume Shadow Copy service is disabled/u),
			);
			const script = calls()
				.filter((c) => c[0] === "powershell.exe")
				.at(-1)![6]!;
			const written = /WriteAllText\('[^']*', \('([^']*)' \+ \$created\.ShadowID/u.exec(script)?.[1];
			assert.equal(written, `${JSON.stringify({ pid: process.pid, started: own }).slice(0, -1)},"shadowId":"`);
			assert.deepEqual(readdirSync(dir), [], "a save that couldn't make a shadow copy leaves no record");
		});
	});

	test("marks a refusal to detach that names no program, and not one that names them", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const target = { imagePath: join(dir, "image.vhdx"), mountPoint: join(dir, "m"), format: "vhdx-ntfs" as const };

		respond("powershell.exe", { code: 3, stdout: "" });
		const unnamed = await controller.unmount(target).then(
			() => assert.fail("refused"),
			(error: unknown) => error,
		);
		assert.ok(snapshotErrorWith("busy", /programs are using the folder \(a shell or editor/u, true)(unnamed));
		assert.equal(isUnnamedHolderRefusal(unnamed), true);

		respond("powershell.exe", { code: 3, stdout: "HOLDER\t4242\tcmd.exe\n" });
		const named = await controller.unmount(target).then(
			() => assert.fail("refused"),
			(error: unknown) => error,
		);
		assert.ok(snapshotErrorWith("busy", /programs are using the folder: cmd\.exe \(pid 4242\)/u, true)(named));
		assert.equal(isUnnamedHolderRefusal(named), false);
	});

	test("reports a mount script's refusal only with its tag line, and the other image it names", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("win32");
		const imagePath = join(dir, "image.vhdx");
		const mountPoint = join(dir, "m");

		respond("powershell.exe", { code: 5, stdout: "CLASH\tD:\\images\\twin.vhdx\n" });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" }),
			snapshotErrorWith(
				"mount-mismatch",
				/^Can't attach the worktree image ".*image\.vhdx": the attached disk image "D:\\images\\twin\.vhdx" has the same disk identity,/u,
			),
		);
		respond("powershell.exe", { code: 5, stdout: "FOREIGN\tD:\\other\n" });
		await assert.rejects(
			controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" }),
			snapshotErrorWith("io", `Failed to mount VHDX "${imagePath}" at "${mountPoint}": FOREIGN\tD:\\other`),
		);
	});

	test("a detach that another program interrupts by opening the image is busy, names that program, and says nothing was saved", async () => {
		assert.equal(await fakesAnswer(), true);
		const controller = createDefaultMountController("win32");
		const context = { imagePath: "C:\\images\\wt.vhdx", mountPoint: "C:\\work\\wt", format: "vhdx-ntfs" as const };

		respond("powershell.exe", { code: 9, stdout: "IMAGE_IN_USE\nHOLDER\t4242\tbackup.exe\n" });
		await assert.rejects(
			controller.unmount(context),
			snapshotErrorWith(
				"busy",
				'Nothing was saved: Windows couldn\'t finish detaching the worktree at "C:\\work\\wt", because another program (backup.exe (pid 4242)) opened its image "C:\\images\\wt.vhdx" meanwhile. Close that program, such as a backup or sync tool, then save again.',
				true,
			),
		);
		// The script tells a sharing violation by its HRESULT, which reads the same in every display language.
		assert.ok(lastScript().includes("-like 'HRESULT 0x80070020,*'"), lastScript());
		assert.ok(lastScript().includes("[AtomicWorktreeVolume]::Holders(@($img))"), lastScript());

		respond("powershell.exe", { code: 9, stdout: "IMAGE_IN_USE\n" });
		await assert.rejects(
			controller.unmount(context),
			snapshotErrorWith(
				"busy",
				'Nothing was saved: Windows couldn\'t finish detaching the worktree at "C:\\work\\wt", because another program opened its image "C:\\images\\wt.vhdx" meanwhile. Close that program, such as a backup or sync tool, then save again.',
				true,
			),
		);
	});
});

/** A PowerShell to run scripts with: Windows PowerShell on Windows, else `pwsh` where it is installed. */
const scriptShell = (() => {
	for (const candidate of process.platform === "win32" ? ["powershell.exe", "pwsh"] : ["pwsh"]) {
		if (spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status === 0)
			return candidate;
	}
	return undefined;
})();

describe.skipIf(scriptShell === undefined)("the script that makes a worktree folder refuse new files", () => {
	/**
	 * Runs the script with stand-ins for what it asks Windows: the folder (`kinds`, one per look: "folder", "link", or
	 * "mounted" for a folder a volume is mounted at), its rules as icacls saves them (`rules`, in SDDL), and icacls itself.
	 * Returns the script's answer and the icacls calls.
	 */
	const run = (options: {
		readonly kinds: readonly string[];
		readonly rules: string;
		readonly image?: string;
		readonly mountedDisk?: string;
		readonly denyExitCode?: number;
		/** A file that holds the folder's rules across runs: `/deny` adds the deny to it, `/save` reads it. */
		readonly rulesFile?: string;
		/**
		 * The partitions Windows lists while a volume is mounted at the folder: each one's disk and access paths (`null` for
		 * none, as for a disk's reserved partition).
		 */
		readonly partitions?: readonly { readonly disk: number; readonly paths: readonly string[] | null }[];
		/** The volume mountvol reads from the folder while one is mounted there, or `null` for none. */
		readonly volume?: string | null;
	}) => {
		const dir = makeTempDir();
		const folder = "C:\\work\\repo";
		const callsLog = join(dir, "icacls.log");
		const standIns = [
			`$global:looks = @(${options.kinds.map((kind) => `'${kind}'`).join(", ")})`,
			"$global:look = 0",
			"function Get-Item { $kind = $global:looks[[Math]::Min($global:look, $global:looks.Count - 1)]; $global:look++; [pscustomobject]@{ Attributes = $(if ($kind -eq 'folder') { [System.IO.FileAttributes]'Directory' } elseif ($kind -eq 'file') { [System.IO.FileAttributes]'Archive' } else { [System.IO.FileAttributes]'Directory, ReparsePoint' }) } }",
			`function Get-Partition { $kind = $global:looks[[Math]::Max(0, [Math]::Min($global:look - 1, $global:looks.Count - 1))]; if ($kind -eq 'mounted') { ${(options.partitions ?? [{ disk: 3, paths: [`${folder}\\`, "\\\\?\\Volume{v}\\"] }]).map((partition) => `[pscustomobject]@{ DiskNumber = ${partition.disk}; PartitionNumber = ${partition.paths === null ? 1 : 2}; AccessPaths = ${partition.paths === null ? "$null" : `@(${partition.paths.map((path) => `'${path}'`).join(", ")})`} }`).join("; ")} } }`,
			`function mountvol.exe { $kind = $global:looks[[Math]::Max(0, [Math]::Min($global:look - 1, $global:looks.Count - 1))]; $volume = '${options.volume === undefined ? "\\\\?\\Volume{v}\\" : (options.volume ?? "")}'; if ($kind -eq 'mounted' -and $volume) { '    ' + $volume } else { Write-Error 'The file or directory is not a reparse point.' } }`,
			`function Get-Disk { [pscustomobject]@{ Location = '${options.mountedDisk ?? "C:\\images\\wt.vhdx"}' } }`,
			`function icacls.exe { Add-Content -LiteralPath '${callsLog}' -Value ($args -join ' '); $global:LASTEXITCODE = 0; $rules = $(if ('${options.rulesFile ?? ""}') { Get-Content -Raw -LiteralPath '${options.rulesFile ?? ""}' } else { '${options.rules}' }); if ($args -contains '/deny') { if (${options.denyExitCode ?? 0} -ne 0) { Write-Error 'Access is denied.'; $global:LASTEXITCODE = ${options.denyExitCode ?? 0}; return }; if ('${options.rulesFile ?? ""}') { Set-Content -NoNewline -LiteralPath '${options.rulesFile ?? ""}' -Value ($rules -replace '^D:([A-Z]*)', 'D:$1(D;OICI;0x6;;;WD)') } }; $i = [array]::IndexOf($args, '/save'); if ($i -ge 0) { Set-Content -LiteralPath $args[$i + 1] -Encoding Unicode -Value ("repo` +
				"`r`n" +
				`" + $rules) } }`,
		].join("; ");
		const res = spawnSync(
			scriptShell!,
			["-NoProfile", "-NonInteractive", "-Command", "Invoke-Expression $env:ATOMIC_TEST_SCRIPT"],
			{
				encoding: "utf8",
				env: {
					...process.env,
					ATOMIC_TEST_SCRIPT: `${standIns}; ${windowsRefuseNewEntriesScript(folder, options.image)}`,
				},
			},
		);
		assert.equal(res.status, 0, res.stderr);
		const icacls = existsSync(callsLog) ? readFileSync(callsLog, "utf8").trim().split(/\r?\n/u) : [];
		return { answer: res.stdout.trim().split(/\r?\n/u).at(-1), icacls };
	};
	const everyoneDenied = "D:AI(D;OICI;0x6;;;WD)(A;OICIID;FA;;;BA)";

	test("a folder whose rules then deny everyone new files and folders answers DENIED", () => {
		const rulesFile = join(makeTempDir(), "rules.txt");
		writeFileSync(rulesFile, "D:AI(A;OICIID;FA;;;BA)");
		const { answer, icacls } = run({ kinds: ["folder"], rules: "", rulesFile });
		assert.equal(answer, "DENIED");
		assert.match(icacls[0]!, /^C:\\work\\repo \/save .* \/L$/u, "the folder's own rules are read first");
		assert.equal(icacls[1], "C:\\work\\repo /deny *S-1-1-0:(OI)(CI)(WD,AD) /L");
		assert.match(icacls[2]!, /^C:\\work\\repo \/save .* \/L$/u, "and read back from the folder itself");
	});

	test("a deny that only applies to what is inside the folder doesn't count", () => {
		assert.match(
			run({ kinds: ["folder"], rules: "D:AI(D;OICIIO;0x6;;;WD)(A;OICIID;FA;;;BA)" }).answer!,
			/^NOT_DENIED\t/u,
		);
		assert.match(
			run({ kinds: ["folder"], rules: "D:AI(D;OICI;0x2;;;WD)" }).answer!,
			/^NOT_DENIED\t/u,
			"new folders too",
		);
		assert.match(
			run({ kinds: ["folder"], rules: "D:AI(D;OICI;0x6;;;BU)" }).answer!,
			/^NOT_DENIED\t/u,
			"for everyone",
		);
		assert.equal(run({ kinds: ["folder"], rules: "D:AI(D;OICI;0x6;;;S-1-1-0)" }).answer, "DENIED");
	});

	test("only a deny set on the folder itself, ahead of anything that lets anyone add entries, counts", () => {
		const answer = (rules: string) => run({ kinds: ["folder"], rules }).answer!;
		assert.match(answer("D:AI(D;OICIID;0x6;;;WD)(A;OICIID;FA;;;BA)"), /^NOT_DENIED\t/u, "inherited");
		assert.match(answer("D:(A;OICI;0x6;;;WD)(D;OICI;0x6;;;WD)"), /^NOT_DENIED\t/u, "everyone allowed first");
		assert.match(answer("D:(A;OICI;FA;;;BU)(D;OICI;0x6;;;WD)"), /^NOT_DENIED\t/u, "users allowed first");
		assert.match(answer("D:(A;OICI;0x1301bf;;;AU)(D;OICI;DCLC;;;WD)"), /^NOT_DENIED\t/u, "signed-in users first");
		assert.equal(answer("D:PAI(D;OICI;0x6;;;WD)(A;OICI;FA;;;BU)(A;OICIID;FA;;;BA)"), "DENIED", "deny first");
		assert.match(answer("D:(A;OICI;FA;;;BA)(D;OICI;0x6;;;WD)"), /^NOT_DENIED\t/u, "administrators allowed first");
		assert.match(
			answer("D:(A;OICI;FA;;;S-1-5-21-1004336348-1177238915-682003330-1001)(D;OICI;0x6;;;WD)"),
			/^NOT_DENIED\t/u,
			"a named user allowed first",
		);
		assert.match(
			answer("D:(A;OICI;0x1301bf;;;S-1-5-21-1004336348-1177238915-682003330-1234)(D;OICI;0x6;;;WD)"),
			/^NOT_DENIED\t/u,
			"a group of the user's own allowed first",
		);
		assert.match(
			answer("D:(A;;0x40000000;;;S-1-5-21-1004336348-1177238915-682003330-1001)(D;OICI;0x6;;;WD)"),
			/^NOT_DENIED\t/u,
			"generic write allowed first",
		);
		assert.equal(
			answer("D:(A;OICIIO;FA;;;S-1-5-21-1004336348-1177238915-682003330-1001)(D;OICI;0x6;;;WD)"),
			"DENIED",
			"an allow only for what the folder holds doesn't come into it",
		);
		assert.equal(
			answer("D:(A;OICI;FR;;;S-1-5-21-1004336348-1177238915-682003330-1001)(D;OICI;0x6;;;WD)"),
			"DENIED",
			"an allow that adds nothing doesn't either",
		);
		assert.equal(
			answer("O:BAG:SYD:(D;OICI;0x6;;;WD)S:(D;OICI;0x6;;;WD)"),
			"DENIED",
			"the owner and audit parts are read past",
		);
	});

	test("a refusal already in the folder's own rules isn't added again", () => {
		const { answer, icacls } = run({ kinds: ["folder"], rules: everyoneDenied, denyExitCode: 1 });
		assert.equal(answer, "DENIED");
		assert.equal(icacls.filter((call) => call.includes("/deny")).length, 0);
	});

	test("mounting and detaching again and again leaves exactly one refusal in the folder's rules", () => {
		const rulesFile = join(makeTempDir(), "rules.txt");
		writeFileSync(rulesFile, "D:AI(A;OICIID;FA;;;BA)");
		for (let cycle = 0; cycle < 3; cycle++) {
			assert.equal(run({ kinds: ["folder"], rules: "", rulesFile }).answer, "DENIED");
			assert.equal(run({ kinds: ["mounted"], rules: "", rulesFile, image: "C:\\images\\wt.vhdx" }).answer, "DENIED");
		}
		assert.equal(readFileSync(rulesFile, "utf8").match(/\(D;OICI;0x6;;;WD\)/gu)?.length, 1);
	});

	test("a refusal icacls failed to set doesn't count, and the reason is icacls's own message", () => {
		const { answer } = run({ kinds: ["folder"], rules: "D:AI(A;OICIID;FA;;;BA)", denyExitCode: 5 });
		assert.equal(answer, "NOT_DENIED\ticacls exited 5: Access is denied.");
	});

	test("an Allow rule ahead of the deny is the reason, naming the account it lets write there", () => {
		const user = "S-1-5-21-1004336348-1177238915-682003330-1001";
		const { answer } = run({
			kinds: ["folder"],
			rules: `D:AI(A;OICI;DCLC;;;${user})(D;OICI;DCLC;;;WD)(A;OICIID;FA;;;BA)`,
		});
		assert.equal(
			answer,
			`NOT_DENIED\tan Allow rule for ${user} comes before the deny, so that account can still write there`,
		);
		// The account icacls saves by its two-letter name: on Windows by the name Windows gives it.
		const alias = run({
			kinds: ["mounted"],
			rules: "D:AI(A;OICI;DCLC;;;LA)(D;OICI;DCLC;;;WD)",
			image: "C:\\images\\wt.vhdx",
		});
		const named =
			/^NOT_DENIED\tan Allow rule for (.+) comes before the deny, so that account can still write there$/u.exec(
				alias.answer!,
			)?.[1];
		if (process.platform === "win32") assert.match(named!, /\\/u, alias.answer);
		else assert.equal(named, "LA");
	});

	test("icacls answering yes while the folder's rules still don't show the deny is its own reason", () => {
		const { answer } = run({ kinds: ["folder"], rules: "D:AI(D;OICIIO;0x6;;;WD)" });
		assert.equal(answer, "NOT_DENIED\ticacls exited 0, but the folder's own rules don't show the deny");
	});

	test("a link at the folder is left alone, before icacls touches anything", () => {
		const { answer, icacls } = run({ kinds: ["link"], rules: everyoneDenied });
		assert.equal(answer, "NOT_DENIED\tit is a link, so Atomic left it alone");
		assert.deepEqual(icacls, []);
	});

	test("a file where the worktree's folder should be is left alone, before icacls touches anything", () => {
		const { answer, icacls } = run({ kinds: ["file"], rules: everyoneDenied });
		assert.equal(answer, "NOT_DENIED\tit is a file, not a folder, so Atomic left it alone");
		assert.deepEqual(icacls, []);
	});

	test("a folder that turns into a link while its rules are set doesn't count", () => {
		const { answer } = run({ kinds: ["folder", "link"], rules: "D:AI(A;OICIID;FA;;;BA)" });
		assert.match(answer!, /^NOT_DENIED\tit turned into a link/u);
	});

	test("a folder the worktree's own image is mounted at gets the refusal on the folder itself", () => {
		const { answer, icacls } = run({ kinds: ["mounted"], rules: everyoneDenied, image: "C:\\images\\wt.vhdx" });
		assert.equal(answer, "DENIED");
		assert.ok(icacls[0]!.endsWith("/L"), "set on the folder, not through it");
	});

	test("a folder the worktree's own image is mounted at is told by the volume there, whatever the spelling", () => {
		const volume = "\\\\?\\Volume{v}\\";
		const own = (paths: readonly string[], mountedDisk?: string) =>
			run({
				kinds: ["mounted"],
				rules: everyoneDenied,
				image: "C:\\images\\wt.vhdx",
				partitions: [{ disk: 3, paths: [...paths, volume] }],
				mountedDisk,
			}).answer;
		assert.equal(own(["c:/WORK/Repo"]), "DENIED", "case, slashes, no trailing \\");
		assert.equal(own(["\\\\?\\C:\\work\\repo\\"]), "DENIED", "a \\\\?\\ prefix");
		assert.equal(own(["C:\\work\\repo\\"], "c:/IMAGES/WT.vhdx"), "DENIED", "the image's path spelled another way");
	});

	test("a partition Windows lists without access paths, as a disk's reserved one, doesn't end the search", () => {
		// Each GPT disk, the worktree's own image too, lists its reserved partition first, with no access paths at all.
		const { answer } = run({
			kinds: ["mounted"],
			rules: everyoneDenied,
			image: "C:\\images\\wt.vhdx",
			partitions: [
				{ disk: 4, paths: null },
				{ disk: 4, paths: ["C:\\work\\repo\\", "\\\\?\\Volume{v}\\"] },
			],
		});
		assert.equal(answer, "DENIED");
	});

	test("a folder Windows still lists for a partition, but that shows no volume now, is a link", () => {
		const { answer, icacls } = run({
			kinds: ["mounted"],
			rules: everyoneDenied,
			image: "C:\\images\\wt.vhdx",
			partitions: [{ disk: 3, paths: ["C:\\work\\repo\\", "\\\\?\\Volume{v}\\"] }],
			volume: null,
		});
		assert.equal(answer, "NOT_DENIED\tit is a link, so Atomic left it alone");
		assert.deepEqual(icacls, []);
	});

	test("a volume at the folder that Windows doesn't list for that folder is left alone", () => {
		const contradiction =
			"NOT_DENIED\tthe volume mounted at it (\\\\?\\Volume{b}\\) isn't one Windows lists for that folder, so Atomic left it alone";
		const listedElsewhere = run({
			kinds: ["mounted"],
			rules: everyoneDenied,
			image: "C:\\images\\wt.vhdx",
			partitions: [
				{ disk: 3, paths: ["C:\\work\\repo\\", "\\\\?\\Volume{a}\\"] },
				{ disk: 4, paths: ["\\\\?\\Volume{b}\\"] },
			],
			volume: "\\\\?\\Volume{b}\\",
		});
		assert.equal(listedElsewhere.answer, contradiction, "the folder listed for one volume, another one there");
		assert.deepEqual(listedElsewhere.icacls, []);
		assert.equal(
			run({
				kinds: ["mounted"],
				rules: everyoneDenied,
				image: "C:\\images\\wt.vhdx",
				partitions: [{ disk: 3, paths: ["\\\\?\\Volume{b}\\"] }],
				volume: "\\\\?\\Volume{b}\\",
			}).answer,
			contradiction,
			"the volume's partition doesn't list the folder",
		);
		assert.equal(
			run({
				kinds: ["mounted"],
				rules: everyoneDenied,
				image: "C:\\images\\wt.vhdx",
				partitions: [{ disk: 3, paths: ["C:\\work\\repo\\", "\\\\?\\Volume{a}\\"] }],
				volume: "\\\\?\\Volume{b}\\",
			}).answer,
			contradiction,
			"the folder listed for one volume, and no partition for the one there",
		);
		assert.equal(
			run({ kinds: ["mounted"], rules: everyoneDenied, image: "C:\\images\\wt.vhdx", partitions: [] }).answer,
			"NOT_DENIED\ta volume Atomic didn't mount there is mounted at it, so Atomic left it alone",
			"a volume no partition lists, with the folder listed nowhere",
		);
	});

	test.skipIf(process.platform === "win32")(
		"detaching a plain worktree and mounting it again, as a save does, finds nothing to report",
		async () => {
			// The worktree's own volume is mounted at W. Windows lists the image's reserved partition first, with no access
			// paths, and the folder spelled another way (`\` and capitals). The script itself runs, with stand-ins for what
			// it asks Windows that follow the mount.
			const dir = makeTempDir();
			const mountPoint = join(dir, "wt");
			mkdirSync(mountPoint);
			const imagePath = join(dir, "image.vhdx");
			const state = join(dir, "state");
			const rules = join(dir, "rules.txt");
			writeFileSync(state, "mounted");
			writeFileSync(rules, "D:AI(D;OICI;0x6;;;WD)(A;OICIID;FA;;;BA)");
			const mounted = `(Get-Content -Raw -LiteralPath '${state}').Trim() -eq 'mounted'`;
			writeFileSync(
				join(fakeBin, "standins.ps1"),
				[
					`function Get-Item { [pscustomobject]@{ Attributes = $(if (${mounted}) { [System.IO.FileAttributes]'Directory, ReparsePoint' } else { [System.IO.FileAttributes]'Directory' }) } }`,
					`function Get-Partition { if (${mounted}) { [pscustomobject]@{ DiskNumber = 3; PartitionNumber = 1; AccessPaths = $null }; [pscustomobject]@{ DiskNumber = 3; PartitionNumber = 2; AccessPaths = @('${mountPoint.replaceAll("/", "\\").toUpperCase()}\\', '\\\\?\\Volume{v}\\') } } }`,
					`function mountvol.exe { if (${mounted}) { '    \\\\?\\Volume{v}\\' } else { Write-Error 'The file or directory is not a reparse point.' } }`,
					`function Get-Disk { [pscustomobject]@{ Location = '${imagePath}' } }`,
					`function icacls.exe { $global:LASTEXITCODE = 0; $r = Get-Content -Raw -LiteralPath '${rules}'; if ($args -contains '/deny' -and $r -notmatch '\\(D;OICI;0x6;;;WD\\)') { Set-Content -NoNewline -LiteralPath '${rules}' -Value ($r -replace '^D:([A-Z]*)', 'D:$1(D;OICI;0x6;;;WD)') }; $i = [array]::IndexOf($args, '/save'); if ($i -ge 0) { Set-Content -LiteralPath $args[$i + 1] -Encoding Unicode -Value ("wt\`r\`n" + $r) } }`,
				].join("\n"),
			);
			const pwsh = spawnSync("sh", ["-c", "command -v pwsh"], { encoding: "utf8" }).stdout.trim();
			writeFileSync(
				join(fakeBin, "powershell.exe"),
				[
					"#!/bin/sh",
					'd=$(dirname "$0"); script=$6',
					'case "$script" in',
					`  *"S-1-1-0:(OI)(CI)(WD,AD)"*) ATOMIC_TEST_SCRIPT="$(cat "$d/standins.ps1"); $script" exec '${pwsh}' -NoProfile -NonInteractive -Command 'Invoke-Expression $env:ATOMIC_TEST_SCRIPT' ;;`,
					// The mount script also detaches the image when it can't mount it, so it is told apart first.
					`  *Add-PartitionAccessPath*) printf mounted > '${state}'; printf 'MOUNTED\\t1\\t1\\t3\\t{D3}\\t{P3}\\t\\\\\\\\?\\\\Volume{v}\\\\\\n' ;;`,
					`  *Dismount-DiskImage*) printf detached > '${state}' ;;`,
					"esac",
					"exit 0",
					"",
				].join("\n"),
			);
			const controller = createDefaultMountController("win32");

			await controller.unmount({ imagePath, mountPoint, format: "vhdx-ntfs" });
			assert.equal(readFileSync(state, "utf8"), "detached");
			await controller.mount({ imagePath, mountPoint, format: "vhdx-ntfs" });
			assert.equal(readFileSync(state, "utf8"), "mounted");
			assert.equal(unprotectedWorktreeFolder(mountPoint), undefined);
			assert.equal(
				readFileSync(rules, "utf8"),
				"D:AI(D;OICI;0x6;;;WD)(A;OICIID;FA;;;BA)",
				"and the rules stay as they were",
			);
		},
	);

	test("a folder another disk is mounted at, or one whose image isn't known, is left alone", () => {
		const other = run({
			kinds: ["mounted"],
			rules: everyoneDenied,
			image: "C:\\images\\wt.vhdx",
			mountedDisk: "D:\\elsewhere.vhdx",
		});
		assert.equal(
			other.answer,
			"NOT_DENIED\ta volume Atomic didn't mount there is mounted at it, so Atomic left it alone",
		);
		assert.deepEqual(other.icacls, []);
		assert.deepEqual(run({ kinds: ["mounted"], rules: everyoneDenied }).icacls, []);
	});
});

describe.skipIf(process.platform === "win32")("macOS mount controller commands", () => {
	/** The calls, without the `hdiutil info` (and the mount table it falls back to) that a detach no save checked runs first. */
	const detachCalls = () =>
		calls().filter(([tool, op]) => !(tool === "hdiutil" && op === "info") && !(tool === "mount" && op === undefined));
	const advice = (mountPoint: string) =>
		`Close shells or editors inside the worktree or run \`atomic snapshots save --worktree ${quoteShellWord(mountPoint)}\` from outside the worktree and retry; to detach anyway, run \`atomic snapshots save --force\` (those programs then lose their open files).`;

	test("creates case-sensitive sparse images and attaches and detaches them with hdiutil", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		const imagePath = join(dir, "images", "tree.sparseimage");
		const mountPoint = join(dir, "mnt");

		await controller.createImage!({ imagePath, sizeBytes: 123456, format: "apfs-sparseimage" });
		await controller.mount({ imagePath, mountPoint, format: "apfs-sparseimage" });
		await controller.unmount({ imagePath, mountPoint, format: "apfs-sparseimage" });

		assert.ok(existsSync(dirname(imagePath)));
		assert.ok(statSync(mountPoint).isDirectory());
		assert.deepEqual(detachCalls(), [
			[
				"hdiutil",
				"create",
				"-type",
				"SPARSE",
				// 123456 bytes in 512-byte sectors, rounded up.
				"-sectors",
				"242",
				"-fs",
				"Case-sensitive APFS",
				"-volname",
				"AtomicWorktree",
				"-ov",
				imagePath,
			],
			["hdiutil", "attach", "-nobrowse", "-mountpoint", mountPoint, imagePath],
			["hdiutil", "detach", mountPoint],
		]);
	});

	test("keeps volume metadata out of a mounted Git worktree and leaves an empty volume empty", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		const empty = join(dir, "empty");
		await controller.mount({ imagePath: join(dir, "e.sparseimage"), mountPoint: empty, format: "apfs-sparseimage" });
		assert.deepEqual(readdirSync(empty), []);

		const mountPoint = join(dir, "mnt");
		mkdirSync(join(mountPoint, ".git", "info"), { recursive: true });
		writeFileSync(join(mountPoint, ".git", "info", "exclude"), "# local\n/.Trashes/");
		await controller.mount({ imagePath: join(dir, "i.sparseimage"), mountPoint, format: "apfs-sparseimage" });
		assert.ok(existsSync(join(mountPoint, ".fseventsd", "no_log")));
		const expected = "# local\n/.Trashes/\n/.fseventsd/\n/.Spotlight-V100/\n/.TemporaryItems/\n";
		assert.equal(readFileSync(join(mountPoint, ".git", "info", "exclude"), "utf8"), expected);
		await controller.mount({ imagePath: join(dir, "i.sparseimage"), mountPoint, format: "apfs-sparseimage" });
		assert.equal(readFileSync(join(mountPoint, ".git", "info", "exclude"), "utf8"), expected);

		const fresh = join(dir, "fresh");
		mkdirSync(join(fresh, ".git", "info"), { recursive: true });
		writeFileSync(join(fresh, ".git", "info", "exclude"), "");
		await controller.mount({ imagePath: join(dir, "j.sparseimage"), mountPoint: fresh, format: "apfs-sparseimage" });
		assert.equal(
			readFileSync(join(fresh, ".git", "info", "exclude"), "utf8"),
			"/.fseventsd/\n/.Spotlight-V100/\n/.Trashes/\n/.TemporaryItems/\n",
		);
	});

	test("explains a refused attach and reports other hdiutil failures", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		const imagePath = join(dir, "tree.sparseimage");
		const mountPoint = join(dir, "mnt");
		const context = { imagePath, mountPoint, format: "apfs-sparseimage" as const };

		respond("hdiutil", { code: 1, stderr: "hdiutil: attach failed - Permission denied\n" });
		await assert.rejects(
			controller.mount(context),
			snapshotErrorWith(
				"privileges",
				`macOS refused to mount the worktree image at "${mountPoint}" (Permission denied). Move the worktree, snapshots.imageDir, and snapshots.baseCacheDir onto the macOS startup disk and retry. (hdiutil: attach failed - Permission denied)`,
			),
		);
		respond("hdiutil", { code: 1, stderr: "hdiutil: create failed - no space\n" });
		await assert.rejects(
			controller.createImage!({ imagePath, sizeBytes: 1, format: "apfs-sparseimage" }),
			snapshotErrorWith("io", `hdiutil create failed for "${imagePath}": hdiutil: create failed - no space`),
		);
		await assert.rejects(
			controller.mount(context),
			snapshotErrorWith("io", `hdiutil attach failed for "${imagePath}": hdiutil: create failed - no space`),
		);
		respond("hdiutil", { code: 1, stdout: "only on stdout\n" });
		await assert.rejects(
			controller.mount(context),
			snapshotErrorWith("io", `hdiutil attach failed for "${imagePath}": only on stdout`),
		);
	});

	test("treats an image that is already detached as done", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		const context = { imagePath: join(dir, "t"), mountPoint: join(dir, "mnt"), format: "apfs-sparseimage" as const };
		respond("hdiutil", { code: 1, stderr: "hdiutil: detach failed - No such file or directory" });
		await controller.unmount(context);
		respond("hdiutil", { code: 1, stderr: "disk is not mounted" });
		await controller.unmount(context);
		assert.equal(detachCalls().length, 2);
	});

	test("retries a busy detach, then names the processes holding the worktree", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		const mountPoint = join(dir, "mnt");
		const context = { imagePath: join(dir, "t"), mountPoint, format: "apfs-sparseimage" as const };
		const busy = "hdiutil: couldn't unmount disk4 - Resource busy";

		respond("hdiutil", { code: 16, stderr: busy });
		respond("lsof", { stdout: "p101\nczsh\nf3\np202\ncvim\n" });
		await assert.rejects(
			controller.unmount(context),
			snapshotErrorWith(
				"busy",
				`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 4 times over 7 seconds). Open processes: zsh (pid 101), vim (pid 202). ${advice(mountPoint)} (${busy})`,
				true,
			),
		);
		assert.equal(detachCalls().filter((c) => c[0] === "hdiutil").length, 4);
		assert.deepEqual(
			calls().find((c) => c[0] === "lsof"),
			["lsof", "-F", "pc", "+f", "--", mountPoint],
		);

		clearCalls();
		// The first exit code answers the `hdiutil info` that runs before the detach.
		writeFileSync(join(fakeBin, "hdiutil.codeseq"), "0\n16\n0\n");
		await controller.unmount(context);
		assert.equal(detachCalls().filter((c) => c[0] === "hdiutil").length, 2);
		rmSync(join(fakeBin, "hdiutil.codeseq"), { force: true });
	});

	test("gives up on a failing detach at once when it is not busy, and without holders when lsof fails", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		const mountPoint = join(dir, "mnt");
		const context = { imagePath: join(dir, "t"), mountPoint, format: "apfs-sparseimage" as const };

		respond("hdiutil", { code: 1, stderr: "hdiutil: detach failed - unexpected" });
		await assert.rejects(
			controller.unmount(context),
			snapshotErrorWith("io", `hdiutil detach failed for "${mountPoint}": hdiutil: detach failed - unexpected`),
		);
		assert.equal(detachCalls().length, 1);

		respond("hdiutil", { code: 16, stderr: "busy" });
		respond("lsof", { code: 1 });
		await assert.rejects(
			controller.unmount(context),
			snapshotErrorWith(
				"busy",
				`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 4 times over 7 seconds). ${advice(mountPoint)} (busy)`,
				true,
			),
		);
	});

	test("lists at most six busy holders", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		respond("hdiutil", { code: 16, stderr: "busy" });
		respond("lsof", { stdout: Array.from({ length: 8 }, (_, i) => `p${i}\nctool${i}\n`).join("") });
		await assert.rejects(
			controller.unmount({ imagePath: join(dir, "i"), mountPoint: join(dir, "m"), format: "apfs-sparseimage" }),
			(error) =>
				isSnapshotError(error) &&
				error.message.includes(
					"Open processes: tool0 (pid 0), tool1 (pid 1), tool2 (pid 2), tool3 (pid 3), tool4 (pid 4), tool5 (pid 5).",
				),
		);
	});

	test("steps out of the worktree to detach it and back in after it is attached again", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		const mountPoint = join(dir, "mnt");
		const inside = join(mountPoint, "sub");
		mkdirSync(inside, { recursive: true });
		const context = { imagePath: join(dir, "i"), mountPoint, format: "apfs-sparseimage" as const };
		const moves: string[] = [];
		let cwd = inside;
		let refuseFirstMove = false;
		vi.spyOn(process, "cwd").mockImplementation(() => cwd);
		vi.spyOn(process, "chdir").mockImplementation((target: string) => {
			moves.push(target);
			if (refuseFirstMove && moves.length === 1) throw new Error("cannot move there");
		});

		await controller.unmount(context);
		assert.deepEqual(moves, [dir]);
		await controller.mount(context);
		assert.deepEqual(moves, [dir, inside]);
		await controller.mount(context);
		assert.deepEqual(moves, [dir, inside]);

		moves.length = 0;
		cwd = mountPoint;
		refuseFirstMove = true;
		respond("hdiutil", { code: 1, stderr: "hdiutil: detach failed - unexpected" });
		await assert.rejects(controller.unmount(context), snapshotErrorWith("io", /^hdiutil detach failed/u));
		assert.deepEqual(moves, [dir, tmpdir(), mountPoint]);
		respond("hdiutil", {});
		await controller.mount(context);
		assert.deepEqual(moves, [dir, tmpdir(), mountPoint]);

		moves.length = 0;
		cwd = dir;
		await controller.unmount(context);
		await controller.mount(context);
		assert.deepEqual(moves, []);
	});

	test("reads the mount table to tell whether a folder is mounted", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const controller = createDefaultMountController("darwin");
		const mounted = join(dir, "mounted dir");
		mkdirSync(mounted);
		respond("mount", {
			stdout: `/dev/disk1s1 on / (apfs, local)\n/dev/disk4s1 on ${mounted} (apfs, local, nodev)\n`,
		});
		assert.equal(await controller.isMounted!(mounted), true);
		assert.equal(await controller.isMounted!(join(dir, "other")), false);
		assert.equal(await controller.isMounted!(`${mounted}/../mounted dir`), true);
		respond("mount", { code: 1, stdout: `/dev/disk4s1 on ${mounted} (apfs)\n` });
		assert.equal(await controller.isMounted!(mounted), false);
	});
});

describe.skipIf(process.platform !== "linux")("attaching a private Linux copy read-only", () => {
	/** An error whose message names `step`. */
	const naming = (step: string) => (error: unknown) => error instanceof Error && error.message.includes(step);

	test("mounts read-write to replay the log, remounts read-only, and names each step that fails", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const copyPath = join(dir, "copy.img");
		const folder = join(dir, "mnt");
		mkdirSync(folder);
		fakeMountInfo.value = "1 0 0:1 / / rw - ext4 /dev/root rw\n";

		const detachCopy = await attachPrivateLinuxCopyReadOnly(copyPath, folder);
		assert.deepEqual(calls(), [
			["mount", "-o", "loop,nouuid,nosuid,nodev,noexec,noatime", copyPath, folder],
			["mount", "-o", "remount,ro", folder],
		]);

		respond("umount", { code: 32, stderr: "umount: target is busy." });
		await assert.rejects(detachCopy(), naming(`unmount the private copy attach of "${copyPath}"`));
		respond("umount", {});

		// Initial mount fails: names the attach step and doesn't leave a mount behind.
		respond("mount", { code: 32, stderr: "mount: wrong fs type." });
		await assert.rejects(
			attachPrivateLinuxCopyReadOnly(copyPath, folder),
			naming(`attach "${copyPath}" at "${folder}"`),
		);

		// Initial mount succeeds, remount,ro fails, detach succeeds: reports the remount step.
		clearCalls();
		respond("mount", { stderr: "mount: remount failed." });
		writeFileSync(join(fakeBin, "mount.codeseq"), "0\n32\n");
		await assert.rejects(
			attachPrivateLinuxCopyReadOnly(copyPath, folder),
			naming(`make the copy of "${copyPath}" at "${folder}" read-only`),
		);
		assert.deepEqual(calls().at(-1), ["umount", folder]);

		// Both remount,ro and detach fail: reports io error naming both failures and sudo umount.
		writeFileSync(join(fakeBin, "mount.codeseq"), "0\n32\n");
		respond("umount", { code: 32, stderr: "umount: target is busy." });
		await assert.rejects(
			attachPrivateLinuxCopyReadOnly(copyPath, folder),
			(error: unknown) =>
				isSnapshotError(error) &&
				error.code === "io" &&
				error.retryable === false &&
				error.message.includes(`The copy of a saved version at "${folder}" may still be attached`) &&
				error.message.includes(`sudo umount ${quoteShellWord(folder, "linux")}`),
		);
	});

	test("stops a detached-image listing read the caller stopped with the caller's reason, leaving no folder behind", async () => {
		assert.equal(await fakesAnswer(), true);
		const dir = makeTempDir();
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, "");
		const stop = new AbortController();
		const reason = new Error("the save was stopped");
		stop.abort(reason);
		await assert.rejects(readDetachedImageListing(imagePath, "xfs-raw", stop.signal), (error) => error === reason);
		assert.deepEqual(readdirSync(dir), ["worktree.img"]);
	});
});

describe.skipIf(process.platform !== "linux")("detaching what a killed log-replay copy left attached", () => {
	/**
	 * A log-replay folder of this account (its path holding a space, which /proc/self/mountinfo shows as `\040`) whose
	 * record names a copy in a folder whose name holds what Linux appends to a deleted backing file, attached at `mnt`.
	 */
	function leftAttached() {
		const dir = join(makeTempDir(), "my images");
		const staging = join(dir, ".atomic-logclean-4194399-0000aaaa-x");
		mkdirSync(join(staging, "mnt"), { recursive: true, mode: 0o700 });
		const image = join(dir, "wt (deleted) one", "copy.img");
		writeFileSync(join(staging, "image"), `${image}\n`);
		const folder = join(staging, "mnt");
		const line = (mountPoint: string, options: string, fsType: string, source: string) =>
			`42 1 7:9 / ${mountPoint.replaceAll(" ", "\\040")} ${options} shared:1 - ${fsType} ${source} ${options}\n`;
		const root = "1 0 0:1 / / rw - ext4 /dev/root rw\n";
		const mountInfo = (...lines: string[]) => {
			fakeMountInfo.value = `${root}${lines.join("")}`;
		};
		mountInfo(line(folder, "rw,relatime", "xfs", "/dev/loop9"));
		// Linux shows a backing file deleted since the attach with " (deleted)" appended.
		sysBlock.loops = { loop9: { path: `${image} (deleted)` } };
		return { staging, folder, image, line, mountInfo };
	}

	async function detaches(staging: string): Promise<boolean> {
		clearCalls();
		await detachStaleLogReplayCopy(staging);
		return calls().some((call) => call[0] === "umount");
	}

	test("detaches the copy the folder's record names, and names the step when that fails", async () => {
		assert.equal(await fakesAnswer(), true);
		const { staging, folder } = leftAttached();
		assert.equal(await detaches(staging), true);
		assert.deepEqual(calls(), [["umount", folder]]);

		respond("umount", { code: 32, stderr: "umount: target is busy." });
		await assert.rejects(
			detachStaleLogReplayCopy(staging),
			(error: unknown) =>
				error instanceof Error && error.message.includes(`detach the copy left mounted at "${folder}"`),
		);
	});

	test("leaves everything as it is unless the folder, its record, the mount and the loop device all agree", async () => {
		assert.equal(await fakesAnswer(), true);
		const cases: ReadonlyArray<readonly [string, (env: ReturnType<typeof leftAttached>) => unknown]> = [
			["a missing folder", ({ staging }) => `${staging}-gone`],
			[
				"a link to the folder",
				({ staging }) => {
					symlinkSync(staging, `${staging}-link`);
					return `${staging}-link`;
				},
			],
			["no record", ({ staging }) => rmSync(join(staging, "image"))],
			[
				"a record that is a folder",
				({ staging }) => {
					rmSync(join(staging, "image"));
					mkdirSync(join(staging, "image"));
				},
			],
			[
				"an empty record, with a loop device whose backing file is gone",
				({ staging }) => {
					writeFileSync(join(staging, "image"), "\n");
					sysBlock.loops = { loop9: { code: "ENOENT" } };
				},
			],
			[
				"a mount list that can't be read",
				() => {
					fakeMountInfo.value = null;
				},
			],
			[
				"two mounts stacked at its folder",
				({ folder, line, mountInfo }) =>
					mountInfo(line(folder, "rw", "xfs", "/dev/loop9"), line(folder, "rw", "xfs", "/dev/loop9")),
			],
			[
				"a mount holding another file system",
				({ folder, line, mountInfo }) => mountInfo(line(folder, "rw", "ext4", "/dev/loop9")),
			],
			[
				"a loop device whose backing file is gone",
				() => {
					sysBlock.loops = { loop9: { code: "ENOENT" } };
				},
			],
			[
				"a loop device backed by another image",
				() => {
					sysBlock.loops = { loop9: { path: "/images/other.img" } };
				},
			],
		];
		for (const [name, change] of cases) {
			const env = leftAttached();
			// A change may name another path to sweep instead of the folder.
			const other = change(env);
			const target = typeof other === "string" ? other : env.staging;
			assert.equal(await detaches(target), false, name);
		}
		// Unreadable record (only effective when not running as root).
		if (process.getuid?.() !== 0) {
			const env = leftAttached();
			chmodSync(join(env.staging, "image"), 0);
			try {
				assert.equal(await detaches(env.staging), false, "a record that can't be read");
			} finally {
				chmodSync(join(env.staging, "image"), 0o600);
			}
		}
	});
});
