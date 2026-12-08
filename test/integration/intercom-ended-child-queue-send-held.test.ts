import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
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
	STORE_OPEN_WAIT_MS,
	tempDirs,
	untilGone,
	WAIT,
} from "./intercom-ended-child-queue-restart-helpers.js";

const SEND_HELD_TEST_TIMEOUT_MS = 120_000;

afterEach(cleanupEndedQueueRestartFixtures);
afterAll(cleanupEndedQueueRestartFixtures);

test(
	"a loaded ended-child queue send whose restore, count, and persist waits sum past 10 s succeeds instead of timing out",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-send-held-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const loadGate = join(directory, "load-gate");
		const takeOverGate = join(directory, "takeover-gate");
		const insertGate = join(directory, "insert-gate");
		const host = new Host(shared, undefined, loadGate, { takeOverGate, insertGate });

		await host.start();
		const ownerBefore = await owner(host, "send-held");
		const childName = "worker-send-held-1";
		await endedChild(host, ownerBefore, childName, "completed");
		const senderBefore = await connect(host, "send-held-sender");
		const seed = await senderBefore.client.send(childName, { text: "seed", wakeEndedRecipient: true });
		assert.equal(seed.queued, true, seed.reason);

		await host.kill();
		writeFileSync(loadGate, "closed");
		writeFileSync(takeOverGate, "closed");
		writeFileSync(insertGate, "closed");
		try {
			// Default production open/load wait bounds (2 s / 5 s): their sum with a slow durable persist exceeds 10 s.
			await host.start({
				[ENDED_QUEUE_OPEN_WAIT_ENV]: String(ENDED_QUEUE_OPEN_WAIT_MS),
				[ENDED_QUEUE_LOAD_WAIT_ENV]: String(ENDED_QUEUE_LOAD_WAIT_MS),
			});
			await vi.waitFor(() => assert.equal(existsSync(`${loadGate}.parked`), true, "load() parked"), WAIT);

			const ownerBack = await owner(host, "send-held", ownerBefore);
			const sender = await again(host, "send-held-sender", senderBefore);
			await markEnded(ownerBack, childName, "completed");

			const startedAt = performance.now();
			const settled = sender.client
				.send(childName, {
					text: "survives >10s combined ended-queue waits",
					wakeEndedRecipient: true,
				})
				.then(
					(value) => ({ ok: true as const, value }),
					(error: unknown) => ({ ok: false as const, error }),
				);

			// Phase 1 (restore): hold inside default 5 s ENDED_QUEUE_LOAD_WAIT_MS.
			await sleep(3_500);
			writeFileSync(loadGate, "open");
			await vi.waitFor(() => assert.equal(existsSync(`${takeOverGate}.parked`), true, "takeOver() parked"), WAIT);

			// Phase 2 (count): hold inside default 2 s ENDED_QUEUE_OPEN_WAIT_MS.
			await sleep(1_200);
			writeFileSync(takeOverGate, "open");
			await vi.waitFor(() => assert.equal(existsSync(`${insertGate}.parked`), true, "store.add() parked"), WAIT);

			// Phase 3 (persist): hold long enough that total elapsed > 10 s SEND_RESPONSE_TIMEOUT_MS.
			const remainingToExceedBase = Math.max(0, SEND_RESPONSE_TIMEOUT_MS + 1_200 - (performance.now() - startedAt));
			await sleep(remainingToExceedBase);
			writeFileSync(insertGate, "open");

			const outcome = await settled;
			if (!outcome.ok) throw outcome.error;
			const result = outcome.value;
			assert.ok(
				performance.now() - startedAt > SEND_RESPONSE_TIMEOUT_MS,
				"send elapsed time exceeded SEND_RESPONSE_TIMEOUT_MS",
			);
			assert.equal(result.queued, true, result.reason);
			assert.equal(result.target, RESUMING_RECIPIENT_TARGET);
		} finally {
			writeFileSync(loadGate, "open");
			writeFileSync(takeOverGate, "open");
			writeFileSync(insertGate, "open");
		}
	},
	SEND_HELD_TEST_TIMEOUT_MS,
);

