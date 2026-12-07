import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import {
	closeSync,
	fstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	statSync,
	truncateSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	checkpointMountHelperImage,
	cloneImageReflinkOrCopy,
	fdatasyncFile,
	probeQuickImageCopy,
	runCommandAsync,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	type SnapshotCheckpointContext,
	SnapshotError,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/types.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const keepMounted = { releaseMount: false, keepMountedAfterSave: true, allowDetach: true } as const;
const release = { releaseMount: true, keepMountedAfterSave: false } as const;

/**
 * A worktree a save can detach and mount again, recording each step. `mount` and `isMounted` can be given: by default
 * the mount succeeds and the worktree shows as mounted until a detach.
 */
function worktree(
	options: {
		readonly mount?: () => void;
		readonly isMounted?: (call: number, mounted: boolean) => boolean;
		readonly mountedAtFirst?: boolean;
		readonly unmountResult?: { readonly forcedWhileInUse: string[] };
	} = {},
) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-quiesce-outcomes-")));
	tempDirs.push(root);
	const mountPoint = join(root, "wt");
	mkdirSync(mountPoint);
	const context: SnapshotCheckpointContext = {
		imagePath: join(root, "worktree.vhdx"),
		mountPoint,
		format: "vhdx-ntfs",
		chain: "c",
		generation: 2,
		baseId: "b",
	};
	writeFileSync(context.imagePath, "image");
	const steps: string[] = [];
	let mounted = options.mountedAtFirst ?? true;
	let calls = 0;
	const controller: SnapshotMountController = {
		async mount() {
			steps.push("mount");
			options.mount?.();
			mounted = true;
		},
		async unmount() {
			steps.push("detach");
			mounted = false;
			return options.unmountResult;
		},
		async isMounted() {
			calls += 1;
			return options.isMounted ? options.isMounted(calls, mounted) : mounted;
		},
	};
	return { context, controller, steps };
}

async function failure(promise: Promise<unknown>): Promise<SnapshotError> {
	const error = await promise.then(
		() => undefined,
		(e: unknown) => e,
	);
	assert.ok(error instanceof SnapshotError, String(error));
	return error;
}

