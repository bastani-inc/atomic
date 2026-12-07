import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import type { SendOptions, SendResult } from "../../packages/intercom/broker/client.js";
import { registerIntercomTool } from "../../packages/intercom/intercom-tool.js";
import { IntercomClientDisconnectedError } from "../../packages/intercom/recoverable-disconnect.js";
import { ReplyTracker } from "../../packages/intercom/reply-tracker.js";
import { ReplyWaiterRegistry } from "../../packages/intercom/reply-waiter.js";
import type { SessionInfo } from "../../packages/intercom/types.js";

type ToolResult = { content: Array<{ text: string }>; isError: boolean; details?: Record<string, unknown> };
type Tool = {
	execute(
		id: string,
		params: { action: string; to?: string; message?: string; wait?: { kind: "background" } },
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: object,
	): Promise<ToolResult>;
};

const peer: SessionInfo = {
	id: "peer-id",
	name: "peer",
	cwd: "/tmp",
	model: "test",
	pid: 2,
	startedAt: 1,
	lastActivity: 1,
};

// Vitest's fake clock does not replace node:timers/promises, which the retry backoff uses.
vi.mock("node:timers/promises", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:timers/promises")>()),
	setTimeout: (ms: number, value: unknown, options?: { signal?: AbortSignal }) =>
		new Promise((resolve, reject) => {
			const signal = options?.signal;
			if (signal?.aborted) return reject(signal.reason);
			const onAbort = () => {
				clearTimeout(timer);
				reject(signal?.reason);
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve(value);
			}, ms);
			signal?.addEventListener("abort", onAbort, { once: true });
		}),
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const context = { sessionManager: { getSessionId: () => "host-session" }, hasUI: false };

/**
 * A broker reached through numbered connections. A write goes out at once, on the connection it was made on, and is
 * answered when the test says so. Dropping the connection rejects every unanswered write on it, and the next connect
 * gets a new connection.
 */
function broker(options: { readonly listSessions?: () => Promise<SessionInfo[]> } = {}) {
	const writes: Array<{ readonly text: string; readonly to: string; readonly connection: number }> = [];
	let unanswered: Array<{ readonly id: string; resolve(result: SendResult): void; reject(error: Error): void }> = [];
	let current = 1;
	const connect = (connection: number) => ({
		connection,
		sessionId: "self-id",
		groups: ["default"],
		listSessions: options.listSessions ?? (async () => [peer]),
		isConnected: () => connection === current,
		send(to: string, send: SendOptions): Promise<SendResult> {
			if (connection !== current) return Promise.reject(new IntercomClientDisconnectedError());
			writes.push({ text: send.text, to, connection });
			const id = send.messageId ?? "missing";
			return new Promise((resolve, reject) => unanswered.push({ id, resolve, reject }));
		},
	});
	let client = connect(current);
	return {
		writes,
		ensureConnected: async () => client,
		drop() {
			current += 1;
			client = connect(current);
			const lost = unanswered;
			unanswered = [];
			for (const write of lost) write.reject(new IntercomClientDisconnectedError());
		},
		answerAll() {
			const answered = unanswered;
			unanswered = [];
			for (const write of answered) write.resolve({ id: write.id, delivered: true });
		},
		textsOn(connection: number) {
			return writes.filter((write) => write.connection === connection).map((write) => write.text);
		},
	};
}

function tool(
	ensureConnected: () => Promise<unknown>,
	resolveSessionTarget: (client: { readonly connection: number }, target: string) => Promise<string> = async () =>
		peer.id,
): Tool {
	let registered: Tool | undefined;
	const waiters = new ReplyWaiterRegistry();
	registerIntercomTool(
		{
			registerTool(value: Tool) {
				registered = value;
			},
			async appendEntry() {},
		} as never,
		{
			ensureConnected,
			syncPresenceIdentity() {},
			resolveSessionTarget,
			homeGroup: () => "default",
			setJoinedGroups() {},
			clearJoinedGroups() {},
			confirmSend: false,
			beginReplyWait: (from: string, replyTo: string, signal?: AbortSignal, timeoutMs?: number | null) =>
				waiters.begin(from, replyTo, signal, timeoutMs),
			replyTracker: new ReplyTracker(),
		} as never,
	);
	assert.ok(registered);
	return registered;
}

const send = (target: Tool, message: string, signal?: AbortSignal) =>
	target.execute(message, { action: "send", to: peer.name, message }, signal, undefined, context);

test("a send made while an earlier send waits to retry goes out after that retry", async () => {
	const intercom = broker();
	const target = tool(intercom.ensureConnected);
	const first = send(target, "first");
	await vi.advanceTimersByTimeAsync(0);
	intercom.drop();
	await vi.advanceTimersByTimeAsync(0);
	const second = send(target, "second");
	await vi.advanceTimersByTimeAsync(0);
	assert.deepEqual(intercom.textsOn(2), [], "the later send waits for the earlier one's retry");
	await vi.advanceTimersByTimeAsync(1_000);
	assert.deepEqual(intercom.textsOn(2), ["first", "second"]);
	intercom.answerAll();
	assert.equal((await first).isError, false);
	assert.equal((await second).isError, false);
});

