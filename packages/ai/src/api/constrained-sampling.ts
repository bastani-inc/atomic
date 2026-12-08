import type { Tool } from "../types.ts";

interface JsonSchemaObject {
	[key: string]: unknown;
	type?: unknown;
	properties?: Record<string, JsonSchemaObject | undefined>;
	required?: unknown;
}

class UnsupportedStrictJsonSchemaError extends Error {}

const UNSUPPORTED_STRICT_SCHEMA_KEYS = [
	"$ref",
	"$defs",
	"definitions",
	"allOf",
	"oneOf",
	"patternProperties",
	"dependentSchemas",
	"dependencies",
	"unevaluatedProperties",
	"propertyNames",
	"contains",
	"prefixItems",
	"not",
	"if",
	"then",
	"else",
] as const;

export interface StrictJsonSchemaProfile {
	readonly unsupportedKeywords: readonly string[];
	readonly maxMinItems?: number;
	readonly supportedStringFormats?: readonly string[];
}

export const ANTHROPIC_STRICT_JSON_SCHEMA_PROFILE: StrictJsonSchemaProfile = Object.freeze({
	unsupportedKeywords: Object.freeze([
		"minimum",
		"maximum",
		"exclusiveMinimum",
		"exclusiveMaximum",
		"multipleOf",
		"uniqueItems",
		"minContains",
		"maxContains",
		"minProperties",
		"maxProperties",
		"maxItems",
	]),
	maxMinItems: 1,
	supportedStringFormats: Object.freeze([
		"date-time",
		"time",
		"date",
		"duration",
		"email",
		"hostname",
		"uri",
		"ipv4",
		"ipv6",
		"uuid",
	]),
});

function isJsonSchemaObject(value: unknown): value is JsonSchemaObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStructuredSchema(schema: unknown): boolean {
	if (!isJsonSchemaObject(schema)) return false;
	const types = typeof schema.type === "string" ? [schema.type] : Array.isArray(schema.type) ? schema.type : [];
	return (
		types.includes("object") ||
		types.includes("array") ||
		schema.properties !== undefined ||
		schema.items !== undefined
	);
}

function schemaAllowsNull(schema: unknown): boolean {
	if (!isJsonSchemaObject(schema)) return false;
	if (schema.type === "null" || (Array.isArray(schema.type) && schema.type.includes("null"))) return true;
	if (schema.const === null || (Array.isArray(schema.enum) && schema.enum.includes(null))) return true;
	return Array.isArray(schema.anyOf) && schema.anyOf.some((variant) => schemaAllowsNull(variant));
}

function nullableProperty(property: JsonSchemaObject): JsonSchemaObject {
	const { description, ...branch } = property;
	return {
		...(description === undefined ? {} : { description }),
		anyOf: [branch, { type: "null" }],
	};
}

