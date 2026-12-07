import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
	/** While set, the next question what is mounted waits for it before it answers. */
	mountCheckWaits: undefined as Promise<void> | undefined,
	/** Called when the next question what is mounted is asked. */
	onMountCheck: undefined as (() => void) | undefined,
	/** Whether asking the controller what is mounted fails. */
	mountCheckFails: false,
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
const { outsideWorktreeWhileRestoring } = await import(
	"../../packages/coding-agent/src/modes/interactive/interactive-session-routing.ts"
);
const { IsolatedInteractiveRuntime } = await import(
	"../../packages/coding-agent/src/modes/interactive-engine/isolated-runtime.ts"
);

const startedIn = process.cwd();
const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	// A test that leaves the engine outside a worktree that is still there clears the way back here.
	await returnToWorktreeFolder({ checkMount: false });
	process.chdir(startedIn);
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	state.engine = false;
	state.marker = undefined;
	state.mountedImage = undefined;
	state.mountCheckWaits = undefined;
	state.onMountCheck = undefined;
	state.mountCheckFails = false;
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
	return {
		folder,
		chain: "c",
		saveMayDetach: true,
		mayDetach: { save: true, restore: true },
		tellsMount: true,
		showsWorktreeImage: async () => mounted(),
	};
}

describe("the terminal UI's engine stepping out of the worktree for the last save", () => {
	test("leaves the worktree for the folder that holds it, and comes back once the worktree is mounted again", async () => {
		const { parent, folder, inside } = worktree();
		process.chdir(inside);

		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		assert.equal(process.cwd(), parent);

		assert.equal(await returnToWorktreeFolder({ checkMount: true }), "back");
		assert.equal(process.cwd(), inside);
	});

	test("checks that the worktree is mounted from inside it, so it is in the worktree it saw", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		const checkedFrom: string[] = [];
		const worktreeSeen: SessionWorktreeFolder = {
			folder,
			chain: "c",
			saveMayDetach: true,
			mayDetach: { save: true, restore: true },
			tellsMount: true,
			showsWorktreeImage: async () => {
				checkedFrom.push(process.cwd());
				return true;
			},
		};
		assert.equal(leaveWorktreeFolder(worktreeSeen), true);

		assert.equal(await returnToWorktreeFolder({ checkMount: true }), "back");
		assert.deepEqual(checkedFrom, [inside]);
	});

	test("after a save that didn't detach the worktree, goes back without asking whether it is mounted", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		assert.equal(leaveWorktreeFolder(standIn(folder, () => assert.fail("the mount isn't asked about"))), true);

		assert.equal(await returnToWorktreeFolder({ checkMount: false }), "back");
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
			assert.equal(await returnToWorktreeFolder({ checkMount: true }), "never-left");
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

		assert.equal(await returnToWorktreeFolder({ checkMount: true }), "outside");
		assert.equal(process.cwd(), parent, "nothing the engine does from here on lands in the bare folder");

		// Once the worktree is mounted again, a later try gets the engine back in.
		mounted = true;
		assert.equal(await returnToWorktreeFolder({ checkMount: true }), "back");
		assert.equal(process.cwd(), inside);
	});

	test("comes back to the worktree's own folder when the folder it was in inside it is gone", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		rmSync(inside, { recursive: true, force: true });

		assert.equal(await returnToWorktreeFolder({ checkMount: true }), "back");
		assert.equal(process.cwd(), folder);
	});

	test("stays in the folder that holds the worktree when the worktree's folder is gone", async () => {
		const { parent, folder } = worktree();
		process.chdir(folder);
		assert.equal(leaveWorktreeFolder(standIn(folder)), true);
		rmSync(folder, { recursive: true, force: true });

		assert.equal(await returnToWorktreeFolder({ checkMount: true }), "outside");
		assert.equal(process.cwd(), parent);
		mkdirSync(folder);
	});
});

/** The data of a response that succeeded, or `undefined`. */
function dataOf(response: unknown): unknown {
	const answer = response as { readonly success?: boolean; readonly data?: unknown } | undefined;
	return answer?.success ? answer.data : undefined;
}

/**
 * An RPC handler over a session in `cwd` with snapshots on, whose images live in its own folder, and with an
 * extension that counts the times its shutdown hook runs.
 */
