import assert from "node:assert/strict";
import {
	closeSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
	probeQuickImageCopy,
	quoteShellWord,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import { readChainMarker, resolveWorktreeStateDir } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";

/**
 * While `fullUnder` is set, the file system under that folder reports 5 MiB free, as a full disk does. While
 * `volumeAt` is set, that folder and everything under it is another device, as a volume mounted at a folder is.
 */
const imageDisk = vi.hoisted(() => ({
	fullUnder: undefined as string | undefined,
	volumeAt: undefined as string | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const statfs = (async (...args: Parameters<typeof actual.statfs>) => {
		const real = await actual.statfs(...args);
		const full = imageDisk.fullUnder;
		if (full === undefined || !String(args[0]).startsWith(full)) return real;
		return { ...real, bavail: Math.floor((5 * 1024 * 1024) / Number(real.bsize)) };
	}) as typeof actual.statfs;
	const stat = (async (...args: Parameters<typeof actual.stat>) => {
		const real = await actual.stat(...args);
		const volume = imageDisk.volumeAt;
		if (volume === undefined || !String(args[0]).startsWith(volume)) return real;
		return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { dev: 424242 });
	}) as typeof actual.stat;
	return { ...actual, default: { ...actual, statfs, stat }, statfs, stat };
});

const tempDirs: string[] = [];

afterEach(() => {
	imageDisk.fullUnder = undefined;
	imageDisk.volumeAt = undefined;
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/**
 * A mount hook shaped like the built-in Linux one (it can pause the worktree) that keeps the image in a plain file
 * and records which folders are "mounted".
 */
function fakeMounts(options: { readonly checkpoint?: boolean } = {}) {
	const mounted = new Set<string>();
	const calls: string[] = [];
	const mountFails = { next: false };
	const busy = { holders: undefined as string | undefined };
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
		async mount({ mountPoint }: SnapshotMountContext) {
			calls.push("mount");
			if (mountFails.next) throw new Error("mount: wrong fs type");
			mkdirSync(mountPoint, { recursive: true });
			mounted.add(mountPoint);
		},
		async unmount({ mountPoint }: SnapshotMountContext) {
			calls.push("unmount");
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
			return mounted.has(mountPoint);
		},
		async freeze() {
			calls.push("freeze");
		},
		async thaw() {
			calls.push("thaw");
		},
	};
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
	return { controller, mounted, calls, mountFails, busy };
}

async function worktree(controller: SnapshotMountController, folder = "work") {
	const root = mkdtempSync(join(tmpdir(), "atomic-detach-remount-"));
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
	return { cwd, edit, save, saveAt, generations, quickCopy, root, recordedChain, snapshots, agentDir };
}

const restoreCommand = (cwd: string) => `\`atomic snapshots restore --chain doc --into ${quoteShellWord(cwd)}\``;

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
		assert.match(
			report.error.message,
			/^The worktree at ".*my work" isn't mounted: the disk that holds its image ".*worktree\.[a-z]+" is full \(5(?:\.0)? MiB free\), so writes to the worktree failed and /u,
		);
		assert.ok(
			report.error.message.includes(
				`then mount the worktree again from outside it with \`atomic snapshots restore --chain doc --into ${quoteShellWord(cwd)}\`.`,
			),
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
			// On Windows a watch on the worktree's .git keeps its volume in use, so the detach would be refused.
			const handler = createRpcCommandHandler({
				runtimeHost: { services: { agentDir, cwd } } as never,
				getSession: () => session as never,
				rebindSession: async () => {},
				output: () => {},
				inputForm: {} as never,
				gitWatching: { pause: () => mock.calls.push("pause git"), resume: () => mock.calls.push("resume git") },
			});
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
			await vi.waitFor(() => assert.equal(mock.calls.at(-1), "resume git"));

			// Left unmounted again, then mounted by a rollback in the same session: watching starts once it is mounted.
			edit(16384, 0xe3);
			mock.mountFails.next = true;
			const failedAgain = await handler({ id: "f2", type: "save_snapshot" } as never);
			assert.ok(failedAgain !== undefined && !failedAgain.success, JSON.stringify(failedAgain));
			for (const name of readdirSync(cwd)) rmSync(join(cwd, name), { recursive: true, force: true });
			mock.mountFails.next = false;
			before = mock.calls.length;
			const rolledBack = await handler({ id: "r", type: "rollback_snapshot", to: 1 } as never);

			assert.ok(rolledBack?.success, JSON.stringify(rolledBack));
			assert.deepEqual(mock.calls.slice(before), ["pause git", "mount", "resume git"]);
		} finally {
			await session.dispose();
			faux.unregister();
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
