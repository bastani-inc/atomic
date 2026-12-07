/**
 * history:// reads the session history of the current project through its configured SessionStore.
 *
 *   history://                     what is available
 *   history://sessions             recent sessions, newest first
 *   history://sessions/<id>        one session: its transcript, or an outline when it is too long to read whole
 *   history://sessions/<id>:N-M    entries N to M of one session
 *
 * Query parameters: `limit=N` (at most 200) and `offset=N` page a listing or a multi-record search, so every record is
 * reachable; `project=all|<path>` on sessions widens the scope beyond the current project; `cursor=` continues a read
 * or search where an earlier one stopped.
 *
 * Every read and search has a byte, row and time budget. One that runs out stops cleanly and says what it covered and
 * which URL continues it.
 */

import { createSessionCwdMatcherAsync } from "../../utils/canonical-path.ts";
import { resolvePath } from "../../utils/paths.ts";
import type { SessionEntry } from "../session-manager-types.ts";
import { isCanonicalTime } from "../storage/session/session-pages.js";
import { isSearchQueryShapeError } from "../storage/session/session-search-index.js";
import type {
	SessionMatchVerdict,
	SessionPageMatch,
	SessionPagePosition,
	SessionRecordHeader,
	SessionStore,
	SessionSummary,
} from "../storage/session/types.js";
import { queueSessionIndexing } from "./history-indexing-queue.ts";
import { indexLiterals, isMultilineSearchPattern, type LiteralQuery } from "./history-literals.js";
import {
	compareCreated,
	compareFrozen,
	HistorySearchPositions,
	sessionPosition,
	unpackIds,
	withoutSearchPosition,
} from "./history-search-position.js";
import { expandSearchUrl, frozenClocks, searchPosition } from "./history-search-wire.js";
import {
	type BudgetStop,
	cutTextToUtf8Bytes,
	DEFAULT_HISTORY_BUDGET,
	formatReadCursor,
	formatSearchCursor,
	HISTORY_TEXT_FORMAT,
	type HistoryBudget,
	HistoryCallBudget,
	historyCallBound,
	historyTaskDeadline,
	isHistoryDeadlineError,
	lineBytes,
	MAX_MATCHES_PER_SESSION,
	MULTILINE_WINDOW_NOTE,
	mergeSeqRanges,
	NOTE_RESERVE_BYTES,
	oneLine,
	outlineSession,
	rangeText,
	readSessionRanges,
	readWholeOrOutline,
	type SearchResume,
	type SeqCursor,
	type SeqRange,
	type SessionPlace,
	type SessionSearchResult,
	searchSession,
	selectRegexEngine,
	stopText,
	UNINDEXED_NOTE_MIN_ENTRIES,
	UNNARROWED_PATTERN_NOTE,
	unindexedNote,
} from "./history-session.js";
import { entryLines, timestamp, transcriptHeaderLines } from "./history-transcript.js";
import { mergeReadRanges, splitReadLineSelector } from "./read-selectors.ts";
import {
	historyNoteWindows,
	type InternalReadSelection,
	type InternalResourceRouter,
	type InternalSearchRequest,
	normalizeSearchPattern,
} from "./resource-selectors.ts";
import { splitLineRangeSelector } from "./search-line-ranges.ts";

export type { HistoryBudget } from "./history-session.js";

/**
 * What a search on `store` says about its search index, if anything: that the index can't narrow the pattern, or how
 * many entries it scanned because the index doesn't cover them yet. Each session it scanned many such entries of
 * (`scanned`, by session id) is asked to be indexed next, and a search of one session says when this process is
 * indexing it now.
 */
function searchIndexNote(
	store: SessionStore | undefined,
	prefilter: LiteralQuery | undefined,
	multiline: boolean,
	scanned: ReadonlyMap<string, number>,
	one: boolean,
): string | undefined {
	if (store?.searchIndex === undefined || multiline) return undefined;
	if (prefilter === undefined) return UNNARROWED_PATTERN_NOTE;
	let entries = 0;
	let sessions = 0;
	let indexingNow = false;
	for (const [sessionId, count] of scanned) {
		if (count === 0) continue;
		entries += count;
		sessions++;
		if (count >= UNINDEXED_NOTE_MIN_ENTRIES) indexingNow = queueSessionIndexing(store, sessionId) || indexingNow;
	}
	if (entries < UNINDEXED_NOTE_MIN_ENTRIES) return undefined;
	return unindexedNote(entries, sessions, one && indexingNow);
}

/** The widest note {@link searchIndexNote} can return for a search of one session or of many. */
function widestSearchIndexNote(prefilter: LiteralQuery | undefined, one: boolean): string {
	if (prefilter === undefined) return UNNARROWED_PATTERN_NOTE;
	const widest = Number.MAX_SAFE_INTEGER;
	const notes = [unindexedNote(widest, one ? 1 : widest, false), ...(one ? [unindexedNote(widest, 1, true)] : [])];
	return notes.reduce((a, b) => (lineBytes(a) >= lineBytes(b) ? a : b));
}

function charged(budget: HistoryCallBudget, line: string): string {
	budget.spend(lineBytes(line));
	return line;
}

/** Subagents inherit their launching session's project store but keep a separate transcript. */
export interface ProjectHistory {
	readonly sessionStore: () => SessionStore | undefined;
}

