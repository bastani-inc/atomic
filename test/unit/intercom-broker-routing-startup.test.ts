import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { type ExtensionContext, isIntercomRoutingTimeoutError } from "@bastani/atomic";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createEventBus } from "../../packages/coding-agent/src/core/event-bus.js";
import { queryBrokerRouting } from "../../packages/intercom/broker/broker-routing.js";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import { createMessageReader, writeMessage } from "../../packages/intercom/broker/framing.js";
import { getAgentDir, getBrokerSocketPath, getIntercomDirPath } from "../../packages/intercom/broker/paths.js";
import { spawnBrokerIfNeeded } from "../../packages/intercom/broker/spawn.js";
import intercomHeavy from "../../packages/intercom/index-heavy.js";
import { requestSupervisorAuthorization } from "../../packages/subagents/src/intercom/supervisor-authorization.js";

/**
 * #6980: on a loaded host a broker accepts connections while it is still starting, and answers its routing state late.
 * The first subagent launch connects the session, so the launch waits for that answer as long as a start may take.
 */

vi.mock("../../packages/intercom/broker/spawn.js", () => ({ spawnBrokerIfNeeded: vi.fn(), upgradeBroker: vi.fn() }));

/** Later than the 5 s a routing answer was given before #6980, and well within the default 30 s start-up budget. */
const STARTING_BROKER_ANSWER_MS = 8_000;
/** A `brokerStartupTimeoutMs` unlike both 5 s and the 30 s default, so the bound it sets is the config's. */
const CONFIGURED_STARTUP_TIMEOUT_MS = 12_000;
const AUTHORIZATION = { capability: "capability-1", supervisorSessionId: "supervisor-1", childName: "worker" };

interface FakeBroker {
	statusRequests: number;
	/** Settles once a status request has arrived. */
	readonly statusRequested: Promise<void>;
	/** Answers every status request received so far, and every later one at once. */
	answer(): void;
}

const agentDir = getAgentDir();
const configPath = join(getIntercomDirPath(agentDir), "config.json");
const cleanups: Array<() => Promise<void> | void> = [];
let registrations = 0;

beforeEach(() => {
	mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
	registrations = 0;
	vi.mocked(spawnBrokerIfNeeded).mockReset().mockResolvedValue(undefined);
	vi.spyOn(IntercomClient.prototype, "connect").mockImplementation(async () => {
		registrations += 1;
	});
	vi.spyOn(IntercomClient.prototype, "disconnect").mockResolvedValue();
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

async function startFakeBroker(): Promise<FakeBroker> {
	const sockets = new Set<net.Socket>();
	const waiting: Array<() => void> = [];
	const requested = Promise.withResolvers<void>();
	let answering = false;
	const broker: FakeBroker = {
		statusRequests: 0,
		statusRequested: requested.promise,
		answer() {
			answering = true;
			for (const reply of waiting.splice(0)) reply();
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
					if (message.type !== "broker_status") return;
					broker.statusRequests += 1;
					const requestId = message.requestId;
					const reply = () =>
						writeMessage(socket, {
							type: "broker_status",
							requestId,
							report: { pid: 1, sessions: 0, multiNode: { status: "off" }, protocol: { min: 1, max: 4 } },
						});
					if (answering) reply();
					else waiting.push(reply);
					requested.resolve();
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

function routingTimeout(outcome: Outcome) {
	assert.ok(outcome.settled && "error" in outcome, `expected a failure, got ${JSON.stringify(outcome)}`);
	assert.ok(isIntercomRoutingTimeoutError(outcome.error), String(outcome.error));
	return outcome.error;
}

test("the first subagent launch waits for a starting broker that answers its routing state after 5 s (#6980)", async () => {
	const broker = await startFakeBroker();
	const session = await startSession();

	const launch = track(session.launchSubagent("worker"));
	await broker.statusRequested;
	await vi.advanceTimersByTimeAsync(STARTING_BROKER_ANSWER_MS);
	await realTurn();
	assert.deepEqual(launch(), { settled: false });
	broker.answer();

	assert.deepEqual(await untilSettled(launch), { settled: true, value: AUTHORIZATION });
	assert.equal(broker.statusRequests, 1);
	assert.equal(registrations, 1);
	assert.equal(vi.mocked(spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("a broker that never answers its routing state fails the launch with broker-routing-timeout at the configured start-up bound (#6980)", async () => {
	writeFileSync(configPath, JSON.stringify({ brokerStartupTimeoutMs: CONFIGURED_STARTUP_TIMEOUT_MS }));
	const broker = await startFakeBroker();
	const session = await startSession();

	const launch = track(session.launchSubagent("worker"));
	await broker.statusRequested;
	await vi.advanceTimersByTimeAsync(CONFIGURED_STARTUP_TIMEOUT_MS - 1);
	await realTurn();
	assert.deepEqual(launch(), { settled: false });
	await vi.advanceTimersByTimeAsync(1);

	const error = routingTimeout(await untilSettled(launch));
	assert.equal(error.code, "broker-routing-timeout");
	assert.equal(error.phase, "broker_status");
	assert.equal(error.timeoutMs, CONFIGURED_STARTUP_TIMEOUT_MS);
	assert.equal(
		error.message,
		"The Intercom broker did not report its routing state within 12000 ms (broker_status), so this session cannot tell " +
			"whether it routes across machines (broker-routing-timeout). Run `atomic intercom restart` to replace the broker, then retry.",
	);
	assert.equal(broker.statusRequests, 1);
	assert.equal(registrations, 0);
	assert.equal(vi.mocked(spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("a ready broker answers the launch's routing check at once, with one request (#6980)", async () => {
	const broker = await startFakeBroker();
	broker.answer();
	const session = await startSession();

	assert.deepEqual(await session.launchSubagent("worker"), AUTHORIZATION);
	assert.equal(broker.statusRequests, 1);
	assert.equal(registrations, 1);
	assert.equal(vi.mocked(spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("a start-up budget below 5 s still gives the routing answer a control request's 5 s (#6980)", async () => {
	const broker = await startFakeBroker();

	const query = track(queryBrokerRouting(agentDir, 1_000));
	await broker.statusRequested;
	await vi.advanceTimersByTimeAsync(4_999);
	await realTurn();
	assert.deepEqual(query(), { settled: false });
	await vi.advanceTimersByTimeAsync(1);

	assert.equal(routingTimeout(await untilSettled(query)).timeoutMs, 5_000);
});
