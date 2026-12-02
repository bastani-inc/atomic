import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { type ExtensionContext, isIntercomRoutingTimeoutError } from "@bastani/atomic";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createEventBus } from "../../packages/coding-agent/src/core/event-bus.js";
import { queryBrokerRouting } from "../../packages/intercom/broker/broker-routing.js";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import { createMessageReader, type JsonWireValue, writeMessage } from "../../packages/intercom/broker/framing.js";
import { getAgentDir, getBrokerSocketPath, getIntercomDirPath } from "../../packages/intercom/broker/paths.js";
import { spawnBrokerIfNeeded } from "../../packages/intercom/broker/spawn.js";
import intercomHeavy from "../../packages/intercom/index-heavy.js";
import { IntercomBrokerTimeoutError } from "../../packages/intercom/recoverable-disconnect.js";
import { requestSupervisorAuthorization } from "../../packages/subagents/src/intercom/supervisor-authorization.js";

/**
 * #6980: on a loaded host a broker accepts connections while it is still starting, and answers its routing state and
 * then the session's registration late. The first subagent launch connects the session, so the launch waits for each
 * answer as long as a start may take.
 */

vi.mock("../../packages/intercom/broker/spawn.js", () => ({ spawnBrokerIfNeeded: vi.fn(), upgradeBroker: vi.fn() }));

/** Later than the 5 s a routing answer was given before #6980, and well within the default 30 s start-up budget. */
const STARTING_BROKER_ANSWER_MS = 8_000;
/** Later than the 10 s a registration answer was given before #6980, and well within the default 30 s budget. */
const STARTING_BROKER_REGISTRATION_MS = 18_000;
/** A `brokerStartupTimeoutMs` above both 5 s and 10 s and unlike the 30 s default, so the bound it sets is the config's. */
const CONFIGURED_STARTUP_TIMEOUT_MS = 12_000;
const AUTHORIZATION = { capability: "capability-1", supervisorSessionId: "supervisor-1", childName: "worker" };

/** A broker frame this fake answers: when held, each one waits for `answer` of its kind. */
type Answered = "broker_status" | "register";

interface FakeBroker {
	readonly requests: Record<Answered, number>;
	/** Settles once a request of the kind has arrived. */
	requested(kind: Answered): Promise<void>;
	/** Answers every request of the kind received so far, and every later one at once. */
	answer(kind: Answered): void;
}

const agentDir = getAgentDir();
const configPath = join(getIntercomDirPath(agentDir), "config.json");
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
	mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
	vi.mocked(spawnBrokerIfNeeded).mockReset().mockResolvedValue(undefined);
	vi.spyOn(IntercomClient.prototype, "authorizeSupervisorChild").mockImplementation(async (childName: string) => ({
		...AUTHORIZATION,
		childName,
	}));
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	rmSync(configPath, { force: true });
});

function reply(kind: Answered, message: { [key: string]: JsonWireValue }): { [key: string]: JsonWireValue } {
	if (kind === "broker_status") {
		return {
			type: "broker_status",
			requestId: message.requestId ?? null,
			report: { pid: 1, sessions: 0, multiNode: { status: "off" }, protocol: { min: 1, max: 4 } },
		};
	}
	return {
		type: "registered",
		sessionId: "registered-session",
		multiNodeRouting: "off",
		protocol: { min: 1, max: 4 },
	};
}