/** How the session sees what is mounted: a controller that reports the image mounted at a folder, or one with no way to check. */
type Mounts = "controller" | "controller-without-check" | "atomic-own";

async function handlerFor(
	cwd: string,
	mounts: Mounts = "controller",
	options: { readonly duringAddedShutdown?: () => Promise<void>; readonly withGitWatching?: boolean } = {},
) {
	const imageDir = tempDir("atomic-engine-folder-images-");
	const agentDir = tempDir("atomic-engine-folder-agent-");
	const mountController: SnapshotMountController = {
		mount: async () => assert.fail("not mounted here"),
		unmount: async () => assert.fail("not detached here"),
		...(mounts === "controller"
			? {
					mountedImagePath: async (mountPoint: string) => {
						const asked = state.onMountCheck;
						state.onMountCheck = undefined;
						asked?.();
						const wait = state.mountCheckWaits;
						state.mountCheckWaits = undefined;
						if (wait !== undefined) await wait;
						if (state.mountCheckFails) throw new Error("the mount table can't be read");
						return mountPoint === cwd ? state.mountedImage : undefined;
					},
				}
			: {}),
	};
	const settingsManager = SettingsManager.inMemory();
	/** The shutdown hooks that ran: `own` for Atomic's own extension, `added` for one the person added. */
	const hooks: string[] = [];
	/** The engine's current folder each time the added extension's hook ran. */
	const addedRanIn: string[] = [];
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
			atomic.on("session_shutdown", async () => {
				hooks.push("added");
				addedRanIn.push(process.cwd());
				await options.duringAddedShutdown?.();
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
			...(mounts === "atomic-own" ? {} : { mountController }),
		},
	});
	// The lines the session keeps for the person: a chat record needs a conversation to anchor to.
	session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
	const scope = session.sessionManager.chatRecordScope();
	assert.ok(scope, "the session keeps lines");
	const append = vi.spyOn(scope.store, "append");
	const lines = () =>
		append.mock.calls.flatMap(([, , record]) => (record.kind === "line" ? [`${record.level}: ${record.text}`] : []));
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
	/** What happened to the session's git watching in its folder. */
	const watching: string[] = [];
	/** The session the handler runs commands in: a fork binds another. */
	let bound: typeof session = session;
	const handle = createRpcCommandHandler({
		runtimeHost,
		getSession: () => bound,
		rebindSession: async () => {},
		output: () => {},
		...((options.withGitWatching ?? true)
			? { gitWatching: { pause: () => watching.push("pause"), resume: () => watching.push("resume") } }
			: {}),
	});
	return {
		handle,
		hooks,
		addedRanIn,
		lines,
		watching,
		quit,
		session,
		runtimeHost,
		bindSession: (next: typeof session) => {
			bound = next;
		},
		imagePath: join(imageDir, "worktree.img"),
	};
}

