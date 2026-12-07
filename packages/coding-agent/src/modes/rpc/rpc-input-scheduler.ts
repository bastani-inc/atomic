import { parseEngineExplicitQuitCommand, parseInteractiveEngineCommand } from "../interactive-engine/protocol.ts";
import type { RpcExtensionUIResponse } from "./rpc-types.ts";

const INTERRUPT_COMMANDS: ReadonlySet<string> = new Set([
	"abort",
	"cancel_login_provider",
	"abort_compaction",
	"abort_branch_summary",
	"abort_retry",
	"abort_bash",
	"pause_queued_messages",
	"resume_queued_messages",
	"clear_queue",
]);
const CONCURRENT_COMMANDS: ReadonlySet<string> = new Set([
	"bash",
	"user_bash",
	"refresh_models",
	"list_usage_accounts",
	"get_usage",
	"set_compaction_model",
	"set_decision_model",
	"start_pending_recovery",
	"start_pending_recovery_restore",
	"stop_all_background",
	// The terminal UI's last save waits on these; no queued prompt may hold them.
	"leave_worktree_folder",
	"return_to_worktree_folder",
	// A subagent shown on the host's screen: each command is about that subagent alone, and one waiting on it (a
	// message it has not taken yet, a pause until its turn ends) must not hold the host's panel or /tasks.
	"agent_view_open",
	"agent_view_close",
	"agent_view_prompt",
	"agent_view_resume",
	"agent_view_clear_queue",
	"agent_view_pause",
	"agent_view_commands",
	"agent_view_last_message",
	"get_task_prompts",
	"set_viewed_agent",
	// A lost engine's replacement says which of the lost engine's queued messages a session's store holds. The host waits
	// for the answer only briefly before it reports them as possibly undelivered, and the replacement's first ordinary
	// commands (the host's resync after the restart) can take longer than that: the lookup only reads stored entries.
	"find_queued_messages",
]);

/**
 * Commands that give a subagent shown on the host's screen the next message the host's prompt sent it. They run one at a
 * time per view, in the order they arrive, so the subagent queues the messages in the order they were typed; other
 * views' commands and the rest of the concurrent lane don't wait for them.
 */
const VIEW_MESSAGE_COMMANDS: ReadonlySet<string> = new Set(["agent_view_prompt", "agent_view_resume"]);

/** The view `line` gives a message to, when it is one of {@link VIEW_MESSAGE_COMMANDS}. */
function viewMessageLane(line: string): string | undefined {
	try {
		const value = JSON.parse(line) as { type?: unknown; viewId?: unknown } | null;
		return value !== null &&
			typeof value === "object" &&
			typeof value.type === "string" &&
			VIEW_MESSAGE_COMMANDS.has(value.type) &&
			typeof value.viewId === "string"
			? value.viewId
			: undefined;
	} catch {
		return undefined;
	}
}

export function isRpcInterruptCommand(type: string): boolean {
	return INTERRUPT_COMMANDS.has(type);
}

export function isRpcExtensionUIResponse(value: unknown): value is RpcExtensionUIResponse {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		value.type === "extension_ui_response" &&
		"id" in value &&
		typeof value.id === "string"
	);
}

/**
 * Control frames must remain reachable while an ordinary RPC command is
 * pending. Interrupts cancel or adjust queued work for that command, while
 * host responses can unblock UI work awaited by it. Everything else stays on
 * the ordered command lane.
 */
export function isConcurrentRpcControlLine(line: string): boolean {
	if (parseInteractiveEngineCommand(line) || parseEngineExplicitQuitCommand(line)) return true;
	let value: object | null;
	try {
		const parsed = JSON.parse(line) as object | boolean | null | number | string;
		value = typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return false;
	}
	if (isRpcExtensionUIResponse(value)) return true;
	return (
		value !== null &&
		"type" in value &&
		typeof value.type === "string" &&
		(isRpcInterruptCommand(value.type) || CONCURRENT_COMMANDS.has(value.type))
	);
}

export interface RpcInputSchedulerOptions {
	onIdle?: () => void;
	onError?: (error: unknown) => void;
}

export interface RpcInputScheduler {
	(line: string): void;
	isIdle(): boolean;
	cancelQueued(): void;
}

/**
 * Runs ordinary RPC input one frame at a time while giving validated control
 * frames and independently correlated bash executions a concurrent lane. The
 * first ordinary frame starts synchronously, so a following interrupt cannot
 * overtake initialization of the operation it is intended to cancel.
 */
export function createRpcInputScheduler(
	handleLine: (line: string) => Promise<void>,
	options: RpcInputSchedulerOptions = {},
): RpcInputScheduler {
	const ordinaryQueue: string[] = [];
	let ordinaryActive = false;
	let concurrentActive = 0;
	/** Per view, when its last message command ends (see {@link VIEW_MESSAGE_COMMANDS}). */
	const viewLanes = new Map<string, Promise<void>>();
	let cancelled = false;

	const isIdle = (): boolean => ordinaryQueue.length === 0 && !ordinaryActive && concurrentActive === 0;

	const notifyIdleIfReady = (): void => {
		if (isIdle()) options.onIdle?.();
	};

	const invoke = (line: string): Promise<void> => {
		try {
			return handleLine(line);
		} catch (error) {
			return Promise.reject(error);
		}
	};

	const startNextOrdinary = (): void => {
		if (cancelled) {
			ordinaryQueue.length = 0;
			ordinaryActive = false;
			notifyIdleIfReady();
			return;
		}
		const line = ordinaryQueue.shift();
		if (line === undefined) {
			ordinaryActive = false;
			notifyIdleIfReady();
			return;
		}
		ordinaryActive = true;
		void invoke(line)
			.catch((error: unknown) => {
				options.onError?.(error);
			})
			.finally(startNextOrdinary);
	};

	return Object.assign(
		(line: string): void => {
			if (cancelled) return;
			if (isConcurrentRpcControlLine(line)) {
				concurrentActive += 1;
				const viewId = viewMessageLane(line);
				const before = viewId === undefined ? undefined : viewLanes.get(viewId);
				// The first message to a view starts at once, as every concurrent frame does; a later one after it, unless the
				// queued input was cancelled meanwhile, as queued ordinary frames are.
				const run =
					before === undefined
						? invoke(line)
						: before.then(() => (cancelled ? undefined : invoke(line)));
				const settled = run.catch((error: unknown) => {
					options.onError?.(error);
				});
				if (viewId !== undefined) {
					viewLanes.set(viewId, settled);
					void settled.then(() => {
						if (viewLanes.get(viewId) === settled) viewLanes.delete(viewId);
					});
				}
				void settled.finally(() => {
					concurrentActive -= 1;
					notifyIdleIfReady();
				});
				return;
			}
			ordinaryQueue.push(line);
			if (!ordinaryActive) startNextOrdinary();
		},
		{
			isIdle,
			cancelQueued: () => {
				cancelled = true;
				ordinaryQueue.length = 0;
			},
		},
	);
}
