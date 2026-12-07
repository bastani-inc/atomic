import {
	LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import type { SqliteDatabase, SqliteRow } from "../../packages/coding-agent/src/core/storage/database.js";
import { dialectOf } from "../../packages/coding-agent/src/core/storage/dialect.js";

/** The tables a 0.10.31 store kept for sessions and worktree snapshots, by role. */
const LEGACY_TABLES = {
	sessions: "session_sessions",
	entries: "session_entries",
	entryChunks: "session_entry_chunks",
	captureHeadings: "session_capture_headings",
	forkSegments: "session_fork_segments",
	forkLineage: "session_fork_lineage",
	sessionRecords: "snapshot_session_records",
	sessionRefs: "snapshot_session_refs",
	sessionLinks: "snapshot_session_links",
	blobs: "snapshot_blobs",
	blobChunks: "snapshot_blob_chunks",
	runRefs: "snapshot_run_refs",
	runState: "snapshot_run_state",
	carriedRefs: "snapshot_carried_refs",
	collection: "snapshot_collection",
	sources: "snapshot_index_sources",
} as const;

export type LegacyTable = keyof typeof LEGACY_TABLES;

export const ALL_LEGACY_TABLES = Object.keys(LEGACY_TABLES) as LegacyTable[];

/** Which parts of the 0.10.31 schema a store has: older and partial installs lack some tables and columns. */
export interface LegacySchemaShape {
	readonly prefix?: string;
	readonly without?: readonly LegacyTable[];
	readonly entriesWithoutChunks?: boolean;
	readonly sessionsWithout?: readonly ("revision" | "summary_state")[];
	readonly refsWithoutPrevSeq?: boolean;
}

export type EntryJson = Record<string, unknown>;

export function hash(digit: string): string {
	return digit.repeat(64 / digit.length);
}

export function message(id: string, parentId: string | null, timestamp: string, text = `text of ${id}`): EntryJson {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", content: text, timestamp: Date.parse(timestamp) },
	};
}

export function legacySnapshot(
	id: string,
	parentId: string | null,
	timestamp: string,
	extra: EntryJson = {},
): EntryJson {
	return { type: "worktree_snapshot", id, parentId, timestamp, root: "/repo", snapshotId: `snap-${id}`, ...extra };
}

export function snapshotPointer(id: string, parentId: string | null, timestamp: string): EntryJson {
	return {
		type: "custom",
		id,
		parentId,
		timestamp,
		customType: SNAPSHOT_POINTER_CUSTOM_TYPE,
		data: { version: 2, snapshotId: `image-${id}` },
	};
}

export function tombstone(id: string, parentId: string | null, timestamp: string): EntryJson {
	return { type: "custom", id, parentId, timestamp, customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE };
}

export function iso(ms: number): string {
	return new Date(ms).toISOString();
}

export const HOUR_MS = 60 * 60 * 1000;

/**
 * A store laid out the way 0.10.31 left it, on SQLite or Postgres, with helpers to seed sessions, entries, snapshot
 * index rows and blobs, and to read them back.
 */
export class LegacyStoreFixture {
	private constructor(
		readonly db: SqliteDatabase,
		readonly shape: LegacySchemaShape,
	) {}

	static async create(db: SqliteDatabase, shape: LegacySchemaShape = {}): Promise<LegacyStoreFixture> {
		const fixture = new LegacyStoreFixture(db, shape);
		await db.exec(fixture.schemaSql());
		return fixture;
	}

	get prefix(): string {
		return this.shape.prefix ?? "";
	}

	has(table: LegacyTable): boolean {
		return !(this.shape.without ?? []).includes(table);
	}

	table(table: LegacyTable): string {
		return `${this.prefix}${LEGACY_TABLES[table]}`;
	}

