import { describe, expect, it } from "vitest";
import { makeStrictJsonSchema } from "../src/api/constrained-sampling.ts";
import type { Tool } from "../src/types.ts";

type Schema = Record<string, unknown>;

function parameters(schema: Schema): Tool["parameters"] {
	return schema as Tool["parameters"];
}

function withoutDescriptions(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutDescriptions);
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "description")
			.map(([key, child]) => [key, withoutDescriptions(child)]),
	);
}

describe("strict tool schemas keep property descriptions where models read them", () => {
	it("puts an optional property's description on the nullable wrapper, not inside its first branch", () => {
		const strict = makeStrictJsonSchema(
			parameters({
				type: "object",
				properties: {
					path: { type: "string", description: "File to read" },
					limit: { type: "number", description: "Most lines to return" },
				},
				required: ["path"],
			}),
		);

		expect(strict).toEqual({
			type: "object",
			properties: {
				path: { type: "string", description: "File to read" },
				limit: { description: "Most lines to return", anyOf: [{ type: "number" }, { type: "null" }] },
			},
			required: ["path", "limit"],
			additionalProperties: false,
		});
	});

	it("does the same for an optional object, and for the optional properties inside it", () => {
		const strict = makeStrictJsonSchema(
			parameters({
				type: "object",
				properties: {
					wait: {
						type: "object",
						description: "How long to wait",
						properties: {
							budgetMs: { type: "number", minimum: 0, description: "Milliseconds to wait" },
							kind: { type: "string", enum: ["background", "foreground"] },
						},
					},
				},
			}),
		);

		expect(strict).toEqual({
			type: "object",
			properties: {
				wait: {
					description: "How long to wait",
					anyOf: [
						{
							type: "object",
							properties: {
								budgetMs: {
									description: "Milliseconds to wait",
									anyOf: [{ type: "number", minimum: 0 }, { type: "null" }],
								},
								kind: { anyOf: [{ type: "string", enum: ["background", "foreground"] }, { type: "null" }] },
							},
							required: ["budgetMs", "kind"],
							additionalProperties: false,
						},
						{ type: "null" },
					],
				},
			},
			required: ["wait"],
			additionalProperties: false,
		});
	});

	it("leaves required and already-nullable properties as they were written", () => {
		const strict = makeStrictJsonSchema(
			parameters({
				type: "object",
				properties: {
					pattern: { type: "string", description: "Regex to search for" },
					label: { anyOf: [{ type: "string" }, { type: "null" }], description: "Optional label" },
				},
				required: ["pattern"],
			}),
		);

		expect(strict.properties).toEqual({
			pattern: { type: "string", description: "Regex to search for" },
			label: { anyOf: [{ type: "string" }, { type: "null" }], description: "Optional label" },
		});
	});

	it("keeps the description of a sub-schema that a required property shares with an optional one", () => {
		const shared = { type: "string", description: "A folder" };
		const strict = makeStrictJsonSchema(
			parameters({ type: "object", properties: { from: shared, to: shared }, required: ["from"] }),
		);

		expect(strict.properties).toEqual({
			from: { type: "string", description: "A folder" },
			to: { description: "A folder", anyOf: [{ type: "string" }, { type: "null" }] },
		});
	});

	it("gives each of two optional properties sharing one sub-schema its own description", () => {
		const shared = { type: "string", description: "A folder" };
		const strict = makeStrictJsonSchema(parameters({ type: "object", properties: { from: shared, to: shared } }));

		expect(strict.properties).toEqual({
			from: { description: "A folder", anyOf: [{ type: "string" }, { type: "null" }] },
			to: { description: "A folder", anyOf: [{ type: "string" }, { type: "null" }] },
		});
	});

	it("never changes the tool's own schema", () => {
		const schema: Schema = {
			type: "object",
			properties: { path: { type: "string", description: "File to read" } },
		};
		const before = structuredClone(schema);

		makeStrictJsonSchema(parameters(schema));

		expect(schema).toEqual(before);
	});

	describe("over every small schema", () => {
		const shapes: Record<string, () => Schema> = {
			string: () => ({ type: "string" }),
			number: () => ({ type: "number", minimum: 0 }),
			boolean: () => ({ type: "boolean" }),
			enum: () => ({ type: "string", enum: ["low", "high"] }),
			array: () => ({ type: "array", items: { type: "string", description: "One item" } }),
			object: () => ({
				type: "object",
				properties: { inner: { type: "string", description: "Inner value" }, extra: { type: "number" } },
				required: ["inner"],
			}),
			union: () => ({ anyOf: [{ type: "string" }, { type: "number" }] }),
			nullableUnion: () => ({ anyOf: [{ type: "string" }, { type: "null" }] }),
			nullableType: () => ({ type: ["string", "null"] }),
		};
		type PropertyCase = { name: string; make: () => Schema; required: boolean; description?: string };

		const propertyCases: PropertyCase[] = [];
		for (const [shape, make] of Object.entries(shapes)) {
			for (const required of [true, false]) {
				for (const description of [undefined, `About ${shape}`]) {
					propertyCases.push({ name: shape, make, required, description });
				}
			}
		}

		function build(first: PropertyCase, second: PropertyCase | undefined, shared: boolean): Schema {
			const firstSchema = { ...first.make(), ...(first.description ? { description: first.description } : {}) };
			const properties: Record<string, Schema> = { a: firstSchema };
			const required = first.required ? ["a"] : [];
			if (second) {
				properties.b = shared
					? firstSchema
					: { ...second.make(), ...(second.description ? { description: second.description } : {}) };
				if (second.required) required.push("b");
			}
			return { type: "object", properties, required };
		}

		const schemas: Array<{ label: string; schema: Schema }> = [];
		for (const first of propertyCases) {
			schemas.push({ label: `${first.name}`, schema: build(first, undefined, false) });
			for (const second of propertyCases) {
				schemas.push({ label: `${first.name}+${second.name}`, schema: build(first, second, false) });
			}
			for (const required of [true, false]) {
				schemas.push({
					label: `${first.name} shared, b ${required ? "required" : "optional"}`,
					schema: build(first, { ...first, required }, true),
				});
			}
		}

		it("covers each property shape, requiredness, description and sharing combination", () => {
			expect(schemas.length).toBe(36 + 36 * 36 + 36 * 2);
		});

		it("descriptions never change the strict schema's structure", () => {
			for (const { label, schema } of schemas) {
				expect(withoutDescriptions(makeStrictJsonSchema(parameters(schema))), label).toEqual(
					makeStrictJsonSchema(parameters(withoutDescriptions(schema) as Schema)),
				);
			}
		});

		function allowsNull(property: Schema): boolean {
			return (
				(Array.isArray(property.type) && property.type.includes("null")) ||
				(Array.isArray(property.anyOf) && property.anyOf.some((branch: Schema) => branch.type === "null"))
			);
		}

		it("each property keeps its own description at its top level, and nowhere else", () => {
			let wrappedCount = 0;
			for (const { label, schema } of schemas) {
				const original = schema.properties as Record<string, Schema>;
				const required = new Set(schema.required as string[]);
				const strict = makeStrictJsonSchema(parameters(schema)).properties as Record<string, Schema>;
				for (const [key, property] of Object.entries(original)) {
					const converted = strict[key]!;
					expect(converted.description, `${label}: ${key}`).toBe(property.description);
					if (required.has(key) || allowsNull(property)) continue;
					wrappedCount++;
					expect(Object.keys(converted).sort(), `${label}: ${key} wrapper`).toEqual(
						property.description === undefined ? ["anyOf"] : ["anyOf", "description"],
					);
					const branches = converted.anyOf as Schema[];
					expect(branches.length, `${label}: ${key} branches`).toBe(2);
					expect(branches[0]!.description, `${label}: ${key} branch`).toBeUndefined();
					expect(branches[1], `${label}: ${key} null branch`).toEqual({ type: "null" });
				}
			}
			expect(wrappedCount).toBeGreaterThan(1000);
		});
	});
});
