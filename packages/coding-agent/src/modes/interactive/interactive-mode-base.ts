/**
 * Shared state and constructor wiring for interactive mode.
 * Responsibility-specific behavior is installed by sibling modules.
 */
import {
	isKeyRelease,
	isViewportTUI,
	type ScrollView,
	setCapabilityOverrides,
	type TuiInputListener,
	type WheelScrollLines,
	WindowedContainer,
} from "@bastani/atomic-tui";
import type { AgentSessionQueuePauseControl } from "../../core/agent-session-methods.ts";
import type { MarkdownTransformer } from "../../core/extensions/types.ts";
import type { FullscreenExitOutput, MermaidRenderingMode } from "../../core/settings-manager.ts";
import type { EarlyInputSnapshot } from "../../main-early-input.ts";
import { readClipboardText } from "../../utils/clipboard.js";
import { attachInteractiveEngineHost } from "../interactive-engine/extension-ui-bridge.ts";
import { IsolatedInteractiveRuntime } from "../interactive-engine/isolated-runtime.js";
import { RemoteToolExecutionComponent } from "../interactive-engine/remote-renderer.ts";
import { KeybindingsReloadCoordinator } from "../rpc/rpc-keybindings-reload.ts";
import type { AgentViewSwitcher } from "./agent-view/agent-view-switcher.ts";
import { VIEWED_AGENT_BACK_LABEL, viewedAgentBackKeys } from "./agent-view/viewed-keys.ts";
import { messageComponents, statusComponents } from "./chat-message-count.ts";
import { type AtomicWorkingLoader, DEFAULT_WORKING_MESSAGE } from "./components/atomic-working-status.ts";
import type { ExtensionShortcutHandler } from "./components/custom-editor.ts";
import { mainComposerFooterHints } from "./components/main-composer-keys.ts";
import { createMermaidMarkdownTransformer } from "./components/mermaid.ts";
import { PromptSlot } from "./components/prompt-slot.ts";
import type { TranscriptOverlayReserve } from "./components/reserved-bottom-overlay.ts";
import { WidgetContainer } from "./components/scroll-widget.js";
import { WorkingRunMeter } from "./components/working-run-meter.ts";
import {
	type AgentSession,
	type AgentSessionRuntime,
	type AssistantMessage,
	AssistantMessageComponent,
	type AutocompleteProvider,
	type AutocompleteProviderFactory,
	BashExecutionComponent,
	type Component,
	Container,
	type CountdownTimer,
	CustomEditor,
	type EditorComponent,
	type EditorFactory,
	FooterComponent,
	FooterDataProvider,
	getEditorTheme,
	type HostCustomUiStateListener,
	InteractiveThemeController,
	KeybindingsManager,
	type Loader,
	type LoaderIndicatorOptions,
	type Spacer,
	setKeybindings,
	setRegisteredThemes,
	type Text,
	ToolExecutionComponent,
	type TUI,
	theme,
	UsageMeterComponent,
	VERSION,
} from "./interactive-mode-deps.ts";
import type {} from "./interactive-mode-surface.ts";
import type {
	CompactionQueuedMessage,
	ExtensionDialogComponent,
	InteractiveModeOptions,
} from "./interactive-mode-types.ts";
import { finishChatHistory, StartupChatContainer } from "./interactive-startup-chat-container.ts";
import type { InteractiveSubmission } from "./interactive-submission.ts";
import {
	createInteractiveTui,
	createInteractiveTuiReference,
	handleFocusedOverlayInternalUiAction,
	type InteractiveTui,
	type InternalUiActionResult,
} from "./interactive-tui.ts";
import { dockScene, navigationShown } from "./navigation-scene.js";
import { type BlockedStatus, ProgramStatusReporter } from "./program-status-reporter.ts";
import { screenHoldOf } from "./screen-hold.ts";
import { stopSessionLoading } from "./session-loading.js";
import { startupShellTerminal } from "./startup-shell.ts";

/** Move the transcript and nothing else: what a reserving overlay may release. */
const FULLSCREEN_TRANSCRIPT_SCROLL_ACTIONS = [
	"tui.altScreen.pageUp",
	"tui.altScreen.pageDown",
	"tui.altScreen.halfPageUp",
	"tui.altScreen.halfPageDown",
	"tui.altScreen.lineUp",
	"tui.altScreen.lineDown",
	"tui.altScreen.previousPrompt",
	"tui.altScreen.nextPrompt",
	"tui.altScreen.top",
	"tui.altScreen.bottom",
] as const;

const FULLSCREEN_VIEWPORT_ACTIONS = FULLSCREEN_TRANSCRIPT_SCROLL_ACTIONS;

export { messageComponents, statusComponents };

export function isChatMessageComponent(child: Component): boolean {
	return (
		messageComponents.has(child) ||
		child instanceof AssistantMessageComponent ||
		child instanceof ToolExecutionComponent ||
		child instanceof RemoteToolExecutionComponent ||
		child instanceof BashExecutionComponent
	);
}

