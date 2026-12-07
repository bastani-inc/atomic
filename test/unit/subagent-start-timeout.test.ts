import assert from "node:assert/strict";
import { AsyncLocalStorage, createHook, executionAsyncId } from "node:async_hooks";
import { ChildProcess, spawn } from "node:child_process";
import { pbkdf2, pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BroadcastChannel, MessagePort } from "node:worker_threads";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import type { RunSyncOptions, SingleResult } from "../../packages/subagents/src/shared/types.js";
import {
	cleanups,
	REAL_CHILD_SESSION_TIMEOUT_MS,
	STALL_START_BUDGET_MS,
	startFixture,
	startTimeoutOf,
} from "./subagent-start-attempts.js";

/**
 * #4319: a subagent launched from a top-level session starts within a bounded number of event-loop turns, so a main
 * thread that other work saturates slows its start in proportion to that count instead of exhausting its start
 * budget; and a start that does run out of budget fails with a SessionStartTimeoutError naming what blocked it. Real
 * in-process runner and AgentSession against a local provider; no network is contacted.
 */

/**
 * How long each saturated loop turn runs other work, as busy pooled roots on the same thread do. On an idle host every
 * fs request a start makes completes within the turn it waits through, so its turns are about its steps; a loaded host
 * holds requests for more turns, which adds turns but not steps.
 */
const SATURATED_TURN_MS = 20;
/**
 * The loop turns a child's own work needs from its launch to its first provider request, which is what a saturated
 * thread multiplies: its steps one after another and its requests over long-lived channels (see {@link SaturatedStart}).
 * 713 turns before #4319 (one fs read per header byte, two writes for the initial model and thinking level); after it,
 * 135 to 149 steps, by platform and Node version, and no requests on this fixture, at any load. Independent ancestor probes run together (#5514), so directory
 * depth adds file requests but not steps; the bound leaves room for changes to the start but not for a per-byte,
 * per-entry or per-query regression.
 */
const START_LOOP_TURN_BOUND = 200;
/**
 * How many directories below the fixture's own a nested child starts. A start that walks its parent directories one
 * request at a time takes a turn of its own for each of them; one that checks them together takes the same turns at any
 * depth. Fewer extra turns than levels tells the two apart: walking them one at a time adds about ten steps a level.
 */
const NESTED_CWD_LEVELS = 12;
/**
 * How long other work holds the thread pool a nested child's file-system requests run on, as a loaded host can: twice
 * the extra steps the depth comparison allows in saturated turns, so a count that took the turns the start waits for as
 * its own steps fails it.
 */
const HELD_THREAD_POOL_MS = 2 * NESTED_CWD_LEVELS * SATURATED_TURN_MS;
/** The fs requests a child's start makes up to its first provider request: 861 before #4319. */
const SYNCHRONOUS_CHECK_START_FS_OPERATION_BOUND = 200;
/**
 * The checks a child's start used to make synchronously, which the count did not see, now made as fs requests: 116
 * counted before and 300 after on this fixture.
 */
const ASYNCHRONOUS_CHECK_FS_OPERATIONS = 300 - 116;
/**
 * The bound on a start's fs requests for a fixture whose directory is directly below a temporary directory directly
 * below the root, such as /tmp/atomic-subagent-start-*: three directories from the child's cwd up to the root.
 */
const START_FS_OPERATION_BOUND = SYNCHRONOUS_CHECK_START_FS_OPERATION_BOUND + ASYNCHRONOUS_CHECK_FS_OPERATIONS;
const START_FS_OPERATION_BOUND_DIRECTORIES = 3;
/**
 * The fs requests a start makes in each directory from its cwd up to the root, where it looks for project context
 * files, skills and a repository: 20 in each. The fixture sits in the system's temporary directory, as deep as that
 * is, so the bound grows by as many for each directory more it has above it.
 */
const FS_OPERATIONS_PER_DIRECTORY = 20;

/** How many directories deeper than the system's a temporary directory can be, as on a CI runner or in a sandbox. */
const DEEP_TEMPORARY_LEVELS = 12;

/** How many directories a start in `cwd` looks in on its way up: `cwd`, each directory above it and the root. */
function directoriesUpToRoot(cwd: string): number {
	let count = 1;
	for (let directory = cwd; dirname(directory) !== directory; directory = dirname(directory)) count++;
	return count;
}

