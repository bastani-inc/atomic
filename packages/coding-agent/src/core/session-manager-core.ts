import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isProxy } from "node:util/types";
import { getCurrentSystemMessage } from "@bastani/atomic-ai";
import { recordsStrictToolLimits } from "@bastani/atomic-ai/api/strict-tool-limits";
import type { ImageContent, Message, SystemMessage, TextContent, Usage } from "@bastani/atomic-ai/compat";
import { getAgentDir } from "../config.js";
import { yieldToEventLoop } from "../utils/event-loop.ts";
import { pathExists } from "../utils/path-exists.ts";
import { createSessionCwdMatcherAsync, normalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import type { VerbatimCompactionDetails } from "./compaction/compaction-types.js";
import { forkContextPath, includeNamedForkOutputs } from "./fork-context-path.js";
import type { BashExecutionMessage, CustomMessage } from "./messages.ts";
import {
	type LiveAppendRecovery,
	postgresAppendRetryableFailure,
	SessionAppendRecovery,
} from "./session-append-recovery.js";
import { SessionHistoryIndex } from "./session-history-index.ts";
import {
	noteOpenedInProcess,
	openInProcess,
	SessionMovedError,
	sessionFileKey,
	storeSessionKey,
} from "./session-in-process-writers.ts";
import { appendFailureWroteNothing } from "./session-manager-append-errors.ts";
import { createBranchedSessionState } from "./session-manager-archive.ts";
import { classifiedWorkflowMetadata } from "./session-manager-classification.ts";
import {
	createBranchSummaryEntry,
	createCompactionEntry,
	createContextEditEntry,
	createCustomEntry,
	createCustomMessageEntry,
	createLabelEntry,
	createMessageEntry,
	createModelChangeEntry,
	createSessionFilePath,
	createSessionHeader,
	createSessionInfoEntry,
	createSessionSummaryEntry,
	createThinkingLevelChangeEntry,
	getEntriesWithoutHeader,
} from "./session-manager-entries.ts";
import { SessionDeletedError, SessionEntryError } from "./session-manager-errors.js";
import {
	buildContextEntries,
	buildSessionIndex,
	buildSessionProjection,
	buildSessionTree,
	collectContextEdits,
	extendModelProjection,
	getBranchPath,
	getLatestCompactionBoundaryEntry,
	isLeafMoveEntry,
	LEAF_MOVE_ENTRY_TYPE,
} from "./session-manager-history.ts";
import { listProjectSessions } from "./session-manager-list.ts";
import { getDefaultSessionDirPath, getLegacySessionDirFor, getLegacySessionDirPath } from "./session-manager-paths.ts";
import type {
	BranchSummaryEntry,
	ContextEditEntry,
	FileEntry,
	LatestBranchSetting,
	LatestBranchSettings,
	ModelChangeEntry,
	ModelFallbackRecord,
	NewSessionOptions,
	SessionContext,
	SessionEntry,
	SessionHeader,
	SessionHistoryRevision,
	SessionInfo,
	SessionListProgress,
	SessionNameState,
	SessionOpenOptions,
	SessionProjection,
	SessionTreeNode,
	ThinkingLevelChangeEntry,
	UsageEntry,
} from "./session-manager-types.ts";
import {
	assertValidSessionId,
	createSessionId,
	generateId,
	validateSessionFileEntries,
} from "./session-manager-validation.ts";
import * as sessionOpenMarkers from "./session-open-markers.js";
import {
	assertSessionNotOpenElsewhere,
	holdSessionOpenMarker,
	sessionOpenProcessMarker,
} from "./session-open-markers.js";
import { listSessionStore } from "./session-store-list.js";
import {
	assertSessionBlobStore,
	copySessionBlobs,
	sessionBlobHashes,
	storeInlineToolOutputs,
	storeSessionBlobs,
	TOOL_OUTPUT_ENTRY_TYPE,
	type ToolOutputReference,
	takeInlineToolOutput,
	takeInlineToolOutputEntry,
} from "./session-tool-output.ts";
import { applySessionImport, planSessionImport } from "./session-transfer.ts";
import { isLegacySnapshotEntry, type LegacySqlSweepResult, tombstoneLegacyEntry } from "./snapshots/legacy-cleanup.js";
import {
	isStorageTransientError,
	SessionBlobError,
	type StorageFailureCause,
	StorageRollbackError,
} from "./storage/errors.js";
import { type ChatRecordOwner, chatEpoch, type SessionChatRecords } from "./storage/session/chat-records.js";
import { ChildCatalog } from "./storage/session/child-catalog.js";
import { validateSessionEntryStructure } from "./storage/session/entry-structure.js";
import {
	SessionConflictError,
	SessionExistsError,
	SessionFormatVersionError,
	SessionIdMismatchError,
	type SessionJsonValue,
	SessionNotFoundError,
	StorageUnavailableError,
} from "./storage/session/errors.js";
import { createForkArchive } from "./storage/session/fork-archive.js";
import { exactDirectoryRelation, resolveForkStoreRelation } from "./storage/session/fork-store-relation.js";
import { forkScope } from "./storage/session/fork-store-scope.js";
import {
	earlierTranscriptCursor,
	findInSessionHistory,
	firstHistoryCursor,
	historyChunks,
	historyPages,
	type SessionHistorySource,
} from "./storage/session/history-pages.js";
import { bindSessionFile, JsonlSessionStore, withForkFileWindow } from "./storage/session/jsonl-session-store.js";
import { SessionKeyDigests } from "./storage/session/key-digests.js";
import { MemorySessionStore, markPrivateMemorySessionStore } from "./storage/session/memory-session-store.js";
import {
	damagedHistoryWarning,
	hasDamagedHistoryLinks,
	isDetachedReceipt,
	isEarlierSessionEntry,
	prepareImportedSessionParents,
	recordedSessionBranch,
	recordedSessionParents,
	repairAppendedSessionParents,
	repairSessionParentWrites,
	type SessionParentRepair,
	warnDamagedHistoryLinks,
} from "./storage/session/parent-links.js";
import {
	ADMIT_SESSION_MANAGER_OPEN,
	OPEN_SESSION_KEEPING_READ_HOLD,
	RELEASE_SESSION_READ_HOLD,
	sqlSessionStoreOpenInfo,
} from "./storage/session/session-open-fence.js";
import {
	addEntryToHistoryTotals,
	EMPTY_SESSION_HISTORY_TOTALS,
	readSessionRange,
	recoveryWitnessesOf,
	sessionResumeOf,
	updateWorkflowStarts,
	witnessedIn,
} from "./storage/session/session-resume.js";
import { findMostRecentResumable, isBetterMostRecentCandidate } from "./storage/session/session-summary.js";
import type {
	BuiltInSessionStore,
	OversizedSessionEntry,
	SessionBlob,
	SessionForkRow,
	SessionForkStream,
	SessionHistoryPage,
	SessionHistoryReadOptions,
	SessionHistoryTotals,
	SessionRecordHeader,
	SessionRecoveryState,
	SessionResume,
	SessionResumeRetainedSetting,
	SessionSnapshot,
	SessionStore,
	SessionStoredEntry,
	SessionWriteResult,
} from "./storage/session/types.js";
import { SESSION_HISTORY_PAGE_ENTRIES, SESSION_HISTORY_SCAN_ENTRIES } from "./storage/session/types.js";
import {
	type AssistantAnswer,
	archivedAnswerAt,
	lastBranchAnswer,
	savedWindowAnswer,
} from "./storage/session/window-answer.js";
import { isStorageTransferError, writeChunksAtomically } from "./storage/transfer-files.js";
import { carryCompletionEvidence, shareCompletionEvidence } from "./tasks/reopened-completion.js";
import { carriedTransformedPrompt, type SystemMessageWithTransformedPrompt } from "./transformed-system-prompt.ts";

/** How many times one append reads the store's new tail and tries again before its failure stands (#4970). */
const MAX_APPEND_RECONCILES = 3;

/**
 * The folder to continue `cwd`'s most recent session in: `directory`, or the folder earlier versions gave `cwd` when
 * `directory` is its default folder and the earlier one holds a more recent session (#7101).
 */
async function continueFolder(directory: string, cwd: string, includeInternal: boolean | undefined): Promise<string> {
	const earlier = getLegacySessionDirFor(directory, cwd);
	if (earlier === undefined) return directory;
	const query = { cwd: resolvePath(cwd), includeInternal };
	const mostRecentIn = async (folder: string) => {
		if (!(await pathExists(folder))) return undefined;
		const store = await JsonlSessionStore.open(folder, {
			exactDirectory: true,
			scanExisting: false,
			createDirectory: false,
		});
		try {
			return await findMostRecentResumable(store, query);
		} finally {
			await store.close();
		}
	};
	const older = await mostRecentIn(earlier);
	return older !== undefined && isBetterMostRecentCandidate(older, await mostRecentIn(directory), true)
		? earlier
		: directory;
}

/**
 * Entries a session writes while it is set up that nothing outside the session waits on: its model and thinking
 * level, and its name. {@link SessionManager.holdStartWrites} writes them with the next other append, such as the
 * Intercom id the session registers under, which Intercom announces once it is saved, or when setup ends, instead of
 * one store write each.
 */
function isStartEntry(entry: SessionEntry): boolean {
	return (
		entry.type === "model_change" ||
		entry.type === "thinking_level_change" ||
		entry.type === "session_info" ||
		(entry.type === "custom" && entry.customType === "subagent-depth")
	);
}

function isReversibleTurnEntry(entry: SessionEntry): boolean {
	if (entry.type === "message" || entry.type === "custom_message") return true;
	return (
		entry.type === "custom" &&
		entry.customType !== "subagent-child" &&
		entry.customType !== "workflow.run.start" &&
		entry.customType !== "workflow.run.end"
	);
}

/** @internal Callbacks bound to an entry staged inside {@link TurnWriteHold}. */
export interface TurnWriteCallbacks {
	readonly onCommit?: (entryId: string) => void;
	readonly onRollback?: (error: unknown) => void;
}

/** @internal Callbacks for a public notification deferred behind a pending turn batch. */
export interface TurnNotificationCallbacks {
	readonly onCommit?: () => void;
	readonly onRollback?: (error: unknown) => void;
}

/** @internal Result of an explicitly opted-in staged turn append. */
export interface StagedTurnAppendResult {
	readonly entryId: string;
	readonly staged: boolean;
}

/** @internal Scoped write-batching capability for a turn's explicitly opted-in internal pre-request entries. */
export interface TurnWriteHold {
	stageSystemMessage(
		message: SystemMessage,
		options: { readonly queuedMessageId?: string } | undefined,
		callbacks: TurnWriteCallbacks,
	): Promise<StagedTurnAppendResult>;
	stageCustomEntry<T = SessionJsonValue>(
		customType: string,
		data: T | undefined,
		callbacks: TurnWriteCallbacks,
	): Promise<StagedTurnAppendResult>;
	stageCustomMessageEntry<T = SessionJsonValue>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details: T | undefined,
		excludeFromContext: boolean | undefined,
		stageAdmissionKey: string | undefined,
		callbacks: TurnWriteCallbacks,
	): Promise<StagedTurnAppendResult>;
	deferNotification(callbacks: TurnNotificationCallbacks): boolean;
	flush(): Promise<void>;
}

interface TurnWriteCheckpoint {
	readonly fileEntriesLength: number;
	readonly leafId: string | null;
	readonly lastEntryId: string | null;
	readonly projectedEdits: { leafId: string | null; visible: boolean } | undefined;
}

interface TurnWriteFlushCallbacks {
	readonly onCommit: Array<() => void>;
	readonly onRollback: Array<(error: unknown) => void>;
}

interface TurnStageRequest {
	readonly hold: TurnWriteBatch;
	readonly kind: "system_message" | "custom_entry" | "custom_message";
	readonly callbacks: TurnWriteCallbacks;
	staged: boolean;
}

interface TurnWriteBatch {
	readonly store: SessionStore;
	readonly sessionId: string;
	readonly entries: SessionEntry[];
	fromSeq: number;
	epoch?: string | undefined;
	checkpoint?: TurnWriteCheckpoint;
	readonly onCommit: Array<() => void>;
	readonly onRollback: Array<(error: unknown) => void>;
	inFlight?: TurnWriteFlushCallbacks;
}

/** The start entries of one session that a {@link SessionManager.holdStartWrites} hold has not written yet. */
interface StartWrites {
	readonly store: SessionStore;
	readonly sessionId: string;
	readonly entries: SessionEntry[];
	/** The session's stored seq and history generation when the first of `entries` was held. */
	fromSeq: number;
	epoch?: string | undefined;
}

async function resolveSessionStore(cwd: string): Promise<SessionStore> {
	// Selection loads settings and tools, which depend on the completed session module.
	return (await import("./session-storage.js")).resolveSessionStore(cwd);
}

type SelectedWindow = SessionResume & {
	readonly priorAnswer?: AssistantAnswer;
	readonly archiveOnlyEpoch?: true;
	readonly childArchive?: ChildCatalog;
};
type OpenedSession = ({ readonly resume: SelectedWindow } | { readonly snapshot: SessionSnapshot }) & {
	readonly revision?: string;
	readonly openOptions?: SessionOpenOptions;
};
interface OpenedSessionFence {
	readonly revision: string;
	readonly openOptions?: SessionOpenOptions;
	reload(): Promise<void>;
}
const openedSessionFences = new WeakMap<SessionManager, OpenedSessionFence>();

/**
 * How long a read's open mark is kept for the admission that follows, and how fresh, by the database's clock, the
 * admission needs that mark to take it over without a put: a quarter of the time after which another host stops
 * counting a mark whose heartbeat stopped.
 */
const READ_HOLD_WINDOW_MS = 15_000;

/** The open-mark hold of a read, kept for the admission that follows (see `OPEN_SESSION_KEEPING_READ_HOLD`). */
interface KeptReadHold {
	/** `performance.now()` just before the read's mark was put: never later than its put. */
	readonly startedMono: number;
	/** `Date.now()` at the same moment. */
	readonly startedWall: number;
	readonly release: () => Promise<void>;
}
interface PendingReadHold extends KeptReadHold {
	readonly store: SessionStore;
	readonly sessionId: string;
	readonly agentDir: string;
	readonly deadline: ReturnType<typeof setTimeout>;
}

/**
 * Whether the read's put of `hold` is younger than {@link READ_HOLD_WINDOW_MS} by both the monotonic clock and the wall
 * clock. Only a filter: an older hold is not worth the admission's check, which the database's clock decides.
 */
function readHoldInWindow(hold: KeptReadHold): boolean {
	const mono = performance.now() - hold.startedMono;
	const wall = Date.now() - hold.startedWall;
	return mono >= 0 && mono < READ_HOLD_WINDOW_MS && wall >= 0 && wall < READ_HOLD_WINDOW_MS;
}
const pendingReadHolds = new WeakMap<SessionManager, PendingReadHold>();
/** A read hold's release that runs (its deadline's): a later release waits for it before its store closes. */
const releasingReadHolds = new WeakMap<SessionManager, Promise<void>>();

/** Takes `manager`'s pending read hold, if it has one, so that nothing else releases it. */
function takePendingReadHold(manager: SessionManager): PendingReadHold | undefined {
	const pending = pendingReadHolds.get(manager);
	if (pending === undefined) return undefined;
	pendingReadHolds.delete(manager);
	clearTimeout(pending.deadline);
	return pending;
}

/**
 * Releases the read's open-mark hold that `manager` kept for its admission, or waits for that release when it already
 * runs. A resume that stops before the admission calls it before it closes the store: a release on a closed store
 * cannot remove the mark.
 */
function releaseReadHold(manager: SessionManager): Promise<void> {
	const pending = takePendingReadHold(manager);
	if (pending === undefined) return releasingReadHolds.get(manager) ?? Promise.resolve();
	const releasing = pending.release().finally(() => {
		if (releasingReadHolds.get(manager) === releasing) releasingReadHolds.delete(manager);
	});
	releasingReadHolds.set(manager, releasing);
	return releasing;
}

/** What a read that keeps its open-mark hold for the admission fills in: see `OPEN_SESSION_KEEPING_READ_HOLD`. */
interface ReadHoldKeeper {
	readonly agentDir: string;
	hold?: KeptReadHold;
}

/** Whether this build's `session-open-markers` module acquires markers (see {@link acquireOpenMarkerIfAvailable}). */
function openMarkerAcquireAvailable(): boolean {
	return (
		(sessionOpenMarkers as Partial<Pick<typeof sessionOpenMarkers, "acquireSessionOpenMarker">>)
			.acquireSessionOpenMarker !== undefined
	);
}

/** Acquires and awaits the open marker when this build's `session-open-markers` module provides it (safe across in-place updates). */
function acquireOpenMarkerIfAvailable(
	sessionId: string,
	options: { readonly store?: SessionStore; readonly agentDir?: string },
): Promise<() => Promise<void>> {
	const acquire = (sessionOpenMarkers as Partial<Pick<typeof sessionOpenMarkers, "acquireSessionOpenMarker">>)
		.acquireSessionOpenMarker;
	return acquire === undefined ? Promise.resolve(async () => {}) : acquire(sessionId, options);
}
interface SessionOpenHold {
	count: number;
	marker?: { readonly sessionId: string; readonly store: SessionStore; readonly release: () => Promise<void> };
}

/**
 * The session manager's own save of a changed display name; see `SessionManager[saveSessionNameIfChanged]`. A global
 * symbol, which callers look up by its key instead of importing it: a process updated in place keeps the session
 * manager module it already loaded, which has neither this export nor the method, and its callers then save every name.
 */
const saveSessionNameIfChanged = Symbol.for("@bastani/atomic/session-manager/save-session-name-if-changed@1");

/**
 * The session manager's own count of changes to its tree; see `SessionManager[sessionChangeVersion]`. Not part of the
 * SDK: built-in extensions that keep something they read from the session look it up by this global symbol's key.
 */
const sessionChangeVersion = Symbol.for("@bastani/atomic/session-manager/change-version@1");

/**
 * Read-only view of the session manager's active branch maintained by {@link SessionHistoryIndex}; see
 * `SessionManager[sessionActiveBranch]`. Not part of the SDK: internal readers that follow a growing branch look it up
 * by this global symbol's key instead of copying the branch array on every read.
 */
const sessionActiveBranch = Symbol.for("@bastani/atomic/session-manager/active-branch@1");

async function withPriorAnswer(store: SessionStore, resume: SelectedWindow): Promise<SelectedWindow> {
	const selected = resume.deferredChildren
		? await (await import("./storage/session/child-reader.js")).resolveDeferredChildren(store, resume)
		: resume;
	return Object.hasOwn(resume, "priorAnswer")
		? selected
		: { ...selected, priorAnswer: await savedWindowAnswer(store, selected) };
}
async function readStoredSession(
	store: SessionStore,
	sessionId: string,
	options: { readonly history?: "tail"; readonly leafId?: string } | undefined,
): Promise<{ resume: SelectedWindow; readonly revision?: string; readonly openOptions?: SessionOpenOptions }>;
async function readStoredSession(
	store: SessionStore,
	sessionId: string,
	options: SessionOpenOptions | undefined,
	keep?: ReadHoldKeeper,
): Promise<OpenedSession>;
async function readStoredSession(
	store: SessionStore,
	sessionId: string,
	options: SessionOpenOptions | undefined,
	keep?: ReadHoldKeeper,
): Promise<OpenedSession> {
	const info = sqlSessionStoreOpenInfo(store);
	const read = async (): Promise<OpenedSession> => {
		// Kept for older SDK callers until the remaining built-in consumers have migrated to archive pages.
		const result: OpenedSession =
			options?.history === "full"
				? { snapshot: await store.load(sessionId) }
				: !store.readResume || !store.readRange
					? {
							resume: await (await import("./storage/session/snapshot-history.js")).snapshotWindow(
								store,
								sessionId,
								options?.leafId,
								undefined,
								undefined,
								isProxy,
							),
						}
					: {
							resume: await withPriorAnswer(
								store,
								await store.readResume(sessionId, options?.leafId, { deferChildRecords: true }),
							),
						};
		const revision = info === undefined ? undefined : await info.readRevision(sessionId);
		return {
			...result,
			...(revision === undefined ? {} : { revision }),
			...(options === undefined ? {} : { openOptions: options }),
		};
	};
	if (store.openMarkers === undefined || info?.isReadOnly === true) return read();
	// Fence the read against concurrent tool-output trims: the open marker commits before any entry is read (waiting
	// for an active trim batch on this session or any sharing parent to finish) and blocks new trims while reading.
	// A hold is kept only where this build acquires the mark itself, not where an in-place update left no acquire.
	const keeping = keep !== undefined && openMarkerAcquireAvailable();
	const startedMono = performance.now();
	const startedWall = Date.now();
	const release = await acquireOpenMarkerIfAvailable(
		sessionId,
		keep === undefined ? { store } : { store, agentDir: keep.agentDir },
	);
	let kept = false;
	try {
		const opened = await read();
		if (keeping) {
			// The hold goes on to the admission that follows, which takes the mark over (ADMIT_SESSION_MANAGER_OPEN).
			keep.hold = { startedMono, startedWall, release };
			kept = true;
		}
		return opened;
	} finally {
		if (!kept) await release();
	}
}

async function openSessionFileWindow(path: string, cwd: string | undefined, options?: SessionOpenOptions) {
	const store = await JsonlSessionStore.open(dirname(path), { exactDirectory: true, scanExisting: false });
	let id: string;
	try {
		id = (await store.readHeaderFile(path)).id;
	} catch (error) {
		if (!(error instanceof StorageUnavailableError) || (error.cause as NodeJS.ErrnoException).code !== "ENOENT")
			throw error;
		const { type: _type, ...header } = createSessionHeader(createSessionId(), resolvePath(cwd ?? process.cwd()));
		await store.create(header, [], path);
		id = header.id;
	}
	store[bindSessionFile](id, path);
	return { store, opened: await readStoredSession(store, id, options) };
}

function openedHeader(opened: OpenedSession): SessionRecordHeader {
	return "snapshot" in opened ? opened.snapshot.header : opened.resume.header;
}

/** A saved file being forked: any position of the same open file, its window when asked for, and a check that it
 * did not change. */
interface ExportedSource {
	readonly id: string;
	readonly history: SessionHistorySource;
	readonly file: {
		readonly epoch: string;
		readonly lastSeq: number;
		readonly legacy: boolean;
		findEntrySeq(id: string): Promise<number | undefined>;
		window(): Promise<SessionResume>;
		unchanged(): Promise<void>;
	};
}

/** The window copy for a destination proven to be another collection, without its inline outputs. */
interface ExportedWindow {
	readonly entries: SessionEntry[];
	/** Each inline output by hash: how to read its receipt again when the output is stored. */
	readonly outputs: ReadonlyMap<string, () => Promise<SessionEntry>>;
}

/** The one entry at `seq` of the saved file, upgraded when the file is legacy: never a page or the whole file. */
async function readExportedEntry(source: ExportedSource, seq: number, id?: string): Promise<SessionEntry> {
	const range = await source.history.readRange!(source.id, seq, seq, source.file.epoch);
	const entry = range.entries[0];
	if (
		!entry ||
		range.entries.length !== 1 ||
		range.startSeq !== seq ||
		range.epoch !== source.file.epoch ||
		(id !== undefined && entry.id !== id)
	)
		throw new SessionConflictError(source.id, seq, range.lastSeq);
	return entry;
}

