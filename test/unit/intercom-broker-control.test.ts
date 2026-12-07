import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
import { afterAll, beforeAll, describe, onTestFinished, test, vi } from "vitest";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import {
	BROKER_STOP_TIMEOUT_MS,
	expectedBrokerStorage,
	queryIntercomBroker,
	readLiveBrokers,
	restartIntercomBroker,
} from "../../packages/intercom/broker/control.js";
import { createMessageReader, writeMessage } from "../../packages/intercom/broker/framing.js";
import { getBrokerPidPath, getBrokerSocketPath } from "../../packages/intercom/broker/paths.js";
import { getJitiCliPath } from "../../packages/intercom/broker/spawn.js";
import { registerIntercomTool } from "../../packages/intercom/intercom-tool.js";
import { reconnectDelayMs } from "../../packages/intercom/reconnect-backoff.js";
import { ReplyTracker } from "../../packages/intercom/reply-tracker.js";
import { ReplyWaiterRegistry } from "../../packages/intercom/reply-waiter.js";
import type { BrokerMultiNodeStatus } from "../../packages/intercom/types.js";
import { keepProcessPid, keptExitedPid } from "../helpers/exited-process.js";
import { IntercomBrokerFixture } from "../helpers/intercom-broker-fixture.js";
import { recordProcess, signalRecordedProcess, stillRuns } from "../helpers/recorded-process.js";

/**
 * `atomic storage status` and `atomic intercom restart` (#3856, #3857) talk to real broker processes through
 * `broker/control.ts`; the broker answers `broker_status` and `shutdown` before any registration and writes a positive
 * multi-node line to `broker.log` either way.
 */

/**
 * A broker start, readiness, shutdown and multi-node opening on a local SQLite file; far above a healthy run (1-3 s). A
 * start compiles the broker from source, which has taken about 25 s on a Windows machine running the Intercom suite twice
 * at once.
 */
const BROKER_WAIT_MS = 60_000;
/**
 * Each scenario starts and stops real broker processes, up to two starts and a stop in one, and on Windows keeping a pid
 * starts PowerShell, which can take about 20 s on a loaded machine.
 */
const BROKER_SCENARIO_TIMEOUT_MS = 180_000;
/** How long a status that came back without the peer count waits before it is asked again. */
const STATUS_RETRY_INTERVAL_MS = 200;
/**
 * How many brokers a scenario starts, at most, before one registers its session. A broker that has had no session for its
 * idle window retires, so a broker that this process or the broker itself was too busy to register the session on in time
 * is gone, and the scenario starts another, as a session that finds no broker does.
 */
const BROKER_STARTS = 3;
/** What a broker logs as it retires for want of a session (`scheduleShutdownCheck` in `broker/broker.ts`). */
const IDLE_RETIREMENT = /No sessions connected for \d+ms since the last connection, shutting down/;

const repoRoot = resolve(import.meta.dirname, "../..");
const extensionDir = join(repoRoot, "packages/intercom");
// Short root: a Unix socket path must fit in about 104 bytes.
const root = mkdtempSync(join(tmpdir(), "icctl-"));
const fixtures: IntercomBrokerFixture[] = [];

function agentDirectory(name: string, settings?: object): string {
	const agentDir = join(root, name);
	mkdirSync(join(agentDir, "intercom"), { recursive: true });
	if (settings !== undefined) writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
	return agentDir;
}

function fixtureFor(agentDir: string): IntercomBrokerFixture {
	const fixture = new IntercomBrokerFixture(agentDir);
	fixtures.push(fixture);
	return fixture;
}

function brokerLog(agentDir: string): string {
	try {
		return readFileSync(join(agentDir, "intercom", "broker.log"), "utf8");
	} catch {
		return "";
	}
}

function socketAnswers(agentDir: string): Promise<boolean> {
	return new Promise((resolveAnswer) => {
		const socket = net.connect(getBrokerSocketPath(process.platform, agentDir));
		socket.once("connect", () => {
			socket.destroy();
			resolveAnswer(true);
		});
		socket.once("error", () => resolveAnswer(false));
	});
}

