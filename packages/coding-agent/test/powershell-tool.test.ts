import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, expect, test, vi } from "vitest";
import { APP_NAME } from "../src/config.ts";
import { AgentTaskHost } from "../src/core/tasks/agent-adapter.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import type * as BashPtyNative from "../src/core/tools/bash-pty-native.js";
import { allToolNames, getDefaultToolNames } from "../src/core/tools/index.ts";
import {
	createLocalPowerShellOperations,
	createPowerShellTool,
	createPowerShellToolDefinition,
} from "../src/core/tools/powershell.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import type * as Shell from "../src/utils/shell.ts";
import { getPowerShellConfig, isPowerShellAvailable, POWERSHELL_ARGS } from "../src/utils/shell.ts";

const REAL_POWERSHELL_EXIT_CODES_TIMEOUT_MS = 120_000;
const REAL_POWERSHELL_PROGRESS_WAIT_MS = 60_000;
/** Windows PowerShell's exit for a native command whose stderr it counted as a failure, though it exited 0. */
const NATIVE_STDERR_EXIT =
	/\$LASTEXITCODE -eq 0\) -and \("\$\(\$Error\[0\]\.FullyQualifiedErrorId\)" -like "NativeCommandError\*"\)\) \{ exit 0 \}/;

const { shellOverride, ptyCalls } = vi.hoisted(() => ({
	shellOverride: { path: undefined as string | undefined },
	ptyCalls: [] as Array<{
		command: string;
		shell: string | undefined;
		args: string[] | undefined;
		description?: string;
	}>,
}));

vi.mock("../src/utils/shell.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof Shell>();
	return {
		...actual,
		getPowerShellConfig: () =>
			shellOverride.path
				? { shell: shellOverride.path, args: [...actual.POWERSHELL_ARGS] }
				: actual.getPowerShellConfig(),
		getPowerShellConfigAsync: async () =>
			shellOverride.path
				? { shell: shellOverride.path, args: [...actual.POWERSHELL_ARGS] }
				: actual.getPowerShellConfigAsync(),
	};
});

vi.mock("../src/core/tools/bash-pty-native.js", async (importOriginal) => {
	const actual = await importOriginal<typeof BashPtyNative>();
	return {
		...actual,
		executeNativePty: async (
			command: string,
			_cwd: string,
			options: { shellConfig?: { shell: string; args: string[] }; commandDescription?: string },
		) => {
			ptyCalls.push({
				command,
				shell: options.shellConfig?.shell,
				args: options.shellConfig?.args,
				description: options.commandDescription,
			});
			return { exitCode: 0 };
		},
	};
});

afterEach(() => {
	shellOverride.path = undefined;
	ptyCalls.length = 0;
	vi.unstubAllEnvs();
});

const passthroughTheme = { fg: (_name: string, text: string) => text, bold: (text: string) => text } as never;

function renderedCall(definition: { renderCall?: (...args: never[]) => { render(width: number): string[] } }): string {
	const context = { cwd: process.cwd(), state: {}, executionStarted: false } as never;
	return (
		definition
			.renderCall?.({ command: "Get-ChildItem" } as never, passthroughTheme, context)
			.render(80)
			.join("\n") ?? ""
	);
}

// Upstream 80e62761f7 gives each shell tool its own transcript prompt
// (`powershellToolConfig.prompt = "PS>"`); bash keeps `$`.
test("renders PowerShell calls with a PowerShell prompt, not the bash prompt", () => {
	initTheme("dark");
	const powershell = stripVTControlCharacters(renderedCall(createPowerShellToolDefinition(process.cwd())));
	const bash = stripVTControlCharacters(renderedCall(createBashToolDefinition(process.cwd())));

	expect(powershell).toContain("PowerShell(Get-ChildItem)");
	expect(powershell).not.toContain("$ Get-ChildItem");
	expect(bash).toContain("Bash(Get-ChildItem)");
});

test("powershell is always a known tool name, on every platform", () => {
	// The name universe is platform-independent, so a shared settings.json that
	// lists `powershell` is never rejected as unknown on a non-Windows host.
	expect(allToolNames.has("powershell")).toBe(true);
});

test("powershell is a startup default only when an executable resolves", () => {
	expect(getDefaultToolNames({ powerShellAvailable: true })).toContain("powershell");
	expect(getDefaultToolNames({ powerShellAvailable: false })).not.toContain("powershell");
});

