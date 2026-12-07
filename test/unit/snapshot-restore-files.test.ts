import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	lstatSync,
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
	symlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	type SnapshotMountController,
	type SnapshotSdkOptions,
	saveSnapshot,
} from "@bastani/atomic";
import { afterEach, describe, type TestContext, vi, test as vitestTest } from "vitest";

/**
 * `remountAndDetachFail`: attaching a staged copy mounts it read-write and then fails as a remount and a detach that both
 * failed do. `loopWithoutMount`: attaching it sets up a loop device for the copy and then fails before mounting it, so the
 * copy is attached as an image with nothing at its folder; `loops` are those devices, detached after the test.
 */
const attachFault = vi.hoisted(() => ({
	remountAndDetachFail: false,
	loopWithoutMount: false,
	loops: [] as string[],
	/** Giving the staged copy its disk identity renames it to a kept name and fails, as a VHDX log play-back can. */
	keptStage: false,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...actual,
		assignWorktreeImageIdentity: async (...args: Parameters<typeof actual.assignWorktreeImageIdentity>) => {
			if (!attachFault.keptStage) return await actual.assignWorktreeImageIdentity(...args);
			const kept = join(dirname(args[0].imagePath), ".atomic-kept-stage-test.vhdx");
			renameSync(args[0].imagePath, kept);
			throw new Error(`The staged copy may still be attached. Detach it, then delete "${kept}".`);
		},
		attachPrivateLinuxCopyReadOnly: async (...args: Parameters<typeof actual.attachPrivateLinuxCopyReadOnly>) => {
			const [copyPath, folder] = args;
			const root = typeof process.getuid === "function" && process.getuid() === 0;
			if (attachFault.loopWithoutMount) {
				const setup = ["losetup", "-f", "--show", copyPath];
				const made = spawnSync(root ? setup[0]! : "sudo", root ? setup.slice(1) : ["-n", ...setup], {
					encoding: "utf8",
				});
				assert.equal(made.status, 0, made.stderr);
				attachFault.loops.push(made.stdout.trim());
				throw new Error(`a loop device was set up for "${copyPath}", but mounting it at "${folder}" failed`);
			}
			if (!attachFault.remountAndDetachFail) return await actual.attachPrivateLinuxCopyReadOnly(...args);
			const mount = ["mount", "-o", "loop,nouuid", copyPath, folder];
			const mounted = spawnSync(root ? mount[0]! : "sudo", root ? mount.slice(1) : ["-n", ...mount], {
				encoding: "utf8",
			});
			assert.equal(mounted.status, 0, mounted.stderr);
			throw new Error(`mount -o remount,ro "${folder}" failed, and so did umount`);
		},
	};
});

const { assertUnmountedFolder, attachPrivateLinuxCopyReadOnly, detachLeftoverReadOnlyCopy } = await import(
	"../../packages/coding-agent/src/core/snapshots/image-platform.js"
);

import {
	readRestoreFilesMarker,
	resolveWorktreeStateDir,
	tempOwnerTag,
	writeChainMarker,
	writeRestoreFilesMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import {
	beginRestoreFiles,
	detachLeftoverRestoreCopies,
	interruptedRestoreFiles,
	restoreFilesInPlace,
} from "../../packages/coding-agent/src/core/snapshots/restore-files.js";

const IMAGE_BYTES = 512 * 1024 * 1024;
// Each test restores a real worktree on loopback XFS, which on a busy runner takes longer than the default: as the other
// XFS suites, 120 s.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const cleanups: Array<() => void> = [];
const tempDirs: string[] = [];

/** The bodies of this file's tests still running: one that timed out goes on running in this worker after it fails. */
const running = new Set<Promise<unknown>>();

/** Vitest's `test`, with its body kept in `running` until it ends. */
function test(name: string, body: (context: TestContext) => unknown): void {
	vitestTest(name, (context) => {
		const run = (async () => await body(context))();
		running.add(run);
		const ended = () => running.delete(run);
		run.then(ended, ended);
		return run;
	});
}
test.skipIf =
	(condition: boolean) =>
	(name: string, body: (context: TestContext) => unknown): void => {
		if (condition) vitestTest.skip(name, () => {});
		else test(name, body);
	};

/** Whether every one of `bodies` ended within `ms`. */
async function endWithin(bodies: readonly Promise<unknown>[], ms: number): Promise<boolean> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<false>((resolve) => {
		timer = setTimeout(() => resolve(false), ms);
	});
	try {
		return await Promise.race([Promise.allSettled(bodies).then(() => true as const), late]);
	} finally {
		clearTimeout(timer);
	}
}

/** Detaches the loop devices `attachFault.loopWithoutMount` set up. */
function detachFaultLoops(): void {
	const root = typeof process.getuid === "function" && process.getuid() === 0;
	for (const device of attachFault.loops.splice(0)) {
		spawnSync(root ? "losetup" : "sudo", root ? ["-d", device] : ["-n", "losetup", "-d", device], {
			stdio: "ignore",
		});
	}
}

afterEach(async () => {
	// A test that timed out is still restoring in this worker: it ends before anything it uses is undone or removed.
	if (!(await endWithin([...running], 60_000))) {
		const left = tempDirs.splice(0);
		cleanups.splice(0);
		throw new Error(
			`A test that timed out was still running 60 s later, so its folders are left: ${left.join(", ")}`,
		);
	}
	attachFault.remountAndDetachFail = false;
	attachFault.loopWithoutMount = false;
	attachFault.keptStage = false;
	detachFaultLoops();
	while (cleanups.length > 0) cleanups.pop()!();
	const stillMounted: string[] = [];
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		const left = releaseMountsUnder(dir);
		if (left.length === 0) rmSync(dir, { recursive: true, force: true });
		else stillMounted.push(...left);
	}
	if (stillMounted.length > 0) {
		throw new Error(`Still mounted, so their folders are left: ${stillMounted.join(", ")}`);
	}
});