export function countChatMessages(chat: Container | undefined): number {
	if (!chat) return 0;
	if (chat instanceof StartupChatContainer) return chat.countedChildren();
	let count = 0;
	for (const child of chat.children) if (isChatMessageComponent(child)) count += 1;
	return count;
}

export function isFullscreenViewportAction(data: string, keybindings: KeybindingsManager): boolean {
	return FULLSCREEN_VIEWPORT_ACTIONS.some((action) => keybindings.matches(data, action));
}

/**
 * Whether a key scrolls the transcript. A reserving overlay — the
 * `ask_user_question` dialog, an extension component with
 * `reserveTranscriptRows` — declines these so the strip above it still pages
 * and jumps (#2378), and keeps everything else.
 */
export function isFullscreenTranscriptScrollAction(data: string, keybindings: KeybindingsManager): boolean {
	return FULLSCREEN_TRANSCRIPT_SCROLL_ACTIONS.some((action) => keybindings.matches(data, action));
}

/**
 * Decide whether the fullscreen viewport should run before the focused
 * component. `isMouseInput` is classified by pi-tui's own mouse predicate in
 * `AtomicTuiAltScreen`, so this policy does not duplicate terminal grammars.
 * Mouse deferral is limited to actual overlays so inline components do not
 * disable pi-tui's application-owned transcript selection path.
 *
 * **Who owns viewport keys while an overlay is focused.** pi-tui 0.84.2 added
 * `shouldDeferViewportInputToOverlay()` (upstream #7894; `shouldDeferViewportInput()`
 * since pi-tui 1.5.0) and answers "the overlay". Atomic answers "the overlay first, the transcript with whatever it
 * declines" (#2378 / PR #2381): the actions in `FULLSCREEN_VIEWPORT_ACTIONS`
 * and wheel reports are offered to the focused overlay, and
 * `AtomicTuiAltScreen` replays what it does not consume into pi-tui's viewport
 * listener. Atomic's answer stands, because a mounted dialog that keeps its
 * selection keys must not also freeze the transcript behind it.
 *
 * **The list covers every `tui.altScreen.*` scroll action pi-tui defines.**
 * An action a focused overlay declines still reaches the transcript, so the
 * shortcut is never simply lost.
 *
 * **A focused overlay with no `handleInput` is still an overlay.** The handler
 * is optional — `ExtensionCustomComponent` marks it `handleInput?` and
 * `docs/tui.md` documents it as optional — and a component that cannot answer
 * declines by definition. Answering "the viewport owns it" for that shape
 * would hand the key to pi-tui, whose native deferral then drops it because an
 * overlay holds focus, so the transcript would freeze behind a component that
 * never asked for the key. A handler-less overlay therefore takes the same
 * route as one that returns `false`: nothing to offer, then replay. Only a
 * focused component that is *not* an overlay keeps the shortcut, because
 * pi-tui defers nothing to it.
 */
export function shouldHandleFullscreenViewportInput(
	focused: Component | null,
	editor: Component,
	data: string,
	isMouseInput: boolean,
	focusedIsOverlay: boolean,
	keybindings: KeybindingsManager,
	_focusedIsViewportSearch = false,
): boolean {
	if (focused === editor || !focused) return true;
	if (!focused.handleInput && !focusedIsOverlay) return true;
	if (isMouseInput) return !focusedIsOverlay;
	if (focusedIsOverlay && keybindings.matches(data, "app.thinking.toggle")) return false;
	return !isFullscreenViewportAction(data, keybindings);
}

function isCommandLikeStartupInput(text: string): boolean {
	const trimmed = text.trimStart();
	return trimmed.startsWith("/") || trimmed.startsWith("!");
}

export function seedStartupInput(
	pendingUserInputs: InteractiveSubmission[],
	editor: { setText(text: string): void; setTextAsTyped?(text: string): void },
	startupInput: EarlyInputSnapshot | undefined,
	startupReplayInputs: string[] = [],
	setStartupDraftText?: (text: string) => void,
	setStartupReplayActiveInput?: (text: string) => void,
): void {
	if (!startupInput) return;
	let commandReplayStarted = false;
	for (const submission of startupInput.submissions) {
		if (commandReplayStarted) {
			startupReplayInputs.push(submission);
		} else if (isCommandLikeStartupInput(submission)) {
			const commandText = submission.trim();
			commandReplayStarted = true;
			editor.setText(commandText);
			setStartupReplayActiveInput?.(commandText);
		} else {
			pendingUserInputs.push({ text: submission, draft: submission });
		}
	}
	if (startupInput.text.length === 0) return;
	if (commandReplayStarted) {
		setStartupDraftText?.(startupInput.text);
	} else if (startupInput.heldForStartupDecision || !editor.setTextAsTyped) {
		// Held for a startup decision: the notice says Enter sends it as it is, so no completion menu opens over it.
		editor.setText(startupInput.text);
	} else {
		// Typed before the screen appeared: the completion typing it asks for opens as if it had been typed in the prompt.
		editor.setTextAsTyped(startupInput.text);
	}
}

