import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AgentSessionEvent, AuthStorage, createAgentSession, ModelRuntime, SessionManager } from "@bastani/atomic";
import { fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";

const turnEnd = vi.hoisted(() => ({
	saves: 0,
	supported: true,
	outcomes: [] as unknown[],
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		turnEndSnapshotSupport: async () => ({ supported: turnEnd.supported }),
		saveSnapshotInternal: async () => {
			turnEnd.saves += 1;
			return turnEnd.outcomes.shift();
		},
	};
});

const { SnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	turnEnd.saves = 0;
	turnEnd.supported = true;
	turnEnd.outcomes = [];
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const busy = () => ({
	saved: false,
	omitted: [],
	error: new SnapshotError({
		code: "busy",
		message: "Programs are using the worktree (vim, node).",
		retryable: true,
	}),
	ms: 1,
});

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
	unchanged: true,
	omitted: [],
	notPreserved: [],
	ms: 1,
});

async function activeSession() {
	const cwd = makeTempDir("atomic-turn-end-cwd-");
	const agentDir = makeTempDir("atomic-turn-end-agent-");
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
		tools: ["write"],
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		snapshots: { on: true, storage: pathToFileURL(makeTempDir("atomic-turn-end-store-")).href },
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
	/** A turn whose answer is text only, as after a person changed files from their own shell. */
	const reply = async (text: string) => {
		faux.setResponses([fauxAssistantMessage([fauxText(text)])]);
		await created.session.prompt(text);
	};
	/** A model call that fails: no reply at all. */
	const failedCall = async (text: string) => {
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 · unavailable" })]);
		await created.session.prompt(text).catch(() => {});
	};
	const snapshotEvents = () =>
		events.filter((event) => event.type === "snapshot_save_failed" || event.type === "snapshot_saved");
	return { turn, reply, failedCall, snapshotEvents };
}

describe("turn-end snapshots of an active session", () => {
	test("a busy worktree is reported once, tried again at the next turn, and never stops the session", async () => {
		const { turn, snapshotEvents } = await activeSession();
		turnEnd.outcomes = [busy(), busy(), saved(1), busy()];

		await turn("one");
		await turn("two");
		assert.equal(turnEnd.saves, 2, "the second turn tried again");
		const failures = snapshotEvents().filter((event) => event.type === "snapshot_save_failed");
		assert.equal(failures.length, 1);
		assert.ok(failures[0]?.type === "snapshot_save_failed");
		assert.match(
			failures[0].notice ?? "",
			/^The worktree snapshot was not saved; Atomic tries again after the next turn that changes files: Programs are using the worktree/,
		);

		await turn("three");
		await turn("four");
		assert.equal(turnEnd.saves, 4);
		assert.deepEqual(
			snapshotEvents().map((event) => event.type),
			["snapshot_save_failed", "snapshot_saved", "snapshot_save_failed"],
			"a save that succeeds lets the next failure be reported again",
		);
	});

	test("a turn that runs no tool still saves, so files changed from a shell between turns are kept", async () => {
		const { reply, snapshotEvents } = await activeSession();
		turnEnd.outcomes = [saved(1)];
		await reply("what changed?");
		assert.equal(turnEnd.saves, 1);
		assert.deepEqual(
			snapshotEvents().map((event) => event.type),
			["snapshot_saved"],
		);
	});

	test("a model call that fails is no reply and saves nothing", async () => {
		const { failedCall, snapshotEvents } = await activeSession();
		turnEnd.outcomes = [saved(1)];
		await failedCall("what changed?");
		assert.equal(turnEnd.saves, 0);
		assert.deepEqual(snapshotEvents(), []);
	});

	test("a reply after a turn that already saved in the same run isn't saved again; the next reply is", async () => {
		const { turn, reply, snapshotEvents } = await activeSession();
		turnEnd.outcomes = [saved(1), saved(2)];
		// One prompt: a turn that writes a file (saved), then the reply that ends the run (skipped). Anything a
		// background program started by the first turn writes after its save waits for the next save.
		await turn("one");
		assert.equal(turnEnd.saves, 1);
		await reply("anything else?");
		assert.equal(turnEnd.saves, 2, "a new prompt's tool-free reply saves");
		assert.deepEqual(
			snapshotEvents().map((event) => event.type),
			["snapshot_saved", "snapshot_saved"],
		);
	});

	test("a worktree whose saves happen at sleep or close takes no turn-end save", async () => {
		const { turn, snapshotEvents } = await activeSession();
		turnEnd.supported = false;
		await turn("one");
		assert.equal(turnEnd.saves, 0);
		assert.deepEqual(snapshotEvents(), []);
	});
});
