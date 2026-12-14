import type { AssistantMessage, Usage } from "@bastani/atomic-ai/compat";
import { hash } from "fast-sha256";
import type { CompactionEntry, SessionEntry } from "../../session-manager-types.ts";
import {
	type CompletionProxyCheck,
	type LegacyCompletionTarget,
	legacyCompletionTarget,
	rememberEarlierCompletion,
} from "../../tasks/reopened-completion.js";
import { SessionConflictError } from "./errors.js";
import { SessionKeyDigests } from "./key-digests.js";
import {
	isEarlierSessionEntry,
	LaterSessionParents,
	parentLinkDisposition,
	recordedSessionParents,
} from "./parent-links.js";
import type {
	SessionBranchPageCut,
	SessionBranchSpan,
	SessionChildAliases,
	SessionCompactionPoint,
	SessionEntryRange,
	SessionHistoryTotals,
	SessionRecordHeader,
	SessionRecoveryState,
	SessionResume,
	SessionResumeRetainedSetting,
	SessionStateEntry,
	SessionStore,
	SessionStoredEntry,
	SessionTail,
	SessionUsageTotals,
} from "./types.js";
import { SESSION_HISTORY_PAGE_BYTES } from "./types.js";
import { validateSessionText } from "./validation.js";
import { yieldTurn } from "./yield-turn.js";

const LEAF_MOVE_TYPE = "atomic.leaf";
const TASK_COMPLETION_INTENT_TYPE = "task-completion-intent";
const TASK_COMPLETION_ACK_TYPE = "task-completion-ack";
const RETURNED_COMPLETIONS_TYPE = "atomic.returned-completions";
const SESSION_LIFECYCLE_TYPE = "atomic.session-lifecycle";
const DELIVERY_OP_TYPE = "atomic-pooled-delivery-op";

type ResumeJump = readonly [startSeq: number, endSeq: number, parentSeq: number];
type ResumeCompaction = readonly [seq: number, firstKeptSeq: number, coveredSeq: number];
/**
 * Version 12 no longer pairs each acknowledged task completion with its intent, so the index stays the same size however
 * many completions a session acknowledged (#7133). Version 11 differs from it only by those pairs: see
 * {@link resumeIndexAt}.
 */
const RESUME_INDEX_VERSION = 12;
/** The index the releases before version 12 saved: a version 12 index with an `acks` list of intent/ack pairs. */
const PAIRED_RESUME_INDEX_VERSION = 11;

type SnapshotHead = readonly [seq: number, snapshotId: string];
/**
 * The plain snapshot entries (no restore, unrestored or degraded record) a resume keeps of one checkout root on the
 * active branch: the first, which keeps the order roots appear in; the latest, which is what the checkout holds; and
 * the latest naming another snapshot than the latest, which ends a restore notice of that root as every one between
 * them would. Restore history entries are kept whole. Earlier entries are read from the archive on demand.
 */
export interface SnapshotHeads {
	readonly first: SnapshotHead;
	readonly latest: SnapshotHead;
	readonly other?: SnapshotHead;
}

export interface SessionResumeIndex {
	readonly version: typeof RESUME_INDEX_VERSION;
	readonly needsBranchRebuild?: boolean;
	/** A self-link or a link to a later row, as distinct from an intentionally omitted parent. */
	readonly damagedHistoryLinks?: boolean;
	/** Older ambiguous indexes are rebuilt once using recorded-order parent resolution. */
	readonly reattachedParents?: true;
	readonly epoch: string;
	readonly latest: Readonly<Record<string, readonly number[]>>;
	readonly fields: Readonly<Record<string, readonly (readonly [number, readonly string[]])[]>>;
	readonly firstChildren: Readonly<Record<string, number>>;
	readonly childAliases: Readonly<Record<string, SessionChildAliases>>;
	readonly workflowStarts: Readonly<Record<string, number>>;
	readonly models: readonly (readonly [number, string])[];
	readonly assistants: readonly number[];
	readonly admissions: string;
	readonly delivered: readonly string[];
	readonly deliveryOps: readonly string[];
	readonly settled: readonly string[];
	readonly pending: Readonly<Record<string, number>>;
	readonly parks: Readonly<
		Record<
			string,
			{ readonly seq: number; readonly remaining: readonly string[]; readonly notified: readonly number[] }
		>
	>;
	readonly seq: number;
	readonly lastId: string | null;
	readonly leafSeq: number;
	readonly jumps: readonly ResumeJump[];
	readonly compactions: readonly ResumeCompaction[];
	readonly nameSeq?: number;
	readonly summarySeq?: number;
	/**
	 * The pending task completions: each completion whose latest intent or acknowledgement, over every branch in seq
	 * order, is an intent, with that intent's seq. A whole read reports the same completions pending. A resume holds
	 * each of these intents and reports the other intents it holds as acknowledged (`acknowledgedIntentIds`).
	 */
	readonly intents: readonly (readonly [completionId: string, seq: number])[];
	readonly state: string;
	readonly universal: readonly number[];
	readonly lastStateSeq: number;
	readonly settingsHistory: string;
	readonly lastSettingSeq: number;
	/** Every plain snapshot entry (no restore, unrestored or degraded record), as deltas. */
	readonly snapshotRefs: string;
	readonly lastSnapshotRef: number;
	/** By checkout root, the plain snapshot entries of the active branch a resume keeps. */
	readonly snapshotHeads: Readonly<Record<string, SnapshotHeads>>;
	/** The snapshot ids the active branch's restore history names: its own and the ones it is degraded from. */
	readonly snapshotPins: readonly string[];
	/** The latest entry carrying each snapshot record, by snapshot id, on any branch. */
	readonly snapshotRecords: Readonly<Record<string, number>>;
	readonly totals: SessionHistoryTotals;
	readonly latestAssistantSeq?: number;
	/**
	 * Every entry an extension saved with `atomic.appendEntry` (see {@link isExtensionCustomState}), on any branch. They
	 * remain history; a subagent fork copies those on its branch. Absent from an index an earlier build saved or
	 * extended, which a fork then compensates for by scanning.
	 */
	readonly extensionState?: readonly number[];
}

const ZERO_USAGE: SessionUsageTotals = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

export const EMPTY_SESSION_HISTORY_TOTALS: SessionHistoryTotals = Object.freeze({
	assistant: ZERO_USAGE,
	toolResult: ZERO_USAGE,
	summaries: ZERO_USAGE,
	userMessages: 0,
	assistantMessages: 0,
	toolResults: 0,
	totalMessages: 0,
	toolCalls: 0,
});

function addUsage(totals: SessionUsageTotals, usage: Usage, sign: 1 | -1): SessionUsageTotals {
	return {
		input: totals.input + sign * usage.input,
		output: totals.output + sign * usage.output,
		cacheRead: totals.cacheRead + sign * usage.cacheRead,
		cacheWrite: totals.cacheWrite + sign * usage.cacheWrite,
		cost: totals.cost + sign * usage.cost.total,
	};
}

function countedUsage(value: unknown): Usage | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const usage = value as Partial<Usage>;
	return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cost?.total].every(
		(part) => typeof part === "number" && Number.isFinite(part),
	)
		? (usage as Usage)
		: undefined;
}

export function addEntryToHistoryTotals(
	totals: SessionHistoryTotals,
	entry: SessionEntry,
	sign: 1 | -1 = 1,
): SessionHistoryTotals {
	if (entry.type === "usage") {
		const usage = countedUsage(entry.usage);
		return usage ? { ...totals, auxiliary: addUsage(totals.auxiliary ?? ZERO_USAGE, usage, sign) } : totals;
	}

	if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "session_summary") {
		const usage = countedUsage(entry.usage);
		return usage ? { ...totals, summaries: addUsage(totals.summaries, usage, sign) } : totals;
	}
	return messageHistoryTotals(totals, entry, sign);
}
function messageHistoryTotals(totals: SessionHistoryTotals, entry: SessionEntry, sign: 1 | -1): SessionHistoryTotals {
	if (entry.type !== "message") return totals;
	if (entry.message === null || typeof entry.message !== "object") return totals;
	const message = entry.message;
	const counted = { ...totals, totalMessages: totals.totalMessages + sign };
	if (message.role === "user") return { ...counted, userMessages: counted.userMessages + sign };
	if (message.role === "toolResult") {
		const usage = countedUsage((message as { usage?: unknown }).usage);
		return {
			...counted,
			toolResults: counted.toolResults + sign,
			...(usage ? { toolResult: addUsage(counted.toolResult, usage, sign) } : {}),
		};
	}
	if (message.role !== "assistant") return counted;
	const assistant = message as AssistantMessage;
	const usage = countedUsage(assistant.usage);
	const toolCalls = Array.isArray(assistant.content)
		? assistant.content.filter((content) => content?.type === "toolCall").length
		: 0;
	return {
		...counted,
		assistantMessages: counted.assistantMessages + sign,
		toolCalls: counted.toolCalls + sign * toolCalls,
		...(usage ? { assistant: addUsage(counted.assistant, usage, sign) } : {}),
		...(sign === 1 && usage ? { latestAssistantUsage: usage } : {}),
	};
}

function isVerbatimCompaction(entry: SessionEntry): entry is CompactionEntry {
	return (
		entry.type === "compaction" &&
		(entry.details as { strategy?: unknown } | undefined)?.strategy === "verbatim-lines"
	);
}

export function completionIdOf(entry: SessionEntry): string | undefined {
	if (entry.type !== "custom") return undefined;
	const completionId = (entry.data as { completionId?: unknown } | undefined)?.completionId;
	return typeof completionId === "string" ? completionId : undefined;
}

const SESSION_STATE_TYPES = new Set(["model_change", "thinking_level_change"]);
const BRANCH_CUSTOM_STATE_TYPES = new Set([
	"atomic.tool-deactivation",
	"atomic.tool-origins",
	"codemode-store",
	"event_subscription",
	"event_subscription_processed",
	"event_subscription_child",
	"intercom_released_reply_wait",
]);
export function isBranchCustomState(customType: string | undefined): boolean {
	return customType !== undefined && BRANCH_CUSTOM_STATE_TYPES.has(customType);
}
/**
 * Custom entry types that Atomic and its bundled extensions write, or still read from older sessions. Every other
 * type is state an extension saved with `atomic.appendEntry`, which a subagent fork copies from its branch as the
 * complete-branch copy did (#5500). A type missing here is copied too, so the list only limits what a fork copies.
 */
