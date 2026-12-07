import { isProxy } from "node:util/types";
import type { AgentMessage } from "@bastani/atomic-agent-core";
import type { Message } from "@bastani/atomic-ai/compat";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { describe, expect, it } from "vitest";
import { finalizeProjectedMessages } from "../src/core/agent-session-boundaries.ts";
import type { AgentSessionInternalSurface } from "../src/core/agent-session-methods.ts";
import type { VerbatimCompactionDetails } from "../src/core/compaction/index.ts";
import { uniquifyToolCallIds } from "../src/core/context-tool-pairing.ts";
import {
	convertToLlmWithForkBoundaries,
	deferMessagesInterleavedWithToolBatch,
	LlmConversion,
	PER_MESSAGE_CONTEXT_TRANSFORM,
	PerMessageTransformRun,
	repairOrphanToolResults,
	type ToolCallPairRepairOptions,
	ToolPairing,
} from "../src/core/messages.ts";
import { buildSessionProjection, SessionManager } from "../src/core/session-manager.ts";
import { reopenedCompletionName } from "../src/core/tasks/reopened-completion.ts";
import { createHarness } from "./suite/harness.ts";

// Each request of a conversation reuses what the previous request built. These tests drive the reuse through random
// conversations and check after every step that it gives exactly what building everything again gives.

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

type Random = () => number;
const pick = <T>(next: Random, items: readonly T[]): T => items[Math.floor(next() * items.length)]!;

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
// A small pool, so ids repeat, go missing, and results answer calls that were never made.
const ids = ["a", "b", "c", ""];

function randomMessage(next: Random, time: number): AgentMessage {
	const kind = pick(next, [
		"assistant",
		"assistant",
		"assistant",
		"result",
		"result",
		"result",
		"user",
		"custom",
		"system",
		"bash",
		"summary",
	]);
	switch (kind) {
		case "assistant": {
			const calls = Math.floor(next() * 3);
			return {
				role: "assistant",
				content: [
					{ type: "text", text: `reply ${time}` },
					...Array.from({ length: calls }, (_, index) => {
						const id = pick(next, ids);
						return next() < 0.1
							? { type: "toolCall" as const, name: "read", arguments: { index } }
							: { type: "toolCall" as const, id, name: "read", arguments: { index } };
					}),
				],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage,
				stopReason: pick(next, ["toolUse", "toolUse", "stop", "error", "length"] as const),
				timestamp: time,
			};
		}
		case "result":
			return {
				role: "toolResult",
				toolCallId: pick(next, [...ids, "zzz"]),
				toolName: "read",
				content: [{ type: "text", text: `result ${time}` }],
				isError: false,
				timestamp: time,
			};
		case "user":
			return { role: "user", content: next() < 0.2 ? "" : `ask ${time}`, timestamp: time };
		case "custom":
			return {
				role: "custom",
				customType: "notice",
				content: `notice ${time}`,
				display: next() < 0.5,
				...(next() < 0.3 ? { excludeFromContext: true } : {}),
				timestamp: time,
			} as AgentMessage;
		case "system":
			return { role: "system", content: `prompt ${time}`, timestamp: time } as AgentMessage;
		case "bash":
			return {
				role: "bashExecution",
				command: "ls",
				output: `out ${time}`,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				...(next() < 0.3 ? { excludeFromContext: true } : {}),
				timestamp: time,
			} as AgentMessage;
		default:
			return {
				role: "branchSummary",
				summary: next() < 0.2 ? "" : `summary ${time}`,
				fromId: "x",
				timestamp: time,
			} as AgentMessage;
	}
}

/**
 * The next list of messages a conversation sends: usually the previous one with messages added, sometimes the same,
 * and sometimes changed earlier on, as an edit, a compaction or a move to another branch changes it.
 */
function nextMessages(next: Random, previous: AgentMessage[], time: () => number): AgentMessage[] {
	const messages = changedMessages(next, previous, time);
	if (next() < 0.5) return messages;
	// A request projects its prompt anew: each system message is a new object, sometimes with other text.
	return messages.map((message) =>
		message.role === "system"
			? ({ ...message, content: next() < 0.5 ? message.content : `prompt ${time()}` } as AgentMessage)
			: message,
	);
}

