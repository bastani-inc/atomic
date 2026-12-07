import type { ClearedQueue, PromptDisposition } from "../../../core/agent-session-types.js";
import { latestSubagentAttempt } from "../../../core/tasks/completion.js";
import type { TaskId, TaskRecord } from "../../../core/tasks/contracts.js";
import { isTaskMessageError, TaskMessageError } from "../../../core/tasks/message-error.js";
import type { QueuedTaskMessages, TaskMessageLane } from "../../../core/tasks/supervisor.js";
import type { TaskViewResult, TaskViewSource } from "../../../core/tasks/task-view-source.js";
import type { IsolatedInteractiveRuntime } from "../../interactive-engine/isolated-runtime.js";
import { type JsonValue, parseAgentViewStatus } from "../../interactive-engine/protocol.ts";
import type {
	SteeringLane,
	SteeringQueueLists,
	SteeringSubmitLane,
	SteeringTarget,
} from "../steering-queue-controller.ts";
import type { AgentSteeringPort, AgentViewStatus, PausedTaskMessages } from "./contracts.ts";

/** The isolated runtime as the agent-view proxies use it. */
export type AgentViewRuntime = Pick<
	IsolatedInteractiveRuntime,
	"requestAgentView" | "onEngineMessage" | "onGenerationEnded" | "getGeneration"
>;

/** A subagent in this process (or in the engine, for the engine's own port). */
export interface LocalAgentContext {
	readonly source: TaskViewSource;
	/** The latest attempt now. */
	liveTaskId(): TaskId;
	status(): AgentViewStatus;
	onStatus(listener: () => void): () => void;
}

/** A subagent in the isolated engine, reached through view `viewId`. */
export interface RemoteAgentContext {
	readonly runtime: AgentViewRuntime;
	readonly viewId: string;
	status(): AgentViewStatus;
	onStatus(listener: () => void): () => void;
	/** Take `status`, which the engine sent with an answer, as the view's status, as a status event of its own is taken. */
	adoptStatus?(status: AgentViewStatus): void;
}

function taskRecord(source: TaskViewSource, id: TaskId): TaskRecord | undefined {
	return source.tasks.find((candidate) => candidate.ref.taskId === id);
}

function laneOf(lane: SteeringSubmitLane): TaskMessageLane {
	return lane === "followUp" ? "followUp" : "steer";
}

/**
 * Give `text` to the subagent `taskId` is the latest attempt of, as typed into its chat: queued in `lane` while it
 * works, its next message once it is paused or finished. Resolves once its session took the message.
 *
 * The subagent can change while the message is on its way: a wake or another resume starts it again, so the resume
 * this asked for is refused, or the attempt it went to ends before taking it. Nothing reached it then, so it goes once
 * more to the subagent as it is now, as if typed a moment later: a running attempt takes it, and a finished one is
 * resumed with it. A delivery that may have happened is never sent twice.
 */
export async function sendAgentMessage(
	source: TaskViewSource,
	latest: () => TaskRecord | undefined,
	fallbackId: TaskId,
	text: string,
	lane: TaskMessageLane,
): Promise<void> {
	const send = source.sendTaskMessage;
	const sentTo = latest();
	const taskId = sentTo?.ref.taskId ?? fallbackId;
	if (send === undefined) throw new TaskMessageError("messages-unsupported", { taskId });
	try {
		await send.call(source, taskId, text, lane);
	} catch (error) {
		const now = latest();
		const changed =
			now !== undefined &&
			(now.ref.taskId !== taskId || (now.execution.kind === "settled") !== (sentTo?.execution.kind === "settled"));
		if (
			!changed ||
			!isTaskMessageError(error) ||
			error.code === "delivery-unconfirmed" ||
			source.taskReadOnlyReason?.(now.ref.taskId) !== undefined
		)
			throw error;
		await send.call(source, now.ref.taskId, text, lane);
	}
}

/** Release a paused subagent's hold, so the message sent next starts its turn. */
export async function resumeAgent(source: TaskViewSource, taskId: TaskId): Promise<void> {
	const resume = source.resumeTask;
	if (resume === undefined) return;
	const resumed = await resume.call(source, taskId);
	if (!resumed.ok) throw new Error(resumed.error.message);
}

/** Every message waiting in the subagent's queue, taken back in its own answer. */
export async function takeAgentQueue(source: TaskViewSource, taskId: TaskId): Promise<QueuedTaskMessages> {
	const clear = source.clearTaskQueue;
	if (clear === undefined) return { steering: [], followUp: [] };
	const taken = await clear.call(source, taskId);
	if (!taken.ok) throw new Error(taken.error.message);
	return taken.value;
}

/**
 * Esc: pause the subagent and answer what came back from its queue, steering first. A source that cannot pause ends
 * its turn as an interrupt does, and nothing comes back.
 */
export async function pauseAgent(source: TaskViewSource, taskId: TaskId): Promise<TaskViewResult<PausedTaskMessages>> {
	const pause = source.pauseTask;
	if (pause !== undefined) return pause.call(source, taskId);
	const interrupt = source.interruptTask;
	if (interrupt === undefined)
		return { ok: false, error: { message: "This task's turn cannot be interrupted from here." } };
	const interrupted = await interrupt.call(source, taskId);
	return interrupted.ok ? { ok: true, value: { steering: [], followUp: [] } } : interrupted;
}

