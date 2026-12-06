import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { createEventBus } from "../../packages/coding-agent/src/core/event-bus.js";
import type { ExtensionContext, SendMessagesOptions } from "../../packages/coding-agent/src/core/extensions/types.js";
import intercomHeavy from "../../packages/intercom/index-heavy.js";
import type { IntercomExtensionTestOverrides } from "../../packages/intercom/intercom-test-seams.js";
import { BUSY_SESSION_WAIT_BOUND_MS } from "../../packages/intercom/intercom-utils.js";
import type { Message, SessionInfo } from "../../packages/intercom/types.js";

function subagent(n: number): SessionInfo {
	return {
		id: `child-${n}`,
		name: `subagent-scout-ab12cd34-${n}`,
		cwd: "/repo",
		model: "test",
		pid: 1,
		startedAt: 1,
		lastActivity: 1,
	};
}

function update(id: string, timestamp: number): Message {
	return { id, timestamp, content: { text: `progress ${id}` } };
}

afterEach(() => vi.useRealTimers());

/** Fake timers, with the monotonic clock the queue measures waits by. */
function useClock(): void {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
}

/** A main session with a UI that stays busy until a test says otherwise, recording each batch it is sent. */
async function busyMainSession(options: { readonly batchSend?: boolean } = {}) {
	let idle = false;
	const handlers = new Map<string, Array<(event: object, ctx: ExtensionContext) => void | Promise<void>>>();
	let inbound!: Parameters<NonNullable<IntercomExtensionTestOverrides["captureInboundHandler"]>>[0];
	const batches: Array<{ ids: string[]; at: number; options?: SendMessagesOptions }> = [];
	const record = (messages: Array<{ details?: { message?: { id?: string } } }>, options?: SendMessagesOptions) => {
		batches.push({ ids: messages.map((message) => message.details?.message?.id ?? "?"), at: Date.now(), options });
	};
	const pi = {
		on(name: string, handler: (event: object, ctx: ExtensionContext) => void | Promise<void>) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		async appendEntry() {},
		getSessionName: () => undefined,
		sendMessage: (message: { details?: { message?: { id?: string } } }, options?: SendMessagesOptions) =>
			record([message], options),
		...(options.batchSend === false ? {} : { sendMessages: record }),
		events: createEventBus(),
	};
	intercomHeavy(pi as never, {
		captureInboundHandler: (handler) => {
			inbound = handler;
		},
	});
	const ctx = {
		hasUI: true,
		cwd: "/repo",
		isIdle: () => idle,
		ui: { notify() {} },
		sessionManager: { getSessionId: () => "busy-main", getBranch: () => [] },
	} as unknown as ExtensionContext;
	const fire = async (name: string) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name }, ctx);
	};
	await fire("session_start");
	return {
		batches,
		fire,
		setIdle(value: boolean) {
			idle = value;
		},
		/** Hands the message to the session; what the handler does next runs as the clock moves. */
		receive: (from: SessionInfo, message: Message) => {
			void Promise.resolve(inbound(ctx, from, message)).catch(() => {});
		},
		close: () => fire("session_shutdown"),
	};
}

test("a main session kept busy gets each queued message within the bound plus one retry, in order, once (D3)", async () => {
	useClock();
	const session = await busyMainSession();
	try {
		const start = Date.now();
		// A burst from three subagents, then one more message ten seconds later.
		session.receive(subagent(1), update("a1", start));
		session.receive(subagent(2), update("b1", start));
		session.receive(subagent(1), update("a2", start));
		await vi.advanceTimersByTimeAsync(10_000);
		session.receive(subagent(3), update("c1", start + 10_000));
		assert.equal(
			session.batches.length,
			0,
			"nothing is shown while the session has been busy for less than the bound",
		);

		// The session stays busy for two minutes.
		await vi.advanceTimersByTimeAsync(120_000);

		assert.deepEqual(
			session.batches.map(({ ids }) => ids),
			[["a1", "b1", "a2"], ["c1"]],
			"the burst arrives as one batch once it has waited the bound, and the later message in its own, in order",
		);
		const [burst, later] = session.batches;
		assert.ok(
			burst!.at - start >= BUSY_SESSION_WAIT_BOUND_MS && burst!.at - start <= BUSY_SESSION_WAIT_BOUND_MS + 1_000,
		);
		assert.ok(
			later!.at - (start + 10_000) >= BUSY_SESSION_WAIT_BOUND_MS &&
				later!.at - (start + 10_000) <= BUSY_SESSION_WAIT_BOUND_MS + 1_000,
		);
		for (const batch of session.batches) {
			// A follow-up is read only once the session would stop, which a session that keeps taking steering never does.
			assert.equal(batch.options?.deliverAs, undefined, "read at the session's next step, as notices are");
			assert.equal(batch.options?.persistWhenStreaming, true, "saved as a card while the session works");
		}

		// The session goes idle: nothing is shown again.
		session.setIdle(true);
		await session.fire("agent_end");
		await vi.advanceTimersByTimeAsync(5_000);
		assert.equal(session.batches.length, 2, "each message once");
	} finally {
		await session.close();
	}
});

