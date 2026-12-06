import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, test, vi } from "vitest";
import type { LostEndedQueuedMessage } from "../../packages/intercom/broker/client.js";
import { getBrokerSocketPath } from "../../packages/intercom/broker/paths.js";
import { INTERCOM_INBOX_ENTRY } from "../../packages/intercom/durable-inbox.js";
import { OUTBOUND_ASK_ENTRY } from "../../packages/intercom/outbound-asks.js";
import type { Message, SessionInfo } from "../../packages/intercom/types.js";
import { IntercomBrokerFixture } from "../helpers/intercom-broker-fixture.js";
import { IntercomWireProxy, type WireFrame } from "../helpers/intercom-wire-proxy.js";
import { removeTestDirectory } from "../helpers/test-directory-removal.js";

vi.mock("../../packages/intercom/broker/spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/intercom/broker/spawn.js")>()),
	spawnBrokerIfNeeded: async () => {},
}));

const repoRoot = resolve(import.meta.dirname, "../..");
const extensionDir = join(repoRoot, "packages/intercom");
const brokerAgentDir = mkdtempSync(join(tmpdir(), "ion-b-"));
const frontAgentDir = mkdtempSync(join(tmpdir(), "ion-f-"));
const brokerSocketPath = getBrokerSocketPath(process.platform, brokerAgentDir);
const frontSocketPath = getBrokerSocketPath(process.platform, frontAgentDir);
const originalAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;
const originalLegacyAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.ATOMIC_CODING_AGENT_DIR = frontAgentDir;
delete process.env.PI_CODING_AGENT_DIR;
mkdirSync(join(frontAgentDir, "intercom"), { recursive: true });

const { IntercomClient } = await import("../../packages/intercom/broker/client.js");
const { getJitiCliPath } = await vi.importActual<typeof import("../../packages/intercom/broker/spawn.js")>(
	"../../packages/intercom/broker/spawn.js",
);
const { default: intercomHeavy } = await import("../../packages/intercom/index-heavy.js");

const REAL_BROKER_TEST_TIMEOUT_MS = 90_000;
const BROKER_STARTUP_TIMEOUT_MS = 60_000;
/** Longer than the inbox's tries of a failing save (100 ms, then 500 ms more) and the card's delivery. */
const WAIT = { timeout: 15_000, interval: 25 } as const;
const SESSION_ID = "own-notice-session";

const brokerFixture = new IntercomBrokerFixture(brokerAgentDir);
const proxy = new IntercomWireProxy(frontSocketPath, brokerSocketPath);

type Handler = (event: object, ctx: object) => unknown;
interface ToolResult {
	readonly isError: boolean;
	readonly content: ReadonlyArray<{ readonly text: string }>;
	readonly structuredContent?: { readonly outbound?: ReadonlyArray<{ readonly askId: string }> };
}
interface Tool {
	readonly name: string;
	execute(id: string, params: object, signal: undefined, update: undefined, ctx: object): Promise<ToolResult>;
}
interface ShownCard {
	readonly customType: string;
	readonly details: { readonly from: SessionInfo; readonly message: Message };
}
type BranchEntry =
	| { readonly type: "custom"; readonly customType: string; readonly data?: object }
	| ({ readonly type: "custom_message" } & ShownCard);

