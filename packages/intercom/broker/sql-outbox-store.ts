import { randomUUID } from "node:crypto";
import {
	dialectOf,
	fencedPath,
	type SqliteDatabase,
	type SqliteExecutor,
	type SqliteRow,
	type SqliteStatement,
	type SqliteTransactionOptions,
	type SqliteValue,
	validateStoragePrefix,
} from "@bastani/atomic/storage";
import * as storage from "@bastani/atomic/storage";
import {
	OUTBOX_CLAIM_STALE_AFTER_MS,
	OUTBOX_EXPIRED_REASON,
	OUTBOX_TARGET_MAX_BYTES,
	OUTBOX_TARGET_MAX_ROWS,
	type InvalidStateInput,
	type IntercomBrokerStateOptions,
	type OutboxClaim,
	type OutboxClaimResult,
	type OutboxClaimWriteRejection,
	type OutboxDeliveredResult,
	type OutboxEnqueueRequest,
	type OutboxEnqueueResult,
	type OutboxFrame,
	type OutboxReleaseClaimResult,
	type OutboxRenewClaimResult,
	type OutboxRow,
	type OutboxRowState,
	type OutboxStore,
	type StateStoreInvalidReason,
} from "./multinode-state-store.js";
import { wakeUpNotices } from "./database-wake-up-bus.js";
import { addMissingColumns } from "./sql-add-column.js";
import { replyClaimStatement, replyRoutesTable } from "./sql-pending-ask-store.js";
import { deleteInBatches, SETTLED, storeNow, UNDELIVERED } from "./sql-retention.js";
import type { OutboxReservation } from "./sql-sent-message-authority.js";
import { ensureBrokerSchema, RETRY_UNAPPLIED, withBrokerSchemaCatalog } from "./sql-schema.js";
import { ensureWriteFence, flipWriteMark, WRITE_MARK } from "./sql-write-fence.js";

/**
 * The settings a PostgreSQL send that runs in one round trip (`enqueueAtOnce`) records its decisions in, for the
 * statements after the one that made them: whether the recipient's queue has room for the row, and which reservation
 * of the message the send deletes if its row is not queued.
 */
const SEND_ROOM = "atomic.intercom_send_room";
const SEND_FORGET = "atomic.intercom_send_forget";
/**
 * The settings a one-round-trip send to a recipient its sender found offline records, for the statements after the row's
 * insert: the broker holding the recipient's live presence, read with the insert, the row's sequence and recipient, and whether the
 * hint log took the send's lock without waiting, so its wake-up hint was written.
 */
const SEND_WAKE = "atomic.intercom_send_wake";
const SEND_WAKE_VERSION = "atomic.intercom_send_wake_version";
const SEND_WAKE_TARGET = "atomic.intercom_send_wake_target";
const SEND_HINT = "atomic.intercom_send_hint";
/**
 * The settings a one-round-trip PostgreSQL delivery settlement records for the statements after its update: the
 * unmatched claim ids to look up, the distinct remote origin brokers to wake with outcome hints, and whether the hint
 * log took the settlement's lock without waiting (#6715).
 */
const SETTLE_UNMATCHED = "atomic.intercom_settle_unmatched";
const SETTLE_WAKE = "atomic.intercom_settle_wake";
const SETTLE_HINT = "atomic.intercom_settle_hint";
/** The setting a PostgreSQL claim transaction records in that its recipient has undelivered rows, and its locks are held. */
const CLAIM_GATE = "atomic.intercom_outbox_claim";
/** The setting a PostgreSQL batched renewal records in when fewer rows renewed than it was given, so its follow-up read runs. */
const RENEW_MISSES = "atomic.intercom_renew_misses";
/** The setting a PostgreSQL batch claim release records in when fewer rows matched than were given (#6713). */
const RELEASE_MISSES = "atomic.intercom_release_misses";
/** The most `markDelivered` calls one transaction settles together (#6560). */
const MARK_DELIVERED_BATCH_MAX = 100;

interface OutboxRecord extends SqliteRow {
	readonly sequence: SqliteValue;
	readonly message_id: string;
	readonly target_identity: string;
	readonly origin_broker_id: string;
	readonly digest: string;
	readonly frame_json: string;
	readonly state: OutboxRowState;
	readonly claim_attempts: SqliteValue;
	readonly claimant_id: string | null;
	readonly claim_token: string | null;
	/** Store-clock milliseconds since the claim was taken or renewed; null when unclaimed. */
	readonly claim_age: SqliteValue;
	/** Store-clock milliseconds since the claim's recipient last reported it is still saving the row; null when never. */
	readonly saving_age: SqliteValue;
	readonly failure_reason: string | null;
}

const invalid = (reason: StateStoreInvalidReason): InvalidStateInput => ({ status: "invalid", reason });

function toRow(record: OutboxRecord): OutboxRow {
	const failureReason = record.failure_reason;
	return {
		sequence: Number(record.sequence),
		messageId: record.message_id,
		targetIdentity: record.target_identity,
		originBrokerId: record.origin_broker_id,
		digest: record.digest,
		frame: JSON.parse(record.frame_json) as OutboxFrame,
		state: record.state,
		claimAttempts: Number(record.claim_attempts),
		...(failureReason === null ? {} : { failureReason: JSON.parse(failureReason) as string }),
		...(record.saving_age === null || record.saving_age === undefined
			? {}
			: { savingAgeMs: Number(record.saving_age) }),
	};
}

const isSettled = (record: OutboxRecord): boolean => record.state === "delivered" || record.state === "failed";

const renewedAnswer = () => ({ status: "renewed" }) as const;

/**
 * #5607: the wake-up hint written with an offline recipient's row failed, so neither was written. The hint is only a
 * hint: the caller writes the row again without it (`withoutFailedWake`).
 */
export class OutboxWakeFailedError extends Error {
	constructor(cause: unknown) {
		super("The wake-up hint for a queued message could not be written", { cause });
		this.name = "OutboxWakeFailedError";
	}
}

/**
 * What an enqueue writes first and requires: a send's reservation of its message (#6560). `first` is written just
 * before the row, in the same transaction, and the row is inserted only while `condition`, an SQL boolean expression
 * with its parameters, holds; when it does not, and no row of the message is there, the enqueue reports a conflict.
 */
export interface OutboxEnqueueGuard {
	readonly first: SqliteStatement;
	readonly condition: SqliteStatement;
}

/** The SQL outbox, which can also enqueue inside a transaction the caller holds. */
export interface SqlOutboxStore extends OutboxStore {
	/**
	 * `enqueue`, as part of `executor`'s transaction: the row is written only when that transaction commits. It throws
	 * `OutboxWakeFailedError` when only the optional wake-up hint failed; run the transaction again without it then.
	 * The transaction must hold the recipient's domain (`recipientTransaction`).
	 */
	enqueueIn(
		executor: SqliteExecutor,
		request: OutboxEnqueueRequest,
		guard?: OutboxEnqueueGuard,
	): Promise<OutboxEnqueueResult>;
	/**
	 * The reads `enqueueIn` makes first for `request`, in order, for a transaction's `leading` statements: a pipelined
	 * connection sends them with the transaction's start instead of a round trip each (#6560).
	 */
	enqueueLeading(request: OutboxEnqueueRequest): readonly SqliteStatement[];
	/**
	 * PostgreSQL: `enqueue`, and with `reservation` a send that reserves its message with it as `enqueueIn` does under
	 * its guard, in one transaction of the recipient's domain whose every decision the database makes, so it is one round
	 * trip and holds the recipient's lock domain for no round trip at all, a wake-up hint for an offline recipient's host
	 * included. Undefined for a request that `enqueueIn` refuses, which takes `enqueueIn`'s way.
	 */
	enqueueAtOnce?(
		request: OutboxEnqueueRequest,
		reservation?: OutboxReservation,
	): Promise<OutboxEnqueueResult> | undefined;
}

/**
 * Runs `statements` as the last calls of `executor`'s transaction: on a pipelined connection they go out with the
 * commit, in one round trip; elsewhere each runs in turn as `run` runs it. The transaction's callback must make no call
 * after them (#6560).
 */
export async function runLast(executor: SqliteExecutor, ...statements: SqliteStatement[]): Promise<void> {
	if (statements.length === 0 || finisherOf?.(executor)?.(statements) === true) return;
	for (const { sql, params } of statements) await executor.run(sql, ...params);
}

/**
 * `transactionFinisher` of the storage module, where the copy the process loaded has it: a host whose Atomic predates it
 * runs every statement in turn (#6560).
 */
const finisherOf: (typeof storage)["transactionFinisher"] | undefined = (
	storage as Partial<Pick<typeof storage, "transactionFinisher">>
).transactionFinisher;

/**
 * #5607: runs `write` for `request`, and once more for it without its wake-up hint when only that hint failed it.
 */
export async function withoutFailedWake<T>(
	request: OutboxEnqueueRequest,
	write: (request: OutboxEnqueueRequest) => Promise<T>,
): Promise<T> {
	try {
		return await write(request);
	} catch (error) {
		if (!(error instanceof OutboxWakeFailedError)) throw error;
		const { wakeHostWithinMs: _hint, ...withoutHint } = request;
		return write(withoutHint);
	}
}

/**
 * The lock domain of one recipient's sends, `<outbox>:<recipient>`: a send reserves its message and queues its row in
 * one transaction of it (`reserveAndEnqueue`, `enqueue`), so sends to one recipient run one at a time, and commit their
 * rows in the order of their sequence, and a send's checks of that recipient's queue (its size budget) hold until it
 * commits. Sends to other recipients, claims and every write of one row run beside them (#6560). A send that a lock
 * timeout ended runs again before the next send to that recipient this process makes starts (`RETRY_UNAPPLIED`).
 *
 * Sends to one recipient deliberately exclude one another, though a send holds the lock only while the database runs its
 * statements, never across a round trip. Letting them share it (with a claim excluding them instead) would let them run
 * side by side, but rows would then commit out of sequence order: a broker of an earlier release, which claims without
 * waiting for sends, could hand a recipient's later message out before an earlier one during a rolling upgrade, and two
 * sends could both see room for the last message the recipient's queue accepts and exceed its size budget. The time it
 * would save, a few milliseconds per send, is not worth either.
 */
