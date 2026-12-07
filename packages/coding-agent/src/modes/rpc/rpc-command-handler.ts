import { join } from "node:path";
import { normalizeProviderId } from "@bastani/atomic-ai";
import type { Api, Model } from "@bastani/atomic-ai/compat";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import type { KeyId } from "@bastani/atomic-tui";
import type { AgentSession } from "../../core/agent-session.js";
import type { AgentSessionInternalSurface } from "../../core/agent-session-methods.ts";
import { type AgentSessionRuntime, HOST_STARTED_SESSION } from "../../core/agent-session-runtime.ts";
import {
	recordSessionSnapshotCheck,
	runSessionSnapshotSave,
	sessionSnapshotWorktree,
	withholdAddedQuitHooks,
} from "../../core/agent-session-snapshots.js";
import { THINKING_LEVELS } from "../../core/agent-session-types.js";
import { asyncScope } from "../../core/async-scope.ts";
import { runCallback } from "../../core/callback-activity.ts";
import { CompactionConfigError } from "../../core/compaction/errors.js";
import { setDebugSetting } from "../../core/debug-setting.ts";
import { DecisionConfigError, DecisionError } from "../../core/decision/errors.js";
import { releaseQuitShutdownHooks } from "../../core/extensions/runner.ts";
import { KeybindingsManager } from "../../core/keybindings.ts";
import { refreshRetryingSuperseded } from "../../core/model-refresh-retry.ts";
import type { SessionTrustDecisions } from "../../core/project-trust-state.ts";
import {
	findQueuedMessages,
	findQueuedMessagesInFile,
	findQueuedMessagesInStore,
} from "../../core/queued-message-receipts.ts";
import { type SessionLoadPhase, startSessionLoad, withSessionLoadPhase } from "../../core/session-load-events.js";
import { SessionManager } from "../../core/session-manager.ts";
import { settingsWriteOwner } from "../../core/settings-write-ownership.ts";
import { getSkillCatalog } from "../../core/skill-catalog.ts";
import {
	isSnapshotConfigError,
	isSnapshotStoreError,
	openSnapshotObjectStore,
	probeSnapshotStorage,
	SnapshotConfigError,
	type SnapshotCredential,
	toOpenSnapshotObjectStoreOptions,
	validateHostCredential,
} from "../../core/snapshot-storage/index.js";
import {
	forkSnapshotInternal,
	isSnapshotError,
	listSnapshotsInternal,
	ownChainInStorage,
	readChainMarker,
	resolveEffectiveSnapshotConfig,
	resolveEffectiveSnapshotsOnRequest,
	resolveWorktreeStateDir,
	rollbackSnapshotInternal,
	SnapshotError,
	type SnapshotSdkOptions,
	toSnapshotError,
} from "../../core/snapshots/index.js";
import { firstHistoryCursor } from "../../core/storage/session/history-pages.js";
import { SESSION_HISTORY_SCAN_ENTRIES } from "../../core/storage/session/types.js";
import { splitProviderModelId, validateDecisionModelFormat } from "../../core/structured-output/resolver.js";
import { sourceError } from "../../core/tasks/agent-panel-source.ts";
import { stopAllBackgroundWork } from "../../core/tasks/stop-all.ts";
import { sliceTail } from "../../core/tools/truncate.ts";
import { isInteractiveEngineChild } from "../../utils/interactive-engine-env.ts";
import { loadOnDemand } from "../../utils/updated-install.ts";
import { STOP_ALL_STATUS_KEY } from "../interactive/interactive-stop-all.ts";
import { leaveWorktreeFolder, returnToWorktreeFolder } from "../interactive-engine/engine-folder.ts";
import { showAgentPanel } from "./agent-panel-bridge.ts";
import { handleAgentViewCommand } from "./agent-view-rpc.ts";
import { RpcBashRequestOwners } from "./rpc-bash-request-owners.ts";
import { outputExtensionLoadErrors } from "./rpc-extension-load-errors.ts";
import type { RpcExtensionUICapabilities, RpcPendingExtensionRequests } from "./rpc-extension-ui.ts";
import type { KeybindingsReloadCoordinator } from "./rpc-keybindings-reload.ts";
import { createRpcModelCatalog } from "./rpc-model-catalog.ts";
import { rejectUnsupportedProviderPrompt } from "./rpc-model-fallback-prompt.ts";
import { type ProviderLoginInput, RpcProviderAuth } from "./rpc-provider-auth.ts";
import {
	createRpcErrorResponse,
	createRpcSuccessResponse,
	formatRpcErrorMessage,
	type RpcOutput,
} from "./rpc-responses.ts";
import type {
	EngineRpcCommand,
	EngineRpcResponse,
	RpcPersistedModelDefaults,
	RpcSessionState,
	RpcSetSnapshotsResult,
	RpcSlashCommand,
	RpcSnapshotsState,
} from "./rpc-types.ts";
import { type EngineTaskInspectorMount, engineTaskInspectorUi, showEngineTaskInspector } from "./task-ui-bridge.js";

const commandId = asyncScope<string | undefined>();

/** The command that caused an extension to load a session, if any. */
export function sessionLoadCommandId(): string | undefined {
	return commandId.getStore();
}

export type RpcCommandHandler = (command: EngineRpcCommand) => Promise<EngineRpcResponse | undefined>;

export type ManagedRpcCommandHandler = RpcCommandHandler & { disposeActiveBash(): Promise<void> };

interface RpcCommandHandlerOptions {
	runtimeHost: AgentSessionRuntime;
	getSession: () => AgentSession;
	rebindSession: () => Promise<void>;
	output: RpcOutput;
	keybindings?: KeybindingsManager;
	taskInspectorUi?: EngineTaskInspectorMount;
	reloadCoordinator?: KeybindingsReloadCoordinator<AgentSession>;
	inputForm?: ProviderLoginInput;
	pendingExtensionRequests?: RpcPendingExtensionRequests;
	extensionUICapabilities?: RpcExtensionUICapabilities;
	waitForResources?: () => Promise<void> | undefined;
	reloadResources?: () => Promise<void>;
	shouldRetryResources?: () => boolean;
	/**
	 * Answer `compact` when it settles without holding the ordered command lane, so an interactive
	 * host can still run UI and admin commands meanwhile. The host keeps prompts queued itself.
	 */
	detachCompaction?: boolean;
	beginCommand?: () => () => void;
	/**
	 * The session's git watching in its folder. The terminal UI's engine pauses it while it is out of the worktree for the
	 * save at the end of the session: on Windows a watch on a folder keeps its volume in use, so the save couldn't detach it.
	 */
	gitWatching?: { pause(): void; resume(): void };
}

function persistedModelDefaults(session: AgentSession, persist?: boolean): RpcPersistedModelDefaults | undefined {
	if (!persist) return undefined;
	const settings = session.settingsManager.getGlobalSettings();
	const provider = settings.defaultProvider;
	const modelId = settings.defaultModel;
	const defaultThinkingLevel = settings.defaultThinkingLevel;
	if (!provider || !modelId || defaultThinkingLevel === undefined) return undefined;
	const thinkingLevel = settings.modelThinkingLevels?.[`${normalizeProviderId(provider)}/${modelId}`];
	if (thinkingLevel === undefined) return undefined;
	return { provider, modelId, thinkingLevel, defaultThinkingLevel };
}

/** Commands of removed features that still succeed without effect, so older clients keep working. */
const REMOVED_NO_OP_COMMANDS: ReadonlySet<string> = new Set([
	"set_background_compaction",
	"set_background_compaction_threshold",
]);

/** How long `set_snapshots` waits for its storage check before it reports the storage as not answering. */
const SET_SNAPSHOTS_CHECK_MS = 15_000;

/** A session's snapshot state as RPC reports it, and the settings it came from when they make snapshots active. */
interface RpcSnapshotsResolution {
	readonly state: RpcSnapshotsState;
	readonly activeConfig?: Awaited<ReturnType<typeof resolveEffectiveSnapshotConfig>>;
}

/** The fields set_snapshots applies; any other field is refused rather than ignored. */
const SET_SNAPSHOTS_FIELDS: ReadonlySet<string> = new Set([
	"id",
	"type",
	"on",
	"storage",
	"chain",
	"credential",
	"scope",
	"persist",
]);

function compactOptions(instructions: string | undefined): { query?: string } {
	return typeof instructions === "string" && instructions.trim() ? { query: instructions } : {};
}

/** The trust decisions an interactive engine child made, which its host hands to an engine that replaces it. */
function trustDecisionsState(decisions: SessionTrustDecisions | undefined): Pick<RpcSessionState, "trustDecisions"> {
	if (!decisions || !isInteractiveEngineChild()) return {};
	const count = Object.keys(decisions.projects).length + Object.keys(decisions.extensionSources).length;
	return count > 0 ? { trustDecisions: decisions } : {};
}

/** Older hosts treat even an explicit false in projectTrusted as a settled decision. */
function projectTrustState(
	runtimeHost: AgentSessionRuntime,
	session: AgentSession,
): Pick<RpcSessionState, "projectTrusted" | "pendingProjectResourcesTrusted"> {
	return runtimeHost.isProjectTrustPending?.()
		? { pendingProjectResourcesTrusted: runtimeHost.pendingProjectResourcesTrusted?.() === true }
		: { projectTrusted: session.settingsManager.isProjectTrusted?.() === true };
}

function canRunBeforeOptionalResources(command: EngineRpcCommand): boolean {
	switch (command.type) {
		case "abort":
		case "abort_bash":
		case "abort_compaction":
		case "abort_branch_summary":
		case "abort_retry":
		case "cancel_login_provider":
		case "clear_queue":
		case "get_entries":
		case "get_context_window":
		case "get_history_page":
		case "get_history_chunk":
		case "get_messages":
		case "find_queued_messages":
		case "get_state":
		case "pause_queued_messages":
		case "resume_queued_messages":
		case "set_auto_compaction":
		case "set_compaction_model":
		case "set_decision_model":
		case "set_auto_retry":
		case "set_debug":
		case "set_extension_ui_capabilities":
		case "set_follow_up_mode":
		case "set_snapshots":
		case "set_steering_mode":
			return true;
		case "get_available_models":
			return command.allowPartialResources === true;
		default:
			return REMOVED_NO_OP_COMMANDS.has((command as { type: string }).type);
	}
}

