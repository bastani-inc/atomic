import { AsyncLocalStorage } from "node:async_hooks";
import { asyncScope } from "../async-scope.ts";
import { TaskCleanupError, type TaskCleanupPhase } from "./cleanup-error.js";
import type * as C from "./contracts.js";
import { trackAdmittedAgentTask } from "./execution-scope.js";
import { type ForegroundCalls, insideScriptAwaitedCall, noteScriptAwaitedTask } from "./foreground-calls.js";
import { defaultTaskHeartbeatMs, type TaskHeartbeatDelivery, TaskHeartbeatMonitor } from "./heartbeat.js";
import { bindTaskOwnerView, closeTaskOwnerIdentity, openTaskOwnerIdentity, taskOwnerOfView } from "./owner-identity.ts";
import { cancelPausedOwnerTasks } from "./pause.js";
import {
	automaticWaitBudgetMs,
	DEFAULT_AGENT_WAIT_BUDGET_MS,
	type FakeExecution,
	type FakeRunnerContext,
	type OwnerLease,
	type TaskLease,
	TaskSupervisor,
	type TrustedTaskHost,
	type WaitLease,
} from "./supervisor.js";
import { checkedTaskResumerAccess, TASK_RESUMER_ACCESS } from "./task-resumer.ts";

export type AgentTaskRunnerFactory = (context: FakeRunnerContext, intent: C.AgentIntent) => FakeExecution;
/** A command that runs in the background, as its owner's session saves the notice it gets should Atomic end first. */
export interface CommandInBackground {
	readonly title?: string;
	/** The session that launched it into the owner it shares, whose notice it is. */
	readonly launchedBy?: string;
	/** Its completion, when it settled already. */
	readonly settledCompletionId?: string;
	/** Exact open output spool basename bound from the command's own OutputStore handle on POSIX. */
	readonly spoolFile?: string;
	/** Device id of the bound output spool file on POSIX (decimal string). */
	readonly spoolDev?: string;
	/** Inode number of the bound output spool file on POSIX (decimal string). */
	readonly spoolIno?: string;
}

/** Per owner, how it tracks a wait it did not register itself, so that a message for its session moves that wait too. */
const messageWaitTrackers = new WeakMap<object, (wait: WaitLease) => void>();

/** Tracks `wait`, a command's first foreground observation through `host` or a view of it, as `waitForTask` waits are. */
export function trackForegroundWait(host: AgentTaskHost, wait: WaitLease): void {
	messageWaitTrackers.get(taskOwnerOfView(host) ?? host)?.(wait);
}

/** Per owner, the tasks whose settlement a wait returned, newest last: their notices bring nothing new. */
const settledByWaits = new WeakMap<object, Set<string>>();
/** The most tasks per owner {@link settledByWaits} keeps. */
const SETTLED_BY_WAITS_KEPT = 256;

function noteSettledByWait(owner: object, taskId: string): void {
	const settled = settledByWaits.get(owner) ?? new Set<string>();
	settledByWaits.set(owner, settled);
	settled.delete(taskId);
	settled.add(taskId);
	for (const oldest of settled) {
		if (settled.size <= SETTLED_BY_WAITS_KEPT) break;
		settled.delete(oldest);
	}
}

/** Whether a wait through `host`, or a view of it, returned the settlement of the task `taskId`. */
export function waitReturnedSettlement(host: AgentTaskHost, taskId: string): boolean {
	return settledByWaits.get(taskOwnerOfView(host) ?? host)?.has(taskId) === true;
}

/** Per owner, its session's foreground calls: a message for the session moves them to the background. */
const sessionForegroundCalls = new WeakMap<object, ForegroundCalls>();

/** Binds `host` to its session's foreground calls, which a message for the session moves to the background. */
export function bindForegroundCalls(host: AgentTaskHost, calls: ForegroundCalls): void {
	sessionForegroundCalls.set(host, calls);
}

/** The foreground calls of the session `host`, or an extension generation's view of it, acts for. */
export function foregroundCallsOf(host: AgentTaskHost | undefined): ForegroundCalls | undefined {
	return host === undefined ? undefined : sessionForegroundCalls.get(taskOwnerOfView(host) ?? host);
}

