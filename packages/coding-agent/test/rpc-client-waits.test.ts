import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";
import { collectRpcEvents, waitForRpcIdle } from "../src/modes/rpc/rpc-client-waits.ts";
import type { RpcEvent } from "../src/modes/rpc/rpc-types.ts";
import { bunExecutable, cliPath } from "./cli-test-helpers.ts";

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
});
