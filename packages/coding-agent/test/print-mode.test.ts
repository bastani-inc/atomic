import assert from "node:assert/strict";
import type { ThinkingLevel } from "@bastani/atomic-agent-core";
import {
	type Api,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type ImageContent,
	type Model,
	type ToolResultMessage,
} from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent, AgentSessionEventListener, ExtensionBindings } from "../src/core/agent-session.ts";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { awaitBlueprintReady, holdToolsUntilBuilt } from "../src/core/resume/blueprint/barrier.ts";
import { createStructuredOutputTool } from "../src/core/tools/structured-output.ts";
import { noteUserMessageOrigin } from "../src/core/user-message-origin.ts";
import type { SessionShutdownEvent } from "../src/index.ts";
import { type PrintModeOptions, runPrintMode } from "../src/modes/print-mode.ts";

type EmitEvent = SessionShutdownEvent;

type FakeExtensionRunner = {
	hasHandlers: (eventType: string) => boolean;
	emit: ReturnType<typeof vi.fn<(event: EmitEvent) => Promise<void>>>;
};

type FakeMessage = AssistantMessage | CustomMessage | ToolResultMessage;

const MISSING_INPUT_ERROR = "WorkflowHeadlessCommandError: missing input";
const RUN_MISSING_ERROR = "WorkflowHeadlessCommandError: run missing";

type FakeSession = {
	sessionManager: { getHeader: () => object | undefined; getSessionId: () => string };
	agent: { waitForIdle: () => Promise<void> };
	_sealQueuedMessages: () => void;
	state: { messages: FakeMessage[] };
	extensionRunner: FakeExtensionRunner;
	bindExtensions: ReturnType<typeof vi.fn<(bindings: ExtensionBindings) => Promise<void>>>;
	subscribe: ReturnType<typeof vi.fn<(listener: AgentSessionEventListener) => () => void>>;
	emitEvent: (event: AgentSessionEvent) => void;
	getToolDefinition: ReturnType<typeof vi.fn<(name: string) => { structuredOutput?: true } | undefined>>;
	prompt: ReturnType<typeof vi.fn<(text: string, options?: { images?: ImageContent[] }) => Promise<void>>>;
	getPersistenceFailure: () => undefined;
	reload: ReturnType<typeof vi.fn<() => Promise<void>>>;
};

type FakeRuntimeHost = {
	session: FakeSession;
	newSession: ReturnType<typeof vi.fn>;
	fork: ReturnType<typeof vi.fn>;
	switchSession: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	setRebindSession: ReturnType<typeof vi.fn>;
};

const inferenceModel: Model<Api> = {
	provider: "print-test",
	id: "chat",
	name: "Print test chat",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 4096,
};

function inferenceContext(result: Record<string, boolean>): ExtensionContext {
	const streamSimple = () => {
		const stream = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "result", name: "structured_output", arguments: result }],
			api: inferenceModel.api,
			provider: inferenceModel.provider,
			model: inferenceModel.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		stream.push({ type: "done", reason: "toolUse", message });
		return stream;
	};
	return {
		model: inferenceModel,
		modelRegistry: { getAll: () => [inferenceModel], streamSimple },
	} as unknown as ExtensionContext;
}

const inferenceArgs = { instructions: "Return the final decision.", state: { task: "Decide." } };

function createAssistantMessage(options?: {
	text?: string;
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: options?.text ? [{ type: "text", text: options.text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? "stop",
		errorMessage: options?.errorMessage,
		timestamp: Date.now(),
	};
}

function createCustomMessage(options?: { content?: CustomMessage["content"]; display?: boolean }): CustomMessage {
	return {
		role: "custom",
		customType: "test:custom",
		content: options?.content ?? "custom done",
		display: options?.display ?? true,
		timestamp: Date.now(),
	};
}

function createToolResultMessage(options: {
	toolCallId: string;
	toolName: string;
	text?: string;
	content?: ToolResultMessage["content"];
	details?: unknown;
	isError?: boolean;
}): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: options.toolCallId,
		toolName: options.toolName,
		content: options.content ?? (options.text === undefined ? [] : [{ type: "text", text: options.text }]),
		...(options.details === undefined ? {} : { details: options.details }),
		isError: options.isError ?? false,
		timestamp: Date.now(),
	};
}

