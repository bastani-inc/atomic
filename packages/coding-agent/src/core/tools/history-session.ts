import { createTimeoutSignal } from "@bastani/atomic-timers";
import { warnDeprecation } from "../../utils/deprecation.js";
import { asyncScope } from "../async-scope.ts";
import type { SessionEntry } from "../session-manager-types.ts";
import type { SqlEntriesQuery } from "../storage/session/sql-session-store.js";
import type {
	SessionEntriesPage,
	SessionEntriesQuery,
	SessionEntryAt,
	SessionSearchIndex,
	SessionStore,
} from "../storage/session/types.js";
import { isMultilineSearchPattern, type LiteralQuery } from "./history-literals.js";
import { nextHistoryTurn } from "./history-pacer.ts";
import {
	type EntriesMatched,
	type EntryLinesKept,
	type EntryMatchOutcome,
	type EntryMatchRequest,
	type MultilineSpan,
	matchEntriesInWorker,
	matchLinesInWorker,
	matchLinesNativeInWorker,
	matchMultilineInWorker,
	type NativeLinesOutcome,
	type RawEntryItem,
	renderRawEntryInWorker,
	type WorkerOutlineInfo,
} from "./history-regex-worker.js";
import { entryLines, timestamp } from "./history-transcript.js";
import { formatSearchTextLine, type InternalSearchRequest, normalizeSearchPattern } from "./resource-selectors.ts";
import { loadNativeSearchBinding, type NativeTextSearchOptions, nativeSearchBindingPath } from "./search-native.ts";

export interface HistoryBudget {
	readonly bytes: number;
	readonly rows: number;
	readonly timeMs: number;
	/**
	 * Characters of entry text after which one search call stops, across every session it searches: it stops once the
	 * page or index match it is on brings what it matched to this or more. Absent, it has no limit. Entries the search
	 * index rules out are never matched, so they cost nothing.
	 */
	readonly scanChars?: number;
	/**
	 * A limit from the call's start that no wait goes past: not even a store wait the call makes before it has made
	 * progress, which may otherwise take up to `timeMs` more. Absent, there is none.
	 */
	readonly timeLimitMs?: number;
}

export const DEFAULT_HISTORY_BUDGET: HistoryBudget = {
	bytes: 40_000,
	rows: 250_000,
	timeMs: 3_000,
	scanChars: 32 * 1024 * 1024,
};
/**
 * The `performance.now()` by which every history call a background history task makes must end: the task's time limit
 * from when it started, shared by all the URLs one tool call reads or searches. A call that starts later gets only what
 * is left of it, in place of the router's time budget, and no wait goes past it.
 */
export const historyTaskDeadline = asyncScope<number>();
/**
 * The `performance.now()` that no history call made in this scope goes past: a history search's time limit counted from
 * its call, including its wait for a place among the searches a process runs at once. Unlike
 * {@link historyTaskDeadline} it only bounds the router's own time budget: a shorter budget stays as it is.
 */
export const historyCallBound = asyncScope<number>();
export const HISTORY_TEXT_FORMAT = 3;
/** The matches a search of many sessions shows from each one; a search of one session shows as many as fit. */
export const MAX_MATCHES_PER_SESSION = 10;

const SLICE_MS = 2;
/**
 * The longest a batch of lines may take the native search engine on this thread before the search matches its later
 * batches on a pattern worker. Once built, most patterns take a twentieth of it on 64 KB. Building a pattern with
 * Unicode classes, such as `\d`, takes about 1.5 ms, which the native engine pays once for the last 32 patterns it
 * built; a pattern it can't run on its fast path, such as a word boundary on text that isn't all ASCII, still takes
 * milliseconds on every batch, which every other history call and session would wait for.
 */
const NATIVE_ON_THREAD_MS = 0.5;
const PROGRESS_FLOOR_MS = 250;
const STORE_WAIT_MIN_MS = 15;
export const NOTE_RESERVE_BYTES = 600;
const PAGE_SEQS = 256;
const OUTLINE_PAGE_SEQS = 32;
const LOOKAHEAD_PAGE_SEQS = 32;
const WINDOW_MAX_SEQS = PAGE_SEQS;
export const PAGE_CHARS = 64 * 1024;
export const LARGE_ENTRY_BYTES = 256 * 1024;
const UTF8_SCAN_SLICE_BYTES = 256 * 1024;
const REGEX_BATCH_CHARS = 64 * 1024;
export const MATCH_SPAN_CHARS = 16 * 1024;
const CONTEXT_SPAN_SEQS = 64;
const ENTRY_CACHE_SEQS = 2 * WINDOW_MAX_SEQS + 2 * CONTEXT_SPAN_SEQS;
const LOOKBEHIND_SYNTAX = /\(\?<[=!]/;
const LOOKAHEAD_SYNTAX = /\(\?[=!]/;
const MULTILINE_MODIFIER_SYNTAX = /\(\?[a-ln-zA-Z]*m[a-zA-Z]*(?:-[a-zA-Z]*)?:/;
const CANDIDATE_PAGE = 64;
/**
 * The share of a stretch of entries above which the index's candidates in it are read in order with the rest of the
 * stretch instead of by name. Measured with 8 searches at a time across 200 indexed sessions of 120 entries, for two
 * words of a 6,000-word vocabulary that most tool outputs held, p50 and p95 of each search against the same searches
 * without the index: always by name, +11% and +14%; above 25%, +4% and +5%; above 10%, -2% and +4%; above 5%, +4% and
 * -3%. A token in 1 of 50 sessions is read by name either way: 23 ms against 151 ms without the index.
 */
const IN_ORDER_CANDIDATE_SHARE = 0.1;
/** How many entries a search reads in order where the candidates are dense, before it asks the index again. */
const IN_ORDER_SEQS = 1_024;

/** Whether `candidates` of the index in a stretch of `entries` entries are dense enough to read the stretch in order. */
export function readsInOrder(candidates: number, entries: number): boolean {
	return candidates > IN_ORDER_CANDIDATE_SHARE * entries;
}
const EXTRA_COUNT_SEQS = 500;
export const SKIPPED_TYPES: readonly string[] = ["custom", "worktree_snapshot"];
const PREVIEW_CHARS = 72;

/**
 * A search that scans at least this many entries because the search index doesn't cover them yet says so. Entries a
 * session saved a moment ago and that are still being indexed are far fewer, so they don't bring the note.
 */
export const UNINDEXED_NOTE_MIN_ENTRIES = 256;

/**
 * What a search says when it scanned `entries` entries the search index doesn't cover yet: of one session that this
 * process is indexing now (`indexingNow`), or else of `sessions` sessions, with the command that indexes the rest.
 */
export function unindexedNote(entries: number, sessions: number, indexingNow: boolean): string {
	if (indexingNow)
		return `this search scanned ${entries} entries that the search index doesn't cover yet; this session is being indexed now, so the same search will be faster in a minute or two`;
	const where = sessions === 1 ? "" : ` in ${sessions} sessions`;
	return `this search scanned ${entries} entries${where} that the search index doesn't cover yet. Tip: run \`atomic storage index\` to index the rest of your history now, so later searches are faster; \`atomic storage index status\` shows coverage`;
}

/** What a search says when the search index can't narrow its pattern, so it scans every entry. */
export const UNNARROWED_PATTERN_NOTE =
	"the search index can't narrow this pattern, so this search scans every entry. Tip: include text of 3 or more characters that every match contains, so the index can narrow the search";

export const MULTILINE_WINDOW_NOTE = `multi-line matches are searched up to ${MATCH_SPAN_CHARS / 1024} KB of text or ${WINDOW_MAX_SEQS} entries past where they start, so a longer match is not shown`;
const WINDOW_CUT_LINE = "\u0001";

const utf8Decoder = new TextDecoder();

export type BudgetStop = "byte" | "row" | "scan" | "time";

/** Set once a pattern worker could not load the native search engine: batches then stay on this thread. */
let nativeWorkerUnavailable = false;

/**
 * Keeps every later batch on this thread, as a pattern worker could not load the native search engine, and says so
 * once, with the path the workers were given (#7111).
 */
function nativeWorkerFailed(): void {
	nativeWorkerUnavailable = true;
	warnDeprecation(
		`History searches match on the engine's own thread: a pattern worker could not load the native search engine from ${nativeSearchBindingPath() ?? "@bastani/atomic-natives"}.`,
		{ level: "warning" },
	);
}

/**
 * The window over which this thread's native matching is measured, and the share of it the matching of all history
 * searches together may take. A search's batches can each stay under {@link NATIVE_ON_THREAD_MS}, and a search can end
 * after one batch, which is also the one that builds its pattern; hundreds of searches at once still kept the
 * engine's thread matching for a large share of its time (#7111). Once their matching passes this share of a window,
 * every search's batches go to a pattern worker for the rest of it, whatever their pattern.
 */
const ENGINE_MATCH_WINDOW_MS = 1_000;
const ENGINE_MATCH_SHARE = 0.1;
let engineMatchWindowStart = Number.NEGATIVE_INFINITY;
let engineMatchMs = 0;

/** Whether the native matching on this thread has used up its share of the current window. */
function engineMatchShareSpent(now: number): boolean {
	if (now - engineMatchWindowStart >= ENGINE_MATCH_WINDOW_MS) {
		engineMatchWindowStart = now;
		engineMatchMs = 0;
	}
	return engineMatchMs >= ENGINE_MATCH_WINDOW_MS * ENGINE_MATCH_SHARE;
}

export class HistoryDeadlineError extends Error {
	constructor() {
		super("History call time budget exceeded");
		this.name = "HistoryDeadlineError";
	}
}

export function isHistoryDeadlineError<T>(error: T): boolean {
	return error instanceof HistoryDeadlineError;
}

export class HistoryCallBudget {
	readonly signal: AbortSignal | undefined;
	private reservedBytes: number;
	private readonly callSignal: AbortSignal;
	private readonly clearCallTimer: () => void;
	private readonly timeMs: number;
	private readonly deadline: number;
	/** The `performance.now()` that no wait goes past; see {@link HistoryBudget.timeLimitMs}. */
	private readonly limit: number;
	private floor: { readonly until: number; readonly signal: AbortSignal; clear(): void } | undefined;
	private bytesLeft: number;
	private rowsLeft: number;
	private scanLeft: number;
	private sliceStart = performance.now();

	constructor(budget: HistoryBudget, signal: AbortSignal | undefined, noteBytes = NOTE_RESERVE_BYTES) {
		signal?.throwIfAborted();
		this.signal = signal;
		this.timeMs = Math.min(
			Math.max(STORE_WAIT_MIN_MS, budget.timeMs),
			budget.timeLimitMs ?? Number.POSITIVE_INFINITY,
		);
		this.deadline = performance.now() + budget.timeMs;
		this.limit = performance.now() + (budget.timeLimitMs ?? Number.POSITIVE_INFINITY);
		const timeout = createTimeoutSignal(this.timeMs);
		this.callSignal = this.withCaller(timeout.signal);
		this.clearCallTimer = timeout.clear;
		const reserve = Math.max(
			Math.min(NOTE_RESERVE_BYTES, Math.floor(budget.bytes * 0.25)) + Math.max(0, noteBytes - NOTE_RESERVE_BYTES),
			budget.bytes < NOTE_RESERVE_BYTES ? Math.min(noteBytes, Math.floor(budget.bytes / 2)) : 0,
		);
		this.bytesLeft = Math.max(1, budget.bytes - reserve);
		this.reservedBytes = budget.bytes - this.bytesLeft;
		this.rowsLeft = budget.rows;
		this.scanLeft = budget.scanChars ?? Number.POSITIVE_INFINITY;
	}

	/** Whether the call's time limit ran out before it began: it then reads nothing. */
	expired(): boolean {
		return performance.now() >= this.limit;
	}

	get storeSignal(): AbortSignal {
		return this.floor?.signal ?? this.callSignal;
	}

	holdProgressFloor(): void {
		const floorMs = Math.min(Math.max(PROGRESS_FLOOR_MS, this.timeMs), Math.max(0, this.limit - performance.now()));
		const until = performance.now() + floorMs;
		this.floor?.clear();
		const timeout = createTimeoutSignal(floorMs);
		this.floor = { until, signal: this.withCaller(timeout.signal), clear: timeout.clear };
	}

	markProgress(): void {
		this.floor?.clear();
		this.floor = undefined;
	}

	dispose(): void {
		this.clearCallTimer();
		this.markProgress();
	}

	private withCaller(timeout: AbortSignal): AbortSignal {
		return this.signal ? AbortSignal.any([this.signal, timeout]) : timeout;
	}

	private effectiveDeadline(): number {
		return this.floor === undefined ? this.deadline : Math.max(this.deadline, this.floor.until);
	}

	/** Waits for the call's next turn once its slice of work has run {@link SLICE_MS}. */
	async pace(): Promise<void> {
		this.signal?.throwIfAborted();
		if (performance.now() - this.sliceStart < SLICE_MS) return;
		await this.takeTurn();
	}

	/** Waits for the call's next turn in the line of every history call in the process, and starts a new slice. */
	async takeTurn(): Promise<void> {
		this.signal?.throwIfAborted();
		await nextHistoryTurn(this.signal);
		this.signal?.throwIfAborted();
		this.sliceStart = performance.now();
	}

	race<T>(work: Promise<T>): Promise<T> {
		work.catch(() => {});
		if (this.signal?.aborted) {
			return Promise.reject(this.signal.reason ?? new Error("Operation aborted"));
		}
		const storeSignal = this.storeSignal;
		if (storeSignal.aborted) {
			return Promise.reject(new HistoryDeadlineError());
		}
		return new Promise<T>((resolve, reject) => {
			const onAbort = () => {
				if (this.signal?.aborted) {
					reject(this.signal.reason ?? new Error("Operation aborted"));
				} else {
					reject(new HistoryDeadlineError());
				}
			};
			storeSignal.addEventListener("abort", onAbort, { once: true });
			work.then(
				(value) => {
					storeSignal.removeEventListener("abort", onAbort);
					resolve(value);
				},
				(error) => {
					storeSignal.removeEventListener("abort", onAbort);
					if (!this.signal?.aborted && storeSignal.aborted) {
						reject(new HistoryDeadlineError());
					} else {
						reject(error);
					}
				},
			);
		});
	}

	remainingMs(): number {
		return Math.max(0, this.effectiveDeadline() - performance.now());
	}

	spent(): BudgetStop | undefined {
		if (this.rowsLeft <= 0) return "row";
		if (this.scanLeft <= 0) return "scan";
		if (performance.now() >= this.deadline || (!this.signal?.aborted && this.storeSignal.aborted)) return "time";
		return undefined;
	}

	rowAllowance(defaultMax = PAGE_SEQS): number {
		if (this.spent() !== undefined) return 1;
		return Math.max(1, Math.min(defaultMax, this.rowsLeft));
	}

	takeRows(rows: number): void {
		this.rowsLeft -= rows;
	}

	/** Charges `chars` characters of entry text a search matched. */
	takeScan(chars: number): void {
		this.scanLeft -= chars;
	}

	releaseReserve(): void {
		this.bytesLeft += this.reservedBytes;
		this.reservedBytes = 0;
	}

	bytesAvailable(): number {
		return this.bytesLeft;
	}

	fits(bytes: number): boolean {
		return bytes <= this.bytesLeft;
	}

	spend(bytes: number): void {
		this.bytesLeft -= bytes;
	}
}

export function stopText(stop: BudgetStop): string {
	return `the ${stop} budget ran out`;
}

export function lineBytes(line: string): number {
	return Buffer.byteLength(line, "utf8") + 1;
}

function isSplitSurrogatePair(text: string, end: number): boolean {
	if (end <= 0 || end >= text.length) return false;
	const high = text.charCodeAt(end - 1);
	const low = text.charCodeAt(end);
	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

export function cutTextToUtf8Bytes(text: string, maxBytes: number): string {
	if (text.length === 0 || maxBytes <= 0) return "";
	let low = 0;
	let high = Math.min(text.length, maxBytes);
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) low = mid;
		else high = mid - 1;
	}
	let end = low;
	if (isSplitSurrogatePair(text, end)) end--;
	return text.slice(0, end);
}

interface EntryPager {
	/** `raw` reads entries as their stored JSON, for a pattern worker to parse (`SessionEntriesQuery.raw`). */
	page(
		fromSeq: number,
		toSeq: number,
		budget: HistoryCallBudget,
		maxChars?: number,
		raw?: boolean,
	): Promise<SessionEntriesPage>;
	/** The entries at `seqs`, in ascending order, up to a page of them, in one read. */
	pick(seqs: readonly number[], budget: HistoryCallBudget, raw?: boolean): Promise<SessionEntriesPage>;
}

export function entryPager(store: SessionStore, sessionId: string): EntryPager {
	if (store.readEntryRange === undefined) {
		throw new Error(
			`history:// cannot read session ${sessionId}: its session store (${store.descriptor.adapter}) does not implement SessionStore.readEntryRange`,
		);
	}
	// The first read waits for the session's writes in flight, as any read of the store does; the reads after it don't
	// wait for writes started since (`SqlEntriesQuery.writesAwaited`), which other stores ignore.
	let writesAwaited = false;
	const read = async (query: SessionEntriesQuery, budget: HistoryCallBudget) => {
		const entriesQuery: SqlEntriesQuery = {
			...query,
			largeEntryBytes: LARGE_ENTRY_BYTES,
			skipTypes: SKIPPED_TYPES,
			signal: budget.storeSignal,
			...(writesAwaited ? { writesAwaited } : {}),
		};
		const page = await budget.race(store.readEntryRange!(sessionId, entriesQuery));
		writesAwaited = true;
		// The store answered on a turn of its own: render and match the page on the call's turn.
		await budget.takeTurn();
		return page;
	};
	return {
		page: (fromSeq, toSeq, budget, maxChars = PAGE_CHARS, raw = false) =>
			read({ fromSeq, toSeq, maxChars, ...(raw ? { raw } : {}) }, budget),
		pick: (seqs, budget, raw = false) =>
			read(
				{ fromSeq: seqs[0] ?? 1, toSeq: seqs.at(-1) ?? 0, seqs, maxChars: PAGE_CHARS, ...(raw ? { raw } : {}) },
				budget,
			),
	};
}

export function renderedLines(entry: SessionEntry): string[] {
	return entryLines(entry).flatMap((line) => line.split("\n"));
}

function sliceCodePoints(text: string, limit: number): string {
	if (limit <= 0 || text.length === 0) return "";
	if (text.length <= limit) return text;
	let end = limit;
	if (isSplitSurrogatePair(text, end)) end--;
	return text.slice(0, end);
}

export function oneLine(text: string, limit: number): string {
	const source = String(text ?? "");
	let flat = "";
	let pendingSpace = false;
	for (let i = 0; i < source.length && flat.length <= limit; i++) {
		const ch = source[i]!;
		if (/\s/.test(ch)) {
			if (flat.length > 0) pendingSpace = true;
			continue;
		}
		if (pendingSpace) {
			flat += " ";
			pendingSpace = false;
			if (flat.length > limit) break;
		}
		flat += ch;
	}
	return flat.length > limit ? `${sliceCodePoints(flat, limit)}…` : flat;
}

export interface RenderedEntry {
	readonly seq: number;
	readonly lineCount: number;
	lineAt(index: number): string;
	sliceLines(startLine: number, endLine: number): string[];
}

function smallRenderedEntry(seq: number, lines: readonly string[]): RenderedEntry {
	return {
		seq,
		lineCount: lines.length,
		lineAt: (index) => lines[index] ?? "",
		sliceLines: (startLine, endLine) => lines.slice(startLine, endLine + 1),
	};
}

async function largeRenderedEntry(seq: number, utf8: Uint8Array, budget: HistoryCallBudget): Promise<RenderedEntry> {
	if (utf8.byteLength === 0) return smallRenderedEntry(seq, []);
	const starts: number[] = [0];
	for (let offset = 0; offset < utf8.byteLength; offset += UTF8_SCAN_SLICE_BYTES) {
		const end = Math.min(utf8.byteLength, offset + UTF8_SCAN_SLICE_BYTES);
		const sub = utf8.subarray(0, end);
		for (let nl = sub.indexOf(10, offset); nl !== -1; nl = sub.indexOf(10, nl + 1)) {
			starts.push(nl + 1);
		}
		await budget.pace();
	}
	const lineStarts = Uint32Array.from(starts);
	const lineEndByte = (index: number): number =>
		index + 1 < lineStarts.length ? lineStarts[index + 1]! - 1 : utf8.byteLength;
	const lineAt = (index: number): string => {
		if (index < 0 || index >= lineStarts.length) return "";
		return utf8Decoder.decode(utf8.subarray(lineStarts[index]!, lineEndByte(index)));
	};
	return {
		seq,
		lineCount: lineStarts.length,
		lineAt,
		sliceLines(startLine, endLine) {
			const clampedStart = Math.max(0, startLine);
			const clampedEnd = Math.min(lineStarts.length - 1, endLine);
			if (clampedStart > clampedEnd) return [];
			const out: string[] = [];
			for (let i = clampedStart; i <= clampedEnd; i++) out.push(lineAt(i));
			return out;
		},
	};
}

function rawByteLength(chunks: readonly Uint8Array[]): number {
	return chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
}

/** Whether a read returned `item` as stored JSON of more than {@link LARGE_ENTRY_BYTES}: it is rendered on its own. */
function isLargeRawEntry(item: SessionEntryAt): boolean {
	return item.rawChunks !== undefined && rawByteLength(item.rawChunks) > LARGE_ENTRY_BYTES;
}

/**
 * Whether a pattern worker took `item`'s stored bytes: a buffer handed to another thread is left empty here. (An entry
 * a store returned as an empty buffer of its own would read as taken too, and is only read again.)
 */
function handedOver(item: SessionEntryAt): boolean {
	return item.rawChunks?.some((chunk) => chunk.byteLength === 0 && chunk.buffer.byteLength === 0) === true;
}

/** An entry a store read returned as its stored JSON, parsed as the store parses entries it returns parsed. */
function parseRawEntry(chunks: readonly Uint8Array[], formatVersion: number | undefined): SessionEntry {
	const parsed = JSON.parse(
		utf8Decoder.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)),
	) as SessionEntry;
	// Before format 3, a custom message's role was `hookMessage`.
	if (
		formatVersion === undefined ||
		formatVersion >= 3 ||
		parsed?.type !== "message" ||
		(parsed.message as { readonly role?: string }).role !== "hookMessage"
	)
		return parsed;
	return { ...parsed, message: { ...parsed.message, role: "custom" } } as SessionEntry;
}

