import type { AgentTaskHost, ExtensionAPI, ExtensionContext, SessionEntry, TaskId } from "@bastani/atomic";
import type { PeerResumeOutcome, PeerResumeRequest } from "../../../../intercom/session-recovery.js";
import {
	isSubagentChildSession,
	type ResumeInFlight,
	type SubagentRunControlAction,
	type SubagentRunControlChild,
	type SubagentRunControlDetails,
	type SubagentToolResult,
} from "../../shared/types.js";
import { resolveResumedSubagentDepth } from "../../shared/types-depth.js";
import { subagentChildIdOfPath } from "../inprocess/control-registry.js";
import { inheritedIntercomGroup } from "../shared/intercom-group.js";
import { subagentStartStatus } from "../shared/start-progress.js";
import { attemptKeptHere, type SubagentAttemptReason } from "./attempt-notice.js";
import { awaitAutomaticRecoveryGuard, beginSubagentRecoveryLifecycle } from "./crash-loop-guard.js";
import { messageForSession } from "./model-wait-yield.js";
import {
	isLiveOwnerlessChild,
	isQueuedOwnerlessChild,
	liveOwnerlessAdmissions,
	stopOwnerlessChild,
} from "./ownerless-children.js";
import { ReleasedChildError } from "./released-child-errors.js";
import { releasedChildReservation, reserveReleasedChildren } from "./released-child-reservations.js";
import {
	type AdmittedSubagentChild,
	admittedSubagentChild,
	awaitResumeCheck,
	beginReleasedChildStop,
	isReleasedChildStopPending,
	isReleasedChildWakeActive,
	latestSubagentAdmissions,
	ReleasedChildResumeInterruptedError,
	ReleasedChildResumeRunningError,
	releasedChildWakeDecided,
	resumeReleasedChild,
} from "./released-child-resume.js";
import { SUBAGENT_OWNER_GENERATION, subagentWakeKey } from "./released-children.js";
import {
	childWorktreeFinishing,
	currentChildWorktreeNote,
	finishingWorktreeStatus,
	observeChildWorktreeAtReply,
	parkRunWorktree,
	pendingChildWorktreeRelease,
	unparkRunWorktree,
	WORKTREE_REPLY_WAIT_MS,
	worktreePublicationRevision,
} from "./run-worktrees.js";
import {
	holdSubagentChildRecord,
	indexSubagentChildOwner,
	observedSubagentRunIds,
	readableSubagentChildRecordOf,
	type SubagentChildRecordHold,
	type SubagentChildStanding,
	subagentChildIndexEntry,
	wouldCycleChildOwnership,
} from "./subagent-child-card-state.js";
import { childHoldKey, holdChildTargets, parkPausedChildHold, releasePausedChildHold } from "./subagent-child-hold.js";
import { liveChildOwner, pendingChildTransfers, subagentChildOwnerOperations } from "./subagent-child-owner.js";
import {
	currentWakeFailure,
	findSubagentChildRecord,
	foldSubagentChildRecord,
	isSubagentChildRecord,
	readSubagentChildRecords,
	recordSubagentChildStatus,
	recordSubagentChildStop,
	requestSubagentChildStop,
	SUBAGENT_CHILD_GONE_STATUS,
	SUBAGENT_CHILD_RELEASED_STATUS,
	type SubagentChildOwner,
	type SubagentChildRecord,
	type SubagentChildStopStatus,
	saveChildTransfer,
	subagentChildId,
	subagentChildOwner,
	subagentChildRecordsAppended,
	takeChildRecordFailure,
	takeSubagentChildStop,
} from "./subagent-child-records.js";
import {
	restoreSubagentChild,
	type SubagentChildRestoreDeps,
	type SubagentChildRestoreOutcome,
	subagentChildRestoring,
} from "./subagent-child-restore.js";
import { isFinishingWorktreeTask, isQueuedSubagentChild, stopQueuedSubagentChild } from "./task-execution.js";

/** The prompt a resumed child runs when `resume` carries no message. */
export const SUBAGENT_RUN_CONTROL_CONTINUATION_PROMPT =
	"Continue where you left off. If a pause interrupted a command or step you were running, redo or continue that step as needed. If you believe you are finished with your original task (or a redefined task if the user told you), stop.";

/** Settled children that can never be resumed: cancelled for good or reported gone (#3760). */
const NON_RESUMABLE_STATUSES: ReadonlyMap<string, string> = new Map([
	["transferred", "a different chat now owns it"],
	["killed", "it was cancelled for good (an owner or batch cancellation, or the removed kill action)"],
	[SUBAGENT_CHILD_GONE_STATUS, "it did not survive a restart and was reported gone"],
]);

/** Children stopped part-way through a turn: resume continues that turn, after any steer message. */
const INTERRUPTED_STATUSES: ReadonlySet<string> = new Set(["paused", "quit", "interrupted"]);

export interface SubagentRunControlRequest {
	readonly action: SubagentRunControlAction;
	readonly id?: string;
	readonly message?: string;
	readonly all?: boolean;
	/**
	 * Why a resumed child runs again, when no one who reads this call's result asked for it (a resume from the child's
	 * chat, startup recovery, a message to an ended child): its owner is then told the task it runs as. Never set from
	 * the tool's parameters: the model reads the new task in the result.
	 */
	readonly reason?: SubagentAttemptReason;
}

function controlResult(
	text: string,
	runControl: SubagentRunControlDetails | undefined,
	isError = false,
): SubagentToolResult {
	return {
		content: [{ type: "text", text }],
		...(isError ? { isError: true } : {}),
		details: { mode: "management", results: [], ...(runControl ? { runControl } : {}) },
	};
}

function errorResult(action: SubagentRunControlAction, text: string): SubagentToolResult {
	return controlResult(text, { action, children: [] }, true);
}

type ChildLabel = Pick<SubagentChildRecord, "agent" | "childId" | "intercomTarget">;

function label(record: ChildLabel): string {
	return `${record.agent} (${record.childId}${record.intercomTarget ? `, ${record.intercomTarget}` : ""})`;
}

function childDetails(
	record: SubagentChildStanding,
	state: SubagentRunControlChild["state"],
	taskId = record.taskId,
): SubagentRunControlChild {
	return {
		childId: record.childId,
		runId: record.runId,
		index: record.index,
		agent: record.agent,
		state,
		...(taskId ? { taskId } : {}),
		...(record.intercomTarget ? { intercomTarget: record.intercomTarget } : {}),
		...(record.intercomTarget && record.intercomGroup ? { intercomGroup: record.intercomGroup } : {}),
		...(record.childSessionId ? { childSessionId: record.childSessionId } : {}),
		...(record.childSessionFile ? { childSessionFile: record.childSessionFile } : {}),
	};
}

/**
 * A child of this session whose records left its context window, as the session's catalog names it: where it stands,
 * without its task, held messages or results. Such a child settled and holds nothing for a later run; an action on it
 * reads its full record first (see {@link holdFullRecordOf}).
 */
interface ArchivedChild extends SubagentChildStanding {
	readonly managedWorktree?: boolean;
	readonly owner: SubagentChildOwner;
	readonly archivedEntryId: string;
	/** Every task id it ran as. */
	readonly taskIds: readonly string[];
	/** Newer records of it the window still holds, which do not name everything its record has (#4395). */
	readonly overlay?: SubagentChildRecord;
}

/** A child this session launched: its full record, or where it stands when its records left the session's window. */
type OwnedChild = SubagentChildRecord | ArchivedChild;

function hasManagedWorktree(child: OwnedChild) {
	return isArchivedChild(child)
		? child.overlay?.worktree
			? !child.overlay.worktree.named
			: child.managedWorktree === true
		: !!child.worktree && !child.worktree.named;
}
function isArchivedChild(child: OwnedChild): child is ArchivedChild {
	return Object.hasOwn(child, "archivedEntryId");
}

/** The session state `ownedRecords` read its records from; any append, branch change or history load replaces it. */
interface OwnedRecordsRead {
	readonly sessionId: string;
	readonly owner: string;
	readonly lastSeq: number;
	readonly leafId: string | null;
	readonly fullHistory: boolean;
	readonly publicationRevision: number;
	/** The session manager's change version, where it has one: it grows with every change, saved or kept in memory. */
	readonly changeVersion: number | undefined;
	/** The header object of the history read: appends keep it, and a history that replaces this one brings its own. */
	readonly header: unknown;
	readonly records: ReadonlyMap<string, OwnedChild>;
	/** `records` as the fold of the session's entries alone, when no archived child joined them. */
	readonly folded?: ReadonlyMap<string, SubagentChildRecord>;
}

const ownedRecordReads = new WeakMap<object, OwnedRecordsRead>();

/**
 * The session manager's count of changes to its tree, kept under this global symbol and not part of the SDK. It grows
 * with changes the saved sequence number misses, such as what a session deleted from its store appends in memory. A
 * manager without it (one an in-place update left running) is read by the rest of the key alone.
 */
const sessionChangeVersion = Symbol.for("@bastani/atomic/session-manager/change-version@1");

function changeVersionOf(manager: ExtensionContext["sessionManager"]): number | undefined {
	const read = (manager as unknown as Record<symbol, unknown>)[sessionChangeVersion];
	return typeof read === "function" ? (read as () => number).call(manager) : undefined;
}

/**
 * The children this session launched, read once per session state. A subagent's chat asks on every frame whether its
 * child is stopped or read-only, and folding a long session's every entry for each frame cost a stage of work per
 * paint.
 */