/** A saturated loop turn the start budget's probe reads as starvation: well past twice its 100 ms interval. */
const STARVED_TURN_MS = 300;

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Saturates the main thread: every loop turn first runs `turnMs` of other work. Returns how many turns ran. */
function saturate(turnMs: number): { readonly turns: () => number; readonly stop: () => void } {
	let turns = 0;
	let stopped = false;
	const spin = () => {
		if (stopped) return;
		turns++;
		const end = performance.now() + turnMs;
		while (performance.now() < end) {
			// Other work holds the thread for the whole turn.
		}
		setImmediate(spin);
	};
	setImmediate(spin);
	const stop = () => {
		stopped = true;
	};
	cleanups.push(stop);
	return { turns: () => turns, stop };
}

/**
 * Runs about `ms` of other work on every thread of the pool a start's file-system requests run on, as a loaded host
 * does: requests made meanwhile wait for it. Settles once the pool is free again.
 */
async function holdThreadPool(ms: number): Promise<void> {
	const threads = Number(process.env.UV_THREADPOOL_SIZE) || 4;
	// Each thread derives a key with as many iterations as this thread derives in `ms`.
	const sampleIterations = 20_000;
	const sampledAt = performance.now();
	pbkdf2Sync("held", "pool", sampleIterations, 32, "sha256");
	const iterations = Math.ceil((ms / Math.max(performance.now() - sampledAt, 1)) * sampleIterations);
	await Promise.all(
		Array.from(
			{ length: threads },
			() =>
				new Promise<void>((resolve, reject) =>
					pbkdf2("held", "pool", iterations, 32, "sha256", (error) => (error ? reject(error) : resolve())),
				),
		),
	);
}

/** A child's start from its launch to its first provider request, on a main thread saturated meanwhile. */
interface SaturatedStart {
	/** The loop turns it took, which a loaded host adds turns to by holding its requests. */
	readonly turns: number;
	/** The loop turns its steps take one after another: see {@link stepsOf}. */
	readonly steps: number;
	/** The requests it sent over long-lived channels: see {@link requestsOf}. */
	readonly requests: number;
}

/**
 * The loop turns a start's own work needs at the least on a saturated thread: a turn for each of its steps, and one for
 * each answer to a request it sent over a long-lived channel, which the steps cannot follow. However long a loaded host
 * holds its work, this stays the same.
 */
function ownTurns(start: SaturatedStart): number {
	return start.steps + start.requests;
}

/**
 * Counts the requests work started in `launched` sends over long-lived channels: messages to another thread, such as
 * those to the thread every SQLite connection runs on (a worker's messages go through its port), messages on a
 * broadcast channel, messages to a child process over its IPC channel, and writes to a socket or pipe other than this
 * process's own output. The answer to each arrives on the channel's handle, which was made before it and answers every
 * request, so {@link stepsOf} cannot tell one answer waited for after another from answers waited for together; each is
 * counted as a turn of its own. Returns the count so far and a restore for the channels.
 */
function requestsOf(launched: AsyncLocalStorage<true>): { readonly count: () => number; readonly restore: () => void } {
	const post = MessagePort.prototype.postMessage;
	const broadcast = BroadcastChannel.prototype.postMessage;
	const write = Socket.prototype.write;
	let count = 0;
	MessagePort.prototype.postMessage = function (this: MessagePort, ...args: Parameters<MessagePort["postMessage"]>) {
		if (launched.getStore()) count++;
		return post.apply(this, args);
	};
	BroadcastChannel.prototype.postMessage = function (this: BroadcastChannel, message: unknown) {
		if (launched.getStore()) count++;
		return broadcast.call(this, message);
	};
	Socket.prototype.write = function (this: Socket, ...args: Parameters<typeof write>) {
		if (launched.getStore() && this !== process.stdout && this !== process.stderr) count++;
		return write.apply(this, args);
	} as typeof write;
	onChildProcessMessage = () => {
		if (launched.getStore()) count++;
	};
	return {
		count: () => count,
		restore: () => {
			MessagePort.prototype.postMessage = post;
			BroadcastChannel.prototype.postMessage = broadcast;
			Socket.prototype.write = write;
			onChildProcessMessage = undefined;
		},
	};
}

/** Told of each message sent to a child process over its IPC channel while {@link requestsOf} counts. */
let onChildProcessMessage: (() => void) | undefined;

/**
 * Node gives each child process with an IPC channel a `send` of its own as it opens the channel. Defined before any
 * test starts a process, this accessor wraps each of them as Node sets it, so {@link requestsOf} sees the messages sent
 * over a channel opened before the launch it counts as well as during it. This worker's own channel to the test runner,
 * `process.send`, belongs to no child process and is left alone.
 */
