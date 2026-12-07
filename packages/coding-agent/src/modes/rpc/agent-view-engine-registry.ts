/**
 * The engine side of the subagents an isolated engine's host shows on its main screen. Each view is the same port the
 * in-process host uses (`LocalAgentViewPort`), over the session's owner task view, with its transcript mounted as a
 * remote component the host draws in its transcript area (`placement: "transcript"`). Every status change is sent
 * as `engine_agent_view_status`, once per microtask, and before the answer to the host's command that made it.
 */
import type { TUI } from "@bastani/atomic-tui";
import { getExtensionRuntimeEventBus } from "../../core/extensions/loader-core.js";
import type { ExtensionRuntime } from "../../core/extensions/types.ts";
import { dismissedAgentPanelItems, subscribeAgentPanel } from "../../core/tasks/agent-panel-source.ts";
import type { OwnerSnapshot, TaskId, TaskRecord } from "../../core/tasks/contracts.js";
import {
	getOwnerTaskStore,
	isTaskTurnInterrupted,
	type OwnerTaskStore,
	watchOwnerTaskStoreBinding,
} from "../../core/tasks/owner-store.js";
import { type TaskTranscriptSource, watchTaskTranscriptBindings } from "../../core/tasks/supervisor.js";
import { onOwnerTaskAction, ownerTaskViewSource } from "../../core/tasks/task-view-source.js";
import type { AgentViewPort, AgentViewStatus } from "../interactive/agent-view/contracts.ts";
import { openLocalAgentViewPort } from "../interactive/agent-view/local-port.ts";
import { ChatSessionHost } from "../interactive/components/chat-session-host.ts";
import { onTaskDismissed } from "../interactive/components/task-dismissal.ts";
import { type TaskTranscriptEnvironment, themedChatHostStyle } from "../interactive/components/task-transcript-page.ts";
import type { SteeringQueueLists } from "../interactive/steering-queue-controller.ts";
import { getEditorTheme } from "../interactive/theme/theme.js";
import type { EngineAgentViewContext } from "./agent-view-rpc.ts";

/** The queued rows the host draws for `status`, per lane: the messages being delivered, then the queue. */
function queuedRowTexts(status: AgentViewStatus): SteeringQueueLists {
	return {
		steering: [...(status.delivering?.steering ?? []), ...status.queued.steering],
		followUp: [...(status.delivering?.followUp ?? []), ...status.queued.followUp],
	};
}

/** Whether `after` lists some row of `before` fewer times, in either lane. */
function removesRow(before: SteeringQueueLists, after: SteeringQueueLists): boolean {
	return removesFromLane(before.steering, after.steering) || removesFromLane(before.followUp, after.followUp);
}

function removesFromLane(before: readonly string[], after: readonly string[]): boolean {
	const left = new Map<string, number>();
	for (const text of after) left.set(text, (left.get(text) ?? 0) + 1);
	for (const text of before) {
		const count = left.get(text) ?? 0;
		if (count === 0) return true;
		left.set(text, count - 1);
	}
	return false;
}

/** The views the host opened on this engine, by view id. */
export interface EngineAgentViews {
	port(viewId: string): AgentViewPort | undefined;
}

interface EngineView {
	readonly port: AgentViewPort;
	readonly componentId: string;
	/** Send the view's status as it is now, unless it went already. */
	sendStatusNow(): void;
	close(): void;
}

interface TrackedChildTask {
	sessionId?: string;
	sessionFile?: string;
	interrupted: boolean;
	readOnly: boolean;
	settled: boolean;
	dismissed: boolean;
	resumeInvalidationPending: boolean;
	followedSession?: TaskTranscriptSource;
	/** What `followedSession` was looked up for: it is looked up again once the record or the owner's state changes. */
	followedFor?: { readonly record: TaskRecord; readonly ownerState: OwnerSnapshot["state"] | undefined };
	unsubscribeSession?: () => void;
	/** The session id the followed transcript gave when it was last asked. */
	followedSessionId?: string;
	/** The store's panel revision and dismissed count when the task was last checked (see {@link StoreView}). */
	checkedAt?: { readonly panelRevision: number; readonly dismissed: number };
}

