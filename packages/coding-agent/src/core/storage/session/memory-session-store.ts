import type { SessionEntry } from "../../session-manager-types.ts";
import { getErrnoCode } from "../../tools/errno.ts";
import { SessionSpillError, type SessionSpillErrorCode, type SessionSpillErrorFields } from "../errors.js";
import { sha256Hex } from "./blob-hash.js";
import { branchStatePages } from "./branch-state-pages.js";
import {
	bindChatEpoch,
	boundedChatRecord,
	type ChatRecord,
	decodeChatRecord,
	firstChatOrders,
	type SessionChatRecords,
} from "./chat-records.js";
import { EntryTypeReader } from "./entry-type.js";
import {
	SessionConflictError,
	SessionExistsError,
	SessionIdMismatchError,
	SessionNotFoundError,
	StorageUnavailableError,
	StoreClosedError,
} from "./errors.js";
import { registerForkScope } from "./fork-store-scope.js";
import { readSessionHistoryChunks } from "./history-pages.js";
import {
	LaterSessionParents,
	newSessionEntryPositions,
	pairedForkEntry,
	repairAppendedSessionParents,
	repairedWriteResult,
	repairSessionParentWrites,
	SessionParentRepairer,
	validateSessionParentWrites,
} from "./parent-links.js";
import {
	childCatalogCut,
	foldSessionResume,
	isSessionResumeIndex,
	latestCompactionOf,
	readEarlierCompletionIntents,
	type SessionResumeIndex,
	selectedPagePlan,
	selectResumeLeaf,
	sessionResumeFrom,
	sessionResumePlan,
	sessionTailFrom,
	snapshotCutOf,
	stateSeqsBefore,
	transcriptBranchSpan,
} from "./session-resume.js";
import {
	applySessionSummaryEntries,
	isBetterMostRecentCandidate,
	markPreferResumableSupported,
	materializeSessionSummaryMetadata,
	type SessionSummaryState,
	summarizeSession,
} from "./session-summary.js";
import { noteSnapshotGeneration, registerArchiveLoad } from "./snapshot-generation.ts";
import type {
	ChildDisplayLaunch,
	ForkArchiveSource,
	OversizedSessionEntry,
	SessionBlob,
	SessionBranchPageCut,
	SessionCompactionPoint,
	SessionCwdMatcher,
	SessionEntriesPage,
	SessionEntriesQuery,
	SessionEntryAt,
	SessionEntryRange,
	SessionEntrySizes,
	SessionForkSeed,
	SessionListQuery,
	SessionRecordHeader,
	SessionResume,
	SessionSelectedPage,
	SessionSnapshot,
	SessionSnapshotCut,
	SessionStore,
	SessionStoredEntry,
	SessionSummary,
	SessionTail,
	SessionWriteOptions,
	SessionWriteResult,
	StorageDescriptor,
} from "./types.js";
import { entrySizeLimit, matchesSessionIdPrefix, onlySeqs, SESSION_HISTORY_CHUNK_BYTES } from "./types.js";
import { validateSessionEntries, validateSessionHeader, validateSessionText } from "./validation.js";

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const COMMA = 0x2c;
const NO_ENTRIES = new Uint8Array(0);
export const SPILL_BLOCK_BYTES = 64 * 1024;
const FNV_OFFSET = 0x811c9dc5;
const SCAN_WINDOW_BYTES = 1024 * 1024;
const RAW_CHUNK_BYTES = 1024 * 1024;
const TYPE_WINDOW_BYTES = 64 * 1024;
const STUB_ENTRY: SessionEntry = {
	type: "custom",
	id: "",
	parentId: null,
	timestamp: "1970-01-01T00:00:00.000Z",
	customType: "",
};

export interface PrivateMirrorCut {
	sessionId: string;
	epoch: string;
	lastSeq: number;
	fromSeq: number;
}
export interface PrivateMirrorPage {
	seq: number;
	lengths: number[];
	data: string;
}

interface StoredSession {
	header: Uint8Array;
	chat?: Map<string, ChatRecord[]>;
	spilledChat?: Map<string, { directory: SessionHistoryDirectory; files: number[] }>;
	/** Each move of `chat` to files, so a read that overlapped one reads again rather than missing its lines. */
	chatMoves?: number;
	/** Ids only, never spilled: each prompt's first edge, by prompt. */
	orders?: Map<string, string>;
	/** The entries held in memory: everything after the bytes its spill file holds. */
	entries: Uint8Array[];
	summaryState: SessionSummaryState;
	lastSeq: number;
	entryPositions: Map<string, number>;
	detachedParents: Map<string, string>;
	/** The directory its file is in, from the first release that wrote one. */
	directory: SessionHistoryDirectory | undefined;
	/** Its file's number in `directory`; each release that writes gives it a new file. */
	file: number;
	/** Bytes of entries its file holds, the history before `entries`. */
	spilledBytes: number;
	/** Incremental FNV-1a checksum of the bytes successfully spilled, kept independently of the file. */
	spilledChecksum: number;
	/** The release writing its entries to its file now; a load, a delete or another release waits for it. */
	spilling: Promise<void> | undefined;
	starts: number[];
	totalBytes: number;
	index: SessionResumeIndex;
	/** Replaced, never changed in place, so a read holds the array it started with. */
	blocks: readonly number[];
}

interface HeldBytes {
	readonly record: StoredSession;
	readonly directory: SessionHistoryDirectory | undefined;
	readonly file: number;
	readonly spilledBytes: number;
	readonly blocks: readonly number[];
	readonly chunks: readonly Uint8Array[];
	readonly lastSeq: number;
	readonly totalBytes: number;
}

const privateStores = new WeakSet<MemorySessionStore>();

/** Mark a store as private to one session manager: nothing else holds it, so its history is gone once that manager is. */
export function markPrivateMemorySessionStore(store: MemorySessionStore): MemorySessionStore {
	privateStores.add(store);
	return store;
}

/** Whether this store is one session manager's own in-memory store, as `SessionManager.inMemory()` creates. */
export function isPrivateMemorySessionStore(store: SessionStore): boolean {
	return store instanceof MemorySessionStore && privateStores.has(store);
}

/** One store's directory for released sessions' history, with files numbered from 1. */
export interface SessionHistoryDirectory {
	readonly path: string;
	/**
	 * Writes file `file`: the first `previous.bytes` bytes of file `previous.file`, when given, then `data`. The file has
	 * its name only once it is complete, so a write that fails or is cut short leaves no part of it under that name.
	 */
	write(file: number, data: Uint8Array, previous?: { readonly file: number; readonly bytes: number }): Promise<void>;
	/** The whole content of the file. */
	read(file: number): Promise<Uint8Array>;
	readRange?(
		file: number,
		position: number,
		length: number,
	): Promise<{ readonly bytes: Uint8Array; readonly size: number }>;
	/** Removes the file; a file already gone is not a failure. */
	removeFile(file: number): Promise<void>;
	/** Removes the directory and every file in it; a directory already gone is not a failure. */
	remove(): Promise<void>;
}

/**
 * Where a `MemorySessionStore` moves released sessions' history: a directory per store, with a file per session.
 * `releasedHistoryFiles(agentDir)` keeps them under the agent directory. A store given none keeps all history in memory.
 */
export interface SessionHistoryFiles {
	/**
	 * Creates an empty owner-only directory for one store's files, or says why it could not (`"spill-dir-refused"`).
	 * Once `signal` aborts its caller no longer waits for it: what the creation still runs no longer keeps the process
	 * alive.
	 */
	createDirectory(signal?: AbortSignal): Promise<SessionHistoryDirectory | SessionSpillError>;
	/** Reports a failure the store worked around: once for each code, and once for each session a listing left out. */
	report(degradation: SessionSpillError): void;
}

/** How long a store keeps its history in memory after its directory could not be created, before it tries again. */
export const SPILL_DIRECTORY_RETRY_MS = 60_000;

/**
 * Where a store, and every handle `reopen()` makes from it, keeps released sessions' history: one directory, created
 * on the first release, with a file per session. It is removed when the last handle closes. A directory that could not
 * be created is asked for again no more than once every {@link SPILL_DIRECTORY_RETRY_MS}; releases meanwhile keep
 * their history in memory.
 */
/**
 * `pending`, or undefined as soon as `closing` aborts. Unlike a race with a promise that settles on close, it leaves
 * nothing waiting on the store once it settles: a race left a reaction on that promise for every release until the
 * store closed (#7111).
 */
function untilClosed<T>(pending: Promise<T>, closing: AbortSignal): Promise<T | undefined> {
	if (closing.aborted) return Promise.resolve(undefined);
	return new Promise<T | undefined>((resolve, reject) => {
		const closed = () => resolve(undefined);
		closing.addEventListener("abort", closed, { once: true });
		pending.then(
			(value) => {
				closing.removeEventListener("abort", closed);
				resolve(value);
			},
			(error: unknown) => {
				closing.removeEventListener("abort", closed);
				reject(error);
			},
		);
	});
}

class SpillDirectory {
	private current: Promise<SessionHistoryDirectory | undefined> | undefined;
	/** The directory `current` created, once it has. */
	private created: SessionHistoryDirectory | undefined;
	/**
	 * Aborts once the last handle has closed: nothing then waits for the directory's creation, and a release still
	 * waiting for it goes without it.
	 */
	private closing = new AbortController();
	/** When the directory could not be created, while it is not. */
	private refusedAt: number | undefined;
	private files = 0;
	private handles = 1;
	private readonly degradations = new Map<string, SessionSpillError>();

	private readonly historyFiles: SessionHistoryFiles;

	constructor(historyFiles: SessionHistoryFiles) {
		this.historyFiles = historyFiles;
	}

	attach(): void {
		if (this.handles === 0) this.closing = new AbortController();
		this.handles += 1;
	}

	/** One handle closed; whether it was the last. */
	detach(): boolean {
		this.handles -= 1;
		if (this.handles > 0) return false;
		this.closing.abort();
		return true;
	}

