import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { APP_NAME } from "../../../src/config.ts";
import type { SessionManager } from "../../../src/core/session-manager.ts";
import { JsonlSessionStore } from "../../../src/core/storage/session/jsonl-session-store.js";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";

// Regression for https://github.com/earendil-works/atomic/issues/5080
//
// On SIGTERM/SIGHUP the graceful shutdown must emit `session_shutdown`
// (runtimeHost.dispose) BEFORE touching the terminal. Extension teardown such
// as removing a socket does not write to the tty, so it must not be skipped if
// a later terminal-restore write fails on a dead or stalled terminal. The
// interactive quit path (Ctrl+D, /quit) keeps the opposite order to preserve
// the final TUI frame.

type ShutdownThis = {
	isShuttingDown: boolean;
	unregisterSignalHandlers: () => void;
	/** The quit keeps its signal handlers once the screen stopped; removed after each test. */
	signalCleanupHandlers: Array<() => void>;
	runtimeHost: { dispose: (options?: { fromSignal?: boolean }) => Promise<void> };
	ui: { terminal: { drainInput: (ms: number) => Promise<void> } };
	themeController: { disableAutoSync: () => void };
	stop: () => void;
	sessionManager: SessionManager;
};

type InteractiveModePrototypeWithShutdown = {
	shutdown(this: ShutdownThis, options?: { fromSignal?: boolean }): Promise<void>;
};

const interactiveModePrototype = InteractiveMode.prototype as unknown;
const tempDirs: string[] = [];
const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
let sessionStore: JsonlSessionStore;

class ProcessExitError extends Error {}

function createSessionManager(options: { sessionFile?: string } = {}): SessionManager {
	return {
		isPersisted: () => options.sessionFile !== undefined,
		getSessionFile: () => options.sessionFile,
		getSessionId: () => "test-session",
		getSessionDir: () => "/tmp/atomic-sessions",
		usesDefaultSessionDir: () => true,
		getSessionStore: (): ReturnType<SessionManager["getSessionStore"]> => sessionStore,
	} as unknown as SessionManager;
}

function createTempFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-shutdown-resume-hint-"));
	tempDirs.push(dir);
	const file = join(dir, "session.jsonl");
	writeFileSync(file, "\n");
	return file;
}

function setStdoutIsTTY(value: boolean): void {
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value });
}

function restoreStdoutIsTTY(): void {
	if (originalStdoutIsTTY) {
		Object.defineProperty(process.stdout, "isTTY", originalStdoutIsTTY);
	} else {
		Reflect.deleteProperty(process.stdout, "isTTY");
	}
}

const contexts: ShutdownThis[] = [];

function createContext(order: string[], sessionManager = createSessionManager()): ShutdownThis {
	const context: ShutdownThis = {
		isShuttingDown: false,
		unregisterSignalHandlers: vi.fn(),
		signalCleanupHandlers: [],
		runtimeHost: {
			dispose: vi.fn(async () => {
				order.push("dispose");
			}),
		},
		ui: {
			terminal: {
				drainInput: vi.fn(async () => {
					order.push("drainInput");
				}),
			},
		},
		themeController: { disableAutoSync: vi.fn() },
		stop: vi.fn(() => {
			order.push("stop");
		}),
		sessionManager,
	};
	contexts.push(context);
	return context;
}

async function callShutdown(context: ShutdownThis, options?: { fromSignal?: boolean }): Promise<void> {
	try {
		await (interactiveModePrototype as InteractiveModePrototypeWithShutdown).shutdown.call(context, options);
	} catch (error) {
		if (!(error instanceof ProcessExitError)) throw error;
	}
}