async function exportedWindow(source: ExportedSource): Promise<ExportedWindow> {
	const { history, id } = source;
	const window = await source.file.window();
	const held = [...window.state.filter(({ onBranch }) => onBranch), ...window.branch].sort((a, b) => a.seq - b.seq);
	const archived = new Map<string, OversizedSessionEntry>();
	const path = await includeNamedForkOutputs(
		forkContextPath(
			held.map(({ entry }) => entry),
			id,
		),
		history,
		id,
		window.leafId,
		window.epoch,
		window.lastSeq,
		"session",
		archived,
		window.damagedHistoryLinks ? window.branch.at(-1)?.seq : undefined,
	);
	const entries: SessionEntry[] = [];
	const outputs = new Map<string, () => Promise<SessionEntry>>();
	// Built outside the loop: a closure made beside `receipt` would share its scope and keep every receipt read.
	const inWindow = (receipt: SessionEntry) => async () => receipt;
	const readAgain = (seq: number, receiptId: string) => () => readExportedEntry(source, seq, receiptId);
	for (const entry of path) {
		const at =
			entry.type === "custom" && entry.customType === TOOL_OUTPUT_ENTRY_TYPE
				? archived.get(entry.id)?.seq
				: undefined;
		// A named output from outside the window is read here by its position, one receipt at a time.
		const receipt = at === undefined ? entry : await readExportedEntry(source, at, entry.id);
		const taken = takeInlineToolOutputEntry(receipt, id);
		if (taken && !outputs.has(taken.hash))
			outputs.set(taken.hash, at === undefined ? inWindow(receipt) : readAgain(at, entry.id));
		entries.push(taken?.entry ?? receipt);
	}
	return { entries, outputs };
}

/** Every row of the saved file in append order, as main copied it: sibling branches, labels and leaf moves unchanged,
 * a legacy file upgraded entry by entry, and each inline output taken out of its receipt as the copy reaches it,
 * recorded by position in `outputs`. Other rows over a page keep their original bytes. `finish` runs after the last
 * row, before the destination publishes the child. */
function exportedSessionStream(
	source: ExportedSource,
	outputs: Map<string, number>,
	finish: () => Promise<void>,
): SessionForkStream {
	const { history, id, file } = source;
	return {
		kind: "complete-session",
		async *read(_reader, hasWritten) {
			const { forkSeedFields } = await import("./storage/session/chunked-resume-projection.js");
			for await (const { items } of historyPages(history, id, file.epoch, file.lastSeq, {
				pageEntries: SESSION_HISTORY_SCAN_ENTRIES,
			}))
				for (const item of items) {
					let row: SessionForkRow =
						"entry" in item
							? { entry: item.entry }
							: file.legacy
								? { entry: await readExportedEntry(source, item.seq) }
								: {
										...(await forkSeedFields(() => historyChunks(history, id, file.epoch, item, {}))),
										reference: item,
									};
					if (row.entry.type === "custom" && row.entry.customType === TOOL_OUTPUT_ENTRY_TYPE) {
						const receipt = row.reference ? await readExportedEntry(source, item.seq, row.entry.id) : row.entry;
						const taken = takeInlineToolOutputEntry(receipt, id);
						if (taken) {
							if (!outputs.has(taken.hash)) outputs.set(taken.hash, item.seq);
							row = { entry: taken.entry };
						}
					}
					const { parentId } = row.entry;
					if (
						parentId !== null &&
						parentId !== row.entry.id &&
						isDetachedReceipt(row.entry) &&
						!(await hasWritten(parentId))
					) {
						const parent = await file.findEntrySeq(parentId);
						if (parent !== undefined && parent > item.seq) row = { ...row, parentRecordedLater: true };
					}
					yield row;
				}
			await finish();
		},
	};
}

/** A custom entry written with a message, in the same store write (see `SessionManager.appendWithMessage`). */
export interface MessageCompanionEntry {
	readonly customType: string;
	readonly data?: SessionJsonValue;
}

/** Private host/builtin bridge, not re-exported by session-manager or the SDK. */
export let appendOwnedSubagentChildRecord: (
	manager: SessionManager,
	ownerId: string,
	data: { readonly childId?: string; readonly owner?: { readonly sessionId?: string } },
	live: () => boolean,
) => Promise<void>;

// A child factory and its host can load independent SDK copies. Their constructors are not
// interchangeable, but both can identify the physical header without calling virtual host methods.
const forkGeneration = Symbol.for("atomic.session-manager/fork-generation@1");

/** @internal Read only the native manager's local generation. Unknown/virtual hosts have no receipt. */
export function physicalForkHeader(manager: SessionManager): SessionHeader | undefined {
	if (isProxy(manager)) return undefined;
	const prototype: object | null = Object.getPrototypeOf(manager);
	const read = prototype && !isProxy(prototype) && Object.getOwnPropertyDescriptor(prototype, forkGeneration)?.value;
	return typeof read === "function" ? read.call(manager) : undefined;
}

/** Whether `branch` is a gap-free active path all the way from a root entry (`parentId === null`) to `leafId`. */
function isRootCompleteBranch(branch: readonly SessionEntry[], leafId: string | null): boolean {
	if (leafId === null || branch.length === 0) return false;
	if (branch[0]!.parentId !== null || branch.at(-1)!.id !== leafId) return false;
	for (let index = 1; index < branch.length; index++) {
		if (branch[index]!.parentId !== branch[index - 1]!.id) return false;
	}
	return true;
}

/**
 * Lowest sequence position from which a reopened manager can vouch for one setting axis (`model_change` or
 * `thinking_level_change`): `1` means the entire active branch is covered (either via full history, an older/custom
 * store omitting `retainedSettings`, confirmed absence, or a verified retained setting before the window); `tailFrom`
 * covers the contiguous active-branch tail; `lastSeq + 1` fails closed when the store explicitly reports `not-held` or
 * contradicts the returned entries.
 */
function vouchedFromForResumeAxis(
	entryType: "model_change" | "thinking_level_change",
	retained: SessionResumeRetainedSetting | undefined,
	path: readonly SessionStoredEntry[],
	leafId: string | null,
	hasFullHistory: boolean,
	lastSeq: number,
	tailFrom: number,
): number {
	if (leafId === null) return 1;
	if (hasFullHistory && retained?.status !== "not-held") return 1;
	if (retained === undefined) return 1;
	if (retained.status === "not-held") return lastSeq + 1;
	if (retained.status === "none") {
		return path.some(({ entry }) => entry.type === entryType) ? lastSeq + 1 : 1;
	}
	const { seq } = retained;
	if (!Number.isSafeInteger(seq) || seq < 1 || seq > lastSeq) return lastSeq + 1;
	let matched = false;
	for (const held of path) {
		if (held.entry.type !== entryType) continue;
		if (held.seq > seq) return lastSeq + 1;
		if (held.seq === seq) matched = true;
	}
	if (!matched) return lastSeq + 1;
	return seq < tailFrom ? 1 : tailFrom;
}

/** A model projection of the active leaf and the held history it was projected from. */
interface HeldModelProjection {
	/** How many held entries there were. */
	readonly length: number;
	readonly header: FileEntry | undefined;
	readonly leafId: string;
	readonly sessionId: string;
	readonly recovery: SessionRecoveryState | undefined;
	/** Whether a context edit on the branch changes a row its reader sees. */
	readonly visible: boolean;
	/** Entries a context edit on the branch targets. */
	readonly editedIds: ReadonlySet<string>;
	readonly projection: SessionProjection;
}

/**
 * A projection whose lists and model record are its own, so a caller's changes to them never reach the one held. The
 * messages are the session's, as a projection's messages of saved entries always were.
 */
function copyProjection(projection: SessionProjection): SessionProjection {
	return {
		...projection,
		entries: projection.entries.map((entry) => ({ ...entry, messages: entry.messages.slice() })),
		messages: projection.messages.slice(),
		model: projection.model && { ...projection.model },
	};
}

/** An in-memory session tree whose mutations await the backing store. */
export class SessionManager {
	private sessionId = "";
	private sessionFile: string | undefined;
	private sessionDir: string;
	private cwd: string;
	private store: SessionStore;
	private lastSeq = 0;
	/** Ids of entries an append of unknown outcome may have saved, that no read of the store has settled (#4970). */
	private readonly unconfirmed = new Set<string>();
	/** The open session was deleted from the store; later entries stay in memory only (#4971). */
	private deletedFromStore = false;
	/** See `[sessionChangeVersion]`. */
	private changeVersion = 0;
	/** Another writer's entries stopped an append while `appendHaltPolicy` held: appends reject with it (#5135). */
	private appendHalt: SessionConflictError | undefined;
	private appendHaltPolicy: (() => boolean) | undefined;
	private liveAppendRecovery: LiveAppendRecovery | undefined;
	private pendingAppendRecovery: SessionAppendRecovery | undefined;
	/** Live sessions on this manager, by the agent directory where each keeps its claim (#4971, #5135). */
	private readonly openHolds = new Map<string, SessionOpenHold>();
	private mutation: Promise<void> = Promise.resolve();
	/** Custom entries written with a message, in its own store write, by the message they go with. */
	private readonly messageCompanions = new WeakMap<object, () => MessageCompanionEntry | undefined>();
	private fileEntries: FileEntry[] = [];
	private byId: Map<string, SessionEntry> = new Map();
	private labelsById: Map<string, string> = new Map();
	private labelTimestampsById: Map<string, string> = new Map();
	private contextEdits = 0;
	/** Whether a retained row at this leaf differs between the transcript and model projections. */
	private projectedEdits: { leafId: string | null; visible: boolean } | undefined;
	/**
	 * The last model projection of the active leaf, to extend after appends, by the held entries it was projected from.
	 * Replacing the held entries, as a reload or a released window does, lets it go with them.
	 */
	private readonly modelProjections = new WeakMap<readonly FileEntry[], HeldModelProjection>();
	private leafId: string | null = null;
	private historyIndex = this.newHistoryIndex();
	private warnedHistoryLinksFor: string | undefined;
	private importRepairs: readonly SessionParentRepair[] = [];
	private historyRepairListener: ((repaired: readonly SessionParentRepair[]) => void) | undefined;

	private historyStartSeq = 1;
	private answerWindowStart = 1;
	private branchSettingsVouchedFrom: { model: number; thinkingLevel: number } = { model: 1, thinkingLevel: 1 };
	private priorAnswer?: AssistantAnswer;
	private childArchive = new ChildCatalog();
	private archiveOnlyEpoch = false;

	private entrySeqs = new Map<string, number>();
	private historyEpoch: string | undefined;
	private chatEpoch: string | undefined;
	private lastEntryId: string | null = null;
	private recoveryState: SessionRecoveryState = { admissionDigests: "", intercomDeliveredIds: [] };
	private admissionKeys = new SessionKeyDigests();
	private workflowStarts: Record<string, number> = {};

	private omittedTotals: SessionHistoryTotals | undefined;

	private branchLinks: ReadonlyMap<string, string> | undefined;
	private historyLoad: Promise<void> | undefined;
	/** The session this manager started, as a new session or a fork, in this process; never one it opened. */
	private startedSessionId: string | undefined;
	/** Start entries this manager holds in memory and has not written yet; see {@link holdStartWrites}. */
	private startWrites: StartWrites | undefined;
	/** Turn entries this manager holds in memory until the flushing append or pre-request flush; see {@link holdTurnWrites}. */
	private turnWrites: TurnWriteBatch | undefined;
	/** Synchronous opt-in capability set only across an explicit {@link TurnWriteHold} staged append call. */
	private activeStageRequest: TurnStageRequest | undefined;
	/**
	 * A store write of held start entries failed: they are part of the session in memory and not in the store, so every
	 * later append rejects with this failure until the manager holds another session.
	 */
	private startWriteFailure: unknown;

	private constructor(store: SessionStore, cwd: string, sessionDir: string, options?: NewSessionOptions) {
		this.store = store;
		this.cwd = resolvePath(cwd);
		this.sessionDir = normalizePath(sessionDir);
		this.start(options);
	}

	/**
	 * #5135: while `policy` holds, the first append that another writer's entries stop halts every queued and later
	 * append, which then rejects with that conflict, until {@link resumeAppends}. A run that such a conflict stopped
	 * then writes nothing more after the other writer's entries, inside that writer's turn.
	 */
	haltAppendsOnConflictWhile(policy: () => boolean): void {
		this.appendHalt = undefined;
		this.appendHaltPolicy = policy;
	}

	/** @internal Allow a live session to wait for its database until the run or session is stopped. */
	bindAppendRecovery(live: LiveAppendRecovery): void {
		this.liveAppendRecovery = live;
	}

	/** @internal Stop waiting for the database, including a write started before the agent run. */
	cancelAppendRecovery(): void {
		this.pendingAppendRecovery?.cancel();
	}

	/** The conflict that halted appends, if one did (#5135). */
	getAppendHalt(): SessionConflictError | undefined {
		return this.appendHalt;
	}

	/** Lets appends go on after the other writer's entries again (#5135). */
	resumeAppends(): void {
		this.appendHalt = undefined;
	}

	/**
	 * Runs `operation` after the mutations queued before it, once the start entries a hold still holds are written (see
	 * {@link holdStartWrites}): a mutation that is not an append may replace the session's history or store.
	 */
	private runMutation<T>(operation: () => Promise<T>): Promise<T> {
		return this.runAppend(async () => {
			await this.writeHeldStartEntries();
			await this.writeHeldTurnEntries();
			return operation();
		});
	}

	/** Runs an append after the mutations queued before it; its entries may be held, or written with held ones. */
	private runAppend<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.mutation.then(operation);
		this.mutation = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	private recordHeader(header = this.getHeader()!): SessionRecordHeader {
		const { type: _type, ...record } = header;
		return record;
	}

	private restore(snapshot: SessionSnapshot, location?: string): void {
		this.restoreHistory(snapshot.header, snapshot.entries, snapshot.lastSeq, location);
		this.historyEpoch = snapshot.epoch;
		if (hasDamagedHistoryLinks(snapshot.entries)) this.warnHistoryLinks();
	}

	private warnHistoryLinks(): void {
		if (this.warnedHistoryLinksFor === this.sessionId) return;
		this.warnedHistoryLinksFor = this.sessionId;
		warnDamagedHistoryLinks(this.sessionId);
	}

	/** A warning observed while opening the recorded history, available to SDK and RPC clients. */
	getHistoryWarning() {
		return this.warnedHistoryLinksFor === this.sessionId ? damagedHistoryWarning(this.sessionId) : undefined;
	}

	private restoreOpened(opened: OpenedSession, location?: string): void {
		if (opened.revision !== undefined) {
			const openOptions = opened.openOptions;
			openedSessionFences.set(this, {
				revision: opened.revision,
				...(openOptions === undefined ? {} : { openOptions }),
				reload: async () => {
					const fresh = await readStoredSession(this.store, this.sessionId, openOptions);
					this.restoreOpened(fresh, this.sessionFile);
				},
			});
		} else {
			openedSessionFences.delete(this);
		}
		if ("snapshot" in opened) {
			this.restore(opened.snapshot, location);
			return;
		}
		const resume = opened.resume;
		const catalog = resume.childArchive ?? new ChildCatalog();
		const archived = catalog.retire(resume.state, resume.branch);
		const state = resume.state.filter(({ entry }) => !archived.has(entry.id));
		const held = [...state, ...resume.branch].sort((a, b) => a.seq - b.seq);
		this.restoreHistory(
			resume.header,
			held.map(({ entry }) => entry),
			resume.lastSeq,
			location,
		);
		this.entrySeqs = new Map(held.map(({ seq, entry }) => [entry.id, seq]));
		this.childArchive = catalog;
		this.historyEpoch = resume.epoch;
		this.archiveOnlyEpoch = resume.archiveOnlyEpoch === true;
		this.answerWindowStart = resume.branch[0]?.seq ?? 1;
		this.priorAnswer = resume.priorAnswer;
		this.lastEntryId = resume.lastEntryId;
		const { workflowStarts, ...recovery } = resume.recovery;
		this.recoveryState = shareCompletionEvidence(resume.recovery, { ...recovery, admissionDigests: "" });
		this.workflowStarts = { ...workflowStarts };
		// An older custom store includes open workflow records in its state rows instead of their positions.
		if (workflowStarts === undefined) {
			for (const { entry, seq } of held) updateWorkflowStarts(this.workflowStarts, entry, seq);
		}
		this.admissionKeys = new SessionKeyDigests(resume.recovery.admissionDigests);
		this.historyStartSeq = held.length < resume.lastSeq ? (resume.branch[0]?.seq ?? resume.lastSeq + 1) : 1;
		if (held.length < resume.lastSeq && this.historyStartSeq === 1) this.historyStartSeq = 2;
		this.omittedTotals = held.length < resume.lastSeq ? resume.omitted : undefined;
		const path = [...state.filter((e) => e.onBranch), ...resume.branch].sort((a, b) => a.seq - b.seq);
		this.branchLinks = new Map(path.slice(1).map((held, i) => [held.entry.id, path[i]!.entry.id]));
		this.leafId = resume.leafId;
		if (!this.hasFullHistory() && this.byId.size < held.length)
			this.historyIndex.restoreBranch(
				this.leafId,
				this.byId,
				this.branchLinks,
				path.map(({ entry }) => entry),
			);
		const tailFrom = this.hasFullHistory() ? 1 : (resume.branch[0]?.seq ?? resume.lastSeq + 1);
		this.branchSettingsVouchedFrom = {
			model: vouchedFromForResumeAxis(
				"model_change",
				resume.retainedSettings?.model,
				path,
				resume.leafId,
				this.hasFullHistory(),
				resume.lastSeq,
				tailFrom,
			),
			thinkingLevel: vouchedFromForResumeAxis(
				"thinking_level_change",
				resume.retainedSettings?.thinkingLevel,
				path,
				resume.leafId,
				this.hasFullHistory(),
				resume.lastSeq,
				tailFrom,
			),
		};
		Object.assign(this.byId, { preferFullIds: !this.hasFullHistory() });
		if (resume.damagedHistoryLinks) this.warnHistoryLinks();
	}

	private restoreHistory(
		header: SessionRecordHeader,
		entries: readonly SessionEntry[],
		lastSeq: number,
		location: string | undefined,
		partial?: {
			readonly fromSeq: number;
			readonly heldState: number;
			readonly omitted: SessionHistoryTotals;
			readonly links: ReadonlyMap<string, string>;
		},
	): void {
		this.childArchive = new ChildCatalog();
		this.fileEntries = [{ type: "session", ...header }, ...entries];
		if (this.sessionId !== header.id) {
			this.warnedHistoryLinksFor = undefined;
			this.importRepairs = [];
		}
		this.sessionId = header.id;
		this.lastSeq = lastSeq;
		this.deletedFromStore = false;
		this.appendHalt = undefined;
		this.startWriteFailure = undefined;
		if (this.turnWrites !== undefined && !this.holdsCurrentSession(this.turnWrites)) {
			this.turnWrites = undefined;
		}
		this.historyStartSeq = partial?.fromSeq ?? 1;
		this.answerWindowStart = 1;
		this.branchSettingsVouchedFrom = { model: 1, thinkingLevel: 1 };
		this.priorAnswer = undefined;
		this.entrySeqs = new Map(entries.map((entry, i) => [entry.id, i + 1]));
		this.lastEntryId = entries.at(-1)?.id ?? null;
		this.historyEpoch = undefined;
		this.archiveOnlyEpoch = false;
		this.chatEpoch = chatEpoch(header);
		this.recoveryState = { admissionDigests: "", intercomDeliveredIds: [] };
		this.admissionKeys = new SessionKeyDigests();
		this.workflowStarts = {};
		for (const [i, entry] of entries.entries()) updateWorkflowStarts(this.workflowStarts, entry, i + 1);
		this.omittedTotals = partial?.omitted;
		this.branchLinks = partial?.links;
		this.historyLoad = undefined;
		this.sessionFile =
			location ?? (this.store instanceof JsonlSessionStore ? this.store.locationFor(header) : undefined);
		this._buildIndex();
		for (const [agentDir, hold] of this.openHolds) void this.syncOpenMarker(agentDir, hold);
	}

	hasFullHistory(): boolean {
		return this.historyStartSeq <= 1;
	}

	/**
	 * Load every stored entry of the session, on every branch, into this manager, which then holds the whole session in
	 * memory. Prefer `readHistory()`, which reads older entries a page at a time without keeping them, or `readEntry(id)`;
	 * Atomic itself never calls this.
	 */
	loadFullHistory(): Promise<void> {
		if (this.hasFullHistory()) return Promise.resolve();
		this.historyLoad ??= this.hydrateHistory().finally(() => {
			this.historyLoad = undefined;
		});
		return this.historyLoad;
	}

	async forEachStoredEntry(
		fromSeq: number,
		visit: (entry: SessionEntry, seq: number, held: boolean) => void,
	): Promise<number> {
		const { store, sessionId, historyEpoch } = this;
		const watermark = this.lastSeq;
		const held = new Map<number, SessionEntry>();
		for (const entry of this.getEntries()) {
			const seq = this.entrySeqs.get(entry.id);
			if (seq !== undefined) held.set(seq, entry);
		}
		for (let start = Math.max(1, fromSeq); start <= watermark; ) {
			const entry = held.get(start);
			if (entry !== undefined) {
				visit(entry, start, true);
				start++;
				continue;
			}
			let end = start;
			while (end < watermark && end - start < 4095 && !held.has(end + 1)) end++;
			const range = await readSessionRange(
				store,
				sessionId,
				start,
				end,
				this.archiveOnlyEpoch ? historyEpoch : undefined,
			);
			if (historyEpoch !== undefined && range.epoch !== historyEpoch)
				throw new SessionConflictError(sessionId, watermark, range.lastSeq);
			for (const [i, read] of range.entries.entries()) visit(read, range.seqs?.[i] ?? start + i, false);
			start = end + 1;
		}
		return watermark;
	}

	/** Iterate the stored history in append order up to the watermark at the start of the read. Stopping iteration
	 * stops further reads; none of the historical payloads are added to the live manager. */
	readHistory(options: SessionHistoryReadOptions = {}): AsyncGenerator<SessionHistoryPage, void> {
		return historyPages(this.store, this.sessionId, this.historyEpoch, this.lastSeq, options);
	}

	readHistoryChunks(
		reference: OversizedSessionEntry,
		options: { readonly offset?: number; readonly signal?: AbortSignal } = {},
	): AsyncGenerator<Uint8Array, void> {
		return historyChunks(this.store, this.sessionId, this.historyEpoch, reference, options);
	}

	private async hydrateHistory(): Promise<void> {
		const { store, sessionId, historyEpoch } = this;
		const held = new Map<number, SessionEntry>();
		await this.forEachStoredEntry(1, (entry, seq) => held.set(seq, entry));
		if (this.store !== store || this.sessionId !== sessionId || this.historyEpoch !== historyEpoch) return;
		const leafId = this.leafId;
		for (const entry of this.getEntries()) held.set(this.entrySeqs.get(entry.id)!, entry);
		const ordered = [...held].sort((a, b) => a[0] - b[0]);
		this.fileEntries = [this.fileEntries[0]!, ...ordered.map(([, entry]) => entry)];
		this.entrySeqs = new Map(ordered.map(([seq, entry]) => [entry.id, seq]));
		this.historyStartSeq = 1;
		this.branchSettingsVouchedFrom = { model: 1, thinkingLevel: 1 };
		this.omittedTotals = undefined;
		this.branchLinks = undefined;
		this._buildIndex();
		this.leafId = leafId;
	}

	refreshFromStore(): Promise<boolean> {
		return this.runMutation(() => this.refreshStoredTail());
	}

