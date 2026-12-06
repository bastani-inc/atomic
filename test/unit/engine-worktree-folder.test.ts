import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { AgentSession } from "../../packages/coding-agent/src/core/agent-session.ts";
import { AgentSessionRuntime } from "../../packages/coding-agent/src/core/agent-session-runtime.ts";
import type { SessionWorktreeFolder } from "../../packages/coding-agent/src/core/agent-session-snapshots.ts";
import type { SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/index.js";

const state = vi.hoisted(() => ({
	engine: false,
	marker: undefined as { readonly imagePath: string } | undefined,
	mountedImage: undefined as string | undefined,
}));

vi.mock("../../packages/coding-agent/src/utils/interactive-engine-env.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/coding-agent/src/utils/interactive-engine-env.ts")>()),
	isInteractiveEngineChild: () => state.engine,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>()),
	readChainMarker: async () => state.marker,
}));

const { leaveWorktreeFolder, returnToWorktreeFolder } = await import(
	"../../packages/coding-agent/src/modes/interactive-engine/engine-folder.ts"
);
const { createRpcCommandHandler } = await import("../../packages/coding-agent/src/modes/rpc/rpc-command-handler.ts");

const startedIn = process.cwd();
const tempDirs: string[] = [];

afterEach(async () => {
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
	return { folder, showsWorktreeImage: async () => mounted() };
}

describe("the terminal UI's engine stepping out of the worktree for the last save", () => {
	test("leaves the worktree for the folder that holds it, and comes back once the worktree is mounted again", async () => {
		const { parent, folder, inside } = worktree();
		process.chdir(inside);

		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		assert.equal(process.cwd(), parent);

		assert.equal(await returnToWorktreeFolder(), true);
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
			assert.equal(await returnToWorktreeFolder(), false);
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

		assert.equal(await returnToWorktreeFolder(), false);
		assert.equal(process.cwd(), parent, "nothing the engine does from here on lands in the bare folder");
	});

	test("stays in the folder that holds the worktree when the worktree's folder is gone", async () => {
		const { parent, folder } = worktree();
		process.chdir(folder);
		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		rmSync(folder, { recursive: true, force: true });

		assert.equal(await returnToWorktreeFolder(), false);
		assert.equal(process.cwd(), parent);
	});
});

/** The data of a response that succeeded, or `undefined`. */
function dataOf(response: unknown): unknown {
	const answer = response as { readonly success?: boolean; readonly data?: unknown } | undefined;
	return answer?.success ? answer.data : undefined;
}

describe("the RPC commands that step the engine out of the worktree and back", () => {
	/** An RPC handler over a session in `cwd` with snapshots on, whose images live in `imageDir`. */
	function handlerFor(cwd: string) {
		const imageDir = tempDir("atomic-engine-folder-images-");
		const mountController: SnapshotMountController = {
			mount: async () => assert.fail("not mounted here"),
			unmount: async () => assert.fail("not detached here"),
			mountedImagePath: async (mountPoint) => (mountPoint === cwd ? state.mountedImage : undefined),
		};
		const session = Object.create(AgentSession.prototype, {
			_cwd: { value: cwd },
			_storageAgentDir: { value: tempDir("atomic-engine-folder-agent-") },
			_snapshotsOptions: {
				value: {
					on: true,
					storage: pathToFileURL(tempDir("atomic-engine-folder-store-")).href,
					imageDir,
					mountController,
				},
			},
			_rpcSnapshotsOverride: { value: undefined },
		}) as AgentSession;
		const runtimeHost = Object.create(AgentSessionRuntime.prototype, {
			services: { value: { agentDir: "/fixture" } },
		}) as AgentSessionRuntime;
		const handle = createRpcCommandHandler({
			runtimeHost,
			getSession: () => session,
			rebindSession: async () => {},
			output: () => {},
		});
		return { handle, imagePath: join(imageDir, "worktree.img") };
	}

	test("a process that isn't the terminal UI's engine refuses both and keeps its folder", async () => {
		const { folder, inside } = worktree();
		const { handle, imagePath } = handlerFor(folder);
		state.marker = { imagePath };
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
		const { handle } = handlerFor(join(elsewhere.parent, "not-a-worktree"));
		process.chdir(elsewhere.inside);

		const leave = await handle({
			id: "l",
			type: "leave_worktree_folder",
			folder: elsewhere.folder,
		} as unknown as Parameters<typeof handle>[0]);
		assert.deepEqual(dataOf(leave), { left: false });
		assert.equal(process.cwd(), elsewhere.inside);
	});

	test("the engine comes back after a save that mounted the worktree again, and stays out after one that couldn't", async () => {
		state.engine = true;
		for (const remounted of [true, false]) {
			const { parent, folder, inside } = worktree();
			const { handle, imagePath } = handlerFor(folder);
			state.marker = { imagePath };
			state.mountedImage = imagePath;
			process.chdir(inside);

			const leave = await handle({ id: "l", type: "leave_worktree_folder" });
			assert.deepEqual(dataOf(leave), { left: true });
			assert.equal(process.cwd(), parent);

			state.mountedImage = remounted ? imagePath : undefined;
			const back = await handle({ id: "r", type: "return_to_worktree_folder" });
			assert.deepEqual(dataOf(back), { returned: remounted });
			assert.equal(process.cwd(), remounted ? inside : parent);
			process.chdir(startedIn);
		}
	});
});
