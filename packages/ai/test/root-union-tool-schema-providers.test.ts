import { zstdDecompressSync } from "node:zlib";
import { compile } from "@bastani/atomic-schema";
import { describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stream as streamAzureResponses } from "../src/api/azure-openai-responses.ts";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { makeStrictJsonSchema } from "../src/api/constrained-sampling.ts";
import { stream as streamGoogle } from "../src/api/google-generative-ai.ts";
import { stream as streamVertex } from "../src/api/google-vertex.ts";
import { stream as streamMistral } from "../src/api/mistral-conversations.ts";
import { stream as streamCodex } from "../src/api/openai-codex-responses.ts";
import { stream as streamCompletions } from "../src/api/openai-completions.ts";
import { stream as streamResponses } from "../src/api/openai-responses.ts";
import type { Api, FetchFunction, Model, Tool, TranscriptContext } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// #8041: every converter that sends a tool schema gets a root object union with untyped branches. Each test reads the
// tool schema from the request body (a fetch that never reaches a network) or, for Bedrock, from the command input that
// `onPayload` sees before the SDK sends anything.

type JsonSchema = Record<string, unknown>;

interface SchemaCase {
	readonly parameters: JsonSchema;
	readonly strict?: true;
	readonly instances: readonly unknown[];
}

const SCHEMA_CASES = {
	betterStack: {
		parameters: {
			type: "object",
			properties: { url: { type: ["string", "null"] }, scenario_name: { type: "string" } },
			anyOf: [{ required: ["url"] }, { required: ["scenario_name"] }],
		},
		instances: [
			{ url: "https://example.com" },
			{ scenario_name: "checkout" },
			{ url: null },
			{},
			{ url: 1 },
			{ other: 1 },
			"text",
			null,
			[],
		],
	},
	strict: {
		parameters: {
			type: "object",
			description: "Pick a mode",
			properties: { mode: { type: "string" } },
			required: ["mode"],
			anyOf: [{ enum: [{ mode: "fast" }, { mode: "slow" }] }],
		},
		strict: true,
		instances: [{ mode: "fast" }, { mode: "slow" }, { mode: "other" }, {}, { mode: "fast", extra: 1 }, "fast", null],
	},
	refIntoUnion: {
		parameters: {
			type: "object",
			properties: { child: { $ref: "#/anyOf/0" } },
			anyOf: [{ required: ["name"] }, { required: ["id"] }],
		},
		instances: [
			{ child: "text", id: 1 },
			{ child: { name: "n" }, id: 1 },
			{ child: {}, id: 1 },
			{ child: {}, name: "n" },
			{ name: "n" },
			{},
			"text",
		],
	},
} satisfies Record<string, SchemaCase>;

type SchemaCaseName = keyof typeof SCHEMA_CASES;

/** What a converter that keeps the union sends: untyped branches get `"type": "object"`, unless a reference reaches them. */
const UNION_KEPT: Record<SchemaCaseName, { sent: JsonSchema; strictSent: JsonSchema }> = {
	betterStack: {
		sent: {
			type: "object",
			properties: { url: { type: ["string", "null"] }, scenario_name: { type: "string" } },
			anyOf: [
				{ type: "object", required: ["url"] },
				{ type: "object", required: ["scenario_name"] },
			],
		},
		strictSent: {},
	},
	strict: {
		sent: {
			type: "object",
			description: "Pick a mode",
			properties: { mode: { type: "string" } },
			required: ["mode"],
			anyOf: [{ type: "object", enum: [{ mode: "fast" }, { mode: "slow" }] }],
		},
		strictSent: {
			type: "object",
			description: "Pick a mode",
			properties: { mode: { type: "string" } },
			required: ["mode"],
			additionalProperties: false,
			anyOf: [{ enum: [{ mode: "fast" }, { mode: "slow" }] }],
		},
	},
	refIntoUnion: { sent: SCHEMA_CASES.refIntoUnion.parameters, strictSent: {} },
};