/**
 * The rows the chat drew as the echo of one sent message, before the session shows the message. The send that drew it
 * names its own echo with it, so it never takes another send's echo of the same text.
 */
export type DeferredUserInputEcho = Component[];

export interface InteractiveTuiInputSubscription {
	handler: TuiInputListener;
	unsubscribe: () => void;
}

interface WorkingStatusEditor extends EditorComponent {
	readonly embedWorkingStatus: boolean;
	setWorkingStatusIndicator(indicator: AtomicWorkingLoader | undefined): void;
}

function isWorkingStatusEditor(editor: EditorComponent): editor is WorkingStatusEditor {
	return (
		"embedWorkingStatus" in editor &&
		editor.embedWorkingStatus === true &&
		"setWorkingStatusIndicator" in editor &&
		typeof editor.setWorkingStatusIndicator === "function"
	);
}

export class InteractiveModeBase {
	runtimeHost: AgentSessionRuntime;

	ui: TUI;
	private renderer: InteractiveTui;
	readonly programStatus = new ProgramStatusReporter(
		() => this.ui.terminal,
		() => this.sessionManager.getSessionName(),
		() => !this.isShuttingDown && !this.terminalStopped,
	);

	resetTranscriptSelection(): void {
		if (this.renderer.mode === "fullscreen") this.renderer.resetTextSelection();
	}

	private readonly shouldHandleViewportInput = (
		data: string,
		isMouseInput: boolean,
		focusedIsOverlay: boolean,
		focusedIsViewportSearch: boolean,
	): boolean => {
		// The fullscreen viewport sees input before any other handler: a key it scrolls with shows a held part of the
		// screen live too (`ScreenHold`; every other key does so in the startup input listeners).
		screenHoldOf(this).noteInput(data);
		// A shown subagent's transcript takes the scroll keys (agent-view/transcript-slot.ts); main has no scroll view then.
		if (
			this.agentView?.viewed.kind === "agent" &&
			!isMouseInput &&
			isFullscreenViewportAction(data, this.keybindings)
		)
			return false;
		return shouldHandleFullscreenViewportInput(
			this.renderer.getFocusedComponent(),
			this.editor,
			data,
			isMouseInput,
			focusedIsOverlay,
			this.keybindings,
			focusedIsViewportSearch,
		);
	};
	private readonly onOverlayUnhandledInput = (data: string): boolean => this.handleOverlayUnhandledInput(data);
	private readonly onOverlayInternalUiAction = (url: string): InternalUiActionResult =>
		handleFocusedOverlayInternalUiAction(this.renderer, url);

	/** Dispatch the host thinking action after a focused overlay declines input. */
	handleOverlayUnhandledInput(data: string): boolean {
		if (isKeyRelease(data) || !this.keybindings.matches(data, "app.thinking.toggle")) return false;
		// Reuse the default editor's action dispatcher even while an
		// overlay owns focus. This keeps the host binding and its user remap as
		// the source of truth instead of calling the implementation directly.
		return this.defaultEditor.handleInput(data);
	}

	setFullscreenCopyOnSelect(enabled: boolean): void {
		if (this.renderer.mode === "fullscreen") this.renderer.setCopyOnSelect(enabled);
	}

	setFullscreenWheelScrollLines(lines: WheelScrollLines): void {
		if (this.renderer.mode === "fullscreen") this.renderer.setWheelScrollLines(lines);
	}

	private readonly onRightClickPaste = (): void => {
		void this.handleRightClickPaste();
	};

	chatContainer: Container;
	documentContainer: Container;

	transcriptScrollView: ScrollView | undefined;

	fullscreenLayoutRoot: Component | undefined;
	/** The fullscreen layout's bottom chrome: the prompt, its rows and the footer. The agent view's layout shares it. */
	fullscreenDock: Component | undefined;
	/** What the single chat screen shows, main or a subagent; set up by `installAgentView`. */
	agentView: AgentViewSwitcher | undefined;
	/** Takes the single chat screen down when the mode stops: main is shown, and every listener it added is removed. */
	disposeAgentView: (() => void) | undefined;

	resourceDisclosureContainer: Container;
	startupNoticesContainer: Container;
	pendingMessagesContainer: Container;

	statusContainer: Container;

	defaultEditor: CustomEditor;

	editor: EditorComponent;

	editorComponentFactory: EditorFactory | undefined;

	autocompleteProvider: AutocompleteProvider | undefined;

	autocompleteProviderWrappers: AutocompleteProviderFactory[] = [];

	fdPath: string | undefined;

	editorContainer: Container;

	activeSelectorToken: object | undefined;

	activeSelectorDispose: (() => void) | undefined;

	footer: FooterComponent;
	footerContainer: Container;

	usageMeter: UsageMeterComponent;

	footerDataProvider: FooterDataProvider;

