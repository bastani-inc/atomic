import { readFile } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { type IntervalHistogram, monitorEventLoopDelay } from "node:perf_hooks";
import v8 from "node:v8";
import { type ExecutionScheduler, type ExecutionTicket, markMachineSlotScheduler } from "./parallel-utils.js";

/**
 * Process-wide machine-bounded admission for in-process subagents.
 *
 * Launching any number of subagents (in one parallel call or across concurrent calls) never refuses by count:
 * excess tasks stay admitted as `queued` in TaskSupervisor and start automatically in FIFO order per session,
 * fair round-robin across sessions, as slots free.
 *
 * A smaller startup-wave cap limits simultaneous session initializations (loading resources, opening SQLite
 * sessions, registering on Intercom) so large launch bursts do not peg the single engine event loop. Overload
 * back-pressure pauses new dispatches while at least one subagent is active and event-loop lag or V8 heap usage
 * is elevated, and never blocks at zero active subagents so the queue always drains.
 */

const MIN_MACHINE_SUBAGENTS = 8;
const MAX_MACHINE_SUBAGENTS = 48;
const SUBAGENTS_PER_CPU = 2;
const RAM_BYTES_PER_SUBAGENT = 64 * 1024 * 1024;
const HEAP_BYTES_PER_SUBAGENT = 32 * 1024 * 1024;
const OPEN_FILES_PER_SUBAGENT = 16;
const MIN_START_CONCURRENCY = 2;
const MAX_START_CONCURRENCY = 8;

const EVENT_LOOP_LAG_THRESHOLD_MS = 150;
const HEAP_PRESSURE_HIGH = 0.78;
const HEAP_PRESSURE_LOW = 0.72;
const BACKPRESSURE_POLL_MS = 100;

export interface SubagentMachineFacts {
	readonly cpus: number;
	readonly totalMemoryBytes: number;
	readonly heapLimitBytes?: number;
	readonly openFiles?: number;
}

