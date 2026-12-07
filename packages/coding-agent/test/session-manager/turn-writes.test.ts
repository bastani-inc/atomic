import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, describe, it } from "vitest";
import { PROTECTED_RECONCILIATION_CUSTOM_TYPE } from "../../src/core/agent-session-persistent-custom-messages.js";
import { SessionManager } from "../../src/core/session-manager.js";
import type { SessionEntry } from "../../src/core/session-manager-types.js";
import { StorageTransientError } from "../../src/core/storage/errors.js";
import { openNodeSqliteDatabase } from "../../src/core/storage/node-sqlite.js";
import { MemorySessionStore } from "../../src/core/storage/session/memory-session-store.js";
import { SqlSessionStore } from "../../src/core/storage/session/sql-session-store.js";
import type { SessionWriteOptions } from "../../src/core/storage/session/types.js";
import { TOOL_DEACTIVATION_ENTRY_TYPE } from "../../src/core/tool-deactivation.js";
import { createHarness, type Harness } from "../suite/harness.js";

class FaultingCountingStore extends MemorySessionStore {
	readonly appends: {
		readonly sessionId: string;
		readonly types: readonly string[];
		readonly ids: readonly string[];
	}[] = [];
	failNext: Error | undefined;
	commitThenThrowNext: Error | undefined;

	override async append(sessionId: string, entries: readonly SessionEntry[], options: SessionWriteOptions) {
		if (this.failNext) {
			const error = this.failNext;
			this.failNext = undefined;
			throw error;
		}
		if (this.commitThenThrowNext) {
			const error = this.commitThenThrowNext;
			this.commitThenThrowNext = undefined;
			await super.append(sessionId, entries, options);
			this.appends.push({
				sessionId,
				types: entries.map((entry) => entry.type),
				ids: entries.map((entry) => entry.id),
			});
			throw error;
		}
		const result = await super.append(sessionId, entries, options);
		this.appends.push({
			sessionId,
			types: entries.map((entry) => entry.type),
			ids: entries.map((entry) => entry.id),
		});
		return result;
	}
}

const stripped = (entries: readonly SessionEntry[]) =>
	JSON.parse(JSON.stringify(entries.map(({ timestamp: _t, ...rest }) => rest)));

const harnesses: Harness[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	while (cleanups.length > 0) await cleanups.pop()?.();
});