	private schemaSql(): string {
		const postgres = dialectOf(this.db).name === "postgres";
		const int = postgres ? "BIGINT" : "INTEGER";
		const blob = postgres ? "BYTEA" : "BLOB";
		const strict = postgres ? "" : " STRICT";
		const sessionColumns = [
			"id TEXT PRIMARY KEY",
			"modified_at TEXT NOT NULL",
			...((this.shape.sessionsWithout ?? []).includes("summary_state") ? [] : ["summary_state TEXT"]),
			...((this.shape.sessionsWithout ?? []).includes("revision") ? [] : ["revision TEXT NOT NULL DEFAULT ''"]),
		];
		const definitions: Record<LegacyTable, string> = {
			sessions: sessionColumns.join(", "),
			entries: `session_id TEXT NOT NULL, seq ${int} NOT NULL, entry_id TEXT NOT NULL, entry_json TEXT NOT NULL${
				this.shape.entriesWithoutChunks ? "" : `, chunks ${int} NOT NULL DEFAULT 0`
			}, PRIMARY KEY (session_id, seq)${dialectOf(this.db).rowOrderColumn}`,
			entryChunks: `session_id TEXT NOT NULL, seq ${int} NOT NULL, idx ${int} NOT NULL, data ${blob} NOT NULL, PRIMARY KEY (session_id, seq, idx)`,
			captureHeadings: `session_id TEXT NOT NULL, seq ${int} NOT NULL, heading TEXT, PRIMARY KEY (session_id, seq)`,
			forkSegments: `session_id TEXT NOT NULL, idx ${int} NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY (session_id, idx)`,
			forkLineage: "session_id TEXT NOT NULL PRIMARY KEY, parent_id TEXT",
			sessionRecords: `session_id TEXT NOT NULL, seq ${int} NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (session_id, seq, hash)`,
			sessionRefs: `session_id TEXT NOT NULL, seq ${int} NOT NULL, snapshot_id TEXT NOT NULL${
				this.shape.refsWithoutPrevSeq ? "" : `, prev_seq ${int}`
			}, PRIMARY KEY (session_id, seq)`,
			sessionLinks: `session_id TEXT NOT NULL, seq ${int} NOT NULL, anchor_seq ${int}, PRIMARY KEY (session_id, seq)`,
			blobs: `hash TEXT PRIMARY KEY, data ${blob} NOT NULL, created_at ${int} NOT NULL`,
			blobChunks: `hash TEXT NOT NULL, idx ${int} NOT NULL, data ${blob} NOT NULL, PRIMARY KEY (hash, idx)`,
			runRefs: "run_id TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (run_id, hash)",
			runState: `run_id TEXT PRIMARY KEY, seq ${int} NOT NULL`,
			carriedRefs: "owner TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (owner, hash)",
			collection: `id ${int} PRIMARY KEY, claimed_at ${int}, holder TEXT, finished_at ${int}`,
			sources: `source TEXT PRIMARY KEY, watermark ${int} NOT NULL, backfilled_through ${int} NOT NULL`,
		};
		const statements = ALL_LEGACY_TABLES.filter((table) => this.has(table)).map(
			(table) => `CREATE TABLE ${this.table(table)} (${definitions[table]})${strict};`,
		);
		if (this.has("collection")) statements.push(`INSERT INTO ${this.table("collection")} (id) VALUES (1);`);
		return statements.join("\n");
	}

