import type { Provider } from "@bastani/atomic-ai";
import { withDefaultBuiltinExtensions } from "../extensions/default-builtins.js";
import type { Theme } from "../modes/interactive/theme/theme.js";
import { getPathComparisonKey, resolvePath } from "../utils/paths.ts";
import { getAllBuiltinPackageLocations, getBuiltinPackageLocations } from "./builtin-packages.ts";
import type { ResourceDiagnostic, ResourceOverlap } from "./diagnostics.ts";
import { createEventBus, createStagedEventBus, type EventBus } from "./event-bus.js";
import {
	clearExtensionCache,
	createExtensionRuntime,
	getExtensionRuntimeEventBus,
	setExtensionRuntimeEventBus,
} from "./extensions/loader.ts";
import {
	factoryAcquisitions,
	factoryRollbackError,
	rollbackFactoryAcquisitions,
} from "./extensions/loader-rollback.ts";
import type {
	Extension,
	ExtensionRuntime,
	InlineExtension,
	LoadExtensionsResult,
	ProviderConfig,
} from "./extensions/types.ts";
import type { LegacyWorkflowFiles } from "./legacy-workflows.js";
import type { McpServerContribution } from "./mcp-servers.ts";
import { DefaultPackageManager, type PathMetadata } from "./package-manager.ts";
import { registerHostStoragePackagesAsync } from "./package-manager-storage-adapters.js";
import type { PromptTemplate } from "./prompt-templates.ts";
import {
	updatePromptsFromPathsAsync,
	updateSkillsFromPathsAsync,
	updateThemesFromPathsAsync,
} from "./resource-loader-assets.ts";
import { clonePackageSources, mergeInheritedStrings } from "./resource-loader-helpers.ts";
import type { DeferredStartupSettingsSnapshot } from "./resource-loader-internals.ts";
import { normalizeExtensionPaths, recordExtensionSourceInfo } from "./resource-loader-package-resources.ts";
import { mergeResourcePaths } from "./resource-loader-paths.ts";
import {
	filterDisabledBuiltinPaths,
	loadProjectTrustExtensions,
	reloadDefaultResourceLoader,
	reloadDefaultResourceLoaderWithPreloaded,
} from "./resource-loader-reload.ts";
import type {
	DefaultResourceLoaderInheritanceSnapshot,
	DefaultResourceLoaderOptions,
	PackageAgentFile,
	ResourceExtensionPaths,
	ResourceLoader,
	ResourceLoaderReloadOptions,
	ResourceLoaderReloadTransaction,
} from "./resource-loader-types.ts";
import type { AtomicBuiltin } from "./sdk-types.ts";
import { lifecycleScopeForOwner, sessionLifecycleCreation, sessionLifecycleScopes } from "./session-lifecycle-scope.ts";
import { trackSessionWork } from "./session-lifecycle-work.ts";
import { type PackageSource, SettingsManager } from "./settings-manager.ts";
import { emptySkillCatalog, type SkillCatalog } from "./skill-catalog.ts";
import type { Skill } from "./skills.ts";
import type { SourceInfo } from "./source-info.ts";

export const dedicatedSessionLoader = Symbol.for("atomic.subagents/dedicated-session-loader@1");
export const disposeDedicatedSessionLoader = Symbol.for("atomic.subagents/dispose-dedicated-session-loader@1");

type FactoryAcquisitions = Map<Extension, { cwd: string; runtime: ExtensionRuntime }>;

type DedicatedLoadState = "unloaded" | "loading" | "loaded" | "disposing" | "disposed" | "spent";

interface DedicatedLoad {
	state: DedicatedLoadState;
	readonly acquired: FactoryAcquisitions;
	loading?: Promise<void>;
	disposing?: Promise<void>;
}

const dedicatedLoads = new WeakMap<DefaultResourceLoader, DedicatedLoad>();

function isDedicatedInitialReloadOptions(options: ResourceLoaderReloadOptions | undefined): boolean {
	if (options === undefined) return true;
	return (
		options.deferProjectTrust === undefined &&
		options.deferResources === undefined &&
		options.deferExtensions === undefined &&
		options.resolveProjectTrust === undefined &&
		options.resolveBorrowedProjectTrust === undefined &&
		options.preTrustExtensions === undefined &&
		options.onProjectTrustResolved === undefined
	);
}

export function adoptDedicatedSessionLoader(
	loader: ResourceLoader | undefined,
): { readonly scope: object; readonly acquired: FactoryAcquisitions } | undefined {
	if (!canCloneDefaultResourceDiscovery(loader)) return undefined;
	const dedicated = dedicatedLoads.get(loader);
	const scope = sessionLifecycleScopes.get(loader);
	if (dedicated?.state !== "loaded" || scope === undefined) return undefined;
	dedicated.state = "spent";
	const acquired = new Map(dedicated.acquired);
	dedicated.acquired.clear();
	return { scope, acquired };
}

