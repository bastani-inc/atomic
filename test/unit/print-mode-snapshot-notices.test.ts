import assert from "node:assert/strict";
import type { AssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import { runPrintMode } from "../../packages/coding-agent/src/modes/print-mode.js";

function assistantReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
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

/** A runtime whose session sends `events` to its listeners while it answers the prompt. */
function runtimeSending(events: readonly Record<string, unknown>[]) {
	const listeners: ((event: Record<string, unknown>) => void)[] = [];
	const messages: AssistantMessage[] = [];
	const extensionRunner = { hasHandlers: () => false, emit: vi.fn(async () => {}) };
	const session = {
		sessionManager: { getHeader: () => undefined, getSessionId: () => "print-snapshot-notices" },
		agent: { waitForIdle: async () => {} },
		_sealQueuedMessages: () => {},
		state: { messages },
		extensionRunner,
		bindExtensions: vi.fn(async () => {}),
		subscribe: vi.fn((listener: (event: Record<string, unknown>) => void) => {
			listeners.push(listener);
			return () => {};
		}),
		getToolDefinition: vi.fn(() => undefined),
		prompt: vi.fn(async () => {
			for (const event of events) for (const listener of listeners) listener(event);
			messages.push(assistantReply("the answer"));
		}),
		getPersistenceFailure: () => undefined,
		reload: vi.fn(async () => {}),
	};
	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {}),
		setRebindSession: vi.fn(),
	};
}

async function printRun(mode: "text" | "json", events: readonly Record<string, unknown>[]) {
	const err = vi.spyOn(console, "error").mockImplementation(() => {});
	const stdout: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
		stdout.push(String(chunk));
		const done = rest.find((arg) => typeof arg === "function") as ((error?: Error) => void) | undefined;
		done?.();
		return true;
	}) as typeof process.stdout.write);
	const code = await runPrintMode(runtimeSending(events) as unknown as Parameters<typeof runPrintMode>[0], {
		mode,
		initialMessage: "go",
	});
	return { code, err: err.mock.calls.map(([line]) => String(line)), stdout: stdout.join("") };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("print mode reports a snapshot notice", () => {
	test("as a warning on stderr when the worktree was restored with a notice or a save failed", async () => {
		const run = await printRun("text", [
			{ type: "snapshot_restored", notice: "Snapshots are turned on, but no snapshot storage is set." },
			{ type: "snapshot_save_failed", notice: "The worktree snapshot was not saved: storage refused it." },
		]);
		assert.equal(run.code, 0);
		assert.deepEqual(
			run.err.filter((line) => line.startsWith("Warning: ")),
			[
				"Warning: Snapshots are turned on, but no snapshot storage is set.",
				"Warning: The worktree snapshot was not saved: storage refused it.",
			],
		);
		assert.ok(run.stdout.includes("the answer"), run.stdout);
	});

	test("not at all for a snapshot event without a notice, or another event that carries one", async () => {
		const run = await printRun("text", [
			{ type: "snapshot_restored" },
			{ type: "snapshot_save_failed" },
			{ type: "snapshot_saved", notice: "saved quietly" },
		]);
		assert.deepEqual(
			run.err.filter((line) => line.startsWith("Warning: ")),
			[],
		);
	});

	test("in JSON mode only as the event itself, never as a stderr line", async () => {
		const run = await printRun("json", [
			{ type: "snapshot_restored", notice: "Snapshots are turned on without storage." },
		]);
		assert.deepEqual(
			run.err.filter((line) => line.startsWith("Warning: ")),
			[],
		);
		assert.ok(
			run.stdout
				.split("\n")
				.filter(Boolean)
				.some(
					(line) =>
						(JSON.parse(line) as { type?: string; notice?: string }).notice ===
						"Snapshots are turned on without storage.",
				),
			run.stdout,
		);
	});
});
