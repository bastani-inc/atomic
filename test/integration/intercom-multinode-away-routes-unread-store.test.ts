import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, test, vi } from "vitest";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import { queryIntercomBroker } from "../../packages/intercom/broker/control.js";
import {
	BROKER_STORE_OPEN_DELAY_ENV,
	BROKER_STORE_PREPARATION_WAIT_ENV,
} from "../../packages/intercom/broker/crash-points.js";
import { HELD_FOR_AWAY_ASKER_TARGET } from "../../packages/intercom/broker/held-reply-targets.js";
import { BROKER_LEASE_RENEW_INTERVAL_MS } from "../../packages/intercom/broker/multinode-state-store.js";
import { getBrokerAwayAsksPath, getBrokerSocketPath } from "../../packages/intercom/broker/paths.js";
import { getJitiCliPath } from "../../packages/intercom/broker/spawn.js";
import {
	TWO_BROKER_HARNESS_START_TIMEOUT_MS,
	type TwoBrokerClient,
	TwoBrokerHarness,
} from "../helpers/intercom-two-broker-harness.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const extensionDir = resolve(import.meta.dirname, "../../packages/intercom");
const WAIT = { timeout: 15_000, interval: 50 };

let harness: TwoBrokerHarness;

beforeAll(async () => {
	harness = await TwoBrokerHarness.start();
}, TWO_BROKER_HARNESS_START_TIMEOUT_MS);

afterAll(() => harness?.cleanup(), TWO_BROKER_HARNESS_START_TIMEOUT_MS);

