import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import { waitForIntercomPeer } from "../../../packages/intercom/session-recovery.js";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../src/core/agent-session-runtime.js";
import { createUnstartedAgentSessionFromServices } from "../src/core/agent-session-services.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { SessionManager } from "../src/core/session-manager.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { RECEIPT_LOOKUP_TIMEOUT_MS } from "../src/modes/interactive/interactive-queueing.ts";
import { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.js";
import { rpcTransportError } from "../src/modes/rpc/rpc-transport-error.ts";
import {
	readInteractiveEngineBootstrap,
	writeInteractiveEngineBootstrap,
} from "../src/utils/interactive-engine-bootstrap.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const harnesses: Harness[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	while (cleanups.length > 0) await cleanups.pop()?.();
});

describe("post-crash subagent recovery (PR A)", () => {
	test("startPendingRecoveryRestore runs session_recovery_restore with engineRestart:true, skips replay/turns, and does not poison Intercom restore on a subsequent startPendingRecovery", async () => {
		const seen: Array<{ type: string; reason: string; engineRestart?: boolean }> = [];
		let subagentsRestored = false;
		let intercomRestored = false;
		const h = await createHarness({
			extensionFactories: [
				(atomic) => {
					// Subagents-like handler: restores once per session (even when called on both restart and full).
					atomic.on("session_recovery_restore", (event) => {
						seen.push({
							type: event.type,
							reason: event.reason,
							...(event.engineRestart === true ? { engineRestart: true } : {}),
						});
						if (subagentsRestored) return undefined;
						subagentsRestored = true;
						return { notices: ["Subagent worker could not be restored and is gone."] };
					});
					// Intercom-like handler: skips engineRestart:true, runs on full startPendingRecovery.
					atomic.on("session_recovery_restore", (event) => {
						if (event.engineRestart === true) return undefined;
						intercomRestored = true;
						return { notices: ["Intercom closed 1 finished child ask."] };
					});
					atomic.on("session_recovery_replay", (event) => {
						seen.push({ type: event.type, reason: event.reason });
						return undefined;
					});
				},
			],
		});
		harnesses.push(h);
		// Seed a pending protected streaming delivery so full recovery would emit session_recovery_replay.
		await h.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "earlier work" }],
			timestamp: 1,
		});
		await h.sessionManager.appendCustomMessageEntry(
			"intercom_message",
			"interrupted message",
			true,
			{ from: { name: "peer" } },
			true,
			{ delivery: "steer" },
			"intercom:1",
		);

		const restoreOnly = await h.session.startPendingRecoveryRestore("resume");

		assert.deepEqual(seen, [{ type: "session_recovery_restore", reason: "resume", engineRestart: true }]);
		assert.equal(restoreOnly.replayed, 0, "post-crash restore never replays interrupted deliveries");
		assert.deepEqual(restoreOnly.notices, ["Subagent worker could not be restored and is gone."]);
		assert.equal(intercomRestored, false, "Intercom skips engineRestart:true restore");
		assert.equal(h.faux.state.callCount, 0, "post-crash restore never starts a model turn");

		// A subsequent startPendingRecovery("startup") on the SAME session must still run the full restore phase
		// so Intercom runs and posts its own notice, without re-posting the subagent notice.
		const full = await h.session.startPendingRecovery("startup");
		assert.equal(intercomRestored, true, "Intercom restore still runs on subsequent startPendingRecovery");
		assert.deepEqual(full.notices, ["Intercom closed 1 finished child ask."]);
		const noticeEntries = h.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "session-recovery-notice");
		assert.equal(noticeEntries.length, 2, "each phase posts its own distinct notice once");
		assert.ok(String(noticeEntries[0]!.content).includes("Subagent worker could not be restored"));
		assert.ok(!String(noticeEntries[1]!.content).includes("Subagent worker could not be restored"));
		assert.ok(String(noticeEntries[1]!.content).includes("Intercom closed 1 finished child ask."));
	});

	test("concurrent startPendingRecoveryRestore while startPendingRecovery awaits session_recovery_replay never posts duplicate notices", async () => {
		const replayGate = Promise.withResolvers<void>();
		const replayReached = Promise.withResolvers<void>();
		let restoreCalls = 0;
		const h = await createHarness({
			extensionFactories: [
				(atomic) => {
					atomic.on("session_recovery_restore", () => {
						restoreCalls += 1;
						return { notices: ["Subagent alpha could not be restored and is gone."] };
					});
					atomic.on("session_recovery_replay", async () => {
						replayReached.resolve();
						await replayGate.promise;
						return { notices: ["Deferred 1 interrupted delivery."] };
					});
				},
			],
		});
		harnesses.push(h);
		await h.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "earlier work" }],
			timestamp: 1,
		});
		await h.sessionManager.appendCustomMessageEntry(
			"intercom_message",
			"interrupted message",
			true,
			{ from: { name: "peer" } },
			true,
			{ delivery: "steer" },
			"intercom:race-1",
		);

		const fullPromise = h.session.startPendingRecovery("startup");
		try {
			await replayReached.promise;

			// Race: post-crash restore arrives while full recovery is suspended inside session_recovery_replay.
			const restartReport = await h.session.startPendingRecoveryRestore("resume");
			assert.equal(restoreCalls, 1, "restart-only reuses in-flight full restore instead of emitting a second time");
			assert.deepEqual(restartReport.notices, []);
		} finally {
			replayGate.resolve();
		}
		await fullPromise;

		const noticeEntries = h.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "session-recovery-notice");
		assert.equal(
			noticeEntries.length,
			1,
			"restore notice posted exactly once, never duplicated across the replay await",
		);
		const content = String(noticeEntries[0]!.content);
		assert.ok(content.includes("Subagent alpha could not be restored"));
		assert.ok(content.includes("Deferred 1 interrupted delivery."));
	});

	test("waitForIntercomPeer returns false immediately when its AbortSignal aborts instead of waiting for timeoutMs", async () => {
		const controller = new AbortController();
		let polls = 0;
		const startedAt = Date.now();
		setTimeout(() => controller.abort(), 30);
		const found = await waitForIntercomPeer(
			{
				listSessions: async () => {
					polls += 1;
					return [];
				},
			},
			{ name: "worker-1", timeoutMs: 15_000, signal: controller.signal } as never,
		);
		const elapsedMs = Date.now() - startedAt;
		assert.equal(found, false);
		assert.ok(polls >= 1);
		assert.ok(elapsedMs < 1_000, `expected immediate abort (<1000ms), took ${elapsedMs}ms`);
	});

	test("InteractiveEngineBootstrap round-trips restarted:true for replacement engines and omits it on initial start", () => {
		const initial = writeInteractiveEngineBootstrap({ hostPid: process.pid, guardFile: "/tmp/guard" });
		cleanups.push(() => rmSync(initial.directory, { recursive: true, force: true }));
		const initialRead = readInteractiveEngineBootstrap(initial.path);
		assert.equal(initialRead?.restarted, undefined);

		const replaced = writeInteractiveEngineBootstrap({
			hostPid: process.pid,
			guardFile: "/tmp/guard",
			restarted: true,
		});
		cleanups.push(() => rmSync(replaced.directory, { recursive: true, force: true }));
		const replacedRead = readInteractiveEngineBootstrap(replaced.path);
		assert.equal(replacedRead?.restarted, true);
	});

	test("IsolatedInteractiveRuntime.startPendingRecoveryRestore degrades silently on older engines without the RPC and on transport loss", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "post-crash-runtime-"));
		const agentDir = mkdtempSync(join(tmpdir(), "post-crash-agent-"));
		const faux = registerFauxProvider();
		const model = faux.getModel();
		const authStorage = AuthStorage.inMemory({ [model.provider]: { type: "api_key", key: "faux-key" } });
		const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: null });
		const createRuntime: CreateAgentSessionRuntimeFactory = async (opts) => {
			const services = await createAgentSessionServices({
				cwd: opts.cwd,
				agentDir: opts.agentDir,
				modelRuntime,
				resourceLoaderOptions: {
					cwd: opts.cwd,
					agentDir: opts.agentDir,
					builtinPackagePaths: [],
					extensionFactories: [],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			});
			const created = await createUnstartedAgentSessionFromServices({
				services,
				sessionManager: opts.sessionManager,
				model,
				builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};
		const local = await createAgentSessionRuntime(createRuntime, {
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
		});
		const calls: string[] = [];
		let mode: "unknown" | "transport" = "unknown";
		const fakeClient = {
			onEvent: () => () => {},
			onQueuedDeliveryChange: () => () => {},
			onExtensionUIRequest: () => () => {},
			onGenerationEnded: () => () => {},
			onInteractiveEngineMessage: () => () => {},
			onInteractiveEngineKeybindingState: () => () => {},
			getGeneration: () => 2,
			getEnginePid: () => 12345,
			getReadyEngineChildPid: () => 12345,
			stop: async () => {},
			requestInternal: async (cmd: { type: string }) => {
				calls.push(cmd.type);
				if (mode === "unknown") throw new Error("Unknown command: start_pending_recovery_restore");
				throw rpcTransportError("Agent process stopped");
			},
		};
		const runtime = new IsolatedInteractiveRuntime(local, createRuntime, fakeClient as never);
		cleanups.push(async () => {
			await runtime.dispose();
			faux.unregister();
			rmSync(cwd, { recursive: true, force: true });
			rmSync(agentDir, { recursive: true, force: true });
		});

		const oldEngineReport = await runtime.startPendingRecoveryRestore("resume");
		assert.deepEqual(calls, ["start_pending_recovery_restore"]);
		assert.deepEqual(oldEngineReport, { replayed: 0, dropped: 0, completions: 0, notices: [] });

		mode = "transport";
		const secondCrashReport = await runtime.startPendingRecoveryRestore("resume");
		assert.deepEqual(secondCrashReport, { replayed: 0, dropped: 0, completions: 0, notices: [] });
	});

	test("InteractiveMode runs restore-only recovery on onEngineRecovered(true), skips on replaced=false or shutdown, and does nothing on in-process host", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "post-crash-mode-"));
		const agentDir = mkdtempSync(join(tmpdir(), "post-crash-mode-agent-"));
		const faux = registerFauxProvider();
		const model = faux.getModel();
		const authStorage = AuthStorage.inMemory({ [model.provider]: { type: "api_key", key: "faux-key" } });
		const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: null });
		const createRuntime: CreateAgentSessionRuntimeFactory = async (opts) => {
			const services = await createAgentSessionServices({
				cwd: opts.cwd,
				agentDir: opts.agentDir,
				modelRuntime,
				resourceLoaderOptions: {
					cwd: opts.cwd,
					agentDir: opts.agentDir,
					builtinPackagePaths: [],
					extensionFactories: [],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					noContextFiles: true,
				},
			});
			const created = await createUnstartedAgentSessionFromServices({
				services,
				sessionManager: opts.sessionManager,
				model,
				builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			});
			return { ...created, services, diagnostics: services.diagnostics };
		};
		const local = await createAgentSessionRuntime(createRuntime, {
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
		});
		const calls: string[] = [];
		const fakeClient = {
			onEvent: () => () => {},
			onQueuedDeliveryChange: () => () => {},
			onExtensionUIRequest: () => () => {},
			onGenerationEnded: () => () => {},
			onInteractiveEngineMessage: () => () => {},
			onInteractiveEngineKeybindingState: () => () => {},
			getGeneration: () => 2,
			getEnginePid: () => 12345,
			getReadyEngineChildPid: () => 12345,
			stop: async () => {},
			requestInternal: async (cmd: { type: string }) => {
				calls.push(cmd.type);
				return { replayed: 0, dropped: 0, completions: 0, notices: [] };
			},
		};
		const runtime = new IsolatedInteractiveRuntime(local, createRuntime, fakeClient as never);
		const terminal = {
			columns: 80,
			rows: 24,
			kittyProtocolActive: true,
			start() {},
			stop() {},
			async drainInput() {},
			write() {},
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			setProgress() {},
			setProgramStatus() {},
		};
		const interactiveMode = new InteractiveMode(runtime, { terminal });
		cleanups.push(async () => {
			interactiveMode.stop();
			await runtime.dispose();
			faux.unregister();
			rmSync(cwd, { recursive: true, force: true });
			rmSync(agentDir, { recursive: true, force: true });
		});

		const publishRecovery = (runtime as unknown as { publishRecovery(replaced: boolean): void }).publishRecovery.bind(
			runtime,
		);
		publishRecovery(false);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(calls, [], "replaced=false never triggers post-crash restore");

		publishRecovery(true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(calls, ["start_pending_recovery_restore"]);

		interactiveMode.isShuttingDown = true;
		publishRecovery(true);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.deepEqual(calls, ["start_pending_recovery_restore"], "shutdown never triggers post-crash restore");
	});
});

