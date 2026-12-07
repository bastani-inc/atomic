/** `atomic -p` starts nothing after it printed its answer: a message that arrives then is kept for a resume. */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import type { ExtensionAPI } from "../src/core/extensions/index.js";
import { SessionManager } from "../src/core/session-manager.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { createHarness, type Harness } from "./suite/harness.js";

const harnesses: Harness[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
});

test("a message that arrives after a print run printed its answer starts no turn and is kept for a resume", async () => {
	let extension!: ExtensionAPI;
	const harness = await createHarness({
		extensionFactories: [
			(atomic) => {
				extension = atomic;
			},
		],
	});
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("the answer"), fauxAssistantMessage("a reply to the late message")]);
	// The message arrives the way Intercom delivers one: saved as a card, and asking for a turn.
	let late: Promise<void> | undefined;
	const stdout: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(
		(
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		): boolean => {
			stdout.push(String(chunk));
			late ??= Promise.resolve(
				extension.sendMessage(
					{ customType: "late-message", content: "Are you still there?", display: true },
					{ triggerTurn: true, persistWhenStreaming: true, stageAdmissionKey: "late:1" },
				),
			);
			if (typeof encodingOrCallback === "function") encodingOrCallback();
			else callback?.();
			return true;
		},
	);
	vi.spyOn(console, "error").mockImplementation(() => {});
	const runtime = {
		session: harness.session,
		setRebindSession: () => {},
		// The run closes its session only once the late message was taken, so a turn it started would have begun.
		dispose: async () => {
			await late;
			await harness.session.dispose();
		},
	} as unknown as AgentSessionRuntime;

	const exitCode = await runPrintMode(runtime, { mode: "text", initialMessage: "What is the answer?" });

	assert.equal(exitCode, 0);
	assert.equal(stdout.join(""), "the answer\n");
	assert.ok(late, "the late message was sent after the answer was printed");
	assert.equal(harness.getPendingResponseCount(), 1, "no turn started for the late message");
	assert.ok(
		JSON.stringify(harness.sessionManager.getEntries()).includes("Are you still there?"),
		"the late message is saved with the session",
	);
});

test("an interrupt requested just before a print run's prompts ended starts no turn after the answer is printed", async () => {
	let extension!: ExtensionAPI;
	const harness = await createHarness({
		extensionFactories: [
			(atomic) => {
				extension = atomic;
			},
		],
	});
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("the answer"), fauxAssistantMessage("a reply to the interrupt")]);
	const session = harness.session as unknown as {
		prompt: (text: string, options?: object) => Promise<void>;
		_compactBeforeContinuation: (messages: Array<{ customType?: string }>) => Promise<void>;
		readonly _queuedMessagesSealed: boolean;
	};
	// The interrupt passes its first checks, then waits while its context is checked for clearing until the run, its
	// prompts done, has held its queue.
	const checking = Promise.withResolvers<void>();
	const compactBefore = session._compactBeforeContinuation.bind(session);
	vi.spyOn(session, "_compactBeforeContinuation").mockImplementation(async (messages) => {
		if (messages.some((message) => message.customType === "late-interrupt")) {
			checking.resolve();
			while (!session._queuedMessagesSealed) await new Promise((resolve) => setTimeout(resolve, 5));
		}
		return compactBefore(messages);
	});
	const prompt = session.prompt.bind(session);
	let interrupt: Promise<void> | undefined;
	vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
		await prompt(text, options);
		interrupt = Promise.resolve(
			extension.sendMessage(
				{ customType: "late-interrupt", content: "Stop and look at this", display: true },
				{ triggerTurn: true, deliverAs: "interrupt" },
			),
		);
		await checking.promise;
	});
	const stdout: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(
		(
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		): boolean => {
			stdout.push(String(chunk));
			if (typeof encodingOrCallback === "function") encodingOrCallback();
			else callback?.();
			return true;
		},
	);
	vi.spyOn(console, "error").mockImplementation(() => {});
	const runtime = {
		session: harness.session,
		setRebindSession: () => {},
		dispose: () => harness.session.dispose(),
	} as unknown as AgentSessionRuntime;

	const exitCode = await runPrintMode(runtime, { mode: "text", initialMessage: "What is the answer?" });

	assert.equal(exitCode, 0);
	assert.equal(stdout.join(""), "the answer\n");
	await interrupt;
	assert.equal(harness.getPendingResponseCount(), 1, "no turn started for the interrupt");
});