function changedMessages(next: Random, previous: AgentMessage[], time: () => number): AgentMessage[] {
	const roll = next();
	const fresh = () => randomMessage(next, time());
	if (roll < 0.6) return [...previous, ...Array.from({ length: 1 + Math.floor(next() * 4) }, fresh)];
	if (roll < 0.7) return previous.slice();
	if (previous.length === 0) return [fresh()];
	const at = Math.floor(next() * previous.length);
	if (roll < 0.8) return [...previous.slice(0, at), fresh(), ...previous.slice(at + 1)];
	if (roll < 0.88) return previous.slice(0, at);
	if (roll < 0.95) return [...previous.slice(0, at), fresh(), ...previous.slice(at)];
	return Array.from({ length: Math.floor(next() * 8) }, fresh);
}

function pairEverything(messages: AgentMessage[], options: ToolCallPairRepairOptions): AgentMessage[] {
	return repairOrphanToolResults(deferMessagesInterleavedWithToolBatch(uniquifyToolCallIds(messages)), options);
}

describe("a request's tool pairing, reusing the previous request's", () => {
	it("pairs every conversation exactly as pairing all of its messages again", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const next = random(seed);
			let clock = 0;
			const time = () => ++clock;
			const pairing = new ToolPairing();
			let messages: AgentMessage[] = [];
			let inFlight = new Set<string>();
			for (let step = 0; step < 40; step++) {
				messages = nextMessages(next, messages, time);
				if (next() < 0.1) inFlight = new Set(ids.filter(() => next() < 0.3));
				const options = { repairTrailing: next() < 0.5, inFlightToolCallIds: inFlight };
				const settled = next() < 0.3 ? Math.floor(next() * (messages.length + 1)) : messages.length;
				const want = pairEverything(messages, options);
				const got = pairing.pair(messages, options, settled);
				const context = `seed ${seed} step ${step}`;
				expect(JSON.stringify(got), context).toBe(JSON.stringify(want));
				expect(got === messages, context).toBe(want === messages);
				// What callers do with the list they get, and with the list they passed, changes nothing later.
				if (got !== messages) got.push(randomMessage(next, time()));
				if (next() < 0.2) messages = [...messages];
			}
		}
	});

	it("reads the latest assistant message again, which its turn can still change in place", () => {
		const pairing = new ToolPairing();
		const call = {
			role: "assistant",
			content: [{ type: "toolCall", id: "", name: "read", arguments: {} }],
			api: "faux",
			provider: "faux",
			model: "faux",
			usage,
			stopReason: "toolUse",
			timestamp: 2,
		} as AgentMessage;
		const notice = { role: "user", content: "admitted while the call runs", timestamp: 2 } as AgentMessage;
		const messages: AgentMessage[] = [{ role: "user", content: "ask", timestamp: 1 }, call, notice];
		pairing.pair(messages, { repairTrailing: true });
		// An extension replaces the reply as its message ends, in place, naming the call.
		(call as { content: Array<{ id: string }> }).content[0]!.id = "toolu_9";
		const result = {
			role: "toolResult",
			toolCallId: "toolu_9",
			toolName: "read",
			content: [{ type: "text", text: "done" }],
			isError: false,
			timestamp: 3,
		} as AgentMessage;
		const extended = [...messages, result];
		expect(JSON.stringify(pairing.pair(extended, { repairTrailing: true }))).toBe(
			JSON.stringify(pairEverything(extended, { repairTrailing: true })),
		);
	});
});

describe("a request's conversion for the model, reusing the previous request's", () => {
	it("converts a message after the latest assistant message again, which can still change in place", () => {
		const conversion = new LlmConversion();
		const prompt = { role: "user", content: [{ type: "text", text: "first wording" }], timestamp: 3 } as AgentMessage;
		const messages: AgentMessage[] = [
			{ role: "user", content: "ask", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "text", text: "answer" }],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage,
				stopReason: "stop",
				timestamp: 2,
			},
			prompt,
		];
		conversion.convert(messages);
		// An extension replaces the prompt as its message ends, in place.
		(prompt as { content: unknown }).content = [{ type: "text", text: "second wording" }];
		expect(JSON.stringify(conversion.convert(messages))).toBe(
			JSON.stringify(convertToLlmWithForkBoundaries(messages)),
		);
	});

	it("converts every conversation exactly as converting all of its messages again", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const next = random(seed * 7919);
			let clock = 0;
			const time = () => ++clock;
			const conversion = new LlmConversion();
			let messages: AgentMessage[] = [];
			for (let step = 0; step < 40; step++) {
				messages = nextMessages(next, messages, time);
				let wantRows: (Message | undefined)[] = [];
				let gotRows: (Message | undefined)[] = [];
				const want = convertToLlmWithForkBoundaries(messages, (rows) => {
					wantRows = rows;
				});
				const got = conversion.convert(messages, (rows) => {
					gotRows = rows;
				});
				const context = `seed ${seed} step ${step}`;
				expect(JSON.stringify(got), context).toBe(JSON.stringify(want));
				expect(JSON.stringify(gotRows), context).toBe(JSON.stringify(wantRows));
				got.push({ role: "user", content: "pushed by a caller", timestamp: 0 });
			}
		}
	});
});

