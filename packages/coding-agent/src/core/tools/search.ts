import { constants as fsConstants } from "node:fs";
import { open as fsOpen, stat as fsStat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@bastani/atomic-agent-core";
import { type Static, Type } from "@bastani/atomic-ai/utils/typebox/index";
import { Value } from "@bastani/atomic-ai/utils/typebox/value";
import { formatPathRelativeToCwdOrAbsolute } from "../../utils/paths.ts";
import { experimentalToolSamplingProperty } from "../experimental.ts";
import type { ExtensionContext, ToolDefinition } from "../extensions/types.ts";
import type { WaitPolicy } from "../tasks/contracts.js";
import { withBuiltinToolBlockRenderers, withoutBlockRenderers } from "./builtin-renderers.js";
import { literalPathLike, normalizePathLikeInput, splitPathLikeGlob } from "./glob-path-utils.ts";
import { createGrepToolDefinition, type GrepToolOptions } from "./grep.ts";
import { runAsHistorySearch } from "./history-admission.js";
import { originalHistoryNote } from "./history-search-wire.js";
import { DEFAULT_HISTORY_BUDGET } from "./history-session.js";
import {
	HISTORY_TASK_GUIDELINE,
	HistoryTaskRegistry,
	type HistoryWaitInput,
	historyWaitActionProperties,
	namesHistoryUrl,
	prepareHistoryAwareInput,
	waitForHistoryTask,
} from "./history-tasks.ts";
import { refuseOpenDatabaseFile } from "./open-store-files.ts";
import { pathExists, resolveToCwdAsync } from "./path-utils.ts";
import {
	type InternalResourceContext,
	isInternalUrl,
	parseArchiveSelector,
	readArchiveSelector,
	resolveArchiveSelector,
	resolveInternalSelector,
	type SqliteSelector,
	searchArchiveSelector,
	searchInternalSelector,
	searchSqliteSelector,
	sqliteSelectorForPath,
} from "./resource-selectors.ts";
import { buildSearchDetails, type SearchToolDetails } from "./search-details.ts";
import { filterSearchOutputByLineRange, type SearchLineRange, splitLineRangeSelector } from "./search-line-ranges.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead } from "./truncate.ts";
import { isPlainObject, observationWaitSchema, waitableCallIntent } from "./wait-args.js";

export type { SearchToolDetails } from "./search-details.ts";

const MAX_LIMIT = 200;

const searchBaseSchema = Type.Object(
	{
		pattern: Type.String({
			description:
				'Regex pattern to search for; required for every search. Whitespace-only patterns are rejected; otherwise the pattern is preserved verbatim. Leave it out only to wait for a background search (action "wait").',
		}),
		paths: Type.Optional(
			Type.Union([
				Type.String({
					description:
						"File, directory, glob, internal URL (skill://, local://, artifact://, conflict://, history://), or <file>:<lines> selector to search. Omitted or empty searches the workspace root.",
				}),
				Type.Array(
					Type.String({
						description: "File, directory, glob, internal URL, or <file>:<lines> selector to search.",
					}),
				),
			]),
		),
		i: Type.Optional(Type.Boolean({ description: "Case-insensitive search." })),
		gitignore: Type.Optional(Type.Boolean({ description: "Respect gitignore." })),
		limit: Type.Optional(
			Type.Number({
				description:
					"Matching files per page (default 20), or matches when searching one file (default 200); clamped to 1-200.",
				minimum: 1,
				maximum: MAX_LIMIT,
			}),
		),
		skip: Type.Optional(
			Type.Union([
				Type.Number({
					description:
						"Files to skip before collecting results; use to paginate when the previous call hit the file limit.",
				}),
				Type.Null(),
			]),
		),
		wait: Type.Optional(
			Type.Unsafe<WaitPolicy>({
				...observationWaitSchema,
				description: `For history:// calls. ${observationWaitSchema.description}`,
			}),
		),
	},
	{ additionalProperties: false },
);
type SearchCallInput = Static<typeof searchBaseSchema> & { action?: never; id?: never; budgetMs?: never };
type SearchWaitInput = HistoryWaitInput & Partial<Record<keyof Static<typeof searchBaseSchema>, never>>;
const searchSchema = Type.Unsafe<SearchCallInput | SearchWaitInput>({
	...searchBaseSchema,
	properties: { ...searchBaseSchema.properties, ...historyWaitActionProperties },
	required: [],
});
const searchOptionalCallKeys = Object.keys(searchBaseSchema.properties).filter((key) => key !== "pattern");
const BooleanFlag = Type.Boolean();

/** A flag as the schema validator reads a Boolean: `0`, `"FALSE"` and `"0"` are false, `1` and `"TRUE"` are true. */
function booleanFlag(value: unknown): unknown {
	return Value.Convert(BooleanFlag, value);
}

/**
 * `i` is the one case flag the schema lists. Models that still send the older `case` keep working as before: a
 * `case` the validator reads as false asks for a case-insensitive search, as `i: true` does, and one it reads as true
 * changes nothing. A malformed `i` is kept, so the schema still refuses it, and a `case` that isn't a Boolean is
 * refused here. Only a search reads `case`: a wait leaves it out with the other search fields, whatever its value.
 */
function withCaseAsI(args: unknown): unknown {
	if (!isPlainObject(args) || !Object.hasOwn(args, "case")) return args;
	const { case: legacyCase, ...rest } = args;
	if (legacyCase === undefined || legacyCase === null) return rest;
	if (waitableCallIntent(rest, ["pattern"], HistoryTaskRegistry.isTaskId) !== "call") return rest;
	const caseSensitive = booleanFlag(legacyCase);
	if (typeof caseSensitive !== "boolean") {
		throw new Error(
			"Invalid search call: case must be true or false. search lists i instead: pass i: true for a case-insensitive search.",
		);
	}
	if (caseSensitive) return rest;
	return rest.i == null || typeof booleanFlag(rest.i) === "boolean" ? { ...rest, i: true } : rest;
}
const prepareSearchInput = (args: unknown): SearchToolInput =>
	prepareHistoryAwareInput<SearchToolInput>(withCaseAsI(args), "search", "pattern", searchOptionalCallKeys);
export const searchToolSystemPromptContribution = Object.freeze({
	snippet: "Search file contents with regex patterns.",
	guidelines: Object.freeze([HISTORY_TASK_GUIDELINE] as const),
} as const);
export type SearchToolInput = Static<typeof searchSchema>;
export type SearchToolOptions = GrepToolOptions & {
	contextBefore?: number;
	contextAfter?: number;
	/** The session's background history tasks, resolved per call; without them a history:// search runs inline. */
	historyTasks?: () => HistoryTaskRegistry | undefined;
};

function asSearchResult(result: AgentToolResult<unknown>): AgentToolResult<SearchToolDetails | undefined> {
	return result as AgentToolResult<SearchToolDetails | undefined>;
}
/** An existing path is used exactly, so `app/[id]/page.tsx` is that file, not the pattern `app/[id]` (#5177). */
async function splitSearchPath(value: string, cwd: string): Promise<ReturnType<typeof splitPathLikeGlob>> {
	return (await pathExists(await resolveToCwdAsync(normalizePathLikeInput(value), cwd)))
		? literalPathLike(value)
		: splitPathLikeGlob(value);
}
async function delimiterInExistingSearchGlobRoot(value: string, cwd: string): Promise<boolean> {
	const selector = splitLineRangeSelector(value);
	const parsed = splitPathLikeGlob(selector.path);
	return (
		!!parsed.glob &&
		/[;,\s]/.test(parsed.basePath) &&
		(await pathExists(await resolveToCwdAsync(parsed.basePath, cwd)))
	);
}
async function archiveSelectorExists(value: string, cwd: string): Promise<boolean> {
	const archive = parseArchiveSelector(value);
	if (!archive) return false;
	const resolved = await resolveArchiveSelector(archive, cwd);
	if (!(await pathExists(resolved.archivePath))) return false;
	if (!resolved.memberPath) return true;
	try {
		await readArchiveSelector(resolved);
		return true;
	} catch {
		return false;
	}
}
async function searchPathResolvable(value: string, cwd: string): Promise<boolean> {
	const selector = splitLineRangeSelector(value),
		archive = parseArchiveSelector(selector.path);
	if (archive) return archiveSelectorExists(selector.path, cwd);
	const sqlite = await sqliteSelectorForPath(selector.path, cwd);
	return (
		!!sqlite ||
		isInternalUrl(selector.path) ||
		(await pathExists(await resolveToCwdAsync((await splitSearchPath(selector.path, cwd)).basePath, cwd)))
	);
}
async function someResolvable(parts: readonly string[], cwd: string): Promise<boolean> {
	for (const part of parts) if (await searchPathResolvable(part, cwd)) return true;
	return false;
}
async function everyResolvable(parts: readonly string[], cwd: string): Promise<boolean> {
	for (const part of parts) if (!(await searchPathResolvable(part, cwd))) return false;
	return true;
}

async function normalizePaths(pathsValue: string | string[] | undefined, cwd: string): Promise<string[]> {
	const inputs = Array.isArray(pathsValue)
		? pathsValue.length > 0
			? pathsValue
			: ["."]
		: pathsValue === undefined
			? ["."]
			: [pathsValue];
	const expanded: string[] = [];
	for (const input of inputs) {
		const raw = normalizePathLikeInput(input);
		if (raw === "") {
			expanded.push(".");
			continue;
		}
		const resourceLike = isResourceSelector(raw);
		if (
			(await pathExists(await resolveToCwdAsync(splitLineRangeSelector(raw).path, cwd))) ||
			(await delimiterInExistingSearchGlobRoot(raw, cwd)) ||
			(await archiveSelectorExists(raw, cwd))
		) {
			expanded.push(raw);
			continue;
		}
		const chunks = raw
			.split(/[;\s]+/)
			.map(normalizePathLikeInput)
			.filter(Boolean);
		const parts: string[] = [];
		for (const chunk of chunks)
			if (await searchPathResolvable(chunk, cwd)) parts.push(chunk);
			else parts.push(...chunk.split(",").map(normalizePathLikeInput).filter(Boolean));
		const commaOrSemicolon = /[;,]/.test(raw),
			canSplit = commaOrSemicolon ? await someResolvable(parts, cwd) : await everyResolvable(parts, cwd);
		if (parts.length > 1 && canSplit) expanded.push(...parts);
		else if (resourceLike) expanded.push(raw);
		else expanded.push(raw);
	}
	return expanded;
}

interface SearchTarget {
	path: string;
	glob?: string;
	lineRanges?: SearchLineRange[];
	archive?: ReturnType<typeof parseArchiveSelector>;
	sqlite?: SqliteSelector;
	internal?: string;
}

interface SearchOutputGroup {
	path: string;
	lines: string[];
}

interface PagedSearchOutputGroup {
	targetPath: string;
	virtual: boolean;
	group: SearchOutputGroup;
}

const DEFAULT_LIMIT = 20,
	INTERNAL_SKIP_LIMIT = 2000,
	MULTI_FILE_PER_FILE_MATCHES = 20,
	SINGLE_FILE_MATCHES = 200;

function normalizeLimit(limit: number | undefined, fallback: number): number {
	return limit === undefined || !Number.isFinite(limit)
		? fallback
		: Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit)));
}