const ATOMIC_CUSTOM_TYPES = new Set([
	...BRANCH_CUSTOM_STATE_TYPES,
	LEAF_MOVE_TYPE,
	TASK_COMPLETION_INTENT_TYPE,
	TASK_COMPLETION_ACK_TYPE,
	RETURNED_COMPLETIONS_TYPE,
	SESSION_LIFECYCLE_TYPE,
	DELIVERY_OP_TYPE,
	"atomic.fork-anchor",
	"atomic.share",
	"atomic.snapshot",
	"atomic.snapshot.removed",
	"atomic.tool-output",
	"intercom_ask",
	"intercom_ask_closed",
	"intercom_ask_settled",
	"intercom_control_error",
	"intercom_inbox",
	"intercom_inbox_handled",
	"intercom_received",
	"intercom_reply_wait",
	"intercom_result_error",
	"intercom_sent",
	"intercom_session_identity",
	"intercom_session_memberships",
	"rate-limit-retry",
	"resume_timings",
	"subagent-child",
	"subagent-depth",
	"subagent-fork-start",
	"subagent-slash-final-snapshot",
	"web-search-results",
	"workflow-stage-parked-tasks",
	"workflow.run.blocked",
	"workflow.run.end",
	"workflow.run.start",
	"workflow.stage.end",
	"workflow.stage.progress",
	"workflow.stage.start",
	"workspace_binding",
]);
export function isExtensionCustomState(customType: string | undefined): boolean {
	return !!customType && !ATOMIC_CUSTOM_TYPES.has(customType);
}
/**
 * Bookkeeping records a subagent fork never copies into its child (see `forkContextPath`): a busy parent writes them by
 * the thousand, so a fork's window read may leave their bodies out. A completion record is still read where a legacy
 * completion card in the window needs it as display evidence.
 */
export const FORK_UNCOPIED_RECORD_TYPES: readonly string[] = Object.freeze([
	TASK_COMPLETION_INTENT_TYPE,
	TASK_COMPLETION_ACK_TYPE,
	RETURNED_COMPLETIONS_TYPE,
	SESSION_LIFECYCLE_TYPE,
	"subagent-child",
	"subagent-depth",
	"intercom_ask",
	"intercom_ask_closed",
	"intercom_ask_settled",
	"intercom_control_error",
	"intercom_inbox",
	"intercom_inbox_handled",
	"intercom_received",
	"intercom_reply_wait",
	"intercom_result_error",
	"intercom_sent",
	"rate-limit-retry",
	"resume_timings",
]);
export function isSessionHistoryEntry(entry: SessionEntry): boolean {
	if (entry.type === "message") return entry.message?.role !== "system";
	if (entry.type === "custom") return !isBranchCustomState(entry.customType);
	return !SESSION_STATE_TYPES.has(entry.type);
}

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}
function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function foreignResumeIds(previous: SessionResumeIndex, entries: readonly SessionEntry[]): string[] {
	const own = new Set<string>();
	const foreign = new Set<string>();
	const note = (id: string | null | undefined) => {
		if (typeof id === "string" && !own.has(id) && id !== previous.lastId) foreign.add(id);
	};
	for (const entry of entries) {
		note(entry.parentId);
		if (isVerbatimCompaction(entry)) {
			note(entry.firstKeptEntryId);
			note(entry.coveredThroughEntryId);
		}
		own.add(entry.id);
	}
	return [...foreign];
}

function isLatestProtocol(kind: string, data: Record<string, unknown>, active: boolean): boolean {
	let valid = false;
	switch (kind) {
		case "intercom_session_identity":
			valid =
				typeof data.sessionId === "string" &&
				typeof data.intercomSessionId === "string" &&
				data.intercomSessionId.length > 0;
			break;
		case "intercom_session_memberships":
			valid =
				["sessionId", "homeGroup"].every((key) => typeof data[key] === "string") &&
				(data.groups === null ||
					(Array.isArray(data.groups) && data.groups.every((group) => typeof group === "string")));
			break;
		case "subagent-depth":
			valid = typeof data.sessionId === "string" && typeof data.maxDepth === "number";
			break;
		case "workspace_binding":
			valid = data.kind === "bound-workspace" && typeof data.worktree === "string";
			break;
		case "web-search-results": {
			const payload = data.type === "search" ? data.queries : data.type === "fetch" ? data.urls : undefined;
			valid =
				active &&
				typeof data.id === "string" &&
				data.id.length > 0 &&
				typeof data.timestamp === "number" &&
				Array.isArray(payload);
			break;
		}
		case "subagent-slash-final-snapshot":
		case "resume_timings":
			valid = active;
			break;
		case SESSION_LIFECYCLE_TYPE:
			valid =
				typeof data.sessionId === "string" &&
				data.sessionId.length > 0 &&
				typeof data.token === "string" &&
				data.token.length > 0 &&
				(data.event === "start" || data.event === "healthy" || data.event === "clean-close");
			break;
	}
	return valid;
}
function isChildState(data: Record<string, unknown>): boolean {
	return (
		data.version === 1 &&
		["childId", "runId", "agent", "cwd"].every((key) => typeof data[key] === "string") &&
		typeof data.index === "number" &&
		["running", "terminal"].includes(String(data.state))
	);
}
type ResumeProtocolIndex = Pick<
	SessionResumeIndex,
	| "latest"
	| "fields"
	| "firstChildren"
	| "childAliases"
	| "workflowStarts"
	| "admissions"
	| "delivered"
	| "deliveryOps"
	| "settled"
	| "pending"
	| "parks"
	| "intents"
	| "snapshotHeads"
	| "snapshotPins"
>;

/**
 * The lookup built for one of an index's lists, by key. The next fold of the same list reads it again; a fold that changes
 * the list takes it from that list and leaves it on the list it produces. A long session's lookups are then built once,
 * not on every append (#7133). Only the fold that took a lookup changes it, so a lookup always holds exactly the items of
 * the list it is kept for.
 */
const listLookups = new WeakMap<object, Map<string, unknown>>();

/** A list of the previous index that a fold reads by key, and copies only when it changes it. */
class FoldedList<V, Item> {
	/** The list's items by key, once the fold has changed the list. */
	private owned: Map<string, Item> | undefined;
	/** The items added since the fold took the lookup, while none was changed or deleted. */
	private added: Item[] | undefined;
	private result: readonly Item[] | undefined;
	private readonly previous: readonly Item[];
	private readonly itemKey: (item: Item) => string;
	private readonly itemValue: (item: Item) => V;
	private readonly makeItem: (key: string, value: V) => Item;
	constructor(
		previous: readonly Item[],
		itemKey: (item: Item) => string,
		itemValue: (item: Item) => V,
		makeItem: (key: string, value: V) => Item,
	) {
		this.previous = previous;
		this.itemKey = itemKey;
		this.itemValue = itemValue;
		this.makeItem = makeItem;
	}
	private lookup(): Map<string, Item> {
		if (this.owned !== undefined) return this.owned;
		const found = listLookups.get(this.previous) as Map<string, Item> | undefined;
		if (found !== undefined) return found;
		const built = new Map(this.previous.map((item) => [this.itemKey(item), item] as const));
		listLookups.set(this.previous, built);
		return built;
	}
	private own(): Map<string, Item> {
		if (this.owned === undefined) {
			this.owned = this.lookup();
			listLookups.delete(this.previous);
			this.added = [];
		}
		return this.owned;
	}
	has(key: string): boolean {
		return this.lookup().has(key);
	}
	set(key: string, value: V): void {
		const found = this.lookup().get(key);
		if (found !== undefined && this.itemValue(found) === value) return;
		const item = this.makeItem(key, value);
		this.own().set(key, item);
		if (found !== undefined) this.added = undefined;
		else this.added?.push(item);
	}
	delete(key: string): void {
		if (!this.has(key)) return;
		this.own().delete(key);
		this.added = undefined;
	}
	values(): Iterable<Item> {
		return this.lookup().values();
	}
	/**
	 * The folded list, in the order a `Map` of every item keeps: the previous list itself when the fold changed nothing.
	 * The lookup passes to the list returned, so call this once, when the fold is done.
	 */
	list(): readonly Item[] {
		if (this.result !== undefined) return this.result;
		if (this.owned === undefined) {
			this.result = this.previous;
			return this.result;
		}
		const list = this.added === undefined ? Array.from(this.owned.values()) : this.previous.concat(this.added);
		listLookups.set(list, this.owned);
		this.result = list;
		return list;
	}
}

/** A list of keys of the previous index, as a fold reads and changes it. */
function foldedKeys(previous: readonly string[] = []): FoldedList<true, string> {
	return new FoldedList<true, string>(
		previous,
		(key) => key,
		() => true,
		(key) => key,
	);
}

/** A list of keyed pairs of the previous index, as a fold reads and changes it. */
function foldedPairs(
	previous: readonly (readonly [string, number])[] = [],
): FoldedList<number, readonly [string, number]> {
	return new FoldedList<number, readonly [string, number]>(
		previous,
		([key]) => key,
		([, value]) => value,
		(key, value) => [key, value],
	);
}

/** A record of the previous index a fold reads, copied the first time the fold changes it. */
class FoldedRecord<V> {
	private copy: Record<string, V> | undefined;
	private readonly previous: Readonly<Record<string, V>>;
	constructor(previous: Readonly<Record<string, V>> = {}) {
		this.previous = previous;
	}
	/** The record as folded so far: the previous index's own until the fold changes it. */
	get read(): Readonly<Record<string, V>> {
		return this.copy ?? this.previous;
	}
	/** The fold's own copy, to change. */
	get write(): Record<string, V> {
		this.copy ??= { ...this.previous };
		return this.copy;
	}
	delete(key: string): void {
		if (Object.hasOwn(this.read, key)) delete this.write[key];
	}
}

/**
 * The recovery protocols of an index, folded forward from `previous`. A part the folded entries leave as it was is the
 * previous index's own in the result, so a fold costs what its entries change, not what the session holds (#7133).
 */
