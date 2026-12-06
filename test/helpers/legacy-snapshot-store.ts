import type { SqliteDatabase, SqliteExecutor } from "../../packages/coding-agent/src/core/storage/database.js";

/** The session tables of a 0.11 SQLite store and the snapshot tables a 0.10.31 build left beside them. */
export const LEGACY_SNAPSHOT_SQLITE_SCHEMA = `
	CREATE TABLE session_sessions (
		id TEXT PRIMARY KEY,
		cwd TEXT NOT NULL,
		created_at TEXT NOT NULL,
		header_json TEXT NOT NULL CHECK(json_valid(header_json)),
		internal INTEGER NOT NULL,
		last_seq INTEGER NOT NULL,
		modified_at TEXT NOT NULL,
		message_count INTEGER NOT NULL,
		first_message TEXT NOT NULL CHECK(json_valid(first_message)),
		name TEXT,
		has_name INTEGER NOT NULL,
		summary TEXT,
		summarized_through_id TEXT,
		summary_state TEXT NOT NULL CHECK(json_valid(summary_state)),
		revision TEXT NOT NULL DEFAULT ''
	) STRICT;
	CREATE TABLE session_entries (
		session_id TEXT NOT NULL,
		seq INTEGER NOT NULL,
		entry_id TEXT NOT NULL,
		entry_json TEXT NOT NULL CHECK(json_valid(entry_json)),
		chunks INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (session_id, seq)
	) STRICT;
	CREATE TABLE session_entry_chunks (
		session_id TEXT NOT NULL,
		seq INTEGER NOT NULL,
		idx INTEGER NOT NULL,
		data BLOB NOT NULL,
		PRIMARY KEY (session_id, seq, idx)
	) STRICT;
	CREATE TABLE session_capture_headings (
		session_id TEXT NOT NULL,
		seq INTEGER NOT NULL,
		chunks INTEGER NOT NULL,
		heading TEXT,
		PRIMARY KEY (session_id, seq)
	) STRICT;
	CREATE TABLE session_fork_segments (
		session_id TEXT NOT NULL,
		idx INTEGER NOT NULL,
		source_id TEXT NOT NULL,
		from_seq INTEGER NOT NULL,
		to_seq INTEGER NOT NULL,
		base_seq INTEGER NOT NULL,
		PRIMARY KEY (session_id, idx)
	) STRICT;
	CREATE TABLE session_fork_lineage (
		session_id TEXT NOT NULL PRIMARY KEY,
		parent_id TEXT,
		cut_seq INTEGER,
		generation TEXT NOT NULL
	) STRICT;
	CREATE TABLE snapshot_session_records (session_id TEXT NOT NULL, seq INTEGER NOT NULL, snapshot_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (session_id, seq, hash)) STRICT;
	CREATE TABLE snapshot_session_refs (session_id TEXT NOT NULL, seq INTEGER NOT NULL, root TEXT NOT NULL, snapshot_id TEXT NOT NULL, prev_seq INTEGER, PRIMARY KEY (session_id, seq)) STRICT;
	CREATE TABLE snapshot_session_links (session_id TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, anchor_seq INTEGER, PRIMARY KEY (session_id, seq)) STRICT;
	CREATE TABLE snapshot_blobs (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL) STRICT;
	CREATE TABLE snapshot_blob_chunks (hash TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (hash, idx)) STRICT;
	CREATE TABLE snapshot_run_refs (run_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (run_id, hash)) STRICT;
	CREATE TABLE snapshot_run_state (run_id TEXT PRIMARY KEY, retained INTEGER NOT NULL, seq INTEGER NOT NULL) STRICT;
	CREATE TABLE snapshot_carried_refs (owner TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (owner, hash)) STRICT;
	CREATE TABLE snapshot_collection (id INTEGER PRIMARY KEY CHECK (id = 1), claimed_at INTEGER, holder TEXT, finished_at INTEGER) STRICT;
	CREATE TABLE snapshot_index_sources (source TEXT PRIMARY KEY, watermark INTEGER NOT NULL, backfilled_through INTEGER NOT NULL) STRICT;
	INSERT INTO snapshot_collection (id) VALUES (1);
	INSERT INTO snapshot_index_sources VALUES ('session-entries', 10, 10);
`;

