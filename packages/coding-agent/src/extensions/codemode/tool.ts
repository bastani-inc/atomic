import { join } from "node:path";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { type Static, Type } from "@bastani/atomic-ai/utils/typebox/index";
import type { CodemodeJsonSchema, CodemodeTool } from "@bastani/atomic-codemode";
import { renderToolOutputType, renderToolSample, toCodemodeIdentifier } from "@bastani/atomic-codemode/declarations";
import { CODEMODE_SOURCE_GRAMMAR } from "@bastani/atomic-codemode/source";
import { type Component, Text, truncateToWidth } from "@bastani/atomic-tui";
import { getDocsPath } from "../../config.js";
import type { ToolDefinition, ToolInfo, ToolLoadout, ToolNamespace } from "../../core/extensions/types.ts";
import type { ModelRegistry } from "../../core/model-registry.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";
import type { CodemodeMode } from "../../core/settings-manager.ts";
import type { TASK_COMPLETION_MESSAGE_TYPE, TaskCompletionNotice } from "../../core/tasks/completion.ts";
import { str } from "../../core/tools/render-utils.ts";
import { wrapToolDefinition } from "../../core/tools/tool-definition-wrapper.ts";
import type { Theme } from "../../modes/interactive/theme/theme.js";
import { resolveSchemaRef } from "../../utils/json-schema-ref.ts";
import { memoizeAsync } from "../../utils/memoize-async.js";
import { singleLineDisplayText } from "../../utils/terminal-text.ts";

export const CODEMODE_TOOL_NAME = "codemode";
export const CODEMODE_DOCS_PATH = join(getDocsPath(), "codemode.md");
export const CODEMODE_STORE_ENTRY_TYPE = "codemode-store";
export const DEFAULT_CODEMODE_INLINE_BUDGET: number = SETTINGS_DEFAULTS.codemode.inlineBudget;
export interface CodemodeStoreEntryData {
	set: Record<string, unknown>;
	delete: string[];
}
export type CodemodeModelRuntime = Pick<
	ModelRegistry,
	"getModelsOfType" | "getAvailableOfType" | "getModelOfType" | "classify" | "generateImages"
>;
export interface CodemodeToolOptions {
	getToolNamespace?: (name: string) => ToolNamespace | undefined;
	/** Prompt guidelines shown with tool declarations in describeTool() and ALL_TOOLS. */
	getToolGuidelines?: () => ReadonlyMap<string, readonly string[]>;
	models?: boolean;
	appendEntry?: (type: string, data: CodemodeStoreEntryData) => Promise<void>;
	getMode?: () => CodemodeMode;
	getInlineBudget?: () => number | undefined;
	/** Active model-only tools. Scripts cannot call them, so discovery answers an exact name with a hint. */
	getModelOnlyTools?: () => readonly string[];
}

/** Per tool options, how the extension delivers the notice of a script that went on in the background. */
const scriptNotices = new WeakMap<CodemodeToolOptions, (message: CodemodeCompletionMessage) => Promise<void> | void>();

/** Lets scripts run with `options` go on in the background, delivering their notices through `notify`. */
export function bindCodemodeNotices(
	options: CodemodeToolOptions,
	notify: (message: CodemodeCompletionMessage) => Promise<void> | void,
): void {
	scriptNotices.set(options, notify);
}

/** How scripts run with `options` deliver their notices; undefined keeps every script in the foreground. */
export function codemodeNotices(
	options: CodemodeToolOptions,
): ((message: CodemodeCompletionMessage) => Promise<void> | void) | undefined {
	return scriptNotices.get(options);
}

