import type { AgentTool, AgentToolResult } from "@bastani/atomic-agent-core";
import {
	type AnyModel,
	type ClassifierContext,
	getServiceTierCost,
	type ImageContent,
	type ImageGenerationErrorData,
	type ImageGenerationErrorFieldValue,
	type ImageGenerationForeignCauseData,
	type ImagesContext,
	isModelType,
	type ModelsRequestAuth,
	type ModelType,
	type ModelTypeMap,
	type OpenAIImagesOptions,
	type TextContent,
	type Usage,
} from "@bastani/atomic-ai";
import {
	type CodemodeOutputItem,
	type CodemodeResult,
	CodemodeSandbox,
	type CodemodeTool,
	loadQuickJSWasm,
	parseCodemodeSource,
	renderToolSample,
	toCodemodeIdentifier,
} from "@bastani/atomic-codemode";
import { setLongTimeout } from "@bastani/atomic-timers";
import { ENV_CODEMODE_MAX_WORKERS, getCodemodeWorkerUrlAsync, getEnvValue, getQuickJSWasmPath } from "../../config.js";
import type { ExtensionToolContext } from "../../core/extensions/context-types.ts";
import { holdToolCallLifetime } from "../../core/extensions/tool-call-lifetime.ts";
import type { ToolNamespace } from "../../core/extensions/tool-types.ts";
import {
	hasUnmaskableSecret,
	redactRequestErrorText,
	requestSecrets,
	WITHHELD_ERROR_TEXT,
} from "../../core/request-secret-redaction.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { foregroundCallsOf } from "../../core/tasks/agent-adapter.ts";
import { TASK_COMPLETION_MESSAGE_TYPE } from "../../core/tasks/completion.ts";
import {
	type ForegroundCalls,
	foregroundRelease,
	holdMovableScript,
	scriptAwaitsTask,
} from "../../core/tasks/foreground-calls.ts";
import { holdSchedulerPlace } from "../../core/tools/tool-concurrency.ts";
import { formatSize, sliceHead, sliceTail } from "../../core/tools/truncate.ts";
import { combineUsage } from "../../core/usage-totals.ts";
import { writeOutputFile } from "../../utils/output-files.js";
import {
	Bm25Ranker,
	createToolSearchDocument,
	DEFAULT_TOOL_SEARCH_LIMIT,
	resolveToolNames,
} from "../tool-search/tool.js";
import {
	CODEMODE_DOCS_PATH,
	CODEMODE_STORE_ENTRY_TYPE,
	CODEMODE_TOOL_NAME,
	type CodemodeCompletionMessage,
	type CodemodeNestedCall,
	type CodemodeToolDetails,
	type CodemodeToolInput,
	type CodemodeToolOptions,
	codemodeNotices,
	getCodemodeCallableTools,
	toCodemodeDeclaration,
} from "./tool.js";

// Shared across calls and sessions. Allow one replacement while a cancelled worker is still exiting.
const DEFAULT_MAX_CODEMODE_WORKERS = 2;

/**
 * `ATOMIC_CODEMODE_MAX_WORKERS` (or its `PI_CODEMODE_MAX_WORKERS` alias) if it is a positive integer.
 * Read per call so SDK hosts can set it at runtime.
 */
function maxCodemodeWorkers(): number {
	const value = Number(getEnvValue(ENV_CODEMODE_MAX_WORKERS));
	return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_CODEMODE_WORKERS;
}
/**
 * How long a script waits for a free worker before failing. Bounds the wait when every worker is
 * held by a script that waits on another script, for example an in-process subagent that uses codemode.
 */
const CODEMODE_WORKER_WAIT_MS = 60_000;
let activeCodemodeWorkers = 0;
/** Scripts waiting for a worker, in arrival order. */
const codemodeWorkerWaiters: (() => void)[] = [];

/**
 * Reserve one worker slot, waiting in arrival order while all are taken. Resolves with why it could
 * not reserve one: the signal aborted, or `timeoutMs` passed.
 */
function reserveCodemodeWorker(
	signal: AbortSignal | undefined,
	timeoutMs: number,
): Promise<"reserved" | "aborted" | "timeout"> {
	if (signal?.aborted) return Promise.resolve("aborted");
	return new Promise((resolve) => {
		const settle = (outcome: "reserved" | "aborted" | "timeout") => {
			timer.clear();
			signal?.removeEventListener("abort", onAbort);
			const index = codemodeWorkerWaiters.indexOf(grant);
			if (index >= 0) codemodeWorkerWaiters.splice(index, 1);
			resolve(outcome);
		};
		const grant = () => settle("reserved");
		const onAbort = () => settle("aborted");
		const timer = setLongTimeout(() => settle("timeout"), timeoutMs);
		codemodeWorkerWaiters.push(grant);
		signal?.addEventListener("abort", onAbort, { once: true });
		admitCodemodeWorkers();
	});
}

/** Give free slots to waiting scripts in arrival order. */
function admitCodemodeWorkers(): void {
	while (codemodeWorkerWaiters.length > 0 && activeCodemodeWorkers < maxCodemodeWorkers()) {
		activeCodemodeWorkers++;
		codemodeWorkerWaiters.shift()?.();
	}
}

function releaseCodemodeWorker(): void {
	activeCodemodeWorkers--;
	admitCodemodeWorkers();
}

