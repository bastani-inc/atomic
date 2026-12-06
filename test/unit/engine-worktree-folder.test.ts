import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { AgentSessionRuntime } from "../../packages/coding-agent/src/core/agent-session-runtime.ts";
import type { SessionWorktreeFolder } from "../../packages/coding-agent/src/core/agent-session-snapshots.ts";
import type { InlineExtension } from "../../packages/coding-agent/src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.js";
import { createAgentSession } from "../../packages/coding-agent/src/core/sdk.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import type { SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.ts";

const state = vi.hoisted(() => ({
	engine: false,
	marker: undefined as { readonly imagePath: string; readonly chain: string } | undefined,
	mountedImage: undefined as string | undefined,
}));

vi.mock("../../packages/coding-agent/src/utils/interactive-engine-env.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/coding-agent/src/utils/interactive-engine-env.ts")>()),
	isInteractiveEngineChild: () => state.engine,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>()),
	readChainMarker: async () => state.marker,
	// The session opens on the worktree as it is.
	restoreSnapshotInternal: async () => ({
		status: "current",
		snapshotId: "s1",
		chain: "c",
		generation: 1,
		baseId: "b",
	}),
}));

const { leaveWorktreeFolder, returnToWorktreeFolder } = await import(
	"../../packages/coding-agent/src/modes/interactive-engine/engine-folder.ts"
);
const { createRpcCommandHandler } = await import("../../packages/coding-agent/src/modes/rpc/rpc-command-handler.ts");

const startedIn = process.cwd();
const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	await returnToWorktreeFolder();
	process.chdir(startedIn);
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	state.engine = false;
	state.marker = undefined;
	state.mountedImage = undefined;
});

function tempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function worktree(): { readonly parent: string; readonly folder: string; readonly inside: string } {
	const parent = tempDir("atomic-engine-folder-");
	const folder = join(parent, "wt");
	const inside = join(folder, "src");
	mkdirSync(inside, { recursive: true });
	return { parent, folder, inside };
}

/** A worktree whose folder shows its own image while `mounted()` says so. */
function standIn(folder: string, mounted: () => boolean = () => true): SessionWorktreeFolder {
	return { folder, chain: "c", showsWorktreeImage: async () => mounted() };
}

describe("the terminal UI's engine stepping out of the worktree for the last save", () => {
	test("leaves the worktree for the folder that holds it, and comes back once the worktree is mounted again", async () => {
		const { parent, folder, inside } = worktree();
		process.chdir(inside);

		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		assert.equal(process.cwd(), parent);

		assert.equal(await returnToWorktreeFolder(), "back");
		assert.equal(process.cwd(), inside);
	});

	test("a folder in the worktree whose name starts with two dots is in the worktree", async () => {
		const { parent, folder } = worktree();
		const dotted = join(folder, "..cache");
		mkdirSync(dotted);
		process.chdir(dotted);

		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		assert.equal(process.cwd(), parent);
	});

	test("stays put outside the worktree, next to it included, and has nothing to come back to", async () => {
		const { parent, folder } = worktree();
		const sibling = join(parent, "wt-other");
		mkdirSync(sibling);
		for (const outside of [parent, sibling]) {
			process.chdir(outside);
			assert.equal(leaveWorktreeFolder(standIn(folder)), false, outside);
			assert.equal(await returnToWorktreeFolder(), "never-left");
			assert.equal(process.cwd(), outside);
		}
	});

	test("stays put when its session has no snapshot worktree", async () => {
		const { inside } = worktree();
		process.chdir(inside);
		assert.equal(leaveWorktreeFolder(undefined), false);
		assert.equal(process.cwd(), inside);
	});

	test("stays in the folder that holds the worktree when the worktree couldn't be mounted again", async () => {
		const { parent, folder, inside } = worktree();
		process.chdir(inside);
		let mounted = true;
		assert.equal(leaveWorktreeFolder(standIn(folder, () => mounted)), true);
		// The save detached the worktree and couldn't mount it again: the bare folder is there, the worktree isn't.
		mounted = false;

		assert.equal(await returnToWorktreeFolder(), "outside");
		assert.equal(process.cwd(), parent, "nothing the engine does from here on lands in the bare folder");
	});

	test("comes back to the worktree's own folder when the folder it was in inside it is gone", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		rmSync(inside, { recursive: true, force: true });

		assert.equal(await returnToWorktreeFolder(), "back");
		assert.equal(process.cwd(), folder);
	});

	test("stays in the folder that holds the worktree when the worktree's folder is gone", async () => {
		const { parent, folder } = worktree();
		process.chdir(folder);
		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		rmSync(folder, { recursive: true, force: true });

		assert.equal(await returnToWorktreeFolder(), "outside");
		assert.equal(process.cwd(), parent);
	});
});

/** The data of a response that succeeded, or `undefined`. */
function dataOf(response: unknown): unknown {
	const answer = response as { readonly success?: boolean; readonly data?: unknown } | undefined;
	return answer?.success ? answer.data : undefined;
}

