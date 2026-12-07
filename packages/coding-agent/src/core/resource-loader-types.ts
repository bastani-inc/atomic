import type { Theme } from "../modes/interactive/theme/theme.js";
import type { ResourceDiagnostic } from "./diagnostics.ts";
import type { EventBus } from "./event-bus.js";
import type { InlineExtension, LoadExtensionsResult } from "./extensions/types.ts";
import type { LegacyWorkflowFiles } from "./legacy-workflows.js";
import type { McpServerContribution } from "./mcp-servers.ts";
import type { PathMetadata, ResolvedResource } from "./package-manager.ts";
import type { SourceScope } from "./package-manager-types.ts";
import type { PromptTemplate } from "./prompt-templates.ts";
import type { PackageSource, SettingsManager } from "./settings-manager.ts";
import type { SkillCatalog } from "./skill-catalog.ts";
import type { Skill } from "./skills.ts";

export interface ResourceExtensionPaths {
	skillPaths?: Array<{ path: string; metadata: PathMetadata }>;
	promptPaths?: Array<{ path: string; metadata: PathMetadata }>;
	themePaths?: Array<{ path: string; metadata: PathMetadata }>;
}

export interface ResourceLoaderReloadOptions {
	/** The host just loaded or removed its project settings layer. Keep the existing user settings for this read. */
	useLoadedSettings?: true;
	/**
	 * Skip loading extension code during this reload, leaving the loader with an
	 * empty extension set. Skills, prompts, themes, context files, and prompt
	 * files still load. A later full reload() picks up extensions.
	 */
	deferExtensions?: boolean;
	/**
	 * Skip all resource discovery and loading during this reload. This is used by
	 * interactive first-paint startup only when no CLI/startup input can observe
	 * resources before a later full reload() completes.
	 */
	deferResources?: boolean;
	/** Publish trust-safe extensions now; complete trust after binding a live session and UI. */
	deferProjectTrust?: (complete: () => Promise<void>) => void;
	/**
	 * Narrows the extensions that load before the project's trust decision, which are the ones that can decide it.
	 * `"bundled"`: only Atomic's bundled extensions, for a startup that found no other extension configured and used the
	 * project at once; an extension configured since then loads after the decision and does not vote on it. `"voters"`:
	 * every source except Atomic's bundled extensions, which answer no `project_trust`, for a decision made before the
	 * session it serves is opened.
	 */
	preTrustExtensions?: "bundled" | "voters";
	resolveProjectTrust?: (options: { extensionsResult: LoadExtensionsResult }) => boolean | Promise<boolean>;
	resolveBorrowedProjectTrust?: (options: {
		source: string;
		resources: ResolvedResource[];
		extensionsResult: LoadExtensionsResult;
	}) => boolean | Promise<boolean>;
	onProjectTrustResolved?: () => void | Promise<void>;
}
export interface PreparedResourceLoaderCommit {
	commit(): void;
	rollback(): void;
}

export interface ResourceLoaderReloadTransaction {
	/** Fully loaded candidate. Live readers must not observe it before commit. */
	readonly loader: ResourceLoader;
	/** Rebind the candidate to the live settings identity immediately before commit. */
	activate(settingsManager: SettingsManager): void;
	/** Prepare fallible publication work without exposing candidate behavior. */
	prepareCommit?(): PreparedResourceLoaderCommit;
	/** Publish synchronously after all candidate work has succeeded. */
	commit(): void;
}

/** A subagent definition file that an installed package ships through its manifest's `agents` field. */
export interface PackageAgentFile {
	/** Absolute path of the agent's Markdown file. */
	readonly path: string;
	/** The package source as configured, e.g. `npm:@acme/review-kit`. */
	readonly source: string;
	/** Where the package is installed: globally (`user`), in the project, or for this run with `-e` (`temporary`). */
	readonly scope: SourceScope;
	/** The package's root directory. */
	readonly packageRoot: string;
	/** The `name` in the package's package.json, when it has one. */
	readonly packageName?: string;
}

