import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	SnapshotError,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { detachedImageShowsListing } from "../../packages/coding-agent/src/core/snapshots/detached-image.js";
import {
	assertNoReadOnlyCheckMounted,
	readBackingFileStamp,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	readChainMarker,
	recordedListingOf,
	tempOwnerName,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import {
	readClock,
	readListingToRecord,
	waitOutChangeTimeMargin,
} from "../../packages/coding-agent/src/core/snapshots/worktree-changes.js";

/** Whether the programs Atomic runs as root are looked up on PATH, as any other program is (see the mock below). */
const lookup = vi.hoisted(() => ({ onPath: true }));
/** When set, the next pause Atomic takes lasts until this `performance.now()` time (a wake that comes late), and calls `onLateWake` as it starts. */
const pause = vi.hoisted(() => ({
	wakeLateAt: undefined as number | undefined,
	onLateWake: undefined as (() => void) | undefined,
}));

// The stand-in `sudo` these tests put first on PATH is the one Atomic runs: Atomic takes its programs to run as root from
// the system's folders, so here they are looked up on PATH, as any other program is, unless a test says otherwise.
vi.mock("../../packages/coding-agent/src/core/snapshots/host-tools.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/host-tools.js")>();
	return {
		...real,
		findPrivilegedProgram: (command: string) =>
			lookup.onPath ? real.findProgram(command) : real.findPrivilegedProgram(command),
	};
});

vi.mock("@bastani/atomic-timers", async (importOriginal) => {
	const real = await importOriginal<typeof import("@bastani/atomic-timers")>();
	return {
		...real,
		sleepFor: (delayMs: number, options?: Parameters<typeof real.sleepFor>[1]) => {
			const wakeAt = pause.wakeLateAt;
			if (wakeAt === undefined) return real.sleepFor(delayMs, options);
			pause.wakeLateAt = undefined;
			pause.onLateWake?.();
			return real.sleepFor(Math.max(delayMs, Math.ceil(wakeAt - performance.now())), options);
		},
	};
});

/** A loopback XFS folder with `sudo -n` and `mkfs.xfs`, as the Linux snapshot job sets up; otherwise these don't run. */
const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
const canMount =
	process.platform === "linux" &&
	xfsRoot !== undefined &&
	spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0 &&
	spawnSync("which", ["mkfs.xfs"], { stdio: "ignore" }).status === 0;

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
	lookup.onPath = true;
	while (cleanups.length > 0) await cleanups.pop()!();
});

/** A real worktree saved once at generation 1 by a save that keeps it mounted, which records its files. */
async function savedWorktree() {
	const root = mkdtempSync(join(xfsRoot!, "atomic-linux-check-test-"));
	const agentDir = join(root, "agent");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 512 * 1024 * 1024,
		compression: "none" as const,
	};
	const cwd = join(root, "work");
	cleanups.push(() => {
		spawnSync("sudo", ["-n", "umount", cwd], { stdio: "ignore" });
		rmSync(root, { recursive: true, force: true });
	});
	const env = {};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		envHash: "sha256:image-check-linux-test",
		snapshots,
		agentDir,
		env,
	});
	await initSnapshotWorktree({ cwd, baseId: prepared.base.baseId, chain: "doc", snapshots, agentDir, env });
	writeFileSync(join(cwd, "a.txt"), "first");
	const first = await saveSnapshot({
		cwd,
		chain: "doc",
		reason: "release",
		keepMounted: true,
		snapshots,
		agentDir,
		env,
	});
	assert.equal(first.saved && first.generation, 1, first.saved ? "" : first.error.message);
	const folder = readdirSync(snapshots.imageDir).find((name) => name.startsWith("wt-"));
	assert.ok(folder, "the worktree's state folder");
	// The worktree's own image, not the copy of it a save may keep beside it.
	const marker = await readChainMarker(join(snapshots.imageDir, folder));
	assert.ok(marker !== undefined, "the worktree's chain marker");
	const image = marker.imagePath;
	let recorded = recordedListingOf(marker);
	if (recorded === undefined) {
		await waitOutChangeTimeMargin(performance.now());
		recorded = await readListingToRecord(cwd, await readClock());
	}
	assert.ok(recorded !== undefined, "the worktree's files can be listed");
	return {
		root,
		cwd,
		image,
		recorded,
		mountAgain: () => restoreSnapshot({ cwd, chain: "doc", snapshots, agentDir, env }),
	};
}