	private async refreshStoredTail(): Promise<boolean> {
		const { store, sessionId, lastSeq, historyEpoch, lastEntryId } = this;
		const range = await readSessionRange(
			store,
			sessionId,
			Math.max(1, lastSeq),
			Number.MAX_SAFE_INTEGER,
			this.archiveOnlyEpoch ? historyEpoch : undefined,
		);
		if (this.sessionId !== sessionId || this.store !== store || this.lastSeq !== lastSeq) return false;
		if (range.lastSeq < lastSeq || (historyEpoch !== undefined && range.epoch !== historyEpoch)) return false;
		if (lastSeq > 0 && range.entries[0]?.id !== lastEntryId) return false;
		const added = range.entries.slice(lastSeq > 0 ? 1 : 0);
		let parent = this.leafId;
		for (const entry of added) {
			if (entry.parentId !== parent) return false;
			parent = isLeafMoveEntry(entry) ? entry.parentId : entry.id;
		}
		this.lastSeq = range.lastSeq;
		this.applyAppended(added);
		if (added.length > 0) {
			this._buildIndex();
			this.leafId = parent;
		}
		return true;
	}

	/** @internal The display reader's authority. A missing generation or unsupported adapter fails closed. */
	chatRecordScope(): { store: SessionChatRecords; owner: ChatRecordOwner } | undefined {
		const epoch = this.historyEpoch ?? this.chatEpoch;
		if (!epoch || this.deletedFromStore || isProxy(this.store)) return undefined;
		try {
			const store = this.store.chatRecords;
			return store ? { store, owner: { id: this.sessionId, epoch, file: this.sessionFile } } : undefined;
		} catch {
			return undefined;
		}
	}

	getEntrySeq(id: string): number | undefined {
		return this.entrySeqs.get(id);
	}
	/**
	 * A number that grows with every change to this session's tree in memory: an append (saved or not), a leaf move, a
	 * reset, or a history loaded, trimmed or replaced. It never goes back, so a reader that keeps something it read
	 * from the session can tell, by an unchanged version, that the tree is as it was. It counts per manager: compare
	 * only values this same manager returned. The saved sequence number cannot tell this: a session deleted from its
	 * store keeps appending in memory without it.
	 */
	[sessionChangeVersion](): number {
		return this.changeVersion;
	}
	/**
	 * Read-only view of the active branch array maintained by {@link SessionHistoryIndex}. The returned array grows only
	 * by appending entries at the end while the same branch view stays active; any leaf move, reset, index rebuild, or
	 * window change produces a new array reference. Callers must not mutate the returned array.
	 */
	[sessionActiveBranch](): readonly SessionEntry[] {
		return this.historyIndex.branch(this.leafId, this.byId, this.branchLinks);
	}
	getLastSeq(): number {
		return this.lastSeq;
	}
	/** @internal The generation of the store's history this manager reads; undefined for a store that has none. */
	getHistoryEpoch(): string | undefined {
		return this.historyEpoch;
	}

	/** A task transcript follows recorded events, including abandoned branches. The live suffix ends at the
	 * manager's watermark and stops at the first missing record. Its preceding page is read from the archive. */
	private taskTranscriptStart(): number {
		let index = this.fileEntries.length,
			seq = this.lastSeq;
		if (index - 1 === seq) return 1;
		while (index > 1) {
			const entry = this.fileEntries[index - 1]!;
			if (entry.type === "session" || this.entrySeqs.get(entry.id) !== seq--) break;
			index--;
		}
		return index;
	}

	getTaskTranscriptEntries(): SessionEntry[] {
		return this.fileEntries.slice(this.taskTranscriptStart()) as SessionEntry[];
	}

	getEarlierCursor(): string | undefined {
		const through = this.lastSeq - (this.fileEntries.length - this.taskTranscriptStart());
		return through > 0 && this.historyEpoch
			? earlierTranscriptCursor(this.sessionId, this.historyEpoch, through)
			: undefined;
	}

	/** @internal The host of an unsaved isolated session owns an independent private backend. These positions
	 * let it combine the live (possibly locally mutated) rows with the same generation's archived bytes. */
	getPrivateMirrorArchive(entries: readonly SessionEntry[], previous?: { epoch?: string; lastSeq: number }) {
		if (this.isPersisted() || (!previous && entries.length === this.lastSeq) || this.historyEpoch === undefined)
			return undefined;
		const epoch = this.historyEpoch,
			lastSeq = this.lastSeq;
		const fromSeq =
			previous?.epoch === epoch &&
			Number.isSafeInteger(previous.lastSeq) &&
			previous.lastSeq >= 0 &&
			previous.lastSeq <= lastSeq
				? previous.lastSeq + 1
				: 1;
		return {
			sessionId: this.sessionId,
			cursor: firstHistoryCursor(this.sessionId, epoch, lastSeq, fromSeq),
			seqs: entries.map((e) => this.entrySeqs.get(e.id)!),
			...(previous && {
				epoch,
				lastSeq,
				fromSeq,
				summary:
					this.store instanceof MemorySessionStore
						? this.store.mirrorSummary(this.sessionId, epoch, lastSeq)
						: undefined,
			}),
		};
	}
	/** @internal Select the live SDK objects whose serialized form differs from this cut's immutable bytes. */
	getPrivateMirrorChanges(entries: readonly SessionEntry[], seqs: readonly number[]) {
		if (!(this.store instanceof MemorySessionStore) || !this.historyEpoch) return undefined;
		const indexed = function* () {
			for (let i = 0; i < entries.length; i++) yield [seqs[i]!, entries[i]!] as const;
		};
		return this.store.liveMirrorOverrides(this.sessionId, this.historyEpoch, this.lastSeq, indexed());
	}
	/** @internal Encoded bootstrap pages are only available from a memory store at its captured cut. */
	readPrivateMirrorBytes(cut: import("./storage/session/memory-session-store.js").PrivateMirrorCut) {
		return this.sessionId === cut.sessionId && this.store instanceof MemorySessionStore
			? this.store.readMirrorBytes(cut)
			: undefined;
	}
	getSessionRecoveryState(): SessionRecoveryState {
		return shareCompletionEvidence(this.recoveryState, {
			...this.recoveryState,
			admissionDigests: this.admissionKeys.serialize(),
		});
	}
	/**
	 * The subagent children whose records this session's history archived: one summary each
	 * (`ArchivedChildCatalogEntry`: ids, agent, folder, state and task ids), without the child's launch, held messages
	 * or results. `coveredBy` names a later entry that supplies every field of the archived record, possibly with newer
	 * values; the summary still keeps the child's earlier task ids. Read a child's full record with
	 * `readArchivedChildRecord`.
	 */
	getArchivedChildCatalog() {
		return this.childArchive.rows();
	}
	/**
	 * @internal The captures records of the session's finished subagents name, retired from its window while on its
	 * active branch, and the window entry they preceded, which says whether they are still on it.
	 */
	getArchivedSubagentCaptures() {
		return this.childArchive.archivedCaptures();
	}
	/**
	 * The full record of the archived subagent child whose `entryId` `getArchivedChildCatalog` gives, read from the
	 * session's history, with a record an older version saved in parts put together; `undefined` when the catalog has no
	 * such entry. Throws `SessionConflictError` when the positions the catalog saved no longer hold that record, as when
	 * the history was replaced or cut back since this manager read it; entries appended since don't matter.
	 */
	async readArchivedChildRecord(entryId: string): Promise<SessionEntry | undefined> {
		const seqs = this.childArchive.positions(entryId);
		if (!seqs) return;
		const { store, sessionId, historyEpoch, lastSeq } = this;
		let result: Extract<SessionEntry, { type: "custom" }> | undefined;
		for (const seq of seqs) {
			const page = await readSessionRange(store, sessionId, seq, seq, historyEpoch);
			const entry = page.entries[0];
			if (
				page.lastSeq < lastSeq ||
				(historyEpoch !== undefined && historyEpoch !== page.epoch) ||
				entry?.type !== "custom" ||
				entry.customType !== "subagent-child"
			)
				throw new SessionConflictError(sessionId, lastSeq, page.lastSeq);
			result = {
				...entry,
				data: { ...(result?.data as Record<string, unknown>), ...(entry.data as Record<string, unknown>) },
			};
		}
		if (result?.id !== entryId) throw new SessionConflictError(sessionId, lastSeq, lastSeq);
		return result;
	}

	/** Read the identities of interrupted runs from their saved starts only when recovery is requested. */
	async readOpenWorkflowIds(): Promise<string[]> {
		const { store, sessionId, historyEpoch, lastSeq } = this;
		const ids: string[] = [];
		for (const seq of Object.values(this.workflowStarts)) {
			for await (const { items } of historyPages(store, sessionId, historyEpoch, lastSeq, {
				fromSeq: seq,
				toSeq: seq,
			})) {
				const item = items[0];
				if (!item) continue;
				if ("entry" in item) {
					const { entry } = item;
					if (entry.type === "custom" && entry.customType === "workflow.run.start") {
						const data = entry.data as { runId?: string } | undefined;
						if (typeof data?.runId === "string") ids.push(data.runId);
					}
				} else {
					const { readChunkedWorkflowRunId } = await import("./storage/session/chunked-resume-projection.js");
					const id = await readChunkedWorkflowRunId(historyChunks(store, sessionId, historyEpoch, item, {}));
					if (id !== undefined) ids.push(id);
				}
			}
			await yieldToEventLoop();
		}
		return ids;
	}

	getAdmissionKeys(): Pick<SessionKeyDigests, "has"> {
		return this.admissionKeys;
	}
	/** @internal Where the held history stands now, for {@link onlyCustomEntriesAppendedSince}. */
	getHistoryRevision(): SessionHistoryRevision {
		return { entries: new WeakRef(this.fileEntries), length: this.fileEntries.length, leafId: this.leafId };
	}
	/**
	 * @internal Whether the held history changed since `revision` only by `custom` entries appended along its leaf.
	 * Custom entries add no message to a projection, so what was read from one at `revision` still holds (#7111).
	 */
	onlyCustomEntriesAppendedSince(revision: SessionHistoryRevision): boolean {
		if (revision.entries.deref() !== this.fileEntries || revision.length > this.fileEntries.length) return false;
		let leafId = revision.leafId;
		for (let index = revision.length; index < this.fileEntries.length; index++) {
			const entry = this.fileEntries[index]!;
			if (entry.type !== "custom" || entry.parentId !== leafId) return false;
			leafId = entry.id;
		}
		return leafId === this.leafId;
	}
	/** Whether a held entry is the saved intent of the completion `completionId`, without a history copy. */
	hasTaskCompletionIntent(completionId: string): boolean {
		return this.historyIndex.hasCompletionIntent(this.fileEntries, completionId);
	}
	/**
	 * Whether a held custom message was admitted under `completionId` or is the task notice of that
	 * completion, without a history copy. Notices of earlier windows are in {@link getAdmissionKeys}.
	 */
	hasTaskCompletionNotice(completionId: string): boolean {
		return this.historyIndex.hasCompletionNotice(this.fileEntries, completionId);
	}
	async findEntrySeq(id: string): Promise<number | undefined> {
		const held = this.entrySeqs.get(id);
		if (held !== undefined) return held;
		const { store, sessionId, historyEpoch, lastSeq } = this;
		if (store.findEntrySeq) {
			const seq = await store.findEntrySeq(sessionId, id);
			if (historyEpoch !== undefined && store.readEntrySizes) {
				const head = await store.readEntrySizes(sessionId, 1, 0);
				if (head.epoch !== historyEpoch || head.lastSeq < lastSeq)
					throw new SessionConflictError(sessionId, lastSeq, head.lastSeq);
			}
			return seq !== undefined && seq <= lastSeq ? seq : undefined;
		}
		return findInSessionHistory(
			historyPages(store, sessionId, historyEpoch, lastSeq, { direction: "backward" }),
			id,
			(item) => historyChunks(store, sessionId, historyEpoch, item, {}),
		);
	}

	getHeldTail(): { readonly fromSeq: number; readonly entries: readonly SessionEntry[] } {
		return {
			fromSeq: this.historyStartSeq,
			entries: this.getEntries().filter((entry) => (this.entrySeqs.get(entry.id) ?? 0) >= this.historyStartSeq),
		};
	}

	/**
	 * @internal The latest model change and the latest thinking-level change on the active branch after position
	 * `afterSeq`, each with its position; one the branch has none of after it (or does not hold) is absent. Answered
	 * from memory, never from the store. Kept in the 0.10.4 shape for compatibility; prefer
	 * {@link getLatestBranchSettingsWithProvenance} when callers must distinguish confirmed absence from `"not-held"`.
	 */
	getLatestBranchSettings(afterSeq = 0): {
		readonly model?: { readonly entry: ModelChangeEntry; readonly seq: number };
		readonly thinkingLevel?: { readonly entry: ThinkingLevelChangeEntry; readonly seq: number };
	} {
		const { model, thinkingLevel } = this.latestBranchSettingsWithProvenance(afterSeq);
		return {
			...(model.status === "found" ? { model: { entry: model.entry, seq: model.seq } } : {}),
			...(thinkingLevel.status === "found"
				? { thinkingLevel: { entry: thinkingLevel.entry, seq: thinkingLevel.seq } }
				: {}),
		};
	}

	/**
	 * @internal The latest model change and the latest thinking-level change on the active branch after position
	 * `afterSeq`, each reported as `"found"` (with its entry and position), `"none"` (confirmed absent after `afterSeq`),
	 * or `"not-held"` (partial history or a resume plan explicitly omitted entries that could carry a change after
	 * `afterSeq`). Answered from memory, never from the store. A session opened through Atomic's resume plan retains
	 * both axes (`setting:` state + `SessionResume.retainedSettings`), so normal full and tail resumes never report
	 * `"not-held"`; older or custom stores that omit `retainedSettings` preserve pre-existing behavior.
	 */
	getLatestBranchSettingsWithProvenance(afterSeq = 0): LatestBranchSettings {
		return this.latestBranchSettingsWithProvenance(afterSeq);
	}

	private latestBranchSettingsWithProvenance(afterSeq: number): LatestBranchSettings {
		if (this.leafId === null) {
			return { model: { status: "none" }, thinkingLevel: { status: "none" } };
		}
		const branch = this.getBranch();
		const leafSeq = this.entrySeqs.get(this.leafId);
		const needsRootCheck =
			this.branchSettingsVouchedFrom.model > 1 || this.branchSettingsVouchedFrom.thinkingLevel > 1;
		const rootComplete = needsRootCheck && isRootCompleteBranch(branch, this.leafId);
		let modelEntry: { readonly entry: ModelChangeEntry; readonly seq: number } | undefined;
		let thinkingEntry: { readonly entry: ThinkingLevelChangeEntry; readonly seq: number } | undefined;
		// Positions grow along a branch: walking it back from the leaf, the first of each kind is its latest.
		for (
			let index = branch.length - 1;
			index >= 0 && (modelEntry === undefined || thinkingEntry === undefined);
			index--
		) {
			const entry = branch[index]!;
			const seq = this.entrySeqs.get(entry.id);
			if (seq === undefined) continue;
			if (seq <= afterSeq) break;
			if (entry.type === "model_change") modelEntry ??= { entry, seq };
			else if (entry.type === "thinking_level_change") thinkingEntry ??= { entry, seq };
		}
		const classify = <T extends SessionEntry>(
			found: { readonly entry: T; readonly seq: number } | undefined,
			vouchedFrom: number,
		): LatestBranchSetting<T> => {
			if (found !== undefined) {
				return found.seq >= vouchedFrom || rootComplete
					? { status: "found", entry: found.entry, seq: found.seq }
					: { status: "not-held" };
			}
			if (leafSeq !== undefined && afterSeq >= leafSeq) return { status: "none" };
			if (vouchedFrom <= 1 || afterSeq + 1 >= vouchedFrom || rootComplete) return { status: "none" };
			return { status: "not-held" };
		};
		return {
			model: classify(modelEntry, this.branchSettingsVouchedFrom.model),
			thinkingLevel: classify(thinkingEntry, this.branchSettingsVouchedFrom.thinkingLevel),
		};
	}

	getOmittedHistoryTotals(): SessionHistoryTotals | undefined {
		return this.omittedTotals;
	}

	/**
	 * @internal Admits a persisted `SessionManager` for live execution (commits and awaits its open marker before the
	 * session becomes usable, fails closed on marker write error, and reloads if a trim changed its revision since open).
	 */
	async [ADMIT_SESSION_MANAGER_OPEN](agentDir = getAgentDir()): Promise<() => Promise<void>> {
		const pending = takePendingReadHold(this);
		if (!this.isPersisted()) {
			await pending?.release();
			return async () => {};
		}
		const store = this.store;
		const info = sqlSessionStoreOpenInfo(store);
		if (store.openMarkers === undefined || info?.isReadOnly === true) {
			await pending?.release();
			return async () => {};
		}
		const sessionId = this.sessionId;
		const fence = openedSessionFences.get(this);
		if (
			pending !== undefined &&
			pending.store === store &&
			pending.sessionId === sessionId &&
			pending.agentDir === agentDir &&
			info?.readAdmission !== undefined &&
			fence !== undefined &&
			readHoldInWindow(pending)
		) {
			// One statement: the revision, and the age of this process's mark by the database's clock, which trims judge
			// it by. A mark that is there and fresh still counts for them, so the admission's hold joins it without a put;
			// the read's hold goes after it, so the mark stays. Trims and other writers in the gap still show as a revision
			// other than the read's.
			let checked: Awaited<ReturnType<NonNullable<typeof info.readAdmission>>>;
			try {
				checked = await info.readAdmission(sessionId, sessionOpenProcessMarker().token);
			} catch (error) {
				await pending.release();
				throw error;
			}
			const markAge = checked.markAgeMs;
			if (markAge !== undefined && markAge >= 0 && markAge < READ_HOLD_WINDOW_MS) {
				const release = holdSessionOpenMarker(sessionId, { store, agentDir });
				await pending.release();
				try {
					if (checked.revision !== undefined && checked.revision !== fence.revision) await fence.reload();
					return release;
				} catch (error) {
					await release();
					throw error;
				}
			}
		}
		const release = await acquireOpenMarkerIfAvailable(sessionId, { store, agentDir }).finally(() =>
			pending?.release(),
		);
		try {
			if (fence !== undefined && info !== undefined) {
				const currentRevision = await info.readRevision(sessionId);
				if (currentRevision !== undefined && currentRevision !== fence.revision) await fence.reload();
			}
			return release;
		} catch (error) {
			await release();
			throw error;
		}
	}

	/**
	 * @internal Marks the session this manager has open, and each one it switches to, as open in this process until
	 * the returned function is called, so that other processes and hosts refuse to delete it (#4971). The returned
	 * function never rejects; it settles once the mark is removed.
	 */
	holdOpen(agentDir = getAgentDir()): () => Promise<void> {
		const hold = this.openHolds.get(agentDir) ?? { count: 0 };
		this.openHolds.set(agentDir, hold);
		hold.count++;
		void this.syncOpenMarker(agentDir, hold);
		let released = false;
		return async () => {
			if (released) return;
			released = true;
			if (--hold.count === 0) this.openHolds.delete(agentDir);
			await this.syncOpenMarker(agentDir, hold);
		};
	}

	private syncOpenMarker(agentDir: string, hold: SessionOpenHold): Promise<void> {
		const sessionId = hold.count > 0 && this.isPersisted() ? this.sessionId : undefined;
		const marker = hold.marker;
		if (marker?.sessionId === sessionId && marker?.store === this.store) return Promise.resolve();
		hold.marker =
			sessionId === undefined
				? undefined
				: {
						sessionId,
						store: this.store,
						release: holdSessionOpenMarker(sessionId, { store: this.store, agentDir }),
					};
		return marker?.release() ?? Promise.resolve();
	}

	private start(options?: NewSessionOptions): string | undefined {
		if (options?.id !== undefined) assertValidSessionId(options.id);
		this.sessionId = options?.id ?? createSessionId();
		this.fileEntries = [
			createSessionHeader(
				this.sessionId,
				this.cwd,
				new Date().toISOString(),
				options?.parentSession,
				options?.internal,
			),
		];
		this.lastSeq = 0;
		this.childArchive = new ChildCatalog();
		this.historyStartSeq = 1;
		this.answerWindowStart = 1;
		this.branchSettingsVouchedFrom = { model: 1, thinkingLevel: 1 };
		this.priorAnswer = undefined;
		this.omittedTotals = undefined;
		this.branchLinks = undefined;
		this._buildIndex();
		this.sessionFile =
			this.store instanceof JsonlSessionStore
				? this.sessionDir
					? createSessionFilePath(this.sessionDir, this.getHeader()!.createdAt, this.sessionId)
					: this.store.locationFor(this.recordHeader())
				: undefined;
		return this.sessionFile;
	}

	setSessionFile(sessionFile: string): Promise<void> {
		return this.runMutation(async () => {
			const path = resolvePath(sessionFile);
			const { store, opened } = await openSessionFileWindow(path, this.cwd);
			validateSessionFileEntries(
				[
					{ type: "session", ...openedHeader(opened) },
					...("snapshot" in opened
						? opened.snapshot.entries
						: [...opened.resume.state, ...opened.resume.branch].map(({ entry }) => entry)),
				],
				path,
			);
			this.store = store;
			this.restoreOpened(opened, path);
			// An opened file continues a saved session, even one with the ID of the session this manager started.
			this.startedSessionId = undefined;
		});
	}

	private async initialize(): Promise<void> {
		const created = await (this.store instanceof JsonlSessionStore
			? this.store.create(this.recordHeader(), this.getEntries(), this.sessionFile)
			: this.store.create(this.recordHeader(), this.getEntries()));
		if (created.entries !== undefined)
			this.restoreHistory(this.recordHeader(), created.entries, created.lastSeq, this.sessionFile);
		if (created.repaired?.length) this.importRepairs = created.repaired;
		this.lastSeq = created.lastSeq;
		this.historyEpoch = created.epoch;
		this.entrySeqs = new Map(this.getEntries().map((entry, i) => [entry.id, i + 1]));
		this.lastEntryId = this.getEntries().at(-1)?.id ?? null;
		this.markSessionStarted();
	}

	private async storeForNewSession(): Promise<SessionStore> {
		if (
			this.store instanceof JsonlSessionStore &&
			this.sessionDir &&
			this.store.descriptor.location !== resolvePath(this.sessionDir)
		) {
			return JsonlSessionStore.open(this.sessionDir, { exactDirectory: true, scanExisting: false });
		}
		return this.store;
	}

	newSession(options?: NewSessionOptions): Promise<string | undefined> {
		return this.runMutation(async () => {
			if (options?.id !== undefined) assertValidSessionId(options.id);
			const header = createSessionHeader(
				options?.id ?? createSessionId(),
				this.cwd,
				new Date().toISOString(),
				options?.parentSession,
				options?.internal,
			);
			const record = this.recordHeader(header);
			const store = await this.storeForNewSession();
			const location =
				store instanceof JsonlSessionStore
					? this.sessionDir
						? createSessionFilePath(this.sessionDir, record.createdAt, record.id)
						: store.locationFor(record)
					: undefined;
			const result = await (store instanceof JsonlSessionStore
				? store.create(record, [], location)
				: store.create(record, []));
			this.store = store;
			this.byId.clear();
			this.labelsById.clear();
			this.labelTimestampsById.clear();
			this.restore({ header: record, entries: [], lastSeq: result.lastSeq, epoch: result.epoch }, location);
			this.markSessionStarted();
			return this.sessionFile;
		});
	}

	private newHistoryIndex(): SessionHistoryIndex {
		return new SessionHistoryIndex(
			() => this.entrySeqs,
			() => (this.hasFullHistory() && this.byId.size < this.fileEntries.length - 1 ? this.getEntries() : undefined),
		);
	}

	private _buildIndex(): void {
		this.historyIndex = this.newHistoryIndex();
		validateSessionFileEntries(this.fileEntries, this.sessionFile ?? "in-memory session");
		const index = buildSessionIndex(this.fileEntries);
		this.byId = index.byId;
		this.labelsById = index.labelsById;
		this.labelTimestampsById = index.labelTimestampsById;
		this.contextEdits = index.contextEdits;
		this.projectedEdits = undefined;
		this.leafId = index.leafId;
		Object.assign(this.byId, { preferFullIds: !this.hasFullHistory() });
		this.changeVersion++;
	}