/** Start the real broker for `agentDir`, its output in the agent directory's `broker.log`, as a session spawns it. */
async function startBroker(fixture: IntercomBrokerFixture): Promise<ChildProcess> {
	const logFd = openSync(join(fixture.agentDir, "intercom", "broker.log"), "w");
	let broker: ChildProcess;
	try {
		broker = spawn(process.execPath, [getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")], {
			env: {
				...process.env,
				ATOMIC_CODING_AGENT_DIR: fixture.agentDir,
				PI_CODING_AGENT_DIR: undefined,
				ATOMIC_STORAGE: undefined,
			},
			stdio: ["ignore", logFd, logFd],
		});
		fixture.trackBroker(broker);
	} finally {
		closeSync(logFd);
	}
	await vi.waitFor(
		async () => {
			fixture.assertRunning();
			if (!(await socketAnswers(fixture.agentDir))) throw new Error("broker is not answering yet");
		},
		{ timeout: BROKER_WAIT_MS, interval: 20 },
	);
	return broker;
}

/**
 * Start the real broker and register session `name` on it. The broker retires once it has had no session for its idle
 * window since its last connection, here the start's own check that it answers. A broker that retired before it
 * registered the session is replaced, as a session that finds no broker starts one; any other failure fails the scenario.
 */
async function startBrokerWithSession(
	fixture: IntercomBrokerFixture,
	name: string,
): Promise<{ readonly broker: ChildProcess; readonly session: net.Socket }> {
	for (let start = 1; ; start += 1) {
		const broker = await startBroker(fixture);
		try {
			return { broker, session: await connectSession(fixture.agentDir, name) };
		} catch (error) {
			if (start === BROKER_STARTS || !(await retiredIdle(broker, fixture.agentDir))) throw error;
		}
	}
}

/** Whether `broker` exited, within a stop's bound, because it had no session for its idle window. */
async function retiredIdle(broker: ChildProcess, agentDir: string): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		exited(broker),
		new Promise<void>((resolveWait) => {
			timer = setTimeout(resolveWait, BROKER_STOP_TIMEOUT_MS);
		}),
	]);
	clearTimeout(timer);
	return broker.exitCode === 0 && IDLE_RETIREMENT.test(brokerLog(agentDir));
}

/**
 * Start a stand-in for a broker that predates `broker_status`: it drops a connection whose first frame is not `register`
 * and shuts down on SIGTERM. It names itself in broker.pid before it listens, so once it answers, the pid is there.
 */
function startLegacyBroker(fixture: IntercomBrokerFixture): ChildProcess {
	const legacy = spawn(
		process.execPath,
		[
			"-e",
			`const net = require("node:net");
			const fs = require("node:fs");
			fs.writeFileSync(process.argv[2], String(process.pid));
			const server = net.createServer((socket) => socket.on("data", () => socket.destroy()));
			server.listen(process.argv[1]);
			process.on("SIGTERM", () => server.close(() => process.exit(0)));`,
			getBrokerSocketPath(process.platform, fixture.agentDir),
			getBrokerPidPath(fixture.agentDir),
		],
		{ stdio: "ignore" },
	);
	fixture.trackBroker(legacy);
	return legacy;
}

/**
 * A registered session over the raw protocol; it keeps an idle broker from retiring until it closes. It fails when the
 * connection fails, closes or is refused before the broker registers it, or the broker doesn't answer within
 * {@link BROKER_WAIT_MS}.
 */
async function connectSession(agentDir: string, name: string): Promise<net.Socket> {
	const socket = net.connect(getBrokerSocketPath(process.platform, agentDir));
	socket.on("error", () => {});
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await new Promise<void>((resolveRegistered, reject) => {
			timer = setTimeout(
				() => reject(new Error(`The broker did not register session ${name} within ${BROKER_WAIT_MS} ms`)),
				BROKER_WAIT_MS,
			);
			socket.once("error", reject);
			socket.once("close", () => reject(new Error(`The broker closed session ${name} before registering it`)));
			socket.on(
				"data",
				createMessageReader((message) => {
					if (typeof message !== "object" || message === null || Array.isArray(message)) return;
					if (message.type === "registered") resolveRegistered();
					else if (message.type === "registration_failed")
						reject(new Error(`The broker refused session ${name}: ${JSON.stringify(message)}`));
				}, reject),
			);
			socket.once("connect", () => {
				const now = Date.now();
				writeMessage(socket, {
					type: "register",
					session: { name, cwd: root, model: "control-test", pid: process.pid, startedAt: now, lastActivity: now },
				});
			});
		});
	} catch (error) {
		socket.destroy();
		throw error;
	} finally {
		clearTimeout(timer);
	}
	return socket;
}

