import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import {
	openNodeSqliteDatabase,
	type SqliteDatabase,
	type SqliteExecutor,
	type SqliteRow,
	type SqliteValue,
} from "@bastani/atomic/storage";
import { afterEach, beforeEach, test, vi } from "vitest";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import { createMessageReader, writeMessage } from "../../packages/intercom/broker/framing.js";
import {
	LOCAL_RETRY_LOOKUP_BOUND_MS,
	MULTI_NODE_OUTCOME_POLL_INTERVAL_MS,
	OFFLINE_SESSION_TARGET,
	PRESENCE_REGISTRATION_BOUND_MS,
	readSharedStorageSetting,
	resolveMultiNodeStartup,
} from "../../packages/intercom/broker/multinode-router.js";
import {
	BROKER_LEASE_RENEW_INTERVAL_MS,
	type IntercomBrokerStateOptions,
} from "../../packages/intercom/broker/multinode-state-store.js";
import {
	resolveBrokerStateSource,
	type SharedDatabaseSource,
} from "../../packages/intercom/broker/open-broker-state.js";
import { getBrokerSocketPath } from "../../packages/intercom/broker/paths.js";
import { RESTORING_RECIPIENT_HOLD_MS } from "../../packages/intercom/broker/restoring-recipients.js";
import {
	type BrokerConnectedSession,
	deliveryTargetIdentity,
	type SendClientMessage,
} from "../../packages/intercom/broker/send-handler.js";
import { openSqlKnownSessionStore } from "../../packages/intercom/broker/sql-known-session-store.js";
import { openSqlBrokerLeaseStore } from "../../packages/intercom/broker/sql-lease-store.js";
import type { WakeUpBus, WakeUpListener } from "../../packages/intercom/broker/wake-up-bus.js";
import { normalizeGroup } from "../../packages/intercom/group.js";
import { RECIPIENT_RECEIPT_TIMEOUT_MS, SEND_RESPONSE_TIMEOUT_MS } from "../../packages/intercom/retry-policy.js";
import type { Message } from "../../packages/intercom/types.js";
import {
	type OpenSharedStoreFixture,
	registerIdOwnerConformance,
	registerKnownSessionStoreConformance,
	type SharedStoreFixture,
} from "../helpers/intercom-multinode-contract.js";
import { makeTempDirectory, moduleDir, removeTempDirectory } from "../helpers/runtime.js";
import {
	advance,
	advanceUntil,
	BUS_POLL_INTERVAL_MS,
	CROSS_NODE_WAIT_MS,
	cleanups,
	cluster,
	framesOf,
	message,
	messageFrames,
	type Node,
	outcomeOf,
	reasonOf,
	runCleanups,
	sendAndSettle,
	settleFileIo,
	startConnectionTracking,
	stopConnectionTracking,
	waitFor,
	waitOffline,
} from "./intercom-multinode-broker-routing-helpers.js";
import { holdSendForRestoringChild } from "./intercom-multinode-routing-fixtures.js";

/**
 * S5 (specs/2026-10-19-intercom-multi-node.md §12, §14): in-process brokers that share one SQLite file route sends
 * through the real send handler, the real router and the real S1–S4 stores and database wake-up bus.
 */

afterEach(runCleanups);
beforeEach(startConnectionTracking);
afterEach(stopConnectionTracking);

test("a send that races its recipient's clean quit is queued for it, not reported uncertain, and delivered when it reconnects", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const recipient = await b!.connect("recipient");
	const returnAddress = recipient.registrationReturnAddress!;
	// The recipient's broker records the quit only after the sender's broker has routed to it as live.
	const leases = b!.opened.state.leases;
	const release = leases.release.bind(leases);
	let recordQuit!: () => void;
	const quitRecorded = new Promise<void>((resolve) => {
		recordQuit = resolve;
	});
	const spy = vi.spyOn(leases, "release").mockImplementation(async (lease) => {
		await quitRecorded;
		return release(lease);
	});
	try {
		b!.leave(recipient);
		const sent = message();
		const sentAt = Date.now();
		a!.send(sender, "recipient", sent);
		await vi.waitFor(async () => assert.equal((await a!.opened.state.outbox.read(sent.id)).status, "found"), {
			timeout: CROSS_NODE_WAIT_MS,
		});
		recordQuit();
		const outcome = await waitFor(() => outcomeOf(sender, sent.id), RECIPIENT_RECEIPT_TIMEOUT_MS * 2);
		assert.equal(outcome.type, "queued", JSON.stringify(outcome));
		assert.equal(outcome.type === "queued" && outcome.target, OFFLINE_SESSION_TARGET);
		const waited = Date.now() - sentAt;
		assert.ok(waited < RECIPIENT_RECEIPT_TIMEOUT_MS, `the sender heard queued after ${waited} ms`);

		const back = await b!.connect("recipient", { returnAddress, id: recipient.info.id });
		await waitFor(() => messageFrames(back, sent.id)[0]);
		b!.router.received(back, sent.id);
		await waitFor(() => framesOf(sender).find((entry) => entry.type === "delivered" && entry.messageId === sent.id));
		assert.equal(messageFrames(back, sent.id).length, 1);
	} finally {
		spy.mockRestore();
	}
});

/** The sender's broker reads the recipient's presence behind a write stall on its shared connection. */
const PRESENCE_READ_STALL_MS = 3_000;

