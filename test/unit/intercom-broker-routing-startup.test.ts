import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import {
	type ExtensionContext,
	isIntercomRoutingTimeoutError,
	isIntercomRoutingUnavailableError,
} from "@bastani/atomic";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createEventBus } from "../../packages/coding-agent/src/core/event-bus.js";
import { queryBrokerRouting } from "../../packages/intercom/broker/broker-routing.js";
import { createMessageReader, type JsonWireValue, writeMessage } from "../../packages/intercom/broker/framing.js";
import { getBrokerSocketPath, getIntercomDirPath } from "../../packages/intercom/broker/paths.js";
import { requestSupervisorAuthorization } from "../../packages/subagents/src/intercom/supervisor-authorization.js";
import { replaceEnvironmentVariable, temporaryAgentDir } from "../helpers/temporary-agent-dir.js";

/**
 * #6980: on a loaded host a broker accepts connections while it is still starting, and answers its routing state and
 * then the session's registration late. The first subagent launch connects the session, so the launch waits for each
 * answer as long as a start may take; a session that ends stops that connect at once, wherever it is.
 *
 * Each test has an agent directory of its own, so its own broker socket and Intercom config, and loads the extension
 * afresh. Its session is ended after it, and no connect may start after that: a test that fails part way leaves
 * nothing that reaches another test's broker, in whatever order they run.
 */

vi.mock("../../packages/intercom/broker/spawn.js", () => ({ spawnBrokerIfNeeded: vi.fn(), upgradeBroker: vi.fn() }));

/** Later than the 5 s a routing answer was given before #6980, and well within the default 30 s start-up budget. */
const STARTING_BROKER_ANSWER_MS = 8_000;
/** Later than the 10 s a registration answer was given before #6980, and well within the default 30 s budget. */
const STARTING_BROKER_REGISTRATION_MS = 18_000;
/** A `brokerStartupTimeoutMs` above both 5 s and 10 s and unlike the 30 s default, so the bound it sets is the config's. */
const CONFIGURED_STARTUP_TIMEOUT_MS = 12_000;
/** Past the longest reconnect backoff step (30 s): an ended session that still reconnected would have started by then. */
const ENDED_SESSION_QUIET_MS = 60_000;
/**
 * Real time allowed for work that needs only socket and file I/O while the fake clock stands still. It ends a wait
 * that never settles, so such a test fails rather than hangs; work that settles takes milliseconds.
 */
const REAL_IO_BOUND_MS = 5_000;
const AUTHORIZATION = { capability: "capability-1", supervisorSessionId: "supervisor-1", childName: "worker" };

/** A broker frame this fake knows. */
type Answered = "broker_status" | "register";
/** What the fake does with a request of a kind: answer it, hold it until `answer`, or close its connection. */
type Behaviour = "answer" | "hold" | "close";

interface FakeBroker {
	readonly requests: Record<Answered, number>;
	/** Connections and frames that arrived after `markSessionEnded`. */
	readonly afterEnd: { connections: number; frames: number };
	/** Settles once a request of the kind has arrived. */
	requested(kind: Answered): Promise<void>;
	/** Answers every request of the kind held so far, and every later one at once. */
	answer(kind: Answered): void;
	/** Closes every connection it has, still listening. */
	closeConnections(): void;
	/** How many connections are open to it. */
	openConnections(): number;
	markSessionEnded(): void;
}

/** What one test loaded: the extension and the modules it uses, fresh for the test's own agent directory. */
interface Loaded {
	readonly agentDir: string;
	readonly intercomHeavy: typeof import("../../packages/intercom/index-heavy.js").default;
	readonly spawnBrokerIfNeeded: typeof import("../../packages/intercom/broker/spawn.js").spawnBrokerIfNeeded;
	readonly IntercomBrokerTimeoutError: typeof import("../../packages/intercom/recoverable-disconnect.js").IntercomBrokerTimeoutError;
	readonly IntercomClientPrototype: typeof import("../../packages/intercom/broker/client.js").IntercomClient.prototype;
}

/** A session a test started: ended after the test, then checked to stay quiet once its broker has closed. */
interface StartedSession {
	end(): Promise<void>;
	quiet(): Promise<void>;
}

let loaded: Loaded;
let restoreAgentDir: () => void;
let sessions: StartedSession[] = [];
let brokerCloses: Array<() => Promise<void>> = [];

