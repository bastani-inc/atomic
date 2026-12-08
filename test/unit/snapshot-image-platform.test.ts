import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { pbkdf2 } from "node:crypto";
import { getEventListeners } from "node:events";
import {
	accessSync,
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	ftruncateSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, test } from "vitest";
import { LINUX_SYSTEM_FOLDERS } from "../../packages/coding-agent/src/core/snapshots/host-tools.js";
import {
	ancestorProcessIds,
	heldOnlyBy,
	holdersOutside,
	imageMayBeAttached,
	noQuickCopyError,
	noQuickCopyStatusNote,
	quoteShellWord,
	sessionProcessIds,
	volumeMountFolder,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	type BackingFileStatStamp,
	backingFileUnchanged,
	cloneImageReflinkOrCopy,
	createDefaultMountController,
	createSocketMountController,
	fdatasyncFile,
	formatBytesHuman,
	imageExtensionForFormat,
	isSnapshotError,
	platformImageFormat,
	probeQuickImageCopy,
	readBackingFileStamp,
	readFdStatStamp,
	resolveMountController,
	runCommandAsync,
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotMountController,
	supportsTurnEndSnapshots,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { installFakeCommands } from "../helpers/fake-commands.ts";

const pbkdf2Async = promisify(pbkdf2);

const tempDirs: string[] = [];
const servers: Server[] = [];
const openFds: number[] = [];

/** A new temporary folder, by its real path (macOS links /var to /private/var, and a child's cwd is a real path). */
function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-img-plat-")));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop()!;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	while (openFds.length > 0) {
		try {
			closeSync(openFds.pop()!);
		} catch {}
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function snapshotErrorWith(code: string, message?: string | RegExp): (error: unknown) => boolean {
	return (error) =>
		isSnapshotError(error) &&
		error.code === code &&
		(message === undefined ||
			(typeof message === "string" ? error.message === message : message.test(error.message)));
}

describe("platform image formats", () => {
	test("maps each supported OS to its image format and file extension", () => {
		assert.equal(platformImageFormat("linux"), "xfs-raw");
		assert.equal(platformImageFormat("win32"), "vhdx-ntfs");
		assert.equal(platformImageFormat("darwin"), "apfs-sparseimage");
		assert.equal(platformImageFormat(), platformImageFormat(process.platform));
		assert.equal(imageExtensionForFormat("xfs-raw"), ".img");
		assert.equal(imageExtensionForFormat("vhdx-ntfs"), ".vhdx");
		assert.equal(imageExtensionForFormat("apfs-sparseimage"), ".sparseimage");
	});

	test("refuses an unsupported OS with an os-mismatch error", () => {
		assert.throws(
			() => platformImageFormat("freebsd"),
			snapshotErrorWith("os-mismatch", 'Disk-image worktree snapshots are not supported on platform "freebsd".'),
		);
		assert.throws(
			() => createDefaultMountController("aix"),
			snapshotErrorWith("os-mismatch", 'No disk-image mount controller available for platform "aix".'),
		);
		for (const refuse of [() => platformImageFormat("freebsd"), () => createDefaultMountController("aix")]) {
			assert.throws(
				refuse,
				(error) => isSnapshotError(error) && error.retryable === false,
				"not something to retry",
			);
		}
	});

	test("reports turn-end snapshot support by OS, controller, helper and quick-copy ability", () => {
		const base = { mount: async () => {}, unmount: async () => {} };
		const withFreeze = { ...base, freeze: async () => {}, thaw: async () => {} };
		const quick = { supported: true, dir: "/img" };
		const slow = { supported: false, dir: "/img", fsType: "ext4" };
		const fix = "set snapshots.imageDir to a folder on XFS (formatted with reflink=1) or btrfs";
		const unknown =
			"Turn-end snapshots are off: Atomic couldn't check whether the folder that holds this worktree's disk image can make a quick copy. Snapshots are saved when the session sleeps or closes.";
		const noCopy = `Turn-end snapshots are off for this worktree: the folder that holds its disk image (/img, ext4) can't make a quick copy, so a save would pause the worktree until the whole diff finished. Snapshots are saved when the session sleeps or closes. For snapshots at every turn end, ${fix}.`;
		const noClone =
			"Turn-end snapshots are off for this worktree: the folder that holds its disk image (/img, hfs) can't clone files, so a save would have to detach the worktree. Snapshots are saved when the session sleeps or closes. For snapshots at every turn end, set snapshots.imageDir to a folder on an APFS volume, such as the startup disk.";
		const windowsUnchecked =
			"Turn-end snapshots are off: Atomic couldn't check whether Windows can make a shadow copy of this worktree's disk image, which needs Atomic running elevated, the Volume Shadow Copy service on, and the image on a local NTFS, ReFS or Dev Drive volume with a drive letter. Snapshots are saved when the session ends or when you run `atomic snapshots save`.";
		const hostCannot =
			"Turn-end snapshots are off: the host's mount controller can't copy or pause the worktree image while it is mounted, so snapshots are saved when the session ends or when you run `atomic snapshots save`.";

		assert.deepEqual(supportsTurnEndSnapshots("darwin", { ...base, checkpoint: async () => ({}) }), {
			supported: true,
		});
		assert.deepEqual(supportsTurnEndSnapshots("linux", undefined, undefined, "/run/helper.sock"), {
			supported: true,
		});
		assert.deepEqual(supportsTurnEndSnapshots("darwin", undefined, undefined, "/run/helper.sock"), {
			supported: false,
			note: "Turn-end snapshots are off on macOS with a mount helper (snapshots.mountHelper): snapshots are saved when the session ends or when you run `atomic snapshots save`.",
		});
		assert.deepEqual(supportsTurnEndSnapshots("linux", base, undefined, "/run/helper.sock"), {
			supported: false,
			note: hostCannot,
		});
		assert.deepEqual(supportsTurnEndSnapshots("linux", undefined, quick), { supported: true });
		assert.deepEqual(supportsTurnEndSnapshots("linux"), { supported: false, note: unknown });
		assert.deepEqual(supportsTurnEndSnapshots("linux", undefined, slow), { supported: false, note: noCopy });
		assert.deepEqual(supportsTurnEndSnapshots("win32", withFreeze, quick), { supported: true });
		assert.deepEqual(supportsTurnEndSnapshots("win32", withFreeze), { supported: false, note: unknown });
		assert.deepEqual(supportsTurnEndSnapshots("linux", { ...base, freeze: async () => {} }, quick), {
			supported: false,
			note: hostCannot,
		});
		assert.deepEqual(supportsTurnEndSnapshots("win32"), { supported: false, note: windowsUnchecked });
		assert.deepEqual(supportsTurnEndSnapshots("win32", undefined, quick), {
			supported: false,
			note: windowsUnchecked,
		});
		assert.deepEqual(supportsTurnEndSnapshots("win32", undefined, undefined, "\\\\.\\pipe\\helper"), {
			supported: false,
			note: "Turn-end snapshots are off on Windows with a mount helper (snapshots.mountHelper): snapshots are saved when the session ends or when you run `atomic snapshots save`.",
		});
		assert.deepEqual(supportsTurnEndSnapshots("win32", base), { supported: false, note: hostCannot });
		assert.deepEqual(supportsTurnEndSnapshots("darwin", undefined, quick), { supported: true });
		assert.deepEqual(supportsTurnEndSnapshots("darwin"), { supported: false, note: unknown });
		assert.deepEqual(
			supportsTurnEndSnapshots("darwin", undefined, { supported: false, dir: "/img", fsType: "hfs" }),
			{
				supported: false,
				note: noClone,
			},
		);
		// The built-in Windows controller copies a mounted image through a shadow copy and the macOS one through a clone;
		// a worktree's own check decides.
		assert.equal(supportsTurnEndSnapshots("win32", createDefaultMountController("win32")).supported, true);
		assert.equal(supportsTurnEndSnapshots("darwin", createDefaultMountController("darwin")).supported, true);
		assert.equal(supportsTurnEndSnapshots("darwin", createDefaultMountController("linux"), quick).supported, true);
		assert.deepEqual(supportsTurnEndSnapshots(), supportsTurnEndSnapshots(process.platform));
	});

	test("each OS controller refuses to create another OS's image format before touching disk", async () => {
		const dir = makeTempDir();
		const cases = [
			["linux", "vhdx-ntfs", 'Linux cannot create image format "vhdx-ntfs" (expected "xfs-raw").'],
			["win32", "xfs-raw", 'Windows cannot create image format "xfs-raw" (expected "vhdx-ntfs").'],
			["darwin", "xfs-raw", 'macOS cannot create image format "xfs-raw" (expected "apfs-sparseimage").'],
		] as const;
		for (const [os, format, message] of cases) {
			const imagePath = join(dir, os, "image.bin");
			await assert.rejects(
				createDefaultMountController(os).createImage!({ imagePath, sizeBytes: 1024 * 1024, format }),
				snapshotErrorWith("os-mismatch", message),
			);
			assert.equal(existsSync(join(dir, os)), false);
		}
	});
});

/**
 * The folder the privileged XFS tests run in (`ATOMIC_BLOCKDIFF_XFS_DIR`, set by the job that can mount and set up
 * loop devices), when root or `sudo -n` can run there; `undefined` otherwise.
 */
function privilegedXfsRoot(): string | undefined {
	const root = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
	if (process.platform !== "linux" || !root) return undefined;
	const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
	return isRoot || spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0 ? root : undefined;
}

/** Runs `args` as root: directly when this process is root, else through `sudo -n`. */
function asRoot(args: readonly string[]): ReturnType<typeof spawnSync> {
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		return spawnSync(args[0]!, args.slice(1), { encoding: "utf8" });
	}
	return spawnSync("sudo", ["-n", ...args], { encoding: "utf8" });
}

