import { existsSync } from "node:fs";
import { join } from "node:path";
import { ModelsError } from "@bastani/atomic-ai";
import chalk from "chalk";
import { selectConfig } from "./cli/config-selector.ts";
import { createProjectTrustContext } from "./cli/project-trust.ts";
import {
	APP_NAME,
	CONFIG_DIR_NAME,
	detectInstallChange,
	detectInstallMethod,
	ENV_PACKAGE_DIR,
	ENV_SELF_UPDATE_COMMAND,
	getAgentConfigPaths,
	getAgentDir,
	getConfiguredSelfUpdateArgv,
	getEnvNames,
	getPackageDir,
	getSelfUpdateCommand,
	getSelfUpdateUnavailableInstruction,
	makeConfiguredSelfUpdateCommand,
	PACKAGE_NAME,
	type SelfUpdateCommand,
	type SelfUpdateTarget,
	VERSION,
} from "./config.js";
import { parseConfigCommand } from "./config-command-parser.ts";
import { AuthStorage } from "./core/auth-storage.ts";
import type { InlineExtension } from "./core/extensions/types.ts";
import { refreshRetryingSuperseded } from "./core/model-refresh-retry.ts";
import { ModelRuntime } from "./core/model-runtime.js";
import { DefaultPackageManager } from "./core/package-manager.ts";
import { isOfflineModeEnabled } from "./core/package-manager-env.ts";
import { type AppMode, resolveProjectTrusted } from "./core/project-trust.ts";
import { DefaultResourceLoader } from "./core/resource-loader.ts";
import { formatPackageInstallWarning } from "./core/resource-loader-extension-warnings.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { hasProjectTrustInputs, ProjectTrustStore } from "./core/trust-manager.ts";
import {
	CONFIG_COMMAND_EXIT_CODES,
	handlePackageCommandParseOutcome,
	PACKAGE_COMMAND_USAGE_EXIT_CODE,
	parsePackageCommand,
	type UpdateTarget,
} from "./package-manager-cli-parser.ts";
import {
	buildSelfUpdatePlan,
	renderSelfUpdateNote,
	resolveSelfUpdatePlan,
	type SelfUpdatePlan,
} from "./self-update-plan.ts";
import {
	processLaunch,
	processLaunchAsync,
	spawnLaunchedProcess,
	spawnLaunchedProcessSync,
} from "./utils/child-process.ts";
import {
	cleanupWindowsSelfUpdateQuarantine,
	isWindowsInstallDirectoryLockError,
	quarantineWindowsNativeDependencies,
} from "./utils/windows-self-update.ts";

function reportSettingsErrors(settingsManager: SettingsManager, context: string): void {
	const errors = settingsManager.drainErrors();
	for (const { scope, error } of errors) {
		console.error(chalk.yellow(`Warning (${context}, ${scope} settings): ${error.message}`));
		if (error.stack) {
			console.error(chalk.dim(error.stack));
		}
	}
}

function updateTargetIncludesSelf(target: UpdateTarget): boolean {
	return target.type === "all" || target.type === "self";
}

function updateTargetIncludesExtensions(target: UpdateTarget): boolean {
	return target.type === "all" || target.type === "extensions";
}