	// Stored so the same manager can be injected into custom editors, selectors, and extension UI.
	keybindings: KeybindingsManager;

	reloadCoordinator: KeybindingsReloadCoordinator;

	interactiveEngineShortcutHandler: ExtensionShortcutHandler | undefined;

	disposeInteractiveEngineHost: () => void = () => {};
	disposeMarkitDiagnosticSink: () => void = () => {};
	disposeDeprecationWarningSink: () => void = () => {};
	disposeTerminalOutputGuard: (() => void) | undefined;

	version: string;

	isInitialized = false;
	/** Set while the TUI has started drawing and has not yet been stopped. */
	tuiStarted = false;
	/** Set once {@link stopInteractiveTui} has stopped the terminal, until a later start re-opens it. */
	terminalStopped = false;
	/** Set when an extension replaced the terminal title via `ctx.ui.setTitle`, until the default title is restored. */
	extensionTitleActive = false;

	onInputCallback?: (submission: InteractiveSubmission) => void;

	pendingUserInputs: InteractiveSubmission[] = [];

	startupReplayInputs: string[] = [];

	startupReplayActiveInput: string | undefined = undefined;

	startupDraftText: string | undefined = undefined;
	workingIndicatorEmbedded = false;

	deferredRenderedUserInputs: string[] = [];

	deferredRenderedUserInputComponents = new Map<string, Component[][]>();

	/** Count of user messages the session showed that no echo stood for; see `expectStartedUserInput`. */
	userMessagesShownBySession = 0;

	loadingAnimation: Loader | AtomicWorkingLoader | undefined = undefined;

	workingMessage: string | undefined = undefined;
	lastWorkingMessage: string | undefined = undefined;

	workingVisible = true;

	workingIndicatorOptions: LoaderIndicatorOptions | undefined = undefined;

	readonly defaultWorkingMessage = DEFAULT_WORKING_MESSAGE;

	readonly defaultHiddenThinkingLabel = "Thinking...";

	hiddenThinkingLabel = this.defaultHiddenThinkingLabel;

	lastSigintTime = 0;

	lastEscapeTime = 0;

	changelogMarkdown: string | undefined = undefined;

	startupNoticesShown = false;
	/** Startup What's New Markdown, redrawn when startup notices are requested again after extensions load. */
	startupChangelogComponent: Component | undefined = undefined;
	/** Last model-catalog warning already shown, so the deferred re-read only speaks on a change. */
	reportedModelCatalogWarning: string | undefined;
	startupNoticesPrepared = false;

	anthropicSubscriptionWarningShown = false;

	firstRunNoticeVisible = false;

	hadLastChangelogVersionAtStartup = false;

	firstRunOnboardingNoticeComponents: Component[] = [];

	autoTrustOnReloadCwd: string | undefined;

	// Status line tracking (for mutating immediately-sequential status updates)
	lastStatusSpacer: Spacer | undefined = undefined;

	lastStatusText: Text | undefined = undefined;

	/** Leading spacer added once for the managed-tool startup status block. */
	managedToolStatusStarted = false;
	/** Invalidates readiness callbacks after the transcript is rebuilt for another session. */
	managedToolStatusGeneration = 0;
	/**
	 * When the managed-tool readiness check (`ensureManagedToolsReady`, which runs fd, rg and git) starts, once each time
	 * the mode starts. `on-init`: init() starts it, for a mode that init() or handleEvent() alone drives. `after-input`:
	 * run() drives the mode, and it starts once the editor takes input, or as a turn begins first (a prompt given on the
	 * command line, or input typed while Atomic started), so its processes never compete with the editor's start.
	 * `started`: it has, until stop() ends this start of the mode.
	 */
	managedToolReadiness: "on-init" | "after-input" | "started" = "on-init";

	// Streaming message tracking
	streamingComponent: AssistantMessageComponent | undefined = undefined;

	streamingMessage: AssistantMessage | undefined = undefined;

	// Tool execution tracking: toolCallId -> component
	pendingTools = new Map<string, ToolExecutionComponent | RemoteToolExecutionComponent>();

	// Tool output expansion state
	toolOutputExpanded = false;

	// Thinking block visibility state
	hideThinkingBlock = false;
	outputPad: 0 | 1 = 1;

	mermaidMarkdownTransformer: MarkdownTransformer = createMermaidMarkdownTransformer({
		getMode: () => this.settingsManager.getMermaidRenderingMode(),
		theme,
	});
	mermaidMarkdownTransformerMode: MermaidRenderingMode | undefined;
	mermaidTransformerWithheldProject = false;
	mermaidUserEdit = 0;

	// Skill commands: command name -> skill file path
	skillCommands = new Map<string, string>();

	// Agent subscription unsubscribe function
	unsubscribe?: () => void;

	signalCleanupHandlers: Array<() => void> = [];

	// Track if editor is in bash mode (text starts with !)
	isBashMode = false;

	// Track current bash execution component
	bashComponent: BashExecutionComponent | undefined = undefined;

