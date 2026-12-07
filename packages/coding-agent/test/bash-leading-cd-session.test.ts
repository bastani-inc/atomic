import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import type { ExtensionContext } from "../src/core/extensions/types.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import { createPowerShellToolDefinition } from "../src/core/tools/powershell.ts";
import type * as Shell from "../src/utils/shell.ts";
import { getPowerShellConfigAsync } from "../src/utils/shell.ts";
import { createHarness, type Harness } from "./suite/harness.js";

/** A PowerShell start can take more than the 10 s automatic yield on a busy runner; these checks need the finished output. */
const FINISHES = { kind: "foreground", budgetMs: 60_000 } as const;

// Elsewhere than Windows, the powershell tool runs the pwsh that ATOMIC_TEST_PWSH names.
const testPwsh = process.platform === "win32" ? undefined : process.env.ATOMIC_TEST_PWSH;
vi.mock("../src/utils/shell.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof Shell>();
	return {
		...actual,
		getPowerShellConfigAsync: async (...args: Parameters<typeof actual.getPowerShellConfigAsync>) =>
			process.platform !== "win32" && process.env.ATOMIC_TEST_PWSH
				? { shell: process.env.ATOMIC_TEST_PWSH, args: [...actual.POWERSHELL_ARGS] }
				: actual.getPowerShellConfigAsync(...args),
	};
});

let sandbox: string;
let home: string;
let saved: { HOME?: string; SHELL?: string; USERPROFILE?: string };
let harness: Harness | undefined;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "leading-cd-session-")));
	home = join(sandbox, "home");
	mkdirSync(home);
	mkdirSync(join(sandbox, "sub"));
	saved = { HOME: process.env.HOME, SHELL: process.env.SHELL, USERPROFILE: process.env.USERPROFILE };
	process.env.HOME = home;
	if (process.platform !== "win32") process.env.SHELL = "/bin/bash";
});

afterEach(async () => {
	await harness?.session.dispose();
	harness?.cleanup();
	harness = undefined;
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(sandbox, { recursive: true, force: true });
});

function bashrc(text: string): void {
	writeFileSync(join(home, ".bashrc"), text);
	writeFileSync(join(home, ".profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\n");
}

function sessionTool(session: AgentSession, name: "bash" | "powershell") {
	const registered = session.agent.state.tools.find((item) => item.name === name);
	assert.ok(registered, `${name} must be registered on the session`);
	return registered;
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

/** What bash prints for `command` run as written in the sandbox. */
function bashSays(command: string): string {
	const result = spawnSync("/bin/bash", ["-c", command], {
		cwd: sandbox,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return `${result.stdout}${result.stderr}`;
}

describe.runIf(process.platform !== "win32")("a session's bash tool and a leading cd to a missing folder", () => {
	test("bash reports the missing folder itself, and the command exits 1", async () => {
		bashrc("alias ll='ls -l'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });

		const output = text(await sessionTool(harness.session, "bash").execute("cd", { command: "cd missing && ls" }));

		assert.match(output, /cd: missing: No such file or directory/);
		assert.doesNotMatch(output, /Working directory does not exist/);
		assert.match(output, /Command exited with code 1$/);
		assert.match(bashSays("cd missing && ls"), /cd: missing: No such file or directory/);
	});

	test("with a cd function, the user's cd runs and reports the missing folder", async () => {
		bashrc('cd() { echo "user cd $1"; builtin cd "$@"; }\n');
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });

		const output = text(await sessionTool(harness.session, "bash").execute("cd", { command: "cd missing && ls" }));

		assert.match(output, /^user cd missing\n/);
		assert.match(output, /cd: missing: No such file or directory/);
		assert.match(output, /Command exited with code 1$/);
	});

	test("a folder that exists still starts the command there", async () => {
		bashrc("alias ll='ls -l'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });

		const output = text(await sessionTool(harness.session, "bash").execute("cd", { command: "cd sub && pwd" }));

		assert.equal(output, `${join(sandbox, "sub")}\n`);
	});
});

describe.runIf(process.platform === "win32")("a session's powershell tool and a leading cd to a missing folder", () => {
	test("PowerShell reports the missing folder itself", async () => {
		harness = await createHarness({ cwd: sandbox });
		const { shell } = await getPowerShellConfigAsync();
		// Windows PowerShell 5.1 has no `&&`.
		const pwsh = basename(shell).toLowerCase() === "pwsh.exe";
		const command = pwsh ? "cd missing && Get-ChildItem" : "cd missing; Get-ChildItem";

		const output = text(await sessionTool(harness.session, "powershell").execute("cd", { command, wait: FINISHES }));

		assert.match(output, /Cannot find path .*missing/);
		assert.doesNotMatch(output, /Working directory does not exist/);
		if (pwsh) assert.match(output, /Command exited with code 1$/);
	});
});

describe.runIf(process.platform === "win32" || testPwsh !== undefined)("the powershell tool's own operations", () => {
	test("a leading cd to a missing folder gets PowerShell's own error", async () => {
		const { shell } = await getPowerShellConfigAsync();
		const pwsh =
			basename(shell)
				.toLowerCase()
				.replace(/\.exe$/, "") === "pwsh";
		const command = pwsh ? "cd missing && Get-ChildItem" : "cd missing; Get-ChildItem";
		const tool = createPowerShellToolDefinition(sandbox);

		const output = text(
			await tool.execute("cd", { command, wait: FINISHES }, undefined, undefined, {} as ExtensionContext),
		);

		assert.match(output, /Cannot find path .*missing/);
		assert.doesNotMatch(output, /Working directory does not exist/);
	});
});

describe("operations that run commands elsewhere", () => {
	test("still get a leading cd's folder as the cwd, unchecked here", async () => {
		const ran = { command: "", cwd: "" };
		const tool = createBashToolDefinition(sandbox, {
			operations: {
				exec: async (command, cwd) => {
					ran.command = command;
					ran.cwd = cwd;
					return { exitCode: 0 };
				},
			},
		});

		await tool.execute("cd", { command: "cd missing && ls" }, undefined, undefined, {} as ExtensionContext);

		assert.deepEqual(ran, { command: "ls", cwd: join(sandbox, "missing") });
	});
});
