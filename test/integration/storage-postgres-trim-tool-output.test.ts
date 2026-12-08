import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { runStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import {
	acquireSessionOpenMarker,
	holdSessionOpenMarker,
	sessionOpenProcessMarker,
} from "../../packages/coding-agent/src/core/session-open-markers.js";
import { POSTGRES_ADAPTER_PACKAGE } from "../../packages/coding-agent/src/core/storage/selection.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import {
	admitSessionManagerOpen,
	openSessionManagerKeepingReadHold,
	releaseSessionManagerReadHold,
	sqlSessionStoreOpenInfo,
} from "../../packages/coding-agent/src/core/storage/session/session-open-fence.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { toolOutputTrimStep } from "../../packages/coding-agent/src/core/storage/session/tool-output-trim-step.js";
import { indexSessionHistory } from "../../packages/coding-agent/src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../../packages/coding-agent/src/core/tools/history-protocol.js";
import {
	type PostgresScope,
	postgresSkipReason,
	postgresTestPassword,
	withPostgresDatabase,
} from "../helpers/postgres-database.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

// The storage-conformance job runs this file against its PostgreSQL server (its name matches `storage-postgres`).

const STORAGE_VARIABLES = [
	"ATOMIC_STORAGE",
	"ATOMIC_SESSIONS_STORAGE",
	"ATOMIC_WORKFLOWS_JOURNAL",
	"ATOMIC_CODING_AGENT_SESSION_DIR",
	"ATOMIC_WORKFLOW_JOURNAL_PATH",
];
const OLD = "2026-01-01T00:00:00.000Z";
const NOTE =
	/\n\n\[… [\d,]+ characters of this tool output were removed by "atomic storage cleanup --trim-tool-output" …\]\n\n/;
const STORE_SCHEMA = "atomic";
const SCHEMA_PREFIX = "(CASE WHEN current_schema() = 'public' THEN '' ELSE current_schema() || ':' END)";
const openLockKey = (sessionId: string, prefix = "") =>
	`pg_catalog.hashtextextended((${SCHEMA_PREFIX}) || '${prefix}session_open:${sessionId}', 0)`;
const STILL_WAITING_MS = 350;
const COMPLETES_IN_MS = 5_000;

let root: string;
let agentDir: string;
let project: string;

beforeEach(() => {
	for (const name of STORAGE_VARIABLES) vi.stubEnv(name, "");
	root = makeTempDirectory("storage-pg-trim-");
	agentDir = join(root, "agent");
	project = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project, { recursive: true });
});

afterEach(() => {
	vi.unstubAllEnvs();
	removeTempDirectory(root);
});

function rawClient(scope: PostgresScope): pg.Client {
	const url = new URL(scope.url);
	if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
	return new pg.Client({ connectionString: url.href });
}

function namedStorage(scope: PostgresScope, prefix?: string): string {
	const secrets: Record<string, { file: string }> = {};
	if (postgresTestPassword !== undefined) {
		const file = join(root, "password");
		writeFileSync(file, postgresTestPassword, { mode: 0o600 });
		secrets.password = { file };
	}
	const adapter = fileURLToPath(new URL("../../packages/storage-postgres", import.meta.url));
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [adapter] }));
	return JSON.stringify({
		adapter: POSTGRES_ADAPTER_PACKAGE,
		options: { url: scope.url },
		secrets,
		...(prefix === undefined ? {} : { prefix }),
	});
}

async function cleanup(
	named: string,
	flags: readonly string[],
	confirm?: (question: string) => Promise<boolean>,
): Promise<{ code: number; out: string; err: string; asked: string[] }> {
	const out: string[] = [];
	const err: string[] = [];
	const asked: string[] = [];
	const code = await runStorageCommand(["cleanup", ...flags, "--storage", named], {
		cwd: project,
		agentDir,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
		...(confirm === undefined
			? {}
			: {
					confirm: async (question: string) => {
						asked.push(question);
						return await confirm(question);
					},
				}),
	});
	return { code, out: out.join("\n"), err: err.join("\n"), asked };
}

function user(id: string, parentId: string | null, at: string, text: string): SessionEntry {
	return { type: "message", id, parentId, timestamp: at, message: { role: "user", content: text, timestamp: 1 } };
}

function toolResult(id: string, parentId: string, at: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: at,
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName: "bash",
			content: [{ type: "text", text }],
			details: { wallTimeMs: 5 },
			isError: false,
			timestamp: 1,
		},
	} as SessionEntry;
}

/** A long tool output whose head, middle and tail each hold a word of their own. */
function output(chars: number): string {
	const filler = "0123456789abcdef\n".repeat(Math.ceil(chars / 17)).slice(0, chars - 60);
	const half = Math.floor(filler.length / 2);
	return `HEADWORD\n${filler.slice(0, half)}\nMIDDLEWORD\n${filler.slice(half)}\nTAILWORD\n`;
}

async function saveSession(store: SqlSessionStore, id: string): Promise<void> {
	const now = new Date().toISOString();
	await store.create({ id, version: 4, createdAt: OLD, cwd: "/repo" }, [
		user(`${id}-u`, null, OLD, `question ${"q".repeat(40_000)}`),
		toolResult(`${id}-long`, `${id}-u`, OLD, output(60_000)),
		toolResult(`${id}-chunked`, `${id}-long`, OLD, output(1_500_000)),
		toolResult(`${id}-short`, `${id}-chunked`, OLD, output(10_000)),
		toolResult(`${id}-recent`, `${id}-short`, now, output(60_000)),
	]);
}

function textOf(entry: SessionEntry): string {
	const message = (entry as { message: { content: string | { type: string; text?: string }[] } }).message;
	return typeof message.content === "string" ? message.content : message.content.map((block) => block.text).join("");
}

/** Waits until a connection in `scope`'s database is blocked waiting for shared advisory lock `gateKey`. */
async function waitForAdvisoryGateWaiter(scope: PostgresScope, gateKey: number): Promise<void> {
	await vi.waitFor(
		async () => {
			const probe = rawClient(scope);
			await probe.connect();
			try {
				const { rows } = await probe.query<{ waiting: string }>(
					`SELECT count(*)::text AS waiting FROM pg_locks
					 WHERE locktype = 'advisory'
					   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
					   AND classid = 0 AND objid = $1
					   AND NOT granted AND mode = 'ShareLock'`,
					[gateKey],
				);
				assert.ok(Number(rows[0]?.waiting ?? 0) >= 1);
			} finally {
				await probe.end();
			}
		},
		{ timeout: 10_000, interval: 50 },
	);
}

