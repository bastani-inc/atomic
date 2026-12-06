import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import { taskOutputText } from "./command-output.js";
import { type NativeEvent, type OwnerSnapshot, spanElapsedMs, type TaskId, type TaskRecord } from "./contracts.js";
import {
	DEFAULT_TASK_HEARTBEAT_MS,
	formatTaskHeartbeat,
	isValidTaskHeartbeatMs,
	singleLine,
	TASK_HEARTBEAT_MESSAGE_TYPE,
	type TaskHeartbeatDetails,
	type TaskHeartbeatMessage,
	type TaskHeartbeatTask,
} from "./heartbeat-notice.js";
import { taskSessionKey } from "./session-scope.js";
import {
	type OwnerLease,
	type TaskLease,
	type TaskSubscription,
	type TaskSupervisor,
	taskOwnTranscriptEntries,
} from "./supervisor.js";

export * from "./heartbeat-notice.js";

/** Tasks described in full by one notice; further due tasks are only listed. */
export const TASK_HEARTBEAT_DETAIL_LIMIT = 8;
/** Further due tasks listed by name in one notice; the rest are counted. */
export const TASK_HEARTBEAT_LIST_LIMIT = 20;
/** Boundaries due within this window (capped at a quarter cadence) join the notice that is going out. */
export const TASK_HEARTBEAT_COALESCE_MS = 60_000;
/** While the owner has not read the previous notice, due tasks wait and are rechecked this often. */
export const TASK_HEARTBEAT_RECHECK_MS = 30_000;
/** How often a running shell's output is sampled to date its last output. */
export const TASK_HEARTBEAT_OUTPUT_SAMPLE_MS = 30_000;
const OUTPUT_TAIL_BYTES = 2048;
const OUTPUT_TAIL_LINES = 6;
const LINE_CHARS = 160;
const TITLE_CHARS = 120;
/** Longest delay a host timer accepts before it overflows to an immediate fire. */

/** One chat's live heartbeat sink: checks unread backpressure and delivers into that chat only. */
export interface TaskHeartbeatTarget {
	/** Whether a heartbeat this chat already received is still waiting, unread. */
	hasUnreadHeartbeat(): boolean;
	deliver(message: TaskHeartbeatMessage): Promise<void>;
}

/** Where an owner's heartbeats go. The host binds its own chat and resolves live child sessions by id. */
export interface TaskHeartbeatDelivery extends TaskHeartbeatTarget {
	/** Cadence for tasks launched without their own `heartbeatMs`; `0` disables. */
	defaultIntervalMs(): number;
	/** Live heartbeat target for a subagent-launched task; undefined drops transient heartbeats without falling back to the owner. */
	targetForSession?(launchedBy: string): TaskHeartbeatTarget | undefined;
}

/** The owner's default cadence, or the built-in one when its setting cannot be read or is out of range. */
export function defaultTaskHeartbeatMs(delivery: Pick<TaskHeartbeatDelivery, "defaultIntervalMs">): number {
	try {
		const configured = delivery.defaultIntervalMs();
		return isValidTaskHeartbeatMs(configured) ? configured : DEFAULT_TASK_HEARTBEAT_MS;
	} catch {
		return DEFAULT_TASK_HEARTBEAT_MS;
	}
}

export interface TaskHeartbeatClock {
	now(): number;
	setTimeout(run: () => void, delayMs: number): object;
	clearTimeout(handle: object): void;
}

/** Times the cadence on the monotonic clock, so a step of the wall clock neither delays nor bunches heartbeats (#5058). */
const systemClock: TaskHeartbeatClock = {
	now: () => performance.now(),
	setTimeout: (run, delayMs) => setLongTimeout(run, delayMs, { ref: false }),
	clearTimeout: (handle) => (handle as LongTimeout).clear(),
};

export interface TaskHeartbeatMonitorOptions {
	supervisor: TaskSupervisor;
	owner: OwnerLease;
	/** Read on every use, so a replaced session's binding takes over the same owner. */
	delivery: () => TaskHeartbeatDelivery | undefined;
	clock?: TaskHeartbeatClock;
}

type SessionKey = string | undefined;

