import assert from "node:assert/strict";
import { Container } from "@bastani/atomic-tui";
import { beforeAll, describe, test } from "vitest";
import { SessionManager } from "../src/core/session-manager.ts";
import { InteractiveModeBase } from "../src/modes/interactive/interactive-mode-base.ts";
import "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

beforeAll(() => {
	initTheme("dark");
});

/** Runs the worktree snapshot view of `/session` on `sessionManager`, with snapshots off, and gives what it shows. */
async function snapshotView(sessionManager: SessionManager): Promise<string> {
	const chatContainer = new Container();
	await InteractiveModeBase.prototype.handleSessionSnapshotCommand.call({
		session: { snapshots: { status: async () => ({ on: false, active: false, source: "default" }) } },
		sessionManager,
		chatContainer,
		ui: { requestRender() {} },
	} as never);
	return stripAnsi(chatContainer.render(160).join("\n"))
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.trim();
}

describe("the worktree snapshot view of /session", () => {
	test("ends with where the time of the session's last resume went, indented under its heading", async () => {
		const sessionManager = SessionManager.inMemory("/repo");
		await sessionManager.appendCustomEntry("resume_timings", {
			version: 1,
			startedAt: "2026-12-07T00:00:00.000Z",
			restores: [{ root: "/repo", mode: "fresh", fetch: "full", ms: 18_500, phases: { fetch: 9_900, verify: 200 } }],
			blueprint: [],
			firstPromptReadyMs: 19_000,
			blueprintReadyMs: null,
		});
		const shown = await snapshotView(sessionManager);
		assert.ok(
			shown.endsWith(
				[
					"   last snapshot: none",
					"",
					" Last resume",
					"",
					"   restored /repo in 18.5 s (fetch 9.9 full, verify 0.2)",
					"   ready after 19.0 s",
				].join("\n"),
			),
			shown,
		);
	});

	test("shows no resume heading for a session that was never resumed", async () => {
		const shown = await snapshotView(SessionManager.inMemory("/repo"));
		assert.ok(!shown.includes("Last resume"), shown);
		assert.ok(shown.endsWith("last snapshot: none"), shown);
	});
});
