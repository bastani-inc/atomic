import assert from "node:assert/strict";
import type { ToolDefinition } from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { test, vi } from "vitest";
import { createEventBus } from "../../packages/coding-agent/src/core/event-bus.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { registerIntercomTool } from "../../packages/intercom/intercom-tool.js";
import { answerReleasedReplyFormatRequests } from "../../packages/intercom/released-reply-format.js";
import { ReplyTracker } from "../../packages/intercom/reply-tracker.js";
import { ReplyWaiterRegistry } from "../../packages/intercom/reply-waiter.js";
import { ASK_REPLY_TIMEOUT_MS } from "../../packages/intercom/retry-policy.js";
import {
	formatReleasedReplyResults,
	releasedReplyTimeout,
} from "../../packages/subagents/src/runs/foreground/released-child-replies.js";

test("a released intercom supervisor timeout matches the inline tool result exactly (#4326)", async () => {
	vi.useFakeTimers();
	try {
		const tools = new Map<string, ToolDefinition>();
		const waits = new ReplyWaiterRegistry();
		const sent = Promise.withResolvers<void>();
		const send = async (_target: string, message: { messageId: string }) => {
			sent.resolve();
			return { id: message.messageId, delivered: true };
		};
		const client = {
			sessionId: "child",
			supervisorSessionId: "peer-id",
			groups: ["default"],
			send,
			sendToSupervisor: send,
			listSessions: async () => [],
		};
		const pi = {
			registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
			appendEntry: async () => {},
			events: { emit() {} },
		};
		const deps = {
			ensureConnected: async () => client,
			syncPresenceIdentity() {},
			resolveSessionTarget: async () => "peer-id",
			beginReplyWait: (from: string, id: string, signal?: AbortSignal) => waits.begin(from, id, signal),
		};
		registerIntercomTool(
			pi as never,
			{
				...deps,
				confirmSend: false,
				homeGroup: () => "default",
				setJoinedGroups() {},
				clearJoinedGroups() {},
				replyTracker: new ReplyTracker(),
				childOrchestratorMetadata: { orchestratorTarget: "peer", runId: "run", agent: "worker", index: 0 },
			} as never,
		);
		const tool = tools.get("intercom");
		assert.ok(tool);
		const params = { action: "supervisor", reason: "need_decision", message: "Question?" };
		const pending = tool.execute("call-1", params, new AbortController().signal, undefined, {
			sessionManager: { getSessionId: () => "child-session" },
		} as never);
		await sent.promise;
		await vi.advanceTimersByTimeAsync(ASK_REPLY_TIMEOUT_MS);
		const inline = await pending;
		const intercomEvents = createEventBus();
		answerReleasedReplyFormatRequests(intercomEvents);
		const manager = SessionManager.inMemory("/repo");
		await manager.appendMessage(
			fauxAssistantMessage([fauxToolCall("intercom", params, { id: "call-1" })], { stopReason: "toolUse" }),
		);
		const [timed] = formatReleasedReplyResults(
			manager,
			[
				releasedReplyTimeout({
					toolCallId: "call-1",
					toolName: "intercom",
					replyWait: { questionId: "q-1", deadline: Date.now(), from: "peer-id", retryCount: 0 },
				}),
			],
			intercomEvents,
		);
		assert.ok(timed);
		assert.deepEqual(
			{ content: timed.result.content, details: timed.result.details, isError: timed.isError },
			{ content: inline.content, details: inline.details, isError: inline.isError },
		);
	} finally {
		vi.useRealTimers();
	}
});