beforeAll(() => {
	Object.defineProperty(ChildProcess.prototype, "send", {
		configurable: true,
		get: () => undefined,
		set(this: ChildProcess, send: ChildProcess["send"]) {
			Object.defineProperty(this, "send", {
				configurable: true,
				enumerable: true,
				writable: true,
				value(this: ChildProcess, ...args: Parameters<ChildProcess["send"]>) {
					onChildProcessMessage?.();
					return send.apply(this, args);
				},
			});
		},
	});
});

afterAll(() => {
	Reflect.deleteProperty(ChildProcess.prototype, "send");
});

/** Async resources whose callbacks run in the turn that queued them: promise reactions, ticks and microtasks. */
const SAME_TURN_RESOURCES: ReadonlySet<string> = new Set(["PROMISE", "TickObject", "Microtask"]);

/**
 * Follows the steps of work started in `launched`: each callback of a file-system request, timer or other resource
 * that answers in a later loop turn runs one step after the code that started it, and a promise reaction runs at the
 * later of the step that awaited the promise and the step that settled it. `current` is the step of the code running
 * now: the longest chain of turns, one waiting for the one before, that led to it. A request a loaded host holds for
 * many turns is still one step, and requests made together are one step however the host completes them, so load
 * changes the turns a start takes but never its steps.
 */
function stepsOf(launched: AsyncLocalStorage<true>): {
	readonly enable: () => void;
	readonly disable: () => void;
	readonly current: () => number;
} {
	const stepOf = new Map<number, number>();
	const promiseMadeAt = new Map<number, number>();
	const promiseSettledAt = new Map<number, number>();
	const follows = new Map<number, number>();
	const current = () => stepOf.get(executionAsyncId()) ?? 0;
	const hook = createHook({
		init(asyncId, type, triggerAsyncId) {
			if (!launched.getStore()) return;
			if (type !== "PROMISE") stepOf.set(asyncId, current() + (SAME_TURN_RESOURCES.has(type) ? 0 : 1));
			else {
				promiseMadeAt.set(asyncId, current());
				follows.set(asyncId, triggerAsyncId);
			}
		},
		promiseResolve(asyncId) {
			const step = current();
			if (step > 0) promiseSettledAt.set(asyncId, step);
		},
		before(asyncId) {
			const madeAt = promiseMadeAt.get(asyncId);
			if (madeAt === undefined) return;
			const awaited = follows.get(asyncId);
			const settledAt = Math.max(
				promiseSettledAt.get(asyncId) ?? 0,
				awaited === undefined ? 0 : (promiseSettledAt.get(awaited) ?? 0),
			);
			stepOf.set(asyncId, Math.max(madeAt, settledAt));
		},
	});
	return { enable: () => hook.enable(), disable: () => hook.disable(), current };
}

async function saturatedStart(
	fixture: Awaited<ReturnType<typeof startFixture>>,
	runId: string,
	options: Partial<RunSyncOptions> = {},
	hostLoad?: () => Promise<void>,
): Promise<SaturatedStart> {
	const loop = saturate(SATURATED_TURN_MS);
	const load = hostLoad?.();
	const launched = new AsyncLocalStorage<true>();
	const steps = stepsOf(launched);
	const requests = requestsOf(launched);
	let firstRequest: SaturatedStart | undefined;
	const startTurns = loop.turns();
	fixture.onFirstRequest(() => {
		firstRequest = { turns: loop.turns() - startTurns, steps: steps.current(), requests: requests.count() };
	});
	steps.enable();
	try {
		const result = await launched.run(true, () => fixture.launch(runId, undefined, options));
		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.ok(firstRequest !== undefined, "the child reached its provider");
		return firstRequest;
	} finally {
		steps.disable();
		requests.restore();
		loop.stop();
		await load;
	}
}

