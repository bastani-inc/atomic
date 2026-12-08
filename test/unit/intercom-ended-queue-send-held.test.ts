import assert from "node:assert/strict";
import { Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test, vi } from "vitest";
import type { SqliteDatabase, SqliteRow, SqliteValue } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import { DepartedChildren, type WakeSender } from "../../packages/intercom/broker/departed-children.js";
import {
	DurableEndedQueue,
	ENDED_QUEUE_LOAD_WAIT_MS,
	ENDED_QUEUE_OPEN_WAIT_ENV,
	ENDED_QUEUE_SEND_BUDGET_MS,
	ENDED_QUEUE_SEND_DEADLINE_MARGIN_MS,
	endedQueueRemainingMs,
} from "../../packages/intercom/broker/durable-ended-queue.js";
import {
	ENDED_QUEUE_LOCK_WAIT_MS,
	EndedChildQueueCommitUncertainError,
	EndedChildQueueDeadlineError,
	EndedChildWakeBudget,
} from "../../packages/intercom/broker/ended-child-wakes.js";
import { PendingSendRegistry } from "../../packages/intercom/broker/pending-send-registry.js";
import type { HeldSend } from "../../packages/intercom/broker/restoring-recipients.js";
import type { SendClientMessage } from "../../packages/intercom/broker/send-handler.js";
import {
	type EndedChildQueueStore,
	type EndedQueueEntry,
	openSqlEndedChildQueueStore,
} from "../../packages/intercom/broker/sql-ended-child-queue-store.js";
import { SEND_HOLD_MAX_EXTENSION_MS, SEND_RESPONSE_TIMEOUT_MS } from "../../packages/intercom/retry-policy.js";
import type { BrokerMessage } from "../../packages/intercom/types.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
});

function connectedClient() {
	const client = new IntercomClient();
	const outbound: Array<Record<string, unknown>> = [];
	const socket = new Socket();
	vi.spyOn(socket, "write").mockImplementation((data) => {
		assert.ok(Buffer.isBuffer(data));
		outbound.push(JSON.parse(data.subarray(4).toString("utf8")) as Record<string, unknown>);
		return true;
	});
	const internal = client as unknown as {
		socket: Socket;
		_sessionId: string;
		handleBrokerMessage(message: BrokerMessage): void;
	};
	internal.socket = socket;
	internal._sessionId = "sender";
	const receive = (message: BrokerMessage) => internal.handleBrokerMessage(message);
	return { client, socket, outbound, receive };
}

function queueEntry(messageId: string): EndedQueueEntry {
	return {
		messageId,
		ownerSessionId: "owner-1",
		ownerHost: "owner-host-1",
		childKey: "worker-1",
		child: {
			childName: "worker-1",
			group: "default",
			aliases: [],
			outcome: "completed",
			messages: "wake",
		},
		sender: {
			info: { id: "sender-1", name: "sender", cwd: "/repo", model: "test", pid: 1, startedAt: 1, lastActivity: 1 },
		},
		request: {
			type: "send",
			to: "worker-1",
			wakeEndedRecipient: true,
			message: { id: messageId, timestamp: 1, content: { text: "hello" } },
		},
		bytes: 64,
		queuedAt: 1,
	};
}

function wakeSender(): WakeSender {
	return {
		id: "sender-1",
		info: {
			id: "sender-1",
			name: "sender",
			cwd: "/repo",
			model: "test",
			pid: 1,
			startedAt: 1,
			lastActivity: 1,
			group: "default",
			groups: ["default"],
		},
		waker: { id: "sender-1", name: "sender" },
	};
}

function heldSend(messageId: string): HeldSend {
	return {
		socket: new Socket(),
		senderId: "sender-1",
		messageId,
		attemptId: `attempt-${messageId}`,
		clientMessage: {
			type: "send",
			to: "worker-1",
			wakeEndedRecipient: true,
			message: { id: messageId, timestamp: 1, content: { text: "hello" } },
		},
	};
}