test("sends that retry after different numbers of attempts go out again in the order they were made", async () => {
	const intercom = broker();
	const target = tool(intercom.ensureConnected);
	const first = send(target, "first");
	await vi.advanceTimersByTimeAsync(0);
	intercom.drop();
	await vi.advanceTimersByTimeAsync(1_000);
	assert.deepEqual(intercom.textsOn(2), ["first"]);
	const second = send(target, "second");
	await vi.advanceTimersByTimeAsync(0);
	assert.deepEqual(intercom.textsOn(2), ["first", "second"], "writes on one connection are not held for answers");
	intercom.drop();
	// The first send now waits 2 s for its third attempt and the second 1 s for its second.
	await vi.advanceTimersByTimeAsync(1_000);
	assert.deepEqual(intercom.textsOn(3), [], "the second send does not overtake the first");
	await vi.advanceTimersByTimeAsync(1_000);
	assert.deepEqual(intercom.textsOn(3), ["first", "second"]);
	intercom.answerAll();
	assert.equal((await first).isError, false);
	assert.equal((await second).isError, false);
});

test("a send waiting for its turn on a connection that is lost tries again on the new one, after the earlier send and before its answer", async () => {
	const intercom = broker();
	// A name resolves to a different session ID on each connection, as when its session registered again.
	const target = tool(intercom.ensureConnected, async (client, name) => `${name}@${client.connection}`);
	const first = send(target, "first");
	await vi.advanceTimersByTimeAsync(0);
	intercom.drop();
	await vi.advanceTimersByTimeAsync(0);
	// The second send resolves its target on connection 2 and waits there for the first send's retry.
	const second = send(target, "second");
	await vi.advanceTimersByTimeAsync(0);
	intercom.drop();
	await vi.advanceTimersByTimeAsync(1_000);
	assert.deepEqual(intercom.textsOn(3), ["first"]);
	await vi.advanceTimersByTimeAsync(1_000);
	assert.deepEqual(
		intercom.textsOn(3),
		["first", "second"],
		"the second send retries on connection 3 and goes out before the first send is answered",
	);
	assert.deepEqual(
		intercom.writes.filter((write) => write.connection === 3).map((write) => write.to),
		["peer@3", "peer@3"],
		"the retry resolves its target again on the new connection",
	);
	intercom.answerAll();
	assert.equal((await first).isError, false);
	assert.equal((await second).isError, false);
});

test("an ask waiting for its reply does not hold later sends after a reconnect", async () => {
	const intercom = broker();
	const target = tool(intercom.ensureConnected);
	const asking = target.execute(
		"ask",
		{ action: "ask", to: peer.name, message: "question" },
		undefined,
		undefined,
		context,
	);
	await vi.advanceTimersByTimeAsync(0);
	intercom.answerAll();
	await vi.advanceTimersByTimeAsync(0);
	intercom.drop();
	const later = send(target, "later");
	await vi.advanceTimersByTimeAsync(0);
	assert.deepEqual(intercom.textsOn(2), ["later"], "the delivered ask's wait for its reply holds nothing");
	intercom.answerAll();
	assert.equal((await later).isError, false);
	await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
	await asking;
});

test("a send after a pattern send waits until the pattern send's message to that recipient goes out", async () => {
	const listing = Promise.withResolvers<SessionInfo[]>();
	const intercom = broker({ listSessions: () => listing.promise });
	const target = tool(intercom.ensureConnected);
	const broadcast = target.execute(
		"broadcast",
		{ action: "send", to: "pe*", message: "broadcast" },
		undefined,
		undefined,
		context,
	);
	await vi.advanceTimersByTimeAsync(0);
	const direct = target.execute(
		"direct",
		{ action: "send", to: peer.id, message: "direct" },
		undefined,
		undefined,
		context,
	);
	await vi.advanceTimersByTimeAsync(0);
	assert.deepEqual(intercom.textsOn(1), [], "the direct send waits behind the pattern send it followed");
	listing.resolve([peer]);
	await vi.advanceTimersByTimeAsync(0);
	assert.deepEqual(intercom.textsOn(1), ["broadcast", "direct"]);
	intercom.answerAll();
	assert.equal((await broadcast).isError, false);
	assert.equal((await direct).isError, false);
});

test("a send cancelled while it waits for its turn is not written and does not hold later sends", async () => {
	const intercom = broker();
	const target = tool(intercom.ensureConnected);
	const first = send(target, "first");
	await vi.advanceTimersByTimeAsync(0);
	intercom.drop();
	await vi.advanceTimersByTimeAsync(0);
	const cancel = new AbortController();
	const cancelled = send(target, "cancelled", cancel.signal);
	const third = send(target, "third");
	await vi.advanceTimersByTimeAsync(0);
	cancel.abort();
	const result = await cancelled;
	assert.equal(result.isError, true);
	assert.match(result.content[0]?.text ?? "", /Cancelled/);
	await vi.advanceTimersByTimeAsync(1_000);
	assert.deepEqual(intercom.textsOn(2), ["first", "third"]);
	intercom.answerAll();
	assert.equal((await first).isError, false);
	assert.equal((await third).isError, false);
});

test("a send that ends before it writes does not hold later sends", async () => {
	const intercom = broker();
	const target = tool(intercom.ensureConnected);
	const missingMessage = target.execute(
		"no-message",
		{ action: "send", to: peer.name },
		undefined,
		undefined,
		context,
	);
	const later = send(target, "later");
	assert.equal((await missingMessage).isError, true);
	await vi.advanceTimersByTimeAsync(0);
	assert.deepEqual(intercom.textsOn(1), ["later"]);
	intercom.answerAll();
	assert.equal((await later).isError, false);
});
