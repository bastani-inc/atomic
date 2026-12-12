import type { GitSource } from "../utils/git.ts";
import type { McpServerConfig } from "./mcp-servers.ts";
import type { PackageSource, SettingsManager } from "./settings-manager.ts";

export type ResourceConfigurationOrigin = "atomic" | "inherited-pi" | "bundled";

export interface PathMetadata {
	source: string;
	scope: SourceScope;
	origin: "package" | "top-level";
	baseDir?: string;
	packageRoot?: string;
	configurationOrigin?: ResourceConfigurationOrigin;
	/** True for project-local resources borrowed from an explicit temporary extension source. */
	borrowedProjectLocal?: true;
}

export interface ResolvedResource {
	path: string;
	enabled: boolean;
	metadata: PathMetadata;
}

export interface ResolvedMcpServer {
	name: string;
	config: McpServerConfig;
	enabled: boolean;
	/** Manifest file that declared the server: the referenced JSON file, or package.json for inline servers. */
	path: string;
	metadata: PathMetadata;
}

export interface ResolvedPaths {
	extensions: ResolvedResource[];
	skills: ResolvedResource[];
	prompts: ResolvedResource[];
	themes: ResolvedResource[];
	mcpServers: ResolvedMcpServer[];
	/** Configured packages that were skipped because installing them failed. */
	installFailures?: PackageInstallFailure[];
}

/** The host also discovers read-only recipe candidates. Never load these as extensions or other resources. */
export interface PackageDiscovery extends ResolvedPaths {
	legacyWorkflowFiles: ResolvedResource[];
	/** Subagent definitions from package manifests' `agents` field, read by the subagent extension. */
	agents: ResolvedResource[];
}

/** A configured package that could not be installed while resolving resources. */
export interface PackageInstallFailure {
	source: string;
	scope: SourceScope;
	message: string;
}

export type MissingSourceAction = "install" | "skip" | "error";

export interface ProgressEvent {
	/**
	 * `start` is followed by exactly one `complete` or `error` for the same source.
	 * `progress` carries an intermediate message or warning.
	 * `result` reports an outcome outside that pairing, e.g. one changed package
	 * after update(): `npm:foo 1.2.0 -> 1.3.0`.
	 */
	type: "start" | "progress" | "complete" | "error" | "result";
	action: "install" | "remove" | "update" | "clone" | "pull";
	source: string;
	message?: string;
}

export type ProgressCallback = (event: ProgressEvent) => void;

export interface PackageUpdate {
	source: string;
	displayName: string;
	type: "npm" | "git";
	scope: Exclude<SourceScope, "temporary">;
}

export interface ConfiguredPackage {
	source: string;
	scope: "user" | "project";
	filtered: boolean;
	installedPath?: string;
}

export interface PackageManager {
	resolve(onMissing?: (source: string) => Promise<MissingSourceAction>): Promise<ResolvedPaths>;
	install(source: string, options?: { local?: boolean }): Promise<void>;
	installAndPersist(source: string, options?: { local?: boolean }): Promise<void>;
	remove(source: string, options?: { local?: boolean }): Promise<void>;
	removeAndPersist(source: string, options?: { local?: boolean }): Promise<boolean>;
	update(source?: string, options?: PackageUpdateOptions): Promise<void>;
	listConfiguredPackages(): ConfiguredPackage[];
	resolveExtensionSources(sources: PackageSource[], options?: ResolveExtensionSourcesOptions): Promise<ResolvedPaths>;
	addSourceToSettings(source: string, options?: { local?: boolean }): boolean;
	removeSourceFromSettings(source: string, options?: { local?: boolean }): boolean;
	setProgressCallback(callback: ProgressCallback | undefined): void;
	getInstalledPath(source: string, scope: "user" | "project"): string | undefined;
}

/** The Atomic release that `atomic update --all` installs with `--version` or `--prerelease`. */
export interface AtomicReleaseSelection {
	version?: string;
	prerelease?: boolean;
}

export interface PackageUpdateOptions {
	/** Moves Atomic's own npm packages that follow `latest` to the same release channel as Atomic. */
	atomicRelease?: AtomicReleaseSelection;
}

export interface PackageManagerOptions {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
	builtinExtensions?: string[];
}

export interface GitUpdateTargetInfo {
	ref: string;
	head: string;
	fetchArgs: string[];
}

