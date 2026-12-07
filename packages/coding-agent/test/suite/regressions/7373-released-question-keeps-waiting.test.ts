import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { drained } from "../../../../../test/helpers/wake-completion.js";
import { registerContactSupervisorTool } from "../../../../intercom/contact-supervisor-tool.js";
import intercom from "../../../../intercom/index.js";
import { registerIntercomTool } from "../../../../intercom/intercom-tool.js";
import { ReplyTracker } from "../../../../intercom/reply-tracker.js";
import { ReplyWaiterRegistry } from "../../../../intercom/reply-waiter.js";
import {
	releasedReplyTimeoutId,
	scheduleReleasedReplyTimeouts,
} from "../../../../subagents/src/runs/foreground/released-child-replies.js";
import {
	forwardDetachedResults,
	subagentWakeKey,
	subagentWakeNamespace,
} from "../../../../subagents/src/runs/foreground/released-children.js";
import type { SubagentChildWaitingCall } from "../../../../subagents/src/runs/foreground/subagent-child-records.js";
import { type AgentWake, AgentWakeDispatcher } from "../../../src/core/agent-wake-dispatcher.js";
import type { ExtensionAPI } from "../../../src/core/extensions/index.js";
import { createLazyBuiltinFactory } from "../../../src/core/extensions/lazy-builtin.js";
import { intercomLazyBuiltinSpec } from "../../../src/core/extensions/lazy-builtins/intercom.js";
import { markTrustedMandatoryRuntimeExtension } from "../../../src/core/mandatory-runtime-tools.js";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.js";
import { createHarness, type Harness } from "../harness.js";

const harnesses: Harness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
});

const identity = { orchestratorTarget: "supervisor", runId: "run-1", agent: "worker", index: 0 };

/**
 * Intercom as a background child loads it on first use, with the broker left out: a question is sent at once, and the
 * session ending hands each question that is ready for it to the child's owner, as Intercom does when a child is
 * released.
 */
function intercomWithoutBroker(sent: PromiseWithResolvers<string>) {
	return createLazyBuiltinFactory(
		intercomLazyBuiltinSpec,
		async () => (atomic) =>
			intercom(atomic, {
				importHeavy: async () => ({
					default: (heavy: ExtensionAPI) => {
						const waiters = new ReplyWaiterRegistry();
						const send = async (_to: string, message: { messageId: string }) => {
							sent.resolve(message.messageId);
							return { id: message.messageId, delivered: true };
						};
						const client = {
							sessionId: "child",
							supervisorSessionId: "supervisor-id",
							groups: ["default"],
							send,
							sendToSupervisor: send,
							listSessions: async () => [],
						};
						const common = {
							childOrchestratorMetadata: identity,
							ensureConnected: async () => client as never,
							syncPresenceIdentity() {},
							resolveSessionTarget: async () => "supervisor-id",
							beginReplyWait: (from: string, id: string, signal?: AbortSignal) =>
								waiters.begin(from, id, signal),
							mayDetachReplyWait: () => true,
						};
						registerContactSupervisorTool(heavy, common);
						registerIntercomTool(heavy, {
							...common,
							confirmSend: false,
							homeGroup: () => "default",
							setJoinedGroups() {},
							clearJoinedGroups() {},
							replyTracker: new ReplyTracker(),
						});
						heavy.on("session_shutdown", () => {
							waiters.releaseRunningWaits(new Error("Session shutting down"));
						});
					},
				}),
			}),
	);
}

const questions = [
	{ tool: "contact_supervisor", args: { reason: "need_decision", message: "Which way?" } },
	{ tool: "intercom", args: { action: "ask", to: "supervisor", message: "Which way?" } },
] as const;

for (const { tool, args } of questions) {
	test(`a child released while it waits on ${tool} is not woken when its session ends, and its question keeps waiting (#7373)`, async () => {
		const sent = Promise.withResolvers<string>();
		// Loaded as Atomic loads its bundled Intercom, which alone may register the `intercom` tool.
		const extensionsResult = await createTestExtensionsResult([intercomWithoutBroker(sent)]);
		for (const extension of extensionsResult.extensions) markTrustedMandatoryRuntimeExtension(extension);
		const harness = await createHarness({
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			initialActiveToolNames: [tool],
			subagentPolicy: {
				managementActions: "restricted",
				fanoutAuthorized: false,
				inheritProjectContext: false,
				inheritSkills: false,
				intercom: identity,
			},
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.session.setToolDetachment({ afterMs: 0 });
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall(tool, args, { id: "ask-1" })], { stopReason: "toolUse" }),
		]);
		await harness.session.prompt("Ask your supervisor");
		const questionId = await sent.promise;
		const [call] = harness.session.takeDetachedToolCalls();
		assert.ok(call, "the question detached from the run");

		// The child's owner releases it: it forwards the call's result and keeps the question's deadline, then the child's
		// session ends while the question still waits for the supervisor.
		const dispatcher = new AgentWakeDispatcher();
		const wakes: AgentWake[] = [];
		dispatcher.handle(subagentWakeNamespace("owner"), async (_key, delivered) => {
			wakes.push(...delivered);
		});
		const wakeKey = subagentWakeKey("owner", "run-1:0");
		const waitingOn: SubagentChildWaitingCall[] = [
			{
				toolCallId: "ask-1",
				toolName: tool,
				replyWait: { questionId, deadline: Date.now() + 600_000, from: "supervisor-id" },
			},
		];
		scheduleReleasedReplyTimeouts(dispatcher, wakeKey, waitingOn);
		forwardDetachedResults(dispatcher, wakeKey, [call], waitingOn);
		await harness.session.dispose();
		const outcome = await call.result;

		// The supervisor already has the question, so the sender's call ends as handed over, never as an error.
		assert.equal(outcome.isError, false, JSON.stringify(outcome));
		assert.equal(await drained(dispatcher), 0);
		assert.deepEqual(wakes, [], "nothing woke the child before its supervisor answered");
		assert.equal(dispatcher.stats().scheduled, 1, "the question's deadline still waits");
		dispatcher.cancel(wakeKey, releasedReplyTimeoutId(questionId));
	});
}