function ownedRecords(ctx: ExtensionContext): ReadonlyMap<string, OwnedChild> {
	const manager = ctx.sessionManager;
	const owner = subagentChildOwner(ctx).sessionId;
	if (
		typeof manager.getLastSeq !== "function" ||
		typeof manager.getLeafId !== "function" ||
		typeof manager.hasFullHistory !== "function"
	)
		return ownedChildren(manager, owner);
	const state = {
		sessionId: manager.getSessionId(),
		owner,
		lastSeq: manager.getLastSeq(),
		leafId: manager.getLeafId(),
		fullHistory: manager.hasFullHistory(),
		publicationRevision: worktreePublicationRevision(),
		changeVersion: changeVersionOf(manager),
		header: typeof manager.getHeader === "function" ? manager.getHeader() : undefined,
	};
	const read = ownedRecordReads.get(manager);
	if (
		read !== undefined &&
		read.changeVersion === state.changeVersion &&
		read.header === state.header &&
		read.sessionId === state.sessionId &&
		read.owner === state.owner &&
		read.lastSeq === state.lastSeq &&
		read.leafId === state.leafId &&
		read.fullHistory === state.fullHistory &&
		read.publicationRevision === state.publicationRevision
	)
		return read.records;
	const appended =
		read?.folded !== undefined &&
		read.header === state.header &&
		read.sessionId === state.sessionId &&
		read.owner === state.owner &&
		read.fullHistory &&
		state.fullHistory &&
		read.publicationRevision === state.publicationRevision &&
		!hasArchivedChildren(manager, owner)
			? entriesAppendedSince(manager, read.lastSeq, state.lastSeq, state.leafId)
			: undefined;
	if (read?.folded !== undefined && appended !== undefined) {
		const folded = new Map(read.folded);
		for (const entry of appended) foldSubagentChildRecord(folded, entry, owner);
		// Without archived children, earlier tasks' children come from the entries alone, so they carry over too.
		const earlier = ownedRecordIndexes.get(read.records)?.earlierChildren;
		if (earlier !== undefined) {
			const earlierChildren = new Map(earlier);
			for (const entry of appended) nameEarlierTask(earlierChildren, entry, owner);
			ownedRecordIndex(folded).earlierChildren = earlierChildren;
		}
		ownedRecordReads.set(manager, { ...state, records: folded, folded });
		return folded;
	}
	const records = ownedChildren(manager, owner);
	const folded = hasArchivedChildren(manager, owner)
		? undefined
		: (records as ReadonlyMap<string, SubagentChildRecord>);
	ownedRecordReads.set(manager, { ...state, records, ...(folded === undefined ? {} : { folded }) });
	return records;
}

function hasArchivedChildren(manager: ExtensionContext["sessionManager"], owner: string): boolean {
	return (
		typeof manager.getArchivedChildCatalog === "function" &&
		manager.getArchivedChildCatalog().some((child) => child.ownerSessionId === owner)
	);
}

/**
 * The entries a whole-history session appended after `fromSeq` through `toSeq`, oldest first: found from the leaf back,
 * and only when they are exactly the entries numbered in between, so none was appended off the leaf's branch. A leaf
 * that moved while the watermark did not (a move, or entries a deleted session keeps only in memory) gives none: the
 * caller folds every entry. The caller has checked that the history is the one the last read saw. A session with
 * hundreds of subagents appends all the time, and folding its every entry again for each append grew with the session.
 */
function entriesAppendedSince(
	manager: ExtensionContext["sessionManager"],
	fromSeq: number,
	toSeq: number,
	leafId: string | null,
): SessionEntry[] | undefined {
	if (toSeq <= fromSeq || typeof manager.getEntry !== "function" || typeof manager.getEntrySeq !== "function")
		return undefined;
	const appended: SessionEntry[] = [];
	for (let id = leafId; id !== null && appended.length < toSeq - fromSeq; ) {
		const entry = manager.getEntry(id);
		const seq = entry === undefined ? undefined : manager.getEntrySeq(id);
		if (entry === undefined || seq === undefined || seq <= fromSeq || seq > toSeq) break;
		appended.push(entry);
		id = entry.parentId;
	}
	if (appended.length !== toSeq - fromSeq) return undefined;
	return appended.reverse();
}

/** The children `owner` launched, as its entries and its catalog of children whose records left its window name them. */
function ownedChildren(manager: ExtensionContext["sessionManager"], owner: string): ReadonlyMap<string, OwnedChild> {
	const resident = readSubagentChildRecords(manager.getEntries(), owner);
	const catalog =
		typeof manager.getArchivedChildCatalog === "function"
			? manager.getArchivedChildCatalog().filter((child) => child.ownerSessionId === owner)
			: [];
	if (catalog.length === 0) return resident;
	const archived = new Map<string, readonly [number, OwnedChild]>();
	for (const child of catalog) {
		const overlay = resident.get(child.childId);
		if (overlay && child.coveredBy && manager.getEntry(child.coveredBy)) {
			archived.set(child.childId, [child.firstSeq, overlay]);
			continue;
		}
		const { entryId, firstSeq, ownerSessionId, taskIds, releasedTaskIds: _released, ...standing } = child;
		archived.set(child.childId, [
			firstSeq,
			{
				...standing,
				...(overlay === undefined ? {} : standingOfRecord(overlay)),
				owner: { kind: "session", sessionId: ownerSessionId },
				archivedEntryId: entryId,
				taskIds,
				...(overlay === undefined ? {} : { overlay }),
			},
		]);
	}
	// In launch order, as a fold of the session's every record lists them: by where each child's first record is.
	const firstSeqs = new Map<string, number | undefined>();
	if (typeof manager.getEntrySeq === "function")
		for (const entry of manager.getEntries()) {
			if (!isSubagentChildRecord(entry)) continue;
			const childId = (entry.data as SubagentChildRecord).childId;
			if (!firstSeqs.has(childId)) firstSeqs.set(childId, manager.getEntrySeq(entry.id));
		}
	const ordered: (readonly [number, OwnedChild])[] = [...archived.values()];
	let positioned = typeof manager.getEntrySeq === "function";
	for (const record of resident.values()) {
		if (archived.has(record.childId)) continue;
		const seq = firstSeqs.get(record.childId);
		if (seq === undefined) positioned = false;
		ordered.push([seq ?? Number.POSITIVE_INFINITY, record]);
	}
	// A session interface that does not say where its entries are lists its own records first, as it always did.
	if (positioned) ordered.sort((left, right) => left[0] - right[0]);
	else ordered.sort((left, right) => Number(isArchivedChild(left[1])) - Number(isArchivedChild(right[1])));
	return new Map(ordered.map(([, child]) => [child.childId, child]));
}

function standingOfRecord(record: SubagentChildRecord): Partial<SubagentChildStanding> {
	const keys = [
		"runId",
		"index",
		"agent",
		"cwd",
		"state",
		"terminalStatus",
		"taskId",
		"childSessionId",
		"childSessionFile",
		"intercomTarget",
		"intercomGroup",
		"releasedIntercomId",
		"elapsedMs",
		"elapsedSpan",
	] as const;
	return Object.fromEntries(keys.filter((key) => Object.hasOwn(record, key)).map((key) => [key, record[key]]));
}

/** A record no index entry keeps for the action that read it: there is nothing to let go. */
function notHeld(record: SubagentChildRecord): SubagentChildRecordHold {
	return { record, release: () => {} };
}

/**
 * The full record of a child whose records left the session's window, which an action on it reads first: through the
 * child index, which holds it until the action lets it go or the child is recorded again, or else from the session,
 * merged with any newer records the window holds.
 */
async function holdFullRecordOf(ctx: ExtensionContext, child: ArchivedChild): Promise<SubagentChildRecordHold> {
	const held = await holdSubagentChildRecord(child.owner.sessionId, child.childId).catch(() => undefined);
	if (held !== undefined) return held;
	const saved = await ctx.sessionManager.readArchivedChildRecord?.(child.archivedEntryId);
	const data = saved !== undefined && isSubagentChildRecord(saved) ? saved.data : undefined;
	if (data === undefined || data.childId !== child.childId)
		throw new ReleasedChildError("child-record-unreadable", {
			childId: child.childId,
			ownerSessionId: child.owner.sessionId,
			entryId: child.archivedEntryId,
		});
	return notHeld(child.overlay === undefined ? data : { ...data, ...child.overlay });
}

/**
 * The child an earlier record of this session gave each task: a resumed child runs as a new task, and its record keeps
 * only the latest task id, while the earlier task's chat still continues it. Every task's child is found in one pass,
 * the first of the archived catalog, the archived records and the session's entries to name it: finished subagents ask
 * about their tasks on every change to the task list, and a pass over the session's entries per task grew with both.
 */
function childrenOfEarlierTasks(
	ctx: ExtensionContext,
	records: ReadonlyMap<string, OwnedChild>,
): ReadonlyMap<string, string> {
	const owner = subagentChildOwner(ctx).sessionId;
	const children = new Map<string, string>();
	const name = (taskId: string | undefined, childId: string) => {
		if (taskId !== undefined && !children.has(taskId)) children.set(taskId, childId);
	};
	for (const child of ctx.sessionManager.getArchivedChildCatalog?.() ?? [])
		if (child.ownerSessionId === owner) for (const taskId of child.taskIds) name(taskId, child.childId);
	for (const child of records.values())
		if (isArchivedChild(child)) for (const taskId of child.taskIds) name(taskId, child.childId);
	for (const entry of ctx.sessionManager.getEntries()) nameEarlierTask(children, entry, owner);
	return children;
}

/**
 * Every child earlier records of this session gave task `taskId`, in the order {@link childrenOfEarlierTasks} reads
 * them, so its first is the child that map names: run control asks once per call and must see them all, as task
 * numbers restart in each process and children of one session can have run as the same task id.
 */
function* childIdsOfEarlierTask(ctx: ExtensionContext, taskId: string): Generator<string> {
	const owner = subagentChildOwner(ctx).sessionId;
	for (const child of ctx.sessionManager.getArchivedChildCatalog?.() ?? [])
		if (child.ownerSessionId === owner && child.taskIds.includes(taskId)) yield child.childId;
	for (const child of ownedRecords(ctx).values())
		if (isArchivedChild(child) && child.taskIds.includes(taskId)) yield child.childId;
	for (const entry of ctx.sessionManager.getEntries()) {
		if (!isSubagentChildRecord(entry)) continue;
		const data = entry.data as SubagentChildRecord;
		if (data.owner?.sessionId === owner && data.taskId === taskId) yield data.childId;
	}
}

/** Names the child an entry's record of `owner` gives its task, unless an earlier record already named one. */
function nameEarlierTask(children: Map<string, string>, entry: SessionEntry, owner: string): void {
	if (!isSubagentChildRecord(entry)) return;
	const data = entry.data as SubagentChildRecord;
	if (data.owner?.sessionId !== owner || data.taskId === undefined || children.has(data.taskId)) return;
	children.set(data.taskId, data.childId);
}

