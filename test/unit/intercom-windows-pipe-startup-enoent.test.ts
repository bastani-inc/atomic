import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, afterEach, test, vi } from "vitest";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import { createMessageReader, writeMessage } from "../../packages/intercom/broker/framing.js";
import {
	getBrokerPidPath,
	getBrokerRetiringPath,
	getBrokerSocketPath,
	getIntercomDirPath,
} from "../../packages/intercom/broker/paths.js";
import { newStartIdentity, pidPublication } from "../../packages/intercom/broker/pid-publication.js";
import { mayBrokerBeStartingNamedPipe } from "../../packages/intercom/broker/retiring-broker-check.js";
import { isBrokerHealthAnswering, isSocketAnswering } from "../../packages/intercom/broker/socket-liveness.js";
import { processStart } from "../../packages/intercom/broker/stale-lock-file.js";
import {
	IntercomBrokerRetiringError,
	IntercomBrokerTimeoutError,
	IntercomClientDisconnectedError,
} from "../../packages/intercom/recoverable-disconnect.js";

const root = mkdtempSync(join(tmpdir(), "ic-pipe-enoent-"));
const servers: net.Server[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const server of servers.splice(0)) {
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

const SESSION = {
	name: "pipe-startup-client",
	cwd: root,
	model: "test",
	pid: process.pid,
	startedAt: 1,
	lastActivity: 1,
};

function freshAgentDir(label: string): { readonly agentDir: string; readonly socketPath: string } {
	const agentDir = join(root, `${label}-${randomUUID().slice(0, 8)}`);
	mkdirSync(getIntercomDirPath(agentDir), { recursive: true, mode: 0o700 });
	return { agentDir, socketPath: getBrokerSocketPath(process.platform, agentDir) };
}

async function startRegisteringBroker(
	socketPath: string,
	options: { readonly healthDelayMs?: number } = {},
): Promise<{
	readonly server: net.Server;
	readonly stats: { connections: number; healths: number; registers: number; clientClosedBeforeReply: boolean };
}> {
	if (process.platform !== "win32" && existsSync(socketPath)) unlinkSync(socketPath);
	const stats = { connections: 0, healths: 0, registers: 0, clientClosedBeforeReply: false };
	const server = net.createServer((socket) => {
		stats.connections += 1;
		socket.on("error", () => {});
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					const msg = frame as { type?: string; requestId?: string };
					if (msg.type === "health" && typeof msg.requestId === "string") {
						stats.healths += 1;
						const reply = () => {
							if (socket.destroyed || socket.writableEnded) {
								stats.clientClosedBeforeReply = true;
								return;
							}
							writeMessage(socket, {
								type: "health",
								requestId: msg.requestId,
								instanceId: "test-broker-instance",
							});
						};
						if (options.healthDelayMs !== undefined && options.healthDelayMs > 0) {
							setTimeout(reply, options.healthDelayMs);
						} else {
							reply();
						}
						return;
					}
					if (msg.type === "register" || msg.type === "register_verified") {
						stats.registers += 1;
						writeMessage(socket, { type: "registered", sessionId: "registered-after-enoent" });
					}
				},
				() => socket.destroy(),
			),
		);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	servers.push(server);
	return { server, stats };
}

function syntheticEnoentSocket(socketPath: string): net.Socket {
	const fake = new EventEmitter() as unknown as net.Socket & {
		destroyed: boolean;
		writableEnded: boolean;
		writable: boolean;
	};
	fake.destroyed = false;
	fake.writableEnded = false;
	fake.writable = false;
	fake.destroy = (() => {
		fake.destroyed = true;
		return fake;
	}) as net.Socket["destroy"];
	fake.end = (() => {
		fake.writableEnded = true;
		return fake;
	}) as net.Socket["end"];
	fake.write = (() => false) as net.Socket["write"];
	queueMicrotask(() => {
		if (!fake.destroyed) {
			fake.emit(
				"error",
				Object.assign(new Error(`connect ENOENT ${socketPath}`), { code: "ENOENT", syscall: "connect" }),
			);
		}
	});
	return fake;
}

