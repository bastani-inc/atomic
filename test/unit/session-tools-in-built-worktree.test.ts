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
	type ToolResultMessage,
} from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, test } from "vitest";
import type { InlineExtension } from "../../packages/coding-agent/src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.js";
import {
	awaitBlueprintReady,
	holdToolsUntilBuilt,
} from "../../packages/coding-agent/src/core/resume/blueprint/barrier.ts";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function openSession(options: { readonly extensions?: readonly InlineExtension[]; readonly tools?: string[] }) {
	const cwd = makeTempDir("atomic-tools-in-worktree-cwd-");
	const agentDir = makeTempDir("atomic-tools-in-worktree-agent-");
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
		tools: options.tools ?? [],
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		snapshots: { on: false, storage: pathToFileURL(makeTempDir("atomic-tools-in-worktree-store-")).href },
	});
	cleanups.push(() => created.session.dispose());
	return { session: created.session, faux, cwd };
}

function toolResultText(messages: readonly unknown[], toolCallId: string): string {
	const result = messages.find(
		(message): message is ToolResultMessage =>
			(message as ToolResultMessage).role === "toolResult" &&
			(message as ToolResultMessage).toolCallId === toolCallId,
	);
	assert.ok(result, `a result for ${toolCallId}`);
	return result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

describe("a session opened in a worktree whose environment another session is still building", () => {
	test("its tool calls wait for that build and carry its report", async () => {
		let started = 0;
		const peek: InlineExtension = (atomic) => {
			atomic.registerTool({
				name: "peek",
				label: "Peek",
				description: "Looks at the worktree",
				parameters: Type.Object({}),
				async execute() {
					started += 1;
					return { content: [{ type: "text", text: "looked" }], details: {} };
				},
			});
		};
		const { session, faux, cwd } = await openSession({ extensions: [peek], tools: ["peek"] });
		const build = Promise.withResolvers<string | undefined>();
		holdToolsUntilBuilt("the-session-that-resumed-here", build.promise, { roots: [cwd] });
		cleanups.push(async () => {
			build.resolve(undefined);
			await awaitBlueprintReady("the-session-that-resumed-here");
		});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("peek", {}, { id: "p1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("done")]),
		]);

		const run = session.prompt("look");
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(started, 0, "the tool waits for the build");
		build.resolve("The environment build finished.");
		await run;

		assert.equal(started, 1);
		assert.equal(toolResultText(session.messages, "p1"), "The environment build finished.\nlooked");
	});
});

describe("the history tool a session gets after its context was cleared", () => {
	test("answers a call that names nothing to find or read with how to use it", async () => {
		const { session, faux } = await openSession({});
		faux.setResponses([fauxAssistantMessage([fauxText("hello")])]);
		await session.prompt("hello");
		await session.compact();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("session_history", {}, { id: "h1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("ok")]),
		]);

		await session.prompt("what did we say?");

		assert.equal(
			toolResultText(session.messages, "h1"),
			'Pass {"pattern": "<regex>"} to search or {"lines": "N-M"} to read.',
		);
		const last = session.messages.at(-1) as AssistantMessage | undefined;
		assert.equal(last?.role, "assistant");
	});
});
