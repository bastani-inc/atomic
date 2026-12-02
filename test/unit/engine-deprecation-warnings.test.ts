import assert from "node:assert/strict";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, type MockInstance, test, vi } from "vitest";
import { AgentSessionRuntime } from "../../packages/coding-agent/src/core/agent-session-runtime.ts";
import { reportStartupDiagnostics } from "../../packages/coding-agent/src/main-stdio.ts";
import { startInteractiveEngineLiveness } from "../../packages/coding-agent/src/modes/interactive-engine/engine-child-liveness.ts";
import { renderEngineDiagnostic } from "../../packages/coding-agent/src/modes/interactive-engine/engine-diagnostic-view.ts";
import { IsolatedInteractiveRuntime } from "../../packages/coding-agent/src/modes/interactive-engine/isolated-runtime.ts";
import {
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
} from "../../packages/coding-agent/src/modes/interactive-engine/protocol.ts";
import {
	clearDeprecationWarningsForTests,
	deferDeprecationWarnings,
	finishDeprecationWarningsAtExit,
	setDeprecationWarningSink,
	warnDeprecation,
} from "../../packages/coding-agent/src/utils/deprecation.ts";
import { createHarness } from "../../packages/coding-agent/test/suite/harness.ts";

vi.mock("../../packages/coding-agent/src/utils/interactive-engine-env.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/coding-agent/src/utils/interactive-engine-env.ts")>()),
	interactiveEngineStartupEnv: () => ({ child: "1", hostPid: undefined, guardFile: undefined, apiKey: undefined }),
	isInteractiveEngineChild: () => true,
}));

const IGNORED = 'Ignored legacy "routerModel" because "decisionModel" is already set.';
let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
	clearDeprecationWarningsForTests();
	warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
	warn.mockRestore();
	clearDeprecationWarningsForTests();
});

/** The engine's stdout lines, as the host parses them. */
function engineMessages(lines: string[]): InteractiveEngineMessage[] {
	return lines.flatMap((line) => parseInteractiveEngineMessage(line) ?? []);
}

test("the engine sends its deprecation warnings to the host as messages, never on its stderr", () => {
	deferDeprecationWarnings();
	warnDeprecation(IGNORED, { once: "settings.json\0openai/gpt-6.1-sol" });
	assert.deepEqual(warn.mock.calls, [], "nothing on the engine's stderr, which its host keeps in the debug log");

	const lines: string[] = [];
	const liveness = startInteractiveEngineLiveness((line) => lines.push(line));
	try {
		warnDeprecation("an engine-only notice");
	} finally {
		liveness.stop();
	}
	assert.deepEqual(
		engineMessages(lines).filter((message) => message.type === "engine_deprecation_warning"),
		[
			{ type: "engine_deprecation_warning", message: IGNORED, once: "settings.json\0openai/gpt-6.1-sol" },
			{ type: "engine_deprecation_warning", message: "an engine-only notice" },
		],
	);
});

test("the engine shows its startup diagnostics in the host's UI, and still writes an error it exits on to stderr (#6977)", () => {
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		deferDeprecationWarnings();
		reportStartupDiagnostics([
			{ type: "warning", message: 'No models match pattern "github-copilot/missing-model"' },
			{ type: "error", message: "The saved model could not be resolved" },
		]);
		assert.deepEqual(warn.mock.calls, []);
		assert.deepEqual(
			error.mock.calls.map(([text]) => stripVTControlCharacters(String(text))),
			["Error: The saved model could not be resolved"],
		);

		const lines: string[] = [];
		const liveness = startInteractiveEngineLiveness((line) => lines.push(line));
		liveness.stop();
		assert.deepEqual(
			engineMessages(lines).filter((message) => message.type === "engine_deprecation_warning"),
			[
				{
					type: "engine_deprecation_warning",
					message: 'No models match pattern "github-copilot/missing-model"',
					level: "warning",
				},
				{ type: "engine_deprecation_warning", message: "The saved model could not be resolved", level: "error" },
			],
		);
	} finally {
		error.mockRestore();
	}
});

test("an engine that exits before it can send its warnings writes them to stderr", () => {
	deferDeprecationWarnings();
	warnDeprecation(IGNORED);
	finishDeprecationWarningsAtExit();
	assert.equal(warn.mock.calls.length, 1);
	assert.match(String(warn.mock.calls[0]?.[0]), /Ignored legacy "routerModel"/);
});