const handlers = new Map<string, Handler[]>();
const tools = new Map<string, Tool>();
const entries: BranchEntry[] = [];
const shown: ShownCard[] = [];
/** While set, every save of an arriving message into the inbox fails, as a store that keeps refusing that write. */
let inboxSavesFail = false;
const pi = {
	on(eventName: string, handler: Handler) {
		handlers.set(eventName, [...(handlers.get(eventName) ?? []), handler]);
	},
	registerTool(tool: Tool) {
		tools.set(tool.name, tool);
	},
	registerCommand() {},
	registerShortcut() {},
	registerMessageRenderer() {},
	async appendEntries(records: readonly { customType: string; data?: object }[]) {
		if (inboxSavesFail && records.some((record) => record.customType === INTERCOM_INBOX_ENTRY))
			throw new Error("database is locked");
		for (const { customType, data } of records) entries.push({ type: "custom", customType, data });
	},
	async appendEntry(customType: string, data?: object) {
		entries.push({ type: "custom", customType, data });
	},
	async sendMessage(card: ShownCard) {
		shown.push(card);
		entries.push({ type: "custom_message", ...card });
	},
	async sendMessages(cards: readonly ShownCard[]) {
		for (const card of cards) await this.sendMessage(card);
	},
	getSessionName: () => "own-notice-asker",
	setSessionName() {},
	getActiveTools: () => [],
	setActiveTools() {},
	events: { on: () => () => {}, emit() {} },
};
const context = {
	hasUI: false,
	cwd: repoRoot,
	isIdle: () => true,
	model: { id: "test-model" },
	sessionManager: {
		getSessionId: () => SESSION_ID,
		getEntries: () => entries,
		getBranch: () => entries,
	},
	ui: { confirm: async () => true, notify() {} },
};

/** Clients the test itself connects as peers. */
const ownClients = new WeakSet<object>();
/** The clients this test's session connected with, in order: the last one is its live connection. */
const sessionClients: InstanceType<typeof IntercomClient>[] = [];
const connect = IntercomClient.prototype.connect;
vi.spyOn(IntercomClient.prototype, "connect").mockImplementation(function (
	this: InstanceType<typeof IntercomClient>,
	...args: Parameters<typeof connect>
) {
	if (!ownClients.has(this)) sessionClients.push(this);
	return connect.apply(this, args);
});

beforeAll(async () => {
	brokerFixture.trackBroker(
		spawn(process.execPath, [getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")], {
			env: { ...process.env, ATOMIC_CODING_AGENT_DIR: brokerAgentDir, PI_CODING_AGENT_DIR: undefined },
			stdio: "ignore",
		}),
	);
	await brokerFixture.holdSession(brokerSocketPath, BROKER_STARTUP_TIMEOUT_MS);
	await proxy.listen();
	intercomHeavy(pi as never);
	for (const handler of handlers.get("session_start") ?? []) {
		await handler({ type: "session_start", reason: "startup" }, context);
	}
	const status = await run({ action: "status" });
	assert.equal(status.isError, false, status.content[0]?.text);
}, REAL_BROKER_TEST_TIMEOUT_MS);

