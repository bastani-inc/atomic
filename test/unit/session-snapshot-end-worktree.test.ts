import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	SessionManager,
	type SnapshotMountController,
	type SnapshotSdkOptions,
} from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, test, vi } from "vitest";
import type { InlineExtension } from "../../packages/coding-agent/src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";

const stand = vi.hoisted(() => ({
	/** The chain marker of a worktree whose state is kept under `imageDir`; `undefined` for a plain folder. */
	marker: undefined as Record<string, unknown> | undefined,
	imageDir: "",
	/** How many more times the marker can be read before it is gone. */
	markerReads: Number.POSITIVE_INFINITY,
	/** Whether reading the snapshot settings fails. */
	settingsUnreadable: false,
	/** Whether the stand-in save says it detached the worktree. */
	detaches: false,
	outcomes: [] as unknown[],
	saves: [] as Record<string, unknown>[],
	/** The processes that run this session, or a failure to list them. */
	processIds: [] as number[] | Error,
	/** Runs while the stand-in save has the worktree detached. */
	duringSave: undefined as (() => void) | undefined,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		readChainMarker: async (stateDir: string) => {
			if (stand.marker === undefined || !stateDir.startsWith(stand.imageDir) || stand.markerReads <= 0)
				return undefined;
			stand.markerReads -= 1;
			return stand.marker;
		},
		resolveEffectiveSnapshotConfig: async (...args: Parameters<typeof actual.resolveEffectiveSnapshotConfig>) => {
			if (stand.settingsUnreadable) throw new Error("settings.json: Unexpected end of JSON input");
			return actual.resolveEffectiveSnapshotConfig(...args);
		},
		sessionProcessIds: async () => {
			if (stand.processIds instanceof Error) throw stand.processIds;
			return stand.processIds;
		},
		saveSnapshotInternal: async (options: Record<string, unknown> & { readonly onDetached?: () => void }) => {
			stand.saves.push(options);
			if (stand.detaches) options.onDetached?.();
			stand.duringSave?.();
			return stand.outcomes.shift();
		},
	};
});

const { SnapshotError, changeFolderCommand, writtenWhileDetachedNotice, unprotectedFolderNotice } = await import(
	"../../packages/coding-agent/src/core/snapshots/index.js"
);
const { saveSnapshotAtSessionEnd, sessionSnapshotWorktree } = await import(
	"../../packages/coding-agent/src/core/agent-session-snapshots.js"
);

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const realPlatform = process.platform;

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	Object.defineProperty(process, "platform", { configurable: true, value: realPlatform });
	stand.marker = undefined;
	stand.imageDir = "";
	stand.markerReads = Number.POSITIVE_INFINITY;
	stand.settingsUnreadable = false;
	stand.detaches = false;
	stand.outcomes = [];
	stand.saves = [];
	stand.processIds = [];
	stand.duringSave = undefined;
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** Runs the rest of the test as if Atomic ran on `platform`. */
function onPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
}

const saved = (generation: number, more: Record<string, unknown> = {}) => ({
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
	...more,
});

/** A controller for saves that copy the worktree without detaching it, which says whether it is mounted. */
function copyingController(mounted: () => string | undefined = () => undefined): SnapshotMountController {
	return {
		mount: async () => assert.fail("the saves are stand-ins"),
		unmount: async () => assert.fail("the saves are stand-ins"),
		checkpoint: async () => assert.fail("the saves are stand-ins"),
		mountedImagePath: async () => mounted(),
	};
}

interface Opened {
	readonly session: AgentSession;
	readonly cwd: string;
	readonly agentDir: string;
	readonly imagePath: string;
}

/**
 * A session in a snapshot worktree. Snapshots are on through the SDK with `controller`, or with `settings`, through the
 * session's own settings file (and `mountHelper` there) instead.
 */
