import assert from "node:assert/strict";
import { PerformanceObserver } from "node:perf_hooks";
import { describe, test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type {
	SqliteDatabase,
	SqliteTransactionOptions,
} from "../../packages/coding-agent/src/core/storage/database.js";
import { renderStorageIdentifiers } from "../../packages/coding-agent/src/core/storage/prefix.js";
import { createForkArchive } from "../../packages/coding-agent/src/core/storage/session/fork-archive.js";
import { sessionForkTables } from "../../packages/coding-agent/src/core/storage/session/fork-schema.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import {
	SESSION_BLOB_CHUNK_BYTES,
	SESSION_ENTRY_CHUNK_BYTES,
	SESSION_TABLES,
	SqlSessionStore,
} from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import type {
	SessionRecordHeader,
	SessionStore,
	SessionWriteResult,
} from "../../packages/coding-agent/src/core/storage/session/types.js";
import {
	CPU_CLOCK_STEP_MS,
	cpuMs,
	type Interval,
	turnBlockedMs,
	type WatchedTurn,
} from "../../packages/coding-agent/test/helpers/event-loop-turns.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import { storageBackends } from "../helpers/storage-backends.js";
import { countStorageRoundTrips } from "../helpers/storage-round-trips.js";
import {
	bytesOf,
	header,
	SERVER_TIMEOUT_MS,
	toolOutput,
	user,
	withBackendScope,
} from "./storage-conformance-matrix-fork-staging-helpers.js";

/**
 * A subagent's `context: "fork"` launch, `captureFork`, costs what a fresh session does where shared history is on
 * (#6560): the child names the rows of its parent it keeps unchanged instead of storing a copy of them, and stores only
 * the rows it rewrote. Runs on every backend of the storage matrix.
 */

const CWD = "/project";
const PARENT_LENGTH = 500;
/** The label's place in the parent: the child drops it, so the entry after it is rewritten onto the one before. */
const LABEL_INDEX = 250;
/** The entries a parent appends in this process, one at a time, after it was created. */
const APPENDED = 200;
/**
 * The least a 25 MB entry's fingerprint holds the event loop for when it is taken in one go: 65 to 78 ms on x64 cores,
 * and down to 35 ms on a fast one. The typical-run check of the 25 MB entry test catches that regression on any machine;
 * the single-run check catches it where it is slower.
 */
const ONE_GO_FINGERPRINT_MS = 65;
/**
 * The longest any one background fingerprint run may seem to hold the event loop: half what the fingerprint holds it
 * for in one go. A run stops once a slice of about 1 ms has passed, but it is charged all the CPU time the thread used
 * while it ran, and a VM can charge it time the hypervisor gave to another guest. A coarse CPU clock blurs a single run
 * too: Windows charges a thread a whole 15.6 ms step for each clock tick it is running at, so a run counts, at its CPU
 * time plus a step, as up to its whole wall time.
 */
const ONE_RUN_LIMIT_MS = Math.max(ONE_GO_FINGERPRINT_MS / 2, 3 * CPU_CLOCK_STEP_MS);
/**
 * What a typical background fingerprint run may hold the event loop for: its 1 ms slice, the stride it was in when the
 * slice ran out, and a step of the CPU clock. Half the fingerprint's time must go to runs no longer than it, so a few runs
 * a busy machine stretched can't fail the test, while slices several times longer, or a fingerprint taken in a few large
 * pieces, still do.
 */
const FINGERPRINT_RUN_BUDGET_MS = 2 + CPU_CLOCK_STEP_MS;

/**
 * The run length that half of all the runs' time went to runs no longer than. A run that found nothing to do weighs
 * nothing, and a run a busy machine stretched weighs only its own share of the time.
 */
function typicalRunMs(runs: readonly number[]): number {
	const sorted = [...runs].sort((a, b) => a - b);
	const half = sorted.reduce((total, ms) => total + ms, 0) / 2;
	let total = 0;
	for (const ms of sorted) {
		total += ms;
		if (total >= half) return ms;
	}
	return 0;
}

/**
 * Times each run of the background fingerprint work, which schedules itself with `setTimeout` one slice at a time, from
 * now until `settled()` finds no run left to come. Only the runs' own callbacks are timed, so other work on the event
 * loop (a collection between runs, the test runner's messages, a busy neighbor on the machine) never counts against
 * them. Each run counts as `turnBlockedMs` counts a turn: its wall time less collections, at most its CPU time plus a
 * clock step.
 */
