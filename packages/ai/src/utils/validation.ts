import { type CoercingValidator, compile } from "@bastani/atomic-schema";
import { formats } from "@bastani/atomic-schema/formats";
import { Compile } from "typebox/compile";
import type { TLocalizedValidationError } from "typebox/error";
import { Value } from "typebox/value";
import type { Tool, ToolCall } from "../types.ts";

const validatorCache = new WeakMap<object, ReturnType<typeof Compile>>();
// One compiled pi-schema validator per plain JSON Schema object: tool schemas are long-lived, so the WeakMap drops
// entries with their tools.
const jsonSchemaValidatorCache = new WeakMap<object, CoercingValidator>();

/**
 * Whether TypeBox built this schema. TypeBox marks every schema it builds with a non-enumerable `~kind` property; a
 * plain JSON Schema object (an MCP tool's, a JSON round-tripped declaration, a pi-schema builder's) has none.
 */
function isTypeBoxSchema(schema: object): boolean {
	return Object.hasOwn(schema, "~kind");
}

interface JsonSchemaObject {
	type?: string | string[];
	properties?: Record<string, JsonSchemaObject>;
	required?: string[];
	items?: JsonSchemaObject | JsonSchemaObject[];
	additionalProperties?: boolean | JsonSchemaObject;
	allOf?: JsonSchemaObject[];
	anyOf?: JsonSchemaObject[];
	oneOf?: JsonSchemaObject[];
}

function getSchemaTypes(schema: JsonSchemaObject): string[] {
	if (typeof schema.type === "string") {
		return [schema.type];
	}
	if (Array.isArray(schema.type)) {
		return schema.type.filter((type): type is string => typeof type === "string");
	}
	return [];
}

function matchesJsonType(value: unknown, type: string): boolean {
	switch (type) {
		case "number":
			return typeof value === "number";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "string":
			return typeof value === "string";
		case "null":
			return value === null;
		case "array":
			return Array.isArray(value);
		case "object":
			return typeof value === "object" && value !== null && !Array.isArray(value);
		default:
			return false;
	}
}

function getSubSchemaValidator(schema: JsonSchemaObject): ReturnType<typeof Compile> | undefined {
	try {
		return getValidator(schema as Tool["parameters"]);
	} catch {
		return undefined;
	}
}

function coercePrimitiveByType(value: unknown, type: string): unknown {
	switch (type) {
		case "number": {
			if (value === null) {
				return 0;
			}
			if (typeof value === "string" && value.trim() !== "") {
				const parsed = Number(value);
				if (Number.isFinite(parsed)) {
					return parsed;
				}
			}
			if (typeof value === "boolean") {
				return value ? 1 : 0;
			}
			return value;
		}
		case "integer": {
			if (value === null) {
				return 0;
			}
			if (typeof value === "string" && value.trim() !== "") {
				const parsed = Number(value);
				if (Number.isInteger(parsed)) {
					return parsed;
				}
			}
			if (typeof value === "boolean") {
				return value ? 1 : 0;
			}
			return value;
		}
		case "boolean": {
			if (value === null) {
				return false;
			}
			if (typeof value === "string") {
				if (value === "true") {
					return true;
				}
				if (value === "false") {
					return false;
				}
			}
			if (typeof value === "number") {
				if (value === 1) {
					return true;
				}
				if (value === 0) {
					return false;
				}
			}
			return value;
		}
		case "string": {
			if (value === null) {
				return "";
			}
			if (typeof value === "number" || typeof value === "boolean") {
				return String(value);
			}
			return value;
		}
		case "null": {
			if (value === "" || value === 0 || value === false) {
				return null;
			}
			return value;
		}
		default:
			return value;
	}
}

function applySchemaObjectCoercion(value: Record<string, unknown>, schema: JsonSchemaObject): void {
	const properties = schema.properties;
	const definedKeys = new Set<string>(properties ? Object.keys(properties) : []);

	if (properties) {
		for (const [key, propertySchema] of Object.entries(properties)) {
			if (!(key in value)) {
				continue;
			}
			value[key] = coerceWithJsonSchema(value[key], propertySchema);
		}
	}

	if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
		for (const [key, propertyValue] of Object.entries(value)) {
			if (definedKeys.has(key)) {
				continue;
			}
			value[key] = coerceWithJsonSchema(propertyValue, schema.additionalProperties);
		}
	}
}

function applySchemaArrayCoercion(value: unknown[], schema: JsonSchemaObject): void {
	if (Array.isArray(schema.items)) {
		for (let index = 0; index < value.length; index++) {
			const itemSchema = schema.items[index];
			if (!itemSchema) {
				continue;
			}
			value[index] = coerceWithJsonSchema(value[index], itemSchema);
		}
		return;
	}

	if (schema.items && typeof schema.items === "object") {
		for (let index = 0; index < value.length; index++) {
			value[index] = coerceWithJsonSchema(value[index], schema.items);
		}
	}
}