/** An isolated runtime over `client`, as a host has one, with a local session it never uses here. */
async function isolatedRuntime(client: object): Promise<IsolatedInteractiveRuntime> {
	const cwd = mkdtempSync(join(tmpdir(), "post-crash-lookup-"));
	const agentDir = mkdtempSync(join(tmpdir(), "post-crash-lookup-agent-"));
	const faux = registerFauxProvider();
	const model = faux.getModel();
	const authStorage = AuthStorage.inMemory({ [model.provider]: { type: "api_key", key: "faux-key" } });
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: null });
	const createRuntime: CreateAgentSessionRuntimeFactory = async (opts) => {
		const services = await createAgentSessionServices({
			cwd: opts.cwd,
			agentDir: opts.agentDir,
			modelRuntime,
			resourceLoaderOptions: {
				cwd: opts.cwd,
				agentDir: opts.agentDir,
				builtinPackagePaths: [],
				extensionFactories: [],
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			},
		});
		const created = await createUnstartedAgentSessionFromServices({
			services,
			sessionManager: opts.sessionManager,
			model,
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		});
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const local = await createAgentSessionRuntime(createRuntime, {
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(cwd),
	});
	const runtime = new IsolatedInteractiveRuntime(local, createRuntime, {
		onEvent: () => () => {},
		onQueuedDeliveryChange: () => () => {},
		onExtensionUIRequest: () => () => {},
		onGenerationEnded: () => () => {},
		onInteractiveEngineMessage: () => () => {},
		onInteractiveEngineKeybindingState: () => () => {},
		getGeneration: () => 2,
		getEnginePid: () => 12345,
		getReadyEngineChildPid: () => 12345,
		stop: async () => {},
		...client,
	} as never);
	cleanups.push(async () => {
		await runtime.dispose();
		faux.unregister();
		rmSync(cwd, { recursive: true, force: true });
		rmSync(agentDir, { recursive: true, force: true });
	});
	return runtime;
}

