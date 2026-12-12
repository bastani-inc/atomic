import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { formatDurationText } from "@bastani/atomic-ai/utils/durations/text";
import { setLongTimeout } from "@bastani/atomic-timers";
import {
	processLaunch,
	processLaunchAsync,
	spawnLaunchedProcess,
	spawnLaunchedProcessSync,
} from "../utils/child-process.ts";
import type { GitSource } from "../utils/git.ts";
import type { HelperLaunch } from "../utils/helper-command.ts";
import { resolvePath as resolveAbsolutePath } from "../utils/paths.ts";
import { isStdoutTakenOver } from "./output-guard.ts";
import { getCommandEnv } from "./package-manager-env.ts";
import {
	getLocalGitUpdateTarget as getLocalGitUpdateTargetFromContext,
	gitHasAvailableUpdate as gitHasAvailableUpdateFromContext,
	refreshTemporaryGitSource as refreshTemporaryGitSourceFromContext,
	updateGit as updateGitFromContext,
} from "./package-manager-git.ts";
import {
	getGlobalNpmRoot as getGlobalNpmRootFromContext,
	getLatestNpmVersion as getLatestNpmVersionFromContext,
} from "./package-manager-npm.ts";
import {
	checkForAvailableUpdates as checkForAvailableUpdatesFromContext,
	install as installFromContext,
	installParsedSource as installParsedSourceFromContext,
	remove as removeFromContext,
	update as updateFromContext,
} from "./package-manager-operations.ts";
import { getGitInstallPath as getGitInstallPathFromContext } from "./package-manager-paths.ts";
import {
	resolveExtensionSources as resolveExtensionSourcesFromContext,
	resolvePackages,
} from "./package-manager-resolver.ts";
import {
	addSourceToSettings as addSourceToSettingsInContext,
	getInstalledPath as getInstalledPathFromContext,
	listConfiguredPackages as listConfiguredPackagesFromContext,
	removeSourceFromSettings as removeSourceFromSettingsInContext,
} from "./package-manager-settings.ts";
import {
	getPackageIdentity as getPackageIdentityFromContext,
	parseSource as parsePackageSource,
} from "./package-manager-source.ts";
import type {
	ConfiguredPackage,
	GitUpdateTargetInfo,
	MissingSourceAction,
	PackageDiscovery,
	PackageManager,
	PackageManagerContext,
	PackageManagerOptions,
	PackageUpdate,
	PackageUpdateOptions,
	ParsedSource,
	ProgressCallback,
	ResolveExtensionSourcesOptions,
	SourceScope,
} from "./package-manager-types.ts";
import type { PackageSource } from "./settings-manager.ts";

export type {
	AtomicReleaseSelection,
	ConfiguredPackage,
	MissingSourceAction,
	PackageInstallFailure,
	PackageManager,
	PackageManagerOptions,
	PackageUpdate,
	PackageUpdateOptions,
	PathMetadata,
	ProgressCallback,
	ProgressEvent,
	ResolvedMcpServer,
	ResolvedPaths,
	ResolvedResource,
	ResolveExtensionSourcesOptions,
	ResourceConfigurationOrigin,
} from "./package-manager-types.ts";

export class DefaultPackageManager implements PackageManager {
	private readonly context: PackageManagerContext;

