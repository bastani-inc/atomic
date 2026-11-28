import type { SqliteDatabase, SqliteExecutor, SqliteRow, SqliteStatement } from "../storage/database.js";
import { postgresDialect, postgresJsonb } from "../storage/dialect.js";
import { fencedPath } from "../storage/fenced-paths.js";
import type { SnapshotIndexTables } from "./blob-store.ts";
import {
	SNAPSHOT_EPOCH_TRIGGER,
	snapshotEpochActive,
	snapshotEpochGate,
	snapshotEpochProof,
} from "./snapshot-epoch.ts";

const RESERVED = "Atomic reserved retired snapshot source (record coordination)";
const sessionsSetting = "atomic.snapshot_sessions";
const segmentsSetting = "atomic.snapshot_segments";
const seenSetting = "atomic.snapshot_seen_sessions";
const visibleSetting = "atomic.snapshot_prepublication_hashes";
const observe = "atomic_snapshot_observe";
const schedule = "atomic_snapshot_schedule";
const drain = "atomic_snapshot_lock_references";
const saved = (key: string) => `coalesce(nullif(current_setting('${key}', true), ''), '[]')::jsonb`;

/** Schema discovery treats these intentionally read-only names as absent reference sources. */
export function snapshotSourceObjects(probe: SqliteStatement): SqliteStatement {
	return {
		sql: `SELECT name FROM (${probe.sql}) AS object WHERE NOT EXISTS (
			SELECT FROM pg_catalog.pg_class AS reserved WHERE reserved.relnamespace = current_schema()::regnamespace
			AND reserved.relname = object.name AND reserved.relkind = 'v'
			AND pg_catalog.obj_description(reserved.oid, 'pg_class') = '${RESERVED}'
		)`,
		params: probe.params,
	};
}

interface EpochSchema {
	readonly tables: SnapshotIndexTables;
	readonly entries: string;
	readonly forkSegments: string;
	readonly formerSources: readonly string[];
	readonly sessionHeads: string;
}

function functionNames(blobs: string) {
	return {
		fence: postgresDialect.identifier(`${blobs}_epoch_fence`),
		observe: postgresDialect.identifier(`${blobs}_epoch_observe`),
		schedule: postgresDialect.identifier(`${blobs}_epoch_schedule`),
		drain: postgresDialect.identifier(`${blobs}_epoch_drain`),
	};
}