async function materializeEntry(
	item: SessionEntryAt,
	budget: HistoryCallBudget,
): Promise<{ readonly entry: RenderedEntry } | { readonly timedOut: true }> {
	// A raw read returns small entries as their JSON too; they are parsed here, as a read that is not raw parses them.
	if (item.rawChunks === undefined || rawByteLength(item.rawChunks) <= LARGE_ENTRY_BYTES) {
		const lines = renderedLines(
			item.rawChunks === undefined ? item.entry : parseRawEntry(item.rawChunks, item.rawFormatVersion),
		);
		await budget.pace();
		return { entry: smallRenderedEntry(item.seq, lines) };
	}
	const workerResult = await renderRawEntryInWorker(
		item.rawChunks,
		PREVIEW_CHARS,
		budget.remainingMs(),
		budget.signal,
		item.rawFormatVersion,
	);
	if ("timedOut" in workerResult) return workerResult;
	return { entry: await largeRenderedEntry(item.seq, workerResult.renderedUtf8, budget) };
}

export interface SeqRange {
	readonly start: number;
	readonly end: number;
}

export interface SeqCursor {
	readonly seq: number;
	readonly line: number;
	readonly char: number;
}

export interface SessionPlace {
	readonly store: SessionStore;
	readonly sessionId: string;
	urlWith(query: { readonly cursor?: string }, ranges?: readonly SeqRange[]): string;
}

export function rangeText(ranges: readonly SeqRange[]): string {
	return ranges.map((range) => `${range.start}-${range.end}`).join(",");
}

export function formatReadCursor(seq: number, line: number, char: number): string | undefined {
	if (char > 0) return `${seq}.${line}.${char}`;
	if (line > 0) return `${seq}.${line}`;
	return undefined;
}

export function mergeSeqRanges(ranges: readonly SeqRange[]): SeqRange[] {
	const merged: { start: number; end: number }[] = [];
	for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
		const previous = merged.at(-1);
		if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
		else merged.push({ ...range });
	}
	return merged;
}

interface EntryStop {
	readonly seq: number;
	readonly line: number;
	readonly char: number;
	readonly reason: BudgetStop;
}

class RangeReader {
	private readonly place: SessionPlace;
	private readonly raw: boolean;
	private readonly cursor: SeqCursor | undefined;
	private readonly budget: HistoryCallBudget;
	private readonly pager: EntryPager;
	private readonly ranges: SeqRange[];
	private readonly out: string[] = [];
	private lastSeq = Number.POSITIVE_INFINITY;
	private emitted = false;
	private progressed = false;

	constructor(
		place: SessionPlace,
		requested: readonly SeqRange[],
		raw: boolean,
		cursor: SeqCursor | undefined,
		budget: HistoryCallBudget,
	) {
		this.place = place;
		this.raw = raw;
		this.cursor = cursor;
		this.budget = budget;
		this.pager = entryPager(place.store, place.sessionId);
		this.ranges = mergeSeqRanges(requested)
			.map((range) => ({ start: Math.max(range.start, cursor?.seq ?? 1), end: range.end }))
			.filter((range) => range.start <= range.end);
	}

	async run(): Promise<string> {
		this.budget.holdProgressFloor();
		for (const [index, range] of this.ranges.entries()) {
			const stopped = await this.readRange(index, range);
			if (stopped !== undefined) return stopped;
		}
		const first = this.ranges[0];
		if (first !== undefined && first.start > this.lastSeq)
			return `Requested entry ${first.start} is beyond end of session (${this.lastSeq} entries total).`;
		return this.out.join("\n");
	}