describe("the RPC commands that step the engine out of the worktree and back", () => {
	/**
	 * An RPC handler over a session in `cwd` with snapshots on, whose images live in its own folder, and with an
	 * extension that counts the times its shutdown hook runs.
	 */
	async function handlerFor(cwd: string, options: { readonly controllerTellsMounts?: boolean } = {}) {
		const imageDir = tempDir("atomic-engine-folder-images-");
		const agentDir = tempDir("atomic-engine-folder-agent-");
		const mountController: SnapshotMountController = {
			mount: async () => assert.fail("not mounted here"),
			unmount: async () => assert.fail("not detached here"),
			...(options.controllerTellsMounts === false
				? {}
				: {
						mountedImagePath: async (mountPoint: string) => (mountPoint === cwd ? state.mountedImage : undefined),
					}),
		};
		const settingsManager = SettingsManager.inMemory();
		/** The shutdown hooks that ran: `own` for Atomic's own extension, `added` for one the person added. */
		const hooks: string[] = [];
		const recorders: InlineExtension[] = [
			{
				name: "atomic-own",
				bundled: true,
				factory: (atomic) => {
					atomic.on("session_shutdown", () => {
						hooks.push("own");
					});
				},
			},
			(atomic) => {
				atomic.on("session_shutdown", () => {
					hooks.push("added");
				});
			},
		];
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			builtinPackagePaths: [],
			extensionFactories: recorders,
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: getFixtureModel("anthropic", "claude-sonnet-4-5")!,
			settingsManager,
			sessionManager: SessionManager.inMemory(cwd),
			resourceLoader,
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			snapshots: {
				on: true,
				storage: pathToFileURL(tempDir("atomic-engine-folder-store-")).href,
				imageDir,
				mountController,
			},
		});
		let disposed = false;
		const quit = async () => {
			if (disposed) return;
			disposed = true;
			await session.dispose();
		};
		cleanups.push(quit);
		const runtimeHost = Object.create(AgentSessionRuntime.prototype, {
			services: { value: { agentDir } },
		}) as AgentSessionRuntime;
		const handle = createRpcCommandHandler({
			runtimeHost,
			getSession: () => session,
			rebindSession: async () => {},
			output: () => {},
		});
		return { handle, hooks, quit, imagePath: join(imageDir, "worktree.img") };
	}

	test("a process that isn't the terminal UI's engine refuses both and keeps its folder", async () => {
		const { folder, inside } = worktree();
		const { handle, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);

		const leave = await handle({ id: "l", type: "leave_worktree_folder" });
		assert.equal(leave?.success, false);
		assert.equal(process.cwd(), inside);
		const back = await handle({ id: "r", type: "return_to_worktree_folder" });
		assert.equal(back?.success, false);
		assert.equal(process.cwd(), inside);
	});

	test("the engine steps out of its own session's worktree, never a folder the request names", async () => {
		state.engine = true;
		const elsewhere = worktree();
		const notAWorktree = join(elsewhere.parent, "not-a-worktree");
		mkdirSync(notAWorktree);
		const { handle } = await handlerFor(notAWorktree);
		process.chdir(elsewhere.inside);

		const leave = await handle({
			id: "l",
			type: "leave_worktree_folder",
			folder: elsewhere.folder,
		} as unknown as Parameters<typeof handle>[0]);
		assert.deepEqual(dataOf(leave), { left: false });
		assert.equal(process.cwd(), elsewhere.inside);
	});

	test("after a save that mounted the worktree again, the engine comes back and its shutdown hooks run", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, hooks, quit, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		assert.equal(process.cwd(), parent);
		assert.deepEqual(dataOf(await handle({ id: "r", type: "return_to_worktree_folder" })), { returned: true });
		assert.equal(process.cwd(), inside);

		await quit();
		assert.deepEqual([...hooks].sort(), ["added", "own"]);
	});

	test("after a save that couldn't mount the worktree again, the engine stays out and runs only Atomic's own shutdown hooks", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, hooks, quit, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		// The save detached the worktree and couldn't mount it again: the bare folder is there, the worktree isn't.
		state.mountedImage = undefined;
		assert.deepEqual(dataOf(await handle({ id: "r", type: "return_to_worktree_folder" })), { returned: false });
		assert.equal(process.cwd(), parent);

		await quit();
		assert.deepEqual(
			hooks,
			["own"],
			"no added extension's shutdown hook runs from the folder that holds the worktree",
		);
	});

	test("with a mount controller that can't tell what is mounted (a mount helper's), the engine comes back", async () => {
		state.engine = true;
		const { folder, inside } = worktree();
		const { handle, hooks, quit, imagePath } = await handlerFor(folder, { controllerTellsMounts: false });
		state.marker = { imagePath, chain: "c" };
		process.chdir(inside);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		assert.deepEqual(dataOf(await handle({ id: "r", type: "return_to_worktree_folder" })), { returned: true });
		assert.equal(process.cwd(), inside);

		await quit();
		assert.deepEqual([...hooks].sort(), ["added", "own"]);
	});

	test("an engine that left and is never asked back (its host is gone) runs only Atomic's own shutdown hooks", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, hooks, quit, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		assert.equal(process.cwd(), parent);

		await quit();
		assert.deepEqual(hooks, ["own"]);
	});
});
