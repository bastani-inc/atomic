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

test("isSocketAnswering answers for bare listeners without wedging server.close() and fails fast when absent", async () => {
	const { socketPath: barePath } = freshAgentDir("compat-bare");
	const bare = net.createServer((socket) => {
		socket.on("error", () => {});
	});
	await new Promise<void>((resolve, reject) => {
		bare.once("error", reject);
		bare.listen(barePath, () => resolve());
	});
	servers.push(bare);
	assert.equal(await isSocketAnswering(barePath, 1_000), true);

	const { socketPath: missingPath } = freshAgentDir("compat-missing");
	assert.equal(await isSocketAnswering(missingPath, 1_000), false);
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
	let clientConnects = 0;
	vi.spyOn(net, "connect").mockImplementation(((...args: Parameters<typeof net.connect>) => {
		const socket = realConnect(...args);
		const origWrite = socket.write.bind(socket);
		let hooked = false;
		socket.write = ((...writeArgs: Parameters<typeof socket.write>) => {
			if (!hooked) {
				hooked = true;
				clientConnects += 1;
				const res = origWrite(...writeArgs);
				queueMicrotask(() =>
					socket.emit("error", Object.assign(new Error("simulated post-write ENOENT"), { code: "ENOENT" })),
				);
				return res;
			}
			return origWrite(...writeArgs);
		}) as typeof socket.write;
		return socket;
	}) as typeof net.connect);

	const client = new IntercomClient("post-write-enoent-session", {
		brokerSocketPath: socketPath,
		connectTimeoutMs: 2_000,
	});
	client.on("error", () => {});
	try {
		await assert.rejects(client.connect(SESSION), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
		assert.equal(clientConnects, 1, "must not retry after register has already been written");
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