export interface PackageManagerDriver {
	runCommand(command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<void>;
	runCommandCapture(
		command: string,
		args: string[],
		options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
	): Promise<string>;
	runCommandSync(command: string, args: string[]): string;
	installParsedSource(parsed: ParsedSource, scope: SourceScope): Promise<void>;
	updateGit(source: GitSource, scope: SourceScope): Promise<void>;
	gitHasAvailableUpdate(installedPath: string): Promise<boolean>;
	refreshTemporaryGitSource(source: GitSource, sourceStr: string, installedPath: string): Promise<void>;
	getLocalGitUpdateTarget(installedPath: string): Promise<GitUpdateTargetInfo>;
	getGlobalNpmRoot(): string;
	parseSource(source: string): ParsedSource;
	getPackageIdentity(source: string, scope?: SourceScope): string;
	getGitInstallPath(source: GitSource, scope: SourceScope): Promise<string>;
	getLatestNpmVersion(packageSpec: string, range?: string): Promise<string>;
}

export interface PackageManagerContext {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
	builtinExtensions?: string[];
	globalNpmRoot?: string;
	globalNpmRootCommandKey?: string;
	progressCallback?: ProgressCallback;
	driver?: PackageManagerDriver;
}

/** The part of a package manager context that locates installed packages. */
export type PackageLocationContext = Pick<PackageManagerContext, "cwd" | "agentDir">;

export type SourceScope = "user" | "project" | "temporary";

export type NpmSource = {
	type: "npm";
	spec: string;
	name: string;
	version?: string;
	range?: string;
	pinned: boolean;
};

export type LocalSource = {
	type: "local";
	path: string;
};

export type ParsedSource = NpmSource | GitSource | LocalSource;

export type InstalledSourceScope = Exclude<SourceScope, "temporary">;

export interface ConfiguredUpdateSource {
	source: string;
	scope: InstalledSourceScope;
}

export interface NpmUpdateTarget extends ConfiguredUpdateSource {
	parsed: NpmSource;
	/** Version installed before the update, if any. */
	installedVersion?: string;
	/** Newer version reported by the registry, if the lookup succeeded. */
	targetVersion?: string;
	/** Exact version to install instead of the configured spec. */
	installVersion?: string;
}

export interface GitUpdateTarget extends ConfiguredUpdateSource {
	parsed: GitSource;
}

export interface PiManifest {
	extensions?: string[];
	skills?: string[];
	prompts?: string[];
	themes?: string[];
	/** From the removed workflows/workflow manifest keys, for recipe discovery only. */
	legacyWorkflowFiles?: string[];
	mcpServers?: string | Record<string, McpServerConfig>;
	/** Storage adapter modules, relative to the package root, that `storage.adapter` can select by package name. */
	storageAdapters?: string[];
	/** Subagent definition files or directories of `.md` files, relative to the package root. */
	agents?: string[];
}

export type ResourceType = "extensions" | "skills" | "prompts" | "themes";

export const RESOURCE_TYPES: ResourceType[] = ["extensions", "skills", "prompts", "themes"];

/**
 * File discovery is also shared by the read-only migration catalog and by package subagent definitions, which come
 * only from a manifest's `agents` field.
 */
export const FILE_KINDS = [...RESOURCE_TYPES, "legacyWorkflowFiles", "agents"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const FILE_PATTERNS: Record<FileKind, RegExp> = {
	extensions: /\.(ts|js)$/,
	skills: /\.md$/,
	prompts: /\.md$/,
	themes: /\.json$/,
	legacyWorkflowFiles: new RegExp("\\.(?:ts|js|mjs|cjs)$", process.platform === "win32" ? "i" : ""),
	agents: /\.md$/,
};

export type ResourceEntry = { metadata: PathMetadata; enabled: boolean };
export type ResourceMap = Map<string, ResourceEntry>;

export interface ResourceAccumulator {
	extensions: ResourceMap;
	skills: ResourceMap;
	prompts: ResourceMap;
	themes: ResourceMap;
	legacyWorkflowFiles: ResourceMap;
	agents: ResourceMap;
	/** Keyed by declaring file and server name; the first resolution of a package wins. */
	mcpServers: Map<string, ResolvedMcpServer>;
}

export interface PackageFilter {
	autoload?: boolean;
	extensions?: string[];
	skills?: string[];
	prompts?: string[];
	themes?: string[];
	mcpServers?: string[];
	agents?: string[];
}

export interface ResolveExtensionSourcesOptions {
	local?: boolean;
	temporary?: boolean;
	includeProjectLocalResources?: boolean;
}