/** All pending mutations are folded into one hash-ordered lock pass at the end of the write. */
function referenceTriggers(schema: EpochSchema): string {
	const { tables: t, entries, forkSegments, sessionHeads } = schema;
	const fn = functionNames(t.blobs);
	const pendingSessions = "SELECT value FROM jsonb_array_elements_text(touched_sessions)";
	return `
		CREATE FUNCTION ${fn.observe}() RETURNS trigger LANGUAGE plpgsql AS $atomic$
		DECLARE
			already_seen jsonb := ${saved(seenSetting)};
			present_before jsonb;
			affected text[] := '{}';
			new_session boolean := false;
			id text;
			document jsonb;
		BEGIN
			IF TG_OP <> 'INSERT' THEN affected := array_append(affected, OLD.session_id); END IF;
			IF TG_OP <> 'DELETE' THEN affected := array_append(affected, NEW.session_id); END IF;
			FOREACH id IN ARRAY affected LOOP
				IF already_seen @> jsonb_build_array(id) THEN CONTINUE; END IF;
				-- Capture availability before the first edit. Even an ordinary message or leaf deletion can make an
				-- old snapshot newly reachable. Read that session's records, but lock only the final referenced set.
				SELECT coalesce(present_before, ${saved(visibleSetting)}) || coalesce(jsonb_agg(DISTINCT b.hash), '[]'::jsonb) INTO present_before
				FROM ${t.sessionRecords} AS r JOIN ${t.blobs} AS b USING (hash) WHERE r.session_id = id;
				already_seen := already_seen || jsonb_build_array(id);
				new_session := true;
			END LOOP;
			IF TG_OP <> 'DELETE' THEN
				IF TG_ARGV[0] = 'segments' THEN
					SELECT coalesce(present_before, ${saved(visibleSetting)}) || coalesce(jsonb_agg(DISTINCT b.hash), '[]'::jsonb) INTO present_before
					FROM ${t.sessionRecords} AS r JOIN ${t.blobs} AS b USING (hash)
					WHERE r.session_id = NEW.source_id AND r.seq BETWEEN NEW.from_seq AND NEW.to_seq;
				ELSIF strpos(NEW.entry_json, '"worktree_snapshot"') > 0 THEN
					document := ${postgresJsonb("NEW.entry_json")};
					IF document->>'type' = 'worktree_snapshot' THEN
						SELECT coalesce(present_before, ${saved(visibleSetting)}) || coalesce(jsonb_agg(b.hash), '[]'::jsonb) INTO present_before
						FROM ${t.blobs} AS b JOIN (
							SELECT document #>> '{snapshot,bundle,blob}' AS hash
							UNION SELECT patch->>'patch' FROM jsonb_path_query(document, '$.snapshot.chain[*]') AS patch
						) AS body USING (hash);
					END IF;
				END IF;
			END IF;
			IF new_session THEN PERFORM set_config('${seenSetting}', already_seen::text, true); END IF;
			IF present_before IS NOT NULL THEN PERFORM set_config('${visibleSetting}', present_before::text, true); END IF;
			IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
			RETURN NEW;
		END $atomic$;
		CREATE FUNCTION ${fn.schedule}() RETURNS trigger LANGUAGE plpgsql AS $atomic$
		BEGIN
			IF TG_OP IN ('INSERT', 'UPDATE') THEN
				PERFORM set_config('${sessionsSetting}', (${saved(sessionsSetting)} ||
					coalesce((SELECT jsonb_agg(DISTINCT session_id) FROM arriving), '[]'::jsonb))::text, true);
				IF TG_ARGV[0] = 'segments' THEN
					PERFORM set_config('${segmentsSetting}', (${saved(segmentsSetting)} ||
						coalesce((SELECT jsonb_agg(jsonb_build_array(session_id, idx)) FROM arriving), '[]'::jsonb))::text, true);
				END IF;
			END IF;
			IF TG_OP IN ('DELETE', 'UPDATE') THEN
				PERFORM set_config('${sessionsSetting}', (${saved(sessionsSetting)} ||
					coalesce((SELECT jsonb_agg(DISTINCT session_id) FROM leaving), '[]'::jsonb))::text, true);
			END IF;
			RETURN NULL;
		END $atomic$;
		CREATE FUNCTION ${fn.drain}() RETURNS trigger LANGUAGE plpgsql AS $atomic$
		DECLARE
			touched_sessions jsonb := ${saved(sessionsSetting)};
			touched_segments jsonb := ${saved(segmentsSetting)};
			present_before jsonb := ${saved(visibleSetting)};
			lost_hash text;
		BEGIN
			IF touched_sessions = '[]'::jsonb THEN RETURN NULL; END IF;
			PERFORM set_config('${sessionsSetting}', '[]', true), set_config('${segmentsSetting}', '[]', true),
				set_config('${seenSetting}', '[]', true), set_config('${visibleSetting}', '[]', true);
			WITH requested AS MATERIALIZED (
				SELECT record.hash FROM ${t.sessionRecords} AS record
				WHERE record.session_id IN (${pendingSessions}) AND (
					(record.session_id, record.snapshot_id) IN (${sessionHeads})
					OR EXISTS (SELECT 1 FROM ${t.sessionLinks} AS broken WHERE broken.session_id = record.session_id AND broken.broken = 1)
				)
				UNION
				SELECT record.hash FROM jsonb_array_elements(touched_segments) AS keys(key)
				JOIN ${forkSegments} AS segment ON segment.session_id = key->>0 AND segment.idx = (key->>1)::bigint
				JOIN ${t.sessionRecords} AS record ON record.session_id = segment.source_id AND record.seq BETWEEN segment.from_seq AND segment.to_seq
			), visible AS MATERIALIZED (
				SELECT b.hash FROM ${t.blobs} AS b JOIN requested USING (hash)
				UNION SELECT requested.hash FROM requested JOIN jsonb_array_elements_text(present_before) AS was(hash) USING (hash)
			), locked AS MATERIALIZED (
				SELECT b.hash FROM ${t.blobs} AS b JOIN visible USING (hash) ORDER BY b.hash COLLATE "C" FOR KEY SHARE OF b
			)
			SELECT hash INTO lost_hash FROM visible WHERE hash NOT IN (SELECT hash FROM locked) LIMIT 1;
			-- History can already name a blob pruned before this transaction; this must not turn an ordinary
			-- append or an old fork into a restore. A blob visible to this publication must survive it.
			IF lost_hash IS NOT NULL THEN
				RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'A worktree snapshot was collected while its reference was being recorded';
			END IF;
			RETURN NULL;
		END $atomic$;
		${[entries, forkSegments]
			.map((table) => {
				const arg = table === forkSegments ? "segments" : "entries";
				return `CREATE TRIGGER ${observe} BEFORE INSERT OR UPDATE OR DELETE ON ${table}
				FOR EACH ROW EXECUTE FUNCTION ${fn.observe}('${arg}');
				CREATE TRIGGER ${schedule}_i AFTER INSERT ON ${table} REFERENCING NEW TABLE AS arriving
				FOR EACH STATEMENT EXECUTE FUNCTION ${fn.schedule}('${arg}');
				CREATE TRIGGER ${schedule}_u AFTER UPDATE ON ${table} REFERENCING NEW TABLE AS arriving OLD TABLE AS leaving
				FOR EACH STATEMENT EXECUTE FUNCTION ${fn.schedule}('${arg}');
				CREATE TRIGGER ${schedule}_d AFTER DELETE ON ${table} REFERENCING OLD TABLE AS leaving
				FOR EACH STATEMENT EXECUTE FUNCTION ${fn.schedule}('${arg}');
				CREATE CONSTRAINT TRIGGER ${drain} AFTER INSERT OR UPDATE OR DELETE ON ${table}
				DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn.drain}();`;
			})
			.join("\n")}`;
}