const verbatim: VerbatimCompactionDetails = {
	strategy: "verbatim-lines",
	promptVersion: 3,
	parameters: { compression_ratio: 0.5, preserve_recent: 2, query: "test" },
	stats: {
		linesBefore: 2,
		linesDeleted: 1,
		linesKept: 1,
		rangeCount: 1,
		tokensBefore: 100,
		tokensAfter: 50,
		percentReduction: 50,
	},
	rung: "planned",
};

/** The model projection of the manager's active leaf, built from its whole branch without anything it held. */
function projectAgain(manager: SessionManager) {
	return buildSessionProjection(
		manager.getEntries(),
		manager.getLeafId(),
		undefined,
		manager.getSessionId(),
		manager.getBranch(),
		"model",
	);
}

function shape(projection: ReturnType<typeof projectAgain>): string {
	return JSON.stringify({
		entries: projection.entries.map(({ sourceEntry, messages }) => [sourceEntry.id, messages]),
		messages: projection.messages,
		// The header a reopened card of the old shape shows is kept beside the message, not in it.
		names: projection.messages.map((message) =>
			message.role === "custom" ? (reopenedCompletionName(message, isProxy) ?? null) : null,
		),
		thinkingLevel: projection.thinkingLevel,
		model: projection.model,
	});
}

/**
 * A task completion's card as an old release saved it: no result, a notice without its line or agent name, and only
 * its title to say which subagent stopped. Its header comes from the completion's intent, wherever that is saved.
 */
function oldCompletionCard(completionId: string, taskId: string, name: string) {
	const title = `Subagent ${name} killed (non-resumable): paused · awaiting resume: A`;
	return {
		content: title,
		details: { completionId, notification: { title, status: "cancelled", preview: "", taskId, taskKind: "agent" } },
	};
}

/** The intent that settles a completion as cancelled by its user, which names the old card's subagent. */
function cancelledIntent(completionId: string, taskId: string) {
	return { completionId, taskId, result: { kind: "cancelled", cause: "user" } };
}

/** A task completion's card as this release saves it, with its result, which never reads an intent. */
function completionCard(completionId: string, taskId: string) {
	const title = `Subagent worker completed: ${taskId}`;
	return {
		content: title,
		details: {
			completionId,
			notification: { title, status: "completed", preview: "", taskId, taskKind: "agent", agentName: "worker" },
			result: { kind: "completed", output: {} },
		},
	};
}

async function randomOperation(next: Random, manager: SessionManager, time: () => number): Promise<void> {
	const branch = manager.getBranch();
	const messageIds = branch.filter((entry) => entry.type === "message").map((entry) => entry.id);
	const roll = next();
	if (roll < 0.45) {
		const message = randomMessage(next, time());
		if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") {
			await manager.appendMessage(message);
		} else {
			await manager.appendMessage({ role: "user", content: `ask ${time()}`, timestamp: time() });
		}
	} else if (roll < 0.52) {
		await manager.appendThinkingLevelChange(pick(next, ["low", "high"]));
	} else if (roll < 0.57) {
		await manager.appendModelChange("faux", pick(next, ["one", "two"]));
	} else if (roll < 0.6) {
		await manager.appendCustomEntry(pick(next, ["note", "task-completion-intent"]), { completionId: "c1" });
	} else if (roll < 0.66) {
		const completion = pick(next, ["c2", "c3"]);
		const task = `t-${completion}`;
		const kind = pick(next, ["old card", "card", "intent"] as const);
		if (kind === "intent") {
			await manager.appendCustomEntry("task-completion-intent", cancelledIntent(completion, task));
		} else {
			const card =
				kind === "card" ? completionCard(completion, task) : oldCompletionCard(completion, task, "worker");
			await manager.appendCustomMessageEntry("task-completion", card.content, true, card.details);
		}
	} else if (roll < 0.7) {
		await manager.appendCustomMessageEntry(
			pick(next, ["notice", "task-completion"]),
			`card ${time()}`,
			next() < 0.5,
			{ completionId: "c1" },
			next() < 0.2,
		);
	} else if (roll < 0.74 && branch.length > 0) {
		await manager.appendLabelChange(pick(next, branch).id, next() < 0.5 ? "mark" : undefined);
	} else if (roll < 0.79 && messageIds.length > 0) {
		await manager.appendContextEdit(pick(next, messageIds), next() < 0.3 ? null : { content: `edited ${time()}` });
	} else if (roll < 0.83 && messageIds.length > 1) {
		await manager.appendCompaction(`compacted ${time()}`, pick(next, [null, ...messageIds]), 100, verbatim);
	} else if (roll < 0.9 && branch.length > 1) {
		await manager.branch(pick(next, branch).id);
	} else if (roll < 0.94 && branch.length > 1) {
		await manager.branchWithSummary(pick(next, branch).id, next() < 0.3 ? "" : `left ${time()}`);
	} else {
		await manager.appendSessionInfo(`name ${time()}`);
	}
}

