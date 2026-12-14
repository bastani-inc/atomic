import { randomUUID } from "node:crypto";
import { getAgentDir } from "../config.js";
import {
	blocksTransientNoticeForDetachment,
	hasToolDetachment,
	isResumingDetachedTurn,
	waitsOnDetachedResults,
} from "./agent-session-detached-tools.ts";
import { pendingCustomMessageSaved } from "./agent-session-message-queue.ts";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { hasUnreadProtectedCustomMessage } from "./agent-session-persistent-custom-messages.ts";
import type { DeliveryReportItem } from "./agent-session-types.js";
import { getExtensionRuntimeEventBus } from "./extensions/loader-core.js";
import { MessageAdmissionBoundary } from "./message-admission.js";
import { finishSessionLifecycleCleanClose } from "./session-crash-loop.ts";
import { sessionGenerationClosing } from "./session-lifecycle-work.ts";
import { sessionOpenProcessMarker, sessionProcessRuns } from "./session-open-markers.js";
import { SETTINGS_DEFAULTS } from "./settings-defaults.ts";
import {
	AgentTaskHost,
	bindForegroundCalls,
	type CommandInBackground,
	trackForegroundWait,
} from "./tasks/agent-adapter.js";
import {
	adoptChildNoticeRecords,
	bindChildNoticeDelivery,
	type ChildTaskCompletionRoute,
	childHeartbeatTarget,
	childNoticeSession,
	childTakesNotices,
	deliverToLaunchingSession,
	forgetChildDelivery,
	runningSubagentName,
	type TaskCompletionMessage,
} from "./tasks/child-command-owner.js";
import { childSessionNoticeRecords } from "./tasks/child-notice-records.ts";
import { COMMAND_FOREGROUND_BUDGET_MS } from "./tasks/command-output.js";
import {
	type AdmittedTaskCompletion,
	completionTitleDescription,
	type NoticeRecords,
	releasedWaitingOn,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "./tasks/completion.js";
import { coalesceTaskCompletionMessages, LIVE_NOTICE_COALESCE_THRESHOLD } from "./tasks/completion-coalesce.js";
import {
	COMMAND_OUTPUT_UNAVAILABLE,
	type CommandOutputExcerpt,
	commandOutputExcerpt,
	formatBatchedRestoredCompletionMessage,
	interruptedCommandOutput,
	taskCompletionMessage,
} from "./tasks/completion-message.js";
import type { TaskCompletionSource } from "./tasks/completion-ordering.js";
import { flushTaskCompletionMessages } from "./tasks/completion-ordering.js";
import type * as C from "./tasks/contracts.js";
import { insideScriptAwaitedCall } from "./tasks/foreground-calls.js";
import { TASK_HEARTBEAT_MESSAGE_TYPE, type TaskHeartbeatDelivery } from "./tasks/heartbeat.js";
import { bindOwnerTaskStore, OwnerTaskStore } from "./tasks/owner-store.js";
import { isOwnRestorableEnvelope } from "./tasks/resume-selection.js";
import { type SettledShell, SettledShells, SHELL_OUTPUT_NOT_KEPT } from "./tasks/settled-shells.js";
import { loadTaskOwnTranscriptEntries, taskTranscriptSource, type WaitLease } from "./tasks/supervisor.js";
import { taskResumer } from "./tasks/task-resumer.ts";
import type { SupervisedCommandOwner } from "./tools/bash-pty-native.js";
import { HistoryTaskRegistry } from "./tools/history-tasks.ts";

// Native owners identify live generations, never borrowed persisted storage.
const replacementOwnerScopes = new WeakMap<object, string>();

/** An admitted in-process subagent child; top-level sessions may carry a policy without `depth`. */
export function isSubagentChildSession(session: Pick<AgentSession, "_subagentPolicy">): boolean {
	return (session._subagentPolicy?.depth ?? 0) >= 1;
}

export function childCommandTaskHost(session: AgentSession): AgentTaskHost {
	return session.getAgentTaskHost();
}

export function checkPendingTasksAfterSettlement(session: AgentSession): boolean {
	const host = session._agentTaskHost;
	if (
		!host ||
		!session._subagentPolicy?.fanoutAuthorized ||
		session._disposed ||
		sessionGenerationClosing.has(session)
	)
		return false;
	if (host.taskRecords().some((task) => task.kind === "agent" && task.execution.kind !== "settled")) return true;
	host.reportSettledTasks();
	return session._taskCompletionOutbox?.pending.some((notice) => notice.taskKind === "agent") === true;
}

/** A finished task's notice, built and ready to deliver. */
interface PreparedNotice {
	readonly envelope: TaskCompletionEnvelope;
	readonly message: TaskCompletionMessage;
	/**
	 * Whether the notice knows its task: its record, or the shell command read when it settled. A notice with neither
	 * starts no turn.
	 */
	readonly hasTask: boolean;
	readonly completionSource: TaskCompletionSource | undefined;
}

/** {@link childCommandTaskHost} when the session already holds it, without opening one. */
export function openChildCommandTaskHost(session: AgentSession): AgentTaskHost | undefined {
	if (session._disposed) return undefined;
	return session._agentTaskHost;
}

export function getAgentTaskHost(this: AgentSession): AgentTaskHost {
	if (this._disposed) throw new Error("Task owner is closed");
	// A reload keeps the owner: its tasks stay reachable while the session reloads, though nothing launches meanwhile.
	if (this._agentTaskHost) return this._agentTaskHost;
	if (sessionGenerationClosing.has(this)) throw new Error("Task owner is closed");
	const admission = MessageAdmissionBoundary.restore(
		this.sessionManager.getEntries(),
		undefined,
		this.sessionManager.getSessionRecoveryState?.().admissionDigests,
	);
	this._taskAdmission = admission;
	const settledShells = new SettledShells();
	this._settledShells = settledShells;
	/** A settled task's notice, read from the owner's snapshot; undefined for a foreground shell or foreign record. */
	const prepare = async (envelope: TaskCompletionEnvelope): Promise<PreparedNotice | undefined> => {
		// Enforce session ownership BEFORE reading any task transcript, output buffer, or spool file.
		const ownSessionId = this.sessionManager.getSessionId();
		const isForked = this.sessionManager.getHeader?.()?.parentSessionId !== undefined;
		if (envelope.launchedBy === undefined) {
			if (!isOwnRestorableEnvelope(envelope, ownSessionId, isForked)) return undefined;
		} else if (envelope.launchedIn !== undefined && envelope.launchedIn !== ownSessionId) {
			return undefined;
		}
		// Foreground shell results already return through their tool call. Do not
		// create a second model turn or background card for that same execution.
		if (settledShells.ranInForeground(envelope.completionId)) return undefined;
		// Settlement can precede the UI projection's next drain. Read the owner
		// snapshot, not the display store, when attaching completion context.
		const host = this._agentTaskHost;
		const task = host
			?.taskRecords(new Set([envelope.taskId as C.TaskId]))
			.find((item) => item.ref.ownerId === envelope.ownerId && settledWithCompletion(host, envelope));
		if (task?.kind === "command" && !task.wasBackground) return undefined;
		const lease = task ? host?.resolveTask(envelope.taskId) : undefined;
		const source = lease?.ok ? taskTranscriptSource(lease.value) : undefined;
		// A run that ended keeps its own prompt and answer as it left them: its notice shows that answer, never what a later
		// run of the same session wrote by the time the notice is built, as a resume while the notice waited.
		const settledOwn = source?.ok ? source.value.session.getFallbackEntries?.() : undefined;
		// A finished child keeps its history in its session store, not in memory (#5186).
		const ownEntries = settledOwn ?? (lease?.ok ? await loadTaskOwnTranscriptEntries(lease.value) : undefined);
		const response = ownEntries
			? ownEntries
					.slice()
					.reverse()
					.find(
						(entry) =>
							entry.type === "message" &&
							entry.message.role === "assistant" &&
							entry.message.content.some((block) => block.type === "text" && block.text.trim()),
					)
			: undefined;
		let output: string | CommandOutputExcerpt | undefined =
			response?.type === "message" && response.message.role === "assistant"
				? response.message.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n")
				: undefined;
		const kept = await settledShells.read(envelope.completionId);
		if (kept !== undefined && kept.output.text !== COMMAND_OUTPUT_UNAVAILABLE) output = kept.output;
		else if (task?.kind === "command" && lease?.ok && host)
			output = await commandOutputExcerpt(host, lease.value, task);
		// A command a restart interrupted has no record: what it wrote before is in the file its process left (#7111).
		else if (task === undefined && envelope.interruptedByRestart) output = await interruptedCommandOutput(envelope);
		else if (kept !== undefined) output = kept.output;
		// Settled in this process, its output dropped past a memory budget and its task gone: the notice says so.
		const dropped =
			task === undefined && kept === undefined ? settledShells.droppedCommand(envelope.completionId) : undefined;
		if (dropped !== undefined) output = SHELL_OUTPUT_NOT_KEPT;
		const shown = kept ?? (dropped === undefined ? undefined : { title: dropped });
		const completionSource = source?.ok ? source.value.session.completionSource : undefined;
		return {
			envelope,
			message: taskCompletionMessage(
				envelope,
				task ?? (shown === undefined ? undefined : { kind: "command", title: shown.title }),
				output,
				completionSource?.intercomTarget,
			),
			hasTask: task !== undefined || shown !== undefined,
			completionSource,
		};
	};
	/**
	 * The notices of tasks that finished together reach their session as one message, so as one turn. A shell a subagent
	 * launched in this owner belongs to that subagent's session: its notice goes there, now or when it runs again, and
	 * never to this session; it is acknowledged here once the subagent took it. This session's own notices reach it or
	 * wait for it.
	 */
	const admitBatch = async (
		envelopes: readonly TaskCompletionEnvelope[],
		restored: boolean,
	): Promise<AdmittedTaskCompletion[]> => {
		const prepared = await Promise.all(envelopes.map(prepare));
		const admitted: AdmittedTaskCompletion[] = envelopes.map(() => undefined);
		const own: PreparedNotice[] = [];
		const launched = new Map<string, PreparedNotice[]>();
		for (const notice of prepared) {
			if (notice === undefined) continue;
			const launcher = notice.envelope.launchedBy;
			if (launcher === undefined) own.push(notice);
			else launched.set(launcher, [...(launched.get(launcher) ?? []), notice]);
		}
		const host = this._agentTaskHost;
		const handedOver = () => {
			for (const [index, envelope] of envelopes.entries())
				settledShells.handedOver(envelope.completionId, admitted[index], envelope.launchedBy !== undefined);
			return admitted;
		};
		for (const [launcher, notices] of launched) {
			if (host === undefined) throw new Error("Task owner is closed");
			// While this session reloads, its subagents' notices wait too: a released subagent takes one through the
			// extension that launched it, which the reload is replacing. The flush at the reload's end delivers them.
			if (sessionGenerationClosing.has(this)) {
				for (const notice of notices) admitted[envelopes.indexOf(notice.envelope)] = { failed: true };
				continue;
			}
			for (const notice of notices)
				admitted[envelopes.indexOf(notice.envelope)] = {
					saved: deliverToLaunchingSession(host, launcher, notice.envelope.taskId, notice.message),
				};
		}
		if (own.length === 0) return handedOver();
		try {
			for (const notice of own) {
				if (notice.completionSource === undefined) continue;
				await flushTaskCompletionMessages(
					getExtensionRuntimeEventBus(this._resourceLoader.getExtensions().runtime),
					notice.completionSource,
					notice.envelope.completionId,
				);
			}
			const key = own[0]!.envelope.completionId;
			// A restored notice, or one whose task is gone, joins the transcript without starting a turn. So does the notice of
			// a subagent released while it waits: it wakes by itself and nothing is asked of this session, which reads the
			// notice with its next turn. Notices admitted together reach the model in one request, which they start as one turn.
			// Nor does the notice of a task whose result a tool call already returned to the model (#7177).
			const live =
				!restored &&
				own.some(
					(notice) =>
						notice.hasTask &&
						releasedWaitingOn(notice.envelope.result) === undefined &&
						host?.settlementReturned(notice.envelope.completionId) !== true,
				);
			const options = {
				triggerTurn: live,
				...(live ? { persistWhenStreaming: true } : {}),
				stageAdmissionKey: key,
			};
			// Partition into contiguous runs by task kind (agent vs command/other) so coalescing merges only
			// adjacent same-kind bursts and never reorders a notice past one of another kind.
			const runs: Array<(typeof own)[number][]> = [];
			for (const notice of own) {
				const kind = notice.envelope.taskKind === "agent" ? "agent" : "command";
				const prev = runs.at(-1);
				if (prev && (prev[0]!.envelope.taskKind === "agent" ? "agent" : "command") === kind) {
					prev.push(notice);
				} else {
					runs.push([notice]);
				}
			}
			const groups: Array<{
				readonly key: string;
				readonly members: readonly (typeof own)[number][];
				readonly message: (typeof own)[number]["message"];
			}> = [];
			for (const run of runs) {
				if (run.length > LIVE_NOTICE_COALESCE_THRESHOLD) {
					groups.push({
						key: run[0]!.envelope.completionId,
						members: run,
						message: coalesceTaskCompletionMessages(run),
					});
				} else {
					for (const notice of run) {
						groups.push({
							key: notice.envelope.completionId,
							members: [notice],
							message: notice.message,
						});
					}
				}
			}
			const deliver = () =>
				groups.length === 1
					? this.sendCustomMessage(groups[0]!.message, { ...options, stageAdmissionKey: groups[0]!.key })
					: this.sendCustomMessages(
							groups.map((group) => group.message),
							// Each card keeps its own entry, recognized by its own completion after a restart.
							{ ...options, stageAdmissionKeys: groups.map((group) => group.key) },
						);
			await admission.admit(key, deliver, () => {
				throw new Error("Task owner is closed");
			});
			// Without a turn, a notice admitted mid-turn waits in memory for that turn's end; it is acknowledged once saved (#5047).
			if (!live) {
				for (const group of groups) {
					const saved = pendingCustomMessageSaved(this, group.key);
					if (saved !== undefined) {
						for (const notice of group.members) admitted[envelopes.indexOf(notice.envelope)] = { saved };
					}
				}
			}
		} catch {
			for (const notice of own) admitted[envelopes.indexOf(notice.envelope)] = { failed: true };
		}
		return handedOver();
	};
	/** Which notice a delivery report is about, and the subagent it is for when it is not for this session. */
	const overdueNotice = (envelope: TaskCompletionEnvelope): DeliveryReportItem => {
		const agentName = envelope.launchedBy === undefined ? undefined : runningSubagentName(host, envelope.launchedBy);
		return {
			kind: "notice",
			taskId: envelope.taskId,
			completionId: envelope.completionId,
			...(envelope.launchedBy === undefined ? {} : { subagentSessionId: envelope.launchedBy }),
			...(agentName === undefined ? {} : { agentName }),
		};
	};
	const outbox = new TaskCompletionOutbox(
		this.sessionManager,
		() => !this._disposed && admission.isOpen(),
		async (envelope, restored) => (await admitBatch([envelope], restored))[0],
		// Each notice holds its task's record until it is delivered, so a burst of finishes cannot evict what the
		// notice is built from (#4385).
		(envelope) => {
			settledShells.forget(envelope.completionId);
			forgetChildDelivery(host, envelope.completionId, envelope.taskId);
			host.forgetSettlementReturned(envelope.completionId);
			host.releaseTaskRecord(envelope.taskId);
			if (envelope.taskKind === "agent") this._subagentPolicy?.onTurnDrained?.();
		},
		// While the session reloads or resumes a detached turn, its own notices wait until the boundary settles.
		() => !waitsOnDetachedResults(this) && !isResumingDetachedTurn(this) && !sessionGenerationClosing.has(this),
		(envelope) => {
			settledShells.forget(envelope.completionId);
			forgetChildDelivery(host, envelope.completionId);
			host.forgetSettlementReturned(envelope.completionId);
			releaseDeliveredTaskRecord(host, envelope);
			if (envelope.taskKind === "agent") this._subagentPolicy?.onTurnDrained?.();
		},
		{
			admitBatch,
			// A notice kept for a subagent that is not running waits for it to run again: it is not late.
			overdue: (envelope, waitedMs) => {
				if (envelope.launchedBy !== undefined && !childTakesNotices(host, envelope.launchedBy)) return false;
				this._emit({ type: "delivery_overdue", ...overdueNotice(envelope), waitedMs });
				return true;
			},
			recovered: (envelope, waitedMs) =>
				this._emit({ type: "delivery_recovered", ...overdueNotice(envelope), waitedMs }),
			// A background command's notice is saved while it runs, for this process to end first; it is delivered
			// once the process it names no longer runs (#7111).
			launcher: sessionOpenProcessMarker(),
			launcherRuns: (launcher) =>
				sessionProcessRuns(launcher, this.sessionManager.getSessionId(), {
					store: this.sessionManager.getSessionStore(),
				}),
			childRecords: (childId) => childNoticeRecords(this, host, childId),
			admitRestoredSummary: async ({
				detailed,
				omittedCount,
				omittedIds,
				omittedThroughSeq,
				omittedExcludedIds,
				lastCoveredSeq,
			}) => {
				const ownSessionId = this.sessionManager.getSessionId();
				const preparedItems = await Promise.all(
					detailed.map(async (candidate) => {
						const built = await prepare(candidate.envelope);
						return {
							candidate,
							...(built === undefined ? {} : { content: built.message.content }),
						};
					}),
				);
				const summaryMessage = formatBatchedRestoredCompletionMessage({
					ownSessionId,
					detailed: preparedItems,
					omittedCount,
					...(omittedIds === undefined ? {} : { omittedIds }),
					omittedThroughSeq,
					...(omittedExcludedIds === undefined ? {} : { omittedExcludedIds }),
					...(lastCoveredSeq === undefined ? {} : { lastCoveredSeq }),
				});
				const key = summaryMessage.details.completionId;
				try {
					await admission.admit(
						key,
						() => this.sendCustomMessage(summaryMessage, { triggerTurn: false, stageAdmissionKey: key }),
						() => {
							throw new Error("Task owner is closed");
						},
					);
					const saved = pendingCustomMessageSaved(this, key);
					return saved === undefined ? undefined : { saved };
				} catch {
					return { failed: true };
				}
			},
		},
	);
	this._taskCompletionOutbox = outbox;
	const heartbeat: TaskHeartbeatDelivery = {
		defaultIntervalMs: () => this.settingsManager.getTaskHeartbeatMs(),
		hasUnreadHeartbeat: () => hasUnreadProtectedCustomMessage(this, TASK_HEARTBEAT_MESSAGE_TYPE),
		deliver: async (message) => {
			if (this._disposed || !admission.isOpen()) throw new Error("Task owner is closed");
			// A task heartbeat: a visible card plus a steer that waits for the next safe boundary,
			// never interrupting a response in progress, and that starts a turn in a chat left idle by an interrupt.
			const deliver = () =>
				this.sendCustomMessage(message, {
					triggerTurn: true,
					deliverAs: "steer",
					persistWhenStreaming: true,
					wakeIdleSession: true,
				});
			await admission.admit(undefined, deliver, () => {
				throw new Error("Task owner is closed");
			});
			this._subagentPolicy?.onTurnDrained?.();
		},
		targetForSession: (launchedBy) => childHeartbeatTarget(host, launchedBy),
	};
	const binding = {
		resourceAdmission: this._resourceAdmission,
		heartbeat,
		commandSlots: () => this.settingsManager?.getTaskCommandSlotSettings(),
		authorizeLaunch: () => {
			authorizeTaskLaunch(this, admission);
			if (!isSubagentChildSession(this)) return;
			const policy = this._subagentPolicy;
			if (
				!policy?.fanoutAuthorized ||
				(policy.depth ?? 0) >= (policy.maxDepth ?? SETTINGS_DEFAULTS.subagents?.maxDepth ?? 1)
			)
				throw new Error("Subagent delegation is not available in this session");
			this.setToolDetachment(undefined);
		},
		onCommandBackground: (ref: C.NativeTaskRef, command: CommandInBackground) =>
			outbox.saveInterruptedFallback(ref.ownerId, ref.taskId, command),
		// The owner outlives a reload: nothing it runs is launched while the session reloads, by it or its subagents.
		authorizeCommandLaunch: () => authorizeTaskLaunch(this, admission),
		onTaskFinishing: (
			...[ref, receipt, until]: Parameters<
				NonNullable<import("./tasks/supervisor.js").TrustedTaskHost["onTaskFinishing"]>
			>
		) => outbox.saveFinishing(ref.ownerId, receipt, until),
		onTaskSettled: (
			...[ref, receipt, timing]: Parameters<
				NonNullable<import("./tasks/supervisor.js").TrustedTaskHost["onTaskSettled"]>
			>
		) => {
			// Save the task's kind with the intent: a notice replayed after a restart has no task record to read it from.
			// Decide foreground vs background from the supervisor's eviction-proof settlement metadata, never by
			// inferring foreground-ness from whether the task record is still retained in taskRecords().
			const record = this._agentTaskHost?.taskRecords(new Set([receipt.taskId]))[0];
			const kind = timing?.kind ?? closingTaskKinds.get(this)?.get(receipt.taskId) ?? record?.kind;
			const isForegroundCommand =
				timing?.wasBackground !== undefined
					? kind === "command" && !timing.wasBackground
					: record?.kind === "command" && !record.wasBackground;
			// Foreground commands already returned their result inline through the tool call; never record an intent
			// or retain their record in the outbox so crashes never replay finished foreground shells.
			if (isForegroundCommand) {
				if (this._agentTaskHost !== undefined) {
					forgetChildDelivery(this._agentTaskHost, receipt.completionId, receipt.taskId);
					this._agentTaskHost.forgetSettlementReturned(receipt.completionId);
				}
				return;
			}
			this._agentTaskHost?.retainTaskRecord(receipt.taskId);
			keepSettledShell(settledShells, this._agentTaskHost, record, receipt.completionId);
			// The intent keeps how long a command ran, for its notice line.
			outbox.record(
				ref.ownerId,
				timing?.elapsedMs === undefined ? receipt : { ...receipt, elapsedMs: timing.elapsedMs },
				kind,
			);
			void outbox.flush();
		},
		onTaskCleanupQuarantined: (ref: C.NativeTaskRef, resources: readonly C.ResourceFailure[]) =>
			this._emit({ type: "task_cleanup_quarantined", taskId: ref.taskId, resources }),
	};
	if (!replacementOwnerScopes.has(this)) replacementOwnerScopes.set(this, randomUUID());
	const host = new AgentTaskHost({
		...binding,
		scope: {
			kind: "session",
			sessionId: replacementOwnerScopes.get(this)!,
		},
	});
	this._agentTaskHost = host;
	bindForegroundCalls(host, this._foregroundCalls);
	// A subagent that runs again takes the notices of its shells that an earlier process left unacknowledged.
	adoptChildNoticeRecords(host, (childId, records) => {
		outbox.adoptLaunchedIntents(childId, records);
		void outbox.flushRestored(childId);
	});
	// Before an ending subagent closes its message admission, it flushes any of its own shells that already exited.
	const deliverableChildNotice = (completionId: string): boolean => !settledShells.ranInForeground(completionId);
	bindChildNoticeDelivery(host, {
		hasPending: (childId) =>
			!sessionGenerationClosing.has(this) && outbox.hasPendingDeliveryFor(childId, deliverableChildNotice),
		waitForPending: (childId, signal) =>
			sessionGenerationClosing.has(this)
				? Promise.resolve()
				: outbox.waitForChildDeliveries(childId, signal, deliverableChildNotice),
	});
	const { supervisor, owner } = host.ownerBinding;
	const store = new OwnerTaskStore(supervisor, owner);
	const connected = store.connect();
	if (!connected.ok) throw new Error(connected.error.message);
	bindOwnerTaskStore(this, store);
	return this._agentTaskHost;
}

/**
 * Refuses a launch in a session that closed, or that reloads: the reload refusal has the code `SessionReloading`, since
 * the same launch works once the reload is done.
 */
function authorizeTaskLaunch(session: AgentSession, admission: MessageAdmissionBoundary): void {
	if (session._disposed || !admission.isOpen()) throw new Error("Task owner is closed");
	if (sessionGenerationClosing.has(session))
		throw Object.assign(
			new Error("SessionReloading: the session is reloading; launch this again once the reload is done"),
			{ code: "SessionReloading" },
		);
}

/**
 * Where the records of a notice for a shell the subagent `childId` launched in this session's owner are saved: in that
 * subagent's session (#7111), in this session's store or in the file it is kept in. One whose session is in another
 * store and in no file of its own, which only an embedding's session manager makes, keeps them in this session.
 */
function childNoticeRecords(session: AgentSession, host: AgentTaskHost, childId: string): NoticeRecords | undefined {
	const { live, store, file, storeKey } = childNoticeSession(host, childId);
	const ownStore = session.sessionManager.getSessionStore();
	const location =
		store === ownStore
			? { store: ownStore }
			: file === undefined
				? undefined
				: { file, ...(storeKey === undefined ? {} : { storeKey }) };
	if (location === undefined) return undefined;
	return childSessionNoticeRecords(location, childId, {
		agentDir: session._storageAgentDir ?? getAgentDir(),
		...(live === undefined ? {} : { live }),
	});
}

/**
 * Deliver the completion notices that waited while the transcript waited on a detached call's result or while the
 * session reloaded. Restored ones, from a release or an earlier process, reach the transcript without a turn.
 */
export function deliverHeldTaskCompletions(session: AgentSession): Promise<void> {
	const outbox = session._taskCompletionOutbox;
	if (
		outbox === undefined ||
		!outbox.hasPending() ||
		waitsOnDetachedResults(session) ||
		isResumingDetachedTurn(session)
	) {
		return Promise.resolve();
	}
	const own = outbox.hasPendingOwn() ? outbox.flushOwn() : Promise.resolve();
	void outbox.flushRestored();
	void outbox.flush();
	return own;
}

/**
 * Deliver this session's own completion notices that waited while an inline detachable tool ran or before compaction
 * settled. Cheap when nothing is held: checks only this session's own bucket before inspecting the transcript.
 */
export function deliverHeldOwnTaskCompletions(session: AgentSession): void {
	const outbox = session._taskCompletionOutbox;
	if (
		outbox === undefined ||
		!outbox.hasPendingOwn() ||
		waitsOnDetachedResults(session) ||
		isResumingDetachedTurn(session)
	) {
		return;
	}
	void outbox.flushOwn();
}

/**
 * Keep what a shell's notice needs while its record is still held: under load the notice can be built after the owner
 * removed it. A background shell keeps its command and the end of its output; a foreground one keeps only that it ran
 * in the foreground, since its tool call returned its result. Other tasks keep nothing.
 */
function keepSettledShell(
	shells: SettledShells,
	host: AgentTaskHost | undefined,
	task: C.TaskRecord | undefined,
	completionId: string,
): void {
	if (host === undefined || task?.kind !== "command") return;
	if (!task.wasBackground) {
		shells.keepForeground(completionId);
		return;
	}
	const lease = host.resolveTask(task.ref.taskId);
	if (!lease.ok) return;
	shells.keep(
		completionId,
		commandOutputExcerpt(host, lease.value, task).then(
			(output): SettledShell => ({ title: completionTitleDescription(task.title), output }),
		),
	);
}

/**
 * Whether the owner's task with this id is the one that settled with this completion. Task ids restart with each
 * process, so a restored completion may name the id of a new, unrelated task; its notice then renders from its envelope
 * alone (#5047).
 */
function settledWithCompletion(host: AgentTaskHost, envelope: Pick<TaskCompletionEnvelope, "taskId" | "completionId">) {
	const task = host.resolveTask(envelope.taskId);
	return task.ok && host.ownerBinding.supervisor.taskCompletionId(task.value) === envelope.completionId;
}

function releaseDeliveredTaskRecord(
	host: AgentTaskHost | undefined,
	envelope: Pick<TaskCompletionEnvelope, "taskId" | "completionId">,
): void {
	if (host === undefined) return;
	const task = host.resolveTask(envelope.taskId);
	if (!task.ok) return;
	const { supervisor } = host.ownerBinding;
	if (supervisor.taskCompletionId(task.value) === envelope.completionId) supervisor.releaseTaskRecord(task.value);
}

/**
 * Shell task owner for this session. A subagent child runs shells in its parent's owner,
 * so they appear in the parent's `/tasks` and outlive the child.
 */
export function _getCommandTaskOwner(this: AgentSession): SupervisedCommandOwner | undefined {
	const waiting = this._foregroundCalls.waiting;
	if (!isSubagentChildSession(this)) {
		const host = this.getAgentTaskHost();
		return waitingUntilSettled(
			yieldingWhileMessagesWait(
				{ ...host.ownerBinding, observesForeground: (wait) => trackForegroundWait(host, wait) },
				waiting,
			),
			hasToolDetachment(this),
		);
	}
	if (!this._parentCommandTaskOwner || this._disposed) return undefined;
	const canAcceptHeartbeat = () =>
		!this._disposed &&
		!this._queuedMessagesPaused &&
		!blocksTransientNoticeForDetachment(this, isShellWaitTool) &&
		this._subagentPolicy?.messageAdmission?.isOpen() === true;
	const route: ChildTaskCompletionRoute = {
		isOpen: () => !this._disposed && this._subagentPolicy?.messageAdmission?.isOpen() === true,
		// The records of its shells' notices are saved in this session, not in its launcher's.
		records: this.sessionManager,
		deliver: async (message) => {
			const admission = this._subagentPolicy?.messageAdmission;
			if (!admission) throw new Error("Subagent execution cannot accept messages");
			await admission.run(() =>
				// A notice this session already holds, as when Atomic stopped after this session saved it and before its
				// launcher acknowledged it, is not shown again (#7111).
				this.sessionManager.hasTaskCompletionNotice(message.details.completionId)
					? Promise.resolve()
					: this.sendCustomMessage(message, { triggerTurn: true, persistWhenStreaming: true }),
			);
		},
		heartbeat: {
			isAvailable: canAcceptHeartbeat,
			hasUnreadHeartbeat: () => hasUnreadProtectedCustomMessage(this, TASK_HEARTBEAT_MESSAGE_TYPE),
			deliver: async (message) => {
				const admission = this._subagentPolicy?.messageAdmission;
				if (!admission || !canAcceptHeartbeat()) return;
				await admission.run(() => {
					if (!canAcceptHeartbeat()) return Promise.resolve();
					return this.sendCustomMessage(message, {
						triggerTurn: true,
						deliverAs: "steer",
						persistWhenStreaming: true,
					});
				});
			},
		},
	};
	return waitingUntilSettled(
		yieldingWhileMessagesWait(
			this._parentCommandTaskOwner.bind(this.sessionManager.getSessionId(), route, this._childTaskWaits),
			waiting,
		),
		hasToolDetachment(this),
	);
}

/**
 * The model's shell waits through `owner` go to the background as they start while `waiting` names a message waiting
 * for the session's next turn boundary, which a foreground wait would otherwise put off.
 */
function yieldingWhileMessagesWait(
	owner: SupervisedCommandOwner,
	waiting: () => C.YieldReason | undefined,
): SupervisedCommandOwner {
	const yieldIfWaiting = (wait: WaitLease) => {
		if (insideScriptAwaitedCall()) return;
		const reason = waiting();
		if (reason !== undefined) owner.supervisor.yieldTaskWait(wait, reason);
	};
	const wait: TaskWait =
		owner.waitForTask ??
		((taskId, budgetMs, onRegistered) => owner.supervisor.waitForTaskId(owner.owner, taskId, budgetMs, onRegistered));
	return {
		...owner,
		observesForeground: (registered) => {
			owner.observesForeground?.(registered);
			yieldIfWaiting(registered);
		},
		waitForTask: (taskId, budgetMs, onRegistered) =>
			wait(taskId, budgetMs, (registered) => {
				onRegistered?.(registered);
				yieldIfWaiting(registered);
			}),
	};
}

/**
 * A subagent session that runs, or runs again, takes the notices of the shells it launched that were kept for it while
 * it could not, as soon as it opens rather than at its first shell call.
 */
export function bindChildTaskNotices(session: AgentSession): void {
	if (!isSubagentChildSession(session) || session._parentCommandTaskOwner === undefined) return;
	if (!session._parentCommandTaskOwner.hasOpenHost()) return;
	try {
		session._getCommandTaskOwner();
	} catch {
		// The launcher's task owner is closed: it keeps nothing for this session.
	}
}

type TaskWait = NonNullable<SupervisedCommandOwner["waitForTask"]>;

function isShellWaitTool(toolName: string): boolean {
	return toolName === "bash" || toolName === "powershell";
}

/** Wait for `taskId` to settle, through the yields of the owner's default budget. Takes no session: it outlives its run. */
async function waitUntilTaskSettles(
	wait: TaskWait,
	taskId: Parameters<TaskWait>[0],
	onRegistered: Parameters<TaskWait>[2],
): ReturnType<TaskWait> {
	for (;;) {
		const observed = await wait(taskId, undefined, onRegistered);
		if (!observed.ok || observed.value.kind !== "yielded" || observed.value.reason !== "elapsed") return observed;
	}
}

/**
 * In a session whose detachable calls may outlive its runs (`detaches`, decided when the owner is resolved), a shell
 * wait without a budget waits until its task settles instead of yielding at the owner's default budget, so the call can
 * detach and the session be released while the task runs. A wait that yields for any other reason, such as a message
 * for the session, still returns. The returned owner holds the owner binding and the flag, never the session: a
 * released child's wait runs on, and must not keep the child's session reachable.
 */
export function waitingUntilSettled(owner: SupervisedCommandOwner, detaches: boolean): SupervisedCommandOwner {
	const wait: TaskWait =
		owner.waitForTask ??
		((taskId, budgetMs, onRegistered) => owner.supervisor.waitForTaskId(owner.owner, taskId, budgetMs, onRegistered));
	return {
		...owner,
		waitForTask: (taskId, budgetMs, onRegistered) =>
			budgetMs !== undefined || !detaches
				? wait(taskId, budgetMs, onRegistered)
				: waitUntilTaskSettles(wait, taskId, onRegistered),
	};
}

/** The kinds of a closing session's tasks, read before its close leaves its owner unreadable (#5079). */
const closingTaskKinds = new WeakMap<AgentSession, ReadonlyMap<string, C.TaskRecord["kind"]>>();

/** This session's background history:// reads and searches, opened on first use; none while it closes or reloads. */
export function _getHistoryTasks(this: AgentSession): HistoryTaskRegistry | undefined {
	if (this._disposed || sessionGenerationClosing.has(this)) return undefined;
	this._historyTasks ??= new HistoryTaskRegistry({
		notify: (message) => this.sendCustomMessage(message, { triggerTurn: true, persistWhenStreaming: true }),
		automaticBudgetMs: () =>
			this._agentTaskHost === undefined ? COMMAND_FOREGROUND_BUDGET_MS : this._agentTaskHost.commandWaitBudgetMs,
		foregroundCalls: () => this._foregroundCalls,
	});
	return this._historyTasks;
}

export async function closeSessionTasks(this: AgentSession): Promise<void> {
	const history = this._historyTasks;
	this._historyTasks = undefined;
	await history?.close();
	this._parentCommandTaskOwner?.unbind(this.sessionManager.getSessionId());
	this._taskAdmission?.seal();
	const host = this._agentTaskHost;
	const watched = host?.watchOwnerTasks();
	if (watched?.ok) {
		closingTaskKinds.set(this, new Map(watched.value.snapshot.tasks.map((task) => [task.ref.taskId, task.kind])));
		watched.value.dispose();
	}
	const closed = await host?.close("session-close");
	// The intents of the tasks the close cancelled are saved before the session's store closes, so the session's next
	// open shows their notices (#5079).
	await this._taskCompletionOutbox?.flush();
	// Whatever that last flush could not save or deliver waits in the store for the next open; no retry or check
	// outlives the close.
	this._taskCompletionOutbox?.close();
	await finishSessionLifecycleCleanClose(this.sessionManager);
	if (closed && !closed.ok) throw host!.closeError("session-close", closed.error);
}

/**
 * A reload keeps this session's task owner: its shells run on and stay waitable and killable by their ids, though nothing
 * launches until the reloaded session opens. `retiring` is its commands that wait for a slot, which the reload stops in
 * its first synchronous step. The session's subagents stop too: quit so they stay resumable, or cancelled when they cannot
 * be. Background history reads end, as they do at close. The notices of the tasks this stops reach the reloaded session.
 */
export async function stopSessionTasksForReload(
	session: AgentSession,
	retiring: Promise<void> | undefined,
): Promise<void> {
	const host = session._agentTaskHost;
	const history = session._historyTasks;
	session._historyTasks = undefined;
	session._parentCommandTaskOwner?.unbind(session.sessionManager.getSessionId());
	// A subagent quits through the extension that launched it, whose input the reload sealed: as its cleanup.
	const runner = session._extensionRunner;
	await Promise.all([retiring, history?.close(), host && runner.runCleanup(() => stopAgentTasksForReload(host))]);
}

async function stopAgentTasksForReload(host: AgentTaskHost): Promise<void> {
	const agents = host
		.taskRecords()
		.filter(
			(task) => task.kind === "agent" && (task.execution.kind === "queued" || task.execution.kind === "running"),
		);
	// Queued ones first, so that stopping one that runs cannot free the place that would start them.
	const queued = agents.filter((task) => task.execution.kind === "queued");
	const running = agents.filter((task) => task.execution.kind !== "queued");
	for (const group of [queued, running])
		await Promise.all(group.map((task) => stopAgentTaskForReload(host, task.ref.taskId)));
}

/**
 * Quits a subagent through the extension that launched it, as Ctrl+X Ctrl+K does, so it stays resumable and its
 * notice names its resume call. One that extension does not quit is cancelled. Resolves once it has settled.
 */
async function stopAgentTaskForReload(host: AgentTaskHost, taskId: C.TaskId): Promise<void> {
	host.noteReloadStop(taskId);
	let quit = false;
	try {
		quit = (await taskResumer(host.ownerBinding.supervisor)?.stop?.(taskId))?.ok === true;
	} catch {
		// It is cancelled below.
	}
	if (!quit) await host.cancelTask(taskId, "owner-close");
	for (;;) {
		const observed = await host.waitForTask(taskId);
		if (!observed.ok || observed.value.kind === "settled") return;
	}
}

/** Main-chat message pause does not stop owned tasks. */
export async function pauseTasks(this: AgentSession): Promise<void> {
	await this.getAgentTaskHost().pauseTasks();
}

export function resumeTasks(this: AgentSession): void {
	this._agentTaskHost?.resumeTasks();
}

export const agentSessionTaskMethods = {
	getAgentTaskHost,
	_getCommandTaskOwner,
	_getHistoryTasks,
	closeSessionTasks,
	pauseTasks,
	resumeTasks,
};
