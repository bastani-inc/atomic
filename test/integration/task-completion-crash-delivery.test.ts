import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";
import { getAgentTaskHost } from "../../packages/coding-agent/src/core/agent-session-tasks.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";

test("session task initialization deduplicates persisted delivery after a crash before acknowledgement", async () => {
	const directory = mkdtempSync(join(tmpdir(), "task-completion-restart-"));
	try {
		const original = await SessionManager.create(directory, directory);
		const envelope = {
			completionId: "delivered-before-crash",
			ownerId: "historical-owner",
			taskId: "historical-task",
			terminalSequence: 7,
			result: { kind: "completed" },
			display: false,
		};
		await original.appendCustomEntry("task-completion-intent", envelope);
		await original.appendCustomMessageEntry(
			"task-completion",
			JSON.stringify(envelope),
			false,
			envelope,
			undefined,
			undefined,
			envelope.completionId,
		);

		const restored = await SessionManager.open(original.getSessionFile()!);
		let deliveries = 0;
		const session = {
			sessionManager: restored,
			async sendCustomMessage() {
				deliveries++;
			},
		} as unknown as ThisParameterType<typeof getAgentTaskHost>;
		const host = getAgentTaskHost.call(session);
		try {
			await session._taskCompletionOutbox!.flushRestored();
			await vi.waitFor(() =>
				assert.equal(
					restored
						.getEntries()
						.filter((entry) => entry.type === "custom" && entry.customType === "task-completion-ack").length,
					1,
				),
			);
			assert.equal(deliveries, 0);

			const restarted = await SessionManager.open(restored.getSessionFile()!);
			assert.equal(
				restarted
					.getEntries()
					.filter((entry) => entry.type === "custom_message" && entry.stageAdmissionKey === envelope.completionId)
					.length,
				1,
			);
		} finally {
			await host.close("session-close");
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
