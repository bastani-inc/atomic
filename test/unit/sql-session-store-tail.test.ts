import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.ts";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
	SqliteValue,
} from "../../packages/coding-agent/src/core/storage/database.js";
import {
	openNodeSqliteDatabase,
	wrapNodeSqliteDatabase,
} from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	sessionTailOf as rawSessionTailOf,
	sessionCompactionOf,
	sessionResumeOf,
} from "../../packages/coding-agent/src/core/storage/session/session-resume.js";
import {
	SESSION_ENTRY_CHUNK_BYTES,
	SESSION_RESUME_REBUILD,
	SqlSessionStore,
} from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { seedLegacyResumeSession } from "../helpers/legacy-resume-session.js";
import { refuseChunkProjection } from "../helpers/resume-projection-limit.js";
import { makeTempDirectory } from "../helpers/runtime.js";

function sessionTailOf(...args: Parameters<typeof rawSessionTailOf>) {
	const { epoch: _epoch, seqs: _seqs, lastEntryId: _last, ...tail } = rawSessionTailOf(...args);
	return tail;
}
function tailContent<T extends { epoch?: string; seqs?: readonly number[]; lastEntryId?: string | null }>(tail: T) {
	const { epoch: _epoch, seqs: _seqs, lastEntryId: _last, ...content } = tail;
	return content;
}
const createdAt = "2026-11-16T00:00:00.000Z";
const header = { id: "session", version: 4 as const, createdAt, cwd: "/project" };
const pageEntries = SESSION_RESUME_REBUILD.pageEntries;

function entry(index: number, extra: Partial<SessionEntry> = {}): SessionEntry {
	return {
		type: "message",
		id: `e${index}`,
		parentId: index === 1 ? null : `e${index - 1}`,
		timestamp: new Date(Date.parse(createdAt) + index).toISOString(),
		message: { role: "user", content: `entry ${index}`, timestamp: index },
		...extra,
	} as SessionEntry;
}

function compactedEntries(history: number, after = 0): SessionEntry[] {
	const entries: SessionEntry[] = [];
	for (let index = after + 1; index <= history; index++) {
		entries.push(
			index === 3
				? ({
						type: "custom",
						customType: "workspace_binding",
						data: { kind: "bound-workspace", worktree: "/p" },
						id: `e${index}`,
						parentId: `e${index - 1}`,
						timestamp: new Date(Date.parse(createdAt) + index).toISOString(),
					} as SessionEntry)
				: entry(index),
		);
	}
	const boundary = history + 1;
	entries.push({
		type: "compaction",
		id: `e${boundary}`,
		parentId: `e${history}`,
		timestamp: new Date(Date.parse(createdAt) + boundary).toISOString(),
		summary: "compacted",
		firstKeptEntryId: `e${history - 1}`,
		tokensBefore: 10,
		details: { strategy: "verbatim-lines" },
	} as SessionEntry);
	entries.push(entry(boundary + 1, { parentId: `e${boundary}` }));
	return entries;
}

function countingRows(database: SqliteDatabase): { database: SqliteDatabase; rows: () => number } {
	let rows = 0;
	const counted = <T extends SqliteRow>(result: T[]): T[] => {
		rows += result.filter((row) => "entry_json" in row).length;
		return result;
	};
	const wrap = (executor: SqliteExecutor): SqliteExecutor => ({
		exec: (sql) => executor.exec(sql),
		run: (sql, ...params) => executor.run(sql, ...params),
		get: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) => {
			const row = await executor.get<T>(sql, ...params);
			if (row !== undefined) counted([row]);
			return row;
		},
		all: async <T extends SqliteRow>(sql: string, ...params: readonly SqliteValue[]) =>
			counted(await executor.all<T>(sql, ...params)),
	});
	const wrapped: SqliteDatabase = {
		readOnly: database.readOnly,
		...wrap(database),
		get descriptor() {
			return database.descriptor;
		},
		transaction: (callback, options) => database.transaction((tx) => callback(wrap(tx)), options),
		close: () => database.close(),
	};
	return { database: wrapped, rows: () => rows };
}

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 10 });
});