export function createRpcCommandHandler({
	runtimeHost,
	getSession,
	rebindSession,
	output,
	keybindings,
	taskInspectorUi,
	reloadCoordinator,
	inputForm,
	pendingExtensionRequests,
	extensionUICapabilities,
	waitForResources,
	reloadResources,
	shouldRetryResources,
	detachCompaction,
	beginCommand,
	gitWatching,
}: RpcCommandHandlerOptions): ManagedRpcCommandHandler {
	let fallbackShortcutKeybindings: KeybindingsManager | undefined;
	/** The session whose queue hold an `abort` established; the next `prompt` releases it, as a TUI submission does. */
	let abortPausedSession: AgentSession | undefined;
	const providerAuth = new RpcProviderAuth(inputForm, {
		output,
		pending: pendingExtensionRequests ?? new Map(),
	});
	const bashOwners = new RpcBashRequestOwners(output);
	let agentPanelShowing = false;
	let rpcSnapshotsOverride: {
		on?: boolean;
		storage?: string;
		chain?: string;
		credential?: SnapshotCredential;
	} = {};
	/** The snapshot layers of `session` as its saves resolve them, with `rpc` standing in for the RPC layer. */
	const sessionSnapshotLayers = (session: AgentSession, rpc: SnapshotSdkOptions | undefined) => {
		const internal = session as unknown as AgentSessionInternalSurface;
		return {
			cwd: runtimeHost.services.cwd,
			agentDir: runtimeHost.services.agentDir,
			...(internal._snapshotsOptions !== undefined ? { sdk: internal._snapshotsOptions } : {}),
			...(rpc !== undefined && Object.keys(rpc).length > 0 ? { rpc } : {}),
		};
	};
	/** Whether `leave_worktree_folder` paused git watching: only `return_to_worktree_folder` starts it again then. */
	let gitWatchingAwayForQuit = false;
	/**
	 * The session a snapshot command left with its worktree unmounted: its git watching stays stopped until the worktree
	 * is seen mounted again. A new object each time, so a check of an earlier one never decides for a later command.
	 */
	let unmountedWithGitWatchingPaused: { readonly session: AgentSession } | undefined;
	let remountCheck: { readonly left: object; readonly done: Promise<void> } | undefined;
	/** Snapshot commands that have paused git watching and not ended yet: only they start it again. */
	let snapshotCommandsPausing = 0;
	/** Snapshot commands that may detach the worktree, from the moment they arrive until they answer. */
	let snapshotCommandsRunning = 0;
	/**
	 * Set, and never unset, when a quit starts while the engine is out of the worktree: from then on no snapshot command
	 * may detach it, so the engine's way back and the shutdown hooks after it never meet a detach.
	 */
	let quitStarted = false;
	/**
	 * Snapshot commands that may detach the worktree and `return_to_worktree_folder` take turns: the engine never comes
	 * back into the worktree, nor starts watching it, while a command may be detaching it.
	 */
	let worktreeFolderTurn: Promise<unknown> = Promise.resolve();
	/** Turns taken or waited for: a snapshot command, or the engine's way back into the worktree. */
	let worktreeFolderTurns = 0;
	const inWorktreeFolderTurn = <T>(work: () => Promise<T>): Promise<T> => {
		worktreeFolderTurns += 1;
		const turn = worktreeFolderTurn.then(work).finally(() => {
			worktreeFolderTurns -= 1;
		});
		worktreeFolderTurn = turn.catch(() => {});
		return turn;
	};
	/**
	 * Starts git watching again unless the engine is out of the worktree to quit, a snapshot command left the worktree
	 * unmounted, or one is running.
	 */
	const resumeGitWatchingIfFree = (): void => {
		if (gitWatchingAwayForQuit || unmountedWithGitWatchingPaused !== undefined || snapshotCommandsPausing > 0) return;
		gitWatching?.resume();
	};
	/** Whether `session`'s worktree, as its marker names it now, is seen mounted at its folder. */
	const seesWorktreeMounted = async (session: AgentSession): Promise<boolean> => {
		const worktree = await sessionSnapshotWorktree(session, { whenOff: true });
		return worktree !== undefined && (await worktree.showsWorktreeImage().catch(() => false));
	};
	/**
	 * {@link seesWorktreeMounted}, `false` when the controller hasn't answered within 10 seconds, and a later answer is
	 * ignored: a snapshot command's answer never waits longer on it, and a check a later command starts isn't held up by
	 * one that never ends. Watching then stays stopped until a later check sees the worktree mounted.
	 */
	const seesWorktreeMountedSoon = (session: AgentSession): Promise<boolean> =>
		new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => resolve(false), 10_000);
			timer.unref?.();
			seesWorktreeMounted(session)
				.then(resolve, () => resolve(false))
				.finally(() => clearTimeout(timer));
		});
	/**
	 * Forgets that a snapshot command left `left`'s worktree unmounted once it is mounted again, or once the RPC process
	 * runs another session (whose git watching is its own), and starts watching again. A snapshot command that started
	 * meanwhile decides instead: the record is checked, forgotten and watching started in one step, with nothing between.
	 */
	const resumeOnceRemounted = async (left: { readonly session: AgentSession }): Promise<void> => {
		const remounted = getSession() !== left.session || (await seesWorktreeMountedSoon(left.session));
		if (!remounted || unmountedWithGitWatchingPaused !== left) return;
		unmountedWithGitWatchingPaused = undefined;
		resumeGitWatchingIfFree();
	};
	/**
	 * Starts git watching again once the worktree a snapshot command left unmounted is mounted again, whatever mounted it
	 * and from whichever image: a later rollback, or `atomic snapshots restore --into` from a shell. Each command that
	 * arrives looks, without waiting for the answer.
	 */
	const resumeGitWatchingOnceRemounted = (): void => {
		const left = unmountedWithGitWatchingPaused;
		if (left === undefined || remountCheck?.left === left) return;
		const done: Promise<void> = resumeOnceRemounted(left)
			.catch(() => {})
			.finally(() => {
				if (remountCheck?.done === done) remountCheck = undefined;
			});
		remountCheck = { left, done };
	};
	/**
	 * Runs a snapshot command that may detach the session's worktree with the session's git watching paused: on Windows
	 * a watch on the worktree's `.git` keeps its volume in use, so the detach would be refused. This process's own current
	 * folder the mount controller moves out and back itself. A `save` or `restore` that can't detach the worktree with the
	 * session's controller runs as it is; a `release` save detaches it with every controller, and leaves it detached.
	 *
	 * Watching starts again once the worktree is mounted again: as the controller says, within a bound, or, with a
	 * controller that can't say, when a save or restore `worked` (one that can't mount the worktree again fails). A
	 * command that leaves it unmounted leaves watching stopped until it is mounted again (see
	 * {@link resumeGitWatchingOnceRemounted}).
	 */
	const withGitWatchingPaused = async <T>(
		session: AgentSession,
		command: "save" | "release" | "restore",
		work: () => Promise<T>,
		worked: (result: T) => boolean = () => true,
		/** Whether the command runs with snapshots on whatever the automatic switch says, as an explicit fork does. */
		forcesSnapshotsOn = false,
	): Promise<T> => {
		if (quitStarted) {
			throw new SnapshotError({
				code: "busy",
				message: "The session is quitting: it takes no more snapshot commands.",
				retryable: false,
			});
		}
		snapshotCommandsRunning += 1;
		try {
			// The command takes its turn as it arrives, before anything is awaited: a step back into the worktree that
			// arrives after it waits for it. One that can't detach the worktree gives the turn back and runs outside it.
			const inTurn = await inWorktreeFolderTurn(() =>
				pausingGitWatching(session, command, work, worked, forcesSnapshotsOn),
			);
			return inTurn.ran ? inTurn.result : await work();
		} finally {
			snapshotCommandsRunning -= 1;
		}
	};
	const pausingGitWatching = async <T>(
		session: AgentSession,
		command: "save" | "release" | "restore",
		work: () => Promise<T>,
		worked: (result: T) => boolean,
		forcesSnapshotsOn: boolean,
	): Promise<{ readonly ran: true; readonly result: T } | { readonly ran: false }> => {
		// A command that honours the automatic switch touches nothing while it is off; a fork runs with snapshots on.
		const worktree =
			gitWatching !== undefined ? await sessionSnapshotWorktree(session, { whenOff: forcesSnapshotsOn }) : undefined;
		if (worktree === undefined || (command !== "release" && !worktree.mayDetach[command])) return { ran: false };
		gitWatching?.pause();
		// Until this command ends, it alone decides when watching starts again.
		snapshotCommandsPausing += 1;
		unmountedWithGitWatchingPaused = undefined;
		let succeeded = false;
		try {
			const result = await work();
			succeeded = worked(result);
			return { ran: true, result };
		} finally {
			// A fork that restores files replaced the session with one in the same worktree: the worktree as that session
			// sees it decides, and a worktree left unmounted holds watching stopped for it.
			const current = getSession();
			const mounted = worktree.tellsMount
				? await seesWorktreeMountedSoon(current)
				: command !== "release" && succeeded;
			if (!mounted) unmountedWithGitWatchingPaused = { session: current };
			snapshotCommandsPausing -= 1;
			resumeGitWatchingIfFree();
		}
	};
	/**
	 * The chain the session's snapshot commands act on when they name none: a chain a setting names, then the worktree's
	 * own when it was recorded with the storage in use (the same name in another storage is another chain), then the
	 * session ID. `get_state` reports it, and `fork_snapshot` without `fromChain` or `newChain` forks from it.
	 */
	const sessionSnapshotChain = (
		session: AgentSession,
		cfg: { readonly chain?: string; readonly storage?: string },
		marker: { readonly chain: string; readonly storageUrl?: string } | undefined,
	): string | undefined => cfg.chain ?? ownChainInStorage(marker, cfg.storage) ?? (session.sessionId || undefined);
	/** The chain the session's saves, a release among them, go to now; `undefined` when that can't be read. */
	const sessionSaveChain = async (session: AgentSession): Promise<string | undefined> => {
		try {
			const layers = sessionSnapshotLayers(session, rpcSnapshotsOverride);
			const cfg = await resolveEffectiveSnapshotConfig({ ...layers, requireStorageWhenEnabled: false });
			const { stateDir } = await resolveWorktreeStateDir(cfg.imageDir, layers.cwd, cfg);
			return sessionSnapshotChain(session, cfg, await readChainMarker(stateDir));
		} catch {
			return undefined;
		}
	};
	/**
	 * Writes and reads back one test object in the storage of the settings `resolveRpcSnapshots` resolved, so the check
	 * and the state it is reported with describe the same settings, as `atomic snapshots status --check` does, giving up
	 * after {@link SET_SNAPSHOTS_CHECK_MS}. The result is reported in `check` only: `active` and
	 * `configError` keep describing the settings, as `get_state.snapshots` does, because storage that refuses now (an
	 * access grant that hasn't reached the storage service yet, say) can accept the next save without new settings.
	 */
	const checkRpcSnapshotStorage = async (
		session: AgentSession,
		{ state, activeConfig }: RpcSnapshotsResolution,
	): Promise<RpcSetSnapshotsResult> => {
		if (activeConfig === undefined) return state;
		let check: NonNullable<RpcSetSnapshotsResult["check"]>;
		try {
			const store = await openSnapshotObjectStore(toOpenSnapshotObjectStoreOptions(activeConfig));
			try {
				const probe = await probeSnapshotStorage(store, { signal: AbortSignal.timeout(SET_SNAPSHOTS_CHECK_MS) });
				check = {
					ok: probe.ok,
					...(probe.errorCode !== undefined ? { code: probe.errorCode } : {}),
					message: probe.message,
					latencyMs: probe.latencyMs,
				};
			} finally {
				await store.close();
			}
		} catch (error) {
			const failure = toSnapshotError(error);
			check = { ok: false, code: failure.code, message: failure.message };
		}
		const internal = session as unknown as AgentSessionInternalSurface;
		recordSessionSnapshotCheck(internal, check);
		const lastCheck = internal._snapshotNotices?.lastCheck;
		return { ...state, ...(lastCheck !== undefined ? { lastCheck } : {}), check };
	};
	/** Resolves the session's snapshot settings once, for the state RPC reports and the storage check that goes with it. */
	const resolveRpcSnapshots = async (session: AgentSession): Promise<RpcSnapshotsResolution> => {
		const layers = sessionSnapshotLayers(session, rpcSnapshotsOverride);
		const lastCheck = (session as unknown as AgentSessionInternalSurface)._snapshotNotices?.lastCheck;
		try {
			const cfg = await resolveEffectiveSnapshotConfig({ ...layers, requireStorageWhenEnabled: false });
			const storageError = cfg.storageError ? toSnapshotError(cfg.storageError) : undefined;
			const credential =
				cfg.credentialSummary ??
				(cfg.credentialFile !== undefined ? { type: "file", source: "file" as const } : undefined);
			let last: RpcSnapshotsState["last"];
			let marker: Awaited<ReturnType<typeof readChainMarker>>;
			try {
				const { stateDir } = await resolveWorktreeStateDir(cfg.imageDir, layers.cwd, cfg);
				marker = await readChainMarker(stateDir);
				// The worktree's last save, when it went to the storage in use: one in another storage is another chain's.
				if (marker?.snapshotId && ownChainInStorage(marker, cfg.storage) !== undefined) {
					last = {
						snapshotId: marker.snapshotId,
						savedAt: marker.updatedAt,
						generation: marker.generation,
						baseId: marker.baseId,
						...(marker.engine ? { engine: marker.engine } : {}),
					};
				}
			} catch {
				// No disk-image chain marker yet: leave `last` unset.
			}
			const effectiveChain = sessionSnapshotChain(session, cfg, marker);
			const effectiveChainSource = cfg.chain !== undefined ? cfg.chainSource : ("default" as const);
			const state: RpcSnapshotsState = {
				on: cfg.on,
				active: cfg.active,
				source: cfg.onSource,
				...(cfg.storage !== undefined ? { storage: cfg.storage } : {}),
				...(cfg.storageType !== undefined ? { storageType: cfg.storageType } : {}),
				storageSource: cfg.storageSource,
				...(effectiveChain !== undefined ? { chain: effectiveChain } : {}),
				chainSource: effectiveChainSource,
				...(credential !== undefined ? { credential } : {}),
				...(last !== undefined ? { last } : {}),
				...(storageError !== undefined
					? { configError: { code: storageError.code, message: storageError.message } }
					: {}),
				...(lastCheck !== undefined ? { lastCheck } : {}),
			};
			return cfg.active ? { state, activeConfig: cfg } : { state };
		} catch (error) {
			const snapErr = toSnapshotError(error);
			const request = await resolveEffectiveSnapshotsOnRequest(layers);
			return {
				state: {
					on: request.on,
					active: false,
					source: request.source,
					storageSource: "default",
					configError: { code: snapErr.code, message: snapErr.message },
					...(lastCheck !== undefined ? { lastCheck } : {}),
				},
			};
		}
	};
	const currentRpcSnapshotsState = async (session: AgentSession): Promise<RpcSnapshotsState> =>
		(await resolveRpcSnapshots(session)).state;
	const getShortcutBindings = async () => {
		if (keybindings) return keybindings.getEffectiveConfig();
		fallbackShortcutKeybindings ??= new KeybindingsManager(
			{},
			join(runtimeHost.services.agentDir, "keybindings.json"),
		);
		await fallbackShortcutKeybindings.reloadAsync();
		return fallbackShortcutKeybindings.getEffectiveConfig();
	};
	/**
	 * Restoring files saves the worktree before and after, and on macOS and Windows those saves detach it, so the restore
	 * runs as a save does ({@link withGitWatchingPaused}): the session's git watching stops while it runs, and starts
	 * again once the worktree is mounted again, or, with a controller that can't say, once the restore `worked`.
	 */
	const whileRestoringFiles = async <T>(
		restoreFiles: boolean | undefined,
		run: () => Promise<T>,
		worked?: (result: T) => boolean,
	): Promise<T> =>
		restoreFiles === true ? await withGitWatchingPaused(getSession(), "save", run, worked) : await run();

	const runCommand = async (
		command: EngineRpcCommand,
		phase?: SessionLoadPhase,
	): Promise<EngineRpcResponse | undefined> => {
		const id = command.id;
		const retryFailedResources = command.type === "reload" && shouldRetryResources?.() === true;
		if (command.type !== "prompt" && !retryFailedResources && !canRunBeforeOptionalResources(command)) {
			const pendingResources = waitForResources?.();
			if (pendingResources) await pendingResources;
		}
		const session = getSession();
		resumeGitWatchingOnceRemounted();
		switch (command.type) {
			case "open_task_inspector": {
				if (!keybindings || !taskInspectorUi)
					return createRpcErrorResponse(id, command.type, "Task inspection requires an interactive host");
				const ui = session.extensionRunner.getUIContext();
				void showEngineTaskInspector(
					session,
					engineTaskInspectorUi(ui, taskInspectorUi),
					command.taskId,
					command.waitedShellOf === undefined ? {} : { waitedShellOf: command.waitedShellOf },
				).catch((error: unknown) => ui.notify(sourceError(error).message, "error"));
				return createRpcSuccessResponse(id, command.type);
			}
			case "open_agent_panel": {
				if (!keybindings || !taskInspectorUi)
					return createRpcErrorResponse(id, command.type, "The agent panel requires an interactive host");
				if (agentPanelShowing) return createRpcSuccessResponse(id, command.type);
				agentPanelShowing = true;
				const ui = session.extensionRunner.getUIContext();
				void showAgentPanel(session, engineTaskInspectorUi(ui, taskInspectorUi))
					.catch((error: unknown) => ui.notify(sourceError(error).message, "error"))
					.finally(() => {
						agentPanelShowing = false;
					});
				return createRpcSuccessResponse(id, command.type);
			}
			case "agent_view_open":
			case "agent_view_close":
			case "agent_view_prompt":
			case "agent_view_resume":
			case "agent_view_clear_queue":
			case "agent_view_pause":
			case "agent_view_commands":
			case "agent_view_last_message":
			case "get_task_prompts":
			case "set_viewed_agent":
				return handleAgentViewCommand(command, session);
			case "set_stop_all_notice": {
				session.extensionRunner.getUIContext().setStatus(STOP_ALL_STATUS_KEY, command.text);
				return createRpcSuccessResponse(id, command.type);
			}
			case "stop_all_background": {
				return createRpcSuccessResponse(id, command.type, await stopAllBackgroundWork(session));
			}
			case "leave_worktree_folder": {
				if (!isInteractiveEngineChild()) {
					return createRpcErrorResponse(
						id,
						command.type,
						"Leaving the worktree folder requires an interactive host",
					);
				}
				// In turn with the engine's steps back and the snapshot commands: a step back still under way can't undo it.
				const left = await inWorktreeFolderTurn(async () => {
					const worktree = await sessionSnapshotWorktree(session);
					// Its git watching is in the worktree whatever its own folder is: it stops until the engine is back.
					if (worktree !== undefined) {
						gitWatching?.pause();
						gitWatchingAwayForQuit = true;
					}
					const left = leaveWorktreeFolder(worktree);
					// From now until it is back in the mounted worktree, a quit (the host gone, a signal) runs the shutdown hooks
					// of extensions the person added only if the engine then gets back into the worktree it sees mounted: they'd
					// run from the folder that holds it.
					if (left && worktree !== undefined) {
						withholdAddedQuitHooks(session, worktree, async () => {
							// No snapshot command starts from now on. A quit can't wait for one that arrived before and may be
							// detaching the worktree, or waiting to: the engine then stays out, and the hooks stay withheld.
							quitStarted = true;
							if (snapshotCommandsRunning > 0 || worktreeFolderTurns > 0) return false;
							return (await inWorktreeFolderTurn(() => returnToWorktreeFolder({ checkMount: true }))) === "back";
						});
					}
					return left;
				});
				return createRpcSuccessResponse(id, command.type, { left });
			}
			case "return_to_worktree_folder": {
				if (!isInteractiveEngineChild()) {
					return createRpcErrorResponse(
						id,
						command.type,
						"Returning to the worktree folder requires an interactive host",
					);
				}
				// Only once no snapshot command may be detaching the worktree, so it is in the worktree it sees.
				const returned = await inWorktreeFolderTurn(async () => {
					// Once a quit has started, it alone decides whether the engine gets back in and its hooks all run.
					if (quitStarted) return false;
					// A save that didn't detach the worktree left it as it was: the engine only has to get back in, unless a
					// snapshot command of its own left it unmounted. Getting back in, all shutdown hooks running again and git
					// watching starting again are one step, which a quit that started while it checked the mount prevents: the
					// engine then leaves the folder again.
					const where = await returnToWorktreeFolder({
						checkMount: command.detached !== false || unmountedWithGitWatchingPaused !== undefined,
						commitBack: () => {
							if (quitStarted) return false;
							releaseQuitShutdownHooks(session.extensionRunner);
							gitWatchingAwayForQuit = false;
							// What a snapshot command left unmounted is mounted now: the engine checked the mount to get back in.
							unmountedWithGitWatchingPaused = undefined;
							resumeGitWatchingIfFree();
							return true;
						},
					});
					return where === "back";
				});
				return createRpcSuccessResponse(id, command.type, { returned });
			}
			case "prompt": {
				const finishCommand = beginCommand?.();
				let preflightSucceeded = false;
				let acceptedAsQueued = false;
				void (async () => {
					const pendingResources = waitForResources?.();
					if (pendingResources) await pendingResources;
					if (rejectUnsupportedProviderPrompt(runtimeHost, output, id)) return;
					const promptSession = getSession();
					if (abortPausedSession === promptSession) {
						abortPausedSession = undefined;
						await promptSession.resumeQueuedMessages();
					}
					await promptSession.prompt(command.message, {
						images: command.images,
						streamingBehavior: command.streamingBehavior,
						...(typeof command.queuedMessageId === "string" ? { queuedMessageId: command.queuedMessageId } : {}),
						...(typeof command.originSendId === "string" ? { originSendId: command.originSendId } : {}),
						source: "rpc",
						preflightResult: (didSucceed, disposition) => {
							if (didSucceed) {
								preflightSucceeded = true;
								acceptedAsQueued = disposition === "queued";
								output(createRpcSuccessResponse(id, "prompt", { disposition }));
							}
						},
					});
				})()
					.catch((promptError: unknown) => {
						if (!preflightSucceeded) {
							output(createRpcErrorResponse(id, "prompt", formatRpcErrorMessage(promptError), promptError));
						} else if (acceptedAsQueued) {
							// Input held during compaction is answered as queued before its turn is prepared. If that
							// preparation fails, the session keeps the input queued; tell the client why, once (#4251).
							output({
								type: "agent_continue_error",
								source: "post_compaction",
								errorMessage: `Failed to send queued message: ${formatRpcErrorMessage(promptError)}`,
							});
						}
					})
					.finally(() => finishCommand?.());
				return undefined;
			}

			case "steer": {
				const disposition = await session.steer(command.message, command.images, { source: "rpc" });
				return createRpcSuccessResponse(id, "steer", { disposition });
			}

			case "follow_up": {
				const disposition = await session.followUp(command.message, command.images, { source: "rpc" });
				return createRpcSuccessResponse(id, "follow_up", { disposition });
			}

			case "abort": {
				// Hold queued messages before aborting, as the TUI does, so a protected notice still queued is saved
				// when the session closes instead of failing its disposal (#5166).
				if (!session.queuedMessagesPaused) abortPausedSession = session;
				await session.abort({ pauseQueuedMessages: true });
				return createRpcSuccessResponse(id, "abort");
			}
			case "new_session": {
				const options = command.parentSession !== undefined ? { parentSession: command.parentSession } : undefined;
				const result = await runtimeHost.newSession(options);
				if (!result.cancelled) {
					await rebindSession();
				}
				return createRpcSuccessResponse(id, "new_session", result);
			}
			case "delete_session": {
				const sessionId = command.sessionId ?? id;
				if (!sessionId) return createRpcErrorResponse(id, "delete_session", "delete_session requires sessionId");
				await session.sessionManager.deleteSession(sessionId);
				return createRpcSuccessResponse(id, "delete_session");
			}

			case "get_session_summary": {
				// An unsaved (--no-session) session never appears in /resume, so it has no summary to report (#4726).
				const summary = session.sessionManager.isPersisted() ? (session.sessionSummary ?? null) : null;
				return createRpcSuccessResponse(id, command.type, { summary });
			}
			case "list_sessions": {
				const sessions = await SessionManager.list(
					runtimeHost.services.cwd,
					session.sessionManager.getSessionStore(),
				);
				return createRpcSuccessResponse(id, command.type, {
					sessions: sessions.map((info) => ({
						...info,
						created: info.created.toISOString(),
						modified: info.modified.toISOString(),
					})),
				});
			}
			case "list_usage_accounts":
			case "get_usage": {
				try {
					const usage = await import("../../core/subscription-usage.js");
					const { modelRuntime, model } = session;
					if (command.type === "list_usage_accounts") {
						return createRpcSuccessResponse(id, command.type, {
							accounts: await usage.listUsageAccounts(
								modelRuntime,
								model?.provider,
								undefined,
								command.subscriptionsOnly === true,
							),
						});
					}
					const report = await usage.loadSubscriptionUsage(modelRuntime, model?.provider, {
						accounts: typeof command.provider === "string" ? [command.provider] : undefined,
						maxAgeMs: command.refresh === true ? 0 : undefined,
						observedOnly: command.observedOnly === true,
						subscriptionsOnly: command.subscriptionsOnly === true,
					});
					return createRpcSuccessResponse(id, command.type, report);
				} catch {
					return createRpcErrorResponse(id, command.type, "Could not read subscription accounts.");
				}
			}
			case "get_state": {
				const extensionResult = session.resourceLoader.getExtensions();
				const state: RpcSessionState = {
					model: session.model,
					modelFallbackMessage: runtimeHost.modelFallbackMessage,
					modelFallbackReason: runtimeHost.modelFallbackReason,
					thinkingLevel: session.thinkingLevel,
					isStreaming: session.isStreaming,
					retryStatus: session.retryStatus,
					turnStartedAt: session.turnStartedAt,
					isCompacting: session.isCompacting,
					compactionReason: session.compactionReason,
					...(session.compactionStartedAt === undefined
						? {}
						: { compactionStartedAt: session.compactionStartedAt }),
					steeringMode: session.steeringMode,
					followUpMode: session.followUpMode,
					...(session.sessionFile ? { sessionLocation: session.sessionFile } : {}),
					sessionId: session.sessionId,
					sessionName: session.sessionName,
					autoCompactionEnabled: session.autoCompactionEnabled,
					messageCount: session.messages.length,
					pendingMessageCount: session.pendingMessageCount,
					queuedMessagesPaused: session.queuedMessagesPaused,
					...projectTrustState(runtimeHost, session),
					...trustDecisionsState(runtimeHost.trustDecisions?.()),
					...(isInteractiveEngineChild()
						? { legacyWorkflowFileCount: session.resourceLoader.getLegacyWorkflowFiles?.()?.total }
						: {}),
					resourceOverlaps: extensionResult.overlaps ?? [],
					resourceErrors: extensionResult.errors,
					resourceWarnings: extensionResult.warnings ?? [],
					resourceContextWarnings: (session.resourceLoader.getContextDiagnostics?.() ?? []).map(
						(diagnostic) => diagnostic.message,
					),
					resourceExtensions: extensionResult.extensions.map((extension) => ({
						path: extension.path,
						sourceInfo: extension.sourceInfo,
						hidden: extension.hidden === true,
					})),
					snapshots: await currentRpcSnapshotsState(session),
				};
				return createRpcSuccessResponse(id, "get_state", state);
			}
			case "set_model": {
				if (command.thinkingLevel !== undefined && !THINKING_LEVELS.includes(command.thinkingLevel)) {
					return createRpcErrorResponse(
						id,
						"set_model",
						`Invalid thinkingLevel: expected one of ${THINKING_LEVELS.join(", ")}`,
					);
				}
				const models = await session.modelRuntime.getAvailableSnapshot();
				const model = models.find(
					(candidate) => candidate.provider === command.provider && candidate.id === command.modelId,
				);
				if (!model) {
					return createRpcErrorResponse(
						id,
						"set_model",
						`Model not found: ${command.provider}/${command.modelId}`,
					);
				}
				await session.setModel(model, {
					recheckRateLimits: true,
					...(command.persist === true ? { persist: true } : {}),
					...(command.thinkingLevel !== undefined ? { thinkingLevel: command.thinkingLevel } : {}),
				});
				runtimeHost.resolveModelFallback();
				const persistedDefaults = persistedModelDefaults(session, command.persist === true);
				return createRpcSuccessResponse(id, "set_model", {
					...(session.model ?? model),
					...(persistedDefaults ? { persistedDefaults } : {}),
				});
			}
			case "cycle_model": {
				const previousModel = session.model;
				const result = await session.cycleModel(
					command.direction,
					command.persist === true ? { persist: true } : {},
				);
				runtimeHost.resolveModelFallbackAfterExplicitModelSelection(previousModel, result?.model);
				const persistedDefaults = result ? persistedModelDefaults(session, command.persist === true) : undefined;
				return createRpcSuccessResponse(
					id,
					"cycle_model",
					result ? { ...result, ...(persistedDefaults ? { persistedDefaults } : {}) } : null,
				);
			}
			case "get_available_models":
				return createRpcSuccessResponse(id, "get_available_models", createRpcModelCatalog(session));

			case "set_scoped_models": {
				if (!Array.isArray(command.models)) {
					return createRpcErrorResponse(id, "set_scoped_models", "Invalid models: expected an array");
				}
				if (
					command.enabledModels !== undefined &&
					command.enabledModels !== null &&
					(!Array.isArray(command.enabledModels) ||
						!command.enabledModels.every((value) => typeof value === "string"))
				) {
					return createRpcErrorResponse(
						id,
						"set_scoped_models",
						"Invalid enabledModels: expected an array of strings or null",
					);
				}
				const models = await session.modelRuntime.getAvailableSnapshot();
				const scopedModels: Array<{ model: Model<Api>; thinkingLevel?: (typeof THINKING_LEVELS)[number] }> = [];
				for (const entry of command.models) {
					if (
						!entry ||
						typeof entry !== "object" ||
						typeof entry.provider !== "string" ||
						typeof entry.modelId !== "string"
					) {
						return createRpcErrorResponse(
							id,
							"set_scoped_models",
							"Invalid models entry: expected { provider, modelId, thinkingLevel? }",
						);
					}
					if (entry.thinkingLevel !== undefined && !THINKING_LEVELS.includes(entry.thinkingLevel)) {
						return createRpcErrorResponse(
							id,
							"set_scoped_models",
							`Invalid thinkingLevel: expected one of ${THINKING_LEVELS.join(", ")}`,
						);
					}
					const model =
						models.find((candidate) => candidate.provider === entry.provider && candidate.id === entry.modelId) ??
						session.modelRuntime.getModel(entry.provider, entry.modelId);
					if (model) {
						scopedModels.push({
							model,
							...(entry.thinkingLevel !== undefined ? { thinkingLevel: entry.thinkingLevel } : {}),
						});
					}
				}
				session.setScopedModels(scopedModels);
				if (command.enabledModels !== undefined) {
					const nextEnabledModels = command.enabledModels === null ? undefined : [...command.enabledModels];
					const currentEnabledModels = session.settingsManager.getGlobalSettings().enabledModels;
					const unchanged =
						nextEnabledModels === undefined
							? currentEnabledModels === undefined
							: currentEnabledModels !== undefined &&
								currentEnabledModels.length === nextEnabledModels.length &&
								currentEnabledModels.every((value, index) => value === nextEnabledModels[index]);
					if (!unchanged) {
						settingsWriteOwner.run(session, () => session.settingsManager.setEnabledModels(nextEnabledModels));
					}
				}
				return createRpcSuccessResponse(id, "set_scoped_models", createRpcModelCatalog(session));
			}

			case "login_provider": {
				const result =
					command.authType === "oauth"
						? await providerAuth.loginOAuth(session, command.provider, command.loginId)
						: await providerAuth.login(session, command.provider, command.loginId);
				return createRpcSuccessResponse(id, "login_provider", result);
			}

			case "save_provider_credential":
				return createRpcSuccessResponse(
					id,
					"save_provider_credential",
					await providerAuth.save(session, command.provider, command.credential, {
						refreshCatalog: command.refreshCatalog,
					}),
				);

			case "cancel_login_provider":
				providerAuth.cancel(command.provider, command.loginId);
				return createRpcSuccessResponse(id, "cancel_login_provider");

			case "logout_provider": {
				const result = await runtimeHost.logoutProvider(command.provider);
				return createRpcSuccessResponse(id, "logout_provider", result);
			}
			case "refresh_models": {
				const controller = command.timeoutMs === undefined ? undefined : new AbortController();
				const timedOut = Symbol("model refresh timed out");
				let timeout: LongTimeout | undefined;
				const timeoutResult =
					controller && command.timeoutMs !== undefined
						? new Promise<typeof timedOut>((resolve) => {
								timeout = setLongTimeout(() => {
									controller.abort();
									resolve(timedOut);
								}, command.timeoutMs!);
							})
						: undefined;
				try {
					const refresh = (async () => {
						await session.modelRuntime.reloadCredentials({ refreshAvailability: false });
						if (controller?.signal.aborted) return { aborted: true, errors: new Map<string, Error>() };
						return refreshRetryingSuperseded(session.modelRuntime, {
							allowNetwork: command.allowNetwork,
							force: command.force,
							signal: controller?.signal,
						});
					})();
					const outcome = timeoutResult ? await Promise.race([refresh, timeoutResult]) : await refresh;
					const result = outcome === timedOut ? { aborted: true, errors: new Map<string, Error>() } : outcome;
					return createRpcSuccessResponse(id, "refresh_models", {
						aborted: result.aborted,
						errors: [...result.errors].map(([provider, error]) => ({ provider, message: error.message })),
						...createRpcModelCatalog(session),
					});
				} finally {
					timeout?.clear();
				}
			}

			case "set_thinking_level": {
				if (typeof command.level !== "string" || !THINKING_LEVELS.includes(command.level)) {
					return createRpcErrorResponse(
						id,
						"set_thinking_level",
						`Invalid level: expected one of ${THINKING_LEVELS.join(", ")}`,
					);
				}
				await session.setThinkingLevel(command.level, command.persist === true ? { persist: true } : {});
				const model = session.model;
				return createRpcSuccessResponse(id, "set_thinking_level", {
					level: session.thinkingLevel,
					...(model ? { provider: model.provider, modelId: model.id } : {}),
				});
			}

			case "cycle_thinking_level": {
				const level = await session.cycleThinkingLevel();
				return createRpcSuccessResponse(id, "cycle_thinking_level", level ? { level } : null);
			}

			case "get_available_thinking_levels": {
				return createRpcSuccessResponse(id, "get_available_thinking_levels", {
					levels: session.getAvailableThinkingLevels(),
				});
			}

			case "set_steering_mode": {
				session.setSteeringMode(command.mode);
				return createRpcSuccessResponse(id, "set_steering_mode");
			}

			case "set_follow_up_mode": {
				session.setFollowUpMode(command.mode);
				return createRpcSuccessResponse(id, "set_follow_up_mode");
			}

			case "compact": {
				if (detachCompaction) {
					const finishCommand = beginCommand?.();
					void session
						.compact(compactOptions(command.instructions))
						.then(
							(result) => output(createRpcSuccessResponse(id, "compact", result)),
							(compactError: unknown) =>
								output(
									createRpcErrorResponse(id, "compact", formatRpcErrorMessage(compactError), compactError),
								),
						)
						.finally(() => finishCommand?.());
					return undefined;
				}
				const result = await session.compact(compactOptions(command.instructions));
				return createRpcSuccessResponse(id, "compact", result);
			}

			case "set_auto_compaction":
				session.setAutoCompactionEnabled(command.enabled);
				return createRpcSuccessResponse(id, "set_auto_compaction");
			case "set_compaction_model": {
				if (typeof command.model !== "string" || command.model.trim() !== command.model) {
					const error = new CompactionConfigError({
						source: "rpc",
						field: "compactionModel",
						...(command.scope === "global" || command.scope === "project" ? { scope: command.scope } : {}),
					});
					return createRpcErrorResponse(id, "set_compaction_model", error.message, error);
				}
				if (command.scope !== undefined && command.scope !== "global" && command.scope !== "project") {
					const error = new CompactionConfigError({ source: "rpc", field: "scope" });
					return createRpcErrorResponse(id, "set_compaction_model", error.message, error);
				}
				if (command.persist !== undefined && typeof command.persist !== "boolean") {
					const error = new CompactionConfigError({ source: "rpc", field: "persist" });
					return createRpcErrorResponse(id, "set_compaction_model", error.message, error);
				}
				session.setCompactionModel(
					command.model,
					command.scope,
					command.persist === undefined ? undefined : { persist: command.persist },
				);
				return createRpcSuccessResponse(id, "set_compaction_model");
			}
			case "set_decision_model": {
				if (command.scope !== undefined && command.scope !== "global" && command.scope !== "project") {
					const error = new DecisionConfigError({ code: "invalid-setting", source: "rpc", field: "scope" });
					return createRpcErrorResponse(id, "set_decision_model", error.message, error);
				}
				if (command.persist !== undefined && typeof command.persist !== "boolean") {
					const error = new DecisionConfigError({ code: "invalid-setting", source: "rpc", field: "persist" });
					return createRpcErrorResponse(id, "set_decision_model", error.message, error);
				}
				let validatedModel: string;
				try {
					validatedModel = validateDecisionModelFormat(command.model, "rpc", command.scope);
				} catch (error) {
					if (error instanceof DecisionError) {
						return createRpcErrorResponse(id, "set_decision_model", error.message, error);
					}
					throw error;
				}
				if (validatedModel !== "" && waitForResources) {
					const parts = splitProviderModelId(validatedModel);
					if (parts && !session.modelRuntime.getModelOfType("classifier", parts.provider, parts.modelId)) {
						await waitForResources();
					}
				}
				try {
					session.setDecisionModel(
						validatedModel,
						command.scope,
						command.persist === undefined ? undefined : { persist: command.persist },
					);
				} catch (error) {
					if (error instanceof DecisionError) {
						return createRpcErrorResponse(id, "set_decision_model", error.message, error);
					}
					throw error;
				}
				return createRpcSuccessResponse(id, "set_decision_model");
			}
			case "abort_compaction":
				session.abortCompaction();
				return createRpcSuccessResponse(id, "abort_compaction");
			case "abort_branch_summary":
				session.abortBranchSummary();
				return createRpcSuccessResponse(id, "abort_branch_summary");
			case "set_extension_ui_capabilities":
				if (extensionUICapabilities && command.questionnaire !== undefined)
					extensionUICapabilities.questionnaire = command.questionnaire === true;
				return createRpcSuccessResponse(id, "set_extension_ui_capabilities");

			case "set_debug":
				setDebugSetting(command.enabled, "rpc");
				return createRpcSuccessResponse(id, "set_debug");

			case "set_auto_retry":
				session.setAutoRetryEnabled(command.enabled);
				return createRpcSuccessResponse(id, "set_auto_retry");

			case "set_snapshots": {
				if (command.scope !== undefined && command.scope !== "global" && command.scope !== "project") {
					return createRpcErrorResponse(id, "set_snapshots", 'Invalid scope: expected "global" or "project".');
				}
				if (command.persist !== undefined && typeof command.persist !== "boolean") {
					return createRpcErrorResponse(id, "set_snapshots", "Invalid persist option: expected boolean.");
				}
				if ("enabled" in command) {
					const renamed = new SnapshotConfigError({
						code: "invalid-setting",
						source: "rpc",
						field: "set_snapshots.enabled",
						summary: "The set_snapshots option `enabled` is named `on`",
						hint: "Send `on: true` to turn worktree snapshots on, or `on: false` to turn them off.",
					});
					return createRpcErrorResponse(id, "set_snapshots", renamed.message, renamed);
				}
				const unsupported = Object.keys(command).find((field) => !SET_SNAPSHOTS_FIELDS.has(field));
				if (unsupported !== undefined) {
					const refused = new SnapshotConfigError({
						code: "invalid-setting",
						source: "rpc",
						field: `set_snapshots.${unsupported}`,
						summary: `set_snapshots doesn't take \`${unsupported}\`, so it was not applied`,
						hint:
							unsupported === "encryption"
								? "Turn on client-side encryption with ATOMIC_SNAPSHOTS_ENCRYPTION_KEY, snapshots.encryption in settings.json, or the SDK's snapshots.encryption before the session starts."
								: "Send only on, storage, chain, credential, scope and persist.",
					});
					return createRpcErrorResponse(id, "set_snapshots", refused.message, refused);
				}
				if (command.on !== undefined && typeof command.on !== "boolean") {
					return createRpcErrorResponse(id, "set_snapshots", "Invalid on option: expected boolean.");
				}
				if (command.storage !== undefined && command.storage !== null && typeof command.storage !== "string") {
					return createRpcErrorResponse(
						id,
						"set_snapshots",
						"Invalid storage option: expected URL string or null.",
					);
				}
				if (command.chain !== undefined && command.chain !== null && typeof command.chain !== "string") {
					return createRpcErrorResponse(id, "set_snapshots", "Invalid chain option: expected string or null.");
				}
				try {
					const nextRpcOverride: typeof rpcSnapshotsOverride = { ...rpcSnapshotsOverride };
					if (command.on !== undefined) nextRpcOverride.on = command.on;
					if (command.storage === null) delete nextRpcOverride.storage;
					else if (command.storage !== undefined) nextRpcOverride.storage = command.storage;
					if (command.chain === null) delete nextRpcOverride.chain;
					else if (command.chain !== undefined) nextRpcOverride.chain = command.chain;
					if (command.credential !== undefined) nextRpcOverride.credential = command.credential;

					const preview = await resolveEffectiveSnapshotConfig({
						...sessionSnapshotLayers(session, nextRpcOverride),
						requireStorageWhenEnabled: true,
					});
					if (command.credential !== undefined) {
						if (!preview.storageType || !preview.storage) {
							return createRpcErrorResponse(
								id,
								"set_snapshots",
								"Configure snapshots.storage before pushing a snapshot credential.",
							);
						}
						const validated = validateHostCredential(
							command.credential,
							preview.storageType,
							preview.storage,
							"RPC snapshot credential",
						);
						nextRpcOverride.credential = validated.credential;
					}
					if (command.persist === true) {
						if (command.on !== undefined || command.storage !== undefined || command.chain !== undefined) {
							session.settingsManager.setSnapshotStorageSettings(
								{
									...(command.on !== undefined ? { on: command.on } : {}),
									...(command.storage !== undefined ? { storage: command.storage } : {}),
									...(command.chain !== undefined ? { chain: command.chain } : {}),
								},
								command.scope ?? "global",
								{ persist: true },
							);
						}
						rpcSnapshotsOverride =
							nextRpcOverride.credential !== undefined ? { credential: nextRpcOverride.credential } : {};
					} else {
						// Default is session-scoped (matches set_model / set_thinking_level): never writes settings.json.
						rpcSnapshotsOverride = nextRpcOverride;
					}
					// Sync runtime override into the live AgentSession so turn-end & save_snapshot use rotated credentials.
					(session as unknown as AgentSessionInternalSurface)._setRuntimeSnapshotsOverride?.(
						Object.keys(rpcSnapshotsOverride).length > 0 ? { ...rpcSnapshotsOverride } : undefined,
					);
					const nextState = await checkRpcSnapshotStorage(session, await resolveRpcSnapshots(session));
					return createRpcSuccessResponse(id, "set_snapshots", nextState);
				} catch (error) {
					if (isSnapshotError(error) || isSnapshotConfigError(error) || isSnapshotStoreError(error)) {
						return createRpcErrorResponse(id, "set_snapshots", error.message, error);
					}
					throw error;
				}
			}

			case "save_snapshot": {
				const reason = command.reason ?? "manual";
				if (reason !== "manual" && reason !== "release" && reason !== "turn-end") {
					return createRpcErrorResponse(
						id,
						"save_snapshot",
						'Invalid reason: expected "manual", "release", or "turn-end".',
					);
				}
				if (command.stopBackgroundWork !== undefined && typeof command.stopBackgroundWork !== "boolean") {
					return createRpcErrorResponse(
						id,
						"save_snapshot",
						"Invalid stopBackgroundWork option: expected boolean.",
					);
				}
				if (command.newChain !== undefined && typeof command.newChain !== "boolean") {
					return createRpcErrorResponse(id, "save_snapshot", "Invalid newChain option: expected boolean.");
				}
				if (command.full !== undefined && typeof command.full !== "boolean") {
					return createRpcErrorResponse(id, "save_snapshot", "Invalid full option: expected boolean.");
				}
				let report: Awaited<ReturnType<AgentSession["snapshots"]["save"]>>;
				try {
					report = await withGitWatchingPaused(
						session,
						reason === "release" ? "release" : "save",
						() =>
							// The session's own save, with errors that name what an RPC client can send.
							runSessionSnapshotSave(session as unknown as AgentSessionInternalSurface, {
								reason,
								stopBackgroundWork: command.stopBackgroundWork,
								newChain: command.newChain,
								surface: "rpc",
								...(command.full === true ? { full: true } : {}),
							}),
						(saved) => saved.saved,
					);
				} catch (error) {
					return createRpcErrorResponse(id, "save_snapshot", formatRpcErrorMessage(error), error);
				}
				if (!report.saved && report.error) {
					return createRpcErrorResponse(id, "save_snapshot", report.error.message, report.error);
				}
				return createRpcSuccessResponse(id, "save_snapshot", report);
			}
			case "list_snapshots": {
				try {
					const sdkOptions = (session as unknown as { _snapshotsOptions?: SnapshotSdkOptions })._snapshotsOptions;
					// The chain the command names wins, then a setting's, then the worktree's own in this storage, then the
					// session ID; the SDK and RPC layers stay apart, as the session's saves keep them.
					const listed = await listSnapshotsInternal({
						cwd: runtimeHost.services.cwd,
						chain: command.chain,
						defaultChain: session.sessionId || undefined,
						ownChainInStorageOnly: true,
						agentDir: runtimeHost.services.agentDir,
						...(sdkOptions !== undefined ? { snapshots: sdkOptions } : {}),
						rpc: rpcSnapshotsOverride,
					});
					return createRpcSuccessResponse(id, "list_snapshots", listed);
				} catch (error) {
					return createRpcErrorResponse(id, "list_snapshots", formatRpcErrorMessage(error), error);
				}
			}
			case "rollback_snapshot": {
				try {
					const sdkOptions = (session as unknown as { _snapshotsOptions?: SnapshotSdkOptions })._snapshotsOptions;
					// The rollback takes its turn in the worktree's folder before it awaits anything, so a step back sent after
					// it can't run first.
					const report = await withGitWatchingPaused(session, "restore", async () => {
						// A release saves the session's own chain, in the storage the rollback reads too: only when the rollback
						// reads that chain does releasing the worktree and rolling back again work.
						const releaseChain = await sessionSaveChain(session);
						return rollbackSnapshotInternal({
							surface: "rpc",
							cwd: runtimeHost.services.cwd,
							chain: command.chain,
							defaultChain: session.sessionId || undefined,
							ownChainInStorageOnly: true,
							// The command came over the wire untyped: rollbackSnapshot checks it names one well-typed target.
							...({
								generation: command.generation,
								snapshotId: command.snapshotId,
							} as import("../../core/snapshots/types.js").SnapshotRollbackTarget),
							agentDir: runtimeHost.services.agentDir,
							...(sdkOptions !== undefined ? { snapshots: sdkOptions } : {}),
							rpc: rpcSnapshotsOverride,
							overRpc: true,
							releaseSavesTarget: releaseChain !== undefined && (command.chain ?? releaseChain) === releaseChain,
						});
					});
					return createRpcSuccessResponse(id, "rollback_snapshot", report);
				} catch (error) {
					return createRpcErrorResponse(id, "rollback_snapshot", formatRpcErrorMessage(error), error);
				}
			}
			case "get_saved_files": {
				try {
					const saved = await session.snapshots.savedFilesAt(command.entryId);
					return createRpcSuccessResponse(id, "get_saved_files", { saved: saved ?? null });
				} catch (error) {
					return createRpcErrorResponse(id, "get_saved_files", formatRpcErrorMessage(error), error);
				}
			}
			case "restore_files": {
				try {
					// A refused save names what an RPC client can send.
					const report = await whileRestoringFiles(true, () =>
						session.snapshots.restoreFiles({ generation: command.generation, surface: "rpc" }),
					);
					return createRpcSuccessResponse(id, "restore_files", report);
				} catch (error) {
					return createRpcErrorResponse(id, "restore_files", formatRpcErrorMessage(error), error);
				}
			}
			case "fork_snapshot": {
				try {
					const sdkOptions = (session as unknown as { _snapshotsOptions?: SnapshotSdkOptions })._snapshotsOptions;
					const fork = () =>
						forkSnapshotInternal({
							surface: "rpc",
							...(command.fromChain !== undefined ? { fromChain: command.fromChain } : {}),
							// Without `fromChain` or `newChain`, a fork copies a generation of the session's chain, read from
							// the same settings, in the session's folder, as the storage it is read from.
							configCwd: runtimeHost.services.cwd,
							sourceFromSession: { defaultChain: session.sessionId || undefined },
							...(command.newChain !== undefined
								? { newChain: command.newChain, cwd: runtimeHost.services.cwd }
								: {}),
							generation: command.generation,
							snapshotId: command.snapshotId,
							chain: command.chain,
							agentDir: runtimeHost.services.agentDir,
							...(sdkOptions !== undefined ? { snapshots: sdkOptions } : {}),
							rpc: rpcSnapshotsOverride,
						});
					// Only a fork that names `newChain` works in the session's folder: onto a new chain without `fromChain` it
					// saves the worktree; otherwise it restores the forked generation into the folder.
					const report =
						command.newChain === undefined
							? await fork()
							: await withGitWatchingPaused(
									session,
									command.newChain && command.fromChain === undefined ? "save" : "restore",
									fork,
									undefined,
									true,
								);
					return createRpcSuccessResponse(id, "fork_snapshot", report);
				} catch (error) {
					return createRpcErrorResponse(id, "fork_snapshot", formatRpcErrorMessage(error), error);
				}
			}
			case "abort_retry":
				session.abortRetry();
				return createRpcSuccessResponse(id, "abort_retry");

			case "clear_queue": {
				return createRpcSuccessResponse(id, "clear_queue", session.clearQueue());
			}
			case "pause_queued_messages":
				abortPausedSession = undefined;
				session.pauseQueuedMessages();
				return createRpcSuccessResponse(id, "pause_queued_messages");
			case "resume_queued_messages":
				abortPausedSession = undefined;
				return createRpcSuccessResponse(id, "resume_queued_messages", {
					released: await session.resumeQueuedMessages(),
				});
			case "bash": {
				const result = await bashOwners.run(
					{
						id,
						session,
						command: command.command,
						excludeFromContext: command.excludeFromContext,
						isCurrent: () => getSession() === session,
					},
					// A `bash` command is still a user-initiated shell request, so it must
					// reach `user_bash` handlers (sandboxes, remote shells) exactly like the
					// `user_bash` command does. Ownership, streaming correlation, and result
					// recording stay with the owning request either way.
					async (onUpdate) => {
						const intercepted = await session.extensionRunner.emitUserBash({
							type: "user_bash",
							command: command.command,
							excludeFromContext: command.excludeFromContext === true,
							cwd: session.sessionManager.getCwd(),
						});
						if (intercepted?.result) return intercepted.result;
						return session.executeBash(command.command, onUpdate, {
							excludeFromContext: command.excludeFromContext,
							id,
							operations: intercepted?.operations,
							emitEvent: false,
							recordResult: false,
						});
					},
				);
				return createRpcSuccessResponse(id, "bash", result);
			}
			case "user_bash": {
				const result = await bashOwners.run(
					{
						id,
						session,
						command: command.command,
						excludeFromContext: command.excludeFromContext,
						isCurrent: () => getSession() === session,
					},
					async (onUpdate) => {
						const intercepted = await session.extensionRunner.emitUserBash({
							type: "user_bash",
							command: command.command,
							excludeFromContext: command.excludeFromContext === true,
							cwd: session.sessionManager.getCwd(),
						});
						if (intercepted?.result) return intercepted.result;
						return session.executeBash(command.command, onUpdate, {
							excludeFromContext: command.excludeFromContext,
							id,
							operations: intercepted?.operations,
							emitEvent: false,
							recordResult: false,
						});
					},
				);
				return createRpcSuccessResponse(id, "user_bash", result);
			}
			case "abort_bash":
				bashOwners.abort(command.requestId);
				session.abortBash(command.requestId);
				return createRpcSuccessResponse(id, "abort_bash");

			case "get_session_stats": {
				return createRpcSuccessResponse(id, "get_session_stats", session.getSessionStats());
			}

			case "get_tools": {
				return createRpcSuccessResponse(
					id,
					"get_tools",
					command.withoutGit === true ? session._getToolStatusWithoutGit() : await session.getToolStatusAsync(),
				);
			}

			case "export_html": {
				const path = await session.exportToHtml(command.outputPath);
				return createRpcSuccessResponse(id, "export_html", { path });
			}

			case "switch_session": {
				const result = await runtimeHost.switchSession(command.sessionId, {
					cwdOverride: command.cwdOverride,
					sessionDirectory: command.sessionDirectory,
					history: "tail",
					// Only the host of an interactive engine created the session in a process this engine trusts.
					...(command.startedSession === true && isInteractiveEngineChild()
						? { startedSession: HOST_STARTED_SESSION }
						: {}),
				});
				if (!result.cancelled) {
					await rebindSession();
				}
				return createRpcSuccessResponse(id, "switch_session", {
					...result,
					notices: runtimeHost.takeResumeNotices(),
				});
			}

			case "import_session": {
				const result = await runtimeHost.importFromJsonl(command.inputPath, command.cwdOverride);
				if (!result.cancelled) await rebindSession();
				return createRpcSuccessResponse(id, "import_session", {
					...result,
					notices: runtimeHost.takeResumeNotices(),
				});
			}

			case "fork": {
				const result = await whileRestoringFiles(
					command.restoreFiles,
					() =>
						runtimeHost.fork(
							command.entryId,
							command.restoreFiles === true ? { restoreFiles: true, surface: "rpc" } : undefined,
						),
					(forked) => forked.filesRestoreError === undefined,
				);
				if (!result.cancelled) {
					await rebindSession();
				}
				return createRpcSuccessResponse(id, "fork", {
					text: result.selectedText,
					cancelled: result.cancelled,
					...(result.filesRestored !== undefined ? { filesRestored: result.filesRestored } : {}),
					...(result.filesRestoreError !== undefined ? { filesRestoreError: result.filesRestoreError } : {}),
				});
			}

			case "clone": {
				const leafId = session.sessionManager.getLeafId();
				if (!leafId) {
					return createRpcErrorResponse(id, "clone", "Cannot clone session: no current entry selected");
				}
				const result = await runtimeHost.fork(leafId, { position: "at" });
				if (!result.cancelled) {
					await rebindSession();
				}
				return createRpcSuccessResponse(id, "clone", { cancelled: result.cancelled });
			}

			case "get_context_window": {
				const manager = session.sessionManager;
				const entries = manager.getEntries();
				const privateArchive = manager.getPrivateMirrorArchive(entries, command.mirror);
				const leafId = manager.getLeafId();
				// A small append and its pinned store bytes reach the host in one round trip. Capture live
				// objects before waiting for that read; an extension can change them across the await.
				const hasDelta = privateArchive?.fromSeq !== undefined && privateArchive.fromSeq <= privateArchive.lastSeq!;
				const overrides =
					command.mirror && privateArchive
						? manager.getPrivateMirrorChanges(entries, privateArchive.seqs)
						: undefined;
				const send = overrides ? [...overrides.values()] : entries;
				const window = hasDelta && send.length ? (JSON.parse(JSON.stringify(send)) as typeof entries) : send;
				const preview: string[] = [];
				if (hasDelta && command.mirror?.preview && privateArchive.fromSeq === 1) {
					// Use the *effective* window so edited/omitted assistant text cannot reappear in the preliminary frame.
					const messages = manager.buildSessionContext().messages;
					for (let i = messages.length - 1; i >= 0 && preview.length < 3; i--) {
						const m = messages[i]!;
						if (m.role !== "user" && m.role !== "assistant") continue;
						const text =
							typeof m.content === "string" ? m.content : m.content.findLast((b) => b.type === "text")?.text;
						if (text) preview.unshift(sliceTail(text, 2048));
					}
				}
				const bytes =
					hasDelta &&
					privateArchive.fromSeq === 1 &&
					privateArchive.epoch !== undefined &&
					privateArchive.lastSeq !== undefined
						? manager.readPrivateMirrorBytes({
								sessionId: privateArchive.sessionId,
								epoch: privateArchive.epoch,
								fromSeq: 1,
								lastSeq: privateArchive.lastSeq,
							})
						: undefined;
				const first = bytes
					? { done: false, value: { items: [], privateBytes: bytes } }
					: hasDelta
						? await manager
								.readHistory({ cursor: privateArchive.cursor, pageEntries: SESSION_HISTORY_SCAN_ENTRIES })
								.next()
						: undefined;
				return createRpcSuccessResponse(id, command.type, {
					entries: window,
					leafId,
					...(privateArchive && {
						privateArchive: {
							...privateArchive,
							...(overrides && { seqs: [...overrides.keys()], overridesOnly: true }),
							...(privateArchive.fromSeq === 1 &&
								entries.length === privateArchive.lastSeq && { completeWindow: true }),
							...(preview.length && { preview }),
							...(first && !first.done && { firstPage: first.value }),
						},
					}),
				});
			}

			case "get_history_chunk": {
				const next = await session.sessionManager
					.readHistoryChunks(command.reference, { offset: command.offset })
					.next();
				const bytes = next.done ? new Uint8Array() : next.value;
				const end = command.offset + bytes.byteLength;
				return createRpcSuccessResponse(id, command.type, {
					data: Buffer.from(bytes).toString("base64"),
					...(end < command.reference.bytes ? { nextOffset: end } : {}),
				});
			}
			case "get_history_page": {
				const cut = command.privateCut;
				const bytes = cut ? session.sessionManager.readPrivateMirrorBytes(cut) : undefined;
				if (bytes) return createRpcSuccessResponse(id, command.type, { items: [], privateBytes: bytes });
				const cursor = cut
					? firstHistoryCursor(cut.sessionId, cut.epoch, cut.lastSeq, cut.fromSeq)
					: command.cursor;
				const first = await session.sessionManager
					.readHistory({
						fromSeq: command.fromSeq,
						toSeq: command.toSeq,
						cursor,
						pageEntries: command.pageEntries,
					})
					.next();
				return createRpcSuccessResponse(id, command.type, first.done ? { items: [] } : first.value);
			}
			case "get_entries": {
				const manager = session.sessionManager;
				const leafId = manager.getLeafId();
				let entries = manager.getEntries();
				if (command.since !== undefined) {
					const i = entries.findIndex((entry) => entry.id === command.since);
					if (i < 0) {
						const seqs = entries.map((e) => manager.getEntrySeq(e.id) ?? 0);
						const seq = await manager.findEntrySeq(command.since);
						if (seq === undefined)
							return createRpcErrorResponse(id, command.type, `Entry not found: ${command.since}`);
						entries = entries.filter((_e, k) => seqs[k]! > seq);
					} else entries = entries.slice(i + 1);
				}
				return createRpcSuccessResponse(id, command.type, { entries, leafId });
			}
			case "get_tree":
				return createRpcSuccessResponse(id, command.type, {
					tree: session.sessionManager.getTree(),
					leafId: session.sessionManager.getLeafId(),
				});
			case "get_fork_messages": {
				if (session.sessionManager.hasFullHistory())
					return createRpcSuccessResponse(id, command.type, { messages: session.getUserMessagesForForking() });
				const { archive, prompts } = await loadOnDemand("fork", async () =>
					(await import("../interactive/components/user-message-selector-archive.js")).ForkPromptArchive.open(
						session.sessionManager,
					),
				);
				try {
					return createRpcSuccessResponse(id, command.type, {
						messages: prompts.map(({ entryId, text }) => ({ entryId, text })),
					});
				} finally {
					archive.dispose();
				}
			}

			case "get_last_assistant_text": {
				const text = session.getLastAssistantText();
				return createRpcSuccessResponse(id, "get_last_assistant_text", { text });
			}

			case "set_session_name": {
				const name = command.name.trim();
				if (!name) {
					return createRpcErrorResponse(id, "set_session_name", "Session name cannot be empty");
				}
				await session.setSessionName(name);
				return createRpcSuccessResponse(id, "set_session_name");
			}

			case "navigate_tree": {
				const result = await whileRestoringFiles(
					command.options?.restoreFiles,
					() =>
						session.navigateTree(
							command.targetId,
							command.options?.restoreFiles === true ? { ...command.options, surface: "rpc" } : command.options,
						),
					(moved) => moved.filesRestoreError === undefined,
				);
				return createRpcSuccessResponse(id, "navigate_tree", {
					cancelled: result.cancelled,
					aborted: result.aborted,
					editorText: result.editorText,
					summaryEntry: result.summaryEntry,
					...(result.filesRestored !== undefined ? { filesRestored: result.filesRestored } : {}),
					...(result.filesRestoreError !== undefined ? { filesRestoreError: result.filesRestoreError } : {}),
				});
			}

			case "set_label": {
				const entryId = await session.sessionManager.appendLabelChange(command.entryId, command.label);
				return createRpcSuccessResponse(id, "set_label", { entryId });
			}

			case "reload": {
				// Retrying failed startup resources reports its load errors as the startup load does.
				if (retryFailedResources && reloadResources) {
					phase?.("Reloading session");
					await reloadResources();
				} else {
					try {
						if (reloadCoordinator) await reloadCoordinator.reload(session);
						else await session.reload();
					} finally {
						outputExtensionLoadErrors(session, "reload", output);
					}
				}
				return createRpcSuccessResponse(id, "reload");
			}

			case "start_pending_recovery": {
				return createRpcSuccessResponse(
					id,
					"start_pending_recovery",
					await session.startPendingRecovery(command.reason),
				);
			}

			case "start_pending_recovery_restore": {
				return createRpcSuccessResponse(
					id,
					"start_pending_recovery_restore",
					await session.startPendingRecoveryRestore(command.reason),
				);
			}

			case "get_shortcuts": {
				const effectiveBindings = await getShortcutBindings();
				const shortcuts = session.extensionRunner.getShortcuts(effectiveBindings);
				return createRpcSuccessResponse(id, "get_shortcuts", {
					shortcuts: [...shortcuts].map(([key, shortcut]) => ({ key, description: shortcut.description })),
				});
			}

			case "invoke_shortcut": {
				const shortcut = session.extensionRunner
					.getShortcuts(await getShortcutBindings())
					.get(command.key as KeyId);
				if (!shortcut) return createRpcErrorResponse(id, "invoke_shortcut", `Shortcut not found: ${command.key}`);
				await runCallback(
					{ kind: "extension.hook", name: `shortcut:${command.key}`, sourcePath: shortcut.extensionPath },
					() => shortcut.handler(session.extensionRunner.createContext()),
				);
				return createRpcSuccessResponse(id, "invoke_shortcut");
			}

			case "get_messages": {
				return createRpcSuccessResponse(id, "get_messages", { messages: session.messages });
			}

			case "find_queued_messages": {
				const manager = session.sessionManager;
				const other = typeof command.sessionId === "string" && command.sessionId !== manager.getSessionId();
				const found = !other
					? await findQueuedMessages(manager, command)
					: typeof command.sessionFile === "string"
						? await findQueuedMessagesInFile(command.sessionFile, command.sessionId as string, command)
						: await findQueuedMessagesInStore(manager.getSessionStore(), command.sessionId as string, command);
				return createRpcSuccessResponse(id, "find_queued_messages", found);
			}

			case "get_command_completions": {
				const registeredCommand = session.extensionRunner
					.getRegisteredCommands()
					.find((candidate) => candidate.invocationName === command.commandName);
				const getArgumentCompletions = registeredCommand?.getArgumentCompletions;
				if (registeredCommand === undefined || getArgumentCompletions === undefined) {
					return createRpcSuccessResponse(id, "get_command_completions", { completions: null });
				}
				const completions = await runCallback(
					{
						kind: "extension.hook",
						name: `command-completions:${command.commandName}`,
						sourcePath: registeredCommand.sourceInfo.path,
					},
					() => getArgumentCompletions(command.argumentPrefix),
				);
				return createRpcSuccessResponse(id, "get_command_completions", { completions });
			}

			case "get_commands": {
				const commands: RpcSlashCommand[] = [];

				for (const registeredCommand of session.extensionRunner.getRegisteredCommands()) {
					commands.push({
						name: registeredCommand.invocationName,
						description: registeredCommand.description,
						...(registeredCommand.getArgumentCompletions !== undefined ? { hasArgumentCompletions: true } : {}),
						source: "extension",
						sourceInfo: registeredCommand.sourceInfo,
					});
				}

				for (const template of session.promptTemplates) {
					commands.push({
						name: template.name,
						description: template.description,
						source: "prompt",
						sourceInfo: template.sourceInfo,
					});
				}

				for (const skillCommand of getSkillCatalog(session.resourceLoader).commands) {
					commands.push({
						name: `skill:${skillCommand.name}`,
						description: skillCommand.description,
						source: "skill",
						sourceInfo: skillCommand.sourceInfo,
					});
				}

				return createRpcSuccessResponse(id, "get_commands", { commands });
			}
			default: {
				const unknownCommand = command as { type: string };
				// Background compaction was removed; its commands still succeed so older clients keep working.
				if (REMOVED_NO_OP_COMMANDS.has(unknownCommand.type)) {
					return { id, type: "response", command: unknownCommand.type, success: true } as EngineRpcResponse;
				}
				return createRpcErrorResponse(id, unknownCommand.type, `Unknown command: ${unknownCommand.type}`);
			}
		}
	};
	const runLoadCommand = async (command: EngineRpcCommand, target: string) => {
		const { id } = command;
		const load = startSessionLoad(target, (event) => output(id === undefined ? event : { ...event, id }));
		try {
			const result = await commandId.run(id, () =>
				withSessionLoadPhase(load.phase, () => runCommand(command, load.phase)),
			);
			if (result?.success === false) load.fail(result.error);
			else {
				const data = result && "data" in result ? result.data : undefined;
				load.finish(typeof data === "object" && data !== null && "cancelled" in data && data.cancelled === true);
			}
			return result;
		} catch (error) {
			load.fail(formatRpcErrorMessage(error));
			throw error;
		}
	};
	const handleCommand = ((command: EngineRpcCommand) => {
		switch (command.type) {
			case "new_session":
				return runLoadCommand(command, runtimeHost.cwd);
			case "switch_session":
				return runLoadCommand(command, command.sessionId);
			case "import_session":
				return runLoadCommand(command, command.inputPath);
			case "fork":
			case "clone":
			case "reload":
				return runLoadCommand(command, getSession().sessionId);
			default:
				// Return the original command promise so interrupts keep their response ordering.
				return commandId.run(command.id, () => runCommand(command));
		}
	}) as ManagedRpcCommandHandler;
	handleCommand.disposeActiveBash = () => bashOwners.dispose();
	return handleCommand;
}