	/** The directory, created on first use; undefined, and recorded, while it could not be created, and once closed. */
	directory(): Promise<SessionHistoryDirectory | undefined> {
		if (this.handles === 0) return Promise.resolve(undefined);
		if (
			this.current === undefined ||
			(this.refusedAt !== undefined && Date.now() - this.refusedAt >= SPILL_DIRECTORY_RETRY_MS)
		) {
			this.refusedAt = undefined;
			this.created = undefined;
			const creating: Promise<SessionHistoryDirectory | undefined> = this.historyFiles
				.createDirectory(this.closing.signal)
				.then((created) => {
					if (created instanceof SessionSpillError) {
						this.refusedAt = Date.now();
						this.record(created.code, created);
						return undefined;
					}
					if (this.current === creating) this.created = created;
					return created;
				});
			this.current = creating;
		}
		return untilClosed(this.current, this.closing.signal);
	}

	nextFile(): number {
		this.files += 1;
		return this.files;
	}

	/**
	 * Removes the directory and every file in it, once the last handle has closed. One still being created, which can
	 * take long on Windows, is removed once it is.
	 */
	async remove(): Promise<void> {
		const current = this.current;
		const created = this.created;
		this.current = undefined;
		this.created = undefined;
		this.refusedAt = undefined;
		if (current === undefined) return;
		// A creation that rejected left no directory, and a release waiting on it has its failure already.
		if (created === undefined)
			void current.then(
				(late) => late && this.removeDirectory(late),
				() => undefined,
			);
		else await this.removeDirectory(created);
	}

	private removeDirectory(directory: SessionHistoryDirectory): Promise<void> {
		return directory
			.remove()
			.catch((cause: Error) =>
				this.degraded("spill-cleanup-failed", { directory: directory.path, errno: getErrnoCode(cause) }, cause),
			);
	}

	/** Records a failure the store worked around, once per code, and reports it once. */
	degraded(code: SessionSpillErrorCode, fields: SessionSpillErrorFields, cause: unknown): void {
		this.record(code, new SessionSpillError(code, fields, { cause }));
	}

	/** Records a session a listing left out because its history could not be read back, once per session. */
	skipped(failure: SessionSpillError): void {
		this.record(`${failure.code}:${failure.sessionId}`, failure);
	}

	private record(key: string, degradation: SessionSpillError): void {
		if (this.degradations.has(key)) return;
		this.degradations.set(key, degradation);
		this.historyFiles.report(degradation);
	}

	degradation(): readonly SessionSpillError[] {
		return [...this.degradations.values()];
	}
}

/**
 * Sessions held in process memory. Each record is kept as UTF-8 JSON bytes, not a string: one character outside
 * Latin-1 makes the engine store a whole string at two bytes per character, which would double every idle agent's
 * history (#4326). An append encodes only the entries it adds, and merges it into the buffers before it while they
 * are less than twice its size, so a session of n bytes is held in at most log2(n) + 1 buffers, not one per append
 * (#4403); a load joins them into one.
 *
 * A store given {@link SessionHistoryFiles} keeps a released session's history out of process memory (#4502):
 * `releaseSession()` writes the session's history to a file of its own and keeps only its header in memory. A load
 * reads the file once and adds what was appended since; an append stays in memory until the next release writes it
 * with the history before it. The files are removed with their sessions and when the store's last handle closes. A
 * store given none, as `SessionManager.inMemory()` creates, keeps everything in memory.
 */
export class MemorySessionStore implements SessionStore {
	private records = new Map<string, StoredSession>();
	/** Each session's blobs by hash, removed with the session. */
	private blobs = new Map<string, Map<string, Uint8Array>>();
	private spill: SpillDirectory | undefined;
	private closed = false;

	private readonly cwdMatcher?: SessionCwdMatcher;

	constructor(cwdMatcher?: SessionCwdMatcher, historyFiles?: SessionHistoryFiles) {
		this.cwdMatcher = cwdMatcher;
		registerForkScope(this, () => ({ kind: "memory", backing: this.records }));
		if (historyFiles !== undefined) this.spill = new SpillDirectory(historyFiles);
		markPreferResumableSupported(this);
	}

	readonly chatRecords: SessionChatRecords = {
		append: async (owner, anchor, record) => {
			const held = this.stored(owner.id);
			if (!held || held.index.epoch !== owner.epoch) return;
			record = boundedChatRecord(record);
			held.chat ??= new Map();
			const byAnchor = held.chat;
			const list = byAnchor.get(anchor);
			if (list) list.push({ ...record });
			else byAnchor.set(anchor, [{ ...record }]);
			if (record.kind === "promptBefore" && !held.orders?.has(record.promptId)) {
				held.orders ??= new Map();
				held.orders.set(record.promptId, anchor);
			}
		},
		has: async (owner) => {
			const held = this.stored(owner.id);
			return held?.index.epoch === owner.epoch && (!!held.chat?.size || !!held.spilledChat?.size);
		},
		read: async (owner, anchors) => {
			const held = this.stored(owner.id);
			if (held?.index.epoch !== owner.epoch) return [];
			for (;;) {
				while (held.spilling) await settled(held.spilling);
				const moves = held.chatMoves;
				const rows: { anchor: string; record: ChatRecord }[] = [];
				for (const anchor of anchors) {
					const spill = held.spilledChat?.get(anchor);
					if (spill)
						for (const file of spill.files) {
							const bytes = await spill.directory.read(file);
							for (const line of Buffer.from(bytes).toString("utf8").split("\n")) {
								const record = decodeChatRecord(line);
								if (record) rows.push({ anchor, record });
							}
						}
					for (const record of held.chat?.get(anchor) ?? []) rows.push({ anchor, record: { ...record } });
				}
				if (this.records.get(owner.id) !== held) return [];
				if (held.chatMoves === moves) return rows;
			}
		},
		readOrders: async (owner, promptIds) => {
			const held = this.stored(owner.id);
			if (held?.index.epoch !== owner.epoch || !held.orders) return [];
			return firstChatOrders(
				Array.from(held.orders, ([promptId, anchor]) => ({ anchor, promptId })),
				promptIds,
			);
		},
	};

	get descriptor(): StorageDescriptor {
		return { adapter: "memory", location: ":memory:" };
	}

	async create(header: SessionRecordHeader, entries: readonly SessionEntry[]): Promise<SessionWriteResult> {
		this.assertOpen();
		validateSessionHeader(header);
		validateSessionEntries(entries);
		if (this.records.has(header.id)) throw new SessionExistsError(header.id);
		const prepared = repairSessionParentWrites(header.id, entries);
		const record = this.encodeSession(header, prepared.entries);
		this.records.set(header.id, record);
		return { lastSeq: entries.length, epoch: record.index.epoch, ...repairedWriteResult(prepared) };
	}

	async createFork(
		header: SessionRecordHeader,
		entries: SessionForkSeed,
		source: ForkArchiveSource,
	): Promise<(SessionWriteResult & { remainingBlobs?: readonly string[] }) | undefined> {
		if (this.create !== MemorySessionStore.prototype.create) return undefined;
		if ("read" in entries) {
			this.assertOpen();
			validateSessionHeader(header);
			if (this.records.has(header.id)) throw new SessionExistsError(header.id);
			const record = this.encodeSession(header, []);
			const { encodedForkRow } = await import("./fork-row-bytes.js");
			const { foldForkRow, findForkRow, forkIdHash } = await import("./fork-row-index.js");
			const ids: number[] = [];
			const lookup = (id: string) =>
				findForkRow(id, ids, async function* (seq) {
					const data = record.entries[seq - 1]!;
					for (let i = 0; i < data.length; i += SESSION_HISTORY_CHUNK_BYTES)
						yield data.subarray(i, i + SESSION_HISTORY_CHUNK_BYTES);
				});
			const blobs = new Map<string, Uint8Array>();
			const remainingBlobs = new Set<string>();
			const repairer = new SessionParentRepairer(header.id);
			for await (const original of entries.read(source.store, async (id) => (await lookup(id)) !== undefined)) {
				const row = pairedForkEntry(
					original,
					repairer.repair(original.entry, record.lastSeq + 1, original.parentRecordedLater),
				);
				const parents = this.validateParents(record, [row.entry]);
				this.noteParents(record, [row.entry], parents);
				const encoded = await encodedForkRow(source.store, row);
				const bytes = new Uint8Array(encoded.size);
				let at = 0;
				for await (const part of encoded.chunks()) {
					bytes.set(part, at);
					at += part.length;
				}
				record.index = await foldForkRow(record.index, row, lookup);
				record.summaryState = applySessionSummaryEntries(record.summaryState, [row.entry]).state;
				record.starts.push(record.totalBytes + (record.lastSeq ? 1 : 0));
				record.lastSeq++;
				record.totalBytes = record.starts.at(-1)! + encoded.size;
				record.entries.push(bytes);
				ids.push(forkIdHash(row.entry.id));
				if (row.entry.type === "custom" && row.entry.customType === "atomic.tool-output" && source.store.getBlob) {
					const hash = (row.entry.data as { hash?: string })?.hash;
					if (typeof hash === "string" && !blobs.has(hash)) {
						const data =
							source.store instanceof MemorySessionStore &&
							source.store.getBlob === MemorySessionStore.prototype.getBlob &&
							this.putBlob === MemorySessionStore.prototype.putBlob
								? source.store.blobs.get(source.sessionId)?.get(hash)
								: undefined;
						if (data) blobs.set(hash, data);
						else remainingBlobs.add(hash);
					}
				}
			}
			this.assertOpen();
			if (this.records.has(header.id)) throw new SessionExistsError(header.id);
			if (blobs.size) this.blobs.set(header.id, blobs);
			this.records.set(header.id, record);
			return {
				lastSeq: record.lastSeq,
				epoch: record.index.epoch,
				remainingBlobs: [...remainingBlobs],
				...(repairer.repaired.length ? { repaired: repairer.repaired } : {}),
			};
		}
		this.assertOpen();
		validateSessionHeader(header);
		validateSessionEntries(entries);
		if (this.records.has(header.id)) throw new SessionExistsError(header.id);
		const prepared = repairSessionParentWrites(header.id, entries);
		if (prepared.repaired.length > 0) {
			const copied = await this.createFork(
				header,
				{
					async *read() {
						for (const [index, entry] of entries.entries())
							yield pairedForkEntry(
								{ entry, reference: source.receipts.get(entry.id) },
								prepared.entries[index]!,
							);
					},
				},
				source,
			);
			return copied && { ...copied, ...repairedWriteResult(prepared) };
		}
		const record = this.encodeSession(header, entries);
		const projected = record.entries[0]!;
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (const [i, entry] of entries.entries()) {
			const ref = source.receipts.get(entry.id);
			const start = record.starts[i]!;
			const end = record.starts[i + 1] === undefined ? record.totalBytes : record.starts[i + 1]! - 1;
			let bytes: Uint8Array;
			if (ref) {
				// This is the memory store's final owned backing, not a decoded or concatenated second copy.
				bytes = new Uint8Array(ref.bytes);
				let offset = 0;
				for await (const part of readSessionHistoryChunks(source.store, ref)) {
					bytes.set(part, offset);
					offset += part.length;
				}
			} else bytes = projected.subarray(start, end);
			chunks.push(bytes);
			record.starts[i] = size;
			size += bytes.length + 1;
		}
		record.entries = chunks;
		record.totalBytes = Math.max(0, size - 1);
		this.assertOpen();
		if (this.records.has(header.id)) throw new SessionExistsError(header.id);
		let remainingBlobs: string[] | undefined;
		if (
			source.store instanceof MemorySessionStore &&
			source.store.getBlob === MemorySessionStore.prototype.getBlob &&
			this.putBlob === MemorySessionStore.prototype.putBlob
		) {
			const donor = source.store.stored(source.sessionId);
			if (!donor || (source.epoch !== undefined && donor.index.epoch !== source.epoch))
				throw new SessionConflictError(source.sessionId, 0, donor?.lastSeq ?? 0);
			remainingBlobs = [];
			const owned = new Map<string, Uint8Array>();
			for (const hash of source.hashes) {
				// Store-owned bytes are immutable; public reads always return copies.
				const data = source.store.blobs.get(source.sessionId)?.get(hash);
				if (data) owned.set(hash, data);
				else remainingBlobs.push(hash);
			}
			if (owned.size) this.blobs.set(header.id, owned);
		}
		this.records.set(header.id, record);
		return { lastSeq: entries.length, epoch: record.index.epoch, remainingBlobs };
	}

