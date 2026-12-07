import { type AssistantMessage, createAssistantMessageEventStream, type UserMessage } from "@bastani/atomic-ai/compat";
import { obj } from "@bastani/atomic-schema";
import { describe, expect, it } from "vitest";
import { Agent, type AgentMessage, type AgentTool, type StreamFn } from "../src/index.ts";

function userMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function assistantMessage(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) {
	return {
		role: "assistant" as const,
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	} satisfies AssistantMessage;
}

/** A model that calls the `work` tool on its first request and answers in text on every later one. */
function toolThenText(onRequest: (context: AgentMessage[]) => void): StreamFn {
	let call = 0;
	return (_model, context) => {
		onRequest(context.messages);
		const stream = createAssistantMessageEventStream();
		const first = call++ === 0;
		queueMicrotask(() => {
			stream.push(
				first
					? {
							type: "done",
							reason: "toolUse",
							message: assistantMessage(
								[{ type: "toolCall", id: "call-1", name: "work", arguments: {} }],
								"toolUse",
							),
						}
					: { type: "done", reason: "stop", message: assistantMessage([{ type: "text", text: "ok" }], "stop") },
			);
		});
		return stream;
	};
}

/** A model that answers every request in text. */
function text(onRequest: (context: AgentMessage[]) => void): StreamFn {
	return (_model, context) => {
		onRequest(context.messages);
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({
				type: "done",
				reason: "stop",
				message: assistantMessage([{ type: "text", text: "ok" }], "stop"),
			});
		});
		return stream;
	};
}

function workTool(): AgentTool {
	return {
		name: "work",
		label: "work",
		description: "work",
		parameters: obj({}),
		execute: async () => ({ content: [{ type: "text", text: "worked" }], details: {} }),
	};
}

/** The text of each user message a request carried, oldest first. */
function texts(context: AgentMessage[]): string[] {
	return context.flatMap((message) => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
	});
}

describe("a backlog of one batch", () => {
	it("costs several turns of at most queuedBatchLimit messages, in order, and a user steer goes in the next one", async () => {
		const priority = new WeakSet<AgentMessage>();
		const batches = new WeakMap<AgentMessage, object>();
		const requests: string[][] = [];
		const agent = new Agent({
			initialState: { tools: [workTool()] },
			steeringMode: "all",
			prioritizeQueuedMessage: (message) => priority.has(message),
			queuedMessageBatch: (message) => batches.get(message),
			queuedBatchLimit: 2,
			streamFn: toolThenText((context) => requests.push(texts(context))),
		});
		agent.beforeToolCall = async () => {
			const batch = {};
			for (let index = 1; index <= 5; index++) {
				const card = userMessage(`card ${index}`);
				batches.set(card, batch);
				agent.steer(card);
			}
			return undefined;
		};
		agent.afterToolCall = async () => {
			const steer = userMessage("user steer");
			priority.add(steer);
			agent.steer(steer);
			return undefined;
		};

		await agent.prompt("start");

		expect(requests.slice(1).map((request) => request.slice(1))).toEqual([
			["user steer", "card 1", "card 2"],
			["user steer", "card 1", "card 2", "card 3", "card 4"],
			["user steer", "card 1", "card 2", "card 3", "card 4", "card 5"],
		]);
	});

	it("keeps what queued follow-ups that start a run took of a batch for the run's first turn", async () => {
		const batches = new WeakMap<AgentMessage, object>();
		const batch = {};
		const requests: string[][] = [];
		const agent = new Agent({
			steeringMode: "all",
			followUpMode: "all",
			queuedMessageBatch: (message) => batches.get(message),
			queuedBatchLimit: 2,
			streamFn: text((context) => requests.push(texts(context))),
		});
		const card = (name: string) => {
			const message = userMessage(name);
			batches.set(message, batch);
			return message;
		};
		agent.followUp(card("follow-up card 1"));
		agent.followUp(card("follow-up card 2"));
		// More of the batch arrives while the run starts, before its first turn polls steering.
		let steered = false;
		agent.subscribe((event) => {
			if (event.type !== "agent_start" || steered) return;
			steered = true;
			agent.steer(card("steered card 1"));
			agent.steer(card("steered card 2"));
		});

		await agent.promptQueuedMessages();

		expect(requests).toEqual([
			["follow-up card 1", "follow-up card 2"],
			["follow-up card 1", "follow-up card 2", "steered card 1", "steered card 2"],
		]);
	});
});

describe("a follow-up while steering keeps coming", () => {
	it("goes after followUpAfterSteeredTurns turns that steering started, not once the steering stops", async () => {
		const requests: string[][] = [];
		let steered = 0;
		const agent = new Agent({
			steeringMode: "all",
			followUpAfterSteeredTurns: 2,
			streamFn: text((context) => {
				requests.push(texts(context));
				// Steering that keeps coming, as a busy subagent's updates do: one more on each request, eight in all.
				if (steered < 8) agent.steer(userMessage(`update ${++steered}`));
			}),
		});
		agent.followUp(userMessage("follow-up"));

		await agent.prompt("start");

		const first = requests.findIndex((request) => request.includes("follow-up"));
		// The first request, then two that steering started, then the follow-up's.
		expect(first).toBe(3);
		expect(requests[first]).toEqual(["start", "update 1", "update 2", "follow-up"]);
		expect(requests.at(-1)).toEqual([
			"start",
			"update 1",
			"update 2",
			"follow-up",
			"update 3",
			"update 4",
			"update 5",
			"update 6",
			"update 7",
			"update 8",
		]);
	});

	it("waits for the run to stop without followUpAfterSteeredTurns, as before", async () => {
		const requests: string[][] = [];
		let steered = 0;
		const agent = new Agent({
			steeringMode: "all",
			streamFn: text((context) => {
				requests.push(texts(context));
				if (steered < 4) agent.steer(userMessage(`update ${++steered}`));
			}),
		});
		agent.followUp(userMessage("follow-up"));

		await agent.prompt("start");

		expect(requests.findIndex((request) => request.includes("follow-up"))).toBe(5);
	});

	it("counts the turn a run starts from queued steering while the follow-up already waited", async () => {
		const requests: string[][] = [];
		let steered = 0;
		const agent = new Agent({
			steeringMode: "all",
			followUpAfterSteeredTurns: 2,
			streamFn: text((context) => {
				requests.push(texts(context));
				if (steered < 6) agent.steer(userMessage(`update ${++steered}`));
			}),
		});
		agent.steer(userMessage("queued steer"));
		agent.followUp(userMessage("follow-up"));

		await agent.promptQueuedMessages();

		// The run's first turn, which the queued steer started, then one more that steering started, then the follow-up's.
		expect(requests.findIndex((request) => request.includes("follow-up"))).toBe(2);
		expect(requests[2]).toEqual(["queued steer", "update 1", "follow-up"]);
	});
});
