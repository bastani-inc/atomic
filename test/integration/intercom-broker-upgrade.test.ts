import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, test, vi } from "vitest";
import { stopDetachedBroker } from "../helpers/detached-broker.js";
import { recordProcess, stillRuns } from "../helpers/recorded-process.js";
import { type SpawnedProcess, spawnProcess } from "../helpers/runtime.js";
import { temporaryAgentDir, useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";
import {
	agentDirRoot,
	type BrokerQuery,
	cleanups,
	control,
	type FakeLegacyBrokerOptions,
	SUB_MILLISECOND_S,
	UPGRADE_TEST_TIMEOUT_MS,
	WAIT,
} from "./intercom-broker-upgrade-fixtures.js";

/**
 * #4538: an Atomic 0.9.71 broker and session are running when a session of this version starts. The new session
 * replaces the broker with its own through the hand-over sessions already perform when a broker retires, the 0.9.71
 * session re-registers with the successor, and messages keep flowing between the two versions.
 *
 * The 0.9.71 broker is a real process, started by the 0.9.71 session's own spawner (test/fixtures/intercom-0.9.71). The
 * 0.9.71 session is its client plus the reconnect its runtime performs; the new session is this version's extension.
 */

useTemporaryAgentDir();

afterAll(() => {
	if (process.platform === "darwin" && agentDirRoot !== undefined)
		rmSync(agentDirRoot, { recursive: true, force: true });
});

let agentDir: string;
beforeEach(() => {
	agentDir = temporaryAgentDir(agentDirRoot);
	mkdirSync(join(agentDir, "intercom"), { recursive: true });
	writeFileSync(join(agentDir, "intercom", "config.json"), JSON.stringify({ brokerCommand: "bun", brokerArgs: [] }));
	vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("ATOMIC_INTERCOM_GROUP", "");
	vi.stubEnv("PI_INTERCOM_GROUP", "");
	vi.stubEnv("ATOMIC_STORAGE", "");
	vi.stubEnv("ATOMIC_PROFILE", "");
	vi.resetModules();
});

afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		await stopDetachedBroker(agentDir);
		vi.unstubAllEnvs();
	}
}, UPGRADE_TEST_TIMEOUT_MS);

async function runningBroker(): Promise<Extract<BrokerQuery, { state: "running" }>["report"]> {
	const { queryIntercomBroker } = await control();
	let report: Extract<BrokerQuery, { state: "running" }>["report"] | undefined;
	await vi.waitFor(async () => {
		const query = await queryIntercomBroker(agentDir);
		assert.equal(query.state, "running");
		if (query.state === "running") report = query.report;
	}, WAIT);
	assert.ok(report);
	return report;
}

/** A stop bound no wait that sees the later process given the broker's pid comes near. */
const LATER_PROCESS_STOP_BOUND_MS = 20_000;
/** How long before a process's start broker.pid is dated when a test stands in for a broker that wrote it and exited. */
const WRITTEN_BEFORE_ITS_PID_WAS_GIVEN_AGAIN_MS = 60_000;
/**
 * broker.pid naming `pid`, as the broker that held it wrote it a minute before the pid was given to the process that
 * holds it now, on a volume that keeps write times to 100 ns.
 */
function datedBeforeItsPidWasGivenAgain(pid: number): void {
	const pidPath = join(agentDir, "intercom", "broker.pid");
	writeFileSync(pidPath, String(pid));
	const written =
		Math.floor(statSync(pidPath).mtimeMs / 1_000) -
		WRITTEN_BEFORE_ITS_PID_WAS_GIVEN_AGAIN_MS / 1_000 +
		SUB_MILLISECOND_S;
	utimesSync(pidPath, written, written);
}