function makeJsonSchemaNodeStrict(
	schema: unknown,
	profile: StrictJsonSchemaProfile | undefined,
): asserts schema is JsonSchemaObject {
	if (!isJsonSchemaObject(schema)) {
		throw new UnsupportedStrictJsonSchemaError("boolean schemas are unsupported");
	}
	for (const key of [...UNSUPPORTED_STRICT_SCHEMA_KEYS, ...(profile?.unsupportedKeywords ?? [])]) {
		if (schema[key] !== undefined) {
			throw new UnsupportedStrictJsonSchemaError(`${key} schemas are unsupported`);
		}
	}
	if (
		profile?.maxMinItems !== undefined &&
		schema.minItems !== undefined &&
		(typeof schema.minItems !== "number" ||
			!Number.isInteger(schema.minItems) ||
			schema.minItems < 0 ||
			schema.minItems > profile.maxMinItems)
	) {
		throw new UnsupportedStrictJsonSchemaError(`minItems must be an integer from 0 to ${profile.maxMinItems}`);
	}
	if (
		profile?.supportedStringFormats &&
		schema.format !== undefined &&
		(typeof schema.format !== "string" || !profile.supportedStringFormats.includes(schema.format))
	) {
		throw new UnsupportedStrictJsonSchemaError(`format: ${JSON.stringify(schema.format)} is unsupported`);
	}

	if (schema.type === undefined && schema.anyOf === undefined && schema.enum === undefined) {
		throw new UnsupportedStrictJsonSchemaError("schemas without a type are unsupported");
	}

	if (schema.anyOf !== undefined) {
		if (!Array.isArray(schema.anyOf) || schema.anyOf.length === 0) {
			throw new UnsupportedStrictJsonSchemaError("anyOf must contain at least one schema");
		}
		for (const variant of schema.anyOf) {
			if (isStructuredSchema(variant)) {
				throw new UnsupportedStrictJsonSchemaError("object and array unions are unsupported");
			}
			makeJsonSchemaNodeStrict(variant, profile);
		}
	}

	if (schema.items !== undefined) {
		if (Array.isArray(schema.items)) {
			throw new UnsupportedStrictJsonSchemaError("tuple schemas are unsupported");
		}
		makeJsonSchemaNodeStrict(schema.items, profile);
	}

	const isObjectSchema = schema.type === "object";
	if (schema.properties !== undefined && !isObjectSchema) {
		throw new UnsupportedStrictJsonSchemaError("properties require type object");
	}
	if (!isObjectSchema) return;
	if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) {
		throw new UnsupportedStrictJsonSchemaError("schema-valued or true additionalProperties is unsupported");
	}
	if (schema.properties !== undefined && !isJsonSchemaObject(schema.properties)) {
		throw new UnsupportedStrictJsonSchemaError("object properties must be a schema map");
	}
	if (
		schema.required !== undefined &&
		(!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== "string"))
	) {
		throw new UnsupportedStrictJsonSchemaError("object required must be a string array");
	}

	const properties = schema.properties ?? {};
	const propertyNames = Object.keys(properties);
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	if ([...required].some((key) => !propertyNames.includes(key))) {
		throw new UnsupportedStrictJsonSchemaError("required contains an unknown property");
	}
	for (const [key, property] of Object.entries(properties)) {
		makeJsonSchemaNodeStrict(property, profile);
		if (!required.has(key) && !schemaAllowsNull(property)) {
			properties[key] = nullableProperty(property);
		}
	}
	schema.required = propertyNames;
	schema.additionalProperties = false;
}

/** Convert a tool schema to the strict subset expected by provider constrained sampling. */
export function makeStrictJsonSchema(
	schema: Tool["parameters"],
	profile?: StrictJsonSchemaProfile,
): Record<string, unknown> {
	const cloned: unknown = structuredClone(schema);
	if (!isJsonSchemaObject(cloned)) {
		throw new UnsupportedStrictJsonSchemaError("root schema must have type object");
	}
	makeJsonSchemaNodeStrict(cloned, profile);
	if (cloned.type !== "object") {
		throw new UnsupportedStrictJsonSchemaError("root schema must have type object");
	}
	return cloned;
}

/** Returns true for a tool that asks for strict JSON-schema sampling only when possible (`strict: "prefer"`). */
export function prefersJsonSchemaStrictSampling(tool: Tool): boolean {
	const config = tool.constrainedSampling;
	return !!config && config.type === "json_schema" && config.strict === "prefer";
}

export function getJsonSchemaToolParameters(
	tool: Tool,
	strict: boolean | undefined,
	profile?: StrictJsonSchemaProfile,
): Tool["parameters"] {
	// The strict conversion already refuses a root union branch without a type, unless it has an `enum` or `anyOf`.
	// A type added to such a branch would make an object without the strict object rules, so strict stays as it is.
	if (strict === true) return makeStrictJsonSchema(tool.parameters, profile) as Tool["parameters"];
	return typeRootObjectUnionBranches(tool.parameters) as Tool["parameters"];
}

const ROOT_UNION_KEYS = ["anyOf", "oneOf"] as const;
/** Keywords that let a reference find a branch, which then also applies where the root's object type does not. */
const SCHEMA_IDENTIFIER_KEYS = ["$id", "id", "$anchor", "$dynamicAnchor", "$recursiveAnchor"] as const;
const SCHEMA_REFERENCE_KEYS: readonly string[] = ["$ref", "$dynamicRef", "$recursiveRef"];

function isUntypedSchemaObject(branch: unknown): branch is JsonSchemaObject {
	return (
		typeof branch === "object" &&
		branch !== null &&
		!Array.isArray(branch) &&
		!("type" in branch) &&
		!("$ref" in branch) &&
		!SCHEMA_IDENTIFIER_KEYS.some((key) => key in branch)
	);
}

