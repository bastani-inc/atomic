import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
	attachImageReadOnly,
	type BackingFileStatStamp,
	builtInWorktreeMountState,
	readBackingFileStamp,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import {
	createDefaultMountController,
	isSnapshotError,
	quoteShellWord,
	withQuiescedImage,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { type FakeCommands, type FakeReply, installFakeCommands } from "../helpers/fake-commands.ts";

/**
 * The waits of the controller, which these tests record instead of sitting through: `hang` makes a wait last until
 * it is stopped, and `onWait` runs as each wait starts.
 */
const waits = vi.hoisted(() => ({
	delays: [] as number[],
	hang: false,
	onWait: undefined as (() => void) | undefined,
}));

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

const BUSY = "hdiutil: couldn't unmount disk4 - Resource busy";

/** Folders whose listing fails with an error code, as the root of a volume whose disk image stopped responding. */
const unreadableFolders = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		opendir: (async (...args: Parameters<typeof actual.opendir>) => {
			const code = unreadableFolders.get(String(args[0]));
			if (code !== undefined) {
				throw Object.assign(new Error(`${code}: simulated failure, opendir '${String(args[0])}'`), { code });
			}
			return actual.opendir(...args);
		}) as typeof actual.opendir,
	};
});

/** The fake hdiutil, lsof and mount are shell scripts, which Windows can't run as commands. */
function posixDescribe(title: string, body: () => void): void {
	if (process.platform === "win32")
		describe.skip(`${title} (skipped on Windows: the fake commands are shell scripts)`, body);
	else describe(title, body);
}

let fakes: FakeCommands;
const tempDirs: string[] = [];

beforeEach(() => {
	waits.delays = [];
	waits.hang = false;
	waits.onWait = undefined;
	unreadableFolders.clear();
	if (process.platform !== "win32") fakes = installFakeCommands(["hdiutil", "lsof", "mount"]);
});

