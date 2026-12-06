import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	prepareSessionResume,
	SessionManager,
	SqlSessionStore,
} from "@bastani/atomic";
import { fauxAssistantMessage, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterAll, beforeAll, describe, test } from "vitest";
import {
	isLegacySnapshotEntry,
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { bunExecutable, npmSpawnPrefix, sleep } from "../helpers/runtime.js";

const COMPAT_INSTALL_TIMEOUT_MS = 180_000;
const COMPAT_TEST_TIMEOUT_MS = 120_000;

let installDir: string | undefined;
let installSkipReason: string | undefined;
const scratchDirs: string[] = [];

function makeScratch(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	scratchDirs.push(dir);
	return dir;
}

function runWith01031(scriptBody: string, cwd: string): string {
	assert.ok(installDir, "0.10.31 package must be installed");
	const scriptPath = join(cwd, `probe-01031-${Math.random().toString(36).slice(2)}.mjs`);
	const rootEntry = pathToFileURL(join(installDir, "node_modules", "@bastani", "atomic", "dist", "index.js")).href;
	const storageEntry = pathToFileURL(
		join(installDir, "node_modules", "@bastani", "atomic", "dist", "core", "storage", "index.js"),
	).href;
	writeFileSync(
		scriptPath,
		`import * as atomic from ${JSON.stringify(rootEntry)};\nimport * as storage from ${JSON.stringify(storageEntry)};\n${scriptBody}\n`,
	);
	return execFileSync(process.execPath, [scriptPath], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, NODE_NO_WARNINGS: "1" },
		timeout: 60_000,
	}).trim();
}

beforeAll(() => {
	const dir = mkdtempSync(join(tmpdir(), "atomic-01031-compat-pkg-"));
	try {
		const [npm, ...npmArgs] = npmSpawnPrefix();
		execFileSync(
			npm!,
			[
				...npmArgs,
				"install",
				"--no-save",
				"--no-audit",
				"--no-fund",
				"--ignore-scripts",
				"--prefix",
				dir,
				"@bastani/atomic@0.10.31",
			],
			{
				cwd: dir,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				timeout: 150_000,
			},
		);
		installDir = dir;
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		installSkipReason = `could not install @bastani/atomic@0.10.31: ${error instanceof Error ? error.message : String(error)}`;
	}
}, COMPAT_INSTALL_TIMEOUT_MS);

afterAll(() => {
	for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (installDir) rmSync(installDir, { recursive: true, force: true });
});

