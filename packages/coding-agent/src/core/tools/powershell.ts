import { win32 } from "node:path";
import { APP_NAME, getEnvValue } from "../../config.js";
import { createChildProcessEnvironment, waitForChildProcess } from "../../utils/child-process.ts";
import { getPowerShellConfigAsync, getShellEnvAsync, spawnShellProcess } from "../../utils/shell.ts";
import { withoutAtomicCredentials } from "../shell-environment-policy.ts";
import { powerShellQuote } from "../shell-startup/definitions.ts";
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

/** What runs first: no progress records, UTF-8 output, and PowerShell 7's own output as plain text. */
const SCRIPT_PREFIX =
	"$ProgressPreference = 'SilentlyContinue'; try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}; if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }";

/** How the script ends: Windows PowerShell treats a native command's stderr as a failure, which `exit 0` undoes. */
const WINDOWS_POWERSHELL_EXIT =
	'if ($__atomicOk) { exit 0 }; if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }; exit 1';
const POWERSHELL_EXIT = "if (-not $__atomicOk) { exit 1 }";

/** `text` as a PowerShell expression on one line, whatever lines `text` has. */
function oneLineText(text: string): string {
	return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${Buffer.from(text, "utf8").toString("base64")}'))`;
}

/**
 * The script PowerShell runs for `command`, whose own text starts at `commandStart` after the lines Atomic added.
 *
 * The command runs as a script block of its own text, so an error's line numbers count from the command's first line.
 * Everything Atomic runs is on the script's first line, which PowerShell 7 never shows in an error: an error it places
 * there, such as one a command of named blocks writes, names no line of Atomic's own. The command's last statement's
 * success decides the exit code, as when PowerShell runs the command by itself. A parse error stops it before anything
 * in it runs.
 */
function powerShellScript(
	shell: string,
	command: string,
	commandStart: number | undefined,
	termRestore: string | undefined,
): string {
	const windowsPowerShell = win32.basename(shell).toLowerCase() === "powershell.exe";
	const setup = commandStart === undefined ? "" : command.slice(0, commandStart);
	const own = commandStart === undefined ? command : command.slice(commandStart);
	// Windows PowerShell shows a thrown parse error at the throw; its message already says where in the command, and the
	// script then exits 1 without running anything.
	const parseFailure = windowsPowerShell
		? "$Host.UI.WriteErrorLine([System.Management.Automation.ParseException]::new($__atomicErrors).Message); return"
		: "throw [System.Management.Automation.ParseException]::new($__atomicErrors)";
	return [
		SCRIPT_PREFIX,
		...(termRestore === undefined ? [] : [termRestore]),
		...(setup === "" ? [] : [`. ([ScriptBlock]::Create(${oneLineText(setup)}))`]),
		`$__atomicOk = $true; $__atomicText = ${oneLineText(own)}`,
		// Which script block runs, and how, decided in a scope of its own without strict mode, which a setup line may turn
		// on: a block the command lacks reads as nothing there, as CleanBlock does before PowerShell 7.3.
		"$__atomicRun = & { Set-StrictMode -Off; $__atomicErrors = $null; " +
			// The command by itself first: a line that records the last statement's success would complete an unfinished one.
			"$ast = [System.Management.Automation.Language.Parser]::ParseInput($__atomicText, [ref]$null, [ref]$__atomicErrors); " +
			`if ($__atomicErrors.Count) { ${parseFailure} }; ` +
			"if ($ast.EndBlock.Unnamed -and -not ($ast.BeginBlock -or $ast.ProcessBlock -or $ast.DynamicParamBlock)) { " +
			'[ScriptBlock]::Create($__atomicText + "`n`$__atomicOk = `$?"); $true } ' +
			// No statement can follow named blocks (`begin`, `process`, `end`), and Invoke-Command runs only a script block
			// without them: the success is recorded at the end of the last of them that runs (`clean`, since PowerShell 7.3,
			// runs after `end`), and the command is dot-sourced.
			"elseif ($last = ($ast.CleanBlock, $ast.EndBlock, $ast.ProcessBlock, $ast.BeginBlock -ne $null)[0]) { " +
			'[ScriptBlock]::Create($__atomicText.Insert($last.Extent.EndOffset - 1, "`n`$__atomicOk = `$?`n")); $false } ' +
			"else { $ast.GetScriptBlock(); $false } }",
		"if ($null -eq $__atomicRun) { exit 1 }",
		"if ($__atomicRun[1]) { Invoke-Command -NoNewScope -ScriptBlock $__atomicRun[0] } else { . $__atomicRun[0] }",
		windowsPowerShell ? WINDOWS_POWERSHELL_EXIT : POWERSHELL_EXIT,
	].join("; ");
}

/**
 * A plain-text launch: `TERM=dumb` while PowerShell 7 starts, so its error view has no colour codes (it ignores
 * `OutputRendering` for errors), and the user's own `TERM` back before the command runs.
 */
function plainTextLaunch(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; termRestore: string } {
	const key = Object.keys(env).find((name) => name.toUpperCase() === "TERM");
	const term = key === undefined ? undefined : env[key];
	const launch = { ...env };
	if (key !== undefined) delete launch[key];
	launch.TERM = "dumb";
	return {
		env: launch,
		termRestore:
			term === undefined ? "Remove-Item Env:TERM -ErrorAction Ignore" : `$env:TERM = ${powerShellQuote(term)}`,
	};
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
			const pty = !!options.pty && getEnvValue(`${APP_NAME.toUpperCase()}_NO_PTY`) !== "1";
			// A terminal keeps PowerShell's colours: Atomic strips them from what a PTY command returns.
			const shellEnv = pty ? options.env : (options.env ?? (await getShellEnvAsync()));
			const launch = shellEnv === undefined || pty ? undefined : plainTextLaunch(shellEnv);
			const script = powerShellScript(shell, command, options.commandStart, launch?.termRestore);
			if (binding?.taskOwner || pty) {
				// EncodedCommand avoids native argument parsing differences between PowerShell 5 and 7.
				const encoded = Buffer.from(script, "utf16le").toString("base64");
				const execution = {
					...options,
					...(launch === undefined ? {} : { env: launch.env }),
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
			if (options.signal?.aborted) throw new Error("aborted");
			const shellProcess = await spawnShellProcess(shell, [...args, script], {
				cwd,
				env: withoutAtomicCredentials(createChildProcessEnvironment(undefined, launch?.env ?? shellEnv)),
				stdin: "pipe",
				...(options.signal === undefined ? {} : { signal: options.signal }),
			}).catch((error: unknown) => {
				if (options.signal?.aborted) throw new Error("aborted");
				throw error;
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
