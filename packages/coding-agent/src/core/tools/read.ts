import { basename, dirname, isAbsolute, relative, resolve as resolvePath, sep } from "node:path";
import type { AgentTool, AgentToolResult } from "@bastani/atomic-agent-core";
import type { ImageContent, ModelImageResizeOptions, TextContent } from "@bastani/atomic-ai/compat";
import { type Static, Type } from "@bastani/atomic-ai/utils/typebox/index";
import { Text } from "@bastani/atomic-tui";
import { constants } from "fs";
import { access as fsAccess, readFile as fsReadFile, stat as fsStat } from "fs/promises";
import { getReadmePath } from "../../config.js";
import { parenthesizedKeyHint } from "../../modes/interactive/components/keybinding-hints.js";
import { getLanguageFromPath, highlightCode, type Theme } from "../../modes/interactive/theme/theme.js";
import { processImage } from "../../utils/image-process.ts";
import { detectSupportedImageMimeTypeFromFile } from "../../utils/mime.ts";
import { formatPathRelativeToCwdOrAbsolute, resolvePath as resolveUserPath } from "../../utils/paths.ts";
import type {
	ExtensionContext,
	ToolDefinition,
	ToolRenderContext,
	ToolRenderResultOptions,
} from "../extensions/types.ts";
import type { WaitPolicy } from "../tasks/contracts.js";
import { withBuiltinToolBlockRenderers } from "./builtin-renderers.js";
import { parseConflictBytes, registerConflictBlocks } from "./conflict-registry.ts";
import {
	buildDirectoryTree,
	buildDirectoryTreeFromOperations,
	type DirectoryTreeEntry,
	type DirectoryTreeResult,
} from "./directory-tree.ts";
import { FileToolAbortedError } from "./file-tool-errors.ts";
import {
	HISTORY_TASK_GUIDELINE,
	HistoryTaskRegistry,
	type HistoryWaitInput,
	historyWaitActionProperties,
	namesHistoryUrl,
	prepareHistoryAwareInput,
	waitForHistoryTask,
} from "./history-tasks.ts";
import { isNotebookPath, readEditableNotebookText } from "./notebook.ts";
import { resolveReadPathAsync, resolveToCwdAsync, resolveToCwdIfUnambiguous } from "./path-utils.ts";
import { applyReadLineSelection, extractDocumentMarkdown, isDocumentPath } from "./read-document-extract.ts";
import {
	type ReadLinePlan,
	readLocalFileChunks,
	type SelectedReadLines,
	selectReadLinesFromChunks,
	selectReadLinesFromList,
} from "./read-line-stream.ts";
import {
	formatSelectedLines,
	isReadResourceSelector,
	type ReadLineSelector,
	selectExactReadRanges,
	selectReadRanges,
	splitReadLineSelector,
} from "./read-selectors.ts";
import { isReadableUrlPath } from "./readable-url-path.ts";
import { getTextOutput, invalidArgText, replaceTabs, shortenPath, str } from "./render-utils.ts";
import {
	type InternalResourceContext,
	isInternalUrl,
	isUrlLike,
	parseArchiveSelector,
	readArchiveSelector,
	readInternalSelected,
	readInternalSelector,
	readSqliteSelector,
	resolveArchiveSelector,
	resolveInternalPath,
	resolveInternalSelector,
	sqliteSelectorForPath,
} from "./resource-selectors.ts";
import { parseSkillUri } from "./skill-protocol.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";
import { isPlainObject, observationWaitSchema, showsAsWait } from "./wait-args.js";

const readBaseSchema = Type.Object(
	{
		path: Type.String({
			description:
				'File, directory, archive member, SQLite selector, internal resource (skill://, local://, artifact://, conflict://, history://), image, document, or URL to read. Append selectors such as :raw, :conflicts, :N, :A-B, :A+C, or :A-B,C-D to scope output. Required for every read; leave it out only to wait for a background history read (action "wait").',
		}),
		wait: Type.Optional(
			Type.Unsafe<WaitPolicy>({
				...observationWaitSchema,
				description: `For history:// calls. ${observationWaitSchema.description}`,
			}),
		),
	},
	{ additionalProperties: false },
);
type ReadCallInput = Static<typeof readBaseSchema> & { action?: never; id?: never; budgetMs?: never };
type ReadWaitInput = HistoryWaitInput & Partial<Record<keyof Static<typeof readBaseSchema>, never>>;
const readSchema = Type.Unsafe<ReadCallInput | ReadWaitInput>({
	...readBaseSchema,
	properties: { ...readBaseSchema.properties, ...historyWaitActionProperties },
	required: [],
});
const readOptionalCallKeys = Object.keys(readBaseSchema.properties).filter((key) => key !== "path");
const prepareReadInput = (args: unknown): ReadToolInput =>
	prepareHistoryAwareInput<ReadToolInput>(args, "read", "path", readOptionalCallKeys);
export const readToolSystemPromptContribution = Object.freeze({
	snippet: "Read a path selector.",
	guidelines: Object.freeze([
		"Use read to inspect file and resource contents; use path selectors for line ranges, raw output, and conflict views.",
		HISTORY_TASK_GUIDELINE,
	] as const),
} as const);
export type ReadToolInput = Static<typeof readSchema>;

/** A history task's receipt or wait result, with the structured output every read result carries. */
function asReadResult(result: AgentToolResult<unknown>): AgentToolResult<ReadToolDetails | undefined> {
	return {
		...(result as AgentToolResult<ReadToolDetails | undefined>),
		structuredContent: result.structuredContent ?? toReadOutput(result.content),
	};
}

