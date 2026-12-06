import assert from "node:assert/strict";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, test, vi } from "vitest";
import type { ExtensionContext } from "../../packages/coding-agent/src/core/extensions/index.js";
import { noOpUIContext } from "../../packages/coding-agent/src/core/extensions/runner-ui.js";
import { createHarness, type Harness } from "../../packages/coding-agent/test/suite/harness.js";
import {
	INTERCOM_DETACH_REQUEST_EVENT,
	INTERCOM_DETACH_RESPONSE_EVENT,
} from "../../packages/intercom/foreground-detach-handoff.js";
import intercomHeavy from "../../packages/intercom/index-heavy.js";
import type { Message, SessionInfo } from "../../packages/intercom/types.js";

type Inbound = (ctx: ExtensionContext, from: SessionInfo, message: Message, channel?: "supervisor") => unknown;

const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) {
		harness.session.pauseQueuedMessages();
		harness.cleanup();
	}
});

function child(index: number): SessionInfo {
	return {
		id: `child-${index}`,
		name: `progress-child-${index}`,
		cwd: "/work",
		pid: 1,
		model: "faux",
		startedAt: 1,
		lastActivity: 1,
	};
}

test("progress updates from several subagents that a foreground owner claims while the parent is busy are each shown once", async () => {
	let inbound!: Inbound;
	let ctx!: ExtensionContext;
	const toolStarted = Promise.withResolvers<void>();
	const releaseTool = Promise.withResolvers<void>();
	const working: AgentTool = {
		name: "long_work",
		label: "Long work",
		description: "Runs until the test releases it",
		parameters: Type.Object({}),
		async execute() {
			toolStarted.resolve();
			await releaseTool.promise;
			return { content: [{ type: "text" as const, text: "work finished" }], details: {} };
		},
	};
	const harness = await createHarness({
		tools: [working],
		extensionFactories: [
			(atomic) => {
				intercomHeavy(atomic, {
					captureInboundHandler: (handler) => {
						inbound = handler as Inbound;
					},
				});
				// A foreground subagent run that observes these children claims their messages, as the subagent tool does.
				atomic.events.on(INTERCOM_DETACH_REQUEST_EVENT, (route) => {
					atomic.events.emit(INTERCOM_DETACH_RESPONSE_EVENT, { ...(route as object), accepted: true });
				});
				atomic.on("session_start", (_event, context) => {
					ctx = context;
				});
			},
		],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({ mode: "tui", uiContext: { ...noOpUIContext } });
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("long_work", {}), { stopReason: "toolUse" }),
		...Array.from({ length: 6 }, () => fauxAssistantMessage("noted")),
	]);
	const turn = harness.session.prompt("start the long work");
	await toolStarted.promise;

	// Three subagents report progress at once, while the parent is busy in a tool call.
	const ids = [0, 1, 2].map((index) => `progress-${index}`);
	for (const [index, id] of ids.entries())
		void inbound(
			ctx,
			child(index),
			{ id, timestamp: Date.now(), content: { text: `PROGRESS ${index}` } },
			"supervisor",
		);

	const shown = () =>
		harness.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom_message" && entry.customType === "intercom_message"
					? [(entry.details as { message: Message }).message.id]
					: [],
			);
	await vi.waitFor(() => assert.deepEqual([...shown()].sort(), ids), { timeout: 5_000, interval: 20 });
	releaseTool.resolve();
	await turn;
	await harness.session.agent.waitForIdle();
	assert.deepEqual([...shown()].sort(), ids, "each is shown once");
});
