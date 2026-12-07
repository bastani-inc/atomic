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

const isPreRequestEntry = (entry: SessionEntry): boolean =>
	(entry.type === "message" && entry.message.role === "system") ||
	(entry.type === "custom" && entry.customType === TOOL_DEACTIVATION_ENTRY_TYPE) ||
	(entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE);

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
		const hold = manager.holdTurnWrites(isPreRequestEntry);

		let deactivationCommitted = false;
		const sysId = await hold.withCallbacks({}, () =>
			manager.appendMessage({ role: "system", content: "prompt update", timestamp: 1 }),
		);
		await hold.withCallbacks(
			{
				onCommit: () => {
					deactivationCommitted = true;
				},
			},
			() => manager.appendCustomEntry(TOOL_DEACTIVATION_ENTRY_TYPE, { tools: ["bash"] }),
		);

		assert.equal(store.appends.length, 0, "staged entries stay buffered until a flushing append or flush");
		assert.equal(deactivationCommitted, false, "commit callback waits for the store write");
		assert.equal(manager.getLeafId() !== null, true);
		assert.equal(manager.getEntry(sysId)?.type, "message");
		assert.equal(manager.getEntrySeq(sysId), 1);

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

	it("leaves a clean pre-turn prefix in the store when the process stops before flush", async () => {
		const store = new FaultingCountingStore();
		const manager = await SessionManager.create(store, "/project");
		const firstId = await manager.appendMessage({ role: "user", content: "before crash", timestamp: 1 });
		manager.holdTurnWrites(isPreRequestEntry);
		await manager.appendMessage({ role: "system", content: "unflushed update", timestamp: 2 });

		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.equal(reopened.getEntries().length, 1);
		assert.equal(reopened.getLeafId(), firstId);
	});

	it("rolls back staged entries cleanly on ENOSPC so memory matches the store and a later write succeeds", async () => {
		const store = new FaultingCountingStore();
		const manager = await SessionManager.create(store, "/project");
		const baseId = await manager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		const hold = manager.holdTurnWrites(isPreRequestEntry);

		let rolledBackError: unknown;
		const sysId = await hold.withCallbacks(
			{
				onRollback: (error) => {
					rolledBackError = error;
				},
			},
			() => manager.appendMessage({ role: "system", content: "prompt update", timestamp: 2 }),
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
		const hold = manager.holdTurnWrites(isPreRequestEntry);

		let committed = 0;
		let rolledBack = 0;
		const sysId = await hold.withCallbacks(
			{
				onCommit: () => {
					committed += 1;
				},
				onRollback: () => {
					rolledBack += 1;
				},
			},
			() => manager.appendMessage({ role: "system", content: "prompt update", timestamp: 2 }),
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
		const hold = manager.holdTurnWrites(isPreRequestEntry);

		const sysId = await manager.appendMessage({ role: "system", content: "update before branch", timestamp: 2 });
		assert.equal(store.appends.length, 1);

		await manager.branch(firstId);
		assert.equal(store.appends.length, 2, "branch flushed staged entry before moving the leaf");
		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.ok(reopened.getEntry(sysId), "flushed entry survived the branch mutation");
		await hold.flush();
	});

	it("commits the prompt system update and user message in one store write before public message_end:user and provider request", async () => {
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
		let userSavedAtPublicEnd = false;
		let systemSavedAtPublicEnd = false;

		harness.session.subscribe((event) => {
			if (event.type === "message_start" || event.type === "message_end") {
				observed.push(`${event.type}:${event.message.role}`);
				if (event.type === "message_end" && event.message.role === "user") {
					const storedEntries = store.appends.flatMap((call) => call.types);
					systemSavedAtPublicEnd = storedEntries.filter((type) => type === "message").length >= 2;
					const receipt = harness.session.entryReceipt(event.message);
					userSavedAtPublicEnd =
						receipt !== undefined && store.appends.some((call) => call.ids.includes(receipt.entryId));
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
		assert.equal(systemSavedAtPublicEnd, true, "system update is committed before public message_end:user");
		assert.equal(userSavedAtPublicEnd, true, "user message is durably committed before public message_end:user");
		assert.deepEqual(observed.slice(0, 4), [
			"message_start:system",
			"message_end:system",
			"message_start:user",
			"message_end:user",
		]);
		const reopened = await SessionManager.open(store, sessionManager.getSessionId(), "/project");
		assert.deepEqual(stripped(reopened.getEntries()), stripped(sessionManager.getEntries()));
	});

	it("batches a burst of consumed hidden protected reconciliations into one store write before the next provider request", async () => {
		const store = new FaultingCountingStore();
		const sessionManager = await SessionManager.create(store, "/project");
		const harness = await createHarness({ sessionManager });
		harnesses.push(harness);

		const BURST = 8;
		let reconWritesBeforeSecondRequest = -1;
		let maxReconsInOneWrite = 0;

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

	it("rolls back all staged hidden reconciliations and sends no provider request when a peer conflicts before flush", async () => {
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