test("a main session busy for less than the bound still gets its queued messages when it goes idle (D3)", async () => {
	useClock();
	const session = await busyMainSession();
	try {
		session.receive(subagent(1), update("short", Date.now()));
		await vi.advanceTimersByTimeAsync(BUSY_SESSION_WAIT_BOUND_MS / 2);
		assert.equal(session.batches.length, 0);
		session.setIdle(true);
		await session.fire("agent_end");
		await vi.advanceTimersByTimeAsync(2_000);
		assert.deepEqual(
			session.batches.map(({ ids }) => ids),
			[["short"]],
		);
		assert.notEqual(session.batches[0]!.options?.deliverAs, "followUp", "an idle session starts its turn as before");
	} finally {
		await session.close();
	}
});

test("steady arrivals never put off a busy main session's waiting messages past the bound (D3)", async () => {
	useClock();
	const session = await busyMainSession();
	try {
		const start = Date.now();
		session.receive(subagent(1), update("first", start));
		// Another subagent sends a message every 100 ms for the next minute.
		for (let index = 0; index < 600; index++) {
			await vi.advanceTimersByTimeAsync(100);
			session.receive(subagent(2), update(`steady-${index}`, Date.now()));
		}
		const first = session.batches.find(({ ids }) => ids.includes("first"));
		assert.ok(first, "the first message is shown while the others keep arriving");
		assert.ok(first.at - start <= BUSY_SESSION_WAIT_BOUND_MS + 1_000);
	} finally {
		await session.close();
	}
});

test("a sender's waiting messages reach a busy main session in the order they arrived, whatever the wall clock does (D3)", async () => {
	useClock();
	const session = await busyMainSession();
	try {
		const start = Date.now();
		session.receive(subagent(1), update("earlier", start));
		await vi.advanceTimersByTimeAsync(1_000);
		// The wall clock steps back an hour before the sender's next message arrives.
		vi.setSystemTime(start - 3_600_000);
		session.receive(subagent(1), update("later", start + 1_000));
		await vi.advanceTimersByTimeAsync(BUSY_SESSION_WAIT_BOUND_MS * 3);
		const shown = session.batches.flatMap(({ ids }) => ids);
		assert.ok(shown.includes("earlier"), "the earlier message is shown");
		assert.ok(
			!shown.includes("later") || shown.indexOf("earlier") < shown.indexOf("later"),
			"never the later one first",
		);
	} finally {
		await session.close();
	}
});

test("without a batch send, a busy main session still gets each held message at its next step, in order (D3)", async () => {
	useClock();
	const session = await busyMainSession({ batchSend: false });
	try {
		const start = Date.now();
		session.receive(subagent(1), update("a1", start));
		session.receive(subagent(2), update("b1", start));
		session.receive(subagent(1), update("a2", start));
		await vi.advanceTimersByTimeAsync(BUSY_SESSION_WAIT_BOUND_MS + 2_000);

		assert.deepEqual(
			session.batches.map(({ ids }) => ids),
			[["a1"], ["b1"], ["a2"]],
			"each held message once, in the order it arrived",
		);
		for (const batch of session.batches) {
			// A follow-up is read only once the session would stop, which a session that keeps taking steering never does.
			assert.equal(batch.options?.deliverAs, undefined, "read at the session's next step");
			assert.equal(batch.options?.persistWhenStreaming, true, "saved as a card while the session works");
			assert.notEqual(batch.options?.triggerTurn, true, "it starts no turn of its own");
		}
	} finally {
		await session.close();
	}
});