	isPersisted(): boolean {
		return !(this.store instanceof MemorySessionStore);
	}

	/**
	 * @internal Whether the current session is one this process started, as a new session or a fork, rather than one
	 * it resumed, reopened or imported, and {@link takeStartedSession} has not taken that yet.
	 */
	startedSession(): boolean {
		return this.startedSessionId !== undefined && this.startedSessionId === this.sessionId;
	}

	/**
	 * @internal Records the current session as started in this process: by this manager, or, for an interactive engine,
	 * by the host that created it for the engine to open.
	 */
	markSessionStarted(): void {
		this.startedSessionId = this.sessionId;
	}

	/** @internal {@link startedSession}, answered true at most once for a session. */
	takeStartedSession(): boolean {
		if (!this.startedSession()) return false;
		this.startedSessionId = undefined;
		return true;
	}

	/**
	 * @internal Moves {@link startedSession} to `replacement`, a manager of this same session record opened to continue it
	 * in place of this one, as a resume does in the directory it continues in. A session file is the same record however
	 * its path is spelled; a session kept without one is the same record in the same store.
	 */
	async handOverStartedSession(replacement: SessionManager): Promise<void> {
		const sessionId = this.sessionId;
		if (replacement === this || replacement.sessionId !== sessionId || !this.startedSession()) return;
		const [own, theirs] = [this.sessionFile, replacement.sessionFile];
		if (own === undefined || theirs === undefined) {
			if (own !== theirs || replacement.store !== this.store) return;
		} else if (own !== theirs) {
			// The file's own spelling, case included, as the filesystem resolves it; a path that cannot be resolved
			// proves nothing.
			const [ownPath, theirPath] = await Promise.all([
				realpath(own).catch(() => undefined),
				realpath(theirs).catch(() => undefined),
			]);
			if (ownPath === undefined || ownPath !== theirPath) return;
			// Either manager may have moved to another session while the paths were resolved.
			if (this.sessionId !== sessionId || this.sessionFile !== own) return;
			if (replacement.sessionId !== sessionId || replacement.sessionFile !== theirs) return;
		}
		if (this.takeStartedSession()) replacement.markSessionStarted();
	}

	getCwd(): string {
		return this.cwd;
	}

	getSessionDir(): string {
		return this.sessionDir;
	}

	usesDefaultSessionDir(): boolean {
		// A session in the folder earlier versions gave its cwd is in a default folder too (#7101).
		return (
			pathsEqual(this.sessionDir, getDefaultSessionDirPath(this.cwd)) ||
			pathsEqual(this.sessionDir, getLegacySessionDirPath(this.cwd))
		);
	}

	getSessionId(): string {
		return this.sessionId;
	}

	private pinnedSubagentMaxDepth(): number | undefined {
		for (const entry of this.fileEntries) {
			if (entry.type !== "custom" || entry.customType !== "subagent-depth") continue;
			const data = entry.data as { sessionId?: string; maxDepth?: number } | undefined;
			if (data?.sessionId !== this.sessionId) continue;
			const limit = data.maxDepth;
			if (typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 255) return limit;
		}
		return undefined;
	}

	/** A session started before nested delegation was available keeps direct children only. */
	getSubagentMaxDepth(): number {
		return this.pinnedSubagentMaxDepth() ?? 1;
	}

	/** @internal A new root, including a fork, chooses its own limit when its agent starts. */
	async pinSubagentMaxDepth(maxDepth: number): Promise<void> {
		if (!this.startedSession() || this.pinnedSubagentMaxDepth() !== undefined) return;
		await this.appendCustomEntry("subagent-depth", { sessionId: this.sessionId, maxDepth });
	}

	getSessionFile(): string | undefined {
		return this.sessionFile;
	}

	getSessionStore(): SessionStore {
		return this.store;
	}

	async deleteSession(sessionId: string): Promise<void> {
		assertValidSessionId(sessionId);
		if (sessionId === this.sessionId) {
			throw new Error(`Cannot delete the session that is currently open: ${sessionId}`);
		}
		await assertSessionNotOpenElsewhere(sessionId, { store: this.store });
		try {
			await this.store.delete(sessionId);
		} catch (error) {
			if (!(error instanceof SessionNotFoundError)) throw error;
		}
	}

	/** A snapshot-only adapter exposes exactly one observation. Use its own read epoch (or the
	 * captured digest on a reopened legacy view), not a write receipt the reader never returned. */
	private async legacyForkEntries(): Promise<SessionEntry[]> {
		const snap = await this.store.load(this.sessionId);
		if (snap.header.id !== this.sessionId) throw new SessionIdMismatchError(this.sessionId, snap.header.id);
		const { assertSnapshotCut } = await import("./storage/session/snapshot-cut.js");
		assertSnapshotCut(
			snap,
			this.archiveOnlyEpoch || snap.epoch !== undefined ? this.historyEpoch : undefined,
			this.lastSeq,
		);
		if (this.lastSeq > 0 && snap.entries[this.lastSeq - 1]?.id !== this.lastEntryId)
			throw new SessionConflictError(this.sessionId, this.lastSeq, snap.lastSeq);
		return snap.entries.slice(0, this.lastSeq);
	}

	/** A compatible store takes a caller-owned array for a cross-store copy. Keep that input out of the live window,
	 * including if the destination write fails. The source watermark belongs to the manager, not a later appender. */
	private async compatibilityCopyEntries(): Promise<SessionEntry[]> {
		if (this.hasFullHistory()) return this.getEntries();
		const entries: SessionEntry[] = [];
		await this.forEachStoredEntry(1, (entry) => entries.push(entry));
		return entries;
	}

	/**
	 * @internal Finalize provisional startup storage after project trust resolves. `hooks.beforeWrite` runs first in
	 * the session's mutation queue and may throw to write nothing. Resolves with the store the session left, or
	 * undefined when it already lived in `store`.
	 */
	rebindStore(
		store: SessionStore,
		removeProvisionalRecord: boolean,
		hooks?: { readonly beforeWrite?: () => void },
	): Promise<SessionStore | undefined> {
		return this.runMutation(async () => {
			hooks?.beforeWrite?.();
			if (store === this.store) return undefined;
			const replaced = this.store;
			const header = this.recordHeader();
			const prepared = repairSessionParentWrites(header.id, await this.compatibilityCopyEntries());
			const entries = prepared.entries;
			const hashes = sessionBlobHashes(this.store, entries);
			assertSessionBlobStore(store, this.sessionId, hashes.length);
			const result = await store.create(header, entries);
			await copySessionBlobs(this.store, this.sessionId, store, this.sessionId, hashes);
			const opened = await readStoredSession(store, this.sessionId, undefined);
			const restored = opened.resume;
			if (restored.lastSeq !== result.lastSeq || (result.epoch !== undefined && restored.epoch !== result.epoch))
				throw new SessionConflictError(this.sessionId, result.lastSeq, restored.lastSeq);
			if (removeProvisionalRecord) await this.store.delete(this.sessionId);
			this.store = store;
			this.sessionDir = store instanceof JsonlSessionStore ? store.descriptor.location : "";
			this.restoreOpened(opened);
			if (prepared.repaired.length > 0) this.importRepairs = [...this.importRepairs, ...prepared.repaired];
			return replaced;
		});
	}

	async openSessionById(
		sessionId: string,
		cwdOverride?: string,
		sessionDirectory?: string,
		options?: SessionOpenOptions,
	): Promise<SessionManager> {
		let store =
			sessionDirectory === undefined
				? this.store
				: await JsonlSessionStore.open(sessionDirectory, { exactDirectory: true, scanExisting: false });
		let opened: OpenedSession;
		try {
			opened = await readStoredSession(store, sessionId, options);
		} catch (error) {
			if (
				!(error instanceof SessionNotFoundError) ||
				sessionDirectory !== undefined ||
				!this.usesDefaultSessionDir()
			)
				throw error;
			store = await JsonlSessionStore.open(join(getAgentDir(), "sessions"), { scanExisting: false });
			opened = await readStoredSession(store, sessionId, options);
		}
		const location = store instanceof JsonlSessionStore ? await store.findFile(sessionId) : undefined;
		if (location !== undefined) {
			const selected = await JsonlSessionStore.open(dirname(location), {
				exactDirectory: true,
				scanExisting: false,
			});
			selected[bindSessionFile](sessionId, location);
			store = selected;
			opened = await readStoredSession(store, sessionId, options);
		}
		const header = openedHeader(opened);
		if (header.id !== sessionId) throw new SessionIdMismatchError(sessionId, header.id);
		const manager = new SessionManager(store, cwdOverride ?? header.cwd, this.sessionDir);
		manager.restoreOpened(opened, location);
		if (location !== undefined) manager.sessionDir = dirname(location);
		return manager;
	}

	/** History links repaired when this manager imported its session; empty for ordinary opens. */
	getImportRepairs(): readonly SessionParentRepair[] {
		return this.importRepairs;
	}

	async importFromJsonl(
		inputPath: string,
		cwdOverride?: string,
		beforeWrite?: (id: string) => Promise<void>,
	): Promise<SessionManager> {
		const source = await JsonlSessionStore.open(dirname(resolvePath(inputPath)), {
			exactDirectory: true,
			scanExisting: false,
		});
		try {
			const loaded = await source.loadFile(inputPath, { persistUpgrade: false });
			await beforeWrite?.(loaded.header.id);
			const prepared = prepareImportedSessionParents(loaded.header.id, loaded.entries);
			const { entries, blobs } = takeInlineToolOutput(prepared.entries, loaded.header.id);
			assertSessionBlobStore(this.store, loaded.header.id, blobs.length);
			if ((await this.store.readHeader(loaded.header.id)) !== undefined) {
				const plan = await planSessionImport(this.store, [
					{
						file: inputPath,
						header: loaded.header,
						original: loaded.entries,
						entries,
						blobs,
						repaired: prepared.repaired,
					},
				]).catch((error: unknown) => {
					if (isStorageTransferError(error)) throw new SessionExistsError(loaded.header.id);
					throw error;
				});
				if (plan.sessions[0]?.action !== "repair") throw new SessionExistsError(loaded.header.id);
				const { repaired } = await applySessionImport(plan);
				const opened = await readStoredSession(this.store, loaded.header.id, undefined);
				const manager = new SessionManager(this.store, cwdOverride ?? opened.resume.header.cwd, this.sessionDir);
				manager.restoreOpened(opened);
				manager.importRepairs = repaired ?? [];
				return manager;
			}
			const snapshot = {
				...loaded,
				entries,
			};
			const manager = new SessionManager(this.store, cwdOverride ?? snapshot.header.cwd, this.sessionDir);
			manager.restore(snapshot);
			await manager.initialize();
			await storeSessionBlobs(this.store, snapshot.header.id, blobs);
			// The imported file is saved; continue from its current context window, as a resume does (#5554).
			manager.restoreOpened(await readStoredSession(this.store, snapshot.header.id, undefined), manager.sessionFile);
			// An imported session continues one started elsewhere.
			manager.startedSessionId = undefined;
			manager.importRepairs = prepared.repaired;
			return manager;
		} finally {
			await source.close();
		}
	}

	/** @internal Reports committed repairs to the owning SDK session. */
	bindHistoryRepairs(listener: (repaired: readonly SessionParentRepair[]) => void): void {
		this.historyRepairListener = listener;
	}

	private async _appendEntry<T extends SessionEntry>(entry: T, target?: SessionResume): Promise<T> {
		return (await this._appendEntries([entry], target))[0] as T;
	}

	/**
	 * @internal Until the returned release runs, start entries (see {@link isStartEntry}) are added to the session in
	 * memory, where every read sees them, and written with the next append of other entries, in the same store write
	 * before those, or by the release. Every other entry is written before its append resolves, as without a hold. A
	 * session being set up then makes one store write for its start entries instead of one each, and saves the same
	 * entries, in the same order, with the same parents.
	 *
	 * A write that fails while it carries held entries stops every later append of this manager with that failure: the
	 * session it holds then runs ahead of the store, which a reopen reads. A mutation that is not an append, such as one
	 * that moves the manager to another session or store or reads its session again, writes the held entries first. A
	 * crash leaves the store without the entries still held, as a crash before their appends did. A Postgres store keeps
	 * writing each append at once, through its retries of a connection that drops; there the release does nothing.
	 */
	holdStartWrites(): () => Promise<void> {
		if (this.startWrites !== undefined || this.store.descriptor.adapter === "postgres") return async () => {};
		const hold: StartWrites = { store: this.store, sessionId: this.sessionId, entries: [], fromSeq: this.lastSeq };
		this.startWrites = hold;
		return () =>
			this.runAppend(async () => {
				if (this.startWrites !== hold) return;
				try {
					await this.writeStartEntries(hold, []);
				} finally {
					this.startWrites = undefined;
				}
			});
	}

	/** Whether `hold` holds entries of the session this manager holds now, in the store it writes now. */
	private holdsCurrentSession(hold: Pick<StartWrites, "store" | "sessionId">): boolean {
		return hold.store === this.store && hold.sessionId === this.sessionId && !this.deletedFromStore;
	}

	/**
	 * @internal Opens a scoped write-batching capability for internal pre-request turn entries. Only appends called
	 * explicitly through the returned {@link TurnWriteHold} methods are staged; ordinary `append*` calls flush any
	 * staged entries together with their own entry in one store write and resolve only after commit.
	 */
	holdTurnWrites(): TurnWriteHold {
		if (
			this.turnWrites !== undefined &&
			!this.holdsCurrentSession(this.turnWrites) &&
			this.turnWrites.entries.length === 0 &&
			this.turnWrites.inFlight === undefined
		) {
			this.turnWrites = undefined;
		}
		if (this.startWrites !== undefined || this.turnWrites !== undefined || this.deletedFromStore) {
			return {
				stageSystemMessage: async (message, options) => ({
					entryId: await this.appendMessage(message, options),
					staged: false,
				}),
				stageCustomEntry: async (customType, data) => ({
					entryId: await this.appendCustomEntry(customType, data),
					staged: false,
				}),
				stageCustomMessageEntry: async (
					customType,
					content,
					display,
					details,
					excludeFromContext,
					stageAdmissionKey,
				) => ({
					entryId: await this.appendCustomMessageEntry(
						customType,
						content,
						display,
						details,
						excludeFromContext,
						undefined,
						stageAdmissionKey,
					),
					staged: false,
				}),
				deferNotification: () => false,
				flush: async () => {},
			};
		}
		const hold: TurnWriteBatch = {
			store: this.store,
			sessionId: this.sessionId,
			entries: [],
			fromSeq: this.lastSeq,
			onCommit: [],
			onRollback: [],
		};
		this.turnWrites = hold;
		const runStageRequest = async (
			kind: TurnStageRequest["kind"],
			callbacks: TurnWriteCallbacks,
			append: () => Promise<string>,
		): Promise<StagedTurnAppendResult> => {
			const request: TurnStageRequest = { hold, kind, callbacks, staged: false };
			this.activeStageRequest = request;
			let result: Promise<string>;
			try {
				result = append();
			} finally {
				if (this.activeStageRequest === request) this.activeStageRequest = undefined;
			}
			const entryId = await result;
			return { entryId, staged: request.staged };
		};
		return {
			stageSystemMessage: (message, options, callbacks) =>
				runStageRequest("system_message", callbacks, () => this.appendMessage(message, options)),
			stageCustomEntry: (customType, data, callbacks) =>
				runStageRequest("custom_entry", callbacks, () => this.appendCustomEntry(customType, data)),
			stageCustomMessageEntry: (
				customType,
				content,
				display,
				details,
				excludeFromContext,
				stageAdmissionKey,
				callbacks,
			) =>
				runStageRequest("custom_message", callbacks, () =>
					this.appendCustomMessageEntry(
						customType,
						content,
						display,
						details,
						excludeFromContext,
						undefined,
						stageAdmissionKey,
					),
				),
			deferNotification: (callbacks) => {
				if (this.turnWrites !== hold) return false;
				if (hold.entries.length > 0) {
					if (callbacks.onCommit) hold.onCommit.push(callbacks.onCommit);
					if (callbacks.onRollback) hold.onRollback.push(callbacks.onRollback);
					return true;
				}
				if (hold.inFlight !== undefined) {
					if (callbacks.onCommit) hold.inFlight.onCommit.push(callbacks.onCommit);
					if (callbacks.onRollback) hold.inFlight.onRollback.push(callbacks.onRollback);
					return true;
				}
				return false;
			},
			flush: () => {
				if (this.turnWrites !== hold) return Promise.resolve();
				// A hold that staged nothing, and has no write on its way, releases at once. Waiting behind the session's other
				// saves here would hold the turn's request back for writes it doesn't depend on (#7133).
				if (hold.entries.length === 0 && hold.inFlight === undefined) {
					this.turnWrites = undefined;
					return Promise.resolve();
				}
				return this.runAppend(async () => {
					if (this.turnWrites !== hold) return;
					try {
						if (hold.entries.length > 0) await this.writeTurnEntries(hold, []);
					} finally {
						if (this.turnWrites === hold) this.turnWrites = undefined;
					}
				});
			},
		};
	}

	private takeStageRequest(kind: TurnStageRequest["kind"]): TurnStageRequest | undefined {
		const request = this.activeStageRequest;
		if (request === undefined || request.kind !== kind) return undefined;
		this.activeStageRequest = undefined;
		return request;
	}

	private async writeHeldTurnEntries(): Promise<void> {
		const hold = this.turnWrites;
		if (hold !== undefined && hold.entries.length > 0) await this.writeTurnEntries(hold, []);
	}

	private unstageTurnEntries(hold: TurnWriteBatch, staged: readonly SessionEntry[]): void {
		const checkpoint = hold.checkpoint;
		hold.checkpoint = undefined;
		if (checkpoint === undefined || staged.length === 0) return;
		this.fileEntries = this.fileEntries.slice(0, checkpoint.fileEntriesLength);
		for (const entry of staged) this.entrySeqs.delete(entry.id);
		this.lastEntryId = checkpoint.lastEntryId;
		this.projectedEdits = checkpoint.projectedEdits;
		this._buildIndex();
		this.leafId = checkpoint.leafId;
	}

	private async writeTurnEntries(
		hold: TurnWriteBatch,
		entries: readonly SessionEntry[],
	): Promise<readonly SessionEntry[]> {
		const staged = hold.entries.splice(0);
		const onCommit = hold.onCommit.splice(0);
		const onRollback = hold.onRollback.splice(0);
		if (staged.length === 0) return entries.length === 0 ? [] : this._appendEntries(entries);
		const inFlight: TurnWriteFlushCallbacks = { onCommit, onRollback };
		hold.inFlight = inFlight;
		const finishCommit = () => {
			if (hold.inFlight === inFlight) hold.inFlight = undefined;
			for (const commit of inFlight.onCommit) commit();
		};
		const finishRollback = (error: unknown) => {
			if (hold.inFlight === inFlight) hold.inFlight = undefined;
			for (const rollback of inFlight.onRollback) rollback(error);
		};
		if (!this.holdsCurrentSession(hold)) {
			hold.checkpoint = undefined;
			if (this.deletedFromStore) {
				finishRollback(new SessionDeletedError(this.sessionId));
				return entries.length === 0 ? [] : this._appendEntries(entries);
			}
			try {
				await hold.store.append(hold.sessionId, staged, {
					expectSeq: hold.fromSeq,
					...(hold.epoch === undefined ? {} : { epoch: hold.epoch }),
				});
				finishCommit();
			} catch (error) {
				finishRollback(error);
				throw error;
			}
			return entries.length === 0 ? [] : this._appendEntries(entries);
		}
		const combined = [...staged, ...entries];
		let unstaged = false;
		const unstageOnce = () => {
			if (unstaged) return;
			unstaged = true;
			this.unstageTurnEntries(hold, staged);
		};
		let committed: {
			readonly actual: readonly SessionEntry[];
			readonly stagedStillApplied: boolean;
			readonly expectSeq: number;
			readonly writtenEntries?: readonly SessionEntry[];
			readonly repaired?: readonly SessionParentRepair[];
		};
		try {
			committed = await this.commitStoreAppend(combined, undefined, unstageOnce);
		} catch (error) {
			unstageOnce();
			finishRollback(error);
			throw error;
		}
		hold.checkpoint = undefined;
		if (committed.stagedStillApplied) {
			if (committed.writtenEntries !== undefined) {
				const stagedLeaf = this.leafId;
				const stored = new Map(committed.actual.slice(0, staged.length).map((entry) => [entry.id, entry]));
				this.fileEntries = this.fileEntries.map((entry) =>
					entry.type === "session" ? entry : (stored.get(entry.id) ?? entry),
				);
				this._buildIndex();
				this.leafId = stagedLeaf;
			}
			if (entries.length > 0) {
				this.applyAppended(committed.actual.slice(staged.length), committed.expectSeq + staged.length);
			}
			if (committed.repaired?.length) this.historyRepairListener?.(committed.repaired);
		}
		finishCommit();
		return committed.actual.slice(staged.length);
	}

	/**
	 * Writes the start entries `hold` holds, then `entries`, in one store write, and adds `entries` to the session as
	 * {@link _appendEntries} does: the held entries are part of the session in memory already. Held entries of a
	 * session this manager moved away from are written to that session on their own; those of a session deleted from
	 * its store are dropped, as its appends are (#4971).
	 */
	/** Writes the start entries a hold still holds, before a mutation that is not an append. */
	private async writeHeldStartEntries(): Promise<void> {
		const hold = this.startWrites;
		if (hold !== undefined && hold.entries.length > 0) await this.writeStartEntries(hold, []);
	}

	private async writeStartEntries(
		hold: StartWrites,
		entries: readonly SessionEntry[],
	): Promise<readonly SessionEntry[]> {
		const held = hold.entries.splice(0);
		if (held.length > 0 && !this.holdsCurrentSession(hold)) {
			if (hold.store !== this.store || hold.sessionId !== this.sessionId)
				await hold.store.append(hold.sessionId, held, {
					expectSeq: hold.fromSeq,
					...(hold.epoch === undefined ? {} : { epoch: hold.epoch }),
				});
			held.length = 0;
		}
		if (held.length === 0) return entries.length === 0 ? [] : this._appendEntries(entries);
		const expectSeq = this.lastSeq;
		let written: SessionWriteResult;
		try {
			written = await this.store.append(this.sessionId, [...held, ...entries], {
				expectSeq,
				...(this.archiveOnlyEpoch || this.historyEpoch === undefined ? {} : { epoch: this.historyEpoch }),
			});
		} catch (error) {
			if (error instanceof SessionNotFoundError) {
				this.deletedFromStore = true;
				throw new SessionDeletedError(this.sessionId, { cause: error });
			}
			// The held entries are part of the session in memory and not in the store: nothing may follow them.
			this.startWriteFailure ??= error;
			throw error;
		}
		this.lastSeq = written.lastSeq;
		const actual = written.entries ?? [...held, ...entries];
		if (written.entries !== undefined) {
			const stored = new Map(actual.slice(0, held.length).map((entry) => [entry.id, entry]));
			this.fileEntries = this.fileEntries.map((entry) =>
				entry.type === "session" ? entry : (stored.get(entry.id) ?? entry),
			);
			this._buildIndex();
		}
		this.applyAppended(actual.slice(held.length), expectSeq + held.length);
		if (written.repaired?.length) this.historyRepairListener?.(written.repaired);
		return actual.slice(held.length);
	}