test(
	"restarting broker with an unread durable away-ask file does not retire predecessor or advertise home lease, keeping peer replies retryable until readable (#4997)",
	async () => {
		const askId = randomUUID();
		const group = `g-${randomUUID().slice(0, 8)}`;
		const outcomes: string[] = [];
		const watch = (client: TwoBrokerClient) => {
			client.client.on("message", (_from: unknown, msg: { replyTo?: string; replyError?: string }) => {
				if (msg.replyTo === askId) outcomes.push(msg.replyError === undefined ? "reply" : "failed");
			});
		};
		const asker = await harness.connect("b", `asker-${randomUUID().slice(0, 8)}`, { group, beforeConnect: watch });
		const recipient = await harness.connect("b", `recipient-${randomUUID().slice(0, 8)}`, { group });
		const ids = { asker: asker.sessionId, recipient: recipient.sessionId };
		const sent = await asker.client.send(ids.recipient, { messageId: askId, text: "q?", expectsReply: true });
		assert.equal(sent.delivered, true, sent.reason);
		await vi.waitFor(() => assert.equal(recipient.messagesWithId(askId).length, 1), WAIT);

		await harness.stopBroker("b", "SIGKILL");
		const askerOnA = await harness.connect("a", asker.name, {
			group,
			returnAddress: asker.returnAddress,
			preferredSessionId: ids.asker,
			beforeConnect: watch,
		});
		const recipientOnA = await harness.connect("a", recipient.name, {
			group,
			returnAddress: recipient.returnAddress,
			preferredSessionId: ids.recipient,
		});
		assert.deepEqual({ asker: askerOnA.sessionId, recipient: recipientOnA.sessionId }, ids);

		// Age broker b's crashed membership lease past BROKER_UNRESPONSIVE_AFTER_MS without sleeping 20 s.
		const shared = await harness.openSharedStorage("a");
		const leasesBefore = await shared.all<{ key: string; subject_json: string }>(
			"SELECT key, subject_json FROM mn_intercom_leases WHERE kind = 'broker' AND holder_id IS NOT NULL",
		);
		const crashedB = leasesBefore.find((row) => {
			const parsed = JSON.parse(row.subject_json) as { instanceKey?: string };
			return parsed.instanceKey?.endsWith(harness.socketPath("b"));
		});
		assert.ok(crashedB !== undefined, "crashed broker b lease exists");
		await shared.run(
			"UPDATE mn_intercom_leases SET renewed_at = renewed_at - ?, write_mark = CASE WHEN write_mark = 1 THEN 2 ELSE 1 END WHERE kind = 'broker' AND key = ?",
			2 * BROKER_LEASE_RENEW_INTERVAL_MS,
			crashedB.key,
		);

		// Lock broker b's away-asks.sqlite exclusively and start broker b with a 500 ms preparation wait so
		// prepareStores() times out and openDeliveredMessages() falls back to memory without reading disk routes.
		const lock = new DatabaseSync(getBrokerAwayAsksPath(harness.agentDir("b")));
		lock.exec("BEGIN EXCLUSIVE");
		let locked = true;
		const releaseLock = () => {
			if (!locked) return;
			locked = false;
			lock.exec("ROLLBACK");
			lock.close();
		};
		const fallbackBroker = spawn(
			process.execPath,
			[getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")],
			{
				env: {
					...process.env,
					ATOMIC_CODING_AGENT_DIR: harness.agentDir("b"),
					[BROKER_STORE_OPEN_DELAY_ENV]: "0",
					[BROKER_STORE_PREPARATION_WAIT_ENV]: "500",
				},
				stdio: "ignore",
			},
		);
		try {
			await vi.waitFor(async () => {
				assert.equal(fallbackBroker.exitCode, null, "fallback broker exited unexpectedly");
				const status = await queryIntercomBroker(harness.agentDir("b"));
				assert.equal(status.state, "running");
				// Must settle to "unavailable" rather than "on" while away-asks.sqlite is unread on disk.
				assert.notEqual(status.report.multiNode.status, "starting");
				assert.equal(
					status.report.multiNode.status,
					"unavailable",
					`expected unavailable with unread away-asks.sqlite, got ${JSON.stringify(status.report.multiNode)}`,
				);
			}, WAIT);

			// Crashed predecessor's lease is still untouched and peer replies stay retryable route_unavailable.
			const leasesDuring = await shared.all<{ key: string }>(
				"SELECT key FROM mn_intercom_leases WHERE kind = 'broker' AND holder_id IS NOT NULL",
			);
			assert.ok(
				leasesDuring.some((row) => row.key === crashedB.key),
				"crashed broker lease was not retired",
			);
			const refused = await recipientOnA.client.send(ids.asker, {
				text: "answer-during-unread",
				replyTo: askId,
				requirePendingReply: true,
				expectedRecipientId: ids.asker,
			});
			assert.equal(refused.delivered, false);
			assert.equal(refused.reasonCode, "route_unavailable", refused.reason);
			assert.deepEqual(outcomes, []);

			// Release the file lock WITHOUT restarting fallbackBroker: once the timed-out preparation worker exits,
			// startMultiNode retries opening durable away-asks.sqlite, publishes the route, retires the crashed lease,
			// transitions multiNode to "on", and peer replies deliver without needing a broker restart.
			releaseLock();
			await vi.waitFor(async () => {
				assert.equal(fallbackBroker.exitCode, null, "fallback broker exited unexpectedly during recovery");
				const status = await queryIntercomBroker(harness.agentDir("b"));
				assert.equal(status.state, "running");
				assert.equal(
					status.report.multiNode.status,
					"on",
					`expected multi-node recovery without restart, got ${JSON.stringify(status.report.multiNode)}`,
				);
			}, WAIT);
			const replied = await recipientOnA.client.send(ids.asker, {
				text: "answer-after-recovery-without-restart",
				replyTo: askId,
				requirePendingReply: true,
				expectedRecipientId: ids.asker,
			});
			assert.equal(replied.delivered, true, replied.reason);
			await vi.waitFor(() => assert.deepEqual(outcomes, ["reply"]), WAIT);
		} finally {
			fallbackBroker.kill("SIGKILL");
			await new Promise<void>((resolveExit) => {
				if (fallbackBroker.exitCode !== null || fallbackBroker.signalCode !== null) resolveExit();
				else fallbackBroker.once("close", () => resolveExit());
			});
			releaseLock();
		}

		for (const client of [recipientOnA, askerOnA]) await harness.disconnect(client);
	},
	TWO_BROKER_HARNESS_START_TIMEOUT_MS + 30_000,
);

test("an unopenable away-ask file does not retry durable opens on per-send deliveredMessages lookups (#4997)", async () => {
	const agentDir = makeTempDirectory("intercom-unopenable-away-");
	// Placing a directory at the SQLite file path guarantees every durable AwayAsks open fails.
	mkdirSync(getBrokerAwayAsksPath(agentDir), { recursive: true });
	let stderr = "";
	const broker = spawn(process.execPath, [getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")], {
		env: {
			...process.env,
			ATOMIC_CODING_AGENT_DIR: agentDir,
			ATOMIC_STORAGE: "",
			[BROKER_STORE_OPEN_DELAY_ENV]: "0",
		},
		stdio: ["ignore", "ignore", "pipe"],
	});
	broker.stderr?.on("data", (chunk: Buffer | string) => {
		stderr += String(chunk);
	});
	const socketPath = getBrokerSocketPath(process.platform, agentDir);
	const sender = new IntercomClient(randomUUID(), { brokerSocketPath: socketPath });
	const receiver = new IntercomClient(randomUUID(), { brokerSocketPath: socketPath });
	sender.on("error", () => {});
	receiver.on("error", () => {});
	try {
		await vi.waitFor(async () => {
			assert.equal(broker.exitCode, null, "broker exited unexpectedly");
			const status = await queryIntercomBroker(agentDir);
			assert.equal(status.state, "running");
		}, WAIT);
		const now = Date.now();
		await sender.connect({
			name: "sender",
			model: "test",
			cwd: agentDir,
			pid: process.pid,
			startedAt: now,
			lastActivity: now,
			status: "idle",
			group: "default",
		});
		await receiver.connect({
			name: "receiver",
			model: "test",
			cwd: agentDir,
			pid: process.pid,
			startedAt: now,
			lastActivity: now,
			status: "idle",
			group: "default",
		});
		const receiverId = receiver.sessionId!;
		for (let i = 0; i < 20; i++) {
			const res = await sender.send(receiverId, { text: `ping-${i}` });
			assert.equal(res.delivered, true, res.reason);
		}
		const reopenErrors = (stderr.match(/Intercom broker keeps away asks in memory only:/g) ?? []).length;
		assert.equal(
			reopenErrors,
			1,
			`expected exactly 1 fallback open across 20 sends, got ${reopenErrors}:\n${stderr}`,
		);
	} finally {
		sender.disconnect();
		receiver.disconnect();
		broker.kill("SIGKILL");
		await new Promise<void>((resolveExit) => {
			if (broker.exitCode !== null || broker.signalCode !== null) resolveExit();
			else broker.once("close", () => resolveExit());
		});
		removeTempDirectory(agentDir);
	}
}, 30_000);

test(
	"constructor-error fallback preserves dormant away asks across later durable recovery without restart (#4997)",
	async () => {
		const askId = randomUUID();
		const group = `g-${randomUUID().slice(0, 8)}`;
		const outcomes: string[] = [];
		// Stop broker b, replace its away-asks.sqlite with a directory so durable `new AwayAsks` throws in
		// `openDeliveredMessages` (constructor error, NOT preparation timeout), and start broker b cleanly.
		await harness.stopBroker("b", "SIGKILL");
		const awayPath = getBrokerAwayAsksPath(harness.agentDir("b"));
		rmSync(awayPath, { recursive: true, force: true });
		mkdirSync(awayPath, { recursive: true });
		const recoveryBroker = spawn(
			process.execPath,
			[getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")],
			{
				env: {
					...process.env,
					ATOMIC_CODING_AGENT_DIR: harness.agentDir("b"),
					[BROKER_STORE_OPEN_DELAY_ENV]: "0",
				},
				stdio: "ignore",
			},
		);
		const socketPathB = getBrokerSocketPath(process.platform, harness.agentDir("b"));
		const askerReturn = randomUUID();
		const replierReturn = randomUUID();
		const askerOnB = new IntercomClient(askerReturn, { brokerSocketPath: socketPathB });
		const replierOnB = new IntercomClient(replierReturn, { brokerSocketPath: socketPathB });
		askerOnB.on("error", () => {});
		replierOnB.on("error", () => {});
		try {
			await vi.waitFor(async () => {
				assert.equal(recoveryBroker.exitCode, null, "broker b exited unexpectedly");
				const status = await queryIntercomBroker(harness.agentDir("b"));
				assert.equal(status.state, "running");
				assert.equal(status.report.multiNode.status, "unavailable");
			}, WAIT);

			// Connect two sessions on broker b while it runs in constructor-error fallback mode, record a local ask,
			// and disconnect asker so the ask is kept in the in-memory fallback store.
			const now = Date.now();
			await askerOnB.connect({
				name: `asker-fb-${randomUUID().slice(0, 8)}`,
				model: "test",
				cwd: harness.agentDir("b"),
				pid: process.pid,
				startedAt: now,
				lastActivity: now,
				status: "idle",
				group,
			});
			await replierOnB.connect({
				name: `replier-fb-${randomUUID().slice(0, 8)}`,
				model: "test",
				cwd: harness.agentDir("b"),
				pid: process.pid,
				startedAt: now,
				lastActivity: now,
				status: "idle",
				group,
			});
			const askerId = askerOnB.sessionId!;
			const replierId = replierOnB.sessionId!;
			const sent = await askerOnB.send(replierId, { messageId: askId, text: "fallback-ask", expectsReply: true });
			assert.equal(sent.delivered, true, sent.reason);
			await askerOnB.disconnect({ resumable: true });
			await vi.waitFor(
				async () => assert.ok(!(await replierOnB.listSessions()).some((session) => session.id === askerId)),
				WAIT,
			);

			// Remove the blocking directory WITHOUT restarting broker b: retryDurableAwayAsks() opens durable
			// away-asks.sqlite, adopts the fallback ask via adoptFrom(), and transitions multiNode to "on".
			rmSync(awayPath, { recursive: true, force: true });
			await vi.waitFor(async () => {
				assert.equal(recoveryBroker.exitCode, null, "broker b exited during recovery");
				const status = await queryIntercomBroker(harness.agentDir("b"));
				assert.equal(status.state, "running");
				assert.equal(status.report.multiNode.status, "on", JSON.stringify(status.report.multiNode));
			}, WAIT);

			// Because the ask went dormant while multi-node was unavailable (so its asker was never written to shared
			// knownSessions), replying while the asker is still away holds the reply locally on broker b (as on main),
			// and delivers it once the asker reconnects to broker b under the same returnAddress.
			const replied = await replierOnB.send(askerId, {
				text: "answer-after-fallback-adoption",
				replyTo: askId,
				requirePendingReply: true,
				expectedRecipientId: askerId,
			});
			assert.equal(replied.queued, true, JSON.stringify(replied));
			assert.equal(replied.target, HELD_FOR_AWAY_ASKER_TARGET, JSON.stringify(replied));

			const askerBackOnB = new IntercomClient(askerReturn, {
				brokerSocketPath: socketPathB,
				preferredSessionId: askerId,
				acknowledgesReceipt: true,
			});
			askerBackOnB.on("error", () => {});
			askerBackOnB.on("message", (_from: unknown, msg: { id: string; replyTo?: string; replyError?: string }) => {
				if (msg.replyTo === askId) outcomes.push(msg.replyError === undefined ? "reply" : "failed");
				askerBackOnB.acknowledgeReceived(msg.id);
			});
			try {
				await askerBackOnB.connect({
					name: `asker-fb-back-${randomUUID().slice(0, 8)}`,
					model: "test",
					cwd: harness.agentDir("b"),
					pid: process.pid,
					startedAt: Date.now(),
					lastActivity: Date.now(),
					status: "idle",
					group,
				});
				await vi.waitFor(() => assert.deepEqual(outcomes, ["reply"]), WAIT);
			} finally {
				askerBackOnB.disconnect();
			}
		} finally {
			askerOnB.disconnect();
			replierOnB.disconnect();
			recoveryBroker.kill("SIGKILL");
			await new Promise<void>((resolveExit) => {
				if (recoveryBroker.exitCode !== null || recoveryBroker.signalCode !== null) resolveExit();
				else recoveryBroker.once("close", () => resolveExit());
			});
			rmSync(awayPath, { recursive: true, force: true });
		}
	},
	TWO_BROKER_HARNESS_START_TIMEOUT_MS + 30_000,
);
