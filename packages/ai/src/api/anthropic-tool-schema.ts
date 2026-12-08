import type { Tool } from "../types.ts";
import { someSchemaReference } from "./constrained-sampling.ts";

type ToolSchemaObject = {
	type?: string | string[];
	properties?: Record<string, unknown>;
	required?: string[];
	additionalProperties?: unknown;
	anyOf?: ToolSchemaObject[];
	$defs?: unknown;
	definitions?: unknown;
};

/** The `input_schema` of a tool on the Anthropic API, and of a Claude tool on Bedrock. */
export interface AnthropicInputSchema {
	type: "object";
	properties: Record<string, unknown>;
	required: string[];
	[key: string]: unknown;
}

/** Root keywords that Anthropic rejects with a 400: `input_schema does not support oneOf, allOf, or anyOf at the top level`. */
const ROOT_COMBINATORS = ["anyOf", "oneOf", "allOf"] as const;
/** A reference into the root `$defs` or `definitions`, which the projection keeps. */
const DEFINITION_REFERENCE = /^#\/(?:\$defs|definitions)\//;
/** Root keywords that the open schema sets or removes itself. */
const OPEN_SCHEMA_KEYS: readonly string[] = ["type", "properties", "required", "$defs", "definitions"];

function projectObjectUnionForAnthropic(
	schema: ToolSchemaObject,
): { properties: Record<string, unknown>; required: string[] } | undefined {
	if (schema.properties !== undefined || !Array.isArray(schema.anyOf) || schema.anyOf.length === 0) return undefined;
	const branches = schema.anyOf;
	if (
		!branches.every(
			(branch) =>
				(branch.type === undefined ||
					branch.type === "object" ||
					(Array.isArray(branch.type) &&
						branch.type.length > 0 &&
						branch.type.every((type) => type === "object"))) &&
				branch.properties !== undefined,
		)
	)
		return undefined;

	const variantsByKey = new Map<string, unknown[]>();
	for (const branch of branches) {
		for (const [key, propertySchema] of Object.entries(branch.properties ?? {})) {
			const variants = variantsByKey.get(key);
			if (variants === undefined) {
				variantsByKey.set(key, [propertySchema]);
				continue;
			}
			const serialized = JSON.stringify(propertySchema);
			if (!variants.some((variant) => variant === propertySchema || JSON.stringify(variant) === serialized)) {
				variants.push(propertySchema);
			}
		}
	}

	const properties: Record<string, unknown> = Object.fromEntries(
		[...variantsByKey].flatMap(([key, variants]) => {
			const first = variants[0];
			return first === undefined ? [] : [[key, variants.length === 1 ? first : { anyOf: variants }]];
		}),
	);

	return {
		properties,
		required: (branches[0]?.required ?? []).filter((key) =>
			branches.every((branch) => (branch.required ?? []).includes(key)),
		),
	};
}

/** @internal Whether `schema` has a root `anyOf`, `oneOf` or `allOf`, which Anthropic rejects. */
export function hasRootCombinator(schema: unknown): boolean {
	return (
		typeof schema === "object" &&
		schema !== null &&
		ROOT_COMBINATORS.some((key) => (schema as Record<string, unknown>)[key] !== undefined)
	);
}

/**
 * `inputSchema` with no reference that the removed root combinators can break. Anthropic rejects a `$ref` without a
 * target. A reference that does not point into `$defs` or `definitions` can point into a removed combinator, or to an
 * anchor in one. Then each root keyword that has a reference anywhere in it, data included, changes: a property or
 * `additionalProperties` schema becomes `{}`, and `$defs`, `definitions` and other keywords go. Each change only removes
 * a constraint of the root, never one inside `not` or `if`, so the result accepts every value that `inputSchema`
 * accepts, and it has no reference left. `inputSchema` itself is returned when no reference can break.
 */
function withoutBrokenReferences(
	inputSchema: AnthropicInputSchema,
	schema: Record<string, unknown>,
): AnthropicInputSchema {
	if (!hasRootCombinator(schema)) return inputSchema;
	if (!someSchemaReference(inputSchema, (reference) => !DEFINITION_REFERENCE.test(reference))) return inputSchema;
	const hasReference = (value: unknown) => someSchemaReference(value, () => true);
	const rootEntries = Object.entries(inputSchema).flatMap(([key, value]): Array<[string, unknown]> => {
		if (OPEN_SCHEMA_KEYS.includes(key)) return [];
		// Search the entry, not only its value: a reference on the root, such as `$dynamicRef`, has a string value.
		if (!hasReference({ [key]: value })) return [[key, value]];
		return key === "additionalProperties" ? [[key, {}]] : [];
	});
	// fromEntries defines each key, also __proto__, as an own data property.
	return Object.fromEntries([
		["type", "object"],
		[
			"properties",
			Object.fromEntries(
				Object.entries(inputSchema.properties).map(([key, value]) => [key, hasReference(value) ? {} : value]),
			),
		],
		["required", inputSchema.required],
		...rootEntries,
	]) as AnthropicInputSchema;
}

/**
 * @internal The `input_schema` that Anthropic accepts for the sent parameters of a tool. Anthropic rejects a root
 * `anyOf`, `oneOf` or `allOf`, so this keeps them out and projects a root object union into its fields. The result
 * only tells the model the fields: it can accept more than the tool schema, and local validation of the tool arguments
 * still enforces the complete tool schema.
 */
export function toAnthropicInputSchema(parameters: Tool["parameters"], strict: boolean): AnthropicInputSchema {
	const schema = parameters as ToolSchemaObject & Record<string, unknown>;
	const projectedUnion = projectObjectUnionForAnthropic(schema);
	const legacyInputSchema: AnthropicInputSchema = {
		type: "object",
		properties: projectedUnion?.properties ?? schema.properties ?? {},
		required: projectedUnion?.required ?? schema.required ?? [],
		// Keep shared definitions so property $refs still resolve, and additionalProperties so the
		// model knows whether extra arguments are allowed. Other root keywords stay out.
		...(schema.additionalProperties === undefined ? {} : { additionalProperties: schema.additionalProperties }),
		...(schema.$defs === undefined ? {} : { $defs: schema.$defs }),
		...(schema.definitions === undefined ? {} : { definitions: schema.definitions }),
	};
	let inputSchema = legacyInputSchema;
	if (strict && projectedUnion === undefined) {
		const { anyOf: _anyOf, oneOf: _oneOf, allOf: _allOf, ...strictSchema } = schema;
		inputSchema = { ...strictSchema, ...legacyInputSchema };
	}
	return withoutBrokenReferences(inputSchema, schema);
}