	private async _appendEntries(
		entries: readonly SessionEntry[],
		target?: SessionResume,
		stage?: TurnStageRequest,
	): Promise<readonly SessionEntry[]> {
		if (this.startWriteFailure !== undefined) throw this.startWriteFailure;
		if (this.appendHalt !== undefined) throw this.appendHalt;
		const hold = this.startWrites;
		if (hold !== undefined) {
			if (target === undefined && this.holdsCurrentSession(hold)) {
				if (entries.every(isStartEntry)) {
					if (hold.entries.length === 0) {
						hold.fromSeq = this.lastSeq;
						hold.epoch = this.archiveOnlyEpoch ? undefined : this.historyEpoch;
					}
					this.applyAppended(entries, this.lastSeq + hold.entries.length);
					hold.entries.push(...entries);
					return entries;
				}
				if (hold.entries.length > 0) return this.writeStartEntries(hold, entries);
			} else await this.writeStartEntries(hold, []);
		}
		const turnHold = this.turnWrites;
		if (turnHold !== undefined) {
			if (
				stage !== undefined &&
				stage.hold === turnHold &&
				target === undefined &&
				this.startWrites === undefined &&
				this.holdsCurrentSession(turnHold) &&
				entries.length > 0 &&
				entries.every(isReversibleTurnEntry)
			) {
				if (turnHold.entries.length === 0) {
					turnHold.fromSeq = this.lastSeq;
					turnHold.epoch = this.archiveOnlyEpoch ? undefined : this.historyEpoch;
					turnHold.checkpoint = {
						fileEntriesLength: this.fileEntries.length,
						leafId: this.leafId,
						lastEntryId: this.lastEntryId,
						projectedEdits: this.projectedEdits ? { ...this.projectedEdits } : undefined,
					};
				}
				this.applyAppended(entries, this.lastSeq + turnHold.entries.length);
				turnHold.entries.push(...entries);
				const entryId = entries[0]!.id;
				stage.staged = true;
				if (stage.callbacks.onCommit) {
					const onCommit = stage.callbacks.onCommit;
					turnHold.onCommit.push(() => onCommit(entryId));
				}
				if (stage.callbacks.onRollback) turnHold.onRollback.push(stage.callbacks.onRollback);
				return entries;
			}
			if (turnHold.entries.length > 0) {
				if (target === undefined && this.holdsCurrentSession(turnHold)) {
					return this.writeTurnEntries(turnHold, entries);
				}
				await this.writeTurnEntries(turnHold, []);
			}
		}
		// #4971: the session was deleted from its store; that was reported once, and nothing more is saved.
		if (this.deletedFromStore) {
			if (target) this.restoreOpened({ resume: target }, this.sessionFile);
			// Move the in-memory entry positions forward without advancing the persisted watermark.
			const previous = this.lastEntryId === null ? undefined : this.entrySeqs.get(this.lastEntryId);
			const prepared = repairAppendedSessionParents(this.sessionId, entries, {
				lastSeq: previous ?? this.lastSeq,
				lastEntryId: this.lastEntryId,
				seqOf: (id) => this.entrySeqs.get(id),
			});
			this.applyAppended(prepared.entries, previous ?? this.lastSeq);
			if (prepared.repaired.length > 0) this.historyRepairListener?.(prepared.repaired);
			return prepared.entries;
		}
		return (await this.commitStoreAppend(entries, target)).actual;
	}

	private async commitStoreAppend(
		entries: readonly SessionEntry[],
		target?: SessionResume,
		onBeforeFirstError?: () => void,
	): Promise<{
		readonly actual: readonly SessionEntry[];
		readonly stagedStillApplied: boolean;
		readonly expectSeq: number;
		readonly writtenEntries?: readonly SessionEntry[];
		readonly repaired?: readonly SessionParentRepair[];
	}> {
		const recovery =
			this.store.descriptor.adapter === "postgres" ? new SessionAppendRecovery(this.liveAppendRecovery) : undefined;
		this.pendingAppendRecovery = recovery;
		let saved = false;
		let reconciles = 0;
		let firstAttempt = true;
		try {
			for (;;) {
				const expectSeq = this.lastSeq;
				let written: SessionWriteResult;
				try {
					written = await this.store.append(this.sessionId, entries, {
						expectSeq,
						...(this.archiveOnlyEpoch || this.historyEpoch === undefined ? {} : { epoch: this.historyEpoch }),
					});
					if (target) this.restoreOpened({ resume: target }, this.sessionFile);
					this.lastSeq = written.lastSeq;
				} catch (error) {
					if (firstAttempt) {
						firstAttempt = false;
						onBeforeFirstError?.();
					}
					if (error instanceof SessionNotFoundError) {
						this.deletedFromStore = true;
						throw new SessionDeletedError(this.sessionId, { cause: error });
					}
					const retryable = recovery && postgresAppendRetryableFailure(error);
					if (recovery && retryable?.outcome === "not-applied") {
						// Retry the same entry IDs, sequence and history generation without giving up this mutation's place.
						if (await recovery.wait(retryable)) continue;
						throw error;
					}
					if (!retryable && (appendFailureWroteNothing(error) || ++reconciles > MAX_APPEND_RECONCILES))
						throw error;
					if (retryable) recovery?.markDisconnected();
					const unknown =
						retryable?.outcome === "unknown" || (isStorageTransientError(error) && error.outcome === "unknown");
					if (await this.reconcileAppend(entries, error, unknown, expectSeq, target, recovery)) {
						saved = true;
						return { actual: entries, stagedStillApplied: false, expectSeq };
					}
					if (recovery && retryable && !(await recovery.wait(retryable))) throw error;
					continue;
				}
				const actual = written.entries ?? entries;
				saved = true;
				if (firstAttempt && onBeforeFirstError !== undefined) {
					return {
						actual,
						stagedStillApplied: true,
						expectSeq,
						writtenEntries: written.entries,
						repaired: written.repaired,
					};
				}
				this.applyAppended(actual);
				if (written.repaired?.length) this.historyRepairListener?.(written.repaired);
				return { actual, stagedStillApplied: false, expectSeq };
			}
		} finally {
			this.pendingAppendRecovery = undefined;
			recovery?.finish(saved);
		}
	}

	private applyAppended(entries: readonly SessionEntry[], after = this.lastSeq - entries.length): void {
		for (const [position, entry] of entries.entries()) {
			const seq = after + position + 1;
			this.entrySeqs.set(entry.id, seq);
			updateWorkflowStarts(this.workflowStarts, entry, seq);
			this.childArchive.noteResident(entry, seq);
			this.lastEntryId = entry.id;
			this.fileEntries.push(entry);
			this.byId.set(entry.id, entry);
			if (entry.type === "context_edit") this.contextEdits++;
			else if (entry.type !== "compaction" && this.projectedEdits?.leafId === entry.parentId)
				this.projectedEdits.leafId = entry.id;
			this.historyIndex.appended(entry, this.byId);
			this.leafId = entry.id;
		}
		this.changeVersion++;
		if (entries.some((entry) => entry.type === "compaction")) this.releaseEarlierWindow();
	}

	/** Retire the old window in the same mutation as the boundary. Never reread after a committed append: a read
	 * could fail or observe another writer, neither of which changes what this append committed. */
	private releaseEarlierWindow(): void {
		const entries = this.getEntries();
		const linked = this.branchLinks
			? entries.map((entry) => {
					const parentId = this.branchLinks?.get(entry.id);
					return parentId !== undefined && parentId !== entry.parentId ? { ...entry, parentId } : entry;
				})
			: entries;
		const resume = sessionResumeOf(
			this.recordHeader(),
			linked,
			this.leafId ?? undefined,
			undefined,
			isProxy,
			(entry) => this.entrySeqs.get(entry.id),
		);
		if (!resume.compaction) return;
		this.admissionKeys.mergeEncoded(resume.recovery.admissionDigests);
		const priorRecovery = this.recoveryState;
		const branchIds = new Set(resume.branch.map(({ entry }) => entry.id));
		const actual = entries.map((entry) => ({ entry, seq: this.entrySeqs.get(entry.id)! }));
		// A child's record leaving the window is on the active branch when the session's branch, before the cut, holds it.
		let active: Set<string> | undefined;
		const onActiveBranch = (id: string): boolean => {
			active ??= new Set(this.getBranch().map((entry) => entry.id));
			return active.has(id);
		};
		const archived = this.childArchive.retire(
			actual.filter(({ entry }) => !branchIds.has(entry.id)),
			actual.filter(({ entry }) => branchIds.has(entry.id)),
			onActiveBranch,
		);
		const keep = new Set(
			[...resume.branch, ...resume.state].map(({ entry }) => entry.id).filter((id) => !archived.has(id)),
		);
		const {
			reconciledCardIds: _reconciled,
			intercomTakenIds: _taken,
			answeredInboundIds: _answered,
			acknowledgedIntentIds: priorAcknowledged,
			...carried
		} = this.recoveryState;
		// #7133: an intent either window knew the session acknowledged in entries it leaves out, if this window keeps it.
		const acknowledgedIntentIds = [
			...new Set([...(priorAcknowledged ?? []), ...(resume.recovery.acknowledgedIntentIds ?? [])]),
		].filter((id) => keep.has(id));
		this.recoveryState = {
			...carried,
			intercomDeliveredIds: [
				...new Set([...this.recoveryState.intercomDeliveredIds, ...resume.recovery.intercomDeliveredIds]),
			],
			deliveryOpIds: [
				...new Set([...(this.recoveryState.deliveryOpIds ?? []), ...(resume.recovery.deliveryOpIds ?? [])]),
			],
			// #6168: what either window knew the branch took, for the entries this window keeps.
			...recoveryWitnessesOf(
				entries.filter((entry) => keep.has(entry.id)),
				witnessedIn(priorRecovery, resume.recovery),
			),
			...(acknowledgedIntentIds.length > 0 ? { acknowledgedIntentIds } : {}),
		};
		const start = this.entrySeqs.get(resume.branch[0]!.entry.id)!;
		const leaf = this.leafId;
		const current = this.getBranch();
		const retiringAnswer = lastBranchAnswer(current, (entry) => {
			const seq = this.entrySeqs.get(entry.id)!;
			return seq >= this.answerWindowStart && seq < start;
		});
		this.priorAnswer = retiringAnswer ?? this.priorAnswer;
		this.answerWindowStart = start;
		const path = current.filter((entry) => keep.has(entry.id));
		const rootComplete = isRootCompleteBranch(current, leaf);
		const updateVouched = (entryType: "model_change" | "thinking_level_change", previous: number): number => {
			const effectivePrev = rootComplete ? 1 : previous;
			let latestSeq = 0;
			for (let index = current.length - 1; index >= 0; index--) {
				const entry = current[index]!;
				if (entry.type !== entryType) continue;
				const seq = this.entrySeqs.get(entry.id);
				if (seq !== undefined && seq >= effectivePrev) {
					latestSeq = seq;
					break;
				}
			}
			if (latestSeq > 0 && !path.some((entry) => this.entrySeqs.get(entry.id) === latestSeq)) {
				return this.lastSeq + 1;
			}
			return latestSeq >= start ? Math.max(effectivePrev, start) : effectivePrev;
		};
		const nextBranchSettingsVouchedFrom = {
			model: updateVouched("model_change", this.branchSettingsVouchedFrom.model),
			thinkingLevel: updateVouched("thinking_level_change", this.branchSettingsVouchedFrom.thinkingLevel),
		};
		const retained: FileEntry[] = [this.fileEntries[0]!];
		let totals = this.omittedTotals ?? EMPTY_SESSION_HISTORY_TOTALS;
		for (const [i, entry] of entries.entries()) {
			if (keep.has(entry.id)) {
				retained.push(entry);
				if (entry.type === "custom_message") {
					carryCompletionEvidence(priorRecovery, entry, this.recoveryState, entry);
					carryCompletionEvidence(resume.recovery, linked[i]!, this.recoveryState, entry);
				}
			} else {
				totals = addEntryToHistoryTotals(totals, entry);
				const seq = this.entrySeqs.get(entry.id)!;
				if (
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					seq > (totals.latestAssistantSeq ?? 0)
				)
					totals = { ...totals, latestAssistantUsage: entry.message.usage, latestAssistantSeq: seq };
				this.entrySeqs.delete(entry.id);
			}
		}
		this.fileEntries = retained;
		if (keep.size < this.lastSeq) {
			this.historyStartSeq = Math.max(2, start);
			this.omittedTotals = totals;
			this.branchSettingsVouchedFrom = nextBranchSettingsVouchedFrom;
		}
		this.branchLinks = new Map(path.slice(1).map((entry, i) => [entry.id, path[i]!.id]));
		this._buildIndex();
		this.leafId = leaf;
	}

	/**
	 * #4970: an append failed with an error that does not say it wrote nothing (the connection broke, or a gateway
	 * answered 5xx, after the server may have committed it) or found the store ahead of `lastSeq`. Reads the store's entries past `lastSeq` and takes them in, in store order, so
	 * the manager holds what the store holds; entries other than `entries` join the tree without moving the leaf.
	 * Resolves true when `entries` are among them (they are saved), and false when they are not and the rest are this
	 * manager's own from an earlier append of unknown outcome (`entries` go on after them). Throws a
	 * `SessionConflictError` when another writer added entries (or the store reported a conflict it does not show):
	 * the append fails once, and later appends go on after the new tail. Rethrows `error` when the store cannot be
	 * read, when its history no longer extends the one this manager holds, or when it shows the failed append wrote
	 * nothing and the failure is not one that passes.
	 */
	private async reconcileAppend(
		entries: readonly SessionEntry[],
		error: unknown,
		unknown: boolean,
		expectSeq: number,
		target?: SessionResume,
		recovery?: SessionAppendRecovery,
	): Promise<boolean> {
		// Entries of an append that failed for certain are never in the store, so marking them too changes nothing.
		for (const entry of entries) this.unconfirmed.add(entry.id);
		const conflict = error instanceof SessionConflictError;
		let read: Awaited<ReturnType<typeof readSessionRange>>;
		for (;;) {
			try {
				read = await readSessionRange(
					this.store,
					this.sessionId,
					Math.max(1, this.lastSeq),
					Number.MAX_SAFE_INTEGER,
					this.archiveOnlyEpoch ? this.historyEpoch : undefined,
				);
				break;
			} catch (readError) {
				// Keep the same unresolved append at the head of the queue while its outcome cannot be read.
				const retryable = recovery && postgresAppendRetryableFailure(readError);
				if (recovery && (unknown || conflict) && retryable && (await recovery.wait(retryable))) continue;
				if (conflict && this.appendHaltPolicy?.() === true) this.appendHalt ??= error;
				throw error;
			}
		}
		const stored = this.lastSeq > 0 ? read.entries : [undefined, ...read.entries];
		const lastHeld = this.lastEntryId ?? undefined;
		if (
			stored[0]?.id !== lastHeld ||
			(this.historyEpoch !== undefined && "epoch" in read && read.epoch !== this.historyEpoch)
		) {
			if (recovery?.reconnecting) {
				const stop = conflict ? error : new SessionConflictError(this.sessionId, expectSeq, read.lastSeq);
				if (this.appendHaltPolicy?.() === true) this.appendHalt ??= stop;
				throw stop;
			}
			if (conflict && this.appendHaltPolicy?.() === true) this.appendHalt ??= error;
			throw error;
		}
		const own = new Map(entries.map((entry) => [entry.id, entry]));
		const tail = (stored.slice(1) as SessionEntry[]).map((entry) => own.get(entry.id) ?? entry);
		const saved = tail.some((entry) => own.has(entry.id));
		const foreign = tail.some((entry) => !this.unconfirmed.has(entry.id));
		if (target && saved) this.restoreOpened({ resume: target }, this.sessionFile);
		const leafId = saved ? entries.at(-1)!.id : this.leafId;
		for (const [i, entry] of tail.entries()) {
			this.entrySeqs.set(entry.id, this.lastSeq + i + 1);
			updateWorkflowStarts(this.workflowStarts, entry, this.lastSeq + i + 1);
			this.childArchive.noteResident(entry, this.lastSeq + i + 1);
		}
		this.lastEntryId = tail.at(-1)?.id ?? this.lastEntryId;
		this.fileEntries = [...this.fileEntries, ...tail];
		this._buildIndex();
		this.leafId = leafId;
		this.lastSeq = read.lastSeq;
		if (saved) {
			// An acknowledged write remains saved, but after a disconnect we must not write past a peer that followed it.
			if (recovery?.reconnecting && foreign && this.appendHaltPolicy?.() === true)
				this.appendHalt ??= new SessionConflictError(this.sessionId, expectSeq + entries.length, this.lastSeq);
			return true;
		}
		// The prepared target describes the old watermark. Keep our original leaf when it lost the race,
		// but acknowledge the observed tail before reporting the conflict so a retry can prepare a fresh target.
		if ((target && tail.length > 0) || foreign || (conflict && tail.length === 0)) {
			const stop = conflict ? error : new SessionConflictError(this.sessionId, expectSeq, this.lastSeq);
			if (this.appendHaltPolicy?.() === true) this.appendHalt ??= stop;
			throw stop;
		}
		// Nothing of ours was written: a failure that passes is tried again, any other stands.
		if (!unknown && !conflict) throw error;
		return false;
	}

	/**
	 * @internal Record the model and thinking level a new session starts on with one store write, as a model change
	 * followed by a thinking level change.
	 */
	appendStartState(
		model: { readonly provider: string; readonly modelId: string } | undefined,
		thinkingLevel: string,
	): Promise<void> {
		return this.runAppend(async () => {
			const modelEntry =
				model === undefined
					? undefined
					: createModelChangeEntry(model.provider, model.modelId, this.byId, this.leafId);
			const thinkingEntry = createThinkingLevelChangeEntry(
				thinkingLevel,
				{ has: (id) => id === modelEntry?.id || this.byId.has(id), preferFullIds: !this.hasFullHistory() },
				modelEntry?.id ?? this.leafId,
			);
			await this._appendEntries(modelEntry === undefined ? [thinkingEntry] : [modelEntry, thinkingEntry]);
		});
	}

	/**
	 * Append a message as child of current leaf, then advance leaf. Returns entry id. `queuedMessageId` is the receipt id
	 * of a queued message, saved with its entry.
	 */
	appendMessage(
		message: Message | CustomMessage | BashExecutionMessage,
		options?: { readonly queuedMessageId?: string },
	): Promise<string> {
		const stage = message.role === "system" ? this.takeStageRequest("system_message") : undefined;
		return this.runAppend(async () => {
			const entry = createMessageEntry(message, this.byId, this.leafId, options?.queuedMessageId);
			const companion = this.messageCompanions.get(message);
			this.messageCompanions.delete(message);
			const custom = companion?.();
			const [actual] = await this._appendEntries(
				custom === undefined
					? [entry]
					: [
							entry,
							createCustomEntry(
								custom.customType,
								custom.data,
								{ has: (id) => id === entry.id || this.byId.has(id), preferFullIds: !this.hasFullHistory() },
								entry.id,
							),
						],
				undefined,
				stage,
			);
			return actual!.id;
		});
	}

	/**
	 * @internal Writes the custom entry `companion` returns in the same store write as `message`, right after it, when
	 * `message` is appended: the session then holds both or neither. `companion` runs once, as that write is made, and
	 * may return undefined to write the message alone; a message never appended never calls it.
	 */
	appendWithMessage(message: object, companion: () => MessageCompanionEntry | undefined): void {
		this.messageCompanions.set(message, companion);
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel: string): Promise<string> {
		return this.runAppend(async () => {
			const entry = createThinkingLevelChangeEntry(thinkingLevel, this.byId, this.leafId);
			return (await this._appendEntry(entry)).id;
		});
	}

	/** Record auxiliary model usage without adding it to the LLM context. */
	appendUsage(kind: string, provider: string, model: string, usage: Usage, note?: string): Promise<UsageEntry> {
		return this.runAppend(async () => {
			const entry: UsageEntry = {
				type: "usage",
				id: generateId(this.byId),
				parentId: this.leafId,
				timestamp: new Date().toISOString(),
				kind,
				provider,
				model,
				usage,
				...(note === undefined ? {} : { note }),
			};
			return this._appendEntry(entry);
		});
	}

	/**
	 * Append a model change as child of current leaf, then advance leaf. Returns entry id. `fallback` records why a model
	 * fallback made the change.
	 */
	appendModelChange(provider: string, modelId: string, fallback?: ModelFallbackRecord): Promise<string> {
		return this.runAppend(async () => {
			const entry = createModelChangeEntry(provider, modelId, this.byId, this.leafId, fallback);
			return (await this._appendEntry(entry)).id;
		});
	}
	/**
	 * Append a compaction boundary. `compactedText` may be a builder that receives the history's last entry position right
	 * before the boundary, computed inside this queued mutation so no concurrent append can shift it, and returns the
	 * boundary text with the details to store.
	 */
	appendCompaction(
		compactedText: string | ((historyEntries: number) => { text: string; details: VerbatimCompactionDetails }),
		firstKeptEntryId: string | null,
		tokensBefore: number,
		details: VerbatimCompactionDetails,
		usage?: Usage,
		coveredThroughEntryId?: string,
		precondition?: () => void,
	): Promise<string> {
		return this.runMutation(async () => {
			precondition?.();
			if (firstKeptEntryId !== null) await this.requireEntryExists(firstKeptEntryId);
			if (coveredThroughEntryId !== undefined) await this.requireEntryExists(coveredThroughEntryId);
			const built =
				typeof compactedText === "string" ? { text: compactedText, details } : compactedText(this.getLastSeq());
			precondition?.();
			const entry = createCompactionEntry(
				built.text,
				firstKeptEntryId,
				tokensBefore,
				built.details,
				usage,
				this.byId,
				this.leafId,
				coveredThroughEntryId,
			);
			// A boundary that covers the history only through an earlier entry of the current branch carries the prompt as
			// of that entry; the entries after it, prompt changes among them, replay after the boundary. Any other boundary
			// carries the prompt as it is now.
			const covered =
				coveredThroughEntryId !== undefined && this.getBranch().some((entry) => entry.id === coveredThroughEntryId)
					? coveredThroughEntryId
					: this.leafId;
			const projected = this.buildSessionProjection("model", covered).messages;
			const systemMessage = getCurrentSystemMessage(projected);
			const transformedPrompt = carriedTransformedPrompt(projected);
			if (systemMessage) {
				// The replies that recorded a strict-tool fallback leave the context; the replayed message keeps the record.
				const carried: SystemMessageWithTransformedPrompt = {
					...systemMessage,
					...(recordsStrictToolLimits(projected) ? { strictToolsDisabled: true } : {}),
					...(transformedPrompt ? { transformedPrompt } : {}),
					timestamp: new Date(entry.timestamp).getTime(),
				};
				entry.systemMessage = carried;
			}
			const expanded = await this.expandForBoundary([firstKeptEntryId, coveredThroughEntryId]);
			if (expanded) precondition?.();
			return (await this._appendEntry(entry, expanded)).id;
		});
	}

