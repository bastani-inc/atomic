import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, test } from "vitest";
import { isEngineSendFailure } from "../src/modes/interactive/interactive-prompt-restore.ts";
import { QueuedWriter } from "../src/modes/rpc/queued-writer.ts";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { collectRpcEvents, waitForRpcIdle } from "../src/modes/rpc/rpc-client-waits.ts";
import { isRpcRequestAcceptedFailure, isRpcTransportFailure } from "../src/modes/rpc/rpc-transport-error.ts";
import type { RpcEvent } from "../src/modes/rpc/rpc-types.ts";
import { bunExecutable, cliPath } from "./cli-test-helpers.ts";

function resolveCollect(): () => void {
	const existing = (globalThis as { gc?: unknown }).gc;
	if (typeof existing === "function") return existing as () => void;
	v8.setFlagsFromString("--expose-gc");
	try {
		return vm.runInNewContext("gc") as () => void;
	} finally {
		v8.setFlagsFromString("--no-expose-gc");
	}
}
const runGc = resolveCollect();

async function isGarbageCollected(target: WeakRef<object>): Promise<boolean> {
	for (let round = 0; round < 10; round++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
		runGc();
		if (target.deref() === undefined) return true;
	}
	return false;
}

const CLI_BOOT_TIMEOUT_MS = 120_000;
const RPC_PROMPT_TIMEOUT_MS = 60_000;
const REAL_RPC_TEST_TIMEOUT_MS = CLI_BOOT_TIMEOUT_MS + RPC_PROMPT_TIMEOUT_MS + 30_000;

const tempDirs: string[] = [];
const clients: RpcClient[] = [];

function writeChildScript(contents: string): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-rpc-waits-"));
	tempDirs.push(dir);
	const path = join(dir, "child.mjs");
	writeFileSync(path, contents);
	return path;
}

function writeRealRpcExtension(root: string): string {
	const extensionPath = join(root, "rpc-waits-ext.ts");
	writeFileSync(
		extensionPath,
		`import type { ExtensionAPI } from "@bastani/atomic";
import { createAssistantMessageEventStream } from "@bastani/atomic-ai/compat";

let turnCount = 0;
let continueOnce = false;

export default function rpcWaitsExtension(pi: ExtensionAPI): void {
	pi.registerCommand("ping", {
		description: "Handled command that starts no agent run",
		handler: async () => {},
	});

	pi.on("input", (event) => {
		if (event.text === "intercept-me") return { action: "handled" };
		if (event.text === "continue-once") continueOnce = true;
		return undefined;
	});

	// Hold the session in agent_before_settle briefly after agent_end hits stdout,
	// deterministically exposing the gap between agent_end and agent_settled.
	pi.on("agent_before_settle", async (event) => {
		await new Promise((resolve) => setTimeout(resolve, 250));
		if (continueOnce) {
			continueOnce = false;
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: "test-continuation",
						content: "Continue once before settling.",
						display: false,
					},
				],
				continue: true,
			};
		}
		return undefined;
	});

	pi.registerProvider("waits-test", {
		baseUrl: "https://waits.invalid/v1",
		api: "openai-completions",
		apiKey: "local-test-key",
		models: [{
			id: "deterministic",
			name: "Deterministic",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 256,
		}],
		streamSimple: (model) => {
			turnCount += 1;
			const reply = \`reply-\${turnCount}\`;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const partial = {
					role: "assistant" as const,
					content: [] as Array<{ type: "text"; text: string }>,
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: 0,
				};
				stream.push({ type: "start", partial: structuredClone(partial) });
				partial.content = [{ type: "text", text: reply }];
				stream.push({ type: "text_start", contentIndex: 0, partial: structuredClone(partial) });
				stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: structuredClone(partial) });
				stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: structuredClone(partial) });
				stream.push({ type: "done", reason: "stop", message: structuredClone(partial) });
			});
			return stream;
		},
	});
}
`,
	);
	return extensionPath;
}