test("isBrokerHealthAnswering exchanges health and keeps the client socket open until the broker replies", async () => {
	const { socketPath } = freshAgentDir("health-exchange");
	const { stats } = await startRegisteringBroker(socketPath, { healthDelayMs: 60 });

	const startedAt = performance.now();
	const answering = await isBrokerHealthAnswering(socketPath, 2_000);
	const elapsedMs = performance.now() - startedAt;

	assert.equal(answering, true);
	assert.equal(stats.healths, 1, "probe must send a health request");
	assert.equal(stats.clientClosedBeforeReply, false, "probe must keep the socket open until the reply arrives");
	assert.ok(elapsedMs >= 45, `strict health probe returned before the delayed health reply (${elapsedMs} ms)`);
});

test("isBrokerHealthAnswering fails closed on silent, mismatched, premature-close, or oversized responses", async () => {
	const modes = ["silent", "mismatch", "empty-instance", "close-immediately", "oversized"] as const;
	for (const mode of modes) {
		const { socketPath } = freshAgentDir(`health-reject-${mode}`);
		const server = net.createServer((socket) => {
			socket.on("error", () => {});
			if (mode === "close-immediately") {
				socket.destroy();
				return;
			}
			socket.on(
				"data",
				createMessageReader(
					(frame) => {
						const msg = frame as { requestId?: string };
						if (mode === "mismatch") {
							writeMessage(socket, { type: "health", requestId: `${msg.requestId}-wrong`, instanceId: "inst" });
						} else if (mode === "empty-instance") {
							writeMessage(socket, { type: "health", requestId: msg.requestId, instanceId: "" });
						} else if (mode === "oversized") {
							socket.write(Buffer.alloc(5000, 0x41));
						}
					},
					() => socket.destroy(),
				),
			);
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => resolve());
		});
		servers.push(server);

		assert.equal(await isBrokerHealthAnswering(socketPath, 120), false, `mode ${mode} must not pass strict health`);
	}
});

test("isSocketAnswering exchanges health for current brokers, degrades quickly for pre-0.9.42 or silent listeners, and fails fast when absent", async () => {
	const { socketPath: currentPath } = freshAgentDir("compat-current");
	const { stats } = await startRegisteringBroker(currentPath);
	const currentStart = performance.now();
	assert.equal(await isSocketAnswering(currentPath, 1_000), true);
	assert.equal(stats.healths, 1, "isSocketAnswering must exchange a health frame with current brokers");
	assert.ok(performance.now() - currentStart < 500);

	// Pre-0.9.42 broker rejects unknown `health` before `register` by destroying the socket immediately after reading it.
	const { socketPath: legacyPath } = freshAgentDir("compat-legacy");
	let legacySawHealth = false;
	const legacy = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					if ((frame as { type?: string }).type === "health") legacySawHealth = true;
					socket.destroy();
				},
				() => socket.destroy(),
			),
		);
	});
	await new Promise<void>((resolve, reject) => {
		legacy.once("error", reject);
		legacy.listen(legacyPath, () => resolve());
	});
	servers.push(legacy);
	const legacyStart = performance.now();
	assert.equal(await isSocketAnswering(legacyPath, 1_000), true);
	assert.equal(legacySawHealth, true);
	assert.ok(performance.now() - legacyStart < 500, "legacy broker must not wait out the full 1000 ms timeout");

	// Silent bare listener accepts without replying: stays open across the bounded fallback grace (< 1000 ms).
	const { socketPath: barePath } = freshAgentDir("compat-bare");
	let bareClosedEarly = false;
	const bare = net.createServer((socket) => {
		const acceptedAt = performance.now();
		socket.on("error", () => {});
		socket.resume();
		socket.once("close", () => {
			if (performance.now() - acceptedAt < 50) bareClosedEarly = true;
		});
	});
	await new Promise<void>((resolve, reject) => {
		bare.once("error", reject);
		bare.listen(barePath, () => resolve());
	});
	servers.push(bare);
	const bareStart = performance.now();
	assert.equal(await isSocketAnswering(barePath, 1_000), true);
	const bareElapsed = performance.now() - bareStart;
	assert.equal(bareClosedEarly, false, "must keep client handle open across the bounded fallback grace");
	assert.ok(bareElapsed < 500, `silent listener must degrade in bounded grace, not full timeout (${bareElapsed} ms)`);

	const { socketPath: missingPath } = freshAgentDir("compat-missing");
	assert.equal(await isSocketAnswering(missingPath, 1_000), false);
});

