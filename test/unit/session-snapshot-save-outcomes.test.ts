import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	type AgentSessionEvent,
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	SessionManager,
	type SnapshotMountController,
} from "@bastani/atomic";
import { fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";

const stand = vi.hoisted(() => ({
	/** What each save returns, in order; a function throws or computes it. */
	outcomes: [] as unknown[],
	/** Every save's options. */
	saves: [] as Record<string, unknown>[],
	/** Every status and head lookup's options. */
	lookups: [] as Record<string, unknown>[],
	/** The chain marker of the session's folder. */
	marker: undefined as Record<string, unknown> | undefined,
	/** Whether reading the snapshot settings fails. */
	settingsUnreadable: false,
	/** Whether reading the snapshot settings fails from the next save on. */
	settingsUnreadableAfterSave: false,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		turnEndSnapshotSupport: async () => ({ supported: true }),
		readChainMarker: async () => stand.marker,
		resolveEffectiveSnapshotConfig: async (...args: Parameters<typeof actual.resolveEffectiveSnapshotConfig>) => {
			if (stand.settingsUnreadable) throw new Error("settings.json: Unexpected end of JSON input");
			return actual.resolveEffectiveSnapshotConfig(...args);
		},
		saveSnapshotInternal: async (options: Record<string, unknown>) => {
			stand.saves.push(options);
			if (stand.settingsUnreadableAfterSave) stand.settingsUnreadable = true;
			const outcome = stand.outcomes.shift();
			return typeof outcome === "function" ? outcome() : outcome;
		},
		snapshotStatusInternal: async (options: Record<string, unknown>) => {
			stand.lookups.push({ lookup: "status", ...options });
			return { on: true, active: true };
		},
		snapshotHeadInternal: async (options: Record<string, unknown>) => {
			stand.lookups.push({ lookup: "head", ...options });
			return { status: "none" };
		},
	};
});

const { SnapshotError, SNAPSHOT_POINTER_CUSTOM_TYPE } = await import(
	"../../packages/coding-agent/src/core/snapshots/index.js"
);
const { saveSnapshotAtSessionEnd } = await import("../../packages/coding-agent/src/core/agent-session-snapshots.js");
const { createRpcCommandHandler } = await import("../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js");

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	stand.outcomes = [];
	stand.saves = [];
	stand.lookups = [];
	stand.marker = undefined;
	stand.settingsUnreadable = false;
	stand.settingsUnreadableAfterSave = false;
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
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

const failed = (code: string, message: string) => ({
	saved: false,
	omitted: [],
	error: new SnapshotError({ code: code as never, message }),
	ms: 1,
});

const marker = (snapshotId: string, imagePath = "/images/wt-0/worktree.img") => ({
	version: 2,
	worktreeId: "w",
	chain: "c",
	generation: 2,
	snapshotId,
	manifestSha256: "m".repeat(64),
	baseId: "base-1",
	baseRawSha256: "r".repeat(64),
	imagePath,
	mountPoint: "/worktree",
	imageFormat: "raw",
	imageBytes: 1,
	updatedAt: "2026-12-07T00:00:00.000Z",
});

interface Opened {
	readonly session: AgentSession;
	readonly cwd: string;
	readonly agentDir: string;
	readonly storage: string;
	readonly snapshotEvents: () => AgentSessionEvent[];
	/** One prompt whose turn writes a file, then the reply that ends it. */
	readonly turn: (name: string) => Promise<void>;
}

/**
 * A session with snapshots on. `settings` turns them on in the session's settings file instead of the SDK options;
 * `persisted` saves the session in a session folder.
 */
async function openSession(
	options: { readonly settings?: boolean; readonly persisted?: boolean } = {},
): Promise<Opened> {
	const cwd = makeTempDir("atomic-save-outcome-cwd-");
	const agentDir = makeTempDir("atomic-save-outcome-agent-");
	const storage = pathToFileURL(makeTempDir("atomic-save-outcome-store-")).href;
	const imageDir = makeTempDir("atomic-save-outcome-images-");
	if (options.settings)
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ snapshots: { on: true, storage, imageDir } }));
	const mountController: SnapshotMountController = {
		mount: async () => assert.fail("the saves are stand-ins"),
		unmount: async () => assert.fail("the saves are stand-ins"),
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
	const sessionManager = options.persisted
		? await SessionManager.create(cwd, makeTempDir("atomic-save-outcome-sessions-"))
		: SessionManager.inMemory(cwd);
	const created = await createAgentSession({
		cwd,
		agentDir,
		sessionManager,
		modelRuntime,
		model,
		tools: ["write"],
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		...(options.settings ? {} : { snapshots: { on: true, storage, imageDir, mountController } }),
	});
	cleanups.push(() => created.session.dispose());
	const events: AgentSessionEvent[] = [];
	cleanups.push(created.session.subscribe((event) => events.push(event)));
	const turn = async (name: string) => {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: join(cwd, `${name}.txt`), content: `${name}\n` })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText(`wrote ${name}`)]),
		]);
		await created.session.prompt(`write ${name}`);
	};
	return {
		session: created.session,
		cwd,
		agentDir,
		storage,
		turn,
		snapshotEvents: () =>
			events.filter((event) => event.type === "snapshot_save_failed" || event.type === "snapshot_saved"),
	};
}