/** What Anthropic accepts: no root `anyOf`, `oneOf` or `allOf`, and no `$ref` to a removed root union. */
const ANTHROPIC: Record<SchemaCaseName, JsonSchema> = {
	betterStack: {
		type: "object",
		properties: { url: { type: ["string", "null"] }, scenario_name: { type: "string" } },
		required: [],
	},
	strict: {
		type: "object",
		// The strict path keeps root keywords other than anyOf, oneOf and allOf.
		description: "Pick a mode",
		properties: { mode: { type: "string" } },
		required: ["mode"],
		additionalProperties: false,
	},
	refIntoUnion: { type: "object", properties: { child: {} }, required: [] },
};

function testModel<TApi extends Api>(api: TApi, provider: string, id: string, baseUrl: string, compat?: object) {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 1000,
		...(compat === undefined ? {} : { compat }),
	} as Model<TApi>;
}

function codexToken(): string {
	const payload = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } }));
	return `aaa.${payload.toString("base64")}.bbb`;
}

const BEDROCK_ENV = { AWS_BEDROCK_SKIP_AUTH: "1", AWS_REGION: "us-east-1" };
const BEDROCK_URL = "https://bedrock-runtime.us-east-1.amazonaws.com";

interface Converter {
	readonly name: string;
	/** `union` keeps the root union; `anthropic` sends the Anthropic projection. */
	readonly family: "union" | "anthropic";
	readonly send: (
		context: TranscriptContext,
		fetch: FetchFunction,
		onPayload: (payload: unknown) => never,
	) => {
		result(): Promise<unknown>;
	};
	readonly toolSchemas: (body: Record<string, unknown>) => Array<{ schema: unknown; strict: boolean }>;
}

const openAIFunctionTools = (body: Record<string, unknown>) =>
	(body.tools as Array<{ parameters: unknown; strict?: boolean }>).map((tool) => ({
		schema: tool.parameters,
		strict: tool.strict === true,
	}));
const chatFunctionTools = (body: Record<string, unknown>) =>
	(body.tools as Array<{ function: { parameters: unknown; strict?: boolean } }>).map((tool) => ({
		schema: tool.function.parameters,
		strict: tool.function.strict === true,
	}));
const googleFunctionTools = (body: Record<string, unknown>) =>
	(
		body.tools as Array<{ functionDeclarations: Array<{ parametersJsonSchema: unknown }> }>
	)[0]!.functionDeclarations.map((declaration) => ({
		schema: declaration.parametersJsonSchema,
		strict:
			(body.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)?.functionCallingConfig?.mode ===
			"VALIDATED",
	}));
const bedrockTools = (body: Record<string, unknown>) =>
	(body.toolConfig as { tools: Array<{ toolSpec: { inputSchema: { json: unknown }; strict?: boolean } }> }).tools.map(
		(tool) => ({ schema: tool.toolSpec.inputSchema.json, strict: tool.toolSpec.strict === true }),
	);