test("isSocketAnswering preserves positive occupancy once accepted even when timeout expires or health write throws synchronously, so a live Unix socket is never unlinked", async () => {
	// 1. Live silent listener where connect is accepted just before the overall timeout fires (so the overall timer
	// wins before LEGACY_HEALTH_FALLBACK_MS): compatibility probe must still report occupied (true)!
	const { agentDir, socketPath } = freshAgentDir("accepted-timeout-occupancy");
	let acceptedCount = 0;
	const server = net.createServer((socket) => {
		acceptedCount += 1;
		socket.on("error", () => {});
		socket.resume();
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	servers.push(server);

	const realConnect = net.connect;
	const delayedConnectSpy = vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		const sock = realConnect(...args);
		const origEmit = sock.emit.bind(sock);
		sock.emit = ((event: string | symbol, ...emitArgs: unknown[]) => {
			if (event === "connect") {
				// Deliver connect after 15 ms with timeoutMs = 40 ms while fallbackGraceMs = 100 ms;
				// performance.now() drift makes remainingMs <= 25 ms, and using a 35 ms overall timeout vs 100 ms grace
				// guarantees the overall timeout fires before the fallback timer if timeout is not guarded by `connected`.
				setTimeout(() => origEmit(event, ...emitArgs), 15);
				return true;
			}
			return origEmit(event, ...emitArgs);
		}) as typeof sock.emit;
		return sock;
	}) as typeof net.connect);
	const origPerfNow = performance.now.bind(performance);
	// Make performance.now() appear stationary inside onConnect so fallbackTimer schedules at full 100 ms while
	// the overall 35 ms timeout fires first — deterministically reproducing the timer race on every OS.
	const frozenNow = origPerfNow();
	const perfSpy = vi.spyOn(performance, "now").mockReturnValue(frozenNow);
	try {
		assert.equal(
			await isSocketAnswering(socketPath, 35),
			true,
			"compatibility probe must report true once connect was accepted even when overall timeout fires first",
		);
		// Strict health probe must still fail closed (false) on the same silent listener.
		assert.equal(await isBrokerHealthAnswering(socketPath, 35), false);
	} finally {
		perfSpy.mockRestore();
		delayedConnectSpy.mockRestore();
	}
	assert.ok(acceptedCount >= 1);

	// 2. Synchronous write failure immediately after connect must also preserve accepted occupancy for compatibility probe.
	const spy = vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		const sock = realConnect(...args);
		sock.write = (() => {
			throw new Error("simulated sync write failure after accept");
		}) as typeof sock.write;
		return sock;
	}) as typeof net.connect);
	try {
		assert.equal(
			await isSocketAnswering(socketPath, 500),
			true,
			"compatibility probe must report true when connect succeeded before a synchronous write throw",
		);
		assert.equal(
			await isBrokerHealthAnswering(socketPath, 500),
			false,
			"strict health probe must fail closed when health write throws",
		);
	} finally {
		spy.mockRestore();
	}

	// 3. On Unix, simulate broker startup occupancy check (and a real challenger broker): the live socket must never be unlinked!
	if (process.platform !== "win32") {
		assert.equal(existsSync(socketPath), true, "live Unix socket file must still exist");
		assert.equal(
			await isSocketAnswering(socketPath, 20),
			true,
			"short-timeout occupancy check keeps live socket intact",
		);
		// Start a second real broker process against this occupied directory; it must yield without unlinking socketPath.
		const { spawn } = await import("node:child_process");
		const { getJitiCliPath } = await import("../../packages/intercom/broker/spawn.js");
		const extensionDir = join(import.meta.dirname, "../../packages/intercom");
		const challenger = spawn(
			process.execPath,
			[getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")],
			{
				env: { ...process.env, ATOMIC_CODING_AGENT_DIR: agentDir },
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		const exitCode = await new Promise<number | null>((resolve) => challenger.once("exit", (code) => resolve(code)));
		assert.equal(exitCode, 0, "challenger broker must yield to live silent listener");
		assert.equal(existsSync(socketPath), true, "live Unix socket must never be unlinked by challenger");
		// Confirm the original live server still accepts a new connection on the exact same socket path.
		const beforeProbe = acceptedCount;
		assert.equal(await isSocketAnswering(socketPath, 20), true);
		await vi.waitFor(() => assert.ok(acceptedCount > beforeProbe), { timeout: 2_000, interval: 10 });
	}
});

test("mayBrokerBeStartingNamedPipe distinguishes a live starting broker from absent, dead, or retiring brokers", async () => {
	assert.equal(await mayBrokerBeStartingNamedPipe(undefined), true);

	const { agentDir } = freshAgentDir("starting-check");
	assert.equal(await mayBrokerBeStartingNamedPipe(agentDir), false, "missing broker.pid is not starting");

	const pidPath = getBrokerPidPath(agentDir);
	writeFileSync(pidPath, "99999999");
	assert.equal(await mayBrokerBeStartingNamedPipe(agentDir), false, "dead broker.pid is not starting");

	writeFileSync(pidPath, pidPublication(process.pid, newStartIdentity()));
	assert.equal(await mayBrokerBeStartingNamedPipe(agentDir), true, "live non-retiring broker.pid may be starting");

	const start = processStart(process.pid);
	const pidLine = start ? `${process.pid} ${start}` : String(process.pid);
	writeFileSync(getBrokerRetiringPath(agentDir), `${pidLine}\n${Date.now()}\n`);
	assert.equal(await mayBrokerBeStartingNamedPipe(agentDir), false, "live broker.retiring must fail fast");
});

test("IntercomClient.connect retries a transient pre-write ENOENT when the broker socket is live and answering", async () => {
	const { socketPath } = freshAgentDir("transient-enoent");
	const { stats } = await startRegisteringBroker(socketPath);
	const realConnect = net.connect;
	let intercepted = 0;
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		intercepted += 1;
		if (intercepted === 1) return syntheticEnoentSocket(socketPath);
		return realConnect(...args);
	}) as typeof net.connect);

	const client = new IntercomClient("transient-enoent-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 5_000,
	});
	client.on("error", () => {});
	try {
		await client.connect(SESSION);
		assert.equal(client.sessionId, "registered-after-enoent");
		assert.equal(stats.registers, 1, "exactly one register frame reaches the broker");
		assert.ok(intercepted >= 2, `expected retry after transient ENOENT, saw ${intercepted} connect call(s)`);
	} finally {
		await client.disconnect().catch(() => {});
	}
});