describe("mounting a worktree again after a save that kept it mounted detached it", () => {
	test("a mount that fails is reported by the first line of its error, as not mounted, with the error as the cause", async () => {
		const mountError = new Error(
			"  Mount-DiskImage: The device is not ready.  \nAt line:1 char:1\n+ Mount-DiskImage",
		);
		const w = worktree({
			mount: () => {
				throw mountError;
			},
		});

		const error = await failure(withQuiescedImage(w.controller, w.context, keepMounted, async () => 1));

		assert.equal(error.code, "not-mounted");
		assert.equal(error.retryable, false);
		assert.match(error.message, /mounting it failed: Mount-DiskImage: The device is not ready\./u);
		assert.doesNotMatch(error.message, /At line/u);
		assert.equal(error.cause, mountError);
	});

	test("a long reason is cut at 200 characters, and a mount refusal of Atomic's own is reported the same way", async () => {
		const long = `Mount-DiskImage: ${"x".repeat(300)}`;
		const w = worktree({
			mount: () => {
				throw new Error(long);
			},
		});
		const cut = await failure(withQuiescedImage(w.controller, w.context, keepMounted, async () => 1));
		assert.ok(cut.message.includes(`mounting it failed: ${long.slice(0, 199)}…`), cut.message);
		assert.ok(!cut.message.includes(long.slice(0, 200)), cut.message);

		const exact = `Mount-DiskImage: ${"y".repeat(183)}`;
		assert.equal(exact.length, 200);
		const whole = worktree({
			mount: () => {
				throw new Error(exact);
			},
		});
		const notCut = await failure(withQuiescedImage(whole.controller, whole.context, keepMounted, async () => 1));
		assert.ok(notCut.message.includes(`mounting it failed: ${exact}`), notCut.message);
		assert.ok(!notCut.message.includes(`${exact.slice(0, 199)}…`), notCut.message);

		const refused = worktree({
			mount: () => {
				throw new SnapshotError({
					code: "mount-mismatch",
					message: "The folder shows another volume.",
					retryable: false,
				});
			},
		});
		const own = await failure(withQuiescedImage(refused.controller, refused.context, keepMounted, async () => 1));
		assert.equal(own.code, "not-mounted");
		assert.match(own.message, /mounting it failed: The folder shows another volume\./u);
		assert.doesNotMatch(own.message, /^Nothing was saved\. The folder shows/u);
	});

	test("a mount that returns but never shows as mounted is reported as not mounted", { timeout: 20_000 }, async () => {
		const w = worktree({ isMounted: (call) => call <= 2 });

		const error = await failure(withQuiescedImage(w.controller, w.context, keepMounted, async () => 1));

		assert.equal(error.code, "not-mounted");
		assert.equal(error.retryable, false);
		assert.match(error.message, /it still didn't show as mounted after 2 seconds/u);
	});

	test("a mount whose check can't run is reported with the check's first line and its error as the cause", {
		timeout: 20_000,
	}, async () => {
		const checkError = new Error("Get-Partition: The service is unavailable.\nmore");
		const w = worktree({
			isMounted: (call, mounted) => {
				if (call > 3) throw checkError;
				return mounted;
			},
		});

		const error = await failure(withQuiescedImage(w.controller, w.context, keepMounted, async () => 1));

		assert.equal(error.code, "not-mounted");
		assert.equal(error.retryable, false);
		assert.match(error.message, /the mount check couldn't run: Get-Partition: The service is unavailable\./u);
		assert.equal(error.cause, checkError);
	});
});

describe("a release save whose diff fails", () => {
	const diffFails = async (): Promise<number> => {
		throw new SnapshotError({ code: "io", message: "The diff failed.", retryable: false });
	};

	test("names a mount refusal of Atomic's own as why mounting the worktree again failed, keeping every dot inside it", async () => {
		const w = worktree({
			mount: () => {
				throw new SnapshotError({
					code: "mount-mismatch",
					message: "Mount-DiskImage 1.0: The folder shows another volume...",
					retryable: false,
				});
			},
		});

		const error = await failure(withQuiescedImage(w.controller, w.context, release, diffFails));

		assert.ok(
			error.message.startsWith(
				`The diff failed. The worktree image "${w.context.imagePath}" still holds every change, but mounting it again at "${w.context.mountPoint}" failed: Mount-DiskImage 1.0: The folder shows another volume. `,
			),
			error.message,
		);
	});

	test("doesn't mount again a worktree that shows as mounted by then", async () => {
		const w = worktree({ isMounted: (call, mounted) => (call === 3 ? true : mounted) });

		const error = await failure(withQuiescedImage(w.controller, w.context, release, diffFails));

		assert.equal(error.message, "The diff failed.");
		assert.deepEqual(w.steps, ["detach"]);
	});

	test("doesn't mount a worktree that wasn't mounted before the save", async () => {
		const w = worktree({ mountedAtFirst: false });

		const error = await failure(withQuiescedImage(w.controller, w.context, release, diffFails));

		assert.equal(error.message, "The diff failed.");
		assert.deepEqual(w.steps, ["detach"]);
	});

	test("a worktree that wasn't mounted, whose image can't be flushed after the detach, isn't mounted", async () => {
		const w = worktree({ mountedAtFirst: false });
		const detach = w.controller.unmount;
		w.controller.unmount = async (context) => {
			const result = await detach(context);
			rmSync(w.context.imagePath);
			return result;
		};

		const error = await failure(withQuiescedImage(w.controller, w.context, release, async () => 1));

		assert.match(error.message, /^Could not flush "/u);
		assert.deepEqual(w.steps, ["detach"]);
	});

	test("an error the diff throws that isn't Atomic's own is reported as an io error, not something to retry", async () => {
		const w = worktree({ mountedAtFirst: false });
		const thrown = new Error("The reader broke.");

		const error = await failure(
			withQuiescedImage(w.controller, w.context, release, async () => {
				throw thrown;
			}),
		);

		assert.equal(error.code, "io");
		assert.equal(error.retryable, false);
		assert.equal(error.message, "The reader broke.");
		assert.equal(error.cause, thrown);
	});
});

describe("what a release save reports and checks", () => {
	test("reports the programs a forced detach cut off, and has the controller check the image it diffs", async () => {
		const w = worktree({ unmountResult: { forcedWhileInUse: ["vim (pid 7)"] } });
		const checked: unknown[] = [];
		w.controller.checkImage = async ({ path }) => {
			checked.push(path);
		};

		const outcome = await withQuiescedImage(w.controller, w.context, release, async () => 1);

		assert.deepEqual(outcome.forcedWhileInUse, ["vim (pid 7)"]);
		assert.deepEqual(checked, [w.context.imagePath]);
	});

	test("a save that detaches a worktree it keeps mounted has the controller check the image it diffs", async () => {
		const w = worktree();
		const checked: unknown[] = [];
		w.controller.checkImage = async ({ path }) => {
			checked.push(path);
		};

		const outcome = await withQuiescedImage(w.controller, w.context, keepMounted, async () => 1);

		assert.equal(outcome.value, 1);
		assert.deepEqual(checked, [w.context.imagePath]);
	});

	test("the check of the image it diffs can be stopped with the save", async () => {
		const w = worktree();
		const stop = new AbortController();
		const signals: unknown[] = [];
		w.controller.checkImage = async ({ signal }) => {
			signals.push(signal);
		};

		await withQuiescedImage(w.controller, { ...w.context, signal: stop.signal }, release, async () => 1);

		assert.deepEqual(signals, [stop.signal]);
	});

	test("a save that asks for the controller's own copy of a controller that can't make one detaches as usual", async () => {
		const w = worktree();

		const outcome = await withQuiescedImage(
			w.controller,
			w.context,
			{ ...release, strictCheckpoint: true },
			async () => 1,
		);

		assert.equal(outcome.value, 1);
		assert.deepEqual(w.steps, ["detach"]);
	});

	test("a controller's own copy is the one it checks and diffs", async () => {
		const w = worktree();
		const clonePath = join(w.context.imagePath, "..", "clone.img");
		writeFileSync(clonePath, "clone");
		const checked: unknown[] = [];
		w.controller.checkpoint = async () => ({ clonePath });
		w.controller.checkImage = async ({ path }) => {
			checked.push(path);
		};

		const outcome = await withQuiescedImage(
			w.controller,
			w.context,
			{ ...release, strictCheckpoint: true },
			async (target) => target.path,
		);

		assert.equal(outcome.value, clonePath);
		assert.deepEqual(checked, [clonePath]);
	});

	test.skipIf(process.platform === "win32")(
		"a mount helper's descriptor that a caller's controller without release hands over is closed once the diff is done",
		async () => {
			const w = worktree();
			const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-quiesce-helper-fd-")));
			tempDirs.push(root);
			const folders = { imageDir: join(root, "images"), slotDir: join(root, "slots") };
			mkdirSync(folders.imageDir);
			mkdirSync(folders.slotDir);
			writeFileSync(join(folders.imageDir, "a.img"), Buffer.alloc(4096, 7));
			const helper = await startStandInMountHelper({
				root,
				images: folders.imageDir,
				slots: folders.slotDir,
				makeSlots: false,
				onCleanup: (cleanup) => {
					cleanups.push(cleanup);
				},
			});
			w.controller.checkpoint = () =>
				checkpointMountHelperImage(helper.path, folders, join(folders.imageDir, "a.img"));

			const outcome = await withQuiescedImage(
				w.controller,
				w.context,
				{ ...release, strictCheckpoint: true },
				async (target) => {
					assert.equal(fstatSync(target.fd!).size, 4096, "the diff reads the helper's clone");
					return target.fd!;
				},
			);

			assert.throws(() => fstatSync(outcome.value), { code: "EBADF" });
			assert.deepEqual(helper.ops, ["checkpoint"]);
		},
	);
});

describe.skipIf(process.platform === "win32")("running a command for a snapshot", () => {
	test("gives it no input, so a command that reads its input ends at once", { timeout: 10_000 }, async () => {
		assert.deepEqual(await runCommandAsync("sh", ["-c", "cat; echo done"]), {
			stdout: "done\n",
			stderr: "",
			exitCode: 0,
		});
	});

	test("hands it the descriptors it is given as fd 3 on", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-run-command-"));
		tempDirs.push(dir);
		writeFileSync(join(dir, "file"), "through fd 3");
		const fd = openSync(join(dir, "file"), "r");
		try {
			assert.equal(
				(await runCommandAsync("sh", ["-c", "cat /dev/fd/3"], { inheritFds: [fd] })).stdout,
				"through fd 3",
			);
		} finally {
			closeSync(fd);
		}
	});

	test("leaves no listener on the signal it was given, whether the command ran or couldn't start", async () => {
		const stop = new AbortController();
		await runCommandAsync("sh", ["-c", "exit 0"], { signal: stop.signal });
		assert.equal(getEventListeners(stop.signal, "abort").length, 0);
		await runCommandAsync("atomic-test-no-such-command", [], { signal: stop.signal }).catch(() => {});
		assert.equal(getEventListeners(stop.signal, "abort").length, 0);
	});
});

describe.skipIf(process.platform !== "linux")("copying an image where no quick copy is possible", () => {
	const savedPath = process.env.PATH;
	afterEach(() => {
		process.env.PATH = savedPath;
	});

	test("copies it byte by byte, keeping its holes, when cp fails after starting the copy, and closes the copy", async (context) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-clone-fallback-")));
		tempDirs.push(dir);
		// Where the temporary folder makes quick copies, the copy never gets to cp.
		if ((await probeQuickImageCopy(dir)).supported) context.skip();
		// A cp that leaves a part of the copy behind and fails, as one stopped by a full disk does.
		const bin = join(dir, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "cp"), '#!/bin/sh\nfor last; do :; done\nprintf partial > "$last"\nexit 1\n', {
			mode: 0o755,
		});
		process.env.PATH = `${bin}:${savedPath}`;
		const source = join(dir, "image.img");
		const size = 3 * 1024 * 1024;
		writeFileSync(source, "");
		truncateSync(source, size);
		const fd = openSync(source, "r+");
		try {
			writeSync(fd, Buffer.from("middle"), 0, 6, 1024 * 1024 + 17);
		} finally {
			closeSync(fd);
		}
		const copy = join(dir, "copy.img");

		assert.deepEqual(await cloneImageReflinkOrCopy(source, copy), { usedReflink: false });

		assert.deepEqual(readFileSync(copy), readFileSync(source));
		assert.ok(statSync(copy).blocks * 512 < size, "the holes stay holes");
		const open = readdirSync("/proc/self/fd").flatMap((entry) => {
			try {
				return readlinkSync(join("/proc/self/fd", entry)) === copy ? [entry] : [];
			} catch {
				return [];
			}
		});
		assert.deepEqual(open, []);
	});

	test("a file whose writes can't be flushed is reported, not taken as flushed", async () => {
		await assert.rejects(fdatasyncFile("/dev/null"), (error: unknown) => error instanceof SnapshotError);
	});
});