/** A broker on this agent directory's socket that holds the kinds of request in `held` until the test answers them. */
async function startFakeBroker(held: readonly Answered[]): Promise<FakeBroker> {
	const sockets = new Set<net.Socket>();
	const waiting: Record<Answered, Array<() => void>> = { broker_status: [], register: [] };
	const arrived: Record<Answered, PromiseWithResolvers<void>> = {
		broker_status: Promise.withResolvers<void>(),
		register: Promise.withResolvers<void>(),
	};
	const holding = new Set<Answered>(held);
	const broker: FakeBroker = {
		requests: { broker_status: 0, register: 0 },
		requested: (kind) => arrived[kind].promise,
		answer(kind) {
			holding.delete(kind);
			for (const send of waiting[kind].splice(0)) send();
		},
	};
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.on("close", () => sockets.delete(socket));
		socket.on(
			"data",
			createMessageReader(
				(message) => {
					if (typeof message !== "object" || message === null || Array.isArray(message)) return;
					const kind: Answered | undefined =
						message.type === "broker_status"
							? "broker_status"
							: message.type === "register" || message.type === "register_verified"
								? "register"
								: undefined;
					if (kind === undefined) return;
					broker.requests[kind] += 1;
					const send = () => writeMessage(socket, reply(kind, message));
					if (holding.has(kind)) waiting[kind].push(send);
					else send();
					arrived[kind].resolve();
				},
				() => {},
			),
		);
	});
	await new Promise<void>((listening) => server.listen(getBrokerSocketPath(process.platform, agentDir), listening));
	cleanups.push(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((closed) => server.close(() => closed()));
	});
	return broker;
}

