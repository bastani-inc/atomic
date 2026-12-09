import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, test } from "vitest";
import { removeTestDirectory } from "../helpers/test-directory-removal.js";

const agentDir = mkdtempSync(join(tmpdir(), "icv-"));
const previousAgentDir = process.env.ATOMIC_CODING_AGENT_DIR;
const previousLegacyAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.ATOMIC_CODING_AGENT_DIR = agentDir;
delete process.env.PI_CODING_AGENT_DIR;

const { createMessageReader, writeMessage } = await import("../../packages/intercom/broker/framing.js");
const { getBrokerPidPath, getBrokerRetiringPath, getBrokerSocketPath, getBrokerSpawnLockPath, getIntercomDirPath } =
	await import("../../packages/intercom/broker/paths.js");
const { IntercomClient } = await import("../../packages/intercom/broker/client.js");
const { BROKER_RETIRING_MARKER_MAX_AGE_MS, BROKER_RETIRING_MARKER_MAX_FUTURE_SKEW_MS } = await import(
	"../../packages/intercom/broker/retiring-broker-check.js"
);
const { newStartIdentity, pidPublication } = await import("../../packages/intercom/broker/pid-publication.js");
const { processStart } = await import("../../packages/intercom/broker/stale-lock-file.js");
const { BROKER_SPAWN_LOCK_MAX_AGE_MS } = await import("../../packages/intercom/broker/spawn.js");
const {
	BROKER_ROUTING_CHANGED_CODE,
	BROKER_ROUTING_CHANGED_REASON,
	IntercomBrokerRetiringError,
	isIntercomBrokerRetiring,
} = await import("../../packages/intercom/recoverable-disconnect.js");
const {
	isIntercomBrokerProtocolError,
	isIntercomRoutingChangedError,
	isIntercomRoutingUnavailableError,
	isRetryableIntercomRoutingError,
} = await import("@bastani/atomic");
const { BROKER_PROTOCOL, LEGACY_BROKER_PROTOCOL } = await import("../../packages/intercom/broker/protocol-version.js");

const servers: net.Server[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	rmSync(getBrokerPidPath(agentDir), { force: true });
	rmSync(getBrokerRetiringPath(agentDir), { recursive: true, force: true });
	rmSync(getBrokerSpawnLockPath(agentDir), { force: true });
});

afterAll(() => {
	if (previousAgentDir === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
	else process.env.ATOMIC_CODING_AGENT_DIR = previousAgentDir;
	if (previousLegacyAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousLegacyAgentDir;
	removeTestDirectory(agentDir, { retries: 20, retryDelayMs: 50 });
});

type Frame = Record<string, unknown> & { type?: string };

async function fakeBroker(onRegister: (socket: net.Socket, frame: Frame) => void): Promise<Frame[]> {
	mkdirSync(getIntercomDirPath(), { recursive: true, mode: 0o700 });
	const received: Frame[] = [];
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					const message = frame as Frame;
					if (message.type === "health" && typeof message.requestId === "string") {
						writeMessage(socket, { type: "health", requestId: message.requestId, instanceId: "fake-broker" });
						return;
					}
					received.push(message);
					if (message.type === "register" || message.type === "register_verified") onRegister(socket, message);
				},
				() => socket.destroy(),
			),
		);
	});
	await new Promise<void>((resolve) => server.listen(getBrokerSocketPath(), resolve));
	servers.push(server);
	return received;
}

const SESSION = { cwd: "/client", model: "client-model", pid: process.pid, startedAt: 1, lastActivity: 1 };

async function connectFailure(expectedAcrossMachines: boolean | undefined, verify = true): Promise<unknown> {
	const client = new IntercomClient("client-under-test", { connectTimeoutMs: 2_000 });
	try {
		await client.connect(
			SESSION,
			undefined,
			undefined,
			undefined,
			undefined,
			expectedAcrossMachines === undefined ? undefined : { acrossMachines: expectedAcrossMachines, verify },
		);
	} catch (error) {
		return error;
	} finally {
		await client.disconnect().catch(() => {});
	}
	throw new Error("connect unexpectedly succeeded");
}