	async append(
		sessionId: string,
		entries: readonly SessionEntry[],
		options: SessionWriteOptions,
	): Promise<SessionWriteResult> {
		const record = this.forWrite(sessionId, options);
		validateSessionEntries(entries);
		if (entries.length === 0) return { lastSeq: record.lastSeq };
		const prepared = repairAppendedSessionParents(sessionId, entries, {
			lastSeq: record.lastSeq,
			lastEntryId: record.index.lastId,
			seqOf: (id) => record.entryPositions.get(id),
			detachedParents: record.detachedParents,
		});
		const actual = prepared.entries;
		const parents = this.validateParents(record, actual);
		const index = this.appendedIndex(record, actual);
		const encoded = this.encodeEntries(actual);
		this.appendEncoded(record, encoded);
		this.noteParents(record, actual, parents, record.lastSeq - actual.length);
		record.index = index;
		record.summaryState = applySessionSummaryEntries(record.summaryState, actual).state;
		return { lastSeq: record.lastSeq, ...repairedWriteResult(prepared) };
	}

	private validateParents(record: StoredSession, entries: readonly SessionEntry[]) {
		return validateSessionParentWrites(
			entries,
			record.lastSeq,
			(id) => record.entryPositions.get(id),
			record.detachedParents,
		);
	}

	private noteParents(
		record: StoredSession,
		entries: readonly SessionEntry[],
		parents: ReadonlyMap<string, string> | undefined,
		after = record.lastSeq,
	) {
		for (const [index, { id }] of entries.entries()) record.entryPositions.set(id, after + index + 1);
		if (parents) for (const [id, child] of parents) record.detachedParents.set(id, child);
	}

	private appendEncoded(record: StoredSession, encoded: { bytes: Uint8Array; lengths: readonly number[] }) {
		// Two private mirror snapshots share their immutable offset prefix. A divergent writer copies
		// offsets only, never historical bodies; a linear sequence of refreshes just extends the prefix.
		if (record.starts.length !== record.lastSeq) record.starts = record.starts.slice(0, record.lastSeq);
		this.addChunk(record.entries, encoded.bytes);
		let position = record.totalBytes === 0 ? 0 : record.totalBytes + 1;
		for (const length of encoded.lengths) {
			record.starts.push(position);
			position += length + 1;
		}
		record.totalBytes = position - 1;
		record.lastSeq += encoded.lengths.length;
	}

	/** @internal Snapshot of the unsaved host's private bytes, writable after an engine disconnect.
	 * The encoded chunks and append-only offset prefix are immutable at the captured cut. */
	copyPrivateMirror(id: string, independent = false): MemorySessionStore {
		const record = this.privateMirrorRecord(id);
		const copy = markPrivateMemorySessionStore(new MemorySessionStore(this.cwdMatcher));
		copy.records.set(id, {
			...record,
			index: independent ? { ...record.index, epoch: crypto.randomUUID() } : record.index,
			entryPositions: new Map(record.entryPositions),
			detachedParents: new Map(record.detachedParents),
			entries: [...record.entries],
		});
		return copy;
	}

	/** @internal A never-branched, uncompacted session's entire history IS its displayed window.
	 * Decode that window just once rather than deriving two sets of positions for identical ranges.
	 * When applying direct SDK edits, keep unchanged pages' bytes; only edited pages are re-encoded. */
	async readPrivateLinearWindow(id: string, overrides: ReadonlyMap<number, SessionEntry>, decoded?: SessionEntry[]) {
		const record = this.privateMirrorRecord(id);
		if (
			record.index.compactions.length ||
			record.index.jumps.length ||
			record.index.needsBranchRebuild ||
			record.index.leafSeq !== record.lastSeq
		)
			return undefined;
		const held = this.held(record),
			entries: SessionEntry[] = !overrides.size && decoded?.length === record.lastSeq ? decoded : [],
			chunks: Uint8Array[] = [],
			starts: number[] = [];
		let totalBytes = 0;
		for (let first = entries.length + 1; first <= held.lastSeq; ) {
			let last = first;
			const start = record.starts[first - 1]!;
			while (
				last < held.lastSeq &&
				last - first < 4095 &&
				this.spanOf(held, last + 1, last + 1)[1] - start <= SCAN_WINDOW_BYTES
			)
				last++;
			const end = this.spanOf(held, last, last)[1],
				raw = heldSlice(held.chunks, start, end),
				page = parseEntries(raw);
			let changed = false;
			for (let seq = first; seq <= last; seq++) {
				const replacement = overrides.get(seq);
				if (!replacement) continue;
				const original = page[seq - first]!;
				// Changing the topology or entry kind needs the ordinary resume planner.
				if (
					replacement.id !== original.id ||
					replacement.parentId !== original.parentId ||
					replacement.type !== original.type ||
					replacement.type === "compaction" ||
					replacement.type === "custom"
				)
					return undefined;
				page[seq - first] = replacement;
				changed = true;
			}
			if (overrides.size) {
				if (changed) {
					validateSessionEntries(page);
					const encoded = this.encodeEntries(page);
					chunks.push(encoded.bytes);
					for (const length of encoded.lengths) {
						starts.push(totalBytes);
						totalBytes += length + 1;
					}
				} else {
					chunks.push(raw);
					const delta = totalBytes - start;
					for (let seq = first; seq <= last; seq++) starts.push(record.starts[seq - 1]! + delta);
					totalBytes += raw.length + 1;
				}
			}
			entries.push(...page);
			first = last + 1;
			if (first <= held.lastSeq) await nextTurn();
		}
		if (overrides.size) {
			record.entries = chunks;
			record.starts = starts;
			record.totalBytes = Math.max(0, totalBytes - 1);
			record.index = foldSessionResume(undefined, entries);
			record.summaryState = applySessionSummaryEntries(undefined, entries).state;
		}
		const i = record.index;
		return {
			snapshot: { header: decodeHeader(record), entries, lastSeq: i.seq, epoch: i.epoch },
			recovery: {
				workflowStarts: i.workflowStarts,
				admissionDigests: i.admissions,
				intercomDeliveredIds: i.delivered,
				deliveryOpIds: i.deliveryOps,
			},
		};
	}

	/** @internal Resolve a branched cut once on the canonical private store. Its writable views
	 * share the resulting immutable index, so a later linear append never re-walks the same archive. */
	async preparePrivateMirror(id: string): Promise<void> {
		const record = this.privateMirrorRecord(id);
		if (record.index.needsBranchRebuild) await this.resumeIndex(id, record);
	}

	private privateMirrorRecord(id: string) {
		const r = this.stored(id);
		if (!r) throw new SessionNotFoundError(id);
		if (this.spill || !isPrivateMemorySessionStore(this)) throw new TypeError("Expected a private in-memory mirror");
		return r;
	}

	/** @internal Mutable SDK objects can differ from their committed bytes. Only those exceptional
	 * rows need to be reapplied to the independent host snapshot; the canonical archive stays intact. */
	privateMirrorOverrides(id: string, rows: ReadonlyMap<number, SessionEntry>) {
		return this.changedMirrorRows(this.privateMirrorRecord(id), rows);
	}

	/** @internal When the engine still owns the captured in-memory cut, only live overrides need
	 * cross the pipe; every unchanged row is already in the incremental private archive. */
	liveMirrorOverrides(id: string, epoch: string, lastSeq: number, rows: Iterable<readonly [number, SessionEntry]>) {
		const r = this.stored(id);
		return r?.index.epoch === epoch && r.lastSeq === lastSeq && !r.spilling && !r.directory
			? this.changedMirrorRows(r, rows)
			: undefined;
	}

	private changedMirrorRows(record: StoredSession, rows: Iterable<readonly [number, SessionEntry]>) {
		const held = this.held(record);
		const changed = new Map<number, SessionEntry>();
		for (const [seq, entry] of rows) {
			const [start, end] = this.spanOf(held, seq, seq);
			const committed = heldSlice(held.chunks, start, end),
				current = Buffer.from(JSON.stringify(entry));
			if (!current.equals(committed)) changed.set(seq, entry);
		}
		return changed;
	}