async function openWorktreeSession(
	options: {
		readonly controller?: SnapshotMountController;
		readonly settings?: boolean;
		readonly mountHelper?: string;
		readonly on?: boolean;
		readonly worktree?: boolean;
		readonly extensions?: readonly InlineExtension[];
		readonly tools?: string[];
	} = {},
): Promise<Opened & { readonly prompt: (responses: ReturnType<typeof fauxAssistantMessage>[]) => Promise<void> }> {
	const cwd = makeTempDir("atomic-end-worktree-cwd-");
	const agentDir = makeTempDir("atomic-end-worktree-agent-");
	const imageDir = makeTempDir("atomic-end-worktree-images-");
	const storage = pathToFileURL(makeTempDir("atomic-end-worktree-store-")).href;
	const imagePath = join(imageDir, "wt-0123456789abcdef01234567", "worktree.img");
	mkdirSync(join(imageDir, "wt-0123456789abcdef01234567"), { recursive: true });
	writeFileSync(imagePath, "image");
	stand.imageDir = imageDir;
	if (options.worktree !== false) stand.marker = { chain: "c", snapshotId: "s1", imagePath };
	const snapshots: SnapshotSdkOptions = {
		on: options.on ?? true,
		storage,
		imageDir,
		...(options.controller ? { mountController: options.controller } : {}),
	};
	if (options.settings) {
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				snapshots: { ...snapshots, ...(options.mountHelper ? { mountHelper: options.mountHelper } : {}) },
			}),
		);
	}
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
	const settingsManager = SettingsManager.create(cwd, agentDir);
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
		tools: options.tools ?? [],
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		...(options.settings ? {} : { snapshots }),
	});
	cleanups.push(() => created.session.dispose());
	const prompt = async (responses: ReturnType<typeof fauxAssistantMessage>[]) => {
		faux.setResponses(responses);
		await created.session.prompt("go");
	};
	return { session: created.session, cwd, agentDir, imagePath, prompt };
}

describe("the snapshot worktree a session saves", () => {
	test("none while snapshots are off, even in a folder that is one", async () => {
		const { session } = await openWorktreeSession({ on: false, controller: copyingController() });
		assert.equal(await sessionSnapshotWorktree(session), undefined);
	});

	test("snapshots set in a settings file: the session's folder and chain", async () => {
		onPlatform("linux");
		const { session, cwd } = await openWorktreeSession({ settings: true });
		const worktree = await sessionSnapshotWorktree(session);
		assert.equal(worktree?.folder, cwd);
		assert.equal(worktree?.chain, "c");
		assert.equal(worktree?.saveMayDetach, false);
	});

	test("an SDK controller that can copy the worktree saves without detaching it; one that can't detaches it", async () => {
		const copying = await openWorktreeSession({ controller: copyingController() });
		assert.equal((await sessionSnapshotWorktree(copying.session))?.saveMayDetach, false);
		const { checkpoint: _checkpoint, ...detaching } = copyingController();
		const plain = await openWorktreeSession({ controller: detaching });
		assert.equal((await sessionSnapshotWorktree(plain.session))?.saveMayDetach, true);
	});

	for (const [platform, mayDetach] of [
		["darwin", true],
		["win32", true],
		["linux", false],
	] as const) {
		test(`Atomic's own controller on ${platform} ${mayDetach ? "detaches" : "doesn't detach"} the worktree to save it`, async () => {
			onPlatform(platform);
			const { session } = await openWorktreeSession({ settings: true });
			assert.equal((await sessionSnapshotWorktree(session))?.saveMayDetach, mayDetach);
		});
	}

	test("a mount helper never detaches the worktree to save it, on macOS either", async () => {
		onPlatform("darwin");
		const { session } = await openWorktreeSession({ settings: true, mountHelper: "/usr/local/bin/mount-helper" });
		assert.equal((await sessionSnapshotWorktree(session))?.saveMayDetach, false);
	});
});

describe("whether the worktree's own image is seen mounted at its folder", () => {
	async function seenMounted(controller: Partial<SnapshotMountController>): Promise<boolean | undefined> {
		const { session } = await openWorktreeSession({
			controller: {
				mount: async () => assert.fail("not mounted here"),
				unmount: async () => assert.fail("not unmounted here"),
				...controller,
			},
		});
		const worktree = await sessionSnapshotWorktree(session);
		return worktree?.showsWorktreeImage();
	}

	test("a controller that names the image mounted there: only the worktree's own image counts", async () => {
		assert.equal(await seenMounted({ mountedImagePath: async () => stand.marker?.imagePath as string }), true);
		assert.equal(
			await seenMounted({
				mountedImagePath: async () => join(stand.imageDir, "wt-0123456789abcdef01234568", "x.img"),
			}),
			false,
		);
		assert.equal(await seenMounted({ mountedImagePath: async () => undefined }), false);
	});

	test("a controller that can only say whether an image is mounted there is asked that", async () => {
		assert.equal(await seenMounted({ isMounted: async () => true }), true);
		assert.equal(await seenMounted({ isMounted: async () => false }), false);
	});

	test("a controller that can tell neither: not seen", async () => {
		assert.equal(await seenMounted({}), false);
	});
});

