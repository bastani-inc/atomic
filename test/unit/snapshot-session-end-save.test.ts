import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AgentSessionEvent, AuthStorage, createAgentSession, ModelRuntime, SessionManager } from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";

const store = vi.hoisted(() => ({
	order: [] as string[],
	worktree: true,
	saves: [] as Record<string, unknown>[],
	outcomes: [] as unknown[],
	openOutcome: undefined as unknown,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		readChainMarker: async () => (store.worktree ? { chain: "c", snapshotId: "previous" } : undefined),
		restoreSnapshotInternal: async (...args: Parameters<typeof actual.restoreSnapshotInternal>) =>
			store.openOutcome ?? actual.restoreSnapshotInternal(...args),
		saveSnapshotInternal: async (options: Record<string, unknown>) => {
			store.order.push("save");
			store.saves.push(options);
			return store.outcomes.shift();
		},
	};
});

vi.mock("../../packages/coding-agent/src/core/tasks/stop-all.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/tasks/stop-all.ts")>();
	return {
		...actual,
		stopAllBackgroundWork: async (...args: Parameters<typeof actual.stopAllBackgroundWork>) => {
			store.order.push("stop background work");
			return await actual.stopAllBackgroundWork(...args);
		},
	};
});

const { SnapshotError, changeFolderCommand, commandInFolder, quoteShellWord } = await import(
	"../../packages/coding-agent/src/core/snapshots/index.js"
);
const { saveSnapshotAtSessionEnd } = await import("../../packages/coding-agent/src/core/agent-session-snapshots.js");

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	store.worktree = true;
	store.saves = [];
	store.outcomes = [];
	store.openOutcome = undefined;
	store.order = [];
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const saved = (generation: number) => ({
	saved: true,
	partial: false,
	snapshotId: `s${generation}`,
	chain: "c",
	generation,
	baseId: "b",
	engine: "content",
	compression: "zstd",
	diffDataBytes: 1,
	uploadedBytes: 1,
	totalBytes: 1,
	unchanged: false,
	omitted: [],
	notPreserved: [],
	ms: 1,
});

async function session(options: { readonly on?: boolean; readonly folder?: string } = {}) {
	const cwd = options.folder
		? join(makeTempDir("atomic-session-end-cwd-"), options.folder)
		: makeTempDir("atomic-session-end-cwd-");
	mkdirSync(cwd, { recursive: true });
	const agentDir = makeTempDir("atomic-session-end-agent-");
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({
		credentials: authStorage,
		modelsPath: join(agentDir, "models.json"),
	});
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const created = await createAgentSession({
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(cwd),
		modelRuntime,
		model,
		tools: [],
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		snapshots: { on: options.on ?? true, storage: pathToFileURL(makeTempDir("atomic-session-end-store-")).href },
	});
	cleanups.push(() => created.session.dispose());
	const events: AgentSessionEvent[] = [];
	cleanups.push(created.session.subscribe((event) => events.push(event)));
	const snapshotEvents = () =>
		events.filter((event) => event.type === "snapshot_save_failed" || event.type === "snapshot_saved");
	return { cwd, session: created.session, snapshotEvents };
}

