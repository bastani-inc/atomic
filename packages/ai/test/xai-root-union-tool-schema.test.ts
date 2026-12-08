import { compile } from "@bastani/atomic-schema";
import { describe, expect, it, vi } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { getJsonSchemaToolParameters, makeStrictJsonSchema } from "../src/api/constrained-sampling.ts";
import { stream as streamCompletions } from "../src/api/openai-completions.ts";
import { stream as streamResponses } from "../src/api/openai-responses.ts";
import { convertResponsesTools } from "../src/api/openai-responses-shared.ts";
import type { FetchFunction, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

function createMcpStyleTool(): Tool {
	return {
		name: "mcp__betterstack__create_monitor",
		description: "Create a monitor from a URL or a Playwright scenario",
		parameters: {
			type: "object",
			properties: {
				url: { type: ["string", "null"] },
				scenario_name: { type: "string" },
			},
			required: [],
			anyOf: [{ required: ["url"] }, { required: ["scenario_name"] }],
		} as unknown as Tool["parameters"],
		constrainedSampling: false,
	};
}

function parametersOf(tool: Tool): Record<string, unknown> {
	return tool.parameters as unknown as Record<string, unknown>;
}

function jsonTool(name: string, parameters: unknown): Tool {
	return { name, description: "", parameters: parameters as Tool["parameters"], constrainedSampling: false };
}

function chatModel<TApi extends "openai-responses" | "openai-completions" | "anthropic-messages">(
	api: TApi,
	provider: string,
	baseUrl: string,
): Model<TApi> {
	return {
		id: "test-model",
		name: "Test model",
		api,
		provider,
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200000,
		maxTokens: 64000,
	} as Model<TApi>;
}

/** The JSON body of the one request `send` makes, read from a fetch that never reaches a network. */
async function captureRequestBody(
	send: (fetch: FetchFunction) => { result(): Promise<unknown> },
): Promise<Record<string, unknown>> {
	let body: Record<string, unknown> | undefined;
	await send(async (_input, init) => {
		body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		return new Response("", { status: 200, headers: { "content-type": "text/event-stream" } });
	}).result();
	if (body === undefined) throw new Error("the stream sent no request");
	return body;
}

const mcpContext = normalizeContext({
	messages: [{ role: "user", content: "Create a monitor", timestamp: 1 }],
	tools: [createMcpStyleTool()],
});

const TYPED_MCP_BRANCHES = [
	{ type: "object", required: ["url"] },
	{ type: "object", required: ["scenario_name"] },
];

describe("root object unions in tool schemas (#8041)", () => {
	it("types constraint-only root anyOf branches as objects for xAI (#8041)", () => {
		const tool = createMcpStyleTool();
		const authored = JSON.stringify(tool.parameters);

		const [converted] = convertResponsesTools([tool]);

		expect(converted).toMatchObject({ type: "function", name: tool.name });
		expect((converted as { parameters: Record<string, unknown> }).parameters).toEqual({
			...parametersOf(tool),
			anyOf: TYPED_MCP_BRANCHES,
		});
		expect(JSON.stringify(tool.parameters)).toBe(authored);
		const call = { type: "toolCall" as const, id: "local", name: tool.name };
		expect(validateToolArguments(tool, { ...call, arguments: { url: "https://example.com" } })).toEqual({
			url: "https://example.com",
		});
		expect(() => validateToolArguments(tool, { ...call, arguments: {} })).toThrow(/Validation failed/);
	});

	it("types oneOf branches and leaves typed or referenced branches alone (#8041)", () => {
		const typedBranch = { type: "object", required: ["a"] };
		const refBranch = { $ref: "#/$defs/b" };
		const nestedRef = { $ref: "#/$defs/name" };
		const tool = jsonTool("one_of", {
			type: "object",
			properties: { a: { type: "string" }, b: { type: "string" } },
			$defs: { b: { required: ["b"] }, name: { type: "string" } },
			oneOf: [typedBranch, refBranch, { required: ["b"] }, { required: ["a"], properties: { a: nestedRef } }],
		});

		const parameters = getJsonSchemaToolParameters(tool, false) as unknown as Record<string, unknown>;

		expect(parameters.oneOf).toEqual([
			typedBranch,
			refBranch,
			{ type: "object", required: ["b"] },
			{ type: "object", required: ["a"], properties: { a: { $ref: "#/$defs/name" } } },
		]);
		const branches = parameters.oneOf as Array<{ properties?: { a: unknown } }>;
		expect(branches[0]).toBe(typedBranch);
		expect(branches[1]).toBe(refBranch);
		expect(branches[3]?.properties?.a).toBe(nestedRef);
	});

	it("sends a strict tool's root union exactly as the strict conversion makes it (#8041)", () => {
		const tool: Tool = {
			name: "strict_union",
			description: "",
			parameters: {
				type: "object",
				properties: { mode: { type: "string" } },
				required: ["mode"],
				anyOf: [{ enum: [{ mode: "fast" }, { mode: "slow" }] }],
			} as unknown as Tool["parameters"],
			constrainedSampling: { type: "json_schema", strict: "require" },
		};

		const [converted] = convertResponsesTools([tool]);

		expect(converted).toMatchObject({ strict: true });
		expect((converted as { parameters: Record<string, unknown> }).parameters).toEqual({
			type: "object",
			properties: { mode: { type: "string" } },
			required: ["mode"],
			additionalProperties: false,
			anyOf: [{ enum: [{ mode: "fast" }, { mode: "slow" }] }],
		});
	});

	it("returns schemas without untyped root union branches unchanged (#8041)", () => {
		const unchanged = [
			jsonTool("plain", { type: "object", properties: { q: { type: "string" } } }),
			jsonTool("typed_union", { type: "object", anyOf: [{ type: "object", required: ["q"] }] }),
			jsonTool("rootless_union", { anyOf: [{ required: ["q"] }] }),
			// `null` matches `{ required: ["q"] }` but not `{ type: "object", required: ["q"] }`, so this root stays as it is.
			jsonTool("nullable_root", { type: ["object", "null"], anyOf: [{ required: ["q"] }] }),
			jsonTool("boolean_branches", { type: "object", anyOf: [true, false] }),
		];

		for (const tool of unchanged) {
			expect(getJsonSchemaToolParameters(tool, false), tool.name).toBe(tool.parameters);
		}
	});

	it("leaves a root union branch alone when a reference can apply it at another place (#8041)", () => {
		// `{ required: ["name"] }` accepts any string, but `{ type: "object", required: ["name"] }` rejects one.
		const referenced = [
			jsonTool("pointer_ref", {
				type: "object",
				properties: { child: { $ref: "#/anyOf/0" } },
				anyOf: [{ required: ["name"] }, { required: ["id"] }],
			}),
			jsonTool("encoded_pointer_ref", {
				type: "object",
				properties: { child: { $ref: "#/%6FneOf/0" } },
				oneOf: [{ required: ["name"] }, { required: ["id"] }],
			}),
			jsonTool("nested_pointer_ref", {
				type: "object",
				$defs: { wrapper: { properties: { child: { $ref: "#/anyOf/0" } } } },
				anyOf: [{ required: ["name"] }, { $ref: "#/$defs/wrapper", required: ["id"] }],
			}),
		];
		for (const tool of referenced) {
			expect(getJsonSchemaToolParameters(tool, false), tool.name).toBe(tool.parameters);
		}

		const anchored = jsonTool("anchored_branch", {
			type: "object",
			properties: { child: { $ref: "#first" } },
			anyOf: [{ $anchor: "first", required: ["name"] }, { required: ["id"] }],
		});
		const sent = getJsonSchemaToolParameters(anchored, false) as unknown as Record<string, unknown>;
		expect(sent.anyOf).toEqual([
			{ $anchor: "first", required: ["name"] },
			{ type: "object", required: ["id"] },
		]);
		const argumentsWithStringChild = { child: "text", id: 1 };
		expect(compile(anchored.parameters).check(argumentsWithStringChild)).toBe(true);
		expect(compile(sent).check(argumentsWithStringChild)).toBe(true);
	});

	it("returns a parameters value that is not an object as it is (#8041)", () => {
		const tool = jsonTool("null_parameters", null);

		expect(getJsonSchemaToolParameters(tool, false)).toBe(null);
	});

	it.each([
		{
			api: "Responses",
			send: (fetch: FetchFunction) =>
				streamResponses(chatModel("openai-responses", "xai", "https://api.x.ai/v1"), mcpContext, {
					apiKey: "test-key",
					maxRetries: 0,
					fetch,
				}),
			sentSchema: (body: Record<string, unknown>) =>
				(body.tools as Array<{ parameters: Record<string, unknown> }>)[0]?.parameters,
		},
		{
			api: "Chat Completions",
			send: (fetch: FetchFunction) =>
				streamCompletions(chatModel("openai-completions", "xai", "https://api.x.ai/v1"), mcpContext, {
					apiKey: "test-key",
					maxRetries: 0,
					fetch,
				}),
			sentSchema: (body: Record<string, unknown>) =>
				(body.tools as Array<{ function: { parameters: Record<string, unknown> } }>)[0]?.function.parameters,
		},
	])("sends typed root union branches in the xAI $api request body (#8041)", async ({ send, sentSchema }) => {
		const body = await captureRequestBody(send);

		expect(sentSchema(body)).toEqual({ ...parametersOf(createMcpStyleTool()), anyOf: TYPED_MCP_BRANCHES });
	});

	it("keeps the Anthropic tool schema of a root object union the same (#8041)", async () => {
		const implicitBranches = jsonTool("implicit_branches", {
			type: "object",
			anyOf: [
				{ properties: { kind: { const: "a" }, x: { type: "string" } }, required: ["kind", "x"] },
				{ properties: { kind: { const: "b" }, y: { type: "number" } }, required: ["kind", "y"] },
			],
		});
		const model = { ...chatModel("anthropic-messages", "test-anthropic", "https://localhost.invalid") };
		const context = normalizeContext({
			messages: [{ role: "user", content: "Offline schema capture", timestamp: 1 }],
			tools: [createMcpStyleTool(), implicitBranches],
		});

		const body = await captureRequestBody((fetch) =>
			streamAnthropic(model, context, { apiKey: "test-key", cacheRetention: "none", maxRetries: 0, fetch }),
		);

		const [mcpTool, implicitTool] = body.tools as Array<{ input_schema: unknown }>;
		expect(mcpTool?.input_schema).toEqual({
			type: "object",
			properties: { url: { type: ["string", "null"] }, scenario_name: { type: "string" } },
			required: [],
		});
		expect(implicitTool?.input_schema).toEqual({
			type: "object",
			properties: {
				kind: { anyOf: [{ const: "a" }, { const: "b" }] },
				x: { type: "string" },
				y: { type: "number" },
			},
			required: ["kind"],
		});
	});
});

// A small seeded generator, so every run checks the same schemas and arguments.
const PROPERTY_SEED = 8041;
const SCHEMA_COUNT = 400;
const INSTANCES_PER_SCHEMA = 40;

type Random = () => number;

function seededRandom(seed: number): Random {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), state | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const pick = <T>(random: Random, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
const someOf = <T>(random: Random, items: readonly T[]): T[] => items.filter(() => random() < 0.5);

const KEYS = ["a", "b", "c"] as const;
const PROPERTY_SCHEMAS = [{ type: "string" }, { type: "number" }, { type: ["string", "null"] }, {}];
const PROPERTY_VALUES = ["x", 1, null, true, [], {}];
const NON_OBJECTS = [null, 1, "x", true, [], ["a"]];

function randomInstance(random: Random): unknown {
	if (random() < 0.2) return pick(random, NON_OBJECTS);
	return Object.fromEntries(someOf(random, [...KEYS, "d"]).map((key) => [key, pick(random, PROPERTY_VALUES)]));
}

function randomBranch(random: Random): unknown {
	switch (Math.floor(random() * 12)) {
		case 0:
			return { required: someOf(random, KEYS) };
		case 1:
			return {
				properties: { [pick(random, KEYS)]: pick(random, PROPERTY_SCHEMAS) },
				required: someOf(random, KEYS),
			};
		case 2:
			return { not: { required: [pick(random, KEYS)] } };
		case 3:
			return { minProperties: Math.floor(random() * 3) };
		case 4:
			return { enum: [randomInstance(random), randomInstance(random), "x"] };
		case 5:
			return { const: randomInstance(random) };
		case 6:
			return { type: "object", required: someOf(random, KEYS) };
		case 7:
			return { type: pick(random, ["string", "array", "null"]) };
		case 8:
			return { $ref: "#/$defs/shared" };
		case 9:
			return { properties: { [pick(random, KEYS)]: { $ref: "#/$defs/shared" } } };
		case 10:
			return random() < 0.5;
		default:
			return {};
	}
}

function randomRootUnionSchema(random: Random): Record<string, unknown> {
	const schema: Record<string, unknown> = {};
	const rootType = random() < 0.8 ? "object" : pick(random, [["object", "null"], undefined]);
	if (rootType !== undefined) schema.type = rootType;
	if (random() < 0.7) {
		schema.properties = Object.fromEntries(someOf(random, KEYS).map((key) => [key, pick(random, PROPERTY_SCHEMAS)]));
	}
	if (random() < 0.5) schema.required = someOf(random, KEYS);
	if (random() < 0.3) schema.additionalProperties = random() < 0.5;
	for (const key of ["anyOf", "oneOf"]) {
		if (random() < 0.6)
			schema[key] = Array.from({ length: 1 + Math.floor(random() * 3) }, () => randomBranch(random));
	}
	// A reference applies a root union branch to a property value too, where the root's object type does not apply.
	const unionKey = pick(random, ["anyOf", "oneOf"]);
	const branches = schema[unionKey] as unknown[] | undefined;
	if (branches !== undefined && random() < 0.3) {
		const branchIndex = Math.floor(random() * branches.length);
		const branch = branches[branchIndex];
		let reference = `#/${unionKey}/${branchIndex}`;
		if (isPlainSchemaObject(branch) && random() < 0.5) {
			branches[branchIndex] = { $anchor: "picked", ...branch };
			reference = "#picked";
		}
		schema.properties = { ...(schema.properties as object | undefined), [pick(random, KEYS)]: { $ref: reference } };
	}
	if (JSON.stringify(schema).includes("#/$defs/shared")) schema.$defs = { shared: { required: [pick(random, KEYS)] } };
	return schema;
}

function deepFreeze<T>(value: T): T {
	if (typeof value === "object" && value !== null) {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

function isPlainSchemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withoutRootUnions(schema: Record<string, unknown>): Record<string, unknown> {
	const { anyOf: _anyOf, oneOf: _oneOf, ...rest } = schema;
	return rest;
}

describe(`generated root object unions (#8041, seed ${PROPERTY_SEED})`, () => {
	it("accepts the same arguments as the authored schema and changes only untyped root union branches (#8041)", () => {
		const random = seededRandom(PROPERTY_SEED);
		const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
			vi.spyOn(console, method).mockImplementation(() => {}),
		);
		let changedSchemas = 0;
		let strictSchemas = 0;
		try {
			for (let index = 0; index < SCHEMA_COUNT; index++) {
				const authored = deepFreeze(randomRootUnionSchema(random));
				const snapshot = structuredClone(authored);
				const tool = jsonTool(`generated_${index}`, authored);
				const label = JSON.stringify(authored);

				const sent = getJsonSchemaToolParameters(tool, false) as unknown as Record<string, unknown>;

				expect(authored, label).toEqual(snapshot);
				expect(getJsonSchemaToolParameters(jsonTool(tool.name, sent), false), label).toBe(sent);
				expect(withoutRootUnions(sent), label).toEqual(withoutRootUnions(authored));
				if (sent !== authored) changedSchemas++;
				const unionIsReferenced = /"\$ref":"#\/(anyOf|oneOf)\//.test(label);
				for (const key of ["anyOf", "oneOf"] as const) {
					const authoredBranches = authored[key] as unknown[] | undefined;
					const sentBranches = sent[key] as unknown[] | undefined;
					expect(sentBranches?.length, label).toBe(authoredBranches?.length);
					authoredBranches?.forEach((branch, branchIndex) => {
						const sentBranch = sentBranches?.[branchIndex];
						const untyped =
							isPlainSchemaObject(branch) &&
							!("type" in branch) &&
							!("$ref" in branch) &&
							!("$anchor" in branch);
						if (authored.type === "object" && untyped && !unionIsReferenced) {
							expect(sentBranch, label).toEqual({ type: "object", ...branch });
						} else {
							expect(sentBranch, label).toBe(branch);
						}
					});
				}

				const authoredValidator = compile(authored);
				const sentValidator = compile(sent);
				for (let instanceIndex = 0; instanceIndex < INSTANCES_PER_SCHEMA; instanceIndex++) {
					const instance = randomInstance(random);
					expect(sentValidator.check(instance), `${label} with ${JSON.stringify(instance)}`).toBe(
						authoredValidator.check(instance),
					);
				}

				let strictSchema: Record<string, unknown> | undefined;
				try {
					strictSchema = makeStrictJsonSchema(tool.parameters);
				} catch {
					strictSchema = undefined;
				}
				if (strictSchema !== undefined) {
					strictSchemas++;
					expect(getJsonSchemaToolParameters(tool, true), label).toEqual(strictSchema);
				}
			}
			for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
		} finally {
			for (const spy of consoleSpies) spy.mockRestore();
		}
		expect(changedSchemas).toBeGreaterThan(SCHEMA_COUNT / 4);
		expect(strictSchemas).toBeGreaterThan(0);
	});
});
