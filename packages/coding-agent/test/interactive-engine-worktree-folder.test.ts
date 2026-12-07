import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { AgentSessionRuntime, type CreateAgentSessionRuntimeFactory } from "../src/core/agent-session-runtime.ts";
import { interactiveEngineFolder } from "../src/modes/interactive-engine/extension-ui-bridge.ts";
import { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.ts";
import { createHarness } from "./suite/harness.ts";

const unusedCreateRuntime = (async () => {
	throw new Error("unused runtime factory");
}) as CreateAgentSessionRuntimeFactory;

describe("the terminal UI asking its engine to step out of the worktree and back", () => {
	it("sends the engine's commands and reports what the engine answered", async () => {
		const harness = await createHarness();
		try {
			const local = new AgentSessionRuntime(
				harness.session,
				{ cwd: harness.tempDir, agentDir: harness.tempDir } as never,
				unusedCreateRuntime,
			);
			const sent: unknown[] = [];
			const answers: Record<string, unknown> = {
				leave_worktree_folder: { left: true },
				return_to_worktree_folder: { returned: false },
			};
			const client = {
				onEvent: () => () => {},
				onGenerationEnded: () => () => {},
				request: async (command: { type: string }) => {
					sent.push(command);
					return { type: "response", command: command.type, success: true, data: answers[command.type] };
				},
				data: (response: { data: unknown }) => response.data,
			} as never;
			const runtime = new IsolatedInteractiveRuntime(local, unusedCreateRuntime, client);

			// The save at the end of the session asks this runtime's engine, and no engine for a session in this process.
			// Compared here, so a failure reports two booleans rather than the whole runtime.
			assert.ok(interactiveEngineFolder(runtime) === runtime, "the isolated runtime's engine steps out");
			assert.ok(interactiveEngineFolder(local) === undefined, "a session in this process has no engine to ask");
			assert.equal(await runtime.leaveWorktreeFolder(), true);
			assert.equal(await runtime.returnToWorktreeFolder(true), false);
			assert.deepEqual(sent, [
				{ type: "leave_worktree_folder" },
				{ type: "return_to_worktree_folder", detached: true },
			]);
		} finally {
			harness.cleanup();
		}
	});
});