type Tracked = {
	taskId: TaskId;
	readonly sessionKey: SessionKey;
	record: TaskRecord;
	/** First observed running: the anchor of the cadence. */
	startedAt: number;
	/** Frozen when the task is first observed; `0` disables. */
	intervalMs: number;
	/** Next boundary `startedAt + n × intervalMs`; absent when disabled. */
	nextAt?: number;
	lastActivityAt?: number;
	activityKey: string;
	/** Shells: retained output bytes observed so far. */
	outputEnd: bigint;
};

function activityKey(task: TaskRecord): string {
	return JSON.stringify([task.currentAction, task.metrics, task.attention, task.model]);
}

/** Whether the newest message in a child's history is an assistant turn whose tool calls have not returned yet. */
function endsInToolCall(entries: NonNullable<ReturnType<typeof taskOwnTranscriptEntries>>): boolean {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type !== "message") continue;
		const message = entry.message;
		return message.role === "assistant" && message.content.some((block) => block.type === "toolCall");
	}
	return false;
}

/** First boundary on the `startedAt + n × intervalMs` series strictly after `after`. */
function nextBoundary(startedAt: number, intervalMs: number, after: number): number {
	const n = Math.max(1, Math.floor((after - startedAt) / intervalMs) + 1);
	const boundary = startedAt + n * intervalMs;
	return boundary > after ? boundary : startedAt + (n + 1) * intervalMs;
}

function byBoundary(a: Tracked, b: Tracked): number {
	const left = a.nextAt ?? Number.POSITIVE_INFINITY;
	const right = b.nextAt ?? Number.POSITIVE_INFINITY;
	if (left !== right) return left - right;
	return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
}

/**
 * Periodic "is this still making progress?" notices for one task owner's running shells and subagents.
 *
 * Boundaries are anchored at the task's start and never at the previous delivery, missed boundaries are skipped rather
 * than replayed, and each launching session tracks its own coalescing, delivery, and unread-heartbeat backpressure
 * independently. Tasks due together for the same destination share one bounded notice.
 */
export class TaskHeartbeatMonitor {
	private readonly options: TaskHeartbeatMonitorOptions;
	private readonly clock: TaskHeartbeatClock;
	private readonly tracked = new Map<TaskId, Tracked>();
	private readonly recheckAtBySession = new Map<SessionKey, number>();
	private subscription?: TaskSubscription;
	private timer?: object;
	/** The time the current timer wakes for, so an unchanged schedule keeps its timer. */
	private timerAt?: number;
	private busy = false;
	private disposed = false;
	private nextSampleAt?: number;

	constructor(options: TaskHeartbeatMonitorOptions) {
		this.options = options;
		this.clock = options.clock ?? systemClock;
	}

	/** Begin watching the owner. Idempotent. */
	start(): void {
		if (this.subscription || this.disposed) return;
		const watched = this.options.supervisor.watchOwnerTasks(this.options.owner);
		if (!watched.ok) return;
		this.subscription = watched.value;
		this.subscription.onReconcile = (snapshot, events) => this.reconcile(snapshot, events);
		this.reconcile(this.subscription.snapshot, []);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.subscription?.dispose();
		this.subscription = undefined;
		this.tracked.clear();
		this.recheckAtBySession.clear();
		this.disarm();
	}

	/** Clear a disconnected launching session's backpressure state and drop any owed transient boundaries. */
	clearSessionState(sessionId: string): void {
		if (this.disposed) return;
		const hadRecheck = this.recheckAtBySession.delete(sessionId);
		let hasTracked = false;
		for (const entry of this.tracked.values()) {
			if (entry.sessionKey === sessionId && entry.nextAt !== undefined) {
				hasTracked = true;
				break;
			}
		}
		if (!hadRecheck && !hasTracked) return;
		const at = this.clock.now();
		let advanced = false;
		for (const entry of this.tracked.values()) {
			if (entry.sessionKey !== sessionId || entry.nextAt === undefined || entry.nextAt > at) continue;
			entry.nextAt = nextBoundary(entry.startedAt, entry.intervalMs, at);
			advanced = true;
		}
		if (hadRecheck || advanced) this.arm();
	}