	/** @internal A fresh private mirror transports the existing encoded bytes, not a decoded array
	 * re-serialized through the RPC pipe. An oversized singleton stays on the ordinary chunk reader. */
	readMirrorBytes(cut: PrivateMirrorCut): PrivateMirrorPage | undefined {
		const r = this.stored(cut.sessionId),
			from = cut.fromSeq;
		if (
			!r ||
			r.spilling ||
			r.directory ||
			r.index.epoch !== cut.epoch ||
			cut.lastSeq > r.lastSeq ||
			!Number.isSafeInteger(from) ||
			from < 1 ||
			from > cut.lastSeq
		)
			return undefined;
		const held = this.held(r),
			start = r.starts[from - 1]!;
		const lengths: number[] = [];
		let end = start;
		for (let seq = from; seq <= cut.lastSeq && lengths.length < 4096; seq++) {
			const stop = this.spanOf(held, seq, seq)[1];
			if (stop - start > SCAN_WINDOW_BYTES) break;
			lengths.push(stop - r.starts[seq - 1]!);
			end = stop;
		}
		if (!lengths.length) return undefined;
		const bytes = heldSlice(held.chunks, start, end);
		return {
			seq: from,
			lengths,
			data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
		};
	}

	/** @internal The staged store owns each page as one immutable buffer. The decoded objects are
	 * needed to fold its index; only a caller with a complete *current window* may reuse them. */
	appendPrivateMirrorBytes(id: string, p: PrivateMirrorPage) {
		const r = this.privateMirrorRecord(id),
			bytes = Buffer.from(p.data, "base64");
		if (
			p.seq !== r.lastSeq + 1 ||
			!p.lengths.length ||
			p.lengths.length > 4096 ||
			bytes.length > SCAN_WINDOW_BYTES ||
			p.lengths.some((n) => !Number.isSafeInteger(n) || n < 1) ||
			p.lengths.reduce((a, b) => a + b, p.lengths.length - 1) !== bytes.length
		)
			throw new Error("Incomplete unsaved engine history");
		const page = parseEntries(bytes);
		if (page.length !== p.lengths.length) throw new Error("Incomplete unsaved engine history");
		const parents = this.validateParents(r, page);
		const index = this.appendedIndex(r, page);
		this.noteParents(r, page, parents);
		if (r.starts.length !== r.lastSeq) r.starts = r.starts.slice(0, r.lastSeq);
		r.entries.push(bytes);
		let pos = r.lastSeq ? r.totalBytes + 1 : 0;
		for (const n of p.lengths) {
			r.starts.push(pos);
			pos += n + 1;
		}
		r.totalBytes = pos - 1;
		r.lastSeq += page.length;
		r.index = index;
		r.summaryState = applySessionSummaryEntries(r.summaryState, page).state;
		return page;
	}

	/** @internal The host already has to own these encoded bytes. Decode only the metadata that
	 * drives its resume index, not a second, giant JavaScript representation of an archived row. */
	async appendPrivateMirrorChunks(id: string, seq: number, size: number, chunks: AsyncIterable<Uint8Array>) {
		const record = this.privateMirrorRecord(id);
		if (record.lastSeq + 1 !== seq) throw new SessionConflictError(id, seq - 1, record.lastSeq);
		const bytes = new Uint8Array(size),
			{ entryProjector } = await import("./jsonl-entry-projection.js");
		const project = entryProjector();
		let at = 0;
		for await (const chunk of chunks) {
			if (!chunk.length || at + chunk.length > size) throw new RangeError("Incomplete private mirror entry");
			bytes.set(chunk, at);
			at += chunk.length;
			project.feed(chunk);
		}
		const result = project.finish();
		if (at !== size || !result) throw new Error("Incomplete private mirror entry");
		const entry = result.entry;
		const parents = this.validateParents(record, [entry]);
		const index = this.appendedIndex(record, [entry]);
		this.appendEncoded(record, { bytes, lengths: [size] });
		this.noteParents(record, [entry], parents, seq - 1);
		record.index = result.toolCalls
			? { ...index, totals: { ...index.totals, toolCalls: index.totals.toolCalls + result.toolCalls } }
			: index;
		record.summaryState = applySessionSummaryEntries(record.summaryState, [entry]).state;
	}

	/** @internal The native per-session catalog summary includes text from giant archived messages.
	 * Transfer its bounded metadata instead of parsing those message bodies on the host. */
	mirrorSummary(id: string, epoch: string, lastSeq: number) {
		const r = this.stored(id);
		return r?.index.epoch === epoch && r.lastSeq === lastSeq ? r.summaryState : undefined;
	}
	setPrivateMirrorSummary(id: string, summary: SessionSummaryState) {
		this.privateMirrorRecord(id).summaryState = summary;
	}

	private appendedIndex(record: StoredSession, entries: readonly SessionEntry[]): SessionResumeIndex {
		return foldSessionResume(record.index, entries, (id) => record.entryPositions.get(id));
	}

	private async resumeIndex(sessionId: string, record: StoredSession): Promise<SessionResumeIndex | undefined> {
		const previous = record.index;
		if (isSessionResumeIndex(previous, record.lastSeq)) return previous;
		const held = this.held(record),
			epoch = record.index.epoch;
		const rebuilt = await this.whileHeld(sessionId, record, held, async () => {
			const source = this.resumeFields(sessionId, held);
			let index = foldSessionResume(undefined, []),
				extra = 0;
			const positions = new Map<string, number>();
			const unresolvedParents = new LaterSessionParents();
			for await (const page of branchStatePages(held.lastSeq, source, (count) => {
				extra += count;
			})) {
				index = foldSessionResume(
					index,
					page.map((row) => row.entry),
					(id) => positions.get(id),
					() => true,
					unresolvedParents,
				);
				for (const { seq, entry } of page) positions.set(entry.id, seq);
			}
			positions.clear();
			if (index.jumps.length)
				index = await selectResumeLeaf(index, index.leafSeq, branchStatePages(held.lastSeq, source));
			return { ...index, epoch, totals: { ...index.totals, toolCalls: index.totals.toolCalls + extra } };
		});
		if (
			!rebuilt ||
			this.records.get(sessionId) !== record ||
			record.lastSeq !== held.lastSeq ||
			record.file !== held.file ||
			record.index.epoch !== epoch
		)
			return;
		record.index = rebuilt;
		return rebuilt;
	}

	/** Add an append's chunk to the session's buffers. A merge that fails leaves them as they were. */
	private addChunk(chunks: Uint8Array[], chunk: Uint8Array): void {
		try {
			appendChunk(chunks, chunk);
		} catch (cause) {
			throw new StorageUnavailableError(this.descriptor, cause as Error);
		}
	}

	async replace(
		sessionId: string,
		header: SessionRecordHeader,
		entries: readonly SessionEntry[],
		options: SessionWriteOptions,
	): Promise<SessionWriteResult> {
		const previous = this.forWrite(sessionId, options);
		validateSessionHeader(header);
		validateSessionEntries(entries);
		if (header.id !== sessionId) throw new SessionIdMismatchError(sessionId, header.id);
		const prepared = repairSessionParentWrites(sessionId, entries);
		const record = this.encodeSession(header, prepared.entries);
		this.records.set(sessionId, record);
		await this.removeSpillFile(sessionId, previous);
		return { lastSeq: entries.length, epoch: record.index.epoch, ...repairedWriteResult(prepared) };
	}

	async updateHeader(header: SessionRecordHeader, options: SessionWriteOptions): Promise<SessionWriteResult> {
		validateSessionHeader(header);
		const record = this.forWrite(header.id, options);
		record.header = this.encode(() => JSON.stringify(header));
		record.index = { ...record.index, epoch: crypto.randomUUID() };
		return { lastSeq: record.lastSeq, epoch: record.index.epoch };
	}

	async load(sessionId: string): Promise<SessionSnapshot> {
		const record = this.stored(sessionId);
		if (!record) throw new SessionNotFoundError(sessionId);
		const snapshot = await this.decode(sessionId, record);
		if (snapshot) bindChatEpoch(snapshot.header, record.index.epoch);
		return snapshot
			? noteSnapshotGeneration(this, snapshot, nativeLoad, record.index, "epoch")
			: this.load(sessionId);
	}

	async readTail(sessionId: string, fromSeq: number): Promise<SessionTail> {
		for (;;) {
			const record = await this.settledRecord(sessionId);
			const index = await this.resumeIndex(sessionId, record);
			if (index === undefined) continue;
			const start = Math.max(1, fromSeq);
			const read = await this.entriesAt(sessionId, record, [
				...stateSeqsBefore(index, start),
				...seqRange(start, index.seq),
			]);
			if (read === undefined) continue;
			const state = read.filter((held) => held.seq < start);
			const tail = read.filter((held) => held.seq >= start).map((held) => held.entry);
			return sessionTailFrom(index, decodeHeader(record), start, state, tail);
		}
	}

	async readChildDisplayCut(sessionId: string, launch: ChildDisplayLaunch) {
		const { childDisplayCut } = await import("./card-view.js");
		for (;;) {
			const record = await this.settledRecord(sessionId);
			const index = await this.resumeIndex(sessionId, record);
			if (!index) continue;
			const found =
				typeof launch.launchLeafId === "string"
					? await this.seqOfEntry(sessionId, record, launch.launchLeafId)
					: undefined;
			if (this.records.get(sessionId) === record && record.lastSeq === index.seq)
				return childDisplayCut(index, launch, found);
		}
	}

	async readBranchSpan(sessionId: string, cut: SessionBranchPageCut) {
		const record = await this.settledRecord(sessionId);
		const index = await this.resumeIndex(sessionId, record);
		if (!index) throw new SessionConflictError(sessionId, cut.leaf, record.lastSeq);
		return transcriptBranchSpan(sessionId, index, cut);
	}

	async readEntrySizes(
		sessionId: string,
		startSeq: number,
		endSeq: number,
		limit?: number,
	): Promise<SessionEntrySizes> {
		const record = await this.settledRecord(sessionId);
		const held = this.held(record);
		const start = Math.max(1, startSeq);
		const seqs = seqRange(start, Math.min(endSeq, held.lastSeq, start + entrySizeLimit(limit) - 1));
		return {
			epoch: record.index.epoch,
			lastSeq: held.lastSeq,
			sizes: seqs.map((seq) => {
				const [from, to] = this.spanOf(held, seq, seq);
				return { seq, bytes: to - from };
			}),
		};
	}

	async readEntryChunk(reference: OversizedSessionEntry, offset: number): Promise<Uint8Array> {
		for (;;) {
			const record = await this.settledRecord(reference.sessionId);
			if (record.index.epoch !== reference.epoch)
				throw new SessionConflictError(reference.sessionId, reference.seq, record.lastSeq);
			const held = this.held(record);
			const [start, end] = this.spanOf(held, reference.seq, reference.seq);
			if (held.directory && start < held.spilledBytes && !held.directory.readRange)
				throw new TypeError("Session spill storage must implement readRange to read historical bytes");
			const result = await this.whileHeld(reference.sessionId, record, held, () =>
				this.bytesOf(
					reference.sessionId,
					held,
					start + offset,
					Math.min(end, start + offset + SESSION_HISTORY_CHUNK_BYTES),
				),
			);
			if (result) return Uint8Array.from(result);
		}
	}