function cleared(taken: QueuedTaskMessages): ClearedQueue {
	return { steering: [...taken.steering], followUp: [...taken.followUp] };
}

/**
 * The steering half of a port on a subagent of `ctx.source`: the target the shared steering controller sends
 * through, as the main chat's goes to its own session, and Esc's pause.
 */
export function createLocalAgentSteering(ctx: LocalAgentContext): AgentSteeringPort {
	const latest = () =>
		latestSubagentAttempt(ctx.source.tasks, ctx.liveTaskId()) ?? taskRecord(ctx.source, ctx.liveTaskId());
	const send = (text: string, lane: TaskMessageLane) =>
		sendAgentMessage(ctx.source, latest, ctx.liveTaskId(), text, lane);
	const steering: SteeringTarget = {
		get busy() {
			return ctx.status().busy;
		},
		get paused() {
			return ctx.status().paused;
		},
		queued: () => ctx.status().queued,
		prompt: (text, options) => send(text, options?.streamingBehavior ?? "steer"),
		resume: async (text, lane) => {
			await resumeAgent(ctx.source, ctx.liveTaskId());
			await send(text, laneOf(lane));
		},
		clearQueue: async () => cleared(await takeAgentQueue(ctx.source, ctx.liveTaskId())),
		subscribeQueue: (listener) => ctx.onStatus(() => listener(ctx.status().queued)),
	};
	return { steering, pause: () => pauseAgent(ctx.source, ctx.liveTaskId()) };
}

/**
 * The queue a subagent in the isolated engine lists, with what an Esc on its way took out of it first: those messages
 * reach the prompt only with Esc's answer, so until then the host keeps them as queued, and gives them back if it loses
 * the engine before that answer.
 */
function withTakingBack(status: AgentViewStatus): SteeringQueueLists {
	const taking = status.takingBack;
	if (taking === undefined) return status.queued;
	return {
		steering: [...taking.steering, ...status.queued.steering],
		followUp: [...taking.followUp, ...status.queued.followUp],
	};
}

/**
 * The same steering for a subagent in the isolated engine: each call is the engine's `agent_view_*` command for view
 * `viewId`, which runs {@link createLocalAgentSteering} on its port there; the queue it lists arrives with the view's
 * status events.
 */
export function createRemoteAgentSteering(ctx: RemoteAgentContext): AgentSteeringPort {
	const { runtime, viewId } = ctx;
	/**
	 * Alt+Up's and Esc's answers carry the view's status as the engine read it as it answered, after it took the queue
	 * back, in the same line as the answer: the host takes it as the view's status there, so the queue it lists no longer
	 * holds what the answer gives back, and still holds what was queued since. An engine that sends none leaves the status
	 * as it was.
	 */
	const adoptStatusOf = (answer: object | undefined) => {
		const sent = (answer as { readonly status?: JsonValue } | undefined)?.status;
		const status = sent === undefined ? undefined : parseAgentViewStatus(sent);
		if (status !== undefined) ctx.adoptStatus?.(status);
	};
	const steering: SteeringTarget = {
		get busy() {
			return ctx.status().busy;
		},
		get paused() {
			return ctx.status().paused;
		},
		// The engine can crash with what the subagent queued, also between its answer to a message and the view status that
		// lists the message. Each status after the answer accounts for it: queued, taken (with its receipt), or done.
		canBeLost: true,
		listsAfterEachAnswer: true,
		queued: () => withTakingBack(ctx.status()),
		prompt: async (text, options) => {
			const lane: SteeringLane | undefined = options?.streamingBehavior;
			let settled = false;
			// The answer settles the queued copy where it arrives among the engine's messages: a view status sent after it,
			// which takes over from the copy, is read after it, also when both arrive in one read.
			const settle = (answer: { readonly disposition?: PromptDisposition } | undefined) => {
				if (settled) return;
				settled = true;
				options?.preflightResult?.(true, answer?.disposition ?? "queued");
			};
			const answer = await runtime.requestAgentView<{ readonly disposition?: PromptDisposition } | undefined>(
				{
					type: "agent_view_prompt",
					viewId,
					message: text,
					...(lane === undefined ? {} : { streamingBehavior: lane }),
				},
				{ onAnswer: settle },
			);
			// A runtime that reports no answer in place: how the subagent took it, when its session said, settles it here.
			if (!settled && answer?.disposition !== undefined) settle(answer);
		},
		resume: async (text, lane) => {
			await runtime.requestAgentView({ type: "agent_view_resume", viewId, message: text, lane });
		},
		clearQueue: () =>
			runtime.requestAgentView<ClearedQueue>(
				{ type: "agent_view_clear_queue", viewId },
				{ onAnswer: adoptStatusOf },
			),
		// Only the engine's own reports list the queue: the view the host closes, or whose engine it lost, lists nothing.
		subscribeQueue: (listener) =>
			ctx.onStatus(() => {
				const status = ctx.status();
				if (!status.gone) listener(withTakingBack(status));
			}),
	};
	return {
		steering,
		pause: () =>
			runtime.requestAgentView<TaskViewResult<PausedTaskMessages>>(
				{ type: "agent_view_pause", viewId },
				{ onAnswer: adoptStatusOf },
			),
	};
}