/** The session's last storage check or save, as an RPC host reads it. */
async function lastCheck(opened: Opened) {
	const handler = createRpcCommandHandler({
		runtimeHost: { services: { agentDir: opened.agentDir, cwd: opened.cwd } } as never,
		getSession: () => opened.session as never,
		rebindSession: async () => {},
		output: () => {},
		inputForm: {} as never,
	});
	const state = await handler({ id: "s", type: "get_state" } as never);
	assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
	return (state.data.snapshots as { lastCheck?: { ok: boolean; code?: string; message: string; at: string } })
		.lastCheck;
}

/** Counts reads of settings files (`settings.json`) from now until `stop`. */
function countSettingsReads(): { readonly count: () => number; readonly stop: () => void } {
	const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
	const readFile = fs.promises.readFile;
	const readFileSync = fs.readFileSync;
	let reads = 0;
	const counted = (target: unknown) => {
		if (String(target).endsWith("settings.json")) reads += 1;
	};
	fs.promises.readFile = function countedReadFile(this: unknown, ...args: Parameters<typeof readFile>) {
		counted(args[0]);
		return Reflect.apply(readFile, this, args);
	} as typeof readFile;
	fs.readFileSync = function countedReadFileSync(this: unknown, ...args: Parameters<typeof readFileSync>) {
		counted(args[0]);
		return Reflect.apply(readFileSync, this, args);
	} as typeof readFileSync;
	syncBuiltinESMExports();
	const stop = () => {
		fs.promises.readFile = readFile;
		fs.readFileSync = readFileSync;
		syncBuiltinESMExports();
	};
	cleanups.push(stop);
	return { count: () => reads, stop };
}

describe("a session's saves, status and head use the session's own chain", () => {
	test("each defaults to the chain named after the session", async () => {
		const { session } = await openSession();
		stand.outcomes = [saved(1)];
		await session.snapshots.save();
		await session.snapshots.status();
		await session.snapshots.head();
		const chain = session.sessionManager.getSessionId();
		assert.ok(chain !== "");
		assert.equal(stand.saves[0]?.defaultChain, chain);
		assert.deepEqual(
			stand.lookups.map((lookup) => [lookup.lookup, lookup.defaultChain]),
			[
				["status", chain],
				["head", chain],
			],
		);
	});
});

