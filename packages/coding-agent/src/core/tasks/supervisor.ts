import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@bastani/atomic-agent-core";
import type * as native from "@bastani/atomic-natives";
import { createModuleRequire } from "../../utils/module-require.js";
import type { AgentSession, AgentSessionEvent, CompactionReason } from "../agent-session.js";
import type { SessionStats } from "../agent-session-types.js";
import type { MessageRenderer, ToolRenderers } from "../extensions/types.ts";
import { currentResourceAdmission } from "../resource-admission-scope.ts";
import type { ResourceAdmission, ResourcePermit } from "../sdk-types.ts";
import type { SessionManager } from "../session-manager.ts";
import type { SkillCatalog } from "../skill-catalog.ts";
import type { SourceInfo } from "../source-info.ts";
import { TaskCleanupAdmissionTimeoutError, type TaskCleanupFailure } from "./cleanup-error.js";
import { COMMAND_FOREGROUND_BUDGET_MS } from "./command-output.js";
import {
	COMMAND_QUEUE_FULL_MESSAGE,
	type CommandSlotLimits,
	CommandSlotQueue,
	type CommandSlotSettings,
	type QueuedPlace,
	resolveCommandSlotLimits,
} from "./command-slots.ts";
import type { TaskCompletionSource } from "./completion-ordering.js";
import * as C from "./contracts.js";
import { FINISHED_TASK_RETENTION, TaskEvictedError } from "./eviction-error.js";

/** What a task's message channel reported for one message. */
export type TaskMessageDelivery =
	| {
			readonly delivered: true;
			/**
			 * Whether the message started the session's next turn. One that waits in its queue, as in the hold of a turn
			 * Esc paused, leaves an interrupted task interrupted. Absent where the channel does not say.
			 */
			readonly startedTurn?: boolean;
	  }
	| { readonly delivered: false; readonly reason: "refused"; readonly detail?: string }
	/**
	 * The task's execution ended before its session took the message: nothing was delivered, and a task that can be
	 * resumed takes it once it has finished.
	 */
	| { readonly delivered: false; readonly reason: "ended"; readonly detail?: string }
	/** The channel failed after the message may have left, so it may still arrive. */
	| { readonly delivered: false; readonly reason: "lost"; readonly detail?: string }
	| {
			readonly delivered: false;
			readonly reason: "unconfirmed";
			readonly timeoutMs: number;
			readonly elapsedMs: number;
	  };

/**
 * What a chat's usage meter and footer read of a live session: its model, entries, context use and streaming state.
 * A task's transcript offers it while the task runs, so a chat of the task shows them without owning the session.
 */
export type ChatBoxSession = Pick<
	AgentSession,
	| "state"
	| "model"
	| "sessionManager"
	| "getContextUsage"
	| "modelRuntime"
	| "isStreaming"
	| "isCompacting"
	| "compactionStartedAt"
	| "isRetrying"
	| "isWaitingToRetry"
	| "retryAttempt"
	| "retryStatus"
	| "turnStartedAt"
	| "isBashRunning"
> & {
	readonly autoCompactionEnabled?: boolean;
	readonly getToolDefinition?: (toolName: string) => ToolRenderers | undefined;
	readonly extensionRunner?: {
		resolveToolRenderers?: (toolName: string, base: () => ToolRenderers | undefined) => ToolRenderers | undefined;
		getMessageRenderer?: (customType: string) => MessageRenderer | undefined;
	};
};

/** Messages a live session holds back until its turn ends. */
export interface QueuedTaskMessages {
	readonly steering: readonly string[];
	readonly followUp: readonly string[];
}

/**
 * How a message typed into a chat waits while the session's turn runs, as in the main chat: a steer is delivered at
 * the next turn boundary (after the current assistant message and its tool results), before any follow-up; a
 * follow-up is delivered once the agent would otherwise stop. One message per boundary, in the order typed.
 */
export type TaskMessageLane = "steer" | "followUp";

/** What a chat of a task completes and expands: its session's working directory and skills. */
export interface TaskTranscriptCommands {
	/** The working directory `@` and path completions resolve against. */
	readonly cwd: string;
	/** The skills `/skill:<name>` names, as the task's session resolves them. */
	readonly skills: SkillCatalog;
	/** Whether the session's settings offer its skills as commands. */
	readonly skillCommandsEnabled: boolean;
	/** The session's prompt templates, which `/<name>` expands. */
	readonly promptTemplates?: readonly TaskSlashCommand[];
	/** The session's extension commands, as `/<name>` runs them. */
	readonly extensionCommands?: readonly TaskSlashCommand[];
}

/** A slash command a task's session runs: its name as typed after `/`, and where it comes from. */
export interface TaskSlashCommand {
	readonly name: string;
	readonly description?: string;
	readonly sourceInfo?: SourceInfo;
}

/** A finished task's history as {@link TaskTranscriptSource.loadHistory} reads it. */
export type TaskTranscriptHistory =
	| { readonly entries: ReturnType<SessionManager["getEntries"]>; readonly unavailable?: undefined }
	| {
			/** The task's own prompt and answer, which its transcript kept in memory. */
			readonly entries: ReturnType<SessionManager["getEntries"]>;
			/** Why its saved history could not be read, as a task view shows it. */
			readonly unavailable: string;
	  };

export type TaskTranscriptSource = Pick<SessionManager, "getSessionId" | "getEntries"> & {
	/**
	 * A finished task's history, read from its session store when asked: such a transcript keeps none of it in memory,
	 * and its `getEntries()` is empty. Absent where `getEntries()` holds the history (#5186).
	 */
	loadHistory?(): Promise<TaskTranscriptHistory>;
	/** Saved history, without hydrating the task's session. Its cursors fence the generation and original watermark. */
	readHistory?: SessionManager["readHistory"];
	readHistoryChunks?: SessionManager["readHistoryChunks"];
	/**
	 * The task's own prompt and answer, as its run left them when it ended: what its completion notice shows, and what is
	 * shown if its saved session disappears. Its history read later may hold what a later run of the same session wrote.
	 */
	getFallbackEntries?: TaskTranscriptSource["getEntries"];
	/**
	 * The last entry the task's own run wrote, once that run has ended. A later run of the same session writes after it,
	 * so what a view shows of this task's own history, its completion card and its detail, stops there; `loadHistory`
	 * already ends there. A session that no longer holds the entry is read to its end. Absent while the run goes on.
	 */
	readonly ownThroughId?: string;

	/** Cursor leading from the live context to its preceding saved branch. */
	getEarlierCursor?(): string | undefined;
	/** Where the session stored a retained entry, while it is in memory. */
	getEntrySeq?(id: string): number | undefined;
	/** The save receipt of a message the session emitted: where it was stored. Absent while the message is unsaved. */
	entryReceipt?(message: AgentMessage): { readonly seq: number } | undefined;
	/** The file the session is kept in, when it has its own. */
	getSessionFile?(): string | undefined;
	/** The session's commands now; a settled transcript keeps those it had when it settled. */
	commands?(): TaskTranscriptCommands;
	/** The live session's usage and footer data; absent from a transcript that has settled or been released. */
	readonly chatSession?: ChatBoxSession;
	readonly finalUsage?: {
		readonly stats: SessionStats;
		readonly autoCompactEnabled: boolean;
		readonly usingSubscription: boolean;
	};
	/** Whether the session is part-way through a turn, for a viewer that missed `agent_start`. */
	isRunning?(): boolean;
	/**
	 * Interrupts the session's current turn, as Esc does in a chat. The task keeps running: it waits for its next
	 * message instead of ending. Absent where the task's turn cannot be interrupted from a view.
	 */
	interruptTurn?(): Promise<void>;
	/**
	 * Pauses the session's current turn, as Esc does in its chat: the messages typed into the chat that are still
	 * queued come back, in order, for its editor; the turn ends as {@link interruptTurn} ends it; and the task stays
	 * running, paused, until its next message (the user's or another agent's) continues it. Anything else queued waits
	 * for that message. `warning` says why the pause would not survive a restart, when it would not. Absent where the
	 * task's turn cannot be paused from a view.
	 */
	pauseTurn?(): Promise<QueuedTaskMessages & { readonly warning?: string }>;
	/**
	 * Continues a task {@link pauseTurn} paused, as the user's send does: once its paused run has settled its queue is
	 * released, without starting a turn, so the message sent next starts it. A no-op on a task that is not paused.
	 */
	resumeTurn?(): Promise<void>;
	/** Whether the task is paused ({@link pauseTurn}) and waits for the user to continue it. */
	turnPaused?(): boolean;
	/** The messages queued for the session now, for a viewer that missed their `queue_update`. */
	getQueuedMessages?(): QueuedTaskMessages;
	readonly completionSource?: TaskCompletionSource;
	/** Viewer-only subscription; updates never publish task lifecycle events. */
	subscribe?(listener: (event: AgentSessionEvent) => void): () => void;
	getStreamingMessage?(): AgentMessage | undefined;
	/** Why the task's session is compacting now, for a viewer that missed `compaction_start`. */
	getCompactionReason?(): CompactionReason | undefined;
	/**
	 * Gives `text` to the task's own session as the user typed it into its chat, exactly as the main chat gives typed
	 * text to its session: while a turn runs it waits in the session's native queue on `lane` (a `queue_update` lists
	 * it, {@link getQueuedMessages} reads it, {@link clearQueue} takes it back); an idle session, such as one whose turn
	 * was interrupted, takes it as its next prompt. The model receives the raw text, never an Intercom envelope.
	 * Resolves once the session accepted it (queued, started or handled), not when it is delivered. Absent where the
	 * task's session cannot take typed messages.
	 */
	queueMessage?(text: string, lane: TaskMessageLane): Promise<TaskMessageDelivery>;
	/**
	 * Takes back every message waiting in the session's queue, in order, for its chat's editor (Alt+Up, Esc). Nothing
	 * taken back is delivered.
	 */
	clearQueue?(): Promise<QueuedTaskMessages>;
	/**
	 * Delivers `text` to the task through its Intercom target, as a message from another agent. A chat of the task
	 * uses {@link queueMessage}; this stays for agent-to-agent messages.
	 */
	sendMessage?(text: string): Promise<TaskMessageDelivery>;
};

export const DEFAULT_AGENT_WAIT_BUDGET_MS = 30000;

/**
 * The automatic foreground budget an owner gives a wait that names none: a command's (bash's default 10s) or an
 * agent's. `undefined` waits until the work settles.
 */
export function automaticWaitBudgetMs(
	configuration: C.TaskWaitConfiguration | undefined,
	command: boolean,
): number | undefined {
	if (configuration?.kind === "until-settled") return undefined;
	return command
		? (configuration?.commandBudgetMs ?? COMMAND_FOREGROUND_BUDGET_MS)
		: (configuration?.agentBudgetMs ?? DEFAULT_AGENT_WAIT_BUDGET_MS);
}
/**
 * How long a command's process admission waits while the owner's own commands hold process permits for cleanup that
 * is not confirmed, before it fails with a `TaskCleanupAdmissionTimeoutError`. A quarantined command keeps its permit
 * until its cleanup is confirmed or the owner closes. Waiting on capacity held only by live work has no added bound.
 */
export const QUARANTINED_ADMISSION_WAIT_MS = 5_000;
/** These objects are live authority, not DTOs, restart tokens or model arguments. */
class Capability {
	#live = true;
	toJSON(): never {
		throw new TypeError(`Task capability is not serializable (${this.#live ? "live" : "closed"})`);
	}
}
class HostCapability extends Capability {
	readonly kind = "host";
}
class OwnerCapability extends Capability {
	readonly kind = "owner";
}
class TaskCapability extends Capability {
	readonly kind = "task";
}
class WaitCapability extends Capability {
	readonly kind = "wait";
}
class SubscriptionCapability extends Capability {
	readonly kind = "subscription";
}
class StdinCapability extends Capability {
	readonly kind = "stdin";
}
export type StdinLease = StdinCapability;
export type HostSession = HostCapability;
export type OwnerLease = OwnerCapability;
export type TaskLease = TaskCapability;
export type WaitLease = WaitCapability;
export type SubscriptionLease = SubscriptionCapability;

export type FakeRunnerContext = {
	ref: C.NativeTaskRef;
	signal: AbortSignal;
	/** The runner chose its outcome. Late stops no longer change it while its directory is released. */
	markFinishing?(outcome: C.TaskResult | { rejected: unknown }, released: Promise<void>): Promise<void> | undefined;
	/** Session, output and recovery journal drained; the remaining sweep belongs to the batch. */
	handoffDirectory?(): void;
	reportActivity(report: C.ActivityReport): C.Result<C.ReportReceipt, C.ReportError>;
	/** Bind existing child history while holding the admitted runner authority. */
	bindTranscript(session: TaskTranscriptSource): void;
	/** Record (or, with `undefined`, remove) one extension status written by the task's own session. */
	setExtensionStatus(statusKey: string, text: string | undefined): void;
	/** Drop every status the task's session set: its session ended or was replaced. */
	clearExtensionStatuses(): void;
};
/** Independent cleanup evidence: an outcome alone never proves resource release. */
export type FakeExecution = {
	result: Promise<C.TaskResult>;
	cleanup: Promise<C.Cleanup>;
	elapsedSpan?: C.TaskElapsedSpan;
};
/**
 * Who asks an owner to run a command: the session that owns it, or a subagent child that runs its shells in its
 * parent's owner.
 */
export type CommandLaunchOrigin = "owner" | "subagent-child";
export type TrustedTaskHost = {
	scope: C.OwnerScope;
	/** Owner-host observation settings; never an execution deadline. */
	tasks?: { wait?: C.TaskWaitConfiguration };
	/** The existing host/tool refusal throws here, before native admission. */
	authorizeCommandLaunch?(intent: C.CommandIntent, origin: CommandLaunchOrigin): void;
	authorizeLaunch(intent: C.AgentIntent): void;
	resourceAdmission?: ResourceAdmission;
	/** Internal host/test configuration only; never tool input or user settings. */
	commandResources?: Pick<native.CommandResourceOptions, "terminationGraceMs">;
	/** `timing` is the host's own record of the task: how long a command ran, from its launch to its settlement. */
	onTaskSettled?(ref: C.NativeTaskRef, receipt: C.SettlementReceipt, timing?: C.SettlementTiming): void;
	/** Save a managed runner's recovery intent without delivering its notice in this process. */
	onTaskFinishing?(
		ref: C.NativeTaskRef,
		receipt: C.SettlementReceipt,
		released: Promise<void>,
	): Promise<void> | undefined;
	/** Once per task whose result settled before its process cleanup was confirmed; that cleanup continues. */
	onTaskCleanupQuarantined?(ref: C.NativeTaskRef, resources: readonly C.ResourceFailure[]): void;
	/** Heartbeat cadence for a launch that names none, fixed on its record at admission; omitted, none is recorded. */
	defaultHeartbeatMs?(): number | undefined;
	/** The session's shell-command slot settings, read whenever slots are handed out; omitted, the machine's limit. */
	commandSlots?(): CommandSlotSettings | undefined;
	createRunner(context: FakeRunnerContext, intent: C.AgentIntent): FakeExecution;
};
type HeldPermit = { readonly admission: ResourceAdmission; readonly release: ResourcePermit };
type HostState = { native: native.HostSession; binding: TrustedTaskHost };
/**
 * A command start remembered for its operation: its launch, and its task once it started. The owner keeps a successful
 * start until its task is evicted.
 */
type CommandStart = {
	readonly intent: C.CommandIntent;
	readonly result: Promise<C.Result<TaskLease, C.StartFailure>>;
	task?: TaskLease;
};
/**
 * A command launch still waiting on its native start. The start returns only after it spawned the command, which can
 * exit, and the owner's drain see it settled, before the launch registers its task. The launch holds that settlement
 * and reports it once it has registered the task or failed to, so the host can resolve each task it is told settled.
 */
