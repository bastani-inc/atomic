import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AgentSessionEvent, AuthStorage, createAgentSession, ModelRuntime, SessionManager } from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import type { InlineExtension } from "../../packages/coding-agent/src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import type { SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/index.js";

const store = vi.hoisted(() => ({
	order: [] as string[],
	worktree: true,
	/** The image the stand-in mount controller reports at the worktree's folder after the save. */
	mounted: true,
	/** Whether the stand-in save detaches the worktree. */
	detaches: false,
	/** Run by the stand-in save after it detached the worktree (a signal, a controller moving this process). */
	duringSave: undefined as (() => void) | undefined,
	imagePath: "",
	/** The shutdown hooks that ran: `own` for Atomic's own extension, `added` for one the person added. */
	hooks: [] as string[],
	/** Called when the added extension's shutdown hook runs. */
	onAdded: undefined as (() => void) | undefined,
	/** Refusals that stand for Windows naming no program that uses the worktree. */
	unnamedRefusals: new WeakSet<object>(),
	saves: [] as Record<string, unknown>[],
	outcomes: [] as unknown[],
	openOutcome: undefined as unknown,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		isUnnamedHolderRefusal: (error: unknown) =>
			(typeof error === "object" && error !== null && store.unnamedRefusals.has(error)) ||
			actual.isUnnamedHolderRefusal(error),
		// A restore of files that only makes its two saves: before it changes files, and after.
		beginRestoreFiles: async (options: {
			readonly saveCurrent: () => Promise<number>;
			readonly saveResult: () => Promise<number | undefined>;
		}) => [await options.saveCurrent(), await options.saveResult()],
		readChainMarker: async () =>
			store.worktree ? { chain: "c", snapshotId: "previous", imagePath: store.imagePath } : undefined,
		restoreSnapshotInternal: async (...args: Parameters<typeof actual.restoreSnapshotInternal>) =>
			store.openOutcome ?? actual.restoreSnapshotInternal(...args),
		saveSnapshotInternal: async (options: Record<string, unknown> & { readonly onDetached?: () => void }) => {
			store.order.push("save");
			store.saves.push(options);
			// A save that has to detach the worktree (no quick copy, or macOS and Windows) says so as it does.
			if (store.detaches) options.onDetached?.();
			store.duringSave?.();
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
const { beginSessionRestoreFiles, openSessionSnapshots, saveSnapshotAtSessionEnd } = await import(
	"../../packages/coding-agent/src/core/agent-session-snapshots.js"
);
const { readRestoreFilesMarker, resolveWorktreeStateDir, tempOwnerTag, writeChainMarker, writeRestoreFilesMarker } =
	await import("../../packages/coding-agent/src/core/snapshots/markers.js");

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	store.worktree = true;
	store.mounted = true;
	store.detaches = false;
	store.duringSave = undefined;
	store.onAdded = undefined;
	store.hooks = [];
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

/** An extension of Atomic's own and one the person added, each recording when its shutdown hook runs. */
const shutdownRecorders: InlineExtension[] = [
	{
		name: "atomic-own",
		bundled: true,
		factory: (atomic) => {
			atomic.on("session_shutdown", () => {
				store.hooks.push("own");
			});
		},
	},
	(atomic) => {
		atomic.on("session_shutdown", () => {
			store.hooks.push("added");
			store.onAdded?.();
		});
	},
];

async function session(
	options: {
		readonly on?: boolean;
		readonly folder?: string;
		readonly extensions?: readonly InlineExtension[];
		/** A mount helper instead of the stand-in SDK controller: its saves never detach the worktree. */
		readonly mountHelper?: string;
	} = {},
) {
	const cwd = options.folder
		? join(makeTempDir("atomic-session-end-cwd-"), options.folder)
		: makeTempDir("atomic-session-end-cwd-");
	mkdirSync(cwd, { recursive: true });
	const agentDir = makeTempDir("atomic-session-end-agent-");
	const imageDir = makeTempDir("atomic-session-end-images-");
	store.imagePath = join(imageDir, "worktree.img");
	const mountController: SnapshotMountController = {
		mount: async () => assert.fail("the save is a stand-in"),
		unmount: async () => assert.fail("the save is a stand-in"),
		mountedImagePath: async (folder) => (folder === cwd && store.mounted ? store.imagePath : undefined),
	};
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
	const settingsManager = SettingsManager.inMemory();
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		builtinPackagePaths: [],
		extensionFactories: [...(options.extensions ?? [])],
	});
	await resourceLoader.reload();
	const created = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(cwd),
		modelRuntime,
		model,
		tools: [],
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		snapshots: {
			on: options.on ?? true,
			storage: pathToFileURL(makeTempDir("atomic-session-end-store-")).href,
			imageDir,
			...(options.mountHelper ? { mountHelper: options.mountHelper } : { mountController }),
		},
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

	test("on macOS and Windows a restore of files saves before and after it the same way, and on Linux it doesn't", async () => {
		const { session: s, cwd, snapshotEvents } = await session();
		// The save before the restore detached the worktree from under the shell that started Atomic.
		store.outcomes = [{ ...saved(5), forcedWhileInUse: ["zsh (pid 4242)"] }, saved(6)];

		await beginSessionRestoreFiles(s as unknown as Parameters<typeof beginSessionRestoreFiles>[0], { generation: 2 });

		assert.equal(store.saves.length, 2);
		assert.deepEqual(
			store.saves.map((save) => save.reason),
			["manual", "manual"],
			"saves the person asked for, not the end of the session",
		);
		for (const save of store.saves) {
			const letGo = save.forceWhenOnlyHeldBy as readonly number[] | undefined;
			if (process.platform === "darwin" || process.platform === "win32") {
				assert.ok(letGo?.includes(process.pid), "Atomic's own process");
				assert.ok(letGo?.includes(process.ppid), "the process that started it");
			} else {
				assert.equal(letGo, undefined, "Linux saves a busy worktree without detaching it");
			}
		}
		assert.deepEqual(
			snapshotEvents().map((event) => (event.type === "snapshot_saved" ? event.notice : event.type)),
			[
				`Your shell is still in the folder the worktree was detached from to save it; after you quit Atomic, run \`${changeFolderCommand(cwd)}\` to see the worktree again.`,
				undefined,
			],
		);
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
				async returnToWorktreeFolder(detached: boolean) {
					store.order.push(detached ? "return after a detach" : "return");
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
		store.detaches = true;
		const engineOutside = {
			leaveWorktreeFolder: async () => true,
			returnToWorktreeFolder: async (detached: boolean) => {
				assert.equal(detached, true, "the engine is told the save detached the worktree");
				return false;
			},
		};
		const skipped =
			`Atomic can't confirm that the worktree at "${cwd}" is mounted after the save, so it skipped the shutdown hooks of extensions you added. ` +
			"Files those hooks write would land in the folder under the worktree, or next to it. " +
			`To mount the worktree again, run \`${commandInFolder(dirname(cwd), `atomic snapshots restore --chain c --into ${quoteShellWord(cwd)}`)}\`.`;

		const failed = await saveSnapshotAtSessionEnd(s, { engine: engineOutside });
		assert.equal(failed?.shutdownHooksSkipped, skipped);
		assert.equal(failed?.notice, `The worktree snapshot was not saved when the session ended: ${failure} ${skipped}`);

		const savedAnyway = await saveSnapshotAtSessionEnd(s, { engine: engineOutside });
		assert.equal(savedAnyway?.report.saved, true);
		assert.equal(savedAnyway?.shutdownHooksSkipped, skipped);
		assert.equal(savedAnyway?.notice, skipped);
	});

	test("at the end of `atomic -p`, a worktree that isn't mounted after the save runs only Atomic's own shutdown hooks, and says so", async () => {
		const { cwd, session: s } = await session({ extensions: shutdownRecorders });
		const failure = `Nothing was saved: mounting the worktree image again at "${cwd}" after the diff failed (no loop device).`;
		store.outcomes = [
			{ saved: false, omitted: [], error: new SnapshotError({ code: "not-mounted", message: failure }), ms: 1 },
		];
		// The save detached the worktree and couldn't mount it again.
		store.detaches = true;
		store.mounted = false;

		const ended = await saveSnapshotAtSessionEnd(s);
		assert.ok(ended?.shutdownHooksSkipped?.includes("it skipped the shutdown hooks of extensions you added"));
		assert.ok(ended?.shutdownHooksSkipped?.includes("atomic snapshots restore --chain c --into"));

		s.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
		const scope = s.sessionManager.chatRecordScope();
		assert.ok(scope);
		const append = vi.spyOn(scope.store, "append");
		await s.dispose();
		assert.deepEqual(store.hooks, ["own"], "Atomic's own extension's hook runs; the added one's doesn't");
		const lines = append.mock.calls.flatMap(([, , record]) => (record.kind === "line" ? [record.text] : []));
		assert.equal(lines.length, 1, "the session keeps one line saying which hooks were skipped");
		assert.match(lines[0]!, /^Warning: Skipped the shutdown hooks of extensions you added \(<inline:2>\)/);
	});

	/** Quits `s` after a save that detached its worktree and couldn't mount it again, and gives the lines it kept. */
	async function quitUnmounted(s: Awaited<ReturnType<typeof session>>["session"], cwd: string): Promise<string[]> {
		const failure = `Nothing was saved: mounting the worktree image again at "${cwd}" after the diff failed (no loop device).`;
		store.outcomes = [
			{ saved: false, omitted: [], error: new SnapshotError({ code: "not-mounted", message: failure }), ms: 1 },
		];
		store.detaches = true;
		store.mounted = false;
		await saveSnapshotAtSessionEnd(s);
		s.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
		const scope = s.sessionManager.chatRecordScope();
		assert.ok(scope);
		const append = vi.spyOn(scope.store, "append");
		await s.dispose();
		return append.mock.calls.flatMap(([, , record]) => (record.kind === "line" ? [record.text] : []));
	}

	test("a quit that skips added hooks names only the added extensions that have a shutdown hook", async () => {
		const noShutdownHook: InlineExtension = (atomic) => {
			atomic.on("turn_end", () => {});
		};
		const { cwd, session: s } = await session({ extensions: [...shutdownRecorders, noShutdownHook] });
		const lines = await quitUnmounted(s, cwd);
		assert.deepEqual(store.hooks, ["own"]);
		assert.equal(lines.length, 1);
		assert.match(lines[0]!, /^Warning: Skipped the shutdown hooks of extensions you added \(<inline:2>\): /);
	});

	test("a quit with no added extension that has a shutdown hook skips nothing and says nothing about hooks", async () => {
		const { cwd, session: s } = await session({ extensions: [shutdownRecorders[0]!] });
		const lines = await quitUnmounted(s, cwd);
		assert.deepEqual(store.hooks, ["own"]);
		assert.deepEqual(
			lines.filter((line) => line.includes("Skipped the shutdown hooks")),
			[],
		);
	});

	test("while a quit's added hooks are held back, a reload still runs every extension's shutdown hooks", async () => {
		const { cwd, session: s } = await session({ extensions: shutdownRecorders });
		const failure = `Nothing was saved: mounting the worktree image again at "${cwd}" after the diff failed (no loop device).`;
		store.outcomes = [
			{ saved: false, omitted: [], error: new SnapshotError({ code: "not-mounted", message: failure }), ms: 1 },
		];
		store.detaches = true;
		store.mounted = false;
		await saveSnapshotAtSessionEnd(s);
		s.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
		const scope = s.sessionManager.chatRecordScope();
		assert.ok(scope);
		const append = vi.spyOn(scope.store, "append");

		await s.reload();

		assert.deepEqual([...store.hooks].sort(), ["added", "own"], "the reload's shutdown reached both extensions");
		const lines = append.mock.calls.flatMap(([, , record]) => (record.kind === "line" ? [record.text] : []));
		assert.deepEqual(
			lines.filter((line) => line.includes("Skipped the shutdown hooks")),
			[],
			"a reload skips no hook, so it says nothing about skipped hooks",
		);
	});

	test("at the end of `atomic -p`, a save that didn't detach the worktree leaves it as it was: every hook runs, nothing more is said", async () => {
		const { session: s } = await session({ extensions: shutdownRecorders });
		store.outcomes = [saved(11)];
		// Not even asked: a save that kept the worktree mounted (a quick copy, a mount helper) left it as it was.
		store.mounted = false;

		const ended = await saveSnapshotAtSessionEnd(s);
		assert.equal(ended?.shutdownHooksSkipped, undefined);
		assert.equal(ended?.notice, undefined);

		await s.dispose();
		assert.deepEqual([...store.hooks].sort(), ["added", "own"]);
	});

	test("a save that can't detach the worktree (a mount helper's) asks nothing of the engine and holds back no hooks", async () => {
		const { session: s } = await session({
			extensions: shutdownRecorders,
			mountHelper: join(tmpdir(), "no-helper.sock"),
		});
		store.outcomes = [saved(12)];
		const asked: string[] = [];
		const engine = {
			leaveWorktreeFolder: async () => {
				asked.push("leave");
				return true;
			},
			returnToWorktreeFolder: async () => {
				asked.push("return");
				return true;
			},
		};

		const ended = await saveSnapshotAtSessionEnd(s, { engine });
		assert.deepEqual(asked, []);
		assert.equal(ended?.shutdownHooksSkipped, undefined);

		await s.dispose();
		assert.deepEqual([...store.hooks].sort(), ["added", "own"]);
	});

	test("`atomic -p` interrupted after the save detached the worktree runs added hooks only back in the worktree", async () => {
		for (const remounted of [true, false]) {
			const { cwd, session: s } = await session({ extensions: shutdownRecorders });
			const folderBefore = process.cwd();
			store.outcomes = [saved(13)];
			store.detaches = true;
			store.hooks = [];
			let quitting: Promise<void> | undefined;
			store.duringSave = () => {
				// The controller moved this process out of the worktree to detach it; then Ctrl+C.
				process.chdir(dirname(cwd));
				store.mounted = remounted;
				quitting = s.dispose();
			};
			s.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
			const scope = s.sessionManager.chatRecordScope();
			assert.ok(scope);
			const append = vi.spyOn(scope.store, "append");
			const addedRanIn: string[] = [];
			store.onAdded = () => addedRanIn.push(process.cwd());

			await saveSnapshotAtSessionEnd(s);
			await quitting;

			const lines = append.mock.calls.flatMap(([, , record]) => (record.kind === "line" ? [record.text] : []));
			if (remounted) {
				assert.deepEqual([...store.hooks].sort(), ["added", "own"]);
				assert.deepEqual(addedRanIn, [folderBefore], "a fresh folder: the one this process had before the save");
				assert.deepEqual(lines, []);
			} else {
				assert.deepEqual(store.hooks, ["own"]);
				assert.equal(lines.length, 1, "the skip is said");
			}
			process.chdir(folderBefore);
			store.mounted = true;
		}
	});

	test("`atomic -p` gets back into a fresh folder after the worktree is mounted again, even when the controller didn't", async () => {
		const { cwd, session: s } = await session({ extensions: shutdownRecorders });
		const folderBefore = process.cwd();
		store.outcomes = [saved(14)];
		store.detaches = true;
		// A controller that moved this process out and left it there.
		store.duringSave = () => process.chdir(dirname(cwd));

		const ended = await saveSnapshotAtSessionEnd(s);
		assert.equal(ended?.shutdownHooksSkipped, undefined);
		assert.equal(process.cwd(), folderBefore);
	});

	test("at the end of `atomic -p`, a worktree mounted after the save runs every shutdown hook and says nothing more", async () => {
		const { session: s } = await session({ extensions: shutdownRecorders });
		store.outcomes = [saved(10)];
		store.detaches = true;

		const ended = await saveSnapshotAtSessionEnd(s);
		assert.equal(ended?.shutdownHooksSkipped, undefined);
		assert.equal(ended?.notice, undefined);

		await s.dispose();
		assert.deepEqual([...store.hooks].sort(), ["added", "own"]);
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
		const { cwd, session: s, snapshotEvents } = await session({ folder: "my work" });
		store.outcomes = [{ ...saved(5), forcedWhileInUse: ["zsh (pid 2365)"] }];

		const outcome = await saveSnapshotAtSessionEnd(s);

		assert.equal(outcome?.report.saved, true);
		assert.equal(
			outcome?.notice,
			`Your shell is still in the folder the worktree was detached from to save it; run \`${changeFolderCommand(cwd)}\` to see the worktree again.`,
		);
		// Said once, after the screen stopped: the saved event carries no second copy with "after you quit".
		const savedEvents = snapshotEvents().filter((event) => event.type === "snapshot_saved");
		assert.equal(savedEvents.length, 1);
		assert.equal(savedEvents[0]?.type === "snapshot_saved" ? savedEvents[0].notice : "", undefined);
	});

	test("a save short of disk space that also detached the worktree from under its shell says both, one after the other", async () => {
		const { session: s, snapshotEvents } = await session();
		store.outcomes = [
			{
				...saved(5),
				forcedWhileInUse: ["zsh (pid 4242)"],
				lowDiskSpace: { dir: "/images", freeBytes: 1024 ** 3, neededBytes: 2 * 1024 ** 3 },
			},
			saved(6),
		];

		await beginSessionRestoreFiles(s as unknown as Parameters<typeof beginSessionRestoreFiles>[0], { generation: 2 });

		const first = snapshotEvents()[0];
		assert.ok(first?.type === "snapshot_saved");
		const notice = first.notice ?? "";
		assert.ok(notice.startsWith("The disk holding the worktree image (/images) has "), notice);
		assert.match(
			notice,
			/Free up space on that disk\. Your shell is still in the folder the worktree was detached from/u,
		);
	});

	test("a save that found files written into the worktree while it was detached says where they are kept", async () => {
		const { session: s } = await session();
		store.outcomes = [
			{
				...saved(5),
				writtenWhileDetached: {
					keptIn: { folder: "/work/.repo.written-while-detached-Ab12Cd/1", entries: ["build", "notes.md"] },
				},
			},
		];

		const outcome = await saveSnapshotAtSessionEnd(s);

		assert.equal(outcome?.report.saved, true);
		assert.equal(
			outcome?.notice,
			"Files were written into the worktree's folder while the save had the worktree detached, where mounting it again would have hidden them. " +
				'They are kept in "/work/.repo.written-while-detached-Ab12Cd/1", not in the worktree, so saves don\'t include them: build, notes.md. ' +
				(process.platform === "win32"
					? "Look at them with `Get-ChildItem -Force -LiteralPath /work/.repo.written-while-detached-Ab12Cd/1`, "
					: "Look at them with `ls -la /work/.repo.written-while-detached-Ab12Cd/1`, ") +
				"and move what you want to keep into the worktree.",
		);
	});

	test("a save on a worktree whose folder Windows wouldn't make refuse new files says so", async () => {
		const { session: s } = await session();
		store.outcomes = [
			{ ...saved(5), unprotectedFolder: { folder: "C:\\work\\repo", reason: "icacls exited 5: Access is denied." } },
		];

		const outcome = await saveSnapshotAtSessionEnd(s);

		assert.equal(
			outcome?.notice,
			'Windows wouldn\'t make "C:\\work\\repo" refuse new files while the worktree is detached (icacls exited 5: Access is denied.), ' +
				"so a program can still write there while a save has it detached; the save then keeps what it finds beside the worktree and says so.",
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

	test("when Windows names no program that uses the worktree, the notice names Atomic's own process that runs extensions", async () => {
		for (const engine of [undefined, { pid: 4777 }] as const) {
			const { cwd, session: s } = await session({ folder: "my work" });
			const refusal = new SnapshotError({
				code: "busy",
				message: "Windows can't detach the worktree.",
				retryable: true,
			});
			store.unnamedRefusals.add(refusal);
			store.outcomes = [{ saved: false, omitted: [], error: refusal, ms: 1 }];

			const ended = await saveSnapshotAtSessionEnd(
				s,
				engine === undefined
					? {}
					: {
							engine: {
								getReadyEngineChildPid: () => engine.pid,
								leaveWorktreeFolder: async () => true,
								returnToWorktreeFolder: async () => true,
							},
						},
			);

			const pid = engine?.pid ?? process.pid;
			assert.equal(
				ended?.notice,
				"The worktree snapshot was not saved when the session ended: Windows can't detach the worktree. " +
					"No program is named as using the folder. If no shell or editor has it open, an extension running in " +
					`Atomic (pid ${pid}) may be watching a folder in it: stop that extension, or quit Atomic and run ` +
					`\`${commandInFolder(dirname(cwd), `atomic snapshots save --worktree ${quoteShellWord(cwd)}`)}\`.`,
				engine === undefined ? "atomic -p runs its extensions itself" : "the terminal UI's engine runs them",
			);
		}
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

	test("an open that brings the worktree back from storage forgets a stopped restore of files; one that finds it as it was reports it", async () => {
		const cwd = makeTempDir("atomic-open-stopped-restore-cwd-");
		const agentDir = makeTempDir("atomic-open-stopped-restore-agent-");
		const snapshots = {
			on: true,
			storage: pathToFileURL(makeTempDir("atomic-open-stopped-restore-store-")).href,
			imageDir: makeTempDir("atomic-open-stopped-restore-images-"),
		};
		const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, cwd);
		// The worktree's record of its chain, which the stopped restore must belong to.
		await writeChainMarker(stateDir, {
			version: 2,
			chain: "c",
			generation: 3,
			snapshotId: "s3",
			baseId: "b",
			baseRawSha256: "a".repeat(64),
			manifestSha256: "",
			imagePath: join(snapshots.imageDir, "worktree.img"),
		} as Parameters<typeof writeChainMarker>[1]);
		const stopped = {
			version: 1 as const,
			chain: "c",
			targetGeneration: 2,
			previousGeneration: 1,
			startedAt: new Date().toISOString(),
		};
		const open = () =>
			openSessionSnapshots({
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(cwd),
				snapshots,
				signal: undefined,
			});
		const opened = { snapshotId: "s3", chain: "c", generation: 3, baseId: "b" };

		await writeRestoreFilesMarker(stateDir, stopped);
		store.openOutcome = { status: "current", ...opened };
		const current = await open();
		assert.match(current.notice ?? "", /to version 2 stopped part way/u);
		assert.deepEqual(await readRestoreFilesMarker(stateDir), stopped, "kept until the person finishes or goes back");

		store.openOutcome = { status: "restored", ...opened };
		const restored = await open();
		assert.doesNotMatch(restored.notice ?? "", /stopped part way/u);
		assert.equal(await readRestoreFilesMarker(stateDir), undefined, "the files are a saved version, whole");
	});

	test("an open that brought back or verified the worktree names a read-only copy a killed restore left; any other open leaves it alone", async () => {
		const cwd = makeTempDir("atomic-open-leftover-cwd-");
		const agentDir = makeTempDir("atomic-open-leftover-agent-");
		const snapshots = {
			on: true,
			storage: pathToFileURL(makeTempDir("atomic-open-leftover-store-")).href,
			imageDir: makeTempDir("atomic-open-leftover-images-"),
		};
		const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, cwd);
		// A dead restore's copy whose folder isn't a plain folder any more: Atomic won't detach it.
		const staging = join(stateDir, `.atomic-restore-files-2147483640-${await tempOwnerTag()}-AbCdEf`);
		mkdirSync(join(staging, "target"), { recursive: true });
		writeFileSync(join(staging, "target", "files"), "not a folder");
		const open = () =>
			openSessionSnapshots({
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(cwd),
				snapshots,
				signal: undefined,
			});
		const opened = { snapshotId: "s3", chain: "c", generation: 3, baseId: "b" };
		const leftover = `A restore of files that stopped part way left a read-only copy attached at "${join(staging, "target", "files")}" that Atomic couldn't detach: `;

		for (const status of ["restored", "current"] as const) {
			store.openOutcome = { status, ...opened };
			assert.ok((await open()).notice?.includes(leftover), status);
		}
		store.openOutcome = {
			status: "conversation-only",
			why: "error",
			message: "Snapshot storage can't be reached.",
		};
		assert.equal((await open()).notice?.includes("read-only copy") ?? false, false);
		assert.equal(existsSync(join(staging, "target", "files")), true);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an open goes on, saying nothing about copies, when what a killed restore left can't be removed",
		async () => {
			const cwd = makeTempDir("atomic-open-leftover-locked-cwd-");
			const agentDir = makeTempDir("atomic-open-leftover-locked-agent-");
			const snapshots = {
				on: true,
				storage: pathToFileURL(makeTempDir("atomic-open-leftover-locked-store-")).href,
				imageDir: makeTempDir("atomic-open-leftover-locked-images-"),
			};
			const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, cwd);
			const locked = join(stateDir, `.atomic-restore-files-2147483640-${await tempOwnerTag()}-AbCdEf`, "locked");
			mkdirSync(locked, { recursive: true });
			writeFileSync(join(locked, "file"), "stays");
			chmodSync(locked, 0o555);
			cleanups.push(() => chmodSync(locked, 0o755));
			store.openOutcome = { status: "current", snapshotId: "s3", chain: "c", generation: 3, baseId: "b" };

			const result = await openSessionSnapshots({
				cwd,
				agentDir,
				sessionManager: SessionManager.inMemory(cwd),
				snapshots,
				signal: undefined,
			});

			assert.equal(result.report.status, "current");
			assert.equal(result.notice?.includes("read-only copy") ?? false, false);
			assert.equal(existsSync(join(locked, "file")), true);
		},
	);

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

	test("a failed save stays in the session's transcript as one warning line", async () => {
		const { cwd, session: s } = await session();
		const message = `Nothing was saved: mounting the worktree image again at "${cwd}" failed (no loop device).`;
		store.outcomes = [
			{ saved: false, omitted: [], error: new SnapshotError({ code: "not-mounted", message }), ms: 1 },
		];
		s.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
		const scope = s.sessionManager.chatRecordScope();
		assert.ok(scope);
		const append = vi.spyOn(scope.store, "append");

		const outcome = await saveSnapshotAtSessionEnd(s);
		await s.dispose();

		const lines = append.mock.calls.flatMap(([, , record]) => (record.kind === "line" ? [record.text] : []));
		assert.deepEqual(lines, [`Warning: ${outcome?.notice}`]);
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
