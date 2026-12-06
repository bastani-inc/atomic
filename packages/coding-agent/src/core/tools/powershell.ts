import { win32 } from "node:path";
import { APP_NAME, getEnvValue } from "../../config.js";
import { createChildProcessEnvironment, waitForChildProcess } from "../../utils/child-process.ts";
import { getPowerShellConfigAsync, getShellEnvAsync, spawnShellProcess } from "../../utils/shell.ts";
import { withoutAtomicCredentials } from "../shell-environment-policy.ts";
import {
	type BashOperations,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	bashToolSystemPromptContribution,
	createBashToolDefinition,
	createShellInputPreparer,
	runningCommandsHere,
	type ShellToolPresentation,
	validateExplicitTimeoutSeconds,
} from "./bash.js";
import {
	executeNativePty,
	executeSupervisedCommand,
	type SupervisedCommandOwner,
	validateBashWait,
} from "./bash-pty-native.js";
import { createPowerShellClixmlDecoder } from "./powershell-clixml.ts";
import { startShellDeadline } from "./shell-deadline.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";

const POWERSHELL_PRESENTATION: ShellToolPresentation = {
	toolName: "powershell",
	prompt: "PS>",
	tempFilePrefix: `${APP_NAME}-powershell`,
};

const preparePowerShellInput = createShellInputPreparer("powershell");

const SCRIPT_PREFIX =
	"$ProgressPreference = 'SilentlyContinue'; try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";
const WINDOWS_POWERSHELL_EXIT_SUFFIX =
	'\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1';

function windowsPowerShellExitSuffix(shell: string, command: string): string {
	return win32.basename(shell).toLowerCase() === "powershell.exe" && !command.endsWith("`")
		? WINDOWS_POWERSHELL_EXIT_SUFFIX
		: "";
}

