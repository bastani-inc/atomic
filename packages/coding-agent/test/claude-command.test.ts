import assert from "node:assert/strict";
import { test } from "vitest";
import type { LoginTerminal } from "../src/cli/auth-terminal.js";
import { runClaudeCommand } from "../src/cli/claude-command.js";

function capture() {
	const lines: string[] = [];
	const errors: string[] = [];
	const opened: string[] = [];
	const terminal: LoginTerminal = {
		interactive: true,
		write: (line) => lines.push(line),
		error: (line) => errors.push(line),
		openUrl: (url) => opened.push(url),
		question: () => assert.fail("must not echo a pasted code"),
		secret: async () => "test-code",
	};
	return { terminal, lines, errors, opened };
}

const token = "test-only-bearer";
const setup = ["setup-token"];

test("setup-token opens browser approval, accepts hidden input and prints only one copy of the token", async () => {
	const { terminal, lines, errors, opened } = capture();
	const url = "https://claude.ai/oauth/authorize?state=test";
	const signal = new AbortController().signal;
	const code = await runClaudeCommand(
		setup,
		terminal,
		async (interaction) => {
			assert.equal(interaction.signal, signal);
			interaction.notify({ type: "auth_url", url });
			assert.equal(await interaction.prompt({ type: "manual_code", message: "Paste code" }), "test-code");
			return token;
		},
		signal,
	);
	assert.equal(code, 0);
	assert.deepEqual(opened, [url]);
	assert.deepEqual(errors, []);
	assert.equal(lines.at(-1), token);
	assert.equal(lines.join("\n").split(token).length, 2);
	assert.match(lines.join("\n"), /CLAUDE_CODE_OAUTH_TOKEN/);
});

test("help, invalid arguments, redirected output and pre-cancellation never request credentials", async () => {
	const { terminal, lines, errors } = capture();
	let calls = 0;
	const controller = new AbortController();
	const run = (args: string[]) =>
		runClaudeCommand(
			args,
			terminal,
			async () => {
				calls++;
				return token;
			},
			controller.signal,
		);
	assert.equal(await run(["setup-token", "--help"]), 0);
	assert.notEqual(await run(["setup-token", "private-argument"]), 0);
	assert.notEqual(await run(["unknown"]), 0);
	terminal.interactive = false;
	assert.notEqual(await run(setup), 0);
	terminal.interactive = true;
	controller.abort();
	assert.equal(await run(setup), 130);
	assert.equal(calls, 0);
	assert.doesNotMatch([...lines, ...errors].join("\n"), /private-argument|test-only-bearer/);
});

test("setup-token suppresses provider errors and tokens returned after cancellation", async () => {
	for (const abort of [false, true]) {
		const { terminal, lines, errors } = capture();
		const controller = new AbortController();
		const code = await runClaudeCommand(
			setup,
			terminal,
			async () => {
				if (!abort) throw new Error(token);
				controller.abort();
				return token;
			},
			controller.signal,
		);
		assert.equal(code, abort ? 130 : 1);
		assert.ok(errors.length);
		assert.ok(![...lines, ...errors].join("\n").includes(token));
	}
});