/** The notice a script that went on in the background delivers to its session once it ends. */
export interface CodemodeCompletionMessage {
	readonly customType: typeof TASK_COMPLETION_MESSAGE_TYPE;
	readonly content: string;
	readonly display: true;
	readonly details: { readonly completionId: string; readonly taskId: string; notification: TaskCompletionNotice };
}
export const codemodeSchema = Type.Object({
	code: Type.String({
		description:
			'Raw JavaScript source with top-level await and return. Optional first line // @options: {"max_output_tokens": 1000, "timeout_ms": 60000}',
	}),
});
export type CodemodeToolInput = Static<typeof codemodeSchema>;
export function isCodemodeTool(tool: Pick<ToolInfo, "name" | "parameters">): boolean {
	return tool.name === CODEMODE_TOOL_NAME && tool.parameters === codemodeSchema;
}
export interface CodemodeNestedCall {
	id: string;
	name: string;
	args: string;
	status: "running" | "ok" | "error" | "cancelled";
	durationMs?: number;
	error?: string;
	cost?: number;
}
export interface CodemodeToolDetails {
	calls: CodemodeNestedCall[];
	fullOutputPath?: string;
}
export function toCodemodeDeclaration(
	tool: AgentTool,
	guidelines: readonly string[] = [],
): Omit<CodemodeTool, "execute"> {
	const bullets = guidelines.flatMap((guideline) => (guideline.trim() ? [`- ${guideline.trim()}`] : []));
	return {
		name: tool.name,
		description: bullets.length > 0 ? `${tool.description.trim()}\n\n${bullets.join("\n")}` : tool.description,
		inputSchema: tool.parameters as CodemodeJsonSchema,
		outputSchema: (tool.outputSchema as CodemodeJsonSchema | undefined) ?? { type: "string" },
	};
}
export function getCodemodeCallableTools(tools: readonly AgentTool[]): AgentTool[] {
	return tools.filter((tool) => tool.name !== CODEMODE_TOOL_NAME);
}
export interface CodemodeDescriptionOptions {
	models?: boolean;
	namespaces?: ReadonlyMap<string, ToolNamespace>;
	deferred?: ReadonlySet<string>;
	guidelines?: ReadonlyMap<string, readonly string[]>;
	inlineBudget?: number;
}
const INTRO = `Run JavaScript that composes tool calls in a fresh QuickJS worker sandbox.
Top-level await and return work. Use tools.name(args), or tools["raw-name"](args). Tool names normalize to JavaScript identifiers.
No Node, filesystem, network, timers, modules or credentials are available directly. Calls go through session validation and permission hooks. They have real side effects and are not undone after script failure.
Tools with output schemas resolve to structuredContent; others resolve to text. Failed or blocked calls throw, except that a tool with an output schema resolves with its structuredContent on failure too when it returned one; check its fields. Scripts have a 256 MB memory limit.
Globals: ALL_TOOLS, text(value), image(base64DataUrlOrImageContent), exit(), console.log(...), store(key, value), load(key), await searchTools(query, {limit?, namespace?}), await describeTool(name), await describeNamespace(name).
tools, ALL_TOOLS and searchTools() matches cover only script-callable tools. Tools without script access, such as ask_user_question, cannot be called from inside a codemode script: call the separate top-level tool directly. Tools with partial script access, such as subagent and intercom, describe the actions scripts may use. searchTools() and describeTool() answer the exact name of an active model-only tool with a hint to call it directly as a top-level tool, not from a script.
With several text items, each starts with a ==> text N/M <== line. Console calls follow the other output in one <console_output> block, with one line per call.
image() also saves each image to a temp file and the result names its path before the image.
Successful scripts persist store writes on the current session branch; failed scripts discard writes. Unawaited calls are cancelled when the script ends.
Optional first line: // @options: {"max_output_tokens": 1000, "timeout_ms": 60000}. Output defaults to 10000 tokens; there is no default deadline. A message for this session moves a running script to the background: its result arrives later as a completion notice, later calls do not wait for it, and its store writes persist when it ends.`;

