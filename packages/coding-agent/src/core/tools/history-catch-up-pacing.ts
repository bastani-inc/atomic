import { availableParallelism, loadavg } from "node:os";

/**
 * How the background catch-up of the history search index paces itself, the way PostgreSQL's autovacuum does
 * (cost-based delay): each index write costs {@link CATCH_UP_COST_PER_ENTRY} per entry and
 * {@link CATCH_UP_COST_PER_KIB} per 1,024 characters of search text, and each time the catch-up has spent
 * {@link CATCH_UP_COST_LIMIT} it sleeps {@link CATCH_UP_COST_DELAY_MS}. While the engine or the machine is busy it
 * sleeps longer, up to {@link CATCH_UP_MAX_BACKOFF} times as long: see {@link nextCatchUpBackoff}.
 */
export const CATCH_UP_COST_LIMIT = 200;
/** How long the catch-up sleeps after each {@link CATCH_UP_COST_LIMIT} it spends, before any back-off. */
export const CATCH_UP_COST_DELAY_MS = 200;
/** As {@link CATCH_UP_COST_DELAY_MS}, while its own session is idle: the catch-up prefers idle moments. */
export const CATCH_UP_IDLE_COST_DELAY_MS = 50;
/** What indexing one entry costs. */
export const CATCH_UP_COST_PER_ENTRY = 1;
/** What indexing 1,024 characters of search text costs. */
export const CATCH_UP_COST_PER_KIB = 1;
/** What reading one page of the sessions the index does not cover yet costs: one sleep per page. */
export const CATCH_UP_COST_PER_BACKLOG_PAGE = CATCH_UP_COST_LIMIT;
/** A sleep that ends this much later than planned means the engine's event loop was held up: the catch-up backs off. */
export const CATCH_UP_LATE_MS = 20;
/** A one-minute load average per CPU at or above this means the machine is busy: the catch-up backs off. */
export const CATCH_UP_BUSY_LOAD = 0.75;
/** The most the catch-up multiplies its sleeps by while it backs off. */
export const CATCH_UP_MAX_BACKOFF = 32;

/** What one index write of `entries` entries and `chars` characters of search text costs the catch-up. */
export function catchUpCost(entries: number, chars: number): number {
	return entries * CATCH_UP_COST_PER_ENTRY + (chars / 1024) * CATCH_UP_COST_PER_KIB;
}

/**
 * The catch-up's back-off after a sleep that ended `lateMs` later than planned, on a machine whose one-minute load
 * average per CPU is `loadPerCpu`: doubled, up to {@link CATCH_UP_MAX_BACKOFF}, when the engine or the machine is busy,
 * and otherwise halved, down to 1.
 */
export function nextCatchUpBackoff(backoff: number, lateMs: number, loadPerCpu: number): number {
	return lateMs >= CATCH_UP_LATE_MS || loadPerCpu >= CATCH_UP_BUSY_LOAD
		? Math.min(CATCH_UP_MAX_BACKOFF, backoff * 2)
		: Math.max(1, backoff / 2);
}

/** The machine's one-minute load average per CPU; 0 where the platform reports none (Windows). */
export function machineLoadPerCpu(): number {
	return (loadavg()[0] ?? 0) / Math.max(1, availableParallelism());
}

/**
 * Paces the background catch-up by cost: {@link spend} records the cost of an index write ({@link catchUpCost}) or of
 * a page of the backlog, and sleeps once what was spent since the last sleep reaches {@link CATCH_UP_COST_LIMIT}.
 * `sleep(ms)` sleeps and resolves with how long it took.
 */
export class CatchUpPacer {
	private readonly sleep: (ms: number) => Promise<number>;
	private readonly load: () => number;
	private readonly idle: () => boolean;
	/** What the writes since the last sleep cost. */
	private spent = 0;
	private backoff = 1;

	constructor(
		sleep: (ms: number) => Promise<number>,
		load: () => number = machineLoadPerCpu,
		idle: () => boolean = () => false,
	) {
		this.sleep = sleep;
		this.load = load;
		this.idle = idle;
	}

	async spend(cost: number): Promise<void> {
		this.spent += cost;
		if (this.spent < CATCH_UP_COST_LIMIT) return;
		const limits = Math.floor(this.spent / CATCH_UP_COST_LIMIT);
		this.spent -= limits * CATCH_UP_COST_LIMIT;
		const delay = this.idle() ? CATCH_UP_IDLE_COST_DELAY_MS : CATCH_UP_COST_DELAY_MS;
		const planned = limits * delay * this.backoff;
		const took = await this.sleep(planned);
		this.backoff = nextCatchUpBackoff(this.backoff, took - planned, this.load());
	}
}
