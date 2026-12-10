import { readFile } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { type IntervalHistogram, monitorEventLoopDelay } from "node:perf_hooks";
import v8 from "node:v8";
import { type ExecutionScheduler, type ExecutionTicket, markMachineSlotScheduler } from "./parallel-utils.js";

/**
 * Process-wide start batching for in-process subagents.
 *
 * Launching any number of subagents (in one parallel call or across concurrent calls) never refuses by count and never
 * waits for running subagents to finish: queued launches stay admitted as `queued` in TaskSupervisor and start in
 * batches, first in, first out within each session and round-robin across sessions. At most one batch of launches is
 * starting at a time: a queued launch starts as soon as a launch ahead of it finished starting (its first turn began)
 * or failed to start. The batch size comes from the machine. While event-loop lag or V8 heap usage is high the batch
 * holds one launch, never none, so the queue always drains.
 */

const MIN_MACHINE_SUBAGENTS = 8;
const MAX_MACHINE_SUBAGENTS = 48;
const SUBAGENTS_PER_CPU = 2;
const RAM_BYTES_PER_SUBAGENT = 64 * 1024 * 1024;
const HEAP_BYTES_PER_SUBAGENT = 32 * 1024 * 1024;
const OPEN_FILES_PER_SUBAGENT = 16;
const MAX_START_BATCH = 8;

const EVENT_LOOP_LAG_THRESHOLD_MS = 150;
const EVENT_LOOP_LAG_WINDOW_MS = 100;
const HEAP_PRESSURE_HIGH = 0.78;
const HEAP_PRESSURE_LOW = 0.72;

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
 * How many subagents the machine supports working at once: scales with CPUs up to a single-event-loop ceiling (48),
 * bounded by physical memory, V8 heap headroom, and Linux soft open-file limits. It sizes start batches and wake
 * handling; it never limits how many subagents run.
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

/** How many queued launches start together for a machine of `machineLimit`: at most 8, at least 1. */
export function subagentStartBatchSize(machineLimit: number): number {
	const safe = Number.isFinite(machineLimit) && machineLimit >= 1 ? Math.floor(machineLimit) : MIN_MACHINE_SUBAGENTS;
	return Math.max(1, Math.min(safe, MAX_START_BATCH));
}

export interface SubagentSlotQueueOptions {
	/** How many queued launches start together in one batch. */
	readonly batchSize: number | (() => number);
	/** True when event-loop lag or heap usage advises starting one launch at a time. */
	readonly underPressure?: () => boolean;
}

/**
 * Pure process-wide start batching (no I/O, no timers): fair round-robin across waiting sessions, strict FIFO within
 * each session, at most one batch of launches starting at once, and a batch of one under pressure. Nothing waits for a
 * running launch to end, so whenever no launch is starting, the queue is empty.
 */
export class SubagentSlotQueue<T> {
	readonly #batchSize: () => number;
	readonly #underPressure: () => boolean;
	readonly #queues = new Map<string, T[]>();
	#ring: string[] = [];
	#cursor = 0;
	readonly #sessionOf = new Map<T, string>();
	readonly #starting = new Set<T>();

	constructor(options: SubagentSlotQueueOptions) {
		this.#batchSize = typeof options.batchSize === "function" ? options.batchSize : () => options.batchSize as number;
		this.#underPressure = options.underPressure ?? (() => false);
	}

	get starting(): number {
		return this.#starting.size;
	}

	get waiting(): number {
		return this.#sessionOf.size;
	}

	get batchSize(): number {
		const size = this.#batchSize();
		return Number.isFinite(size) && size >= 1 ? Math.floor(size) : 1;
	}

	has(item: T): boolean {
		return this.#sessionOf.has(item);
	}

