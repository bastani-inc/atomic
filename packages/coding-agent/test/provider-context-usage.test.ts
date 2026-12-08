import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@bastani/atomic-agent-core";
import type { AssistantMessage, Usage } from "@bastani/atomic-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	scrubPreCompactionAssistantUsage,
	scrubPreCompactionAssistantUsageForSession,
} from "../src/core/provider-context-usage.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { getLatestCompactionBoundaryEntry, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";

const NO_BUILTINS = { subagents: false, mcp: false, "web-access": false, intercom: false } as const;

import { createTestResourceLoader } from "./utilities.ts";
import { appendTestCompaction } from "./verbatim-compaction-test-helpers.ts";

const model = getFixtureModel("anthropic", "claude-sonnet-4-5")!;

function createUsage(tokens: number): Usage {
	return {
		input: tokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: tokens,
		cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
	};
}

function createAssistantMessage(text: string, timestamp: number, usage: Usage): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason: "stop",
		timestamp,
	};
}

function createUserMessage(text: string, timestamp: number): AgentMessage {
	return { role: "user", content: text, timestamp };
}

function getAssistantAt(messages: AgentMessage[], index: number): AssistantMessage {
	const message = messages[index];
	expect(message?.role).toBe("assistant");
	return message as AssistantMessage;
}