	constructor(options: PackageManagerOptions) {
		this.context = {
			cwd: resolveAbsolutePath(options.cwd),
			agentDir: resolveAbsolutePath(options.agentDir),
			settingsManager: options.settingsManager,
			builtinExtensions: options.builtinExtensions,
		};
		this.context.driver = {
			runCommand: (command, args, runOptions) => this.runCommand(command, args, runOptions),
			runCommandCapture: (command, args, runOptions) => this.runCommandCapture(command, args, runOptions),
			runCommandSync: (command, args) => this.runCommandSync(command, args),
			installParsedSource: (parsed, scope) => this.installParsedSource(parsed, scope),
			updateGit: (source, scope) => this.updateGit(source, scope),
			gitHasAvailableUpdate: (installedPath) => this.gitHasAvailableUpdate(installedPath),
			refreshTemporaryGitSource: (source, sourceStr, installedPath) =>
				this.refreshTemporaryGitSource(source, sourceStr, installedPath),
			getLocalGitUpdateTarget: (installedPath) => this.getLocalGitUpdateTarget(installedPath),
			getGlobalNpmRoot: () => this.getGlobalNpmRoot(),
			parseSource: (source) => this.parseSource(source),
			getPackageIdentity: (source, scope) => this.getPackageIdentity(source, scope),
			getGitInstallPath: (source, scope) => this.getGitInstallPath(source, scope),
			getLatestNpmVersion: (packageSpec, range) => this.getLatestNpmVersion(packageSpec, range),
		};
	}

	setProgressCallback(callback: ProgressCallback | undefined): void {
		this.context.progressCallback = callback;
	}

	addSourceToSettings(source: string, options?: { local?: boolean }): boolean {
		return addSourceToSettingsInContext(this.context, source, options);
	}

	removeSourceFromSettings(source: string, options?: { local?: boolean }): boolean {
		return removeSourceFromSettingsInContext(this.context, source, options);
	}

	getInstalledPath(source: string, scope: "user" | "project"): string | undefined {
		return getInstalledPathFromContext(this.context, source, scope);
	}

	async resolve(onMissing?: (source: string) => Promise<MissingSourceAction>): Promise<PackageDiscovery> {
		return resolvePackages(this.context, onMissing);
	}

	async resolveExtensionSources(
		sources: PackageSource[],
		options?: ResolveExtensionSourcesOptions,
	): Promise<PackageDiscovery> {
		return resolveExtensionSourcesFromContext(this.context, sources, options);
	}

	listConfiguredPackages(): ConfiguredPackage[] {
		return listConfiguredPackagesFromContext(this.context);
	}

	async install(source: string, options?: { local?: boolean }): Promise<void> {
		await installFromContext(this.context, source, options);
	}

	async installAndPersist(source: string, options?: { local?: boolean }): Promise<void> {
		await this.install(source, options);
		this.addSourceToSettings(source, options);
		await this.context.settingsManager.flush();
	}

	async remove(source: string, options?: { local?: boolean }): Promise<void> {
		await removeFromContext(this.context, source, options);
	}

	async removeAndPersist(source: string, options?: { local?: boolean }): Promise<boolean> {
		await this.remove(source, options);
		const removed = this.removeSourceFromSettings(source, options);
		await this.context.settingsManager.flush();
		return removed;
	}

	async update(source?: string, options?: PackageUpdateOptions): Promise<void> {
		await updateFromContext(this.context, source, options);
	}

	async checkForAvailableUpdates(): Promise<PackageUpdate[]> {
		return checkForAvailableUpdatesFromContext(this.context);
	}

	private parseSource(source: string): ParsedSource {
		return parsePackageSource(source);
	}

	private getPackageIdentity(source: string, scope?: SourceScope): string {
		return getPackageIdentityFromContext(this.context, source, scope);
	}

	private getGitInstallPath(source: GitSource, scope: SourceScope): Promise<string> {
		return getGitInstallPathFromContext(this.context, source, scope);
	}

	private async installParsedSource(parsed: ParsedSource, scope: SourceScope): Promise<void> {
		await installParsedSourceFromContext(this.context, parsed, scope);
	}

	private async updateGit(source: GitSource, scope: SourceScope): Promise<void> {
		await updateGitFromContext(this.context, source, scope);
	}

	private async gitHasAvailableUpdate(installedPath: string): Promise<boolean> {
		return gitHasAvailableUpdateFromContext(this.context, installedPath);
	}