test(
	"an ended-child queue send under a 60 s open-wait override extends the client past 10 s instead of timing out",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-send-held-60s-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const takeOverGate = join(directory, "takeover-gate");
		const host = new Host(shared, undefined, undefined, { takeOverGate });

		await host.start();
		const ownerBefore = await owner(host, "send-held-60s");
		const childName = "worker-send-held-60s-1";
		await endedChild(host, ownerBefore, childName, "completed");
		const senderBefore = await connect(host, "send-held-60s-sender");
		const seed = await senderBefore.client.send(childName, { text: "seed", wakeEndedRecipient: true });
		assert.equal(seed.queued, true, seed.reason);

		await host.kill();
		writeFileSync(takeOverGate, "closed");
		try {
			// 60 s open-wait override (`STORE_OPEN_WAIT_MS`): count wait past 10 s must extend via `send_held`.
			await host.start({ [ENDED_QUEUE_OPEN_WAIT_ENV]: String(STORE_OPEN_WAIT_MS) });
			await vi.waitFor(() => assert.equal(existsSync(`${takeOverGate}.parked`), true, "takeOver() parked"), WAIT);

			const ownerBack = await owner(host, "send-held-60s", ownerBefore);
			const sender = await again(host, "send-held-60s-sender", senderBefore);
			await markEnded(ownerBack, childName, "completed");

			const startedAt = performance.now();
			const settled = sender.client
				.send(childName, {
					text: "survives 11s count wait under 60s override",
					wakeEndedRecipient: true,
				})
				.then(
					(value) => ({ ok: true as const, value }),
					(error: unknown) => ({ ok: false as const, error }),
				);

			await sleep(SEND_RESPONSE_TIMEOUT_MS + 1_200);
			writeFileSync(takeOverGate, "open");

			const outcome = await settled;
			if (!outcome.ok) throw outcome.error;
			const result = outcome.value;
			assert.ok(
				performance.now() - startedAt > SEND_RESPONSE_TIMEOUT_MS,
				"count wait exceeded SEND_RESPONSE_TIMEOUT_MS",
			);
			assert.equal(result.queued, true, result.reason);
			assert.equal(result.target, RESUMING_RECIPIENT_TARGET);
		} finally {
			writeFileSync(takeOverGate, "open");
		}
	},
	SEND_HELD_TEST_TIMEOUT_MS,
);

test(
	"a genuinely dead broker still times out a wake send at the existing bound without send_held extensions",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-dead-broker-"));
		tempDirs.push(directory);
		const socketPath =
			process.platform === "win32"
				? `\\\\.\\pipe\\ecq-dead-${Date.now()}-${process.pid}`
				: join(directory, "dead-broker.sock");
		const sockets = new Set<net.Socket>();
		const server = net.createServer((socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.on(
				"data",
				createMessageReader(
					(message) => {
						if (typeof message !== "object" || message === null || Array.isArray(message)) return;
						if (message.type === "register") {
							writeMessage(socket, {
								type: "registered",
								sessionId: "dead-sender-1",
								group: "default",
								groups: ["default"],
								sessions: [],
							});
						}
						// Every subsequent frame (`send`, `list_groups` health check) is silently dropped: broker is dead.
					},
					() => {},
				),
			);
		});
		await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
		const client = new IntercomClient("dead-sender-ret", { brokerSocketPath: socketPath });
		client.on("error", () => {});
		try {
			await client.connect({
				name: "dead-sender",
				model: "test-model",
				cwd: directory,
				pid: process.pid,
				status: "idle",
				startedAt: Date.now(),
				lastActivity: Date.now(),
				group: "default",
				groups: ["default"],
			});
			const startedAt = performance.now();
			await assert.rejects(
				() => client.send("worker-missing-1", { text: "into the void", wakeEndedRecipient: true }),
				(error: Error) => {
					assert.equal(error.name, "IntercomBrokerTimeoutError");
					return true;
				},
			);
			const elapsedMs = performance.now() - startedAt;
			assert.ok(elapsedMs >= SEND_RESPONSE_TIMEOUT_MS - 250, `timed out too early: ${elapsedMs} ms`);
			assert.ok(elapsedMs < SEND_RESPONSE_TIMEOUT_MS + 10_000, `timed out too late (extended?): ${elapsedMs} ms`);
		} finally {
			await client.disconnect().catch(() => {});
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
		}
	},
	SEND_HELD_TEST_TIMEOUT_MS,
);

