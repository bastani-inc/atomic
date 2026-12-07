import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import {
	AuthStorage,
	createAgentSession,
	initSnapshotWorktree,
	listSnapshots,
	ModelRuntime,
	prepareSnapshotBase,
	restoreSnapshot,
	SnapshotError,
	type SnapshotMountContext,
	type SnapshotMountController,
	saveSnapshot,
} from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import {
	commandInFolder,
	IMAGE_HOST_SPARE_BYTES,
	probeQuickImageCopy,
	quoteShellWord,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { readChainMarker, resolveWorktreeStateDir } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { forkSnapshotInternal } from "../../packages/coding-agent/src/core/snapshots/restore.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";
import { recordImageDigestOf } from "../helpers/snapshot-image-fixtures.js";

/**
 * While `fullUnder` is set, the file system under that folder reports 5 MiB free, as a full disk does. While
 * `volumeAt` is set, that folder and everything under it is another device, as a volume mounted at a folder is.
 */
const imageDisk = vi.hoisted(() => ({
	fullUnder: undefined as string | undefined,
	/** The free space of the disk under `fullUnder`. */
	freeBytes: 5 * 1024 * 1024,
	volumeAt: undefined as string | undefined,
	/** Folders whose own details can't be read (`stat` fails), as one another account just took away. */
	unreadable: new Set<string>(),
	/**
	 * While set, the file system `folder` is on is the file `file` on another disk (loop device 9), as an XFS folder kept
	 * in a file is; `fullUnder` can then be that file's folder.
	 */
	loopBacked: undefined as { readonly folder: string; readonly file: string } | undefined,
}));

/** While set, this process runs as the terminal UI's engine, which may step out of its worktree and back. */
const engine = vi.hoisted(() => ({ child: false }));

vi.mock("../../packages/coding-agent/src/utils/interactive-engine-env.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/coding-agent/src/utils/interactive-engine-env.ts")>()),
	isInteractiveEngineChild: () => engine.child,
}));

/** When set, every copy deadline the save sets has already passed; `deadlines` records each one asked for. */
const copyTimer = vi.hoisted(() => ({ expired: false, deadlines: [] as number[] }));

vi.mock("@bastani/atomic-timers", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@bastani/atomic-timers")>();
	return {
		...actual,
		createTimeoutSignal: (ms: number) => {
			copyTimer.deadlines.push(ms);
			if (!copyTimer.expired) return actual.createTimeoutSignal(ms);
			return {
				signal: AbortSignal.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
				clear: () => {},
			};
		},
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const statfs = (async (...args: Parameters<typeof actual.statfs>) => {
		const real = await actual.statfs(...args);
		const full = imageDisk.fullUnder;
		if (full === undefined || !String(args[0]).startsWith(full)) return real;
		return { ...real, bavail: Math.floor(imageDisk.freeBytes / Number(real.bsize)) };
	}) as typeof actual.statfs;
	const stat = (async (...args: Parameters<typeof actual.stat>) => {
		if (imageDisk.unreadable.has(String(args[0]))) {
			throw Object.assign(new Error(`EACCES: permission denied, stat '${String(args[0])}'`), { code: "EACCES" });
		}
		const real = await actual.stat(...args);
		const volume = imageDisk.volumeAt;
		if (volume === undefined || !String(args[0]).startsWith(volume)) return real;
		return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
			dev: typeof real.dev === "bigint" ? 424242n : 424242,
		});
	}) as typeof actual.stat;
	const readFile = (async (...args: Parameters<typeof actual.readFile>) => {
		const loop = imageDisk.loopBacked;
		if (loop !== undefined && args[0] === "/proc/self/mountinfo") {
			return `21 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw\n500 21 7:9 / ${loop.folder} rw - xfs /dev/loop9 rw\n`;
		}
		if (loop !== undefined && args[0] === "/sys/block/loop9/loop/backing_file") return `${loop.file}\n`;
		return await actual.readFile(...args);
	}) as typeof actual.readFile;
	return { ...actual, default: { ...actual, statfs, stat, readFile }, statfs, stat, readFile };
});

const tempDirs: string[] = [];

const startedIn = process.cwd();

