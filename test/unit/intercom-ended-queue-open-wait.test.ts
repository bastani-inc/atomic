import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import {
	DurableEndedQueue,
	type DurableEndedQueueHost,
	ENDED_QUEUE_MARKER_WAIT_MS,
	ENDED_QUEUE_OPEN_WAIT_ENV,
	ENDED_QUEUE_OPEN_WAIT_MS,
	ENDED_QUEUE_TOTAL_WAIT_MS,
} from "../../packages/intercom/broker/durable-ended-queue.js";
import { EndedChildWakeBudget } from "../../packages/intercom/broker/ended-child-wakes.js";
import {
	type EndedChildQueueStore,
	openLocalEndedChildQueueStore,
} from "../../packages/intercom/broker/sql-ended-child-queue-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

/**
 * #6126: a broker decides at its first registration whether its local store keeps the queue of messages for subagents
 * that ended, waiting a bounded time for the store to open. Loading the store's code comes first, and on a busy machine
 * it stops the broker for longer than that wait.
 */

/** How long loading the store's code stops the broker here: longer than the open wait, within the total wait. */
const CODE_LOAD_STALL_MS = ENDED_QUEUE_OPEN_WAIT_MS + 500;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function queueWith(
	host: Pick<DurableEndedQueueHost, "openStore" | "storeCodeLoaded"> & Partial<DurableEndedQueueHost>,
) {
	const outcome = { retired: false, logs: [] as string[] };
	const queue = new DurableEndedQueue({
		routingStarted: () => undefined,
		...host,
		retireStore: () => {
			outcome.retired = true;
		},
		budget: new EndedChildWakeBudget(),
		delivered: () => "unknown",
		log: (text) => outcome.logs.push(text),
	});
	cleanups.push(() => queue.close());
	return { queue, outcome };
}

test("a broker uses its local store when loading the store's code stops it for longer than the open wait (#6126)", async () => {
	const directory = makeTempDirectory("ended-queue-open-wait-");
	cleanups.push(() => removeTempDirectory(directory));
	// The code loads on a later turn, as the first registration's open starts it, and stops the whole broker meanwhile.
	const codeLoaded = new Promise<void>((resolve) => {
		setImmediate(() => {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, CODE_LOAD_STALL_MS);
			resolve();
		});
	});
	let store: EndedChildQueueStore | undefined;
	const { queue, outcome } = queueWith({
		storeCodeLoaded: () => codeLoaded,
		openStore: async () => {
			await codeLoaded;
			store = await openLocalEndedChildQueueStore(join(directory, "ended-child-queue.sqlite"), "broker-after");
			return store;
		},
	});

	await queue.decide(() => {});

	assert.equal(queue.durable, true, outcome.logs.join("\n"));
	assert.equal(queue.storeId, store?.id);
	assert.equal(outcome.retired, false, "what the earlier broker kept is not given up");
});

test("a broker whose local store's code never loads keeps the queue in memory within the total wait (#6126)", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanups.push(() => {
		vi.useRealTimers();
	});
	const never = new Promise<never>(() => {});
	const { queue, outcome } = queueWith({
		storeCodeLoaded: () => never,
		openStore: async () => never,
	});
	let decided = false;
	void queue
		.decide(() => {})
		.then(() => {
			decided = true;
		});

	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_TOTAL_WAIT_MS - 1);
	assert.equal(decided, false, "the first registration waits for the store's code within the total wait");
	await vi.advanceTimersByTimeAsync(1);
	assert.equal(decided, true, "and no longer");
	assert.equal(queue.durable, false);
	assert.equal(outcome.retired, true);
});

test("a broker whose local store's code has loaded but which never opens keeps the queue in memory after the open wait (#6126)", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanups.push(() => {
		vi.useRealTimers();
	});
	const { queue, outcome } = queueWith({
		storeCodeLoaded: () => Promise.resolve(),
		openStore: async () => new Promise<never>(() => {}),
	});
	let decided = false;
	void queue
		.decide(() => {})
		.then(() => {
			decided = true;
		});

	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_OPEN_WAIT_MS - 1);
	assert.equal(decided, false, "the first registration waits for the store to open");
	await vi.advanceTimersByTimeAsync(1);
	assert.equal(decided, true, "and no longer than the open wait once the code has loaded");
	assert.equal(queue.durable, false);
	assert.equal(outcome.retired, true);
});