function databasePath(): string {
	const directory = makeTempDirectory("atomic-sql-tail-");
	directories.push(directory);
	return join(directory, "sessions.sqlite");
}

async function writeSession(path: string, entries: readonly SessionEntry[]): Promise<void> {
	const database = await openNodeSqliteDatabase(path);
	const store = await SqlSessionStore.open(database);
	try {
		await store.create(header, entries);
	} finally {
		await store.close();
		await database.close();
	}
}

async function onDatabase<T>(path: string, body: (database: SqliteDatabase) => Promise<T>): Promise<T> {
	const database = await openNodeSqliteDatabase(path);
	try {
		return await body(database);
	} finally {
		await database.close();
	}
}

/** The row as an earlier build left it: no resume index in its summary state or in its `resume_index` column. */
async function dropResumeIndex(database: SqliteDatabase): Promise<void> {
	const row = await database.get<SqliteRow & { summary_state: string }>(
		"SELECT summary_state FROM session_sessions WHERE id = ?",
		"session",
	);
	const {
		resume: _resume,
		resumeAt: _at,
		resumeBytes: _bytes,
		...state
	} = JSON.parse(row!.summary_state) as Record<string, unknown>;
	await database.run(
		"UPDATE session_sessions SET summary_state = ?, resume_index = NULL WHERE id = ?",
		JSON.stringify(state),
		"session",
	);
}

async function hasResumeIndex(database: SqliteDatabase): Promise<boolean> {
	const row = await database.get<SqliteRow & { summary_state: string; resume_index: string | null }>(
		"SELECT summary_state, resume_index FROM session_sessions WHERE id = ?",
		"session",
	);
	return "resume" in (JSON.parse(row!.summary_state) as Record<string, unknown>) || row!.resume_index !== null;
}

/**
 * How much more CPU time than the controls the rebuild may take. CPU time leaves out time spent waiting for other
 * processes, but a busy host still charges more of it for the same work (shared cores and caches, lower clock speeds).
 * The rebuild and the controls cost the same on an idle host, yet a loaded CI runner charged one rebuild twice what
 * the controls around it took. Three times leaves room for that, and still fails a rebuild that parses each payload
 * again for every projected field (five times) or joins its chunks again for every field (over twenty).
 */
const LOADED_HOST_CPU_FACTOR = 3;
/**
 * glibc's allocator for the measuring process, with a fixed threshold above which a block is mapped on its own and
 * returned when freed. By default the threshold moves with what the process freed before, so the same work can show
 * peaks some megabytes apart depending on what ran earlier, more than the bound's slack. Other C libraries ignore it.
 */
const FIXED_MMAP_THRESHOLD = [process.env.GLIBC_TUNABLES, "glibc.malloc.mmap_threshold=65536"]
	.filter((tunable) => tunable !== undefined && tunable !== "")
	.join(":");
/**
 * Odd total brackets collected when the first single-sample CPU check hits a transient host-load spike.
 * Requiring a majority (at least 3 of 5) matches the exact median without division, tolerating up to two
 * spiked brackets while still rejecting persistent regressions at the same 3x factor.
 */
const CPU_CONFIRMATION_BRACKETS = 5;
const CPU_CONFIRMATION_MIN_PASSES = Math.floor(CPU_CONFIRMATION_BRACKETS / 2) + 1;