/** Whether `promise` settles within `ms`. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settled = await Promise.race([
		promise.then(
			() => true,
			() => true,
		),
		new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), ms);
		}),
	]);
	clearTimeout(timer);
	return settled;
}

describe.skipIf(postgresSkipReason !== undefined)("atomic storage cleanup --trim-tool-output on PostgreSQL", () => {
	test("trims old long inline and chunked tool results, reports JSON and dry-run, and is idempotent", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "old");
			const before = (await store.load("old")).entries;
			await store.close();
			const named = namedStorage(scope);

			const planned = await cleanup(named, ["--trim-tool-output", "90", "-n"]);
			assert.equal(planned.code, 0, planned.err);
			assert.match(
				planned.out,
				/^Would trim 2 tool results older than 90 days in 1 session to their first and last part \(about 1\.\d MB\)\.$/m,
			);
			const checkUnchanged = await SqlSessionStore.open(await scope.open());
			assert.deepEqual((await checkUnchanged.load("old")).entries, before);
			await checkUnchanged.close();

			const result = await cleanup(named, ["--trim-tool-output", "90", "--yes", "--json"]);
			assert.equal(result.code, 0, result.err);
			const report = JSON.parse(result.out) as {
				kind: string;
				method: string;
				trimmedToolOutput: Record<string, number>;
			};
			assert.equal(report.kind, "cleaned");
			assert.equal(report.method, "vacuum");
			assert.equal(report.trimmedToolOutput.results, 2);
			assert.equal(report.trimmedToolOutput.sessions, 1);
			assert.equal(report.trimmedToolOutput.sessionsInUse, 0);
			assert.ok(report.trimmedToolOutput.bytesFreed > 1_500_000, `${report.trimmedToolOutput.bytesFreed}`);

			const reopened = await SqlSessionStore.open(await scope.open());
			const after = (await reopened.load("old")).entries;
			await reopened.close();
			assert.deepEqual(
				after.map((entry) => [entry.id, entry.parentId]),
				before.map((entry) => [entry.id, entry.parentId]),
			);
			const byId = new Map(after.map((entry) => [entry.id, entry]));
			for (const id of ["old-long", "old-chunked"]) {
				const text = textOf(byId.get(id)!);
				assert.match(text, NOTE, id);
				assert.ok(text.startsWith("HEADWORD\n") && text.endsWith("\nTAILWORD\n"), id);
				assert.doesNotMatch(text, /MIDDLEWORD/);
			}
			for (const id of ["old-u", "old-short", "old-recent"])
				assert.equal(textOf(byId.get(id)!), textOf(before.find((entry) => entry.id === id)!), id);

			const again = await cleanup(named, ["--trim-tool-output", "90", "--yes", "--json"]);
			assert.equal(again.code, 0, again.err);
			assert.equal(
				(JSON.parse(again.out) as { trimmedToolOutput: { results: number } }).trimmedToolOutput.results,
				0,
			);
		});
	});

	test("handles an empty PostgreSQL database with no Atomic tables yet", async () => {
		await withPostgresDatabase(async (scope) => {
			const named = namedStorage(scope);
			const result = await cleanup(named, ["--trim-tool-output", "90", "--yes", "--json"]);
			assert.equal(result.code, 0, result.err);
			const report = JSON.parse(result.out) as { kind: string; trimmedToolOutput: Record<string, number> };
			assert.equal(report.kind, "nothing");
			assert.equal(report.trimmedToolOutput.results, 0);
		});
	});

	test("refuses without --yes when there is no terminal to ask on, without opening the server", async () => {
		const unreachable = JSON.stringify({
			adapter: POSTGRES_ADAPTER_PACKAGE,
			options: { url: "postgresql://postgres@127.0.0.1:1/postgres" },
		});
		const refused = await cleanup(unreachable, ["--trim-tool-output", "90"]);
		assert.equal(refused.code, 2);
		assert.match(refused.err, /can't be undone and there is no terminal to confirm it on: .* then with --yes/);
	});

	test("skips an open session and a session whose entries a running shared fork reads", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "busy");
			await saveSession(store, "parent");
			await saveSession(store, "idle");
			await store.openMarkers.put("busy", sessionOpenProcessMarker());
			const head = await store.readEntrySizes("parent", 1, 0);
			await store.createFork(
				{ id: "fork", version: 4, createdAt: OLD, cwd: "/repo" },
				completeSessionForkStream("parent", head.epoch, 5),
				{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
			);
			await store.openMarkers.put("fork", sessionOpenProcessMarker());
			const beforeBusy = (await store.load("busy")).entries;
			const beforeParent = (await store.load("parent")).entries;
			await store.close();

			const named = namedStorage(scope);
			const result = await cleanup(named, ["--trim-tool-output", "90", "--yes", "--json"]);
			assert.equal(result.code, 0, result.err);
			const report = JSON.parse(result.out) as { trimmedToolOutput: Record<string, number> };
			assert.equal(report.trimmedToolOutput.sessions, 1, "only the idle session is trimmed");
			assert.ok(report.trimmedToolOutput.sessionsInUse >= 2, JSON.stringify(report.trimmedToolOutput));

			const reopened = await SqlSessionStore.open(await scope.open());
			assert.deepEqual((await reopened.load("busy")).entries, beforeBusy);
			assert.deepEqual((await reopened.load("parent")).entries, beforeParent);
			assert.match(textOf((await reopened.load("idle")).entries.find((entry) => entry.id === "idle-long")!), NOTE);
			await reopened.close();
		});
	});

	test("leaves history search sound for both source and sharing fork after both were indexed", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "parent");
			const head = await store.readEntrySizes("parent", 1, 0);
			await store.createFork(
				{ id: "fork", version: 4, createdAt: OLD, cwd: "/repo" },
				completeSessionForkStream("parent", head.epoch, 5),
				{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
			);
			for (const id of ["parent", "fork"]) assert.equal((await indexSessionHistory(store, id)).outcome, "complete");

			const named = namedStorage(scope);
			assert.equal((await cleanup(named, ["--trim-tool-output", "90", "--yes"])).code, 0);

			const history = createHistoryRouter({ cwd: "/repo", sessionStore: () => store });
			const search = async (id: string, pattern: string) =>
				(await history.search?.(`history://sessions/${id}`, {
					pattern,
					ignoreCase: false,
					literal: true,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
			for (const id of ["parent", "fork"]) {
				assert.match(await search(id, "HEADWORD"), new RegExp(`${id}:2: HEADWORD`));
				assert.match(await search(id, "TAILWORD"), new RegExp(`${id}:3: TAILWORD`));
				assert.doesNotMatch(await search(id, "MIDDLEWORD"), new RegExp(`${id}:[23]: MIDDLEWORD`));
				assert.match(await search(id, "characters of this tool output were removed"), new RegExp(`${id}:2: `));
			}
			await store.close();
		});
	});

	test("keeps an in-flight index write of pre-trim text out of both source and sharing fork on PostgreSQL", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "parent");
			const head = await store.readEntrySizes("parent", 1, 0);
			await store.createFork(
				{ id: "fork", version: 4, createdAt: OLD, cwd: "/repo" },
				completeSessionForkStream("parent", head.epoch, 5),
				{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
			);

			const pauseIndexer = (sessionId: string) => {
				let reached!: () => void;
				let release!: () => void;
				const read = new Promise<void>((resolve) => {
					reached = resolve;
				});
				const go = new Promise<void>((resolve) => {
					release = resolve;
				});
				let held = false;
				const pausedStore = new Proxy(store, {
					get(target, key) {
						if (key === "readEntryRange")
							return async (...args: Parameters<NonNullable<SqlSessionStore["readEntryRange"]>>) => {
								const page = await target.readEntryRange(...args);
								if (!held) {
									held = true;
									reached();
									await go;
								}
								return page;
							};
						const value = Reflect.get(target, key, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				return { running: indexSessionHistory(pausedStore, sessionId), read, release };
			};
			const parentIdx = pauseIndexer("parent");
			const forkIdx = pauseIndexer("fork");
			await Promise.all([parentIdx.read, forkIdx.read]);

			const named = namedStorage(scope);
			assert.equal((await cleanup(named, ["--trim-tool-output", "90", "--yes"])).code, 0);
			parentIdx.release();
			forkIdx.release();
			await Promise.all([parentIdx.running, forkIdx.running]);
			for (const id of ["parent", "fork"]) assert.equal((await indexSessionHistory(store, id)).outcome, "complete");

			const history = createHistoryRouter({ cwd: "/repo", sessionStore: () => store });
			const search = async (id: string, pattern: string) =>
				(await history.search?.(`history://sessions/${id}`, {
					pattern,
					ignoreCase: false,
					literal: true,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
			for (const id of ["parent", "fork"]) {
				assert.doesNotMatch(await search(id, "MIDDLEWORD"), new RegExp(`${id}:[23]: MIDDLEWORD`));
				assert.match(await search(id, "characters of this tool output were removed"), new RegExp(`${id}:2: `));
			}
			await store.close();
		});
	});

	test("terminal preview pins exact revisions across batches, forks, declines, and concurrent rewrites", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			const manyEntries: SessionEntry[] = [user("many-u", null, OLD, "go")];
			for (let index = 0; index < 40; index++)
				manyEntries.push(toolResult(`many-${index}`, manyEntries.at(-1)!.id, OLD, output(20_000)));
			await store.create({ id: "many", version: 4, createdAt: OLD, cwd: "/repo" }, manyEntries);
			await saveSession(store, "parent");
			const head = await store.readEntrySizes("parent", 1, 0);
			await store.createFork(
				{ id: "zfork", version: 4, createdAt: OLD, cwd: "/repo" },
				completeSessionForkStream("parent", head.epoch, 5),
				{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
			);
			await store.append("zfork", [toolResult("zfork-own", "parent-recent", OLD, output(60_000))], { expectSeq: 5 });
			await saveSession(store, "moved");
			await saveSession(store, "busy");
			const marker = sessionOpenProcessMarker();
			await store.openMarkers.put("busy", marker);

			const named = namedStorage(scope);
			const declined = await cleanup(named, ["--trim-tool-output", "90"], async () => false);
			assert.equal(declined.code, 1, declined.err);
			assert.deepEqual(declined.asked, ["Trim 45 tool results? This can't be undone."]);

			const accepted = await cleanup(named, ["--trim-tool-output", "90", "--json"], async () => {
				// While the prompt waits: `busy` closes and `moved` is rewritten with different entries at the same seqs.
				await store.openMarkers.remove("busy", marker.token);
				await store.replace(
					"moved",
					{ id: "moved", version: 4, createdAt: OLD, cwd: "/repo" },
					[
						user("other-u", null, OLD, "another"),
						toolResult("other-long", "other-u", OLD, output(60_000)),
						toolResult("other-chunked", "other-long", OLD, output(1_500_000)),
						toolResult("other-short", "other-chunked", OLD, output(10_000)),
						toolResult("other-recent", "other-short", new Date().toISOString(), output(60_000)),
					],
					{ expectSeq: 5 },
				);
				return true;
			});
			assert.equal(accepted.code, 0, accepted.err);
			assert.equal(
				(JSON.parse(accepted.out) as { trimmedToolOutput: { results: number } }).trimmedToolOutput.results,
				43,
				"40 in many + 2 in parent + 1 in zfork; moved and busy are untouched",
			);

			assert.equal((await store.load("many")).entries.filter((entry) => NOTE.test(textOf(entry))).length, 40);
			assert.match(textOf((await store.load("zfork")).entries.find((entry) => entry.id === "zfork-own")!), NOTE);
			for (const entry of (await store.load("moved")).entries) assert.doesNotMatch(textOf(entry), NOTE, entry.id);
			assert.doesNotMatch(
				textOf((await store.load("busy")).entries.find((entry) => entry.id === "busy-long")!),
				NOTE,
			);
			await store.close();
		});
	});

	test("openMarkers.put takes a shared advisory lock that waits on an active trim of the same session only", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "target");
			await saveSession(store, "other");
			const holder = rawClient(scope);
			await holder.connect();
			let released = false;
			const release = async () => {
				if (released) return;
				released = true;
				await holder.query("COMMIT");
			};
			try {
				await holder.query("BEGIN");
				await holder.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(${openLockKey("target")})`);

				const sameSessionOpen = store.openMarkers.put("target", sessionOpenProcessMarker());
				assert.equal(
					await settlesWithin(store.openMarkers.put("other", sessionOpenProcessMarker()), COMPLETES_IN_MS),
					true,
					"opening a different session never waits",
				);
				assert.equal(
					await settlesWithin(sameSessionOpen, STILL_WAITING_MS),
					false,
					"opening the session being trimmed waits for the exclusive lock",
				);
				await release();
				await sameSessionOpen;
			} finally {
				await release().catch(() => {});
				await holder.end();
				await store.close();
			}
		});
	});

	test("trim waits for an in-flight session open to commit, sees its marker, and skips the session", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "racing");
			const before = (await store.load("racing")).entries;

			// Simulate an in-flight openMarkers.put transaction that holds the shared advisory lock and has inserted its
			// marker row, not yet committed. Under READ COMMITTED without the exclusive open advisory lock on trim,
			// trim would read no marker and rewrite the session while it opens.
			const opener = rawClient(scope);
			await opener.connect();
			let committed = false;
			const commitOpener = async () => {
				if (committed) return;
				committed = true;
				await opener.query("COMMIT");
			};
			try {
				const marker = sessionOpenProcessMarker();
				await opener.query("BEGIN");
				await opener.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				await opener.query(`SELECT pg_catalog.pg_advisory_xact_lock_shared(${openLockKey("racing")})`);
				await opener.query(
					`INSERT INTO session_open (session_id, token, pid, host, heartbeat_at, schema_version, build)
					 VALUES ($1, $2, $3, $4, (floor(extract(epoch from clock_timestamp()) * 1000))::bigint, 3, $5)`,
					["racing", marker.token, marker.pid, marker.host, marker.build ?? null],
				);

				const db = await scope.open();
				const trim = toolOutputTrimStep(90).run({ database: db, prefix: "" });
				assert.equal(
					await settlesWithin(trim, STILL_WAITING_MS),
					false,
					"trim waits while the session's shared open lock is held",
				);
				await commitOpener();
				const outcome = await trim;
				assert.equal(outcome.count, 0, "trim saw the newly committed open marker and trimmed nothing");
				assert.equal(outcome.inUse, 1);
				assert.deepEqual((await store.load("racing")).entries, before);
			} finally {
				await commitOpener().catch(() => {});
				await opener.end();
				await store.close();
			}
		});
	});

	test("trim waits for an in-flight open of a sharing fork, sees its marker, and skips the parent", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "parent");
			const head = await store.readEntrySizes("parent", 1, 0);
			// A recent fork reading an old parent: cleanup visits only `parent`, so only locking fork readers' open keys
			// serializes `parent`'s trim against `zfork` opening.
			await store.createFork(
				{ id: "zfork", version: 4, createdAt: new Date().toISOString(), cwd: "/repo" },
				completeSessionForkStream("parent", head.epoch, 5),
				{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
			);
			const before = (await store.load("parent")).entries;

			const opener = rawClient(scope);
			await opener.connect();
			let committed = false;
			const commitOpener = async () => {
				if (committed) return;
				committed = true;
				await opener.query("COMMIT");
			};
			try {
				const marker = sessionOpenProcessMarker();
				await opener.query("BEGIN");
				await opener.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				await opener.query(`SELECT pg_catalog.pg_advisory_xact_lock_shared(${openLockKey("zfork")})`);
				await opener.query(
					`INSERT INTO session_open (session_id, token, pid, host, heartbeat_at, schema_version, build)
					 VALUES ($1, $2, $3, $4, (floor(extract(epoch from clock_timestamp()) * 1000))::bigint, 3, $5)`,
					["zfork", marker.token, marker.pid, marker.host, marker.build ?? null],
				);

				const db = await scope.open();
				const trim = toolOutputTrimStep(90).run({ database: db, prefix: "" });
				assert.equal(
					await settlesWithin(trim, STILL_WAITING_MS),
					false,
					"parent trim waits while a sharing fork's shared open lock is held",
				);
				await commitOpener();
				const outcome = await trim;
				assert.equal(outcome.count, 0, "parent trim saw the fork's newly committed open marker and skipped parent");
				assert.ok((outcome.inUse ?? 0) >= 1);
				assert.deepEqual((await store.load("parent")).entries, before);
			} finally {
				await commitOpener().catch(() => {});
				await opener.end();
				await store.close();
			}
		});
	});

	test("active trim batch blocks concurrent createFork and openMarkers.put on its session, not unrelated sessions", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "trimmed");
			await saveSession(store, "unrelated");
			const head = await store.readEntrySizes("trimmed", 1, 0);

			// Stall the trim's UPDATE on session_entries with a test trigger gated by an advisory lock so we can verify
			// what blocks and what runs freely while a real trim batch holds its locks.
			const gateKey = 7801478;
			const control = rawClient(scope);
			await control.connect();
			let released = false;
			const release = async () => {
				if (released) return;
				released = true;
				await control.query("COMMIT");
			};
			try {
				await control.query(`SET search_path TO "${STORE_SCHEMA}"`);
				await control.query(`
					CREATE FUNCTION pause_trim_once() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN
						IF NEW.session_id = 'trimmed' AND NEW.seq = 2 THEN
							PERFORM pg_catalog.pg_advisory_xact_lock_shared(${gateKey});
						END IF;
						RETURN NEW;
					END $$;
					CREATE TRIGGER pause_trim_once_tr BEFORE UPDATE ON session_entries
						FOR EACH ROW EXECUTE FUNCTION pause_trim_once();
				`);
				await control.query("BEGIN");
				await control.query(`SELECT pg_catalog.pg_advisory_xact_lock(${gateKey})`);

				const trimDb = await scope.open();
				const trim = toolOutputTrimStep(90).run({ database: trimDb, prefix: "" });
				// Wait until the trim transaction actually reaches the UPDATE trigger (holding its row + open locks).
				await waitForAdvisoryGateWaiter(scope, gateKey);

				// While trim holds locks on `trimmed`:
				// 1. Writing to `unrelated` completes immediately (trim does NOT take the whole-database lock).
				assert.equal(
					await settlesWithin(
						store.append("unrelated", [user("u-new", "unrelated-recent", OLD, "hi")], { expectSeq: 5 }),
						COMPLETES_IN_MS,
					),
					true,
					"unrelated session writes do not wait for trim",
				);
				// 2. Opening `unrelated` completes immediately.
				assert.equal(
					await settlesWithin(store.openMarkers.put("unrelated", sessionOpenProcessMarker()), COMPLETES_IN_MS),
					true,
					"unrelated session opens do not wait for trim",
				);
				// 3. Opening `trimmed` waits for the trim batch to commit.
				const opening = store.openMarkers.put("trimmed", sessionOpenProcessMarker());
				assert.equal(
					await settlesWithin(opening, STILL_WAITING_MS),
					false,
					"opening the trimmed session waits for the active batch",
				);
				// 4. Forking `trimmed` waits for the trim batch's FOR UPDATE row lock.
				const forking = store.createFork(
					{ id: "late-fork", version: 4, createdAt: OLD, cwd: "/repo" },
					completeSessionForkStream("trimmed", head.epoch, 5),
					{ store, sessionId: "trimmed", epoch: head.epoch, hashes: [], receipts: new Map() },
				);
				assert.equal(
					await settlesWithin(forking, STILL_WAITING_MS),
					false,
					"forking the trimmed session waits for the active batch",
				);

				await release();
				const outcome = await trim;
				assert.equal(outcome.count, 2);
				await opening;
				await forking;
				// Once the fork and open finish, both see the post-trim text.
				assert.match(
					textOf((await store.load("trimmed")).entries.find((entry) => entry.id === "trimmed-long")!),
					NOTE,
				);
				assert.match(
					textOf((await store.load("late-fork")).entries.find((entry) => entry.id === "trimmed-long")!),
					NOTE,
				);
			} finally {
				await release().catch(() => {});
				await control.end();
				await store.close();
			}
		});
	});

	test("50 concurrent openMarkers.put calls on the same session share the advisory lock without blocking each other", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open({ maxConnections: 16 }));
			await saveSession(store, "shared");
			const results = await Promise.all(
				Array.from({ length: 50 }, (_, index) =>
					store.openMarkers.put("shared", {
						token: `${10_000 + index}-0123456789abcdef`,
						pid: 10_000 + index,
						host: "bench-host",
						build: index % 2 === 0 ? "0.11.0" : undefined,
					}),
				),
			);
			assert.equal(results.length, 50);
			assert.equal((await store.openMarkers.list("shared")).length, 50);
			await store.close();
		});
	});

	test("openMarkers.put runs in one pipelined round trip on PostgreSQL", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "trips");
			// Warm the connection and prepared statement.
			await store.openMarkers.put("trips", sessionOpenProcessMarker());
			const originalQuery = pg.Client.prototype.query;
			const unanswered = new WeakMap<pg.Client, number>();
			let trips = 0;
			pg.Client.prototype.query = function (this: pg.Client, ...args: Parameters<pg.Client["query"]>) {
				const pending = unanswered.get(this) ?? 0;
				if (pending === 0) trips += 1;
				unanswered.set(this, pending + 1);
				const answered = () => unanswered.set(this, (unanswered.get(this) ?? 1) - 1);
				const result = Reflect.apply(originalQuery, this, args) as unknown as Promise<unknown>;
				void result.then(answered, answered);
				return result;
			} as pg.Client["query"];
			try {
				await store.openMarkers.put("trips", sessionOpenProcessMarker());
			} finally {
				pg.Client.prototype.query = originalQuery;
				await store.close();
			}
			assert.equal(trips, 1, `expected 1 pipelined round trip for openMarkers.put, got ${trips}`);
		});
	});

	test("multi-batch preview reads one repeatable-read snapshot even when the session is replaced mid-preview", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			const originalEntries: SessionEntry[] = [user("orig-u", null, OLD, "go")];
			for (let index = 0; index < 40; index++)
				originalEntries.push(toolResult(`orig-${index}`, originalEntries.at(-1)!.id, OLD, output(20_000)));
			await store.create({ id: "snap", version: 4, createdAt: OLD, cwd: "/repo" }, originalEntries);

			const db = await scope.open();
			let replaced = false;
			const hooked = new Proxy(db, {
				get(target, key) {
					if (key === "transaction")
						return async (
							body: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>,
							options?: Parameters<typeof db.transaction>[1],
						) =>
							target.transaction(async (tx) => {
								let batchQueries = 0;
								const wrappedTx = new Proxy(tx, {
									get(inner, prop) {
										if (prop === "all")
											return async (...args: Parameters<typeof tx.all>) => {
												const rows = await inner.all(...args);
												if (
													typeof args[0] === "string" &&
													args[0].includes("FROM session_entries") &&
													++batchQueries === 1 &&
													!replaced
												) {
													replaced = true;
													const replacement: SessionEntry[] = [user("rep-u", null, OLD, "go")];
													for (let index = 0; index < 40; index++)
														replacement.push(
															toolResult(`rep-${index}`, replacement.at(-1)!.id, OLD, output(20_000)),
														);
													await store.replace(
														"snap",
														{ id: "snap", version: 4, createdAt: OLD, cwd: "/repo" },
														replacement,
														{ expectSeq: 41 },
													);
												}
												return rows;
											};
										const value = Reflect.get(inner, prop, inner);
										return typeof value === "function" ? value.bind(inner) : value;
									},
								});
								return body(wrappedTx);
							}, options);
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});

			const counted = new Map<string, { revision: string; readonly seqs: Set<number> }>();
			const planned = await toolOutputTrimStep(90, { counted }).plan({ database: hooked, prefix: "" });
			assert.equal(replaced, true, "session was replaced between preview batches");
			assert.equal(planned.count, 40);
			// The preview pinned the pre-replace revision (REPEATABLE READ), so applying `only: counted` trims nothing
			// from the replacement session.
			const applied = await toolOutputTrimStep(90, { only: counted }).run({ database: db, prefix: "" });
			assert.equal(applied.count, 0, "replacement entries were never previewed and must not be trimmed");
			for (const entry of (await store.load("snap")).entries) assert.doesNotMatch(textOf(entry), NOTE, entry.id);
			await store.close();
		});
	});

	test("trims cleanly under a custom table prefix on PostgreSQL", async () => {
		await withPostgresDatabase(async (scope) => {
			const prefix = "wf_ps_";
			const store = await SqlSessionStore.open(await scope.open(), { prefix });
			await saveSession(store, "prefixed");
			await store.close();

			const named = namedStorage(scope, prefix);
			const result = await cleanup(named, ["--trim-tool-output", "90", "--yes", "--json"]);
			assert.equal(result.code, 0, result.err);
			assert.equal(
				(JSON.parse(result.out) as { trimmedToolOutput: { results: number } }).trimmedToolOutput.results,
				2,
			);

			const reopened = await SqlSessionStore.open(await scope.open(), { prefix });
			assert.match(
				textOf((await reopened.load("prefixed")).entries.find((entry) => entry.id === "prefixed-long")!),
				NOTE,
			);
			await reopened.close();
		});
	});

	test("SessionManager.open waits while an active trim batch holds its locks and then reads post-trim history", async () => {
		await withPostgresDatabase(async (scope) => {
			const writer = await SqlSessionStore.open(await scope.open());
			const reader = await SqlSessionStore.open(await scope.open());
			await saveSession(writer, "live-open");
			const head = await writer.readEntrySizes("live-open", 1, 0);
			await writer.createFork(
				{ id: "live-fork", version: 4, createdAt: new Date().toISOString(), cwd: "/repo" },
				completeSessionForkStream("live-open", head.epoch, 5),
				{ store: writer, sessionId: "live-open", epoch: head.epoch, hashes: [], receipts: new Map() },
			);

			const gateKey = 78410301;
			const control = rawClient(scope);
			await control.connect();
			let released = false;
			const release = async () => {
				if (released) return;
				released = true;
				await control.query("COMMIT");
			};
			try {
				await control.query(`SET search_path TO "${STORE_SCHEMA}"`);
				await control.query(`
					CREATE FUNCTION pause_live_open_trim() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN
						IF NEW.session_id = 'live-open' AND NEW.seq = 2 THEN
							PERFORM pg_catalog.pg_advisory_xact_lock_shared(${gateKey});
						END IF;
						RETURN NEW;
					END $$;
					CREATE TRIGGER pause_live_open_trim_tr BEFORE UPDATE ON session_entries
						FOR EACH ROW EXECUTE FUNCTION pause_live_open_trim();
				`);
				await control.query("BEGIN");
				await control.query(`SELECT pg_catalog.pg_advisory_xact_lock(${gateKey})`);

				const trimDb = await scope.open();
				const trim = toolOutputTrimStep(90).run({ database: trimDb, prefix: "" });
				await waitForAdvisoryGateWaiter(scope, gateKey);

				// Both direct SessionManager.open on the trimmed session and on its sharing fork must wait for the trim
				// batch to commit rather than loading pre-trim entries while the batch mutates them.
				const openingOwner = SessionManager.open(reader, "live-open", undefined, { history: "tail" });
				const openingFork = SessionManager.open(reader, "live-fork", undefined, { history: "tail" });
				assert.equal(await settlesWithin(openingOwner, STILL_WAITING_MS), false, "owner SessionManager.open waits");
				assert.equal(await settlesWithin(openingFork, STILL_WAITING_MS), false, "fork SessionManager.open waits");

				await release();
				assert.equal((await trim).count, 2);
				const [ownerManager, forkManager] = await Promise.all([openingOwner, openingFork]);
				for (const manager of [ownerManager, forkManager]) {
					const trimmed = manager.getEntries().find((entry) => entry.id === "live-open-long")!;
					assert.match(textOf(trimmed), NOTE);
					assert.doesNotMatch(textOf(trimmed), /MIDDLEWORD/);
				}
			} finally {
				await release().catch(() => {});
				await control.end();
				await reader.close();
				await writer.close();
			}
		});
	});

	test("admitSessionManagerOpen commits the open marker, reloads if trimmed in the gap, and fails closed on put error", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "gap");
			const manager = await SessionManager.open(store, "gap", undefined, { history: "tail" });
			assert.match(textOf(manager.getEntries().find((entry) => entry.id === "gap-long")!), /MIDDLEWORD/);

			// Trim runs in the gap between SessionManager.open returning and live session admission.
			const trimDb = await scope.open();
			assert.equal((await toolOutputTrimStep(90).run({ database: trimDb, prefix: "" })).count, 2);

			// Live admission commits the open marker, observes the revision change, reloads post-trim entries, and blocks
			// subsequent trims while the hold is active.
			const release = await admitSessionManagerOpen(manager, agentDir);
			try {
				const reloaded = manager.getEntries().find((entry) => entry.id === "gap-long")!;
				assert.match(textOf(reloaded), NOTE);
				assert.doesNotMatch(textOf(reloaded), /MIDDLEWORD/);
				const markers = await store.openMarkers.list("gap");
				assert.ok(markers.length >= 1, "open marker is committed before live session runs");
				const blocked = await toolOutputTrimStep(90).run({ database: trimDb, prefix: "" });
				assert.equal(blocked.inUse, 1);
			} finally {
				await release();
			}

			// Fail closed when open-marker publication rejects: neither SessionManager.open nor admitSessionManagerOpen
			// continues with an unmarked session.
			const failingStore = new Proxy(store, {
				get(target, key) {
					if (key === "openMarkers")
						return {
							put: async () => {
								throw new Error("marker write refused");
							},
							remove: async () => {},
							list: async () => [],
						};
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			await assert.rejects(
				SessionManager.open(failingStore, "gap", undefined, { history: "tail" }),
				/marker write refused/,
			);
			const managerWithFailingPut = await SessionManager.open(store, "gap", undefined, { history: "tail" });
			const origPut = store.openMarkers.put.bind(store.openMarkers);
			store.openMarkers.put = async () => {
				throw new Error("admission marker failed");
			};
			try {
				await assert.rejects(admitSessionManagerOpen(managerWithFailingPut, agentDir), /admission marker failed/);
			} finally {
				store.openMarkers.put = origPut;
			}
			await store.close();
		});
	});

	test("a read that keeps its open mark for the admission skips a trim in the gap, and the admission takes the mark over", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "kept");
			const manager = await openSessionManagerKeepingReadHold<SessionManager, typeof SessionManager>(
				SessionManager,
				store,
				"kept",
				agentDir,
				{ history: "tail" },
			);
			assert.match(
				textOf(manager.getEntries().find((entry: SessionEntry) => entry.id === "kept-long")!),
				/MIDDLEWORD/,
			);
			assert.equal((await store.openMarkers.list("kept")).length, 1, "the read's mark stays");

			// A trim in the gap between the read and the admission sees the mark and skips the session.
			const trimDb = await scope.open();
			const gap = await toolOutputTrimStep(90).run({ database: trimDb, prefix: "" });
			assert.equal(gap.count, 0);
			assert.equal(gap.inUse, 1);

			const release = await admitSessionManagerOpen(manager, agentDir);
			try {
				assert.match(
					textOf(manager.getEntries().find((entry: SessionEntry) => entry.id === "kept-long")!),
					/MIDDLEWORD/,
				);
				assert.equal((await store.openMarkers.list("kept")).length, 1, "the admission holds the same mark");
				assert.equal((await toolOutputTrimStep(90).run({ database: trimDb, prefix: "" })).inUse, 1);
			} finally {
				await release();
			}
			assert.deepEqual(await store.openMarkers.list("kept"), [], "closing the session removes the mark");

			// A resume that stops before the admission removes the mark before its store closes.
			const stopped = await openSessionManagerKeepingReadHold<SessionManager, typeof SessionManager>(
				SessionManager,
				store,
				"kept",
				agentDir,
				{ history: "tail" },
			);
			assert.equal((await store.openMarkers.list("kept")).length, 1);
			await releaseSessionManagerReadHold(stopped);
			assert.deepEqual(await store.openMarkers.list("kept"), []);
			await store.close();
		});
	});

	test("an admission whose kept mark the database's clock calls stale puts it again and reloads a trim", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "aged");
			const manager = await openSessionManagerKeepingReadHold<SessionManager, typeof SessionManager>(
				SessionManager,
				store,
				"aged",
				agentDir,
				{ history: "tail" },
			);
			// The database's clock says the mark is older than any trim counts (the row names another host, so the trim judges
			// it by its heartbeat, not by this process): a trim in the gap goes ahead.
			const raw = rawClient(scope);
			await raw.connect();
			try {
				await raw.query(
					`UPDATE "${STORE_SCHEMA}".session_open SET heartbeat_at = heartbeat_at - 3600000, host = 'another-host'
					WHERE session_id = $1`,
					["aged"],
				);
			} finally {
				await raw.end();
			}
			const trimDb = await scope.open();
			assert.equal((await toolOutputTrimStep(90).run({ database: trimDb, prefix: "" })).count, 2);

			const release = await admitSessionManagerOpen(manager, agentDir);
			try {
				const reloaded = manager.getEntries().find((entry: SessionEntry) => entry.id === "aged-long")!;
				assert.match(textOf(reloaded), NOTE);
				assert.doesNotMatch(textOf(reloaded), /MIDDLEWORD/);
				assert.equal((await toolOutputTrimStep(90).run({ database: trimDb, prefix: "" })).inUse, 1);
			} finally {
				await release();
			}
			await store.close();
		});
	});

	for (const isolation of ["read committed", "repeatable read"]) {
		test(`an admission's check waits for a trim batch in flight and then reads its revision (default ${isolation})`, async () => {
			await withPostgresDatabase(async (scope) => {
				const setupDb = await scope.open();
				const setup = await SqlSessionStore.open(setupDb);
				await saveSession(setup, "racing-admission");
				await setup.close();
				await setupDb.close();
				// A database whose transactions default to another isolation level, for connections opened from now on: the
				// check sets its own.
				await scope.admin.exec(`ALTER DATABASE ${scope.name} SET default_transaction_isolation = '${isolation}'`);
				const database = await scope.open();
				const shown = await database.get<{ default_transaction_isolation: string }>(
					"SHOW default_transaction_isolation",
				);
				assert.equal(shown?.default_transaction_isolation, isolation);
				const store = await SqlSessionStore.open(database);
				const marker = sessionOpenProcessMarker();
				await store.openMarkers.put("racing-admission", marker);
				const info = sqlSessionStoreOpenInfo(store)!;
				const before = (await info.readAdmission!("racing-admission", marker.token)).revision;

				// A trim batch holds the session's open lock exclusively and has changed the revision, not yet committed.
				const trim = rawClient(scope);
				await trim.connect();
				let committed = false;
				try {
					await trim.query("BEGIN");
					await trim.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
					await trim.query(`SELECT pg_catalog.pg_advisory_xact_lock(${openLockKey("racing-admission")})`);
					await trim.query("UPDATE session_sessions SET revision = 'trimmed-in-flight' WHERE id = $1", [
						"racing-admission",
					]);
					const checking = info.readAdmission!("racing-admission", marker.token);
					assert.equal(
						await settlesWithin(checking, STILL_WAITING_MS),
						false,
						"the check waits for the trim batch",
					);
					await trim.query("COMMIT");
					committed = true;
					const checked = await checking;
					assert.notEqual(checked.revision, before);
					assert.equal(
						checked.revision,
						"trimmed-in-flight",
						"the check reads the revision the trim batch committed",
					);
					assert.ok(checked.markAgeMs !== undefined && checked.markAgeMs >= 0);
				} finally {
					if (!committed) await trim.query("ROLLBACK").catch(() => {});
					await trim.end();
					await store.close();
				}
			});
		});
	}

	test("database trigger fences compatible older clients writing session_open directly without an explicit lock", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "legacy-open");
			const before = (await store.load("legacy-open")).entries;

			// Case 1: older client starts an uncommitted raw INSERT into session_open (no advisory lock in its SQL).
			// The BEFORE INSERT OR UPDATE trigger acquires the shared open lock, so trim waits, sees the committed row,
			// and skips the session.
			const older = rawClient(scope);
			await older.connect();
			let olderCommitted = false;
			const commitOlder = async () => {
				if (olderCommitted) return;
				olderCommitted = true;
				await older.query("COMMIT");
			};
			try {
				const marker = sessionOpenProcessMarker();
				await older.query("BEGIN");
				await older.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				await older.query(
					`INSERT INTO session_open (session_id, token, pid, host, heartbeat_at, schema_version, build)
					 VALUES ($1, $2, $3, $4, (floor(extract(epoch from clock_timestamp()) * 1000))::bigint, 3, $5)
					 ON CONFLICT(session_id, token) DO UPDATE SET heartbeat_at = excluded.heartbeat_at`,
					["legacy-open", marker.token, marker.pid, marker.host, marker.build ?? null],
				);

				const trimDb = await scope.open();
				const trim = toolOutputTrimStep(90).run({ database: trimDb, prefix: "" });
				assert.equal(
					await settlesWithin(trim, STILL_WAITING_MS),
					false,
					"trim waits for an older client whose trigger-acquired shared open lock is still uncommitted",
				);
				await commitOlder();
				const result = await trim;
				assert.equal(result.count, 0);
				assert.equal(result.inUse, 1);
				assert.deepEqual((await store.load("legacy-open")).entries, before);
			} finally {
				await commitOlder().catch(() => {});
				await older.end();
			}

			// Case 2: while trim holds the exclusive open lock on `legacy-open`, an older client's raw INSERT waits.
			await store.openMarkers.remove("legacy-open", sessionOpenProcessMarker().token);
			const holder = rawClient(scope);
			const olderWriter = rawClient(scope);
			await holder.connect();
			await olderWriter.connect();
			let released = false;
			const release = async () => {
				if (released) return;
				released = true;
				await holder.query("COMMIT");
			};
			try {
				await holder.query("BEGIN");
				await holder.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(${openLockKey("legacy-open")})`);

				await olderWriter.query(`SET search_path TO "${STORE_SCHEMA}"`);
				const marker = sessionOpenProcessMarker();
				const rawInsert = olderWriter.query(
					`INSERT INTO session_open (session_id, token, pid, host, heartbeat_at, schema_version, build)
					 VALUES ($1, $2, $3, $4, (floor(extract(epoch from clock_timestamp()) * 1000))::bigint, 3, $5)
					 ON CONFLICT(session_id, token) DO UPDATE SET heartbeat_at = excluded.heartbeat_at`,
					["legacy-open", marker.token, marker.pid, marker.host, marker.build ?? null],
				);
				assert.equal(
					await settlesWithin(rawInsert, STILL_WAITING_MS),
					false,
					"older client's direct INSERT into session_open waits on the exclusive open lock via the trigger",
				);
				await release();
				await rawInsert;
			} finally {
				await release().catch(() => {});
				await olderWriter.end();
				await holder.end();
				await store.close();
			}
		});
	});

	test("fails closed when the open-marker trim fence trigger is missing and the cleanup role cannot install it", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "unmigrated");
			const before = (await store.load("unmigrated")).entries;
			await store.close();

			// Simulate an older unmigrated store (no session_open_trim_fence trigger) and a restricted DML-only role.
			const role = `trim_dml_${scope.name.slice(-10)}`;
			const setup = rawClient(scope);
			await setup.connect();
			try {
				await setup.query(`DROP TRIGGER session_open_trim_fence ON "${STORE_SCHEMA}".session_open`);
				await setup.query(`CREATE ROLE ${role} LOGIN PASSWORD 'rolepass'`);
				await setup.query(`GRANT CONNECT ON DATABASE "${scope.name}" TO ${role}`);
				await setup.query(`GRANT USAGE ON SCHEMA "${STORE_SCHEMA}" TO ${role}`);
				await setup.query(
					`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "${STORE_SCHEMA}" TO ${role}`,
				);
			} finally {
				await setup.end();
			}

			const restrictedUrl = new URL(scope.url);
			restrictedUrl.username = role;
			const { openPostgresDatabase } = await import("../../packages/storage-postgres/postgres.js");
			const restrictedDb = await openPostgresDatabase({ url: restrictedUrl.href, password: "rolepass" });
			try {
				await assert.rejects(
					toolOutputTrimStep(90).run({ database: restrictedDb, prefix: "" }),
					/missing the open-session trim fence trigger.*atomic storage migrate/i,
				);
			} finally {
				await restrictedDb.close();
				const teardown = rawClient(scope);
				await teardown.connect();
				try {
					await teardown.query(`REASSIGN OWNED BY ${role} TO CURRENT_USER`).catch(() => {});
					await teardown.query(`DROP OWNED BY ${role}`).catch(() => {});
					await teardown.query(`DROP ROLE IF EXISTS ${role}`);
				} finally {
					await teardown.end();
				}
			}

			// Nothing was modified when the fence check refused the trim.
			const verify = await SqlSessionStore.open(await scope.open());
			assert.deepEqual((await verify.load("unmigrated")).entries, before);
			await verify.close();
		});
	});

	test("blocks ALTER TABLE DISABLE TRIGGER on session_open while an active trim batch holds its fence", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "fenced");
			await saveSession(store, "z-after");
			const beforeZAfter = (await store.load("z-after")).entries;

			const gateKey = 78410402;
			const control = rawClient(scope);
			const maintenance = rawClient(scope);
			await control.connect();
			await maintenance.connect();
			let released = false;
			const release = async () => {
				if (released) return;
				released = true;
				await control.query("COMMIT");
			};
			try {
				await control.query(`SET search_path TO "${STORE_SCHEMA}"`);
				await control.query(`
					CREATE FUNCTION pause_disable_fence_trim() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN
						IF NEW.session_id = 'fenced' AND NEW.seq = 2 THEN
							PERFORM pg_catalog.pg_advisory_xact_lock_shared(${gateKey});
						END IF;
						RETURN NEW;
					END $$;
					CREATE TRIGGER pause_disable_fence_trim_tr BEFORE UPDATE ON session_entries
						FOR EACH ROW EXECUTE FUNCTION pause_disable_fence_trim();
				`);
				await control.query("BEGIN");
				await control.query(`SELECT pg_catalog.pg_advisory_xact_lock(${gateKey})`);

				const trimDb = await scope.open();
				const trim = toolOutputTrimStep(90).run({ database: trimDb, prefix: "" });
				trim.catch(() => {});
				await waitForAdvisoryGateWaiter(scope, gateKey);

				// Ordinary marker writes on unrelated sessions are not blocked by ROW EXCLUSIVE on session_open.
				assert.equal(
					await settlesWithin(
						store.openMarkers.put("unrelated-open", sessionOpenProcessMarker()),
						COMPLETES_IN_MS,
					),
					true,
					"ROW EXCLUSIVE on session_open still permits ordinary marker writes for unrelated sessions",
				);

				// Disabling the trigger takes SHARE ROW EXCLUSIVE, which conflicts with trim's ROW EXCLUSIVE lock.
				const disabling = maintenance.query(
					`ALTER TABLE "${STORE_SCHEMA}".session_open DISABLE TRIGGER session_open_trim_fence`,
				);
				assert.equal(
					await settlesWithin(disabling, STILL_WAITING_MS),
					false,
					"ALTER TABLE DISABLE TRIGGER waits until the active trim batch commits",
				);

				await release();
				await disabling;
				// Once `fenced` committed and maintenance disabled the trigger, the next session (`z-after`) in the
				// same cleanup run fails closed on the disabled trigger and trims nothing of `z-after`.
				await assert.rejects(trim, /missing the open-session trim fence trigger/i);
				assert.match(
					textOf((await store.load("fenced")).entries.find((entry) => entry.id === "fenced-long")!),
					NOTE,
				);
				assert.deepEqual((await store.load("z-after")).entries, beforeZAfter);
			} finally {
				await release().catch(() => {});
				await maintenance.end();
				await control.end();
				await store.close();
			}
		});
	});

	test("re-establishes a reused open marker after failed renewals before admitting a new reader", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "reused");

			// Take an initial process-local hold and wait for its first publication to commit.
			const releaseFirst = holdSessionOpenMarker("reused", { store, agentDir });
			await vi.waitFor(async () => assert.ok((await store.openMarkers.list("reused")).length === 1), {
				timeout: 5_000,
				interval: 20,
			});

			// Simulate missed remote renewals / remote expiry removing the row from session_open while the process-local
			// hold still exists.
			const admin = rawClient(scope);
			await admin.connect();
			try {
				await admin.query(`DELETE FROM "${STORE_SCHEMA}".session_open WHERE session_id = 'reused'`);
			} finally {
				await admin.end();
			}
			assert.equal((await store.openMarkers.list("reused")).length, 0);

			// If marker renewal fails, reusing the hold for an awaited open must fail closed.
			const origPut = store.openMarkers.put.bind(store.openMarkers);
			store.openMarkers.put = async () => {
				throw new Error("renewal refused");
			};
			try {
				await assert.rejects(acquireSessionOpenMarker("reused", { store, agentDir }), /renewal refused/);
			} finally {
				store.openMarkers.put = origPut;
			}

			// While a trim holds the exclusive open lock on `reused`, a new awaited open reusing the hold must wait
			// for the lock and republish the marker before returning.
			const holder = rawClient(scope);
			await holder.connect();
			let released = false;
			const releaseHolder = async () => {
				if (released) return;
				released = true;
				await holder.query("COMMIT");
			};
			try {
				await holder.query("BEGIN");
				await holder.query(`SET LOCAL search_path TO "${STORE_SCHEMA}"`);
				await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(${openLockKey("reused")})`);

				const reopening = acquireSessionOpenMarker("reused", { store, agentDir });
				assert.equal(
					await settlesWithin(reopening, STILL_WAITING_MS),
					false,
					"reused marker admission waits for the exclusive open lock rather than trusting stale ready",
				);
				await releaseHolder();
				const releaseSecond = await reopening;
				try {
					assert.equal((await store.openMarkers.list("reused")).length, 1, "marker republished into session_open");
					const trimDb = await scope.open();
					const blocked = await toolOutputTrimStep(90).run({ database: trimDb, prefix: "" });
					assert.equal(blocked.count, 0);
					assert.equal(blocked.inUse, 1);
				} finally {
					await releaseSecond();
				}
			} finally {
				await releaseHolder().catch(() => {});
				await holder.end();
				await releaseFirst();
				await store.close();
			}
		});
	});

	test("refuses (exit 3) on PostgreSQL when sessions schema_version is below 3", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "old");
			const before = (await store.load("old")).entries;
			await store.close();

			const admin = rawClient(scope);
			await admin.connect();
			try {
				await admin.query(`UPDATE "${STORE_SCHEMA}".session_meta SET schema_version = 2`);
			} finally {
				await admin.end();
			}

			const named = namedStorage(scope);
			const refused = await cleanup(named, ["--trim-tool-output", "90", "--yes"]);
			assert.equal(refused.code, 3, refused.err);
			assert.match(refused.err, /schema version is 2.*requires 3 or newer.*0\.11\.0/i);

			const verify = await SqlSessionStore.open(await scope.open());
			assert.deepEqual((await verify.load("old")).entries, before);
			await verify.close();
		});
	});

	test("refuses (exit 3, naming sanitized session and build) while any live session_open row is older than 0.11.0 or an unfenced dev build", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "idle-target");
			await saveSession(store, "other-session");
			const before = (await store.load("idle-target")).entries;
			const named = namedStorage(scope);

			const admin = rawClient(scope);
			await admin.connect();
			const insertMarker = async (
				sessionId: string,
				token: string,
				build: string | null,
				schemaVersion: number | null,
				ageOffsetMs = 0,
				host = "remote-host",
			) => {
				await admin.query(
					`INSERT INTO "${STORE_SCHEMA}".session_open (session_id, token, pid, host, heartbeat_at, schema_version, build)
					 VALUES ($1, $2, 999999, $6, (floor(extract(epoch from clock_timestamp()) * 1000))::bigint - $3, $4, $5)
					 ON CONFLICT(session_id, token) DO UPDATE SET host = excluded.host, heartbeat_at = excluded.heartbeat_at, schema_version = excluded.schema_version, build = excluded.build`,
					[sessionId, token, ageOffsetMs, schemaVersion, build, host],
				);
			};
			try {
				for (const [build, schemaVer, expectedText] of [
					["0.10.31", 2, /other-session \(build 0\.10\.31/],
					["0.11.0-alpha.1", 3, /other-session \(build 0\.11\.0-alpha\.1/],
					["0.11.0-alpha.2", 3, /other-session \(build 0\.11\.0-alpha\.2/],
					["0.0.0", 3, /other-session \(build 0\.0\.0/],
					[null, 3, /other-session \(build earlier than 0\.11\.0/],
				] as const) {
					await admin.query(`DELETE FROM "${STORE_SCHEMA}".session_open`);
					await insertMarker("other-session", "old-tok", build, schemaVer, 0);
					const refused = await cleanup(named, ["--trim-tool-output", "90", "--yes"]);
					assert.equal(refused.code, 3, `build=${String(build)} err=${refused.err}`);
					assert.match(refused.err, expectedText);
					assert.match(refused.err, /Upgrade every machine that opens this store to 0\.11\.0/);
					assert.match(refused.err, /Nothing changed\.$/);
					assert.deepEqual((await store.load("idle-target")).entries, before);
				}

				// Database-supplied session ID, build, and host strings are sanitized (no terminal controls, Unicode line or
				// paragraph separators, or bidi overrides) and bounded on stderr.
				await admin.query(`DELETE FROM "${STORE_SCHEMA}".session_open`);
				await insertMarker(
					"evil\x1b[31m\u2028\u202e\nid",
					"ctrl-tok",
					`bad\x1b]0;title\x07\x1b[2J\u2029\u2066\u2069\r\n${"x".repeat(200)}`,
					3,
					0,
					"host\x07\u061c\u200f\nline2",
				);
				const sanitized = await cleanup(named, ["--trim-tool-output", "90", "--yes"]);
				assert.equal(sanitized.code, 3, sanitized.err);
				assert.doesNotMatch(
					sanitized.err,
					/[\x00-\x1f\x7f-\x9f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/,
					`raw controls/separators/bidi leaked: ${JSON.stringify(sanitized.err)}`,
				);
				assert.ok(sanitized.err.length < 500, `diagnostic was not bounded: ${sanitized.err.length}`);

				// A stale remote marker from an older build is ignored; a live 0.11.0 marker only marks its own session
				// in use and allows trimming idle sessions.
				await admin.query(`DELETE FROM "${STORE_SCHEMA}".session_open`);
				await insertMarker("stale-old", "stale-tok", "0.11.0-alpha.2", 3, 120_000);
				await insertMarker("other-session", "new-tok", "0.11.0", 3, 0);
				const ok = await cleanup(named, ["--trim-tool-output", "90", "--yes", "--json"]);
				assert.equal(ok.code, 0, ok.err);
				const report = JSON.parse(ok.out) as { trimmedToolOutput: Record<string, number> };
				assert.equal(report.trimmedToolOutput.sessions, 1);
				assert.equal(report.trimmedToolOutput.results, 2);
				assert.equal(report.trimmedToolOutput.sessionsInUse, 1);
			} finally {
				await admin.end();
				await store.close();
			}
		});
	});

	test("reports committed progress with exit 1 (never 'Nothing changed') when a live older build appears after an earlier session committed", async () => {
		await withPostgresDatabase(async (scope) => {
			const store = await SqlSessionStore.open(await scope.open());
			await saveSession(store, "a-first");
			await saveSession(store, "b-next");
			const beforeB = (await store.load("b-next")).entries;
			const named = namedStorage(scope);

			const gateKey = 78410503;
			const control = rawClient(scope);
			const lateOld = rawClient(scope);
			await control.connect();
			await lateOld.connect();
			let released = false;
			const release = async () => {
				if (released) return;
				released = true;
				await control.query("COMMIT");
			};
			try {
				await control.query(`SET search_path TO "${STORE_SCHEMA}"`);
				await control.query(`
					CREATE FUNCTION pause_first_session_trim() RETURNS trigger LANGUAGE plpgsql AS $$
					BEGIN
						IF NEW.session_id = 'a-first' AND NEW.seq = 2 THEN
							PERFORM pg_catalog.pg_advisory_xact_lock_shared(${gateKey});
						END IF;
						RETURN NEW;
					END $$;
					CREATE TRIGGER pause_first_session_trim_tr BEFORE UPDATE ON session_entries
						FOR EACH ROW EXECUTE FUNCTION pause_first_session_trim();
				`);
				await control.query("BEGIN");
				await control.query(`SELECT pg_catalog.pg_advisory_xact_lock(${gateKey})`);

				const running = cleanup(named, ["--trim-tool-output", "90", "--yes", "--json"]);
				await waitForAdvisoryGateWaiter(scope, gateKey);

				// While `a-first` is mid-update, an older build opens an unrelated session and commits.
				await lateOld.query(
					`INSERT INTO "${STORE_SCHEMA}".session_open (session_id, token, pid, host, heartbeat_at, schema_version, build)
					 VALUES ('z-unrelated', 'late-old-tok', 999999, 'remote-host', (floor(extract(epoch from clock_timestamp()) * 1000))::bigint, 3, '0.11.0-alpha.2')`,
				);

				await release();
				const stopped = await running;
				assert.equal(stopped.code, 1, `expected exit 1 on partial stop, got ${stopped.code}: ${stopped.err}`);
				assert.doesNotMatch(stopped.err, /Nothing changed/i);
				assert.match(
					stopped.err,
					/Stopped trimming tool output on PostgreSQL after trimming 2 tool results in 1 session/,
				);
				assert.match(stopped.err, /z-unrelated \(build 0\.11\.0-alpha\.2/);
				const report = JSON.parse(stopped.out) as {
					kind: string;
					reason: string;
					exitCode: number;
					trimmedToolOutput: Record<string, number>;
				};
				assert.equal(report.kind, "stopped");
				assert.equal(report.reason, "older-build");
				assert.equal(report.exitCode, 1);
				assert.equal(report.trimmedToolOutput.sessions, 1);
				assert.equal(report.trimmedToolOutput.results, 2);

				// `a-first` was trimmed and committed; `b-next` stayed untouched.
				assert.match(
					textOf((await store.load("a-first")).entries.find((entry) => entry.id === "a-first-long")!),
					NOTE,
				);
				assert.deepEqual((await store.load("b-next")).entries, beforeB);
			} finally {
				await release().catch(() => {});
				await lateOld.end();
				await control.end();
				await store.close();
			}
		});
	});
});
