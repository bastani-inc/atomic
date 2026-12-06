import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, test, vi } from "vitest";
import { IntercomBrokerFixture } from "../helpers/intercom-broker-fixture.js";

const repoRoot = resolve(import.meta.dirname, "../..");
const brokerFixture = new IntercomBrokerFixture(mkdtempSync(join(tmpdir(), "unsaved-send-order-")));
brokerFixture.overrideAgentDir();
const { getBrokerSocketPath } = await import("../../packages/intercom/broker/paths.js");
const { getJitiCliPath } = await import("../../packages/intercom/broker/spawn.js");
const { IntercomClient } = await import("../../packages/intercom/broker/client.js");
const { BROKER_COMMIT_FAILS_FOR_ENV } = await import("../../packages/intercom/broker/crash-points.js");

type Client = InstanceType<typeof IntercomClient>;
type Message = import("../../packages/intercom/types.js").Message;

const BROKER_START_WAIT_MS = 90_000;
const WAIT = { timeout: 10_000, interval: 20 };
/** The send whose delivery record the broker cannot save: the commit holding it fails once. */
const UNSAVED_ID = randomUUID();

let broker: ChildProcess | undefined;

async function connect(name: string, returnAddress = randomUUID()): Promise<Client> {
	const client = new IntercomClient(returnAddress);
	await client.connect({
		name,
		model: "test-model",
		cwd: repoRoot,
		pid: process.pid,
		status: "idle",
		startedAt: Date.now(),
		lastActivity: Date.now(),
		group: "default",
		groups: ["default"],
	});
	brokerFixture.onCleanup(() => client.disconnect().catch(() => undefined));
	return client;
}

beforeAll(async () => {
	const extensionDir = join(repoRoot, "packages/intercom");
	broker = spawn(process.execPath, [getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")], {
		env: {
			...process.env,
			ATOMIC_CODING_AGENT_DIR: brokerFixture.agentDir,
			[BROKER_COMMIT_FAILS_FOR_ENV]: UNSAVED_ID,
		},
		stdio: "ignore",
	});
	brokerFixture.trackBroker(broker);
	await brokerFixture.holdSession(getBrokerSocketPath(process.platform, brokerFixture.agentDir), BROKER_START_WAIT_MS);
}, BROKER_START_WAIT_MS + 5_000);
afterAll(() => brokerFixture.cleanup());

test("two sends in flight from one session reach their recipient in order when the broker cannot save the first one's record", async () => {
	const recipient = await connect("recipient");
	const received: string[] = [];
	recipient.on("message", (_from: object, message: Message) => received.push(message.id));
	const senderAddress = randomUUID();
	const sender = await connect("sender", senderAddress);
	const laterId = randomUUID();
	const outcome = (sent: Promise<{ readonly delivered: boolean; readonly reason?: string }>) =>
		sent.catch((error: unknown) => ({ delivered: false, reason: String(error) }));

	// The first send's record goes into a batch whose commit fails. The second is sent before the session has acted on
	// the first one's answer, and the broker reads it after that failed commit, in a batch of its own.
	const first = outcome(sender.send("recipient", { messageId: UNSAVED_ID, text: "first" }));
	const firstAnswered = Promise.withResolvers<void>();
	void first.then(() => firstAnswered.resolve());
	await firstAnswered.promise;
	const second = outcome(sender.send("recipient", { messageId: laterId, text: "second" }));
	const [unsaved, later] = await Promise.all([first, second]);
	assert.equal(unsaved.delivered, false);
	assert.match(unsaved.reason ?? "", /was not sent; send it again/);
	assert.equal(
		later.delivered,
		false,
		"the second send is not delivered ahead of the first, on the connection that sent both",
	);

	// The session's client sends both again on a new connection, in order: the recipient gets them in that order.
	await vi.waitFor(async () => {
		const sessions = await recipient.listSessions();
		assert.equal(
			sessions.some((session) => session.name === "sender"),
			false,
		);
	}, WAIT);
	const reconnected = await connect("sender", senderAddress);
	assert.equal((await reconnected.send("recipient", { messageId: UNSAVED_ID, text: "first" })).delivered, true);
	assert.equal((await reconnected.send("recipient", { messageId: laterId, text: "second" })).delivered, true);
	await vi.waitFor(() => assert.equal(received.length, 2), WAIT);
	assert.deepEqual(received, [UNSAVED_ID, laterId]);
}, 60_000);