describe("a session's request projection, extended after appends", () => {
	it("extends over a task completion's intent and card, keeping the earlier cards", async () => {
		const manager = SessionManager.inMemory();
		await manager.appendMessage({ role: "user", content: "ask", timestamp: 1 });
		const first = completionCard("c1", "t1");
		await manager.appendCustomMessageEntry("task-completion", first.content, true, first.details);
		const card = manager.buildRequestProjection().messages.at(-1);
		await manager.appendCustomEntry("task-completion-intent", { completionId: "c2", taskId: "t2" });
		const second = completionCard("c2", "t2");
		await manager.appendCustomMessageEntry("task-completion", second.content, true, second.details);
		const projected = manager.buildRequestProjection();
		expect(projected.messages.at(-2)).toBe(card);
		expect(shape(projected)).toBe(shape(projectAgain(manager)));
	});

	it("projects the branch again for a card of the old shape, which takes its name from an intent before it", async () => {
		const manager = SessionManager.inMemory();
		await manager.appendMessage({ role: "user", content: "ask", timestamp: 1 });
		manager.buildRequestProjection();
		await manager.appendCustomEntry("task-completion-intent", cancelledIntent("c1", "t1"));
		const old = oldCompletionCard("c1", "t1", "worker ops");
		await manager.appendCustomMessageEntry("task-completion", old.content, true, old.details);
		const projected = manager.buildRequestProjection();
		expect(reopenedCompletionName(projected.messages.at(-1) as never, isProxy)).toBe("worker ops");
		expect(shape(projected)).toBe(shape(projectAgain(manager)));
	});

	it("gives each reader its own card, while each request keeps the same one", async () => {
		const manager = SessionManager.inMemory();
		await manager.appendMessage({ role: "user", content: "ask", timestamp: 1 });
		await manager.appendCustomMessageEntry("notice", "original", true);
		const card = () => manager.buildSessionContext().messages.at(-1) as { content: unknown };
		card().content = "changed by a reader";
		expect(card().content).toBe("original");
		expect(manager.buildRequestProjection().messages.at(-1)).toBe(manager.buildRequestProjection().messages.at(-1));
	});

	it("projects every session exactly as projecting its whole branch again", async () => {
		for (let seed = 1; seed <= 60; seed++) {
			const next = random(seed * 104729);
			let clock = 0;
			const time = () => ++clock;
			const manager = SessionManager.inMemory();
			for (let step = 0; step < 50; step++) {
				await randomOperation(next, manager, time);
				const context = `seed ${seed} step ${step}`;
				const projected = manager.buildRequestProjection();
				expect(shape(projected), context).toBe(shape(projectAgain(manager)));
				// A caller's changes to the lists it gets are its own.
				projected.messages.push({ role: "user", content: "pushed by a caller", timestamp: 0 });
				projected.entries.at(-1)?.messages.push({ role: "user", content: "pushed by a caller", timestamp: 0 });
				projected.entries.pop();
				if (projected.model) projected.model.modelId = "changed by a caller";
				if (next() < 0.3)
					expect(shape(manager.buildRequestProjection()), context).toBe(shape(projectAgain(manager)));
			}
		}
	});
});