class ResumeProtocols {
	readonly latest: FoldedRecord<readonly number[]>;
	readonly fields: FoldedRecord<readonly (readonly [number, readonly string[]])[]>;
	readonly firstChildren: FoldedRecord<number>;
	readonly childAliases: FoldedRecord<SessionChildAliases>;
	readonly workflowStarts: FoldedRecord<number>;
	readonly admissions: SessionKeyDigests;
	readonly delivered: FoldedList<true, string>;
	readonly deliveryOps: FoldedList<true, string>;
	readonly settled: FoldedList<true, string>;
	readonly pending: FoldedRecord<number>;
	readonly parks: FoldedRecord<{ seq: number; remaining: readonly string[]; notified: readonly number[] }>;
	readonly intents: FoldedList<number, readonly [string, number]>;
	readonly snapshotHeads: Readonly<Record<string, SnapshotHeads>>;
	readonly snapshotPins: readonly string[];
	/** Optional mapper from entry to its durable store sequence number when folding a shifted window. */
	private readonly dbSeqOf: ((entry: SessionEntry) => number | undefined) | undefined;
	/** Transient store-domain sequence per pending intent during shifted-window folds (never serialized). */
	private readonly intentDbSeqs = new Map<string, number>();
	constructor(previous?: ResumeProtocolIndex, dbSeqOf?: (entry: SessionEntry) => number | undefined) {
		this.dbSeqOf = dbSeqOf;
		this.latest = new FoldedRecord(previous?.latest);
		this.fields = new FoldedRecord(previous?.fields);
		this.firstChildren = new FoldedRecord(previous?.firstChildren);
		this.childAliases = new FoldedRecord(previous?.childAliases);
		this.workflowStarts = new FoldedRecord(previous?.workflowStarts);
		this.admissions = new SessionKeyDigests(previous?.admissions);
		this.delivered = foldedKeys(previous?.delivered);
		this.deliveryOps = foldedKeys(previous?.deliveryOps);
		this.settled = foldedKeys(previous?.settled);
		this.pending = new FoldedRecord(previous?.pending);
		this.parks = new FoldedRecord(previous?.parks);
		this.intents = foldedPairs(previous?.intents);
		this.snapshotHeads = previous?.snapshotHeads ?? {};
		this.snapshotPins = previous?.snapshotPins ?? [];
	}
	keepLatest(key: string, seq: number): void {
		this.latest.write[key] = [seq];
	}
	private keepPending(key: string, seq: number): void {
		if (this.settled.has(key)) return;
		this.latest.write[`pending:${key}`] = [...(this.latest.read[`pending:${key}`] ?? []), seq];
		this.pending.write[key] = seq;
	}
	private settle(key: string): void {
		if (!key.startsWith("notice:")) this.settled.set(key, true);
		this.latest.delete(`pending:${key}`);
		this.pending.delete(key);
	}
	private completion(entry: SessionEntry, seq: number, data: Record<string, unknown>, branchActive: boolean): void {
		if (entry.type !== "custom") return;
		if (entry.customType === RETURNED_COMPLETIONS_TYPE && Array.isArray(data.completionIds)) {
			for (const id of data.completionIds) {
				if (typeof id !== "string") continue;
				if (branchActive && id.length > 0) this.admissions.add(id);
				this.intents.delete(id);
				this.intentDbSeqs.delete(id);
				this.settle(`notice:${id}`);
			}
			return;
		}
		const completionId = completionIdOf(entry);
		if (completionId === undefined) return;
		if (entry.customType === TASK_COMPLETION_ACK_TYPE) {
			this.intents.delete(completionId);
			this.intentDbSeqs.delete(completionId);
			this.settle(`notice:${completionId}`);
		}
		if (entry.customType !== TASK_COMPLETION_INTENT_TYPE) return;
		this.intents.set(completionId, seq);
		if (this.dbSeqOf !== undefined) {
			const dbSeq = this.dbSeqOf(entry);
			if (typeof dbSeq === "number" && Number.isFinite(dbSeq)) this.intentDbSeqs.set(completionId, dbSeq);
			else this.intentDbSeqs.delete(completionId);
		}
		this.settled.delete(`notice:${completionId}`);
		const task = `${text(data.ownerId) ?? ""}/${text(data.taskId) ?? ""}`;
		for (const [key, park] of Object.entries(this.parks.read)) {
			if (!park.remaining.includes(task)) continue;
			const remaining = park.remaining.filter((id) => id !== task);
			if (remaining.length === 0) this.parks.delete(key);
			else this.parks.write[key] = { ...park, remaining, notified: [...park.notified, seq] };
		}
	}
	private custom(
		entry: Extract<SessionEntry, { type: "custom" }>,
		seq: number,
		data: Record<string, unknown>,
		branchActive: boolean,
	): void {
		const kind = entry.customType;
		if (branchActive && ["intercom_inbox", "intercom_received"].includes(kind)) {
			const message = record(data.message);
			if (message.expectsReply !== true && typeof message.replyTo === "string")
				this.keepPending(`reply:${message.replyTo}`, seq);
		}
		if (kind === "intercom_session_identity" && !this.latest.read[`identity-first:${text(data.sessionId) ?? ""}`])
			this.keepLatest(`identity-first:${text(data.sessionId) ?? ""}`, seq);
		const validLatest = isLatestProtocol(kind, data, branchActive);
		if (validLatest) this.keepLatest(`${kind}:${text(data.sessionId) ?? text(data.id) ?? ""}`, seq);
		if (kind === "subagent-child" && isChildState(data)) this.child(data, seq);
		if (kind === DELIVERY_OP_TYPE && typeof data.op === "string") this.deliveryOps.set(data.op, true);

		if (branchActive && kind === "intercom_inbox" && typeof record(data.message).id === "string") {
			const id = String(record(data.message).id);
			if (!this.delivered.has(id)) this.keepPending(`inbox:${id}`, seq);
		}
		if (branchActive && (kind === "intercom_received" || kind === "intercom_inbox_handled")) {
			const id = text(data.messageId);
			if (id) this.settle(`inbox:${id}`);
		}
		if (branchActive && kind === "intercom_ask" && typeof data.askId === "string")
			this.keepPending(`ask:${data.askId}`, seq);
		if (branchActive && kind === "intercom_ask_settled") {
			// One ask's outcome, or several answered asks at once.
			const answered = data.state === "answered" && Array.isArray(data.askIds) ? data.askIds : [];
			const askIds = [data.askId, ...answered];
			for (const askId of askIds) {
				if (typeof askId !== "string") continue;
				this.settle(`ask:${askId}`);
				this.settle(`reply:${askId}`);
			}
		}
		if (branchActive && kind === "intercom_sent" && typeof record(data.message).replyTo === "string")
			this.settle(`inbound:${record(data.message).replyTo}`);
		// #6168: an ask this session closed without a reply is done as an answered one is.
		if (branchActive && kind === "intercom_ask_closed") {
			// One ask closed, or several closed at once.
			const closed = [data.messageId, ...(Array.isArray(data.messageIds) ? data.messageIds : [])];
			for (const messageId of closed) if (typeof messageId === "string") this.settle(`inbound:${messageId}`);
		}
		if (kind === "workflow.run.start" || kind === "workflow.run.end")
			updateWorkflowStarts(this.workflowStarts.write, entry, seq);
		if (branchActive && kind === "intercom_reply_wait" && typeof data.toolCallId === "string")
			this.keepPending(`wait:${data.toolCallId}`, seq);
		if (kind === "workflow-stage-parked-tasks" && Array.isArray(data.tasks)) {
			const remaining = data.tasks.map((task) => {
				const held = record(task);
				return `${text(held.ownerId) ?? ""}/${text(held.taskId) ?? ""}`;
			});
			if (remaining.length > 0) this.parks.write[`park:${entry.id}`] = { seq, remaining, notified: [] };
		}
	}
	private child(data: Record<string, unknown>, seq: number): void {
		const key = `${text(record(data.owner).sessionId) ?? ""}:${data.childId}`;
		if (this.firstChildren.read[key] === undefined) this.firstChildren.write[key] = seq;
		const aliasKey = JSON.stringify([text(record(data.owner).sessionId) ?? "", data.childId]);
		const prev = this.childAliases.read[aliasKey];
		const lastTask = Object.hasOwn(data, "taskId") ? text(data.taskId) : prev?.lastTask;
		const lastStatus = Object.hasOwn(data, "terminalStatus") ? text(data.terminalStatus) : prev?.lastStatus;
		if (lastTask !== undefined || lastStatus !== undefined) {
			const ids = prev?.taskIds ?? [],
				released = new Set(prev?.releasedTaskIds);
			if (lastTask !== undefined) {
				if (data.state === "terminal" && lastStatus === "released") released.add(lastTask);
				else released.delete(lastTask);
			}
			this.childAliases.write[aliasKey] = {
				taskIds: lastTask !== undefined && !ids.includes(lastTask) ? [...ids, lastTask] : ids,
				releasedTaskIds: [...released],
				lastTask,
				lastStatus,
			};
		}
		const seen = new Set(Object.keys(data));
		const kept: (readonly [number, readonly string[]])[] = [[seq, [...seen]]];
		for (const [at, keys] of [...(this.fields.read[key] ?? [])].reverse()) {
			if (keys.some((k) => !seen.has(k))) {
				kept.push([at, keys]);
				for (const k of keys) seen.add(k);
			}
		}
		this.fields.write[key] = kept.reverse();
	}
	private card(
		entry: Extract<SessionEntry, { type: "custom_message" }>,
		seq: number,
		data: Record<string, unknown>,
		branchActive: boolean,
	): void {
		if (branchActive && typeof entry.stageAdmissionKey === "string" && entry.stageAdmissionKey.length)
			this.admissions.add(entry.stageAdmissionKey);
		if (branchActive && entry.customType === "task-completion") {
			if (typeof data.completionId === "string" && data.completionId.length > 0)
				this.admissions.add(data.completionId);
			if (Array.isArray(data.completionIds)) {
				for (const id of data.completionIds) {
					if (typeof id === "string" && id.length > 0) this.admissions.add(id);
				}
			}
			if (Array.isArray(data.omittedIds)) {
				for (const id of data.omittedIds) {
					if (typeof id === "string" && id.length > 0) this.admissions.add(id);
				}
			}
			if (typeof data.omittedThroughSeq === "number" && Number.isFinite(data.omittedThroughSeq)) {
				const excluded = new Set(
					Array.isArray(data.omittedExcludedIds)
						? data.omittedExcludedIds.filter((id): id is string => typeof id === "string")
						: [],
				);
				for (const [intentId, intentSeq] of this.intents.values()) {
					const actualSeq = this.dbSeqOf !== undefined ? this.intentDbSeqs.get(intentId) : intentSeq;
					if (actualSeq !== undefined && actualSeq <= data.omittedThroughSeq && !excluded.has(intentId))
						this.admissions.add(intentId);
				}
			}
		}
		const reconciled = text(data.protectedReconciliationOf);
		if (branchActive && reconciled) this.settle(`protected:${reconciled}`);
		if (branchActive && entry.protectedReconciliation) this.keepPending(`protected:${entry.id}`, seq);
		if (entry.stageAdmissionKey && this.intents.has(entry.stageAdmissionKey))
			this.keepPending(`notice:${entry.stageAdmissionKey}`, seq);
		if (branchActive && entry.customType === "blueprint-context") this.keepLatest("blueprint-context", seq);
		if (entry.customType === "subagent-slash-result")
			this.keepLatest(`slash:${text(data.requestId) ?? entry.id}`, seq);
		if (branchActive && entry.customType === "intercom_message") {
			const message = record(data.message);
			const id = text(message.id);
			if (id) {
				this.delivered.set(id, true);
				this.settle(`inbox:${id}`);
				if (message.expectsReply === true && data.historyOnly !== true) this.keepPending(`inbound:${id}`, seq);
			}
			if (message.expectsReply !== true && typeof message.replyTo === "string")
				this.keepPending(`reply:${message.replyTo}`, seq);
		}
	}
	apply(entry: SessionEntry, seq: number, branchActive: boolean): void {
		const data = record(
			entry.type === "custom" ? entry.data : entry.type === "custom_message" ? entry.details : undefined,
		);
		if (branchActive && entry.type === "message" && entry.message?.role === "toolResult")
			this.settle(`wait:${entry.message.toolCallId}`);
		this.completion(entry, seq, data, branchActive);
		if (entry.type === "label") this.keepLatest(`label:${entry.targetId}`, seq);
		if (entry.type === "custom") this.custom(entry, seq, data, branchActive);
		if (entry.type === "custom_message") this.card(entry, seq, data, branchActive);
	}
	/** The folded protocols. Call once, when the fold is done: the lists' lookups pass to the lists it returns. */
	serialize(): ResumeProtocolIndex {
		return {
			latest: this.latest.read,
			fields: this.fields.read,
			firstChildren: this.firstChildren.read,
			childAliases: this.childAliases.read,
			workflowStarts: this.workflowStarts.read,
			admissions: this.admissions.serialize(),
			delivered: this.delivered.list(),
			deliveryOps: this.deliveryOps.list(),
			settled: this.settled.list(),
			pending: this.pending.read,
			parks: this.parks.read,
			intents: this.intents.list(),
			snapshotHeads: this.snapshotHeads,
			snapshotPins: this.snapshotPins,
		};
	}
}