	private reconcile(snapshot: OwnerSnapshot, events: readonly NativeEvent[]): void {
		if (this.disposed) return;
		if (snapshot.state !== "open") {
			if (snapshot.state === "closed") this.dispose();
			else {
				this.tracked.clear();
				this.recheckAtBySession.clear();
				this.disarm();
			}
			return;
		}
		const at = this.clock.now();
		const reported = new Set<TaskId>();
		for (const event of events) if (event.payload.kind === "task-activity") reported.add(event.payload.ref.taskId);
		const running = new Set<TaskId>();
		for (const task of snapshot.tasks) {
			// Queued, stopping, paused and finished tasks do not heartbeat.
			if (task.execution.kind !== "running") continue;
			const id = task.ref.taskId;
			running.add(id);
			const entry = this.tracked.get(id);
			if (entry) {
				// A record the snapshot did not change is the same object, with the same activity: only a changed one is
				// serialized again, not every running task's on every reconcile (#7133).
				if (entry.record !== task) {
					entry.record = task;
					const key = activityKey(task);
					if (key !== entry.activityKey) {
						entry.activityKey = key;
						entry.lastActivityAt = at;
					}
				}
				if (reported.has(id)) entry.lastActivityAt = at;
				continue;
			}
			const key = activityKey(task);
			const intervalMs = this.resolveInterval(task);
			this.tracked.set(id, {
				taskId: id,
				sessionKey: taskSessionKey(task),
				record: task,
				startedAt: at,
				intervalMs,
				...(intervalMs > 0 ? { nextAt: at + intervalMs } : {}),
				...(reported.has(id) ? { lastActivityAt: at } : {}),
				activityKey: key,
				outputEnd: 0n,
			});
		}
		for (const id of [...this.tracked.keys()]) if (!running.has(id)) this.tracked.delete(id);
		for (const [sessionKey, recheckAt] of [...this.recheckAtBySession]) {
			let stillOwed = false;
			for (const entry of this.tracked.values()) {
				if (entry.sessionKey === sessionKey && entry.nextAt !== undefined && entry.nextAt <= recheckAt) {
					stillOwed = true;
					break;
				}
			}
			if (!stillOwed) this.recheckAtBySession.delete(sessionKey);
		}
		if (!this.hasSampledShells()) this.nextSampleAt = undefined;
		else this.nextSampleAt ??= at + TASK_HEARTBEAT_OUTPUT_SAMPLE_MS;
		this.arm();
	}

	private resolveInterval(task: TaskRecord): number {
		// Owners with a heartbeat binding fix each task's cadence on its record at admission.
		if (task.heartbeatMs !== undefined) return isValidTaskHeartbeatMs(task.heartbeatMs) ? task.heartbeatMs : 0;
		const delivery = this.options.delivery();
		return delivery ? defaultTaskHeartbeatMs(delivery) : DEFAULT_TASK_HEARTBEAT_MS;
	}

	private hasSampledShells(): boolean {
		for (const entry of this.tracked.values())
			if (entry.record.kind === "command" && entry.intervalMs > 0) return true;
		return false;
	}

	private disarm(): void {
		if (this.timer === undefined) return;
		this.clock.clearTimeout(this.timer);
		this.timer = undefined;
		this.timerAt = undefined;
	}

	private arm(): void {
		if (this.disposed || this.busy) {
			this.disarm();
			return;
		}
		const sessionWakeAt = new Map<SessionKey, number>();
		for (const entry of this.tracked.values()) {
			if (entry.nextAt === undefined) continue;
			// A blocked session cannot receive anything before its own recheck, without delaying other sessions.
			const recheckAt = this.recheckAtBySession.get(entry.sessionKey);
			if (recheckAt !== undefined) {
				sessionWakeAt.set(entry.sessionKey, recheckAt);
				continue;
			}
			const current = sessionWakeAt.get(entry.sessionKey);
			if (current === undefined || entry.nextAt < current) sessionWakeAt.set(entry.sessionKey, entry.nextAt);
		}
		let wakeAt = Number.POSITIVE_INFINITY;
		for (const candidate of sessionWakeAt.values()) if (candidate < wakeAt) wakeAt = candidate;
		if (this.nextSampleAt !== undefined && this.nextSampleAt < wakeAt) wakeAt = this.nextSampleAt;
		// Activity reconciles many times a second; it rarely moves the next wake-up.
		if (this.timer !== undefined && this.timerAt === wakeAt) return;
		this.disarm();
		if (!Number.isFinite(wakeAt)) return;
		const delay = Math.max(1, Math.ceil(wakeAt - this.clock.now()));
		this.timerAt = wakeAt;
		this.timer = this.clock.setTimeout(() => {
			this.timer = undefined;
			this.timerAt = undefined;
			void this.wake();
		}, delay);
	}

