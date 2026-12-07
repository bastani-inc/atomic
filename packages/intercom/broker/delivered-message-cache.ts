import { createHmac, randomBytes } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fchmodSync,
	fstatSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DELIVERED_MESSAGE_TTL_MS } from "../retry-policy.js";
import { recordSyncDelayMs, recordSyncFails, takeCommitFault } from "./crash-points.js";
import { type RecordSyncer, startRecordSyncer } from "./record-syncer.js";
import { prepareStoreFiles, type StorePreparationOptions } from "./store-preparation.js";

export const DELIVERED_MESSAGE_MAX_ENTRIES = 10_000;
/** Upper bound for persisted authority bytes (signatures are fixed-size HMAC digests). */
export const DELIVERED_MESSAGE_MAX_BYTES = 64 * 1024 * 1024;
/** How long a durable write waits for another connection's write lock before it fails. */
const DATABASE_BUSY_TIMEOUT_MS = 5_000;
/**
 * #5096: how long `forget` waits for the write lock. SQLite calls are synchronous, so a delete waiting out the full
 * busy timeout stalls the broker's event loop and every session on it; the delete is cleanup the broker retries.
 */
export const FORGET_BUSY_TIMEOUT_MS = 50;
const AUTHORITY_KEY_BYTES = 32;
const AUTHORITY_DIGEST_PATTERN = /^[a-f0-9]{64}$/u;

export type DeliveredMessageMatch = "miss" | "match" | "conflict" | "uncertain" | "invalid";
export type DeliveredMessageRecordResult = "recorded" | "match" | "conflict" | "uncertain" | "capacity" | "invalid";
export type DeliveredMessageAcceptResult = "accepted" | "conflict" | "invalid";

export interface DeliveredQuestionRoute {
	readonly targetSessionId: string;
	readonly senderGroupIdentity: string;
}

interface DeliveredMessage {
	state: "reserved" | "accepted";
	deliveredAt: number;
	signature: string;
	targetIdentity?: string;
	questionRoute?: DeliveredQuestionRoute;
	questionAnswered?: boolean;
}

interface SqliteStatement {
	get(...params: Array<string | number | null>): Record<string, unknown> | undefined;
	run(...params: Array<string | number | null>): { changes: number | bigint };
}

interface SqliteDatabase {
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
	close(): void;
}

function validStoredString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function entryByteSize(messageId: string, delivered: DeliveredMessage): number {
	return [
		messageId,
		delivered.signature,
		delivered.targetIdentity,
		delivered.questionRoute?.targetSessionId,
		delivered.questionRoute?.senderGroupIdentity,
	].reduce((total, value) => total + (value === undefined ? 0 : Buffer.byteLength(value)), 0);
}

function parseStoredMessage(row: Record<string, unknown> | undefined): DeliveredMessage | undefined | "invalid" {
	if (row === undefined) return undefined;
	if (
		(row.state !== "reserved" && row.state !== "accepted") ||
		!validStoredString(row.signature) ||
		!AUTHORITY_DIGEST_PATTERN.test(row.signature) ||
		typeof row.delivered_at !== "number" ||
		!Number.isSafeInteger(row.delivered_at) ||
		row.delivered_at < 0 ||
		(row.target_identity !== null && !validStoredString(row.target_identity)) ||
		(row.question_answered !== 0 && row.question_answered !== 1)
	) {
		return "invalid";
	}
	const questionValues = [row.question_target_session_id, row.question_sender_group_identity];
	const hasQuestionRoute = questionValues.some((value) => value !== null);
	if (hasQuestionRoute && !questionValues.every(validStoredString)) return "invalid";
	return {
		state: row.state,
		deliveredAt: row.delivered_at,
		signature: row.signature,
		questionAnswered: row.question_answered === 1,
		...(typeof row.target_identity === "string" ? { targetIdentity: row.target_identity } : {}),
		...(hasQuestionRoute
			? {
					questionRoute: {
						targetSessionId: row.question_target_session_id as string,
						senderGroupIdentity: row.question_sender_group_identity as string,
					},
				}
			: {}),
	};
}

/** A new send whose delivery record could not be saved was not forwarded: sending it again is safe. */
export const DELIVERY_NOT_RECORDED_REASON =
	"Intercom could not save this message's delivery record, so it was not sent; send it again";

/**
 * A send that may have reached its recipient (forwarded now or by an earlier attempt) whose record could not be saved:
 * its outcome is uncertain, and sending it again could deliver it twice.
 */
export const DELIVERY_NOT_CONFIRMED_REASON =
	"Intercom could not save the record that this message reached its recipient, so it may or may not have arrived; check with the recipient before you send it again";

/**
 * Runs `then` once every write `cache` holds is durable, at once when none waits for its commit; `failed` when the
 * commit failed. An answer decided on the cache's records (`delivered`, an answered question) goes out through this.
 * Call it in the same turn as the writes it covers: called after a yield, it answers for whatever batch is open then
 * (see {@link DeliveredMessageCache.durable}).
 */
