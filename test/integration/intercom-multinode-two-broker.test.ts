import assert from "node:assert/strict";
import type { PendingRecoveryDelivery } from "@bastani/atomic";
import { afterAll, beforeAll, beforeEach, test } from "vitest";
import { planIntercomRecoveryReplay } from "../../packages/intercom/session-recovery.js";
import {
	BROKER_START_ALLOWANCE_MS,
	type ReceivedFrame,
	TwoBrokerHarness,
} from "../helpers/intercom-two-broker-harness.js";
import {
	assertUnrouted,
	REAL_BROKERS_HOOK_TIMEOUT_MS,
	unique,
	waitForMessage,
} from "./intercom-multinode-two-broker-helpers.js";

/** A broker restart, then the scenario's own connections and checks. */
const BROKER_RESTART_TEST_TIMEOUT_MS = BROKER_START_ALLOWANCE_MS + 30_000;
let harness: TwoBrokerHarness;

beforeAll(async () => {
	harness = await TwoBrokerHarness.start();
}, REAL_BROKERS_HOOK_TIMEOUT_MS);
afterAll(() => harness?.cleanup(), REAL_BROKERS_HOOK_TIMEOUT_MS);
beforeEach(() => harness.ensureBrokersRunning(), REAL_BROKERS_HOOK_TIMEOUT_MS);

test(
	"harness self-test: two brokers on separate sockets each serve only their own clients and share one storage file",
	async () => {
		assert.notEqual(harness.socketPath("a"), harness.socketPath("b"));
		assert.notEqual(harness.agentDir("a"), harness.agentDir("b"));
		assert.ok(harness.brokerPid("a") !== undefined && harness.brokerPid("b") !== undefined);
		assert.notEqual(harness.brokerPid("a"), harness.brokerPid("b"));

		const onA = await harness.connect("a", unique("self-a"));
		const onB = await harness.connect("b", unique("self-b"));
		assert.ok((await onA.client.listSessions()).some((session) => session.id === onA.sessionId));
		assert.ok((await onB.client.listSessions()).some((session) => session.id === onB.sessionId));

		const fromA = await harness.openSharedStorage("a");
		const fromB = await harness.openSharedStorage("b");
		assert.deepEqual(fromA.descriptor, fromB.descriptor);
		assert.equal(fromA.descriptor.location, harness.sharedDatabasePath);
		await fromA.exec("CREATE TABLE IF NOT EXISTS harness_probe (node TEXT NOT NULL)");
		await fromA.run("INSERT INTO harness_probe VALUES (?)", "a");
		await fromB.run("INSERT INTO harness_probe VALUES (?)", "b");
		for (const database of [fromA, fromB]) {
			const rows = await database.all("SELECT node FROM harness_probe ORDER BY node");
			assert.deepEqual(
				rows.map((row) => row.node),
				["a", "b"],
			);
		}

		await harness.stopBroker("b", "SIGTERM");
		assert.equal(onB.disconnected, true);
		assert.equal(onA.disconnected, false);
		assert.equal(onA.client.isConnected(), true);
		assert.ok((await onA.client.listSessions()).some((session) => session.id === onA.sessionId));
		await harness.startBroker("b");
		assert.equal(harness.isBrokerRunning("b"), true);
	},
	BROKER_RESTART_TEST_TIMEOUT_MS,
);

/** A message the recipient saved but had not shown when it restarted (#3761 recovery replay). */
function savedCard(frame: ReceivedFrame): PendingRecoveryDelivery {
	return {
		entryId: `entry-${frame.message.id}`,
		customType: "intercom_message",
		content: frame.message.content.text,
		details: { from: frame.from, message: frame.message, bodyText: frame.message.content.text },
		timestamp: new Date(frame.message.timestamp).toISOString(),
		stageAdmissionKey: `intercom:${frame.message.id}`,
		delivery: "steer",
	};
}

test("on resume, a saved message from a live sender on the other node replays exactly as one from a local sender", async ({
	annotate,
}) => {
	const group = unique("resume");
	const recipient = await harness.connect("b", unique("resume-recipient"), { group });
	const localSender = await harness.connect("b", unique("resume-local"), { group });
	const remoteSender = await harness.connect("a", unique("resume-remote"), { group });
	const isolated = await harness.connect("a", unique("resume-isolated"), { group: unique("elsewhere") });
	const fromLocal = await localSender.client.send(recipient.name, { text: "saved before the restart" });
	const localFrame = await waitForMessage(recipient, fromLocal.id);
	if (!harness.multiNodeRouting) {
		await annotate("multi-node routing not advertised: asserted that nothing crosses brokers");
		await assertUnrouted(remoteSender, recipient);
		return;
	}
	const fromRemote = await remoteSender.client.send(recipient.name, { text: "saved before the restart" });
	const remoteFrame = await waitForMessage(recipient, fromRemote.id);

	const peers = await recipient.client.listSessions();
	assert.ok(
		peers.some((peer) => peer.id === remoteSender.sessionId),
		"a live remote sender is a listed peer",
	);
	assert.ok(!peers.some((peer) => peer.id === isolated.sessionId), "group isolation applies to remote sessions");
	const plan = planIntercomRecoveryReplay([savedCard(localFrame), savedCard(remoteFrame)], peers);
	assert.deepEqual(
		plan.decisions?.map((decision) => decision.action),
		["replay", "replay"],
	);
	assert.deepEqual(plan.notices ?? [], []);
});