/** Positions of the latest valid starts which have no subsequent end. Workflow recovery only needs these
 * positions before it consults the run journal, not copies of stage output and run input records. */
export function updateWorkflowStarts(open: Record<string, number>, entry: SessionEntry, seq: number): void {
	if (
		entry.type !== "custom" ||
		(entry.customType !== "workflow.run.start" && entry.customType !== "workflow.run.end")
	)
		return;
	const data = record(entry.data);
	if (typeof data.runId !== "string") return;
	const key = Buffer.from(hash(Buffer.from(data.runId, "utf16le")).subarray(0, 16)).toString("hex");
	if (entry.customType === "workflow.run.end") delete open[key];
	else if (typeof data.name === "string" && typeof data.ts === "number") open[key] = seq;
}

function applyBranchState(
	protocols: ResumeProtocols,
	assistants: number[],
	entry: SessionEntry,
	seq: number,
	active: boolean,
	modelTransition: boolean,
): void {
	if (active && (entry.type === "model_change" || entry.type === "thinking_level_change"))
		protocols.keepLatest(`setting:${entry.type}`, seq);
	if (entry.type === "message" && entry.message?.role === "assistant") {
		if (modelTransition) protocols.keepLatest(`model-transition:${seq}`, seq);
		if (active) assistants.splice(0, assistants.length, seq);
	}
	protocols.apply(entry, seq, active);
}

/** Select another leaf without changing the saved index. Topology and billing do not depend on the selected
 * branch. Fold only recovery state again; the supplied pages never collect the prior conversation. */
export async function selectResumeLeaf(
	index: SessionResumeIndex,
	leafSeq: number,
	pages: AsyncIterable<readonly SessionStoredEntry[]>,
): Promise<SessionResumeIndex> {
	const protocols = new ResumeProtocols();
	const assistants: number[] = [];
	const ranges = branchRanges(index, leafSeq);
	const transitions = new Set(index.models.map(([seq]) => seq));
	for await (const page of pages) {
		for (const { entry, seq } of page)
			applyBranchState(protocols, assistants, entry, seq, onBranch(ranges, seq), transitions.has(seq));
	}
	return { ...index, ...protocols.serialize(), leafSeq, assistants };
}

/** Where the entries outside the conversation are, by kind, and the latest entry carrying each snapshot record. */
interface StatePositions {
	state: string;
	readonly universal: number[];
	lastStateSeq: number;
	settingsHistory: string;
	lastSettingSeq: number;
	snapshotRefs: string;
	lastSnapshotRef: number;
	readonly snapshotRecords: Readonly<Record<string, number>>;
}

function statePositions(previous?: Pick<SessionResumeIndex, keyof StatePositions>): StatePositions {
	return {
		state: previous?.state ?? "",
		universal: [...(previous?.universal ?? [])],
		lastStateSeq: previous?.lastStateSeq ?? 0,
		settingsHistory: previous?.settingsHistory ?? "",
		lastSettingSeq: previous?.lastSettingSeq ?? 0,
		snapshotRefs: previous?.snapshotRefs ?? "",
		lastSnapshotRef: previous?.lastSnapshotRef ?? 0,
		snapshotRecords: previous?.snapshotRecords ?? {},
	};
}

function addStatePosition(positions: StatePositions, entry: SessionEntry, seq: number): void {
	if (isSessionHistoryEntry(entry)) return;
	if (entry.type === "custom" && entry.customType.startsWith("event_subscription")) positions.universal.push(seq);
	// Model/effort history can be compacted to its effective settings. Every system loadout change
	// stays branch state: extensions synchronously restore their tool inventory from it on open.
	if (
		entry.type === "model_change" ||
		entry.type === "thinking_level_change" ||
		(entry.type === "message" &&
			entry.message.role === "system" &&
			!entry.message.toolsAdded &&
			!entry.message.toolsRemoved)
	) {
		const delta = (seq - positions.lastSettingSeq).toString(36);
		positions.settingsHistory = positions.settingsHistory === "" ? delta : `${positions.settingsHistory}.${delta}`;
		positions.lastSettingSeq = seq;
	} else {
		const delta = (seq - positions.lastStateSeq).toString(36);
		positions.state = positions.state === "" ? delta : `${positions.state}.${delta}`;
		positions.lastStateSeq = seq;
	}
}

export function foldSessionResume(
	previous: SessionResumeIndex | undefined,
	entries: readonly SessionEntry[],
	seqOf: (id: string) => number | undefined = () => undefined,
	activeSeq?: (seq: number) => boolean,
	unresolvedParents = new LaterSessionParents(),
	dbSeqOf?: (entry: SessionEntry) => number | undefined,
): SessionResumeIndex {
	if (previous === undefined && activeSeq === undefined && entries.length > 0) {
		const { parents } = recordedSessionParents(entries);
		const last = entries.at(-1)!;
		const leaf = last.type === "custom" && last.customType === LEAF_MOVE_TYPE ? parents.at(-1)! : entries.length;
		const active = new Set<number>();
		for (let seq = leaf; seq > 0; seq = parents[seq - 1]!) active.add(seq);
		activeSeq = (seq) => active.has(seq);
	}
	const protocols = new ResumeProtocols(previous, dbSeqOf);
	const models = [...(previous?.models ?? [])];
	const assistants = [...(previous?.assistants ?? [])];
	let seq = previous?.seq ?? 0;
	let lastId = previous?.lastId ?? null;
	let leafSeq = previous?.leafSeq ?? 0;
	const jumps = [...(previous?.jumps ?? [])];
	const compactions = [...(previous?.compactions ?? [])];
	let nameSeq = previous?.nameSeq;
	let summarySeq = previous?.summarySeq;
	const positions = statePositions(previous);
	let totals = previous?.totals ?? EMPTY_SESSION_HISTORY_TOTALS;
	let latestAssistantSeq = previous?.latestAssistantSeq;
	// An index an earlier build saved does not list extension state, so extending it cannot either.
	const extensionState = previous === undefined ? [] : previous.extensionState && [...previous.extensionState];
	let needsBranchRebuild = previous?.needsBranchRebuild ?? false;
	let damagedHistoryLinks = previous !== undefined && resumeHasDamagedHistoryLinks(previous);
	const own = new Map<string, number>(lastId === null ? [] : [[lastId, seq]]);
	const resolve = (id: string | null | undefined): number =>
		typeof id === "string" ? (own.get(id) ?? seqOf(id) ?? -1) : -1;
	for (const entry of entries) {
		seq++;
		const formerlyDetached = unresolvedParents.found(entry.id);
		if (formerlyDetached !== undefined) {
			damagedHistoryLinks = true;
			for (const child of formerlyDetached) {
				const jump = jumps.findIndex(([from, , parent]) => from === child && parent < 0);
				if (jump !== -1) jumps.splice(jump, 1);
			}
		}
		const resolvedParent = resolve(entry.parentId);
		const link = parentLinkDisposition(entry, isEarlierSessionEntry(resolvedParent, seq), resolvedParent >= 0);
		const parentSeq =
			link === "earlier" ? resolvedParent : link === "broken" ? seq - 1 : link === "detached" ? -1 : 0;
		if (link === "detached") unresolvedParents.note(entry.parentId!, seq);
		if (link === "broken" || isEarlierSessionEntry(resolve(entry.id), seq)) damagedHistoryLinks = true;
		if (parentSeq !== seq - 1) {
			if (previous !== undefined && activeSeq === undefined) needsBranchRebuild = true;
			const last = jumps.at(-1);
			if (parentSeq >= 0 && last !== undefined && last[1] === seq - 1 && last[2] === parentSeq)
				jumps[jumps.length - 1] = [last[0], seq, parentSeq];
			else jumps.push([seq, seq, parentSeq]);
		}
		leafSeq = entry.type === "custom" && entry.customType === LEAF_MOVE_TYPE ? parentSeq : seq;
		if (isVerbatimCompaction(entry)) {
			compactions.push([
				seq,
				entry.firstKeptEntryId === null ? -1 : resolve(entry.firstKeptEntryId),
				resolve(entry.coveredThroughEntryId),
			]);
		}
		if (entry.type === "session_info") nameSeq = seq;
		else if (entry.type === "session_summary") summarySeq = seq;
		else if (entry.type === "branch_summary") summarySeq = undefined;
		const branchActive = activeSeq?.(seq) ?? true;
		if (entry.type === "model_change") models.push([seq, `${entry.provider}/${entry.modelId}`]);
		let modelTransition = false;
		if (entry.type === "message" && entry.message?.role === "assistant") {
			const key = `${entry.message.provider}/${entry.message.model}`;
			const ranges = branchRanges({ jumps }, parentSeq);
			const effective = models.findLast(([at]) => onBranch(ranges, at));
			if (effective?.[1] !== key) {
				models.push([seq, key]);
				modelTransition = true;
			}
		}
		applyBranchState(protocols, assistants, entry, seq, branchActive, modelTransition);
		addStatePosition(positions, entry, seq);
		if (entry.type === "custom" && isExtensionCustomState(entry.customType)) extensionState?.push(seq);
		totals = addEntryToHistoryTotals(totals, entry);
		if (entry.type === "message" && entry.message?.role === "assistant" && countedUsage(entry.message.usage)) {
			latestAssistantSeq = seq;
		}
		own.set(entry.id, seq);
		lastId = entry.id;
	}
	return {
		version: RESUME_INDEX_VERSION,
		damagedHistoryLinks,
		...(damagedHistoryLinks || jumps.some(([, , parent]) => parent < 0) ? { reattachedParents: true as const } : {}),
		...(needsBranchRebuild ? { needsBranchRebuild: true } : {}),
		epoch: previous?.epoch ?? crypto.randomUUID(),
		...protocols.serialize(),
		models,
		assistants,
		seq,
		lastId,
		leafSeq,
		jumps,
		compactions,
		...(nameSeq !== undefined ? { nameSeq } : {}),
		...(summarySeq !== undefined ? { summarySeq } : {}),
		...positions,
		totals,
		...(latestAssistantSeq !== undefined ? { latestAssistantSeq } : {}),
		...(extensionState ? { extensionState } : {}),
	};
}