export async function refreshModelCatalogs(
	agentDir: string,
	options: { cwd?: string; settingsManager?: SettingsManager; extensionFactories?: InlineExtension[] } = {},
): Promise<void> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 15_000);
	const aborted = new Promise<null>((resolve) => {
		controller.signal.addEventListener("abort", () => resolve(null), { once: true });
	});
	try {
		const cwd = options.cwd ?? process.cwd();
		const settingsManager =
			options.settingsManager ?? SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			extensionFactories: options.extensionFactories,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		const loaded = await Promise.race([resourceLoader.reload().then(() => true), aborted]);
		if (!loaded) throw new Error("Model catalog refresh timed out.");
		const authPaths = [join(agentDir, "auth.json"), ...getAgentConfigPaths("auth.json")].filter(
			(path, index, paths) => paths.indexOf(path) === index,
		);
		const modelRuntime = await ModelRuntime.create({
			credentials: AuthStorage.create(authPaths),
			modelsPath: join(agentDir, "models.json"),
		});
		const extensionsResult = resourceLoader.getExtensions();
		if (extensionsResult.errors.length > 0) {
			const details = extensionsResult.errors.map(({ path, error }) => `${path}: ${error}`).join("; ");
			throw new Error(`Could not load extensions for model catalog refresh: ${details}`);
		}
		for (const registration of extensionsResult.runtime.pendingProviderRegistrations) {
			if ("provider" in registration) modelRuntime.registerNativeProvider(registration.provider);
			else modelRuntime.registerProvider(registration.name, registration.config);
		}
		const refresh = refreshRetryingSuperseded(modelRuntime, {
			allowNetwork: true,
			force: true,
			signal: controller.signal,
		});
		const result = await Promise.race([refresh, aborted]);
		if (!result || result.aborted) throw new Error("Model catalog refresh timed out.");
		const failures: string[] = [];
		for (const [provider, error] of result.errors) {
			if (error instanceof ModelsError && error.code === "oauth") {
				console.warn(
					chalk.yellow(
						`Warning: skipped model catalog for ${provider}: ${error.message}\nLog in again with \`${APP_NAME} auth login ${provider}\` to refresh it.`,
					),
				);
			} else {
				failures.push(`${provider}: ${error.message}`);
			}
		}
		if (failures.length > 0) {
			throw new Error(`Could not refresh model catalogs: ${failures.join("; ")}`);
		}
	} finally {
		clearTimeout(timeout);
	}
}

function printSelfUpdateUnavailable(npmCommand: string[] | undefined, updateTarget: SelfUpdateTarget): void {
	console.error(`error: ${APP_NAME} cannot self-update this installation.`);
	console.error(getSelfUpdateUnavailableInstruction(PACKAGE_NAME, npmCommand, updateTarget));
	console.error(
		`To make \`${APP_NAME} update\` run your own update command, set ${ENV_SELF_UPDATE_COMMAND} or the selfUpdateCommand setting.`,
	);
	const entrypoint = process.argv[1];
	if (entrypoint) {
		console.error("");
		console.error(`Location of ${APP_NAME} executable: ${entrypoint}`);
	}
}

function printSelfUpdateFallback(command: SelfUpdateCommand): void {
	console.error(chalk.dim(`If this keeps failing, run this command yourself: ${command.display}`));
}

function printSelfUpdateNote(note: string): void {
	const rendered = renderSelfUpdateNote(note);
	if (!rendered) return;
	console.log(`\n${chalk.bold(chalk.yellow("Update note"))}`);
	console.log(rendered);
	console.log();
}

const SELF_UPDATE_STDERR_TAIL_BYTES = 32 * 1024;
const IDLE_BROKER_PRE_UPDATE_STOP_TIMEOUT_MS = 5_000;

class SelfUpdateCommandError extends Error {
	readonly stderrTail?: string;
	constructor(message: string, stderrTail?: string) {
		super(message);
		this.name = "SelfUpdateCommandError";
		this.stderrTail = stderrTail;
	}
}

async function runSelfUpdate(command: SelfUpdateCommand, options: { captureStderr?: boolean } = {}): Promise<void> {
	console.log(chalk.dim(`Updating ${APP_NAME} with ${command.display}...`));
	const captureStderr = options.captureStderr === true;
	for (const step of command.steps ?? [command]) {
		const launch = await processLaunchAsync(step.command);
		await new Promise<void>((resolve, reject) => {
			const child = spawnLaunchedProcess(launch, step.args, {
				stdio: captureStderr ? ["inherit", "inherit", "pipe"] : "inherit",
			});
			let stderrTail = "";
			if (captureStderr && child.stderr) {
				child.stderr.on("data", (chunk: Buffer | string) => {
					process.stderr.write(chunk);
					const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
					stderrTail += text;
					if (stderrTail.length > SELF_UPDATE_STDERR_TAIL_BYTES) {
						stderrTail = stderrTail.slice(-SELF_UPDATE_STDERR_TAIL_BYTES);
					}
				});
			}
			child.on("error", (error) => {
				reject(error);
			});
			child.on("close", (code, signal) => {
				if (code === 0) {
					resolve();
				} else if (signal) {
					reject(
						new SelfUpdateCommandError(`${step.display} terminated by signal ${signal}`, stderrTail || undefined),
					);
				} else {
					reject(
						new SelfUpdateCommandError(
							`${step.display} exited with code ${code ?? "unknown"}`,
							stderrTail || undefined,
						),
					);
				}
			});
		});
	}
}

