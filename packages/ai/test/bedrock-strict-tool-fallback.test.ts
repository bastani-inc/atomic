import assert from "node:assert/strict";
import type {
	ConverseStreamCommandInput,
	ConverseStreamCommandOutput,
	ConverseStreamOutput,
} from "@aws-sdk/client-bedrock-runtime";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const bedrockMock = vi.hoisted(() => ({
	inputs: [] as CommandInput[],
	respond: undefined as ((attempt: number) => Promise<ConverseStreamCommandOutput>) | undefined,
}));

vi.mock("@aws-sdk/client-bedrock-runtime", () => {
	class BedrockRuntimeServiceException extends Error {
		constructor(options: { name: string; message: string }) {
			super(options.message);
			this.name = options.name;
		}
	}

	class BedrockRuntimeClient {
		middlewareStack = { add: () => {} };

		send(command: { input: ConverseStreamCommandInput }): Promise<ConverseStreamCommandOutput> {
			bedrockMock.inputs.push(structuredClone(command.input) as CommandInput);
			return bedrockMock.respond!(bedrockMock.inputs.length);
		}
	}

	class ConverseStreamCommand {
		readonly input: ConverseStreamCommandInput;

		constructor(input: ConverseStreamCommandInput) {
			this.input = input;
		}
	}

	return {
		BedrockRuntimeClient,
		BedrockRuntimeServiceException,
		ConverseStreamCommand,
		StopReason: { END_TURN: "end_turn" },
		CachePointType: { DEFAULT: "default" },
		CacheTTL: { ONE_HOUR: "ONE_HOUR" },
		ConversationRole: { ASSISTANT: "assistant", USER: "user" },
		ImageFormat: { JPEG: "jpeg", PNG: "png", GIF: "gif", WEBP: "webp" },
		ToolResultStatus: { ERROR: "error", SUCCESS: "success" },
	};
});

import { BedrockRuntimeServiceException } from "@aws-sdk/client-bedrock-runtime";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.js";
import { cleanupSessionResources } from "../src/session-resources.js";
import type { Model, StreamOptions, Tool, TranscriptContext } from "../src/types.js";
import { normalizeContext } from "../src/utils/transcript.js";

const model: Model<"bedrock-converse-stream"> = {
	id: "us.anthropic.claude-opus-5-5",
	name: "Claude Opus 5.5 (US)",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 100,
	compat: { supportsStrictMode: true },
};

// Observed from live Bedrock with 20 optional parameters across strict tools.
const unionLimitMessage =
	"The model returned the following errors: Schemas contains too many parameters with union types (20 parameters with type arrays or anyOf). This causes exponential compilation cost. Reduce the number of nullable or union-typed parameters (limit: 16 parameters with unions).";

type ToolSpecInput = { toolSpec: { name: string; strict?: boolean; inputSchema: { json: object } } };
type CommandInput = { toolConfig: { tools: ToolSpecInput[] }; requestMetadata?: Record<string, string> };

function tool(name: string, strict?: "prefer" | "require"): Tool {
	return {
		name,
		description: "Look up a value",
		parameters: Type.Object({ value: Type.String(), optional: Type.Optional(Type.Number()) }),
		...(strict ? { constrainedSampling: { type: "json_schema", strict } } : {}),
	};
}

function sdkError(name: string, message: string): Error {
	return new BedrockRuntimeServiceException({ name, message, $fault: "client", $metadata: { httpStatusCode: 400 } });
}

function successResponse(): Promise<ConverseStreamCommandOutput> {
	return Promise.resolve({
		$metadata: { httpStatusCode: 200 },
		stream: (async function* (): AsyncGenerator<ConverseStreamOutput> {
			yield { messageStart: { role: "assistant" } };
			yield { messageStop: { stopReason: "end_turn" } };
		})(),
	});
}