test("an interrupt its sender asked to keep is saved with the session when a print run holds it", async () => {
	const directory = await mkdtemp(join(tmpdir(), "print-held-interrupt-"));
	const manager = await SessionManager.create(directory, directory);
	let extension!: ExtensionAPI;
	const harness = await createHarness({
		sessionManager: manager,
		extensionFactories: [
			(atomic) => {
				extension = atomic;
			},
		],
	});
	harnesses.push(harness);
	try {
		harness.setResponses([fauxAssistantMessage("the answer"), fauxAssistantMessage("a reply to the interrupt")]);
		const session = harness.session as unknown as {
			prompt: (text: string, options?: object) => Promise<void>;
			_compactBeforeContinuation: (messages: Array<{ customType?: string }>) => Promise<void>;
			readonly _queuedMessagesSealed: boolean;
		};
		const checking = Promise.withResolvers<void>();
		const compactBefore = session._compactBeforeContinuation.bind(session);
		vi.spyOn(session, "_compactBeforeContinuation").mockImplementation(async (messages) => {
			if (messages.some((message) => message.customType === "late-interrupt")) {
				checking.resolve();
				while (!session._queuedMessagesSealed) await new Promise((resolve) => setTimeout(resolve, 5));
			}
			return compactBefore(messages);
		});
		const prompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
			await prompt(text, options);
			void Promise.resolve(
				extension.sendMessage(
					{ customType: "late-interrupt", content: "Keep this notice", display: true },
					{
						triggerTurn: true,
						deliverAs: "interrupt",
						persistWhenStreaming: true,
						stageAdmissionKey: "late-interrupt:1",
					},
				),
			).catch(() => {});
			await checking.promise;
		});
		const stdout: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(
			(
				chunk: string | Uint8Array,
				encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
				callback?: (error?: Error | null) => void,
			): boolean => {
				stdout.push(String(chunk));
				if (typeof encodingOrCallback === "function") encodingOrCallback();
				else callback?.();
				return true;
			},
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const runtime = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: () => harness.session.dispose(),
		} as unknown as AgentSessionRuntime;

		assert.equal(await runPrintMode(runtime, { mode: "text", initialMessage: "What is the answer?" }), 0);

		assert.equal(stdout.join(""), "the answer\n");
		assert.equal(
			harness.getPendingResponseCount(),
			1,
			"no turn started for the interrupt after the answer was printed",
		);
		const reopened = await SessionManager.open(manager.getSessionStore(), manager.getSessionId());
		assert.ok(
			JSON.stringify(reopened.getEntries()).includes("Keep this notice"),
			"the held interrupt is kept for a resume",
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a task heartbeat that arrives after a print run printed its answer does not start a turn", async () => {
	const harness = await createHarness();
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("the answer"), fauxAssistantMessage("a reply to the heartbeat")]);
	let heartbeat: Promise<void> | undefined;
	const stdout: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(
		(
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		): boolean => {
			stdout.push(String(chunk));
			// A heartbeat asks to wake an idle chat, as a background task's heartbeat does.
			heartbeat ??= harness.session.sendCustomMessage(
				{ customType: "task-heartbeat", content: "the background task is still running", display: true },
				{ triggerTurn: true, deliverAs: "steer", persistWhenStreaming: true, wakeIdleSession: true },
			);
			if (typeof encodingOrCallback === "function") encodingOrCallback();
			else callback?.();
			return true;
		},
	);
	vi.spyOn(console, "error").mockImplementation(() => {});
	const runtime = {
		session: harness.session,
		setRebindSession: () => {},
		dispose: async () => {
			await heartbeat;
			await harness.session.agent.waitForIdle();
			await harness.session.dispose();
		},
	} as unknown as AgentSessionRuntime;

	assert.equal(await runPrintMode(runtime, { mode: "text", initialMessage: "What is the answer?" }), 0);

	assert.equal(stdout.join(""), "the answer\n");
	assert.ok(heartbeat, "the heartbeat arrived after the answer was printed");
	assert.equal(harness.getPendingResponseCount(), 1, "the heartbeat started no turn");
});