	// Track pending bash components (shown in pending area, moved to chat on submit)
	pendingBashComponents: BashExecutionComponent[] = [];

	// Auto-compaction state
	autoCompactionLoader: AtomicWorkingLoader | undefined = undefined;

	autoCompactionEscapeHandler?: () => void;

	/** True once the pre-compaction Escape handler has been captured for restore. */
	autoCompactionEscapeHandlerSaved = false;

	/** True while `runUserPromptTurn()` owns the working loader. */
	promptTurnWorkingLoaderActive = false;

	promptTurn: { dispatched: boolean } | undefined = undefined;

	// Auto-retry state
	retryLoader: AtomicWorkingLoader | undefined = undefined;
	fallbackLoader: Loader | undefined = undefined;

	retryCountdown: CountdownTimer | undefined = undefined;

	retryEscapeHandler?: () => void;

	// Messages queued while compaction is running
	compactionQueuedMessages: CompactionQueuedMessage[] = [];

	/** True while queued compaction messages are being sent one at a time. */
	compactionFlushPending = false;

	/** A queued message failed to send and waits at the front of the queue; later input queues behind it. */
	compactionSendFailed = false;

	/** Keeps input queued while automatic compaction hands off to a manual request. */
	manualCompactionTakeoverPending = false;

	// Deferred extension load state (first paint happens before extensions load)
	deferredStartupPending = false;
	initialStartupBinding = false;
	// Keep the initial bind and its waiters on the same session even if a replacement binds before they return.
	sessionStartup = { cancelled: false };
	/**
	 * Extension error rows shown since a reload or session switch reset the extension UI. Finishing the switch or reload
	 * redraws the transcript, so the errors its extensions reported while starting are shown again after it.
	 */
	restartExtensionErrors: Component[] | undefined = undefined;
	deferredStartupPromise: Promise<void> | undefined = undefined;
	/**
	 * The startup of a mode that binds its first session itself, without deferring it: the commands that replace the
	 * session wait for it (`ensureDeferredStartupComplete`). Settles, however it ends, once that startup has.
	 */
	eagerStartup: Promise<void> | undefined = undefined;
	startupTrustReleased = false;

	inputHandlerReadyRecorded = false;

	firstSubmitRecorded = false;

	// Shutdown state
	shutdownRequested = false;

	// Extension UI state
	// Extension dialogs shown in the editor slot (select, confirm, input, editor, inline custom).
	// The last entry is visible; see pushExtensionDialog().
	extensionDialogs: Array<{
		component: ExtensionDialogComponent;
		blocked: BlockedStatus | undefined;
		release?: () => void;
	}> = [];
	/** Numbers the program status sources of blocking overlays, so closing one keeps the others. */
	nextBlockingOverlayId = 0;
	/**
	 * Removal functions of open extension overlays (custom with overlay: true), in opening order. Reset removes
	 * only these, not Atomic's own overlays.
	 */
	readonly extensionOverlays = new Set<() => void>();

	tuiInputSubscriptions = new Set<InteractiveTuiInputSubscription>();

	extensionTerminalInputSubscriptions = new Set<InteractiveTuiInputSubscription>();

	tuiRendererChangeListeners = new Set<() => void>();

	blockingInlineCustomUiDepth = 0;

	navigationInlineCustomUiDepth = 0;
	readonly workingRunMeter = new WorkingRunMeter();

	deferredInlineCustomUiFocusDepth = 0;

	pendingInlineCustomUiFocus: Component | undefined = undefined;

	hostCustomUiStateListeners = new Set<HostCustomUiStateListener>();

	widgetReleaseListeners = new Map<string, Set<() => void>>();

	transcriptOverlayReserve: TranscriptOverlayReserve | undefined = undefined;

	themeController: InteractiveThemeController;

	// Extension widgets (components rendered above/below the editor)
	extensionWidgetsAbove = new Map<string, Component & { dispose?(): void }>();

	extensionWidgetsBelow = new Map<string, Component & { dispose?(): void }>();

	widgetContainerAbove!: Container;

	widgetContainerBelow!: Container;

	// Custom footer from extension (undefined = use built-in footer)
	customFooter: (Component & { dispose?(): void }) | undefined = undefined;

	// Header container that holds the built-in or custom header
	headerContainer: Container;

	// Built-in header (logo + keybinding hints + changelog)
	builtInHeader: Component | undefined = undefined;

	// Custom header from extension (undefined = use built-in header)
	customHeader: (Component & { dispose?(): void }) | undefined = undefined;

	// Convenience accessors
	get session(): AgentSession & AgentSessionQueuePauseControl {
		return this.runtimeHost.session as AgentSession & AgentSessionQueuePauseControl;
	}

	/** Includes the short handoff window that an isolated engine cannot mirror. */
	get compactionActive(): boolean {
		return this.session.isCompacting || this.manualCompactionTakeoverPending;
	}

	get agent() {
		return this.session.agent;
	}