export function afterDurable(
	cache: Partial<Pick<DeliveredMessageCache, "durable">>,
	then: () => void,
	failed: () => void,
): void {
	const durable = typeof cache.durable === "function" ? cache.durable() : undefined;
	if (durable === undefined) then();
	else durable.then(then, failed);
}

/** Authority-key path derived without introducing another user setting. */
export function getDeliveredMessageAuthorityKeyPath(storagePath: string): string {
	return storagePath.endsWith(".sqlite") ? `${storagePath.slice(0, -".sqlite".length)}.key` : `${storagePath}.key`;
}

function restrictMode(path: string, mode: number): void {
	if (process.platform !== "win32") chmodSync(path, mode);
}

function restrictFdMode(fd: number, mode: number): void {
	if (process.platform !== "win32") fchmodSync(fd, mode);
}

function restrictModeIfPresent(path: string, mode: number): void {
	if (process.platform === "win32") return;
	try {
		chmodSync(path, mode);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function restrictExistingAuthorityArtifacts(storagePath: string, keyPath: string): void {
	for (const path of [storagePath, `${storagePath}-wal`, `${storagePath}-shm`, keyPath]) {
		restrictModeIfPresent(path, 0o600);
	}
}

function openIfPresent(path: string): number | undefined {
	try {
		return openSync(path, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Present only while a broker creates the pair, so a pair whose creation was cut short is known to hold nothing. */
function getDeliveredMessageAuthorityCreatingPath(storagePath: string): string {
	return `${getDeliveredMessageAuthorityKeyPath(storagePath)}.creating`;
}

/**
 * Prepare a paired database and key. A missing half of an existing pair is not
 * recreated: accepted authority may have been lost, so startup must fail closed.
 * A pair whose creation was cut short, by a broker stopped while it started, never
 * held anything, so it is created afresh.
 */
function prepareDurableAuthority(storagePath: string, directoryExists = false): Buffer | undefined {
	const directory = dirname(storagePath);
	const keyPath = getDeliveredMessageAuthorityKeyPath(storagePath);
	const creatingPath = getDeliveredMessageAuthorityCreatingPath(storagePath);
	if (!directoryExists) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		restrictMode(directory, 0o700);
	}

	const interruptedFd = openIfPresent(creatingPath);
	const hadInterruptedCreation = interruptedFd !== undefined;
	if (interruptedFd !== undefined) {
		try {
			restrictFdMode(interruptedFd, 0o600);
		} finally {
			closeSync(interruptedFd);
		}
		for (const path of [keyPath, storagePath, `${storagePath}-wal`, `${storagePath}-shm`]) rmSync(path, { force: true });
	} else {
		const databaseFd = openIfPresent(storagePath);
		let keyFd: number | undefined;
		try {
			keyFd = openIfPresent(keyPath);
			if (databaseFd !== undefined && keyFd !== undefined) {
				restrictFdMode(databaseFd, 0o600);
				restrictFdMode(keyFd, 0o600);
				restrictModeIfPresent(`${storagePath}-wal`, 0o600);
				restrictModeIfPresent(`${storagePath}-shm`, 0o600);
				const key = readFileSync(keyFd);
				return key.length === AUTHORITY_KEY_BYTES ? key : undefined;
			}
			if (databaseFd !== undefined || keyFd !== undefined) {
				if (databaseFd !== undefined) restrictFdMode(databaseFd, 0o600);
				if (keyFd !== undefined) restrictFdMode(keyFd, 0o600);
				restrictModeIfPresent(`${storagePath}-wal`, 0o600);
				restrictModeIfPresent(`${storagePath}-shm`, 0o600);
				return undefined;
			}
		} finally {
			if (databaseFd !== undefined) closeSync(databaseFd);
			if (keyFd !== undefined) closeSync(keyFd);
		}
	}

	if (!hadInterruptedCreation) {
		const creatingFd = openSync(creatingPath, "wx", 0o600);
		try {
			restrictFdMode(creatingFd, 0o600);
		} finally {
			closeSync(creatingFd);
		}
	}
	const key = randomBytes(AUTHORITY_KEY_BYTES);
	const keyFd = openSync(keyPath, "wx", 0o600);
	try {
		restrictFdMode(keyFd, 0o600);
		writeFileSync(keyFd, key);
	} finally {
		closeSync(keyFd);
	}
	const databaseFd = openSync(storagePath, "wx", 0o600);
	try {
		restrictFdMode(databaseFd, 0o600);
	} finally {
		closeSync(databaseFd);
	}
	restrictExistingAuthorityArtifacts(storagePath, keyPath);
	unlinkSync(creatingPath);
	return key;
}

/** The connection settings of the delivery-record file, set before its schema. */
const DELIVERED_MESSAGES_SETTINGS = [
	"PRAGMA journal_mode = WAL",
	"PRAGMA synchronous = FULL",
	"PRAGMA trusted_schema = OFF",
] as const;

/** The delivery records' table: each statement leaves a file that already has it as it is. */
const DELIVERED_MESSAGES_SCHEMA = `
	CREATE TABLE IF NOT EXISTS delivered_messages (
		state TEXT NOT NULL CHECK (state IN ('reserved', 'accepted')),
		message_id TEXT PRIMARY KEY NOT NULL,
		signature TEXT NOT NULL,
		delivered_at INTEGER NOT NULL,
		target_identity TEXT,
		question_target_session_id TEXT,
		question_sender_group_identity TEXT,
		question_answered INTEGER NOT NULL DEFAULT 0 CHECK (question_answered IN (0, 1))
	) STRICT;
	CREATE INDEX IF NOT EXISTS delivered_messages_age
		ON delivered_messages(delivered_at);
`;

/**
 * Makes the delivery-record file at `storagePath` ready before a cache opens it: its key and file are made, or checked,
 * as the cache makes them, then its journal mode and schema are written on a thread of its own, so the cache that then
 * opens it writes nothing to make it and never waits for the disk to sync. A pair the cache would refuse is left as it
 * is, for the cache to refuse.
 */
export async function prepareDeliveredMessagesFile(
	storagePath: string,
	directoryExists = false,
	options: StorePreparationOptions = {},
): Promise<void> {
	if (prepareDurableAuthority(storagePath, directoryExists) === undefined) return;
	await prepareStoreFiles(
		[
			{
				path: storagePath,
				busyTimeoutMs: DATABASE_BUSY_TIMEOUT_MS,
				settings: DELIVERED_MESSAGES_SETTINGS,
				schema: DELIVERED_MESSAGES_SCHEMA,
			},
		],
		options,
	);
}

export class InMemoryDeliveredMessageCache {
	private readonly delivered = new Map<string, DeliveredMessage>();
	private retainedBytes = 0;

	constructor(
		private readonly ttlMs = DELIVERED_MESSAGE_TTL_MS,
		private readonly maxEntries = DELIVERED_MESSAGE_MAX_ENTRIES,
		private readonly maxBytes = DELIVERED_MESSAGE_MAX_BYTES,
	) {}

	lookup(messageId: string, signature: string, now = Date.now()): DeliveredMessageMatch {
		return validStoredString(signature) ? this.lookupEntry(messageId, signature, undefined, false, now) : "invalid";
	}

	lookupForTarget(
		messageId: string,
		signature: string,
		targetIdentity: string,
		now = Date.now(),
	): DeliveredMessageMatch {
		return validStoredString(signature) ? this.lookupEntry(messageId, signature, targetIdentity, true, now) : "invalid";
	}

	lookupQuestionTarget(
		messageId: string,
		signature: string,
		senderGroupIdentity: string,
		now = Date.now(),
	): string | undefined {
		if (!validStoredString(signature)) return undefined;
		this.pruneMemory(now);
		const delivered = this.delivered.get(messageId);
		if (
			delivered === undefined ||
			delivered.state !== "accepted" ||
			now - delivered.deliveredAt > this.ttlMs ||
			delivered.signature !== signature ||
			delivered.questionRoute?.senderGroupIdentity !== senderGroupIdentity
		) {
			return undefined;
		}
		return delivered.questionRoute.targetSessionId;
	}

	isQuestionAnswered(messageId: string): boolean {
		return this.delivered.get(messageId)?.questionAnswered === true;
	}

	settleQuestion(messageId: string): void {
		const delivered = this.delivered.get(messageId);
		if (delivered === undefined || delivered.state !== "accepted" || delivered.questionRoute === undefined) return;
		delivered.questionAnswered = true;
	}

	record(
		messageId: string,
		signature: string,
		now = Date.now(),
		targetIdentity?: string,
	): DeliveredMessageRecordResult {
		return this.recordEntry(messageId, { state: "accepted", deliveredAt: now, signature, targetIdentity });
	}

	recordQuestion(
		messageId: string,
		signature: string,
		questionRoute: DeliveredQuestionRoute,
		now = Date.now(),
		targetIdentity?: string,
	): DeliveredMessageRecordResult {
		return this.recordEntry(messageId, {
			state: "accepted",
			deliveredAt: now,
			signature,
			targetIdentity,
			questionRoute,
		});
	}

	reserve(
		messageId: string,
		signature: string,
		now = Date.now(),
		targetIdentity?: string,
	): DeliveredMessageRecordResult {
		return this.recordEntry(messageId, { state: "reserved", deliveredAt: now, signature, targetIdentity });
	}

	reserveQuestion(
		messageId: string,
		signature: string,
		questionRoute: DeliveredQuestionRoute,
		now = Date.now(),
		targetIdentity?: string,
	): DeliveredMessageRecordResult {
		return this.recordEntry(messageId, {
			state: "reserved",
			deliveredAt: now,
			signature,
			targetIdentity,
			questionRoute,
		});
	}

	accept(messageId: string, signature: string, targetIdentity?: string): DeliveredMessageAcceptResult {
		if (!validStoredString(signature)) return "invalid";
		const existing = this.delivered.get(messageId);
		if (existing === undefined) return "invalid";
		if (existing.signature !== signature || existing.targetIdentity !== targetIdentity) return "conflict";
		existing.state = "accepted";
		return "accepted";
	}

	forget(messageId: string, signature: string): void {
		if (!validStoredString(signature)) return;
		const delivered = this.delivered.get(messageId);
		if (delivered?.signature === signature) {
			this.retainedBytes -= entryByteSize(messageId, delivered);
			this.delivered.delete(messageId);
		}
	}

	close(): void {}

	private lookupEntry(
		messageId: string,
		signature: string,
		targetIdentity: string | undefined,
		requireTargetIdentity: boolean,
		now: number,
	): DeliveredMessageMatch {
		this.pruneMemory(now);
		const delivered = this.delivered.get(messageId);
		if (delivered === undefined || now - delivered.deliveredAt > this.ttlMs) return "miss";
		if (delivered.signature !== signature) return "conflict";
		if (requireTargetIdentity && delivered.targetIdentity !== targetIdentity) return "conflict";
		if (delivered.state === "reserved") return "uncertain";
		return "match";
	}

	private recordEntry(messageId: string, delivered: DeliveredMessage): DeliveredMessageRecordResult {
		if (!validStoredString(messageId) || !validStoredString(delivered.signature)) return "invalid";
		if (
			!Number.isSafeInteger(delivered.deliveredAt) ||
			delivered.deliveredAt < 0 ||
			(delivered.targetIdentity !== undefined && !validStoredString(delivered.targetIdentity)) ||
			(delivered.questionRoute !== undefined &&
				(!validStoredString(delivered.questionRoute.targetSessionId) ||
					!validStoredString(delivered.questionRoute.senderGroupIdentity)))
		) {
			return "invalid";
		}
		if (entryByteSize(messageId, delivered) > this.maxBytes) return "capacity";
		this.pruneMemory(delivered.deliveredAt);
		const existing = this.delivered.get(messageId);
		if (existing !== undefined) {
			if (existing.signature !== delivered.signature || existing.targetIdentity !== delivered.targetIdentity) {
				return "conflict";
			}
			return existing.state === "accepted" ? "match" : "uncertain";
		}
		const size = entryByteSize(messageId, delivered);
		if (this.delivered.size >= this.maxEntries || this.retainedBytes + size > this.maxBytes) return "capacity";
		this.delivered.set(messageId, delivered);
		this.retainedBytes += size;
		return "recorded";
	}

	private pruneMemory(now: number): void {
		for (const [messageId, delivered] of this.delivered) {
			if (now - delivered.deliveredAt <= this.ttlMs) continue;
			this.delivered.delete(messageId);
			this.retainedBytes -= entryByteSize(messageId, delivered);
		}
	}
}

/**
 * Bounded durable operation authority. The broker uses a SQLite-backed instance;
 * tests may omit `storagePath` for an isolated in-memory authority. Durable
 * signatures are keyed SHA-256 HMACs, so message and attachment content never
 * reaches SQLite and low-entropy payloads cannot be tested without the paired
 * owner-only key file. A reservation is written before forwarding and promoted
 * to accepted after a confirmed write.
 */
export class DeliveredMessageCache {
	private readonly delivered = new Map<string, DeliveredMessage>();
	private retainedBytes = 0;
	private readonly database?: SqliteDatabase;
	private readonly authorityKey?: Buffer;
	private readonly storagePath?: string;
	private storageInvalid = false;
	/**
	 * The writes made since the last commit: they share one transaction, committed (one sync) once the current turn's
	 * other work is done. `durable` resolves when it commits; nothing a write decides goes out before then.
	 */
	private batch?: { readonly committed: Promise<void>; resolve(): void; reject(error: unknown): void; failing?: true };
	/** The committed batches whose sync has not answered yet, oldest first. */
	private readonly unsynced: Array<{ readonly committed: Promise<void>; resolve(): void; reject(error: unknown): void }> =
		[];
	/** Set as the cache closes: what it synced itself settles its batches, not the syncer's ended thread. */
	private closing = false;
	/** The log this connection writes, opened once as the cache opened: what the syncs are made on. */
	private walFd?: number;
	/** Syncs what this cache commits off the caller's thread; undefined when it commits with a sync of its own. */
	private syncer?: RecordSyncer;

	constructor(
		private readonly ttlMs = DELIVERED_MESSAGE_TTL_MS,
		private readonly maxEntries = DELIVERED_MESSAGE_MAX_ENTRIES,
		storagePath?: string,
		private readonly maxBytes = DELIVERED_MESSAGE_MAX_BYTES,
		/** The file's directory exists already (the broker holds it): it is not made again. */
		directoryExists = false,
	) {
		if (storagePath === undefined) return;
		this.storagePath = storagePath;
		let database: SqliteDatabase | undefined;
		try {
			const authorityKey = prepareDurableAuthority(storagePath, directoryExists);
			if (authorityKey === undefined) {
				this.storageInvalid = true;
				return;
			}
			this.authorityKey = authorityKey;
			database = new DatabaseSync(storagePath) as unknown as SqliteDatabase;
			database.exec(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
			for (const setting of DELIVERED_MESSAGES_SETTINGS) database.exec(setting);
			database.exec("BEGIN IMMEDIATE");
			const layout = database
				.prepare(`
					SELECT
						(SELECT count(*) FROM pragma_table_info('delivered_messages')) AS columns,
						(SELECT count(*) FROM pragma_table_info('delivered_messages') WHERE name = 'question_answered') AS answered
				`)
				.get() as { columns: number; answered: number } | undefined;
			if (layout !== undefined && layout.columns > 0 && layout.answered === 0) {
				database.exec("DROP TABLE delivered_messages");
			}
			database.exec(DELIVERED_MESSAGES_SCHEMA);
			database.exec("COMMIT");
			database
				.prepare("SELECT state, signature, delivered_at, target_identity, question_answered FROM delivered_messages LIMIT 0")
				.get();
			restrictExistingAuthorityArtifacts(storagePath, getDeliveredMessageAuthorityKeyPath(storagePath));
		} catch {
			database?.close();
			try {
				restrictExistingAuthorityArtifacts(storagePath, getDeliveredMessageAuthorityKeyPath(storagePath));
			} catch {
				// Storage is already invalid; permission correction is best-effort here.
			}
			this.storageInvalid = true;
			return;
		}
		this.database = database;
		// From here on a commit writes the log without syncing it on this thread: a thread of its own syncs it (and copies it
		// into the database once it has grown), and a batch counts as durable only once that sync answered.
		let syncer: RecordSyncer | undefined;
		let wal: number | undefined;
		try {
			// The log this connection writes, opened here, right after the connection's statements above opened it: every sync
			// is made on this file, never on one that takes its name later. Without it, commits sync on this thread.
			wal = openSync(`${storagePath}-wal`, "r+");
			syncer = startRecordSyncer(storagePath, {
				busyTimeoutMs: DATABASE_BUSY_TIMEOUT_MS,
				delayMs: recordSyncDelayMs(),
				fails: recordSyncFails(),
			});
			database.exec("PRAGMA synchronous = NORMAL");
			database.exec("PRAGMA wal_autocheckpoint = 0");
			this.syncer = syncer;
			this.walFd = wal;
		} catch {
			// Without a thread to sync on, each commit syncs on this one, as before.
			syncer?.stop();
			if (wal !== undefined) closeSync(wal);
			try {
				database.exec("PRAGMA synchronous = FULL");
			} catch {
				// The setting it had kept.
			}
		}
	}

	lookup(messageId: string, signature: string, now = Date.now()): DeliveredMessageMatch {
		const authority = this.signatureAuthority(signature);
		return authority === undefined ? "invalid" : this.lookupEntry(messageId, authority, undefined, false, now);
	}

	lookupForTarget(
		messageId: string,
		signature: string,
		targetIdentity: string,
		now = Date.now(),
	): DeliveredMessageMatch {
		const authority = this.signatureAuthority(signature);
		return authority === undefined ? "invalid" : this.lookupEntry(messageId, authority, targetIdentity, true, now);
	}

	lookupQuestionTarget(
		messageId: string,
		signature: string,
		senderGroupIdentity: string,
		now = Date.now(),
	): string | undefined {
		const authority = this.signatureAuthority(signature);
		if (authority === undefined) return undefined;
		this.prune(now);
		const delivered = this.read(messageId);
		if (
			delivered === undefined ||
			delivered === "invalid" ||
			delivered.state !== "accepted" ||
			now - delivered.deliveredAt > this.ttlMs ||
			delivered.signature !== authority ||
			delivered.questionRoute?.senderGroupIdentity !== senderGroupIdentity
		) {
			return undefined;
		}
		return delivered.questionRoute.targetSessionId;
	}

	isQuestionAnswered(messageId: string): boolean {
		if (this.storageInvalid) return true;
		const delivered = this.read(messageId);
		return delivered === "invalid" || delivered?.questionAnswered === true;
	}

	settleQuestion(messageId: string): void {
		try {
			const delivered = this.read(messageId);
			if (
				delivered === undefined ||
				delivered === "invalid" ||
				delivered.state !== "accepted" ||
				delivered.questionRoute === undefined
			) return;
			if (this.database === undefined) {
				delivered.questionAnswered = true;
				return;
			}
			this.joinBatch(this.database);
			this.database
				.prepare("UPDATE delivered_messages SET question_answered = 1 WHERE message_id = ?")
				.run(messageId);
		} catch {
			this.storageInvalid = true;
		}
	}

	record(
		messageId: string,
		signature: string,
		now = Date.now(),
		targetIdentity?: string,
	): DeliveredMessageRecordResult {
		return this.recordWithSignature(messageId, { state: "accepted", deliveredAt: now, signature, targetIdentity });
	}

	recordQuestion(
		messageId: string,
		signature: string,
		questionRoute: DeliveredQuestionRoute,
		now = Date.now(),
		targetIdentity?: string,
	): DeliveredMessageRecordResult {
		return this.recordWithSignature(messageId, {
			state: "accepted",
			deliveredAt: now,
			signature,
			targetIdentity,
			questionRoute,
		});
	}

	reserve(
		messageId: string,
		signature: string,
		now = Date.now(),
		targetIdentity?: string,
	): DeliveredMessageRecordResult {
		return this.recordWithSignature(messageId, { state: "reserved", deliveredAt: now, signature, targetIdentity });
	}

	reserveQuestion(
		messageId: string,
		signature: string,
		questionRoute: DeliveredQuestionRoute,
		now = Date.now(),
		targetIdentity?: string,
	): DeliveredMessageRecordResult {
		return this.recordWithSignature(messageId, {
			state: "reserved",
			deliveredAt: now,
			signature,
			targetIdentity,
			questionRoute,
		});
	}

	accept(messageId: string, signature: string, targetIdentity?: string): DeliveredMessageAcceptResult {
		const authority = this.signatureAuthority(signature);
		if (authority === undefined) return "invalid";
		const existing = this.read(messageId);
		if (existing === undefined || existing === "invalid") return "invalid";
		if (existing.signature !== authority || existing.targetIdentity !== targetIdentity) return "conflict";
		if (existing.state === "accepted") return "accepted";
		if (this.database === undefined) {
			existing.state = "accepted";
			return "accepted";
		}
		this.joinBatch(this.database);
		const updated = this.database
			.prepare("UPDATE delivered_messages SET state = 'accepted' WHERE message_id = ? AND signature = ?")
			.run(messageId, authority);
		return Number(updated.changes) === 1 ? "accepted" : "invalid";
	}

	/** Remove only the exact pre-forward reservation after a proven write failure. */
	forget(messageId: string, signature: string): void {
		const authority = this.signatureAuthority(signature);
		if (authority === undefined) return;
		if (this.database === undefined) {
			const delivered = this.delivered.get(messageId);
			if (delivered?.signature === authority) {
				this.retainedBytes -= entryByteSize(messageId, delivered);
				this.delivered.delete(messageId);
			}
			return;
		}
		// A held write lock fails this delete in milliseconds rather than stalling the caller; the caller retries it.
		this.database.exec(`PRAGMA busy_timeout = ${FORGET_BUSY_TIMEOUT_MS}`);
		try {
			this.joinBatch(this.database);
			this.database
				.prepare("DELETE FROM delivered_messages WHERE message_id = ? AND signature = ?")
				.run(messageId, authority);
		} finally {
			this.database.exec(`PRAGMA busy_timeout = ${DATABASE_BUSY_TIMEOUT_MS}`);
		}
	}

	/**
	 * Answers for what this cache can read: resolves once every write made so far is durable (committed and synced), or
	 * rejects when its commit failed; undefined when no write is waiting to be committed or synced, since every record a
	 * lookup can find is then durable. A message forwarded or confirmed on a decision this cache made waits for it first. A
	 * batch that is committed but not yet synced is still waited for: its records are read, but a crash of the machine
	 * could lose them. A writer takes the answer in the same turn as its write and may await it later. Asked after that
	 * write's batch ended, it answers for the batch open or syncing at that moment, or is undefined when none is, whether
	 * or not the writer's batch failed; a lookup cannot tell the writer either, as another write of the same message may
	 * have recorded it again.
	 */
	durable(): Promise<void> | undefined {
		return this.batch?.committed ?? this.unsynced.at(-1)?.committed;
	}

	/**
	 * Settles once every write outstanding now has settled, durable or not: the open batch and every committed batch still
	 * waiting for its sync. Undefined when none is outstanding. A reply that must not overtake what those writes decide
	 * (the startup barrier) waits for it: `durable` answers for the latest batch alone, and rejects as soon as that one
	 * fails to commit, while an earlier batch may still be syncing with what it decided not yet sent.
	 */
	settled(): Promise<void> | undefined {
		const outstanding = this.unsynced.map((batch) => batch.committed);
		if (this.batch !== undefined) outstanding.push(this.batch.committed);
		if (outstanding.length === 0) return undefined;
		return Promise.allSettled(outstanding).then(() => undefined);
	}

	close(): void {
		this.commitBatch();
		this.closing = true;
		// What was committed but not yet synced is flushed here, on this thread, before the connection closes, as well as it
		// can be. Every batch still waiting is refused all the same: the syncing thread may have failed its sync with the
		// answer not yet read here, and a sync that succeeds after one that failed does not show the records reached the
		// disk.
		if (this.unsynced.length > 0) {
			const waiting = this.unsynced.splice(0);
			try {
				if (this.walFd !== undefined) fsyncSync(this.heldLog(this.walFd));
			} catch {
				// Refused below in any case.
			}
			const unconfirmed = new Error("the delivery records were closed before their sync was confirmed");
			for (const batch of waiting) batch.reject(unconfirmed);
		}
		this.syncer?.stop();
		if (this.walFd !== undefined) {
			try {
				closeSync(this.walFd);
			} catch {
				// Already closed with the process's other descriptors.
			}
			this.walFd = undefined;
		}
		this.restrictArtifacts();
		this.database?.close();
		this.restrictArtifacts();
	}

	/**
	 * `wal`, while the log's path still names it: a log moved or replaced at its path is not the one recovery reads after
	 * a crash, so nothing synced in it is known to be durable.
	 */
	private heldLog(wal: number): number {
		const held = fstatSync(wal);
		const atPath = statSync(`${this.storagePath}-wal`);
		if (held.ino !== atPath.ino || held.dev !== atPath.dev) throw new Error("the log at its path is not the one the database writes");
		return wal;
	}

	/** Makes the next write part of the open batch, opening one (and scheduling its commit) when none is open. */
	private joinBatch(database: SqliteDatabase): void {
		if (this.batch !== undefined) return;
		database.exec("BEGIN IMMEDIATE");
		let resolve = (): void => {};
		let reject = (_error: unknown): void => {};
		const committed = new Promise<void>((settle, fail) => {
			resolve = settle;
			reject = fail;
		});
		// A batch nobody waits for may still fail; its failure is reported to whoever waits, not as unhandled.
		committed.catch(() => {});
		this.batch = { committed, resolve, reject };
		setImmediate(() => this.commitBatch());
	}

	/**
	 * Commits the open batch: every write since it opened becomes durable at once, with one sync. With a syncer, the
	 * commit only writes the log, and the sync runs on the syncer's thread; the batch waits for it.
	 */
	private commitBatch(): void {
		const batch = this.batch;
		if (batch === undefined || this.database === undefined) return;
		this.batch = undefined;
		try {
			if (batch.failing === true) throw new Error("disk I/O error");
			this.database.exec("COMMIT");
		} catch (error) {
			try {
				this.database.exec("ROLLBACK");
			} catch {
				// SQLite already rolled the transaction back.
			}
			batch.reject(error);
			return;
		}
		this.restrictArtifacts();
		const syncer = this.syncer;
		const wal = this.walFd;
		if (syncer === undefined || wal === undefined) {
			batch.resolve();
			return;
		}
		// Syncs end in the order they were asked for: each batch leaves the waiting list as its own sync answers.
		this.unsynced.push(batch);
		const settled = (): boolean => {
			const index = this.unsynced.indexOf(batch);
			if (index < 0) return false;
			this.unsynced.splice(index, 1);
			return true;
		};
		syncer.sync(wal).then(
			() => {
				if (!settled()) return;
				// A batch whose sync answers after another one failed is not durable either: the cache answers for nothing now.
				if (this.storageInvalid) batch.reject(new Error("an earlier sync of the delivery records failed"));
				else batch.resolve();
			},
			(error: unknown) => {
				// Closing settled it already, from its own sync.
				if (!settled() || this.closing) return;
				// What was committed may or may not be on the disk now: the cache answers for nothing from here on, so no send
				// is forwarded or confirmed on a record that a crash could take back.
				this.storageInvalid = true;
				batch.reject(error);
			},
		);
	}

	private signatureAuthority(signature: string): string | undefined {
		if (this.storageInvalid || !validStoredString(signature)) return undefined;
		if (this.storagePath === undefined) return signature;
		if (this.authorityKey === undefined) return undefined;
		return createHmac("sha256", this.authorityKey).update(signature).digest("hex");
	}

	private recordWithSignature(messageId: string, delivered: DeliveredMessage): DeliveredMessageRecordResult {
		const authority = this.signatureAuthority(delivered.signature);
		if (authority === undefined) return "invalid";
		return this.recordEntry(messageId, { ...delivered, signature: authority });
	}

	private lookupEntry(
		messageId: string,
		signature: string,
		targetIdentity: string | undefined,
		requireTargetIdentity: boolean,
		now: number,
	): DeliveredMessageMatch {
		if (this.storageInvalid) return "invalid";
		this.prune(now);
		const delivered = this.read(messageId);
		if (delivered === "invalid") return "invalid";
		if (delivered === undefined || now - delivered.deliveredAt > this.ttlMs) return "miss";
		if (delivered.signature !== signature) return "conflict";
		if (requireTargetIdentity && delivered.targetIdentity !== targetIdentity) return "conflict";
		if (delivered.state === "reserved") return "uncertain";
		return "match";
	}

	private recordEntry(messageId: string, delivered: DeliveredMessage): DeliveredMessageRecordResult {
		if (this.storageInvalid) return "invalid";
		if (!validStoredString(messageId) || !validStoredString(delivered.signature)) return "invalid";
		if (
			!Number.isSafeInteger(delivered.deliveredAt) ||
			delivered.deliveredAt < 0 ||
			(delivered.targetIdentity !== undefined && !validStoredString(delivered.targetIdentity)) ||
			(delivered.questionRoute !== undefined &&
				(!validStoredString(delivered.questionRoute.targetSessionId) ||
					!validStoredString(delivered.questionRoute.senderGroupIdentity)))
		) {
			return "invalid";
		}
		if (entryByteSize(messageId, delivered) > this.maxBytes) return "capacity";
		if (this.database === undefined) return this.recordMemory(messageId, delivered);
		return this.recordDurable(messageId, delivered);
	}

	private recordMemory(messageId: string, delivered: DeliveredMessage): DeliveredMessageRecordResult {
		this.pruneMemory(delivered.deliveredAt);
		const existing = this.delivered.get(messageId);
		if (existing !== undefined) return this.compare(existing, delivered);
		const size = entryByteSize(messageId, delivered);
		if (this.delivered.size >= this.maxEntries || this.retainedBytes + size > this.maxBytes) return "capacity";
		this.delivered.set(messageId, delivered);
		this.retainedBytes += size;
		return "recorded";
	}

	private recordDurable(messageId: string, delivered: DeliveredMessage): DeliveredMessageRecordResult {
		const database = this.database;
		if (database === undefined) return "invalid";
		this.joinBatch(database);
		if (this.batch !== undefined && takeCommitFault(messageId)) this.batch.failing = true;
		database.exec("SAVEPOINT record");
		try {
			this.pruneDurable(delivered.deliveredAt);
			const existing = this.readDurable(messageId);
			if (existing !== undefined) {
				database.exec("RELEASE record");
				return existing === "invalid" ? "invalid" : this.compare(existing, delivered);
			}
			const totals = database.prepare(`
				SELECT COUNT(*) AS count,
					COALESCE(SUM(
						length(CAST(message_id AS BLOB)) + length(CAST(signature AS BLOB)) +
						COALESCE(length(CAST(target_identity AS BLOB)), 0) +
						COALESCE(length(CAST(question_target_session_id AS BLOB)), 0) +
						COALESCE(length(CAST(question_sender_group_identity AS BLOB)), 0)
					), 0) AS bytes
				FROM delivered_messages
			`).get();
			const count = totals?.count;
			const bytes = totals?.bytes;
			if (
				typeof count !== "number" ||
				!Number.isSafeInteger(count) ||
				count < 0 ||
				typeof bytes !== "number" ||
				!Number.isSafeInteger(bytes) ||
				bytes < 0
			) {
				database.exec("RELEASE record");
				return "invalid";
			}
			if (count >= this.maxEntries || bytes + entryByteSize(messageId, delivered) > this.maxBytes) {
				database.exec("RELEASE record");
				return "capacity";
			}
			database
				.prepare(`
					INSERT INTO delivered_messages (
						message_id, state, signature, delivered_at, target_identity,
						question_target_session_id, question_sender_group_identity
					) VALUES (?, ?, ?, ?, ?, ?, ?)
				`)
				.run(
					messageId,
					delivered.state,
					delivered.signature,
					delivered.deliveredAt,
					delivered.targetIdentity ?? null,
					delivered.questionRoute?.targetSessionId ?? null,
					delivered.questionRoute?.senderGroupIdentity ?? null,
				);
			database.exec("RELEASE record");
			return "recorded";
		} catch (error) {
			try {
				database.exec("ROLLBACK TO record");
				database.exec("RELEASE record");
			} catch {
				// Preserve the original storage failure.
			}
			throw error;
		}
	}

	private compare(existing: DeliveredMessage, incoming: DeliveredMessage): DeliveredMessageRecordResult {
		if (existing.signature !== incoming.signature || existing.targetIdentity !== incoming.targetIdentity) {
			return "conflict";
		}
		return existing.state === "accepted" ? "match" : "uncertain";
	}

	/**
	 * #5999 durable wake queue: what is known of `messageId`, without its payload: a recipient confirmed it (`accepted`),
	 * or it was handed over and not confirmed (`reserved`). Read-only: a broker taking up queued messages asks this of
	 * each, and a payload's signature would cost as much as the message is long.
	 */
	deliveryStateOf(messageId: string, now = Date.now()): "accepted" | "reserved" | undefined {
		if (this.storageInvalid) return undefined;
		const delivered = this.read(messageId);
		if (delivered === undefined || delivered === "invalid" || now - delivered.deliveredAt > this.ttlMs) return undefined;
		return delivered.state;
	}

	private read(messageId: string): DeliveredMessage | undefined | "invalid" {
		return this.database === undefined ? this.delivered.get(messageId) : this.readDurable(messageId);
	}

	private readDurable(messageId: string): DeliveredMessage | undefined | "invalid" {
		const row = this.database
			?.prepare(`
				SELECT state, signature, delivered_at, target_identity,
					question_target_session_id, question_sender_group_identity, question_answered
				FROM delivered_messages WHERE message_id = ?
			`)
			.get(messageId);
		return parseStoredMessage(row);
	}

	private prune(now: number): void {
		if (this.database === undefined) this.pruneMemory(now);
		else this.pruneDurable(now);
	}

	private pruneMemory(now: number): void {
		for (const [messageId, delivered] of this.delivered) {
			if (now - delivered.deliveredAt <= this.ttlMs) continue;
			this.delivered.delete(messageId);
			this.retainedBytes -= entryByteSize(messageId, delivered);
		}
	}

	private pruneDurable(now: number): void {
		this.database
			?.prepare("DELETE FROM delivered_messages WHERE typeof(delivered_at) = 'integer' AND ? - delivered_at > ?")
			.run(now, this.ttlMs);
		this.restrictArtifacts();
	}

	private restrictArtifacts(): void {
		if (this.storagePath === undefined || this.storageInvalid) return;
		restrictExistingAuthorityArtifacts(this.storagePath, getDeliveredMessageAuthorityKeyPath(this.storagePath));
	}
}