test("a print run's held queue stays held against a resume that was already waiting when it was sealed", async () => {
	const harness = await createHarness();
	harnesses.push(harness);
	const session = harness.session as unknown as {
		pauseQueuedMessages(): void;
		resumeQueuedMessages(): Promise<boolean>;
		_sealQueuedMessages(): void;
		_queuedMessagesPauseAbortBoundary: Promise<void> | undefined;
		readonly queuedMessagesPaused: boolean;
	};
	// An interrupted chat's pause: its resume waits for the interrupted turn's abort to settle.
	session.pauseQueuedMessages();
	const abortSettled = Promise.withResolvers<void>();
	session._queuedMessagesPauseAbortBoundary = abortSettled.promise;
	const resumed = session.resumeQueuedMessages();
	session._sealQueuedMessages();
	abortSettled.resolve();

	assert.equal(await resumed, false);
	assert.equal(session.queuedMessagesPaused, true, "the waiting resume did not release the sealed queue");
});

test("a print run prints its answer even when a held interrupt compacts the session's context after its prompts", async () => {
	let extension!: ExtensionAPI;
	const harness = await createHarness({
		models: [{ id: "big", contextWindow: 1_000_000, maxTokens: 32_000 }],
		settings: { compaction: { enabled: true, reserveTokens: 16_384 }, retry: { enabled: false } },
		extensionFactories: [
			(atomic) => {
				extension = atomic;
			},
		],
	});
	harnesses.push(harness);
	harness.setResponses([
		fauxAssistantMessage("the warm-up answer"),
		fauxAssistantMessage("the final answer"),
		fauxAssistantMessage("a reply to the interrupt"),
	]);
	const session = harness.session as unknown as {
		prompt: (text: string, options?: object) => Promise<void>;
		_compactBeforeContinuation: (messages: Array<{ customType?: string }>) => Promise<void>;
		readonly _queuedMessagesSealed: boolean;
		readonly state: { readonly messages: readonly object[] };
	};
	// The interrupt arrives once the long prompt is answered, and its context check runs after the run held its queue:
	// with a context over the threshold, that check compacts the session, and the held card is saved after it.
	const checking = Promise.withResolvers<void>();
	const compactBefore = session._compactBeforeContinuation.bind(session);
	vi.spyOn(session, "_compactBeforeContinuation").mockImplementation(async (messages) => {
		if (messages.some((message) => message.customType === "late-interrupt")) {
			checking.resolve();
			while (!session._queuedMessagesSealed) await new Promise((resolve) => setTimeout(resolve, 5));
		}
		return compactBefore(messages);
	});
	const prompt = session.prompt.bind(session);
	vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
		await prompt(text, options);
		if (!text.startsWith("long task")) return;
		void Promise.resolve(
			extension.sendMessage(
				{ customType: "late-interrupt", content: "this held card is not the answer", display: true },
				{
					triggerTurn: true,
					deliverAs: "interrupt",
					persistWhenStreaming: true,
					stageAdmissionKey: "late-interrupt:1",
				},
			),
		).catch(() => {});
		await checking.promise;
	});
	const stdout: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(
		(
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		): boolean => {
			stdout.push(String(chunk));
			if (typeof encodingOrCallback === "function") encodingOrCallback();
			else callback?.();
			return true;
		},
	);
	vi.spyOn(console, "error").mockImplementation(() => {});
	const runtime = {
		session: harness.session,
		setRebindSession: () => {},
		dispose: () => harness.session.dispose(),
	} as unknown as AgentSessionRuntime;

	const exitCode = await runPrintMode(runtime, {
		mode: "text",
		initialMessage: "short warm-up",
		messages: [`long task\n${"word ".repeat(787_000)}`],
	});

	assert.equal(exitCode, 0);
	assert.equal(
		harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction").length,
		1,
		"the held interrupt's context check compacted the session",
	);
	assert.equal(stdout.join(""), "the final answer\n");
	assert.equal(harness.getPendingResponseCount(), 1, "no turn started for the interrupt");
});