describe("whether an image file may be attached", () => {
	test("a loop device backed by the image counts, by any path to the file, also once the path it was set up through is gone", async (context) => {
		const xfsRoot = privilegedXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const root = realpathSync(mkdtempSync(join(xfsRoot, "atomic-image-attached-")));
		tempDirs.push(root);
		const folder = join(root, "images");
		const [first, second] = [join(root, "first"), join(root, "second")];
		for (const dir of [folder, first, second]) mkdirSync(dir);
		const image = join(folder, "generation.img");
		writeFileSync(image, Buffer.alloc(1024 * 1024));
		const devices: string[] = [];
		const mounted: string[] = [];
		try {
			for (const alias of [first, second]) {
				const bound = asRoot(["mount", "--bind", folder, alias]);
				assert.equal(bound.status, 0, String(bound.stderr));
				mounted.push(alias);
			}
			const loop = asRoot(["losetup", "-f", "--show", join(first, "generation.img")]);
			assert.equal(loop.status, 0, String(loop.stderr));
			devices.push(String(loop.stdout).trim());
			assert.equal(await imageMayBeAttached(image), true, "by its own path");
			assert.equal(await imageMayBeAttached(join(second, "generation.img")), true, "through another path");
			// The path the loop device was set up through goes away; the device still reads the same file.
			const lazy = asRoot(["umount", "-l", first]);
			assert.equal(lazy.status, 0, String(lazy.stderr));
			mounted.splice(mounted.indexOf(first), 1);
			assert.equal(await imageMayBeAttached(join(second, "generation.img")), true, "once that path is gone");
			const freed = asRoot(["losetup", "-d", devices.pop()!]);
			assert.equal(freed.status, 0, String(freed.stderr));
			assert.equal(await imageMayBeAttached(image), false, "detached");
			assert.equal(
				await imageMayBeAttached(join(second, "generation.img")),
				false,
				"detached, through another path",
			);
		} finally {
			for (const device of devices) asRoot(["losetup", "-d", device]);
			for (const alias of mounted) asRoot(["umount", "-l", alias]);
		}
	});

	test("a loop device in use that losetup can't describe counts, whatever file its path names now", async (context) => {
		const xfsRoot = privilegedXfsRoot();
		const bun = spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim();
		if (xfsRoot === undefined || bun === "" || spawnSync("sh", ["-c", "command -v unshare"]).status !== 0) {
			return context.skip();
		}
		const root = realpathSync(mkdtempSync(join(xfsRoot, "atomic-image-undescribed-")));
		tempDirs.push(root);
		const folder = join(root, "images");
		const alias = join(root, "alias");
		mkdirSync(folder);
		mkdirSync(alias);
		const image = join(folder, "generation.img");
		writeFileSync(image, Buffer.alloc(1024 * 1024));
		const script = join(root, "attached.ts");
		const module = fileURLToPath(
			new URL("../../packages/coding-agent/src/core/snapshots/image-platform.ts", import.meta.url),
		);
		writeFileSync(
			script,
			`import { imageMayBeAttached } from ${JSON.stringify(module)};\nconsole.log(String(await imageMayBeAttached(process.argv[2])));\n`,
		);
		// The device is set up through another path to the image, a bind mount of its folder.
		const bound = asRoot(["mount", "--bind", folder, alias]);
		assert.equal(bound.status, 0, String(bound.stderr));
		const loop = asRoot(["losetup", "-f", "--show", join(alias, "generation.img")]);
		const device = String(loop.stdout).trim();
		try {
			assert.equal(loop.status, 0, String(loop.stderr));
			const check = (masks: string) =>
				// Its mounts stay slaves of these: a private copy would hold every worktree mounted now, and a release save
				// of one would refuse.
				asRoot([
					"unshare",
					"-m",
					"--propagation",
					"slave",
					"sh",
					"-c",
					`${masks} && cd "$2" && exec "$3" "$4" "$5"`,
					"sh",
					device,
					process.cwd(),
					bun,
					script,
					image,
					alias,
					join(alias, "generation.img"),
				]);
			const answer = (run: ReturnType<typeof asRoot>) => String(run.stdout).trim().split("\n").at(-1);
			// In a mount namespace where the device's node is hidden, as a container that wasn't given it sees it: losetup
			// lists it without a backing file, and sysfs still shows it in use.
			const hidden = check('mount --bind /dev/null "$1"');
			assert.equal(answer(hidden), "true", String(hidden.stderr));
			// There, the path sysfs gives for it can also name another file now: it still counts.
			const masked = check('mount --bind /dev/null "$1" && mount -t tmpfs tmpfs "$6" && : > "$7"');
			assert.equal(answer(masked), "true", String(masked.stderr));
		} finally {
			if (loop.status === 0) asRoot(["losetup", "-d", device]);
			asRoot(["umount", "-l", alias]);
		}
		assert.equal(await imageMayBeAttached(image), false, "detached");
	});

	test("the devices are read again until a reading leaves none in use undescribed, and the last reading decides", async (context) => {
		const xfsRoot = privilegedXfsRoot();
		const bun = spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim();
		if (xfsRoot === undefined || bun === "" || spawnSync("sh", ["-c", "command -v unshare"]).status !== 0) {
			return context.skip();
		}
		const root = realpathSync(mkdtempSync(join(xfsRoot, "atomic-image-busy-machine-")));
		tempDirs.push(root);
		const image = join(root, "generation.img");
		const other = join(root, "other.img");
		writeFileSync(image, Buffer.alloc(1024 * 1024));
		writeFileSync(other, Buffer.alloc(1024 * 1024));
		const script = join(root, "attached.ts");
		const module = fileURLToPath(
			new URL("../../packages/coding-agent/src/core/snapshots/image-platform.ts", import.meta.url),
		);
		writeFileSync(
			script,
			`import { imageMayBeAttached } from ${JSON.stringify(module)};\nconsole.log(String(await imageMayBeAttached(process.argv[2])));\n`,
		);
		const found = asRoot(["sh", "-c", `PATH=${LINUX_SYSTEM_FOLDERS.join(":")}; readlink -f "$(command -v losetup)"`]);
		const losetup = String(found.stdout).trim();
		assert.ok(losetup !== "", String(found.stderr));
		const realCopy = join(root, "real-losetup");
		const copied = asRoot(["cp", losetup, realCopy]);
		assert.equal(copied.status, 0, String(copied.stderr));
		// The devices the cases set up, written by root into this file this process owns.
		const setUp = join(root, "set-up.txt");
		writeFileSync(setUp, "");
		const setUpFor = (file: string, more = "") =>
			`dev=$(${quoteShellWord(realCopy)} -f --show ${quoteShellWord(file)}) && echo "$dev" >> ${quoteShellWord(setUp)}${more}`;
		// What another program does right after the stand-in's listing number n, before Atomic looks at sysfs.
		const cases = [
			{ what: "another image's device, set up once", after: { 1: setUpFor(other) }, attached: "false" },
			{
				what: "another image's device after the first listing, then this image's after the second",
				after: { 1: setUpFor(other), 2: setUpFor(image) },
				attached: "true",
			},
			{
				what: "another image's device after the first listing, then one losetup can't describe after the second",
				after: { 1: setUpFor(other), 2: setUpFor(other, ' && mount --bind /dev/null "$dev"') },
				attached: "true",
			},
		] as const;
		try {
			for (const { what, after, attached } of cases) {
				const count = join(root, `count-${cases.findIndex((each) => each.what === what)}`);
				// A stand-in losetup: it lists the devices as losetup does, then does what this case's other program does.
				const standIn = join(root, "losetup");
				writeFileSync(
					standIn,
					[
						"#!/bin/sh",
						`n=$(( $(cat ${quoteShellWord(count)} 2>/dev/null || echo 0) + 1 ))`,
						`echo "$n" > ${quoteShellWord(count)}`,
						`${quoteShellWord(realCopy)} "$@"`,
						"status=$?",
						'case "$n" in',
						...Object.entries(after).map(([n, action]) => `${n}) ${action} ;;`),
						"esac",
						"exit $status",
						"",
					].join("\n"),
				);
				chmodSync(standIn, 0o755);
				const run = asRoot([
					"unshare",
					"-m",
					"--propagation",
					"slave",
					"sh",
					"-c",
					'mount --bind "$1" "$2" && cd "$3" && exec "$4" "$5" "$6"',
					"sh",
					standIn,
					losetup,
					process.cwd(),
					bun,
					script,
					image,
				]);
				const devices = readFileSync(setUp, "utf8")
					.trim()
					.split("\n")
					.filter((line) => line !== "");
				assert.equal(devices.length, Object.keys(after).length, `${what}: every device was set up`);
				assert.equal(String(run.stdout).trim().split("\n").at(-1), attached, `${what}: ${String(run.stderr)}`);
				for (const device of devices) asRoot(["losetup", "-d", device]);
				writeFileSync(setUp, "");
			}
		} finally {
			const left = existsSync(setUp) ? readFileSync(setUp, "utf8").trim().split("\n") : [];
			for (const device of left.filter((line) => line !== "")) asRoot(["losetup", "-d", device]);
		}
	});
});

describe("byte formatting", () => {
	test("uses whole units when exact and one decimal otherwise", () => {
		assert.equal(formatBytesHuman(0), "0 B");
		assert.equal(formatBytesHuman(1023), "1023 B");
		assert.equal(formatBytesHuman(1024), "1.0 KiB");
		assert.equal(formatBytesHuman(1536), "1.5 KiB");
		assert.equal(formatBytesHuman(1024 * 1024 - 1), "1024.0 KiB");
		assert.equal(formatBytesHuman(1024 * 1024), "1 MiB");
		assert.equal(formatBytesHuman(1.5 * 1024 * 1024), "1.5 MiB");
		assert.equal(formatBytesHuman(1024 * 1024 * 1024 - 1024 * 1024), "1023 MiB");
		assert.equal(formatBytesHuman(1024 * 1024 * 1024), "1 GiB");
		assert.equal(formatBytesHuman(1.5 * 1024 * 1024 * 1024), "1.5 GiB");
		assert.equal(formatBytesHuman(20 * 1024 * 1024 * 1024), "20 GiB");
	});
});

