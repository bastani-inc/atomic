import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Agent } from "@bastani/atomic-agent-core";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
} from "@bastani/atomic-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { removeTempDirectory } from "../../../test/helpers/runtime.js";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { LoadExtensionsResult } from "../src/core/extensions/index.js";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import { createModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { withNormalRpcEnvironment } from "./normal-rpc-environment.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	rawStdoutWriteFailed: () => false,
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
	},
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

vi.mock("../src/modes/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn(
		(stream: NodeJS.ReadableStream, onLine: (line: string) => void, options?: { onDrained?: () => void }) => {
			rpcIo.lineHandler = onLine;
			const onEnd = () => options?.onDrained?.();
			stream.on("end", onEnd);
			return () => {
				stream.off("end", onEnd);
			};
		},
	),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

type ParsedOutputLine = Record<string, unknown>;

function parseOutputLines(outputLines: string[]): ParsedOutputLine[] {
	return outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as ParsedOutputLine);
}

function getPromptResponses(outputLines: string[], id: string): ParsedOutputLine[] {
	return parseOutputLines(outputLines).filter(
		(record) => record.id === id && record.type === "response" && record.command === "prompt",
	);
}

function assertOutputContains(outputLines: string[], expected: ParsedOutputLine): void {
	const records = parseOutputLines(outputLines);
	assert.ok(
		records.some((record) => isDeepStrictEqual(record, expected)),
		`missing output record ${JSON.stringify(expected)}`,
	);
}

// process.exit is mocked in these tests, so an RPC instance never exits and keeps its signal and stdin
// listeners. Drop everything a test added, so emitted triggers reach only the instance under test.
const RPC_SHUTDOWN_EVENTS: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];
const initialSignalListeners = RPC_SHUTDOWN_EVENTS.map((signal) => process.listeners(signal));
const initialEndListeners = process.stdin.listeners("end");

