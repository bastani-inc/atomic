import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { createEventBus } from "../../packages/coding-agent/src/core/event-bus.js";
import type { ExtensionContext, SendMessagesOptions } from "../../packages/coding-agent/src/core/extensions/types.js";
import intercomHeavy from "../../packages/intercom/index-heavy.js";
import type { IntercomExtensionTestOverrides } from "../../packages/intercom/intercom-test-seams.js";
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
async function busyMainSession(options: { readonly batchSend?: boolean; readonly activeTaskWait?: boolean } = {}) {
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
		...(options.activeTaskWait ? { getAgentTaskHost: () => ({ hasActiveTaskWaits: true }) } : {}),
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

/** Long enough for a message's admission to finish: the foreground-owner probe and commit each wait 50 ms at most. */
const ADMISSION_MS = 1_000;

test("a busy main session gets each message at once, in the order it arrived, once", async () => {
	useClock();
	const session = await busyMainSession();
	try {
		const start = Date.now();
		session.receive(subagent(1), update("a1", start));
		session.receive(subagent(2), update("b1", start));
		session.receive(subagent(1), update("a2", start));
		await vi.advanceTimersByTimeAsync(ADMISSION_MS);
		assert.deepEqual(
			session.batches.flatMap(({ ids }) => ids),
			["a1", "b1", "a2"],
			"each message reaches the session while it works, without waiting for it to go idle",
		);
		for (const batch of session.batches) {
			assert.ok(batch.at - start <= ADMISSION_MS);
			// A follow-up is read only once the session would stop, which a session that keeps taking steering never does.
			assert.equal(batch.options?.deliverAs, undefined, "read at the session's next step");
			assert.equal(batch.options?.persistWhenStreaming, true, "saved as a card while the session works");
		}

		await vi.advanceTimersByTimeAsync(120_000);
		session.setIdle(true);
		await session.fire("agent_end");
		await vi.advanceTimersByTimeAsync(5_000);
		assert.equal(session.batches.flatMap(({ ids }) => ids).length, 3, "each message once");
	} finally {
		await session.close();
	}
});

test("steady arrivals reach a busy main session as they come", async () => {
	useClock();
	const session = await busyMainSession();
	try {
		for (let index = 0; index < 100; index++) {
			session.receive(subagent(2), update(`steady-${index}`, Date.now()));
			await vi.advanceTimersByTimeAsync(100);
		}
		await vi.advanceTimersByTimeAsync(ADMISSION_MS);
		assert.deepEqual(
			session.batches.flatMap(({ ids }) => ids),
			Array.from({ length: 100 }, (_, index) => `steady-${index}`),
		);
	} finally {
		await session.close();
	}
});

test("a sender's messages reach a busy main session in the order they arrived, whatever the wall clock does", async () => {
	useClock();
	const session = await busyMainSession();
	try {
		const start = Date.now();
		session.receive(subagent(1), update("earlier", start));
		await vi.advanceTimersByTimeAsync(10);
		// The wall clock steps back an hour before the sender's next message arrives.
		vi.setSystemTime(start - 3_600_000);
		session.receive(subagent(1), update("later", start + 1_000));
		await vi.advanceTimersByTimeAsync(ADMISSION_MS);
		assert.deepEqual(
			session.batches.flatMap(({ ids }) => ids),
			["earlier", "later"],
		);
	} finally {
		await session.close();
	}
});

test("without a batch send, a busy main session still gets each message at once, in order", async () => {
	useClock();
	const session = await busyMainSession({ batchSend: false });
	try {
		const start = Date.now();
		session.receive(subagent(1), update("a1", start));
		session.receive(subagent(2), update("b1", start));
		session.receive(subagent(1), update("a2", start));
		await vi.advanceTimersByTimeAsync(ADMISSION_MS);

		assert.deepEqual(
			session.batches.map(({ ids }) => ids),
			[["a1"], ["b1"], ["a2"]],
			"each message once, in the order it arrived",
		);
		for (const batch of session.batches) {
			assert.equal(batch.options?.deliverAs, undefined, "read at the session's next step");
			assert.equal(batch.options?.persistWhenStreaming, true, "saved as a card while the session works");
		}
	} finally {
		await session.close();
	}
});

test("a busy main session with no task wait admits each peer's message without a foreground-owner probe", async () => {
	useClock();
	const session = await busyMainSession();
	try {
		const start = Date.now();
		session.receive(subagent(1), update("first", start));
		session.receive(subagent(2), update("second", start));
		await vi.advanceTimersByTimeAsync(1);
		assert.deepEqual(
			session.batches.flatMap(({ ids }) => ids),
			["first", "second"],
			"no message waits for a probe that only a foreground owner answers",
		);
	} finally {
		await session.close();
	}
});

test("a busy main session watching a command admits each peer's message while a foreground-owner probe is outstanding", async () => {
	useClock();
	const session = await busyMainSession({ activeTaskWait: true });
	try {
		const start = Date.now();
		session.receive(subagent(1), update("first", start));
		session.receive(subagent(2), update("second", start));
		session.receive(subagent(3), update("third", start));
		await vi.advanceTimersByTimeAsync(1);
		assert.deepEqual(
			session.batches.flatMap(({ ids }) => ids),
			["first", "second", "third"],
			"an unanswered probe holds back neither its own message nor another peer's",
		);
	} finally {
		await session.close();
	}
});