describe("registering with the routing a session verified (#4320)", () => {
	test("sends the verified opcode with the expected routing, and the plain opcode without one", async () => {
		const received = await fakeBroker((socket) =>
			writeMessage(socket, { type: "registered", sessionId: "fake-session" }),
		);
		for (const expected of [true, false, undefined]) {
			const client = new IntercomClient("client-under-test", { connectTimeoutMs: 2_000 });
			await client.connect(
				SESSION,
				undefined,
				undefined,
				undefined,
				undefined,
				expected === undefined ? undefined : { acrossMachines: expected, verify: true },
			);
			await client.disconnect();
		}
		const registrations = received.filter((frame) => frame.type === "register" || frame.type === "register_verified");
		assert.deepEqual(
			registrations.map((frame) => [frame.type, frame.expectedRouting]),
			[
				["register_verified", { acrossMachines: true }],
				["register_verified", { acrossMachines: false }],
				["register", undefined],
			],
		);
		assert.deepEqual(
			registrations.map((frame) => frame.protocol),
			[BROKER_PROTOCOL, BROKER_PROTOCOL, BROKER_PROTOCOL],
		);
	});

	test("a broker that closes a verified registration without answering is reported as unsupported at the register phase", async () => {
		const received = await fakeBroker((socket) => socket.destroy());

		const error = await connectFailure(false);

		assert.ok(isIntercomRoutingUnavailableError(error), String(error));
		assert.deepEqual([error.reason, error.phase, error.retryable], ["unsupported", "register", true]);
		assert.deepEqual(
			received.map((frame) => frame.type),
			["register_verified"],
		);
	});

	test("a verified registration dropped while a successor broker replaced broker.pid is retiring even when the socket already answers (#4538)", async () => {
		for (const scenario of ["unlinked", "replaced-pid", "replaced-same-pid-new-mtime", "created"] as const) {
			const pidPath = getBrokerPidPath(agentDir);
			mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
			rmSync(pidPath, { force: true });
			if (scenario !== "created") {
				writeFileSync(pidPath, String(process.pid));
				const earlier = (Date.now() - 5_000) / 1_000;
				utimesSync(pidPath, earlier, earlier);
			}
			await fakeBroker((socket) => {
				if (scenario === "unlinked") rmSync(pidPath, { force: true });
				else if (scenario === "replaced-pid") writeFileSync(pidPath, String(process.pid + 1));
				else if (scenario === "replaced-same-pid-new-mtime") {
					writeFileSync(pidPath, String(process.pid));
					const later = Date.now() / 1_000;
					utimesSync(pidPath, later, later);
				} else if (scenario === "created") writeFileSync(pidPath, String(process.pid));
				socket.destroy();
			});

			const error = await connectFailure(false);

			assert.ok(error instanceof IntercomBrokerRetiringError, `${scenario}: ${String(error)}`);
			assert.equal(isIntercomBrokerRetiring(error), true, scenario);
			assert.equal(isIntercomRoutingUnavailableError(error), false, scenario);
			for (const server of servers.splice(0)) {
				if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		}
	});

	test("a verified registration dropped while a live spawn lock is held is retiring even if the socket still briefly answers (#4538)", async () => {
		mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
		writeFileSync(getBrokerSpawnLockPath(agentDir), `${process.pid}\n${Date.now()}\n`);
		await fakeBroker((socket) => socket.destroy());

		const error = await connectFailure(false);

		assert.ok(error instanceof IntercomBrokerRetiringError, String(error));
		assert.equal(isIntercomRoutingUnavailableError(error), false);
	});

	test("a stale spawn lock does not mask an answering broker that drops register_verified as unsupported (#4538)", async () => {
		mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
		const staleLocks = [
			`99999999\n${Date.now()}\n`,
			`0\n${Date.now()}\n`,
			`-1\n${Date.now()}\n`,
			`${process.pid}\n${Date.now() - BROKER_SPAWN_LOCK_MAX_AGE_MS - 1_000}\n`,
			"",
		];
		if (process.platform === "linux" || process.platform === "win32" || process.platform === "darwin") {
			staleLocks.push(`${process.pid} 1\n${Date.now()}\n`);
		}
		await fakeBroker((socket) => socket.destroy());
		for (const staleLock of staleLocks) {
			writeFileSync(getBrokerSpawnLockPath(agentDir), staleLock);
			const error = await connectFailure(false);
			assert.ok(isIntercomRoutingUnavailableError(error), `${JSON.stringify(staleLock)}: ${String(error)}`);
			assert.deepEqual([error.reason, error.phase], ["unsupported", "register"]);
		}
	});

	test("a verified registration dropped by a crashed broker whose broker.pid names an exited process is retiring (#4538)", async () => {
		mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
		writeFileSync(getBrokerPidPath(agentDir), "99999999");
		await fakeBroker((socket) => socket.destroy());

		const error = await connectFailure(false);

		assert.ok(error instanceof IntercomBrokerRetiringError, String(error));
		assert.equal(isIntercomRoutingUnavailableError(error), false);
	});

	test("a verified registration dropped while the live broker has marked itself retiring is retiring even if its socket still answers", async () => {
		mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
		writeFileSync(getBrokerPidPath(agentDir), pidPublication(process.pid, newStartIdentity()));
		const start = processStart(process.pid);
		const pidLine = start ? `${process.pid} ${start}` : String(process.pid);
		await fakeBroker((socket) => socket.destroy());

		// Current timestamp and bounded backward clock step (within max future skew) both classify as retiring.
		for (const markedAt of [Date.now(), Date.now() + BROKER_RETIRING_MARKER_MAX_FUTURE_SKEW_MS - 1_000]) {
			writeFileSync(getBrokerRetiringPath(agentDir), `${pidLine}\n${markedAt}\n`);
			const error = await connectFailure(false);
			assert.ok(error instanceof IntercomBrokerRetiringError, `${markedAt}: ${String(error)}`);
			assert.equal(isIntercomBrokerRetiring(error), true);
			assert.equal(isIntercomRoutingUnavailableError(error), false);
		}
	});

	test("a stale, far-future, extra-line, malformed, oversized, symlink, directory, or pid-less retiring marker does not mask an answering unsupported broker", async () => {
		mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
		const received = await fakeBroker((socket) => socket.destroy());

		// Missing broker.pid must ignore broker.retiring.
		writeFileSync(getBrokerRetiringPath(agentDir), `${process.pid}\n${Date.now()}\n`);
		const withoutPid = await connectFailure(false);
		assert.ok(isIntercomRoutingUnavailableError(withoutPid), String(withoutPid));
		assert.deepEqual([withoutPid.reason, withoutPid.phase], ["unsupported", "register"]);
		assert.deepEqual(
			received.map((frame) => frame.type),
			["register_verified"],
		);

		writeFileSync(getBrokerPidPath(agentDir), String(process.pid));
		const start = processStart(process.pid);
		const validPidLine = start ? `${process.pid} ${start}` : String(process.pid);
		const now = Date.now();
		const invalidMarkers = [
			`${process.pid + 1}\n${now}\n`,
			`0\n${now}\n`,
			`-1\n${now}\n`,
			`${process.pid} \n${now}\n`,
			` ${process.pid}\n${now}\n`,
			`${validPidLine} extra\n${now}\n`,
			`${validPidLine}\n${now}\nextra\n`,
			`${validPidLine}\n${now}\npartial`,
			`${validPidLine}\n${now}\n\n`,
			`${validPidLine}\r\n${now}\r\n`,
			`${validPidLine}\n ${now}\n`,
			`${validPidLine}\n${now - BROKER_RETIRING_MARKER_MAX_AGE_MS - 1_000}\n`,
			`${validPidLine}\n${now + BROKER_RETIRING_MARKER_MAX_FUTURE_SKEW_MS + 1_000}\n`,
			`${validPidLine}\n${Number.MAX_SAFE_INTEGER}\n`,
			`${process.pid} unrecognized-token\n${now}\n`,
			`${process.pid}\nnot-a-timestamp\n`,
			`${process.pid}\n${now}`,
			"",
			`${validPidLine}\n${now}\n${"x".repeat(600)}`,
		];
		if (process.platform === "linux" || process.platform === "win32" || process.platform === "darwin") {
			invalidMarkers.push(`${process.pid} 1\n${now}\n`);
		}
		for (const marker of invalidMarkers) {
			writeFileSync(getBrokerRetiringPath(agentDir), marker);
			const error = await connectFailure(false);
			assert.ok(
				isIntercomRoutingUnavailableError(error),
				`${JSON.stringify(marker.slice(0, 80))}: ${String(error)}`,
			);
			assert.deepEqual([error.reason, error.phase], ["unsupported", "register"]);
		}

		rmSync(getBrokerRetiringPath(agentDir), { force: true });
		mkdirSync(getBrokerRetiringPath(agentDir));
		const dirError = await connectFailure(false);
		assert.ok(isIntercomRoutingUnavailableError(dirError), String(dirError));
		assert.deepEqual([dirError.reason, dirError.phase], ["unsupported", "register"]);

		rmSync(getBrokerRetiringPath(agentDir), { recursive: true, force: true });
		const target = join(getIntercomDirPath(agentDir), "retiring-target.txt");
		writeFileSync(target, `${validPidLine}\n${now}\n`);
		let symlinkCreated = false;
		try {
			symlinkSync(target, getBrokerRetiringPath(agentDir));
			symlinkCreated = true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform !== "win32" || (code !== "EPERM" && code !== "EACCES")) throw error;
		}
		try {
			if (symlinkCreated) {
				const linkError = await connectFailure(false);
				assert.ok(isIntercomRoutingUnavailableError(linkError), String(linkError));
				assert.deepEqual([linkError.reason, linkError.phase], ["unsupported", "register"]);
			}
		} finally {
			rmSync(getBrokerRetiringPath(agentDir), { force: true });
			rmSync(target, { force: true });
		}

		if (process.platform !== "win32") {
			if (spawnSync("mkfifo", [getBrokerRetiringPath(agentDir)], { stdio: "ignore" }).status === 0) {
				try {
					let fifoTimer: ReturnType<typeof setTimeout> | undefined;
					const fifoError = await Promise.race([
						connectFailure(false),
						new Promise<never>((_, reject) => {
							fifoTimer = setTimeout(
								() => reject(new Error("retiring marker FIFO blocked classification")),
								2_000,
							);
						}),
					]).finally(() => clearTimeout(fifoTimer));
					assert.ok(isIntercomRoutingUnavailableError(fifoError), String(fifoError));
					assert.deepEqual([fifoError.reason, fifoError.phase], ["unsupported", "register"]);
				} finally {
					rmSync(getBrokerRetiringPath(agentDir), { force: true });
				}
			}

			if (process.getuid?.() !== 0) {
				writeFileSync(getBrokerRetiringPath(agentDir), `${validPidLine}\n${now}\n`, { mode: 0o000 });
				try {
					const unreadableError = await connectFailure(false);
					assert.ok(isIntercomRoutingUnavailableError(unreadableError), String(unreadableError));
					assert.deepEqual([unreadableError.reason, unreadableError.phase], ["unsupported", "register"]);
				} finally {
					chmodSync(getBrokerRetiringPath(agentDir), 0o600);
				}
			}
		}
	});

	test("an explicit brokerSocketPath ignores a live spawn lock or retiring marker in the ambient agent directory (#4538)", async () => {
		const otherDir = mkdtempSync(join(tmpdir(), "icv-explicit-"));
		mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
		writeFileSync(getBrokerPidPath(agentDir), String(process.pid));
		writeFileSync(getBrokerRetiringPath(agentDir), `${process.pid}\n${Date.now()}\n`);
		writeFileSync(getBrokerSpawnLockPath(agentDir), `${process.pid}\n${Date.now()}\n`);
		const explicitSocket = getBrokerSocketPath(process.platform, otherDir);
		mkdirSync(getIntercomDirPath(otherDir), { recursive: true, mode: 0o700 });
		const server = net.createServer((socket) => {
			socket.on("error", () => {});
			socket.on(
				"data",
				createMessageReader(
					() => socket.destroy(),
					() => socket.destroy(),
				),
			);
		});
		await new Promise<void>((resolve) => server.listen(explicitSocket, resolve));
		servers.push(server);
		try {
			const client = new IntercomClient("explicit-client", {
				connectTimeoutMs: 2_000,
				brokerSocketPath: explicitSocket,
			});
			const error = await client
				.connect(SESSION, undefined, undefined, undefined, undefined, { acrossMachines: false, verify: true })
				.catch((caught: unknown) => caught);
			assert.ok(isIntercomRoutingUnavailableError(error), String(error));
			assert.deepEqual([error.reason, error.phase], ["unsupported", "register"]);
		} finally {
			for (const s of servers.splice(0)) {
				if (s.listening) await new Promise<void>((resolve) => s.close(() => resolve()));
			}
			removeTestDirectory(otherDir, { retries: 20, retryDelayMs: 50 });
		}
	});

	test("an unverified registration closed by a broker that still answers keeps the plain closed-connection error", async () => {
		await fakeBroker((socket) => socket.destroy());

		const error = await connectFailure(undefined);

		assert.ok(error instanceof Error);
		assert.equal(isIntercomRoutingUnavailableError(error), false);
	});

	test("a routing-changed refusal keeps the routing the session expected, whichever it was", async () => {
		await fakeBroker((socket) => {
			writeMessage(socket, {
				type: "registration_failed",
				reason: BROKER_ROUTING_CHANGED_REASON,
				code: BROKER_ROUTING_CHANGED_CODE,
			});
			socket.end();
		});

		for (const expected of [true, false]) {
			const error = await connectFailure(expected);
			assert.ok(isIntercomRoutingChangedError(error), String(error));
			assert.equal(error.expectedAcrossMachines, expected);
			assert.equal(isRetryableIntercomRoutingError(error), true);
		}
	});

	test("a routing-changed refusal of an unverified registration, from a broker of another version, expects single-machine routing", async () => {
		await fakeBroker((socket) => {
			writeMessage(socket, {
				type: "registration_failed",
				reason: BROKER_ROUTING_CHANGED_REASON,
				code: BROKER_ROUTING_CHANGED_CODE,
			});
			socket.end();
		});

		const error = await connectFailure(undefined);

		assert.ok(isIntercomRoutingChangedError(error), String(error));
		assert.equal(error.expectedAcrossMachines, false);
		assert.equal(isRetryableIntercomRoutingError(error), true);
	});

	test("the refusal code is the wire contract an older or newer broker also speaks", () => {
		assert.equal(BROKER_ROUTING_CHANGED_CODE, "broker_routing_changed");
	});

	test("a broker that closes an unverified registration without answering keeps the plain closed-connection error (#4538)", async () => {
		const received = await fakeBroker((socket) => socket.destroy());

		const error = await connectFailure(false, false);

		assert.ok(error instanceof Error);
		assert.equal(isIntercomRoutingUnavailableError(error), false);
		assert.deepEqual(
			received.map((frame) => [frame.type, frame.expectedRouting]),
			[["register", undefined]],
		);
	});
});

