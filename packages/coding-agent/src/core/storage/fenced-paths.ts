import type { FencedPathId } from "./database.js";

/** What makes a fenced write path correct without the domain's serial lock. */
export interface FencedPathAudit {
	/** The rows the path locks, in the order it locks them (the same order on every fenced path, so none deadlock). */
	readonly fences: readonly string[];
	/** The conformance test that runs the path concurrently on every backend. */
	readonly conformance: string;
}

/**
 * Every audited path that may run a `fenced` transaction. A path is added here, with its fences and its test, in the
 * change that makes it fenced; nothing else can name one.
 */
const FENCED_PATHS = {
	/** `SqlPoolQueue.claim`: one `UPDATE … WHERE id = (SELECT … FOR UPDATE SKIP LOCKED)`, so claimers never wait on one another. */
	"pool-claim": {
		fences: [
			"root lease row FOR KEY SHARE",
			"root run row FOR SHARE, then pool control",
			"ready work row FOR UPDATE SKIP LOCKED",
		],
		conformance: "many hosts claim, commit and complete concurrently: no double claim, no lost settle (#5102)",
	},
	/** `SqlPoolQueue.renew`, `extend` and `heartbeat`: the attempt's lease, its claim confirmation and usage report. */
	"pool-heartbeat": {
		fences: ["root lease row FOR KEY SHARE", "attempt's work row FOR UPDATE", "root usage totals row"],
		conformance: "claim, commit, heartbeat, complete and takeover run concurrently without a deadlock (#5102)",
	},
	/** `SqlPoolQueue.commit` of a checkpoint or a session: the event takes the run's next sequence under its run row. */
	"pool-commit": {
		fences: [
			"the database-wide serial lock, shared, only when the checkpoint records worktree snapshots (before every row lock)",
			"root lease row FOR KEY SHARE",
			"attempt's work row FOR UPDATE",
			"root run row FOR UPDATE (FOR SHARE without an event), then pool control and the snapshots' stored blobs",
			"root usage totals row",
		],
		conformance: "32 concurrent writers commit one event per key with a dense sequence (#5102)",
	},
	/** `SqlPoolQueue.complete`: the result and the work row's final state. */
	"pool-complete": {
		fences: [
			"root lease row FOR KEY SHARE",
			"attempt's work row FOR UPDATE",
			"root run row FOR SHARE, then pool control",
		],
		conformance: "many hosts claim, commit and complete concurrently: no double claim, no lost settle (#5102)",
	},
	/**
	 * Intercom's broker leases (`openSqlBrokerLeaseStore`): `acquire` is one upsert whose guard takes the row only while
	 * it is free, stale or the acquirer's own, `renew` and `release` one `UPDATE` guarded by holder and fencing token, and
	 * `renewMany` those updates in (kind, key) order. Each decides on its own row lock, never on an earlier read (#6560).
	 * On PostgreSQL a first acquisition takes its order from the lease order sequence, which waits for nothing; where
	 * `atomic storage migrate` has not created it yet, `acquire`'s statement first upserts the acquisition-order counter
	 * row instead, which no other path locks.
	 */
	"intercom-lease": {
		fences: [
			"acquire only, without the order sequence: the acquisition-order counter row, by the statement's own upsert",
			"each lease row, by its own guarded upsert or UPDATE, in (kind, key) order",
		],
		conformance:
			"many brokers acquire, renew and release one lease concurrently: never two holders, fencing tokens strictly increase, a stale holder's renewal fails (#6560)",
	},
	/** Intercom's lost-recipient sweep returns only the asks its guarded UPDATE marks ended. */
	"intercom-lost-ask": {
		fences: [
			"the sweep leader's exact lease and the recipient's presence rows, FOR SHARE NOWAIT",
			"open ask rows, in insertion order FOR UPDATE SKIP LOCKED before marking",
		],
		conformance: "concurrent lost-recipient sweeps return an ask once and never queue on advisory locks (#6831)",
	},
	/**
	 * Intercom's wake-up hint log (`intercom_wakeups`): a hint is a row inserted once and deleted by its id or its age,
	 * and no write reads the log to decide what to write, so its writers take no lock domain: the bus's `publish`
	 * inserts a hint and notifies in one transaction that commits both, an outbox enqueue inserts one inside its own
	 * transaction, and the bus's poll and pruning delete rows in single statements (#6560).
	 */
	"intercom-wakeup-hint": {
		fences: ["none: the new hint row only, by its own INSERT"],
		conformance: "delivers each hint published at once from several connections exactly once (#6560)",
	},
	/**
	 * Intercom's outbox rows and sent-message reservations (`openSqlOutboxStore`, `openSqlSentMessageAuthority`), which
	 * left the outbox's one lock domain (#6560). A claim reads its recipient's undelivered rows `FOR UPDATE` in sequence
	 * order, then claims them; a single claim's renewal, saving report, release and settlement are each one `UPDATE`
	 * guarded by message id, claimant, token and state; batched `markDelivered`, `renewClaims`, `releaseClaims`, expiry
	 * and `releaseClaimsOf` lock their rows in sequence order in a subquery; a reservation, an acceptance and a forget
	 * are each one statement on the message's row, guarded by its digest. Each decides on the rows it locks, never on an
	 * earlier read. They exclude the database-wide transactions an older broker runs on these tables (`excludesSerial`).
	 * A send itself is a serial transaction of its recipient's domain.
	 */
	"intercom-outbox-row": {
		fences: [
			"outbox rows, FOR UPDATE in sequence order (claim, markDelivered batch, renewClaims, releaseClaims, expiry, releaseClaimsOf), or one row by its own guarded UPDATE",
			"one sent-message row, by its own guarded INSERT, UPDATE or DELETE",
		],
		conformance:
			"a send to one recipient does not wait while another recipient's claim holds its rows; sends to one recipient keep their order and suppress duplicates (#6560)",
	},
	/**
	 * A cleanup's claim of a lapsed fork staging transfer (`cleanupForkStaging`): it reads one lapsed lease row `FOR
	 * UPDATE SKIP LOCKED`, then takes it over with one `UPDATE` guarded by the lease still being lapsed, so it never waits
	 * for a live transfer whose writer or publication holds its lease, and two claims never take one transfer. Any lapsed
	 * transfer may be claimed in any order. The claim names no transfer before it reads, so it takes no lock domain; the
	 * owner's writes and the cleanup's removals are serial transactions of the transfer's own domain, and each decides on
	 * the lease row it locks by its token first (#6560).
	 */
	"fork-staging-claim": {
		fences: ["one lapsed lease row of the staging table, FOR UPDATE SKIP LOCKED, then its guarded UPDATE"],
		conformance:
			"concurrent cleanups take each lapsed transfer over once and never a live one, beside staging clones (#6560)",
	},
	/**
	 * A schema setup that hosts opening a new database at once run once (`setUpStorageOnce`): its first statement tries,
	 * without waiting, the advisory locks every setup of the same objects takes (the prefix's setup lock, and for a
	 * domain's migration that domain's lock and the database's, shared, as an earlier build's migration takes them), and
	 * the setup runs only where it took them all. A process that finds one taken waits outside any transaction until the
	 * setup is recorded, so the hosts never queue for the lock (#6560).
	 */
	"schema-setup": {
		fences: ["the setup's advisory locks, all tried by its first statement without waiting"],
		conformance:
			"many hosts open a new database at once: each schema is set up once, every host opens, and none waits in a lock queue (#6560)",
	},
	/** Snapshot reference writers and cleanup select the database's coordination mode in the transaction. */
	"snapshot-epoch": {
		fences: [
			"shared epoch transition gate",
			"legacy database key only in compatibility mode",
			"domain key if required",
		],
		conformance: "an ordinary session writer commits while an older collector holds the old key (#6832)",
	},
	/** Snapshot cleanup backs off outside the transaction if either advisory lock is busy. */
	"snapshot-collection": {
		fences: [
			"claim bookkeeping: try the database lock shared, then try the collection table's lock exclusively, then update the claim row",
			"data batches: try the legacy database lock exclusively, then recheck the claim and the data before writing",
		],
		conformance:
			"busy snapshot collection does not queue ahead of session writers, then deletes the orphaned blobs (#6831)",
	},
	/**
	 * `SqlSessionOpenMarkers.put` and `remove` on PostgreSQL: `put` takes the session's open advisory lock shared in the
	 * same single-statement transaction as its upsert so concurrent opens never wait on one another while an in-place
	 * tool-output trim taking the exclusive lock either sees the marker or commits first; `remove` deletes one
	 * `(session_id, token)` row. Both key their local queue by `(table, session_id, token)` so a marker's own put/remove
	 * keep their order without head-of-line blocking other sessions or other holders.
	 */
	"session-open-marker": {
		fences: [
			"put: shared session open advisory lock, then single-row upsert on (session_id, token)",
			"remove: single-row delete on (session_id, token)",
			"admission check: shared session open advisory lock, then a read of the session's revision and the marker's heartbeat age in a later snapshot",
		],
		conformance:
			"concurrent opens share the lock without blocking one another, wait only for an active trim of the same session, and trim sees markers committed before its exclusive lock",
	},
	/**
	 * `SqlRateBuckets.acquire` and `cooldown`: one `UPDATE … RETURNING` (or upsert) of the scope's bucket row, which locks
	 * no pool row, so it orders after none of them (#4768).
	 */
	"rate-bucket": {
		fences: ["the scope's rate bucket row, by its own UPDATE"],
		conformance: "many hosts acquire from one rate bucket concurrently and never take more than it allows (#4768)",
	},
} as const satisfies Readonly<Record<string, FencedPathAudit>>;

export type FencedPathName = keyof typeof FENCED_PATHS;

/** The audit record of a fenced path. */
export function fencedPathAudit(name: FencedPathName): FencedPathAudit {
	return FENCED_PATHS[name];
}

/** The `FencedPathId` that lets an audited path run `{ kind: "fenced", audit }` transactions. */
export function fencedPath(name: FencedPathName): FencedPathId {
	return name as FencedPathId;
}
