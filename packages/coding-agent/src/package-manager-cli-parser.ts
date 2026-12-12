import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME } from "./config.js";

export type PackageCommand = "install" | "remove" | "update" | "list";

export type UpdateTarget =
	| { type: "all" }
	| { type: "self" }
	| { type: "extensions"; source?: string }
	| { type: "models" };

export interface PackageCommandOptions {
	command: PackageCommand;
	source?: string;
	updateTarget?: UpdateTarget;
	showExtensionsSkippedNote: boolean;
	local: boolean;
	force: boolean;
	releaseVersion?: string;
	prerelease?: boolean;
	projectTrustOverride?: boolean;
	help: boolean;
	/** `list` only: print the packages as one JSON object. */
	json: boolean;
	invalidOption?: string;
	invalidArgument?: string;
	missingOptionValue?: string;
	conflictingOptions?: string;
}

export function getPackageCommandUsage(command: PackageCommand): string {
	switch (command) {
		case "install":
			return `${APP_NAME} install <source> [-l] [--approve|--no-approve]`;
		case "remove":
			return `${APP_NAME} remove <source> [-l] [--approve|--no-approve]`;
		case "update":
			return `${APP_NAME} update [source|self|${APP_NAME}] [--self|--extensions|--models|--all] [--extension <source>] [--approve|--no-approve] [--force] [--version <release>|--prerelease]`;
		case "list":
			return `${APP_NAME} list [--json] [--approve|--no-approve]`;
	}
}

/** The exit codes package commands (`install`, `remove`, `update`, `list`) list in their help. */
export const PACKAGE_COMMAND_EXIT_CODES = `Exit codes:
  0  The command succeeded.
  1  The command failed, or the project isn't trusted for a project-local change.
  2  An option or argument was invalid or missing.`;

/** The exit codes `config` lists in its help (adds the terminal requirement). */
export const CONFIG_COMMAND_EXIT_CODES = `Exit codes:
  0  The command succeeded.
  1  The command failed, or the project isn't trusted for a project-local change.
  2  An option or argument was invalid or missing, or config has no terminal.`;

/** Exit code of a usage mistake (unknown option, missing or unexpected argument, conflicting options). */
export const PACKAGE_COMMAND_USAGE_EXIT_CODE = 2;

export function printPackageCommandHelp(command: PackageCommand): void {
	switch (command) {
		case "install":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("install")}

Install a package and add it to settings.

Options:
  -l, --local       Install project-locally (${CONFIG_DIR_NAME}/settings.json)
  -a, --approve     Trust project-local files for this command
  -na, --no-approve Ignore project-local files for this command
  -h, --help        Show this help

Examples:
  ${APP_NAME} install npm:@scope/atomic-tools
  ${APP_NAME} install git:github.com/org/repo
  ${APP_NAME} install git:git@github.com:org/repo
  ${APP_NAME} install https://github.com/org/repo
  ${APP_NAME} install ssh://git@github.com/org/repo
  ${APP_NAME} install ./local/path

${PACKAGE_COMMAND_EXIT_CODES}
`);
			return;

		case "remove":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("remove")}

Remove a package and its source from settings.
Alias: ${APP_NAME} uninstall <source> [-l]

Options:
  -l, --local       Remove from project settings (${CONFIG_DIR_NAME}/settings.json)
  -a, --approve     Trust project-local files for this command
  -na, --no-approve Ignore project-local files for this command
  -h, --help        Show this help

Examples:
  ${APP_NAME} remove npm:@scope/atomic-tools
  ${APP_NAME} uninstall npm:@scope/atomic-tools

${PACKAGE_COMMAND_EXIT_CODES}
`);
			return;

		case "update":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("update")}

Update ${APP_NAME}, installed packages, or model catalogs.

Options:
  --self                  Update ${APP_NAME} only (default when no target is given)
  --extensions            Update installed packages only
  --models                Force-refresh configured provider model catalogs only
  --all                   Update ${APP_NAME} and installed packages
  --extension <source>    Update one package only
  -a, --approve           Trust project-local files for this command
  -na, --no-approve       Ignore project-local files for this command
  --force                 Reinstall ${APP_NAME} even if the current version is latest
  --version <release>     Install an exact release (release archive installs only); with --all,
                          also install that release of Atomic's own @bastani/atomic-* packages
  --prerelease            Include prereleases (release archive installs only); with --all,
                          also for Atomic's own @bastani/atomic-* packages
  -h, --help              Show this help