test("the resolved default set follows the host probe", () => {
	expect(getDefaultToolNames()).toEqual(getDefaultToolNames({ powerShellAvailable: isPowerShellAvailable() }));
});

test("uses process-local execution policy bypass", () => {
	expect(POWERSHELL_ARGS).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
});

test("saves truncated PowerShell output with the PowerShell temp-file prefix", async () => {
	const tool = createPowerShellTool(process.cwd(), {
		operations: {
			exec: async (_command, _cwd, { onData }) => {
				onData(Buffer.from("x".repeat(60 * 1024), "utf8"), "stdout");
				return { exitCode: 0 };
			},
		},
	});

	const result = await tool.execute("powershell-prefix-test", { command: "Write-Output big" });
	const fullOutputPath = result.details?.fullOutputPath;
	expect(fullOutputPath).toBeDefined();
	const filename = basename(fullOutputPath!);
	expect(filename.startsWith(`${APP_NAME}-powershell`)).toBe(true);
	expect(filename.startsWith(`${APP_NAME}-bash`)).toBe(false);
});

test.skipIf(process.platform !== "win32")("executes PowerShell commands with UTF-8 output", async () => {
	const config = getPowerShellConfig();
	expect(config.args).toEqual(POWERSHELL_ARGS);

	const tool = createPowerShellTool(process.cwd());
	const result = await tool.execute("powershell-test", {
		command: "Write-Output 'héllo €'; Get-ExecutionPolicy -Scope Process",
	});
	const output = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
	expect(output).toContain("héllo €");
	expect(output).toContain("Bypass");
});

test("pre-aborted signals reject without running a command", async () => {
	const ops = createLocalPowerShellOperations();
	const controller = new AbortController();
	controller.abort();
	await expect(
		ops.exec("Write-Output hi", process.cwd(), {
			onData: () => {},
			signal: controller.signal,
		}),
	).rejects.toThrow(/aborted|only available on Windows|No PowerShell executable found/);
});

test("abort settles promptly instead of waiting on descendant-held streams", async () => {
	if (!isPowerShellAvailable()) return;

	const ops = createLocalPowerShellOperations();
	const controller = new AbortController();
	const started = Date.now();
	const run = ops.exec("Start-Sleep -Seconds 20", process.cwd(), {
		onData: () => {},
		signal: controller.signal,
	});
	controller.abort();
	await expect(run).rejects.toThrow(/aborted/);
	expect(Date.now() - started).toBeLessThan(2000);
});

test("unbound PowerShell background observation refuses before executing, including PTY", async () => {
	for (const pty of [false, true]) {
		await expect(
			createLocalPowerShellOperations().exec("Write-Output must-not-run", process.cwd(), {
				pty,
				wait: { kind: "background" },
				onData: () => assert.fail("refused command produced output"),
			}),
		).rejects.toThrow(/supported task owner/);
	}
	let hooked = false;
	const tool = createPowerShellToolDefinition(process.cwd(), {
		spawnHook: (context) => {
			hooked = true;
			return context;
		},
	});
	await expect(
		tool.execute("unbound", { command: "Write-Output must-not-run", wait: { kind: "background" } }),
	).rejects.toThrow(/supported task owner/);
	assert.equal(hooked, false);
});

test("PowerShell validates direct observation and execution budgets", async () => {
	const operations = createLocalPowerShellOperations();
	await expect(
		operations.exec("Write-Output must-not-run", process.cwd(), {
			wait: { kind: "foreground", budgetMs: -1 },
			onData: () => {},
		}),
	).rejects.toThrow(/Invalid bash wait/);
	await expect(
		operations.exec("Write-Output must-not-run", process.cwd(), { timeout: -1, onData: () => {} }),
	).rejects.toThrow(/Invalid timeout/);
});