/**
 * Whether two records of a task give its check the same answers: the check reads only its attempt, kind, execution
 * state (and how a settled one ended), whether its turn is interrupted and the operation that launched it. A running
 * subagent's record changes with every report of its progress; none of those change a check.
 */
function sameCheck(left: TaskRecord, right: TaskRecord): boolean {
	if (left === right) return true;
	if (
		left.ref.attemptId !== right.ref.attemptId ||
		left.kind !== right.kind ||
		left.execution.kind !== right.execution.kind ||
		left.turnInterrupted !== right.turnInterrupted ||
		left.launchOperationId !== right.launchOperationId
	)
		return false;
	if (left.execution.kind !== "settled" || right.execution.kind !== "settled") return true;
	const leftResult = left.execution.result;
	const rightResult = right.execution.result;
	return (
		leftResult.kind === rightResult.kind &&
		(leftResult.kind !== "cancelled" ||
			rightResult.kind !== "cancelled" ||
			leftResult.released === rightResult.released)
	);
}

/**
 * What a check of the subagents read from the store besides their records. A task's record, the owner's state and
 * these decide everything a check derives from the store: whether its turn is interrupted (the panel revision moves
 * with the store's interrupted turns) and whether it was dismissed (dismissed panel items are only ever added).
 */
interface StoreView {
	readonly snapshot: OwnerSnapshot | undefined;
	readonly panelRevision: number;
	readonly dismissed: number;
}

const AUTO_RESTART_CONTINUATION_PREFIX = "Atomic restarted while you were working";
const SUBAGENT_CHILD_STOPPED_EVENT = "subagent:child-stopped";

function userMessagePlainText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part: { readonly type?: unknown; readonly text?: unknown }) =>
			part.type === "text" && typeof part.text === "string" ? [part.text] : [],
		)
		.join("\n");
}

class EngineAgentViewRegistry implements EngineAgentViews {
	private readonly views = new Map<string, EngineView>();
	private nextView = 0;
	private readonly context: EngineAgentViewContext;
	private readonly stopInvalidationWatch: () => void;

	constructor(context: EngineAgentViewContext) {
		this.context = context;
		this.stopInvalidationWatch = this.watchChildInvalidations();
	}

	port(viewId: string): AgentViewPort | undefined {
		return this.views.get(viewId)?.port;
	}

	private hasOpenViewForSession(sessionId: string): boolean {
		for (const view of this.views.values()) {
			if (view.port.status().sessionId === sessionId) return true;
		}
		return false;
	}

	private emitInvalidation(
		sessionId: string | undefined,
		sessionFile: string | undefined,
		reason: "stopped" | "cleared" | "session-ended" | "sent-elsewhere",
	): void {
		if (sessionId === undefined || sessionId.length === 0) return;
		this.context.send({
			type: "engine_agent_queue_invalidated",
			sessionId,
			...(sessionFile === undefined ? {} : { sessionFile }),
			reason,
		});
	}