	async readRange(
		sessionId: string,
		startSeq: number,
		endSeq: number,
		expectedEpoch?: string,
	): Promise<SessionEntryRange> {
		for (;;) {
			const record = await this.settledRecord(sessionId);
			if (expectedEpoch !== undefined && expectedEpoch !== record.index.epoch)
				throw new SessionConflictError(sessionId, endSeq, record.lastSeq);
			// These are physical positions. A branch move invalidates its resume projection, not the
			// append watermark, generation or byte spans of the committed records.
			const index = record.index;
			const start = Math.max(1, startSeq);
			const seqs = seqRange(start, Math.min(endSeq, index.seq));
			const read = await this.entriesAt(sessionId, record, seqs);
			if (read === undefined) continue;
			return {
				startSeq: start,
				entries: read.map((held) => held.entry),
				lastSeq: index.seq,
				epoch: index.epoch,
				seqs,
				lastEntryId: index.lastId,
			};
		}
	}

	async findLatestCompaction(sessionId: string, leafId?: string): Promise<SessionCompactionPoint | undefined> {
		if (leafId !== undefined) validateSessionText("entry.id", leafId);
		for (;;) {
			const record = await this.settledRecord(sessionId);
			const index = await this.resumeIndex(sessionId, record);
			if (index === undefined) continue;
			const leafSeq =
				leafId === undefined ? index.leafSeq : ((await this.seqOfEntry(sessionId, record, leafId)) ?? -1);
			const point = latestCompactionOf(index, leafSeq);
			if (point === undefined) return undefined;
			const read = await this.entriesAt(sessionId, record, [...new Set([point.seq, leafSeq])].sort(bySeq));
			if (read === undefined) continue;
			const boundary = read.find((held) => held.seq === point.seq)?.entry;
			const leaf = read.find((held) => held.seq === leafSeq)?.entry;
			if (boundary?.type !== "compaction" || leaf === undefined) return undefined;
			return { ...point, entry: boundary, leafId: leaf.id, lastSeq: index.seq };
		}
	}

	async readForkWindow(sessionId: string, entryId: string, options?: { readonly archivedReceipts: true }) {
		const { indexedForkWindow, rangedForkMetadata, scanForkRecords, locateFork, fullForkWindow } = await import(
			"./fork-window.js"
		);
		for (;;) {
			const record = await this.settledRecord(sessionId);
			if (record.directory && !record.directory.readRange) {
				const snapshot = await this.decode(sessionId, record);
				if (!snapshot) continue;
				return fullForkWindow(snapshot, entryId);
			}
			const captured = record.index;
			let invalid = false;
			const held = this.held(record);
			const many = async (seqs: readonly number[]) => {
				const rows = invalid ? undefined : await this.entriesAt(sessionId, record, seqs);
				if (!rows) invalid = true;
				return rows ?? [];
			};
			const metadata = rangedForkMetadata(
				(seq) => this.spanOf(held, seq, seq),
				(start, n) => this.bytesOf(sessionId, held, start, start + n),
			);
			try {
				const { index, leaf } = await locateFork(captured, entryId, metadata, (id, through) => {
					const seq = record.entryPositions.get(id);
					return seq !== undefined && seq <= through ? seq : undefined;
				});
				const window = await indexedForkWindow(
					decodeHeader(record),
					index,
					leaf,
					(lo, hi) => many(seqRange(lo, hi)),
					many,
					metadata,
					scanForkRecords(metadata),
					options,
				);
				if (!invalid && this.records.get(sessionId) === record) return window;
			} catch (error) {
				if (this.records.get(sessionId) === record && record.file === held.file) throw error;
			}
		}
	}

	private resumeFields(sessionId: string, held: HeldBytes): Parameters<typeof branchStatePages>[1] {
		return {
			bytes: (seq) => {
				const [start, end] = this.spanOf(held, seq, seq);
				return end - start;
			},
			read: async (seqs) => {
				const [start, end] = this.spanOf(held, seqs[0]!, seqs.at(-1)!);
				return this.parseRun(sessionId, held, await this.bytesOf(sessionId, held, start, end)).map((entry, i) => ({
					seq: seqs[i]!,
					entry,
				}));
			},
			chunk: (seq, offset, length) => {
				const start = this.spanOf(held, seq, seq)[0] + offset;
				return this.bytesOf(sessionId, held, start, start + length);
			},
		};
	}

	async readChildCatalogCut(sessionId: string) {
		for (;;) {
			const record = await this.settledRecord(sessionId);
			const index = await this.resumeIndex(sessionId, record);
			if (index) return childCatalogCut(index);
		}
	}
	async readSnapshotCut(
		sessionId: string,
		options: { readonly leafSeq?: number } = {},
	): Promise<SessionSnapshotCut | undefined> {
		for (;;) {
			const record = await this.settledRecord(sessionId);
			const index = await this.resumeIndex(sessionId, record);
			if (!index) continue;
			if (options.leafSeq !== undefined && options.leafSeq > index.seq) return undefined;
			return snapshotCutOf(index, options.leafSeq);
		}
	}
	async readSelectedPage(
		sessionId: string,
		seqs: readonly number[],
		epoch: string,
		options: { readonly limit?: number; readonly backward?: boolean } = {},
	): Promise<SessionSelectedPage> {
		const limit = entrySizeLimit(options.limit);
		const wanted = options.backward ? seqs.slice(-limit) : seqs.slice(0, limit);
		if (!wanted.length) return { items: [] };
		for (;;) {
			const record = await this.settledRecord(sessionId);
			if (record.index.epoch !== epoch) throw new SessionConflictError(sessionId, wanted.at(-1)!, record.lastSeq);
			const held = this.held(record);
			const plan = selectedPagePlan(
				sessionId,
				wanted,
				held.lastSeq,
				(seq) => {
					const [start, end] = this.spanOf(held, seq, seq);
					return end - start;
				},
				options.backward,
			);
			const lastSeq = held.lastSeq;
			if ("oversized" in plan)
				return { lastSeq, items: [{ kind: "oversized", sessionId, epoch, ...plan.oversized }] };
			const read = await this.entriesAt(sessionId, record, plan.seqs);
			if (read !== undefined) return { lastSeq, items: read };
		}
	}
	async readResume(sessionId: string, leafId?: string, options?: { deferChildRecords: true }): Promise<SessionResume> {
		if (leafId !== undefined) validateSessionText("entry.id", leafId);
		for (;;) {
			const record = await this.settledRecord(sessionId);
			let index = await this.resumeIndex(sessionId, record);
			if (index === undefined) continue;
			const leafSeq =
				leafId === undefined ? index.leafSeq : ((await this.seqOfEntry(sessionId, record, leafId)) ?? 0);
			if (leafSeq !== index.leafSeq) {
				const held = this.held(record);
				if (held.directory && !held.directory.readRange)
					throw new TypeError(
						"A released session history directory must implement readRange to resume a historical branch",
					);
				const pages = branchStatePages(index.seq, this.resumeFields(sessionId, held));
				const base = index;
				const selected = await this.whileHeld(sessionId, record, held, () =>
					selectResumeLeaf(base, leafSeq, pages),
				);
				if (
					!selected ||
					this.records.get(sessionId) !== record ||
					record.lastSeq !== base.seq ||
					record.file !== held.file
				)
					continue;
				index = selected;
			}
			const plan = sessionResumePlan(index, index.leafSeq, options?.deferChildRecords);
			const branchSeqs = plan.branch.flatMap(([low, high]) => seqRange(low, high));
			const read = await this.entriesAt(sessionId, record, [...new Set([...branchSeqs, ...plan.state])].sort(bySeq));
			if (read === undefined) continue;
			const inBranch = new Set(branchSeqs);
			const branch = read.filter((held) => inBranch.has(held.seq));
			const state = read.filter((held) => !inBranch.has(held.seq));
			const leaf = leafSeq > 0 ? (branch.find((held) => held.seq === leafSeq)?.entry.id ?? null) : null;
			const resume = sessionResumeFrom(index, decodeHeader(record), branch, state, leaf, plan.children);
			if (
				resume.compaction &&
				!(await readEarlierCompletionIntents(index, resume, (seqs) => this.entriesAt(sessionId, record, seqs)))
			)
				continue;
			return resume;
		}
	}

	async findEntrySeq(sessionId: string, entryId: string): Promise<number | undefined> {
		validateSessionText("entry.id", entryId);
		for (;;) {
			const record = await this.settledRecord(sessionId);
			const seq = await this.seqOfEntry(sessionId, record, entryId);
			if (this.records.get(sessionId) === record) return seq;
		}
	}

	async readEntryRange(sessionId: string, query: SessionEntriesQuery): Promise<SessionEntriesPage> {
		for (;;) {
			query.signal?.throwIfAborted();
			const record = await this.settledRecord(sessionId);
			const held = this.held(record);
			const { lastSeq } = held;
			const fromSeq = Math.max(1, query.fromSeq);
			let throughSeq = Math.min(query.toSeq, lastSeq);
			if (fromSeq > throughSeq) return { lastSeq, entries: [], throughSeq: Math.max(throughSeq, fromSeq - 1) };
			if (query.maxChars !== undefined && query.maxChars <= 0)
				return { lastSeq, entries: [], throughSeq: fromSeq - 1 };
			const [start] = this.spanOf(held, fromSeq, fromSeq);
			if (query.maxChars !== undefined) {
				for (let seq = fromSeq; seq < throughSeq; seq++) {
					if (this.spanOf(held, seq, seq)[1] - start >= query.maxChars) {
						throughSeq = seq;
						break;
					}
				}
			}
			const entries = await this.entriesIn(sessionId, record, held, fromSeq, throughSeq, query);
			if (entries === undefined) continue;
			return { lastSeq, entries: onlySeqs(entries, query.seqs), throughSeq };
		}
	}