function normalizeSkip(skip: number | null | undefined): number {
	if (skip === undefined || skip === null) return 0;
	if (!Number.isFinite(skip) || skip < 0) throw new Error("Skip must be a non-negative number");
	return Math.floor(skip);
}
function markFileLimit(details: SearchToolDetails, limit: number): void {
	details.fileLimitReached = true;
	details.meta = { ...(details.meta ?? {}), limits: { ...(details.meta?.limits ?? {}), fileLimit: limit } };
}
function fileLimitDetails(limit: number): SearchToolDetails {
	const details: SearchToolDetails = {};
	markFileLimit(details, limit);
	return details;
}
function continuationHint(limit: number, skip: number): string {
	return `[${limit} matching files shown. Use skip=${skip + limit} to view more.]`;
}
function internalCapHint(): string {
	return `[Search collected the first ${INTERNAL_SKIP_LIMIT} matches before pagination; refine the pattern or path for later results.]`;
}
function hasFileLimit(details: unknown): boolean {
	return (
		typeof details === "object" &&
		details !== null &&
		(details as { fileLimitReached?: unknown }).fileLimitReached === true
	);
}

function isResourceSelector(value: string): boolean {
	return (
		/^(?:[A-Za-z]:)?[^:]+\.(?:zip|jar|tar|tgz|gz|sqlite3?|db3?):/i.test(value) ||
		/^[a-z]+:\/\//i.test(value) ||
		value.startsWith("skill://")
	);
}