/**
 * @internal Whether a reference's JSON Pointer fragment can start at one of `rootKeys` of the schema root, such as
 * `"#/anyOf/0"` for `anyOf`. A fragment that does not decode counts as one that can.
 */
export function referencePointsIntoRoot(reference: string, rootKeys: readonly string[]): boolean {
	const hash = reference.indexOf("#");
	if (hash < 0) return false;
	let fragment: string;
	try {
		fragment = decodeURIComponent(reference.slice(hash + 1));
	} catch {
		return true;
	}
	if (!fragment.startsWith("/")) return false;
	const first = fragment.slice(1).split("/")[0]?.replace(/~1/g, "/").replace(/~0/g, "~");
	return first !== undefined && rootKeys.includes(first);
}

/**
 * @internal Whether a `$ref`, `$dynamicRef` or `$recursiveRef` anywhere in `schema` can point into one of `rootKeys`
 * of its root. Iterative, and visits each object once.
 */
export function referencesIntoRoot(schema: object, rootKeys: readonly string[]): boolean {
	const visited = new Set<object>();
	const pending: object[] = [schema];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		if (visited.has(node)) continue;
		visited.add(node);
		for (const [key, value] of Object.entries(node)) {
			if (
				typeof value === "string" &&
				SCHEMA_REFERENCE_KEYS.includes(key) &&
				referencePointsIntoRoot(value, rootKeys)
			)
				return true;
			if (typeof value === "object" && value !== null) pending.push(value);
		}
	}
	return false;
}

/**
 * A root `type: "object"` schema whose `anyOf`/`oneOf` branches carry only constraints, such as
 * `{ required: ["url"] }`, already validates objects alone. xAI still rejects it with
 * `invalid_client_tool_schema` unless every branch declares `type: "object"`, so name the type each branch inherits.
 * The schema accepts the same values, and the authored schema is never mutated. A branch that a reference can apply
 * elsewhere stays as it is: there the root's object type does not apply, so the added type would reject more values.
 */
function typeRootObjectUnionBranches(schema: unknown): unknown {
	if (!isJsonSchemaObject(schema) || schema.type !== "object") return schema;
	const keys = ROOT_UNION_KEYS.filter((key) => {
		const branches = schema[key];
		return Array.isArray(branches) && branches.some(isUntypedSchemaObject);
	});
	if (keys.length === 0 || referencesIntoRoot(schema, ROOT_UNION_KEYS)) return schema;
	const typed: JsonSchemaObject = { ...schema };
	for (const key of keys) {
		const branches = schema[key] as unknown[];
		typed[key] = branches.map((branch) => (isUntypedSchemaObject(branch) ? { type: "object", ...branch } : branch));
	}
	return typed;
}

export interface GrammarConstrainedSampling {
	format: "lark" | "regex";
	definition: string;
	inputProperty: string;
}

export interface GrammarToolInputJsonBuffer {
	input: string;
	started: boolean;
	closed: boolean;
}

export function getGrammarToolInput(
	toolName: string,
	arguments_: Record<string, unknown>,
	inputProperty: string,
): string {
	const input = arguments_[inputProperty];
	if (typeof input !== "string") {
		throw new Error(`Grammar tool call "${toolName}" requires argument "${inputProperty}" to be a string.`);
	}
	return input;
}

/**
 * Append `inputDelta` to a streaming grammar tool input and return the matching piece of its JSON arguments text, or
 * `undefined` for an empty delta. Costs time linear in the delta, never in the input so far.
 */
export function appendGrammarToolInputJsonDelta(
	buffer: GrammarToolInputJsonBuffer,
	inputProperty: string,
	inputDelta: string,
): string | undefined {
	if (buffer.closed) {
		throw new Error(`grammar tool input for property "${inputProperty}" changed after it was closed`);
	}
	if (inputDelta.length === 0) return undefined;
	buffer.input += inputDelta;
	return grammarToolInputJsonStart(buffer, inputProperty) + JSON.stringify(inputDelta).slice(1, -1);
}

/**
 * Close a streaming grammar tool input and return the rest of its JSON arguments text. `finalInput` is the complete
 * input when the provider sends one; it must continue the input streamed so far. Closing again with the same input
 * returns `undefined`.
 */