	get sessionManager() {
		return this.session.sessionManager;
	}

	get settingsManager() {
		return this.session.settingsManager;
	}

	/**
	 * Tears down the selector that owns `editorContainer`, including in-flight
	 * work such as a model catalog refresh.
	 *
	 * This lives on the base class so behavior modules can dispose a selector
	 * without relying on `interactive-selectors.ts` load order.
	 */
	disposeActiveSelector(): void {
		const dispose = this.activeSelectorDispose;
		this.activeSelectorToken = undefined;
		this.activeSelectorDispose = undefined;
		dispose?.();
	}

	/**
	 * Show an extension dialog in the editor slot.
	 * Dialogs form a stack: a new dialog hides the visible one, and closing the visible dialog shows
	 * the previous one again. Every dialog stays answerable, so no dialog promise is left pending,
	 * and dialogs opened from inside another dialog (for example a confirm from a custom component) work.
	 */
	pushExtensionDialog(
		component: ExtensionDialogComponent,
		blocked?: BlockedStatus,
		focus = true,
		release?: () => void,
	): void {
		this.disposeActiveSelector();
		this.extensionDialogs.push({ component, blocked, release });
		this.showTopExtensionDialog(focus);
	}

	/** Remove an extension dialog. If it was visible, show the previous dialog or the editor. */
	removeExtensionDialog(component: ExtensionDialogComponent, focus = true): void {
		const index = this.extensionDialogs.findIndex((dialog) => dialog.component === component);
		if (index === -1) return;
		this.extensionDialogs.splice(index, 1);
		const wasPendingFocus = this.pendingInlineCustomUiFocus === component;
		if (wasPendingFocus) this.pendingInlineCustomUiFocus = this.extensionDialogs.at(-1)?.component ?? this.editor;
		if (index === this.extensionDialogs.length) {
			this.showTopExtensionDialog(focus && !(wasPendingFocus && this.shouldDeferInlineCustomUiFocus()));
		}
		if (wasPendingFocus) this.notifyHostCustomUiStateListeners();
	}

	showTopExtensionDialog(focus = true): void {
		const top = this.extensionDialogs.at(-1);
		const component = top?.component ?? this.editor;
		this.editorContainer.clear();
		this.editorContainer.addChild(component);
		if (focus) this.ui.setFocus(component);
		this.programStatus.setBlocked("extension-dialog", top?.blocked);
		this.ui.requestRender();
	}

	addTuiInputListener(handler: TuiInputListener): () => void {
		const subscription: InteractiveTuiInputSubscription = {
			handler,
			unsubscribe: this.ui.addInputListener(handler),
		};
		this.tuiInputSubscriptions.add(subscription);
		return () => {
			subscription.unsubscribe();
			this.tuiInputSubscriptions.delete(subscription);
		};
	}

	rebindTuiInputListeners(): void {
		for (const subscription of this.tuiInputSubscriptions) {
			subscription.unsubscribe();
			subscription.unsubscribe = this.ui.addInputListener(subscription.handler);
		}
	}

	onTuiRendererChange(listener: () => void): () => void {
		this.tuiRendererChangeListeners.add(listener);
		return () => this.tuiRendererChangeListeners.delete(listener);
	}

	mountInteractiveTui(tui: TUI, components: readonly Component[]): void {
		for (const component of components) tui.addChild(component);
		if (isViewportTUI(tui)) {
			if (!this.fullscreenLayoutRoot) throw new Error("Fullscreen layout is not initialized");
			tui.setLayoutRoot(this.fullscreenLayoutRoot);
		}
	}

	private async handleRightClickPaste(): Promise<void> {
		const target = this.renderer.getFocusedComponent();
		const handleInput = target?.handleInput;
		if (!target || !handleInput) return;
		try {
			const text = await readClipboardText();
			if (!text || this.renderer.getFocusedComponent() !== target) return;
			handleInput.call(target, `\x1b[200~${text}\x1b[201~`);
			this.ui.requestRender();
		} catch {
			// Clipboard paste is best-effort; permission and native-module failures are common.
		}
	}

	/** Whether the renderer paints on the alternate screen. */
	get usesFullscreenRenderer(): boolean {
		return this.renderer.mode === "fullscreen";
	}