/** The index format the 0.9 releases save. Its successor is converted, never folded from every entry again. */
const UPGRADABLE_RESUME_INDEX_VERSION = 5;
/**
 * The format `sessionResumeUpgrade` produces. Any other current version disables the upgrade (a full rebuild
 * follows) until the upgrade is checked against that version's fold.
 */
const UPGRADED_RESUME_INDEX_VERSION = 12;

/**
 * A version-5 index: admissions are keys, the fields an upgrade derives are absent or in an older form, and the intent
 * and acknowledgement pairs version 12 no longer keeps are present, which the upgrade drops.
 */
export type UpgradableSessionResumeIndex = Omit<
	SessionResumeIndex,
	| "version"
	| "admissions"
	| "childAliases"
	| "workflowStarts"
	| "settingsHistory"
	| "lastSettingSeq"
	| "snapshotRefs"
	| "lastSnapshotRef"
	| "snapshotHeads"
	| "snapshotPins"
	| "snapshotRecords"
> & {
	readonly version: typeof UPGRADABLE_RESUME_INDEX_VERSION;
	readonly admissions: readonly string[];
	readonly acks: readonly (readonly [number, number])[];
};

const isObject = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The version-5 validity check, and the shape of each field an upgrade carries over. */
export function isUpgradableSessionResumeIndex(value: unknown, lastSeq: number): value is UpgradableSessionResumeIndex {
	if (!isObject(value) || RESUME_INDEX_VERSION !== UPGRADED_RESUME_INDEX_VERSION) return false;
	const index = value as Partial<UpgradableSessionResumeIndex>;
	return (
		index.version === UPGRADABLE_RESUME_INDEX_VERSION &&
		!index.needsBranchRebuild &&
		typeof index.epoch === "string" &&
		index.seq === lastSeq &&
		typeof index.leafSeq === "number" &&
		Array.isArray(index.jumps) &&
		index.jumps.every((jump) => jump?.[2] >= 0 && jump[2] < jump[0]) &&
		Array.isArray(index.compactions) &&
		Array.isArray(index.intents) &&
		Array.isArray(index.acks) &&
		typeof index.state === "string" &&
		typeof index.lastStateSeq === "number" &&
		isObject(index.totals) &&
		isObject(index.latest) &&
		Array.isArray(index.admissions) &&
		index.admissions.every((key) => typeof key === "string") &&
		Array.isArray(index.delivered) &&
		Array.isArray(index.deliveryOps) &&
		Array.isArray(index.settled) &&
		isObject(index.pending) &&
		isObject(index.parks) &&
		Array.isArray(index.models) &&
		Array.isArray(index.assistants)
	);
}

/** Custom entries outside the branch state whose positions or records the upgrade derives again. */
const UPGRADED_CUSTOM_TYPES = new Set(["subagent-child", "workflow.run.start", "workflow.run.end"]);

/**
 * The entries a version-5 upgrade reads: every entry outside the conversation (`!isSessionHistoryEntry`: these
 * types, system messages, and the custom types of branch state), the child and workflow-run records, which are
 * the other custom types here, and the extension state: every custom type outside `atomicCustomTypes`. A store may
 * select a superset; the upgrade ignores the rest.
 */
export const RESUME_UPGRADE_SOURCES = {
	types: [...SESSION_STATE_TYPES],
	customTypes: [...BRANCH_CUSTOM_STATE_TYPES, ...UPGRADED_CUSTOM_TYPES],
	atomicCustomTypes: [...ATOMIC_CUSTOM_TYPES],
} as const;

function upgradeSource(entry: SessionEntry): boolean {
	return !isSessionHistoryEntry(entry) || (entry.type === "custom" && UPGRADED_CUSTOM_TYPES.has(entry.customType));
}

/**
 * Convert a version-5 index to this format from its sources (`RESUME_UPGRADE_SOURCES`) alone, as the first resume
 * after an upgrade; the result equals the index a fold of every entry builds. The conversation fields (topology,
 * totals, models, assistants, compactions) and the recovery protocols this version folds as version 5 did carry
 * over, and admission keys become digests. The rest is derived again from the sources: the child records and
 * aliases, open workflow runs, the active branch's settings and checkout snapshots, the state positions, and the
 * extension state, which an index from a build before that field does not list. Add the sources in sequence order,
 * on any branch.
 */
export function sessionResumeUpgrade(previous: UpgradableSessionResumeIndex): {
	add(entry: SessionEntry, seq: number): void;
	finish(): SessionResumeIndex;
} {
	// A rebuild folds again with the final topology whenever the session has branched, as here.
	const ranges = previous.jumps.length === 0 ? undefined : branchRanges(previous, previous.leafSeq);
	const admissions = new SessionKeyDigests();
	for (const key of previous.admissions) admissions.add(key);
	const protocols = new ResumeProtocols({
		...previous,
		latest: Object.fromEntries(
			Object.entries(previous.latest).filter(([key]) => !/^(run|setting|snapshot-capture):/.test(key)),
		),
		fields: {},
		firstChildren: {},
		childAliases: {},
		workflowStarts: {},
		admissions: admissions.serialize(),
		snapshotHeads: {},
		snapshotPins: [],
	});
	const positions = statePositions();
	// Derived rather than carried: an index from a build before the field does not list it.
	const extensionState: number[] = [];
	let lastSeq = 0;
	return {
		add(entry, seq) {
			if (seq <= lastSeq || seq > previous.seq) throw new RangeError(`Resume upgrade source ${seq} out of order`);
			lastSeq = seq;
			if (entry.type === "custom" && isExtensionCustomState(entry.customType)) extensionState.push(seq);
			if (!upgradeSource(entry)) return;
			// None of the sources is an assistant message or a protocol record the carried fields fold.
			applyBranchState(protocols, [], entry, seq, ranges === undefined || onBranch(ranges, seq), false);
			addStatePosition(positions, entry, seq);
		},
		finish() {
			return {
				version: RESUME_INDEX_VERSION,
				damagedHistoryLinks: resumeHasDamagedHistoryLinks(previous),
				epoch: previous.epoch,
				...protocols.serialize(),
				models: previous.models,
				assistants: previous.assistants,
				seq: previous.seq,
				lastId: previous.lastId,
				leafSeq: previous.leafSeq,
				jumps: previous.jumps,
				compactions: previous.compactions,
				...(previous.nameSeq !== undefined ? { nameSeq: previous.nameSeq } : {}),
				...(previous.summarySeq !== undefined ? { summarySeq: previous.summarySeq } : {}),
				...positions,
				totals: previous.totals,
				...(previous.latestAssistantSeq !== undefined ? { latestAssistantSeq: previous.latestAssistantSeq } : {}),
				extensionState,
			};
		},
	};
}

function resumeHasDamagedHistoryLinks(index: Pick<SessionResumeIndex, "damagedHistoryLinks" | "jumps">): boolean {
	return index.damagedHistoryLinks ?? index.jumps.some(([child, , parent]) => parent >= child);
}

export function isSessionResumeIndex(value: unknown, lastSeq: number): value is SessionResumeIndex {
	if (value === null || typeof value !== "object") return false;
	const index = value as Partial<SessionResumeIndex>;
	return (
		index.version === RESUME_INDEX_VERSION &&
		index.childAliases != null &&
		typeof index.childAliases === "object" &&
		!index.needsBranchRebuild &&
		typeof index.admissions === "string" &&
		Array.isArray(index.deliveryOps) &&
		typeof index.epoch === "string" &&
		index.seq === lastSeq &&
		typeof index.leafSeq === "number" &&
		Array.isArray(index.jumps) &&
		// Safe links from an older projection are unchanged; an ambiguous topology uses the recorded rows again.
		(index.reattachedParents === true ||
			(index.damagedHistoryLinks !== true && index.jumps.every((jump) => jump?.[2] >= 0))) &&
		Array.isArray(index.compactions) &&
		Array.isArray(index.intents) &&
		typeof index.state === "string" &&
		typeof index.lastStateSeq === "number" &&
		typeof index.settingsHistory === "string" &&
		typeof index.lastSettingSeq === "number" &&
		typeof index.snapshotRefs === "string" &&
		typeof index.lastSnapshotRef === "number" &&
		typeof index.snapshotHeads === "object" &&
		index.snapshotHeads !== null &&
		Array.isArray(index.snapshotPins) &&
		typeof index.snapshotRecords === "object" &&
		index.snapshotRecords !== null &&
		typeof index.totals === "object" &&
		index.totals !== null &&
		Array.isArray(index.extensionState) &&
		index.extensionState.every((seq) => Number.isSafeInteger(seq) && seq > 0 && seq <= lastSeq)
	);
}

/**
 * The saved index `value` of a session whose last entry is `lastSeq`, in this version's format, or undefined when it is
 * not a current one. A version 11 index, which only adds the intent/ack pairs, is read without them: the next write
 * of the session saves it in this format, smaller, and nothing is folded again (#7133).
 */
export function resumeIndexAt(value: unknown, lastSeq: number): SessionResumeIndex | undefined {
	if (isSessionResumeIndex(value, lastSeq)) return value;
	if (!isObject(value)) return undefined;
	const { acks, ...rest } = value as Record<string, unknown>;
	if (rest.version !== PAIRED_RESUME_INDEX_VERSION || !Array.isArray(acks)) return undefined;
	const index = { ...rest, version: RESUME_INDEX_VERSION };
	return isSessionResumeIndex(index, lastSeq) ? index : undefined;
}

function branchJump(jumps: readonly ResumeJump[], high: number): number {
	let lowest = 0;
	let found = -1;
	for (let top = jumps.length - 1; lowest <= top; ) {
		const middle = (lowest + top) >> 1;
		if (jumps[middle]![0] <= high) {
			found = middle;
			lowest = middle + 1;
		} else top = middle - 1;
	}
	return found;
}

/** Find the contiguous run nearest the cursor. Only indices, never a stack of visited pages or message bodies,
 * cross a branch jump. Appends after the pinned leaf cannot become part of this walk. */
export function transcriptBranchSpan(
	sessionId: string,
	index: SessionResumeIndex,
	cut: SessionBranchPageCut,
): SessionBranchSpan | undefined {
	if ((cut.epoch !== undefined && cut.epoch !== index.epoch) || cut.leaf > index.seq)
		throw new SessionConflictError(sessionId, cut.leaf, index.seq);
	let newer = false;
	let candidate: SessionBranchSpan | undefined;
	for (let high = cut.leaf; high >= cut.first; ) {
		const jump = index.jumps[branchJump(index.jumps, high)];
		const low = !jump ? 1 : high > jump[1] ? jump[1] + 1 : high;
		const from = Math.max(cut.first, low),
			to = Math.min(cut.last, high);
		if (from <= to) {
			if (cut.backward) {
				if (candidate) return { ...candidate, older: true };
				if (from <= cut.pivot)
					candidate = { start: from, end: Math.min(to, cut.pivot), older: false, newer: newer || to > cut.pivot };
			} else {
				if (to < cut.pivot) return candidate && { ...candidate, older: true };
				candidate = { start: Math.max(from, cut.pivot), end: to, older: from < cut.pivot, newer };
				if (from < cut.pivot) return candidate;
			}
			newer = true;
		}
		const next = !jump ? 0 : high > jump[1] ? jump[1] : jump[2];
		if (!isEarlierSessionEntry(next, high)) break;
		high = next;
	}
	return candidate;
}