test("IntercomClient.connect still fails with IntercomBrokerRetiringError when ENOENT hits an absent broker", async () => {
	const { socketPath } = freshAgentDir("absent-broker");
	const client = new IntercomClient("absent-broker-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 5_000,
	});
	client.on("error", () => {});
	await assert.rejects(
		client.connect(SESSION),
		(error: unknown) =>
			error instanceof IntercomBrokerRetiringError &&
			(error.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT",
	);
});

test("IntercomClient.connect never retries ENOENT once the register frame was written", async () => {
	const { socketPath } = freshAgentDir("post-write-enoent");
	const { stats } = await startRegisteringBroker(socketPath);
	const realConnect = net.connect;
	let callIndex = 0;
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		callIndex += 1;
		const socket = realConnect(...args);
		if (callIndex === 1) {
			const origWrite = socket.write.bind(socket);
			let hooked = false;
			socket.write = ((...writeArgs: Parameters<typeof socket.write>) => {
				if (!hooked) {
					hooked = true;
					const res = origWrite(...writeArgs);
					queueMicrotask(() =>
						socket.emit("error", Object.assign(new Error("simulated post-write ENOENT"), { code: "ENOENT" })),
					);
					return res;
				}
				return origWrite(...writeArgs);
			}) as typeof socket.write;
		}
		return socket;
	}) as typeof net.connect);

	const client = new IntercomClient("post-write-enoent-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 2_000,
	});
	client.on("error", () => {});
	try {
		await assert.rejects(client.connect(SESSION), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
		assert.equal(callIndex, 2, "only the initial connect attempt plus one follow-up liveness check (no retry)");
		assert.ok(stats.registers <= 1, "at most one register frame reaches the broker");
	} finally {
		await client.disconnect().catch(() => {});
	}
});