/** A broker socket served by `node`, so a sender uses the real Intercom client, with its own send timeout. */
async function realClientOn(node: Node, name: string) {
	const agentDir = makeTempDirectory("intercom-multinode-client-");
	const socketPath = getBrokerSocketPath(process.platform, agentDir);
	mkdirSync(join(agentDir, "intercom"), { recursive: true });
	const sessions: BrokerConnectedSession[] = [];
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					const received = frame as { type: string; registrationGroup?: string; returnAddress?: string };
					if (received.type === "register") {
						void node
							.connect(name, {
								socket,
								...(received.returnAddress === undefined ? {} : { returnAddress: received.returnAddress }),
							})
							.then((session) => {
								sessions.push(session);
								writeMessage(socket, {
									type: "registered",
									sessionId: session.info.id,
									acknowledgesReceipt: true,
								});
							});
					} else if (received.type === "send" && sessions[0] !== undefined) {
						node.dispatch(socket, frame as SendClientMessage, sessions[0].info.id);
					}
				},
				(error) => socket.destroy(error),
			),
		);
	});
	await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
	const client = new IntercomClient(undefined, { acknowledgesReceipt: true, brokerSocketPath: socketPath });
	client.on("error", () => {});
	cleanups.push(async () => {
		await client.disconnect().catch(() => undefined);
		await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		removeTempDirectory(agentDir);
	});
	await client.connect({ name, cwd: "/work", model: "test/model", pid: 1, startedAt: 1, lastActivity: 1 });
	return { client, session: sessions[0]! };
}

test("a send whose recipient quits before its receipt wait ends is told to keep waiting while slow reads decide it is queued", async () => {
	const dropOutcomes = (node: number, bus: WakeUpBus): WakeUpBus =>
		node === 1
			? {
					publish: (hint) =>
						hint.reason === "outcome" ? Promise.resolve({ status: "published" }) : bus.publish(hint),
					subscribe: (brokerId, listener) => bus.subscribe(brokerId, listener),
					close: () => bus.close(),
				}
			: bus;
	const [a, b] = await cluster(2, dropOutcomes);
	const { client, session: sender } = await realClientOn(a!, "sender");
	const recipient = await b!.connect("recipient");
	// The recipient's broker records its quit only just before the sender's receipt wait ends, and its wake-up is lost.
	const leases = b!.opened.state.leases;
	const release = leases.release.bind(leases);
	let recordQuit!: () => void;
	const quitRecorded = new Promise<void>((resolveQuit) => {
		recordQuit = resolveQuit;
	});
	const releaseSpy = vi.spyOn(leases, "release").mockImplementation(async (lease) => {
		await quitRecorded;
		return release(lease);
	});
	const presence = a!.opened.state.leases;
	const read = presence.read.bind(presence);
	const readSpy = vi.spyOn(presence, "read").mockImplementation(async (key) => {
		await new Promise((resolveStall) => setTimeout(resolveStall, PRESENCE_READ_STALL_MS));
		return read(key);
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
	const toSender: Array<{ readonly type: string; readonly at: number }> = [];
	const write = a!.write.bind(a!);
	const writeSpy = vi.spyOn(a!, "write").mockImplementation((socket, frame) => {
		if (socket === sender.socket) toSender.push({ type: frame.type, at: Date.now() });
		return write(socket, frame);
	});
	const dispatch = a!.dispatch.bind(a!);
	let dispatched!: (messageId: string) => void;
	const sentId = new Promise<string>((resolveSent) => {
		dispatched = resolveSent;
	});
	const dispatchSpy = vi.spyOn(a!, "dispatch").mockImplementation((socket, clientMessage, senderId) => {
		dispatched((clientMessage.message as Message).id);
		return dispatch(socket, clientMessage, senderId);
	});
	try {
		b!.leave(recipient);
		const sentAt = Date.now();
		const sent = client.send("recipient", { text: "sent as its recipient quits" }).then(
			(result) => ({ result, at: Date.now() }),
			(error: Error) => ({ error, at: Date.now() }),
		);
		// The send crosses a real socket to its broker, which queues it in the shared outbox and starts its receipt wait.
		// Fake time moves on only once that real I/O is done, so the broker's wait and the sender's own start together.
		await untilOutboxHas(a!, await sentId);
		await advance(RECIPIENT_RECEIPT_TIMEOUT_MS - 500);
		recordQuit();
		await advance(RECIPIENT_RECEIPT_TIMEOUT_MS + PRESENCE_READ_STALL_MS);
		const settled = await sent;
		if (!("result" in settled))
			assert.fail(`the send failed after ${settled.at - sentAt} ms: ${String(settled.error)}`);
		assert.equal(settled.result.queued, true, JSON.stringify(settled.result));
		assert.equal(settled.result.target, OFFLINE_SESSION_TARGET);
		const held = toSender.find((frame) => frame.type === "send_held");
		assert.ok(held !== undefined, `the sender heard only ${JSON.stringify(toSender)}`);
		// The sender's client gives up `SEND_RESPONSE_TIMEOUT_MS` after its send unless a hold reaches it first.
		assert.ok(held.at - sentAt < SEND_RESPONSE_TIMEOUT_MS, `held only ${held.at - sentAt} ms after the send`);
		assert.deepEqual(
			toSender.map((frame) => frame.type),
			["send_held", "queued"],
		);
	} finally {
		vi.useRealTimers();
		dispatchSpy.mockRestore();
		writeSpy.mockRestore();
		readSpy.mockRestore();
		releaseSpy.mockRestore();
	}
});

/** Waits, without stepping fake time, until `node` has the message in the shared outbox. */
async function untilOutboxHas(node: Node, messageId: string): Promise<void> {
	while ((await node.opened.state.outbox.read(messageId)).status !== "found") await settleFileIo();
	await settleFileIo();
}

test("a lost outcome hint for a held send is noticed by the outcome poll before the hold times out", async () => {
	assert.ok(MULTI_NODE_OUTCOME_POLL_INTERVAL_MS < RESTORING_RECIPIENT_HOLD_MS);
	const dropOutcomes = (node: number, bus: WakeUpBus): WakeUpBus =>
		node === 1
			? {
					publish: (hint) =>
						hint.reason === "outcome" ? Promise.resolve({ status: "published" }) : bus.publish(hint),
					subscribe: (brokerId, listener) => bus.subscribe(brokerId, listener),
					close: () => bus.close(),
				}
			: bus;
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
	});
	try {
		const { b, sender, sent, connectChild } = await holdSendForRestoringChild(dropOutcomes);
		const child = await connectChild();
		assert.equal(messageFrames(child, sent.id).length, 0, "the lost hint cannot dispatch before the poll");
		const pollSettleBudgetMs = BUS_POLL_INTERVAL_MS * 10;
		const dispatched = await advanceUntil(() => messageFrames(child, sent.id)[0], RESTORING_RECIPIENT_HOLD_MS);
		assert.ok(dispatched !== undefined, "the held send was never dispatched to the registered child");
		assert.deepEqual(dispatched.value, { type: "message", from: sender.info, message: sent });
		assert.ok(
			dispatched.elapsedMs < MULTI_NODE_OUTCOME_POLL_INTERVAL_MS + pollSettleBudgetMs,
			`dispatched ${dispatched.elapsedMs} ms after the child registered`,
		);
		b.router.received(child, sent.id);
		assert.equal(outcomeOf(sender, sent.id), undefined, "the delivered hint is lost, so no outcome yet");
		const noticed = await advanceUntil(() => outcomeOf(sender, sent.id), RESTORING_RECIPIENT_HOLD_MS);
		assert.ok(noticed !== undefined, "the outcome poll never noticed the delivery");
		assert.equal(noticed.value.type, "delivered", JSON.stringify(noticed.value));
		assert.ok(
			noticed.elapsedMs < MULTI_NODE_OUTCOME_POLL_INTERVAL_MS + pollSettleBudgetMs,
			`the outcome was noticed ${noticed.elapsedMs} ms after the delivery`,
		);
		assert.ok(
			dispatched.elapsedMs + noticed.elapsedMs < RESTORING_RECIPIENT_HOLD_MS,
			`noticed after ${dispatched.elapsedMs + noticed.elapsedMs} ms`,
		);
		assert.equal(messageFrames(child, sent.id).length, 1, "delivered once");
	} finally {
		vi.useRealTimers();
	}
});