const CONVERTERS: readonly Converter[] = [
	{
		name: "OpenAI Responses (xAI)",
		family: "union",
		send: (context, fetch) =>
			streamResponses(testModel("openai-responses", "xai", "grok-4.7", "https://api.x.ai/v1"), context, {
				apiKey: "test-key",
				maxRetries: 0,
				fetch,
			}),
		toolSchemas: openAIFunctionTools,
	},
	{
		name: "OpenAI Responses (OpenAI, strict)",
		family: "union",
		send: (context, fetch) =>
			streamResponses(testModel("openai-responses", "openai", "gpt-5.5", "https://api.openai.com/v1"), context, {
				apiKey: "test-key",
				maxRetries: 0,
				fetch,
			}),
		toolSchemas: openAIFunctionTools,
	},
	{
		name: "Azure OpenAI Responses",
		family: "union",
		send: (context, fetch) =>
			streamAzureResponses(
				testModel("azure-openai-responses", "azure-openai-responses", "gpt-5.5", "https://azure.test/openai/v1"),
				context,
				{ apiKey: "test-key", azureBaseUrl: "https://azure.test/openai/v1", maxRetries: 0, fetch },
			),
		toolSchemas: openAIFunctionTools,
	},
	{
		name: "OpenAI Codex Responses",
		family: "union",
		send: (context, fetch) =>
			streamCodex(
				{
					...testModel("openai-codex-responses", "openai-codex", "gpt-5.5", "https://codex.test"),
					reasoning: true,
				},
				context,
				{ apiKey: codexToken(), transport: "sse", maxRetries: 0, fetch },
			),
		toolSchemas: openAIFunctionTools,
	},
	{
		name: "OpenAI Chat Completions (xAI)",
		family: "union",
		send: (context, fetch) =>
			streamCompletions(testModel("openai-completions", "xai", "grok-4.7", "https://api.x.ai/v1"), context, {
				apiKey: "test-key",
				maxRetries: 0,
				fetch,
			}),
		toolSchemas: chatFunctionTools,
	},
	{
		name: "Google Generative AI",
		family: "union",
		send: (context, fetch) =>
			streamGoogle(
				testModel("google-generative-ai", "google", "gemini-3.5-pro", "https://google.test/v1beta"),
				context,
				{ apiKey: "test-key", maxRetries: 0, fetch },
			),
		toolSchemas: googleFunctionTools,
	},
	{
		name: "Google Vertex",
		family: "union",
		send: (context, fetch) =>
			streamVertex(
				testModel("google-vertex", "google-vertex", "gemini-3.5-pro", "https://vertex.test/v1"),
				context,
				{
					apiKey: "test-key",
					maxRetries: 0,
					fetch,
				},
			),
		toolSchemas: googleFunctionTools,
	},
	{
		name: "Mistral",
		family: "union",
		send: (context, fetch) =>
			streamMistral(
				testModel("mistral-conversations", "mistral", "mistral-medium-latest", "https://mistral.test"),
				context,
				{ apiKey: "test-key", maxRetries: 0, fetch },
			),
		toolSchemas: chatFunctionTools,
	},
	{
		name: "Bedrock (Amazon Nova)",
		family: "union",
		send: (context, _fetch, onPayload) =>
			streamBedrock(
				testModel("bedrock-converse-stream", "amazon-bedrock", "us.amazon.nova-pro-v1:0", BEDROCK_URL),
				context,
				{
					cacheRetention: "none",
					env: BEDROCK_ENV,
					onPayload,
				},
			),
		toolSchemas: bedrockTools,
	},
	{
		name: "Anthropic Messages",
		family: "anthropic",
		send: (context, fetch) =>
			streamAnthropic(
				testModel("anthropic-messages", "anthropic", "claude-opus-5-5", "https://anthropic.test", {
					supportsStrictTools: true,
				}),
				context,
				{ apiKey: "test-key", cacheRetention: "none", maxRetries: 0, fetch },
			),
		toolSchemas: (body) =>
			(body.tools as Array<{ input_schema: unknown; strict?: boolean }>).map((tool) => ({
				schema: tool.input_schema,
				strict: tool.strict === true,
			})),
	},
	{
		name: "Bedrock (Claude)",
		family: "anthropic",
		send: (context, _fetch, onPayload) =>
			streamBedrock(
				testModel("bedrock-converse-stream", "amazon-bedrock", "us.anthropic.claude-opus-5-5", BEDROCK_URL, {
					supportsStrictMode: true,
				}),
				context,
				{ cacheRetention: "none", env: BEDROCK_ENV, onPayload },
			),
		toolSchemas: bedrockTools,
	},
];

class PayloadCaptured extends Error {}