	private async readRange(index: number, range: SeqRange): Promise<string | undefined> {
		let headed = false;
		for (let pos = range.start; pos <= Math.min(range.end, this.lastSeq); ) {
			const reason = this.budget.spent();
			if (reason && this.progressed) return this.stopAt({ ...this.resumeAt(pos), reason }, index, range.end);
			let page: SessionEntriesPage;
			try {
				page = await this.pager.page(
					pos,
					Math.min(range.end, pos + this.budget.rowAllowance(PAGE_SEQS) - 1),
					this.budget,
				);
			} catch (error) {
				if (isHistoryDeadlineError(error)) {
					return this.stopAt({ ...this.resumeAt(pos), reason: "time" }, index, range.end);
				}
				throw error;
			}
			this.progressed = true;
			this.budget.markProgress();
			this.lastSeq = page.lastSeq;
			if (pos > this.lastSeq) return undefined;
			if (!this.raw && !headed) {
				const end = Math.min(range.end, this.lastSeq);
				const selected = end < Number.MAX_SAFE_INTEGER ? `${range.start}-${end}` : `${range.start} onward`;
				const total = Number.isFinite(this.lastSeq) ? ` of ${this.lastSeq}` : "";
				this.write(`# session ${this.place.sessionId} entries ${selected}${total}`);
				headed = true;
			}
			for (const item of page.entries) {
				const stopped = await this.writeEntry(item);
				if (stopped !== undefined) {
					if (stopped.seq > Math.min(range.end, this.lastSeq) && index + 1 >= this.ranges.length) return undefined;
					return this.stopAt(stopped, index, range.end);
				}
			}
			this.budget.takeRows(page.throughSeq - pos + 1);
			pos = page.throughSeq + 1;
		}
		return undefined;
	}

	private async writeEntry(item: SessionEntryAt): Promise<EntryStop | undefined> {
		const { seq } = item;
		const startLine = this.cursor !== undefined && seq === this.cursor.seq ? this.cursor.line : 0;
		const startChar = this.cursor !== undefined && seq === this.cursor.seq ? this.cursor.char : 0;
		const materialized = await materializeEntry(item, this.budget);
		if ("timedOut" in materialized) return { seq, line: startLine, char: startChar, reason: "time" };
		const rendered = materialized.entry;
		for (let line = startLine; line < rendered.lineCount; line++) {
			const charOffset = line === startLine ? startChar : 0;
			const full = rendered.lineAt(line);
			const text = charOffset > 0 ? full.slice(charOffset) : full;
			const size = lineBytes(text);
			if (!this.budget.fits(size)) {
				if (this.emitted) return { seq, line, char: charOffset, reason: "byte" };
				const piece = cutTextToUtf8Bytes(text, this.budget.bytesAvailable() - 1);
				if (piece.length === 0) return { seq, line, char: charOffset, reason: "byte" };
				this.write(piece);
				this.emitted = true;
				const nextChar = charOffset + piece.length;
				if (nextChar < full.length) return { seq, line, char: nextChar, reason: "byte" };
				if (line + 1 < rendered.lineCount) return { seq, line: line + 1, char: 0, reason: "byte" };
				return { seq: seq + 1, line: 0, char: 0, reason: "byte" };
			}
			this.write(text);
			this.emitted = true;
			if (line % 256 === 255) await this.budget.pace();
		}
		await this.budget.pace();
		return undefined;
	}

	private resumeAt(seq: number): SeqCursor {
		if (this.cursor !== undefined && seq === this.cursor.seq)
			return { seq, line: this.cursor.line, char: this.cursor.char };
		return { seq, line: 0, char: 0 };
	}

	private write(line: string): void {
		this.out.push(line);
		this.budget.spend(lineBytes(line));
	}

	private stopAt(stop: EntryStop, index: number, end: number): string {
		const rest = [{ start: stop.seq, end }, ...this.ranges.slice(index + 1)]
			.map((range) => ({
				start: range.start,
				end: Math.min(range.end, this.lastSeq),
			}))
			.filter((range) => range.start <= range.end);
		const cursor = formatReadCursor(stop.seq, stop.line, stop.char);
		const url = `${this.place.urlWith(cursor === undefined ? {} : { cursor }, rest)}${this.raw ? ":raw" : ""}`;
		const totalText = Number.isFinite(this.lastSeq) ? ` of ${this.lastSeq}` : "";
		const coveredSeq = Number.isFinite(this.lastSeq) ? Math.min(stop.seq, this.lastSeq) : stop.seq;
		this.out.push(`[read up to entry ${coveredSeq}${totalText}; ${stopText(stop.reason)}; continue with ${url}]`);
		return this.out.join("\n");
	}
}

export function readSessionRanges(
	place: SessionPlace,
	requested: readonly SeqRange[],
	raw: boolean,
	cursor: SeqCursor | undefined,
	budget: HistoryCallBudget,
): Promise<string> {
	return new RangeReader(place, requested, raw, cursor, budget).run();
}

type OutlineKind = "user" | "compaction" | "branch summary";

interface OutlineItem {
	readonly seq: number;
	readonly at: string;
	readonly kind: OutlineKind;
	readonly preview: string;
}

const COUNT_LABELS = [
	["user", "user turn", "user turns"],
	["assistant", "assistant message", "assistant messages"],
	["toolResult", "tool result", "tool results"],
	["bash", "bash run", "bash runs"],
	["compaction", "compaction", "compactions"],
	["branchSummary", "branch summary", "branch summaries"],
	["sessionSummary", "session summary", "session summaries"],
	["customMessage", "custom message", "custom messages"],
	["other", "other entry", "other entries"],
] as const;
type CountKey = (typeof COUNT_LABELS)[number][0];

function messageText(content: string | readonly { readonly type?: string; readonly text?: string }[]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
		.join(" ");
}

function classify(entry: SessionEntry): WorkerOutlineInfo {
	const at = timestamp(entry.timestamp);
	switch (entry.type) {
		case "message":
			switch (entry.message.role) {
				case "user":
					return {
						count: "user",
						item: { at, kind: "user", preview: oneLine(messageText(entry.message.content), PREVIEW_CHARS) },
					};
				case "assistant":
					return { count: "assistant" };
				case "toolResult":
					return { count: "toolResult" };
				case "bashExecution":
					return { count: "bash" };
				case "custom":
					return { count: "customMessage" };
				case "branchSummary":
					return {
						count: "branchSummary",
						item: { at, kind: "branch summary", preview: oneLine(entry.message.summary, PREVIEW_CHARS) },
					};
				default:
					return { count: "other" };
			}
		case "compaction":
			return {
				count: "compaction",
				item: { at, kind: "compaction", preview: oneLine(entry.summary, PREVIEW_CHARS) },
			};
		case "branch_summary":
			return {
				count: "branchSummary",
				item: { at, kind: "branch summary", preview: oneLine(entry.summary, PREVIEW_CHARS) },
			};
		case "session_summary":
			return { count: "sessionSummary" };
		case "custom_message":
			return { count: "customMessage" };
		default:
			return { count: "other" };
	}
}

async function classifyEntryAt(
	item: SessionEntryAt,
	budget: HistoryCallBudget,
): Promise<WorkerOutlineInfo | { readonly timedOut: true }> {
	if (item.rawChunks === undefined) return classify(item.entry);
	const res = await renderRawEntryInWorker(
		item.rawChunks,
		PREVIEW_CHARS,
		budget.remainingMs(),
		budget.signal,
		item.rawFormatVersion,
	);
	if ("timedOut" in res) return res;
	return res.outline;
}

function formatCountsLine(fromSeq: number, covered: number, counts: ReadonlyMap<CountKey, number>): string {
	return `entries ${fromSeq}-${covered}: ${
		COUNT_LABELS.flatMap(([key, one, many]) => {
			const count = counts.get(key) ?? 0;
			return count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];
		}).join(", ") || "nothing"
	}`;
}

function formatOutlineCursor(resumeSeq: number, pendingSeq?: number): string {
	if (pendingSeq !== undefined && pendingSeq > 0 && pendingSeq < resumeSeq) {
		return `${resumeSeq}.0.0.${pendingSeq}`;
	}
	return String(resumeSeq);
}

export async function outlineSession(
	place: SessionPlace,
	headerLines: readonly string[],
	fromSeq: number,
	budget: HistoryCallBudget,
	pendingSeq?: number,
): Promise<string> {
	const pager = entryPager(place.store, place.sessionId);
	const counts = new Map<CountKey, number>();
	let countsBeforePending = new Map<CountKey, number>();
	let pending: OutlineItem | undefined;
	const itemLines: string[] = [];
	let itemBytes = 0;
	let lastSeq = Number.POSITIVE_INFINITY;
	let pos = fromSeq;
	let stopped:
		| {
				reason: BudgetStop;
				coveredSeq: number;
				resumeSeq: number;
				resumePendingSeq?: number;
				usedCounts: ReadonlyMap<CountKey, number>;
		  }
		| undefined;
	const headingReserve = 300;
	const formatItem = (item: OutlineItem, endSeq: number): string =>
		`${place.urlWith({}, [{ start: item.seq, end: endSeq }])} | ${item.at} | ${item.kind}: ${item.preview}`;
	const stopAt = (reason: BudgetStop, stopSeq: number): void => {
		if (pending !== undefined && pending.seq > fromSeq) {
			stopped = {
				reason,
				coveredSeq: pending.seq - 1,
				resumeSeq: pending.seq,
				usedCounts: countsBeforePending,
			};
			pending = undefined;
			return;
		}
		const resumePendingSeq = pending !== undefined ? pending.seq : undefined;
		pending = undefined;
		stopped = {
			reason,
			coveredSeq: stopSeq - 1,
			resumeSeq: stopSeq,
			...(resumePendingSeq !== undefined && resumePendingSeq < stopSeq ? { resumePendingSeq } : {}),
			usedCounts: counts,
		};
	};

	let pendingLoaded = !(pendingSeq !== undefined && pendingSeq > 0 && pendingSeq < fromSeq);
	budget.holdProgressFloor();
	while (pos <= lastSeq && stopped === undefined) {
		const reason = budget.spent();
		if (reason && pos > fromSeq) {
			stopAt(reason, pos);
			break;
		}
		let page: SessionEntriesPage;
		try {
			page = await pager.page(pos, pos + budget.rowAllowance(OUTLINE_PAGE_SEQS) - 1, budget);
		} catch (error) {
			if (isHistoryDeadlineError(error)) {
				if (!pendingLoaded && pendingSeq !== undefined) {
					pending = { seq: pendingSeq, at: "", kind: "user", preview: "" };
				}
				stopAt("time", pos);
				break;
			}
			throw error;
		}
		if (!pendingLoaded && pendingSeq !== undefined && pos <= page.lastSeq) {
			pendingLoaded = true;
			budget.holdProgressFloor();
			let pendingPage: SessionEntriesPage | undefined;
			try {
				pendingPage = await pager.page(pendingSeq, pendingSeq, budget);
			} catch (error) {
				if (isHistoryDeadlineError(error)) {
					pending = { seq: pendingSeq, at: "", kind: "user", preview: "" };
					stopAt("time", fromSeq);
					break;
				}
				throw error;
			}
			const pendingEntry = pendingPage.entries.find((item) => item.seq === pendingSeq);
			if (pendingEntry !== undefined) {
				const info = await classifyEntryAt(pendingEntry, budget);
				if ("timedOut" in info) {
					pending = { seq: pendingSeq, at: "", kind: "user", preview: "" };
					stopAt("time", fromSeq);
					break;
				}
				if (info.item !== undefined) {
					pending = { seq: pendingSeq, ...info.item };
				}
			}
		}
		lastSeq = page.lastSeq;
		if (pos > lastSeq) break;
		let prevSeq = pos - 1;
		for (const entryAt of page.entries) {
			if (entryAt.seq > prevSeq + 1) {
				counts.set("other", (counts.get("other") ?? 0) + (entryAt.seq - prevSeq - 1));
			}
			prevSeq = entryAt.seq;
			const info = await classifyEntryAt(entryAt, budget);
			if ("timedOut" in info) {
				stopAt("time", entryAt.seq);
				break;
			}
			if (info.item !== undefined) {
				if (pending !== undefined) {
					const line = formatItem(pending, entryAt.seq - 1);
					if (
						!budget.fits(headingReserve + itemBytes + lineBytes(line)) &&
						itemLines.length > 0 &&
						pending.seq > fromSeq
					) {
						stopAt("byte", entryAt.seq);
						break;
					}
					itemLines.push(line);
					itemBytes += lineBytes(line);
				}
				countsBeforePending = new Map(counts);
				pending = { seq: entryAt.seq, ...info.item };
			}
			counts.set(info.count, (counts.get(info.count) ?? 0) + 1);
		}
		if (stopped !== undefined) break;
		if (page.throughSeq > prevSeq) {
			counts.set("other", (counts.get("other") ?? 0) + (page.throughSeq - prevSeq));
		}
		budget.takeRows(page.throughSeq - pos + 1);
		budget.markProgress();
		pos = page.throughSeq + 1;
		await budget.pace();
	}
	if (fromSeq > lastSeq) return `Requested entry ${fromSeq} is beyond end of session (${lastSeq} entries total).`;
	if (stopped === undefined && pending !== undefined) {
		const line = formatItem(pending, pos - 1);
		if (!budget.fits(headingReserve + itemBytes + lineBytes(line)) && itemLines.length > 0 && pending.seq > fromSeq) {
			stopAt("byte", pos);
		} else {
			itemLines.push(line);
			itemBytes += lineBytes(line);
		}
	}
	const covered = stopped ? stopped.coveredSeq : pos - 1;
	const activeCounts = stopped ? stopped.usedCounts : counts;
	const totalText = Number.isFinite(lastSeq) ? `${lastSeq} entries, ` : "";
	const ofTotal = Number.isFinite(lastSeq) ? ` of ${lastSeq}` : "";
	const out = [
		...(fromSeq === 1
			? [
					`# session ${place.sessionId}: ${totalText}too long to read whole; open a part with its :N-M range`,
					...headerLines.slice(1),
				]
			: [`# session ${place.sessionId} outline from entry ${fromSeq}${ofTotal}`]),
		...(covered >= fromSeq ? [formatCountsLine(fromSeq, covered, activeCounts)] : []),
		...itemLines,
	];
	if (stopped !== undefined) {
		const verb = stopped.reason === "byte" ? "lists" : "covers";
		const cursor = formatOutlineCursor(stopped.resumeSeq, stopped.resumePendingSeq);
		const progressText =
			covered >= fromSeq
				? `outline ${verb} entries ${fromSeq}-${covered}${ofTotal}`
				: `outline up to entry ${fromSeq}${ofTotal}`;
		out.push(`[${progressText}; ${stopText(stopped.reason)}; continue with ${place.urlWith({ cursor })}]`);
	}
	budget.spend(out.reduce((sum, line) => sum + lineBytes(line), 0));
	return out.join("\n");
}