describe("provider-bound context usage", () => {
	let tempDir: string;
	let cwd: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "atomic-provider-context-usage-"));
		cwd = join(tempDir, "project");
		mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("scrubs stale pre-compaction assistant usage before provider conversion", async () => {
		const sessionManager = SessionManager.inMemory(cwd);
		const oldUsage: Usage = {
			...createUsage(267_857),
			output: 253,
			reasoning: 118,
			cacheWrite1h: 42,
		};
		const oldAssistant = createAssistantMessage("pre-compaction answer", 1, oldUsage);

		await sessionManager.appendMessage(createUserMessage("before", 0));
		await appendTestCompaction(sessionManager, 243_928, 84_731);
		// Retained pre-boundary messages are concatenated into the boundary text, so the stale
		// usage anchors that still reach the provider are messages carrying pre-boundary timestamps.
		await sessionManager.appendMessage(oldAssistant);
		await sessionManager.appendMessage(createUserMessage("continue", Date.now() + 1));

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-key" }));
		const { session, extensionsResult } = await createAgentSession({
			cwd,
			model,
			authStorage,
			modelRegistry: await createInMemoryModelRegistry(authStorage),
			settingsManager: SettingsManager.inMemory(),
			sessionManager,
			resourceLoader: createTestResourceLoader(),
			builtins: NO_BUILTINS,
		});
		assert.deepEqual(
			extensionsResult.extensions.map((extension) => extension.path),
			[],
		);

		try {
			expect(session.agent.transformContext).toBeDefined();
			const transformed = await session.agent.transformContext!(session.agent.state.messages);
			const transformedAssistant = getAssistantAt(transformed, 1);
			const durableAssistant = getAssistantAt(session.agent.state.messages, 1);

			expect(transformedAssistant.content).toEqual(oldAssistant.content);
			expect(transformedAssistant.usage).toMatchObject({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				reasoning: 0,
				cacheWrite1h: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			});
			expect(durableAssistant.usage.totalTokens).toBe(267_857);
			expect(durableAssistant.usage.cost.total).toBe(10);
		} finally {
			session.dispose();
		}
	});

	it("preserves fresh post-compaction usage while scrubbing older retained usage", async () => {
		const sessionManager = SessionManager.inMemory(cwd);
		await sessionManager.appendMessage(createUserMessage("before", 0));
		await appendTestCompaction(sessionManager, 243_928, 84_731);
		const boundary = getLatestCompactionBoundaryEntry(sessionManager.getBranch());
		expect(boundary).not.toBeNull();

		await sessionManager.appendMessage(createAssistantMessage("old", 1, createUsage(267_857)));
		const postCompactionTimestamp = Date.parse(boundary!.timestamp) + 1;
		await sessionManager.appendMessage(createUserMessage("after", postCompactionTimestamp));
		await sessionManager.appendMessage(
			createAssistantMessage("fresh", postCompactionTimestamp + 1, createUsage(25_000)),
		);

		const messages = sessionManager.buildSessionContext().messages;
		const transformed = scrubPreCompactionAssistantUsage(messages, sessionManager.getBranch());

		expect(getAssistantAt(transformed, 1).usage.totalTokens).toBe(0);
		expect(getAssistantAt(transformed, 3).usage.totalTokens).toBe(25_000);
		expect(getAssistantAt(messages, 1).usage.totalTokens).toBe(267_857);
	});

	it("scrubPreCompactionAssistantUsageForSession matches full-branch scan across appends, compactions and branch moves without copying the branch", async () => {
		const sessionManager = SessionManager.inMemory(cwd);
		const preCompaction = createAssistantMessage("early", 1, createUsage(10_000));
		const leafBefore = await sessionManager.appendMessage(createUserMessage("start", 0));
		await sessionManager.appendMessage(preCompaction);

		const copies = vi.spyOn(sessionManager, "getBranch");
		const uncompactedMessages = sessionManager.buildSessionContext().messages;
		const before = scrubPreCompactionAssistantUsageForSession(uncompactedMessages, sessionManager);
		expect(before).toBe(uncompactedMessages);
		expect(copies).not.toHaveBeenCalled();

		await appendTestCompaction(sessionManager, 243_928, 84_731);
		await sessionManager.appendMessage(preCompaction);
		const compactedMessages = sessionManager.buildSessionContext().messages;
		copies.mockClear();
		const afterCompaction = scrubPreCompactionAssistantUsageForSession(compactedMessages, sessionManager);
		expect(copies).not.toHaveBeenCalled();
		const expectedCompacted = scrubPreCompactionAssistantUsage(compactedMessages, sessionManager.getBranch());
		expect(afterCompaction).toEqual(expectedCompacted);
		expect(getAssistantAt(afterCompaction, 1).usage.totalTokens).toBe(0);

		// Moving back before the compaction boundary removes scrubbing again.
		await sessionManager.branch(leafBefore);
		await sessionManager.appendMessage(preCompaction);
		const rewoundMessages = sessionManager.buildSessionContext().messages;
		copies.mockClear();
		const afterRewind = scrubPreCompactionAssistantUsageForSession(rewoundMessages, sessionManager);
		expect(copies).not.toHaveBeenCalled();
		expect(afterRewind).toBe(rewoundMessages);

		// A session behind only the declared interface (no change-version symbol) must not return stale results
		// when its branch is replaced at the same sessionId and leafId.
		let branchEntries = sessionManager.getBranch();
		const declaredOnly = {
			getBranch: () => branchEntries,
			getSessionId: () => sessionManager.getSessionId(),
			getLeafId: () => "same-leaf",
			hasFullHistory: () => true,
		};
		expect(scrubPreCompactionAssistantUsageForSession(rewoundMessages, declaredOnly)).toBe(rewoundMessages);
		await appendTestCompaction(sessionManager, 243_928, 84_731);
		branchEntries = sessionManager.getBranch();
		const afterReplacedBranch = scrubPreCompactionAssistantUsageForSession(rewoundMessages, declaredOnly);
		expect(getAssistantAt(afterReplacedBranch, 1).usage.totalTokens).toBe(0);
	});

	it("transformContext still catches in-place assistant mutation from a context extension handler", async () => {
		const sessionManager = SessionManager.inMemory(cwd);
		const firstAssistant: AssistantMessage = {
			...createAssistantMessage("", 10, createUsage(10)),
			content: [{ type: "toolCall", id: "call-mut-1", name: "read", arguments: {} }],
			stopReason: "toolUse",
		};
		const secondAssistant: AssistantMessage = {
			...createAssistantMessage("", 20, createUsage(10)),
			content: [{ type: "toolCall", id: "call-mut-2", name: "read", arguments: {} }],
			stopReason: "toolUse",
		};
		await sessionManager.appendMessage(createUserMessage("go", 1));
		await sessionManager.appendMessage(firstAssistant);
		await sessionManager.appendMessage(createUserMessage("next", 15));
		await sessionManager.appendMessage(secondAssistant);

		let mutate = false;
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: tempDir,
			settingsManager,
			builtinPackagePaths: [],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: [
				(api) => {
					api.on("context", (event) => {
						if (!mutate) return undefined;
						// Mutate the second assistant in place so it duplicates the first turn.
						const target = event.messages.find(
							(m) => m.role === "assistant" && m.timestamp === secondAssistant.timestamp,
						) as AssistantMessage | undefined;
						expect(target).toBeDefined();
						target!.timestamp = firstAssistant.timestamp;
						target!.content = [{ type: "toolCall", id: "call-mut-1", name: "read", arguments: {} }];
						return { messages: event.messages };
					});
				},
			],
		});
		await resourceLoader.reload();
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "test-key" }));
		const { session } = await createAgentSession({
			cwd,
			model,
			authStorage,
			modelRegistry: await createInMemoryModelRegistry(authStorage),
			settingsManager,
			sessionManager,
			resourceLoader,
			builtins: NO_BUILTINS,
		});
		await session.bindExtensions({});

		try {
			await session.agent.transformContext!(session.agent.state.messages);
			mutate = true;
			await expect(session.agent.transformContext!(session.agent.state.messages)).rejects.toThrow(
				/call-mut-1 appears in more than one assistant message/,
			);
		} finally {
			session.dispose();
		}
	});
});