test("no top-level storage, memory, or a domain-only adapter leaves multi-node routing off", async () => {
	const agentDir = makeTempDirectory("intercom-multinode-off-");
	try {
		assert.equal(readSharedStorageSetting(agentDir), undefined, "no settings file");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessions: { storage: { memory: true } } }));
		assert.equal(readSharedStorageSetting(agentDir), undefined, "a domain-only session selection");
		for (const memory of [{ memory: true }, { memory: true, path: "" }, { path: ":memory:" }]) {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ storage: memory }));
			assert.equal(readSharedStorageSetting(agentDir), undefined, `in-memory ${JSON.stringify(memory)}`);
		}
		// `path: ""` selects the default storage file, which brokers on this host share.
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ storage: { path: "" } }));
		assert.deepEqual(readSharedStorageSetting(agentDir), { path: "" });

		assert.deepEqual(await resolveBrokerStateSource(undefined, agentDir), { status: "off", reason: "no-storage" });
		assert.deepEqual(await resolveBrokerStateSource({ memory: true }, agentDir), { status: "off", reason: "memory" });
		const domainOnly = join(agentDir, "domain-only-adapter.mjs");
		writeFileSync(
			domainOnly,
			"export default { atomicStorageAdapter: 1, async openSessionStore() { throw new Error('unused'); } };\n",
		);
		assert.deepEqual(await resolveBrokerStateSource({ adapter: domainOnly }, agentDir), {
			status: "off",
			reason: "domain-only-adapter",
		});

		const adapter = join(moduleDir(import.meta.url), "../fixtures/storage-adapter.ts");
		mkdirSync(join(agentDir, "shared"), { recursive: true });
		const setting = { adapter, options: { path: join(agentDir, "shared", "db.sqlite") }, prefix: "mn_" };
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ storage: setting }));
		assert.deepEqual(readSharedStorageSetting(agentDir), setting);
		const source = await resolveBrokerStateSource(setting, agentDir);
		assert.equal(source.status, "shared");
		if (source.status === "shared") {
			const database = await source.source.openDatabase();
			const probe = await database.get<{ domain: string }>("SELECT domain FROM adapter_probe");
			assert.equal(probe?.domain, "intercom");
			await database.close();
		}
	} finally {
		removeTempDirectory(agentDir);
	}
});