describe("InteractiveMode.shutdown ordering (#5080)", () => {
	beforeEach(async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-shutdown-resume-store-"));
		tempDirs.push(dir);
		sessionStore = await JsonlSessionStore.open(dir, { exactDirectory: true });
	});
	afterEach(async () => {
		for (const context of contexts.splice(0))
			for (const cleanup of context.signalCleanupHandlers.splice(0)) cleanup();
		await sessionStore.close();
		vi.restoreAllMocks();
		restoreStdoutIsTTY();
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("signal-triggered shutdown emits session_shutdown before terminal writes", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);

		await callShutdown(context, { fromSignal: true });

		expect(order).toEqual(["dispose", "drainInput", "stop"]);
		expect(context.isShuttingDown).toBe(true);
	});

	test("interactive quit stops the TUI before emitting session_shutdown", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);

		await callShutdown(context);

		expect(order).toEqual(["drainInput", "stop", "dispose"]);
	});

	test("interactive quit prints a resume hint for persisted sessions", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation((() => true) as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const order: string[] = [];
		const context = createContext(order, createSessionManager({ sessionFile: createTempFile() }));

		await callShutdown(context);

		expect(order).toEqual(["drainInput", "stop", "dispose"]);
		expect(stdoutWrite).toHaveBeenCalledWith(
			`${chalk.dim("To resume this session:")} ${APP_NAME} --session-dir /tmp/atomic-sessions --session test-session\n`,
		);
	});

	test("signal-triggered shutdown does not print a resume hint", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const stdoutWrite = vi
			.spyOn(process.stdout, "write")
			.mockImplementation((() => true) as typeof process.stdout.write);
		setStdoutIsTTY(true);
		const order: string[] = [];
		const context = createContext(order, createSessionManager({ sessionFile: createTempFile() }));

		await callShutdown(context, { fromSignal: true });

		for (const call of stdoutWrite.mock.calls) {
			expect(call[0]).not.toContain("To resume this session:");
		}
	});

	test("signal-triggered shutdown tells the runtime it was ended by a host signal (#3492)", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const context = createContext([]);

		await callShutdown(context, { fromSignal: true });

		assert.deepEqual(vi.mocked(context.runtimeHost.dispose).mock.calls, [[{ fromSignal: true }]]);
	});

	test("interactive quit disposes the runtime without the host-signal marker (#3492)", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const context = createContext([]);

		await callShutdown(context);

		assert.deepEqual(vi.mocked(context.runtimeHost.dispose).mock.calls, [[]]);
	});

	test("re-entrant shutdown is a no-op", async () => {
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw new ProcessExitError();
		}) as typeof process.exit);
		const order: string[] = [];
		const context = createContext(order);
		context.isShuttingDown = true;

		await callShutdown(context, { fromSignal: true });

		expect(order).toEqual([]);
		expect(context.runtimeHost.dispose).not.toHaveBeenCalled();
	});
});

type HandlerContext = {
	isShuttingDown: boolean;
	runtimeHost: object;
	signalCleanupHandlers: Array<() => void>;
	shutdown: (options?: { fromSignal?: boolean }) => Promise<void>;
	unregisterSignalHandlers: () => void;
	handleTerminalLost: () => void;
	emergencyTerminalExit: () => never;
	uncaughtCrash: (error: Error) => never;
	getCrashExtensionHint: () => string | undefined;
	ui: { stop: () => void };
};
type HandlerPrototype = {
	registerSignalHandlers(this: HandlerContext): void;
	unregisterSignalHandlers(this: HandlerContext): void;
	handleTerminalLost(this: HandlerContext): void;
	emergencyTerminalExit(this: HandlerContext): never;
	uncaughtCrash(this: HandlerContext, error: Error): never;
};
const handlerPrototype = InteractiveMode.prototype as unknown as HandlerPrototype;

/**
 * On Windows, once a lost terminal's bound has run out, Atomic gives a console-close notice it already received two
 * turns of the event loop to be read before it exits; fake timers run each turn as a timer of its own.
 */
const PENDING_NOTICE_TURNS = 2;

/** Runs the pending timers until a session whose shutdown never ends is cut short at its lost terminal's bound. */
function runUntilLostTerminalBoundEnds(): void {
	for (let run = 0; run <= PENDING_NOTICE_TURNS; run++) vi.runOnlyPendingTimers();
}