for (const mode of ["text", "json"] as const) {
	test(`a turn another message started just before a ${mode} print run held its queue is not taken as the run's answer`, async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } } });
		harnesses.push(harness);
		const session = harness.session as unknown as {
			prompt: (text: string, options?: object) => Promise<void>;
			sendCustomMessage: (
				message: { customType: string; content: string; display: boolean },
				options: { triggerTurn: boolean; deliverAs: "interrupt" },
			) => Promise<void>;
			_sealQueuedMessages(): void;
		};
		// The notice's turn is already streaming when the run's prompt is done: its message is in the session, and its
		// reply comes only after the run held its queue, as a model error.
		const lateStarted = Promise.withResolvers<void>();
		const lateReplies = Promise.withResolvers<void>();
		harness.setResponses([
			fauxAssistantMessage("answer to the prompt"),
			async () => {
				lateStarted.resolve();
				await lateReplies.promise;
				return fauxAssistantMessage([], { stopReason: "error", errorMessage: "provider failed on the late turn" });
			},
		]);
		let notice: Promise<void> | undefined;
		const prompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
			await prompt(text, options);
			notice = session.sendCustomMessage(
				{ customType: "notice", content: "a task finished", display: true },
				{ triggerTurn: true, deliverAs: "interrupt" },
			);
			await lateStarted.promise;
		});
		const seal = session._sealQueuedMessages.bind(session);
		vi.spyOn(session, "_sealQueuedMessages").mockImplementation(() => {
			seal();
			lateReplies.resolve();
		});
		const stdout: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(
			(
				chunk: string | Uint8Array,
				encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
				callback?: (error?: Error | null) => void,
			): boolean => {
				stdout.push(String(chunk));
				if (typeof encodingOrCallback === "function") encodingOrCallback();
				else callback?.();
				return true;
			},
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const runtime = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: () => harness.session.dispose(),
		} as unknown as AgentSessionRuntime;

		const exitCode = await runPrintMode(runtime, { mode, initialMessage: "do my task" });
		await notice;

		if (mode === "text") {
			assert.equal(stdout.join(""), "answer to the prompt\n", "the late turn is not the prompt's answer");
			assert.equal(exitCode, 0);
			return;
		}
		const replies = stdout
			.join("")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; message?: { role: string; stopReason?: string } })
			.filter((event) => event.type === "message_end" && event.message?.role === "assistant");
		assert.deepEqual(
			replies.map((event) => event.message?.stopReason),
			["stop", "error"],
		);
		assert.equal(exitCode, 1, "the JSON stream ended on a model error");
	});
}