test("server send budget stays strictly under SEND_RESPONSE_TIMEOUT_MS and endedQueueRemainingMs bounds every phase", () => {
	assert.equal(ENDED_QUEUE_SEND_BUDGET_MS, SEND_RESPONSE_TIMEOUT_MS - ENDED_QUEUE_SEND_DEADLINE_MARGIN_MS);
	assert.ok(ENDED_QUEUE_SEND_BUDGET_MS > 0 && ENDED_QUEUE_SEND_BUDGET_MS < SEND_RESPONSE_TIMEOUT_MS);
	assert.equal(endedQueueRemainingMs(10_000, 5_000, 1_000), 5_000);
	assert.equal(endedQueueRemainingMs(10_000, 60_000, 7_500), 2_500);
	assert.equal(endedQueueRemainingMs(10_000, 5_000, 10_000), 0);
	assert.equal(endedQueueRemainingMs(10_000, 5_000, 12_000), 0);
});

test("DurableEndedQueue.whenRestored, deferForTarget, and untilCounted respect min(phaseCap, remainingMs)", async () => {
	vi.useFakeTimers();
	const previous = process.env[ENDED_QUEUE_OPEN_WAIT_ENV];
	process.env[ENDED_QUEUE_OPEN_WAIT_ENV] = "60000";
	cleanups.push(() => {
		if (previous === undefined) delete process.env[ENDED_QUEUE_OPEN_WAIT_ENV];
		else process.env[ENDED_QUEUE_OPEN_WAIT_ENV] = previous;
	});

	let releaseLoad!: () => void;
	const loadGate = new Promise<void>((resolve) => {
		releaseLoad = resolve;
	});
	const neverCounted = new Promise<void>(() => {});
	const store: EndedChildQueueStore = {
		id: "store-deadline",
		targets: async () => ["worker-1"],
		load: async () => {
			await loadGate;
			return { rows: [], budget: [] };
		},
		counted: () => ({ child: 0, total: 0, counting: true }),
		whenCounted: () => neverCounted,
		add: async () => "added",
		remove: async () => {},
		dispatched: async () => {},
		fail: async () => {},
		setWake: async () => {},
		setOwnerAway: async () => {},
		rekeyOwner: async () => {},
		recordBudget: async () => {},
		close: async () => {},
	};

	let nowMs = 1_000;
	const queue = new DurableEndedQueue({
		openStore: async () => store,
		routingStarted: () => undefined,
		retireStore: () => {},
		budget: new EndedChildWakeBudget(),
		delivered: () => "unknown",
		log: () => {},
		now: () => nowMs,
	});
	cleanups.push(() => queue.close());

	await queue.decide(() => {});
	await Promise.resolve();

	// 1. whenRestored / deferForTarget expire at deadlineAt and remove callback so it does not double-run on load().
	let restoredRan = 0;
	let deadlineRan = 0;
	queue.whenRestored(
		() => {
			restoredRan += 1;
		},
		nowMs + 1_200,
		() => {
			deadlineRan += 1;
		},
	);
	let deferredRan = 0;
	let deferredDeadlineRan = 0;
	assert.equal(
		queue.deferForTarget(
			"worker-1",
			() => {
				deferredRan += 1;
			},
			nowMs + 1_500,
			() => {
				deferredDeadlineRan += 1;
			},
		),
		true,
	);

	nowMs += 1_200;
	await vi.advanceTimersByTimeAsync(1_200);
	assert.equal(deadlineRan, 1);
	assert.equal(restoredRan, 0);
	assert.equal(deferredDeadlineRan, 0);

	nowMs += 300;
	await vi.advanceTimersByTimeAsync(300);
	assert.equal(deferredDeadlineRan, 1);
	assert.equal(deferredRan, 0);

	// Completing load() later must not re-fire callbacks already released on deadline.
	releaseLoad();
	await queue.untilLoaded();
	assert.equal(restoredRan, 0);
	assert.equal(deferredRan, 0);

	// 2. untilCounted(deadlineAt) bounds a 60 s open-wait override to remaining time (2 s) and resolves at 0 when expired.
	let countDone = false;
	const waiting = queue.untilCounted(nowMs + 2_000).then(() => {
		countDone = true;
	});
	await vi.advanceTimersByTimeAsync(1_999);
	assert.equal(countDone, false);
	await vi.advanceTimersByTimeAsync(1);
	await waiting;
	assert.equal(countDone, true);

	// Already expired resolves immediately without waiting.
	let instantDone = false;
	await queue.untilCounted(nowMs - 10).then(() => {
		instantDone = true;
	});
	assert.equal(instantDone, true);
	assert.ok(ENDED_QUEUE_LOAD_WAIT_MS > 0);

	// 3. settledConfirmed fails closed ("retained") when store lacks removeConfirmed, and propagates tri-state outcomes.
	assert.equal(await queue.settledConfirmed("m-stub-no-confirm"), "retained");
	let removeConfirmedOutcome: "deleted" | "absent" | "retained" = "retained";
	const confirmStore: EndedChildQueueStore = {
		...store,
		removeConfirmed: async () => removeConfirmedOutcome,
	};
	const queue2 = new DurableEndedQueue({
		openStore: async () => confirmStore,
		routingStarted: () => undefined,
		retireStore: () => {},
		budget: new EndedChildWakeBudget(),
		delivered: () => "unknown",
		log: () => {},
		now: () => nowMs,
	});
	cleanups.push(() => queue2.close());
	await queue2.decide(() => {});
	assert.equal(await queue2.settledConfirmed("m-retained"), "retained");
	removeConfirmedOutcome = "deleted";
	assert.equal(await queue2.settledConfirmed("m-deleted"), "deleted");
	removeConfirmedOutcome = "absent";
	assert.equal(await queue2.settledConfirmed("m-absent"), "absent");
});

