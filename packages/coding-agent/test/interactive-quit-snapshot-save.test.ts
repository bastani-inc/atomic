import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { saveSnapshotAtSessionEnd as SaveAtSessionEnd } from "../src/core/agent-session-snapshots.js";

type SaveOptions = NonNullable<Parameters<typeof SaveAtSessionEnd>[1]>;
type Ended = Awaited<ReturnType<typeof SaveAtSessionEnd>>;

const saving = vi.hoisted(() => ({
	/** What the save at session end does: it may call `onSaving`, then returns or throws. */
	run: undefined as ((options: SaveOptions) => Promise<unknown>) | undefined,
}));

vi.mock("../src/core/agent-session-snapshots.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/agent-session-snapshots.js")>();
	return {
		...actual,
		saveSnapshotAtSessionEnd: async (_session: unknown, options: SaveOptions) => saving.run?.(options),
	};
});

const { InteractiveMode } = await import("../src/modes/interactive/interactive-mode.ts");
const { stripAnsi } = await import("../src/utils/ansi.ts");

interface Context {
	isShuttingDown: boolean;
	signalCleanupHandlers: Array<() => void>;
	chatContainer: undefined;
	writeExitOutputInSlices: boolean;
	exitOutputWritten: Promise<void> | undefined;
	session: object;
	sessionManager: { isPersisted(): boolean; getSessionFile(): string | undefined };
	runtimeHost: { dispose: () => Promise<void> };
	ui: { terminal: { drainInput: () => Promise<void> } };
	themeController: { disableAutoSync: () => void };
	stop: () => void;
	handleTerminalLost: () => void;
	emergencyTerminalExit: () => never;
	uncaughtCrash: (error: Error) => never;
	getCrashExtensionHint: () => string | undefined;
}

interface Prototype {
	shutdown(this: Context): Promise<void>;
	handleTerminalLost(this: Context): void;
	emergencyTerminalExit(this: Context): never;
	uncaughtCrash(this: Context, error: Error): never;
	unregisterSignalHandlers(this: Context): void;
}

const prototype = InteractiveMode.prototype as unknown as Prototype;

class ProcessExit extends Error {
	constructor(readonly code: number | string | null | undefined) {
		super(`exit ${code}`);
	}
}

const contexts: Context[] = [];
let stdout: string[] = [];
let stderr: string[] = [];
/** Makes the write to standard output of a line containing `line` throw `error`. */
let stdoutWriteFailure: { readonly line: string; readonly error: Error } | undefined;

function createContext(): Context {
	const context: Context = {
		isShuttingDown: false,
		signalCleanupHandlers: [],
		chatContainer: undefined,
		writeExitOutputInSlices: false,
		exitOutputWritten: undefined,
		session: {},
		sessionManager: { isPersisted: () => false, getSessionFile: () => undefined },
		runtimeHost: { dispose: vi.fn(async () => {}) },
		ui: { terminal: { drainInput: vi.fn(async () => {}) } },
		themeController: { disableAutoSync: vi.fn() },
		stop: vi.fn(),
		handleTerminalLost: () => prototype.handleTerminalLost.call(context),
		emergencyTerminalExit: () => prototype.emergencyTerminalExit.call(context),
		uncaughtCrash: (error) => prototype.uncaughtCrash.call(context, error),
		getCrashExtensionHint: () => undefined,
	};
	contexts.push(context);
	return context;
}

/** Quits as the person does, and gives what the quit wrote to each stream, line by line, without colours. */
async function quit(context: Context = createContext()): Promise<{ stdout: string[]; stderr: string[] }> {
	await assert.rejects(prototype.shutdown.call(context), ProcessExit);
	const lines = (chunks: string[]) =>
		stripAnsi(chunks.join(""))
			.split("\n")
			.filter((line) => line !== "");
	return { stdout: lines(stdout), stderr: lines(stderr) };
}

/** The save at session end: says it is saving, then reports `ended`. */
function saves(ended: Ended): void {
	saving.run = async (options) => {
		options.onSaving?.();
		return ended;
	};
}

function report(fields: { saved: boolean; unchanged?: boolean }): NonNullable<Ended>["report"] {
	return { generation: 4, chain: "chain-1", ...fields } as unknown as NonNullable<Ended>["report"];
}

beforeEach(() => {
	stdout = [];
	stderr = [];
	stdoutWriteFailure = undefined;
	saving.run = undefined;
	vi.spyOn(process, "exit").mockImplementation(((code) => {
		throw new ProcessExit(code);
	}) as typeof process.exit);
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
		if (stdoutWriteFailure !== undefined && String(chunk).includes(stdoutWriteFailure.line)) {
			throw stdoutWriteFailure.error;
		}
		stdout.push(String(chunk));
		return true;
	}) as typeof process.stdout.write);
	vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
		stderr.push(String(chunk));
		return true;
	}) as typeof process.stderr.write);
});

