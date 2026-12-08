import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test, vi } from "vitest";
import {
	BROKER_HELD_INPUT_MAX_BYTES_ENV,
	BROKER_STORE_OPEN_DELAY_ENV,
	BROKER_STORE_PREPARATION_WAIT_ENV,
} from "../../packages/intercom/broker/crash-points.js";
import { ENDED_QUEUE_OPEN_WAIT_ENV } from "../../packages/intercom/broker/durable-ended-queue.js";
import { createMessageReader, writeMessage } from "../../packages/intercom/broker/framing.js";
import {
	getBrokerAwayAsksPath,
	getBrokerDeliveredMessagesKeyPath,
	getBrokerDeliveredMessagesPath,
	getBrokerSocketPath,
} from "../../packages/intercom/broker/paths.js";
import { getJitiCliPath } from "../../packages/intercom/broker/spawn.js";
import { IntercomBrokerFixture } from "../helpers/intercom-broker-fixture.js";

/**
 * The broker opens the files it keeps for sessions (asks waiting for away sessions, delivery records) when the first
 * session registers. On a busy disk that opening takes seconds; meanwhile the broker must keep answering, and handle
 * each connection's frames in the order they arrived once the files are open.
 */

/** A broker start from source, readiness and one registration: far above a healthy run (1-3 s). */
const BROKER_WAIT_MS = 60_000;
const SCENARIO_TIMEOUT_MS = 120_000;
/** How long the opening is made to take, as a disk busy with other work makes it. */
const OPEN_DELAY_MS = 5_000;
/** A health answer slower than this came from a broker whose event loop waited for the opening. */
const HEALTH_BOUND_MS = 2_500;

const repoRoot = resolve(import.meta.dirname, "../..");
const extensionDir = join(repoRoot, "packages/intercom");
const roots: string[] = [];
const fixtures: IntercomBrokerFixture[] = [];