async function normalizeSearchTargets(pathsValue: string | string[] | undefined, cwd: string): Promise<SearchTarget[]> {
	const targets: SearchTarget[] = [];
	for (const searchPath of await normalizePaths(pathsValue, cwd))
		targets.push(await normalizeSearchTarget(searchPath, cwd));
	return targets;
}
async function normalizeSearchTarget(searchPath: string, cwd: string): Promise<SearchTarget> {
	const directSqlite = await sqliteSelectorForPath(searchPath, cwd);
	if (directSqlite?.rowId) return { path: searchPath, sqlite: directSqlite };
	if (await archiveSelectorExists(searchPath, cwd)) {
		const archive = parseArchiveSelector(searchPath)!;
		return { path: searchPath, archive };
	}
	const selector = splitLineRangeSelector(searchPath);
	const sqliteDirect = await sqliteSelectorForPath(selector.path, cwd);
	if (sqliteDirect) return { path: selector.path, lineRanges: selector.lineRanges, sqlite: sqliteDirect };
	const archive = parseArchiveSelector(selector.path);
	if (archive) return { path: selector.path, lineRanges: selector.lineRanges, archive };
	if (selector.path.startsWith("local://")) {
		const sourcePath = await resolveInternalSelector(selector.path, cwd);
		if (sourcePath) {
			const parsed = await splitSearchPath(sourcePath, cwd);
			return { path: parsed.basePath, glob: parsed.glob, lineRanges: selector.lineRanges };
		}
	}
	if (isInternalUrl(selector.path))
		return { path: selector.path, lineRanges: selector.lineRanges, internal: selector.path };
	if (isResourceSelector(selector.path))
		throw new Error(`Search resource selectors are not supported by this filesystem backend: ${searchPath}`);
	const parsed = await splitSearchPath(selector.path, cwd);
	return { path: parsed.basePath, glob: parsed.glob, lineRanges: selector.lineRanges };
}

function stripExtendedRegexWhitespace(pattern: string): string {
	let out = "",
		escaped = false,
		inClass = false,
		inComment = false;
	for (const ch of pattern) {
		if (inComment) {
			if (ch === "\n" || ch === "\r") inComment = false;
			continue;
		}
		if (escaped) {
			out += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\") {
			out += ch;
			escaped = true;
			continue;
		}
		if (ch === "[") inClass = true;
		else if (ch === "]") inClass = false;
		if (!inClass && ch === "#") {
			inComment = true;
			continue;
		}
		if (!inClass && /\s/.test(ch)) continue;
		out += ch;
	}
	return out;
}
function normalizeInlineSearchPattern(pattern: string, ignoreCase: boolean): { pattern: string; flags: string } {
	const match = pattern.match(/^\(\?([imsUx-]+)\)([\s\S]*)$/),
		flags = new Set<string>();
	if (ignoreCase) flags.add("i");
	if (match) {
		const inline = match[1] ?? "";
		for (const flag of inline) if (flag === "i" || flag === "m" || flag === "s") flags.add(flag);
		return {
			pattern: inline.includes("x") ? stripExtendedRegexWhitespace(match[2] ?? "") : (match[2] ?? ""),
			flags: [...flags].join(""),
		};
	}
	return { pattern, flags: [...flags].join("") };
}