afterEach(() => {
	if (process.platform !== "win32") fakes.dispose();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-macos-controller-")));
	tempDirs.push(dir);
	return dir;
}

function context(dir: string) {
	return {
		imagePath: join(dir, "images", "wt.sparseimage"),
		mountPoint: join(dir, "wt"),
		format: "apfs-sparseimage" as const,
	};
}

/** `lsof -F pc` output for these processes. */
function lsofListing(processes: readonly (readonly [number, string])[]): string {
	return processes.map(([pid, name]) => `p${pid}\nc${name}\n`).join("");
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

function stopped(): AbortSignal {
	const stop = new AbortController();
	stop.abort();
	return stop.signal;
}

function advice(mountPoint: string): string {
	return `Close shells or editors inside the worktree or run \`atomic snapshots save --worktree ${quoteShellWord(mountPoint)}\` from outside the worktree and retry; to detach anyway, run \`atomic snapshots save --force\` (those programs then lose their open files).`;
}

posixDescribe("creating a worktree image with the built-in macOS controller", () => {
	test("asks hdiutil again while macOS reports the new disk busy, after 1 s and then 2 s", async () => {
		const dir = makeTempDir();
		const { imagePath } = context(dir);
		fakes.queue("hdiutil", [
			{ code: 1, stderr: "hdiutil: create failed - Resource busy\n" },
			{ code: 1, stdout: "hdiutil: create failed - resource busy\n" },
			{ code: 0 },
		]);

		await createDefaultMountController("darwin").createImage!({
			imagePath,
			sizeBytes: 4096,
			format: "apfs-sparseimage",
		});

		assert.equal(fakes.callsTo("hdiutil").length, 3);
		assert.deepEqual(waits.delays, [1000, 2000]);
	});

	test("reports what hdiutil said after three busy tries", async () => {
		const dir = makeTempDir();
		const { imagePath } = context(dir);
		fakes.respond("hdiutil", { code: 1, stderr: "hdiutil: create failed - Resource busy\n" });

		const error = await rejection(
			createDefaultMountController("darwin").createImage!({
				imagePath,
				sizeBytes: 4096,
				format: "apfs-sparseimage",
			}),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.equal(error.retryable, false);
		assert.equal(error.message, `hdiutil create failed for "${imagePath}": hdiutil: create failed - Resource busy`);
		assert.equal(fakes.callsTo("hdiutil").length, 3);
		assert.deepEqual(waits.delays, [1000, 2000]);
	});

	test("reports any other failure at once", async () => {
		const dir = makeTempDir();
		const { imagePath } = context(dir);
		fakes.respond("hdiutil", { code: 1, stderr: "hdiutil: create failed - No space left on device\n" });

		await rejection(
			createDefaultMountController("darwin").createImage!({
				imagePath,
				sizeBytes: 4096,
				format: "apfs-sparseimage",
			}),
		);

		assert.equal(fakes.callsTo("hdiutil").length, 1);
		assert.deepEqual(waits.delays, []);
	});

	test("doesn't create the image again after hdiutil made it, whatever it printed", async () => {
		const dir = makeTempDir();
		fakes.respond("hdiutil", { code: 0, stderr: "hdiutil: create: Resource busy, retrying\n" });

		await createDefaultMountController("darwin").createImage!({
			imagePath: context(dir).imagePath,
			sizeBytes: 4096,
			format: "apfs-sparseimage",
		});

		assert.equal(fakes.callsTo("hdiutil").length, 1);
		assert.deepEqual(waits.delays, []);
	});

	test("reports what hdiutil printed on standard output when it wrote no error", async () => {
		const dir = makeTempDir();
		const { imagePath } = context(dir);
		fakes.respond("hdiutil", { code: 1, stdout: "  hdiutil: create failed - No space left on device  \n" });

		const error = await rejection(
			createDefaultMountController("darwin").createImage!({
				imagePath,
				sizeBytes: 4096,
				format: "apfs-sparseimage",
			}),
		);

		assert.equal(
			error.message,
			`hdiutil create failed for "${imagePath}": hdiutil: create failed - No space left on device`,
		);
	});

	test("refuses an image format macOS can't make, before running anything", async () => {
		const dir = makeTempDir();

		const error = await rejection(
			createDefaultMountController("darwin").createImage!({
				imagePath: join(dir, "wt.vhdx"),
				sizeBytes: 4096,
				format: "vhdx-ntfs",
			}),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "os-mismatch");
		assert.equal(error.retryable, false);
		assert.equal(error.message, `macOS cannot create image format "vhdx-ntfs" (expected "apfs-sparseimage").`);
		assert.deepEqual(fakes.calls(), []);
	});

	test("a stopped create runs nothing", async () => {
		const dir = makeTempDir();

		await assert.rejects(
			createDefaultMountController("darwin").createImage!({
				imagePath: context(dir).imagePath,
				sizeBytes: 4096,
				format: "apfs-sparseimage",
				signal: stopped(),
			}),
		);

		assert.deepEqual(fakes.calls(), []);
	});

	test("stops waiting for a busy disk as soon as it is stopped", { timeout: 10_000 }, async () => {
		const dir = makeTempDir();
		const stop = new AbortController();
		waits.hang = true;
		waits.onWait = () => stop.abort();
		fakes.respond("hdiutil", { code: 1, stderr: "hdiutil: create failed - Resource busy\n" });

		await assert.rejects(
			createDefaultMountController("darwin").createImage!({
				imagePath: context(dir).imagePath,
				sizeBytes: 4096,
				format: "apfs-sparseimage",
				signal: stop.signal,
			}),
		);

		assert.equal(fakes.callsTo("hdiutil").length, 1);
	});
});

posixDescribe("mounting a worktree image with the built-in macOS controller", () => {
	test("a stopped mount attaches nothing", async () => {
		const dir = makeTempDir();

		await assert.rejects(createDefaultMountController("darwin").mount({ ...context(dir), signal: stopped() }));

		assert.deepEqual(fakes.calls(), []);
	});

	test("reads a failed attach from standard output when standard error holds nothing but a newline", async () => {
		const dir = makeTempDir();
		const { imagePath, mountPoint } = context(dir);
		const controller = createDefaultMountController("darwin");
		fakes.respond("hdiutil", { code: 1, stderr: "\n", stdout: "hdiutil: attach failed - Permission denied\n" });
		const denied = await rejection(controller.mount(context(dir)));
		assert.ok(isSnapshotError(denied));
		assert.equal(denied.code, "privileges");
		assert.ok(
			denied.message.startsWith(`macOS refused to mount the worktree image at "${mountPoint}" (Permission denied).`),
		);

		fakes.respond("hdiutil", { code: 1, stdout: "  hdiutil: attach failed - image not recognized  \n" });
		const failed = await rejection(controller.mount(context(dir)));
		assert.equal(
			failed.message,
			`hdiutil attach failed for "${imagePath}": hdiutil: attach failed - image not recognized`,
		);
	});

	test("adds the volume's own folders to a Git exclude that ends with a newline without a blank line", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		mkdirSync(join(mountPoint, ".git", "info"), { recursive: true });
		writeFileSync(join(mountPoint, ".git", "info", "exclude"), "# local\n");

		await createDefaultMountController("darwin").mount(context(dir));

		assert.equal(
			readFileSync(join(mountPoint, ".git", "info", "exclude"), "utf8"),
			"# local\n/.fseventsd/\n/.Spotlight-V100/\n/.Trashes/\n/.TemporaryItems/\n",
		);
	});

	test("turns off file event logging in a volume whose .fseventsd folder exists, keeping a no_log it finds", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		mkdirSync(join(mountPoint, ".git", "info"), { recursive: true });
		writeFileSync(join(mountPoint, ".git", "info", "exclude"), "");
		mkdirSync(join(mountPoint, ".fseventsd"));
		const controller = createDefaultMountController("darwin");

		await controller.mount(context(dir));
		assert.equal(readFileSync(join(mountPoint, ".fseventsd", "no_log"), "utf8"), "");

		writeFileSync(join(mountPoint, ".fseventsd", "no_log"), "kept");
		await controller.mount(context(dir));
		assert.equal(readFileSync(join(mountPoint, ".fseventsd", "no_log"), "utf8"), "kept");
	});
});

posixDescribe("detaching a worktree image with the built-in macOS controller", () => {
	/** Replies for the detach runs, after an empty answer to the `hdiutil info` a detach no save checked runs first. */
	function queueDetaches(replies: readonly FakeReply[]): void {
		fakes.queue("hdiutil", [{ code: 0 }, ...replies]);
	}

	/** The hdiutil runs that detach, without the `hdiutil info` that looks at the folder first. */
	function detachRuns(): string[][] {
		return fakes.callsTo("hdiutil").filter(([op]) => op !== "info");
	}

	test("a stop while a detach no save checked looks at the folder ends the look, and no detach starts", {
		timeout: 20_000,
	}, async () => {
		const dir = makeTempDir();
		const stop = new AbortController();
		fakes.queue("hdiutil", [{ sleepSeconds: 30 }]);
		const unmounting = rejection(
			createDefaultMountController("darwin").unmount({ ...context(dir), signal: stop.signal }),
		);
		// The fake records a run before it starts to wait.
		await vi.waitFor(() => assert.deepEqual(fakes.callsTo("hdiutil"), [["info"]]), { timeout: 10_000, interval: 20 });
		const stoppedAt = performance.now();
		stop.abort(new Error("stopped by the test"));

		assert.equal((await unmounting).message, "stopped by the test");
		assert.ok(performance.now() - stoppedAt < 10_000);
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"]]);
		assert.deepEqual(fakes.callsTo("mount"), []);
	});

	test("a stopped detach runs nothing", async () => {
		const dir = makeTempDir();

		await assert.rejects(createDefaultMountController("darwin").unmount({ ...context(dir), signal: stopped() }));

		assert.deepEqual(fakes.calls(), []);
	});

	test("with force, detaches a busy worktree at once and reports who used it", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		queueDetaches([{ code: 16, stderr: BUSY }, { code: 0 }]);
		fakes.respond("lsof", {
			stdout: lsofListing([
				[101, "zsh"],
				[202, "vim"],
			]),
		});

		const outcome = await createDefaultMountController("darwin").unmount({ ...context(dir), force: true });

		assert.deepEqual(outcome, { forcedWhileInUse: ["zsh (pid 101)", "vim (pid 202)"] });
		assert.deepEqual(detachRuns(), [
			["detach", mountPoint],
			["detach", "-force", mountPoint],
		]);
		assert.deepEqual(waits.delays, []);
	});

	test("with force, reports nothing forced when no program is named", async () => {
		const dir = makeTempDir();
		queueDetaches([{ code: 16, stderr: BUSY }, { code: 0 }]);
		fakes.respond("lsof", { code: 1 });

		assert.equal(await createDefaultMountController("darwin").unmount({ ...context(dir), force: true }), undefined);
	});

	test("with force, a detach that still fails busy is reported after one try", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"]]) });

		const error = await rejection(createDefaultMountController("darwin").unmount({ ...context(dir), force: true }));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 1 times over 0 seconds). Open processes: zsh (pid 101). ${advice(mountPoint)} (${BUSY})`,
		);
	});

	test("with force, a forced detach that fails otherwise is reported with what hdiutil said", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		queueDetaches([
			{ code: 16, stderr: BUSY },
			{ code: 1, stderr: "hdiutil: detach failed - unexpected" },
		]);

		const error = await rejection(createDefaultMountController("darwin").unmount({ ...context(dir), force: true }));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.equal(error.message, `hdiutil detach failed for "${mountPoint}": hdiutil: detach failed - unexpected`);
	});

	test("keeps waiting while only Git holds the worktree, and detaches once it lets go", async () => {
		const dir = makeTempDir();
		queueDetaches([
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 0 },
		]);
		fakes.respond("lsof", {
			stdout: lsofListing([
				[300, "git"],
				[301, "git-remote-https"],
			]),
		});

		assert.equal(await createDefaultMountController("darwin").unmount(context(dir)), undefined);

		assert.equal(detachRuns().length, 6);
		assert.deepEqual(waits.delays, [1000, 2000, 4000, 2000, 2000]);
	});

	test("detaches when this process's working folder can't be read, as when a folder above it can't be entered", async () => {
		const dir = makeTempDir();
		fakes.respond("hdiutil", { code: 0 });
		// On macOS, process.cwd() fails this way when a folder above the working folder isn't searchable.
		const cwd = vi.spyOn(process, "cwd").mockImplementation(() => {
			throw Object.assign(new Error("EACCES: permission denied, uv_cwd"), { code: "EACCES", syscall: "uv_cwd" });
		});
		try {
			assert.equal(await createDefaultMountController("darwin").unmount(context(dir)), undefined);
		} finally {
			cwd.mockRestore();
		}
		assert.ok(detachRuns().some(([op]) => op === "detach"));
	});

	test("gives up on Git after two minutes and says how long it waited", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.respond("lsof", { stdout: lsofListing([[300, "git-lfs"]]) });

		const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		assert.equal(error.retryable, true);
		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because Git is still running in it (git-lfs (pid 300)), often its automatic maintenance after a commit; Atomic waited 127 seconds. Wait for it to finish, then save again. (${BUSY})`,
		);
		assert.equal(waits.delays.filter((ms) => ms === 2000).length, 61);
		assert.equal(detachRuns().length, 64);
	});

	for (const [name, holder] of [
		["a program whose name ends in git", "legit"],
		["a program that only starts with git", "gitk"],
		["a program that names itself after a git process", "git (pid 1) copy"],
	] as const) {
		test(`doesn't wait for ${name}`, async () => {
			const dir = makeTempDir();
			const { mountPoint } = context(dir);
			fakes.respond("hdiutil", { code: 16, stderr: BUSY });
			fakes.respond("lsof", { stdout: lsofListing([[400, holder]]) });

			const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

			assert.deepEqual(waits.delays, [1000, 2000, 4000]);
			assert.equal(
				error.message,
				`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 4 times over 7 seconds). Open processes: ${holder} (pid 400). ${advice(mountPoint)} (${BUSY})`,
			);
		});
	}

	test("doesn't wait for Git when lsof names no program", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		// What an lsof that fails prints isn't trusted to name the programs.
		fakes.respond("lsof", { code: 1, stdout: lsofListing([[300, "git"]]) });

		const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

		assert.deepEqual(waits.delays, [1000, 2000, 4000]);
		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 4 times over 7 seconds). ${advice(mountPoint)} (${BUSY})`,
		);
	});

	test("reports busy without crashing when lsof can't be started", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		writeFileSync(join(fakes.dir, "lsof"), "#!/nonexistent/atomic-test-interp\n");
		chmodSync(join(fakes.dir, "lsof"), 0o755);

		const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

		assert.equal(error.code, "busy");
		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 4 times over 7 seconds). ${advice(mountPoint)} (${BUSY})`,
		);
	});

	test("with force, forces the detach only once, even when only the processes the caller lets go hold it", async () => {
		const dir = makeTempDir();
		queueDetaches([{ code: 16, stderr: BUSY }, { code: 16, stderr: BUSY }, { code: 0 }]);
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"]]) });

		const error = await rejection(
			createDefaultMountController("darwin").unmount({ ...context(dir), force: true, forceWhenOnlyHeldBy: [101] }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		assert.equal(detachRuns().filter((args) => args.includes("-force")).length, 1);
	});

	test("doesn't wait for Git when another program holds the worktree too", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.respond("lsof", {
			stdout: lsofListing([
				[300, "git"],
				[400, "vim"],
			]),
		});

		const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

		assert.deepEqual(waits.delays, [1000, 2000, 4000]);
		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 4 times over 7 seconds). Open processes: git (pid 300), vim (pid 400). ${advice(mountPoint)} (${BUSY})`,
		);
	});

	test("detaches anyway when only the processes the caller lets go hold it, and names every one of them", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		const shells = Array.from({ length: 8 }, (_, i) => [500 + i, `zsh${i}`] as const);
		queueDetaches([
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 0 },
		]);
		fakes.respond("lsof", { stdout: lsofListing(shells) });

		const outcome = await createDefaultMountController("darwin").unmount({
			...context(dir),
			forceWhenOnlyHeldBy: shells.map(([pid]) => pid),
		});

		assert.deepEqual(outcome, { forcedWhileInUse: shells.map(([pid, name]) => `${name} (pid ${pid})`) });
		assert.deepEqual(detachRuns().at(-1), ["detach", "-force", mountPoint]);
	});

	test("a forced detach that finds the worktree detached already counts as done", async () => {
		const dir = makeTempDir();
		queueDetaches([
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 1, stderr: "hdiutil: detach failed - disk is not mounted" },
		]);
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"]]) });

		const outcome = await createDefaultMountController("darwin").unmount({
			...context(dir),
			forceWhenOnlyHeldBy: [101],
		});

		assert.deepEqual(outcome, { forcedWhileInUse: ["zsh (pid 101)"] });
	});

	test("names at most six of the other programs when not only the ones the caller lets go hold it", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		const others = Array.from({ length: 8 }, (_, i) => [600 + i, `tool${i}`] as const);
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"], ...others]) });

		const error = await rejection(
			createDefaultMountController("darwin").unmount({ ...context(dir), forceWhenOnlyHeldBy: [101] }),
		);

		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 4 times over 7 seconds). Open processes: zsh (pid 101), tool0 (pid 600), tool1 (pid 601), tool2 (pid 602), tool3 (pid 603), tool4 (pid 604). Not Atomic or a shell that started it: tool0 (pid 600), tool1 (pid 601), tool2 (pid 602), tool3 (pid 603), tool4 (pid 604), tool5 (pid 605). ${advice(mountPoint)} (${BUSY})`,
		);
		assert.ok(!detachRuns().some((args) => args.includes("-force")));
	});

	test("reports what the forced detach said when it fails too", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		queueDetaches([
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 16, stderr: BUSY },
			{ code: 1, stderr: "hdiutil: detach failed - unexpected" },
		]);
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"]]) });

		const error = await rejection(
			createDefaultMountController("darwin").unmount({ ...context(dir), forceWhenOnlyHeldBy: [101] }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.equal(error.message, `hdiutil detach failed for "${mountPoint}": hdiutil: detach failed - unexpected`);
	});

	test("doesn't look for holders or force anything when the detach fails for another reason", async () => {
		const dir = makeTempDir();
		fakes.respond("hdiutil", { code: 1, stderr: "hdiutil: detach failed - unexpected" });

		await rejection(createDefaultMountController("darwin").unmount({ ...context(dir), forceWhenOnlyHeldBy: [101] }));

		assert.deepEqual(fakes.callsTo("lsof"), []);
		assert.equal(detachRuns().length, 1);
	});

	test("refuses without forcing when nobody the caller lets go is listed", async () => {
		const dir = makeTempDir();
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"]]) });

		const error = await rejection(
			createDefaultMountController("darwin").unmount({ ...context(dir), forceWhenOnlyHeldBy: [] }),
		);

		assert.ok(!error.message.includes("Not Atomic"), error.message);
		assert.ok(!detachRuns().some((args) => args.includes("-force")));
	});

	test("stops waiting for a busy worktree as soon as it is stopped", { timeout: 10_000 }, async () => {
		const dir = makeTempDir();
		const stop = new AbortController();
		waits.hang = true;
		waits.onWait = () => stop.abort();
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });

		await assert.rejects(createDefaultMountController("darwin").unmount({ ...context(dir), signal: stop.signal }));

		assert.equal(detachRuns().length, 1);
	});

	test("stops waiting for Git as soon as it is stopped", { timeout: 10_000 }, async () => {
		const dir = makeTempDir();
		const stop = new AbortController();
		waits.onWait = () => {
			if (waits.delays.length === 4) {
				waits.hang = true;
				stop.abort();
			}
		};
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.respond("lsof", { stdout: lsofListing([[300, "git"]]) });

		await assert.rejects(createDefaultMountController("darwin").unmount({ ...context(dir), signal: stop.signal }));

		assert.equal(detachRuns().length, 4);
	});

	test("restores the process working directory and clears saved escape state when detach is stopped while waiting", {
		timeout: 10_000,
	}, async () => {
		const dir = makeTempDir();
		const ctx = context(dir);
		mkdirSync(ctx.mountPoint, { recursive: true });
		const origCwd = process.cwd();
		const stop = new AbortController();
		waits.hang = true;
		waits.onWait = () => stop.abort();
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });

		const controller = createDefaultMountController("darwin");
		process.chdir(ctx.mountPoint);
		try {
			await assert.rejects(controller.unmount({ ...ctx, signal: stop.signal }));
			assert.equal(realpathSync(process.cwd()), realpathSync(ctx.mountPoint));

			process.chdir(origCwd);
			fakes.respond("hdiutil", { code: 0 });
			await controller.mount(ctx);
			assert.equal(realpathSync(process.cwd()), realpathSync(origCwd));
		} finally {
			process.chdir(origCwd);
		}
	});

	test("leaves the process working directory untouched when detach is already stopped", async () => {
		const dir = makeTempDir();
		const ctx = context(dir);
		mkdirSync(ctx.mountPoint, { recursive: true });
		const origCwd = process.cwd();

		process.chdir(ctx.mountPoint);
		try {
			await assert.rejects(createDefaultMountController("darwin").unmount({ ...ctx, signal: stopped() }));
			assert.equal(realpathSync(process.cwd()), realpathSync(ctx.mountPoint));
			assert.deepEqual(fakes.calls(), []);
		} finally {
			process.chdir(origCwd);
		}
	});

	test("checks open processes while still outside the worktree and restores cwd when forced detach stays busy", async () => {
		const dir = makeTempDir();
		const ctx = context(dir);
		mkdirSync(ctx.mountPoint, { recursive: true });
		const origCwd = process.cwd();
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"]]) });

		process.chdir(ctx.mountPoint);
		try {
			await rejection(createDefaultMountController("darwin").unmount({ ...ctx, force: true }));
			assert.equal(realpathSync(process.cwd()), realpathSync(ctx.mountPoint));
			const lsofFolders = fakes.foldersOf("lsof");
			assert.ok(lsofFolders.length >= 1);
			for (const folder of lsofFolders) {
				assert.notEqual(realpathSync(folder), realpathSync(ctx.mountPoint));
			}
		} finally {
			process.chdir(origCwd);
		}
	});

	/** hdiutil's busy answer on standard output, with only a newline on standard error. */
	const BUSY_ON_STDOUT = { code: 16, stderr: "\n", stdout: `${BUSY}\n` } as const;

	test("reads a busy detach from standard output when standard error holds only a newline", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", BUSY_ON_STDOUT);
		fakes.respond("lsof", { code: 1 });

		const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

		assert.deepEqual(waits.delays, [1000, 2000, 4000]);
		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 4 times over 7 seconds). ${advice(mountPoint)} (${BUSY})`,
		);
	});

	test("waits for Git, and forces past the caller's own shells, when only standard output says busy", async () => {
		const dir = makeTempDir();
		queueDetaches([...Array.from({ length: 5 }, () => BUSY_ON_STDOUT), { code: 0 }]);
		fakes.respond("lsof", { stdout: lsofListing([[300, "git"]]) });
		assert.equal(await createDefaultMountController("darwin").unmount(context(dir)), undefined);
		assert.deepEqual(waits.delays, [1000, 2000, 4000, 2000, 2000]);

		queueDetaches([...Array.from({ length: 4 }, () => BUSY_ON_STDOUT), { code: 0 }]);
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"]]) });
		assert.deepEqual(
			await createDefaultMountController("darwin").unmount({ ...context(dir), forceWhenOnlyHeldBy: [101] }),
			{ forcedWhileInUse: ["zsh (pid 101)"] },
		);
	});

	test("reports what hdiutil printed on standard output when a detach fails for another reason", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", { code: 1, stdout: "  hdiutil: detach failed - unexpected  \n" });

		const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

		assert.equal(error.message, `hdiutil detach failed for "${mountPoint}": hdiutil: detach failed - unexpected`);
	});

	test("counts the tries made while waiting for Git when another program then holds the worktree too", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.queue("lsof", [{ stdout: lsofListing([[300, "git"]]) }]);
		fakes.respond("lsof", {
			stdout: lsofListing([
				[300, "git"],
				[400, "vim"],
			]),
		});

		const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 5 times over 7 seconds). Open processes: git (pid 300), vim (pid 400). ${advice(mountPoint)} (${BUSY})`,
		);
	});

	test("names every Git process still in the worktree when it gives up on Git", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		fakes.respond("hdiutil", { code: 16, stderr: BUSY });
		fakes.respond("lsof", {
			stdout: lsofListing([
				[300, "git"],
				[301, "git-lfs"],
			]),
		});

		const error = await rejection(createDefaultMountController("darwin").unmount(context(dir)));

		assert.equal(
			error.message,
			`Cannot detach macOS worktree image at "${mountPoint}" because Git is still running in it (git (pid 300), git-lfs (pid 301)), often its automatic maintenance after a commit; Atomic waited 127 seconds. Wait for it to finish, then save again. (${BUSY})`,
		);
	});

	for (const [what, replies, options, holder, forced] of [
		["a forced detach", [{ code: 16, stderr: BUSY }], { force: true }, "zsh", true],
		[
			"a detach while waiting for Git",
			Array.from({ length: 4 }, () => ({ code: 16, stderr: BUSY })),
			{},
			"git",
			false,
		],
		[
			"the detach that forces past the caller's own shells",
			Array.from({ length: 4 }, () => ({ code: 16, stderr: BUSY })),
			{ forceWhenOnlyHeldBy: [300] },
			"zsh",
			true,
		],
	] as const) {
		test(`stops ${what} as soon as it is stopped`, { timeout: 20_000 }, async () => {
			const dir = makeTempDir();
			const stop = new AbortController();
			queueDetaches([...replies, { sleepSeconds: 30 }]);
			fakes.respond("lsof", { stdout: lsofListing([[300, holder]]) });
			const unmounting = rejection(
				createDefaultMountController("darwin").unmount({ ...context(dir), ...options, signal: stop.signal }),
			);
			// The fake records a run before it starts to wait.
			await vi.waitFor(
				() => {
					const calls = detachRuns();
					assert.equal(calls.length, replies.length + 1);
					assert.equal(calls.at(-1)!.includes("-force"), forced);
				},
				{ timeout: 10_000, interval: 20 },
			);
			const stoppedAt = performance.now();
			stop.abort(new Error("stopped by the test"));

			assert.equal((await unmounting).message, "stopped by the test");
			assert.ok(performance.now() - stoppedAt < 10_000);
		});
	}
});