test("multi-node routing stays off when the host storage module cannot load or the selection resolves to no database", async () => {
	const agentDir = makeTempDirectory("intercom-multinode-startup-");
	const realOpener = async () => {
		const loaded = await import("../../packages/intercom/broker/open-broker-state.js");
		return {
			resolveBrokerStateSource: (value: Record<string, unknown>, directory: string) =>
				loaded.resolveBrokerStateSource(value as Parameters<typeof loaded.resolveBrokerStateSource>[0], directory),
			openIntercomBrokerState: (source: SharedDatabaseSource) => loaded.openIntercomBrokerState(source),
		};
	};
	try {
		const adapter = join(moduleDir(import.meta.url), "../fixtures/storage-adapter.ts");
		const setting = { adapter, options: { path: join(agentDir, "db.sqlite") }, prefix: "mn_" };
		// A host without the storage module: `open-broker-state.ts` cannot import `@bastani/atomic/storage`.
		const missingHost = await resolveMultiNodeStartup(setting, agentDir, () =>
			Promise.reject(new Error("Cannot find package '@bastani/atomic'")),
		);
		assert.equal(missingHost.status, "off");
		assert.equal(missingHost.status === "off" ? missingHost.reason : "", "Cannot find package '@bastani/atomic'");

		const domainOnly = join(agentDir, "domain-only-adapter.mjs");
		writeFileSync(domainOnly, "export default { atomicStorageAdapter: 1, async openSessionStore() {} };\n");
		assert.deepEqual(await resolveMultiNodeStartup({ adapter: domainOnly }, agentDir, realOpener), {
			status: "off",
			reason: "domain-only-adapter",
		});
		const unloadable = await resolveMultiNodeStartup(
			{ adapter: join(agentDir, "missing.mjs") },
			agentDir,
			realOpener,
		);
		assert.equal(unloadable.status, "off");
		assert.ok(unloadable.status === "off" && unloadable.error !== undefined);

		const shared = await resolveMultiNodeStartup(setting, agentDir, realOpener);
		assert.equal(shared.status, "shared");
	} finally {
		removeTempDirectory(agentDir);
	}
});

test(
	"registration waits for its presence lease at most the bound while the shared database does not answer",
	async () => {
		const [node] = await cluster(1);
		const knownSessions = node!.opened.state.knownSessions;
		const record = knownSessions.record.bind(knownSessions);
		let answer: () => void = () => {};
		const answered = new Promise<void>((resolveAnswer) => {
			answer = resolveAnswer;
		});
		Object.assign(knownSessions, {
			record: async (...args: Parameters<typeof record>) => {
				await answered;
				return record(...args);
			},
		});
		try {
			const started = Date.now();
			await node!.connect("hung-database");
			const elapsedMs = Date.now() - started;
			assert.ok(elapsedMs >= PRESENCE_REGISTRATION_BOUND_MS - 100, `resolved after ${elapsedMs} ms`);
		} finally {
			answer();
		}
	},
	PRESENCE_REGISTRATION_BOUND_MS + CROSS_NODE_WAIT_MS,
);

function knownSessionFixture(): OpenSharedStoreFixture<Awaited<ReturnType<typeof openSqlKnownSessionStore>>> {
	return async (): Promise<SharedStoreFixture<Awaited<ReturnType<typeof openSqlKnownSessionStore>>>> => {
		const directory = makeTempDirectory("intercom-multinode-known-");
		const connections: SqliteDatabase[] = [];
		return {
			async connect() {
				const database = await openNodeSqliteDatabase(join(directory, "intercom.sqlite"));
				connections.push(database);
				const options: IntercomBrokerStateOptions = { database, prefix: "team_" };
				// The lease store's table, which a broker opens first: an unanswered claim's `reclaim` reads it.
				await openSqlBrokerLeaseStore(options);
				return openSqlKnownSessionStore(options);
			},
			async close() {
				await Promise.all(connections.map((database) => database.close()));
				removeTempDirectory(directory);
			},
		};
	};
}

registerKnownSessionStoreConformance(test, "SQL on two node:sqlite connections to one file", knownSessionFixture());
registerIdOwnerConformance(test, "SQL on two node:sqlite connections to one file", knownSessionFixture());

