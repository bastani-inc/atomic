import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AuthStorage, createAgentSession, ModelRuntime, SessionManager } from "@bastani/atomic";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	registerFauxProvider,
} from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, test, vi } from "vitest";
import type { InlineExtension } from "../../packages/coding-agent/src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";

const turnEnd = vi.hoisted(() => ({ saves: 0 }));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		turnEndSnapshotSupport: async () => ({ supported: true }),
		saveSnapshotInternal: async () => {
			turnEnd.saves += 1;
			return {
				saved: true,
				partial: false,
				snapshotId: `s${turnEnd.saves}`,
				chain: "c",
				generation: turnEnd.saves,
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
			};
		},
	};
});

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	turnEnd.saves = 0;
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** An extension tool that says it changes files, and one that doesn't. */
const extensionTools: InlineExtension = (atomic) => {
	for (const [name, writesFiles] of [
		["draw", true],
		["peek", false],
	] as const) {
		atomic.registerTool({
			name,
			label: name,
			description: `The ${name} tool`,
			parameters: Type.Object({}),
			...(writesFiles ? { writesFiles } : {}),
			async execute() {
				return { content: [{ type: "text", text: `${name} done` }], details: {} };
			},
		});
	}
};

/**
 * A session with snapshots on whose saves are counted. `seed` writes earlier messages into its transcript before it
 * opens.
 */
async function activeSession(options: { readonly seed?: (manager: SessionManager) => void } = {}) {
	const cwd = makeTempDir("atomic-which-turns-cwd-");
	const agentDir = makeTempDir("atomic-which-turns-agent-");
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
		extensionFactories: [extensionTools],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(cwd);
	options.seed?.(sessionManager);
	const created = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		sessionManager,
		modelRuntime,
		model,
		tools: ["draw", "peek"],
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		snapshots: { on: true, storage: pathToFileURL(makeTempDir("atomic-which-turns-store-")).href },
	});
	cleanups.push(() => created.session.dispose());
	/** Runs one prompt whose model calls answer, in order, with `responses`. */
	const run = async (responses: AssistantMessage[]) => {
		faux.setResponses(responses);
		await created.session.prompt("go").catch(() => {});
	};
	return { session: created.session, faux, run };
}

const callTool = (name: string) =>
	fauxAssistantMessage([fauxToolCall(name, {})], {
		stopReason: "toolUse",
	});
const failedCall = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 · unavailable" });

describe("a turn that calls a tool that changes files saves the worktree right away", () => {
	for (const tool of ["bash", "edit", "write", "powershell"]) {
		test(`\`${tool}\`: saved even when the model call after it fails`, async () => {
			const { run } = await activeSession();
			await run([callTool(tool), failedCall()]);
			assert.equal(turnEnd.saves, 1, `the turn that called ${tool} saved before the next model call`);
		});
	}

	test("an extension tool that says it changes files saves like `write` does", async () => {
		const { run } = await activeSession();
		await run([callTool("draw"), failedCall()]);
		assert.equal(turnEnd.saves, 1);
	});
});

describe("a turn that calls only tools that don't change files saves nothing", () => {
	test("an extension tool that doesn't say it changes files, with text beside the call", async () => {
		const { run } = await activeSession();
		await run([
			fauxAssistantMessage([fauxText("Let me look."), fauxToolCall("peek", {})], { stopReason: "toolUse" }),
			failedCall(),
		]);
		assert.equal(turnEnd.saves, 0);
	});

	test("a tool Atomic doesn't know: the run goes on, and the reply that ends it saves", async () => {
		const { run, session } = await activeSession();
		await run([callTool("lookup"), fauxAssistantMessage([fauxText("Nothing found.")])]);
		assert.equal(turnEnd.saves, 1, "only the reply saved");
		const last = session.agent.state.messages.at(-1) as AssistantMessage | undefined;
		assert.equal(last?.role, "assistant");
		assert.deepEqual(last?.content, [{ type: "text", text: "Nothing found." }]);
	});

	test("a reply after a turn that only read saves, since the person may have changed files from a shell", async () => {
		const { run } = await activeSession();
		await run([callTool("peek"), fauxAssistantMessage([fauxText("Read it.")])]);
		assert.equal(turnEnd.saves, 1);
	});
});

describe("a reply that was stopped is no reply", () => {
	test("a reply cut off by an abort saves nothing", async () => {
		const { run } = await activeSession();
		await run([fauxAssistantMessage([fauxText("I was saying")], { stopReason: "aborted" })]);
		assert.equal(turnEnd.saves, 0);
	});
});

describe("a reply to a message from an extension, with no message from the person before it", () => {
	test("saves, since nothing since the start of the transcript was saved", async () => {
		const { session, faux } = await activeSession();
		faux.setResponses([fauxAssistantMessage([fauxText("Noted.")])]);
		await session.sendCustomMessage(
			{ customType: "note", content: "A build finished.", display: true },
			{ triggerTurn: true },
		);
		await session.agent.waitForIdle();
		assert.equal(turnEnd.saves, 1);
	});

	test("saves after a shell command the person ran, which is no turn that wrote files", async () => {
		const { session, faux } = await activeSession();
		await session.recordBashResult("ls", { output: "notes.md\n", exitCode: 0, cancelled: false, truncated: false });
		faux.setResponses([fauxAssistantMessage([fauxText("Noted.")])]);
		await session.sendCustomMessage(
			{ customType: "note", content: "A build finished.", display: true },
			{ triggerTurn: true },
		);
		await session.agent.waitForIdle();
		assert.equal(turnEnd.saves, 1);
	});

	test("saves nothing when the transcript's first turn wrote files and nothing since", async () => {
		const { session, faux } = await activeSession({
			seed: (manager) => {
				manager.appendMessage(
					fauxAssistantMessage([fauxToolCall("write", {}, { id: "w1" })], { stopReason: "toolUse" }),
				);
				manager.appendMessage({
					role: "toolResult",
					toolCallId: "w1",
					toolName: "write",
					content: [{ type: "text", text: "wrote it" }],
					isError: false,
					timestamp: 1,
				});
			},
		});
		faux.setResponses([fauxAssistantMessage([fauxText("Noted.")])]);
		await session.sendCustomMessage(
			{ customType: "note", content: "A build finished.", display: true },
			{ triggerTurn: true },
		);
		await session.agent.waitForIdle();
		assert.equal(turnEnd.saves, 0);
	});
});