/** Messages that record which of them anything reads. */
function watched(messages: AgentMessage[]): { messages: AgentMessage[]; read: Set<object> } {
	const read = new Set<object>();
	return {
		read,
		messages: messages.map(
			(message) =>
				new Proxy(message, {
					get(target, key, receiver) {
						read.add(target);
						return Reflect.get(target, key, receiver);
					},
				}),
		),
	};
}

function longConversation(turns: number, from = 0): AgentMessage[] {
	return Array.from({ length: turns }, (_, index): AgentMessage[] => {
		const turn = from + index;
		return [
			{ role: "user", content: `ask ${turn}`, timestamp: turn * 3 },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: `call_${turn}`, name: "read", arguments: {} }],
				api: "faux",
				provider: "faux",
				model: "faux",
				usage,
				stopReason: "toolUse",
				timestamp: turn * 3 + 1,
			},
			{
				role: "toolResult",
				toolCallId: `call_${turn}`,
				toolName: "read",
				content: [{ type: "text", text: "done" }],
				isError: false,
				timestamp: turn * 3 + 2,
			},
		];
	}).flat();
}

describe("the work of a request that follows another", () => {
	it("pairs only the latest turn and what follows it, however long the conversation", () => {
		const { messages, read } = watched(longConversation(500));
		const pairing = new ToolPairing();
		pairing.pair(messages, { repairTrailing: true });
		expect(read.size).toBe(1_500);
		read.clear();
		pairing.pair([...messages, ...longConversation(1, 500)], { repairTrailing: true });
		// The previous latest turn's assistant message and result, then the new turn.
		expect(read.size).toBe(2);
	});

	it("converts only the latest turn and what follows it, however long the conversation", () => {
		const { messages, read } = watched(longConversation(500));
		const conversion = new LlmConversion();
		conversion.convert(messages);
		expect(read.size).toBe(1_500);
		read.clear();
		conversion.convert([...messages, ...longConversation(1, 500)]);
		expect(read.size).toBe(2);
	});
});

describe("a session whose context goes through a projection transform it was given", () => {
	it("hands the transform messages read anew, so a change it makes does not carry into the next refresh", async () => {
		const harness = await createHarness({
			initialContextTransform: (messages) => {
				for (const message of messages)
					if (message.role === "custom" && typeof message.content === "string") message.content += " (seen)";
				return messages;
			},
		});
		try {
			await harness.sessionManager.appendCustomMessageEntry("notice", "a card", true);
			const card = () =>
				harness.session.messages.find((message) => message.role === "custom") as { content: string } | undefined;
			harness.session.refreshContext();
			harness.session.refreshContext();
			expect(card()?.content).toBe("a card (seen)");
		} finally {
			await harness.cleanup();
		}
	});
});

/** A transform with a per-message form, as a subagent's child session has: leaves out "parent-only" cards, takes `b` calls out of assistant turns. */
function perMessageTransform(calls: { count: number }) {
	const each = (message: AgentMessage): AgentMessage | undefined => {
		calls.count++;
		if (message.role === "custom" && message.customType === "parent-only") return undefined;
		if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
		const content = message.content.filter((block) => !(block.type === "toolCall" && block.id === "b"));
		if (content.length === message.content.length) return message;
		return content.length === 0 ? undefined : { ...message, content };
	};
	const list = (messages: AgentMessage[]) =>
		messages.flatMap((message) => {
			const made = each(message);
			return made === undefined ? [] : [made];
		});
	return Object.assign(list, { [PER_MESSAGE_CONTEXT_TRANSFORM]: each });
}

