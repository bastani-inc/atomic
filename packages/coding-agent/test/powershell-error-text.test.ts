import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, win32 } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createLocalPowerShellOperations, createPowerShellToolDefinition } from "../src/core/tools/powershell.ts";
import type * as Shell from "../src/utils/shell.ts";

const { chosen } = vi.hoisted(() => ({ chosen: { path: "" } }));

vi.mock("../src/utils/shell.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof Shell>();
	return {
		...actual,
		getPowerShellConfigAsync: async () => ({ shell: chosen.path, args: [...actual.POWERSHELL_ARGS] }),
	};
});

/** The PowerShell editions installed here: both on Windows, and elsewhere the pwsh ATOMIC_TEST_PWSH names. */
function installedPowerShells(): string[] {
	const candidates =
		process.platform === "win32"
			? [
					win32.join(
						process.env.SystemRoot ?? "C:\\Windows",
						"System32",
						"WindowsPowerShell",
						"v1.0",
						"powershell.exe",
					),
					win32.join(process.env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
				]
			: process.env.ATOMIC_TEST_PWSH
				? [process.env.ATOMIC_TEST_PWSH]
				: [];
	return candidates.filter((path) => existsSync(path));
}

const shells = installedPowerShells();
const missing = join(tmpdir(), "atomic-missing-powershell-error-text");

async function run(command: string, commandStart?: number): Promise<{ output: string; exitCode: number | null }> {
	let output = "";
	const { exitCode } = await createLocalPowerShellOperations().exec(command, process.cwd(), {
		onData: (data) => {
			output += data.toString();
		},
		...(commandStart === undefined ? {} : { commandStart }),
	});
	return { output: output.replaceAll("\r\n", "\n"), exitCode };
}

describe.runIf(shells.length > 0).each(shells.length > 0 ? shells : ["pwsh"])("PowerShell error text (%s)", (shell) => {
	const windowsPowerShell = basename(shell).toLowerCase() === "powershell.exe";
	// Windows PowerShell shows "At line:N", PowerShell 7 a "Line | N" frame for an error past the first line.
	const secondLine = windowsPowerShell ? /At line:2 char:1/ : /Line \|\n\s+2 \|\s+Get-Item/;

	test("an error is plain text and counts lines from the command's own first line", async () => {
		chosen.path = shell;
		const command = `Write-Output first\nGet-Item '${missing}'`;
		const setup = "$fromSetup = 'set'\n";

		const results = [await run(command), await run(`${setup}${command}`, setup.length)];

		for (const result of results) {
			expect(result.exitCode).toBe(1);
			expect(result.output).toMatch(/^first\n/);
			expect(result.output).toMatch(secondLine);
			expect(result.output).not.toContain("\x1b[");
		}
	}, 60_000);

	test("through the powershell tool, the lines that load the profile don't count", async () => {
		chosen.path = shell;
		const tool = createPowerShellToolDefinition(process.cwd(), {
			shellStartup: async () => ({
				prefix: "$fromProfile = 'loaded'",
				applyEnvironment: () => {},
				explain: async () => [],
			}),
		});

		const result = await tool.execute("plain-errors", {
			command: `Write-Output $fromProfile\nGet-Item '${missing}'`,
		});
		const text = result.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("")
			.replaceAll("\r\n", "\n");

		expect(text).toMatch(/^loaded\n/);
		expect(text).toMatch(secondLine);
		expect(text).not.toContain("\x1b[");
	}, 60_000);

	test("an error on the command's first line names no line of Atomic's own", async () => {
		chosen.path = shell;

		const { output, exitCode } = await run("atomic-no-such-command-f3");

		expect(exitCode).toBe(1);
		expect(output).toContain("atomic-no-such-command-f3");
		expect(output).not.toContain("\x1b[");
		expect(output).not.toMatch(/ProgressPreference|__atomic|ScriptBlock|Invoke-Command/);
		if (windowsPowerShell) expect(output).toMatch(/At line:1 char:1/);
		else expect(output).not.toMatch(/Line \|/);
	}, 60_000);

	// Windows PowerShell's error view shows where a named-block command was started, which is Atomic's own line.
	test.runIf(!windowsPowerShell)(
		"an error a named-block command writes names no line of Atomic's own",
		async () => {
			chosen.path = shell;
			const setup = "$fromSetup = 'set'\nfunction Get-FromSetup { 'from setup' }\n";

			const { output, exitCode } = await run(
				`${setup}begin { Get-FromSetup } end { Write-Error 'late' }`,
				setup.length,
			);

			expect(exitCode).toBe(1);
			expect(output).toMatch(/^from setup\n/);
			expect(output).toContain("Write-Error: late");
			expect(output).not.toMatch(/Line \||ProgressPreference|__atomic|ScriptBlock|Invoke-Command/);
		},
		60_000,
	);

	test("a setup that turns on strict mode still runs the command, named blocks too", async () => {
		chosen.path = shell;
		const setup = "Set-StrictMode -Version Latest\n";

		const plain = await run(`${setup}Write-Output plain`, setup.length);
		const named = await run(`${setup}begin { 'start' }`, setup.length);

		expect([plain.exitCode, plain.output]).toEqual([0, "plain\n"]);
		expect([named.exitCode, named.output]).toEqual([0, "start\n"]);
	}, 60_000);

	test("a parse error points into the command, and nothing in it runs", async () => {
		chosen.path = shell;

		const { output, exitCode } = await run("Write-Output ran\nif (1 {");

		expect(exitCode).toBe(1);
		expect(output).not.toMatch(/^ran$/m);
		expect(output).toMatch(windowsPowerShell ? /At line:2 char:7/ : /Line \|\n\s+2 \|\s+if \(1 \{/);
		expect(output).not.toMatch(/ProgressPreference|__atomic|ScriptBlock|Invoke-Command/);
	}, 60_000);

	test.runIf(!windowsPowerShell)(
		"exit codes and output are those of the command run by itself",
		async () => {
			chosen.path = shell;
			const cases = [
				"'ok'",
				"Write-Error boom",
				"Write-Error boom; 'after'",
				`'a'\nGet-Item '${missing}'`,
				"throw 'x'",
				"exit 4",
				"$x = 5\n$x",
				"function f { 'f' }\nf",
				"'a'; return; 'b'",
				`$ErrorActionPreference = 'Stop'; Get-Item '${missing}'; 'not reached'`,
				`Get-Item '${missing}' 2>$null; 'after'`,
				"1/0",
				"@'\nhere\n'@",
				"'x' `\n| Write-Output",
				"Write-Output done # comment",
				// Named blocks, and a param block before the statements.
				"begin { 'start' } end { 'finish' }",
				"begin { 'start' } process { 'each' } end { Write-Error 'late' }",
				"begin { Write-Error 'first' }",
				"process { 'each'; Write-Error 'failed' }",
				"begin { 'start' } process { Write-Error 'failed' }",
				// A clean block, PowerShell 7.3 and later, runs last.
				"end { 'done' } clean { Write-Error 'cleanup failed' }",
				"end { Write-Error 'failed' } clean { 'cleaned' }",
				"param($x = 'default')\n$x",
				// Unfinished: nothing runs, as when PowerShell parses the command by itself.
				"Write-Output ran; Write-Output a,",
				"Write-Output ran; $x =",
				"Write-Output ran; Get-ChildItem |",
				"Write-Output ran; Write-Output done `",
			];
			const direct = (command: string) => {
				const result = spawnSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				});
				return [result.status, result.stdout.replaceAll("\r\n", "\n")];
			};
			const viaTool = async (command: string) => {
				let stdout = "";
				const { exitCode } = await createLocalPowerShellOperations().exec(command, process.cwd(), {
					onData: (data, channel) => {
						if (channel !== "stderr") stdout += data.toString();
					},
				});
				return [exitCode, stdout.replaceAll("\r\n", "\n")];
			};

			const results = [];
			for (const command of cases) results.push([command, ...(await viaTool(command))]);

			expect(results).toEqual(cases.map((command) => [command, ...direct(command)]));
		},
		120_000,
	);
});