function timeFingerprintRuns(): { settled(): Promise<number[]>; stop(): void } {
	const schedule = globalThis.setTimeout;
	const runs: WatchedTurn[] = [];
	const collections: Interval[] = [];
	const observer = new PerformanceObserver((list) => {
		for (const entry of list.getEntries())
			collections.push({ start: entry.startTime, end: entry.startTime + entry.duration });
	});
	observer.observe({ entryTypes: ["gc"] });
	let scheduled = 0;
	let idle: (() => void) | undefined;
	const timed = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
		if (typeof callback !== "function" || callback.name !== "takeFingerprints")
			return schedule(callback, delay, ...args);
		scheduled++;
		return schedule(() => {
			scheduled--;
			const start = performance.now();
			const cpu = cpuMs();
			try {
				callback(...args);
			} finally {
				runs.push({ start, end: performance.now(), cpu: cpuMs() - cpu });
				if (scheduled === 0) idle?.();
			}
		}, delay);
	};
	// Keeps what `setTimeout` carries besides the call itself, such as its `util.promisify` form.
	globalThis.setTimeout = Object.assign(timed, schedule) as typeof setTimeout;
	const stop = () => {
		globalThis.setTimeout = schedule;
		observer.disconnect();
	};
	return {
		async settled() {
			if (scheduled > 0) await new Promise<void>((resolve) => (idle = resolve));
			collections.push(
				...observer
					.takeRecords()
					.map((entry) => ({ start: entry.startTime, end: entry.startTime + entry.duration })),
			);
			stop();
			return runs.map((run) => turnBlockedMs(run, collections, CPU_CLOCK_STEP_MS));
		},
		stop,
	};
}

/** A linear parent of `length` entries, with a label at `LABEL_INDEX` that marks an earlier entry. */
function parentEntries(length: number): SessionEntry[] {
	const out: SessionEntry[] = [];
	for (let index = 0; index < length; index++) {
		const parentId = out.at(-1)?.id ?? null;
		out.push(
			index === LABEL_INDEX
				? ({
						type: "label",
						id: `m${index}`,
						parentId,
						timestamp: "2026-11-19T00:00:00.000Z",
						targetId: "m100",
						label: "kept",
					} as SessionEntry)
				: user(`m${index}`, parentId, `message ${index} ${"y".repeat(200)}`, index + 1),
		);
	}
	return out;
}

/** Shared history on, as a new database starts with it once no older build runs there. */
async function enable(store: SqlSessionStore): Promise<void> {
	const { status } = await store.enableSharedHistoryForks({ live: async () => false });
	assert.ok(status === "enabled" || status === "already", status);
}

/** Session `id`'s own entry rows, in seq order: its seq and entry id. */
async function ownRows(database: SqliteDatabase, prefix: string, id: string): Promise<[number, string][]> {
	const entries = renderStorageIdentifiers("sessions", SESSION_TABLES, prefix).entries;
	const rows = await database.all(`SELECT seq, entry_id FROM ${entries} WHERE session_id = ? ORDER BY seq`, id);
	return rows.map((row) => [Number(row.seq), String(row.entry_id)]);
}

/** Session `id`'s segments, in view order: source, from, to and base seq. */
async function segments(
	database: SqliteDatabase,
	prefix: string,
	id: string,
): Promise<[string, number, number, number][]> {
	const rows = await database.all(
		`SELECT source_id, from_seq, to_seq, base_seq FROM ${sessionForkTables(prefix).forkSegments} WHERE session_id = ? ORDER BY idx`,
		id,
	);
	return rows.map((row) => [String(row.source_id), Number(row.from_seq), Number(row.to_seq), Number(row.base_seq)]);
}

/**
 * Records the entries each array fork of `store` is given, and with `around`, runs it around the fork itself: what a
 * copy of the same fork stores is then `create` of those entries.
 */
function forksOf(
	store: SqlSessionStore,
	around?: { before(): void | Promise<void>; after(): void },
): { readonly forks: { header: SessionRecordHeader; entries: readonly SessionEntry[] }[] } {
	const forks: { header: SessionRecordHeader; entries: readonly SessionEntry[] }[] = [];
	const createFork = store.createFork.bind(store);
	store.createFork = async (child, entries, source) => {
		if (!("read" in entries)) forks.push({ header: child, entries: [...entries] });
		await around?.before();
		try {
			return await createFork(child, entries, source);
		} finally {
			around?.after();
		}
	};
	return { forks };
}

/** What a resume of session `id` loads, through a manager opened anew: its branch and its entries. */
async function opened(store: SessionStore, id: string) {
	const manager = await SessionManager.open(store, id, CWD);
	return { branch: manager.getBranch(), entries: manager.getEntries() };
}

/**
 * A parent with rows stored whole and in chunks, tool outputs whose blobs it stores or no longer holds, a branch and a
 * compaction, which a fork's window rewrites.
 */
async function richParent(store: SqlSessionStore, id: string): Promise<void> {
	await store.create(header(id), [user("e1", null, "hello", 1)]);
	const big = await store.putBlob(id, bytesOf(2 * SESSION_BLOB_CHUNK_BYTES + 99, 7));
	const small = await store.putBlob(id, bytesOf(100, 9));
	const entries: SessionEntry[] = [
		user("e2", "e1", "hi", 2),
		user("e3", "e2", `big ${"x".repeat(SESSION_ENTRY_CHUNK_BYTES + SESSION_ENTRY_CHUNK_BYTES / 2)}`, 3),
		toolOutput("e4", "e3", big.hash, big.bytes, 4),
		toolOutput("e5", "e4", small.hash, small.bytes, 5),
		user("e6", "e2", "a branch", 6),
		user("e7", "e6", "on the branch", 7),
		{
			type: "compaction",
			id: "e8",
			parentId: "e5",
			timestamp: "2026-11-19T00:00:08.000Z",
			summary: "compacted",
			firstKeptEntryId: "e4",
			tokensBefore: 42,
		} as SessionEntry,
		user("e9", "e8", "after the compaction", 9),
	];
	await store.append(id, entries, { expectSeq: 1 });
}