/** The records of one `ownedRecords` read by task and by child, and, once a question needs them, earlier tasks' children. */
interface OwnedRecordIndex {
	readonly byTask: ReadonlyMap<string, OwnedChild>;
	readonly byChild: ReadonlyMap<string, OwnedChild>;
	earlierChildren?: ReadonlyMap<string, string>;
}

const ownedRecordIndexes = new WeakMap<ReadonlyMap<string, OwnedChild>, OwnedRecordIndex>();

/**
 * Indexes one read of the records: the chat of each of a hundred children asks for its own on every status update, and
 * a search of all records, or of every entry for an earlier task, per question grew with the number of children. A new
 * read, after any change to the session, gets a new index.
 */
function ownedRecordIndex(records: ReadonlyMap<string, OwnedChild>): OwnedRecordIndex {
	const known = ownedRecordIndexes.get(records);
	if (known !== undefined) return known;
	const byTask = new Map<string, OwnedChild>();
	const byChild = new Map<string, OwnedChild>();
	for (const record of records.values()) {
		if (record.taskId !== undefined && !byTask.has(record.taskId)) byTask.set(record.taskId, record);
		if (!byChild.has(record.childId)) byChild.set(record.childId, record);
	}
	const index: OwnedRecordIndex = { byTask, byChild };
	ownedRecordIndexes.set(records, index);
	return index;
}

/**
 * The child this session launched as task `taskId`, or resumed from it, and why it cannot be resumed, if it cannot:
 * its chat uses this to send a message that resumes it, or to turn read-only.
 */
export function subagentChildOfTask(
	ctx: ExtensionContext,
	taskId: string,
): { readonly childId: string; readonly readOnlyReason?: string } | undefined {
	const owned = ownedRecords(ctx);
	const index = ownedRecordIndex(owned);
	const current = index.byTask.get(taskId);
	let earlier: string | undefined;
	if (current === undefined) {
		index.earlierChildren ??= childrenOfEarlierTasks(ctx, owned);
		earlier = index.earlierChildren.get(taskId);
	}
	const record = current ?? (earlier === undefined ? undefined : index.byChild.get(earlier));
	if (record === undefined) return undefined;
	const terminal = record.state === "terminal" ? NON_RESUMABLE_STATUSES.get(record.terminalStatus ?? "") : undefined;
	return terminal === undefined
		? { childId: record.childId }
		: { childId: record.childId, readOnlyReason: `${label(record)} cannot take messages: ${terminal}.` };
}

/** A script can rediscover its session's children even after their original host tasks are gone. */
export async function subagentScriptChildren(ctx: ExtensionContext, id?: string) {
	const found = await subagentStatusChildren(ctx, id);
	if ("reason" in found) throw new Error(found.reason);
	return found;
}

/**
 * Where each child of this session stands, as `status` reports it: every child, or the one `id` names. A task id a
 * child runs as now names that child; one that only saved records name, and more than one child of them, names none.
 * When `id` names none, the reason, and whether it names several children rather than none.
 */
export async function subagentStatusChildren(ctx: ExtensionContext, id?: string) {
	const owner = subagentChildOwner(ctx).sessionId;
	await subagentChildRecordsAppended(owner);
	const records = ownedRecords(ctx);
	const live = liveResumeAdmissions(ctx, owner);
	const all = new Map<string, OwnedChild | AdmittedSubagentChild>([...records, ...live]);
	const ranAs = id === undefined ? [] : savedChildrenOfTask(records, live, id.trim());
	if (ranAs.length > 1) return { reason: ranAsManyChildren(id?.trim() ?? "", ranAs), ambiguous: true };
	const found = id === undefined ? undefined : resolveRecord(all, id, live);
	if (id !== undefined && typeof found !== "object")
		return typeof found === "string"
			? { reason: found, ambiguous: true }
			: { reason: `No child found in this session for '${id}'.`, ambiguous: false };
	const children = typeof found === "object" ? [found] : [...all.values()];
	return children.map((record) => {
		const saved = records.get(record.childId);
		const tree = saved && hasManagedWorktree(saved) && saved.taskId === record.taskId ? saved : undefined;
		let state: string;
		if (tree && finishingWorktreeStatus(tree)) state = "finishing";
		// A child that has not started its first turn is starting, never merely running. A child run without a task host
		// reports no start steps: it is starting while it waits for its slot, then running.
		else if ("ownerSessionId" in record)
			state =
				isQueuedSubagentChild(record.taskId) ||
				isQueuedOwnerlessChild(record.taskId) ||
				subagentStartStatus(record.taskId) !== undefined
					? "starting"
					: "running";
		else if (record.state === "running")
			state = subagentChildRestoring(owner, record.childId) ? "starting" : "awaiting-resume";
		else if (stoppedAs(record) || record.terminalStatus === "interrupted") state = "awaiting-resume";
		else if (isReleased(record)) state = "released";
		else if (record.terminalStatus === SUBAGENT_CHILD_GONE_STATUS) state = "gone";
		else if (record.terminalStatus === "transferred") state = "transferred";
		else if (record.terminalStatus === "ok") state = "completed";
		else if (record.terminalStatus === "error") state = "failed";
		else state = "cancelled";
		const worktreeNote =
			tree && (state === "finishing" || tree.state === "terminal")
				? currentChildWorktreeNote(tree.runId, tree.index)
				: undefined;
		const resumable =
			state !== "running" &&
			state !== "starting" &&
			state !== "finishing" &&
			"state" in record &&
			!NON_RESUMABLE_STATUSES.has(record.terminalStatus ?? "");
		return {
			childId: record.childId,
			agent: record.agent,
			state,
			resumable,
			...(worktreeNote ? { worktreeNote } : {}),
			...(record.taskId ? { taskId: record.taskId } : {}),
			...(record.intercomTarget ? { intercomTarget: record.intercomTarget } : {}),
			...(record.intercomTarget && saved?.intercomGroup ? { intercomGroup: saved.intercomGroup } : {}),
			...(resumable ? { resumeCall: { action: "resume", id: record.childId } } : {}),
		};
	});
}

export async function subagentStatusScope(ctx: ExtensionContext) {
	const owner = subagentChildOwner(ctx).sessionId;
	await subagentChildRecordsAppended(owner);
	const runIds = observedSubagentRunIds(owner);
	const records = ownedRecords(ctx);
	for (const record of records.values()) if (record.terminalStatus !== "transferred") runIds.add(record.runId);
	return (runId: string, childId?: string): boolean => {
		if (!runIds.has(runId)) return false;
		if (!childId) return true;
		const record = records.get(childId);
		if (record) return record.terminalStatus !== "transferred";
		return subagentChildIndexEntry(childId)?.ownerSessionId === owner;
	};
}

/**
 * A child by its child id, launch task id, Intercom name, the run id of a run that launched only that child, or the
 * path `status` lists it under.
 */
function resolveRecord<T extends Pick<SubagentChildRecord, "childId" | "runId" | "taskId" | "intercomTarget">>(
	records: ReadonlyMap<string, T>,
	id: string,
	live?: ReadonlyMap<string, T>,
): T | string | undefined {
	const target = id.trim();
	const direct =
		live?.get(target) ??
		records.get(target) ??
		(live && findSubagentChildRecord(live, target)) ??
		findSubagentChildRecord(records, target);
	// An earlier saved task ID still identifies the same child now running under its admitted ID.
	if (direct) return live?.get(direct.childId) ?? direct;
	const listedAs = subagentChildIdOfPath(target);
	const byPath = listedAs === undefined ? undefined : (live?.get(listedAs) ?? records.get(listedAs));
	if (byPath) return byPath;
	const inRun: T[] = [];
	for (const record of records.values()) if (record.runId === target && !live?.has(record.childId)) inRun.push(record);
	if (live) for (const child of live.values()) if (child.runId === target) inRun.push(child);
	if (inRun.length === 1) return inRun[0];
	if (inRun.length > 1)
		return `Run ${id} launched ${inRun.length} children; target one by its child id: ${inRun.map((record) => record.childId).join(", ")}.`;
	return undefined;
}

/**
 * The children whose saved records name task `taskId` as their latest while no live child runs as it, and `taskId` is
 * no child id: task numbers restart in each process, so records from different processes can name the same one.
 */
function savedChildrenOfTask(
	records: ReadonlyMap<string, Pick<SubagentChildRecord, "childId" | "taskId">>,
	live: ReadonlyMap<string, Pick<SubagentChildRecord, "childId" | "taskId">> | undefined,
	taskId: string,
): string[] {
	if (records.has(taskId) || live?.has(taskId)) return [];
	for (const child of live?.values() ?? []) if (child.taskId === taskId) return [];
	return [...records.values()].filter((record) => record.taskId === taskId).map((record) => record.childId);
}

/** The refusal of a task id more than one child ran as: it names none of them. */
function ranAsManyChildren(taskId: string, childIds: readonly string[]): string {
	return `${childIds.length} children ran as task ${taskId}; target one by its child id: ${childIds.join(", ")}.`;
}

/**
 * The child `resume`, `pause` or `quit` targets: one {@link resolveRecord} finds, or else the child that ran earlier as
 * task `id`, which the action reaches as it does by child id: on its current task (#7374). `wait` is not run control and
 * keeps observing the task it names. A task id more than one child ran as, as the latest task its `saved` records name
 * with no live child running as it, or else as an earlier task, names none of them.
 */
function resolveRunControlRecord<
	T extends Pick<SubagentChildRecord, "childId" | "runId" | "taskId" | "intercomTarget">,
>(
	ctx: ExtensionContext,
	records: ReadonlyMap<string, T>,
	id: string,
	live?: ReadonlyMap<string, T>,
	saved: ReadonlyMap<string, Pick<SubagentChildRecord, "childId" | "taskId">> = records,
): T | string | undefined {
	const target = id.trim();
	const savedAs = savedChildrenOfTask(saved, live, target);
	if (savedAs.length > 1) return ranAsManyChildren(target, savedAs);
	const resolved = resolveRecord(records, id, live);
	if (resolved !== undefined) return resolved;
	const childIds = [...new Set(childIdsOfEarlierTask(ctx, target))];
	if (childIds.length > 1) return ranAsManyChildren(target, childIds);
	const [childId] = childIds;
	return childId === undefined ? undefined : (live?.get(childId) ?? records.get(childId));
}