describe("a session whose context transform has a per-message form", () => {
	it("refreshes its context exactly as projecting, pairing and transforming its whole branch again", async () => {
		for (let seed = 1; seed <= 25; seed++) {
			const next = random(seed * 7919);
			let clock = 0;
			const time = () => ++clock;
			const calls = { count: 0 };
			const transform = perMessageTransform(calls);
			const harness = await createHarness({ initialContextTransform: transform });
			try {
				const manager = harness.sessionManager;
				for (let step = 0; step < 40; step++) {
					if (next() < 0.15)
						await manager.appendCustomMessageEntry("parent-only", `for the parent ${time()}`, true);
					else await randomOperation(next, manager, time);
					harness.session.refreshContext();
					const expected = transform(pairEverything(projectAgain(manager).messages, { repairTrailing: true }));
					expect(JSON.stringify(harness.session.messages), `seed ${seed} step ${step}`).toBe(
						JSON.stringify(expected),
					);
				}
			} finally {
				await harness.cleanup();
			}
		}
	});

	it("gives each request a list of its own, which its run adds to without changing what the next request extends", async () => {
		for (const initialContextTransform of [undefined, perMessageTransform({ count: 0 })]) {
			const harness = await createHarness({ initialContextTransform });
			try {
				const manager = harness.sessionManager;
				for (const message of longConversation(3)) await manager.appendMessage(message as Message);
				harness.setResponses([
					fauxAssistantMessage([fauxToolCall("read", { path: "a" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("done"),
				]);
				await harness.session.prompt("go on");
				expect(shape(manager.buildRequestProjection())).toBe(shape(projectAgain(manager)));
			} finally {
				await harness.cleanup();
			}
		}
	});

	it("transforms only the messages appended since the previous update, however long the conversation", async () => {
		const calls = { count: 0 };
		const harness = await createHarness({ initialContextTransform: perMessageTransform(calls) });
		try {
			const manager = harness.sessionManager;
			for (const message of longConversation(300)) await manager.appendMessage(message as Message);
			harness.session.refreshContext();
			calls.count = 0;
			for (const message of longConversation(1, 300)) await manager.appendMessage(message as Message);
			await manager.appendCustomMessageEntry("parent-only", "for the parent", true);
			harness.session.refreshContext();
			// The latest turn, paired again with what follows it, and the appended turn and card.
			expect(calls.count).toBeLessThanOrEqual(6);
			expect(harness.session.messages.some((message) => message.role === "custom")).toBe(false);
		} finally {
			await harness.cleanup();
		}
	});
});

describe("a session's context with a message not saved yet", () => {
	it("goes through the per-message transform anew, so a change made to the message in place shows", async () => {
		const each = (message: AgentMessage): AgentMessage =>
			message.role === "user" && typeof message.content === "string"
				? { ...message, content: message.content.toUpperCase() }
				: message;
		const list = (messages: AgentMessage[]) => messages.map(each);
		const harness = await createHarness({
			initialContextTransform: Object.assign(list, { [PER_MESSAGE_CONTEXT_TRANSFORM]: each }),
		});
		try {
			await harness.sessionManager.appendMessage({ role: "user", content: "saved", timestamp: 1 });
			const session = harness.session as unknown as AgentSessionInternalSurface;
			const projected = session._projectFinalizedMessages();
			const pending = { role: "user" as const, content: "before", timestamp: 2 };
			const finalize = () =>
				finalizeProjectedMessages(
					session,
					[...projected, pending],
					undefined,
					session._requestToolPairing,
					projected.length,
				).map((message) => (message as { content: string }).content);
			expect(finalize()).toEqual(["SAVED", "BEFORE"]);
			pending.content = "after";
			expect(finalize()).toEqual(["SAVED", "AFTER"]);
			// Kept while a call said it was saved, then not saved again: made anew once more.
			const finalizeSettled = (settled: number) =>
				finalizeProjectedMessages(
					session,
					[...projected, pending],
					undefined,
					session._requestToolPairing,
					settled,
				).map((message) => (message as { content: string }).content);
			expect(finalizeSettled(projected.length + 1)).toEqual(["SAVED", "AFTER"]);
			pending.content = "again";
			expect(finalizeSettled(projected.length)).toEqual(["SAVED", "AGAIN"]);
		} finally {
			await harness.cleanup();
		}
	});
});

describe("a per-message transform applied to one list after another", () => {
	const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 0 });
	const text = (messages: AgentMessage[]) => messages.map((message) => (message as { content: string }).content);
	const shout = (message: AgentMessage): AgentMessage => ({
		...message,
		content: `${(message as { content: string }).content}!`,
	});

	it("keeps each message's result from one call to the next", () => {
		const run = new PerMessageTransformRun();
		const [a, b] = [user("a"), user("b")];
		const first = run.apply([a], shout);
		const second = run.apply([a, b], shout);
		expect(text(second)).toEqual(["a!", "b!"]);
		expect(second[0]).toBe(first[0]);
	});

	it("keeps nothing for a message the transform threw on, so the next call transforms it", () => {
		const run = new PerMessageTransformRun();
		const [a, b] = [user("a"), user("b")];
		let fail = true;
		const each = (message: AgentMessage) => {
			if (message === b && fail) throw new Error("not now");
			return shout(message);
		};
		expect(() => run.apply([a, b], each)).toThrow("not now");
		fail = false;
		expect(text(run.apply([a, b], each))).toEqual(["a!", "b!"]);
	});

	it("transforms a message not saved yet anew on every call, so a change made to it in place shows", () => {
		const run = new PerMessageTransformRun();
		const saved = user("saved");
		const pending = user("pending") as { content: string } & AgentMessage;
		run.apply([saved, pending], shout, new Set([pending]));
		pending.content = "changed";
		expect(text(run.apply([saved, pending], shout, new Set([pending])))).toEqual(["saved!", "changed!"]);
	});
});

describe("provider conversion cache read-only payload hook predicate in createAgentSession", () => {
	it("marks sdk onPayload read-only only when no before_provider_request extension handler is registered", async () => {
		const { createAgentSession } = await import("../src/core/sdk.ts");
		const { AuthStorage } = await import("../src/core/auth-storage.ts");
		const { SettingsManager } = await import("../src/core/settings-manager.ts");
		const { createTestExtensionsResult, createTestResourceLoader } = await import("./utilities.ts");
		const readonlyKey = Symbol.for("atomic.ai.readonly-payload-hook@1");
		const cwd = process.cwd();

		const plain = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			authStorage: AuthStorage.inMemory(),
			resourceLoader: createTestResourceLoader(),
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			noTools: "builtin",
		});
		try {
			const hook = plain.session.agent.onPayload as unknown as Record<symbol, (() => boolean) | undefined>;
			expect(typeof hook?.[readonlyKey]).toBe("function");
			expect(hook[readonlyKey]!()).toBe(true);
		} finally {
			plain.session.dispose();
		}

		const extensionsResult = await createTestExtensionsResult(
			[
				(api) => {
					api.on("before_provider_request", (event) => event.payload);
				},
			],
			cwd,
		);
		const withExt = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			authStorage: AuthStorage.inMemory(),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			noTools: "builtin",
		});
		try {
			const hook = withExt.session.agent.onPayload as unknown as Record<symbol, (() => boolean) | undefined>;
			expect(typeof hook?.[readonlyKey]).toBe("function");
			expect(hook[readonlyKey]!()).toBe(false);
		} finally {
			withExt.session.dispose();
		}

		const contextExtResult = await createTestExtensionsResult(
			[
				(api) => {
					api.on("context", (event) => ({ messages: event.messages }));
				},
			],
			cwd,
		);
		const withContextExt = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			authStorage: AuthStorage.inMemory(),
			resourceLoader: createTestResourceLoader({ extensionsResult: contextExtResult }),
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			noTools: "builtin",
		});
		try {
			const hook = withContextExt.session.agent.onPayload as unknown as Record<symbol, (() => boolean) | undefined>;
			expect(typeof hook?.[readonlyKey]).toBe("function");
			expect(hook[readonlyKey]!()).toBe(false);
		} finally {
			withContextExt.session.dispose();
		}

		const contextWithSystemExtResult = await createTestExtensionsResult(
			[
				(api) => {
					api.on("context_with_system", (event) => ({ messages: event.messages }));
				},
			],
			cwd,
		);
		const withContextWithSystemExt = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			authStorage: AuthStorage.inMemory(),
			resourceLoader: createTestResourceLoader({ extensionsResult: contextWithSystemExtResult }),
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			noTools: "builtin",
		});
		try {
			const hook = withContextWithSystemExt.session.agent.onPayload as unknown as Record<
				symbol,
				(() => boolean) | undefined
			>;
			expect(typeof hook?.[readonlyKey]).toBe("function");
			expect(hook[readonlyKey]!()).toBe(false);
		} finally {
			withContextWithSystemExt.session.dispose();
		}

		const withCustomTransform = await createAgentSession({
			cwd,
			agentDir: cwd,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			authStorage: AuthStorage.inMemory(),
			resourceLoader: createTestResourceLoader(),
			initialContextTransform: (messages) => messages,
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			noTools: "builtin",
		});
		try {
			const hook = withCustomTransform.session.agent.onPayload as unknown as Record<
				symbol,
				(() => boolean) | undefined
			>;
			expect(typeof hook?.[readonlyKey]).toBe("function");
			expect(hook[readonlyKey]!()).toBe(false);
		} finally {
			withCustomTransform.session.dispose();
		}
	});
});
