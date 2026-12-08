import type { Tool } from "../types.ts";
import { referencePointsIntoRoot, referencesIntoRoot } from "./constrained-sampling.ts";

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
/** Keywords whose values are data, not schemas, so a `$ref` key in them is not a reference. */
const DATA_KEYWORDS: readonly string[] = ["const", "enum", "default", "examples"];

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
 * A copy of `inputSchema` without each `$ref` that points into a root combinator that `schema` had and the projection
 * removed. Anthropic rejects a `$ref` whose target does not exist. The node keeps its other keywords, so it accepts at
 * least the values it accepted before. `inputSchema` itself is returned when nothing points there.
 */
function withoutReferencesIntoRemovedCombinators(
	inputSchema: AnthropicInputSchema,
	schema: Record<string, unknown>,
): AnthropicInputSchema {
	const removed = ROOT_COMBINATORS.filter((key) => schema[key] !== undefined);
	if (removed.length === 0 || !referencesIntoRoot(inputSchema, removed)) return inputSchema;
	// A JSON copy is the body the provider gets, and the copy shares nothing with the tool schema.
	const copy = JSON.parse(JSON.stringify(inputSchema)) as AnthropicInputSchema;
	const pending: object[] = [copy];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		const fields = node as Record<string, unknown>;
		if (typeof fields.$ref === "string" && referencePointsIntoRoot(fields.$ref, removed)) delete fields.$ref;
		for (const [key, value] of Object.entries(fields)) {
			if (typeof value === "object" && value !== null && !DATA_KEYWORDS.includes(key)) pending.push(value);
		}
	}
	return copy;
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
	return withoutReferencesIntoRemovedCombinators(inputSchema, schema);
}
