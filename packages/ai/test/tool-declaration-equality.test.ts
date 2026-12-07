import { Type } from "typebox";
import { describe, expect, test } from "vitest";
import type { Tool } from "../src/types.ts";
import { declarationsEqual, getToolStateChanges } from "../src/utils/transcript.ts";

function tool(parameters: unknown, extra: Partial<Tool> = {}): Tool {
	return { name: "read", description: "Read a file", parameters: parameters as Tool["parameters"], ...extra };
}

describe("tool declaration equality", () => {
	test("schemas that differ only in key order or set order are the same declaration", () => {
		const left = {
			type: "object",
			properties: { a: { type: "string" }, b: { type: "number" } },
			required: ["a", "b"],
		};
		const right = {
			required: ["b", "a"],
			properties: { b: { type: "number" }, a: { type: "string" } },
			type: "object",
		};
		expect(declarationsEqual(tool(left), tool(right))).toBe(true);
	});

	test("enum order and tuple order still count", () => {
		const left = { type: "string", enum: ["a", "b"] };
		const right = { type: "string", enum: ["b", "a"] };
		expect(declarationsEqual(tool(left), tool(right))).toBe(false);
	});

	test("a TypeBox schema equals its plain JSON copy", () => {
		const schema = Type.Object({ path: Type.String(), limit: Type.Optional(Type.Number()) });
		expect(declarationsEqual(tool(schema), tool(JSON.parse(JSON.stringify(schema))))).toBe(true);
	});

	test("name, description and constrained sampling are part of the declaration", () => {
		const schema = { type: "object", properties: {} };
		expect(declarationsEqual(tool(schema), tool(schema, { name: "write" }))).toBe(false);
		expect(declarationsEqual(tool(schema), tool(schema, { description: "Read a range" }))).toBe(false);
		expect(declarationsEqual(tool(schema), tool(schema, { constrainedSampling: false }))).toBe(false);
		expect(
			declarationsEqual(
				tool(schema, { constrainedSampling: { strict: true, mode: "auto" } as never }),
				tool(schema, { constrainedSampling: { mode: "auto", strict: true } as never }),
			),
		).toBe(true);
	});

	test("a schema changed in place compares by its current content", () => {
		const schema = { type: "object", properties: { path: { type: "string" } } };
		const recorded = tool({ type: "object", properties: { path: { type: "string" } } });
		expect(declarationsEqual(recorded, tool(schema))).toBe(true);
		schema.properties.path.type = "number";
		expect(declarationsEqual(recorded, tool(schema))).toBe(false);
		const changes = getToolStateChanges([recorded], [tool(schema)]);
		expect(changes.toolsRemoved).toEqual([{ name: "read" }]);
		expect(changes.toolsAdded[0]?.parameters).toEqual({ type: "object", properties: { path: { type: "number" } } });
	});

	test("one comparison never decides another", () => {
		const recorded = tool({ type: "object", properties: { path: { type: "string" } } });
		expect(declarationsEqual(recorded, tool({ type: "object", properties: { path: { type: "string" } } }))).toBe(
			true,
		);
		expect(declarationsEqual(recorded, tool({ type: "object", properties: { path: { type: "number" } } }))).toBe(
			false,
		);
		expect(declarationsEqual(recorded, tool({ type: "object", properties: { path: { type: "string" } } }))).toBe(
			true,
		);
	});

	test("added tools are declared as stripped copies, not the executable tool", () => {
		const schema = Type.Object({ path: Type.String() });
		const executable = { ...tool(schema), execute: () => undefined } as Tool;
		const { toolsAdded, toolsRemoved } = getToolStateChanges([], [executable]);
		expect(toolsRemoved).toEqual([]);
		expect(toolsAdded).toEqual([
			{ name: "read", description: "Read a file", parameters: JSON.parse(JSON.stringify(schema)) },
		]);
		expect(toolsAdded[0]).not.toHaveProperty("execute");
		expect(toolsAdded[0].parameters).not.toBe(schema);
	});
});