function exited(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
	return new Promise((resolveExit) => child.once("exit", () => resolveExit()));
}

afterAll(async () => {
	for (const fixture of fixtures.reverse()) await fixture.cleanup();
	rmSync(root, { recursive: true, force: true });
});

test(
	"a broker without shared storage logs and reports multi-node routing off (#3856)",
	async () => {
		const fixture = fixtureFor(agentDirectory("single"));
		const { session: keeper } = await startBrokerWithSession(fixture, "keeper");
		fixture.onCleanup(() => {
			keeper.destroy();
		});

		const query = await queryIntercomBroker(fixture.agentDir);
		assert.equal(query.state, "running");
		assert.ok(query.state === "running");
		assert.equal(query.report.sessions, 1);
		assert.equal(query.report.storage, undefined);
		assert.equal(query.report.multiNode.status, "off");
		assert.match(query.report.multiNode.reason ?? "", /no shared storage selection/);
		assert.match(brokerLog(fixture.agentDir), /Intercom multi-node routing is off: no shared storage selection/);
		assert.equal(expectedBrokerStorage(fixture.agentDir, {}), undefined);
	},
	BROKER_SCENARIO_TIMEOUT_MS,
);

describe("brokers sharing a SQLite selection", () => {
	const shared = join(root, "shared.sqlite");
	const settings = { storage: { path: shared, prefix: "t_" } };
	let first: IntercomBrokerFixture;
	let second: IntercomBrokerFixture;

	beforeAll(async () => {
		first = fixtureFor(agentDirectory("first", settings));
		second = fixtureFor(agentDirectory("second", settings));
		for (const fixture of [first, second]) {
			const { session: keeper } = await startBrokerWithSession(fixture, `keeper-${fixture === first ? "a" : "b"}`);
			fixture.onCleanup(() => {
				keeper.destroy();
			});
			await vi.waitFor(() => assert.match(brokerLog(fixture.agentDir), /Intercom multi-node routing is on/), {
				timeout: BROKER_WAIT_MS,
				interval: 50,
			});
		}
	}, BROKER_SCENARIO_TIMEOUT_MS);

	test("each broker logs multi-node routing on with its adapter and prefix (#3857)", () => {
		for (const fixture of [first, second]) {
			assert.match(brokerLog(fixture.agentDir), /Intercom multi-node routing is on \(adapter sqlite, prefix t_\)/);
		}
	});

	test(
		"status reports the selection's digest, the multi-node state and the live peer broker (#3857)",
		async () => {
			// The broker reads its live peers from the shared database within a 2 s bound, and a peer counts as live while it
			// renewed its lease within 30 s. On a loaded machine either can miss, and the report then names no peers for that
			// query. The broker is asked again until a report has them.
			const query = await vi.waitFor(
				async () => {
					const answered = await queryIntercomBroker(first.agentDir);
					assert.ok(answered.state === "running");
					assert.equal(answered.report.multiNode.peers?.length, 1);
					return answered;
				},
				{ timeout: BROKER_WAIT_MS, interval: STATUS_RETRY_INTERVAL_MS },
			);
			assert.equal(query.report.multiNode.status, "on");
			assert.equal(query.report.multiNode.adapter, "sqlite");
			assert.equal(query.report.multiNode.prefix, "t_");
			assert.equal(query.report.storage?.source, "settings");
			assert.equal(query.report.storage?.digest, expectedBrokerStorage(first.agentDir, {})?.digest);

			const database = await openNodeSqliteDatabase(shared);
			try {
				assert.equal((await readLiveBrokers(database, "t_"))?.length, 2);
				assert.equal(await readLiveBrokers(database, "absent_"), undefined);
			} finally {
				await database.close();
			}
		},
		BROKER_SCENARIO_TIMEOUT_MS,
	);

	test("a changed selection no longer matches the running broker's digest (#3857)", async () => {
		const query = await queryIntercomBroker(first.agentDir);
		assert.ok(query.state === "running");
		const changed = { storage: { ...settings.storage, prefix: "u_" } };
		const agentDir = agentDirectory("changed", changed);
		assert.notEqual(expectedBrokerStorage(agentDir, {})?.digest, query.report.storage?.digest);
		const fromEnv = expectedBrokerStorage(agentDir, { ATOMIC_STORAGE: JSON.stringify(settings.storage) });
		assert.equal(fromEnv?.source, "env");
		assert.equal(fromEnv?.digest, query.report.storage?.digest);
	});

	test(
		"a session's intercom status shows multi-node routing and its peers (#3857)",
		async () => {
			const client = new IntercomClient(undefined, {
				brokerSocketPath: getBrokerSocketPath(process.platform, first.agentDir),
			});
			const now = Date.now();
			await client.connect({
				name: "status",
				cwd: root,
				model: "control-test",
				pid: process.pid,
				startedAt: now,
				lastActivity: now,
			});
			try {
				type Tool = {
					execute(
						id: string,
						params: { action: string },
						signal: undefined,
						update: undefined,
						ctx: object,
					): Promise<{
						content: Array<{ text: string }>;
						isError: boolean;
						details?: { multiNode?: BrokerMultiNodeStatus };
					}>;
				};
				let tool: Tool | undefined;
				const replies = new ReplyWaiterRegistry();
				registerIntercomTool(
					{
						registerTool(value: Tool) {
							tool = value;
						},
						async appendEntry() {},
					} as never,
					{
						ensureConnected: async () => client,
						syncPresenceIdentity() {},
						homeGroup: () => "default",
						setJoinedGroups() {},
						clearJoinedGroups() {},
						confirmSend: false,
						beginReplyWait: (from: string, replyTo: string, signal?: AbortSignal) =>
							replies.begin(from, replyTo, signal),
						replyTracker: new ReplyTracker(),
					} as never,
				);
				assert.ok(tool);
				const statusTool = tool;
				// The broker reads its live peers from the shared database within a 2 s bound, and a peer counts as live while
				// it renewed its lease within 30 s. On a loaded machine either can miss, and the line then shows no peer count
				// for that call. The status is asked again until a call has it.
				const status = await vi.waitFor(
					async () => {
						const answered = await statusTool.execute("status", { action: "status" }, undefined, undefined, {
							sessionManager: { getSessionId: () => "atomic-session" },
							hasUI: false,
						});
						assert.equal(answered.isError, false, answered.content[0]?.text);
						assert.match(
							answered.content[0]?.text ?? "",
							/Multi-node routing: on \(adapter sqlite, prefix t_\), 1 peer broker live/,
						);
						return answered;
					},
					{ timeout: BROKER_WAIT_MS, interval: STATUS_RETRY_INTERVAL_MS },
				);
				assert.equal(status.details?.multiNode?.status, "on");
			} finally {
				await client.disconnect();
			}
		},
		BROKER_SCENARIO_TIMEOUT_MS,
	);
});