export interface ResourceLoader {
	getExtensions(): LoadExtensionsResult;
	getInheritanceSnapshot?(): DefaultResourceLoaderInheritanceSnapshot;
	/** Paths to earlier workflow recipes, not executable resources. */
	getLegacyWorkflowFiles?(): LegacyWorkflowFiles | undefined;
	getMcpServerContributions?(): McpServerContribution[];
	/** Enabled subagent definitions shipped by installed packages, as of the last reload. */
	getPackageAgents?(): readonly PackageAgentFile[];
	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] };
	getSkillCatalog?(): SkillCatalog;
	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] };
	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] };
	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> };
	/** Context and system prompt files the last reload found but could not read. */
	getContextDiagnostics?(): ResourceDiagnostic[];
	getSystemPrompt(): string | undefined;
	getSystemPromptSource(): { path: string } | undefined;
	getAppendSystemPrompt(): string[];
	getAppendSystemPromptSources(): Array<{ path: string }>;
	extendResources(paths: ResourceExtensionPaths): Promise<void>;
	reload(options?: ResourceLoaderReloadOptions): Promise<void>;
	supportsTransactionalReload?(): boolean;
	prepareReload?(
		settingsManager: SettingsManager,
		options?: ResourceLoaderReloadOptions,
	): Promise<ResourceLoaderReloadTransaction>;
}

export interface DefaultResourceLoaderInheritanceSnapshot {
	readonly projectTrusted?: boolean;
	readonly additionalExtensionPaths?: readonly string[];
	readonly additionalSkillPaths?: readonly string[];
	readonly additionalPromptTemplatePaths?: readonly string[];
	readonly additionalThemePaths?: readonly string[];
	readonly builtinPackagePaths?: readonly PackageSource[];
	readonly extensionFactories?: readonly InlineExtension[];
	readonly noExtensions?: boolean;
	readonly noBuiltinExtensions?: boolean;
	readonly disabledBuiltinExtensions?: readonly string[];
	readonly noSkills?: boolean;
	readonly noPromptTemplates?: boolean;
	readonly noThemes?: boolean;
	readonly noContextFiles?: boolean;
	readonly reportUnreadableContextFiles?: boolean;
	readonly systemPrompt?: string;
	readonly appendSystemPrompt?: readonly string[];
	readonly trustedBorrowedProjectLocalSources?: readonly string[];
}

export interface DefaultResourceLoaderOptions {
	cwd: string;
	agentDir: string;
	settingsManager?: SettingsManager;
	eventBus?: EventBus;
	resourceLoaderInheritanceSnapshot?: DefaultResourceLoaderInheritanceSnapshot;
	additionalExtensionPaths?: string[];
	additionalSkillPaths?: string[];
	additionalPromptTemplatePaths?: string[];
	additionalThemePaths?: string[];
	builtinPackagePaths?: PackageSource[];
	extensionFactories?: InlineExtension[];
	/**
	 * Load no extension that the settings, their packages, the extensions folders or legacy configuration provide, and
	 * pass on none of those packages' MCP servers. Atomic's built-in extensions and `additionalExtensionPaths` still load.
	 * Mirrors `--no-extensions`.
	 */
	noExtensions?: boolean;
	/**
	 * Load none of Atomic's optional built-in extensions: the bundled subagents, MCP and web access packages and the
	 * inline `codemode`, `tool-search` and `llama.cpp` extensions. Intercom is mandatory and still loads. A built-in that
	 * `additionalExtensionPaths` names as `builtin:<name>` loads too: an inline one from `extensionFactories`, a bundled
	 * package only when `builtinPackagePaths` includes it (`builtin:<package>` adds no package by itself). Mirrors
	 * `--no-builtin-extensions`, for what this loader loads. A session that `createAgentSession` opens on this loader still
	 * gets the shipped packages its `builtins` option selects.
	 */
	noBuiltinExtensions?: boolean;
	disabledBuiltinExtensions?: string[];
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	noContextFiles?: boolean;
	/**
	 * Warn about each context or system prompt file a reload cannot read, as it reads them (the default). Off where
	 * `getContextDiagnostics` is shown instead, as the interactive resource listing shows it after each reload. A loader
	 * built from another's inheritance snapshot, such as a subagent's, follows that loader.
	 */
	reportUnreadableContextFiles?: boolean;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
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
}