afterAll(async () => {
	try {
		for (const handler of handlers.get("session_shutdown") ?? []) {
			await Promise.resolve(handler({ type: "session_shutdown", reason: "quit" }, context)).catch(() => {});
		}
		await proxy.close();
		await brokerFixture.cleanup();
	} finally {
		if (originalAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
		else process.env.ATOMIC_CODING_AGENT_DIR = originalAgentDir;
		if (originalLegacyAgentDir !== undefined) process.env.PI_CODING_AGENT_DIR = originalLegacyAgentDir;
		removeTestDirectory(frontAgentDir, { retries: 20, retryDelayMs: 50 });
	}
});

function run(params: object): Promise<ToolResult> {
	const tool = tools.get("intercom");
	assert.ok(tool, "the intercom tool is registered");
	return tool.execute("own-notice", params, undefined, undefined, context);
}

async function peer(name: string) {
	const client = new IntercomClient(name, { brokerSocketPath });
	ownClients.add(client);
	client.on("error", () => {});
	const received: Message[] = [];
	client.on("message", (_from: SessionInfo, message: Message) => received.push(message));
	const now = Date.now();
	await client.connect({
		name,
		model: "test-model",
		cwd: repoRoot,
		pid: process.pid,
		startedAt: now,
		lastActivity: now,
	});
	return { client, received };
}

function cardsFor(messageId: string): ShownCard[] {
	return shown.filter((card) => card.details.message.id === messageId);
}

/** The asks this session still waits on, as the intercom tool lists them. */
async function pendingAskIds(): Promise<string[]> {
	const pending = await run({ action: "pending" });
	assert.equal(pending.isError, false, pending.content[0]?.text);
	return (pending.structuredContent?.outbound ?? []).map(({ askId }) => askId);
}

/** Counts how often the session's live connection drops from now on. */
function countDrops(): { readonly drops: () => number; readonly stop: () => void } {
	const client = sessionClients.at(-1);
	assert.ok(client, "the session is connected");
	let drops = 0;
	const dropped = () => {
		drops++;
	};
	client.on("disconnected", dropped);
	return { drops: () => drops, stop: () => client.off("disconnected", dropped) };
}

/** A broker from before #5004 sends an ask's failure as this frame, once, whatever the asker confirms. */
function asLegacyFailure(frame: WireFrame): WireFrame {
	const message = frame.message as { id?: string; replyTo?: string; replyError?: string } | undefined;
	const from = frame.from as { id?: string; name?: string } | undefined;
	if (frame.type !== "message" || message?.replyError === undefined || !message.id?.startsWith("ended:")) return frame;
	return {
		type: "peer_disconnected",
		replyTo: message.replyTo ?? "",
		peerSessionId: from?.id ?? "",
		...(from?.name === undefined ? {} : { peerName: from.name }),
	};
}

test(
	"an ask's failure that nobody sends again is shown and settles the ask, even when saving it keeps failing",
	async () => {
		const recipient = await peer("own-notice-recipient");
		proxy.transformBrokerFrames(asLegacyFailure);
		try {
			const asked = await run({
				action: "ask",
				to: "own-notice-recipient",
				message: "which port?",
				wait: { kind: "background" },
			});
			assert.equal(asked.isError, false, asked.content[0]?.text);
			const ask = entries.find((entry) => entry.type === "custom" && entry.customType === OUTBOUND_ASK_ENTRY);
			const askId = (ask as { data?: { askId?: string } } | undefined)?.data?.askId;
			assert.ok(askId, "the ask is recorded");
			await vi.waitFor(() => assert.ok(recipient.received.some((message) => message.id === askId)), WAIT);
			assert.deepEqual(await pendingAskIds(), [askId]);

			inboxSavesFail = true;
			const connection = countDrops();
			// The recipient ends: the broker writes the ask's failure once, as a broker from before #5004 does.
			await recipient.client.disconnect();

			await vi.waitFor(
				() => assert.equal(shown.filter((card) => card.details.message.replyTo === askId).length, 1),
				WAIT,
			);
			const [failure] = shown.filter((card) => card.details.message.replyTo === askId);
			assert.match(failure?.details.message.replyError ?? "", /ended/);
			await vi.waitFor(async () => assert.deepEqual(await pendingAskIds(), [], "the ask settles failed"), WAIT);
			assert.equal(connection.drops(), 0, "its connection stays up");
			connection.stop();
		} finally {
			inboxSavesFail = false;
			proxy.transformBrokerFrames(undefined);
		}
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);

test(
	"a queued message's loss that this session learns itself is shown once and keeps its connection, even when saving it keeps failing",
	async () => {
		const client = sessionClients.at(-1);
		assert.ok(client, "the session is connected");
		const lost: LostEndedQueuedMessage = {
			messageId: "queued-for-ended-child",
			to: "ended-child-id",
			logicalTarget: "ended-child",
			expectsReply: false,
			queue: "resuming",
		};
		inboxSavesFail = true;
		const connection = countDrops();
		try {
			// The broker that queued it is gone: this session's client tells it, as it does when another broker answers.
			client.emit("ended_queue_lost", [lost]);
			await vi.waitFor(() => assert.equal(cardsFor(`wake-lost:${lost.messageId}`).length, 1), WAIT);
			assert.match(cardsFor(`wake-lost:${lost.messageId}`)[0]?.details.message.replyError ?? "", /lost/);
			await new Promise((resolveDelay) => setTimeout(resolveDelay, 1_000));
			assert.equal(cardsFor(`wake-lost:${lost.messageId}`).length, 1, "shown once");
			assert.equal(connection.drops(), 0, "its connection stays up");
		} finally {
			connection.stop();
			inboxSavesFail = false;
		}
	},
	REAL_BROKER_TEST_TIMEOUT_MS,
);
