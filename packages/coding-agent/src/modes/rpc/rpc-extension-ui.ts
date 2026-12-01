import * as crypto from "node:crypto";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import type { Component, TUI } from "@bastani/atomic-tui";
import { taskPromptHost } from "../../core/extensions/held-prompts.ts";
import type {
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	HostInputFormRequest,
	HostSessionPickerRequest,
	MessageRenderer,
	ToolRenderers,
	WorkingIndicatorOptions,
} from "../../core/extensions/index.js";
import type { FooterDataProvider } from "../../core/footer-data-provider.ts";
import type { QuestionnaireResult, QuestionParams } from "../../core/tools/ask-user-question/tool/types.js";
import { type Theme, theme } from "../interactive/theme/theme.js";
import type { EngineCustomUiService } from "../interactive-engine/engine-custom-ui.ts";
import type { EngineInputFormService } from "../interactive-engine/engine-input-form.ts";
import type { EngineSessionPickerService } from "../interactive-engine/engine-session-picker.ts";
import type { RpcOutput } from "./rpc-responses.ts";
import type { RpcExtensionUIRequest, RpcExtensionUIResponse } from "./rpc-types.ts";

export interface RpcPendingExtensionRequest {
	resolve: (value: RpcExtensionUIResponse) => void;
	reject: (error: Error) => void;
}

export type RpcPendingExtensionRequests = Map<string, RpcPendingExtensionRequest>;

/** What the RPC client said it can show, through `set_extension_ui_capabilities`. */
export interface RpcExtensionUICapabilities {
	/** The client answers `ask_user_question` as one `questionnaire` request. */
	questionnaire: boolean;
}

interface CreateRpcExtensionUIContextOptions {
	output: RpcOutput;
	pendingExtensionRequests: RpcPendingExtensionRequests;
	isInputEnded?: () => boolean;
	customUi?: EngineCustomUiService;
	sessionPicker?: EngineSessionPickerService;
	inputForm?: EngineInputFormService;
	footerDataProvider?: FooterDataProvider;
	capabilities?: RpcExtensionUICapabilities;
	getToolDefinition?: (toolName: string) => ToolRenderers | undefined;
	getCustomMessageRenderer?: (customType: string) => MessageRenderer | undefined;
}

interface DialogPromiseOptions<T> extends CreateRpcExtensionUIContextOptions {
	dialogOptions: ExtensionUIDialogOptions | undefined;
	defaultValue: T;
	request: Record<string, unknown>;
	parseResponse: (response: RpcExtensionUIResponse) => T;
}

function createDialogPromise<T>({
	output,
	pendingExtensionRequests,
	isInputEnded,
	dialogOptions,
	defaultValue,
	request,
	parseResponse,
}: DialogPromiseOptions<T>): Promise<T> {
	if (dialogOptions?.signal?.aborted || isInputEnded?.()) return Promise.resolve(defaultValue);

	const id = crypto.randomUUID();
	return new Promise((resolve, reject) => {
		let timeoutId: LongTimeout | undefined;

		const cleanup = () => {
			timeoutId?.clear();
			dialogOptions?.signal?.removeEventListener("abort", onAbort);
			pendingExtensionRequests.delete(id);
		};

		const cancel = () => {
			if (!pendingExtensionRequests.has(id)) return;
			cleanup();
			output({ type: "extension_ui_request", id, method: "cancel" });
			resolve(defaultValue);
		};

		const onAbort = () => cancel();
		dialogOptions?.signal?.addEventListener("abort", onAbort, { once: true });

		if (dialogOptions?.timeout) {
			timeoutId = setLongTimeout(cancel, dialogOptions.timeout);
		}

		pendingExtensionRequests.set(id, {
			resolve: (response: RpcExtensionUIResponse) => {
				cleanup();
				resolve(parseResponse(response));
			},
			reject: (error: Error) => {
				cleanup();
				reject(error);
			},
		});
		output({ type: "extension_ui_request", id, ...request } as RpcExtensionUIRequest);
	});
}

function emitExtensionUIRequest(output: RpcOutput, request: Record<string, unknown>): void {
	output({ type: "extension_ui_request", id: crypto.randomUUID(), ...request } as RpcExtensionUIRequest);
}