posixDescribe("the working folder of Atomic around a macOS detach", () => {
	const started = process.cwd();
	afterEach(() => {
		process.chdir(started);
	});

	test.skipIf(process.getuid?.() === 0)(
		"leaves a worktree whose parent folder it can't enter for the temporary folder, and goes back in on the next mount; on macOS, where it can't read its working folder then, detaches where it is",
		async () => {
			const dir = makeTempDir();
			const parent = join(dir, "locked");
			const mountPoint = join(parent, "wt");
			mkdirSync(mountPoint, { recursive: true });
			process.chdir(mountPoint);
			chmodSync(parent, 0o600);
			const controller = createDefaultMountController("darwin");
			try {
				await controller.unmount({ ...context(dir), mountPoint });
				if (process.platform === "darwin") {
					// process.cwd() fails with EACCES (uv_cwd) there: the detach went ahead without moving.
					assert.throws(() => process.cwd(), { code: "EACCES" });
				} else {
					assert.equal(process.cwd(), realpathSync(tmpdir()));
				}
			} finally {
				chmodSync(parent, 0o700);
			}

			await controller.mount({ ...context(dir), mountPoint });

			assert.equal(process.cwd(), mountPoint);
		},
	);

	test("goes back into the worktree on the next mount even after a later detach failed", async () => {
		const dir = makeTempDir();
		const { mountPoint } = context(dir);
		mkdirSync(mountPoint);
		process.chdir(mountPoint);
		const controller = createDefaultMountController("darwin");
		await controller.unmount(context(dir));
		assert.equal(process.cwd(), dir);

		fakes.respond("hdiutil", { code: 1, stderr: "hdiutil: detach failed - unexpected\n" });
		await rejection(controller.unmount(context(dir)));
		assert.equal(process.cwd(), dir);

		fakes.respond("hdiutil", { code: 0 });
		await controller.mount(context(dir));
		assert.equal(process.cwd(), mountPoint);
	});
});