/** Unmounts the worktree (with `shutdown -f` first: a crash that leaves its last writes in the log only). */
async function detach(w: { readonly cwd: string; readonly image: string }, crash = false): Promise<void> {
	for (const command of [...(crash ? [["xfs_io", "-x", "-c", "shutdown -f", w.cwd]] : []), ["umount", w.cwd]]) {
		const ran = spawnSync("sudo", ["-n", ...command], { encoding: "utf8" });
		assert.equal(ran.status, 0, `${command.join(" ")}: ${ran.stderr}`);
	}
	// The kernel releases the worktree's loop device in the background after the unmount.
	const deadline = Date.now() + 10_000;
	while (spawnSync("losetup", ["-j", w.image], { encoding: "utf8" }).stdout.trim() !== "" && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.equal(spawnSync("losetup", ["-j", w.image], { encoding: "utf8" }).stdout.trim(), "");
}

/** Loop devices that read the file at `image`, once the kernel has let go of any that are being freed. */
async function loopDevicesLeft(image: string): Promise<string> {
	const deadline = Date.now() + 10_000;
	let left = spawnSync("losetup", ["-j", image], { encoding: "utf8" }).stdout.trim();
	while (left !== "" && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 100));
		left = spawnSync("losetup", ["-j", image], { encoding: "utf8" }).stdout.trim();
	}
	return left;
}

/** Where the real program `name` is, also when it is outside this account's PATH (`losetup` in /usr/sbin). */
const realProgram = (name: string) =>
	spawnSync("sh", ["-c", `PATH=$PATH:/usr/sbin:/sbin command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const realSudo = () => realProgram("sudo");

/**
 * Runs `run` with a stand-in `sudo` first on PATH that runs every command as the real one does, except the check's root
 * shell, which it runs as `checkShell` says (lines of a `case` branch; `$@` holds the shell and its arguments, after
 * `-n`), and every other command as `otherCommands` says when given; and with a folder of stand-in programs
 * (`programs`, name to script lines) in front of PATH as well.
 */
async function withStandIns<T>(
	root: string,
	checkShell: readonly string[],
	programs: Readonly<Record<string, readonly string[]>>,
	run: () => Promise<T>,
	otherCommands?: readonly string[],
): Promise<T> {
	const bin = join(root, "bin");
	mkdirSync(bin);
	const branch = (lines: readonly string[]) => ['  [ "$1" = -n ] && shift', ...lines.map((line) => `  ${line}`)];
	writeFileSync(
		join(bin, "sudo"),
		[
			"#!/bin/sh",
			'case "$*" in',
			'*"losetup --find"*)',
			...branch(checkShell),
			...(otherCommands !== undefined ? ["*)", ...branch(otherCommands)] : []),
			"esac",
			`exec "${realSudo()}" "$@"`,
			"",
		].join("\n"),
	);
	chmodSync(join(bin, "sudo"), 0o755);
	for (const [name, lines] of Object.entries(programs)) {
		writeFileSync(join(bin, name), ["#!/bin/sh", ...lines, ""].join("\n"));
		chmodSync(join(bin, name), 0o755);
	}
	const previousPath = process.env.PATH;
	process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
	try {
		return await run();
	} finally {
		process.env.PATH = previousPath;
	}
}

/**
 * Runs `run` with the check's root shell calling `script` (which ends by running the real `losetup`) for each
 * `losetup` it runs: a shell function, which the shell takes before any program on its PATH.
 */
async function withStandInLosetup<T>(root: string, script: readonly string[], run: () => Promise<T>): Promise<T> {
	const standIn = join(root, "bin", "losetup-stand-in");
	return await withStandIns(
		root,
		[
			"shell=$1; script=$3; shift 3",
			`exec "${realSudo()}" -n "$shell" -c "losetup() { \\"${standIn}\\" \\"\\$@\\"; }`,
			'$script" "$@" ;;',
		],
		{ "losetup-stand-in": [...script, `exec "${realProgram("losetup")}" "$@"`] },
		run,
	);
}

/**
 * A read-only loop device of the file at `image`, set up through `alias`, a hard link to it (removed with the test).
 * `release` detaches it once, and only while it still reads that link: a freed device's number can name another
 * device by then.
 */
