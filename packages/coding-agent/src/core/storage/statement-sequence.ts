import type { SqliteExecutor, SqliteStatement } from "./database.js";

/**
 * A statement of a sequence, run with `run`; with `script`, SQL text of one or more statements without parameters,
 * run as `exec` runs it.
 */
export interface SequencedStatement extends SqliteStatement {
	readonly script?: boolean;
}

/**
 * The most statements one request of a sequence carries, so a message to the connection's thread stays small: a
 * sequence of no more is sent as one request, at once.
 */
export const MAX_SEQUENCE_REQUEST_STATEMENTS = 256;

/** Statements run as one sequence: `repeat` first, then `statements` in order, each with `run` (or `exec`). */
export interface SqliteSequence {
	/**
	 * `statement` run up to `times` times, each run between two reads of `SELECT total_changes() AS changes`, stopping
	 * after the first run that changed fewer than `minChanges` rows in all: how SQLite's full-text `merge` command tells
	 * whether it did any work.
	 */
	readonly repeat?: { readonly statement: SqliteStatement; readonly times: number; readonly minChanges: number };
	/** Taken a request's worth at a time, so a long sequence is never held in memory, or sent, all at once. */
	readonly statements: Iterable<SequencedStatement>;
	/**
	 * Read before each run of `repeat` and before each statement, where a caller running them one at a time would call
	 * `signal.throwIfAborted()`: once it has aborted nothing more runs, and the sequence rejects with `signal.reason`.
	 */
	readonly signal?: AbortSignal;
}

/**
 * Runs a sequence in as few calls to the connection as its size allows, with exactly the statements, in the same order,
 * that running them one at a time would: it stops at the first statement that fails, with that statement's error, and
 * runs nothing after it. Resolves with how many runs of `repeat` changed `minChanges` rows or more.
 */
export type RunSequence = (sequence: SqliteSequence) => Promise<number>;

/** A sequence runner, with the statement methods it stands for as the executor had them when it was offered. */
interface OfferedSequences {
	readonly run: RunSequence;
	readonly statements: Pick<SqliteExecutor, "run" | "get">;
}

// Shared across module reloads, as the transaction handles are.
const SEQUENCES = Symbol.for("atomic-storage/statement-sequences@1");
const sequenceBag = globalThis as typeof globalThis &
	Record<symbol, WeakMap<SqliteExecutor, OfferedSequences> | undefined>;
const sequences = sequenceBag[SEQUENCES] ?? new WeakMap<SqliteExecutor, OfferedSequences>();
sequenceBag[SEQUENCES] = sequences;

/** Lets `executor`, and not a wrapper around it, run sequences through `run`. */
export function offerSequences(executor: SqliteExecutor, run: RunSequence): void {
	sequences.set(executor, { run, statements: { run: executor.run, get: executor.get } });
}

/**
 * How `executor` runs a sequence in one call to its connection, where that saves a round trip per statement (a
 * transaction of a SQLite file connection on a thread of its own); undefined for any other executor, including a
 * wrapper around such a one or one whose `run` or `get` was replaced, whose own methods must see each statement.
 */
export function sequenceRunner(executor: SqliteExecutor): RunSequence | undefined {
	const offered = sequences.get(executor);
	if (offered === undefined) return undefined;
	const { statements } = offered;
	return executor.run === statements.run && executor.get === statements.get ? offered.run : undefined;
}

/**
 * Sends `statements` as the last calls of a transaction, so its commit goes out right behind them instead of after their
 * answers: one round trip for the writes and the commit together. Returns false, having sent nothing, when they cannot
 * go that way (too large for one request, or text holding NUL); the caller then runs them as it would otherwise. After it
 * returns true the transaction takes no more calls, and its callback must return without awaiting anything more: the
 * statements' failures, if any, are the transaction's, and nothing commits.
 */
export type FinishTransaction = (statements: readonly SequencedStatement[]) => boolean;