test(
	"restart stops a broker without sessions and reports that none restarted it (#3857)",
	async () => {
		const fixture = fixtureFor(agentDirectory("idle"));
		// A broker without sessions retires a few seconds after its last connection, and keeping its pid can take longer
		// than that on a loaded Windows machine: a session keeps it running meanwhile.
		const { broker, session: keeper } = await startBrokerWithSession(fixture, "keeper");
		assert.ok(broker.pid !== undefined);
		fixture.onCleanup(() => {
			keeper.destroy();
		});
		onTestFinished(await keepProcessPid(broker));
		keeper.destroy();
		// Each query is a new connection, so the last one, which finds no session, starts the broker's idle time again.
		await vi.waitFor(
			async () => {
				const query = await queryIntercomBroker(fixture.agentDir);
				assert.ok(query.state === "running" && query.report.sessions === 0, JSON.stringify(query));
			},
			{ timeout: BROKER_WAIT_MS, interval: 20 },
		);
		const outcome = await restartIntercomBroker(fixture.agentDir);
		assert.deepEqual(outcome, { status: "stopped", previous: { pid: broker.pid, sessions: 0 } });
		await exited(broker);
		assert.match(brokerLog(fixture.agentDir), /shutting down on request/);
		assert.deepEqual(await queryIntercomBroker(fixture.agentDir), { state: "stopped" });
		assert.deepEqual(await restartIntercomBroker(fixture.agentDir), { status: "not-running" });
	},
	BROKER_SCENARIO_TIMEOUT_MS,
);