describe("the save when a person ends the session", () => {
	test("settings that can't be read at the end: nothing is saved", async () => {
		const { session } = await openWorktreeSession({ controller: copyingController() });
		stand.settingsUnreadable = true;
		assert.equal(await saveSnapshotAtSessionEnd(session), undefined);
		assert.equal(stand.saves.length, 0);
	});

	test("a question an extension asked while no turn runs is left open by the save", async () => {
		let asked!: () => void;
		const questionAsked = new Promise<void>((resolve) => {
			asked = resolve;
		});
		let cancelled = false;
		const askOnCommand: InlineExtension = (atomic) => {
			atomic.registerCommand("ask", {
				description: "Asks a question",
				handler: async (_args, ctx) => {
					await ctx.ui.input("Name?").catch(() => undefined);
				},
			});
		};
		const { session } = await openWorktreeSession({ controller: copyingController(), extensions: [askOnCommand] });
		const { noOpUIContext } = await import("../../packages/coding-agent/src/core/extensions/runner-ui.js");
		await session.bindExtensions({
			uiContext: {
				...noOpUIContext,
				input: (_title: string, _placeholder?: string, options?: { signal?: AbortSignal }) => {
					asked();
					return new Promise<string | undefined>((resolve) => {
						options?.signal?.addEventListener(
							"abort",
							() => {
								cancelled = true;
								resolve(undefined);
							},
							{ once: true },
						);
					});
				},
			},
		});
		void session.prompt("/ask").catch(() => {});
		await questionAsked;
		assert.equal(session.isStreaming, false);
		stand.outcomes = [saved(12)];

		const ended = await saveSnapshotAtSessionEnd(session);

		assert.equal(ended?.report.saved, true);
		assert.equal(cancelled, false, "the question is still open");
	});

	test("snapshots set in the session's own settings folder are saved from there", async () => {
		onPlatform("linux");
		const { session } = await openWorktreeSession({ settings: true });
		stand.outcomes = [saved(2)];
		const ended = await saveSnapshotAtSessionEnd(session);
		assert.equal(ended?.report.saved, true);
		assert.equal(stand.saves.length, 1);
	});

	test("a turn still running stops first, then the worktree is saved", async () => {
		let entered!: () => void;
		const running = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const waits: InlineExtension = (atomic) => {
			atomic.registerTool({
				name: "wait",
				label: "Wait",
				description: "Waits until stopped",
				parameters: Type.Object({}),
				async execute(_id, _params, signal) {
					entered();
					await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
					return { content: [{ type: "text", text: "stopped" }], details: {} };
				},
			});
		};
		const { session, prompt } = await openWorktreeSession({
			controller: copyingController(),
			extensions: [waits],
			tools: ["wait"],
		});
		stand.outcomes = [saved(3)];
		const turn = prompt([fauxAssistantMessage([fauxToolCall("wait", {})], { stopReason: "toolUse" })]).catch(
			() => {},
		);
		await running;
		assert.equal(session.isStreaming, true);

		const ended = await saveSnapshotAtSessionEnd(session);
		await turn;

		assert.equal(ended?.report.saved, true);
		assert.equal(stand.saves.length, 1);
	});

	for (const platform of ["darwin", "win32"] as const) {
		test(`on ${platform} the save lets the processes that run the session go`, async () => {
			// Opened on the real platform, so the native module loads for it; the save then runs as on `platform`.
			const { session } = await openWorktreeSession({ controller: copyingController() });
			onPlatform(platform);
			stand.processIds = [4242, 4343];
			stand.outcomes = [saved(4)];
			await saveSnapshotAtSessionEnd(session);
			assert.deepEqual(stand.saves[0]?.forceWhenOnlyHeldBy, [4242, 4343]);
		});
	}

	test("on macOS, when those processes can't be listed, Atomic and the process that started it are let go", async () => {
		const { session } = await openWorktreeSession({ controller: copyingController() });
		onPlatform("darwin");
		stand.processIds = new Error("ps: not found");
		stand.outcomes = [saved(5)];
		await saveSnapshotAtSessionEnd(session);
		assert.deepEqual(stand.saves[0]?.forceWhenOnlyHeldBy, [process.pid, process.ppid]);
	});

	test("on Windows, when those processes can't be listed, only Atomic is let go: the ID of the process that started it may name a later process", async () => {
		const { session } = await openWorktreeSession({ controller: copyingController() });
		onPlatform("win32");
		stand.processIds = new Error("powershell.exe: not found");
		stand.outcomes = [saved(5)];
		await saveSnapshotAtSessionEnd(session);
		assert.deepEqual(stand.saves[0]?.forceWhenOnlyHeldBy, [process.pid]);
	});

	test("on Linux no process is let go", async () => {
		onPlatform("linux");
		const { session } = await openWorktreeSession({ controller: copyingController() });
		stand.processIds = [4242];
		stand.outcomes = [saved(6)];
		await saveSnapshotAtSessionEnd(session);
		assert.equal("forceWhenOnlyHeldBy" in (stand.saves[0] ?? {}), false);
	});

	test("a worktree whose marker is gone by the time the save looks for it is still saved", async () => {
		const { session } = await openWorktreeSession({ controller: copyingController() });
		stand.markerReads = 1;
		stand.outcomes = [saved(7)];
		const ended = await saveSnapshotAtSessionEnd(session);
		assert.equal(ended?.report.saved, true);
		assert.equal(ended?.shutdownHooksSkipped, undefined);
	});

	test("where the save can't detach the worktree, nothing is checked after it", async () => {
		const { session } = await openWorktreeSession({ controller: copyingController(() => undefined) });
		stand.detaches = true;
		stand.outcomes = [saved(8)];
		const ended = await saveSnapshotAtSessionEnd(session);
		assert.equal(ended?.report.saved, true);
		assert.equal(ended?.shutdownHooksSkipped, undefined);
		assert.equal(ended?.notice, undefined);
	});

	test("each thing a save that worked has to tell is one sentence of the notice, in order", async () => {
		const { session, cwd } = await openWorktreeSession({ controller: copyingController() });
		const writtenWhileDetached = { keptIn: { folder: `${cwd}-written-while-saving`, entries: ["notes.md"] } };
		const unprotectedFolder = { folder: cwd, reason: "access denied" };
		stand.outcomes = [saved(9, { forcedWhileInUse: [4242], writtenWhileDetached, unprotectedFolder })];
		const ended = await saveSnapshotAtSessionEnd(session);
		assert.equal(
			ended?.notice,
			[
				`Your shell is still in the folder the worktree was detached from to save it; run \`${changeFolderCommand(cwd)}\` to see the worktree again.`,
				writtenWhileDetachedNotice(writtenWhileDetached),
				unprotectedFolderNotice(cwd, "access denied"),
			].join(" "),
		);
	});
});

