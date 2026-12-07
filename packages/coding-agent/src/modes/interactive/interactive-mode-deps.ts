import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type { AgentMessage } from "@bastani/atomic-agent-core";
export {
	type Api,
	type AssistantMessage,
	getProviders,
	type ImageContent,
	type Message,
	type Model,
	type OAuthSelectPrompt,
} from "@bastani/atomic-ai/compat";
export { default as chalk } from "chalk";
export { fs, os, path };
export type OAuthProviderId = string;
export type {
	AutocompleteItem,
	AutocompleteProvider,
	AutocompleteSuggestions,
	EditorComponent,
	Keybinding,
	KeyId,
	MarkdownTheme,
	OverlayHandle,
	OverlayOptions,
	SlashCommand,
} from "@bastani/atomic-tui";
export {
	CombinedAutocompleteProvider,
	type Component,
	Container,
	fuzzyFilter,
	getCapabilities,
	hyperlink,
	Loader,
	type LoaderIndicatorOptions,
	Markdown,
	matchesKey,
	ProcessTerminal,
	Spacer,
	setKeybindings,
	Text,
	TruncatedText,
	type TUI,
	TuiMainScreen,
	visibleWidth,
} from "@bastani/atomic-tui";
export { spawn, spawnSync } from "child_process";
export {
	APP_NAME,
	APP_TITLE,
	CHANGELOG_URL,
	ENV_OFFLINE,
	getAgentDir,
	getAuthPath,
	getDebugLogPath,
	getDocsPath,
	getEnvValue,
	getShareViewerUrl,
	VERSION,
	VERSION_ADOPTION_ENDPOINT,
} from "../../config.js";
export { type AgentSession, type AgentSessionEvent, parseSkillBlock } from "../../core/agent-session.js";
export { type AgentSessionRuntime, SessionImportFileNotFoundError } from "../../core/agent-session-runtime.ts";
export { formatNoModelsAvailableMessage } from "../../core/auth-guidance.ts";
export type { VerbatimCompactionResult } from "../../core/compaction/index.ts";
export { setDebugSetting } from "../../core/debug-setting.ts";
export type {
	AutocompleteProviderFactory,
	EditorFactory,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionRunner,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionWidgetOptions,
	HostCustomUiState,
	HostCustomUiStateListener,
	ProjectTrustContext,
} from "../../core/extensions/index.js";
export { FooterDataProvider, type ReadonlyFooterDataProvider } from "../../core/footer-data-provider.ts";
export { configureHttpDispatcher } from "../../core/http-dispatcher.ts";
export { type AppKeybinding, KeybindingsManager } from "../../core/keybindings.ts";
export {
	defaultModelPerProvider,
	findExactModelReferenceMatch,
	findInitialModel,
	resolveModelScopeFromModels,
	resolveModelScopeWithDiagnostics,
	resolveRestoredModelReference,
	uncachedCopilotModelHint,
} from "../../core/model-resolver.ts";
export { DefaultPackageManager } from "../../core/package-manager.ts";
export { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "../../core/provider-display-names.ts";
export type { ResourceDiagnostic } from "../../core/resource-loader.ts";
export {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdOptions,
	type MissingSessionCwdChoice,
	MissingSessionCwdError,
} from "../../core/session-cwd.ts";
export { type SessionContext, SessionManager } from "../../core/session-manager.ts";
export { type ChangelogVersionRecordResult, recordLastChangelogVersion } from "../../core/settings-manager-core.ts";
export { BUILTIN_SLASH_COMMANDS, BUNDLED_EXTENSION_SLASH_COMMANDS } from "../../core/slash-commands.js";
export type { SourceInfo } from "../../core/source-info.ts";
export { isInstallTelemetryEnabled, sendVersionAdoptionPing } from "../../core/telemetry.ts";
export { recordTimeSinceReset } from "../../core/timings.ts";
export type { TruncationResult } from "../../core/tools/truncate.ts";
export {
	getProjectTrustPathAsync,
	hasProjectConfigDir,
	hasProjectTrustInputs,
	hasTrustRequiringProjectResources,
	hasTrustRequiringProjectResourcesAsync,
	ProjectTrustStore,
} from "../../core/trust-manager.ts";
export {
	getCachedChangelog,
	getChangelogHighlights,
	getChangelogPath,
	getEntriesForVersion,
	getNewEntries,
	needsChangelogPreload,
	normalizeChangelogLinks,
	parseChangelog,
	parseChangelogAsync,
	preloadChangelog,
} from "../../utils/changelog.ts";
export { copyToClipboard } from "../../utils/clipboard.js";
export { parseGitUrl } from "../../utils/git.ts";
export { getCwdRelativePath } from "../../utils/paths.ts";
export { getPiUserAgent } from "../../utils/pi-user-agent.ts";
export { killTrackedDetachedChildren } from "../../utils/shell.ts";
export { ensureTool } from "../../utils/tools-manager.ts";
export { checkForNewPiVersion } from "../../utils/version-check.ts";
export {
	combineQueuedMessagesForEditor,
	openExternalEditorForText,
	pasteClipboardImageToEditor,
} from "./chat-input-actions.ts";
export { ArminComponent } from "./components/armin.ts";
export { AssistantMessageComponent } from "./components/assistant-message.ts";
export { composeStartupIdentity, renderAtomicAnsiBanner } from "./components/atomic-banner.ts";
export { BashExecutionComponent } from "./components/bash-execution.ts";
export { BorderedLoader } from "./components/bordered-loader.ts";
export { BranchSummaryMessageComponent } from "./components/branch-summary-message.ts";
export {
	type ChatMessageEntry,
	type ChatMessageRenderOptions,
	chatEntriesFromAgentMessages,
	type PersistedMessageMeta,
	renderChatMessageEntry,
} from "./components/chat-message-renderer.ts";
export { addChatTranscriptEntry } from "./components/chat-transcript.js";
export { CompactionBoundaryMessageComponent } from "./components/compaction-boundary-message.ts";
export { CountdownTimer } from "./components/countdown-timer.ts";
export { CustomEditor } from "./components/custom-editor.ts";
export { CustomMessageComponent } from "./components/custom-message.ts";
export { DynamicBorder } from "./components/dynamic-border.ts";
export { EarendilAnnouncementComponent, loadEarendilAnnouncementImage } from "./components/earendil-announcement.ts";
export { ExtensionEditorComponent } from "./components/extension-editor.ts";
export { ExtensionInputComponent } from "./components/extension-input.ts";
export { ExtensionSelectorComponent } from "./components/extension-selector.ts";
export { FooterComponent, UsageMeterComponent } from "./components/footer.ts";
export { formatKeyText, keyDisplayText, keyHintIfBound, keyText, keyTextHint } from "./components/keybinding-hints.js";
export { LoginDialogComponent } from "./components/login-dialog.ts";
export { ModelSelectorComponent } from "./components/model-selector.ts";
export { type AuthSelectorProvider, OAuthSelectorComponent } from "./components/oauth-selector.ts";
export { ScopedModelsSelectorComponent } from "./components/scoped-models-selector.ts";
export { SessionSelectorComponent } from "./components/session-selector.ts";
export { decisionSettingScopes, SettingsSelectorComponent } from "./components/settings-selector.ts";
export { SkillInvocationMessageComponent } from "./components/skill-invocation-message.ts";
export { ThinkingSelectorComponent } from "./components/thinking-selector.ts";
export { ToolExecutionComponent } from "./components/tool-execution.ts";
export { TreeSelectorComponent } from "./components/tree-selector.ts";
export { TrustSelectorComponent } from "./components/trust-selector.ts";
export { UserMessageComponent } from "./components/user-message.ts";
export { UserMessageSelectorComponent } from "./components/user-message-selector.ts";
export { getModelSearchText } from "./model-search.ts";
export {
	getAvailableThemes,
	getAvailableThemesWithPaths,
	getEditorTheme,
	getMarkdownTheme,
	getThemeByName,
	onThemeChange,
	refreshCustomThemes,
	setRegisteredThemes,
	stopThemeWatcher,
	Theme,
	theme,
} from "./theme/theme.js";
export { InteractiveThemeController } from "./theme/theme-controller.ts";
export { pickWhimsicalWorkingMessage } from "./whimsical-messages.ts";