for (const variant of ["the same timestamp", "a tool declaration first", "a compaction boundary after it"] as const) {
	test(`a turn another message started after the prompt's turn is not the answer, also with ${variant}`, async () => {
		const compacts = variant === "a compaction boundary after it";
		const harness = await createHarness(
			compacts
				? {
						initialActiveToolNames: [],
						models: [{ id: "big", contextWindow: 1_000_000, maxTokens: 32_000 }],
						settings: { compaction: { enabled: true, reserveTokens: 16_384 }, retry: { enabled: false } },
					}
				: { settings: { retry: { enabled: false } } },
		);
		harnesses.push(harness);
		const session = harness.session as unknown as {
			prompt: (text: string, options?: object) => Promise<void>;
			sendCustomMessage: (
				message: { customType: string; content: string; display: boolean },
				options: { triggerTurn: boolean; deliverAs: "interrupt" },
			) => Promise<void>;
			getActiveToolNames(): string[];
			setActiveToolsByName(names: string[]): void;
			_sealQueuedMessages(): void;
		};
		// Both replies carry the same provider timestamp unless a later one is asked for.
		const timestamp = 2000;
		const lateStarted = Promise.withResolvers<void>();
		const lateReplies = Promise.withResolvers<void>();
		harness.setResponses([
			...(compacts ? [fauxAssistantMessage("the warm-up answer", { timestamp: timestamp - 1 })] : []),
			fauxAssistantMessage("answer to the prompt", { timestamp }),
			async () => {
				lateStarted.resolve();
				await lateReplies.promise;
				return fauxAssistantMessage("answer to the notice", {
					timestamp: variant === "the same timestamp" ? timestamp : timestamp + 1,
				});
			},
		]);
		let notice: Promise<void> | undefined;
		const prompt = session.prompt.bind(session);
		vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
			await prompt(text, options);
			if (compacts && text === "a short warm-up") return;
			// The notice's turn then declares the tools removed since, before its message.
			if (variant === "a tool declaration first") session.setActiveToolsByName([]);
			notice = session.sendCustomMessage(
				{ customType: "notice", content: "a task finished", display: true },
				{ triggerTurn: true, deliverAs: "interrupt" },
			);
			await lateStarted.promise;
		});
		const seal = session._sealQueuedMessages.bind(session);
		vi.spyOn(session, "_sealQueuedMessages").mockImplementation(() => {
			seal();
			lateReplies.resolve();
		});
		const stdout: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(
			(
				chunk: string | Uint8Array,
				encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
				callback?: (error?: Error | null) => void,
			): boolean => {
				stdout.push(String(chunk));
				if (typeof encodingOrCallback === "function") encodingOrCallback();
				else callback?.();
				return true;
			},
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const runtime = {
			session: harness.session,
			setRebindSession: () => {},
			dispose: () => harness.session.dispose(),
		} as unknown as AgentSessionRuntime;

		const exitCode = await runPrintMode(runtime, {
			mode: "text",
			initialMessage: compacts ? "a short warm-up" : "do my task",
			...(compacts ? { messages: [`a long task\n${"word ".repeat(787_000)}`] } : {}),
		});
		await notice;

		const runs = harness.events.reduce<string[][]>((out, event) => {
			if (event.type === "agent_start") out.push([]);
			if (event.type === "message_start") out.at(-1)?.push(event.message.role);
			return out;
		}, []);
		const lastRun = runs.at(-1) ?? [];
		assert.deepEqual(
			lastRun.filter((role) => role !== "system"),
			["custom", "assistant"],
			"the notice started the last turn",
		);
		if (variant === "a tool declaration first") assert.equal(lastRun[0], "system", "a tool declaration came first");
		if (compacts) {
			assert.equal(
				harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction").length,
				1,
				"the session compacted after the prompt's turn",
			);
		}
		assert.equal(stdout.join(""), "answer to the prompt\n");
		assert.equal(exitCode, 0);
	});
}

function captureOutput(): { stdout: string[]; stderr: string[] } {
	const stdout: string[] = [];
	const stderr: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(
		(
			chunk: string | Uint8Array,
			encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
			callback?: (error?: Error | null) => void,
		): boolean => {
			stdout.push(String(chunk));
			if (typeof encodingOrCallback === "function") encodingOrCallback();
			else callback?.();
			return true;
		},
	);
	vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		stderr.push(args.map(String).join(" "));
	});
	return { stdout, stderr };
}

function printRuntime(harness: Harness): AgentSessionRuntime {
	return {
		session: harness.session,
		setRebindSession: () => {},
		dispose: () => harness.session.dispose(),
	} as unknown as AgentSessionRuntime;
}