/** A child released while it waits on detached tool calls (#4326): not running, and woken by what it waits on. */
function isReleased(record: Pick<SubagentChildRecord, "state" | "terminalStatus">): boolean {
	return record.state === "terminal" && record.terminalStatus === SUBAGENT_CHILD_RELEASED_STATUS;
}

/** How a settled child already stands for pause and quit. */
function stoppedAs(record: Pick<SubagentChildRecord, "state" | "terminalStatus">): SubagentChildStopStatus | undefined {
	if (record.state !== "terminal") return undefined;
	if (record.terminalStatus === "paused") return "paused";
	return record.terminalStatus === "quit" ? "quit" : undefined;
}

async function waitForSettlement(host: AgentTaskHost, taskId: TaskId): Promise<void> {
	for (;;) {
		const observed = await host.waitForTask(taskId);
		if (!observed.ok || observed.value.kind === "settled") return;
	}
}

async function stopHostChild(
	deps: SubagentChildRestoreDeps,
	host: AgentTaskHost,
	record: SubagentChildRecord,
	status: SubagentChildStopStatus,
	finishing?: Promise<string | undefined>,
): Promise<{ readonly failure?: string; readonly neverStarted?: boolean; readonly outcome?: string }> {
	const taskId = record.taskId as TaskId;
	if (isFinishingWorktreeTask(taskId)) {
		// The child chose its outcome before the stop reached it. It is not cancellable during Git.
		return { outcome: await (finishing ?? waitForSettlement(host, taskId).then(() => undefined)) };
	}
	requestSubagentChildStop(taskId, status);
	// It stays resumable: its worktree is kept if it has unsaved work when its run's worktrees are removed.
	parkRunWorktree(record.runId, record.index);
	// A typed resumable stop: its parent is told it is paused and awaiting resume, never that it ended.
	const cancelled = await host.cancelTask(taskId, status === "quit" ? "quit" : "pause");
	if (!cancelled.ok) {
		takeSubagentChildStop(taskId);
		void unparkRunWorktree(record.runId, record.index);
		return { failure: cancelled.error.message };
	}
	// It settled on its own before the stop reached it: nothing takes the stop, and its worktree is not stopped (#5172).
	if (cancelled.value.decision !== "cancellation-requested") {
		takeSubagentChildStop(taskId);
		void unparkRunWorktree(record.runId, record.index);
		return {};
	}
	// A child cancelled while still queued never starts, so nothing else records how it stopped.
	const queued = stopQueuedSubagentChild(taskId, status);
	const outcome = finishing ? await finishing : undefined;
	if (!outcome) await waitForSettlement(host, taskId);
	if (queued) {
		takeSubagentChildStop(taskId);
		if (!finishing) await recordSubagentChildStatus(deps.pi, record, status);
	}
	return { neverStarted: queued, outcome };
}

type LiveChildStop =
	| { readonly kind: "stopped"; readonly neverStarted: boolean }
	/** The child settled on its own before the stop took effect, with this terminal status. */
	| { readonly kind: "settled"; readonly status: string }
	| { readonly kind: "failed"; readonly reason: string };

/**
 * Stop a live child resumably: through its task host, or directly when no task host launched it (an SDK session).
 * A child that completes before the stop takes effect keeps its own outcome, which its latest record then names.
 */
async function stopLiveChild(
	deps: SubagentChildRestoreDeps,
	ctx: ExtensionContext,
	host: AgentTaskHost | undefined,
	record: SubagentChildRecord,
	status: SubagentChildStopStatus,
): Promise<LiveChildStop> {
	const finishing = childWorktreeFinishing(record);
	let outcome: string | undefined;
	let neverStarted = false;
	if (record.taskId !== undefined && isLiveOwnerlessChild(record.taskId)) {
		neverStarted = isQueuedOwnerlessChild(record.taskId);
		const settled = stopOwnerlessChild(record.taskId, status);
		if (finishing) outcome = await finishing;
		if (!outcome) await settled;
	} else if (host) {
		const stop = await stopHostChild(deps, host, record, status, finishing);
		outcome = stop.outcome;
		if (stop.failure) return { kind: "failed", reason: stop.failure };
		neverStarted = stop.neverStarted === true;
	} else return { kind: "failed", reason: "it is not running in this process" };
	const ownerSessionId = subagentChildOwner(ctx).sessionId;
	const key = childHoldKey(ownerSessionId, record.childId);
	await subagentChildRecordsAppended(ownerSessionId);
	const settled = ownedRecords(ctx).get(record.childId);
	if (
		(outcome && outcome !== status) ||
		(settled?.state === "terminal" && settled.taskId === record.taskId && settled.terminalStatus !== status)
	) {
		// It is not paused, so nothing sent to it waits for a resume.
		releasePausedChildHold(key);
		return { kind: "settled", status: outcome ?? settled?.terminalStatus ?? "settled" };
	}
	if (status === "paused") {
		const hold = await holdChildTargets(
			deps.pi.events,
			record,
			record.intercomGroup ?? inheritedIntercomGroup(ctx),
		).catch(() => undefined);
		if (hold) parkPausedChildHold(key, hold);
	}
	return { kind: "stopped", neverStarted };
}

/**
 * Pause or quit a released child, or quit a paused one (#4845). No wake relaunches it while this runs, and one already
 * waking it is waited for until it relaunched it or decided not to. The stop is then recorded in the owner's order over
 * the child's latest record, never over the copy `record` was read as; returns that latest record, which tells whether
 * the stop took or the child runs again.
 */
/** Emitted on the session's canonical event bus when an idle (released or paused) child is stopped. */
export const SUBAGENT_CHILD_STOPPED_EVENT = "subagent:child-stopped";

async function stopIdleChild(
	deps: SubagentChildRestoreDeps,
	ctx: ExtensionContext,
	record: SubagentChildRecord,
	status: SubagentChildStopStatus,
): Promise<SubagentChildRecord> {
	const stop = beginReleasedChildStop(subagentWakeKey(subagentChildOwner(ctx).sessionId, record.childId));
	try {
		await stop.decided;
		indexSubagentChildOwner(ctx);
		const latest = await recordSubagentChildStop(deps.pi, record, status);
		if (latest.state === "terminal" && latest.terminalStatus === status) {
			try {
				deps.pi.events.emit(SUBAGENT_CHILD_STOPPED_EVENT, {
					childId: latest.childId,
					...(latest.taskId === undefined ? {} : { taskId: latest.taskId }),
					...(latest.childSessionId === undefined ? {} : { sessionId: latest.childSessionId }),
					...(latest.childSessionFile === undefined ? {} : { sessionFile: latest.childSessionFile }),
					status,
				});
			} catch {
				// Best-effort notification: never fail the stop itself if the session is already closing.
			}
		}
		return latest;
	} finally {
		stop.end();
	}
}

