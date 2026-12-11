import { type AgentTaskHost, type ExtensionAPI, initTheme, NoticeLine, type TaskId } from "@bastani/atomic";
import type { Component } from "@bastani/atomic-tui";
import type { IntercomEventBus } from "../../shared/types.js";
import { admittedSubagentChild } from "./released-child-resume.js";

/** Subagents → the owner's extension: children of an owner session run again under new task IDs. */
export const SUBAGENT_ATTEMPT_EVENT = "subagent:attempt";

/** The custom message the owner reads its children's new attempts in: written without a turn of its own. */
export const SUBAGENT_ATTEMPT_NOTICE_TYPE = "subagent-attempt";

/** How long the notices of one owner session gather before they go out as one message. */
export const SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS = 250;

/** Why a child runs again: a result it waited for, an Intercom message, a resume, or the session's restore. */
export type SubagentAttemptReason = "tool-result" | "intercom-message" | "resume" | "session-restore";

/** One child that runs again: its stable id, the task it runs as now, and the task that one replaces. */
export interface SubagentAttempt {
	readonly childId: string;
	readonly agent: string;
	readonly taskId: string;
	readonly previousTaskId?: string;
	/**
	 * This process ran `previousTaskId` as this child, so a wait on it reports that earlier attempt. Left out when that is
	 * not known: task numbers start again in every Atomic process, so an earlier process's number can name another task.
	 */
	readonly previousTaskWaitable?: true;
	readonly intercomTarget?: string;
	readonly reason: SubagentAttemptReason;
}

/**
 * Whether this Atomic process's task host still keeps `taskId` as an attempt of `childId`: only then does a wait on it
 * report that attempt. A task of an earlier process can carry the same number as an unrelated task of this one.
 */
export function attemptKeptHere(
	host: Pick<AgentTaskHost, "resolveTask"> | undefined,
	ownerSessionId: string,
	childId: string,
	taskId: string,
): boolean {
	const lease = host?.resolveTask(taskId as TaskId);
	return lease?.ok === true && admittedSubagentChild(lease.value, ownerSessionId)?.childId === childId;
}

/** The payload of {@link SUBAGENT_ATTEMPT_EVENT}: every attempt one owner session gathered in one window. */
export interface SubagentAttemptEvent {
	readonly ownerSessionId: string;
	readonly attempts: readonly SubagentAttempt[];
}

interface Gathering {
	readonly attempts: Map<string, SubagentAttempt>;
	readonly events: Pick<IntercomEventBus, "emit">;
}

// Kept by the process, not by an extension generation: a reload inside the window still sends what it gathered.
const GATHERING = Symbol.for("@bastani/subagents/attempt-notices@1");
const processState = globalThis as { [GATHERING]?: Map<string, Gathering> };
const gathering = processState[GATHERING] ?? new Map<string, Gathering>();
processState[GATHERING] = gathering;

/**
 * Tell the owner session that a child runs again as `attempt.taskId`. Attempts of one owner gathered within
 * {@link SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS} go out as one event, once each, through the bus the latest of them came by.
 */
export function queueSubagentAttemptNotice(
	events: Pick<IntercomEventBus, "emit">,
	ownerSessionId: string,
	attempt: SubagentAttempt,
): void {
	const open = gathering.get(ownerSessionId);
	const next: Gathering = { attempts: open?.attempts ?? new Map(), events };
	next.attempts.set(`${attempt.childId}\u0000${attempt.taskId}`, attempt);
	gathering.set(ownerSessionId, next);
	if (open !== undefined) return;
	const timer = setTimeout(() => {
		const gathered = gathering.get(ownerSessionId);
		gathering.delete(ownerSessionId);
		if (gathered === undefined) return;
		try {
			gathered.events.emit(SUBAGENT_ATTEMPT_EVENT, {
				ownerSessionId,
				attempts: [...gathered.attempts.values()],
			} satisfies SubagentAttemptEvent);
		} catch {
			// The owner's session closed meanwhile: there is no one left to tell, and `status` shows the task.
		}
	}, SUBAGENT_ATTEMPT_NOTICE_WINDOW_MS);
	timer.unref?.();
}

/** Why each child runs again, as the model reads it. */
const REASON_TEXT: Readonly<Record<SubagentAttemptReason, string>> = {
	"tool-result": "a result it was waiting for arrived",
	"intercom-message": "an Intercom message arrived for it",
	resume: "it was resumed",
	"session-restore": "it was restored with this session",
};