function coerceWithUnionSchema(value: unknown, schemas: JsonSchemaObject[]): unknown {
	for (const schema of schemas) {
		const validator = getSubSchemaValidator(schema);
		if (validator?.Check(value)) {
			return value;
		}
	}

	for (const schema of schemas) {
		const candidate = structuredClone(value);
		const coerced = coerceWithJsonSchema(candidate, schema);
		const validator = getSubSchemaValidator(schema);
		if (validator?.Check(coerced)) {
			return coerced;
		}
	}
	return value;
}

function coerceWithJsonSchema(value: unknown, schema: JsonSchemaObject): unknown {
	let nextValue = value;

	if (Array.isArray(schema.allOf)) {
		for (const nested of schema.allOf) {
			nextValue = coerceWithJsonSchema(nextValue, nested);
		}
	}

	if (Array.isArray(schema.anyOf)) {
		nextValue = coerceWithUnionSchema(nextValue, schema.anyOf);
	}

	if (Array.isArray(schema.oneOf)) {
		nextValue = coerceWithUnionSchema(nextValue, schema.oneOf);
	}

	const schemaTypes = getSchemaTypes(schema);
	const matchesUnionMember =
		schemaTypes.length > 1 && schemaTypes.some((schemaType) => matchesJsonType(nextValue, schemaType));
	if (schemaTypes.length > 0 && !matchesUnionMember) {
		for (const schemaType of schemaTypes) {
			const candidate = coercePrimitiveByType(nextValue, schemaType);
			if (candidate !== nextValue) {
				nextValue = candidate;
				break;
			}
		}
	}

	if (
		schemaTypes.includes("object") &&
		typeof nextValue === "object" &&
		nextValue !== null &&
		!Array.isArray(nextValue)
	) {
		applySchemaObjectCoercion(nextValue as Record<string, unknown>, schema);
	}

	if (schemaTypes.includes("array") && Array.isArray(nextValue)) {
		applySchemaArrayCoercion(nextValue, schema);
	}

	return nextValue;
}

function normalizeOptionalNulls(value: unknown, schema: JsonSchemaObject): void {
	if (Array.isArray(value)) {
		if (Array.isArray(schema.items)) {
			for (let index = 0; index < value.length; index++) {
				const itemSchema = schema.items[index];
				if (itemSchema) normalizeOptionalNulls(value[index], itemSchema);
			}
		} else if (schema.items) {
			for (const item of value) normalizeOptionalNulls(item, schema.items);
		}
		return;
	}
	if (typeof value !== "object" || value === null || !schema.properties) return;

	const object = value as Record<string, unknown>;
	const required = new Set(schema.required ?? []);
	for (const [key, propertySchema] of Object.entries(schema.properties)) {
		if (!(key in object)) continue;
		if (
			object[key] === null &&
			!required.has(key) &&
			typeof (propertySchema as { $ref?: unknown }).$ref !== "string" &&
			getSubSchemaValidator(propertySchema)?.Check(null) === false
		) {
			delete object[key];
		} else {
			normalizeOptionalNulls(object[key], propertySchema);
		}
	}
}

export function omitOptionalNulls(value: unknown, schema: Tool["parameters"]): void {
	normalizeOptionalNulls(value, schema as JsonSchemaObject);
}

function getValidator(schema: Tool["parameters"]): ReturnType<typeof Compile> {
	const key = schema as object;
	const cached = validatorCache.get(key);
	if (cached) {
		return cached;
	}
	const validator = Compile(schema);
	validatorCache.set(key, validator);
	return validator;
}

function formatValidationPath(error: TLocalizedValidationError): string {
	if (error.keyword === "required") {
		const requiredProperties = (error.params as { requiredProperties?: string[] }).requiredProperties;
		const requiredProperty = requiredProperties?.[0];
		if (requiredProperty) {
			const basePath = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
			return basePath ? `${basePath}.${requiredProperty}` : requiredProperty;
		}
	}
	const path = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
	return path || "root";
}

const ADDITIONAL_PROPERTIES_PATH = "/additionalProperties";

/** The schema a TypeBox `schemaPath` (`#`, `#/properties/wait`) points at in `root`. */
function schemaAtPath(root: JsonSchemaObject, schemaPath: string): JsonSchemaObject | undefined {
	if (!schemaPath.startsWith("#")) return undefined;
	let node: unknown = root;
	for (const segment of schemaPath.slice(1).split("/").slice(1)) {
		if (typeof node !== "object" || node === null) return undefined;
		node = (node as Record<string, unknown>)[segment.replace(/~1/g, "/").replace(/~0/g, "~")];
	}
	return typeof node === "object" && node !== null ? (node as JsonSchemaObject) : undefined;
}

function unknownFieldsMessage(names: readonly string[], object: JsonSchemaObject): string {
	const unknown = `unknown field${names.length === 1 ? "" : "s"} ${names.map((name) => JSON.stringify(name)).join(", ")}`;
	if (Object.hasOwn(object, "patternProperties")) return unknown;
	const allowed = Object.keys(object.properties ?? {});
	return `${unknown}; ${allowed.length === 0 ? "it takes no fields" : `allowed fields: ${allowed.join(", ")}`}`;
}