/**
 * Watches a model's foreground call through `host` or a view of it: `release` runs once, when a message for the
 * session arrives, or at once while one waits for the next turn. Returns what stops watching.
 */
export function watchForegroundCall(
	host: AgentTaskHost | undefined,
	release: (reason: C.YieldReason) => void,
): () => void {
	return foregroundCallsOf(host)?.watch(release) ?? (() => {});
}

/**
 * Moves `wait`, a model's foreground wait just registered through `host` or a view of it, to the background at once
 * while a message for the owner's session waits for the next turn boundary, which the wait would otherwise put off.
 */
export function yieldModelWaitWhileMessagesWait(host: AgentTaskHost, wait: WaitLease): void {
	if (insideScriptAwaitedCall()) return;
	const owner = (taskOwnerOfView(host) ?? host) as AgentTaskHost;
	const reason = sessionForegroundCalls.get(owner)?.waiting();
	if (reason !== undefined) owner.ownerBinding.supervisor.yieldTaskWait(wait, reason);
}

export type AgentTaskHostBinding = Omit<TrustedTaskHost, "createRunner"> & {
	/** The owner's chat for periodic task heartbeats; omitted, the owner's tasks never heartbeat. */
	heartbeat?: TaskHeartbeatDelivery;
	/** Saves the notice a command in the background gets should this process end before it settles (#7111). */
	onCommandBackground?: (ref: C.NativeTaskRef, command: CommandInBackground) => Promise<void>;
};

/**
 * The runner factory of one launch, handed to its dispatch once. The task runs in this launch's async context, and every
 * promise reaction it leaves waiting keeps that context's store until it runs, including reactions that outlive the
 * task, such as one on its owner's session write chain. So the store keeps the factory, and the launch input it closes
 * over, only until the dispatch takes it.
 */
interface RunnerHandoff {
	factory: AgentTaskRunnerFactory | undefined;
}

// S1 converges repeated live-scope bindings on one owner, so dispatch context is shared too.
const runners = asyncScope<RunnerHandoff>();

/**
 * Runs a callback in the async context of this module's load, outside every session. An owner can outlive the
 * session that first bound it, so what it keeps for its lifetime must not start in that
 * session's async context, which would keep the session reachable.
 */
const outsideAnySession = AsyncLocalStorage.snapshot();

/**
 * @internal The key under which a tool result names the task settlements it hands the model, as the subagent tool's
 * `wait` and launch results do (#7177). It is a symbol: no tool's ordinary details can carry it, and it never reaches
 * the transcript or RPC. A copy of the result made with spread keeps it.
 */
export const RETURNED_SETTLEMENTS = Symbol.for("atomic.tool-result.returned-settlements.v1");

/** The settlements `result` names under {@link RETURNED_SETTLEMENTS}; none when it names none. */
export function returnedSettlementsOf(result: object): C.TaskId[] {
	const taskIds = (result as Record<symbol, unknown>)[RETURNED_SETTLEMENTS];
	return Array.isArray(taskIds) ? taskIds.filter((taskId): taskId is C.TaskId => typeof taskId === "string") : [];
}

/** The task API of a supervisor: the methods its class defines, and nothing an object inherits. */
const SUPERVISOR_METHODS = Object.getOwnPropertyNames(TaskSupervisor.prototype).filter(
	(name) =>
		name !== "constructor" &&
		typeof Reflect.getOwnPropertyDescriptor(TaskSupervisor.prototype, name)?.value === "function",
) as (keyof TaskSupervisor)[];

/**
 * A view of `supervisor`: a plain object with the supervisor's task API, each method of which runs `check` first and
 * throws what it throws, and, under {@link TASK_RESUMER_ACCESS}, its access to the supervisor's resumers, checked the
 * same way. The view neither wraps the supervisor nor returns it: what it inherits is an ordinary object's.
 */