	/**
	 * Watch child subagent lifecycle in this engine so the host drops any pending lost-queue restore when a child is
	 * stopped, cleared, ended non-resumably, or sent input by another path before the user reopens it.
	 */
	private watchChildInvalidations(): () => void {
		const { session } = this.context;
		let boundStore: OwnerTaskStore | undefined;
		let stopActions: (() => void) | undefined;
		let stopDismiss: (() => void) | undefined;
		let stopTranscriptBind: (() => void) | undefined;
		const tracked = new Map<TaskId, TrackedChildTask>();
		let initialScanComplete = false;
		/** What the last check of every subagent read. */
		let lastView: StoreView | undefined;
		/** Subagents to check again whatever the store says: their transcript was bound anew. */
		const stale = new Set<TaskId>();
		/**
		 * Subagents whose check can change while the store does not: a settled one can become read-only, and one waiting
		 * to say a resumed attempt sent it input waits for its session.
		 */
		const watched = new Set<TaskId>();

		const cleanupTracked = (taskId: TaskId) => {
			const entry = tracked.get(taskId);
			entry?.unsubscribeSession?.();
			tracked.delete(taskId);
			stale.delete(taskId);
			watched.delete(taskId);
		};

		const cleanupAllTracked = () => {
			for (const taskId of [...tracked.keys()]) cleanupTracked(taskId);
		};

		const attachSessionSubscription = (entry: TrackedChildTask, transcript: TaskTranscriptSource | undefined) => {
			if (entry.followedSession === transcript) return;
			entry.unsubscribeSession?.();
			entry.unsubscribeSession = undefined;
			entry.followedSession = transcript;
			if (transcript?.subscribe === undefined) return;
			let seenUserMessage = transcript
				.getEntries()
				.some((row) => row.type === "message" && row.message.role === "user");
			entry.unsubscribeSession = transcript.subscribe((event) => {
				if (event.type !== "message_start") return;
				const sid = entry.sessionId ?? transcript.getSessionId();
				const sfile = entry.sessionFile ?? transcript.getSessionFile?.();
				if (event.message.role === "custom") {
					const customType = (event.message as { readonly customType?: unknown }).customType;
					if (customType === "intercom_message" && !this.hasOpenViewForSession(sid)) {
						this.emitInvalidation(sid, sfile, "sent-elsewhere");
					}
					return;
				}
				if (event.message.role === "user") {
					const text = userMessagePlainText(event.message.content).trim();
					if (text.length === 0 || text.startsWith(AUTO_RESTART_CONTINUATION_PREFIX)) return;
					if (seenUserMessage && !this.hasOpenViewForSession(sid)) {
						this.emitInvalidation(sid, sfile, "sent-elsewhere");
					}
					seenUserMessage = true;
				}
			});
		};

		/**
		 * Ask a followed transcript for its session id and file again, as every check does: a transcript can change them
		 * in place, with nothing else about its task changing.
		 */
		const refreshIdentity = (entry: TrackedChildTask): string | undefined => {
			const sid = entry.followedSession?.getSessionId?.();
			const sfile = entry.followedSession?.getSessionFile?.();
			if (sid !== undefined) entry.sessionId = sid;
			if (sfile !== undefined) entry.sessionFile = sfile;
			entry.followedSessionId = sid;
			return sid;
		};

		/** Check one subagent: follow its transcript and say what changed for its session since its last check. */
		const syncTask = (
			task: TaskRecord,
			source: ReturnType<typeof ownerTaskViewSource>,
			view: StoreView,
			dismissedPanel: ReadonlySet<string>,
		) => {
			const taskId = task.ref.taskId;
			const ownerState = view.snapshot?.state;
			const existing = tracked.get(taskId);
			stale.delete(taskId);
			// Finding a task's transcript asks the task owner, so a task whose record did not change keeps the transcript
			// found for it; a newly bound transcript forgets it.
			const follow =
				existing?.followedFor?.record === task && existing.followedFor.ownerState === ownerState
					? existing.followedSession
					: source.followTaskTranscript(taskId)?.session;
			const sid = follow?.getSessionId?.();
			const sfile = follow?.getSessionFile?.();
			const interrupted = isTaskTurnInterrupted(task);
			const readOnly = source.taskReadOnlyReason?.(taskId) !== undefined;
			const settled = task.execution.kind === "settled";
			const dismissed = dismissedPanel.has(`task:${taskId}`);
			const checkedAt = { panelRevision: view.panelRevision, dismissed: view.dismissed };
			let entry = existing;
			if (entry === undefined) {
				const isResumedAfterStartup =
					initialScanComplete && String(task.launchOperationId ?? "").includes(":resume:");
				entry = {
					...(sid === undefined ? {} : { sessionId: sid }),
					...(sfile === undefined ? {} : { sessionFile: sfile }),
					interrupted,
					readOnly,
					settled,
					dismissed,
					resumeInvalidationPending: isResumedAfterStartup && sid === undefined,
				};
				tracked.set(taskId, entry);
				attachSessionSubscription(entry, follow);
				entry.followedFor = { record: task, ownerState };
				// A resumed attempt launched after startup (subagent resume / intercom wake) sent input by another path.
				if (isResumedAfterStartup && sid !== undefined && !this.hasOpenViewForSession(sid)) {
					this.emitInvalidation(sid, sfile, "sent-elsewhere");
				}
			} else {
				if (sid !== undefined) entry.sessionId = sid;
				if (sfile !== undefined) entry.sessionFile = sfile;
				attachSessionSubscription(entry, follow);
				entry.followedFor = { record: task, ownerState };
				if (entry.resumeInvalidationPending && entry.sessionId !== undefined) {
					entry.resumeInvalidationPending = false;
					if (!this.hasOpenViewForSession(entry.sessionId)) {
						this.emitInvalidation(entry.sessionId, entry.sessionFile, "sent-elsewhere");
					}
				}
				if (!entry.interrupted && interrupted) {
					this.emitInvalidation(entry.sessionId, entry.sessionFile, "stopped");
				}
				if (
					!entry.settled &&
					settled &&
					task.execution.kind === "settled" &&
					task.execution.result.kind === "cancelled" &&
					task.execution.result.released === undefined
				) {
					this.emitInvalidation(entry.sessionId, entry.sessionFile, "stopped");
				}
				if (!entry.readOnly && readOnly) {
					this.emitInvalidation(entry.sessionId, entry.sessionFile, "session-ended");
				}
				if (!entry.dismissed && dismissed) {
					this.emitInvalidation(entry.sessionId, entry.sessionFile, "cleared");
				}
				entry.interrupted = interrupted;
				entry.readOnly = readOnly;
				entry.settled = settled;
				entry.dismissed = dismissed;
			}
			entry.followedSessionId = sid;
			entry.checkedAt = checkedAt;
			if (entry.settled || entry.resumeInvalidationPending) watched.add(taskId);
			else watched.delete(taskId);
		};

		const syncStore = () => {
			const store = boundStore;
			if (store === undefined) return;
			const source = ownerTaskViewSource(store);
			const dismissedPanel = dismissedAgentPanelItems(session);
			const view: StoreView = {
				snapshot: store.snapshot,
				panelRevision: store.panelRevision,
				dismissed: dismissedPanel.size,
			};
			const ownerState = view.snapshot?.state;
			// Most store changes are activity from running subagents, which changes none of what a check reads: then only
			// the subagents that can change without the store are checked, and every transcript is asked for its session.
			if (
				stale.size === 0 &&
				lastView !== undefined &&
				lastView.snapshot === view.snapshot &&
				lastView.panelRevision === view.panelRevision &&
				lastView.dismissed === view.dismissed
			) {
				for (const [taskId, entry] of [...tracked]) {
					const task = watched.has(taskId) ? store.taskRecord(taskId) : undefined;
					if (task !== undefined) syncTask(task, source, view, dismissedPanel);
					else refreshIdentity(entry);
				}
				return;
			}
			const present = new Set<TaskId>();
			const liveSessions = new Set<string>();
			// The session's subagents only: going through its shells, which can number tens of thousands, on every store
			// change was most of the engine's work with hundreds of subagents running.
			for (const task of store.agentTasks) {
				const taskId = task.ref.taskId;
				present.add(taskId);
				const existing = tracked.get(taskId);
				// A subagent whose record reads the same to a check (see sameCheck), with the owner state, panel revision and
				// dismissed items its last check read, would come out of a check the same: it is skipped.
				const unchanged =
					existing !== undefined &&
					!stale.has(taskId) &&
					!watched.has(taskId) &&
					existing.followedFor !== undefined &&
					sameCheck(existing.followedFor.record, task) &&
					existing.followedFor.ownerState === ownerState &&
					existing.checkedAt?.panelRevision === view.panelRevision &&
					existing.checkedAt.dismissed === view.dismissed;
				if (unchanged && existing !== undefined) refreshIdentity(existing);
				else syncTask(task, source, view, dismissedPanel);
				const sid = tracked.get(taskId)?.followedSessionId;
				if (sid !== undefined) liveSessions.add(sid);
			}
			for (const [taskId, entry] of [...tracked]) {
				if (present.has(taskId)) continue;
				if (entry.sessionId !== undefined && !liveSessions.has(entry.sessionId)) {
					this.emitInvalidation(entry.sessionId, entry.sessionFile, "cleared");
				}
				cleanupTracked(taskId);
			}
			lastView = view;
			initialScanComplete = true;
		};

		const bindStore = (store: OwnerTaskStore | undefined) => {
			if (store === boundStore) return;
			stopActions?.();
			stopDismiss?.();
			stopTranscriptBind?.();
			cleanupAllTracked();
			boundStore = store;
			initialScanComplete = false;
			lastView = undefined;
			if (
				store === undefined ||
				store.supervisor == null ||
				typeof store.supervisor !== "object" ||
				typeof store.resolveTask !== "function"
			)
				return;
			const source = ownerTaskViewSource(store);
			stopTranscriptBind = watchTaskTranscriptBindings(store.supervisor, (taskId) => {
				const entry = tracked.get(taskId);
				if (entry !== undefined) {
					entry.followedFor = undefined;
					stale.add(taskId);
				}
				syncStore();
			});
			stopActions = onOwnerTaskAction(store, (event) => {
				const entry = tracked.get(event.taskId);
				const sid = event.sessionId ?? entry?.sessionId;
				const sfile = event.sessionFile ?? entry?.sessionFile;
				if (event.action === "sent") {
					if (sid !== undefined && !this.hasOpenViewForSession(sid)) {
						this.emitInvalidation(sid, sfile, "sent-elsewhere");
					}
					return;
				}
				this.emitInvalidation(sid, sfile, event.action);
			});
			stopDismiss = onTaskDismissed(source, (taskId) => {
				const entry = tracked.get(taskId);
				const follow = source.followTaskTranscript(taskId)?.session;
				const sid = entry?.sessionId ?? follow?.getSessionId?.();
				const sfile = entry?.sessionFile ?? follow?.getSessionFile?.();
				this.emitInvalidation(sid, sfile, "cleared");
			});
			syncStore();
		};

		const runtime = (
			session as { readonly resourceLoader?: { getExtensions?: () => { readonly runtime?: ExtensionRuntime } } }
		).resourceLoader?.getExtensions?.()?.runtime;
		const stopIdleChildStopped = runtime
			? getExtensionRuntimeEventBus(runtime).on(SUBAGENT_CHILD_STOPPED_EVENT, (payload) => {
					if (payload == null || typeof payload !== "object") return;
					const record = payload as {
						readonly taskId?: unknown;
						readonly sessionId?: unknown;
						readonly sessionFile?: unknown;
					};
					const taskId = typeof record.taskId === "string" ? (record.taskId as TaskId) : undefined;
					const entry = taskId === undefined ? undefined : tracked.get(taskId);
					const sid =
						typeof record.sessionId === "string" && record.sessionId.length > 0
							? record.sessionId
							: entry?.sessionId;
					const sfile =
						typeof record.sessionFile === "string" && record.sessionFile.length > 0
							? record.sessionFile
							: entry?.sessionFile;
					this.emitInvalidation(sid, sfile, "stopped");
				})
			: undefined;

		const stopBinding = watchOwnerTaskStoreBinding(session, () => bindStore(getOwnerTaskStore(session)));
		// The panel's subscription covers the bound store's changes too: one store change checks the subagents once.
		const stopPanel = subscribeAgentPanel(session, () => syncStore());
		bindStore(getOwnerTaskStore(session));
		return () => {
			stopIdleChildStopped?.();
			stopPanel();
			stopBinding();
			stopActions?.();
			stopDismiss?.();
			stopTranscriptBind?.();
			cleanupAllTracked();
		};
	}