function createRuntimeHost(
	initialMessage: FakeMessage,
	options: { structuredOutputTools?: readonly string[] } = {},
): FakeRuntimeHost {
	const extensionRunner: FakeExtensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_shutdown",
		emit: vi.fn(async () => {}),
	};

	const state = { messages: [initialMessage] };
	const structuredOutputTools = new Set(options.structuredOutputTools ?? []);
	const eventListeners: AgentSessionEventListener[] = [];

	const session: FakeSession = {
		sessionManager: { getHeader: () => undefined, getSessionId: () => "print-session" },
		agent: { waitForIdle: async () => {} },
		_sealQueuedMessages: () => {},
		state,
		extensionRunner,
		bindExtensions: vi.fn(async (_bindings: ExtensionBindings) => {}),
		subscribe: vi.fn((listener: AgentSessionEventListener) => {
			eventListeners.push(listener);
			return () => {
				const index = eventListeners.indexOf(listener);
				if (index !== -1) eventListeners.splice(index, 1);
			};
		}),
		emitEvent: (event: AgentSessionEvent) => {
			for (const listener of [...eventListeners]) listener(event);
		},
		getToolDefinition: vi.fn((name: string) =>
			structuredOutputTools.has(name) ? { structuredOutput: true } : undefined,
		),
		prompt: vi.fn(async (_text: string, _options?: { images?: ImageContent[] }) => {}),
		getPersistenceFailure: () => undefined,
		reload: vi.fn(async () => {}),
	};

	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

/** Shows a run of the agent that shows `messages`; `between` runs after each of them is shown. */
function showRun(session: FakeSession, messages: readonly object[], between?: (message: object) => void): void {
	session.emitEvent({ type: "agent_start" } as AgentSessionEvent);
	for (const message of messages) {
		session.emitEvent({ type: "message_start", message } as AgentSessionEvent);
		session.emitEvent({ type: "message_end", message } as AgentSessionEvent);
		between?.(message);
	}
	session.emitEvent({ type: "agent_end", messages } as AgentSessionEvent);
}

/**
 * Shows a run that took the prompt `text`, sent with `options`: the prompt's message, marked as the prompt's the way
 * the session marks it, then `messages`.
 */
function showPromptRun(
	session: FakeSession,
	text: string,
	options: unknown,
	messages: readonly object[],
	between?: (message: object) => void,
): void {
	const prompt = { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
	const origin = (options as { originSendId?: string } | undefined)?.originSendId;
	if (origin !== undefined) noteUserMessageOrigin(prompt, origin);
	showRun(session, [prompt, ...messages], between);
}

function captureStdout(): string[] {
	const stdoutChunks: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(
		(
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		): boolean => {
			stdoutChunks.push(String(chunk));
			if (typeof encodingOrCallback === "function") {
				encodingOrCallback();
			} else {
				callback?.();
			}
			return true;
		},
	);
	return stdoutChunks;
}

async function runPrintModeWithFakeHost(runtimeHost: FakeRuntimeHost, options: PrintModeOptions): Promise<number> {
	return runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], options);
}

function emitWorkflowCommandError(bindings: ExtensionBindings | undefined, error: string): void {
	bindings?.onError?.({
		extensionPath: "command:workflow",
		event: "command",
		error,
	});
}

function emitLifecycleExtensionError(bindings: ExtensionBindings | undefined, error: string): void {
	bindings?.onError?.({
		extensionPath: "test-extension",
		event: "session_start",
		error,
	});
}

