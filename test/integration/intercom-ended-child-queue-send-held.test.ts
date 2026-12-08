import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import {
	ENDED_QUEUE_LOAD_WAIT_ENV,
	ENDED_QUEUE_LOAD_WAIT_MS,
	ENDED_QUEUE_OPEN_WAIT_ENV,
	ENDED_QUEUE_OPEN_WAIT_MS,
} from "../../packages/intercom/broker/durable-ended-queue.js";
import { RESUMING_RECIPIENT_TARGET } from "../../packages/intercom/broker/ended-child-wakes.js";
import { createMessageReader, writeMessage } from "../../packages/intercom/broker/framing.js";
import { getBrokerSocketPath } from "../../packages/intercom/broker/paths.js";
import { SEND_RESPONSE_TIMEOUT_MS } from "../../packages/intercom/retry-policy.js";
import { sleep } from "../helpers/runtime.js";
import {
	again,
	cleanupEndedQueueRestartFixtures,
	connect,
	endedChild,
	Host,
	markEnded,
	owner,
	resume,
	STORE_OPEN_WAIT_MS,
	tempDirs,
	untilGone,
	WAIT,
} from "./intercom-ended-child-queue-restart-helpers.js";

const DEADLINE_TEST_TIMEOUT_MS = 120_000;

afterEach(cleanupEndedQueueRestartFixtures);
afterAll(cleanupEndedQueueRestartFixtures);

async function countQueuedRows(sharedPath: string, messageId: string): Promise<number> {
	const { openNodeSqliteDatabase } = await import("@bastani/atomic/storage");
	const db = await openNodeSqliteDatabase(sharedPath, { readOnly: true });
	try {
		const row = await db.get<{ count: number }>(
			"SELECT COUNT(*) AS count FROM ecq_intercom_ended_child_queue WHERE message_id = ?",
			messageId,
		);
		return Number(row?.count ?? 0);
	} finally {
		await db.close();
	}
}

test(
	"a loaded ended-child queue send whose waits exceed the server deadline returns the retryable error before the 10 s client timeout and commits nothing",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-deadline-exceeded-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const loadGate = join(directory, "load-gate");
		const takeOverGate = join(directory, "takeover-gate");
		const insertGate = join(directory, "insert-gate");
		const host = new Host(shared, undefined, loadGate, { takeOverGate, insertGate });

		await host.start();
		const ownerBefore = await owner(host, "deadline");
		const childName = "worker-deadline-1";
		await endedChild(host, ownerBefore, childName, "completed");
		const senderBefore = await connect(host, "deadline-sender");
		const seed = await senderBefore.client.send(childName, { text: "seed", wakeEndedRecipient: true });
		assert.equal(seed.queued, true, seed.reason);

		await host.kill();
		writeFileSync(loadGate, "closed");
		writeFileSync(takeOverGate, "closed");
		writeFileSync(insertGate, "closed");
		try {
			await host.start({
				[ENDED_QUEUE_OPEN_WAIT_ENV]: String(ENDED_QUEUE_OPEN_WAIT_MS),
				[ENDED_QUEUE_LOAD_WAIT_ENV]: String(ENDED_QUEUE_LOAD_WAIT_MS),
			});
			await vi.waitFor(() => assert.equal(existsSync(`${loadGate}.parked`), true, "load() parked"), WAIT);

			const ownerBack = await owner(host, "deadline", ownerBefore);
			const sender = await again(host, "deadline-sender", senderBefore);
			await markEnded(ownerBack, childName, "completed");

			const messageId = randomUUID();
			const startedAt = performance.now();
			const settled = sender.client
				.send(childName, {
					text: "exceeds combined server deadline",
					messageId,
					wakeEndedRecipient: true,
				})
				.then(
					(value) => ({ ok: true as const, value }),
					(error: unknown) => ({ ok: false as const, error }),
				);

			// Phase 1 (restore): hold 3.5 s (< 5 s default).
			await sleep(3_500);
			writeFileSync(loadGate, "open");
			await vi.waitFor(() => assert.equal(existsSync(`${takeOverGate}.parked`), true, "takeOver() parked"), WAIT);

			// Phase 2 (count): hold 1.2 s (< 2 s default).
			await sleep(1_200);
			writeFileSync(takeOverGate, "open");
			await vi.waitFor(() => assert.equal(existsSync(`${insertGate}.parked`), true, "store.add() parked"), WAIT);

			// Phase 3 (persist): park past the server deadline (8.5 s), then release before client 10 s timeout so
			// the pre-commit check rolls back cleanly and answers with the existing retryable error before 10 s.
			const toPastDeadline = Math.max(0, 8_700 - (performance.now() - startedAt));
			await sleep(toPastDeadline);
			writeFileSync(insertGate, "open");

			const outcome = await settled;
			const elapsedMs = performance.now() - startedAt;
			if (!outcome.ok) throw outcome.error;
			assert.ok(
				elapsedMs < SEND_RESPONSE_TIMEOUT_MS,
				`must answer before 10 s client timeout (took ${elapsedMs} ms)`,
			);
			assert.equal(outcome.value.delivered, false);
			assert.notEqual(outcome.value.queued, true);
			// Deadline fired while INSERT/commit was already in flight -> must return the non-retry-safe uncertain outcome,
			// NEVER the retryable "it was not queued. Send it again." message.
			assert.equal(outcome.value.reasonCode, "outcome_unknown");
			assert.doesNotMatch(outcome.value.reason ?? "", /it was not queued\. Send it again\./);
			assert.equal(await countQueuedRows(shared, messageId), 0, "no row committed past deadline");
		} finally {
			writeFileSync(loadGate, "open");
			writeFileSync(takeOverGate, "open");
			writeFileSync(insertGate, "open");
		}
	},
	DEADLINE_TEST_TIMEOUT_MS,
);

