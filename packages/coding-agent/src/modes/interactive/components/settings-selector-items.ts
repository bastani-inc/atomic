import type { ThinkingLevel } from "@bastani/atomic-agent-core";
import { getCapabilities, type SettingItem } from "@bastani/atomic-tui";
import { CONFIG_DIR_NAME } from "../../../config.js";
import { formatHttpIdleTimeoutMs, HTTP_IDLE_TIMEOUT_CHOICES } from "../../../core/http-dispatcher.ts";
import { formatModelLabel } from "../../../core/model-label.ts";
import type { Settings } from "../../../core/settings-schema.ts";
import { terminalDisplayText } from "../../../utils/terminal-text.ts";
import { keyDisplayText } from "./keybinding-hints.js";
import { DEFAULT_PROJECT_TRUST_LABELS } from "./settings-selector-options.ts";
import { SelectSubmenu, ThemeSubmenu, WarningSettingsSubmenu } from "./settings-selector-submenus.ts";
import type { SettingsCallbacks, SettingsConfig } from "./settings-selector-types.ts";

/** Keep editing a project override (including Automatic) when it already exists. */
export function decisionSettingScopes(project: Pick<Settings, "decisionModel">): {
	readonly decisionModelScope: "global" | "project";
} {
	return { decisionModelScope: project.decisionModel === undefined ? "global" : "project" };
}

/**
 * Sentinel row shown when no default-model catalog entry exists to configure.
 * Upstream uses a double-underscore `none` marker; Atomic must not, because
 * `test/ci/subagents-clean-break-contracts.test.ts` bans that exact literal as
 * a deleted subagent environment key.
 */
const NO_DEFAULT_MODELS_VALUE = "__no-models__";
const COMPACTION_AUTO_LABEL = "Automatic";
const DECISION_UNSET_LABEL = "Not set";

/** Index just after the compaction items, where the image and UI toggles start. */
function afterCompactionItems(items: SettingItem[]): number {
	return items.findIndex((item) => item.id === "autocompact") + 1;
}

function insertImageItems(items: SettingItem[], config: SettingsConfig): void {
	if (!getCapabilities().images) return;
	const start = afterCompactionItems(items);

	items.splice(start, 0, {
		id: "show-images",
		label: "Show images",
		description: "Render images inline in terminal",
		currentValue: config.showImages ? "true" : "false",
		values: ["true", "false"],
	});
	items.splice(start + 1, 0, {
		id: "image-width-cells",
		label: "Image width",
		description: "Preferred inline image width in terminal cells",
		currentValue: String(config.imageWidthCells),
		values: ["60", "80", "120"],
	});
}

function insertAfter(items: SettingItem[], afterId: string, item: SettingItem): void {
	const index = items.findIndex((candidate) => candidate.id === afterId);
	items.splice(index + 1, 0, item);
}