function checkedSupervisor(supervisor: TaskSupervisor, check: () => void): TaskSupervisor {
	const view: Record<PropertyKey, unknown> = { [TASK_RESUMER_ACCESS]: checkedTaskResumerAccess(supervisor, check) };
	for (const name of SUPERVISOR_METHODS)
		view[name] = (...args: unknown[]) => {
			check();
			return (supervisor[name] as (...args: unknown[]) => unknown).apply(supervisor, args);
		};
	return view as unknown as TaskSupervisor;
}

/** An extension generation's view of its session's task owner: see {@link AgentTaskHost.generationView}. */
export interface GenerationTaskHostView {
	readonly host: AgentTaskHost;
	/**
	 * The generation retired: the observations of the owner it opened end, the task watches among them, and what it set
	 * in the owner's binding is put back.
	 */
	retire(): void;
}

/** How many returned settlements a host remembers until their notices arrive (#7177). */
const MAX_RETURNED_SETTLEMENTS = 1024;

/** Internal trusted-host seam. Bind actual host identity, never model-supplied scope. */
export class AgentTaskHost {
	private readonly supervisor = new TaskSupervisor();
	private readonly owner;
	private binding: AgentTaskHostBinding;
	private readonly messageWaits = new Set<WaitLease>();
	/**
	 * The completions whose settled result a tool call returned to the model, oldest first; see
	 * {@link noteSettlementReturned}. At most {@link MAX_RETURNED_SETTLEMENTS} are kept.
	 */
	private readonly returnedSettlements = new Set<string>();
	private readonly heartbeats: TaskHeartbeatMonitor;
	/** Whether this owner has launched anything; owners that never do pay nothing for heartbeats. */
	private launched = false;
	/** Rebinding updates callbacks, never native identity or ownership. */
	updateBinding(binding: Omit<AgentTaskHostBinding, "scope">): void {
		this.binding = { ...this.binding, ...binding };
		this.watchHeartbeats();
	}
	/** Internal projection binding; never serialize these native-backed capabilities. */
	get ownerBinding(): {
		supervisor: TaskSupervisor;
		owner: OwnerLease;
		waitForTask: AgentTaskHost["waitForTask"];
		onCommandBackground: (taskId: C.TaskId) => Promise<void>;
	} {
		return {
			supervisor: this.supervisor,
			owner: this.owner,
			waitForTask: this.waitForTask.bind(this),
			onCommandBackground: (taskId) => this.noteCommandInBackground(taskId),
		};
	}

	constructor(binding: AgentTaskHostBinding) {
		this.binding = binding;
		openTaskOwnerIdentity(this);
		messageWaitTrackers.set(this, (wait) => this.trackMessageWait(wait));
		// The native host keeps this binding as long as the owner lives; the heartbeat belongs to whichever session
		// binds the owner, so it reaches the monitor only through `updateBinding`.
		const { heartbeat: _heartbeat, ...hostBinding } = binding;
		const host = this.supervisor.bindHostSession({
			...hostBinding,
			authorizeLaunch: (intent) => {
				this.authorizeTaskLaunch();
				this.binding.authorizeLaunch(intent);
			},
			authorizeCommandLaunch: (intent, origin) => {
				this.authorizeTaskLaunch();
				this.binding.authorizeCommandLaunch?.(intent, origin);
			},
			onTaskFinishing: (ref, receipt, until) => this.binding.onTaskFinishing?.(ref, receipt, until),
			onTaskSettled: (ref, receipt, timing) => this.binding.onTaskSettled?.(ref, receipt, timing),
			onTaskCleanupQuarantined: (ref, resources) => this.binding.onTaskCleanupQuarantined?.(ref, resources),
			defaultHeartbeatMs: () =>
				this.binding.heartbeat ? defaultTaskHeartbeatMs(this.binding.heartbeat) : undefined,
			commandSlots: () => this.binding.commandSlots?.(),
			createRunner: (context, intent) => {
				const handoff = runners.getStore();
				const runner = handoff?.factory;
				if (!handoff || !runner) throw new Error("Agent runner factory missing from launch context");
				handoff.factory = undefined;
				return runner(context, intent);
			},
		});
		const opened = this.supervisor.openTaskOwner(host, binding.scope);
		if (!opened.ok) throw new Error(`${opened.error.code}: ${opened.error.message}`);
		this.owner = opened.value;
		// One monitor per owner, whichever session currently binds it.
		this.heartbeats = new TaskHeartbeatMonitor({
			supervisor: this.supervisor,
			owner: this.owner,
			delivery: () => this.binding.heartbeat,
		});
	}