test("a retry of the prompt's failed reply answers the prompt, also when it takes a message that arrived while it waited", async () => {
	const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 20 } } });
	harnesses.push(harness);
	harness.setResponses([
		fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded_error" }),
		fauxAssistantMessage("the answer after the retry"),
	]);
	// A task notice arrives while the retry waits: the retry's turn takes it before its reply.
	let notice: Promise<void> | undefined;
	harness.session.subscribe((event) => {
		if (event.type !== "auto_retry_start") return;
		notice = harness.session.sendCustomMessage(
			{ customType: "notice", content: "a task finished", display: true },
			{ triggerTurn: true, deliverAs: "steer" },
		);
	});
	const { stdout } = captureOutput();

	const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "do my task" });
	await notice;

	const runs = harness.events.reduce<string[][]>((out, event) => {
		if (event.type === "agent_start") out.push([]);
		if (event.type === "message_start") out.at(-1)?.push(event.message.role);
		return out;
	}, []);
	assert.deepEqual(
		runs.at(-1)?.filter((role) => role !== "system"),
		["custom", "assistant"],
		"the retry took the notice first",
	);
	assert.equal(stdout.join(""), "the answer after the retry\n");
	assert.equal(exitCode, 0);
});

test("a prompt whose reply failed fails the print run, though a turn a message started after it succeeded", async () => {
	const harness = await createHarness({ settings: { retry: { enabled: false } } });
	harnesses.push(harness);
	harness.setResponses([
		fauxAssistantMessage([], { stopReason: "error", errorMessage: "provider failed on the prompt" }),
		fauxAssistantMessage("answer to the notice"),
	]);
	const session = harness.session as unknown as {
		prompt: (text: string, options?: object) => Promise<void>;
	};
	let notice: Promise<void> | undefined;
	const prompt = session.prompt.bind(session);
	vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
		await prompt(text, options);
		notice = harness.session.sendCustomMessage(
			{ customType: "notice", content: "a task finished", display: true },
			{ triggerTurn: true, deliverAs: "interrupt" },
		);
		await notice;
	});
	const { stdout, stderr } = captureOutput();

	const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "do my task" });
	await harness.session.agent.waitForIdle();

	assert.ok(
		harness
			.eventsOfType("message_end")
			.some((event) => event.message.role === "assistant" && event.message.stopReason === "stop"),
		"the notice's turn replied",
	);
	assert.equal(stdout.join(""), "");
	assert.ok(
		stderr.some((line) => line.includes("provider failed on the prompt")),
		stderr.join("\n"),
	);
	assert.equal(exitCode, 1);
});

test("an interrupt that cancels the retry of the prompt's failed reply is not the answer", async () => {
	const harness = await createHarness({ settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 30_000 } } });
	harnesses.push(harness);
	const lateStarted = Promise.withResolvers<void>();
	harness.setResponses([
		fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded_error" }),
		async () => {
			lateStarted.resolve();
			return fauxAssistantMessage("answer to the interrupt");
		},
	]);
	// While the retry waits, an interrupt arrives: it calls the retry off and starts a turn of its own.
	let interrupt: Promise<void> | undefined;
	harness.session.subscribe((event) => {
		if (event.type !== "auto_retry_start") return;
		interrupt = harness.session.sendCustomMessage(
			{ customType: "notice", content: "a task finished", display: true },
			{ triggerTurn: true, deliverAs: "interrupt" },
		);
	});
	const session = harness.session as unknown as { prompt: (text: string, options?: object) => Promise<void> };
	const prompt = session.prompt.bind(session);
	vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
		await prompt(text, options);
		await lateStarted.promise;
	});
	const { stdout, stderr } = captureOutput();

	const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "do my task" });
	await interrupt;

	assert.ok(
		harness.eventsOfType("auto_retry_end").some((event) => !event.success && event.finalError === "Retry cancelled"),
		"the interrupt called the retry off",
	);
	assert.equal(stdout.join(""), "");
	assert.ok(
		stderr.some((line) => line.includes("overloaded_error")),
		stderr.join("\n"),
	);
	assert.equal(exitCode, 1);
});