export const powershellToolSystemPromptContribution = Object.freeze({
	snippet: "Execute PowerShell commands.",
	guidelines: bashToolSystemPromptContribution.guidelines,
} as const);
export type PowerShellOperations = BashOperations;
export type PowerShellToolDetails = BashToolDetails;
export type PowerShellToolInput = BashToolInput;
export interface PowerShellToolOptions
	extends Pick<
		BashToolOptions,
		"exposeSessionEnvironment" | "spawnHook" | "taskOwner" | "shellStartup" | "environmentPolicy"
	> {
	operations?: BashOperations;
}
export function createLocalPowerShellOperations(binding?: {
	taskOwner?: SupervisedCommandOwner;
}): PowerShellOperations {
	return runningCommandsHere({
		exec: async (command, cwd, options) => {
			const wait = validateBashWait(options.wait, !!binding?.taskOwner);
			if (options.timeout !== undefined) validateExplicitTimeoutSeconds(options.timeout);
			if (options.signal?.aborted) throw new Error("aborted");
			const { shell, args } = await getPowerShellConfigAsync();
			const script = `${SCRIPT_PREFIX}${command}${windowsPowerShellExitSuffix(shell, command)}`;
			const pty = !!options.pty && getEnvValue(`${APP_NAME.toUpperCase()}_NO_PTY`) !== "1";
			if (binding?.taskOwner || pty) {
				// EncodedCommand avoids native argument parsing differences between PowerShell 5 and 7.
				const encoded = Buffer.from(script, "utf16le").toString("base64");
				const execution = {
					...options,
					wait,
					shellConfig: { shell, args: [...args.slice(0, -1), "-EncodedCommand"] },
					commandDescription: options.description ?? command,
					taskOwner: binding?.taskOwner,
				};
				if (!binding?.taskOwner) return executeNativePty(encoded, cwd, execution);
				const decoder = createPowerShellClixmlDecoder();
				const emit = (data: Buffer) => {
					if (data.length) options.onData(data);
				};
				try {
					return await executeSupervisedCommand(
						encoded,
						cwd,
						{ ...execution, onData: (data) => emit(decoder.push(data)) },
						pty,
					);
				} finally {
					emit(decoder.flush());
				}
			}
			const shellEnv = options.env ?? (await getShellEnvAsync());
			if (options.signal?.aborted) throw new Error("aborted");
			const shellProcess = await spawnShellProcess(shell, [...args, script], {
				cwd,
				env: withoutAtomicCredentials(createChildProcessEnvironment(undefined, shellEnv)),
				stdin: "pipe",
			});
			const { child } = shellProcess;
			let timedOut = false;
			let stopDeadline: (() => void) | undefined;
			const waitAbort = new AbortController();
			const onAbort = () => {
				waitAbort.abort();
				shellProcess.stop();
			};
			try {
				if (options.timeout !== undefined) {
					stopDeadline = startShellDeadline(options.timeout * 1000, () => {
						timedOut = true;
						waitAbort.abort();
						shellProcess.stop();
					});
				}
				child.stdout?.on("data", (data: Buffer) => options.onData(data, "stdout"));
				child.stderr?.on("data", (data: Buffer) => options.onData(data, "stderr"));
				if (options.signal) {
					if (options.signal.aborted) onAbort();
					else options.signal.addEventListener("abort", onAbort, { once: true });
				}
				let exitCode: number | null;
				try {
					exitCode = await waitForChildProcess(child, { signal: waitAbort.signal });
				} catch (error) {
					if (options.signal?.aborted) throw new Error("aborted");
					if (timedOut) throw new Error(`timeout:${options.timeout}`);
					throw error;
				}
				if (options.signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${options.timeout}`);
				return { exitCode };
			} finally {
				shellProcess.finish();
				stopDeadline?.();
				options.signal?.removeEventListener("abort", onAbort);
			}
		},
	});
}
export function createPowerShellToolDefinition(cwd: string, options: PowerShellToolOptions = {}) {
	const definition = createBashToolDefinition(
		cwd,
		{
			exposeSessionEnvironment: options.exposeSessionEnvironment,
			spawnHook: options.spawnHook,
			// Preserve lazy session ownership instead of reading an accessor at registration.
			get taskOwner() {
				return options.taskOwner;
			},
			shellDialect: "powershell",
			shellStartup: options.shellStartup,
			environmentPolicy: options.environmentPolicy,
			operations: options.operations ?? createLocalPowerShellOperations({ taskOwner: options.taskOwner }),
		},
		POWERSHELL_PRESENTATION,
	);
	return {
		...definition,
		name: "powershell",
		label: "powershell",
		async execute(...args: Parameters<typeof definition.execute>) {
			const prepared = preparePowerShellInput(args[1]);
			// The internal local adapter is not evidence of a supported owner.
			if (typeof prepared === "object" && prepared !== null && prepared.action === undefined)
				validateBashWait(prepared.wait, !!options.operations || !!options.taskOwner, "powershell");
			return definition.execute(args[0], prepared, args[2], args[3], args[4]);
		},
		description:
			'Execute a PowerShell command or observe a command that continued in the background with only action: "wait", id, and optional budgetMs. A command runs until it exits or is stopped unless timeout sets a deadline in seconds. wait: { kind: "background" } returns as soon as the command starts and wait: { kind: "foreground", budgetMs } caps the first wait; neither stops the command. A background command can run indefinitely, such as a dev server; stop it with kill. Owner-bound commands automatically yield after 10s by default without stopping execution. Unbound commands wait for completion; background and existing-task waits require a task owner.' +
			(options.shellStartup
				? " Commands get the aliases, functions and PATH from the user's PowerShell profile (unless the user turned that off), as in the user's own terminal."
				: ""),
		promptSnippet: powershellToolSystemPromptContribution.snippet,
		promptGuidelines:
			options.exposeSessionEnvironment === false
				? undefined
				: [...powershellToolSystemPromptContribution.guidelines],
	};
}
export function createPowerShellTool(cwd: string, options?: PowerShellToolOptions) {
	return wrapToolDefinition(createPowerShellToolDefinition(cwd, options));
}
export type PowerShellSpawnContext = BashSpawnContext;
export type PowerShellSpawnHook = BashSpawnHook;