type SettledRecordSummary = { readonly kind: C.TaskRecord["kind"]; readonly wasBackground: boolean };
type CommandLaunch = {
	settled?: { readonly ref: C.NativeTaskRef; readonly receipt: native.SettlementReceipt } & SettledRecordSummary;
};
/**
 * A command launch's claim on a shell-command slot, from its launch until its command ends. A claim that got no slot
 * at launch waits in its session's queue with its command admitted but not started (`deferred`); the slot it gets
 * later starts it. A claim holds its slot only while its command starts (see `endCommandStart`), so commands that run
 * for good (dev servers, watchers) never keep a queued command from starting.
 */
type SlotClaim = {
	readonly state: OwnerState;
	readonly operation: C.OperationId;
	/** The session the command runs for: the subagent that launched it, or the owner's own session. */
	readonly session: string;
	/**
	 * What a queued command's start needs from its launching call: the admission scope, which is gone once a slot frees,
	 * and the call's signal. Dropped once the command starts or the claim ends, so a running command keeps no part of the
	 * session that launched it reachable.
	 */
	launch?: { readonly admission: ResourceAdmission | undefined; readonly signal: AbortSignal | undefined };
	/** Waiting in its session's queue, holding a slot, or done with either. */
	phase: "waiting" | "slotted" | "ended";
	/** Admitted without starting: it got no slot at launch. */
	deferred: boolean;
	/** A deferred command's start was asked for once its slot and its task were both there. */
	released: boolean;
	/**
	 * Its command was let go to run: the native start of a launch that got a slot at once was asked for, or a deferred
	 * command was released to its worker. Its process can appear a moment later, with no further decision; a reload
	 * after this lets it run.
	 */
	started: boolean;
	/** The owner's session reloaded before this command started: it never starts (see `retireUnstartedCommands`). */
	retired: boolean;
	/** Its command has started (first output, or its start hold ran out) and gave its slot back while it runs on. */
	startEnded: boolean;
	/** How its start is watched while it holds its slot once let go to run (see `watchCommandStarts`). */
	startWatch?: CommandStartWatch;
	/** It has no terminal, so its input ends as it starts (see `#endInput`). */
	readonly pipe: boolean;
	task?: TaskLease;
	/** Starts a deferred command, through the supervisor that launched it. */
	readonly start: () => void;
};
type OwnerState = {
	id: C.OwnerId;
	native: native.OwnerLease;
	host: HostState;
	tasks: Map<C.TaskId, TaskLease>;
	watches: Set<TaskSubscription>;
	/** The owner's records as {@link TaskSupervisor.taskRecords} last drained them; created on first use. */
	recordIndex?: { readonly lease: native.SubscriptionLease; snapshot: C.OwnerSnapshot; timed?: TimedRecords };
	settledTasks: Set<C.TaskId>;
	quarantinedTasks: Set<C.TaskId>;
	commandAdmissions: Set<Promise<void>>;
	closing: AbortController;
	permits: Map<C.TaskId, HeldPermit>;
	unconfirmedCleanups: Map<C.TaskId, C.ResourceFailure[]>;
	admissionWatchers: Set<() => void>;
	directoryHandoffs?: Set<() => void>;
	releases: Set<Promise<void>>;
	releaseFailures: Error[];
	commandStarts: Map<C.OperationId, CommandStart>;
	/** Command launches waiting on their native start, by operation. */
	commandLaunches: Map<C.OperationId, CommandLaunch>;
	/** Shell-command slot claims of the owner's launches, by operation, until their commands end. */
	slotClaims: Map<C.OperationId, SlotClaim>;
	launches: LaunchMetadata;
};
type TaskState = {
	native: native.TaskLease;
	owner: OwnerState;
	ref: C.NativeTaskRef;
	operation: C.OperationId;
	controller: AbortController;
	finishing?: boolean;
	directoryOnly?: boolean;
	kind?: "command";
	/** A command without a terminal: it takes no input (see `#endInput`). */
	pipe?: true;
	execution?: Promise<C.Result<C.Cleanup, C.ReportError>>;
	transcript?: TaskTranscriptSource;

	inherited?: { readonly throughId: string | null };
	/** Extension `setStatus` writes of the task's own session; they never reach the host's footer. */
	statuses: Map<string, string>;
	statusListeners: Set<() => void>;
};
type WaitState = {
	native: native.WaitLease;
	outcome: Promise<C.Result<C.WaitOutcome, C.WaitError>>;
	/** The waited task's owner's metadata, which its settled outcome names. */
	launches: LaunchMetadata;
};

// Native supervisors share one actor per environment; their JS continuations must too.
const environment = {
	hosts: new WeakMap<HostSession, HostState>(),
	owners: new WeakMap<OwnerLease, OwnerState>(),
	tasks: new WeakMap<TaskLease, TaskState>(),
	inputs: new WeakMap<StdinLease, { native: native.StdinLease; taskId: C.TaskId }>(),
	waits: new WeakMap<WaitLease, WaitState>(),
	waitRegistry: new Map<C.WaitId, WaitLease>(),
	ownerIds: new Map<C.OwnerId, OwnerLease>(),
	/** Every open owner, whose host's settings set the shell-command slot limits. */
	openOwners: new Set<OwnerState>(),
	/** What each owner capability made by `deriveOwnerLease` checks before every use. */
	ownerChecks: new WeakMap<OwnerLease, () => void>(),
	/** How to end each observation of its owner opened through an owner capability made by `deriveOwnerLease`. */
	derivedObservations: new WeakMap<OwnerLease, Set<() => void>>(),
	/** The derived owner capability each capability `deriveOwnerLease` made from one was derived from. */
	derivedParents: new WeakMap<OwnerLease, OwnerLease>(),
	/** One set of shell-command slots for the whole process: every owner's and every subagent's shells. */
	commandSlots: new CommandSlotQueue<SlotClaim>(commandSlotLimits),
};

/** The limits in force now: the smallest any open owner's host sets, else this machine's. */
function commandSlotLimits(): CommandSlotLimits {
	const settings: CommandSlotSettings[] = [];
	for (const owner of environment.openOwners) {
		const value = owner.host.binding.commandSlots?.();
		if (value) settings.push(value);
	}
	return resolveCommandSlotLimits(settings);
}

/** Hands slots to the claims that got them: each starts its command once its task is admitted. */
function grantCommandSlots(claims: readonly SlotClaim[], launching?: SlotClaim): void {
	for (const claim of claims) {
		claim.phase = "slotted";
		if (claim === launching) {
			claim.deferred = false;
			claim.launch = undefined;
		} else if (claim.task && !claim.released) claim.start();
	}
}

/**
 * The claim's command ended, its launch failed, or it was cancelled while waiting: it leaves its queue, or gives its
 * slot to the next launch that waits unless it gave it back when it started. Ending a claim twice changes nothing.
 */
function endCommandClaim(claim: SlotClaim): void {
	if (claim.phase === "ended") return;
	startingClaims.delete(claim);
	const holding = claim.phase === "slotted" && !claim.startEnded;
	if (claim.phase === "waiting") environment.commandSlots.cancel(claim);
	claim.phase = "ended";
	claim.launch = undefined;
	claim.task = undefined;
	if (claim.state.slotClaims.get(claim.operation) === claim) claim.state.slotClaims.delete(claim.operation);
	if (holding) grantCommandSlots(environment.commandSlots.release(claim.session));
}

/**
 * The claim's command has started: it gives its slot to the next launch that waits, and runs on without one. Slots
 * bound how many commands start at once, the costly part, never how many run, so a queued command always starts.
 */
function endCommandStart(claim: SlotClaim): void {
	startingClaims.delete(claim);
	if (claim.phase !== "slotted" || claim.startEnded) return;
	claim.startEnded = true;
	grantCommandSlots(environment.commandSlots.release(claim.session));
}

/** How a command let go to run is watched for its start: when its hold runs out, and whether it printed yet. */
type CommandStartWatch = {
	/** When, by `performance.now()`, its start hold runs out. */
	readonly holdEndsAt: number;
	/** Resolves true once the command printed, or can no longer be read (it is gone). */
	readonly printed: () => Promise<boolean>;
	/** A read is under way: the next one waits for it, and the hold runs out whatever it does. */
	reading: boolean;
};

/** Claims whose commands were let go to run and still hold their slots while they start. */
const startingClaims = new Set<SlotClaim>();
/** The one timer that watches every starting command, armed only while a launch waits for a slot. */
let startWatcher: ReturnType<typeof setInterval> | undefined;

/**
 * A slot a starting command holds matters only to a launch that waits for one: while some launch waits, one timer
 * looks at every starting command each {@link COMMAND_START_POLL_MS}, and gives a command's slot back at its first
 * output or once its start hold ran out, whatever its reads do. While none waits, nothing is watched or timed.
 */
function watchCommandStarts(): void {
	if (startWatcher === undefined) {
		if (startingClaims.size === 0 || environment.commandSlots.waiting === 0) return;
		startWatcher = setInterval(watchCommandStarts, COMMAND_START_POLL_MS);
		startWatcher.unref?.();
	}
	const now = performance.now();
	for (const claim of [...startingClaims]) {
		const watch = claim.startWatch;
		if (watch === undefined || claim.phase !== "slotted" || claim.startEnded || now >= watch.holdEndsAt) {
			endCommandStart(claim);
			continue;
		}
		if (watch.reading) continue;
		watch.reading = true;
		watch.printed().then(
			(printed) => {
				watch.reading = false;
				if (printed) endCommandStart(claim);
			},
			() => {
				watch.reading = false;
			},
		);
	}
	if (startingClaims.size === 0 || environment.commandSlots.waiting === 0) {
		clearInterval(startWatcher);
		startWatcher = undefined;
	}
}

/**
 * How often a starting command is looked at for its first output while a launch waits: one read of a byte each time,
 * for at most the start hold, so a burst of launches costs a bounded number of reads.
 */
const COMMAND_START_POLL_MS = 100;
/**
 * The longest a command holds its slot once it was let go to run, when it shows no output first, by default: as long
 * as a foreground wait for a command takes to yield by default.
 */
export const COMMAND_START_HOLD_MS = COMMAND_FOREGROUND_BUDGET_MS;

/**
 * How long a command of the owner `state` holds its slot once let go to run, when it shows no output first: as long
 * as a foreground wait for a command of its host takes to yield, or {@link COMMAND_START_HOLD_MS} for a host whose
 * waits never yield (`until-settled`) or whose wait is no finite, non-negative number.
 */
function commandStartHoldMs(state: OwnerState): number {
	const waitMs = automaticWaitBudgetMs(state.host.binding.tasks?.wait, true);
	// A wait that is not a number of milliseconds (NaN, Infinity, negative) would never end the hold: the default does.
	return waitMs !== undefined && Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : COMMAND_START_HOLD_MS;
}

/**
 * Hands out the slots the limits in force leave free. A launch and a command's end do so already; this covers the
 * limits rising while nothing launches or ends: an open owner whose settings set the smallest limit closed, or a
 * session's settings changed.
 */
export function dispatchCommandSlots(): void {
	grantCommandSlots(environment.commandSlots.dispatch());
}

/** Why a launch that the owning session's reload overtook started nothing. */
const RELOADED_BEFORE_START = "the session reloaded before this command started; run it again once the reload is done";

/** Why a command without a terminal takes no input. */
const PIPE_COMMAND_INPUT =
	"this command has no terminal, so its input ended when it started; run it with pty: true to type into it";

/** How often a started command is looked at for its process group, which a permit binds. */
const PROCESS_GROUP_POLL_MS = 10;

/**
 * Ends the claims of the owner's commands that stopped, among the `records` a drain looked at, and of those whose task is
 * `gone`. One cancelled while it waited leaves its queue; one that held a slot gives it to the next launch that waits. A
 * command that is stopping already leaves its place, as one that settled does. A closing owner's claims all end: nothing
 * of it starts again.
 */
function reconcileCommandSlots(
	state: OwnerState,
	closed: boolean,
	records: Iterable<C.TaskRecord>,
	gone: (taskId: C.TaskId) => boolean,
): void {
	if (closed && environment.openOwners.delete(state)) dispatchCommandSlots();
	if (state.slotClaims.size === 0) return;
	for (const record of records) {
		if (record.kind !== "command") continue;
		const claim = state.slotClaims.get(record.launchOperationId);
		if (claim && record.execution.kind !== "queued" && record.execution.kind !== "running") endCommandClaim(claim);
	}
	for (const claim of [...state.slotClaims.values()]) {
		const taskId = claim.task && environment.tasks.get(claim.task)?.ref.taskId;
		if (closed || (taskId !== undefined && gone(taskId))) endCommandClaim(claim);
	}
}

/** Reads only history bound by the admitted runner, never a caller-selected session. */
export function taskTranscriptSource(
	task: TaskLease,
): C.Result<
	{ session: TaskTranscriptSource; taskId: C.TaskId; inheritedThroughId?: string },
	C.Failure<"UnknownTask" | "TranscriptUnavailable">
> {
	const state = environment.tasks.get(task);
	if (!state) return { ok: false, error: { code: "UnknownTask", message: "Unknown task" } };
	if (!state.transcript)
		return { ok: false, error: { code: "TranscriptUnavailable", message: "Transcript unavailable" } };
	return {
		ok: true,
		value: {
			session: state.transcript,
			taskId: state.ref.taskId,
			...(typeof state.inherited?.throughId === "string" ? { inheritedThroughId: state.inherited.throughId } : {}),
		},
	};
}

const NO_STATUSES: ReadonlyMap<string, string> = new Map();
const transcriptBindListeners = new WeakMap<TaskSupervisor, Set<(taskId: C.TaskId) => void>>();

