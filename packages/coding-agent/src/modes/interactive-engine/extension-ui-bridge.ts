import { type KeyId, matchesKey } from "@bastani/atomic-tui";
import type { ClearedQueue } from "../../core/agent-session.js";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type { SessionEngineFolder } from "../../core/agent-session-snapshots.ts";
import type { ResourceOverlap } from "../../core/diagnostics.ts";
import type { UIPromptEndEvent, UIPromptStartEvent } from "../../core/extensions/agent-events.ts";
import type { ExtensionUIContext } from "../../core/extensions/index.js";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import type { ExtensionShortcutHandler } from "../interactive/components/custom-editor.ts";
import type { RpcAutocompleteItem, RpcResourceExtension, RpcSlashCommand } from "../rpc/rpc-types.ts";
import type { ActivityWatchdogDiagnostic } from "./activity-watchdog.ts";
import { EngineDialogHostController } from "./engine-dialog-host.ts";
import { InputFormHostController } from "./input-form-host.ts";
import { type EngineResourceIssues, IsolatedInteractiveRuntime } from "./isolated-runtime.js";
import type { EngineExtensionShortcut, EngineKeybindingState, InteractiveEngineMessage } from "./protocol.ts";
import { RemoteComponentController, type TuiRendererLifecycle } from "./remote-component.ts";
import { registerRemoteProxyOwnership } from "./remote-input-ownership.ts";
import { SessionPickerHostController } from "./session-picker-host.ts";

interface EngineMessageSource {
	onEngineMessage(listener: (message: InteractiveEngineMessage) => void): () => void;
	onKeybindingState?(listener: (state: EngineKeybindingState) => void): () => void;
}

export function attachInteractiveEngineKeybindingSync(
	runtime: EngineMessageSource,
	keybindings: KeybindingsManager,
	onState?: (state: EngineKeybindingState) => void,
): () => void {
	const applyState = (state: EngineKeybindingState): void => {
		keybindings.setUserBindings(state.userBindings);
		onState?.(state);
	};
	if (runtime.onKeybindingState) return runtime.onKeybindingState(applyState);
	return runtime.onEngineMessage((message) => {
		if (message.type === "engine_keybindings_reloaded") applyState(message.state);
	});
}

export function attachInteractiveEngineHost(
	runtime: AgentSessionRuntime,
	ui: ExtensionUIContext,
	onDiagnostic: (diagnostic: ActivityWatchdogDiagnostic) => void,
	tuiRendererLifecycle: TuiRendererLifecycle,
	setShortcutHandler?: (handler: ExtensionShortcutHandler) => undefined | (() => void),
	keybindings?: KeybindingsManager,
	onUIPrompt?: (event: UIPromptStartEvent | UIPromptEndEvent | undefined) => void,
): () => void {
	if (!(runtime instanceof IsolatedInteractiveRuntime)) return () => {};
	const disposeDiagnostic = runtime.onDiagnostic(onDiagnostic);
	const disposeUIPrompts = runtime.onEngineMessage((message) => {
		if (message.type === "engine_ui_prompt") onUIPrompt?.(message.event);
		// The footer paints the engine's panel counts, which the runtime has already mirrored. They can change
		// with no panel widget mounted (only shells running), so a widget's repaint cannot be relied on.
		else if (message.type === "engine_agent_panel_state") ui.requestRender();
	});
	const disposePromptGeneration = runtime.onGenerationEnded(() => onUIPrompt?.(undefined));
	// Generation-owned: RPC dialogs mount real host components and must not
	// outlive, or answer through, a replacement engine child.
	// The engine clears a closed component widget's slot a second time over the dialog channel: an agent panel the
	// screen still shows until a navigation view draws (`RemoteComponentController`) is not cleared by that echo.
	const dialogUi: ExtensionUIContext = Object.assign(Object.create(ui) as ExtensionUIContext, {
		setWidget: ((key, content, options) => {
			if (content === undefined && remoteComponents.takeRetiredWidgetClear(key)) return;
			// Anything else written there replaces the retired panel, which then leaves without clearing it.
			remoteComponents.supersedeRetiredWidget(key);
			ui.setWidget(key, content as never, options);
		}) satisfies ExtensionUIContext["setWidget"],
	});
	const dialogs = new EngineDialogHostController(runtime, dialogUi);
	let shortcuts: EngineExtensionShortcut[] = [];
	const find = (data: string) =>
		shortcuts.find(
			({ key, editorKeys }) =>
				matchesKey(data, key as KeyId) && !editorKeys?.some((editorKey) => matchesKey(data, editorKey)),
		);
	const dispatch = (data: string): boolean => {
		const shortcut = find(data);
		if (!shortcut) return false;
		void runtime
			.invokeRemoteShortcut(shortcut.key)
			.catch((error: Error) =>
				onDiagnostic({ activity: undefined, elapsedMs: 0, level: "unresponsive", message: error.message }),
			);
		return true;
	};
	// `takes` answers as `dispatch` would, without running the shortcut.
	const dispatchShortcut: ExtensionShortcutHandler = Object.assign(dispatch, {
		takes: (data: string) => find(data) !== undefined,
	});
	let disposeShortcutHandler: (() => void) | undefined;
	const installShortcutHandler = (): void => {
		disposeShortcutHandler?.();
		const dispose = setShortcutHandler?.(dispatchShortcut);
		disposeShortcutHandler = typeof dispose === "function" ? dispose : undefined;
	};
	const applyState = (state: EngineKeybindingState): void => {
		shortcuts = [...state.shortcuts];
		installShortcutHandler();
	};
	installShortcutHandler();
	const disposeKeybindings = keybindings
		? attachInteractiveEngineKeybindingSync(runtime, keybindings, applyState)
		: runtime.onEngineMessage((message) => {
				if (message.type === "engine_keybindings_reloaded") applyState(message.state);
			});
	const remoteComponents = new RemoteComponentController(runtime, ui, tuiRendererLifecycle);
	// Ctrl+C must reach the host while a remote proxy owns input, so publish the
	// only component that can answer that question exactly.
	const disposeOwnership = registerRemoteProxyOwnership(runtime, remoteComponents);
	const sessionPicker = new SessionPickerHostController(runtime, ui);
	const inputForm = new InputFormHostController(runtime, ui);
	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		disposeShortcutHandler?.();
		disposeKeybindings();
		disposeUIPrompts();
		disposePromptGeneration();
		onUIPrompt?.(undefined);
		disposeOwnership();
		remoteComponents.dispose();
		sessionPicker.dispose();
		inputForm.dispose();
		dialogs.dispose();
		disposeDiagnostic();
	};
}