export async function readWholeOrOutline(
	place: SessionPlace,
	headerLines: readonly string[],
	budget: HistoryCallBudget,
	wholeLimitSeqs: number,
): Promise<string> {
	const pager = entryPager(place.store, place.sessionId);
	let lastSeq: number;
	budget.holdProgressFloor();
	try {
		const probe = await pager.page(1, 0, budget);
		lastSeq = probe.lastSeq;
	} catch (error) {
		if (isHistoryDeadlineError(error)) {
			return [
				...headerLines,
				`[read up to entry 1; ${stopText("time")}; continue with ${place.urlWith({ cursor: "1" })}]`,
			].join("\n");
		}
		throw error;
	}
	if (lastSeq > wholeLimitSeqs) return outlineSession(place, headerLines, 1, budget);
	const lines = [...headerLines];
	let bytes = lines.reduce((sum, line) => sum + lineBytes(line), 0);
	let pos = 1;
	let progressed = false;
	while (pos <= lastSeq) {
		const reason = budget.spent();
		if (reason && progressed) {
			lines.push(
				`[read up to entry ${pos} of ${lastSeq}; ${stopText(reason)}; continue with ${place.urlWith({}, [{ start: pos, end: lastSeq }])}]`,
			);
			budget.spend(bytes);
			return lines.join("\n");
		}
		let page: SessionEntriesPage;
		try {
			page = await pager.page(pos, Math.min(lastSeq, pos + budget.rowAllowance(PAGE_SEQS) - 1), budget);
		} catch (error) {
			if (isHistoryDeadlineError(error)) {
				lines.push(
					`[read up to entry ${pos} of ${lastSeq}; ${stopText("time")}; continue with ${place.urlWith({}, [{ start: pos, end: lastSeq }])}]`,
				);
				budget.spend(bytes);
				return lines.join("\n");
			}
			throw error;
		}
		progressed = true;
		budget.markProgress();
		for (const item of page.entries) {
			if (item.rawChunks !== undefined) {
				return outlineSession(place, headerLines, 1, budget);
			}
			for (const line of renderedLines(item.entry)) {
				bytes += lineBytes(line);
				if (!budget.fits(bytes)) {
					return outlineSession(place, headerLines, 1, budget);
				}
				lines.push(line);
			}
			await budget.pace();
		}
		budget.takeRows(page.throughSeq - pos + 1);
		pos = page.throughSeq + 1;
	}
	budget.spend(bytes);
	return lines.join("\n");
}

export interface SearchResume {
	readonly seq: number;
	readonly matchIndex: number;
	readonly lineOffset?: number;
}

export type RegexEngine = "literal" | "native-only" | "both";

export function selectRegexEngine(
	normalized: { readonly pattern: string; readonly flags: string },
	literal: boolean,
	multiline: boolean,
): RegexEngine {
	if (literal) return "literal";
	try {
		new RegExp(normalized.pattern, normalized.flags);
		return "both";
	} catch (error) {
		try {
			const flagPrefix = multiline
				? `(?${normalized.flags.includes("s") ? "s" : ""}${normalized.flags.includes("m") ? "m" : "-m"})`
				: normalized.flags.includes("s")
					? "(?s)"
					: "";
			const native = loadNativeSearchBinding()?.search?.("", {
				pattern: `${flagPrefix}${normalized.pattern}`,
				ignoreCase: normalized.flags.includes("i"),
				multiline,
				contextBefore: 0,
				contextAfter: 0,
			});
			if (native && !native.error) return "native-only";
		} catch {}
		throw error;
	}
}

function scanCharacterClass(pattern: string, start: number): number {
	let j = start + 1;
	while (j < pattern.length) {
		const c = pattern[j]!;
		if (c === "\\") {
			j += 2;
			continue;
		}
		if (c === "]") return j + 1;
		j++;
	}
	return j;
}

function lineNumberAt(newlines: readonly number[], index: number): number {
	let low = 0;
	let high = newlines.length;
	while (low < high) {
		const mid = (low + high) >> 1;
		if (newlines[mid]! < index) low = mid + 1;
		else high = mid;
	}
	return low;
}

const START_OF_TEXT = "(?:(?<![\\s\\S]))";
const NEVER = "(?:(?!))";

function startAt(offset: number): string {
	return offset === 0 ? START_OF_TEXT : offset < 0 ? NEVER : `(?:(?<=(?<![\\s\\S])[\\s\\S]{${offset}}))`;
}

function workerWindowPattern(
	pattern: string,
	caret: boolean,
	start: { readonly inside: string; readonly outside: string },
): { readonly pattern: string; readonly anchored: boolean } {
	const lookbehinds = [false];
	let anchored = false;
	let out = "";
	for (let i = 0; i < pattern.length; ) {
		const ch = pattern[i]!;
		const inside = lookbehinds[lookbehinds.length - 1]!;
		if (ch === "\\" && i + 1 < pattern.length) {
			const next = pattern[i + 1]!;
			if (next === "Q") {
				const endQuote = pattern.indexOf("\\E", i + 2);
				const end = endQuote === -1 ? pattern.length : endQuote + 2;
				out += pattern.slice(i, end);
				i = end;
				continue;
			}
			if (next === "A") {
				out += inside ? start.inside : start.outside;
				anchored ||= !inside;
			} else out += next === "z" ? "(?![\\s\\S])" : ch + next;
			i += 2;
			continue;
		}
		if (ch === "[") {
			const end = scanCharacterClass(pattern, i);
			out += pattern.slice(i, end);
			i = end;
			continue;
		}
		if (ch === "^" && caret) {
			out += inside ? start.inside : start.outside;
			anchored ||= !inside;
			i++;
			continue;
		}
		if (ch === "(") lookbehinds.push(inside || pattern.startsWith("(?<=", i) || pattern.startsWith("(?<!", i));
		else if (ch === ")" && lookbehinds.length > 1) lookbehinds.pop();
		out += ch;
		i++;
	}
	return { pattern: out, anchored };
}

function matchMultilineNative(
	text: string,
	firstEntryChars: number,
	normalized: { readonly pattern: string; readonly flags: string },
	ignoreCase: boolean,
	maxCount: number,
): MultilineSpan[] {
	const newlines: number[] = [];
	for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) newlines.push(i);
	const maxStartLine = lineNumberAt(newlines, Math.max(0, firstEntryChars - 1));
	const multiline = normalized.flags.includes("m");
	const flagPrefix = `(?${normalized.flags.includes("s") ? "s" : ""}${multiline ? "m" : "-m"})`;
	const native = loadNativeSearchBinding()?.search?.(text, {
		pattern: `${flagPrefix}${normalized.pattern}`,
		ignoreCase,
		multiline: true,
		contextBefore: 0,
		contextAfter: 0,
		maxCount: Math.max(1, maxCount),
	});
	if (!native || native.error) return [];
	const spans: MultilineSpan[] = [];
	for (const match of native.matches) {
		const startLine = match.lineNumber - 1;
		if (startLine > maxStartLine) break;
		let lineSpan = 0;
		for (let i = match.line.indexOf("\n"); i !== -1; i = match.line.indexOf("\n", i + 1)) lineSpan++;
		spans.push({ startLine, endLine: startLine + lineSpan });
	}
	return spans;
}

export interface MultilineWindow {
	readonly text: string;
	readonly lineCount: number;
	readonly ownedFrom: number;
	readonly ownedTo: number;
	readonly cut: boolean;
	readonly entryStart?: number;
}

export async function matchMultilineWindow(
	window: MultilineWindow,
	normalized: { readonly pattern: string; readonly flags: string },
	ignoreCase: boolean,
	literal: boolean,
	engine: RegexEngine,
	budget: HistoryCallBudget,
): Promise<readonly MultilineSpan[] | "timedOut"> {
	const text = window.cut ? `${window.text}\n${WINDOW_CUT_LINE}` : window.text;
	if (engine === "native-only")
		return matchMultilineNative(text, window.ownedTo, normalized, ignoreCase, window.lineCount + 1).filter(
			(span) => span.endLine < window.lineCount,
		);
	const entryStart = window.entryStart ?? 0;
	const caret =
		entryStart !== 0 && !normalized.flags.includes("m") && !MULTILINE_MODIFIER_SYNTAX.test(normalized.pattern);
	const inside = startAt(entryStart);
	const main = literal
		? { pattern: normalized.pattern, anchored: false }
		: workerWindowPattern(normalized.pattern, caret, { inside, outside: entryStart > 0 ? NEVER : inside });
	const startPattern =
		main.anchored && entryStart > 0 && entryStart === window.ownedFrom
			? workerWindowPattern(normalized.pattern, caret, { inside, outside: inside }).pattern
			: undefined;
	const search = (searched: string) =>
		matchMultilineInWorker(
			searched,
			window.ownedFrom,
			window.ownedTo,
			main.pattern,
			normalized.flags,
			ignoreCase,
			literal,
			budget.remainingMs(),
			budget.signal,
			startPattern,
		);
	const res = await search(text);
	if (res.timedOut) return "timedOut";
	const spans = res.matches.filter((span) => span.endLine < window.lineCount);
	if (!window.cut || literal || !LOOKAHEAD_SYNTAX.test(normalized.pattern)) return spans;
	const ended = await search(`${window.text}\n`);
	if (ended.timedOut) return "timedOut";
	const kept = new Set(
		ended.matches
			.filter((span) => span.endLine < window.lineCount)
			.map((span) => `${span.startLine}:${span.endLine}`),
	);
	return spans.filter((span) => kept.has(`${span.startLine}:${span.endLine}`));
}

export interface SearchCheckpoint {
	readonly lines: number;
	readonly match: number;
	readonly next: SearchResume;
}

export interface SessionSearchResult {
	readonly lines: string[];
	readonly checkpoints: readonly SearchCheckpoint[];
	readonly lastSeq: number;
	readonly coveredFromSeq: number;
	readonly coveredThroughSeq: number;
	readonly windowCut: boolean;
	/** Entries the search scanned because the search index doesn't cover them yet, though it could narrow the pattern. */
	readonly unindexedScanned: number;
	readonly skipped?: number;
	readonly stopped?: { readonly reason: BudgetStop; readonly resume: SearchResume };
	/**
	 * Where the byte budget ran out among the matching lines of entry `seq`, after one of them: how many it didn't show,
	 * and the entry's line, from 0, where the first of them is.
	 */
	readonly moreInEntry?: { readonly seq: number; readonly lines: number; readonly line: number };
}

export interface SessionSearchRequest {
	readonly place: SessionPlace;
	readonly label: string;
	readonly request: InternalSearchRequest;
	readonly prefilter: LiteralQuery | undefined;
	readonly fromSeq: number;
	readonly fromMatchIndex?: number;
	readonly fromLineOffset?: number;
	readonly ranges: readonly SeqRange[] | undefined;
	readonly budget: HistoryCallBudget;
	readonly emittedBefore?: boolean;
	readonly deferCut?: boolean;
	/** The matches the search shows before it only counts the rest; absent, it shows as many as its byte budget fits. */
	readonly maxMatches?: number;
}

interface EntryMatchUnit {
	readonly startLine: number;
	readonly endSeq: number;
	readonly endLine: number;
}

/** A candidate a pattern worker parsed, rendered and matched: its rendering, its matching lines, and their characters. */
interface PrematchedEntry {
	readonly entry: RenderedEntry | null;
	readonly matched: readonly number[];
	readonly chars: number;
}

interface WindowPart {
	readonly seq: number;
	readonly lines: readonly string[];
	readonly lineOffset: number;
}

type SearchStep =
	| { readonly next: number }
	| { readonly stop: { readonly reason: BudgetStop; readonly resume: SearchResume } };

class SessionSearcher {
	private readonly search: SessionSearchRequest;
	private readonly pager: EntryPager;
	private readonly index: SessionSearchIndex | undefined;
	private readonly normalized: { readonly pattern: string; readonly flags: string };
	private readonly ignoreCase: boolean;
	private readonly multiline: boolean;
	private readonly engine: RegexEngine;
	private readonly lookbehind: boolean;
	private examined = false;
	private coverage: { indexedSeq: number; lastSeq: number; generation?: string; revision?: string } | undefined;
	private lastSeq = 0;
	private startTimedOut = false;
	private readonly lines: string[] = [];
	private readonly entryCache = new Map<number, RenderedEntry | null>();
	/** Entries read ahead of the search, each as the page a read of it alone returns (`readAheadFrom`). */
	private readonly readAhead = new Map<number, SessionEntriesPage>();
	/** The entries the search expects to read next, in ascending order: the index's candidates and their context. */
	private planned: readonly number[] = [];
	private shown = 0;
	private more = 0;
	private firstMore: SearchResume | undefined;
	/** The search reads entries in order through this one, where the index's candidates were dense (`readsInOrder`). */
	private inOrderThrough: number | undefined;
	private countedThrough = 0;
	private coveredFromSeq = 1;
	private coveredThroughSeq = 0;
	private lastEmitted = { seq: 0, line: -1 };
	private emittedAny: boolean;
	private skipped: number | undefined;
	private moreInEntry: SessionSearchResult["moreInEntry"];
	private unindexedScanned = 0;
	private readonly checkpoints: SearchCheckpoint[] = [];
	private windowCut = false;
	private windowRowsLeft = WINDOW_MAX_SEQS + 2 * CONTEXT_SPAN_SEQS;
	/** Whether a batch took the native engine longer than {@link NATIVE_ON_THREAD_MS} here: later ones go to a worker. */
	private nativeOffThread = false;
	/** The candidates of the index's current page that a pattern worker matched (`prematchCandidates`). */
	private readonly prematched = new Map<number, PrematchedEntry>();
	private matchRequest: EntryMatchRequest | undefined;
	/** The matching lines of the entries of the page being searched, and of those its context lines have reached. */
	private readonly matchLines = new Map<number, readonly number[]>();