	private async entriesIn(
		sessionId: string,
		record: StoredSession,
		held: HeldBytes,
		fromSeq: number,
		throughSeq: number,
		query: SessionEntriesQuery,
	): Promise<SessionEntryAt[] | undefined> {
		const oversized = (seq: number): boolean => {
			if (query.largeEntryBytes === undefined) return false;
			const [entryStart, entryEnd] = this.spanOf(held, seq, seq);
			return entryEnd - entryStart > query.largeEntryBytes;
		};
		const skipped = query.skipTypes === undefined ? undefined : new Set(query.skipTypes);
		const entries: SessionEntryAt[] = [];
		for (let seq = fromSeq; seq <= throughSeq; ) {
			if (oversized(seq)) {
				const [entryStart, entryEnd] = this.spanOf(held, seq, seq);
				if (skipped !== undefined && skipped.size > 0) {
					const typed = await this.whileHeld(sessionId, record, held, () =>
						this.typeOf(sessionId, held, entryStart, entryEnd, [...skipped], query.signal),
					);
					if (typed === undefined) return undefined;
					if (typed.type !== undefined && skipped.has(typed.type)) {
						seq++;
						continue;
					}
				}
				const rawChunks = await this.whileHeld(sessionId, record, held, () =>
					this.chunksOf(sessionId, held, entryStart, entryEnd, query.signal),
				);
				if (rawChunks === undefined) return undefined;
				entries.push({ seq, entry: STUB_ENTRY, rawChunks });
				seq++;
				continue;
			}
			let last = seq;
			while (last < throughSeq && !oversized(last + 1)) last++;
			const [start, end] = this.spanOf(held, seq, last);
			const bytes = await this.whileHeld(sessionId, record, held, () => this.bytesOf(sessionId, held, start, end));
			if (bytes === undefined) return undefined;
			query.signal?.throwIfAborted();
			for (let at = seq; at <= last; at++) {
				const [entryStart, entryEnd] = this.spanOf(held, at, at);
				const raw = bytes.subarray(entryStart - start, entryEnd - start);
				const entry = this.parseRun(sessionId, held, raw)[0] as SessionEntry;
				if (!skipped?.has(entry.type)) entries.push({ seq: at, entry });
			}
			seq = last + 1;
		}
		return entries;
	}

	private async typeOf(
		sessionId: string,
		held: HeldBytes,
		start: number,
		end: number,
		types: readonly string[],
		signal: AbortSignal | undefined,
	): Promise<{ readonly type: string | undefined }> {
		const reader = new EntryTypeReader(types);
		const whole =
			held.directory !== undefined && held.directory.readRange === undefined && start < held.spilledBytes
				? await this.bytesOf(sessionId, held, start, end)
				: undefined;
		for (let offset = start; offset < end && !reader.decided && !reader.typeSeen; offset += TYPE_WINDOW_BYTES) {
			signal?.throwIfAborted();
			const windowEnd = Math.min(end, offset + TYPE_WINDOW_BYTES);
			reader.feed(
				whole?.subarray(offset - start, windowEnd - start) ??
					(await this.bytesOf(sessionId, held, offset, windowEnd)),
			);
		}
		return { type: reader.finish() };
	}

	private async chunksOf(
		sessionId: string,
		held: HeldBytes,
		start: number,
		end: number,
		signal: AbortSignal | undefined,
	): Promise<Uint8Array[]> {
		const whole =
			held.directory !== undefined && held.directory.readRange === undefined && start < held.spilledBytes
				? await this.bytesOf(sessionId, held, start, end)
				: undefined;
		const chunks: Uint8Array[] = [];
		for (let offset = start; offset < end; offset += RAW_CHUNK_BYTES) {
			signal?.throwIfAborted();
			const chunkEnd = Math.min(end, offset + RAW_CHUNK_BYTES);
			const part =
				whole?.subarray(offset - start, chunkEnd - start) ??
				(await this.bytesOf(sessionId, held, offset, chunkEnd));
			chunks.push(new Uint8Array(part));
			await nextTurn();
		}
		signal?.throwIfAborted();
		return chunks;
	}

	private async whileHeld<T>(
		sessionId: string,
		record: StoredSession,
		held: HeldBytes,
		read: () => Promise<T>,
	): Promise<T | undefined> {
		try {
			return await read();
		} catch (error) {
			this.assertOpen();
			if (this.records.get(sessionId) !== record || record.file !== held.file) return undefined;
			throw error;
		}
	}

	private async settledRecord(sessionId: string): Promise<StoredSession> {
		for (;;) {
			const record = this.stored(sessionId);
			if (!record) throw new SessionNotFoundError(sessionId);
			if (record.spilling === undefined) return record;
			await settled(record.spilling);
		}
	}

	private held(record: StoredSession): HeldBytes {
		return {
			record,
			directory: record.directory,
			file: record.file,
			spilledBytes: record.spilledBytes,
			blocks: record.blocks,
			chunks: [...record.entries],
			lastSeq: record.lastSeq,
			totalBytes: record.totalBytes,
		};
	}

	private spanOf(held: HeldBytes, first: number, last: number): readonly [number, number] {
		const starts = held.record.starts;
		return [starts[first - 1] as number, last < held.lastSeq ? (starts[last] as number) - 1 : held.totalBytes];
	}

	private async entriesAt(
		sessionId: string,
		record: StoredSession,
		seqs: readonly number[],
	): Promise<SessionStoredEntry[] | undefined> {
		if (record.spilling !== undefined || this.records.get(sessionId) !== record) return undefined;
		const held = this.held(record);
		const runs = runsOf(seqs.filter((seq) => seq >= 1 && seq <= held.lastSeq));
		const entries: SessionStoredEntry[] = [];
		for (const [first, last] of runs) {
			const [start, end] = this.spanOf(held, first, last);
			let bytes: Uint8Array;
			try {
				bytes = await this.bytesOf(sessionId, held, start, end);
			} catch (error) {
				this.assertOpen();
				if (this.records.get(sessionId) !== record || record.file !== held.file) return undefined;
				throw error;
			}
			const parsed = this.parseRun(sessionId, held, bytes);
			if (parsed.length !== last - first + 1)
				throw new SessionSpillError("spill-corrupt", {
					directory: held.directory?.path ?? "",
					sessionId,
					bytes: held.spilledBytes,
				});
			for (const [offset, entry] of parsed.entries()) entries.push({ seq: first + offset, entry });
		}
		return entries;
	}

	private parseRun(sessionId: string, held: HeldBytes, bytes: Uint8Array): SessionEntry[] {
		try {
			return parseEntries(bytes);
		} catch (cause) {
			if (!(cause instanceof SyntaxError) || held.directory === undefined) throw cause;
			throw new SessionSpillError(
				"spill-corrupt",
				{ directory: held.directory.path, sessionId, bytes: held.spilledBytes },
				{ cause },
			);
		}
	}

	private async bytesOf(sessionId: string, held: HeldBytes, start: number, end: number): Promise<Uint8Array> {
		const parts: Uint8Array[] = [];
		const heldStart = held.directory === undefined ? 0 : held.spilledBytes + 1;
		if (held.directory !== undefined && start < held.spilledBytes) {
			parts.push(await readSpilledRange(held, sessionId, start, Math.min(end, held.spilledBytes)));
			if (end > held.spilledBytes) parts.push(Uint8Array.of(COMMA));
		}
		if (end > heldStart) parts.push(heldSlice(held.chunks, Math.max(start, heldStart) - heldStart, end - heldStart));
		return parts.length === 1 ? (parts[0] as Uint8Array) : concatBytes(parts);
	}

	private async seqOfEntry(sessionId: string, record: StoredSession, entryId: string): Promise<number | undefined> {
		for (;;) {
			while (record.spilling !== undefined) await settled(record.spilling);
			const held = this.held(record);
			try {
				return await this.scanForEntry(sessionId, held, entryId);
			} catch (error) {
				this.assertOpen();
				if (this.records.get(sessionId) === record && record.file === held.file) throw error;
				if (this.records.get(sessionId) !== record) return undefined;
			}
		}
	}

	private async scanForEntry(sessionId: string, held: HeldBytes, entryId: string): Promise<number | undefined> {
		if (held.record.index.lastId === entryId && held.record.index.seq === held.lastSeq) return held.lastSeq;
		const needle = utf8Encoder.encode(`"id":${JSON.stringify(entryId)}`);
		let last = held.lastSeq;
		let window = SPILL_BLOCK_BYTES;
		while (last >= 1) {
			const [low, high] = this.spanOf(held, last, last);
			if (high - low > SCAN_WINDOW_BYTES && (!held.directory || held.directory.readRange)) {
				const { chunkedEntryHasId } = await import("./chunked-resume-projection.js");
				const read = (start: number, end: number) => this.bytesOf(sessionId, held, start, end);
				async function* parts() {
					for (let start = low; start < high; start += SESSION_HISTORY_CHUNK_BYTES)
						yield await read(start, Math.min(high, start + SESSION_HISTORY_CHUNK_BYTES));
				}
				if (await chunkedEntryHasId(parts(), entryId)) return last;
				last--;
				continue;
			}
			let first = last;
			while (first > 1) {
				const [start] = this.spanOf(held, first - 1, last);
				const [, end] = this.spanOf(held, last, last);
				if (end - start > window) break;
				first -= 1;
			}
			window = Math.min(SCAN_WINDOW_BYTES, window * 2);
			const [start, end] = this.spanOf(held, first, last);
			const bytes = Buffer.from(await this.bytesOf(sessionId, held, start, end));
			for (let seq = last; seq >= first; seq--) {
				const [entryStart, entryEnd] = this.spanOf(held, seq, seq);
				const line = bytes.subarray(entryStart - start, entryEnd - start);
				if (line.indexOf(needle) === -1) continue;
				const entry = this.parseRun(sessionId, held, line)[0];
				if (entry?.id === entryId) return seq;
			}
			last = first - 1;
		}
		return undefined;
	}

	async readHeader(sessionId: string): Promise<SessionRecordHeader | undefined> {
		const record = this.stored(sessionId);
		return record === undefined ? undefined : decodeHeader(record);
	}