/**
 * Thrown inside the transaction that queues a reply whose route claim changed nothing, so that transaction
 * commits nothing; answered `unclaimable` (`unclaimableAsResult`).
 */
export class RouteUnclaimableError extends Error {
	constructor() {
		super("The reply's route can no longer be claimed");
		this.name = "RouteUnclaimableError";
	}
}

/** `enqueueing`, with a route claim that changed nothing answered `unclaimable` once its transaction rolled back. */
export function unclaimableAsResult(enqueueing: Promise<OutboxEnqueueResult>): Promise<OutboxEnqueueResult> {
	return enqueueing.catch((error: unknown) => {
		if (error instanceof RouteUnclaimableError) return { status: "unclaimable" } as const;
		throw error;
	});
}

export function recipientTransaction(
	database: SqliteDatabase,
	prefix: string | undefined,
	targetIdentity: string,
): SqliteTransactionOptions {
	const outbox = `${validateStoragePrefix(prefix, dialectOf(database).name)}intercom_outbox`;
	return { ...RETRY_UNAPPLIED, concurrency: { kind: "serial", domain: `${outbox}:${targetIdentity}` } };
}

/**
 * A transaction of the outbox or the sent-message table that takes no lock domain: each of its writes decides on the
 * rows it locks itself (`fencedPath("intercom-outbox-row")`). It still waits for and excludes the database-wide
 * transactions an older broker runs on these tables (#6560).
 */
export function rowTransaction(): SqliteTransactionOptions {
	return {
		...RETRY_UNAPPLIED,
		concurrency: { kind: "fenced", audit: fencedPath("intercom-outbox-row"), excludesSerial: true },
	};
}

/**
 * S2 outbox on the shared storage adapter's database, in `<prefix>intercom_outbox`. Every read-modify-write runs in
 * one `BEGIN IMMEDIATE` transaction, and every age is measured on the database clock. On a database whose transactions
 * run concurrently (PostgreSQL), an enqueue holds its recipient's domain (`recipientTransaction`); a claim holds its
 * recipient's claim domain and locks the recipient's rows in sequence order, and every write of a claimed row is one
 * statement guarded by its claim token (`rowTransaction`), so no write waits for another recipient's (#6560).
 */
export function openSqlOutboxStore(options: IntercomBrokerStateOptions): Promise<SqlOutboxStore> {
	// Its schema checks answer from one read of the catalog, shared with an open around it: a current schema costs
	// no transaction and no lock, also when the store is opened on its own (#6560).
	return withBrokerSchemaCatalog(options.database, options.prefix, () => openOutboxStoreInCatalog(options));
}