test("a reply the shared database never decides is refused as retryable within one bound, before its sender stops waiting (#5607)", async () => {
	vi.useFakeTimers({
		toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
	});
	try {
		const [a] = await cluster(1);
		const asker = await a!.connect("asker");
		const replier = await a!.connect("replier");
		const { outbox, pendingAsks } = a!.opened.state;
		// Whether the reply is a retry, its ask's route in the shared state, and whether that ask was answered: no
		// answer until the end of the test, when they answer, late.
		const stalled: Array<() => void> = [];
		const stall =
			<A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
			(...args: A) =>
				new Promise<R>((resolve, reject) => stalled.push(() => read(...args).then(resolve, reject)));
		const reads = {
			outbox: { read: outbox.read.bind(outbox) },
			pendingAsks: {
				matchesReply: pendingAsks.matchesReply.bind(pendingAsks),
				isSettled: pendingAsks.isSettled.bind(pendingAsks),
			},
		};
		Object.assign(outbox, { read: stall(reads.outbox.read) });
		Object.assign(pendingAsks, {
			matchesReply: stall(reads.pendingAsks.matchesReply),
			isSettled: stall(reads.pendingAsks.isSettled),
		});
		cleanups.push(async () => {
			Object.assign(outbox, reads.outbox);
			Object.assign(pendingAsks, reads.pendingAsks);
			for (const answer of stalled.splice(0)) answer();
		});

		const reply = message({ replyTo: randomUUID(), content: { text: "answer" } });
		a!.send(replier, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
		const stepMs = 100;
		const refused = await advanceUntil(() => outcomeOf(replier, reply.id), SEND_RESPONSE_TIMEOUT_MS, stepMs);
		assert.ok(refused !== undefined, "the reply was answered only after its sender stopped waiting");
		assert.equal(
			refused.value.type === "delivery_failed" && refused.value.routeUnavailable,
			true,
			reasonOf(refused.value),
		);
		// The retry lookup's bound, then one bound for both lookups of the ask's route.
		assert.ok(
			refused.elapsedMs <= LOCAL_RETRY_LOOKUP_BOUND_MS + PRESENCE_REGISTRATION_BOUND_MS + stepMs,
			`answered ${refused.elapsedMs} ms after it was sent`,
		);
		assert.deepEqual(messageFrames(asker, reply.id), []);
	} finally {
		vi.useRealTimers();
	}
});

/**
 * Counts the statements `databases` run for calls made inside `within`, those of their transactions included, and the
 * rows their reads return: a broker's polls and renewals run outside any send, so what runs inside a send's context is
 * what that send costs. The broker's reader handles are connections to the same database, so their reads count as the
 * writer's do (#6560).
 */
function countStatements(databases: readonly SqliteDatabase[], within: AsyncLocalStorage<true>) {
	let count = 0;
	let rows = 0;
	const tally = () => {
		const inside = within.getStore() === true;
		if (inside) count++;
		return inside;
	};
	const counted = (executor: SqliteExecutor): SqliteExecutor => ({
		exec: (sql) => {
			tally();
			return executor.exec(sql);
		},
		run: (sql, ...params) => {
			tally();
			return executor.run(sql, ...params);
		},
		get: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => {
			const inside = tally();
			const row = await executor.get<T>(sql, ...params);
			if (inside && row !== undefined) rows++;
			return row;
		},
		all: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => {
			const inside = tally();
			const read = await executor.all<T>(sql, ...params);
			if (inside) rows += read.length;
			return read;
		},
	});
	const restores = databases.map((database) => {
		const original = {
			exec: database.exec.bind(database),
			run: database.run.bind(database),
			get: database.get.bind(database),
			all: database.all.bind(database),
			transaction: database.transaction.bind(database),
		};
		Object.assign(database, counted(original), {
			transaction: <T>(
				callback: (transaction: SqliteExecutor) => Promise<T>,
				options?: Parameters<SqliteDatabase["transaction"]>[1],
			) => original.transaction((transaction) => callback(counted(transaction)), options),
		});
		return () => Object.assign(database, original);
	});
	return {
		count: () => count,
		rows: () => rows,
		restore: () => {
			for (const restore of restores) restore();
		},
	};
}

/**
 * What queuing one send for an offline session costs the shared database, through the broker's write handle and its
 * reader handle together, as before either existed: on the reader (#6560), the presences its target may name (by
 * index, #6560), its known session and its id's binding; on the writer, its target's reservation read, its row looked
 * up, then one transaction that reads its reservation, its row and its recipient's queue, writes the row (which comes
 * back from its insert, with the broker its recipient's presence names, #5607) and its reservation, and one read of its
 * position once it is written.
 */
const QUEUED_SEND_STATEMENTS = 11;

test("sends queued for a session that stays offline cost the shared database no more statements each than before (#5607)", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const recipient = await b!.connect("away");
	b!.leave(recipient);
	await waitOffline(a!, recipient);
	const sends = 64;
	const within = new AsyncLocalStorage<true>();
	const statements = countStatements([a!.database, ...a!.readers], within);
	try {
		for (let index = 0; index < sends; index++) {
			const sent = message({ content: { text: `queued ${index}` } });
			const outcome = await within.run(true, () => sendAndSettle(a!, sender, "away", sent));
			assert.ok(outcome.type === "queued");
			assert.equal(outcome.position, index + 1);
		}
		// What a send still does after its sender heard it is queued is counted too.
		await vi.waitFor(() => assert.ok(statements.count() >= sends * QUEUED_SEND_STATEMENTS), {
			timeout: CROSS_NODE_WAIT_MS,
		});
		await new Promise((resolveSettled) => setTimeout(resolveSettled, 250));
	} finally {
		statements.restore();
	}
	assert.equal(statements.count(), sends * QUEUED_SEND_STATEMENTS);
});

test("a send to a session on another broker reads as many rows of the shared database however many other sessions are present (#6560)", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const recipient = await b!.connect("recipient");
	const within = new AsyncLocalStorage<true>();
	const rowsPerSend = async () => {
		const sends = 4;
		const statements = countStatements([a!.database, ...a!.readers], within);
		try {
			for (let index = 0; index < sends; index++) {
				const sent = message({ content: { text: `reads ${index}` } });
				within.run(true, () => a!.send(sender, "recipient", sent));
				await waitFor(() => messageFrames(recipient, sent.id)[0]);
				b!.router.received(recipient, sent.id);
				assert.equal((await waitFor(() => outcomeOf(sender, sent.id))).type, "delivered");
			}
		} finally {
			statements.restore();
		}
		return statements.rows() / sends;
	};
	const alone = await rowsPerSend();
	for (let index = 0; index < 32; index++) await b!.connect(`bystander-${index}`);
	for (let index = 0; index < 32; index++) await a!.connect(`neighbour-${index}`);
	assert.equal(await rowsPerSend(), alone);
});

test("a renewal renews every message a broker is delivering in one call, not one each (#6560)", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const [a, b] = await cluster();
		const sender = await a!.connect("sender");
		const recipient = await b!.connect("recipient");
		const sent = Array.from({ length: 4 }, (_, index) => message({ content: { text: `in flight ${index}` } }));
		for (const each of sent) a!.send(sender, "recipient", each);
		// Written to the recipient, which has not confirmed saving them: all four stay claimed, in flight.
		for (const each of sent) await waitFor(() => messageFrames(recipient, each.id)[0]);
		const outbox = b!.opened.state.outbox;
		const renewClaims = outbox.renewClaims!.bind(outbox);
		const together: Promise<Awaited<ReturnType<typeof renewClaims>>>[] = [];
		const renewedTogether = vi.spyOn(outbox, "renewClaims").mockImplementation((claims) => {
			const renewing = renewClaims(claims);
			together.push(renewing);
			return renewing;
		});
		const renewedAlone = vi.spyOn(outbox, "renewClaim");
		try {
			vi.advanceTimersByTime(BROKER_LEASE_RENEW_INTERVAL_MS);
			await vi.waitFor(() => assert.equal(together.length, 1), { timeout: CROSS_NODE_WAIT_MS });
			assert.deepEqual(
				renewedTogether.mock.calls[0]![0].map((claim) => claim.messageId).sort(),
				sent.map((each) => each.id).sort(),
			);
			assert.deepEqual(
				(await together[0]!).map((renewed) => renewed.status),
				["renewed", "renewed", "renewed", "renewed"],
			);
			assert.equal(renewedAlone.mock.calls.length, 0);
		} finally {
			renewedTogether.mockRestore();
			renewedAlone.mockRestore();
		}
		for (const each of sent) b!.router.received(recipient, each.id);
		for (const each of sent) assert.equal((await waitFor(() => outcomeOf(sender, each.id))).type, "delivered");
	} finally {
		vi.useRealTimers();
	}
});