export function closeGrammarToolInputJson(
	buffer: GrammarToolInputJsonBuffer,
	inputProperty: string,
	finalInput: string | undefined,
): string | undefined {
	if (buffer.closed) {
		if (finalInput === undefined || finalInput === buffer.input) return undefined;
		throw new Error(`grammar tool input for property "${inputProperty}" changed after it was closed`);
	}
	if (finalInput !== undefined && !finalInput.startsWith(buffer.input)) {
		throw new Error(`grammar tool input for property "${inputProperty}" changed non-monotonically`);
	}
	const rest = finalInput === undefined ? "" : finalInput.slice(buffer.input.length);
	if (finalInput !== undefined) buffer.input = finalInput;
	buffer.closed = true;
	return `${grammarToolInputJsonStart(buffer, inputProperty)}${JSON.stringify(rest).slice(1, -1)}"}`;
}

/** The opening of the JSON arguments text, once. */
function grammarToolInputJsonStart(buffer: GrammarToolInputJsonBuffer, inputProperty: string): string {
	if (buffer.started) return "";
	buffer.started = true;
	return `{${JSON.stringify(inputProperty)}:"`;
}

function inferGrammarInputProperty(tool: Tool): string {
	const schema = tool.parameters as JsonSchemaObject;
	if (schema.type !== "object") {
		throw new Error("grammar constrained sampling requires an object parameter schema");
	}
	if (!Array.isArray(schema.required) || schema.required.length !== 1 || typeof schema.required[0] !== "string") {
		throw new Error("grammar constrained sampling requires exactly one required string property");
	}

	const inputProperty = schema.required[0];
	if (!schema.properties?.[inputProperty]) {
		throw new Error(`grammar constrained sampling requires a properties entry for ${inputProperty}`);
	}
	if (schema.properties[inputProperty]?.type !== "string") {
		throw new Error(`grammar constrained sampling property ${inputProperty} must have type string`);
	}
	return inputProperty;
}

export function resolveJsonSchemaStrictSampling(
	tool: Tool,
	supportsStrictMode: boolean,
	profile?: StrictJsonSchemaProfile,
): boolean | undefined {
	const config = tool.constrainedSampling;
	if (!config || config.type !== "json_schema") return undefined;

	if (supportsStrictMode) {
		try {
			makeStrictJsonSchema(tool.parameters, profile);
			return true;
		} catch (error) {
			if (!(error instanceof UnsupportedStrictJsonSchemaError)) throw error;
			if (config.strict !== "require") return undefined;
			throw new Error(`Tool "${tool.name}" requires JSON-schema constrained sampling, but ${error.message}.`);
		}
	}
	if (config.strict === "require") {
		throw new Error(
			`Tool "${tool.name}" requires JSON-schema constrained sampling, but strict tools are unsupported.`,
		);
	}
	return undefined;
}

export function resolveGrammarConstrainedSampling(
	tool: Tool,
	supportsOpenAIGrammarTools: boolean,
): GrammarConstrainedSampling | undefined {
	const config = tool.constrainedSampling;
	if (!config || config.type !== "grammar") {
		return undefined;
	}

	if (!supportsOpenAIGrammarTools) {
		return undefined;
	}

	const larkDefinition = config.variants.openai_lark;
	const regexDefinition = config.variants.openai_regex;
	const hasLarkDefinition = typeof larkDefinition === "string" && larkDefinition.trim().length > 0;
	const hasRegexDefinition = typeof regexDefinition === "string" && regexDefinition.trim().length > 0;
	if (!hasLarkDefinition && !hasRegexDefinition) {
		throw new Error(
			`Tool "${tool.name}" cannot use grammar constrained sampling: no supported grammar variant was provided.`,
		);
	}

	try {
		return {
			format: hasLarkDefinition ? "lark" : "regex",
			definition: hasLarkDefinition ? larkDefinition : regexDefinition!,
			inputProperty: inferGrammarInputProperty(tool),
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Tool "${tool.name}" cannot use grammar constrained sampling: ${message}.`);
	}
}

export function createGrammarToolInputProperties(
	tools: Tool[] | undefined,
	supportsOpenAIGrammarTools: boolean,
): ReadonlyMap<string, string> {
	const properties = new Map<string, string>();
	for (const tool of tools ?? []) {
		const grammar = resolveGrammarConstrainedSampling(tool, supportsOpenAIGrammarTools);
		if (grammar) {
			properties.set(tool.name, grammar.inputProperty);
		}
	}
	return properties;
}