test("IntercomClient.connect cancels a transient ENOENT retry immediately on disconnect without registering", async () => {
	const { socketPath } = freshAgentDir("abort-enoent");
	const { stats } = await startRegisteringBroker(socketPath);
	const realConnect = net.connect;
	const firstFailed = Promise.withResolvers<void>();
	let intercepted = 0;
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		intercepted += 1;
		if (intercepted === 1) {
			const fake = syntheticEnoentSocket(socketPath);
			fake.once("error", () => queueMicrotask(() => firstFailed.resolve()));
			return fake;
		}
		return realConnect(...args);
	}) as typeof net.connect);

	const client = new IntercomClient("abort-enoent-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 5_000,
	});
	client.on("error", () => {});
	const connecting = client.connect(SESSION);
	await firstFailed.promise;
	await client.disconnect();
	await assert.rejects(connecting, (error: unknown) => error instanceof IntercomClientDisconnectedError);
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.equal(stats.registers, 0, "cancelled retry must never register");
});

test("IntercomClient.connect stops retrying persistent ENOENT after the bounded retry cap", async () => {
	const { socketPath } = freshAgentDir("persistent-enoent");
	await startRegisteringBroker(socketPath);
	const realConnect = net.connect;
	let attempts = 0;
	let callIndex = 0;
	// Odd calls are IntercomClient.connectOnce (return synthetic ENOENT); even calls are isSocketAnswering (connect cleanly).
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		callIndex += 1;
		if (callIndex % 2 === 1) {
			attempts += 1;
			return syntheticEnoentSocket(socketPath);
		}
		return realConnect(...args);
	}) as typeof net.connect);

	const client = new IntercomClient("persistent-enoent-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 10_000,
	});
	client.on("error", () => {});
	await assert.rejects(client.connect(SESSION), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
	assert.equal(attempts, 7, "1 initial attempt + 6 bounded retries");
});