test("a resync scans a broker's idle recipients in one read of the outbox, and claims only for one whose message lost its wake-up (#6560)", async () => {
	const listeners: WakeUpListener[] = [];
	const [a] = await cluster(1, (_node, bus) => ({
		publish: (hint) => bus.publish(hint),
		subscribe: (brokerId, listener) => {
			listeners.push(listener);
			return bus.subscribe(brokerId, listener);
		},
		close: () => bus.close(),
	}));
	const outbox = a!.opened.state.outbox;
	const claim = outbox.claim.bind(outbox);
	const claimedFor: string[] = [];
	let claiming = 0;
	const claimSpy = vi.spyOn(outbox, "claim").mockImplementation(async (request) => {
		claimedFor.push(request.targetIdentity);
		claiming++;
		try {
			return await claim(request);
		} finally {
			claiming--;
		}
	});
	const withUndelivered = outbox.withUndelivered!.bind(outbox);
	const probes: (readonly string[])[] = [];
	const probeSpy = vi.spyOn(outbox, "withUndelivered").mockImplementation((identities) => {
		probes.push([...identities]);
		return withUndelivered(identities);
	});
	try {
		const recipients: BrokerConnectedSession[] = [];
		for (let index = 0; index < 6; index++) recipients.push(await a!.connect(`idle-${index}`));
		// Each registration's own first scan has ended.
		await vi.waitFor(() => assert.ok(claimedFor.length >= recipients.length && claiming === 0), {
			timeout: CROSS_NODE_WAIT_MS,
		});
		claimedFor.length = 0;
		probes.length = 0;
		const lost = recipients[3]!;
		// Queued by another broker whose wake-up hint never arrived: only a scan finds it.
		const id = randomUUID();
		const queued = await outbox.enqueue({
			targetIdentity: deliveryTargetIdentity(lost),
			originBrokerId: "other-origin",
			digest: id,
			frame: { type: "message", from: lost.info, message: { id, timestamp: 1, content: { text: "lost hint" } } },
		});
		assert.equal(queued.status, "inserted");
		for (const listener of listeners) listener({ kind: "resync", cause: "reconnected" });
		await waitFor(() => messageFrames(lost, id)[0]);
		assert.deepEqual(
			probes.map((identities) => [...identities].sort()),
			[recipients.map(deliveryTargetIdentity).sort()],
			"one read for every recipient",
		);
		assert.deepEqual(claimedFor, [deliveryTargetIdentity(lost)], "a claim only where there is a row");
	} finally {
		claimSpy.mockRestore();
		probeSpy.mockRestore();
	}
});

/**
 * Fires the renewal interval once and waits until the round it started on `node` has finished. The interval skips a
 * tick while its last round still runs, and a round counts as running until a few promise jobs after its last store
 * call settles. Waiting for that store call alone let the next tick come while the round still ran, so it was skipped.
 */
async function renewalRound(node: Node): Promise<void> {
	const router = node.router as unknown as { renew(): Promise<void> };
	const renew = router.renew.bind(router);
	const rounds: Promise<void>[] = [];
	const started = vi.spyOn(router, "renew").mockImplementation(() => {
		const round = renew();
		rounds.push(round);
		return round;
	});
	try {
		vi.advanceTimersByTime(BROKER_LEASE_RENEW_INTERVAL_MS);
	} finally {
		started.mockRestore();
	}
	assert.equal(rounds.length, 1, "the renewal interval started a round");
	await rounds[0];
	// The interval marks the round finished in promise jobs, and every pending promise job runs before the next turn.
	await new Promise((resolve) => setImmediate(resolve));
}