function parseSoftOpenFiles(text: string): number | undefined {
	const line = text.split("\n").find((row) => row.startsWith("Max open files"));
	const value = line?.slice("Max open files".length).trim().split(/\s+/)[0];
	if (value === undefined || value === "unlimited") return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

let cachedMachineLimit: number | undefined;
let processOpenFiles: number | undefined;
if (process.platform === "linux") {
	readFile("/proc/self/limits", "utf8").then(
		(text) => {
			processOpenFiles = parseSoftOpenFiles(text);
			cachedMachineLimit = undefined;
		},
		() => {},
	);
}

/**
 * Default active subagent slots for a machine: scales with CPUs up to a single-event-loop ceiling (48),
 * bounded by physical memory, V8 heap headroom, and Linux soft open-file limits.
 */
export function machineSubagentLimit(
	facts: SubagentMachineFacts = {
		cpus: availableParallelism(),
		totalMemoryBytes: totalmem(),
		heapLimitBytes: v8.getHeapStatistics().heap_size_limit,
		...(processOpenFiles === undefined ? {} : { openFiles: processOpenFiles }),
	},
): number {
	const cpus = Number.isFinite(facts.cpus) && facts.cpus >= 1 ? Math.floor(facts.cpus) : 1;
	const cpuLimit = Math.min(MAX_MACHINE_SUBAGENTS, Math.max(MIN_MACHINE_SUBAGENTS, cpus * SUBAGENTS_PER_CPU));
	const memLimit = Math.max(4, Math.floor((Math.max(0, facts.totalMemoryBytes) * 0.5) / RAM_BYTES_PER_SUBAGENT));
	let limit = Math.min(cpuLimit, memLimit);
	if (facts.heapLimitBytes !== undefined && Number.isFinite(facts.heapLimitBytes) && facts.heapLimitBytes > 0) {
		const heapLimit = Math.max(4, Math.floor((facts.heapLimitBytes * 0.6) / HEAP_BYTES_PER_SUBAGENT));
		limit = Math.min(limit, heapLimit);
	}
	if (facts.openFiles !== undefined && Number.isFinite(facts.openFiles) && facts.openFiles > 0) {
		limit = Math.min(limit, Math.max(4, Math.floor(facts.openFiles / OPEN_FILES_PER_SUBAGENT)));
	}
	return Math.max(1, limit);
}

export function thisMachineSubagentLimit(): number {
	cachedMachineLimit ??= machineSubagentLimit();
	return cachedMachineLimit;
}

/** Maximum simultaneous session initializations for an active slot ceiling. */
export function machineSubagentStartLimit(activeLimit: number): number {
	const safe = Number.isFinite(activeLimit) && activeLimit >= 1 ? Math.floor(activeLimit) : MIN_MACHINE_SUBAGENTS;
	return Math.max(
		1,
		Math.min(safe, Math.max(MIN_START_CONCURRENCY, Math.min(MAX_START_CONCURRENCY, Math.ceil(safe / 4)))),
	);
}

export interface SubagentSlotQueueOptions {
	readonly activeLimit: number | (() => number);
	readonly startLimit?: number | (() => number);
	/** True when event-loop lag or heap usage advises deferring new dispatches; never blocks when `active === 0`. */
	readonly underPressure?: () => boolean;
}

/**
 * Pure process-wide subagent slot scheduler (no I/O, no timers): fair round-robin across waiting sessions,
 * strict FIFO within each session, bounded active slots + startup-wave concurrency, and overload back-pressure
 * with guaranteed progress when `active === 0`.
 */
export class SubagentSlotQueue<T> {
	readonly #activeLimit: () => number;
	readonly #startLimit: () => number;
	readonly #underPressure: () => boolean;
	readonly #queues = new Map<string, T[]>();
	#ring: string[] = [];
	#cursor = 0;
	readonly #sessionOf = new Map<T, string>();
	readonly #active = new Set<T>();
	readonly #starting = new Set<T>();

	constructor(options: SubagentSlotQueueOptions) {
		this.#activeLimit =
			typeof options.activeLimit === "function" ? options.activeLimit : () => options.activeLimit as number;
		this.#startLimit =
			options.startLimit === undefined
				? () => machineSubagentStartLimit(this.#activeLimit())
				: typeof options.startLimit === "function"
					? options.startLimit
					: () => options.startLimit as number;
		this.#underPressure = options.underPressure ?? (() => false);
	}

	get active(): number {
		return this.#active.size;
	}

	get starting(): number {
		return this.#starting.size;
	}

	get waiting(): number {
		return this.#sessionOf.size;
	}

	get activeLimit(): number {
		return Math.max(1, Math.floor(this.#activeLimit()));
	}

	has(item: T): boolean {
		return this.#sessionOf.has(item);
	}

	enqueue(session: string, item: T): T[] {
		if (this.#sessionOf.has(item) || this.#active.has(item)) throw new Error("A subagent launch is queued once");
		const queue = this.#queues.get(session);
		if (queue) queue.push(item);
		else {
			this.#queues.set(session, [item]);
			this.#join(session);
		}
		this.#sessionOf.set(item, session);
		return this.dispatch();
	}

	cancel(item: T): boolean {
		const session = this.#sessionOf.get(item);
		if (session === undefined) return false;
		this.#sessionOf.delete(item);
		const queue = this.#queues.get(session);
		if (queue) {
			const idx = queue.indexOf(item);
			if (idx >= 0) queue.splice(idx, 1);
			if (queue.length === 0) this.#leave(session);
		}
		return true;
	}

	/** Startup finished (first turn dispatched or start failed): frees startup wave token while keeping active slot. */
	finishStart(item: T): T[] {
		if (!this.#starting.delete(item)) return [];
		return this.dispatch();
	}

	/** Active execution ended (settled or released while waiting): frees both active and startup tokens. */
	release(item: T): T[] {
		const hadStart = this.#starting.delete(item);
		const hadActive = this.#active.delete(item);
		if (!hadStart && !hadActive) return [];
		return this.dispatch();
	}

	dispatch(): T[] {
		const granted: T[] = [];
		const activeCap = Math.max(1, Math.floor(this.#activeLimit()));
		const startCap = Math.max(1, Math.min(activeCap, Math.floor(this.#startLimit())));
		while (this.#active.size < activeCap && this.#starting.size < startCap && this.#ring.length > 0) {
			if (this.#active.size > 0 && this.#underPressure()) break;
			const session = this.#ring[this.#cursor]!;
			const queue = this.#queues.get(session)!;
			const item = queue.shift()!;
			this.#sessionOf.delete(item);
			this.#active.add(item);
			this.#starting.add(item);
			granted.push(item);
			if (queue.length === 0) {
				this.#queues.delete(session);
				this.#ring.splice(this.#cursor, 1);
				this.#cursor = this.#ring.length === 0 ? 0 : this.#cursor % this.#ring.length;
			} else {
				this.#cursor = (this.#cursor + 1) % this.#ring.length;
			}
		}
		return granted;
	}

	place(item: T): { readonly ahead: number; readonly active: number; readonly limit: number } | undefined {
		const session = this.#sessionOf.get(item);
		if (session === undefined) return undefined;
		return {
			ahead: (this.#queues.get(session) ?? []).indexOf(item),
			active: this.#active.size,
			limit: this.activeLimit,
		};
	}

	#join(session: string): void {
		if (this.#ring.length === 0) {
			this.#ring = [session];
			this.#cursor = 0;
			return;
		}
		this.#ring.splice(this.#cursor, 0, session);
		this.#cursor = (this.#cursor + 1) % this.#ring.length;
	}

	#leave(session: string): void {
		this.#queues.delete(session);
		const index = this.#ring.indexOf(session);
		if (index < 0) return;
		this.#ring.splice(index, 1);
		if (this.#ring.length === 0) this.#cursor = 0;
		else if (index < this.#cursor) this.#cursor--;
		else this.#cursor %= this.#ring.length;
	}
}

interface PoolDispatchItem {
	readonly session: string;
	readonly run: () => Promise<void>;
	cancelled: boolean;
	dispatched: boolean;
	startFinished: boolean;
	released: boolean;
}

/**
 * Live runtime wrapper over {@link SubagentSlotQueue} with lightweight event-loop lag + V8 heap back-pressure
 * that activates only while items wait in the queue (zero idle timers).
 */
export class ProcessSubagentSlotPool {
	readonly #queue: SubagentSlotQueue<PoolDispatchItem>;
	readonly #useRuntimeBackpressure: boolean;
	#loopMonitor: IntervalHistogram | undefined;
	#pollTimer: ReturnType<typeof setTimeout> | undefined;
	#heapHigh = false;
	#monitoring = false;

	constructor(options?: {
		readonly activeLimit?: number | (() => number);
		readonly startLimit?: number | (() => number);
		readonly underPressure?: () => boolean;
		readonly disableRuntimeBackpressure?: boolean;
	}) {
		const activeLimit = options?.activeLimit ?? thisMachineSubagentLimit;
		this.#useRuntimeBackpressure =
			options?.disableRuntimeBackpressure !== true && options?.underPressure === undefined;
		this.#queue = new SubagentSlotQueue<PoolDispatchItem>({
			activeLimit,
			...(options?.startLimit === undefined ? {} : { startLimit: options.startLimit }),
			underPressure: options?.underPressure ?? (() => this.#isUnderRuntimePressure()),
		});
	}

	get active(): number {
		return this.#queue.active;
	}

	get waiting(): number {
		return this.#queue.waiting;
	}

	get activeLimit(): number {
		return this.#queue.activeLimit;
	}

	/**
	 * Returns an {@link ExecutionScheduler} bound to `sessionKey` that shares this process-wide pool.
	 * Preserves `reserve()` FIFO admission tickets (in O(N) time), startup-slot release, and immediate cancel eviction.
	 */
	forSession(sessionKey: string): ExecutionScheduler {
		let previousAdmission: Promise<void> = Promise.resolve();

		const scheduleDirect = (
			dispatch: () => Promise<void>,
			onDispatched?: () => void,
		): { readonly cancel: () => boolean; readonly finishStart: () => void } => {
			const item: PoolDispatchItem = {
				session: sessionKey,
				run: async () => {
					onDispatched?.();
					try {
						await dispatch();
					} finally {
						this.#releaseItem(item);
					}
				},
				cancelled: false,
				dispatched: false,
				startFinished: false,
				released: false,
			};
			const granted = this.#queue.enqueue(sessionKey, item);
			this.#startGranted(granted);
			this.#syncBackpressureMonitor();
			return {
				cancel: () => {
					if (item.dispatched || item.cancelled) return false;
					item.cancelled = true;
					const removed = this.#queue.cancel(item);
					this.#syncBackpressureMonitor();
					return removed;
				},
				finishStart: () => {
					if (item.startFinished || item.released || !item.dispatched) return;
					item.startFinished = true;
					const next = this.#queue.finishStart(item);
					this.#startGranted(next);
					this.#syncBackpressureMonitor();
				},
			};
		};

		const schedule = (dispatch: () => Promise<void>): void => {
			scheduleDirect(dispatch);
		};

		const reserve = (): ExecutionTicket => {
			const ownAdmission = Promise.withResolvers<void>();
			let admissionSettled = false;
			const resolveAdmission = (): void => {
				if (admissionSettled) return;
				admissionSettled = true;
				ownAdmission.resolve();
			};
			const prev = previousAdmission;
			const admitted = prev.then(() => ownAdmission.promise);
			previousAdmission = admitted;

			let state: "reserved" | "ready" | "dispatched" | "released" = "reserved";
			let observed = false;
			let entered = false;
			let handle: { readonly cancel: () => boolean; readonly finishStart: () => void } | undefined;

			const maybeResolve = (): void => {
				if (state === "released" || (state === "ready" && observed) || (state === "dispatched" && entered)) {
					resolveAdmission();
				}
			};
			const onObserved = (): void => {
				if (observed) return;
				observed = true;
				maybeResolve();
			};
			const onEntered = (): void => {
				if (entered) return;
				entered = true;
				maybeResolve();
			};
			const release = (): void => {
				if (state === "reserved") {
					state = "released";
					resolveAdmission();
					return;
				}
				if (state === "ready") {
					onObserved();
					return;
				}
				onEntered();
			};
			const cancel = (): boolean => handle?.cancel() ?? false;
			const finishStart = (): void => handle?.finishStart();
			const ticket = (dispatch: () => Promise<void>): void => {
				if (state === "reserved") {
					state = "ready";
					handle = scheduleDirect(dispatch, () => {
						state = "dispatched";
						if (entered) resolveAdmission();
					});
					maybeResolve();
					return;
				}
				handle = scheduleDirect(dispatch);
			};
			return Object.assign(ticket, {
				limit: Number.POSITIVE_INFINITY,
				scheduler,
				admitted,
				onObserved,
				onEntered,
				release,
				cancel,
				finishStart,
			});
		};

		const scheduler: ExecutionScheduler = markMachineSlotScheduler(
			Object.assign(schedule, {
				limit: Number.POSITIVE_INFINITY,
				reserve,
			}),
		);
		return scheduler;
	}

	dispose(): void {
		this.#stopBackpressureMonitor();
	}

	#startGranted(granted: readonly PoolDispatchItem[]): void {
		for (const item of granted) {
			if (item.cancelled || item.dispatched) continue;
			item.dispatched = true;
			void item.run();
		}
	}

	#releaseItem(item: PoolDispatchItem): void {
		if (item.released) return;
		item.released = true;
		item.startFinished = true;
		const next = this.#queue.release(item);
		this.#startGranted(next);
		this.#syncBackpressureMonitor();
	}

	#isUnderRuntimePressure(): boolean {
		if (!this.#useRuntimeBackpressure) return false;
		const stats = v8.getHeapStatistics();
		const ratio = stats.heap_size_limit > 0 ? stats.used_heap_size / stats.heap_size_limit : 0;
		if (ratio >= HEAP_PRESSURE_HIGH) this.#heapHigh = true;
		else if (ratio <= HEAP_PRESSURE_LOW) this.#heapHigh = false;
		if (this.#heapHigh) return true;
		if (this.#loopMonitor) {
			const p99Ms = this.#loopMonitor.percentile(99) / 1e6;
			if (Number.isFinite(p99Ms) && p99Ms >= EVENT_LOOP_LAG_THRESHOLD_MS) return true;
		}
		return false;
	}

	#syncBackpressureMonitor(): void {
		if (!this.#useRuntimeBackpressure) return;
		if (this.#queue.waiting === 0) {
			this.#stopBackpressureMonitor();
			return;
		}
		if (!this.#monitoring) {
			this.#monitoring = true;
			try {
				this.#loopMonitor = monitorEventLoopDelay({ resolution: 20 });
				this.#loopMonitor.enable();
			} catch {
				this.#loopMonitor = undefined;
			}
		}
		// Only arm the re-pump timer while waiting items could be held by pressure (free capacity exists).
		if (this.#queue.active < this.#queue.activeLimit && this.#pollTimer === undefined) {
			this.#pollTimer = setTimeout(() => {
				this.#pollTimer = undefined;
				this.#loopMonitor?.reset();
				const granted = this.#queue.dispatch();
				this.#startGranted(granted);
				this.#syncBackpressureMonitor();
			}, BACKPRESSURE_POLL_MS);
			this.#pollTimer.unref?.();
		}
	}

	#stopBackpressureMonitor(): void {
		if (this.#pollTimer !== undefined) {
			clearTimeout(this.#pollTimer);
			this.#pollTimer = undefined;
		}
		if (this.#loopMonitor !== undefined) {
			try {
				this.#loopMonitor.disable();
			} catch {}
			this.#loopMonitor = undefined;
		}
		this.#monitoring = false;
		this.#heapHigh = false;
	}
}

let sharedPool: ProcessSubagentSlotPool | undefined;

export function sharedSubagentSlotPool(): ProcessSubagentSlotPool {
	sharedPool ??= new ProcessSubagentSlotPool();
	return sharedPool;
}

/** Test-only override for deterministic pool sizing without touching process limits. */
export function setSharedSubagentSlotPoolForTests(options: {
	readonly activeLimit: number;
	readonly startLimit?: number;
	readonly underPressure?: () => boolean;
}): void {
	sharedPool?.dispose();
	sharedPool = new ProcessSubagentSlotPool({
		activeLimit: options.activeLimit,
		startLimit: options.startLimit ?? machineSubagentStartLimit(options.activeLimit),
		underPressure: options.underPressure,
		disableRuntimeBackpressure: options.underPressure === undefined,
	});
}

export function resetSharedSubagentSlotPoolForTests(): void {
	sharedPool?.dispose();
	sharedPool = undefined;
}
