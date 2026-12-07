import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import type { JsonValue, Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

function createToolCallWithPlainSchema(
	schema: Tool["parameters"],
	value: unknown,
): {
	tool: Tool;
	toolCall: ToolCall;
} {
	const tool: Tool = {
		name: "echo",
		description: "Echo tool",
		parameters: {
			type: "object",
			properties: {
				value: schema,
			},
			required: ["value"],
		} as Tool["parameters"],
	};

	const toolCall: ToolCall = {
		type: "toolCall",
		id: "tool-1",
		name: "echo",
		arguments: { value: value as JsonValue },
	};

	return { tool, toolCall };
}

describe("validateToolArguments", () => {
	it("still validates when Function constructor is unavailable", () => {
		const originalFunction = globalThis.Function;
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({
				count: Type.Number(),
			}),
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { count: "42" as unknown as number },
		};

		globalThis.Function = (() => {
			throw new EvalError("Code generation from strings disallowed for this context");
		}) as unknown as FunctionConstructor;

		try {
			expect(validateToolArguments(tool, toolCall)).toEqual({ count: 42 });
		} finally {
			globalThis.Function = originalFunction;
		}
	});

	it("coerces plain JSON schemas with pi-schema's coercion rules", () => {
		const passingCases: Array<{
			schema: Tool["parameters"];
			input: unknown;
			expected: unknown;
		}> = [
			{ schema: { type: "number" } as Tool["parameters"], input: "42", expected: 42 },
			{ schema: { type: "number" } as Tool["parameters"], input: true, expected: 1 },
			{ schema: { type: "number" } as Tool["parameters"], input: null, expected: 0 },
			{ schema: { type: "integer" } as Tool["parameters"], input: "42", expected: 42 },
			{ schema: { type: "boolean" } as Tool["parameters"], input: "true", expected: true },
			{ schema: { type: "boolean" } as Tool["parameters"], input: "false", expected: false },
			{ schema: { type: "boolean" } as Tool["parameters"], input: 1, expected: true },
			{ schema: { type: "boolean" } as Tool["parameters"], input: 0, expected: false },
			// pi-schema applies TypeBox's conversion rules first: null is "null" for a required string.
			{ schema: { type: "string" } as Tool["parameters"], input: null, expected: "null" },
			{ schema: { type: "string" } as Tool["parameters"], input: true, expected: "true" },
			{ schema: { type: "null" } as Tool["parameters"], input: "", expected: null },
			{ schema: { type: "null" } as Tool["parameters"], input: 0, expected: null },
			{ schema: { type: "null" } as Tool["parameters"], input: false, expected: null },
			{
				schema: { type: ["number", "string"] } as Tool["parameters"],
				input: "1",
				expected: "1",
			},
			{
				schema: { type: ["boolean", "number"] } as Tool["parameters"],
				input: "1",
				expected: 1,
			},
			{ schema: { type: "boolean" } as Tool["parameters"], input: "1", expected: true },
			{ schema: { type: "boolean" } as Tool["parameters"], input: "0", expected: false },
			{ schema: { type: "null" } as Tool["parameters"], input: "null", expected: null },
			{ schema: { type: "integer" } as Tool["parameters"], input: "42.1", expected: 42 },
			{ schema: { type: "array", items: { type: "number" } } as Tool["parameters"], input: "7", expected: [7] },
		];

		for (const testCase of passingCases) {
			const { tool, toolCall } = createToolCallWithPlainSchema(testCase.schema, testCase.input);
			expect(validateToolArguments(tool, toolCall)).toEqual({ value: testCase.expected });
		}
	});

	it("treats null as omission for optional non-nullable properties", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({
				path: Type.String(),
				offset: Type.Optional(Type.Number()),
				nullable: Type.Optional(Type.Union([Type.String(), Type.Null()])),
				metadata: Type.Object({ enabled: Type.Optional(Type.Boolean()) }),
			}),
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { path: "file.txt", offset: null, nullable: null, metadata: { enabled: null } },
		};

		expect(validateToolArguments(tool, toolCall)).toEqual({
			path: "file.txt",
			nullable: null,
			metadata: {},
		});
	});

	it("preserves optional nulls whose referenced schema is nullable", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: {
				type: "object",
				properties: { value: { $ref: "#/$defs/value" } },
				$defs: { value: { anyOf: [{ type: "number" }, { type: "null" }] } },
			} as Tool["parameters"],
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { value: null },
		};

		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("preserves a value that already matches a nullable union arm", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({
				value: Type.Union([Type.Number(), Type.Null()]),
			}),
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { value: null },
		};

		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("preserves a value that already matches a oneOf nullable union arm", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{ oneOf: [{ type: "number" }, { type: "null" }] } as Tool["parameters"],
			null,
		);

		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("still coerces nullable unions when the original value does not match any arm", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{ anyOf: [{ type: "number" }, { type: "null" }] } as Tool["parameters"],
			"42",
		);

		expect(validateToolArguments(tool, toolCall)).toEqual({ value: 42 });
	});

	it("accepts null for nullable array schemas with items", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{ type: ["array", "null"], items: { type: "string" } } as Tool["parameters"],
			null,
		);
		expect(validateToolArguments(tool, toolCall)).toEqual({ value: null });
	});

	it("rejects invalid coercions for serialized plain JSON schemas", () => {
		const failingCases: Array<{
			schema: Tool["parameters"];
			input: unknown;
		}> = [
			{ schema: { type: "boolean" } as Tool["parameters"], input: "yes" },
			{ schema: { type: "number" } as Tool["parameters"], input: "abc" },
			{ schema: { type: "null" } as Tool["parameters"], input: "nil" },
			{ schema: { type: "integer" } as Tool["parameters"], input: "4x" },
		];

		for (const testCase of failingCases) {
			const { tool, toolCall } = createToolCallWithPlainSchema(testCase.schema, testCase.input);
			expect(() => validateToolArguments(tool, toolCall)).toThrow("Validation failed");
		}
	});
	it("lists pi-schema's errors for a plain JSON schema, then the arguments it received", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema({ type: "number" } as Tool["parameters"], "many");
		expect(() => validateToolArguments(tool, toolCall)).toThrow(
			'Validation failed for tool "echo":\n  - value: expected number, got string\n\nReceived arguments:\n{\n  "value": "many"\n}',
		);
	});

	it("reports a missing required property of a plain JSON schema at the property", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema({ type: "string" } as Tool["parameters"], "x");
		expect(() => validateToolArguments(tool, { ...toolCall, arguments: {} })).toThrow("  - value: missing");
	});

	it("returns a copy of the arguments for a plain JSON schema, also when nothing is coerced", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema({ type: "string" } as Tool["parameters"], "x");
		const args = validateToolArguments(tool, toolCall);
		expect(args).toEqual({ value: "x" });
		expect(args).not.toBe(toolCall.arguments);
	});

	it("rejects only the argument at a plain JSON schema's unresolved $ref, not every call", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: {
				type: "object",
				properties: { name: { type: "string" }, extra: { $ref: "#/definitions/Missing" } },
				required: ["name"],
			} as Tool["parameters"],
		};
		const call = (args: Record<string, JsonValue>): ToolCall => ({
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: args,
		});

		expect(validateToolArguments(tool, call({ name: "a" }))).toEqual({ name: "a" });
		expect(() => validateToolArguments(tool, call({ name: "a", extra: 1 }))).toThrow(
			"  - extra: unresolved reference #/definitions/Missing",
		);
	});

	it("checks the url format in plain JSON schemas", () => {
		const { tool, toolCall } = createToolCallWithPlainSchema(
			{ type: "string", format: "url" } as Tool["parameters"],
			"not a url",
		);
		expect(() => validateToolArguments(tool, toolCall)).toThrow("Validation failed");
		expect(validateToolArguments(tool, { ...toolCall, arguments: { value: "https://example.com/a" } })).toEqual({
			value: "https://example.com/a",
		});
	});

	it("keeps validating TypeBox schemas with TypeBox, refinements included", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({
				count: Type.Refine(
					Type.Number(),
					(value) => value > 0,
					() => "count must be positive",
				),
			}),
		};
		const call = (count: JsonValue): ToolCall => ({
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: { count },
		});

		expect(validateToolArguments(tool, call("3"))).toEqual({ count: 3 });
		expect(() => validateToolArguments(tool, call(-1))).toThrow("count must be positive");
	});

	it("names unknown TypeBox fields and the fields their object allows (#6971)", () => {
		const tool: Tool = {
			name: "bash",
			description: "Shell tool",
			parameters: Type.Object(
				{
					action: Type.Optional(Type.String()),
					id: Type.Optional(Type.String()),
					wait: Type.Optional(Type.Object({ kind: Type.String() }, { additionalProperties: false })),
				},
				{ additionalProperties: false },
			),
		};
		const call = (args: Record<string, JsonValue>): ToolCall => ({
			type: "toolCall",
			id: "tool-1",
			name: "bash",
			arguments: args,
		});

		expect(() =>
			validateToolArguments(tool, call({ action: "wait", id: "task-1-0-2", timeout: 120, cwd: "/tmp" })),
		).toThrow(
			'Validation failed for tool "bash":\n  - root: unknown fields "timeout", "cwd"; allowed fields: action, id, wait\n\nReceived arguments:',
		);
		expect(() =>
			validateToolArguments(tool, call({ action: "wait", wait: { kind: "foreground", budgetMs: 10 } })),
		).toThrow(
			'Validation failed for tool "bash":\n  - wait: unknown field "budgetMs"; allowed fields: kind\n\nReceived arguments:',
		);
		const env: Tool = {
			...tool,
			parameters: Type.Object({
				env: Type.Unsafe<Record<string, string>>({ type: "object", additionalProperties: { type: "string" } }),
			}),
		};
		expect(() => validateToolArguments(env, call({ env: { A: [] } }))).toThrow("  - env.A: must be string\n");
	});

	it("reports malformed arguments JSON instead of validating empty arguments (#10897)", () => {
		const tool: Tool = {
			name: "echo",
			description: "Echo tool",
			parameters: Type.Object({ value: Type.Optional(Type.String()) }),
		};
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "tool-1",
			name: "echo",
			arguments: {},
			argumentsError: "Unexpected token",
		};

		expect(() => validateToolArguments(tool, toolCall)).toThrow(
			'Invalid arguments for tool "echo": Unexpected token',
		);
	});
});