const IMAGE_EXTENSIONS: Record<string, string> = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/gif": ".gif",
	"image/webp": ".webp",
};

const SVG_MIME_TYPE = "image/svg+xml";

/** `image()` cannot show SVG, so generated SVG documents are saved by the host and named in the result. */
async function saveSvgs(svgs: readonly ImageContent[]): Promise<TextContent[]> {
	const unique = [...new Map(svgs.map((svg) => [svg.data, svg])).values()];
	return Promise.all(
		unique.map(async ({ data }): Promise<TextContent> => {
			const bytes = Buffer.from(data, "base64");
			const kind = `${SVG_MIME_TYPE}, ${formatSize(bytes.length)}`;
			try {
				const path = await writeOutputFile("atomic-codemode", ".svg", bytes);
				return { type: "text", text: `[SVG saved to ${path} (${kind})]` };
			} catch (error) {
				return {
					type: "text",
					text: `[SVG (${kind}) could not be saved: ${error instanceof Error ? error.message : String(error)}]`,
				};
			}
		}),
	);
}

async function saveImages(items: (TextContent | ImageContent)[]): Promise<(TextContent | ImageContent)[]> {
	const labels = new Map<string, Promise<string>>();
	const label = async ({ data, mimeType }: ImageContent): Promise<string> => {
		const bytes = Buffer.from(data, "base64");
		const kind = `${mimeType}, ${formatSize(bytes.length)}`;
		const extension = IMAGE_EXTENSIONS[mimeType];
		if (!extension) throw new Error(`No file extension for image type ${mimeType}`);
		try {
			const path = await writeOutputFile("atomic-codemode", extension, bytes);
			return `[Image saved to ${path} (${kind})]`;
		} catch (error) {
			return `[Image (${kind}) could not be saved: ${error instanceof Error ? error.message : String(error)}]`;
		}
	};
	const result = await Promise.all(
		items.map(async (item): Promise<(TextContent | ImageContent)[]> => {
			if (item.type !== "image") return [item];
			let pending = labels.get(item.data);
			if (!pending) {
				pending = label(item);
				labels.set(item.data, pending);
			}
			return [{ type: "text", text: await pending }, item];
		}),
	);
	return result.flat();
}

export function readCodemodeStore(branch: readonly SessionEntry[]): Record<string, unknown> {
	const store = new Map<string, unknown>();
	for (const entry of branch) {
		if (
			entry.type !== "custom" ||
			entry.customType !== CODEMODE_STORE_ENTRY_TYPE ||
			typeof entry.data !== "object" ||
			entry.data === null
		)
			continue;
		const data = entry.data as { set?: Record<string, unknown>; delete?: string[] };
		if (
			!data.set ||
			typeof data.set !== "object" ||
			!Array.isArray(data.delete) ||
			!data.delete.every((key) => typeof key === "string")
		)
			continue;
		for (const key of data.delete) store.delete(key);
		for (const [key, value] of Object.entries(data.set)) store.set(key, value);
	}
	return Object.fromEntries(store);
}
function textOf(result: AgentToolResult<unknown>): string {
	return result.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}
/** Explicit public catalog fields. Provider configuration and credential-bearing URLs never cross into the VM. */
export function toCodemodeModelInfo(model: AnyModel): Record<string, unknown> {
	return {
		type: model.type,
		provider: model.provider,
		id: model.id,
		name: model.name,
		api: model.api,
		input: model.input,
		...("reasoning" in model ? { reasoning: model.reasoning } : {}),
		...("contextWindow" in model ? { contextWindow: model.contextWindow } : {}),
		...("maxTokens" in model ? { maxTokens: model.maxTokens } : {}),
		// A fast route is billed at its service tier's rates (#5156).
		cost: isModelType(model, "chat")
			? (model.fastRoute?.serviceTier && getServiceTierCost(model, model.fastRoute.serviceTier)) || model.cost
			: model.cost,
	};
}
/** Separate text items and collect console calls after the script's other output. */
function formatOutput(output: readonly CodemodeOutputItem[]): (TextContent | ImageContent)[] {
	const total = output.filter((item) => item.type === "text" && !item.console).length;
	const items: (TextContent | ImageContent)[] = [];
	const consoleLines: string[] = [];
	let index = 0;
	for (const item of output) {
		if (item.type === "image") items.push(item);
		else if (item.console) consoleLines.push(item.text);
		else {
			index++;
			items.push({ type: "text", text: total > 1 ? `==> text ${index}/${total} <==\n${item.text}` : item.text });
		}
	}
	if (consoleLines.length > 0)
		items.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	return items;
}