async function searchFileLineRanges(
	target: SearchTarget,
	cwd: string,
	pattern: string,
	ignoreCase: boolean,
	contextBefore = 1,
	contextAfter = 3,
): Promise<string | undefined> {
	if (!target.lineRanges?.length || target.glob || target.archive || target.sqlite || target.internal)
		return undefined;
	const absolutePath = await resolveToCwdAsync(target.path, cwd);
	await refuseOpenDatabaseFile(absolutePath, "read");
	let raw: string;
	try {
		const handle = await fsOpen(absolutePath, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
		try {
			if (!(await handle.stat()).isFile()) return undefined;
			raw = await handle.readFile("utf8");
		} finally {
			await handle.close();
		}
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (
			code === "ENOENT" ||
			code === "ENOTDIR" ||
			code === "EISDIR" ||
			code === "ELOOP" ||
			code === "ENAMETOOLONG" ||
			code === "EPERM" ||
			code === "EACCES"
		) {
			return undefined;
		}
		throw error;
	}
	const source = raw.split("\n");
	const normalized = normalizeInlineSearchPattern(pattern, ignoreCase);
	let regex: RegExp;
	try {
		regex = new RegExp(normalized.pattern, normalized.flags);
	} catch {
		return undefined;
	}
	const matchLines = new Set<number>();
	source.forEach((line, index) => {
		regex.lastIndex = 0;
		if (regex.test(line)) matchLines.add(index + 1);
	});
	const outputLines = new Set<number>();
	for (const line of matchLines)
		for (let n = Math.max(1, line - contextBefore); n <= Math.min(source.length, line + contextAfter); n++)
			outputLines.add(n);
	const text =
		[...outputLines]
			.sort((a, b) => a - b)
			.map(
				(n) =>
					`${target.path}${matchLines.has(n) ? ":" : "-"}${n}${matchLines.has(n) ? ":" : "-"} ${source[n - 1] ?? ""}`,
			)
			.join("\n") || "No matches found";
	return filterSearchOutputByLineRange(text, target.lineRanges, contextBefore, contextAfter);
}

const SEARCH_ROW_PATH = /^(.+?)(?::\d+: |-\d+- |:(?!\/\/)[^:]+: )/;

function groupSearchOutput(text: string): SearchOutputGroup[] {
	const groups: SearchOutputGroup[] = [];
	const byPath = new Map<string, SearchOutputGroup>();
	for (const line of text.split("\n")) {
		const match = line.match(SEARCH_ROW_PATH);
		if (!match) continue;
		const filePath = match[1]!;
		let current = byPath.get(filePath);
		if (!current) {
			current = { path: filePath, lines: [] };
			byPath.set(filePath, current);
			groups.push(current);
		}
		if (filePath.startsWith("history://") || !current.lines.includes(line)) current.lines.push(line);
	}
	return groups;
}
function isVirtualSearchTarget(target: SearchTarget | undefined): boolean {
	return !!(target?.archive || target?.sqlite || target?.internal);
}

/** Rewrite grep's search-root-relative paths in `text` so every row names its file relative to `cwd`. */
async function cwdRelativeSearchOutput(text: string, cwd: string, targetPath: string): Promise<string> {
	const groups = groupSearchOutput(text);
	if (groups.length === 0) return text;
	const searchRoot = await resolveToCwdAsync(targetPath, cwd);
	const targetIsFile = await fsStat(searchRoot)
		.then((stat) => stat.isFile())
		.catch(() => false);
	const displayPaths = new Map<string, string>();
	for (const group of groups) {
		const rootPath = targetIsFile ? searchRoot : join(searchRoot, group.path);
		const absolutePath = (await pathExists(rootPath)) ? rootPath : resolvePath(cwd, group.path);
		displayPaths.set(group.path, formatPathRelativeToCwdOrAbsolute(absolutePath, cwd));
	}
	return text
		.split("\n")
		.map((line) => {
			const filePath = line.match(SEARCH_ROW_PATH)?.[1];
			const displayPath = filePath && displayPaths.get(filePath);
			return filePath && displayPath ? `${displayPath}${line.slice(filePath.length)}` : line;
		})
		.join("\n");
}

function applyDefaultSearchContext(text: string, before = 1, after = 3): string {
	const groups = groupSearchOutput(text);
	if (groups.length === 0) return text;
	const output: string[] = [];
	for (const group of groups) {
		const byLine = new Map<number, { line: string; isMatch: boolean }>();
		for (const line of group.lines) {
			const match = line.match(/^(.+?)(?::(\d+): |-(\d+)- )(.*)$/);
			if (!match) continue;
			const number = Number.parseInt(match[2] ?? match[3] ?? "0", 10);
			const isMatch = match[2] !== undefined;
			const existing = byLine.get(number);
			if (!existing || (isMatch && !existing.isMatch)) byLine.set(number, { line, isMatch });
		}
		const matchNumbers = [...byLine.values()]
			.filter((item) => item.isMatch)
			.map((item) =>
				Number.parseInt(
					item.line.match(/(?::(\d+): |-(\d+)- )/)?.[1] ?? item.line.match(/-(\d+)- /)?.[1] ?? "0",
					10,
				),
			);
		for (const [number, item] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
			if (
				item.isMatch ||
				matchNumbers.some((lineNumber) => number >= lineNumber - before && number <= lineNumber + after)
			)
				output.push(item.line);
		}
	}
	return output.join("\n");
}

const SEARCH_ROW_DELIMITER = /^.+?(?::(\d+): |-(\d+)- )/;
const SEARCH_NONNUMERIC_MATCH_ROW = /^.+?:(?!\/\/)[^:]+: /;

function isSearchMatchLine(line: string): boolean {
	const match = SEARCH_ROW_DELIMITER.exec(line);
	if (match) return match[1] !== undefined && Number.parseInt(match[1], 10) > 0;
	return SEARCH_NONNUMERIC_MATCH_ROW.test(line);
}
function isHistoryCursorNoteLine(line: string): boolean {
	return /^history:\/\/.+?(?::0: |-0- )\[/.test(line);
}
function sliceGroupLinesByMatchCount(lines: readonly string[], matchLimit: number): string[] {
	if (matchLimit <= 0) return [];
	let matches = 0;
	let cut = false;
	const output: string[] = [];
	for (const line of lines) {
		if (isSearchMatchLine(line)) {
			if (matches >= matchLimit) {
				cut = true;
				continue;
			}
			matches++;
		}
		if (cut && !isHistoryCursorNoteLine(line)) continue;
		output.push(line);
	}
	return output;
}
function formatSearchGroups(groups: SearchOutputGroup[], limit: number, perFileLimit = 20): string {
	// A history:// session's matches are already bounded by its search's byte budget, and continue from its last match.
	return groups
		.slice(0, Math.max(0, limit))
		.flatMap((group) =>
			group.path.startsWith("history://") ? group.lines : sliceGroupLinesByMatchCount(group.lines, perFileLimit),
		)
		.join("\n");
}

function filterTargetLineRanges(
	text: string,
	target: SearchTarget | undefined,
	contextBefore: number,
	contextAfter: number,
): string {
	if (target?.internal?.startsWith("history://")) return text;
	return filterSearchOutputByLineRange(text, target?.lineRanges, contextBefore, contextAfter);
}

function dedupeRenderedSearchOutput(content: string): string {
	const out: string[] = [],
		seen = new Set<string>();
	let blockCounts = new Map<string, number>();
	let sawContinuationHint = false,
		sawCapHint = false;
	for (const line of content.split("\n")) {
		if (line === "") {
			blockCounts = new Map<string, number>();
			out.push(line);
			continue;
		}
		if (/^\[\d+ matching files shown\. Use skip=\d+ to view more\.\]$/.test(line)) {
			if (sawContinuationHint) continue;
			sawContinuationHint = true;
		}
		if (line.startsWith("[Search collected the first ")) {
			if (sawCapHint) continue;
			sawCapHint = true;
		}
		const row = line.match(/^(.+?)(?::(\d+): |-(\d+)- )/);
		let key = "";
		if (row) {
			const comparable = row[2] === "0" && row[1]!.startsWith("history://") ? originalHistoryNote(line) : undefined;
			const base = row[1]!.startsWith("history://")
				? `${row[1]}:${row[2] ?? row[3]}:${(comparable ?? line).slice(row[0].length)}`
				: `${row[1]}:${row[2] ?? row[3]}`;
			if (row[1]!.startsWith("history://")) {
				const count = (blockCounts.get(base) ?? 0) + 1;
				blockCounts.set(base, count);
				key = `${base}#${count}`;
			} else {
				key = base;
			}
		}
		if (key && seen.has(key)) continue;
		if (key) seen.add(key);
		out.push(line);
	}
	return out.join("\n");
}

export function createSearchToolDefinition(
	cwd: string,
	options?: SearchToolOptions,
): ToolDefinition<typeof searchSchema, SearchToolDetails | undefined> {
	const grepDefinition = createGrepToolDefinition(cwd, { ...options, nativeCache: false });
	const runSearch = async (
		toolCallId: string,
		params: Omit<SearchCallInput, "wait">,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<SearchToolDetails | undefined> | undefined,
		ctx: ExtensionContext | undefined,
		resolved?: readonly SearchTarget[],
	): Promise<AgentToolResult<SearchToolDetails | undefined>> => {
		const resourceCtx = ctx as InternalResourceContext | undefined;
		const executionCwd = ctx?.cwd || cwd;
		if (params.pattern.trim() === "") throw new Error("Pattern must not be empty");
		// The targets the call was routed by, when it resolved them, so it searches exactly those.
		const targets = resolved ?? (await normalizeSearchTargets(params.paths, executionCwd));
		const ignoreCase = params.i === true;
		const contextBefore = options?.contextBefore ?? 1,
			contextAfter = options?.contextAfter ?? 3,
			searchContext = Math.max(contextBefore, contextAfter);
		const isSingleFileSearch =
			targets.length === 1 &&
			(await fsStat(await resolveToCwdAsync(targets[0]!.path, executionCwd))
				.then((stat) => stat.isFile())
				.catch(() => false));
		const limit = normalizeLimit(params.limit, isSingleFileSearch ? SINGLE_FILE_MATCHES : DEFAULT_LIMIT);
		let skip = normalizeSkip(params.skip);
		const singleFileSkipIgnored = skip > 0 && isSingleFileSearch;
		if (singleFileSkipIgnored) skip = 0;
		for (const target of targets) {
			if (target.archive || target.sqlite || target.internal) continue;
			if (
				target.lineRanges &&
				!(await fsStat(await resolveToCwdAsync(target.path, executionCwd))
					.then((stat) => stat.isFile())
					.catch(() => false))
			) {
				throw new Error("Line-range search selectors are only supported for single files");
			}
		}
		const results: Awaited<ReturnType<typeof grepDefinition.execute>>[] = [];
		const groups: PagedSearchOutputGroup[] = [];
		const skippedMissingPaths: string[] = [];
		const scopePath = targets.map((target) => target.path).join(", ") || ".";
		let pageFullWithMore = false,
			internalSearchCapped = false;
		let remaining = limit;
		const targetHasMatch = async (target: SearchTarget): Promise<boolean> => {
			if (target.archive || target.sqlite || target.internal) {
				const archive = target.archive ? await resolveArchiveSelector(target.archive, executionCwd) : undefined;
				const text = archive
					? await searchArchiveSelector(archive, params.pattern, ignoreCase, false, contextBefore, contextAfter)
					: target.sqlite
						? await searchSqliteSelector(target.sqlite, params.pattern, ignoreCase, contextBefore, contextAfter)
						: await searchInternalSelector(
								target.internal!,
								executionCwd,
								params.pattern,
								ignoreCase,
								false,
								resourceCtx,
								contextBefore,
								contextAfter,
								{
									...(target.lineRanges === undefined ? {} : { ranges: target.lineRanges }),
									...(signal === undefined ? {} : { signal }),
								},
								{ first: 0, end: 0 },
							);
				return groupSearchOutput(filterTargetLineRanges(text, target, contextBefore, contextAfter)).length > 0;
			}
			const ranged = await searchFileLineRanges(
				target,
				executionCwd,
				params.pattern,
				ignoreCase,
				contextBefore,
				contextAfter,
			);
			if (ranged !== undefined) return groupSearchOutput(ranged).length > 0;
			const probe = await grepDefinition.execute(
				toolCallId,
				{
					pattern: params.pattern,
					path: target.path,
					glob: target.glob,
					ignoreCase,
					literal: false,
					context: 0,
					limit: 1,
					gitignore: params.gitignore,
				},
				signal,
				undefined,
				ctx as never,
			);
			return probe.content.some((item) => item.type === "text" && item.text && item.text !== "No matches found");
		};
		for (const target of targets) {
			if (skip === 0 && remaining <= 0) {
				if (
					!target.archive &&
					!target.sqlite &&
					!target.internal &&
					targets.length > 1 &&
					(await fsStat(await resolveToCwdAsync(target.path, executionCwd))
						.then(() => false)
						.catch(() => true))
				) {
					skippedMissingPaths.push(target.path);
					continue;
				}
				if (await targetHasMatch(target)) {
					pageFullWithMore = true;
					break;
				}
				continue;
			}
			if (target.archive || target.sqlite || target.internal) {
				const archive = target.archive ? await resolveArchiveSelector(target.archive, executionCwd) : undefined;
				let text = archive
					? await searchArchiveSelector(archive, params.pattern, ignoreCase, false, contextBefore, contextAfter)
					: target.sqlite
						? await searchSqliteSelector(target.sqlite, params.pattern, ignoreCase, contextBefore, contextAfter)
						: await searchInternalSelector(
								target.internal!,
								executionCwd,
								params.pattern,
								ignoreCase,
								false,
								resourceCtx,
								contextBefore,
								contextAfter,
								{
									...(target.lineRanges === undefined ? {} : { ranges: target.lineRanges }),
									...(signal === undefined ? {} : { signal }),
								},
								{
									first: Math.max(0, skip - groups.length),
									end: skip > 0 ? skip + limit - groups.length : remaining,
								},
							);
				if (archive && target.archive) text = text.split(archive.archivePath).join(target.archive.archivePath);
				if (target.sqlite)
					text = text
						.split(target.sqlite.databasePath)
						.join(target.path.match(/^(.+?\.(?:sqlite3?|db3?))/i)?.[1] ?? target.sqlite.databasePath);
				text = text || "No matches found";
				text = filterTargetLineRanges(text, target, contextBefore, contextAfter);
				const outputGroups = groupSearchOutput(text);
				if (skip > 0)
					groups.push(
						...outputGroups.map((group) => ({
							targetPath: target.path,
							virtual: isVirtualSearchTarget(target),
							group,
						})),
					);
				else if (outputGroups.length > 0) {
					const hadMore = outputGroups.length > remaining;
					text = formatSearchGroups(outputGroups, remaining);
					if (hadMore) {
						text += `\n\n${continuationHint(limit, skip)}`;
						pageFullWithMore = true;
					}
					remaining -= Math.min(remaining, outputGroups.length);
				} else if (text && text !== "No matches found") {
					remaining--;
				} else text = "No matches found";
				if (skip === 0) results.push({ content: [{ type: "text" as const, text }], details: undefined });
				continue;
			}
			if (
				targets.length > 1 &&
				(await fsStat(await resolveToCwdAsync(target.path, executionCwd))
					.then(() => false)
					.catch(() => true))
			) {
				skippedMissingPaths.push(target.path);
				results.push({ content: [{ type: "text" as const, text: "No matches found" }], details: undefined });
				continue;
			}
			const rangedText = await searchFileLineRanges(
				target,
				executionCwd,
				params.pattern,
				ignoreCase,
				contextBefore,
				contextAfter,
			);
			if (rangedText !== undefined) {
				let text = applyDefaultSearchContext(rangedText, contextBefore, contextAfter) || "No matches found";
				const result = {
					content: [{ type: "text" as const, text }],
					details: undefined as SearchToolDetails | undefined,
				};
				results.push(result);
				const outputGroups = groupSearchOutput(text);
				if (skip > 0)
					groups.push(...outputGroups.map((group) => ({ targetPath: target.path, virtual: false, group })));
				else if (!isSingleFileSearch && outputGroups.length > 0) {
					const hadMore = outputGroups.length > remaining;
					text = formatSearchGroups(outputGroups, remaining);
					if (hadMore) {
						result.details = fileLimitDetails(limit);
						pageFullWithMore = true;
					}
					remaining -= Math.min(remaining, outputGroups.length);
					result.content = [{ type: "text", text }];
				}
				continue;
			}
			const result = await grepDefinition.execute(
				toolCallId,
				{
					pattern: params.pattern,
					path: target.path,
					glob: target.glob,
					ignoreCase,
					literal: false,
					context: searchContext,
					maxCountPerFile: isSingleFileSearch ? limit : MULTI_FILE_PER_FILE_MATCHES,
					limit: INTERNAL_SKIP_LIMIT,
					gitignore: params.gitignore,
				},
				signal,
				onUpdate,
				ctx as never,
			);
			results.push(result);
			if (result.details?.matchLimitReached) internalSearchCapped = true;
			let text = result.content
				.map((item) => (item.type === "text" ? item.text : undefined))
				.filter((text): text is string => typeof text === "string")
				.join("\n");
			text = filterSearchOutputByLineRange(text, target.lineRanges, contextBefore, contextAfter);
			if (text !== "No matches found")
				text = applyDefaultSearchContext(text, contextBefore, contextAfter) || "No matches found";
			const outputGroups = groupSearchOutput(text);
			if (skip > 0)
				groups.push(...outputGroups.map((group) => ({ targetPath: target.path, virtual: false, group })));
			else if (!isSingleFileSearch && outputGroups.length > 0) {
				const hadMore = outputGroups.length > remaining;
				text = formatSearchGroups(outputGroups, remaining);
				if (hadMore) {
					result.details = { ...(result.details ?? {}), ...fileLimitDetails(limit) };
					pageFullWithMore = true;
				}
				remaining -= Math.min(remaining, outputGroups.length);
			}
			result.content = [{ type: "text", text }];
		}

		const details: SearchToolDetails = {};
		for (const result of results) {
			if (result.details?.truncation) details.truncation = result.details.truncation;
			if (result.details?.matchLimitReached) details.matchLimitReached = result.details.matchLimitReached;
			if (hasFileLimit(result.details)) markFileLimit(details, limit);
			if (result.details?.linesTruncated) details.linesTruncated = true;
		}

		if (skip > 0) {
			const renderedPages: string[] = [];
			let remainingMatches = limit;
			for (const item of groups.slice(skip)) {
				if (remainingMatches <= 0) break;
				const raw = formatSearchGroups([item.group], 1);
				remainingMatches--;
				if (raw)
					renderedPages.push(
						item.virtual ? raw : await cwdRelativeSearchOutput(raw, executionCwd, item.targetPath),
					);
			}
			const hasMorePages = groups.slice(skip + limit).length > 0;
			const cappedBeforeRequestedPage = internalSearchCapped && skip >= groups.length;
			const capNotice = internalSearchCapped && !hasMorePages ? `\n\n${internalCapHint()}` : "";
			const output = `${renderedPages.join("\n\n") || `No more results (skip=${skip})`}${hasMorePages ? `\n\n${continuationHint(limit, skip)}` : ""}${capNotice}`;
			if (hasMorePages || cappedBeforeRequestedPage || capNotice) markFileLimit(details, limit);
			const truncation = truncateHead(output, { maxLines: Number.MAX_SAFE_INTEGER });
			let content = truncation.content;
			if (truncation.truncated) {
				details.truncation = truncation;
				content += `\n\n[${formatSize(DEFAULT_MAX_BYTES)} combined output limit reached]`;
			}
			return {
				content: [{ type: "text", text: content }],
				details: buildSearchDetails(details, content, executionCwd, scopePath, skippedMissingPaths),
			};
		}

		if (results.length === 1) {
			const result = results[0]!;
			let text = result.content
				.map((item) => (item.type === "text" ? item.text : undefined))
				.filter((value): value is string => typeof value === "string")
				.join("\n");
			text = filterTargetLineRanges(text, targets[0], contextBefore, contextAfter);
			if (!isVirtualSearchTarget(targets[0]) && text !== "No matches found")
				text = applyDefaultSearchContext(text, contextBefore, contextAfter) || "No matches found";
			const skipNotice = singleFileSkipIgnored
				? "\n\n[skip is ignored for single-file search; refine the pattern/path or search a directory to page matching files.]"
				: "";
			if (isSingleFileSearch && text !== "No matches found")
				text = formatSearchGroups(groupSearchOutput(text), limit, limit);
			if (text && text !== "No matches found") {
				const renderedText = isVirtualSearchTarget(targets[0])
					? text
					: await cwdRelativeSearchOutput(text, executionCwd, targets[0]?.path ?? ".");
				const pagedText = `${hasFileLimit(result.details) ? `${renderedText}\n\n${continuationHint(limit, skip)}` : renderedText}${skipNotice}`;
				const truncation = truncateHead(pagedText, { maxLines: Number.MAX_SAFE_INTEGER });
				if (truncation.truncated)
					return {
						...result,
						content: [
							{
								type: "text",
								text: `${truncation.content}\n\n[${formatSize(DEFAULT_MAX_BYTES)} combined output limit reached]`,
							},
						],
						details: buildSearchDetails(
							{ ...(result.details ?? {}), truncation },
							truncation.content,
							executionCwd,
							scopePath,
							skippedMissingPaths,
						),
					};
				return {
					...result,
					content: [{ type: "text", text: pagedText }],
					details: buildSearchDetails(result.details, pagedText, executionCwd, scopePath, skippedMissingPaths),
				};
			}
			return {
				...result,
				details: buildSearchDetails(
					result.details,
					text || "No matches found",
					executionCwd,
					scopePath,
					skippedMissingPaths,
				),
			};
		}

		const renderedResults = await Promise.all(
			results.map(async (result, index) => {
				let text = result.content
					.map((item) => (item.type === "text" ? item.text : undefined))
					.filter((value): value is string => typeof value === "string" && value.length > 0)
					.join("\n");
				text = filterTargetLineRanges(text, targets[index], contextBefore, contextAfter);
				if (!isVirtualSearchTarget(targets[index]) && text !== "No matches found")
					text = applyDefaultSearchContext(text, contextBefore, contextAfter);
				if (!text || text === "No matches found") return `# ${targets[index]?.path ?? "."}\n${text}`;
				return isVirtualSearchTarget(targets[index])
					? text
					: await cwdRelativeSearchOutput(text, executionCwd, targets[index]?.path ?? ".");
			}),
		);
		const content = dedupeRenderedSearchOutput(
			`${renderedResults.join("\n\n")}${skippedMissingPaths.length > 0 ? `\n\n[Skipped missing paths: ${skippedMissingPaths.join(", ")}]` : ""}${pageFullWithMore ? `\n\n${continuationHint(limit, skip)}` : ""}${internalSearchCapped && !pageFullWithMore ? `\n\n${internalCapHint()}` : ""}`,
		);
		if (pageFullWithMore || internalSearchCapped) markFileLimit(details, limit);
		const truncation = truncateHead(content, { maxLines: Number.MAX_SAFE_INTEGER });
		let output = truncation.content;
		if (truncation.truncated) {
			details.truncation = truncation;
			output += `\n\n[${formatSize(DEFAULT_MAX_BYTES)} combined output limit reached]`;
		}
		return {
			content: [{ type: "text", text: output }],
			details: buildSearchDetails(details, output, executionCwd, scopePath, skippedMissingPaths),
		};
	};
	return withBuiltinToolBlockRenderers<ToolDefinition<typeof searchSchema, SearchToolDetails | undefined>>({
		...withoutBlockRenderers(grepDefinition),
		name: "search",
		label: "search",
		description:
			'Search file contents with a regex across files, directories, globs, and internal URLs, including history:// for past sessions, or wait for a history:// read or search that continued in the background with only action: "wait", id, and optional budgetMs.',
		promptSnippet: searchToolSystemPromptContribution.snippet,
		promptGuidelines: [...searchToolSystemPromptContribution.guidelines],
		...experimentalToolSamplingProperty(),
		parameters: searchSchema,
		prepareArguments: prepareSearchInput,
		async execute(toolCallId, rawInput, signal, onUpdate, ctx?: ExtensionContext) {
			const input = prepareSearchInput(rawInput);
			if (!isPlainObject(input))
				throw new Error("Invalid search call: pattern is required; id and budgetMs require action wait");
			if (input.action !== undefined)
				return asSearchResult(await waitForHistoryTask(options?.historyTasks?.(), input, signal));
			const { wait, ...params } = input;
			if (typeof params.pattern !== "string")
				throw new Error("Invalid search call: pattern is required; id and budgetMs require action wait");
			// Whether the search reads session history is decided from its paths as the search resolves them, so a
			// quoted or joined history URL counts and a local file whose name holds "history://" doesn't; the search then
			// searches the targets it was routed by. A path that starts with the URL resolves to it, so only the others
			// are resolved here.
			const resolved =
				!namesHistoryUrl(params.paths) &&
				(typeof params.paths === "string" ? [params.paths] : (params.paths ?? [])).some((path) =>
					path.includes("history://"),
				)
					? await normalizeSearchTargets(params.paths, ctx?.cwd || cwd)
					: undefined;
			const history =
				resolved === undefined
					? namesHistoryUrl(params.paths)
					: resolved.some((target) => target.internal?.startsWith("history://"));
			const search = (callSignal: AbortSignal | undefined) =>
				runSearch(toolCallId, params, callSignal, onUpdate, ctx, resolved);
			const registry = history ? options?.historyTasks?.() : undefined;
			if (!registry) {
				// Without the session's history tasks, a history search still takes its place among the process's searches.
				return history
					? runAsHistorySearch(signal, DEFAULT_HISTORY_BUDGET.timeMs, () => search(signal))
					: search(signal);
			}
			return asSearchResult(
				await registry.run({
					kind: "search",
					subject: `/${params.pattern}/ in ${typeof params.paths === "string" ? params.paths : (params.paths ?? []).join(", ")}`,
					wait,
					signal,
					run: (callSignal) => search(callSignal),
				}),
			);
		},
	});
}

export function createSearchTool(cwd: string, options?: SearchToolOptions): AgentTool<typeof searchSchema> {
	return wrapToolDefinition(createSearchToolDefinition(cwd, options));
}