test(
	"a 60 s open-wait override still respects remaining send deadline and answers with the retryable error before 10 s",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-deadline-60s-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const takeOverGate = join(directory, "takeover-gate");
		const host = new Host(shared, undefined, undefined, { takeOverGate });

		await host.start();
		const ownerBefore = await owner(host, "deadline-60s");
		const childName = "worker-deadline-60s-1";
		await endedChild(host, ownerBefore, childName, "completed");
		const senderBefore = await connect(host, "deadline-60s-sender");
		const seed = await senderBefore.client.send(childName, { text: "seed", wakeEndedRecipient: true });
		assert.equal(seed.queued, true, seed.reason);

		await host.kill();
		writeFileSync(takeOverGate, "closed");
		try {
			await host.start({ [ENDED_QUEUE_OPEN_WAIT_ENV]: String(STORE_OPEN_WAIT_MS) });
			await vi.waitFor(() => assert.equal(existsSync(`${takeOverGate}.parked`), true, "takeOver() parked"), WAIT);

			const ownerBack = await owner(host, "deadline-60s", ownerBefore);
			const sender = await again(host, "deadline-60s-sender", senderBefore);
			await markEnded(ownerBack, childName, "completed");

			const messageId = randomUUID();
			const startedAt = performance.now();
			const result = await sender.client.send(childName, {
				text: "bounded by remaining send budget under 60s open-wait",
				messageId,
				wakeEndedRecipient: true,
			});
			const elapsedMs = performance.now() - startedAt;
			assert.ok(
				elapsedMs < SEND_RESPONSE_TIMEOUT_MS,
				`must answer before 10 s client timeout (took ${elapsedMs} ms)`,
			);
			assert.equal(result.delivered, false);
			assert.notEqual(result.queued, true);
			assert.match(result.reason ?? "", /send it again/i);
			assert.equal(
				await countQueuedRows(shared, messageId),
				0,
				"no row committed when count wait exceeded deadline",
			);
		} finally {
			writeFileSync(takeOverGate, "open");
		}
	},
	DEADLINE_TEST_TIMEOUT_MS,
);

test(
	"a normal ended-child queue send within the server budget succeeds cleanly and wakes the owner",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-deadline-normal-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const host = new Host(shared);

		await host.start();
		const ownerSession = await owner(host, "deadline-normal");
		const childName = "worker-deadline-normal-1";
		await endedChild(host, ownerSession, childName, "completed");
		const sender = await connect(host, "deadline-normal-sender");

		const messageId = randomUUID();
		const result = await sender.client.send(childName, {
			text: "normal send succeeds",
			messageId,
			wakeEndedRecipient: true,
		});
		assert.equal(result.queued, true, result.reason);
		assert.equal(result.target, RESUMING_RECIPIENT_TARGET);
		await vi.waitFor(() => assert.equal(ownerSession.wakes.length, 1), WAIT);
		assert.equal(await countQueuedRows(shared, messageId), 1);
	},
	DEADLINE_TEST_TIMEOUT_MS,
);