	constructor(search: SessionSearchRequest) {
		this.search = search;
		this.emittedAny = search.emittedBefore === true;
		this.pager = entryPager(search.place.store, search.place.sessionId);
		this.index = search.place.store.searchIndex;
		this.normalized = normalizeSearchPattern(search.request.pattern, search.request.ignoreCase);
		this.ignoreCase = this.normalized.flags.includes("i");
		this.multiline = isMultilineSearchPattern(
			search.request.pattern,
			search.request.ignoreCase,
			search.request.literal,
		);
		this.engine = selectRegexEngine(this.normalized, search.request.literal, this.multiline);
		this.lookbehind = this.engine === "both" && LOOKBEHIND_SYNTAX.test(this.normalized.pattern);
	}

	async run(): Promise<SessionSearchResult> {
		const segments = this.segments();
		this.coveredFromSeq = segments[0]?.start ?? this.search.fromSeq;
		await this.search.budget.pace();
		this.search.budget.holdProgressFloor();
		await this.start();
		await this.search.budget.pace();
		if (this.startTimedOut) {
			return this.finish({
				reason: "time",
				resume: {
					seq: this.coveredFromSeq,
					matchIndex: this.search.fromMatchIndex ?? 0,
					...(this.search.fromLineOffset ? { lineOffset: this.search.fromLineOffset } : {}),
				},
			});
		}
		const { budget } = this.search;
		let started = false;
		for (const segment of segments) {
			for (let pos = segment.start; pos <= Math.min(segment.end, this.lastSeq); ) {
				const reason = budget.spent();
				if (reason && started) return this.finish({ reason, resume: { seq: pos, matchIndex: 0 } });
				if (this.firstMore !== undefined && pos > this.firstMore.seq + EXTRA_COUNT_SEQS)
					return this.finish(undefined, false);
				started = true;
				const indexed = this.indexCovers(pos);
				const step = indexed ? await this.searchIndexed(pos, segment.end) : await this.scanPage(pos, segment.end);
				if (!indexed && this.indexNarrows()) this.unindexedScanned += Math.max(0, this.coveredThroughSeq - pos + 1);
				if ("stop" in step) return this.finish(step.stop);
				pos = step.next;
			}
		}
		return this.finish(undefined, true);
	}

	private async start(): Promise<void> {
		const { place, budget } = this.search;
		if (this.index !== undefined) {
			try {
				const found = await budget.race(this.index.coverage(place.sessionId, HISTORY_TEXT_FORMAT));
				this.coverage = found
					? {
							indexedSeq: found.indexedSeq,
							lastSeq: found.lastSeq,
							generation: found.generation,
							revision: found.revision,
						}
					: undefined;
			} catch (error) {
				if (isHistoryDeadlineError(error)) {
					this.startTimedOut = true;
					return;
				}
				if (budget.signal?.aborted) throw error;
				this.coverage = undefined;
			}
		}
		if (this.coverage !== undefined) {
			this.lastSeq = this.coverage.lastSeq;
			return;
		}
		try {
			this.lastSeq = (await this.pager.page(1, 0, budget)).lastSeq;
		} catch (error) {
			if (isHistoryDeadlineError(error)) {
				this.startTimedOut = true;
				return;
			}
			throw error;
		}
	}

	private segments(): SeqRange[] {
		return mergeSeqRanges(
			(this.search.ranges ?? [{ start: 1, end: Number.MAX_SAFE_INTEGER }])
				.map((range) => ({ start: Math.max(range.start, this.search.fromSeq), end: range.end }))
				.filter((range) => range.start <= range.end),
		);
	}

	private remainingRangesFrom(seq: number): SeqRange[] | undefined {
		if (this.search.ranges === undefined) return undefined;
		return mergeSeqRanges(this.search.ranges)
			.filter((range) => range.end >= seq)
			.map((range) => ({ start: Math.max(range.start, seq), end: Math.min(range.end, this.lastSeq) }))
			.filter((range) => range.start <= range.end);
	}

	/** Whether the search index can narrow this search to the entries that can match, where it covers them. */
	private indexNarrows(): boolean {
		return this.index !== undefined && !this.multiline && this.search.prefilter !== undefined;
	}

	private indexCovers(pos: number): boolean {
		return this.indexNarrows() && this.coverage !== undefined && pos <= this.coverage.indexedSeq;
	}

	private markExamined(): void {
		this.examined = true;
		this.search.budget.markProgress();
	}

	private rememberEntry(seq: number, entry: RenderedEntry | null): void {
		this.entryCache.delete(seq);
		this.entryCache.set(seq, entry);
		while (this.entryCache.size > ENTRY_CACHE_SEQS) {
			const oldest = this.entryCache.keys().next().value;
			if (oldest === undefined) break;
			this.entryCache.delete(oldest);
		}
	}

	private async getRenderedEntry(
		seq: number,
		pageFrom = seq,
		pageTo = seq,
	): Promise<RenderedEntry | null | "timedOut"> {
		if (seq < 1 || seq > this.lastSeq) return null;
		if (!this.entryCache.has(seq) && pageFrom < seq && (await this.cacheEntryPage(pageFrom, seq)) === "timedOut")
			return "timedOut";
		if (!this.entryCache.has(seq) && (await this.cacheEntryPage(seq, pageTo)) === "timedOut") return "timedOut";
		return this.entryCache.get(seq) ?? null;
	}

	private async cacheEntryPage(fromSeq: number, toSeq: number): Promise<"ok" | "timedOut"> {
		const from = Math.max(1, fromSeq);
		const { budget } = this.search;
		const rowsLeft = !this.multiline && budget.spent() === undefined ? budget.rowAllowance(PAGE_SEQS) : PAGE_SEQS;
		const to = Math.min(this.lastSeq, toSeq, from + rowsLeft - 1);
		if (from > to) return "ok";
		const prematched = from === to ? this.prematched.get(from) : undefined;
		let page: SessionEntriesPage;
		if (prematched !== undefined) page = { lastSeq: this.lastSeq, entries: [], throughSeq: from };
		else {
			if (from === to && !this.readAhead.has(from)) await this.readAheadFrom(from);
			const ahead = from === to ? this.readAhead.get(from) : undefined;
			if (ahead !== undefined) {
				this.readAhead.delete(from);
				page = ahead;
			} else {
				try {
					page = await this.pager.page(from, to, budget);
				} catch (error) {
					if (isHistoryDeadlineError(error)) return "timedOut";
					throw error;
				}
			}
		}
		const span = page.throughSeq - from + 1;
		if (this.multiline) {
			const coveredByWindow = Math.min(this.windowRowsLeft, span);
			this.windowRowsLeft -= coveredByWindow;
			if (span > coveredByWindow) budget.takeRows(span - coveredByWindow);
		} else {
			budget.takeRows(span);
		}
		let prev = from - 1;
		for (const item of page.entries) {
			for (let s = prev + 1; s < item.seq; s++) this.rememberEntry(s, null);
			prev = item.seq;
			const materialized = await materializeEntry(item, budget);
			if ("timedOut" in materialized) return "timedOut";
			this.rememberEntry(item.seq, materialized.entry.lineCount > 0 ? materialized.entry : null);
		}
		for (let s = prev + 1; s <= page.throughSeq; s++) this.rememberEntry(s, null);
		if (prematched !== undefined) {
			this.rememberEntry(from, prematched.entry);
			await budget.pace();
		}
		return "ok";
	}

	/**
	 * Reads the candidates `seqs` of an index page as their stored JSON, and has a pattern worker parse, render and match
	 * them, their lines in batches as a scan matches a page's, so a pattern is built once a batch, not once a candidate.
	 * The search then takes each candidate from {@link prematched} where it would read, render and match it on this
	 * thread, and charges its rows as it would. Large entries, a failed read, or a worker that cannot match them, are
	 * left to it.
	 */
	private async prematchCandidates(seqs: readonly number[]): Promise<void> {
		this.prematched.clear();
		if (!this.entriesOnWorker()) return;
		const wanted = new Set(seqs);
		let rest = seqs;
		while (rest.length > 0) {
			let page: SessionEntriesPage;
			try {
				page = await this.pager.pick(rest, this.search.budget, true);
			} catch {
				return;
			}
			const items = page.entries.filter((item) => wanted.has(item.seq) && !isLargeRawEntry(item));
			if (items.length > 0) {
				const outcome = await this.matchEntriesOnWorker(items, "all", false);
				if (outcome === undefined || "timedOut" in outcome) return;
				const { lineCounts, chars, found } = outcome.matched;
				const byIndex = new Map(found.map((each) => [each.index, each]));
				items.forEach(({ seq }, index) => {
					const lines = byIndex.get(index)?.lines;
					const matched = byIndex.get(index)?.matched ?? [];
					this.prematched.set(seq, {
						entry: lineCounts[index]! > 0 && lines !== undefined ? smallRenderedEntry(seq, lines) : null,
						matched,
						chars: chars[index]!,
					});
					this.matchLines.set(seq, matched);
				});
			}
			// A candidate the read passed over without returning it is one the store skips: it has no lines.
			const returned = new Set(page.entries.map((item) => item.seq));
			const left: number[] = [];
			for (const seq of rest) {
				if (seq > page.throughSeq) left.push(seq);
				else if (!returned.has(seq)) this.prematched.set(seq, { entry: null, matched: [], chars: 0 });
			}
			if (left.length === rest.length) return;
			rest = left;
		}
	}

	/** Whether this search's entries go to a pattern worker to be parsed, rendered and matched. */
	private entriesOnWorker(): boolean {
		return (
			!this.multiline &&
			(this.engine === "literal" || (!nativeWorkerUnavailable && nativeSearchBindingPath() !== undefined))
		);
	}

	/**
	 * `items`, read as their stored JSON, parsed, rendered and matched on a pattern worker, with the lines of the entries
	 * `keep` names, and with the worker saying where it is as it goes when `progress`. `undefined` where an entry is not
	 * raw or the worker cannot match them: this thread then does it. A stopped call stays stopped.
	 */
	private async matchEntriesOnWorker(
		items: readonly SessionEntryAt[],
		keep: EntryLinesKept,
		progress: boolean,
	): Promise<Exclude<EntryMatchOutcome, { readonly unavailable: true }> | undefined> {
		const raw: RawEntryItem[] = [];
		for (const item of items) {
			if (item.rawChunks === undefined) return undefined;
			raw.push({
				seq: item.seq,
				chunks: item.rawChunks,
				...(item.rawFormatVersion === undefined ? {} : { formatVersion: item.rawFormatVersion }),
			});
		}
		const { budget, request } = this.search;
		const nativePath = this.engine === "literal" ? undefined : nativeSearchBindingPath();
		this.matchRequest ??= {
			pattern: this.normalized.pattern,
			flags: this.normalized.flags,
			ignoreCase: this.ignoreCase,
			literal: request.literal,
			engine: this.engine,
			...(nativePath === undefined ? {} : { nativePath }),
			nativeOptions: {
				pattern: this.normalized.pattern,
				ignoreCase: this.ignoreCase,
				multiline: false,
				contextBefore: 0,
				contextAfter: 0,
			},
		};
		let outcome: EntryMatchOutcome;
		try {
			outcome = await matchEntriesInWorker(
				raw,
				SKIPPED_TYPES,
				this.matchRequest,
				REGEX_BATCH_CHARS,
				keep,
				progress,
				budget.remainingMs(),
				budget.signal,
			);
		} catch (error) {
			if (budget.signal?.aborted) throw error;
			return undefined;
		}
		if ("unavailable" in outcome) {
			nativeWorkerFailed();
			return undefined;
		}
		return outcome;
	}