function findPowerShell(fileName: "powershell.exe" | "pwsh.exe"): string | undefined {
	if (process.platform !== "win32") return undefined;
	const candidates =
		fileName === "powershell.exe"
			? [win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", fileName)]
			: [win32.join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", fileName)];
	const configured = getPowerShellConfig().shell;
	if (win32.basename(configured).toLowerCase() === fileName) candidates.unshift(configured);
	return candidates.find((candidate) => existsSync(candidate));
}

const stderrExit0 = 'cmd /c "echo progress 1>&2 & exit 0"';
const stderrExit7 = 'cmd /c "echo progress 1>&2 & exit 7"';
const exitCodeCases: Array<[command: string, exitCode: number]> = [
	[`${stderrExit0} 2>&1 | Select-Object -Last 3`, 0],
	[`${stderrExit0} 2>&1`, 0],
	[`${stderrExit0} 2>$null`, 0],
	[`$output = ${stderrExit0} 2>&1`, 0],
	[stderrExit0, 0],
	[`Get-Item C:\\atomic-missing-4610; ${stderrExit0} 2>&1`, 0],
	[`${stderrExit7} 2>&1 | Select-Object -Last 3`, 1],
	[stderrExit7, 1],
	['cmd /c "exit 3"', 1],
	["Get-Item C:\\atomic-missing-4610", 1],
	[`${stderrExit0} 2>&1; Get-Item C:\\atomic-missing-4610`, 1],
	['Write-Error "failed"', 1],
	['throw "failed"', 1],
	[`${stderrExit7}; Write-Output done`, 0],
	["Write-Output done # comment", 0],
	[`Set-StrictMode -Version Latest; ${stderrExit0} 2>&1`, 0],
	["exit 5", 5],
];
const unfinishedCommands = [
	"Write-Output done `",
	"Get-ChildItem |",
	"$true -and",
	"Write-Output a,",
	"$x =",
	"Write-Output (1 +",
	'Write-Output "unclosed',
	"if ($true) {",
].map((statement) => `Write-Output ("atomic-" + "ran"); ${statement}`);

test.runIf(process.platform === "win32")("Windows PowerShell 5.1 is installed for exit-code coverage", () => {
	expect(findPowerShell("powershell.exe")).toBeDefined();
});

for (const fileName of ["powershell.exe", "pwsh.exe"] as const) {
	const shellPath = findPowerShell(fileName);
	test.skipIf(!shellPath)(
		`reports PowerShell 7 exit codes with ${fileName} (#4610)`,
		async () => {
			shellOverride.path = shellPath;
			const operations = createLocalPowerShellOperations();
			const results: Array<[string, number | null]> = [];
			for (const [command] of exitCodeCases) {
				const { exitCode } = await operations.exec(command, process.cwd(), { onData: () => {} });
				results.push([command, exitCode]);
			}
			expect(results).toEqual(exitCodeCases);

			const unfinishedResults: Array<[string, number | null, boolean]> = [];
			for (const command of unfinishedCommands) {
				let output = "";
				const { exitCode } = await operations.exec(command, process.cwd(), {
					onData: (data) => {
						output += data.toString();
					},
				});
				unfinishedResults.push([command, exitCode, output.includes("atomic-ran")]);
			}
			expect(unfinishedResults).toEqual(unfinishedCommands.map((command) => [command, 1, false]));
		},
		REAL_POWERSHELL_EXIT_CODES_TIMEOUT_MS,
	);
}

for (const fileName of ["powershell.exe", "pwsh.exe"] as const) {
	const shellPath = findPowerShell(fileName);
	test.skipIf(!shellPath)(`keeps progress records out of ${fileName} task results (#7007)`, async () => {
		shellOverride.path = shellPath;
		const owner = new AgentTaskHost({
			scope: { kind: "session", sessionId: crypto.randomUUID() },
			authorizeLaunch() {},
		});
		try {
			const result = await createPowerShellToolDefinition(process.cwd(), {
				taskOwner: owner.ownerBinding,
			}).execute("progress", {
				command: "Write-Progress -Activity 'atomic progress' -Status working; Write-Output 'atomic-done'",
				wait: { kind: "foreground", budgetMs: REAL_POWERSHELL_PROGRESS_WAIT_MS },
			});
			const output = resultText(result);
			expect(result.isError).toBeUndefined();
			expect(output).toContain("atomic-done");
			expect(output).not.toContain("#< CLIXML");
		} finally {
			await owner.close("session-close");
		}
	});

	test.skipIf(!shellPath)(`shows ${fileName} errors and warnings as text in results and waits (#7007)`, async () => {
		shellOverride.path = shellPath;
		const owner = new AgentTaskHost({
			scope: { kind: "session", sessionId: crypto.randomUUID() },
			authorizeLaunch() {},
		});
		try {
			const tool = createPowerShellToolDefinition(process.cwd(), { taskOwner: owner.ownerBinding });
			const command = "Write-Warning 'careful'; Write-Output 'atomic-after'; Write-Error 'atomic-boom'";
			const foreground = await tool.execute("errors", {
				command,
				wait: { kind: "foreground", budgetMs: REAL_POWERSHELL_PROGRESS_WAIT_MS },
			});
			const launched = await tool.execute("errors-background", { command, wait: { kind: "background" } });
			const id = launched.details?.observation?.taskId;
			assert.ok(id);
			const waited = await tool.execute("wait", { action: "wait", id, budgetMs: REAL_POWERSHELL_PROGRESS_WAIT_MS });
			expect([foreground.isError, waited.details?.exitCode]).toEqual([true, 1]);
			for (const output of [resultText(foreground), resultText(waited)]) {
				expect(output).toContain("WARNING: careful");
				expect(output).toContain("atomic-after");
				expect(output).toContain("atomic-boom");
				expect(output).not.toMatch(/#< CLIXML|<Objs|_x000D_/);
			}
		} finally {
			await owner.close("session-close");
		}
	});
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}

const fakeShells: string[] = [];

afterEach(() => {
	for (const root of fakeShells.splice(0)) rmSync(root, { force: true, recursive: true });
});

function installFakeShell(fileName: string): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-powershell-argv-"));
	fakeShells.push(root);
	mkdirSync(root, { recursive: true });
	const path = join(root, fileName);
	writeFileSync(path, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`);
	chmodSync(path, 0o755);
	return path;
}

async function spawnedScript(fileName: string, command: string): Promise<string> {
	shellOverride.path = installFakeShell(fileName);
	let output = "";
	const { exitCode } = await createLocalPowerShellOperations().exec(command, process.cwd(), {
		onData: (data) => {
			output += data.toString();
		},
	});
	expect(exitCode).toBe(0);
	const argv = JSON.parse(output) as string[];
	expect(argv.slice(0, -1)).toEqual([...POWERSHELL_ARGS]);
	return argv.at(-1) ?? "";
}

const posixOnly = process.platform === "win32";

const FAKE_CLIXML_WAIT_MS = 20_000;

test.skipIf(posixOnly)("decodes CLIXML errors and warnings in owned PowerShell results and waits (#7007)", async () => {
	const root = mkdtempSync(join(tmpdir(), "atomic-powershell-clixml-"));
	fakeShells.push(root);
	shellOverride.path = join(root, "powershell.exe");
	const merged =
		'#< CLIXML\r\natomic-after\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="warning">careful</S><S S="Error">atomic-boom_x000D__x000A_</S></Objs>';
	writeFileSync(
		shellOverride.path,
		`#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(merged)});\nprocess.exitCode = 1;\n`,
	);
	chmodSync(shellOverride.path, 0o755);
	const owner = new AgentTaskHost({
		scope: { kind: "session", sessionId: crypto.randomUUID() },
		authorizeLaunch() {},
	});
	try {
		const tool = createPowerShellToolDefinition(process.cwd(), { taskOwner: owner.ownerBinding });
		const foreground = await tool.execute("clixml", {
			command: "Write-Error atomic-boom",
			wait: { kind: "foreground", budgetMs: FAKE_CLIXML_WAIT_MS },
		});
		const launched = await tool.execute("clixml-background", {
			command: "Write-Error atomic-boom",
			wait: { kind: "background" },
		});
		const id = launched.details?.observation?.taskId;
		assert.ok(id);
		const waited = await tool.execute("wait", { action: "wait", id, budgetMs: FAKE_CLIXML_WAIT_MS });
		expect([resultText(foreground), resultText(waited)]).toEqual([
			"atomic-after\r\nWARNING: careful\r\natomic-boom\r\n\n\nCommand exited with code 1",
			`atomic-after\r\nWARNING: careful\r\natomic-boom\r\n\n\nTask ${id} exited with code 1.`,
		]);
	} finally {
		await owner.close("session-close");
	}
});

test.skipIf(posixOnly)("only powershell.exe scripts undo a native command's stderr failure (#4610)", async () => {
	const scripts = [
		await spawnedScript("powershell.exe", "git push 2>&1"),
		await spawnedScript("PowerShell.EXE", "Write-Output hi"),
		await spawnedScript("pwsh.exe", "git push 2>&1"),
	];

	expect(scripts.map((script) => NATIVE_STDERR_EXIT.test(script))).toEqual([true, true, false]);
	expect(scripts[0]).toContain("'git push 2>&1\n$__atomicOk = $?'");
});

test.skipIf(posixOnly)(
	"records the last statement's success only after a command that doesn't end in a backtick (#4610)",
	async () => {
		expect(await spawnedScript("powershell.exe", "Write-Output done `")).toContain(
			"ParseInput('Write-Output done `', ",
		);
		expect(await spawnedScript("powershell.exe", "Write-Output `a")).toContain(
			"ParseInput('Write-Output `a\n$__atomicOk = $?', ",
		);
	},
);

test.skipIf(posixOnly)("a command's own text starts where Atomic's added lines end", async () => {
	shellOverride.path = installFakeShell("pwsh.exe");
	let output = "";
	await createLocalPowerShellOperations().exec("$set = 1\nWrite-Output 'it''s'", process.cwd(), {
		onData: (data) => {
			output += data.toString();
		},
		commandStart: "$set = 1\n".length,
	});
	const script = (JSON.parse(output) as string[]).at(-1) ?? "";

	expect(script).toContain("\n$set = 1\n$__atomicOk = $true; ");
	expect(script).toContain("ParseInput('Write-Output ''it''''s''\n$__atomicOk = $?', ");
});

test("encoded PowerShell commands carry the native stderr exit for powershell.exe only (#4610)", async () => {
	for (const [fileName, carriesIt] of [
		["powershell.exe", true],
		["pwsh.exe", false],
	] as const) {
		vi.stubEnv("PI_NO_PTY", "");
		vi.stubEnv("ATOMIC_NO_PTY", "");
		shellOverride.path = join("C:\\tools", fileName);
		ptyCalls.length = 0;
		await createLocalPowerShellOperations().exec("git push 2>&1", process.cwd(), { onData: () => {}, pty: true });
		expect(ptyCalls).toHaveLength(1);
		const call = ptyCalls[0];
		expect(call.args?.at(-1)).toBe("-EncodedCommand");
		const script = Buffer.from(call.command, "base64").toString("utf16le");
		expect(NATIVE_STDERR_EXIT.test(script)).toBe(carriesIt);
		expect(script).toContain("'git push 2>&1\n$__atomicOk = $?'");
		expect(call.description).toBe("git push 2>&1");
	}
});

test("silences progress records before anything else runs, for powershell.exe and pwsh.exe (#7007)", async () => {
	vi.stubEnv("PI_NO_PTY", "");
	vi.stubEnv("ATOMIC_NO_PTY", "");
	const scripts: Array<[string, string | undefined]> = [];
	for (const fileName of ["powershell.exe", "pwsh.exe"]) {
		shellOverride.path = join("C:\\tools", fileName);
		ptyCalls.length = 0;
		await createLocalPowerShellOperations().exec("Invoke-WebRequest https://example.com", process.cwd(), {
			onData: () => {},
			pty: true,
		});
		const script = Buffer.from(ptyCalls[0].command, "base64").toString("utf16le");
		expect(script.indexOf("Invoke-WebRequest")).toBeGreaterThan(script.indexOf("\n"));
		scripts.push([fileName, script.split("; ")[0]]);
	}
	expect(scripts).toEqual([
		["powershell.exe", "$ProgressPreference = 'SilentlyContinue'"],
		["pwsh.exe", "$ProgressPreference = 'SilentlyContinue'"],
	]);
});

test("ATOMIC_NO_PTY=0 overrides PI_NO_PTY=1 for PowerShell PTY execution", async () => {
	vi.stubEnv("PI_NO_PTY", "1");
	vi.stubEnv("ATOMIC_NO_PTY", "0");
	shellOverride.path = join("C:\\tools", "pwsh.exe");
	ptyCalls.length = 0;
	await createLocalPowerShellOperations().exec("Write-Output ok", process.cwd(), { onData: () => {}, pty: true });
	expect(ptyCalls).toHaveLength(1);
});