test("IntercomClient.connect never writes register after connectTimeoutMs expires during a transient ENOENT retry", async () => {
	const { socketPath } = freshAgentDir("deadline-expired-enoent");
	const { stats } = await startRegisteringBroker(socketPath);
	const realConnect = net.connect;
	let callIndex = 0;
	// First connectOnce fails with ENOENT after 30 ms while connectTimeoutMs is 25 ms; isSocketAnswering still answers.
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		callIndex += 1;
		if (callIndex === 1) {
			const fake = syntheticEnoentSocket(socketPath);
			return fake;
		}
		if (callIndex === 2) {
			// Slow down isSocketAnswering slightly past the 20 ms budget so the deadline is already exhausted before retry.
			const sock = realConnect(...args);
			const origEmit = sock.emit.bind(sock);
			sock.emit = ((event: string | symbol, ...emitArgs: unknown[]) => {
				if (event === "connect") {
					setTimeout(() => origEmit(event, ...emitArgs), 35);
					return true;
				}
				return origEmit(event, ...emitArgs);
			}) as typeof sock.emit;
			return sock;
		}
		return realConnect(...args);
	}) as typeof net.connect);

	const client = new IntercomClient("deadline-expired-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 20,
	});
	client.on("error", () => {});
	try {
		await assert.rejects(
			client.connect(SESSION),
			(error: unknown) =>
				error instanceof IntercomBrokerTimeoutError || (error as NodeJS.ErrnoException)?.code === "ENOENT",
		);
		await new Promise((resolve) => setTimeout(resolve, 60));
		assert.equal(stats.registers, 0, "must never write register after connectTimeoutMs has expired");
	} finally {
		await client.disconnect().catch(() => {});
	}
});

test("IntercomClient.connect passes only the remaining connectTimeoutMs budget to the broker after a transient ENOENT retry", async () => {
	const { socketPath } = freshAgentDir("remaining-budget-enoent");
	let observedRegisterTimeoutMs: number | undefined;
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					const msg = frame as { type?: string; connectTimeoutMs?: number };
					if (msg.type === "register" || msg.type === "register_verified") {
						observedRegisterTimeoutMs = msg.connectTimeoutMs;
						writeMessage(socket, { type: "registered", sessionId: "budget-checked" });
					}
				},
				() => socket.destroy(),
			),
		);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	servers.push(server);

	const realConnect = net.connect;
	let callIndex = 0;
	// First connectOnce fails with ENOENT, second connect (isSocketAnswering) takes 60 ms, then retry connects.
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		callIndex += 1;
		if (callIndex === 1) return syntheticEnoentSocket(socketPath);
		if (callIndex === 2) {
			const sock = realConnect(...args);
			const origEmit = sock.emit.bind(sock);
			sock.emit = ((event: string | symbol, ...emitArgs: unknown[]) => {
				if (event === "connect") {
					setTimeout(() => origEmit(event, ...emitArgs), 60);
					return true;
				}
				return origEmit(event, ...emitArgs);
			}) as typeof sock.emit;
			return sock;
		}
		return realConnect(...args);
	}) as typeof net.connect);

	const client = new IntercomClient("remaining-budget-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 2_000,
	});
	client.on("error", () => {});
	try {
		await client.connect(SESSION);
		assert.equal(client.sessionId, "budget-checked");
		assert.ok(
			observedRegisterTimeoutMs !== undefined && observedRegisterTimeoutMs <= 1_960,
			`expected remaining budget (< 1960 ms) after retry delay, got ${observedRegisterTimeoutMs}`,
		);
	} finally {
		await client.disconnect().catch(() => {});
	}
});

test("IntercomClient.connect refuses to write register if connectTimeoutMs expires right before the retry connects", async () => {
	const { socketPath } = freshAgentDir("onconnect-expired-enoent");
	const { stats } = await startRegisteringBroker(socketPath);
	const realConnect = net.connect;
	let callIndex = 0;
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		callIndex += 1;
		if (callIndex === 1) return syntheticEnoentSocket(socketPath);
		if (callIndex === 3) {
			// Delay the retry socket's connect event past the remaining connectTimeoutMs budget.
			const sock = realConnect(...args);
			const origEmit = sock.emit.bind(sock);
			sock.emit = ((event: string | symbol, ...emitArgs: unknown[]) => {
				if (event === "connect") {
					setTimeout(() => origEmit(event, ...emitArgs), 120);
					return true;
				}
				return origEmit(event, ...emitArgs);
			}) as typeof sock.emit;
			return sock;
		}
		return realConnect(...args);
	}) as typeof net.connect);

	const client = new IntercomClient("onconnect-expired-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 60,
	});
	client.on("error", () => {});
	try {
		await assert.rejects(client.connect(SESSION), (error: unknown) => error instanceof IntercomBrokerTimeoutError);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(stats.registers, 0, "must never write register once connectTimeoutMs expired before connect");
	} finally {
		await client.disconnect().catch(() => {});
	}
});