/**
 * One line per TypeBox error. A field an object with `additionalProperties: false` does not declare is reported once,
 * on the object, by name and with the fields the object allows, instead of TypeBox's `schema is false` per field and
 * its generic `must not have additional properties`.
 */
function formatTypeBoxErrors(errors: readonly TLocalizedValidationError[], schema: JsonSchemaObject): string[] {
	const closedObjects = new Map<string, JsonSchemaObject>();
	for (const error of errors) {
		if (error.keyword !== "additionalProperties") continue;
		const object = schemaAtPath(schema, error.schemaPath);
		if (object?.additionalProperties === false) closedObjects.set(error.schemaPath, object);
	}
	return errors.flatMap((error) => {
		if (
			error.keyword === "boolean" &&
			error.schemaPath.endsWith(ADDITIONAL_PROPERTIES_PATH) &&
			closedObjects.has(error.schemaPath.slice(0, -ADDITIONAL_PROPERTIES_PATH.length))
		) {
			return [];
		}
		const closedObject = error.keyword === "additionalProperties" ? closedObjects.get(error.schemaPath) : undefined;
		const message =
			error.keyword === "additionalProperties" && closedObject
				? unknownFieldsMessage(error.params.additionalProperties, closedObject)
				: error.message;
		return [`  - ${formatValidationPath(error)}: ${message}`];
	});
}

/**
 * Finds a tool by name and validates the tool call arguments against its parameter schema
 * @param tools Array of tool definitions
 * @param toolCall The tool call from the LLM
 * @returns The validated arguments
 * @throws Error if tool is not found or validation fails
 */
export function validateToolCall(tools: Tool[], toolCall: ToolCall): any {
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		throw new Error(`Tool "${toolCall.name}" not found`);
	}
	return validateToolArguments(tool, toolCall);
}

function getJsonSchemaValidator(schema: object): CoercingValidator {
	const cached = jsonSchemaValidatorCache.get(schema);
	if (cached) {
		return cached;
	}
	// A $ref that names nothing (a dangling definition in an MCP server's schema) rejects only values at its place,
	// instead of making every call of the tool fail.
	const validator = compile(schema, { formats, coerce: true, unresolvedRefs: "reject" });
	jsonSchemaValidatorCache.set(schema, validator);
	return validator;
}

/** A pi-schema error path (a JSON Pointer) as the dotted path the model sees: `/edits/0/oldText` -> `edits.0.oldText`. */
function formatJsonPointerPath(pointer: string): string {
	if (pointer === "") return "root";
	return pointer
		.slice(1)
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
		.join(".");
}

/**
 * Validates tool call arguments against the tool's parameter schema.
 *
 * A schema TypeBox built is converted and checked by TypeBox, so TypeBox features outside JSON Schema (refinements,
 * formats registered with `Format.Set()`) keep applying. Any other JSON Schema (an MCP tool's, a pi-schema builder's,
 * a plain object) is coerced and checked by `@bastani/atomic-schema` (`compile(schema, { coerce: true }).parse()`):
 * models often send `"42"` for a number, a single value for an array, or `null` for an omitted optional property.
 * @param tool The tool definition with its parameter schema
 * @param toolCall The tool call from the LLM
 * @returns The validated (and potentially coerced) arguments, always a copy of the tool call's
 * @throws Error with formatted message if validation fails
 */
export function validateToolArguments(tool: Tool, toolCall: ToolCall): any {
	if (toolCall.argumentsError) {
		throw new Error(`Invalid arguments for tool "${toolCall.name}": ${toolCall.argumentsError}`);
	}
	const parameters: object = tool.parameters;
	if (!isTypeBoxSchema(parameters)) {
		// A copy, so tools that modify their arguments never modify the tool call in the transcript.
		const result = getJsonSchemaValidator(parameters).parse(structuredClone(toolCall.arguments));
		if (result.ok) {
			return result.value;
		}
		const errors = result.errors
			.map((error) => `  - ${formatJsonPointerPath(error.path)}: ${error.message}`)
			.join("\n");
		throw new Error(
			`Validation failed for tool "${toolCall.name}":\n${errors}\n\nReceived arguments:\n${JSON.stringify(toolCall.arguments, null, 2)}`,
		);
	}
	const schema = tool.parameters as Tool["parameters"] & JsonSchemaObject;
	const args = structuredClone(toolCall.arguments);
	normalizeOptionalNulls(args, schema);
	Value.Convert(schema, args);

	const validator = getValidator(schema);
	const coerced = coerceWithJsonSchema(args, schema);
	if (coerced !== args) {
		if (typeof args === "object" && args !== null && typeof coerced === "object" && coerced !== null) {
			for (const key of Object.keys(args)) {
				delete args[key];
			}
			Object.assign(args, coerced);
		} else {
			return validator.Check(coerced) ? coerced : args;
		}
	}

	if (validator.Check(args)) {
		return args;
	}

	const errors = formatTypeBoxErrors(validator.Errors(args), schema).join("\n") || "Unknown validation error";

	const errorMessage = `Validation failed for tool "${toolCall.name}":\n${errors}\n\nReceived arguments:\n${JSON.stringify(toolCall.arguments, null, 2)}`;

	throw new Error(errorMessage);
}