afterEach(async () => {
	for (const client of clients.splice(0)) await client.stop();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("RpcClient idle and settlement wait helpers", () => {
	test(
		"real RPC server: waitForIdle() and promptAndWait() settle on agent_settled so an immediate next prompt never hits agent_session_busy",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "atomic-rpc-waits-real-"));
			tempDirs.push(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const extensionPath = writeRealRpcExtension(root);
			const client = new RpcClient({
				cliPath,
				cwd: process.cwd(),
				runtimeExecutable: bunExecutable(),
				provider: "waits-test",
				model: "deterministic",
				env: {
					ANTHROPIC_API_KEY: "",
					ANTHROPIC_OAUTH_TOKEN: "",
					ATOMIC_CODING_AGENT_DIR: agentDir,
					PI_CODING_AGENT_DIR: "",
				},
				args: [
					"--no-session",
					"--no-extensions",
					"--no-builtin-extensions",
					"--extension",
					extensionPath,
					"--no-tools",
				],
				requestTimeoutMs: CLI_BOOT_TIMEOUT_MS,
			});
			clients.push(client);
			await client.start();
			await client.getState();

			// 1. waitForIdle() followed immediately by prompt() must NOT hit agent_session_busy.
			const firstIdle = client.waitForIdle(RPC_PROMPT_TIMEOUT_MS);
			assert.equal(await client.prompt("first"), "started");
			await firstIdle;

			const secondIdle = client.waitForIdle(RPC_PROMPT_TIMEOUT_MS);
			const secondDisposition = await client.prompt("second");
			assert.equal(secondDisposition, "started");
			await secondIdle;

			// 2. Back-to-back promptAndWait() calls must NOT hit agent_session_busy and must include agent_settled.
			const thirdEvents = await client.promptAndWait("third", undefined, RPC_PROMPT_TIMEOUT_MS);
			assert.equal(thirdEvents.at(-1)?.type, "agent_settled");
			const fourthEvents = await client.promptAndWait("fourth", undefined, RPC_PROMPT_TIMEOUT_MS);
			assert.equal(fourthEvents.at(-1)?.type, "agent_settled");

			// 3. Multi-attempt continuation (agent_before_settle continue: true) must collect both agent_end events through agent_settled.
			const continuedEvents = await client.promptAndWait("continue-once", undefined, RPC_PROMPT_TIMEOUT_MS);
			assert.equal(continuedEvents.filter((event) => event.type === "agent_end").length, 2);
			assert.equal(continuedEvents.at(-1)?.type, "agent_settled");

			// 4. Handled slash command and intercepted input must return immediately without timing out.
			const slashEvents = await client.promptAndWait("/ping", undefined, 2_000);
			assert.equal(
				slashEvents.some((event) => event.type === "agent_start"),
				false,
			);
			const inputEvents = await client.promptAndWait("intercept-me", undefined, 2_000);
			assert.equal(
				inputEvents.some((event) => event.type === "agent_start"),
				false,
			);
		},
		REAL_RPC_TEST_TIMEOUT_MS,
	);

	test("waitForIdle and collectEvents ignore intermediate agent_end (including retryPending) and resolve on agent_settled", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: { disposition: "started" } }) + "\\n");
	process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
	process.stdout.write(JSON.stringify({ type: "agent_end", messages: [], retryPending: true }) + "\\n");
	setTimeout(() => {
		process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
		process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
		process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
	}, 40);
});
`),
		});
		clients.push(client);
		await client.start();

		const idle = client.waitForIdle(5_000);
		const collected = client.collectEvents(5_000);
		await client.prompt("retry-chain");

		const [, events] = await Promise.all([idle, collected]);
		assert.deepEqual(
			events.map((event) => event.type),
			["agent_start", "agent_end", "agent_start", "agent_end", "agent_settled"],
		);
	});

	test("promptAndWait handles response and agent_settled arriving in the same stdout chunk", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	process.stdout.write(
		JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: { disposition: "started" } }) + "\\n" +
		JSON.stringify({ type: "agent_start" }) + "\\n" +
		JSON.stringify({ type: "agent_end", messages: [] }) + "\\n" +
		JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n",
	);
});
`),
		});
		clients.push(client);
		await client.start();

		const events = await client.promptAndWait("fast-same-chunk", undefined, 5_000);
		assert.deepEqual(
			events.map((event) => event.type),
			["agent_start", "agent_end", "agent_settled"],
		);
	});

	test("promptAndWait ignores stale pre-response agent_settled and still waits for its run or surfaces prompt errors", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
let count = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	count += 1;
	// Stale settlement from a previous run arrives BEFORE this prompt's response.
	process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
	if (count === 1) {
		process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: { disposition: "started" } }) + "\\n");
		setTimeout(() => {
			process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n");
		}, 30);
	} else {
		process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: false, error: "preflight boom" }) + "\\n");
	}
});
`),
		});
		clients.push(client);
		await client.start();

		const events = await client.promptAndWait("after-stale", undefined, 5_000);
		assert.deepEqual(
			events.map((event) => event.type),
			["agent_start", "agent_end", "agent_settled"],
		);

		await assert.rejects(client.promptAndWait("error-after-stale", undefined, 5_000), /preflight boom/);
	});

	test("promptAndWait cleans up its listener and timer immediately when prompt rejects", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: false, error: "no auth" }) + "\\n");
});
`),
		});
		clients.push(client);
		await client.start();

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			await assert.rejects(client.promptAndWait("fail", undefined, 5_000), /no auth/);
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal((client as unknown as { eventListeners: unknown[] }).eventListeners.length, 0);
			assert.equal((client as unknown as { eventWaitRejectors: Set<unknown> }).eventWaitRejectors.size, 0);
			assert.deepEqual(unhandled, []);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("waits reject promptly on mid-turn crash, post-exit wait, and stop(), and still resolve when agent_settled precedes immediate exit", async () => {
		const crashClient = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: { disposition: "started" } }) + "\\n");
	setTimeout(() => process.exit(42), 20);
});
`),
		});
		clients.push(crashClient);
		await crashClient.start();

		const startedAt = performance.now();
		const idleWait = crashClient.waitForIdle(30_000);
		const collectWait = crashClient.collectEvents(30_000);
		const promptWait = crashClient.promptAndWait("crash", undefined, 30_000);
		await Promise.all([
			assert.rejects(idleWait, /Agent process exited \(code=42 signal=null\)/),
			assert.rejects(collectWait, /Agent process exited \(code=42 signal=null\)/),
			assert.rejects(promptWait, /Agent process exited \(code=42 signal=null\)/),
		]);
		assert.ok(performance.now() - startedAt < 5_000, "mid-turn crash should not wait for timeout");

		// Waiting after the child has already exited and drained rejects immediately.
		await assert.rejects(crashClient.waitForIdle(30_000), /Agent process exited \(code=42 signal=null\)/);
		await assert.rejects(crashClient.collectEvents(30_000), /Agent process exited \(code=42 signal=null\)/);

		const stopClient = new RpcClient({
			cliPath: writeChildScript(`