test(
	"restart waits for a reconnecting session to start a new broker and reports it (#3857)",
	async () => {
		const fixture = fixtureFor(agentDirectory("restart"));
		// Connected first, so the broker does not retire for want of a session while its pid is being kept.
		const { broker: before, session } = await startBrokerWithSession(fixture, "reconnecting");
		assert.ok(before.pid !== undefined);
		onTestFinished(await keepProcessPid(before));
		// A real session reconnects through `spawnBrokerIfNeeded` once its broker is gone; this one starts the broker itself.
		let after: Promise<ChildProcess> | undefined;
		session.once("close", () => {
			after = exited(before).then(() => startBroker(fixture));
		});
		const progress: string[] = [];
		// The new broker starts as this test's own do, which can take longer than a session's reconnect is waited for.
		const outcome = await restartIntercomBroker(fixture.agentDir, {
			onProgress: (line) => progress.push(line),
			reconnectTimeoutMs: BROKER_WAIT_MS,
		});
		const replacement = await after;
		assert.ok(replacement?.pid !== undefined);
		assert.equal(outcome.status, "restarted");
		assert.ok(outcome.status === "restarted");
		assert.deepEqual(outcome.previous, { pid: before.pid, sessions: 1 });
		assert.ok(outcome.current.state === "running");
		assert.equal(outcome.current.report.pid, replacement.pid);
		assert.equal(outcome.current.report.multiNode.status, "off");
		assert.match(progress[0] ?? "", /Stopping the Intercom broker \(pid \d+, 1 session connected\)/);
	},
	BROKER_SCENARIO_TIMEOUT_MS,
);

test(
	"restart waits its default time for a session to start a new broker (#3857)",
	async () => {
		const fixture = fixtureFor(agentDirectory("restart-default"));
		const { broker: before, session } = await startBrokerWithSession(fixture, "reconnecting");
		assert.ok(before.pid !== undefined);
		onTestFinished(await keepProcessPid(before));
		// A stand-in that starts in a moment once a real session would first reconnect, so the restart's own default wait
		// decides, not the time a broker start takes.
		let after: Promise<ChildProcess> | undefined;
		session.once("close", () => {
			after = exited(before)
				.then(() => new Promise((resolveDelay) => setTimeout(resolveDelay, reconnectDelayMs(0))))
				.then(() => startLegacyBroker(fixture));
		});
		const outcome = await restartIntercomBroker(fixture.agentDir);
		const replacement = await after;
		assert.ok(replacement?.pid !== undefined);
		assert.deepEqual(outcome, {
			status: "restarted",
			previous: { pid: before.pid, sessions: 1 },
			current: { state: "legacy", pid: replacement.pid },
		});
	},
	BROKER_SCENARIO_TIMEOUT_MS,
);

test("a broker that unlinks broker.pid and closes mid-status is reported as stopped, not legacy (#4538)", async () => {
	const agentDir = agentDirectory("retiring-mid-status");
	const pidPath = getBrokerPidPath(agentDir);
	writeFileSync(pidPath, String(process.pid));
	const server = net.createServer((socket) => {
		socket.on("data", () => {
			rmSync(pidPath, { force: true });
			server.close();
			socket.destroy();
		});
	});
	await new Promise<void>((resolveListening) =>
		server.listen(getBrokerSocketPath(process.platform, agentDir), resolveListening),
	);
	try {
		assert.deepEqual(await queryIntercomBroker(agentDir), { state: "stopped" });
	} finally {
		if (server.listening) await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
	}
});

test("a broker replaced by a successor mid-status reports the successor as running, not legacy (#4538)", async () => {
	const agentDir = agentDirectory("replaced-mid-status");
	const pidPath = getBrokerPidPath(agentDir);
	writeFileSync(pidPath, String(process.pid));
	const earlier = (Date.now() - 5_000) / 1_000;
	utimesSync(pidPath, earlier, earlier);
	let requests = 0;
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return;
					if (frame.type !== "broker_status") return;
					requests += 1;
					if (requests === 1) {
						writeFileSync(pidPath, String(process.pid));
						const later = Date.now() / 1_000;
						utimesSync(pidPath, later, later);
						socket.destroy();
						return;
					}
					writeMessage(socket, {
						type: "broker_status",
						requestId: frame.requestId,
						report: {
							pid: process.pid,
							sessions: 0,
							multiNode: { status: "off" },
							protocol: { min: 1, max: 4 },
						},
					});
				},
				() => socket.destroy(),
			),
		);
	});
	await new Promise<void>((resolveListening) =>
		server.listen(getBrokerSocketPath(process.platform, agentDir), resolveListening),
	);
	try {
		const query = await queryIntercomBroker(agentDir);
		assert.equal(query.state, "running", JSON.stringify(query));
		assert.equal(requests, 2);
	} finally {
		if (server.listening) await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
	}
});