afterEach(() => {
	for (const context of contexts.splice(0)) prototype.unregisterSignalHandlers.call(context);
	vi.restoreAllMocks();
});

describe("quitting a session whose worktree snapshot is saved at the end", () => {
	test("says it is saving, then which generation it saved on which chain", async () => {
		saves({ report: report({ saved: true }), notice: undefined } as Ended);
		const out = await quit();
		assert.deepEqual(out.stdout, [
			"Saving the worktree snapshot…",
			"Saved the worktree snapshot: generation 4 on chain chain-1.",
		]);
		assert.deepEqual(out.stderr, []);
	});

	test("says the snapshot is up to date when the worktree did not change", async () => {
		saves({ report: report({ saved: true, unchanged: true }), notice: undefined } as Ended);
		const out = await quit();
		assert.deepEqual(out.stdout, [
			"Saving the worktree snapshot…",
			"The worktree snapshot is up to date: generation 4 on chain chain-1.",
		]);
		assert.deepEqual(out.stderr, []);
	});

	test("puts why a save did not happen with the errors, and says nothing more for a cause already reported", async () => {
		saves({
			report: report({ saved: false }),
			notice: "The worktree snapshot was not saved: storage is full.",
		} as Ended);
		const notSaved = await quit();
		assert.deepEqual(notSaved.stdout, ["Saving the worktree snapshot…"]);
		assert.deepEqual(notSaved.stderr, ["The worktree snapshot was not saved: storage is full."]);

		stdout = [];
		stderr = [];
		saves({ report: report({ saved: false }), notice: undefined } as Ended);
		const reported = await quit();
		assert.deepEqual(reported.stdout, ["Saving the worktree snapshot…"]);
		assert.deepEqual(reported.stderr, []);
	});

	test("after a save, says what is wrong with the worktree, with the errors when the shutdown hooks did not run", async () => {
		const notice = "The worktree is not mounted at its folder after the save.";
		saves({ report: report({ saved: true }), notice } as Ended);
		const mountedNot = await quit();
		assert.deepEqual(mountedNot.stdout, [
			"Saving the worktree snapshot…",
			"Saved the worktree snapshot: generation 4 on chain chain-1.",
			notice,
		]);
		assert.deepEqual(mountedNot.stderr, []);

		stdout = [];
		stderr = [];
		saves({
			report: report({ saved: true }),
			notice,
			shutdownHooksSkipped: "The shutdown hooks did not run.",
		} as Ended);
		const hooksSkipped = await quit();
		assert.deepEqual(hooksSkipped.stdout, [
			"Saving the worktree snapshot…",
			"Saved the worktree snapshot: generation 4 on chain chain-1.",
		]);
		assert.deepEqual(hooksSkipped.stderr, [notice]);
	});

	test("says why the save failed when it throws", async () => {
		saving.run = async () => {
			throw new Error("the storage refused the write");
		};
		const out = await quit();
		assert.deepEqual(out.stdout, []);
		assert.deepEqual(out.stderr, [
			"The worktree snapshot was not saved when the session ended: the storage refused the write",
		]);
	});

	test("writes nothing once the terminal is gone", async () => {
		const context = createContext();
		saving.run = async (options) => {
			options.onSaving?.();
			// The terminal closes while the save runs: its input ended, so nothing after this reaches it.
			context.handleTerminalLost();
			return { report: report({ saved: true }), notice: undefined } as Ended;
		};
		const out = await quit(context);
		assert.deepEqual(out.stdout, ["Saving the worktree snapshot…"]);
		assert.deepEqual(out.stderr, []);
	});

	test("a write to a terminal that is gone ends the quit's output quietly, and any other failure is not hidden", async () => {
		saves({ report: report({ saved: true }), notice: undefined } as Ended);
		stdoutWriteFailure = {
			line: "Saved the worktree snapshot",
			error: Object.assign(new Error("write EIO"), { code: "EIO", syscall: "write" }),
		};
		const out = await quit();
		assert.deepEqual(out.stdout, ["Saving the worktree snapshot…"]);
		assert.deepEqual(out.stderr, []);

		stdoutWriteFailure = {
			line: "Saved the worktree snapshot",
			error: new Error("the pipe broke in an unexpected way"),
		};
		await assert.rejects(prototype.shutdown.call(createContext()), /the pipe broke in an unexpected way/);
	});
});
