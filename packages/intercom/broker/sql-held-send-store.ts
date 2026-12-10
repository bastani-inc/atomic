import { dialectOf, type SqliteRow, validateStoragePrefix } from "@bastani/atomic/storage";
import type {
	HeldSend,
	HeldSendDropResult,
	HeldSendHoldResult,
	HeldSendListResult,
	HeldSendRequest,
	HeldSendStore,
	HeldSendTakeResult,
	IntercomBrokerStateOptions,
	InvalidStateInput,
	RestoringReservationWakeChain,
	StateStoreInvalidReason,
} from "./multinode-state-store.js";
import { addMissingColumns } from "./sql-add-column.js";
import { ensureBrokerSchema, RETRY_UNAPPLIED, withBrokerSchemaCatalog } from "./sql-schema.js";

type HeldRow = SqliteRow & {
	reservation_key: string;
	origin_broker_id: string;
	sender_session_id: string;
	request_json: string;
	wake_depth: number | bigint;
	chain_remaining_ms: number | bigint;
};

/** A chain as stamped: a positive depth and a remaining time in safe integers; one that no longer counts is depth 1. */
function keptChain(chain: RestoringReservationWakeChain | undefined): RestoringReservationWakeChain | undefined {
	if (chain === undefined || !Number.isSafeInteger(chain.depth) || !Number.isSafeInteger(chain.remainingMs)) return undefined;
	if (chain.depth < 1) return undefined;
	return chain.depth > 1 && chain.remainingMs > 0 ? chain : { depth: 1, remainingMs: 0 };
}

const invalid = (reason: StateStoreInvalidReason): InvalidStateInput => ({ status: "invalid", reason });

function heldSendOf(row: HeldRow): HeldSend {
	const chain = keptChain({ depth: Number(row.wake_depth), remainingMs: Number(row.chain_remaining_ms) });
	return {
		reservationKey: row.reservation_key,
		originBrokerId: row.origin_broker_id,
		senderSessionId: row.sender_session_id,
		request: JSON.parse(row.request_json) as HeldSendRequest,
		...(chain === undefined ? {} : { chain }),
	};
}

/**
 * S3: `HeldSendStore` on the shared storage adapter's database, table `<prefix>intercom_held_sends`. Sends are keyed
 * by `reservationKeyFor(capability)`; the capability itself is never stored.
 */
export function openSqlHeldSendStore(options: IntercomBrokerStateOptions): Promise<HeldSendStore> {
	// Its schema checks answer from one read of the catalog, shared with an open around it: a current schema costs
	// no transaction and no lock, also when the store is opened on its own (#6560).
	return withBrokerSchemaCatalog(options.database, options.prefix, () => openHeldSendStoreInCatalog(options));
}

async function openHeldSendStoreInCatalog({ database, prefix }: IntercomBrokerStateOptions): Promise<HeldSendStore> {
	const table = `${validateStoragePrefix(prefix, dialectOf(database).name)}intercom_held_sends`;
	const { types, nowMs, greatest } = dialectOf(database);
	/** `take` reads and writes this table alone, so it excludes other takes, not every writer (#6560). */
	const serial = { ...RETRY_UNAPPLIED, concurrency: { kind: "serial", domain: table } } as const;
	await ensureBrokerSchema(database, prefix, "held-sends", (tx) =>
		tx.exec(`
			CREATE TABLE IF NOT EXISTS ${table}(
				"order" ${types.serialKey},
				message_id TEXT NOT NULL UNIQUE,
				reservation_key TEXT NOT NULL,
				origin_broker_id TEXT NOT NULL,
				sender_session_id TEXT NOT NULL,
				request_json TEXT NOT NULL,
				held_at ${types.int} NOT NULL
			);
			CREATE INDEX IF NOT EXISTS ${table}_reservation ON ${table}(reservation_key, "order");
		`),
	);
	// Added for the wake bounds of released children: the chain of the sender, stamped by the broker holding the send,
	// until when it counts by the database's clock. A table from an older broker gets the columns; it ignores them.
	const chainColumn = `${types.int} NOT NULL DEFAULT 0`;
	await addMissingColumns(database, table, { wake_depth: chainColumn, wake_chain_until: chainColumn });
	const selectForReservation = `SELECT reservation_key, origin_broker_id, sender_session_id, request_json, wake_depth,
		${greatest("0", `wake_chain_until - ${nowMs}`)} AS chain_remaining_ms FROM ${table}
		WHERE reservation_key = ? ORDER BY "order"`;

	return {
		async hold(send): Promise<HeldSendHoldResult> {
			if (send.reservationKey.length === 0) return invalid("empty-reservation-key");
			if (send.originBrokerId.length === 0) return invalid("empty-broker-id");
			if (send.senderSessionId.length === 0) return invalid("empty-session-id");
			const messageId = send.request.message.id;
			if (messageId.length === 0) return invalid("empty-message-id");
			const chain = keptChain(send.chain);
			const { changes } = await database.run(
				`INSERT INTO ${table}(message_id, reservation_key, origin_broker_id, sender_session_id, request_json, held_at,
				 wake_depth, wake_chain_until)
				 VALUES (?, ?, ?, ?, ?, ${nowMs}, ?, ${nowMs} + ?) ON CONFLICT(message_id) DO NOTHING`,
				messageId,
				send.reservationKey,
				send.originBrokerId,
				send.senderSessionId,
				JSON.stringify(send.request),
				chain?.depth ?? 0,
				chain?.remainingMs ?? 0,
			);
			return changes === 0 ? { status: "duplicate" } : { status: "held" };
		},
		async list(reservationKey): Promise<HeldSendListResult> {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			const rows = await database.all<HeldRow>(selectForReservation, reservationKey);
			return { status: "listed", sends: rows.map(heldSendOf) };
		},
		async take(reservationKey): Promise<HeldSendTakeResult> {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			const rows = await database.transaction(async (tx) => {
				const taken = await tx.all<HeldRow>(selectForReservation, reservationKey);
				await tx.run(`DELETE FROM ${table} WHERE reservation_key = ?`, reservationKey);
				return taken;
			}, serial);
			return { status: "taken", sends: rows.map(heldSendOf) };
		},
		async drop(messageId): Promise<HeldSendDropResult> {
			if (messageId.length === 0) return invalid("empty-message-id");
			const { changes } = await database.run(`DELETE FROM ${table} WHERE message_id = ?`, messageId);
			return changes === 0 ? { status: "missing" } : { status: "dropped" };
		},
	};
}