export function blobHash(n: number): string {
	return n.toString(16).padStart(64, "0");
}

export async function insertLegacySession(
	db: SqliteExecutor,
	id: string,
	modifiedAt: string,
	options: { readonly lastSeq?: number } = {},
): Promise<void> {
	const lastSeq = options.lastSeq ?? 0;
	const header = JSON.stringify({ version: 4, id, createdAt: modifiedAt, cwd: "/repo" });
	const summaryState = JSON.stringify({ version: 1, messageCount: 1, firstMessage: "hello", epoch: `epoch-${id}` });
	await db.run(
		`INSERT INTO session_sessions VALUES (?, '/repo', ?, ?, 0, ?, ?, 1, '"hello"', NULL, 0, NULL, NULL, ?, ?)`,
		id,
		modifiedAt,
		header,
		lastSeq,
		modifiedAt,
		summaryState,
		`rev-${id}`,
	);
}

export async function insertMessageEntry(db: SqliteExecutor, sessionId: string, seq: number): Promise<void> {
	const id = `${sessionId}-e${seq}`;
	await db.run(
		"INSERT INTO session_entries VALUES (?, ?, ?, ?, 0)",
		sessionId,
		seq,
		id,
		JSON.stringify({
			type: "message",
			id,
			parentId: seq > 1 ? `${sessionId}-e${seq - 1}` : null,
			timestamp: "2026-11-01T00:00:00.000Z",
			message: { role: "user", content: `message ${seq}`, timestamp: seq },
		}),
	);
}

/** A 0.10.31 git-format snapshot entry naming `hashes`, indexed in the records table as 0.10.31's trigger does. */
export async function insertLegacySnapshotEntry(
	db: SqliteExecutor,
	sessionId: string,
	seq: number,
	hashes: readonly string[],
	options: { readonly indexed?: boolean } = {},
): Promise<void> {
	const id = `${sessionId}-e${seq}`;
	const snapshotId = `snap-${sessionId}-${seq}`;
	await db.run(
		"INSERT INTO session_entries VALUES (?, ?, ?, ?, 0)",
		sessionId,
		seq,
		id,
		JSON.stringify({
			type: "worktree_snapshot",
			id,
			parentId: seq > 1 ? `${sessionId}-e${seq - 1}` : null,
			timestamp: "2026-11-01T00:00:00.000Z",
			root: "/repo",
			snapshotId,
			snapshot: {
				version: 1,
				id: snapshotId,
				chain: hashes.slice(0, -1).map((patch) => ({ tree: "t", patch, bytes: 10 })),
				bundle: hashes.length > 0 ? { blob: hashes[hashes.length - 1], bytes: 10 } : null,
			},
		}),
	);
	if (options.indexed !== false) {
		for (const hash of hashes) {
			await db.run(
				"INSERT OR IGNORE INTO snapshot_session_records VALUES (?, ?, ?, ?)",
				sessionId,
				seq,
				snapshotId,
				hash,
			);
		}
		await db.run("INSERT INTO snapshot_session_refs VALUES (?, ?, '/repo', ?, NULL)", sessionId, seq, snapshotId);
		await db.run("INSERT INTO session_capture_headings VALUES (?, ?, 0, '{}')", sessionId, seq);
	}
}

export async function insertLegacyBlob(db: SqliteDatabase, hash: string, createdAtSec: number): Promise<void> {
	await db.run("INSERT OR IGNORE INTO snapshot_blobs VALUES (?, 10, ?, ?)", hash, new Uint8Array(10), createdAtSec);
}

export async function countRows(db: SqliteDatabase, table: string): Promise<number> {
	const row = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
	return Number(row?.n ?? 0);
}

export async function countLegacyEntries(db: SqliteDatabase): Promise<number> {
	const row = await db.get<{ n: number }>(
		"SELECT COUNT(*) AS n FROM session_entries WHERE json_extract(entry_json, '$.type') = 'worktree_snapshot'",
	);
	return Number(row?.n ?? 0);
}