export function createCodemodeDescription(
	tools: readonly AgentTool[],
	options: CodemodeDescriptionOptions = {},
): string {
	const groups = new Map<
		string,
		{ namespace?: ToolNamespace; entries: { name: string; section: string; cost: number }[] }
	>();
	// Name order, so the description does not depend on the order in which tools were registered.
	const callable = [...getCodemodeCallableTools(tools)].sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
	);
	for (const tool of callable) {
		if (options.deferred?.has(tool.name)) continue;
		const namespace = options.namespaces?.get(tool.name);
		const key = namespace?.name ?? "";
		let group = groups.get(key);
		if (!group) {
			group = { namespace, entries: [] };
			groups.set(key, group);
		}
		const section = toolSection(tool, options.guidelines?.get(tool.name));
		group.entries.push({
			name: tool.name,
			section,
			cost: Math.ceil(section.length / 4),
		});
	}
	// Code point order: the description must not depend on the host's locale.
	const ordered = [...groups.values()].sort((a, b) =>
		a.namespace === undefined
			? -1
			: b.namespace === undefined
				? 1
				: a.namespace.name < b.namespace.name
					? -1
					: a.namespace.name > b.namespace.name
						? 1
						: 0,
	);
	const shown = new Set<string>();
	let remaining = options.inlineBudget ?? Number.POSITIVE_INFINITY;
	let queues = ordered
		.map((group) => [...group.entries].sort((a, b) => a.cost - b.cost))
		.filter((queue) => queue.length);
	while (queues.length)
		queues = queues.filter((queue) => {
			const next = queue[0];
			if (next.cost > remaining) return false;
			remaining -= next.cost;
			shown.add(next.name);
			queue.shift();
			return queue.length > 0;
		});
	const sections = [
		INTRO,
		"Some nested tools may be omitted, including deferred tools. They remain available through tools and ALL_TOOLS. Use await searchTools(query), await describeTool(name), or await describeNamespace(name) to discover them.",
	];
	if (options.models)
		sections.push(
			"Model API: `models` lists and runs classifier and image models with the session's credentials. Read its guide, docs/codemode.md in the Atomic documentation, before using it.",
		);
	if (ordered.length === 0) return sections.join("\n\n");
	sections.push("Nested tools:");
	for (const group of ordered) {
		if (group.namespace) {
			const visible = group.entries.filter((entry) => shown.has(entry.name));
			const listing =
				visible.length === group.entries.length
					? ""
					: visible.length === 0
						? " (tools not listed)"
						: " (some tools not listed)";
			const description = group.namespace.description?.trim();
			sections.push(`## ${group.namespace.name}${listing}${description ? `\n${description}` : ""}`);
		}
		for (const entry of group.entries) if (shown.has(entry.name)) sections.push(entry.section);
	}
	return sections.join("\n\n");
}
/**
 * The field names of an object schema, `{ output, exit_code, full_output_path? }`, with the fields of
 * object-typed fields `depth` levels deep: `{ content, structuredContent?: { results } }`, and the
 * value of `const` fields: `{ action: "start", id }`. Undefined for other schemas. Local `$ref`s resolve
 * against `root`.
 */
function describeFields(schema: unknown, root: CodemodeJsonSchema, depth: number): string | undefined {
	const resolved = followRef(schema, root);
	if (typeof resolved !== "object" || resolved === null) return undefined;
	const { type, properties, required } = resolved as Record<string, unknown>;
	if (type !== "object" || typeof properties !== "object" || properties === null) return undefined;
	const requiredNames = new Set(Array.isArray(required) ? required : []);
	const fields = Object.entries(properties).map(([name, field]) => {
		const constValue = (followRef(field, root) as Record<string, unknown> | null)?.const;
		const nested =
			constValue !== undefined
				? JSON.stringify(constValue)
				: depth > 0
					? describeFields(field, root, depth - 1)
					: undefined;
		return `${name}${requiredNames.has(name) ? "" : "?"}${nested ? `: ${nested}` : ""}`;
	});
	return `{ ${fields.join(", ")} }`;
}
/**
 * What a script call resolves to, in one line: `a string`, the field names of an object (see
 * {@link describeFields}), the field names of each object in a union, the rendered type when it
 * fits on one line, or a pointer to `describeTool()` for anything longer. The full type of a large
 * schema would otherwise be sent with every request (#11501).
 */
function describeOutput(name: string, schema: CodemodeJsonSchema | undefined): string {
	const type = renderToolOutputType(schema);
	if (type === "string") return "a string";
	const fields =
		schema === undefined ? undefined : (describeFields(schema, schema, 1) ?? describeUnionFields(schema, schema));
	if (fields) return `\`${fields}\``;
	if (!type.includes("\n")) return `\`${type}\``;
	return `a value; \`await describeTool(${JSON.stringify(name)})\` shows its type`;
}
/**
 * The field names of each variant of an `anyOf`/`oneOf` whose variants are all objects, joined by
 * `|`.
 */