describe("registering unverified with a broker of protocol 1 (#4538)", () => {
	for (const expected of [false, true]) {
		test(`a session that expects ${expected ? "multi-node" : "single-machine"} routing is refused when the broker reports the other routing in registered`, async () => {
			await fakeBroker((socket) =>
				writeMessage(socket, {
					type: "registered",
					sessionId: "fake-session",
					multiNodeRouting: expected ? "off" : "on",
				}),
			);

			const error = await connectFailure(expected, false);

			assert.ok(isIntercomRoutingChangedError(error), String(error));
			assert.equal(error.expectedAcrossMachines, expected);
		});
	}

	test("a broker that reports the routing the session expected, or none, registers it", async () => {
		let registrations = 0;
		const received = await fakeBroker((socket) => {
			registrations += 1;
			writeMessage(socket, {
				type: "registered",
				sessionId: "fake-session",
				...(registrations === 1 ? {} : { multiNodeRouting: "off" }),
			});
		});
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const client = new IntercomClient("client-under-test", { connectTimeoutMs: 2_000 });
			await client.connect(SESSION, undefined, undefined, undefined, undefined, {
				acrossMachines: false,
				verify: false,
			});
			assert.equal(client.isConnected(), true);
			await client.disconnect();
		}
		assert.deepEqual(
			received.map((frame) => frame.type),
			["register", "unregister", "register", "unregister"],
		);
	});

	test("a request of protocol 2 is refused with the typed protocol error before anything is sent to a broker that advertises no range", async () => {
		const received = await fakeBroker((socket) =>
			writeMessage(socket, { type: "registered", sessionId: "fake-session" }),
		);
		const client = new IntercomClient("client-under-test", { connectTimeoutMs: 2_000 });
		await client.connect(SESSION, undefined, undefined, undefined, undefined, {
			acrossMachines: false,
			verify: false,
		});
		try {
			assert.deepEqual(client.brokerProtocol, LEGACY_BROKER_PROTOCOL);
			const attempts: ReadonlyArray<readonly [string, () => Promise<void> | boolean]> = [
				["reserve_released_children", () => client.reserveReleasedChildren([{ childName: "worker", wake: false }])],
				["drop_released_children", () => client.dropReleasedChildren(["worker"])],
				["acknowledge_released_child_wake", () => client.acknowledgeReleasedChildWake("worker")],
				[
					"released_child_reply_ack",
					() =>
						client.acknowledgeReleasedChildReply(
							{
								childName: "worker",
								handoffId: "handoff",
								replyTo: "question",
								from: { ...SESSION, id: "peer" },
								message: { id: "reply", timestamp: 1, content: { text: "done" } },
							},
							true,
						),
				],
			];
			for (const [feature, attempt] of attempts) {
				const error = await (async () => {
					try {
						await attempt();
					} catch (caught) {
						return caught;
					}
					throw new Error(`${feature} was sent`);
				})();
				assert.ok(isIntercomBrokerProtocolError(error), String(error));
				assert.deepEqual(
					[
						error.code,
						error.feature,
						error.brokerProtocolMin,
						error.brokerProtocolMax,
						error.requiredProtocol,
						error.retryable,
					],
					["broker-protocol-unsupported", feature, 1, 1, 2, false],
				);
			}
			assert.equal(client.isConnected(), true);
			assert.deepEqual(
				received.map((frame) => frame.type),
				["register"],
			);
		} finally {
			await client.disconnect();
		}
	});

	test("a client that is not registered fails a request of protocol 2 as not connected, not with the protocol error", async () => {
		const client = new IntercomClient("client-under-test", { connectTimeoutMs: 2_000 });
		const error = await client
			.reserveReleasedChildren([{ childName: "worker", wake: false }])
			.catch((caught: unknown) => caught);
		assert.ok(error instanceof Error, String(error));
		assert.equal(isIntercomBrokerProtocolError(error), false);
		assert.match(error.message, /Not connected/);
		assert.equal(
			isIntercomBrokerProtocolError(
				await client.acknowledgeReleasedChildWake("worker").catch((caught: unknown) => caught),
			),
			false,
		);
		assert.equal(client.acknowledgeReleasedChildReply({} as never, true), false);
	});

	test("a broker that advertises protocol 2 receives the request, and its range is the client's", async () => {
		const received = await fakeBroker((socket) =>
			writeMessage(socket, { type: "registered", sessionId: "fake-session", protocol: { min: 1, max: 2 } }),
		);
		const client = new IntercomClient("client-under-test", { connectTimeoutMs: 2_000 });
		await client.connect(SESSION, undefined, undefined, undefined, undefined, {
			acrossMachines: false,
			verify: true,
		});
		try {
			assert.deepEqual(client.brokerProtocol, { min: 1, max: 2 });
			void client.dropReleasedChildren(["worker"]).catch(() => {});
			await new Promise((settle) => setTimeout(settle, 50));
			assert.deepEqual(
				received.map((frame) => frame.type),
				["register_verified", "drop_released_children"],
			);
		} finally {
			await client.disconnect();
		}
		assert.deepEqual(client.brokerProtocol, LEGACY_BROKER_PROTOCOL);
	});

	test("a registered frame whose capabilities are malformed fails the connection", async () => {
		await fakeBroker((socket) =>
			writeMessage(socket, { type: "registered", sessionId: "fake-session", extendsSaves: false }),
		);

		const error = await connectFailure(false, true);

		assert.ok(error instanceof Error);
		assert.match(error.message, /Invalid registered message/);
	});

	for (const protocol of [{ min: 2, max: 1 }, { min: 0, max: 2 }, { min: 1 }, "2"]) {
		test(`a registered frame with the malformed protocol ${JSON.stringify(protocol)} fails the connection`, async () => {
			await fakeBroker((socket) =>
				writeMessage(socket, { type: "registered", sessionId: "fake-session", protocol }),
			);

			const error = await connectFailure(false, true);

			assert.ok(error instanceof Error);
			assert.match(error.message, /Invalid registered message/);
		});
	}
});