test("isBrokerHealthAnswering destroys its client socket immediately after a valid reply even if the peer keeps its side open", async () => {
	const { socketPath } = freshAgentDir("health-destroy-on-reply");
	const accepted: net.Socket[] = [];
	const server = net.createServer({ allowHalfOpen: true }, (socket) => {
		accepted.push(socket);
		socket.on("error", () => {});
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					const msg = frame as { type?: string; requestId?: string };
					if (msg.type === "health" && typeof msg.requestId === "string") {
						// Intentionally keep the server side open (never call socket.end()).
						writeMessage(socket, { type: "health", requestId: msg.requestId, instanceId: "half-open-peer" });
					}
				},
				() => socket.destroy(),
			),
		);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve());
	});
	servers.push(server);

	let probeSocket: net.Socket | undefined;
	const realConnect = net.connect;
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		probeSocket = realConnect(...args);
		return probeSocket;
	}) as typeof net.connect);

	try {
		const ok = await isBrokerHealthAnswering(socketPath, 1_000);
		assert.equal(ok, true);
		assert.equal(
			probeSocket?.destroyed,
			true,
			"client probe socket must be destroyed immediately after valid health reply",
		);
	} finally {
		for (const sock of accepted) sock.destroy();
	}
});

test("concurrent health probe right after server.listen followed by IntercomClient.connect never hits ENOENT", async () => {
	const rounds = process.platform === "win32" ? 30 : 12;
	for (let round = 0; round < rounds; round++) {
		const { socketPath } = freshAgentDir(`listen-race-${round}`);
		const server = net.createServer((socket) => {
			socket.on("error", () => {});
			socket.on(
				"data",
				createMessageReader(
					(frame) => {
						const msg = frame as { type?: string; requestId?: string };
						if (msg.type === "health" && typeof msg.requestId === "string") {
							writeMessage(socket, { type: "health", requestId: msg.requestId, instanceId: `round-${round}` });
							return;
						}
						if (msg.type === "register" || msg.type === "register_verified") {
							writeMessage(socket, { type: "registered", sessionId: `round-session-${round}` });
						}
					},
					() => socket.destroy(),
				),
			);
		});
		servers.push(server);

		// Start polling right before and across listen(), matching spawn.ts / TwoBrokerHarness startup.
		let stopped = false;
		const ready = (async () => {
			while (!stopped) {
				if (await isBrokerHealthAnswering(socketPath, 1_000)) return;
				await new Promise((resolve) => setTimeout(resolve, 2));
			}
		})();
		server.listen(socketPath);
		try {
			await ready;
			const client = new IntercomClient(`round-${round}`, {
				brokerSocketPath: socketPath,
				connectTimeoutMs: 5_000,
			});
			client.on("error", () => {});
			try {
				await client.connect(SESSION);
				assert.equal(client.sessionId, `round-session-${round}`);
			} finally {
				await client.disconnect().catch(() => {});
			}
		} finally {
			stopped = true;
			await new Promise<void>((resolve) => server.close(() => resolve()));
			const idx = servers.indexOf(server);
			if (idx !== -1) servers.splice(idx, 1);
		}
	}
});

