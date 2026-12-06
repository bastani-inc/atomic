import { describe, expect, it } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { makeStrictJsonSchema } from "../src/api/constrained-sampling.ts";
import { stream as streamGoogle } from "../src/api/google-generative-ai.ts";
import { streamSimple } from "../src/compat.ts";
import type { Api, Context, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const CODEX_TOKEN = `aaa.${Buffer.from(
	JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } }),
	"utf8",
).toString("base64")}.bbb`;

const readSchema = {
	type: "object",
	properties: {
		path: { type: "string", description: "File to read" },
		limit: { type: "number", description: "Most lines to return" },
	},
	required: ["path"],
	additionalProperties: false,
} as const;

const environmentSchema = {
	type: "object",
	properties: {
		env: {
			type: "object",
			description: "Variables to set",
			propertyNames: { pattern: "^[A-Z_]+$" },
		},
	},
	additionalProperties: false,
} as const;

const tools: Tool[] = [
	{ name: "plain", description: "No constrained sampling", parameters: readSchema as unknown as Tool["parameters"] },
	{
		name: "prefers_strict",
		description: "Strict when the provider allows it",
		parameters: readSchema as unknown as Tool["parameters"],
		constrainedSampling: { type: "json_schema", strict: "prefer" },
	},
	{
		name: "cannot_be_strict",
		description: "Strict mode cannot express this schema",
		parameters: environmentSchema as unknown as Tool["parameters"],
		constrainedSampling: { type: "json_schema", strict: "prefer" },
	},
];

const strictReadSchema = {
	type: "object",
	properties: {
		path: { type: "string", description: "File to read" },
		limit: { description: "Most lines to return", anyOf: [{ type: "number" }, { type: "null" }] },
	},
	required: ["path", "limit"],
	additionalProperties: false,
};

interface WireTool {
	name: string;
	hasStrictKey: boolean;
	strict: unknown;
	parameters: unknown;
}

interface WireRequest {
	tools: WireTool[];
	googleMode?: unknown;
}

type Payload = Record<string, any>;

function wireTools(api: Api, payload: Payload): WireRequest {
	switch (api) {
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses": {
			const inputTools = (payload.input ?? []).flatMap((item: Payload) =>
				item.type === "additional_tools" || item.type === "tool_search_output" ? item.tools : [],
			);
			return {
				tools: [...(payload.tools ?? []), ...inputTools].map((tool: Payload) => ({
					name: tool.name,
					hasStrictKey: "strict" in tool,
					strict: tool.strict,
					parameters: tool.parameters,
				})),
			};
		}
		case "openai-completions":
		case "mistral-conversations":
			return {
				tools: payload.tools.map((tool: Payload) => ({
					name: tool.function.name,
					hasStrictKey: "strict" in tool.function,
					strict: tool.function.strict,
					parameters: tool.function.parameters,
				})),
			};
		case "anthropic-messages":
			return {
				tools: payload.tools.map((tool: Payload) => ({
					name: tool.name,
					hasStrictKey: "strict" in tool,
					strict: tool.strict,
					parameters: tool.input_schema,
				})),
			};
		case "bedrock-converse-stream":
			return {
				tools: payload.toolConfig.tools.map(({ toolSpec }: Payload) => ({
					name: toolSpec.name,
					hasStrictKey: "strict" in toolSpec,
					strict: toolSpec.strict,
					parameters: toolSpec.inputSchema.json,
				})),
			};
		case "google-generative-ai":
		case "google-vertex":
			return {
				tools: payload.config.tools[0].functionDeclarations.map((tool: Payload) => ({
					name: tool.name,
					hasStrictKey: "strict" in tool,
					strict: tool.strict,
					parameters: tool.parametersJsonSchema,
				})),
				googleMode: payload.config.toolConfig?.functionCallingConfig?.mode,
			};
		default:
			throw new Error(`no wire reader for ${api}`);
	}
}