async function sentToolSchema(
	converter: Converter,
	schemaCase: SchemaCase,
): Promise<{ schema: JsonSchema; strict: boolean }> {
	const tool: Tool = {
		name: "root_union_tool",
		description: "A tool with a root object union",
		parameters: schemaCase.parameters as Tool["parameters"],
		constrainedSampling: schemaCase.strict ? { type: "json_schema", strict: "prefer" } : false,
	};
	const context = normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 1 }], tools: [tool] });
	let body: Record<string, unknown> | undefined;
	await converter
		.send(
			context,
			async (input, init) => {
				const request = new Request(input, init);
				const bytes = Buffer.from(await request.arrayBuffer());
				// The Codex transport sends a zstd-compressed body.
				const compressed = request.headers.get("content-encoding") === "zstd";
				body = JSON.parse((compressed ? zstdDecompressSync(bytes) : bytes).toString("utf8")) as Record<
					string,
					unknown
				>;
				return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
			},
			(payload) => {
				body = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
				throw new PayloadCaptured();
			},
		)
		.result();
	if (body === undefined) throw new Error(`${converter.name} sent no request`);
	const [sent] = converter.toolSchemas(body);
	if (sent === undefined) throw new Error(`${converter.name} sent no tool`);
	return { schema: sent.schema as JsonSchema, strict: sent.strict };
}

const ROOT_COMBINATORS = ["anyOf", "oneOf", "allOf"];

describe("root object union tool schemas on every provider (#8041)", () => {
	for (const converter of CONVERTERS) {
		for (const [caseName, schemaCase] of Object.entries(SCHEMA_CASES) as Array<[SchemaCaseName, SchemaCase]>) {
			it(`${converter.name} receives a schema it accepts for the ${caseName} shape (#8041)`, async () => {
				const authored = structuredClone(schemaCase.parameters);
				const { schema, strict } = await sentToolSchema(converter, schemaCase);

				expect(schemaCase.parameters, "the tool schema must not change").toEqual(authored);
				const sentValidator = compile(schema);
				if (converter.family === "anthropic") {
					expect(schema).toEqual(ANTHROPIC[caseName]);
					for (const key of ROOT_COMBINATORS) expect(schema).not.toHaveProperty(key);
					// Anthropic gets a looser schema; local validation still enforces the full tool schema.
					const authoredValidator = compile(authored);
					for (const instance of schemaCase.instances) {
						if (authoredValidator.check(instance)) {
							expect(sentValidator.check(instance), JSON.stringify(instance)).toBe(true);
						}
					}
					return;
				}
				const reference = strict ? makeStrictJsonSchema(authored as Tool["parameters"]) : authored;
				expect(schema).toEqual(strict ? UNION_KEPT[caseName].strictSent : UNION_KEPT[caseName].sent);
				const referenceValidator = compile(reference);
				for (const instance of schemaCase.instances) {
					expect(sentValidator.check(instance), JSON.stringify(instance)).toBe(referenceValidator.check(instance));
				}
			});
		}
	}
});

function converterNamed(name: string): Converter {
	const converter = CONVERTERS.find((candidate) => candidate.name === name);
	if (converter === undefined) throw new Error(`no converter ${name}`);
	return converter;
}