afterEach(() => {
	RPC_SHUTDOWN_EVENTS.forEach((signal, index) => {
		for (const listener of process.listeners(signal)) {
			if (!initialSignalListeners[index].includes(listener)) process.off(signal, listener);
		}
	});
	for (const listener of process.stdin.listeners("end")) {
		if (!initialEndListeners.includes(listener)) process.stdin.off("end", listener);
	}
});

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createRuntimeHost(options: {
	withAuth: boolean;
	responseDelayMs: number;
	model?: Model<Api>;
	unsupportedFallback?: boolean;
	extensionsResult?: LoadExtensionsResult;
}): Promise<{
	runtimeHost: AgentSessionRuntime;
	cleanup: () => Promise<void>;
}> {
	const tempDir = join(tmpdir(), `pi-rpc-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });

	const model = options.model ?? getFixtureModel("anthropic", "claude-sonnet-4-5");
	if (!model) {
		throw new Error("Test model not found");
	}

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: "Test",
			tools: [],
		},
		streamFn: (_model, _context, _options) => {
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				setTimeout(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage("done") });
				}, options.responseDelayMs);
			});
			return stream;
		},
	});

	const sessionManager = SessionManager.inMemory();
	const settingsManager = SettingsManager.create(tempDir, tempDir);
	const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	if (options.withAuth) {
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	}
	const modelRegistry = await createModelRegistry(authStorage, tempDir);

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: tempDir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader: createTestResourceLoader({ extensionsResult: options.extensionsResult }),
	});

	const fallbackWarning =
		"Configured default model is unavailable or unsupported. Update defaultProvider/defaultModel or use /model.";
	const runtimeHost = {
		modelFallbackMessage: options.unsupportedFallback ? fallbackWarning : undefined,
		modelFallbackReason: options.unsupportedFallback ? "configured-provider-unsupported" : undefined,
		session,
		services: { agentDir: tempDir },
		newSession: vi.fn(async function (this: { modelFallbackMessage?: string; modelFallbackReason?: string }) {
			this.modelFallbackMessage = fallbackWarning;
			this.modelFallbackReason = "configured-provider-unsupported";
			return { cancelled: false };
		}),
		switchSession: vi.fn(async () => ({ cancelled: true })),
		fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
		dispose: vi.fn(async () => {}),
		setRebindSession: vi.fn(),
		resolveModelFallback: vi.fn(function (this: { modelFallbackMessage?: string; modelFallbackReason?: string }) {
			this.modelFallbackMessage = undefined;
			this.modelFallbackReason = undefined;
		}),
		resolveModelFallbackAfterExplicitModelSelection: vi.fn(function (
			this: { modelFallbackMessage?: string; modelFallbackReason?: string },
			previous: Model<Api> | undefined,
			selected: Model<Api> | null | undefined,
		) {
			if (selected && (!previous || previous.provider !== selected.provider || previous.id !== selected.id)) {
				this.modelFallbackMessage = undefined;
				this.modelFallbackReason = undefined;
			}
		}),
	} as unknown as AgentSessionRuntime;

	return {
		runtimeHost,
		cleanup: async () => {
			try {
				await session.abort();
			} catch {
				// ignore test cleanup failures
			}
			// A turn longer than 250 ms starts a shell that reads the user's startup files, working in this folder, and
			// Windows refuses to remove a folder a running process works in. dispose() stops that shell.
			await session.dispose();
			removeTempDirectory(tempDir);
		},
	};
}

async function startRpcMode(options: Parameters<typeof createRuntimeHost>[0]): Promise<{
	lineHandler: (line: string) => void;
	cleanup: () => Promise<void>;
	runtimeHost: AgentSessionRuntime;
}> {
	rpcIo.outputLines = [];
	rpcIo.lineHandler = undefined;

	const { runtimeHost, cleanup } = await createRuntimeHost(options);
	// The last step of binding the session; a shutdown that races earlier steps tears down half-built state.
	const bound = vi.spyOn(runtimeHost.session.agent, "subscribe");
	withNormalRpcEnvironment(() => {
		void runRpcMode(runtimeHost);
	});
	await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
	await vi.waitFor(() => expect(bound).toHaveBeenCalled());

	return { lineHandler: rpcIo.lineHandler!, cleanup, runtimeHost };
}

describe("RPC prompt response semantics", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
	});

	it("emits one failure response when prompt preflight rejects", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			model: {
				id: "fake-model",
				name: "Fake Model",
				api: "openai-completions",
				provider: "fake-provider",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: [],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
			},
		});

		try {
			lineHandler(JSON.stringify({ id: "b1", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b1");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b1",
					type: "response",
					command: "prompt",
					success: false,
					error: expect.stringMatching(
						/^No API key found for fake-provider: fake-provider\/[^ ]+ cannot run without it[^\n]*\n\nUse \/login to log into a provider via OAuth or API key\. See:/,
					),
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("blocks unsupported prompts but stays live for set_model recovery", async () => {
		const model = getFixtureModel("anthropic", "claude-haiku-4-5");
		if (!model) throw new Error("missing recovery model");
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
			model,
			unsupportedFallback: true,
		});
		const warning =
			"Configured default model is unavailable or unsupported. Update defaultProvider/defaultModel or use /model.";

		try {
			lineHandler(JSON.stringify({ id: "blocked", type: "prompt", message: "Do not send" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "blocked")).toEqual([
					expect.objectContaining({ success: false, error: warning }),
				]);
			});
			expect(parseOutputLines(rpcIo.outputLines).filter((record) => record.type !== "response")).toEqual([]);
			expect(rpcIo.outputLines.join("\n")).not.toContain("API key");

			lineHandler(JSON.stringify({ id: "catalog", type: "get_available_models" }));
			lineHandler(JSON.stringify({ id: "recover", type: "set_model", provider: model.provider, modelId: model.id }));
			await vi.waitFor(() => {
				const records = parseOutputLines(rpcIo.outputLines);
				expect(records.some((record) => record.id === "catalog" && record.success === true)).toBe(true);
				expect(records.some((record) => record.id === "recover" && record.success === true)).toBe(true);
			});

			rpcIo.outputLines = [];
			lineHandler(JSON.stringify({ id: "after", type: "prompt", message: "Now run" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "after")).toEqual([
					expect.objectContaining({ success: true }),
				]);
			});

			lineHandler(JSON.stringify({ id: "replace", type: "new_session" }));
			await vi.waitFor(() => {
				expect(
					parseOutputLines(rpcIo.outputLines).some((record) => record.id === "replace" && record.success === true),
				).toBe(true);
			});
			rpcIo.outputLines = [];
			lineHandler(JSON.stringify({ id: "blocked-again", type: "prompt", message: "blocked again" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "blocked-again")).toEqual([
					expect.objectContaining({ success: false, error: warning }),
				]);
			});
		} finally {
			await cleanup();
		}
	});

	it("clears the unsupported prompt lock only after a successful changed cycle", async () => {
		const initial = getFixtureModel("anthropic", "claude-sonnet-4-5");
		const selected = getFixtureModel("anthropic", "claude-haiku-4-5");
		if (!initial || !selected) throw new Error("missing cycle models");
		const { lineHandler, cleanup, runtimeHost } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
			model: initial,
			unsupportedFallback: true,
		});
		const lock = (): void => {
			runtimeHost.modelFallbackMessage =
				"Configured default model is unavailable or unsupported. Update defaultProvider/defaultModel or use /model.";
			runtimeHost.modelFallbackReason = "configured-provider-unsupported";
		};
		const cycle = vi.spyOn(runtimeHost.session, "cycleModel");

		try {
			cycle.mockImplementationOnce(async () => {
				runtimeHost.session.agent.state.model = selected;
				return { model: selected, thinkingLevel: "off", isScoped: false };
			});
			lineHandler(JSON.stringify({ id: "changed-cycle", type: "cycle_model" }));
			await vi.waitFor(() =>
				expect(
					parseOutputLines(rpcIo.outputLines).some(
						(record) => record.id === "changed-cycle" && record.success === true,
					),
				).toBe(true),
			);
			expect(runtimeHost.modelFallbackReason).toBeUndefined();
			lineHandler(JSON.stringify({ id: "after-cycle", type: "prompt", message: "run after cycle" }));
			await vi.waitFor(() =>
				expect(getPromptResponses(rpcIo.outputLines, "after-cycle")).toEqual([
					expect.objectContaining({ success: true }),
				]),
			);

			for (const [id, implementation] of [
				["null-cycle", async () => undefined],
				["same-cycle", async () => ({ model: { ...selected }, thinkingLevel: "high" as const, isScoped: false })],
				[
					"failed-cycle",
					async () => {
						throw new Error("cycle hook failed");
					},
				],
			] as const) {
				lock();
				cycle.mockImplementationOnce(implementation);
				lineHandler(JSON.stringify({ id, type: "cycle_model" }));
				await vi.waitFor(() =>
					expect(parseOutputLines(rpcIo.outputLines).some((record) => record.id === id)).toBe(true),
				);
				lineHandler(JSON.stringify({ id: `${id}-prompt`, type: "prompt", message: "must remain blocked" }));
				await vi.waitFor(() =>
					expect(getPromptResponses(rpcIo.outputLines, `${id}-prompt`)).toEqual([
						expect.objectContaining({ success: false }),
					]),
				);
			}
		} finally {
			await cleanup();
		}
	});

	it("emits one started response when prompt preflight succeeds (#9098)", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 0 });

		try {
			lineHandler(JSON.stringify({ id: "b2", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b2");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b2",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "started" },
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("reports a prompt as queued when a pause wins before its turn starts", async () => {
		let pauseSession: (() => void) | undefined;
		const { lineHandler, cleanup, runtimeHost } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(atomic) => {
					atomic.on("before_agent_start", () => {
						pauseSession?.();
					});
				},
			]),
		});
		pauseSession = () => runtimeHost.session.pauseQueuedMessages();

		try {
			lineHandler(JSON.stringify({ id: "paused", type: "prompt", message: "Hold this" }));
			await vi.waitFor(() => {
				assert.deepEqual(getPromptResponses(rpcIo.outputLines, "paused"), [
					{ id: "paused", type: "response", command: "prompt", success: true, data: { disposition: "queued" } },
				]);
			});
			assert.equal(parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "agent_start").length, 0);
		} finally {
			await cleanup();
		}
	});

	it("reports extension commands and intercepted input as handled without starting a run", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(atomic) => {
					atomic.registerCommand("handled", { handler: async () => {} });
					atomic.on("input", (event) => {
						if (event.text === "handled input") return { action: "handled" };
					});
				},
			]),
		});

		try {
			for (const [id, message] of [
				["command", "/handled"],
				["input", "handled input"],
			]) {
				lineHandler(JSON.stringify({ id, type: "prompt", message }));
				await vi.waitFor(() => {
					assert.deepEqual(getPromptResponses(rpcIo.outputLines, id), [
						{ id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } },
					]);
				});
			}
			assert.equal(parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "agent_start").length, 0);
		} finally {
			await cleanup();
		}
	});

	it("emits one success response when prompt is queued during streaming", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 100 });

		try {
			lineHandler(JSON.stringify({ id: "b3-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "b3-start")).toHaveLength(1);
			});

			rpcIo.outputLines = [];
			lineHandler(
				JSON.stringify({
					id: "b3",
					type: "prompt",
					message: "Queue this",
					streamingBehavior: "followUp",
				}),
			);

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b3");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b3",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "queued" },
				});
			});

			await sleep(150);
		} finally {
			await cleanup();
		}
	});

	// #9803: a handler can consume A while independently queueing B; report A's outcome.
	it.each(["steer", "follow_up"] as const)(
		"reports %s as handled even when an extension queues another message",
		async (type) => {
			const { lineHandler, cleanup } = await startRpcMode({
				withAuth: true,
				responseDelayMs: 500,
				extensionsResult: await createTestExtensionsResult([
					(atomic) => {
						atomic.on("input", (event) => {
							if (event.text === "A" && event.source === "rpc") {
								atomic.sendUserMessage("B", { deliverAs: type === "steer" ? "steer" : "followUp" });
								return { action: "handled" };
							}
						});
					},
				]),
			});

			try {
				lineHandler(JSON.stringify({ id: "start", type: "prompt", message: "Start" }));
				await vi.waitFor(() => assert.equal(getPromptResponses(rpcIo.outputLines, "start").length, 1));

				lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
				await vi.waitFor(() => {
					assertOutputContains(rpcIo.outputLines, {
						id: "A",
						type: "response",
						command: type,
						success: true,
						data: { disposition: "handled" },
					});
					assertOutputContains(rpcIo.outputLines, {
						type: "queue_update",
						steering: type === "steer" ? ["B"] : [],
						followUp: type === "follow_up" ? ["B"] : [],
					});
				});
				await vi.waitFor(() => {
					assert.equal(
						parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "response" && line.id === "A")
							.length,
						1,
					);
				});
			} finally {
				await cleanup();
			}
		},
	);

	it.each(["steer", "follow_up"] as const)("reports %s as queued after input transformation", async (type) => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(atomic) => {
					atomic.on("input", (event) => {
						if (event.text === "A") return { action: "transform", text: "B" };
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
			await vi.waitFor(() => {
				assertOutputContains(rpcIo.outputLines, {
					id: "A",
					type: "response",
					command: type,
					success: true,
					data: { disposition: "queued" },
				});
			});
			// The RPC event subscription may bind after this first command, so read the queue back instead.
			lineHandler(JSON.stringify({ id: "clear", type: "clear_queue" }));
			await vi.waitFor(() => {
				assertOutputContains(rpcIo.outputLines, {
					id: "clear",
					type: "response",
					command: "clear_queue",
					success: true,
					data: {
						steering: type === "steer" ? ["B"] : [],
						followUp: type === "follow_up" ? ["B"] : [],
						// The message as typed, for a client that restores it to send again (#4284).
						typed: { steering: type === "steer" ? ["A"] : [], followUp: type === "follow_up" ? ["A"] : [] },
					},
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("returns and clears queued steering and follow-up messages", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 500 });

		try {
			lineHandler(JSON.stringify({ id: "clear-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-start")).toHaveLength(1);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-steering",
					type: "prompt",
					message: "Change direction",
					streamingBehavior: "steer",
				}),
			);
			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "clear-steering");
				assert.equal(responses.length, 1);
				assert.deepEqual(responses[0]?.data, { disposition: "queued" });
			});

			lineHandler(
				JSON.stringify({
					id: "clear-follow-up",
					type: "prompt",
					message: "Summarize when finished",
					streamingBehavior: "followUp",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-follow-up")).toHaveLength(1);
			});

			lineHandler(JSON.stringify({ id: "clear", type: "clear_queue" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "clear",
					type: "response",
					command: "clear_queue",
					success: true,
					data: {
						steering: ["Change direction"],
						followUp: ["Summarize when finished"],
					},
				});
			});

			await sleep(600);
			expect(parseOutputLines(rpcIo.outputLines).filter((record) => record.type === "agent_start")).toHaveLength(1);
		} finally {
			await cleanup();
		}
	});
});

describe("RPC extension shutdown requests", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		vi.restoreAllMocks();
	});

	// An async ctx.shutdown() while idle must not wait for another stdin command.
	it("shuts down an idle session when an extension requests shutdown asynchronously", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		let requestShutdown: (() => void) | undefined;
		const { cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(atomic) => {
					atomic.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
				},
			]),
		});

		try {
			await vi.waitFor(() => assert.ok(requestShutdown));
			assert.equal(exitSpy.mock.calls.length, 0);
			requestShutdown!();
			requestShutdown!();
			await vi.waitFor(() => assert.deepEqual(exitSpy.mock.calls, [[0]]));
			assert.equal(exitSpy.mock.calls.length, 1);
		} finally {
			await cleanup();
		}
	});

	it("writes the command response before shutting down for a shutdown requested by an extension command", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(atomic) => {
					atomic.registerCommand("quit-now", {
						handler: async (_args, ctx) => {
							ctx.shutdown();
							await sleep(10);
						},
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "q", type: "prompt", message: "/quit-now" }));
			await vi.waitFor(() => assert.equal(exitSpy.mock.calls.length, 1));
			const types = parseOutputLines(rpcIo.outputLines).map((line) => (line.id === "q" ? "response" : line.type));
			assert.ok(types.indexOf("response") >= 0);
			assert.ok(types.indexOf("response") < types.indexOf("exit"));
		} finally {
			await cleanup();
		}
	});

	it("waits for a command that arrives before an idle shutdown request is processed", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		let requestShutdown: (() => void) | undefined;
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(atomic) => {
					atomic.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
					atomic.registerCommand("slow", {
						handler: async () => {
							await sleep(50);
						},
					});
				},
			]),
		});

		try {
			await vi.waitFor(() => assert.ok(requestShutdown));
			// The idle check is scheduled for the next tick; the command starts before it runs.
			requestShutdown!();
			lineHandler(JSON.stringify({ id: "s", type: "prompt", message: "/slow" }));
			await vi.waitFor(() => assert.equal(exitSpy.mock.calls.length, 1));
			const types = parseOutputLines(rpcIo.outputLines).map((line) => (line.id === "s" ? "response" : line.type));
			assert.deepEqual(
				types.filter((type) => type === "response" || type === "exit"),
				["response", "exit"],
			);
		} finally {
			await cleanup();
		}
	});
});

describe("RPC shutdown triggers", () => {
	// Processes carry signal and stdin "end" listeners of their own. Detach them so emitted triggers
	// reach only this test's instance, then restore them.
	beforeEach(() => {
		for (const signal of RPC_SHUTDOWN_EVENTS) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("end");
	});

	afterEach(() => {
		RPC_SHUTDOWN_EVENTS.forEach((signal, index) => {
			process.removeAllListeners(signal);
			for (const listener of initialSignalListeners[index]) process.on(signal, listener);
		});
		process.stdin.removeAllListeners("end");
		for (const listener of initialEndListeners) process.stdin.on("end", listener);
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		vi.restoreAllMocks();
	});

	async function startWithSlowDispose() {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		const started = await startRpcMode({ withAuth: false, responseDelayMs: 0 });
		let finishDispose = () => {};
		const disposeFinished = new Promise<void>((resolve) => {
			finishDispose = resolve;
		});
		vi.mocked(started.runtimeHost.dispose).mockImplementation(() => disposeFinished);
		return { ...started, exitSpy, finishDispose };
	}

	it("lets a shutdown started by stdin EOF finish when one SIGTERM follows", async () => {
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => assert.equal(vi.mocked(runtimeHost.dispose).mock.calls.length, 1));
			// Without a listener, a real SIGTERM would kill the process mid-dispose.
			assert.equal(process.listenerCount("SIGTERM"), 1);
			process.emit("SIGTERM");
			await sleep(10);
			assert.equal(exitSpy.mock.calls.length, 0);

			finishDispose();
			await vi.waitFor(() => assert.deepEqual(exitSpy.mock.calls, [[0]]));
			assert.equal(exitSpy.mock.calls.length, 1);
		} finally {
			await cleanup();
		}
	});

	it("lets a shutdown started by SIGTERM finish when stdin EOF follows", async () => {
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.emit("SIGTERM");
			await vi.waitFor(() => assert.equal(vi.mocked(runtimeHost.dispose).mock.calls.length, 1));
			process.stdin.emit("end");
			await sleep(10);
			assert.equal(exitSpy.mock.calls.length, 0);

			finishDispose();
			await vi.waitFor(() => assert.deepEqual(exitSpy.mock.calls, [[143]]));
			assert.equal(exitSpy.mock.calls.length, 1);
			assert.equal(vi.mocked(runtimeHost.dispose).mock.calls.length, 1);
		} finally {
			await cleanup();
		}
	});

	it("exits at once on a repeated signal during shutdown", async () => {
		const { runtimeHost, exitSpy, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => assert.equal(vi.mocked(runtimeHost.dispose).mock.calls.length, 1));
			process.emit("SIGTERM");
			process.emit("SIGTERM");
			assert.equal(exitSpy.mock.calls.length, 1);
			assert.deepEqual(exitSpy.mock.calls, [[143]]);
		} finally {
			await cleanup();
		}
	});
});