/** Everything a manager shows of the session it opened, to compare one opened another way with it. */
function managerView(manager: SessionManager) {
	const entries = manager.getEntries();
	return {
		header: manager.getHeader(),
		entries,
		leaf: manager.getLeafId(),
		branch: manager.getBranch(),
		tree: manager.getTree(),
		context: manager.buildSessionContext(),
		labels: entries.map((entry) => [entry.id, manager.getLabel(entry.id), manager.getLabelTimestamp(entry.id)]),
		seqs: entries.map((entry) => manager.getEntrySeq(entry.id)),
		lastSeq: manager.getLastSeq(),
		epoch: manager.getHistoryEpoch(),
		fullHistory: manager.hasFullHistory(),
		heldTail: manager.getHeldTail(),
		settings: manager.getLatestBranchSettings(),
		name: manager.getSessionName(),
		lastAnswer: manager.getLastBranchAnswer(),
	};
}

/**
 * `database`, counting the transactions it and its read handle run: those of reads alone, and the others. The
 * transactions themselves run as they would.
 */
function countingTransactions(database: SqliteDatabase) {
	const counts = { reads: 0, writes: 0 };
	const counted = (inner: SqliteDatabase): SqliteDatabase =>
		new Proxy(inner, {
			get(target, key) {
				if (key === "transaction")
					return (callback: Parameters<SqliteDatabase["transaction"]>[0], options?: SqliteTransactionOptions) => {
						if (options?.readOnly === true) counts.reads++;
						else counts.writes++;
						return target.transaction(callback, options);
					};
				if (key === "openReader" && typeof target.openReader === "function")
					return async () => counted(await target.openReader!());
				const value = Reflect.get(target, key, target) as unknown;
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	return { database: counted(database), counts };
}

/**
 * A parent with what a fork's window carries: settings, a session name, labels, a branch, an entry stored in chunks
 * and a tool output whose blob the store holds. Its leaf is on the branch.
 */
async function richManager(store: SessionStore): Promise<SessionManager> {
	const parent = await SessionManager.create(store, CWD);
	await parent.appendModelChange("faux", "faux-1");
	await parent.appendThinkingLevelChange("high");
	const first = await parent.appendMessage({ role: "user", content: "first", timestamp: 1 });
	await parent.appendSessionInfo("a named session");
	await parent.appendLabelChange(first, "start");
	// A JSONL store holds no blobs.
	if (store.putBlob !== undefined) {
		const blob = await store.putBlob(parent.getSessionId(), bytesOf(2 * SESSION_BLOB_CHUNK_BYTES + 99, 7));
		await parent.appendCustomEntry("atomic.tool-output", { hash: blob.hash, toolCallId: "saved", bytes: blob.bytes });
	}
	const side = await parent.appendMessage({ role: "user", content: "a side branch", timestamp: 2 });
	await parent.branch(first);
	await parent.appendMessage({
		role: "user",
		content: `big ${"x".repeat(SESSION_ENTRY_CHUNK_BYTES + SESSION_ENTRY_CHUNK_BYTES / 2)}`,
		timestamp: 3,
	});
	await parent.appendLabelChange(side, "elsewhere");
	await parent.appendMessage({ role: "user", content: "last", timestamp: 4 });
	return parent;
}

for (const backend of storageBackends) {
	const name = backend.skipReason === undefined ? backend.name : `${backend.name} (skipped: ${backend.skipReason})`;
	describe.skipIf(backend.skipReason !== undefined)(
		`a subagent's fork shares its parent's history on ${name} (#6560)`,
		() => {
			test(
				"captureFork of a 500-entry parent names the rows it keeps and stores only those it rewrote, in the round trips of creating a fresh session (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const made = parentEntries(PARENT_LENGTH);
						await store.create(header("p"), made);
						const parent = await SessionManager.open(store, "p", CWD);
						const trips = countStorageRoundTrips(backend);
						// What a fresh session costs: creating one of a single entry.
						await store.create(header("fresh"), [user("f1", null, "hello", 1)]);
						const freshTrips = trips.take();
						let forkTrips = 0;
						const { forks } = forksOf(store, {
							before: () => void trips.take(),
							after: () => {
								forkTrips = trips.take();
							},
						});
						try {
							const child = await parent.captureFork(parent.getLeafId()!, { internal: true })();
							const id = child.getSessionId();
							assert.equal(forks.length, 1, "one fork of the entries the child keeps");
							const kept = forks[0]!.entries;
							assert.equal(kept.length, PARENT_LENGTH, "the label is dropped and appended again");

							// The entry after the dropped label now follows the one before it, and the label is a new entry.
							const own = await ownRows(database, scope.prefix, id);
							assert.deepEqual(
								own.map(([seq]) => seq),
								[LABEL_INDEX + 1, PARENT_LENGTH],
							);
							assert.equal(own[0]![1], `m${LABEL_INDEX + 1}`);
							assert.equal(kept.at(-1)!.type, "label");
							assert.deepEqual(await segments(database, scope.prefix, id), [
								["p", 1, LABEL_INDEX, 0],
								// The parent's seqs are one past each index: its label is at seq 251, the rewritten entry at 252.
								["p", LABEL_INDEX + 3, PARENT_LENGTH, LABEL_INDEX + 1],
							]);

							// A copy of the same fork: `create` of the entries it was given.
							const copyHeader = { ...forks[0]!.header, id: "copy" };
							trips.take();
							await store.create(copyHeader, kept);
							const createTrips = trips.take();
							// The first load of each by a store that never read either, as another process makes it.
							const reader = await SqlSessionStore.open(await scope.connect(), { prefix: scope.prefix });
							// Its first read opens its read handle, which neither load below should pay for.
							await reader.load("fresh");
							trips.take();
							const forkLoad = await reader.load(id);
							const forkLoadTrips = trips.take();
							const copyLoad = await reader.load("copy");
							const copyLoadTrips = trips.take();
							const report = `fork ${forkTrips}, a fresh session ${freshTrips}, a copy ${createTrips}; first load of the fork ${forkLoadTrips}, of the copy ${copyLoadTrips}`;
							console.info(`round trips of a 500-entry captureFork on ${backend.name}: ${report}`);
							assert.ok(forkTrips > 0 && forkTrips <= freshTrips, report);
							assert.ok(forkLoadTrips > 0 && forkLoadTrips <= copyLoadTrips, report);
							assert.deepEqual(forkLoad.entries, copyLoad.entries);
							assert.deepEqual((await store.load(id)).entries, (await store.load("copy")).entries);
							assert.deepEqual(child.getEntries(), (await opened(store, "copy")).entries);
						} finally {
							trips.restore();
						}
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"a captureFork with chunked rows, blobs, a branch and a compaction reads as its copy does (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						await richParent(store, "src");
						const { forks } = forksOf(store);
						for (const leaf of ["e9", "e5", "e7"]) {
							const parent = await SessionManager.open(store, "src", CWD);
							const child = await parent.captureFork(leaf, { internal: true })();
							const id = child.getSessionId();
							const { header: forkHeader, entries } = forks.at(-1)!;
							const copy = `copy-${leaf}`;
							await store.create({ ...forkHeader, id: copy }, entries);
							assert.ok(
								(await segments(database, scope.prefix, id)).length > 0,
								`the fork at ${leaf} shares rows`,
							);
							assert.ok(
								(await ownRows(database, scope.prefix, id)).length < entries.length,
								`the fork at ${leaf} stores fewer rows than its copy`,
							);
							assert.deepEqual((await store.load(id)).entries, (await store.load(copy)).entries);
							assert.deepEqual(await opened(store, id), await opened(store, copy));
							assert.deepEqual(await store.readRange(id, 1, entries.length), {
								...(await store.readRange(copy, 1, entries.length)),
								epoch: (await store.readRange(id, 1, 0)).epoch,
							});
							for (const entry of entries)
								if (entry.type === "custom" && entry.customType === "atomic.tool-output") {
									const hash = (entry.data as { hash: string }).hash;
									assert.deepEqual(await store.getBlob(id, hash), await store.getBlob("src", hash), hash);
								}
						}
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"50 captureForks of one parent at once each share its rows (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const made = parentEntries(PARENT_LENGTH);
						await store.create(header("p"), made);
						const parent = await SessionManager.open(store, "p", CWD);
						const leaf = parent.getLeafId()!;
						const children = await Promise.all(
							Array.from({ length: 50 }, () => parent.captureFork(leaf, { internal: true })()),
						);
						const expected = (await store.load(children[0]!.getSessionId())).entries.slice(0, -1);
						for (const child of children) {
							const id = child.getSessionId();
							assert.deepEqual(
								(await ownRows(database, scope.prefix, id)).map(([seq]) => seq),
								[LABEL_INDEX + 1, PARENT_LENGTH],
								id,
							);
							assert.equal((await segments(database, scope.prefix, id)).length, 2, id);
							assert.deepEqual((await store.load(id)).entries.slice(0, -1), expected, id);
						}
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"an entry edited in memory after it was read is stored by the fork, never shared (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const made = parentEntries(40);
						await store.create(header("p"), made);
						const read = await store.readRange("p", 1, 40);
						const edited = read.entries[10] as SessionEntry & { message: { content: string } };
						edited.message.content = "edited in memory";
						const created: SessionWriteResult = await createForkArchive(store, header("c", "p"), read.entries, {
							store,
							sessionId: "p",
							epoch: read.epoch,
							hashes: [],
							receipts: new Map(),
						});
						assert.equal(created.lastSeq, 40);
						assert.deepEqual(await ownRows(database, scope.prefix, "c"), [[11, "m10"]]);
						assert.deepEqual(await segments(database, scope.prefix, "c"), [
							["p", 1, 10, 0],
							["p", 12, 40, 11],
						]);
						const child = (await store.load("c")).entries;
						assert.equal((child[10] as typeof edited).message.content, "edited in memory");
						assert.deepEqual(child, read.entries);
						assert.notEqual(
							((await store.load("p")).entries[10] as typeof edited).message.content,
							"edited in memory",
							"the parent keeps its row",
						);
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"a parent replaced between the fork's read and its write is copied as read, never shared (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const made = parentEntries(60);
						await store.create(header("p"), made);
						const parent = await SessionManager.open(store, "p", CWD);
						// The same ids at the same seqs, each with other content: a fork that named the parent's rows now would
						// read the replacement, not the history it read.
						const replacement = made.map((entry) =>
							entry.type === "message" ? user(entry.id, entry.parentId, `replaced ${entry.id}`, 1) : entry,
						);
						let replaced = false;
						const { forks } = forksOf(store, {
							before: async () => {
								if (replaced) return;
								replaced = true;
								await store.replace("p", header("p"), replacement, { expectSeq: 60 });
							},
							after: () => {},
						});
						const child = await parent.captureFork(parent.getLeafId()!, { internal: true })();
						const id = child.getSessionId();
						assert.ok(replaced);
						const kept = forks[0]!.entries;
						assert.deepEqual(await segments(database, scope.prefix, id), [], "nothing is shared");
						assert.equal((await ownRows(database, scope.prefix, id)).length, kept.length);
						const loaded = (await store.load(id)).entries;
						assert.deepEqual(loaded, kept);
						assert.match(JSON.stringify(loaded[1]), /message 1 /, "the child holds the history it read");
						assert.match(JSON.stringify((await store.load("p")).entries[1]), /replaced m1/);
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"a tail branch and a clone of a session read in full share its rows too (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const made = parentEntries(PARENT_LENGTH);
						await store.create(header("p"), made);

						// The SDK's branch of what a resume at the leaf loads: the same entries a subagent's fork keeps.
						const branching = await SessionManager.open(store, "p", CWD);
						await branching.createBranchedSession(branching.getLeafId()!, { history: "tail" });
						const branch = branching.getSessionId();
						assert.deepEqual(
							(await ownRows(database, scope.prefix, branch)).map(([seq]) => seq),
							[LABEL_INDEX + 1, PARENT_LENGTH],
						);
						assert.equal((await segments(database, scope.prefix, branch)).length, 2);

						// A clone keeps every row as stored.
						const cloning = await SessionManager.open(store, "p", CWD);
						const clone = (await cloning.forkTo(CWD, store)).getSessionId();
						assert.deepEqual(await ownRows(database, scope.prefix, clone), []);
						assert.deepEqual(await segments(database, scope.prefix, clone), [["p", 1, PARENT_LENGTH, 0]]);
						assert.deepEqual((await store.load(clone)).entries, made);
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"a parent that appended its whole history in this process, never read back, shares it with its forks and clones, in the round trips of creating a fresh session (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const parent = await SessionManager.create(store, CWD);
						const id = parent.getSessionId();
						const ids: string[] = [];
						for (let index = 0; index < APPENDED; index++) {
							ids.push(await parent.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index }));
							// A label the fork drops and appends again: the entry after it is rewritten onto the one before.
							if (index === APPENDED / 2) await parent.appendLabelChange(ids[10]!, "kept");
						}
						const length = APPENDED + 1;
						const labelSeq = APPENDED / 2 + 2;
						const trips = countStorageRoundTrips(backend);
						try {
							await store.create(header("fresh"), [user("f1", null, "hello", 1)]);
							const freshTrips = trips.take();
							let forkTrips = 0;
							forksOf(store, {
								before: () => void trips.take(),
								after: () => {
									forkTrips = trips.take();
								},
							});

							const child = await parent.captureFork(parent.getLeafId()!, { internal: true })();
							const forked = child.getSessionId();
							const captureTrips = forkTrips;
							assert.deepEqual(
								(await ownRows(database, scope.prefix, forked)).map(([seq]) => seq),
								[labelSeq, length],
							);
							assert.deepEqual(await segments(database, scope.prefix, forked), [
								[id, 1, labelSeq - 1, 0],
								// The parent's label is at seq labelSeq, the rewritten entry after it at labelSeq + 1.
								[id, labelSeq + 2, length, labelSeq],
							]);

							// A clone of the live manager forks the rows it holds as it appended them.
							const clone = (await parent.forkTo(CWD, store)).getSessionId();
							const cloneTrips = forkTrips;
							assert.deepEqual(await ownRows(database, scope.prefix, clone), []);
							assert.deepEqual(await segments(database, scope.prefix, clone), [[id, 1, length, 0]]);
							const report = `captureFork ${captureTrips}, clone ${cloneTrips}, a fresh session ${freshTrips}`;
							console.info(`round trips after ${APPENDED} appends on ${backend.name}: ${report}`);
							assert.ok(captureTrips > 0 && captureTrips <= freshTrips, report);
							assert.ok(cloneTrips > 0 && cloneTrips <= freshTrips, report);

							// The parent goes on: what the fork and the clone hold stays as it was.
							const forkView = (await store.load(forked)).entries;
							const cloneView = (await store.load(clone)).entries;
							for (let index = 0; index < 10; index++)
								await parent.appendMessage({ role: "user", content: `later ${index}`, timestamp: index });
							assert.equal((await store.load(id)).entries.length, length + 10);
							assert.deepEqual((await store.load(forked)).entries, forkView);
							assert.deepEqual((await store.load(clone)).entries, cloneView);
							assert.deepEqual(cloneView, (await store.load(id)).entries.slice(0, length));
							assert.deepEqual((await SessionManager.open(store, forked, CWD)).getEntries(), child.getEntries());

							// A clone after those appends still shares the whole history: the generation did not change.
							const later = (await parent.forkTo(CWD, store)).getSessionId();
							assert.deepEqual(await ownRows(database, scope.prefix, later), []);
							assert.deepEqual(await segments(database, scope.prefix, later), [[id, 1, length + 10, 0]]);
						} finally {
							trips.restore();
						}
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"an appended entry edited in memory before a clone is stored by the clone, never shared (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const parent = await SessionManager.create(store, CWD);
						const id = parent.getSessionId();
						const ids: string[] = [];
						for (let index = 0; index < 30; index++)
							ids.push(await parent.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index }));
						const edited = parent.getEntry(ids[10]!) as SessionEntry & { message: { content: string } };
						edited.message.content = "edited in memory";

						const clone = (await parent.forkTo(CWD, store)).getSessionId();

						assert.deepEqual(await ownRows(database, scope.prefix, clone), [[11, ids[10]!]]);
						assert.deepEqual(await segments(database, scope.prefix, clone), [
							[id, 1, 10, 0],
							[id, 12, 30, 11],
						]);
						const view = (await store.load(clone)).entries;
						assert.equal((view[10] as typeof edited).message.content, "edited in memory");
						assert.equal(((await store.load(id)).entries[10] as typeof edited).message.content, "turn 10");
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"a store that saw shared history copies its forks on a database whose schema no longer has it (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const parent = await SessionManager.create(store, CWD);
						const id = parent.getSessionId();
						for (let index = 0; index < 20; index++)
							await parent.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
						// What a build before shared history reads: the fork's own transaction finds schema 2, whatever this
						// store saw before.
						const meta = renderStorageIdentifiers("sessions", SESSION_TABLES, scope.prefix).meta;
						await database.run(`UPDATE ${meta} SET schema_version = 2`);

						const forked = (await parent.captureFork(parent.getLeafId()!, { internal: true })()).getSessionId();
						const clone = (await parent.forkTo(CWD, store)).getSessionId();

						for (const child of [forked, clone]) {
							assert.deepEqual(await segments(database, scope.prefix, child), [], child);
							assert.equal((await ownRows(database, scope.prefix, child)).length, 20, child);
						}
						assert.deepEqual((await store.load(clone)).entries, (await store.load(id)).entries);
					}),
				SERVER_TIMEOUT_MS,
			);
			test(
				"a fork opens its child from what it wrote, as a reload of the child shows it, with no read of its own (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const { database, counts } = countingTransactions(await scope.connect());
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const parent = await richManager(store);
						const leaf = parent.getLeafId()!;

						const before = { ...counts };
						const child = await parent.captureFork(leaf, { internal: true })();
						assert.deepEqual(
							{ reads: counts.reads - before.reads, writes: counts.writes - before.writes },
							{ reads: 1, writes: 1 },
							"the fork's window read and its write, and nothing after",
						);
						const reloaded = await SessionManager.open(store, child.getSessionId(), CWD);
						assert.deepEqual(managerView(child), managerView(reloaded));
						assert.ok(child.getEntries().length > 0);
						for (const entry of child.getEntries())
							if (entry.type === "custom" && entry.customType === "atomic.tool-output") {
								const hash = (entry.data as { hash: string }).hash;
								assert.deepEqual(
									await store.getBlob(child.getSessionId(), hash),
									bytesOf(2 * SESSION_BLOB_CHUNK_BYTES + 99, 7),
								);
							}

						// The SDK's tail branch installs its child the same way.
						const branching = await SessionManager.open(store, parent.getSessionId(), CWD);
						await branching.createBranchedSession(leaf, { history: "tail" });
						assert.deepEqual(
							managerView(branching),
							managerView(await SessionManager.open(store, branching.getSessionId(), CWD)),
						);
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"a fork that keeps a receipt opens its child from the store, as a reload shows it (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						const parent = await SessionManager.create(store, CWD);
						const blob = await store.putBlob(parent.getSessionId(), bytesOf(100, 3));
						// A receipt larger than a stored row: the fork carries only its identifying fields.
						const receipt = await parent.appendCustomEntry("atomic.tool-output", {
							hash: blob.hash,
							toolCallId: "saved",
							bytes: blob.bytes,
							extra: "x".repeat(SESSION_ENTRY_CHUNK_BYTES + 1000),
						});
						await parent.appendCompaction("clear", null, 100, {
							strategy: "verbatim-lines",
							promptVersion: 7,
							parameters: { query: "clear" },
							form: "cleared",
							stats: {
								linesBefore: 1,
								linesDeleted: 1,
								linesKept: 0,
								rangeCount: 0,
								tokensBefore: 100,
								tokensAfter: 0,
								percentReduction: 100,
							},
						});
						await parent.appendMessage({
							role: "user",
							content: `Inspect tool-output://${blob.hash}`,
							timestamp: 1,
						});
						const { forks } = forksOf(store);

						const child = await parent.captureFork(parent.getLeafId()!, { internal: true })();

						assert.ok(
							forks[0]!.entries.some(
								(entry) => entry.id === receipt && !("extra" in ((entry as { data?: object }).data ?? {})),
							),
							"the fork wrote the receipt's stub",
						);
						const reloaded = await SessionManager.open(store, child.getSessionId(), CWD);
						assert.deepEqual(managerView(child), managerView(reloaded));
						const stored = (await store.load(child.getSessionId())).entries.find((entry) => entry.id === receipt);
						assert.equal(
							(stored as { data: { extra: string } }).data.extra.length,
							SESSION_ENTRY_CHUNK_BYTES + 1000,
						);
					}),
				SERVER_TIMEOUT_MS,
			);

			test(
				"a subagent fork reads nothing once it wrote its child, and 50 at once read once each (#6560)",
				() =>
					withBackendScope(backend, async (scope) => {
						const { database, counts } = countingTransactions(await scope.connect());
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						await enable(store);
						await store.create(header("p"), parentEntries(PARENT_LENGTH));
						const parent = await SessionManager.open(store, "p", CWD);
						const leaf = parent.getLeafId()!;
						const trips = countStorageRoundTrips(backend);
						try {
							await store.create(header("fresh"), [user("f1", null, "hello", 1)]);
							const freshTrips = trips.take();
							let windowTrips = 0;
							let forkTrips = 0;
							forksOf(store, {
								before: () => {
									windowTrips = trips.take();
								},
								after: () => {
									forkTrips = trips.take();
								},
							});
							await parent.captureFork(leaf, { internal: true })();
							// Once the child is written, the fork opens it from what it wrote: no read of it follows.
							const afterTrips = trips.take();
							const report = `window read ${windowTrips}, fork ${forkTrips}, after the fork ${afterTrips}, a fresh session ${freshTrips}`;
							console.info(`round trips of a captureFork on ${backend.name}: ${report}`);
							assert.equal(afterTrips, 0, report);
							assert.ok(forkTrips > 0 && forkTrips <= freshTrips, report);
						} finally {
							trips.restore();
						}

						const before = { ...counts };
						await Promise.all(Array.from({ length: 50 }, () => parent.captureFork(leaf, { internal: true })()));
						assert.deepEqual(
							{ reads: counts.reads - before.reads, writes: counts.writes - before.writes },
							{ reads: 50, writes: 50 },
						);
					}),
				SERVER_TIMEOUT_MS,
			);
		},
	);
}