test("a renewal renews every mirrored restoring reservation in one call, dropping stale ones and falling back on custom stores (#6714)", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const [a, b] = await cluster();
		const owner = await b!.connect("owner", { group: "crew" });
		const caps = [0, 1, 2].map((index) => ({
			capability: `${randomUUID()}.capability`,
			child: `restored-child-${index}`,
		}));
		const keys = caps.map(({ capability }) => createHash("sha256").update(capability).digest("hex"));
		for (const { capability, child } of caps)
			await b!.router.restoringReserved(capability, owner.info.id, child, normalizeGroup("crew"), [], false);
		// End the middle reservation remotely so the next renewal tick sees mixed renewed + stale answers.
		const midRead = await a!.opened.state.reservations.read(keys[1]!);
		assert.equal(midRead.status, "active");
		if (midRead.status !== "active") return;
		assert.equal(
			(
				await a!.opened.state.reservations.release({
					reservationKey: keys[1]!,
					ownerSessionId: midRead.reservation.ownerSessionId,
					fencingToken: midRead.reservation.fencingToken,
				})
			).status,
			"released",
		);

		const reservations = b!.opened.state.reservations;
		const renewMany = reservations.renewMany!.bind(reservations);
		const batchedCalls: Promise<Awaited<ReturnType<typeof renewMany>>>[] = [];
		const renewManySpy = vi.spyOn(reservations, "renewMany").mockImplementation((leases) => {
			const pending = renewMany(leases);
			batchedCalls.push(pending);
			return pending;
		});
		const renewAloneSpy = vi.spyOn(reservations, "renew");
		try {
			await renewalRound(b!);
			assert.equal(batchedCalls.length, 1);
			assert.deepEqual(
				renewManySpy.mock.calls[0]![0].map((lease) => lease.reservationKey),
				keys,
			);
			assert.deepEqual(
				(await batchedCalls[0]!).map((result) => result.status),
				["renewed", "stale", "renewed"],
			);
			assert.equal(renewAloneSpy.mock.calls.length, 0);

			// Next tick only renews the two remaining live mirrored reservations (the stale one was dropped).
			await renewalRound(b!);
			assert.equal(batchedCalls.length, 2);
			assert.deepEqual(
				renewManySpy.mock.calls[1]![0].map((lease) => lease.reservationKey),
				[keys[0]!, keys[2]!],
			);
			assert.deepEqual(
				(await batchedCalls[1]!).map((result) => result.status),
				["renewed", "renewed"],
			);
			assert.equal(renewAloneSpy.mock.calls.length, 0);
		} finally {
			renewManySpy.mockRestore();
			renewAloneSpy.mockRestore();
		}

		// Custom store fallback: when `renewMany` is absent, the router falls back to serial `renew()` calls.
		Object.assign(reservations, { renewMany: undefined });
		const fallbackSpy = vi.spyOn(reservations, "renew");
		try {
			await renewalRound(b!);
			assert.equal(fallbackSpy.mock.calls.length, 2);
			assert.deepEqual(
				fallbackSpy.mock.calls.map(([lease]) => lease.reservationKey),
				[keys[0]!, keys[2]!],
			);
		} finally {
			fallbackSpy.mockRestore();
		}
	} finally {
		vi.useRealTimers();
	}
});

test("a departing recipient releases all its in-flight messages in one releaseClaims call and keeps order (#6713)", async () => {
	const [a, b] = await cluster();
	const sender = await a!.connect("sender");
	const returnAddress = randomUUID();
	const recipient = await b!.connect("recipient", { returnAddress });
	const recipientId = recipient.info.id;
	const sent = Array.from({ length: 4 }, (_, index) => message({ content: { text: `depart ${index}` } }));
	for (const each of sent) a!.send(sender, recipientId, each);
	for (const each of sent) await waitFor(() => messageFrames(recipient, each.id)[0]);

	const outbox = b!.opened.state.outbox;
	const releaseClaims = outbox.releaseClaims!.bind(outbox);
	const batches: Promise<Awaited<ReturnType<typeof releaseClaims>>>[] = [];
	const releasedTogether = vi.spyOn(outbox, "releaseClaims").mockImplementation((claims, options) => {
		const releasing = releaseClaims(claims, options);
		batches.push(releasing);
		return releasing;
	});
	const releasedAlone = vi.spyOn(outbox, "releaseClaim");
	try {
		b!.leave(recipient);
		await vi.waitFor(() => assert.equal(batches.length, 1), { timeout: CROSS_NODE_WAIT_MS });
		assert.deepEqual(
			releasedTogether.mock.calls[0]![0].map((claim) => claim.messageId).sort(),
			sent.map((each) => each.id).sort(),
		);
		assert.deepEqual(
			(await batches[0]!).map((result) => result.status),
			["released", "released", "released", "released"],
		);
		assert.equal(releasedAlone.mock.calls.length, 0);
	} finally {
		releasedTogether.mockRestore();
		releasedAlone.mockRestore();
	}

	// Reconnect on B and verify all 4 messages are redelivered in exact send order.
	const returned = await b!.connect("recipient", { id: recipientId, returnAddress });
	await vi.waitFor(
		() =>
			assert.deepEqual(
				framesOf(returned).flatMap((frame) => (frame.type === "message" ? [frame.message.content.text] : [])),
				["depart 0", "depart 1", "depart 2", "depart 3"],
			),
		{ timeout: CROSS_NODE_WAIT_MS },
	);
	for (const each of sent) b!.router.received(returned, each.id);
	for (const each of sent) assert.equal((await waitFor(() => outcomeOf(sender, each.id))).type, "delivered");
});

