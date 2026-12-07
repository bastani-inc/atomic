import type { Theme } from "../modes/interactive/theme/theme.js";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import type { EventBus } from "./event-bus.js";
import type { PackageMcpServerSource } from "./extensions/loader.ts";
import type { ExtensionRuntime, InlineExtension, LoadExtensionsResult } from "./extensions/types.ts";
import type { LegacyWorkflowFiles } from "./legacy-workflows.js";
import type { McpServerContribution } from "./mcp-servers.ts";
import type { DefaultPackageManager, PathMetadata } from "./package-manager.ts";
import type { PromptTemplate } from "./prompt-templates.ts";
import type { DefaultResourceLoaderInheritanceSnapshot, PackageAgentFile } from "./resource-loader-types.ts";
import type { PackageSource, Settings, SettingsManager } from "./settings-manager.ts";
import type { SkillCatalog } from "./skill-catalog.ts";
import type { Skill } from "./skills.ts";
import type { SourceInfo } from "./source-info.ts";

export interface DeferredStartupSettingsSnapshot {
	readonly projectTrusted: boolean;
	readonly globalSettings: Settings;
	readonly projectSettings: Settings;
	readonly settings: Settings;
}

export interface ResourceLoaderInternals {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
	eventBus: EventBus;
	packageManager: DefaultPackageManager;
	additionalExtensionPaths: string[];
	additionalSkillPaths: string[];
	additionalPromptTemplatePaths: string[];
	additionalThemePaths: string[];
	builtinPackagePaths: PackageSource[];
	extensionFactories: InlineExtension[];
	noExtensions: boolean;
	noBuiltinExtensions: boolean;
	disabledBuiltinExtensions: Set<string>;
	noSkills: boolean;
	noPromptTemplates: boolean;
	noThemes: boolean;
	noContextFiles: boolean;
	reportUnreadableContextFiles: boolean;
	systemPromptSource?: string;
	appendSystemPromptSource?: string[];
	extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
		agentsFiles: Array<{ path: string; content: string }>;
	};
	systemPromptOverride?: (base: string | undefined) => string | undefined;
	appendSystemPromptOverride?: (base: string[]) => string[];
	extensionsResult: LoadExtensionsResult;
	skills: Skill[];
	skillDiagnostics: ResourceDiagnostic[];
	skillCatalog: SkillCatalog;
	prompts: PromptTemplate[];
	promptDiagnostics: ResourceDiagnostic[];
	themes: Theme[];
	themeDiagnostics: ResourceDiagnostic[];
	agentsFiles: Array<{ path: string; content: string }>;
	contextDiagnostics: ResourceDiagnostic[];
	systemPrompt?: string;
	systemPromptSourcePath?: string;
	appendSystemPrompt: string[];
	appendSystemPromptSourcePaths: string[];
	legacyWorkflowFiles?: LegacyWorkflowFiles;
	packageAgents: readonly PackageAgentFile[];
	mcpServerContributions: McpServerContribution[];
	trustedBorrowedProjectLocalSources?: Set<string>;
	lastSkillPaths: string[];
	extensionSkillSourceInfos: Map<string, SourceInfo>;
	extensionPromptSourceInfos: Map<string, SourceInfo>;
	extensionThemeSourceInfos: Map<string, SourceInfo>;
	/**
	 * Package metadata discovered by the most recent reload, keyed by resource path.
	 * Retained so later extendResources() passes still resolve package source info.
	 */
	resourceMetadataByPath: Map<string, PathMetadata>;
	lastPromptPaths: string[];
	lastThemePaths: string[];
	loaded: boolean;
	deferredInitialLoad: boolean;
	deferredExtensions: boolean;
	deferredInitialSettings?: DeferredStartupSettingsSnapshot;
	getInheritanceSnapshot(): DefaultResourceLoaderInheritanceSnapshot;
}

export interface ExtensionLoadDependencies {
	runtime: ExtensionRuntime;
	packageMcpServerSource: PackageMcpServerSource;
	inheritanceSnapshotProvider: () => DefaultResourceLoaderInheritanceSnapshot;
}

export function resourceInternals(loader: object): ResourceLoaderInternals {
	return loader as unknown as ResourceLoaderInternals;
}