test("unrelated uncaught EIO and ENOTTY restore the terminal and report a crash (#3429)", () => {
	const hint = "Error in extension unrelated-extension";
	const stop = vi.fn();
	const context: HandlerContext = {
		isShuttingDown: false,
		runtimeHost: {},
		signalCleanupHandlers: [],
		shutdown: vi.fn(async () => {}),
		unregisterSignalHandlers: () => handlerPrototype.unregisterSignalHandlers.call(context),
		handleTerminalLost: () => handlerPrototype.handleTerminalLost.call(context),
		emergencyTerminalExit: () => handlerPrototype.emergencyTerminalExit.call(context),
		uncaughtCrash: (error) => handlerPrototype.uncaughtCrash.call(context, error),
		getCrashExtensionHint: () => hint,
		ui: { stop },
	};
	const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
		throw new Error(`exit ${code}`);
	});
	const report = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		for (const code of ["EIO", "ENOTTY", "EPIPE", "ENOTCONN"]) {
			for (const syscall of [undefined, "read", "open"]) {
				context.isShuttingDown = false;
				stop.mockClear();
				report.mockClear();
				handlerPrototype.registerSignalHandlers.call(context);
				const error = Object.assign(new Error(`unrelated extension setRawMode ${code}`), { code, syscall });
				const handler = process.listeners("uncaughtException")[0] as (error: Error) => void;
				assert.throws(() => handler(error), /exit 1$/);
				assert.equal(stop.mock.calls.length, 1);
				// Printed redacted, as text (#8016).
				assert.ok(report.mock.calls.some(([value]) => String(value).includes(error.message)));
				assert.ok(report.mock.calls.some(([value]) => String(value).includes(hint)));
			}
		}
	} finally {
		context.unregisterSignalHandlers();
		exit.mockRestore();
		report.mockRestore();
	}
});

test("dead stdin and uncaught terminal errors exit quietly while other errors still crash (#3429)", () => {
	vi.useFakeTimers();
	const contexts: HandlerContext[] = [];
	const createHandlerContext = (): HandlerContext => {
		const context: HandlerContext = {
			isShuttingDown: false,
			runtimeHost: {},
			signalCleanupHandlers: [],
			shutdown: vi.fn(async () => {}),
			unregisterSignalHandlers: () => handlerPrototype.unregisterSignalHandlers.call(context),
			handleTerminalLost: () => handlerPrototype.handleTerminalLost.call(context),
			emergencyTerminalExit: () => handlerPrototype.emergencyTerminalExit.call(context),
			uncaughtCrash: (error) => handlerPrototype.uncaughtCrash.call(context, error),
			getCrashExtensionHint: () => undefined,
			ui: { stop: vi.fn() },
		};
		contexts.push(context);
		return context;
	};
	const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
		throw new Error(`exit ${code}`);
	});
	const report = vi.spyOn(console, "error").mockImplementation(() => {});
	const before = process.stdin.listenerCount("error");
	try {
		for (const code of ["EIO", "ENOTTY"]) {
			const context = createHandlerContext();
			handlerPrototype.registerSignalHandlers.call(context);
			assert.equal(process.stdin.listenerCount("error"), before + 1);
			// The session shuts down as on SIGHUP first (#6104); one that never ends is cut short.
			process.stdin.emit("error", Object.assign(new Error(`read ${code}`), { code }));
			assert.deepEqual(vi.mocked(context.shutdown).mock.calls, [[{ fromSignal: true }]]);
			assert.throws(() => runUntilLostTerminalBoundEnds(), /exit 129/);
			assert.equal(report.mock.calls.length, 0);
			assert.equal(process.stdin.listenerCount("error"), before);
			context.isShuttingDown = false;
			assert.throws(
				() =>
					context.uncaughtCrash(Object.assign(new Error(`setRawMode ${code}`), { code, syscall: "setRawMode" })),
				/exit 129/,
			);
			assert.equal(report.mock.calls.length, 0);
		}
		const context = createHandlerContext();
		handlerPrototype.registerSignalHandlers.call(context);
		const error = Object.assign(new Error("read ECONNREFUSED"), { code: "ECONNREFUSED" });
		assert.throws(
			() => process.stdin.emit("error", error),
			(actual) => actual === error,
		);
		assert.throws(() => context.uncaughtCrash(error), /exit 1/);
		assert.ok(report.mock.calls.length > 0);
	} finally {
		for (const context of contexts) context.unregisterSignalHandlers();
		exit.mockRestore();
		report.mockRestore();
		vi.useRealTimers();
	}
});
