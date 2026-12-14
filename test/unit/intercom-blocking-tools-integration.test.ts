import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, vi } from "vitest";
import { PROGRESS_UPDATE_ANSWER_WAIT_MS } from "../../packages/intercom/contact-supervisor-tool.js";
import {
	ForegroundDetachHandoff,
	handleForegroundInboundDelivery,
} from "../../packages/intercom/foreground-detach-handoff.js";
import { registerIntercomTool } from "../../packages/intercom/intercom-tool.js";
import {
	PARENT_ASK_HANDOFF_REQUEST_EVENT,
	type ParentAskHandoffRequest,
	requestParentAskHandoff,
} from "../../packages/intercom/parent-ask-handoff.js";
import { routePeerDisconnect } from "../../packages/intercom/peer-disconnect-routing.js";
import { routeIncomingReply } from "../../packages/intercom/reply-routing.js";
import { ReplyTracker } from "../../packages/intercom/reply-tracker.js";
import { ReplyWaiterRegistry } from "../../packages/intercom/reply-waiter.js";
import type { Attachment, Message, SessionInfo } from "../../packages/intercom/types.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { runSync } from "../../packages/subagents/src/runs/foreground/execution.js";
import { registerExecutionParentAskHandoff } from "../../packages/subagents/src/runs/foreground/execution-parent-ask-handoff.js";
import { checkLaunchCwd } from "../../packages/subagents/src/shared/launch-cwd.js";
import type { SingleResult } from "../../packages/subagents/src/shared/types.js";
import { sleep } from "../helpers/runtime.js";

function agentConfig(): AgentConfig {
	return {
		name: "fake-worker",
		description: "Fake worker",
		source: "project",
		filePath: "fake-worker.md",
		systemPrompt: "Work.",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		model: "provider-a/stalled",
		fallbackModels: ["provider-b/working"],
	};
}