/** Why each child runs again, on its card. */
const REASON_LABEL: Readonly<Record<SubagentAttemptReason, string>> = {
	"tool-result": "result arrived",
	"intercom-message": "message arrived",
	resume: "resume requested",
	"session-restore": "session restored",
};

const SUBAGENT_TARGET = /^subagent-(.+-[0-9a-f]{6,}-\d+)$/i;

/** A child's name on its card: its Intercom target without the `subagent-` prefix, as the wake notices show it. */
function cardName(attempt: SubagentAttempt): string {
	const target = attempt.intercomTarget === undefined ? undefined : SUBAGENT_TARGET.exec(attempt.intercomTarget);
	return target?.[1] ?? attempt.intercomTarget ?? `${attempt.agent} ${attempt.childId}`;
}

function replacing(attempt: SubagentAttempt): string {
	return attempt.previousTaskId === undefined ? "" : `, replacing ${attempt.previousTaskId}`;
}

function reachedAt(attempt: SubagentAttempt): string {
	return [`Child ID: ${attempt.childId}`, attempt.intercomTarget && `Intercom target: ${attempt.intercomTarget}`]
		.filter(Boolean)
		.join(" · ");
}

/** What the owner's model reads: each child's new task first, then why it runs again and how to reach it. */
export function subagentAttemptNoticeText(attempts: readonly SubagentAttempt[]): string {
	const [only] = attempts;
	if (attempts.length === 1 && only !== undefined)
		return [
			`Subagent ${only.agent} runs again as ${only.taskId}${replacing(only)}: ${REASON_TEXT[only.reason]}.`,
			reachedAt(only),
			only.previousTaskWaitable && only.previousTaskId !== undefined
				? `Wait on ${only.taskId} for its result; a wait on ${only.previousTaskId} reports only that earlier attempt.`
				: `Wait on ${only.taskId} for its result.`,
		].join("\n");
	return [
		`${attempts.length} subagents run again under new task IDs:`,
		...attempts.map(
			(attempt) =>
				`- ${attempt.agent} runs as ${attempt.taskId}${replacing(attempt)}: ${REASON_TEXT[attempt.reason]}. ${reachedAt(attempt)}`,
		),
		"Wait on each new task for its result.",
	].join("\n");
}

/**
 * Write what one window gathered into the owner's session, without starting a turn: idle, it is appended; while the
 * owner works, it follows that run. Only the session that owns the children reads it.
 */
export function deliverSubagentAttemptNotice(
	pi: Pick<ExtensionAPI, "sendMessage">,
	sessionId: string,
	event: SubagentAttemptEvent,
): void {
	if (event.ownerSessionId !== sessionId || event.attempts.length === 0) return;
	void Promise.resolve(
		pi.sendMessage(
			{
				customType: SUBAGENT_ATTEMPT_NOTICE_TYPE,
				content: subagentAttemptNoticeText(event.attempts),
				display: true,
				details: { attempts: event.attempts },
			},
			{ triggerTurn: false },
		),
	).catch(() => {});
}

class AttemptNoticeComponent implements Component {
	constructor(private readonly lines: readonly Component[]) {}

	invalidate(): void {
		for (const line of this.lines) line.invalidate();
	}

	render(width: number): string[] {
		return this.lines.flatMap((line) => line.render(width));
	}
}

/**
 * The card of a notice: one line per child that runs again, naming it and what woke it. Expanded, it shows the task it
 * runs as now, the task that one replaces, and its child ID and Intercom target: task IDs are for `wait`, not for reading.
 */
export function renderSubagentAttemptNotice(
	message: { readonly customType?: string; readonly details?: unknown },
	options: { readonly expanded: boolean; readonly outputPad?: number },
): Component | undefined {
	if (message.customType !== SUBAGENT_ATTEMPT_NOTICE_TYPE) return undefined;
	const attempts = (message.details as { readonly attempts?: readonly SubagentAttempt[] } | undefined)?.attempts;
	if (attempts === undefined || attempts.length === 0) return undefined;
	if (!(globalThis as Record<symbol, unknown>)[Symbol.for("@bastani/atomic:theme")]) initTheme("dark", false);
	return new AttemptNoticeComponent(
		attempts.map(
			(attempt) =>
				new NoticeLine(
					{
						status: "agent-running",
						label: cardName(attempt),
						outcome: "resumed",
						meta: [REASON_LABEL[attempt.reason]],
						detail: [`Task: ${attempt.taskId}${replacing(attempt)}`, reachedAt(attempt)].join("\n"),
						...(options.outputPad === undefined ? {} : { outputPad: options.outputPad }),
					},
					options.expanded,
				),
		),
	);
}