posixDescribe("what the built-in macOS controller says is mounted", () => {
	/** `hdiutil info` as macOS prints it: a header, then one block per attached image. */
	function hdiutilInfo(
		images: readonly { readonly path: string; readonly mountPoint?: string; readonly processId?: number }[],
	): string {
		const header = "framework       : 671.100.4\ndriver          : 671.100.4\n";
		const blocks = images.map(
			({ path, mountPoint, processId }, i) =>
				"================================================\n" +
				`image-path      : ${path}\n` +
				`image-alias     : ${path}\n` +
				"shadow-path     : <none>\n" +
				"image-type      : sparse disk image\n" +
				"writeable       : TRUE\n" +
				(processId !== undefined ? `process ID      : ${processId}\nframework name  : DiskImages\n` : "") +
				`/dev/disk${4 + 2 * i}\tGUID_partition_scheme\t\n` +
				`/dev/disk${4 + 2 * i}s1\tApple_APFS\t\n` +
				`/dev/disk${5 + 2 * i}\tEF57347C-0000-11AA-AA11-0030654\t\n` +
				`/dev/disk${5 + 2 * i}s1\t41504653-0000-11AA-AA11-0030654\t${mountPoint ?? ""}\n`,
		);
		return header + blocks.join("");
	}

	test("names the image hdiutil lists at the folder", async () => {
		const dir = makeTempDir();
		const images = ["a", "b"].map((name) => {
			const path = join(dir, `${name}.sparseimage`);
			writeFileSync(path, "");
			return path;
		});
		const folder = join(dir, "wt-b");
		mkdirSync(folder);
		fakes.respond("hdiutil", {
			stdout: hdiutilInfo([{ path: images[0]! }, { path: images[1]!, mountPoint: folder }]),
		});
		const controller = createDefaultMountController("darwin");

		assert.equal(await controller.mountedImagePath!(folder), images[1]);
		assert.equal(await controller.mountedImagePath!(`${folder}/../wt-b`), images[1]);
		assert.equal(await controller.isMounted!(folder), true);
	});

	test("doesn't name an image for a folder whose path only starts like its mount point", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		writeFileSync(image, "");
		const folder = join(dir, "wt");
		mkdirSync(folder);
		fakes.respond("hdiutil", { stdout: hdiutilInfo([{ path: image, mountPoint: `${folder}-other` }]) });
		fakes.respond("mount", { stdout: "/dev/disk1s1 on / (apfs, local)\n" });

		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), undefined);
	});

	test("finds a mounted volume in the mount table when hdiutil lists no image there", async () => {
		const dir = makeTempDir();
		const folder = join(dir, "wt");
		mkdirSync(folder);
		fakes.respond("hdiutil", { stdout: hdiutilInfo([]) });
		fakes.respond("mount", {
			stdout: `map auto_home on /System/Volumes/Data/home\n/dev/disk1s1 on / (apfs, local)\n/dev/disk9s1 on ${folder} (apfs, local, nodev, nosuid)\n`,
		});

		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), "/dev/disk9s1");
	});

	test("reads a mount table line only from its start, so a line holding a carriage return names no device", async () => {
		const dir = makeTempDir();
		const folder = join(dir, "wt");
		mkdirSync(folder);
		fakes.respond("hdiutil", { stdout: hdiutilInfo([]) });
		fakes.respond("mount", { stdout: `/dev/\rdisk9s1 on ${folder} (apfs, local)\n` });

		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), undefined);
	});

	test("trusts the mount table, not the listing, of an hdiutil info that failed", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		writeFileSync(image, "");
		const folder = join(dir, "wt");
		mkdirSync(folder);
		fakes.respond("hdiutil", { code: 1, stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) });
		fakes.respond("mount", { stdout: `/dev/disk9s1 on ${folder} (apfs, local)\n` });

		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), "/dev/disk9s1");
	});

	test("an image's block ends where the next begins", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		writeFileSync(image, "");
		const folder = join(dir, "wt");
		mkdirSync(folder);
		fakes.respond("hdiutil", {
			stdout: `${hdiutilInfo([{ path: image }])}================================================\n/dev/disk8s1\t41504653-0000-11AA-AA11-0030654\t${folder}\n`,
		});
		fakes.respond("mount", { stdout: `/dev/disk8s1 on ${folder} (apfs, local)\n` });

		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), "/dev/disk8s1");
	});

	test("reads an image path only from the image-path line itself", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		writeFileSync(image, "");
		const folder = join(dir, "wt");
		mkdirSync(folder);
		const info = hdiutilInfo([{ path: image, mountPoint: folder }]).replace(
			`image-alias     : ${image}\n`,
			`image-alias     : ${image}\nimage-path-shadow : ${join(dir, "shadow")}\nimage-path      :\n`,
		);
		fakes.respond("hdiutil", { stdout: info });

		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), image);
	});

	test("finds nothing when neither hdiutil nor the mount table lists the folder", async () => {
		const dir = makeTempDir();
		fakes.respond("hdiutil", { stdout: hdiutilInfo([]) });
		fakes.respond("mount", { code: 1, stdout: `/dev/disk9s1 on ${dir} (apfs)\n` });

		const controller = createDefaultMountController("darwin");
		assert.equal(await controller.mountedImagePath!(dir), undefined);
		assert.equal(await controller.isMounted!(dir), false);
	});

	/** A worktree image, another image, and the folder the worktree is mounted at. */
	function worktree() {
		const dir = makeTempDir();
		// The images sit one folder below the private temporary folder, so the folder above the worktree's state folder
		// (its record is written beside its image) is this account's, never a shared /tmp.
		const images = join(dir, "images");
		mkdirSync(images, { mode: 0o700 });
		const image = join(images, "wt.sparseimage");
		const other = join(images, "other.sparseimage");
		writeFileSync(image, "");
		writeFileSync(other, "");
		const folder = join(dir, "wt");
		mkdirSync(folder);
		return {
			image,
			other,
			folder,
			ctx: { imagePath: image, mountPoint: folder, format: "apfs-sparseimage" as const },
		};
	}

	test("before a save detaches, passes the worktree's own image or a folder showing nothing, and refuses anything else", async () => {
		const { image, other, folder, ctx } = worktree();
		const controller = createDefaultMountController("darwin");

		fakes.respond("hdiutil", { stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) });
		await controller.verifyMountIdentity!(ctx);

		fakes.respond("hdiutil", { stdout: hdiutilInfo([]) });
		fakes.respond("mount", { stdout: "/dev/disk1s1 on / (apfs, local)\n" });
		await controller.verifyMountIdentity!(ctx);

		fakes.respond("hdiutil", { stdout: hdiutilInfo([{ path: other, mountPoint: folder }]) });
		const mismatch = await rejection(controller.verifyMountIdentity!(ctx));
		assert.ok(isSnapshotError(mismatch));
		assert.equal(mismatch.code, "mount-mismatch");
		assert.equal(
			mismatch.message,
			`The folder "${folder}" shows another volume (${other}), not this worktree's image "${image}". Atomic didn't detach or save anything there. Check that volume for edits made in the folder, detach it (hdiutil detach ${quoteShellWord(folder)}), and try again.`,
		);

		// A mount table that can't be read doesn't show that nothing is mounted.
		fakes.respond("hdiutil", { stdout: hdiutilInfo([]) });
		fakes.respond("mount", { code: 1, stderr: "mount: sysctl failed\n" });
		const unknown = await rejection(controller.verifyMountIdentity!(ctx));
		assert.ok(isSnapshotError(unknown));
		assert.equal(unknown.code, "io");
		assert.equal(unknown.retryable, true);
		assert.equal(
			unknown.message,
			`Atomic couldn't tell what "${folder}" shows (mount: sysctl failed), so it didn't detach or save anything there. Run the command again.`,
		);
		assert.ok(!fakes.callsTo("hdiutil").some(([op]) => op === "detach"));
	});

	test("a save's detach checks before each attempt that the folder still shows the image it checked", async () => {
		const { image, other, folder, ctx } = worktree();
		const controller = createDefaultMountController("darwin");
		const shown = { stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) };
		const another = { stdout: hdiutilInfo([{ path: other, mountPoint: folder }]) };
		const anotherMessage = `The folder "${folder}" showed "${image}" when Atomic checked it before detaching, but shows another volume (${other}) now. Atomic didn't detach it or save anything. Check that volume for edits made in the folder, then run the command again.`;

		// Another volume mounted between the check and the first detach command: nothing is detached.
		fakes.queue("hdiutil", [shown, another]);
		await controller.verifyMountIdentity!(ctx);
		const first = await rejection(controller.unmount(ctx));
		assert.ok(isSnapshotError(first));
		assert.equal(first.code, "mount-mismatch");
		assert.equal(first.message, anotherMessage);
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"], ["info"]]);

		// ... or between a busy attempt and the retry after it.
		fakes.clearCalls();
		fakes.queue("hdiutil", [shown, shown, { code: 16, stderr: BUSY }, another]);
		await controller.verifyMountIdentity!(ctx);
		const retry = await rejection(controller.unmount(ctx));
		assert.ok(isSnapshotError(retry));
		assert.equal(retry.message, anotherMessage);
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"], ["info"], ["detach", folder], ["info"]]);
		assert.deepEqual(waits.delays, [1000]);
	});

	test("a save's detach counts a volume detached meanwhile as done, and refuses to go on when it can't tell", async () => {
		const { image, folder, ctx } = worktree();
		const controller = createDefaultMountController("darwin");
		const detachingBusy = () =>
			fakes.queue("hdiutil", [
				{ stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) },
				{ stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) },
				{ code: 16, stderr: BUSY },
				{ stdout: hdiutilInfo([]) },
			]);

		detachingBusy();
		fakes.respond("mount", { stdout: "/dev/disk1s1 on / (apfs, local)\n" });
		await controller.verifyMountIdentity!(ctx);
		assert.equal(await controller.unmount(ctx), undefined);
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"], ["info"], ["detach", folder], ["info"]]);

		fakes.clearCalls();
		detachingBusy();
		fakes.respond("mount", { code: 1, stderr: "mount: sysctl failed\n" });
		await controller.verifyMountIdentity!(ctx);
		const error = await rejection(controller.unmount(ctx));
		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"], ["info"], ["detach", folder], ["info"]]);
	});

	test("a save that found the folder showing no volume runs no detach, and refuses one mounted there since", async () => {
		const { other, folder, ctx } = worktree();
		const controller = createDefaultMountController("darwin");
		fakes.respond("hdiutil", { stdout: hdiutilInfo([]) });
		fakes.respond("mount", { stdout: "/dev/disk1s1 on / (apfs, local)\n" });

		await controller.verifyMountIdentity!(ctx);
		assert.equal(await controller.unmount(ctx), undefined);
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"], ["info"]]);

		fakes.clearCalls();
		await controller.verifyMountIdentity!(ctx);
		fakes.queue("hdiutil", [{ stdout: hdiutilInfo([{ path: other, mountPoint: folder }]) }]);
		const error = await rejection(controller.unmount(ctx));
		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "mount-mismatch");
		assert.equal(
			error.message,
			`The folder "${folder}" showed no volume when Atomic checked it before detaching, but shows another volume (${other}) now. Atomic didn't detach it or save anything. Check that volume for edits made in the folder, then run the command again.`,
		);
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"], ["info"]]);
	});

	test("a save's forced detach checks the folder again after looking for the programs that use it", async () => {
		const { image, other, folder, ctx } = worktree();
		const controller = createDefaultMountController("darwin");
		fakes.queue("hdiutil", [
			{ stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) },
			{ stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) },
			{ code: 16, stderr: BUSY },
			{ stdout: hdiutilInfo([{ path: other, mountPoint: folder }]) },
		]);
		fakes.respond("lsof", { stdout: lsofListing([[101, "zsh"]]) });

		await controller.verifyMountIdentity!(ctx);
		const error = await rejection(controller.unmount({ ...ctx, force: true }));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "mount-mismatch");
		assert.ok(!fakes.callsTo("hdiutil").some((args) => args.includes("-force")));
	});

	test("a worktree whose disk image fails to read is reported with what detaches it and how to keep working, and nothing is detached", async () => {
		const { image, folder, ctx } = worktree();
		const darwin = createDefaultMountController("darwin");
		const notResponding = (code: string) =>
			`The worktree's disk image isn't responding: macOS lists "${image}" as mounted at "${folder}", but reading its files fails (${code}). ` +
			`Atomic left it as it is. Detach it with \`hdiutil detach -force ${quoteShellWord(folder)}\`, or restart the Mac if that doesn't remove it. ` +
			`Then run \`atomic snapshots restore --into ${quoteShellWord(folder)}\`, which mounts the worktree again with what reached its image. ` +
			"To keep working before then, restore the last save into an empty folder: `atomic snapshots restore --chain CHAIN_ID --into NEW_FOLDER`, where CHAIN_ID is the worktree's chain.";
		fakes.respond("hdiutil", { stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) });

		// EIO and ENXIO are I/O errors from the image; its serving process may still run, so a detach may still work.
		for (const code of ["EIO", "ENXIO"]) {
			unreadableFolders.set(folder, code);
			for (const check of [
				() => darwin.mountedImagePath!(folder),
				() => darwin.isMounted!(folder),
				() => darwin.verifyMountIdentity!(ctx),
			]) {
				const error = await rejection(check());
				assert.ok(isSnapshotError(error), code);
				assert.equal(error.code, "io", code);
				assert.equal(error.retryable, false, code);
				assert.equal(error.message, notResponding(code));
			}
		}

		// A save stops at its first check: it detaches nothing and mounts nothing.
		const calls: string[] = [];
		const controller = {
			async mount() {
				calls.push("mount");
			},
			unmount: darwin.unmount.bind(darwin),
			isMounted: darwin.isMounted!.bind(darwin),
			mountedImagePath: darwin.mountedImagePath!.bind(darwin),
			verifyMountIdentity: darwin.verifyMountIdentity!.bind(darwin),
			async checkpoint(): Promise<never> {
				calls.push("checkpoint");
				throw new Error("unreachable");
			},
		};
		const saved = await rejection(
			withQuiescedImage(
				controller,
				{ ...ctx, chain: "c1", generation: 2, baseId: "base-1" },
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => 0,
			),
		);
		assert.equal(saved.message, notResponding("ENXIO"));
		assert.deepEqual(calls, []);
		assert.ok(!fakes.callsTo("hdiutil").some(([op]) => op === "detach"));
	});

	test("a worktree whose image's serving process has ended is reported as stopped responding, though its folder reads as empty", async () => {
		const { image, folder, ctx } = worktree();
		const darwin = createDefaultMountController("darwin");
		const ended = spawnSync(process.execPath, ["-e", ""]);
		assert.equal(ended.status, 0);
		const gone = ended.pid!;
		fakes.respond("hdiutil", { stdout: hdiutilInfo([{ path: image, mountPoint: folder, processId: gone }]) });
		const record = async (chain: string, imagePath: string, mountPoint: string, stampOf: string | null = image) =>
			writeChainMarker(dirname(image), {
				version: 2,
				worktreeId: "wt-0123456789abcdef01234567",
				chain,
				generation: 1,
				snapshotId: "snap-1",
				manifestSha256: "a".repeat(64),
				baseId: "base-1",
				baseRawSha256: "b".repeat(64),
				imagePath,
				mountPoint,
				imageFormat: "apfs-sparseimage",
				imageBytes: 1024,
				// A record can hold anything; null stands for a stamp that isn't one.
				imageStamp:
					stampOf === null ? (null as unknown as BackingFileStatStamp) : await readBackingFileStamp(stampOf),
				updatedAt: "2026-12-07T05:00:00.000Z",
			});
		// The worktree's record beside its image names its chain, which the message passes on.
		await record("chain-5c1e0d9a7b3f4e2a", image, folder);
		const expected = (chain: string) =>
			`The worktree's disk image stopped responding: macOS still lists "${image}" as mounted at "${folder}", but the program serving it (process ${gone}) has stopped. ` +
			"macOS's detach commands can't remove it, and restarting the Mac clears it; Atomic left it as it is. " +
			`After the restart, run \`atomic snapshots restore --into ${quoteShellWord(folder)}\`, which mounts the worktree again with what reached its image. ` +
			`To keep working before then, restore the last save into an empty folder: \`atomic snapshots restore --chain ${chain} --into NEW_FOLDER\`` +
			(chain === "CHAIN_ID" ? ", where CHAIN_ID is the worktree's chain." : ".");
		for (const check of [
			() => darwin.mountedImagePath!(folder),
			() => darwin.isMounted!(folder),
			() => darwin.verifyMountIdentity!(ctx),
			// A detach no save checked first looks too, and runs no detach command.
			() => darwin.unmount({ ...ctx, force: true }),
		]) {
			const error = await rejection(check());
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "io");
			assert.equal(error.retryable, false);
			assert.equal(error.message, expected("chain-5c1e0d9a7b3f4e2a"));
		}
		assert.ok(!fakes.callsTo("hdiutil").some(([op]) => op === "detach"));

		// A record that names another image, another folder, or the stamp of another file, holds a chain ID a command line
		// can't take, or is a link, gives no chain.
		const other = join(dirname(image), "other.sparseimage");
		for (const [chain, imagePath, mountPoint, stampOf] of [
			["chain-other", other, folder, image],
			["chain-other", image, join(dirname(folder), "elsewhere"), image],
			["chain-other", image, folder, other],
			["chain-other", image, folder, null],
			["chain\nother", image, folder, image],
			["-chain", image, folder, image],
		] as const) {
			await record(chain, imagePath, mountPoint, stampOf);
			assert.equal((await rejection(darwin.mountedImagePath!(folder))).message, expected("CHAIN_ID"));
			assert.equal((await rejection(darwin.unmount({ ...ctx, force: true }))).message, expected("CHAIN_ID"));
		}
		const recordFile = join(dirname(image), "chain.json");
		const elsewhere = join(dirname(image), "chain-elsewhere.json");
		await record("chain-5c1e0d9a7b3f4e2a", image, folder);
		renameSync(recordFile, elsewhere);
		symlinkSync(elsewhere, recordFile);
		assert.equal((await rejection(darwin.mountedImagePath!(folder))).message, expected("CHAIN_ID"));
		assert.ok(!fakes.callsTo("hdiutil").some(([op]) => op === "detach"));

		// While that process runs, the worktree is mounted as before.
		fakes.respond("hdiutil", { stdout: hdiutilInfo([{ path: image, mountPoint: folder, processId: process.pid }]) });
		assert.equal(await darwin.mountedImagePath!(folder), realpathSync(image));
	});

	test.skipIf(process.getuid?.() === 0)(
		"a worktree folder that denies this account is reported as a read error, without detach advice",
		async () => {
			const { image, folder, ctx } = worktree();
			const darwin = createDefaultMountController("darwin");
			fakes.respond("hdiutil", { stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) });
			const denied = (path: string) =>
				`Atomic can't read the worktree folder "${folder}" (EACCES: permission denied, opendir '${path}'), so it left the worktree as it is. ` +
				"Make sure your account can open that folder and every folder above it, then run the command again.";
			// The folder itself, then a folder above it that can't be entered: a permission problem either way, whatever
			// the folder's own mode says, and never a disk image that stopped responding.
			for (const [locked, mode] of [
				[folder, 0o000],
				[dirname(folder), 0o600],
			] as const) {
				chmodSync(locked, mode);
				try {
					for (const check of [() => darwin.mountedImagePath!(folder), () => darwin.verifyMountIdentity!(ctx)]) {
						const error = await rejection(check());
						assert.ok(isSnapshotError(error));
						assert.equal(error.code, "io");
						assert.equal(error.message, denied(folder));
					}
				} finally {
					chmodSync(locked, locked === folder ? 0o755 : 0o700);
				}
			}
			// A denied listing, as an access control list gives on a folder whose mode allows it, is the same.
			unreadableFolders.set(folder, "EACCES");
			assert.equal(
				(await rejection(darwin.mountedImagePath!(folder))).message,
				`Atomic can't read the worktree folder "${folder}" (EACCES: simulated failure, opendir '${folder}'), so it left the worktree as it is. ` +
					"Make sure your account can open that folder and every folder above it, then run the command again.",
			);
			assert.ok(!fakes.callsTo("hdiutil").some(([op]) => op === "detach"));
		},
	);

	test("a session-end save that falls back to detaching leaves the folder alone when its check refuses", async () => {
		const { image, other, folder, ctx } = worktree();
		const darwin = createDefaultMountController("darwin");
		const calls: string[] = [];
		const controller = {
			async mount() {
				calls.push("mount");
			},
			unmount: darwin.unmount.bind(darwin),
			isMounted: darwin.isMounted!.bind(darwin),
			mountedImagePath: darwin.mountedImagePath!.bind(darwin),
			verifyMountIdentity: darwin.verifyMountIdentity!.bind(darwin),
			async checkpoint(): Promise<never> {
				calls.push("checkpoint");
				throw new Error("clone failed");
			},
		};
		const context = { ...ctx, chain: "c1", generation: 2, baseId: "base-1" };
		const shown = { stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) };
		for (const [name, atDetach] of [
			["another volume", { stdout: hdiutilInfo([{ path: other, mountPoint: folder }]) }],
			["an unreadable mount table", { stdout: hdiutilInfo([]) }],
		] as const) {
			fakes.clearCalls();
			calls.length = 0;
			// isMounted before the save, the check before the detach, isMounted in the detach, then the folder at the detach.
			fakes.queue("hdiutil", [shown, shown, shown, atDetach]);
			fakes.respond("mount", { code: 1, stderr: "mount: sysctl failed\n" });
			const error = await rejection(
				withQuiescedImage(
					controller,
					context,
					{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
					async () => 0,
				),
			);
			assert.ok(isSnapshotError(error), name);
			assert.equal(error.code, name === "another volume" ? "mount-mismatch" : "io", name);
			// Nothing was detached, so nothing is mounted over the folder.
			assert.deepEqual(calls, ["checkpoint"], name);
			assert.ok(!fakes.callsTo("hdiutil").some(([op]) => op === "detach"), name);
		}
	});

	test("names the image at a folder that isn't there, and an image path that isn't there as hdiutil lists it", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		writeFileSync(image, "");
		const gone = join(dir, "gone.sparseimage");
		const folder = join(dir, "missing");
		const other = join(dir, "other");
		mkdirSync(other);
		fakes.respond("hdiutil", {
			stdout: hdiutilInfo([
				{ path: image, mountPoint: folder },
				{ path: gone, mountPoint: other },
			]),
		});
		const controller = createDefaultMountController("darwin");

		assert.equal(await controller.mountedImagePath!(folder), image);
		assert.equal(await controller.mountedImagePath!(other), gone);
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"], ["info"]]);
	});

	test("names the image at a folder whose name ends in ===, which only looks like the end of a separator line", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		writeFileSync(image, "");
		const folder = join(dir, "wt===");
		mkdirSync(folder);
		fakes.respond("hdiutil", { stdout: hdiutilInfo([{ path: image, mountPoint: folder }]) });

		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), image);
	});

	test("reads the mount point column without the spaces around it, and asks the mount table with no arguments", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		writeFileSync(image, "");
		const folder = join(dir, "wt");
		mkdirSync(folder);
		fakes.respond("hdiutil", {
			stdout: hdiutilInfo([{ path: image, mountPoint: `${folder}  ` }]),
		});
		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), image);

		fakes.respond("hdiutil", { stdout: hdiutilInfo([]) });
		fakes.respond("mount", { stdout: `/dev/disk9s1 on ${folder} (apfs, local)\n` });
		assert.equal(await createDefaultMountController("darwin").mountedImagePath!(folder), "/dev/disk9s1");
		assert.deepEqual(fakes.callsTo("mount"), [[]]);
	});
});