async function stopChildren(
	deps: SubagentChildRestoreDeps,
	ctx: ExtensionContext,
	request: SubagentRunControlRequest & { action: "pause" | "quit" },
	onWorktreeTarget: () => void,
): Promise<SubagentToolResult> {
	const { action } = request;
	const deadline = Date.now() + WORKTREE_REPLY_WAIT_MS;
	const status: SubagentChildStopStatus = action === "pause" ? "paused" : "quit";
	const host = ctx.getAgentTaskHost?.();
	const ownerSessionId = subagentChildOwner(ctx).sessionId;
	const records = new Map(ownedRecords(ctx));
	const admitted = liveResumeAdmissions(ctx, ownerSessionId);
	// The new task is controllable as soon as its resume answers, even if its record is still queued for storage.
	for (const child of admitted.values()) {
		const observed = readableSubagentChildRecordOf(ownerSessionId, child.childId);
		if (observed?.taskId === child.taskId) records.set(child.childId, observed);
		else {
			const saved = records.get(child.childId);
			if (saved)
				records.set(child.childId, { ...saved, taskId: child.taskId, state: "running", terminalStatus: undefined });
		}
	}
	// A saved task id names the child's own live task only while that task is admitted for this child: task numbers
	// restart in each process, so a record from an earlier one can carry the number another task runs as now (#7374).
	const runsAs = (record: Pick<SubagentChildRecord, "childId" | "taskId">, admissions = admitted) =>
		record.taskId !== undefined &&
		(isLiveOwnerlessChild(record.taskId) || admissions.get(record.childId)?.taskId === record.taskId);
	const isLive = (record: OwnedChild) => !finishingWorktreeStatus(record) && runsAs(record);
	const isQueued = (record: OwnedChild) =>
		record.taskId !== undefined && (isQueuedSubagentChild(record.taskId) || isQueuedOwnerlessChild(record.taskId));
	let targets: OwnedChild[];
	if (request.all) {
		// Queued children are stopped first, so stopping a running sibling cannot free a slot that starts them.
		targets = [...records.values()]
			.filter(
				(record) => isLive(record) || isReleased(record) || (action === "quit" && stoppedAs(record) === "paused"),
			)
			.sort((a, b) => Number(isQueued(b)) - Number(isQueued(a)));
		if (targets.length === 0)
			return controlResult(`No running subagent children to ${action}.`, { action, children: [] });
	} else {
		// A task id a child runs as now names that child before a record from an earlier process with the same number.
		const running = new Map([...records].filter(([, record]) => isLive(record)));
		// The saved records decide a task id two children name, as status decides it, not the copies a resumed child's
		// unsaved new task id was written over.
		const resolved = resolveRunControlRecord(ctx, records, request.id ?? "", running, ownedRecords(ctx));
		if (typeof resolved === "string") return errorResult(action, resolved);
		if (!resolved)
			return errorResult(action, `Unknown subagent '${request.id}': this session launched no such child.`);
		targets = [resolved];
	}
	const trees = targets.filter(hasManagedWorktree);
	if (trees.length) onWorktreeTarget();
	const rows = targets.map(() => ({
		children: [] as SubagentRunControlChild[],
		lines: [] as string[],
		failures: [] as string[],
		live: undefined as { record: SubagentChildRecord; outcome: LiveChildStop } | undefined,
	}));
	const reportLive = (
		{ children, lines, failures }: (typeof rows)[number],
		record: SubagentChildRecord,
		stop: LiveChildStop,
	) => {
		if (stop.kind === "failed") {
			failures.push(`Could not ${action} ${label(record)}: ${stop.reason}`);
			return;
		}
		if (stop.kind === "settled") {
			failures.push(
				`${label(record)} ${stop.status === "ok" ? "completed" : stop.status === "error" ? "failed" : "ended"} (${stop.status}) before it could be ${status}; there is nothing to ${action}.`,
			);
			return;
		}
		children.push(childDetails(record, status));
		if (stop.neverStarted && record.worktree && !record.worktree.named)
			lines.push(`${label(record)} never started; no child process ran in its worktree.`);
		lines.push(
			action === "pause"
				? `Paused ${label(record)} · awaiting resume. Its queued messages are held until resume; resume it with { action: "resume", id: "${record.childId}", message? }.`
				: `Quit ${label(record)}: paused · awaiting resume. It stays resumable with { action: "resume", id: "${record.childId}", message? }.`,
		);
	};
	for (const [index, target] of targets.entries()) {
		const row = rows[index]!;
		const { children, lines, failures } = row;
		const notRunning = (child: SubagentChildRecord) =>
			failures.push(
				`${label(child)} is not running (${finishingWorktreeStatus(child) ?? (child.state === "terminal" ? (child.terminalStatus ?? "settled") : "not live in this process")}); there is nothing to ${action}.`,
			);
		const stopLive = async (child: SubagentChildRecord) => {
			row.live = { record: child, outcome: await stopLiveChild(deps, ctx, host, child, status) };
		};
		// One whose records left the session's window is read in full first, as this action needs all of it, and let go
		// once the action is done with it.
		const held = isArchivedChild(target) ? await holdFullRecordOf(ctx, target) : notHeld(target);
		try {
			const record = held.record;
			const key = childHoldKey(subagentChildOwner(ctx).sessionId, record.childId);
			if (isLive(record)) {
				await stopLive(record);
				continue;
			}
			const stopped = stoppedAs(record);
			if (stopped && !(action === "quit" && stopped === "paused")) {
				children.push(childDetails(record, stopped));
				lines.push(`${label(record)} is already ${stopped}.`);
				continue;
			}
			if (!isReleased(record) && !stopped) {
				notRunning(record);
				continue;
			}
			// Nothing of it runs: stopping it only stops what would wake it. Results that arrive are kept for resume.
			const latest = await stopIdleChild(deps, ctx, record, status);
			if (latest.state !== "terminal" || latest.terminalStatus !== status) {
				// A wake or resume ran it again, or it ended first; a run of it live here is stopped like any running child.
				if (runsAs(latest, liveResumeAdmissions(ctx, ownerSessionId))) await stopLive(latest);
				else notRunning(latest);
				continue;
			}
			children.push(childDetails(latest, status));
			if (stopped) {
				releasePausedChildHold(key);
				lines.push(
					`Quit paused ${label(latest)}: paused · awaiting resume. It stays resumable with { action: "resume", id: "${latest.childId}", message? }.`,
				);
				continue;
			}
			const parked = releasedChildReservation(latest);
			if (parked !== undefined) await reserveReleasedChildren(deps.pi.events, [parked]);
			lines.push(
				`${action === "pause" ? "Paused" : "Quit"} released ${label(latest)}: it is not woken any more, and results of the calls it waited on are kept for its resume. Resume it with { action: "resume", id: "${latest.childId}", message? }.`,
			);
		} finally {
			held.release();
		}
	}
	// Broker acknowledgements and later targets can yield while a sibling starts the batch sweep.
	const notes = trees.length
		? await Promise.all(
				trees.map(async (record) => {
					const note = await observeChildWorktreeAtReply(record.runId, record.index, deadline);
					return note ? `${label(record)}: ${note}` : undefined;
				}),
			)
		: [];
	for (const row of rows) {
		if (!row.live) continue;
		const { record, outcome } = row.live;
		if (outcome.kind !== "failed" && childWorktreeFinishing(record)) {
			row.children.push(childDetails(record, "finishing"));
			row.lines.push(`${label(record)} is finishing; check status before removing its worktree.`);
		} else reportLive(row, record, outcome);
	}
	const children = rows.flatMap((row) => row.children);
	const lines = rows.flatMap((row) => row.lines);
	const failures = rows.flatMap((row) => row.failures);
	const worktreeNotes = notes.filter((note) => note !== undefined);
	const text = [...lines, ...failures, ...worktreeNotes].join("\n");
	return controlResult(
		text,
		{ action, children, ...(worktreeNotes.length ? { worktreeNotes } : {}) },
		failures.length > 0 && children.length === 0,
	);
}

/** What {@link unlessInterrupted} gives when the turn that asked for the work was interrupted first. */
const INTERRUPTED = Symbol("interrupted");
const MOVED: unique symbol = Symbol("moved");

/**
 * `work`'s outcome, or {@link INTERRUPTED} once `signal` aborts first: an interrupted turn does not wait for run control
 * (#5485). The work itself goes on, and the child's records say how it went; a failure it ends with after the
 * interruption is not left unhandled.
 */
function unlessInterrupted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T | typeof INTERRUPTED> {
	if (signal === undefined) return work;
	const interrupted = Promise.withResolvers<typeof INTERRUPTED>();
	const interrupt = () => {
		work.catch(() => {});
		interrupted.resolve(INTERRUPTED);
	};
	if (signal.aborted) interrupt();
	else signal.addEventListener("abort", interrupt, { once: true });
	return Promise.race([work, interrupted.promise]).finally(() => signal.removeEventListener("abort", interrupt));
}

/** The answer of a resume that a message for the session moved to the background: it goes on. */
function movedResume(record: OwnedChild, message: string | undefined) {
	return controlResult(
		`A message for this session arrived, so the resume of ${label(record)} goes on in the background${message ? " with your message" : ""}. Its result arrives as a task completion; subagent({ action: "status", id: "${record.childId}" }) shows how it is going.`,
		{ action: "resume", children: [] },
	);
}

/** The answer of a resume its caller's turn interrupted: whether the resume was withdrawn, or had begun and goes on. */
function interruptedResume(record: OwnedChild, withdrawn: boolean, message: string | undefined) {
	return errorResult(
		"resume",
		withdrawn
			? `Interrupted before ${label(record)} took the resume: it was withdrawn, and the child does not run it${message ? " or get your message" : ""}. Resume it again when you are ready.`
			: `Interrupted while ${label(record)} was being resumed: the resume had begun and goes on${message ? " with your message" : ""}.${hasManagedWorktree(record) ? " Any worktree cleanup continues in the background." : ""} subagent({ action: "status", id: "${record.childId}" }) shows how it went.`,
	);
}

/**
 * Tells the session, once, why a resume that a message moved to the background did not start its child. A session
 * that has closed, whose `session` signal ended, is told nothing.
 */
function reportMovedResumeFailure(
	notify: Pick<ExtensionAPI, "sendMessage">,
	session: AbortSignal | undefined,
	record: OwnedChild,
	settled: SubagentChildRestoreOutcome | { readonly kind: "failed"; readonly error: unknown },
): Promise<void> | undefined {
	const why =
		settled.kind === "terminal"
			? "it is terminal and cannot be resumed."
			: settled.kind === "crash-loop-paused"
				? "it is paused · awaiting resume."
				: settled.kind === "unrestorable"
					? `it could not be resumed: ${settled.reason}.`
					: settled.kind === "failed"
						? `it could not be resumed: ${settled.error instanceof Error ? settled.error.message : String(settled.error)}`
						: undefined;
	if (why === undefined || session?.aborted === true) return;
	return Promise.resolve().then(() =>
		notify.sendMessage(
			{
				customType: "subagent_resume_outcome",
				content: `The resume of ${label(record)} that went on in the background did not start it: ${why}`,
				display: true,
				details: { childId: record.childId, error: true },
			},
			{ triggerTurn: true },
		),
	);
}

function alreadyRunning(record: ChildLabel, taskId: string): SubagentToolResult {
	return errorResult("resume", `${label(record)} is already running as task ${taskId}; pause or quit it first.`);
}

/**
 * The latest task each child of `owner` was admitted as, by child id: running ones only, or settled ones too with
 * `settled`, for a wait that must find an attempt that already finished before its record was saved.
 */
function liveResumeAdmissions(
	ctx: ExtensionContext,
	owner: string,
	settled = false,
): Map<string, AdmittedSubagentChild> {
	const live = new Map<string, AdmittedSubagentChild>();
	for (const child of liveOwnerlessAdmissions(owner)) live.set(child.childId, child);
	const host = ctx.getAgentTaskHost?.();
	if (!host) return live;
	const watched = host.watchOwnerTasks();
	if (!watched.ok) return live;
	try {
		for (const task of watched.value.snapshot.tasks) {
			if (task.kind !== "agent" || (!settled && task.execution.kind === "settled")) continue;
			const lease = host.resolveTask(task.ref.taskId);
			const child = lease.ok ? admittedSubagentChild(lease.value, owner) : undefined;
			if (child) live.set(child.childId, child);
		}
	} finally {
		watched.value.dispose();
	}
	return live;
}

