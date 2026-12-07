import type { AssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";

const order = vi.hoisted(() => [] as string[]);
/** What the save at the end of the run returns, or the error it throws. */
const outcome = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock("../src/core/agent-session-snapshots.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/agent-session-snapshots.js")>();
	return {
		...actual,
		saveSnapshotAtSessionEnd: vi.fn(async () => {
			order.push("save");
			if (outcome.current instanceof Error) throw outcome.current;
			return outcome.current;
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
	outcome.current = undefined;
});

/** Runs a print run whose save at the end ends as `ended`, and gives what it wrote to stderr. */
async function stderrAfterRun(ended: unknown): Promise<string[]> {
	outcome.current = ended;
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await runPrintMode(createRuntimeHost() as unknown as Parameters<typeof runPrintMode>[0], { mode: "json" });
		return errors.mock.calls.map((call) => call.map(String).join(" "));
	} finally {
		errors.mockRestore();
	}
}

describe("the end of a print run", () => {
	it("saves the worktree snapshot of its session once, before the session is disposed", async () => {
		const runtimeHost = createRuntimeHost();
		await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], { mode: "json" });

		expect(saveSnapshotAtSessionEnd).toHaveBeenCalledTimes(1);
		expect(saveSnapshotAtSessionEnd).toHaveBeenCalledWith(runtimeHost.session);
		expect(order).toEqual(["save", "dispose"]);
	});

	it("says why the save failed when it throws, and still disposes the session", async () => {
		expect(await stderrAfterRun(new Error("the storage refused the write"))).toEqual([
			"Warning: The worktree snapshot was not saved when the session ended: the storage refused the write",
		]);
		expect(order).toEqual(["save", "dispose"]);
	});

	it("puts a saved worktree's note on stderr, and nothing for a save without one or one that did not happen", async () => {
		const notice = "Run `cd .` to see the restored worktree in this shell.";
		expect(await stderrAfterRun({ report: { saved: true }, notice })).toEqual([notice]);
		expect(await stderrAfterRun({ report: { saved: true }, notice: undefined })).toEqual([]);
		// A save that did not happen tells the session's listeners why; the run adds nothing.
		expect(
			await stderrAfterRun({ report: { saved: false }, notice: "The worktree snapshot was not saved." }),
		).toEqual([]);
	});

	it("says the shutdown hooks of the person's extensions did not run, instead of the worktree's note", async () => {
		const skipped =
			"The worktree is not mounted after the save, so the shutdown hooks of added extensions did not run.";
		expect(
			await stderrAfterRun({
				report: { saved: true },
				notice: "The worktree is not mounted.",
				shutdownHooksSkipped: skipped,
			}),
		).toEqual([`Warning: ${skipped}`]);
	});
});