	/** One monitor per owner, started with its first launch, whichever session binds it then. */
	private watchHeartbeats(): void {
		if (this.launched && this.binding.heartbeat) outsideAnySession(() => this.heartbeats.start());
	}

	startAgentTask(
		intent: C.AgentIntent,
		operation: C.OperationId,
		runner: AgentTaskRunnerFactory,
		schedule?: (dispatch: () => Promise<void>) => void,
		cleanupQueued?: (
			taskId: C.TaskId,
			cause: C.CancelCause,
			intent: Promise<void> | undefined,
			handoff: () => void,
		) => Promise<void>,
	): Promise<C.Result<{ taskId: C.TaskId; lease: TaskLease }, C.StartFailure>> {
		return this.startAgentTaskAs(this, intent, operation, runner, schedule, cleanupQueued);
	}

	/** {@link startAgentTask}, admitted as `holder`'s: a callback scope collecting the task stops it through `holder`. */
	private async startAgentTaskAs(
		holder: AgentTaskHost,
		...[intent, operation, runner, schedule, cleanupQueued]: Parameters<AgentTaskHost["startAgentTask"]>
	): Promise<C.Result<{ taskId: C.TaskId; lease: TaskLease }, C.StartFailure>> {
		const started = await runners.run({ factory: runner }, () =>
			this.supervisor.startAgentTask(this.owner, intent, operation, schedule, cleanupQueued),
		);
		if (started.ok)
			trackAdmittedAgentTask({ host: holder, taskId: this.supervisor.taskReference(started.value).taskId });
		return started.ok
			? {
					ok: true as const,
					value: { taskId: this.supervisor.taskReference(started.value).taskId, lease: started.value },
				}
			: started;
	}
	resolveTask(taskId: C.TaskId): C.Result<TaskLease, C.WaitError> {
		return this.supervisor.lookupTask(this.owner, taskId);
	}
	/**
	 * Keeps a finished task's record past the finished-task retention until {@link releaseTaskRecord}, while its
	 * completion notice is still being built (#4385). A task this owner does not hold, or never had, is left alone and
	 * the refusal returned: a task the owner already evicted, also one it evicts while this call resolves it, refuses
	 * with `TaskEvicted` (#4472).
	 */
	retainTaskRecord(taskId: C.TaskId): C.Result<void, C.WaitError> {
		const task = this.resolveTask(taskId);
		return task.ok ? this.supervisor.retainTaskRecord(task.value) : task;
	}
	/**
	 * @internal The model has the task id of command `taskId`, which goes on in the background. Resolves once the notice
	 * it gets should this process end before it settles is saved, or right away when it needs none (#7111).
	 */
	async noteCommandInBackground(taskId: C.TaskId): Promise<void> {
		const save = this.binding.onCommandBackground;
		if (save === undefined) return;
		const task = this.resolveTask(taskId);
		const record = task.ok ? this.taskRecords(new Set([taskId]))[0] : undefined;
		if (!task.ok || record?.kind !== "command") return;
		const settledCompletionId = this.supervisor.taskCompletionId(task.value);
		const spool = this.supervisor.taskSpoolProvenance(task.value);
		await save(record.ref, {
			...(record.title ? { title: record.title } : {}),
			...(record.launchedBy === undefined ? {} : { launchedBy: record.launchedBy }),
			...(settledCompletionId === undefined ? {} : { settledCompletionId }),
			...(spool === undefined ? {} : spool),
		});
	}