/** Run the user-configured self-update command, then report the version installed on disk. */
async function runConfiguredSelfUpdate(argv: string[], plan: SelfUpdatePlan): Promise<void> {
	const command = makeConfiguredSelfUpdateCommand(argv, plan);
	if (plan.note) printSelfUpdateNote(plan.note);
	try {
		await runSelfUpdate(command);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : "Unknown self-update command error";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return;
	}
	// Exit code 0 does not prove an update. Wrappers such as mise or Nix install each version into a new
	// directory and leave this installation untouched, so fall back to the executable on PATH.
	const change = detectInstallChange();
	const installedVersion =
		change?.kind === "updated" && change.version === plan.version ? change.version : readVersionOnPath();
	if (installedVersion === plan.version) {
		console.log(chalk.green(`Updated ${APP_NAME} from ${VERSION} to ${plan.version}`));
		await runIntercomUpgrade();
		return;
	}
	console.log(
		chalk.yellow(
			`Ran ${command.display}, but \`${APP_NAME} --version\` reports ${installedVersion ?? "no version"}, not ${plan.version}.`,
		),
	);
}

/** The environment for running the Atomic on PATH, the Atomic the user runs next. */
function getInstalledAtomicEnv(): NodeJS.ProcessEnv {
	// The package directory override points at this installation and would make the new Atomic act as the old one.
	const env = { ...process.env };
	for (const name of getEnvNames(ENV_PACKAGE_DIR)) delete env[name];
	return env;
}

/** Version printed by `atomic --version` as resolved from PATH, the Atomic the user runs next. */
function readVersionOnPath(): string | undefined {
	const env = getInstalledAtomicEnv();
	const result = spawnLaunchedProcessSync(processLaunch(APP_NAME, { env }), ["--version"], {
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
		env,
	});
	return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

/**
 * Whether the Atomic on PATH lists `atomic intercom upgrade` in its Intercom help. A release from before the command
 * reads `intercom upgrade` as a prompt for the model (0.9.41 and older) or rejects it (0.9.42 to 0.9.71); `--help` is
 * harmless on every release.
 */
function installedListsIntercomUpgrade(): boolean {
	const env = getInstalledAtomicEnv();
	const result = spawnLaunchedProcessSync(processLaunch(APP_NAME, { env }), ["intercom", "--help"], {
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "ignore"],
		env,
	});
	return (
		result.status === 0 && result.stdout.split("\n").some((line) => line.trim() === `${APP_NAME} intercom upgrade`)
	);
}

/**
 * Ask the newly installed Atomic to retire an Intercom broker left running by the previous version, when it has the
 * command. It reads no input. The update has already succeeded, so a failure here only warns and never changes the
 * exit code.
 */
async function runIntercomUpgrade(): Promise<void> {
	if (!installedListsIntercomUpgrade()) return;
	const env = getInstalledAtomicEnv();
	const launch = await processLaunchAsync(APP_NAME, { env });
	const failure = await new Promise<string | undefined>((resolve) => {
		const child = spawnLaunchedProcess(launch, ["intercom", "upgrade"], {
			stdio: ["ignore", "inherit", "inherit"],
			env,
		});
		child.on("error", (error) => resolve(error.message));
		child.on("close", (code, signal) => {
			if (code === 0) resolve(undefined);
			else resolve(signal ? `terminated by signal ${signal}` : `exited with code ${code ?? "unknown"}`);
		});
	});
	if (failure) {
		console.error(
			chalk.yellow(
				`${APP_NAME} intercom upgrade ${failure}. Run \`${APP_NAME} intercom upgrade\` yourself if new sessions do not start.`,
			),
		);
	}
}