	stopInteractiveTui(fullscreenExitOutput: FullscreenExitOutput): void {
		stopSessionLoading(this);
		const isFullscreen = this.renderer.mode === "fullscreen";
		if (isFullscreen && fullscreenExitOutput === "transcript") {
			// Atomic has no regular renderer to switch into, so pi-tui's own
			// exit paint is the only painter: its stop renders the layout root
			// at natural height onto the main screen. The docked fullscreen
			// layout squeezes its scroll view to `basis` (one row) at natural
			// height, so hand it the document container directly — the exit
			// paint then carries the whole transcript. Drop overlays first so
			// what gets painted is the transcript, not the focused dialog.
			while (this.renderer.hasOverlayEntries) this.renderer.hideOverlay();
			if (isViewportTUI(this.renderer)) this.renderer.setLayoutRoot(this.documentContainer);
			finishChatHistory(this.chatContainer);
		}
		// `resume-hint` keeps whatever the alternate screen held: the prior
		// shell contents reappear and shutdown prints only the resume line.
		this.ui.stop({
			preserveScreen: isFullscreen && fullscreenExitOutput === "resume-hint",
			writeInSlices: this.writeExitOutputInSlices,
		});
		this.tuiStarted = false;
		this.terminalStopped = true;
		if (this.writeExitOutputInSlices) this.exitOutputWritten = this.ui.whenStopped();
		this.disposeMarkitDiagnosticSink();
		this.disposeDeprecationWarningSink();
		this.disposeTerminalOutputGuard?.();
		this.disposeTerminalOutputGuard = undefined;
	}

	declare options: InteractiveModeOptions;

	setEditorWorkingStatusIndicator(indicator: AtomicWorkingLoader | undefined): boolean {
		screenHoldOf(this).statusChanged();
		this.defaultEditor.setWorkingStatusIndicator(undefined);
		if (!isWorkingStatusEditor(this.editor)) return false;
		this.editor.setWorkingStatusIndicator(indicator);
		return true;
	}