afterEach(async () => {
	for (const fixture of fixtures.splice(0).reverse()) await fixture.cleanup();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function connected(socketPath: string): Promise<net.Socket> {
	return new Promise((resolveConnected, reject) => {
		const socket = net.connect(socketPath);
		socket.once("connect", () => resolveConnected(socket));
		socket.once("error", reject);
	});
}

type Frame = { readonly type?: unknown; readonly requestId?: unknown } & Record<string, unknown>;

/** Every frame the broker writes to `socket`, in order, and whether it closed the connection. */
function frames(socket: net.Socket): { readonly received: Frame[]; closed: boolean } {
	const seen = { received: [] as Frame[], closed: false };
	socket.on(
		"data",
		createMessageReader(
			(message) => {
				if (typeof message === "object" && message !== null && !Array.isArray(message))
					seen.received.push(message as Frame);
			},
			() => socket.destroy(),
		),
	);
	socket.once("close", () => {
		seen.closed = true;
	});
	return seen;
}

/** How long the broker took to answer a health request on `socket`. */
async function healthAnswerMs(socket: net.Socket, seen: { readonly received: Frame[] }): Promise<number> {
	const requestId = randomUUID();
	const started = performance.now();
	writeMessage(socket, { type: "health", requestId });
	await vi.waitFor(() => assert.ok(seen.received.some((frame) => frame.requestId === requestId)), {
		timeout: BROKER_WAIT_MS,
		interval: 5,
	});
	return performance.now() - started;
}

async function startBroker(
	extraEnv: Record<string, string> = {},
	agentDirName = "agent",
): Promise<{ root: string; agentDir: string; socketPath: string; broker: ChildProcess }> {
	// Short root: a Unix socket path must fit in about 104 bytes.
	const root = mkdtempSync(join(tmpdir(), "icso-"));
	roots.push(root);
	const agentDir = join(root, agentDirName);
	mkdirSync(agentDir, { recursive: true });
	const fixture = new IntercomBrokerFixture(agentDir);
	fixtures.push(fixture);
	const broker: ChildProcess = spawn(
		process.execPath,
		[getJitiCliPath(extensionDir), join(extensionDir, "broker/broker.ts")],
		{
			env: {
				...process.env,
				ATOMIC_CODING_AGENT_DIR: agentDir,
				PI_CODING_AGENT_DIR: undefined,
				ATOMIC_STORAGE: undefined,
				[BROKER_STORE_OPEN_DELAY_ENV]: String(OPEN_DELAY_MS),
				...extraEnv,
			},
			stdio: "ignore",
		},
	);
	fixture.trackBroker(broker);
	const socketPath = getBrokerSocketPath(process.platform, agentDir);
	const probe = await vi.waitFor(
		async () => {
			fixture.assertRunning();
			return connected(socketPath);
		},
		{ timeout: BROKER_WAIT_MS, interval: 20 },
	);
	fixture.onCleanup(() => {
		probe.destroy();
	});
	await healthAnswerMs(probe, frames(probe));
	return { root, agentDir, socketPath, broker };
}

test(
	"a broker answers health requests while the first registration's files open on a slow disk, then handles that connection's frames in order",
	async () => {
		const { root, agentDir, socketPath } = await startBroker();
		assert.equal(existsSync(getBrokerAwayAsksPath(agentDir)), false, "nothing is kept before a session registers");

		const first = await connected(socketPath);
		const firstFrames = frames(first);
		const listId = randomUUID();
		const now = Date.now();
		const registering = performance.now();
		// The list request follows the registration on the same connection before its answer: it is handled after it.
		writeMessage(first, {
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
		writeMessage(first, { type: "list", requestId: listId });

		await new Promise((resolveWait) => setTimeout(resolveWait, 300));
		const other = await connected(socketPath);
		const otherFrames = frames(other);
		const healthMs = await healthAnswerMs(other, otherFrames);
		assert.ok(
			healthMs < HEALTH_BOUND_MS,
			`the broker answered a health request ${Math.round(healthMs)} ms late while the files opened`,
		);

		await vi.waitFor(() => assert.ok(firstFrames.received.some((frame) => frame.type === "registered")), {
			timeout: BROKER_WAIT_MS,
			interval: 20,
		});
		assert.ok(
			performance.now() - registering >= OPEN_DELAY_MS * 0.8,
			"the registration waited for the slow opening, so the run tested a slow disk",
		);
		await vi.waitFor(() => assert.ok(firstFrames.received.some((frame) => frame.requestId === listId)), {
			timeout: BROKER_WAIT_MS,
			interval: 20,
		});
		const types = firstFrames.received.map((frame) => frame.type);
		assert.ok(
			types.indexOf("registered") < types.indexOf("sessions"),
			`the list was answered after the registration it followed: ${types.join(", ")}`,
		);
		assert.equal(firstFrames.closed, false, "the connection stayed open");
		assert.equal(existsSync(getBrokerAwayAsksPath(agentDir)), true, "the registration opened the files");
		first.destroy();
		other.destroy();
	},
	SCENARIO_TIMEOUT_MS,
);

test(
	"a broker told to stop while the first registration's files open refuses that registration at once, so its client registers with the next broker",
	async () => {
		const { root, socketPath } = await startBroker();
		const first = await connected(socketPath);
		const firstFrames = frames(first);
		const now = Date.now();
		writeMessage(first, {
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
		await new Promise((resolveWait) => setTimeout(resolveWait, 300));
		// Told to stop as `atomic intercom restart` tells it, on a connection of its own (a signal ends a Windows process).
		const control = await connected(socketPath);
		const controlFrames = frames(control);
		const stopping = performance.now();
		writeMessage(control, { type: "shutdown", requestId: randomUUID() });
		await vi.waitFor(() => assert.ok(firstFrames.received.length > 0 || firstFrames.closed), {
			timeout: BROKER_WAIT_MS,
			interval: 20,
		});
		const answeredMs = performance.now() - stopping;
		assert.deepEqual(
			firstFrames.received.map((frame) => [frame.type, frame.code]),
			[["registration_failed", "broker_retiring"]],
			"the held registration is refused as retiring, never registered with a broker that is stopping",
		);
		assert.ok(answeredMs < HEALTH_BOUND_MS, `the refusal came ${Math.round(answeredMs)} ms after the stop`);
		await vi.waitFor(
			() =>
				assert.ok(
					controlFrames.received.some((frame) => frame.type === "shutdown_ack"),
					"the stop request was answered",
				),
			{ timeout: BROKER_WAIT_MS, interval: 20 },
		);
		first.destroy();
		control.destroy();
	},
	SCENARIO_TIMEOUT_MS,
);

test(
	"a connection that keeps writing while the first registration's files open is read no further until they are, then each of its frames is handled in order",
	async () => {
		const { root, socketPath } = await startBroker();
		const first = await connected(socketPath);
		const firstFrames = frames(first);
		const now = Date.now();
		writeMessage(first, {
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
		// 16 MiB written behind the registration: a broker that kept reading would hold all of it in memory meanwhile.
		const pad = "x".repeat(1024 * 1024);
		const requestIds = Array.from({ length: 16 }, () => randomUUID());
		for (const requestId of requestIds) writeMessage(first, { type: "health", requestId, pad });
		await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
		assert.deepEqual(
			firstFrames.received.map((frame) => frame.type),
			[],
			"nothing written behind the held registration was read while the files opened",
		);
		assert.ok(
			first.writableLength > 8 * 1024 * 1024,
			`the client still holds what the broker did not read (${first.writableLength} bytes)`,
		);

		const answered = () =>
			firstFrames.received.flatMap((frame) =>
				frame.type === "health" ? [frame.requestId] : frame.type === "registered" ? ["registered"] : [],
			);
		await vi.waitFor(() => assert.equal(answered().length, 1 + requestIds.length), {
			timeout: BROKER_WAIT_MS,
			interval: 20,
		});
		assert.deepEqual(
			answered(),
			["registered", ...requestIds],
			"once the files are ready, the registration and then each frame behind it are handled in the order they were sent",
		);
		assert.equal(firstFrames.closed, false);
		first.destroy();
	},
	SCENARIO_TIMEOUT_MS,
);

test(
	"a frame that would take what the broker holds while the files open past its bound ends its connection, and the others go on",
	async () => {
		const { root, socketPath } = await startBroker({ [BROKER_HELD_INPUT_MAX_BYTES_ENV]: String(1024 * 1024) });
		const register = (socket: net.Socket, name: string, pad?: string) => {
			const now = Date.now();
			writeMessage(socket, {
				type: "register",
				session: { name, cwd: root, model: "test/model", pid: process.pid, startedAt: now, lastActivity: now },
				...(pad === undefined ? {} : { pad }),
			});
		};
		const first = await connected(socketPath);
		const firstFrames = frames(first);
		register(first, "first");
		await new Promise((resolveWait) => setTimeout(resolveWait, 300));
		// 2 MiB: past the 1 MiB this broker holds while its files open.
		const large = await connected(socketPath);
		const largeFrames = frames(large);
		register(large, "large", "x".repeat(2 * 1024 * 1024));
		const last = await connected(socketPath);
		const lastFrames = frames(last);
		register(last, "last");

		await vi.waitFor(() => assert.equal(largeFrames.closed, true, "the frame past the bound ended its connection"), {
			timeout: OPEN_DELAY_MS - 1_000,
			interval: 20,
		});
		assert.deepEqual(largeFrames.received, [], "it was never registered");
		for (const held of [firstFrames, lastFrames])
			await vi.waitFor(() => assert.ok(held.received.some((frame) => frame.type === "registered")), {
				timeout: BROKER_WAIT_MS,
				interval: 20,
			});
		first.destroy();
		last.destroy();
	},
	SCENARIO_TIMEOUT_MS,
);

/**
 * Waits until the broker has finished handing on its start lock in the background so staging/trash renames inside
 * `agentDir/intercom` do not race directory removal.
 */
async function startLockHandedOn(agentDir: string): Promise<void> {
	const directory = join(agentDir, "intercom");
	await vi.waitFor(
		() => {
			const names = readdirSync(directory);
			assert.ok(
				!names.some((name) => /^broker\.sock\.replace\.lock\.(staging|trash)-/.test(name)),
				"still handing on",
			);
			const generations = names.filter((name) => /^broker\.sock\.replace\.lock\.gen\d+$/.test(name));
			assert.equal(generations.length, 1, "the start lock is not handed on yet");
			const [generation] = generations;
			assert.ok(generation !== undefined);
			assert.equal(readFileSync(join(directory, generation, "owner"), "utf8"), "released\n", "not released yet");
		},
		{ timeout: BROKER_WAIT_MS, interval: 20 },
	);
}

test(
	"a broker whose Intercom directory is removed and made again while the first registration's files are made ready writes nothing into the new one",
	async ({ skip }) => {
		// An agent directory whose path is too long for a Unix socket in it: the broker's socket is elsewhere (as a Windows
		// pipe always is), so the broker still serves once its Intercom directory is gone.
		const { root, agentDir, socketPath } = await startBroker({}, `agent-${"d".repeat(96)}`);
		await startLockHandedOn(agentDir);
		const first = await connected(socketPath);
		const firstFrames = frames(first);
		try {
			const now = Date.now();
			writeMessage(first, {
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
			// The broker took the registration up and finished creating the delivery-record authority files on its own thread
			// (removing the `.creating` marker) before launching the worker threads that prepare the SQLite files.
			const keyPath = getBrokerDeliveredMessagesKeyPath(agentDir);
			const storagePath = getBrokerDeliveredMessagesPath(agentDir);
			const creatingPath = `${storagePath}.creating`;
			await vi.waitFor(
				() => {
					assert.ok(existsSync(keyPath), "delivery-record key exists");
					assert.ok(existsSync(storagePath), "delivery-record file exists");
					assert.equal(existsSync(creatingPath), false, "authority creation finished");
				},
				{ timeout: BROKER_WAIT_MS, interval: 5 },
			);
			// While the files are made ready, the directory goes, and a later broker makes it again under the same path.
			const directory = join(agentDir, "intercom");
			try {
				// Use async rm (Node's synchronous binding.rmSync can return without removing the directory if an entry
				// vanishes mid-walk) with retries for Windows transient locks while the preparation threads let go.
				await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY" && code !== "ENOTEMPTY"))
					throw error;
				// A file in it stayed open throughout (the broker's thread, or another process such as a scanner): on Windows the
				// directory cannot go, so there is no new directory to check.
				skip(`Windows kept the directory: ${code}`);
			}
			assert.equal(existsSync(directory), false, "the Intercom directory was removed");
			mkdirSync(directory);

			await vi.waitFor(() => assert.ok(firstFrames.received.some((frame) => frame.type === "registered")), {
				timeout: BROKER_WAIT_MS,
				interval: 20,
			});
			assert.deepEqual(readdirSync(directory), [], "the broker wrote into a directory it did not create");
		} finally {
			first.destroy();
		}
	},
	SCENARIO_TIMEOUT_MS,
);

test(
	"a registration held while a file is made ready goes on once the wait for it passed, while the thread making it ready still waits on that file",
	async () => {
		const preparationWaitMs = 500;
		const { root, agentDir, socketPath } = await startBroker({
			[BROKER_STORE_OPEN_DELAY_ENV]: "0",
			[BROKER_STORE_PREPARATION_WAIT_ENV]: String(preparationWaitMs),
			// The first registration also waits for the wake queue's store to open, a file of its own with its own bound
			// (ENDED_QUEUE_OPEN_WAIT_MS): on a busy Windows machine creating it took up to 1.5 s. Given up at once here, so
			// the registration's time is the wait this test is about.
			[ENDED_QUEUE_OPEN_WAIT_ENV]: "1",
		});
		// Another process holds the away-ask file, so the thread's schema write waits for it, in SQLite, for 2 s.
		const other = new DatabaseSync(getBrokerAwayAsksPath(agentDir));
		other.exec("BEGIN EXCLUSIVE");
		try {
			const first = await connected(socketPath);
			const firstFrames = frames(first);
			const now = Date.now();
			const registering = performance.now();
			writeMessage(first, {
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
			await vi.waitFor(() => assert.ok(firstFrames.received.some((frame) => frame.type === "registered")), {
				timeout: BROKER_WAIT_MS,
				interval: 5,
			});
			const registeredMs = performance.now() - registering;
			assert.ok(
				registeredMs < preparationWaitMs + 1_000,
				`registered ${Math.round(registeredMs)} ms after it was sent, past the ${preparationWaitMs} ms wait`,
			);
			first.destroy();
		} finally {
			other.exec("ROLLBACK");
			other.close();
		}
	},
	SCENARIO_TIMEOUT_MS,
);
