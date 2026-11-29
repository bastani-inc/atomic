import { raceWithAbortSignal } from "../../../utils/abort.js";
import type { ModelRuntime } from "../../model-runtime.js";
import type { UsageDetails } from "../../subscription-usage-endpoints.js";
import { normalizeOpenAiLimitReached } from "../../subscription-usage-openai-direct.js";
import type { SqliteDatabase, SqliteRow } from "../database.js";
import { dialectOf } from "../dialect.js";
import * as migrations from "../migrations.js";
import { renderStorageIdentifiers, storageMigrationTable, validateStoragePrefix } from "../prefix.js";
import { withStorageSchemaCatalog } from "../schema-catalog.js";
import type { SessionStore } from "./types.js";

export interface StoredUsage {
	readonly observedAt: number;
	readonly details: UsageDetails;
}

const WRITE_LOCK_WAIT_MS = 100;
const CLOSE_DRAIN_MS = 500;
const MAX_PENDING_ACCOUNTS = 64;
// A process already running an older release can hold a migrations module without this shortcut.
const catalogCheck: Partial<Pick<typeof migrations, "storageSchemaCurrent">> = migrations;

/** Best-effort usage writes never enter the model request's promise chain. */
export class UsageObservationStore {
	private initialized?: Promise<void>;
	private readonly pending = new Map<string, () => Promise<readonly [string, StoredUsage] | undefined>>();
	private writing?: Promise<void>;
	private readonly table: string;
	private readonly ledger: string;
	private readonly database: SqliteDatabase;

	constructor(database: SqliteDatabase, prefix?: string) {
		this.database = database;
		validateStoragePrefix(prefix, dialectOf(database).name);
		this.table = renderStorageIdentifiers("sessions", { usage: "usage_observations" }, prefix).usage;
		this.ledger = storageMigrationTable(prefix);
	}

	initialize(): Promise<void> {
		const dialect = dialectOf(this.database);
		const schema = { ledger: this.ledger, domain: "usage-observations", revision: 1 };
		this.initialized ??= (async () => {
			if (
				catalogCheck.storageSchemaCurrent &&
				(await withStorageSchemaCatalog(this.database, this.ledger, () =>
					catalogCheck.storageSchemaCurrent!(this.database, schema),
				))
			)
				return;
			await this.database.transaction(
				(tx) =>
					migrations.ensureStorageSchema(tx, dialect, schema, () =>
						tx.exec(`CREATE TABLE IF NOT EXISTS ${this.table} (
					account_key ${dialect.types.text} PRIMARY KEY NOT NULL,
					observed_at ${dialect.types.int} NOT NULL,
					details ${dialect.types.text} NOT NULL
				)${dialect.withoutRowidTableOptions}`),
					),
				{ lockWaitMs: WRITE_LOCK_WAIT_MS, concurrency: { kind: "serial", domain: this.table } },
			);
		})().catch((error) => {
			this.initialized = undefined;
			throw error;
		});
		return this.initialized;
	}

	async read(key: string): Promise<StoredUsage | undefined> {
		try {
			const row = await this.database.get<SqliteRow & { observed_at: number | bigint; details: string }>(
				`SELECT observed_at, details FROM ${this.table} WHERE account_key = ?`,
				key,
			);
			if (!row) return undefined;
			const raw = JSON.parse(row.details) as UsageDetails;
			const limitReached = normalizeOpenAiLimitReached(raw.limitReached);
			const { limitReached: _rawLimit, ...rest } = raw;
			const details: UsageDetails = { ...rest, ...(limitReached ? { limitReached } : {}) };
			return { observedAt: Number(row.observed_at), details };
		} catch {
			return undefined;
		}
	}

	/** Only a normalized observation and its non-secret account key leave this process. */
	async write(key: string, { observedAt, details }: StoredUsage): Promise<void> {
		await this.initialize();
		const sanitizedLimit = normalizeOpenAiLimitReached(details.limitReached);
		const { limitReached: _rawLimit, ...restDetails } = details;
		const cleanDetails: UsageDetails = {
			...restDetails,
			...(sanitizedLimit ? { limitReached: sanitizedLimit } : {}),
		};
		const sql = `INSERT INTO ${this.table} (account_key, observed_at, details) VALUES (?, ?, ?)
			ON CONFLICT (account_key) DO UPDATE SET
				observed_at = excluded.observed_at,
				details = excluded.details
			WHERE excluded.observed_at >= ${this.table}.observed_at`;
		const params = [key, observedAt, JSON.stringify(cleanDetails)];
		if (this.database.batch) await this.database.batch([{ sql, params }], { lockWaitMs: WRITE_LOCK_WAIT_MS });
		else
			await this.database.transaction((tx) => tx.run(sql, ...params), {
				lockWaitMs: WRITE_LOCK_WAIT_MS,
				concurrency: { kind: "serial", domain: this.table },
			});
	}

	async drain(): Promise<void> {
		if (this.writing) await raceWithAbortSignal(this.writing, AbortSignal.timeout(CLOSE_DRAIN_MS)).catch(() => {});
	}

	enqueue(slot: string, observation: () => Promise<readonly [string, StoredUsage] | undefined>): void {
		if (!this.pending.has(slot) && this.pending.size >= MAX_PENDING_ACCOUNTS) return;
		this.pending.set(slot, observation);
		if (this.writing) return;
		this.writing = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
			while (this.pending.size) {
				const [slot, next] = this.pending.entries().next().value!;
				this.pending.delete(slot);
				try {
					const row = await next();
					if (row) await this.write(...row);
				} catch {
					// Do not fail a model request or make it wait when the store is down.
				}
			}
			this.writing = undefined;
		});
	}
}

const observationStores = new WeakMap<SessionStore | ModelRuntime, UsageObservationStore>();

export function usageObservationStore(owner: SessionStore | ModelRuntime): UsageObservationStore | undefined {
	return observationStores.get(owner);
}

export function setUsageObservationStore(
	owner: SessionStore | ModelRuntime,
	store: UsageObservationStore | undefined,
): void {
	if (store) observationStores.set(owner, store);
}