afterEach(() => {
	engine.child = false;
	process.chdir(startedIn);
	imageDisk.fullUnder = undefined;
	imageDisk.freeBytes = 5 * 1024 * 1024;
	imageDisk.volumeAt = undefined;
	imageDisk.unreadable.clear();
	imageDisk.loopBacked = undefined;
	copyTimer.expired = false;
	copyTimer.deadlines = [];
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/**
 * A mount hook shaped like the built-in Linux one (it can pause the worktree) that keeps the image in a plain file
 * and records which folders are "mounted".
 */
function fakeMounts(
	options: { readonly checkpoint?: boolean; readonly reportsImage?: boolean; readonly noMountQuery?: boolean } = {},
) {
	const mounted = new Set<string>();
	/** The image mounted at each folder. */
	const images = new Map<string, string>();
	const calls: string[] = [];
	const mountFails = { next: false as boolean | Error };
	const busy = { holders: undefined as string | undefined };
	/** While set, the next unmount waits for it before it detaches anything. */
	const unmountWaits = { next: undefined as Promise<void> | undefined };
	/** While set, the next question whether a folder is mounted waits for it before it answers. */
	const mountCheckWaits = { next: undefined as Promise<void> | undefined };
	/** Called when the next question whether a folder is mounted is asked. */
	const mountCheckAsked = { next: undefined as (() => void) | undefined };
	const thawFails = { next: false };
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
		async mount({ mountPoint, imagePath }: SnapshotMountContext) {
			calls.push("mount");
			if (mountFails.next instanceof Error) throw mountFails.next;
			if (mountFails.next) throw new Error("mount: wrong fs type");
			mkdirSync(mountPoint, { recursive: true });
			mounted.add(mountPoint);
			images.set(mountPoint, imagePath);
		},
		async unmount({ mountPoint }: SnapshotMountContext) {
			calls.push("unmount");
			const wait = unmountWaits.next;
			unmountWaits.next = undefined;
			if (wait !== undefined) await wait;
			if (busy.holders !== undefined) {
				throw new SnapshotError({
					code: "busy",
					message: `Cannot unmount "${mountPoint}" because it is busy. Active processes holding the mount: ${busy.holders}.`,
					retryable: true,
				});
			}
			mounted.delete(mountPoint);
		},
		async isMounted(mountPoint) {
			const asked = mountCheckAsked.next;
			mountCheckAsked.next = undefined;
			asked?.();
			const wait = mountCheckWaits.next;
			mountCheckWaits.next = undefined;
			if (wait !== undefined) await wait;
			return mounted.has(mountPoint);
		},
		async imageDigest({ imagePath, mountPoint }) {
			return mounted.has(mountPoint)
				? undefined
				: createHash("sha256").update(readFileSync(imagePath)).digest("hex");
		},
		async freeze() {
			calls.push("freeze");
		},
		async thaw() {
			calls.push("thaw");
			if (thawFails.next) {
				throw new SnapshotError({
					code: "io",
					message: "fsfreeze: cannot unfreeze the worktree",
					retryable: false,
				});
			}
		},
	};
	if (options.noMountQuery) delete controller.isMounted;
	if (options.reportsImage) {
		controller.mountedImagePath = async (mountPoint) =>
			mounted.has(mountPoint) ? images.get(mountPoint) : undefined;
	}
	if (options.checkpoint) {
		controller.checkpoint = async ({ imagePath }) => {
			calls.push("checkpoint");
			const clonePath = `${imagePath}.ckpt`;
			copyFileSync(imagePath, clonePath);
			return { clonePath, handle: clonePath };
		};
		controller.release = async ({ handle }) => {
			rmSync(String(handle), { force: true });
		};
	}
	return {
		controller,
		mounted,
		images,
		calls,
		mountFails,
		busy,
		unmountWaits,
		mountCheckWaits,
		mountCheckAsked,
		thawFails,
	};
}

async function worktree(controller: SnapshotMountController, folder = "work") {
	// The folder's real path: on macOS the temporary folder is under a link (/var is /private/var), and a process's
	// current folder is always the real one, which the engine compares with the session's folder.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-remount-")));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 16 * 1024 * 1024,
		chunkSizeBytes: 1024 * 1024,
		compression: "none" as const,
		mountController: controller,
	};
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: snapshots.imageSizeBytes,
		envHash: "sha256:detach-remount-test",
		snapshots,
		agentDir,
		env: {},
	});
	const cwd = join(root, folder);
	const init = await initSnapshotWorktree({
		cwd,
		baseId: prepared.base.baseId,
		chain: "doc",
		snapshots,
		agentDir,
		env: {},
	});
	// A write in the worktree: its bytes land in the image, and the file shows in the mounted folder.
	const edit = (offset: number, byte: number) => {
		const fd = openSync(init.imagePath, "r+");
		try {
			writeSync(fd, Buffer.alloc(4096, byte), 0, 4096, offset);
		} finally {
			closeSync(fd);
		}
		writeFileSync(join(cwd, `edit-${offset}`), String(byte));
	};
	const save = (extra: {
		readonly reason?: "manual" | "release" | "turn-end";
		readonly keepMounted?: boolean;
		readonly chain?: string;
		readonly newChain?: boolean;
	}) => saveSnapshot({ cwd, chain: "doc", snapshots, agentDir, env: {}, ...extra });
	const generations = async () =>
		(await listSnapshots({ chain: "doc", snapshots, agentDir, env: {} })).generations.map(
			(generation) => generation.generation,
		);
	const quickCopy = (await probeQuickImageCopy(dirname(init.imagePath))).supported;
	const saveAt = (folderPath: string) =>
		saveSnapshot({ cwd: folderPath, chain: "doc", reason: "manual", snapshots, agentDir, env: {} });
	const recordedChain = async () =>
		(await readChainMarker((await resolveWorktreeStateDir(snapshots.imageDir, cwd)).stateDir))?.chain;
	return {
		cwd,
		edit,
		save,
		saveAt,
		generations,
		quickCopy,
		root,
		recordedChain,
		snapshots,
		agentDir,
		imagePath: init.imagePath,
	};
}

const restoreCommand = (cwd: string) => `\`atomic snapshots restore --chain doc --into ${quoteShellWord(cwd)}\``;

/**
 * An RPC handler over a session in the worktree `cwd` with snapshots on. The session's git watching, stopped and
 * started, is recorded in `calls` as `pause git` and `resume git`.
 */
async function rpcSession(options: {
	readonly root: string;
	readonly cwd: string;
	readonly agentDir: string;
	readonly snapshots: Awaited<ReturnType<typeof worktree>>["snapshots"];
	readonly calls: string[];
}) {
	const { root, cwd, agentDir, snapshots, calls } = options;
	const faux = registerFauxProvider();
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(root, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime,
		model,
		noTools: "all",
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		snapshots,
	});
	const handler = createRpcCommandHandler({
		runtimeHost: { services: { agentDir, cwd } } as never,
		getSession: () => session as never,
		rebindSession: async () => {},
		output: () => {},
		inputForm: {} as never,
		gitWatching: { pause: () => calls.push("pause git"), resume: () => calls.push("resume git") },
	});
	const dispose = async () => {
		await session.dispose();
		faux.unregister();
	};
	return { handler, dispose };
}