process.stdin.resume();
`),
		});
		clients.push(stopClient);
		await stopClient.start();
		const stoppedIdle = stopClient.waitForIdle(30_000);
		const stoppedCollect = stopClient.collectEvents(30_000);
		await stopClient.stop();
		await Promise.all([
			assert.rejects(stoppedIdle, /Agent process stopped/),
			assert.rejects(stoppedCollect, /Agent process stopped/),
		]);

		const exitAfterSettledClient = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	process.stdout.write(
		JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: { disposition: "started" } }) + "\\n" +
		JSON.stringify({ type: "agent_end", messages: [] }) + "\\n" +
		JSON.stringify({ type: "agent_settled", aborted: false }) + "\\n",
		() => process.exit(0),
	);
});
`),
		});
		clients.push(exitAfterSettledClient);
		await exitAfterSettledClient.start();

		const events = await exitAfterSettledClient.promptAndWait("settle-then-exit", undefined, 5_000);
		assert.deepEqual(
			events.map((event) => event.type),
			["agent_end", "agent_settled"],
		);
	});

	test("waitForRpcIdle and collectRpcEvents work on plain RpcEventSource and clean up on timeout", async () => {
		const listeners = new Set<(event: RpcEvent) => void>();
		const source = {
			onEvent(listener: (event: RpcEvent) => void) {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
			getStderr: () => "boom-stderr",
		};
		const emit = (event: RpcEvent) => {
			for (const listener of [...listeners]) listener(event);
		};

		const idle = waitForRpcIdle(source, 5_000);
		const collected = collectRpcEvents(source, 5_000);
		assert.equal(listeners.size, 2);

		// agent_end alone must not settle either waiter.
		emit({ type: "agent_end", messages: [] });
		assert.equal(listeners.size, 2);

		emit({ type: "agent_settled", aborted: false });
		assert.equal(listeners.size, 0);
		assert.equal(await idle, undefined);
		assert.deepEqual(await collected, [
			{ type: "agent_end", messages: [] },
			{ type: "agent_settled", aborted: false },
		]);

		await assert.rejects(
			waitForRpcIdle(source, 15),
			/Timeout waiting for agent to become idle\. Stderr: boom-stderr/,
		);
		await assert.rejects(collectRpcEvents(source, 15), /Timeout collecting events\. Stderr: boom-stderr/);
		assert.equal(listeners.size, 0);
	});

	test("promptAndWait classifies failures as retry-safe only when proven before transport write", async () => {
		// 1. Pre-write failure: client never started -> unmarked transport error (retry-safe).
		const unstarted = new RpcClient({ cliPath: writeChildScript("process.stdin.resume();") });
		let unstartedErr: unknown;
		try {
			await unstarted.promptAndWait("never-sent", undefined, 5_000);
		} catch (error) {
			unstartedErr = error;
		}
		assert.equal(isRpcTransportFailure(unstartedErr), true);
		assert.equal(isRpcRequestAcceptedFailure(unstartedErr), false);
		assert.equal(isEngineSendFailure(unstartedErr), true);

		// 2. Post-write disconnect BEFORE response: prompt was written to transport, so outcome is unknown (NOT retry-safe).
		const exitBeforeResponse = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", () => {
	process.exit(44);
});
`),
		});
		clients.push(exitBeforeResponse);
		await exitBeforeResponse.start();
		let beforeRespErr: unknown;
		try {
			await exitBeforeResponse.promptAndWait("written-then-crash", undefined, 5_000);
		} catch (error) {
			beforeRespErr = error;
		}
		assert.equal(isRpcTransportFailure(beforeRespErr), true);
		assert.equal(isRpcRequestAcceptedFailure(beforeRespErr), true);
		assert.equal(isEngineSendFailure(beforeRespErr), false);

		// 3. Already-dead child before a subsequent promptAndWait -> fails BEFORE write (retry-safe).
		let afterDeadErr: unknown;
		try {
			await exitBeforeResponse.promptAndWait("after-already-dead", undefined, 5_000);
		} catch (error) {
			afterDeadErr = error;
		}
		assert.equal(isRpcTransportFailure(afterDeadErr), true);
		assert.equal(isRpcRequestAcceptedFailure(afterDeadErr), false);
		assert.equal(isEngineSendFailure(afterDeadErr), true);

		// 4. Post-response disconnect BEFORE agent_settled: prompt was accepted, so NOT retry-safe.
		const exitAfterResponse = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: command.type, success: true, data: { disposition: "started" } }) + "\\n");
	setTimeout(() => process.exit(45), 20);
});
`),
		});
		clients.push(exitAfterResponse);
		await exitAfterResponse.start();
		let afterRespErr: unknown;
		try {
			await exitAfterResponse.promptAndWait("accepted-then-crash", undefined, 5_000);
		} catch (error) {
			afterRespErr = error;
		}
		assert.equal(isRpcTransportFailure(afterRespErr), true);
		assert.equal(isRpcRequestAcceptedFailure(afterRespErr), true);
		assert.equal(isEngineSendFailure(afterRespErr), false);

		// 5. Writer closed while one frame is in-flight (handed to stream.write, callback unseen)
		//    and a second frame is still queued behind it: in-flight is NOT retry-safe; queued IS retry-safe.
		const heldClient = new RpcClient({ cliPath: writeChildScript("process.stdin.resume();") });
		clients.push(heldClient);
		await heldClient.start();
		const handed: string[] = [];
		const heldStream = new Writable({
			write(chunk, _encoding, _callback) {
				// Intentionally hold callback to simulate a full pipe / in-flight write during shutdown.
				handed.push(chunk.toString("utf8"));
			},
		});
		(heldClient as unknown as { stdinWriter: QueuedWriter }).stdinWriter = new QueuedWriter(heldStream);
		const inFlight = heldClient.promptAndWait("in-flight-prompt", undefined, 5_000);
		const queuedBehind = heldClient.promptAndWait("queued-behind-prompt", undefined, 5_000);
		assert.equal(handed.length, 1, "only the first frame should be handed to stream.write");
		const stopDone = heldClient.stop();
		const [inFlightErr, queuedBehindErr] = await Promise.all([
			inFlight.then(
				() => undefined,
				(error: unknown) => error,
			),
			queuedBehind.then(
				() => undefined,
				(error: unknown) => error,
			),
		]);
		await stopDone;
		assert.equal(isRpcTransportFailure(inFlightErr), true);
		assert.equal(isRpcRequestAcceptedFailure(inFlightErr), true);
		assert.equal(isEngineSendFailure(inFlightErr), false);
		assert.equal(isRpcTransportFailure(queuedBehindErr), true);
		assert.equal(isRpcRequestAcceptedFailure(queuedBehindErr), false);
		assert.equal(isEngineSendFailure(queuedBehindErr), true);

		// 6. Passive waitForIdle() / collectEvents() disconnect without a prompt stays unassociated (no accepted claim).
		const passiveCrashClient = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	if (command.type === "get_state") {
		process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
		return;
	}
	process.exit(46);
});
`),
			runtimeExecutable: process.execPath,
		});
		clients.push(passiveCrashClient);
		await passiveCrashClient.start();
		await passiveCrashClient.getState();
		const passiveIdle = passiveCrashClient.waitForIdle(5_000).then(
			() => undefined,
			(error: unknown) => error,
		);
		const passiveCollect = passiveCrashClient.collectEvents(5_000).then(
			() => undefined,
			(error: unknown) => error,
		);
		void passiveCrashClient.getCommands().catch(() => {});
		const [passiveIdleErr, passiveCollectErr] = await Promise.all([passiveIdle, passiveCollect]);
		assert.equal(isRpcTransportFailure(passiveIdleErr), true);
		assert.equal(isRpcRequestAcceptedFailure(passiveIdleErr), false);
		assert.equal(isRpcTransportFailure(passiveCollectErr), true);
		assert.equal(isRpcRequestAcceptedFailure(passiveCollectErr), false);

		// 7. Failed stop() termination still runs bounded drain/rejection for in-flight requests and preserves stop error.
		const failedStopClient = new RpcClient({
			cliPath: writeChildScript("process.stdin.resume();"),
			runtimeExecutable: process.execPath,
		});
		await failedStopClient.start();
		const child = (failedStopClient as unknown as { process: import("node:child_process").ChildProcess }).process;
		const realKill = child.kill.bind(child);
		child.kill = () => {
			throw new Error("simulated kill failure");
		};
		const failedStopStream = new Writable({
			write(_chunk, _encoding, _callback) {
				// Hold callback so the prompt stays in-flight when stop() closes the writer.
			},
		});
		(failedStopClient as unknown as { stdinWriter: QueuedWriter }).stdinWriter = new QueuedWriter(failedStopStream);
		const inFlightOnFailedStop = failedStopClient.promptAndWait("in-flight-failed-stop", undefined, 30_000).then(
			() => undefined,
			(error: unknown) => error,
		);
		try {
			await assert.rejects(failedStopClient.stop(), /simulated kill failure/);
			const failedStopPromptErr = await Promise.race([
				inFlightOnFailedStop,
				new Promise<string>((resolve) => setTimeout(() => resolve("HUNG"), 2_000)),
			]);
			assert.notEqual(
				failedStopPromptErr,
				"HUNG",
				"in-flight prompt must reject even when stop() termination fails",
			);
			assert.equal(isRpcTransportFailure(failedStopPromptErr), true);
			assert.equal(isRpcRequestAcceptedFailure(failedStopPromptErr), true);
			assert.equal(isEngineSendFailure(failedStopPromptErr), false);
			assert.equal((failedStopClient as unknown as { eventListeners: unknown[] }).eventListeners.length, 0);
			assert.equal((failedStopClient as unknown as { eventWaitRejectors: Set<unknown> }).eventWaitRejectors.size, 0);
		} finally {
			child.kill = realKill;
			if (child.exitCode === null && child.signalCode === null) realKill("SIGKILL");
		}

		// 7. In-flight active write on an interactive engine whose bytes reached the child before shutdown:
		//    keeping the pending request through stdout drain preserves late `engine_request_accepted` evidence.
		const lateAckClient = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
process.stdout.write(JSON.stringify({ type: "engine_ready", protocolVersion: 4, pid: process.pid }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	// Delay stdout slightly so exit/close runs before stdout drains, ensuring pending request survives drain.
	process.stdout.write(
		JSON.stringify({ type: "engine_request_accepted", requestId: command.id, command: command.type }) + "\\n",
		() => process.exit(47),
	);
});
`),
			runtimeExecutable: process.execPath,
			interactiveEngine: { onDiagnostic: () => {} },
		});
		clients.push(lateAckClient);
		await lateAckClient.start();
		const realStdin = (lateAckClient as unknown as { process: { stdin: Writable } }).process.stdin;
		const forwardButHoldCallback = new Writable({
			write(chunk, _encoding, _callback) {
				// Forward the real bytes to the child, but never invoke callback so QueuedWriter keeps the frame active.
				realStdin.write(chunk);
			},
		});
		(lateAckClient as unknown as { stdinWriter: QueuedWriter }).stdinWriter = new QueuedWriter(
			forwardButHoldCallback,
		);
		let lateAckErr: unknown;
		try {
			await lateAckClient.getState();
		} catch (error) {
			lateAckErr = error;
		}
		assert.equal(isRpcTransportFailure(lateAckErr), true);
		assert.equal(
			isRpcRequestAcceptedFailure(lateAckErr),
			true,
			"pending request for an in-flight active write must survive through stdout drain to observe engine_request_accepted",
		);
	});

	test("timed-out promptAndWait and collectRpcEvents immediately drop listeners and buffered event payloads", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	if (command.type === "get_state") {
		process.stdout.write(JSON.stringify({ id: command.id, type: "response", command: "get_state", success: true, data: {} }) + "\\n");
		return;
	}
	// Emit a payload without answering the prompt; keep the child alive so the pending request stays in pendingRequests.
	process.stdout.write(JSON.stringify({ type: "agent_end", messages: [{ role: "user", content: "x".repeat(65536), timestamp: 1 }] }) + "\\n");
});
`),
		});
		clients.push(client);
		await client.start();
		await client.getState();

		const runTimedOutPrompt = async (): Promise<WeakRef<object>> => {
			let captured: WeakRef<object> | undefined;
			const unsub = client.onEvent((event) => {
				if (event.type === "agent_end") captured = new WeakRef(event);
			});
			let timeoutErr: unknown;
			try {
				await client.promptAndWait("never-acked", undefined, 250);
			} catch (error) {
				timeoutErr = error;
			} finally {
				unsub();
			}
			assert.match(String(timeoutErr), /Timeout collecting events/);
			assert.equal(isRpcTransportFailure(timeoutErr), false);
			assert.equal(isEngineSendFailure(timeoutErr), false);
			assert.ok(captured, "expected event to be observed before timeout");
			return captured;
		};

		const weakEvent = await runTimedOutPrompt();
		assert.equal((client as unknown as { eventListeners: unknown[] }).eventListeners.length, 0);
		assert.equal((client as unknown as { eventWaitRejectors: Set<unknown> }).eventWaitRejectors.size, 0);
		assert.equal(
			await isGarbageCollected(weakEvent),
			true,
			"timed-out promptAndWait must not retain collected event payloads via pending request hooks",
		);

		// Also verify collectRpcEvents releases its buffered payloads on timeout.
		const listeners = new Set<(event: RpcEvent) => void>();
		const source = {
			onEvent(listener: (event: RpcEvent) => void) {
				listeners.add(listener);
				return () => {
					listeners.delete(listener);
				};
			},
			getStderr: () => "",
		};
		const runTimedOutCollect = async (): Promise<WeakRef<object>> => {
			const pending = collectRpcEvents(source, 30);
			const payload: RpcEvent = { type: "agent_end", messages: [] };
			const ref = new WeakRef(payload);
			for (const listener of [...listeners]) listener(payload);
			await assert.rejects(pending, /Timeout collecting events/);
			return ref;
		};
		const weakCollectEvent = await runTimedOutCollect();
		assert.equal(listeners.size, 0);
		assert.equal(await isGarbageCollected(weakCollectEvent), true);
	});

	test(
		"real RPC server: promptAndWait rejects on queued disposition instead of resolving on an earlier run's agent_settled",
		async () => {
			const gateRequest = Promise.withResolvers<import("node:http").ServerResponse>();
			const server = createServer((_request, response) => gateRequest.resolve(response));
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("expected tcp address");

			const root = mkdtempSync(join(tmpdir(), "atomic-rpc-waits-queued-"));
			tempDirs.push(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const extensionPath = join(root, "paused-ext.ts");
			writeFileSync(
				extensionPath,
				`import type { ExtensionAPI } from "@bastani/atomic";