	private async wake(): Promise<void> {
		if (this.disposed || this.busy) return;
		this.busy = true;
		try {
			let at = this.clock.now();
			if (this.nextSampleAt !== undefined && this.nextSampleAt <= at) {
				await this.sampleShellOutput(at);
				// Reading output can take a while: what is due, and the next boundary, are decided when it ends (#7133).
				at = this.clock.now();
				this.nextSampleAt = this.hasSampledShells() ? at + TASK_HEARTBEAT_OUTPUT_SAMPLE_MS : undefined;
			}
			await this.beat(at);
		} catch {
			// A failed check skips this boundary; the next one is already scheduled.
		} finally {
			this.busy = false;
			this.arm();
		}
	}

	private resolveTarget(sessionKey: SessionKey): TaskHeartbeatTarget | undefined {
		let delivery: TaskHeartbeatDelivery | undefined;
		try {
			delivery = this.options.delivery();
		} catch {
			return undefined;
		}
		if (!delivery) return undefined;
		if (sessionKey === undefined) return delivery;
		try {
			return delivery.targetForSession?.(sessionKey);
		} catch {
			return undefined;
		}
	}

	private async beat(at: number): Promise<void> {
		const sessionKeys = new Set<SessionKey>();
		for (const entry of this.tracked.values()) if (entry.nextAt !== undefined) sessionKeys.add(entry.sessionKey);
		const ordered = [...sessionKeys].sort((a, b) =>
			a === b ? 0 : a === undefined ? -1 : b === undefined ? 1 : a < b ? -1 : 1,
		);
		let sessionAt = at;
		for (const [index, sessionKey] of ordered.entries()) {
			if (this.disposed) return;
			// A later chat's turn comes after the earlier notices were prepared and delivered: it is decided then (#7133).
			if (index > 0) sessionAt = this.clock.now();
			try {
				await this.beatSession(sessionKey, sessionAt);
			} catch {
				// One session's failed delivery skips this boundary without blocking other sessions.
			}
		}
	}

	private async beatSession(sessionKey: SessionKey, at: number): Promise<void> {
		const recheckAt = this.recheckAtBySession.get(sessionKey);
		if (recheckAt !== undefined && recheckAt > at) return;
		this.recheckAtBySession.delete(sessionKey);
		const entries = [...this.tracked.values()].filter((entry) => entry.sessionKey === sessionKey);
		if (!entries.some((entry) => entry.nextAt !== undefined && entry.nextAt <= at)) return;
		const target = this.resolveTarget(sessionKey);
		if (!target) {
			for (const entry of entries) {
				if (entry.nextAt !== undefined && entry.nextAt <= at)
					entry.nextAt = nextBoundary(entry.startedAt, entry.intervalMs, at);
			}
			return;
		}
		let unread = false;
		try {
			unread = target.hasUnreadHeartbeat() === true;
		} catch {
			unread = false;
		}
		if (unread) {
			// One outstanding notice per destination chat: due tasks stay owed and join the next notice instead of stacking.
			this.recheckAtBySession.set(sessionKey, at + TASK_HEARTBEAT_RECHECK_MS);
			return;
		}
		const batch = entries
			.filter(
				(entry) =>
					entry.nextAt !== undefined &&
					entry.nextAt <= at + Math.min(TASK_HEARTBEAT_COALESCE_MS, entry.intervalMs / 4),
			)
			.sort(byBoundary);
		for (const entry of batch)
			entry.nextAt = nextBoundary(entry.startedAt, entry.intervalMs, Math.max(at, entry.nextAt ?? at));
		try {
			const details = await this.describe(batch, at);
			// A task that finished while its notice was being prepared is no longer mentioned.
			const live = (taskId: string) => this.tracked.has(taskId as TaskId);
			details.tasks = details.tasks.filter((task) => live(task.taskId));
			details.more = details.more.filter((task) => live(task.taskId));
			details.moreCount = batch.slice(TASK_HEARTBEAT_DETAIL_LIMIT).filter((entry) => live(entry.taskId)).length;
			if (details.tasks.length === 0 || this.disposed) return;
			const liveTarget = this.resolveTarget(sessionKey);
			if (!liveTarget) return;
			await liveTarget.deliver({
				customType: TASK_HEARTBEAT_MESSAGE_TYPE,
				content: formatTaskHeartbeat(details),
				display: true,
				details,
			});
		} finally {
			// Preparing and delivering the notice can take a while: these tasks' boundaries that passed meanwhile are not
			// owed, or the next notice would follow this one at once (#7133).
			const now = this.clock.now();
			for (const entry of batch)
				if (entry.nextAt !== undefined && entry.nextAt <= now)
					entry.nextAt = nextBoundary(entry.startedAt, entry.intervalMs, now);
		}
	}

