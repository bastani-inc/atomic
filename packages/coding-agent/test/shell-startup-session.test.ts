import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
		harness = await createHarness({ cwd: sandbox });

		const fromTool = await bashTool(harness.session).execute("heredoc", { command: HEREDOC });
		const fromUser = await harness.session.executeBash(HEREDOC);

		assert.equal(text(fromTool), "test-python3 read:\nprint('hi')\n");
		assert.equal(fromUser.exitCode, 0);
		assert.equal(fromUser.output, "test-python3 read:\nprint('hi')\n");
	});

	test("with loadShellStartupFiles off, commands run without the startup files", async () => {
		fakePython3();
		bashrc("alias python=test-python3\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: false } });

		const result = await harness.session.executeBash("type python >/dev/null 2>&1 && echo defined || echo missing");

		assert.equal(result.output, "missing\n");
	});

	test("a name the alias can't reach gets one line saying what it stands for", async () => {
		fakePython3();
		bashrc("alias python=test-python3\n");
		harness = await createHarness({ cwd: sandbox });

		const result = await bashTool(harness.session).execute("launched", { command: "env python -V" });

		assert.match(
			text(result),
			/Command exited with code 127\n`python` is an alias for `test-python3` in your interactive shell; aliases expand only at the start of a command/,
		);
	});

	test("what a startup file prints reaches neither the result nor the session's history", async () => {
		bashrc("echo SECRET-MARKER-$((6*7))\necho SECRET-MARKER-err >&2\nalias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox });

		const fromTool = await bashTool(harness.session).execute("hi", { command: "hi" });
		const fromUser = await harness.session.executeBash("hi");

		assert.equal(text(fromTool), "hi\n");
		assert.equal(fromUser.output, "hi\n");
		assert.doesNotMatch(JSON.stringify(harness.sessionManager.getEntries()), /SECRET-MARKER/);
	});

	test("closing the session deletes its copies of the startup files", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox });
		await harness.session.executeBash("hi");
		const sessionDir = resolveSessionTempDirPath(harness.sessionManager.getSessionId());
		const copies = () => readdirSync(sessionDir).filter((name) => name.startsWith("shell-startup"));

		assert.ok(copies().length > 0);
		await harness.session.dispose();
		assert.deepEqual(copies(), []);
	});
});