export function branchRanges(index: Pick<SessionResumeIndex, "jumps">, leafSeq: number): (readonly [number, number])[] {
	const ranges: (readonly [number, number])[] = [];
	const jumps = index.jumps;
	let high = leafSeq;
	while (high > 0) {
		const found = branchJump(jumps, high);
		if (found < 0) {
			ranges.push([1, high]);
			break;
		}
		const [, end, parentSeq] = jumps[found]!;
		if (high > end) {
			ranges.push([end + 1, high]);
			high = end;
			continue;
		}
		ranges.push([high, high]);
		if (!isEarlierSessionEntry(parentSeq, high)) break;
		high = parentSeq;
	}
	return ranges;
}

function onBranch(ranges: readonly (readonly [number, number])[], seq: number): boolean {
	return ranges.some(([low, high]) => seq >= low && seq <= high);
}

function nextOnBranch(ranges: readonly (readonly [number, number])[], seq: number, limit: number): number {
	let next = limit;
	for (const [low, high] of ranges) {
		if (seq >= low && seq < high) return seq + 1;
		if (low > seq && low < next) next = low;
	}
	return next;
}

export function latestCompactionOf(
	index: SessionResumeIndex,
	leafSeq: number,
): Omit<SessionCompactionPoint, "entry" | "leafId" | "lastSeq"> | undefined {
	if (leafSeq <= 0) return undefined;
	const ranges = branchRanges(index, leafSeq);
	for (let position = index.compactions.length - 1; position >= 0; position--) {
		const [seq, firstKept, covered] = index.compactions[position]!;
		if (seq > leafSeq || !onBranch(ranges, seq)) continue;
		const before = (candidate: number) => candidate > 0 && candidate < seq && onBranch(ranges, candidate);
		const firstKeptSeq = before(firstKept) ? firstKept : undefined;
		const coveredThroughSeq = before(covered) ? covered : undefined;
		const retainedStartSeq =
			firstKeptSeq ?? (coveredThroughSeq === undefined ? seq : nextOnBranch(ranges, coveredThroughSeq, seq));
		return {
			seq,
			...(firstKeptSeq !== undefined ? { firstKeptSeq } : {}),
			...(coveredThroughSeq !== undefined ? { coveredThroughSeq } : {}),
			retainedStartSeq,
		};
	}
	return undefined;
}

/** Compatibility for the synchronous workflow resume scan: an in-flight run launched on an abandoned
 * branch still belongs to this session. Its end removes the position. Remove with the workflow extension. */
function legacyOffBranchWorkflowStarts(
	index: SessionResumeIndex,
	ranges: readonly (readonly [number, number])[],
): number[] {
	return Object.values(index.workflowStarts).filter((seq) => !onBranch(ranges, seq));
}

export function stateSeqsBefore(index: SessionResumeIndex, fromSeq: number, windowOnly = false): number[] {
	const ranges = branchRanges(index, index.leafSeq);
	const lastAssistant = index.assistants.findLast((at) => onBranch(ranges, at));
	// Older senders put an empty replyTo on ordinary sends. Such a delivery can settle only an ask whose
	// actual ID was the empty string. Preserve that case, and any independently pending inbox/protected row.
	const omitEmptyReply = windowOnly && !Object.hasOwn(index.pending, "ask:");
	const retained = [
		index.nameSeq,
		index.summarySeq,
		...legacyOffBranchWorkflowStarts(index, ranges),
		lastAssistant,
		...index.intents.map(([, seq]) => seq),
		...Object.entries(index.latest).flatMap(([key, seqs]) => {
			if (omitEmptyReply && key === "pending:reply:") return [];
			return key.startsWith("model-transition:")
				? windowOnly
					? []
					: seqs.filter((seq) => onBranch(ranges, seq))
				: seqs;
		}),
		...Object.values(index.fields).flatMap((items) => items.map(([at]) => at)),
		...Object.values(index.firstChildren),
		...Object.entries(index.pending).flatMap(([key, seq]) => (omitEmptyReply && key === "reply:" ? [] : [seq])),
		...Object.values(index.parks).flatMap((park) => [park.seq, ...park.notified]),
		...snapshotSeqs(index),
	];
	const seqs = new Set(retained.filter((seq): seq is number => seq !== undefined && seq < fromSeq));
	for (const at of index.extensionState ?? []) {
		if (at >= fromSeq) break;
		if (onBranch(ranges, at)) seqs.add(at);
	}
	let seq = 0;
	if (index.state !== "") {
		for (const delta of index.state.split(".")) {
			seq += Number.parseInt(delta, 36);
			if (seq >= fromSeq) break;
			if (onBranch(ranges, seq) || index.universal.includes(seq)) seqs.add(seq);
		}
	}
	const includeHistory = (deltas: string) => {
		if (!deltas) return;
		let at = 0;
		for (const delta of deltas.split(".")) {
			at += Number.parseInt(delta, 36);
			if (at >= fromSeq) break;
			if (onBranch(ranges, at)) seqs.add(at);
		}
	};
	if (!windowOnly) includeHistory(index.settingsHistory);
	if (!windowOnly) includeHistory(index.snapshotRefs);
	return [...seqs].sort((left, right) => left - right);
}

/** The plain snapshot entries each checkout root keeps, and the entries holding the records they and the restore
 * history name. Every other snapshot record stays in the store, read on demand (#5554). */
function snapshotSeqs(index: SessionResumeIndex): number[] {
	const seqs: number[] = [];
	const ids = new Set(index.snapshotPins);
	for (const { first, latest, other } of Object.values(index.snapshotHeads)) {
		for (const [seq, id] of other ? [first, latest, other] : [first, latest]) {
			seqs.push(seq);
			ids.add(id);
		}
	}
	for (const id of ids) if (Object.hasOwn(index.snapshotRecords, id)) seqs.push(index.snapshotRecords[id]!);
	return seqs;
}

export function omittedTotals(
	index: SessionResumeIndex,
	fromSeq: number,
	returned: Iterable<SessionEntry>,
	latestReturned = index.latestAssistantSeq !== undefined && index.latestAssistantSeq >= fromSeq,
): SessionHistoryTotals {
	let totals: SessionHistoryTotals = { ...index.totals };
	for (const entry of returned) totals = addEntryToHistoryTotals(totals, entry, -1);
	const { latestAssistantUsage: _latest, ...rest } = totals;
	return index.latestAssistantSeq !== undefined && !latestReturned && index.totals.latestAssistantUsage !== undefined
		? {
				...rest,
				latestAssistantUsage: index.totals.latestAssistantUsage,
				latestAssistantSeq: index.latestAssistantSeq,
			}
		: rest;
}

export function sessionTailFrom(
	index: SessionResumeIndex,
	header: SessionRecordHeader,
	fromSeq: number,
	state: readonly { readonly seq: number; readonly entry: SessionEntry }[],
	entries: readonly SessionEntry[],
): SessionTail {
	const ranges = branchRanges(index, index.leafSeq);
	const stateEntries: SessionStateEntry[] = state.map(({ seq, entry }) => ({
		seq,
		entry,
		onBranch: onBranch(ranges, seq),
	}));
	return {
		header,
		epoch: index.epoch,
		lastEntryId: index.lastId,
		seqs: entries.map((_, i) => fromSeq + i),
		fromSeq,
		entries,
		state: stateEntries,
		omitted: omittedTotals(
			index,
			fromSeq,
			[...state.map(({ entry }) => entry), ...entries],
			(index.latestAssistantSeq !== undefined && index.latestAssistantSeq >= fromSeq) ||
				state.some((held) => held.seq === index.latestAssistantSeq),
		),
		lastSeq: index.seq,
	};
}

export function sessionTailOf(
	header: SessionRecordHeader,
	entries: readonly SessionEntry[],
	fromSeq: number,
	index = foldSessionResume(undefined, entries),
): SessionTail {
	const start = Math.max(1, fromSeq);
	const state = stateSeqsBefore(index, start).map((seq) => ({ seq, entry: entries[seq - 1]! }));
	return sessionTailFrom(index, header, start, state, entries.slice(start - 1));
}

export function sessionRangeOf(entries: readonly SessionEntry[], startSeq: number, endSeq: number): SessionEntryRange {
	const start = Math.max(1, startSeq);
	return {
		startSeq: start,
		entries: endSeq < start ? [] : entries.slice(start - 1, Math.max(start - 1, endSeq)),
		lastSeq: entries.length,
	};
}

export function sessionCompactionOf(
	entries: readonly SessionEntry[],
	leafId?: string,
	index = foldSessionResume(undefined, entries),
): SessionCompactionPoint | undefined {
	let leafSeq = index.leafSeq;
	if (leafId !== undefined) {
		leafSeq = -1;
		for (let position = entries.length - 1; position >= 0; position--) {
			if (entries[position]!.id === leafId) {
				leafSeq = position + 1;
				break;
			}
		}
	}
	const point = latestCompactionOf(index, leafSeq);
	if (point === undefined) return undefined;
	return {
		...point,
		entry: entries[point.seq - 1] as CompactionEntry,
		leafId: entries[leafSeq - 1]!.id,
		lastSeq: entries.length,
	};
}

export async function readSessionTail(store: SessionStore, sessionId: string, fromSeq: number): Promise<SessionTail> {
	if (store.readTail) return store.readTail(sessionId, fromSeq);
	const { header, entries, epoch } = await store.load(sessionId);
	return { ...sessionTailOf(header, entries, fromSeq), epoch };
}

export async function readSessionRange(
	store: SessionStore,
	sessionId: string,
	startSeq: number,
	endSeq: number,
	expectedEpoch?: string,
): Promise<SessionEntryRange> {
	if (store.readRange)
		return expectedEpoch === undefined
			? store.readRange(sessionId, startSeq, endSeq)
			: store.readRange(sessionId, startSeq, endSeq, expectedEpoch);
	const snapshot = await store.load(sessionId);
	const { assertSnapshotCut } = await import("./snapshot-history.js");
	assertSnapshotCut(snapshot, expectedEpoch, Math.min(endSeq, snapshot.lastSeq));
	return { ...sessionRangeOf(snapshot.entries, startSeq, endSeq), epoch: expectedEpoch ?? snapshot.epoch };
}