const readOutputSchema = Type.Union([
	Type.String(),
	Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String(), note: Type.String() }),
]);
export type ReadToolOutput = Static<typeof readOutputSchema>;
const READ_TOOL_MAX_RESULT_CHARS = 50_000;
export interface OversizedReadDetails {
	blocked: true;
	path: string;
	chars: number;
	maxChars: number;
	startLine: number;
	requestedLimit?: number;
	totalFileLines: number;
	firstLineBytes: number;
	byteGuidance: boolean;
}
export interface ReadToolDetails {
	isDirectory?: boolean;
	resolvedPath?: string;
	truncation?: TruncationResult;
	oversizedRead?: OversizedReadDetails;
	imageUnsupportedByModel?: string;
	meta?: {
		source?: string;
		sourcePath?: string;
		artifactId?: string;
		truncation?: TruncationResult;
		limits?: Record<string, number>;
	};
}
interface CompactReadClassification {
	kind: "docs" | "resource" | "skill";
	label: string;
}
const COMPACT_RESOURCE_FILE_NAMES = new Set(["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]);
export interface ReadOperations {
	readFile: (absolutePath: string) => Promise<Buffer>;
	access: (absolutePath: string) => Promise<void>;
	stat?: (absolutePath: string) => Promise<{ isFile: boolean; isDirectory: boolean } | undefined>;
	listDir?: (absolutePath: string) => Promise<DirectoryTreeEntry[] | undefined>;
	detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
	/**
	 * Stream file contents in chunks. When present, text files are read through it and only the lines a read shows
	 * are kept in memory; otherwise `readFile` loads the whole file. Stop reading when the signal aborts; `read` also
	 * stops consuming the stream then.
	 */
	createReadStream?: (absolutePath: string, options: { signal?: AbortSignal }) => AsyncIterable<Uint8Array>;
}
const defaultReadOperations: ReadOperations = {
	readFile: (path) => fsReadFile(path),
	createReadStream: readLocalFileChunks,
	access: (path) => fsAccess(path, constants.R_OK),
	detectImageMimeType: detectSupportedImageMimeTypeFromFile,
};
async function localStat(absolutePath: string): Promise<{ isFile: boolean; isDirectory: boolean }> {
	const found = await fsStat(absolutePath);
	return { isFile: found.isFile(), isDirectory: found.isDirectory() };
}
async function* readWholeFile(ops: ReadOperations, absolutePath: string): AsyncGenerator<Uint8Array> {
	yield await ops.readFile(absolutePath);
}
export interface ReadToolOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
	/** Fallback resize profile when the execution context has no model metadata. */
	resizeOptions?: ModelImageResizeOptions;
	operations?: ReadOperations;
	/** The session's background history tasks, resolved per call; without them a history:// read runs inline. */
	historyTasks?: () => HistoryTaskRegistry | undefined;
}
type ReadRenderArgs = { path?: string; action?: string; id?: string };
function formatReadLineRange(_args: ReadRenderArgs | undefined, _theme: Theme): string {
	return "";
}
function formatReadCall(args: ReadRenderArgs | undefined, theme: Theme): string {
	if (showsAsWait(args, "path", HistoryTaskRegistry.isTaskId)) {
		return `${theme.fg("toolTitle", theme.bold("read wait"))} ${theme.fg("accent", str(args?.id) || "...")}`;
	}
	const rawPath = str(args?.path);
	const path = rawPath !== null ? shortenPath(rawPath) : null;
	const invalidArg = invalidArgText(theme);
	const pathDisplay = path === null ? invalidArg : path ? theme.fg("accent", path) : theme.fg("toolOutput", "...");
	return `${theme.fg("toolTitle", theme.bold("read"))} ${pathDisplay}${formatReadLineRange(args, theme)}`;
}
function trimTrailingEmptyLines(lines: string[]): string[] {
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") end--;
	return lines.slice(0, end);
}
function toReadOutput(content: (TextContent | ImageContent)[]): ReadToolOutput {
	const text = content.find((block) => block.type === "text")?.text ?? "";
	const image = content.find((block) => block.type === "image");
	return image ? { type: "image", data: image.data, mimeType: image.mimeType, note: text } : text;
}
function toPosixPath(filePath: string): string {
	return filePath.split(sep).join("/");
}
function formatCount(count: number): string {
	return count.toLocaleString("en-US");
}
function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}
function buildOversizedReadMessage(details: OversizedReadDetails): string {
	const pathForExample = JSON.stringify(details.path);
	const rangePathForExample = JSON.stringify(`${details.path}:${details.startLine}+200`);
	const shellPathForExample = shellQuote(details.path);
	const requestedLimitLine =
		details.requestedLimit !== undefined ? [`Requested line limit: ${formatCount(details.requestedLimit)}`] : [];
	if (details.byteGuidance) {
		return [
			`File read blocked: requested selected range is too large (${formatCount(details.chars)} chars; threshold: ${formatCount(details.maxChars)} chars).`,
			`Path: ${details.path}`,
			...requestedLimitLine,
			"",
			"The selected content starts with a single oversized line, so line pagination is not useful. Read byte slices instead. Examples:",
			`- Inspect the start of line ${details.startLine}: sed -n '${details.startLine}p' ${shellPathForExample} | head -c ${DEFAULT_MAX_BYTES}`,
			`- Inspect a later byte window: sed -n '${details.startLine}p' ${shellPathForExample} | tail -c +${DEFAULT_MAX_BYTES + 1} | head -c ${DEFAULT_MAX_BYTES}`,
			`- Search for relevant text first: search({ "pattern": "functionName", "paths": ${pathForExample} })`,
		].join("\n");
	}
	const targetedSnippetOffset = Math.max(details.startLine, 120);
	const snippetPathForExample = JSON.stringify(`${details.path}:${targetedSnippetOffset}+80`);
	return [
		`File read blocked: requested selected range is too large (${formatCount(details.chars)} chars; threshold: ${formatCount(details.maxChars)} chars).`,
		`Path: ${details.path}`,
		...requestedLimitLine,
		"",
		"Read only the needed context incrementally. Examples:",
		`- Search for relevant symbols first: search({ "pattern": "functionName", "paths": ${pathForExample} })`,
		`- Read a smaller line range: read({ "path": ${rangePathForExample} })`,
		`- Read a targeted snippet around a match: read({ "path": ${snippetPathForExample} })`,
	].join("\n");
}
function readSourceMeta(source: string): ReadToolDetails {
	return { meta: { source, sourcePath: source } };
}
function oversizedReadResult(details: OversizedReadDetails): { content: TextContent[]; details: ReadToolDetails } {
	return {
		content: [{ type: "text", text: buildOversizedReadMessage(details) }],
		details: {
			oversizedRead: details,
			meta: { source: details.path, sourcePath: details.path, limits: { maxChars: details.maxChars } },
		},
	};
}
function getPiDocsClassification(absolutePath: string): CompactReadClassification | undefined {
	const packageRoot = dirname(getReadmePath());
	const relativePath = relative(resolvePath(packageRoot), resolvePath(absolutePath));
	if (
		relativePath === "" ||
		relativePath === ".." ||
		relativePath.startsWith(`..${sep}`) ||
		isAbsolute(relativePath)
	) {
		return undefined;
	}
	const label = toPosixPath(relativePath);
	if (label === "README.md" || label.startsWith("docs/") || label.startsWith("examples/")) {
		return { kind: "docs", label };
	}
	return undefined;
}
export interface ReadRenderState {
	resolving?: string;
	resolved?: { readonly key: string; readonly path: string };
}
function resolveRenderedReadPath(rawPath: string, cwd: string, context: ToolRenderContext<ReadRenderState>): string {
	const unambiguous = resolveToCwdIfUnambiguous(rawPath, cwd);
	if (unambiguous !== undefined) return unambiguous;
	const state = context.state;
	const key = `${cwd}\0${rawPath}`;
	if (state.resolved?.key === key) return state.resolved.path;
	if (state.resolving !== key) {
		state.resolving = key;
		void resolveToCwdAsync(rawPath, cwd).then(
			(path) => {
				if (state.resolving !== key) return;
				state.resolved = { key, path };
				context.invalidate();
			},
			() => {},
		);
	}
	return resolveUserPath(rawPath, cwd, { normalizeUnicodeSpaces: true, stripAtPrefix: true });
}
function getCompactReadClassification(
	args: ReadRenderArgs | undefined,
	context: ToolRenderContext<ReadRenderState>,
): CompactReadClassification | undefined {
	const cwd = context.cwd;
	const rawPath = str(args?.path);
	if (!rawPath) return undefined;
	const absolutePath = resolveRenderedReadPath(rawPath, cwd, context);
	const fileName = basename(absolutePath);
	if (fileName === "SKILL.md") {
		return { kind: "skill", label: basename(dirname(absolutePath)) || fileName };
	}
	const docsClassification = getPiDocsClassification(absolutePath);
	if (docsClassification) return docsClassification;
	if (COMPACT_RESOURCE_FILE_NAMES.has(fileName)) {
		return { kind: "resource", label: formatPathRelativeToCwdOrAbsolute(absolutePath, cwd) };
	}
	return undefined;
}
function formatCompactReadCall(
	classification: CompactReadClassification,
	args: ReadRenderArgs | undefined,
	theme: Theme,
): string {
	const hint = parenthesizedKeyHint("app.tools.expand", "Expand");
	const expandHint = hint ? ` ${hint}` : "";
	if (classification.kind === "skill") {
		return (
			theme.fg("customMessageLabel", `\x1b[1m[skill]\x1b[22m `) +
			theme.fg("customMessageText", classification.label) +
			formatReadLineRange(args, theme) +
			expandHint
		);
	}
	return (
		theme.fg("toolTitle", theme.bold(`read ${classification.kind}`)) +
		" " +
		theme.fg("accent", classification.label) +
		formatReadLineRange(args, theme) +
		expandHint
	);
}
function formatReadResult(
	args: ReadRenderArgs | undefined,
	result: { content: (TextContent | ImageContent)[]; details?: ReadToolDetails },
	options: ToolRenderResultOptions,
	theme: Theme,
	showImages: boolean,
	_cwd: string,
	isError: boolean,
): string {
	const unsupportedBy = result.details?.imageUnsupportedByModel;
	const imageWarning = unsupportedBy
		? `\n${theme.fg("warning", `[${unsupportedBy} does not support images; it saw a placeholder instead]`)}`
		: "";
	const oversizedRead = result.details?.oversizedRead;
	const oversizedReadBlocked = oversizedRead?.blocked === true;
	if (!options.expanded && !isError && !oversizedReadBlocked) {
		return imageWarning;
	}
	const rawPath = str(args?.path);
	const output = oversizedRead ? buildOversizedReadMessage(oversizedRead) : getTextOutput(result, showImages);
	const lang = !isError && rawPath && !oversizedReadBlocked ? getLanguageFromPath(rawPath) : undefined;
	const renderedLines = lang ? highlightCode(replaceTabs(output), lang) : output.split("\n");
	const lines = trimTrailingEmptyLines(renderedLines);
	const maxLines = options.expanded ? lines.length : 10;
	const displayLines = lines.slice(0, maxLines);
	const remaining = lines.length - maxLines;
	let text = `\n${displayLines.map((line) => (lang ? replaceTabs(line) : theme.fg("toolOutput", replaceTabs(line)))).join("\n")}`;
	if (remaining > 0) {
		text +=
			theme.fg("muted", "\n... ") + parenthesizedKeyHint("app.tools.expand", "Expand", `${remaining} more lines`);
	}
	const truncation = result.details?.truncation;
	if (truncation?.truncated) {
		if (truncation.firstLineExceedsLimit) {
			text += `\n${theme.fg("warning", `[First line exceeds ${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit]`)}`;
		} else if (truncation.truncatedBy === "lines") {
			text += `\n${theme.fg("warning", `[Truncated: showing ${truncation.outputLines} of ${truncation.totalLines} lines (${truncation.maxLines ?? DEFAULT_MAX_LINES} line limit)]`)}`;
		} else {
			text += `\n${theme.fg("warning", `[Truncated: ${truncation.outputLines} lines shown (${formatSize(truncation.maxBytes ?? DEFAULT_MAX_BYTES)} limit)]`)}`;
		}
	}
	return text + imageWarning;
}
async function archiveSelectorMemberExists(pathValue: string, cwd: string): Promise<boolean> {
	const archive = parseArchiveSelector(pathValue);
	if (!archive?.memberPath) return false;
	try {
		await readArchiveSelector(await resolveArchiveSelector(archive, cwd));
		return true;
	} catch {
		return false;
	}
}
/**
 * Whether `pathValue` names an existing file or directory as written. Such a path is read by its full name, so
 * `notes:0` or `build:12` reads that file rather than parsing `:0` or `:12` as a line selector. Custom operations
 * without `stat` cannot tell an existing path from one they would serve anyway, so they keep selector parsing.
 */
async function isExistingLiteralPath(pathValue: string, cwd: string, ops: ReadOperations): Promise<boolean> {
	const stat = ops.stat ?? (ops === defaultReadOperations ? localStat : undefined);
	if (!stat || isUrlLike(pathValue)) return false;
	const absolute = await resolveReadPathAsync(pathValue, cwd);
	const found = await stat(absolute).catch(() => undefined);
	return found?.isFile === true || found?.isDirectory === true;
}
/**
 * The line selector of `pathValue`, or `whole` when line parsing refuses it: a SQLite row id such as `2024-01-05`,
 * `3-1` or `1.5`, or a file name read in full, is not a line range.
 */
function splitSelectorOr(pathValue: string, whole: string): ReadLineSelector {
	try {
		return splitReadLineSelector(pathValue);
	} catch {
		return { path: whole };
	}
}
/** A whole read of `skill://<name>` names the skill's directory first, so the skill's relative references resolve. */
function withSkillBaseDirectory<T extends AgentToolResult<ReadToolDetails | undefined>>(url: string, result: T): T {
	const skill = parseSkillUri(url);
	const first = result.content[0];
	if (!skill || skill.subpath || first?.type !== "text") return result;
	const header = `Base directory for this skill: ${url.replace(/\/+$/, "")}/`;
	return { ...result, content: [{ ...first, text: `${header}\n\n${first.text}` }, ...result.content.slice(1)] };
}
function appendReadSelectors(pathValue: string, selector: ReadLineSelector): string {
	const range =
		selector.ranges
			?.map((item) => (item.end === undefined ? `${item.start}` : `${item.start}-${item.end}`))
			.join(",") ?? (selector.offset ? `${selector.offset}` : "");
	return `${pathValue}${range ? `:${range}` : ""}${selector.conflicts ? ":conflicts" : ""}${selector.raw ? ":raw" : ""}`;
}
export function createReadToolDefinition(
	cwd: string,
	options?: ReadToolOptions,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	const fallbackResizeOptions = options?.resizeOptions;
	const ops = options?.operations ?? defaultReadOperations;
	const readPath = async (
		toolCallId: string,
		path: string,
		signal: AbortSignal | undefined,
		ctx: ExtensionContext | undefined,
	): Promise<AgentToolResult<ReadToolDetails | undefined>> => {
		const resourceCtx = ctx as InternalResourceContext | undefined;
		const executionCwd = ctx?.cwd || cwd;
		const markerless = path.replace(/:raw(?=(:|$))/g, "").replace(/:conflicts(?=(:|$))/g, ""),
			sqliteOriginal = await sqliteSelectorForPath(markerless, executionCwd),
			sqliteDirect = await sqliteSelectorForPath(path, executionCwd),
			literalPath = await isExistingLiteralPath(path, executionCwd, ops),
			splitSelector =
				literalPath || sqliteOriginal?.rowId ? splitSelectorOr(path, markerless) : splitReadLineSelector(path);
		const wholePath = literalPath || (await archiveSelectorMemberExists(path, executionCwd));
		const selector = wholePath
			? { path }
			: sqliteDirect && (sqliteDirect.table === "raw" || sqliteDirect.table === "conflicts")
				? { path }
				: sqliteOriginal?.rowId && splitSelector.path !== markerless
					? { path: markerless, raw: splitSelector.raw, conflicts: splitSelector.conflicts }
					: sqliteOriginal && splitSelector.path === markerless && markerless !== path
						? { path: markerless, raw: splitSelector.raw, conflicts: splitSelector.conflicts }
						: splitSelector.path === path && sqliteDirect
							? { path }
							: splitSelector;
		const effectivePath = selector.path;
		const effectiveOffset = selector.offset;
		const effectiveLimit = selector.limit;
		const effectiveRanges = selector.ranges;
		const rawOutput = selector.raw;
		const conflictsOnly = selector.conflicts;
		return new Promise<{ content: (TextContent | ImageContent)[]; details: ReadToolDetails | undefined }>(
			(resolve, reject) => {
				if (signal?.aborted) {
					reject(new FileToolAbortedError(signal.reason));
					return;
				}
				let aborted = false;
				const onAbort = () => {
					aborted = true;
					reject(new FileToolAbortedError(signal?.reason));
				};
				signal?.addEventListener("abort", onAbort, { once: true });
				(async () => {
					try {
						const archive = parseArchiveSelector(effectivePath);
						const sqlite = await sqliteSelectorForPath(effectivePath, executionCwd);
						if (isReadableUrlPath(effectivePath)) {
							const { readUrlBranch } = await import("./read-url.js");
							resolve(
								await readUrlBranch({
									effectivePath,
									rawOutput: rawOutput === true,
									effectiveRanges,
									effectiveOffset,
									effectiveLimit,
									cwd: executionCwd,
									ctx,
									signal,
									maxChars: READ_TOOL_MAX_RESULT_CHARS,
									maxBytes: DEFAULT_MAX_BYTES,
									oversized: oversizedReadResult,
									sourceMeta: readSourceMeta,
								}),
							);
							return;
						}
						if (sqlite) {
							const textContent = await readSqliteSelector(sqlite),
								selection = applyReadLineSelection(
									textContent.split("\n"),
									effectiveRanges,
									effectiveOffset,
									effectiveLimit,
									rawOutput,
								),
								selectedText = selection.lines.join("\n");
							if ((effectiveRanges || effectiveOffset) && selection.lines.length === 0) {
								const requested = effectiveRanges?.[0]?.start ?? effectiveOffset ?? 1;
								resolve({
									content: [
										{
											type: "text",
											text: `Requested line ${requested} is beyond end of resource (${textContent.split("\n").length} lines total).`,
										},
									],
									details: undefined,
								});
								return;
							}
							if (
								selectedText.length > READ_TOOL_MAX_RESULT_CHARS ||
								Buffer.byteLength(selectedText, "utf8") > DEFAULT_MAX_BYTES
							) {
								resolve(
									oversizedReadResult({
										blocked: true,
										path: effectivePath,
										chars: selectedText.length,
										maxChars: READ_TOOL_MAX_RESULT_CHARS,
										startLine: selection.firstLine,
										totalFileLines: textContent.split("\n").length,
										firstLineBytes: Buffer.byteLength(selection.lines[0] ?? "", "utf8"),
										byteGuidance: false,
									}),
								);
								return;
							}
							resolve({
								content: [{ type: "text", text: selectedText }],
								details: readSourceMeta(effectivePath),
							});
							return;
						}
						if (archive) {
							const resolvedArchive = await resolveArchiveSelector(archive, executionCwd);
							const textContent = await readArchiveSelector(resolvedArchive);
							let allLines = textContent.split("\n");
							if (conflictsOnly) {
								let inConflict = false;
								const conflictLines = allLines.filter((line) => {
									if (line.startsWith("<<<<<<<")) inConflict = true;
									const keep = inConflict;
									if (line.startsWith(">>>>>>>")) inConflict = false;
									return keep;
								});
								if (conflictLines.length === 0) {
									resolve({
										content: [{ type: "text", text: "No conflict markers found" }],
										details: undefined,
									});
									return;
								}
								allLines = conflictLines;
							}
							const rangeSelection = (rawOutput ? selectExactReadRanges : selectReadRanges)(
								allLines,
								effectiveRanges,
							);
							const startLine = rangeSelection
								? rangeSelection.firstLine - 1
								: effectiveOffset
									? Math.max(0, effectiveOffset - 1)
									: 0;
							if (
								startLine >= allLines.length ||
								(effectiveRanges && rangeSelection?.selectedLines.length === 0)
							) {
								resolve({
									content: [
										{
											type: "text",
											text: `Requested line ${startLine + 1} is beyond end of resource (${allLines.length} lines total).`,
										},
									],
									details: undefined,
								});
								return;
							}
							const endLine =
								effectiveLimit !== undefined
									? Math.min(startLine + effectiveLimit, allLines.length)
									: allLines.length;
							const selectedLines = rangeSelection?.selectedLines ?? allLines.slice(startLine, endLine);
							const selectedText = selectedLines.join("\n");
							if (
								selectedText.length > READ_TOOL_MAX_RESULT_CHARS ||
								Buffer.byteLength(selectedText, "utf8") > DEFAULT_MAX_BYTES
							) {
								resolve(
									oversizedReadResult({
										blocked: true,
										path: `${resolvedArchive.archivePath}:${resolvedArchive.memberPath}`,
										chars: selectedText.length,
										maxChars: READ_TOOL_MAX_RESULT_CHARS,
										startLine: startLine + 1,
										totalFileLines: allLines.length,
										firstLineBytes: Buffer.byteLength(selectedLines[0] ?? "", "utf8"),
										byteGuidance: false,
									}),
								);
								return;
							}
							resolve({
								content: [{ type: "text", text: selectedText }],
								details: readSourceMeta(`${resolvedArchive.archivePath}:${resolvedArchive.memberPath}`),
							});
							return;
						}
						if (isInternalUrl(effectivePath)) {
							const sourcePath = effectivePath.startsWith("local://")
								? await resolveInternalSelector(effectivePath, executionCwd)
								: effectivePath.startsWith("skill://")
									? await resolveInternalPath(effectivePath, executionCwd, resourceCtx)
									: undefined;
							if (sourcePath) {
								const result = await createReadToolDefinition(executionCwd, options).execute(
									toolCallId,
									{ path: appendReadSelectors(sourcePath, selector) },
									signal,
									undefined,
									ctx as never,
								);
								const wholeRead =
									!effectiveRanges && !effectiveOffset && effectiveLimit === undefined && !rawOutput;
								resolve(wholeRead ? withSkillBaseDirectory(effectivePath, result) : result);
								return;
							}
							const selected = await readInternalSelected(
								effectivePath,
								{
									...(effectiveRanges === undefined ? {} : { ranges: effectiveRanges }),
									...(effectiveOffset === undefined ? {} : { offset: effectiveOffset }),
									...(effectiveLimit === undefined ? {} : { limit: effectiveLimit }),
									...(rawOutput ? { raw: true } : {}),
									...(signal === undefined ? {} : { signal }),
								},
								resourceCtx,
							);
							if (aborted) return;
							if (selected !== undefined) {
								resolve({
									content: [{ type: "text", text: selected }],
									details: readSourceMeta(effectivePath),
								});
								return;
							}
							const allLines = (await readInternalSelector(effectivePath, executionCwd, resourceCtx)).split(
								"\n",
							);
							const rangeSelection = (rawOutput ? selectExactReadRanges : selectReadRanges)(
								allLines,
								effectiveRanges,
							);
							const startLine = rangeSelection
								? rangeSelection.firstLine - 1
								: effectiveOffset
									? Math.max(0, effectiveOffset - 1)
									: 0;
							if (
								startLine >= allLines.length ||
								(effectiveRanges && rangeSelection?.selectedLines.length === 0)
							) {
								resolve({
									content: [
										{
											type: "text",
											text: `Requested line ${startLine + 1} is beyond end of resource (${allLines.length} lines total).`,
										},
									],
									details: undefined,
								});
								return;
							}
							const endLine =
								effectiveLimit !== undefined
									? Math.min(startLine + effectiveLimit, allLines.length)
									: allLines.length;
							const selectedLines = rangeSelection?.selectedLines ?? allLines.slice(startLine, endLine);
							const selectedText = selectedLines.join("\n");
							if (
								selectedText.length > READ_TOOL_MAX_RESULT_CHARS ||
								Buffer.byteLength(selectedText, "utf8") > DEFAULT_MAX_BYTES
							) {
								resolve(
									oversizedReadResult({
										blocked: true,
										path: effectivePath,
										chars: selectedText.length,
										maxChars: READ_TOOL_MAX_RESULT_CHARS,
										startLine: startLine + 1,
										totalFileLines: allLines.length,
										firstLineBytes: Buffer.byteLength(selectedLines[0] ?? "", "utf8"),
										byteGuidance: false,
									}),
								);
								return;
							}
							resolve({
								content: [{ type: "text", text: selectedText }],
								details: readSourceMeta(effectivePath),
							});
							return;
						}
						if (isReadResourceSelector(effectivePath))
							throw new Error(`Read resource selectors are not supported by this filesystem backend: ${path}`);
						const absolutePath = await resolveReadPathAsync(effectivePath, executionCwd);
						if (aborted) return;
						let content: (TextContent | ImageContent)[];
						let details: ReadToolDetails | undefined;
						await ops.access(absolutePath);
						if (aborted) return;
						if (isDocumentPath(absolutePath) && !rawOutput && !isNotebookPath(absolutePath)) {
							const buffer = await ops.readFile(absolutePath);
							const textContent = await extractDocumentMarkdown(buffer, absolutePath);
							const selection = applyReadLineSelection(
								textContent.split("\n"),
								effectiveRanges,
								effectiveOffset,
								effectiveLimit,
								rawOutput,
							);
							if (selection.lines.length === 0) {
								resolve({
									content: [
										{
											type: "text",
											text: `Requested line ${selection.firstLine} is beyond end of document (${textContent.split("\n").length} lines total).`,
										},
									],
									details: undefined,
								});
								return;
							}
							const selectedText = selection.lines.join("\n");
							if (
								selectedText.length > READ_TOOL_MAX_RESULT_CHARS ||
								Buffer.byteLength(selectedText, "utf8") > DEFAULT_MAX_BYTES
							) {
								resolve(
									oversizedReadResult({
										blocked: true,
										path: absolutePath,
										chars: selectedText.length,
										maxChars: READ_TOOL_MAX_RESULT_CHARS,
										startLine: selection.firstLine,
										totalFileLines: textContent.split("\n").length,
										firstLineBytes: Buffer.byteLength(selection.lines[0] ?? "", "utf8"),
										byteGuidance: false,
									}),
								);
								return;
							}
							content = [{ type: "text", text: selectedText }];
							resolve({ content, details: readSourceMeta(absolutePath) });
							return;
						}
						let tree: DirectoryTreeResult | undefined;
						if (ops.stat && ops.listDir) {
							const stat = await ops.stat(absolutePath);
							if (stat?.isDirectory)
								tree = await buildDirectoryTreeFromOperations(
									absolutePath,
									{ listDir: ops.listDir },
									{ maxDepth: 2, perDirLimit: 12, rootLimit: null },
								);
						} else if (!options?.operations && (await fsStat(absolutePath)).isDirectory()) {
							tree = await buildDirectoryTree(absolutePath, {
								maxDepth: 2,
								perDirLimit: 12,
								rootLimit: null,
							});
						}
						if (tree) {
							const allLines = tree.rendered.split("\n"),
								rangeSelection = (rawOutput ? selectExactReadRanges : selectReadRanges)(
									allLines,
									effectiveRanges,
								),
								startLine = rangeSelection
									? rangeSelection.firstLine - 1
									: effectiveOffset
										? Math.max(0, effectiveOffset - 1)
										: 0;
							if (
								startLine >= allLines.length ||
								(effectiveRanges && rangeSelection?.selectedLines.length === 0)
							) {
								resolve({
									content: [
										{
											type: "text",
											text: `Requested line ${startLine + 1} is beyond end of directory (${allLines.length} lines total).`,
										},
									],
									details: undefined,
								});
								return;
							}
							const endLine =
									effectiveLimit !== undefined
										? Math.min(startLine + effectiveLimit, allLines.length)
										: allLines.length,
								selectedLines = rangeSelection?.selectedLines ?? allLines.slice(startLine, endLine);
							content = [{ type: "text", text: selectedLines.join("\n") }];
							const meta = {
								...readSourceMeta(absolutePath).meta,
								...(tree.truncated ? { limits: { perDirLimit: 12, totalLines: tree.totalLines } } : {}),
							};
							resolve({ content, details: { isDirectory: true, resolvedPath: absolutePath, meta } });
							return;
						}
						const mimeType = ops.detectImageMimeType ? await ops.detectImageMimeType(absolutePath) : undefined;
						if (mimeType) {
							const buffer = await ops.readFile(absolutePath);
							const processed = await processImage(buffer, mimeType, {
								autoResizeImages,
								resizeOptions: ctx?.model?.inputLimits?.images?.resize ?? fallbackResizeOptions,
							});
							if (!processed.ok) {
								const textNote = `Read image file [${mimeType}]\n${processed.message}`;
								content = [{ type: "text", text: textNote }];
							} else {
								let textNote = `Read image file [${processed.mimeType}]`;
								if (processed.hints.length > 0) textNote += `\n${processed.hints.join("\n")}`;
								content = [
									{ type: "text", text: textNote },
									{ type: "image", data: processed.data, mimeType: processed.mimeType },
								];
								if (ctx?.model && !ctx.model.input.includes("image")) {
									details = {
										...readSourceMeta(absolutePath),
										imageUnsupportedByModel: ctx.model.id,
									};
								}
							}
						} else {
							const offsetStartLine = effectiveOffset ? Math.max(0, effectiveOffset - 1) : 0;
							const plan: ReadLinePlan = effectiveRanges?.length
								? { ranges: effectiveRanges, exact: rawOutput === true }
								: { firstLine: offsetStartLine + 1 };
							const notebookView = isNotebookPath(absolutePath) && !rawOutput;
							let selection: SelectedReadLines;
							if (conflictsOnly || notebookView) {
								const buffer = await ops.readFile(absolutePath);
								const textContent = notebookView
									? await readEditableNotebookText(absolutePath, effectivePath)
									: buffer.toString("utf-8");
								// Formatted output reads LF-normalized lines. Keep raw reads on the source bytes so
								// :raw preserves CRLF and terminal-newline bytes exactly.
								const lineTextContent = rawOutput ? textContent : textContent.replace(/\r\n/g, "\n");
								const sourceLines = lineTextContent.split("\n");
								// A terminal newline separates real lines; omit only its synthetic split item.
								let allLines =
									rawOutput || !lineTextContent.endsWith("\n") ? sourceLines : sourceLines.slice(0, -1);
								if (conflictsOnly) {
									registerConflictBlocks(executionCwd, absolutePath, parseConflictBytes(absolutePath, buffer));
									const conflictLines: string[] = [];
									let inConflict = false;
									for (const line of allLines) {
										if (line.startsWith("<<<<<<<")) inConflict = true;
										if (inConflict) conflictLines.push(line);
										if (line.startsWith(">>>>>>>")) inConflict = false;
									}
									if (conflictLines.length > 0) allLines = conflictLines;
									else {
										signal?.removeEventListener("abort", onAbort);
										resolve({
											content: [{ type: "text", text: "No conflict markers found" }],
											details: undefined,
										});
										return;
									}
								}
								selection = selectReadLinesFromList(allLines, plan, READ_TOOL_MAX_RESULT_CHARS);
							} else {
								// Stream plain text: only the selected lines are kept, so memory does not grow with the file.
								selection = await selectReadLinesFromChunks(
									ops.createReadStream?.(absolutePath, { signal }) ?? readWholeFile(ops, absolutePath),
									plan,
									{ raw: rawOutput === true, maxChars: READ_TOOL_MAX_RESULT_CHARS, signal },
								);
							}
							const totalFileLines = selection.totalLines;
							const startLine = "ranges" in plan ? selection.firstLineNumber - 1 : offsetStartLine;
							const startLineDisplay = startLine + 1;
							if (startLine >= totalFileLines || ("ranges" in plan && selection.count === 0)) {
								const requested = effectiveRanges?.[0]?.start ?? startLineDisplay;
								resolve({
									content: [
										{
											type: "text",
											text: `Requested line ${requested} is beyond end of file (${totalFileLines} lines total). Use ${effectivePath}:${Math.max(1, totalFileLines)} to read the final line.`,
										},
									],
									details: undefined,
								});
								return;
							}
							const selectedLines = selection.lines;
							if (selection.chars > READ_TOOL_MAX_RESULT_CHARS) {
								const firstLineBytes = selection.firstLineBytes;
								const byteGuidance =
									selection.countBeforeTrailingEmpty <= 1 || firstLineBytes > DEFAULT_MAX_BYTES;
								const oversizedRead: OversizedReadDetails = {
									blocked: true,
									path: absolutePath,
									chars: selection.chars,
									maxChars: READ_TOOL_MAX_RESULT_CHARS,
									startLine: startLineDisplay,
									totalFileLines,
									firstLineBytes,
									byteGuidance,
								};
								details = { oversizedRead, meta: readSourceMeta(absolutePath).meta };
								content = [{ type: "text", text: buildOversizedReadMessage(oversizedRead) }];
							} else {
								const truncation = truncateHead(selectedLines.join("\n"));
								const shownLines = truncation.truncated ? truncation.outputLines : selectedLines.length;
								const shownLineNumbers =
									"ranges" in plan ? selection.lineNumbers.slice(0, shownLines) : undefined;
								const lastShownLine = shownLineNumbers?.at(-1) ?? startLine + shownLines;
								let outputText =
									shownLineNumbers && !rawOutput
										? formatSelectedLines(
												selectedLines.slice(0, shownLines),
												shownLineNumbers,
												totalFileLines,
											)
										: truncation.content;
								if (truncation.firstLineExceedsLimit) {
									const firstLineSize = formatSize(selection.firstLineBytes);
									outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${effectivePath} | head -c ${DEFAULT_MAX_BYTES}]`;
									details = {
										truncation,
										meta: { source: absolutePath, sourcePath: absolutePath, truncation },
									};
								} else if (truncation.truncated) {
									const nextOffset = lastShownLine + 1;
									outputText +=
										truncation.truncatedBy === "lines"
											? `\n\n[Showing lines ${startLineDisplay}-${lastShownLine} of ${totalFileLines}. Continue with path selector :${nextOffset}.]`
											: `\n\n[Showing lines ${startLineDisplay}-${lastShownLine} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Continue with path selector :${nextOffset}.]`;
									details = {
										truncation,
										meta: { source: absolutePath, sourcePath: absolutePath, truncation },
									};
								} else if (!rawOutput && lastShownLine < totalFileLines) {
									const remaining = totalFileLines - lastShownLine;
									outputText += `\n\n[${remaining} more lines in file. Continue with path selector :${lastShownLine + 1}.]`;
								}
								content = [{ type: "text", text: outputText }];
							}
						}
						if (aborted) return;
						signal?.removeEventListener("abort", onAbort);
						resolve({ content, details: details ?? readSourceMeta(absolutePath) });
					} catch (error: unknown) {
						signal?.removeEventListener("abort", onAbort);
						if (!aborted) reject(error);
					}
				})();
			},
		).then((result) =>
			result.details?.oversizedRead?.blocked
				? { ...result, isError: true }
				: { ...result, structuredContent: toReadOutput(result.content) },
		);
	};
	const definition: ToolDefinition<typeof readSchema, ReadToolDetails | undefined, ReadRenderState> = {
		name: "read",
		label: "read",
		description:
			'Read files, directories, archives, SQLite databases, internal resources (including history:// for past sessions), images, documents, and URLs through one path string, or wait for a history:// read or search that continued in the background with only action: "wait", id, and optional budgetMs.',
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		parameters: readSchema,
		outputSchema: readOutputSchema,
		maxResultSizeChars: Infinity,
		prepareArguments: prepareReadInput,
		async execute(toolCallId, rawInput: ReadToolInput, signal?: AbortSignal, _onUpdate?, ctx?: ExtensionContext) {
			const input = prepareReadInput(rawInput);
			if (!isPlainObject(input))
				throw new Error("Invalid read call: path is required; id and budgetMs require action wait");
			if (input.action !== undefined)
				return asReadResult(await waitForHistoryTask(options?.historyTasks?.(), input, signal, "read"));
			const { path, wait } = input;
			if (typeof path !== "string")
				throw new Error("Invalid read call: path is required; id and budgetMs require action wait");
			const registry = namesHistoryUrl(path) ? options?.historyTasks?.() : undefined;
			if (!registry) return readPath(toolCallId, path, signal, ctx);
			return asReadResult(
				await registry.run({
					kind: "read",
					subject: path,
					wait,
					signal,
					run: (callSignal) => readPath(toolCallId, path, callSignal, ctx),
				}),
			);
		},
		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const classification = !context.expanded ? getCompactReadClassification(args, context) : undefined;
			text.setText(
				classification ? formatCompactReadCall(classification, args, theme) : formatReadCall(args, theme),
			);
			return text;
		},
		renderResult(result, options, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(
				formatReadResult(context.args, result, options, theme, context.showImages, context.cwd, context.isError),
			);
			return text;
		},
	};
	return withBuiltinToolBlockRenderers(
		definition as unknown as ToolDefinition<typeof readSchema, ReadToolDetails | undefined>,
	);
}
export function createReadTool(cwd: string, options?: ReadToolOptions): AgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd, options));
}