	async delete(sessionId: string): Promise<void> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const record = this.records.get(sessionId);
		this.records.delete(sessionId);
		this.blobs.delete(sessionId);
		if (record !== undefined) await this.removeSpillFile(sessionId, record);
	}

	/**
	 * Moves the session's history out of process memory into its file, keeping only its header in memory; a later
	 * release writes what was appended since after the history its file holds. Does nothing for a session this store
	 * does not hold, on a closed store or one without history files, or when nothing was appended since the last
	 * release. A write that fails does not reject: the history stays in memory and the failure is recorded in
	 * {@link spillDegradation}. Reads, writes and a close never wait while a first release creates the directory.
	 */
	async releaseSession(sessionId: string): Promise<void> {
		const spill = this.spill;
		if (this.closed || spill === undefined) return;
		validateSessionText("sessionId", sessionId);
		const record = this.records.get(sessionId);
		if (record === undefined) return;
		if (record.directory === undefined && (record.entries.length > 0 || !!record.chat?.size)) {
			const directory = await spill.directory();
			if (directory === undefined || this.closed || this.records.get(sessionId) !== record) return;
		}
		const spilling: Promise<void> = settled(record.spilling)
			.then(() => {
				const entries = this.spillEntries(sessionId, record, spill);
				return record.chat?.size ? entries.then(() => this.spillChatRecords(sessionId, record, spill)) : entries;
			})
			.finally(() => {
				if (record.spilling === spilling) record.spilling = undefined;
			});
		record.spilling = spilling;
		await spilling;
	}

	/**
	 * What this store had to work around while keeping released sessions' history on disk: once per code, a spill
	 * directory it could not use (`"spill-dir-refused"`), a write that failed (`"spill-write-failed"`), whose history it
	 * kept in memory, or files it could not remove (`"spill-cleanup-failed"`); and once per session, a session a listing
	 * left out because its history could not be read back (`"spill-missing"`, `"spill-corrupt"`, or a
	 * `"spill-read-failed"` that is not retryable). Empty while nothing went wrong.
	 */
	spillDegradation(): readonly SessionSpillError[] {
		return this.spill?.degradation() ?? [];
	}

	/** Bytes of session history (headers and entries) this store holds in process memory and in its files on disk. */
	historyBytes(): { readonly inMemory: number; readonly onDisk: number } {
		let inMemory = 0;
		let onDisk = 0;
		for (const record of this.records.values()) {
			inMemory += record.header.byteLength;
			for (const chunk of record.entries) inMemory += chunk.byteLength;
			onDisk += record.spilledBytes;
		}
		return { inMemory, onDisk };
	}

	async putBlob(sessionId: string, data: Uint8Array): Promise<SessionBlob> {
		const copy = Uint8Array.from(data);
		const hash = await sha256Hex(copy);
		if (!this.stored(sessionId)) throw new SessionNotFoundError(sessionId);
		this.blobs.set(sessionId, (this.blobs.get(sessionId) ?? new Map<string, Uint8Array>()).set(hash, copy));
		return { hash, bytes: copy.byteLength };
	}

	async getBlob(sessionId: string, hash: string): Promise<Uint8Array | undefined> {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		const data = this.blobs.get(sessionId)?.get(hash);
		return data === undefined ? undefined : Uint8Array.from(data);
	}

	async *list(query: SessionListQuery): AsyncIterable<SessionSummary> {
		this.assertOpen();
		query.signal?.throwIfAborted();
		const matchesCwd =
			query.cwd === undefined
				? undefined
				: (this.cwdMatcher?.(query.cwd) ?? ((candidate: string | undefined) => candidate === query.cwd));
		for (const [sessionId, record] of this.records) {
			this.assertOpen();
			query.signal?.throwIfAborted();
			if (!matchesSessionIdPrefix(sessionId, query.idPrefix)) continue;
			const header = decodeHeader(record);
			if (!query.includeInternal && header.internal) continue;
			if (matchesCwd && !(await matchesCwd(header.cwd))) continue;
			this.assertOpen();
			query.signal?.throwIfAborted();
			if (query.withoutSearchText) {
				yield { ...materializeSessionSummaryMetadata(header, record.summaryState), searchText: "" };
				continue;
			}
			let snapshot: SessionSnapshot | undefined;
			try {
				snapshot = await this.decode(sessionId, record);
			} catch (error) {
				// A session whose history is lost is left out of every listing; one that may read next time fails this one.
				if (!(error instanceof SessionSpillError) || error.retryable) throw error;
				this.spill?.skipped(error);
				continue;
			}
			if (snapshot !== undefined) yield summarizeSession(snapshot);
		}
		this.assertOpen();
		query.signal?.throwIfAborted();
	}

	async findMostRecent(query: {
		readonly cwd: string;
		readonly includeInternal?: boolean;
		readonly preferResumable?: boolean;
	}): Promise<SessionSummary | undefined> {
		const preferResumable = query.preferResumable === true;
		let latest: SessionSummary | undefined;
		for await (const summary of this.list({ cwd: query.cwd, includeInternal: query.includeInternal })) {
			if (isBetterMostRecentCandidate(summary, latest, preferResumable)) latest = summary;
		}
		return latest;
	}

	async close(): Promise<void> {
		this.assertOpen();
		this.closed = true;
		const spill = this.spill;
		if (spill === undefined || !spill.detach()) return;
		await Promise.all(Array.from(this.records.values(), (record) => settled(record.spilling)));
		await spill.remove();
	}

	async reopen(): Promise<MemorySessionStore> {
		const store = new MemorySessionStore(this.cwdMatcher);
		store.records = this.records;
		store.blobs = this.blobs;
		store.spill = this.spill;
		this.spill?.attach();
		return store;
	}

	private assertOpen(): void {
		if (this.closed) throw new StoreClosedError(this.descriptor);
	}

	private stored(sessionId: string): StoredSession | undefined {
		this.assertOpen();
		validateSessionText("sessionId", sessionId);
		return this.records.get(sessionId);
	}

	private forWrite(sessionId: string, options: SessionWriteOptions, expected?: StoredSession): StoredSession {
		const record = this.stored(sessionId);
		if (!record) throw new SessionNotFoundError(sessionId);
		if (expected !== undefined && record !== expected)
			throw new SessionConflictError(sessionId, options.expectSeq, record.lastSeq);
		if (
			options.expectSeq !== record.lastSeq ||
			(options.epoch !== undefined && record.index.epoch !== options.epoch)
		) {
			throw new SessionConflictError(sessionId, options.expectSeq, record.lastSeq);
		}
		return record;
	}

	/**
	 * The session as it is now: its file, read once, then the entries held in memory. Undefined when its file could
	 * not be read because the session was deleted or replaced meanwhile.
	 */
	private async decode(sessionId: string, record: StoredSession): Promise<SessionSnapshot | undefined> {
		for (;;) {
			while (record.spilling !== undefined) await settled(record.spilling);
			const header = decodeHeader(record);
			const lastSeq = record.lastSeq;
			const held = joinEntries(record);
			const { directory, file, spilledBytes, spilledChecksum } = record;
			if (directory === undefined) return { header, entries: parseEntries(held), lastSeq };
			let spilled: Uint8Array;
			try {
				spilled = await readSpillFile(directory, file, sessionId, spilledBytes);
			} catch (error) {
				this.assertOpen();
				if (this.records.get(sessionId) !== record) return undefined;
				// A release wrote the history to the session's next file meanwhile, and removed this one.
				if (record.file !== file) continue;
				throw error;
			}
			return { header, entries: parseHistory(directory, sessionId, spilled, held, spilledChecksum), lastSeq };
		}
	}

	/**
	 * Writes the session's history to its next file, the history its file holds followed by the entries held in memory,
	 * then removes the file before it.
	 */
	private async spillEntries(sessionId: string, record: StoredSession, spill: SpillDirectory): Promise<void> {
		if (this.records.get(sessionId) !== record || record.entries.length === 0) return;
		const directory = record.directory ?? (await spill.directory());
		if (directory === undefined || this.records.get(sessionId) !== record) return;
		const chunks = record.entries;
		record.entries = [];
		const bytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, chunks.length - 1);
		const previous = record.directory === undefined ? undefined : { file: record.file, bytes: record.spilledBytes };
		const file = spill.nextFile();
		try {
			const data =
				previous !== undefined
					? joinChunks([NO_ENTRIES, ...chunks])
					: chunks.length === 1
						? (chunks[0] as Uint8Array)
						: joinChunks(chunks);
			await directory.write(file, data, previous);
			record.blocks = extendBlocks(record.blocks, record.spilledBytes, data);
			record.directory = directory;
			record.file = file;
			record.spilledBytes += data.byteLength;
			record.spilledChecksum = checksum(data, record.spilledChecksum);
		} catch (cause) {
			record.entries = [...chunks, ...record.entries];
			spill.degraded(
				"spill-write-failed",
				{ directory: directory.path, sessionId, bytes, errno: getErrnoCode(cause) },
				cause,
			);
			return;
		}
		if (previous !== undefined) await this.removeFile(directory, sessionId, previous.file);
	}

	private async spillChatRecords(sessionId: string, record: StoredSession, spill: SpillDirectory): Promise<void> {
		if (!record.chat?.size || this.records.get(sessionId) !== record) return;
		const directory = record.directory ?? (await spill.directory());
		if (!directory || this.records.get(sessionId) !== record) return;
		record.spilledChat ??= new Map();
		const pending = record.chat;
		record.chat = undefined;
		record.chatMoves = (record.chatMoves ?? 0) + 1;
		for (const [anchor, lines] of pending) {
			const bytes = utf8Encoder.encode(lines.map((line) => JSON.stringify({ v: 1, ...line })).join("\n"));
			const file = spill.nextFile();
			try {
				await directory.write(file, bytes);
				const previous = record.spilledChat.get(anchor);
				if (previous) previous.files.push(file);
				else record.spilledChat.set(anchor, { directory, files: [file] });
			} catch (cause) {
				record.chat ??= new Map();
				record.chat.set(anchor, [...lines, ...(record.chat.get(anchor) ?? [])]);
				spill.degraded(
					"spill-write-failed",
					{ directory: directory.path, sessionId, bytes: bytes.length, errno: getErrnoCode(cause) },
					cause,
				);
			}
		}
	}

	/** Removes the file of a session that was deleted or replaced, once a release writing to it has finished. */
	private async removeSpillFile(sessionId: string, record: StoredSession): Promise<void> {
		while (record.spilling !== undefined) await settled(record.spilling);
		if (record.directory !== undefined) await this.removeFile(record.directory, sessionId, record.file);
		if (record.spilledChat)
			for (const { directory, files } of record.spilledChat.values())
				for (const file of files) await this.removeFile(directory, sessionId, file);
	}

	private async removeFile(directory: SessionHistoryDirectory, sessionId: string, file: number): Promise<void> {
		await directory
			.removeFile(file)
			.catch((cause: Error) =>
				this.spill?.degraded(
					"spill-cleanup-failed",
					{ directory: directory.path, sessionId, errno: getErrnoCode(cause) },
					cause,
				),
			);
	}

	private encodeSession(header: SessionRecordHeader, entries: readonly SessionEntry[]): StoredSession {
		const detachedParents = validateSessionParentWrites(entries) ?? new Map<string, string>();
		const headerBytes = this.encode(() => JSON.stringify(header));
		const encoded = entries.length === 0 ? undefined : this.encodeEntries(entries);
		const starts: number[] = [];
		let position = 0;
		for (const length of encoded?.lengths ?? []) {
			starts.push(position);
			position += length + 1;
		}
		return {
			header: headerBytes,
			entries: encoded === undefined ? [] : [encoded.bytes],
			summaryState: applySessionSummaryEntries(undefined, entries).state,
			lastSeq: entries.length,
			entryPositions: newSessionEntryPositions(entries),
			detachedParents,
			directory: undefined,
			file: 0,
			spilledBytes: 0,
			spilledChecksum: FNV_OFFSET,
			spilling: undefined,
			starts,
			totalBytes: Math.max(0, position - 1),
			index: foldSessionResume(undefined, entries),
			blocks: [],
		};
	}

	private encodeEntries(entries: readonly SessionEntry[]): {
		readonly bytes: Uint8Array;
		readonly lengths: readonly number[];
	} {
		let lengths: number[] = [];
		const bytes = this.encode(() => {
			const lines = entries.map((entry) => JSON.stringify(entry));
			lengths = lines.map((line) => Buffer.byteLength(line, "utf8"));
			return lines.join(",");
		});
		return { bytes, lengths };
	}

	private encode(text: () => string): Uint8Array {
		try {
			return utf8Encoder.encode(text());
		} catch (cause) {
			throw new StorageUnavailableError(this.descriptor, cause as Error);
		}
	}
}