beforeEach(async () => {
	const agentDir = temporaryAgentDir(process.env.ATOMIC_TEST_RUN_DIR);
	restoreAgentDir = replaceEnvironmentVariable("ATOMIC_CODING_AGENT_DIR", agentDir);
	mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
	// Loaded again for this agent directory: the Intercom config's path is read as its module loads.
	vi.resetModules();
	const [heavy, spawn, client, disconnects] = await Promise.all([
		import("../../packages/intercom/index-heavy.js"),
		import("../../packages/intercom/broker/spawn.js"),
		import("../../packages/intercom/broker/client.js"),
		import("../../packages/intercom/recoverable-disconnect.js"),
	]);
	vi.mocked(spawn.spawnBrokerIfNeeded).mockResolvedValue(undefined);
	vi.spyOn(client.IntercomClient.prototype, "authorizeSupervisorChild").mockImplementation(
		async (childName: string) => ({ ...AUTHORIZATION, childName }),
	);
	loaded = {
		agentDir,
		intercomHeavy: heavy.default,
		spawnBrokerIfNeeded: spawn.spawnBrokerIfNeeded,
		IntercomBrokerTimeoutError: disconnects.IntercomBrokerTimeoutError,
		IntercomClientPrototype: client.IntercomClient.prototype,
	};
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(async () => {
	try {
		// Sessions end first, so none reconnects; then the brokers close, which ends any connect still waiting on one.
		for (const session of sessions) await session.end();
		for (const close of brokerCloses) await close();
		for (const session of sessions) await session.quiet();
	} finally {
		sessions = [];
		brokerCloses = [];
		vi.useRealTimers();
		vi.restoreAllMocks();
		restoreAgentDir();
	}
});

function writeConfig(config: Record<string, JsonWireValue>): void {
	writeFileSync(join(getIntercomDirPath(loaded.agentDir), "config.json"), JSON.stringify(config));
}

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

/** A broker on this test's socket that answers each kind of request as `behaviour` says (by default at once). */
async function startFakeBroker(behaviour: Partial<Record<Answered, Behaviour>> = {}): Promise<FakeBroker> {
	const sockets = new Set<net.Socket>();
	const waiting: Record<Answered, Array<() => void>> = { broker_status: [], register: [] };
	const arrived: Record<Answered, PromiseWithResolvers<void>> = {
		broker_status: Promise.withResolvers<void>(),
		register: Promise.withResolvers<void>(),
	};
	const behaviours = new Map<Answered, Behaviour>(Object.entries(behaviour) as Array<[Answered, Behaviour]>);
	let sessionEnded = false;
	const broker: FakeBroker = {
		requests: { broker_status: 0, register: 0 },
		afterEnd: { connections: 0, frames: 0 },
		requested: (kind) => arrived[kind].promise,
		answer(kind) {
			behaviours.delete(kind);
			for (const send of waiting[kind].splice(0)) send();
		},
		closeConnections() {
			for (const socket of sockets) socket.destroy();
		},
		openConnections: () => sockets.size,
		markSessionEnded() {
			sessionEnded = true;
		},
	};
	const server = net.createServer((socket) => {
		if (sessionEnded) broker.afterEnd.connections += 1;
		sockets.add(socket);
		socket.on("error", () => {});
		socket.on("close", () => sockets.delete(socket));
		socket.on(
			"data",
			createMessageReader(
				(message) => {
					if (typeof message !== "object" || message === null || Array.isArray(message)) return;
					if (message.type === "health" && typeof message.requestId === "string") {
						writeMessage(socket, { type: "health", requestId: message.requestId, instanceId: "fake-broker" });
						return;
					}
					if (sessionEnded) broker.afterEnd.frames += 1;
					const kind: Answered | undefined =
						message.type === "broker_status"
							? "broker_status"
							: message.type === "register" || message.type === "register_verified"
								? "register"
								: undefined;
					if (kind === undefined) return;
					broker.requests[kind] += 1;
					const send = () => writeMessage(socket, reply(kind, message));
					const how = behaviours.get(kind) ?? "answer";
					if (how === "close") socket.destroy();
					else if (how === "hold") waiting[kind].push(send);
					else send();
					arrived[kind].resolve();
				},
				() => {},
			),
		);
	});
	await new Promise<void>((listening) =>
		server.listen(getBrokerSocketPath(process.platform, loaded.agentDir), listening),
	);
	brokerCloses.push(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((closed) => server.close(() => closed()));
	});
	return broker;
}

interface ToolResult {
	readonly isError?: boolean;
	readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}

interface Session {
	/**
	 * A subagent launch: it asks the session to authorize the child, which connects the session first. `signal` is the
	 * launch's own cancellation (Esc).
	 */
	launchSubagent(childName: string, signal?: AbortSignal): () => Outcome;
	/** Runs the session's `intercom` tool as a model call would, with the call's cancellation. */
	runIntercomTool(params: Record<string, JsonWireValue>, signal: AbortSignal): () => Outcome;
	/** The session ends: its runtime is cleaned up, as on `session_shutdown`. */
	end(): Promise<void>;
	/** The session begins to quit or reload: its lifetime signal aborts before its shutdown handlers run. */
	quitBegins(): void;
}

/** An interactive session with the Intercom extension loaded. */
async function startSession(): Promise<Session> {
	const handlers = new Map<string, Array<(event: never, ctx: ExtensionContext) => unknown>>();
	const events = createEventBus();
	const tools = new Map<string, { execute(...args: unknown[]): Promise<ToolResult> }>();
	const pi = {
		on(name: string, handler: (event: never, ctx: ExtensionContext) => unknown) {
			handlers.set(name, [...(handlers.get(name) ?? []), handler]);
		},
		registerTool(tool: { name: string; execute(...args: unknown[]): Promise<ToolResult> }) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		registerShortcut() {},
		registerMessageRenderer() {},
		async appendEntry() {},
		async appendEntries() {},
		getSessionName: () => undefined,
		events,
	};
	let connectAttempts = 0;
	loaded.intercomHeavy(pi as never, {
		beforeConnectAttempt: () => {
			connectAttempts += 1;
		},
	});
	const lifetime = new AbortController();
	const ctx = {
		hasUI: true,
		cwd: process.cwd(),
		isIdle: () => true,
		ui: { notify() {}, setStatus() {} },
		sessionManager: { getSessionId: () => "launching-session", getBranch: () => [], getEntries: () => [] },
		sessionSignal: lifetime.signal,
	} as unknown as ExtensionContext;
	for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" } as never, ctx);
	const launches: Array<() => Outcome> = [];
	let attemptsAtEnd = 0;
	const end = async (): Promise<void> => {
		lifetime.abort();
		for (const handler of handlers.get("session_shutdown") ?? [])
			await handler({ type: "session_shutdown", reason: "quit" } as never, ctx);
		attemptsAtEnd = connectAttempts;
	};
	sessions.push({
		end,
		// Once its launches have settled, an ended session starts no connect again, however long the clock runs.
		async quiet() {
			for (const launch of launches) assert.equal((await settledByRealIo(launch)).settled, true, "a launch hung");
			await vi.advanceTimersByTimeAsync(ENDED_SESSION_QUIET_MS);
			await realTurn();
			assert.equal(connectAttempts, attemptsAtEnd, "an ended session started another connect");
		},
	});
	const follow = (work: Promise<unknown>): (() => Outcome) => {
		const outcome = track(work);
		launches.push(outcome);
		return outcome;
	};
	return {
		launchSubagent: (childName, signal) =>
			follow(requestSupervisorAuthorization(events, childName, undefined, signal)),
		runIntercomTool: (params, signal) => {
			const tool = tools.get("intercom");
			assert.ok(tool, "the intercom tool is registered");
			return follow(tool.execute("call-6980", params, signal, undefined, ctx));
		},
		end,
		quitBegins: () => lifetime.abort(),
	};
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

/** The outcome once it settles on real I/O alone, the fake clock standing still; unsettled after `REAL_IO_BOUND_MS`. */
async function settledByRealIo(outcome: () => Outcome): Promise<Outcome> {
	const started = performance.now();
	while (!outcome().settled && performance.now() - started < REAL_IO_BOUND_MS) await realTurn();
	return outcome();
}

async function untilTrue(condition: () => boolean, message = "the condition never held"): Promise<void> {
	const started = performance.now();
	while (!condition() && performance.now() - started < REAL_IO_BOUND_MS) await realTurn();
	assert.ok(condition(), message);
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
	return settledByRealIo(launch);
}

test("the first subagent launch waits for a starting broker that answers its routing state after 5 s (#6980)", async () => {
	const broker = await startFakeBroker({ broker_status: "hold" });
	const session = await startSession();

	const launch = session.launchSubagent("worker");
	await broker.requested("broker_status");
	await vi.advanceTimersByTimeAsync(STARTING_BROKER_ANSWER_MS);
	await realTurn();
	assert.deepEqual(launch(), { settled: false });
	broker.answer("broker_status");

	assert.deepEqual(await settledByRealIo(launch), { settled: true, value: AUTHORIZATION });
	assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
	assert.equal(vi.mocked(loaded.spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("the first subagent launch waits for a broker still busy starting for more than 10 s after its routing answer (#6980)", async () => {
	const broker = await startFakeBroker({ register: "hold" });
	const session = await startSession();

	const launch = session.launchSubagent("worker");
	await broker.requested("register");
	await vi.advanceTimersByTimeAsync(STARTING_BROKER_REGISTRATION_MS);
	await realTurn();
	assert.deepEqual(launch(), { settled: false });
	broker.answer("register");

	assert.deepEqual(await settledByRealIo(launch), { settled: true, value: AUTHORIZATION });
	assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
	assert.equal(vi.mocked(loaded.spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("a broker that never answers its routing state fails the launch with broker-routing-timeout at the configured start-up bound (#6980)", async () => {
	writeConfig({ brokerStartupTimeoutMs: CONFIGURED_STARTUP_TIMEOUT_MS });
	const broker = await startFakeBroker({ broker_status: "hold" });
	const session = await startSession();

	const launch = session.launchSubagent("worker");
	await broker.requested("broker_status");

	const error = routingTimeout(await passBound(launch, CONFIGURED_STARTUP_TIMEOUT_MS));
	assert.equal(error.code, "broker-routing-timeout");
	assert.equal(error.phase, "broker_status");
	assert.equal(error.timeoutMs, CONFIGURED_STARTUP_TIMEOUT_MS);
	assert.equal(
		error.message,
		"The Intercom broker did not report its routing state within 12 seconds (broker_status), so this session cannot tell " +
			"whether it routes across machines (broker-routing-timeout). Run `atomic intercom restart` to replace the broker, then retry.",
	);
	assert.deepEqual(broker.requests, { broker_status: 1, register: 0 });
	assert.equal(vi.mocked(loaded.spawnBrokerIfNeeded).mock.calls.length, 1);
});

test.each([
	{ brokerStartupTimeoutMs: CONFIGURED_STARTUP_TIMEOUT_MS, boundMs: CONFIGURED_STARTUP_TIMEOUT_MS },
	{ brokerStartupTimeoutMs: 1_000, boundMs: 10_000 },
])(
	"a broker that never answers the registration fails the launch with the connection timeout at $boundMs ms for a $brokerStartupTimeoutMs ms start-up budget (#6980)",
	async ({ brokerStartupTimeoutMs, boundMs }) => {
		writeConfig({ brokerStartupTimeoutMs });
		const broker = await startFakeBroker({ register: "hold" });
		const session = await startSession();

		const launch = session.launchSubagent("worker");
		await broker.requested("register");

		const error = failure(await passBound(launch, boundMs));
		assert.ok(error instanceof loaded.IntercomBrokerTimeoutError, String(error));
		assert.equal(error.message, "Connection timeout");
		assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
		assert.equal(vi.mocked(loaded.spawnBrokerIfNeeded).mock.calls.length, 1);
	},
);

test("a ready broker answers the launch's routing check and registration at once, one request each (#6980)", async () => {
	const broker = await startFakeBroker();
	const session = await startSession();

	assert.deepEqual(await settledByRealIo(session.launchSubagent("worker")), { settled: true, value: AUTHORIZATION });
	assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
	assert.equal(vi.mocked(loaded.spawnBrokerIfNeeded).mock.calls.length, 1);
});

test("a start-up budget below 5 s still gives the routing answer a control request's 5 s (#6980)", async () => {
	const broker = await startFakeBroker({ broker_status: "hold" });

	const query = track(queryBrokerRouting(loaded.agentDir, 1_000));
	await broker.requested("broker_status");

	assert.equal(routingTimeout(await passBound(query, 5_000)).timeoutMs, 5_000);
});

test("a broker that closes the routing request mid-wait ends the wait at once, and the launch registers on this machine only (#6980)", async () => {
	const broker = await startFakeBroker({ broker_status: "hold" });
	const session = await startSession();

	const launch = session.launchSubagent("worker");
	await broker.requested("broker_status");
	broker.closeConnections();

	assert.deepEqual(await settledByRealIo(launch), { settled: true, value: AUTHORIZATION });
	assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
});

test("a broker that closes the registration mid-wait ends the launch at once with broker-routing-unavailable (#6980)", async () => {
	const broker = await startFakeBroker({ register: "hold" });
	const session = await startSession();

	const launch = session.launchSubagent("worker");
	await broker.requested("register");
	broker.closeConnections();

	const error = failure(await settledByRealIo(launch));
	assert.ok(isIntercomRoutingUnavailableError(error), String(error));
	assert.deepEqual([error.reason, error.phase], ["unsupported", "register"]);
	assert.deepEqual(broker.requests, { broker_status: 1, register: 1 });
});

const CONNECT_PHASES = ["socket", "status", "register", "backoff"] as const;
const SESSION_ENDINGS = ["shuts down", "begins to quit"] as const;

test.each(CONNECT_PHASES.flatMap((phase) => SESSION_ENDINGS.map((ending) => ({ phase, ending }))))(
	"a session that $ending while connecting, in the $phase phase, sends the broker nothing more and leaves no timers (#6980)",
	async ({ phase, ending }) => {
		const broker = await startFakeBroker(
			phase === "status"
				? { broker_status: "hold" }
				: phase === "register"
					? { register: "hold" }
					: phase === "backoff"
						? { register: "close" }
						: {},
		);
		const socketAnswers = Promise.withResolvers<undefined>();
		if (phase === "socket") vi.mocked(loaded.spawnBrokerIfNeeded).mockImplementationOnce(() => socketAnswers.promise);
		const session = await startSession();

		const launch = session.launchSubagent("worker");
		if (phase === "socket") await untilTrue(() => vi.mocked(loaded.spawnBrokerIfNeeded).mock.calls.length === 1);
		if (phase === "status") await broker.requested("broker_status");
		if (phase === "register") await broker.requested("register");
		// The registration failed, and the session waits out its reconnect backoff.
		if (phase === "backoff") assert.equal((await settledByRealIo(launch)).settled, true);

		broker.markSessionEnded();
		const ended = ending === "shuts down" ? session.end() : Promise.resolve(session.quitBegins());
		// The broker answers on its socket just as the session ends; the session's cleanup waits for that start.
		if (phase === "socket") socketAnswers.resolve(undefined);
		await ended;

		assert.ok(failure(await settledByRealIo(launch)), "the launch ended without the clock moving");
		await vi.advanceTimersByTimeAsync(ENDED_SESSION_QUIET_MS);
		await realTurn();
		if (ending === "begins to quit") await session.end();

		assert.deepEqual(broker.afterEnd, { connections: 0, frames: 0 });
		assert.equal(vi.getTimerCount(), 0, "a timer outlived the session");
		await untilTrue(() => broker.openConnections() === 0, "a connection outlived the session");
	},
);

test("Esc during a subagent launch ends its wait for the broker at once, and the launch asks for no authorization (#6980)", async () => {
	const broker = await startFakeBroker({ broker_status: "hold" });
	const session = await startSession();
	const esc = new AbortController();
	const authorizations = vi.mocked(loaded.IntercomClientPrototype.authorizeSupervisorChild);

	const launch = session.launchSubagent("worker", esc.signal);
	await broker.requested("broker_status");
	const pressed = new Error("Esc");
	esc.abort(pressed);

	assert.equal(failure(await settledByRealIo(launch)), pressed);
	// The session's own connect goes on, and registers once the broker answers; the launch's child is never authorized.
	broker.answer("broker_status");
	await broker.requested("register");
	await realTurn();
	assert.equal(authorizations.mock.calls.length, 0);
});

test("Esc during an intercom tool call that waits for the broker ends the call at once as cancelled (#6980)", async () => {
	const broker = await startFakeBroker({ broker_status: "hold" });
	const session = await startSession();
	const esc = new AbortController();

	const call = session.runIntercomTool({ action: "status" }, esc.signal);
	await broker.requested("broker_status");
	esc.abort();

	const outcome = await settledByRealIo(call);
	assert.ok(outcome.settled && "value" in outcome, JSON.stringify(outcome));
	const result = outcome.value as ToolResult;
	assert.equal(result.isError, true);
	assert.deepEqual(result.content, [{ type: "text", text: "Cancelled" }]);
});