	/** A boundary may name an ancestor before the previous window. Stage that exact branch span before
	 * committing. The old view and its entry identities remain unchanged if a read or the write fails. */
	private async expandForBoundary(
		anchors: readonly (string | null | undefined)[],
	): Promise<SelectedWindow | undefined> {
		if (this.answerWindowStart <= 1 || !this.leafId) return;
		const leaf = this.entrySeqs.get(this.leafId)!;
		let from = this.answerWindowStart;
		for (const id of anchors) {
			if (id == null) continue;
			const at = await this.findEntrySeq(id);
			if (at === undefined || at >= from) continue;
			// A pointer to a sibling does not extend the active window.
			const match = await this.readHistory({ branchLeafSeq: leaf, fromSeq: at, toSeq: at }).next();
			if (!match.done) from = at;
		}
		if (from === this.answerWindowStart) return;
		const path = this.getBranch();
		const onBranch = new Set(path.map((entry) => entry.id));
		const branch: SessionStoredEntry[] = [];
		let omitted = this.omittedTotals ?? EMPTY_SESSION_HISTORY_TOTALS;
		for await (const { items } of this.readHistory({
			branchLeafSeq: leaf,
			fromSeq: from,
			toSeq: this.answerWindowStart - 1,
		})) {
			for (const item of items) {
				const entry =
					"entry" in item
						? item.entry
						: (await readSessionRange(this.store, this.sessionId, item.seq, item.seq, this.historyEpoch))
								.entries[0]!;
				const local = this.byId.get(entry.id);
				branch.push({ seq: item.seq, entry: local ?? entry });
				if (!local) omitted = addEntryToHistoryTotals(omitted, entry, -1);
			}
		}
		for (const entry of path) {
			const seq = this.entrySeqs.get(entry.id)!;
			if (seq >= this.answerWindowStart) branch.push({ seq, entry });
		}
		const kept = new Set(branch.map(({ entry }) => entry.id));
		const first = branch[0]!;
		const edits = new Map(
			branch.flatMap(({ seq, entry }) => (entry.type === "context_edit" ? [[entry.targetId, seq] as const] : [])),
		);
		const priorAnswer = first.entry.parentId
			? await archivedAnswerAt(
					this.store,
					this.sessionId,
					this.historyEpoch,
					this.lastSeq,
					first.seq,
					first.entry.parentId,
					edits,
					undefined,
					this.getHistoryWarning() !== undefined,
				)
			: undefined;
		return {
			header: this.recordHeader(),
			epoch: this.historyEpoch!,
			archiveOnlyEpoch: this.archiveOnlyEpoch ? true : undefined,
			childArchive: this.childArchive,
			lastSeq: this.lastSeq,
			lastEntryId: this.lastEntryId,
			leafId: this.leafId,
			branch,
			state: this.getEntries()
				.filter((entry) => !kept.has(entry.id))
				.map((entry) => ({ seq: this.entrySeqs.get(entry.id)!, entry, onBranch: onBranch.has(entry.id) })),
			omitted,
			priorAnswer,
			recovery: shareCompletionEvidence(this.recoveryState, {
				...this.getSessionRecoveryState(),
				workflowStarts: this.workflowStarts,
			}),
		};
	}

	/** Save a JSONL backup; database-backed sessions have no file snapshot. */
	writeBackupSnapshot(label = "compact"): Promise<string | undefined> {
		return this.runMutation(async () => {
			if (!(this.store instanceof JsonlSessionStore) || !this.sessionFile) return undefined;
			const path = `${this.sessionFile}.${new Date().toISOString().replace(/[:.]/g, "-")}.${label.replace(/[^a-z0-9_-]/gi, "-") || "backup"}.bak`;
			const header = this.getHeader()!;
			const history = this.readHistory();
			const chunks = this.readHistoryChunks.bind(this);
			async function* contents() {
				yield `${JSON.stringify(header)}\n`;
				for await (const { items } of history) {
					for (const item of items) {
						if ("entry" in item) yield `${JSON.stringify(item.entry)}\n`;
						else {
							yield* chunks(item);
							yield "\n";
						}
					}
				}
			}
			try {
				await writeChunksAtomically(path, contents());
			} catch (cause) {
				throw new StorageUnavailableError(this.store.descriptor, cause as Error);
			}
			return path;
		});
	}

	/** Append a branch-local edit to an earlier model-visible entry. */
	appendContextEdit(targetId: string, replacement: ContextEditEntry["replacement"]): Promise<string> {
		return this.runAppend(async () => {
			if (
				replacement !== null &&
				(typeof replacement !== "object" ||
					!("content" in replacement) ||
					(typeof replacement.content !== "string" && !Array.isArray(replacement.content)))
			) {
				throw new SessionEntryError(targetId, "invalid-replacement");
			}
			const branch = this.getBranch();
			const seq = await this.findEntrySeq(targetId);
			if (seq === undefined) throw new SessionEntryError(targetId, "missing");
			const held = branch.find((entry) => entry.id === targetId);
			let targetRole: string | undefined;
			if (held)
				targetRole =
					held.type === "message" ? held.message.role : held.type === "custom_message" ? "custom" : undefined;
			else {
				const leaf = this.leafId && this.entrySeqs.get(this.leafId);
				if (!leaf) throw new SessionEntryError(targetId, "inactive");
				const next = await this.readHistory({ branchLeafSeq: leaf, fromSeq: seq, toSeq: seq }).next();
				const item = !next.done && next.value.items[0];
				if (!item) throw new SessionEntryError(targetId, "inactive");
				if ("entry" in item)
					targetRole =
						item.entry.type === "message"
							? item.entry.message.role
							: item.entry.type === "custom_message"
								? "custom"
								: undefined;
				else {
					const hint = await (await import("./storage/session/chunked-resume-projection.js")).chunkedAnswerHeader(
						this.readHistoryChunks(item),
					);
					targetRole = hint.type === "message" ? hint.role : hint.type === "custom_message" ? "custom" : undefined;
				}
			}
			if (
				targetRole !== "custom" &&
				targetRole !== "user" &&
				targetRole !== "toolResult" &&
				targetRole !== "assistant"
			)
				throw new SessionEntryError(targetId, "not-editable");
			const normalizedReplacement =
				replacement !== null &&
				(targetRole === "assistant" || targetRole === "toolResult") &&
				typeof replacement.content === "string"
					? { content: [{ type: "text" as const, text: replacement.content }] }
					: replacement;
			const entry = createContextEditEntry(targetId, normalizedReplacement, this.byId, this.leafId);
			const first =
				targetRole === "assistant" && seq < this.answerWindowStart
					? branch.find((item) => this.entrySeqs.get(item.id) === this.answerWindowStart)
					: undefined;
			const before = first
				? await archivedAnswerAt(
						this.store,
						this.sessionId,
						this.historyEpoch,
						this.lastSeq,
						this.answerWindowStart,
						first.parentId,
						new Map(
							branch.flatMap((item) =>
								item.type === "context_edit" ? [[item.targetId, this.entrySeqs.get(item.id)!] as const] : [],
							),
						),
						entry,
						this.getHistoryWarning() !== undefined,
					)
				: undefined;
			const actual = await this._appendEntry(entry);
			if (first) this.priorAnswer = before;
			return actual.id;
		});
	}

	static {
		appendOwnedSubagentChildRecord = (manager, ownerId, data, live) =>
			manager.runAppend(async () => {
				if (typeof data?.childId !== "string" || data.owner?.sessionId !== ownerId)
					throw new Error("Cannot save a subagent-child record belonging to another owner.");
				const refusal = `Cannot save subagent-child record: session ${ownerId} no longer owns its writer.`;
				// A session its owner gave up refuses the record as its closed extension API does.
				if (manager.sessionId !== ownerId || !live())
					throw Object.assign(new Error(refusal), { code: "SessionClosed" });
				if (manager.deletedFromStore) throw new Error(refusal);
				await manager.appendCustomEntryAtLeaf("subagent-child", data);
			});
	}

	private async appendCustomEntryAtLeaf<T>(customType: string, data?: T): Promise<string> {
		const entry = createCustomEntry(customType, data, this.byId, this.leafId);
		return (await this._appendEntry(entry)).id;
	}

	/** Append a custom entry (for extensions) as child of current leaf, then advance leaf. Returns entry id. */
	appendCustomEntry<T = SessionJsonValue>(customType: string, data?: T): Promise<string> {
		const stage = this.takeStageRequest("custom_entry");
		return this.runAppend(async () => {
			const entry = createCustomEntry(customType, data, this.byId, this.leafId);
			return (await this._appendEntries([entry], undefined, stage))[0]!.id;
		});
	}

	/**
	 * Append `entries` as custom entries along the leaf, in order, in one store write: the session holds all of
	 * them or none. Returns their ids. A caller with many small entries pays one write, not one per entry (#7111).
	 * `holds`, when given, tells whether this manager still holds the session the entries are for, asked once the
	 * mutations queued before the append ran, as a change of session among them: when it does not, nothing is written
	 * and the append rejects with a `SessionMovedError`.
	 */
	appendCustomEntries(
		entries: readonly { readonly customType: string; readonly data?: unknown }[],
		holds?: () => boolean,
	): Promise<string[]> {
		return this.runAppend(async () => {
			if (holds !== undefined && !holds()) throw new SessionMovedError();
			if (entries.length === 0) return [];
			const prepared: SessionEntry[] = [];
			const ids = new Set<string>();
			const taken = { has: (id: string) => ids.has(id) || this.byId.has(id), preferFullIds: !this.hasFullHistory() };
			for (const { customType, data } of entries) {
				const entry = createCustomEntry(customType, data, taken, prepared.at(-1)?.id ?? this.leafId);
				ids.add(entry.id);
				prepared.push(entry);
			}
			return (await this._appendEntries(prepared)).map((entry) => entry.id);
		});
	}

	/**
	 * @internal Stores `data` as a blob of the current session and appends the entry that references it, as one
	 * mutation, so a session change cannot come between the two. The blob goes first: a process that stops in between
	 * leaves only a blob of this session. Rejects with `blobs-unsupported` when the store holds no blobs.
	 */
	appendToolOutputBlob(toolCallId: string, data: Uint8Array): Promise<SessionBlob> {
		return this.runAppend(async () => {
			const { putBlob } = this.store;
			if (putBlob === undefined) {
				throw new SessionBlobError("blobs-unsupported", {
					sessionId: this.sessionId,
					adapter: this.store.descriptor.adapter,
				});
			}
			const blob = await putBlob.call(this.store, this.sessionId, data);
			const reference: ToolOutputReference = { toolCallId, hash: blob.hash, bytes: blob.bytes };
			await this._appendEntry(createCustomEntry(TOOL_OUTPUT_ENTRY_TYPE, reference, this.byId, this.leafId));
			return blob;
		});
	}

	sweepLegacySnapshots(): Promise<LegacySqlSweepResult | undefined> {
		const queuedOn: BuiltInSessionStore = this.store;
		if (!this.isPersisted() || typeof queuedOn.sweepLegacySession !== "function") {
			return Promise.resolve(undefined);
		}
		return this.runMutation(async () => {
			// A mutation queued before this one may have switched the store or the session: sweep the current ones.
			const store: BuiltInSessionStore = this.store;
			if (!this.isPersisted() || this.deletedFromStore || typeof store.sweepLegacySession !== "function") {
				return undefined;
			}
			const result = await store.sweepLegacySession(this.sessionId);
			if (result.epoch !== undefined) {
				this.historyEpoch = result.epoch;
			}
			if (result.tombstonedEntries > 0) {
				let changed = false;
				for (let i = 0; i < this.fileEntries.length; i += 1) {
					const entry = this.fileEntries[i]!;
					if (entry.type !== "session" && isLegacySnapshotEntry(entry)) {
						const tomb = tombstoneLegacyEntry(entry);
						this.fileEntries[i] = tomb;
						if (this.byId.get(entry.id) === entry) {
							this.byId.set(entry.id, tomb);
						}
						changed = true;
					}
				}
				if (changed) {
					this.changeVersion++;
					this.historyIndex = this.newHistoryIndex();
				}
			}
			return result;
		});
	}

	/**
	 * Saves `name` as the session's display name unless the session already has it, deciding behind the session's earlier
	 * writes. Resolves whether it saved an entry (#7133).
	 */
	[saveSessionNameIfChanged](name: string): Promise<boolean> {
		return this.runAppend(async () => {
			const trimmed = name.trim();
			if (trimmed !== "" && trimmed === this.getSessionName()) return false;
			await this._appendEntry(createSessionInfoEntry(name, this.byId, this.leafId));
			return true;
		});
	}

	/** Append a session info entry (e.g., display name). Returns entry id. */
	appendSessionInfo(name: string): Promise<string> {
		return this.runAppend(async () => {
			const entry = createSessionInfoEntry(name, this.byId, this.leafId);
			return (await this._appendEntry(entry)).id;
		});
	}

	/** Append a generated resume summary anchored to the message it describes. Returns entry id. */
	appendSessionSummary(summary: string, summarizedThroughId: string, usage?: Usage): Promise<string> {
		return this.runAppend(async () => {
			await this.requireEntryExists(summarizedThroughId);
			const entry = createSessionSummaryEntry(summary, summarizedThroughId, usage, this.byId, this.leafId);
			return (await this._appendEntry(entry)).id;
		});
	}

	/** Get the current session name from the latest session_info entry, if any. */
	getSessionName(): string | undefined {
		return this.getSessionNameState().name;
	}

	/**
	 * Get the session name state. `hasName` is true for a session that was named and
	 * then cleared even though `name` is undefined; a never-named session reports
	 * `hasName: false`. Read-side only: the JSONL already records the distinction.
	 */
	getSessionNameState(): SessionNameState {
		return this.historyIndex.sessionName(this.fileEntries);
	}

	/** Append a custom message entry (for extensions) that participates in LLM context unless excluded. */
	appendCustomMessageEntry<T = SessionJsonValue>(
		customType: string,
		content: string | (TextContent | ImageContent)[],
		display: boolean,
		details?: T,
		excludeFromContext?: boolean,
		protectedReconciliation?: { delivery: "steer" | "followUp"; sessionId?: string },
		stageAdmissionKey?: string,
	): Promise<string> {
		const stage = protectedReconciliation === undefined ? this.takeStageRequest("custom_message") : undefined;
		return this.runAppend(async () => {
			const entry = createCustomMessageEntry(
				customType,
				content,
				display,
				details,
				excludeFromContext,
				protectedReconciliation,
				this.byId,
				this.leafId,
				stageAdmissionKey,
			);
			return (await this._appendEntries([entry], undefined, stage))[0]!.id;
		});
	}

	/**
	 * @internal Append `entries` as custom message entries along the leaf, in order, in one store write: the session holds
	 * all of them or none. Returns their ids. A caller with many cards pays one write, not one per card (#7111).
	 */
	appendCustomMessageEntries(
		entries: readonly {
			readonly customType: string;
			readonly content: string | (TextContent | ImageContent)[];
			readonly display: boolean;
			readonly details?: unknown;
			readonly excludeFromContext?: boolean;
			readonly protectedReconciliation?: { delivery: "steer" | "followUp"; sessionId?: string };
			readonly stageAdmissionKey?: string;
		}[],
	): Promise<string[]> {
		return this.runAppend(async () => {
			if (entries.length === 0) return [];
			const prepared: SessionEntry[] = [];
			const ids = new Set<string>();
			const taken = { has: (id: string) => ids.has(id) || this.byId.has(id), preferFullIds: !this.hasFullHistory() };
			for (const entry of entries) {
				const created = createCustomMessageEntry(
					entry.customType,
					entry.content,
					entry.display,
					entry.details,
					entry.excludeFromContext,
					entry.protectedReconciliation,
					taken,
					prepared.at(-1)?.id ?? this.leafId,
					entry.stageAdmissionKey,
				);
				ids.add(created.id);
				prepared.push(created);
			}
			return (await this._appendEntries(prepared)).map((entry) => entry.id);
		});
	}

	async readEntry(id: string): Promise<SessionEntry | undefined> {
		const held = this.byId.get(id);
		if (held) return held;
		const { store, sessionId, historyEpoch, lastSeq } = this;
		const seq = await this.findEntrySeq(id);
		if (seq !== undefined && seq <= lastSeq) {
			for await (const { items } of historyPages(store, sessionId, historyEpoch, lastSeq, {
				fromSeq: seq,
				toSeq: seq,
			})) {
				const item = items[0];
				if (item && !("entry" in item))
					throw Object.assign(
						new Error(
							`Session entry ${seq} is ${item.bytes} bytes. Use readHistoryChunks(reference) to read it.`,
						),
						{ name: "OversizedSessionEntryError", reference: item },
					);
				if (item?.entry.id === id) return item.entry;
			}
		}
		return undefined;
	}

	/** A label, summary anchor or boundary pointer names an entry; it does not read that entry's body. */
	private async requireEntryExists(id: string): Promise<void> {
		if (!this.byId.has(id) && (await this.findEntrySeq(id)) === undefined) throw new SessionEntryError(id, "missing");
	}

	private async requireEntry(id: string): Promise<SessionEntry> {
		const entry = await this.readEntry(id);
		if (entry === undefined) throw new SessionEntryError(id, "missing");
		return entry;
	}

	/** @internal The effective parent for a "before this entry" navigation or fork, even off the held branch. */
	async readParentId(entry: SessionEntry): Promise<string | null> {
		const { parentId } = entry;
		if (parentId == null) return null;
		if (this.hasFullHistory()) return this.getBranch(entry.id).at(-2)?.id ?? null;
		const [parent, child] = await Promise.all([this.findEntrySeq(parentId), this.findEntrySeq(entry.id)]);
		if (child === undefined || child <= 1) return null;
		if (parentId !== entry.id && isEarlierSessionEntry(parent, child)) return parentId;
		const { store, sessionId, historyEpoch: epoch } = this;
		const cut = { leaf: child, first: 1, last: child - 1, backward: true, pivot: child, epoch };
		const span = store.readBranchSpan
			? await store.readBranchSpan(sessionId, cut)
			: await (await import("./storage/session/snapshot-history.js")).snapshotBranchSpan(store, sessionId, cut);
		if (span === undefined) return null;
		const before = await readSessionRange(store, sessionId, span.end, span.end, epoch);
		return before.entries[0]?.id ?? null;
	}

	getLeafId(): string | null {
		return this.leafId;
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.leafId ? this.byId.get(this.leafId) : undefined;
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.byId.get(id);
	}

	/** Get all direct children of an entry. Like `getTree()`, omits recorded leaf moves. */
	getChildren(parentId: string): SessionEntry[] {
		const children: SessionEntry[] = [];
		const parentSeq = this.entrySeqs.get(parentId);
		if (parentSeq === undefined) return children;
		const damaged = this.getHistoryWarning() !== undefined;
		if (this.hasFullHistory() && damaged) {
			const entries = this.getEntries();
			const { parents } = recordedSessionParents(entries);
			return entries.filter((entry, i) => parents[i] === parentSeq && !isLeafMoveEntry(entry));
		}
		for (const entry of this.byId.values()) {
			if (
				(entry.parentId === parentId || (damaged && this.branchLinks?.get(entry.id) === parentId)) &&
				isEarlierSessionEntry(parentSeq, this.entrySeqs.get(entry.id)!) &&
				!isLeafMoveEntry(entry)
			) {
				children.push(entry);
			}
		}
		return children;
	}

	/** Get the label for an entry, if any. */
	getLabel(id: string): string | undefined {
		return this.labelsById.get(id);
	}

	getLabelTimestamp(id: string): string | undefined {
		return this.labelTimestampsById.get(id);
	}

	/** Set or clear a label on an entry. */
	appendLabelChange(targetId: string, label: string | undefined): Promise<string> {
		return this.runAppend(async () => {
			await this.requireEntryExists(targetId);
			const entry = await this._appendEntry(createLabelEntry(targetId, label, this.byId, this.leafId));
			if (label) {
				this.labelsById.set(targetId, label);
				this.labelTimestampsById.set(targetId, entry.timestamp);
			} else {
				this.labelsById.delete(targetId);
				this.labelTimestampsById.delete(targetId);
			}
			return entry.id;
		});
	}

	/** Walk from entry to root, returning all entries in path order. */
	getBranch(fromId?: string): SessionEntry[] {
		const leafId = fromId ?? this.leafId;
		if (leafId === this.leafId) return this.historyIndex.branch(leafId, this.byId, this.branchLinks).slice();
		return leafId !== null && this.hasFullHistory() && this.byId.size < this.fileEntries.length - 1
			? recordedSessionBranch(this.getEntries(), leafId)
			: getBranchPath(leafId, this.byId, this.branchLinks, this.entrySeqs);
	}

	/** Return the active branch entries after applying the latest compaction boundary. */
	buildContextEntries(): SessionEntry[] {
		return buildContextEntries(this.getEntries(), this.leafId, this.byId, this.activeBranch());
	}

	/** Project the current leaf and its compaction boundary. Transcript rows keep the content shown before model-only edits. */
	buildSessionProjection(purpose: "model" | "transcript" = "model", leafId = this.leafId): SessionProjection {
		return this.projectBranch(purpose, leafId, false);
	}

	/**
	 * @internal The model projection of the active leaf for the session's next request, extended from the previous
	 * request's when entries were only appended since. Its lists are the caller's own, but the messages it made rather
	 * than took from an entry (cards, summaries, edited messages) are the same objects from one request to the next,
	 * so the work done on them carries over: a caller must not change them. A public read
	 * (`buildSessionProjection`) makes them anew.
	 */
	buildRequestProjection(): SessionProjection {
		return this.projectBranch("model", this.leafId, this.leafId !== null);
	}

	/**
	 * @internal {@link buildRequestProjection} without a copy for the caller: its lists, entries and messages are those of
	 * the projection the next request extends, which never changes them (it extends copies), so a caller must not change
	 * them either. A session reads it after every update it commits, where copying every entry grew with its history.
	 */
	readRequestProjection(): SessionProjection {
		return this.projectBranch("model", this.leafId, this.leafId !== null, false);
	}

	/**
	 * The projection of `leafId`; `held` reads and keeps the model projection the next request extends. `copy` false gives
	 * an extended projection as it is held, for a caller that only reads it.
	 */
	private projectBranch(
		purpose: "model" | "transcript",
		leafId: string | null,
		held: boolean,
		copy = true,
	): SessionProjection {
		const extended = held ? this.extendHeldModelProjection(copy) : undefined;
		if (extended) return extended;
		let visible = false;
		const projection = buildSessionProjection(
			this.getEntries(),
			leafId,
			this.byId,
			this.sessionId,
			leafId === this.leafId ? this.activeBranch() : leafId === null ? undefined : this.getBranch(leafId),
			purpose,
			() => {
				visible = true;
			},
			this.recoveryState,
		);
		if (leafId === this.leafId) this.projectedEdits = { leafId, visible };
		if (held && leafId !== null) {
			this.modelProjections.set(this.fileEntries, {
				length: this.fileEntries.length,
				header: this.fileEntries[0],
				leafId,
				sessionId: this.sessionId,
				recovery: this.recoveryState,
				visible,
				editedIds: new Set(this.contextEdits > 0 ? collectContextEdits(this.activeBranch() ?? []).keys() : []),
				projection: copyProjection(projection),
			});
		}
		return projection;
	}

	/**
	 * The model projection of the active leaf, from the one held for an earlier leaf when the history since then only
	 * appended entries along the branch to the current leaf. Projecting the whole branch again for every request costs
	 * time in the length of the conversation; this costs what was appended. Undefined when the history changed any
	 * other way (a reload, a released window, a move to another entry, a changed recovery record) or an appended entry
	 * changes what earlier entries contribute.
	 */
	private extendHeldModelProjection(copy: boolean): SessionProjection | undefined {
		const entries = this.fileEntries;
		const held = this.modelProjections.get(entries);
		if (
			held === undefined ||
			held.length > entries.length ||
			held.header !== entries[0] ||
			held.sessionId !== this.sessionId ||
			held.recovery !== this.recoveryState
		)
			return undefined;
		const appended: SessionEntry[] = [];
		let leafId = held.leafId;
		for (let index = held.length; index < entries.length; index++) {
			const entry = entries[index] as SessionEntry;
			if (entry.parentId !== leafId) return undefined;
			appended.push(entry);
			leafId = entry.id;
		}
		if (leafId !== this.leafId) return undefined;
		const projection =
			appended.length === 0 ? held.projection : extendModelProjection(held.projection, appended, held.editedIds);
		if (!projection) return undefined;
		this.modelProjections.set(entries, { ...held, length: entries.length, leafId, projection });
		this.projectedEdits = { leafId, visible: held.visible };
		return copy ? copyProjection(projection) : projection;
	}