describe("Anthropic tool schemas without a root union (#8041)", () => {
	it("sends a Claude tool schema without a root anyOf, oneOf or allOf to Bedrock as it is (#8041)", async () => {
		const parameters = {
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "object",
			description: "Search the index",
			properties: { q: { type: "string" } },
			required: ["q"],
		};

		const { schema } = await sentToolSchema(converterNamed("Bedrock (Claude)"), { parameters, instances: [] });

		expect(schema).toEqual(parameters);
	});

	it.each(["Anthropic Messages", "Bedrock (Claude)"])(
		"%s opens each property with a reference when a reference can point into a removed root union (#8041)",
		async (name) => {
			const parameters = {
				type: "object",
				properties: {
					mode: { type: "string" },
					// A property can have the name of a data keyword.
					default: { $ref: "#/allOf/0" },
					dynamic: { $dynamicRef: "#/allOf/0" },
					// Without its reference, `not` would reject every value.
					negated: { not: { $ref: "#/allOf/0" } },
					labelled: { enum: [{ $ref: "#/allOf/0" }, "plain"] },
					shared: { $ref: "#/$defs/name" },
				},
				additionalProperties: { $ref: "#/allOf/0" },
				$defs: { name: { type: "string" } },
				allOf: [{ required: ["mode"] }],
			};
			const authored = structuredClone(parameters);

			const { schema } = await sentToolSchema(converterNamed(name), { parameters, instances: [] });

			expect(schema).toEqual({
				type: "object",
				properties: { mode: { type: "string" }, default: {}, dynamic: {}, negated: {}, labelled: {}, shared: {} },
				required: [],
				additionalProperties: {},
			});
			expect(parameters).toEqual(authored);
			const authoredValidator = compile(authored);
			const sentValidator = compile(schema);
			for (const instance of [
				{ mode: "a", negated: {} },
				{ mode: "a", default: { mode: "b" }, dynamic: { mode: "c" } },
				{ mode: "a", labelled: "plain", shared: "s" },
				{ mode: "a", extra: { mode: "b" } },
				{ mode: 1 },
				{},
			]) {
				if (authoredValidator.check(instance)) {
					expect(sentValidator.check(instance), JSON.stringify(instance)).toBe(true);
				}
			}
			expect(authoredValidator.check({ mode: "a", negated: {} })).toBe(true);
		},
	);

	it.each(["Anthropic Messages", "Bedrock (Claude)"])(
		"%s keeps references into $defs when it removes a root union (#8041)",
		async (name) => {
			const parameters = {
				type: "object",
				properties: { shared: { $ref: "#/$defs/name" } },
				$defs: { name: { type: "string" } },
				anyOf: [{ required: ["shared"] }],
			};

			const { schema } = await sentToolSchema(converterNamed(name), { parameters, instances: [] });

			expect(schema).toEqual({
				type: "object",
				properties: { shared: { $ref: "#/$defs/name" } },
				required: [],
				$defs: { name: { type: "string" } },
			});
		},
	);

	it("sends an Anthropic tool schema without a root union with its references as before (#8041)", async () => {
		const parameters = {
			type: "object",
			properties: { a: { type: "string" }, b: { $ref: "#/properties/a" } },
			required: ["a"],
		};

		const { schema } = await sentToolSchema(converterNamed("Anthropic Messages"), { parameters, instances: [] });

		expect(schema).toEqual(parameters);
	});

	it("keeps a root key named __proto__ as data and drops a root keyword with a reference in a strict Anthropic schema (#8041)", async () => {
		// JSON.parse makes "__proto__" an own key, as an MCP server's schema has it.
		const parameters = JSON.parse(
			'{"type":"object","__proto__":{"description":"own key"},"x-meta":{"$dynamicRef":"#meta"},"properties":{"mode":{"type":"string","$dynamicRef":"#meta"}},"required":["mode"],"anyOf":[{"enum":[{"mode":"fast"}]}]}',
		) as JsonSchema;

		const { schema, strict } = await sentToolSchema(converterNamed("Anthropic Messages"), {
			parameters,
			strict: true,
			instances: [],
		});

		expect(strict).toBe(true);
		expect(Object.hasOwn(schema, "__proto__")).toBe(true);
		expect(schema).toEqual(
			JSON.parse(
				'{"type":"object","properties":{"mode":{}},"required":["mode"],"__proto__":{"description":"own key"},"additionalProperties":false}',
			),
		);
	});

	it.each(["Anthropic Messages", "Bedrock (Claude)"])(
		"%s drops a reference written on the root when its target is in a removed root union (#8041)",
		async (name) => {
			const parameters = {
				type: "object",
				$dynamicRef: "#branch",
				properties: { mode: { type: "string" } },
				required: ["mode"],
				anyOf: [{ $anchor: "branch", enum: [{ mode: "fast" }] }],
			};

			const { schema, strict } = await sentToolSchema(converterNamed(name), {
				parameters,
				strict: true,
				instances: [],
			});

			expect(strict).toBe(true);
			expect(schema).toEqual({
				type: "object",
				properties: { mode: { type: "string" } },
				required: ["mode"],
				additionalProperties: false,
			});
		},
	);
});