test("a card another sender shows while the prompt is still being sent is not the answer", async () => {
	const harness = await createHarness({ settings: { retry: { enabled: false } } });
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("answer to the prompt")]);
	const session = harness.session as unknown as { prompt: (text: string, options?: object) => Promise<void> };
	const prompt = session.prompt.bind(session);
	vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
		await prompt(text, options);
		// The prompt's turn has ended, and the call has not returned yet: a card that starts no turn is shown.
		await harness.session.sendCustomMessage(
			{ customType: "intercom_message", content: "a card from another session", display: true },
			{ triggerTurn: false },
		);
	});
	const { stdout } = captureOutput();

	const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "do my task" });

	assert.ok(
		harness
			.eventsOfType("message_end")
			.some((event) => event.message.role === "custom" && event.message.customType === "intercom_message"),
		"the card was shown",
	);
	assert.equal(stdout.join(""), "answer to the prompt\n");
	assert.equal(exitCode, 0);
});

/**
 * A session whose input hook answers "local ping" itself, with a card or a batch of cards, and logs every other prompt
 * with a card.
 */
async function harnessWithInputHook(answer: "a card" | "a batch of cards" = "a card"): Promise<Harness> {
	const harness = await createHarness({
		settings: { retry: { enabled: false } },
		extensionFactories: [
			(atomic) => {
				atomic.on("input", async (event) => {
					if (event.text === "local ping") {
						if (answer === "a card") {
							await atomic.sendMessage({ customType: "local-ping", content: "local pong", display: true });
						} else {
							await atomic.sendMessages([
								{ customType: "local-ping-start", content: "local ping received", display: true },
								{ customType: "local-ping", content: "local pong", display: true },
							]);
						}
						return { action: "handled" };
					}
					await atomic.sendMessage({ customType: "input-log", content: "a prompt went out", display: true });
					return { action: "continue" };
				});
			},
		],
	});
	harnesses.push(harness);
	return harness;
}

for (const answer of ["a card", "a batch of cards"] as const) {
	test(`what an input hook sends while it handles the prompt itself is the answer: ${answer}`, async () => {
		const harness = await harnessWithInputHook(answer);
		const { stdout } = captureOutput();

		const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "local ping" });

		assert.equal(harness.eventsOfType("agent_start").length, 0, "the hook handled the prompt without a turn");
		assert.equal(stdout.join(""), "local pong\n");
		assert.equal(exitCode, 0);
	});
}

test("a card an input hook sends before the prompt's turn is not the answer", async () => {
	const harness = await harnessWithInputHook();
	harness.setResponses([fauxAssistantMessage("answer to the prompt")]);
	const { stdout } = captureOutput();

	const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "do my task" });

	assert.ok(
		harness.eventsOfType("message_end").some((event) => event.message.role === "custom"),
		"the hook's card was shown",
	);
	assert.equal(stdout.join(""), "answer to the prompt\n");
	assert.equal(exitCode, 0);
});

test("a card a timer the input hook left running sends after the hook settled is not the answer", async () => {
	let later: Promise<void> | undefined;
	const harness = await createHarness({
		settings: { retry: { enabled: false } },
		extensionFactories: [
			(atomic) => {
				atomic.on("input", async () => {
					await atomic.sendMessage({ customType: "local-ping", content: "local pong", display: true });
					later = new Promise<void>((resolve, reject) => {
						setTimeout(() => {
							atomic
								.sendMessage({ customType: "local-ping", content: "a card the timer sent", display: true })
								.then(resolve, reject);
						}, 10);
					});
					return { action: "handled" };
				});
			},
		],
	});
	harnesses.push(harness);
	const session = harness.session as unknown as { prompt: (text: string, options?: object) => Promise<void> };
	const prompt = session.prompt.bind(session);
	vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
		await prompt(text, options);
		await later;
	});
	const { stdout } = captureOutput();

	const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "local ping" });

	assert.ok(
		harness
			.eventsOfType("message_end")
			.some((event) => event.message.role === "custom" && event.message.content === "a card the timer sent"),
		"the timer's card was shown",
	);
	assert.equal(stdout.join(""), "local pong\n");
	assert.equal(exitCode, 0);
});