test("a test's longer open wait also holds while multi-node routing starts, so a slow start keeps the shared store", async () => {
	const openWaitMs = 4 * ENDED_QUEUE_TOTAL_WAIT_MS;
	const previous = process.env[ENDED_QUEUE_OPEN_WAIT_ENV];
	process.env[ENDED_QUEUE_OPEN_WAIT_ENV] = String(openWaitMs);
	cleanups.push(() => {
		if (previous === undefined) delete process.env[ENDED_QUEUE_OPEN_WAIT_ENV];
		else process.env[ENDED_QUEUE_OPEN_WAIT_ENV] = previous;
	});
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanups.push(() => {
		vi.useRealTimers();
	});
	const never = new Promise<never>(() => {});
	const { queue, outcome } = queueWith({
		routingStarted: () => never,
		openStore: async () => never,
	});
	let decided = false;
	void queue
		.decide(() => {})
		.then(() => {
			decided = true;
		});

	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_TOTAL_WAIT_MS);
	assert.equal(decided, false, "the store still has the test's whole wait, though routing has not started");
	await vi.advanceTimersByTimeAsync(openWaitMs - ENDED_QUEUE_TOTAL_WAIT_MS);
	assert.equal(decided, true);
	assert.equal(outcome.retired, true);
});

test("a broker that gives up on its store says the queue is kept in memory only once its retired marker is written", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanups.push(() => {
		vi.useRealTimers();
	});
	let markerWritten: () => void = () => {};
	let retiring = false;
	const queue = new DurableEndedQueue({
		routingStarted: () => undefined,
		storeCodeLoaded: () => Promise.resolve(),
		openStore: async () => new Promise<never>(() => {}),
		// The marker is written off the broker's thread; the disk takes its time.
		retireStore: () => {
			retiring = true;
			return new Promise<void>((resolve) => {
				markerWritten = resolve;
			});
		},
		budget: new EndedChildWakeBudget(),
		delivered: () => "unknown",
		log: () => {},
	});
	cleanups.push(() => queue.close());
	let decided = false;
	void queue
		.decide(() => {})
		.then(() => {
			decided = true;
		});

	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_OPEN_WAIT_MS);
	assert.equal(retiring, true, "the store is given up after the open wait");
	assert.equal(decided, false, "the sessions are not told their messages are in memory before the marker is written");
	assert.equal(queue.holds("released-child-1"), true, "sends that may target a subagent still wait meanwhile");
	markerWritten();
	await vi.advanceTimersByTimeAsync(0);
	assert.equal(decided, true);
	assert.equal(queue.durable, false);
	assert.equal(queue.holds("released-child-1"), false);
});

test("a store that opens while the broker writes the marker that gives it up is closed, not used", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanups.push(() => {
		vi.useRealTimers();
	});
	let markerWritten: () => void = () => {};
	let opened: (store: EndedChildQueueStore) => void = () => {};
	let closed = false;
	const late = {
		id: "late-store",
		close: async () => {
			closed = true;
		},
	} as unknown as EndedChildQueueStore;
	const queue = new DurableEndedQueue({
		routingStarted: () => undefined,
		storeCodeLoaded: () => Promise.resolve(),
		openStore: async () =>
			new Promise<EndedChildQueueStore>((resolve) => {
				opened = resolve;
			}),
		retireStore: () =>
			new Promise<void>((resolve) => {
				markerWritten = resolve;
			}),
		budget: new EndedChildWakeBudget(),
		delivered: () => "unknown",
		log: () => {},
	});
	cleanups.push(() => queue.close());
	const decided = queue.decide(() => assert.fail("a store given up is never restored from"));

	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_OPEN_WAIT_MS);
	opened(late);
	await vi.advanceTimersByTimeAsync(0);
	markerWritten();
	await decided;
	assert.equal(closed, true, "the store that opened too late is closed");
	assert.equal(queue.durable, false);
	assert.notEqual(queue.storeId, "late-store");
});

test("a marker the disk never finishes writing holds the decision for a bounded time, then the queue is kept in memory", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	cleanups.push(() => {
		vi.useRealTimers();
	});
	const logs: string[] = [];
	const queue = new DurableEndedQueue({
		routingStarted: () => undefined,
		storeCodeLoaded: () => Promise.resolve(),
		openStore: async () => new Promise<never>(() => {}),
		retireStore: () => new Promise<void>(() => {}),
		budget: new EndedChildWakeBudget(),
		delivered: () => "unknown",
		log: (text) => logs.push(text),
	});
	cleanups.push(() => queue.close());
	let decided = false;
	void queue
		.decide(() => {})
		.then(() => {
			decided = true;
		});

	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_OPEN_WAIT_MS + ENDED_QUEUE_MARKER_WAIT_MS - 1);
	assert.equal(decided, false, "the decision waits for the marker within the bound");
	await vi.advanceTimersByTimeAsync(1);
	assert.equal(decided, true, "and no longer");
	assert.equal(queue.durable, false);
	assert.ok(
		logs.some((line) => line.includes("marking their store as given up took longer")),
		logs.join("\n"),
	);
});
