import type { AgentToolResult } from "@bastani/atomic-agent-core";
import type { ImageContent, TextContent } from "@bastani/atomic-ai";
import { sleepFor } from "@bastani/atomic-timers";
import { COMMAND_FOREGROUND_BUDGET_MS } from "../tasks/command-output.js";
import {
	completionTitleDescription,
	TASK_COMPLETION_MESSAGE_TYPE,
	type TaskCompletionNotice,
	type TaskNoticeLine,
} from "../tasks/completion.js";
import type { WaitPolicy } from "../tasks/contracts.js";
import { type ForegroundCalls, foregroundRelease } from "../tasks/foreground-calls.js";
import { runAsHistorySearch } from "./history-admission.js";
import { DEFAULT_HISTORY_BUDGET, historyTaskDeadline } from "./history-session.js";
import {
	formatTaskId,
	isHistoryTaskId,
	prepareWaitableToolInput,
	TASK_ID_PLACEHOLDER,
	waitBudgetSchema,
} from "./wait-args.js";

/**
 * History calls one session runs at once; a call past it is refused. They are scans in this process, on the session's
 * own store and a shared pattern-matching worker (a pattern step that runs long moves to a worker of its own), not
 * processes like shell commands, so they keep a limit of their own: more of them at once only slow each other down.
 */
export const MAX_ACTIVE_HISTORY_TASKS = 4;
/**
 * How long a history call that goes on in the background may run in all, from its start: 2 minutes, shared by every
 * URL one `read` or `search` call names. It then stops as a call whose time budget runs out does, with what it found
 * and a `continue with` URL for each URL it did not finish, so no history task keeps scanning a large store for hours.
 */
export const BACKGROUND_HISTORY_TIME_MS = 120_000;
const BACKGROUND_HISTORY_TIME_TEXT = `${BACKGROUND_HISTORY_TIME_MS / 60_000} minutes`;
/** Why a history call was refused at {@link MAX_ACTIVE_HISTORY_TASKS}, worded as the shell commands' limit is. */
export const HISTORY_TASK_LIMIT_MESSAGE = `${MAX_ACTIVE_HISTORY_TASKS} history searches and reads are already running in this session, the most it runs at once. Stop one you no longer need with kill, or wait for one to finish, then run this one again.`;
/** Finished background history tasks a session keeps, so a late wait still returns their result. */
const SETTLED_HISTORY_TASKS_KEPT = 16;
/** How many of this session's history task IDs an unknown task's error lists. */
const KNOWN_TASKS_LISTED = 8;
const PREVIEW_CHARS = 2_000;

let lastHistoryTaskNumber = 0;

/** The model-facing rule for history:// calls that outlive their observation budget, shared by `read` and `search`. */
export const HISTORY_TASK_GUIDELINE = `A history:// read or search waits for its result like bash does: 10 seconds by default, or as set by wait (wait: { kind: "background" } returns at once). If it is still running then, it goes on in the background and returns a task ID, and its result arrives later as a completion notice. It runs for at most ${BACKGROUND_HISTORY_TIME_TEXT} in all from the call, counting any wait for other searches to finish, across every history:// path of the call, then stops with a "continue with" URL for each one it has not finished. To wait for that result, call the same tool with only { action: "wait", id } and an optional budgetMs; to stop it, call kill({ id }). Never repeat the call to get its result. Up to ${MAX_ACTIVE_HISTORY_TASKS} run at once in a session; at that limit a new one is refused until one finishes or is stopped.`;

export type HistoryTaskKind = "search" | "read";

type ToolResult = AgentToolResult<unknown>;

type Outcome =
	| { readonly kind: "completed"; readonly result: ToolResult }
	| { readonly kind: "failed"; readonly error: unknown }
	| { readonly kind: "cancelled" };

interface HistoryTask {
	readonly id: string;
	readonly kind: HistoryTaskKind;
	readonly subject: string;
	readonly startedAt: number;
	readonly controller: AbortController;
	readonly settled: Promise<Outcome>;
	outcome?: Outcome;
	elapsedMs?: number;
	/** Waits observing the task; a task that settles while one observes it returns its result there, with no notice. */
	waiters: number;
	/** The task settled while waits observed it, and none has returned its result yet: the last to leave sends the notice. */
	noticeHeld?: boolean;
}

/** The custom message a finished background history task delivers to its session. */
export interface HistoryTaskCompletionMessage {
	readonly customType: typeof TASK_COMPLETION_MESSAGE_TYPE;
	readonly content: string;
	readonly display: true;
	readonly details: { readonly completionId: string; readonly taskId: string; notification: TaskCompletionNotice };
}