function insertUiToggles(items: SettingItem[], config: SettingsConfig): void {
	const supportsImages = getCapabilities().images;
	items.splice(afterCompactionItems(items) + (supportsImages ? 2 : 0), 0, {
		id: "auto-resize-images",
		label: "Auto-resize images",
		description: "Resize large images to 2000x2000 max for better model compatibility",
		currentValue: config.autoResizeImages ? "true" : "false",
		values: ["true", "false"],
	});
	insertAfter(items, "auto-resize-images", {
		id: "block-images",
		label: "Block images",
		description: "Prevent images from being sent to LLM providers",
		currentValue: config.blockImages ? "true" : "false",
		values: ["true", "false"],
	});
	insertAfter(items, "block-images", {
		id: "skill-commands",
		label: "Skill commands",
		description: "Register skills as /skill:name commands",
		currentValue: config.enableSkillCommands ? "true" : "false",
		values: ["true", "false"],
	});
	insertAfter(items, "skill-commands", {
		id: "show-hardware-cursor",
		label: "Show hardware cursor",
		description: "Use the terminal cursor instead of Atomic's drawn cursor",
		currentValue: config.showHardwareCursor ? "true" : "false",
		values: ["true", "false"],
	});
	insertAfter(items, "show-hardware-cursor", {
		id: "fullscreen-scrollbar",
		label: "Fullscreen scrollbar",
		description: "Scrollbar behavior for the fullscreen transcript",
		currentValue: config.fullscreenScrollbar,
		values: ["auto", "always", "hidden"],
	});
	insertAfter(items, "fullscreen-scrollbar", {
		id: "fullscreen-exit-output",
		label: "Fullscreen exit output",
		description: "Print the transcript or only a session resume hint when exiting",
		currentValue: config.fullscreenExitOutput,
		values: ["transcript", "resume-hint"],
	});
	insertAfter(items, "fullscreen-exit-output", {
		id: "fullscreen-copy-on-select",
		label: "Fullscreen copy on select",
		description: "Copy selected transcript text automatically on mouse release",
		currentValue: config.fullscreenCopyOnSelect ? "true" : "false",
		values: ["true", "false"],
	});
	insertAfter(items, "fullscreen-copy-on-select", {
		id: "fullscreen-wheel-scroll-lines",
		label: "Fullscreen wheel scroll lines",
		description: "Lines per wheel event, or auto acceleration",
		currentValue: String(config.fullscreenWheelScrollLines ?? "auto"),
		values: [
			"auto",
			...[...new Set([1, 2, 3, 5, 10, config.fullscreenWheelScrollLines])]
				.filter((lines): lines is number => typeof lines === "number")
				.sort((a, b) => a - b)
				.map(String),
		],
	});
	insertAfter(items, "fullscreen-wheel-scroll-lines", {
		id: "editor-padding",
		label: "Editor padding",
		description: "Horizontal padding for input editor (0-3)",
		currentValue: String(config.editorPaddingX),
		values: ["0", "1", "2", "3"],
	});
	insertAfter(items, "editor-padding", {
		id: "output-padding",
		label: "Output padding",
		description: "Horizontal padding for messages, tool output, and command output",
		currentValue: String(config.outputPad),
		values: ["0", "1"],
	});
	insertAfter(items, "output-padding", {
		id: "autocomplete-max-visible",
		label: "Autocomplete max items",
		description: "Max visible items in autocomplete dropdown (3-20)",
		currentValue: String(config.autocompleteMaxVisible),
		values: ["3", "5", "7", "10", "15", "20"],
	});
	insertAfter(items, "autocomplete-max-visible", {
		id: "clear-on-shrink",
		label: "Clear on shrink",
		description: "Clear empty rows when content shrinks (may cause flicker)",
		currentValue: config.clearOnShrink ? "true" : "false",
		values: ["true", "false"],
	});
	insertAfter(items, "clear-on-shrink", {
		id: "terminal-progress",
		label: "Terminal progress",
		description: "Show OSC 9;4 progress indicators in the terminal tab bar",
		currentValue: config.showTerminalProgress ? "true" : "false",
		values: ["true", "false"],
	});
	insertAfter(items, "terminal-progress", {
		id: "cache-miss-notices",
		label: "Cache miss notices",
		description: "Show cache costs and provider recovery diagnostics",
		currentValue: config.showCacheMissNotices ? "true" : "false",
		values: ["true", "false"],
	});
	insertAfter(items, "cache-miss-notices", {
		id: "cache-warming",
		label: "Cache warming",
		description: "Refresh prompt caches before they expire. Each refresh costs money.",
		currentValue: config.cacheWarming,
		values: ["off", "streaming", "idle"],
	});
}