describe("real @bastani/atomic@0.10.31 mixed-version and crash-mid-sweep compatibility", () => {
	test(
		"a real 0.10.31 SQLite database opens in 0.11 without git-restore or startup writes, sweeps after first prompt, and re-opens cleanly in 0.10.31",
		async () => {
			if (installSkipReason) {
				throw new Error(installSkipReason);
			}
			const dir = makeScratch("atomic-01031-e2e-");
			const repoDir = join(dir, "repo");
			const agentDir = join(dir, "agent");
			const storageDir = join(dir, "snapshot-store");
			const dbPath = join(dir, "sessions.sqlite");
			mkdirSync(repoDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(storageDir, { recursive: true });

			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: repoDir,
					env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: dir },
					encoding: "utf8",
				}).trim();
			git("init", "-q");
			git("config", "user.name", "Fixture");
			git("config", "user.email", "fixture@example.com");
			git("config", "commit.gpgsign", "false");
			writeFileSync(join(repoDir, "README.md"), "initial-from-0.10.31\n");
			git("add", "-A");
			git("commit", "-q", "-m", "initial");
			writeFileSync(join(repoDir, "README.md"), "uncommitted-0.10.31-edit\n");

			// Step 1: Real @bastani/atomic@0.10.31 creates a session and captures a real git-format worktree snapshot!
			const createdJson = runWith01031(
				`
const db = await storage.openNodeSqliteDatabase(${JSON.stringify(dbPath)});
const store = await atomic.SqlSessionStore.open(db);
const sm = await atomic.SessionManager.create(store, ${JSON.stringify(repoDir)});
await sm.appendMessage({ role: "user", content: "captured in 0.10.31", timestamp: 1000 });
const capture = await atomic.captureWorktreeSnapshot(${JSON.stringify(repoDir)}, {
	settings: { enabled: true, includeUntracked: true, maxFileBytes: 5 * 1024 * 1024, maxSnapshotBytes: 50 * 1024 * 1024, fullEvery: 10, autoCollect: false, collectIntervalSeconds: 3600, graceSeconds: 3600 },
	blobs: store.snapshotBlobs,
});
if (capture.status !== "captured") throw new Error("0.10.31 capture failed: " + capture.status);
await sm.appendWorktreeSnapshot(${JSON.stringify(repoDir)}, capture.snapshot.id, capture.snapshot);
await sm.appendMessage({ role: "user", content: "follow-up in 0.10.31", timestamp: 2000 });
const sessionId = sm.getSessionId();
await store.close();
await db.close();
console.log(JSON.stringify({ sessionId, snapshotId: capture.snapshot.id }));
`,
				dir,
			);
			const { sessionId } = JSON.parse(createdJson) as { sessionId: string; snapshotId: string };

			// Mutate the repo on disk to confirm 0.11 never runs a legacy git-restore of the 0.10.31 snapshot.
			writeFileSync(join(repoDir, "README.md"), "local-edit-on-0.11\n");

			// Step 2: Open in THIS 0.11 build with snapshots ENABLED.
			const db = await openNodeSqliteDatabase(dbPath);
			const faux = registerFauxProvider();
			try {
				const store = await SqlSessionStore.open(db);
				const sm = await SessionManager.open(store, sessionId);
				const prepared = await prepareSessionResume(sm, {
					entryPoint: "cli",
					launchCwd: repoDir,
					blueprint: { agentDir, trusted: () => false },
					blueprints: "skip",
				});
				assert.equal(prepared.status, "ready");
				assert.equal(prepared.sessionManager.getCwd(), repoDir);
				assert.equal(readFileSync(join(repoDir, "README.md"), "utf8"), "local-edit-on-0.11\n");
				assert.equal(existsSync(join(agentDir, "worktree-snapshots", "worktrees")), false);

				const authStorage = AuthStorage.inMemory();
				await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
				const modelRuntime = await ModelRuntime.create({
					credentials: authStorage,
					modelsPath: join(agentDir, "models.json"),
				});
				const model = faux.getModel();
				modelRuntime.registerProvider(model.provider, {
					baseUrl: model.baseUrl,
					api: model.api,
					models: [{ ...model }],
				});

				const created = await createAgentSession({
					cwd: repoDir,
					agentDir,
					sessionManager: prepared.sessionManager,
					modelRuntime,
					model,
					noTools: "all",
					builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
					snapshots: { on: true, storage: pathToFileURL(storageDir).href },
				});
				try {
					// Zero writes before first prompt, truthful older-format notice!
					const preRows = await db.all<{ seq: number; entry_json: string }>(
						"SELECT seq, entry_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC",
						sessionId,
					);
					assert.equal(
						preRows.some((r) => isLegacySnapshotEntry(JSON.parse(r.entry_json))),
						true,
					);
					const restore = created.snapshotRestore;
					assert.ok(restore?.status === "conversation-only", JSON.stringify(restore));
					assert.equal(restore.why, "older-format");
					assert.match(restore.message, /will be cleared after your first prompt/i);

					// First prompt triggers per-session lazy deletion!
					faux.setResponses([fauxAssistantMessage("ok from 0.11")]);
					await created.session.prompt("prompt in 0.11");

					// The prompt starts the removal in the background; wait for it to land.
					const readRows = () =>
						db.all<{ seq: number; entry_json: string }>(
							"SELECT seq, entry_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC",
							sessionId,
						);
					let postRows = await readRows();
					for (
						let attempt = 0;
						attempt < 200 && postRows.some((r) => isLegacySnapshotEntry(JSON.parse(r.entry_json)));
						attempt += 1
					) {
						await sleep(25);
						postRows = await readRows();
					}
					assert.equal(
						postRows.some((r) => isLegacySnapshotEntry(JSON.parse(r.entry_json))),
						false,
					);
					assert.equal(
						postRows.some((r) => JSON.parse(r.entry_json).customType === LEGACY_SNAPSHOT_TOMBSTONE_TYPE),
						true,
					);
				} finally {
					await created.session.dispose();
				}
				await store.close();
			} finally {
				faux.unregister();
				await db.close();
			}

			// Step 3: Real @bastani/atomic@0.10.31 opens and resumes the 0.11-swept database cleanly!
			const verifyJson = runWith01031(
				`
const db = await storage.openNodeSqliteDatabase(${JSON.stringify(dbPath)});
const store = await atomic.SqlSessionStore.open(db);
const sm = await atomic.SessionManager.open(store, ${JSON.stringify(sessionId)});
const branch = sm.getBranch();
const ctx = sm.buildSessionContext();
await sm.appendMessage({ role: "user", content: "continued back in 0.10.31", timestamp: 3000 });
const userTexts = ctx.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((b) => (b && typeof b === "object" && "text" in b ? String(b.text) : "")).join("") : "");
const tombstones = branch.filter((e) => e.type === "custom" && e.customType === ${JSON.stringify(LEGACY_SNAPSHOT_TOMBSTONE_TYPE)}).length;
await store.close();
await db.close();
console.log(JSON.stringify({ branchLen: branch.length, tombstones, userTexts }));
`,
				dir,
			);
			const verified = JSON.parse(verifyJson) as { branchLen: number; tombstones: number; userTexts: string[] };
			assert.equal(verified.tombstones, 1);
			assert.ok(verified.userTexts.includes("captured in 0.10.31"), JSON.stringify(verified));
			assert.ok(verified.userTexts.includes("follow-up in 0.10.31"), JSON.stringify(verified));
			assert.ok(verified.userTexts.includes("prompt in 0.11"), JSON.stringify(verified));
		},
		COMPAT_TEST_TIMEOUT_MS,
	);

	test(
		"crashing via SIGKILL mid-sweep leaves the database cleanly resumable in real @bastani/atomic@0.10.31 and recoverable in 0.11",
		async () => {
			if (installSkipReason) {
				throw new Error(installSkipReason);
			}
			const dir = makeScratch("atomic-01031-crash-mid-sweep-");
			const repoDir = join(dir, "repo");
			const dbPath = join(dir, "sessions.sqlite");
			mkdirSync(repoDir, { recursive: true });

			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: repoDir,
					env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: dir },
					encoding: "utf8",
				}).trim();
			git("init", "-q");
			git("config", "user.name", "Fixture");
			git("config", "user.email", "fixture@example.com");
			git("config", "commit.gpgsign", "false");
			writeFileSync(join(repoDir, "file.txt"), "v0\n");
			git("add", "-A");
			git("commit", "-q", "-m", "init");

			// Step 1: Real @bastani/atomic@0.10.31 seeds 15 real worktree_snapshot entries + blobs!
			const seededJson = runWith01031(
				`
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const db = await storage.openNodeSqliteDatabase(${JSON.stringify(dbPath)});
const store = await atomic.SqlSessionStore.open(db);
const sm = await atomic.SessionManager.create(store, ${JSON.stringify(repoDir)});
await sm.appendMessage({ role: "user", content: "start", timestamp: 1000 });
for (let i = 0; i < 15; i++) {
	writeFileSync(join(${JSON.stringify(repoDir)}, "file.txt"), "version-" + i + "\\n");
	const capture = await atomic.captureWorktreeSnapshot(${JSON.stringify(repoDir)}, {
		settings: { enabled: true, includeUntracked: true, maxFileBytes: 5 * 1024 * 1024, maxSnapshotBytes: 50 * 1024 * 1024, fullEvery: 10, autoCollect: false, collectIntervalSeconds: 3600, graceSeconds: 3600 },
		blobs: store.snapshotBlobs,
	});
	if (capture.status !== "captured") throw new Error("capture failed: " + capture.status);
	await sm.appendWorktreeSnapshot(${JSON.stringify(repoDir)}, capture.snapshot.id, capture.snapshot);
}
await sm.appendMessage({ role: "user", content: "end", timestamp: 2000 });
const sessionId = sm.getSessionId();
const blobCount = (await db.all("SELECT hash FROM snapshot_blobs")).length;
await store.close();
await db.close();
console.log(JSON.stringify({ sessionId, blobCount }));
`,
				dir,
			);
			const { sessionId, blobCount } = JSON.parse(seededJson) as { sessionId: string; blobCount: number };
			assert.ok(blobCount > 0, "0.10.31 should have stored snapshot blobs");

			// Step 2: Spawn a child process that runs sweepLegacySessionInSql one row per page and signals after 5 committed pages,
			// then waits so the parent's SIGKILL is GUARANTEED to land mid-sweep (never vacuous!).
			const sweeperScript = join(dir, "sweeper-child.ts");
			const nodeSqliteUrl = pathToFileURL(
				join(process.cwd(), "packages/coding-agent/src/core/storage/node-sqlite.ts"),
			).href;
			const adapterUrl = pathToFileURL(
				join(process.cwd(), "packages/coding-agent/src/core/snapshots/legacy-sql-adapter.ts"),
			).href;
			const cleanupUrl = pathToFileURL(
				join(process.cwd(), "packages/coding-agent/src/core/snapshots/legacy-cleanup.ts"),
			).href;
			writeFileSync(
				sweeperScript,
				`import { openNodeSqliteDatabase } from ${JSON.stringify(nodeSqliteUrl)};
import { createLegacySqlSweepAdapter } from ${JSON.stringify(adapterUrl)};
import { sweepLegacySessionInSql } from ${JSON.stringify(cleanupUrl)};

const db = await openNodeSqliteDatabase(${JSON.stringify(dbPath)});
const inner = createLegacySqlSweepAdapter(db);
let txCount = 0;
const instrumented = {
	...inner,
	async transaction(fn) {
		if (txCount === 5) {
			process.stdout.write("MID_SWEEP_READY\\n");
			await new Promise(() => {});
		}
		const res = await inner.transaction(fn);
		txCount += 1;
		return res;
	},
};
await sweepLegacySessionInSql(instrumented, ${JSON.stringify(sessionId)}, { scanLimit: 1 });
`,
			);

			const child = spawn(bunExecutable(), ["--no-install", sweeperScript], {
				cwd: dir,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let childStderr = "";
			let readyResolve!: () => void;
			const ready = new Promise<void>((resolve) => {
				readyResolve = resolve;
			});
			child.stdout?.on("data", (chunk) => {
				if (chunk.toString().includes("MID_SWEEP_READY")) readyResolve();
			});
			child.stderr?.on("data", (chunk) => {
				childStderr += chunk.toString();
			});
			const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
				child.once("close", (code, signal) => resolve({ code, signal }));
			});

			await ready;
			child.kill("SIGKILL");
			const exit = await exited;
			assert.equal(exit.signal, "SIGKILL", `expected SIGKILL mid-sweep; stderr: ${childStderr}`);

			// Confirm the database is genuinely half-swept: some tombstones committed AND some legacy entries still unswept!
			const checkDb = await openNodeSqliteDatabase(dbPath);
			try {
				const rows = await checkDb.all<{ seq: number; entry_json: string }>(
					"SELECT seq, entry_json FROM session_entries WHERE session_id = ? ORDER BY seq ASC",
					sessionId,
				);
				const tombstoned = rows.filter(
					(r) => JSON.parse(r.entry_json).customType === LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
				).length;
				const remainingLegacy = rows.filter((r) => isLegacySnapshotEntry(JSON.parse(r.entry_json))).length;
				// The sweep walks the session oldest first: page 1 holds the opening message, pages 2-5 an old entry each.
				assert.equal(tombstoned, 4, "exactly 5 pages must have committed before SIGKILL");
				assert.equal(remainingLegacy, 11, "11 legacy entries must remain unswept after SIGKILL");
				// Phase 1 must NEVER have deleted any shared legacy blob!
				assert.equal((await checkDb.all("SELECT hash FROM snapshot_blobs")).length, blobCount);
			} finally {
				await checkDb.close();
			}

			// Step 3: Real @bastani/atomic@0.10.31 opens and resumes the half-swept database cleanly!
			const halfResumedJson = runWith01031(
				`
const db = await storage.openNodeSqliteDatabase(${JSON.stringify(dbPath)});
const store = await atomic.SqlSessionStore.open(db);
const sm = await atomic.SessionManager.open(store, ${JSON.stringify(sessionId)});
const branch = sm.getBranch();
const ctx = sm.buildSessionContext();
await sm.appendMessage({ role: "user", content: "resumed by 0.10.31 after SIGKILL", timestamp: 3000 });
await store.close();
await db.close();
console.log(JSON.stringify({ branchLen: branch.length, msgCount: ctx.messages.length }));
`,
				dir,
			);
			const halfResumed = JSON.parse(halfResumedJson) as { branchLen: number; msgCount: number };
			assert.equal(halfResumed.branchLen, 17);
			assert.equal(halfResumed.msgCount, 2);

			// Step 4: Finishing the sweep in 0.11 tombstones the remaining 11 entries, and 0.10.31 still opens cleanly!
			const finishDb = await openNodeSqliteDatabase(dbPath);
			try {
				const store = await SqlSessionStore.open(finishDb);
				const finishRes = await store.sweepLegacySession(sessionId);
				assert.equal(finishRes.tombstonedEntries, 11);
				await store.close();
			} finally {
				await finishDb.close();
			}

			const finalJson = runWith01031(
				`
const db = await storage.openNodeSqliteDatabase(${JSON.stringify(dbPath)});
const store = await atomic.SqlSessionStore.open(db);
const sm = await atomic.SessionManager.open(store, ${JSON.stringify(sessionId)});
const branch = sm.getBranch();
const tombstones = branch.filter((e) => e.type === "custom" && e.customType === ${JSON.stringify(LEGACY_SNAPSHOT_TOMBSTONE_TYPE)}).length;
await store.close();
await db.close();
console.log(JSON.stringify({ branchLen: branch.length, tombstones }));
`,
				dir,
			);
			const finalRes = JSON.parse(finalJson) as { branchLen: number; tombstones: number };
			assert.equal(finalRes.branchLen, 18);
			assert.equal(finalRes.tombstones, 15);
		},
		COMPAT_TEST_TIMEOUT_MS,
	);
	test(
		"a real 0.10.31 resume of a session whose old snapshot blobs are gone keeps the conversation and does not crash",
		async () => {
			if (installSkipReason) {
				throw new Error(installSkipReason);
			}
			const dir = makeScratch("atomic-01031-missing-blob-");
			const repoDir = join(dir, "repo");
			const agentDir = join(dir, "agent");
			const dbPath = join(dir, "sessions.sqlite");
			mkdirSync(repoDir, { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd: repoDir,
					env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: dir },
					encoding: "utf8",
				}).trim();
			git("init", "-q");
			git("config", "user.name", "Fixture");
			git("config", "user.email", "fixture@example.com");
			git("config", "commit.gpgsign", "false");
			writeFileSync(join(repoDir, "file.txt"), "v0\n");
			git("add", "-A");
			git("commit", "-q", "-m", "init");

			const settings = `{ enabled: true, includeUntracked: true, maxFileBytes: 5 * 1024 * 1024, maxSnapshotBytes: 50 * 1024 * 1024, fullEvery: 10, autoCollect: false, collectIntervalSeconds: 3600, graceSeconds: 3600 }`;
			const sessionId = runWith01031(
				`
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const db = await storage.openNodeSqliteDatabase(${JSON.stringify(dbPath)});
const store = await atomic.SqlSessionStore.open(db);
const sm = await atomic.SessionManager.create(store, ${JSON.stringify(repoDir)});
await sm.appendMessage({ role: "user", content: "before the snapshot", timestamp: 1000 });
writeFileSync(join(${JSON.stringify(repoDir)}, "file.txt"), "edited in 0.10.31\\n");
const capture = await atomic.captureWorktreeSnapshot(${JSON.stringify(repoDir)}, { settings: ${settings}, blobs: store.snapshotBlobs });
if (capture.status !== "captured") throw new Error("capture failed: " + capture.status);
await sm.appendWorktreeSnapshot(${JSON.stringify(repoDir)}, capture.snapshot.id, capture.snapshot);
await sm.appendMessage({ role: "user", content: "after the snapshot", timestamp: 2000 });
await store.close();
await db.close();
console.log(sm.getSessionId());
`,
				dir,
			);

			// The checkout is gone, as on another machine, so resuming has to restore it from the blobs.
			renameSync(repoDir, `${repoDir}-elsewhere`);
			// The blobs go while the entry naming them stays, as when the cleanup empties the old run references.
			const db = await openNodeSqliteDatabase(dbPath);
			try {
				assert.ok((await db.all("SELECT hash FROM snapshot_blobs")).length > 0);
				await db.run("DELETE FROM snapshot_blob_chunks");
				await db.run("DELETE FROM snapshot_blobs");
			} finally {
				await db.close();
			}

			const resumedJson = runWith01031(
				`
const db = await storage.openNodeSqliteDatabase(${JSON.stringify(dbPath)});
const store = await atomic.SqlSessionStore.open(db);
const sm = await atomic.SessionManager.open(store, ${JSON.stringify(sessionId)});
const prepared = await atomic.prepareSessionResume(sm, {
	entryPoint: "cli",
	launchCwd: ${JSON.stringify(dir)},
	settings: ${settings},
	blueprint: { agentDir: ${JSON.stringify(agentDir)}, trusted: () => false },
	storeDir: ${JSON.stringify(join(dir, "restored"))},
	blueprints: "skip",
});
const ctx = (prepared.status === "ready" ? prepared.sessionManager : sm).buildSessionContext();
const userTexts = ctx.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : "");
await store.close();
await db.close();
const notices = prepared.status === "ready" ? prepared.notices.map((n) => JSON.stringify(n)) : [];
console.log(JSON.stringify({ status: prepared.status, userTexts, notices }));
`,
				dir,
			);
			const resumed = JSON.parse(resumedJson) as { status: string; userTexts: string[]; notices: string[] };
			assert.equal(resumed.status, "ready");
			assert.deepEqual(resumed.userTexts, ["before the snapshot", "after the snapshot"]);
			// 0.10.31 says plainly that it continues without the worktree, because the snapshot's content is missing.
			assert.ok(
				resumed.notices.some((notice) =>
					/without restoring .* part of its recorded content is not in this storage/.test(notice),
				),
				JSON.stringify(resumed.notices),
			);
		},
		COMPAT_TEST_TIMEOUT_MS,
	);
});