	private async searchIndexed(pos: number, end: number): Promise<SearchStep> {
		this.matchLines.clear();
		const { place, prefilter, budget } = this.search;
		const capEnd = this.firstMore !== undefined ? Math.min(end, this.firstMore.seq + EXTRA_COUNT_SEQS) : end;
		const through = Math.min(capEnd, this.coverage!.indexedSeq);
		if (pos > through) return { next: Math.min(end, this.coverage!.indexedSeq) + 1 };
		if (this.inOrderThrough !== undefined && pos <= this.inOrderThrough)
			return this.scanPage(pos, Math.min(end, this.inOrderThrough));
		let seqs: readonly number[] | undefined;
		try {
			seqs = await budget.race(
				this.index!.candidates(
					place.sessionId,
					prefilter!,
					pos,
					through,
					CANDIDATE_PAGE,
					this.coverage!.generation,
					budget.storeSignal,
				),
			);
		} catch (error) {
			if (isHistoryDeadlineError(error)) {
				return { stop: { reason: "time", resume: { seq: pos, matchIndex: 0 } } };
			}
			if (budget.signal?.aborted) throw error;
			seqs = undefined;
		}
		budget.takeRows(1);
		await budget.pace();
		if (seqs === undefined) {
			this.coverage = undefined;
			return { next: pos };
		}
		// Candidates this dense cost more to read by name than their stretch costs to read in order, as a search reads a
		// session the index doesn't cover: the search reads on in order, and asks the index again further on.
		if (readsInOrder(seqs.length, (seqs.length < CANDIDATE_PAGE ? through : seqs.at(-1)!) - pos + 1)) {
			// The lookup may have spent the budget: a search that examined entries stops here, as it does before a
			// candidate.
			const reason = budget.spent();
			if (reason && this.examined) return { stop: { reason, resume: { seq: pos, matchIndex: 0 } } };
			this.inOrderThrough = Math.min(this.coverage!.indexedSeq, pos + IN_ORDER_SEQS - 1);
			return this.scanPage(pos, Math.min(end, this.inOrderThrough));
		}
		this.planReads(seqs);
		if (budget.spent() === undefined || !this.examined) await this.prematchCandidates(seqs);
		for (const seq of seqs) {
			const reason = budget.spent();
			if (reason && this.examined) return { stop: { reason, resume: { seq, matchIndex: 0 } } };
			const loaded = await this.getRenderedEntry(seq);
			if (loaded === "timedOut") return { stop: { reason: "time", resume: { seq, matchIndex: 0 } } };
			this.coveredThroughSeq = seq;
			this.countedThrough = seq;
			if (loaded !== null) {
				const prematched = this.prematched.get(seq);
				const matched =
					prematched === undefined
						? await this.matchSingleEntryLines(loaded)
						: { lines: [...prematched.matched], chars: prematched.chars };
				if (matched === "timedOut") return this.timeoutOnEntry(seq);
				this.matchLines.set(seq, matched.lines);
				if (matched.lines.length > 0) {
					const units: EntryMatchUnit[] = matched.lines.map((line) => ({
						startLine: line,
						endSeq: seq,
						endLine: line,
					}));
					const stop = await this.emitUnits(loaded, units);
					if (stop !== undefined) return { stop };
				}
				budget.takeScan(matched.chars);
			}
			this.markExamined();
			await budget.pace();
		}
		this.markExamined();
		if (seqs.length < CANDIDATE_PAGE) {
			this.coveredThroughSeq = Math.max(this.coveredThroughSeq, through);
			this.countedThrough = Math.max(this.countedThrough, through);
			return { next: through + 1 };
		}
		return { next: seqs.at(-1)! + 1 };
	}

	/**
	 * Plans to read ahead the entries at `candidates` and the ones next to them that their context lines may show: an
	 * entry shows at least one line, so at most as many on each side as context lines asked for.
	 */
	private planReads(candidates: readonly number[]): void {
		const { contextBefore, contextAfter } = this.search.request;
		const before = Math.min(Math.max(0, contextBefore), CONTEXT_SPAN_SEQS);
		const after = Math.min(Math.max(0, contextAfter), CONTEXT_SPAN_SEQS);
		const seqs = new Set<number>();
		for (const candidate of candidates)
			for (let seq = Math.max(1, candidate - before); seq <= Math.min(this.lastSeq, candidate + after); seq++)
				seqs.add(seq);
		this.planned = [...seqs].sort((a, b) => a - b);
		this.readAhead.clear();
	}

	/**
	 * Reads the planned entries from `seq`'s context on that the search has not read, a page of them in one read, as a database
	 * reads ahead the pages an index scan will visit: each candidate the index names, and each entry its context shows,
	 * used to cost a read, and a round trip, of its own. Each entry is kept as the page a read of it alone returns, and
	 * taken in that read's place when the search reaches it, so the search counts rows, stops and resumes as it did. A
	 * failed read keeps nothing: the search then reads each entry alone, as before, and meets the failure, or the time
	 * budget, there.
	 */
	private async readAheadFrom(seq: number): Promise<void> {
		if (!this.planned.includes(seq)) return;
		// From the context before `seq` on, which the search reads next when `seq` is a candidate.
		const from = seq - Math.min(Math.max(0, this.search.request.contextBefore), CONTEXT_SPAN_SEQS);
		const wanted = this.planned.filter(
			(each) =>
				each >= from &&
				(each === seq || (!this.entryCache.has(each) && !this.readAhead.has(each) && !this.prematched.has(each))),
		);
		if (wanted.length < 2) return;
		let page: SessionEntriesPage;
		try {
			page = await this.pager.pick(wanted, this.search.budget);
		} catch {
			return;
		}
		const found = new Map(page.entries.map((item) => [item.seq, item]));
		for (const each of wanted) {
			if (each > page.throughSeq) break;
			const item = found.get(each);
			this.readAhead.set(each, {
				lastSeq: page.lastSeq,
				entries: item === undefined ? [] : [item],
				throughSeq: each,
			});
		}
	}

	private timeoutOnEntry(seq: number, completedMatches = 0): SearchStep {
		if (!this.emittedAny && seq === this.coveredFromSeq) {
			this.skipped = seq;
			this.emittedAny = true;
			this.coveredThroughSeq = seq;
			return { stop: { reason: "time", resume: { seq: seq + 1, matchIndex: 0 } } };
		}
		const matchIndex = Math.max(
			completedMatches,
			seq === this.search.fromSeq ? (this.search.fromMatchIndex ?? 0) : 0,
		);
		return { stop: { reason: "time", resume: { seq, matchIndex } } };
	}

	private async scanPage(pos: number, end: number): Promise<SearchStep> {
		this.matchLines.clear();
		const { budget } = this.search;
		const capEnd = this.firstMore !== undefined ? Math.min(end, this.firstMore.seq + EXTRA_COUNT_SEQS) : end;
		if (pos > capEnd) return { next: end + 1 };
		const onWorker = this.entriesOnWorker();
		let page: SessionEntriesPage;
		try {
			page = await this.pager.page(
				pos,
				Math.min(capEnd, pos + budget.rowAllowance(PAGE_SEQS) - 1),
				budget,
				PAGE_CHARS,
				onWorker,
			);
		} catch (error) {
			if (isHistoryDeadlineError(error)) {
				return { stop: { reason: "time", resume: { seq: pos, matchIndex: 0 } } };
			}
			throw error;
		}
		this.lastSeq = page.lastSeq;
		if (onWorker) {
			const step = await this.scanPageOnWorker(pos, page);
			if (step !== undefined) return step;
			// The worker took the page's bytes and then could not match them: this thread reads the page again.
			if (page.entries.some(handedOver))
				try {
					page = await this.pager.page(
						pos,
						Math.min(capEnd, pos + budget.rowAllowance(PAGE_SEQS) - 1),
						budget,
						PAGE_CHARS,
					);
				} catch (error) {
					if (isHistoryDeadlineError(error)) {
						return { stop: { reason: "time", resume: { seq: pos, matchIndex: 0 } } };
					}
					throw error;
				}
		}
		const rendered: RenderedEntry[] = [];
		let prevSeq = pos - 1;
		for (const item of page.entries) {
			for (let s = prevSeq + 1; s < item.seq; s++) this.rememberEntry(s, null);
			prevSeq = item.seq;
			const materialized = await materializeEntry(item, budget);
			if ("timedOut" in materialized) return this.timeoutOnEntry(item.seq);
			const entry = materialized.entry;
			this.rememberEntry(item.seq, entry.lineCount > 0 ? entry : null);
			if (entry.lineCount > 0) rendered.push(entry);
		}
		for (let s = prevSeq + 1; s <= page.throughSeq; s++) this.rememberEntry(s, null);
		if (this.multiline) {
			let chargedThrough = pos - 1;
			for (const entry of rendered) {
				if (entry.seq - 1 > chargedThrough) {
					budget.takeRows(entry.seq - 1 - chargedThrough);
					chargedThrough = entry.seq - 1;
					this.coveredThroughSeq = chargedThrough;
					this.countedThrough = chargedThrough;
				}
				const reason = budget.spent();
				if (reason && (this.emittedAny || this.coveredThroughSeq >= this.coveredFromSeq))
					return { stop: { reason, resume: { seq: entry.seq, matchIndex: 0 } } };
				const step = await this.scanMultilineEntry(entry);
				budget.takeRows(1);
				chargedThrough = entry.seq;
				if (step !== undefined) return { stop: step };
				this.coveredThroughSeq = entry.seq;
				this.countedThrough = entry.seq;
				this.markExamined();
				await budget.pace();
			}
			if (page.throughSeq > chargedThrough) {
				budget.takeRows(page.throughSeq - chargedThrough);
			}
		} else {
			budget.takeRows(page.throughSeq - pos + 1);
			const pageMatches = await this.matchBatchEntries(rendered);
			for (const entry of rendered) this.matchLines.set(entry.seq, pageMatches.bySeq.get(entry.seq) ?? []);
			for (const entry of rendered) {
				const matched = pageMatches.bySeq.get(entry.seq);
				if (matched !== undefined && matched.length > 0) {
					const units: EntryMatchUnit[] = matched.map((line) => ({
						startLine: line,
						endSeq: entry.seq,
						endLine: line,
					}));
					const stop = await this.emitUnits(entry, units);
					if (stop !== undefined) return { stop };
				}
				if (pageMatches.timedOutAtSeq === entry.seq) {
					return this.timeoutOnEntry(entry.seq, matched?.length ?? 0);
				}
				this.coveredThroughSeq = entry.seq;
				this.countedThrough = entry.seq;
			}
			// Charged once the page's matches are shown, so they show with the context lines an unbounded search shows.
			budget.takeScan(pageMatches.chars);
		}
		this.coveredThroughSeq = page.throughSeq;
		this.countedThrough = page.throughSeq;
		this.markExamined();
		await budget.pace();
		return { next: page.throughSeq + 1 };
	}

	/**
	 * Searches `page`, read raw from `pos`, with a pattern worker parsing, rendering and matching its entries: what the
	 * rest of {@link scanPage} does on this thread, with the same rows, scan and coverage. Keeps the lines of the entries
	 * a match's context may show, so showing it reads what it would have. `undefined` where the page has a large entry,
	 * which is rendered alone, or the worker cannot match it: the page is then searched on this thread.
	 */
	private async scanPageOnWorker(pos: number, page: SessionEntriesPage): Promise<SearchStep | undefined> {
		const { request } = this.search;
		if (page.entries.some(isLargeRawEntry)) return undefined;
		const { entries } = page;
		const outcome =
			entries.length === 0
				? { matched: { lineCounts: new Uint32Array(0), chars: new Float64Array(0), found: [] } }
				: await this.matchEntriesOnWorker(
						entries,
						{
							before: request.contextBefore,
							after: request.contextAfter,
							span: CONTEXT_SPAN_SEQS,
							nextSeq: page.throughSeq + 1,
						},
						true,
					);
		if (outcome === undefined) return undefined;
		if (!("timedOut" in outcome)) return this.showMatched(pos, entries, page.throughSeq, outcome.matched);
		// The time ran out. Only a batch the worker had said it was matching names an entry the pattern ran past the time
		// on: the entries before it are shown, and the search stops at it as a search on this thread stops at a batch
		// that runs past the time. Otherwise, as when the page waited for a worker or the worker's answer came too
		// late, no entry of the page was too slow, and the search stops where the page starts.
		const { progress } = outcome;
		if (outcome.queued || progress === undefined || progress === "matched") {
			const matchIndex = pos === this.search.fromSeq ? (this.search.fromMatchIndex ?? 0) : 0;
			return { stop: { reason: "time", resume: { seq: pos, matchIndex } } };
		}
		if (progress.at > pos) {
			const before = entries.filter((item) => item.seq < progress.at);
			const step = await this.showMatched(pos, before, progress.at - 1, progress.prefix);
			if ("stop" in step) return step;
		}
		return this.timeoutOnEntry(progress.at);
	}

	/**
	 * Shows what a pattern worker matched in `entries`, read from `pos` through `throughSeq`, and charges their rows,
	 * scan and coverage as {@link scanPage} does on this thread.
	 */
	private async showMatched(
		pos: number,
		entries: readonly SessionEntryAt[],
		throughSeq: number,
		matched: EntriesMatched,
	): Promise<SearchStep> {
		const { budget } = this.search;
		const { lineCounts, chars, found } = matched;
		const byIndex = new Map(found.map((each) => [each.index, each]));
		const rendered = new Map<number, RenderedEntry>();
		let scanned = 0;
		let prev = pos - 1;
		entries.forEach(({ seq }, index) => {
			for (let s = prev + 1; s < seq; s++) this.rememberEntry(s, null);
			prev = seq;
			scanned += chars[index]!;
			this.matchLines.set(seq, byIndex.get(index)?.matched ?? []);
			const lines = byIndex.get(index)?.lines;
			if (lineCounts[index] === 0) this.rememberEntry(seq, null);
			else if (lines !== undefined) {
				const entry = smallRenderedEntry(seq, lines);
				rendered.set(index, entry);
				this.rememberEntry(seq, entry);
			}
		});
		for (let s = prev + 1; s <= throughSeq; s++) this.rememberEntry(s, null);
		budget.takeRows(throughSeq - pos + 1);
		for (let index = 0; index < entries.length; index++) {
			if (lineCounts[index] === 0) continue;
			const { seq } = entries[index]!;
			const lines = byIndex.get(index)?.matched ?? [];
			if (lines.length > 0) {
				const units: EntryMatchUnit[] = lines.map((line) => ({ startLine: line, endSeq: seq, endLine: line }));
				const stop = await this.emitUnits(rendered.get(index)!, units);
				if (stop !== undefined) return { stop };
			}
			this.coveredThroughSeq = seq;
			this.countedThrough = seq;
		}
		// Charged once the page's matches are shown, so they show with the context lines an unbounded search shows.
		budget.takeScan(scanned);
		this.coveredThroughSeq = throughSeq;
		this.countedThrough = throughSeq;
		this.markExamined();
		await budget.pace();
		return { next: throughSeq + 1 };
	}