export async function findSessionCompaction(
	store: SessionStore,
	sessionId: string,
	leafId?: string,
): Promise<SessionCompactionPoint | undefined> {
	if (store.findLatestCompaction) return store.findLatestCompaction(sessionId, leafId);
	if (leafId !== undefined) validateSessionText("entry.id", leafId);
	const snapshot = await store.load(sessionId);
	return sessionCompactionOf(snapshot.entries, leafId);
}

export function childCatalogCut(index: SessionResumeIndex) {
	return {
		epoch: index.epoch,
		lastSeq: index.seq,
		aliases: index.childAliases,
		seqs: [
			...new Set([
				...Object.values(index.firstChildren),
				...Object.values(index.fields).flatMap((rows) => rows.map(([seq]) => seq)),
			]),
		].sort((a, b) => a - b),
	};
}

/**
 * Which of `seqs` one `readSelectedPage` reads: the longest prefix (with `backward`, suffix) within
 * {@link SESSION_HISTORY_PAGE_BYTES}, or its first (last) entry alone, by reference, when that is larger. Rejects with
 * `SessionConflictError` when `seqs` are not ascending or name an entry past `lastSeq`, as a store finds when it holds
 * no entry there.
 */
export function selectedPagePlan(
	sessionId: string,
	seqs: readonly number[],
	lastSeq: number,
	bytesOf: (seq: number) => number,
	backward = false,
): { readonly seqs: readonly number[] } | { readonly oversized: { readonly seq: number; readonly bytes: number } } {
	for (const [position, seq] of seqs.entries())
		if (!Number.isSafeInteger(seq) || seq < 1 || seq > lastSeq || (position > 0 && seq <= seqs[position - 1]!))
			throw new SessionConflictError(sessionId, seqs.at(-1)!, lastSeq);
	const selected: number[] = [];
	let total = 0;
	for (let step = 0; step < seqs.length; step++) {
		const seq = seqs[backward ? seqs.length - 1 - step : step]!;
		const bytes = bytesOf(seq);
		if (selected.length === 0 && bytes > SESSION_HISTORY_PAGE_BYTES) return { oversized: { seq, bytes } };
		if (total + bytes > SESSION_HISTORY_PAGE_BYTES) break;
		total += bytes;
		selected.push(seq);
	}
	return { seqs: backward ? selected.reverse() : selected };
}

function latestIndexSettingSeq(
	index: SessionResumeIndex,
	ranges: readonly (readonly [number, number])[],
	key: "setting:model_change" | "setting:thinking_level_change",
): number | undefined {
	const seq = index.latest[key]?.at(-1);
	return seq !== undefined && onBranch(ranges, seq) ? seq : undefined;
}

export function sessionResumePlan(index: SessionResumeIndex, leafSeq = index.leafSeq, deferChildren = false) {
	const compaction = latestCompactionOf(index, leafSeq);
	const from =
		compaction === undefined
			? 1
			: Math.min(compaction.retainedStartSeq, compaction.coveredThroughSeq ?? compaction.retainedStartSeq);
	const ranges = branchRanges(index, leafSeq);
	const branch = ranges
		.map(([a, b]) => [Math.max(a, from), b] as const)
		.filter(([a, b]) => a <= b)
		.reverse();
	const inTail = (seq: number) => branch.some(([a, b]) => seq >= a && seq <= b);
	// An intent the tail or the state holds whose acknowledgement it leaves out is reported acknowledged instead.
	const state = stateSeqsBefore(index, Number.MAX_SAFE_INTEGER, true).filter((seq) => !inTail(seq));
	const candidates = deferChildren ? new Set(childCatalogCut(index).seqs) : undefined;
	const children = candidates ? state.filter((seq) => candidates.has(seq)) : [];
	const settings =
		leafSeq === index.leafSeq
			? {
					model: latestIndexSettingSeq(index, ranges, "setting:model_change") ?? null,
					thinkingLevel: latestIndexSettingSeq(index, ranges, "setting:thinking_level_change") ?? null,
				}
			: undefined;
	return {
		leafSeq,
		compaction,
		branch,
		state: children.length ? state.filter((seq) => !candidates!.has(seq)) : state,
		children,
		...(settings ? { settings } : {}),
	};
}

/** A task completion record: the intent or the acknowledgement of completion `completionId`, at seq `seq`. */
export interface SessionCompletionRecord {
	readonly seq: number;
	readonly kind: "intent" | "ack";
	readonly completionId: string;
}

/** The completion records of a session before seq `before`, on every branch, in seq order. */
export type ReadCompletionRecords = (before: number) => AsyncIterable<SessionCompletionRecord>;

/** The completion record `entry` is at `seq`, if it is one. */
export function completionRecordOf(entry: SessionEntry, seq: number): SessionCompletionRecord | undefined {
	const completionId = completionIdOf(entry);
	if (completionId === undefined || entry.type !== "custom") return undefined;
	if (entry.customType === TASK_COMPLETION_INTENT_TYPE) return { seq, kind: "intent", completionId };
	if (entry.customType === TASK_COMPLETION_ACK_TYPE) return { seq, kind: "ack", completionId };
	return undefined;
}

/**
 * The intent the acknowledgement at seq `ack` closed, from the pairs a version 11 index keeps in `acks`, in
 * acknowledgement order. The code of an earlier release that an in-place update caught still calls it with the index it
 * folded. This version's index keeps no pairs, so it finds none there: see {@link closedIntents}.
 */
export function intentForAcknowledgement(
	index: { readonly acks?: readonly (readonly [intentSeq: number, ackSeq: number])[] },
	ack: number,
): number | undefined {
	const acks = index.acks ?? [];
	let low = 0;
	let high = acks.length - 1;
	while (low <= high) {
		const mid = Math.floor((low + high) / 2);
		const [intentSeq, ackSeq] = acks[mid]!;
		if (ackSeq === ack) return intentSeq;
		if (ackSeq < ack) low = mid + 1;
		else high = mid - 1;
	}
	return undefined;
}

/**
 * The intent each acknowledgement of `acks` (its seq, to its completion) closed: the latest record of the same
 * completion before it, on any branch, when that record is an intent. Add the records in seq order.
 */
export function closedIntents(acks: ReadonlyMap<number, string>): {
	add(record: SessionCompletionRecord): void;
	readonly closed: ReadonlyMap<number, number>;
	readonly through: number;
} {
	const ids = new Set(acks.values());
	const open = new Map<string, number>();
	const closed = new Map<number, number>();
	let through = 0;
	for (const seq of acks.keys()) through = Math.max(through, seq);
	return {
		add({ seq, kind, completionId }) {
			if (!ids.has(completionId)) return;
			if (kind === "intent") {
				open.set(completionId, seq);
				return;
			}
			const intent = open.get(completionId);
			if (intent !== undefined && acks.get(seq) === completionId) closed.set(seq, intent);
			open.delete(completionId);
		},
		closed,
		through,
	};
}

/** The damaged legacy cards a resumed window holds after a compaction, and the acknowledgements it holds of them. */
interface EarlierCompletionCards {
	readonly wanted: Map<string, { entry: SessionEntry; target: LegacyCompletionTarget }[]>;
	/** Each held acknowledgement of a wanted completion: its seq, to the completion. */
	readonly acks: ReadonlyMap<number, string>;
	/** The active branch's ranges of seqs. */
	readonly ranges: readonly (readonly [number, number])[];
}

/**
 * A compaction can fall between intent and delivery. Keep just a display hint for the visible card, never bring an
 * acknowledged intent back into outbox recovery. Finds the cards and the acknowledgements the window holds of them;
 * yields every 1024 entries it visits.
 */
function* earlierCompletionCards(
	index: SessionResumeIndex,
	resume: SessionResume,
	isProxy?: CompletionProxyCheck,
): Generator<void, EarlierCompletionCards | undefined> {
	const { branch, state, compaction } = resume;
	const first = branch[0]?.seq ?? 1;
	if (!compaction || first <= 1) return undefined;
	const wanted = new Map<string, { entry: SessionEntry; target: LegacyCompletionTarget }[]>();
	let visited = 0;
	for (const { entry, seq } of branch) {
		if (++visited % 1024 === 0) yield;
		if (seq < compaction.retainedStartSeq || entry.type !== "custom_message") continue;
		const target = legacyCompletionTarget(entry, isProxy);
		if (target) {
			const group = wanted.get(target.id) ?? [];
			group.push({ entry, target });
			wanted.set(target.id, group);
		}
	}
	if (!wanted.size) return undefined;
	const ranges = branchRanges(index, index.leafSeq);
	const acks = new Map<number, string>();
	for (const rows of [branch, state])
		for (const { entry, seq } of rows) {
			if (++visited % 1024 === 0) yield;
			const record = completionRecordOf(entry, seq);
			if (record === undefined || !wanted.has(record.completionId)) continue;
			if (record.kind === "intent" && onBranch(ranges, seq)) wanted.delete(record.completionId);
			if (record.kind === "ack") acks.set(seq, record.completionId);
		}
	// Only a loaded acknowledgement identifies which earlier intent to read. Don't search other receipts.
	return wanted.size && acks.size ? { wanted, acks, ranges } : undefined;
}

/** Read, in batches, the earlier intents on the branch that the held acknowledgements of `cards` closed. */
function* earlierCompletionBatches(
	resume: SessionResume,
	cards: EarlierCompletionCards,
	closed: ReadonlyMap<number, number>,
	isProxy?: CompletionProxyCheck,
): Generator<number[], void, readonly SessionStoredEntry[]> {
	const first = resume.branch[0]?.seq ?? 1;
	const { wanted, acks, ranges } = cards;
	let batch: number[] = [];
	let remaining = acks.size;
	for (const [ack, id] of acks) {
		const intent = wanted.has(id) ? closed.get(ack) : undefined;
		if (intent !== undefined && intent < first && onBranch(ranges, intent)) batch.push(intent);
		remaining--;
		if (batch.length < 16 && remaining % 1024 !== 0) continue;
		if (!batch.length && !remaining) return;
		for (const { entry } of yield batch) {
			if (entry.type !== "custom" || entry.customType !== TASK_COMPLETION_INTENT_TYPE) continue;
			const id = completionIdOf(entry);
			if (id === undefined) continue;
			for (const card of wanted.get(id) ?? [])
				rememberEarlierCompletion(resume.recovery, card.entry, card.target, entry.data, isProxy);
			wanted.delete(id);
		}
		if (!wanted.size) return;
		batch = [];
	}
}

/** How many entries a store without {@link ReadCompletionRecords} reads at once to find completion records. */
const COMPLETION_RECORD_BATCH = 256;

/**
 * Resolve old display evidence in the same store revision as the branch, without reading any intervening messages,
 * unless the window holds a damaged legacy card after a compaction and an acknowledgement of it: then the session's
 * completion records say which earlier intent each such acknowledgement closed. `records` finds them; without it they
 * are read with `read`, a batch of entries at a time. False, as from `read`, when the store changed meanwhile.
 */