describe("SqlSessionStore tail reads (#5249)", () => {
	it("reads a compacted session's tail without the history rows before it (#5249)", async () => {
		for (const history of [40, 400]) {
			const path = databasePath();
			await writeSession(path, compactedEntries(history));
			const { database, rows } = countingRows(await openNodeSqliteDatabase(path));
			const store = await SqlSessionStore.open(database);
			try {
				const point = await store.findLatestCompaction("session");
				assert.equal(point?.retainedStartSeq, history - 1);
				const tail = await store.readTail("session", point!.retainedStartSeq);
				assert.deepEqual(
					tail.state.map(({ seq }) => seq),
					[3],
				);
				assert.equal(tail.entries.length, 4);
				assert.equal(rows(), 1 + 1 + 4, `history ${history}`);
			} finally {
				await store.close();
				await database.close();
			}
		}
	});

	it("a delayed historical branch reads its saved window, not every prior conversation payload (#5554)", async () => {
		const path = databasePath();
		const entries = compactedEntries(600);
		const point = entries.at(-1)!.id;
		entries.push(entry(603, { parentId: "e3" }), entry(604, { type: "thinking_level_change", thinkingLevel: "low" }));
		await writeSession(path, entries);
		const { database, rows } = countingRows(await openNodeSqliteDatabase(path));
		const store = await SqlSessionStore.open(database);
		try {
			const { epoch: _referenceEpoch, ...expected } = sessionResumeOf(header, entries, point);
			const { epoch: _actualEpoch, ...actual } = await store.readResume(header.id, point);
			assert.deepEqual(actual, expected);
			assert.ok(rows() <= expected.branch.length + expected.state.length, `decoded ${rows()} history bodies`);
			assert.equal((await store.readResume(header.id)).leafId, entries.at(-1)!.id);
		} finally {
			await store.close();
			await database.close();
		}
	});

	it("indexes a session an earlier build wrote on its first resume, then reads only its tail (#5249)", async () => {
		const path = databasePath();
		const entries = compactedEntries(40);
		await writeSession(path, entries);
		await onDatabase(path, dropResumeIndex);
		assert.equal(await onDatabase(path, hasResumeIndex), false);

		const writable = await openNodeSqliteDatabase(path);
		const store = await SqlSessionStore.open(writable);
		try {
			assert.deepEqual(await store.findLatestCompaction("session"), sessionCompactionOf(entries));
			assert.deepEqual(tailContent(await store.readTail("session", 39)), sessionTailOf(header, entries, 39));
		} finally {
			await store.close();
			await writable.close();
		}
		assert.equal(await onDatabase(path, hasResumeIndex), true);

		const { database, rows } = countingRows(await openNodeSqliteDatabase(path));
		const indexed = await SqlSessionStore.open(database);
		try {
			assert.deepEqual(tailContent(await indexed.readTail("session", 39)), sessionTailOf(header, entries, 39));
			assert.equal(rows(), 1 + 4);
		} finally {
			await indexed.close();
			await database.close();
		}
	});

	it("reopening a session does not evict an older client's resume index (#5554)", async () => {
		const path = databasePath();
		const entries = compactedEntries(4);
		await writeSession(path, entries);
		await onDatabase(path, async (db) => {
			const state = JSON.parse(
				(await db.get<{ summary_state: string }>(
					"SELECT summary_state FROM session_sessions WHERE id=?",
					header.id,
				))!.summary_state,
			);
			const older = { ...state.resume, version: 5, admissions: [] };
			await db.run(
				"UPDATE session_sessions SET summary_state=? WHERE id=?",
				JSON.stringify({ ...state, resume: older }),
				header.id,
			);
			const openAndRead = async () => {
				const store = await SqlSessionStore.open(db);
				try {
					await store.readResume(header.id);
				} finally {
					await store.close();
				}
				return JSON.parse(
					(await db.get<{ summary_state: string }>(
						"SELECT summary_state FROM session_sessions WHERE id=?",
						header.id,
					))!.summary_state,
				);
			};
			const first = await openAndRead();
			assert.deepEqual(first.resume, older, "a released reader still recognizes the original index");
			assert.deepEqual(await openAndRead(), first);
		});
	});

	it("rebuilds tool counts with SQLite's original JSON functions (#5590)", async () => {
		const path = databasePath();
		const entries = compactedEntries(5);
		// The first assistant records a model transition and the last is retained. The middle call is omitted.
		for (const n of [1, 2, 5]) {
			entries[n - 1] = entry(n, {
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: `c${n}`, name: "edit", arguments: {} }],
					timestamp: n,
					api: "openai-completions",
					provider: "p",
					model: "m",
					stopReason: "toolUse",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			});
		}
		await writeSession(path, entries);
		await onDatabase(path, dropResumeIndex);
		const connection = new DatabaseSync(path);
		// Run unmodified on pre-3.45 SQLite. On newer engines make the optional function fail at prepare,
		// as it does when Bun loads an older system SQLite on macOS.
		if (connection.prepare("SELECT 1 FROM pragma_function_list WHERE name='jsonb_extract'").get()) {
			const prepare = connection.prepare.bind(connection);
			connection.prepare = (sql) => prepare(sql.replace(/\bjsonb_extract\b/gi, "missing_jsonb_extract"));
		}
		const db = wrapNodeSqliteDatabase(connection);
		try {
			const store = await SqlSessionStore.open(db);
			try {
				const resume = await store.readResume(header.id);
				const residentCalls = [...resume.branch, ...resume.state].reduce(
					(count, { entry }) =>
						count +
						(entry.type === "message" && entry.message.role === "assistant"
							? entry.message.content.filter((block) => block.type === "toolCall").length
							: 0),
					0,
				);
				assert.equal(
					resume.omitted.toolCalls + residentCalls,
					3,
					"all three calls survive regardless of which assistant supplied current model state",
				);
			} finally {
				await store.close();
			}
		} finally {
			await db.close();
			connection.close();
		}
	});

	it("remembers the index of a session it cannot save it for, while the session is unchanged (#5249)", async () => {
		const path = databasePath();
		const entries = compactedEntries(40);
		await writeSession(path, entries);
		await onDatabase(path, dropResumeIndex);

		const { database, rows } = countingRows(await openNodeSqliteDatabase(path, { readOnly: true }));
		const store = await SqlSessionStore.open(database);
		try {
			assert.deepEqual(await store.findLatestCompaction("session"), sessionCompactionOf(entries));
			const whole = rows();
			assert.ok(whole < entries.length);
			assert.deepEqual(tailContent(await store.readTail("session", 39)), sessionTailOf(header, entries, 39));
			assert.equal(rows() - whole, 1 + 4);
		} finally {
			await store.close();
			await database.close();
		}
		assert.equal(await onDatabase(path, hasResumeIndex), false);
	});

	it("projects legacy chunked transcript metadata without returning its omitted payload (#5249)", async () => {
		const path = databasePath();
		const entries = compactedEntries(40);
		const first = entries[0]!;
		assert.equal(first.type, "message");
		if (first.type === "message" && first.message.role === "user")
			first.message.content = "🙂long omitted body".repeat(100_000);
		await writeSession(path, entries);
		await onDatabase(path, dropResumeIndex);
		const { database, rows } = countingRows(await openNodeSqliteDatabase(path));
		const store = await SqlSessionStore.open(database);
		try {
			const resumed = await store.readResume("session");
			assert.equal(resumed.branch.length, 4);
			assert.ok(rows() < entries.length);
			assert.equal(
				resumed.state.some((held) => held.entry.id === "e1"),
				false,
			);
			assert.equal(resumed.omitted.userMessages, 37);
		} finally {
			await store.close();
			await database.close();
		}
	});

	it("reads inline pages while an unrelated SQLite blob chunk is write-locked (#5590)", async () => {
		const uri = `${pathToFileURL(databasePath()).href}?cache=shared`;
		await onDatabase(uri, async (db) => {
			const store = await SqlSessionStore.open(db);
			const writer = new DatabaseSync(uri);
			let held = false;
			try {
				await seedLegacyResumeSession(db, store, header, pageEntries + 1);
				await store.create({ ...header, id: "other" }, []);
				await store.putBlob("other", Buffer.from("other session's data"));
				writer.exec("BEGIN IMMEDIATE");
				held = true;
				writer.prepare("UPDATE session_blob_chunks SET data=data WHERE session_id=?").run("other");
				const all = db.all.bind(db);
				db.all = async <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
					try {
						return await all<T>(sql, ...args);
					} finally {
						if (held) {
							writer.exec("ROLLBACK");
							held = false;
						}
					}
				};
				assert.equal(await store.findLatestCompaction(header.id), undefined);
				assert.equal(await hasResumeIndex(db), true);
			} finally {
				if (held) writer.exec("ROLLBACK");
				writer.close();
				await store.close();
			}
		});
	});

	it("does not enumerate table layouts to open an indexed SQLite session (#5590)", async () => {
		const path = databasePath();
		await writeSession(path, compactedEntries(5));
		await onDatabase(path, async (db) => {
			const get = db.get.bind(db);
			const scanned: string[] = [];
			db.get = <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
				if (/pragma_table_list/i.test(sql)) scanned.push(sql);
				return get<T>(sql, ...args);
			};
			const store = await SqlSessionStore.open(db);
			try {
				assert.equal((await store.findLatestCompaction(header.id))?.entry.id, "e6");
				assert.deepEqual(scanned, []);
			} finally {
				await store.close();
			}
		});
	});

	it("rebuilds using a SQLite adapter that accepts only positional parameters (#5590)", async () => {
		await onDatabase(databasePath(), async (db) => {
			const store = await SqlSessionStore.open(db);
			const all = db.all.bind(db);
			db.all = <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
				if (/\?\d/.test(sql)) throw new TypeError("numbered parameters require named bindings");
				return all<T>(sql, ...args);
			};
			try {
				for (const id of [header.id, "wide".repeat(1024)]) {
					await store.create({ ...header, id }, compactedEntries(5));
					await db.run("UPDATE session_sessions SET summary_state = '{}' WHERE id = ?", id);
					assert.equal((await store.findLatestCompaction(id))?.entry.id, "e6");
				}
			} finally {
				await store.close();
			}
		});
	});

	it("yields between chunk pages and does not publish an index for an intervening replacement (#5590)", async () => {
		const path = databasePath();
		const entries = compactedEntries(5);
		const old = entries[0]!;
		assert.ok(old.type === "message" && old.message.role === "user");
		old.message.content = "x".repeat(3 * 1024 * 1024);
		await writeSession(path, entries);
		await onDatabase(path, dropResumeIndex);
		await onDatabase(path, async (db) => {
			const store = await SqlSessionStore.open(db);
			refuseChunkProjection(db, old.id);
			const get = db.get.bind(db);
			let replacement: Promise<void> | undefined;
			db.get = async <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
				const row = await get<T>(sql, ...args);
				if (row?.data instanceof Uint8Array && !replacement)
					replacement = new Promise((resolve) => setImmediate(resolve)).then(async () => {
						await store.replace(header.id, header, [entry(1, { id: "replacement" })], {
							expectSeq: entries.length,
						});
					});
				return row;
			};
			try {
				assert.equal((await store.readResume(header.id)).lastEntryId, "replacement");
			} finally {
				await replacement;
				await store.close();
			}
		});
	});

	it("rebuilds from the transcript after interruption inside a later chunked entry (#5590)", async () => {
		const path = databasePath();
		const interruptedAt = pageEntries;
		const suffix = compactedEntries(interruptedAt + 1, interruptedAt);
		const interrupted = suffix[0]!;
		assert.ok(interrupted.type === "message" && interrupted.message.role === "user");
		interrupted.message.content = "x".repeat(3 * 1024 * 1024);
		await onDatabase(path, async (db) => {
			const store = await SqlSessionStore.open(db);
			await seedLegacyResumeSession(db, store, header, interruptedAt);
			await store.append(header.id, suffix, { expectSeq: interruptedAt });
			await store.close();
		});
		await onDatabase(path, async (db) => {
			const store = await SqlSessionStore.open(db);
			refuseChunkProjection(db, interrupted.id);
			const summary = () => db.get("SELECT summary_state FROM session_sessions WHERE id = ?", header.id);
			const before = await summary();
			const get = db.get.bind(db);
			let chunks = 0;
			db.get = async <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
				const row = await get<T>(sql, ...args);
				if (row?.data instanceof Uint8Array && ++chunks === 2) throw new Error("interrupted chunk read");
				return row;
			};
			await assert.rejects(() => store.readResume(header.id), /interrupted chunk read/);
			// An older reader publishes by spreading this entire object into its final summary.
			assert.deepEqual(await summary(), before, "an interrupted rebuild must not enlarge the shared summary");
			assert.equal(await hasResumeIndex(db), false);
			await store.close();
		});
		await onDatabase(path, async (db) => {
			const store = await SqlSessionStore.open(db);
			const all = db.all.bind(db);
			let firstProjected: SqliteValue | undefined;
			db.all = async <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
				const rows = await all<T>(sql, ...args);
				firstProjected ??= rows.find((row) => "resume_type" in row)?.entry_id;
				return rows;
			};
			assert.equal((await store.readResume(header.id)).lastSeq, interruptedAt + suffix.length);
			assert.equal(firstProjected, "e1");
			assert.equal(await hasResumeIndex(db), true);
			await store.close();
		});
	});

	it.each(["text and tool calls", "retired errors"] as const)(
		"rebuilds %s within the cost of projecting their joined rows (#5590)",
		async (shape) => {
			const path = databasePath();
			const errors = shape === "retired errors";
			const chunkedEntries = errors ? 8 : 12;
			const targetBytes = (errors ? 8 : 3) * SESSION_ENTRY_CHUNK_BYTES;
			const fragment = errors ? "a" : 'line "a"\\b\n';
			const text = fragment.repeat(Math.floor(targetBytes / (JSON.stringify(fragment).length - 2)));
			const entries = Array.from({ length: chunkedEntries }, (_, i) =>
				entry(i + 1, {
					message: {
						role: "assistant",
						timestamp: i,
						provider: "p",
						model: "m",
						api: "openai-completions",
						stopReason: errors ? "error" : "stop",
						...(errors ? { errorMessage: text } : {}),
						content: errors
							? []
							: [
									{ type: "text", text },
									{ type: "toolCall", id: "t", name: "edit", arguments: {} },
								],
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
					},
				}),
			);
			if (errors) {
				const kept = entry(chunkedEntries + 1, { message: { role: "user", timestamp: 1, content: [] } });
				entries.push(kept, {
					type: "compaction",
					id: "boundary",
					parentId: kept.id,
					timestamp: createdAt,
					summary: "done",
					firstKeptEntryId: kept.id,
					tokensBefore: chunkedEntries,
				});
			}
			await writeSession(path, entries);
			type RebuildSample = { micros: number; peakBytes: number; readBytes: number; toolCalls: number };
			const measure = (mode: string) =>
				JSON.parse(
					execFileSync(
						process.execPath,
						[
							"--expose-gc",
							"--import",
							"jiti/register",
							"test/fixtures/session-resume-rebuild-cost.ts",
							path,
							mode,
						],
						{ encoding: "utf8", env: { ...process.env, GLIBC_TUNABLES: FIXED_MMAP_THRESHOLD } },
					),
				) as RebuildSample;
			const expectedToolCalls = errors ? 0 : chunkedEntries;
			const allocatorSlackBytes = 2 * SESSION_ENTRY_CHUNK_BYTES;
			const brackets: Array<{
				actual: RebuildSample;
				first: RebuildSample;
				second: RebuildSample;
				cpuPassed: boolean;
			}> = [];
			const runBracket = (first: RebuildSample) => {
				const actual = measure("stored");
				const second = measure("joined");
				assert.equal(first.toolCalls, expectedToolCalls);
				assert.equal(second.toolCalls, expectedToolCalls);
				assert.equal(actual.toolCalls, expectedToolCalls);
				const measured = JSON.stringify({ actual, first, second });
				// Like the joined projection, the rebuild keeps every payload in the database and reads back only metadata:
				// less than one stored chunk, while each entry here spans several. This does not depend on the host's load.
				assert.ok(actual.readBytes < SESSION_ENTRY_CHUNK_BYTES, measured);
				assert.ok(actual.peakBytes <= Math.max(first.peakBytes, second.peakBytes) + allocatorSlackBytes, measured);
				const cpuPassed = actual.micros <= Math.max(first.micros, second.micros) * LOADED_HOST_CPU_FACTOR;
				brackets.push({ actual, first, second, cpuPassed });
				return second;
			};
			// Bracket the run with two independent controls to measure allocator and timer noise on this machine rather
			// than setting a machine-specific RSS/time limit. If the first sample catches a transient host-load spike,
			// collect additional interleaved brackets and require the median bracket (at least 3 of 5) to stay within
			// LOADED_HOST_CPU_FACTOR while every sample still satisfies the deterministic bytes and memory bounds.
			let control = runBracket(measure("joined"));
			if (!brackets[0]!.cpuPassed) {
				while (brackets.length < CPU_CONFIRMATION_BRACKETS) {
					control = runBracket(control);
				}
				const passing = brackets.filter((bracket) => bracket.cpuPassed).length;
				assert.ok(passing >= CPU_CONFIRMATION_MIN_PASSES, JSON.stringify(brackets));
			}
		},
		120_000,
	);

	const canResetLinuxVmHwm = (() => {
		if (process.platform !== "linux") return false;
		try {
			writeFileSync("/proc/self/clear_refs", "5\n");
			return /^VmHWM:\s+\d+\s+kB$/m.test(readFileSync("/proc/self/status", "utf8"));
		} catch {
			return false;
		}
	})();

	it.runIf(canResetLinuxVmHwm)(
		"measures the rebuild fixture's own peak RSS on Linux even when the parent holds a large allocation (#5590)",
		async () => {
			const path = databasePath();
			const chunkedEntries = 12;
			const targetBytes = 3 * SESSION_ENTRY_CHUNK_BYTES;
			const fragment = 'line "a"\\b\n';
			const text = fragment.repeat(Math.floor(targetBytes / (JSON.stringify(fragment).length - 2)));
			const entries = Array.from({ length: chunkedEntries }, (_, i) =>
				entry(i + 1, {
					message: {
						role: "assistant",
						timestamp: i,
						provider: "p",
						model: "m",
						api: "openai-completions",
						stopReason: "stop",
						content: [
							{ type: "text", text },
							{ type: "toolCall", id: "t", name: "edit", arguments: {} },
						],
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						},
					},
				}),
			);
			await writeSession(path, entries);
			// A large live parent allocation inflates a vfork/execve child's getrusage().ru_maxrss on Linux; the
			// measurement fixture must still report the child process's own peak resident memory growth.
			const parentHolder = Buffer.alloc(256 * 1024 * 1024, 1);
			type RebuildSample = {
				micros: number;
				peakBytes: number;
				peakSource: "vmhwm" | "maxrss";
				readBytes: number;
				toolCalls: number;
			};
			const measure = (mode: string) =>
				JSON.parse(
					execFileSync(
						process.execPath,
						[
							"--expose-gc",
							"--import",
							"jiti/register",
							"test/fixtures/session-resume-rebuild-cost.ts",
							path,
							mode,
						],
						{ encoding: "utf8", env: { ...process.env, GLIBC_TUNABLES: FIXED_MMAP_THRESHOLD } },
					),
				) as RebuildSample;
			const joined = measure("joined");
			const stored = measure("stored");
			assert.equal(parentHolder[0], 1);
			assert.equal(joined.peakSource, "vmhwm", JSON.stringify({ joined, stored }));
			assert.equal(stored.peakSource, "vmhwm", JSON.stringify({ joined, stored }));
			const minExpectedPeakBytes = 16 * SESSION_ENTRY_CHUNK_BYTES;
			assert.ok(joined.peakBytes >= minExpectedPeakBytes, JSON.stringify({ joined, stored }));
			assert.ok(stored.peakBytes >= minExpectedPeakBytes, JSON.stringify({ joined, stored }));
		},
		120_000,
	);

	it("interrupting a slower reader keeps a peer's published index (#5590)", async () => {
		const path = databasePath();
		await onDatabase(path, async (db) => {
			const store = await SqlSessionStore.open(db);
			await seedLegacyResumeSession(db, store, header, pageEntries + 1);
			const all = db.all.bind(db);
			db.all = async <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
				const rows = await all<T>(sql, ...args);
				if (rows.some((row) => row.entry_id === `e${pageEntries}`)) {
					await onDatabase(path, async (other) => {
						const peer = await SqlSessionStore.open(other);
						try {
							await peer.findLatestCompaction(header.id);
						} finally {
							await peer.close();
						}
					});
				}
				if (rows.some((row) => row.entry_id === `e${pageEntries + 1}`))
					throw new Error("reader stopped on the next page");
				return rows;
			};
			try {
				await assert.rejects(() => store.findLatestCompaction(header.id), /reader stopped on the next page/);
				assert.ok(await hasResumeIndex(db), "the completed index must still be published");
			} finally {
				await store.close();
			}
		});
	});

	it("preserves overflowing usage totals across an interrupted page fold (#5590)", async () => {
		const path = databasePath();
		const prefix = pageEntries - 2;
		const next = pageEntries + 1;
		const suffix = compactedEntries(next, prefix);
		for (const seq of [next - 2, next - 1, next]) {
			const input = seq === next ? 1 : Number.MAX_VALUE;
			suffix[seq - prefix - 1] = entry(seq, {
				type: "usage",
				kind: "auxiliary",
				provider: "p",
				model: "m",
				usage: {
					input,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: input,
					cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			});
		}
		await onDatabase(path, async (db) => {
			const store = await SqlSessionStore.open(db);
			await seedLegacyResumeSession(db, store, header, prefix);
			await store.append(header.id, suffix, { expectSeq: prefix });
			const all = db.all.bind(db);
			db.all = async <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
				const rows = await all<T>(sql, ...args);
				if (rows.some((row) => row.entry_id === `e${next}`)) throw new Error("lost page reader");
				return rows;
			};
			await assert.rejects(() => store.readResume(header.id), /lost page reader/);
			await store.close();
		});
		await onDatabase(path, async (db) => {
			const store = await SqlSessionStore.open(db);
			await store.readResume(header.id);
			const row = await db.get<{ summary_state: string; resume_index: string | null }>(
				"SELECT summary_state, resume_index FROM session_sessions WHERE id = ?",
				header.id,
			);
			const index =
				row!.resume_index === null ? JSON.parse(row!.summary_state).resume : JSON.parse(row!.resume_index);
			// An uninterrupted fold overflows to Infinity, which the published JSON index represents as null.
			assert.equal(index.totals.auxiliary.input, null);
			await store.close();
		});
	});

	it("rebuilds the index after an earlier build appends without it (#5249)", async () => {
		const path = databasePath();
		const entries = compactedEntries(40);
		const database = await openNodeSqliteDatabase(path);
		const store = await SqlSessionStore.open(database);
		try {
			await store.create(header, entries.slice(0, 30));
			await dropResumeIndex(database);
			await store.append("session", entries.slice(30), { expectSeq: 30 });
			assert.equal(await hasResumeIndex(database), false);
			assert.deepEqual(tailContent(await store.readTail("session", 39)), sessionTailOf(header, entries, 39));
			assert.equal(await hasResumeIndex(database), true);
			const later = entry(entries.length + 1, { parentId: entries.at(-1)!.id });
			await store.append("session", [later], { expectSeq: entries.length });
			assert.deepEqual(
				tailContent(await store.readTail("session", 39)),
				sessionTailOf(header, [...entries, later], 39),
			);
		} finally {
			await store.close();
			await database.close();
		}
	});

	it("falls back to revision verification when conditional UPDATE RETURNING fails on a read-only connection (#6710)", async () => {
		const path = databasePath();
		const entries = compactedEntries(20);
		await writeSession(path, entries);
		await onDatabase(path, dropResumeIndex);
		await onDatabase(path, async (db) => {
			// Simulate a read-only connection whose readOnly flag is unset: UPDATE fails, SELECT succeeds.
			const get = db.get.bind(db);
			let refusedUpdates = 0;
			db.get = async <T extends SqliteRow>(sql: string, ...args: SqliteValue[]) => {
				if (/^\s*UPDATE\b/i.test(sql) && sql.includes("RETURNING")) {
					refusedUpdates++;
					throw new Error("attempt to write a readonly database");
				}
				return get<T>(sql, ...args);
			};
			const store = await SqlSessionStore.open(db);
			try {
				const cut = await store.readChildCatalogCut(header.id);
				assert.equal(cut.lastSeq, entries.length);
				assert.equal(refusedUpdates, 1, "conditional UPDATE RETURNING was attempted once and fell back cleanly");
				// Cached in memory under current revision, so the next read reuses it without re-attempting UPDATE.
				const tail = await store.readTail(header.id, entries.length - 2);
				assert.deepEqual(tailContent(tail), sessionTailOf(header, entries, entries.length - 2));
				assert.equal(refusedUpdates, 1);
				assert.equal(await hasResumeIndex(db), false);
			} finally {
				await store.close();
			}
		});
	});
});