async function prepareWindowsNpmSelfUpdate(agentDir: string): Promise<void> {
	if (process.platform !== "win32") {
		return;
	}

	const packageDir = getPackageDir();
	cleanupWindowsSelfUpdateQuarantine(packageDir);
	quarantineWindowsNativeDependencies(packageDir);

	// Stop an idle Intercom broker (0 connected sessions) before npm renames the package directory;
	// skips IPC completely when no broker.pid exists, and never interrupts a broker with connected sessions.
	if (!existsSync(join(agentDir, "intercom", "broker.pid"))) {
		return;
	}
	try {
		const { loadIntercomBrokerControl } = await import("./core/intercom-broker-control.js");
		const control = await loadIntercomBrokerControl();
		await control.stopIdleIntercomBroker?.(agentDir, { stopTimeoutMs: IDLE_BROKER_PRE_UPDATE_STOP_TIMEOUT_MS });
	} catch {
		// Best-effort: never block self-update if the broker control module cannot load or reach the broker.
	}
}

export interface PackageCommandRuntimeOptions {
	extensionFactories?: InlineExtension[];
	refreshModelCatalogs?: (agentDir: string) => Promise<void>;
}

interface CommandSettingsResult {
	settingsManager: SettingsManager;
	projectTrustWarnings: string[];
}

function getCommandAppMode(): AppMode {
	return process.stdin.isTTY && process.stdout.isTTY ? "interactive" : "print";
}

function reportProjectTrustWarnings(warnings: readonly string[]): void {
	for (const warning of warnings) {
		console.error(chalk.yellow(`Warning: ${warning}`));
	}
}

async function createCommandSettingsManager(options: {
	cwd: string;
	agentDir: string;
	projectTrustOverride?: boolean;
	extensionFactories?: InlineExtension[];
}): Promise<CommandSettingsResult> {
	const settingsManager = SettingsManager.create(options.cwd, options.agentDir, { projectTrusted: false });
	const projectTrustWarnings: string[] = [];
	const appMode = getCommandAppMode();
	const extensionsResult =
		options.projectTrustOverride === undefined && hasProjectTrustInputs(options.cwd)
			? await new DefaultResourceLoader({
					cwd: options.cwd,
					agentDir: options.agentDir,
					settingsManager,
					extensionFactories: options.extensionFactories,
				}).loadProjectTrustExtensions()
			: undefined;
	for (const error of extensionsResult?.errors ?? []) {
		projectTrustWarnings.push(`Failed to load extension "${error.path}": ${error.error}`);
	}

	const projectTrusted = await resolveProjectTrusted({
		cwd: options.cwd,
		trustStore: new ProjectTrustStore(options.agentDir),
		trustOverride: options.projectTrustOverride,
		defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
		extensionsResult,
		projectTrustContext: createProjectTrustContext({
			cwd: options.cwd,
			mode: appMode,
			settingsManager,
			hasUI: appMode === "interactive",
		}),
		onExtensionError: (message) => projectTrustWarnings.push(message),
	});
	settingsManager.setProjectTrusted(projectTrusted);
	return { settingsManager, projectTrustWarnings };
}