test("a card a continuing input hook sends after the prompt's reply does not replace the reply", async () => {
	const replied = Promise.withResolvers<void>();
	let log: Promise<unknown> | undefined;
	const harness = await createHarness({
		settings: { retry: { enabled: false } },
		extensionFactories: [
			(atomic) => {
				atomic.on("input", () => {
					// The hook settles at once and leaves a log to write once the reply is in.
					log = replied.promise.then(() =>
						atomic.sendMessage(
							{ customType: "input-log", content: "audit logged", display: true },
							{ excludeFromContext: true },
						),
					);
					return { action: "continue" };
				});
				atomic.on("agent_before_settle", async () => {
					replied.resolve();
					await log;
				});
			},
		],
	});
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("the requested answer")]);
	const { stdout } = captureOutput();

	const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "explain this" });

	assert.deepEqual(
		harness
			.eventsOfType("message_end")
			.flatMap(({ message }) =>
				message.role === "system" ? [] : [message.role === "custom" ? message.customType : message.role],
			),
		["user", "assistant", "input-log"],
		"the log was shown after the reply",
	);
	assert.equal(stdout.join(""), "the requested answer\n");
	assert.equal(exitCode, 0);
});

test("a card an input hook sends after its callback settled is not the answer, though another hook still runs", async () => {
	const pinged = Promise.withResolvers<void>();
	let log: Promise<unknown> | undefined;
	const harness = await createHarness({
		settings: { retry: { enabled: false } },
		extensionFactories: [
			(atomic) =>
				atomic.on("input", () => {
					log = pinged.promise.then(() =>
						atomic.sendMessage({ customType: "input-log", content: "audit logged", display: true }),
					);
					return { action: "continue" };
				}),
			(atomic) =>
				atomic.on("input", async () => {
					await atomic.sendMessage({ customType: "local-ping", content: "local pong", display: true });
					pinged.resolve();
					await log;
					return { action: "handled" };
				}),
		],
	});
	harnesses.push(harness);
	const { stdout } = captureOutput();

	const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "local ping" });

	assert.deepEqual(
		harness
			.eventsOfType("message_end")
			.flatMap(({ message }) => (message.role === "custom" ? [message.customType] : [])),
		["local-ping", "input-log"],
		"both cards were shown, the log last",
	);
	assert.equal(stdout.join(""), "local pong\n");
	assert.equal(exitCode, 0);
});

for (const lane of ["steer", "followUp"] as const) {
	test(`what a hook sends for input another hook queued (${lane}) is not the prompt's answer`, async () => {
		let session!: {
			steer(text: string, images: undefined, options: { source: "extension" }): Promise<string>;
			followUp(text: string, images: undefined, options: { source: "extension" }): Promise<string>;
		};
		const harness = await createHarness({
			settings: { retry: { enabled: false } },
			extensionFactories: [
				(atomic) => {
					atomic.on("input", async ({ text }) => {
						if (text === "another request") {
							await atomic.sendMessage({ customType: "other-reply", content: "another answer", display: true });
							return { action: "handled" };
						}
						await atomic.sendMessage({ customType: "local-ping", content: "local pong", display: true });
						assert.equal(await session[lane]("another request", undefined, { source: "extension" }), "handled");
						return { action: "handled" };
					});
				},
			],
		});
		harnesses.push(harness);
		session = harness.session as unknown as typeof session;
		const { stdout } = captureOutput();

		const exitCode = await runPrintMode(printRuntime(harness), { mode: "text", initialMessage: "local ping" });

		assert.deepEqual(
			harness
				.eventsOfType("message_end")
				.flatMap(({ message }) => (message.role === "custom" ? [message.customType] : [])),
			["local-ping", "other-reply"],
		);
		assert.equal(stdout.join(""), "local pong\n");
		assert.equal(exitCode, 0);
	});
}