	private async describe(batch: readonly Tracked[], at: number): Promise<TaskHeartbeatDetails> {
		const detailed = batch.slice(0, TASK_HEARTBEAT_DETAIL_LIMIT);
		const rest = batch.slice(TASK_HEARTBEAT_DETAIL_LIMIT);
		const tasks: TaskHeartbeatTask[] = [];
		for (const entry of detailed) tasks.push(await this.describeTask(entry, at));
		return {
			// Shown to the user: the wall clock, while the cadence runs on the monotonic one (#5058).
			scheduledAt: Date.now(),
			tasks,
			more: rest.slice(0, TASK_HEARTBEAT_LIST_LIMIT).map((entry) => ({
				taskId: entry.taskId,
				kind: entry.record.kind,
				title: singleLine(entry.record.title, TITLE_CHARS),
			})),
			moreCount: rest.length,
		};
	}

	private async describeTask(entry: Tracked, at: number): Promise<TaskHeartbeatTask> {
		const task = entry.record;
		const lease = this.lease(entry.taskId);
		const described: TaskHeartbeatTask = {
			taskId: entry.taskId,
			kind: task.kind,
			title: singleLine(task.title, TITLE_CHARS),
			...(task.agentName === undefined ? {} : { agentName: singleLine(task.agentName, TITLE_CHARS) }),
			...(task.kind === "agent" && task.model !== undefined ? { model: task.model } : {}),
			...(task.kind === "agent" && task.thinking !== undefined ? { thinking: task.thinking } : {}),
			...(task.kind === "agent" && task.requestedModel !== undefined ? { requestedModel: task.requestedModel } : {}),
			elapsedMs: task.elapsedSpan ? spanElapsedMs(task.elapsedSpan) : Math.max(0, at - entry.startedAt),
			intervalMs: entry.intervalMs,
		};
		if (task.kind === "command" && lease) {
			const end = await this.observeOutput(entry, lease, at);
			if (end !== undefined) described.output = { bytes: Number(end), tail: await this.outputTail(lease, end) };
		}
		if (entry.lastActivityAt !== undefined) described.lastActivityAgoMs = Math.max(0, at - entry.lastActivityAt);
		if (task.kind === "agent") {
			const entries = lease ? taskOwnTranscriptEntries(lease) : undefined;
			if (task.currentAction)
				described.currentAction = {
					tool: singleLine(task.currentAction.tool, 60),
					text: singleLine(task.currentAction.text, LINE_CHARS),
					// The record keeps the last reported action after its tool returns. The child's own history says
					// whether a call is still outstanding: its last message is an assistant turn that called tools.
					running: entries !== undefined && endsInToolCall(entries),
				};
			if (task.metrics?.toolCount !== undefined) described.toolCount = task.metrics.toolCount;
			if (entries)
				described.turnCount = entries.filter(
					(item) => item.type === "message" && item.message.role === "assistant",
				).length;
		}
		if (task.attention.kind === "input-needed")
			described.attention = `waiting for input: ${singleLine(task.attention.prompt, LINE_CHARS)}`;
		else if (task.attention.kind === "no-recent-activity") described.attention = "no recent activity";
		return described;
	}

