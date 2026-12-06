import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AgentSessionEvent, createAgentSession, SessionManager, SqlSessionStore } from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { announceSessionSnapshots } from "../../packages/coding-agent/src/core/agent-session-snapshots.js";
import { SNAPSHOT_POINTER_CUSTOM_TYPE } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";

// These tests don't mount anything: the mount check that `on` and `status --check` run reports ok.
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async ({ imageDir }: { readonly imageDir: string }) => ({
		ok: true,
		ms: 1,
		message: `Made, mounted and detached a test disk image in "${imageDir}".`,
	}),
}));

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "atomic-0.10.31-upgrade");
const SESSION_ID = "01a247f8-ae7a-723a-ab47-901096c7f0db";
const SNAPSHOT_TABLES = [
	"snapshot_blobs",
	"snapshot_session_records",
	"snapshot_session_refs",
	"snapshot_session_links",
];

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

/** An agent folder as Atomic 0.10.31 left it: its settings.json and its session database. */
async function upgradedAgentDir(settingsFixture: string) {
	const agentDir = makeTempDir("atomic-upgrade-agent-");
	const repo = makeTempDir("atomic-upgrade-repo-");
	writeFileSync(join(agentDir, "settings.json"), readFileSync(join(FIXTURES, settingsFixture)));
	mkdirSync(join(agentDir, "workflows"), { recursive: true });
	const databasePath = join(agentDir, "workflows", "journal.sqlite");
	const database = await openNodeSqliteDatabase(databasePath);
	await database.exec(readFileSync(join(FIXTURES, "journal.sql"), "utf8"));
	cleanups.push(() => database.close());
	const snapshotRows = async (): Promise<Record<string, number>> => {
		const counts: Record<string, number> = {};
		for (const table of SNAPSHOT_TABLES) {
			counts[table] = (await database.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`))!.n;
		}
		return counts;
	};
	return { agentDir, repo, database, snapshotRows };
}

/** Every file or folder in the agent folder that snapshots could have written. */
function snapshotFiles(agentDir: string): string[] {
	return readdirSync(agentDir, { recursive: true })
		.map(String)
		.filter((path) => /snapshot/i.test(path))
		.sort();
}

async function cli(args: string[], cwd: string, agentDir: string) {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd,
		agentDir,
		env: {},
		stdout: (line) => stdout.push(line),
		stderr: (line) => stderr.push(line),
	});
	return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

describe("upgrading from Atomic 0.10.31: a leftover snapshots.enabled never turns snapshots on", () => {
	for (const settingsFixture of ["settings-enabled.json", "settings-include-untracked.json", "settings-full.json"]) {
		test(`${settingsFixture}: every surface says snapshots are off and why, and nothing is written`, async () => {
			const { agentDir, repo, database, snapshotRows } = await upgradedAgentDir(settingsFixture);
			const rowsBefore = await snapshotRows();
			assert.deepEqual(rowsBefore, {
				snapshot_blobs: 3,
				snapshot_session_records: 5,
				snapshot_session_refs: 2,
				snapshot_session_links: 13,
			});
			const filesBefore = snapshotFiles(agentDir);
			assert.deepEqual(filesBefore, []);

			const text = await cli(["status"], repo, agentDir);
			assert.equal(text.code, 0, text.stderr);
			assert.match(
				text.stdout,
				/^Requested: off \(snapshots\.enabled from Atomic 0\.10 is ignored\) · Snapshots: off$/m,
			);
			assert.match(
				text.stdout,
				/^Removed setting \(snapshots\.enabled, global\): `snapshots\.enabled` is the switch of Atomic 0\.10's older snapshots and no longer turns snapshots on\. To turn worktree snapshots on, run `atomic snapshots on --storage <url>`/m,
			);
			assert.doesNotMatch(text.stdout, /^Snapshots: on/m);
			const json = JSON.parse((await cli(["status", "--json"], repo, agentDir)).stdout) as Record<string, unknown>;
			assert.equal(json.on, false);
			assert.equal(json.active, false);
			assert.equal(json.source, "default");
			assert.equal(json.configError, null);
			const removed = ((json.removedSettings as { key: string }[] | undefined) ?? []).map((notice) => notice.key);
			assert.equal(removed[0], "snapshots.enabled");
			if (settingsFixture === "settings-include-untracked.json") {
				assert.deepEqual(removed, ["snapshots.enabled", "snapshots.includeUntracked"]);
			}
			if (settingsFixture === "settings-full.json") {
				for (const key of [
					"snapshots.fullEvery",
					"snapshots.autoCollect",
					"snapshots.collectIntervalSeconds",
					"snapshots.graceSeconds",
					"snapshots.includeUntracked",
					"snapshots.maxFileBytes",
					"snapshots.maxSnapshotBytes",
					"snapshots.pool",
					"resume.setupCommand",
				]) {
					assert.ok(removed.includes(key), `${key} in ${removed.join(", ")}`);
				}
			}

			const store = await SqlSessionStore.open(database);
			const sessionManager = await SessionManager.open(store, SESSION_ID);
			const created = await createAgentSession({
				cwd: repo,
				agentDir,
				sessionManager,
				noTools: "all",
				builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			});
			cleanups.push(() => created.session.dispose());
			assert.ok(created.snapshotRestore?.status === "conversation-only", JSON.stringify(created.snapshotRestore));
			assert.equal(created.snapshotRestore.why, "snapshots-off");

			const events: AgentSessionEvent[] = [];
			cleanups.push(created.session.subscribe((event) => events.push(event)));
			announceSessionSnapshots(created.session);
			const notices = events.filter((event) => event.type === "snapshot_restored");
			assert.equal(notices.length, 1);
			const notice = notices[0]?.type === "snapshot_restored" ? (notices[0].notice ?? "") : "";
			assert.match(
				notice,
				/^`snapshots\.enabled` is the switch of Atomic 0\.10's older snapshots and no longer turns snapshots on\./,
			);
			assert.ok(
				notice.endsWith(
					" This session's files were saved by an older Atomic (0.10) and can't be restored; the conversation is intact.",
				),
				notice,
			);

			const status = await created.session.snapshots.status();
			assert.equal(status.on, false);
			assert.equal(status.active, false);
			assert.equal(status.configError, undefined);

			const handler = createRpcCommandHandler({
				runtimeHost: { services: { agentDir, cwd: repo } } as never,
				getSession: () => created.session,
				rebindSession: async () => {},
				output: () => {},
				inputForm: {} as never,
			});
			const state = await handler({ id: "1", type: "get_state" });
			assert.ok(state?.success && state.command === "get_state");
			assert.equal(state.data.snapshots?.on, false);
			assert.equal(state.data.snapshots?.active, false);
			assert.equal(state.data.snapshots?.configError, undefined);

			assert.deepEqual(await snapshotRows(), rowsBefore);
			assert.deepEqual(snapshotFiles(agentDir), filesBefore);
			for (const folder of ["snapshot-images", "snapshot-bases", "snapshot-cache"]) {
				assert.equal(existsSync(join(agentDir, folder)), false, folder);
			}
			assert.equal(
				created.session.sessionManager
					.getEntries()
					.some((entry) => entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE),
				false,
			);
		});
	}

	test("setting storage later does not turn snapshots on through the old key; atomic snapshots on does, and drops the old key", async () => {
		const { agentDir, repo } = await upgradedAgentDir("settings-enabled.json");
		const storage = pathToFileURL(makeTempDir("atomic-upgrade-store-")).href;
		assert.equal((await cli(["storage", storage], repo, agentDir)).code, 0);
		const afterStorage = JSON.parse((await cli(["status", "--json"], repo, agentDir)).stdout) as Record<
			string,
			unknown
		>;
		assert.equal(afterStorage.on, false);
		assert.equal(afterStorage.active, false);
		assert.equal(afterStorage.storage, storage);

		const turnedOn = await cli(["on"], repo, agentDir);
		assert.equal(turnedOn.code, 0, turnedOn.stderr);
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
			snapshots: Record<string, unknown>;
		};
		assert.equal(settings.snapshots.on, true);
		assert.equal("enabled" in settings.snapshots, false);
		const afterOn = JSON.parse((await cli(["status", "--json"], repo, agentDir)).stdout) as Record<string, unknown>;
		assert.equal(afterOn.on, true);
		assert.equal(afterOn.active, true);
		assert.equal(afterOn.removedSettings, null);
	});

	test("a fresh install with no settings file has snapshots off on every surface", async () => {
		const agentDir = makeTempDir("atomic-fresh-agent-");
		const repo = makeTempDir("atomic-fresh-repo-");
		const json = JSON.parse((await cli(["status", "--json"], repo, agentDir)).stdout) as Record<string, unknown>;
		assert.equal(json.on, false);
		assert.equal(json.active, false);
		assert.equal(json.source, "default");
		assert.equal(json.configError, null);
		const text = await cli(["status"], repo, agentDir);
		assert.match(text.stdout, /^Snapshots: off \(default\)$/m);
	});
});