	/**
	 * Projects the active branch as it is now, when called. It keeps a copy of the branch's entry list, so entries
	 * appended later, or a compaction that retires these entries before the call, don't change what it projects, and it
	 * keeps none of the entries appended later alive.
	 */
	deferBranchProjection(): () => SessionProjection {
		const leafId = this.leafId;
		const branch = this.activeBranch()?.slice();
		if (branch === undefined) {
			const projection = this.buildSessionProjection("model", leafId);
			return () => projection;
		}
		const sessionId = this.sessionId;
		const recovery = this.recoveryState;
		return () => {
			const leaf = branch.at(-1);
			return buildSessionProjection(
				branch,
				leafId,
				leaf === undefined ? undefined : new Map([[leaf.id, leaf]]),
				sessionId,
				branch,
				"model",
				undefined,
				recovery,
			);
		};
	}

	/** Whether an edit on the active branch changes a row still shown in its transcript. */
	hasContextEdits(): boolean {
		if (this.contextEdits === 0 || this.leafId === null) return false;
		if (this.projectedEdits?.leafId !== this.leafId) this.buildSessionProjection();
		return this.projectedEdits!.visible;
	}

	/** The active branch when the leaf is an entry of this session; undefined lets a stale leaf fall back as before. */
	private activeBranch(): readonly SessionEntry[] | undefined {
		return this.leafId !== null && this.byId.has(this.leafId)
			? this.historyIndex.branch(this.leafId, this.byId, this.branchLinks)
			: undefined;
	}

	/** Build the session context (what gets sent to the LLM). */
	buildSessionContext(): SessionContext {
		const { messages, thinkingLevel, model } = this.buildSessionProjection();
		return { messages, thinkingLevel, model };
	}

	/** @internal Starting or replacing a session installs a new header in slot zero, even for the same public ID. */
	[forkGeneration](): SessionHeader | undefined {
		const header = this.fileEntries[0];
		return header?.type === "session" ? header : undefined;
	}

	/** Get session header. */
	getHeader(): SessionHeader | null {
		const header = this.fileEntries.find((entry) => entry.type === "session");
		return header ? (header as SessionHeader) : null;
	}

	/** Number of entries without copying the session history. */
	getEntryCount(): number {
		return this.byId.size;
	}

	/** Get all session entries (excludes header). Returns a shallow copy. */
	getEntries(): SessionEntry[] {
		return getEntriesWithoutHeader(this.fileEntries);
	}

	/** @internal Explicitly selected entries may be oversized. This never hydrates the manager. */
	async readSelectedEntry(id: string): Promise<SessionEntry | undefined> {
		const held = this.byId.get(id);
		if (held) return held;
		const { store, sessionId, historyEpoch, lastSeq } = this;
		const seq = await this.findEntrySeq(id);
		if (seq === undefined || seq > lastSeq) return undefined;
		const page = await readSessionRange(store, sessionId, seq, seq, historyEpoch);
		if (historyEpoch !== undefined && page.epoch !== historyEpoch)
			throw new SessionConflictError(sessionId, lastSeq, page.lastSeq);
		return page.entries[0]?.id === id ? page.entries[0] : undefined;
	}

	/** The public summarizer/extension hook takes a real array. Materialize only the selected abandoned
	 * segment, only when that consumer exists. Common ancestry is a positional intersection, not a body read. */
	async readAbandonedSegment(
		oldLeaf: string | null,
		targetId: string,
	): Promise<{ entries: SessionEntry[]; commonAncestorId: string | null }> {
		const { store, sessionId, historyEpoch, lastSeq } = this;
		if (!oldLeaf) return { entries: [], commonAncestorId: null };
		const [old, target] = await Promise.all([this.findEntrySeq(oldLeaf), this.findEntrySeq(targetId)]);
		if (old === undefined || target === undefined) return { entries: [], commonAncestorId: null };
		const span = (leaf: number, pivot: number) => {
			const cut = { leaf, first: 1, last: leaf, backward: true, pivot, epoch: historyEpoch };
			return store.readBranchSpan
				? store.readBranchSpan(sessionId, cut)
				: import("./storage/session/snapshot-history.js").then(({ snapshotBranchSpan }) =>
						snapshotBranchSpan(store, sessionId, cut),
					);
		};
		let common = 0;
		for (let pivot = Math.min(old, target); pivot > 0; ) {
			const [a, b] = await Promise.all([span(old, pivot), span(target, pivot)]);
			if (!a || !b) break;
			if (Math.max(a.start, b.start) <= Math.min(a.end, b.end)) {
				common = Math.min(a.end, b.end);
				break;
			}
			pivot = Math.min(a.end, b.end);
		}
		let commonAncestorId: string | null = null;
		const entries: SessionEntry[] = [];
		for await (const { items } of historyPages(store, sessionId, historyEpoch, lastSeq, {
			branchLeafSeq: old,
			fromSeq: Math.max(1, common),
			toSeq: old,
		}))
			for (const item of items) {
				if (item.seq === common && !("entry" in item)) {
					commonAncestorId = (
						await (
							await import("./storage/session/chunked-resume-projection.js")
						).chunkedAnswerHeader(historyChunks(store, sessionId, historyEpoch, item, {}))
					).id;
					continue;
				}
				const entry =
					"entry" in item
						? item.entry
						: (await readSessionRange(store, sessionId, item.seq, item.seq, historyEpoch)).entries[0]!;
				if (item.seq === common) commonAncestorId = entry.id;
				else entries.push(this.byId.get(entry.id) ?? entry);
			}
		return { entries, commonAncestorId };
	}

	/** @internal Capture all readers before an explicit archive view awaits. An open selector can outlive a
	 * manager switch; its previews and its search must still be from the same tree as the headings. */
	captureArchive() {
		const { store, sessionId, historyEpoch, lastSeq, leafId } = this;
		const held = new Map(this.getEntries().map((entry) => [this.entrySeqs.get(entry.id)!, entry]));
		return {
			sessionId,
			leafId,
			through: lastSeq,
			held,
			async *outline(signal?: AbortSignal) {
				const { treeOutlineEntry, treeOutlinePages } = await import("./storage/session/tree-outline.js");
				for await (const page of treeOutlinePages(store, sessionId, historyEpoch, lastSeq, signal))
					yield page.map((row) => {
						const local = held.get(row.seq);
						return local ? treeOutlineEntry(row.seq, local) : row;
					});
			},
			pages: (options: SessionHistoryReadOptions = {}) =>
				historyPages(store, sessionId, historyEpoch, lastSeq, options),
			chunks: (ref: OversizedSessionEntry, signal?: AbortSignal) =>
				historyChunks(store, sessionId, historyEpoch, ref, { signal }),
			async *bytes(seq: number, signal?: AbortSignal): AsyncGenerator<Uint8Array, void> {
				if (seq < 1 || seq > lastSeq) throw new RangeError("Entry is outside the captured session");
				if (store.readEntrySizes && store.readEntryChunk) {
					const size = await store.readEntrySizes(sessionId, seq, seq);
					if (
						(historyEpoch !== undefined && size.epoch !== historyEpoch) ||
						size.lastSeq < lastSeq ||
						size.sizes[0]?.seq !== seq
					)
						throw new SessionConflictError(sessionId, lastSeq, size.lastSeq);
					yield* historyChunks(
						store,
						sessionId,
						size.epoch,
						{ kind: "oversized", sessionId, epoch: size.epoch, seq, bytes: size.sizes[0].bytes },
						{ signal },
					);
				} else {
					const r = await readSessionRange(store, sessionId, seq, seq, historyEpoch);
					if (historyEpoch !== undefined && r.epoch !== historyEpoch)
						throw new SessionConflictError(sessionId, lastSeq, r.lastSeq);
					yield Buffer.from(JSON.stringify(r.entries[0]));
				}
			},
		};
	}

	/** Read the topology at this view's cut, not the body of every entry. Current SDK objects can have
	 * local edits, so their outline takes precedence over the durable projection. */
	readTreeOutline(signal?: AbortSignal) {
		return this.captureArchive().outline(signal);
	}

	/** Get the session as a tree structure. Returns a shallow defensive copy of all entries. */
	getTree(): SessionTreeNode[] {
		return buildSessionTree(this.getEntries(), this.labelsById, this.labelTimestampsById);
	}

	/** @internal The raw branch may contain a sparse pre-window assistant needed for model state. It is not proof
	 * of an unedited answer. Consult only the complete window and the answer recovered for its exact prefix. */
	getLastBranchAnswer(): string | undefined {
		if (this.leafId === null) return undefined;
		return (
			lastBranchAnswer(this.getBranch(), (entry) => (this.entrySeqs.get(entry.id) ?? 0) >= this.answerWindowStart) ??
			this.priorAnswer
		)?.text;
	}

	private async prepareBranchTarget(id: string): Promise<SelectedWindow | undefined> {
		if (!this.hasFullHistory() && id !== this.leafId) {
			// Rewinding within the complete window does not need the archive. Keep caller-mutated entries
			// and permit a local move even if the backing store was deleted after this session opened.
			if (this.byId.has(id)) {
				const path = this.getBranch();
				const boundary = getLatestCompactionBoundaryEntry(path);
				const from = path.findIndex((entry) => entry.id === id);
				if (
					from >= 0 &&
					(!boundary || from >= path.indexOf(boundary)) &&
					!path.slice(from + 1).some((entry) => entry.type === "context_edit")
				)
					return undefined;
			}
			if (!this.store.readResume || !this.store.readRange) {
				const target = await (await import("./storage/session/snapshot-history.js")).snapshotWindow(
					this.store,
					this.sessionId,
					id,
					this.lastSeq,
					this.historyEpoch,
				);
				if (target.leafId !== id) throw new SessionEntryError(id, "missing");
				return target;
			}
			let resume: SessionResume;
			if (this.store.readResumeAt)
				resume = await this.store.readResumeAt(this.sessionId, id, this.lastSeq, { deferChildRecords: true });
			else {
				resume = await this.store.readResume(this.sessionId, id, { deferChildRecords: true });
				if (
					resume.lastSeq > this.lastSeq &&
					(this.historyEpoch === undefined || resume.epoch === this.historyEpoch)
				) {
					if (this.store.readEntrySizes && this.store.readEntryChunk) {
						const { pinnedBranchResume } = await import("./storage/session/pinned-branch-resume.js");
						resume = await pinnedBranchResume(
							this.store,
							this.recordHeader(),
							this.historyEpoch ?? resume.epoch,
							this.lastSeq,
							id,
						);
					} else {
						// A legacy custom store has neither a pinned index nor byte pages. Only this explicitly
						// requested local navigation may borrow its snapshot; it never becomes the manager's history.
						const snapshot = await this.store.load(this.sessionId);
						const knownEpoch =
							snapshot.epoch ??
							(await this.store.readRange!(this.sessionId, 1, 0)).epoch ??
							(await this.store.readResume(this.sessionId, id)).epoch;
						if (
							snapshot.lastSeq < this.lastSeq ||
							snapshot.entries[this.lastSeq - 1]?.id !== this.lastEntryId ||
							(this.historyEpoch !== undefined && knownEpoch !== this.historyEpoch)
						)
							throw new SessionConflictError(this.sessionId, this.lastSeq, snapshot.lastSeq);
						resume = {
							...sessionResumeOf(
								this.recordHeader(),
								snapshot.entries.slice(0, this.lastSeq),
								id,
								undefined,
								isProxy,
							),
							epoch: snapshot.epoch ?? resume.epoch,
						};
					}
				}
			}
			if (resume.lastSeq !== this.lastSeq || (this.historyEpoch !== undefined && resume.epoch !== this.historyEpoch))
				throw new SessionConflictError(this.sessionId, this.lastSeq, resume.lastSeq);
			if (resume.leafId !== id) throw new SessionEntryError(id, "missing");
			return withPriorAnswer(this.store, resume);
		}
		await this.requireEntry(id);
		return undefined;
	}

	/** Start a new branch from an earlier entry. */
	branch(branchFromId: string): Promise<void> {
		return this.runMutation(async () => {
			const target = await this.prepareBranchTarget(branchFromId);
			if (target) this.restoreOpened({ resume: target }, this.sessionFile);
			this.leafId = branchFromId;
			this.changeVersion++;
		});
	}

	/** Reset the leaf pointer to null (before any entries). */
	resetLeaf(): Promise<void> {
		return this.runMutation(async () => {
			this.leafId = null;
			this.changeVersion++;
		});
	}

	/**
	 * Move the leaf like `branch()`, or like `resetLeaf()` for `null`, and record the move, so the session reopens at the
	 * new leaf instead of its last entry. The record is a non-context entry under the new leaf; the tree omits it.
	 */
	recordBranch(branchFromId: string | null): Promise<void> {
		return this.runMutation(async () => {
			const target = branchFromId === null ? undefined : await this.prepareBranchTarget(branchFromId);
			await this._appendEntry(createCustomEntry(LEAF_MOVE_ENTRY_TYPE, undefined, this.byId, branchFromId), target);
			this.leafId = branchFromId;
			this.changeVersion++;
		});
	}

	/** Start a new branch with a summary of the abandoned path. */
	branchWithSummary<T = SessionJsonValue>(
		branchFromId: string | null,
		summary: string,
		details?: T,
		fromHook?: boolean,
		usage?: import("@bastani/atomic-ai/compat").Usage,
		fromId?: string,
	): Promise<string> {
		return this.runMutation(async () => {
			const previous = fromId ?? this.leafId ?? "root";
			const target = branchFromId === null ? undefined : await this.prepareBranchTarget(branchFromId);
			const entry: BranchSummaryEntry = createBranchSummaryEntry(
				branchFromId,
				previous,
				summary,
				details,
				usage,
				fromHook,
				this.byId,
			);
			return (await this._appendEntry(entry, target)).id;
		});
	}

	/**
	 * Switch to a new session holding the branch from the root to `leafId`. With `history: "tail"` it holds only what a
	 * resume of this session at `leafId` loads: the entries from the latest clear or compaction boundary on that branch
	 * through `leafId`, with the settings kept from before the boundary, so its context is the branch's context (#5500).
	 * A session opened at `leafId` with `history: "tail"` already holds exactly that, and nothing more is read.
	 */
	createBranchedSession(
		leafId: string,
		options?: { readonly history?: "tail"; readonly id?: string },
	): Promise<string | undefined> {
		return this.runMutation(async () => {
			const id = options?.id ?? createSessionId();
			assertValidSessionId(id);
			if (options?.history !== undefined && options.history !== "tail")
				throw new TypeError(
					'createBranchedSession() accepts only history: "tail"; leave the option out to copy the whole branch.',
				);
			if (options?.history === "tail") {
				const receipts = new Map<string, OversizedSessionEntry>();
				return this.installFork(
					leafId,
					await this.forkWindow(await this.contextBranch(leafId), leafId, "branch", receipts),
					receipts,
					true,
					undefined,
					undefined,
					id,
				);
			}
			if (
				!this.store.readEntrySizes ||
				!this.store.readRange ||
				!this.store.readEntryChunk ||
				!this.store.readBranchSpan
			) {
				const entries = await this.legacyForkEntries();
				const index = buildSessionIndex(entries);
				return this.installFork(
					leafId,
					recordedSessionBranch(entries, leafId),
					new Map(),
					false,
					index,
					undefined,
					id,
				);
			}
			const leaf = await this.findEntrySeq(leafId);
			if (leaf === undefined) throw new SessionEntryError(leafId, "missing");
			const { humanForkStream } = await import("./storage/session/branch-fork-source.js");
			const seed = humanForkStream(
				this.sessionId,
				this.historyEpoch,
				this.lastSeq,
				leaf,
				leafId,
				this.labelsById,
				this.labelTimestampsById,
			);
			const record = this.recordHeader(createSessionHeader(id, this.cwd, new Date().toISOString(), this.sessionId));
			const store = await this.storeForNewSession();
			const location =
				store instanceof JsonlSessionStore
					? this.sessionDir
						? createSessionFilePath(this.sessionDir, record.createdAt, record.id)
						: store.locationFor(record)
					: undefined;
			await createForkArchive(
				store,
				record,
				seed,
				{ store: this.store, sessionId: this.sessionId, epoch: this.historyEpoch, receipts: new Map(), hashes: [] },
				location,
			);
			const opened = await readStoredSession(store, record.id, undefined);
			this.store = store;
			this.restoreOpened(opened, location);
			this.markSessionStarted();
			return this.sessionFile;
		});
	}

	private async installFork(
		leafId: string,
		path: SessionEntry[],
		receipts = new Map<string, OversizedSessionEntry>(),
		preserveReceiptLinks = true,
		labels?: Pick<ReturnType<typeof buildSessionIndex>, "labelsById" | "labelTimestampsById">,
		internal?: boolean,
		id?: string,
	): Promise<string | undefined> {
		const result = createBranchedSessionState({
			leafId,
			cwd: this.cwd,
			parentSessionId: this.sessionId,
			id,
			path,
			preserveReceiptLinks,
			labelsById: labels?.labelsById ?? this.labelsById,
			labelTimestampsById: labels?.labelTimestampsById ?? this.labelTimestampsById,
			internal,
		});
		const header = result.fileEntries[0] as SessionHeader;
		const entries = getEntriesWithoutHeader(result.fileEntries);
		const record = this.recordHeader(header);
		const hashes = sessionBlobHashes(this.store, entries);
		const store = await this.storeForNewSession();
		const location =
			store instanceof JsonlSessionStore
				? this.sessionDir
					? createSessionFilePath(this.sessionDir, record.createdAt, record.id)
					: store.locationFor(record)
				: undefined;
		assertSessionBlobStore(store, record.id, hashes.length);
		const created = await createForkArchive(
			store,
			record,
			entries,
			{ store: this.store, sessionId: this.sessionId, epoch: this.historyEpoch, hashes, receipts },
			location,
		);
		this.store = store;
		// The child holds exactly the entries just written, in the generation the write reports: it opens from them, without
		// reading them back (#6560). Not when a receipt stands for bytes only the store holds, or the store gave no
		// generation of its own.
		if (receipts.size === 0 && created.epoch !== undefined && created.lastSeq === entries.length) {
			const { windowFromSnapshot } = await import("./storage/session/snapshot-history.js");
			const snapshot = {
				header: record,
				entries: created.entries ?? entries,
				lastSeq: created.lastSeq,
				epoch: created.epoch,
			};
			this.restoreOpened(
				{ resume: windowFromSnapshot(snapshot, undefined, undefined, undefined, isProxy) },
				location,
			);
		} else this.restoreOpened(await readStoredSession(store, record.id, undefined), location);
		this.importRepairs = created.repaired ?? [];
		if (this.importRepairs.length > 0) this.historyRepairListener?.(this.importRepairs);
		this.markSessionStarted();
		return this.sessionFile;
	}

	/**
	 * The entries a fork of session `sessionId` at `entryId`, or at its leaf, copies (#5500): what a resume of the session
	 * at that entry loads, on the branch to it, as recorded and with their ids, linked into one branch. Labels set after
	 * that entry are not added. Only those entries are read when the store resumes from a saved index. Undefined when the
	 * session has no such entry.
	 */
	static async readForkedBranch(
		store: SessionStore,
		sessionId: string,
		point?: string | { readonly checkpoint: true },
	): Promise<SessionEntry[] | undefined> {
		const entryId = typeof point === "string" ? point : undefined;
		const source = await SessionManager.open(store, sessionId, undefined, {
			history: "tail",
			...(entryId === undefined ? {} : { leafId: entryId }),
		});
		const leafId = entryId ?? source.getLeafId();
		if (leafId === null || source.getEntry(leafId) === undefined) return undefined;
		return source.forkWindow(await source.contextBranch(leafId), leafId, point === undefined ? "session" : "branch");
	}

	/**
	 * Keep a launch point, not the live parent or a list of the entries that happen to be resident now. The fork is
	 * created in this session's store; `internal` marks it internal, as a subagent's own session is.
	 */
	captureFork(leafId: string, options?: Pick<NewSessionOptions, "internal">): () => Promise<SessionManager> {
		return SessionManager.capturedFork(
			this.store,
			this.sessionId,
			this.cwd,
			this.sessionDir,
			this.historyEpoch,
			this.lastSeq,
			leafId,
			options?.internal,
		);
	}

	/** Open a child at the committed fork point supplied by an SDK caller. */
	static forkContext(store: SessionStore, sessionId: string, leafId: string, cwd: string): Promise<SessionManager> {
		return SessionManager.capturedFork(store, sessionId, cwd, "", undefined, undefined, leafId)();
	}

	private static capturedFork(
		store: SessionStore,
		sessionId: string,
		cwd: string,
		sessionDir: string,
		epoch: string | undefined,
		watermark: number | undefined,
		leafId: string,
		internal?: boolean,
	): () => Promise<SessionManager> {
		return async () => {
			const bounded = store.readForkWindow;
			const window = bounded
				? await bounded.call(store, sessionId, leafId, { archivedReceipts: true, omitUncopiedRecords: true })
				: (await import("./storage/session/fork-window.js")).fullForkWindow(await store.load(sessionId), leafId);
			if (!window || !leafId) throw new SessionEntryError(leafId, "missing");
			if (window.header.id !== sessionId) throw new SessionIdMismatchError(sessionId, window.header.id);
			if (
				(epoch !== undefined && window.epoch !== undefined && window.epoch !== epoch) ||
				(watermark !== undefined && window.lastSeq < watermark)
			)
				throw new SessionConflictError(sessionId, watermark ?? 0, window.lastSeq);
			const source = new SessionManager(store, cwd, sessionDir);
			source.restore({ header: window.header, entries: [], epoch: window.epoch, lastSeq: window.lastSeq });
			const labels = buildSessionIndex(window.labels);
			source.labelsById = labels.labelsById;
			source.labelTimestampsById = labels.labelTimestampsById;
			const receipts = new Map<string, OversizedSessionEntry>();
			const entries = bounded
				? await includeNamedForkOutputs(
						forkContextPath(
							window.entries,
							sessionId,
							(await import("./storage/session/fork-window.js")).forkDisplayEvidence(window.entries),
						),
						store,
						sessionId,
						leafId,
						window.epoch,
						watermark ?? window.lastSeq,
						"branch",
						receipts,
						window.damagedHistoryLinks ? await store.findEntrySeq?.(sessionId, leafId) : undefined,
					)
				: window.entries;
			await source.installFork(leafId, entries, receipts, !!bounded, undefined, internal);
			return source;
		};
	}

	private async forkWindow(
		path: SessionEntry[],
		leafId: string | null,
		scope: "branch" | "session" = "branch",
		receipts?: Map<string, OversizedSessionEntry>,
	): Promise<SessionEntry[]> {
		const damaged = this.getHistoryWarning() !== undefined;
		const leafSeq = damaged && leafId !== null ? await this.findEntrySeq(leafId) : undefined;
		return includeNamedForkOutputs(
			forkContextPath(path, this.sessionId),
			this.store,
			this.sessionId,
			leafId,
			this.historyEpoch,
			this.lastSeq,
			scope,
			receipts,
			leafSeq,
		);
	}