/** Route host-owned trust waits to the runner that actually owns the subscribers. */
export function withHostProjectTrustPrompt<T>(
	runtime: AgentSessionRuntime,
	kind: "select" | "confirm" | "input",
	title: string,
	run: () => Promise<T>,
): Promise<T> {
	return runtime instanceof IsolatedInteractiveRuntime
		? runtime.withProjectTrustPrompt(kind, title, run)
		: runtime.session.extensionRunner.withProjectTrustPrompt(kind, title, run);
}

export async function waitForInteractiveEngineBound(
	runtime: AgentSessionRuntime,
	preview?: (lines: string[]) => void,
): Promise<void> {
	if (!(runtime instanceof IsolatedInteractiveRuntime)) return;
	await runtime.waitUntilBound();
	await runtime.initializeFromEngine(undefined, preview);
}

export async function waitForInteractiveEngineProjectTrust(runtime: AgentSessionRuntime): Promise<void> {
	if (!(runtime instanceof IsolatedInteractiveRuntime)) return;
	await runtime.waitUntilProjectTrustSettled();
}

export function interruptBlockedInteractiveEngine(runtime: AgentSessionRuntime): boolean {
	return runtime instanceof IsolatedInteractiveRuntime && runtime.interruptBlockedCallback();
}

/**
 * True when the interactive engine still owes a cooperative abort or the
 * heartbeat watchdog has declared it unresponsive, i.e. when the explicit
 * Ctrl+C escape hatch promised by the watchdog copy applies.
 */
export function interactiveEngineNeedsExplicitTermination(runtime: AgentSessionRuntime): boolean {
	return runtime instanceof IsolatedInteractiveRuntime && runtime.needsExplicitTermination();
}

/**
 * Explicitly terminate an unresponsive interactive engine and start recovery.
 * Only ever reached from a deliberate user action (Ctrl+C) — never from Escape.
 */
export function terminateInteractiveEngine(runtime: AgentSessionRuntime): boolean {
	if (!interactiveEngineNeedsExplicitTermination(runtime)) return false;
	void (runtime as IsolatedInteractiveRuntime).terminateAndRecover();
	return true;
}

/**
 * The interactive engine a shutdown of this host leaves to the runtime's own stop, which gives it a bounded window
 * to run its extensions' shutdown: the ready engine of an isolated runtime, none for an in-process one.
 */
export function gracefullyStoppedEnginePids(runtime: AgentSessionRuntime): ReadonlySet<number> {
	const pid = runtime instanceof IsolatedInteractiveRuntime ? runtime.getReadyEngineChildPid() : undefined;
	return new Set(pid === undefined ? [] : [pid]);
}