async function transferChild(ctx: ExtensionContext, id: string, signal?: AbortSignal): Promise<boolean> {
	const entry = subagentChildIndexEntry(id);
	const from = entry?.ownerSessionId;
	const to = ctx.sessionManager.getSessionId();
	if (
		!from ||
		from === to ||
		!entry.entryId ||
		entry.copied ||
		entry.state !== "terminal" ||
		pendingChildTransfers.has(id)
	)
		return false;
	const source = liveChildOwner(from);
	const caller = liveChildOwner(to);
	if (!source || !caller || caller.ctx.sessionManager !== ctx.sessionManager || !canOwnSubagentChildren(ctx))
		return false;
	const store = ctx.sessionManager.getSessionStore();
	if (!store || source.ctx.sessionManager.getSessionStore() !== store || source.ctx.cwd !== ctx.cwd) return false;
	const wakeKey = subagentWakeKey(from, id);
	const available = (childSessionId: string) =>
		!signal?.aborted &&
		liveChildOwner(from) === source &&
		liveChildOwner(to) === caller &&
		!ownedRecords(ctx).has(id) &&
		!liveResumeAdmissions(ctx, to).has(id) &&
		!liveResumeAdmissions(source.ctx, from).has(id) &&
		!source.ctx
			.getAgentTaskHost?.()
			.taskRecords()
			.some(
				(task) =>
					task.kind === "command" && task.launchedBy === childSessionId && task.execution.kind !== "settled",
			) &&
		!subagentChildRestoring(from, id) &&
		!isReleasedChildWakeActive(wakeKey) &&
		!isReleasedChildStopPending(wakeKey);
	pendingChildTransfers.add(id);
	let held: SubagentChildRecordHold | undefined;
	try {
		held = await holdSubagentChildRecord(from, id);
		const record = held?.record;
		if (
			!record ||
			record.owner.sessionId !== from ||
			record.childId !== id ||
			subagentChildId(record.runId, record.index) !== id ||
			!record.childSessionId ||
			wouldCycleChildOwnership(to, record.childSessionId) ||
			liveChildOwner(record.childSessionId) ||
			!record.launchTools ||
			record.launchTools.some((name) => name.includes("*") || /^[+-]/.test(name)) ||
			record.waitingOn?.length ||
			record.stillRunning?.length ||
			pendingChildWorktreeRelease(record)
		)
			return false;
		const depth = resolveResumedSubagentDepth(ctx, record);
		const previousStatus =
			record.terminalStatus === "transferred"
				? record.transfer?.to === to
					? record.transfer.previousStatus
					: undefined
				: record.terminalStatus;
		if (
			!depth ||
			!previousStatus ||
			NON_RESUMABLE_STATUSES.has(previousStatus) ||
			previousStatus === SUBAGENT_CHILD_RELEASED_STATUS
		)
			return false;
		const childSessionId = record.childSessionId;
		const current = () => {
			const saved = ownedRecords(source.ctx).get(id);
			return (
				available(childSessionId) &&
				subagentChildIndexEntry(id) === entry &&
				saved?.state === "terminal" &&
				saved.childSessionId === childSessionId &&
				saved.taskId === record.taskId &&
				saved.terminalStatus === record.terminalStatus
			);
		};
		if (!current()) return false;
		// The durable intent fences the old owner first. If the second append fails, only this caller can retry it.
		if (record.terminalStatus !== "transferred") {
			await saveChildTransfer(
				source.pi,
				{ ...record, terminalStatus: "transferred", transfer: { to, previousStatus } },
				current,
			);
			releasePausedChildHold(childHoldKey(from, id));
		}
		const { taskId, transfer: _transfer, heldMessages, ...child } = record;
		const unread =
			heldMessages && heldMessages.taskId === taskId ? { ...heldMessages, taskId: undefined } : undefined;
		await saveChildTransfer(
			caller.pi,
			{
				...child,
				...depth,
				owner: subagentChildOwner(ctx),
				transferredFrom: from,
				transferGeneration: (record.transferGeneration ?? 0) + 1,
				...(unread ? { heldMessages: unread } : {}),
				terminalStatus: previousStatus,
			},
			() => available(childSessionId) && readableSubagentChildRecordOf(from, id)?.transfer?.to === to,
		);
		return true;
	} finally {
		held?.release();
		pendingChildTransfers.delete(id);
	}
}

async function resumeChild(
	deps: SubagentChildRestoreDeps,
	ctx: ExtensionContext,
	request: SubagentRunControlRequest,
	signal?: AbortSignal,
	notify?: Pick<ExtensionAPI, "sendMessage">,
): Promise<SubagentToolResult> {
	const action = "resume";
	if (request.all)
		return errorResult(action, "resume targets one child by id; all: true is only valid with pause or quit.");
	if (!request.id?.trim()) return errorResult(action, "resume needs the id of the child to resume.");
	const ownerSessionId = subagentChildOwner(ctx).sessionId;
	// Live handles can refuse a resume without their first saved record. Only a durable record can start a restore.
	const resolved = resolveRunControlRecord<OwnedChild | AdmittedSubagentChild>(
		ctx,
		ownedRecords(ctx),
		request.id,
		liveResumeAdmissions(ctx, ownerSessionId),
	);
	if (typeof resolved === "string") return errorResult(action, resolved);
	if (!resolved) {
		const unknown = errorResult(action, `Unknown subagent '${request.id}': this session launched no such child.`);
		if (/^[^:]+:\d+$/.test(request.id)) {
			if (request.reason !== undefined) return unknown;
			try {
				if (!(await transferChild(ctx, request.id, signal))) return unknown;
			} catch {
				return errorResult(action, "Could not confirm the subagent transfer. Check status here before retrying.");
			}
			return resumeChild(deps, ctx, request, signal, notify);
		}
		// #5999: a subagent another session launched resumes through that session, for a message sent to it.
		return (await resumePeerChild(deps, request.id, request.message, unknown)) ?? unknown;
	}
	if (pendingChildTransfers.has(resolved.childId)) return errorResult(action, "This subagent is changing owners.");
	if ("ownerSessionId" in resolved) {
		const saved = ownedRecords(ctx).get(resolved.childId);
		const closing = saved && saved.taskId === resolved.taskId && pendingChildWorktreeRelease(saved);
		if (!saved || !closing) return alreadyRunning(resolved, resolved.taskId);
		// This execution already stopped. A resume is still accepted, but cannot reuse its checkout
		// until the old execution releases it. Recheck live admissions in case another resume won.
		const host = ctx.getAgentTaskHost?.();
		const joined = closing.then(() =>
			!signal?.aborted && host
				? host.waitForTask(resolved.taskId as TaskId, undefined, undefined, signal)
				: undefined,
		);
		if (
			(await unlessInterrupted(
				joined.then(() => undefined),
				signal,
			)) === INTERRUPTED ||
			signal?.aborted
		)
			return interruptedResume(saved, true, request.message);
		return resumeChild(deps, ctx, request, signal, notify);
	}
	const wakeKey = subagentWakeKey(ownerSessionId, resolved.childId);
	let child: OwnedChild = resolved;
	// A wake or another resume may be reopening the child right now. Wait only until it has, or has given up, never for
	// the run it starts: a reopened child is running, and resume refuses it as it refuses any running child (#5485).
	const reopenings = [
		() => (isReleasedChildWakeActive(wakeKey) ? releasedChildWakeDecided(wakeKey) : undefined),
		() => subagentChildRestoring(ownerSessionId, resolved.childId),
	];
	for (const reopening of reopenings) {
		const settled = reopening();
		if (settled === undefined) continue;
		// A sibling's save can still be pending after the relaunch. Esc ends only our wait, not that save.
		const readable = settled.then(() => subagentChildRecordsAppended(ownerSessionId));
		const check = await awaitResumeCheck(wakeKey, readable, signal);
		if (check === "interrupted")
			return errorResult(
				action,
				`Interrupted while ${label(resolved)} was being reopened, before it could be resumed: nothing was sent to it.`,
			);
		if (check !== "readable") return alreadyRunning(child, check.taskId);
		const admitted = liveResumeAdmissions(ctx, ownerSessionId).get(resolved.childId);
		if (admitted) return alreadyRunning(admitted, admitted.taskId);
		child = ownedRecords(ctx).get(resolved.childId) ?? resolved;
	}
	const terminalReason =
		child.state === "terminal" ? NON_RESUMABLE_STATUSES.get(child.terminalStatus ?? "") : undefined;
	if (terminalReason)
		return errorResult(
			action,
			`${label(child)} is terminal and cannot be resumed: ${terminalReason}. Launch a fresh subagent if its work is still needed.`,
		);
	let read: SubagentChildRecordHold;
	if (isArchivedChild(child)) {
		// One whose records left the session's window is read in full first, as resuming it needs all of it, and let go
		// once this resume is done with it.
		read = await holdFullRecordOf(ctx, child);
		// A wake or another resume may have begun reopening it meanwhile: this resume decides again, as it would then.
		if (
			isReleasedChildWakeActive(wakeKey) ||
			subagentChildRestoring(ownerSessionId, read.record.childId) !== undefined ||
			liveResumeAdmissions(ctx, ownerSessionId).has(read.record.childId)
		) {
			read.release();
			return resumeChild(deps, ctx, request, signal, notify);
		}
	} else read = notHeld(child);
	const record = read.record;
	// A wake that did not reopen the child may still be finishing: the resume is queued behind it, not dropped.
	const waking = isReleasedChildWakeActive(wakeKey);
	const message = request.message?.trim() ? request.message : undefined;
	if (signal?.aborted) {
		read.release();
		return interruptedResume(record, true, message);
	}
	const interrupted = record.state === "running" || INTERRUPTED_STATUSES.has(record.terminalStatus ?? "");
	const reason = request.reason === undefined ? {} : { reason: request.reason };
	const explicitUser = request.reason === undefined ? { explicitUserResume: true as const } : {};
	const resumeRequest =
		message && interrupted
			? {
					prompt: message,
					continuation: SUBAGENT_RUN_CONTROL_CONTINUATION_PROMPT,
					message,
					...reason,
					...explicitUser,
				}
			: message
				? { prompt: message, message, ...reason, ...explicitUser }
				: {
						prompt: SUBAGENT_RUN_CONTROL_CONTINUATION_PROMPT,
						continuationOnly: true as const,
						...reason,
						...explicitUser,
					};
	const queued =
		waking || isReleased(record) || ((record.waitingOn?.length ?? 0) > 0 && stoppedAs(record))
			? resumeReleasedChild(ownerSessionId, record.childId, resumeRequest, signal)
			: undefined;
	const admission = Promise.withResolvers<SubagentChildRestoreOutcome>();
	const resuming =
		queued ?? restoreSubagentChild(deps, ctx, record.childId, resumeRequest, undefined, admission.resolve);
	// The resume is done with the child once it settles, also when an interrupted turn answered first and left it going
	// on: a child it ran again was recorded over the record read for it by then. A queued resume's wake keeps the record
	// it reads itself.
	void resuming.then(read.release, read.release);
	let outcome: SubagentChildRestoreOutcome | typeof INTERRUPTED | typeof MOVED;
	// A message for this session moves the model's direct resume to the background: it cannot be withdrawn, and goes on.
	// A queued resume answers at once, and a resume with a reason is not the model's call.
	const arrival =
		queued === undefined && request.reason === undefined ? messageForSession(ctx.getAgentTaskHost?.()) : undefined;
	try {
		// A queued resume answers an interruption itself; a direct one cannot be withdrawn, and goes on.
		outcome = await (queued ??
			Promise.race([
				unlessInterrupted(Promise.race([admission.promise, resuming]), signal),
				...(arrival === undefined ? [] : [arrival.arrived.then((): typeof MOVED => MOVED)]),
			]));
	} catch (error) {
		if (error instanceof ReleasedChildResumeInterruptedError)
			return interruptedResume(record, error.withdrawn, message);
		// A wake relaunched the child before it took this resume: it runs, so resume refuses it.
		if (error instanceof ReleasedChildResumeRunningError) return alreadyRunning(record, error.taskId);
		throw error;
	} finally {
		arrival?.stop();
	}
	if (outcome === MOVED) {
		// The resume goes on. If it ends before it starts the child, this session learns why, once; once started, the
		// child's own notice reports it.
		const session = ctx.getCurrentSessionSignal?.() ?? ctx.sessionSignal;
		if (notify !== undefined)
			void Promise.race([admission.promise, resuming])
				.then(
					(settled) => reportMovedResumeFailure(notify, session, record, settled),
					(error: unknown) => reportMovedResumeFailure(notify, session, record, { kind: "failed", error }),
				)
				.catch(() => {});
		return movedResume(record, message);
	}
	if (outcome === INTERRUPTED) return interruptedResume(record, false, message);
	if (outcome.kind === "terminal") return errorResult(action, `${label(record)} is terminal and cannot be resumed.`);
	if (outcome.kind === "crash-loop-paused")
		return errorResult(action, `${label(record)} is paused · awaiting resume.`);
	if (outcome.kind === "unrestorable")
		return errorResult(action, `${label(record)} could not be resumed: ${outcome.reason}.`);
	const intercom =
		outcome.intercomLive === true
			? " It is live on Intercom under the same name."
			: outcome.intercomLive === false
				? " Intercom registration is not yet confirmed. Messages sent while it registers wait for it. Its result arrives as a task completion."
				: "";
	const heldMessages =
		record.heldMessages && record.heldMessages.taskId === record.taskId ? record.heldMessages.messages : [];
	// The task it ran as until now, which a stored id may still name.
	const replacing =
		record.taskId !== undefined && record.taskId !== outcome.taskId ? `, replacing task ${record.taskId}` : "";
	if (outcome.fresh) {
		// It never started, so there is no session to resume: it starts on its launch, its task first (#4029).
		const sent = heldMessages[0] === record.launch?.task ? heldMessages.slice(1) : heldMessages;
		return controlResult(
			`Started ${label(record)} fresh with its task as task ${outcome.taskId}${replacing}, since it stopped before it began${message ? ", with your message added to its task" : ""}.${sent.length > 0 ? " The messages it was sent and had not yet read are delivered after its task, once." : ""}${intercom}`,
			{
				action,
				children: [childDetails(record, "running", outcome.taskId)],
				...(message ? { message } : {}),
			},
		);
	}
	const held =
		heldMessages.length > 0
			? " The messages it had queued and not yet read when it stopped are delivered first, once."
			: "";
	return controlResult(
		`Resumed ${label(record)} from its own session as task ${outcome.taskId}${replacing}${message ? (interrupted ? ", with your message delivered before it continues its interrupted turn" : ", with your message as its new prompt") : ""}.${held}${intercom}`,
		{
			action,
			children: [childDetails(record, "running", outcome.taskId)],
			...(message ? { message } : {}),
		},
	);
}
/**
 * #5999: `resume` of a subagent this session did not launch: an Intercom message to it, under the group and reach rules
 * every message follows, that asks to wake it. The session that launched it resumes it and keeps it: its result,
 * notices and pause or quit stay there. Undefined when Intercom is not there to send it.
 */