export function createRpcExtensionUIContext({
	output,
	pendingExtensionRequests,
	isInputEnded,
	customUi,
	sessionPicker,
	inputForm,
	footerDataProvider,
	capabilities,
	getToolDefinition,
	getCustomMessageRenderer,
}: CreateRpcExtensionUIContextOptions): ExtensionUIContext {
	const unsupportedWarnings = new Set<string>();
	let toolsExpanded = false;
	const warnUnsupported = (method: string): void => {
		if (!customUi || unsupportedWarnings.has(method)) return;
		unsupportedWarnings.add(method);
		emitExtensionUIRequest(output, {
			method: "notify",
			message: `${method} is unavailable in isolated interactive mode because it requires a synchronous host callback`,
			notifyType: "warning",
		});
	};
	const ui: ExtensionUIContext = {
		select: (title, options, opts) =>
			createDialogPromise({
				output,
				pendingExtensionRequests,
				isInputEnded,
				dialogOptions: opts,
				defaultValue: undefined,
				request: { method: "select", title, options, timeout: opts?.timeout },
				parseResponse: (response) =>
					"cancelled" in response && response.cancelled
						? undefined
						: "value" in response
							? response.value
							: undefined,
			}),

		confirm: (title, message, opts) =>
			createDialogPromise({
				output,
				pendingExtensionRequests,
				isInputEnded,
				dialogOptions: opts,
				defaultValue: false,
				request: { method: "confirm", title, message, timeout: opts?.timeout },
				parseResponse: (response) =>
					"cancelled" in response && response.cancelled
						? false
						: "confirmed" in response
							? response.confirmed
							: false,
			}),

		input: (title, placeholder, opts) =>
			createDialogPromise({
				output,
				pendingExtensionRequests,
				isInputEnded,
				dialogOptions: opts,
				defaultValue: undefined,
				request: { method: "input", title, placeholder, timeout: opts?.timeout },
				parseResponse: (response) =>
					"cancelled" in response && response.cancelled
						? undefined
						: "value" in response
							? response.value
							: undefined,
			}),

		notify(message: string, type?: "info" | "warning" | "error"): void {
			emitExtensionUIRequest(output, { method: "notify", message, notifyType: type });
		},

		requestRender(): void {
			customUi?.requestRender();
		},

		getHostCustomUiState: () =>
			customUi?.getHostCustomUiState() ?? {
				blockingInlineCustomUiDepth: 0,
				blockingInlineCustomUiActive: false,
			},
		onHostCustomUiStateChange: (listener) => customUi?.onHostCustomUiStateChange(listener) ?? (() => {}),
		onWidgetRelease: (key, listener) => customUi?.onWidgetRelease(key, listener) ?? (() => {}),
		focusHostInlineCustomUi: () => customUi?.focusHostInlineCustomUi() ?? false,

		onTerminalInput(): () => void {
			warnUnsupported("ctx.ui.onTerminalInput");
			return () => {};
		},

		setStatus(key: string, text: string | undefined): void {
			footerDataProvider?.setExtensionStatus(key, text);
			// Isolated custom UI components (e.g. an attached chat footer)
			// re-render only after an engine_custom_invalidate; without this the
			// mirrored status text goes stale until an unrelated repaint occurs.
			customUi?.requestRender();
			emitExtensionUIRequest(output, { method: "setStatus", statusKey: key, statusText: text });
		},

		setWorkingMessage(_message?: string): void {
			// Working message not supported in RPC mode - requires TUI loader access
		},

		setWorkingVisible(_visible: boolean): void {
			// Working visibility not supported in RPC mode - requires TUI loader access
		},

		setWorkingIndicator(_options?: WorkingIndicatorOptions): void {
			// Working indicator customization not supported in RPC mode - requires TUI loader access
		},

		setHiddenThinkingLabel(_label?: string): void {
			// Hidden thinking label not supported in RPC mode - requires TUI message rendering access
		},

		setWidget(key: string, content: unknown, options?: ExtensionWidgetOptions): void {
			if (content === undefined) {
				customUi?.setWidget(key, undefined, options?.placement);
				emitExtensionUIRequest(output, {
					method: "setWidget",
					widgetKey: key,
					widgetLines: undefined,
					widgetPlacement: options?.placement,
				});
				return;
			}
			if (Array.isArray(content)) {
				emitExtensionUIRequest(output, {
					method: "setWidget",
					widgetKey: key,
					widgetLines: content as string[],
					widgetPlacement: options?.placement,
					...(options?.scroll ? { widgetScroll: options.scroll } : {}),
				});
				return;
			}
			if (typeof content === "function") {
				if (!customUi) throw new Error("Component-factory widgets are unavailable in this RPC host.");
				customUi.setWidget(
					key,
					content as (tui: TUI, theme: Theme) => Component & { dispose?(): void },
					options?.placement,
					options?.scroll,
				);
				return;
			}
			warnUnsupported("component-factory widgets");
		},

		setFooter(): void {
			warnUnsupported("ctx.ui.setFooter");
		},

		setHeader(): void {
			warnUnsupported("ctx.ui.setHeader");
		},

		setTitle(title: string): void {
			emitExtensionUIRequest(output, { method: "setTitle", title });
		},

		custom: (factory, options) =>
			customUi ? customUi.custom(factory, options) : Promise.resolve(undefined as never),

		// Exposed in the isolated engine child, where the terminal host mounts
		// the real session selector natively so picker navigation never crosses
		// the process boundary. Absent in plain headless RPC (no interactive
		// host); callers must fail with an actionable error, not degrade.
		...(sessionPicker
			? { hostSessionPicker: (request: HostSessionPickerRequest) => sessionPicker.open(request) }
			: {}),
		...(inputForm ? { hostInputForm: (request: HostInputFormRequest) => inputForm.open(request) } : {}),

		// Plain RPC can't render the questionnaire; a client that said it can answer one gets it as one request.
		// The interactive engine child keeps rendering it in the terminal host.
		...(customUi
			? {}
			: {
					hostQuestionnaire: (params: QuestionParams, signal?: AbortSignal) =>
						capabilities?.questionnaire
							? createDialogPromise<QuestionnaireResult>({
									output,
									pendingExtensionRequests,
									isInputEnded,
									dialogOptions: signal ? { signal } : undefined,
									defaultValue: { answers: [], cancelled: true },
									request: { method: "questionnaire", questions: params.questions },
									parseResponse: (response) =>
										"answers" in response
											? { answers: response.answers, cancelled: false }
											: { answers: [], cancelled: true },
								})
							: Promise.resolve(undefined),
				}),

		pasteToEditor(text: string): void {
			// Paste handling not supported in RPC mode - falls back to setEditorText
			this.setEditorText(text);
		},

		setEditorText(text: string): void {
			emitExtensionUIRequest(output, { method: "set_editor_text", text });
		},

		getEditorText(): string {
			warnUnsupported("ctx.ui.getEditorText");
			return "";
		},

		editor: (title, prefill, opts) =>
			createDialogPromise({
				output,
				pendingExtensionRequests,
				isInputEnded,
				dialogOptions: opts,
				defaultValue: undefined,
				request: { method: "editor", title, prefill },
				parseResponse: (response) =>
					"cancelled" in response && response.cancelled
						? undefined
						: "value" in response
							? response.value
							: undefined,
			}),

		addAutocompleteProvider(): void {
			warnUnsupported("ctx.ui.addAutocompleteProvider");
		},

		setEditorComponent(): void {
			warnUnsupported("ctx.ui.setEditorComponent");
		},

		getEditorComponent() {
			// Custom editor components not supported in RPC mode
			return undefined;
		},

		getFooterDataProvider() {
			return (
				footerDataProvider ?? {
					getGitBranch: () => null,
					getExtensionStatuses: () => new Map(),
					getAvailableProviderCount: () => 1,
					onBranchChange: () => () => {},
				}
			);
		},

		get theme() {
			return theme;
		},

		getAllThemes() {
			return [];
		},

		getTheme(_name: string) {
			return undefined;
		},

		setTheme(_theme: string | Theme) {
			// Theme switching not supported in RPC mode
			return { success: false, error: "Theme switching not supported in RPC mode" };
		},

		getToolsExpanded() {
			return toolsExpanded;
		},

		setToolsExpanded(expanded: boolean) {
			if (expanded === toolsExpanded) return;
			toolsExpanded = expanded;
			customUi?.requestRender();
		},

		getChatRenderSettings() {
			const host = customUi?.getHostRenderSettings();
			return {
				hideThinkingBlock: host?.hideThinkingBlock ?? false,
				...(host === undefined
					? {}
					: {
							fullscreenScrollbar: host.fullscreenScrollbar,
							fullscreenWheelScrollLines: host.fullscreenWheelScrollLines,
						}),
				hiddenThinkingLabel: "Thinking...",
				toolOutputExpanded: toolsExpanded,
				showImages: host?.showImages ?? false,
				imageWidthCells: host?.imageWidthCells ?? 60,
				markdownTransformers: [],
				getToolDefinition: getToolDefinition ?? (() => undefined),
				getCustomMessageRenderer: getCustomMessageRenderer ?? (() => undefined),
			};
		},
	};
	return customUi ? taskPromptHost(ui) : ui;
}