describe("the line saying which shutdown hooks a quit skipped", () => {
	const added =
		(name: string): InlineExtension =>
		(atomic) => {
			atomic.on("session_shutdown", () => {});
			void name;
		};
	const own: InlineExtension = {
		name: "atomic-own",
		bundled: true,
		factory: (atomic) => {
			atomic.on("session_shutdown", () => {});
		},
	};

	/** Ends a session in a worktree the save detached and couldn't mount again, and returns the lines it kept. */
	async function quitUnmounted(options: {
		readonly extensions: readonly InlineExtension[];
		readonly beforeQuit?: (session: AgentSession) => Promise<void>;
	}) {
		const { session } = await openWorktreeSession({
			controller: {
				mount: async () => assert.fail("the saves are stand-ins"),
				unmount: async () => assert.fail("the saves are stand-ins"),
				mountedImagePath: async () => undefined,
			},
			extensions: options.extensions,
		});
		stand.detaches = true;
		stand.outcomes = [
			{
				saved: false,
				omitted: [],
				error: new SnapshotError({ code: "not-mounted", message: "Mounting the worktree again failed." }),
				ms: 1,
			},
		];
		const ended = await saveSnapshotAtSessionEnd(session);
		assert.ok(ended?.shutdownHooksSkipped);
		await session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
		await options.beforeQuit?.(session);
		const scope = session.sessionManager.chatRecordScope();
		assert.ok(scope);
		const append = vi.spyOn(scope.store, "append");
		const leaf = session.sessionManager.getLeafId();
		await session.dispose();
		const lines = append.mock.calls.flatMap(([, anchor, record]) =>
			record.kind === "line" ? [{ anchor, text: record.text, level: record.level }] : [],
		);
		return { lines, leaf };
	}

	test("names every added extension whose hooks it skipped, and keeps the line where the conversation is", async () => {
		const { lines, leaf } = await quitUnmounted({ extensions: [own, added("a"), added("b")] });
		assert.equal(lines.length, 1);
		assert.equal(lines[0]?.anchor, leaf);
		assert.equal(lines[0]?.level, "warning");
		assert.match(
			lines[0]?.text ?? "",
			/^Warning: Skipped the shutdown hooks of extensions you added \(<inline:2>, <inline:3>\)/u,
		);
	});

	test("with the conversation moved back to its start, keeps the line before every entry", async () => {
		const { lines } = await quitUnmounted({
			extensions: [own, added("a")],
			beforeQuit: (session) => session.sessionManager.resetLeaf(),
		});
		assert.equal(lines.length, 1);
		assert.equal(lines[0]?.anchor, "");
	});

	test("shows the line on the screen too, as a warning, when one is attached", async () => {
		const shown: [string, string | undefined][] = [];
		await quitUnmounted({
			extensions: [own, added("a")],
			beforeQuit: async (session) => {
				const { noOpUIContext } = await import("../../packages/coding-agent/src/core/extensions/runner-ui.js");
				await session.bindExtensions({
					uiContext: { ...noOpUIContext, notify: (text: string, level?: string) => shown.push([text, level]) },
				});
			},
		});
		assert.equal(shown.length, 1);
		assert.match(shown[0]?.[0] ?? "", /^Skipped the shutdown hooks of extensions you added \(<inline:2>\)/u);
		assert.equal(shown[0]?.[1], "warning");
	});
});