	/**
	 * @internal A tool call's final result, as the model receives it, carried the settled result of `taskId`, as
	 * `subagent wait` does. That settlement's completion notice then joins the transcript without starting a turn of its
	 * own: the model already has the result (#7177). The mark names the settlement, so it never affects a later one. A
	 * notice already `admitted`, as when it reached the session before the tool call ended, gets no mark: every mark kept
	 * waits for a notice still to come, and is forgotten when it comes.
	 */
	noteSettlementReturned(taskId: C.TaskId, admitted: (completionId: string) => boolean): string | undefined {
		const task = this.resolveTask(taskId);
		const completionId = task.ok ? this.supervisor.taskCompletionId(task.value) : undefined;
		if (completionId === undefined || admitted(completionId)) return undefined;
		this.returnedSettlements.delete(completionId);
		this.returnedSettlements.add(completionId);
		if (this.returnedSettlements.size > MAX_RETURNED_SETTLEMENTS)
			this.returnedSettlements.delete(this.returnedSettlements.values().next().value!);
		return completionId;
	}

	/** @internal Whether a tool call returned the settled result whose completion is `completionId` to the model. */
	settlementReturned(completionId: string): boolean {
		return this.returnedSettlements.has(completionId);
	}

	/** @internal The notice of `completionId` was delivered: its mark is no longer needed. */
	forgetSettlementReturned(completionId: string): void {
		this.returnedSettlements.delete(completionId);
	}

	/** Ends a {@link retainTaskRecord} hold; a task this owner no longer keeps is left alone. */
	releaseTaskRecord(taskId: C.TaskId): void {
		const task = this.resolveTask(taskId);
		if (task.ok) this.supervisor.releaseTaskRecord(task.value);
	}

	/**
	 * The launch's observation of an agent task, which always runs in the background: it yields once registered, with
	 * `explicit` when the launch asked for the background and `default-background` otherwise, also for any other policy
	 * an untyped caller passes. Wait for the task explicitly with {@link waitForTask}.
	 */
	observeAgentLaunch(taskId: C.TaskId, policy?: { readonly kind: "background" }, onRegistered?: () => void) {
		const task = this.resolveTask(taskId);
		const background = policy?.kind === "background" ? policy : undefined;
		return task.ok
			? this.supervisor.initialObservation(task.value, background, () => onRegistered?.())
			: Promise.resolve(task);
	}

	/**
	 * Waits for the task to settle, until `budgetMs` (the owner's agent budget when omitted) yields the wait. An aborted
	 * `signal` ends the wait at once with `ObserverCancelled`, as it does when it is already aborted; the task keeps running.
	 */
	waitForTask(taskId: C.TaskId, budgetMs?: number, onRegistered?: (wait: WaitLease) => void, signal?: AbortSignal) {
		noteScriptAwaitedTask(taskId);
		let registered: WaitLease | undefined;
		const stop = () => {
			if (registered) this.supervisor.disposeTaskWait(registered);
		};
		signal?.addEventListener("abort", stop, { once: true });
		return this.supervisor
			.waitForTaskId(this.owner, taskId, budgetMs, (wait) => {
				registered = wait;
				this.trackMessageWait(wait);
				onRegistered?.(wait);
				if (signal?.aborted) stop();
			})
			.then((observed) => {
				if (observed.ok && observed.value.kind === "settled") noteSettledByWait(this, taskId);
				return observed;
			})
			.finally(() => signal?.removeEventListener("abort", stop));
	}

	/** The automatic foreground budget this owner gives a command wait that names none (bash's default); `undefined` waits until settled. */
	get commandWaitBudgetMs(): number | undefined {
		return automaticWaitBudgetMs(this.binding.tasks?.wait, true);
	}

	/** Budget for an explicit bounded observation, including when this owner's normal policy waits until settled. */
	get boundedAgentWaitBudgetMs(): number {
		return automaticWaitBudgetMs(this.binding.tasks?.wait, false) ?? DEFAULT_AGENT_WAIT_BUDGET_MS;
	}

	/** Let inbound routing reach SDK admission instead of waiting for this owner to become idle. */
	get hasActiveTaskWaits(): boolean {
		return this.messageWaits.size > 0;
	}

	/** Incoming owner messages release observation only, never the child execution. */
	yieldTaskWaits(reason: C.YieldReason): void {
		for (const wait of this.messageWaits) this.supervisor.yieldTaskWait(wait, reason);
	}