async function resumePeerChild(
	deps: SubagentChildRestoreDeps,
	id: string,
	message: string | undefined,
	unknown: SubagentToolResult,
): Promise<SubagentToolResult | undefined> {
	const target = id.trim();
	const request: PeerResumeRequest = { to: target, message: message?.trim() ? message : SUBAGENT_PEER_RESUME_MESSAGE };
	try {
		deps.pi.events.emit(SUBAGENT_PEER_RESUME_EVENT, request);
	} catch {
		return undefined;
	}
	if (request.completion === undefined) return undefined;
	const outcome: PeerResumeOutcome = await request.completion;
	const action = "resume";
	switch (outcome.kind) {
		case "resuming":
			return controlResult(
				`${target} had finished, so it is being resumed by the session that launched it, with your message as its next prompt. That session keeps it: its result goes there, and it can pause or quit it. Its reply to you, if any, arrives as an Intercom message.`,
				{ action, children: [], ...(message ? { message } : {}) },
			);
		case "delivered":
			return controlResult(
				`${target} is running, so it was not resumed: your message was delivered to it over Intercom.`,
				{ action, children: [], ...(message ? { message } : {}) },
			);
		case "paused":
			return controlResult(
				`${target} was paused or quit by the session that launched it, so it is not resumed for your message: that session decides when it continues. Your message is queued and reaches it then, after what it is continued with.`,
				{ action, children: [], ...(message ? { message } : {}) },
			);
		case "queued":
			return controlResult(`Your message to ${target} is queued for it; it receives it when it is back.`, {
				action,
				children: [],
				...(message ? { message } : {}),
			});
		case "running":
			return errorResult(
				action,
				`${outcome.name} is running, so there is nothing to resume; send it a message with the intercom tool instead.`,
			);
		case "unknown":
			return unknown;
		case "unconfirmed":
			return controlResult(
				`Intercom could not confirm that your message reached ${target}: it may still arrive and resume it. ${outcome.reason ? `${outcome.reason} ` : ""}Check with ${target} before resuming it again, because a new resume sends your message again.`,
				{ action, children: [], ...(message ? { message } : {}) },
			);
		default:
			return errorResult(action, `${target} was not resumed: ${outcome.reason}`);
	}
}

/**
 * Subagents → Intercom (#5999): send a message to a subagent another session launched, waking it through that session
 * if it ended. Payload: `PeerResumeRequest` (`@bastani/intercom` `session-recovery.ts`).
 */
export const SUBAGENT_PEER_RESUME_EVENT = "subagent:peer-resume";

/** What a subagent resumed by another session's `resume` without a message is sent. */
export const SUBAGENT_PEER_RESUME_MESSAGE =
	"Please continue where you left off. If you have finished your task, reply briefly with where it stands, then stop.";

/** #5999: the prompt a child resumed for an Intercom message runs; the message itself reaches it over Intercom. */
export function subagentMessageWakePrompt(waker: string): string {
	return `You were resumed because ${waker} sent you an Intercom message after your run had ended. Read that message and do what it asks; if it asks a question, answer it with the intercom tool. Then stop.`;
}

/**
 * #5999: resume a child this session launched for an Intercom message the broker queued for it, as `resume` does, with
 * the sender named in its prompt. `answer` tells the broker whether it is being resumed: `true` once it is decided, or
 * `false` and why, also when a resume it accepted fails after all. A child already starting or running needs nothing:
 * its registration delivers the message. Never throws.
 */
export async function wakeSubagentChildForMessage(
	deps: SubagentChildRestoreDeps,
	ctx: ExtensionContext,
	childId: string,
	waker: string,
	answer: (accepted: boolean, reason?: string) => void,
): Promise<SubagentToolResult | undefined> {
	try {
		const owner = subagentChildOwnerOperations(deps.pi, ctx);
		deps = { ...deps, pi: owner.pi };
		ctx = owner.ctx;
		const ownerSessionId = subagentChildOwner(ctx).sessionId;
		const record = ownedRecords(ctx).get(childId);
		if (record === undefined) {
			answer(false, "the session that launched it no longer keeps it");
			return undefined;
		}
		const terminalReason =
			record.state === "terminal" ? NON_RESUMABLE_STATUSES.get(record.terminalStatus ?? "") : undefined;
		if (terminalReason) {
			answer(false, `it cannot be resumed: ${terminalReason}`);
			return undefined;
		}
		// A pause or quit of it in flight wins over a message that would run it again.
		if (isReleasedChildStopPending(subagentWakeKey(ownerSessionId, childId))) {
			answer(false, "the session that launched it is pausing or quitting it");
			return undefined;
		}
		const { tripped } = await awaitAutomaticRecoveryGuard(
			ctx.sessionManager,
			deps.pi,
			!("ownerGeneration" in record) || record.ownerGeneration !== SUBAGENT_OWNER_GENERATION,
		);
		if (tripped) {
			answer(false, `${label(record)} is paused · awaiting resume`);
			return undefined;
		}
		const reopening = () =>
			liveResumeAdmissions(ctx, ownerSessionId).has(childId) ||
			isReleasedChildWakeActive(subagentWakeKey(ownerSessionId, childId)) ||
			subagentChildRestoring(ownerSessionId, childId) !== undefined;
		if (reopening()) {
			answer(true);
			return undefined;
		}
		answer(true);
		const result = await resumeChild(deps, ctx, {
			action: "resume",
			id: childId,
			message: subagentMessageWakePrompt(waker),
			reason: "intercom-message",
		});
		if (result.isError && !reopening())
			answer(false, result.content.map((part) => (part.type === "text" ? part.text : "")).join(" "));
		return result;
	} catch (error) {
		answer(false, (error as Error).message);
		return undefined;
	}
}

/** What `status` reads of a child; a child whose records left the session's window has no more, and holds nothing. */
type StatusFacts = Pick<
	SubagentChildRecord,
	"agent" | "childId" | "intercomTarget" | "state" | "terminalStatus" | "taskId" | "waitingOn" | "wakeFailure"
>;

function wakeFailureText(record: StatusFacts): string {
	const failure = currentWakeFailure(record);
	return failure === undefined ? "" : ` Its last wake failed: ${failure.reason} (${failure.code}). ${failure.hint}`;
}

/** How `status` shows a released child: what it waits on, and what wakes it. */
function releasedLine(record: StatusFacts): string {
	const calls = (record.waitingOn ?? []).map((call) => `${call.toolName} (${call.toolCallId})`).join(", ");
	return `${label(record)} released · waiting${calls ? ` on ${calls}` : ""}; it holds nothing and is not paused: it wakes by itself when that finishes or a message reaches it, and needs no resume. To wake it sooner, resume it with { action: "resume", id: "${record.childId}", message? }.${wakeFailureText(record)}`;
}