	private lease(taskId: TaskId): TaskLease | undefined {
		const found = this.options.supervisor.lookupTask(this.options.owner, taskId);
		return found.ok ? found.value : undefined;
	}

	private async sampleShellOutput(at: number): Promise<void> {
		for (const entry of [...this.tracked.values()]) {
			if (entry.record.kind !== "command" || entry.intervalMs === 0) continue;
			const lease = this.lease(entry.taskId);
			if (lease) await this.observeOutput(entry, lease, at);
		}
	}

	/** Current retained output size; growth since the last look dates the shell's last output. */
	private async observeOutput(entry: Tracked, lease: TaskLease, at: number): Promise<bigint | undefined> {
		const end = await findOutputEnd(this.options.supervisor, lease, entry.outputEnd);
		if (end === undefined) return undefined;
		if (end > entry.outputEnd) {
			entry.outputEnd = end;
			entry.lastActivityAt = at;
		}
		return end;
	}

	private async outputTail(lease: TaskLease, end: bigint): Promise<string[]> {
		if (end === 0n) return [];
		const start = end > BigInt(OUTPUT_TAIL_BYTES) ? end - BigInt(OUTPUT_TAIL_BYTES) : 0n;
		const page = await this.options.supervisor.readTaskOutput(lease, {
			start: String(start),
			maximumBytes: OUTPUT_TAIL_BYTES,
		});
		if (!page.ok) return [];
		const lines = taskOutputText(page.value).split("\n");
		// The window can open mid-line; that fragment is not a line of output.
		if (start > 0n) lines.shift();
		return lines
			.map((line) => {
				// A CRLF ending is not a redraw; a carriage return inside a line redraws it, so its last state counts.
				const ended = line.replace(/\r+$/, "");
				return singleLine(ended.slice(ended.lastIndexOf("\r") + 1), LINE_CHARS).trimEnd();
			})
			.filter((line) => line.trim().length > 0)
			.slice(-OUTPUT_TAIL_LINES);
	}
}

/**
 * Retained output size of a running shell, found with one-byte reads: a read past the end returns nothing. Gallops
 * from the last known size, then bisects, so a large burst of output costs a few dozen tiny reads, not a full scan.
 */
async function findOutputEnd(supervisor: TaskSupervisor, lease: TaskLease, from: bigint): Promise<bigint | undefined> {
	const probe = async (offset: bigint): Promise<{ before: boolean; end: bigint } | undefined> => {
		const page = await supervisor.readTaskOutput(lease, { start: String(offset), maximumBytes: 1 });
		if (!page.ok) return undefined;
		if (page.value.nextOffset !== undefined) return { before: true, end: BigInt(page.value.nextOffset) };
		let end = offset;
		for (const chunk of page.value.chunks) if (BigInt(chunk.offsets.end) > end) end = BigInt(chunk.offsets.end);
		for (const range of page.value.omittedRanges) if (BigInt(range.end) > end) end = BigInt(range.end);
		// No byte beyond this page: the output ends at its last byte, or at or before `offset` when it is empty.
		return { before: end > offset, end };
	};
	let low = from;
	const first = await probe(low);
	if (!first) return undefined;
	if (!first.before) return first.end > from ? first.end : from;
	let step = 65_536n;
	let high = low + step;
	for (;;) {
		const result = await probe(high);
		if (!result) return undefined;
		if (!result.before) {
			if (result.end > high) return result.end;
			break;
		}
		low = high;
		step *= 2n;
		high = low + step;
	}
	// The output ends after `low` and at or before `high`.
	while (high - low > 1n) {
		const middle = low + (high - low) / 2n;
		const result = await probe(middle);
		if (!result) return undefined;
		if (result.before) low = middle;
		else if (result.end > middle) return result.end;
		else high = middle;
	}
	return high;
}