	private trackMessageWait(wait: WaitLease): void {
		// A call a script awaits is not moved by a message: its script is.
		if (insideScriptAwaitedCall()) return;
		this.messageWaits.add(wait);
		const remove = () => this.messageWaits.delete(wait);
		void this.supervisor.observeTaskWait(wait).then(remove, remove);
	}

	cancelTask(
		taskId: C.TaskId,
		cause: C.CancelCause,
	): Promise<C.Result<C.CancelReceipt, C.CancelError> | { ok: false; error: C.WaitError }> {
		const task = this.resolveTask(taskId);
		return task.ok ? this.supervisor.cancelTask(task.value, cause) : Promise.resolve(task);
	}

	watchOwnerTasks(cursor?: C.Cursor) {
		return this.supervisor.watchOwnerTasks(this.owner, cursor);
	}

	/** This owner's current records of the tasks `ids` names, or of all, without a fresh snapshot of them (#5186). */
	taskRecords(ids?: ReadonlySet<C.TaskId>): readonly C.TaskRecord[] {
		return this.supervisor.taskRecords(this.owner, ids);
	}

	reportSettledTasks(): void {
		this.supervisor.reportSettledTasks(this.owner);
	}

	close(cause: C.OwnerCloseCause) {
		closeTaskOwnerIdentity(this);
		this.heartbeats.dispose();
		return this.supervisor.closeTaskOwner(this.owner, cause);
	}

	/**
	 * The owning session reloads: its commands that wait for a shell-command slot never start, while the commands that
	 * run go on. Resolves once those cancelled have settled.
	 */
	retireUnstartedCommands(): Promise<void> {
		return this.supervisor.retireUnstartedCommands(this.owner);
	}