posixDescribe("the disks the built-in macOS controller finds attached for an image", () => {
	/** `hdiutil info` with one block per attached image, each a whole disk and its partitions, from /dev/disk4 on. */
	function hdiutilInfo(paths: readonly string[]): string {
		return (
			"framework       : 671.100.4\ndriver          : 671.100.4\n" +
			paths
				.map(
					(path, i) =>
						"================================================\n" +
						`image-path      : ${path}  \n` +
						"image-type      : sparse disk image\n" +
						`/dev/disk${4 + 2 * i}\tGUID_partition_scheme\t\n` +
						`/dev/disk${4 + 2 * i}s1\tApple_APFS\t\n` +
						`/dev/disk${5 + 2 * i}\tEF57347C-0000-11AA-AA11-0030654\t\n` +
						`/dev/disk${5 + 2 * i}s1\t41504653-0000-11AA-AA11-0030654\t\n`,
				)
				.join("")
		);
	}

	test("names the whole disk of each attachment of the image, found by its real path", async () => {
		const dir = makeTempDir();
		const [a, b, c, d] = ["a", "b", "c", "d"].map((name) => {
			const path = join(dir, `${name}.sparseimage`);
			writeFileSync(path, "");
			return path;
		}) as [string, string, string, string];
		fakes.respond("hdiutil", { stdout: hdiutilInfo([a, b, a, c, d]) });
		const controller = createDefaultMountController("darwin");

		assert.deepEqual(await controller.attachedDevices!(join(dir, "..", basename(dir), "a.sparseimage")), [
			"/dev/disk4",
			"/dev/disk8",
		]);
		assert.deepEqual(await controller.attachedDevices!(d), ["/dev/disk12"]);
		assert.deepEqual(await controller.attachedDevices!(join(dir, "e.sparseimage")), []);
		assert.deepEqual(fakes.callsTo("hdiutil"), [["info"], ["info"], ["info"]]);
	});

	test("reads an image's path, its disks and the end of its block only from the start of their lines", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		writeFileSync(image, "");
		// Paths in other lines of the block that hold "image-path :", a disk name and a tab, or end in === name no image
		// or disk, and end no block.
		const info = hdiutilInfo([image]).replace(
			"image-type      : sparse disk image\n",
			`image-alias     : ${join(dir, "x image-path : other===")}\nshadow-path     : ${join(dir, "old/dev/disk9\tcopy")}\nimage-type      : sparse disk image\n`,
		);
		fakes.respond("hdiutil", { stdout: info });

		assert.deepEqual(await createDefaultMountController("darwin").attachedDevices!(image), ["/dev/disk4"]);
	});

	test("compares an image that isn't there by its path", async () => {
		const dir = makeTempDir();
		const gone = join(dir, "gone.sparseimage");
		fakes.respond("hdiutil", { stdout: hdiutilInfo([gone]) });

		assert.deepEqual(await createDefaultMountController("darwin").attachedDevices!(gone), ["/dev/disk4"]);
	});

	test("fails with what a failed hdiutil info said, or its exit code", async () => {
		const dir = makeTempDir();
		const image = join(dir, "a.sparseimage");
		fakes.respond("hdiutil", { code: 1, stderr: "  hdiutil: info: failed  \n", stdout: hdiutilInfo([image]) });
		await assert.rejects(createDefaultMountController("darwin").attachedDevices!(image), {
			message: "hdiutil: info: failed",
		});

		fakes.respond("hdiutil", { code: 2, stdout: hdiutilInfo([image]) });
		await assert.rejects(createDefaultMountController("darwin").attachedDevices!(image), {
			message: "hdiutil info exited 2",
		});
	});
});