export function buildSettingsItems(config: SettingsConfig, callbacks: SettingsCallbacks): SettingItem[] {
	const followUpKey = keyDisplayText("app.message.followUp");
	let currentWarnings = { ...config.warnings };

	const items: SettingItem[] = [
		{
			id: "autocompact",
			label: "Auto-compact",
			description: "Automatically compact context when it gets too large",
			currentValue: config.autoCompact ? "true" : "false",
			values: ["true", "false"],
		},
		{
			id: "steering-mode",
			label: "Steering mode",
			description:
				"enter while streaming queues steering messages. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.",
			currentValue: config.steeringMode,
			values: ["one-at-a-time", "all"],
		},
		{
			id: "follow-up-mode",
			label: "Follow-up mode",
			description: `${followUpKey} queues follow-up messages until agent stops. 'one-at-a-time': deliver one, wait for response. 'all': deliver all at once.`,
			currentValue: config.followUpMode,
			values: ["one-at-a-time", "all"],
		},
		{
			id: "transport",
			label: "Transport",
			description: "Preferred transport for providers that support multiple transports",
			currentValue: config.transport,
			values: ["sse", "websocket", "websocket-cached", "auto"],
		},
		{
			id: "http-idle-timeout",
			label: "HTTP idle timeout",
			description:
				"Maximum idle gap while waiting for HTTP headers or body chunks. Disable for local models that pause longer than five minutes.",
			currentValue: formatHttpIdleTimeoutMs(config.httpIdleTimeoutMs),
			values: HTTP_IDLE_TIMEOUT_CHOICES.map((choice) => choice.label),
		},
		{
			id: "hide-thinking",
			label: "Hide thinking",
			description: "Hide thinking blocks in assistant responses",
			currentValue: config.hideThinkingBlock ? "true" : "false",
			values: ["true", "false"],
		},
		{
			id: "mermaid-rendering",
			label: "Mermaid diagrams",
			description: "Render Mermaid code blocks as Unicode diagrams",
			currentValue: config.mermaidRenderingMode,
			values: ["off", "final", "streaming"],
		},
		{
			id: "latex-rendering",
			label: "LaTeX math",
			description: "Render LaTeX expressions as Unicode math",
			currentValue: config.latexRenderingEnabled ? "true" : "false",
			values: ["true", "false"],
		},
		{
			id: "collapse-changelog",
			label: "Collapse changelog",
			description: "Show condensed changelog after updates",
			currentValue: config.collapseChangelog ? "true" : "false",
			values: ["true", "false"],
		},
		{
			id: "quiet-startup",
			label: "Quiet startup",
			description: "Disable verbose printing at startup (header: keep only the startup header)",
			currentValue: String(config.quietStartup),
			values: ["true", "header", "false"],
		},
		{
			id: "install-telemetry",
			label: "Install telemetry",
			description:
				"Send a version-adoption ping on the first interactive launch with fresh settings or after an update with changelog entries",
			currentValue: config.enableInstallTelemetry ? "true" : "false",
			values: ["true", "false"],
		},
		{
			id: "default-project-trust",
			label: "Default project trust",
			description: "Fallback behavior when no extension or saved trust decision decides project trust",
			currentValue: DEFAULT_PROJECT_TRUST_LABELS[config.defaultProjectTrust],
			values: Object.values(DEFAULT_PROJECT_TRUST_LABELS),
		},
		{
			id: "double-escape-action",
			label: "Double-escape action",
			description: "Action when pressing esc twice with empty editor",
			currentValue: config.doubleEscapeAction,
			values: ["tree", "fork", "none"],
		},
		{
			id: "tree-filter-mode",
			label: "Tree filter mode",
			description: "Default filter when opening /tree",
			currentValue: config.treeFilterMode,
			values: ["default", "no-tools", "user-only", "labeled-only", "all"],
		},
		{
			id: "debug",
			label: "Debug mode",
			description: `Turn on every debug output and write it to ~/${CONFIG_DIR_NAME}/agent/atomic-debug.log (where /debug writes its render and message dump)`,
			currentValue: config.debug ? "true" : "false",
			values: ["true", "false"],
		},
		{
			id: "warnings",
			label: "Warnings",
			description: "Enable or disable individual warnings",
			currentValue: "configure",
			submenu: (_currentValue, done) =>
				new WarningSettingsSubmenu(
					currentWarnings,
					(warnings) => {
						currentWarnings = warnings;
						callbacks.onWarningsChange(warnings);
					},
					() => done(),
				),
		},
		{
			id: "decision-model",
			label: "Decision model",
			description: `Saves to ${config.decisionModelScope ?? "global"} settings; classifier used for decisions, not chat`,
			currentValue:
				config.decisionModel && config.decisionModel !== "auto" ? config.decisionModel : DECISION_UNSET_LABEL,
			submenu: (_currentValue, done) => {
				const current = config.decisionModel === "auto" ? "" : (config.decisionModel ?? "");
				const isProviderAuthenticated = (provider: string): boolean => {
					const explicit = config.classifierProviderAuth?.[provider];
					if (explicit !== undefined) return explicit;
					return true;
				};
				const classifiers = [...(config.availableClassifierModels ?? [])].sort((a, b) => {
					const aAuth = isProviderAuthenticated(a.provider) ? 0 : 1;
					const bAuth = isProviderAuthenticated(b.provider) ? 0 : 1;
					if (aAuth !== bAuth) return aAuth - bAuth;
					return `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`);
				});
				const options = [
					{
						value: "",
						label: DECISION_UNSET_LABEL,
						description: "No classifier configured; decisions raise an error until set",
					},
					...classifiers.map((model) => ({
						value: `${model.provider}/${model.id}`,
						label: formatModelLabel(model),
						description: terminalDisplayText(
							isProviderAuthenticated(model.provider)
								? model.name
								: `${model.name} · requires /login ${model.provider}`,
						),
					})),
				];
				if (current && !options.some((option) => option.value === current)) {
					options.push({
						value: current,
						label: current,
						description: "Configured model is not currently available",
					});
				}
				return new SelectSubmenu(
					"Decision model",
					`Saves to ${config.decisionModelScope ?? "global"} settings. Choose a registered classifier permitted to receive decision context. Leave ${DECISION_UNSET_LABEL} to require setting one before decisions run.`,
					options.map((option) => ({
						...option,
						label: `${option.value === current ? "✓ " : "  "}${option.label}`,
					})),
					current,
					(value) => {
						callbacks.onDecisionModelChange?.(value);
						config.decisionModel = value;
						done(value || DECISION_UNSET_LABEL);
					},
					() => done(),
					undefined,
					true,
				);
			},
		},
		{
			id: "compaction-model",
			label: "Compaction model",
			description: `Saves to ${config.compactionModelScope ?? "global"} settings; Automatic clears the context and the agent recovers from session history`,
			currentValue:
				config.compactionModel && config.compactionModel !== "auto"
					? config.compactionModel
					: COMPACTION_AUTO_LABEL,
			submenu: (_currentValue, done) => {
				const current = config.compactionModel === "auto" ? "" : (config.compactionModel ?? "");
				const isProviderAuthenticated = (provider: string): boolean => {
					const explicit = config.compactorProviderAuth?.[provider];
					if (explicit !== undefined) return explicit;
					if (provider === "morph") return config.morphAuthenticated === true;
					return true;
				};
				const models = [...(config.availableCompactorModels ?? [])].sort((a, b) => {
					const aAuth = isProviderAuthenticated(a.provider) ? 0 : 1;
					const bAuth = isProviderAuthenticated(b.provider) ? 0 : 1;
					if (aAuth !== bAuth) return aAuth - bAuth;
					return `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`);
				});
				const options = [
					{
						value: "",
						label: COMPACTION_AUTO_LABEL,
						description: "Clear the context; the agent recovers what it needs from session history",
					},
					...models.map((model) => ({
						value: `${model.provider}/${model.id}`,
						label: formatModelLabel(model),
						description: terminalDisplayText(
							isProviderAuthenticated(model.provider)
								? model.name
								: `${model.name} · requires /login ${model.provider}`,
						),
					})),
				];
				if (current && !options.some((option) => option.value === current)) {
					options.push({
						value: current,
						label: current,
						description: "Configured model is not currently available",
					});
				}
				return new SelectSubmenu(
					"Compaction model",
					`Saves to ${config.compactionModelScope ?? "global"} settings. A compactor model receives the conversation in context; its output replaces it.`,
					options.map((option) => ({
						...option,
						label: `${option.value === current ? "✓ " : "  "}${option.label}`,
					})),
					current,
					(value) => {
						callbacks.onCompactionModelChange?.(value);
						config.compactionModel = value;
						done(value || COMPACTION_AUTO_LABEL);
					},
					() => done(),
					undefined,
					true,
				);
			},
		},
		{
			id: "model-thinking",
			label: "Default thinking level per model",
			description: "Search models and set a startup thinking override",
			currentValue:
				Object.keys(config.modelThinkingLevels ?? {}).length === 0
					? "none"
					: `${Object.keys(config.modelThinkingLevels ?? {}).length} configured`,
			submenu: (_currentValue, done) => {
				const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
				const thinkingCountLabel = () => {
					const count = Object.keys(config.modelThinkingLevels ?? {}).length;
					return count === 0 ? "none" : `${count} configured`;
				};
				const options = (config.availableDefaultModels ?? []).flatMap((model) => {
					const key = `${model.provider}/${model.id}`;
					const available = model.reasoning ? levels : (["off"] as ThinkingLevel[]);
					// Upstream pi #8900 marks the active option with a leading "✓ " so it stays
					// visible while the cursor browses elsewhere. Upstream marks the level label;
					// Atomic flattened the two-stage picker into one model × level list, so the
					// marker goes on the row whose level is the configured override.
					const activeLevel = config.modelThinkingLevels?.[key];
					const items = available.map((level) => ({
						value: `${key}\0${level}`,
						label: `${level === activeLevel ? "✓ " : "  "}${formatModelLabel(model)}`,
						description: `${level}${activeLevel === level ? " · default" : ""}`,
					}));
					if (activeLevel !== undefined)
						items.push({
							value: `${key}\0`,
							label: `  ${formatModelLabel(model)}`,
							description: "clear override",
						});
					return items;
				});
				// An empty catalog must explain itself instead of opening a zero-row
				// picker; upstream 2ff8ba6223/5133c9284f use a sentinel row for this.
				if (options.length === 0)
					options.push({
						value: NO_DEFAULT_MODELS_VALUE,
						label: "No models available",
						description: "Log in to a provider or configure an API key first",
					});
				return new SelectSubmenu(
					"Per-Model Thinking Level",
					"Select a model and thinking level",
					options,
					"",
					(value) => {
						if (value === NO_DEFAULT_MODELS_VALUE) {
							done();
							return;
						}
						const [key, level] = value.split("\0");
						const slash = key.indexOf("/");
						const provider = key.slice(0, slash);
						const modelId = key.slice(slash + 1);
						if (level) {
							callbacks.onModelThinkingLevelChange?.(provider, modelId, level as ThinkingLevel);
							config.modelThinkingLevels = { ...config.modelThinkingLevels, [key]: level as ThinkingLevel };
						} else {
							callbacks.onModelThinkingLevelRemove?.(provider, modelId);
							const next = { ...config.modelThinkingLevels };
							delete next[key];
							config.modelThinkingLevels = next;
						}
						done(thinkingCountLabel());
					},
					() => done(),
					undefined,
					true,
				);
			},
		},
		{
			id: "theme",
			label: "Theme",
			description: "Color theme for the interface",
			currentValue: config.currentTheme,
			submenu: (currentValue, done) =>
				new ThemeSubmenu(currentValue, config.terminalTheme, config.availableThemes, callbacks, done),
		},
	];

	insertImageItems(items, config);
	insertUiToggles(items, config);
	return items;
}