/** Owner-only, reversible transition. Never take the old key: older transactions holding it have no epoch gate. */
export async function changeSnapshotEpoch(
	database: SqliteDatabase,
	schema: EpochSchema,
	active: boolean,
	validate: (tx: SqliteExecutor) => Promise<void>,
	minimumVersion: string,
): Promise<boolean> {
	const { tables: t, entries, forkSegments, formerSources } = schema;
	const required =
		/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$/.test(minimumVersion) && minimumVersion !== "0.0.0"
			? `Atomic ${minimumVersion} or a newer build with the same support`
			: "an Atomic build that supports faster worktree snapshot cleanup";
	return database.transaction(
		async (tx) => {
			const gate = snapshotEpochGate(t.blobs, false);
			await tx.get(gate.sql, ...gate.params);
			if (!(await tx.get(`SELECT 1 WHERE current_setting('transaction_isolation') = 'read committed'`)))
				throw new Error("Changing snapshot cleanup requires PostgreSQL's default READ COMMITTED isolation level.");
			if ((await snapshotEpochActive(tx, t.blobs)) === active) return false;
			const base = [...Object.values(t), entries, forkSegments];
			const relations = await tx.all<SqliteRow & { name: string; kind: string; description: string | null }>(
				`SELECT relname AS name, relkind AS kind, pg_catalog.obj_description(oid, 'pg_class') AS description
			FROM pg_catalog.pg_class WHERE relnamespace = current_schema()::regnamespace
			AND relname IN (SELECT jsonb_array_elements_text(?::jsonb))`,
				JSON.stringify([...base, ...formerSources]),
			);
			const kind = new Map(relations.map((row) => [row.name, row.kind]));
			if (base.some((name) => kind.get(name) !== "r"))
				throw new Error(
					"Snapshot cleanup mode requires a fully upgraded shared database. Run `atomic storage migrate` first.",
				);
			const tables = [...base, ...formerSources.filter((name) => kind.get(name) === "r")].sort();
			// SHARE ROW EXCLUSIVE drains every active writer on these relations and blocks new ones until all fences are
			// visible. NOWAIT aborts the whole switch rather than introducing a lock queue during normal service.
			await tx.exec(`LOCK TABLE ${tables.join(", ")} IN SHARE ROW EXCLUSIVE MODE NOWAIT`);
			const fn = functionNames(t.blobs);
			if (active) {
				await validate(tx);
				for (const name of formerSources) {
					if (kind.get(name) === "r") continue;
					if (kind.has(name))
						throw new Error(
							"A legacy worktree history relation is not a table; snapshot cleanup mode was not changed.",
						);
					// Older binaries cannot lazily create a source after we inspect it. This non-updatable view reserves its
					// name without changing any existing workflow history. It is removed on reversal.
					await tx.exec(`CREATE VIEW ${name} AS SELECT NULL::text AS retired WHERE false;
					COMMENT ON VIEW ${name} IS '${RESERVED}'`);
				}
				await tx.exec(`CREATE FUNCTION ${fn.fence}() RETURNS trigger LANGUAGE plpgsql AS $atomic$
				BEGIN
					IF (${snapshotEpochProof(t.blobs)}) IS NOT TRUE THEN
						RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'This shared database requires ${required}. Upgrade and restart this Atomic process.';
					END IF;
					RETURN NULL;
				END $atomic$;
				${tables
					.map(
						(
							table,
						) => `CREATE TRIGGER ${SNAPSHOT_EPOCH_TRIGGER} BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${table}
					FOR EACH STATEMENT EXECUTE FUNCTION ${fn.fence}();`,
					)
					.join("\n")}
				${referenceTriggers(schema)}`);
			} else {
				for (const table of [entries, forkSegments])
					await tx.exec(`DROP TRIGGER ${drain} ON ${table}; DROP TRIGGER ${observe} ON ${table};
					DROP TRIGGER ${schedule}_i ON ${table}; DROP TRIGGER ${schedule}_u ON ${table}; DROP TRIGGER ${schedule}_d ON ${table}`);
				for (const table of tables) await tx.exec(`DROP TRIGGER ${SNAPSHOT_EPOCH_TRIGGER} ON ${table}`);
				for (const { name, kind, description } of relations)
					if (kind === "v" && description === RESERVED) await tx.exec(`DROP VIEW ${name}`);
				await tx.exec(`DROP FUNCTION ${fn.fence}(), ${fn.observe}(), ${fn.schedule}(), ${fn.drain}()`);
			}
			return true;
		},
		{ lockWaitMs: 0, concurrency: { kind: "fenced", audit: fencedPath("snapshot-epoch") } },
	);
}