test(
	"a tentative durable send rolled back past deadline stays invisible to a registering child and never wakes its owner",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-deadline-invisible-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const insertGate = join(directory, "insert-gate");
		const host = new Host(shared, undefined, undefined, { insertGate });

		await host.start();
		const ownerSession = await owner(host, "deadline-invisible");
		const childName = "worker-deadline-invisible-1";
		await endedChild(host, ownerSession, childName, "completed");
		const sender = await connect(host, "deadline-invisible-sender");

		writeFileSync(insertGate, "closed");
		try {
			const messageId = randomUUID();
			const startedAt = performance.now();
			const settled = sender.client
				.send(childName, {
					text: "must stay invisible until commit",
					messageId,
					wakeEndedRecipient: true,
				})
				.then(
					(value) => ({ ok: true as const, value }),
					(error: unknown) => ({ ok: false as const, error }),
				);

			await vi.waitFor(() => assert.equal(existsSync(`${insertGate}.parked`), true, "store.add() parked"), WAIT);

			// While store.add() is parked and uncommitted, no owner wake may have fired and a resuming child must not
			// receive the tentative message.
			assert.deepEqual(ownerSession.wakes, [], "owner must not be woken before commit");
			const resumed = await resume(host, ownerSession, childName);
			await sleep(250);
			assert.deepEqual(resumed.received, [], "uncommitted message must stay invisible to registering child");

			const toPastDeadline = Math.max(0, 8_700 - (performance.now() - startedAt));
			await sleep(toPastDeadline);
			writeFileSync(insertGate, "open");

			const outcome = await settled;
			if (!outcome.ok) throw outcome.error;
			assert.equal(outcome.value.delivered, false);
			assert.notEqual(outcome.value.queued, true);
			assert.equal(outcome.value.reasonCode, "outcome_unknown");
			assert.deepEqual(ownerSession.wakes, [], "rolled-back message must never wake owner");
			assert.deepEqual(resumed.received, [], "rolled-back message must never reach child");
			assert.equal(await countQueuedRows(shared, messageId), 0, "no row committed");
		} finally {
			writeFileSync(insertGate, "open");
		}
	},
	DEADLINE_TEST_TIMEOUT_MS,
);

test(
	"same-name recipients in distinct groups receive zero send_held and no differing queue signal during restore",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-same-name-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const loadGate = join(directory, "load-gate");
		const host = new Host(shared, undefined, loadGate);

		await host.start();
		const sharedName = "worker-shared-name-1";
		const secretOwner = await connect(host, "secret-owner", { group: "secret-group", ownerToken: randomUUID() });
		const secretChild = await connect(host, sharedName, {
			group: "secret-group",
			supervisor: await secretOwner.client.authorizeSupervisorChild(sharedName),
		});
		const secretChildId = secretChild.client.sessionId;
		await secretChild.client.disconnect();
		await untilGone(secretOwner.client, secretChildId);
		await secretOwner.client.markEndedChildren([
			{ childName: sharedName, childId: `${sharedName}:0`, outcome: "completed", aliases: [], messages: "wake" },
		]);
		const secretSender = await connect(host, "secret-sender", { group: "secret-group" });
		const seed = await secretSender.client.send(sharedName, { text: "secret", wakeEndedRecipient: true });
		assert.equal(seed.queued, true, seed.reason);

		await host.kill();
		writeFileSync(loadGate, "closed");
		let probeSocket: net.Socket | undefined;
		try {
			await host.start();
			await vi.waitFor(() => assert.equal(existsSync(`${loadGate}.parked`), true, "load() parked"), WAIT);

			// Outsider group launches its own live child with the exact same name during restore loading.
			const outsiderOwner = await connect(host, "outsider-owner", {
				group: "outsider-group",
				ownerToken: randomUUID(),
			});
			const outsiderChild = await connect(host, sharedName, {
				group: "outsider-group",
				supervisor: await outsiderOwner.client.authorizeSupervisorChild(sharedName),
			});

			const frames: Array<Record<string, unknown>> = [];
			probeSocket = net.connect(getBrokerSocketPath(process.platform, host.agentDir));
			await new Promise<void>((resolveConnect, rejectConnect) => {
				probeSocket!.once("error", rejectConnect);
				probeSocket!.once("connect", () => resolveConnect());
			});
			probeSocket.on(
				"data",
				createMessageReader(
					(message) => {
						if (typeof message === "object" && message !== null && !Array.isArray(message)) {
							frames.push(message as Record<string, unknown>);
						}
					},
					() => {},
				),
			);
			const now = Date.now();
			writeMessage(probeSocket, {
				type: "register",
				session: {
					name: "outsider-probe",
					cwd: directory,
					model: "test-model",
					pid: process.pid,
					status: "idle",
					startedAt: now,
					lastActivity: now,
					group: "outsider-group",
					groups: ["outsider-group"],
				},
			});
			await vi.waitFor(() => assert.ok(frames.some((frame) => frame.type === "registered")), WAIT);

			// Probe 1: send to outsider's own live child colliding with secret-group's persisted name.
			const collideId = "probe-collide-live-1";
			writeMessage(probeSocket, {
				type: "send",
				to: sharedName,
				awaitRestoringRecipient: true,
				wakeEndedRecipient: true,
				attemptId: "attempt-collide-1",
				message: { id: collideId, timestamp: Date.now(), content: { text: "to outsider live child" } },
			});

			// Probe 2: send to a hidden persisted target that outsider cannot reach.
			const unknownId = "probe-hidden-missing-1";
			writeMessage(probeSocket, {
				type: "send",
				to: "worker-never-existed-99",
				awaitRestoringRecipient: true,
				wakeEndedRecipient: true,
				attemptId: "attempt-missing-1",
				message: { id: unknownId, timestamp: Date.now(), content: { text: "to missing child" } },
			});

			await sleep(300);
			writeFileSync(loadGate, "open");

			await vi.waitFor(
				() =>
					assert.ok(
						frames.some((frame) => frame.type === "delivered" && frame.messageId === collideId) &&
							frames.some((frame) => frame.type === "delivery_failed" && frame.messageId === unknownId),
						"both probes settle normally",
					),
				WAIT,
			);
			assert.deepEqual(
				frames.filter((frame) => frame.type === "send_held"),
				[],
				"zero send_held frames emitted on ended-queue restore path",
			);
			assert.equal(outsiderChild.received.length, 1);
			assert.equal(
				frames.find((frame) => frame.type === "delivery_failed" && frame.messageId === unknownId)?.reason,
				"Session not found",
			);
		} finally {
			probeSocket?.destroy();
			writeFileSync(loadGate, "open");
		}
	},
	DEADLINE_TEST_TIMEOUT_MS,
);