export interface HistorySources {
	/** The project whose history is visible by default. */
	readonly cwd: string;
	readonly currentSessionId?: string;
	/** The store that holds the current session. */
	readonly sessionStore: () => SessionStore | undefined;
	/** The store that holds the project's other sessions, when it is not the current session's. */
	readonly projectSessionStore?: () => SessionStore | undefined;
	readonly budget?: Partial<HistoryBudget>;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 200;
const LABEL_LIMIT = 120;
const WHOLE_SESSION_ENTRY_LIMIT = 2_000;
const DISCOVERY_TTL_MS = 60_000;
const MAX_PARKED_DISCOVERIES = 16;
const QUERY_KEYS: Readonly<Record<"sessions" | "root", readonly string[]>> = {
	sessions: ["limit", "offset", "project", "cursor", "session", "after"],
	root: ["limit", "offset", "project", "cursor"],
};
const CURSOR = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?$/;

interface HistoryTarget {
	readonly domain?: "sessions";
	readonly id?: string;
	readonly limit: number;
	readonly offset: number;
	/** `undefined` selects the current project, `"all"` every project, anything else is a project directory. */
	readonly project?: string;
	readonly session?: string;
	readonly after?: SessionKey;
	readonly order?: string;
	readonly cursor?: HistoryCursor;
}

interface SessionKey {
	readonly activeMs: number;
	readonly createdMs: number;
	readonly id: string;
}

const SESSION_KEY = /^(-?\d+)\.(-?\d+)(?:\.(.+))?$/s;

function timeMs(text: string): number {
	const ms = Date.parse(text);
	return Number.isNaN(ms) ? 0 : ms;
}

function sessionKey(summary: SessionSummary): SessionKey {
	return { activeMs: timeMs(summary.modifiedAt), createdMs: timeMs(summary.createdAt), id: summary.id };
}

function compareSessionKeys(a: SessionKey, b: SessionKey): number {
	return b.activeMs - a.activeMs || compareCreated(a, b);
}

function sessionKeyText(key: SessionKey, pinned?: string): string {
	return key.id === pinned ? `${key.activeMs}.${key.createdMs}` : `${key.activeMs}.${key.createdMs}.${key.id}`;
}

interface HistoryCursor {
	readonly first: number;
	readonly second: number;
	readonly third: number;
	readonly fourth: number;
}

function cursorText(cursor: HistoryCursor): string {
	const parts = [cursor.first, cursor.second, cursor.third, cursor.fourth];
	while (parts.length > 1 && parts.at(-1) === 0) parts.pop();
	return parts.join(".");
}

function positionCursor(target: HistoryTarget): string | undefined {
	return target.cursor !== undefined && target.cursor.first > 0 ? cursorText(target.cursor) : undefined;
}

interface ParkedDiscovery {
	readonly iterator: AsyncIterator<SessionSummary>;
	readonly controller: AbortController;
	readonly items: { readonly summary: SessionSummary; readonly key: SessionKey }[];
	pending?: Promise<IteratorResult<SessionSummary>>;
	timer?: ReturnType<typeof setTimeout>;
}

function closeDiscovery(discovery: ParkedDiscovery): void {
	clearTimeout(discovery.timer);
	discovery.controller.abort();
	void (async () => discovery.iterator.return?.())().catch(() => {});
}

const parkedDiscoveries = new WeakMap<SessionStore, Map<string, ParkedDiscovery>>();

const HISTORY_URL = /^history:\/\/([^/?#]*)(?:\/([^?#]*))?(?:\?([^#]*))?$/;

export const HISTORY_HELP = [
	"history:// reads and searches this project's past sessions, whatever storage backs them.",
	"  history://sessions                  recent sessions, newest first (?limit=N up to 200, ?offset=N to page)",
	"  history://sessions/<id>             one session's transcript, or an outline of a long one",
	"  history://sessions/<id>:N-M         entries N to M of one session",
	'Search any of them with the search tool, e.g. paths "history://sessions" or "history://"; a session match',
	"is labelled with its URL and entry number, which reads back with :N-N, and context lines may cross neighbouring",
	"entries, each line shown once. A search covers one page of records (25 by default; on a store with a search index,",
	"sessions the index shows cannot match are passed over without counting) and shows at most 10 matches per session,",
	"or as many as fit when it searches one session; a read or search that stops early says what it covered and the",
	"?cursor= URL that continues it.",
	"Where the search index covers a session, a search reads only the entries that can match. A search that reads many",
	"entries the index doesn't cover yet says so; a session it searches, or that is opened, is indexed next in the",
	"background. With a shell, `atomic storage index` indexes the rest of the history now, and `atomic storage status`",
	"shows coverage.",
	"Sessions of other projects appear only with ?project=all or ?project=<dir>; use that only when the user asks.",
].join("\n");

function parseTarget(url: string): HistoryTarget {
	const match = HISTORY_URL.exec(url);
	if (!match) throw new Error(`Invalid history URL: ${url}`);
	const [, domainText = "", idText, queryText] = match;
	if (domainText !== "" && domainText !== "sessions")
		throw new Error(`Unknown history resource: ${domainText}; use history://sessions`);
	const domain = domainText === "" ? undefined : domainText;
	if (domain === undefined && idText) throw new Error(`Unknown history resource: ${idText}`);
	const params = new URLSearchParams(queryText ?? "");
	const allowed = QUERY_KEYS[domain ?? "root"];
	for (const key of params.keys())
		if (!allowed.includes(key) && !(domain && !idText && key === "order"))
			throw new Error(`Unsupported history query parameter: ${key}; supported: ${allowed.join(", ")}`);
	const limitText = params.get("limit");
	const limit = limitText === null ? DEFAULT_LIMIT : Number.parseInt(limitText, 10);
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT)
		throw new Error(`history limit must be between 1 and ${MAX_LIMIT}: ${limitText}; page further with ?offset=N`);
	const offsetText = params.get("offset");
	const offset = offsetText === null ? 0 : Number.parseInt(offsetText, 10);
	if (!Number.isInteger(offset) || offset < 0) throw new Error(`history offset must be 0 or more: ${offsetText}`);
	const project = params.get("project") ?? undefined;
	if (project === "") throw new Error("history project must be 'all' or a directory");
	const session = params.get("session") ?? undefined;
	if (session === "") throw new Error("history session must be a session id");
	const afterText = params.get("after");
	const afterMatch = afterText === null ? undefined : SESSION_KEY.exec(afterText);
	const afterId = afterMatch?.[3] ?? session;
	if (afterText !== null && (!afterMatch || afterId === undefined))
		throw new Error(`history after must be the position a session search gave: ${afterText}`);
	const cursorText = params.get("cursor");
	const cursorMatch = cursorText === null ? undefined : CURSOR.exec(cursorText);
	if (cursorText !== null && !cursorMatch)
		throw new Error(
			`history cursor must be N, N.M, N.M.K or N.M.K.L, as a read or search that stopped early gave it: ${cursorText}`,
		);
	return {
		domain,
		...(idText ? { id: decodeURIComponent(idText) } : {}),
		limit,
		offset,
		order: searchPosition(params.get("order"), domain),
		...(project === undefined ? {} : { project }),
		...(session === undefined ? {} : { session }),
		...(afterMatch && afterId !== undefined
			? { after: { activeMs: Number(afterMatch[1]), createdMs: Number(afterMatch[2]), id: afterId } }
			: {}),
		...(cursorMatch
			? {
					cursor: {
						first: Number(cursorMatch[1]),
						second: Number(cursorMatch[2] ?? 0),
						third: Number(cursorMatch[3] ?? 0),
						fourth: Number(cursorMatch[4] ?? 0),
					},
				}
			: {}),
	};
}

/** The lines `history://sessions/<id>` shows for `entries`, in the form a transcript search returns them. */
export function transcriptEntryLines(entries: readonly SessionEntry[]): string[] {
	return entries.flatMap(entryLines);
}

function sessionLabel(summary: SessionSummary): string {
	return summary.name ? oneLine(summary.name, LABEL_LIMIT) : oneLine(summary.firstMessage, LABEL_LIMIT);
}

function withQuery(base: string, parts: readonly (string | undefined)[], ranges?: readonly SeqRange[]): string {
	const query = parts.filter((part) => part !== undefined).join("&");
	return `${base}${query ? `?${query}` : ""}${ranges && ranges.length > 0 ? `:${rangeText(ranges)}` : ""}`;
}

/** The line that ends a search of one session whose byte budget ran out among one entry's matching lines. */
function moreInEntryLine(
	id: string,
	target: HistoryTarget,
	more: { readonly seq: number; readonly lines: number; readonly line: number },
): string {
	// Reads the entry from the first of those lines on.
	const read = sessionUrl(id, target, formatReadCursor(more.seq, more.line, 0), [{ start: more.seq, end: more.seq }]);
	return `${sessionUrl(id, target)}:0: [+${more.lines} more in entry ${more.seq}; read ${read} for them]`;
}

/**
 * The bytes a search of one session keeps for {@link moreInEntryLine}: the widest one, unless that would take more than
 * a stop line's usual share, as with a long `?project=`; the line is then shown only where it fits.
 */
function moreInEntryReserve(id: string, target: HistoryTarget): number {
	const widest = Number.MAX_SAFE_INTEGER;
	const bytes = lineBytes(moreInEntryLine(id, target, { seq: widest, lines: widest, line: widest }));
	return bytes <= NOTE_RESERVE_BYTES ? bytes : 0;
}

/** A link that reads back in the same scope as the view it came from. */
function sessionUrl(id: string, target: HistoryTarget, cursor?: string, ranges?: readonly SeqRange[]): string {
	return withQuery(
		`history://sessions/${id}`,
		[
			target.project === undefined ? undefined : `project=${encodeURIComponent(target.project)}`,
			cursor === undefined ? undefined : `cursor=${cursor}`,
		],
		ranges,
	);
}

function pageUrl(
	target: HistoryTarget,
	offset: number,
	cursor?: string,
	ranges?: readonly SeqRange[],
	pinned?: string,
	after?: SessionKey,
): string {
	const params = new URLSearchParams();
	if (offset > 0) params.set("offset", String(offset));
	if (target.limit !== DEFAULT_LIMIT) params.set("limit", String(target.limit));
	if (target.project !== undefined) params.set("project", target.project);
	if (pinned !== undefined) params.set("session", pinned);
	if (cursor !== undefined) params.set("cursor", cursor);
	if (after !== undefined) params.set("after", sessionKeyText(after, pinned));
	const query = params.toString();
	return `history://sessions${query ? `?${query}` : ""}${ranges && ranges.length > 0 ? `:${rangeText(ranges)}` : ""}`;
}

function skippedClauses(seq: number | undefined, where = ""): readonly string[] {
	return seq === undefined
		? [""]
		: [
				`; entry ${seq}${where} not searched: the pattern ran past the time budget on it`,
				`; entry ${seq}${where} not searched`,
			];
}

/**
 * What a search of one session searched from entry `from` until it stopped at `resume`: every entry before
 * `resume.seq`, and part of `resume.seq` when it stopped inside that entry, among its matches or its lines.
 */
function searchedEntriesText(from: number, resume: SearchResume, lastSeq: number): string {
	const known = Number.isFinite(lastSeq) && lastSeq > 0;
	const total = known ? ` of ${lastSeq}` : "";
	const done = known ? Math.min(lastSeq, resume.seq - 1) : resume.seq - 1;
	const partial = resume.matchIndex > 0 || (resume.lineOffset ?? 0) > 0;
	if (done >= from)
		return `searched entries ${from}-${done}${total}${partial ? ` and part of entry ${resume.seq}` : ""}`;
	if (partial) return `searched part of entry ${resume.seq}${total}`;
	return `searched no entries from entry ${from}${total}`;
}

/** Whether a search stopped at `resume` has nothing left: it is past the session's last entry or the asked ranges. */
function resumesPastEnd(resume: SearchResume, lastSeq: number, ranges: readonly SeqRange[] | undefined): boolean {
	return (
		(resume.lineOffset ?? 0) === 0 &&
		resume.matchIndex === 0 &&
		(resume.seq > lastSeq ||
			(ranges !== undefined && !mergeSeqRanges(ranges).some((range) => range.end >= resume.seq)))
	);
}

function linesBytes(lines: readonly string[]): number {
	return lines.reduce((sum, line) => sum + lineBytes(line), 0);
}

function fittingLine(make: (clause: string) => string, clauses: readonly string[], room: number): string {
	const lines = clauses.map(make);
	return lines.find((line) => lineBytes(line) <= room) ?? lines[0]!;
}

function exactLineSuffix(selection: InternalReadSelection): string {
	const ranges =
		selection.ranges !== undefined && selection.ranges.length > 0
			? mergeReadRanges(selection.ranges, Number.POSITIVE_INFINITY, selection.raw !== true)
			: selection.offset !== undefined
				? [
						{
							start: selection.offset,
							end:
								selection.limit === undefined
									? Number.POSITIVE_INFINITY
									: selection.offset + selection.limit - 1,
						},
					]
				: [];
	if (ranges.length === 0) return "";
	return `:${ranges.map((range) => `${range.start}-${Number.isFinite(range.end) ? range.end : ""}`).join(",")}`;
}

function lineSuffix(selection: InternalReadSelection): string {
	if (selection.ranges !== undefined && selection.ranges.length > 0)
		return `:${selection.ranges.map((range) => `${range.start}-${range.end ?? ""}`).join(",")}${selection.raw ? ":raw" : ""}`;
	if (selection.offset === undefined) return selection.raw ? ":raw" : "";
	const end = selection.limit === undefined ? "" : String(selection.offset + selection.limit - 1);
	return `:${selection.offset}-${end}${selection.raw || end !== "" ? ":raw" : ""}`;
}

function entrySuffix(selection: InternalReadSelection): string {
	const ranges =
		selection.ranges !== undefined && selection.ranges.length > 0
			? selection.ranges
			: selection.offset !== undefined
				? [
						{
							start: selection.offset,
							...(selection.limit === undefined ? {} : { end: selection.offset + selection.limit - 1 }),
						},
					]
				: [];
	const text = ranges.map((range) => `${range.start}-${range.end ?? ""}`).join(",");
	return `${text === "" ? "" : `:${text}`}${selection.raw ? ":raw" : ""}`;
}

function windowText(total: number, offset: number, shown: number): string {
	return shown === 0 ? `none of ${total}` : `${offset + 1}-${offset + shown} of ${total}`;
}

function urlWithCursor(url: string, cursor: string | undefined): string {
	const match = HISTORY_URL.exec(url);
	if (!match) return url;
	const [, domainText = "", idText, queryText] = match;
	const params = new URLSearchParams(queryText ?? "");
	if (cursor === undefined) params.delete("cursor");
	else params.set("cursor", cursor);
	const query = params.toString();
	return `history://${domainText}${idText ? `/${idText}` : ""}${query ? `?${query}` : ""}`;
}

type LineSource = Iterable<string> | AsyncIterable<string>;

interface LineStop {
	readonly reason: BudgetStop;
	readonly kind: "before" | "inside" | "after";
	readonly line: number;
	readonly char: number;
}

const LINE_PACE_EVERY = 256;

async function selectLines(
	url: string,
	lines: LineSource,
	selection: InternalReadSelection,
	cursor: { readonly line: number; readonly char: number } | undefined,
	budget: HistoryCallBudget,
): Promise<string> {
	const exact = selection.raw === true || cursor !== undefined;
	const ranges =
		selection.ranges !== undefined && selection.ranges.length > 0
			? mergeReadRanges(selection.ranges, Number.POSITIVE_INFINITY, !exact)
			: undefined;
	const start = Math.max(1, cursor?.line ?? selection.offset ?? 1);
	const selectionEnd =
		ranges !== undefined
			? (ranges.at(-1)?.end ?? 0)
			: selection.limit === undefined
				? Number.POSITIVE_INFINITY
				: start + selection.limit - 1;
	let rangeIndex = 0;
	const picks = (lineNum: number): boolean => {
		if (ranges === undefined) return lineNum >= start && lineNum <= selectionEnd;
		while (rangeIndex < ranges.length && ranges[rangeIndex]!.end < lineNum) rangeIndex++;
		const range = ranges[rangeIndex];
		return range !== undefined && lineNum >= range.start;
	};
	const timeUp = () => budget.remainingMs() <= 0;
	const out: string[] = [];
	let total = 0;
	let counted = true;
	let firstNumber: number | undefined;
	let lastNumber: number | undefined;
	let lastEmittedNumber: number | undefined;
	let stop: LineStop | undefined;
	for await (const fullLine of lines) {
		total++;
		if (total % LINE_PACE_EVERY === 0) await budget.pace();
		if (stop !== undefined && stop.reason === "time") {
			counted = false;
			break;
		}
		if (stop !== undefined && timeUp()) {
			counted = false;
			break;
		}
		if (!picks(total)) {
			if (stop === undefined && lastNumber !== undefined && total > selectionEnd) break;
			continue;
		}
		lastNumber = total;
		if (stop !== undefined) continue;
		if (cursor !== undefined && total < cursor.line) continue;
		if (out.length > 0 && timeUp()) {
			stop = { reason: "time", kind: "before", line: total, char: 0 };
			continue;
		}
		firstNumber ??= total;
		const charOffset = cursor !== undefined && total === cursor.line ? cursor.char : 0;
		const text = charOffset > 0 ? fullLine.slice(charOffset) : fullLine;
		const size = lineBytes(text);
		if (budget.fits(size)) {
			out.push(text);
			lastEmittedNumber = total;
			budget.spend(size);
			continue;
		}
		if (out.length > 0) {
			stop = { reason: "byte", kind: "before", line: total, char: 0 };
			continue;
		}
		const piece = cutTextToUtf8Bytes(text, Math.max(1, budget.bytesAvailable()));
		out.push(piece);
		lastEmittedNumber = total;
		budget.spend(lineBytes(piece));
		const nextChar = charOffset + piece.length;
		stop =
			nextChar < fullLine.length
				? { reason: "byte", kind: "inside", line: total, char: nextChar }
				: { reason: "byte", kind: "after", line: total, char: 0 };
	}
	if (lastNumber === undefined) {
		if (ranges !== undefined)
			return `Requested line ${selection.ranges![0]!.start} is beyond end of resource (${total} lines total).`;
		if (start > total && (selection.offset !== undefined || cursor !== undefined))
			return `Requested line ${start} is beyond end of resource (${total} lines total).`;
	}
	if (stop === undefined) return out.join("\n");
	const first = firstNumber ?? stop.line;
	const of = counted ? ` of ${total}` : "";
	const lastKnown = counted || total >= selectionEnd ? (lastNumber ?? total) : undefined;
	const reason = stopText(stop.reason);
	const resumeFrom = stop.kind === "after" ? stop.line + 1 : stop.line;
	const activeRanges = (ranges ?? [{ start, end: selectionEnd }])
		.filter((range) => range.end >= resumeFrom)
		.map((range) => ({
			start: Math.max(range.start, resumeFrom),
			end: lastKnown === undefined ? range.end : Math.min(range.end, lastKnown),
		}))
		.filter((range) => range.start <= range.end);
	const rangeSuffix = activeRanges
		.map((range) => `${range.start}-${Number.isFinite(range.end) ? range.end : ""}`)
		.join(",");
	const nextLine = activeRanges[0]?.start ?? resumeFrom;
	if (stop.kind === "before")
		out.push(
			`[read lines ${first}-${lastEmittedNumber ?? Math.max(first, stop.line - 1)}${of}; ${reason}; continue with ${urlWithCursor(url, String(nextLine))}:${rangeSuffix}]`,
		);
	else if (stop.kind === "inside")
		out.push(
			`[read line ${stop.line}${of}; ${reason}; continue with ${urlWithCursor(url, `${stop.line}.${stop.char}`)}:${rangeSuffix}]`,
		);
	else if (rangeSuffix !== "" && (lastKnown === undefined || stop.line < lastKnown))
		out.push(
			`[read lines ${first}-${stop.line}${of}; ${reason}; continue with ${urlWithCursor(url, String(nextLine))}:${rangeSuffix}]`,
		);
	return out.join("\n");
}

function normalizeInlineReadSelection(
	url: string,
	selection: InternalReadSelection,
): { readonly url: string; readonly selection: InternalReadSelection } {
	if (selection.ranges !== undefined || selection.offset !== undefined || selection.raw) return { url, selection };
	const split = splitReadLineSelector(url);
	if (split.path === url && !split.raw) return { url, selection };
	return {
		url: split.path,
		selection: {
			...selection,
			...(split.ranges === undefined ? {} : { ranges: split.ranges }),
			...(split.offset === undefined ? {} : { offset: split.offset }),
			...(split.limit === undefined ? {} : { limit: split.limit }),
			...(split.raw ? { raw: true } : {}),
		},
	};
}

function normalizeInlineSearchRequest(
	url: string,
	request: InternalSearchRequest,
): { readonly url: string; readonly request: InternalSearchRequest } {
	if (request.ranges !== undefined) return { url, request };
	const split = splitLineRangeSelector(url);
	if (split.lineRanges === undefined) return { url, request };
	return { url: split.path, request: { ...request, ranges: split.lineRanges } };
}

/**
 * `items` in the order a search position gives (`s.` a list of ids, `v` frozen clocks, `c` creation), or newest activity
 * first without one: only the listed ids with an `s.` position.
 */
function orderedKeys<T extends { readonly key: SessionKey }>(
	items: readonly T[],
	order: string | undefined,
): { readonly items: T[]; readonly compare: typeof compareSessionKeys } {
	const ranks = order?.startsWith("s.") ? new Map(unpackIds(order.slice(2)).map((id, i) => [id, i])) : undefined;
	const clocks = order?.startsWith("v") ? frozenClocks(order) : undefined;
	const compare = ranks
		? (a: SessionKey, b: SessionKey) => ranks.get(a.id)! - ranks.get(b.id)!
		: clocks
			? (a: SessionKey, b: SessionKey) => compareFrozen(clocks, a, b)
			: order === "c"
				? compareCreated
				: compareSessionKeys;
	const kept = ranks ? items.filter(({ key }) => ranks.has(key.id)) : [...items];
	kept.sort((a, b) => compare(a.key, b.key));
	return { items: kept, compare };
}

/** The ISO 8601 text of `ms` in the one form a store's page order holds for, if it has one. */
function pageTime(ms: number): string | undefined {
	if (!Number.isSafeInteger(ms)) return undefined;
	const date = new Date(ms);
	if (Number.isNaN(date.getTime())) return undefined;
	const text = date.toISOString();
	return isCanonicalTime(text) ? text : undefined;
}

function pagePosition(key: SessionKey): SessionPagePosition | undefined {
	const modifiedAt = pageTime(key.activeMs);
	const createdAt = pageTime(key.createdMs);
	return modifiedAt === undefined || createdAt === undefined ? undefined : { modifiedAt, createdAt, id: key.id };
}

function positionKey(position: SessionPagePosition): SessionKey {
	return { activeMs: timeMs(position.modifiedAt), createdMs: timeMs(position.createdAt), id: position.id };
}

/** A session a multi-session search searches, at its place in the order of the sessions in scope. */
interface WindowSession {
	readonly id: string;
	/** Where a continuation after this session starts: the session's key, or for a resumed session the one before it. */
	readonly key: SessionKey | undefined;
	readonly place: number;
	/** With the search index choosing the sessions: false when it does not cover the session through its last entry. */
	readonly indexed?: boolean;
}

/** The sessions one multi-session search call searches, and the part of the order its choice passed over. */
interface SessionWindow {
	/** The sessions in scope, the current session left out. */
	readonly total: number;
	/** The place of the window's first session: the resumed session's slot when it resumes in one. */
	readonly offset: number;
	readonly sessions: readonly WindowSession[];
	/** Whether the first session is the one a continuation resumes in. */
	readonly pinned: boolean;
	/** The place after the last session the choice passed over; the window ends there when every session is searched. */
	readonly end: number;
	/** Where a continuation from `end` starts after. */
	readonly endKey: SessionKey | undefined;
	/** Whether the search index chose the sessions, so the places between them were ruled out. */
	readonly filtered: boolean;
	/** Every key of the scope in order, when the choice read them all: the source of a first page's search position. */
	readonly keys?: readonly SessionKey[];
}

/** A window choice that stopped while listing sessions, with the session a continuation resumes in. */
interface WindowStop {
	readonly stopped: { readonly reason: BudgetStop; readonly scanned: number; readonly cursor: string };
	readonly pin: string | undefined;
}

/** Scopes of at most this many sessions are chosen from every key, so a first page can offer a search position. */
export const KEYS_MODE_SESSIONS = 2_048;
/** The most sessions one call's choice passes over. */
const WINDOW_WALK = 65_536;
/**
 * How long one call's choice of sessions may take: after its first question to the store, it asks again only when the
 * last question's time still fits in what is left. Past it, the call searches what it found and continues after the
 * last session it passed over, so a rare pattern over a large store takes a few quick calls instead of one slow one.
 */
const WINDOW_WALK_MS = 40;
/** Sessions one question to the store about which may hold a match names. */
const MATCH_CHUNK = 256;

/** Why a search URL its call reached only after its time ran out read nothing. */
const OUT_OF_TIME_BEFORE_START = "the time budget ran out before this search started";

export function createHistoryRouter(sources: HistorySources): InternalResourceRouter {
	const limits: HistoryBudget = { ...DEFAULT_HISTORY_BUDGET, ...sources.budget };
	const newBudget = (signal: AbortSignal | undefined, noteBytes?: number) => {
		const deadline = historyTaskDeadline.getStore();
		const timeMs = deadline === undefined ? undefined : Math.max(0, deadline - performance.now());
		const budget = timeMs === undefined ? limits : { ...limits, timeMs, timeLimitMs: timeMs };
		const bound = historyCallBound.getStore();
		if (bound === undefined) return new HistoryCallBudget(budget, signal, noteBytes);
		const leftMs = Math.max(0, bound - performance.now());
		return new HistoryCallBudget(
			{
				...budget,
				timeMs: Math.min(budget.timeMs, leftMs),
				timeLimitMs: Math.min(budget.timeLimitMs ?? Number.POSITIVE_INFINITY, leftMs),
			},
			signal,
			noteBytes,
		);
	};
	const noteBytes = (
		url: string,
		target: HistoryTarget,
		ranges: readonly { readonly start: number; readonly end?: number }[] | undefined,
		searchLabels = 0,
		multiline = false,
		indexNote?: string,
	): number => {
		const widest = Number.MAX_SAFE_INTEGER;
		const selected = ranges?.map((range) => ({ start: range.start, end: range.end ?? widest })) ?? [
			{ start: widest, end: widest },
		];
		const cursor = `${widest}.${widest}.${widest}.${widest}`;
		const sessionId = target.domain === "sessions" ? target.id : undefined;
		const continuation =
			sessionId === undefined
				? `${urlWithCursor(url, cursor)}:${rangeText(selected)}`
				: sessionUrl(sessionId, target, cursor, selected);
		const label = sessionId === undefined ? urlWithCursor(url, undefined) : sessionUrl(sessionId, target);
		return (
			lineBytes(
				`[read up to entry ${widest} of ${widest}; the byte budget ran out; continue with ${continuation}]`,
			) +
			(searchLabels > 0 ? lineBytes(label) : 0) +
			(searchLabels > 1 ? lineBytes(sessionUrl(target.session ?? "", target)) : 0) +
			(searchLabels === 1 && sessionId !== undefined ? moreInEntryReserve(sessionId, target) : 0) +
			(multiline ? lineBytes(`${label}:0: [${MULTILINE_WINDOW_NOTE}]`) : 0) +
			(indexNote !== undefined && searchLabels > 0 ? lineBytes(`${label}:0: [${indexNote}]`) : 0)
		);
	};
	const bounded = (text: string): string => {
		if (Buffer.byteLength(text, "utf8") <= limits.bytes) return text;
		const diagnostic =
			"[History response cannot fit its byte budget; retry the same URL with a larger byte budget or a shorter URL.]";
		return Buffer.byteLength(diagnostic, "utf8") <= limits.bytes ? diagnostic : limits.bytes >= 1 ? "!" : "";
	};

	const projectScope = (target: HistoryTarget): { cwd?: string } =>
		target.project === "all"
			? {}
			: { cwd: target.project === undefined ? sources.cwd : resolvePath(target.project, sources.cwd) };

	const projectStore = (): SessionStore | undefined => sources.projectSessionStore?.() ?? sources.sessionStore();

	/** The store that holds session `id`, or the project's sessions without one. */
	const requireStore = (id?: string): SessionStore => {
		const store = id !== undefined && id === sources.currentSessionId ? sources.sessionStore() : projectStore();
		if (!store) throw new Error("Session history is unavailable: this session has no session store.");
		return store;
	};

	const placeOf = (id: string, store: SessionStore, target: HistoryTarget): SessionPlace => ({
		store,
		sessionId: id,
		urlWith: (query, ranges) => sessionUrl(id, target, query.cursor, ranges),
	});

	async function discoverSessions(
		target: HistoryTarget,
		budget: HistoryCallBudget,
		pin?: string,
		order?: string,
	): Promise<
		| {
				readonly sessions: SessionSummary[];
				readonly keys: SessionKey[];
				readonly compare: typeof compareSessionKeys;
				readonly stopped?: undefined;
		  }
		| {
				readonly sessions?: undefined;
				readonly stopped: { readonly reason: BudgetStop; readonly scanned: number; readonly cursor: string };
		  }
	> {
		const store = requireStore();
		const scope = projectScope(target);
		const keyOf = (cursor: string) => JSON.stringify([scope.cwd ?? null, cursor, pin ?? null]);
		let parkedHere = parkedDiscoveries.get(store);
		if (!parkedHere) {
			parkedHere = new Map<string, ParkedDiscovery>();
			parkedDiscoveries.set(store, parkedHere);
		}
		const byKey = parkedHere;
		const requestKey = target.cursor === undefined ? undefined : keyOf(cursorText(target.cursor));
		let parked = requestKey === undefined ? undefined : byKey.get(requestKey);
		if (parked && requestKey !== undefined) {
			clearTimeout(parked.timer);
			byKey.delete(requestKey);
		}
		if (!parked) {
			const controller = new AbortController();
			const iterable = store.list({ ...scope, withoutSearchText: true, signal: controller.signal });
			parked = { iterator: iterable[Symbol.asyncIterator](), controller, items: [] };
		}
		const active = parked;
		const park = (reason: BudgetStop) => {
			const position = positionCursor(target);
			const cursor = position ?? `0.${active.items.length}`;
			const key = keyOf(position ?? cursorText({ first: 0, second: active.items.length, third: 0, fourth: 0 }));
			const replaced = byKey.get(key);
			if (replaced && replaced !== active) closeDiscovery(replaced);
			byKey.delete(key);
			while (byKey.size >= MAX_PARKED_DISCOVERIES) {
				const oldestKey = byKey.keys().next().value;
				if (oldestKey === undefined) break;
				const oldest = byKey.get(oldestKey)!;
				byKey.delete(oldestKey);
				closeDiscovery(oldest);
			}
			active.timer = setTimeout(() => {
				if (byKey.get(key) !== active) return;
				byKey.delete(key);
				closeDiscovery(active);
			}, DISCOVERY_TTL_MS);
			active.timer.unref?.();
			byKey.set(key, active);
			return { stopped: { reason, scanned: active.items.length, cursor } };
		};
		let progressed = false;
		try {
			for (;;) {
				const reason = budget.spent();
				if (reason && progressed) return park(reason);
				parked.pending ??= parked.iterator.next();
				const next = await budget.race(parked.pending);
				parked.pending = undefined;
				progressed = true;
				if (next.done) break;
				const summary = next.value;
				parked.items.push({ summary, key: sessionKey(summary) });
				budget.takeRows(1);
				if (parked.items.length % 64 === 0) await budget.pace();
			}
		} catch (error) {
			if (isHistoryDeadlineError(error)) return park("time");
			closeDiscovery(parked);
			throw error;
		}
		await budget.pace();
		// Decode only after discovery finishes. An abandoned or waiting listing needs no copy of an earlier order.
		const { items, compare } = orderedKeys(parked.items, order);
		return { sessions: items.map((item) => item.summary), keys: items.map((item) => item.key), compare };
	}

	async function authorizedSession(
		target: HistoryTarget,
		budget: HistoryCallBudget,
	): Promise<{ id: string; header: SessionRecordHeader }> {
		const id = target.id ?? "";
		const header = await budget.race(requireStore(id).readHeader(id));
		if (!header) throw new Error(`Session not found: ${id}`);
		if (id === sources.currentSessionId) return { id, header };
		const { cwd } = projectScope(target);
		if (cwd === undefined || (await budget.race(createSessionCwdMatcherAsync(cwd)(header.cwd))))
			return { id, header };
		throw new Error(
			`Session ${id} belongs to another project. History is limited to the current project unless the user asks for other projects.`,
		);
	}

	async function listSessions(
		target: HistoryTarget,
		selection: InternalReadSelection,
		budget: HistoryCallBudget,
	): Promise<{ readonly text: string; readonly preselected?: true }> {
		const scope =
			target.project === "all" ? "all projects" : target.project === undefined ? "this project" : target.project;
		const store = requireStore();
		const page =
			store.listPage === undefined
				? undefined
				: await budget.race(
						store.listPage({
							...projectScope(target),
							offset: target.offset,
							limit: target.limit,
							summaries: true,
							signal: budget.storeSignal,
						}),
					);
		if (page !== undefined) {
			budget.takeRows(Math.max(1, page.items.length));
			return {
				text: listingText(
					page.total,
					page.items.flatMap((item) => item.summary ?? []),
				),
			};
		}
		const discovered = await discoverSessions(target, budget);
		if (discovered.stopped !== undefined) {
			const suffix = positionCursor(target) === undefined ? lineSuffix(selection) : exactLineSuffix(selection);
			const contUrl = `${pageUrl(target, target.offset, discovered.stopped.cursor)}${suffix}`;
			return {
				text: `# sessions in ${scope}\n[scanned ${discovered.stopped.scanned} sessions so far; ${stopText(discovered.stopped.reason)}; continue with ${contUrl}]`,
				preselected: true,
			};
		}
		const sessions = discovered.sessions;
		return { text: listingText(sessions.length, sessions.slice(target.offset, target.offset + target.limit)) };

		function listingText(total: number, shown: readonly SessionSummary[]): string {
			const next = target.offset + shown.length;
			return [
				`# sessions ${windowText(total, target.offset, shown.length)} in ${scope}, newest first${next < total ? `; next page: ${pageUrl(target, next)}` : ""}`,
				...shown.map((summary) =>
					[
						sessionUrl(summary.id, target),
						timestamp(summary.modifiedAt),
						`${summary.estimated ? "at least " : ""}${summary.messageCount} messages`,
						...(summary.estimated ? ["metadata may be incomplete"] : []),
						...(summary.id === sources.currentSessionId ? ["current session"] : []),
						...(target.project === undefined ? [] : [summary.cwd]),
						sessionLabel(summary),
					].join(" | "),
				),
			].join("\n");
		}
	}

	async function readSession(
		target: HistoryTarget,
		selection: InternalReadSelection,
		budget: HistoryCallBudget,
	): Promise<string> {
		const { id, header } = await authorizedSession(target, budget);
		const place = placeOf(id, requireStore(id), target);
		const headerLines = transcriptHeaderLines(header);
		const cursor: SeqCursor | undefined =
			target.cursor === undefined
				? undefined
				: {
						seq: Math.max(1, target.cursor.first),
						line: target.cursor.second,
						char: target.cursor.third,
					};
		const ranges: SeqRange[] | undefined =
			selection.ranges !== undefined && selection.ranges.length > 0
				? selection.ranges.map((range) => ({ start: range.start, end: range.end ?? Number.MAX_SAFE_INTEGER }))
				: selection.offset !== undefined
					? [
							{
								start: selection.offset,
								end:
									selection.limit === undefined
										? Number.MAX_SAFE_INTEGER
										: selection.offset + selection.limit - 1,
							},
						]
					: undefined;
		if (ranges !== undefined) return readSessionRanges(place, ranges, selection.raw === true, cursor, budget);
		if (cursor !== undefined) {
			if (cursor.line > 0 || cursor.char > 0) {
				return readSessionRanges(
					place,
					[{ start: cursor.seq, end: Number.MAX_SAFE_INTEGER }],
					selection.raw === true,
					cursor,
					budget,
				);
			}
			return outlineSession(
				place,
				headerLines,
				cursor.seq,
				budget,
				target.cursor !== undefined && target.cursor.fourth > 0 ? target.cursor.fourth : undefined,
			);
		}
		return readWholeOrOutline(place, headerLines, budget, WHOLE_SESSION_ENTRY_LIMIT);
	}

	/** The first line of a windowed search, labelled so the search tool keeps it beside matches. */
	function coverage(
		target: HistoryTarget,
		total: number,
		shown: number,
		unreadable: number,
		ranges?: readonly SeqRange[],
		nextPin?: string,
		after?: SessionKey,
		detail = "",
	): string[] {
		const end = target.offset + shown;
		if (target.offset === 0 && end >= total && unreadable === 0) return [];
		return [
			`${pageUrl(target, target.offset)}:0: [searched sessions ${windowText(total, target.offset, shown)}${detail}${unreadable > 0 ? `, ${unreadable} unreadable` : ""}${end < total ? `; continue with ${pageUrl(target, end, undefined, ranges, nextPin, after)}` : ""}]`,
		];
	}

	function stoppedCoverage(
		target: HistoryTarget,
		total: number,
		searched: number,
		unreadable: number,
		reason: BudgetStop,
		continuation: string | undefined,
		where: string,
		detail = "",
	): string {
		return `${pageUrl(target, target.offset)}:0: [searched sessions ${windowText(total, target.offset, searched)}${detail}${unreadable > 0 ? `, ${unreadable} unreadable` : ""}; ${stopText(reason)}${where}${continuation === undefined ? "" : `; continue with ${continuation}`}]`;
	}

	async function searchOneSession(
		id: string,
		target: HistoryTarget,
		request: InternalSearchRequest,
		prefilter: LiteralQuery | undefined,
		fromSeq: number,
		fromMatchIndex: number,
		fromLineOffset: number,
		budget: HistoryCallBudget,
		store = requireStore(id),
		emittedBefore = false,
		deferCut = false,
		maxMatches?: number,
	) {
		const place = placeOf(id, store, target);
		return searchSession({
			place,
			label: sessionUrl(id, target),
			request,
			prefilter,
			fromSeq,
			fromMatchIndex,
			fromLineOffset,
			ranges: request.ranges,
			budget,
			emittedBefore,
			deferCut,
			...(maxMatches === undefined ? {} : { maxMatches }),
		});
	}

	/** Whether session `id` is listed in `scope`: it exists, is not internal, and is not the current session. */
	async function listedSession(id: string, scope: { cwd?: string }, budget: HistoryCallBudget): Promise<boolean> {
		if (id === sources.currentSessionId) return false;
		const header = await budget.race(requireStore().readHeader(id));
		if (header === undefined || header.internal === true) return false;
		return scope.cwd === undefined || (await budget.race(createSessionCwdMatcherAsync(scope.cwd)(header.cwd)));
	}

	/**
	 * The sessions a multi-session search call searches. A store that pages its sessions gives them without listing the
	 * rest: for a scope of more than {@link KEYS_MODE_SESSIONS} sessions one page at a time from the URL's position,
	 * otherwise from every key of the scope, read from the store's index alone. Either way a search with literals asks the
	 * store which sessions may hold a match and passes over the others. Any other store lists the scope.
	 */
	async function chooseWindow(
		target: HistoryTarget,
		prefilter: LiteralQuery | undefined,
		budget: HistoryCallBudget,
	): Promise<SessionWindow | WindowStop> {
		const store = requireStore();
		const resuming = target.cursor !== undefined && target.cursor.first > 0;
		const scope = projectScope(target);
		const exclude = sources.currentSessionId;
		const match: SessionPageMatch | undefined =
			prefilter === undefined ? undefined : { anyOf: prefilter, format: HISTORY_TEXT_FORMAT };
		const after = target.after === undefined ? undefined : pagePosition(target.after);
		// Only a resumed search that names its session and position, or none, can be paged from that position.
		const pageable =
			store.listPage !== undefined &&
			(target.after === undefined ? !resuming : after !== undefined) &&
			(!resuming || target.session !== undefined);
		if (pageable && target.order === undefined) {
			const pinned = resuming && (await listedSession(target.session!, scope, budget));
			const room = target.limit - (pinned ? 1 : 0);
			let activeMatch = match;
			const firstAsked = performance.now();
			let first: Awaited<ReturnType<NonNullable<SessionStore["listPage"]>>>;
			try {
				first = await budget.race(
					store.listPage!({
						...scope,
						...(exclude === undefined ? {} : { exclude }),
						...(after === undefined ? { offset: target.offset } : { after }),
						limit: room,
						...(activeMatch === undefined ? {} : { match: activeMatch }),
						signal: budget.storeSignal,
					}),
				);
			} catch (error) {
				if (
					activeMatch === undefined ||
					isHistoryDeadlineError(error) ||
					budget.signal?.aborted ||
					!isSearchQueryShapeError(error)
				)
					throw error;
				return chooseWindow(target, undefined, budget);
			}
			if (first !== undefined && first.total > KEYS_MODE_SESSIONS) {
				let walkMs = performance.now() - firstAsked;
				let lastAskMs = walkMs;
				const offset = pinned ? Math.max(0, first.start - 1) : first.start;
				const sessions: WindowSession[] = pinned ? [{ id: target.session!, key: target.after, place: offset }] : [];
				let page = first;
				let walked = 0;
				for (;;) {
					walked += page.end - page.start;
					budget.takeRows(Math.max(1, page.end - page.start));
					for (const item of page.items) {
						if (item.position.id === target.session && pinned) continue;
						if (sessions.length - (pinned ? 1 : 0) >= room) break;
						sessions.push({
							id: item.position.id,
							key: positionKey(item.position),
							place: item.place,
							...(activeMatch === undefined ? {} : { indexed: item.indexed === true }),
						});
					}
					if (
						sessions.length - (pinned ? 1 : 0) >= room ||
						page.end >= page.total ||
						page.last === undefined ||
						walked >= WINDOW_WALK ||
						walkMs + lastAskMs > WINDOW_WALK_MS ||
						budget.spent() !== undefined
					)
						break;
					await budget.pace();
					const asked = performance.now();
					let next: Awaited<ReturnType<NonNullable<SessionStore["listPage"]>>>;
					try {
						next = await budget.race(
							store.listPage!({
								...scope,
								...(exclude === undefined ? {} : { exclude }),
								after: page.last,
								limit: room - (sessions.length - (pinned ? 1 : 0)),
								...(activeMatch === undefined ? {} : { match: activeMatch }),
								signal: budget.storeSignal,
							}),
						);
					} catch (error) {
						if (
							activeMatch === undefined ||
							isHistoryDeadlineError(error) ||
							budget.signal?.aborted ||
							!isSearchQueryShapeError(error)
						)
							throw error;
						activeMatch = undefined;
						next = await budget.race(
							store.listPage!({
								...scope,
								...(exclude === undefined ? {} : { exclude }),
								after: page.last,
								limit: room - (sessions.length - (pinned ? 1 : 0)),
								signal: budget.storeSignal,
							}),
						);
					}
					lastAskMs = performance.now() - asked;
					walkMs += lastAskMs;
					if (next === undefined) break;
					page = next;
				}
				return {
					total: page.total,
					offset,
					sessions,
					pinned,
					end: page.end,
					endKey: page.last === undefined ? target.after : positionKey(page.last),
					filtered: activeMatch !== undefined,
				};
			}
		}
		let ordered: { readonly keys: SessionKey[]; readonly compare: typeof compareSessionKeys } | undefined;
		if (pageable) {
			const all = await budget.race(
				store.listPage!({
					...scope,
					...(exclude === undefined ? {} : { exclude }),
					limit: Number.MAX_SAFE_INTEGER,
					signal: budget.storeSignal,
				}),
			);
			if (all !== undefined) {
				budget.takeRows(Math.max(1, all.items.length));
				await budget.pace();
				const { items, compare } = orderedKeys(
					all.items.map((item) => ({ key: positionKey(item.position) })),
					target.order,
				);
				ordered = { keys: items.map((item) => item.key), compare };
			}
		}
		if (ordered === undefined) {
			const pin = positionCursor(target) === undefined ? undefined : target.session;
			const discovered = await discoverSessions(target, budget, pin, target.order);
			if (discovered.stopped !== undefined) return { stopped: discovered.stopped, pin };
			ordered = {
				keys: discovered.keys.filter((key) => key.id !== sources.currentSessionId),
				compare: discovered.compare,
			};
		}
		return walkKeys(target, ordered.keys, ordered.compare, match, budget);
	}

	/** The window of a multi-session search from every key of its scope, in order: see `chooseWindow`. */
	async function walkKeys(
		target: HistoryTarget,
		keys: readonly SessionKey[],
		compare: typeof compareSessionKeys,
		match: SessionPageMatch | undefined,
		budget: HistoryCallBudget,
	): Promise<SessionWindow> {
		const store = requireStore();
		const resuming = target.cursor !== undefined && target.cursor.first > 0;
		const pinnedAt =
			resuming && target.session !== undefined ? keys.findIndex((key) => key.id === target.session) : -1;
		const pinned = pinnedAt !== -1;
		const after = target.after;
		const restStart =
			after !== undefined
				? keys.findIndex((key) => compare(key, after) > 0)
				: pinned
					? Math.max(target.offset, pinnedAt) + 1
					: target.offset;
		const restFrom = restStart === -1 ? keys.length : Math.min(restStart, keys.length);
		const offset = pinned ? Math.max(0, restFrom - 1) : restFrom;
		const sessions: WindowSession[] = pinned
			? [{ id: target.session!, key: after ?? keys[restFrom - 1], place: offset }]
			: [];
		const room = target.limit - (pinned ? 1 : 0);
		let filter = match !== undefined && store.matchSessions !== undefined;
		let end = restFrom;
		let verdicts: ReadonlyMap<string, SessionMatchVerdict> | undefined;
		let keptThrough = restFrom;
		let walkMs = 0;
		let lastAskMs = 0;
		while (end < keys.length && sessions.length - (pinned ? 1 : 0) < room) {
			if (end - restFrom >= WINDOW_WALK || (end > restFrom && budget.spent() !== undefined)) break;
			if (filter && end >= keptThrough) {
				if (end > restFrom && walkMs + lastAskMs > WINDOW_WALK_MS) break;
				keptThrough = Math.min(keys.length, end + MATCH_CHUNK);
				const ids = keys.slice(end, keptThrough).map((key) => key.id);
				if (end > restFrom) await budget.pace();
				const asked = performance.now();
				try {
					verdicts = await budget.race(store.matchSessions!(ids, match!, budget.storeSignal));
					if (verdicts === undefined) filter = false;
				} catch (error) {
					if (isHistoryDeadlineError(error) || budget.signal?.aborted || !isSearchQueryShapeError(error))
						throw error;
					filter = false;
					verdicts = undefined;
				}
				lastAskMs = performance.now() - asked;
				walkMs += lastAskMs;
				budget.takeRows(1);
			}
			const key = keys[end]!;
			end++;
			if (pinned && key.id === target.session) continue;
			// Only a session the index rules out is passed over: one the store doesn't answer for may hold a match.
			if (verdicts?.get(key.id)?.mayMatch === false) continue;
			sessions.push({
				id: key.id,
				key,
				place: end - 1,
				...(filter ? { indexed: verdicts?.get(key.id)?.indexed === true } : {}),
			});
		}
		// Sessions the store already ruled out after the last one kept are covered too: the next call starts after them.
		while (end < keptThrough && verdicts?.get(keys[end]!.id)?.mayMatch === false) end++;
		return {
			total: keys.length,
			offset,
			sessions,
			pinned,
			end,
			endKey: end > restFrom ? keys[end - 1] : pinned ? sessions[0]!.key : after,
			filtered: filter,
			keys,
		};
	}

	async function searchSessions(
		target: HistoryTarget,
		request: InternalSearchRequest,
		prefilter: LiteralQuery | undefined,
		budget: HistoryCallBudget,
		positions?: HistorySearchPositions,
	): Promise<(room: number) => string[]> {
		const multiline = isMultilineSearchPattern(request.pattern, request.ignoreCase, request.literal);
		if (target.id !== undefined) {
			const fromSeq = Math.max(1, target.cursor?.first ?? 1);
			const fromMatchIndex = target.cursor?.second ?? 0;
			const fromLineOffset = target.cursor?.third ?? 0;
			let id: string;
			try {
				id = (await authorizedSession(target, budget)).id;
			} catch (error) {
				if (isHistoryDeadlineError(error)) {
					const rawId = target.id;
					const cursor = formatSearchCursor({
						seq: fromSeq,
						matchIndex: fromMatchIndex,
						...(fromLineOffset > 0 ? { lineOffset: fromLineOffset } : {}),
					});
					const label = sessionUrl(rawId, target);
					const lines = [
						charged(
							budget,
							`${label}:0: [the time budget ran out waiting for the store; continue with ${sessionUrl(rawId, target, target.cursor ? cursor : undefined, request.ranges)}]`,
						),
					];
					return () => lines;
				}
				throw error;
			}
			const result = await searchOneSession(
				id,
				target,
				request,
				prefilter,
				fromSeq,
				fromMatchIndex,
				fromLineOffset,
				budget,
			);
			const label = sessionUrl(id, target);
			const windowNote = result.windowCut ? [charged(budget, `${label}:0: [${MULTILINE_WINDOW_NOTE}]`)] : [];
			const indexNote = searchIndexNote(
				requireStore(id),
				prefilter,
				multiline,
				new Map([[id, result.unindexedScanned]]),
				true,
			);
			// The note about the search index goes after the other notes where it fits; a byte budget too small for it
			// keeps what the search found instead. A search that covered everything and found nothing stays empty.
			// `notes` go before what the search found, and `after` after it.
			const withIndexNote = (notes: readonly string[], room: number, after: readonly string[] = []): string[] => {
				const lines = [...notes, ...result.lines, ...after];
				if (lines.length === 0) return [];
				const noted = [
					...notes,
					...(indexNote === undefined ? [] : [`${label}:0: [${indexNote}]`]),
					...result.lines,
					...after,
				];
				return linesBytes(noted) - 1 <= room ? noted : lines;
			};
			if (!result.stopped) return (room) => withIndexNote(windowNote, room);
			const resume = result.stopped.resume;
			const remainingRanges =
				request.ranges === undefined
					? undefined
					: mergeSeqRanges(request.ranges)
							.filter((range) => range.end >= resume.seq)
							.map((range) => ({
								start: Math.max(range.start, resume.seq),
								end:
									Number.isFinite(result.lastSeq) && result.lastSeq > 0
										? Math.min(range.end, result.lastSeq)
										: range.end,
							}))
							.filter((range) => range.start <= range.end);
			const cursor = formatSearchCursor(resume);
			const searched = searchedEntriesText(result.coveredFromSeq, resume, result.lastSeq);
			const reason = stopText(result.stopped.reason);
			const continuation =
				result.skipped !== undefined && resumesPastEnd(resume, result.lastSeq, request.ranges)
					? ""
					: `; continue with ${sessionUrl(id, target, cursor, remainingRanges)}`;
			const stopLine = (room: number) =>
				fittingLine(
					(clause) => `${label}:0: [${searched}; ${reason}${clause}${continuation}]`,
					skippedClauses(result.skipped),
					room,
				);
			const more = result.moreInEntry === undefined ? undefined : moreInEntryLine(id, target, result.moreInEntry);
			return (room) => {
				const left = room - linesBytes([...windowNote, ...result.lines]);
				// The note on an entry's other matching lines comes only where it fits beside the line that continues.
				if (more !== undefined && lineBytes(stopLine(left - lineBytes(more))) + lineBytes(more) <= left)
					return withIndexNote([stopLine(left - lineBytes(more)), ...windowNote], room, [more]);
				return withIndexNote([stopLine(left), ...windowNote], room);
			};
		}
		const chosen = await chooseWindow(target, prefilter, budget);
		if ("stopped" in chosen) {
			const { stopped } = chosen;
			const contUrl = pageUrl(target, target.offset, stopped.cursor, request.ranges, chosen.pin, target.after);
			const lines = [
				charged(
					budget,
					`${pageUrl(target, target.offset)}:0: [searched sessions 0 of ${stopped.scanned}+; ${stopText(stopped.reason)} after scanning ${stopped.scanned} sessions; continue with ${contUrl}]`,
				),
			];
			return () => {
				if (target.order) positions?.offer(lines[0], () => target.order);
				return lines;
			};
		}
		const store = requireStore();
		const { total, sessions: window, pinned } = chosen;
		const resuming = target.cursor !== undefined && target.cursor.first > 0;
		const pinnedGone = resuming && target.session !== undefined && !pinned;
		const scope: HistoryTarget = { ...target, offset: chosen.offset };
		const positionOf = (index: number): SessionKey | undefined => window[index]!.key;
		/** The place a session after the pinned one, or the window's first session, starts the walk at. */
		const walkFrom = chosen.offset + (pinned ? 1 : 0);
		/** How the coverage of the first `searched` window sessions, through place `through`, came about. */
		const detail = (searched: number, through: number): string => {
			if (!chosen.filtered) return "";
			const walked = window.slice(0, searched).filter((_, index) => !(pinned && index === 0));
			const ruledOut = Math.max(0, through - walkFrom - walked.length);
			const unindexed = walked.filter((session) => session.indexed === false).length;
			const parts = [
				...(ruledOut > 0 ? [`${ruledOut} ruled out by the search index`] : []),
				...(unindexed > 0 ? [`${unindexed} not fully indexed`] : []),
			];
			return parts.length === 0 ? "" : ` (${parts.join(", ")})`;
		};
		const out: string[] = [];
		const notes: string[] = pinnedGone
			? [
					`${pageUrl(scope, scope.offset)}:0: [session ${target.session} is no longer listed, so the search could not resume in it; it continued with the sessions after it]`,
				]
			: [];
		for (const note of notes) budget.spend(lineBytes(note));
		budget.releaseReserve();
		let windowCut = false;
		let unreadable = 0;
		const searched: {
			readonly index: number;
			readonly session: WindowSession;
			readonly start: number;
			readonly unreadable: number;
			readonly result?: SessionSearchResult;
			readonly complete: boolean;
		}[] = [];
		const totalText = (lastSeq: number) => (Number.isFinite(lastSeq) && lastSeq > 0 ? ` of ${lastSeq}` : "");
		/**
		 * The line that ends a search stopped in a session at `next`. A search that gave up on the session's last entry to
		 * search names that entry, and continues only while sessions remain after it.
		 */
		const stopFooter = (
			index: number,
			id: string,
			next: SearchResume,
			lastSeq: number,
			reason: BudgetStop,
			unreadableBefore: number,
			clause = "",
			gaveUpOnLast?: number,
		) =>
			stoppedCoverage(
				scope,
				total,
				window[index]!.place + 1 - scope.offset,
				unreadableBefore,
				reason,
				gaveUpOnLast !== undefined && index + 1 >= window.length && chosen.end >= total
					? undefined
					: pageUrl(scope, window[index]!.place, formatSearchCursor(next), request.ranges, id, positionOf(index)),
				` at entry ${gaveUpOnLast ?? next.seq}${totalText(lastSeq)} in ${sessionUrl(id, target)}${clause}`,
				detail(index + 1, window[index]!.place + 1),
			);
		const nextSessionFooter = (index: number, reason: BudgetStop, unreadableAfter: number): string => {
			const next = window[index]!.place + 1;
			return stoppedCoverage(
				scope,
				total,
				next - scope.offset,
				unreadableAfter,
				reason,
				next < total ? pageUrl(scope, next, undefined, request.ranges, undefined, positionOf(index)) : undefined,
				"",
				detail(index + 1, next),
			);
		};
		const afterFooter = (index: number, reason: BudgetStop, unreadableAfter: number): string[] =>
			index + 1 >= window.length
				? coverage(
						scope,
						total,
						chosen.end - scope.offset,
						unreadableAfter,
						request.ranges,
						undefined,
						chosen.endKey,
						detail(window.length, chosen.end),
					)
				: [nextSessionFooter(index, reason, unreadableAfter)];
		const pastEnd = (next: SearchResume, lastSeq: number) => resumesPastEnd(next, lastSeq, request.ranges);
		let ending: (room: number) => string[] = () => afterFooter(window.length - 1, "byte", unreadable);
		for (const [index, session] of window.entries()) {
			const spent = budget.spent();
			if (spent && index > 0) {
				const unreadableBefore = unreadable;
				ending = () => afterFooter(index - 1, spent, unreadableBefore);
				break;
			}
			const resumesHere = index === 0 && resuming && !pinnedGone;
			const fromSeq = resumesHere ? target.cursor!.first : 1;
			const fromMatchIndex = resumesHere ? target.cursor!.second : 0;
			const fromLineOffset = resumesHere ? target.cursor!.third : 0;
			const start = out.length;
			const unreadableBefore = unreadable;
			try {
				const result = await searchOneSession(
					session.id,
					target,
					request,
					prefilter,
					fromSeq,
					fromMatchIndex,
					fromLineOffset,
					budget,
					store,
					out.length > 0,
					true,
					MAX_MATCHES_PER_SESSION,
				);
				out.push(...result.lines);
				windowCut ||= result.windowCut;
				const stopped = result.stopped;
				const complete =
					stopped === undefined ||
					(result.skipped === undefined &&
						result.checkpoints.at(-1)?.lines === result.lines.length &&
						pastEnd(stopped.resume, result.lastSeq));
				searched.push({ index, session, start, unreadable: unreadableBefore, result, complete });
				if (stopped && !complete) {
					const gaveUpOnLast =
						result.skipped !== undefined && pastEnd(stopped.resume, result.lastSeq) ? result.skipped : undefined;
					ending = (room) => [
						fittingLine(
							(clause) =>
								stopFooter(
									index,
									session.id,
									stopped.resume,
									result.lastSeq,
									stopped.reason,
									unreadableBefore,
									clause,
									gaveUpOnLast,
								),
							skippedClauses(result.skipped),
							room - linesBytes(fixedLines()) - linesBytes(out),
						),
					];
					break;
				}
			} catch (error) {
				if (isHistoryDeadlineError(error)) {
					const cursor = formatSearchCursor({
						seq: fromSeq,
						matchIndex: fromMatchIndex,
						...(fromLineOffset > 0 ? { lineOffset: fromLineOffset } : {}),
					});
					ending = () => [
						stoppedCoverage(
							scope,
							total,
							session.place + 1 - scope.offset,
							unreadableBefore,
							"time",
							pageUrl(scope, session.place, cursor, request.ranges, session.id, positionOf(index)),
							` in ${sessionUrl(session.id, target)}`,
							detail(index + 1, session.place + 1),
						),
					];
					break;
				}
				if (budget.signal?.aborted) throw error;
				unreadable++;
				searched.push({ index, session, start, unreadable: unreadableBefore, complete: true });
			}
			ending = () => afterFooter(window.length - 1, "byte", unreadable);
		}
		const indexNote =
			searched.length === 0
				? undefined
				: searchIndexNote(
						store,
						prefilter,
						multiline,
						new Map(searched.map((session) => [session.session.id, session.result?.unindexedScanned ?? 0])),
						false,
					);
		const indexNoteLine = indexNote === undefined ? undefined : `${pageUrl(scope, scope.offset)}:0: [${indexNote}]`;
		let showIndexNote = false;
		function fixedLines(): string[] {
			return [
				...notes,
				...(windowCut ? [windowNoteLine] : []),
				...(showIndexNote && indexNoteLine !== undefined ? [indexNoteLine] : []),
			];
		}
		const windowNoteLine = `${pageUrl(scope, scope.offset)}:0: [${MULTILINE_WINDOW_NOTE}]`;
		const checkpointFooter = (session: (typeof searched)[number], next: SearchResume, cut = false): string[] => {
			const lastSeq = session.result?.lastSeq ?? 0;
			if (!pastEnd(next, lastSeq))
				return [stopFooter(session.index, session.session.id, next, lastSeq, "byte", session.unreadable)];
			return cut
				? [nextSessionFooter(session.index, "byte", session.unreadable)]
				: afterFooter(session.index, "byte", session.unreadable);
		};
		const fitPage = (room: number): string[] => {
			const page = (footer: readonly string[], rows: readonly string[]) => [...footer, ...fixedLines(), ...rows];
			const fits = (lines: readonly string[]) => linesBytes(lines) - 1 <= room;
			const natural = page(ending(room), out);
			if (fits(natural)) return natural;
			for (const session of [...searched].reverse()) {
				const result = session.result;
				const unreadableAfter = session.unreadable + (result === undefined ? 1 : 0);
				if (session.complete) {
					const complete = page(
						afterFooter(session.index, "byte", unreadableAfter),
						out.slice(0, session.start + (result?.lines.length ?? 0)),
					);
					if (fits(complete)) return complete;
				}
				for (const checkpoint of [...(result?.checkpoints ?? [])].reverse()) {
					const trimmed = page(
						checkpointFooter(session, checkpoint.next),
						out.slice(0, session.start + checkpoint.lines),
					);
					if (fits(trimmed)) return trimmed;
				}
			}
			const first = searched.find((session) => (session.result?.checkpoints.length ?? 0) > 0);
			const checkpoint = first?.result?.checkpoints[0];
			if (first === undefined || checkpoint === undefined) return natural;
			const footer = checkpointFooter(first, checkpoint.next, true);
			const row = out[first.start + checkpoint.match]!;
			const textStart = row.indexOf(": ", sessionUrl(first.session.id, target).length) + 2;
			const roomForRow = room - linesBytes([...footer, ...fixedLines()]);
			if (textStart < 2 || Buffer.byteLength(row.slice(0, textStart + 1), "utf8") > roomForRow) return natural;
			return page(footer, [cutTextToUtf8Bytes(row, roomForRow)]);
		};
		// The note about the search index goes in where the page fits with it; a byte budget too small for it keeps
		// what the search found instead. A search that covered everything and found nothing stays empty.
		const fitNotedPage = (room: number): string[] => {
			showIndexNote = indexNoteLine !== undefined;
			const lines = fitPage(room);
			if (!showIndexNote || (lines.length > 1 && linesBytes(lines) - 1 <= room)) return lines;
			showIndexNote = false;
			return fitPage(room);
		};
		// An older URL keeps its original meaning through the rest of its chain. A window chosen without every key of
		// the scope offers no position: its scope is too large for one to fit a URL.
		const keys = chosen.keys;
		if (!positions || keys === undefined || (!target.order && (target.after || target.session))) return fitNotedPage;
		return (room) => {
			const lines = fitNotedPage(room);
			positions.offer(lines[0], (available) => target.order ?? sessionPosition(keys, available));
			return lines;
		};
	}

	async function readSelected(rawUrl: string, rawSelection: InternalReadSelection): Promise<string | undefined> {
		if (!rawUrl.startsWith("history://")) return undefined;
		const { url: input, selection } = normalizeInlineReadSelection(rawUrl, rawSelection);
		const expanded = expandSearchUrl(input);
		const target = parseTarget(expanded?.url ?? input);
		if (expanded) searchPosition(expanded.state, target.domain);
		const url = expanded?.url ?? (target.order ? withoutSearchPosition(input) : input);
		if (target.domain === undefined) return bounded(HISTORY_HELP);
		const budget = newBudget(selection.signal, noteBytes(url, target, selection.ranges));
		const lineSelection: InternalReadSelection =
			positionCursor(target) === undefined ? selection : { ...selection, raw: true };
		const lineCursor =
			target.cursor && target.cursor.first > 0
				? { line: target.cursor.first, char: target.cursor.second }
				: undefined;
		try {
			if (target.id !== undefined) return bounded(await readSession(target, selection, budget));
			const listed = await listSessions(target, lineSelection, budget);
			if (listed.preselected) return bounded(listed.text);
			return bounded(await selectLines(url, listed.text.split("\n"), lineSelection, lineCursor, budget));
		} catch (error) {
			if (isHistoryDeadlineError(error)) {
				const retry =
					target.domain === "sessions" && target.id !== undefined
						? `${url}${entrySuffix(selection)}`
						: positionCursor(target) === undefined
							? `${url}${lineSuffix(selection)}`
							: `${url}${exactLineSuffix(lineSelection)}`;
				return bounded(`[the time budget ran out waiting for the store; continue with ${retry}]`);
			}
			throw error;
		} finally {
			budget.dispose();
		}
	}

	return {
		read: (url) => readSelected(url, {}),
		readSelected,
		search: async (rawUrl, rawRequest) => {
			if (!rawUrl.startsWith("history://")) return undefined;
			const { url: input, request } = normalizeInlineSearchRequest(rawUrl, rawRequest);
			// Don't expand a search position on a cancelled call. Plain URLs retain their original validation order.
			if (/^history:\/\/sessions\/?\?(?:[^&]*&)*(?:o|order)=/.test(input)) request.signal?.throwIfAborted();
			const expanded = expandSearchUrl(input);
			const plain = parseTarget(expanded?.url ?? input);
			const target = expanded ? { ...plain, order: searchPosition(expanded.state, plain.domain) } : plain;
			if (target.order) request.signal?.throwIfAborted();
			const url = expanded?.url ?? (target.order ? withoutSearchPosition(input) : input);
			const multiline = isMultilineSearchPattern(request.pattern, request.ignoreCase, request.literal);
			selectRegexEngine(normalizeSearchPattern(request.pattern, request.ignoreCase), request.literal, multiline);
			const prefilter = multiline ? undefined : indexLiterals(request.pattern, request.ignoreCase, request.literal);
			const positions =
				target.id === undefined ? new HistorySearchPositions(historyNoteWindows.get(rawRequest)) : undefined;
			const render = (lines: string[]) => bounded(positions ? positions.render(lines) : lines.join("\n"));
			const stopNote = (why: string): string => {
				const ranges =
					request.ranges !== undefined && request.ranges.length > 0 ? `:${rangeText(request.ranges)}` : "";
				const note = `${url}:0: [${why}; continue with ${url}${ranges}]`;
				if (target.domain && target.order) positions?.offer(note, () => target.order);
				return render([note]);
			};
			// A call whose time ran out before this URL reads nothing, not even which store holds it.
			const deadline = Math.min(
				historyTaskDeadline.getStore() ?? Number.POSITIVE_INFINITY,
				historyCallBound.getStore() ?? Number.POSITIVE_INFINITY,
			);
			if (performance.now() >= deadline) return stopNote(OUT_OF_TIME_BEFORE_START);
			// Room for a note about the search index, which only storage with one adds (`searchIndexNote`), and only a
			// search that reads entries.
			const searched =
				limits.rows === 0
					? undefined
					: target.id !== undefined && target.id === sources.currentSessionId
						? sources.sessionStore()
						: projectStore();
			const widestIndexNote =
				multiline || searched?.searchIndex === undefined
					? undefined
					: widestSearchIndexNote(prefilter, target.id !== undefined);
			const budget = newBudget(
				request.signal,
				noteBytes(url, target, request.ranges, target.id === undefined ? 2 : 1, multiline, widestIndexNote),
			);
			try {
				if (budget.expired()) return stopNote(OUT_OF_TIME_BEFORE_START);
				if (!target.domain && limits.rows === 0) {
					request.signal?.throwIfAborted();
					const cursor = target.cursor === undefined ? undefined : cursorText(target.cursor);
					return render([
						`history://sessions:0: [sessions not searched: ${stopText("row")}; continue with ${pageUrl(target, target.offset, cursor, request.ranges)}]`,
					]);
				}
				const page = await searchSessions(target, request, prefilter, budget, positions);
				request.signal?.throwIfAborted();
				return render(page(limits.bytes));
			} catch (error) {
				if (isHistoryDeadlineError(error)) return stopNote("the time budget ran out waiting for the store");
				throw error;
			} finally {
				budget.dispose();
			}
		},
	};
}