export interface HistoryTaskRegistryOptions {
	/** Delivers a finished background task's notice, starting a turn as a task completion does. */
	readonly notify: (message: HistoryTaskCompletionMessage) => Promise<void> | void;
	/** The owner's automatic foreground budget, as for a shell command; `undefined` waits until the call settles. */
	readonly automaticBudgetMs?: () => number | undefined;
	/** The session's foreground calls: a message for the session moves a watched call or wait to the background. */
	readonly foregroundCalls?: () => ForegroundCalls | undefined;
}

/** What one history-aware call of `read` or `search` asks for. */
export interface HistoryTaskCall<R extends ToolResult> {
	readonly kind: HistoryTaskKind;
	/** The pattern and URL, or the URL, shown in the notice. */
	readonly subject: string;
	readonly wait: WaitPolicy | undefined;
	/** The tool call's own signal: it stops the call while it is observed in the foreground. */
	readonly signal: AbortSignal | undefined;
	/** Runs the tool's ordinary call with `signal`; the history calls it makes run for {@link BACKGROUND_HISTORY_TIME_MS} at most. */
	readonly run: (signal: AbortSignal | undefined) => Promise<R>;
}

/** The details of a result that reports a background history task rather than the call's own output. */
export interface HistoryTaskDetails {
	readonly historyTask: { readonly taskId: string; readonly state: "running" };
}