/** The interactive engine that runs the session, as a save at its end asks it to step out of the worktree; none in process. */
export function interactiveEngineFolder(runtime: AgentSessionRuntime): SessionEngineFolder | undefined {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime : undefined;
}

/** Whether the session runs in an interactive engine process rather than in this one. */
export function runsInteractiveEngine(runtime: AgentSessionRuntime): boolean {
	return runtime instanceof IsolatedInteractiveRuntime;
}

/**
 * Call `listener` when the interactive engine says its Windows console was closed: the engine shares the host's
 * console and hears of the close before the host does. Returns how to stop listening; an in-process runtime has no
 * engine to say so.
 */
export function onEngineConsoleClosed(runtime: AgentSessionRuntime, listener: () => void): () => void {
	if (!(runtime instanceof IsolatedInteractiveRuntime)) return () => {};
	return runtime.onEngineMessage((message) => {
		if (message.type === "engine_console_closed") listener();
	});
}

/**
 * Command catalog the engine child exposes to the isolated host. Returns an
 * empty list for non-isolated runtimes so callers can merge unconditionally.
 */
export function getInteractiveEngineRemoteCommands(runtime: AgentSessionRuntime): readonly RpcSlashCommand[] {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.getRemoteCommands() : [];
}

/**
 * Clear the engine child's queue and return exactly the messages it removed. The host's copy of that queue lags
 * the engine by a round trip, so a host that restores the queue to its editor restores this answer rather than
 * its copy (#4257). Returns `undefined` for a session that runs in this process, whose `clearQueue()` is exact.
 */
export function clearInteractiveEngineQueue(runtime: AgentSessionRuntime): Promise<ClearedQueue> | undefined {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.clearEngineQueue() : undefined;
}

export function getInteractiveEngineResourceOverlaps(runtime: AgentSessionRuntime): readonly ResourceOverlap[] {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.getResourceOverlaps() : [];
}

export function getInteractiveEngineResourceExtensions(runtime: AgentSessionRuntime): readonly RpcResourceExtension[] {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.getResourceExtensions() : [];
}

/** The interactive engine's extension load errors and warnings; empty for a session that runs in this process. */
export function getInteractiveEngineResourceIssues(runtime: AgentSessionRuntime): EngineResourceIssues {
	return runtime instanceof IsolatedInteractiveRuntime
		? runtime.getResourceIssues()
		: { errors: [], warnings: [], contextWarnings: [] };
}

/**
 * The context and system prompt files the engine's last (re)load could not read; undefined without an engine, where the
 * session's own resource loader read them. The host's loader is not reloaded with the engine, so it would go stale.
 */
export function getInteractiveEngineContextWarnings(runtime: AgentSessionRuntime): readonly string[] | undefined {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.getResourceIssues().contextWarnings : undefined;
}

export function onInteractiveEngineResourceExtensionsChanged(
	runtime: AgentSessionRuntime,
	listener: (extensions: readonly RpcResourceExtension[], forNextView?: true) => void,
): () => void {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.onResourceExtensionsChanged(listener) : () => {};
}

/** Called when the isolated host's trust for its session, or whether its engine has decided it, changes. */
export function onInteractiveEngineProjectTrustChanged(
	runtime: AgentSessionRuntime,
	listener: (resourcesChanged: boolean) => void,
): () => void {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.onProjectTrustChanged(listener) : () => {};
}

/** Evaluate an engine-child command's live argument completions. */
export function getInteractiveEngineRemoteCommandCompletions(
	runtime: AgentSessionRuntime,
	commandName: string,
	argumentPrefix: string,
): Promise<RpcAutocompleteItem[] | null> {
	return runtime instanceof IsolatedInteractiveRuntime
		? runtime.getRemoteCommandCompletions(commandName, argumentPrefix)
		: Promise.resolve(null);
}

/** Subscribe to engine-child command catalog changes. No-op when not isolated. */
export function onInteractiveEngineRemoteCommandsChanged(
	runtime: AgentSessionRuntime,
	listener: (commands: readonly RpcSlashCommand[], forNextView?: true) => void,
): () => void {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.onRemoteCommandsChanged(listener) : () => {};
}

/** Subscribe to fresh engine session stats, so the footer can repaint. No-op when not isolated. */
export function onInteractiveEngineSessionStatsChanged(runtime: AgentSessionRuntime, listener: () => void): () => void {
	return runtime instanceof IsolatedInteractiveRuntime ? runtime.onSessionStatsChanged(listener) : () => {};
}