test("sql ended-child queue enforces lockWaitMs cap, rolls back pre-commit deadline expiry cleanly, and preserves FIFO writes", async () => {
	const dir = makeTempDirectory("ecq-store-deadline-");
	cleanups.push(() => removeTempDirectory(dir));
	const dbPath = join(dir, "queue.sqlite");
	const rawDb = await openNodeSqliteDatabase(dbPath);
	cleanups.push(() => rawDb.close());

	let delayInsertMessageId: string | undefined;
	let delayInsertMs = 0;
	let failAfterCommitMessageId: string | undefined;
	const recordedLockWaits: number[] = [];
	const wrappedDb: SqliteDatabase = {
		descriptor: rawDb.descriptor,
		exec: (sql) => rawDb.exec(sql),
		run: (sql, ...params) => rawDb.run(sql, ...params),
		get: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => rawDb.get<T>(sql, ...params),
		all: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => rawDb.all<T>(sql, ...params),
		transaction: async (callback, options) => {
			if (options?.lockWaitMs !== undefined) recordedLockWaits.push(options.lockWaitMs);
			let sawFailAfterCommit = false;
			const result = await rawDb.transaction(
				(tx) =>
					callback({
						exec: (sql) => tx.exec(sql),
						run: async (sql, ...params) => {
							if (
								delayInsertMessageId !== undefined &&
								sql.includes("INSERT INTO ") &&
								params[0] === delayInsertMessageId
							) {
								await new Promise<void>((resolve) => setTimeout(resolve, delayInsertMs));
							}
							if (
								failAfterCommitMessageId !== undefined &&
								sql.includes("INSERT INTO ") &&
								params[0] === failAfterCommitMessageId
							) {
								sawFailAfterCommit = true;
							}
							return tx.run(sql, ...params);
						},
						get: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
							tx.get<T>(sql, ...params),
						all: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
							tx.all<T>(sql, ...params),
					}),
				options,
			);
			// Simulate a shared-store adapter losing the commit acknowledgement AFTER persisting the row.
			if (sawFailAfterCommit) throw new Error("connection lost during commit acknowledgement");
			return result;
		},
		close: () => rawDb.close(),
	};

	const store = await openSqlEndedChildQueueStore(
		{ database: wrappedDb, prefix: "" },
		{ home: "local", holder: "h1", ownsDatabase: false },
	);
	cleanups.push(() => store.close());

	// 1. Already-expired deadline (before any write starts) rejects with retry-safe EndedChildQueueDeadlineError.
	await assert.rejects(
		() => store.add(queueEntry("m-already-expired"), undefined, performance.now() - 10),
		EndedChildQueueDeadlineError,
	);

	// 2. Write whose SQL execution crosses deadlineAt before outer COMMIT rolls back cleanly (zero committed rows)
	//    and reports retry-safe EndedChildQueueDeadlineError while preserving subsequent unexpired FIFO writes.
	delayInsertMessageId = "m-slow-expired";
	delayInsertMs = 80;
	const tightDeadline = performance.now() + 40;
	const roomyDeadline = performance.now() + 5_000;
	const [slowResult, nextResult] = await Promise.allSettled([
		store.add(queueEntry("m-slow-expired"), undefined, tightDeadline),
		store.add(queueEntry("m-valid-after"), undefined, roomyDeadline),
	]);
	assert.equal(slowResult.status, "rejected");
	assert.ok(slowResult.reason instanceof EndedChildQueueDeadlineError);
	assert.equal(nextResult.status, "fulfilled");
	assert.equal(nextResult.value, "added");

	// Verify lockWaitMs was capped strictly below ENDED_QUEUE_LOCK_WAIT_MS for the tight deadline.
	assert.ok(
		recordedLockWaits.some((wait) => wait > 0 && wait < ENDED_QUEUE_LOCK_WAIT_MS),
		`expected capped lockWaitMs < ${ENDED_QUEUE_LOCK_WAIT_MS}, got ${JSON.stringify(recordedLockWaits)}`,
	);

	// 3. Lost commit acknowledgement after persisting must reject with EndedChildQueueCommitUncertainError (never retry-safe)
	//    and must NOT poison brokenUntil for subsequent writes.
	delayInsertMessageId = undefined;
	failAfterCommitMessageId = "m-lost-ack";
	await assert.rejects(
		() => store.add(queueEntry("m-lost-ack"), undefined, performance.now() + 5_000),
		EndedChildQueueCommitUncertainError,
	);
	failAfterCommitMessageId = undefined;
	assert.equal(await store.add(queueEntry("m-after-lost-ack"), undefined, performance.now() + 5_000), "added");

	const rows = await rawDb.all<{ message_id: string }>(
		"SELECT message_id FROM intercom_ended_child_queue ORDER BY seq",
	);
	assert.deepEqual(
		rows.map((r) => r.message_id),
		["m-valid-after", "m-lost-ack", "m-after-lost-ack"],
		"mid-write rollback leaves zero committed rows, lost-ack row stayed committed, and subsequent writes are not poisoned",
	);
});