export async function handleConfigCommand(
	args: string[],
	runtimeOptions: PackageCommandRuntimeOptions = {},
): Promise<boolean> {
	const options = parseConfigCommand(args);
	if (!options) return false;
	const usage = `${APP_NAME} config [-l] [--approve|--no-approve]`;
	if (options.help) {
		console.log(
			`${chalk.bold("Usage:")}\n  ${usage}\n\nOpen the resource configuration TUI. Without -l, starts in global settings (~/${CONFIG_DIR_NAME}/agent/settings.json).\n\n${chalk.bold("Options:")}\n  -l, --local       Start in project-local settings\n  -a, --approve     Trust this project\n  -na, --no-approve Don't trust this project\n  -h, --help        Show this help\n\nExamples:\n  ${APP_NAME} config\n  ${APP_NAME} config -l\n\n${CONFIG_COMMAND_EXIT_CODES}`,
		);
		return true;
	}
	if (options.invalidOption || options.invalidArgument) {
		const message = options.invalidOption
			? `Unknown option ${options.invalidOption} for "config".`
			: `Unexpected argument ${options.invalidArgument}.`;
		console.error(chalk.red(message));
		console.error(chalk.dim(`Usage: ${usage}`));
		process.exitCode = PACKAGE_COMMAND_USAGE_EXIT_CODE;
		return true;
	}
	if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
		console.error(
			chalk.red(
				`Error: ${APP_NAME} config opens an interactive picker, so it needs a terminal for its input and output. To change which resources load without one, edit the "packages", "extensions", "skills", "prompts", and "themes" settings in ~/${CONFIG_DIR_NAME}/agent/settings.json (or ${CONFIG_DIR_NAME}/settings.json in the project).`,
			),
		);
		process.exitCode = PACKAGE_COMMAND_USAGE_EXIT_CODE;
		return true;
	}
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const { settingsManager, projectTrustWarnings } = await createCommandSettingsManager({
		cwd,
		agentDir,
		projectTrustOverride: options.projectTrustOverride,
		extensionFactories: runtimeOptions.extensionFactories,
	});
	reportProjectTrustWarnings(projectTrustWarnings);
	if (options.local && !settingsManager.isProjectTrusted()) {
		console.error(chalk.red("Project is not trusted. Use --approve to modify local resource config."));
		process.exitCode = 1;
		return true;
	}
	reportSettingsErrors(settingsManager, "config command");
	const globalManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const builtinExtensions = (runtimeOptions.extensionFactories ?? []).flatMap((input) =>
		typeof input !== "function" && input.builtin ? [input.name] : [],
	);
	const global = await new DefaultPackageManager({
		cwd,
		agentDir,
		settingsManager: globalManager,
		builtinExtensions,
	}).resolve();
	const project = settingsManager.isProjectTrusted()
		? await new DefaultPackageManager({ cwd, agentDir, settingsManager, builtinExtensions }).resolve()
		: global;
	const installWarnings = new Set(
		[...(global.installFailures ?? []), ...(project.installFailures ?? [])].map(formatPackageInstallWarning),
	);
	for (const warning of installWarnings) {
		console.error(chalk.yellow(`Warning: ${warning}`));
	}
	await selectConfig({
		resolvedPaths: { global, project },
		settingsManager,
		cwd,
		agentDir,
		writeScope: options.local ? "project" : "global",
		projectModeAvailable: settingsManager.isProjectTrusted(),
	});
	await settingsManager.flush();
	process.exit(0);
}