	async session(
		id: string,
		modifiedAt: string,
		options: { readonly summaryState?: string | null; readonly revision?: string } = {},
	): Promise<void> {
		const without = this.shape.sessionsWithout ?? [];
		const columns = ["id", "modified_at"];
		const values: (string | null)[] = [id, modifiedAt];
		if (!without.includes("summary_state")) {
			columns.push("summary_state");
			values.push(
				options.summaryState === undefined
					? JSON.stringify({
							version: 1,
							epoch: `epoch-${id}`,
							resume: { version: 6, seq: 1, epoch: `epoch-${id}` },
							windowResume: { version: 6, seq: 1, epoch: `epoch-${id}` },
						})
					: options.summaryState,
			);
		}
		if (!without.includes("revision")) {
			columns.push("revision");
			values.push(options.revision ?? `rev-${id}`);
		}
		await this.db.run(
			`INSERT INTO ${this.table("sessions")} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			...values,
		);
	}

	async touchSession(id: string, modifiedAt: string): Promise<void> {
		await this.db.run(`UPDATE ${this.table("sessions")} SET modified_at = ? WHERE id = ?`, modifiedAt, id);
	}

	/**
	 * Adds an entry row. A chunked entry keeps a short stub in `entry_json` and its full JSON split over two chunk rows,
	 * as the store does for large entries; `chunkRows: false` leaves the chunk rows out.
	 */
	async entry(
		sessionId: string,
		seq: number,
		entry: EntryJson,
		options: {
			readonly chunked?: boolean;
			readonly stub?: EntryJson;
			readonly chunkRows?: boolean;
			readonly entryId?: string;
		} = {},
	): Promise<void> {
		const entryId = options.entryId ?? (typeof entry.id === "string" ? entry.id : `row-${seq}`);
		if (!options.chunked) {
			if (this.shape.entriesWithoutChunks) {
				await this.db.run(
					`INSERT INTO ${this.table("entries")} (session_id, seq, entry_id, entry_json) VALUES (?, ?, ?, ?)`,
					sessionId,
					seq,
					entryId,
					JSON.stringify(entry),
				);
			} else {
				await this.db.run(
					`INSERT INTO ${this.table("entries")} (session_id, seq, entry_id, entry_json, chunks) VALUES (?, ?, ?, ?, 0)`,
					sessionId,
					seq,
					entryId,
					JSON.stringify(entry),
				);
			}
			return;
		}
		const stub = options.stub ?? { type: entry.type, id: entry.id, parentId: entry.parentId };
		await this.db.run(
			`INSERT INTO ${this.table("entries")} (session_id, seq, entry_id, entry_json, chunks) VALUES (?, ?, ?, ?, 2)`,
			sessionId,
			seq,
			entryId,
			JSON.stringify(stub),
		);
		if (options.chunkRows === false) return;
		const full = Buffer.from(JSON.stringify(entry), "utf8");
		const middle = Math.floor(full.byteLength / 2);
		for (const [idx, part] of [full.subarray(0, middle), full.subarray(middle)].entries()) {
			await this.db.run(
				`INSERT INTO ${this.table("entryChunks")} (session_id, seq, idx, data) VALUES (?, ?, ?, ?)`,
				sessionId,
				seq,
				idx,
				new Uint8Array(part),
			);
		}
	}

	/** Adds `count` plain messages from `fromSeq` on, chained to each other, in one transaction. */
	async messages(sessionId: string, fromSeq: number, count: number, timestamp: string): Promise<void> {
		await this.db.transaction(async (tx) => {
			for (let seq = fromSeq; seq < fromSeq + count; seq += 1) {
				const entry = message(`${sessionId}-m${seq}`, seq === 1 ? null : `${sessionId}-m${seq - 1}`, timestamp);
				await tx.run(
					`INSERT INTO ${this.table("entries")} (session_id, seq, entry_id, entry_json) VALUES (?, ?, ?, ?)`,
					sessionId,
					seq,
					entry.id as string,
					JSON.stringify(entry),
				);
			}
		});
	}

	async entries(sessionId: string): Promise<{ readonly seq: number; readonly json: EntryJson }[]> {
		const rows = await this.db.all<SqliteRow & { seq: number | string; entry_json: string }>(
			`SELECT seq, entry_json FROM ${this.table("entries")} WHERE session_id = ? ORDER BY seq ASC`,
			sessionId,
		);
		return rows.map((row) => ({ seq: Number(row.seq), json: JSON.parse(row.entry_json) as EntryJson }));
	}

	async entryAt(sessionId: string, seq: number): Promise<EntryJson> {
		const row = await this.db.get<SqliteRow & { entry_json: string }>(
			`SELECT entry_json FROM ${this.table("entries")} WHERE session_id = ? AND seq = ?`,
			sessionId,
			seq,
		);
		if (!row) throw new Error(`no entry ${sessionId}#${seq}`);
		return JSON.parse(row.entry_json) as EntryJson;
	}

	async entryChunkCount(sessionId: string, seq: number): Promise<number> {
		return this.count("entryChunks", "session_id = ? AND seq = ?", sessionId, seq);
	}

	async sessionRow(
		id: string,
	): Promise<{ readonly summaryState: string | null; readonly revision: string } | undefined> {
		const without = this.shape.sessionsWithout ?? [];
		const row = await this.db.get<SqliteRow & { summary_state: string | null; revision: string }>(
			`SELECT ${without.includes("summary_state") ? "NULL AS summary_state" : "summary_state"}, ${
				without.includes("revision") ? "'' AS revision" : "revision"
			} FROM ${this.table("sessions")} WHERE id = ?`,
			id,
		);
		return row ? { summaryState: row.summary_state, revision: row.revision } : undefined;
	}

	async blob(blobHash: string, createdAtSec: number, chunkRows = 0): Promise<void> {
		await this.db.run(
			`INSERT INTO ${this.table("blobs")} (hash, data, created_at) VALUES (?, ?, ?)`,
			blobHash,
			new Uint8Array(4),
			createdAtSec,
		);
		for (let idx = 0; idx < chunkRows; idx += 1) {
			await this.db.run(
				`INSERT INTO ${this.table("blobChunks")} (hash, idx, data) VALUES (?, ?, ?)`,
				blobHash,
				idx,
				new Uint8Array(4),
			);
		}
	}

	async blobHashes(): Promise<string[]> {
		const rows = await this.db.all<SqliteRow & { hash: string }>(`SELECT hash FROM ${this.table("blobs")}`);
		return rows.map((row) => row.hash).sort();
	}

	async insert(table: LegacyTable, row: Record<string, string | number | null | Uint8Array>): Promise<void> {
		const columns = Object.keys(row);
		await this.db.run(
			`INSERT INTO ${this.table(table)} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
			...Object.values(row),
		);
	}

	async rows<T extends SqliteRow>(table: LegacyTable, where = "1 = 1", ...params: (string | number)[]): Promise<T[]> {
		return this.db.all<T>(`SELECT * FROM ${this.table(table)} WHERE ${where}`, ...params);
	}

	async count(table: LegacyTable, where = "1 = 1", ...params: (string | number)[]): Promise<number> {
		const row = await this.db.get<SqliteRow & { n: number | string }>(
			`SELECT COUNT(*) AS n FROM ${this.table(table)} WHERE ${where}`,
			...params,
		);
		return Number(row?.n ?? 0);
	}
}