export async function releaseDedicatedSessionLoader(loader: ResourceLoader | undefined): Promise<void> {
	if (!(loader instanceof DefaultResourceLoader)) return;
	const dedicated = dedicatedLoads.get(loader);
	if (!dedicated || dedicated.state === "spent") return;
	if (dedicated.state === "disposed") {
		await dedicated.disposing;
		return;
	}
	if (dedicated.state === "unloaded") {
		dedicated.state = "disposed";
		return;
	}
	if (dedicated.state === "loading") {
		dedicated.state = "disposing";
		const wait = (async () => {
			await dedicated.loading;
			if (dedicated.acquired.size > 0) {
				await factoryAcquisitions.run({ pending: dedicated.acquired }, () => rollbackFactoryAcquisitions());
				dedicated.acquired.clear();
			}
			dedicated.state = "disposed";
		})();
		dedicated.disposing = wait;
		await wait;
		return;
	}
	if (dedicated.state === "disposing") {
		await dedicated.disposing;
		return;
	}
	dedicated.state = "disposed";
	const cleanup = factoryAcquisitions
		.run({ pending: dedicated.acquired }, () => rollbackFactoryAcquisitions())
		.then(() => {
			dedicated.acquired.clear();
		});
	dedicated.disposing = cleanup;
	await cleanup;
}

export function defaultLoaderCoversBuiltins(
	loader: ResourceLoader | undefined,
	builtins: Partial<Record<AtomicBuiltin, boolean>> | undefined,
): boolean {
	return (
		canCloneDefaultResourceDiscovery(loader) &&
		sessionLifecycleScopes.get(loader) === sessionLifecycleCreation.getStore()?.scope &&
		loader.coversLoadedBuiltins(builtins)
	);
}