posixDescribe("attaching a macOS worktree image read-only to check it", () => {
	/** A detached image and the empty folder a check attaches it at, as a release makes them. */
	function checkWorld() {
		const dir = makeTempDir();
		const image = join(dir, "wt.sparseimage");
		writeFileSync(image, "");
		const folder = join(dir, "check");
		mkdirSync(folder);
		return { image, folder };
	}
	/** `hdiutil info -plist` listing no attached image. */
	const NOTHING_ATTACHED = { stdout: "<plist><dict><key>images</key><array/></dict></plist>\n" };

	test("attaches the image read-only at the folder, and its detach takes it away again", async () => {
		const { image, folder } = checkWorld();

		const attached = await attachImageReadOnly(image, "apfs-sparseimage", folder);
		assert.equal(attached.root, folder);
		await attached.detach();

		assert.deepEqual(fakes.callsTo("hdiutil"), [
			["attach", "-readonly", "-nobrowse", "-noverify", "-mountpoint", folder, image],
			["detach", folder],
		]);
	});

	test("detaches whatever a failed attach left, and reports what hdiutil said", async () => {
		const { image, folder } = checkWorld();
		fakes.queue("hdiutil", [
			{ code: 1, stdout: "hdiutil: attach failed - image not recognized\n" },
			{ code: 0 },
			NOTHING_ATTACHED,
		]);

		const error = await rejection(attachImageReadOnly(image, "apfs-sparseimage", folder));

		assert.equal(
			error.message,
			`hdiutil attach -readonly failed for "${image}": hdiutil: attach failed - image not recognized`,
		);
		assert.deepEqual(fakes.callsTo("hdiutil").slice(1), [
			["detach", folder],
			["info", "-plist"],
		]);
	});

	test("prefers what hdiutil wrote to its error output", async () => {
		const { image, folder } = checkWorld();
		fakes.queue("hdiutil", [
			{ code: 1, stdout: "attaching…\n", stderr: "hdiutil: attach failed - Resource busy\n" },
			{ code: 0 },
			NOTHING_ATTACHED,
		]);

		const error = await rejection(attachImageReadOnly(image, "apfs-sparseimage", folder));

		assert.equal(
			error.message,
			`hdiutil attach -readonly failed for "${image}": hdiutil: attach failed - Resource busy`,
		);
	});

	test("a stopped attach still detaches the folder", async () => {
		const { image, folder } = checkWorld();

		await assert.rejects(attachImageReadOnly(image, "apfs-sparseimage", folder, stopped()));

		assert.deepEqual(fakes.callsTo("hdiutil"), [["detach", folder]]);
	});

	test("forces a detach hdiutil refuses, and stops with busy when it can't force one", async () => {
		const { image, folder } = checkWorld();
		const attached = await attachImageReadOnly(image, "apfs-sparseimage", folder);
		fakes.clearCalls();

		fakes.queue("hdiutil", [{ code: 16, stderr: BUSY }, { code: 0 }]);
		await attached.detach();
		assert.deepEqual(fakes.callsTo("hdiutil"), [
			["detach", folder],
			["detach", "-force", folder],
		]);

		fakes.queue("hdiutil", [
			{ code: 16, stderr: BUSY },
			{ code: 1, stdout: "hdiutil: detach failed - no such disk\n" },
		]);
		const error = await rejection(attached.detach());
		assert.equal(error.code, "busy");
		assert.ok(
			error.message.includes(
				`couldn't detach it again: hdiutil detach -force failed: hdiutil: detach failed - no such disk. `,
			),
			error.message,
		);

		fakes.queue("hdiutil", [
			{ code: 16, stderr: BUSY },
			{ code: 1, stdout: "ignored\n", stderr: "hdiutil: detach failed - Resource busy\n" },
		]);
		const busy = await rejection(attached.detach());
		assert.ok(
			busy.message.includes(": hdiutil detach -force failed: hdiutil: detach failed - Resource busy."),
			busy.message,
		);
	});

	test("builtInWorktreeMountState reports unknown (not detached) when macOsFolderShows returns unknown", async () => {
		const dir = makeTempDir();
		const wt = join(dir, "wt");
		mkdirSync(wt);
		const controller = createDefaultMountController("darwin");

		// hdiutil info fails/misses and fallback `mount` exits nonzero -> macOsFolderShows().kind === "unknown".
		fakes.queue("hdiutil", [{ code: 1, stderr: "hdiutil: info failed\n" }]);
		fakes.queue("mount", [{ code: 1, stderr: "mount: permission denied\n" }]);
		assert.equal(await builtInWorktreeMountState(wt, controller), "unknown");

		// hdiutil info misses and fallback `mount` exits 0 without listing `wt` -> confirmed detached.
		fakes.queue("hdiutil", [{ code: 0, stdout: "" }]);
		fakes.queue("mount", [{ code: 0, stdout: "/dev/disk3s1 on / (apfs, local)\n" }]);
		assert.equal(await builtInWorktreeMountState(wt, controller), "detached");

		// Fallback `mount` lists `wt` -> confirmed mounted.
		fakes.queue("hdiutil", [{ code: 0, stdout: "" }]);
		fakes.queue("mount", [{ code: 0, stdout: `/dev/disk7s1 on ${wt} (apfs, local)\n` }]);
		assert.equal(await builtInWorktreeMountState(wt, controller), "mounted");

		// Fallback `mount` with folder names containing " on " and " (" must still match the full target path.
		const onDir = join(dir, "dev on disk");
		mkdirSync(onDir);
		fakes.queue("hdiutil", [
			{ code: 0, stdout: "" },
			{ code: 0, stdout: "" },
		]);
		fakes.queue("mount", [
			{ code: 0, stdout: `/dev/disk7s1 on ${onDir} (apfs, local)\n` },
			{ code: 0, stdout: `/dev/disk7s1 on ${onDir} (apfs, local)\n` },
		]);
		assert.equal(await builtInWorktreeMountState(onDir, controller), "mounted");
		assert.equal(await controller.mountedImagePath!(onDir), "/dev/disk7s1");

		const parenOnDir = join(dir, "work (1) on disk");
		mkdirSync(parenOnDir);
		fakes.queue("hdiutil", [{ code: 0, stdout: "" }]);
		fakes.queue("mount", [{ code: 0, stdout: `/dev/disk8s1 on ${parenOnDir} (apfs, local)\n` }]);
		assert.equal(await builtInWorktreeMountState(parenOnDir, controller), "mounted");

		// Distinct case-differing sibling directories (case-sensitive APFS) must NOT be conflated:
		// an exact row for `work` wins even if a `WORK` row appears earlier, and mounting only `WORK` leaves `work` detached.
		const lowerWork = join(dir, "work");
		const upperWork = join(dir, "WORK");
		mkdirSync(lowerWork);
		let caseSensitiveDir = false;
		try {
			mkdirSync(upperWork);
			caseSensitiveDir = true;
		} catch {
			// Running on a case-insensitive volume (standard macOS APFS): `lowerWork` and `upperWork` are the same inode.
		}
		if (caseSensitiveDir) {
			const upperImg = join(dir, "upper.sparseimage");
			const lowerImg = join(dir, "lower.sparseimage");
			writeFileSync(upperImg, "u");
			writeFileSync(lowerImg, "l");
			const hdiBoth = [
				"================================================",
				`image-path      : ${upperImg}`,
				`/dev/disk8s1\tApple_APFS\t${upperWork}`,
				"================================================",
				`image-path      : ${lowerImg}`,
				`/dev/disk9s1\tApple_APFS\t${lowerWork}`,
				"",
			].join("\n");
			const hdiUpperOnly = [
				"================================================",
				`image-path      : ${upperImg}`,
				`/dev/disk8s1\tApple_APFS\t${upperWork}`,
				"",
			].join("\n");
			fakes.queue("hdiutil", [
				{ code: 0, stdout: hdiBoth },
				{ code: 0, stdout: hdiUpperOnly },
				{ code: 0, stdout: "" },
				{ code: 0, stdout: "" },
			]);
			fakes.queue("mount", [
				{ code: 0, stdout: `/dev/disk8s1 on ${upperWork} (apfs, local)\n` },
				{
					code: 0,
					stdout: `/dev/disk8s1 on ${upperWork} (apfs, local)\n/dev/disk9s1 on ${lowerWork} (apfs, local)\n`,
				},
				{ code: 0, stdout: `/dev/disk8s1 on ${upperWork} (apfs, local)\n` },
			]);
			assert.equal(await controller.mountedImagePath!(lowerWork), lowerImg);
			assert.equal(await controller.mountedImagePath!(lowerWork), undefined);
			assert.equal(await controller.mountedImagePath!(lowerWork), "/dev/disk9s1");
			assert.equal(await builtInWorktreeMountState(lowerWork, controller), "detached");
		} else {
			// On a case-insensitive filesystem, `upperWork` and `lowerWork` share dev/ino, so filesystem identity matches.
			fakes.queue("hdiutil", [{ code: 0, stdout: "" }]);
			fakes.queue("mount", [{ code: 0, stdout: `/dev/disk9s1 on ${upperWork} (apfs, local)\n` }]);
			assert.equal(await builtInWorktreeMountState(lowerWork, controller), "mounted");
		}

		// Unresolvable leaf or dangling-symlink ancestor absent from `mount` must report "unknown", never "detached".
		const dangling = join(dir, "dangling-wt");
		symlinkSync(join(dir, "missing-target"), dangling);
		fakes.queue("hdiutil", [
			{ code: 0, stdout: "" },
			{ code: 0, stdout: "" },
		]);
		fakes.queue("mount", [
			{ code: 0, stdout: "/dev/disk3s1 on / (apfs, local)\n" },
			{ code: 0, stdout: "/dev/disk3s1 on / (apfs, local)\n" },
		]);
		assert.equal(await builtInWorktreeMountState(dangling, controller), "unknown");
		assert.equal(await builtInWorktreeMountState(join(dangling, "child"), controller), "unknown");
	});
});