async function openOutboxStoreInCatalog(options: IntercomBrokerStateOptions): Promise<SqlOutboxStore> {
	const { database } = options;
	const table = `${validateStoragePrefix(options.prefix, dialectOf(database).name)}intercom_outbox`;
	const { types, nowMs, greatest, lockClause, jsonValues, name: dialect } = dialectOf(database);
	const routes = replyRoutesTable(options.prefix, dialect);
	/** Claim writes and expiry: each decides on the rows it locks (#6560). */
	const fenced = rowTransaction();
	const ageSince = (column: string) => greatest("0", `${nowMs} - ${column}`);
	// In a serial transaction, so brokers opening a new store at once take turns creating it (#5054).
	const schema = `
		CREATE TABLE IF NOT EXISTS ${table}(
			sequence ${types.serialKey},
			message_id TEXT NOT NULL UNIQUE,
			target_identity TEXT NOT NULL,
			origin_broker_id TEXT NOT NULL,
			digest TEXT NOT NULL,
			frame_json TEXT NOT NULL,
			state TEXT NOT NULL CHECK (state IN ('queued', 'claimed', 'delivered', 'failed')),
			claim_attempts ${types.int} NOT NULL DEFAULT 0,
			claimant_id TEXT,
			claim_token TEXT,
			claim_renewed_at ${types.int},
			failure_reason TEXT,
			settled_at ${types.int}
		);
	`;
	await ensureBrokerSchema(database, options.prefix, "outbox", (tx) => tx.exec(schema));
	// #3983: added later; a table from an older broker gets the column, and an older broker ignores it.
	await addMissingColumns(database, table, { saving_at: types.int });
	// #4896: when the row was queued and the size of its frame; rows an older broker wrote have neither.
	await addMissingColumns(database, table, { queued_at: types.int, frame_bytes: types.int });
	// A broker of an earlier release can no longer enqueue, claim or settle rows here: see `ensureWriteFence`.
	await ensureWriteFence(database, options.prefix, table, "outbox-fence");
	/** Every update of an outbox row flips its write mark, which the table's triggers require. */
	const flip = flipWriteMark();
	// Its partial indexes, and its fillfactor on PostgreSQL, are set at the end of a broker's open
	// (`ensureRetentionIndexes`), where the other stores' tables are there too.

	const columns = `sequence, message_id, target_identity, origin_broker_id, digest, frame_json, state,
		claim_attempts, claimant_id, claim_token, failure_reason,
		CASE WHEN claim_renewed_at IS NULL THEN NULL ELSE ${ageSince("claim_renewed_at")} END AS claim_age,
		CASE WHEN saving_at IS NULL THEN NULL ELSE ${ageSince("saving_at")} END AS saving_age`;
	const selectStatement = (messageId: string): SqliteStatement => ({
		sql: `SELECT ${columns} FROM ${table} WHERE message_id = ?`,
		params: [messageId],
	});
	const select = (executor: SqliteExecutor, messageId: string) => {
		const { sql, params } = selectStatement(messageId);
		return executor.get<OutboxRecord>(sql, ...params);
	};
	// #5607: the lease store's table, whose presence leases name the broker hosting a recipient, and the wake-up bus's
	// hint log. The broker opens both before it enqueues anything.
	const leases = `${validateStoragePrefix(options.prefix, dialectOf(database).name)}intercom_leases`;
	const wakeups = `${validateStoragePrefix(options.prefix, dialectOf(database).name)}intercom_wakeups`;
	const allUndeliveredStatement = (targetIdentity: string): SqliteStatement => ({
		sql: `SELECT ${columns} FROM ${table} WHERE target_identity = ? AND ${UNDELIVERED} ORDER BY sequence`,
		params: [targetIdentity],
	});
	const undelivered = (executor: SqliteExecutor, targetIdentity: string, limit?: number) => {
		if (limit === undefined) {
			const { sql, params } = allUndeliveredStatement(targetIdentity);
			return executor.all<OutboxRecord>(sql, ...params);
		}
		return executor.all<OutboxRecord>(
			`SELECT ${columns} FROM ${table} WHERE target_identity = ? AND ${UNDELIVERED} ORDER BY sequence LIMIT ?`,
			targetIdentity,
			limit,
		);
	};

	/**
	 * Applies `assignments` (with their parameters) to the row only while `claim` is its current claim: one UPDATE whose
	 * WHERE names the claim, so the decision is made on the row's lock and its newest version, never on an earlier read.
	 * The update is the transaction's first statement, sent with its start; only when it changed nothing is the row read,
	 * to report why (#6560).
	 */
	const withClaim = <Result>(
		claim: OutboxClaim,
		assignments: string,
		params: readonly SqliteValue[],
		answer: (written: OutboxRecord) => Result,
		relaxedDurability = false,
	): Promise<Result | OutboxClaimWriteRejection> => {
		if (claim.messageId.length === 0) return Promise.resolve(invalid("empty-message-id"));
		if (claim.claimantId.length === 0) return Promise.resolve(invalid("empty-claimant-id"));
		const write: SqliteStatement = {
			sql: `UPDATE ${table} SET ${assignments}, ${flip}
				WHERE message_id = ? AND claim_token = ? AND claimant_id = ? AND state = 'claimed'
				RETURNING ${columns}`,
			params: [...params, claim.messageId, claim.token, claim.claimantId],
		};
		return database.transaction(
			async (executor) => {
				const written = await executor.get<OutboxRecord>(write.sql, ...write.params);
				if (written !== undefined) return answer(written);
				const record = await select(executor, claim.messageId);
				if (record === undefined) return { status: "unknown" } as const;
				if (isSettled(record)) return { status: "settled", row: toRow(record) } as const;
				return { status: "stale" } as const;
			},
			{ ...fenced, leading: [write], ...(relaxedDurability ? { relaxedDurability } : {}) },
		);
	};

	const settled = `failure_reason = ?, settled_at = ${nowMs},
		claimant_id = NULL, claim_token = NULL, claim_renewed_at = NULL, saving_at = NULL`;

	// One bound JSON array of `[messageId, token, claimantId]` triples keeps the statement text fixed for any batch size
	// and matches each row against one whole claim rather than separate lists of ids and tokens (#6560).
	const claimsCte =
		dialect === "postgres"
			? "WITH claims AS (SELECT c ->> 0 AS message_id, c ->> 1 AS claim_token, c ->> 2 AS claimant_id FROM jsonb_array_elements(?::jsonb) AS c)"
			: "WITH claims AS (SELECT json_extract(value, '$[0]') AS message_id, json_extract(value, '$[1]') AS claim_token, json_extract(value, '$[2]') AS claimant_id FROM json_each(?))";
	const claimTriples = (claims: readonly OutboxClaim[]): string =>
		JSON.stringify(claims.map((claim) => [claim.messageId, claim.token, claim.claimantId]));
	const matchesClaim =
		"(message_id, claim_token, claimant_id) IN (SELECT message_id, claim_token, claimant_id FROM claims)";
	const messageIdIn = (subquery: string) =>
		dialect === "postgres" ? `message_id = ANY(ARRAY(${subquery}))` : `message_id IN (${subquery})`;
	const lockedClaimsWhere =
		dialect === "postgres"
			? `${messageIdIn(
					`SELECT message_id FROM ${table} WHERE state = 'claimed'
						AND ${messageIdIn("SELECT message_id FROM claims")} AND ${matchesClaim}
					ORDER BY sequence${lockClause("update")}`,
				)} AND state = 'claimed' AND ${matchesClaim}`
			: `state = 'claimed' AND ${matchesClaim}`;

	type MarkDeliveredEntry = {
		readonly claim: OutboxClaim;
		readonly wakeOrigin: boolean;
	};

	/**
	 * Settles each of `entries`, of distinct rows, as delivered, in one transaction: one UPDATE that locks their rows in
	 * sequence order on PostgreSQL, as a claim locks a recipient's rows, and changes those whose claim is still current,
	 * followed in the same transaction by the optional outcome hints for remote origin brokers (with NOWAIT on
	 * PostgreSQL so a contended hint log never fails the settlement) and the lookup of any unmatched rows (#6560, #6715,
	 * #6716).
	 */
	const markDeliveredTogether = (entries: readonly MarkDeliveredEntry[]): Promise<OutboxDeliveredResult[]> => {
		const wantsWake = entries.some(({ wakeOrigin }) => wakeOrigin);
		if (dialect !== "postgres") {
			const runSqlite = (wakes: boolean): Promise<OutboxDeliveredResult[]> => {
				const claims = entries.map(({ claim }) => claim);
				const write: SqliteStatement = {
					sql: `${claimsCte}
						UPDATE ${table} SET state = 'delivered', ${settled}, ${flip}
						WHERE ${lockedClaimsWhere}
						RETURNING ${columns}`,
					params: [claimTriples(claims), null],
				};
				return database.transaction(
					async (executor) => {
						const written = new Map(
							(await executor.all<OutboxRecord>(write.sql, ...write.params)).map((record) => [
								record.message_id,
								record,
							]),
						);
						const others = claims.filter((claim) => !written.has(claim.messageId));
						const found =
							others.length === 0
								? new Map<string, OutboxRecord>()
								: new Map(
										(
											await executor.all<OutboxRecord>(
												`SELECT ${columns} FROM ${table} WHERE ${messageIdIn(`SELECT value FROM ${jsonValues("?")}`)}`,
												JSON.stringify(others.map((claim) => claim.messageId)),
											)
										).map((record) => [record.message_id, record]),
									);
						const wokenOrigins = new Map<string, number>();
						if (wakes) {
							for (const { claim, wakeOrigin } of entries) {
								if (!wakeOrigin) continue;
								const delivered = written.get(claim.messageId);
								if (delivered === undefined || delivered.origin_broker_id === claim.claimantId) continue;
								const sequence = Number(delivered.sequence);
								const prev = wokenOrigins.get(delivered.origin_broker_id);
								if (prev === undefined || sequence > prev) wokenOrigins.set(delivered.origin_broker_id, sequence);
							}
							if (wokenOrigins.size > 0) {
								const notifications = database.notifications;
								const hintRows = [...wokenOrigins.entries()];
								const statements: SqliteStatement[] = [
									{
										sql: `INSERT INTO ${wakeups}(broker_id, reason, version, created_at)
											SELECT json_extract(value, '$[0]'), 'outcome',
												CAST(json_extract(value, '$[1]') AS ${types.int}), ${nowMs}
											FROM json_each(?)`,
										params: [JSON.stringify(hintRows)],
									},
									...(notifications === undefined
										? []
										: hintRows.flatMap(([brokerId]) => wakeUpNotices(notifications, wakeups, leases, brokerId))),
								];
								await (async () => {
									for (const { sql, params } of statements) await executor.run(sql, ...params);
								})().catch((cause: unknown) => {
									throw new OutboxWakeFailedError(cause);
								});
							}
						}
						return entries.map(({ claim, wakeOrigin }): OutboxDeliveredResult => {
							const delivered = written.get(claim.messageId);
							if (delivered !== undefined) {
								const woke =
									wakes &&
									wakeOrigin &&
									wokenOrigins.has(delivered.origin_broker_id) &&
									delivered.origin_broker_id !== claim.claimantId
										? delivered.origin_broker_id
										: undefined;
								return { status: "delivered", row: toRow(delivered), ...(woke === undefined ? {} : { woke }) };
							}
							const record = found.get(claim.messageId);
							if (record === undefined) return { status: "unknown" };
							if (isSettled(record)) return { status: "settled", row: toRow(record) };
							return { status: "stale" };
						});
					},
					{ ...fenced, leading: [write] },
				);
			};
			return wantsWake
				? runSqlite(true).catch((error) => {
						if (error instanceof OutboxWakeFailedError) return runSqlite(false);
						throw error;
					})
				: runSqlite(false);
		}
		const run = (wakes: boolean): Promise<OutboxDeliveredResult[]> => {
			// The claims go as one JSON parameter, so the statement's text is the same however many it settles: a server
			// that keeps prepared statements, and pg_stat_statements, see one statement, not one per count (#6560). Each
			// row is found by its key, then checked against its claim.
			const write: SqliteStatement = {
				sql: `WITH claims AS MATERIALIZED (
						SELECT c ->> 0 AS message_id, c ->> 1 AS claim_token, c ->> 2 AS claimant_id,
							(c ->> 3)::int AS wake
						FROM jsonb_array_elements(?::jsonb) AS c
					), updated AS (
						UPDATE ${table} SET state = 'delivered', ${settled}, ${flip}
						WHERE ${lockedClaimsWhere}
						RETURNING ${columns}
					), recorded AS MATERIALIZED (
						SELECT
							set_config('${SETTLE_UNMATCHED}', COALESCE((
								SELECT jsonb_agg(c.message_id)::text FROM claims c
								WHERE NOT EXISTS (SELECT 1 FROM updated u WHERE u.message_id = c.message_id)
							), ''), true) AS unmatched,
							set_config('${SETTLE_WAKE}', COALESCE((
								SELECT jsonb_agg(jsonb_build_array(origin_broker_id, max_sequence))::text
								FROM (
									SELECT u.origin_broker_id, MAX(u.sequence) AS max_sequence
									FROM updated u
									JOIN claims c ON c.message_id = u.message_id
									WHERE c.wake = 1 AND u.origin_broker_id <> c.claimant_id
									GROUP BY u.origin_broker_id
								) AS origins
							), ''), true) AS wake_hints
					)
					SELECT updated.*
					FROM recorded LEFT JOIN updated ON TRUE`,
				params: [
					JSON.stringify(
						entries.map(({ claim, wakeOrigin }) => [
							claim.messageId,
							claim.token,
							claim.claimantId,
							wakes && wakeOrigin ? 1 : 0,
						]),
					),
					null,
				],
			};
			// Locks the hint log without waiting and writes one outcome hint per distinct remote origin broker; a hint
			// log held locked by another session leaves the settlement intact without its hints (#6715).
			const writeHints: SqliteStatement = {
				sql: `DO $atomic_settle$ BEGIN
					IF COALESCE(current_setting('${SETTLE_WAKE}', true), '') <> '' THEN
						LOCK TABLE ${wakeups} IN ROW EXCLUSIVE MODE NOWAIT;
						INSERT INTO ${wakeups}(broker_id, reason, version, created_at)
							SELECT h ->> 0, 'outcome', (h ->> 1)::bigint, ${nowMs}
							FROM jsonb_array_elements(current_setting('${SETTLE_WAKE}', true)::jsonb) AS h;
						PERFORM set_config('${SETTLE_HINT}', 'written', true);
					END IF;
				EXCEPTION WHEN lock_not_available THEN NULL;
				END $atomic_settle$`,
				params: [],
			};
			const hintRead: SqliteStatement = {
				sql: `SELECT COALESCE(current_setting('${SETTLE_HINT}', true), '') AS written`,
				params: [],
			};
			const readOthers: SqliteStatement = {
				sql: `SELECT ${columns} FROM ${table}
					WHERE message_id = ANY(ARRAY(
						SELECT jsonb_array_elements_text(
							COALESCE(NULLIF(current_setting('${SETTLE_UNMATCHED}', true), ''), '[]')::jsonb
						)
					))`,
				params: [],
			};
			const leading = wakes ? [write, writeHints, hintRead, readOthers] : [write, readOthers];
			return database
				.transaction(
					async (executor) => {
						const written = new Map(
							(await executor.all<OutboxRecord>(write.sql, ...write.params))
								.filter((record) => record.message_id !== null)
								.map((record) => [record.message_id, record]),
						);
						let hintWritten = false;
						if (wakes) {
							await executor.run(writeHints.sql).catch((cause: unknown) => {
								throw new OutboxWakeFailedError(cause);
							});
							const hintRow = await executor.get<SqliteRow & { written: string }>(hintRead.sql);
							hintWritten = hintRow?.written === "written";
						}
						const found = new Map(
							(await executor.all<OutboxRecord>(readOthers.sql)).map((record) => [record.message_id, record]),
						);
						return entries.map(({ claim, wakeOrigin }): OutboxDeliveredResult => {
							const delivered = written.get(claim.messageId);
							if (delivered !== undefined) {
								const woke =
									hintWritten && wakeOrigin && delivered.origin_broker_id !== claim.claimantId
										? delivered.origin_broker_id
										: undefined;
								return { status: "delivered", row: toRow(delivered), ...(woke === undefined ? {} : { woke }) };
							}
							const record = found.get(claim.messageId);
							if (record === undefined) return { status: "unknown" };
							if (isSettled(record)) return { status: "settled", row: toRow(record) };
							return { status: "stale" };
						});
					},
					{ ...fenced, leading, leadingOnly: true },
				)
				.then((results) => {
					const notifications = database.notifications;
					if (notifications !== undefined) {
						const brokers = new Set<string>();
						for (const result of results)
							if (result.status === "delivered" && result.woke !== undefined) brokers.add(result.woke);
						for (const brokerId of brokers)
							for (const { sql, params } of wakeUpNotices(notifications, wakeups, leases, brokerId))
								void database.run(sql, ...params).catch(() => {});
					}
					return results;
				});
		};
		return wantsWake
			? run(true).catch((error) => {
					if (error instanceof OutboxWakeFailedError) return run(false);
					throw error;
				})
			: run(false);
	};

	/**
	 * Renews each of `claims` in one transaction: one UPDATE that matches each row against an exact `(message_id,
	 * claim_token, claimant_id)` triple, locks the rows in sequence order on PostgreSQL so it never waits in a cycle with
	 * claims or settlements, and updates only claims still current. On PostgreSQL the update, a gated follow-up read for
	 * misses, and the commit go in one round trip. Like `renewClaim`, its commit does not wait for the disk: the next
	 * renewal repeats one a server crash lost (#6560, #6712).
	 */
	const renewClaims = async (claims: readonly OutboxClaim[]): Promise<OutboxRenewClaimResult[]> => {
		const results: (OutboxRenewClaimResult | undefined)[] = claims.map((claim) =>
			claim.messageId.length === 0
				? invalid("empty-message-id")
				: claim.claimantId.length === 0
					? invalid("empty-claimant-id")
					: undefined,
		);
		const valid = claims.filter((_, index) => results[index] === undefined);
		if (valid.length === 0) return results as OutboxRenewClaimResult[];
		const key = (messageId: string, token: string, claimantId: string) =>
			JSON.stringify([messageId, token, claimantId]);
		const answer = (
			renewed: ReadonlySet<string>,
			found: ReadonlyMap<string, OutboxRecord>,
		): OutboxRenewClaimResult[] =>
			claims.map((claim, index): OutboxRenewClaimResult => {
				const checked = results[index];
				if (checked !== undefined) return checked;
				if (renewed.has(key(claim.messageId, claim.token, claim.claimantId))) return renewedAnswer();
				const record = found.get(claim.messageId);
				if (record === undefined) return { status: "unknown" };
				if (isSettled(record)) return { status: "settled", row: toRow(record) };
				return { status: "stale" };
			});
		if (dialect === "postgres") {
			const write: SqliteStatement = {
				sql: `${claimsCte}, renewed AS (
						UPDATE ${table} SET claim_renewed_at = ${nowMs}, ${flip}
						WHERE ${lockedClaimsWhere}
						RETURNING message_id, claim_token, claimant_id
					), gate AS MATERIALIZED (
						SELECT set_config('${RENEW_MISSES}', CASE WHEN (SELECT COUNT(*) FROM renewed) < CAST(? AS ${types.int}) THEN '1' ELSE '' END, true) AS misses
					)
					SELECT renewed.message_id, renewed.claim_token, renewed.claimant_id
					FROM gate LEFT JOIN renewed ON TRUE`,
				params: [claimTriples(valid), valid.length],
			};
			const readMisses: SqliteStatement = {
				sql: `SELECT ${columns} FROM ${table}
					WHERE current_setting('${RENEW_MISSES}', true) = '1'
						AND ${messageIdIn(`SELECT value FROM ${jsonValues("?")}`)}`,
				params: [JSON.stringify(valid.map((claim) => claim.messageId))],
			};
			return database.transaction(
				async (executor) => {
					const renewed = new Set<string>();
					for (const row of await executor.all<
						SqliteRow & { message_id: string | null; claim_token: string | null; claimant_id: string | null }
					>(write.sql, ...write.params))
						if (row.message_id !== null && row.claim_token !== null && row.claimant_id !== null)
							renewed.add(key(row.message_id, row.claim_token, row.claimant_id));
					const found = new Map(
						(await executor.all<OutboxRecord>(readMisses.sql, ...readMisses.params)).map((record) => [
							record.message_id,
							record,
						]),
					);
					return answer(renewed, found);
				},
				{ ...fenced, leading: [write, readMisses], leadingOnly: true, relaxedDurability: true },
			);
		}
		const write: SqliteStatement = {
			sql: `${claimsCte}
				UPDATE ${table} SET claim_renewed_at = ${nowMs}, ${flip}
				WHERE ${lockedClaimsWhere}
				RETURNING message_id, claim_token, claimant_id`,
			params: [claimTriples(valid)],
		};
		return database.transaction(
			async (executor) => {
				const renewed = new Set<string>();
				for (const row of await executor.all<
					SqliteRow & { message_id: string; claim_token: string; claimant_id: string }
				>(write.sql, ...write.params))
					renewed.add(key(row.message_id, row.claim_token, row.claimant_id));
				const others = valid.filter((claim) => !renewed.has(key(claim.messageId, claim.token, claim.claimantId)));
				const found =
					others.length === 0
						? new Map<string, OutboxRecord>()
						: new Map(
								(
									await executor.all<OutboxRecord>(
										`SELECT ${columns} FROM ${table} WHERE ${messageIdIn(`SELECT value FROM ${jsonValues("?")}`)}`,
										JSON.stringify(others.map((claim) => claim.messageId)),
									)
								).map((record) => [record.message_id, record]),
							);
				return answer(renewed, found);
			},
			{ ...fenced, leading: [write], relaxedDurability: true },
		);
	};

	const claimKey = (messageId: string, token: string, claimantId: string) =>
		JSON.stringify([messageId, token, claimantId]);
	const missColumns = `sequence, message_id, target_identity, origin_broker_id, digest,
		CASE WHEN state IN ('delivered', 'failed') THEN frame_json ELSE '' END AS frame_json,
		state, claim_attempts, claimant_id, claim_token, failure_reason,
		CASE WHEN claim_renewed_at IS NULL THEN NULL ELSE ${ageSince("claim_renewed_at")} END AS claim_age,
		CASE WHEN saving_at IS NULL THEN NULL ELSE ${ageSince("saving_at")} END AS saving_age`;
	const releaseAssignments = (unwritten: boolean) => {
		const attempts = unwritten ? `, claim_attempts = ${greatest("0", "claim_attempts - 1")}` : "";
		return `state = 'queued', claimant_id = NULL, claim_token = NULL, claim_renewed_at = NULL, saving_at = NULL${attempts}`;
	};

	/**
	 * Releases each of `claims` in one durable transaction, locking matching rows in sequence order as claims, renewals
	 * and settlements do so none waits for another in a cycle, and matching each row by its full `(message_id,
	 * claim_token, claimant_id)` tuple. On PostgreSQL, the update and conditional miss lookup go out together with
	 * `BEGIN` and `COMMIT` (`leadingOnly: true`), so releasing any number of claims takes one round trip (#6713).
	 */
	const releaseClaims = async (
		claims: readonly OutboxClaim[],
		releaseOptions?: { readonly unwritten?: boolean },
	): Promise<OutboxReleaseClaimResult[]> => {
		if (claims.length === 0) return [];
		const results: (OutboxReleaseClaimResult | undefined)[] = claims.map((claim) =>
			claim.messageId.length === 0
				? invalid("empty-message-id")
				: claim.claimantId.length === 0
					? invalid("empty-claimant-id")
					: undefined,
		);
		const valid: { readonly claim: OutboxClaim; readonly index: number }[] = [];
		claims.forEach((claim, index) => {
			if (results[index] === undefined) valid.push({ claim, index });
		});
		if (valid.length === 0) return results as OutboxReleaseClaimResult[];
		const assignments = releaseAssignments(releaseOptions?.unwritten === true);
		const classifyMiss = (record: OutboxRecord | undefined): OutboxReleaseClaimResult => {
			if (record === undefined) return { status: "unknown" };
			if (isSettled(record)) return { status: "settled", row: toRow(record) };
			return { status: "stale" };
		};
		if (dialect === "postgres") {
			const write: SqliteStatement = {
				sql: `${claimsCte}, released AS (
						UPDATE ${table} AS outbox SET ${assignments}, ${flipWriteMark("outbox")}
						FROM (SELECT DISTINCT message_id, claim_token, claimant_id FROM claims) AS matched
						WHERE outbox.message_id = ANY(ARRAY(
							SELECT message_id FROM ${table}
							WHERE state = 'claimed'
								AND ${messageIdIn("SELECT message_id FROM claims")}
								AND ${matchesClaim}
							ORDER BY sequence${lockClause("update")}
						))
							AND outbox.state = 'claimed'
							AND outbox.message_id = matched.message_id
							AND outbox.claim_token = matched.claim_token
							AND outbox.claimant_id = matched.claimant_id
						RETURNING outbox.message_id, matched.claim_token, matched.claimant_id
					), gate AS MATERIALIZED (
						SELECT set_config('${RELEASE_MISSES}', CASE WHEN (SELECT COUNT(*) FROM released) < CAST(? AS ${types.int}) THEN '1' ELSE '' END, true) AS misses
					)
					SELECT released.message_id, released.claim_token, released.claimant_id
					FROM gate LEFT JOIN released ON TRUE`,
				params: [claimTriples(valid.map(({ claim }) => claim)), valid.length],
			};
			const readMisses: SqliteStatement = {
				sql: `SELECT ${missColumns} FROM ${table}
					WHERE current_setting('${RELEASE_MISSES}', true) = '1'
						AND ${messageIdIn(`SELECT value FROM ${jsonValues("?")}`)}`,
				params: [JSON.stringify([...new Set(valid.map(({ claim }) => claim.messageId))])],
			};
			return database.transaction(
				async (executor) => {
					const releasedRows = await executor.all<
						SqliteRow & { message_id: string | null; claim_token: string | null; claimant_id: string | null }
					>(write.sql, ...write.params);
					const foundRows = await executor.all<OutboxRecord>(readMisses.sql, ...readMisses.params);
					const releasedKeys = new Set<string>();
					for (const row of releasedRows) {
						if (row.message_id !== null && row.claim_token !== null && row.claimant_id !== null) {
							releasedKeys.add(claimKey(row.message_id, row.claim_token, row.claimant_id));
						}
					}
					const found = new Map(foundRows.map((record) => [record.message_id, record]));
					return claims.map((claim, index): OutboxReleaseClaimResult => {
						const checked = results[index];
						if (checked !== undefined) return checked;
						if (releasedKeys.delete(claimKey(claim.messageId, claim.token, claim.claimantId))) {
							return { status: "released" };
						}
						return classifyMiss(found.get(claim.messageId));
					});
				},
				{ ...fenced, leading: [write, readMisses], leadingOnly: true },
			);
		}
		// SQLite: partition into distinct-messageId waves (a single wave for distinct inputs) inside one serialized
		// transaction so RETURNING message_id uniquely identifies the matched input entry even for duplicate message ids.
		const waves: { readonly claim: OutboxClaim; readonly index: number }[][] = [];
		for (const entry of valid) {
			let wave = waves.find((candidate) => !candidate.some((other) => other.claim.messageId === entry.claim.messageId));
			if (wave === undefined) {
				wave = [];
				waves.push(wave);
			}
			wave.push(entry);
		}
		const writeWave = (wave: readonly { readonly claim: OutboxClaim; readonly index: number }[]): SqliteStatement => ({
			sql: `${claimsCte}
				UPDATE ${table} SET ${assignments}, ${flip}
				WHERE ${lockedClaimsWhere}
				RETURNING message_id`,
			params: [claimTriples(wave.map(({ claim }) => claim))],
		});
		const firstWrite = writeWave(waves[0]!);
		return database.transaction(
			async (executor) => {
				const releasedIndices = new Set<number>();
				for (let waveIndex = 0; waveIndex < waves.length; waveIndex++) {
					const wave = waves[waveIndex]!;
					const write = waveIndex === 0 ? firstWrite : writeWave(wave);
					const rows = await executor.all<SqliteRow & { message_id: string }>(write.sql, ...write.params);
					const matchedIds = new Set(rows.map((row) => row.message_id));
					for (const { claim, index } of wave) {
						if (matchedIds.has(claim.messageId)) releasedIndices.add(index);
					}
				}
				const missedIds = [
					...new Set(valid.filter(({ index }) => !releasedIndices.has(index)).map(({ claim }) => claim.messageId)),
				];
				const found =
					missedIds.length === 0
						? new Map<string, OutboxRecord>()
						: new Map(
								(
									await executor.all<OutboxRecord>(
										`SELECT ${missColumns} FROM ${table} WHERE ${messageIdIn(`SELECT value FROM ${jsonValues("?")}`)}`,
										JSON.stringify(missedIds),
									)
								).map((record) => [record.message_id, record]),
							);
				return claims.map((claim, index): OutboxReleaseClaimResult => {
					const checked = results[index];
					if (checked !== undefined) return checked;
					if (releasedIndices.has(index)) return { status: "released" };
					return classifyMiss(found.get(claim.messageId));
				});
			},
			{ ...fenced, leading: [firstWrite] },
		);
	};

	/**
	 * The `markDelivered` calls waiting for the transaction that settles them, in the order they were made. Calls made
	 * while one transaction settles others go together in the next, sharing one transaction and its commit instead of
	 * running one transaction each: one transaction at a time, so each commits after every call made before it (#6560,
	 * #6716).
	 */
	const deliveries: {
		readonly claim: OutboxClaim;
		readonly wakeOrigin: boolean;
		readonly resolve: (result: OutboxDeliveredResult) => void;
		readonly reject: (error: unknown) => void;
	}[] = [];
	let delivering = false;
	const deliverQueued = async () => {
		// Calls made in the same turn as the first go with it.
		await undefined;
		while (deliveries.length > 0) {
			// The calls in order, up to one that names a row already in the batch: it goes in the next, so it finds the row as
			// the call before it left it.
			const rows = new Set<string>();
			let count = 0;
			while (
				count < deliveries.length &&
				count < MARK_DELIVERED_BATCH_MAX &&
				!rows.has(deliveries[count]!.claim.messageId)
			)
				rows.add(deliveries[count++]!.claim.messageId);
			const batch = deliveries.splice(0, count);
			try {
				const results = await markDeliveredTogether(
					batch.map(({ claim, wakeOrigin }) => ({ claim, wakeOrigin })),
				);
				batch.forEach(({ resolve }, index) => resolve(results[index]!));
			} catch (error) {
				for (const { reject } of batch) reject(error);
			}
		}
		delivering = false;
	};

	/**
	 * #4896: the recipient's undelivered rows and their frame bytes, read from `<table>_undelivered` alone. Only rows an
	 * older broker wrote, without `frame_bytes`, are measured from their frames.
	 */
	const sizedTotalsStatement = (targetIdentity: string): SqliteStatement => ({
		sql: `SELECT COUNT(*) AS row_count, COALESCE(SUM(frame_bytes), 0) AS byte_count, COUNT(*) - COUNT(frame_bytes) AS unsized
			FROM ${table} WHERE target_identity = ? AND ${UNDELIVERED}`,
		params: [targetIdentity],
	});
	const queuedTotals = async (executor: SqliteExecutor, targetIdentity: string) => {
		const totals = sizedTotalsStatement(targetIdentity);
		const sized = (await executor.get<{ row_count: SqliteValue; byte_count: SqliteValue; unsized: SqliteValue }>(
			totals.sql,
			...totals.params,
		))!;
		const unsized =
			Number(sized.unsized) === 0
				? 0
				: Number(
						(await executor.get<{ byte_count: SqliteValue }>(
							`SELECT COALESCE(SUM(LENGTH(frame_json)), 0) AS byte_count
							FROM ${table} WHERE target_identity = ? AND ${UNDELIVERED} AND frame_bytes IS NULL`,
							targetIdentity,
						))!.byte_count,
					);
		return { rows: Number(sized.row_count), bytes: Number(sized.byte_count) + unsized };
	};

	const enqueueIn = async (
		executor: SqliteExecutor,
		request: OutboxEnqueueRequest,
		guard?: OutboxEnqueueGuard,
	): Promise<OutboxEnqueueResult> => {
		if (request.targetIdentity.length === 0) return invalid("empty-target-identity");
		if (request.originBrokerId.length === 0) return invalid("empty-broker-id");
		const messageId = request.frame.message.id;
		if (messageId.length === 0) return invalid("empty-message-id");
		const frameJson = JSON.stringify(request.frame);
		const existing = await select(executor, messageId);
		if (existing !== undefined) {
			// A failure claim whose prior row failed before handoff was reopened by the terminal sweep; replace that
			// unreferenced failed row with a fresh monotonic sequence inside this transaction. If the ended route is
			// already claimed or settled (for example after a post-handoff failure), `claimRoute` throws
			// `RouteUnclaimableError` and rolls this delete back too.
			if (existing.state === "failed" && request.routeClaim?.kind === "failure") {
				await executor.run(
					`DELETE FROM ${table} WHERE message_id = ? AND state = 'failed'
					 AND NOT EXISTS (
						SELECT 1 FROM ${routes} r
						WHERE r.replied IN (${table}.sequence + 1, -(${table}.sequence + 1))
							AND r.reply_id = ${table}.message_id
					 )`,
					messageId,
				);
			} else {
				return existing.digest === request.digest
					? ({ status: "duplicate", row: toRow(existing) } as const)
					: ({ status: "conflict", messageId } as const);
			}
		}
		const frameBytes = Buffer.byteLength(frameJson);
		const queued = request.owed === true ? undefined : await queuedTotals(executor, request.targetIdentity);
		if (
			queued !== undefined &&
			(queued.rows >= OUTBOX_TARGET_MAX_ROWS || queued.bytes + frameBytes > OUTBOX_TARGET_MAX_BYTES)
		) {
			return { status: "full", limit: OUTBOX_TARGET_MAX_ROWS, byteLimit: OUTBOX_TARGET_MAX_BYTES } as const;
		}
		// Inserted only while the guard holds, and never over a row of the message that another recipient's send, in a
		// domain of its own, queued meanwhile: the unique message id makes that send's row, once it commits, the answer
		// (#6560). The guard's first write and the insert go out together.
		const condition = guard?.condition;
		const insert = `INSERT INTO ${table}(message_id, target_identity, origin_broker_id, digest, frame_json, state, queued_at,
				frame_bytes, ${WRITE_MARK})
			SELECT ?, ?, ?, ?, ?, 'queued', ${nowMs}, CAST(? AS ${types.int}), 1
			WHERE ${condition === undefined ? "1 = 1" : condition.sql}
			ON CONFLICT(message_id) DO NOTHING`;
		const values = [
			messageId,
			request.targetIdentity,
			request.originBrokerId,
			request.digest,
			frameJson,
			frameBytes,
			...(condition?.params ?? []),
		];
		const first = guard === undefined ? undefined : executor.run(guard.first.sql, ...guard.first.params);
		first?.catch(() => {});
		// The insert goes out behind the guard's write without waiting for its answer only on a pipelined transaction's
		// own handle, which sends calls in the order they are made; any other executor, a wrapper included, may run a
		// later call first, so the write is answered before the insert is made.
		if (finisherOf?.(executor) === undefined) await first;
		/** The answer of the insert, once the guard's write, sent before it, succeeded. */
		const after = async <T>(inserting: Promise<T>): Promise<T> => {
			inserting.catch(() => {});
			await first;
			return inserting;
		};
		/** Nothing was inserted: the message's row, which another send queued, or the guard's refusal. */
		const notInserted = async (): Promise<OutboxEnqueueResult> => {
			const queued = await select(executor, messageId);
			if (queued !== undefined && queued.digest === request.digest)
				return { status: "duplicate", row: toRow(queued) } as const;
			return { status: "conflict", messageId } as const;
		};
		if (request.wakeHostWithinMs === undefined) {
			// The row comes back from its insert, in the same round trip (#6560).
			const row = await after(executor.get<OutboxRecord>(`${insert} RETURNING ${columns}`, ...values));
			if (row === undefined) return notInserted();
			await claimRoute(executor, request, row);
			return { status: "inserted", row: toRow(row) } as const;
		}
		// #5607: the row comes back from its insert, with the broker holding the recipient's live presence, read in this
		// transaction: a presence lease committed before it is seen here; one committed after it was written after this row,
		// and the registration that wrote it looks for the row next. Only when there is one does a second statement write
		// its wake-up hint, in this transaction too. On PostgreSQL leases are acquired beside this transaction
		// (#6560), so the read locks the lease: an acquisition under way commits first and is seen, and a later one
		// waits for this row.
		const inserted = await after(
			executor.get<OutboxRecord & { readonly presence_holder: string | null }>(
				`${insert} RETURNING ${columns}, (
				SELECT presence.holder_id FROM ${leases} presence
				WHERE presence.kind = 'presence' AND presence.key = ? AND presence.holder_id IS NOT NULL
					AND ${greatest("0", `${nowMs} - presence.renewed_at`)} <= ?${lockClause("share")}
			) AS presence_holder`,
				...values,
				request.targetIdentity,
				request.wakeHostWithinMs,
			),
		);
		if (inserted === undefined) return notInserted();
		await claimRoute(executor, request, inserted);
		const host = inserted.presence_holder;
		if (host !== null) {
			const hint = async () => {
				// PostgreSQL: never wait behind another session's lock on the hint log; such a hint goes without. The hint
				// is a new row, so it needs no lock domain of its own (#6560): see `fencedPath("intercom-wakeup-hint")`.
				// Notified once it commits, as the wake-up bus's own hints are, so the host does not wait for its backup
				// poll (#6560); on Postgres the notifications go right behind the commit, outside it.
				const notifications = database.notifications;
				const statements: SqliteStatement[] = [
					...(dialect === "postgres" ? [{ sql: `LOCK TABLE ${wakeups} IN ROW EXCLUSIVE MODE NOWAIT`, params: [] }] : []),
					{
						sql: `INSERT INTO ${wakeups}(broker_id, reason, version, created_at, target_identity)
							VALUES (?, 'outbox', ?, ${nowMs}, ?)`,
						params: [host, Number(inserted.sequence), request.targetIdentity],
					},
					...(notifications === undefined ? [] : wakeUpNotices(notifications, wakeups, leases, host)),
				];
				// Together, in one round trip, on a pipelined transaction's own handle, which sends calls in the order they
				// are made: a lock refused aborts the transaction, so the insert after it fails too.
				if (finisherOf?.(executor) !== undefined)
					await Promise.all(statements.map(({ sql, params }) => executor.run(sql, ...params)));
				else for (const { sql, params } of statements) await executor.run(sql, ...params);
			};
			await hint().catch((cause: unknown) => {
				throw new OutboxWakeFailedError(cause);
			});
		}
		return { status: "inserted", row: toRow(inserted), ...(host === null ? {} : { woke: host }) } as const;
	};

	/**
	 * The reply's claim on its route, in the transaction that inserted its row `record`: a claim that changes no
	 * route throws `RouteUnclaimableError`, so the transaction, and the row, never commit.
	 */
	const claimRoute = async (executor: SqliteExecutor, request: OutboxEnqueueRequest, record: OutboxRecord) => {
		if (request.routeClaim === undefined) return;
		const claim = replyClaimStatement(routes, request.routeClaim, Number(record.sequence), request.frame.message.id);
		const { changes } = await executor.run(claim.sql, ...claim.params);
		if (Number(changes) !== 1) throw new RouteUnclaimableError();
	};

	const enqueueLeading = (request: OutboxEnqueueRequest): readonly SqliteStatement[] => [
		selectStatement(request.frame.message.id),
		...(request.owed === true ? [] : [sizedTotalsStatement(request.targetIdentity)]),
	];

	/**
	 * PostgreSQL: a send in statements that the database decides alone, sent together with the transaction's start and
	 * commit. The recipient's lock domain, taken with the start, is held while the server runs them and never across a
	 * round trip to the broker, so sends to one busy recipient wait for each other only that long. Under the lock, as
	 * `enqueueIn` and the guard decide it across round trips:
	 * 1. `decide` reads the message's row and reservation and the recipient's queue, and records in the transaction whether
	 *    the queue has room for the row, and whether the send's earlier reservation goes because it has not.
	 * 2. With a reservation, it is written only while no row of the message with another digest is queued, and either the
	 *    queue has room or the send's own row is queued already; a reservation of the message already there is left as it is.
	 * 3. The row is inserted only while the queue has room and the send's digest holds the reservation. For a recipient its
	 *    sender found offline (`wakeHostWithinMs`), the insert also reads, and locks shared, the recipient's live presence,
	 *    as `enqueueIn` does, and records the broker holding it.
	 * 4. With such a broker, a block locks the hint log without waiting and writes the hint, naming the broker and the row's
	 *    sequence, and records that it did: a hint log another session holds locked leaves the send without its hint, as
	 *    in `enqueueIn`, and fails nothing.
	 * 5. A read of whether it did.
	 * 6. A reservation the send wrote is deleted again when its row is not queued, and an earlier one when the queue was full.
	 * 7. The message's row is read, to answer a send whose row was not inserted.
	 * Each statement sees what every transaction that committed before it wrote, as each of `enqueueIn`'s does. The hint's
	 * notification goes out after the commit, so the transaction ends without waiting for it.
	 */
	const enqueueAtOnce = (
		request: OutboxEnqueueRequest,
		reservation?: OutboxReservation,
	): Promise<OutboxEnqueueResult> | undefined => {
		const messageId = request.frame.message.id;
		if (request.targetIdentity.length === 0 || request.originBrokerId.length === 0 || messageId.length === 0)
			return undefined;
		// A reply that claims its route takes `enqueueIn`'s transaction, where the claim joins the insert.
		if (request.routeClaim !== undefined) return undefined;
		const frameJson = JSON.stringify(request.frame);
		const frameBytes = Buffer.byteLength(frameJson);
		const queuedTotals =
			request.owed === true
				? { sql: "(SELECT 1) AS totals", params: [] as SqliteValue[] }
				: {
						sql: `(SELECT COUNT(*) AS row_count, COALESCE(SUM(frame_bytes), 0) + COALESCE((
								SELECT SUM(LENGTH(frame_json)) FROM ${table}
								WHERE target_identity = ? AND ${UNDELIVERED} AND frame_bytes IS NULL
							), 0) AS byte_count
							FROM ${table} WHERE target_identity = ? AND ${UNDELIVERED}) AS totals`,
						params: [request.targetIdentity, request.targetIdentity],
					};
		const room =
			request.owed === true
				? { sql: "1", params: [] as SqliteValue[] }
				: {
						sql: "CASE WHEN totals.row_count < ? AND totals.byte_count + ? <= ? THEN 1 ELSE 0 END",
						params: [OUTBOX_TARGET_MAX_ROWS, frameBytes, OUTBOX_TARGET_MAX_BYTES],
					};
		const holder = reservation?.holder ?? { sql: "SELECT CAST(NULL AS TEXT)", params: [] };
		const decide: SqliteStatement = {
			sql: `SELECT decided.room, decided.queued_digest, decided.reserved_digest,
				set_config('${SEND_ROOM}', CASE WHEN decided.room = 1 THEN 'room' ELSE 'full' END, true) AS room_gate,
				set_config('${SEND_FORGET}', CASE WHEN decided.room = 0 AND decided.queued_digest IS NULL
					AND decided.reserved_digest = ? THEN 'earlier' ELSE '' END, true) AS forget_gate
			FROM (
				SELECT ${room.sql} AS room, (SELECT digest FROM ${table} WHERE message_id = ?) AS queued_digest,
					(${holder.sql}) AS reserved_digest
				FROM ${queuedTotals.sql}
			) AS decided`,
			params: [reservation?.digest ?? null, ...room.params, messageId, ...holder.params, ...queuedTotals.params],
		};
		const hasRoom = `current_setting('${SEND_ROOM}', true) = 'room'`;
		const reserve = reservation?.reserveWhere(
			{
				sql: `NOT EXISTS (SELECT 1 FROM ${table} WHERE message_id = ? AND digest <> ?)
					AND (${hasRoom} OR EXISTS (SELECT 1 FROM ${table} WHERE message_id = ? AND digest = ?))`,
				params: [messageId, request.digest, messageId, request.digest],
			},
			`set_config('${SEND_FORGET}', 'new', true) AS reserved`,
		);
		const held = reservation?.held ?? { sql: "1 = 1", params: [] };
		const wakes = request.wakeHostWithinMs !== undefined;
		// #5607: read in this transaction, under the row's insert, as `enqueueIn` reads it: see there.
		const presence = wakes
			? {
					sql: `, set_config('${SEND_WAKE}', COALESCE((
						SELECT presence.holder_id FROM ${leases} presence
						WHERE presence.kind = 'presence' AND presence.key = ? AND presence.holder_id IS NOT NULL
							AND ${greatest("0", `${nowMs} - presence.renewed_at`)} <= ?${lockClause("share")}
					), ''), true) AS presence_holder, set_config('${SEND_WAKE_VERSION}', CAST(sequence AS TEXT), true) AS hint_version,
						set_config('${SEND_WAKE_TARGET}', target_identity, true) AS hint_target`,
					params: [request.targetIdentity, request.wakeHostWithinMs!] as SqliteValue[],
				}
			: { sql: "", params: [] as SqliteValue[] };
		const insert: SqliteStatement = {
			sql: `INSERT INTO ${table}(message_id, target_identity, origin_broker_id, digest, frame_json, state, queued_at,
					frame_bytes, ${WRITE_MARK})
				SELECT ?, ?, ?, ?, ?, 'queued', ${nowMs}, CAST(? AS ${types.int}), 1
				WHERE ${hasRoom} AND ${held.sql}
				ON CONFLICT(message_id) DO NOTHING
				RETURNING ${columns}${presence.sql}`,
			params: [
				messageId,
				request.targetIdentity,
				request.originBrokerId,
				request.digest,
				frameJson,
				frameBytes,
				...held.params,
				...presence.params,
			],
		};
		const woken = `COALESCE(current_setting('${SEND_WAKE}', true), '')`;
		// Locks the hint log and writes the hint only with such a broker, and never waits behind another session's lock on
		// the log: such a send goes without its hint (#5607). A hint is a new row, so it needs no lock domain of its own
		// (#6560): see `fencedPath("intercom-wakeup-hint")`. Even an insert of no row would wait for the log's lock, so the
		// insert is made in the block, only once the lock is held.
		const writeHint: SqliteStatement = {
			sql: `DO $atomic_send$ BEGIN
				IF ${woken} <> '' THEN
					LOCK TABLE ${wakeups} IN ROW EXCLUSIVE MODE NOWAIT;
					INSERT INTO ${wakeups}(broker_id, reason, version, created_at, target_identity)
						VALUES (${woken}, 'outbox', CAST(current_setting('${SEND_WAKE_VERSION}') AS BIGINT), ${nowMs},
							current_setting('${SEND_WAKE_TARGET}'));
					PERFORM set_config('${SEND_HINT}', 'written', true);
				END IF;
			EXCEPTION WHEN lock_not_available THEN NULL;
			END $atomic_send$`,
			params: [],
		};
		const hint: SqliteStatement = {
			sql: `SELECT ${woken} AS broker_id WHERE COALESCE(current_setting('${SEND_HINT}', true), '') = 'written'`,
			params: [],
		};
		const forget = reservation?.forgetWhere({
			sql: `current_setting('${SEND_FORGET}', true) = 'earlier' OR (current_setting('${SEND_FORGET}', true) = 'new'
				AND NOT EXISTS (SELECT 1 FROM ${table} WHERE message_id = ? AND digest = ?))`,
			params: [messageId, request.digest],
		});
		const queued = selectStatement(messageId);
		const leading = [
			decide,
			...(reserve === undefined ? [] : [reserve]),
			insert,
			...(wakes ? [writeHint, hint] : []),
			...(forget === undefined ? [] : [forget]),
			queued,
		];
		const answer = async (executor: SqliteExecutor): Promise<OutboxEnqueueResult> => {
			// In the order of `leading`, each answered with the transaction's start: no call waits for a round trip.
			const decided = (await executor.get<SqliteRow & { room: SqliteValue; reserved_digest: string | null }>(
				decide.sql,
				...decide.params,
			))!;
			if (reserve !== undefined) await executor.all(reserve.sql, ...reserve.params);
			const row = await executor.get<OutboxRecord>(insert.sql, ...insert.params);
			let woke: string | undefined;
			if (wakes) {
				// A database that cannot run the block (no PL/pgSQL for this role) writes the send again without its hint.
				await executor.run(writeHint.sql).catch((cause: unknown) => {
					throw new OutboxWakeFailedError(cause);
				});
				woke = (await executor.get<SqliteRow & { broker_id: string }>(hint.sql, ...hint.params))?.broker_id;
			}
			if (forget !== undefined) await executor.run(forget.sql, ...forget.params);
			const found = await executor.get<OutboxRecord>(queued.sql, ...queued.params);
			if (row !== undefined)
				return { status: "inserted", row: toRow(row), ...(woke === undefined ? {} : { woke }) } as const;
			// Another digest held the message's reservation: the send is refused, as before it wrote anything.
			if (decided.reserved_digest !== null && decided.reserved_digest !== reservation?.digest)
				return { status: "conflict", messageId };
			if (found !== undefined)
				return found.digest === request.digest
					? { status: "duplicate", row: toRow(found) }
					: { status: "conflict", messageId };
			if (Number(decided.room) === 0)
				return { status: "full", limit: OUTBOX_TARGET_MAX_ROWS, byteLimit: OUTBOX_TARGET_MAX_BYTES };
			return { status: "conflict", messageId };
		};
		return database
			.transaction(answer, {
				...recipientTransaction(database, options.prefix, request.targetIdentity),
				leading,
				leadingOnly: true,
			})
			.then((result) => {
				// Notified once the hint committed, on the host's own channel (and the shared one only for a host of an
				// earlier release), as the wake-up bus's own hints are, so the host does not wait for its backup poll
				// (#6560); the hint is there for its poll if a notification is lost.
				const notifications = database.notifications;
				if (result.status === "inserted" && result.woke !== undefined && notifications !== undefined) {
					const notices = wakeUpNotices(notifications, wakeups, leases, result.woke);
					if (notifications.send !== undefined) void notifications.send(notices).catch(() => {});
					else for (const { sql, params } of notices) void database.run(sql, ...params).catch(() => {});
				}
				return result;
			});
	};

	const enqueueAtOnceIfPostgres = (request: OutboxEnqueueRequest, reservation?: OutboxReservation) =>
		dialect === "postgres" ? enqueueAtOnce(request, reservation) : undefined;

	return {
		enqueueIn,
		enqueueLeading,
		...(dialect === "postgres" ? { enqueueAtOnce } : {}),
		async enqueue(request) {
			if (request.targetIdentity.length === 0) return invalid("empty-target-identity");
			if (request.originBrokerId.length === 0) return invalid("empty-broker-id");
			if (request.frame.message.id.length === 0) return invalid("empty-message-id");
			return withoutFailedWake(request, (attempt) =>
				enqueueAtOnceIfPostgres(attempt) ??
				unclaimableAsResult(
					database.transaction((executor) => enqueueIn(executor, attempt), {
						...recipientTransaction(database, options.prefix, attempt.targetIdentity),
						leading: enqueueLeading(attempt),
					}),
				),
			);
		},

		async claim(request) {
			if (request.claimantId.length === 0) return invalid("empty-claimant-id");
			if (request.targetIdentity.length === 0) return invalid("empty-target-identity");
			const { claimantId, targetIdentity, staleAfterMs } = request;
			// Each row's token: this claim's, with the row's sequence, so every claimed row has a token of its own.
			const token = randomUUID();
			const claimed = (records: readonly OutboxRecord[]): OutboxClaimResult => ({
				status: "claimed",
				rows: [...records]
					.sort((first, second) => Number(first.sequence) - Number(second.sequence))
					.map((record) => {
						const row = toRow(record);
						const claim = { messageId: row.messageId, claimantId, token: String(record.claim_token), attempt: row.claimAttempts };
						return { row, claim };
					}),
			});
			const claiming = `state = 'claimed', claim_attempts = claim_attempts + 1, claimant_id = ?,
				claim_token = ? || ':' || CAST(sequence AS TEXT), claim_renewed_at = ${nowMs}, saving_at = NULL`;
			if (dialect === "postgres") {
				// A read and one claim statement, sent with the transaction's start and its commit: one round trip whether or not
				// there is anything to claim (#6560). The claim statement locks the recipient's undelivered rows in sequence order, as every write of several rows
				// locks them, and reads them in their newest versions, so a renewal or settlement of one waits for this claim, or
				// this claim for it. It does not skip a locked row (SKIP LOCKED): an earlier row passed over could be handed out
				// after a later one, and another claimant's live claim would go unseen. Another claimant's live claim holds
				// every row; otherwise each row not live is claimed, and the claimant's own live claims stay in flight.
				// The recipient's claims take turns: the lock domain `<outbox>_claims:<recipient>` is taken before the statement
				// takes its snapshot. The statement sees only rows its snapshot holds, so without it a claim made meanwhile of a
				// row queued meanwhile went unseen: this claim could take over a claimant's older row it was late to renew while
				// that claimant held a newer one, and two brokers would hand out one recipient's messages at once, the newer
				// possibly first. Sends, settlements and other recipients' claims do not take it.
				// Only a recipient with undelivered rows needs the lock. A read sent first, `waiting`, takes it, with the
				// database's lock shared, only when it finds such a row, so the common empty poll takes no lock at all. The read
				// records what it found in a setting of the transaction, and the claim statement locks and claims rows only when
				// the read found some: every claim acts under the lock, with a snapshot taken after it. A row queued after the
				// read waits for the next claim, which its send's wake-up hint brings. An older driver takes the locks with the
				// transaction's start instead, which is just as correct.
				// While it waits for the locks, `waiting` holds the table's share lock. A broker that adds a column to the table
				// under the database's lock at that moment ends one of the two with a deadlock error; a claim that fails so is
				// taken again at the next scan, as after any failed claim.
				const waiting: SqliteStatement = {
					sql: `SELECT set_config('${CLAIM_GATE}', 'locked', true) AS waiting
						WHERE EXISTS (SELECT 1 FROM ${table} WHERE target_identity = ? AND ${UNDELIVERED})`,
					params: [targetIdentity],
				};
				const statement: SqliteStatement = {
					sql: `WITH locked AS MATERIALIZED (
						SELECT message_id, sequence, state, claimant_id, claim_renewed_at FROM ${table}
						WHERE target_identity = ? AND ${UNDELIVERED}
							AND current_setting('${CLAIM_GATE}', true) = 'locked'
						ORDER BY sequence${lockClause("update")}
					), live AS MATERIALIZED (
						SELECT message_id, sequence, claimant_id FROM locked
						WHERE state = 'claimed' AND claim_renewed_at IS NOT NULL AND ${ageSince("claim_renewed_at")} <= ?
					), holder AS MATERIALIZED (
						SELECT claimant_id FROM live WHERE claimant_id <> ? ORDER BY sequence LIMIT 1
					), claimed AS (
						UPDATE ${table} SET ${claiming}, ${flip}
						WHERE message_id IN (SELECT message_id FROM locked)
							AND message_id NOT IN (SELECT message_id FROM live)
							AND NOT EXISTS (SELECT 1 FROM holder)
						RETURNING ${columns}
					)
					SELECT claimed.*, (SELECT claimant_id FROM holder) AS holder
					FROM (SELECT 1) AS answer LEFT JOIN claimed ON TRUE`,
					params: [targetIdentity, staleAfterMs, claimantId, claimantId, token],
				};
				return database.transaction(
					async (executor) => {
						await executor.all(waiting.sql, ...waiting.params);
						const records = await executor.all<OutboxRecord & { readonly holder: string | null }>(
							statement.sql,
							...statement.params,
						);
						const holder = records[0]?.holder ?? null;
						if (holder !== null) return { status: "held", claimantId: holder } as const;
						return claimed(records.filter((record) => record.message_id !== null));
					},
					{
						...RETRY_UNAPPLIED,
						concurrency: { kind: "serial", domain: `${table}_claims:${targetIdentity}` },
						leading: [waiting, statement],
						leadingOnly: true,
						lockIfLeadingFinds: true,
					},
				);
			}
			// SQLite: a write statement takes the database's write lock even when it changes nothing, so a read
			// decides first, without it, whether there is anything to claim: empty scans (such as fan-out wake-up polls across
			// idle sessions) cost one read. Linearizable: if a row commits after this snapshot, its enqueue writes a new
			// wake-up hint. The same read answers a claim another claimant holds, or one of only the claimant's own rows in
			// flight. Otherwise one statement claims the rows, deciding again on what it changes (#6560).
			const live = (alias: string) =>
				`${alias}.state = 'claimed' AND ${alias}.claim_renewed_at IS NOT NULL
				AND ${ageSince(`${alias}.claim_renewed_at`)} <= ?`;
			const heldBy = `SELECT live.claimant_id FROM ${table} live
				WHERE live.target_identity = ? AND ${live("live")} AND live.claimant_id <> ?`;
			const probe = () =>
				database.get<{ holder: string | null; claimable: SqliteValue }>(
					`SELECT (${heldBy} ORDER BY live.sequence LIMIT 1) AS holder, EXISTS (
						SELECT 1 FROM ${table} pending WHERE pending.target_identity = ?
						AND pending.${UNDELIVERED} AND NOT (${live("pending")})
					) AS claimable`,
					targetIdentity,
					staleAfterMs,
					claimantId,
					targetIdentity,
					staleAfterMs,
				);
			const found = await probe();
			if (found !== undefined && found.holder !== null) return { status: "held", claimantId: found.holder } as const;
			if (Number(found?.claimable ?? 0) === 0) return { status: "claimed", rows: [] } as const;
			const records = await database.all<OutboxRecord>(
				`UPDATE ${table} SET ${claiming}, ${flip}
				WHERE target_identity = ? AND ${UNDELIVERED} AND NOT (${live(table)}) AND NOT EXISTS (${heldBy})
				RETURNING ${columns}`,
				claimantId,
				token,
				targetIdentity,
				staleAfterMs,
				targetIdentity,
				staleAfterMs,
				claimantId,
			);
			if (records.length > 0) return claimed(records);
			// Another claimant took the rows since the read, or they were settled: only then is the holder read again.
			const again = await probe();
			return again !== undefined && again.holder !== null
				? ({ status: "held", claimantId: again.holder } as const)
				: ({ status: "claimed", rows: [] } as const);
		},

		renewClaim(claim) {
			// Its claimant renews again within the renewal interval, far inside the claim's staleness limit: a renewal lost
			// in a crash of the database server leaves the claim a renewal older and still current, so its commit does not
			// wait for the disk.
			return withClaim(claim, `claim_renewed_at = ${nowMs}`, [], renewedAnswer, true);
		},

		renewClaims,

		reportSaving(claim) {
			return withClaim(claim, `saving_at = ${nowMs}`, [], () => ({ status: "renewed" }) as const);
		},

		releaseClaim(claim, options) {
			return withClaim(
				claim,
				releaseAssignments(options?.unwritten === true),
				[],
				() => ({ status: "released" }) as const,
			);
		},

		releaseClaims,

		async releaseClaimsOf(claimantId) {
			// Its rows locked in sequence order, as a claim locks them, so the two never wait for each other (#6560).
			const { changes } = await database.run(
				`UPDATE ${table} SET state = 'queued', claimant_id = NULL, claim_token = NULL, claim_renewed_at = NULL,
					saving_at = NULL, ${flip}
				WHERE message_id IN (
					SELECT message_id FROM ${table} WHERE state = 'claimed' AND claimant_id = ?
					ORDER BY sequence${lockClause("update")}
				)`,
				claimantId,
			);
			return changes;
		},

		markDelivered(claim, options) {
			if (claim.messageId.length === 0) return Promise.resolve(invalid("empty-message-id"));
			if (claim.claimantId.length === 0) return Promise.resolve(invalid("empty-claimant-id"));
			const wakeOrigin = options?.wakeOrigin === true;
			return new Promise<OutboxDeliveredResult>((resolve, reject) => {
				deliveries.push({ claim, wakeOrigin, resolve, reject });
				if (delivering) return;
				delivering = true;
				void deliverQueued();
			});
		},

		markFailed(claim, reason) {
			return withClaim(claim, `state = 'failed', ${settled}`, [JSON.stringify(reason)], (written) => ({
				status: "failed" as const,
				row: toRow(written),
			}));
		},

		async read(messageId) {
			if (messageId.length === 0) return invalid("empty-message-id");
			const record = await select(database, messageId);
			return record === undefined ? { status: "missing" } : { status: "found", row: toRow(record) };
		},

		async listUndelivered(targetIdentity, limit) {
			if (targetIdentity.length === 0) return invalid("empty-target-identity");
			return { status: "listed", rows: (await undelivered(database, targetIdentity, limit)).map(toRow) };
		},

		async withUndelivered(targetIdentities) {
			if (targetIdentities.length === 0) return new Set<string>();
			// One lookup of `<outbox>_undelivered` per recipient, its ids as one JSON parameter, so the text is the same however
			// many there are. No lock, and no row or frame read (#6560).
			const found = await database.all<SqliteRow & { readonly target_identity: string }>(
				`SELECT value AS target_identity FROM ${jsonValues("?")}
				WHERE EXISTS (SELECT 1 FROM ${table} WHERE target_identity = value AND ${UNDELIVERED})`,
				JSON.stringify(targetIdentities),
			);
			return new Set(found.map((row) => row.target_identity));
		},

		async undeliveredPosition(targetIdentity, messageId) {
			if (targetIdentity.length === 0) return invalid("empty-target-identity");
			if (messageId.length === 0) return invalid("empty-message-id");
			// Counted on `<outbox>_undelivered`: no row, and no frame, is read.
			const counted = await database.get<{ position: SqliteValue }>(
				`SELECT COUNT(*) AS position FROM ${table}
				WHERE target_identity = ? AND ${UNDELIVERED} AND sequence <= (
					SELECT sequence FROM ${table} WHERE message_id = ? AND target_identity = ? AND ${UNDELIVERED}
				)`,
				targetIdentity,
				messageId,
				targetIdentity,
			);
			const position = Number(counted?.position ?? 0);
			return position === 0 ? { status: "missing" } : { status: "positioned", position };
		},

		async prune(settledOlderThanMs, queuedOlderThanMs) {
			// Each age compared as `column < now - age`, so an index on the column answers it.
			const now = storeNow(database);
			if (queuedOlderThanMs !== undefined) {
				// Every recipient's rows, each locked in sequence order and decided on in its newest version, as a claim
				// locks them: a renewal that commits first keeps its row, and expiry waits for no lock domain (#6560). PostgreSQL
				// takes the locked rows' ids as one array, so the update finds each by its key rather than joining the table.
				const lockedWhere = (where: string) => {
					const locked = `SELECT message_id FROM ${table} WHERE ${where} ORDER BY sequence${lockClause("update")}`;
					return dialect === "postgres" ? `message_id = ANY(ARRAY(${locked}))` : `message_id IN (${locked})`;
				};
				await database.transaction(async (executor) => {
					// A row an older broker queued has no time: its retention starts now.
					await executor.run(
						`UPDATE ${table} SET queued_at = ${nowMs}, ${flip} WHERE ${lockedWhere(`queued_at IS NULL AND ${UNDELIVERED}`)}`,
					);
					await executor.run(
						`UPDATE ${table} SET state = 'failed', ${settled}, ${flip}
						WHERE ${lockedWhere(
							`${UNDELIVERED} AND queued_at < ${now} - ?
							AND (claim_renewed_at IS NULL OR claim_renewed_at < ${now} - ?)`,
						)}`,
						JSON.stringify(OUTBOX_EXPIRED_REASON),
						queuedOlderThanMs,
						OUTBOX_CLAIM_STALE_AFTER_MS,
					);
				}, fenced);
			}
			// Oldest first, from `<outbox>_settled`, in batches.
			// Never prune a terminal row whose sequence is still referenced by an unsettled reply route claim, so
			// `settleTerminalClaims` always retains the durable outcome needed to settle or reopen the route.
			const routesProbe = dialectOf(database).tableExists(routes);
			const routesExist = (await database.get(routesProbe.sql, ...routesProbe.params)) !== undefined;
			const unreferenced = routesExist
				? ` AND NOT EXISTS (
					SELECT 1 FROM ${routes} r
					WHERE r.replied IN (${table}.sequence + 1, -(${table}.sequence + 1))
						AND r.reply_id = ${table}.message_id
				)`
				: "";
			return deleteInBatches(database, {
				table,
				key: "sequence",
				where: `${SETTLED} AND settled_at < ${now} - ?${unreferenced}`,
				params: [settledOlderThanMs],
				orderBy: "settled_at",
			});
		},
	};
}