const FINISHES = Symbol.for("atomic-storage/transaction-finishes@1");
const finishBag = globalThis as typeof globalThis &
	Record<symbol, WeakMap<SqliteExecutor, FinishTransaction> | undefined>;
const finishes = finishBag[FINISHES] ?? new WeakMap<SqliteExecutor, FinishTransaction>();
finishBag[FINISHES] = finishes;

/** Lets `executor`, a transaction's own handle, send its last statements with its commit through `finish`. */
export function offerFinish(executor: SqliteExecutor, finish: FinishTransaction): void {
	finishes.set(executor, finish);
}

/**
 * How `executor` sends a transaction's last statements together with its commit (a transaction of a pipelined
 * connection); undefined for any other executor, including a wrapper around one, or one whose `run` or `get` was
 * replaced, whose own methods must see each statement.
 */
export function transactionFinisher(executor: SqliteExecutor): FinishTransaction | undefined {
	const offered = sequences.get(executor);
	if (offered === undefined) return undefined;
	if (executor.run !== offered.statements.run || executor.get !== offered.statements.get) return undefined;
	return finishes.get(executor);
}

/**
 * A write of a {@link statementBatch}: SQL text of one or more statements without parameters, run as `exec` runs it, or
 * one statement with its parameters, run as `run` runs it. `false` and `undefined` stand for a write left out.
 */
export type BatchWrite = string | SqliteStatement | false | undefined;

/**
 * Runs `writes` in order, then `reads`, each read one call of `executor`, and resolves with what the reads return. The
 * statements, and what each read sees, are those of running each after the one before: the first statement that fails
 * ends the batch with its failure, before anything after it is written. Where `executor` runs its calls in the order
 * they are made, a transaction of a SQLite file connection on a thread of its own (`sequenceRunner`), the writes go to
 * the thread as one request and the reads behind it without waiting for its answer, so a batch waits for the thread
 * once rather than once per statement: on a loaded machine that wait, not the statement, is what a setup or a small
 * write costs.
 * A read sent behind a write that then failed changes nothing; its answer is not used. Reads alone on a database (not
 * a transaction) are made together too. Any other executor runs each statement in turn, as before.
 */
export async function statementBatch<const Reads extends readonly (() => Promise<unknown>)[]>(
	executor: SqliteExecutor,
	writes: readonly BatchWrite[],
	reads: Reads,
): Promise<{ -readonly [K in keyof Reads]: Awaited<ReturnType<Reads[K]>> }> {
	type Values = { -readonly [K in keyof Reads]: Awaited<ReturnType<Reads[K]>> };
	const statements = writes.filter(
		(write): write is string | SqliteStatement => write !== false && write !== undefined,
	);
	const runSequence = sequenceRunner(executor);
	// A database queues each call in the order it is made, so reads alone go together there too, as the open's probes do.
	const together =
		statements.length === 0
			? runSequence !== undefined || "transaction" in executor
			: runSequence !== undefined && statements.length <= MAX_SEQUENCE_REQUEST_STATEMENTS;
	if (!together) {
		for (const write of statements) {
			if (typeof write === "string") await executor.exec(write);
			else await executor.run(write.sql, ...write.params);
		}
		const values: unknown[] = [];
		for (const read of reads) values.push(await read());
		return values as Values;
	}
	const sequenced = statements.map(
		(write): SequencedStatement => (typeof write === "string" ? { sql: write, params: [], script: true } : write),
	);
	const outcomes = await Promise.allSettled([
		sequenced.length === 0 || runSequence === undefined ? Promise.resolve(0) : runSequence({ statements: sequenced }),
		...reads.map((read) => read()),
	]);
	// The first failure in the order the statements run, as when each waited for the one before.
	const failed = outcomes.find((outcome) => outcome.status === "rejected");
	if (failed !== undefined) throw failed.reason;
	return outcomes.slice(1).map((outcome) => (outcome as PromiseFulfilledResult<unknown>).value) as Values;
}