	/** Where the view's transcript is drawn: the engine's chat settings, with the host chat's own display toggles. */
	private environment(tui: () => TUI | undefined): TaskTranscriptEnvironment {
		const { ui, customUi } = this.context;
		const settings = () => {
			const host = customUi.getHostRenderSettings();
			return {
				...ui.getChatRenderSettings(),
				...(host === undefined
					? {}
					: {
							hideThinkingBlock: host.hideThinkingBlock,
							toolOutputExpanded: host.toolOutputExpanded,
							fullscreenScrollbar: host.fullscreenScrollbar,
							fullscreenWheelScrollLines: host.fullscreenWheelScrollLines,
						}),
			};
		};
		return {
			createChat: (opts) => new ChatSessionHost(opts),
			get tui() {
				return tui();
			},
			editorTheme: getEditorTheme(),
			style: themedChatHostStyle(),
			getChatRenderSettings: settings,
			getToolsExpanded: () => settings().toolOutputExpanded === true,
			footerData: ui.getFooterDataProvider(),
			notify: (message) => ui.notify(message, "warning"),
		};
	}

	/** Open a view of the subagent `taskId` is an attempt of, once its first page is read. */
	async open(taskId: TaskId): Promise<{ readonly viewId: string; readonly view: EngineView } | undefined> {
		const { session, customUi, send } = this.context;
		const store = getOwnerTaskStore(session);
		if (store === undefined) return undefined;
		let tui: TUI | undefined;
		const port = await openLocalAgentViewPort({
			source: ownerTaskViewSource(store),
			taskId,
			env: this.environment(() => tui),
			requestRender: () => tui?.requestRender(),
			rows: () => tui?.terminal.rows ?? 24,
			isDismissed: (id) => dismissedAgentPanelItems(session).has(`task:${id}`),
			watch: (listener) => subscribeAgentPanel(session, listener),
			// The host scrolls the transcript itself: its scroll keys never wait for this engine (#7111).
			hostScroll: true,
		});
		if (port === undefined) return undefined;
		const release = port.retain();
		const viewId = `agent_view_${++this.nextView}`;
		const mount = customUi.mountTranscript(viewId, (engineTui) => {
			tui = engineTui;
			return port.transcript;
		});
		let scheduled = false;
		let sentRows = queuedRowTexts(port.status());
		let sentShown = port.userMessagesShown();
		let sentStatus: AgentViewStatus | undefined;
		const sendStatus = () => {
			scheduled = false;
			if (this.views.get(viewId)?.port !== port) return;
			const status = port.status();
			if (status === sentStatus) return;
			const rows = queuedRowTexts(status);
			const shown = port.userMessagesShown();
			// A queued row the host takes away because its message reached the transcript goes after that
			// transcript: its frame, if one is due, is sent first, so no frame the host paints shows the message in
			// neither place. A row taken back without a delivery (Alt+Up, Esc) goes at once.
			if (shown !== sentShown && removesRow(sentRows, rows)) mount.paintPendingFrame();
			sentRows = rows;
			sentShown = shown;
			sentStatus = status;
			send({ type: "engine_agent_view_status", viewId, status });
		};
		const unsubscribe = port.subscribe(() => {
			if (scheduled) return;
			scheduled = true;
			queueMicrotask(sendStatus);
		});
		const view: EngineView = {
			port,
			componentId: mount.componentId,
			sendStatusNow: () => {
				port.flushStatus();
				sendStatus();
			},
			close: () => {
				unsubscribe();
				mount.close();
				release();
			},
		};
		this.views.set(viewId, view);
		return { viewId, view };
	}