test("a short deadline-capped lock wait that times out fails only that send as EndedChildQueueDeadlineError without tripping brokenUntil for later writes", async () => {
	const dir = makeTempDirectory("ecq-short-lock-");
	cleanups.push(() => removeTempDirectory(dir));
	const dbPath = join(dir, "queue.sqlite");
	const database = await openNodeSqliteDatabase(dbPath);
	cleanups.push(() => database.close());
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "h1", ownsDatabase: false },
	);
	cleanups.push(() => store.close());

	// Another connection holds BEGIN IMMEDIATE for 400 ms (ordinary contention well under 5 s lock wait).
	const other = new DatabaseSync(dbPath);
	other.exec("PRAGMA busy_timeout = 0");
	other.exec("BEGIN IMMEDIATE");
	const released = new Promise<void>((resolve) =>
		setTimeout(() => {
			other.exec("COMMIT");
			other.close();
			resolve();
		}, 400),
	);

	// A send with only 100 ms remaining fails with pre-write EndedChildQueueDeadlineError.
	await assert.rejects(
		() => store.add(queueEntry("m-short-lock-late"), undefined, performance.now() + 100),
		EndedChildQueueDeadlineError,
	);
	await released;

	// Immediately after release, both ordinary and fresh deadline-bounded writes must succeed (no 5 s brokenUntil trip).
	assert.equal(await store.add(queueEntry("m-ordinary-after-short-lock")), "added");
	assert.equal(await store.add(queueEntry("m-roomy-after-short-lock"), undefined, performance.now() + 5_000), "added");
});

