import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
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
const { registerIntercomTool } = await import("../../packages/intercom/intercom-tool.js");
const { ReplyTracker } = await import("../../packages/intercom/reply-tracker.js");
const { ReplyWaiterRegistry } = await import("../../packages/intercom/reply-waiter.js");

type Client = InstanceType<typeof IntercomClient>;
type Message = import("../../packages/intercom/types.js").Message;
type ToolResult = { content: Array<{ text: string }>; isError: boolean; details?: Record<string, unknown> };
type Tool = {
	execute(
		id: string,
		params: { action: string; to?: string; message?: string },
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: object,
	): Promise<ToolResult>;
};

const BROKER_START_WAIT_MS = 90_000;
const WAIT = { timeout: 10_000, interval: 20 };
/** The file naming the send whose delivery record the broker cannot save: the commit holding it fails once. */
const unsavedIdFile = join(brokerFixture.agentDir, "unsaved-send-id");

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
			[BROKER_COMMIT_FAILS_FOR_ENV]: `file:${unsavedIdFile}`,
		},
		stdio: "ignore",
	});
	brokerFixture.trackBroker(broker);
	await brokerFixture.holdSession(getBrokerSocketPath(process.platform, brokerFixture.agentDir), BROKER_START_WAIT_MS);
}, BROKER_START_WAIT_MS + 5_000);
afterAll(() => brokerFixture.cleanup());

/**
 * The intercom tool over `client`, as a session wires it: a call that loses its connection reconnects that client, one
 * reconnect for all the calls waiting on it, and sends its message again with the same identity.
 */
function toolOver(client: Client, name: string, recipients: () => readonly Client[]): Tool {
	let tool: Tool | undefined;
	let reconnecting: Promise<void> | undefined;
	const reconnect = async () => {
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
	};
	registerIntercomTool(
		{
			registerTool(value: Tool) {
				tool = value;
			},
			async appendEntry() {},
		} as never,
		{
			ensureConnected: async () => {
				if (!client.isConnected()) {
					reconnecting ??= reconnect().finally(() => {
						reconnecting = undefined;
					});
					await reconnecting;
				}
				return client;
			},
			syncPresenceIdentity() {},
			resolveSessionTarget: async (_active: Client, target: string) =>
				recipients().find((candidate) => candidate.isConnected() && target === "recipient")?.sessionId ?? null,
			homeGroup: () => "default",
			setJoinedGroups() {},
			clearJoinedGroups() {},
			confirmSend: false,
			beginReplyWait: (from: string, replyTo: string, signal?: AbortSignal) =>
				new ReplyWaiterRegistry().begin(from, replyTo, signal),
			replyTracker: new ReplyTracker(),
		} as never,
	);
	assert.ok(tool);
	return tool;
}

test("two sends in flight from one session reach their recipient once each, in order, when the broker cannot save the first one's record", async () => {
	const recipient = await connect("recipient");
	const received: string[] = [];
	recipient.on("message", (_from: object, message: Message) => received.push(message.content.text));
	const sender = await connect("sender");
	sender.on("error", () => {});
	const tool = toolOver(sender, "sender", () => [recipient]);
	// The first call's message is the one whose record the broker cannot save. The second call is made while the
	// first is still unanswered, as two calls in one turn are.
	const rawSend = sender.send.bind(sender);
	let sends = 0;
	const firstSent = Promise.withResolvers<void>();
	sender.send = async (...args: Parameters<Client["send"]>) => {
		sends++;
		if (sends === 1) {
			writeFileSync(unsavedIdFile, String(args[1].messageId));
			const sent = rawSend(...args);
			firstSent.resolve();
			return sent;
		}
		return rawSend(...args);
	};
	const context = { sessionManager: { getSessionId: () => "host-session" }, hasUI: false };
	const first = tool.execute(
		"first-call",
		{ action: "send", to: "recipient", message: "first" },
		undefined,
		undefined,
		context,
	);
	await firstSent.promise;
	const second = tool.execute(
		"second-call",
		{ action: "send", to: "recipient", message: "second" },
		undefined,
		undefined,
		context,
	);
	const [firstResult, secondResult] = await Promise.all([first, second]);
	assert.equal(firstResult.isError, false, firstResult.content[0]?.text);
	assert.equal(secondResult.isError, false, secondResult.content[0]?.text);
	await vi.waitFor(() => assert.equal(received.length, 2), WAIT);
	assert.deepEqual(received, ["first", "second"], "the recipient gets each once, in the order they were sent");
	assert.ok(sends >= 3, "the first message was sent again after its connection ended");
}, 60_000);