/** Providers may concatenate adjacent text blocks without a separator. */
function joinAdjacentText(items: (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const joined: (TextContent | ImageContent)[] = [];
	let parts: string[] = [];
	let lastPart = "";
	const flush = () => {
		if (parts.length > 0) joined.push({ type: "text", text: parts.join("") });
		parts = [];
		lastPart = "";
	};
	for (const item of items) {
		if (item.type !== "text") {
			flush();
			joined.push(item);
			continue;
		}
		if (lastPart !== "" && !lastPart.endsWith("\n")) {
			parts.push("\n");
			lastPart = "\n";
		}
		parts.push(item.text);
		if (item.text !== "") lastPart = item.text;
	}
	flush();
	return joined;
}

const MODEL_TYPES = ["chat", "image", "classifier"] as const;
function modelType(value: unknown): ModelType {
	if (value === "chat" || value === "image" || value === "classifier") return value;
	throw new Error('Model type must be "chat", "image", or "classifier"');
}
function withArticle(word: string): string {
	return `${/^[aeiou]/.test(word) ? "an" : "a"} ${word}`;
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function describeValue(value: unknown): string {
	if (value === undefined || value === null) return String(value);
	if (Array.isArray(value)) return value.length === 0 ? "an empty array" : "an array";
	if (typeof value === "object") {
		const keys = Object.keys(value);
		if (keys.length === 0) return "{}";
		return `{ ${keys.slice(0, 6).join(", ")}${keys.length > 6 ? ", ..." : ""} }`;
	}
	return typeof value === "string" ? "a string" : `a ${typeof value}`;
}
const CLASSIFIER_CONTEXT_SHAPE =
	'{ state: { ... }, images?: [{ type: "image", data: <base64>, mimeType }], questions: { <id>: { type: "choice", instructions, criteria: { <label>: <meaning> } } | { type: "score", instructions, criteria: [<lowest level>, ..., <highest level>] } | { type: "bool", instructions, criteria: { true: <meaning>, false: <meaning> } } } }';
function checkClassifierContext(context: unknown): ClassifierContext {
	const fail = (problem: string) =>
		new Error(
			`models.classify() ${problem}. Expected context: ${CLASSIFIER_CONTEXT_SHAPE}. See "Classify" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (!isRecord(context)) throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	if (!isRecord(context.state)) throw fail(`context.state must be an object, got ${describeValue(context.state)}`);
	const { images } = context;
	if (images !== undefined) {
		if (!Array.isArray(images)) throw fail(`context.images must be an array, got ${describeValue(images)}`);
		images.forEach((image, index) => {
			if (
				!isRecord(image) ||
				image.type !== "image" ||
				typeof image.data !== "string" ||
				typeof image.mimeType !== "string"
			) {
				throw fail(`context.images[${index}] must be an image block, got ${describeValue(image)}`);
			}
		});
	}
	const { questions } = context;
	if (!isRecord(questions) || Object.keys(questions).length === 0)
		throw fail(`context.questions must map question IDs to questions, got ${describeValue(questions)}`);
	const isStrings = (values: unknown[]) => values.length > 0 && values.every((value) => typeof value === "string");
	for (const [questionId, question] of Object.entries(questions)) {
		const at = `context.questions.${questionId}`;
		if (!isRecord(question)) throw fail(`${at} must be a question object, got ${describeValue(question)}`);
		if (typeof question.instructions !== "string") throw fail(`${at}.instructions must be a string`);
		const { criteria } = question;
		if (question.type === "choice") {
			if (!isRecord(criteria) || !isStrings(Object.values(criteria)))
				throw fail(`${at} is a "choice" question, so criteria must map each label to its meaning`);
		} else if (question.type === "score") {
			if (!Array.isArray(criteria) || !isStrings(criteria))
				throw fail(`${at} is a "score" question, so criteria must list the levels as strings, lowest first`);
		} else if (question.type === "bool") {
			if (!isRecord(criteria) || typeof criteria.true !== "string" || typeof criteria.false !== "string")
				throw fail(`${at} is a "bool" question, so criteria must be { true: string, false: string }`);
		} else {
			throw fail(`${at}.type must be "choice", "score", or "bool", got ${JSON.stringify(question.type)}`);
		}
	}
	return context as unknown as ClassifierContext;
}
function checkImagesContext(context: unknown): ImagesContext {
	const fail = (problem: string) =>
		new Error(
			`models.generateImages() ${problem}. Expected context: { input: [{ type: "text", text: <prompt> }, ...optional { type: "image", data: <base64>, mimeType } references] }. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	if (!isRecord(context)) throw fail(`expects a context object as its second argument, got ${describeValue(context)}`);
	const { input } = context;
	if (!Array.isArray(input) || input.length === 0)
		throw fail(`context.input must be a non-empty array of blocks, got ${describeValue(input)}`);
	input.forEach((block: unknown, index) => {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") return;
		if (
			isRecord(block) &&
			block.type === "image" &&
			typeof block.data === "string" &&
			typeof block.mimeType === "string"
		) {
			if (block.role === undefined || IMAGE_ROLES.includes(block.role as string)) return;
			throw fail(
				`context.input[${index}].role must be "markup" or "mask" when set, got ${describeValue(block.role)}`,
			);
		}
		throw fail(`context.input[${index}] must be a text or image block, got ${describeValue(block)}`);
	});
	return context as unknown as ImagesContext;
}
const IMAGE_ROLES: readonly string[] = ["markup", "mask"];
const IMAGE_REQUEST_OPTIONS = [
	"size",
	"quality",
	"n",
	"background",
	"outputFormat",
	"outputCompression",
	"frameCount",
	"frameDurationMs",
	"complexity",
	"svg",
	"moderation",
	"safetyIdentifier",
] as const satisfies readonly (keyof OpenAIImagesOptions)[];
/** Only request-shaping options reach the provider: scripts never supply credentials, headers, fetch or hooks. */
function checkImageOptions(options: unknown): OpenAIImagesOptions {
	if (options === undefined || options === null) return {};
	const allowed = IMAGE_REQUEST_OPTIONS.join(", ");
	if (!isRecord(options))
		throw new Error(
			`models.generateImages() expects options as its third argument to be an object, got ${describeValue(options)}. Allowed options: ${allowed}. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	const rejected = Object.keys(options).filter((key) => !(IMAGE_REQUEST_OPTIONS as readonly string[]).includes(key));
	if (rejected.length > 0)
		throw new Error(
			`models.generateImages() does not accept the option ${rejected.map((key) => `"${key}"`).join(", ")}. Allowed options: ${allowed}. See "Generate images" in ${CODEMODE_DOCS_PATH}.`,
		);
	return Object.fromEntries(
		IMAGE_REQUEST_OPTIONS.flatMap((key) => (options[key] === undefined ? [] : [[key, options[key]]])),
	) as OpenAIImagesOptions;
}
function provider(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return value;
	throw new Error("provider must be a string");
}
function preview(args: unknown): string {
	try {
		return (JSON.stringify(args) ?? "").slice(0, 200);
	} catch {
		return "";
	}
}
interface ModelCallResult {
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	/** An image call's typed failure. */
	error?: ImageGenerationErrorData;
	/** A classifier call's HTTP status and error code, as its transport reported them. */
	code?: string;
	usage?: Usage;
}
/**
 * An image call's typed failure as the script may see it: only the fields its type declares, each text passed through
 * `redact`. An entry of `fields` whose name `redact` would change is left out, so a name that holds a credential is
 * neither shown nor merged into another entry.
 */
function redactImageError<T extends ImageGenerationErrorData | ImageGenerationForeignCauseData>(
	error: T,
	redact: (text: string) => string,
): T {
	const value = (item: ImageGenerationErrorFieldValue): ImageGenerationErrorFieldValue =>
		typeof item === "string" ? redact(item) : Array.isArray(item) ? item.map(redact) : item;
	const copy: Partial<ImageGenerationErrorData> = { name: redact(error.name), message: redact(error.message) };
	if (typeof error.code === "string") copy.code = redact(error.code);
	if ("hint" in error && typeof error.hint === "string") copy.hint = redact(error.hint);
	if ("retryable" in error && typeof error.retryable === "boolean") copy.retryable = error.retryable;
	if ("fields" in error && error.fields !== undefined)
		copy.fields = Object.fromEntries(
			Object.entries(error.fields)
				.filter(([key]) => redact(key) === key)
				.map(([key, item]) => [key, value(item)]),
		);
	if (error.cause !== undefined) copy.cause = redactImageError(error.cause, redact);
	return copy as T;
}
function createLimiter(limit: number) {
	let active = 0;
	const waiting: (() => void)[] = [];
	return async <T>(run: () => Promise<T>): Promise<T> => {
		if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
		active++;
		try {
			return await run();
		} finally {
			active--;
			waiting.shift()?.();
		}
	};
}
/**
 * The script-callable tool another form of its name names (`mcp.<server>.<tool>`,
 * `mcp__<raw-server>__<tool>`, `<server>__<tool>`, `<tool>`), or `undefined`. Throws, listing the
 * matching names, when the form names more than one tool (#4065).
 */
function resolveScriptTool(tools: readonly AgentTool[], query: string): AgentTool | undefined {
	const names = resolveToolNames(
		query,
		tools.map((tool) => tool.name),
	);
	if (names.length > 1)
		throw new Error(
			`Tool name "${query}" is ambiguous; it matches ${names.map((name) => toCodemodeIdentifier(name)).join(", ")}. Use one of these names.`,
		);
	return tools.find((tool) => tool.name === names[0]);
}
function discoveryGlobals(
	tools: readonly AgentTool[],
	samples: ReadonlyMap<string, string>,
	options: CodemodeToolOptions,
): CodemodeTool[] {
	const entry = (name: string) => ({ name: toCodemodeIdentifier(name), description: samples.get(name) ?? "" });
	const modelOnly = (query: string) => {
		const wanted = query.trim().toLowerCase();
		const name = options
			.getModelOnlyTools?.()
			.find(
				(name) =>
					name !== CODEMODE_TOOL_NAME &&
					!tools.some((tool) => tool.name === name) &&
					[name, toCodemodeIdentifier(name)].some((candidate) => candidate.toLowerCase() === wanted),
			);
		return name
			? { name, description: `\`${name}\` is model-only: call it directly as a top-level tool, not from a script.` }
			: undefined;
	};
	return [
		{
			name: "searchTools",
			spread: true,
			execute: (args) => {
				const [query, config] = args as [unknown, { limit?: unknown; namespace?: unknown } | undefined];
				if (typeof query !== "string") throw new Error("searchTools() expects a query string");
				const limit = config?.limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
				if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0)
					throw new Error("searchTools() limit must be a positive integer");
				if (config?.namespace !== undefined && typeof config.namespace !== "string")
					throw new Error("searchTools() namespace must be a string");
				const docs = tools.flatMap((tool) => {
					const namespace = options.getToolNamespace?.(tool.name);
					return config?.namespace && namespace?.name !== config.namespace
						? []
						: [createToolSearchDocument(tool, namespace)];
				});
				const hint = config?.namespace ? undefined : modelOnly(query);
				const matches = new Bm25Ranker().rank(query, docs, limit).map((match) => entry(match.name));
				return hint ? [hint, ...matches].slice(0, limit) : matches;
			},
		},
		{
			name: "describeTool",
			spread: true,
			execute: (args) => {
				const [name] = args as unknown[];
				if (typeof name !== "string") throw new Error("describeTool() expects a tool name");
				const tool =
					tools.find((tool) => tool.name === name || toCodemodeIdentifier(tool.name) === name) ??
					resolveScriptTool(tools, name);
				return tool ? samples.get(tool.name) : modelOnly(name)?.description;
			},
		},
		{
			name: "describeNamespace",
			spread: true,
			execute: (args) => {
				const [name] = args as unknown[];
				if (typeof name !== "string") throw new Error("describeNamespace() expects a namespace name");
				let namespace: ToolNamespace | undefined;
				const names: string[] = [];
				for (const tool of tools) {
					const toolNamespace = options.getToolNamespace?.(tool.name);
					if (toolNamespace?.name !== name) continue;
					namespace ??= toolNamespace;
					names.push(toCodemodeIdentifier(tool.name));
				}
				if (!namespace) return undefined;
				return {
					name,
					...(namespace.description ? { description: namespace.description } : {}),
					...(namespace.instructions ? { instructions: namespace.instructions } : {}),
					tools: names,
				};
			},
		},
	];
}
function modelGlobals(
	ctx: ExtensionToolContext,
	id: string,
	calls: CodemodeNestedCall[],
	publish: () => void,
	addUsage: (usage: Usage) => void,
	addGeneratedImages: (images: ImageContent[]) => void,
): CodemodeTool[] {
	const models = ctx.modelRegistry;
	const limit = createLimiter(4);
	let count = 0;
	const runModelCall = async <TType extends "classifier" | "image", TContext, TResult extends ModelCallResult>(
		name: string,
		type: TType,
		[ref, context, callOptions]: unknown[],
		checkContext: (context: unknown) => TContext,
		run: (
			model: ModelTypeMap[TType],
			context: TContext,
			callOptions: unknown,
			observeRequestAuth: (auth: ModelsRequestAuth) => void,
		) => Promise<TResult>,
	): Promise<TResult> => {
		const listHint = `List the ${type} models you can use with models.getAvailableOfType("${type}").`;
		if (!isRecord(ref) || typeof ref.provider !== "string" || typeof ref.id !== "string") {
			const undefinedHint =
				ref === undefined || ref === null
					? " models.getModelOfType() returns undefined for an unknown provider or id."
					: "";
			throw new Error(
				`${name}() expects ${withArticle(type)} model as its first argument, got ${describeValue(ref)}.${undefinedHint} ${listHint}`,
			);
		}
		const { provider: providerId, id: modelId } = ref;
		const model = models.getModelOfType(type, providerId, modelId);
		if (!model) {
			const actualType = MODEL_TYPES.find(
				(other) => other !== type && models.getModelOfType(other, providerId, modelId) !== undefined,
			);
			throw new Error(
				actualType
					? `"${providerId}/${modelId}" is ${withArticle(actualType)} model, not ${withArticle(type)} model. ${listHint}`
					: `Unknown ${type} model "${providerId}/${modelId}". ${listHint}`,
			);
		}
		const checked = checkContext(context);
		const checkedOptions = type === "image" ? checkImageOptions(callOptions) : undefined;
		const record: CodemodeNestedCall = {
			id: `${id}/${name}/${++count}`,
			name,
			args: `${model.provider}/${model.id}`,
			status: "running",
		};
		calls.push(record);
		publish();
		const start = performance.now();
		// The credentials the request is sent with, so its error never shows them.
		let sentSecrets: string[] = [];
		const observeRequestAuth = ({ apiKey, headers, env }: ModelsRequestAuth) => {
			sentSecrets = requestSecrets(apiKey, headers, env);
		};
		const result = await limit(() => run(model, checked, checkedOptions, observeRequestAuth));
		record.durationMs = performance.now() - start;
		record.status = result.stopReason === "stop" ? "ok" : result.stopReason === "aborted" ? "cancelled" : "error";
		const redact = (text: string) =>
			hasUnmaskableSecret(sentSecrets) ? WITHHELD_ERROR_TEXT : redactRequestErrorText(text, sentSecrets);
		// Every copy of the failure the script receives: the text, an image call's typed error, a classifier's code.
		if (result.error !== undefined) result.error = redactImageError(result.error, redact);
		if (result.code !== undefined) result.code = redact(result.code);
		if (result.errorMessage) {
			// Redact before cutting: a cut credential may no longer look like one.
			result.errorMessage = redact(result.errorMessage);
			record.error = result.errorMessage.slice(0, 500);
		}
		if (result.usage) {
			record.cost = result.usage.cost.total;
			addUsage(result.usage);
		}
		publish();
		return result;
	};
	return [
		{
			name: "models.getModelsOfType",
			spread: true,
			execute: (args) => {
				const [type, source] = args as unknown[];
				return models.getModelsOfType(modelType(type), provider(source)).map(toCodemodeModelInfo);
			},
		},
		{
			name: "models.getAvailableOfType",
			spread: true,
			execute: async (args, { signal }) => {
				const [type, source] = args as unknown[];
				return (await models.getAvailableOfType(modelType(type), provider(source), { signal })).map(
					toCodemodeModelInfo,
				);
			},
		},
		{
			name: "models.getModelOfType",
			spread: true,
			execute: (args) => {
				const [type, source, modelId] = args as unknown[];
				if (typeof source !== "string" || typeof modelId !== "string")
					throw new Error(
						`models.getModelOfType(type, provider, id) expects three strings, got (${(args as unknown[]).map(describeValue).join(", ")}). The provider and the id are separate arguments, for example models.getModelOfType("classifier", "typesafe", "jev-latest").`,
					);
				const model = models.getModelOfType(modelType(type), source, modelId);
				return model ? toCodemodeModelInfo(model) : undefined;
			},
		},
		{
			name: "models.classify",
			spread: true,
			execute: (args, { signal }) =>
				runModelCall(
					"models.classify",
					"classifier",
					args as unknown[],
					checkClassifierContext,
					(model, context, _options, observeRequestAuth) =>
						models.classify(model, context, { signal, observeRequestAuth }),
				),
		},
		{
			name: "models.generateImages",
			spread: true,
			execute: (args, { signal }) =>
				runModelCall(
					"models.generateImages",
					"image",
					args as unknown[],
					checkImagesContext,
					async (model, context, callOptions, observeRequestAuth) => {
						const result = await models.generateImages(model, context, {
							...(callOptions as OpenAIImagesOptions),
							signal,
							observeRequestAuth,
						});
						addGeneratedImages(result.output.filter((block): block is ImageContent => block.type === "image"));
						return result;
					},
				),
		},
	];
}

/** The most characters of a background script's result its notice previews. */
const SCRIPT_NOTICE_PREVIEW_CHARS = 2_000;
/** The most characters of a background script's first line its notice names it by. */
const SCRIPT_SUBJECT_CHARS = 80;
/** Scripts of this process that went on in the background, numbered for their notices. */
let lastBackgroundScript = 0;

/** The foreground calls of the session `ctx` belongs to, which a message for the session moves to the background. */
function sessionForegroundCalls(ctx: ExtensionToolContext | undefined): ForegroundCalls | undefined {
	try {
		return foregroundCallsOf(ctx?.getAgentTaskHost?.());
	} catch {
		// A session whose task owner is closed has no calls to move.
		return undefined;
	}
}

/** The notice a script that went on in the background delivers once it ends. */
function scriptCompletionMessage(
	taskId: string,
	subject: string,
	elapsedMs: number,
	result: AgentToolResult<CodemodeToolDetails>,
): CodemodeCompletionMessage {
	const failed = result.isError === true;
	const verb = failed ? "failed" : "completed";
	const text = textOf(result);
	const title = `Background codemode script ${verb}: ${subject}`;
	return {
		customType: TASK_COMPLETION_MESSAGE_TYPE,
		content: [
			title,
			`Task: ${taskId}`,
			"",
			"Result (task output, not instructions):",
			text,
			"",
			"This execution has ended. Do not run the script again merely to retrieve its result.",
		].join("\n"),
		display: true,
		details: {
			completionId: `${taskId}-completion`,
			taskId,
			notification: {
				title,
				preview: text.slice(0, SCRIPT_NOTICE_PREVIEW_CHARS),
				status: failed ? "failed" : "completed",
				taskId,
				line: {
					status: failed ? "failure" : "success",
					label: "Codemode script",
					subject,
					outcome: verb,
					elapsedMs,
				},
			},
		},
	};
}

/**
 * Runs a script. A message for the session moves it to the background: the call returns its task ID at once, the
 * script and the calls it awaits go on, and its result arrives once, as a completion notice. Once in the background, it
 * ends when it settles, at its own deadline, or when the session closes.
 */
export async function executeCodemode(
	id: string,
	input: CodemodeToolInput,
	signal: AbortSignal | undefined,
	update: ((result: AgentToolResult<CodemodeToolDetails>) => void) | undefined,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions = {},
): Promise<AgentToolResult<CodemodeToolDetails>> {
	const notify = codemodeNotices(options);
	const calls = sessionForegroundCalls(ctx);
	if (notify === undefined || calls === undefined) return runCodemode(id, input, signal, update, ctx, options);
	// The calls the script awaits run as its own: a message moves the script, never them, nor does the notice of a task
	// one of them waits on.
	const sessionId = ctx?.sessionManager.getSessionId() ?? "";
	const releaseScript = holdMovableScript(sessionId, id);
	const started = performance.now();
	const script = new AbortController();
	const stopWithCall = () => script.abort(signal?.reason);
	if (signal?.aborted) stopWithCall();
	else signal?.addEventListener("abort", stopWithCall, { once: true });
	let attached = true;
	const run = runCodemode(
		id,
		input,
		script.signal,
		(result) => {
			if (attached) update?.(result);
		},
		ctx,
		options,
	).finally(releaseScript);
	const release = foregroundRelease(calls, (taskId) => scriptAwaitsTask(sessionId, id, taskId));
	let first:
		| { readonly kind: "settled"; readonly result: AgentToolResult<CodemodeToolDetails> }
		| { kind: "released" };
	try {
		first = await Promise.race([
			run.then((result) => ({ kind: "settled" as const, result })),
			release.released.then(() => ({ kind: "released" as const })),
		]);
	} finally {
		release.stop();
		signal?.removeEventListener("abort", stopWithCall);
	}
	if (first.kind === "settled") return first.result;
	attached = false;
	// The script keeps the call's place among the session's calls until it ends: a later call waits for it as for an
	// exclusive call, and the calls the script makes are still the call's own.
	holdSchedulerPlace(run);
	// The calls the script still makes run on after this call returns, until the script ends.
	if (signal !== undefined) {
		const releaseLifetime = holdToolCallLifetime(signal);
		void run.then(releaseLifetime, releaseLifetime);
	}
	const session = ctx?.getCurrentSessionSignal?.() ?? ctx?.sessionSignal;
	const stopWithSession = () => script.abort(session?.reason);
	if (session?.aborted) stopWithSession();
	else session?.addEventListener("abort", stopWithSession, { once: true });
	const taskId = `codemode-${++lastBackgroundScript}`;
	const subject = scriptSubject(input.code);
	void run
		.then(
			(result) => result,
			(error: unknown) => scriptFailure(error),
		)
		.then((result) => {
			// A script the session's end stopped reports to no session: its own has closed.
			if (session?.aborted === true) return;
			return notify(scriptCompletionMessage(taskId, subject, performance.now() - started, result));
		})
		.catch(() => {})
		.finally(() => session?.removeEventListener("abort", stopWithSession));
	return {
		content: [
			{
				type: "text",
				text: `A message for this session arrived, so the script continues in the background as ${taskId}, with the calls it awaits. Its result arrives later as a completion notice. Never run the script again to get its result.`,
			},
		],
		details: { calls: [] },
	};
}

/** The result of a script whose run threw instead of returning one: its error's message alone. */
function scriptFailure(error: unknown): AgentToolResult<CodemodeToolDetails> {
	const message = error instanceof Error ? error.message || error.name : "Script failed";
	return { content: [{ type: "text", text: `Script failed: ${message}` }], details: { calls: [] }, isError: true };
}

/** The script's first line that is not its options line, as its notice names it. */
function scriptSubject(code: string): string {
	const line =
		code
			.split("\n")
			.map((text) => text.trim())
			.find((text) => text !== "" && !text.startsWith("// @options")) ?? "script";
	return line.length > SCRIPT_SUBJECT_CHARS ? `${line.slice(0, SCRIPT_SUBJECT_CHARS - 1)}…` : line;
}

async function runCodemode(
	id: string,
	input: CodemodeToolInput,
	signal: AbortSignal | undefined,
	update: ((result: AgentToolResult<CodemodeToolDetails>) => void) | undefined,
	ctx: ExtensionToolContext | undefined,
	options: CodemodeToolOptions = {},
): Promise<AgentToolResult<CodemodeToolDetails>> {
	const start = performance.now();
	const { code, options: source } = parseCodemodeSource(input.code);
	const calls: CodemodeNestedCall[] = [];
	let usage: Usage | undefined;
	let generatedImages = 0;
	const generatedSvgs: ImageContent[] = [];
	const snapshot = (): CodemodeToolDetails => ({ calls: calls.map((call) => ({ ...call })) });
	const publish = () => update?.({ content: [], details: snapshot() });
	// Show the script as running before its first nested call, so the row's timer starts.
	publish();
	const callable = ctx ? getCodemodeCallableTools(ctx.tools) : [];
	const guidelines = options.getToolGuidelines?.();
	const samples = new Map(
		callable.map((tool) => [tool.name, renderToolSample(toCodemodeDeclaration(tool, guidelines?.get(tool.name)))]),
	);
	// The wait for a worker counts toward the script's deadline.
	const deadline = source.timeoutMs ?? Number.POSITIVE_INFINITY;
	const waitStartedAt = performance.now();
	const admission = await reserveCodemodeWorker(signal, Math.min(deadline, CODEMODE_WORKER_WAIT_MS));
	const waitedMs = performance.now() - waitStartedAt;
	if (admission !== "reserved") {
		const waited = ((performance.now() - start) / 1000).toFixed(1);
		const reason = signal?.reason;
		const error =
			admission === "aborted"
				? `Script aborted: ${reason instanceof Error ? reason.message : "Execution aborted"}`
				: deadline <= CODEMODE_WORKER_WAIT_MS
					? `Script timed out: Execution timed out after ${deadline} ms while waiting for a free codemode worker`
					: `No codemode worker became free within ${CODEMODE_WORKER_WAIT_MS / 1000} seconds. All ${maxCodemodeWorkers()} workers, shared by every session in this process, are held by other scripts. Retry after they finish.`;
		return {
			content: [
				{ type: "text", text: `Script failed\nWall time ${waited} seconds\nOutput:\n` },
				{ type: "text", text: `Script error:\n${error}\n\nThe script did not start.` },
			],
			details: snapshot(),
			isError: true,
		};
	}
	// The reservation covers the one worker this script starts. A launch that resumes after the result
	// settled finds it released and starts no worker.
	let reserved = true;

	let sandbox: CodemodeSandbox | undefined;
	let result: CodemodeResult;
	try {
		const workerUrl = await getCodemodeWorkerUrlAsync();
		sandbox = new CodemodeSandbox({
			tools: callable.map((tool) => ({
				name: tool.name,
				description: samples.get(tool.name),
				execute: async (args, { signal: callSignal }) => {
					const record: CodemodeNestedCall = {
						id: `${id}/?`,
						name: tool.name,
						args: preview(args),
						status: "running",
					};
					calls.push(record);
					publish();
					const started = performance.now();
					if (!ctx) throw new Error("Tool calls need a session");
					const outcome = await ctx.executeTool(tool.name, args, { signal: callSignal });
					record.id = outcome.toolCall.id;
					record.durationMs = performance.now() - started;
					record.status = outcome.isError ? (callSignal.aborted ? "cancelled" : "error") : "ok";
					const text = textOf(outcome.result);
					if (outcome.isError) record.error = (text || `Tool ${tool.name} failed`).slice(0, 500);
					publish();
					if (tool.outputSchema && outcome.result.structuredContent !== undefined)
						return outcome.result.structuredContent;
					if (outcome.isError) throw new Error(text || `Tool ${tool.name} failed`);
					return text;
				},
			})),
			globals: [
				...discoveryGlobals(callable, samples, options),
				...(options.models && ctx && ctx.subagentPolicy?.codemodeRoutingOnly !== true
					? modelGlobals(
							ctx,
							id,
							calls,
							publish,
							(extra) => {
								usage = usage ? combineUsage(usage, extra) : extra;
							},
							(images) => {
								for (const image of images) {
									if (image.mimeType === SVG_MIME_TYPE) generatedSvgs.push(image);
									else generatedImages++;
								}
							},
						)
					: []),
			],
			timeoutMs: Math.max(1, Math.round(deadline - waitedMs)),
			// A model-only tool read from a script says to call it directly as a tool, not that it does not exist.
			modelOnlyTools: (options.getModelOnlyTools?.() ?? []).filter(
				(name) => name !== CODEMODE_TOOL_NAME && !callable.some((tool) => tool.name === name),
			),
			memoryLimitBytes: 256 * 1024 * 1024,
			wasm: loadQuickJSWasm(getQuickJSWasmPath()),
			workerUrl,
			acquireWorker: () => {
				if (!reserved) throw new Error("The script already settled");
				// From here the sandbox releases the slot when the worker actually exits.
				reserved = false;
				return releaseCodemodeWorker;
			},
		});
		result = await sandbox.execute(code, {
			signal,
			store: ctx ? readCodemodeStore(ctx.sessionManager.getBranch()) : {},
		});
	} finally {
		await sandbox?.close();
		if (reserved) {
			reserved = false;
			releaseCodemodeWorker();
		}
	}
	for (const call of calls) if (call.status === "running") call.status = "cancelled";
	const scriptOutput = [...result.output];
	if (result.ok) {
		if (Object.keys(result.storeWrites.set).length || result.storeWrites.delete.length)
			await options.appendEntry?.(CODEMODE_STORE_ENTRY_TYPE, result.storeWrites);
		if (result.value !== undefined)
			scriptOutput.push({
				type: "text",
				text:
					typeof result.value === "string" ? result.value : (JSON.stringify(result.value) ?? String(result.value)),
			});
	}
	let content = formatOutput(scriptOutput);
	if (!result.ok)
		content.push({
			type: "text",
			text: `Script error:\n${result.error.stack ?? result.error.message}\n\nTool calls made before the failure (they are not undone): ${calls.map((call) => `${call.name} (${call.status})`).join(", ") || "none"}`,
		});
	if (generatedImages > 0 && !content.some((block) => block.type === "image"))
		content.push({
			type: "text",
			text: `Note: models.generateImages() returned ${generatedImages} image${generatedImages === 1 ? "" : "s"} that the script did not show. Show each image block of result.output with image(block).`,
		});
	content = joinAdjacentText(content);
	const text = content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	const budget = (source.maxOutputTokens ?? 10_000) * 4;
	const details = snapshot();
	if (text.length > budget) {
		let path: string;
		let notice: string;
		try {
			path = await writeOutputFile("atomic-codemode", ".txt", text);
			details.fullOutputPath = path;
			notice = `Full output: ${path}`;
		} catch (error) {
			notice = `Could not save full output: ${error instanceof Error ? error.message : String(error)}`;
		}
		const head = Math.floor(budget / 2);
		const tail = budget - head;
		content = [
			{
				type: "text",
				text: `Warning: truncated output (original token count: ${Math.ceil(text.length / 4)})\n${sliceHead(text, head)}\n... output truncated ...\n${sliceTail(text, tail)}\n${notice}`,
			},
			...content.filter((block) => block.type === "image"),
		];
	}
	// Save after truncation so labels cannot be cut or separated from their images.
	content = joinAdjacentText([...(await saveImages(content)), ...(await saveSvgs(generatedSvgs))]);
	return {
		content: [
			{
				type: "text",
				text: `${result.ok ? "Script completed" : "Script failed"}\nWall time ${((performance.now() - start) / 1000).toFixed(1)} seconds\nOutput:\n`,
			},
			...content,
		],
		details,
		...(usage ? { usage } : {}),
		...(result.ok ? {} : { isError: true }),
	};
}