test("removeConfirmed returns tri-state deleted/absent/retained and catches holder-scoped no-op deletes", async () => {
	const dir = makeTempDirectory("ecq-remove-confirmed-");
	cleanups.push(() => removeTempDirectory(dir));
	const dbPath = join(dir, "queue.sqlite");
	const database = await openNodeSqliteDatabase(dbPath);
	cleanups.push(() => database.close());

	const earlierHolder = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "holder-1", ownsDatabase: false },
	);
	cleanups.push(() => earlierHolder.close());
	assert.equal(await earlierHolder.add(queueEntry("m-owned-by-h1")), "added");

	// Non-existent row returns "absent".
	assert.equal(await earlierHolder.removeConfirmed?.("m-never-existed"), "absent");

	// A second holder opens WITHOUT having completed takeOver yet; its duplicate add resolves "duplicate" and its
	// holder-scoped removeConfirmed sees changes=0 while holder-1's row still exists -> "retained".
	const laterHolder = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "holder-2", ownsDatabase: false },
	);
	cleanups.push(() => laterHolder.close());
	assert.equal(await laterHolder.add(queueEntry("m-owned-by-h1")), "duplicate");
	assert.equal(
		await laterHolder.removeConfirmed?.("m-owned-by-h1"),
		"retained",
		"resolved no-op delete that left earlier holder's row behind must return retained",
	);

	// Deleting under the actual holder removes the row -> "deleted", and a second check returns "absent".
	assert.equal(await earlierHolder.removeConfirmed?.("m-owned-by-h1"), "deleted");
	assert.equal(await earlierHolder.removeConfirmed?.("m-owned-by-h1"), "absent");

	// A one-shot failure on RELEASE SAVEPOINT that rolls back the savepoint must NOT report "deleted" (must return "retained").
	assert.equal(await earlierHolder.add(queueEntry("m-release-fail")), "added");
	let failNextRelease = true;
	const wrappedForReleaseFail: SqliteDatabase = {
		descriptor: database.descriptor,
		exec: (sql) => database.exec(sql),
		run: (sql, ...params) => database.run(sql, ...params),
		get: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => database.get<T>(sql, ...params),
		all: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => database.all<T>(sql, ...params),
		transaction: (callback, options) =>
			database.transaction(
				(tx) =>
					callback({
						exec: async (sql) => {
							if (failNextRelease && sql.startsWith("RELEASE SAVEPOINT")) {
								failNextRelease = false;
								throw new Error("simulated release savepoint failure");
							}
							return tx.exec(sql);
						},
						run: (sql, ...params) => tx.run(sql, ...params),
						get: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
							tx.get<T>(sql, ...params),
						all: <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
							tx.all<T>(sql, ...params),
					}),
				options,
			),
		close: () => database.close(),
	};
	const releaseFailHolder = await openSqlEndedChildQueueStore(
		{ database: wrappedForReleaseFail, prefix: "" },
		{ home: "local", holder: "holder-1", ownsDatabase: false },
	);
	cleanups.push(() => releaseFailHolder.close());
	assert.equal(
		await releaseFailHolder.removeConfirmed?.("m-release-fail"),
		"retained",
		"rolled-back RELEASE SAVEPOINT failure must return retained, never deleted",
	);
	assert.ok(
		(await database.get(
			"SELECT 1 AS found FROM intercom_ended_child_queue WHERE message_id = ?",
			"m-release-fail",
		)) !== undefined,
		"row must remain present after savepoint rollback",
	);
});