/** Runs `args` as root: directly when this process is root, else through `sudo -n`. */
function asRoot(args: readonly string[]): ReturnType<typeof spawnSync> {
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		return spawnSync(args[0]!, args.slice(1), { encoding: "utf8" });
	}
	return spawnSync("sudo", ["-n", ...args], { encoding: "utf8" });
}

/** The mount points at or under `root`, deepest first. */
function mountsUnder(root: string): string[] {
	return readFileSync("/proc/self/mountinfo", "utf8")
		.split("\n")
		.flatMap((line) => {
			const field = line.split(" ")[4];
			return field === undefined
				? []
				: [field.replace(/\\([0-7]{3})/gu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)))];
		})
		.filter((path) => path === root || path.startsWith(`${root}/`))
		.sort((a, b) => b.length - a.length);
}

/**
 * Unmounts what is mounted under `root`, deepest first, lazily when a plain unmount fails, and returns what is still
 * mounted there. Loop devices are left alone: the worktree's and the copies' are freed with their mounts, and a device
 * number listed here may be another test's by the time it would be detached.
 */
function releaseMountsUnder(root: string): string[] {
	if (process.platform !== "linux") return [];
	// The mount table names folders by their absolute, resolved paths; `root` can be relative or reached through a link.
	let resolved: string;
	try {
		resolved = realpathSync(root);
	} catch (error) {
		// Gone is nothing mounted; anything else can't be checked, so the folder is left.
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : [root];
	}
	for (const mountPoint of mountsUnder(resolved)) {
		if (asRoot(["umount", mountPoint]).status !== 0) asRoot(["umount", "-l", mountPoint]);
	}
	return mountsUnder(resolved);
}

function linuxXfsRoot(): string | undefined {
	const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
	if (process.platform !== "linux" || !xfsRoot) return undefined;
	const canSudo =
		(typeof process.getuid === "function" && process.getuid() === 0) ||
		spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
	return canSudo ? xfsRoot : undefined;
}

function unmount(mountPoint: string): void {
	const root = typeof process.getuid === "function" && process.getuid() === 0;
	spawnSync(root ? "umount" : "sudo", root ? [mountPoint] : ["-n", "umount", mountPoint], { stdio: "ignore" });
}

interface RealWorktree {
	readonly cwd: string;
	readonly snapshots: SnapshotSdkOptions;
	readonly agentDir: string;
	save(): Promise<number>;
}

/** A real worktree on loopback XFS with `v1` saved as the first version and `v2` saved as the second. */
async function realWorktreeWithTwoVersions(xfsRoot: string): Promise<RealWorktree> {
	const root = mkdtempSync(join(xfsRoot, "atomic-restore-files-"));
	tempDirs.push(root);
	const cwd = join(root, "worktree");
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const snapshots: SnapshotSdkOptions = {
		on: true,
		storage: pathToFileURL(join(root, "store")).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: IMAGE_BYTES,
	};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
		snapshots,
		agentDir,
		env: {},
	});
	await initSnapshotWorktree({
		cwd,
		baseId: prepared.base.baseId,
		chain: "restore-files",
		snapshots,
		agentDir,
		env: {},
	});
	cleanups.push(() => unmount(cwd));
	const save = async (): Promise<number> => {
		const saved = await saveSnapshot({ cwd, chain: "restore-files", reason: "manual", snapshots, agentDir, env: {} });
		if (!saved.saved) throw saved.error;
		return saved.generation;
	};
	writeFileSync(join(cwd, "app.js"), "v1\n");
	mkdirSync(join(cwd, "src"));
	writeFileSync(join(cwd, "src/only-in-v1.ts"), "kept from v1\n");
	assert.equal(await save(), 1);
	writeFileSync(join(cwd, "app.js"), "v2\n");
	rmSync(join(cwd, "src/only-in-v1.ts"));
	writeFileSync(join(cwd, "src/added-in-v2.ts"), "v2 only\n");
	mkdirSync(join(cwd, "generated"));
	for (let i = 0; i < 300; i += 1) writeFileSync(join(cwd, "generated", `out-${i}.js`), `// ${i}\n`);
	assert.equal(await save(), 2);
	return { cwd, snapshots, agentDir, save };
}

/** Every entry under `root` with what a restore must bring back: a file's bytes, a link's target, permissions. */
function treeContents(root: string, rel = ""): Map<string, string> {
	const contents = new Map<string, string>();
	for (const name of readdirSync(join(root, rel)).sort()) {
		const path = rel === "" ? name : `${rel}/${name}`;
		const stat = lstatSync(join(root, path));
		if (stat.isSymbolicLink()) contents.set(path, `link -> ${readlinkSync(join(root, path))}`);
		else if (stat.isDirectory()) {
			contents.set(path, `folder ${(stat.mode & 0o7777).toString(8)}`);
			for (const [child, value] of treeContents(root, path)) contents.set(child, value);
		} else contents.set(path, `file ${(stat.mode & 0o7777).toString(8)} ${readFileSync(join(root, path), "utf8")}`);
	}
	return contents;
}