describe("the RPC commands that step the engine out of the worktree and back", () => {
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
		const { handle, hooks, watching, quit, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		assert.equal(process.cwd(), parent);
		assert.deepEqual(watching, ["pause"], "nothing of the engine's watches the worktree during the save");
		assert.deepEqual(dataOf(await handle({ id: "r", type: "return_to_worktree_folder" })), { returned: true });
		assert.equal(process.cwd(), inside);
		assert.deepEqual(watching, ["pause", "resume"]);

		await quit();
		assert.deepEqual([...hooks].sort(), ["added", "own"]);
	});

	test("after a restore from a shell put the worktree on another image, the engine comes back into it, but never into another image", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, watching, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);
		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });

		// An image the worktree's record doesn't name is mounted at its folder: not the worktree.
		const elsewhere = join(dirname(imagePath), "restored-elsewhere.img");
		writeFileSync(elsewhere, "");
		state.mountedImage = elsewhere;
		assert.deepEqual(dataOf(await handle({ id: "r1", type: "return_to_worktree_folder" })), { returned: false });
		assert.equal(process.cwd(), parent);
		assert.deepEqual(watching, ["pause"]);

		// A restore into the folder onto that image: its record now names it.
		state.marker = { imagePath: elsewhere, chain: "c" };
		assert.deepEqual(dataOf(await handle({ id: "r2", type: "return_to_worktree_folder" })), { returned: true });
		assert.equal(process.cwd(), inside);
		assert.deepEqual(watching, ["pause", "resume"]);
	});

	test("after a save that couldn't mount the worktree again, the engine stays out and runs only Atomic's own shutdown hooks", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, hooks, watching, quit, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		// The save detached the worktree and couldn't mount it again: the bare folder is there, the worktree isn't.
		state.mountedImage = undefined;
		assert.deepEqual(dataOf(await handle({ id: "r", type: "return_to_worktree_folder" })), { returned: false });
		assert.equal(process.cwd(), parent);
		assert.deepEqual(watching, ["pause"], "git watching doesn't start again in a folder that isn't the worktree");

		await quit();
		assert.deepEqual(
			hooks,
			["own"],
			"no added extension's shutdown hook runs from the folder that holds the worktree",
		);
	});

	test("with an SDK controller that has no way to check, the engine stays out and says which hooks it skipped", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, hooks, lines, quit, imagePath } = await handlerFor(folder, "controller-without-check");
		state.marker = { imagePath, chain: "c" };
		process.chdir(inside);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		assert.deepEqual(dataOf(await handle({ id: "r", type: "return_to_worktree_folder" })), { returned: false });
		assert.equal(process.cwd(), parent);

		await quit();
		assert.deepEqual(hooks, ["own"]);
		assert.deepEqual(lines(), [
			`warning: Warning: Skipped the shutdown hooks of extensions you added (<inline:2>): Atomic can't confirm that the worktree at "${folder}" is mounted.`,
		]);
	});

	test("with an SDK controller that has no way to check, an engine whose host is gone skips the added hooks and says so", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, hooks, lines, quit, imagePath } = await handlerFor(folder, "controller-without-check");
		state.marker = { imagePath, chain: "c" };
		process.chdir(inside);
		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });

		// The host is gone before anything was detached: the engine can't confirm the worktree is mounted.
		await quit();
		assert.deepEqual(hooks, ["own"]);
		assert.equal(process.cwd(), parent);
		assert.equal(lines().length, 1);
	});

	test.skipIf(process.platform !== "linux")(
		"on Linux, an RPC save with Atomic's own controller stops git watching while it may detach the worktree",
		async () => {
			const { folder } = worktree();
			const { handle, watching, imagePath } = await handlerFor(folder, "atomic-own");
			state.marker = { imagePath, chain: "c" };

			// A manual save where the image folder can't make a quick copy detaches the worktree on Linux too. Here the
			// folder isn't a mounted worktree, so the save stops there, and watching waits until it is mounted.
			await handle({ id: "s", type: "save_snapshot" });

			assert.deepEqual(watching, ["pause"]);
		},
	);

	test("once a quit has started, the engine takes no more snapshot commands, so none detaches the worktree under its shutdown hooks", async () => {
		state.engine = true;
		const { folder, inside } = worktree();
		const sent: { handle?: (command: never) => Promise<unknown>; answer?: unknown } = {};
		const { handle, hooks, quit, imagePath } = await handlerFor(folder, "controller", {
			duringAddedShutdown: async () => {
				sent.answer = await sent.handle?.({ id: "s", type: "save_snapshot" } as never);
			},
		});
		sent.handle = handle as never;
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);
		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });

		await quit();

		assert.deepEqual([...hooks].sort(), ["added", "own"]);
		const answer = sent.answer as { readonly success?: boolean; readonly error?: string } | undefined;
		assert.equal(answer?.success, false, JSON.stringify(answer));
		assert.match(String(answer?.error), /quitting/u);
	});

	test("a step back still checking the mount when a quit starts leaves the quit's decision alone", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, hooks, watching, quit, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);
		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		let answer = () => {};
		state.mountCheckWaits = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const asked = new Promise<void>((resolve) => {
			state.onMountCheck = resolve;
		});
		const back = handle({ id: "r", type: "return_to_worktree_folder" });
		await asked;

		// The quit finds the step back under way, so the engine stays out and only Atomic's own hooks run.
		await quit();
		answer();

		assert.deepEqual(dataOf(await back), { returned: false });
		assert.equal(process.cwd(), parent, "the engine left the folder again");
		assert.deepEqual(hooks, ["own"]);
		assert.deepEqual(watching, ["pause"]);
	});

	test("a step back whose mount check never gets an answer gives up, stays out, and lets the next one through", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, watching, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);
		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		// The 10 seconds Atomic waits for that answer pass at once here.
		const realSetTimeout = globalThis.setTimeout;
		const waits = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation(((callback: () => void, ms?: number) =>
				realSetTimeout(callback, ms === 10_000 ? 20 : ms)) as typeof setTimeout);
		try {
			state.mountCheckWaits = new Promise<void>(() => {});
			const first = await Promise.race([
				handle({ id: "r1", type: "return_to_worktree_folder" }),
				new Promise((resolve) => realSetTimeout(() => resolve("no answer"), 5_000)),
			]);
			assert.deepEqual(dataOf(first), { returned: false });
			assert.equal(process.cwd(), parent);

			assert.deepEqual(dataOf(await handle({ id: "r2", type: "return_to_worktree_folder" })), { returned: true });
			assert.equal(process.cwd(), inside);
			assert.deepEqual(watching, ["pause", "resume"]);
		} finally {
			waits.mockRestore();
		}
	});

	test("a step out that arrives while a step back is still checking the mount waits for it, so the step back can't undo it", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, watching, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);
		assert.deepEqual(dataOf(await handle({ id: "l1", type: "leave_worktree_folder" })), { left: true });
		let answer = () => {};
		state.mountCheckWaits = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const asked = new Promise<void>((resolve) => {
			state.onMountCheck = resolve;
		});
		const back = handle({ id: "r1", type: "return_to_worktree_folder" });
		await asked;

		// The host steps the engine out again while the step back still waits for the mount: the step out waits too.
		const leftAgain = handle({ id: "l2", type: "leave_worktree_folder" });
		const leftFirst = await Promise.race([
			leftAgain.then(() => true),
			new Promise((resolve) => setTimeout(() => resolve(false), 200)),
		]);
		assert.equal(leftFirst, false, "the step out waited for the step back");
		answer();

		assert.deepEqual(dataOf(await back), { returned: true });
		assert.deepEqual(dataOf(await leftAgain), { left: true });
		assert.equal(process.cwd(), parent);
		assert.deepEqual(watching, ["pause", "resume", "pause"]);
		// The second step out is the one in force: the next step back brings the engine in again.
		assert.deepEqual(dataOf(await handle({ id: "r2", type: "return_to_worktree_folder" })), { returned: true });
		assert.equal(process.cwd(), inside);
	});

	test('an engine whose "come back" request never arrives gets back into the worktree itself before the hooks run', async () => {
		state.engine = true;
		for (const after of ["mounted again", "not mounted", "mounted, but its folder is gone"] as const) {
			const { parent, folder, inside } = worktree();
			const { handle, hooks, addedRanIn, lines, quit, imagePath } = await handlerFor(folder);
			state.marker = { imagePath, chain: "c" };
			state.mountedImage = imagePath;
			process.chdir(inside);
			assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });

			// The save is over and the host is gone: the engine has only what it sees when it quits.
			state.mountedImage = after === "not mounted" ? undefined : imagePath;
			if (after === "mounted, but its folder is gone") rmSync(folder, { recursive: true, force: true });
			await quit();

			if (after === "mounted again") {
				assert.deepEqual([...hooks].sort(), ["added", "own"], after);
				assert.deepEqual(addedRanIn, [inside], "the added extension's hook runs back in the worktree");
				assert.deepEqual(lines(), []);
			} else {
				assert.deepEqual(hooks, ["own"], after);
				assert.equal(process.cwd(), parent, after);
				assert.equal(lines().length, 1, after);
			}
			if (after === "mounted, but its folder is gone") mkdirSync(folder);
			process.chdir(startedIn);
		}
	});

	test("restoring files stops the session's git watching while it runs, and a move without a restore doesn't", async () => {
		const { folder } = worktree();
		const { handle, watching, session, runtimeHost, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		const seen: string[] = [];
		const see = (command: string) => seen.push(`${command}: ${watching.join(" ")}`);
		const report = {
			status: "already-current",
			generation: 1,
			previousGeneration: 1,
			differences: [],
			programs: [],
			ms: 0,
		};
		let asked: unknown;
		Object.assign(session.snapshots, {
			restoreFiles: async (options: unknown) => {
				asked = options;
				see("restore_files");
				return report;
			},
		});
		vi.spyOn(session, "navigateTree").mockImplementation(async (_target, options) => {
			see(options?.restoreFiles ? "navigate_tree restoring" : "navigate_tree");
			return { cancelled: false };
		});
		Object.defineProperty(runtimeHost, "fork", {
			value: async (_entryId: string, options?: { readonly restoreFiles?: boolean }) => {
				see(options?.restoreFiles ? "fork restoring" : "fork");
				return { cancelled: false };
			},
		});

		for (const command of [
			{ id: "1", type: "restore_files", generation: 4 },
			{ id: "2", type: "navigate_tree", targetId: "e", options: { restoreFiles: true } },
			{ id: "3", type: "navigate_tree", targetId: "e" },
			{ id: "4", type: "fork", entryId: "e", restoreFiles: true },
			{ id: "5", type: "fork", entryId: "e" },
		] as const) {
			assert.equal(((await handle(command)) as { success?: boolean } | undefined)?.success, true, command.type);
		}

		assert.deepEqual(asked, { generation: 4, surface: "rpc" });
		assert.deepEqual(seen, [
			"restore_files: pause",
			"navigate_tree restoring: pause resume pause",
			"navigate_tree: pause resume pause resume",
			"fork restoring: pause resume pause resume pause",
			"fork: pause resume pause resume pause resume",
		]);

		// A restore that leaves the worktree unmounted leaves watching stopped, as a save that does so leaves it.
		watching.length = 0;
		Object.assign(session.snapshots, {
			restoreFiles: async () => {
				state.mountedImage = undefined;
				return report;
			},
		});
		await handle({ id: "6", type: "restore_files", generation: 1 });
		assert.deepEqual(watching, ["pause"]);
	});

	test("a fork that restores files and leaves the worktree unmounted keeps watching stopped for the new session until it is mounted", async () => {
		const { folder } = worktree();
		const { handle, watching, session, runtimeHost, bindSession, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		Object.defineProperty(runtimeHost, "fork", {
			value: async () => {
				// The fork's own session, in the same worktree, takes over; the restore's last save couldn't mount it again.
				bindSession(Object.create(session) as typeof session);
				state.mountedImage = undefined;
				return {
					cancelled: false,
					filesRestoreError: { code: "not-mounted", message: "The worktree isn't mounted again." },
				};
			},
		});

		const forked = await handle({ id: "f", type: "fork", entryId: "e", restoreFiles: true });
		assert.equal((forked as { success?: boolean } | undefined)?.success, true);
		assert.deepEqual(watching, ["pause"]);

		// The next command asks whether the worktree, as the new session sees it, is mounted: it isn't.
		const asked = new Promise<void>((resolve) => {
			state.onMountCheck = resolve;
		});
		await handle({ id: "1", type: "leave_worktree_folder" });
		await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, 2_000))]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(watching, ["pause"], "watching stays stopped while the worktree is unmounted");

		// Mounted again (from a shell, say): the next command starts watching.
		state.mountedImage = imagePath;
		await handle({ id: "2", type: "leave_worktree_folder" });
		await vi.waitFor(() => assert.deepEqual(watching, ["pause", "resume"]), { timeout: 10_000 });
	});

	test("a process that isn't the terminal UI's engine says why it refuses each", async () => {
		const { folder } = worktree();
		const { handle } = await handlerFor(folder);

		assert.deepEqual(await handle({ id: "l", type: "leave_worktree_folder" }), {
			id: "l",
			type: "response",
			command: "leave_worktree_folder",
			success: false,
			error: "Leaving the worktree folder requires an interactive host",
		});
		assert.deepEqual(await handle({ id: "r", type: "return_to_worktree_folder" }), {
			id: "r",
			type: "response",
			command: "return_to_worktree_folder",
			success: false,
			error: "Returning to the worktree folder requires an interactive host",
		});
	});

	test("an engine whose session has no snapshot worktree keeps watching git", async () => {
		state.engine = true;
		const { parent } = worktree();
		const notAWorktree = join(parent, "not-a-worktree");
		mkdirSync(notAWorktree);
		const { handle, watching } = await handlerFor(notAWorktree);
		process.chdir(notAWorktree);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: false });
		assert.deepEqual(watching, []);
	});

	test("an engine already outside its worktree stays put and keeps every shutdown hook", async () => {
		state.engine = true;
		const { parent, folder } = worktree();
		const { handle, hooks, quit, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(parent);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: false });
		assert.equal(process.cwd(), parent);

		state.mountedImage = undefined;
		await quit();
		assert.deepEqual([...hooks].sort(), ["added", "own"]);
	});

	test("after a save that didn't detach the worktree, the engine goes back without asking whether it is mounted", async () => {
		state.engine = true;
		const { folder, inside } = worktree();
		const { handle, watching, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);
		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });

		// Asked now, the mount would look gone: a save that didn't detach the worktree has nothing to check.
		state.mountedImage = undefined;
		assert.deepEqual(dataOf(await handle({ id: "r", type: "return_to_worktree_folder", detached: false })), {
			returned: true,
		});
		assert.equal(process.cwd(), inside);
		assert.deepEqual(watching, ["pause", "resume"]);
	});

	test("an engine with no git watching to stop still steps out of the worktree and back", async () => {
		state.engine = true;
		const { parent, folder, inside } = worktree();
		const { handle, imagePath } = await handlerFor(folder, "controller", { withGitWatching: false });
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		process.chdir(inside);

		assert.deepEqual(dataOf(await handle({ id: "l", type: "leave_worktree_folder" })), { left: true });
		assert.equal(process.cwd(), parent);
		assert.deepEqual(dataOf(await handle({ id: "r", type: "return_to_worktree_folder" })), { returned: true });
		assert.equal(process.cwd(), inside);
	});
});

