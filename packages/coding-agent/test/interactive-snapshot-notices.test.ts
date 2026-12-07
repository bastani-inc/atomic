import assert from "node:assert/strict";
import { Container } from "@bastani/atomic-tui";
import { describe, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

function makeMode() {
	return {
		isInitialized: true,
		programStatus: { handleEvent: vi.fn() },
		footer: { invalidate: () => {} },
		chatContainer: new Container(),
		ui: { requestRender: vi.fn() },
		showWarning: vi.fn(),
	};
}

async function emit(mode: ReturnType<typeof makeMode>, event: AgentSessionEvent): Promise<void> {
	await InteractiveMode.prototype.handleEvent.call(mode as never, event);
}

describe("the interactive screen and the session's snapshot events", () => {
	test("shows the line a restore or a failed save carries as a warning, and nothing for an event without one", async () => {
		const mode = makeMode();
		const report = { restored: false, why: "no-storage", message: "No snapshot storage is set." };
		await emit(mode, {
			type: "snapshot_restored",
			report,
			notice: "Snapshots are on, but no snapshot storage is set.",
		} as unknown as AgentSessionEvent);
		await emit(mode, {
			type: "snapshot_save_failed",
			notice: "The worktree snapshot was not saved; Atomic tries again after the next turn that changes files.",
		} as unknown as AgentSessionEvent);
		await emit(mode, { type: "snapshot_restored", report } as unknown as AgentSessionEvent);
		assert.deepEqual(mode.showWarning.mock.calls, [
			["Snapshots are on, but no snapshot storage is set."],
			["The worktree snapshot was not saved; Atomic tries again after the next turn that changes files."],
		]);
	});
});