test(
	"a same-name unrelated session joining while a durable write is committing cannot hijack post-commit delivery when the departure ends",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-no-hijack-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const insertGate = join(directory, "insert-gate");
		const host = new Host(shared, undefined, undefined, { insertGate });

		await host.start();
		const childName = "worker-hijack-target-1";
		const ownerSession = await owner(host, "hijack");
		await endedChild(host, ownerSession, childName, "completed");
		const sender = await connect(host, "hijack-sender");

		writeFileSync(insertGate, "closed");
		try {
			const messageId = randomUUID();
			const settled = sender.client
				.send(childName, {
					text: "secret payload for original child only",
					messageId,
					wakeEndedRecipient: true,
				})
				.then(
					(value) => ({ ok: true as const, value }),
					(error: unknown) => ({ ok: false as const, error }),
				);

			await vi.waitFor(() => assert.equal(existsSync(`${insertGate}.parked`), true, "store.add() parked"), WAIT);

			// Owner ends for good (removing the departure without registering the child), and an unrelated session
			// connects in the same group claiming the exact same name before store.add() finishes committing.
			await ownerSession.client.disconnect();
			await untilGone(sender.client, ownerSession.sessionId);
			const impostor = await connect(host, childName);

			// Release insertGate within the server deadline so store.add() commits cleanly.
			writeFileSync(insertGate, "open");

			const outcome = await settled;
			if (!outcome.ok) throw outcome.error;
			assert.equal(outcome.value.delivered, false);
			assert.notEqual(outcome.value.queued, true, "must fail as gone rather than queuing or redirecting");
			await sleep(300);
			assert.deepEqual(
				impostor.received,
				[],
				"unrelated same-name session must NEVER receive payload bound to the removed departure",
			);
		} finally {
			writeFileSync(insertGate, "open");
		}
	},
	DEADLINE_TEST_TIMEOUT_MS,
);

test(
	"when the exact authenticated child registers while a durable write is committing, post-commit delivery reaches that child and not an unrelated peer",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-exact-child-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const insertGate = join(directory, "insert-gate");
		const host = new Host(shared, undefined, undefined, { insertGate });

		await host.start();
		const childName = "worker-exact-child-1";
		const ownerSession = await owner(host, "exact");
		await endedChild(host, ownerSession, childName, "completed");
		const sender = await connect(host, "exact-sender");

		writeFileSync(insertGate, "closed");
		try {
			const messageId = randomUUID();
			const settled = sender.client
				.send(childName, {
					text: "only for exact authenticated child",
					messageId,
					wakeEndedRecipient: true,
				})
				.then(
					(value) => ({ ok: true as const, value }),
					(error: unknown) => ({ ok: false as const, error }),
				);

			await vi.waitFor(() => assert.equal(existsSync(`${insertGate}.parked`), true, "store.add() parked"), WAIT);

			// Exact authenticated child resumes while store.add() is parked. Release insertGate right after it
			// registers (within the 8.5 s server deadline) so commit delivers strictly to resumed.sessionId.
			const resumed = await resume(host, ownerSession, childName);
			writeFileSync(insertGate, "open");

			const outcome = await settled;
			if (!outcome.ok) throw outcome.error;
			assert.equal(outcome.value.queued, true, outcome.value.reason);
			await vi.waitFor(() => assert.equal(resumed.received.length, 1), WAIT);
			assert.equal(resumed.received[0]!.message.id, messageId);
		} finally {
			writeFileSync(insertGate, "open");
		}
	},
	DEADLINE_TEST_TIMEOUT_MS,
);
