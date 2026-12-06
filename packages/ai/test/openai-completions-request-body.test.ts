import { afterEach, describe, expect, test, vi } from "vitest";
import { stream as streamOpenAICompletions } from "../src/api/openai-completions.ts";
import type { FetchFunction, Message, Model } from "../src/types.ts";
import { RequestBodyEncoding, requestBodyEncoding } from "../src/utils/request-body/encoding.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { conversation } from "./request-body-conversation.ts";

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