export async function readEarlierCompletionIntents(
	index: SessionResumeIndex,
	resume: SessionResume,
	read: (seqs: number[]) => Promise<readonly SessionStoredEntry[] | undefined>,
	records?: ReadCompletionRecords,
): Promise<boolean> {
	const finding = earlierCompletionCards(index, resume);
	let found = finding.next();
	while (!found.done) {
		await yieldTurn();
		found = finding.next();
	}
	const cards = found.value;
	if (cards === undefined) return true;
	const closing = closedIntents(cards.acks);
	try {
		if (records) {
			let visited = 0;
			for await (const record of records(closing.through + 1)) {
				closing.add(record);
				if (++visited % 1024 === 0) await yieldTurn();
			}
		} else {
			for (let from = 1; from <= closing.through; from += COMPLETION_RECORD_BATCH) {
				const count = Math.min(COMPLETION_RECORD_BATCH, closing.through - from + 1);
				const rows = await read(Array.from({ length: count }, (_, i) => from + i));
				if (!rows) return false;
				for (const { entry, seq } of rows) {
					const record = completionRecordOf(entry, seq);
					if (record) closing.add(record);
				}
				await yieldTurn();
			}
		}
	} catch {
		// A damaged or unreadable old receipt must not make an otherwise readable conversation fail to open.
		return true;
	}
	const batches = earlierCompletionBatches(resume, cards, closing.closed);
	let batch = batches.next();
	while (!batch.done) {
		// A damaged or unreadable old receipt must not make an otherwise readable conversation fail to open.
		const rows = batch.value.length ? await read(batch.value).catch(() => []) : [];
		if (!rows) return false;
		await yieldTurn();
		batch = batches.next(rows);
	}
	return true;
}

export function sessionResumeFrom(
	index: SessionResumeIndex,
	header: SessionRecordHeader,
	branch: readonly SessionStoredEntry[],
	state: readonly SessionStoredEntry[],
	leafId: string | null,
	deferred: readonly number[] = [],
): SessionResume {
	const ranges = branchRanges(index, index.leafSeq);
	const plan = sessionResumePlan(index);
	const boundary =
		plan.compaction === undefined ? undefined : branch.find((held) => held.seq === plan.compaction!.seq)?.entry;
	const returned = [...state, ...branch].sort((a, b) => a.seq - b.seq);
	const retainedSetting = (
		entryType: "model_change" | "thinking_level_change",
		expectedSeq: number | null | undefined,
	): SessionResumeRetainedSetting => {
		if (expectedSeq === undefined) return { status: "not-held" };
		if (expectedSeq === null) {
			return returned.some((held) => held.entry.type === entryType && onBranch(ranges, held.seq))
				? { status: "not-held" }
				: { status: "none" };
		}
		const match = returned.find((held) => held.seq === expectedSeq);
		if (
			!match ||
			match.entry.type !== entryType ||
			!onBranch(ranges, expectedSeq) ||
			returned.some((held) => held.seq > expectedSeq && held.entry.type === entryType && onBranch(ranges, held.seq))
		) {
			return { status: "not-held" };
		}
		return { status: "held", seq: expectedSeq };
	};
	return {
		header,
		lastSeq: index.seq,
		lastEntryId: index.lastId,
		epoch: index.epoch,
		leafId,
		...(resumeHasDamagedHistoryLinks(index) ? { damagedHistoryLinks: true } : {}),
		...(boundary?.type === "compaction" && plan.compaction && leafId
			? { compaction: { ...plan.compaction, entry: boundary, leafId, lastSeq: index.seq } }
			: {}),
		branch,
		state: state.map((held) => ({ ...held, onBranch: onBranch(ranges, held.seq) })),
		...(deferred.length
			? {
					deferredChildren: {
						positions: deferred.map((seq) => ({ seq, onBranch: onBranch(ranges, seq) })),
						aliases: index.childAliases,
					},
				}
			: {}),
		retainedSettings: {
			model: retainedSetting("model_change", plan.settings?.model),
			thinkingLevel: retainedSetting("thinking_level_change", plan.settings?.thinkingLevel),
		},
		omitted: omittedTotals(
			index,
			branch[0]?.seq ?? index.seq + 1,
			returned.map((held) => held.entry),
			returned.some((held) => held.seq === index.latestAssistantSeq),
		),
		recovery: {
			workflowStarts: index.workflowStarts,
			admissionDigests: index.admissions,
			intercomDeliveredIds: index.delivered,
			deliveryOpIds: index.deliveryOps,
			...recoveryWitnessesOf(
				returned.map((held) => held.entry),
				settledKey(index),
			),
			...acknowledgedIntentsOf(index, returned),
		},
	};
}

/**
 * Of the task completion intents `held` holds, in seq order, the entry IDs of those whose completion is not pending
 * and whose acknowledgement `held` leaves out: the session acknowledged the completion, or saved its intent again, in
 * entries outside the window, on this branch or another (#7133). A whole read finds each of them settled.
 */
function acknowledgedIntentsOf(
	index: Pick<SessionResumeIndex, "intents">,
	held: readonly SessionStoredEntry[],
): Pick<SessionRecoveryState, "acknowledgedIntentIds"> {
	const pending = new Map(index.intents);
	const unclosed = new Map<string, string[]>();
	const pendingIds = new Set<string>();
	for (const { entry, seq } of held) {
		const record = completionRecordOf(entry, seq);
		if (record === undefined) continue;
		if (record.kind === "ack") {
			unclosed.delete(record.completionId);
			continue;
		}
		if (pending.get(record.completionId) === seq) pendingIds.add(entry.id);
		else unclosed.set(record.completionId, [...(unclosed.get(record.completionId) ?? []), entry.id]);
	}
	const acknowledgedIntentIds: string[] = [];
	for (const [completionId, ids] of unclosed)
		if (!pending.has(completionId)) for (const id of ids) if (!pendingIds.has(id)) acknowledgedIntentIds.push(id);
	return acknowledgedIntentIds.length > 0 ? { acknowledgedIntentIds } : {};
}

/** Whether the active branch settled `key`, read from the index once something asks. */
function settledKey(index: Pick<SessionResumeIndex, "settled">): (key: string) => boolean {
	let settled: ReadonlySet<string> | undefined;
	return (key) => {
		settled ??= new Set(index.settled);
		return settled.has(key);
	};
}

/** Whether any of `states` reports that the active branch settled `key`, as {@link recoveryWitnessesOf} reads keys. */
export function witnessedIn(...states: readonly SessionRecoveryState[]): (key: string) => boolean {
	const keys = new Set<string>();
	for (const state of states) {
		for (const id of state.reconciledCardIds ?? []) keys.add(`protected:${id}`);
		for (const id of state.intercomTakenIds ?? []) keys.add(`inbox:${id}`);
		for (const id of state.answeredInboundIds ?? []) keys.add(`inbound:${id}`);
	}
	return (key) => keys.has(key);
}

/**
 * Of the entries a resumed window holds, those the active branch already took in entries the window leaves out
 * (#6168): the window keeps an Intercom reply, an unanswered ask or their cards for other reasons without the entries
 * that took them. Only entries the window holds are named, so what is reported stays as small as the window.
 */
export function recoveryWitnessesOf(
	entries: Iterable<SessionEntry>,
	settled: (key: string) => boolean,
): Pick<SessionRecoveryState, "reconciledCardIds" | "intercomTakenIds" | "answeredInboundIds"> {
	const reconciledCardIds: string[] = [];
	const intercomTakenIds: string[] = [];
	const answeredInboundIds: string[] = [];
	for (const entry of entries) {
		if (entry.type === "custom_message") {
			if (entry.protectedReconciliation && settled(`protected:${entry.id}`)) reconciledCardIds.push(entry.id);
			if (entry.customType !== "intercom_message") continue;
			const message = record(record(entry.details).message);
			if (message.expectsReply === true && typeof message.id === "string" && settled(`inbound:${message.id}`))
				answeredInboundIds.push(message.id);
		} else if (entry.type === "custom" && entry.customType === "intercom_inbox") {
			const id = record(record(entry.data).message).id;
			if (typeof id === "string" && settled(`inbox:${id}`)) intercomTakenIds.push(id);
		}
	}
	return {
		...(reconciledCardIds.length > 0 ? { reconciledCardIds } : {}),
		...(intercomTakenIds.length > 0 ? { intercomTakenIds } : {}),
		...(answeredInboundIds.length > 0 ? { answeredInboundIds } : {}),
	};
}

export function sessionResumeOf(
	header: SessionRecordHeader,
	entries: readonly SessionEntry[],
	leafId?: string,
	index?: SessionResumeIndex,
	isProxy?: CompletionProxyCheck,
	dbSeqOf?: (entry: SessionEntry) => number | undefined,
): SessionResume {
	const resolvedIndex = index ?? foldSessionResume(undefined, entries, undefined, undefined, undefined, dbSeqOf);
	const leafSeq = leafId === undefined ? resolvedIndex.leafSeq : entries.findLastIndex((e) => e.id === leafId) + 1;
	const ranges = branchRanges(resolvedIndex, leafSeq);
	const selected =
		leafSeq === resolvedIndex.leafSeq
			? resolvedIndex
			: {
					...foldSessionResume(
						undefined,
						entries,
						() => undefined,
						(seq) => onBranch(ranges, seq),
						undefined,
						dbSeqOf,
					),
					leafSeq,
					epoch: resolvedIndex.epoch,
				};
	const plan = sessionResumePlan(selected);
	const branch = plan.branch.flatMap(([a, b]) => entries.slice(a - 1, b).map((entry, i) => ({ seq: a + i, entry })));
	const state = plan.state.map((seq) => ({ seq, entry: entries[seq - 1]! }));
	const resume = sessionResumeFrom(selected, header, branch, state, leafSeq > 0 ? entries[leafSeq - 1]!.id : null);
	if (resume.compaction) {
		const finding = earlierCompletionCards(selected, resume, isProxy);
		let found = finding.next();
		while (!found.done) found = finding.next();
		const cards = found.value;
		if (cards) {
			const closing = closedIntents(cards.acks);
			for (let seq = 1; seq <= closing.through; seq++) {
				const record = completionRecordOf(entries[seq - 1]!, seq);
				if (record) closing.add(record);
			}
			const batches = earlierCompletionBatches(resume, cards, closing.closed, isProxy);
			for (let batch = batches.next(); !batch.done; )
				batch = batches.next(batch.value.map((seq) => ({ seq, entry: entries[seq - 1]! })));
		}
	}
	return resume;
}

export function resumeIndexNeedsRefold(previous: SessionResumeIndex, entries: readonly SessionEntry[]): boolean {
	return entries.some((entry, i) => entry.parentId !== (i === 0 ? previous.lastId : entries[i - 1]!.id));
}
export function refoldSessionResume(
	previous: SessionResumeIndex,
	entries: readonly SessionEntry[],
): SessionResumeIndex {
	return { ...foldSessionResume(undefined, entries), epoch: previous.epoch };
}
