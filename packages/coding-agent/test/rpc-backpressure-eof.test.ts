import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import type { JsonlReaderOptions } from "../src/modes/rpc/jsonl.js";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.js";
import { createHarness, type Harness } from "./suite/harness.js";

interface PendingWrite {
	readonly line: string;
	resolve: () => void;
	reject: (error: Error) => void;
}

const rpcIo = vi.hoisted(() => ({
	stdin: undefined as PassThrough | undefined,
	written: [] as string[],
	drained: [] as string[],
	pendingWrites: [] as PendingWrite[],
	backpressured: false,
	stdoutFailed: false,
	flushError: undefined as Error | undefined,
	writeTail: Promise.resolve() as Promise<void>,
}));

function resetRpcIo(): void {
	rpcIo.stdin = new PassThrough();
	rpcIo.written = [];
	rpcIo.drained = [];
	rpcIo.pendingWrites = [];
	rpcIo.backpressured = false;
	rpcIo.stdoutFailed = false;
	rpcIo.flushError = undefined;
	rpcIo.writeTail = Promise.resolve();
}

function releaseOneWrite(): boolean {
	const next = rpcIo.pendingWrites.shift();
	if (!next) return false;
	rpcIo.drained.push(next.line);
	next.resolve();
	return true;
}

function releaseAllWrites(): void {
	rpcIo.backpressured = false;
	while (releaseOneWrite()) {
		// drain queued writes
	}
}

function failStdout(error: Error): void {
	rpcIo.stdoutFailed = true;
	rpcIo.backpressured = false;
	for (const pending of rpcIo.pendingWrites.splice(0)) {
		pending.reject(error);
	}
}

vi.mock("../src/core/output-guard.js", () => ({
	takeOverStdout: vi.fn(),
	rawStdoutWriteFailed: () => rpcIo.stdoutFailed,
	writeRawStdout: (line: string) => {
		if (line.length === 0) return;
		rpcIo.written.push(line);
		const step = rpcIo.writeTail.then(() => {
			if (rpcIo.stdoutFailed) {
				return Promise.reject(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
			}
			if (!rpcIo.backpressured) {
				rpcIo.drained.push(line);
				return Promise.resolve();
			}
			return new Promise<void>((resolve, reject) => {
				rpcIo.pendingWrites.push({ line, resolve, reject });
			});
		});
		rpcIo.writeTail = step;
		// Prevent unhandledRejection when simulating transport errors without killing Vitest.
		void step.catch(() => {});
	},
	waitForRawStdoutBackpressure: async () => {
		while (true) {
			const tail = rpcIo.writeTail;
			await tail;
			if (tail === rpcIo.writeTail) return;
		}
	},
	flushRawStdout: async () => {
		while (true) {
			const tail = rpcIo.writeTail;
			await tail;
			if (tail === rpcIo.writeTail) break;
		}
		if (rpcIo.flushError) {
			rpcIo.stdoutFailed = true;
			throw rpcIo.flushError;
		}
		if (rpcIo.stdoutFailed) {
			throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
		}
	},
}));

vi.mock("../src/utils/interactive-engine-env.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils/interactive-engine-env.ts")>()),
	isInteractiveEngineChild: () => false,
}));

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

vi.mock("../src/modes/rpc/jsonl.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/modes/rpc/jsonl.js")>();
	return {
		...actual,
		attachJsonlLineReader: vi.fn(
			(_stream: NodeJS.ReadableStream, onLine: (line: string) => void, options?: JsonlReaderOptions) =>
				actual.attachJsonlLineReader(rpcIo.stdin!, onLine, options),
		),
	};
});

type Listener = (...args: never[]) => void;

