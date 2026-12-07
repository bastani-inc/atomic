import assert from "node:assert/strict";
import { test } from "vitest";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import type { SavedFilesAtEntry } from "../src/core/snapshots/index.js";
import { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.js";
import type { RpcSessionState } from "../src/modes/rpc/rpc-types.js";
import { createHarness, type Harness } from "./suite/harness.js";

const ENGINE_ANSWER: SavedFilesAtEntry = {
	generation: 4,
	snapshotId: "snap-engine",
	savedAt: "2026-12-06T08:00:00.000Z",
	isCurrent: false,
};

function engineState(): RpcSessionState {
	return {
		model: undefined,
		thinkingLevel: "off",
		isStreaming: false,
		isCompacting: false,
		steeringMode: "all",
		followUpMode: "all",
		sessionId: "engine-session",
		autoCompactionEnabled: true,
		compaction: { state: "idle" },
		backgroundCompactionEnabled: true,
		backgroundCompactionThresholdPercent: 75,
		messageCount: 0,
		pendingMessageCount: 0,
		queuedMessagesPaused: false,
	};
}

function runtimeWithEngine(harness: Harness, requests: Array<{ type: string }>): IsolatedInteractiveRuntime {
	const client = {
		onEvent: () => () => {},
		onGenerationEnded: () => () => {},
		getGeneration: () => 1,
		getState: async () => engineState(),
		getCommands: async () => [],
		requestInternal<T>(command: { type: string }): Promise<T> {
			requests.push(command);
			if (command.type === "get_saved_files") return Promise.resolve({ saved: ENGINE_ANSWER } as T);
			if (command.type === "restore_files") {
				return Promise.reject(new Error("Restoring files needs the worktree to itself"));
			}
			return Promise.resolve(undefined as T);
		},
		getEntries: async () => ({
			entries: harness.sessionManager.getEntries(),
			leafId: harness.sessionManager.getLeafId(),
		}),
		abort: async () => {},
		stop: async () => {},
		restart: async () => {},
	};
	const local = new AgentSessionRuntime(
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
	return new IsolatedInteractiveRuntime(
		local,
		async () => {
			throw new Error("unused isolated runtime factory");
		},
		client as never,
	);
}

test("the terminal UI asks the engine for the saved files at a point and for restoring them, not its own copy of the tree", async () => {
	const harness = await createHarness();
	try {
		const requests: Array<{ type: string; entryId?: string; generation?: number }> = [];
		const runtime = runtimeWithEngine(harness, requests);

		assert.deepEqual(await runtime.session.snapshots.savedFilesAt("entry-1"), ENGINE_ANSWER);
		await assert.rejects(runtime.session.snapshots.restoreFiles({ generation: 4 }), /needs the worktree to itself/);

		assert.deepEqual(
			requests.filter((request) => request.type === "get_saved_files" || request.type === "restore_files"),
			[
				{ type: "get_saved_files", entryId: "entry-1" },
				{ type: "restore_files", generation: 4 },
			],
		);
	} finally {
		await harness.cleanup();
	}
});