describe("the save a session makes when its person ends it", () => {
	test("saves the worktree once and keeps it mounted", async () => {
		const { session: s, snapshotEvents } = await session();
		store.outcomes = [saved(3)];
		let announced = 0;

		const outcome = await saveSnapshotAtSessionEnd(s, { onSaving: () => announced++ });

		assert.equal(store.saves.length, 1);
		assert.deepEqual(store.order, ["stop background work", "save"], "the session's background work stops first");
		assert.equal(store.saves[0]?.reason, "release");
		assert.equal(store.saves[0]?.keepMounted, true, "the worktree stays the person's folder after the session");
		assert.equal(announced, 1);
		assert.equal(outcome?.report.saved, true);
		assert.equal(outcome?.notice, undefined);
		assert.deepEqual(
			snapshotEvents().map((event) => event.type),
			["snapshot_saved"],
		);
	});

	test("on macOS and Windows the save lets Atomic and the shells that started it go, and on Linux it doesn't", async () => {
		const { session: s } = await session();
		store.outcomes = [saved(4)];

		await saveSnapshotAtSessionEnd(s);

		const letGo = store.saves[0]?.forceWhenOnlyHeldBy as readonly number[] | undefined;
		if (process.platform === "darwin" || process.platform === "win32") {
			assert.ok(letGo?.includes(process.pid), "Atomic's own process");
			assert.ok(letGo?.includes(process.ppid), "the process that started it");
		} else {
			assert.equal(letGo, undefined, "Linux saves a busy worktree without detaching it");
		}
	});

	test("the terminal UI's engine steps out of the worktree for the save and back in after, also when the save fails", async () => {
		for (const outcome of ["saved", "failed"] as const) {
			const { session: s } = await session();
			store.order = [];
			store.outcomes = [
				outcome === "saved"
					? saved(6)
					: { saved: false, omitted: [], error: new SnapshotError({ code: "busy", message: "Busy." }), ms: 1 },
			];
			const engine = {
				async leaveWorktreeFolder() {
					store.order.push("leave the worktree");
					return true;
				},
				async returnToWorktreeFolder() {
					store.order.push("return");
					return true;
				},
			};

			const ended = await saveSnapshotAtSessionEnd(s, { engine });

			assert.deepEqual(
				store.order,
				["leave the worktree", "stop background work", "save", "return"],
				`when the save ${outcome === "saved" ? "works" : "fails"}`,
			);
			assert.equal(ended?.shutdownHooksSkipped, undefined, "an engine that came back runs its shutdown hooks");
		}
	});

	test("when the worktree couldn't be mounted again, one message says what failed, that shutdown hooks were skipped, and how to mount it", async () => {
		const { cwd, session: s } = await session({ folder: "my work" });
		const failure = `Nothing was saved: mounting the worktree image again at "${cwd}" after the diff failed (no loop device).`;
		store.outcomes = [
			{ saved: false, omitted: [], error: new SnapshotError({ code: "not-mounted", message: failure }), ms: 1 },
			saved(9),
		];
		const engineOutside = {
			leaveWorktreeFolder: async () => true,
			returnToWorktreeFolder: async () => false,
		};
		const mountAgain = `Mount it again with \`${commandInFolder(dirname(cwd), `atomic snapshots restore --chain c --into ${quoteShellWord(cwd)}`)}\`.`;
		const skipped =
			"Extension shutdown hooks were skipped, so nothing they write lands in the folder underneath it or next to it.";

		const failed = await saveSnapshotAtSessionEnd(s, { engine: engineOutside });
		assert.equal(failed?.shutdownHooksSkipped, true);
		assert.equal(
			failed?.notice,
			`The worktree snapshot was not saved when the session ended, and the worktree at "${cwd}" isn't mounted: ${failure} ${skipped} ${mountAgain}`,
		);

		const savedAnyway = await saveSnapshotAtSessionEnd(s, { engine: engineOutside });
		assert.equal(savedAnyway?.report.saved, true);
		assert.equal(savedAnyway?.shutdownHooksSkipped, true);
		assert.equal(
			savedAnyway?.notice,
			`The worktree snapshot was saved, but the worktree at "${cwd}" isn't mounted afterwards. ${skipped} ${mountAgain}`,
		);
	});

	test("an engine that couldn't step out still keeps the worktree in use, and isn't asked to step back", async () => {
		const { session: s } = await session();
		store.outcomes = [saved(7), saved(8)];
		await saveSnapshotAtSessionEnd(s);
		const withoutEngine = store.saves[0]?.forceWhenOnlyHeldBy;

		let returned = false;
		await saveSnapshotAtSessionEnd(s, {
			engine: {
				leaveWorktreeFolder: async () => {
					throw new Error("an engine of an earlier version doesn't know this request");
				},
				returnToWorktreeFolder: async () => {
					returned = true;
					return true;
				},
			},
		});

		assert.equal(store.saves.length, 2, "the save still runs");
		assert.deepEqual(
			store.saves[1]?.forceWhenOnlyHeldBy,
			withoutEngine,
			"the save lets go of no more processes than without an engine, so the engine stops a detach",
		);
		assert.equal(returned, false);
	});

	test("a save that had to detach the worktree from under its shell says how to see the worktree again", async () => {
		const { cwd, session: s } = await session({ folder: "my work" });
		store.outcomes = [{ ...saved(5), forcedWhileInUse: ["zsh (pid 2365)"] }];

		const outcome = await saveSnapshotAtSessionEnd(s);

		assert.equal(outcome?.report.saved, true);
		assert.equal(
			outcome?.notice,
			`Your shell is still in the folder the worktree was detached from to save it; run \`${changeFolderCommand(cwd)}\` to see the worktree again.`,
		);
	});

	test("a worktree programs still use is reported once, with the command that saves it from outside", async () => {
		const { cwd, session: s, snapshotEvents } = await session();
		store.outcomes = [
			{
				saved: false,
				omitted: [],
				error: new SnapshotError({
					code: "busy",
					message: `Cannot unmount "${cwd}" because it is busy. Active processes holding the mount: bash (4242).`,
					retryable: true,
				}),
				ms: 1,
			},
		];

		const outcome = await saveSnapshotAtSessionEnd(s);

		const expected =
			`The worktree snapshot was not saved when the session ended: Cannot unmount "${cwd}" because it is busy. ` +
			"Active processes holding the mount: bash (4242). To save it, leave the worktree in your shell, then run " +
			`\`${commandInFolder(dirname(cwd), `atomic snapshots save --worktree ${cwd}`)}\`.`;
		assert.equal(outcome?.notice, expected);
		const events = snapshotEvents();
		assert.equal(events.length, 1);
		assert.ok(events[0]?.type === "snapshot_save_failed");
		assert.equal(events[0].notice, expected);
	});

	test("the command in the notice works for a worktree whose path has spaces", async () => {
		const { cwd, session: s } = await session({ folder: "my work" });
		store.outcomes = [
			{
				saved: false,
				omitted: [],
				error: new SnapshotError({ code: "busy", message: "Busy.", retryable: true }),
				ms: 1,
			},
		];

		const outcome = await saveSnapshotAtSessionEnd(s);

		assert.ok(
			outcome?.notice?.endsWith(
				`\`${commandInFolder(dirname(cwd), `atomic snapshots save --worktree ${quoteShellWord(cwd)}`)}\`.`,
			),
			outcome?.notice,
		);
	});

	test("a cause the session reported when it opened is not reported again when it ends", async () => {
		const unreachable = new SnapshotError({
			code: "unreachable",
			message: "Snapshot storage can't be reached.",
			retryable: true,
		});
		store.openOutcome = {
			status: "conversation-only",
			why: "error",
			message: unreachable.message,
			error: unreachable,
		};
		const { session: s, snapshotEvents } = await session();
		store.outcomes = [{ saved: false, omitted: [], error: unreachable, ms: 1 }];

		const outcome = await saveSnapshotAtSessionEnd(s);

		assert.equal(store.saves.length, 1, "the save still runs: storage may be back");
		assert.equal(outcome?.report.saved, false);
		assert.equal(outcome?.notice, undefined);
		const events = snapshotEvents();
		assert.equal(events.length, 1);
		assert.ok(events[0]?.type === "snapshot_save_failed");
		assert.equal(events[0].notice, undefined, "no second message for the same cause");
	});

	test("any other failure is reported once as it is", async () => {
		const { cwd, session: s, snapshotEvents } = await session();
		const message = `Nothing was saved: mounting the worktree image again at "${cwd}" failed (no loop device).`;
		store.outcomes = [
			{ saved: false, omitted: [], error: new SnapshotError({ code: "not-mounted", message }), ms: 1 },
		];

		const outcome = await saveSnapshotAtSessionEnd(s);

		assert.equal(outcome?.notice, `The worktree snapshot was not saved when the session ended: ${message}`);
		assert.equal(snapshotEvents().length, 1);
	});

	test("saves nothing, and says nothing, outside a snapshot worktree or with snapshots off", async () => {
		const outside = await session();
		store.worktree = false;
		assert.equal(await saveSnapshotAtSessionEnd(outside.session), undefined);
		assert.deepEqual(outside.snapshotEvents(), []);

		store.worktree = true;
		const off = await session({ on: false });
		assert.equal(await saveSnapshotAtSessionEnd(off.session), undefined);
		assert.deepEqual(off.snapshotEvents(), []);
		assert.equal(store.saves.length, 0);
	});
});
