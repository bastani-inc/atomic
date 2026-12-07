import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test, vi } from "vitest";
import { createMessageReader, writeMessage } from "../../packages/intercom/broker/framing.js";
import {
	getBrokerPidPath,
	getBrokerSocketPath,
	getBrokerSocketReplacementLockPath,
} from "../../packages/intercom/broker/paths.js";
import { getJitiCliPath } from "../../packages/intercom/broker/spawn.js";
import { IntercomBrokerFixture } from "../helpers/intercom-broker-fixture.js";

/**
 * A broker run from source loads the code of its durable wake queue's store through the TypeScript loader. On a busy
 * Windows machine reading that one file has taken 3 s, with the broker's event loop blocked meanwhile, so a
 * registration that loaded it waited past its bounds. Run from source, the broker loads it before it answers, and
 * before it takes the socket lock or writes its pid file: a broker stopped during that load leaves the next one the
 * record of the broker before it, not of one that never listened.
 */

/** A broker start from source and one registration: far above a healthy run (1-3 s). */
const BROKER_WAIT_MS = 60_000;
const SCENARIO_TIMEOUT_MS = 120_000;
/** How long reading the store's code is made to take, as a cold, busy machine made it. */
const READ_DELAY_MS = 6_000;

const repoRoot = resolve(import.meta.dirname, "../..");
const extensionDir = join(repoRoot, "packages/intercom");
const roots: string[] = [];
const fixtures: IntercomBrokerFixture[] = [];

afterEach(async () => {
	for (const fixture of fixtures.splice(0).reverse()) await fixture.cleanup();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A module loaded before the broker that makes every read of the store's source take `READ_DELAY_MS`, and logs it. */
function slowStoreRead(root: string, log: string): string {
	const hooks = join(root, "slow-store-read.mjs");
	writeFileSync(
		hooks,
		`import fs from "node:fs";
const read = fs.readFileSync;
fs.readFileSync = function (path, ...rest) {
	if (String(path).endsWith("sql-ended-child-queue-store.ts")) {
		fs.appendFileSync(${JSON.stringify(log)}, "reading\\n");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${READ_DELAY_MS});
		fs.appendFileSync(${JSON.stringify(log)}, "read\\n");
	}
	return read.call(this, path, ...rest);
};
`,
	);
	return pathToFileURL(hooks).href;
}

function connected(socketPath: string): Promise<net.Socket> {
	return new Promise((resolveConnected, reject) => {
		const socket = net.connect(socketPath);
		socket.once("connect", () => resolveConnected(socket));
		socket.once("error", reject);
	});
}

type Frame = { readonly type?: unknown } & Record<string, unknown>;

function frames(socket: net.Socket): Frame[] {
	const received: Frame[] = [];
	socket.on(
		"data",
		createMessageReader(
			(message) => {
				if (typeof message === "object" && message !== null && !Array.isArray(message))
					received.push(message as Frame);
			},
			() => socket.destroy(),
		),
	);
	return received;
}

/**
 * A broker started from source with `storage` as ATOMIC_STORAGE, its reads of the store's code slowed: started once it
 * answers, after its read of that code was checked to come before its socket lock and pid file.
 */
async function startedSlowly(storage?: string): Promise<{ root: string; log: string; socket: net.Socket }> {
	// Short root: a Unix socket path must fit in about 104 bytes.
	const root = mkdtempSync(join(tmpdir(), "icsc-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const log = join(root, "store-reads.log");
	writeFileSync(log, "");
	const fixture = new IntercomBrokerFixture(agentDir);
	fixtures.push(fixture);
	const broker: ChildProcess = spawn(
		process.execPath,
		["--import", slowStoreRead(root, log), getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")],
		{
			env: {
				...process.env,
				ATOMIC_CODING_AGENT_DIR: agentDir,
				PI_CODING_AGENT_DIR: undefined,
				ATOMIC_STORAGE: storage,
			},
			stdio: "ignore",
		},
	);
	fixture.trackBroker(broker);
	// While it reads the store's code, it holds nothing a broker starting next would take as this one's.
	await vi.waitFor(() => assert.equal(readFileSync(log, "utf8"), "reading\n"), {
		timeout: BROKER_WAIT_MS,
		interval: 5,
	});
	assert.equal(existsSync(getBrokerPidPath(agentDir)), false, "no pid file is written before the read");
	assert.equal(
		existsSync(getBrokerSocketReplacementLockPath(agentDir)),
		false,
		"the socket lock is not taken before the read",
	);
	const socketPath = getBrokerSocketPath(process.platform, agentDir);
	const socket = await vi.waitFor(
		async () => {
			fixture.assertRunning();
			return connected(socketPath);
		},
		{ timeout: BROKER_WAIT_MS, interval: 20 },
	);
	fixture.onCleanup(() => {
		socket.destroy();
	});
	assert.equal(readFileSync(log, "utf8"), "reading\nread\n", "the broker read the store's code before it answered");
	return { root, log, socket };
}

test(
	"a broker run from source has read its wake queue's code before it answers, so its first registration doesn't wait for that read",
	async () => {
		const { root, log, socket } = await startedSlowly();
		const received = frames(socket);
		const now = Date.now();
		const registering = performance.now();
		writeMessage(socket, {
			type: "register",
			session: {
				name: "first",
				cwd: root,
				model: "test/model",
				pid: process.pid,
				startedAt: now,
				lastActivity: now,
			},
		});
		await vi.waitFor(() => assert.ok(received.some((frame) => frame.type === "registered")), {
			timeout: BROKER_WAIT_MS,
			interval: 5,
		});
		const registeredMs = performance.now() - registering;
		assert.ok(
			registeredMs < READ_DELAY_MS,
			`registered ${Math.round(registeredMs)} ms after it was sent: it waited for the store's code to be read`,
		);
		assert.equal(readFileSync(log, "utf8"), "reading\nread\n", "the store's code was read once");
	},
	SCENARIO_TIMEOUT_MS,
);

test(
	"a broker run from source with shared storage has read the shared stores' code before it answers",
	async () => {
		await startedSlowly(JSON.stringify({ path: "shared.sqlite", prefix: "shared_" }));
	},
	SCENARIO_TIMEOUT_MS,
);
