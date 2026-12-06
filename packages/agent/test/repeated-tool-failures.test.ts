import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type JsonObject,
	type Message,
	type Model,
	type ToolResultMessage,
} from "@bastani/atomic-ai";
import { obj, str } from "@bastani/atomic-schema";
import { describe, expect, it } from "vitest";
import { agentLoop } from "../src/agent-loop.ts";
import {
	countFailuresInARow,
	countRepeatedFailures,
	REPEATED_FAILURE_BLOCK_AFTER,
	REPEATED_FAILURE_NOTE_AFTER,
	REPEATED_FAILURE_STOP_AFTER,
	REPEATED_FAILURE_WINDOW,
	repeatedFailureNote,
	repeatedFailureStopNote,
	withRepeatedFailureNote,
} from "../src/repeated-tool-failures.ts";
import type { AgentContext, AgentLoopConfig, AgentMessage, AgentTool, AgentToolCall } from "../src/types.ts";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-responses"> = {
	id: "mock",
	name: "mock",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 2048,
};

function assistant(calls: AgentToolCall[]): AssistantMessage {
	return {
		role: "assistant",
		content: calls.length > 0 ? calls : [{ type: "text", text: "done" }],
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage,
		stopReason: calls.length > 0 ? "toolUse" : "stop",
		timestamp: 0,
	};
}

function toolResult(call: AgentToolCall, text: string, isError: boolean): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError,
		timestamp: 0,
	};
}

function texts(result: ToolResultMessage): string[] {
	return result.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
}

const convertToLlm = (messages: AgentMessage[]) => messages as Message[];

/** Runs the loop with one tool call per model response, each call taken from `calls` in order. */
async function runCalls(
	calls: Array<{ name: string; arguments: JsonObject }>,
	tools: AgentTool<any>[],
	config: Partial<AgentLoopConfig> = {},
	history: AgentMessage[] = [],
): Promise<ToolResultMessage[]> {
	return (await runCallsCountingRequests(calls, tools, config, history)).results;
}

/** {@link runCalls}, also returning how many responses the loop asked the model for. */
async function runCallsCountingRequests(
	calls: Array<{ name: string; arguments: JsonObject }>,
	tools: AgentTool<any>[],
	config: Partial<AgentLoopConfig> = {},
	history: AgentMessage[] = [],
): Promise<{ results: ToolResultMessage[]; requests: number }> {
	let response = 0;
	const streamFn = () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const next = calls[response];
			const message = next
				? assistant([{ type: "toolCall", id: `call-${response}`, name: next.name, arguments: next.arguments }])
				: assistant([]);
			response++;
			stream.push({ type: "done", reason: next ? "toolUse" : "stop", message });
		});
		return stream;
	};
	const context: AgentContext = { messages: [...history], tools };
	const stream = agentLoop(
		[{ role: "user", content: "go", timestamp: 0 }],
		context,
		{ model, convertToLlm, ...config },
		undefined,
		streamFn,
	);
	for await (const _event of stream) {
		// drain
	}
	const results = (await stream.result()).filter(
		(message): message is ToolResultMessage => message.role === "toolResult",
	);
	return { results, requests: response };
}

const valueSchema = obj({ value: str() });