/** A broker of protocol 1 at the agent directory's socket: its pid is a real process that ends when it shuts down. */
async function startFakeLegacyBroker(options: FakeLegacyBrokerOptions = {}): Promise<{
	shutdownRequests: () => number;
	statusRequests: () => number;
	exitedAt: () => number | undefined;
	heldStatusReceived: Promise<void>;
	pid: number;
}> {
	const { getBrokerSocketPath } = await import("../../packages/intercom/broker/paths.js");
	const { createMessageReader, writeMessage } = await import("../../packages/intercom/broker/framing.js");
	const holder: SpawnedProcess = spawnProcess([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	let shutdowns = 0;
	let statuses = 0;
	let exitedAt: number | undefined;
	const heldStatus = Promise.withResolvers<void>();
	const sockets = new Set<net.Socket>();
	const server = net.createServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => {});
		socket.on("close", () => sockets.delete(socket));
		socket.on(
			"data",
			createMessageReader(
				(frame) => {
					if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return;
					if (frame.type === "broker_status") {
						statuses += 1;
						if (options.holdStatusRequest === statuses) {
							heldStatus.resolve();
							return;
						}
						if (options.status === "dropped") {
							socket.destroy();
							return;
						}
						writeMessage(socket, {
							type: "broker_status",
							requestId: frame.requestId,
							report:
								options.status === "malformed"
									? { pid: "unknown" }
									: {
											pid: holder.pid ?? 0,
											sessions: options.sessions ?? 1,
											...(options.storage === undefined ? {} : { storage: options.storage }),
											multiNode: { status: "off" },
										},
						});
					}
					if (frame.type === "shutdown") {
						shutdowns += 1;
						if (options.shutdown === "dropped") {
							socket.destroy();
							return;
						}
						writeMessage(socket, { type: "shutdown_ack", requestId: frame.requestId });
						if (options.shutdown === "ignored") return;
						setTimeout(() => {
							for (const open of sockets) open.destroy();
							server.close();
							holder.kill("SIGKILL");
							void holder.exited.then(() => {
								exitedAt = performance.now();
							});
						}, options.exitDelayMs ?? 0);
					}
				},
				() => {},
			),
		);
	});
	await new Promise<void>((listening) => server.listen(getBrokerSocketPath(process.platform, agentDir), listening));
	cleanups.push(async () => {
		for (const open of sockets) open.destroy();
		if (server.listening) await new Promise<void>((closed) => server.close(() => closed()));
		if (holder.exitCode === null) holder.kill("SIGKILL");
		await holder.exited;
	});
	return {
		shutdownRequests: () => shutdowns,
		statusRequests: () => statuses,
		exitedAt: () => exitedAt,
		heldStatusReceived: heldStatus.promise,
		pid: holder.pid ?? 0,
	};
}