export class DefaultResourceLoader implements ResourceLoader {
	private cwd: string;
	private agentDir: string;
	private settingsManager: SettingsManager;
	private eventBus: EventBus;
	private packageManager: DefaultPackageManager;
	private additionalExtensionPaths: string[];
	private additionalSkillPaths: string[];
	private additionalPromptTemplatePaths: string[];
	private additionalThemePaths: string[];
	private builtinPackagePaths: PackageSource[];
	private extensionFactories: InlineExtension[];
	private noExtensions: boolean;
	private noBuiltinExtensions: boolean;
	private disabledBuiltinExtensions: Set<string>;
	private noSkills: boolean;
	private noPromptTemplates: boolean;
	private noThemes: boolean;
	private noContextFiles: boolean;
	private reportUnreadableContextFiles: boolean;
	private systemPromptSource?: string;
	private appendSystemPromptSource?: string[];
	private extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
	private skillsOverride?: (base: { skills: Skill[]; diagnostics: ResourceDiagnostic[] }) => {
		skills: Skill[];
		diagnostics: ResourceDiagnostic[];
	};
	private promptsOverride?: (base: { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] }) => {
		prompts: PromptTemplate[];
		diagnostics: ResourceDiagnostic[];
	};
	private themesOverride?: (base: { themes: Theme[]; diagnostics: ResourceDiagnostic[] }) => {
		themes: Theme[];
		diagnostics: ResourceDiagnostic[];
	};
	private agentsFilesOverride?: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
		agentsFiles: Array<{ path: string; content: string }>;
	};
	private systemPromptOverride?: (base: string | undefined) => string | undefined;
	private appendSystemPromptOverride?: (base: string[]) => string[];
	private extensionsResult: LoadExtensionsResult;
	private skills: Skill[];
	private skillDiagnostics: ResourceDiagnostic[];
	private skillCatalog: SkillCatalog;
	private prompts: PromptTemplate[];
	private promptDiagnostics: ResourceDiagnostic[];
	private themes: Theme[];
	private themeDiagnostics: ResourceDiagnostic[];
	private agentsFiles: Array<{ path: string; content: string }>;
	private contextDiagnostics: ResourceDiagnostic[];
	private systemPrompt?: string;
	private systemPromptSourcePath?: string;
	private appendSystemPrompt: string[];
	private appendSystemPromptSourcePaths: string[];
	private legacyWorkflowFiles?: LegacyWorkflowFiles;
	private packageAgents: readonly PackageAgentFile[];
	private mcpServerContributions: McpServerContribution[];
	private trustedBorrowedProjectLocalSources?: Set<string>;
	private lastSkillPaths: string[];
	private extensionSkillSourceInfos: Map<string, SourceInfo>;
	private resourceMetadataByPath: Map<string, PathMetadata>;
	private extensionPromptSourceInfos: Map<string, SourceInfo>;
	private extensionThemeSourceInfos: Map<string, SourceInfo>;
	private lastPromptPaths: string[];
	private lastThemePaths: string[];
	private loaded: boolean;
	private deferredInitialLoad: boolean;
	private deferredExtensions: boolean;
	private deferredInitialSettings?: DeferredStartupSettingsSnapshot;
	private loadOptions?: ResourceLoaderReloadOptions;

	constructor(options: DefaultResourceLoaderOptions) {
		const inheritanceSnapshot = options.resourceLoaderInheritanceSnapshot;
		const inheritedSettingsOptions =
			inheritanceSnapshot?.projectTrusted === undefined
				? undefined
				: { projectTrusted: inheritanceSnapshot.projectTrusted };
		this.cwd = resolvePath(options.cwd);
		this.agentDir = resolvePath(options.agentDir);
		this.settingsManager =
			options.settingsManager ?? SettingsManager.create(this.cwd, this.agentDir, inheritedSettingsOptions);
		this.eventBus = options.eventBus ?? createEventBus();
		this.additionalExtensionPaths = mergeInheritedStrings(
			inheritanceSnapshot?.additionalExtensionPaths,
			options.additionalExtensionPaths,
		);
		void registerHostStoragePackagesAsync(this.additionalExtensionPaths, this.cwd);
		this.additionalSkillPaths = mergeInheritedStrings(
			inheritanceSnapshot?.additionalSkillPaths,
			options.additionalSkillPaths,
		);
		this.additionalPromptTemplatePaths = mergeInheritedStrings(
			inheritanceSnapshot?.additionalPromptTemplatePaths,
			options.additionalPromptTemplatePaths,
		);
		this.additionalThemePaths = mergeInheritedStrings(
			inheritanceSnapshot?.additionalThemePaths,
			options.additionalThemePaths,
		);
		this.builtinPackagePaths =
			options.builtinPackagePaths !== undefined
				? clonePackageSources(options.builtinPackagePaths)
				: clonePackageSources(inheritanceSnapshot?.builtinPackagePaths);
		this.extensionFactories = withDefaultBuiltinExtensions([
			...(inheritanceSnapshot?.extensionFactories ?? []),
			...(options.extensionFactories ?? []),
		]);
		this.packageManager = new DefaultPackageManager({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager: this.settingsManager,
			builtinExtensions: this.extensionFactories.flatMap((input) =>
				typeof input !== "function" && input.builtin ? [input.name] : [],
			),
		});
		this.noExtensions = options.noExtensions ?? inheritanceSnapshot?.noExtensions ?? false;
		this.noBuiltinExtensions = options.noBuiltinExtensions ?? inheritanceSnapshot?.noBuiltinExtensions ?? false;
		this.disabledBuiltinExtensions = new Set(
			options.disabledBuiltinExtensions ?? inheritanceSnapshot?.disabledBuiltinExtensions,
		);
		this.noSkills = options.noSkills ?? inheritanceSnapshot?.noSkills ?? false;
		this.noPromptTemplates = options.noPromptTemplates ?? inheritanceSnapshot?.noPromptTemplates ?? false;
		this.noThemes = options.noThemes ?? inheritanceSnapshot?.noThemes ?? false;
		this.noContextFiles = options.noContextFiles ?? inheritanceSnapshot?.noContextFiles ?? false;
		this.reportUnreadableContextFiles =
			options.reportUnreadableContextFiles ?? inheritanceSnapshot?.reportUnreadableContextFiles ?? true;
		this.systemPromptSource = options.systemPrompt ?? inheritanceSnapshot?.systemPrompt;
		this.appendSystemPromptSource =
			options.appendSystemPrompt !== undefined
				? [...options.appendSystemPrompt]
				: inheritanceSnapshot?.appendSystemPrompt === undefined
					? undefined
					: [...inheritanceSnapshot.appendSystemPrompt];
		this.extensionsOverride = options.extensionsOverride;
		this.skillsOverride = options.skillsOverride;
		this.promptsOverride = options.promptsOverride;
		this.themesOverride = options.themesOverride;
		this.agentsFilesOverride = options.agentsFilesOverride;
		this.systemPromptOverride = options.systemPromptOverride;
		this.appendSystemPromptOverride = options.appendSystemPromptOverride;
		this.extensionsResult = { extensions: [], errors: [], runtime: createExtensionRuntime() };
		this.skills = [];
		this.skillDiagnostics = [];
		this.skillCatalog = emptySkillCatalog();
		this.prompts = [];
		this.promptDiagnostics = [];
		this.themes = [];
		this.themeDiagnostics = [];
		this.agentsFiles = [];
		this.contextDiagnostics = [];
		this.appendSystemPrompt = [];
		this.appendSystemPromptSourcePaths = [];
		this.packageAgents = [];
		this.mcpServerContributions = [];
		this.trustedBorrowedProjectLocalSources =
			inheritanceSnapshot?.trustedBorrowedProjectLocalSources === undefined
				? undefined
				: new Set(inheritanceSnapshot.trustedBorrowedProjectLocalSources);
		this.lastSkillPaths = [];
		this.resourceMetadataByPath = new Map();
		this.extensionSkillSourceInfos = new Map();
		this.extensionPromptSourceInfos = new Map();
		this.extensionThemeSourceInfos = new Map();
		this.lastPromptPaths = [];
		this.lastThemePaths = [];
		this.loaded = false;
		this.deferredInitialLoad = false;
		this.deferredExtensions = false;
		this.touchInternalFieldsForSplit();
		if (Object.getOwnPropertyDescriptor(options, dedicatedSessionLoader)?.value === true) {
			sessionLifecycleScopes.set(this, {});
			dedicatedLoads.set(this, { state: "unloaded", acquired: new Map() });
			Object.defineProperty(this, disposeDedicatedSessionLoader, {
				value: () => releaseDedicatedSessionLoader(this),
				enumerable: false,
				configurable: true,
			});
		}
	}

	getExtensions(): LoadExtensionsResult {
		return this.extensionsResult;
	}

	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
		return { skills: this.skills, diagnostics: this.skillDiagnostics };
	}

	getSkillCatalog(): SkillCatalog {
		return this.skillCatalog;
	}

	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		return { prompts: this.prompts, diagnostics: this.promptDiagnostics };
	}

	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		return { themes: this.themes, diagnostics: this.themeDiagnostics };
	}

	getOverlaps(): ResourceOverlap[] {
		return [...(this.extensionsResult.overlaps ?? [])];
	}

	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> } {
		return { agentsFiles: this.agentsFiles };
	}

	getContextDiagnostics(): ResourceDiagnostic[] {
		return this.contextDiagnostics;
	}

	getSystemPrompt(): string | undefined {
		return this.systemPrompt;
	}

	getAppendSystemPrompt(): string[] {
		return this.appendSystemPrompt;
	}

	getSystemPromptSource(): { path: string } | undefined {
		return this.systemPromptSourcePath ? { path: this.systemPromptSourcePath } : undefined;
	}

	getAppendSystemPromptSources(): Array<{ path: string }> {
		return this.appendSystemPromptSourcePaths.map((path) => ({ path }));
	}

	getLegacyWorkflowFiles(): LegacyWorkflowFiles | undefined {
		return this.legacyWorkflowFiles;
	}

	/** Enabled subagent definitions from package manifests' `agents` field, discovered by the last reload. */
	getPackageAgents(): readonly PackageAgentFile[] {
		return this.packageAgents;
	}

	/** Enabled package-manifest MCP servers discovered by the last reload. */
	getMcpServerContributions(): McpServerContribution[] {
		return [...this.mcpServerContributions];
	}

	getInheritanceSnapshot(): DefaultResourceLoaderInheritanceSnapshot {
		return {
			projectTrusted: this.settingsManager.isProjectTrusted(),
			additionalExtensionPaths: [...this.additionalExtensionPaths],
			additionalSkillPaths: [...this.additionalSkillPaths],
			additionalPromptTemplatePaths: [...this.additionalPromptTemplatePaths],
			additionalThemePaths: [...this.additionalThemePaths],
			builtinPackagePaths: clonePackageSources(this.builtinPackagePaths),
			extensionFactories: [...this.extensionFactories],
			noExtensions: this.noExtensions,
			noBuiltinExtensions: this.noBuiltinExtensions,
			disabledBuiltinExtensions: [...this.disabledBuiltinExtensions],
			noSkills: this.noSkills,
			noPromptTemplates: this.noPromptTemplates,
			noThemes: this.noThemes,
			noContextFiles: this.noContextFiles,
			reportUnreadableContextFiles: this.reportUnreadableContextFiles,
			...(this.systemPromptSource === undefined ? {} : { systemPrompt: this.systemPromptSource }),
			...(this.appendSystemPromptSource === undefined
				? {}
				: { appendSystemPrompt: [...this.appendSystemPromptSource] }),
			...(this.trustedBorrowedProjectLocalSources === undefined
				? {}
				: { trustedBorrowedProjectLocalSources: [...this.trustedBorrowedProjectLocalSources] }),
		};
	}

	async extendResources(paths: ResourceExtensionPaths): Promise<void> {
		const skillPaths = normalizeExtensionPaths(this, paths.skillPaths ?? []);
		const promptPaths = normalizeExtensionPaths(this, paths.promptPaths ?? []);
		const themePaths = normalizeExtensionPaths(this, paths.themePaths ?? []);
		recordExtensionSourceInfo(this, skillPaths, "skill");
		recordExtensionSourceInfo(this, promptPaths, "prompt");
		recordExtensionSourceInfo(this, themePaths, "theme");

		if (skillPaths.length > 0) {
			this.lastSkillPaths = await filterDisabledBuiltinPaths(
				await mergeResourcePaths(
					this.cwd,
					this.lastSkillPaths,
					skillPaths.map((entry) => entry.path),
				),
				this.disabledBuiltinExtensions,
			);
			await updateSkillsFromPathsAsync(this, this.lastSkillPaths, this.resourceMetadataByPath);
		}
		if (promptPaths.length > 0) {
			this.lastPromptPaths = await filterDisabledBuiltinPaths(
				await mergeResourcePaths(
					this.cwd,
					this.lastPromptPaths,
					promptPaths.map((entry) => entry.path),
				),
				this.disabledBuiltinExtensions,
			);
			await updatePromptsFromPathsAsync(this, this.lastPromptPaths, this.resourceMetadataByPath);
		}
		if (themePaths.length > 0) {
			this.lastThemePaths = await filterDisabledBuiltinPaths(
				await mergeResourcePaths(
					this.cwd,
					this.lastThemePaths,
					themePaths.map((entry) => entry.path),
				),
				this.disabledBuiltinExtensions,
			);
			await updateThemesFromPathsAsync(this, this.lastThemePaths, this.resourceMetadataByPath);
		}
	}

	async loadProjectTrustExtensions(): Promise<LoadExtensionsResult> {
		return sessionLifecycleCreation.run({ scope: lifecycleScopeForOwner(this), claimed: true }, () =>
			loadProjectTrustExtensions(this),
		);
	}

	async reload(options?: ResourceLoaderReloadOptions): Promise<void> {
		const load = () =>
			sessionLifecycleCreation.run({ scope: lifecycleScopeForOwner(this), claimed: true }, async () => {
				await reloadDefaultResourceLoader(this, options);
				this.loadOptions = options ? { ...options } : undefined;
				if (this.loadOptions?.useLoadedSettings) delete this.loadOptions.useLoadedSettings;
				lifecycleScopeForOwner(this.getExtensions().runtime);
			});
		const dedicated = dedicatedLoads.get(this);
		if (dedicated === undefined) return load();
		const firstLoad = dedicated.state === "unloaded" && isDedicatedInitialReloadOptions(options);
		if (!firstLoad) {
			if (dedicated.state === "loaded") {
				await releaseDedicatedSessionLoader(this);
			}
			dedicated.state = "spent";
			return load();
		}
		dedicated.state = "loading";
		const run = (async () => {
			try {
				await factoryAcquisitions.run({ pending: dedicated.acquired }, load);
			} catch (error) {
				dedicated.state = dedicated.state === "disposing" ? "disposed" : "spent";
				const rollbackFailures = await factoryAcquisitions.run({ pending: dedicated.acquired }, () =>
					rollbackFactoryAcquisitions(),
				);
				dedicated.acquired.clear();
				throw factoryRollbackError(error, rollbackFailures);
			}
			if (dedicated.state === "loading") {
				dedicated.state = "loaded";
			} else {
				try {
					await factoryAcquisitions.run({ pending: dedicated.acquired }, () => rollbackFactoryAcquisitions());
				} finally {
					dedicated.acquired.clear();
					dedicated.state = "disposed";
				}
			}
		})();
		dedicated.loading = run.catch(() => undefined);
		return run;
	}
	private createCandidate(settingsManager: SettingsManager, eventBus: EventBus): DefaultResourceLoader {
		return new DefaultResourceLoader({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager,
			eventBus,
			additionalExtensionPaths: [...this.additionalExtensionPaths],
			additionalSkillPaths: [...this.additionalSkillPaths],
			additionalPromptTemplatePaths: [...this.additionalPromptTemplatePaths],
			additionalThemePaths: [...this.additionalThemePaths],
			builtinPackagePaths: clonePackageSources(this.builtinPackagePaths),
			extensionFactories: [...this.extensionFactories],
			noExtensions: this.noExtensions,
			noBuiltinExtensions: this.noBuiltinExtensions,
			disabledBuiltinExtensions: [...this.disabledBuiltinExtensions],
			noSkills: this.noSkills,
			noPromptTemplates: this.noPromptTemplates,
			noThemes: this.noThemes,
			noContextFiles: this.noContextFiles,
			reportUnreadableContextFiles: this.reportUnreadableContextFiles,
			systemPrompt: this.systemPromptSource,
			appendSystemPrompt: this.appendSystemPromptSource,
			extensionsOverride: this.extensionsOverride,
			skillsOverride: this.skillsOverride,
			promptsOverride: this.promptsOverride,
			themesOverride: this.themesOverride,
			agentsFilesOverride: this.agentsFilesOverride,
			systemPromptOverride: this.systemPromptOverride,
			appendSystemPromptOverride: this.appendSystemPromptOverride,
			resourceLoaderInheritanceSnapshot: {
				trustedBorrowedProjectLocalSources:
					this.trustedBorrowedProjectLocalSources === undefined
						? undefined
						: [...this.trustedBorrowedProjectLocalSources],
			},
		});
	}

	/** @internal A borrowed discovery loader is not a session extension generation. */
	async createSessionLoader(scope: object): Promise<DefaultResourceLoader> {
		if (sessionLifecycleScopes.get(this) === scope) return this;
		const candidate = this.createCandidate(this.settingsManager, this.eventBus);
		sessionLifecycleScopes.set(candidate, scope);
		await candidate.reload(this.loadOptions);
		// Retain caller-added assets as well as its discovery configuration.
		const pathsWithMetadata = (paths: readonly string[]) =>
			paths.flatMap((path) => {
				const metadata = this.resourceMetadataByPath.get(path);
				return metadata ? [{ path, metadata }] : [];
			});
		await candidate.extendResources({
			skillPaths: pathsWithMetadata(this.lastSkillPaths),
			promptPaths: pathsWithMetadata(this.lastPromptPaths),
			themePaths: pathsWithMetadata(this.lastThemePaths),
		});
		return candidate;
	}

	/** @internal Whether this loader's builtin policy already satisfies `builtins`. */
	coversBuiltinSelection(builtins: Partial<Record<AtomicBuiltin, boolean>> | undefined): boolean {
		if (!builtins) return true;
		for (const [name, value] of Object.entries(builtins)) {
			if (value === false && !this.disabledBuiltinExtensions.has(name)) return false;
			if (value === true && (this.noBuiltinExtensions || this.disabledBuiltinExtensions.has(name))) return false;
		}
		return true;
	}

	/** @internal Whether this loaded default loader already contains the exact builtin packages for `builtins`. */
	coversLoadedBuiltins(builtins: Partial<Record<AtomicBuiltin, boolean>> | undefined): boolean {
		if (!this.loaded || this.deferredInitialLoad || this.deferredExtensions) return false;
		if (this.loadOptions?.deferProjectTrust !== undefined) return false;
		if (this.noExtensions || this.noBuiltinExtensions || this.noSkills || this.noPromptTemplates || this.noThemes) {
			return false;
		}
		if (
			this.extensionsOverride !== undefined ||
			this.skillsOverride !== undefined ||
			this.promptsOverride !== undefined ||
			this.themesOverride !== undefined
		) {
			return false;
		}
		if (!this.coversBuiltinSelection(builtins)) return false;
		const configuredDirs = new Set<string>();
		for (const source of this.builtinPackagePaths) {
			if (typeof source !== "string") return false;
			configuredDirs.add(getPathComparisonKey(resolvePath(source, this.cwd)));
		}
		const enabledLocations = getBuiltinPackageLocations(true, builtins);
		for (const location of enabledLocations) {
			if (this.disabledBuiltinExtensions.has(location.distDirName)) return false;
			if (!configuredDirs.has(getPathComparisonKey(resolvePath(location.packageDir, this.cwd)))) return false;
		}
		for (const location of getAllBuiltinPackageLocations()) {
			if (builtins?.[location.distDirName] === false) {
				if (!this.disabledBuiltinExtensions.has(location.distDirName)) return false;
				if (configuredDirs.has(getPathComparisonKey(resolvePath(location.packageDir, this.cwd)))) return false;
			}
		}
		return true;
	}

	/** @internal Whether this loader is eligible for in-place deferred startup completion. */
	canCompleteDeferredStartup(): boolean {
		return (
			this.deferredInitialLoad && this.deferredInitialSettings !== undefined && this.extensionsOverride === undefined
		);
	}

	/** @internal Settings and trust snapshot captured at the initial deferred load. */
	getDeferredInitialSettingsSnapshot(): DeferredStartupSettingsSnapshot | undefined {
		return this.deferredInitialSettings;
	}

	/**
	 * @internal Prepare an in-place deferred startup completion reusing `preloadedExtensions` without clearing the
	 * extension module cache. Call `rollback()` if the completion aborts before committing.
	 */
	async prepareDeferredStartupCompletion(
		settingsManager: SettingsManager,
		preloadedExtensions: LoadExtensionsResult,
	): Promise<
		ResourceLoaderReloadTransaction & { rollback(): void; readonly unregisteredProviders: ReadonlySet<string> }
	> {
		const runtime = preloadedExtensions.runtime;
		const previousEventBus = getExtensionRuntimeEventBus(runtime);
		const previousPendingProviderCount = runtime.pendingProviderRegistrations.length;
		const previousRegisterProvider = runtime.registerProvider;
		const previousUnregisterProvider = runtime.unregisterProvider;
		const previousFlagValues = new Map(runtime.flagValues);
		const previousExplicitFlagNames = runtime.explicitFlagNames ? new Set(runtime.explicitFlagNames) : undefined;
		const previousFlagOwners = runtime.flagOwners ? new Map(runtime.flagOwners) : undefined;
		const previousFlagOwnerOrigins = runtime.flagOwnerOrigins ? new Map(runtime.flagOwnerOrigins) : undefined;
		const previousCanRegisterResource = runtime.canRegisterResource;
		const previousSourceInfos = preloadedExtensions.extensions.map((extension) => ({
			extension,
			sourceInfo: extension.sourceInfo,
			commands: [...extension.commands.entries()].map(([name, cmd]) => [name, cmd.sourceInfo] as const),
			tools: [...extension.tools.entries()].map(([name, tool]) => [name, tool.sourceInfo] as const),
		}));

		const restoreRuntimeCallbacks = () => {
			setExtensionRuntimeEventBus(runtime, previousEventBus);
			runtime.registerProvider = previousRegisterProvider;
			runtime.unregisterProvider = previousUnregisterProvider;
		};
		const restorePreloaded = () => {
			restoreRuntimeCallbacks();
			runtime.pendingProviderRegistrations.length = previousPendingProviderCount;
			runtime.flagValues.clear();
			for (const [key, value] of previousFlagValues) runtime.flagValues.set(key, value);
			if (previousExplicitFlagNames) runtime.explicitFlagNames = new Set(previousExplicitFlagNames);
			else delete runtime.explicitFlagNames;
			if (previousFlagOwners) runtime.flagOwners = new Map(previousFlagOwners);
			else delete runtime.flagOwners;
			if (previousFlagOwnerOrigins) runtime.flagOwnerOrigins = new Map(previousFlagOwnerOrigins);
			else delete runtime.flagOwnerOrigins;
			runtime.canRegisterResource = previousCanRegisterResource;
			for (const snapshot of previousSourceInfos) {
				snapshot.extension.sourceInfo = snapshot.sourceInfo;
				for (const [name, sourceInfo] of snapshot.commands) {
					const command = snapshot.extension.commands.get(name);
					if (command) command.sourceInfo = sourceInfo;
				}
				for (const [name, sourceInfo] of snapshot.tools) {
					const tool = snapshot.extension.tools.get(name);
					if (tool) tool.sourceInfo = sourceInfo;
				}
			}
		};

		// Stage provider registrations made during newcomer factory execution so a pre-commit abort never mutates the
		// live ModelRuntime; commit publishes them transactionally.
		const unregisteredProviders = new Set<string>();
		runtime.registerProvider = ((
			nameOrProvider: Provider | string,
			configOrPath?: ProviderConfig | string,
			extensionPath?: string,
		) => {
			if (typeof nameOrProvider === "string") {
				unregisteredProviders.delete(nameOrProvider);
				runtime.pendingProviderRegistrations.push({
					name: nameOrProvider,
					config: configOrPath as ProviderConfig,
					extensionPath: extensionPath ?? "",
				});
			} else {
				unregisteredProviders.delete(nameOrProvider.id);
				runtime.pendingProviderRegistrations.push({
					provider: nameOrProvider,
					extensionPath: typeof configOrPath === "string" ? configOrPath : (extensionPath ?? ""),
				});
			}
		}) as typeof runtime.registerProvider;
		runtime.unregisterProvider = (name) => {
			unregisteredProviders.add(name);
			runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter(
				(entry) => ("provider" in entry ? entry.provider.id : entry.name) !== name,
			);
		};

		const eventBusTransaction = createStagedEventBus(previousEventBus);
		const candidate = this.createCandidate(settingsManager, eventBusTransaction.bus);
		sessionLifecycleScopes.set(candidate, lifecycleScopeForOwner(this));
		try {
			await trackSessionWork(runtime, () =>
				sessionLifecycleCreation.run({ scope: lifecycleScopeForOwner(this), claimed: true }, async () => {
					await reloadDefaultResourceLoaderWithPreloaded(candidate, preloadedExtensions, {
						useLoadedSettings: true,
					});
					candidate.loadOptions = undefined;
					lifecycleScopeForOwner(candidate.getExtensions().runtime);
				}),
			);
		} catch (error) {
			restorePreloaded();
			throw error;
		}
		// Keep the shared live runtime pointing at the live bus and live provider callbacks; staged subscriptions and
		// provider registrations commit atomically below.
		restoreRuntimeCallbacks();

		let activeEventBusCommit: ReturnType<typeof eventBusTransaction.prepareCommit> | undefined;
		let committed = false;
		const rollback = () => {
			if (committed) return;
			activeEventBusCommit?.rollback();
			activeEventBusCommit = undefined;
			restorePreloaded();
		};
		const prepareCommit = () => {
			const eventBusCommit = eventBusTransaction.prepareCommit();
			activeEventBusCommit = eventBusCommit;
			let settled = false;
			return {
				commit: () => {
					if (settled) return;
					settled = true;
					committed = true;
					activeEventBusCommit = undefined;
					eventBusCommit.commit();
					this.loadOptions = undefined;
					this.publishCandidate(candidate);
				},
				rollback: () => {
					if (settled) return;
					settled = true;
					activeEventBusCommit = undefined;
					eventBusCommit.rollback();
					restorePreloaded();
				},
			};
		};
		return {
			loader: candidate,
			activate: (liveSettingsManager) => candidate.replaceSettingsManager(liveSettingsManager),
			prepareCommit,
			commit: () => prepareCommit().commit(),
			rollback,
			unregisteredProviders,
		};
	}

	async prepareReload(
		settingsManager: SettingsManager,
		options?: ResourceLoaderReloadOptions,
	): Promise<ResourceLoaderReloadTransaction> {
		const eventBusTransaction = createStagedEventBus(this.eventBus);
		const candidate = this.createCandidate(settingsManager, eventBusTransaction.bus);
		sessionLifecycleScopes.set(candidate, lifecycleScopeForOwner(this));
		// The candidate is a new, never-loaded loader, so its own reload keeps the extension modules cached at
		// startup. A reload must evaluate the extension files as they are on disk now (#4986).
		clearExtensionCache();
		await candidate.reload(options);
		const prepareCommit = () => {
			const eventBusCommit = eventBusTransaction.prepareCommit();
			let settled = false;
			return {
				commit: () => {
					if (settled) return;
					settled = true;
					eventBusCommit.commit();
					this.publishCandidate(candidate);
				},
				rollback: () => {
					if (settled) return;
					settled = true;
					eventBusCommit.rollback();
				},
			};
		};
		// The candidate owns its generation; the borrowed loader remains untouched.
		return {
			loader: candidate,
			activate: (liveSettingsManager) => candidate.replaceSettingsManager(liveSettingsManager),
			prepareCommit,
			commit: () => prepareCommit().commit(),
		};
	}

	private replaceSettingsManager(settingsManager: SettingsManager): void {
		this.settingsManager = settingsManager;
		this.packageManager = new DefaultPackageManager({
			cwd: this.cwd,
			agentDir: this.agentDir,
			settingsManager,
			builtinExtensions: this.extensionFactories.flatMap((input) =>
				typeof input !== "function" && input.builtin ? [input.name] : [],
			),
		});
	}

	private publishCandidate(candidate: DefaultResourceLoader): void {
		this.extensionsResult = candidate.extensionsResult;
		this.skills = candidate.skills;
		this.skillDiagnostics = candidate.skillDiagnostics;
		this.skillCatalog = candidate.skillCatalog;
		this.prompts = candidate.prompts;
		this.promptDiagnostics = candidate.promptDiagnostics;
		this.themes = candidate.themes;
		this.themeDiagnostics = candidate.themeDiagnostics;
		this.agentsFiles = candidate.agentsFiles;
		this.contextDiagnostics = candidate.contextDiagnostics;
		this.systemPrompt = candidate.systemPrompt;
		this.systemPromptSourcePath = candidate.systemPromptSourcePath;
		this.appendSystemPrompt = candidate.appendSystemPrompt;
		this.appendSystemPromptSourcePaths = candidate.appendSystemPromptSourcePaths;
		this.legacyWorkflowFiles = candidate.legacyWorkflowFiles;
		this.packageAgents = candidate.packageAgents;
		this.mcpServerContributions = candidate.mcpServerContributions;
		this.trustedBorrowedProjectLocalSources = candidate.trustedBorrowedProjectLocalSources;
		this.lastSkillPaths = candidate.lastSkillPaths;
		this.extensionSkillSourceInfos = candidate.extensionSkillSourceInfos;
		this.resourceMetadataByPath = candidate.resourceMetadataByPath;
		this.extensionPromptSourceInfos = candidate.extensionPromptSourceInfos;
		this.extensionThemeSourceInfos = candidate.extensionThemeSourceInfos;
		this.lastPromptPaths = candidate.lastPromptPaths;
		this.lastThemePaths = candidate.lastThemePaths;
		this.loaded = candidate.loaded;
		this.deferredInitialLoad = candidate.deferredInitialLoad;
		this.deferredExtensions = candidate.deferredExtensions;
		this.deferredInitialSettings = candidate.deferredInitialSettings;
	}

	private touchInternalFieldsForSplit(): void {
		void this.eventBus;
		void this.packageManager;
		void this.noContextFiles;
		void this.reportUnreadableContextFiles;
		void this.extensionsOverride;
		void this.skillsOverride;
		void this.promptsOverride;
		void this.themesOverride;
		void this.agentsFilesOverride;
		void this.systemPromptOverride;
		void this.appendSystemPromptOverride;
		void this.extensionSkillSourceInfos;
		void this.extensionPromptSourceInfos;
		void this.extensionThemeSourceInfos;
		void this.loaded;
		void this.deferredInitialLoad;
		void this.deferredExtensions;
		void this.deferredInitialSettings;
	}
}

/** @internal Only unmodified concrete discovery can be recreated without losing caller policy. */
export function canCloneDefaultResourceDiscovery(loader: ResourceLoader | undefined): loader is DefaultResourceLoader {
	return (
		loader instanceof DefaultResourceLoader &&
		loader.constructor === DefaultResourceLoader &&
		Object.getOwnPropertyNames(DefaultResourceLoader.prototype).every((name) => !Object.hasOwn(loader, name))
	);
}