describe("a fork opens its child from what it wrote in the other stores too (#6560)", () => {
	for (const kind of ["memory", "JSONL"] as const)
		test(`on a ${kind} store, the child a fork opens equals the child reloaded (#6560)`, async () => {
			const directory = makeTempDirectory("subagent-fork-share-");
			const store: SessionStore =
				kind === "memory"
					? new MemorySessionStore()
					: await JsonlSessionStore.open(directory, { exactDirectory: true });
			try {
				const parent = await richManager(store);
				const leaf = parent.getLeafId()!;
				const child = await parent.captureFork(leaf, { internal: true })();
				assert.deepEqual(
					managerView(child),
					managerView(await SessionManager.open(store, child.getSessionId(), CWD)),
				);
				const branching = await SessionManager.open(store, parent.getSessionId(), CWD);
				await branching.createBranchedSession(leaf, { history: "tail" });
				assert.deepEqual(
					managerView(branching),
					managerView(await SessionManager.open(store, branching.getSessionId(), CWD)),
				);
			} finally {
				await store.close();
				removeTempDirectory(directory);
			}
		});
});

/**
 * `database`, recording the SQL of each statement its write transactions run while `recording.on` is set. The
 * transactions run as they would, though through a wrapper, so their statements go one at a time.
 */
function recordingWrites(database: SqliteDatabase) {
	const recording = { on: false, statements: [] as string[] };
	const wrapped = new Proxy(database, {
		get(target, key) {
			if (key === "transaction")
				return (callback: Parameters<SqliteDatabase["transaction"]>[0], options?: SqliteTransactionOptions) =>
					target.transaction(
						(tx) =>
							callback(
								new Proxy(tx, {
									get(inner, name) {
										const value = Reflect.get(inner, name, inner) as unknown;
										if (typeof value !== "function") return value;
										if (name !== "run" && name !== "exec" && name !== "get" && name !== "all")
											return value.bind(inner);
										return (sql: string, ...params: unknown[]) => {
											if (recording.on && options?.readOnly !== true) recording.statements.push(sql);
											return Reflect.apply(value, inner, [sql, ...params]);
										};
									},
								}),
							),
						options,
					);
			const value = Reflect.get(target, key, target) as unknown;
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return { database: wrapped, recording };
}

/**
 * Session "p" of `PARENT_LENGTH` entries, written by a store that closed before it noted them, as another process that
 * wrote it would have: what this process knows of the session is what it reads.
 */
async function writtenElsewhere(scope: { connect(): Promise<SqliteDatabase>; readonly prefix: string }) {
	const writer = await SqlSessionStore.open(await scope.connect(), { prefix: scope.prefix });
	await enable(writer);
	const made = parentEntries(PARENT_LENGTH);
	await writer.create(header("p"), made);
	await writer.close();
	return made;
}

for (const backend of storageBackends) {
	const name = backend.skipReason === undefined ? backend.name : `${backend.name} (skipped: ${backend.skipReason})`;
	describe.skipIf(backend.skipReason !== undefined)(`a reopened session's fork on ${name} (#6560)`, () => {
		test(
			"forkTo of a session reopened in full names every row of it, as stored (#6560)",
			() =>
				withBackendScope(backend, async (scope) => {
					const made = await writtenElsewhere(scope);
					const database = await scope.connect();
					const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
					const parent = await SessionManager.open(store, "p", CWD);
					assert.ok(parent.hasFullHistory());
					const clone = (await parent.forkTo(CWD, store)).getSessionId();
					assert.deepEqual(await ownRows(database, scope.prefix, clone), []);
					assert.deepEqual(await segments(database, scope.prefix, clone), [["p", 1, PARENT_LENGTH, 0]]);
					assert.deepEqual((await store.load(clone)).entries, made);
				}),
			SERVER_TIMEOUT_MS,
		);

		test(
			"forkTo of entries all edited in place stores them as create does, 64 rows a statement (#6560)",
			() =>
				withBackendScope(backend, async (scope) => {
					await writtenElsewhere(scope);
					const { database, recording } = recordingWrites(await scope.connect());
					const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
					const parent = await SessionManager.open(store, "p", CWD);
					const edited = parent.getEntries();
					for (const entry of edited) Object.assign(entry, { edited: true });
					recording.on = true;
					const clone = (await parent.forkTo(CWD, store)).getSessionId();
					recording.on = false;
					const entries = renderStorageIdentifiers("sessions", SESSION_TABLES, scope.prefix).entries;
					const inserts = recording.statements.filter((sql) => sql.startsWith(`INSERT INTO ${entries} (`));
					// 500 rows of about 300 bytes: seven inserts of 64 rows and one of 52, not one a row.
					assert.equal(inserts.length, 8, inserts.join("\n"));
					assert.ok(recording.statements.length <= 30, recording.statements.join("\n"));
					assert.equal((await ownRows(database, scope.prefix, clone)).length, PARENT_LENGTH);
					assert.deepEqual((await store.load(clone)).entries, edited);
				}),
			SERVER_TIMEOUT_MS,
		);

		test(
			"background fingerprinting of a loaded 25 MB entry yields, and its fork still shares it (#6560)",
			() =>
				withBackendScope(backend, async (scope) => {
					const fingerprints = timeFingerprintRuns();
					try {
						const writer = await SqlSessionStore.open(await scope.connect(), { prefix: scope.prefix });
						await enable(writer);
						const huge = `${Array.from({ length: 400_000 }, (_, i) => `row-${i} ${"x".repeat(52)}`).join("\n")}`;
						await writer.create(header("big"), [
							user("b1", null, "before", 1),
							user("b2", "b1", huge, 2),
							user("b3", "b2", "after", 3),
						]);
						await writer.close();
						const database = await scope.connect();
						const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
						// A load reads the entry whole, as a history:// read does; a resume leaves it in the store.
						const loaded = await store.load("big");
						const runs = await fingerprints.settled();
						assert.ok(runs.length > 0, "no background fingerprint run was timed");
						const longest = Math.max(0, ...runs);
						assert.ok(
							longest <= ONE_RUN_LIMIT_MS,
							`A fingerprint run took ${longest} ms (limit ${ONE_RUN_LIMIT_MS} ms) in ${runs.length} runs`,
						);
						const typical = typicalRunMs(runs);
						assert.ok(
							typical <= FINGERPRINT_RUN_BUDGET_MS,
							`Half the fingerprint's time went to runs of ${typical} ms or longer (budget ${FINGERPRINT_RUN_BUDGET_MS} ms) in ${runs.length} runs`,
						);
						const parent = await SessionManager.open(store, "big", CWD);
						const clone = (await parent.forkTo(CWD, store)).getSessionId();
						assert.deepEqual(await ownRows(database, scope.prefix, clone), []);
						assert.deepEqual(await segments(database, scope.prefix, clone), [["big", 1, 3, 0]]);
						assert.equal(loaded.entries.length, 3);
					} finally {
						fingerprints.stop();
					}
				}),
			SERVER_TIMEOUT_MS,
		);
	});
}
