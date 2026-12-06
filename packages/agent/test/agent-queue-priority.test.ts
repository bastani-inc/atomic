import { type AssistantMessage, createAssistantMessageEventStream, type UserMessage } from "@bastani/atomic-ai/compat";
import { obj } from "@bastani/atomic-schema";
import { describe, expect, it } from "vitest";
import { Agent, type AgentMessage, type AgentTool, type QueueMode, type StreamFn } from "../src/index.ts";

type Lane = "steer" | "followUp";

interface Probe {
	readonly id: number;
	readonly user: boolean;
	readonly lane: Lane;
	readonly message: UserMessage;
}

const MODES: readonly QueueMode[] = ["one-at-a-time", "all"];
const SEEDS_PER_MODE_PAIR = 150;
const MAX_ARRIVALS = 24;
const MAX_TOOL_TURNS = 40;

function seededRandom(seed: number): () => number {
	let state = seed >>> 0 || 1;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x1_0000_0000;
	};
}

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

function scriptedStream(nextTurn: () => "tool" | "stop", onRequest: (context: AgentMessage[]) => void): StreamFn {
	let call = 0;
	return (_model, context) => {
		onRequest(context.messages);
		const stream = createAssistantMessageEventStream();
		const turn = nextTurn();
		const id = `call-${++call}`;
		queueMicrotask(() => {
			if (turn === "tool") {
				stream.push({
					type: "done",
					reason: "toolUse",
					message: assistantMessage([{ type: "toolCall", id, name: "work", arguments: {} }], "toolUse"),
				});
				return;
			}
			stream.push({
				type: "done",
				reason: "stop",
				message: assistantMessage([{ type: "text", text: "ok" }], "stop"),
			});
		});
		return stream;
	};
}

function workTool(onExecute: () => Promise<void> | void): AgentTool {
	return {
		name: "work",
		label: "work",
		description: "work",
		parameters: obj({}),
		execute: async () => {
			await onExecute();
			return { content: [{ type: "text", text: "worked" }], details: {} };
		},
	};
}

function deliveredTexts(context: AgentMessage[]): string[] {
	return context.flatMap((message) => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
	});
}

