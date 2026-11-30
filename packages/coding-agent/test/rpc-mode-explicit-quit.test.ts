import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.js";
import { createHarness, type Harness } from "./suite/harness.js";

const rpcIo = vi.hoisted(() => ({
	engineChild: false,
	output: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	rawStdoutWriteFailed: () => false,
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.output.push(line);
	},
}));

vi.mock("../src/utils/interactive-engine-env.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/interactive-engine-env.ts")>()),
	isInteractiveEngineChild: () => rpcIo.engineChild,
}));

// Liveness would start a parent-process guardian and heartbeat for the test runner itself.
vi.mock("../src/modes/interactive-engine/engine-child-liveness.ts", () => ({
	startInteractiveEngineLiveness: () => ({
		ready: () => {},
		bound: () => {},
		resourcesReady: () => {},
		resourcesFailed: () => {},
		stop: () => {},
	}),
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

// Registers an exit handler that writes to the real stdout; record the call instead.
vi.mock("../src/modes/interactive-engine/engine-quit-intent.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/modes/interactive-engine/engine-quit-intent.ts")>()),
	reportShutdownCompleteAtExit: () => rpcIo.output.push(JSON.stringify({ type: "shutdown-complete-at-exit" })),
}));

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

type Listener = (...args: never[]) => void;

/** What the child's shutdown told its runtime, observed by driving the real signal and stdin handlers. */
async function startChild(engineChild: boolean, disposeRuntime: () => Promise<void> = async () => {}) {
	rpcIo.engineChild = engineChild;
	rpcIo.output = [];
	rpcIo.lineHandler = undefined;
	const harness: Harness = await createHarness();
	const dispose = vi.fn((_options?: { fromSignal?: boolean }) => disposeRuntime());
	const setBeforeSessionInvalidate = vi.fn<(callback?: () => void) => void>();
	const runtimeHost = {
		session: harness.session,
		services: { agentDir: harness.tempDir },
		dispose,
		setRebindSession: vi.fn(),
		setBeforeSessionInvalidate,
	} as unknown as AgentSessionRuntime;

	const signalHandlers = new Map<string, Listener>();
	const realOn = process.on.bind(process);
	vi.spyOn(process, "on").mockImplementation(((event: string, listener: Listener) => {
		if (event === "SIGTERM" || event === "SIGHUP") signalHandlers.set(event, listener);
		return realOn(event, listener);
	}) as typeof process.on);
	let inputEnd: Listener | undefined;
	const realStdinOn = process.stdin.on.bind(process.stdin);
	vi.spyOn(process.stdin, "on").mockImplementation(((event: string, listener: Listener) => {
		if (event === "end") inputEnd = listener;
		return realStdinOn(event, listener);
	}) as typeof process.stdin.on);
	// The last step of binding the session; a shutdown that races earlier steps tears down half-built state.
	const bound = vi.spyOn(harness.session.agent, "subscribe");
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);

	void runRpcMode(runtimeHost);
	await vi.waitFor(() =>
		assert.ok(bound.mock.calls.length > 0 && rpcIo.lineHandler && inputEnd && signalHandlers.has("SIGTERM")),
	);

	return {
		announceExplicitQuit: () => rpcIo.lineHandler?.(JSON.stringify({ type: "engine_explicit_quit" })),
		/** What the child registered to run when its session retires. */
		beforeSessionInvalidate: () => setBeforeSessionInvalidate.mock.calls.at(-1)?.[0],
		signal: () => signalHandlers.get("SIGTERM")?.(),
		endInput: () => inputEnd?.(),
		exitCodes: () => exit.mock.calls.map((call) => call[0]),
		async disposeOptions() {
			await vi.waitFor(() => assert.equal(exit.mock.calls.length, 1));
			assert.equal(dispose.mock.calls.length, 1);
			return dispose.mock.calls[0][0];
		},
		cleanup: () => harness.cleanup(),
	};
}