	constructor(runtimeHost: AgentSessionRuntime, options: InteractiveModeOptions = {}) {
		this.runtimeHost = runtimeHost;
		this.options = options;
		this.deferredStartupPending = Boolean(options.deferredExtensionLoad);
		this.autoTrustOnReloadCwd = options.autoTrustOnReloadCwd;
		this.runtimeHost.setBeforeSessionInvalidate(() => {
			this.resetExtensionUI();
		});
		this.runtimeHost.setRebindSession(async () => {
			this.sessionStartup = { cancelled: false };
			await this.rebindCurrentSession();
			// A rebound session can carry a different settings manager; re-apply
			// the theme so the live selection tracks the session that is current.
			await this.themeController.applyFromSettings();
		});
		setCapabilityOverrides(this.settingsManager.getTerminalCapabilityOverrides());
		this.version = VERSION;
		this.renderer = createInteractiveTui({
			showHardwareCursor: this.settingsManager.getShowHardwareCursor(),
			logDirectory: runtimeHost.services.agentDir,
			// The early editor's terminal, still set up, when it is drawing: this interface takes it over on start.
			terminal: options.terminal ?? startupShellTerminal(),
			copyOnSelect: this.settingsManager.getFullscreenCopyOnSelect(),
			wheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
			onRightClickPaste: this.onRightClickPaste,
			shouldHandleViewportInput: this.shouldHandleViewportInput,
			onOverlayUnhandledInput: this.onOverlayUnhandledInput,
			onOverlayInternalUiAction: this.onOverlayInternalUiAction,
			messageCount: () => countChatMessages(this.chatContainer),
			onInternalUiAction: () => {
				this.jumpToTranscriptEnd();
				return undefined;
			},
		});
		this.ui = createInteractiveTuiReference(() => this.renderer);
		this.ui.setClearOnShrink(this.settingsManager.getClearOnShrink());
		this.headerContainer = new Container();
		this.documentContainer = new WindowedContainer();
		this.documentContainer.addChild(this.headerContainer);
		this.chatContainer = new StartupChatContainer(isChatMessageComponent, () => this.transcriptScrollView);
		this.documentContainer.addChild(this.chatContainer);
		this.resourceDisclosureContainer = new Container();
		this.startupNoticesContainer = new Container();
		// The isolated engine can emit session_start UI requests as soon as its
		// bridge attaches below, before init() mounts chat in the TUI. Reserve the
		// ordering slots now so those messages can never precede RESOURCES.
		this.chatContainer.addChild(this.resourceDisclosureContainer);
		this.chatContainer.addChild(this.startupNoticesContainer);
		this.pendingMessagesContainer = new Container();
		this.statusContainer = new Container();
		// Widgets give way to a navigation view from the frame the prompt's slot draws it (`dockScene`).
		this.widgetContainerAbove = new WidgetContainer((width) => dockScene(this, width));
		this.widgetContainerBelow = new WidgetContainer((width) => dockScene(this, width));
		this.keybindings = KeybindingsManager.create(runtimeHost.services.agentDir);
		this.reloadCoordinator = new KeybindingsReloadCoordinator(this.keybindings);
		setKeybindings(this.keybindings);
		const editorPaddingX = this.settingsManager.getEditorPaddingX();
		const autocompleteMaxVisible = this.settingsManager.getAutocompleteMaxVisible();
		this.defaultEditor = new CustomEditor(this.ui, getEditorTheme(), this.keybindings, {
			paddingX: editorPaddingX,
			autocompleteMaxVisible,
			topRuleLabel: () => this.sessionManager.getSessionName(),
		});

		this.editor = this.defaultEditor;
		this.editorContainer = new PromptSlot(this.ui, () => this.workingIndicatorEmbedded, screenHoldOf(this));
		this.editorContainer.addChild(this.editor as Component);
		this.footerDataProvider = new FooterDataProvider(this.sessionManager.getCwd());
		this.footer = new FooterComponent(
			this.session,
			this.footerDataProvider,
			undefined,
			(width) => navigationShown(this, width),
			undefined,
			() => {
				// While a subagent is shown, `← main chat` leads the hints whenever ← would go there.
				const back = viewedAgentBackKeys(this);
				return mainComposerFooterHints(
					this.keybindings,
					undefined,
					back === undefined ? undefined : { keys: back, label: VIEWED_AGENT_BACK_LABEL },
				);
			},
		);
		// While a navigation view is on its way the footer still shows its hints, which take no clicks then.
		this.footerContainer = new WidgetContainer((width) => (dockScene(this, width) === "inert" ? "inert" : "live"));
		this.footerContainer.addChild(this.footer);
		this.usageMeter = new UsageMeterComponent(this.session, () => {
			const viewed = this.agentView?.viewed;
			return viewed?.kind === "agent" ? viewed.port.status() : undefined;
		});
		this.usageMeter.setAutoCompactEnabled(this.session.autoCompactionEnabled);

		// Load hide thinking block setting
		this.hideThinkingBlock = this.settingsManager.getHideThinkingBlock();
		this.outputPad = this.settingsManager.getOutputPad();

		// Register themes from resource loader and initialize
		setRegisteredThemes(this.session.resourceLoader.getThemes().themes);
		this.themeController = new InteractiveThemeController(this.ui, {
			getSettingsManager: () => this.settingsManager,
			showError: (message) => this.showError(message),
			onChanged: () => this.updateEditorBorderColor(),
			initialThemeSetting: options.initialThemeSetting,
		});
		const disposeEngineHost = attachInteractiveEngineHost(
			runtimeHost,
			this.createExtensionUIContext(),
			this.handleEngineDiagnostic.bind(this),
			{
				isFullscreen: () => this.renderer.mode === "fullscreen",
				onRendererReplaced: (listener) => this.onTuiRendererChange(listener),
				chatRenderSettings: () => ({
					hideThinkingBlock: this.hideThinkingBlock,
					toolOutputExpanded: this.toolOutputExpanded,
					fullscreenScrollbar: this.settingsManager.getFullscreenScrollbar(),
					fullscreenWheelScrollLines: this.settingsManager.getFullscreenWheelScrollLines(),
					showImages: this.settingsManager.getShowImages(),
					imageWidthCells: this.settingsManager.getImageWidthCells(),
				}),
				navigationPending: () => dockScene(this, this.ui.terminal.columns) === "inert",
				keepPromptUntil: (ready) => {
					if (this.editorContainer instanceof PromptSlot)
						this.editorContainer.holdUntil(ready, this.editor as Component);
				},
			},
			(handler) => {
				this.interactiveEngineShortcutHandler = handler;
				this.defaultEditor.onExtensionShortcut = handler;
				return () => {
					if (this.interactiveEngineShortcutHandler === handler) this.interactiveEngineShortcutHandler = undefined;
					if (this.defaultEditor.onExtensionShortcut === handler)
						this.defaultEditor.onExtensionShortcut = undefined;
				};
			},
			this.keybindings,
			(event) => this.programStatus.handleUIPrompt(event),
		);
		// Declared by the queueing mixin, which a host that never queues may not load.
		const disposeSteeringRecovery =
			typeof this.attachSteeringEngineRecovery === "function" ? this.attachSteeringEngineRecovery() : () => {};
		// Restore interrupted running subagents in the replacement engine without replaying deliveries or prompting.
		const disposePostCrashRecovery =
			runtimeHost instanceof IsolatedInteractiveRuntime
				? runtimeHost.onEngineRecovered((replaced) => {
						if (!replaced || this.isShuttingDown) return;
						const session = this.session;
						const generation = runtimeHost.getEngineGeneration();
						void runtimeHost.startPendingRecoveryRestore("resume").catch(() => {
							if (
								this.session !== session ||
								this.isShuttingDown ||
								runtimeHost.getEngineGeneration() !== generation
							)
								return;
						});
					})
				: () => {};
		this.disposeInteractiveEngineHost = () => {
			disposePostCrashRecovery();
			disposeSteeringRecovery();
			disposeEngineHost();
		};
	}

	// Maximum total widget lines to prevent viewport overflow
	static readonly MAX_WIDGET_LINES = 10;

	/**
	 * Gracefully shutdown the agent.
	 * Stops the TUI before emitting shutdown events so extension UI cleanup cannot
	 * repaint the final frame while the process is exiting.
	 */
	isShuttingDown = false;
	postStartupTimer: ReturnType<typeof setTimeout> | undefined = undefined;
	writeExitOutputInSlices = false;
	exitOutputWritten: Promise<void> | undefined;
	installChangeWarningShown = false;
}