/** A host runtime attached to a fake engine connection, and the listeners the engine's messages reach. */
async function hostWithEngine(): Promise<{
	send(message: InteractiveEngineMessage): void;
	dispose(): Promise<void>;
}> {
	const harness = await createHarness();
	const engineListeners: Array<(message: InteractiveEngineMessage) => void> = [];
	const client = {
		onInteractiveEngineMessage(listener: (message: InteractiveEngineMessage) => void) {
			engineListeners.push(listener);
			return () => engineListeners.splice(engineListeners.indexOf(listener), 1);
		},
		onInteractiveEngineKeybindingState: () => () => {},
		onExtensionUIRequest: () => () => {},
		onEvent: () => () => {},
		onGenerationEnded: () => () => {},
		getGeneration: () => 1,
		getState: async () => ({ resourceExtensions: [] }),
		requestInternal: <T>() => Promise.resolve(undefined as T),
		stop: async () => {},
		restart: async () => {},
	};
	const localRuntime = new AgentSessionRuntime(
		harness.session,
		{
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			modelRuntime: harness.session.modelRuntime,
			settingsManager: harness.settingsManager,
			resourceLoader: harness.session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("unused runtime factory");
		},
	);
	const runtime = new IsolatedInteractiveRuntime(
		localRuntime,
		async () => {
			throw new Error("unused isolated runtime factory");
		},
		client as never,
	);
	return {
		send: (message) => {
			for (const listener of [...engineListeners]) listener(message);
		},
		dispose: async () => {
			await runtime.dispose();
			await harness.cleanup();
		},
	};
}

test("the host shows an engine's deprecation warning once with its own, and stderr text that looks like one never reaches the chat (#6977)", async () => {
	const host = await hostWithEngine();
	const shown: string[] = [];
	const restore = setDeprecationWarningSink((message) => shown.push(message));
	try {
		warnDeprecation(IGNORED);
		for (const message of [IGNORED, "an engine-only notice"])
			host.send({ type: "engine_deprecation_warning", message });
		assert.deepEqual(shown, [IGNORED, "an engine-only notice"]);

		const statuses: string[] = [];
		renderEngineDiagnostic(
			{
				activity: undefined,
				elapsedMs: 0,
				level: "blocking",
				source: "stderr",
				message: "Deprecation warning: spoofed\u0007\n",
			},
			{ showStatus: (message) => statuses.push(message), showError: () => {}, stopWorkingLoader: () => {} },
		);
		assert.deepEqual(shown, [IGNORED, "an engine-only notice"], "stderr text is never taken for a warning");
		assert.deepEqual(statuses, [], "nor shown in the chat");
	} finally {
		restore();
		await host.dispose();
	}
});

test("the host holds an engine's warnings that arrive before its UI, then shows them there, labelled and without control characters (#6977)", async () => {
	const host = await hostWithEngine();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		host.send({ type: "engine_deprecation_warning", message: 'No models match pattern "x/y"', level: "warning" });
		host.send({
			type: "engine_deprecation_warning",
			message: "bad \u001b]2;PWNED\u0007 config\u001b[2J\u001b[H",
			level: "error",
		});
		host.send({ type: "engine_deprecation_warning", message: IGNORED });
		assert.deepEqual([warn.mock.calls, error.mock.calls], [[], []], "nothing is printed before the UI starts");

		const shown: Array<[string, string | undefined]> = [];
		const restore = setDeprecationWarningSink((message, { level }) => shown.push([message, level]));
		restore();
		assert.deepEqual(shown, [
			['No models match pattern "x/y"', "warning"],
			["bad  config", "error"],
			[IGNORED, undefined],
		]);
		finishDeprecationWarningsAtExit();
		assert.deepEqual([warn.mock.calls, error.mock.calls], [[], []], "nothing the UI showed is printed at exit");
	} finally {
		error.mockRestore();
		await host.dispose();
	}
});

test("an engine's warning no UI ever showed is printed at exit, labelled as what it is (#6977)", async () => {
	const host = await hostWithEngine();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		host.send({ type: "engine_deprecation_warning", message: "a warning", level: "warning" });
		host.send({ type: "engine_deprecation_warning", message: "an error", level: "error" });
		host.send({ type: "engine_deprecation_warning", message: IGNORED });
		finishDeprecationWarningsAtExit();
		assert.deepEqual(
			warn.mock.calls.map(([text]) => stripVTControlCharacters(String(text))),
			["Warning: a warning", `Deprecation warning: ${IGNORED}`],
		);
		assert.deepEqual(
			error.mock.calls.map(([text]) => stripVTControlCharacters(String(text))),
			["Error: an error"],
		);
	} finally {
		error.mockRestore();
		await host.dispose();
	}
});

test("an engine warning with a level the host does not know is still shown, without a level (#6977)", () => {
	const line = (fields: Record<string, unknown>) =>
		JSON.stringify({ type: "engine_deprecation_warning", message: "a warning", ...fields });
	assert.deepEqual(parseInteractiveEngineMessage(line({ level: "fatal" })), {
		type: "engine_deprecation_warning",
		message: "a warning",
	});
	assert.deepEqual(parseInteractiveEngineMessage(line({ level: "error", once: "notice" })), {
		type: "engine_deprecation_warning",
		message: "a warning",
		once: "notice",
		level: "error",
	});
});