test("unwritten tail release, shutdown, and stores lacking releaseClaims each preserve behavior (#6713)", async () => {
	// 1. Unwritten tail in claimFor releases all remaining rows in one call with unwritten: true and wakes origins in order.
	{
		const [a, b] = await cluster();
		const sender = await a!.connect("sender");
		const returnAddress = randomUUID();
		const initial = await b!.connect("recipient", { returnAddress });
		const recipientId = initial.info.id;
		b!.leave(initial);
		await waitOffline(a!, initial);

		const sent = Array.from({ length: 3 }, (_, index) => message({ content: { text: `tail ${index}` } }));
		for (const each of sent) {
			a!.send(sender, recipientId, each);
			await waitFor(() => outcomeOf(sender, each.id));
		}

		const outbox = b!.opened.state.outbox;
		const origClaim = outbox.claim.bind(outbox);
		const origReleaseMany = outbox.releaseClaims!.bind(outbox);
		const releaseManySpy = vi
			.spyOn(outbox, "releaseClaims")
			.mockImplementation((claims, options) => origReleaseMany(claims, options));
		const releaseOneSpy = vi.spyOn(outbox, "releaseClaim");
		const wokenVersions: number[] = [];
		const origPublish = b!.opened.bus.publish.bind(b!.opened.bus);
		const publishSpy = vi.spyOn(b!.opened.bus, "publish").mockImplementation(async (hint) => {
			if (hint.reason === "outcome" && hint.version > 0) wokenVersions.push(hint.version);
			return origPublish(hint);
		});
		let returning: BrokerConnectedSession | undefined;
		let left = false;
		Object.assign(outbox, {
			claim: async (...args: Parameters<typeof origClaim>) => {
				const result = await origClaim(...args);
				if (!left && result.status === "claimed" && result.rows.length === 3 && returning !== undefined) {
					left = true;
					b!.leave(returning);
				}
				return result;
			},
		});

		returning = await b!.connect("recipient", { id: recipientId, returnAddress });
		await vi.waitFor(() => assert.equal(releaseManySpy.mock.calls.length, 1), { timeout: CROSS_NODE_WAIT_MS });
		assert.equal(releaseOneSpy.mock.calls.length, 0);
		assert.deepEqual(releaseManySpy.mock.calls[0]![1], { unwritten: true });
		assert.deepEqual(
			releaseManySpy.mock.calls[0]![0].map((claim) => claim.messageId),
			sent.map((each) => each.id),
		);
		await vi.waitFor(() => assert.equal(wokenVersions.length, 3), { timeout: CROSS_NODE_WAIT_MS });
		const sequences = await Promise.all(
			sent.map(async (each) => {
				const row = await a!.opened.state.outbox.read(each.id);
				assert.equal(row.status, "found");
				if (row.status !== "found") throw new Error("unreachable");
				assert.equal(row.row.state, "queued");
				assert.equal(row.row.claimAttempts, 0);
				return row.row.sequence;
			}),
		);
		assert.deepEqual(wokenVersions, sequences, "origins woken in exact outbox sequence order");
		publishSpy.mockRestore();
	}

	// 2. Shutdown (close) releases all in-flight claims in one releaseClaims call.
	{
		const [a, b] = await cluster();
		const sender = await a!.connect("sender");
		const recipient = await b!.connect("recipient");
		const sent = Array.from({ length: 3 }, (_, index) => message({ content: { text: `close ${index}` } }));
		for (const each of sent) a!.send(sender, "recipient", each);
		for (const each of sent) await waitFor(() => messageFrames(recipient, each.id)[0]);

		const outbox = b!.opened.state.outbox;
		const releaseManySpy = vi.spyOn(outbox, "releaseClaims");
		const releaseOneSpy = vi.spyOn(outbox, "releaseClaim");
		await b!.router.close();
		assert.equal(releaseManySpy.mock.calls.length, 1);
		assert.deepEqual(
			releaseManySpy.mock.calls[0]![0].map((claim) => claim.messageId).sort(),
			sent.map((each) => each.id).sort(),
		);
		assert.equal(releaseOneSpy.mock.calls.length, 0);
	}
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const [a, b] = await cluster();
		const sender = await a!.connect("sender");
		const recipient = await b!.connect("recipient");
		const sent = Array.from({ length: 3 }, (_, index) => message({ content: { text: `fenced ${index}` } }));
		for (const each of sent) a!.send(sender, "recipient", each);
		for (const each of sent) await waitFor(() => messageFrames(recipient, each.id)[0]);

		// Retire B's id ownership and run one renewal tick so B fences this registration before departure.
		const owners = a!.opened.state.knownSessions.owners!;
		const currentOwner = await owners.ownerOf(recipient.info.id);
		assert.ok(currentOwner !== undefined);
		await owners.retireBroker(currentOwner.brokerId);
		vi.advanceTimersByTime(BROKER_LEASE_RENEW_INTERVAL_MS);
		// B's owner renewal, its own round on the same interval, finds the id lost and fences this registration. Waiting
		// for the other round's claim renewal instead let the departure below come first on a slow runner.
		await vi.waitFor(() => assert.ok(b!.fenced.includes(recipient), "B fenced the registration"), {
			timeout: CROSS_NODE_WAIT_MS,
		});

		const outbox = b!.opened.state.outbox;
		const releaseManySpy = vi.spyOn(outbox, "releaseClaims");
		const releaseOneSpy = vi.spyOn(outbox, "releaseClaim");
		const pruneSenderSpy = vi.spyOn(b!.opened.state.pendingAsks, "pruneSender");
		b!.leave(recipient);
		await vi.waitFor(() => assert.equal(releaseManySpy.mock.calls.length, 1), { timeout: CROSS_NODE_WAIT_MS });
		assert.deepEqual(
			releaseManySpy.mock.calls[0]![0].map((claim) => claim.messageId).sort(),
			sent.map((each) => each.id).sort(),
		);
		assert.equal(releaseOneSpy.mock.calls.length, 0);
		assert.equal(pruneSenderSpy.mock.calls.length, 0, "fenced departure skips normal session teardown");
	} finally {
		vi.useRealTimers();
	}

	// 4. Serial fallback when a custom store lacks releaseClaims.
	{
		const [a, b] = await cluster();
		const sender = await a!.connect("sender");
		const recipient = await b!.connect("recipient");
		const sent = Array.from({ length: 3 }, (_, index) => message({ content: { text: `fallback ${index}` } }));
		for (const each of sent) a!.send(sender, "recipient", each);
		for (const each of sent) await waitFor(() => messageFrames(recipient, each.id)[0]);

		const outbox = b!.opened.state.outbox;
		Reflect.deleteProperty(outbox, "releaseClaims");
		const releaseOneSpy = vi.spyOn(outbox, "releaseClaim");
		b!.leave(recipient);
		await vi.waitFor(() => assert.equal(releaseOneSpy.mock.calls.length, 3), { timeout: CROSS_NODE_WAIT_MS });
		for (const each of sent) {
			const row = await a!.opened.state.outbox.read(each.id);
			assert.equal(row.status === "found" && row.row.state, "queued");
		}
	}
});