	enqueue(session: string, item: T): T[] {
		if (this.#sessionOf.has(item) || this.#starting.has(item)) throw new Error("A subagent launch is queued once");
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

	/** The launch finished starting (its first turn began), failed to start, or ended: the next batch may start. */
	finishStart(item: T): T[] {
		if (!this.#starting.delete(item)) return [];
		return this.dispatch();
	}

	/** Start waiting launches while fewer than a batch are starting. */
	dispatch(): T[] {
		if (this.#ring.length === 0 || this.#starting.size >= this.batchSize) return [];
		const room = (this.#underPressure() ? 1 : this.batchSize) - this.#starting.size;
		const granted: T[] = [];
		while (granted.length < room && this.#ring.length > 0) {
			const session = this.#ring[this.#cursor]!;
			const queue = this.#queues.get(session)!;
			const item = queue.shift()!;
			this.#sessionOf.delete(item);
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
}

/**
 * Live runtime wrapper over {@link SubagentSlotQueue} with lightweight event-loop lag + V8 heap readings, taken only
 * while launches wait in the queue (zero idle timers).
 */
export class ProcessSubagentSlotPool {
	readonly #queue: SubagentSlotQueue<PoolDispatchItem>;
	readonly #useRuntimeBackpressure: boolean;
	#loopMonitor: IntervalHistogram | undefined;
	#loopWindowStart = 0;
	#heapHigh = false;
	#monitoring = false;

	constructor(options?: {
		readonly batchSize?: number | (() => number);
		readonly underPressure?: () => boolean;
		readonly disableRuntimeBackpressure?: boolean;
	}) {
		this.#useRuntimeBackpressure =
			options?.disableRuntimeBackpressure !== true && options?.underPressure === undefined;
		this.#queue = new SubagentSlotQueue<PoolDispatchItem>({
			batchSize: options?.batchSize ?? (() => subagentStartBatchSize(thisMachineSubagentLimit())),
			underPressure: options?.underPressure ?? (() => this.#isUnderRuntimePressure()),
		});
	}

	get starting(): number {
		return this.#queue.starting;
	}

	get waiting(): number {
		return this.#queue.waiting;
	}

	get batchSize(): number {
		return this.#queue.batchSize;
	}

	/**
	 * Returns an {@link ExecutionScheduler} bound to `sessionKey` that shares this process-wide pool.
	 * Preserves `reserve()` FIFO admission tickets (in O(N) time), start completion, and immediate cancel eviction.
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
						this.#finishItemStart(item);
					}
				},
				cancelled: false,
				dispatched: false,
				startFinished: false,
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
					if (!item.dispatched) return;
					this.#finishItemStart(item);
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
			// A dispatch that starts at once can finish its start before `scheduleDirect` returns its handle.
			let finishedEarly = false;
			const finishStart = (): void => {
				if (handle === undefined) finishedEarly = true;
				else handle.finishStart();
			};
			const ticket = (dispatch: () => Promise<void>): void => {
				if (state === "reserved") {
					state = "ready";
					handle = scheduleDirect(dispatch, () => {
						state = "dispatched";
						if (entered) resolveAdmission();
					});
					if (finishedEarly) handle.finishStart();
					maybeResolve();
					return;
				}
				handle = scheduleDirect(dispatch);
				if (finishedEarly) handle.finishStart();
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
			if (item.dispatched) continue;
			if (item.cancelled) {
				this.#finishItemStart(item);
				continue;
			}
			item.dispatched = true;
			void item.run();
		}
	}

	#finishItemStart(item: PoolDispatchItem): void {
		if (item.startFinished) return;
		item.startFinished = true;
		const next = this.#queue.finishStart(item);
		this.#startGranted(next);
		this.#syncBackpressureMonitor();
	}

	/** Heap usage, or event-loop lag over the latest window of about 100 ms. */
	#isUnderRuntimePressure(): boolean {
		if (!this.#useRuntimeBackpressure) return false;
		const stats = v8.getHeapStatistics();
		const ratio = stats.heap_size_limit > 0 ? stats.used_heap_size / stats.heap_size_limit : 0;
		if (ratio >= HEAP_PRESSURE_HIGH) this.#heapHigh = true;
		else if (ratio <= HEAP_PRESSURE_LOW) this.#heapHigh = false;
		const monitor = this.#loopMonitor;
		if (monitor === undefined) return this.#heapHigh;
		const p99Ms = monitor.percentile(99) / 1e6;
		const now = performance.now();
		if (now - this.#loopWindowStart >= EVENT_LOOP_LAG_WINDOW_MS) {
			monitor.reset();
			this.#loopWindowStart = now;
		}
		return this.#heapHigh || (Number.isFinite(p99Ms) && p99Ms >= EVENT_LOOP_LAG_THRESHOLD_MS);
	}

	#syncBackpressureMonitor(): void {
		if (!this.#useRuntimeBackpressure) return;
		if (this.#queue.waiting === 0) {
			this.#stopBackpressureMonitor();
			return;
		}
		if (this.#monitoring) return;
		this.#monitoring = true;
		try {
			this.#loopMonitor = monitorEventLoopDelay({ resolution: 20 });
			this.#loopMonitor.enable();
			this.#loopWindowStart = performance.now();
		} catch {
			this.#loopMonitor = undefined;
		}
	}

	#stopBackpressureMonitor(): void {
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

/** Test-only override for deterministic batch sizing without touching process limits. */
export function setSharedSubagentSlotPoolForTests(options: {
	readonly batchSize: number;
	readonly underPressure?: () => boolean;
}): void {
	sharedPool?.dispose();
	sharedPool = new ProcessSubagentSlotPool({
		batchSize: options.batchSize,
		underPressure: options.underPressure,
		disableRuntimeBackpressure: options.underPressure === undefined,
	});
}

export function resetSharedSubagentSlotPoolForTests(): void {
	sharedPool?.dispose();
	sharedPool = undefined;
}