describe("SessionManager.holdTurnWrites and pre-request batching (#7133)", () => {
	it("writes staged system and deactivation entries with the following user message in one store append", async () => {
		const store = new FaultingCountingStore();
		const manager = await SessionManager.create(store, "/project");
		const hold = manager.holdTurnWrites();

		let deactivationCommitted = false;
		const stagedSys = await hold.stageSystemMessage(
			{ role: "system", content: "prompt update", timestamp: 1 },
			undefined,
			{},
		);
		const stagedDeact = await hold.stageCustomEntry(
			TOOL_DEACTIVATION_ENTRY_TYPE,
			{ tools: ["bash"] },
			{
				onCommit: () => {
					deactivationCommitted = true;
				},
			},
		);

		assert.equal(stagedSys.staged, true);
		assert.equal(stagedDeact.staged, true);
		assert.equal(store.appends.length, 0, "staged entries stay buffered until a flushing append or flush");
		assert.equal(deactivationCommitted, false, "commit callback waits for the store write");
		assert.equal(manager.getLeafId() !== null, true);
		assert.equal(manager.getEntry(stagedSys.entryId)?.type, "message");
		assert.equal(manager.getLastSeq(), 0, "durable lastSeq does not advance before store commit");

		const userId = await manager.appendMessage({ role: "user", content: "run task", timestamp: 2 });
		assert.equal(deactivationCommitted, true, "commit callback ran once the combined write succeeded");
		assert.deepEqual(
			store.appends.map((call) => call.types),
			[["message", "custom", "message"]],
		);
		assert.equal(manager.getEntrySeq(userId), 3);
		assert.equal(manager.getLastSeq(), 3);

		await hold.flush();
		assert.equal(store.appends.length, 1, "flush after empty hold performs no extra store write");

		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.deepEqual(stripped(reopened.getEntries()), stripped(manager.getEntries()));
		assert.equal(reopened.getLeafId(), userId);
	});

	it("a flush of a hold that staged nothing doesn't wait for the session's other saves, so the request isn't held back", async () => {
		class GatedStore extends MemorySessionStore {
			gate: Promise<void> | undefined;
			override async append(sessionId: string, entries: readonly SessionEntry[], options: SessionWriteOptions) {
				await this.gate;
				return super.append(sessionId, entries, options);
			}
		}
		const store = new GatedStore();
		const manager = await SessionManager.create(store, "/project");
		await manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
		const hold = manager.holdTurnWrites();
		// Another save of the session, such as a subagent's record, is still on its way to a slow store.
		const released = Promise.withResolvers<void>();
		store.gate = released.promise;
		const other = manager.appendCustomEntry("subagent-child", { state: "terminal" });
		const timer = Promise.withResolvers<"timed out">();
		const timeout = setTimeout(() => timer.resolve("timed out"), 2_000);
		try {
			const first = await Promise.race([hold.flush().then(() => "flushed" as const), timer.promise]);
			assert.equal(first, "flushed", "the flush waited for a save it had nothing to do with");
		} finally {
			clearTimeout(timeout);
			released.resolve();
		}
		const otherId = await other;
		assert.ok(manager.getEntries().some((entry) => entry.id === otherId));
	});

	it("leaves a clean pre-turn prefix in the store when the process stops before flush", async () => {
		const store = new FaultingCountingStore();
		const manager = await SessionManager.create(store, "/project");
		const firstId = await manager.appendMessage({ role: "user", content: "before crash", timestamp: 1 });
		const hold = manager.holdTurnWrites();
		await hold.stageSystemMessage({ role: "system", content: "unflushed update", timestamp: 2 }, undefined, {});

		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.equal(reopened.getEntries().length, 1);
		assert.equal(reopened.getLeafId(), firstId);
	});

	it("rolls back staged entries cleanly on ENOSPC so memory matches the store and a later write succeeds", async () => {
		const store = new FaultingCountingStore();
		const manager = await SessionManager.create(store, "/project");
		const baseId = await manager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		const hold = manager.holdTurnWrites();

		let rolledBackError: unknown;
		const { entryId: sysId } = await hold.stageSystemMessage(
			{ role: "system", content: "prompt update", timestamp: 2 },
			undefined,
			{
				onRollback: (error) => {
					rolledBackError = error;
				},
			},
		);
		assert.equal(manager.getEntry(sysId)?.type, "message");

		const diskFull = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		store.failNext = diskFull;
		await assert.rejects(
			() => manager.appendMessage({ role: "user", content: "blocked prompt", timestamp: 3 }),
			(error) => error === diskFull,
		);

		assert.equal(rolledBackError, diskFull);
		assert.equal(manager.getEntry(sysId), undefined, "rolled-back system entry leaves byId");
		assert.equal(manager.getEntrySeq(sysId), undefined, "rolled-back system entry leaves entrySeqs");
		assert.equal(manager.getLeafId(), baseId, "leaf returns to the last committed entry");
		assert.equal(manager.getEntries().length, 1, "memory matches the store after rollback");
		await hold.flush();

		const recoveredId = await manager.appendMessage({ role: "user", content: "after recovery", timestamp: 4 });
		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.equal(reopened.getLeafId(), recoveredId);
		assert.deepEqual(stripped(reopened.getEntries()), stripped(manager.getEntries()));
	});

	it("reconciles an unknown-outcome transient failure that committed without duplicating staged entries", async () => {
		const store = new FaultingCountingStore();
		const manager = await SessionManager.create(store, "/project");
		await manager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		const hold = manager.holdTurnWrites();

		let committed = 0;
		let rolledBack = 0;
		const { entryId: sysId } = await hold.stageSystemMessage(
			{ role: "system", content: "prompt update", timestamp: 2 },
			undefined,
			{
				onCommit: () => {
					committed += 1;
				},
				onRollback: () => {
					rolledBack += 1;
				},
			},
		);

		store.commitThenThrowNext = new StorageTransientError("connection dropped after commit", {
			outcome: "unknown",
		});
		const userId = await manager.appendMessage({ role: "user", content: "ambiguous prompt", timestamp: 3 });

		assert.equal(committed, 1);
		assert.equal(rolledBack, 0);
		assert.equal(manager.getEntries().length, 3, "no duplicate entries after unknown-outcome reconciliation");
		assert.deepEqual(
			manager.getEntries().map((entry) => entry.id),
			[manager.getEntries()[0]!.id, sysId, userId],
		);
		assert.equal(manager.getLeafId(), userId);
		assert.equal(manager.getLastSeq(), 3);
		await hold.flush();
	});

	it("flushes staged entries before a non-append mutation such as branch or newSession", async () => {
		const store = new FaultingCountingStore();
		const manager = await SessionManager.create(store, "/project");
		const firstId = await manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
		const hold = manager.holdTurnWrites();

		const { entryId: sysId } = await hold.stageSystemMessage(
			{ role: "system", content: "update before branch", timestamp: 2 },
			undefined,
			{},
		);
		assert.equal(store.appends.length, 1);

		await manager.branch(firstId);
		assert.equal(store.appends.length, 2, "branch flushed staged entry before moving the leaf");
		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.ok(reopened.getEntry(sysId), "flushed entry survived the branch mutation");
		await hold.flush();
	});

	it("commits direct appends with matching custom types before resolving or emitting entry_appended even while a turn hold is open", async () => {
		const store = new FaultingCountingStore();
		const sessionManager = await SessionManager.create(store, "/project");

		// Direct SessionManager appends never stage, even if their shape matches internal pre-request types.
		const hold = sessionManager.holdTurnWrites();
		const directDeactId = await sessionManager.appendCustomEntry(TOOL_DEACTIVATION_ENTRY_TYPE, { tools: ["read"] });
		assert.equal(
			store.appends.some((call) => call.ids.includes(directDeactId)),
			true,
			"direct appendCustomEntry commits before resolving even with a matching customType",
		);
		const directReconId = await sessionManager.appendCustomMessageEntry(
			PROTECTED_RECONCILIATION_CUSTOM_TYPE,
			"direct custom message",
			false,
		);
		assert.equal(
			store.appends.some((call) => call.ids.includes(directReconId)),
			true,
			"direct appendCustomMessageEntry commits before resolving even with a matching customType",
		);
		const directSystemId = await sessionManager.appendMessage({
			role: "system",
			content: "direct sys",
			timestamp: 1,
		});
		assert.equal(
			store.appends.some((call) => call.ids.includes(directSystemId)),
			true,
			"direct appendMessage(system) commits before resolving",
		);
		await hold.flush();

		// Extension atomic.appendEntry with matching customType inside an active turn commits before returning and before entry_appended fires.
		let extensionAckWasDurable = false;
		let entryAppendedWasDurable = false;
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [
				(atomic) => {
					atomic.on("message_start", async (event) => {
						if (event.message.role !== "user") return;
						await atomic.appendEntry(TOOL_DEACTIVATION_ENTRY_TYPE, { fromExtension: true });
						const lastId = sessionManager.getLeafId();
						extensionAckWasDurable = lastId !== null && store.appends.some((call) => call.ids.includes(lastId));
					});
				},
			],
		});
		harnesses.push(harness);
		harness.session.subscribe((event) => {
			if (event.type === "entry_appended" && event.entry.type === "custom") {
				entryAppendedWasDurable = store.appends.some((call) => call.ids.includes(event.entry.id));
			}
		});
		harness.setResponses([fauxAssistantMessage("ok")]);

		await harness.session.prompt("extension direct append");

		assert.equal(
			extensionAckWasDurable,
			true,
			"extension appendEntry with matching customType is stored before its promise resolves",
		);
		assert.equal(
			entryAppendedWasDurable,
			true,
			"extension entry_appended fires only after the entry is committed in the store",
		);

		// Visible-card admission while a turn hold is open commits before sendCustomMessage resolves.
		const holdForCard = sessionManager.holdTurnWrites();
		let cardCommittedBeforeReturn = false;
		await harness.session.sendCustomMessage(
			{ customType: "visible-card", content: "durable card", display: true },
			{ deliverAs: "steer", triggerTurn: false, persistWhenStreaming: true },
		);
		const cardEntries = sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "visible-card");
		cardCommittedBeforeReturn =
			cardEntries.length === 1 && store.appends.some((call) => call.ids.includes(cardEntries[0]!.id));
		await holdForCard.flush();
		assert.equal(
			cardCommittedBeforeReturn,
			true,
			"visible-card admission commits to store before resolving even while a turn hold is open",
		);
	});

	it("commits the prompt system update and user message in one store write before public message_end events, receipts, and provider request", async () => {
		const store = new FaultingCountingStore();
		const sessionManager = await SessionManager.create(store, "/project");
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [
				(atomic) => {
					atomic.on("message_start", () => {});
					atomic.on("message_end", () => {});
				},
			],
		});
		harnesses.push(harness);

		const observed: string[] = [];
		let savesBeforeRequest = -1;
		let systemReceiptAtPublicEnd: { readonly entryId: string; readonly seq: number } | undefined;
		let systemDurableAtPublicEnd = false;
		let systemLastSeqAtPublicEnd = -1;
		let userReceiptAtPublicEnd: { readonly entryId: string; readonly seq: number } | undefined;
		let userDurableAtPublicEnd = false;

		harness.session.subscribe((event) => {
			if (event.type === "message_start" || event.type === "message_end") {
				observed.push(`${event.type}:${event.message.role}`);
				if (event.type === "message_end" && event.message.role === "system") {
					systemReceiptAtPublicEnd = harness.session.entryReceipt(event.message);
					systemLastSeqAtPublicEnd = sessionManager.getLastSeq();
					systemDurableAtPublicEnd =
						systemReceiptAtPublicEnd !== undefined &&
						store.appends.some((call) => call.ids.includes(systemReceiptAtPublicEnd!.entryId));
				}
				if (event.type === "message_end" && event.message.role === "user") {
					userReceiptAtPublicEnd = harness.session.entryReceipt(event.message);
					userDurableAtPublicEnd =
						userReceiptAtPublicEnd !== undefined &&
						store.appends.some((call) => call.ids.includes(userReceiptAtPublicEnd!.entryId));
				}
			}
		});

		const setupAppends = store.appends.length;
		harness.setResponses([
			() => {
				savesBeforeRequest = store.appends.length - setupAppends;
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("hello");

		assert.equal(savesBeforeRequest, 1, "system update and user message share one store write before the request");
		assert.ok(systemReceiptAtPublicEnd, "public message_end:system carries a save receipt");
		assert.equal(
			systemDurableAtPublicEnd,
			true,
			"system update is durably stored before public message_end:system and its entryReceipt",
		);
		assert.ok(
			systemLastSeqAtPublicEnd >= systemReceiptAtPublicEnd.seq,
			"durable lastSeq has reached the system receipt sequence at public message_end:system",
		);
		assert.ok(userReceiptAtPublicEnd, "public message_end:user carries a save receipt");
		assert.equal(userDurableAtPublicEnd, true, "user message is durably committed before public message_end:user");
		assert.deepEqual(observed.slice(0, 4), [
			"message_start:system",
			"message_end:system",
			"message_start:user",
			"message_end:user",
		]);
		const reopened = await SessionManager.open(store, sessionManager.getSessionId(), "/project");
		assert.deepEqual(stripped(reopened.getEntries()), stripped(sessionManager.getEntries()));
	});

	it("withholds public message_end and entryReceipt for both system and user messages when the combined prompt write fails with ENOSPC", async () => {
		const store = new FaultingCountingStore();
		const sessionManager = await SessionManager.create(store, "/project");
		const harness = await createHarness({ sessionManager });
		harnesses.push(harness);

		const publicEnds: string[] = [];
		const advertisedReceipts: Array<{ role: string; receipt: ReturnType<typeof harness.session.entryReceipt> }> = [];
		let systemMessageRef: object | undefined;

		harness.session.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "system") {
				systemMessageRef = event.message;
				advertisedReceipts.push({ role: "start:system", receipt: harness.session.entryReceipt(event.message) });
			}
			if (event.type === "message_end") {
				publicEnds.push(event.message.role);
				advertisedReceipts.push({
					role: `end:${event.message.role}`,
					receipt: harness.session.entryReceipt(event.message),
				});
			}
		});

		store.failNext = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		harness.setResponses([fauxAssistantMessage("must not run")]);
		await harness.session.prompt("disk full prompt");

		assert.equal(harness.faux.state.callCount, 0, "provider request must not run after ENOSPC");
		assert.deepEqual(publicEnds, [], "neither system nor user emits public message_end when the batch fails");
		assert.ok(
			advertisedReceipts.every((item) => item.receipt === undefined),
			"no entryReceipt is ever exposed for uncommitted staged entries",
		);
		assert.ok(systemMessageRef, "system message started");
		assert.equal(
			harness.session.entryReceipt(systemMessageRef),
			undefined,
			"system message has no receipt after failed batch rollback",
		);
		assert.equal(sessionManager.getEntries().length, 0, "live session rolled back cleanly");
		const reopened = await SessionManager.open(store, sessionManager.getSessionId(), "/project");
		assert.equal(reopened.getEntries().length, 0, "reopened store has no uncommitted entries");

		// A later prompt after the disk condition clears saves and succeeds cleanly.
		harness.setResponses([fauxAssistantMessage("recovered")]);
		await harness.session.prompt("recovered prompt");
		assert.equal(harness.faux.state.callCount, 1);
		assert.deepEqual(publicEnds.slice(0, 2), ["system", "user"]);
	});

	it("batches a burst of consumed hidden protected reconciliations into one store write and publishes their message_end events only after commit", async () => {
		const store = new FaultingCountingStore();
		const sessionManager = await SessionManager.create(store, "/project");
		const harness = await createHarness({ sessionManager });
		harnesses.push(harness);

		const BURST = 8;
		let reconWritesBeforeSecondRequest = -1;
		let maxReconsInOneWrite = 0;
		const reconPublicEndDurability: boolean[] = [];

		harness.session.subscribe((event) => {
			if (
				event.type === "message_end" &&
				event.message.role === "custom" &&
				event.message.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE
			) {
				const committedRecons = store.appends.flatMap((call) =>
					call.ids.filter((id) => {
						const entry = sessionManager.getEntry(id);
						return entry?.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE;
					}),
				);
				reconPublicEndDurability.push(committedRecons.length === BURST);
			}
		});

		harness.setResponses([
			async () => {
				const pending = Array.from({ length: BURST }, (_, index) => ({
					customType: "test-progress",
					content: `update ${index}`,
					display: true,
				}));
				await harness.session.sendCustomMessages(pending, {
					deliverAs: "steer",
					triggerTurn: true,
					persistWhenStreaming: true,
				});
				return fauxAssistantMessage("first reply");
			},
			() => {
				const reconCalls = store.appends.filter((call) =>
					call.ids.some((id) => {
						const entry = sessionManager.getEntry(id);
						return entry?.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE;
					}),
				);
				reconWritesBeforeSecondRequest = reconCalls.length;
				maxReconsInOneWrite = Math.max(0, ...reconCalls.map((call) => call.ids.length));
				return fauxAssistantMessage("second reply");
			},
		]);

		await harness.session.prompt("start");

		assert.equal(harness.faux.state.callCount, 2);
		assert.equal(
			reconWritesBeforeSecondRequest,
			1,
			"all consumed hidden reconciliations in the turn commit in one store write",
		);
		assert.equal(maxReconsInOneWrite, BURST, "the single store write contains every reconciliation in the burst");
		assert.equal(
			reconPublicEndDurability.length,
			BURST,
			"each committed reconciliation publishes public message_end",
		);
		assert.ok(
			reconPublicEndDurability.every(Boolean),
			"every reconciliation public message_end fires strictly after the batch commits",
		);

		const reopened = await SessionManager.open(store, sessionManager.getSessionId(), "/project");
		const reconciled = reopened
			.getEntries()
			.filter(
				(entry) => entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE,
			);
		assert.equal(reconciled.length, BURST);
	});

	it("stops the run and rolls back staged prompt entries when another writer conflicts on the first prompt", async () => {
		const store = new FaultingCountingStore();
		const sessionManager = await SessionManager.create(store, "/project");
		const harness = await createHarness({ sessionManager });
		harnesses.push(harness);

		const peer = await SessionManager.open(store, sessionManager.getSessionId(), "/project");
		await peer.appendMessage({ role: "user", content: "peer entry", timestamp: 1 });

		harness.setResponses([fauxAssistantMessage("must not run")]);
		await harness.session.prompt("conflicting first prompt");

		assert.equal(harness.faux.state.callCount, 0, "provider request must not run after batch conflict");
		assert.ok(harness.session.getPersistenceFailure(), "persistence failure is recorded");
		assert.equal(harness.session.getUnsavedInput()?.messages.length, 1, "unsaved user input is retained");

		harness.session.refreshContext();
		assert.equal(
			harness.session.messages.some((message) => message.role === "system"),
			false,
			"rolled-back system entry does not remain in refreshed transcript",
		);
	});

	it("rolls back all staged hidden reconciliations, suppresses their public message_end, and sends no provider request when a peer conflicts before flush", async () => {
		const store = new FaultingCountingStore();
		const sessionManager = await SessionManager.create(store, "/project");
		let peerWrote = false;
		const harness = await createHarness({
			sessionManager,
			extensionFactories: [
				(atomic) => {
					atomic.on("message_end", async ({ message }) => {
						if (
							!peerWrote &&
							message.role === "custom" &&
							message.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE
						) {
							peerWrote = true;
							const peer = await SessionManager.open(store, sessionManager.getSessionId(), "/project");
							await peer.appendMessage({ role: "user", content: "peer conflict", timestamp: 99 });
						}
					});
				},
			],
		});
		harnesses.push(harness);

		let publicReconEnds = 0;
		harness.session.subscribe((event) => {
			if (
				event.type === "message_end" &&
				event.message.role === "custom" &&
				event.message.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE
			) {
				publicReconEnds += 1;
			}
		});

		const BURST = 5;
		harness.setResponses([
			async () => {
				const pending = Array.from({ length: BURST }, (_, index) => ({
					customType: "test-progress",
					content: `update ${index}`,
					display: true,
				}));
				await harness.session.sendCustomMessages(pending, {
					deliverAs: "steer",
					triggerTurn: true,
					persistWhenStreaming: true,
				});
				return fauxAssistantMessage("first reply");
			},
			fauxAssistantMessage("must not run"),
		]);

		await harness.session.prompt("start");

		assert.equal(harness.faux.state.callCount, 1, "no second request after reconciliation batch conflict");
		assert.equal(publicReconEnds, 0, "uncommitted reconciliations never emit public message_end");
		assert.ok(harness.session.getPersistenceFailure(), "reconciliation batch failure is recorded");
		const inMemoryRecons = sessionManager
			.getEntries()
			.filter(
				(entry) => entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE,
			);
		assert.equal(inMemoryRecons.length, 0, "rolled-back hidden reconciliations do not remain in memory");

		const reopened = await SessionManager.open(store, sessionManager.getSessionId(), "/project");
		const storedRecons = reopened
			.getEntries()
			.filter(
				(entry) => entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE,
			);
		assert.equal(storedRecons.length, 0, "no reconciliation committed to store on conflict");
		const storedCards = reopened
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "test-progress");
		assert.equal(storedCards.length, BURST, "all durable display cards remain pending in store for recovery");
	});

	it("commits batched system and user entries atomically on a real SQLite session store", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-turn-writes-sqlite-"));
		const dbPath = join(dir, "sessions.sqlite");
		const database = await openNodeSqliteDatabase(dbPath);
		const store = await SqlSessionStore.open(database);
		cleanups.push(async () => {
			await store.close();
			await database.close();
			rmSync(dir, { recursive: true, force: true });
		});

		const sessionManager = await SessionManager.create(store, dir);
		const appendCalls: string[][] = [];
		const originalAppend = store.append.bind(store);
		store.append = async (sessionId, entries, options) => {
			appendCalls.push(entries.map((entry) => entry.type));
			return originalAppend(sessionId, entries, options);
		};

		const harness = await createHarness({ sessionManager });
		harnesses.push(harness);
		const setupCalls = appendCalls.length;
		let promptCallsBeforeRequest = -1;
		harness.setResponses([
			() => {
				promptCallsBeforeRequest = appendCalls.length - setupCalls;
				return fauxAssistantMessage("sqlite done");
			},
		]);

		await harness.session.prompt("sqlite task");

		assert.equal(promptCallsBeforeRequest, 1, "SQLite store commits system and user in one transaction");
		assert.deepEqual(appendCalls[setupCalls], ["message", "message"]);
		const reopened = await SessionManager.open(store, sessionManager.getSessionId(), dir);
		assert.deepEqual(stripped(reopened.getEntries()), stripped(sessionManager.getEntries()));
	});
});