function deferred(): { promise: Promise<void>; release: () => void } {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

type Tool = {
	execute(
		id: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: object,
	): Promise<{ content: Array<{ text: string }>; isError: boolean }>;
};

interface FixtureOptions {
	resolveSessionTarget?: (_client: object, target: string) => Promise<string | null>;
	onSend?: () => void;
	sendGate?: Promise<void>;

	onSupervisorSend?: () => void;
	supervisorSendGate?: Promise<void>;
	/** What the broker answered the supervisor send; delivered by default. */
	supervisorSendResult?: {
		delivered: boolean;
		queued?: true;
		reason?: string;
		reasonCode?: string;
		target?: string;
		position?: number;
	};
	/** What the broker answered an ordinary send; delivered by default. */
	sendResult?: { delivered: boolean; reason?: string; reasonCode?: string };
}

function fixture(kind: "intercom" | "supervisor", options: FixtureOptions = {}) {
	let tool: Tool | undefined;
	const sent: Array<{
		to: string;
		supervisor: boolean;
		message: {
			messageId?: string;
			text: string;
			attachments?: Attachment[];
			expectsReply?: boolean;
			replyTo?: string;
		};
	}> = [];
	const waiterCalls: Array<{ from: string; replyTo: string }> = [];
	const appended: Array<{ customType: string; data: unknown }> = [];
	const reported: Array<{ from: SessionInfo; message: Message }> = [];
	const emitter = new EventEmitter();
	let connectCalls = 0;
	let resolverCalls = 0;
	const slot = new ReplyWaiterRegistry();
	const client = {
		sessionId: "child-id",
		supervisorSessionId: "parent-id",
		async listSessions() {
			return [];
		},
		async send(
			to: string,
			message: {
				messageId?: string;
				text: string;
				attachments?: Attachment[];
				expectsReply?: boolean;
				replyTo?: string;
			},
		) {
			sent.push({ to, message, supervisor: false });
			options.onSend?.();
			await options.sendGate;

			return { id: message.messageId ?? "sent", ...(options.sendResult ?? { delivered: true }) };
		},
		async sendToSupervisor(
			to: string,
			message: {
				messageId?: string;
				text: string;
				attachments?: Attachment[];
				expectsReply?: boolean;
				replyTo?: string;
			},
		) {
			sent.push({ to, message, supervisor: true });
			options.onSupervisorSend?.();
			await options.supervisorSendGate;
			return { id: message.messageId ?? "sent", ...(options.supervisorSendResult ?? { delivered: true }) };
		},
	};
	const pi = {
		events: {
			on(channel: string, handler: (payload: unknown) => void) {
				emitter.on(channel, handler);
				return () => emitter.off(channel, handler);
			},
			emit(channel: string, payload: unknown) {
				emitter.emit(channel, payload);
			},
		},
		registerTool(value: Tool) {
			tool = value;
		},
		async appendEntry(customType: string, data: unknown) {
			appended.push({ customType, data });
		},
	};
	const common = {
		ensureConnected: async () => {
			connectCalls += 1;
			return client;
		},
		syncPresenceIdentity() {},
		resolveSessionTarget: async (_client: object, target: string) => {
			resolverCalls += 1;
			return options.resolveSessionTarget
				? options.resolveSessionTarget(_client, target)
				: target === "parent"
					? "parent-id"
					: target;
		},
		beginReplyWait(from: string, replyTo: string, signal?: AbortSignal) {
			waiterCalls.push({ from, replyTo });
			return slot.begin(from, replyTo, signal);
		},
		hasReplyWaiter: () => slot.has(),
	};
	registerIntercomTool(
		pi as never,
		{
			...common,
			confirmSend: false,
			replyTracker: new ReplyTracker(),
			reportProgressUpdateOutcome: (from: SessionInfo, message: Message) => reported.push({ from, message }),
			childOrchestratorMetadata: {
				orchestratorTarget: "parent",
				runId: "run",
				agent: "worker",
				index: 2,
				sessionName: "subagent-worker-run-3",
				supervisor:
					kind === "supervisor" ? { capability: "capability", supervisorSessionId: "stale-parent-id" } : undefined,
			},
		} as never,
	);
	return {
		events: pi.events,
		get connectCalls() {
			return connectCalls;
		},
		get resolverCalls() {
			return resolverCalls;
		},
		sent,
		waiterCalls,
		appended,
		reported,
		get waiter() {
			return slot.pending()[0];
		},
		get tool() {
			assert.ok(tool);
			return tool;
		},
		reply(text: string, replyError?: string, retryLater?: true) {
			const current = slot.pending()[0];
			assert.ok(current);
			current.resolve({
				id: "reply",
				timestamp: 2,
				replyTo: current.replyTo,
				...(replyError !== undefined ? { replyError } : {}),
				...(retryLater !== undefined ? { retryLater } : {}),
				content: { text },
			});
		},
		disconnect(peerName: string) {
			const current = slot.pending()[0];
			assert.ok(current);
			return routePeerDisconnect(current, {
				replyTo: current.replyTo,
				peerSessionId: current.from,
				peerName,
			});
		},
	};
}

const context = { sessionManager: { getSessionId: () => "child-session" }, hasUI: false };

describe("registered blocking intercom actions", () => {
	test("a child cannot override its assigned supervisor route", async () => {
		const current = fixture("supervisor");
		for (const route of [{ to: "peer" }, { group: "other" }, { replyTo: "another-ask" }, { broadcast: true }]) {
			const result = await current.tool.execute(
				"call",
				{ action: "supervisor", reason: "progress_update", message: "Halfway", ...route },
				undefined,
				undefined,
				context,
			);
			assert.equal(result.isError, true);
			assert.match(result.content[0]?.text ?? "", /supervisor is assigned/);
		}
		assert.deepEqual(current.sent, []);
		assert.equal(current.connectCalls, 0);
	});

	test("intercom supervisor need_decision yields to a claimed parent ask before broker connection", async () => {
		const current = fixture("supervisor");
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});

		const result = await current.tool.execute(
			"call",
			{ action: "supervisor", reason: "need_decision", message: "Choose verbatim" },
			undefined,
			undefined,
			context,
		);

		assert.equal(result.isError, false);
		assert.equal(current.connectCalls, 0);
		assert.equal(current.sent.length, 0);
		assert.equal(current.waiterCalls.length, 0);
		assert.equal(captured?.kind, "decision");
		assert.equal(captured?.question, "Choose verbatim");
		assert.equal(captured?.runId, "run");
		assert.equal(captured?.index, 2);
		assert.equal(captured?.agent, "worker");
	});
	test("intercom supervisor need_decision preserves an omitted message as an empty parent question", async () => {
		const current = fixture("supervisor");
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});

		const result = await current.tool.execute(
			"call",
			{ action: "supervisor", reason: "need_decision" },
			undefined,
			undefined,
			context,
		);

		assert.equal(result.isError, false);
		assert.equal(current.connectCalls, 0);
		assert.equal(current.sent.length, 0);
		assert.equal(current.waiterCalls.length, 0);
		assert.equal(captured?.question, "");
	});
	test("intercom supervisor interview_request preserves validated question order in the terminal fresh-start handoff", async () => {
		const current = fixture("supervisor");
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});

		const result = await current.tool.execute(
			"call",
			{
				action: "supervisor",
				reason: "interview_request",
				message: "Answer both",
				interview: {
					title: "Choices",
					questions: [
						{ id: "first", type: "single", question: "Pick", options: ["A", "B"] },
						{ id: "second", type: "text", question: "Why?" },
					],
				},
			},
			undefined,
			undefined,
			context,
		);

		assert.equal(result.isError, false);
		assert.equal(current.connectCalls, 0);
		assert.equal(captured?.kind, "interview");
		assert.equal(captured?.question, "Answer both");
		assert.deepEqual(
			captured?.interview?.questions.map((question) => question.id),
			["first", "second"],
		);
		assert.deepEqual(captured?.interview?.questions[0]?.options, ["A", "B"]);
	});
	test("intercom ask yields when its target resolves to the launching parent", async () => {
		const current = fixture("intercom");
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});

		const result = await current.tool.execute(
			"call",
			{ action: "ask", to: "parent", message: "Keep  spacing\nraw" },
			undefined,
			undefined,
			context,
		);

		assert.equal(result.isError, false);
		assert.equal(current.connectCalls, 1);
		assert.equal(current.sent.length, 0);
		assert.equal(current.waiterCalls.length, 0);
		assert.equal(captured?.kind, "intercom");
		assert.equal(captured?.question, "Keep  spacing\nraw");
		assert.equal(captured?.resolvedTargetId, "parent-id");
	});
	test("parent-targeted intercom ask preserves an empty message as an empty parent question", async () => {
		const current = fixture("intercom");
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});

		const result = await current.tool.execute(
			"call",
			{ action: "ask", to: "parent", message: "" },
			undefined,
			undefined,
			context,
		);

		assert.equal(result.isError, false);
		assert.equal(captured?.question, "");
		assert.equal(current.sent.length, 0);
		assert.equal(current.waiterCalls.length, 0);
	});
	test("empty ask reaches a parent resolved from a trimmed case-insensitive alias", async () => {
		const current = fixture("intercom", {
			resolveSessionTarget: async (_client, target) =>
				target.trim().toLowerCase() === "parent-alias" ? "parent-id" : target,
		});
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});

		const result = await current.tool.execute(
			"call",
			{ action: "ask", to: "  PARENT-ALIAS  ", message: "" },
			undefined,
			undefined,
			context,
		);

		assert.equal(result.isError, false);
		assert.equal(current.resolverCalls, 1);
		assert.equal(captured?.resolvedTargetId, "parent-id");
		assert.equal(captured?.question, "");
		assert.equal(current.sent.length, 0);
		assert.equal(current.waiterCalls.length, 0);
	});

	test("intercom ask claims the exact typed parent before an empty-list resolver miss", async () => {
		const current = fixture("intercom", {
			resolveSessionTarget: async () => null,
		});
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});

		const result = await current.tool.execute(
			"call",
			{ action: "ask", to: "parent", message: "Resolver cannot list you" },
			undefined,
			undefined,
			context,
		);

		assert.equal(result.isError, false);
		assert.equal(current.resolverCalls, 0, "typed parent identity must win before ordinary group resolution");
		assert.equal(current.sent.length, 0);
		assert.equal(current.waiterCalls.length, 0);
		assert.equal(captured?.resolvedTargetId, "parent-id");
		assert.equal(captured?.question, "Resolver cannot list you");
	});
	test("parent-targeted intercom ask preserves ordered attachments", async () => {
		const current = fixture("intercom");
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});
		const attachments: Attachment[] = [
			{ type: "file", name: "first.txt", content: "first  content" },
			{ type: "snippet", name: "duplicate", content: "const x = 1;", language: "ts" },
			{ type: "context", name: "duplicate", content: "last\ncontext" },
		];
		const result = await current.tool.execute(
			"call",
			{ action: "ask", to: "parent", message: "Review attachments", attachments },
			undefined,
			undefined,
			context,
		);
		assert.equal(result.isError, false);
		assert.equal(captured?.attachments, attachments);
		assert.deepEqual(captured?.attachments, attachments);
		assert.equal(current.sent.length, 0);
	});
	test("intercom ask also yields for the exact launching-parent session ID", async () => {
		const current = fixture("intercom");
		let captured: ParentAskHandoffRequest | undefined;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, (payload) => {
			captured = payload as ParentAskHandoffRequest;
			captured.claimed = true;
		});
		const result = await current.tool.execute(
			"call",
			{ action: "ask", to: "parent-id", message: "Exact parent ID" },
			undefined,
			undefined,
			context,
		);
		assert.equal(result.isError, false);
		assert.equal(captured?.resolvedTargetId, "parent-id");
		assert.equal(current.waiterCalls.length, 0);
	});

	test("intercom ask to a non-parent peer keeps the normal waiter and send path", async () => {
		const current = fixture("intercom");
		let parentAskEvents = 0;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, () => {
			parentAskEvents += 1;
		});
		const execution = current.tool.execute(
			"call",
			{ action: "ask", to: "sibling", message: "Peer question" },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		assert.equal(parentAskEvents, 0);
		assert.equal(current.sent[0]?.to, "sibling");
		assert.equal(current.waiterCalls.length, 1);
		current.reply("Peer answer");
		assert.equal((await execution).isError, false);
	});
	test("non-parent intercom ask still rejects an empty message", async () => {
		const current = fixture("intercom");
		let parentAskEvents = 0;
		current.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, () => {
			parentAskEvents += 1;
		});

		const result = await current.tool.execute(
			"call",
			{ action: "ask", to: "sibling", message: "" },
			undefined,
			undefined,
			context,
		);

		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.text, "Missing 'message' for ask.");
		assert.equal(parentAskEvents, 0);
		assert.equal(current.resolverCalls, 2);
		assert.equal(current.sent.length, 0);
		assert.equal(current.waiterCalls.length, 0);
	});
	test("intercom ask without to or message names both at once (#6971)", async () => {
		const current = fixture("intercom");

		const result = await current.tool.execute("call", { action: "ask" }, undefined, undefined, context);

		assert.equal(result.isError, true);
		assert.equal(
			result.content[0]?.text,
			"Missing 'to' and 'message' for ask. 'to' takes one exact live session name, full session ID, or unique 8-hex session UUID prefix.",
		);
		assert.equal(current.sent.length, 0);
	});
	test("non-parent intercom ask sends attachments unchanged", async () => {
		const current = fixture("intercom");
		const attachments: Attachment[] = [
			{ type: "snippet", name: "same", content: "one", language: "txt" },
			{ type: "context", name: "same", content: "two" },
		];
		const execution = current.tool.execute(
			"call",
			{ action: "ask", to: "sibling", message: "Peer attachments", attachments },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		// The tool snapshots attachments so later caller mutation cannot change a retry.
		assert.deepEqual(current.sent[0]?.message.attachments, attachments);
		current.reply("Received");
		assert.equal((await execution).isError, false);
	});
	test("intercom ask waits for an exact threaded reply and resumes", async () => {
		const current = fixture("intercom");
		const execution = current.tool.execute(
			"call",
			{ action: "ask", to: "parent", message: "Choose" },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		assert.equal(current.sent.length, 1);
		const question = current.sent[0]!;
		assert.equal(question.to, "parent-id");
		assert.equal(question.message.expectsReply, true);
		assert.equal(typeof question.message.messageId, "string");
		assert.deepEqual(current.waiterCalls, [{ from: "parent-id", replyTo: question.message.messageId }]);
		assert.equal(current.waiter?.replyTo, question.message.messageId);
		current.reply("Approved");
		const result = await execution;
		assert.equal(result.isError, false);
		assert.match(result.content[0]?.text ?? "", /Approved/);
		assert.equal(
			context.sessionManager.getSessionId(),
			"child-session",
			"the same foreground child continues after its reply",
		);
	});

	test("intercom ask with a quoted zero and no kind delivers without waiting for a reply (#6758)", async () => {
		const current = fixture("intercom");
		const result = await current.tool.execute(
			"call",
			{ action: "ask", to: "sibling", message: "Choose", wait: { budgetMs: "0" } },
			undefined,
			undefined,
			context,
		);
		assert.equal(result.isError, false);
		assert.equal(current.sent[0]?.message.text, "Choose");
		assert.deepEqual(current.waiterCalls, []);
	});

	test("intercom ask surfaces a correlated failure reply as a tool error", async () => {
		const current = fixture("intercom");
		const execution = current.tool.execute(
			"call",
			{ action: "ask", to: "parent", message: "Choose" },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		current.reply("Recipient could not process intercom ask", "Recipient is not resumable");
		const result = await execution;
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.text, "Failed: Recipient is not resumable");
	});

	test("intercom supervisor need_decision uses the same threaded waiter path", async () => {
		const current = fixture("supervisor");
		const execution = current.tool.execute(
			"call",
			{ action: "supervisor", reason: "need_decision", message: "Choose" },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		assert.equal(current.sent.length, 1);
		assert.equal(current.sent[0]?.to, "parent-id");
		assert.equal(current.sent[0]?.message.expectsReply, true);
		assert.equal(current.sent[0]?.supervisor, true);
		assert.deepEqual(current.waiterCalls, [{ from: "parent-id", replyTo: current.sent[0]?.message.messageId }]);
		current.reply("Use option B");
		const result = await execution;
		assert.equal(result.isError, false);
		assert.match(result.content[0]?.text ?? "", /Use option B/);
	});

	test("intercom ask fails on peer disconnect during its reply wait (#4751)", async () => {
		const current = fixture("intercom");
		const execution = current.tool.execute(
			"call",
			{ action: "ask", to: "sibling", message: "Peer question" },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		assert.equal(current.disconnect("sibling"), true);

		const result = await execution;
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.text, 'Failed: Session "sibling" disconnected before replying');
	});

	test("intercom ask whose recipient is unavailable fails marked as worth retrying later (#5154)", async () => {
		const current = fixture("intercom");
		const execution = current.tool.execute(
			"call",
			{ action: "ask", to: "sibling", message: "Peer question" },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		const reason = 'Session "sibling" is unavailable: its broker stopped';
		current.reply(reason, reason, true);

		const result = (await execution) as {
			isError?: boolean;
			content: { text: string }[];
			details: Record<string, unknown>;
		};
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.text, `Failed: ${reason}`);
		assert.deepEqual(result.details, {
			error: true,
			askId: result.details.askId,
			replyTo: result.details.replyTo,
			retryLater: true,
		});
	});

	test("intercom ask that failed for good is not marked as worth retrying (#5154)", async () => {
		const current = fixture("intercom");
		const execution = current.tool.execute(
			"call",
			{ action: "ask", to: "sibling", message: "Peer question" },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		current.reply("ended", 'Session "sibling" ended before replying');

		const result = (await execution) as unknown as { isError?: boolean; details: Record<string, unknown> };
		assert.equal(result.isError, true);
		assert.equal(result.details.error, true);
		assert.equal(result.details.retryLater, undefined);
	});

	test("intercom supervisor blocking waits receive the same peer disconnect release", async () => {
		const current = fixture("supervisor");
		const execution = current.tool.execute(
			"call",
			{ action: "supervisor", reason: "need_decision", message: "Choose" },
			undefined,
			undefined,
			context,
		);
		await sleep(0);
		assert.equal(current.disconnect("parent"), true);

		const result = await execution;
		assert.equal(result.isError, true);
		assert.equal(result.content[0]?.text, 'Failed: Session "parent" disconnected before replying');
	});

	test("send and progress_update return without creating a reply waiter", async () => {
		const send = fixture("intercom");
		let parentAskEvents = 0;
		send.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, () => {
			parentAskEvents += 1;
		});
		const sent = await send.tool.execute(
			"call",
			{ action: "send", to: "parent", message: "Update" },
			undefined,
			undefined,
			context,
		);
		assert.equal(sent.isError, false);
		assert.equal(send.sent[0]?.message.expectsReply, undefined);
		assert.equal(send.waiterCalls.length, 0);
		assert.equal(parentAskEvents, 0);

		const progress = fixture("supervisor");
		progress.events.on(PARENT_ASK_HANDOFF_REQUEST_EVENT, () => {
			parentAskEvents += 1;
		});
		const updated = await progress.tool.execute(
			"call",
			{ action: "supervisor", reason: "progress_update", message: "Halfway" },
			undefined,
			undefined,
			context,
		);
		assert.equal(updated.isError, false);
		assert.equal(progress.sent[0]?.message.expectsReply, undefined);
		assert.equal(progress.sent[0]?.supervisor, true);
		assert.equal(progress.waiterCalls.length, 0);
		assert.equal(parentAskEvents, 0);
	});

	test("a generic abort does not rewrite an in-flight send's delivery result", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const controller = new AbortController();
		const send = fixture("intercom", { onSend: () => started.resolve(), sendGate: finish.promise });
		const execution = send.tool.execute(
			"call",
			{ action: "send", to: "parent", message: "Already accepted" },
			controller.signal,
			undefined,
			context,
		);
		await started.promise;
		controller.abort();
		finish.resolve();
		const result = await execution;

		assert.equal(result.isError, false);
		assert.equal(result.content[0]?.text, "Message sent to parent");
	});

	test("intercom supervisor progress_update returns before a busy supervisor saves it, and reports later how it ended (#7111)", async () => {
		// The supervisor's session is busy: the broker answers only once it saved the update, or gave up waiting.
		const uncertain = deferred();
		const busy = fixture("supervisor", {
			supervisorSendGate: uncertain.promise,
			supervisorSendResult: {
				delivered: false,
				reasonCode: "outcome_unknown",
				reason:
					"The recipient did not confirm that it saved the message in time, so whether it arrived is uncertain: it may still save and show it. Check with the recipient before sending it again, because a new send is a new message.",
			},
		});
		const started = performance.now();
		const returned = await busy.tool.execute(
			"call",
			{ action: "supervisor", reason: "progress_update", message: "Halfway" },
			undefined,
			undefined,
			context,
		);
		assert.ok(
			performance.now() - started < PROGRESS_UPDATE_ANSWER_WAIT_MS + 2_000,
			"the call does not wait for the save",
		);
		assert.equal(returned.isError, false);
		assert.equal(
			returned.content[0]?.text,
			"Progress update sent to supervisor parent. Its session has not confirmed saving it yet; if it does not arrive as sent while this session is open, a message here says so.",
		);
		assert.equal(busy.reported.length, 0);
		uncertain.release();
		await vi.waitFor(() => assert.equal(busy.reported.length, 1));
		const [report] = busy.reported;
		assert.equal(report!.from.id, "parent-id");
		// Delivery feedback, with the whole card in the message the inbox saves.
		assert.match(report!.message.replyError ?? "", /^Message to "parent": outcome unknown, it may still arrive\. /);
		assert.equal(
			report!.message.content.text,
			`Your progress update to parent did not arrive as sent.\n\nUpdate:\n> Halfway\n\n${report!.message.replyError}`,
		);
		assert.deepEqual(busy.appended, [], "an update that may not have arrived is not recorded as sent");

		// A late delivery is recorded as sent, and the subagent hears nothing more.
		const saved = deferred();
		const slow = fixture("supervisor", { supervisorSendGate: saved.promise });
		await slow.tool.execute(
			"call",
			{ action: "supervisor", reason: "progress_update", message: "Halfway" },
			undefined,
			undefined,
			context,
		);
		saved.release();
		await vi.waitFor(() =>
			assert.deepEqual(
				slow.appended.map(({ customType }) => customType),
				["intercom_sent"],
			),
		);
		assert.deepEqual(slow.reported, []);
	});

	test("intercom supervisor progress_update to a supervisor without a live session is queued, not failed (#4639)", async () => {
		const queued = fixture("supervisor", {
			supervisorSendResult: { delivered: false, queued: true, target: "offline session", position: 1 },
		});
		const updated = await queued.tool.execute(
			"call",
			{ action: "supervisor", reason: "progress_update", message: "Halfway" },
			undefined,
			undefined,
			context,
		);
		assert.equal(updated.isError, false);
		assert.equal(
			updated.content[0]?.text,
			"Progress update queued for supervisor parent: it has no live session now and receives it when it is back",
		);
		const queuedResult = updated as unknown as { content: Array<{ type: string }>; details: object };
		assert.equal(queuedResult.content[0]?.type, "text");
		assert.deepEqual(queuedResult.details, { messageId: "sent", delivered: false, queued: true });
		const delivered = fixture("supervisor");
		const sent = (await delivered.tool.execute(
			"call",
			{ action: "supervisor", reason: "progress_update", message: "Halfway" },
			undefined,
			undefined,
			context,
		)) as unknown as { content: Array<{ type: string; text: string }>; details: object };
		assert.equal(sent.content[0]?.type, "text");
		assert.equal(sent.content[0]?.text, "Progress update sent to supervisor parent");
		assert.deepEqual(sent.details, { messageId: "sent", delivered: true });
		const refused = fixture("supervisor", {
			supervisorSendResult: { delivered: false, reason: "Session not found" },
		});
		const failed = await refused.tool.execute(
			"call",
			{ action: "supervisor", reason: "progress_update", message: "Halfway" },
			undefined,
			undefined,
			context,
		);
		assert.equal(failed.isError, true);
		assert.equal(failed.content[0]?.text, 'Message to "parent" was not delivered: Session not found');
	});

	test("a send or progress update whose message may have reached its recipient reports its outcome unknown and says not to send it again", async () => {
		const reason = "The recipient did not confirm that it saved the message in time; it may still save and show it.";
		const uncertain = { delivered: false, reason, reasonCode: "outcome_unknown" };
		const send = fixture("intercom", { sendResult: uncertain });
		const sent = (await send.tool.execute(
			"call",
			{ action: "send", to: "parent", message: "Update" },
			undefined,
			undefined,
			context,
		)) as unknown as { content: Array<{ text: string }>; isError: boolean; details: { outcome?: string } };
		const ask = fixture("intercom", { sendResult: uncertain });
		const asked = (await ask.tool.execute(
			"call",
			{ action: "ask", to: "parent", message: "Which file?" },
			undefined,
			undefined,
			context,
		)) as unknown as { content: Array<{ text: string }>; isError: boolean; details: { outcome?: string } };
		const progress = fixture("supervisor", { supervisorSendResult: uncertain });
		const updated = (await progress.tool.execute(
			"call",
			{ action: "supervisor", reason: "progress_update", message: "Halfway" },
			undefined,
			undefined,
			context,
		)) as unknown as { content: Array<{ text: string }>; isError: boolean; details: { outcome?: string } };
		for (const result of [sent, asked, updated]) {
			assert.equal(result.isError, true);
			assert.equal(result.details.outcome, "unknown");
			const text = result.content[0]?.text ?? "";
			assert.doesNotMatch(text, /was not delivered/);
			assert.match(text, /^Message to "parent": outcome unknown, it may still arrive\. /);
			assert.match(text, /it may still save and show it/);
			assert.match(text, /Check with the recipient before sending it again, because a new send is a new message\.$/);
		}
	});

	test("intercom supervisor need_decision queued for a supervisor without a live session waits for its reply (#4639)", async () => {
		const current = fixture("supervisor", {
			supervisorSendResult: { delivered: false, queued: true, target: "offline session", position: 1 },
		});
		const execution = current.tool.execute(
			"call",
			{ action: "supervisor", reason: "need_decision", message: "Choose" },
			undefined,
			undefined,
			context,
		);
		await sleep(20);
		assert.equal(current.sent.length, 1, "the question went out");
		current.reply("Use A");
		const result = await execution;
		assert.equal(result.isError, false, result.content[0]?.text);
		assert.match(result.content[0]?.text ?? "", /Reply from supervisor:\*\*\nUse A/);

		const refused = fixture("supervisor", {
			supervisorSendResult: { delivered: false, reason: "Session not found" },
		});
		const failed = await refused.tool.execute(
			"call",
			{ action: "supervisor", reason: "need_decision", message: "Choose" },
			undefined,
			undefined,
			context,
		);
		assert.equal(failed.isError, true);
		assert.equal(failed.content[0]?.text, 'Message to "parent" was not delivered: Session not found');
	});

	test("intercom supervisor whose ask failed returns the failure, never a supervisor reply, for decisions and interviews (#5188)", async () => {
		const ended = 'Session "boss" ended before replying';
		for (const params of [
			{ action: "supervisor", reason: "need_decision", message: "Choose" },
			{
				action: "supervisor",
				reason: "interview_request",
				message: "Answer",
				interview: { questions: [{ id: "choice", type: "text", question: "Proceed?" }] },
			},
		]) {
			const current = fixture("supervisor");
			const execution = current.tool.execute("call", params, undefined, undefined, context);
			await sleep(20);
			current.reply(ended, ended);
			const result = (await execution) as unknown as {
				content: Array<{ text: string }>;
				isError: boolean;
				details: object;
			};
			assert.equal(result.isError, true, params.reason);
			assert.equal(result.content[0]?.text, `Failed: ${ended}`);
			assert.deepEqual(result.details, { error: true, replyTo: current.sent[0]?.message.messageId });
		}
	});

	// #2840: cancelling the child cannot retract an already accepted progress update.
	test("cancelling the call preserves an in-flight progress update's transport receipt", async () => {
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const cancel = new AbortController();
		const progress = fixture("supervisor", {
			onSupervisorSend: () => started.resolve(),
			supervisorSendGate: finish.promise,
		});
		const execution = progress.tool.execute(
			"call",
			{ action: "supervisor", reason: "progress_update", message: "Accepted finding" },
			cancel.signal,
			undefined,
			context,
		);
		await started.promise;
		cancel.abort();
		finish.resolve();
		const result = await execution;

		assert.equal(result.isError, false);
		assert.match(result.content[0]?.text ?? "", /Progress update sent to supervisor/);
	});
});