function run(tools: Tool[], onPayload?: StreamOptions["onPayload"], sessionId?: string) {
	return streamBedrock(
		model,
		normalizeContext({ tools, messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
		{ cacheRetention: "none", onPayload, sessionId },
	).result();
}

function strictFlags(): (boolean | undefined)[][] {
	return bedrockMock.inputs.map((input) => input.toolConfig.tools.map((definition) => definition.toolSpec.strict));
}

describe("Bedrock preferred strict tool fallback (earendil-works/pi#11416)", () => {
	beforeEach(() => {
		bedrockMock.inputs = [];
	});

	afterEach(() => cleanupSessionResources());

	it("retries a strict tool limit rejection with preferred tools non-strict and keeps required tools strict", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();
		let payloadCalls = 0;
		const onPayload: StreamOptions["onPayload"] = (payload) => {
			payloadCalls++;
			return { ...(payload as CommandInput), requestMetadata: { team: "a" } };
		};

		const result = await run([tool("preferred", "prefer"), tool("required", "require"), tool("ordinary")], onPayload);

		assert.equal(result.stopReason, "stop");
		assert.equal(payloadCalls, 2);
		const [first, second] = bedrockMock.inputs;
		assert.equal(first.toolConfig.tools[0].toolSpec.strict, true);
		assert.notDeepEqual(
			first.toolConfig.tools[0].toolSpec.inputSchema.json,
			second.toolConfig.tools[0].toolSpec.inputSchema.json,
		);
		assert.equal(second.toolConfig.tools[0].toolSpec.strict, undefined);
		assert.deepEqual(second.toolConfig.tools[0].toolSpec.inputSchema.json, {
			type: "object",
			properties: { value: { type: "string" }, optional: { type: "number" } },
			required: ["value"],
		});
		assert.deepEqual(second.toolConfig.tools[1], first.toolConfig.tools[1]);
		assert.equal(second.toolConfig.tools[1].toolSpec.strict, true);
		assert.deepEqual(second.toolConfig.tools[2], first.toolConfig.tools[2]);
		assert.deepEqual(second.requestMetadata, { team: "a" });
		const fallback = result.diagnostics?.filter((diagnostic) => diagnostic.type === "bedrock_strict_tools_fallback");
		assert.equal(fallback?.length, 1);
		assert.deepEqual(fallback?.[0].error, { message: unionLimitMessage });
		assert.deepEqual(fallback?.[0].details, { reason: "strict_tool_limits_exceeded" });
	});

	it("does not retry without preferred strict tools", async () => {
		bedrockMock.respond = () => Promise.reject(sdkError("ValidationException", unionLimitMessage));

		const result = await run([tool("required", "require"), tool("ordinary")]);

		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage ?? "", /too many parameters with union types/);
		assert.equal(bedrockMock.inputs.length, 1);
	});

	it("does not retry other validation errors", async () => {
		bedrockMock.respond = () => Promise.reject(sdkError("ValidationException", "messages: field required"));

		const result = await run([tool("preferred", "prefer")]);

		assert.equal(result.stopReason, "error");
		assert.equal(bedrockMock.inputs.length, 1);
	});

	it("retries only once", async () => {
		bedrockMock.respond = () => Promise.reject(sdkError("ValidationException", unionLimitMessage));

		const result = await run([tool("preferred", "prefer")]);

		assert.equal(result.stopReason, "error");
		assert.equal(bedrockMock.inputs.length, 2);
	});
	it("does not remember a rejection without a session", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();

		await run([tool("preferred", "prefer")]);
		await run([tool("preferred", "prefer")]);

		assert.deepEqual(strictFlags(), [[true], [undefined], [true]]);
	});

	it("sends preferred tools non-strict right away when the system message a compaction replays records the rejection (#6119)", async () => {
		bedrockMock.respond = () => successResponse();
		const resumed = (strictToolsDisabled?: true) =>
			streamBedrock(
				model,
				{
					messages: [
						{
							role: "system",
							content: "Be brief.",
							toolsAdded: [tool("preferred", "prefer")],
							...(strictToolsDisabled ? { strictToolsDisabled } : {}),
							timestamp: 1,
						},
						{ role: "user", content: "[compacted conversation]", timestamp: 2 },
					],
				} as TranscriptContext,
				{ cacheRetention: "none", sessionId: strictToolsDisabled ? "compacted" : "fresh" },
			).result();

		const compacted = await resumed(true);
		await resumed();

		assert.equal(compacted.strictToolsDisabled, true);
		assert.deepEqual(strictFlags(), [[undefined], [true]]);
	});

	it("sends preferred tools non-strict right away on later requests of a rejected session (#11626)", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();
		const tools = [tool("preferred", "prefer"), tool("required", "require")];

		await run(tools, undefined, "rejected");
		const second = await run(tools, undefined, "rejected");
		await run(tools, undefined, "other");

		assert.equal(second.stopReason, "stop");
		assert.equal(second.diagnostics, undefined);
		assert.deepEqual(strictFlags(), [
			[true, true],
			[undefined, true],
			[undefined, true],
			[true, true],
		]);
	});

	it("tries strict sampling again after the session's resources are cleaned up", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 1 ? Promise.reject(sdkError("ValidationException", unionLimitMessage)) : successResponse();

		await run([tool("preferred", "prefer")], undefined, "cleaned");
		cleanupSessionResources("cleaned");
		await run([tool("preferred", "prefer")], undefined, "cleaned");

		assert.deepEqual(strictFlags(), [[true], [undefined], [true]]);
	});

	it("surfaces a rejection of a remembered session's required tools without retrying", async () => {
		bedrockMock.respond = (attempt) =>
			attempt === 2 ? successResponse() : Promise.reject(sdkError("ValidationException", unionLimitMessage));
		const tools = [tool("preferred", "prefer"), tool("required", "require")];

		await run(tools, undefined, "required");
		const result = await run(tools, undefined, "required");

		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage ?? "", /too many parameters with union types/);
		assert.equal(bedrockMock.inputs.length, 3);
	});
});