test(
	"a child on a saturated main thread reaches its provider within a bounded number of loop turns (#4319)",
	async () => {
		const fixture = await startFixture();
		const start = await saturatedStart(fixture, "start-saturated");
		assert.ok(
			ownTurns(start) <= START_LOOP_TURN_BOUND,
			`the start took ${start.steps} steps one after another and sent ${start.requests} requests over long-lived channels, in ${start.turns} saturated loop turns`,
		);
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test("a start's requests over long-lived channels include each message it sends a child process over IPC (#4319)", async () => {
	// A child process that answers each message it gets, over the channel it was started with.
	const child = spawn(process.execPath, ["-e", "process.on('message', (message) => process.send(message))"], {
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
	cleanups.push(async () => {
		// Its channel closed, the child has nothing left to wait for and exits.
		if (child.connected) child.disconnect();
		await exited;
	});
	const roundTrip = (message: number) =>
		new Promise<void>((resolve) => {
			child.once("message", () => resolve());
			child.send(message);
		});
	const launched = new AsyncLocalStorage<true>();
	const requests = requestsOf(launched);
	try {
		await roundTrip(0);
		await launched.run(true, async () => {
			for (let message = 1; message <= 3; message++) await roundTrip(message);
		});
	} finally {
		requests.restore();
	}

	assert.equal(requests.count(), 3, "each round trip of the launch, and none from outside it");
});

test(
	"a child started in a deeply nested directory runs its start in no more loop turns than one started above it, however long a loaded host holds its file requests (#5514, #5612)",
	async () => {
		const fixture = await startFixture();
		const nested = join(fixture.cwd, ...Array.from({ length: NESTED_CWD_LEVELS }, (_, level) => `level-${level}`));
		mkdirSync(nested, { recursive: true });
		// Both measured starts find what the first one loaded and compiled already in place.
		await saturatedStart(fixture, "start-warm-up");
		const shallow = await saturatedStart(fixture, "start-shallow-cwd");
		// The nested start's requests wait for other work first, as on a loaded host: waiting is not a step of its own.
		const deep = await saturatedStart(fixture, "start-nested-cwd", { cwd: nested }, () =>
			holdThreadPool(HELD_THREAD_POOL_MS),
		);

		assert.ok(
			ownTurns(deep) - ownTurns(shallow) < NESTED_CWD_LEVELS,
			`the start took ${shallow.steps} steps and ${shallow.requests} requests (${shallow.turns} loop turns) in ${fixture.cwd} and ${deep.steps} steps and ${deep.requests} requests (${deep.turns} loop turns) ${NESTED_CWD_LEVELS} directories below it`,
		);
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

/** The fs requests a child's start makes up to its first provider request, with the directory it started in. */
async function startFsOperations(
	runId: string,
	parentDirectory?: string,
): Promise<{ readonly operations: number; readonly cwd: string }> {
	const fixture = await startFixture(parentDirectory === undefined ? {} : { parentDirectory });
	let operations = 0;
	let atFirstRequest: number | undefined;
	const hook = createHook({
		init(_id, type) {
			if (type === "FSREQPROMISE" || type === "FSREQCALLBACK") operations++;
		},
	});
	fixture.onFirstRequest(() => {
		atFirstRequest = operations;
	});
	hook.enable();
	let result: SingleResult;
	try {
		result = await fixture.launch(runId);
	} finally {
		hook.disable();
	}
	assert.equal(result.status, "ok", JSON.stringify(result));
	assert.ok(atFirstRequest !== undefined, "the child reached its provider");
	return { operations: atFirstRequest, cwd: fixture.cwd };
}

test(
	"a child's start makes a bounded number of fs requests up to its first provider request, however deep the temporary directory it starts in (#4319)",
	async () => {
		const deepTemporary = mkdtempSync(join(tmpdir(), "atomic-deep-temporary-"));
		cleanups.push(() => rmSync(deepTemporary, { recursive: true, force: true }));
		const deep = join(
			deepTemporary,
			...Array.from({ length: DEEP_TEMPORARY_LEVELS }, (_, level) => `level-${level}`),
		);
		mkdirSync(deep, { recursive: true });

		for (const [runId, parentDirectory] of [
			["start-fs-operations", undefined],
			["start-fs-operations-deep", deep],
		] as const) {
			const { operations, cwd } = await startFsOperations(runId, parentDirectory);
			const directories = directoriesUpToRoot(cwd);
			const bound =
				START_FS_OPERATION_BOUND +
				FS_OPERATIONS_PER_DIRECTORY * (directories - START_FS_OPERATION_BOUND_DIRECTORIES);
			assert.ok(
				operations <= bound,
				`the start made ${operations} fs requests in ${cwd}, ${directories} directories up to the root`,
			);
		}
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a child on a main thread too saturated to turn fails with a typed timeout in the event-loop phase (#4319)",
	async () => {
		const fixture = await startFixture();
		const loop = saturate(STARVED_TURN_MS);
		const result = await fixture.launch("start-starved", STALL_START_BUDGET_MS);
		loop.stop();

		const error = startTimeoutOf(result);
		assert.equal(error.phase, "event-loop");
		assert.ok(error.eventLoop.turns < 100, JSON.stringify(error.eventLoop));
		assert.ok(error.eventLoop.meanTurnMs >= STARVED_TURN_MS, JSON.stringify(error.eventLoop));
		assert.deepEqual(fixture.requests, [], "its task never reached the provider");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);