	/**
	 * `host` as an extension generation holds it, so the owner outlives a reload while what the retired generation kept of
	 * it stops working. Every use runs `check` first: a call that returns a promise rejects with what it throws, any other
	 * use throws it. That covers the view's `ownerBinding`: its owner capability and its view of the supervisor check
	 * before every use too, so a task capability handed out is no use once the check fails. No reference to the host, its
	 * owner or its supervisor is reachable from the view. `retire` ends the observations of the owner opened through it,
	 * and puts back what it set in the owner's binding.
	 */
	static generationView(host: AgentTaskHost, check: () => void): GenerationTaskHostView {
		const supervisor = checkedSupervisor(host.supervisor, check);
		const owner = host.supervisor.deriveOwnerLease(host.owner, check);
		// Each part of the owner's binding the view set, with what it replaced, to put back when the view retires.
		const rebound: [key: keyof AgentTaskHostBinding, value: unknown, replaced: unknown][] = [];
		const checked =
			<A extends unknown[], R>(operation: (...args: A) => R) =>
			(...args: A): R => {
				check();
				return operation(...args);
			};
		const checkedAsync =
			<A extends unknown[], R>(operation: (...args: A) => Promise<R>) =>
			async (...args: A): Promise<R> => {
				check();
				return operation(...args);
			};
		const view: { [K in keyof AgentTaskHost]: AgentTaskHost[K] } = {
			updateBinding: checked((binding) => {
				// Read what it supplies once, so that what is installed is what retirement puts back.
				const supplied = Object.entries(binding) as [keyof AgentTaskHostBinding, unknown][];
				for (const [key, value] of supplied) rebound.push([key, value, host.binding[key]]);
				host.updateBinding(Object.fromEntries(supplied) as Omit<AgentTaskHostBinding, "scope">);
			}),
			get ownerBinding() {
				check();
				return {
					supervisor,
					owner,
					waitForTask: view.waitForTask,
					onCommandBackground: (taskId: C.TaskId) => view.noteCommandInBackground(taskId),
				};
			},
			// Its tasks are admitted as the view's, so that a callback scope collecting them stops them through it.
			startAgentTask: checkedAsync((...args) => host.startAgentTaskAs(view as unknown as AgentTaskHost, ...args)),
			resolveTask: checked((taskId) => host.resolveTask(taskId)),
			retainTaskRecord: checked((taskId) => host.retainTaskRecord(taskId)),
			noteCommandInBackground: checkedAsync((taskId) => host.noteCommandInBackground(taskId)),
			noteSettlementReturned: checked((taskId, admitted) => host.noteSettlementReturned(taskId, admitted)),
			settlementReturned: checked((completionId) => host.settlementReturned(completionId)),
			forgetSettlementReturned: checked((completionId) => host.forgetSettlementReturned(completionId)),
			releaseTaskRecord: checked((taskId) => host.releaseTaskRecord(taskId)),
			observeAgentLaunch: checkedAsync((taskId, policy, onRegistered) =>
				host.observeAgentLaunch(taskId, policy, onRegistered),
			),
			waitForTask: checkedAsync((taskId, budgetMs, onRegistered, signal) =>
				host.waitForTask(taskId, budgetMs, onRegistered, signal),
			),
			get commandWaitBudgetMs() {
				check();
				return host.commandWaitBudgetMs;
			},
			get boundedAgentWaitBudgetMs() {
				check();
				return host.boundedAgentWaitBudgetMs;
			},
			get hasActiveTaskWaits() {
				check();
				return host.hasActiveTaskWaits;
			},
			yieldTaskWaits: checked((reason) => host.yieldTaskWaits(reason)),
			cancelTask: checkedAsync((taskId, cause) => host.cancelTask(taskId, cause)),
			// Through the view's owner capability, so the watch ends when the view retires.
			watchOwnerTasks: checked((cursor) => host.supervisor.watchOwnerTasks(owner, cursor)),
			taskRecords: checked((ids) => host.taskRecords(ids)),
			reportSettledTasks: checked(() => host.reportSettledTasks()),
			close: checkedAsync((cause) => host.close(cause)),
			retireUnstartedCommands: checkedAsync(() => host.retireUnstartedCommands()),
			noteReloadStop: checked((taskId) => host.noteReloadStop(taskId)),
			clearSessionHeartbeatState: checked((sessionId) => host.clearSessionHeartbeatState(sessionId)),
			closeError: checked((phase, failure) => host.closeError(phase, failure)),
			pauseTasks: checkedAsync(() => host.pauseTasks()),
			resumeTasks: checked(() => host.resumeTasks()),
		};
		bindTaskOwnerView(view, host);
		return {
			host: view as unknown as AgentTaskHost,
			retire: () => {
				host.supervisor.endObservations(owner);
				// What the view set in the binding and nothing has set since is put back, latest first.
				for (const [key, value, replaced] of rebound.splice(0).reverse())
					if (host.binding[key] === value)
						host.updateBinding({ [key]: replaced } as Omit<AgentTaskHostBinding, "scope">);
			},
		};
	}

	/** Marks `taskId` as stopped by a reload of the owning session, so its notice says so if it ends cancelled. */
	noteReloadStop(taskId: C.TaskId): void {
		const task = this.resolveTask(taskId);
		if (task.ok) this.supervisor.noteReloadStop(task.value);
	}

	/** Clear a disconnected launching session's heartbeat backpressure state. */
	clearSessionHeartbeatState(sessionId: string): void {
		this.heartbeats.clearSessionState(sessionId);
	}

	/** The error a failed close reports: a {@link TaskCleanupError} naming every unconfirmed resource when cleanup failed. */
	closeError(phase: TaskCleanupPhase, failure: C.CloseError): Error {
		if (failure.code !== "CleanupFailed") return new Error(`${failure.code}: ${failure.message}`);
		return new TaskCleanupError(phase, this.supervisor.failedTaskCleanups(this.owner), { cause: failure });
	}

	private tasksPaused = false;
	/** Reversible execution hold; message admission and owner identity remain open. */
	pauseTasks(): Promise<void> {
		this.tasksPaused = true;
		return cancelPausedOwnerTasks(this);
	}
	resumeTasks(): void {
		this.tasksPaused = false;
	}
	private authorizeTaskLaunch(): void {
		if (this.tasksPaused) throw new Error("Tasks are paused");
		this.launched = true;
		this.watchHeartbeats();
	}
}