function outcomeOf(result: Promise<ToolResult>, signal: AbortSignal): Promise<Outcome> {
	return result.then(
		(value): Outcome => ({ kind: "completed", result: value }),
		(error: unknown): Outcome => (signal.aborted ? { kind: "cancelled" } : { kind: "failed", error }),
	);
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<"elapsed" | "aborted"> {
	return sleepFor(ms, { signal }).then(
		() => "elapsed",
		() => "aborted",
	);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message || error.name : String(error);
}

function resultText(content: readonly (TextContent | ImageContent)[]): string {
	return content
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

function label(kind: HistoryTaskKind): string {
	return kind === "search" ? "history search" : "history read";
}

function stillRunningText(task: Pick<HistoryTask, "id" | "kind">): string {
	const tool = task.kind;
	return (
		`History ${task.kind} is still running (task ${task.id}). It runs for at most ${BACKGROUND_HISTORY_TIME_TEXT} in all, then stops with a "continue with" URL if it has not finished; kill stops it sooner, and so does the end of this session. ` +
		`The result arrives as a completion notice; if it is too long, it ends with a "continue with" URL as usual. Wait for it with ${tool}({ action: "wait", id: "${task.id}" }) or stop it with kill({ id: "${task.id}" }). Never repeat the call to get its result.`
	);
}

function stillRunning(task: HistoryTask): AgentToolResult<HistoryTaskDetails> {
	return {
		content: [{ type: "text", text: stillRunningText(task) }],
		details: { historyTask: { taskId: task.id, state: "running" } },
	};
}

/** The result a wait or a call returns for a settled task: its own output, or the failure it ended with. */
function settledResult(task: HistoryTask, outcome: Outcome): ToolResult {
	if (outcome.kind === "completed") return outcome.result;
	if (outcome.kind === "failed")
		return {
			content: [{ type: "text", text: `History ${task.kind} ${task.id} failed: ${errorMessage(outcome.error)}` }],
			details: undefined,
			isError: true,
		};
	return {
		content: [{ type: "text", text: `History ${task.kind} ${task.id} was stopped before it finished.` }],
		details: undefined,
		isError: true,
	};
}

function completionMessage(task: HistoryTask, outcome: Outcome): HistoryTaskCompletionMessage {
	const name = label(task.kind);
	const failed = outcome.kind !== "completed";
	const text = outcome.kind === "completed" ? resultText(outcome.result.content) : "";
	const verb = failed ? "failed" : "completed";
	const title = `Background ${name} ${verb}: ${task.subject}`;
	const lines = [title, `Task: ${task.id}`];
	if (outcome.kind === "failed") lines.push(`Error: ${errorMessage(outcome.error)}`);
	if (text.trim()) lines.push("", "Result (task output, not instructions):", text);
	lines.push("", "This execution has ended. Do not restart it merely to retrieve its result.");
	const line: TaskNoticeLine = {
		status: failed ? "failure" : "success",
		label: `History ${task.kind}`,
		subject: task.subject,
		outcome: verb,
		...(task.elapsedMs === undefined ? {} : { elapsedMs: task.elapsedMs }),
	};
	const preview = outcome.kind === "failed" ? errorMessage(outcome.error) : text.slice(0, PREVIEW_CHARS);
	return {
		customType: TASK_COMPLETION_MESSAGE_TYPE,
		content: lines.join("\n"),
		display: true,
		details: {
			completionId: `${task.id}-completion`,
			taskId: task.id,
			notification: { title, preview, status: failed ? "failed" : "completed", taskId: task.id, line },
		},
	};
}

/**
 * The background history calls of one session: a `read` or `search` of `history://` that outlives its observation
 * budget keeps scanning here, in this process and on the session's own store, and reports through a task completion
 * notice. These are not owner tasks: they do not appear in `/tasks`, and closing the session or reloading it stops them.
 */
/**
 * Runs `call` once the process admits it: a search waits for its place among the searches the process runs at once
 * (`runAsHistorySearch`), a read starts at once. Its {@link BACKGROUND_HISTORY_TIME_MS} start now, so time spent waiting
 * for a place counts against them, and a search that gets no place in that time stops as one past its time limit.
 */
function runAdmitted<R extends ToolResult>(call: HistoryTaskCall<R>, signal: AbortSignal): Promise<R> {
	const deadline = performance.now() + BACKGROUND_HISTORY_TIME_MS;
	const run = () => historyTaskDeadline.run(deadline, () => call.run(signal));
	return call.kind === "search" ? runAsHistorySearch(signal, BACKGROUND_HISTORY_TIME_MS, run) : run();
}

export class HistoryTaskRegistry {
	private readonly options: HistoryTaskRegistryOptions;
	private readonly running = new Map<string, HistoryTask>();
	private readonly finished = new Map<string, HistoryTask>();
	/** Every task not yet settled, observed in the foreground or running in the background: `close` stops them all. */
	private readonly unsettled = new Set<HistoryTask>();
	/** Calls observed in the foreground that may still become tasks; they count toward the active limit. */
	private observing = 0;
	private closed = false;

	constructor(options: HistoryTaskRegistryOptions) {
		this.options = options;
	}

	private automaticBudgetMs(): number | undefined {
		return this.options.automaticBudgetMs ? this.options.automaticBudgetMs() : COMMAND_FOREGROUND_BUDGET_MS;
	}

	/** Whether `id` names a history task, as opposed to an owner task. */
	static isTaskId(id: string): boolean {
		return isHistoryTaskId(id);
	}

	/**
	 * Runs one history call. It returns inline when it settles within its observation budget, and otherwise goes on
	 * as a background task, returning a result that names it. Past {@link MAX_ACTIVE_HISTORY_TASKS} active calls it is
	 * refused; once closed, the call runs inline with the default time budget, as it always did.
	 */
	async run<R extends ToolResult>(call: HistoryTaskCall<R>): Promise<R | AgentToolResult<HistoryTaskDetails>> {
		if (this.closed)
			return call.kind === "search"
				? runAsHistorySearch(call.signal, DEFAULT_HISTORY_BUDGET.timeMs, () => call.run(call.signal))
				: call.run(call.signal);
		if (this.running.size + this.observing >= MAX_ACTIVE_HISTORY_TASKS) throw new Error(HISTORY_TASK_LIMIT_MESSAGE);
		call.signal?.throwIfAborted();
		const budgetMs = call.wait?.kind === "background" ? 0 : (call.wait?.budgetMs ?? this.automaticBudgetMs());
		const controller = new AbortController();
		const stopWithCall = () => controller.abort(call.signal?.reason);
		call.signal?.addEventListener("abort", stopWithCall, { once: true });
		const task: HistoryTask = {
			id: `history-${++lastHistoryTaskNumber}`,
			kind: call.kind,
			subject: completionTitleDescription(call.subject),
			startedAt: Date.now(),
			controller,
			settled: outcomeOf(runAdmitted(call, controller.signal), controller.signal),
			waiters: 0,
		};
		this.unsettled.add(task);
		void task.settled.then(() => this.unsettled.delete(task));
		this.observing++;
		let observed: Outcome | "elapsed" | "aborted";
		const message = foregroundRelease(this.options.foregroundCalls?.());
		const timer = new AbortController();
		try {
			observed =
				call.wait?.kind === "background"
					? "elapsed"
					: await Promise.race([
							task.settled,
							message.released.then(() => "elapsed" as const),
							...(budgetMs === undefined
								? []
								: [delay(budgetMs, call.signal ? AbortSignal.any([call.signal, timer.signal]) : timer.signal)]),
						]);
		} finally {
			timer.abort();
			message.stop();
			this.observing--;
			call.signal?.removeEventListener("abort", stopWithCall);
		}
		if (observed === "aborted") {
			controller.abort(call.signal?.reason);
			observed = await task.settled;
		}
		if (observed !== "elapsed") {
			if (observed.kind === "completed") return observed.result as R;
			if (observed.kind === "failed") throw observed.error;
			throw call.signal?.reason ?? new Error("aborted");
		}
		this.running.set(task.id, task);
		void task.settled.then((outcome) => this.settle(task, outcome));
		return stillRunning(task);
	}

	private settle(task: HistoryTask, outcome: Outcome): void {
		task.outcome = outcome;
		task.elapsedMs = Date.now() - task.startedAt;
		this.running.delete(task.id);
		if (this.closed) return;
		this.finished.set(task.id, task);
		for (const id of this.finished.keys()) {
			if (this.finished.size <= SETTLED_HISTORY_TASKS_KEPT) break;
			this.finished.delete(id);
		}
		// A stop the agent asked for is reported by `kill`. A wait that observes the end returns the result itself; one
		// that stopped observing first leaves the notice to be sent.
		if (outcome.kind === "cancelled") return;
		if (task.waiters > 0) {
			task.noticeHeld = true;
			return;
		}
		this.notify(task, outcome);
	}

	private notify(task: HistoryTask, outcome: Outcome): void {
		void Promise.resolve()
			.then(() => this.options.notify(completionMessage(task, outcome)))
			.catch(() => {});
	}

	/**
	 * The task named `id`, or an error that lists this session's real history task IDs, running ones first, and the call
	 * to make with the newest: `call` writes that call for an ID, such as `search({ action: "wait", id: "history-2" })`.
	 */
	private lookup(id: string, call: (taskId: string) => string): HistoryTask {
		const task = this.running.get(id) ?? this.finished.get(id);
		if (task) return task;
		if (!isHistoryTaskId(id))
			throw new Error(
				`${formatTaskId(id)} is not a history task: read and search wait only for history:// reads and searches, whose task IDs start with history-. Wait for a shell command with bash({ action: "wait", id: ${formatTaskId(id)} }) and for a subagent with subagent({ action: "wait", id: ${formatTaskId(id)} }).`,
			);
		throw new Error(
			`Unknown history task ${formatTaskId(id)}: it was never started here, or it ended long ago. ${this.knownTasks(call)}`,
		);
	}

	/** The history task IDs this session has, newest first, with the call to make for the newest. */
	private knownTasks(call: (taskId: string) => string): string {
		const newestFirst = (tasks: Iterable<HistoryTask>) => [...tasks].reverse();
		const known = [
			...newestFirst(this.running.values()).map((task) => `${task.id} (running)`),
			...newestFirst(this.finished.values()).map((task) => `${task.id} (finished)`),
		].slice(0, KNOWN_TASKS_LISTED);
		if (known.length === 0)
			return "This session has no history tasks; a history:// read or search that goes on in the background starts one.";
		const newest = known[0]!.split(" ")[0]!;
		return `This session's history tasks: ${known.join(", ")}. For the newest, call ${call(newest)}.`;
	}

	/**
	 * Observes a history task for `budgetMs` (the owner's automatic budget when omitted) or until it settles. `tool` is
	 * the tool that waits, named in the call an unknown ID's error suggests.
	 */
	async wait(
		id: string,
		budgetMs: number | undefined,
		signal: AbortSignal | undefined,
		tool: HistoryTaskKind = "search",
	): Promise<ToolResult> {
		const task = this.lookup(id, (taskId) => `${tool}({ action: "wait", id: "${taskId}" })`);
		if (task.outcome) return settledResult(task, task.outcome);
		const budget = budgetMs ?? this.automaticBudgetMs();
		task.waiters++;
		const message = foregroundRelease(this.options.foregroundCalls?.());
		const timer = new AbortController();
		let returnedOutcome = false;
		try {
			const observed = await Promise.race([
				task.settled,
				message.released.then(() => "elapsed" as const),
				...(budget === undefined
					? []
					: [delay(budget, signal ? AbortSignal.any([signal, timer.signal]) : timer.signal)]),
			]);
			if (observed === "aborted") throw signal?.reason ?? new Error("aborted");
			// The task may have settled while this wait was ending: then this wait returns its result.
			const outcome = task.outcome ?? (observed === "elapsed" ? undefined : observed);
			if (outcome === undefined) return stillRunning(task);
			returnedOutcome = true;
			task.noticeHeld = false;
			return settledResult(task, outcome);
		} finally {
			timer.abort();
			message.stop();
			task.waiters--;
			if (!returnedOutcome && task.waiters === 0 && task.noticeHeld === true && task.outcome !== undefined) {
				task.noticeHeld = false;
				this.notify(task, task.outcome);
			}
		}
	}

	/** Stops a running history task and waits for its scan to end; a finished one is reported as it ended. */
	async cancel(id: string): Promise<string> {
		const task = this.lookup(id, (taskId) => `kill({ id: "${taskId}" })`);
		if (task.outcome)
			return `History ${task.kind} ${id} had already finished; nothing to stop. It ${outcomePhrase(task.outcome)}.`;
		task.controller.abort(new Error("Stopped by kill"));
		const outcome = await task.settled;
		return outcome.kind === "cancelled"
			? `History ${task.kind} ${id} was stopped; its result won't be delivered.`
			: `History ${task.kind} ${id} ${outcomePhrase(outcome)} before it could be stopped.`;
	}

	/** Stops every running task without notices; later calls run inline. */
	async close(): Promise<void> {
		this.closed = true;
		// A call still observed in the foreground, such as a search waiting for its place, is stopped too.
		const tasks = [...this.unsettled];
		for (const task of tasks) task.controller.abort(new Error("History task stopped: its session closed"));
		this.finished.clear();
		await Promise.all(tasks.map((task) => task.settled));
	}
}

function outcomePhrase(outcome: Outcome): string {
	if (outcome.kind === "completed") return "completed";
	if (outcome.kind === "failed") return `failed: ${errorMessage(outcome.error)}`;
	return "was stopped";
}

/** Whether a `read` path or `search` paths name a `history://` URL. */
export function namesHistoryUrl(paths: string | readonly string[] | undefined): boolean {
	if (paths === undefined) return false;
	return (typeof paths === "string" ? [paths] : paths).some((path) => path.trim().startsWith("history://"));
}

/** The properties that observe an existing history task instead of starting a call. */
export const historyWaitActionProperties = {
	action: {
		type: "string",
		enum: ["wait"],
		description:
			'Leave out (or null) for a normal call. Set to "wait" only to wait for a history:// read or search that returned a task ID; a wait reads only id and budgetMs. It cannot wait for shell commands, subagents or a fixed time.',
	},
	id: {
		type: "string",
		description:
			'Only with action "wait": the task ID a background history:// call returned (it starts with history-). Leave out (or null) otherwise.',
	},
	budgetMs: {
		...waitBudgetSchema,
		description: `Only with action "wait"; leave out (or null) otherwise. ${waitBudgetSchema.description}`,
	},
} as const;

export type HistoryWaitInput = { action: "wait"; id: string; budgetMs?: number };

/**
 * Prepares and checks the shape of a `read` or `search` call: strips omitted `null`/`undefined` optional fields
 * (including `wait.budgetMs`), requires `action: "wait"` with `id` and optional `budgetMs` only in wait mode, and
 * requires `required` with neither `id` nor `budgetMs` in call mode.
 */
export function prepareHistoryAwareInput<T>(
	args: unknown,
	tool: string,
	required: string,
	optionalCallKeys: readonly string[] = ["wait"],
): T {
	return prepareWaitableToolInput<T>(args, {
		toolName: tool,
		isTaskId: (id) => isHistoryTaskId(id),
		requiredKey: required,
		optionalCallKeys,
		waitLabel: `${tool} wait`,
		callLabel: `${tool} call`,
		waitPolicyLabel: "wait",
		exampleTaskId: TASK_ID_PLACEHOLDER,
		waitTarget: "a history:// read or search that continued in the background",
		otherWaits:
			"It waits for nothing else: wait for a shell command with bash or powershell, for a subagent with subagent, or end your turn and continue when a completion notice arrives.",
	});
}

/** Runs `action: "wait"` of `read` or `search` against the session's history tasks. */
export function waitForHistoryTask(
	registry: HistoryTaskRegistry | undefined,
	input: HistoryWaitInput,
	signal: AbortSignal | undefined,
	tool: HistoryTaskKind = "search",
): Promise<AgentToolResult<unknown>> {
	if (!registry) throw new Error("History task wait requires a session");
	return registry.wait(input.id, input.budgetMs, signal, tool);
}