/**
 * Resolves once `promise` has settled, either way. A release's write is awaited this way by what waits its turn after
 * it; the release that started the write reports how it went.
 */
function settled(promise: Promise<void> | undefined): Promise<void> {
	return promise === undefined ? Promise.resolve() : promise.then(noop, noop);
}

function noop(): void {}

function decodeHeader(record: StoredSession): SessionRecordHeader {
	return JSON.parse(utf8Decoder.decode(record.header)) as SessionRecordHeader;
}

function parseEntries(bytes: Uint8Array): SessionEntry[] {
	return JSON.parse(`[${utf8Decoder.decode(bytes)}]`) as SessionEntry[];
}

/** A session's file: the history written to it, which it holds whole, since each file is renamed into place complete. */
async function readSpillFile(
	directory: SessionHistoryDirectory,
	file: number,
	sessionId: string,
	bytes: number,
): Promise<Uint8Array> {
	let data: Uint8Array;
	try {
		data = await directory.read(file);
	} catch (cause) {
		const errno = getErrnoCode(cause);
		throw new SessionSpillError(
			errno === "ENOENT" ? "spill-missing" : "spill-read-failed",
			{ directory: directory.path, sessionId, bytes, errno },
			{ cause },
		);
	}
	if (data.byteLength !== bytes)
		throw new SessionSpillError(data.byteLength < bytes ? "spill-missing" : "spill-corrupt", {
			directory: directory.path,
			sessionId,
			bytes,
			foundBytes: data.byteLength,
		});
	return data;
}

/**
 * The session's entries: those its file holds, then those held in memory. Content in its file that does not parse was
 * not written by this store, so its history is lost: `"spill-corrupt"`.
 */
function parseHistory(
	directory: SessionHistoryDirectory,
	sessionId: string,
	spilled: Uint8Array,
	held: Uint8Array,
	expectedChecksum: number,
): SessionEntry[] {
	let entries: SessionEntry[];
	try {
		entries = parseEntries(held.byteLength === 0 ? spilled : joinChunks([spilled, held]));
	} catch (cause) {
		if (!(cause instanceof SyntaxError)) throw cause;
		throw new SessionSpillError(
			"spill-corrupt",
			{ directory: directory.path, sessionId, bytes: spilled.byteLength },
			{ cause },
		);
	}
	if (checksum(spilled) !== expectedChecksum)
		throw new SessionSpillError("spill-corrupt", { directory: directory.path, sessionId, bytes: spilled.byteLength });
	return entries;
}

/** Cheap accidental-corruption detection, not an authentication tag. Updating only the append avoids re-reading history. */
function checksum(bytes: Uint8Array, previous = 0x811c9dc5): number {
	let hash = previous;
	for (let index = 0; index < bytes.byteLength; index++) hash = Math.imul(hash ^ (bytes[index] as number), 0x01000193);
	return hash >>> 0;
}

/** The chunks as one buffer, with a comma between each two. */
function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
	let size = chunks.length - 1;
	for (const chunk of chunks) size += chunk.byteLength;
	const joined = new Uint8Array(size);
	let offset = 0;
	for (const [index, chunk] of chunks.entries()) {
		if (index > 0) joined[offset++] = COMMA;
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return joined;
}

/**
 * Add an append's chunk after a session's chunks, merged with the newest of them while each is less than twice the
 * size of what follows it. Every chunk then holds at least twice the bytes of the next, and a byte is copied again
 * only into a chunk at least half as large again as the one it was in, so appends copy each byte O(log n) times.
 */
function appendChunk(chunks: Uint8Array[], chunk: Uint8Array): void {
	let start = chunks.length;
	let size = chunk.byteLength;
	while (start > 0 && (chunks[start - 1] as Uint8Array).byteLength < 2 * size) {
		start -= 1;
		size += (chunks[start] as Uint8Array).byteLength + 1;
	}
	const merged = start === chunks.length ? chunk : joinChunks([...chunks.slice(start), chunk]);
	chunks.splice(start, chunks.length - start, merged);
}

function joinEntries(record: StoredSession): Uint8Array {
	if (record.entries.length <= 1) return record.entries[0] ?? NO_ENTRIES;
	const joined = joinChunks(record.entries);
	record.entries.splice(0, record.entries.length, joined);
	return joined;
}

function bySeq(left: number, right: number): number {
	return left - right;
}

function seqRange(first: number, last: number): number[] {
	return last < first ? [] : Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
}

function runsOf(seqs: readonly number[]): (readonly [number, number])[] {
	const runs: [number, number][] = [];
	for (const seq of [...new Set(seqs)].sort(bySeq)) {
		const last = runs.at(-1);
		if (last !== undefined && last[1] === seq - 1) last[1] = seq;
		else runs.push([seq, seq]);
	}
	return runs;
}

function nextTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
	const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		joined.set(part, offset);
		offset += part.byteLength;
	}
	return joined;
}

function heldSlice(chunks: readonly Uint8Array[], start: number, end: number): Uint8Array {
	const parts: Uint8Array[] = [];
	let offset = 0;
	for (const [index, chunk] of chunks.entries()) {
		if (index > 0) {
			if (offset >= start && offset < end) parts.push(Uint8Array.of(COMMA));
			offset += 1;
		}
		const chunkEnd = offset + chunk.byteLength;
		if (chunkEnd > start && offset < end)
			parts.push(chunk.subarray(Math.max(start, offset) - offset, Math.min(end, chunkEnd) - offset));
		offset = chunkEnd;
		if (offset >= end) break;
	}
	return parts.length === 1 ? (parts[0] as Uint8Array) : concatBytes(parts);
}

function extendBlocks(blocks: readonly number[], filled: number, data: Uint8Array): number[] {
	const next = [...blocks];
	let position = filled;
	for (let offset = 0; offset < data.byteLength; ) {
		const within = position % SPILL_BLOCK_BYTES;
		const take = Math.min(SPILL_BLOCK_BYTES - within, data.byteLength - offset);
		const previous = within === 0 ? FNV_OFFSET : (next.pop() as number);
		next.push(checksum(data.subarray(offset, offset + take), previous));
		position += take;
		offset += take;
	}
	return next;
}

async function readSpilledRange(held: HeldBytes, sessionId: string, start: number, end: number): Promise<Uint8Array> {
	const directory = held.directory as SessionHistoryDirectory;
	const fields = { directory: directory.path, sessionId, bytes: held.spilledBytes };
	if (directory.readRange === undefined) {
		const whole = await readSpillFile(directory, held.file, sessionId, held.spilledBytes);
		for (let block = 0; block < held.blocks.length; block++) verifyBlock(held, sessionId, whole, block, 0);
		return whole.subarray(start, end);
	}
	const first = Math.floor(start / SPILL_BLOCK_BYTES);
	const last = Math.floor((end - 1) / SPILL_BLOCK_BYTES);
	const from = first * SPILL_BLOCK_BYTES;
	const to = Math.min(held.spilledBytes, (last + 1) * SPILL_BLOCK_BYTES);
	let read: { readonly bytes: Uint8Array; readonly size: number };
	try {
		read = await directory.readRange(held.file, from, to - from);
	} catch (cause) {
		const errno = getErrnoCode(cause);
		throw new SessionSpillError(
			errno === "ENOENT" ? "spill-missing" : "spill-read-failed",
			{ ...fields, errno },
			{ cause },
		);
	}
	if (read.size !== held.spilledBytes || read.bytes.byteLength !== to - from)
		throw new SessionSpillError(read.size < held.spilledBytes ? "spill-missing" : "spill-corrupt", {
			...fields,
			foundBytes: read.size,
		});
	for (let block = first; block <= last; block++) verifyBlock(held, sessionId, read.bytes, block, from);
	return read.bytes.subarray(start - from, end - from);
}

function verifyBlock(held: HeldBytes, sessionId: string, bytes: Uint8Array, block: number, from: number): void {
	const start = block * SPILL_BLOCK_BYTES - from;
	const end = Math.min(held.spilledBytes, (block + 1) * SPILL_BLOCK_BYTES) - from;
	if (checksum(bytes.subarray(start, end)) !== held.blocks[block])
		throw new SessionSpillError("spill-corrupt", {
			directory: held.directory?.path ?? "",
			sessionId,
			bytes: held.spilledBytes,
		});
}

const nativeLoad = registerArchiveLoad(MemorySessionStore.prototype.load);