describe("a save that detaches a worktree it keeps mounted", () => {
	test("mounts the worktree again after saving, as a save run from outside the worktree does", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xaa);
		const before = mock.calls.length;

		const first = await save({ reason: "release", keepMounted: true });
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		assert.ok(mock.mounted.has(cwd), "the folder is the mounted worktree again");
		assert.deepEqual(mock.calls.slice(before), ["unmount", "mount"], "detached for the diff, then mounted again");
		assert.deepEqual(await generations(), [1]);

		edit(12288, 0xab);
		const second = await save({ reason: "release", keepMounted: true });
		assert.equal(second.saved, true, second.saved ? "" : second.error.message);
		assert.ok(mock.mounted.has(cwd));
		assert.deepEqual(await generations(), [1, 2]);
	});

	test("says the folder is not the worktree, and how to mount it, when mounting it again fails", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xbb);
		mock.mountFails.next = true;

		const report = await save({ reason: "release", keepMounted: true });
		if (report.saved) throw new Error("a save that could not mount the worktree again reported success");
		assert.equal(report.error.code, "not-mounted");
		assert.ok(
			report.error.message.includes(`Atomic compared the worktree with its last save, but its image `),
			report.error.message,
		);
		assert.ok(
			report.error.message.includes(` didn't come back at "${cwd}" (mounting it failed`),
			report.error.message,
		);
		assert.ok(report.error.message.includes(`"${cwd}" isn't your worktree`), report.error.message);
		assert.ok(
			report.error.message.includes(
				`${commandInFolder(dirname(cwd), `atomic snapshots restore --chain doc --into ${quoteShellWord(cwd)}`)}\`, which keeps every unsaved change, then run \`atomic snapshots save --worktree ${quoteShellWord(cwd)}\`.`,
			),
			report.error.message,
		);
		assert.deepEqual(await generations(), [], "nothing is stored while the worktree is left unmounted");
	});

	test("keeps a mount helper's refusal code when mounting the worktree again fails", async (context) => {
		const mock = fakeMounts();
		const { edit, save, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xbc);
		mock.mountFails.next = new SnapshotError({
			code: "io",
			message: "The slot belongs to another document.",
			retryable: false,
			helperCode: "other-document",
		});

		const report = await save({ reason: "release", keepMounted: true });
		if (report.saved) throw new Error("a save that could not mount the worktree again reported success");
		assert.equal(report.error.code, "not-mounted");
		assert.equal(report.error.helperCode, "other-document");
	});

	test("a save onto a new chain while the folder is not the mounted worktree gives the worktree's own chain to mount it again", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, quickCopy, recordedChain } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xcc);
		mock.mounted.delete(cwd);

		const report = await save({ reason: "release", keepMounted: true, chain: "doc-fork", newChain: true });
		if (report.saved) throw new Error("saved a worktree that was not mounted");
		assert.equal(report.error.code, "not-mounted");
		assert.ok(report.error.message.includes(restoreCommand(cwd)), report.error.message);
		assert.ok(!report.error.message.includes("doc-fork"), report.error.message);
		assert.equal(await recordedChain(), "doc");
	});

	test("refuses, without mounting anything, while the folder is not the mounted worktree", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xcc);
		mock.mounted.delete(cwd);
		const before = mock.calls.length;

		const report = await save({ reason: "release", keepMounted: true });
		if (report.saved) throw new Error("saved a worktree that was not mounted");
		assert.equal(report.error.code, "not-mounted");
		assert.ok(report.error.message.includes(restoreCommand(cwd)), report.error.message);
		assert.deepEqual(mock.calls.slice(before), [], "the image is never mounted over the bare folder");
		assert.deepEqual(await generations(), []);
	});

	test("copies the image of a worktree programs keep too busy to detach only within 9 seconds of pausing it", async (context) => {
		const mock = fakeMounts();
		const { edit, save, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xd1);
		mock.busy.holders = "bash (4242)";

		const report = await save({ reason: "release", keepMounted: true });
		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		// 10 seconds paused at most, less the second kept to resume the worktree, less what the pause took so far.
		assert.equal(copyTimer.deadlines.length, 1);
		assert.ok(copyTimer.deadlines[0]! > 8_000 && copyTimer.deadlines[0]! <= 9_000, String(copyTimer.deadlines[0]));
	});

	test("a copy that doesn't finish in time saves nothing, resumes the worktree, and says why", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xd2);
		mock.busy.holders = "bash (4242)";
		copyTimer.expired = true;
		const before = mock.calls.length;

		const report = await save({ reason: "release", keepMounted: true });
		if (report.saved) throw new Error("saved although the copy didn't finish");
		assert.equal(report.error.code, "busy");
		assert.equal(report.error.retryable, true);
		assert.match(
			report.error.message,
			/^Cannot unmount ".+" because it is busy\. Active processes holding the mount: bash \(4242\)\. Saving it without detaching it failed too: copying its .+ image didn't finish within 10 s of pausing the worktree, the longest a save keeps it paused, so the copy was stopped, the worktree resumed, and nothing saved\./u,
		);
		assert.equal((report.error.cause as Error | undefined)?.name, "TimeoutError");
		assert.deepEqual(mock.calls.slice(before), ["unmount", "freeze", "thaw"]);
		assert.ok(mock.mounted.has(cwd));
		assert.deepEqual(await generations(), []);
	});

	test("a worktree that can't be resumed after the copy reports that, not a copy that ran out of time", async (context) => {
		const mock = fakeMounts();
		const { edit, save, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xd4);
		mock.busy.holders = "bash (4242)";
		mock.thawFails.next = true;

		const report = await save({ reason: "release", keepMounted: true });
		if (report.saved) throw new Error("saved although the worktree couldn't be resumed");
		assert.equal(report.error.code, "io");
		assert.equal(report.error.message, "fsfreeze: cannot unfreeze the worktree");
	});

	for (const [what, short] of [
		["exactly enough room", 0],
		["4 KiB too little room", 4096],
	] as const) {
		test(`a copy of a busy worktree's image with ${what} beside it ${short ? "is refused" : "goes ahead"}`, async (context) => {
			const mock = fakeMounts();
			const { edit, save, quickCopy, root, imagePath } = await worktree(mock.controller);
			if (quickCopy) context.skip();
			// On Windows a save first checks that the disk can take what it may write, which refuses this one as
			// no-space before any copy is tried.
			if (short > 0 && process.platform === "win32") context.skip();
			edit(8192, 0xd3);
			mock.busy.holders = "bash (4242)";
			imageDisk.fullUnder = join(root, "images");
			imageDisk.freeBytes = statSync(imagePath).blocks * 512 + IMAGE_HOST_SPARE_BYTES - short;

			const report = await save({ reason: "release", keepMounted: true });
			if (short === 0) {
				assert.equal(report.saved, true, report.saved ? "" : report.error.message);
				return;
			}
			if (report.saved) throw new Error("saved without room for the copy");
			assert.equal(report.error.code, "busy");
			assert.match(
				report.error.message,
				/ Saving it without detaching it failed too: a copy of its image needs 1\.0 GiB free in the folder that holds its disk image \(.+\), and 1\.0 GiB is free\.$/u,
			);
			assert.match(
				String((report.error.cause as Error | undefined)?.message),
				/^Cannot unmount ".+" because it is busy\./u,
			);
		});
	}

	for (const [what, short] of [
		["exactly enough room", 0],
		["4 KiB too little room", 4096],
	] as const) {
		test.skipIf(process.platform !== "linux")(
			`a copy of a busy worktree's image ${short ? "is refused" : "goes ahead"} with ${what} on the disk holding the file its image folder is stored in`,
			async (context) => {
				const mock = fakeMounts();
				const { edit, save, quickCopy, root, imagePath, snapshots } = await worktree(mock.controller);
				if (quickCopy) context.skip();
				edit(8192, 0xd5);
				mock.busy.holders = "bash (4242)";
				const outer = join(root, "outer");
				mkdirSync(outer);
				const loopFile = join(outer, "images.xfs");
				imageDisk.loopBacked = { folder: join(root, "images"), file: loopFile };
				imageDisk.fullUnder = outer;
				// What a save may write fits on that disk (8 KiB at most), so only the copy of the whole image doesn't.
				Object.assign(snapshots, { maxDiffBytes: 8192 });
				imageDisk.freeBytes = statSync(imagePath).blocks * 512 + IMAGE_HOST_SPARE_BYTES - short;

				const report = await save({ reason: "release", keepMounted: true });
				if (short === 0) {
					assert.equal(report.saved, true, report.saved ? "" : report.error.message);
					return;
				}
				if (report.saved)
					throw new Error("saved without room for the copy on the disk holding the image folder's file");
				assert.equal(report.error.code, "busy");
				assert.ok(
					report.error.message.endsWith(
						` Saving it without detaching it failed too: a copy of its image needs 1.0 GiB free on the disk holding "${loopFile}", the file the image folder is stored in (${outer}), and 1.0 GiB is free.`,
					),
					report.error.message,
				);
			},
		);
	}

	test("saves a worktree programs keep too busy to detach by pausing it only while its image is copied", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xd0);
		mock.busy.holders = "bash (4242)";
		const before = mock.calls.length;

		const report = await save({ reason: "release", keepMounted: true });
		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		assert.deepEqual(mock.calls.slice(before), ["unmount", "freeze", "thaw"]);
		assert.ok(mock.mounted.has(cwd), "the worktree never left its folder");
		assert.deepEqual(await generations(), [1]);
	});

	test("a worktree that isn't mounted because its image's disk is full says so, and how to mount it again", async () => {
		const mock = fakeMounts();
		const { cwd, save, root } = await worktree(mock.controller, "my work");
		mock.mounted.delete(cwd);
		imageDisk.fullUnder = join(root, "images");

		const report = await save({ reason: "manual", keepMounted: true });
		if (report.saved) throw new Error("saved a worktree that was not mounted");
		assert.equal(report.error.code, "not-mounted");
		assert.equal(report.error.retryable, false);
		assert.match(
			report.error.message,
			new RegExp(
				`^The worktree at ".*my work" isn't mounted: the disk that holds its image ".*worktree\\.[a-z]+" is full \\(5(?:\\.0)? MiB free\\), so writes to the worktree failed and ${process.platform === "win32" ? "Windows detached the image" : "the image was detached"}\\. Free space on `,
				"u",
			),
		);
		assert.ok(
			report.error.message.endsWith(". Until then that folder is not your worktree, so nothing there can be saved."),
			report.error.message,
		);
		assert.ok(
			report.error.message.includes(
				`then mount the worktree again from outside it with \`atomic snapshots restore --chain doc --into ${quoteShellWord(cwd)}\`.`,
			),
			report.error.message,
		);
	});

	test("a disk with exactly 256 MiB free doesn't count as full", async () => {
		const mock = fakeMounts();
		const { cwd, save, root } = await worktree(mock.controller, "my work");
		mock.mounted.delete(cwd);
		imageDisk.fullUnder = join(root, "images");
		imageDisk.freeBytes = 256 * 1024 * 1024;

		const report = await save({ reason: "manual", keepMounted: true });
		if (report.saved) throw new Error("saved a worktree that was not mounted");
		assert.equal(report.error.code, "not-mounted");
		assert.equal(report.error.retryable, false);
		assert.doesNotMatch(report.error.message, /is full/u);
	});

	test("a full disk whose image folder can't be looked at more closely is named by that folder", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-remount-")));
		tempDirs.push(root);
		const imageFolder = join(root, "images", "wt");
		mkdirSync(imageFolder, { recursive: true });
		imageDisk.fullUnder = join(root, "images");
		imageDisk.unreadable.add(imageFolder);
		// Asked of the save's detach step directly: a whole save first checks who owns the image folder, which on Windows
		// reads the folder too and refuses it there.
		const error = await withQuiescedImage(
			fakeMounts().controller,
			{
				imagePath: join(imageFolder, "worktree.img"),
				mountPoint: join(root, "my work"),
				format: "xfs-raw",
				chain: "doc",
				generation: 1,
				baseId: "base",
			},
			{ releaseMount: false, keepMountedAfterSave: true },
			async () => 1,
		).then(
			() => undefined,
			(e: unknown) => e,
		);

		assert.ok(error instanceof Error, String(error));
		assert.ok(
			error.message.includes(`Free space on the disk that holds ${imageFolder}, then mount the worktree again`),
			error.message,
		);
	});

	test("on Windows, a full disk refusal names Windows as what detached the image", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-remount-")));
		tempDirs.push(root);
		const imageFolder = join(root, "images", "wt");
		mkdirSync(imageFolder, { recursive: true });
		imageDisk.fullUnder = join(root, "images");
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		let error: unknown;
		try {
			error = await withQuiescedImage(
				fakeMounts().controller,
				{
					imagePath: join(imageFolder, "worktree.vhdx"),
					mountPoint: join(root, "my work"),
					format: "vhdx-ntfs",
					chain: "doc",
					generation: 1,
					baseId: "base",
				},
				{ releaseMount: false, keepMountedAfterSave: true },
				async () => 1,
			).then(
				() => undefined,
				(e: unknown) => e,
			);
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
		assert.ok(error instanceof Error, String(error));
		assert.ok(
			error.message.includes("so writes to the worktree failed and Windows detached the image."),
			error.message,
		);
	});

	test("after a failed detach whose underlying folder shares the same inode on a different device, sets aside entries written there before mounting again", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-remount-")));
		tempDirs.push(root);
		const mountPoint = join(root, "wt");
		mkdirSync(mountPoint);
		const imagePath = join(root, "worktree.vhdx");
		writeFileSync(imagePath, "image");
		imageDisk.volumeAt = mountPoint;
		let mounted = true;
		const controller: SnapshotMountController = {
			async mount() {
				imageDisk.volumeAt = mountPoint;
				mounted = true;
			},
			async unmount() {
				imageDisk.volumeAt = undefined;
				mounted = false;
				writeFileSync(join(mountPoint, "written.txt"), "during detach");
				throw new SnapshotError({ code: "busy", message: "detach failed", retryable: true });
			},
			async isMounted() {
				return mounted;
			},
		};

		await assert.rejects(
			withQuiescedImage(
				controller,
				{ imagePath, mountPoint, format: "vhdx-ntfs", chain: "doc", generation: 1, baseId: "base" },
				{ releaseMount: false, keepMountedAfterSave: true, allowDetach: true },
				async () => 1,
			),
			(error) => error instanceof SnapshotError && error.code === "busy",
		);

		assert.deepEqual(readdirSync(mountPoint), [], "the entry under the mount was taken out before mounting again");
		const kept = readdirSync(root).find((name) => name.startsWith(".wt.written-while-detached-"));
		assert.ok(kept, "a side folder holds what was written under the mount");
	});

	test("a full disk that is a whole drive is named by its root", async () => {
		const mock = fakeMounts();
		const { cwd, save, root } = await worktree(mock.controller, "my work");
		mock.mounted.delete(cwd);
		imageDisk.fullUnder = join(root, "images");
		imageDisk.volumeAt = parse(root).root;

		const report = await save({ reason: "manual", keepMounted: true });
		if (report.saved) throw new Error("saved a worktree that was not mounted");
		assert.ok(
			report.error.message.includes(`Free space on ${parse(root).root}, then mount the worktree again`),
			report.error.message,
		);
	});

	test("a full disk that is a volume mounted at a folder is named by that folder, not the drive above it", async () => {
		const mock = fakeMounts();
		const { cwd, save, root } = await worktree(mock.controller, "my work");
		mock.mounted.delete(cwd);
		const volume = join(root, "images");
		imageDisk.fullUnder = volume;
		imageDisk.volumeAt = volume;

		const report = await save({ reason: "manual", keepMounted: true });
		if (report.saved) throw new Error("saved a worktree that was not mounted");
		assert.equal(report.error.code, "not-mounted");
		assert.ok(
			report.error.message.includes(`Free space on the volume mounted at ${volume}, then mount the worktree again`),
			report.error.message,
		);
	});

	test("a save in a released worktree says so and gives the command that mounts it again", async () => {
		const mock = fakeMounts();
		const { cwd, save, generations } = await worktree(mock.controller, "my work");
		mock.mounted.delete(cwd);
		const before = mock.calls.length;

		for (const reason of ["manual", "release"] as const) {
			const report = await save({ reason, keepMounted: true });
			if (report.saved) throw new Error("saved a worktree that was not mounted");
			assert.equal(report.error.code, "not-mounted");
			assert.equal(report.error.retryable, false);
			assert.match(report.error.message, /^The worktree at ".*my work" isn't mounted: a save that released it/u);
			assert.ok(
				report.error.message.endsWith(
					`mount the worktree again with \`atomic snapshots restore --chain doc --into ${quoteShellWord(cwd)}\`, which ` +
						"keeps its unsaved changes.",
				),
				report.error.message,
			);
		}
		assert.deepEqual(mock.calls.slice(before), [], "nothing is mounted over the folder");
		assert.deepEqual(await generations(), []);
	});

	test("a save in a folder that was never a snapshot worktree gives the commands that make one", async () => {
		const mock = fakeMounts();
		const { saveAt, root } = await worktree(mock.controller);
		const plain = join(root, "plain");
		mkdirSync(plain);

		const report = await saveAt(plain);
		if (report.saved) throw new Error("saved a plain folder");
		assert.equal(report.error.code, "not-mounted");
		assert.match(report.error.message, /isn't a snapshot worktree, so there is nothing to save/u);
		assert.match(report.error.message, /`atomic snapshots base create --repo <url>`/u);
		assert.doesNotMatch(report.error.message, /restore --chain/u);
	});

	test("a turn-end save never detaches a worktree whose image folder can't make a quick copy", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xdd);
		const before = mock.calls.length;

		const report = await save({ reason: "turn-end" });
		if (report.saved) throw new Error("a turn-end save detached the worktree");
		assert.equal(report.error.code, "no-quick-copy");
		assert.deepEqual(mock.calls.slice(before), []);
		assert.ok(mock.mounted.has(cwd));
		assert.deepEqual(await generations(), []);
	});

	test("a manual save where the image folder can't make a quick copy detaches the worktree, saves it and mounts it again", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations, quickCopy } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xdd);

		// As the reference's minimal example calls it: no reason, so a manual save.
		let before = mock.calls.length;
		const first = await save({});
		assert.equal(first.saved, true, first.saved ? "" : first.error.message);
		assert.deepEqual(mock.calls.slice(before), ["unmount", "mount"], "detached to save, then mounted again");
		assert.ok(mock.mounted.has(cwd));

		edit(12288, 0xde);
		before = mock.calls.length;
		const second = await save({ reason: "manual" });
		assert.equal(second.saved, true, second.saved ? "" : second.error.message);
		assert.deepEqual(mock.calls.slice(before), ["unmount", "mount"]);
		assert.ok(mock.mounted.has(cwd));
		assert.deepEqual(await generations(), [1, 2]);
	});

	test("a manual save a host checkpoints never detaches the worktree", async () => {
		const mock = fakeMounts({ checkpoint: true });
		const { cwd, edit, save, generations } = await worktree(mock.controller);
		edit(8192, 0xd1);
		const before = mock.calls.length;

		const report = await save({});

		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		assert.deepEqual(mock.calls.slice(before), ["checkpoint"]);
		assert.ok(mock.mounted.has(cwd));
		assert.deepEqual(await generations(), [1]);
	});

	test("a manual save where the image folder makes quick copies keeps the worktree mounted and never detaches it", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations, quickCopy } = await worktree(mock.controller);
		if (!quickCopy) context.skip();
		edit(8192, 0xd2);
		const before = mock.calls.length;

		const report = await save({});

		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		assert.ok(!mock.calls.slice(before).includes("unmount"), mock.calls.slice(before).join(", "));
		assert.ok(mock.mounted.has(cwd));
		assert.deepEqual(await generations(), [1]);
	});

	test("an RPC save_snapshot where the image folder can't make a quick copy saves and mounts the worktree again", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, generations, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const faux = registerFauxProvider();
		const credentials = AuthStorage.inMemory();
		await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(root, "models.json") });
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model,
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			snapshots,
		});
		try {
			const handler = createRpcCommandHandler({
				runtimeHost: { services: { agentDir, cwd } } as never,
				getSession: () => session as never,
				rebindSession: async () => {},
				output: () => {},
				inputForm: {} as never,
			});
			edit(8192, 0xdf);
			const before = mock.calls.length;

			const saved = await handler({ id: "s", type: "save_snapshot" } as never);

			assert.ok(saved?.success && saved.command === "save_snapshot", JSON.stringify(saved));
			assert.equal((saved.data as { generation: number }).generation, 1);
			assert.deepEqual(mock.calls.slice(before), ["unmount", "mount"], "detached to save, then mounted again");
			assert.ok(mock.mounted.has(cwd));
			assert.deepEqual(await generations(), [1]);
		} finally {
			await session.dispose();
			faux.unregister();
		}
	});

	test("an RPC save_snapshot that detaches the worktree stops the session's git watching for it, and starts it again once the worktree is mounted, then or later", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, generations, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		// On Windows a watch on the worktree's .git keeps its volume in use, so the detach would be refused.
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			edit(8192, 0xe1);
			let before = mock.calls.length;

			const saved = await handler({ id: "s", type: "save_snapshot" } as never);

			assert.ok(saved?.success && saved.command === "save_snapshot", JSON.stringify(saved));
			assert.deepEqual(mock.calls.slice(before), ["pause git", "unmount", "mount", "resume git"]);

			// A save that can't mount the worktree again leaves git watching stopped: the folder isn't the worktree.
			edit(12288, 0xe2);
			mock.mountFails.next = true;
			before = mock.calls.length;
			const failed = await handler({ id: "f", type: "save_snapshot" } as never);

			assert.ok(failed !== undefined && !failed.success, JSON.stringify(failed));
			assert.deepEqual(mock.calls.slice(before), ["pause git", "unmount", "mount"]);
			assert.equal(mock.mounted.has(cwd), false);
			assert.deepEqual(await generations(), [1]);

			// Mounted again from a shell, as the failed save says to: the next command starts git watching again. The
			// folder without the image mounted shows none of the worktree's files.
			for (const name of readdirSync(cwd)) rmSync(join(cwd, name), { recursive: true, force: true });
			mock.mountFails.next = false;
			const restored = await restoreSnapshot({
				cwd: dirname(cwd),
				chain: "doc",
				into: cwd,
				snapshots,
				agentDir,
				env: {},
			});
			assert.ok(restored.status === "current" && restored.mountedAgain !== undefined, JSON.stringify(restored));
			assert.ok(mock.mounted.has(cwd));
			assert.equal(mock.calls.at(-1), "mount", "no command has arrived since, so watching is still stopped");
			const listed = await handler({ id: "l", type: "list_snapshots" } as never);
			assert.ok(listed?.success, JSON.stringify(listed));
			await vi.waitFor(() => assert.equal(mock.calls.at(-1), "resume git"), { timeout: 10_000 });

			// Left unmounted again, then mounted by a rollback in the same session: watching starts once it is mounted.
			edit(16384, 0xe3);
			mock.mountFails.next = true;
			const failedAgain = await handler({ id: "f2", type: "save_snapshot" } as never);
			assert.ok(failedAgain !== undefined && !failedAgain.success, JSON.stringify(failedAgain));
			for (const name of readdirSync(cwd)) rmSync(join(cwd, name), { recursive: true, force: true });
			mock.mountFails.next = false;
			before = mock.calls.length;
			const rolledBack = await handler({ id: "r", type: "rollback_snapshot", generation: 1 } as never);

			assert.ok(rolledBack?.success, JSON.stringify(rolledBack));
			assert.deepEqual(mock.calls.slice(before), ["pause git", "mount", "resume git"]);
		} finally {
			await dispose();
		}
	});

	test("an RPC step back into the worktree while a save detaches it waits for the save, and only then starts git watching", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			// The terminal UI's engine stepped out of the worktree to quit, and an RPC save then detaches it.
			engine.child = true;
			process.chdir(cwd);
			const left = await handler({ id: "l", type: "leave_worktree_folder" } as never);
			assert.deepEqual((left as { readonly data?: unknown } | undefined)?.data, { left: true });
			edit(8192, 0xe4);
			let detach = () => {};
			mock.unmountWaits.next = new Promise<void>((resolve) => {
				detach = resolve;
			});
			const before = mock.calls.length;
			const saving = handler({ id: "s", type: "save_snapshot" } as never);
			await vi.waitFor(() => assert.ok(mock.calls.slice(before).includes("unmount")), { timeout: 10_000 });

			// The host asks the engine back while the save is still detaching the worktree.
			const returning = handler({ id: "r", type: "return_to_worktree_folder" } as never);
			await Promise.race([returning, new Promise((resolve) => setTimeout(resolve, 200))]);
			assert.deepEqual(mock.calls.slice(before), ["pause git", "unmount"], "nothing watches it during the detach");
			detach();
			const [saved, back] = await Promise.all([saving, returning]);

			assert.ok(saved?.success, JSON.stringify(saved));
			assert.deepEqual((back as { readonly data?: unknown } | undefined)?.data, { returned: true });
			assert.deepEqual(mock.calls.slice(before), ["pause git", "unmount", "mount", "resume git"]);
			assert.equal(process.cwd(), cwd);
		} finally {
			await dispose();
		}
	});

	test("after an RPC save left the worktree unmounted, the engine stays out of it even when the host's own save didn't detach it", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			engine.child = true;
			process.chdir(cwd);
			const left = await handler({ id: "l", type: "leave_worktree_folder" } as never);
			assert.deepEqual((left as { readonly data?: unknown } | undefined)?.data, { left: true });
			edit(8192, 0xe9);
			mock.mountFails.next = true;
			const failed = await handler({ id: "s", type: "save_snapshot" } as never);
			assert.ok(failed !== undefined && !failed.success, JSON.stringify(failed));
			const before = mock.calls.length;

			const back = await handler({ id: "r", type: "return_to_worktree_folder", detached: false } as never);

			assert.deepEqual((back as { readonly data?: unknown } | undefined)?.data, { returned: false });
			assert.equal(process.cwd(), dirname(cwd));
			assert.deepEqual(mock.calls.slice(before), [], "git watching stays stopped");
		} finally {
			await dispose();
		}
	});

	test("a check that the worktree is mounted again, still running when the next RPC save detaches it, never starts git watching during that save", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			edit(8192, 0xea);
			assert.ok((await handler({ id: "s1", type: "save_snapshot" } as never))?.success);
			edit(12288, 0xeb);
			mock.mountFails.next = true;
			assert.equal((await handler({ id: "f", type: "save_snapshot" } as never))?.success, false);
			mock.mountFails.next = false;
			for (const name of readdirSync(cwd)) rmSync(join(cwd, name), { recursive: true, force: true });
			await restoreSnapshot({ cwd: dirname(cwd), chain: "doc", into: cwd, snapshots, agentDir, env: {} });

			// The next command starts a check that the worktree is mounted again; its answer comes only later.
			let answerCheck = () => {};
			mock.mountCheckWaits.next = new Promise<void>((resolve) => {
				answerCheck = resolve;
			});
			assert.ok((await handler({ id: "l", type: "list_snapshots" } as never))?.success);
			// Meanwhile a save starts and is detaching the worktree.
			edit(16384, 0xec);
			let detach = () => {};
			mock.unmountWaits.next = new Promise<void>((resolve) => {
				detach = resolve;
			});
			const before = mock.calls.length;
			const saving = handler({ id: "s2", type: "save_snapshot" } as never);
			await vi.waitFor(() => assert.ok(mock.calls.slice(before).includes("unmount")), { timeout: 10_000 });

			// The check answers "mounted" while the save is detaching: the save decides.
			answerCheck();
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.deepEqual(mock.calls.slice(before), ["pause git", "unmount"], "nothing watches it during the detach");
			detach();
			const saved = await saving;

			assert.ok(saved?.success, JSON.stringify(saved));
			assert.deepEqual(mock.calls.slice(before), ["pause git", "unmount", "mount", "resume git"]);
		} finally {
			await dispose();
		}
	});

	test("a quit while an RPC save detaches the worktree leaves the engine out of it", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		let detach = () => {};
		try {
			engine.child = true;
			process.chdir(cwd);
			const left = await handler({ id: "l", type: "leave_worktree_folder" } as never);
			assert.deepEqual((left as { readonly data?: unknown } | undefined)?.data, { left: true });
			edit(8192, 0xf1);
			mock.unmountWaits.next = new Promise<void>((resolve) => {
				detach = resolve;
			});
			const before = mock.calls.length;
			const saving = handler({ id: "s", type: "save_snapshot" } as never).catch(() => undefined);
			await vi.waitFor(() => assert.ok(mock.calls.slice(before).includes("unmount")), { timeout: 10_000 });

			// The person quits while the save is detaching the worktree: the engine can't get back in meanwhile.
			const quitting = dispose();
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.equal(process.cwd(), dirname(cwd));
			detach();
			await quitting;
			await saving;
			assert.equal(process.cwd(), dirname(cwd));
		} finally {
			detach();
			await dispose();
		}
	});

	test("an RPC save with a controller that can't say what is mounted stops git watching for the detach, and starts it again when the save worked", async (context) => {
		const mock = fakeMounts({ noMountQuery: true });
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			edit(8192, 0xf2);
			let before = mock.calls.length;
			const saved = await handler({ id: "s", type: "save_snapshot" } as never);

			assert.ok(saved?.success, JSON.stringify(saved));
			assert.deepEqual(mock.calls.slice(before), ["pause git", "unmount", "mount", "resume git"]);

			// A save that couldn't mount it again failed: nothing says the worktree is mounted, so watching stays stopped.
			edit(12288, 0xf3);
			mock.mountFails.next = true;
			before = mock.calls.length;
			const failed = await handler({ id: "f", type: "save_snapshot" } as never);

			assert.ok(failed !== undefined && !failed.success, JSON.stringify(failed));
			assert.deepEqual(mock.calls.slice(before), ["pause git", "unmount", "mount"]);
		} finally {
			await dispose();
		}
	});

	test("an RPC save with a controller that checkpoints the worktree answers without asking what is mounted", async () => {
		const mock = fakeMounts({ checkpoint: true });
		const { cwd, edit, root, snapshots, agentDir } = await worktree(mock.controller);
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			// Once it has checkpointed the worktree, the controller never answers what is mounted.
			const checkpoint = mock.controller.checkpoint!;
			mock.controller.checkpoint = async (context) => {
				const taken = await checkpoint(context);
				mock.mountCheckWaits.next = new Promise<void>(() => {});
				return taken;
			};
			edit(8192, 0xf4);
			const before = mock.calls.length;

			const saved = await Promise.race([
				handler({ id: "s", type: "save_snapshot" } as never),
				new Promise((resolve) => setTimeout(() => resolve("no answer"), 5_000)),
			]);

			assert.ok(
				saved !== "no answer" && (saved as { success?: boolean } | undefined)?.success,
				JSON.stringify(saved),
			);
			assert.ok(!mock.calls.slice(before).includes("pause git"), JSON.stringify(mock.calls.slice(before)));
		} finally {
			await dispose();
		}
	});

	test("an RPC release save stops git watching and leaves it stopped, as it leaves the worktree detached, whatever the controller", async (context) => {
		for (const options of [{ noMountQuery: true }, { checkpoint: true }] as const) {
			const mock = fakeMounts(options);
			const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
			if (quickCopy && !("checkpoint" in options)) context.skip();
			const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
			try {
				edit(8192, 0xf6);
				const before = mock.calls.length;

				const released = await handler({ id: "r", type: "save_snapshot", reason: "release" } as never);

				const calls = mock.calls.slice(before);
				assert.ok(released?.success, JSON.stringify(released));
				assert.equal(mock.mounted.has(cwd), false, JSON.stringify(options));
				assert.equal(calls[0], "pause git", JSON.stringify({ options, calls }));
				assert.equal(calls.at(-1), "unmount", JSON.stringify({ options, calls }));
				assert.ok(!calls.includes("resume git"), JSON.stringify({ options, calls }));
			} finally {
				await dispose();
			}
		}
	});

	test("an RPC fork with newChain false, which restores into the session's folder, runs with git watching stopped", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			edit(8192, 0xf7);
			assert.ok((await handler({ id: "s", type: "save_snapshot" } as never))?.success);
			// Without newChain a fork only copies a stored generation: nothing in the folder changes.
			let before = mock.calls.length;
			await handler({ id: "c", type: "fork_snapshot", chain: "doc-stored" } as never);
			assert.deepEqual(mock.calls.slice(before), []);
			before = mock.calls.length;

			// The fork's restore refuses here, over a worktree on another chain; it is still one that may detach it.
			await handler({ id: "f", type: "fork_snapshot", newChain: false, chain: "doc-copy" } as never);

			const calls = mock.calls.slice(before);
			assert.equal(calls[0], "pause git", JSON.stringify(calls));
			assert.equal(calls.at(-1), "resume git", JSON.stringify(calls));
		} finally {
			await dispose();
		}
	});

	test("a check that the worktree is mounted again that never gets an answer doesn't hold up the next one", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		const realSetTimeout = globalThis.setTimeout;
		try {
			edit(8192, 0xf8);
			assert.ok((await handler({ id: "s1", type: "save_snapshot" } as never))?.success);
			edit(12288, 0xf9);
			mock.mountFails.next = true;
			assert.equal((await handler({ id: "f", type: "save_snapshot" } as never))?.success, false);
			mock.mountFails.next = false;

			// The next command's check asks the controller, which never answers. The 10 seconds Atomic waits for that
			// answer pass at once here.
			const waits = vi
				.spyOn(globalThis, "setTimeout")
				.mockImplementation(((callback: () => void, ms?: number) =>
					realSetTimeout(callback, ms === 10_000 ? 20 : ms)) as typeof setTimeout);
			try {
				mock.mountCheckWaits.next = new Promise<void>(() => {});
				const asked = new Promise<void>((resolve) => {
					mock.mountCheckAsked.next = resolve;
				});
				assert.ok((await handler({ id: "l1", type: "list_snapshots" } as never))?.success);
				await asked;
				await new Promise((resolve) => realSetTimeout(resolve, 100));
			} finally {
				waits.mockRestore();
			}
			for (const name of readdirSync(cwd)) rmSync(join(cwd, name), { recursive: true, force: true });
			await restoreSnapshot({ cwd: dirname(cwd), chain: "doc", into: cwd, snapshots, agentDir, env: {} });
			const before = mock.calls.length;

			assert.ok((await handler({ id: "l2", type: "list_snapshots" } as never))?.success);

			await vi.waitFor(() => assert.deepEqual(mock.calls.slice(before), ["resume git"]), { timeout: 10_000 });
		} finally {
			await dispose();
		}
	});

	test("an RPC fork onto a new chain pauses git watching while automatic snapshots are off, as the fork runs with them on", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			edit(8192, 0xfa);
			assert.ok((await handler({ id: "s", type: "save_snapshot" } as never))?.success);
			const off = await handler({ id: "o", type: "set_snapshots", on: false } as never);
			assert.ok(off?.success, JSON.stringify(off));
			for (const fork of [{ newChain: true }, { newChain: true, fromChain: "doc", chain: "doc-restored" }]) {
				edit(12288, 0xfb);
				const before = mock.calls.length;

				await handler({ id: "f", type: "fork_snapshot", ...fork } as never);

				const calls = mock.calls.slice(before);
				assert.equal(calls[0], "pause git", JSON.stringify({ fork, calls }));
				assert.equal(calls.at(-1), "resume git", JSON.stringify({ fork, calls }));
			}
		} finally {
			await dispose();
		}
	});

	test("an RPC step back sent right after a release save waits for that save, from before it looks up the worktree", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			engine.child = true;
			process.chdir(cwd);
			const left = await handler({ id: "l", type: "leave_worktree_folder" } as never);
			assert.deepEqual((left as { readonly data?: unknown } | undefined)?.data, { left: true });
			edit(8192, 0xfc);
			const before = mock.calls.length;

			const [released, back] = await Promise.all([
				handler({ id: "s", type: "save_snapshot", reason: "release" } as never),
				handler({ id: "r", type: "return_to_worktree_folder" } as never),
			]);

			const calls = mock.calls.slice(before);
			assert.ok(released?.success, JSON.stringify(released));
			assert.equal(calls[0], "pause git", JSON.stringify(calls));
			assert.ok(!calls.includes("resume git"), JSON.stringify(calls));
			// The release left the worktree detached: the engine stays out of the folder.
			assert.deepEqual((back as { readonly data?: unknown } | undefined)?.data, { returned: false });
			assert.equal(process.cwd(), dirname(cwd));
		} finally {
			await dispose();
		}
	});

	test("an RPC step back sent right after a rollback waits for the rollback, from before it looks up the session's chain", async () => {
		const mock = fakeMounts({ checkpoint: true });
		const { cwd, edit, root, snapshots, agentDir } = await worktree(mock.controller);
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			edit(8192, 0xe9);
			assert.ok((await handler({ id: "s1", type: "save_snapshot" } as never))?.success);
			// The host releases the worktree, as on sleep, so the rollback mounts it again.
			edit(12288, 0xea);
			assert.ok((await handler({ id: "s2", type: "save_snapshot", reason: "release" } as never))?.success);
			recordImageDigestOf((await resolveWorktreeStateDir(snapshots.imageDir, cwd)).stateDir);
			for (const name of readdirSync(cwd)) rmSync(join(cwd, name), { recursive: true, force: true });
			engine.child = true;
			process.chdir(cwd);
			const left = await handler({ id: "l", type: "leave_worktree_folder" } as never);
			assert.deepEqual((left as { readonly data?: unknown } | undefined)?.data, { left: true });
			const before = mock.calls.length;

			const [rolledBack, back] = await Promise.all([
				handler({ id: "r", type: "rollback_snapshot", generation: 1 } as never),
				handler({ id: "b", type: "return_to_worktree_folder" } as never),
			]);

			const calls = mock.calls.slice(before);
			assert.ok(rolledBack?.success, JSON.stringify(rolledBack));
			assert.equal(calls[0], "pause git", JSON.stringify(calls));
			// The step back waited for the rollback, which mounted the worktree again: the engine is back in its folder.
			assert.deepEqual((back as { readonly data?: unknown } | undefined)?.data, { returned: true });
			assert.equal(process.cwd(), cwd);
		} finally {
			await dispose();
		}
	});

	test("an RPC save refused because snapshots are off leaves git watching alone", async () => {
		const mock = fakeMounts({ noMountQuery: true });
		const { cwd, root, snapshots, agentDir } = await worktree(mock.controller);
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			assert.ok((await handler({ id: "o", type: "set_snapshots", on: false } as never))?.success);
			const before = mock.calls.length;

			const refused = await handler({ id: "s", type: "save_snapshot" } as never);

			assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
			assert.deepEqual(mock.calls.slice(before), []);
		} finally {
			await dispose();
		}
	});

	test("git watching a failed save left stopped starts again once the worktree is mounted from another image", async (context) => {
		const mock = fakeMounts({ reportsImage: true });
		const { cwd, edit, quickCopy, root, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			edit(8192, 0xe5);
			assert.ok((await handler({ id: "s", type: "save_snapshot" } as never))?.success);
			edit(12288, 0xe8);
			mock.mountFails.next = true;
			const failed = await handler({ id: "f", type: "save_snapshot" } as never);
			assert.ok(failed !== undefined && !failed.success, JSON.stringify(failed));
			mock.mountFails.next = false;
			for (const name of readdirSync(cwd)) rmSync(join(cwd, name), { recursive: true, force: true });

			// Restored from a shell into the same folder, onto an image at another path.
			const otherImage = join(snapshots.imageDir, "restored-elsewhere.img");
			const restored = await restoreSnapshot({
				cwd: dirname(cwd),
				chain: "doc",
				into: cwd,
				imagePath: otherImage,
				force: true,
				snapshots,
				agentDir,
				env: {},
			});
			assert.equal(restored.status, "restored", JSON.stringify(restored));
			assert.equal(mock.images.get(cwd), otherImage);
			const before = mock.calls.length;
			const listed = await handler({ id: "l", type: "list_snapshots" } as never);

			assert.ok(listed?.success, JSON.stringify(listed));
			await vi.waitFor(() => assert.deepEqual(mock.calls.slice(before), ["resume git"]), { timeout: 10_000 });
		} finally {
			await dispose();
		}
	});

	test("an RPC rollback stops git watching while it may detach the worktree, with a controller whose saves never detach it too", async () => {
		const mock = fakeMounts({ checkpoint: true });
		const { cwd, edit, root, snapshots, agentDir } = await worktree(mock.controller);
		const { handler, dispose } = await rpcSession({ root, cwd, agentDir, snapshots, calls: mock.calls });
		try {
			edit(8192, 0xe6);
			assert.ok((await handler({ id: "s1", type: "save_snapshot" } as never))?.success);
			// The host releases the worktree, as on sleep: Atomic keeps no record of the files of a worktree a host's
			// controller mounted, so a rollback into it while it is mounted would refuse without force.
			edit(12288, 0xe7);
			assert.ok((await handler({ id: "s2", type: "save_snapshot", reason: "release" } as never))?.success);
			recordImageDigestOf((await resolveWorktreeStateDir(snapshots.imageDir, cwd)).stateDir);
			// The folder without the image mounted shows none of the worktree's files.
			for (const name of readdirSync(cwd)) rmSync(join(cwd, name), { recursive: true, force: true });
			const before = mock.calls.length;

			const rolledBack = await handler({ id: "r", type: "rollback_snapshot", generation: 1 } as never);

			const calls = mock.calls.slice(before);
			assert.ok(rolledBack?.success, JSON.stringify(rolledBack));
			assert.ok(calls.includes("mount"), JSON.stringify(calls));
			assert.equal(calls[0], "pause git", JSON.stringify(calls));
			assert.equal(calls.at(-1), "resume git", JSON.stringify(calls));
		} finally {
			await dispose();
		}
	});

	test("a release save that does not keep the worktree mounted still leaves it detached", async () => {
		const mock = fakeMounts();
		const { cwd, edit, save, generations } = await worktree(mock.controller);
		edit(8192, 0xee);

		const report = await save({ reason: "release" });
		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		assert.equal(mock.mounted.has(cwd), false);
		assert.deepEqual(await generations(), [1]);
	});

	test("a host that copies the image itself never detaches a worktree kept mounted", async () => {
		const mock = fakeMounts({ checkpoint: true });
		const { cwd, edit, save } = await worktree(mock.controller);
		edit(8192, 0xcc);
		const before = mock.calls.length;

		const report = await save({ reason: "release", keepMounted: true });
		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		assert.ok(mock.mounted.has(cwd));
		assert.deepEqual(mock.calls.slice(before), ["checkpoint"]);
	});
});

describe("a fork of a worktree's local changes, where the image folder can't make a quick copy", () => {
	test("saves by detaching and mounting the worktree again only when asked to, and refuses otherwise", async (context) => {
		const mock = fakeMounts();
		const { cwd, edit, quickCopy, snapshots, agentDir } = await worktree(mock.controller);
		if (quickCopy) context.skip();
		edit(8192, 0xaa);
		const common = { cwd, newChain: true, snapshots, agentDir, env: {} };

		await assert.rejects(
			forkSnapshotInternal({ ...common, chain: "kept-mounted" }),
			(error) => error instanceof SnapshotError && error.code === "no-quick-copy",
		);
		assert.ok(mock.mounted.has(cwd), "the refused fork left the worktree mounted");

		const before = mock.calls.length;
		const forked = await forkSnapshotInternal({ ...common, chain: "detached-to-save", detachToSave: true });
		assert.equal(forked.chain, "detached-to-save");
		assert.equal(forked.generation, 1);
		assert.deepEqual(mock.calls.slice(before), ["unmount", "mount"], "detached for the diff, then mounted again");
		assert.ok(mock.mounted.has(cwd), "the folder is the mounted worktree again");
	});
});