describe("running helper commands", () => {
	const node = process.execPath;

	test("collects stdout, stderr and the exit code from the given directory and environment", async () => {
		const dir = makeTempDir();
		const res = await runCommandAsync(
			node,
			[
				"-e",
				"process.stdout.write(process.cwd() + '|' + process.env.SNAP_TEST_VALUE); process.stderr.write('warned'); process.exit(3)",
			],
			{ cwd: dir, env: { ...process.env, SNAP_TEST_VALUE: "from-env" } },
		);
		assert.deepEqual(res, { stdout: `${dir}|from-env`, stderr: "warned", exitCode: 3 });
	});

	test("keeps Atomic's own credentials out of the command, by default and from an environment the caller gives", async () => {
		const saved = {
			key: process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY,
			base: process.env.ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE,
		};
		process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY = "planted-key";
		process.env.ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE = "/planted/base-credential";
		const seen =
			"process.stdout.write(JSON.stringify([process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY ?? null, process.env.ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE ?? null, process.env.SNAP_TEST_VALUE ?? null]))";
		try {
			const byDefault = await runCommandAsync(node, ["-e", seen]);
			const given = await runCommandAsync(node, ["-e", seen], {
				env: { ...process.env, SNAP_TEST_VALUE: "kept" },
			});

			assert.equal(byDefault.stdout, "[null,null,null]");
			assert.equal(given.stdout, '[null,null,"kept"]');
		} finally {
			if (saved.key === undefined) delete process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY;
			else process.env.ATOMIC_SNAPSHOTS_ENCRYPTION_KEY = saved.key;
			if (saved.base === undefined) delete process.env.ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE;
			else process.env.ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE = saved.base;
		}
	});

	test("reports exit code 1 when the command is killed by a signal", async () => {
		if (process.platform === "win32") return;
		const res = await runCommandAsync(node, ["-e", "process.kill(process.pid, 'SIGKILL')"]);
		assert.equal(res.exitCode, 1);
	});

	test("turns a command that isn't installed into missing-tool, and one that can't start into an io error", async () => {
		await assert.rejects(
			runCommandAsync(node, ["-e", ""], { cwd: join(makeTempDir(), "gone") }),
			(error) => snapshotErrorWith("io", /^Failed to execute ".*": /u)(error) && !(error as SnapshotError).retryable,
			"a folder to run in that doesn't exist isn't a missing tool, and isn't something to retry",
		);
		await assert.rejects(
			runCommandAsync("atomic-command-that-does-not-exist", ["x"]),
			snapshotErrorWith(
				"missing-tool",
				/^Atomic needs `atomic-command-that-does-not-exist` for worktree snapshots/u,
			),
		);
		if (process.platform === "win32") return;
		const notExecutable = join(makeTempDir(), "not-executable");
		writeFileSync(notExecutable, "#!/bin/sh\n", { mode: 0o600 });
		await assert.rejects(
			runCommandAsync(notExecutable, []),
			snapshotErrorWith("io", /^Failed to execute ".*not-executable": /u),
		);
	});

	test("a command that can't start rejects even when the error takes longer to work out than the exit", async () => {
		// Work that holds every thread of the pool file-system calls run on, so the check behind the error finishes
		// after the failed command's exit and close events.
		const busy = Array.from({ length: 16 }, () => pbkdf2Async("x", "salt", 400_000, 64, "sha512"));
		try {
			await assert.rejects(
				runCommandAsync(node, ["-e", ""], { cwd: join(makeTempDir(), "gone") }),
				snapshotErrorWith("io", /^Failed to execute ".*": /u),
			);
			await assert.rejects(
				runCommandAsync("atomic-command-that-does-not-exist", ["x"]),
				snapshotErrorWith("missing-tool", /^Atomic needs `atomic-command-that-does-not-exist`/u),
			);
		} finally {
			await Promise.all(busy);
		}
	});

	test("rejects with the caller's reason before starting or after stopping the command", async () => {
		const early = new AbortController();
		const earlyReason = new Error("not started");
		early.abort(earlyReason);
		const dir = makeTempDir();
		const marker = join(dir, "ran");
		await assert.rejects(
			runCommandAsync(node, ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`], {
				signal: early.signal,
			}),
			(error) => error === earlyReason,
		);
		assert.equal(existsSync(marker), false);

		const late = new AbortController();
		const lateReason = new Error("stopped");
		const started = Date.now();
		const pending = runCommandAsync(node, ["-e", "setTimeout(() => {}, 20000)"], { signal: late.signal });
		setTimeout(() => late.abort(lateReason), 200);
		await assert.rejects(pending, (error) => error === lateReason);
		assert.ok(Date.now() - started < 10000, "the command must be stopped, not awaited");

		const unused = new AbortController();
		const ok = await runCommandAsync(node, ["-e", "process.stdout.write('done')"], { signal: unused.signal });
		assert.deepEqual(ok, { stdout: "done", stderr: "", exitCode: 0 });
	});
});

describe("backing file stamps", () => {
	const stamp: BackingFileStatStamp = {
		dev: "1",
		ino: "2",
		size: "3",
		mtimeNs: "4",
		ctimeNs: "5",
		mode: 0o100600,
	};

	test("count an image file as unchanged only when nothing but a backwards change time differs", () => {
		assert.equal(backingFileUnchanged(stamp, { ...stamp }), true);
		for (const change of [
			{ dev: "9" },
			{ ino: "9" },
			{ size: "9" },
			{ mtimeNs: "9" },
			{ mtimeNs: "3" },
			{ ctimeNs: "6" },
			{ mode: 0o100644 },
		]) {
			assert.equal(backingFileUnchanged(stamp, { ...stamp, ...change }), false, JSON.stringify(change));
		}
	});

	test("ignore an SMB client's change time going back to the server's value after Atomic set the file's times", () => {
		const recordedRightAfterUtimes = { ...stamp, mtimeNs: "1796505312628000000", ctimeNs: "1796505322628400900" };
		const afterAttributeRefresh = { ...recordedRightAfterUtimes, ctimeNs: "1796505312628000000" };
		assert.equal(backingFileUnchanged(recordedRightAfterUtimes, afterAttributeRefresh), true);
		const afterWrite = { ...afterAttributeRefresh, mtimeNs: "1796505330000000000", ctimeNs: "1796505330000000000" };
		assert.equal(backingFileUnchanged(recordedRightAfterUtimes, afterWrite), false);
	});

	test("read the same stamp by path and by descriptor, and notice edits, mode changes and replacement", async () => {
		const dir = makeTempDir();
		const path = join(dir, "image.img");
		writeFileSync(path, Buffer.alloc(8192, 1));
		const fd = openSync(path, "r");
		const byPath = await readBackingFileStamp(path);
		let byFd: Awaited<ReturnType<typeof readFdStatStamp>>;
		try {
			byFd = await readFdStatStamp(fd);
		} finally {
			// Windows refuses to replace a file that is still open, as the replacement below does.
			closeSync(fd);
		}
		assert.deepEqual(byFd, byPath);
		const st = statSync(path, { bigint: true });
		assert.deepEqual(byPath, {
			dev: st.dev.toString(),
			ino: st.ino.toString(),
			size: "8192",
			mtimeNs: st.mtimeNs.toString(),
			ctimeNs: st.ctimeNs.toString(),
			mode: Number(st.mode),
		});

		await new Promise((resolve) => setTimeout(resolve, 20));
		writeFileSync(path, Buffer.alloc(8192, 2));
		const edited = await readBackingFileStamp(path);
		assert.equal(edited.size, byPath.size);
		assert.equal(backingFileUnchanged(byPath, edited), false);

		if (process.platform !== "win32") {
			chmodSync(path, 0o400);
			const chmodded = await readBackingFileStamp(path);
			assert.equal(chmodded.mode & 0o777, 0o400);
			assert.equal(backingFileUnchanged(edited, chmodded), false);
		}

		const replacement = join(dir, "replacement.img");
		writeFileSync(replacement, Buffer.alloc(8192, 2));
		renameSync(replacement, path);
		const replaced = await readBackingFileStamp(path);
		assert.notEqual(replaced.ino, byPath.ino);
	});

	test("flushing a file keeps its content and a missing file is reported", async () => {
		const dir = makeTempDir();
		const path = join(dir, "image.img");
		writeFileSync(path, "content");
		await fdatasyncFile(path);
		assert.equal(readFileSync(path, "utf8"), "content");
		const missing = join(dir, "missing.img");
		await assert.rejects(
			fdatasyncFile(missing),
			(error) =>
				isSnapshotError(error) &&
				error.code === "io" &&
				error.message.startsWith(`Could not flush "${missing}" to disk: `) &&
				(error.cause as NodeJS.ErrnoException).code === "ENOENT",
		);
	});
});

describe("image cloning", () => {
	function tempLeftovers(dir: string): string[] {
		return readdirSync(dir).filter((name) => name.startsWith(".atomic-clone-"));
	}

	test("copies the image into a new directory with private permissions by default", async () => {
		const dir = makeTempDir();
		const src = join(dir, "src.img");
		writeFileSync(src, Buffer.alloc(3 * 4096, 7));
		const dest = join(dir, "nested", "deeper", "dest.img");

		const res = await cloneImageReflinkOrCopy(src, dest);
		assert.equal(typeof res.usedReflink, "boolean");
		assert.deepEqual(readFileSync(dest), readFileSync(src));
		if (process.platform !== "win32") assert.equal(statSync(dest).mode & 0o777, 0o600);
		assert.deepEqual(tempLeftovers(join(dir, "nested", "deeper")), []);

		writeFileSync(src, Buffer.alloc(4096, 9));
		const readOnly = await cloneImageReflinkOrCopy(src, dest, { mode: 0o444, replace: true });
		assert.equal(typeof readOnly.usedReflink, "boolean");
		assert.deepEqual(readFileSync(dest), Buffer.alloc(4096, 9));
		if (process.platform !== "win32") assert.equal(statSync(dest).mode & 0o777, 0o444);
	});

	test("reports a missing source without leaving a destination or temporary file", async () => {
		const dir = makeTempDir();
		await assert.rejects(cloneImageReflinkOrCopy(join(dir, "missing.img"), join(dir, "dest.img")), {
			code: "ENOENT",
		});
		assert.equal(existsSync(join(dir, "dest.img")), false);
		assert.deepEqual(tempLeftovers(dir), []);
	});

	test("requires a real clone only when asked and only fails where the filesystem cannot clone", async () => {
		const dir = makeTempDir();
		const src = join(dir, "src.img");
		writeFileSync(src, Buffer.alloc(4096, 3));
		const plain = await cloneImageReflinkOrCopy(src, join(dir, "plain.img"));
		if (plain.usedReflink) {
			assert.deepEqual(await cloneImageReflinkOrCopy(src, join(dir, "strict.img"), { requireReflink: true }), {
				usedReflink: true,
			});
		} else {
			await assert.rejects(cloneImageReflinkOrCopy(src, join(dir, "strict.img"), { requireReflink: true }));
			assert.equal(existsSync(join(dir, "strict.img")), false);
		}
		assert.deepEqual(tempLeftovers(dir), []);
	});

	function sparseSource(dir: string): { readonly path: string; readonly size: number } {
		const path = join(dir, "sparse.img");
		const size = 3 * 1024 * 1024 + 100;
		const fd = openSync(path, "w");
		try {
			ftruncateSync(fd, size);
			writeSync(fd, Buffer.alloc(4096, 0xab), 0, 4096, 1024 * 1024 + 512);
			writeSync(fd, Buffer.from([0, 0, 7]), 0, 3, size - 3);
		} finally {
			closeSync(fd);
		}
		return { path, size };
	}

	test.skipIf(process.platform === "win32")("keeps a sparse image sparse and byte-identical", async (context) => {
		const dir = makeTempDir();
		const src = sparseSource(dir);
		// A file system that keeps no holes (as on the macOS runners) stores even the source in full.
		const sourceAllocated = statSync(src.path).blocks * 512;
		if (sourceAllocated >= 1024 * 1024)
			context.skip(`this file system stored the sparse source in full (${sourceAllocated} bytes)`);
		const dest = join(dir, "copy.img");
		await cloneImageReflinkOrCopy(src.path, dest);
		assert.deepEqual(readFileSync(dest), readFileSync(src.path));
		const st = statSync(dest);
		assert.equal(st.size, src.size);
		assert.ok(st.blocks * 512 < 1024 * 1024, `copy allocated ${st.blocks * 512} bytes for a mostly empty image`);
	});

	test.skipIf(process.platform !== "linux")(
		"keeps a sparse image sparse when the system copy tool is unavailable",
		async () => {
			const dir = makeTempDir();
			const src = sparseSource(dir);
			const dest = join(dir, "copy.img");
			const savedPath = process.env.PATH;
			process.env.PATH = join(dir, "no-tools-here");
			try {
				await cloneImageReflinkOrCopy(src.path, dest);
			} finally {
				process.env.PATH = savedPath;
			}
			assert.deepEqual(readFileSync(dest), readFileSync(src.path));
			const st = statSync(dest);
			assert.equal(st.size, src.size);
			assert.ok(
				st.blocks * 512 < 2 * 1024 * 1024,
				`copy allocated ${st.blocks * 512} bytes for a mostly empty image`,
			);
			if (process.platform !== "win32") assert.equal(st.mode & 0o777, 0o600);
			assert.deepEqual(tempLeftovers(dir), []);
		},
	);

	test.skipIf(!process.env.ATOMIC_BLOCKDIFF_XFS_DIR)(
		"shares extents on a filesystem that supports cloning",
		async () => {
			const dir = mkdtempSync(join(process.env.ATOMIC_BLOCKDIFF_XFS_DIR!, "clone-"));
			tempDirs.push(dir);
			const src = join(dir, "src.img");
			writeFileSync(src, Buffer.alloc(64 * 1024, 5));
			assert.deepEqual(await cloneImageReflinkOrCopy(src, join(dir, "a.img")), { usedReflink: true });
			assert.deepEqual(await cloneImageReflinkOrCopy(src, join(dir, "b.img"), { requireReflink: true }), {
				usedReflink: true,
			});
			assert.deepEqual(readFileSync(join(dir, "b.img")), readFileSync(src));
		},
	);
});

interface HelperRequest {
	readonly op: string;
	readonly [key: string]: unknown;
}

async function startHelper(
	respond: (request: HelperRequest) => string | object,
): Promise<{ readonly socketPath: string; readonly requests: HelperRequest[] }> {
	const dir = makeTempDir();
	const socketPath = join(dir, "helper.sock");
	const requests: HelperRequest[] = [];
	const server = createServer((socket) => {
		let raw = "";
		socket.on("data", (chunk) => {
			raw += chunk.toString("utf8");
			const newline = raw.indexOf("\n");
			if (newline < 0) return;
			const request = JSON.parse(raw.slice(0, newline)) as HelperRequest;
			requests.push(request);
			const reply = respond(request);
			socket.end(`${typeof reply === "string" ? reply : JSON.stringify(reply)}\n`);
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	return { socketPath, requests };
}

describe.skipIf(process.platform === "win32")("mount helper client", () => {
	const folders = { imageDir: "/images", slotDir: "/slots" };
	const context = {
		imagePath: "/images/planner-7.img",
		mountPoint: "/slots/slot-2.root",
		format: "xfs-raw" as const,
	};

	test("sends the helper only image IDs and slots, with the documented fields per operation", async () => {
		const helper = await startHelper((request) =>
			request.op === "checkpoint"
				? { ok: true, clonePath: "/images/clone.img", handle: { id: 7 }, attestation: { sig: "s" } }
				: { ok: true },
		);
		const controller = createSocketMountController(helper.socketPath, folders);

		await controller.mount({ ...context, expect: { v: 1, payload: "p" }, generation: 3 });
		await controller.mount(context);
		await controller.unmount(context);
		// A Node socket can't hand over a descriptor, so each checkpoint here is refused and its clone given back.
		const noDescriptor = snapshotErrorWith("io", /without a file descriptor/u);
		await assert.rejects(
			controller.checkpoint!({
				...context,
				chain: "c1",
				generation: 4,
				baseId: "base-x",
				turn: "turn-9",
				helperBaseId: "b-uuid",
			}),
			noDescriptor,
		);
		await assert.rejects(
			controller.checkpoint!({ ...context, chain: "c1", generation: 5, baseId: "base-x" }),
			noDescriptor,
		);
		await controller.release!({ handle: { id: 7 } });
		await controller.release!({});

		assert.deepEqual(helper.requests, [
			{ op: "attach", imageId: "planner-7", slot: "slot-2", generation: 3, record: { v: 1, payload: "p" } },
			{ op: "attach", imageId: "planner-7", slot: "slot-2" },
			{ op: "detach", imageId: "planner-7" },
			{ op: "checkpoint", imageId: "planner-7", generation: 4, baseId: "b-uuid", chain: "c1", turn: "turn-9" },
			{ op: "release", handle: { id: 7 } },
			{ op: "checkpoint", imageId: "planner-7", generation: 5, baseId: "base-x", chain: "c1" },
			{ op: "release", handle: { id: 7 } },
			{ op: "release", handle: { id: 7 } },
		]);
		const resolved = resolveMountController({
			mountHelper: helper.socketPath,
			mountHelperImageDir: folders.imageDir,
			mountHelperSlotDir: folders.slotDir,
		});
		assert.equal(resolved.checkpoint !== undefined, true);
		await resolved.unmount(context);
		assert.deepEqual(helper.requests.at(-1), { op: "detach", imageId: "planner-7" });
	});

	test("refuses before connecting when a path is not an ID inside the helper's folders", async () => {
		const helper = await startHelper(() => ({ ok: true }));
		const cases: [Parameters<typeof createSocketMountController>[1], typeof context, RegExp][] = [
			[{ slotDir: "/slots" }, context, /needs the helper's images folder\. Set snapshots\.mountHelperImageDir/u],
			[{ imageDir: "/images" }, context, /needs the helper's slots folder\. Set snapshots\.mountHelperSlotDir/u],
			[
				folders,
				{ ...context, imagePath: "/elsewhere/planner-7.img" },
				/isn't directly inside the mount helper's images folder "\/images"/u,
			],
			[folders, { ...context, imagePath: "/images/sub/planner-7.img" }, /isn't directly inside/u],
			[
				folders,
				{ ...context, mountPoint: "/work/tree" },
				/isn't directly inside the mount helper's slots folder "\/slots"/u,
			],
			[folders, { ...context, imagePath: "/images/Planner.img" }, /^"Planner\.img" isn't <id>\.img/u],
			[folders, { ...context, imagePath: "/images/-x.img" }, /isn't <id>\.img/u],
			[folders, { ...context, imagePath: "/images/planner-7.raw" }, /isn't <id>\.img/u],
			[folders, { ...context, mountPoint: "/slots/slot-2" }, /^"slot-2" isn't <id>\.root/u],
			[folders, { ...context, imagePath: `/images/${"a".repeat(64)}.img` }, /isn't <id>\.img/u],
		];
		for (const [given, ctx, message] of cases) {
			await assert.rejects(
				createSocketMountController(helper.socketPath, given).mount(ctx),
				snapshotErrorWith("invalid-setting", message),
			);
		}
		await assert.rejects(
			createSocketMountController(helper.socketPath, folders).mount({ ...context, expect: { v: 1 } }),
			snapshotErrorWith("invalid-setting", /record of one generation.*--expect-generation/u),
		);
		assert.equal(helper.requests.length, 0);
	});

	test("refuses a checkpoint answered with a path or nothing instead of a descriptor, and gives the clone back", async () => {
		for (const answer of [
			{ ok: true, clonePath: "/images/clone.img", handle: "h" },
			{ ok: true, handle: "h" },
		]) {
			const helper = await startHelper((request) => (request.op === "checkpoint" ? answer : { ok: true }));
			await assert.rejects(
				createSocketMountController(helper.socketPath, folders).checkpoint!({
					...context,
					chain: "c",
					generation: 1,
					baseId: "b",
				}),
				snapshotErrorWith(
					"io",
					`Mount helper "${helper.socketPath}" answered checkpoint without a file descriptor; on Linux and macOS Atomic reads a checkpoint only through the descriptor the helper sends, so nothing was saved.`,
				),
			);
			assert.deepEqual(
				helper.requests.map((request) => request.op),
				["checkpoint", "release"],
			);
			assert.deepEqual(helper.requests[1], { op: "release", handle: "h" });
		}
	});

	test("maps helper failure codes onto snapshot error codes", async () => {
		const cases: [string | undefined, string, boolean][] = [
			["privileges", "privileges", false],
			["permission-denied", "privileges", false],
			["access-denied", "privileges", false],
			["digest-mismatch", "corrupt", false],
			["corrupt", "corrupt", false],
			["dirty-log", "corrupt", false],
			["not-mounted", "not-mounted", false],
			["not-found", "not-mounted", false],
			["not-attached", "not-mounted", false],
			["not-adopted", "wrong-base", false],
			["bad-generation", "chain-conflict", false],
			["image-too-large", "image-over-limit", false],
			["enospc", "image-too-large", false],
			["too-large", "io", false],
			["checkpoint-timeout", "busy", true],
			["busy", "busy", true],
			["attached", "busy", true],
			["something-else", "io", false],
			[undefined, "io", false],
		];
		for (const [helperCode, code, retryable] of cases) {
			const helper = await startHelper(() => ({
				ok: false,
				...(helperCode ? { code: helperCode } : {}),
				message: `helper said ${helperCode}`,
			}));
			await assert.rejects(
				createSocketMountController(helper.socketPath, folders).mount(context),
				(error) =>
					isSnapshotError(error) &&
					error.code === code &&
					error.retryable === retryable &&
					error.message === `helper said ${helperCode}`,
				String(helperCode),
			);
		}
	});

	test("a detach the helper answers with nothing attached counts as done, and other refusals still fail", async () => {
		// A restore into a slot this machine never attached detaches first, and the helper has nothing attached there.
		for (const code of ["not-attached", "not-mounted", "not-found"]) {
			const helper = await startHelper(() => ({ ok: false, code, message: "The image isn't attached." }));
			await createSocketMountController(helper.socketPath, folders).unmount(context);
			assert.deepEqual(helper.requests, [{ op: "detach", imageId: "planner-7" }]);
		}
		const refusing = await startHelper(() => ({ ok: false, code: "privileges", message: "no" }));
		await assert.rejects(
			createSocketMountController(refusing.socketPath, folders).unmount(context),
			snapshotErrorWith("privileges", "no"),
		);
		// Only detach treats it as done: an attach answered with not-attached still fails.
		const attach = await startHelper(() => ({
			ok: false,
			code: "not-attached",
			message: "The image isn't attached.",
		}));
		await assert.rejects(
			createSocketMountController(attach.socketPath, folders).mount(context),
			snapshotErrorWith("not-mounted", "The image isn't attached."),
		);
	});

	test("writes a fallback message naming the operation when the helper gives none", async () => {
		const withCode = await startHelper(() => ({ ok: false, code: "busy" }));
		await assert.rejects(
			createSocketMountController(withCode.socketPath, folders).unmount(context),
			snapshotErrorWith("busy", 'Mount helper "detach" failed (busy).'),
		);
		const withoutCode = await startHelper(() => ({ ok: false }));
		await assert.rejects(
			createSocketMountController(withoutCode.socketPath, folders).release!({ handle: "h" }),
			snapshotErrorWith("io", 'Mount helper "release" failed.'),
		);
	});

	test("reports a reply that is not JSON as corrupt", async () => {
		const helper = await startHelper(() => "this is not json");
		await assert.rejects(
			createSocketMountController(helper.socketPath, folders).mount(context),
			snapshotErrorWith("corrupt", `Mount helper "${helper.socketPath}" returned invalid JSON.`),
		);
	});

	test("reports an unreachable helper as io and a forbidden one as privileges", async () => {
		const dir = makeTempDir();
		const missing = join(dir, "missing.sock");
		await assert.rejects(
			createSocketMountController(missing, folders).mount(context),
			snapshotErrorWith(
				"io",
				new RegExp(`^Mount helper "${missing.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}" request failed: `, "u"),
			),
		);

		if (typeof process.getuid === "function" && process.getuid() === 0) return;
		const helper = await startHelper(() => ({ ok: true }));
		chmodSync(helper.socketPath, 0o000);
		await assert.rejects(
			createSocketMountController(helper.socketPath, folders).mount(context),
			snapshotErrorWith("privileges", /^Permission denied connecting to mount helper /u),
		);
		assert.equal(helper.requests.length, 0);
	});

	test("sends nothing when the signal is already aborted", async () => {
		const helper = await startHelper(() => ({ ok: true }));
		const controller = new AbortController();
		const reason = new Error("stop");
		controller.abort(reason);
		await assert.rejects(
			createSocketMountController(helper.socketPath, folders).mount({ ...context, signal: controller.signal }),
			(error) => error === reason,
		);
		assert.equal(helper.requests.length, 0);
	});

	test("leaves a descriptor it did not hand out open when asking the helper to release", async () => {
		const dir = makeTempDir();
		writeFileSync(join(dir, "clone.img"), "x");
		const fd = openSync(join(dir, "clone.img"), "r");
		openFds.push(fd);
		const helper = await startHelper(() => ({ ok: true }));
		await createSocketMountController(helper.socketPath, folders).release!({ fd, handle: "h1" });
		assert.equal(fstatSync(fd).size, 1);
		assert.deepEqual(helper.requests, [{ op: "release", handle: "h1" }]);
	});
});

describe("choosing a mount controller", () => {
	test("prefers an explicit controller, then a configured helper, then the OS default", async () => {
		const explicit: SnapshotMountController = { mount: async () => {}, unmount: async () => {} };
		assert.equal(resolveMountController({ mountController: explicit, mountHelper: "/nowhere.sock" }), explicit);
		await assert.rejects(
			resolveMountController({ os: "win32" }).createImage!({
				imagePath: join(makeTempDir(), "x", "image.img"),
				sizeBytes: 1,
				format: "xfs-raw",
			}),
			snapshotErrorWith("os-mismatch", /^Windows cannot create/u),
		);
		await assert.rejects(
			resolveMountController({
				mountHelper: join(makeTempDir(), "absent.sock"),
				mountHelperImageDir: "/",
				mountHelperSlotDir: "/",
				os: "win32",
			}).mount({
				imagePath: "/i.img",
				mountPoint: "/m.root",
				format: "xfs-raw",
			}),
			snapshotErrorWith("io", /^Mount helper ".*absent\.sock" request failed: /u),
		);
	});
});

describe.skipIf(process.platform !== "linux")("Linux mount controller without privileges", () => {
	test("knows which directories are mount points", async () => {
		const controller = createDefaultMountController("linux");
		const dir = makeTempDir();
		assert.equal(await controller.isMounted!("/proc"), true);
		assert.equal(await controller.isMounted!(dir), false);
		assert.equal(await controller.isMounted!(join(dir, "missing")), false);
	});

	test("treats unmount and thaw of a plain directory as already done", async () => {
		const controller = createDefaultMountController("linux");
		const dir = makeTempDir();
		const context = { imagePath: join(dir, "image.img"), mountPoint: dir, format: "xfs-raw" as const };
		await controller.unmount(context);
		await controller.thaw!(context);
		assert.ok(statSync(dir).isDirectory());
	});

	test("refuses to pause a folder that shows another file system than the worktree's image", async () => {
		const controller = createDefaultMountController("linux");
		const context = { imagePath: "/proc/worktree.img", mountPoint: "/proc", format: "xfs-raw" as const };
		const message =
			'Refusing to pause "/proc": it shows "proc", not this worktree\'s disk image "/proc/worktree.img".';
		await assert.rejects(controller.freeze!(context), snapshotErrorWith("not-mounted", message));
		await assert.rejects(
			controller.checkpoint!({ ...context, chain: "c", generation: 1, baseId: "b" }),
			snapshotErrorWith("not-mounted", message),
		);
	});
});

describe("quiescing an image for a save", () => {
	type Call = readonly [string, ...unknown[]];

	function setup(dir = makeTempDir()): { readonly context: SnapshotCheckpointContext; readonly calls: Call[] } {
		const imagePath = join(dir, "worktree.img");
		writeFileSync(imagePath, Buffer.alloc(4096, 1));
		const context: SnapshotCheckpointContext = {
			imagePath,
			mountPoint: join(dir, "mnt"),
			format: "xfs-raw",
			chain: "chain-a",
			generation: 5,
			baseId: "base-a",
			signal: new AbortController().signal,
		};
		return { context, calls: [] };
	}

	function recorder(
		calls: Call[],
		parts: Partial<Record<"checkpoint" | "release" | "freeze" | "thaw" | "isMounted", unknown>> & {
			readonly checkpointResult?: object;
			readonly checkpointError?: unknown;
			readonly releaseError?: unknown;
			readonly thawError?: unknown;
			readonly mountError?: unknown;
			readonly stillMounted?: boolean;
		},
	): SnapshotMountController {
		let mounted = true;
		const controller: SnapshotMountController = {
			mount: async (ctx) => {
				calls.push(["mount", ctx.signal]);
				if (parts.mountError !== undefined) throw parts.mountError;
				mounted = true;
			},
			unmount: async () => {
				calls.push(["unmount"]);
				mounted = parts.stillMounted === true;
			},
		};
		if (parts.isMounted) controller.isMounted = async () => mounted;
		if (parts.checkpoint) {
			controller.checkpoint = async (ctx) => {
				calls.push(["checkpoint", ctx.chain, ctx.generation, ctx.baseId]);
				if (parts.checkpointError !== undefined) throw parts.checkpointError;
				return parts.checkpointResult ?? {};
			};
		}
		if (parts.release) {
			controller.release = async (opts) => {
				calls.push(["release", opts]);
				if (parts.releaseError !== undefined) throw parts.releaseError;
			};
		}
		if (parts.freeze) {
			controller.freeze = async () => {
				calls.push(["freeze"]);
			};
		}
		if (parts.thaw) {
			controller.thaw = async (ctx) => {
				calls.push(["thaw", ctx.signal]);
				if (parts.thawError !== undefined) throw parts.thawError;
			};
		}
		return controller;
	}

	const tenSecondsNs = 10_000n * 1_000_000n;

	test("a host checkpoint is diffed and released while the worktree stays mounted", async () => {
		const { context, calls } = setup();
		const before = await readBackingFileStamp(context.imagePath);
		const controller = recorder(calls, {
			checkpoint: true,
			release: true,
			checkpointResult: { fd: 42, clonePath: "/clone.img", handle: "h1", attestation: { sig: "a" } },
		});
		const result = await withQuiescedImage(
			controller,
			context,
			{ releaseMount: true, keepMountedAfterSave: false, strictCheckpoint: true },
			async (target) => {
				calls.push(["diff", target]);
				return 7;
			},
		);
		assert.deepEqual(result, { value: 7, liveStillMounted: true, cleanImageStamp: before });
		assert.deepEqual(calls, [
			["checkpoint", "chain-a", 5, "base-a"],
			["diff", { fd: 42, path: "/clone.img", attestation: { sig: "a" } }],
			["release", { fd: 42, handle: "h1" }],
		]);
	});

	test("a controller that can checkpoint but not pause the worktree is diffed from its checkpoint", async () => {
		const { context, calls } = setup();
		const controller = recorder(calls, { checkpoint: true, release: true, checkpointResult: { fd: 9 } });
		const before = await readBackingFileStamp(context.imagePath);
		const result = await withQuiescedImage(
			controller,
			context,
			{ releaseMount: false, keepMountedAfterSave: true },
			async (target) => {
				calls.push(["diff", target]);
				return 3;
			},
		);
		assert.deepEqual(result, { value: 3, liveStillMounted: true, checkpointCopy: true, cleanImageStamp: before });
		assert.deepEqual(calls, [
			["checkpoint", "chain-a", 5, "base-a"],
			["diff", { fd: 9 }],
			["release", { fd: 9, handle: undefined }],
		]);
	});

	test("a host checkpoint passes on only the parts it returned and is released after a failed diff", async () => {
		const { context, calls } = setup();
		const controller = recorder(calls, {
			checkpoint: true,
			release: true,
			checkpointResult: { fd: 3 },
			releaseError: new Error("release failed"),
		});
		await assert.rejects(
			withQuiescedImage(
				controller,
				context,
				{ releaseMount: false, keepMountedAfterSave: true, strictCheckpoint: true },
				async (target) => {
					calls.push(["diff", target]);
					throw new Error("diff failed");
				},
			),
			/diff failed/u,
		);
		assert.deepEqual(calls, [
			["checkpoint", "chain-a", 5, "base-a"],
			["diff", { fd: 3 }],
			["release", { fd: 3, handle: undefined }],
		]);
	});

	test("leaves a checkpoint descriptor it did not hand out open when the controller has no release step", async () => {
		const { context, calls } = setup();
		const fd = openSync(context.imagePath, "r");
		openFds.push(fd);
		const controller = recorder(calls, { checkpoint: true, checkpointResult: { fd } });
		await withQuiescedImage(
			controller,
			context,
			{ releaseMount: false, keepMountedAfterSave: true, strictCheckpoint: true },
			async (target) => {
				assert.equal(fstatSync(target.fd!).size, 4096);
			},
		);
		assert.equal(fstatSync(fd).size, 4096);
	});

	test("on release it detaches, diffs the image and marks it clean", async () => {
		const { context, calls } = setup();
		const controller = recorder(calls, { checkpoint: true, release: true, isMounted: true });
		const result = await withQuiescedImage(
			controller,
			context,
			{ releaseMount: true, keepMountedAfterSave: false },
			async (target) => {
				calls.push(["diff", target]);
				return "saved";
			},
		);
		assert.equal(result.value, "saved");
		assert.equal(result.liveStillMounted, false);
		assert.deepEqual(calls, [["unmount"], ["diff", { path: context.imagePath }]]);
		const stamp = result.cleanImageStamp!;
		assert.deepEqual(stamp, await readBackingFileStamp(context.imagePath));
		assert.ok(BigInt(stamp.ctimeNs) - BigInt(stamp.mtimeNs) >= tenSecondsNs - 1_000_000_000n);
	});

	test("on release it mounts the image again when the diff fails", async () => {
		const { context, calls } = setup();
		const controller = recorder(calls, { isMounted: true });
		await assert.rejects(
			withQuiescedImage(controller, context, { releaseMount: true, keepMountedAfterSave: false }, async () => {
				throw new Error("diff failed");
			}),
			(error) => isSnapshotError(error) && error.code === "io" && error.message === "diff failed",
		);
		assert.deepEqual(
			calls.map((c) => c[0]),
			["unmount", "mount"],
		);
	});

	test("on release it reports a worktree that stayed mounted as busy", async () => {
		const { context, calls } = setup();
		const controller = recorder(calls, { isMounted: true, stillMounted: true });
		await assert.rejects(
			withQuiescedImage(
				controller,
				context,
				{ releaseMount: true, keepMountedAfterSave: false },
				async () => "never",
			),
			(error) =>
				isSnapshotError(error) &&
				error.code === "busy" &&
				error.retryable === true &&
				error.message ===
					`Could not detach the worktree image from "${context.mountPoint}": it is still mounted. Close programs that use the worktree, then save again.`,
		);
	});

	test("on release it says when mounting again after a failed diff also failed", async () => {
		const { context, calls } = setup();
		const controller = recorder(calls, { isMounted: true, mountError: new Error("no loop device") });
		await assert.rejects(
			withQuiescedImage(controller, context, { releaseMount: true, keepMountedAfterSave: false }, async () => {
				throw new SnapshotError({
					code: "chain-conflict",
					message: "head moved",
					conflict: "head-advanced",
					headGeneration: 4,
				});
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.conflict === "head-advanced" &&
				error.headGeneration === 4 &&
				error.message ===
					`head moved The worktree image "${context.imagePath}" still holds every change, but mounting it again at "${context.mountPoint}" failed: no loop device. ` +
						"Until it is mounted, that folder is not your worktree: files written there are not saved, and mounting the image hides them. " +
						`Mount it with \`atomic snapshots restore --chain chain-a --into ${quoteShellWord(context.mountPoint)}\`.`,
		);
	});

	// A controller that copies the image itself (Atomic's Windows controller, through a shadow copy) needs no quick copy
	// of the image folder: see snapshot-windows-shadow-copy.test.ts.
	test("refuses to pause a mounted worktree whose image folder cannot make a quick copy", async () => {
		const { context, calls } = setup();
		const probe = await probeQuickImageCopy(dirname(context.imagePath));
		if (probe.supported) return;
		await assert.rejects(
			withQuiescedImage(
				recorder(calls, { freeze: true, thaw: true }),
				context,
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => 1,
			),
			(error) =>
				isSnapshotError(error) &&
				error.code === "no-quick-copy" &&
				error.message === noQuickCopyError(probe).message,
		);
		assert.deepEqual(calls, []);
	});

	test("the macOS controller can't clone where its image folder can't, so the save detaches the worktree", async () => {
		const { context, calls } = setup();
		const probe = await probeQuickImageCopy(dirname(context.imagePath));
		if (probe.supported) return;
		const darwin = createDefaultMountController("darwin");
		// A folder that shows another image is refused before the clone check, so it is never detached.
		darwin.mountedImagePath = async () => "/images/another.sparseimage";
		await assert.rejects(
			darwin.checkpoint!(context),
			(error) => isSnapshotError(error) && error.code === "not-mounted",
		);
		darwin.mountedImagePath = async () => realpathSync(context.imagePath);
		const cantClone = (error: unknown) =>
			isSnapshotError(error) &&
			error.code === "no-quick-copy" &&
			error.message === noQuickCopyError(probe, "darwin").message;
		await assert.rejects(darwin.checkpoint!(context), cantClone);
		mkdirSync(context.mountPoint);
		const result = await withQuiescedImage(
			recorder(calls, { checkpoint: true, release: true, checkpointError: noQuickCopyError(probe, "darwin") }),
			context,
			{ releaseMount: false, keepMountedAfterSave: true },
			async (target) => {
				calls.push(["diff", target]);
				return "saved";
			},
		);
		assert.equal(result.value, "saved");
		assert.deepEqual(calls, [
			["checkpoint", "chain-a", 5, "base-a"],
			["unmount"],
			["diff", { path: context.imagePath }],
			["mount", undefined],
		]);
	});

	test("a save that keeps the worktree mounted diffs the controller's clone and never detaches it", async () => {
		const { context, calls } = setup();
		const controller = recorder(calls, {
			checkpoint: true,
			release: true,
			isMounted: true,
			checkpointResult: { clonePath: "/images/.atomic-checkpoint-1.sparseimage", handle: "clone-1" },
		});
		const before = await readBackingFileStamp(context.imagePath);
		const result = await withQuiescedImage(
			controller,
			context,
			{ releaseMount: false, keepMountedAfterSave: true },
			async (target) => {
				calls.push(["diff", target]);
				return "saved";
			},
		);
		// The diff read the controller's copy with the worktree mounted, so no detached image's listing comes back.
		assert.deepEqual(result, {
			value: "saved",
			liveStillMounted: true,
			checkpointCopy: true,
			cleanImageStamp: before,
		});
		assert.deepEqual(calls, [
			["checkpoint", "chain-a", 5, "base-a"],
			["diff", { path: "/images/.atomic-checkpoint-1.sparseimage" }],
			["release", { fd: undefined, handle: "clone-1" }],
		]);
	});

	test("when the clone fails, a save that may detach saves the detached image, and any other save fails", async () => {
		const { context: elsewhereContext, calls } = setup();
		const context: SnapshotCheckpointContext = { ...elsewhereContext, format: "apfs-sparseimage" };
		mkdirSync(context.mountPoint);
		const cloneFails = {
			checkpoint: true,
			release: true,
			isMounted: true,
			checkpointError: new Error("clone failed"),
		};

		const atSessionEnd = await withQuiescedImage(
			recorder(calls, cloneFails),
			context,
			{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
			async (target) => {
				calls.push(["diff", target]);
				return "saved";
			},
		);
		assert.equal(atSessionEnd.value, "saved");
		assert.equal(atSessionEnd.liveStillMounted, true);
		assert.deepEqual(
			calls.map((c) => c[0]),
			["checkpoint", "unmount", "diff", "mount"],
		);
		assert.deepEqual(calls[2], ["diff", { path: context.imagePath }]);

		const atTurnEnd: Call[] = [];
		await assert.rejects(
			withQuiescedImage(
				recorder(atTurnEnd, cloneFails),
				context,
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => "never",
			),
			/clone failed/u,
		);
		assert.deepEqual(
			atTurnEnd.map((c) => c[0]),
			["checkpoint"],
		);

		const otherImage: Call[] = [];
		const notMounted = new SnapshotError({ code: "not-mounted", message: "another image", retryable: false });
		await assert.rejects(
			withQuiescedImage(
				recorder(otherImage, { ...cloneFails, checkpointError: notMounted }),
				context,
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => "never",
			),
			(error) => error === notMounted,
		);
		assert.deepEqual(
			otherImage.map((c) => c[0]),
			["checkpoint"],
		);

		// Another controller's failed copy (other than `no-quick-copy`) fails even a save that may detach.
		const elsewhere: Call[] = [];
		await assert.rejects(
			withQuiescedImage(
				recorder(elsewhere, cloneFails),
				elsewhereContext,
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => "never",
			),
			/clone failed/u,
		);
		assert.deepEqual(
			elsewhere.map((c) => c[0]),
			["checkpoint"],
		);
	});

	test("a macOS save checks again, right before it detaches, that the folder shows the worktree's image", async () => {
		const { context: elsewhereContext } = setup();
		const context: SnapshotCheckpointContext = { ...elsewhereContext, format: "apfs-sparseimage" };
		const otherVolume = new SnapshotError({
			code: "mount-mismatch",
			message: "the folder shows another volume",
			retryable: false,
		});

		// The folder showed another volume by the time a session-end save fell back to detaching after a failed clone:
		// nothing is detached.
		const calls: string[] = [];
		const controller: SnapshotMountController = {
			async mount() {
				calls.push("mount");
			},
			async unmount() {
				calls.push("unmount");
			},
			async checkpoint() {
				calls.push("checkpoint");
				throw new Error("clone failed");
			},
			async verifyMountIdentity() {
				calls.push("verify");
				throw otherVolume;
			},
		};
		await assert.rejects(
			withQuiescedImage(
				controller,
				context,
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => 0,
			),
			(error) => error === otherVolume,
		);
		assert.deepEqual(calls, ["checkpoint", "verify"]);
	});

	test("a session-end save that has to detach after a failed clone says why when the detach is refused", async () => {
		const { context: elsewhereContext } = setup();
		const context: SnapshotCheckpointContext = { ...elsewhereContext, format: "apfs-sparseimage" };
		const calls: string[] = [];
		const controller: SnapshotMountController = {
			async mount() {
				calls.push("mount");
			},
			async unmount() {
				calls.push("unmount");
				throw new SnapshotError({
					code: "busy",
					message: "Programs are using the folder: vim (pid 7).",
					retryable: true,
				});
			},
			async checkpoint() {
				calls.push("checkpoint");
				throw new Error("clonefile failed: ENOSPC");
			},
		};

		await assert.rejects(
			withQuiescedImage(
				controller,
				context,
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => 0,
			),
			(error: unknown) => {
				assert.ok(isSnapshotError(error));
				assert.equal(error.code, "busy");
				assert.match(error.message, /vim \(pid 7\)/u);
				assert.match(error.message, /A save without detaching wasn't possible: clonefile failed: ENOSPC/u);
				return true;
			},
		);
		assert.deepEqual(calls, ["checkpoint", "unmount"]);
	});

	test.skipIf(!process.env.ATOMIC_BLOCKDIFF_XFS_DIR)(
		"freezes only around a quick copy and diffs the copy",
		async () => {
			const dir = mkdtempSync(join(process.env.ATOMIC_BLOCKDIFF_XFS_DIR!, "freeze-"));
			tempDirs.push(dir);
			const { context, calls } = setup(dir);
			// The save flushes the worktree folder before it pauses it.
			mkdirSync(context.mountPoint);
			let seenPath: string | undefined;
			const result = await withQuiescedImage(
				recorder(calls, { freeze: true, thaw: true }),
				context,
				{ releaseMount: false, keepMountedAfterSave: true },
				async (target) => {
					seenPath = target.path;
					assert.deepEqual(readFileSync(target.path!), Buffer.alloc(4096, 1));
					return "copied";
				},
			);
			assert.equal(result.value, "copied");
			assert.equal(result.liveStillMounted, true);
			assert.ok(seenPath && seenPath !== context.imagePath);
			assert.equal(existsSync(seenPath!), false);
			assert.deepEqual(
				calls.map((c) => c[0]),
				["freeze", "thaw"],
			);
			assert.equal(calls[1]![1], undefined);

			const thawFails = recorder([], { freeze: true, thaw: true, thawError: new Error("stuck") });
			await assert.rejects(
				withQuiescedImage(thawFails, context, { releaseMount: false, keepMountedAfterSave: true }, async () => 1),
				(error) =>
					isSnapshotError(error) &&
					error.code === "io" &&
					error.retryable === false &&
					error.message ===
						`The worktree at "${context.mountPoint}" may still be paused: the mount controller's thaw failed (stuck).`,
			);
			assert.deepEqual(
				readdirSync(dir).filter((name) => name.startsWith(".atomic-checkpoint-")),
				[],
			);
		},
	);

	test("detaches to diff on hosts that cannot pause or copy, and mounts again unless released", async () => {
		const { context, calls } = setup();
		const kept = await withQuiescedImage(
			recorder(calls, {}),
			context,
			{ releaseMount: false, keepMountedAfterSave: true },
			async (target) => {
				calls.push(["diff", target]);
				return "a";
			},
		);
		assert.equal(kept.value, "a");
		assert.equal(kept.liveStillMounted, true);
		assert.ok(kept.cleanImageStamp);
		assert.deepEqual(calls, [["unmount"], ["diff", { path: context.imagePath }], ["mount", undefined]]);

		const failedCalls: Call[] = [];
		await assert.rejects(
			withQuiescedImage(
				recorder(failedCalls, {}),
				context,
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => {
					throw new Error("diff failed");
				},
			),
			/diff failed/u,
		);
		assert.deepEqual(
			failedCalls.map((c) => c[0]),
			["unmount", "mount"],
		);

		const releasedCalls: Call[] = [];
		const released = await withQuiescedImage(
			recorder(releasedCalls, {}),
			context,
			{ releaseMount: false, keepMountedAfterSave: false },
			async () => "b",
		);
		assert.equal(released.liveStillMounted, false);
		assert.deepEqual(
			releasedCalls.map((c) => c[0]),
			["unmount"],
		);
		const releasedFailCalls: Call[] = [];
		await assert.rejects(
			withQuiescedImage(
				recorder(releasedFailCalls, {}),
				context,
				{ releaseMount: false, keepMountedAfterSave: false },
				async () => {
					throw new Error("diff failed");
				},
			),
			/diff failed/u,
		);
		assert.deepEqual(
			releasedFailCalls.map((c) => c[0]),
			["unmount", "mount"],
			"a save that fails leaves the worktree mounted, as it found it",
		);
	});

	test("a worktree that shows as mounted only a moment after it was mounted again saves", async () => {
		const { context } = setup();
		let mounted = true;
		let answersSinceMount = 1;
		const settling: SnapshotMountController = {
			mount: async () => {
				mounted = true;
				answersSinceMount = 0;
			},
			unmount: async () => {
				mounted = false;
			},
			// Right after a mount the system may not list it yet (Windows registers the folder a moment later).
			isMounted: async () => mounted && answersSinceMount++ > 0,
		};
		const outcome = await withQuiescedImage(
			settling,
			context,
			{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
			async () => "diffed",
		);
		assert.equal(outcome.value, "diffed");
		assert.equal(outcome.liveStillMounted, true);
	});

	test("a worktree that still isn't shown as mounted after the save compared it says what to do, in plain words", async () => {
		const { context } = setup();
		let mounted = true;
		const neverShown: SnapshotMountController = {
			mount: async () => {},
			unmount: async () => {
				mounted = false;
			},
			isMounted: async () => mounted,
		};
		await assert.rejects(
			withQuiescedImage(
				neverShown,
				context,
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => "diffed",
			),
			(error) => {
				assert.ok(isSnapshotError(error) && error.code === "not-mounted", String(error));
				const folder = context.mountPoint;
				const parent = dirname(folder);
				const mountAgain =
					process.platform === "win32"
						? `Set-Location -LiteralPath ${quoteShellWord(parent)} -ErrorAction Stop; atomic snapshots restore --chain chain-a --into ${quoteShellWord(folder)}`
						: `cd ${parent} && atomic snapshots restore --chain chain-a --into ${folder}`;
				assert.equal(
					error.message,
					`Nothing was saved: Atomic compared the worktree with its last save, but its image "${context.imagePath}" didn't come back at "${folder}" (it still didn't show as mounted after 2 seconds). ` +
						"Every change is still in the image. " +
						`Until it's mounted again, "${folder}" isn't your worktree: files written there aren't saved, and mounting the image hides them, so move aside anything written there since. ` +
						`Mount it again with \`${mountAgain}\`, which keeps every unsaved change, then run \`atomic snapshots save --worktree ${quoteShellWord(folder)}\`.`,
				);
				return true;
			},
		);
	});

	test("a worktree whose mount can't be checked for a moment after it was mounted again saves", async () => {
		const { context } = setup();
		let mounted = true;
		let checksSinceMount: number | undefined;
		const briefly: SnapshotMountController = {
			mount: async () => {
				mounted = true;
				checksSinceMount = 0;
			},
			unmount: async () => {
				mounted = false;
			},
			// The first check after the mount can't run (as Windows' Get-Partition briefly failed in one save of 300).
			isMounted: async () => {
				if (checksSinceMount !== undefined && checksSinceMount++ === 0) {
					throw new Error("Get-Partition: the RPC server is unavailable");
				}
				return mounted;
			},
		};
		const outcome = await withQuiescedImage(
			briefly,
			context,
			{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
			async () => "diffed",
		);
		assert.equal(outcome.value, "diffed");
		assert.equal(outcome.liveStillMounted, true);
	});

	test("a worktree whose mount can't be checked after the diff says why", async () => {
		const { context } = setup();
		let mounted = true;
		let checksSinceMount: number | undefined;
		const unsure: SnapshotMountController = {
			mount: async () => {
				checksSinceMount = 0;
			},
			unmount: async () => {
				mounted = false;
			},
			isMounted: async () => {
				if (checksSinceMount === undefined) return mounted;
				checksSinceMount++;
				throw new Error("Get-Partition: the RPC server is unavailable");
			},
		};
		await assert.rejects(
			withQuiescedImage(
				unsure,
				context,
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => "diffed",
			),
			(error) =>
				isSnapshotError(error) &&
				error.message.startsWith(
					`Nothing was saved: Atomic compared the worktree with its last save, but its image "${context.imagePath}" didn't come back at "${context.mountPoint}" (the mount check couldn't run: Get-Partition: the RPC server is unavailable). `,
				) &&
				error.cause instanceof Error &&
				error.cause.message === "Get-Partition: the RPC server is unavailable",
		);
		assert.ok((checksSinceMount ?? 0) > 1, "it checked again before deciding");
	});

	test("a failure right after the detach, before the diff, mounts the worktree again", async () => {
		for (const keepMountedAfterSave of [true, false]) {
			const { context, calls } = setup();
			rmSync(context.imagePath);
			await assert.rejects(
				withQuiescedImage(
					recorder(calls, { isMounted: true }),
					context,
					{ releaseMount: !keepMountedAfterSave, keepMountedAfterSave, allowDetach: true },
					async () => "never",
				),
				(error) => isSnapshotError(error) && error.message.startsWith(`Could not flush "${context.imagePath}"`),
			);
			assert.deepEqual(
				calls.map((c) => c[0]),
				["unmount", "mount"],
				keepMountedAfterSave ? "a save that keeps it mounted" : "a release save",
			);
		}
	});

	test("flushes the image before diffing it by path", async () => {
		const { context } = setup();
		rmSync(context.imagePath);
		await assert.rejects(
			withQuiescedImage(
				recorder([], {}),
				context,
				{ releaseMount: true, keepMountedAfterSave: false },
				async () => "never",
			),
			(error) =>
				isSnapshotError(error) &&
				error.code === "io" &&
				error.message.startsWith(`Could not flush "${context.imagePath}" to disk: `),
		);
	});
});

describe("letting the shells that started Atomic go when a session's last save detaches the worktree", () => {
	test("only a list of holders made entirely of the given processes lets the detach go ahead", () => {
		assert.equal(heldOnlyBy(["zsh (pid 2365)", "node (pid 2367)"], [2367, 2365, 1]), true);
		assert.equal(
			heldOnlyBy(["zsh (pid 2365)", "vim (pid 4100)"], [2367, 2365, 1]),
			false,
			"an editor still holds it",
		);
		assert.equal(heldOnlyBy([], [2365]), false, "nobody named means nothing is known");
		assert.equal(heldOnlyBy(["unknown"], [2365]), false, "a holder without a process ID never counts");
		assert.equal(heldOnlyBy(["zsh (pid 23650)"], [2365]), false);
	});

	test("the processes that started this one come nearest first and never include it", async () => {
		const ancestors = await ancestorProcessIds();
		assert.ok(ancestors.length >= 2, "a test runner has a parent, and that one has its own");
		assert.equal(ancestors[0], process.ppid);
		assert.equal(ancestors.includes(process.pid), false);
		assert.equal(new Set(ancestors).size, ancestors.length);
	});

	(process.platform === "linux" ? test : test.skip)(
		`the processes that started this one are each one's parent in turn, up to the first process of the system (at most 32)${process.platform === "linux" ? "" : " (skipped off Linux: it reads the parents from /proc)"}`,
		async () => {
			// The kernel's own record of each process's parent, read without `ps`.
			const parentOf = (pid: number): number => {
				const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
				return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
			};
			const chain: number[] = [];
			for (let pid = process.ppid; pid > 1 && chain.length < 32; pid = parentOf(pid)) chain.push(pid);
			assert.ok(chain.length >= 2, "a test runner has a parent and a grandparent");

			assert.deepEqual(await ancestorProcessIds(), chain);
		},
	);

	(process.platform === "win32" ? test.skip : test)(
		`finds the processes that started this one with a PATH that lists no folder${process.platform === "win32" ? " (skipped on Windows, where the process table comes from powershell.exe on PATH)" : ""}`,
		async () => {
			const savedPath = process.env.PATH;
			process.env.PATH = "";
			try {
				const ancestors = await ancestorProcessIds();
				assert.equal(ancestors[0], process.ppid);
				assert.ok(ancestors.length >= 2, "more than the parent, which needs no process table");
			} finally {
				process.env.PATH = savedPath;
			}
		},
	);

	test("a shell that only holds its current folder lets the save go, a command the session started that writes there doesn't", async () => {
		const dir = makeTempDir();
		const writer = spawn(
			process.execPath,
			[
				"-e",
				`const fs = require("node:fs"); setInterval(() => fs.appendFileSync(${JSON.stringify(join(dir, "out.log"))}, "x"), 20);`,
			],
			{ stdio: "ignore" },
		);
		try {
			await new Promise((started) => writer.once("spawn", started));
			const lettingGo = await sessionProcessIds();
			assert.equal(lettingGo[0], process.pid);
			assert.ok(lettingGo.includes(process.ppid), "the process that started this one");
			assert.equal(lettingGo.includes(writer.pid!), false, "a process this one started");

			const shell = `zsh (pid ${process.ppid})`;
			const command = `node (pid ${writer.pid})`;
			assert.equal(heldOnlyBy([shell], lettingGo), true, "the shell alone doesn't stop the save");
			assert.equal(heldOnlyBy([shell, command], lettingGo), false, "the writing command does");
			assert.deepEqual(holdersOutside([shell, command], lettingGo), [command], "and the refusal names it");
		} finally {
			writer.kill();
		}
	});

	test("a refusal names the programs that are not Atomic or a shell that started it", () => {
		assert.deepEqual(holdersOutside(["zsh (pid 3748)", "vim (pid 4100)", "unknown"], [3748, 3750]), [
			"vim (pid 4100)",
			"unknown",
		]);
		// A program can give itself a name that looks like an entry: only the process ID at the end counts.
		assert.deepEqual(holdersOutside(["vim (pid 3748) (pid 5000)"], [3748]), ["vim (pid 3748) (pid 5000)"]);
	});
});

describe("the folder a volume is mounted at", () => {
	test("is the root for the root, and none for a path that can't be read", async () => {
		assert.equal(await volumeMountFolder(join(makeTempDir(), "missing")), undefined);
		if (process.platform !== "win32") assert.equal(await volumeMountFolder("/"), "/");
	});
});

describe("copying a worktree image", () => {
	test("a full copy stopped by its deadline leaves nothing behind", async (context) => {
		const dir = makeTempDir();
		if ((await probeQuickImageCopy(dir)).supported) context.skip();
		const source = join(dir, "worktree.img");
		writeFileSync(source, Buffer.alloc(4 * 1024 * 1024, 7));
		const late = new DOMException("The operation timed out.", "TimeoutError");

		await assert.rejects(
			cloneImageReflinkOrCopy(source, join(dir, "copy.img"), { signal: AbortSignal.abort(late) }),
			(error) => error === late,
		);
		assert.deepEqual(readdirSync(dir), ["worktree.img"]);
	});
});

describe("quick copy probe", () => {
	test("answers for the nearest existing folder and leaves nothing behind", async () => {
		const dir = makeTempDir();
		const probe = await probeQuickImageCopy(join(dir, "not", "yet", "there"));
		assert.equal(probe.dir, dir);
		assert.equal(typeof probe.supported, "boolean");
		assert.deepEqual(readdirSync(dir), []);
		assert.deepEqual(await probeQuickImageCopy(dir), probe);
	});

	test.skipIf(!process.env.ATOMIC_BLOCKDIFF_XFS_DIR)("finds quick copies on a cloning filesystem", async () => {
		const dir = mkdtempSync(join(process.env.ATOMIC_BLOCKDIFF_XFS_DIR!, "probe-"));
		tempDirs.push(dir);
		const probe = await probeQuickImageCopy(dir);
		assert.equal(probe.supported, true);
		assert.equal(probe.dir, dir);
	});

	test("on macOS, the status line names why the image folder can't clone files", () => {
		assert.equal(
			noQuickCopyStatusNote({ supported: false, dir: "/Volumes/Old", fsType: "hfs", failure: "ENOTSUP" }, "darwin"),
			"Image folder: /Volumes/Old (hfs) can't clone files (ENOTSUP), so there are no turn-end saves: snapshots are saved when the session sleeps or closes. " +
				"Use a folder on an APFS volume, such as the startup disk, for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#macos-turn-end-saves",
		);
	});

	const onCloningFolder = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
	const permissionsApply = typeof process.getuid === "function" && process.getuid() !== 0;
	const onCloningFolderWithPermissions = onCloningFolder && permissionsApply ? test : test.skip;
	const cloningTitle = (title: string): string =>
		onCloningFolder && permissionsApply
			? title
			: `${title} (skipped: needs ATOMIC_BLOCKDIFF_XFS_DIR on a cloning file system, and a user file modes stop)`;

	onCloningFolderWithPermissions(
		cloningTitle("names the cloning file system, and keeps its answer for the folder once it has one"),
		async () => {
			const dir = mkdtempSync(join(onCloningFolder!, "probe-kept-"));
			tempDirs.push(dir);
			const probe = await probeQuickImageCopy(dir);
			assert.deepEqual(probe, { supported: true, dir, fsType: "xfs", metadataOnly: true });

			// A folder nobody can write could no longer be probed: the answer is the one kept.
			chmodSync(dir, 0o500);
			try {
				assert.deepEqual(await probeQuickImageCopy(dir), probe);
			} finally {
				chmodSync(dir, 0o700);
			}
		},
	);

	onCloningFolderWithPermissions(
		cloningTitle("doesn't keep an answer it couldn't get, and asks again next time"),
		async () => {
			const dir = mkdtempSync(join(onCloningFolder!, "probe-retry-"));
			tempDirs.push(dir);
			chmodSync(dir, 0o500);
			try {
				assert.equal((await probeQuickImageCopy(dir)).supported, false);
			} finally {
				chmodSync(dir, 0o700);
			}

			assert.equal((await probeQuickImageCopy(dir)).supported, true);
			assert.deepEqual(readdirSync(dir), []);
		},
	);

	test("explains how to get saves at any time", () => {
		const fix = "set snapshots.imageDir to a folder on XFS (formatted with reflink=1) or btrfs";
		assert.deepEqual(noQuickCopyError({ supported: false, dir: "/img", fsType: "ext4" }, "linux").toJSON(), {
			name: "SnapshotError",
			code: "no-quick-copy",
			retryable: false,
			message:
				"Can't save while the worktree is mounted: the folder that holds its disk image (/img, ext4) can't make a quick copy, " +
				"so saving now would pause every write in the worktree until the whole diff finished. Snapshots of this worktree are saved when its session sleeps or closes. " +
				`To save at any time, ${fix}.`,
		});
		assert.equal(
			noQuickCopyError({ supported: false, dir: "/img", fsType: "hfs" }, "darwin").message,
			"Can't save while the worktree is mounted: the folder that holds its disk image (/img, hfs) can't clone files, " +
				"so saving now would have to detach the worktree. Snapshots of this worktree are saved when its session sleeps or closes. " +
				"To save at any time, set snapshots.imageDir to a folder on an APFS volume, such as the startup disk.",
		);
		assert.match(noQuickCopyError({ supported: false, dir: "/img" }).message, /\(\/img, unknown file system\)/u);
		assert.match(
			noQuickCopyError(undefined).message,
			/^Can't save while the worktree is mounted: the folder that holds its disk image can't/u,
		);
	});

	test("the status line for a folder without quick copies names its file system only when it is known", () => {
		const rest =
			"can't make quick copies, so there are no turn-end saves and a restore copies the whole image: about 51.5 s " +
			"instead of 2.5 s for a 1 GB worktree with its base cached. Use XFS (reflink=1) or btrfs for snapshots.imageDir: " +
			"see https://docs.bastani.ai/worktree-snapshots#reflink-folders";
		assert.equal(
			noQuickCopyStatusNote({ supported: false, dir: "/img", fsType: "ext4" }, "linux"),
			`Image folder: /img (ext4) ${rest}`,
		);
		assert.equal(noQuickCopyStatusNote({ supported: false, dir: "/img" }, "linux"), `Image folder: /img ${rest}`);
	});
});

describe("command spawning and pre-aborted runs", () => {
	test('rejects with Error("Aborted") when the signal is aborted with null before start or after program lookup', async () => {
		const beforeStart = new AbortController();
		beforeStart.abort(null);
		await assert.rejects(
			runCommandAsync(process.execPath, ["-e", "process.exit(0)"], { signal: beforeStart.signal }),
			(error) => error instanceof Error && error.message === "Aborted",
		);

		const afterLookup = new AbortController();
		const startSignal = {
			aborted: false,
			throwIfAborted() {
				afterLookup.abort(null);
			},
		} as unknown as AbortSignal;
		await assert.rejects(
			runCommandAsync(process.execPath, ["-e", "process.exit(0)"], {
				signal: afterLookup.signal,
				startSignal,
			}),
			(error) => error instanceof Error && error.message === "Aborted",
		);
	});

	test("rejects with the caller's abort reason without spawning when the signal aborts after program lookup", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-pre-spawn-abort-")));
		tempDirs.push(dir);
		const marker = join(dir, "ran");
		const controller = new AbortController();
		const reason = new Error("caller stopped during lookup");
		const startSignal = {
			aborted: false,
			throwIfAborted() {
				controller.abort(reason);
			},
		} as unknown as AbortSignal;

		await assert.rejects(
			runCommandAsync(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'ran')", marker], {
				signal: controller.signal,
				startSignal,
			}),
			(error) => error === reason,
		);
		assert.equal(existsSync(marker), false);
	});

	test.skipIf(process.platform === "win32")(
		"reports missing-tool when an executable fails with ENOENT in an existing or omitted cwd, io when cwd is missing, and clears its abort listener",
		async () => {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-spawn-enoent-")));
			tempDirs.push(dir);
			const badShebang = join(dir, "broken-tool");
			writeFileSync(badShebang, "#!/nonexistent-atomic-interpreter-xyz\n");
			chmodSync(badShebang, 0o755);

			const controller = new AbortController();
			const noCwdErr = await runCommandAsync(badShebang, [], { signal: controller.signal }).then(
				() => undefined,
				(error: unknown) => error,
			);
			assert.ok(isSnapshotError(noCwdErr), String(noCwdErr));
			assert.equal(noCwdErr.code, "missing-tool");
			assert.ok(noCwdErr.message.includes("broken-tool"), noCwdErr.message);
			assert.equal(getEventListeners(controller.signal, "abort").length, 0);

			const existingCwdErr = await runCommandAsync(badShebang, [], { cwd: dir }).then(
				() => undefined,
				(error: unknown) => error,
			);
			assert.ok(isSnapshotError(existingCwdErr), String(existingCwdErr));
			assert.equal(existingCwdErr.code, "missing-tool");
			assert.ok(existingCwdErr.message.includes("broken-tool"), existingCwdErr.message);

			const missingCwdErr = await runCommandAsync(process.execPath, ["-e", ""], {
				cwd: join(dir, "does-not-exist"),
			}).then(
				() => undefined,
				(error: unknown) => error,
			);
			assert.ok(isSnapshotError(missingCwdErr), String(missingCwdErr));
			assert.equal(missingCwdErr.code, "io");
			assert.equal(missingCwdErr.retryable, false);
		},
	);
});

const hasDistinctShmDevice =
	process.platform === "linux" && existsSync("/dev/shm") && statSync("/dev/shm").dev !== statSync(tmpdir()).dev;

describe.skipIf(!hasDistinctShmDevice)("sparse portable copy closes its source descriptor", () => {
	test("closes the source descriptor after portable sparse copy when reflink and cp fail", async () => {
		const srcDir = realpathSync(mkdtempSync(join("/dev/shm", "atomic-sparse-src-")));
		tempDirs.push(srcDir);
		const destDir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-sparse-dst-")));
		chmodSync(destDir, 0o700);
		tempDirs.push(destDir);
		const srcPath = join(srcDir, "source.img");
		const destPath = join(destDir, "dest.img");
		const payload = Buffer.alloc(8192, 0);
		payload.fill(0x5a, 0, 4096);
		writeFileSync(srcPath, payload);

		const fakes = installFakeCommands(["cp"]);
		try {
			fakes.queue("cp", [{ code: 1, stderr: "cp failed" }]);
			const res = await cloneImageReflinkOrCopy(srcPath, destPath, { mode: 0o600 });
			assert.equal(res.usedReflink, false);
		} finally {
			fakes.dispose();
		}

		assert.deepEqual(readFileSync(destPath), payload);
		const leaked = readdirSync("/proc/self/fd").filter((fd) => {
			try {
				return readlinkSync(join("/proc/self/fd", fd)) === srcPath;
			} catch {
				return false;
			}
		});
		assert.deepEqual(leaked, []);
	});
});

describe.skipIf(process.platform !== "win32")("cloneImageReflinkOrCopy skips POSIX chmod on Windows", () => {
	test("leaves the copied image writable on Windows even when a read-only POSIX mode is passed", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-win-clone-mode-")));
		tempDirs.push(dir);
		const srcPath = join(dir, "source.img");
		const destPath = join(dir, "dest.img");
		writeFileSync(srcPath, Buffer.alloc(4096, 0x5a));

		await cloneImageReflinkOrCopy(srcPath, destPath, { mode: 0o400 });

		accessSync(destPath, fsConstants.W_OK);
	});
});