type EventPayload = Record<string, unknown>;

function joinedBus(emitter: EventEmitter, order: string[]) {
	return {
		on(channel: string, handler: (payload: EventPayload) => void) {
			emitter.on(channel, handler);
			return () => emitter.off(channel, handler);
		},
		emit(channel: string, payload: EventPayload) {
			if (channel.endsWith("detach-request")) order.push(String(payload.phase));
			emitter.emit(channel, payload);
		},
	};
}

test("a child-scoped event bus claims the exact live parent execution through the process channel", async () => {
	const dir = mkdtempSync(join(tmpdir(), "atomic-parent-ask-claim-"));
	const gate = deferred();
	const emitter = new EventEmitter();
	const listenerReady = Promise.withResolvers<void>();
	const interruptController = new AbortController();
	let captured: ParentAskHandoffRequest | undefined;
	const bus = {
		on(channel: string, handler: (payload: unknown) => void) {
			emitter.on(channel, handler);
			if (channel === PARENT_ASK_HANDOFF_REQUEST_EVENT) listenerReady.resolve();
			return () => emitter.off(channel, handler);
		},
		emit(channel: string, payload: unknown) {
			emitter.emit(channel, payload);
		},
	};
	const childEmitter = new EventEmitter();
	const childBus = {
		on(channel: string, handler: (payload: unknown) => void) {
			childEmitter.on(channel, handler);
			return () => childEmitter.off(channel, handler);
		},
		emit(channel: string, payload: unknown) {
			childEmitter.emit(channel, payload);
		},
	};
	try {
		const foreground = runSync(dir, [agentConfig()], "fake-worker", "task", {
			cwd: dir,
			runId: "exact-run",
			index: 0,
			intercomSessionName: "subagent-fake-worker-exact-run-1",
			orchestratorIntercomTarget: "parent-id",
			intercomEvents: bus,
			interruptSignal: interruptController.signal,
			onParentAskHandoff: (request) => {
				captured = request;
				interruptController.abort();
			},
			testSession: { output: "must not complete", promptGate: gate.promise, abortResolvesPrompt: true },
		});
		const registered = await Promise.race([listenerReady.promise.then(() => true), sleep(100).then(() => false)]);
		if (!registered) {
			interruptController.abort();
			await foreground;
			assert.fail("parent-ask listener was not registered");
		}
		const claimed = requestParentAskHandoff(
			childBus as never,
			{
				runId: "exact-run",
				index: "0",
				agent: "fake-worker",
				sessionName: "subagent-fake-worker-exact-run-1",
				orchestratorTarget: "parent-id",
			},
			{ kind: "decision", question: "Which option?" },
		);
		const result = await foreground;

		assert.equal(claimed, true);
		assert.equal(captured?.question, "Which option?");
		assert.equal(result.status, "interrupted");
		assert.equal(result.interrupted, true);
		assert.notEqual(result.finalOutput, "must not complete");
		assert.equal(
			requestParentAskHandoff(
				childBus as never,
				{
					runId: "exact-run",
					index: "0",
					agent: "fake-worker",
					sessionName: "subagent-fake-worker-exact-run-1",
					orchestratorTarget: "parent-id",
				},
				{ kind: "decision", question: "After cleanup" },
			),
			false,
		);
	} finally {
		gate.release();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a parent ask request can be claimed only once", () => {
	const emitter = new EventEmitter();
	const events = {
		on(channel: string, handler: (payload: unknown) => void) {
			emitter.on(channel, handler);
			return () => emitter.off(channel, handler);
		},
		emit(channel: string, payload: unknown) {
			emitter.emit(channel, payload);
		},
	};
	let claims = 0;
	for (let listener = 0; listener < 2; listener++) {
		registerExecutionParentAskHandoff(
			{
				runId: "same-run",
				index: 0,
				intercomSessionName: "same-child",
				orchestratorIntercomTarget: "same-parent",
				intercomEvents: events,
				onParentAskHandoff: () => {
					claims += 1;
				},
			},
			{ agent: "worker", isUnavailable: () => false },
		);
	}
	const unmatched: ParentAskHandoffRequest[] = [
		{
			runId: "other-run",
			index: 0,
			agent: "worker",
			childIntercomTarget: "same-child",
			orchestratorTarget: "same-parent",
			kind: "decision",
			question: "wrong run",
			claimed: false,
		},
		{
			runId: "same-run",
			index: 1,
			agent: "worker",
			childIntercomTarget: "same-child",
			orchestratorTarget: "same-parent",
			kind: "decision",
			question: "wrong index",
			claimed: false,
		},
		{
			runId: "same-run",
			index: 0,
			agent: "worker",
			childIntercomTarget: "other-child",
			orchestratorTarget: "same-parent",
			kind: "decision",
			question: "wrong child",
			claimed: false,
		},
	];
	for (const candidate of unmatched) events.emit(PARENT_ASK_HANDOFF_REQUEST_EVENT, candidate);
	assert.ok(unmatched.every((candidate) => !candidate.claimed));
	assert.equal(claims, 0);
	const request: ParentAskHandoffRequest = {
		runId: "same-run",
		index: 0,
		agent: "worker",
		childIntercomTarget: "same-child",
		orchestratorTarget: "same-parent",
		kind: "decision",
		question: "one owner",
		claimed: false,
	};
	events.emit(PARENT_ASK_HANDOFF_REQUEST_EVENT, request);
	assert.equal(request.claimed, true);
	assert.equal(claims, 1);
});

for (const kind of ["intercom", "supervisor"] as const) {
	test(`joined production inbound handoff resumes ${kind === "intercom" ? "generic ask" : "intercom supervisor need_decision"}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), `atomic-intercom-joined-${kind}-`));
		const gate = deferred();
		try {
			const emitter = new EventEmitter();
			const order: string[] = [];
			const bus = joinedBus(emitter, order);
			const piForHandoff = { events: bus };
			const childTarget = "subagent-worker-joined-1";
			const recovered: SingleResult[] = [];
			const recoveredExit = Promise.withResolvers<SingleResult>();
			const cwdVerdict = await checkLaunchCwd(dir);
			const foreground = runSync(
				dir,
				[{ ...agentConfig(), systemPrompt: "Intercom orchestration channel" }],
				"fake-worker",
				"task",
				{
					cwd: dir,
					cwdVerdict,
					runId: "joined",
					index: 0,
					intercomSessionName: childTarget,
					allowIntercomDetach: true,
					intercomEvents: bus,
					testSession: { output: "eventual recovered child result", promptGate: gate.promise },
					onDetachedExit: (value) => {
						recovered.push(value);
						recoveredExit.resolve(value);
					},
				},
			);

			let registered: Tool | undefined;
			const slot = new ReplyWaiterRegistry();
			const surfaced: Message[] = [];
			const handoff = new ForegroundDetachHandoff(piForHandoff as never, 1000);
			const from: SessionInfo = {
				id: "child-id",
				name: childTarget,
				cwd: dir,
				model: "test",
				pid: 1,
				startedAt: 1,
				lastActivity: 1,
				status: "thinking",
			};
			const client = {
				sessionId: "child-id",
				async listSessions() {
					return [];
				},
				async send(
					_to: string,
					outgoing: { messageId?: string; text: string; expectsReply?: boolean; replyTo?: string },
				) {
					const message: Message = {
						id: outgoing.messageId ?? "missing",
						timestamp: Date.now(),
						expectsReply: outgoing.expectsReply,
						replyTo: outgoing.replyTo,
						content: { text: outgoing.text },
					};
					await handleForegroundInboundDelivery({
						handoff,
						from,
						message,
						generation: 7,
						isCurrent: () => true,
						surface: () => {
							order.push("surface");
							surfaced.push(message);
						},
						onUnclaimed: () => {
							throw new Error("exact foreground owner was not found");
						},
					});
					return { id: message.id, delivered: true };
				},
				async sendToSupervisor(
					_to: string,
					outgoing: { messageId?: string; text: string; expectsReply?: boolean; replyTo?: string },
				) {
					return this.send(_to, outgoing);
				},
			};
			const common = {
				ensureConnected: async () => client,
				syncPresenceIdentity() {},
				resolveSessionTarget: async () => "parent-id",
				beginReplyWait(from: string, replyTo: string, signal?: AbortSignal) {
					return slot.begin(from, replyTo, signal);
				},
				hasReplyWaiter: () => slot.has(),
			};
			const toolPi = {
				registerTool(value: Tool) {
					registered = value;
				},
				async appendEntry() {},
			};
			registerIntercomTool(
				toolPi as never,
				{
					...common,
					confirmSend: false,
					replyTracker: new ReplyTracker(),
					childOrchestratorMetadata:
						kind === "supervisor"
							? {
									orchestratorTarget: "parent",
									runId: "joined",
									agent: "worker",
									index: 0,
								}
							: null,
				} as never,
			);
			assert.ok(registered);
			const params =
				kind === "intercom"
					? { action: "ask", to: "parent", message: "Choose" }
					: { action: "supervisor", reason: "need_decision", message: "Choose" };
			const toolExecution = registered.execute("call", params, undefined, undefined, context);

			const detached = await foreground;
			assert.equal(detached.status, "continued");
			assert.equal(detached.detached, true);
			assert.equal(surfaced.length, 1);
			assert.deepEqual(order.slice(0, 3), ["probe", "commit", "surface"]);
			assert.equal(slot.pending()[0]?.replyTo, surfaced[0]?.id);
			order.push("reply");
			const routed = routeIncomingReply(
				slot.pending(),
				{
					id: "parent-id",
					name: "parent",
					cwd: dir,
					model: "test",
					pid: 2,
					startedAt: 1,
					lastActivity: 1,
					status: "suspended",
				},
				{ id: "parent-reply", timestamp: Date.now(), replyTo: surfaced[0]?.id, content: { text: "Approved" } },
			);
			assert.equal(routed, true, "production routing seam accepts the exact threaded parent reply");
			const resumed = await toolExecution;
			assert.equal(resumed.isError, false);
			assert.match(resumed.content[0]?.text ?? "", /Approved/);
			order.push("continued");
			gate.release();
			const recoveredResult = await recoveredExit.promise;
			assert.equal(recovered.length, 1);
			assert.equal(recoveredResult.status, "ok", recoveredResult.error);
			assert.match(recoveredResult.finalOutput ?? "", /eventual recovered child result/);
			assert.ok(order.indexOf("continued") > order.indexOf("reply"));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
}