describe("getting back into the worktree after a save that detached it", () => {
	const original = process.cwd();

	// Windows can't remove a folder a process is in, so there the folder can't be gone.
	test.skipIf(process.platform === "win32")(
		"when the folder Atomic was in is gone after the save, it can't confirm the worktree is back",
		async () => {
			const { session } = await openWorktreeSession({
				controller: {
					mount: async () => assert.fail("the saves are stand-ins"),
					unmount: async () => assert.fail("the saves are stand-ins"),
					mountedImagePath: async () => stand.marker?.imagePath as string,
				},
			});
			const before = makeTempDir("atomic-end-folder-before-");
			process.chdir(before);
			cleanups.push(() => process.chdir(original));
			stand.detaches = true;
			stand.duringSave = () => rmSync(before, { recursive: true, force: true });
			stand.outcomes = [saved(10)];

			const ended = await saveSnapshotAtSessionEnd(session);

			assert.equal(ended?.report.saved, true);
			assert.match(ended?.shutdownHooksSkipped ?? "", /it skipped the shutdown hooks of extensions you added/u);
		},
	);

	test("a worktree image that can't be checked counts as not mounted", async () => {
		const { session } = await openWorktreeSession({
			controller: {
				mount: async () => assert.fail("the saves are stand-ins"),
				unmount: async () => assert.fail("the saves are stand-ins"),
				mountedImagePath: async () => stand.marker?.imagePath as string,
			},
		});
		// A marker naming an image outside the image folder is no image of this worktree: checking it fails.
		stand.marker = { chain: "c", snapshotId: "s1", imagePath: join(tmpdir(), "elsewhere", "worktree.img") };
		stand.detaches = true;
		stand.outcomes = [saved(11)];

		const ended = await saveSnapshotAtSessionEnd(session);

		assert.equal(ended?.report.saved, true);
		assert.match(ended?.shutdownHooksSkipped ?? "", /it skipped the shutdown hooks of extensions you added/u);
	});
});