	/**
	 * `open` of a session in `store`. With `keepReadHoldFor`, an agent directory, the read's open-mark hold is taken for
	 * it and kept for the admission that follows, until `READ_HOLD_WINDOW_MS` passes; see `ADMIT_SESSION_MANAGER_OPEN`.
	 */
	private static openStored(
		store: SessionStore,
		sessionId: string,
		cwdOverride: string | undefined,
		options: SessionOpenOptions | undefined,
		keepReadHoldFor?: string,
	): Promise<SessionManager> {
		return openInProcess(storeSessionKey(store, sessionId), async (forWrite) => {
			const keep: ReadHoldKeeper | undefined =
				keepReadHoldFor !== undefined && !forWrite ? { agentDir: keepReadHoldFor } : undefined;
			const opened = await readStoredSession(store, sessionId, options, keep);
			try {
				const header = openedHeader(opened);
				if (header.id !== sessionId) throw new SessionIdMismatchError(sessionId, header.id);
				const manager = new SessionManager(
					store,
					cwdOverride ?? header.cwd,
					store instanceof JsonlSessionStore ? store.descriptor.location : "",
				);
				manager.restoreOpened(
					opened,
					store instanceof JsonlSessionStore ? await store.findFile(sessionId) : undefined,
				);
				if (manager.sessionFile) manager.sessionDir = dirname(manager.sessionFile);
				if (!forWrite) noteOpenedInProcess(manager);
				const hold = keep?.hold;
				if (hold !== undefined) {
					keep!.hold = undefined;
					// A session nothing admits in time gives its hold back, and its admission then puts the mark again.
					const deadline = setTimeout(() => void releaseReadHold(manager).catch(() => {}), READ_HOLD_WINDOW_MS);
					deadline.unref?.();
					pendingReadHolds.set(manager, { ...hold, store, sessionId, agentDir: keep!.agentDir, deadline });
				}
				return manager;
			} finally {
				await keep?.hold?.release();
			}
		});
	}

	/**
	 * @internal The CLI's live resume (`OPEN_SESSION_KEEPING_READ_HOLD`): `open` of a session in `store` that keeps the
	 * read's open-mark hold, taken for `agentDir`, for the admission that follows in this process with the same
	 * `agentDir` (see `ADMIT_SESSION_MANAGER_OPEN`). The hold goes back after `READ_HOLD_WINDOW_MS` if nothing admits the
	 * session, or at once through `RELEASE_SESSION_READ_HOLD`.
	 */
	static [OPEN_SESSION_KEEPING_READ_HOLD](
		store: SessionStore,
		sessionId: string,
		agentDir: string,
		cwdOverride?: string,
		options?: SessionOpenOptions,
	): Promise<SessionManager> {
		return SessionManager.openStored(store, sessionId, cwdOverride, options, agentDir);
	}

	/** @internal Releases the read's open-mark hold kept for this session's admission, if any; see above. */
	[RELEASE_SESSION_READ_HOLD](): Promise<void> {
		return releaseReadHold(this);
	}

	/** Resolve the selected stored branch even when an earlier clear has retired its first kept span. */
	private async contextBranch(leafId: string): Promise<SessionEntry[]> {
		const { resume } = await readStoredSession(this.store, this.sessionId, { leafId });
		if (this.historyEpoch !== undefined && resume.epoch !== this.historyEpoch)
			throw new SessionConflictError(this.sessionId, this.lastSeq, resume.lastSeq);
		if (resume.leafId !== leafId) throw new SessionEntryError(leafId, "missing");
		return [...resume.state.filter((held) => held.onBranch), ...resume.branch]
			.sort((left, right) => left.seq - right.seq)
			.map((held) => held.entry);
	}

	private markForkOrigin(source: SessionStore): void {
		if (
			source === this.store ||
			(source instanceof JsonlSessionStore &&
				this.store instanceof JsonlSessionStore &&
				pathsEqual(source.descriptor.location, this.store.descriptor.location))
		)
			return;
		this.fileEntries[0] = { ...this.getHeader()!, parentInOtherStore: true };
	}

	async forkTo(cwd: string, sessionDir?: string | SessionStore, options?: NewSessionOptions): Promise<SessionManager> {
		const store =
			typeof sessionDir === "string"
				? await JsonlSessionStore.open(sessionDir, { exactDirectory: true, scanExisting: false })
				: (sessionDir ?? (await resolveSessionStore(cwd)));
		const directory = store instanceof JsonlSessionStore ? store.descriptor.location : "";
		return SessionManager.constructWithStore(store, store !== sessionDir, async () => {
			const source = this.store,
				sessionId = this.sessionId,
				epoch = this.historyEpoch,
				through = this.lastSeq;
			// Capture the append-order row references before the asynchronous backing check. A source may switch
			// sessions or clear while its captured copy is being written. Never load a partial manager for this.
			const held =
				this.hasFullHistory() && this.fileEntries.length === through + 1 ? this.fileEntries.slice() : undefined;
			const relation = await resolveForkStoreRelation(source, store);
			const a = forkScope(source);
			const captured =
				relation !== "different" && held && a && forkScope(store) && store.readEntrySizes
					? await (await import("./storage/session/resident-fork-rows.js")).residentForkRows(held, through)
					: undefined;
			const manager = new SessionManager(store, cwd, directory, { ...options, parentSession: sessionId });
			const receipts = new Map<string, OversizedSessionEntry>();
			// The resident rows go as they are held, plain-data edits made before the clone included: a store that shares
			// history names the rows it read unchanged (#6560), and one that copies stores them as `create` does.
			const data =
				relation === "different"
					? await this.forkWindow(this.getBranch(), this.getLeafId(), "session", receipts)
					: !source.readEntrySizes || !source.readRange || !source.readEntryChunk
						? await this.legacyForkEntries()
						: (captured ??
							(await import("./storage/session/branch-fork-source.js")).completeSessionForkStream(
								sessionId,
								epoch,
								through,
							));
			if (relation === "different") manager.markForkOrigin(source);
			const hashes = "read" in data ? [] : sessionBlobHashes(source, data);
			assertSessionBlobStore(store, manager.sessionId, hashes.length);
			const reader = relation === "same" && a?.kind === "sql" ? store : source;
			const created = await createForkArchive(
				store,
				manager.recordHeader(),
				data,
				{ store: reader, sessionId, epoch, hashes, receipts },
				manager.sessionFile,
			);
			if (
				captured &&
				!created.repaired?.length &&
				created.epoch !== undefined &&
				created.lastSeq === captured.length &&
				store.readEntrySizes
			) {
				const head = await store.readEntrySizes(manager.sessionId, 1, 0);
				if (head.epoch !== created.epoch)
					throw new SessionConflictError(manager.sessionId, created.lastSeq, head.lastSeq);
				if (head.lastSeq === created.lastSeq) {
					const { windowFromSnapshot } = await import("./storage/session/snapshot-history.js");
					manager.restoreOpened(
						{
							resume: windowFromSnapshot(
								{
									header: manager.recordHeader(),
									entries: captured,
									lastSeq: created.lastSeq,
									epoch: created.epoch,
								},
								undefined,
								undefined,
								undefined,
								isProxy,
							),
						},
						manager.sessionFile,
					);
					manager.markSessionStarted();
					return manager;
				}
			}
			const opened = await readStoredSession(store, manager.sessionId, undefined);
			const stamp =
				opened.resume.archiveOnlyEpoch && !("read" in data)
					? (await import("./storage/session/snapshot-cut.js")).snapshotStamp({
							header: manager.recordHeader(),
							entries: data,
							lastSeq: created.lastSeq,
						})
					: created.epoch;
			if (stamp !== undefined && opened.resume.epoch !== stamp)
				throw new SessionConflictError(manager.sessionId, created.lastSeq, opened.resume.lastSeq);
			manager.restoreOpened(opened, manager.sessionFile);
			manager.importRepairs = created.repaired ?? [];
			manager.markSessionStarted();
			return manager;
		});
	}

	static async importFromJsonl(
		inputPath: string,
		cwd: string,
		sessionDir?: string | SessionStore,
		beforeWrite?: (id: string) => Promise<void>,
	): Promise<SessionManager> {
		const store =
			typeof sessionDir === "string"
				? await JsonlSessionStore.open(sessionDir, { exactDirectory: true, scanExisting: false })
				: (sessionDir ?? (await resolveSessionStore(cwd)));
		return SessionManager.constructWithStore(store, store !== sessionDir, () =>
			new SessionManager(
				store,
				cwd,
				store instanceof JsonlSessionStore ? store.descriptor.location : "",
			).importFromJsonl(inputPath, undefined, beforeWrite),
		);
	}
	private static async constructWithStore(
		store: SessionStore,
		owned: boolean,
		construct: () => Promise<SessionManager>,
	): Promise<SessionManager> {
		try {
			return await construct();
		} catch (error) {
			if (owned) {
				try {
					await store.close();
				} catch (cause) {
					throw new StorageRollbackError(error as StorageFailureCause, cause as StorageFailureCause);
				}
			}
			throw error;
		}
	}

	static async create(cwd: string, sessionDir?: string, options?: NewSessionOptions): Promise<SessionManager>;
	static async create(store: SessionStore, cwd: string, options?: NewSessionOptions): Promise<SessionManager>;
	static async create(
		cwdOrStore: string | SessionStore,
		directoryOrCwd?: string,
		options?: NewSessionOptions,
	): Promise<SessionManager> {
		const cwd = typeof cwdOrStore === "string" ? cwdOrStore : (directoryOrCwd ?? process.cwd());
		if (typeof cwdOrStore === "string" && directoryOrCwd === undefined) {
			const store = await resolveSessionStore(cwd);
			return SessionManager.constructWithStore(store, true, () => SessionManager.create(store, cwd, options));
		}
		const directory =
			typeof cwdOrStore === "string"
				? directoryOrCwd
					? normalizePath(directoryOrCwd)
					: getDefaultSessionDirPath(cwd)
				: cwdOrStore instanceof JsonlSessionStore
					? cwdOrStore.descriptor.location
					: "";
		const store =
			typeof cwdOrStore === "string"
				? await JsonlSessionStore.open(directory, { exactDirectory: true, scanExisting: false })
				: cwdOrStore;
		return SessionManager.constructWithStore(store, store !== cwdOrStore, async () => {
			const manager = new SessionManager(store, cwd, directory, options);
			if (typeof cwdOrStore !== "string" && store instanceof JsonlSessionStore) {
				manager.sessionFile = store.locationFor(manager.recordHeader());
				manager.sessionDir = dirname(manager.sessionFile);
			}
			await manager.initialize();
			noteOpenedInProcess(manager);
			return manager;
		});
	}

	static async open(
		path: string,
		sessionDir?: string,
		cwdOverride?: string,
		options?: SessionOpenOptions,
	): Promise<SessionManager>;
	static async open(
		store: SessionStore,
		sessionId: string,
		cwdOverride?: string,
		options?: SessionOpenOptions,
	): Promise<SessionManager>;
	static async open(
		pathOrStore: string | SessionStore,
		directoryOrId?: string,
		cwdOverride?: string,
		options?: SessionOpenOptions,
	): Promise<SessionManager> {
		if (typeof pathOrStore !== "string")
			return SessionManager.openStored(pathOrStore, directoryOrId!, cwdOverride, options);
		const path = resolvePath(pathOrStore);
		return openInProcess(sessionFileKey(path), async (forWrite) => {
			const { store, opened } = await openSessionFileWindow(path, cwdOverride, options);
			const manager = new SessionManager(
				store,
				cwdOverride ?? openedHeader(opened).cwd,
				directoryOrId ?? dirname(path),
			);
			manager.restoreOpened(opened, path);
			if (!forWrite) noteOpenedInProcess(manager);
			return manager;
		});
	}

	static async continueRecent(
		cwd: string,
		sessionDir?: string,
		options?: { includeInternal?: boolean } & SessionOpenOptions,
	): Promise<SessionManager>;
	static async continueRecent(
		store: SessionStore,
		cwd: string,
		options?: { includeInternal?: boolean } & SessionOpenOptions,
	): Promise<SessionManager>;
	static async continueRecent(
		cwdOrStore: string | SessionStore,
		directoryOrCwd?: string,
		options?: { includeInternal?: boolean } & SessionOpenOptions,
	): Promise<SessionManager> {
		const cwd = typeof cwdOrStore === "string" ? cwdOrStore : directoryOrCwd!;
		if (typeof cwdOrStore === "string" && directoryOrCwd === undefined) {
			const store = await resolveSessionStore(cwd);
			return SessionManager.constructWithStore(store, true, () =>
				SessionManager.continueRecent(store, cwd, options),
			);
		}
		const directory =
			typeof cwdOrStore === "string"
				? await continueFolder(directoryOrCwd ?? getDefaultSessionDirPath(cwd), cwd, options?.includeInternal)
				: "";
		const store =
			typeof cwdOrStore === "string"
				? await JsonlSessionStore.open(directory, { exactDirectory: true, scanExisting: false })
				: cwdOrStore;
		return SessionManager.constructWithStore(store, store !== cwdOrStore, async () => {
			const recent = await findMostRecentResumable(store, {
				cwd: resolvePath(cwd),
				includeInternal: options?.includeInternal,
			});
			const manager = new SessionManager(store, cwd, directory);
			if (recent) manager.restoreOpened(await readStoredSession(store, recent.id, options), recent.location);
			else await manager.initialize();
			return manager;
		});
	}

	async inMemoryBranch(cwd: string): Promise<SessionManager> {
		const header = this.getHeader();
		if (!header) throw new Error("Session header is missing");
		const path = this.getBranch().map((entry, index, branch) => {
			const parentId =
				branch[index - 1]?.id ??
				(entry.parentId != null && isDetachedReceipt(entry) && !this.entrySeqs.has(entry.parentId)
					? entry.parentId
					: null);
			return parentId === entry.parentId ? entry : { ...entry, parentId };
		});
		return SessionManager.inMemory(cwd, undefined, [header, ...path]);
	}

	/** @internal Install a complete linear private window and its native recovery evidence without
	 * re-decoding the same displayed rows through a second resume projection. */
	static async openLinearPrivateMirror(
		store: MemorySessionStore,
		sessionId: string,
		cwd: string,
		changes: ReadonlyMap<number, SessionEntry>,
		decoded?: SessionEntry[],
	) {
		const complete = await store.readPrivateLinearWindow(sessionId, changes, decoded);
		if (!complete) return undefined;
		const manager = new SessionManager(store, cwd, "");
		manager.restore(complete.snapshot);
		const { workflowStarts, admissionDigests, ...recovery } = complete.recovery;
		manager.workflowStarts = { ...workflowStarts };
		manager.admissionKeys = new SessionKeyDigests(admissionDigests);
		manager.recoveryState = { ...recovery, admissionDigests: "" };
		return manager;
	}

	static inMemory(cwd?: string, options?: NewSessionOptions): SessionManager;
	static inMemory(
		cwd: string,
		options: NewSessionOptions | undefined,
		entries: readonly FileEntry[],
	): Promise<SessionManager>;
	static inMemory(
		cwd: string = process.cwd(),
		options?: NewSessionOptions,
		entries?: readonly FileEntry[],
	): SessionManager | Promise<SessionManager> {
		const manager = new SessionManager(
			markPrivateMemorySessionStore(new MemorySessionStore(createSessionCwdMatcherAsync)),
			cwd,
			"",
			options,
		);
		if (entries !== undefined) return manager.seedPrivateSession(entries);
		manager.mutation = manager.initialize();
		return manager;
	}

	private async seedPrivateSession(entries: readonly FileEntry[]): Promise<SessionManager> {
		const start = entries[0]?.type === "session" ? 1 : 0;
		const header = start ? validateSessionFileEntries([entries[0]!], "in-memory session") : this.getHeader()!;
		const record = this.recordHeader(header);
		const input = entries.slice(start) as SessionEntry[];
		validateSessionEntryStructure(input, "in-memory session");
		const prepared = repairSessionParentWrites(record.id, input);
		const created = await this.store.create(record, []);
		let seq = 0;
		for (let i = 0; i < prepared.entries.length; i += SESSION_HISTORY_PAGE_ENTRIES) {
			if (i > 0) await yieldToEventLoop();
			const page = prepared.entries.slice(i, i + SESSION_HISTORY_PAGE_ENTRIES);
			seq = (await this.store.append(record.id, page, { expectSeq: seq, epoch: created.epoch })).lastSeq;
		}
		this.restoreOpened(await readStoredSession(this.store, record.id, undefined));
		this.importRepairs = prepared.repaired;
		return this;
	}

	/**
	 * Fork the saved file at `sourcePath` (an export, or a session file opened by path). A destination proven to be
	 * another collection gets the window copy with the parent's ID; any other gets every row of the file in append
	 * order, as a whole-session clone. Rows stream from the open file to the destination, which publishes the child
	 * only after the last row. Inline tool outputs are read one receipt at a time; see takeInlineToolOutputEntry.
	 */
	static async forkFrom(
		sourcePath: string,
		targetCwd: string,
		sessionDir?: string | SessionStore,
		options?: NewSessionOptions,
	): Promise<SessionManager> {
		const path = resolvePath(sourcePath);
		const sourceStore = await JsonlSessionStore.open(dirname(path), { exactDirectory: true, scanExisting: false });
		try {
			return await sourceStore[withForkFileWindow](path, async (file, history) => {
				const source: ExportedSource = { history, file, id: file.header.id };
				const into = async (
					store: SessionStore,
					directory: string,
					windowed: ExportedWindow | undefined,
				): Promise<SessionManager> => {
					const manager = new SessionManager(store, targetCwd, directory, {
						...options,
						parentSession: source.id,
					});
					if (windowed) {
						manager.markForkOrigin(sourceStore);
						assertSessionBlobStore(store, manager.sessionId, windowed.outputs.size);
						manager.fileEntries.push(...windowed.entries);
						await file.unchanged();
						await manager.initialize();
						await storeInlineToolOutputs(store, manager.sessionId, source.id, windowed.outputs);
						manager._buildIndex();
						return manager;
					}
					const outputs = new Map<string, number>();
					const created = await createForkArchive(
						store,
						manager.recordHeader(),
						exportedSessionStream(source, outputs, async () => {
							await file.unchanged();
							assertSessionBlobStore(store, manager.sessionId, outputs.size);
						}),
						// The history reader has no blobs: inline outputs are stored below, never copied as blobs.
						{
							store: history as SessionStore,
							sessionId: source.id,
							epoch: file.epoch,
							hashes: [],
							receipts: new Map(),
						},
						manager.sessionFile,
					);
					const receipts = new Map<string, () => Promise<SessionEntry>>();
					for (const [hash, seq] of outputs) receipts.set(hash, () => readExportedEntry(source, seq));
					await storeInlineToolOutputs(store, manager.sessionId, source.id, receipts);
					const opened = await readStoredSession(store, manager.sessionId, undefined);
					if (created.epoch !== undefined && opened.resume.epoch !== created.epoch)
						throw new SessionConflictError(manager.sessionId, created.lastSeq, opened.resume.lastSeq);
					manager.restoreOpened(opened, manager.sessionFile);
					manager.importRepairs = created.repaired ?? [];
					manager.markSessionStarted();
					return manager;
				};
				if (typeof sessionDir === "string") {
					// Decide before opening, which creates the directory: a window copy is checked before anything is written.
					const relation = await exactDirectoryRelation(dirname(path), sessionDir);
					const windowed = relation === "different" ? await exportedWindow(source) : undefined;
					const store = await JsonlSessionStore.open(sessionDir, { exactDirectory: true, scanExisting: false });
					return SessionManager.constructWithStore(store, true, async () => {
						// A path which did not exist at validation can open as an alias of the source, or vice versa.
						const opened = await resolveForkStoreRelation(sourceStore, store);
						return into(
							store,
							sessionDir,
							opened === "different" ? (windowed ?? (await exportedWindow(source))) : undefined,
						);
					});
				}
				const store = sessionDir ?? (await resolveSessionStore(targetCwd));
				return SessionManager.constructWithStore(store, store !== sessionDir, async () => {
					const relation = await resolveForkStoreRelation(sourceStore, store);
					return into(
						store,
						sessionDir instanceof JsonlSessionStore ? sessionDir.descriptor.location : "",
						relation === "different" ? await exportedWindow(source) : undefined,
					);
				});
			});
		} finally {
			await sourceStore.close();
		}
	}

	static async findById(cwd: string, id: string, sessionDir?: string): Promise<string | undefined> {
		const found = await SessionManager.findByIdIn(cwd, id, sessionDir);
		// A session saved before #7101 can be in the folder earlier versions gave `cwd`.
		const earlier = sessionDir === undefined ? undefined : getLegacySessionDirFor(sessionDir, cwd);
		return found !== undefined || earlier === undefined ? found : SessionManager.findByIdIn(cwd, id, earlier);
	}

	private static async findByIdIn(cwd: string, id: string, sessionDir?: string): Promise<string | undefined> {
		// A lookup leaves a missing folder missing.
		if (sessionDir !== undefined && !(await pathExists(sessionDir))) return undefined;
		const store =
			sessionDir === undefined
				? await resolveSessionStore(cwd)
				: await JsonlSessionStore.open(sessionDir, {
						exactDirectory: true,
						scanExisting: false,
						createDirectory: false,
					});
		try {
			const header = await store.readHeader(id);
			if (
				!header ||
				classifiedWorkflowMetadata(header) ||
				!(await createSessionCwdMatcherAsync(resolvePath(cwd))(resolvePath(header.cwd)))
			)
				return undefined;
			return store instanceof JsonlSessionStore ? await store.findFile(id) : id;
		} catch (error) {
			if (error instanceof SessionFormatVersionError) return undefined;
			throw error;
		} finally {
			await store.close();
		}
	}

	static async list(
		cwd: string,
		sessionDir?: string | SessionStore,
		onProgress?: SessionListProgress,
		options?: { includeInternal?: boolean; signal?: AbortSignal } | AbortSignal,
	): Promise<SessionInfo[]> {
		const signal = options && "aborted" in options ? options : options?.signal;
		if (typeof sessionDir !== "string") {
			const store = sessionDir ?? (await resolveSessionStore(cwd));
			try {
				return await listSessionStore(
					store,
					{
						cwd: resolvePath(cwd),
						signal,
						includeInternal:
							options !== undefined && "includeInternal" in options && options.includeInternal === true,
					},
					onProgress,
				);
			} finally {
				if (sessionDir === undefined) await store.close();
			}
		}
		return listProjectSessions(
			cwd,
			sessionDir,
			onProgress,
			options !== undefined && "includeInternal" in options && options.includeInternal === true,
			signal,
		);
	}

	static async listAll(onProgress?: SessionListProgress, signal?: AbortSignal): Promise<SessionInfo[]>;
	static async listAll(
		sessionDir?: string | SessionStore,
		onProgress?: SessionListProgress,
		options?: { includeInternal?: boolean; signal?: AbortSignal } | AbortSignal,
	): Promise<SessionInfo[]>;
	static async listAll(
		directoryOrProgress?: string | SessionStore | SessionListProgress,
		progressOrSignal?: SessionListProgress | AbortSignal,
		options?: { includeInternal?: boolean; signal?: AbortSignal } | AbortSignal,
	): Promise<SessionInfo[]> {
		if (typeof directoryOrProgress !== "string") {
			const supplied = typeof directoryOrProgress === "object" ? directoryOrProgress : undefined;
			const store = supplied ?? (await resolveSessionStore(process.cwd()));
			try {
				return await listSessionStore(
					store,
					{
						includeInternal:
							options !== undefined && "includeInternal" in options && options.includeInternal === true,
						signal:
							options && "aborted" in options
								? options
								: (options?.signal ?? (typeof progressOrSignal === "object" ? progressOrSignal : undefined)),
					},
					typeof directoryOrProgress === "function"
						? directoryOrProgress
						: typeof progressOrSignal === "function"
							? progressOrSignal
							: undefined,
				);
			} finally {
				if (!supplied) await store.close();
			}
		}
		const { listAllSessions } = await import("./session-manager-list.ts");
		return listAllSessions(
			directoryOrProgress,
			typeof progressOrSignal === "function" ? progressOrSignal : undefined,
			options !== undefined && "includeInternal" in options && options.includeInternal === true,
			options && "aborted" in options
				? options
				: (options?.signal ?? (typeof progressOrSignal === "object" ? progressOrSignal : undefined)),
		);
	}
}