export async function handlePackageCommand(
	args: string[],
	runtimeOptions: PackageCommandRuntimeOptions = {},
): Promise<boolean> {
	const options = parsePackageCommand(args);
	if (!options) return false;
	if (handlePackageCommandParseOutcome(options)) return true;

	const source = options.source;
	const cwd = process.cwd();
	const agentDir = getAgentDir();
	const writesProjectPackageConfig = (options.command === "install" || options.command === "remove") && options.local;
	const { settingsManager, projectTrustWarnings } = await createCommandSettingsManager({
		cwd,
		agentDir,
		projectTrustOverride: options.projectTrustOverride,
		extensionFactories: runtimeOptions.extensionFactories,
	});
	reportProjectTrustWarnings(projectTrustWarnings);
	if (!settingsManager.isProjectTrusted() && writesProjectPackageConfig) {
		console.error(chalk.red("Project is not trusted. Use --approve to modify local package config."));
		process.exitCode = 1;
		return true;
	}
	reportSettingsErrors(settingsManager, "package command");
	const selfUpdateNpmCommand = settingsManager.getGlobalSettings().npmCommand;

	const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager });

	// Update result events describe a changed package, e.g. "npm:foo 1.2.0 -> 1.3.0".
	const updatedPackages: string[] = [];
	// Progress messages are warnings, e.g. npm reinstalled the old version from stale registry metadata.
	let warningCount = 0;
	packageManager.setProgressCallback((event) => {
		if (event.type === "result" && event.action === "update" && event.message) {
			updatedPackages.push(event.message);
		} else if (event.type === "start") {
			process.stdout.write(chalk.dim(`${event.message}\n`));
		} else if (event.type === "progress" && event.message) {
			warningCount++;
			process.stdout.write(chalk.yellow(`${event.message}\n`));
		}
	});

	try {
		switch (options.command) {
			case "install":
				await packageManager.installAndPersist(source!, { local: options.local });
				console.log(chalk.green(`Installed ${source}`));
				return true;

			case "remove": {
				const installedPath = packageManager.getInstalledPath(source!, options.local ? "project" : "user");
				const removed = await packageManager.removeAndPersist(source!, { local: options.local });
				if (!removed && installedPath && !existsSync(installedPath)) {
					// A leftover install, e.g. from an interrupted `install`, that settings never listed.
					console.log(chalk.green(`Removed ${installedPath}; ${source} was not in your settings`));
					return true;
				}
				if (!removed) {
					console.error(chalk.red(`No matching package found for ${source}`));
					process.exitCode = 1;
					return true;
				}
				console.log(chalk.green(`Removed ${source}`));
				return true;
			}

			case "list": {
				const configuredPackages = packageManager.listConfiguredPackages();
				const userPackages = configuredPackages.filter((pkg) => pkg.scope === "user");
				const projectPackages = configuredPackages.filter((pkg) => pkg.scope === "project");

				if (options.json) {
					const packages = [...userPackages, ...projectPackages].map((pkg) => ({
						source: pkg.source,
						scope: pkg.scope,
						filtered: pkg.filtered,
						installedPath: pkg.installedPath ?? null,
					}));
					console.log(JSON.stringify({ packages }, null, 2));
					return true;
				}

				if (configuredPackages.length === 0) {
					console.log(chalk.dim("No packages installed."));
					return true;
				}

				const formatPackage = (pkg: (typeof configuredPackages)[number]) => {
					const display = pkg.filtered ? `${pkg.source} (filtered)` : pkg.source;
					console.log(`  ${display}`);
					if (pkg.installedPath) {
						console.log(chalk.dim(`    ${pkg.installedPath}`));
					}
				};

				if (userPackages.length > 0) {
					console.log(chalk.bold("User packages:"));
					for (const pkg of userPackages) {
						formatPackage(pkg);
					}
				}

				if (projectPackages.length > 0) {
					if (userPackages.length > 0) console.log();
					console.log(chalk.bold("Project packages:"));
					for (const pkg of projectPackages) {
						formatPackage(pkg);
					}
				}

				return true;
			}

			case "update": {
				const target = options.updateTarget ?? { type: "self" };
				if (target.type === "models") {
					if (runtimeOptions.refreshModelCatalogs) {
						await runtimeOptions.refreshModelCatalogs(agentDir);
					} else {
						await refreshModelCatalogs(agentDir, {
							cwd,
							settingsManager,
							extensionFactories: runtimeOptions.extensionFactories,
						});
					}
					console.log(chalk.green("Model catalogs refreshed"));
					return true;
				}
				if (options.showExtensionsSkippedNote) {
					console.log(
						chalk.dim(`Extensions are skipped. Run ${APP_NAME} update --extensions to update extensions.`),
					);
				}
				const installMethod = detectInstallMethod();
				const explicitRelease = options.releaseVersion !== undefined || options.prerelease === true;
				if (explicitRelease && installMethod !== "bun-binary") {
					throw new Error("--version and --prerelease are only supported for release archive installs.");
				}
				if (updateTargetIncludesExtensions(target)) {
					const updateSource = target.type === "extensions" ? target.source : undefined;
					const atomicRelease = explicitRelease
						? { version: options.releaseVersion, prerelease: options.prerelease }
						: undefined;
					await packageManager.update(updateSource, { atomicRelease });
					// Only claim "up to date" when the update actually checked and nothing warned.
					if (isOfflineModeEnabled()) {
						console.log(chalk.yellow("Skipped package updates (offline mode)"));
					} else if (updatedPackages.length === 0 && warningCount > 0) {
						console.log(
							chalk.yellow(
								updateSource
									? `${updateSource} was not updated, see the warnings above`
									: "No packages were updated, see the warnings above",
							),
						);
					} else if (updatedPackages.length === 0) {
						console.log(
							chalk.green(
								updateSource ? `${updateSource} is already up to date` : "Packages are already up to date",
							),
						);
					} else {
						const count = updatedPackages.length;
						console.log(chalk.green(`Updated ${count} package${count === 1 ? "" : "s"}:`));
						for (const message of updatedPackages) {
							console.log(`  ${message}`);
						}
					}
				}
				if (updateTargetIncludesSelf(target)) {
					if (isOfflineModeEnabled() || args.includes("--offline")) {
						throw new Error(`Cannot update ${APP_NAME} in offline mode.`);
					}
					// A configured command is explicit user intent, so it replaces the default updater.
					const configuredSelfUpdateArgv = getConfiguredSelfUpdateArgv(
						settingsManager.getGlobalSettings().selfUpdateCommand,
					);
					const releaseOptions = {
						version: options.releaseVersion,
						prerelease: options.prerelease,
						force: options.force,
					};
					if (installMethod === "bun-binary" && !configuredSelfUpdateArgv) {
						const { updateBinaryInstall } = await import("./binary-self-update.js");
						const result = await updateBinaryInstall(releaseOptions);
						if (result.status === "current") {
							console.log(chalk.green(`${APP_NAME} is already up to date (v${result.version})`));
						} else {
							console.log(chalk.green(`Updated ${APP_NAME} from ${result.previous} to ${result.version}`));
							console.log(
								`Running ${APP_NAME} sessions keep using the old version. Restart them to use the new version.`,
							);
						}
						return true;
					}
					let selfUpdatePlan: SelfUpdatePlan;
					if (explicitRelease) {
						const { resolveBinaryRelease } = await import("./binary-self-update.js");
						const version = await resolveBinaryRelease(releaseOptions);
						selfUpdatePlan = buildSelfUpdatePlan(
							{ version },
							options.force || (options.releaseVersion !== undefined && version !== VERSION),
						);
					} else selfUpdatePlan = await resolveSelfUpdatePlan(options.force);
					if (!selfUpdatePlan.shouldRun) {
						console.log(chalk.green(`${APP_NAME} is already up to date (v${VERSION})`));
						return true;
					}
					if (configuredSelfUpdateArgv) {
						await runConfiguredSelfUpdate(configuredSelfUpdateArgv, selfUpdatePlan);
						return true;
					}
					if (process.platform === "win32" && installMethod !== "npm" && installMethod !== "pnpm") {
						console.error(
							chalk.red(`${APP_NAME} self-update on Windows is only supported for npm and pnpm installs.`),
						);
						console.error(chalk.dim(`Detected install method: ${installMethod}. Update ${APP_NAME} manually.`));
						process.exitCode = 1;
						return true;
					}
					const selfUpdateTarget = {
						packageName: selfUpdatePlan.packageName,
						installSpec: selfUpdatePlan.installSpec,
					};
					const selfUpdateCommand = getSelfUpdateCommand(PACKAGE_NAME, selfUpdateNpmCommand, selfUpdateTarget);
					if (!selfUpdateCommand) {
						printSelfUpdateUnavailable(selfUpdateNpmCommand, selfUpdateTarget);
						process.exitCode = 1;
						return true;
					}
					if (selfUpdatePlan.note) printSelfUpdateNote(selfUpdatePlan.note);
					try {
						if (installMethod === "npm") {
							await prepareWindowsNpmSelfUpdate(agentDir);
						}
						await runSelfUpdate(selfUpdateCommand, { captureStderr: process.platform === "win32" });
					} catch (error: unknown) {
						const message = error instanceof Error ? error.message : "Unknown package command error";
						console.error(chalk.red(`Error: ${message}`));
						if (
							process.platform === "win32" &&
							error instanceof SelfUpdateCommandError &&
							error.stderrTail &&
							isWindowsInstallDirectoryLockError(error.stderrTail)
						) {
							console.error(
								chalk.yellow(
									`A running ${APP_NAME} session or an earlier Intercom broker may be locking files in the install directory. Close running ${APP_NAME} sessions, wait 5 seconds (or run \`${APP_NAME} intercom restart\`), then re-run the update.`,
								),
							);
						}
						printSelfUpdateFallback(selfUpdateCommand);
						process.exitCode = 1;
						return true;
					}
					console.log(chalk.green(`Updated ${APP_NAME} from ${VERSION} to ${selfUpdatePlan.version}`));
					const installedVersion = readVersionOnPath();
					if (installedVersion === selfUpdatePlan.version) await runIntercomUpgrade();
					else
						console.log(
							chalk.dim(
								`\`${APP_NAME} --version\` on PATH reports ${installedVersion ?? "no version"}, not ${selfUpdatePlan.version}, so the Intercom broker was left as it is; run \`${APP_NAME} intercom upgrade\` with the new version.`,
							),
						);
				}
				return true;
			}
		}
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : "Unknown package command error";
		console.error(chalk.red(`Error: ${message}`));
		process.exitCode = 1;
		return true;
	}
}
