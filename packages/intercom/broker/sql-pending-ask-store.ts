import {
	dialectOf,
	fencedPath,
	type SqliteExecutor,
	type SqliteRow,
	type SqliteStatement,
	type StorageDialect,
	type StorageDialectName,
	storageMigrationTable,
	validateStoragePrefix,
} from "@bastani/atomic/storage";
import type {
	IntercomBrokerStateOptions,
	InvalidStateInput,
	PendingAsk,
	HeldReplyClaim,
	PendingAskClearResult,
	PendingAskListResult,
	PendingAskMarkResult,
	PendingAskMatchResult,
	PendingAskPark,
	PendingAskParkResult,
	PendingAskPruneResult,
	PendingAskRebindResult,
	PendingAskRecordResult,
	PendingAskStore,
	PendingAskSweepClaimsResult,
	PendingAskTakeResult,
	ReplyHandoffResult,
	ReplyRoute,
	ReplyRouteClaimRequest,
	StateStoreInvalidReason,
} from "./multinode-state-store.js";
import {
	BROKER_LEASE_STALE_AFTER_MS,
	LOST_SWEEP_MAINTENANCE,
	LOST_SWEEP_STALE_AFTER_MS,
	OUTBOX_CLAIM_STALE_AFTER_MS,
	replyClaimValue,
	SETTLED_ASK_RETENTION_MS,
} from "./multinode-state-store.js";
import { addMissingColumns } from "./sql-add-column.js";
import { storeNow } from "./sql-retention.js";
import { UPGRADED_STORAGE_MESSAGE } from "./sql-write-fence.js";
import {
	brokerSchemaCurrent,
	ensureBrokerSchema,
	queueBrokerSqliteSetup,
	RETRY_UNAPPLIED,
	refuseUnlessOwner,
	withBrokerSchemaCatalog,
} from "./sql-schema.js";

type AskRow = SqliteRow & { sender_session_id: string; target_session_id: string; message_id: string };

const toAsk = (row: AskRow): PendingAsk => ({
	senderSessionId: row.sender_session_id,
	targetSessionId: row.target_session_id,
	messageId: row.message_id,
});

type OrderedAskRow = AskRow & { order: number | bigint };

/** Rows a write returned, which come back in no particular order, in insertion order. */
const inOrder = (rows: readonly OrderedAskRow[]): OrderedAskRow[] =>
	[...rows].sort((left, right) => Number(left.order) - Number(right.order));

const invalid = (reason: StateStoreInvalidReason): InvalidStateInput => ({ status: "invalid", reason });

function invalidAsk(ask: PendingAsk): InvalidStateInput | undefined {
	if (ask.senderSessionId.length === 0 || ask.targetSessionId.length === 0) return invalid("empty-session-id");
	return ask.messageId.length === 0 ? invalid("empty-message-id") : undefined;
}

function invalidPark(park: PendingAskPark): InvalidStateInput | undefined {
	if (park.ownerSessionId.length === 0) return invalid("empty-session-id");
	return park.reservationKey.length === 0 ? invalid("empty-reservation-key") : undefined;
}

function invalidRoute(route: ReplyRoute): InvalidStateInput | undefined {
	if (route.replySenderSessionId.length === 0 || route.replyTargetSessionId.length === 0) {
		return invalid("empty-session-id");
	}
	return route.replyTo.length === 0 ? invalid("empty-message-id") : undefined;
}

/** S3: `PendingAskStore` on the shared storage adapter's database, table `<prefix>intercom_pending_asks`. */
export function openSqlPendingAskStore(options: IntercomBrokerStateOptions): Promise<PendingAskStore> {
	// Its schema checks answer from one read of the catalog, shared with an open around it: a current schema costs
	// no transaction and no lock, also when the store is opened on its own (#6560).
	return withBrokerSchemaCatalog(options.database, options.prefix, () => openPendingAskStoreInCatalog(options));
}