	private async refreshTemporaryGitSource(source: GitSource, sourceStr: string, installedPath: string): Promise<void> {
		await refreshTemporaryGitSourceFromContext(this.context, source, sourceStr, installedPath);
	}

	private async getLocalGitUpdateTarget(installedPath: string): Promise<GitUpdateTargetInfo> {
		return getLocalGitUpdateTargetFromContext(this.context, installedPath);
	}

	private getGlobalNpmRoot(): string {
		return getGlobalNpmRootFromContext(this.context);
	}

	private async getLatestNpmVersion(packageSpec: string, range?: string): Promise<string> {
		return getLatestNpmVersionFromContext(this.context, packageSpec, range);
	}

	private spawnCommand(
		launch: HelperLaunch,
		command: string,
		args: string[],
		options?: { cwd?: string; env?: NodeJS.ProcessEnv },
	): ChildProcess {
		return spawnLaunchedProcess(launch, args, {
			cwd: options?.cwd,
			stdio: isStdoutTakenOver() ? ["ignore", 2, 2] : "inherit",
			env: getCommandEnv(command, options?.env),
		});
	}

	private spawnCaptureCommand(
		launch: HelperLaunch,
		command: string,
		args: string[],
		options?: { cwd?: string; env?: NodeJS.ProcessEnv },
	): ChildProcessByStdio<null, Readable, Readable> {
		return spawnLaunchedProcess(launch, args, {
			cwd: options?.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: getCommandEnv(command, options?.env),
		});
	}

	private async runCommandCapture(
		command: string,
		args: string[],
		options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
	): Promise<string> {
		const launch = await processLaunchAsync(command, {
			cwd: options?.cwd,
			env: getCommandEnv(command, options?.env),
		});
		return new Promise((resolvePromise, reject) => {
			const child = this.spawnCaptureCommand(launch, command, args, options);
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			const timeout =
				typeof options?.timeoutMs === "number"
					? setLongTimeout(() => {
							timedOut = true;
							child.kill();
						}, options.timeoutMs)
					: undefined;

			child.stdout?.on("data", (data) => {
				stdout += data.toString();
			});
			child.stderr?.on("data", (data) => {
				stderr += data.toString();
			});
			child.once("error", (error) => {
				timeout?.clear();
				reject(error);
			});
			child.once("close", (code, signal) => {
				timeout?.clear();
				if (timedOut) {
					reject(
						new Error(
							`${command} ${args.join(" ")} timed out after ${formatDurationText(options?.timeoutMs ?? 0)}`,
						),
					);
					return;
				}
				if (code === 0) {
					resolvePromise(stdout.trim());
					return;
				}
				const exitStatus = code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`;
				reject(new Error(`${command} ${args.join(" ")} failed with ${exitStatus}: ${stderr || stdout}`));
			});
		});
	}

	private async runCommand(
		command: string,
		args: string[],
		options?: { cwd?: string; env?: NodeJS.ProcessEnv },
	): Promise<void> {
		const launch = await processLaunchAsync(command, {
			cwd: options?.cwd,
			env: getCommandEnv(command, options?.env),
		});
		return new Promise((resolvePromise, reject) => {
			const child = this.spawnCommand(launch, command, args, options);
			child.on("error", reject);
			child.on("exit", (code) => {
				if (code === 0) {
					resolvePromise();
				} else {
					reject(new Error(`${command} ${args.join(" ")} failed with code ${code}`));
				}
			});
		});
	}

	private runCommandSync(command: string, args: string[]): string {
		const result = spawnLaunchedProcessSync(processLaunch(command, { env: getCommandEnv(command) }), args, {
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf-8",
			env: getCommandEnv(command),
		});
		if (result.error || result.status !== 0) {
			throw new Error(
				`Failed to run ${command} ${args.join(" ")}: ${result.error?.message || result.stderr || result.stdout}`,
			);
		}
		return (result.stdout || result.stderr || "").trim();
	}
}