describe("a save that throws", () => {
	test("is reported as a save that didn't happen, with the reason, not an exception", async () => {
		const { session, snapshotEvents } = await openSession();
		const failure = new SnapshotError({ code: "unreachable", message: "Snapshot storage is unreachable." });
		stand.outcomes = [
			() => {
				throw failure;
			},
		];

		const report = await session.snapshots.save();

		assert.deepStrictEqual(report, { saved: false, omitted: [], error: failure, ms: 0 });
		assert.deepEqual(
			snapshotEvents().map((event) => (event.type === "snapshot_save_failed" ? event.report : undefined)),
			[report],
		);
	});
});

describe("the last check an RPC host reads after a save", () => {
	test("a save that found nothing new says so, with its generation and chain", async () => {
		const opened = await openSession();
		stand.outcomes = [saved(4, { unchanged: true })];
		await opened.session.snapshots.save();
		const check = await lastCheck(opened);
		assert.equal(check?.ok, true);
		assert.equal(check?.message, "Nothing changed since generation 4 on chain c.");
	});

	test("a save that failed keeps its code and reason", async () => {
		const opened = await openSession();
		stand.outcomes = [failed("access-denied", "The snapshot storage refused the write.")];
		await opened.session.snapshots.save();
		const check = await lastCheck(opened);
		assert.equal(check?.ok, false);
		assert.equal(check?.code, "access-denied");
		assert.equal(check?.message, "The snapshot storage refused the write.");
	});
});

describe("a disk running out of room under the worktree image", () => {
	test("is told once, at the first save that finds it, not at an earlier save that didn't", async () => {
		const { session, snapshotEvents } = await openSession();
		const lowDiskSpace = { dir: "/images", freeBytes: 1024, neededBytes: 2 * 1024 ** 3 };
		stand.outcomes = [saved(1), saved(2, { lowDiskSpace }), saved(3, { lowDiskSpace })];
		await session.snapshots.save();
		await session.snapshots.save();
		await session.snapshots.save();
		const notices = snapshotEvents().map((event) => (event.type === "snapshot_saved" ? event.notice : "?"));
		assert.equal(notices.length, 3);
		assert.equal(notices[0], undefined);
		assert.match(notices[1] ?? "", /\/images/u);
		assert.equal(notices[2], undefined);
	});
});

describe("the pointer a saved session keeps to its snapshot", () => {
	test("records the snapshot the worktree's marker names, with what the marker says about it", async () => {
		const { session, storage } = await openSession({ persisted: true });
		stand.marker = marker("s2");
		stand.outcomes = [saved(2)];
		await session.snapshots.save();
		const pointers = session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE ? [entry.data] : [],
			);
		assert.equal(pointers.length, 1);
		const pointer = pointers[0] as Record<string, unknown>;
		assert.equal(pointer.version, 3);
		assert.equal(pointer.snapshotId, "s2");
		assert.equal(pointer.chain, "c");
		assert.equal(pointer.generation, 2);
		assert.equal(pointer.storageUrl, storage);
		assert.equal(pointer.manifestSha256, "m".repeat(64));
		assert.equal(pointer.baseId, "base-1");
		assert.equal(pointer.baseRawSha256, "r".repeat(64));
		assert.equal(pointer.savedAt, "2026-12-07T00:00:00.000Z");
	});

	test("records nothing when the worktree's marker has moved on to another snapshot", async () => {
		const { session } = await openSession({ persisted: true });
		stand.marker = marker("s9");
		stand.outcomes = [saved(2)];
		await session.snapshots.save();
		assert.equal(
			session.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE).length,
			0,
		);
	});
});

describe("a turn-end save that finds the worktree not mounted", () => {
	const notMounted = () => failed("not-mounted", "The worktree image isn't mounted at the session's folder.");

	test("in a snapshot worktree, is reported once", async () => {
		const { turn, snapshotEvents } = await openSession();
		stand.marker = marker("s1");
		stand.outcomes = [notMounted()];
		await turn("one");
		assert.deepEqual(
			snapshotEvents().map((event) => event.type),
			["snapshot_save_failed"],
		);
	});

	test("in a folder whose settings can't be read again, is reported rather than taken for a plain folder", async () => {
		const { turn, snapshotEvents } = await openSession();
		stand.outcomes = [notMounted()];
		stand.settingsUnreadableAfterSave = true;
		await turn("one");
		assert.deepEqual(
			snapshotEvents().map((event) => event.type),
			["snapshot_save_failed"],
		);
	});

	test("in a folder that isn't a snapshot worktree, says nothing more", async () => {
		const { turn, snapshotEvents } = await openSession();
		stand.outcomes = [notMounted()];
		await turn("one");
		assert.deepEqual(snapshotEvents(), []);
	});
});