	private async matchSingleEntryLines(
		entry: RenderedEntry,
	): Promise<{ readonly lines: number[]; readonly chars: number } | "timedOut"> {
		const res = await this.matchBatchEntries([entry]);
		if (res.timedOutAtSeq !== undefined) return "timedOut";
		return { lines: res.bySeq.get(entry.seq) ?? [], chars: res.chars };
	}

	/** Matches the lines of `entries`; `chars` counts the characters it matched, for the scan budget. */
	private async matchBatchEntries(
		entries: readonly RenderedEntry[],
	): Promise<{ readonly bySeq: Map<number, number[]>; readonly chars: number; readonly timedOutAtSeq?: number }> {
		const bySeq = new Map<number, number[]>();
		let batchLines: string[] = [];
		let batchMeta: { seq: number; line: number }[] = [];
		let batchChars = 0;
		let chars = 0;

		const flush = async (): Promise<number | undefined> => {
			if (batchLines.length === 0) return undefined;
			const lines = batchLines;
			const meta = batchMeta;
			batchLines = [];
			batchMeta = [];
			batchChars = 0;
			const hits = await this.evaluateLineBatch(lines);
			if (hits === "timedOut") return meta[0]!.seq;
			for (const idx of hits) {
				const item = meta[idx]!;
				const list = bySeq.get(item.seq) ?? [];
				list.push(item.line);
				bySeq.set(item.seq, list);
			}
			await this.search.budget.pace();
			return undefined;
		};

		for (const entry of entries) {
			for (let line = 0; line < entry.lineCount; line++) {
				const text = entry.lineAt(line);
				if (batchLines.length > 0 && batchChars + text.length > REGEX_BATCH_CHARS) {
					const timedOutSeq = await flush();
					if (timedOutSeq !== undefined) return { bySeq, chars, timedOutAtSeq: timedOutSeq };
				}
				batchLines.push(text);
				batchMeta.push({ seq: entry.seq, line });
				batchChars += text.length + 1;
				chars += text.length + 1;
			}
		}
		const timedOutSeq = await flush();
		return { bySeq, chars, ...(timedOutSeq === undefined ? {} : { timedOutAtSeq: timedOutSeq }) };
	}

	private async evaluateLineBatch(lines: readonly string[]): Promise<readonly number[] | "timedOut"> {
		const { request, budget } = this.search;
		if (!request.literal) {
			// The whole batch goes to the native engine as it is, a NUL too, so each line matches the same whatever
			// the lines beside it hold.
			const text = lines.join("\n");
			const options: NativeTextSearchOptions = {
				pattern: this.normalized.pattern,
				ignoreCase: this.ignoreCase,
				multiline: false,
				contextBefore: 0,
				contextAfter: 0,
			};
			const nativePath =
				this.nativeOffThread || engineMatchShareSpent(performance.now()) ? nativeSearchBindingPath() : undefined;
			const offThread =
				nativePath === undefined || nativeWorkerUnavailable
					? undefined
					: await this.matchOnWorker(text, options, nativePath);
			if (offThread !== undefined && "timedOut" in offThread) return "timedOut";
			if (offThread !== undefined && "lineNumbers" in offThread)
				return offThread.lineNumbers.map((lineNumber) => lineNumber - 1);
			if (offThread !== undefined && "unavailable" in offThread) nativeWorkerFailed();
			if (offThread === undefined || "unavailable" in offThread) {
				try {
					const started = performance.now();
					const native = loadNativeSearchBinding()?.search?.(text, options);
					const elapsed = performance.now() - started;
					engineMatchMs += elapsed;
					// A pattern this slow on this thread is matched on a pattern worker from the next batch on.
					if (elapsed > NATIVE_ON_THREAD_MS) this.nativeOffThread = true;
					if (native && !native.error) {
						return native.matches.map((match) => match.lineNumber - 1);
					}
				} catch {}
			}
			if (this.engine === "native-only") return [];
		}
		const workerResult = await matchLinesInWorker(
			lines,
			this.normalized.pattern,
			this.normalized.flags,
			this.ignoreCase,
			request.literal,
			budget.remainingMs(),
			budget.signal,
		);
		if (workerResult.timedOut) return "timedOut";
		return workerResult.matchedIndices;
	}

	/**
	 * The native engine's answer for `text` from a pattern worker. A worker that cannot be started, sent the batch or
	 * that fails counts as unavailable for this batch, which the engine thread then matches; a stopped call stays stopped.
	 */
	private async matchOnWorker(
		text: string,
		options: NativeTextSearchOptions,
		nativePath: string,
	): Promise<NativeLinesOutcome | undefined> {
		const { budget } = this.search;
		try {
			return await matchLinesNativeInWorker(text, options, nativePath, budget.remainingMs(), budget.signal);
		} catch (error) {
			if (budget.signal?.aborted) throw error;
			// The next batch that is slow on this thread tries a worker again.
			this.nativeOffThread = false;
			return undefined;
		}
	}

	private async scanMultilineEntry(
		entry: RenderedEntry,
	): Promise<{ readonly reason: BudgetStop; readonly resume: SearchResume } | undefined> {
		const { request, budget } = this.search;
		const isResumeEntry = entry.seq === this.search.fromSeq;
		const startSlice = isResumeEntry ? (this.search.fromLineOffset ?? 0) : 0;
		let sliceStart = startSlice;
		let skipRemaining = isResumeEntry ? (this.search.fromMatchIndex ?? 0) : 0;
		const seenStart = new Set<number>();

		while (sliceStart < entry.lineCount) {
			const reason = budget.spent();
			if (reason && (this.emittedAny || sliceStart > startSlice || entry.seq > this.coveredFromSeq)) {
				return {
					reason,
					resume: {
						seq: entry.seq,
						matchIndex: skipRemaining,
						...(sliceStart > 0 ? { lineOffset: sliceStart } : {}),
					},
				};
			}

			let sliceEnd = sliceStart;
			let ownedChars = entry.lineAt(sliceStart).length + 1;
			while (sliceEnd + 1 < entry.lineCount) {
				const nextLen = entry.lineAt(sliceEnd + 1).length + 1;
				if (ownedChars + nextLen > REGEX_BATCH_CHARS) break;
				ownedChars += nextLen;
				sliceEnd++;
			}

			const sliceStop = (stop: BudgetStop) => ({
				reason: stop,
				resume: {
					seq: entry.seq,
					matchIndex: skipRemaining,
					...(sliceStart > 0 ? { lineOffset: sliceStart } : {}),
				},
			});
			const left = this.lookbehind
				? await this.leftContext(entry, sliceStart)
				: sliceStart > 0
					? [
							{
								seq: entry.seq,
								lines: entry.sliceLines(sliceStart - 1, sliceStart - 1),
								lineOffset: sliceStart - 1,
							},
						]
					: [];
			if (typeof left === "string") return sliceStop(left);
			const ahead = await this.lookahead(entry, sliceEnd);
			if (typeof ahead === "string") return sliceStop(ahead);
			if (ahead.cut) this.windowCut = true;
			const ownedLines = entry.sliceLines(sliceStart, sliceEnd);
			const windowParts: WindowPart[] = [
				...left,
				{ seq: entry.seq, lines: ownedLines, lineOffset: sliceStart },
				...ahead.parts,
			];
			const partStarts: number[] = [];
			let totalLines = 0;
			for (const part of windowParts) {
				partStarts.push(totalLines);
				totalLines += part.lines.length;
			}
			const ownedStartLine = partStarts[left.length]!;
			const ownedFrom = left.reduce(
				(sum, part) => part.lines.reduce((chars, line) => chars + line.length + 1, sum),
				0,
			);
			const ownedTo = ownedFrom + ownedLines.join("\n").length + 1;
			const entryPart = windowParts.findIndex((part) => part.seq === entry.seq && part.lineOffset === 0);
			const entryStart =
				entryPart === -1
					? -1
					: windowParts
							.slice(0, entryPart)
							.reduce((sum, part) => part.lines.reduce((chars, line) => chars + line.length + 1, sum), 0);
			const windowText = windowParts.flatMap((part) => part.lines).join("\n");
			const matchedSpans = await matchMultilineWindow(
				{ text: windowText, lineCount: totalLines, ownedFrom, ownedTo, cut: ahead.cut, entryStart },
				this.normalized,
				this.ignoreCase,
				request.literal,
				this.engine,
				budget,
			);
			if (matchedSpans === "timedOut") {
				if (!this.emittedAny && sliceStart === startSlice && entry.seq === this.coveredFromSeq) {
					const skipped = this.timeoutOnEntry(entry.seq);
					if ("stop" in skipped) return skipped.stop;
				}
				return sliceStop("time");
			}

			const resolveGlobalLine = (globalLine: number): { seq: number; line: number } => {
				for (let i = windowParts.length - 1; i >= 0; i--) {
					const part = windowParts[i]!;
					if (globalLine >= partStarts[i]!) {
						const localIdx = Math.min(part.lines.length - 1, globalLine - partStarts[i]!);
						return { seq: part.seq, line: part.lineOffset + localIdx };
					}
				}
				return { seq: entry.seq, line: sliceStart };
			};

			const sliceUnits: EntryMatchUnit[] = [];
			for (const span of matchedSpans) {
				if (span.startLine < ownedStartLine) continue;
				const start = resolveGlobalLine(span.startLine);
				if (start.seq !== entry.seq || seenStart.has(start.line)) continue;
				seenStart.add(start.line);
				const end = resolveGlobalLine(span.endLine);
				sliceUnits.push({ startLine: start.line, endSeq: end.seq, endLine: end.line });
			}

			if (sliceUnits.length > 0) {
				if (skipRemaining >= sliceUnits.length) {
					skipRemaining -= sliceUnits.length;
				} else {
					const skipInSlice = skipRemaining;
					skipRemaining = 0;
					const nextSliceStart = sliceEnd + 1 < entry.lineCount ? sliceEnd + 1 : undefined;
					const stop = await this.emitUnits(entry, sliceUnits, {
						skipUnits: skipInSlice,
						sliceLineOffset: sliceStart,
						nextSliceStart,
					});
					if (stop !== undefined) return stop;
				}
			}
			budget.takeScan(ownedChars);
			sliceStart = sliceEnd + 1;
			await budget.pace();
		}
		return undefined;
	}

	private async leftContext(entry: RenderedEntry, sliceStart: number): Promise<WindowPart[] | BudgetStop> {
		const parts: WindowPart[] = [];
		let chars = 0;
		let first = sliceStart;
		while (first > 0 && chars < MATCH_SPAN_CHARS) {
			first--;
			chars += entry.lineAt(first).length + 1;
		}
		if (first < sliceStart)
			parts.push({ seq: entry.seq, lines: entry.sliceLines(first, sliceStart - 1), lineOffset: first });
		const windowStart = Math.max(1, entry.seq - WINDOW_MAX_SEQS);
		let span = 1;
		for (let prevSeq = entry.seq - 1; prevSeq >= windowStart && chars < MATCH_SPAN_CHARS; prevSeq--) {
			const prev = await this.getRenderedEntry(prevSeq, Math.max(windowStart, prevSeq - span + 1));
			if (prev === "timedOut") return "time";
			const reason = this.search.budget.spent();
			if (reason && this.examined) return reason;
			if (prev === null) {
				span = LOOKAHEAD_PAGE_SEQS;
				continue;
			}
			let start = prev.lineCount;
			while (start > 0 && chars < MATCH_SPAN_CHARS) {
				start--;
				chars += prev.lineAt(start).length + 1;
			}
			parts.unshift({ seq: prevSeq, lines: prev.sliceLines(start, prev.lineCount - 1), lineOffset: start });
		}
		return parts;
	}

	private async lookahead(
		entry: RenderedEntry,
		sliceEnd: number,
	): Promise<{ readonly parts: WindowPart[]; readonly cut: boolean } | BudgetStop> {
		const parts: WindowPart[] = [];
		let chars = 0;
		let cut = false;
		if (sliceEnd + 1 < entry.lineCount) {
			let end = sliceEnd;
			while (end + 1 < entry.lineCount && chars < MATCH_SPAN_CHARS) {
				end++;
				chars += entry.lineAt(end).length + 1;
			}
			parts.push({ seq: entry.seq, lines: entry.sliceLines(sliceEnd + 1, end), lineOffset: sliceEnd + 1 });
			if (end + 1 < entry.lineCount) cut = true;
		}
		const windowEnd = Math.min(this.lastSeq, entry.seq + WINDOW_MAX_SEQS);
		let nextSeq = entry.seq + 1;
		for (; nextSeq <= windowEnd && chars < MATCH_SPAN_CHARS; nextSeq++) {
			const next = await this.getRenderedEntry(
				nextSeq,
				nextSeq,
				Math.min(windowEnd, nextSeq + LOOKAHEAD_PAGE_SEQS - 1),
			);
			if (next === "timedOut") return "time";
			const reason = this.search.budget.spent();
			if (reason && this.examined) return reason;
			if (next === null) continue;
			let end = -1;
			while (end + 1 < next.lineCount && chars < MATCH_SPAN_CHARS) {
				end++;
				chars += next.lineAt(end).length + 1;
			}
			parts.push({ seq: nextSeq, lines: next.sliceLines(0, end), lineOffset: 0 });
			if (end + 1 < next.lineCount) cut = true;
		}
		return { parts, cut: cut || nextSeq <= this.lastSeq };
	}

