import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { afterEach, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionRecordHeader,
} from "../../packages/coding-agent/src/core/storage/session/types.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const PROJECT = resolve("/projects/append-cost");
const BASE = Date.parse("2026-12-01T00:00:00.000Z");
/** Entries of the long session: about what 80,000 acknowledged task completions leave. */
const LONG_ENTRIES = 160_000;
/** Timed appends to each session, alternating between them so both see the same machine load. */
const ROUNDS = 41;
/** Building the long session writes 160,000 rows; the timed appends are milliseconds each. */
const TEST_TIMEOUT_MS = 120_000;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A chain of `count` small custom entries, the first after `after`. */
function chain(prefix: string, count: number, after: string | null = null, from = 0): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "custom",
		customType: "task-completion-ack",
		data: { completionId: `${prefix}-${from + index}` },
		id: `${prefix}${from + index + 1}`,
		parentId: index === 0 ? after : `${prefix}${from + index}`,
		timestamp: new Date(BASE + from + index).toISOString(),
	})) as SessionEntry[];
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

test(
	"an append to a session of 160,000 entries costs about what an append to a new session costs (#7133)",
	async () => {
		const directory = makeTempDirectory("atomic-append-cost-");
		cleanups.push(() => removeTempDirectory(directory));
		const database = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
		cleanups.push(() => database.close());
		const store = await SqlSessionStore.open(database);
		cleanups.push(() => store.close());
		const header = (id: string): SessionRecordHeader => ({
			id,
			version: SESSION_FORMAT_VERSION,
			createdAt: new Date(BASE).toISOString(),
			cwd: PROJECT,
		});
		await store.create(header("long"), chain("l", LONG_ENTRIES));
		await store.create(header("short"), chain("s", 1));
		const sessions = {
			long: { seq: LONG_ENTRIES, leaf: `l${LONG_ENTRIES}`, next: LONG_ENTRIES, took: [] as number[] },
			short: { seq: 1, leaf: "s1", next: 1, took: [] as number[] },
		};
		for (let round = 0; round < ROUNDS; round++) {
			for (const [id, session] of Object.entries(sessions)) {
				const [entry] = chain(id[0]!, 1, session.leaf, session.next);
				const started = performance.now();
				const written = await store.append(id, [entry!], { expectSeq: session.seq });
				session.took.push(performance.now() - started);
				session.seq = written.lastSeq;
				session.leaf = entry!.id;
				session.next++;
			}
		}
		const long = median(sessions.long.took);
		const short = median(sessions.short.took);
		console.log(`append median: ${long.toFixed(2)} ms long, ${short.toFixed(2)} ms new`);
		// The parent of an appended entry is found from an index of the session's entries, not by reading them all: on a
		// session this long that read made each append more than twice as slow as one to a new session.
		assert.ok(
			long < short * 1.5,
			`an append took ${long.toFixed(2)} ms on the long session and ${short.toFixed(2)} ms on a new one`,
		);
	},
	TEST_TIMEOUT_MS,
);

test.each([
	{ index: "ready", watermark: 0, backfilledThrough: 0 },
	{ index: "still being built", watermark: 100, backfilledThrough: 42 },
])(
	"an append looks up its parent and a repeated entry ID while the session's index is $index (#7133)",
	async ({ watermark, backfilledThrough }) => {
		const directory = makeTempDirectory("atomic-append-repeat-");
		cleanups.push(() => removeTempDirectory(directory));
		const database = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
		cleanups.push(() => database.close());
		const store = await SqlSessionStore.open(database);
		cleanups.push(() => store.close());
		await store.create(
			{ id: "s", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			chain("s", 50),
		);
		// The lookup reads the index once it has caught up, and the session's own entries before. Either way a repeated ID
		// is replaced, as it is when the lookup finds nothing and the append reads the whole session instead.
		await database.run(
			"UPDATE snapshot_index_sources SET watermark = ?, backfilled_through = ? WHERE source = 'session-entries'",
			watermark,
			backfilledThrough,
		);
		const [next] = chain("s", 1, "s50", 50);
		const written = await store.append("s", [{ ...next!, id: "s10" }], { expectSeq: 50 });
		assert.equal(written.lastSeq, 51);
		assert.ok(written.repaired !== undefined && written.repaired.length > 0, "the write reports the repair");
		const ids = (await store.load("s")).entries.map((entry) => entry.id);
		assert.equal(ids.length, 51);
		assert.equal(new Set(ids).size, ids.length, "no entry ID is stored twice");
	},
);