/** Viewer-only: runs `listener` whenever any task owned by `supervisor` binds a live transcript session. */
export function watchTaskTranscriptBindings(
	supervisor: TaskSupervisor,
	listener: (taskId: C.TaskId) => void,
): () => void {
	if (supervisor == null || typeof supervisor !== "object") return () => {};
	let listeners = transcriptBindListeners.get(supervisor);
	if (listeners === undefined) {
		listeners = new Set();
		transcriptBindListeners.set(supervisor, listeners);
	}
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function notifyTranscriptBindListeners(supervisor: TaskSupervisor, taskId: C.TaskId): void {
	const listeners = transcriptBindListeners.get(supervisor);
	if (listeners === undefined || listeners.size === 0) return;
	for (const listener of [...listeners]) {
		try {
			listener(taskId);
		} catch {
			// A viewer's update failure must not break transcript binding.
		}
	}
}

/** Extension statuses written by this task's own session, by status key; empty once it ends. */
export function taskExtensionStatuses(task: TaskLease): ReadonlyMap<string, string> {
	return environment.tasks.get(task)?.statuses ?? NO_STATUSES;
}

/** Viewer-only: runs `listener` whenever the task's extension statuses change. */
export function watchTaskExtensionStatuses(task: TaskLease, listener: () => void): () => void {
	const listeners = environment.tasks.get(task)?.statusListeners;
	listeners?.add(listener);
	return () => {
		listeners?.delete(listener);
	};
}

function notifyStatusListeners(state: TaskState): void {
	for (const listener of [...state.statusListeners]) {
		try {
			listener();
		} catch {
			// A viewer's repaint failure must not break the extension's status write.
		}
	}
}

function setTaskStatus(state: TaskState, statusKey: string, text: string | undefined): void {
	if (text === undefined) {
		if (!state.statuses.delete(statusKey)) return;
	} else {
		if (state.statuses.get(statusKey) === text) return;
		state.statuses.set(statusKey, text);
	}
	notifyStatusListeners(state);
}

function clearTaskStatuses(state: TaskState): void {
	if (state.statuses.size === 0) return;
	state.statuses.clear();
	notifyStatusListeners(state);
}

function entriesAfterInherited(
	entries: ReturnType<TaskTranscriptSource["getEntries"]>,
	inherited: TaskState["inherited"],
): ReturnType<TaskTranscriptSource["getEntries"]> {
	const throughId = inherited?.throughId;
	if (throughId === undefined || throughId === null) return entries;
	const index = entries.findLastIndex((entry) => entry.id === throughId);
	return index < 0 ? [] : entries.slice(index + 1);
}

/** History the runner produced; a forked child's inherited parent entries are excluded. */
export function taskOwnTranscriptEntries(task: TaskLease): ReturnType<TaskTranscriptSource["getEntries"]> | undefined {
	const state = environment.tasks.get(task);
	const entries = state?.transcript?.getEntries();
	return entries === undefined ? undefined : entriesAfterInherited(entries, state?.inherited);
}

/** {@link taskOwnTranscriptEntries}, read from the task's session store when its transcript keeps none in memory. */
export async function loadTaskOwnTranscriptHistory(task: TaskLease): Promise<TaskTranscriptHistory | undefined> {
	const state = environment.tasks.get(task);
	const source = state?.transcript;
	if (!state || !source) return undefined;
	if (!source.loadHistory) return { entries: entriesAfterInherited(source.getEntries(), state.inherited) };
	const history = await source.loadHistory();
	// What a transcript keeps when its saved history is gone is the task's own entries only.
	return history.unavailable === undefined
		? { entries: entriesAfterInherited(history.entries, state.inherited) }
		: { entries: history.entries, unavailable: history.unavailable };
}

export async function loadTaskOwnTranscriptEntries(
	task: TaskLease,
): Promise<ReturnType<TaskTranscriptSource["getEntries"]> | undefined> {
	return (await loadTaskOwnTranscriptHistory(task))?.entries;
}

/** Promise rejections, setup throws and consumer exceptions may be arbitrary JavaScript values. */
function rejectionMessage<T>(reason: T): string {
	try {
		const message = reason instanceof Error ? reason.message : reason;
		return typeof message === "string" ? message : String(message);
	} catch {
		return "Unprintable JavaScript rejection";
	}
}
function mapped<T, U, Code extends string>(
	result: C.Result<T, native.TaskFailure>,
	convert: (value: T) => U,
	codes: readonly Code[],
): C.Result<U, C.Failure<Code>> {
	if (result.ok) return { ok: true, value: convert(result.value) };
	const code = codes.find((candidate) => candidate === result.error.code);
	if (!code) throw new Error(`Unexpected native task refusal: ${result.error.code}: ${result.error.message}`);
	return { ok: false, error: { code, message: result.error.message } };
}
/** A refusal of a task its owner evicted carries the {@link TaskEvictedError} message, hint included. */
function explainEviction<T, Code extends string>(
	result: C.Result<T, C.Failure<Code>>,
	taskId: string,
): C.Result<T, C.Failure<Code>> {
	if (result.ok || result.error.code !== "TaskEvicted") return result;
	return { ok: false, error: { code: result.error.code, message: new TaskEvictedError({ taskId }).message } };
}
const ownerErrors = ["ScopeMismatch", "EnvironmentClosing"] as const;
const startErrors = [
	"OwnerClosing",
	"UnknownAgent",
	"InvalidCwd",
	"DepthExceeded",
	"CapacityExhausted",
	"DispatchGuardBusy",
	"OperationConflict",
	"RunnerUnavailable",
	"SpawnFailed",
	"ContainmentUnavailable",
] as const;
const waitErrors = [
	"UnknownTask",
	"TaskEvicted",
	"OwnerClosed",
	"EnvironmentClosing",
	"ScopeMismatch",
	"ObserverCancelled",
] as const;
const reportErrors = ["StaleAttempt", "OwnerClosing", "TaskTerminal", "ReportConflict"] as const;
const settlementErrors = ["UnknownTask", "TaskEvicted", "TaskNotSettled"] as const;
const watchErrors = ["OwnerClosed", "StaleGeneration", "EnvironmentClosing"] as const;
function reference(value: native.NativeTaskRef): C.NativeTaskRef {
	return {
		ownerId: value.ownerId as C.OwnerId,
		taskId: value.taskId as C.TaskId,
		attemptId: value.attemptId as C.AttemptId,
		generation: value.generation as C.Generation,
	};
}
function cursor(value: native.Cursor): C.Cursor {
	return { generation: value.generation as C.Generation, sequence: value.sequence as C.Sequence };
}
function output(value: native.OutputRef): C.OutputRef {
	return {
		ownerId: value.ownerId as C.OwnerId,
		taskId: value.taskId as C.TaskId,
		artifactId: value.artifactId,
		byteCount: value.byteCount,
		omittedRanges: value.omittedRanges.map(({ start, end }) => ({ start, end })),
	};
}
/**
 * A native result in the facade's terms. A cancelled one names, besides its cause, the close of its owner that ended it
 * or the execution timeout that stopped it, which the native result does not carry (#4639).
 */
function taskResult(value: native.TaskResult, taskId: string, launches: LaunchMetadata): C.TaskResult {
	switch (value.kind) {
		case "completed":
			return {
				kind: value.kind,
				output: output(value.output),
				...(value.exitCode === undefined ? {} : { exitCode: value.exitCode }),
				...(value.endedProcesses === undefined
					? {}
					: { endedProcesses: { count: value.endedProcesses.count, names: [...value.endedProcesses.names] } }),
			};
		case "failed":
			return {
				kind: value.kind,
				code: value.code,
				message: value.message,
				...(value.output === undefined ? {} : { output: output(value.output) }),
				...(value.exitCode === undefined ? {} : { exitCode: value.exitCode }),
			};
		case "cancelled": {
			const ownerClose = value.cause === "owner-close" ? launches.ownerClose : undefined;
			const executionTimeoutMs =
				value.cause === "execution-timeout" ? launches.executionTimeouts.get(taskId) : undefined;
			const released = value.cause === "pause" ? launches.releases.get(taskId) : undefined;
			const reload = (value.cause === "owner-close" || value.cause === "quit") && launches.reloadStops.has(taskId);
			return {
				kind: value.kind,
				cause: value.cause,
				...(value.output === undefined ? {} : { output: output(value.output) }),
				...(ownerClose === undefined ? {} : { ownerClose }),
				...(executionTimeoutMs === undefined ? {} : { executionTimeoutMs }),
				...(released === undefined ? {} : { released }),
				...(reload ? { reload: true as const } : {}),
			};
		}
	}
}
function execution(value: native.Execution, taskId: string, launches: LaunchMetadata): C.Execution {
	return value.kind === "settled" ? { kind: "settled", result: taskResult(value.result, taskId, launches) } : value;
}
function observation(value: native.HostObservation): C.HostObservation {
	if (value.kind === "foreground") return { kind: value.kind, waitId: value.waitId as C.WaitId };
	if (value.kind === "none" && (value.reason === "task-settled" || value.reason === "owner-closing"))
		return { kind: value.kind, reason: value.reason };
	const reasons = [
		"explicit",
		"default-background",
		"elapsed",
		"intercom-coordination",
		"input-needed",
		"not-observed",
		"observer-cancelled",
	] as const;
	const reason = reasons.find((reason) => reason === value.reason);
	if (value.kind === "background" && reason) return { kind: value.kind, reason };
	throw new Error("Invalid native host observation");
}
type LaunchHeartbeat = { heartbeatMs: number; taskId?: C.TaskId };
/**
 * Immutable launch metadata an owner's task records carry; native records own lifecycle and mutable execution
 * metadata. It belongs to the owner and goes with it (#4451): an eviction or a failed launch forgets its entries, and a
 * closed owner forgets them all.
 */
export type LaunchMetadata = {
	/** Routing provenance, by task id. */
	/** The model each launch asked for, by task id. */
	readonly requestedModels: Map<string, string>;
	/**
	 * Heartbeat cadences, by launch operation rather than task id: a command's record can be observed before its
	 * native start resolves, and it must already carry its cadence.
	 */
	readonly launchHeartbeats: Map<string, LaunchHeartbeat>;
	/** Execution timeouts of commands, by task id: a command its timeout stops names it (#4639). */
	readonly executionTimeouts: Map<string, number>;
	/** What each agent released while it waited waits on, by task id: it is released, not paused (#5031). */
	readonly releases: Map<string, C.TaskReleased>;
	/** The tasks a reload of the owner's session stopped, by task id: their notices say so. */
	readonly reloadStops: Set<string>;
	/**
	 * The session that launched each command in a shared owner, by launch operation: a command can settle, and be
	 * reported, before its native start resolves, and it must already name that session.
	 */
	readonly launchers: Map<string, string>;
	/** When each command was launched, by launch operation: its completion notice says how long it ran. */
	readonly launchedAt: Map<string, number>;
	/** The active span each dispatched subagent owns, including its endpoint once it stops. */
	readonly agentSpans: Map<string, C.TaskElapsedSpan>;
	/** Counts registered spans, so that a read looks again at records that had none. */
	spanRevision: number;
	/** The close that ended the owner, which every task that close cancelled names (#4639). Kept past the close. */
	ownerClose?: C.OwnerCloseCause;
};
/** Record a launch's cadence before native admission; returns the entry this launch must forget if it fails. */
function rememberLaunchHeartbeat(launches: LaunchMetadata, operation: C.OperationId, heartbeatMs?: number) {
	// A replayed operation keeps the cadence of the launch that admitted it.
	if (heartbeatMs === undefined || launches.launchHeartbeats.has(operation)) return undefined;
	const provisional: LaunchHeartbeat = { heartbeatMs };
	launches.launchHeartbeats.set(operation, provisional);
	return provisional;
}
function claimLaunchHeartbeat(
	launches: LaunchMetadata,
	operation: C.OperationId,
	taskId: C.TaskId,
	heartbeatMs?: number,
) {
	if (heartbeatMs === undefined) launches.launchHeartbeats.delete(operation);
	else launches.launchHeartbeats.set(operation, { heartbeatMs, taskId });
}
function timedRecord(task: C.TaskRecord, launches: LaunchMetadata, sample = false): C.TaskRecord {
	const span =
		task.kind === "agent" && task.execution.kind !== "queued" ? launches.agentSpans.get(task.ref.taskId) : undefined;
	return span === undefined
		? task
		: {
				...task,
				elapsedSpan: { ...span },
				metrics: {
					...task.metrics,
					elapsedMs: sample || span.endedAt !== undefined ? C.spanElapsedMs(span) : (task.metrics?.elapsedMs ?? 0),
				},
			};
}
/** An owner's records as its last read returned them: a record whose span may still run is read again at each read. */
type TimedRecords = {
	readonly snapshot: C.OwnerSnapshot;
	readonly revision: number;
	/** The positions of the records whose span may still be running. */
	readonly live: readonly number[];
	tasks: readonly C.TaskRecord[];
	at: number;
	/** Each live record's span as that read saw it: the span, its dispatch and its end. */
	spans: readonly (C.TaskElapsedSpan | number | undefined)[];
};
/** Whether a read reads this record's span again: it may still run, and the record or its task has one. */
function readsSpan(task: C.TaskRecord, launches: LaunchMetadata): boolean {
	return (
		task.kind === "agent" &&
		task.execution.kind !== "queued" &&
		task.elapsedSpan?.endedAt === undefined &&
		(task.elapsedSpan !== undefined || launches.agentSpans.has(task.ref.taskId))
	);
}
/**
 * The records with every running span read now. While no span runs and nothing changed, a read returns the same array
 * as the last one, and the same records.
 */
function timedRecords(
	snapshot: C.OwnerSnapshot,
	launches: LaunchMetadata,
	last: TimedRecords | undefined,
): TimedRecords {
	if (last?.snapshot !== snapshot || last.revision !== launches.spanRevision) {
		const live: number[] = [];
		snapshot.tasks.forEach((task, at) => {
			if (readsSpan(task, launches)) live.push(at);
		});
		last = { snapshot, revision: launches.spanRevision, live, tasks: snapshot.tasks, at: Number.NaN, spans: [] };
	}
	if (last.live.length === 0) return last;
	const now = Date.now();
	let changed = false;
	let running = false;
	for (let k = 0; k < last.live.length; k++) {
		const span = launches.agentSpans.get(snapshot.tasks[last.live[k]!]!.ref.taskId);
		if (span !== undefined && span.endedAt === undefined) running = true;
		if (
			last.spans[3 * k] !== span ||
			last.spans[3 * k + 1] !== span?.dispatchedAt ||
			last.spans[3 * k + 2] !== span?.endedAt
		)
			changed = true;
	}
	if (!changed && (!running || last.at === now)) return last;
	const tasks = [...snapshot.tasks];
	const spans: (C.TaskElapsedSpan | number | undefined)[] = [];
	for (const at of last.live) {
		const span = launches.agentSpans.get(snapshot.tasks[at]!.ref.taskId);
		spans.push(span, span?.dispatchedAt, span?.endedAt);
		tasks[at] = timedRecord(snapshot.tasks[at]!, launches, true);
	}
	return { snapshot, revision: last.revision, live: last.live, tasks, at: now, spans };
}
function record(value: native.TaskRecord, launches: LaunchMetadata): C.TaskRecord {
	if (value.kind !== "agent" && value.kind !== "command") throw new Error(`Invalid native task kind: ${value.kind}`);
	const requestedModel = launches.requestedModels.get(value.ref.taskId);
	const heartbeatMs = launches.launchHeartbeats.get(value.launchOperationId)?.heartbeatMs;
	const launchedBy = launches.launchers.get(value.launchOperationId);
	const task: C.TaskRecord = {
		ref: reference(value.ref),
		launchOperationId: value.launchOperationId as C.OperationId,
		...(value.parentTaskId === undefined ? {} : { parentTaskId: value.parentTaskId as C.TaskId }),
		...(launchedBy === undefined ? {} : { launchedBy }),
		...(value.launchGroupId === undefined ? {} : { launchGroupId: value.launchGroupId }),
		launchOrdinal: value.launchOrdinal,
		kind: value.kind,
		title: value.title,
		...(value.agentName === undefined ? {} : { agentName: value.agentName }),
		...(value.model === undefined ? {} : { model: value.model }),
		...(value.thinking === undefined ? {} : { thinking: value.thinking }),
		...(requestedModel === undefined ? {} : { requestedModel }),
		...(heartbeatMs === undefined ? {} : { heartbeatMs }),
		execution: execution(value.execution, value.ref.taskId, launches),
		observation: observation(value.observation),
		...(value.wasBackground === undefined ? {} : { wasBackground: value.wasBackground }),
		attention: value.attention.kind === "input-needed" ? promptAttention(value.attention) : value.attention,
		cleanup: value.cleanup,
		...(value.currentAction === undefined
			? {}
			: { currentAction: { tool: value.currentAction.tool, text: value.currentAction.text } }),
		...(value.metrics === undefined
			? {}
			: {
					metrics: {
						...(value.metrics.elapsedMs === undefined ? {} : { elapsedMs: value.metrics.elapsedMs }),
						...(value.metrics.toolCount === undefined ? {} : { toolCount: value.metrics.toolCount }),
						...(value.metrics.tokenCount === undefined ? {} : { tokenCount: value.metrics.tokenCount }),
					},
				}),
		output: output(value.output),
	};
	return timedRecord(task, launches);
}
function snapshot(value: native.OwnerSnapshot, launches: LaunchMetadata): C.OwnerSnapshot {
	if (value.state !== "open" && value.state !== "closing" && value.state !== "closed")
		throw new Error(`Invalid native owner state: ${value.state}`);
	return {
		ownerId: value.ownerId as C.OwnerId,
		scope: { kind: "session", sessionId: value.scope.sessionId },
		generation: value.generation as C.Generation,
		state: value.state,
		tasks: value.tasks.map((task) => record(task, launches)),
		cursor: cursor(value.cursor),
	};
}
function promptAttention(
	value: Extract<native.Attention, { kind: "input-needed" }>,
): Extract<C.Attention, { kind: "input-needed" }> {
	const { sessionId, promptId } = value.route;
	return { ...value, route: { sessionId, promptId } };
}
function activity(value: native.ActivityReport): C.ActivityReport {
	if (value.change.kind === "attention-set") {
		const attention = value.change.attention;
		if (attention.kind === "none") throw new Error("Native attention-set cannot clear attention");
		return {
			reportId: value.reportId,
			change: {
				kind: "attention-set",
				attention: attention.kind === "input-needed" ? promptAttention(attention) : attention,
			},
		};
	}
	// Native tagged variants are owned wire data; only attention-set has a wider generated declaration.
	return value as C.ActivityReport;
}
function payload(value: native.TaskEvent, launches: LaunchMetadata): C.TaskEvent {
	switch (value.kind) {
		case "task-admitted":
			return { kind: value.kind, task: record(value.task, launches) };
		case "task-started":
			return { kind: value.kind, ref: reference(value.ref) };
		case "wait-started": {
			if (value.observer !== "sdk" && value.observer !== "host") throw new Error("Invalid native observer");
			return {
				kind: value.kind,
				ref: reference(value.ref),
				waitId: value.waitId as C.WaitId,
				observer: value.observer,
			};
		}
		case "wait-yielded":
			return { kind: value.kind, ref: reference(value.ref), waitId: value.waitId as C.WaitId, reason: value.reason };
		case "host-observation-changed":
			return { kind: value.kind, ref: reference(value.ref), observation: observation(value.observation) };
		case "task-activity":
			return { kind: value.kind, ref: reference(value.ref), activity: activity(value.activity) };
		case "task-cancelling":
			return { kind: value.kind, ref: reference(value.ref), cause: value.cause };
		case "task-settled":
			return {
				kind: value.kind,
				ref: reference(value.ref),
				result: taskResult(value.result, value.ref.taskId, launches),
				completionId: value.completionId,
			};
		case "cleanup-changed":
			return { kind: value.kind, ref: reference(value.ref), cleanup: value.cleanup };
		case "task-evicted":
			return { kind: value.kind, ref: reference(value.ref) };
		case "owner-closing":
		case "owner-closed":
			return { kind: value.kind };
	}
}
function event(value: native.NativeEvent, launches: LaunchMetadata): C.NativeEvent {
	if (value.schemaVersion !== 1) throw new Error("Unsupported native task event schema");
	return {
		schemaVersion: 1,
		cursor: cursor(value.cursor),
		ownerId: value.ownerId as C.OwnerId,
		...(value.taskId === undefined ? {} : { taskId: value.taskId as C.TaskId }),
		payload: payload(value.payload, launches),
	};
}
function waitOutcome(value: native.WaitOutcome, launches: LaunchMetadata): C.WaitOutcome {
	return value.kind === "settled"
		? { kind: value.kind, taskId: value.taskId as C.TaskId, result: taskResult(value.result, value.taskId, launches) }
		: { kind: value.kind, taskId: value.taskId as C.TaskId, waitId: value.waitId as C.WaitId, reason: value.reason };
}
function cancelReceipt(value: native.CancelReceipt, launches: LaunchMetadata): C.CancelReceipt {
	if (
		value.decision !== "already-settled" &&
		value.decision !== "already-finishing" &&
		value.decision !== "cancellation-requested"
	)
		throw new Error("Invalid cancellation decision");
	return {
		taskId: value.taskId as C.TaskId,
		decision: value.decision,
		execution: execution(value.execution, value.taskId, launches),
		cleanup: value.cleanup,
	};
}

function reportReceipt(value: native.ReportReceipt): C.ReportReceipt {
	if (value.disposition !== "accepted" && value.disposition !== "duplicate")
		throw new Error("Invalid report disposition");
	return { reportId: value.reportId, cursor: cursor(value.cursor), disposition: value.disposition };
}
/**
 * Where each task's record sits in a projection's task list. A drain that applies events to a list hands the map on to
 * the list it makes, so the next drain finds its tasks without searching or indexing every record again (#7111). Only
 * the newest list of a line of drains has a map; a list that dropped evicted records builds one when it is first used.
 */
const listPositions = new WeakMap<readonly C.TaskRecord[], Map<string, number>>();

function positionsOf(tasks: readonly C.TaskRecord[]): Map<string, number> {
	let positions = listPositions.get(tasks);
	if (positions === undefined) {
		positions = new Map();
		for (let at = 0; at < tasks.length; at++) positions.set(tasks[at]!.ref.taskId, at);
		listPositions.set(tasks, positions);
	}
	return positions;
}

/**
 * The records of a projection that a drain's events name, and those of `pending`, or every record when the events
 * change the whole owner.
 */
function recordsTouched(
	projection: C.OwnerSnapshot,
	events: readonly C.NativeEvent[],
	pending: ReadonlySet<string>,
): readonly C.TaskRecord[] {
	const ids = new Set<string>(pending);
	for (const { payload } of events) {
		if (payload.kind === "owner-closing" || payload.kind === "owner-closed") return projection.tasks;
		ids.add(payload.kind === "task-admitted" ? payload.task.ref.taskId : payload.ref.taskId);
	}
	const positions = positionsOf(projection.tasks);
	const records: C.TaskRecord[] = [];
	for (const id of ids) {
		const at = positions.get(id);
		const record = at === undefined ? undefined : projection.tasks[at];
		if (record?.ref.taskId === id) records.push(record);
	}
	return records;
}

/**
 * Projection only: native ordering remains the sole lifecycle authority. Applies the events of one drain past the
 * projection's cursor to one copy of its task list, finding each task through the list's positions, so a drain costs
 * one pass over the records however many events it carries (#7111).
 */
function applyEvents(
	current: C.OwnerSnapshot,
	events: readonly C.NativeEvent[],
	launches: LaunchMetadata,
): C.OwnerSnapshot {
	let state = current.state;
	let last = current.cursor;
	let tasks: (C.TaskRecord | undefined)[] | undefined;
	let positions: Map<string, number> | undefined;
	let evicted = false;
	for (const value of events) {
		if (BigInt(value.cursor.sequence) <= BigInt(last.sequence)) continue;
		last = value.cursor;
		tasks ??= [...current.tasks];
		const list = tasks;
		const change = value.payload;
		if (change.kind === "owner-closing") {
			state = "closing";
			for (let at = 0; at < list.length; at++) {
				const task = list[at];
				if (task !== undefined && task.execution.kind !== "settled")
					list[at] = { ...task, attention: { kind: "none" } };
			}
			continue;
		}
		if (change.kind === "owner-closed") {
			state = "closed";
			continue;
		}
		// The list starts as a copy of the current one, so the current list's positions hold for it. They are taken
		// from that list, which builds its own again if it is ever used, as a drain that fails midway leaves it.
		if (positions === undefined) {
			positions = positionsOf(current.tasks);
			listPositions.delete(current.tasks);
		}
		if (change.kind === "task-admitted") {
			list.push(change.task);
			positions.set(change.task.ref.taskId, list.length - 1);
			continue;
		}
		const index = positions.get(change.ref.taskId) ?? -1;
		if (index < 0) throw new Error("Native delta references a task absent from its snapshot");
		if (change.kind === "task-evicted") {
			// Removed once, after the whole drain: positions stay valid meanwhile.
			list[index] = undefined;
			positions?.delete(change.ref.taskId);
			evicted = true;
			continue;
		}
		const task: C.TaskRecord = { ...list[index]! };
		switch (change.kind) {
			case "task-started":
				task.execution = { kind: "running" };
				break;
			case "host-observation-changed":
				task.observation = change.observation;
				if (change.observation.kind === "background" && change.observation.reason !== "not-observed")
					task.wasBackground = true;
				break;
			case "task-cancelling":
				task.execution = { kind: "cancelling", cause: change.cause };
				break;
			case "task-settled":
				task.execution = { kind: "settled", result: change.result };
				task.attention = { kind: "none" };
				if (change.result.output !== undefined) task.output = change.result.output;
				break;
			case "cleanup-changed":
				task.cleanup = change.cleanup;
				break;
			case "task-activity": {
				const activity = change.activity.change;
				switch (activity.kind) {
					case "action":
						task.currentAction = { tool: activity.tool, text: activity.text };
						if (task.attention.kind === "no-recent-activity") task.attention = { kind: "none" };
						break;
					case "model":
						task.model = activity.model;
						task.thinking = activity.thinking;
						break;
					case "metrics":
						task.metrics = {
							...task.metrics,
							...(activity.elapsedMs === undefined ? {} : { elapsedMs: activity.elapsedMs }),
							...(activity.toolCount === undefined ? {} : { toolCount: activity.toolCount }),
							...(activity.tokenCount === undefined ? {} : { tokenCount: activity.tokenCount }),
						};
						break;
					case "attention-set":
						task.attention = activity.attention;
						break;
					case "attention-clear":
						if (task.attention.kind === "input-needed" && task.attention.requestId === activity.requestId)
							task.attention = { kind: "none" };
						break;
					case "output":
						break;
				}
				break;
			}
			case "wait-started":
			case "wait-yielded":
				break;
		}
		list[index] = timedRecord(task, launches);
	}
	if (tasks === undefined) return current;
	const next = evicted ? tasks.filter((task): task is C.TaskRecord => task !== undefined) : (tasks as C.TaskRecord[]);
	// The map now describes the new list.
	if (positions !== undefined && !evicted) listPositions.set(next, positions);
	return { ...current, state, cursor: last, tasks: next };
}
/**
 * Every quarantined cleanup a drain shows, in its events first: a quarantine confirmed again before the drain is gone
 * from the projection, which still carries the quarantines a journal reset left without events.
 */
export function quarantinedCleanups(
	projection: C.OwnerSnapshot,
	events: readonly C.NativeEvent[],
): Array<{ ref: C.NativeTaskRef; resources: C.ResourceFailure[] }> {
	return [
		...events.flatMap((event) =>
			event.payload.kind === "cleanup-changed" ? [{ ref: event.payload.ref, cleanup: event.payload.cleanup }] : [],
		),
		...projection.tasks.map((task) => ({ ref: task.ref, cleanup: task.cleanup })),
	].flatMap(({ ref, cleanup }) => (cleanup.kind === "quarantined" ? [{ ref, resources: cleanup.resources }] : []));
}
/** Finished records a projection holds, as the native retention counts them: settled, with cleanup reaped. */
function finishedRecords(projection: C.OwnerSnapshot): number {
	return projection.tasks.filter((task) => task.execution.kind === "settled" && task.cleanup.kind === "reaped").length;
}
/**
 * How often a subscription drains on a timer when its native supervisor lacks `watchOwnerTaskChanges`, as one loaded
 * before an in-place update: its wakes miss events the bounded journal already dropped.
 */
const RECONCILE_INTERVAL_MS = 25;
/**
 * How often a subscription opened with `watchOwnerTaskChanges` asks its native supervisor whether a drain would deliver
 * anything, behind the native wake that already reports every change of its owner (#7133). Asking reads no event, and
 * a drain runs only on news.
 */
const NEWS_CHECK_INTERVAL_MS = 1_000;
/**
 * The least time between two drains a wake starts. Each drain that finds events copies the owner's task list and runs
 * every consumer's reconciliation over it, so under a swarm's steady stream of events a drain per wake cost the engine
 * thread in proportion to tasks times events (#7111); spaced drains take the events in batches instead. At 50 ms, the
 * drains of 100 busy subagents' owners still took a tenth of the engine thread, mostly in what each drain costs however
 * few events it carries; a lone event after a quiet spell still drains at once.
 */
const WAKE_DRAIN_SPACING_MS = 200;
/** How often an owner's own reconciliation looks at every record, besides the records each drain's events name. */
const FULL_RECONCILE_INTERVAL_MS = 1_000;
/**
 * Makes the next drain of `lease` reset after its host could not apply a drain, as a wake whose callback threw does.
 * A native module loaded before an in-place update may lack the mark: its subscription then misses those events.
 */
function markDrainUnapplied(actor: native.TaskSupervisor, lease: native.SubscriptionLease): void {
	(actor as Partial<Pick<native.TaskSupervisor, "markSubscriptionFailed">>).markSubscriptionFailed?.call(actor, lease);
}
export class TaskSubscription {
	#native: native.TaskSupervisor;
	#lease: native.SubscriptionLease;
	#launches: LaunchMetadata;
	#resource = new AsyncResource("TaskSubscription");
	/** The subscription's one timer: its periodic check, or the drain a wake asked for until that drain has run. */
	#timer?: ReturnType<typeof setTimeout>;
	/** A drain a wake asked for is held until {@link WAKE_DRAIN_SPACING_MS} after the last drain. */
	#wakeScheduled = false;
	#lastDrainAt = Number.NEGATIVE_INFINITY;
	#queue: C.NativeEvent[] = [];
	/**
	 * The events the last drain that had any left queued for the reader. A reader that has not taken the events of the
	 * drain before it either is reset at the next drain with events, so the queue never holds more than two drains'
	 * events, and each is no more than the native journal held. A whole drain still reaches a reader that keeps
	 * reading, however many events it carries: a drain spaced by {@link WAKE_DRAIN_SPACING_MS} can take hundreds at
	 * once, as when an owner evicts many finished tasks together (#7111).
	 */
	#queuedByLastDrain = 0;
	#epoch = 0;
	#next?: (value: IteratorResult<C.NativeEvent>) => void;
	#disposed = false;
	#snapshot: C.OwnerSnapshot;
	#cursor: C.Cursor;
	/**
	 * Reconciliation supplements the RFC snapshot/cursor/iterable contract with the events it applied. `reset` is true
	 * when the drain replaced the snapshot, whose changes then have no events.
	 */
	onReconcile: (snapshot: C.OwnerSnapshot, events: readonly C.NativeEvent[], reset?: boolean) => void = () => {};
	#onDispose: () => void;
	/** Whether native wakes report every change of the owner, as `watchOwnerTaskChanges` does. */
	#wakesOnEveryChange: boolean;
	#failure?: Error;
	readonly events: AsyncIterable<C.NativeEvent>;
	readonly lease: SubscriptionLease = new SubscriptionCapability();

	constructor(
		actor: native.TaskSupervisor,
		initial: native.NativeTaskSubscription,
		launches: LaunchMetadata,
		onDispose: () => void,
		wakesOnEveryChange = false,
	) {
		Object.freeze(this.lease);
		this.#native = actor;
		this.#lease = initial.lease;
		this.#launches = launches;
		this.#snapshot = snapshot(initial.snapshot, launches);
		this.#cursor = cursor(initial.cursor);
		this.#onDispose = onDispose;
		this.#wakesOnEveryChange = wakesOnEveryChange;
		this.events = {
			[Symbol.asyncIterator]: () => {
				const epoch = this.#epoch;
				return {
					next: () => {
						if (epoch !== this.#epoch) return Promise.resolve({ done: true, value: undefined });
						const value = this.#queue.shift();
						if (value) return Promise.resolve({ done: false, value });
						if (this.#disposed) return Promise.resolve({ done: true, value: undefined });
						if (this.#next) return Promise.reject(new Error("Only one pending subscription read is supported"));
						return new Promise((resolve) => {
							this.#next = resolve;
						});
					},
					return: async () => {
						if (epoch === this.#epoch) this.dispose();
						return { done: true, value: undefined };
					},
				};
			},
		};
		this.#arm();
	}
	get snapshot(): C.OwnerSnapshot {
		return this.#snapshot;
	}
	get cursor(): C.Cursor {
		return this.#cursor;
	}
	/** Consumer exceptions are observable without breaking the native wake or fallback poll. */
	get failure(): Error | undefined {
		return this.#failure;
	}
	/** It was disposed: its events have ended, and its snapshot no longer changes. */
	get disposed(): boolean {
		return this.#disposed;
	}
	/** Callback payloads are authentic hints, or none when the journal already dropped the event; only the journal/snapshot is authoritative. */
	wake(_hint: native.NativeEvent | null): void {
		if (this.#disposed || this.#wakeScheduled) return;
		const wait = this.#lastDrainAt + WAKE_DRAIN_SPACING_MS - performance.now();
		if (wait <= 0) {
			this.#resource.runInAsyncScope(() => this.drain());
			return;
		}
		// The held drain takes the periodic check's place, so a subscription never holds more than one timer.
		this.#wakeScheduled = true;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#wakeScheduled = false;
			try {
				this.#resource.runInAsyncScope(() => this.drain());
			} finally {
				// Also after a drain that threw: the periodic check is the subscription's only timer.
				this.#arm();
			}
		}, wait);
		this.#timer.unref();
	}
	#arm(): void {
		if (this.#disposed || this.#timer) return;
		const checks = this.#wakesOnEveryChange;
		this.#timer = setTimeout(
			() => {
				this.#timer = undefined;
				this.#resource.runInAsyncScope(() => {
					try {
						if (!checks) return this.drain();
						const news = this.#native.ownerTasksChanged(this.#lease);
						// A refusal is the drain's to report.
						if (!news.ok || news.value) this.drain();
					} catch (error) {
						// As a wake's: the drain made its next drain reset, and the checks go on.
						this.#failure = new Error(rejectionMessage(error));
					}
				});
				this.#arm();
			},
			checks ? NEWS_CHECK_INTERVAL_MS : RECONCILE_INTERVAL_MS,
		);
		this.#timer.unref();
	}
	drain(): void {
		if (this.#disposed) return;
		this.#lastDrainAt = performance.now();
		const drained = this.#native.drainOwnerTasks(this.#lease);
		if (!drained.ok) {
			this.dispose();
			return;
		}
		let events: C.NativeEvent[];
		try {
			events = drained.value.events.map((value) => event(value, this.#launches));
			const base = drained.value.snapshot ? snapshot(drained.value.snapshot, this.#launches) : this.#snapshot;
			const applied = applyEvents(base, events, this.#launches);
			this.#cursor = cursor(drained.value.cursor);
			this.#snapshot = { ...applied, cursor: this.#cursor };
		} catch (error) {
			// The native drain already moved past these events, so only a reset can bring them back (#7133).
			markDrainUnapplied(this.#native, this.#lease);
			throw error;
		}
		// The reader takes the oldest events first: more queued than the last drain left means some are older still.
		const overflow = events.length > 0 && this.#queue.length > this.#queuedByLastDrain;
		const reset = drained.value.reset || overflow;
		if (reset) {
			this.#queue = [];
			this.#queuedByLastDrain = 0;
			this.#epoch++;
			// End the old iterator only after publishing the authoritative snapshot/cursor.
			// A new iterator on the same iterable observes subsequent authentic deltas.
			this.#next?.({ done: true, value: undefined });
			this.#next = undefined;
		}
		if (drained.value.snapshot || events.length) {
			try {
				this.#resource.runInAsyncScope(
					this.onReconcile,
					undefined,
					this.#snapshot,
					events,
					drained.value.snapshot !== undefined,
				);
			} catch (error) {
				this.#failure = new Error(rejectionMessage(error));
			}
		}
		if (this.#disposed) return;
		if (!reset && events.length > 0) {
			const queued = this.#queue.length;
			for (const value of events) {
				if (this.#next) {
					const next = this.#next;
					this.#next = undefined;
					next({ done: false, value });
				} else this.#queue.push(value);
			}
			this.#queuedByLastDrain = this.#queue.length - queued;
		}
		// A closed owner may still keep settlements beyond the retention until its host trims it: stop once the
		// trimmed set has arrived (#4385).
		if (this.#snapshot.state === "closed" && finishedRecords(this.#snapshot) <= FINISHED_TASK_RETENTION)
			this.dispose(false);
	}
	dispose(clear = true): void {
		if (this.#disposed) return;
		this.#disposed = true;
		if (this.#timer) clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#native.disposeSubscription(this.#lease);
		if (clear) this.#queue = [];
		this.#next?.({ done: true, value: undefined });
		this.#next = undefined;
		this.#resource.emitDestroy();
		this.#onDispose();
	}
}

/** Test-only: how many entries an owner's host keeps per task, its launch metadata included (#4385, #4451). */
export function taskHostStateSizesForTesting(owner: OwnerLease) {
	const state = environment.owners.get(owner);
	if (!state) throw new TypeError("Foreign owner capability");
	return {
		tasks: state.tasks.size,
		settledTasks: state.settledTasks.size,
		quarantinedTasks: state.quarantinedTasks.size,
		unconfirmedCleanups: state.unconfirmedCleanups.size,
		permits: state.permits.size,
		commandStarts: state.commandStarts.size,
		slotClaims: state.slotClaims.size,
		requestedModels: state.launches.requestedModels.size,
		launchHeartbeats: state.launches.launchHeartbeats.size,
		executionTimeouts: state.launches.executionTimeouts.size,
		releases: state.launches.releases.size,
		reloadStops: state.launches.reloadStops.size,
		launchers: state.launches.launchers.size,
		launchedAt: state.launches.launchedAt.size,
	};
}

/**
 * The async context of this module's load, outside every task. The record index's subscription lives as long as its
 * owner; made in a task's context, it would keep that task's launch reachable for as long (#4326).
 */
const outsideAnyTask = AsyncLocalStorage.snapshot();

/** The record index reads its subscription when asked; a change needs no wake. */
function ignoreWake(): void {}

/** The native binding, once a supervisor has loaded it. */
let nativeBinding: typeof native | undefined;

function createNativeSupervisor(): native.TaskSupervisor {
	// Keep loading separate from `new`: type-assertion erasure in the build
	// must not move construction onto createModuleRequire instead of the class.
	const binding = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as typeof native;
	nativeBinding = binding;
	return new binding.TaskSupervisor();
}

/**
 * Ends every supervised shell's whole process tree at once, for a host about to exit without closing its task owners,
 * as a crash does (#5057). Does nothing before any supervisor exists, so a crash handler can always call it.
 */
export function killSupervisedProcessTrees(): void {
	nativeBinding?.killSupervisedProcessTrees();
}

export class TaskSupervisor {
	#native = createNativeSupervisor();
	#hosts = environment.hosts;
	#owners = environment.owners;
	#tasks = environment.tasks;
	#waits = environment.waits;
	#waitRegistry = environment.waitRegistry;
	#ownerIds = environment.ownerIds;
	bindHostSession(binding: TrustedTaskHost): HostSession {
		const host = new HostCapability();
		Object.freeze(host);
		this.#hosts.set(host, { native: this.#native.bindHostSession(binding.scope), binding });
		return host;
	}
	/**
	 * Another capability for the same owner that runs `check` before every use and throws what it throws, for a holder
	 * whose authority can end before the owner does. One derived from a derived capability is no stronger than it: its
	 * parent's check runs first, and what it opens ends with what its parent opened.
	 */
	deriveOwnerLease(owner: OwnerLease, check: () => void): OwnerLease {
		const state = this.#owner(owner);
		const derived = new OwnerCapability();
		Object.freeze(derived);
		this.#owners.set(derived, state);
		const parentCheck = environment.ownerChecks.get(owner);
		environment.ownerChecks.set(
			derived,
			parentCheck
				? () => {
						parentCheck();
						check();
					}
				: check,
		);
		if (environment.derivedObservations.has(owner)) environment.derivedParents.set(derived, owner);
		environment.derivedObservations.set(derived, new Set());
		return derived;
	}
	/**
	 * Ends the observations of its owner opened through `derived`, a capability `deriveOwnerLease` made, or through one
	 * derived from it: their task watches and directory-handoff listeners. The owner and what its other capabilities
	 * opened go on.
	 */
	endObservations(derived: OwnerLease): void {
		for (const end of [...(environment.derivedObservations.get(derived) ?? [])]) end();
	}
	/** Keeps `end` to run should the observation `owner` opens be ended through it or its ancestors; returns what forgets it. */
	#observedThrough(owner: OwnerLease, end: () => void): () => void {
		const held: Set<() => void>[] = [];
		for (let lease: OwnerLease | undefined = owner; lease; lease = environment.derivedParents.get(lease)) {
			const observations = environment.derivedObservations.get(lease);
			if (!observations) break;
			observations.add(end);
			held.push(observations);
		}
		return () => {
			for (const observations of held) observations.delete(end);
		};
	}
	openTaskOwner(host: HostSession, scope: C.OwnerScope): C.Result<OwnerLease, C.OwnerError> {
		const state = this.#host(host);
		return mapped(
			this.#native.openTaskOwner(state.native, scope),
			(lease) => {
				const probe = this.#native.watchOwnerTasks(lease, (_hint) => {});
				if (!probe.ok) throw new Error(probe.error.message);
				const id = probe.value.snapshot.ownerId as C.OwnerId;
				this.#native.disposeSubscription(probe.value.lease);
				const existing = this.#ownerIds.get(id);
				if (existing) return existing;
				const owner = new OwnerCapability();
				Object.freeze(owner);
				const ownerState: OwnerState = {
					id,
					native: lease,
					host: state,
					tasks: new Map(),
					watches: new Set(),
					settledTasks: new Set(),
					quarantinedTasks: new Set(),
					commandAdmissions: new Set(),
					closing: new AbortController(),
					permits: new Map(),
					unconfirmedCleanups: new Map(),
					admissionWatchers: new Set(),
					releases: new Set(),
					releaseFailures: [],
					commandStarts: new Map(),
					commandLaunches: new Map(),
					slotClaims: new Map(),
					launches: {
						requestedModels: new Map(),
						launchHeartbeats: new Map(),
						executionTimeouts: new Map(),
						releases: new Map(),
						reloadStops: new Set(),
						launchers: new Map(),
						launchedAt: new Map(),
						agentSpans: new Map(),
						spanRevision: 0,
					},
				};
				this.#owners.set(owner, ownerState);
				this.#ownerIds.set(id, owner);
				environment.openOwners.add(ownerState);
				const watched = this.watchOwnerTasks(owner);
				if (!watched.ok) throw new Error(watched.error.message);
				// A drain looks at the records its events name, and at every record when the drain reset the snapshot, the
				// owner is closing, or a second has passed since the last full look (#7111).
				let fullAt = Number.NEGATIVE_INFINITY;
				// Settled tasks whose notice a drain could not give yet, looked at again by every later drain.
				const unnoticed = new Set<string>();
				watched.value.onReconcile = (projection, events, reset = true) => {
					if (projection.state === "closed") this.#ownerIds.delete(projection.ownerId);
					const now = performance.now();
					const full = reset || projection.state !== "open" || now - fullAt >= FULL_RECONCILE_INTERVAL_MS;
					if (full) fullAt = now;
					const records = full ? projection.tasks : recordsTouched(projection, events, unnoticed);
					if (full) unnoticed.clear();
					for (const record of records) {
						const cause =
							record.execution.kind === "cancelling"
								? record.execution.cause
								: projection.state !== "open" && record.cleanup.kind !== "reaped"
									? "owner-close"
									: undefined;
						if (!cause) continue;
						const task = this.#owner(owner).tasks.get(record.ref.taskId);
						if (task) this.#task(task).controller.abort(cause);
					}
					let failure: Error | undefined;
					for (const record of records) {
						if (record.cleanup.kind === "reaped") this.#releasePermit(ownerState, record.ref.taskId);
						if (record.cleanup.kind === "quarantined" || record.cleanup.kind === "failed")
							ownerState.unconfirmedCleanups.set(record.ref.taskId, record.cleanup.resources);
						else ownerState.unconfirmedCleanups.delete(record.ref.taskId);
					}
					// The tasks the owner no longer keeps: all of them a full look misses, or those the events say it evicted.
					let gone: (taskId: C.TaskId) => boolean;
					if (full) {
						const retained = new Set(projection.tasks.map((record) => record.ref.taskId));
						for (const [taskId, task] of [...ownerState.tasks])
							if (!retained.has(taskId)) this.#forgetEvictedTask(ownerState, taskId, task);
						gone = (taskId) => !retained.has(taskId);
					} else {
						const evicted = new Set<C.TaskId>();
						for (const { payload } of events) {
							if (payload.kind !== "task-evicted") continue;
							evicted.add(payload.ref.taskId);
							const task = ownerState.tasks.get(payload.ref.taskId);
							if (task) this.#forgetEvictedTask(ownerState, payload.ref.taskId, task);
						}
						gone = (taskId) => evicted.has(taskId);
					}
					reconcileCommandSlots(ownerState, projection.state === "closed", records, gone);
					this.#notifyAdmissionWatchers(ownerState);
					for (const { ref, resources } of quarantinedCleanups({ ...projection, tasks: [...records] }, events)) {
						if (ownerState.quarantinedTasks.has(ref.taskId)) continue;
						ownerState.quarantinedTasks.add(ref.taskId);
						try {
							state.binding.onTaskCleanupQuarantined?.(ref, resources);
						} catch (error) {
							failure ??= new Error(rejectionMessage(error));
						}
					}
					for (const record of records) {
						const taskId = record.ref.taskId;
						if (record.execution.kind !== "settled" || ownerState.settledTasks.has(taskId)) {
							unnoticed.delete(taskId);
							continue;
						}
						if (!state.binding.onTaskSettled) {
							unnoticed.add(taskId);
							continue;
						}
						try {
							// Cancellation settles at cleanup (or while queued), without a runner outcome.
							// Recover its authentic receipt even when the bounded journal has reset.
							const task = this.#native.lookupTask(lease, record.ref.taskId);
							if (!task.ok) throw new Error(task.error.message);
							const settled = this.#native.taskSettlement(task.value);
							if (!settled.ok) throw new Error(settled.error.message);
							// A command that exited before its launch registered it is reported by that launch. A closing owner
							// reports every settlement it drains.
							const settledRecord: SettledRecordSummary = {
								kind: record.kind,
								wasBackground: record.wasBackground === true,
							};
							const launch = ownerState.commandLaunches.get(record.launchOperationId);
							if (
								launch !== undefined &&
								!ownerState.tasks.has(record.ref.taskId) &&
								!ownerState.closing.signal.aborted
							) {
								launch.settled = { ref: record.ref, receipt: settled.value, ...settledRecord };
								unnoticed.delete(taskId);
								continue;
							}
							this.#notifyTaskSettled(
								ownerState,
								record.ref,
								settled.value,
								record.launchOperationId,
								settledRecord,
							);
							unnoticed.delete(taskId);
						} catch (error) {
							unnoticed.add(taskId);
							failure ??= new Error(rejectionMessage(error));
						}
					}
					if (failure) throw failure;
				};
				watched.value.onReconcile(watched.value.snapshot, []);
				return owner;
			},
			ownerErrors,
		);
	}
	/** The native supervisor evicted this finished task (#4385): keep none of its host state either. */
	#forgetEvictedTask(state: OwnerState, taskId: C.TaskId, task: TaskLease): void {
		const { operation } = this.#task(task);
		state.tasks.delete(taskId);
		state.settledTasks.delete(taskId);
		state.quarantinedTasks.delete(taskId);
		state.launches.requestedModels.delete(taskId);
		if (state.launches.launchHeartbeats.get(operation)?.taskId === taskId)
			state.launches.launchHeartbeats.delete(operation);
		state.launches.executionTimeouts.delete(taskId);
		state.launches.releases.delete(taskId);
		state.launches.reloadStops.delete(taskId);
		state.launches.launchers.delete(operation);
		state.launches.launchedAt.delete(operation);
		state.launches.agentSpans.delete(taskId);
		if (state.commandStarts.get(operation)?.task === task) state.commandStarts.delete(operation);
	}
	#evicted(task: TaskLease): boolean {
		const ref = this.#native.taskReference(this.#task(task).native);
		return !ref.ok && ref.error.code === "TaskEvicted";
	}
	#releasePermit(state: OwnerState, taskId: C.TaskId): void {
		const held = state.permits.get(taskId);
		if (!held) return;
		state.permits.delete(taskId);
		const release = held.release;
		const pending: Promise<void> = release()
			.catch((error) => {
				state.releaseFailures.push(new Error(rejectionMessage(error)));
			})
			.finally(() => state.releases.delete(pending));
		state.releases.add(pending);
		this.#notifyAdmissionWatchers(state);
	}
	#notifyAdmissionWatchers(state: OwnerState): void {
		for (const watcher of [...state.admissionWatchers]) watcher();
	}
	#unconfirmedPermitHolders(state: OwnerState, admission: ResourceAdmission): TaskCleanupFailure[] {
		return [...state.unconfirmedCleanups].flatMap(([taskId, resources]) =>
			state.permits.get(taskId)?.admission === admission ? [{ taskId, resources }] : [],
		);
	}
	async #acquireProcessPermit(
		state: OwnerState,
		admission: ResourceAdmission | undefined,
		signal: AbortSignal | undefined,
	): Promise<HeldPermit | undefined> {
		if (!admission) return undefined;
		const external = signal ? AbortSignal.any([signal, state.closing.signal]) : state.closing.signal;
		const refusal = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const outcome: { blocked?: { holders: TaskCleanupFailure[]; elapsedMs: number } } = {};
		const watch = () => {
			if (external.aborted || refusal.signal.aborted) return;
			if (this.#unconfirmedPermitHolders(state, admission).length === 0) {
				clearTimeout(timer);
				timer = undefined;
				return;
			}
			if (timer) return;
			const startedAt = performance.now();
			timer = setTimeout(() => {
				timer = undefined;
				const holders = this.#unconfirmedPermitHolders(state, admission);
				if (external.aborted || holders.length === 0) return watch();
				outcome.blocked = { holders, elapsedMs: Math.round(performance.now() - startedAt) };
				refusal.abort();
			}, QUARANTINED_ADMISSION_WAIT_MS);
		};
		state.admissionWatchers.add(watch);
		try {
			watch();
			return { admission, release: await admission.acquire("process", AbortSignal.any([external, refusal.signal])) };
		} catch (error) {
			const { blocked } = outcome;
			if (external.aborted) throw external.reason;
			if (!blocked) throw error;
			throw new TaskCleanupAdmissionTimeoutError(
				blocked.holders,
				{ timeoutMs: QUARANTINED_ADMISSION_WAIT_MS, elapsedMs: blocked.elapsedMs },
				error === refusal.signal.reason ? undefined : { cause: error },
			);
		} finally {
			state.admissionWatchers.delete(watch);
			clearTimeout(timer);
		}
	}
	#notifyTaskSettled(
		state: OwnerState,
		ref: C.NativeTaskRef,
		receipt: native.SettlementReceipt,
		operation: string,
		settledRecord?: SettledRecordSummary,
	): void {
		if (!state.host.binding.onTaskSettled || state.settledTasks.has(ref.taskId)) return;
		// Runner outcomes and snapshot recovery share one delivery door. Mark before
		// host code so reentrant drains or callback failures cannot redeliver.
		state.settledTasks.add(ref.taskId);
		const launchedBy = state.launches.launchers.get(operation);
		const launchedAt = state.launches.launchedAt.get(operation);
		const span = state.launches.agentSpans.get(ref.taskId);
		const elapsedMs = span
			? C.spanElapsedMs(span)
			: launchedAt === undefined
				? undefined
				: Math.max(0, Date.now() - launchedAt);
		const timing: C.SettlementTiming | undefined =
			elapsedMs === undefined && settledRecord === undefined
				? undefined
				: {
						...(elapsedMs === undefined ? {} : { elapsedMs }),
						...(settledRecord === undefined
							? {}
							: { kind: settledRecord.kind, wasBackground: settledRecord.wasBackground }),
					};
		state.host.binding.onTaskSettled(
			ref,
			{
				taskId: receipt.taskId as C.TaskId,
				cursor: cursor(receipt.cursor),
				result: taskResult(receipt.result, receipt.taskId, state.launches),
				completionId: receipt.completionId,
				...(launchedBy === undefined ? {} : { launchedBy }),
			},
			timing,
		);
	}
	async startCommandTask(
		owner: OwnerLease,
		intent: C.CommandIntent,
		operation: C.OperationId,
		signal?: AbortSignal,
		origin: CommandLaunchOrigin = "owner",
	): Promise<C.Result<TaskLease, C.StartFailure>> {
		const state = this.#owner(owner);
		state.host.binding.authorizeCommandLaunch?.(intent, origin);
		for (let known = state.commandStarts.get(operation); known; known = state.commandStarts.get(operation)) {
			if (known.task && this.#evicted(known.task)) {
				this.#forgetEvictedTask(state, this.#task(known.task).ref.taskId, known.task);
				continue;
			}
			if (isDeepStrictEqual(known.intent, intent)) return known.result;
			return {
				ok: false,
				error: { code: "OperationConflict", message: "Operation was started with a different command" },
			};
		}
		// Claimed in one synchronous step: the launch below registers itself before it first awaits.
		const snapshot = structuredClone(intent);
		const claim = this.#claimCommandSlot(state, snapshot, operation, signal);
		if (!claim) return { ok: false, error: { code: "CapacityExhausted", message: COMMAND_QUEUE_FULL_MESSAGE } };
		const result = this.#launchCommandTask(state, snapshot, operation, signal, claim);
		const start: CommandStart = { intent: snapshot, result };
		state.commandStarts.set(operation, start);
		const forget = () => {
			if (state.commandStarts.get(operation) === start) state.commandStarts.delete(operation);
		};
		result.then(
			(started) => {
				if (!started.ok) {
					endCommandClaim(claim);
					forget();
					return;
				}
				start.task = started.value;
				if (claim.phase !== "ended") claim.task = started.value;
				if (claim.phase === "slotted" && !claim.deferred && claim.started)
					this.#watchCommandStart(claim, started.value);
				if (claim.retired && claim.phase !== "ended" && !claim.released)
					void this.#cancelRetired(claim, started.value);
				else if (claim.phase === "slotted" && claim.deferred && !claim.released) claim.start();
			},
			() => {
				endCommandClaim(claim);
				forget();
			},
		);
		return result;
	}
	/**
	 * Claims a shell-command slot for a launch, or a place in its session's queue when none is free. `undefined` when the
	 * session's queue is full.
	 */
	#claimCommandSlot(
		state: OwnerState,
		intent: C.CommandIntent,
		operation: C.OperationId,
		signal: AbortSignal | undefined,
	): SlotClaim | undefined {
		const claim: SlotClaim = {
			state,
			operation,
			session: intent.launchedBy ?? state.host.binding.scope.sessionId,
			launch: { admission: currentResourceAdmission() ?? state.host.binding.resourceAdmission, signal },
			phase: "waiting",
			deferred: true,
			released: false,
			started: false,
			retired: false,
			startEnded: false,
			pipe: intent.terminal.kind === "pipe",
			start: () => {
				this.#startQueuedCommand(claim).catch(() => endCommandClaim(claim));
			},
		};
		const granted = environment.commandSlots.enqueue(claim.session, claim);
		if (!granted) return undefined;
		state.slotClaims.set(operation, claim);
		grantCommandSlots(granted, claim);
		// It waits: the commands that hold the slots it waits for are watched until they have started.
		if (claim.phase === "waiting") watchCommandStarts();
		return claim;
	}
	/**
	 * Starts a command that waited for its slot: the permit its host's resource admission grants first, then the
	 * command. A command cancelled meanwhile, or whose permit is refused, never runs and gives its slot back.
	 */
	async #startQueuedCommand(claim: SlotClaim): Promise<void> {
		claim.released = true;
		const task = claim.task;
		if (!task) throw new Error("A queued command starts only once its task is admitted");
		const { state } = claim;
		const taskState = this.#task(task);
		let held: HeldPermit | undefined;
		let started = false;
		const launch = claim.launch;
		claim.launch = undefined;
		try {
			held = await this.#acquireProcessPermit(state, launch?.admission, launch?.signal);
			if (claim.phase !== "slotted" || claim.retired || !this.#native.releaseCommandTask(taskState.native).ok)
				return;
			started = true;
			claim.started = true;
			this.#watchCommandStart(claim, task);
			if (claim.pipe) this.#endInput(taskState.native);
			// Its run, not its wait in the queue, is what its notice times.
			if (!state.closing.signal.aborted) state.launches.launchedAt.set(claim.operation, Date.now());
			if (!held) return;
			// From here the owner releases the permit at the command's cleanup.
			const permit = held;
			held = undefined;
			state.permits.set(taskState.ref.taskId, permit);
			this.#notifyAdmissionWatchers(state);
			if (permit.release.bindProcess) await this.#bindStartedProcess(claim, task, permit.release.bindProcess);
		} finally {
			if (!started) {
				// It never ran: its permit goes back, and it settles cancelled, so its waiters and notice say so.
				await held?.release().catch(() => undefined);
				if (claim.retired) await this.#cancelRetired(claim, task);
				else
					await this.cancelTask(task, state.closing.signal.aborted ? "owner-close" : "user").catch(
						() => undefined,
					);
				endCommandClaim(claim);
			}
		}
	}
	/**
	 * The claim's command was let go to run: it holds its slot until its first output, or for as long as a foreground
	 * wait for its host's commands takes to yield when it shows none (a silent command, or one that waits for input),
	 * whichever comes first, or until it ends.
	 * Its output is read straight from the native task, never through `readTaskOutput`, whose readers keep cursors.
	 */
	#watchCommandStart(claim: SlotClaim, task: TaskLease): void {
		const native = this.#task(task).native;
		claim.startWatch = {
			holdEndsAt: performance.now() + commandStartHoldMs(claim.state),
			reading: false,
			printed: async () => {
				const page = await this.#native.readTaskOutput(native, { start: "0", maximumBytes: 1 });
				return !page.ok || page.value.chunks.length > 0;
			},
		};
		startingClaims.add(claim);
		watchCommandStarts();
	}
	/**
	 * A command without a terminal reads the end of its input as it starts, as from /dev/null: nothing types into it, and a
	 * read that waited would hold its shell-command slot until its timeout, or for good without one. Asked for only once
	 * its start is: the native write waits for the process, so one asked for while it is queued would hold a thread.
	 */
	#endInput(task: native.TaskLease): void {
		const stdin = this.#native.taskStdin(task);
		if (stdin.ok)
			void this.#native.writeTaskInput(stdin.value, crypto.randomUUID(), { kind: "eof" }).catch(() => undefined);
	}
	/**
	 * Binds a released command's process group to its permit once its process exists, which can be a moment after its
	 * release; cancels the command if binding fails. A command that ends first has nothing to bind.
	 */
	async #bindStartedProcess(
		claim: SlotClaim,
		task: TaskLease,
		bind: NonNullable<ResourcePermit["bindProcess"]>,
	): Promise<void> {
		const state = this.#task(task);
		try {
			while (claim.phase === "slotted") {
				const group = this.#native.taskProcessGroup(state.native);
				if (!group.ok) throw new Error(group.error.message);
				if (group.value !== null) {
					await bind({ kind: "unix-process-group", id: group.value });
					return;
				}
				await new Promise((resolve) => setTimeout(resolve, PROCESS_GROUP_POLL_MS));
			}
		} catch {
			await this.cancelTask(task, "owner-close").catch(() => undefined);
		}
	}
	/** Where a command that waits for a shell-command slot stands; `undefined` once it has one or has ended. */
	commandSlotPlace(task: TaskLease): (QueuedPlace & { readonly sessionRunning: number }) | undefined {
		dispatchCommandSlots();
		const state = this.#task(task);
		const claim = state.owner.slotClaims.get(state.operation);
		const place = claim && environment.commandSlots.place(claim);
		return place && claim ? { ...place, sessionRunning: environment.commandSlots.heldBy(claim.session) } : undefined;
	}
	/**
	 * The owner's session reloads: commands whose start was requested before this call continue; every other command its
	 * launches admitted never starts. A queued one whose task is admitted is cancelled now, one whose task is still being
	 * admitted is cancelled when it is, and one that waits for its process permit is cancelled before it runs. A launch
	 * that got a slot at once and still waits for its permit fails with `SessionReloading`. Their slots and places in the
	 * queue go to the next launches. Resolves once those cancelled now have settled.
	 */
	async retireUnstartedCommands(owner: OwnerLease): Promise<void> {
		const state = this.#owner(owner);
		const cancelling: Promise<void>[] = [];
		for (const claim of state.slotClaims.values()) {
			if (claim.started || claim.phase === "ended") continue;
			claim.retired = true;
			if (claim.deferred && claim.task && !claim.released) cancelling.push(this.#cancelRetired(claim, claim.task));
		}
		await Promise.all(cancelling);
	}
	/** Cancels a retired command that never ran; its notice says the reload stopped it. */
	async #cancelRetired(claim: SlotClaim, task: TaskLease): Promise<void> {
		claim.state.launches.reloadStops.add(this.#task(task).ref.taskId);
		await this.cancelTask(task, "owner-close").catch(() => undefined);
	}
	/** Marks the owner's task as stopped by a reload of its session, so its notice says so if it ends cancelled. */
	noteReloadStop(task: TaskLease): void {
		const state = this.#task(task);
		state.owner.launches.reloadStops.add(state.ref.taskId);
	}
	/** The shell-command slot limits in force now, and how many slots are held and waited for. */
	commandSlotUsage(): { readonly limits: CommandSlotLimits; readonly running: number; readonly waiting: number } {
		dispatchCommandSlots();
		return {
			limits: commandSlotLimits(),
			running: environment.commandSlots.running,
			waiting: environment.commandSlots.waiting,
		};
	}
	async #launchCommandTask(
		state: OwnerState,
		intent: C.CommandIntent,
		operation: C.OperationId,
		signal: AbortSignal | undefined,
		claim: SlotClaim,
	): Promise<C.Result<TaskLease, C.StartFailure>> {
		const { deferred } = claim;
		// Native command setup can be admitted before its task lease is visible in JS.
		let finishAdmission!: () => void;
		const admission = new Promise<void>((resolve) => {
			finishAdmission = resolve;
		});
		state.commandAdmissions.add(admission);
		const launch: CommandLaunch = {};
		state.commandLaunches.set(operation, launch);
		let held: HeldPermit | undefined;
		let provisional: LaunchHeartbeat | undefined;
		let registered = false;
		try {
			// A deferred command waits for its slot before it takes a permit: holding one while queued would starve those
			// that run.
			held = deferred
				? undefined
				: await this.#acquireProcessPermit(
						state,
						currentResourceAdmission() ?? state.host.binding.resourceAdmission,
						signal,
					);
			const { heartbeatMs, launchedBy, ...nativeIntent } = intent;
			const cadence = heartbeatMs ?? state.host.binding.defaultHeartbeatMs?.();
			// Named before the native start: the command can settle, and be reported, before that start resolves. One that
			// waits for a slot is timed from its start instead, so one that never starts has no run time.
			if (!state.closing.signal.aborted) {
				if (launchedBy !== undefined) state.launches.launchers.set(operation, launchedBy);
				if (!deferred) state.launches.launchedAt.set(operation, Date.now());
			}
			provisional = rememberLaunchHeartbeat(state.launches, operation, cadence);
			// A reload while it waited for its permit: it never starts. Otherwise its start is asked for in this same step.
			if (claim.retired) return { ok: false, error: { code: "SessionReloading", message: RELOADED_BEFORE_START } };
			if (!deferred) claim.started = true;
			let started: Awaited<ReturnType<native.TaskSupervisor["startCommandTask"]>>;
			try {
				started = await this.#native.startCommandTask(
					state.native,
					nativeIntent,
					operation,
					deferred
						? { ...state.host.binding.commandResources, deferStart: true }
						: state.host.binding.commandResources,
				);
			} catch (error) {
				held = undefined;
				throw new Error(`Command cleanup unconfirmed; process permit retained: ${rejectionMessage(error)}`, {
					cause: error,
				});
			}
			if (!started.ok && !startErrors.some((code) => code === started.error.code)) {
				held = undefined;
				throw new Error(
					`Command cleanup unconfirmed; process permit retained: ${started.error.code}: ${started.error.message}`,
				);
			}
			const admitted = mapped(started, (lease) => lease, startErrors);
			if (!admitted.ok) return admitted;
			if (!deferred && claim.pipe) this.#endInput(admitted.value);
			const ref = this.#native.taskReference(admitted.value);
			if (!ref.ok) throw new Error(ref.error.message);
			const id = ref.value.taskId as C.TaskId;
			const existing = state.tasks.get(id);
			registered = true;
			if (existing) return { ok: true, value: existing };
			// A closing owner forgets its launch metadata, maybe already: a late admission adds none (#4451).
			if (!state.closing.signal.aborted) {
				claimLaunchHeartbeat(state.launches, operation, id, cadence);
				if (intent.executionTimeoutMs !== undefined)
					state.launches.executionTimeouts.set(id, intent.executionTimeoutMs);
			}
			const task = new TaskCapability();
			this.#tasks.set(task, {
				native: admitted.value,
				owner: state,
				ref: reference(ref.value),
				operation,
				controller: new AbortController(),
				kind: "command",
				...(claim.pipe ? { pipe: true as const } : {}),
				statuses: new Map(),
				statusListeners: new Set(),
			});
			state.tasks.set(id, task);
			this.#endCommandLaunch(state, operation, launch);
			let bindFailure: Error | undefined;
			if (held?.release.bindProcess) {
				try {
					const group = this.#native.taskProcessGroup(admitted.value);
					if (!group.ok) throw new Error(group.error.message);
					if (group.value !== null)
						await held.release.bindProcess({ kind: "unix-process-group", id: group.value });
				} catch (error) {
					bindFailure = new Error(rejectionMessage(error));
				}
			}
			if (held) {
				state.permits.set(id, held);
				this.#notifyAdmissionWatchers(state);
				held = undefined;
			}
			if (bindFailure) {
				await this.cancelTask(task, "owner-close").catch(() => undefined);
			}
			if (state.permits.has(id)) {
				for (const watch of state.watches) {
					watch.drain();
					if (watch.snapshot.tasks.some((item) => item.ref.taskId === id && item.cleanup.kind === "reaped"))
						this.#releasePermit(state, id);
				}
			}
			if (bindFailure) throw bindFailure;
			return { ok: true, value: task };
		} finally {
			this.#endCommandLaunch(state, operation, launch);
			// A launch that admitted no task of its own names no launching session.
			if (!registered) {
				state.launches.launchers.delete(operation);
				state.launches.launchedAt.delete(operation);
			}
			// A launch that admitted no task of its own keeps no provisional cadence (#4451).
			if (state.launches.launchHeartbeats.get(operation) === provisional)
				state.launches.launchHeartbeats.delete(operation);
			try {
				const release = held?.release;
				await release?.();
			} finally {
				state.commandAdmissions.delete(admission);
				finishAdmission();
			}
		}
	}
	/** The launch registered its task, or ends without it: report the settlement the owner's drain held for it. */
	#endCommandLaunch(state: OwnerState, operation: C.OperationId, launch: CommandLaunch): void {
		if (state.commandLaunches.get(operation) === launch) state.commandLaunches.delete(operation);
		const { settled } = launch;
		if (settled === undefined) return;
		launch.settled = undefined;
		try {
			this.#notifyTaskSettled(state, settled.ref, settled.receipt, operation, {
				kind: settled.kind,
				wasBackground: settled.wasBackground,
			});
		} catch {
			// As in a drain, the host's failure neither redelivers the settlement nor undoes the launch.
		}
	}
	/** Caller must hold launch authorization closed while this snapshot drains. */
	async drainCommandAdmissions(owner: OwnerLease): Promise<void> {
		await Promise.all([...this.#owner(owner).commandAdmissions]);
	}
	taskStdin(task: TaskLease): C.Result<StdinLease, C.InputError> {
		if (this.#task(task).pipe) return { ok: false, error: { code: "StdinClosed", message: PIPE_COMMAND_INPUT } };
		const { taskId } = this.#task(task).ref;
		const stdin = mapped(
			this.#native.taskStdin(this.#task(task).native),
			(input) => {
				const lease = new StdinCapability();
				environment.inputs.set(lease, { native: input, taskId });
				return lease;
			},
			["TaskTerminal", "StdinClosed", "UnknownTask", "TaskEvicted", "OutputUnavailable"] as const,
		);
		return explainEviction(stdin, taskId);
	}
	async writeTaskInput(
		input: StdinLease,
		operation: C.OperationId,
		data: C.InputData,
	): Promise<C.Result<C.InputReceipt, C.InputError>> {
		const stdin = environment.inputs.get(input);
		if (!stdin) throw new TypeError("Foreign stdin capability");
		const written = mapped(
			await this.#native.writeTaskInput(
				stdin.native,
				operation,
				data.kind === "bytes" ? { kind: "bytes", bytes: Buffer.from(data.bytes) } : data,
			),
			(value) => ({
				operationId: value.operationId as C.OperationId,
				acceptedBytes: value.acceptedBytes,
				kind: value.kind as "bytes" | "eof",
			}),
			[
				"TaskTerminal",
				"StdinClosed",
				"InputBackpressure",
				"OperationConflict",
				"InputDeliveryUnknown",
				"TaskEvicted",
			] as const,
		);
		return explainEviction(written, stdin.taskId);
	}
	async readTaskOutput(task: TaskLease, range: C.OutputRange): Promise<C.Result<C.OutputPage, C.OutputError>> {
		const read = mapped(
			await this.#native.readTaskOutput(this.#task(task).native, range),
			(page) => ({
				requested: page.requested,
				chunks: page.chunks.map((chunk) => ({ offsets: chunk.offsets, bytes: new Uint8Array(chunk.bytes) })),
				omittedRanges: page.omittedRanges,
				...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
			}),
			["UnknownTask", "TaskEvicted", "OutputUnavailable"] as const,
		);
		return explainEviction(read, this.#task(task).ref.taskId);
	}
	async startAgentTask(
		owner: OwnerLease,
		intent: C.AgentIntent,
		operation: C.OperationId,
		schedule?: (dispatch: () => Promise<void>) => void,
		cleanupQueued?: (
			taskId: C.TaskId,
			cause: C.CancelCause,
			intent: Promise<void> | undefined,
			handoff: () => void,
		) => Promise<void>,
	): Promise<C.Result<TaskLease, C.StartFailure>> {
		const state = this.#owner(owner);
		state.host.binding.authorizeLaunch(intent);
		const { heartbeatMs, ...nativeIntent } = intent;
		const cadence = heartbeatMs ?? state.host.binding.defaultHeartbeatMs?.();
		const admitted = mapped(
			this.#native.startAgentTask(state.native, nativeIntent, operation),
			(lease) => lease,
			startErrors,
		);
		if (!admitted.ok) return admitted;
		const ref = this.#native.taskReference(admitted.value);
		if (!ref.ok) throw new Error(ref.error.message);
		const id = ref.value.taskId as C.TaskId;
		const existing = state.tasks.get(id);
		if (existing) return { ok: true, value: existing };
		claimLaunchHeartbeat(state.launches, operation, id, cadence);
		if (intent.requestedModel) state.launches.requestedModels.set(id, intent.requestedModel);
		const task = new TaskCapability();
		Object.freeze(task);
		const taskState: TaskState = {
			native: admitted.value,
			owner: state,
			ref: reference(ref.value),
			operation,
			controller: new AbortController(),
			statuses: new Map(),
			statusListeners: new Set(),
		};
		this.#tasks.set(task, taskState);
		state.tasks.set(id, task);
		// A queued runner can already own a resource. Claim cleanup authority, not a dispatch slot:
		// cancellation must release that resource without ever starting the runner.
		const reserved =
			cleanupQueued && mapped(this.#native.reserveTaskRunner(admitted.value), (lease) => lease, startErrors);
		if (reserved && !reserved.ok) return reserved;
		const signal = taskState.controller.signal;
		const markFinishing = (runner: native.RunnerLease, result: C.TaskResult, until: Promise<void>) => {
			const reserved = this.#native.markRunnerFinishing(runner, result);
			if (!reserved.ok) return undefined;
			taskState.finishing = true;
			const span = state.launches.agentSpans.get(id);
			const projected = taskResult(reserved.value.result, id, state.launches);
			if (
				projected.kind === "cancelled" &&
				projected.cause === "pause" &&
				result.kind === "cancelled" &&
				result.released
			)
				projected.released = result.released;
			return state.host.binding.onTaskFinishing?.(
				taskState.ref,
				{
					completionId: reserved.value.completionId,
					taskId: id,
					cursor: cursor(reserved.value.cursor),
					result: projected,
					...(span ? { elapsedMs: C.spanElapsedMs(span) } : {}),
				},
				until,
			);
		};
		const handoffDirectory = (runner: native.RunnerLease) => {
			if (!this.#native.handoffRunnerDirectory(runner).ok) return;
			taskState.directoryOnly = true;
			for (const onHandoff of state.directoryHandoffs ?? []) onHandoff();
		};
		const acknowledge = (runner: native.RunnerLease, evidence: C.Cleanup) => {
			const acknowledged = mapped(
				this.#native.acknowledgeTaskCleanup(runner, evidence),
				(receipt) => receipt,
				reportErrors,
			);
			// Close normally drains its native watcher. A cancellation whose directory tail survived
			// that close settles at this acknowledgement instead, after the watcher was disposed.
			if (
				acknowledged.ok &&
				taskState.directoryOnly &&
				state.closing.signal.aborted &&
				!state.settledTasks.has(id)
			) {
				const settled = this.#native.taskSettlement(taskState.native);
				if (settled.ok)
					this.#notifyTaskSettled(state, taskState.ref, settled.value, taskState.operation, {
						kind: taskState.kind ?? "agent",
						wasBackground: true,
					});
			}
			return acknowledged;
		};
		const stopQueued = () => {
			if (!reserved || !cleanupQueued) return;
			const released = Promise.withResolvers<void>();
			const cause = signal.reason as C.CancelCause;
			const intent = markFinishing(reserved.value, { kind: "cancelled", cause }, released.promise);
			taskState.execution = cleanupQueued(id, cause, intent, () => handoffDirectory(reserved.value))
				.finally(released.resolve)
				.then(
					(): C.Cleanup => ({ kind: "reaped" }),
					(error): C.Cleanup => ({
						kind: "failed",
						resources: [{ resource: "queued-runner", code: "CleanupFailed", message: rejectionMessage(error) }],
					}),
				)
				.then((evidence) => acknowledge(reserved.value, evidence));
		};
		if (reserved) signal.addEventListener("abort", stopQueued, { once: true });
		const dispatch = AsyncResource.bind(async () => {
			if (signal.aborted) return;
			if (reserved) {
				signal.removeEventListener("abort", stopQueued);
				const started = this.#native.dispatchReservedRunner(reserved.value);
				if (!started.ok) throw new Error(`${started.error.code}: ${started.error.message}`);
			}
			const runner = reserved ?? mapped(this.#native.claimTaskRunner(admitted.value), (lease) => lease, startErrors);
			if (!runner.ok) throw new Error(`${runner.error.code}: ${runner.error.message}`);
			let execution: FakeExecution;
			try {
				execution = state.host.binding.createRunner(
					{
						ref: reference(taskState.ref),
						signal: taskState.controller.signal,
						handoffDirectory: () => handoffDirectory(runner.value),
						markFinishing: (result, until) =>
							markFinishing(
								runner.value,
								"rejected" in result
									? { kind: "failed", code: "RunnerFailed", message: rejectionMessage(result.rejected) }
									: result,
								until,
							),
						bindTranscript: (session) => {
							taskState.inherited ??= { throughId: session.getEntries().at(-1)?.id ?? null };
							taskState.transcript = session;
							notifyTranscriptBindListeners(this, id);
						},
						reportActivity: (report) =>
							mapped(this.#native.reportTaskActivity(runner.value, report), reportReceipt, reportErrors),
						setExtensionStatus: (statusKey, text) => setTaskStatus(taskState, statusKey, text),
						clearExtensionStatuses: () => clearTaskStatuses(taskState),
					},
					intent,
				);
			} catch (error) {
				const message = rejectionMessage(error);
				execution = {
					result: Promise.resolve({ kind: "failed", code: "SpawnFailed", message }),
					cleanup: Promise.resolve({
						kind: "failed",
						resources: [{ resource: "fake-runner-setup", code: "CleanupUnconfirmed", message }],
					}),
				};
			}
			if (execution.elapsedSpan !== undefined) {
				state.launches.agentSpans.set(id, execution.elapsedSpan);
				state.launches.spanRevision++;
			}
			const outcome = execution.result
				.catch((error) => ({ kind: "failed" as const, code: "RunnerFailed", message: rejectionMessage(error) }))
				.then((result) => {
					// The native outcome has no release: the host keeps it, and reads it back with the result (#5031).
					if (result.kind === "cancelled" && result.released !== undefined) {
						const { released, ...native } = result;
						if (native.cause === "pause") state.launches.releases.set(id, released);
						result = native;
					}
					return mapped(
						this.#native.reportRunnerOutcome(runner.value, result),
						(receipt) =>
							this.#notifyTaskSettled(state, taskState.ref, receipt, taskState.operation, {
								kind: taskState.kind ?? "agent",
								wasBackground: true,
							}),
						reportErrors,
					);
				});
			const cleanup = execution.cleanup.catch(
				(error): C.Cleanup => ({
					kind: "failed",
					resources: [{ resource: "fake-runner", code: "CleanupFailed", message: rejectionMessage(error) }],
				}),
			);
			taskState.execution = cleanup.then(async (evidence) => {
				// Natural reaping follows its outcome; cancellation needs only confirmed stop.
				// A result may never arrive after abort, including when cleanup arrived first.
				const signal = taskState.controller.signal;
				let stopped!: () => void;
				const cancelled = new Promise<undefined>((resolve) => {
					stopped = () => resolve(undefined);
					if (signal.aborted) stopped();
					else signal.addEventListener("abort", stopped, { once: true });
				});
				const reported = await Promise.race([outcome, cancelled]).finally(() => {
					signal.removeEventListener("abort", stopped);
				});
				// The task ended: nothing of its session's presentation outlives it.
				clearTaskStatuses(taskState);
				const acknowledged = acknowledge(runner.value, evidence);
				if (reported && !reported.ok && !(signal.aborted && reported.error.code === "ReportConflict"))
					return reported;
				return acknowledged;
			});
			await taskState.execution;
		});
		if (schedule) schedule(dispatch);
		else void dispatch();
		// Setup is complete. Do not await execution; ready terminal microtasks may win observation.
		await Promise.resolve();
		return { ok: true, value: task };
	}
	/** A terminal observer is still waiting for cleanup, but this runner can no longer be stopped. */
	onDirectoryHandoff(owner: OwnerLease, notify: () => void): () => void {
		const state = this.#owner(owner);
		state.directoryHandoffs ??= new Set();
		state.directoryHandoffs.add(notify);
		const off = () => {
			state.directoryHandoffs?.delete(notify);
			forget();
		};
		const forget = this.#observedThrough(owner, off);
		return off;
	}
	isBatchOwnedDirectory(owner: OwnerLease, taskId: C.TaskId): boolean {
		const task = this.#owner(owner).tasks.get(taskId);
		return task !== undefined && this.#task(task).directoryOnly === true;
	}
	isRunnerFinishing(owner: OwnerLease, taskId: C.TaskId): boolean {
		const task = this.#owner(owner).tasks.get(taskId);
		return task !== undefined && this.#task(task).finishing === true;
	}
	taskReference(task: TaskLease): C.NativeTaskRef {
		return reference(this.#task(task).ref);
	}
	/**
	 * Keeps a task's record past the finished-task retention until {@link releaseTaskRecord}, while the host still
	 * reads it, for example to build its completion notice (#4385). The holds of a closing owner no longer count. A task
	 * its owner already evicted takes no hold and refuses with `TaskEvicted`: an eviction can land between a host's
	 * decision to hold a task and this call, from another thread's cleanup, another watcher's drain or the owner's close
	 * (#4472).
	 */
	retainTaskRecord(task: TaskLease): C.Result<void, C.RetainError> {
		const held = mapped(this.#native.retainTaskRecord(this.#task(task).native), () => undefined, ["TaskEvicted"]);
		return explainEviction(held, this.#task(task).ref.taskId);
	}
	/** Ends a {@link retainTaskRecord} hold; a task its owner already evicted holds nothing. */
	releaseTaskRecord(task: TaskLease): void {
		mapped(this.#native.releaseTaskRecord(this.#task(task).native), () => undefined, []);
	}
	taskCompletionId(task: TaskLease): string | undefined {
		const settled = mapped(
			this.#native.taskSettlement(this.#task(task).native),
			(receipt) => receipt.completionId,
			settlementErrors,
		);
		return settled.ok ? settled.value : undefined;
	}
	/**
	 * Returns the exact basename and kernel `(dev, ino)` directly from this Unix background command's own output spool
	 * handle (initializing the private spool file if not yet spilled); returns `undefined` on Windows, for non-command
	 * tasks, or after settlement releases the file handle.
	 */
	taskSpoolProvenance(
		task: TaskLease,
	): { readonly spoolFile: string; readonly spoolDev: string; readonly spoolIno: string } | undefined {
		const result = this.#native.taskSpoolProvenance(this.#task(task).native);
		return result.ok && result.value !== null ? result.value : undefined;
	}
	async waitForTask(
		task: TaskLease,
		budgetMs?: number,
		designation?: HostSession,
	): Promise<C.Result<C.WaitOutcome, C.WaitError>> {
		const registered = mapped(
			this.#native.waitForTask(
				this.#task(task).native,
				this.#agentBudget(this.#task(task).owner, budgetMs, this.#task(task).kind === "command"),
				designation ? this.#host(designation).native : undefined,
			),
			(lease) => this.#register(lease, this.#task(task).owner.launches),
			waitErrors,
		);
		return registered.ok
			? this.observeTaskWait(registered.value)
			: explainEviction(registered, this.#task(task).ref.taskId);
	}
	/** Resolve only a task admitted under this live owner; IDs alone confer no authority. */
	lookupTask(owner: OwnerLease, taskId: C.TaskId): C.Result<TaskLease, C.WaitError> {
		const state = this.#owner(owner);
		const found = explainEviction(
			mapped(this.#native.lookupTask(state.native, taskId), () => state.tasks.get(taskId), waitErrors),
			taskId,
		);
		if (!found.ok) return found;
		if (!found.value) return { ok: false, error: { code: "UnknownTask", message: "No agent runner bound to task" } };
		return { ok: true, value: found.value };
	}

	async waitForTaskId(
		owner: OwnerLease,
		taskId: C.TaskId,
		budgetMs?: number,
		onRegistered?: (wait: WaitLease) => void,
	): Promise<C.Result<C.WaitOutcome, C.WaitError>> {
		const found = explainEviction(
			mapped(this.#native.lookupTask(this.#owner(owner).native, taskId), (lease) => lease, waitErrors),
			taskId,
		);
		if (!found.ok) return found;
		const known = this.#owner(owner).tasks.get(taskId);
		const registered = mapped(
			this.#native.waitForTask(
				found.value,
				this.#agentBudget(
					this.#owner(owner),
					budgetMs,
					known !== undefined && this.#task(known).kind === "command",
				),
			),
			(lease) => this.#register(lease, this.#owner(owner).launches),
			waitErrors,
		);
		if (!registered.ok) return registered;
		onRegistered?.(registered.value);
		return this.observeTaskWait(registered.value);
	}
	waitId(wait: WaitLease): C.WaitId {
		return this.#wait(wait).native.waitId as C.WaitId;
	}
	findWait(id: C.WaitId): WaitLease | undefined {
		return this.#waitRegistry.get(id);
	}
	observeTaskWait(wait: WaitLease): Promise<C.Result<C.WaitOutcome, C.WaitError>> {
		return this.#wait(wait).outcome;
	}
	yieldTaskWait(wait: WaitLease, reason: C.YieldReason): C.Result<C.WaitOutcome, C.YieldError> {
		const { native: lease, launches } = this.#wait(wait);
		return mapped(this.#native.yieldTaskWait(lease, reason), (outcome) => waitOutcome(outcome, launches), [
			"UnknownWait",
			"StaleGeneration",
			"ObserverCancelled",
		]);
	}
	disposeTaskWait(wait: WaitLease): C.Result<void, C.WaitError> {
		return mapped(this.#native.disposeTaskWait(this.#wait(wait).native), () => undefined, waitErrors);
	}
	async initialObservation(
		task: TaskLease,
		policy?: C.WaitPolicy,
		onRegistered?: (wait: WaitLease) => void,
	): Promise<C.Result<C.WaitOutcome, C.WaitError>> {
		const state = this.#task(task);
		policy ??= state.kind === "command" ? { kind: "foreground" } : undefined;
		const registered = mapped(
			this.#native.waitForTask(
				state.native,
				policy?.kind === "foreground"
					? this.#agentBudget(state.owner, policy.budgetMs, state.kind === "command")
					: undefined,
				state.owner.host.native,
			),
			(lease) => this.#register(lease, state.owner.launches),
			waitErrors,
		);
		if (!registered.ok) return registered;
		onRegistered?.(registered.value);
		if (policy?.kind !== "foreground")
			this.yieldTaskWait(registered.value, policy ? "explicit" : "default-background");
		return this.observeTaskWait(registered.value);
	}
	async cancelTask(task: TaskLease, cause: C.CancelCause): Promise<C.Result<C.CancelReceipt, C.CancelError>> {
		const state = this.#task(task);
		const receiptOf = (receipt: native.CancelReceipt) => cancelReceipt(receipt, state.owner.launches);
		const result = mapped(this.#native.cancelTask(state.native, cause), receiptOf, [
			"UnknownTask",
			"TaskEvicted",
			"CleanupFailed",
		]);
		if (result.ok && result.value.decision === "cancellation-requested") state.controller.abort(cause);
		return explainEviction(result, state.ref.taskId);
	}
	async closeTaskOwner(
		owner: OwnerLease,
		cause: C.OwnerCloseCause,
	): Promise<C.Result<C.OwnerCloseReceipt, C.CloseError>> {
		const state = this.#owner(owner);
		state.launches.ownerClose ??= cause;
		state.closing.abort(new Error("Task owner is closed"));
		const closing = this.#native.closeTaskOwner(state.native, cause);
		for (const task of state.tasks.values()) this.#task(task).controller.abort("owner-close");
		const result = mapped(
			await closing,
			(receipt): C.OwnerCloseReceipt => ({
				ownerId: receipt.ownerId as C.OwnerId,
				state: "closed",
				tasks: receipt.tasks.map((task) => cancelReceipt(task, state.launches)),
			}),
			["CleanupFailed", "EnvironmentClosing"],
		);
		if (result.ok)
			try {
				for (const task of state.tasks.values()) {
					// The task's normal report path still publishes after the batch releases its Git processes.
					if (this.#task(task).directoryOnly) continue;
					const completed = await this.#task(task).execution;
					if (completed && !completed.ok)
						throw new Error(`Runner protocol failed: ${completed.error.code}: ${completed.error.message}`);
				}
			} finally {
				// The host hears of every task the close settled before the closed owner's finished records are trimmed
				// to the retention, and every watcher receives the trimmed set before it stops (#4385).
				for (const watch of [...state.watches]) watch.drain();
				mapped(this.#native.trimClosedTaskOwner(state.native), () => undefined, []);
				for (const watch of [...state.watches]) {
					watch.drain();
					watch.dispose(false);
				}
				this.#disposeRecordIndex(state);
				// No watcher is left to read the closed owner's records, and none can start: its launch metadata goes
				// with it (#4451).
				state.launches.requestedModels.clear();
				state.launches.launchHeartbeats.clear();
				state.launches.executionTimeouts.clear();
				state.launches.releases.clear();
				state.launches.reloadStops.clear();
				state.launches.launchers.clear();
				state.launches.launchedAt.clear();
				state.launches.agentSpans.clear();
			}
		if (result.ok) {
			for (const taskId of [...state.permits.keys()]) this.#releasePermit(state, taskId);
			await Promise.all([...state.releases]);
			const failure = state.releaseFailures.shift();
			if (failure) throw failure;
		}
		return result;
	}
	/**
	 * The owner's current records of the tasks `ids` names, or of all its tasks. They are read from one subscription per owner, drained of
	 * the changes since the last read, not from a snapshot of every task the owner keeps: a supervisor reads a task's
	 * record at each launch, settlement and completion, and keeps up to its finished-task retention of them (#5186).
	 */
	taskRecords(owner: OwnerLease, ids?: ReadonlySet<C.TaskId>): readonly C.TaskRecord[] {
		const state = this.#owner(owner);
		const current = this.#recordIndex(state);
		if (!current || !state.recordIndex) return [];
		if (ids !== undefined) {
			// Only the spans of the tasks asked for are read.
			const tasks = current.tasks.filter((task) => ids.has(task.ref.taskId));
			return tasks.some((task) => readsSpan(task, state.launches))
				? tasks.map((task) => (readsSpan(task, state.launches) ? timedRecord(task, state.launches, true) : task))
				: tasks;
		}
		const timed = timedRecords(current, state.launches, state.recordIndex.timed);
		state.recordIndex.timed = timed;
		return timed.tasks;
	}
	#recordIndex(state: OwnerState): C.OwnerSnapshot | undefined {
		if (!state.recordIndex) {
			// Read only when asked, it never keeps finished tasks past the retention (#7111).
			const watched = outsideAnyTask(() =>
				this.#native.watchOwnerTasks(state.native, ignoreWake, undefined, { readOnly: true }),
			);
			if (!watched.ok) return undefined;
			state.recordIndex = { lease: watched.value.lease, snapshot: snapshot(watched.value.snapshot, state.launches) };
		}
		const index = state.recordIndex;
		const drained = this.#native.drainOwnerTasks(index.lease);
		if (!drained.ok) {
			this.#disposeRecordIndex(state);
			return undefined;
		}
		try {
			const base = drained.value.snapshot ? snapshot(drained.value.snapshot, state.launches) : index.snapshot;
			index.snapshot = applyEvents(
				base,
				drained.value.events.map((value) => event(value, state.launches)),
				state.launches,
			);
		} catch (error) {
			// The native drain already moved past these events: the next read watches again from a snapshot (#7133).
			this.#disposeRecordIndex(state);
			throw error;
		}
		return index.snapshot;
	}
	#disposeRecordIndex(state: OwnerState): void {
		const index = state.recordIndex;
		state.recordIndex = undefined;
		if (index) this.#native.disposeSubscription(index.lease);
	}
	reportSettledTasks(owner: OwnerLease): void {
		const [watch] = this.#owner(owner).watches;
		watch?.drain();
	}
	/** Every task whose cleanup failed, as the owner's live projection holds it: a closing owner cannot be watched anew. */
	failedTaskCleanups(owner: OwnerLease): TaskCleanupFailure[] {
		const [watch] = this.#owner(owner).watches;
		if (!watch) return [];
		watch.drain();
		return watch.snapshot.tasks.flatMap((task) =>
			task.cleanup.kind === "failed" ? [{ taskId: task.ref.taskId, resources: task.cleanup.resources }] : [],
		);
	}
	/**
	 * The bounded stream carries only authentic deltas. Overflow/native reset publishes
	 * snapshot/cursor then ends the current iterator, even with no surviving delta.
	 * Reconcile on completion; obtain a new iterator on the same events iterable to
	 * continue observing. Apply snapshots first and ignore deltas at/below their cursor.
	 * onReconcile is optional; consumer failures never disable the fallback poll.
	 */
	watchOwnerTasks(owner: OwnerLease, from?: C.Cursor): C.Result<TaskSubscription, C.WatchError> {
		const state = this.#owner(owner);
		let subscription: TaskSubscription | undefined;
		const wake = (hint: native.NativeEvent | null) => subscription?.wake(hint);
		// A native module loaded before an in-place update may lack it: its subscriptions keep the reconciliation poll.
		const changes = (this.#native as Partial<Pick<native.TaskSupervisor, "watchOwnerTaskChanges">>)
			.watchOwnerTaskChanges;
		const wakesOnEveryChange = typeof changes === "function";
		return mapped(
			wakesOnEveryChange
				? changes.call(this.#native, state.native, wake, from)
				: this.#native.watchOwnerTasks(state.native, wake, from),
			(initial) => {
				const forget = this.#observedThrough(owner, () => subscription?.dispose());
				subscription = new TaskSubscription(
					this.#native,
					initial,
					state.launches,
					() => {
						if (subscription) state.watches.delete(subscription);
						forget();
					},
					wakesOnEveryChange,
				);
				state.watches.add(subscription);
				return subscription;
			},
			watchErrors,
		);
	}
	#agentBudget(owner: OwnerState, budgetMs?: number, command = false): number | undefined {
		if (budgetMs !== undefined) return budgetMs;
		return automaticWaitBudgetMs(owner.host.binding.tasks?.wait, command);
	}
	#register(lease: native.WaitLease, launches: LaunchMetadata): WaitLease {
		const wait = new WaitCapability();
		Object.freeze(wait);
		const id = lease.waitId as C.WaitId;
		this.#waitRegistry.set(id, wait);
		const outcome = this.#native
			.observeTaskWait(lease)
			.then((result) => mapped(result, (outcome) => waitOutcome(outcome, launches), waitErrors))
			.finally(() => {
				this.#waitRegistry.delete(id);
			});
		this.#waits.set(wait, { native: lease, outcome, launches });
		return wait;
	}
	#host(host: HostSession): HostState {
		const state = this.#hosts.get(host);
		if (!state) throw new TypeError("Foreign host capability");
		return state;
	}
	#owner(owner: OwnerLease): OwnerState {
		const state = this.#owners.get(owner);
		if (!state) throw new TypeError("Foreign owner capability");
		environment.ownerChecks.get(owner)?.();
		return state;
	}
	#task(task: TaskLease): TaskState {
		const state = this.#tasks.get(task);
		if (!state) throw new TypeError("Foreign task capability");
		return state;
	}
	#wait(wait: WaitLease): WaitState {
		const state = this.#waits.get(wait);
		if (!state) throw new TypeError("Foreign wait capability");
		return state;
	}
}