describe("turn ends read the snapshot settings again", () => {
	test("settings that can't be read skip this save, and the next turn tries again", async () => {
		const { turn } = await openSession();
		stand.outcomes = [saved(1)];
		stand.settingsUnreadable = true;
		await turn("one");
		assert.equal(stand.saves.length, 0);
		stand.settingsUnreadable = false;
		await turn("two");
		assert.equal(stand.saves.length, 1);
	});

	test("snapshots turned off in the settings file: later turns read no settings at all", async () => {
		const opened = await openSession({ settings: true });
		writeFileSync(join(opened.agentDir, "settings.json"), JSON.stringify({ snapshots: { on: false } }));
		await opened.turn("one");
		const reads = countSettingsReads();
		await opened.turn("two");
		reads.stop();
		assert.equal(reads.count(), 0);
		assert.equal(stand.saves.length, 0);
	});

	test("storage removed from the settings file: later turns read no settings at all", async () => {
		const opened = await openSession({ settings: true });
		writeFileSync(join(opened.agentDir, "settings.json"), JSON.stringify({ snapshots: { on: true } }));
		await opened.turn("one");
		const reads = countSettingsReads();
		await opened.turn("two");
		reads.stop();
		assert.equal(reads.count(), 0);
		assert.equal(stand.saves.length, 0);
	});
});

describe("one message per cause between the session-end save and turn-end saves", () => {
	test("a session-end failure already told isn't told again by a turn end with the same cause", async () => {
		const { session, turn, snapshotEvents } = await openSession();
		stand.marker = marker("s1");
		const busy = () => failed("busy", "Programs are using the worktree (vim).");
		stand.outcomes = [busy(), busy()];

		const ended = await saveSnapshotAtSessionEnd(session);
		assert.match(ended?.notice ?? "", /^The worktree snapshot was not saved when the session ended: /u);
		await turn("one");

		assert.deepEqual(
			snapshotEvents().map((event) => event.type),
			["snapshot_save_failed"],
			"the turn end's failure was already told",
		);
	});

	test("a session-end failure whose cause a turn end already told carries no notice at all", async () => {
		const { session, turn, snapshotEvents } = await openSession();
		stand.marker = marker("s1");
		const busy = () => failed("busy", "Programs are using the worktree (vim).");
		stand.outcomes = [busy(), busy()];
		await turn("one");

		const ended = await saveSnapshotAtSessionEnd(session);

		assert.ok(ended !== undefined);
		assert.deepStrictEqual(Object.keys(ended), ["report"]);
		const sessionEnd = snapshotEvents().at(-1);
		assert.equal(sessionEnd?.type, "snapshot_save_failed");
		assert.ok(sessionEnd !== undefined && !("notice" in sessionEnd), "the session-end event carries no notice");
	});
});

describe("a turn whose own entries couldn't be saved", () => {
	test("saves no snapshot", async () => {
		const { session, turn } = await openSession({ persisted: true });
		const append = session.sessionManager.appendMessage.bind(session.sessionManager);
		vi.spyOn(session.sessionManager, "appendMessage").mockImplementation(async (message, ...rest) => {
			if (message.role === "assistant") throw new Error("ENOSPC: no space left on device, write");
			return append(message, ...rest);
		});
		stand.outcomes = [saved(1), saved(2)];

		await turn("one").catch(() => {});

		assert.equal(stand.saves.length, 0);
	});
});
