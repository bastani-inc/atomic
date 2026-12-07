import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, it, vi } from "vitest";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import { createMessageReader, writeMessage } from "../../packages/intercom/broker/framing.js";
import { getBrokerSocketPath } from "../../packages/intercom/broker/paths.js";
import { getJitiCliPath } from "../../packages/intercom/broker/spawn.js";
import { BROKER_READY_TIMEOUT_MS } from "../../packages/intercom/broker/startup-timeout.js";
import type { Message } from "../../packages/intercom/types.js";

const repoRoot = resolve(import.meta.dirname, "../..");
const extensionDir = join(repoRoot, "packages/intercom");
const BROKER_START_BUDGET_MS = BROKER_READY_TIMEOUT_MS + 30_000;

const agentDir = mkdtempSync(join(tmpdir(), "atomic-ic-barrier-"));
mkdirSync(join(agentDir, "intercom"), { recursive: true, mode: 0o700 });
const realSocketPath = getBrokerSocketPath(process.platform, agentDir);
let brokerProc: ChildProcess | undefined;

const cleanups: Array<() => Promise<void> | void> = [];

async function waitForBroker(): Promise<void> {
	const deadline = Date.now() + BROKER_READY_TIMEOUT_MS;
	while (Date.now() < deadline) {
		const connected = await new Promise<boolean>((resolveConnected) => {
			const probe = net.createConnection(realSocketPath);
			probe.once("connect", () => {
				probe.destroy();
				resolveConnected(true);
			});
			probe.once("error", () => resolveConnected(false));
		});
		if (connected) return;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("Broker socket did not become ready");
}

beforeAll(async () => {
	brokerProc = spawn(process.execPath, [getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")], {
		env: { ...process.env, ATOMIC_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: undefined },
		stdio: "ignore",
	});
	await waitForBroker();
}, BROKER_START_BUDGET_MS);

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

afterAll(async () => {
	const running = brokerProc;
	if (running !== undefined && running.exitCode === null) {
		await new Promise<void>((resolveExit) => {
			running.once("exit", () => resolveExit());
			running.kill("SIGTERM");
		});
	}
	rmSync(agentDir, { recursive: true, force: true });
});

function makeSession(name: string, group = "default") {
	return {
		name,
		cwd: process.cwd(),
		model: "test-model",
		pid: process.pid,
		startedAt: Date.now(),
		lastActivity: Date.now(),
		status: "idle",
		groups: [group],
		group,
	};
}

describe("Intercom startup barrier and startupDeliveries optimization", () => {
	it("sets startupDeliveries=false on a local broker with no held messages and skips list/barrier round trips", async () => {
		// Warm the freshly spawned broker so its durable ended-queue restore finishes initializing ("ready"),
		// matching steady-state subagent starts where the parent session has already registered.
		const parent = new IntercomClient("parent-warmup", {
			brokerSocketPath: realSocketPath,
			acknowledgesReceipt: true,
		});
		await parent.connect(makeSession("parent-warmup"));
		cleanups.push(() => parent.disconnect());

		// Wait briefly for the empty ended-queue store restore to reach "ready".
		let child: IntercomClient | undefined;
		for (let attempt = 0; attempt < 25; attempt++) {
			const candidate = new IntercomClient(`child-fresh-${attempt}`, {
				brokerSocketPath: realSocketPath,
				acknowledgesReceipt: true,
			});
			const listSpy = vi.spyOn(candidate, "listSessions");
			await candidate.connect(makeSession(`subagent-fresh-${attempt}`));
			if (!candidate.hasStartupDeliveries) {
				child = candidate;
				cleanups.push(() => candidate.disconnect());
				await candidate.syncStartupBarrier();
				assert.equal(listSpy.mock.calls.length, 0);
				break;
			}
			await candidate.disconnect();
			await new Promise((r) => setTimeout(r, 20));
		}
		assert.ok(child !== undefined, "expected steady-state local broker to report startupDeliveries=false");
	});

	it("sets startupDeliveries=true when a held message awaits a restoring child, uses barrier instead of list, and delivers before barrier resolves", async () => {
		const owner = new IntercomClient("owner-1", {
			brokerSocketPath: realSocketPath,
			acknowledgesReceipt: true,
		});
		await owner.connect(makeSession("supervisor-1"), undefined, "owner-secret-token");
		cleanups.push(() => owner.disconnect());

		const auth = await owner.authorizeSupervisorChild("subagent-resumed-1");
		await owner.reserveRestoringRecipient(auth.capability, {
			group: "default",
		});

		const heldText = "held-before-first-turn";
		const sendPromise = owner.send("subagent-resumed-1", { text: heldText });
		// Synchronize on the same FIFO socket so the broker has definitely received and held the send before child registration.
		await owner.listGroups();

		const child = new IntercomClient("child-resumed", {
			brokerSocketPath: realSocketPath,
			acknowledgesReceipt: true,
		});
		const received: Message[] = [];
		child.on("message", (_from, msg: Message) => {
			received.push(msg);
			if (child.isConnected()) child.acknowledgeReceived(msg.id);
		});
		const listSpy = vi.spyOn(child, "listSessions");
		await child.connect(makeSession("subagent-resumed-1"), {
			supervisorSessionId: auth.supervisorSessionId,
			capability: auth.capability,
		});
		cleanups.push(() => child.disconnect());

		assert.equal(child.hasStartupDeliveries, true);
		await child.syncStartupBarrier();
		assert.equal(listSpy.mock.calls.length, 0, "new broker must use lightweight barrier frame, not listSessions");
		assert.ok(
			received.some((m) => m.content.text === heldText),
			"held startup delivery must arrive before syncStartupBarrier resolves",
		);
		const sendResult = await sendPromise;
		assert.equal(sendResult.delivered, true);
	});

	it("falls back to listSessions on a legacy broker that omits startupBarrier", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-ic-legacy-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		mkdirSync(join(dir, "intercom"), { recursive: true, mode: 0o700 });
		const socketPath = getBrokerSocketPath(process.platform, dir);
		const seenTypes: string[] = [];

		const server = net.createServer((socket) => {
			const reader = createMessageReader(
				(raw) => {
					const msg = raw as { type: string; requestId?: string };
					seenTypes.push(msg.type);
					if (msg.type === "register" || msg.type === "register_verified") {
						writeMessage(socket, {
							type: "registered",
							sessionId: "legacy-child-id",
						});
					} else if (msg.type === "list" && typeof msg.requestId === "string") {
						writeMessage(socket, {
							type: "sessions",
							requestId: msg.requestId,
							sessions: [],
						});
					}
				},
				() => socket.destroy(),
			);
			socket.on("data", reader);
		});
		await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
		cleanups.push(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));

		const client = new IntercomClient("legacy-child", { brokerSocketPath: socketPath });
		const listSpy = vi.spyOn(client, "listSessions");
		await client.connect(makeSession("legacy-child"));
		cleanups.push(() => client.disconnect());

		assert.equal(client.hasStartupDeliveries, true);
		await client.syncStartupBarrier();
		assert.equal(listSpy.mock.calls.length, 1);
		assert.ok(seenTypes.includes("list"));
		assert.ok(!seenTypes.includes("barrier"));
	});

	it("uses lightweight barrier (never list) when broker advertises startupBarrier=true and startupDeliveries=true", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-ic-multinode-sim-"));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		mkdirSync(join(dir, "intercom"), { recursive: true, mode: 0o700 });
		const socketPath = getBrokerSocketPath(process.platform, dir);
		const seenTypes: string[] = [];

		const server = net.createServer((socket) => {
			const reader = createMessageReader(
				(raw) => {
					const msg = raw as { type: string; requestId?: string };
					seenTypes.push(msg.type);
					if (msg.type === "register" || msg.type === "register_verified") {
						writeMessage(socket, {
							type: "registered",
							sessionId: "mn-child-id",
							startupBarrier: true,
							startupDeliveries: true,
						});
					} else if (msg.type === "barrier" && typeof msg.requestId === "string") {
						writeMessage(socket, {
							type: "barrier_ack",
							requestId: msg.requestId,
						});
					}
				},
				() => socket.destroy(),
			);
			socket.on("data", reader);
		});
		await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
		cleanups.push(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));

		const client = new IntercomClient("mn-child", { brokerSocketPath: socketPath });
		const listSpy = vi.spyOn(client, "listSessions");
		await client.connect(makeSession("mn-child"));
		cleanups.push(() => client.disconnect());

		assert.equal(client.hasStartupDeliveries, true);
		await client.syncStartupBarrier();
		assert.equal(listSpy.mock.calls.length, 0);
		assert.ok(seenTypes.includes("barrier"));
		assert.ok(!seenTypes.includes("list"));
	});
});