function readOnlyLoopOf(image: string, alias: string): { readonly device: string; readonly release: () => void } {
	assert.equal(spawnSync("ln", [image, alias]).status, 0);
	const loop = spawnSync("sudo", ["-n", "losetup", "--find", "--show", "--read-only", alias], { encoding: "utf8" });
	assert.equal(loop.status, 0, loop.stderr);
	const device = loop.stdout.trim();
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		const reads = spawnSync("sudo", ["-n", "losetup", "-j", alias], { encoding: "utf8" }).stdout;
		if (reads.split("\n").some((line) => line.startsWith(`${device}:`))) {
			spawnSync("sudo", ["-n", "losetup", "--detach", device], { stdio: "ignore" });
		}
		rmSync(alias, { force: true });
	};
	cleanups.push(release);
	return { device, release };
}

const isMountPoint = (folder: string) => spawnSync("mountpoint", ["-q", folder]).status === 0;
/** Read-only checks of a detached image still mounted (each mounts it at a private `atomic-image-check-*` folder). */
const checksLeftMounted = (root: string) =>
	readFileSync("/proc/self/mountinfo", "utf8")
		.split("\n")
		.filter((line) => line.includes(root) && line.includes(".atomic-image-check-"));

describe.runIf(canMount)("the Linux read-only check of a detached image", () => {
	test("shows the recorded files of an image detached cleanly", async () => {
		const w = await savedWorktree();
		await detach(w);

		const shown = await detachedImageShowsListing(
			w.image,
			"xfs-raw",
			w.recorded,
			await readBackingFileStamp(w.image),
			undefined,
		);

		assert.notEqual(shown, undefined);
		assert.deepEqual(checksLeftMounted(w.root), []);
	}, 120_000);

	test("never shows an image unchanged while its log still holds a write, and its next mount replays it", async () => {
		const w = await savedWorktree();
		const file = await readBackingFileStamp(w.image);
		const late = openSync(join(w.cwd, "late.txt"), "w");
		writeSync(late, "late");
		fsyncSync(late);
		closeSync(late);
		// `shutdown -f` writes the log first and then nothing more, so the new file is in the log only.
		await detach(w, true);

		// Read without replaying the log, the image would show the recorded files: the check must not take that view.
		assert.equal(await detachedImageShowsListing(w.image, "xfs-raw", w.recorded, file, undefined), undefined);
		assert.deepEqual(checksLeftMounted(w.root), []);
		await w.mountAgain();
		assert.equal(readFileSync(join(w.cwd, "late.txt"), "utf8"), "late");
	}, 120_000);

	test("never mounts another file put at the image's name, and doesn't take its files", async () => {
		const w = await savedWorktree();
		await detach(w);
		// A copy of the image as it was saved: it shows the recorded files.
		const copy = join(w.root, "copy.img");
		copyFileSync(w.image, copy);
		await w.mountAgain();
		writeFileSync(join(w.cwd, "late.txt"), "late");
		await detach(w);
		const file = await readBackingFileStamp(w.image);
		// Around the check's own attach, the copy is put at the image's name and taken away again, so the name shows the
		// image before and after the check. Right after the attach, still with the copy at the name, the stand-in notes
		// any check mounted.
		const realSudo = spawnSync("sh", ["-c", "command -v sudo"], { encoding: "utf8" }).stdout.trim();
		const bin = join(w.root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "sudo"),
			[
				"#!/bin/sh",
				'case "$*" in *nouuid*)',
				`  mv "${w.image}" "${w.image}.aside" && mv "${copy}" "${w.image}"`,
				`  "${realSudo}" "$@"; status=$?`,
				// Only this worktree's check folders (tests running beside this one mount checks of their own images), each
				// asked by its name, which /proc/self/mountinfo would show escaped.
				`  for folder in "${dirname(w.image)}"/.atomic-image-check-*; do mountpoint -q "$folder" && echo "$folder"; done >> "${join(w.root, "mounted-during-attach")}"`,
				`  mv "${w.image}" "${copy}" && mv "${w.image}.aside" "${w.image}"`,
				'  exit "$status" ;;',
				"esac",
				`exec "${realSudo}" "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(join(bin, "sudo"), 0o755);
		const previousPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
		let shown: Awaited<ReturnType<typeof detachedImageShowsListing>>;
		try {
			shown = await detachedImageShowsListing(w.image, "xfs-raw", w.recorded, file, undefined);
		} finally {
			process.env.PATH = previousPath;
		}

		assert.equal(shown, undefined);
		assert.equal(readFileSync(join(w.root, "mounted-during-attach"), "utf8"), "", "the copy was never mounted");
		assert.deepEqual(checksLeftMounted(w.root), []);
		await w.mountAgain();
		assert.equal(readFileSync(join(w.cwd, "late.txt"), "utf8"), "late");
	}, 120_000);

	test("a check stopped once its loop device is set up leaves no loop device and nothing mounted", async () => {
		const w = await savedWorktree();
		await detach(w);
		const file = await readBackingFileStamp(w.image);
		// The check reads which file its new loop device reads: the stand-in notes that it got there and takes its time.
		const reached = join(w.root, "loop-set-up");
		const stop = new AbortController();
		const checked = withStandInLosetup(
			w.root,
			['case "$1" in --list)', `  touch "${reached}"; sleep 2 ;;`, "esac"],
			() => detachedImageShowsListing(w.image, "xfs-raw", w.recorded, file, stop.signal),
		);
		const deadline = Date.now() + 30_000;
		while (!existsSync(reached) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.ok(existsSync(reached), "the check set up its loop device");
		stop.abort(new Error("stopped"));

		await assert.rejects(checked, /stopped/u);
		assert.deepEqual(checksLeftMounted(w.root), []);
		assert.equal(await loopDevicesLeft(w.image), "", "no loop device still reads the image");
		await w.mountAgain();
		assert.equal(readFileSync(join(w.cwd, "a.txt"), "utf8"), "first");
	}, 120_000);

	test("a check whose loop device Linux won't free later frees it at once and doesn't take the image as checked", async () => {
		const w = await savedWorktree();
		await detach(w);
		const file = await readBackingFileStamp(w.image);
		// The first request to free the loop device fails; later ones go through.
		const failed = join(w.root, "detach-failed");
		const shown = await withStandInLosetup(
			w.root,
			['case "$1" in --detach)', `  [ -e "${failed}" ] || { touch "${failed}"; exit 1; } ;;`, "esac"],
			() => detachedImageShowsListing(w.image, "xfs-raw", w.recorded, file, undefined),
		);

		assert.ok(existsSync(failed), "a request to free the loop device failed");
		assert.equal(shown, undefined);
		assert.deepEqual(checksLeftMounted(w.root), []);
		assert.equal(await loopDevicesLeft(w.image), "", "no loop device still reads the image");
	}, 120_000);

	test("a check whose loop device Linux won't free at all stops with busy, naming the device and how to free it", async () => {
		const w = await savedWorktree();
		await detach(w);
		const file = await readBackingFileStamp(w.image);
		let device: string | undefined;
		cleanups.push(() => {
			if (device !== undefined) spawnSync("sudo", ["-n", "losetup", "--detach", device], { stdio: "ignore" });
		});

		const checked = withStandInLosetup(w.root, ['case "$1" in --detach) exit 1 ;; esac'], () =>
			detachedImageShowsListing(w.image, "xfs-raw", w.recorded, file, undefined),
		);
		await assert.rejects(checked, (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			device = /sudo losetup --detach (\/dev\/loop\d+)/u.exec(error.message)?.[1];
			assert.ok(device !== undefined, error.message);
			assert.ok(!error.message.includes("umount"), error.message);
			return true;
		});
		assert.match(spawnSync("losetup", ["-j", w.image], { encoding: "utf8" }).stdout, new RegExp(`^${device}:`, "u"));
		assert.deepEqual(checksLeftMounted(w.root), []);
		assert.deepEqual(
			readdirSync(dirname(w.image)).filter((name) => name.startsWith(".atomic-image-check-")),
			[],
			"nothing is mounted at the check's folder, so it is removed",
		);
	}, 120_000);

	test("the check runs its root programs from the system's folders, never from the PATH it was given", async () => {
		const w = await savedWorktree();
		await detach(w);
		const file = await readBackingFileStamp(w.image);
		// As for a root Atomic started with this account's PATH: each program it runs as root is the one that PATH finds,
		// and has the same PATH, which has this account's own sh, losetup, mount and umount in front.
		const ran = join(w.root, "ran-from-path");
		const recording = (name: string) => [`echo ${name} >> "${ran}"`, `exec "${realProgram(name)}" "$@"`];
		const asRootFromPath = [
			`program=$(command -v "$1") && shift && exec "${realSudo()}" -n env PATH="$PATH" "$program" "$@" ;;`,
		];
		const shown = await withStandIns(
			w.root,
			asRootFromPath,
			{ sh: recording("sh"), losetup: recording("losetup"), mount: recording("mount"), umount: recording("umount") },
			() => detachedImageShowsListing(w.image, "xfs-raw", w.recorded, file, undefined),
			asRootFromPath,
		);

		assert.equal(existsSync(ran), false, existsSync(ran) ? readFileSync(ran, "utf8") : "");
		assert.notEqual(shown, undefined);
		assert.deepEqual(checksLeftMounted(w.root), []);
	}, 120_000);

	test("runs as root through the system's sudo, never a sudo earlier on PATH", async () => {
		const w = await savedWorktree();
		await detach(w);
		const file = await readBackingFileStamp(w.image);
		const ran = join(w.root, "ran-from-path");
		lookup.onPath = false;

		const shown = await withStandIns(
			w.root,
			[`echo sudo >> "${ran}"; exec "${realSudo()}" -n "$@" ;;`],
			{},
			() => detachedImageShowsListing(w.image, "xfs-raw", w.recorded, file, undefined),
			[`echo sudo >> "${ran}"; exec "${realSudo()}" -n "$@" ;;`],
		);

		assert.equal(existsSync(ran), false, "the sudo on PATH never ran");
		assert.notEqual(shown, undefined, "the check ran, as root through the system's sudo");
		assert.deepEqual(checksLeftMounted(w.root), []);
	}, 120_000);

	test("a mount of the image waits for a read-only loop device of it to go away, and never mounts the worktree read-only", async () => {
		const w = await savedWorktree();
		await detach(w);
		// As a check's loop device that Linux hasn't freed yet, set up through another name of the same file: it goes
		// away a moment later.
		const loop = readOnlyLoopOf(w.image, join(dirname(w.image), "alias.img"));
		const freed = new Promise<void>((resolve) => {
			setTimeout(() => {
				loop.release();
				resolve();
			}, 1_500);
		});

		await w.mountAgain();
		await freed;

		const options = spawnSync("findmnt", ["-n", "-o", "OPTIONS", "--mountpoint", w.cwd], { encoding: "utf8" });
		assert.equal(options.stdout.trim().split(",")[0], "rw", options.stdout);
		writeFileSync(join(w.cwd, "after.txt"), "written");
	}, 120_000);

	test("a mount of the image refuses while a read-only loop device of it stays, and says how to find it", async () => {
		const w = await savedWorktree();
		await detach(w);
		const loop = readOnlyLoopOf(w.image, join(dirname(w.image), "alias.img"));

		await assert.rejects(w.mountAgain(), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			assert.ok(error.message.includes(`(${loop.device} when Atomic looked)`), error.message);
			assert.ok(error.message.includes(`sudo losetup -j ${w.image}`), error.message);
			return true;
		});
		assert.equal(isMountPoint(w.cwd), false, "the worktree isn't mounted, read-only or otherwise");
	}, 120_000);

	test("a mount of the image starts no listing of the loop devices with less than 2 seconds of its 10-second wait left, also after a pause that wakes late", async () => {
		const w = await savedWorktree();
		await detach(w);
		const loop = readOnlyLoopOf(w.image, join(dirname(w.image), "alias.img"));
		// Each listing of the loop devices notes that it started; after the pause that wakes late, one hangs.
		const listings = join(w.root, "listings");
		const hang = join(w.root, "listings-hang");
		const realSudo = spawnSync("sh", ["-c", "command -v sudo"], { encoding: "utf8" }).stdout.trim();
		const bin = join(w.root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "sudo"),
			[
				"#!/bin/sh",
				'case "$*" in *NAME,BACK-MAJ:MIN,BACK-INO,RO*)',
				`  echo started >> "${listings}"`,
				`  [ -e "${hang}" ] && exec sleep 30 ;;`,
				"esac",
				`exec "${realSudo}" "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(join(bin, "sudo"), 0o755);
		const previousPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
		const listed = () => readFileSync(listings, "utf8").split("\n").filter(Boolean).length;
		let listedBeforeWake = 0;
		const started = performance.now();
		// 7.5 seconds in, with room left for another listing, the next pause wakes only 12 seconds in, past the wait.
		const wakeAt = started + 12_000;
		pause.onLateWake = () => {
			listedBeforeWake = listed();
			writeFileSync(hang, "");
		};
		const late = setTimeout(() => {
			pause.wakeLateAt = wakeAt;
		}, 7_500);
		try {
			await assert.rejects(assertNoReadOnlyCheckMounted(w.image), (error: unknown) => {
				assert.ok(error instanceof SnapshotError);
				assert.equal(error.code, "busy");
				assert.ok(error.message.includes(`(${loop.device} when Atomic looked)`), error.message);
				return true;
			});
		} finally {
			clearTimeout(late);
			pause.wakeLateAt = undefined;
			pause.onLateWake = undefined;
			process.env.PATH = previousPath;
		}
		const answeredAfterWake = performance.now() - wakeAt;
		assert.ok(existsSync(hang), "a pause woke late");
		assert.equal(listed(), listedBeforeWake, "no listing started after the late wake");
		assert.ok(answeredAfterWake < 700, `the mount answered ${Math.round(answeredAfterWake)} ms after the late wake`);
	}, 120_000);

	test("a mount of the image lists the loop devices again when a listing fails as a device goes away", async () => {
		const w = await savedWorktree();
		await detach(w);
		// The first listing of the loop devices fails, as when one goes away while losetup reads it.
		const failed = join(w.root, "listing-failed");
		const realSudo = spawnSync("sh", ["-c", "command -v sudo"], { encoding: "utf8" }).stdout.trim();
		const bin = join(w.root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "sudo"),
			[
				"#!/bin/sh",
				'case "$*" in *NAME,BACK-MAJ:MIN,BACK-INO,RO*)',
				`  [ -e "${failed}" ] || { touch "${failed}"; echo "losetup: /dev/loop99: failed to get backing file: No such device" >&2; exit 1; } ;;`,
				"esac",
				`exec "${realSudo}" "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(join(bin, "sudo"), 0o755);
		const previousPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
		try {
			await w.mountAgain();
		} finally {
			process.env.PATH = previousPath;
		}

		assert.ok(existsSync(failed), "a listing failed");
		const options = spawnSync("findmnt", ["-n", "-o", "OPTIONS", "--mountpoint", w.cwd], { encoding: "utf8" });
		assert.equal(options.stdout.trim().split(",")[0], "rw", options.stdout);
	}, 120_000);

	test("a stop during a listing of the loop devices ends the wait, also when that listing then finds none", async () => {
		const w = await savedWorktree();
		await detach(w);
		// The listing says it started, then takes a second and finds no loop device of the image.
		const started = join(w.root, "listing-started");
		const realSudo = spawnSync("sh", ["-c", "command -v sudo"], { encoding: "utf8" }).stdout.trim();
		const bin = join(w.root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "sudo"),
			[
				"#!/bin/sh",
				`case "$*" in *NAME,BACK-MAJ:MIN,BACK-INO,RO*) touch "${started}"; sleep 1; exit 0 ;; esac`,
				`exec "${realSudo}" "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(join(bin, "sudo"), 0o755);
		const stop = new AbortController();
		const previousPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
		let outcome: unknown;
		try {
			let settled = false;
			const waited = assertNoReadOnlyCheckMounted(w.image, stop.signal).then(
				() => "the wait went on to the mount",
				(error: unknown) => error,
			);
			void waited.finally(() => {
				settled = true;
			});
			// The stop comes once the listing has started, not before it.
			while (!existsSync(started) && !settled) await sleep(10);
			stop.abort(new Error("stopped"));
			outcome = await waited;
		} finally {
			process.env.PATH = previousPath;
		}
		assert.ok(existsSync(started), "a listing started before the stop");
		assert.match(outcome instanceof Error ? outcome.message : String(outcome), /stopped/u);
	}, 120_000);

	test("a mount of the image refuses while the loop devices can't be listed at all, and mounts nothing", async () => {
		const w = await savedWorktree();
		await detach(w);
		const realSudo = spawnSync("sh", ["-c", "command -v sudo"], { encoding: "utf8" }).stdout.trim();
		const bin = join(w.root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "sudo"),
			[
				"#!/bin/sh",
				'case "$*" in *NAME,BACK-MAJ:MIN,BACK-INO,RO*)',
				'  echo "losetup: cannot open /dev/loop-control: Permission denied" >&2; exit 1 ;;',
				"esac",
				`exec "${realSudo}" "$@"`,
				"",
			].join("\n"),
		);
		chmodSync(join(bin, "sudo"), 0o755);
		const previousPath = process.env.PATH;
		process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
		try {
			await assert.rejects(w.mountAgain(), (error: unknown) => {
				assert.ok(error instanceof SnapshotError);
				assert.equal(error.code, "busy");
				assert.ok(error.message.includes("couldn't list the loop devices"), error.message);
				return true;
			});
		} finally {
			process.env.PATH = previousPath;
		}
		assert.equal(isMountPoint(w.cwd), false);
		assert.ok(existsSync(w.image), "the image stays where it was");
	}, 120_000);

	test("a mount of the image waits while a check of it is still mounted beside it, and reclaims a killed process's", async () => {
		const w = await savedWorktree();
		await detach(w);
		const tag = (await tempOwnerName()).split("-")[1]!;
		const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
		const mountCheck = (owner: number, name: string) => {
			const folder = join(dirname(w.image), `.atomic-image-check-${owner}-${tag}-${name}`);
			mkdirSync(folder);
			const mounted = spawnSync("sudo", ["-n", "mount", "-o", "loop,ro,nouuid", w.image, folder]);
			assert.equal(mounted.status, 0, String(mounted.stderr));
			return folder;
		};

		// A check of a running process (this one) still mounted: the mount is refused, and nothing is mounted.
		const live = mountCheck(process.pid, "live01");
		await assert.rejects(w.mountAgain(), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			assert.match(error.message, /may still be mounted there/u);
			return true;
		});
		assert.equal(isMountPoint(w.cwd), false);
		spawnSync("sudo", ["-n", "umount", live]);
		rmSync(live, { recursive: true });

		// Another image mounted in a killed process's check folder isn't that image's check: it stays, and the mount
		// waits, naming the folder.
		const other = join(w.root, "other.img");
		writeFileSync(other, "");
		spawnSync("truncate", ["-s", "300M", other]);
		assert.equal(spawnSync("mkfs.xfs", ["-q", other]).status, 0);
		const foreign = join(dirname(w.image), `.atomic-image-check-${exited}-${tag}-other1`);
		mkdirSync(foreign);
		assert.equal(spawnSync("sudo", ["-n", "mount", "-o", "loop,ro,nouuid", other, foreign]).status, 0);
		cleanups.push(() => {
			spawnSync("sudo", ["-n", "umount", foreign], { stdio: "ignore" });
		});
		await assert.rejects(w.mountAgain(), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			assert.ok(error.message.includes(foreign), error.message);
			assert.match(error.message, /isn't a read-only check of that image/u);
			return true;
		});
		assert.equal(isMountPoint(foreign), true, "another image's mount is left as it is");
		spawnSync("sudo", ["-n", "umount", foreign]);

		// A folder of the same volume bind-mounted there is something mounted too: it stays, and the mount waits.
		const elsewhere = join(w.root, "elsewhere");
		mkdirSync(elsewhere);
		assert.equal(spawnSync("sudo", ["-n", "mount", "--bind", elsewhere, foreign]).status, 0);
		await assert.rejects(w.mountAgain(), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "busy");
			assert.ok(error.message.includes(foreign), error.message);
			assert.match(error.message, /isn't a read-only check of that image/u);
			assert.doesNotMatch(error.message, /Atomic attached/u);
			return true;
		});
		assert.equal(isMountPoint(foreign), true, "the bind mount is left as it is");
		assert.equal(isMountPoint(w.cwd), false);
		spawnSync("sudo", ["-n", "umount", foreign]);
		rmSync(foreign, { recursive: true });

		// A check a killed process left: the mount detaches and removes it, then mounts the worktree.
		const left = mountCheck(exited, "dead01");
		await w.mountAgain();
		assert.equal(isMountPoint(w.cwd), true);
		assert.equal(existsSync(left), false, "the killed process's check is detached and removed");
		assert.deepEqual(checksLeftMounted(w.root), []);
	}, 120_000);
});