describe("user-first queued message priority", () => {
	it("delivers a user steer queued behind background steering at the very next turn", async () => {
		const priority = new WeakSet<AgentMessage>();
		const requests: string[][] = [];
		let toolTurns = 0;
		const agent = new Agent({
			initialState: { tools: [workTool(() => {})] },
			prioritizeQueuedMessage: (message) => priority.has(message),
			streamFn: scriptedStream(
				() => (toolTurns++ === 0 ? "tool" : "stop"),
				(context) => requests.push(deliveredTexts(context)),
			),
		});
		agent.beforeToolCall = async () => {
			agent.steer(userMessage("background 1"));
			agent.steer(userMessage("background 2"));
			const steer = userMessage("user steer");
			priority.add(steer);
			agent.steer(steer);
			return undefined;
		};

		await agent.prompt("start");

		expect(requests[1]).toEqual(["start", "user steer"]);
		expect(requests[2]).toEqual(["start", "user steer", "background 1"]);
		expect(requests[3]).toEqual(["start", "user steer", "background 1", "background 2"]);
	});

	it("holds background steering so a queued user follow-up is delivered before it", async () => {
		const priority = new WeakSet<AgentMessage>();
		const requests: string[][] = [];
		let toolTurns = 0;
		const agent = new Agent({
			initialState: { tools: [workTool(() => {})] },
			prioritizeQueuedMessage: (message) => priority.has(message),
			streamFn: scriptedStream(
				() => (toolTurns++ === 0 ? "tool" : "stop"),
				(context) => requests.push(deliveredTexts(context)),
			),
		});
		agent.beforeToolCall = async () => {
			agent.steer(userMessage("background 1"));
			agent.steer(userMessage("background 2"));
			const followUp = userMessage("user follow-up");
			priority.add(followUp);
			agent.followUp(followUp);
			return undefined;
		};

		await agent.prompt("start");

		expect(requests.slice(1)).toEqual([
			["start"],
			["start", "user follow-up"],
			["start", "user follow-up", "background 1"],
			["start", "user follow-up", "background 1", "background 2"],
		]);
	});

	it("keeps first-in, first-out delivery when no classifier is set", async () => {
		const requests: string[][] = [];
		let toolTurns = 0;
		const agent = new Agent({
			initialState: { tools: [workTool(() => {})] },
			streamFn: scriptedStream(
				() => (toolTurns++ === 0 ? "tool" : "stop"),
				(context) => requests.push(deliveredTexts(context)),
			),
		});
		agent.beforeToolCall = async () => {
			agent.steer(userMessage("first"));
			agent.followUp(userMessage("follow-up"));
			agent.steer(userMessage("second"));
			return undefined;
		};

		await agent.prompt("start");

		expect(requests.slice(1)).toEqual([
			["start", "first"],
			["start", "first", "second"],
			["start", "first", "second", "follow-up"],
		]);
	});

	it("previews the next steering poll and the next queued turn as they would be taken", () => {
		const priority = new WeakSet<AgentMessage>();
		const agent = new Agent({
			streamFn: () => {
				throw new Error("Unexpected stream call");
			},
			prioritizeQueuedMessage: (message) => priority.has(message),
		});
		const background = userMessage("background");
		const followUp = userMessage("user follow-up");
		priority.add(followUp);
		agent.steer(background);
		agent.followUp(followUp);

		expect(agent.peekSteeringMessages()).toEqual([]);
		expect(agent.peekQueuedMessages()).toEqual([followUp]);
	});

	it.each([
		{
			name: "a user steer before a user follow-up",
			queue: ["bg-steer", "user-followUp", "user-steer", "bg-followUp"],
			first: "user-steer",
		},
		{
			name: "a user follow-up before background steering",
			queue: ["bg-steer", "bg-followUp", "user-followUp"],
			first: "user-followUp",
		},
		{
			name: "background steering before background follow-ups",
			queue: ["bg-followUp", "bg-steer"],
			first: "bg-steer",
		},
		{ name: "a lone background follow-up", queue: ["bg-followUp"], first: "bg-followUp" },
	])("idle continuation starts a run with the first waiting class: $name", async ({ queue, first }) => {
		const priority = new WeakSet<AgentMessage>();
		const requests: string[][] = [];
		const agent = new Agent({
			initialState: { messages: [userMessage("existing")] },
			prioritizeQueuedMessage: (message) => priority.has(message),
			streamFn: scriptedStream(
				() => "stop",
				(context) => requests.push(deliveredTexts(context)),
			),
		});
		for (const name of queue) {
			const message = userMessage(name);
			if (name.startsWith("user")) priority.add(message);
			if (name.endsWith("steer")) agent.steer(message);
			else agent.followUp(message);
		}

		await expect(agent.promptQueuedMessages()).resolves.toBe(true);

		expect(requests[0]?.slice(0, 2)).toEqual(["existing", first]);
		while (agent.hasQueuedMessages()) await agent.promptQueuedMessages();
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("holds background steering while the model keeps calling tools with a user follow-up waiting", async () => {
		const priority = new WeakSet<AgentMessage>();
		const requests: string[][] = [];
		let toolTurns = 0;
		const agent = new Agent({
			initialState: { tools: [workTool(() => {})] },
			prioritizeQueuedMessage: (message) => priority.has(message),
			streamFn: scriptedStream(
				() => (toolTurns++ < 3 ? "tool" : "stop"),
				(context) => requests.push(deliveredTexts(context)),
			),
		});
		agent.beforeToolCall = async () => {
			if (toolTurns !== 1) return undefined;
			agent.steer(userMessage("background"));
			const followUp = userMessage("user follow-up");
			priority.add(followUp);
			agent.followUp(followUp);
			return undefined;
		};

		await agent.prompt("start");

		expect(requests).toEqual([
			["start"],
			["start"],
			["start"],
			["start"],
			["start", "user follow-up"],
			["start", "user follow-up", "background"],
		]);
	});

	for (const steeringMode of MODES) {
		for (const followUpMode of MODES) {
			it(`keeps user-first order over random interleavings (steering ${steeringMode}, follow-up ${followUpMode})`, async () => {
				for (let seed = 1; seed <= SEEDS_PER_MODE_PAIR; seed++) {
					await checkRandomInterleaving(seed, steeringMode, followUpMode);
				}
			});
		}
	}
});

async function checkRandomInterleaving(seed: number, steeringMode: QueueMode, followUpMode: QueueMode): Promise<void> {
	const random = seededRandom(seed * 7919 + (steeringMode === "all" ? 1 : 0) * 2 + (followUpMode === "all" ? 1 : 0));
	const probes = new Map<AgentMessage, Probe>();
	const enqueued: Probe[] = [];
	let pending: Probe[] = [];
	const taken: Probe[] = [];
	const delivered: Probe[] = [];
	let toolTurns = 0;
	let arrivalsOpen = true;
	const where = `seed ${seed} (steering ${steeringMode}, follow-up ${followUpMode})`;

	const arrive = () => {
		if (!arrivalsOpen) return;
		const count = Math.floor(random() * 4);
		for (let index = 0; index < count && enqueued.length < MAX_ARRIVALS; index++) {
			const id = enqueued.length;
			const user = random() < 0.4;
			const lane: Lane = random() < 0.6 ? "steer" : "followUp";
			const probe: Probe = { id, user, lane, message: userMessage(`m${id}`) };
			probes.set(probe.message, probe);
			enqueued.push(probe);
			pending.push(probe);
			if (lane === "steer") agent.steer(probe.message);
			else agent.followUp(probe.message);
		}
	};

	const nextTurn = (): "tool" | "stop" => {
		if (toolTurns >= MAX_TOOL_TURNS || random() >= 0.55) return "stop";
		toolTurns++;
		return "tool";
	};
	const agent = new Agent({
		initialState: { tools: [workTool(arrive)] },
		steeringMode,
		followUpMode,
		prioritizeQueuedMessage: (message) => probes.get(message)?.user === true,
		streamFn: scriptedStream(nextTurn, () => arrive()),
	});
	agent.subscribe((event) => {
		if (event.type !== "message_start") return;
		const probe = probes.get(event.message);
		if (probe) delivered.push(probe);
	});
	agent.onQueuedMessagesTaken = (messages) => {
		const batch = messages.map((message) => probes.get(message));
		for (const probe of batch) {
			if (probe === undefined || !pending.includes(probe))
				throw new Error(`${where}: took an unknown or taken message`);
		}
		checkTake(batch as Probe[], pending, steeringMode, followUpMode, where);
		pending = pending.filter((probe) => !batch.includes(probe));
		taken.push(...(batch as Probe[]));
	};

	arrive();
	await agent.prompt("start");
	for (let guard = 0; guard < 200 && agent.hasQueuedMessages(); guard++) {
		if (guard === 3) arrivalsOpen = false;
		await agent.promptQueuedMessages();
	}
	arrivalsOpen = false;
	while (agent.hasQueuedMessages()) await agent.promptQueuedMessages();

	expect(pending, `${where}: every queued message is delivered`).toEqual([]);
	expect(
		taken.map((probe) => probe.id).sort((a, b) => a - b),
		`${where}: each exactly once`,
	).toEqual(enqueued.map((probe) => probe.id));
	expect(
		delivered.map((probe) => probe.id),
		`${where}: delivered in the order taken`,
	).toEqual(taken.map((probe) => probe.id));
}

function checkTake(
	batch: readonly Probe[],
	pendingBefore: readonly Probe[],
	steeringMode: QueueMode,
	followUpMode: QueueMode,
	where: string,
): void {
	const rest = pendingBefore.filter((probe) => !batch.includes(probe));
	const describe = (probes: readonly Probe[]) =>
		probes.map((probe) => `${probe.user ? "user" : "bg"}-${probe.lane}#${probe.id}`).join(", ");
	const context = `${where}: took [${describe(batch)}] from [${describe(pendingBefore)}]`;

	if (batch.some((probe) => !probe.user)) {
		expect(
			rest.some((probe) => probe.user),
			`${context}: G1 background taken while user input waits`,
		).toBe(false);
	}
	const firstBackground = batch.findIndex((probe) => !probe.user);
	if (firstBackground >= 0) {
		expect(
			batch.slice(firstBackground).some((probe) => probe.user),
			`${context}: G1 user after background in one batch`,
		).toBe(false);
	}

	for (const user of [true, false]) {
		for (const lane of ["steer", "followUp"] as const) {
			const inClass = (probe: Probe) => probe.user === user && probe.lane === lane;
			const takenOfClass = batch.filter(inClass);
			const oldestOfClass = pendingBefore.filter(inClass).slice(0, takenOfClass.length);
			expect(takenOfClass, `${context}: G2 first in, first out within a class`).toEqual(oldestOfClass);
		}
	}

	for (const user of [true, false]) {
		if (batch.some((probe) => probe.user === user && probe.lane === "followUp")) {
			expect(
				rest.some((probe) => probe.user === user && probe.lane === "steer"),
				`${context}: G3 follow-up taken before a steer of its rank`,
			).toBe(false);
		}
	}

	const oldestUserSteer = pendingBefore.find((probe) => probe.user && probe.lane === "steer");
	const oldestUserFollowUp = pendingBefore.find((probe) => probe.user && probe.lane === "followUp");
	if (oldestUserSteer) expect(batch[0], `${context}: L1 the waiting user steer goes first`).toBe(oldestUserSteer);
	else if (oldestUserFollowUp)
		expect(batch[0], `${context}: L1 the waiting user follow-up goes first`).toBe(oldestUserFollowUp);

	const lanes = new Set(batch.map((probe) => probe.lane));
	expect(lanes.size, `${context}: one lane per take`).toBe(1);
	const mode = batch[0]?.lane === "steer" ? steeringMode : followUpMode;
	if (mode === "one-at-a-time") expect(batch.length, `${context}: one at a time`).toBe(1);
	else {
		for (const probe of batch) {
			const sameClass = pendingBefore.filter((other) => other.user === probe.user && other.lane === probe.lane);
			expect(
				sameClass.every((other) => batch.includes(other)),
				`${context}: all mode takes the whole class`,
			).toBe(true);
		}
	}
}

describe("queued message batches", () => {
	it("delivers a batch queued at once in one turn, after the user steer and before later steering", async () => {
		const priority = new WeakSet<AgentMessage>();
		const batches = new WeakMap<AgentMessage, object>();
		const requests: string[][] = [];
		let toolTurns = 0;
		const agent = new Agent({
			initialState: { tools: [workTool(() => {})] },
			prioritizeQueuedMessage: (message) => priority.has(message),
			queuedMessageBatch: (message) => batches.get(message),
			streamFn: scriptedStream(
				() => (toolTurns++ === 0 ? "tool" : "stop"),
				(context) => requests.push(deliveredTexts(context)),
			),
		});
		agent.beforeToolCall = async () => {
			const batch = {};
			for (const text of ["notice 1", "notice 2", "notice 3"]) {
				const message = userMessage(text);
				batches.set(message, batch);
				agent.steer(message);
			}
			agent.steer(userMessage("background"));
			const steer = userMessage("user steer");
			priority.add(steer);
			agent.steer(steer);
			return undefined;
		};

		await agent.prompt("start");

		expect(requests.slice(1)).toEqual([
			["start", "user steer"],
			["start", "user steer", "notice 1", "notice 2", "notice 3"],
			["start", "user steer", "notice 1", "notice 2", "notice 3", "background"],
		]);
	});
});

describe("queued message batches and priority", () => {
	it("never delivers a prioritized message together with others of its batch", async () => {
		const priority = new WeakSet<AgentMessage>();
		const requests: string[][] = [];
		let toolTurns = 0;
		const batch = {};
		const agent = new Agent({
			initialState: { tools: [workTool(() => {})] },
			prioritizeQueuedMessage: (message) => priority.has(message),
			queuedMessageBatch: () => batch,
			streamFn: scriptedStream(
				() => (toolTurns++ === 0 ? "tool" : "stop"),
				(context) => requests.push(deliveredTexts(context)),
			),
		});
		agent.beforeToolCall = async () => {
			agent.steer(userMessage("background"));
			const steer = userMessage("user steer");
			priority.add(steer);
			agent.steer(steer);
			return undefined;
		};

		await agent.prompt("start");

		expect(requests.slice(1)).toEqual([
			["start", "user steer"],
			["start", "user steer", "background"],
		]);
	});
});