test(
	"an unauthorized cross-group sender probing a hidden persisted target during restore receives zero send_held frames",
	async () => {
		const directory = mkdtempSync(join(tmpdir(), "ecq-unauth-probe-"));
		tempDirs.push(directory);
		const shared = join(directory, "shared.sqlite");
		const loadGate = join(directory, "load-gate");
		const host = new Host(shared, undefined, loadGate);

		await host.start();
		const secretOwner = await connect(host, "secret-owner", { group: "secret-group", ownerToken: randomUUID() });
		const hiddenChildName = "worker-hidden-probe-1";
		const hiddenChild = await connect(host, hiddenChildName, {
			group: "secret-group",
			supervisor: await secretOwner.client.authorizeSupervisorChild(hiddenChildName),
		});
		const hiddenChildId = hiddenChild.client.sessionId;
		await hiddenChild.client.disconnect();
		await untilGone(secretOwner.client, hiddenChildId);
		await secretOwner.client.markEndedChildren([
			{
				childName: hiddenChildName,
				childId: `${hiddenChildName}:0`,
				outcome: "completed",
				aliases: [],
				messages: "wake",
			},
		]);
		const secretSender = await connect(host, "secret-sender", { group: "secret-group" });
		const seed = await secretSender.client.send(hiddenChildName, { text: "secret", wakeEndedRecipient: true });
		assert.equal(seed.queued, true, seed.reason);

		await host.kill();
		writeFileSync(loadGate, "closed");
		let probeSocket: net.Socket | undefined;
		try {
			await host.start();
			await vi.waitFor(() => assert.equal(existsSync(`${loadGate}.parked`), true, "load() parked"), WAIT);

			// Connect a raw wire client in a different group ("outsider-group") to observe every frame from the broker.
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

			const probeMessageId = "unauth-probe-msg-1";
			writeMessage(probeSocket, {
				type: "send",
				to: hiddenChildName,
				awaitRestoringRecipient: true,
				wakeEndedRecipient: true,
				attemptId: "attempt-unauth-1",
				message: {
					id: probeMessageId,
					timestamp: Date.now(),
					content: { text: "probing hidden target" },
				},
			});

			// Wait briefly while loadGate remains closed, then release restore.
			await sleep(300);
			writeFileSync(loadGate, "open");

			await vi.waitFor(
				() =>
					assert.ok(
						frames.some((frame) => frame.type === "delivery_failed" && frame.messageId === probeMessageId),
						"unauthorized probe eventually fails with delivery_failed",
					),
				WAIT,
			);
			const heldFrames = frames.filter((frame) => frame.type === "send_held" && frame.messageId === probeMessageId);
			assert.deepEqual(heldFrames, [], "unauthorized cross-group probe must never receive send_held");
			const failure = frames.find((frame) => frame.type === "delivery_failed" && frame.messageId === probeMessageId);
			assert.equal(failure?.reason, "Session not found");
		} finally {
			probeSocket?.destroy();
			writeFileSync(loadGate, "open");
		}
	},
	SEND_HELD_TEST_TIMEOUT_MS,
);