import { createAssistantMessageEventStream } from "@bastani/atomic-ai/compat";
let turns = 0;
export default function (pi: ExtensionAPI): void {
	pi.on("agent_before_settle", async () => {
		if (turns === 1) await fetch("http://127.0.0.1:${address.port}/allow-settle");
	});
	pi.registerProvider("waits-test", {
		baseUrl: "https://waits.invalid/v1",
		api: "openai-completions",
		apiKey: "local-test-key",
		models: [{
			id: "deterministic",
			name: "Deterministic",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 256,
		}],
		streamSimple: (model) => {
			turns += 1;
			const reply = \`reply-\${turns}\`;
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const partial = {
					role: "assistant" as const,
					content: [] as Array<{ type: "text"; text: string }>,
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop" as const,
					timestamp: 0,
				};
				stream.push({ type: "start", partial: structuredClone(partial) });
				partial.content = [{ type: "text", text: reply }];
				stream.push({ type: "text_start", contentIndex: 0, partial: structuredClone(partial) });
				stream.push({ type: "text_delta", contentIndex: 0, delta: reply, partial: structuredClone(partial) });
				stream.push({ type: "text_end", contentIndex: 0, content: reply, partial: structuredClone(partial) });
				stream.push({ type: "done", reason: "stop", message: structuredClone(partial) });
			});
			return stream;
		},
	});
}
`,
			);

			const client = new RpcClient({
				cliPath,
				cwd: process.cwd(),
				runtimeExecutable: bunExecutable(),
				provider: "waits-test",
				model: "deterministic",
				env: {
					ANTHROPIC_API_KEY: "",
					ANTHROPIC_OAUTH_TOKEN: "",
					ATOMIC_CODING_AGENT_DIR: agentDir,
					PI_CODING_AGENT_DIR: "",
				},
				args: [
					"--no-session",
					"--no-extensions",
					"--no-builtin-extensions",
					"--extension",
					extensionPath,
					"--no-tools",
				],
				requestTimeoutMs: CLI_BOOT_TIMEOUT_MS,
			});
			clients.push(client);
			try {
				await client.start();
				await client.getState();

				const firstSettled = client.waitForIdle(RPC_PROMPT_TIMEOUT_MS);
				assert.equal(await client.prompt("FIRST"), "started");
				const gate = await gateRequest.promise;

				await client.requestInternal({ type: "pause_queued_messages" });
				// Release FIRST shortly after SECOND is sent; pre-fix code falsely resolved SECOND on FIRST's agent_settled.
				const secondWait = client.promptAndWait("SECOND", undefined, 10_000);
				setTimeout(() => gate.end("ok"), 100);
				let queuedErr: unknown;
				try {
					await secondWait;
				} catch (error) {
					queuedErr = error;
				}
				assert.match(String(queuedErr), /already queued.*do not resend/i);
				assert.match(String(queuedErr), /future submissions/i);
				assert.equal(isRpcTransportFailure(queuedErr), false);
				assert.equal(isEngineSendFailure(queuedErr), false);

				await firstSettled;
				assert.equal((client as unknown as { eventListeners: unknown[] }).eventListeners.length, 0);

				const pausedState = await client.getState();
				assert.equal(pausedState.pendingMessageCount, 1);

				await client.requestInternal({ type: "resume_queued_messages" });
				const cleared = await client.clearQueue();
				assert.deepEqual(cleared.steering, ["SECOND"]);
				const thirdEvents = await client.promptAndWait("THIRD", undefined, RPC_PROMPT_TIMEOUT_MS);
				assert.equal(thirdEvents.at(-1)?.type, "agent_settled");
			} finally {
				server.closeAllConnections();
				server.close();
			}
		},
		REAL_RPC_TEST_TIMEOUT_MS,
	);
});