/** A process whose current folder is `cwd`, as a person's shell inside the worktree is. */
function shellInside(cwd: string): ChildProcess {
	const shell = spawn("sleep", ["300"], { cwd, stdio: "ignore" });
	cleanups.push(() => shell.kill());
	return shell;
}

describe("restoring an earlier version's files into a worktree that stays mounted", () => {
	test("a copy that couldn't be made read-only or detached keeps its folder, mounted as it is, and no file changes", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		attachFault.remountAndDetachFail = true;

		await assert.rejects(
			restoreFilesInPlace({
				cwd: wt.cwd,
				generation: 1,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
				saveCurrent: wt.save,
				saveResult: wt.save,
			}),
			/remount,ro .* failed, and so did umount/u,
		);

		const staging = readdirSync(stateDir).filter((name) => name.startsWith(".atomic-restore-files-"));
		assert.equal(staging.length, 1, "the staging folder stays");
		const files = join(stateDir, staging[0]!, "target", "files");
		cleanups.push(() => unmount(files));
		assert.notEqual(statSync(files).dev, statSync(dirname(files)).dev, "the copy is still mounted there");
		assert.equal(existsSync(join(files, "app.js")), true, "nothing was removed from under the mount");
		assert.equal(
			existsSync(join(stateDir, staging[0]!, "target", "generation.img")),
			true,
			"the image the copy is attached from stays, so the copy can still be found and detached",
		);
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "v2\n", "no file of the worktree changed");
	});

	test("a version saved right after many changes, while they were still only in the file system's log, comes back exactly as saved", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		// Changes of every kind, saved at once: nothing syncs them first, so the save's copy holds them in its log.
		for (let i = 0; i < 200; i += 1) {
			mkdirSync(join(wt.cwd, "fresh", `d${i % 20}`), { recursive: true });
			writeFileSync(join(wt.cwd, "fresh", `d${i % 20}`, `f${i}.txt`), `fresh ${i}\n`);
		}
		for (let i = 0; i < 300; i += 3) rmSync(join(wt.cwd, "generated", `out-${i}.js`));
		for (let i = 1; i < 300; i += 3)
			renameSync(join(wt.cwd, "generated", `out-${i}.js`), join(wt.cwd, "fresh", `moved-${i}.js`));
		writeFileSync(join(wt.cwd, "app.js"), "v3, written last\n");
		symlinkSync("app.js", join(wt.cwd, "entry"));
		chmodSync(join(wt.cwd, "fresh", "d3"), 0o750);
		const saved = treeContents(wt.cwd);
		const generation = await wt.save();
		writeFileSync(join(wt.cwd, "app.js"), "v4\n");
		rmSync(join(wt.cwd, "fresh"), { recursive: true });
		await wt.save();

		const report = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: wt.save,
		});

		assert.equal(report.status, "restored", report.differences.join(", "));
		assert.deepEqual(treeContents(wt.cwd), saved);
	});

	test("another program using the worktree refuses the restore by name, and no file changes", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const shell = shellInside(wt.cwd);
		writeFileSync(join(wt.cwd, "unsaved.txt"), "edited after the last save\n");
		let saves = 0;
		await assert.rejects(
			restoreFilesInPlace({
				cwd: wt.cwd,
				generation: 999,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
				saveCurrent: async () => {
					saves += 1;
					return await wt.save();
				},
				saveResult: wt.save,
			}),
			(error: { code?: string }) => error.code === "generation-not-found",
			"a version that doesn't exist is named first, before the programs in the way",
		);
		assert.equal(saves, 0, "a version storage doesn't hold is refused before the current files are saved");

		await assert.rejects(
			restoreFilesInPlace({
				cwd: wt.cwd,
				generation: 1,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
				saveCurrent: wt.save,
				saveResult: wt.save,
			}),
			(error: { code?: string; message?: string }) =>
				error.code === "busy" &&
				(error.message ?? "").includes(`sleep (pid ${shell.pid})`) &&
				(error.message ?? "").includes("atomic snapshots fork --from-chain restore-files --generation 1 --into"),
		);
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "v2\n");
		assert.equal(readFileSync(join(wt.cwd, "unsaved.txt"), "utf8"), "edited after the last save\n");
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		assert.equal(await readRestoreFilesMarker(stateDir), undefined);
	});

	test("the files become version 1's, and the files from before are a version too", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		writeFileSync(join(wt.cwd, "unsaved.txt"), "edited after the last save\n");

		const report = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation: 1,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: wt.save,
		});

		assert.equal(report.status, "restored", report.differences.join(", "));
		assert.deepEqual(report.programs, []);
		assert.equal(report.generation, 1);
		assert.equal(report.previousGeneration, 3, "the edited files were saved before anything changed");
		assert.equal(report.savedGeneration, 4);
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "v1\n");
		assert.deepEqual(readdirSync(join(wt.cwd, "src")), ["only-in-v1.ts"]);
		assert.equal(existsSync(join(wt.cwd, "unsaved.txt")), false);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		assert.equal(await readRestoreFilesMarker(stateDir), undefined);

		const undo = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation: report.previousGeneration,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: wt.save,
		});
		assert.equal(undo.status, "restored", undo.differences.join(", "));
		assert.equal(readFileSync(join(wt.cwd, "unsaved.txt"), "utf8"), "edited after the last save\n");
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "v2\n");
	});

	test("a program that starts using the worktree during the restore is named, and the replaced files are kept", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		let started: ChildProcess | undefined;

		const report = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation: 1,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: wt.save,
			onProgress: (progress) => {
				if (progress.phase === "restoring-files" && started === undefined) started = shellInside(wt.cwd);
			},
		});

		assert.equal(report.status, "restored-with-differences");
		assert.deepEqual(report.programs, [`sleep (pid ${started?.pid})`]);
		assert.ok(report.keptIn !== undefined);
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "v1\n");
		assert.equal(readFileSync(join(wt.cwd, report.keptIn, "kept/app.js"), "utf8"), "v2\n");
	});

	test("a copy that can't be detached stays with its folder, the other is detached, and the files are restored", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		let staging: string | undefined;
		let held: number | undefined;
		cleanups.push(() => {
			if (held !== undefined) closeSync(held);
			if (staging !== undefined) unmount(join(staging, "target", "files"));
		});

		const report = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation: 1,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: wt.save,
			onProgress: (progress) => {
				if (progress.phase !== "checking" || staging !== undefined) return;
				// A file of the copy being restored from is open, so detaching that copy fails. This process holds it, from
				// before this returns, so the copy is busy whatever else runs on the machine.
				staging = join(stateDir, readdirSync(stateDir).find((name) => name.startsWith(".atomic-restore-files-"))!);
				held = openSync(join(staging, "target", "files", "app.js"), "r");
			},
		});

		assert.equal(report.status, "restored", report.differences.join(", "));
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "v1\n");
		const mounts = readFileSync("/proc/self/mountinfo", "utf8");
		assert.ok(mounts.includes(join(staging!, "target", "files")), "the busy copy stays attached");
		assert.ok(!mounts.includes(join(staging!, "saved", "files")), "the other copy was still detached");
		assert.equal(existsSync(join(staging!, "target", "generation.img")), true, "its folder stays");
	});

	test("the private copies a killed restore left are removed by the next one, and a running one's are not", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const tag = await tempOwnerTag();
		const killed = join(stateDir, `.atomic-restore-files-2147483646-${tag}-AbCdEf`);
		const running = join(stateDir, `.atomic-restore-files-${process.ppid}-${tag}-AbCdEf`);
		mkdirSync(join(killed, "target", "files"), { recursive: true });
		mkdirSync(join(running, "target", "files"), { recursive: true });
		// The killed restore's read-only copy is still attached.
		copyFileSync(join(stateDir, "worktree.img"), join(killed, "target", "generation.img"));
		await attachPrivateLinuxCopyReadOnly(join(killed, "target", "generation.img"), join(killed, "target", "files"));
		cleanups.push(() => unmount(join(killed, "target", "files")));
		assert.equal(existsSync(join(killed, "target", "files", "app.js")), true);
		// A killed restore's folder whose copy is a link to somewhere else is left alone, and so is where it points.
		const outside = join(dirname(wt.cwd), "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep.txt"), "outside\n");
		const linked = join(stateDir, `.atomic-restore-files-2147483645-${tag}-AbCdEf`);
		mkdirSync(join(linked, "target"), { recursive: true });
		symlinkSync(outside, join(linked, "target", "files"));
		// A killed restore's folder whose copy can't be looked at is left alone too: it may hold an attached copy.
		const unprivileged = process.getuid?.() !== 0;
		const locked = join(stateDir, `.atomic-restore-files-2147483644-${tag}-AbCdEf`);
		mkdirSync(join(locked, "target", "files"), { recursive: true });
		if (unprivileged) {
			chmodSync(join(locked, "target"), 0o000);
			cleanups.push(() => chmodSync(join(locked, "target"), 0o755));
		}

		const report = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation: 1,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: wt.save,
		});

		assert.equal(report.status, "restored", report.differences.join(", "));
		assert.equal(existsSync(killed), false);
		assert.equal(existsSync(running), true);
		assert.equal(existsSync(linked), true);
		assert.equal(readFileSync(join(outside, "keep.txt"), "utf8"), "outside\n");
		if (unprivileged) assert.equal(existsSync(join(locked, "target")), true, "a folder it can't look into stays");
	});

	test("a staged copy attached as an image with nothing at its folder keeps its folder, until a sweep finds it detached", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const restore = (generation = 1) =>
			restoreFilesInPlace({
				cwd: wt.cwd,
				generation,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
				saveCurrent: wt.save,
				saveResult: wt.save,
			});
		attachFault.loopWithoutMount = true;

		await assert.rejects(restore(), /a loop device was set up/u);
		attachFault.loopWithoutMount = false;
		const left = readdirSync(stateDir).filter((name) => name.startsWith(".atomic-restore-files-"));
		assert.equal(left.length, 1, "the failed restore keeps its folder while its copy is attached");
		// As if the process that left it had ended: a later restore's sweep looks at it.
		const killed = join(stateDir, `.atomic-restore-files-2147483642-${await tempOwnerTag()}-LoopAb`);
		renameSync(join(stateDir, left[0]!), killed);

		assert.equal((await restore()).status, "restored");
		assert.equal(existsSync(join(killed, "target", "generation.img")), true, "the sweep leaves an attached copy");
		detachFaultLoops();
		assert.equal((await restore(2)).status, "restored");
		assert.equal(existsSync(killed), false, "once detached, the sweep removes it");
	});

	test("a staged copy kept under its own name because it may still be attached keeps its folder, through the failed restore and the next one's sweep", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const restore = () =>
			restoreFilesInPlace({
				cwd: wt.cwd,
				generation: 1,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
				saveCurrent: wt.save,
				saveResult: wt.save,
			});
		attachFault.keptStage = true;

		await assert.rejects(restore(), /may still be attached/u);
		attachFault.keptStage = false;
		const left = readdirSync(stateDir).filter((name) => name.startsWith(".atomic-restore-files-"));
		assert.equal(left.length, 1, "the failed restore's folder stays");
		// As if the process that kept it had ended: a later restore's sweep looks at it.
		const killed = join(stateDir, `.atomic-restore-files-2147483643-${await tempOwnerTag()}-KeptAb`);
		renameSync(join(stateDir, left[0]!), killed);
		assert.equal(existsSync(join(killed, "target", ".atomic-kept-stage-test.vhdx")), true);

		assert.equal((await restore()).status, "restored");
		assert.equal(existsSync(join(killed, "target", ".atomic-kept-stage-test.vhdx")), true, "the sweep leaves it");
	});

	test("a killed restore's copies named by their records are detached when asked (as a session's start does), and another mount is left with the command that detaches it", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const tag = await tempOwnerTag();
		const plantCopy = async (staging: string, attachedImage: string, recordedImage: string) => {
			const copyDir = join(staging, "target");
			mkdirSync(join(copyDir, "files"), { recursive: true });
			copyFileSync(join(stateDir, "worktree.img"), attachedImage);
			writeFileSync(
				join(copyDir, "copy.json"),
				JSON.stringify({ version: 1, format: "xfs-raw", imagePath: recordedImage, folder: join(copyDir, "files") }),
			);
			await attachPrivateLinuxCopyReadOnly(attachedImage, join(copyDir, "files"));
			cleanups.push(() => unmount(join(copyDir, "files")));
		};
		const named = join(stateDir, `.atomic-restore-files-2147483646-${tag}-AbCdEf`);
		await plantCopy(named, join(named, "target", "generation.img"), join(named, "target", "generation.img"));
		// Here the record names one image, but another is attached at its folder.
		const foreign = join(stateDir, `.atomic-restore-files-2147483645-${tag}-AbCdEf`);
		mkdirSync(join(foreign, "target"), { recursive: true });
		await plantCopy(foreign, join(foreign, "other.img"), join(foreign, "target", "generation.img"));

		const leftovers = await detachLeftoverRestoreCopies({
			cwd: wt.cwd,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
		});

		const foreignFolder = join(foreign, "target", "files");
		assert.deepEqual(
			leftovers
				.map((copy) => ({ folder: copy.folder, detached: copy.detached }))
				.sort((a, b) => a.folder.localeCompare(b.folder)),
			[
				{ folder: foreignFolder, detached: false },
				{ folder: join(named, "target", "files"), detached: true },
			].sort((a, b) => a.folder.localeCompare(b.folder)),
		);
		assert.equal(existsSync(named), false, "the detached copy's folder is gone");
		assert.match(
			leftovers.find((copy) => !copy.detached)?.problem ?? "",
			/To see what is attached there, run `findmnt /u,
		);
		assert.equal(existsSync(join(foreignFolder, "app.js")), true, "the other mount is still there");
	});

	test("a leftover copy whose lookup fails, or whose folder has another mount, is never removed", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const tag = await tempOwnerTag();
		const lookup = { cwd: wt.cwd, snapshots: wt.snapshots, agentDir: wt.agentDir, env: {} };
		// Its record names a macOS copy: the lookup can't run here, which is not "nothing attached".
		const unchecked = join(stateDir, `.atomic-restore-files-2147483644-${tag}-AbCdEf`, "target");
		mkdirSync(join(unchecked, "files"), { recursive: true });
		writeFileSync(join(unchecked, "files", "inside.txt"), "kept\n");
		writeFileSync(
			join(unchecked, "copy.json"),
			JSON.stringify({
				version: 1,
				format: "apfs-sparseimage",
				imagePath: join(unchecked, "generation.sparseimage"),
				folder: join(unchecked, "files"),
			}),
		);
		// Its record names a copy that isn't attached, but something else is mounted at the folder.
		const mounted = join(stateDir, `.atomic-restore-files-2147483643-${tag}-AbCdEf`, "target");
		mkdirSync(join(mounted, "files"), { recursive: true });
		writeFileSync(
			join(mounted, "copy.json"),
			JSON.stringify({
				version: 1,
				format: "xfs-raw",
				imagePath: join(mounted, "generation.img"),
				folder: join(mounted, "files"),
			}),
		);
		copyFileSync(join(stateDir, "worktree.img"), join(mounted, "elsewhere.img"));
		await attachPrivateLinuxCopyReadOnly(join(mounted, "elsewhere.img"), join(mounted, "files"));
		cleanups.push(() => unmount(join(mounted, "files")));

		const leftovers = await detachLeftoverRestoreCopies(lookup);

		assert.deepEqual(
			leftovers.map((copy) => copy.detached),
			[false, false],
		);
		assert.equal(readFileSync(join(unchecked, "files", "inside.txt"), "utf8"), "kept\n");
		assert.equal(existsSync(join(mounted, "files", "app.js")), true, "the other mount and its folder stay");
	});

	test("a file a running program writes after the first save is kept and reported, never overwritten", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);

		const report = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation: 1,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: async () => {
				const generation = await wt.save();
				writeFileSync(join(wt.cwd, "app.js"), "written by a dev server after the save\n");
				return generation;
			},
			saveResult: wt.save,
		});

		assert.equal(report.status, "restored-with-differences");
		assert.deepEqual(report.differences, ["app.js"]);
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "written by a dev server after the save\n");
		assert.deepEqual(readdirSync(join(wt.cwd, "src")), ["only-in-v1.ts"]);
	});

	test("a change after the comparison and before the final save is reported, not called a success", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);

		const report = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation: 1,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: async () => {
				writeFileSync(join(wt.cwd, "server.log"), "a watcher wrote this before the save\n");
				return await wt.save();
			},
		});

		assert.equal(report.status, "restored-with-differences");
		assert.ok(report.differences.includes("server.log"), report.differences.join(", "));
	});

	test("a restore stopped after files changed leaves a record that changes nothing, and restoring again finishes it", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const stop = new AbortController();

		const pending = await beginRestoreFiles({
			cwd: wt.cwd,
			generation: 1,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: wt.save,
		});
		await assert.rejects(
			pending.finish({
				signal: stop.signal,
				onProgress: (progress) => {
					if (progress.phase === "restoring-files" && (progress.entriesDone ?? 0) > 0) {
						stop.abort(new Error("the process was killed"));
					}
				},
			}),
		);
		const generatedLeft = existsSync(join(wt.cwd, "generated")) ? readdirSync(join(wt.cwd, "generated")).length : 0;
		assert.ok(generatedLeft < 300, "some files had changed when it stopped");
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const marker = await readRestoreFilesMarker(stateDir);
		assert.deepEqual(marker && { target: marker.targetGeneration, previous: marker.previousGeneration }, {
			target: 1,
			previous: 2,
		});

		writeFileSync(join(wt.cwd, "notes.txt"), "written after the restore stopped\n");
		const lookup = { cwd: wt.cwd, snapshots: wt.snapshots, agentDir: wt.agentDir, env: {} };
		assert.equal((await interruptedRestoreFiles(lookup))?.targetGeneration, 1);
		assert.equal(readFileSync(join(wt.cwd, "notes.txt"), "utf8"), "written after the restore stopped\n");

		const again = await restoreFilesInPlace({ ...lookup, generation: 1, saveCurrent: wt.save, saveResult: wt.save });

		assert.equal(again.status, "restored", again.differences.join(", "));
		assert.equal(again.previousGeneration, 3, "the files as they were, including notes.txt, were saved first");
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "v1\n");
		assert.equal(existsSync(join(wt.cwd, "generated")), false);
		assert.equal(await interruptedRestoreFiles(lookup), undefined);
	});

	test("a failed save of the current files refuses the restore and changes nothing", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		writeFileSync(join(wt.cwd, "unsaved.txt"), "not saved\n");

		await assert.rejects(
			restoreFilesInPlace({
				cwd: wt.cwd,
				generation: 1,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
				saveCurrent: async () => {
					throw new Error("snapshot storage refused the save");
				},
				saveResult: wt.save,
			}),
			/snapshot storage refused the save/,
		);
		assert.equal(readFileSync(join(wt.cwd, "app.js"), "utf8"), "v2\n");
		assert.equal(readFileSync(join(wt.cwd, "unsaved.txt"), "utf8"), "not saved\n");
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		assert.equal(await readRestoreFilesMarker(stateDir), undefined);
	});
});

describe("a copy a killed restore left", () => {
	test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
		"whose folder can't be looked at is never taken for one with nothing attached",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "atomic-restore-files-locked-"));
			tempDirs.push(root);
			mkdirSync(join(root, "target", "files"), { recursive: true });
			chmodSync(join(root, "target"), 0o000);
			cleanups.push(() => chmodSync(join(root, "target"), 0o755));

			await assert.rejects(
				detachLeftoverReadOnlyCopy(
					join(root, "target", "files"),
					join(root, "target", "generation.img"),
					"xfs-raw",
				),
				(error: NodeJS.ErrnoException) => error.code === "EACCES",
			);
		},
	);
});

describe("a restore of files asked for a generation that can't be one", () => {
	test("is refused before anything is saved", async () => {
		const loop: Record<string, unknown> = {};
		loop.self = loop;
		for (const generation of ["abc", 0, -1, 1.5, Number.NaN, null, 3n, loop, Symbol("generation")]) {
			let saves = 0;
			await assert.rejects(
				restoreFilesInPlace({
					cwd: join(tmpdir(), "atomic-restore-files-no-worktree"),
					generation: generation as never,
					agentDir: join(tmpdir(), "atomic-restore-files-no-agent"),
					env: {},
					saveCurrent: async () => {
						saves += 1;
						return 1;
					},
					saveResult: async () => 2,
				}),
				(error: { code?: string; message?: string }) =>
					error.code === "invalid-setting" && /a whole number of 1 or more/u.test(error.message ?? ""),
				String(generation),
			);
			assert.equal(saves, 0, String(generation));
		}
	});
});

describe("restoring files in place where a host mounts the worktree", () => {
	test("a worktree mounted by a host's controller is refused with privileges before any save", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-restore-files-host-"));
		tempDirs.push(root);
		const mounted = new Set<string>();
		const controller: SnapshotMountController = {
			async createImage({ imagePath, sizeBytes }) {
				const fd = openSync(imagePath, "w");
				try {
					writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
					writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
				} finally {
					closeSync(fd);
				}
			},
			async mount({ mountPoint }) {
				mkdirSync(mountPoint, { recursive: true });
				mounted.add(mountPoint);
			},
			async unmount({ mountPoint }) {
				mounted.delete(mountPoint);
			},
			async checkpoint({ imagePath }) {
				const clonePath = `${imagePath}.checkpoint`;
				copyFileSync(imagePath, clonePath);
				return { clonePath, handle: clonePath };
			},
			async release({ handle }) {
				rmSync(String(handle), { force: true });
			},
			async isMounted(mountPoint) {
				return mounted.has(mountPoint);
			},
		};
		const snapshots: SnapshotSdkOptions = {
			on: true,
			storage: pathToFileURL(join(root, "store")).toString(),
			imageDir: join(root, "images"),
			baseCacheDir: join(root, "bases"),
			imageSizeBytes: 16 * 1024 * 1024,
			mountController: controller,
		};
		let saves = 0;
		await assert.rejects(
			restoreFilesInPlace({
				cwd: join(root, "worktree"),
				generation: 1,
				snapshots,
				agentDir: join(root, "agent"),
				env: {},
				saveCurrent: async () => {
					saves += 1;
					return 2;
				},
				saveResult: async () => 3,
			}),
			(error: { code?: string }) => error.code === "privileges",
		);
		assert.equal(saves, 0);
	});
});

describe("finding a worktree's restore of files where a mount helper mounts it", () => {
	test.skipIf(process.platform === "win32")(
		"in a mount helper's slot, a stopped restore is found by the slot's name, wherever its folder resolves",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "atomic-restore-files-slot-"));
			tempDirs.push(root);
			const slots = join(root, "slots");
			mkdirSync(slots);
			mkdirSync(join(root, "elsewhere"));
			const cwd = join(slots, "w1.root");
			symlinkSync(join(root, "elsewhere"), cwd);
			const snapshots: SnapshotSdkOptions = {
				on: true,
				storage: pathToFileURL(join(root, "store")).toString(),
				imageDir: join(root, "images"),
				mountHelper: join(root, "helper.sock"),
				mountHelperImageDir: join(root, "helper-images"),
				mountHelperSlotDir: slots,
			};
			const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir!, cwd, {
				mountHelper: snapshots.mountHelper,
				mountHelperSlotDir: slots,
			});
			await writeChainMarker(stateDir, {
				version: 2,
				chain: "c",
				generation: 3,
				snapshotId: "s3",
				baseId: "b",
				baseRawSha256: "a".repeat(64),
				manifestSha256: "",
				imagePath: join(root, "helper-images", "w1.img"),
			} as Parameters<typeof writeChainMarker>[1]);
			await writeRestoreFilesMarker(stateDir, {
				version: 1,
				chain: "c",
				targetGeneration: 2,
				previousGeneration: 1,
				startedAt: new Date().toISOString(),
			});

			const stopped = await interruptedRestoreFiles({ cwd, snapshots, agentDir: join(root, "agent"), env: {} });

			assert.equal(stopped?.targetGeneration, 2);
		},
	);
});

describe("detaching a read-only copy a killed restore left attached", () => {
	/** Runs `mount` (with sudo unless root) and unmounts at the end of the test. */
	function mountAt(folder: string, args: readonly string[]): void {
		const root = typeof process.getuid === "function" && process.getuid() === 0;
		const result = spawnSync(root ? "mount" : "sudo", root ? [...args, folder] : ["-n", "mount", ...args, folder], {
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		cleanups.push(() => unmount(folder));
	}
	const mounted = (folder: string) =>
		readFileSync("/proc/self/mountinfo", "utf8")
			.split("\n")
			.filter((line) => line.split(" ")[4] === folder).length;

	test("only exactly one read-only mount of the copy file beside it is detached; anything else stays attached", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const copyOf = (name: string) => {
			const copyDir = join(stateDir, name);
			mkdirSync(join(copyDir, "files"), { recursive: true });
			copyFileSync(join(stateDir, "worktree.img"), join(copyDir, "generation.img"));
			return { folder: join(copyDir, "files"), image: join(copyDir, "generation.img") };
		};

		// Nothing attached: nothing to do, and the folder stays.
		const idle = copyOf("idle");
		assert.equal(await detachLeftoverReadOnlyCopy(idle.folder, idle.image, "xfs-raw"), false);
		assert.equal(existsSync(idle.folder), true);

		const refusals: Array<[string, { folder: string; image: string }, RegExp]> = [];
		const writable = copyOf("writable");
		mountAt(writable.folder, ["-o", "loop,nouuid", writable.image]);
		refusals.push([
			"mounted writable",
			writable,
			/is mounted writable, not as a read-only copy, so Atomic leaves it attached/u,
		]);
		const notLoop = copyOf("not-loop");
		mountAt(notLoop.folder, ["-t", "tmpfs", "-o", "ro", "atomic-test"]);
		refusals.push([
			"not a loop device",
			notLoop,
			/holds "atomic-test", not a restore's copy, so Atomic leaves it attached/u,
		]);
		const twice = copyOf("twice");
		mountAt(twice.folder, ["-t", "tmpfs", "atomic-test"]);
		mountAt(twice.folder, ["-t", "tmpfs", "atomic-test"]);
		refusals.push(["two mounts", twice, /has more than one file system mounted on it/u]);
		const noFile = copyOf("no-file");
		await attachPrivateLinuxCopyReadOnly(noFile.image, noFile.folder);
		cleanups.push(() => unmount(noFile.folder));
		refusals.push([
			"no copy file beside it",
			{ folder: noFile.folder, image: join(dirname(noFile.image), "other.img") },
			/has no copy file ".*other\.img" beside it/u,
		]);

		for (const [what, copy, message] of refusals) {
			const before = mounted(copy.folder);
			await assert.rejects(detachLeftoverReadOnlyCopy(copy.folder, copy.image, "xfs-raw"), message, what);
			assert.equal(mounted(copy.folder), before, `${what}: still attached`);
		}
	});

	test("a copy whose file was replaced at the same path since it was attached is still detached", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const folder = join(stateDir, "replaced", "files");
		const image = join(stateDir, "replaced", "generation.img");
		mkdirSync(folder, { recursive: true });
		copyFileSync(join(stateDir, "worktree.img"), image);
		await attachPrivateLinuxCopyReadOnly(image, folder);
		cleanups.push(() => unmount(folder));
		// The attached file is unlinked and another one takes its name: the kernel shows the backing file as "(deleted)".
		rmSync(image);
		writeFileSync(image, "another file\n");

		assert.equal(await detachLeftoverReadOnlyCopy(folder, image, "xfs-raw"), true);
		assert.equal(mounted(folder), 0);
	});

	test("a folder with anything mounted at it is never treated as an empty folder", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const root = mkdtempSync(join(xfsRoot, "atomic-unmounted-check-"));
		tempDirs.push(root);
		const folder = join(root, "files");
		mkdirSync(folder);
		await assertUnmountedFolder(folder);
		mountAt(folder, ["-t", "tmpfs", "atomic-test"]);

		await assert.rejects(assertUnmountedFolder(folder), /has something mounted at it, so Atomic leaves it/u);
	});

	test("each read-only copy gets a private record of what it is, written before it is attached", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const seen: unknown[] = [];
		let staging = "";

		const report = await restoreFilesInPlace({
			cwd: wt.cwd,
			generation: 1,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
			saveCurrent: wt.save,
			saveResult: wt.save,
			onProgress: (progress) => {
				if (progress.phase !== "restoring-files" || seen.length > 0) return;
				staging = join(stateDir, readdirSync(stateDir).find((name) => name.startsWith(".atomic-restore-files-"))!);
				for (const copy of ["target", "saved"]) {
					const record = join(staging, copy, "copy.json");
					seen.push({
						copy,
						mode: statSync(record).mode & 0o777,
						record: JSON.parse(readFileSync(record, "utf8")),
					});
				}
			},
		});

		assert.equal(report.status, "restored", report.differences.join(", "));
		assert.deepEqual(
			seen,
			["target", "saved"].map((copy) => ({
				copy,
				mode: 0o600,
				record: {
					version: 1,
					format: "xfs-raw",
					imagePath: join(staging, copy, "generation.img"),
					folder: join(staging, copy, "files"),
				},
			})),
		);
	});

	test("a copy record that names another folder than its own is ignored", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const staging = join(stateDir, `.atomic-restore-files-2147483641-${await tempOwnerTag()}-AbCdEf`);
		const copyDir = join(staging, "target");
		mkdirSync(join(copyDir, "files"), { recursive: true });
		// Taken at its word, this record would have Atomic run macOS's hdiutil here, which fails and keeps the folder.
		writeFileSync(
			join(copyDir, "copy.json"),
			JSON.stringify({
				version: 1,
				format: "apfs-sparseimage",
				imagePath: join(copyDir, "generation.img"),
				folder: join(stateDir, "elsewhere"),
			}),
		);

		const leftovers = await detachLeftoverRestoreCopies({
			cwd: wt.cwd,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
		});

		assert.deepEqual(leftovers, []);
		assert.equal(existsSync(staging), false, "nothing was attached, so the dead restore's folder is removed");
	});

	test("a copy record that names an image outside its own copy folder is ignored", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const { stateDir } = await resolveWorktreeStateDir(wt.snapshots.imageDir!, wt.cwd);
		const staging = join(stateDir, `.atomic-restore-files-2147483642-${await tempOwnerTag()}-AbCdEf`);
		const copyDir = join(staging, "target");
		mkdirSync(join(copyDir, "files"), { recursive: true });
		// The record points one folder up, at an image that is attached at the copy's folder.
		const outside = join(staging, "outside.img");
		copyFileSync(join(stateDir, "worktree.img"), outside);
		writeFileSync(
			join(copyDir, "copy.json"),
			JSON.stringify({ version: 1, format: "xfs-raw", imagePath: outside, folder: join(copyDir, "files") }),
		);
		await attachPrivateLinuxCopyReadOnly(outside, join(copyDir, "files"));
		cleanups.push(() => unmount(join(copyDir, "files")));

		const leftovers = await detachLeftoverRestoreCopies({
			cwd: wt.cwd,
			snapshots: wt.snapshots,
			agentDir: wt.agentDir,
			env: {},
		});

		assert.deepEqual(
			leftovers.map((copy) => copy.detached),
			[false],
		);
		assert.match(leftovers[0]?.problem ?? "", /has no copy file ".*target\/generation\.img" beside it/u);
		assert.equal(mounted(join(copyDir, "files")), 1, "still attached");
	});

	test("a folder that isn't a plain folder, or a copy file that is a link, is left as it is", async () => {
		const root = mkdtempSync(join(tmpdir(), "atomic-leftover-shape-"));
		tempDirs.push(root);
		writeFileSync(join(root, "files"), "a file where the folder was\n");
		await assert.rejects(
			detachLeftoverReadOnlyCopy(join(root, "files"), join(root, "generation.img"), "xfs-raw"),
			/isn't a plain folder, so Atomic leaves it attached/u,
		);
		assert.equal(readFileSync(join(root, "files"), "utf8"), "a file where the folder was\n");

		mkdirSync(join(root, "copy", "files"), { recursive: true });
		writeFileSync(join(root, "elsewhere.img"), "not a copy\n");
		if (process.platform !== "win32") {
			symlinkSync(join(root, "elsewhere.img"), join(root, "copy", "generation.img"));
			await assert.rejects(
				detachLeftoverReadOnlyCopy(join(root, "copy", "files"), join(root, "copy", "generation.img"), "xfs-raw"),
				/has a link, not a copy file, at ".*generation\.img" beside it/u,
			);
		}
	});
});
