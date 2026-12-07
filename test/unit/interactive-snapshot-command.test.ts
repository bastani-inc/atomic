import assert from "node:assert/strict";
import { test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SnapshotStatusReport } from "../../packages/coding-agent/src/core/snapshots/types.js";
import { InteractiveModeBase } from "../../packages/coding-agent/src/modes/interactive/interactive-mode-base.ts";
import "../../packages/coding-agent/src/modes/interactive/interactive-slash-commands.ts";
import { initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";

initTheme();

interface StatusShape {
	readonly on: boolean;
	readonly active: boolean;
	readonly source: string;
	readonly storage?: string;
	/** The engine the file system of this machine's images gives saves. */
	readonly availableEngine?: SnapshotStatusReport["availableEngine"];
	readonly configError?: { readonly code: string; readonly message: string };
	readonly last?: { readonly snapshotId: string; readonly savedAt: string };
}

/** The lines `/snapshot` shows for a session whose snapshots report `status`, without colors. */
async function snapshotCommandLines(
	status: StatusShape,
	sessionManager = SessionManager.inMemory(),
): Promise<string[]> {
	const added: { render(width: number): string[] }[] = [];
	const mode = {
		session: { snapshots: { status: async () => status } },
		sessionManager,
		chatContainer: { addChild: (child: { render(width: number): string[] }) => added.push(child) },
		ui: { requestRender: () => {} },
	};
	await (
		InteractiveModeBase.prototype as unknown as { handleSessionSnapshotCommand(this: unknown): Promise<void> }
	).handleSessionSnapshotCommand.call(mode);
	assert.equal(added.length, 1);
	return added[0]!
		.render(200)
		.map((line) => line.replace(/\u001b\[[0-9;]*m/gu, "").trimEnd())
		.filter((line) => line.trim() !== "");
}

test("/snapshot says what was asked for and why nothing is saved when snapshots are on without usable storage", async () => {
	const base = { on: true, active: false, source: "global" } as const;
	for (const [configError, state] of [
		[undefined, "not configured"],
		[{ code: "no-storage", message: "No snapshot storage is set (no-storage)." }, "not configured"],
		[{ code: "access-denied", message: "Writing was denied (access-denied)." }, "not writable"],
		[{ code: "bad-storage-url", message: "Not a storage URL (bad-storage-url)." }, "invalid (bad-storage-url)"],
	] as const) {
		const lines = await snapshotCommandLines({ ...base, ...(configError ? { configError } : {}) });
		assert.deepEqual(
			lines,
			[
				" Worktree Snapshots",
				`   Requested: on (global) · Storage: ${state} · Snapshots: off, nothing is being saved`,
				...(configError ? [`   ${configError.message}`] : []),
				"   last snapshot: none",
			],
			state,
		);
	}
});

test("/snapshot shows whether snapshots are on, the storage, the engine and the last snapshot", async () => {
	assert.deepEqual(
		await snapshotCommandLines({
			on: true,
			active: true,
			source: "cli",
			storage: "s3://bucket/prefix",
			availableEngine: "metadata-only",
			last: { snapshotId: "0123456789abcdef0123", savedAt: "2026-12-06T10:00:00.000Z" },
		}),
		[
			" Worktree Snapshots",
			"   snapshots: on (cli)",
			"   storage: s3://bucket/prefix",
			"   engine: metadata-only",
			"   last snapshot: 0123456789ab (2026-12-06T10:00:00.000Z)",
		],
	);
	assert.deepEqual(await snapshotCommandLines({ on: false, active: false, source: "default" }), [
		" Worktree Snapshots",
		"   snapshots: off (default)",
		"   storage: (not configured)",
		"   last snapshot: none",
	]);
});