async function captureWire(model: Model<Api>, requestTools: Tool[] = tools): Promise<WireRequest> {
	const context: Context = {
		messages: [{ role: "user", content: "Read the file", timestamp: 0 }],
		tools: requestTools,
	};
	let payload: Payload | undefined;
	const reply = await streamSimple(
		{
			...model,
			baseUrl: model.api === "azure-openai-responses" ? "http://127.0.0.1:9/openai/v1" : "http://127.0.0.1:9",
		},
		context,
		{
			apiKey: model.api === "openai-codex-responses" ? CODEX_TOKEN : "test-key",
			onPayload: (request) => {
				payload = request as Payload;
				throw new Error("payload captured");
			},
		},
	).result();
	if (!payload) throw new Error(`No payload captured: ${reply.errorMessage}`);
	return wireTools(model.api, payload);
}

function byName(request: WireRequest): Record<string, WireTool> {
	return Object.fromEntries(request.tools.map((tool) => [tool.name, tool]));
}

describe("tool strictness on the wire", () => {
	it("derives the strict schema the strict-capable cases below expect", () => {
		expect(makeStrictJsonSchema(readSchema as unknown as Tool["parameters"])).toEqual(strictReadSchema);
	});

	describe("APIs that always say whether a tool is strict", () => {
		it.each([
			["openai/gpt-6.2-sol (Responses)", getFixtureModel("openai", "gpt-6.2-sol")],
			["azure/gpt-6.2-sol (Responses)", getFixtureModel("azure-openai-responses", "gpt-6.2-sol")],
			["openai-codex/gpt-6.2-sol (Responses)", getFixtureModel("openai-codex", "gpt-6.2-sol")],
			["openrouter/openai/gpt-6-sol (Chat Completions)", getFixtureModel("openrouter", "openai/gpt-6-sol")],
			["github-copilot/gemini-4-neon (Chat Completions)", getFixtureModel("github-copilot", "gemini-4-neon")],
			["mistral/mistral-medium-latest", getFixtureModel("mistral", "mistral-medium-latest")],
		])("sends strict: false with the authored schema unless a tool resolved strict, for %s", async (_name, model) => {
			const wire = byName(await captureWire(model));

			expect(wire.plain).toEqual({ name: "plain", hasStrictKey: true, strict: false, parameters: readSchema });
			expect(wire.prefers_strict).toEqual({
				name: "prefers_strict",
				hasStrictKey: true,
				strict: true,
				parameters: strictReadSchema,
			});
			expect(wire.cannot_be_strict).toEqual({
				name: "cannot_be_strict",
				hasStrictKey: true,
				strict: false,
				parameters: environmentSchema,
			});
		});

		it("sends every tool strict: false where the Responses endpoint has no strict mode", async () => {
			const model = getFixtureModel("github-copilot", "gpt-6.2-sol");
			const wire = byName(await captureWire({ ...model, compat: { ...model.compat, supportsStrictMode: false } }));

			for (const name of ["plain", "prefers_strict"]) {
				expect(wire[name]).toEqual({ name, hasStrictKey: true, strict: false, parameters: readSchema });
			}
			expect(wire.cannot_be_strict).toEqual({
				name: "cannot_be_strict",
				hasStrictKey: true,
				strict: false,
				parameters: environmentSchema,
			});
		});
	});

	describe("APIs whose default for a missing strict field is non-strict", () => {
		it.each([
			["anthropic/claude-opus-5-5 (Messages)", getFixtureModel("anthropic", "claude-opus-5-5")],
			[
				"amazon-bedrock/global.anthropic.claude-opus-5-5 (Converse)",
				getFixtureModel("amazon-bedrock", "global.anthropic.claude-opus-5-5"),
			],
		])("adds strict: true only to a tool that resolved strict, for %s", async (_name, model) => {
			const wire = byName(await captureWire(model));

			expect(wire.plain).toEqual({ name: "plain", hasStrictKey: false, strict: undefined, parameters: readSchema });
			expect(wire.prefers_strict).toEqual({
				name: "prefers_strict",
				hasStrictKey: true,
				strict: true,
				parameters: strictReadSchema,
			});
			expect(wire.cannot_be_strict).toEqual({
				name: "cannot_be_strict",
				hasStrictKey: false,
				strict: undefined,
				parameters: model.api === "anthropic-messages" ? { ...environmentSchema, required: [] } : environmentSchema,
			});
		});

		it.each([
			["together/openai/gpt-oss-120b (Chat Completions)", getFixtureModel("together", "openai/gpt-oss-120b")],
			["cerebras/gpt-oss-120b (Chat Completions)", getFixtureModel("cerebras", "gpt-oss-120b")],
			["github-copilot/claude-opus-5.5 (Messages)", getFixtureModel("github-copilot", "claude-opus-5.5")],
		])("sends no strict field and the authored schema for every tool, for %s", async (_name, model) => {
			const wire = byName(await captureWire(model));

			for (const name of ["plain", "prefers_strict"]) {
				expect(wire[name]).toEqual({ name, hasStrictKey: false, strict: undefined, parameters: readSchema });
			}
			expect(wire.cannot_be_strict).toEqual({
				name: "cannot_be_strict",
				hasStrictKey: false,
				strict: undefined,
				parameters: model.api === "anthropic-messages" ? { ...environmentSchema, required: [] } : environmentSchema,
			});
		});
	});

	describe("Gemini, which sets strictness for the whole request", () => {
		it.each([
			["google/gemini-4-argon", getFixtureModel("google", "gemini-4-argon")],
			["google-vertex/gemini-4-argon", getFixtureModel("google-vertex", "gemini-4-argon")],
		])(
			"selects VALIDATED mode only when a tool resolved strict, and keeps the other tools' authored schemas, for %s",
			async (_name, model) => {
				const withStrict = await captureWire(model);
				const wire = byName(withStrict);

				expect(withStrict.googleMode).toBe("VALIDATED");
				expect(wire.plain).toEqual({
					name: "plain",
					hasStrictKey: false,
					strict: undefined,
					parameters: readSchema,
				});
				expect(wire.prefers_strict?.parameters).toEqual(strictReadSchema);
				expect(wire.cannot_be_strict?.parameters).toEqual(environmentSchema);

				const plainOnly = await captureWire(model, [tools[0]!, tools[2]!]);
				expect(plainOnly.googleMode).toBeUndefined();
				expect(byName(plainOnly).plain?.parameters).toEqual(readSchema);
			},
		);

		it("lets the Google toolChoice any select ANY even when a tool is strict", async () => {
			const model = getFixtureModel("google", "gemini-4-argon");
			let payload: Payload | undefined;
			await streamGoogle(
				{ ...model, baseUrl: "http://127.0.0.1:9" },
				normalizeContext({ messages: [{ role: "user", content: "Read the file", timestamp: 0 }], tools }),
				{
					apiKey: "test-key",
					toolChoice: "any",
					onPayload: (request) => {
						payload = request as Payload;
						throw new Error("payload captured");
					},
				},
			).result();
			const wire = wireTools(model.api, payload ?? {});

			expect(wire.googleMode).toBe("ANY");
			expect(byName(wire).prefers_strict?.parameters).toEqual(strictReadSchema);
			expect(byName(wire).plain?.parameters).toEqual(readSchema);
		});

		it("never selects VALIDATED mode on a Gemini model before 3", async () => {
			const withStrict = await captureWire(getFixtureModel("google", "gemini-2.5-flash"));

			expect(withStrict.googleMode).toBeUndefined();
			for (const tool of withStrict.tools) {
				expect(tool.parameters).toEqual(tool.name === "cannot_be_strict" ? environmentSchema : readSchema);
			}
		});
	});
});