describe("the terminal UI stepping out of the worktree while files are restored", () => {
	/** A terminal UI over the session in `folder`, its session run by an engine process or in its own. */
	async function terminalUi(folder: string, runs: "engine" | "in-process") {
		const { session, imagePath } = await handlerFor(folder);
		state.marker = { imagePath, chain: "c" };
		state.mountedImage = imagePath;
		const watching: string[] = [];
		const warnings: string[] = [];
		const mode = {
			session,
			runtimeHost: Object.create(
				runs === "engine" ? IsolatedInteractiveRuntime.prototype : AgentSessionRuntime.prototype,
			) as AgentSessionRuntime,
			footerDataProvider: {
				pauseGitWatching: () => watching.push("pause"),
				resumeGitWatching: () => watching.push("resume"),
			},
			showWarning: (text: string) => warnings.push(text),
		};
		return { mode: mode as unknown as Parameters<typeof outsideWorktreeWhileRestoring>[0], watching, warnings };
	}

	test("with an engine running the session, it waits outside the worktree and goes back once it is mounted again", async () => {
		const { parent, folder, inside } = worktree();
		process.chdir(inside);
		const { mode, watching, warnings } = await terminalUi(folder, "engine");

		const during = await outsideWorktreeWhileRestoring(mode, async () => ({
			in: process.cwd(),
			watching: [...watching],
		}));

		assert.deepEqual(during, { in: parent, watching: ["pause"] });
		assert.equal(process.cwd(), inside);
		assert.deepEqual(watching, ["pause", "resume"]);
		assert.deepEqual(warnings, []);
	});

	test("goes back in also when the restore fails", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		const { mode, watching } = await terminalUi(folder, "engine");

		await assert.rejects(
			outsideWorktreeWhileRestoring(mode, async () => {
				throw new Error("refused");
			}),
			/refused/u,
		);

		assert.equal(process.cwd(), inside);
		assert.deepEqual(watching, ["pause", "resume"]);
	});

	test("stays outside a worktree that isn't mounted again, and says how to mount it", async () => {
		const { parent, folder, inside } = worktree();
		process.chdir(inside);
		const { mode, watching, warnings } = await terminalUi(folder, "engine");

		await outsideWorktreeWhileRestoring(mode, async () => {
			state.mountedImage = undefined;
		});

		assert.equal(process.cwd(), parent, "nothing the terminal UI does lands in the bare folder");
		assert.deepEqual(watching, ["pause"]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /can't confirm that the worktree at ".*" is mounted again after restoring files/u);
		assert.match(warnings[0]!, /atomic snapshots restore --chain c --into /u);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"when it can't step out, nothing is restored and git watching starts again",
		async () => {
			const { parent, folder, inside } = worktree();
			process.chdir(inside);
			const { mode, watching } = await terminalUi(folder, "engine");
			chmodSync(parent, 0o000);
			cleanups.push(async () => chmodSync(parent, 0o700));
			let restored = false;

			await assert.rejects(
				outsideWorktreeWhileRestoring(mode, async () => {
					restored = true;
				}),
				(error: NodeJS.ErrnoException) => error.code === "EACCES",
			);

			assert.equal(restored, false);
			assert.deepEqual(watching, ["pause", "resume"]);
		},
	);

	test("with the session in its own process, it stays in its folder, which the session's saves step out of", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		const { mode, watching } = await terminalUi(folder, "in-process");

		const during = await outsideWorktreeWhileRestoring(mode, async () => process.cwd());

		assert.equal(during, inside);
		assert.deepEqual(watching, ["pause", "resume"]);
	});

	test("with the session in its own process, a worktree that isn't mounted again afterwards gets the mount command too", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		const { mode, watching, warnings } = await terminalUi(folder, "in-process");

		await outsideWorktreeWhileRestoring(mode, async () => {
			state.mountedImage = undefined;
		});

		assert.deepEqual(watching, ["pause"]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /atomic snapshots restore --chain c --into /u);
	});

	test("when Atomic can't check that the worktree is mounted again, it gives the mount command and leaves git watching off", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		const { mode, watching, warnings } = await terminalUi(folder, "in-process");

		await outsideWorktreeWhileRestoring(mode, async () => {
			state.mountCheckFails = true;
		});

		assert.deepEqual(watching, ["pause"]);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /can't confirm that the worktree at .* is mounted again/u);
	});

	test("a move that restored nothing and left the worktree unmounted still gets the mount command once", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		const { mode, warnings } = await terminalUi(folder, "engine");

		await outsideWorktreeWhileRestoring(mode, async () => {
			state.mountedImage = undefined;
			return { cancelled: false };
		});

		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /atomic snapshots restore --chain c --into /u);
	});

	test("a restore that failed because the worktree isn't mounted gets no second line about it", async () => {
		const { parent, folder, inside } = worktree();
		process.chdir(inside);
		const { mode, watching, warnings } = await terminalUi(folder, "engine");

		const result = await outsideWorktreeWhileRestoring(mode, async () => {
			state.mountedImage = undefined;
			return {
				cancelled: false,
				filesRestoreError: { code: "not-mounted", message: "Nothing was saved: mounting it again failed." },
			};
		});

		assert.equal(result.filesRestoreError?.code, "not-mounted");
		assert.deepEqual(warnings, []);
		assert.deepEqual(watching, ["pause"], "no git watching in a folder the worktree isn't mounted at");
		assert.equal(process.cwd(), parent);
	});

	test("a restore that failed for another reason, leaving the worktree unmounted, still gets the mount command once", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		const { mode, warnings } = await terminalUi(folder, "engine");

		await outsideWorktreeWhileRestoring(mode, async () => {
			state.mountedImage = undefined;
			return {
				cancelled: false,
				filesRestoreError: { code: "base-unavailable", message: "A stored object is missing." },
			};
		});

		assert.equal(warnings.length, 1);
		assert.match(warnings[0]!, /can't confirm that the worktree at ".*" is mounted again after restoring files/u);
		assert.match(warnings[0]!, /atomic snapshots restore --chain c --into /u);
	});

	test("in a folder that isn't a snapshot worktree, nothing changes", async () => {
		const { folder, inside } = worktree();
		process.chdir(inside);
		const { mode, watching } = await terminalUi(folder, "engine");
		state.marker = undefined;

		const during = await outsideWorktreeWhileRestoring(mode, async () => process.cwd());

		assert.equal(during, inside);
		assert.deepEqual(watching, []);
	});
});