const WORKER_BROKER_SOURCE = `
const builtin = typeof require === "function" ? require : (id) => process.getBuiltinModule(id);
const { parentPort, workerData } = builtin("node:worker_threads");
const net = builtin("node:net");
const server = net.createServer((socket) => {
  socket.on("error", () => {});
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) break;
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
      buf = buf.subarray(4 + len);
      const send = (obj) => {
        const p = Buffer.from(JSON.stringify(obj), "utf8");
        const h = Buffer.alloc(4);
        h.writeUInt32BE(p.length, 0);
        socket.write(Buffer.concat([h, p]));
      };
      if (msg.type === "health" && typeof msg.requestId === "string") {
        send({ type: "health", requestId: msg.requestId, instanceId: workerData.instanceId });
      } else if (msg.type === "register" || msg.type === "register_verified") {
        send({ type: "registered", sessionId: workerData.sessionId });
      }
    }
  });
});
parentPort.on("message", (cmd) => {
  if (cmd === "close") server.close(() => process.exit(0));
});
setTimeout(() => {
  server.listen(workerData.socketPath, () => parentPort.postMessage("listening"));
}, workerData.delayMs);
`;

test("cross-thread startup health probe followed by IntercomClient.connect preserves startup reliability", async () => {
	const rounds = process.platform === "win32" ? 20 : 6;
	for (let round = 0; round < rounds; round++) {
		const { socketPath } = freshAgentDir(`worker-race-${round}`);
		const worker = new Worker(WORKER_BROKER_SOURCE, {
			eval: true,
			execArgv: [],
			workerData: {
				socketPath,
				instanceId: `worker-inst-${round}`,
				sessionId: `worker-session-${round}`,
				delayMs: 5,
			},
		});
		let stopped = false;
		try {
			const ready = (async () => {
				while (!stopped) {
					if (await isBrokerHealthAnswering(socketPath, 1_000)) return;
					await new Promise((resolve) => setTimeout(resolve, 2));
				}
			})();
			await ready;
			const client = new IntercomClient(`worker-round-${round}`, {
				brokerSocketPath: socketPath,
				connectTimeoutMs: 5_000,
			});
			client.on("error", () => {});
			try {
				await client.connect(SESSION);
				assert.equal(client.sessionId, `worker-session-${round}`);
			} finally {
				await client.disconnect().catch(() => {});
			}
		} finally {
			stopped = true;
			worker.postMessage("close");
			await worker.terminate();
		}
	}
});

test.skipIf(process.platform !== "win32")(
	"on Windows, IntercomClient.connect recovers even when a cross-thread bare connect-and-destroy probe races server.listen()",
	async () => {
		for (let round = 0; round < 20; round++) {
			const { socketPath } = freshAgentDir(`win-bare-race-${round}`);
			const worker = new Worker(WORKER_BROKER_SOURCE, {
				eval: true,
				execArgv: [],
				workerData: {
					socketPath,
					instanceId: `win-bare-inst-${round}`,
					sessionId: `win-bare-${round}`,
					delayMs: 5,
				},
			});
			let stopped = false;
			try {
				// Hostile bare connect-and-destroy probe racing the worker thread's bind -> uv__pipe_listen.
				const bareReady = new Promise<void>((resolveReady) => {
					const poll = () => {
						if (stopped) return resolveReady();
						const probe = net.createConnection(socketPath);
						probe.once("connect", () => {
							probe.destroy();
							resolveReady();
						});
						probe.once("error", () => {
							if (!stopped) setTimeout(poll, 1);
						});
					};
					poll();
				});
				await bareReady;
				const client = new IntercomClient(`win-bare-${round}`, {
					brokerSocketPath: socketPath,
					connectTimeoutMs: 5_000,
				});
				client.on("error", () => {});
				try {
					await client.connect(SESSION);
					assert.equal(client.sessionId, `win-bare-${round}`);
				} finally {
					await client.disconnect().catch(() => {});
				}
			} finally {
				stopped = true;
				worker.postMessage("close");
				await worker.terminate();
			}
		}
	},
);