	private async emitUnits(
		entry: RenderedEntry,
		units: readonly EntryMatchUnit[],
		sliceContext?: {
			readonly skipUnits: number;
			readonly sliceLineOffset: number;
			readonly nextSliceStart: number | undefined;
		},
	): Promise<{ readonly reason: BudgetStop; readonly resume: SearchResume } | undefined> {
		const { seq } = entry;
		const { label, budget } = this.search;
		const skipUnits =
			sliceContext !== undefined
				? sliceContext.skipUnits
				: seq === this.search.fromSeq
					? (this.search.fromMatchIndex ?? 0)
					: 0;
		const lineOffsetPart =
			sliceContext !== undefined && sliceContext.sliceLineOffset > 0
				? { lineOffset: sliceContext.sliceLineOffset }
				: {};
		const resumeAtUnit = (unitIndex: number): SearchResume => ({
			seq,
			matchIndex: unitIndex,
			...lineOffsetPart,
		});
		const afterUnit = (unitIndex: number): SearchResume =>
			unitIndex + 1 < units.length
				? resumeAtUnit(unitIndex + 1)
				: sliceContext?.nextSliceStart !== undefined
					? { seq, matchIndex: 0, lineOffset: sliceContext.nextSliceStart }
					: { seq: seq + 1, matchIndex: 0 };
		const matchStartLinesInEntry = new Set(units.slice(skipUnits).map((u) => u.startLine));
		/** A byte stop at `resume`; among this entry's matching lines, after one of them, it notes how many it didn't show. */
		const byteStop = (resume: SearchResume) => {
			if (!this.multiline && resume.seq === seq && resume.matchIndex > 0)
				this.moreInEntry = {
					seq,
					lines: units.length - resume.matchIndex,
					line: units[resume.matchIndex]!.startLine,
				};
			return { reason: "byte" as const, resume };
		};

		for (let unitIdx = skipUnits; unitIdx < units.length; unitIdx++) {
			const unit = units[unitIdx]!;
			const { maxMatches } = this.search;
			if (maxMatches !== undefined && this.shown >= maxMatches) {
				this.firstMore ??= resumeAtUnit(unitIdx);
				this.more++;
				continue;
			}
			const noteReserve = this.shown === (maxMatches ?? 0) - 1 ? this.moreNoteReserveBytes() : 0;
			const beforeRows = await this.collectContextBefore(entry, unit.startLine, matchStartLinesInEntry);
			if (beforeRows === "timedOut") return { reason: "time", resume: resumeAtUnit(unitIdx) };
			const matchRow = formatSearchTextLine(label, seq, entry.lineAt(unit.startLine), true);
			const spanRows = await this.collectSpanAndContextAfter(entry, unit, matchStartLinesInEntry);
			if (spanRows === "timedOut") return { reason: "time", resume: resumeAtUnit(unitIdx) };

			const allRows = [...beforeRows, { seq, line: unit.startLine, text: matchRow }, ...spanRows];
			const totalBytes = allRows.reduce((sum, r) => sum + lineBytes(r.text), 0);

			if (budget.fits(totalBytes + noteReserve)) {
				const match = this.lines.length + beforeRows.length;
				for (const r of allRows) {
					this.lines.push(r.text);
					budget.spend(lineBytes(r.text));
					this.advanceWatermark(r.seq, r.line);
				}
				this.checkpoints.push({ lines: this.lines.length, match, next: afterUnit(unitIdx) });
				this.shown++;
				this.emittedAny = true;
				continue;
			}

			const matchBytes = lineBytes(matchRow);
			if (budget.fits(matchBytes + noteReserve)) {
				const match = this.lines.length;
				this.lines.push(matchRow);
				budget.spend(matchBytes);
				this.advanceWatermark(seq, unit.startLine);
				for (const r of spanRows) {
					if (!budget.fits(lineBytes(r.text) + noteReserve)) break;
					this.lines.push(r.text);
					budget.spend(lineBytes(r.text));
					this.advanceWatermark(r.seq, r.line);
				}
				this.checkpoints.push({ lines: this.lines.length, match, next: afterUnit(unitIdx) });
				this.shown++;
				this.emittedAny = true;
				continue;
			}

			if (!this.emittedAny) {
				const cut = this.search.deferCut
					? matchRow
					: cutTextToUtf8Bytes(matchRow, Math.max(32, budget.bytesAvailable()));
				const match = this.lines.length;
				this.lines.push(cut);
				budget.spend(lineBytes(cut));
				this.advanceWatermark(seq, unit.startLine);
				const nextResume = afterUnit(unitIdx);
				this.checkpoints.push({ lines: this.lines.length, match, next: nextResume });
				this.shown++;
				this.emittedAny = true;
				return byteStop(nextResume);
			}

			return byteStop(resumeAtUnit(unitIdx));
		}
		return undefined;
	}

	private isAfterWatermark(seq: number, line: number): boolean {
		return seq > this.lastEmitted.seq || (seq === this.lastEmitted.seq && line > this.lastEmitted.line);
	}

	private advanceWatermark(seq: number, line: number): void {
		if (this.isAfterWatermark(seq, line)) this.lastEmitted = { seq, line };
	}

	private async collectContextBefore(
		entry: RenderedEntry,
		startLine: number,
		matchStartLinesInEntry: ReadonlySet<number>,
	): Promise<{ seq: number; line: number; text: string }[] | "timedOut"> {
		const { label, request } = this.search;
		let needed = request.contextBefore;
		if (needed <= 0) return [];
		const rows: { seq: number; line: number; text: string }[] = [];
		for (let line = startLine - 1; line >= 0 && needed > 0; line--) {
			if (matchStartLinesInEntry.has(line) || !this.isAfterWatermark(entry.seq, line)) break;
			rows.unshift({
				seq: entry.seq,
				line,
				text: formatSearchTextLine(label, entry.seq, entry.lineAt(line), false),
			});
			needed--;
		}
		const contextStart = Math.max(1, entry.seq - CONTEXT_SPAN_SEQS);
		let span = 1;
		for (let prevSeq = entry.seq - 1; needed > 0 && prevSeq >= contextStart; prevSeq--) {
			if (prevSeq < this.lastEmitted.seq || this.search.budget.spent() !== undefined) break;
			const prevEntry = await this.getRenderedEntry(
				prevSeq,
				Math.max(contextStart, this.lastEmitted.seq, prevSeq - span + 1),
			);
			if (prevEntry === "timedOut") return "timedOut";
			if (prevEntry === null) {
				span = LOOKAHEAD_PAGE_SEQS;
				continue;
			}
			for (let line = prevEntry.lineCount - 1; line >= 0 && needed > 0; line--) {
				if (!this.isAfterWatermark(prevSeq, line)) {
					needed = 0;
					break;
				}
				rows.unshift({
					seq: prevSeq,
					line,
					text: formatSearchTextLine(label, prevSeq, prevEntry.lineAt(line), false),
				});
				needed--;
			}
		}
		return rows;
	}

	private async collectSpanAndContextAfter(
		entry: RenderedEntry,
		unit: EntryMatchUnit,
		matchStartLinesInEntry: ReadonlySet<number>,
	): Promise<{ seq: number; line: number; text: string }[] | "timedOut"> {
		const { label, request } = this.search;
		const rows: { seq: number; line: number; text: string }[] = [];
		let endEntry = entry;

		if (unit.endSeq > entry.seq || unit.endLine > unit.startLine) {
			const firstEnd = unit.endSeq === entry.seq ? unit.endLine : entry.lineCount - 1;
			for (let line = unit.startLine + 1; line <= firstEnd; line++) {
				rows.push({
					seq: entry.seq,
					line,
					text: formatSearchTextLine(label, entry.seq, entry.lineAt(line), false),
				});
			}
			for (let s = entry.seq + 1; s <= unit.endSeq; s++) {
				const next = await this.getRenderedEntry(s, s, Math.min(unit.endSeq, s + LOOKAHEAD_PAGE_SEQS - 1));
				if (next === "timedOut") return "timedOut";
				if (next === null) continue;
				endEntry = next;
				const last = s === unit.endSeq ? unit.endLine : next.lineCount - 1;
				for (let line = 0; line <= last; line++) {
					rows.push({
						seq: s,
						line,
						text: formatSearchTextLine(label, s, next.lineAt(line), false),
					});
				}
			}
		}

		let needed = request.contextAfter;
		if (needed <= 0) return rows;

		for (let line = unit.endLine + 1; line < endEntry.lineCount && needed > 0; line++) {
			if (endEntry.seq === entry.seq && matchStartLinesInEntry.has(line)) return rows;
			rows.push({
				seq: endEntry.seq,
				line,
				text: formatSearchTextLine(label, endEntry.seq, endEntry.lineAt(line), false),
			});
			needed--;
		}

		const contextEnd = Math.min(this.lastSeq, endEntry.seq + CONTEXT_SPAN_SEQS);
		let span = 1;
		for (let nextSeq = endEntry.seq + 1; needed > 0 && nextSeq <= contextEnd; nextSeq++) {
			if (this.search.budget.spent() !== undefined) break;
			const nextEntry = await this.getRenderedEntry(nextSeq, nextSeq, Math.min(contextEnd, nextSeq + span - 1));
			if (nextEntry === "timedOut") return "timedOut";
			if (nextEntry === null) {
				span = LOOKAHEAD_PAGE_SEQS;
				continue;
			}
			// A line the search shows as a match is shown once, as a match, with context of its own, as grep does.
			const nextMatch = await this.firstShownMatchLine(nextEntry);
			for (let line = 0; line < nextEntry.lineCount && needed > 0; line++) {
				if (line === nextMatch) return rows;
				rows.push({
					seq: nextSeq,
					line,
					text: formatSearchTextLine(label, nextSeq, nextEntry.lineAt(line), false),
				});
				needed--;
			}
		}
		return rows;
	}

	/**
	 * The first line of `entry` that this search will show as a match after the one it is showing, or `undefined`. An
	 * entry outside the searched ranges, or past the matches the search shows, has none; a multi-line search's matches
	 * are not lines, so it has none either.
	 */
	private async firstShownMatchLine(entry: RenderedEntry): Promise<number | undefined> {
		const { maxMatches } = this.search;
		if (this.multiline || (maxMatches !== undefined && this.shown + 1 >= maxMatches)) return undefined;
		if (!this.segments().some((range) => range.start <= entry.seq && entry.seq <= range.end)) return undefined;
		let lines = this.matchLines.get(entry.seq);
		if (lines === undefined) {
			const matched = await this.matchSingleEntryLines(entry);
			if (matched === "timedOut") return undefined;
			lines = matched.lines;
			this.matchLines.set(entry.seq, lines);
		}
		return lines[0];
	}

	private finish(
		stopped?: { readonly reason: BudgetStop; readonly resume: SearchResume },
		complete = false,
	): SessionSearchResult {
		if (this.more > 0 && this.firstMore !== undefined) {
			const isComplete = stopped === undefined && complete;
			const note = this.moreNote(
				this.more,
				this.firstMore,
				isComplete ? undefined : this.countedThrough,
				this.remainingRangesFrom(this.firstMore.seq),
			);
			this.lines.push(note);
			this.search.budget.spend(lineBytes(note));
		}
		return {
			lines: this.lines,
			checkpoints: this.checkpoints,
			lastSeq: this.lastSeq,
			coveredFromSeq: this.coveredFromSeq,
			coveredThroughSeq: Math.max(this.coveredFromSeq, this.coveredThroughSeq),
			windowCut: this.windowCut,
			unindexedScanned: this.unindexedScanned,
			...(this.skipped === undefined ? {} : { skipped: this.skipped }),
			...(stopped ? { stopped } : {}),
			...(stopped?.reason === "byte" && this.moreInEntry !== undefined ? { moreInEntry: this.moreInEntry } : {}),
		};
	}

	private moreNote(
		more: number,
		firstMore: SearchResume,
		countedThrough: number | undefined,
		remainingRanges: readonly SeqRange[] | undefined,
	): string {
		const where =
			countedThrough === undefined ? "" : ` in entries ${firstMore.seq}-${countedThrough}, maybe more after`;
		const cursor = formatSearchCursor(firstMore);
		return `${this.search.label}-0- [+${more} more in this session${where}; search ${this.search.place.urlWith({ cursor }, remainingRanges)} for them]`;
	}

	private moreNoteReserveBytes(): number {
		const widest = Number.MAX_SAFE_INTEGER;
		const ranges = this.search.ranges === undefined ? undefined : mergeSeqRanges(this.search.ranges);
		return lineBytes(this.moreNote(widest, { seq: widest, matchIndex: widest, lineOffset: widest }, widest, ranges));
	}
}

export function formatSearchCursor(resume: SearchResume): string {
	if (resume.lineOffset !== undefined && resume.lineOffset > 0) {
		return `${resume.seq}.${resume.matchIndex}.${resume.lineOffset}`;
	}
	return resume.matchIndex > 0 ? `${resume.seq}.${resume.matchIndex}` : String(resume.seq);
}

export function searchSession(search: SessionSearchRequest): Promise<SessionSearchResult> {
	return new SessionSearcher(search).run();
}