describe("repeated tool failure note", () => {
	it("keeps the documented thresholds and window", () => {
		expect(REPEATED_FAILURE_NOTE_AFTER).toBe(2);
		expect(REPEATED_FAILURE_BLOCK_AFTER).toBe(4);
		expect(REPEATED_FAILURE_WINDOW).toBe(64);
		expect(REPEATED_FAILURE_STOP_AFTER).toBe(25);
	});

	it("words the note by where the call failed and how often", () => {
		expect(repeatedFailureNote(1, "arguments")).toBeUndefined();
		expect(repeatedFailureNote(1, "environment")).toBeUndefined();
		expect(repeatedFailureNote(2, "arguments")).toBe(
			"This exact call failed the same way 2 times. The error above says what to change; don't repeat the call unchanged.",
		);
		expect(repeatedFailureNote(4, "arguments")).toBe(
			"This exact call failed the same way 4 times. The error above says what to change; don't repeat the call unchanged.",
		);
		expect(repeatedFailureNote(5, "arguments")).toBe(
			"This exact call failed the same way 5 times and was not run. The error above says what to change; don't repeat the call unchanged.",
		);
		for (const count of [2, 3, 4, 5, 6, 7, 8]) {
			expect(repeatedFailureNote(count, "environment")).toBe(
				`This exact call failed the same way ${count} times. The error above says what to change; repeat it unchanged only if something it depends on has changed.`,
			);
		}
	});

	it("counts only same-tool, same-arguments, same-error failures in the window, for every short transcript", () => {
		type Step = { name: "a" | "b"; args: "A" | "A-reordered" | "B"; outcome: "ok" | "E1" | "E2" };
		const argumentValues: Record<Step["args"], JsonObject> = {
			A: { x: 1, y: { p: [1, 2], q: "s" } },
			"A-reordered": { y: { q: "s", p: [1, 2] }, x: 1 },
			B: { x: 2 },
		};
		const sameArguments = (left: Step["args"], right: Step["args"]) => (left === "B") === (right === "B");
		const steps: Step[] = [];
		for (const name of ["a", "b"] as const) {
			for (const args of ["A", "A-reordered", "B"] as const) {
				for (const outcome of ["ok", "E1", "E2"] as const) steps.push({ name, args, outcome });
			}
		}
		const window = 3;
		const queries: Step[] = [
			{ name: "a", args: "A", outcome: "E1" },
			{ name: "a", args: "A-reordered", outcome: "E2" },
		];
		const expected = (history: Step[], query: Step) =>
			1 +
			history
				.slice(-window)
				.filter(
					(step) =>
						step.outcome !== "ok" &&
						step.name === query.name &&
						sameArguments(step.args, query.args) &&
						step.outcome === query.outcome,
				).length;

		let checked = 0;
		const visit = (history: Step[]) => {
			for (const callsPerResponse of [1, 2]) {
				const messages: AgentMessage[] = [];
				history.forEach((step, index) => {
					const call: AgentToolCall = {
						type: "toolCall",
						id: `c${index}`,
						name: step.name,
						arguments: argumentValues[step.args],
					};
					if (index % callsPerResponse === 0) messages.push(assistant([]));
					const response = messages.findLast((message) => message.role === "assistant") as AssistantMessage;
					response.content = [...response.content.filter((part) => part.type === "toolCall"), call];
					const { outcome } = withRepeatedFailureNote(
						messages,
						{
							toolCall: call,
							result: {
								content: [{ type: "text", text: step.outcome === "ok" ? "fine" : step.outcome }],
								details: {},
							},
							isError: step.outcome !== "ok",
						},
						"environment",
					);
					const result = toolResult(call, "", outcome.isError);
					result.content = outcome.result.content;
					messages.push(result);
				});
				for (const query of queries) {
					const call: AgentToolCall = {
						type: "toolCall",
						id: "query",
						name: query.name,
						arguments: argumentValues[query.args],
					};
					expect(countRepeatedFailures(messages, call, query.outcome, window)).toBe(expected(history, query));
					checked++;
				}
			}
			if (history.length === 4) return;
			for (const step of steps) visit([...history, step]);
		};
		visit([]);
		expect(checked).toBe(2 * 2 * (1 + 18 + 18 ** 2 + 18 ** 3 + 18 ** 4));
	});

	it("never stops a call whose failure comes from running it, however often it repeats", async () => {
		let runs = 0;
		const tool: AgentTool<typeof valueSchema> = {
			name: "probe",
			label: "Probe",
			description: "Probe a server",
			parameters: valueSchema,
			async execute() {
				runs++;
				if (runs <= 10) throw new Error("connection refused");
				return { content: [{ type: "text", text: "up" }], details: {} };
			},
		};
		const calls = Array.from({ length: 11 }, () => ({ name: "probe", arguments: { value: "localhost:3000" } }));
		const results = await runCalls(calls, [tool]);

		expect(runs).toBe(11);
		expect(texts(results[0])).toEqual(["connection refused"]);
		for (let index = 1; index < 10; index++) {
			expect(texts(results[index])).toEqual([
				"connection refused",
				`This exact call failed the same way ${index + 1} times. The error above says what to change; repeat it unchanged only if something it depends on has changed.`,
			]);
		}
		expect(results[10].isError).toBe(false);
		expect(texts(results[10])).toEqual(["up"]);
	});

	it("says a call with rejected arguments was not run once it has failed more than four times", async () => {
		let runs = 0;
		const tool: AgentTool<typeof valueSchema> = {
			name: "echo",
			label: "Echo",
			description: "Echo",
			parameters: valueSchema,
			async execute() {
				runs++;
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		};
		const calls = Array.from({ length: 6 }, () => ({ name: "echo", arguments: { other: "x" } }));
		const results = await runCalls(calls, [tool]);

		expect(runs).toBe(0);
		const notes = results.map((result) => texts(result).slice(1));
		expect(notes[0]).toEqual([]);
		expect(notes[1]).toEqual([
			"This exact call failed the same way 2 times. The error above says what to change; don't repeat the call unchanged.",
		]);
		expect(notes[3]).toEqual([
			"This exact call failed the same way 4 times. The error above says what to change; don't repeat the call unchanged.",
		]);
		expect(notes[4]).toEqual([
			"This exact call failed the same way 5 times and was not run. The error above says what to change; don't repeat the call unchanged.",
		]);
		expect(notes[5]).toEqual([
			"This exact call failed the same way 6 times and was not run. The error above says what to change; don't repeat the call unchanged.",
		]);
		const firstError = texts(results[0])[0];
		for (const result of results) expect(texts(result)[0]).toBe(firstError);
	});

	it("runs a call whose arguments were rejected once the same arguments become valid", async () => {
		let attempts = 0;
		let runs = 0;
		const tool: AgentTool<typeof valueSchema> = {
			name: "echo",
			label: "Echo",
			description: "Echo",
			parameters: valueSchema,
			prepareArguments(args) {
				attempts++;
				if (attempts <= 6) throw new Error("echo is still starting");
				return args as { value: string };
			},
			async execute() {
				runs++;
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		};
		const calls = Array.from({ length: 7 }, () => ({ name: "echo", arguments: { value: "hi" } }));
		const results = await runCalls(calls, [tool]);

		expect(results.slice(0, 6).every((result) => result.isError)).toBe(true);
		expect(texts(results[5])).toEqual([
			"echo is still starting",
			"This exact call failed the same way 6 times and was not run. The error above says what to change; don't repeat the call unchanged.",
		]);
		expect(runs).toBe(1);
		expect(results[6].isError).toBe(false);
		expect(texts(results[6])).toEqual(["ran"]);
	});

	it("asks the hook every time and words a blocked call as something that can change", async () => {
		let hookCalls = 0;
		const tool: AgentTool<typeof valueSchema> = {
			name: "deploy",
			label: "Deploy",
			description: "Deploy",
			parameters: valueSchema,
			async execute() {
				return { content: [{ type: "text", text: "deployed" }], details: {} };
			},
		};
		const calls = Array.from({ length: 6 }, () => ({ name: "deploy", arguments: { value: "prod" } }));
		const results = await runCalls(calls, [tool], {
			beforeToolCall: async () => {
				hookCalls++;
				return { block: true, reason: "Not allowed yet" };
			},
		});

		expect(hookCalls).toBe(6);
		expect(texts(results[5])).toEqual([
			"Not allowed yet",
			"This exact call failed the same way 6 times. The error above says what to change; repeat it unchanged only if something it depends on has changed.",
		]);
	});

	it("leaves successes, first failures and failures with other arguments without a note", async () => {
		let runs = 0;
		const tool: AgentTool<typeof valueSchema> = {
			name: "read",
			label: "Read",
			description: "Read",
			parameters: valueSchema,
			async execute(_id, params) {
				runs++;
				if (params.value === "ok") return { content: [{ type: "text", text: "contents" }], details: {} };
				throw new Error("file not found");
			},
		};
		const results = await runCalls(
			[
				{ name: "read", arguments: { value: "a.txt" } },
				{ name: "read", arguments: { value: "b.txt" } },
				{ name: "read", arguments: { value: "ok" } },
				{ name: "read", arguments: { value: "ok" } },
			],
			[tool],
		);

		expect(runs).toBe(4);
		expect(results.map(texts)).toEqual([["file not found"], ["file not found"], ["contents"], ["contents"]]);
	});

	it("counts failures already in the transcript, as after a resume", async () => {
		const history: AgentMessage[] = [{ role: "user", content: "earlier", timestamp: 0 }];
		for (let index = 0; index < 3; index++) {
			const call: AgentToolCall = { type: "toolCall", id: `old-${index}`, name: "missing", arguments: { q: 1 } };
			history.push(assistant([call]), toolResult(call, "Tool missing not found", true));
		}
		const results = await runCalls([{ name: "missing", arguments: { q: 1 } }], [], {}, history);

		expect(texts(results[0])).toEqual([
			"Tool missing not found",
			"This exact call failed the same way 4 times. The error above says what to change; repeat it unchanged only if something it depends on has changed.",
		]);
	});

	it("compares each earlier failure with the call that issued it when a provider reuses a call ID", () => {
		const first: AgentToolCall = { type: "toolCall", id: "reused", name: "t", arguments: { v: 1 } };
		const second: AgentToolCall = { type: "toolCall", id: "reused", name: "t", arguments: { v: 2 } };
		const messages: AgentMessage[] = [
			assistant([first]),
			toolResult(first, "boom", true),
			assistant([second]),
			toolResult(second, "boom", true),
		];

		expect(countRepeatedFailures(messages, { ...first, id: "now" }, "boom")).toBe(2);
		expect(countRepeatedFailures(messages, { ...second, id: "now" }, "boom")).toBe(2);
	});

	it("matches nothing, and throws nothing, for arguments that can't be serialized", () => {
		const circular: Record<string, unknown> = { v: 1 };
		circular.self = circular;
		const throwing = Object.defineProperty({}, "v", {
			enumerable: true,
			get() {
				throw new Error("getter failed");
			},
		});
		for (const args of [{ v: 1n }, circular, throwing]) {
			const call = { type: "toolCall", id: "c", name: "t", arguments: args } as unknown as AgentToolCall;
			const messages: AgentMessage[] = [assistant([call]), toolResult(call, "boom", true)];
			expect(countRepeatedFailures(messages, { ...call, id: "now" }, "boom")).toBe(1);
			const plain: AgentToolCall = { type: "toolCall", id: "now", name: "t", arguments: { v: 1 } };
			expect(countRepeatedFailures(messages, plain, "boom")).toBe(1);
		}
	});

	it("keeps running the other calls of a response when a failed call's arguments can't be serialized", async () => {
		let echoed = 0;
		const tools: AgentTool<any>[] = [
			{
				name: "custom",
				label: "Custom",
				description: "Custom",
				parameters: valueSchema,
				async execute() {
					throw new Error("custom failed");
				},
			},
			{
				name: "echo",
				label: "Echo",
				description: "Echo",
				parameters: valueSchema,
				async execute() {
					echoed++;
					return { content: [{ type: "text", text: "echoed" }], details: {} };
				},
			},
		];
		const bigintCall = (id: string) =>
			({ type: "toolCall", id, name: "custom", arguments: { value: 1n } }) as unknown as AgentToolCall;
		const responses = [
			assistant([bigintCall("b1")]),
			assistant([bigintCall("b2"), { type: "toolCall", id: "e1", name: "echo", arguments: { value: "hi" } }]),
			assistant([]),
		];
		let response = 0;
		const streamFn = () => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const message = responses[response++];
				stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
			});
			return stream;
		};
		const stream = agentLoop(
			[{ role: "user", content: "go", timestamp: 0 }],
			{ messages: [], tools },
			{ model, convertToLlm },
			undefined,
			streamFn,
		);
		for await (const _event of stream) {
			// drain
		}
		const results = (await stream.result()).filter(
			(message): message is ToolResultMessage => message.role === "toolResult",
		);

		expect(results.map((result) => [result.toolCallId, result.isError, texts(result).length])).toEqual([
			["b1", true, 1],
			["b2", true, 1],
			["e1", false, 1],
		]);
		expect(echoed).toBe(1);
	});

	it("words the note that stops the agent by where the call failed", () => {
		expect(repeatedFailureStopNote(25, "arguments")).toBe(
			"This exact call failed the same way 25 times in a row and was not run, so the agent stopped after the tool calls of this response. The error above says what to change; change the call before trying it again.",
		);
		expect(repeatedFailureStopNote(25, "environment")).toBe(
			"This exact call failed the same way 25 times in a row, so the agent stopped after the tool calls of this response. The error above says what to change. To wait for something to become ready, run one command that retries with a pause.",
		);
	});

	it("counts failures in a row only up to the first other result or user message, for every short transcript", () => {
		type Item = "same" | "same-reordered" | "other-arguments" | "other-error" | "other-tool" | "success" | "user";
		const items: Item[] = [
			"same",
			"same-reordered",
			"other-arguments",
			"other-error",
			"other-tool",
			"success",
			"user",
		];
		const limit = 4;
		const expected = (history: Item[]) => {
			let streak = 0;
			for (let index = history.length - 1; index >= 0 && streak < limit - 1; index--) {
				if (history[index] !== "same" && history[index] !== "same-reordered") break;
				streak++;
			}
			return 1 + streak;
		};
		const query: AgentToolCall = { type: "toolCall", id: "query", name: "t", arguments: { x: 1, y: [1, 2] } };
		let checked = 0;
		const visit = (history: Item[]) => {
			for (const callsPerResponse of [1, 2]) {
				const messages: AgentMessage[] = [];
				let openResponse: AssistantMessage | undefined;
				let callsInResponse = 0;
				history.forEach((item, index) => {
					if (item === "user") {
						messages.push({ role: "user", content: "again", timestamp: 0 });
						openResponse = undefined;
						return;
					}
					const call: AgentToolCall = {
						type: "toolCall",
						id: `c${index}`,
						name: item === "other-tool" ? "u" : "t",
						arguments:
							item === "other-arguments"
								? { x: 2 }
								: item === "same-reordered"
									? { y: [1, 2], x: 1 }
									: { x: 1, y: [1, 2] },
					};
					if (!openResponse || callsInResponse >= callsPerResponse) {
						openResponse = assistant([]);
						openResponse.content = [];
						messages.push(openResponse);
						callsInResponse = 0;
					}
					openResponse.content = [...openResponse.content, call];
					callsInResponse++;
					const text = item === "other-error" ? "other" : item === "success" ? "fine" : "boom";
					messages.push(toolResult(call, text, item !== "success"));
				});
				expect(countFailuresInARow(messages, query, "boom", limit)).toBe(expected(history));
				checked++;
			}
			if (history.length === 6) return;
			for (const item of items) visit([...history, item]);
		};
		visit([]);
		expect(checked).toBe(2 * ((7 ** 7 - 1) / 6));
	});

	it("stops the agent after 25 identical failures in a row, once the 25th call has run", async () => {
		let runs = 0;
		const tool: AgentTool<typeof valueSchema> = {
			name: "probe",
			label: "Probe",
			description: "Probe a server",
			parameters: valueSchema,
			async execute() {
				runs++;
				throw new Error("connection refused");
			},
		};
		const calls = Array.from({ length: 30 }, () => ({ name: "probe", arguments: { value: "localhost:3000" } }));
		const { results, requests } = await runCallsCountingRequests(calls, [tool]);

		expect(runs).toBe(25);
		expect(requests).toBe(25);
		expect(texts(results[23])[1]).toContain("24 times. The error above says what to change;");
		expect(texts(results[24])).toEqual([
			"connection refused",
			"This exact call failed the same way 25 times in a row, so the agent stopped after the tool calls of this response. The error above says what to change. To wait for something to become ready, run one command that retries with a pause.",
		]);
	});

	it("stops the agent after 25 identical argument rejections in a row without running the tool", async () => {
		let runs = 0;
		const tool: AgentTool<typeof valueSchema> = {
			name: "echo",
			label: "Echo",
			description: "Echo",
			parameters: valueSchema,
			async execute() {
				runs++;
				return { content: [{ type: "text", text: "ran" }], details: {} };
			},
		};
		const calls = Array.from({ length: 30 }, () => ({ name: "echo", arguments: { other: "x" } }));
		const { results, requests } = await runCallsCountingRequests(calls, [tool]);

		expect(runs).toBe(0);
		expect(requests).toBe(25);
		expect(texts(results[24])[1]).toBe(
			"This exact call failed the same way 25 times in a row and was not run, so the agent stopped after the tool calls of this response. The error above says what to change; change the call before trying it again.",
		);
	});

	it("keeps going through a poll that succeeds on its 25th try and through ten requested retries", async () => {
		let polls = 0;
		const server: AgentTool<typeof valueSchema> = {
			name: "probe",
			label: "Probe",
			description: "Probe a server",
			parameters: valueSchema,
			async execute() {
				polls++;
				if (polls < 25) throw new Error("connection refused");
				return { content: [{ type: "text", text: "up" }], details: {} };
			},
		};
		const poll = await runCallsCountingRequests(
			Array.from({ length: 25 }, () => ({ name: "probe", arguments: { value: "localhost:3000" } })),
			[server],
		);
		expect(polls).toBe(25);
		expect(poll.requests).toBe(26);
		expect(poll.results[24].isError).toBe(false);

		let reads = 0;
		const reader: AgentTool<typeof valueSchema> = {
			name: "cat",
			label: "Cat",
			description: "Read a file",
			parameters: valueSchema,
			async execute() {
				reads++;
				throw new Error("No such file or directory");
			},
		};
		const retries = await runCallsCountingRequests(
			Array.from({ length: 10 }, () => ({ name: "cat", arguments: { value: "missing.txt" } })),
			[reader],
		);
		expect(reads).toBe(10);
		expect(retries.requests).toBe(11);
		expect(retries.results.every((result) => !texts(result).join("\n").includes("stopped"))).toBe(true);
	});

	it("stops after a response whose other calls succeed, in both execution modes, whatever finishTurn asks", async () => {
		for (const toolExecution of ["sequential", "parallel"] as const) {
			let probes = 0;
			let reads = 0;
			const tools: AgentTool<any>[] = [
				{
					name: "probe",
					label: "Probe",
					description: "Probe a server",
					parameters: valueSchema,
					async execute() {
						probes++;
						throw new Error("connection refused");
					},
				},
				{
					name: "read",
					label: "Read",
					description: "Read",
					parameters: valueSchema,
					async execute() {
						reads++;
						return { content: [{ type: "text", text: "contents" }], details: {} };
					},
				},
			];
			const probe = (id: string): AgentToolCall => ({
				type: "toolCall",
				id,
				name: "probe",
				arguments: { value: "localhost:3000" },
			});
			const responses = [
				...Array.from({ length: 24 }, (_, index) => assistant([probe(`p${index}`)])),
				assistant([probe("p24"), { type: "toolCall", id: "r1", name: "read", arguments: { value: "notes.md" } }]),
				assistant([probe("p25")]),
				assistant([]),
			];
			let requests = 0;
			const streamFn = () => {
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const message = responses[requests++];
					stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
				});
				return stream;
			};
			const stream = agentLoop(
				[{ role: "user", content: "go", timestamp: 0 }],
				{ messages: [], tools },
				{ model, convertToLlm, toolExecution, finishTurn: async () => ({ action: "continue" }) },
				undefined,
				streamFn,
			);
			for await (const _event of stream) {
				// drain
			}
			const results = (await stream.result()).filter(
				(message): message is ToolResultMessage => message.role === "toolResult",
			);

			expect(requests).toBe(25);
			expect(probes).toBe(25);
			expect(reads).toBe(1);
			expect(results.map((result) => result.toolCallId).slice(-2)).toEqual(["p24", "r1"]);
			expect(texts(results.at(-2) as ToolResultMessage)[1]).toBe(
				"This exact call failed the same way 25 times in a row, so the agent stopped after the tool calls of this response. The error above says what to change. To wait for something to become ready, run one command that retries with a pause.",
			);
			expect(texts(results.at(-1) as ToolResultMessage)).toEqual(["contents"]);
		}
	});

	it("doesn't stop the agent when another call breaks the run of identical failures", async () => {
		let runs = 0;
		const tool: AgentTool<typeof valueSchema> = {
			name: "probe",
			label: "Probe",
			description: "Probe a server",
			parameters: valueSchema,
			async execute() {
				runs++;
				throw new Error("connection refused");
			},
		};
		const calls = Array.from({ length: 30 }, (_, index) => ({
			name: "probe",
			arguments: { value: index === 14 ? "localhost:3001" : "localhost:3000" },
		}));
		const { results, requests } = await runCallsCountingRequests(calls, [tool]);

		expect(runs).toBe(30);
		expect(requests).toBe(31);
		expect(texts(results[29])[1]).toBe(
			"This exact call failed the same way 29 times. The error above says what to change; repeat it unchanged only if something it depends on has changed.",
		);
	});

	it("caps the count at the window plus the failing call", () => {
		const messages: AgentMessage[] = [];
		for (let index = 0; index < 200; index++) {
			const call: AgentToolCall = { type: "toolCall", id: `c${index}`, name: "t", arguments: { v: 1 } };
			messages.push(assistant([call]), toolResult(call, "boom", true));
		}
		const call: AgentToolCall = { type: "toolCall", id: "now", name: "t", arguments: { v: 1 } };
		expect(countRepeatedFailures(messages, call, "boom")).toBe(REPEATED_FAILURE_WINDOW + 1);
	});
});