test("DepartedChildren.admitWake with deadlineAt keeps tentative durable rows invisible until commit, fails closed on storage-only duplicates, and binds post-commit live delivery to exact sessionId", async () => {
	let resolveWrite!: (value: "added" | "duplicate") => void;
	let rejectWrite!: (error: Error) => void;
	let nextWrite = new Promise<"added" | "duplicate">((res, rej) => {
		resolveWrite = res;
		rejectWrite = rej;
	});
	const departed = new DepartedChildren(() => {}, undefined, undefined, undefined, {
		failed: () => {},
		ownerLive: () => true,
		journal: {
			queued: () => nextWrite,
			wake: () => {},
			ownerAway: () => {},
			rekeyOwner: () => {},
		},
	});
	departed.mark("owner-1", [
		{ childName: "worker-1", group: "default", aliases: [], outcome: "completed", messages: "wake" },
	]);

	// 1. While commit is pending, row is invisible to registered() drain, duplicate checks, and wakes.
	const held1 = heldSend("m-tentative-1");
	const adm1 = departed.admitWake("worker-1", wakeSender(), held1, false, false, performance.now() + 5_000);
	assert.equal(adm1.kind, "committing");
	assert.equal(departed.heldSendCount, 0, "uncommitted row is not in departure.queued");

	// Rolling back before commit leaves zero queued entries and zero wakes.
	rejectWrite(new EndedChildQueueDeadlineError());
	await assert.rejects(() => adm1.kept, EndedChildQueueDeadlineError);
	assert.equal(departed.heldSendCount, 0);

	// 1b. Storage-only "duplicate" (same-holder collision or foreign-holder row not in queuedIds) MUST fail closed with
	//     EndedChildQueueCommitUncertainError without entering commitDurableWake or touching any existing row.
	nextWrite = new Promise<"added" | "duplicate">((res, rej) => {
		resolveWrite = res;
		rejectWrite = rej;
	});
	const heldDup = heldSend("m-storage-only-dup");
	const admDup = departed.admitWake("worker-1", wakeSender(), heldDup, false, false, performance.now() + 5_000);
	assert.equal(admDup.kind, "committing");
	resolveWrite("duplicate");
	await assert.rejects(() => admDup.kept, EndedChildQueueCommitUncertainError);
	assert.equal(departed.heldSendCount, 0, "storage-only duplicate must not enter departure.queued");

	// 2. When exact authenticated child registers while commit is in flight, post-commit outcome carries exact sessionId.
	nextWrite = new Promise<"added" | "duplicate">((res, rej) => {
		resolveWrite = res;
		rejectWrite = rej;
	});
	const held2 = heldSend("m-exact-reg-2");
	const adm2 = departed.admitWake("worker-1", wakeSender(), held2, false, false, performance.now() + 5_000);
	assert.equal(adm2.kind, "committing");
	departed.registered("worker-1", new Set(["default"]), "owner-1", "exact-child-session-42");
	resolveWrite("added");
	assert.deepEqual(await adm2.kept, {
		status: "child_live",
		childName: "worker-1",
		targetSessionId: "exact-child-session-42",
	});

	// 3. When departure is removed WITHOUT child registration (holdEnded gone / owner ended / supersede), post-commit
	//    outcome MUST be "gone" (never "child_live", preventing same-name re-resolution hijack).
	departed.mark("owner-1", [
		{ childName: "worker-1", group: "default", aliases: [], outcome: "completed", messages: "wake" },
	]);
	nextWrite = new Promise<"added" | "duplicate">((res, rej) => {
		resolveWrite = res;
		rejectWrite = rej;
	});
	const held3 = heldSend("m-removed-gone-3");
	const adm3 = departed.admitWake("worker-1", wakeSender(), held3, false, false, performance.now() + 5_000);
	assert.equal(adm3.kind, "committing");
	departed.holdEnded("owner-1", "worker-1", { gone: "session was permanently removed" });
	resolveWrite("added");
	assert.deepEqual(await adm3.kept, {
		status: "gone",
		reason: "session was permanently removed",
	});

	// 4. Normal commit succeeds, makes row visible, and returns wake.
	departed.mark("owner-1", [
		{ childName: "worker-1", group: "default", aliases: [], outcome: "completed", messages: "wake" },
	]);
	nextWrite = new Promise<"added" | "duplicate">((res, rej) => {
		resolveWrite = res;
		rejectWrite = rej;
	});
	const held4 = heldSend("m-commit-4");
	const adm4 = departed.admitWake("worker-1", wakeSender(), held4, false, false, performance.now() + 5_000);
	assert.equal(adm4.kind, "committing");
	resolveWrite("added");
	const outcome = await adm4.kept;
	assert.equal(outcome.status, "queued");
	assert.ok(outcome.wake !== undefined, "owner wake emitted strictly after commit");

	// 5. In-memory queuedIds duplicate check: exact same logical retry returns duplicate:true, while a different sender,
	//    destination, or payload reusing the same messageId fails closed as "conflict".
	assert.deepEqual(departed.admitWake("worker-1", wakeSender(), heldSend("m-commit-4")), {
		kind: "queued",
		target: "resuming subagent",
		duplicate: true,
	});
	departed.mark("owner-1", [
		{ childName: "worker-2", group: "default", aliases: [], outcome: "completed", messages: "wake" },
	]);
	const collidingDest = {
		...heldSend("m-commit-4"),
		clientMessage: { ...heldSend("m-commit-4").clientMessage, to: "worker-2" },
	};
	const conflictDest = departed.admitWake("worker-2", wakeSender(), collidingDest);
	assert.equal(conflictDest.kind, "conflict", "different destination reusing queued messageId must conflict");
	const collidingPayload = {
		...heldSend("m-commit-4"),
		clientMessage: {
			...heldSend("m-commit-4").clientMessage,
			message: { id: "m-commit-4", timestamp: 2, content: { text: "different payload" } },
		},
	};
	const conflictPayload = departed.admitWake("worker-1", wakeSender(), collidingPayload);
	assert.equal(conflictPayload.kind, "conflict", "different payload reusing queued messageId must conflict");

	// 6. Synchronous exception during post-commit finalization (e.g. journal.wake throws after store.add committed)
	//    must wrap in EndedChildQueueCommitUncertainError (fail closed as unknown, never retryable "not queued").
	const throwingDeparted = new DepartedChildren(() => {}, undefined, undefined, undefined, {
		failed: () => {},
		ownerLive: () => true,
		journal: {
			queued: async () => "added",
			wake: () => {
				throw new Error("simulated post-commit journal.wake failure");
			},
			ownerAway: () => {},
			rekeyOwner: () => {},
		},
	});
	throwingDeparted.mark("owner-1", [
		{ childName: "worker-1", group: "default", aliases: [], outcome: "completed", messages: "wake" },
	]);
	const admThrow = throwingDeparted.admitWake(
		"worker-1",
		wakeSender(),
		heldSend("m-post-commit-throw"),
		false,
		false,
		performance.now() + 5_000,
	);
	assert.equal(admThrow.kind, "committing");
	await assert.rejects(() => admThrow.kept, EndedChildQueueCommitUncertainError);

	assert.deepEqual(
		departed.registered("worker-1", new Set(["default"]), "owner-1", "child-sess-99").map((h) => h.messageId),
		["m-commit-4"],
	);
});