async function startStandaloneRpc() {
	resetRpcIo();
	const harness: Harness = await createHarness();
	const dispose = vi.fn(async () => {});
	const runtimeHost = {
		session: harness.session,
		services: { agentDir: harness.tempDir },
		dispose,
		setRebindSession: vi.fn(),
		setBeforeSessionInvalidate: vi.fn(),
	} as unknown as AgentSessionRuntime;

	const signalHandlers = new Map<string, Listener>();
	const realOn = process.on.bind(process);
	vi.spyOn(process, "on").mockImplementation(((event: string, listener: Listener) => {
		if (event === "SIGTERM" || event === "SIGHUP") signalHandlers.set(event, listener);
		return realOn(event, listener);
	}) as typeof process.on);

	const stdin = rpcIo.stdin!;
	let stdinEnded = false;
	stdin.on("end", () => {
		stdinEnded = true;
	});
	vi.spyOn(process.stdin, "on").mockImplementation(((event: string, listener: Listener) => {
		if (event === "end") stdin.on("end", listener);
		return process.stdin;
	}) as typeof process.stdin.on);
	vi.spyOn(process.stdin, "off").mockImplementation(((event: string, listener: Listener) => {
		if (event === "end") stdin.off("end", listener);
		return process.stdin;
	}) as typeof process.stdin.off);
	vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
	vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);

	const bound = vi.spyOn(harness.session.agent, "subscribe");
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);

	void runRpcMode(runtimeHost);
	await vi.waitFor(() => assert.ok(bound.mock.calls.length > 0 && signalHandlers.has("SIGTERM")));

	return {
		stdin,
		harness,
		dispose,
		stdinEnded: () => stdinEnded,
		signal: (sig: "SIGTERM" | "SIGHUP" = "SIGTERM") => signalHandlers.get(sig)?.(),
		exitCodes: () => exit.mock.calls.map((call) => call[0]),
		waitForExit: async () => {
			await vi.waitFor(() => assert.ok(exit.mock.calls.length >= 1));
			return exit.mock.calls[0]?.[0];
		},
		drainedRecords: () => rpcIo.drained.map((line) => JSON.parse(line) as Record<string, unknown>),
		cleanup: () => harness.cleanup(),
	};
}

