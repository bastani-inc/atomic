import type { AssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";

const order = vi.hoisted(() => [] as string[]);

vi.mock("../src/core/agent-session-snapshots.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/agent-session-snapshots.js")>();
	return {
		...actual,
		saveSnapshotAtSessionEnd: vi.fn(async () => {
			order.push("save");
			return undefined;
		}),
	};
});

const { runPrintMode } = await import("../src/modes/print-mode.ts");
const { saveSnapshotAtSessionEnd } = await import("../src/core/agent-session-snapshots.js");

function assistantMessage(): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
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
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function createRuntimeHost() {
	const session = {
		sessionManager: { getHeader: () => undefined, getSessionId: () => "session-end-save" },
		agent: { waitForIdle: async () => {} },
		_sealQueuedMessages: vi.fn(),
		state: { messages: [assistantMessage()] },
		extensionRunner: { hasHandlers: () => false, emit: vi.fn(async () => {}) },
		bindExtensions: vi.fn(async () => {}),
		subscribe: vi.fn(() => () => {}),
		getToolDefinition: vi.fn(() => undefined),
		prompt: vi.fn(async () => {}),
		getPersistenceFailure: () => undefined,
		reload: vi.fn(async () => {}),
	};
	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {
			order.push("dispose");
		}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	order.length = 0;
});

describe("the end of a print run", () => {
	it("saves the worktree snapshot of its session once, before the session is disposed", async () => {
		const runtimeHost = createRuntimeHost();
		await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], { mode: "json" });

		expect(saveSnapshotAtSessionEnd).toHaveBeenCalledTimes(1);
		expect(saveSnapshotAtSessionEnd).toHaveBeenCalledWith(runtimeHost.session);
		expect(order).toEqual(["save", "dispose"]);
	});
});