test("PendingSendRegistry and IntercomClient enforce an absolute deadline from send start against delayed, repeated, or oversized send_held frames", async () => {
	vi.useFakeTimers();
	let nowMs = 1_000;
	const registry = new PendingSendRegistry(undefined, undefined, Date.now, () => nowMs);
	const { attempt } = registry.acquire("m-cap", "sig-1", 10_000, 20_000);
	const outcome = attempt.promise.then(
		() => "resolved",
		(error: Error) => error.message,
	);

	nowMs += 9_000;
	await vi.advanceTimersByTimeAsync(9_000);
	assert.equal(registry.extend("m-cap", attempt.attemptId, 25_000), true);

	nowMs += 11_000;
	await vi.advanceTimersByTimeAsync(11_000);
	assert.equal(registry.extend("m-cap", attempt.attemptId, 25_000), true);
	nowMs += 9_000;
	await vi.advanceTimersByTimeAsync(9_000);
	assert.equal(registry.extend("m-cap", attempt.attemptId, 25_000), true);

	nowMs += 999;
	await vi.advanceTimersByTimeAsync(999);
	assert.equal(registry.extend("m-cap", attempt.attemptId, 25_000), true);
	nowMs += 1;
	await vi.advanceTimersByTimeAsync(1);
	assert.equal(await outcome, "Send timeout");

	const { client, outbound, receive } = connectedClient();
	const clientOutcome = client
		.send("worker-1", { text: "oversized", messageId: "msg-over", wakeEndedRecipient: true })
		.then(
			() => "resolved",
			(error: Error) => error.message,
		);
	const attemptId = (outbound[0] as SendClientMessage).attemptId as string;
	receive({ type: "send_held", messageId: "msg-over", attemptId, timeoutMs: 2_147_483_647 });
	await vi.advanceTimersByTimeAsync(SEND_RESPONSE_TIMEOUT_MS + SEND_HOLD_MAX_EXTENSION_MS - 1);
	const answerHealthChecks = setInterval(() => {
		for (const frame of outbound.splice(0)) {
			if (frame.type === "list_groups" && typeof frame.requestId === "string") {
				receive({ type: "groups", requestId: frame.requestId, groups: [] });
			}
		}
	}, 100);
	cleanups.push(() => clearInterval(answerHealthChecks));
	await vi.advanceTimersByTimeAsync(500);
	assert.equal(await clientOutcome, "Send timeout");
});
