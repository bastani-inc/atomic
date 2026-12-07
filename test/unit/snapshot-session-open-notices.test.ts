import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, type AgentSessionEvent, createAgentSession, SessionManager } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { announceSessionSnapshots } from "../../packages/coding-agent/src/core/agent-session-snapshots.js";
import { SNAPSHOT_POINTER_CUSTOM_TYPE } from "../../packages/coding-agent/src/core/snapshots/types.js";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

const OFF =
	"Worktree snapshots are turned off, so only the conversation was opened; files in this directory were left unchanged.";
const OLDER_FORMAT =
	"This session's files were saved by an older Atomic (0.10) and can't be restored; the conversation is intact.";

/** The notice a session opened on `sessionManager` with `snapshots` shows when it opens, if any. */
async function openNotice(
	sessionManager: SessionManager,
	cwd: string,
	snapshots?: Parameters<typeof createAgentSession>[0] extends infer O
		? O extends { snapshots?: infer S }
			? S
			: never
		: never,
): Promise<{ notice: string | undefined; session: AgentSession }> {
	const agentDir = makeTempDir("atomic-open-notice-agent-");
	const created = await createAgentSession({
		cwd,
		agentDir,
		sessionManager,
		noTools: "all",
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		...(snapshots !== undefined ? { snapshots } : {}),
	});
	cleanups.push(() => created.session.dispose());
	const events: AgentSessionEvent[] = [];
	cleanups.push(created.session.subscribe((event) => events.push(event)));
	announceSessionSnapshots(created.session);
	const opened = events.find((event) => event.type === "snapshot_restored");
	assert.ok(opened?.type === "snapshot_restored", "the open is announced");
	return { notice: opened.notice, session: created.session };
}

/** A session file of Atomic 0.10.31 holding a worktree snapshot entry, opened as a session manager. */
async function sessionWithLegacySnapshot(cwd: string): Promise<SessionManager> {
	const file = join(makeTempDir("atomic-open-notice-legacy-"), "session.jsonl");
	const records = [
		{ type: "session", version: 4, id: "legacy-open", createdAt: "2026-11-01T00:00:00Z", cwd },
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-11-01T00:00:01Z",
			message: { role: "user", content: "hi", timestamp: 1 },
		},
		{
			type: "worktree_snapshot",
			id: "w1",
			parentId: "m1",
			timestamp: "2026-11-01T00:00:02Z",
			root: cwd,
			snapshotId: "s-1",
		},
	];
	writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	return SessionManager.open(file);
}

describe("the notice a session shows when it opens", () => {
	test("with snapshots off says so only for a session that saved worktree snapshots before", async () => {
		const cwd = makeTempDir("atomic-open-notice-off-");
		assert.equal((await openNotice(SessionManager.inMemory(cwd), cwd, { on: false })).notice, undefined);

		const otherCustom = SessionManager.inMemory(cwd);
		await otherCustom.appendCustomEntry("some-extension.state", { value: 1 });
		assert.equal(
			(await openNotice(otherCustom, cwd, { on: false })).notice,
			undefined,
			"another custom entry is not a saved snapshot",
		);

		const saved = SessionManager.inMemory(cwd);
		await saved.appendCustomEntry(SNAPSHOT_POINTER_CUSTOM_TYPE, { snapshotId: "s-1" });
		assert.equal((await openNotice(saved, cwd, { on: false })).notice, OFF);
	});

	test("says the session's 0.10 snapshots can't be restored, after the open's own notice", async () => {
		const cwd = makeTempDir("atomic-open-notice-older-");
		assert.equal((await openNotice(await sessionWithLegacySnapshot(cwd), cwd, { on: false })).notice, OLDER_FORMAT);

		const both = await sessionWithLegacySnapshot(cwd);
		await both.appendCustomEntry(SNAPSHOT_POINTER_CUSTOM_TYPE, { snapshotId: "s-2" });
		assert.equal((await openNotice(both, cwd, { on: false })).notice, `${OFF} ${OLDER_FORMAT}`);
	});

	test("when the snapshot settings don't resolve, says the files were not restored and why", async () => {
		const cwd = makeTempDir("atomic-open-notice-error-");
		const { notice, session } = await openNotice(SessionManager.inMemory(cwd), cwd, {
			on: true,
			storage: "file:///tmp/atomic-open-notice-store",
			compression: "fast",
		} as never);
		assert.equal(
			notice,
			'The worktree snapshot was not restored, and the conversation continues with the files as they are: Invalid snapshots.compression value "fast" (invalid-setting). Set snapshots.compression to "zstd" or "none".',
		);
		const status = await session.snapshots.status();
		assert.equal(status.active, false);
	});
});