test("a silent broker that times out broker_status while a live spawn lock exists is not retried or reported stopped (#4538)", async () => {
	const { getBrokerSpawnLockPath } = await import("../../packages/intercom/broker/paths.js");
	const agentDir = agentDirectory("silent-with-lock");
	writeFileSync(getBrokerPidPath(agentDir), String(process.pid));
	writeFileSync(getBrokerSpawnLockPath(agentDir), `${process.pid}\n${Date.now()}\n`);
	let requests = 0;
	const sockets = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.on("close", () => sockets.delete(socket));
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					if (
						typeof frame === "object" &&
						frame !== null &&
						!Array.isArray(frame) &&
						frame.type === "broker_status"
					) {
						requests += 1;
						// Stay silent until the caller's timeout expires.
					}
				},
				() => {},
			),
		);
	});
	await new Promise<void>((resolveListening) =>
		server.listen(getBrokerSocketPath(process.platform, agentDir), resolveListening),
	);
	try {
		const query = await queryIntercomBroker(agentDir, 250);
		assert.deepEqual(query, { state: "legacy", pid: process.pid });
		assert.equal(requests, 1);
	} finally {
		for (const socket of sockets) socket.destroy();
		if (server.listening) await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
	}
});

test("a stale legacy endpoint with a dead PID is stopped, not a restarted broker (#3857)", async () => {
	const agentDir = agentDirectory("stale-legacy");
	const dead = await keptExitedPid();
	onTestFinished(() => dead.release());
	writeFileSync(getBrokerPidPath(agentDir), String(dead.pid));
	const server = net.createServer((socket) => socket.on("data", () => socket.destroy()));
	await new Promise<void>((resolveListening) =>
		server.listen(getBrokerSocketPath(process.platform, agentDir), resolveListening),
	);
	try {
		assert.deepEqual(await queryIntercomBroker(agentDir), { state: "stopped" });
	} finally {
		await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
	}
});

test(
	"restart stops a broker that predates broker_status with SIGTERM (#3857)",
	async () => {
		const agentDir = agentDirectory("legacy");
		const fixture = fixtureFor(agentDir);
		const legacy = startLegacyBroker(fixture);
		assert.ok(legacy.pid !== undefined);
		onTestFinished(await keepProcessPid(legacy));
		await vi.waitFor(
			async () => {
				fixture.assertRunning();
				if (!(await socketAnswers(agentDir))) throw new Error("legacy broker is not answering yet");
				if (readFileSync(getBrokerPidPath(agentDir), "utf8") !== String(legacy.pid)) throw new Error("no pid yet");
			},
			{ timeout: BROKER_WAIT_MS, interval: 20 },
		);
		assert.deepEqual(await queryIntercomBroker(agentDir), { state: "legacy", pid: legacy.pid });
		const outcome = await restartIntercomBroker(agentDir, { reconnectTimeoutMs: 200 });
		assert.deepEqual(outcome, { status: "stopped", previous: { pid: legacy.pid } });
		await exited(legacy);
	},
	BROKER_SCENARIO_TIMEOUT_MS,
);

/** How long before a process's start broker.pid is dated when a test stands in for a broker that wrote it and exited. */
const WRITTEN_BEFORE_ITS_PID_WAS_GIVEN_AGAIN_MS = 60_000;
/** A part of a second no write time a FAT or exFAT volume keeps has (they keep 2 s and 10 ms steps). */
const SUB_MILLISECOND_S = 0.000_345_6;

