import { afterEach, describe, expect, test, vi } from "vitest";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import type { AssistantMessage, FetchFunction, Message, Model, ToolResultMessage } from "../src/types.ts";
import { RequestBodyEncoding, requestBodyEncoding } from "../src/utils/request-body/encoding.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl: "https://upstream.test/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 1_000,
};

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
/** A request body as text: bytes must be valid UTF-8, so equal text means equal bytes. */
function bodyText(body: unknown): string {
	return body instanceof Uint8Array ? strictUtf8.decode(body) : String(body);
}

interface Sent {
	body: string;
	contentType: string | null;
}

/** A fetch that records each request body and answers with one streamed reply. */
function recordingFetch(sent: Sent[]): FetchFunction {
	return vi.fn<FetchFunction>(async (_input, init) => {
		const headers = new Headers(init?.headers);
		sent.push({ body: bodyText(init?.body), contentType: headers.get("content-type") });
		const events = [
			{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] },
			{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		];
		return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	});
}

function random(seed: number) {
	let state = seed >>> 0;
	const next = () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
	return { next, int: (limit: number) => Math.floor(next() * limit) };
}

const TEXTS = ["plain", 'a "quoted" \\ line\nnext', "é😀", "", "   ", "\ud800 lone"];

/** A conversation that grows the way an agent's does: a user turn, then replies with tool calls and their results. */
function conversation(seed: number, turns: number): Message[][] {
	const rng = random(seed);
	const text = () => TEXTS[rng.int(TEXTS.length)]! + rng.int(1000);
	const messages: Message[] = [];
	const snapshots: Message[][] = [];
	let call = 0;
	for (let turn = 0; turn < turns; turn++) {
		if (rng.next() < 0.5 || messages.length === 0) {
			messages.push({
				role: "user",
				content:
					rng.next() < 0.5
						? text()
						: [
								{ type: "text", text: text() },
								...(rng.next() < 0.3
									? [{ type: "image" as const, data: `AAAA${rng.int(99)}`, mimeType: "image/png" }]
									: []),
							],
				timestamp: turn,
			});
		}
		const toolCalls = Array.from({ length: rng.int(3) }, () => ({
			type: "toolCall" as const,
			id: rng.next() < 0.2 ? `call_${call++}|item_${rng.int(1e6)}` : `call_${call++}`,
			name: rng.next() < 0.5 ? "bash" : "read",
			arguments: { command: text() },
		}));
		const assistant: AssistantMessage = {
			role: "assistant",
			content: [
				...(rng.next() < 0.3 ? [{ type: "thinking" as const, thinking: text() }] : []),
				...(rng.next() < 0.7 ? [{ type: "text" as const, text: text() }] : []),
				...toolCalls,
			],
			api: "openai-completions",
			provider: rng.next() < 0.8 ? "test-provider" : "other-provider",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: toolCalls.length > 0 ? "toolUse" : rng.next() < 0.1 ? "aborted" : "stop",
			timestamp: turn,
		};
		messages.push(assistant);
		for (const toolCall of toolCalls) {
			if (rng.next() < 0.1) continue;
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				content: [
					{ type: "text", text: text() },
					...(rng.next() < 0.2
						? [{ type: "image" as const, data: `BBBB${rng.int(99)}`, mimeType: "image/png" }]
						: []),
				],
				isError: false,
				timestamp: turn,
			};
			messages.push(result);
		}
		snapshots.push([...messages]);
	}
	return snapshots;
}

async function send(
	messages: Message[],
	options: { encoding?: RequestBodyEncoding; onPayload?: (payload: unknown) => unknown },
	sent: Sent[],
) {
	const result = await streamOpenAICompletions(model, normalizeContext({ systemPrompt: "You help.", messages }), {
		apiKey: "test-key",
		maxRetries: 0,
		fetch: recordingFetch(sent),
		onPayload: options.onPayload,
		...(options.encoding === undefined ? {} : { [requestBodyEncoding]: options.encoding }),
	}).result();
	expect(result.stopReason, result.errorMessage).toBe("stop");
}

describe("openai-completions request body", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("each request of a conversation sends the same bytes with its previous request's JSON reused as without", async () => {
		const encode = vi.spyOn(RequestBodyEncoding.prototype, "encode");
		for (let seed = 1; seed <= 12; seed++) {
			const encoding = new RequestBodyEncoding();
			const reused: Sent[] = [];
			const plain: Sent[] = [];
			for (const messages of conversation(seed, 12)) {
				await send(messages, { encoding }, reused);
				await send(messages, {}, plain);
			}
			expect(reused.map((request) => request.body)).toEqual(plain.map((request) => request.body));
			expect(new Set(reused.map((request) => request.contentType))).toEqual(new Set(["application/json"]));
			expect(new Set(plain.map((request) => request.contentType))).toEqual(new Set(["application/json"]));
		}
		expect(encode).toHaveBeenCalledTimes(12 * 12);
		expect(encode.mock.results.every((result) => result.value instanceof Uint8Array)).toBe(true);
	});

	test("a payload hook that edits an earlier message in place is sent as edited", async () => {
		const encoding = new RequestBodyEncoding();
		const sent: Sent[] = [];
		const turns = conversation(3, 4);
		await send(turns[2]!, { encoding }, sent);
		let expected = "";
		await send(
			turns[3]!,
			{
				encoding,
				onPayload: (payload) => {
					const messages = (payload as { messages: Array<{ role: string; content: unknown }> }).messages;
					const first = messages.find((message) => message.role === "user")!;
					first.content = "redacted";
					expected = JSON.stringify(payload);
					return undefined;
				},
			},
			sent,
		);
		expect(sent[1]!.body).toBe(expected);
		expect(sent[1]!.body).toContain('"content":"redacted"');
	});
});
