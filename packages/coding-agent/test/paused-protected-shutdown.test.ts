import { afterEach, describe, expect, test, vi } from "vitest";
import { PROTECTED_RECONCILIATION_CUSTOM_TYPE } from "../src/core/agent-session-persistent-custom-messages.ts";
import { AgentSessionRuntime, type CreateAgentSessionRuntimeFactory } from "../src/core/agent-session-runtime.ts";
import type { AgentSessionServices } from "../src/core/agent-session-services.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

type ShutdownContext = {
	isShuttingDown: boolean;
	/** The quit keeps its signal handlers once the screen stopped; removed by the test. */
	signalCleanupHandlers: Array<() => void>;
	runtimeHost: AgentSessionRuntime;
	themeController: { disableAutoSync(): void };
	ui: { terminal: { drainInput(maxMs: number, idleMs: number): Promise<void> } };
	stop(): void;
	sessionManager: Harness["session"]["sessionManager"];
};

const shutdown = Reflect.get(InteractiveMode.prototype, "shutdown") as (
	this: ShutdownContext,
	options?: { fromSignal?: boolean },
) => Promise<void>;

function runtimeFor(harness: Harness): AgentSessionRuntime {
	const unusedFactory = (async () => {
		throw new Error("replacement factory must not run during shutdown");
	}) as CreateAgentSessionRuntimeFactory;
	return new AgentSessionRuntime(
		harness.session,
		{ cwd: harness.session.sessionManager.getCwd(), agentDir: harness.tempDir } as AgentSessionServices,
		unusedFactory,
	);
}

async function queueProtectedBatchHold(harness: Harness): Promise<void> {
	harness.session.pauseQueuedMessages();
	await harness.session.sendCustomMessages(
		[
			{
				customType: "paused-shutdown-protected-card",
				content: [{ type: "text", text: "persist first without a provider turn" }],
				display: true,
				details: { retained: true },
			},
			{
				customType: "paused-shutdown-protected-card",
				content: [{ type: "text", text: "persist second without a provider turn" }],
				display: true,
				details: { retained: true },
			},
		],
		{ triggerTurn: true, persistWhenStreaming: true },
	);
}

function hiddenEntries(harness: Harness) {
	return harness.session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom_message" && entry.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE);
}

describe("paused protected reconciliation shutdown", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	test("AgentSessionRuntime.dispose persists a held protected reconciliation without starting a turn", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		await queueProtectedBatchHold(harness);
		const responsesBeforeDispose = harness.getPendingResponseCount();

		await expect(runtimeFor(harness).dispose()).resolves.toBeUndefined();

		expect(harness.getPendingResponseCount()).toBe(responsesBeforeDispose);
		expect(hiddenEntries(harness)).toHaveLength(2);
		expect(
			hiddenEntries(harness).map((entry) => (entry.type === "custom_message" ? entry.content : undefined)),
		).toEqual([
			[{ type: "text", text: "persist first without a provider turn" }],
			[{ type: "text", text: "persist second without a provider turn" }],
		]);
	});

	test.each([false, true])("quit saves queued notices (pause released: %s)", async (released) => {
		const harness = await createHarness();
		harnesses.push(harness);
		await queueProtectedBatchHold(harness);
		if (released) expect(await harness.session.resumeQueuedMessages()).toBe(true);
		const events: string[] = [];
		const exit = new Error("test process exit");
		vi.spyOn(process, "exit").mockImplementation((() => {
			throw exit;
		}) as typeof process.exit);
		const context: ShutdownContext = {
			isShuttingDown: false,
			signalCleanupHandlers: [],
			runtimeHost: runtimeFor(harness),
			themeController: {
				disableAutoSync() {
					events.push("theme");
				},
			},
			ui: {
				terminal: {
					async drainInput() {
						events.push("drain");
					},
				},
			},
			stop() {
				events.push("stop");
			},
			sessionManager: harness.session.sessionManager,
		};

		try {
			await expect(shutdown.call(context)).rejects.toBe(exit);
		} finally {
			for (const cleanup of context.signalCleanupHandlers.splice(0)) cleanup();
		}

		expect(context.isShuttingDown).toBe(true);
		expect(events).toEqual(["theme", "drain", "stop"]);
		expect(harness.faux.state.callCount).toBe(0);
		const manager = harness.sessionManager;
		const reopened = await SessionManager.open(manager.getSessionStore(), manager.getSessionId());
		expect(
			reopened
				.buildSessionContext()
				.messages.flatMap((message) =>
					message.role === "custom" && message.customType === PROTECTED_RECONCILIATION_CUSTOM_TYPE
						? [message.content]
						: [],
				),
		).toEqual([
			[{ type: "text", text: "persist first without a provider turn" }],
			[{ type: "text", text: "persist second without a provider turn" }],
		]);
	});
});
