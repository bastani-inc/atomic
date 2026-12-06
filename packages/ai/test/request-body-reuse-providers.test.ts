import { afterEach, describe, expect, test, vi } from "vitest";
import { streamSimple as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stageAnthropicSerializedBody } from "../src/api/anthropic-serialized-body.ts";
import { streamSimple as streamAzureOpenAIResponses } from "../src/api/azure-openai-responses.ts";
import { streamSimple as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import type {
	Api,
	AssistantMessageEventStream,
	FetchFunction,
	Message,
	Model,
	SimpleStreamOptions,
} from "../src/types.ts";
import { RequestBodyEncoding, requestBodyEncoding } from "../src/utils/request-body/encoding.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { conversation } from "./request-body-conversation.ts";

function model<TApi extends Api>(api: TApi): Model<TApi> {
	return {
		id: "test-model",
		name: "Test Model",
		api,
		provider: "test-provider",
		baseUrl: "https://upstream.test/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 1_000,
	};
}

type Send = (messages: Message[], options: SimpleStreamOptions) => AssistantMessageEventStream;

const providers: Array<[string, Api, Send]> = [
	[
		"Anthropic Messages",
		"anthropic-messages",
		(messages, options) =>
			streamAnthropic(
				model("anthropic-messages"),
				normalizeContext({ systemPrompt: "You help.", messages }),
				options,
			),
	],
	[
		"OpenAI Responses",
		"openai-responses",
		(messages, options) =>
			streamOpenAIResponses(
				model("openai-responses"),
				normalizeContext({ systemPrompt: "You help.", messages }),
				options,
			),
	],
	[
		"Azure OpenAI Responses",
		"azure-openai-responses",
		(messages, options) =>
			streamAzureOpenAIResponses(
				model("azure-openai-responses"),
				normalizeContext({ systemPrompt: "You help.", messages }),
				options,
			),
	],
];

interface Sent {
	body: string;
	contentType: string | null;
}

/** A fetch that records each request body and rejects the request, which ends the stream with an error. */
function recordingFetch(sent: Sent[]): FetchFunction {
	return vi.fn<FetchFunction>(async (_input, init) => {
		const body = init?.body;
		sent.push({
			body: body instanceof Uint8Array ? new TextDecoder("utf-8", { fatal: true }).decode(body) : String(body),
			contentType: new Headers(init?.headers).get("content-type"),
		});
		return new Response(
			JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "recorded" } }),
			{
				status: 400,
				headers: { "content-type": "application/json" },
			},
		);
	});
}

describe("request bodies with the previous request's JSON reused", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test.each(providers)("%s sends the same bytes as without reuse", async (_name, api, send) => {
		const encode = vi.spyOn(RequestBodyEncoding.prototype, "encode");
		for (let seed = 1; seed <= 8; seed++) {
			const encoding = new RequestBodyEncoding();
			const reused: Sent[] = [];
			const plain: Sent[] = [];
			for (const messages of conversation(seed, 10, api)) {
				const options = { apiKey: "test-key", maxRetries: 0 };
				await send(messages, {
					...options,
					fetch: recordingFetch(reused),
					[requestBodyEncoding]: encoding,
				}).result();
				await send(messages, { ...options, fetch: recordingFetch(plain) }).result();
			}
			expect(reused.length).toBe(10);
			expect(reused.map((request) => request.body)).toEqual(plain.map((request) => request.body));
			expect(new Set([...reused, ...plain].map((request) => request.contentType))).toEqual(
				new Set(["application/json"]),
			);
		}
		expect(encode).toHaveBeenCalledTimes(8 * 10);
		expect(encode.mock.results.every((result) => result.value instanceof Uint8Array)).toBe(true);
	});

	test("an Anthropic request whose payload hook adds fields the SDK moves out of the body sends what the SDK sends", async () => {
		const [, api, send] = providers[0]!;
		const turns = conversation(5, 4, api);
		const added = [{ betas: ["beta-a"] }, { output_format: { type: "json_schema", schema: { type: "object" } } }];
		for (const fields of added) {
			const encoding = new RequestBodyEncoding();
			const reused: Sent[] = [];
			const plain: Sent[] = [];
			for (const messages of turns) {
				const options = {
					apiKey: "test-key",
					maxRetries: 0,
					onPayload: (payload: unknown) => ({ ...(payload as object), ...fields }),
				};
				await send(messages, {
					...options,
					fetch: recordingFetch(reused),
					[requestBodyEncoding]: encoding,
				}).result();
				await send(messages, { ...options, fetch: recordingFetch(plain) }).result();
			}
			expect(reused.map((request) => request.body)).toEqual(plain.map((request) => request.body));
			expect(reused[0]!.body).not.toContain(Object.keys(fields)[0]);
		}
	});

	test("an Anthropic request whose JSON text a fork's middleware rewrites is encoded by the SDK, and rewritten", async () => {
		const [, api, send] = providers[0]!;
		const turns = conversation(7, 3, api);
		const encoding = new RequestBodyEncoding();
		const sent: Sent[] = [];
		await send(turns[1]!, {
			apiKey: "test-key",
			maxRetries: 0,
			fetch: recordingFetch(sent),
			[requestBodyEncoding]: encoding,
		}).result();
		await send(turns[2]!, {
			apiKey: "test-key",
			maxRetries: 0,
			fetch: recordingFetch(sent),
			[requestBodyEncoding]: encoding,
			onPayload: (payload: unknown) => {
				stageAnthropicSerializedBody(payload as object, (json) =>
					json.replace('"stream":true', '"stream":true,"rewritten":true'),
				);
				return undefined;
			},
		}).result();
		expect(sent).toHaveLength(2);
		expect(sent[0]!.body).not.toContain('"rewritten":true');
		expect(sent[1]!.body).toContain('"rewritten":true');
	});
});