/** An interactive session with the Intercom extension loaded; a subagent launch asks it through the session's events. */
async function startSession(): Promise<{ launchSubagent: (childName: string) => Promise<unknown> }> {
	const handlers = new Map<string, Array<(event: never, ctx: ExtensionContext) => unknown>>();
	const events = createEventBus();
	const pi = {
		on(name: string, handler: (event: never, ctx: ExtensionContext) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerTool() {},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		async appendEntry() {},
		getSessionName: () => undefined,
		events,
	};
	intercomHeavy(pi as never);
	const ctx = {
		hasUI: true,
		cwd: process.cwd(),
		isIdle: () => true,
		ui: { notify() {}, setStatus() {} },
		sessionManager: { getSessionId: () => "launching-session", getBranch: () => [], getEntries: () => [] },
	} as unknown as ExtensionContext;
	for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" } as never, ctx);
	// Ended after each test, so a later test's broker never hears from this session's reconnects.
	cleanups.push(async () => {
		for (const handler of handlers.get("session_shutdown") ?? [])
			await handler({ type: "session_shutdown", reason: "quit" } as never, ctx);
	});
	return { launchSubagent: (childName) => requestSupervisorAuthorization(events, childName) };
}

type Outcome =
	| { readonly settled: false }
	| { readonly settled: true; readonly value: unknown }
	| { readonly settled: true; readonly error: unknown };

/** Follows a promise, so a rejection is never unhandled while the clock is moved. */
function track(promise: Promise<unknown>): () => Outcome {
	let outcome: Outcome = { settled: false };
	promise.then(
		(value) => {
			outcome = { settled: true, value };
		},
		(error: unknown) => {
			outcome = { settled: true, error };
		},
	);
	return () => outcome;
}

/** Lets real I/O callbacks, and the promises they settle, run while the fake clock stands still. */
function realTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function untilSettled(outcome: () => Outcome): Promise<Outcome> {
	while (!outcome().settled) await realTurn();
	return outcome();
}

function failure(outcome: Outcome): unknown {
	assert.ok(outcome.settled && "error" in outcome, `expected a failure, got ${JSON.stringify(outcome)}`);
	return outcome.error;
}

function routingTimeout(outcome: Outcome) {
	const error = failure(outcome);
	assert.ok(isIntercomRoutingTimeoutError(error), String(error));
	return error;
}

/** Moves the clock to just before `boundMs` after the held request, checks the launch still waits, then to the bound. */
async function passBound(launch: () => Outcome, boundMs: number): Promise<Outcome> {
	await vi.advanceTimersByTimeAsync(boundMs - 1);
	await realTurn();
	assert.deepEqual(launch(), { settled: false });
	await vi.advanceTimersByTimeAsync(1);
	return untilSettled(launch);
}

test("the first subagent launch waits for a starting broker that answers its routing state after 5 s (#6980)", async () => {
	const broker = await startFakeBroker(["broker_status"]);
	const session = await startSession();

	const launch = track(session.launchSubagent("worker"));
	await broker.requested("broker_status");
	await vi.advanceTimersByTimeAsync(STARTING_BROKER_ANSWER_MS);
	await realTurn();
	assert.deepEqual(launch(), { settled: false });
	broker.answer("broker_status");

	assert.deepEqual(await untilSettled(launch), { settled: true, value: AUTHORIZATION });
	assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
	assert.equal(vi.mocked(spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("the first subagent launch waits for a broker still busy starting for more than 10 s after its routing answer (#6980)", async () => {
	const broker = await startFakeBroker(["register"]);
	const session = await startSession();

	const launch = track(session.launchSubagent("worker"));
	await broker.requested("register");
	await vi.advanceTimersByTimeAsync(STARTING_BROKER_REGISTRATION_MS);
	await realTurn();
	assert.deepEqual(launch(), { settled: false });
	broker.answer("register");

	assert.deepEqual(await untilSettled(launch), { settled: true, value: AUTHORIZATION });
	assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
	assert.equal(vi.mocked(spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("a broker that never answers its routing state fails the launch with broker-routing-timeout at the configured start-up bound (#6980)", async () => {
	writeFileSync(configPath, JSON.stringify({ brokerStartupTimeoutMs: CONFIGURED_STARTUP_TIMEOUT_MS }));
	const broker = await startFakeBroker(["broker_status"]);
	const session = await startSession();

	const launch = track(session.launchSubagent("worker"));
	await broker.requested("broker_status");

	const error = routingTimeout(await passBound(launch, CONFIGURED_STARTUP_TIMEOUT_MS));
	assert.equal(error.code, "broker-routing-timeout");
	assert.equal(error.phase, "broker_status");
	assert.equal(error.timeoutMs, CONFIGURED_STARTUP_TIMEOUT_MS);
	assert.equal(
		error.message,
		"The Intercom broker did not report its routing state within 12000 ms (broker_status), so this session cannot tell " +
			"whether it routes across machines (broker-routing-timeout). Run `atomic intercom restart` to replace the broker, then retry.",
	);
	assert.deepEqual(broker.requests, { broker_status: 1, register: 0 });
	assert.equal(vi.mocked(spawnBrokerIfNeeded).mock.calls.length, 1);
});

test.each([
	{ brokerStartupTimeoutMs: CONFIGURED_STARTUP_TIMEOUT_MS, boundMs: CONFIGURED_STARTUP_TIMEOUT_MS },
	{ brokerStartupTimeoutMs: 1_000, boundMs: 10_000 },
])(
	"a broker that never answers the registration fails the launch with the connection timeout at $boundMs ms for a $brokerStartupTimeoutMs ms start-up budget (#6980)",
	async ({ brokerStartupTimeoutMs, boundMs }) => {
		writeFileSync(configPath, JSON.stringify({ brokerStartupTimeoutMs }));
		const broker = await startFakeBroker(["register"]);
		const session = await startSession();

		const launch = track(session.launchSubagent("worker"));
		await broker.requested("register");

		const error = failure(await passBound(launch, boundMs));
		assert.ok(error instanceof IntercomBrokerTimeoutError, String(error));
		assert.equal(error.message, "Connection timeout");
		assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
		assert.equal(vi.mocked(spawnBrokerIfNeeded).mock.calls.length, 1);
	},
);

test("a ready broker answers the launch's routing check and registration at once, one request each (#6980)", async () => {
	const broker = await startFakeBroker([]);
	const session = await startSession();

	assert.deepEqual(await session.launchSubagent("worker"), AUTHORIZATION);
	assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
	assert.equal(vi.mocked(spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("a start-up budget below 5 s still gives the routing answer a control request's 5 s (#6980)", async () => {
	const broker = await startFakeBroker(["broker_status"]);

	const query = track(queryBrokerRouting(agentDir, 1_000));
	await broker.requested("broker_status");

	assert.equal(routingTimeout(await passBound(query, 5_000)).timeoutMs, 5_000);
});