describe("runPrintMode", () => {
	it("shows Claude tool progress on stderr without mixing it into the printed answer (#6776)", async () => {
		const progress: AssistantMessage = {
			...createAssistantMessage({ stopReason: "toolUse" }),
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-opus-5-5",
			content: [
				{ type: "thinking", thinking: "Private reasoning" },
				{ type: "text", text: "I’ll compare the files.", anthropicProgressSignature: "signed-update" },
				{ type: "toolCall", id: "toolu_compare", name: "compare", arguments: {} },
			],
		};
		const final = createAssistantMessage({ text: "The files match." });
		const runtimeHost = createRuntimeHost(progress);
		const stdoutChunks = captureStdout();
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		let beforeFinal: unknown;
		runtimeHost.session.prompt.mockImplementation(async (text, options) => {
			runtimeHost.session.state.messages.push(final);
			showPromptRun(runtimeHost.session, text, options, [progress, final], (message) => {
				if (message === progress) beforeFinal = stderr.mock.calls.slice();
			});
		});

		assert.equal(await runPrintModeWithFakeHost(runtimeHost, { mode: "text", initialMessage: "compare" }), 0);
		assert.equal(stdoutChunks.join(""), "The files match.\n");
		assert.deepEqual(beforeFinal, [["I’ll compare the files."]]);
		assert.deepEqual(stderr.mock.calls, [["I’ll compare the files."]]);
	});

	it("preserves partial output and exits non-zero on truncation (#10799)", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "partial", stopReason: "length" }));
		const stdoutChunks = captureStdout();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintModeWithFakeHost(runtimeHost, { mode: "text" });

		assert.equal(exitCode, 1);
		assert.equal(stdoutChunks.join(""), "partial\n");
		assert.deepEqual(errorSpy.mock.calls, [["Response was truncated: the model reached its output token limit."]]);
	});

	for (const [label, final, expectedExit, expectedStdout, expectedError] of [
		["the answer", createAssistantMessage({ text: "final answer" }), 0, "final answer\n", undefined],
		[
			"the failure",
			createAssistantMessage({ stopReason: "error", errorMessage: "Request authentication timed out" }),
			1,
			"",
			"Model openai/gpt-4o-mini failed: Request authentication timed out",
		],
	] as const) {
		it(`reports ${label} of the last turn, not the Context cleared message, when compaction ran after it`, async () => {
			const boundary: CustomMessage = {
				role: "custom",
				customType: "compaction",
				content: [{ type: "text", text: "Context cleared. Your earlier conversation is in history." }],
				display: true,
				timestamp: Date.now(),
			};
			const runtimeHost = createRuntimeHost(boundary);
			Object.assign(runtimeHost.session.sessionManager, {
				getBranch: () => [
					{ type: "message", id: "u", parentId: null, timestamp: "", message: { role: "user", content: "hi" } },
					{ type: "message", id: "a", parentId: "u", timestamp: "", message: final },
					{ type: "compaction", id: "b", parentId: "a", timestamp: "", summary: "Context cleared." },
				],
			});
			const stdoutChunks = captureStdout();
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			const exitCode = await runPrintModeWithFakeHost(runtimeHost, { mode: "text", initialMessage: "hi" });

			assert.equal(exitCode, expectedExit);
			assert.equal(stdoutChunks.join(""), expectedStdout);
			assert.deepEqual(errorSpy.mock.calls, expectedError === undefined ? [] : [[expectedError]]);
		});
	}

	it("reports truncation despite a trailing hidden custom notification", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "partial", stopReason: "length" }));
		runtimeHost.session.prompt.mockImplementation(async () => {
			runtimeHost.session.state.messages.push(createCustomMessage({ content: "notification", display: false }));
		});
		const stdoutChunks = captureStdout();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintModeWithFakeHost(runtimeHost, { mode: "text", initialMessage: "hello" });

		assert.equal(exitCode, 1);
		assert.equal(stdoutChunks.join(""), "");
		assert.deepEqual(errorSpy.mock.calls, [["Response was truncated: the model reached its output token limit."]]);
	});

	it("prints its prompts' answer only after a turn that was still being prepared when they ended has run", async () => {
		const answer = createAssistantMessage({ text: "the answer" });
		const runtimeHost = createRuntimeHost(answer);
		runtimeHost.session.prompt.mockImplementation(async (text, options) => {
			showPromptRun(runtimeHost.session, text, options, [answer]);
		});
		// A late message's turn is saving its card: the agent is idle, but the session is about to start that turn.
		let preparing = true;
		Object.defineProperty(runtimeHost.session, "isStreaming", { get: () => preparing, configurable: true });
		const held: string[] = [];
		runtimeHost.session._sealQueuedMessages = () => {
			held.push("input held");
		};
		const stdoutChunks = captureStdout();

		const run = runPrintModeWithFakeHost(runtimeHost, { mode: "text", initialMessage: "What is the answer?" });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(held, ["input held"], "the run holds new input once its prompts are done");
		assert.equal(stdoutChunks.join(""), "", "nothing is printed while a turn is still being prepared");

		// That turn was started by a message on its own, made at the same moment: its reply answers that message, not the
		// run's prompts.
		const notice = createCustomMessage({ content: "a task finished", display: true });
		const reply = { ...createAssistantMessage({ text: "the reply in that turn" }), timestamp: answer.timestamp };
		runtimeHost.session.state.messages.push(notice, reply);
		showRun(runtimeHost.session, [notice, reply]);
		preparing = false;
		assert.equal(await run, 0);
		assert.equal(stdoutChunks.join(""), "the answer\n");
	});

	it("prints the answer, then waits for the resumed session's blueprint build before it ends (#4748)", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const stdoutChunks = captureStdout();
		const build = Promise.withResolvers<string | undefined>();
		holdToolsUntilBuilt("print-session", build.promise);
		let exited = false;
		const running = runPrintModeWithFakeHost(runtimeHost, { mode: "text", initialMessage: "hello" }).then((code) => {
			exited = true;
			return code;
		});
		await vi.waitFor(() => assert.equal(stdoutChunks.join(""), "done\n"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(exited, false, "the run waits for the build");
		assert.equal(runtimeHost.dispose.mock.calls.length, 0, "the session stays open while the build runs");
		build.resolve("built");
		assert.equal(await running, 0);
		assert.equal(runtimeHost.dispose.mock.calls.length, 1);
		assert.equal(await awaitBlueprintReady("print-session"), "built", "the report is left for a later tool");
	});

	it("emits session_shutdown in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc" }];

		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "Say done",
			initialImages: images,
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("Say done", { images, originSendId: expect.any(String) });
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("prints service tier warnings to stderr in text mode without touching stdout (#3529)", async () => {
		const message = createAssistantMessage({ text: "done" });
		message.diagnostics = [
			{
				type: "service_tier_unavailable",
				timestamp: 1,
				details: {
					severity: "warning",
					message: "ultrafast isn't available for gpt-5.6-sol on this account; ran at default",
				},
			},
		];
		const runtimeHost = createRuntimeHost(message);
		runtimeHost.session.prompt.mockImplementation(async (text, options) => {
			showPromptRun(runtimeHost.session, text, options, [message]);
		});
		const stdoutChunks = captureStdout();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintModeWithFakeHost(runtimeHost, { mode: "text", initialMessage: "hi" });

		assert.equal(exitCode, 0);
		assert.deepEqual(errorSpy.mock.calls, [
			["Warning: ultrafast isn't available for gpt-5.6-sol on this account; ran at default"],
		]);
		assert.equal(stdoutChunks.join(""), "done\n");
	});

	it("emits session_shutdown in json mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;

		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("hello", { originSendId: expect.any(String) });
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("issue #1156: prints final displayable workflow custom message content in text mode", async () => {
		const runtimeHost = createRuntimeHost(createCustomMessage({ content: "workflow completed\nresult: ok" }));
		const stdoutChunks = captureStdout();

		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
		});

		expect(exitCode).toBe(0);
		expect(stdoutChunks.join("")).toBe("workflow completed\nresult: ok\n");
		expect(runtimeHost.session.extensionRunner.emit).toHaveBeenCalledWith({
			type: "session_shutdown",
			reason: "quit",
		});
	});

	it("prints trailing terminating structured_output tool-result content in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "stale" }), {
			structuredOutputTools: ["structured_output"],
		});
		const { session } = runtimeHost;
		const stdoutChunks = captureStdout();
		const finalJson = '{\n  "ok": true\n}';
		const structuredOutputTool = createStructuredOutputTool({
			schema: Type.Object({ ok: Type.Boolean() }, { additionalProperties: false }),
		});
		const result = await structuredOutputTool.execute(
			"structured-call-1",
			inferenceArgs,
			undefined,
			undefined,
			inferenceContext({ ok: true }),
		);

		expect(result.content).toEqual([{ type: "text", text: finalJson }]);
		expect(result.details).toEqual({ ok: true });

		session.prompt.mockImplementation(async () => {
			session.emitEvent({
				type: "tool_execution_end",
				toolCallId: "structured-call-1",
				toolName: "structured_output",
				result,
				isError: false,
			});
			session.state.messages.push(
				createToolResultMessage({
					toolCallId: "structured-call-1",
					toolName: "structured_output",
					content: result.content,
					details: result.details,
				}),
			);
		});

		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "Return JSON with structured_output",
		});

		expect(exitCode).toBe(0);
		expect(stdoutChunks.join("")).toBe(`${finalJson}\n`);
		expect(stdoutChunks.join("")).not.toContain("stale");
	});

	it("prints trailing terminating custom-named structured output tool-result content in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "stale" }), {
			structuredOutputTools: ["final_decision"],
		});
		const { session } = runtimeHost;
		const stdoutChunks = captureStdout();
		const finalJson = '{\n  "approved": true\n}';
		const structuredOutputTool = createStructuredOutputTool({
			name: "final_decision",
			schema: Type.Object({ approved: Type.Boolean() }, { additionalProperties: false }),
		});
		const result = await structuredOutputTool.execute(
			"custom-structured-call-1",
			inferenceArgs,
			undefined,
			undefined,
			inferenceContext({ approved: true }),
		);

		expect(result.content).toEqual([{ type: "text", text: finalJson }]);
		expect(result.details).toEqual({ approved: true });

		session.prompt.mockImplementation(async () => {
			session.emitEvent({
				type: "tool_execution_end",
				toolCallId: "custom-structured-call-1",
				toolName: "final_decision",
				result,
				isError: false,
			});
			session.state.messages.push(
				createToolResultMessage({
					toolCallId: "custom-structured-call-1",
					toolName: "final_decision",
					content: result.content,
					details: result.details,
				}),
			);
		});

		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "Return JSON with final_decision",
		});

		expect(exitCode).toBe(0);
		expect(stdoutChunks.join("")).toBe(`${finalJson}\n`);
		expect(stdoutChunks.join("")).not.toContain("stale");
	});

	it("does not print trailing structured_output tool results without observed termination", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "stale" }), {
			structuredOutputTools: ["structured_output"],
		});
		const { session } = runtimeHost;
		const stdoutChunks = captureStdout();
		session.prompt.mockImplementation(async () => {
			session.emitEvent({
				type: "tool_execution_end",
				toolCallId: "structured-call-2",
				toolName: "structured_output",
				result: {
					content: [{ type: "text", text: "not final" }],
					details: { ok: false },
					terminate: false,
				},
				isError: false,
			});
			session.state.messages.push(
				createToolResultMessage({
					toolCallId: "structured-call-2",
					toolName: "structured_output",
					text: "not final",
				}),
			);
		});
		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "Return JSON with structured_output",
		});
		expect(exitCode).toBe(0);
		expect(stdoutChunks.join("")).toBe("");
	});
	it("does not print terminating tool results from unrelated tools in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "stale" }));
		const { session } = runtimeHost;
		const stdoutChunks = captureStdout();
		session.prompt.mockImplementation(async () => {
			session.emitEvent({
				type: "tool_execution_end",
				toolCallId: "ask-call-1",
				toolName: "ask_user_question",
				result: {
					content: [{ type: "text", text: "unrelated final" }],
					details: {},
					terminate: true,
				},
				isError: false,
			});
			session.state.messages.push(
				createToolResultMessage({
					toolCallId: "ask-call-1",
					toolName: "ask_user_question",
					text: "unrelated final",
				}),
			);
		});
		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "Ask a question",
		});
		expect(exitCode).toBe(0);
		expect(stdoutChunks.join("")).toBe("");
	});
	it("emits session_shutdown and returns non-zero on assistant error", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" }),
		);
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
		});
		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Model openai/gpt-4o-mini failed: provider failure");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});
	describe("the ran-on line (#4223)", () => {
		/** A session the run asked to use `openai/gpt-4o-mini`, whose prompt adds `added` to the transcript. */
		function hostWhosePromptAdds(
			added: FakeMessage,
			options: {
				fallback?: boolean;
				history?: FakeMessage;
				levels?: { from: ThinkingLevel; to: ThinkingLevel };
			} = {},
		) {
			const runtimeHost = createRuntimeHost(options.history ?? createCustomMessage());
			const session = runtimeHost.session as FakeSession & {
				model?: { provider: string; id: string; reasoning?: boolean };
				thinkingLevel?: ThinkingLevel;
			};
			session.model = { provider: "openai", id: "gpt-4o-mini", ...(options.levels ? { reasoning: true } : {}) };
			if (options.levels) session.thinkingLevel = options.levels.from;
			runtimeHost.session.prompt.mockImplementation(async () => {
				if (options.fallback) {
					runtimeHost.session.emitEvent({
						type: "model_fallback_start",
						from: "openai/gpt-4o-mini",
						to: "anthropic/claude-opus-4-8",
						...(options.levels
							? { fromThinkingLevel: options.levels.from, toThinkingLevel: options.levels.to }
							: {}),
						reason: "503 Service Unavailable",
						attempt: 1,
					});
				}
				runtimeHost.session.state.messages.push(added);
			});
			return runtimeHost;
		}
		const fromOtherModel = (): AssistantMessage => ({
			...createAssistantMessage({ text: "done" }),
			provider: "anthropic",
			model: "claude-opus-4-8",
		});
		const ranOnLines = (errorSpy: { mock: { calls: unknown[][] } }) =>
			errorSpy.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith("Model: ran on"));

		it("names both models after a fallback (#4223)", async () => {
			captureStdout();
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			await runPrintModeWithFakeHost(hostWhosePromptAdds(fromOtherModel(), { fallback: true }), {
				mode: "text",
				initialMessage: "hi",
			});

			assert.deepEqual(ranOnLines(errorSpy), [
				"Model: ran on anthropic/claude-opus-4-8, not the requested openai/gpt-4o-mini.",
			]);
		});

		it("shows each model's level in the fallback and ran-on lines (#4269)", async () => {
			captureStdout();
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			await runPrintModeWithFakeHost(
				hostWhosePromptAdds(fromOtherModel(), { fallback: true, levels: { from: "high", to: "medium" } }),
				{ mode: "text", initialMessage: "hi" },
			);

			const lines = errorSpy.mock.calls.map(([line]) => String(line));
			assert.ok(
				lines.includes(
					"Model fallback: openai/gpt-4o-mini  high failed, continuing on anthropic/claude-opus-4-8  medium: 503 Service Unavailable",
				),
				lines.join("\n"),
			);
			assert.deepEqual(ranOnLines(errorSpy), [
				"Model: ran on anthropic/claude-opus-4-8  medium, not the requested openai/gpt-4o-mini  high.",
			]);
		});

		it("is not printed for a model switch that was no fallback (#4223)", async () => {
			captureStdout();
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

			await runPrintModeWithFakeHost(hostWhosePromptAdds(fromOtherModel()), { mode: "text", initialMessage: "hi" });

			assert.deepEqual(ranOnLines(errorSpy), []);
		});

		it("does not judge an earlier run's answer when this run added none (#4223)", async () => {
			captureStdout();
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const runtimeHost = hostWhosePromptAdds(createCustomMessage(), { fallback: true, history: fromOtherModel() });

			await runPrintModeWithFakeHost(runtimeHost, { mode: "text", initialMessage: "hi" });

			assert.deepEqual(ranOnLines(errorSpy), []);
		});
	});
	it("issue #1156: command-originated extension errors exit non-zero and suppress stale assistant output", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		let bindings: ExtensionBindings | undefined;
		session.bindExtensions.mockImplementation(async (nextBindings: ExtensionBindings) => {
			bindings = nextBindings;
		});
		session.prompt.mockImplementation(async () => {
			emitWorkflowCommandError(bindings, MISSING_INPUT_ERROR);
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const stdoutChunks = captureStdout();
		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "/workflow approval-required",
		});
		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(`Extension error (command:workflow): ${MISSING_INPUT_ERROR}`);
		expect(stdoutChunks.join("")).toBe("");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});
	it("keeps zero exit code and final output for non-command extension errors", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		let bindings: ExtensionBindings | undefined;
		session.bindExtensions.mockImplementation(async (nextBindings: ExtensionBindings) => {
			bindings = nextBindings;
		});
		session.prompt.mockImplementation(async () => {
			emitLifecycleExtensionError(bindings, "transient extension failure");
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const stdoutChunks = captureStdout();
		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "hello",
		});
		expect(exitCode).toBe(0);
		expect(errorSpy).toHaveBeenCalledWith("Extension error (test-extension): transient extension failure");
		expect(stdoutChunks.join("")).toBe("done\n");
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});
	it("prints later successful custom output after earlier command errors while keeping non-zero exit", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "stale answer" }));
		const { session } = runtimeHost;
		let bindings: ExtensionBindings | undefined;
		session.bindExtensions.mockImplementation(async (nextBindings: ExtensionBindings) => {
			bindings = nextBindings;
		});
		session.prompt.mockImplementation(async (text: string) => {
			if (text === "/workflow approval-required") {
				emitWorkflowCommandError(bindings, MISSING_INPUT_ERROR);
				return;
			}
			session.state.messages.push(createCustomMessage({ content: "later workflow completed" }));
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const stdoutChunks = captureStdout();
		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "/workflow approval-required",
			messages: ["write a normal answer"],
		});
		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(`Extension error (command:workflow): ${MISSING_INPUT_ERROR}`);
		expect(stdoutChunks.join("")).toBe("later workflow completed\n");
		expect(stdoutChunks.join("")).not.toContain("stale answer");
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});
	it("issue #1156: command-originated extension errors suppress stale custom output", async () => {
		const runtimeHost = createRuntimeHost(createCustomMessage({ content: "stale workflow result" }));
		const { session } = runtimeHost;
		let bindings: ExtensionBindings | undefined;
		session.bindExtensions.mockImplementation(async (nextBindings: ExtensionBindings) => {
			bindings = nextBindings;
		});
		session.prompt.mockImplementation(async () => {
			emitWorkflowCommandError(bindings, RUN_MISSING_ERROR);
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const stdoutChunks = captureStdout();
		const exitCode = await runPrintModeWithFakeHost(runtimeHost, {
			mode: "text",
			initialMessage: "/workflow status definitely-missing",
		});
		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(`Extension error (command:workflow): ${RUN_MISSING_ERROR}`);
		expect(stdoutChunks.join("")).toBe("");
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("waits for the final disposal when SIGTERM arrives during it, and exits on a repeated SIGTERM", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		let finishDispose = () => {};
		runtimeHost.dispose.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					finishDispose = resolve;
				}),
		);
		const listenersBefore = process.listenerCount("SIGTERM");

		const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
		});
		await vi.waitFor(() => assert.equal(runtimeHost.dispose.mock.calls.length, 1));
		assert.equal(process.listenerCount("SIGTERM"), listenersBefore + 1);

		process.emit("SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(exitSpy.mock.calls.length, 0);
		assert.equal(runtimeHost.dispose.mock.calls.length, 1);

		process.emit("SIGTERM");
		assert.deepEqual(exitSpy.mock.calls, [[143]]);

		finishDispose();
		await run;
		assert.equal(process.listenerCount("SIGTERM"), listenersBefore);
	});
});

describe("runPrintMode signals (#4748)", () => {
	for (const [signal, code] of [
		["SIGINT", 130],
		["SIGTERM", 143],
		...(process.platform === "win32" ? [] : ([["SIGHUP", 129]] as const)),
	] as const) {
		it(`${signal} disposes the runtime, stopping a build behind the first turn, and exits ${code}`, async () => {
			const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
			const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
			captureStdout();
			const build = Promise.withResolvers<string | undefined>();
			holdToolsUntilBuilt("print-session", build.promise);
			const run = runPrintModeWithFakeHost(runtimeHost, { mode: "text", initialMessage: "hello" });
			await new Promise((resolve) => setTimeout(resolve, 20));
			process.emit(signal);
			await vi.waitFor(() => assert.deepEqual(exitSpy.mock.calls, [[code]]));
			assert.equal(runtimeHost.dispose.mock.calls.length, 1);
			build.resolve(undefined);
			await run;
			await awaitBlueprintReady("print-session");
		});
	}
});