function describeUnionFields(schema: unknown, root: CodemodeJsonSchema): string | undefined {
	const resolved = followRef(schema, root);
	if (typeof resolved !== "object" || resolved === null) return undefined;
	const { anyOf, oneOf } = resolved as Record<string, unknown>;
	const variants = anyOf ?? oneOf;
	if (!Array.isArray(variants) || variants.length === 0) return undefined;
	const described = variants.map((variant) => describeFields(variant, root, 0));
	return described.every((fields) => fields !== undefined) ? described.join(" | ") : undefined;
}
/**
 * `schema` with the subschemas its local `$ref` chain names in `root`, so MCP output schemas that put their models in
 * `$defs` still show field names. JSON Schema applies a `$ref` together with the keywords beside it, so the schema
 * holding a reference keeps its own keywords (`{ $ref, const: "start" }` keeps its `const`), and its `properties` and
 * `required` add to the referenced ones. Remote, missing, boolean, and cyclic references end the chain.
 */
function followRef(schema: unknown, root: CodemodeJsonSchema): unknown {
	const seen = new Set<unknown>([schema]);
	let current = schema;
	while (typeof current === "object" && current !== null) {
		const { $ref, ...own } = current as Record<string, unknown>;
		if (typeof $ref !== "string") break;
		const target = resolveSchemaRef($ref, root);
		if (typeof target !== "object" || seen.has(target)) break;
		seen.add(target);
		const combined: Record<string, unknown> = { ...target, ...own };
		if (isSchemaObject(target.properties) && isSchemaObject(own.properties)) {
			combined.properties = { ...target.properties, ...own.properties };
		}
		if (Array.isArray(target.required) && Array.isArray(own.required)) {
			combined.required = [...target.required, ...own.required];
		}
		current = combined;
	}
	return current;
}
function isSchemaObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function describeScriptCall(tool: AgentTool): string {
	return reuseRendered(
		scriptCalls,
		tool,
		[],
		() =>
			`${tool.description.trim()}\n\nCodemode: \`tools.${toCodemodeIdentifier(tool.name)}(args)\` resolves to ${describeOutput(tool.name, toCodemodeDeclaration(tool).outputSchema)}.`,
	);
}
/** A nested tool's section in the codemode description: its identifier and its rendered declaration. */
function toolSection(tool: AgentTool, guidelines: readonly string[] | undefined): string {
	return reuseRendered(sections, tool, guidelines ?? [], () => {
		const id = toCodemodeIdentifier(tool.name);
		return `### \`${id}\`${id === tool.name ? "" : ` (\`${tool.name}\`)`}\n${renderToolSample(toCodemodeDeclaration(tool, guidelines)).trim()}`;
	});
}
const sections = new WeakMap<AgentTool, { source: string; text: string }>();
const scriptCalls = new WeakMap<AgentTool, { source: string; text: string }>();
/**
 * The loadout is prepared before every request, but a tool's rendered text only changes with what it is rendered
 * from. Reuse the text while the tool's name, description, schemas and guidelines serialize the same: serializing them
 * costs less than rendering them, and a schema changed in place still renders again.
 */
function reuseRendered(
	cache: WeakMap<AgentTool, { source: string; text: string }>,
	tool: AgentTool,
	guidelines: readonly string[],
	render: () => string,
): string {
	const source = JSON.stringify([tool.name, tool.description, tool.parameters, tool.outputSchema ?? null, guidelines]);
	const kept = cache.get(tool);
	if (kept?.source === source) return kept.text;
	const text = render();
	cache.set(tool, { source, text });
	return text;
}
function prepareLoadout(loadout: ToolLoadout, options: CodemodeToolOptions) {
	const only = options.getMode?.() === "only";
	const callable = getCodemodeCallableTools(loadout.callable);
	const descriptions: Record<string, string> = {};
	if (!only)
		// A model-only tool's declaration describes the direct call; its script access describes itself.
		for (const tool of loadout.declared)
			if (
				loadout.getExposure(tool.name) !== "model-only" &&
				callable.some((candidate) => candidate.name === tool.name)
			)
				descriptions[tool.name] = describeScriptCall(tool);
	const listed = only ? callable : callable.filter((tool) => loadout.getExposure(tool.name) !== "direct");
	const namespaces = new Map(
		listed.flatMap((tool) => {
			const namespace = loadout.getNamespace(tool.name);
			return namespace ? [[tool.name, namespace] as const] : [];
		}),
	);
	const guidelines = new Map(listed.map((tool) => [tool.name, loadout.getPromptGuidelines(tool.name)] as const));
	descriptions[CODEMODE_TOOL_NAME] = createCodemodeDescription(listed, {
		models: options.models,
		namespaces,
		guidelines,
		deferred: new Set(
			listed.filter((tool) => loadout.getExposure(tool.name) === "deferred").map((tool) => tool.name),
		),
		inlineBudget: options.getInlineBudget?.() ?? DEFAULT_CODEMODE_INLINE_BUDGET,
	});
	return {
		descriptions,
		hiddenDeclarations: only
			? callable.filter((tool) => loadout.getExposure(tool.name) === "direct").map((tool) => tool.name)
			: [],
	};
}
type CodemodeRenderersModule = typeof import("./renderer.js")["codemodeRenderers"];

const codemodeRenderers = memoizeAsync(
	(): Promise<CodemodeRenderersModule> => import("./renderer.js").then((mod) => mod.codemodeRenderers),
);

/** Load the rich codemode result renderer (syntax highlighter + nested ToolBlock group) on first use. */
export function loadCodemodeRenderers(): Promise<CodemodeRenderersModule> {
	return codemodeRenderers();
}

export function isCodemodeRendererLoadedForTest(): boolean {
	return codemodeRenderers.peek() !== undefined;
}

export function resetCodemodeRendererForTest(): void {
	codemodeRenderers.reset();
}

class LightweightCodemodeCall implements Component {
	private readonly code: string | null;
	private readonly theme: Theme;
	constructor(code: string | null, theme: Theme) {
		this.code = code;
		this.theme = theme;
	}
	invalidate(): void {}
	render(width: number): string[] {
		if (width < 1) return [];
		const code = this.code === null ? "[invalid arg]" : singleLineDisplayText(this.code.split("\n")[0]);
		const summary = `${code}${this.code?.includes("\n") ? "…" : ""}`;
		const name = this.theme.fg("toolTitle", this.theme.bold("codemode"));
		return [truncateToWidth(`${name}(${truncateToWidth(summary, Math.max(0, width - 10), "…")})`, width, "…")];
	}
}

export function createCodemodeToolDefinition(
	options: CodemodeToolOptions = {},
): ToolDefinition<typeof codemodeSchema, CodemodeToolDetails> {
	return {
		name: CODEMODE_TOOL_NAME,
		label: CODEMODE_TOOL_NAME,
		description: createCodemodeDescription([], options),
		parameters: codemodeSchema,
		exposure: "model-only",
		concurrency: "exclusive",
		// Selected with the ordinary built-in defaults; never activate independently of that selection.
		defaultActive: false,
		promptSnippet: "Run JavaScript that calls script-callable tools, filters results, or batches independent calls",
		promptGuidelines: [
			"Use `tools.subagent` for background launches and owned child control. For model-only actions (such as defining agents or asking users questions), call the separate top-level tool directly, not from a `codemode` script.",
			// The installation's path changes with where Atomic is installed, so it stays out of the tool definition.
			...(options.models ? [`The codemode \`models\` API guide is ${CODEMODE_DOCS_PATH}.`] : []),
		],
		prepareLoadout: (loadout) => prepareLoadout(loadout, options),
		constrainedSampling: { type: "grammar", variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
		execute: async (id, input, signal, update, ctx) => {
			const [{ executeCodemode }] = await Promise.all([
				import("./execute.js"),
				ctx?.hasUI ? loadCodemodeRenderers().catch(() => undefined) : Promise.resolve(undefined),
			]);
			return executeCodemode(id, input, signal, update, ctx, options);
		},
		renderCall(args, theme, context) {
			const loaded = codemodeRenderers.peek();
			if (loaded?.renderCall) return loaded.renderCall(args, theme, context);
			return new LightweightCodemodeCall(str(args?.code), theme);
		},
		renderResult(result, renderOptions, theme, context) {
			const loaded = codemodeRenderers.peek();
			if (loaded?.renderResult) {
				return loaded.renderResult(result, renderOptions, theme, context);
			}
			void loadCodemodeRenderers().catch(() => undefined);
			const text = result.content.find((block) => block.type === "text")?.text ?? "";
			return new Text(theme.fg(context.isError ? "error" : "toolOutput", text), 0, 0);
		},
	};
}
export function createCodemodeTool(
	tools: readonly AgentTool[] = [],
	options: CodemodeToolOptions = {},
): AgentTool<typeof codemodeSchema> {
	return {
		...wrapToolDefinition(createCodemodeToolDefinition(options)),
		description: createCodemodeDescription(tools, options),
	};
}