async function openPendingAskStoreInCatalog({
	database,
	prefix,
}: IntercomBrokerStateOptions): Promise<PendingAskStore> {
	const dialect = dialectOf(database);
	const { name, types, nowMs } = dialect;
	const storagePrefix = validateStoragePrefix(prefix, name);
	/** The routes of earlier releases, which upgraded brokers retire (`retireLegacyRoutes`) and never use again. */
	const legacy = `${storagePrefix}intercom_pending_asks`;
	const legacySettled = `${storagePrefix}intercom_settled_asks`;
	const table = `${storagePrefix}intercom_reply_routes`;
	/**
	 * Its transactions read and write this table and the settled asks alone, which no other store touches, so they
	 * exclude one another, not every writer of the database (#6560). A reply's claim is written beside them, in
	 * the transaction that queues the reply (`replyClaimStatement`), and a handoff in one statement (`beginHandoff`);
	 * every write here that a claim could race re-checks `replied` in its own statement.
	 */
	const serial = { ...RETRY_UNAPPLIED, concurrency: { kind: "serial", domain: table } } as const;
	await ensureBrokerSchema(database, prefix, "pending-asks", (tx) =>
		tx.exec(`
			CREATE TABLE IF NOT EXISTS ${legacy}(
				"order" ${types.serialKey},
				sender_session_id TEXT NOT NULL,
				target_session_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				UNIQUE(sender_session_id, target_session_id, message_id)
			);
			CREATE INDEX IF NOT EXISTS ${legacy}_target ON ${legacy}(target_session_id, "order");
		`),
	);
	// #4386: added later; a table from an older broker gets the columns, and an older broker ignores them.
	// #4992: `replied` is set once a reply to the ask is queued; an older broker ignores it.
	// #4992: `ended_at` is set, by store clock, once the target ended and its askers are owed a failure.
	await addMissingColumns(database, legacy, {
		park_owner: types.text,
		park_key: types.text,
		replied: types.int,
		ended_at: types.int,
	});
	/** The database clock, read once per statement: a column compared with it is answered by its index. */
	const now = storeNow(database);
	await ensureBrokerSchema(database, prefix, "settled-asks", (tx) =>
		tx.exec(`
			CREATE TABLE IF NOT EXISTS ${legacySettled}(
				sender_session_id TEXT NOT NULL,
				target_session_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				settled_at ${types.int} NOT NULL,
				PRIMARY KEY(sender_session_id, target_session_id, message_id)
			);
			CREATE INDEX IF NOT EXISTS ${legacySettled}_at ON ${legacySettled}(settled_at);
		`),
	);
	// #4997: asks answered or failed, remembered so a stopped broker's copy of one is not recorded again.
	const settled = `${storagePrefix}intercom_reply_settled`;
	// The route tables and the cutover that retires the legacy ones are the owner's to set up, each step in a transaction
	// of its own with its ledger record, so a migrate that stopped part way finishes when it runs again. Until both are
	// recorded, a role that does not own the legacy tables is refused before it sends any DDL or `LOCK TABLE` (#8016).
	if (
		dialect.name === "postgres" &&
		!((await brokerSchemaCurrent(database, prefix, "reply-routes")) &&
			(await brokerSchemaCurrent(database, prefix, "reply-routes-cutover")))
	)
		await refuseUnlessOwner(dialect, database, legacy, legacySettled);
	await ensureBrokerSchema(database, prefix, "reply-routes", (tx) => tx.exec(replyRoutesSchema(dialect, table, settled)));
	// Added after `intercom_reply_routes`: tables opened by earlier commits get `held_at` before cutover/sweep run,
	// conservatively starting the staleness window for any pre-existing `replied = 1` held rows in the same write.
	await addMissingColumns(
		database,
		table,
		{ held_at: types.int },
		`UPDATE ${table} SET held_at = ${nowMs} WHERE replied = 1 AND reply_id IS NULL AND held_at IS NULL`,
	);
	// One script, run once: on SQLite it joins the open's single write transaction as the other setups do (#6709).
	const outboxTable = `${storagePrefix}intercom_outbox`;
	const knownTable = `${storagePrefix}intercom_known_sessions`;
	const cutover = (present: (table: string) => boolean) =>
		retireLegacyRoutes(dialect, {
			legacy,
			legacySettled,
			routes: table,
			settled,
			...(present(outboxTable) ? { outbox: outboxTable } : {}),
			...(present(knownTable) ? { known: knownTable } : {}),
		});
	if (
		!(await brokerSchemaCurrent(database, prefix, "reply-routes-cutover")) &&
		!queueBrokerSqliteSetup(database, prefix ?? "", {
			stamp: { ledger: storageMigrationTable(prefix), domain: "intercom-reply-routes-cutover", revision: 1 },
			run: (ctx) => ctx.enqueue(cutover((name) => ctx.tableExisted(name) || ctx.createdTable(name))),
		})
	)
		await ensureBrokerSchema(database, prefix, "reply-routes-cutover", async (tx) => {
			const found = new Set<string>();
			for (const name of [outboxTable, knownTable]) {
				const probe = dialect.tableExists(name);
				if ((await tx.get(probe.sql, ...probe.params)) !== undefined) found.add(name);
			}
			await tx.exec(cutover((name) => found.has(name)));
		});
	const parkedBy = (ownerSessionId: string, reservationKey: string | undefined) =>
		reservationKey === undefined
			? { where: "park_owner = ?", params: [ownerSessionId] }
			: { where: "park_owner = ? AND park_key = ?", params: [ownerSessionId, reservationKey] };
	const reverseRoute = "sender_session_id = ? AND target_session_id = ? AND message_id = ?";
	const reverseParams = (route: ReplyRoute) =>
		[route.replyTargetSessionId, route.replySenderSessionId, route.replyTo] as const;
	const leases = `${storagePrefix}intercom_leases`;
	const outbox = `${storagePrefix}intercom_outbox`;
	let addressColumns: Promise<boolean> | undefined;
	/** The ask is settled: remembered, so a stopped broker's copy of its route is not recorded again (#4997). */
	const remember = async (tx: SqliteExecutor, route: ReplyRoute): Promise<void> => {
		await tx.run(
			`INSERT INTO ${settled}(sender_session_id, target_session_id, message_id, settled_at) VALUES (?, ?, ?, ${nowMs})
			 ON CONFLICT DO NOTHING`,
			...reverseParams(route),
		);
		await tx.run(`DELETE FROM ${settled} WHERE settled_at < ${now} - ?`, SETTLED_ASK_RETENTION_MS);
	};

	return {
		...(name === "postgres" ? { coordinatesLostSweep: true as const } : {}),
		async record(ask, options): Promise<PendingAskRecordResult> {
			const bad = invalidAsk(ask);
			if (bad !== undefined) return bad;
			const params = [ask.senderSessionId, ask.targetSessionId, ask.messageId] as const;
			return database.transaction(async (tx) => {
				const done = await tx.get(`SELECT 1 AS found FROM ${settled} WHERE ${reverseRoute}`, ...params);
				if (done !== undefined) return { status: "settled" } as const;
				if (options?.advanceGeneration === true && name === "postgres") {
					// On PostgreSQL, bump `"order"` in place so row locks serialize against concurrent reply claims and
					// `unmarkEnded`/`endLost` writes instead of overwriting them via DELETE+INSERT.
					const bumped = await tx.get<SqliteRow & { order: number | bigint }>(
						`UPDATE ${table} SET "order" = DEFAULT WHERE ${reverseRoute} RETURNING "order"`,
						...params,
					);
					if (bumped !== undefined) return { status: "duplicate", order: Number(bumped.order) } as const;
				} else if (options?.advanceGeneration === true) {
					const existing = await tx.get<
						SqliteRow & {
							park_owner: string | null;
							park_key: string | null;
							replied: number | bigint | null;
							reply_id: string | null;
							ended_at: number | bigint | null;
							held_at: number | bigint | null;
						}
					>(
						`SELECT park_owner, park_key, replied, reply_id, ended_at, held_at FROM ${table} WHERE ${reverseRoute}`,
						...params,
					);
					if (existing !== undefined) {
						await tx.run(`DELETE FROM ${table} WHERE ${reverseRoute}`, ...params);
						await tx.run(
							`INSERT INTO ${table}(sender_session_id, target_session_id, message_id, park_owner, park_key, replied,
								reply_id, ended_at, held_at)
							 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
							...params,
							existing.park_owner,
							existing.park_key,
							// The generation advances; a reply's claim on the route stays exactly as it was.
							existing.replied === null ? null : Number(existing.replied),
							existing.reply_id,
							existing.ended_at === null ? null : Number(existing.ended_at),
							existing.held_at === null ? null : Number(existing.held_at),
						);
						const bumped = await tx.get<SqliteRow & { order: number | bigint }>(
							`SELECT "order" FROM ${table} WHERE ${reverseRoute}`,
							...params,
						);
						return {
							status: "duplicate",
							...(bumped === undefined ? {} : { order: Number(bumped.order) }),
						} as const;
					}
				}
				const { changes } = await tx.run(
					`INSERT INTO ${table}(sender_session_id, target_session_id, message_id) VALUES (?, ?, ?)
					 ON CONFLICT DO NOTHING`,
					...params,
				);
				if (options?.advanceGeneration === true) {
					if (changes === 0 && name === "postgres") {
						const bumped = await tx.get<SqliteRow & { order: number | bigint }>(
							`UPDATE ${table} SET "order" = DEFAULT WHERE ${reverseRoute} RETURNING "order"`,
							...params,
						);
						if (bumped !== undefined) return { status: "duplicate", order: Number(bumped.order) } as const;
					}
					const inserted = await tx.get<SqliteRow & { order: number | bigint }>(
						`SELECT "order" FROM ${table} WHERE ${reverseRoute}`,
						...params,
					);
					return {
						status: changes === 0 ? "duplicate" : "recorded",
						...(inserted === undefined ? {} : { order: Number(inserted.order) }),
					} as const;
				}
				return changes === 0 ? ({ status: "duplicate" } as const) : ({ status: "recorded" } as const);
			}, serial);
		},
		async matchesReply(route): Promise<PendingAskMatchResult> {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const row = await database.get<SqliteRow & { status: "match" | "claimed" | "ended" }>(
				`SELECT CASE
					WHEN ended_at IS NOT NULL THEN 'ended'
					WHEN replied IS NOT NULL THEN 'claimed'
					ELSE 'match'
				 END AS status
				 FROM ${table}
				 WHERE ${reverseRoute}`,
				...reverseParams(route),
			);
			if (row === undefined) return { status: "no-match" };
			return { status: row.status };
		},
		async clearReply(route): Promise<PendingAskClearResult> {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			return database.transaction(async (tx) => {
				const { changes } = await tx.run(
					`DELETE FROM ${table} WHERE ${reverseRoute} AND replied IS NULL`,
					...reverseParams(route),
				);
				// a route a reply holds stays as it is, and the ask is not remembered settled: that reply settles it.
				if (Number(changes) === 0) {
					const held = await tx.get(`SELECT 1 AS found FROM ${table} WHERE ${reverseRoute}`, ...reverseParams(route));
					if (held !== undefined) return { status: "no-match" } as const;
				}
				await remember(tx, route);
				return changes === 0 ? ({ status: "no-match" } as const) : ({ status: "cleared" } as const);
			}, serial);
		},
		async isSettled(route): Promise<boolean> {
			if (invalidRoute(route) !== undefined) return false;
			return (await database.get(`SELECT 1 AS found FROM ${settled} WHERE ${reverseRoute}`, ...reverseParams(route))) !== undefined;
		},
		async releaseRoute(route, expectedOrder): Promise<PendingAskClearResult> {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const { changes } =
				expectedOrder === undefined
					? await database.run(`DELETE FROM ${table} WHERE ${reverseRoute} AND replied IS NULL`, ...reverseParams(route))
					: await database.run(
							`DELETE FROM ${table} WHERE ${reverseRoute} AND "order" = ? AND replied IS NULL`,
							...reverseParams(route),
							expectedOrder,
						);
			return changes === 0 ? { status: "no-match" } : { status: "cleared" };
		},
		async heldClaim(route): Promise<HeldReplyClaim | undefined> {
			if (invalidRoute(route) !== undefined) return undefined;
			const row = await database.get<SqliteRow & { replied: number | bigint | null; reply_id: string | null }>(
				`SELECT replied, reply_id FROM ${table} WHERE ${reverseRoute}`,
				...reverseParams(route),
			);
			if (row === undefined || row.replied === null || row.reply_id === null) return undefined;
			const value = Math.abs(Number(row.replied));
			return value >= 2 ? { sequence: value - 1, replyId: row.reply_id } : undefined;
		},
		async beginHandoff({ route, sequence, delivery }): Promise<ReplyHandoffResult> {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const claimed = replyClaimValue(sequence, false);
			const handedOff = replyClaimValue(sequence, true);
			// One statement: the outbox row must still be claimed for delivery by exactly this claim, read under a share
			// lock on PostgreSQL, so a takeover, settlement or release of that row waits for this write, or this write
			// for it, and finds the claim the other way round.
			const { changes } = await database.run(
				`WITH live AS ${name === "postgres" ? "MATERIALIZED " : ""}(
					SELECT 1 AS found FROM ${outbox}
					WHERE sequence = ? AND message_id = ? AND state = 'claimed' AND claimant_id = ? AND claim_token = ?
					${name === "postgres" ? "FOR SHARE" : ""}
				)
				UPDATE ${table} SET replied = ?
				WHERE ${reverseRoute} AND reply_id = ? AND replied IN (?, ?) AND EXISTS (SELECT 1 FROM live)`,
				sequence,
				delivery.messageId,
				delivery.claimantId,
				delivery.token,
				handedOff,
				...reverseParams(route),
				delivery.messageId,
				claimed,
				handedOff,
			);
			return Number(changes) === 0 ? { status: "refused" } : { status: "handed" };
		},
		async settleClaim({ route, sequence, replyId }): Promise<PendingAskClearResult> {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			return database.transaction(async (tx) => {
				const { changes } = await tx.run(
					`DELETE FROM ${table} WHERE ${reverseRoute} AND reply_id = ? AND replied = ?`,
					...reverseParams(route),
					replyId,
					replyClaimValue(sequence, true),
				);
				// Remembered only by the claim that settled it: a stale or foreign settlement leaves nothing behind.
				if (Number(changes) === 0) return { status: "no-match" } as const;
				await remember(tx, route);
				return { status: "cleared" } as const;
			}, serial);
		},
		async reopenClaim({ route, sequence, replyId }): Promise<PendingAskMarkResult> {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const { changes } = await database.run(
				`UPDATE ${table} SET replied = NULL, reply_id = NULL WHERE ${reverseRoute} AND reply_id = ? AND replied = ?`,
				...reverseParams(route),
				replyId,
				replyClaimValue(sequence, false),
			);
			return Number(changes) === 0 ? { status: "no-match" } : { status: "marked" };
		},
		async settleTerminalClaims(options): Promise<PendingAskSweepClaimsResult> {
			const legacyHoldMs = options?.legacyHoldMs ?? OUTBOX_CLAIM_STALE_AFTER_MS;
			let settledCount = 0;
			let reopenedCount = 0;
			const outboxProbe = dialect.tableExists(outbox);
			if ((await database.get(outboxProbe.sql, ...outboxProbe.params)) !== undefined) {
				const candidates = await database.all<
					AskRow & { replied: number | bigint; reply_id: string; outbox_state: string }
				>(
					`SELECT r.sender_session_id, r.target_session_id, r.message_id, r.replied, r.reply_id, o.state AS outbox_state
					 FROM ${table} r
					 JOIN ${outbox} o ON o.sequence = ABS(r.replied) - 1 AND o.message_id = r.reply_id
					 WHERE r.replied IS NOT NULL AND o.state IN ('delivered', 'failed')
					 ORDER BY r."order"
					 LIMIT 500`,
				);
				for (const row of candidates) {
					const claimed = Number(row.replied);
					const route: ReplyRoute = {
						replySenderSessionId: row.target_session_id,
						replyTargetSessionId: row.sender_session_id,
						replyTo: row.message_id,
					};
					if (row.outbox_state === "failed" && claimed > 0) {
						// Pre-handoff (+C) failure: never written to the recipient -> reopen by exact claim CAS.
						const { changes } = await database.run(
							`UPDATE ${table} SET replied = NULL, reply_id = NULL WHERE ${reverseRoute} AND reply_id = ? AND replied = ?`,
							...reverseParams(route),
							row.reply_id,
							claimed,
						);
						if (Number(changes) === 1) reopenedCount++;
						continue;
					}
					// Delivered (any claim) OR failed after possible handoff (-C): delete by exact claim CAS and tombstone ONLY then.
					const cleared = await database.transaction(async (tx) => {
						const { changes } = await tx.run(
							`DELETE FROM ${table} WHERE ${reverseRoute} AND reply_id = ? AND replied = ?`,
							...reverseParams(route),
							row.reply_id,
							claimed,
						);
						if (Number(changes) === 0) return false;
						await remember(tx, route);
						return true;
					}, serial);
					if (cleared) settledCount++;
				}
			}
			// Routes moved as held by an earlier release (`replied = 1`, no `reply_id`): once the outbox claim staleness
			// bound has passed since cutover (or since `held_at` was added for pre-existing rows), no earlier-release
			// consumer can still hold a renewable claim, so close each with a tombstone without taking a write lock when
			// there is nothing to settle.
			const legacyHeld = await database.all<AskRow>(
				`SELECT sender_session_id, target_session_id, message_id
				 FROM ${table}
				 WHERE replied = 1 AND reply_id IS NULL AND held_at <= ${now} - ?
				 ORDER BY "order"
				 LIMIT 500`,
				legacyHoldMs,
			);
			for (const row of legacyHeld) {
				const route: ReplyRoute = {
					replySenderSessionId: row.target_session_id,
					replyTargetSessionId: row.sender_session_id,
					replyTo: row.message_id,
				};
				const cleared = await database.transaction(async (tx) => {
					const { changes } = await tx.run(
						`DELETE FROM ${table}
						 WHERE ${reverseRoute} AND replied = 1 AND reply_id IS NULL AND held_at <= ${now} - ?`,
						...reverseParams(route),
						legacyHoldMs,
					);
					if (Number(changes) === 0) return false;
					await remember(tx, route);
					return true;
				}, serial);
				if (cleared) settledCount++;
			}
			return { status: "settled", settled: settledCount, reopened: reopenedCount };
		},
		async pruneSender(senderSessionId): Promise<PendingAskPruneResult> {
			if (senderSessionId.length === 0) return invalid("empty-session-id");
			const { changes } = await database.run(
				`DELETE FROM ${table} WHERE sender_session_id = ? AND replied IS NULL`,
				senderSessionId,
			);
			return { status: "pruned", removed: changes };
		},
		async takeOpenForSender(senderSessionId): Promise<PendingAskTakeResult> {
			if (senderSessionId.length === 0) return invalid("empty-session-id");
			const rows = await database.transaction(
				(tx) =>
					tx.all<OrderedAskRow>(
						`DELETE FROM ${table} WHERE sender_session_id = ? AND replied IS NULL AND ended_at IS NULL
						 RETURNING "order", sender_session_id, target_session_id, message_id`,
						senderSessionId,
					),
				serial,
			);
			return { status: "taken", asks: inOrder(rows).map(toAsk) };
		},
		async listForSender(senderSessionId): Promise<PendingAskListResult> {
			if (senderSessionId.length === 0) return invalid("empty-session-id");
			const rows = await database.all<AskRow>(
				`SELECT sender_session_id, target_session_id, message_id FROM ${table}
				 WHERE sender_session_id = ? AND replied IS NULL ORDER BY "order"`,
				senderSessionId,
			);
			return { status: "listed", asks: rows.map(toAsk) };
		},
		async takeForTarget(targetSessionId): Promise<PendingAskTakeResult> {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			// One statement that re-checks each row: a route a reply holds stays, and that reply settles it.
			const rows = await database.transaction(
				(tx) =>
					tx.all<OrderedAskRow>(
						`DELETE FROM ${table} WHERE target_session_id = ? AND replied IS NULL
						 RETURNING "order", sender_session_id, target_session_id, message_id`,
						targetSessionId,
					),
				serial,
			);
			return { status: "taken", asks: inOrder(rows).map(toAsk) };
		},
		async listForTarget(targetSessionId): Promise<PendingAskListResult> {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			const rows = await database.all<AskRow>(
				`SELECT sender_session_id, target_session_id, message_id FROM ${table}
				 WHERE target_session_id = ? AND replied IS NULL ORDER BY "order"`,
				targetSessionId,
			);
			return { status: "listed", asks: rows.map(toAsk) };
		},
		async parkForTarget(targetSessionId, park): Promise<PendingAskParkResult> {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			const bad = invalidPark(park);
			if (bad !== undefined) return bad;
			const { changes } = await database.run(
				`UPDATE ${table} SET park_owner = ?, park_key = ? WHERE target_session_id = ?`,
				park.ownerSessionId,
				park.reservationKey,
				targetSessionId,
			);
			return { status: "parked", parked: changes };
		},
		async rebindParked(park, targetSessionId): Promise<PendingAskRebindResult> {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			const bad = invalidPark(park);
			if (bad !== undefined) return bad;
			const parked = parkedBy(park.ownerSessionId, park.reservationKey);
			const rows = await database.transaction(async (tx) => {
				// #4992: an ask that ended with its owner stays ended: it is failed, not taken up again. a route a
				// reply holds stays where that reply's claim names it. The rows are locked as they are read on PostgreSQL,
				// so a claim either committed first, and the read skips the row, or waits, and finds it moved.
				const found = await tx.all<OrderedAskRow>(
					`SELECT "order", sender_session_id, target_session_id, message_id FROM ${table}
					 WHERE ${parked.where} AND ended_at IS NULL AND replied IS NULL ORDER BY "order"${dialect.lockClause("update")}`,
					...parked.params,
				);
				for (const row of found) {
					await tx.run(
						`UPDATE ${table} SET target_session_id = ?, park_owner = NULL, park_key = NULL WHERE "order" = ?`,
						targetSessionId,
						row.order,
					);
				}
				return found;
			}, serial);
			return {
				status: "rebound",
				asks: rows.map((row) => ({
					...toAsk(row),
					targetSessionId,
					previousTargetSessionId: row.target_session_id,
				})),
			};
		},
		async takeParked(ownerSessionId, reservationKey): Promise<PendingAskTakeResult> {
			if (ownerSessionId.length === 0) return invalid("empty-session-id");
			if (reservationKey !== undefined && reservationKey.length === 0) return invalid("empty-reservation-key");
			const parked = parkedBy(ownerSessionId, reservationKey);
			// One statement that re-checks each row: a route a reply holds stays, and that reply settles it.
			const rows = await database.transaction(
				(tx) =>
					tx.all<OrderedAskRow>(
						`DELETE FROM ${table} WHERE ${parked.where} AND replied IS NULL
						 RETURNING "order", sender_session_id, target_session_id, message_id`,
						...parked.params,
					),
				serial,
			);
			return { status: "taken", asks: inOrder(rows).map(toAsk) };
		},
		async listParked(ownerSessionId, reservationKey): Promise<PendingAskListResult> {
			if (ownerSessionId.length === 0) return invalid("empty-session-id");
			if (reservationKey !== undefined && reservationKey.length === 0) return invalid("empty-reservation-key");
			const parked = parkedBy(ownerSessionId, reservationKey);
			const rows = await database.all<AskRow>(
				`SELECT sender_session_id, target_session_id, message_id FROM ${table}
				 WHERE ${parked.where} AND replied IS NULL ORDER BY "order"`,
				...parked.params,
			);
			return { status: "listed", asks: rows.map(toAsk) };
		},
		async endForTarget(targetSessionId): Promise<PendingAskListResult> {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			return endWhere("target_session_id = ?", [targetSessionId]);
		},
		async endParked(ownerSessionId, reservationKey): Promise<PendingAskListResult> {
			if (ownerSessionId.length === 0) return invalid("empty-session-id");
			if (reservationKey !== undefined && reservationKey.length === 0) return invalid("empty-reservation-key");
			const parked = parkedBy(ownerSessionId, reservationKey);
			return endWhere(parked.where, parked.params);
		},
		async listEnded(olderThanMs): Promise<PendingAskListResult> {
			const rows = await database.all<AskRow>(
				`SELECT sender_session_id, target_session_id, message_id FROM ${table}
				 WHERE ended_at IS NOT NULL AND replied IS NULL AND ended_at <= ${now} - ?
				 ORDER BY ended_at, "order"`,
				olderThanMs,
			);
			return { status: "listed", asks: rows.map(toAsk) };
		},
		async endLost(targetSessionId, guard): Promise<PendingAskListResult> {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			if (name === "postgres") {
				if (
					guard !== undefined &&
					(guard.sweeper.key.kind !== "maintenance" || guard.sweeper.key.task !== LOST_SWEEP_MAINTENANCE.task)
				) return { status: "listed", asks: [] };
				// The scan is only a hint. Recheck the leader's fence and the recipient in this write's snapshot.
				// Lock existing presence rows too, so an in-flight renewal or takeover causes a retry rather than a
				// decision from the previous version of the row. Do not wait in a queue for any of these locks.
				let fences = "";
				let canMark = "";
				const params: Array<string | number> = [];
				if (guard !== undefined) {
					const indexed = await (addressColumns ??= brokerSchemaCurrent(database, prefix, "lease-addresses"));
					const presenceId = indexed
						? "presence_id"
						: `CASE WHEN subject_json !~ (chr(92) || chr(92) || 'u(0000|[dD][89a-fA-F])')
							THEN subject_json::json #>> '{session,id}' END`;
					fences = `sweeper AS MATERIALIZED (
						SELECT 1 FROM ${leases} WHERE kind = 'maintenance' AND key = ? AND holder_id = ?
							AND fencing_token = ? AND renewed_at >= ${nowMs} - ? FOR SHARE NOWAIT
					), recipient AS MATERIALIZED (
						SELECT holder_id, renewed_at FROM ${leases} WHERE kind = 'presence'
							AND (key IN (?, ?) OR ${presenceId} IN (?, ?)) ORDER BY key FOR SHARE NOWAIT
					), `;
					canMark = `AND EXISTS (SELECT 1 FROM sweeper) AND NOT EXISTS (
						SELECT 1 FROM recipient WHERE holder_id IS NOT NULL AND renewed_at >= ${nowMs} - ?
					)`;
					params.push(
						LOST_SWEEP_MAINTENANCE.task, guard.sweeper.holderId, guard.sweeper.fencingToken, LOST_SWEEP_STALE_AFTER_MS,
						guard.targetIdentity, targetSessionId, targetSessionId, guard.targetIdentity,
					);
				}
				const open = "target_session_id = ? AND park_owner IS NULL AND replied IS NULL AND ended_at IS NULL";
				const mark = {
					sql: `WITH ${fences} open_asks AS MATERIALIZED (
						SELECT "order" FROM ${table} WHERE ${open} ${canMark} ORDER BY "order" FOR UPDATE SKIP LOCKED
					), marked AS (
						UPDATE ${table} SET ended_at = ${nowMs} WHERE "order" IN (SELECT "order" FROM open_asks)
						RETURNING "order", sender_session_id, target_session_id, message_id
					) SELECT sender_session_id, target_session_id, message_id FROM marked ORDER BY "order"`,
					params: [...params, targetSessionId, ...(guard === undefined ? [] : [BROKER_LEASE_STALE_AFTER_MS])],
				};
				const rows = await database.transaction((tx) => tx.all<AskRow>(mark.sql, ...mark.params), {
					...RETRY_UNAPPLIED,
					concurrency: { kind: "fenced", audit: fencedPath("intercom-lost-ask") },
					leading: [mark],
					leadingOnly: true,
				});
				return { status: "listed", asks: rows.map(toAsk) };
			}
			const rows = await database.transaction(async (tx) => {
				const open = await tx.all<AskRow & { order: number | bigint }>(
					`SELECT "order", sender_session_id, target_session_id, message_id FROM ${table}
					 WHERE target_session_id = ? AND park_owner IS NULL AND replied IS NULL AND ended_at IS NULL
					 ORDER BY "order"`,
					targetSessionId,
				);
				const marked: AskRow[] = [];
				for (const row of open) {
					const { changes } = await tx.run(
						`UPDATE ${table} SET ended_at = ${nowMs} WHERE "order" = ? AND ended_at IS NULL AND replied IS NULL`,
						row.order,
					);
					if (Number(changes) === 1) marked.push(row);
				}
				return marked;
			}, serial);
			return { status: "listed", asks: rows.map(toAsk) };
		},
		async unmarkEnded(route): Promise<PendingAskMarkResult> {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const { changes } = await database.run(
				`UPDATE ${table} SET ended_at = NULL WHERE ${reverseRoute} AND replied IS NULL`,
				...reverseParams(route),
			);
			return changes === 0 ? { status: "no-match" } : { status: "marked" };
		},
	};

	/** Mark the unanswered asks `where` selects ended, keeping an earlier mark, and return them. */
	async function endWhere(where: string, params: readonly string[]): Promise<PendingAskListResult> {
		const rows = await database.transaction(async (tx) => {
			await tx.run(
				`UPDATE ${table} SET ended_at = ${nowMs} WHERE ${where} AND replied IS NULL AND ended_at IS NULL`,
				...params,
			);
			return tx.all<AskRow>(
				`SELECT sender_session_id, target_session_id, message_id FROM ${table}
				 WHERE ${where} AND replied IS NULL AND ended_at IS NOT NULL ORDER BY "order"`,
				...params,
			);
		}, serial);
		return { status: "listed", asks: rows.map(toAsk) };
	}
}

/**
 * What a broker of an earlier release reads when it writes the routes of asks, or remembers them settled, after an
 * upgraded broker retired them: every such write fails with it.
 */
export const RETIRED_ROUTES_MESSAGE = UPGRADED_STORAGE_MESSAGE;

/** The routes table of shared ask routes and their reply claims. */
export function replyRoutesTable(prefix: string | undefined, dialect: StorageDialectName): string {
	return `${validateStoragePrefix(prefix, dialect)}intercom_reply_routes`;
}

/**
 * The claim `claim` takes on its route for the reply queued as outbox row `sequence` with message id `replyId`, in the
 * transaction that inserts that row: one statement that changes one row only while the route is in the state the
 * claim's kind needs. A transaction whose claim changed no row must not commit its row.
 */
export function replyClaimStatement(
	routes: string,
	claim: ReplyRouteClaimRequest,
	sequence: number,
	replyId: string,
): SqliteStatement {
	const { route, kind } = claim;
	return {
		sql: `UPDATE ${routes} SET replied = ?, reply_id = ?
			WHERE sender_session_id = ? AND target_session_id = ? AND message_id = ? AND replied IS NULL
				AND ended_at IS ${kind === "reply" ? "" : "NOT "}NULL`,
		params: [
			replyClaimValue(sequence, false),
			replyId,
			route.replyTargetSessionId,
			route.replySenderSessionId,
			route.replyTo,
		],
	};
}

/** The shared ask routes and the asks remembered settled: created, and created again if dropped. */
function replyRoutesSchema(dialect: StorageDialect, routes: string, settled: string): string {
	const { types } = dialect;
	return `
		CREATE TABLE IF NOT EXISTS ${routes}(
			"order" ${types.serialKey},
			sender_session_id TEXT NOT NULL,
			target_session_id TEXT NOT NULL,
			message_id TEXT NOT NULL,
			park_owner TEXT,
			park_key TEXT,
			replied ${types.int},
			reply_id TEXT,
			ended_at ${types.int},
			UNIQUE(sender_session_id, target_session_id, message_id)
		);
		CREATE INDEX IF NOT EXISTS ${routes}_target ON ${routes}(target_session_id, "order");
		CREATE INDEX IF NOT EXISTS ${routes}_ended ON ${routes}(ended_at) WHERE ended_at IS NOT NULL AND replied IS NULL;
		CREATE INDEX IF NOT EXISTS ${routes}_claims ON ${routes}(replied) WHERE replied IS NOT NULL;
		CREATE TABLE IF NOT EXISTS ${settled}(
			sender_session_id TEXT NOT NULL,
			target_session_id TEXT NOT NULL,
			message_id TEXT NOT NULL,
			settled_at ${types.int} NOT NULL,
			PRIMARY KEY(sender_session_id, target_session_id, message_id)
		);
		CREATE INDEX IF NOT EXISTS ${settled}_at ON ${settled}(settled_at);
	`;
}

/**
 * The routes of earlier releases move to `routes`, once, in one transaction, and the tables they lived in stop taking
 * writes. A broker of an earlier release, still running or started later (its own schema is recorded as current, so
 * it creates nothing again), then finds no route to authorize a reply by, and every route or settlement it writes
 * fails with `RETIRED_ROUTES_MESSAGE`: it cannot answer, mark, end or settle an ask an upgraded broker holds.
 *
 * Every decision that release made moves with it, and nothing it may still hand over is ever answered twice. Its
 * replies (or failures) to an ask in `outbox` are the rows of the ask's replier answering the ask's id, and only those
 * sent to the asker's own address (`known`, by its session id) are the asker's; where `known` cannot tell, none is
 * assumed to be another's. A broker of that release may hold a row it claimed, and hand it over without any further
 * write, so such a row may already be written to its recipient. In this order:
 * - one of the asker's delivered: the ask is answered, whatever its route says, and is remembered as settled;
 * - one of the asker's failed after it was taken, or rows that cannot be told the asker's, or more than one of the
 *   asker's taken and still to settle: the route moves held by that release (`replied = 1`), so no upgraded broker
 *   answers it, and none of those rows is handed over again;
 * - one of the asker's taken and still to settle: the route moves claimed by it, as handed over (never reopened);
 * - rows of the asker's never taken: the route moves claimed by the earliest, not handed over yet;
 * - none: a route that release answered (`replied`) is remembered as settled, and any other moves as it was.
 */
function retireLegacyRoutes(
	dialect: StorageDialect,
	names: {
		readonly legacy: string;
		readonly legacySettled: string;
		readonly routes: string;
		readonly settled: string;
		/** The outbox, when it exists. */
		readonly outbox?: string;
		/** The known sessions, when they exist. */
		readonly known?: string;
	},
): string {
	const { legacy, legacySettled, routes, settled, outbox, known } = names;
	const postgres = dialect.name === "postgres";
	const raise = postgres ? `RAISE EXCEPTION '${RETIRED_ROUTES_MESSAGE}'` : `SELECT RAISE(ABORT, '${RETIRED_ROUTES_MESSAGE}')`;
	const triggers = [legacy, legacySettled].flatMap((retired) =>
		(["INSERT", "UPDATE"] as const).map((event) =>
			dialect.renderTrigger({
				name: `${retired}_retired_${event.toLowerCase()}`,
				table: retired,
				timing: "BEFORE",
				event,
				statements: [raise],
			}),
		),
	);
	// Move legacy routes in a single pass over `outbox` (filtered to legacy message ids and joined once) instead of
	// correlated subqueries per route, then settle the exact complement (`NOT EXISTS` in `routes`).
	const insertRoutes =
		outbox === undefined
			? `INSERT INTO ${routes}(sender_session_id, target_session_id, message_id, park_owner, park_key, ended_at,
					replied, reply_id, held_at)
				SELECT p.sender_session_id, p.target_session_id, p.message_id, p.park_owner, p.park_key, p.ended_at,
					NULL, NULL, NULL
				FROM ${legacy} p WHERE p.replied IS NULL ORDER BY p."order"
				ON CONFLICT DO NOTHING;`
			: (() => {
					const replyToExpr = dialect.jsonText("o.frame_json", "message", "replyTo");
					const fromIdExpr = dialect.jsonText("o.frame_json", "from", "id");
					const hasReplyTo = dialect.contains("o.frame_json", "'\"replyTo\"'");
					// MATERIALIZED on both PostgreSQL and SQLite (3.35+) forces one pass over `outbox` into a hash/B-tree
					// join instead of re-scanning `outbox` per legacy route.
					const mat = "MATERIALIZED ";
					const knownAskersSql =
						known === undefined
							? "SELECT CAST(NULL AS TEXT) AS intercom_session_id WHERE 1 = 0"
							: `SELECT DISTINCT intercom_session_id FROM ${known}`;
					const knownTargetsSql =
						known === undefined
							? "SELECT CAST(NULL AS TEXT) AS intercom_session_id, CAST(NULL AS TEXT) AS target_identity WHERE 1 = 0"
							: `SELECT DISTINCT intercom_session_id, target_identity FROM ${known}`;
					return `WITH legacy_ids AS ${mat}(
							SELECT DISTINCT message_id FROM ${legacy}
						),
						outbox_replies AS ${mat}(
							SELECT o.sequence, o.message_id, o.target_identity, o.state, o.claim_attempts,
								${replyToExpr} AS reply_to,
								${fromIdExpr} AS from_id
							FROM ${outbox} o
							WHERE EXISTS (SELECT 1 FROM legacy_ids)
								AND ${hasReplyTo}
								AND ${replyToExpr} IN (SELECT message_id FROM legacy_ids)
						),
						known_askers AS ${mat}(${knownAskersSql}),
						known_targets AS ${mat}(${knownTargetsSql}),
						summary AS (
							SELECT
								p."order" AS route_order,
								CASE WHEN ka.intercom_session_id IS NOT NULL THEN 1 ELSE 0 END AS told,
								COUNT(o.sequence) AS any_row,
								MAX(CASE WHEN o.state = 'delivered' AND kt.target_identity IS NOT NULL THEN 1 ELSE 0 END) AS delivered_mine,
								MAX(CASE WHEN o.state = 'failed' AND o.claim_attempts > 0 AND kt.target_identity IS NOT NULL THEN 1 ELSE 0 END) AS failed_taken_mine,
								SUM(CASE WHEN o.state IN ('queued', 'claimed') AND (o.state = 'claimed' OR o.claim_attempts > 0) AND kt.target_identity IS NOT NULL THEN 1 ELSE 0 END) AS taken_count,
								MIN(CASE WHEN o.state IN ('queued', 'claimed') AND (o.state = 'claimed' OR o.claim_attempts > 0) AND kt.target_identity IS NOT NULL THEN o.sequence END) AS min_taken_seq,
								MIN(CASE WHEN o.state IN ('queued', 'claimed') AND NOT (o.state = 'claimed' OR o.claim_attempts > 0) AND kt.target_identity IS NOT NULL THEN o.sequence END) AS min_fresh_seq
							FROM ${legacy} p
							LEFT JOIN known_askers ka ON ka.intercom_session_id = p.sender_session_id
							LEFT JOIN outbox_replies o ON o.reply_to = p.message_id AND o.from_id = p.target_session_id
							LEFT JOIN known_targets kt ON kt.intercom_session_id = p.sender_session_id AND kt.target_identity = o.target_identity
							GROUP BY p."order", ka.intercom_session_id
						),
						decided AS (
							SELECT
								p."order" AS route_order,
								p.sender_session_id,
								p.target_session_id,
								p.message_id,
								p.park_owner,
								p.park_key,
								p.ended_at,
								p.replied AS legacy_replied,
								CASE WHEN s.told = 1 AND s.delivered_mine = 1 THEN 1 ELSE 0 END AS answered,
								CASE WHEN (s.told = 0 AND s.any_row > 0)
									OR (s.told = 1 AND s.delivered_mine = 0 AND s.failed_taken_mine = 1)
									OR (s.told = 1 AND s.delivered_mine = 0 AND s.failed_taken_mine = 0 AND s.taken_count > 1)
									THEN 1 ELSE 0 END AS held,
								CASE WHEN s.told = 1 AND s.delivered_mine = 0 AND s.failed_taken_mine = 0 AND s.taken_count = 1
									THEN 1 ELSE 0 END AS claimed_taken,
								CASE WHEN s.told = 1 AND s.delivered_mine = 0 AND s.failed_taken_mine = 0 AND s.taken_count = 0 AND s.min_fresh_seq IS NOT NULL
									THEN 1 ELSE 0 END AS claimed_fresh,
								s.min_taken_seq,
								s.min_fresh_seq
							FROM ${legacy} p
							JOIN summary s ON s.route_order = p."order"
						)
						INSERT INTO ${routes}(sender_session_id, target_session_id, message_id, park_owner, park_key, ended_at,
							replied, reply_id, held_at)
						SELECT
							d.sender_session_id,
							d.target_session_id,
							d.message_id,
							d.park_owner,
							d.park_key,
							d.ended_at,
							CASE
								WHEN d.held = 1 THEN 1
								WHEN d.claimed_taken = 1 THEN -(d.min_taken_seq + 1)
								WHEN d.claimed_fresh = 1 THEN d.min_fresh_seq + 1
							END,
							CASE
								WHEN d.held = 1 THEN NULL
								WHEN d.claimed_taken = 1 THEN ot.message_id
								WHEN d.claimed_fresh = 1 THEN ofr.message_id
							END,
							CASE WHEN d.held = 1 THEN ${dialect.nowMs} END
						FROM decided d
						LEFT JOIN ${outbox} ot ON ot.sequence = d.min_taken_seq
						LEFT JOIN ${outbox} ofr ON ofr.sequence = d.min_fresh_seq
						WHERE d.answered = 0 AND (d.legacy_replied IS NULL OR d.held = 1 OR d.claimed_taken = 1 OR d.claimed_fresh = 1)
						ORDER BY d.route_order
						ON CONFLICT DO NOTHING;`;
				})();
	return [
		// A legacy write that started first commits before the rows are read; any later one waits, then meets the triggers.
		...(postgres ? [`LOCK TABLE ${legacy}, ${legacySettled} IN EXCLUSIVE MODE;`] : []),
		...triggers,
		insertRoutes,
		`INSERT INTO ${settled}(sender_session_id, target_session_id, message_id, settled_at)
			SELECT sender_session_id, target_session_id, message_id, settled_at FROM ${legacySettled} WHERE 1 = 1
			ON CONFLICT DO NOTHING;`,
		`INSERT INTO ${settled}(sender_session_id, target_session_id, message_id, settled_at)
			SELECT p.sender_session_id, p.target_session_id, p.message_id, ${dialect.nowMs} FROM ${legacy} p
			WHERE NOT EXISTS (
				SELECT 1 FROM ${routes} r
				WHERE r.sender_session_id = p.sender_session_id
					AND r.target_session_id = p.target_session_id
					AND r.message_id = p.message_id
			)
			ON CONFLICT DO NOTHING;`,
		`DELETE FROM ${legacy};`,
		`DELETE FROM ${legacySettled};`,
	].join("\n");
}