// Windows gives the pid of an exited process to another within seconds; elsewhere a pid is given out again only after
// the whole range has been used, and the restart's check there is the start token it read when it found the broker.
test.skipIf(process.platform !== "win32")(
	"restart never ends a process that was given the pid broker.pid names after the broker wrote it",
	async () => {
		const agentDir = agentDirectory("reused-pid");
		const socketPath = getBrokerSocketPath(process.platform, agentDir);
		// A pipe that still accepts and drops a connection, as a terminated broker's can for a moment on Windows.
		const server = net.createServer((socket) => socket.on("data", () => socket.destroy()));
		await new Promise<void>((resolveListening) => server.listen(socketPath, resolveListening));
		onTestFinished(() => new Promise<void>((resolveClosed) => server.close(() => resolveClosed())));
		const later = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		await new Promise<void>((resolveSpawned) => later.once("spawn", () => resolveSpawned()));
		assert.ok(later.pid !== undefined);
		const recorded = await recordProcess(later.pid);
		onTestFinished(async () => {
			await signalRecordedProcess(recorded);
		});
		// broker.pid as the broker that held this pid wrote it, a minute before the pid was given to `later`, on a volume
		// that keeps write times to 100 ns (the sub-millisecond part keeps it off the coarse steps FAT and exFAT keep).
		const pidPath = getBrokerPidPath(agentDir);
		writeFileSync(pidPath, String(later.pid));
		const written = (Date.now() - WRITTEN_BEFORE_ITS_PID_WAS_GIVEN_AGAIN_MS) / 1_000 + SUB_MILLISECOND_S;
		utimesSync(pidPath, written, written);

		assert.deepEqual(await queryIntercomBroker(agentDir), { state: "stopped" });
		assert.deepEqual(await restartIntercomBroker(agentDir, { stopTimeoutMs: 1_000, reconnectTimeoutMs: 200 }), {
			status: "not-running",
		});
		assert.equal(await stillRuns(recorded), true, "restart ended the process that now has the broker's pid");
	},
	BROKER_SCENARIO_TIMEOUT_MS,
);

/** How far off local time read back as UTC is after the clocks went forward. */
const CLOCK_CHANGE_MS = 3_600_000;

test(
	"restart stops a broker whose broker.pid write time a FAT volume kept in local time, as it stopped it before",
	async () => {
		const agentDir = agentDirectory("fat-volume");
		const socketPath = getBrokerSocketPath(process.platform, agentDir);
		// A broker that predates broker_status: it drops a connection whose first frame is not `register`, and shuts down
		// on SIGTERM.
		const legacy = spawn(
			process.execPath,
			[
				"-e",
				`const net = require("node:net");
				const fs = require("node:fs");
				const server = net.createServer((socket) => socket.on("data", () => socket.destroy()));
				server.listen(process.argv[1], () => fs.writeFileSync(process.argv[2], String(process.pid)));
				process.on("SIGTERM", () => server.close(() => process.exit(0)));`,
				socketPath,
				getBrokerPidPath(agentDir),
			],
			{ stdio: "ignore" },
		);
		const fixture = fixtureFor(agentDir);
		fixture.trackBroker(legacy);
		assert.ok(legacy.pid !== undefined);
		onTestFinished(await keepProcessPid(legacy));
		await vi.waitFor(
			async () => {
				fixture.assertRunning();
				if (!(await socketAnswers(agentDir))) throw new Error("legacy broker is not answering yet");
				if (readFileSync(getBrokerPidPath(agentDir), "utf8") !== String(legacy.pid)) throw new Error("no pid yet");
			},
			{ timeout: BROKER_WAIT_MS, interval: 20 },
		);
		// FAT keeps the write time rounded up to 2 s, in local time: after the clocks went forward, it reads an hour earlier
		// than the broker started.
		const pidPath = getBrokerPidPath(agentDir);
		const kept = (Math.ceil(statSync(pidPath).mtimeMs / 2_000) * 2_000 - CLOCK_CHANGE_MS) / 1_000;
		utimesSync(pidPath, kept, kept);

		assert.deepEqual(await queryIntercomBroker(agentDir), { state: "legacy", pid: legacy.pid });
		const outcome = await restartIntercomBroker(agentDir, { reconnectTimeoutMs: 200 });
		assert.deepEqual(outcome, { status: "stopped", previous: { pid: legacy.pid } });
		await exited(legacy);
	},
	BROKER_SCENARIO_TIMEOUT_MS,
);