describe("the replacement's restore and the receipt lookups of the same recovery", () => {
	const taken = [{ receipt: { id: "receipt-1", after: 4, epoch: "epoch-1", local: true as const } }];
	const child = { sessionId: "child-session", sessionFile: "/sessions/child.jsonl" };

	test("the restore, though asked for first, starts once a lookup of the sessions it writes is answered", async () => {
		const calls: string[] = [];
		const answer = Promise.withResolvers<{ saved: string[]; absent: string[] }>();
		const runtime = await isolatedRuntime({
			findQueuedMessages: () => {
				calls.push("find_queued_messages");
				return answer.promise;
			},
			requestInternal: async (command: { type: string }) => {
				calls.push(command.type);
				return { replayed: 0, dropped: 0, completions: 0, notices: [] };
			},
		});

		// As a recovery's listeners run: the host's restore first, then the lookup of a subagent's lost messages.
		const restored = runtime.startPendingRecoveryRestore("resume");
		const found = runtime.findQueuedMessages(taken, child);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(
			calls,
			["find_queued_messages"],
			"the restore waits while the lookup reads the subagent's session",
		);

		answer.resolve({ saved: [], absent: ["receipt-1"] });
		assert.deepEqual([...(await found).absent], ["receipt-1"]);
		await restored;
		assert.deepEqual(calls, ["find_queued_messages", "start_pending_recovery_restore"]);
	});

	test("a lookup that is not answered holds the restore no longer than the host waits for it", async () => {
		const calls: string[] = [];
		const runtime = await isolatedRuntime({
			findQueuedMessages: () => {
				calls.push("find_queued_messages");
				return new Promise(() => {});
			},
			requestInternal: async (command: { type: string }) => {
				calls.push(command.type);
				return { replayed: 0, dropped: 0, completions: 0, notices: [] };
			},
		});

		const restored = runtime.startPendingRecoveryRestore("resume");
		void runtime.findQueuedMessages(taken, child);
		await new Promise((resolve) => setTimeout(resolve, RECEIPT_LOOKUP_TIMEOUT_MS / 2));
		assert.deepEqual(calls, ["find_queued_messages"]);
		await restored;
		assert.deepEqual(calls, ["find_queued_messages", "start_pending_recovery_restore"]);
	});

	test("disposing the runtime while waiting for a lookup ends the restore promptly without sending it", async () => {
		const calls: string[] = [];
		const runtime = await isolatedRuntime({
			findQueuedMessages: () => {
				calls.push("find_queued_messages");
				return new Promise(() => {});
			},
			requestInternal: async (command: { type: string }) => {
				calls.push(command.type);
				return { replayed: 0, dropped: 0, completions: 0, notices: [] };
			},
		});

		const startedAt = performance.now();
		const restored = runtime.startPendingRecoveryRestore("resume");
		void runtime.findQueuedMessages(taken, child);
		await new Promise((resolve) => setTimeout(resolve, 25));
		await runtime.dispose();
		const report = await restored;
		const elapsedMs = performance.now() - startedAt;

		assert.deepEqual(report, { replayed: 0, dropped: 0, completions: 0, notices: [] });
		assert.deepEqual(calls, ["find_queued_messages"]);
		assert.ok(
			elapsedMs < RECEIPT_LOOKUP_TIMEOUT_MS / 2,
			`expected disposal to abort the wait promptly, took ${Math.round(elapsedMs)}ms`,
		);
	});

	test("a restore started for a generation that dies during the lookup wait never fires into the replacement generation", async () => {
		const calls: Array<{ type: string; generation: number }> = [];
		let generation = 2;
		const endedListeners = new Set<(event: { generation: number; expected: boolean; reason: string }) => void>();
		const answer = Promise.withResolvers<{ saved: string[]; absent: string[] }>();
		const runtime = await isolatedRuntime({
			getGeneration: () => generation,
			onGenerationEnded: (listener: (event: { generation: number; expected: boolean; reason: string }) => void) => {
				endedListeners.add(listener);
				return () => endedListeners.delete(listener);
			},
			restart: async () => {},
			findQueuedMessages: () => {
				calls.push({ type: "find_queued_messages", generation });
				return answer.promise;
			},
			requestInternal: async (command: { type: string }) => {
				calls.push({ type: command.type, generation });
				return { replayed: 0, dropped: 0, completions: 0, notices: [] };
			},
		});

		const startedAt = performance.now();
		const staleRestore = runtime.startPendingRecoveryRestore("resume");
		void runtime.findQueuedMessages(taken, child);
		await new Promise((resolve) => setTimeout(resolve, 25));

		// Generation 2 ends and advances to generation 3 while the gen-2 lookup is still pending.
		generation = 3;
		for (const listener of endedListeners) listener({ generation: 2, expected: true, reason: "shutdown" });
		const report = await staleRestore;
		const elapsedMs = performance.now() - startedAt;

		// Even if the stale gen-2 lookup later settles, gen-2's restore must never send into gen 3.
		answer.resolve({ saved: [], absent: ["receipt-1"] });
		await new Promise((resolve) => setTimeout(resolve, 25));

		assert.deepEqual(report, { replayed: 0, dropped: 0, completions: 0, notices: [] });
		assert.deepEqual(calls, [{ type: "find_queued_messages", generation: 2 }]);
		assert.ok(
			elapsedMs < RECEIPT_LOOKUP_TIMEOUT_MS / 2,
			`expected generation change to abort the stale wait promptly, took ${Math.round(elapsedMs)}ms`,
		);
	});

	test("a hanging lookup from an earlier generation never delays a newer generation's restore", async () => {
		const calls: Array<{ type: string; generation: number }> = [];
		let generation = 2;
		const runtime = await isolatedRuntime({
			getGeneration: () => generation,
			findQueuedMessages: () => {
				calls.push({ type: "find_queued_messages", generation });
				return new Promise(() => {});
			},
			requestInternal: async (command: { type: string }) => {
				calls.push({ type: command.type, generation });
				return { replayed: 0, dropped: 0, completions: 0, notices: [] };
			},
		});

		// Gen 2 starts a lookup that hangs forever, then gen 3 replaces it.
		void runtime.findQueuedMessages(taken, child);
		generation = 3;

		const startedAt = performance.now();
		await runtime.startPendingRecoveryRestore("resume");
		const elapsedMs = performance.now() - startedAt;

		assert.deepEqual(calls, [
			{ type: "find_queued_messages", generation: 2 },
			{ type: "start_pending_recovery_restore", generation: 3 },
		]);
		assert.ok(
			elapsedMs < RECEIPT_LOOKUP_TIMEOUT_MS / 2,
			`expected gen-3 restore not to wait on gen-2 lookup, took ${Math.round(elapsedMs)}ms`,
		);
	});
});