Examples:
  ${APP_NAME} update                         Update ${APP_NAME} only
  ${APP_NAME} update --all                   Update ${APP_NAME} and every installed package
  ${APP_NAME} update --models                Force-refresh configured provider model catalogs
  ${APP_NAME} update npm:@scope/atomic-tools Update one package
  ${APP_NAME} update self                    Update ${APP_NAME} only (${APP_NAME} works in place of self)

${PACKAGE_COMMAND_EXIT_CODES}
`);
			return;

		case "list":
			console.log(`${chalk.bold("Usage:")}
  ${getPackageCommandUsage("list")}

List installed packages from user and project settings.

Options:
  --json             Print the packages as one JSON object with a "packages" array; each
                     package has source, scope, filtered, and installedPath
  -a, --approve      Trust project-local files for this command
  -na, --no-approve  Ignore project-local files for this command
  -h, --help         Show this help

Examples:
  ${APP_NAME} list
  ${APP_NAME} list --json

${PACKAGE_COMMAND_EXIT_CODES}
`);
			return;
	}
}

export function parsePackageCommand(args: string[]): PackageCommandOptions | undefined {
	const [rawCommand, ...rest] = args;
	let command: PackageCommand | undefined;
	if (rawCommand === "uninstall") {
		command = "remove";
	} else if (rawCommand === "install" || rawCommand === "remove" || rawCommand === "update" || rawCommand === "list") {
		command = rawCommand;
	}
	if (!command) {
		return undefined;
	}

	let local = false;
	let force = false;
	let releaseVersion: string | undefined;
	let prerelease = false;
	let projectTrustOverride: boolean | undefined;
	let help = false;
	let json = false;
	let invalidOption: string | undefined;
	let invalidArgument: string | undefined;
	let missingOptionValue: string | undefined;
	let conflictingOptions: string | undefined;
	let source: string | undefined;
	let selfFlag = false;
	let extensionsFlag = false;
	let modelsFlag = false;
	let allFlag = false;
	let extensionFlagSource: string | undefined;

	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index];
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}

		if (arg === "--json" && command === "list") {
			json = true;
			continue;
		}

		if (arg === "-l" || arg === "--local") {
			if (command === "install" || command === "remove") {
				local = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--self") {
			if (command === "update") {
				selfFlag = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--extensions") {
			if (command === "update") {
				extensionsFlag = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--models") {
			if (command === "update") modelsFlag = true;
			else invalidOption = invalidOption ?? arg;
			continue;
		}

		if (arg === "--all") {
			if (command === "update") {
				allFlag = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--approve" || arg === "-a") {
			projectTrustOverride = true;
			continue;
		}

		if (arg === "--no-approve" || arg === "-na") {
			projectTrustOverride = false;
			continue;
		}

		if (arg === "--force") {
			if (command === "update") {
				force = true;
			} else {
				invalidOption = invalidOption ?? arg;
			}
			continue;
		}

		if (arg === "--offline" && command === "update") continue;

		if (command === "update" && arg === "--prerelease") {
			prerelease = true;
			continue;
		}

		if (command === "update" && (arg === "--version" || arg.startsWith("--version="))) {
			const separate = arg === "--version";
			const value = separate ? rest[index + 1] : arg.slice("--version=".length);
			if (!value || value.startsWith("-")) missingOptionValue ??= "--version";
			else {
				if (separate) index++;
				if (releaseVersion) conflictingOptions ??= "--version can only be provided once";
				else releaseVersion = value;
			}
			continue;
		}

		if (arg === "--extension") {
			if (command !== "update") {
				invalidOption = invalidOption ?? arg;
				continue;
			}

			const value = rest[index + 1];
			if (!value || value.startsWith("-")) {
				missingOptionValue = missingOptionValue ?? arg;
			} else if (extensionFlagSource) {
				conflictingOptions = conflictingOptions ?? "--extension can only be provided once";
				index++;
			} else {
				extensionFlagSource = value;
				index++;
			}
			continue;
		}

		if (arg.startsWith("-")) {
			invalidOption = invalidOption ?? arg;
			continue;
		}

		if (!source) {
			source = arg;
		} else {
			invalidArgument = invalidArgument ?? arg;
		}
	}

	let updateTarget: UpdateTarget | undefined;
	let showExtensionsSkippedNote = false;
	if (command === "update") {
		if (allFlag && (selfFlag || extensionsFlag || modelsFlag || extensionFlagSource)) {
			conflictingOptions =
				conflictingOptions ?? "--all cannot be combined with --self, --extensions, --models, or --extension";
		}
		if (allFlag && source) {
			conflictingOptions = conflictingOptions ?? "--all cannot be combined with a positional source";
		}

		if (modelsFlag) {
			if (selfFlag || extensionsFlag || allFlag || extensionFlagSource) {
				conflictingOptions =
					conflictingOptions ?? "--models cannot be combined with --self, --extensions, --all, or --extension";
			}
			if (source) conflictingOptions = conflictingOptions ?? "--models cannot be combined with a positional source";
			updateTarget = { type: "models" };
		} else if (extensionFlagSource) {
			if (selfFlag || extensionsFlag || allFlag) {
				conflictingOptions =
					conflictingOptions ?? "--extension cannot be combined with --self, --extensions, or --all";
			}
			if (source) {
				conflictingOptions = conflictingOptions ?? "--extension cannot be combined with a positional source";
			}
			updateTarget = { type: "extensions", source: extensionFlagSource };
		} else if (source) {
			const sourceIsSelf = source === "self" || source === APP_NAME || source === "pi";
			if (sourceIsSelf) {
				updateTarget = extensionsFlag ? { type: "all" } : { type: "self" };
			} else {
				if (extensionsFlag || selfFlag || allFlag) {
					conflictingOptions =
						conflictingOptions ??
						"positional update targets cannot be combined with --self, --extensions, or --all";
				}
				updateTarget = { type: "extensions", source };
			}
		} else if (allFlag) {
			updateTarget = { type: "all" };
		} else if (selfFlag && extensionsFlag) {
			updateTarget = { type: "all" };
		} else if (selfFlag) {
			updateTarget = { type: "self" };
		} else if (extensionsFlag) {
			updateTarget = { type: "extensions" };
		} else {
			updateTarget = { type: "self" };
			showExtensionsSkippedNote = true;
		}
		if (releaseVersion && prerelease) conflictingOptions ??= "Use either --version or --prerelease, not both.";
		if ((releaseVersion || prerelease) && updateTarget.type !== "self" && updateTarget.type !== "all") {
			conflictingOptions ??= "--version and --prerelease require an update that includes Atomic itself.";
		}
	}

	return {
		command,
		source,
		updateTarget,
		showExtensionsSkippedNote,
		local,
		force,
		...(releaseVersion ? { releaseVersion } : {}),
		...(prerelease ? { prerelease } : {}),
		projectTrustOverride,
		help,
		json,
		invalidOption,
		invalidArgument,
		missingOptionValue,
		conflictingOptions,
	};
}

/**
 * Handles synchronous package-command help and argument-validation errors without loading
 * `package-manager-cli.ts` (`semver`, `hosted-git-info`, package manager runtime).
 * Returns `true` when the command was fully handled, `false` when execution should proceed.
 */
export function handlePackageCommandParseOutcome(options: PackageCommandOptions): boolean {
	if (options.help) {
		printPackageCommandHelp(options.command);
		return true;
	}
	if (options.invalidOption) {
		console.error(chalk.red(`Unknown option ${options.invalidOption} for "${options.command}".`));
		console.error(chalk.dim(`Use "${APP_NAME} --help" or "${getPackageCommandUsage(options.command)}".`));
		process.exitCode = PACKAGE_COMMAND_USAGE_EXIT_CODE;
		return true;
	}
	if (options.missingOptionValue) {
		console.error(chalk.red(`Missing value for ${options.missingOptionValue}.`));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = PACKAGE_COMMAND_USAGE_EXIT_CODE;
		return true;
	}
	if (options.invalidArgument) {
		console.error(chalk.red(`Unexpected argument ${options.invalidArgument}.`));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = PACKAGE_COMMAND_USAGE_EXIT_CODE;
		return true;
	}
	if (options.conflictingOptions) {
		console.error(chalk.red(options.conflictingOptions));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = PACKAGE_COMMAND_USAGE_EXIT_CODE;
		return true;
	}
	if ((options.command === "install" || options.command === "remove") && !options.source) {
		console.error(chalk.red(`Missing ${options.command} source.`));
		console.error(chalk.dim(`Usage: ${getPackageCommandUsage(options.command)}`));
		process.exitCode = PACKAGE_COMMAND_USAGE_EXIT_CODE;
		return true;
	}
	return false;
}
