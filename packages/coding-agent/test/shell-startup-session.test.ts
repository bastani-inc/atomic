import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import { resolveSessionTempDirPath } from "../src/core/tools/session-temp-dir.ts";
import { createHarness, type Harness } from "./suite/harness.js";

let sandbox: string;
let home: string;
let bin: string;
let saved: { HOME?: string; SHELL?: string; PATH?: string };
let harness: Harness | undefined;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-startup-session-")));
	home = join(sandbox, "home");
	bin = join(sandbox, "bin");
	mkdirSync(home);
	mkdirSync(bin);
	saved = { HOME: process.env.HOME, SHELL: process.env.SHELL, PATH: process.env.PATH };
	// The user's startup files are read from HOME by their login shell.
	process.env.HOME = home;
	process.env.SHELL = "/bin/bash";
	process.env.PATH = `${bin}:/usr/bin:/bin`;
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

function fakePython3(): void {
	// A name no system has: on macOS the login shell's path_helper puts /usr/bin, with its own python3, first.
	writeFileSync(join(bin, "test-python3"), '#!/bin/sh\necho "test-python3 read:"; cat\n');
	chmodSync(join(bin, "test-python3"), 0o755);
}

function bashTool(session: AgentSession) {
	const registered = session.agent.state.tools.find((item) => item.name === "bash");
	assert.ok(registered, "bash must be registered on the session");
	return registered;
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

const HEREDOC = "python - <<'PY'\nprint('hi')\nPY";

describe.runIf(process.platform !== "win32")("a session's commands and the user's shell startup files", () => {
	test("the model's bash tool and ! both run the report's python heredoc through ~/.bash_aliases", async () => {
		fakePython3();
		writeFileSync(join(home, ".bash_aliases"), "alias python=test-python3\n");
		bashrc("[ -f ~/.bash_aliases ] && . ~/.bash_aliases\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });

		const fromTool = await bashTool(harness.session).execute("heredoc", { command: HEREDOC });
		const fromUser = await harness.session.executeBash(HEREDOC);

		assert.equal(text(fromTool), "test-python3 read:\nprint('hi')\n");
		assert.equal(fromUser.exitCode, 0);
		assert.equal(fromUser.output, "test-python3 read:\nprint('hi')\n");
	});

	test("with loadShellStartupFiles off, commands run without the startup files", async () => {
		fakePython3();
		bashrc("alias testpy=test-python3\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: false } });

		const result = await harness.session.executeBash("type testpy >/dev/null 2>&1 && echo defined || echo missing");

		assert.equal(result.output, "missing\n");
	});

	test("a name the alias can't reach gets one line saying what it stands for", async () => {
		fakePython3();
		bashrc("alias testpy=test-python3\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });

		const result = await bashTool(harness.session).execute("launched", { command: "env testpy -V" });

		assert.match(
			text(result),
			/Command exited with code 127\n`testpy` is an alias for `test-python3` in your interactive shell; aliases expand only at the start of a command/,
		);
	});

	test("! adds the line about a name its command couldn't run to the output and its stream", async () => {
		fakePython3();
		bashrc("alias testpy=test-python3\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });
		const streamed: string[] = [];

		const result = await harness.session.executeBash("env testpy -V", (chunk, channel) => {
			if (channel === "stderr") streamed.push(chunk);
		});

		const line =
			"`testpy` is an alias for `test-python3` in your interactive shell; aliases expand only at the start of a command the shell reads, not after `sudo`, `xargs` or `timeout`, or in a new shell, so run `test-python3` there instead.";
		assert.equal(result.exitCode, 127);
		assert.ok(result.output.endsWith(`\n${line}\n`), result.output);
		assert.ok(streamed.includes(`${line}\n`), JSON.stringify(streamed));
	});

	test("! says once per session why its commands run without the startup files", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox, settings: { shellPath: "/bin/sh", loadShellStartupFiles: true } });
		const streamed: string[] = [];

		const first = await harness.session.executeBash("printf ok", (chunk, channel) => {
			if (channel === "stderr") streamed.push(chunk);
		});
		const second = await harness.session.executeBash("printf ok");

		const note =
			"Note: commands run without the aliases, functions and PATH from your shell's startup files because they run in sh, and Atomic loads startup files only for bash and zsh. To fix this, see https://docs.bastani.ai/shell-aliases#troubleshooting.";
		assert.equal(first.output, `ok\n${note}\n`);
		assert.deepEqual(streamed, [`${note}\n`]);
		assert.equal(second.output, "ok");
	});

	const SH_NOTE =
		"Note: commands run without the aliases, functions and PATH from your shell's startup files because they run in sh, and Atomic loads startup files only for bash and zsh. To fix this, see https://docs.bastani.ai/shell-aliases#troubleshooting.";

	test("! gives a command with no output just the note, with no stream to write to", async () => {
		harness = await createHarness({ cwd: sandbox, settings: { shellPath: "/bin/sh", loadShellStartupFiles: true } });

		const result = await harness.session.executeBash("true");

		assert.equal(result.output, `${SH_NOTE}\n`);
	});

	test("! cancelled before its command starts still shows the note, and the next command doesn't", async () => {
		harness = await createHarness({ cwd: sandbox, settings: { shellPath: "/bin/sh", loadShellStartupFiles: true } });

		const pending = harness.session.executeBash("echo never");
		harness.session.abortBash();
		const cancelled = await pending;
		const next = harness.session.executeBash("echo never");
		harness.session.abortBash();

		assert.equal(cancelled.cancelled, true);
		assert.equal(cancelled.output, `${SH_NOTE}\n`);
		assert.equal((await next).output, "");
	});

	test("! gives a failing command its note when the startup files were skipped or failed to load", async () => {
		harness = await createHarness({ cwd: sandbox, settings: { shellPath: "/bin/sh", loadShellStartupFiles: true } });

		const skipped = await harness.session.executeBash("exit 3");

		assert.equal(skipped.exitCode, 3);
		assert.equal(skipped.output, `${SH_NOTE}\n`);
		await harness.session.dispose();
		harness.cleanup();
		bashrc("exit\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });

		const failed = await harness.session.executeBash("exit 3");

		assert.equal(failed.exitCode, 3);
		assert.match(failed.output, /^Note: commands run without .* because bash exited while starting\./);
	});

	test("! puts the note on the line after output that ends its own line", async () => {
		harness = await createHarness({ cwd: sandbox, settings: { shellPath: "/bin/sh", loadShellStartupFiles: true } });

		const result = await harness.session.executeBash("echo ok");

		assert.equal(result.output, `ok\n${SH_NOTE}\n`);
	});

	test("! gives the line about a missing name and the note about skipped aliases each a line", async () => {
		fakePython3();
		bashrc("alias rm='rm -i'\nalias testpy=test-python3\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });
		const streamed: string[] = [];

		const result = await harness.session.executeBash("env testpy", (chunk, channel) => {
			if (channel === "stderr") streamed.push(chunk);
		});

		const line =
			"`testpy` is an alias for `test-python3` in your interactive shell; aliases expand only at the start of a command the shell reads, not after `sudo`, `xargs` or `timeout`, or in a new shell, so run `test-python3` there instead.";
		const note =
			"Note: Atomic skipped these aliases from your bash startup files because they would prompt and commands can't answer: rm='rm -i'.";
		// env's own words differ between systems; Atomic's two lines follow them, each on its own line.
		assert.ok(result.output.endsWith(`\n${line}\n${note}\n`), result.output);
		assert.equal(streamed.at(-1), `${line}\n${note}\n`);
	});

	test("! runs the startup files' definitions, then the configured prefix, then the command", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({
			cwd: sandbox,
			settings: { loadShellStartupFiles: true, shellCommandPrefix: "FROM_PREFIX=yes" },
		});

		const result = await harness.session.executeBash('hi; echo "$FROM_PREFIX"');

		assert.equal(result.output, "hi\nyes\n");
	});

	test("! with operations of its own runs the command as given, without the startup files", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });
		const commands: string[] = [];

		const result = await harness.session.executeBash("hi", undefined, {
			operations: {
				exec: async (command) => {
					commands.push(command);
					return { exitCode: 1 };
				},
			},
		});

		assert.deepEqual(commands, ["hi"]);
		assert.equal(result.exitCode, 1);
		assert.equal(result.output, "");
	});

	test("what a startup file prints reaches neither the result nor the session's history", async () => {
		bashrc("echo SECRET-MARKER-$((6*7))\necho SECRET-MARKER-err >&2\nalias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });

		const fromTool = await bashTool(harness.session).execute("hi", { command: "hi" });
		const fromUser = await harness.session.executeBash("hi");

		assert.equal(text(fromTool), "hi\n");
		assert.equal(fromUser.output, "hi\n");
		assert.doesNotMatch(JSON.stringify(harness.sessionManager.getEntries()), /SECRET-MARKER/);
	});

	test("startup files can tell they run for this session: they see its ATOMIC_SESSION_ID", async () => {
		// Expanded as the startup file runs, so the alias holds what the user's shell saw then.
		bashrc('alias sid="echo $ATOMIC_SESSION_ID"\n');
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });

		const result = await harness.session.executeBash("sid");

		assert.equal(result.output, `${harness.sessionManager.getSessionId()}\n`);
	});

	test("each session keeps its copies in its own temp folder, though another session started after it", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });
		const later = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: false } });
		try {
			await harness.session.executeBash("hi");
			const copies = (sessionId: string) => {
				const dir = resolveSessionTempDirPath(sessionId);
				return existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith("shell-startup")) : [];
			};

			assert.ok(copies(harness.sessionManager.getSessionId()).length > 0);
			assert.deepEqual(copies(later.sessionManager.getSessionId()), []);
		} finally {
			await later.session.dispose();
			later.cleanup();
		}
	});

	test("closing the session deletes its copies of the startup files", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });
		await harness.session.executeBash("hi");
		const sessionDir = resolveSessionTempDirPath(harness.sessionManager.getSessionId());
		const copies = () => readdirSync(sessionDir).filter((name) => name.startsWith("shell-startup"));

		assert.ok(copies().length > 0);
		await harness.session.dispose();
		assert.deepEqual(copies(), []);
	});
});