describe("RPC stdout backpressure and EOF reply conservation (#6931)", () => {
	beforeEach(() => {
		resetRpcIo();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("emits and drains every parse reply before exiting 0 when stdout is backpressured at EOF (#6931)", async () => {
		const rpc = await startStandaloneRpc();
		try {
			rpcIo.backpressured = true;
			const count = 19;
			rpc.stdin.write('{"invalid":\n'.repeat(count));
			rpc.stdin.end();

			// Wait until stdin has reached EOF AND the first parse reply is blocked on stdout backpressure.
			await vi.waitFor(() => {
				assert.equal(rpc.stdinEnded(), true);
				assert.equal(rpcIo.pendingWrites.length, 1);
			});
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.deepEqual(rpc.exitCodes(), [], "must not exit before backpressured replies drain");
			assert.equal(rpc.dispose.mock.calls.length, 0, "must not dispose runtime while queued replies remain");

			// Unpause stdout (as when the peer drains the sentinel bytes after a stall).
			releaseAllWrites();

			const exitCode = await rpc.waitForExit();
			const parseReplies = rpc
				.drainedRecords()
				.filter((record) => record.type === "response" && record.command === "parse" && record.success === false);
			assert.equal(exitCode, 0);
			assert.equal(parseReplies.length, count);
		} finally {
			rpc.cleanup();
		}
	});

	test("emits replies for >256KB multi-turn batches, valid commands, and unterminated final lines at EOF (#6931)", async () => {
		const rpc = await startStandaloneRpc();
		try {
			rpcIo.backpressured = true;
			const pad = "x".repeat(4096);
			const validCount = 70; // > 256 KiB total so attachJsonlLineReader spans multiple turns
			let payload = "";
			for (let i = 0; i < validCount; i += 1) {
				payload += `${JSON.stringify({ id: `req-${i}-${pad}`, type: "get_state" })}\n`;
			}
			// Final unterminated malformed record with no trailing LF
			payload += '{"invalid":';
			rpc.stdin.write(payload);
			rpc.stdin.end();

			// Wait until stdin has emitted EOF and backpressure is holding the first response.
			await vi.waitFor(() => {
				assert.equal(rpc.stdinEnded(), true);
				assert.equal(rpcIo.pendingWrites.length, 1);
			});
			await new Promise((resolve) => setTimeout(resolve, 40));
			releaseAllWrites();

			const exitCode = await rpc.waitForExit();
			const records = rpc.drainedRecords();
			const stateReplies = records.filter(
				(record) => record.type === "response" && record.command === "get_state" && record.success === true,
			);
			const parseReplies = records.filter(
				(record) => record.type === "response" && record.command === "parse" && record.success === false,
			);
			assert.equal(exitCode, 0);
			assert.equal(stateReplies.length, validCount);
			assert.equal(parseReplies.length, 1);
		} finally {
			rpc.cleanup();
		}
	});

	test("exits non-zero instead of 0 when stdout breaks with EPIPE while replies are pending at EOF (#6931)", async () => {
		const rpc = await startStandaloneRpc();
		try {
			rpcIo.backpressured = true;
			rpc.stdin.write('{"invalid":\n'.repeat(19));
			rpc.stdin.end();

			await vi.waitFor(() => {
				assert.equal(rpc.stdinEnded(), true);
				assert.equal(rpcIo.pendingWrites.length, 1);
			});
			failStdout(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

			const exitCode = await rpc.waitForExit();
			assert.notEqual(exitCode, 0);
			assert.equal(exitCode, 1);
		} finally {
			rpc.cleanup();
		}
	});

	test("exits non-zero instead of 0 when flushRawStdout fails at EOF (#6931)", async () => {
		const rpc = await startStandaloneRpc();
		try {
			rpcIo.flushError = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
			rpc.stdin.end('{"invalid":\n');

			const exitCode = await rpc.waitForExit();
			assert.notEqual(exitCode, 0);
			assert.equal(exitCode, 1);
		} finally {
			rpc.cleanup();
		}
	});

	test("stops draining queued input immediately and exits 143 on SIGTERM during backpressured EOF drain (#6931)", async () => {
		const rpc = await startStandaloneRpc();
		try {
			rpcIo.backpressured = true;
			rpc.stdin.write('{"invalid":\n'.repeat(19));
			rpc.stdin.end();

			await vi.waitFor(() => {
				assert.equal(rpc.stdinEnded(), true);
				assert.equal(rpcIo.pendingWrites.length, 1);
			});
			rpc.signal("SIGTERM");

			const exitCode = await rpc.waitForExit();
			releaseAllWrites();
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(exitCode, 143);
			assert.equal(rpcIo.written.length, 1, "must not execute remaining queued records after SIGTERM");
		} finally {
			rpc.cleanup();
		}
	});

	test("unblocks pending extension UI dialogs on stdin EOF so shutdown terminates cleanly (#6931)", async () => {
		const rpc = await startStandaloneRpc();
		try {
			const ui = rpc.harness.session.extensionRunner.getUIContext();
			const dialogResult = ui.confirm("Proceed?", "Waiting on stdin");
			await vi.waitFor(() =>
				assert.ok(
					rpc
						.drainedRecords()
						.some((record) => record.type === "extension_ui_request" && record.method === "confirm"),
				),
			);

			rpc.stdin.end();
			assert.equal(await dialogResult, false);
			assert.equal(await rpc.waitForExit(), 0);
		} finally {
			rpc.cleanup();
		}
	});

	test("shuts down cleanly after stdin EOF once an in-flight manual compaction finishes (#6931)", async () => {
		const rpc = await startStandaloneRpc();
		try {
			const session = rpc.harness.session as unknown as {
				_compactionAbortController?: AbortController;
				_emit: (event: Record<string, unknown>) => void;
			};
			session._compactionAbortController = new AbortController();
			assert.equal(rpc.harness.session.isCompacting, true);

			rpc.stdin.end();
			await vi.waitFor(() => assert.equal(rpc.stdinEnded(), true));
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.deepEqual(rpc.exitCodes(), [], "must wait for in-flight compaction before exiting");

			session._compactionAbortController = undefined;
			session._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted: false,
				willRetry: false,
			});

			assert.equal(await rpc.waitForExit(), 0);
		} finally {
			rpc.cleanup();
		}
	});

	test("shuts down cleanly after stdin EOF once auto-compaction clears isCompacting after compaction_end (#6931)", async () => {
		const rpc = await startStandaloneRpc();
		try {
			const session = rpc.harness.session as unknown as {
				_autoCompactionAbortController?: AbortController;
				_autoCompactionCompletion?: Promise<void>;
				_emit: (event: Record<string, unknown>) => void;
			};
			const completion = Promise.withResolvers<void>();
			session._autoCompactionAbortController = new AbortController();
			session._autoCompactionCompletion = completion.promise;
			assert.equal(rpc.harness.session.isCompacting, true);

			rpc.stdin.end();
			await vi.waitFor(() => assert.equal(rpc.stdinEnded(), true));

			// Auto-compaction emits compaction_end before awaiting session_compact_failed and running finally.
			session._emit({
				type: "compaction_end",
				reason: "threshold",
				result: undefined,
				aborted: false,
				willRetry: false,
			});
			await new Promise((resolve) => setTimeout(resolve, 40));
			assert.deepEqual(rpc.exitCodes(), [], "must not exit before auto-compaction finally clears isCompacting");

			session._autoCompactionAbortController = undefined;
			completion.resolve();
			session._autoCompactionCompletion = undefined;

			assert.equal(await rpc.waitForExit(), 0);
		} finally {
			rpc.cleanup();
		}
	});
});