describe("RPC mode shutdown cause", () => {
	beforeEach(() => {
		rpcIo.output = [];
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("an engine child stopped by SIGTERM with no announced quit keeps its session registered (#3492)", async () => {
		const child = await startChild(true);
		try {
			child.signal();
			assert.deepEqual(await child.disposeOptions(), { fromSignal: true });
		} finally {
			child.cleanup();
		}
	});

	test("an engine child acknowledges an announced quit and then releases on SIGTERM (#3492)", async () => {
		const child = await startChild(true);
		try {
			child.announceExplicitQuit();
			assert.ok(rpcIo.output.some((line) => JSON.parse(line).type === "engine_explicit_quit_ack"));
			child.signal();
			assert.deepEqual(await child.disposeOptions(), { fromSignal: false });
		} finally {
			child.cleanup();
		}
	});

	test("an engine child whose stdin closes without an announced quit keeps its session registered (#3492)", async () => {
		const child = await startChild(true);
		try {
			child.endInput();
			assert.deepEqual(await child.disposeOptions(), { fromSignal: true });
		} finally {
			child.cleanup();
		}
	});

	test("an engine child whose stdin closes after an announced quit releases (#3492)", async () => {
		const child = await startChild(true);
		try {
			child.announceExplicitQuit();
			child.endInput();
			assert.deepEqual(await child.disposeOptions(), { fromSignal: false });
		} finally {
			child.cleanup();
		}
	});

	test("a standalone RPC process treats SIGTERM as a host signal and a closed stdin as a quit (#3492)", async () => {
		const signalled = await startChild(false);
		try {
			signalled.signal();
			assert.deepEqual(await signalled.disposeOptions(), { fromSignal: true });
		} finally {
			signalled.cleanup();
		}
		vi.restoreAllMocks();
		const closed = await startChild(false);
		try {
			closed.endInput();
			assert.deepEqual(await closed.disposeOptions(), { fromSignal: false });
		} finally {
			closed.cleanup();
		}
	});
});

describe("RPC mode shutdown failure", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("a failed disposal is reported as a shutdown_error event and a non-zero exit, never an unhandled rejection (#5166)", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		const failure = Object.assign(
			new AggregateError(
				[new Error("Cannot dispose a session with a queued protected reconciliation")],
				"Runtime shutdown failed",
			),
			{ code: "ShutdownFailed" },
		);
		const child = await startChild(false, () => Promise.reject(failure));
		try {
			child.endInput();
			await child.disposeOptions();
			await new Promise((resolve) => setImmediate(resolve));
			assert.deepEqual(
				{
					events: rpcIo.output.map((line) => JSON.parse(line)).filter((event) => event.type === "shutdown_error"),
					exitCodes: child.exitCodes(),
					unhandled,
				},
				{
					events: [
						{
							type: "shutdown_error",
							error: "Runtime shutdown failed",
							code: "ShutdownFailed",
							errors: ["Cannot dispose a session with a queued protected reconciliation"],
							exitCode: 1,
						},
					],
					exitCodes: [1],
					unhandled: [],
				},
			);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			child.cleanup();
		}
	});

	test("a failed disposal after a signal keeps the signal's exit code (#5166)", async () => {
		const child = await startChild(false, () => Promise.reject(new Error("store close failed")));
		try {
			child.signal();
			await child.disposeOptions();
			assert.deepEqual(
				{
					events: rpcIo.output.map((line) => JSON.parse(line)).filter((event) => event.type === "shutdown_error"),
					exitCodes: child.exitCodes(),
				},
				{ events: [{ type: "shutdown_error", error: "store close failed", exitCode: 143 }], exitCodes: [143] },
			);
		} finally {
			child.cleanup();
		}
	});
});

describe("RPC mode shutdown failure without an Error", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("a disposal that rejects with no error object is still reported (#5166)", async () => {
		const child = await startChild(false, () => Promise.reject(null));
		try {
			child.endInput();
			await child.disposeOptions();
			assert.deepEqual(
				rpcIo.output.map((line) => JSON.parse(line)).filter((event) => event.type === "shutdown_error"),
				[{ type: "shutdown_error", error: "null", exitCode: 1 }],
			);
		} finally {
			child.cleanup();
		}
	});
});

describe("RPC mode extension UI reset", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("an engine child tells its host to reset the extension UI when a session retires (#3561)", async () => {
		const child = await startChild(true);
		try {
			const retire = child.beforeSessionInvalidate();
			assert.ok(retire, "the engine child registers a beforeSessionInvalidate hook");
			rpcIo.output = [];

			retire();

			assert.deepEqual(
				rpcIo.output.map((line) => JSON.parse(line)),
				[{ type: "engine_extension_ui_reset" }],
			);
		} finally {
			child.cleanup();
		}
	});

	test("a standalone RPC process has no host extension UI to reset (#3561)", async () => {
		const child = await startChild(false);
		try {
			assert.equal(child.beforeSessionInvalidate(), undefined);
		} finally {
			child.cleanup();
		}
	});
});

describe("RPC mode shutdown report", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Run a shutdown on `platform`; return what it did after its runtime was disposed, up to its exit. */
	async function stepsAfterDisposal(
		engineChild: boolean,
		stop: "input" | "signal",
		platform: NodeJS.Platform = "win32",
	): Promise<string[]> {
		const steps: string[] = [];
		const child = await startChild(engineChild, async () => {
			rpcIo.output = [];
		});
		const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
		try {
			if (stop === "input") child.endInput();
			else child.signal();
			await child.disposeOptions();
			for (const line of rpcIo.output) {
				const { type } = JSON.parse(line) as { type: string };
				if (type === "shutdown-complete-at-exit") steps.push(type);
			}
			steps.push(...child.exitCodes().map((code) => `exit ${code}`));
			return steps;
		} finally {
			Object.defineProperty(process, "platform", realPlatform);
			child.cleanup();
		}
	}

	test("a Windows engine child whose input ended reports its shutdown from its last exit handler (#6075)", async () => {
		assert.deepEqual(await stepsAfterDisposal(true, "input"), ["shutdown-complete-at-exit", "exit 0"]);
	});

	test("an engine child whose input ended on Linux or macOS reports nothing more (#6075)", async () => {
		assert.deepEqual(await stepsAfterDisposal(true, "input", "linux"), ["exit 0"]);
	});

	test("an engine child stopped by SIGTERM reports nothing more (#6075)", async () => {
		assert.deepEqual(await stepsAfterDisposal(true, "signal"), ["exit 143"]);
	});

	test("a standalone RPC process whose input ended reports nothing more (#6075)", async () => {
		assert.deepEqual(await stepsAfterDisposal(false, "input"), ["exit 0"]);
	});
});
