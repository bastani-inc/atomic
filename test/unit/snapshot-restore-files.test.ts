import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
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
import { afterEach, describe, test } from "vitest";
import {
	assertUnmountedFolder,
	attachImageReadOnly,
	detachLeftoverReadOnlyCopy,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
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
const cleanups: Array<() => void> = [];
const tempDirs: string[] = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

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

/** A process whose current folder is `cwd`, as a person's shell inside the worktree is. */
function shellInside(cwd: string): ChildProcess {
	const shell = spawn("sleep", ["300"], { cwd, stdio: "ignore" });
	cleanups.push(() => shell.kill());
	return shell;
}

describe("restoring an earlier version's files into a worktree that stays mounted", () => {
	test("another program using the worktree refuses the restore by name, and no file changes", async (context) => {
		const xfsRoot = linuxXfsRoot();
		if (xfsRoot === undefined) return context.skip();
		const wt = await realWorktreeWithTwoVersions(xfsRoot);
		const shell = shellInside(wt.cwd);
		writeFileSync(join(wt.cwd, "unsaved.txt"), "edited after the last save\n");
		await assert.rejects(
			restoreFilesInPlace({
				cwd: wt.cwd,
				generation: 999,
				snapshots: wt.snapshots,
				agentDir: wt.agentDir,
				env: {},
				saveCurrent: wt.save,
				saveResult: wt.save,
			}),
			(error: { code?: string }) => error.code === "generation-not-found",
			"a version that doesn't exist is named first, before the programs in the way",
		);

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
		let holder: ChildProcess | undefined;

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
				// A program sits in the copy being restored from, so detaching it fails.
				staging = join(stateDir, readdirSync(stateDir).find((name) => name.startsWith(".atomic-restore-files-"))!);
				holder = spawn("sleep", ["300"], { cwd: join(staging, "target", "files"), stdio: "ignore" });
			},
		});
		cleanups.push(() => {
			holder?.kill("SIGKILL");
			spawnSync("sleep", ["0.5"]);
			unmount(join(staging!, "target", "files"));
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
		await attachImageReadOnly(join(killed, "target", "generation.img"), "xfs-raw", join(killed, "target", "files"));
		cleanups.push(() => unmount(join(killed, "target", "files")));
		assert.equal(existsSync(join(killed, "target", "files", "app.js")), true);
		// A killed restore's folder whose copy is a link to somewhere else is left alone, and so is where it points.
		const outside = join(dirname(wt.cwd), "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep.txt"), "outside\n");
		const linked = join(stateDir, `.atomic-restore-files-2147483645-${tag}-AbCdEf`);
		mkdirSync(join(linked, "target"), { recursive: true });
		symlinkSync(outside, join(linked, "target", "files"));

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
			await attachImageReadOnly(attachedImage, "xfs-raw", join(copyDir, "files"));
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
		assert.match(leftovers.find((copy) => !copy.detached)?.problem ?? "", /sudo umount/u);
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
		await attachImageReadOnly(join(mounted, "elsewhere.img"), "xfs-raw", join(mounted, "files"));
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
		await attachImageReadOnly(noFile.image, "xfs-raw", noFile.folder);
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
		await attachImageReadOnly(image, "xfs-raw", folder);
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
		await attachImageReadOnly(outside, "xfs-raw", join(copyDir, "files"));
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