describe("replacing an older broker (#4538)", () => {
	// On Windows only broker.pid's write time proves that the process a pid names is the broker that wrote it.
	test.skipIf(process.platform !== "win32")(
		"an older broker found without broker.pid is handed the spawn lock by its pid alone, as before",
		async () => {
			const legacy = await startFakeLegacyBroker({ shutdown: "ignored" });
			const { BROKER_PROTOCOL } = await import("../../packages/intercom/broker/protocol-version.js");
			const { upgradeBroker } = await import("../../packages/intercom/broker/spawn.js");
			const error = await upgradeBroker("bun", [], 30_000, undefined, BROKER_PROTOCOL, 2_000).catch(
				(caught: unknown) => caught,
			);
			const { isIntercomBrokerUpgradeError } = await import("@bastani/atomic");
			assert.ok(isIntercomBrokerUpgradeError(error), String(error));
			assert.equal(error.phase, "stop");
			const lockPath = join(agentDir, "intercom", "broker.spawn.lock");
			assert.equal(readFileSync(lockPath, "utf8").trim().split("\n")[2], String(legacy.pid));
			rmSync(lockPath, { force: true });
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);

	// Windows gives the pid of an exited process to another within seconds. A broker that acknowledged its shutdown and
	// whose pid broker.pid shows was given to a later process has exited: the replacement goes on at once to start its
	// successor, rather than waiting for that later process until the stop bound and handing it the spawn lock.
	test.skipIf(process.platform !== "win32")(
		"a session replacing an older broker does not wait for a later process given the broker's pid",
		async () => {
			const legacy = await startFakeLegacyBroker({ shutdown: "ignored" });
			const later = await recordProcess(legacy.pid);
			datedBeforeItsPidWasGivenAgain(legacy.pid);
			const { BROKER_PROTOCOL } = await import("../../packages/intercom/broker/protocol-version.js");
			const { upgradeBroker } = await import("../../packages/intercom/broker/spawn.js");
			const startedAt = performance.now();
			const error = await upgradeBroker(
				"atomic-test-missing-broker-runtime-4538",
				[],
				5_000,
				undefined,
				BROKER_PROTOCOL,
				LATER_PROCESS_STOP_BOUND_MS,
			).catch((caught: unknown) => caught);
			const { isIntercomBrokerUpgradeError } = await import("@bastani/atomic");
			// It went on to start this version's broker: Windows starts it through its own launcher, so it may run.
			if (error !== "upgraded") {
				assert.ok(isIntercomBrokerUpgradeError(error), String(error));
				assert.equal(error.phase, "start", "the replacement waited for the later process until the stop bound");
			}
			assert.ok(performance.now() - startedAt < LATER_PROCESS_STOP_BOUND_MS);
			assert.equal(await stillRuns(later), true, "the later process given the broker's pid was ended");
			assert.equal(existsSync(join(agentDir, "intercom", "broker.spawn.lock")), false);
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);

	test(
		"the spawn lock stays held, and fresh, while an older broker takes longer than a lock's age bound allows to exit",
		async () => {
			const legacy = await startFakeLegacyBroker({ exitDelayMs: 12_000 });
			const { isSpawnLockStale, upgradeBroker } = await import("../../packages/intercom/broker/spawn.js");
			const lockPath = join(agentDir, "intercom", "broker.spawn.lock");
			const writtenAt = new Set<string>();
			let staleSeen = false;
			let foreignOwner = false;
			const sampler = setInterval(() => {
				if (!existsSync(lockPath)) return;
				const [owner, time] = readFileSync(lockPath, "utf8").split("\n");
				if (time === undefined || time === "") return;
				writtenAt.add(time);
				if (Number.parseInt(owner ?? "", 10) !== process.pid) foreignOwner = true;
				if (legacy.exitedAt() === undefined && isSpawnLockStale(lockPath)) staleSeen = true;
			}, 250);
			try {
				assert.equal(await upgradeBroker("bun", [], 30_000), "upgraded");
			} finally {
				clearInterval(sampler);
			}
			assert.ok(legacy.exitedAt() !== undefined);
			assert.ok(
				writtenAt.size >= 2 && writtenAt.size <= 3,
				`the lock was written again about every 10 s while the older broker exited, not on every poll: ${[...writtenAt].join(", ")}`,
			);
			assert.deepEqual([staleSeen, foreignOwner], [false, false]);
			assert.deepEqual((await runningBroker()).protocol, { min: 1, max: 4 });
			assert.equal(existsSync(lockPath), false);
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);

	test(
		"a session that cannot take the spawn lock within the bound does nothing",
		async () => {
			const legacy = await startFakeLegacyBroker();
			const lockPath = join(agentDir, "intercom", "broker.spawn.lock");
			writeFileSync(lockPath, `${process.pid}\n${Date.now()}\n`, { flag: "wx" });
			try {
				const { upgradeBroker } = await import("../../packages/intercom/broker/spawn.js");
				const { BROKER_PROTOCOL } = await import("../../packages/intercom/broker/protocol-version.js");
				const stopBoundMs = 3_000;
				const startedAt = Date.now();
				assert.equal(await upgradeBroker("bun", [], 1, undefined, BROKER_PROTOCOL, stopBoundMs), "busy");
				assert.ok(Date.now() - startedAt >= stopBoundMs, "it waited the stop bound for the lock");
				assert.deepEqual([legacy.statusRequests(), legacy.shutdownRequests()], [0, 0]);
				assert.equal(existsSync(lockPath), true, "another process's lock is left as it is");
			} finally {
				rmSync(lockPath, { force: true });
			}
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);
});

describe("atomic intercom upgrade against a 0.9.71 broker (#4538)", () => {
	test.skipIf(process.platform !== "win32")(
		"stops waiting for an older broker once broker.pid shows its pid was given to a later process",
		async () => {
			const { upgradeIntercomBroker } = await control();
			const legacy = await startFakeLegacyBroker({ sessions: 0, shutdown: "ignored" });
			const later = await recordProcess(legacy.pid);
			datedBeforeItsPidWasGivenAgain(legacy.pid);
			const startedAt = performance.now();
			const outcome = await upgradeIntercomBroker(agentDir, { stopTimeoutMs: LATER_PROCESS_STOP_BOUND_MS });
			assert.deepEqual(outcome, { status: "stopped", previous: { pid: legacy.pid, protocol: { min: 1, max: 1 } } });
			assert.ok(performance.now() - startedAt < LATER_PROCESS_STOP_BOUND_MS);
			assert.equal(await stillRuns(later), true, "the later process given the broker's pid was ended");
		},
		UPGRADE_TEST_TIMEOUT_MS,
	);
});