/** How `status` shows a child pause or quit stopped: paused and awaiting resume. */
function awaitingResumeLine(record: StatusFacts): string {
	const how = record.terminalStatus === "quit" ? "quit · paused · awaiting resume" : "paused · awaiting resume";
	return `${label(record)} ${how}. Resume it with { action: "resume", id: "${record.childId}", message? }.${wakeFailureText(record)}`;
}

function wakeFailedLine(record: StatusFacts): string {
	return `${label(record)} keeps results its wake could not deliver. Resume it with { action: "resume", id: "${record.childId}", message? }.${wakeFailureText(record)}`;
}

function statusLines(record: StatusFacts): string[] {
	if (isReleased(record)) return [releasedLine(record)];
	if (stoppedAs(record)) return [awaitingResumeLine(record)];
	return currentWakeFailure(record) ? [wakeFailedLine(record)] : [];
}

/**
 * Whether the child `id` names was stopped so that it waits for a resume: paused, quit, or its last wake failed. A
 * released child is not: it wakes by itself.
 */
export function subagentChildStoppedForResume(ctx: ExtensionContext, id: string): boolean {
	const resolved = resolveRecord(ownedRecords(ctx), id);
	if (typeof resolved !== "object" || isReleased(resolved)) return false;
	return stoppedAs(resolved) !== undefined || currentWakeFailure(resolved) !== undefined;
}

/** What a wait for `id` that names no task or subagent of this session answers: the ids a wait takes. */
export function unknownSubagentWaitTarget(id: string | undefined): string {
	return `${id === undefined ? "A wait needs an id." : `No task or subagent ${JSON.stringify(id)} in this session.`} A wait takes the task id a launch or resume returned (it starts with task-), a child id <runId>:<index>, a subagent's Intercom name, or the run id of a run that launched one subagent; subagent({ action: "status" }) lists this session's subagents.`;
}

/**
 * The task a `wait` for `id` observes: `id` itself when the task host knows it, else the latest task of the child this
 * session launched that `id` names as `status` and `resume` take it (child id, Intercom name, the path `status` lists it
 * under, or a run that launched only that child). The latest task this task owner admitted for the child is that task,
 * settled or evicted since, also before the child's first record is saved: a resumed attempt can finish before its record
 * is saved, and no record an earlier process or task owner saved is newer, whatever task number it reused. Otherwise the task the child's records saved is, only while
 * this task host keeps it as that child's attempt: task numbers restart in each process, so a saved one can name another
 * child's task here, kept or evicted. A task id stays that exact task: one this session's records gave a child, which this
 * task host no longer knows (as after a reopen), is not taken for the child, and says how to wait for the child instead. A
 * run that launched several children gives the message that lists them, and a child with no task here says where it
 * stands.
 */
export function subagentWaitTaskId(ctx: ExtensionContext, rawId: string): string | { readonly error: string } {
	// Every lookup below reads the same id: a child id, name or task id with spaces around it names what it would without.
	const id = rawId.trim();
	const host = ctx.getAgentTaskHost?.();
	const known = host?.resolveTask(id as TaskId);
	if (known !== undefined && (known.ok || known.error.code !== "UnknownTask")) return id;
	const owned = ownedRecords(ctx);
	const index = ownedRecordIndex(owned);
	index.earlierChildren ??= childrenOfEarlierTasks(ctx, owned);
	const ranAs = index.byTask.get(id)?.childId ?? index.earlierChildren.get(id);
	if (ranAs !== undefined && host !== undefined) {
		const child = owned.get(ranAs);
		return {
			error: `Task ${JSON.stringify(id)}${child ? ` of ${label(child)}` : ""} is no longer in this session's task host, so there is nothing to wait for on it. To wait for the subagent's latest task, wait by its child id: subagent({ action: "wait", id: "${ranAs}" }).`,
		};
	}
	const owner = subagentChildOwner(ctx).sessionId;
	const admitted = liveResumeAdmissions(ctx, owner, true);
	// This owner's latest admission of each child names it by its ids too, evicted or not yet saved, and no record an
	// earlier owner saved names a newer task, whatever number it reused.
	if (host !== undefined)
		for (const child of latestSubagentAdmissions(host, owner)) admitted.set(child.childId, child);
	const found = resolveRecord<OwnedChild | AdmittedSubagentChild>(owned, id, admitted);
	if (typeof found === "string") return { error: found };
	if (found === undefined) return id;
	if ("ownerSessionId" in found) return found.taskId;
	// A saved task number can name another child's task here: it is the child's only as an attempt this host keeps of it.
	if (found.taskId !== undefined && attemptKeptHere(host, owner, found.childId, found.taskId)) return found.taskId;
	const standing = statusLines(found);
	return {
		error:
			standing.length > 0
				? `Nothing to wait for: ${standing.join(" ")}`
				: `${label(found)} has no task in this session to wait for. subagent({ action: "status", id: "${found.childId}" }) shows where it stands.`,
	};
}

/**
 * `status` lines for the paused or quit children this session launched: the one `id` names, or every one without an
 * id. Read from the session's child records, so they survive a restart.
 */
export function subagentChildrenAwaitingResume(ctx: ExtensionContext, id?: string): string[] {
	const records = ownedRecords(ctx);
	const failure = takeChildRecordFailure(subagentChildOwner(ctx).sessionId, id?.trim() ? id : undefined);
	// The message already names the code and the hint, and names the subagent when the failure has no child id (#5551).
	const failureLine =
		failure === undefined
			? undefined
			: failure.childId === undefined
				? failure.message
				: `Subagent ${failure.childId}: ${failure.message}`;
	if (id?.trim()) {
		// A task number more than one saved child ran as names none of them (see savedChildrenOfTask).
		const ambiguous =
			savedChildrenOfTask(records, liveResumeAdmissions(ctx, subagentChildOwner(ctx).sessionId), id.trim()).length >
			1;
		const resolved = ambiguous ? undefined : resolveRecord(records, id);
		return [...(typeof resolved === "object" ? statusLines(resolved) : []), ...(failureLine ? [failureLine] : [])];
	}
	return [...[...records.values()].flatMap(statusLines), ...(failureLine ? [failureLine] : [])];
}

/**
 * `subagent({ action: "pause" | "resume" | "quit" })` for the children this session launched. `signal` is the calling
 * turn's: when it is interrupted, the call answers at once instead of waiting for the children (#5485).
 */
export function controlSubagentChildren(
	deps: SubagentChildRestoreDeps,
	ctx: ExtensionContext,
	request: SubagentRunControlRequest,
	signal?: AbortSignal,
): Promise<SubagentToolResult> {
	if (request.all && request.id)
		return Promise.resolve(errorResult(request.action, "Pass either id or all: true, not both."));
	if (!request.all && !request.id?.trim() && request.action !== "resume")
		return Promise.resolve(errorResult(request.action, `${request.action} needs the id of a child, or all: true.`));
	// The session's own API, before it is sealed to the child records' writer: a moved resume reports through it.
	const notify = "sendMessage" in deps.pi ? (deps.pi as Pick<ExtensionAPI, "sendMessage">) : undefined;
	const owner = subagentChildOwnerOperations(deps.pi, ctx);
	deps = { ...deps, pi: owner.pi };
	ctx = owner.ctx;
	if (request.action === "resume") return resumeChild(deps, ctx, request, signal, notify);
	const action = request.action;
	// A child that does not stop yet keeps its stop waiting: the interrupted turn ends, and the stop goes on.
	let worktreeNotice = "";
	const stopping = stopChildren(deps, ctx, { ...request, action }, () => {
		worktreeNotice = " Any worktree cleanup continues in the background.";
	});
	return unlessInterrupted(stopping, signal).then((result) =>
		result === INTERRUPTED
			? errorResult(
					action,
					`Interrupted before ${action} finished: the stop was requested and goes on.${worktreeNotice} subagent({ action: "status"${request.id ? `, id: "${request.id}"` : ""} }) shows where ${request.id ? "the child stands" : "each child stands"}.`,
				)
			: result,
	);
}

export function canOwnSubagentChildren(ctx: ExtensionContext): boolean {
	return !isSubagentChildSession(ctx) || ctx.subagentPolicy?.fanoutAuthorized === true;
}

/**
 * Recovery, when a session is opened at startup or by resume, of the paused and quit children it launched, as
 * `resumeInFlight` selects: `ask` confirms once and lists them, `auto` resumes them, and each resumes through the
 * `resume` action.
 * It never throws: a failure is reported as a warning, and `isCurrent` ends it once the session it began in is gone.
 */
export async function resumeAwaitingSubagentChildren(
	deps: SubagentChildRestoreDeps,
	ctx: ExtensionContext,
	mode: ResumeInFlight,
	isCurrent: () => boolean,
): Promise<void> {
	if (mode === "never" || ctx.isPresentationOnly === true) return;
	if (!canOwnSubagentChildren(ctx)) return;
	if (mode === "ask" && (ctx.hasUI === false || typeof ctx.ui?.confirm !== "function")) return;
	const notify = (message: string, type: "info" | "warning"): void => {
		try {
			ctx.ui?.notify?.(message, type);
		} catch {
			return;
		}
	};
	try {
		const awaiting = [...ownedRecords(ctx).values()].filter(stoppedAs);
		if (awaiting.length === 0) return;
		const writer = subagentChildOwnerOperations(deps.pi, ctx).pi;
		const { tripped } = await beginSubagentRecoveryLifecycle(ctx.sessionManager, writer, { hasRecoveryWork: true });
		if (tripped || !isCurrent()) return;
		if (
			mode === "ask" &&
			!(await ctx.ui.confirm(
				"Resume interrupted subagents?",
				`${awaiting.length} interrupted subagent(s) can resume from their own sessions:\n${awaiting.map((record) => `- ${label(record)}`).join("\n")}\nResume now? Choose No to leave them awaiting resume; resume one later with subagent({ action: "resume", id }).`,
			))
		)
			return;
		for (const record of awaiting) {
			if (!isCurrent()) return;
			const result = await controlSubagentChildren(deps, ctx, {
				action: "resume",
				id: record.childId,
				reason: "session-restore",
			});
			notify(
				result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
				result.isError ? "warning" : "info",
			);
		}
	} catch (error) {
		if (!isCurrent()) return;
		notify(
			`Subagent startup resume failed: ${String(error)}. Use subagent({ action: "resume", id }) to retry.`,
			"warning",
		);
	}
}