	close(viewId: string): boolean {
		const view = this.views.get(viewId);
		if (view === undefined) return false;
		this.views.delete(viewId);
		view.close();
		return true;
	}

	/**
	 * Send view `viewId`'s status as it is now, ahead of anything this engine sends after it: the answer to a command
	 * that changed the status (a message queued, a queue taken back) never reaches the host before the status does, so
	 * an engine lost in between never takes with it a message the host no longer shows anywhere.
	 */
	sendStatusNow(viewId: string): void {
		this.views.get(viewId)?.sendStatusNow();
	}

	dispose(): void {
		this.stopInvalidationWatch();
		for (const viewId of [...this.views.keys()]) this.close(viewId);
	}
}

const registries = new WeakMap<object, EngineAgentViewRegistry>();
const NO_VIEWS: EngineAgentViews = { port: () => undefined };

/** The views of `session`'s host, while the session is bound. */
export function engineAgentViews(session: object): EngineAgentViews {
	return registries.get(session) ?? NO_VIEWS;
}

/** @internal The registry of the bound session, for the view commands. */
export function engineAgentViewRegistry(session: object): EngineAgentViewRegistry | undefined {
	return registries.get(session);
}

/** Keep the views of `context.session`'s host; the unbind closes every one. */
export function bindEngineAgentViews(context: EngineAgentViewContext): () => void {
	registries.get(context.session)?.dispose();
	const registry = new EngineAgentViewRegistry(context);
	registries.set(context.session, registry);
	return () => {
		registry.dispose();
		if (registries.get(context.session) === registry) registries.delete(context.session);
	};
}
