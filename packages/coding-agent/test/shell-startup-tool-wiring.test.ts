import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import type { CommandShellSetup } from "../src/core/shell-startup/shell-startup-files.ts";
import { type BashOperations, createBashToolDefinition } from "../src/core/tools/bash.js";

let cwd: string;

beforeEach(async () => {
	cwd = await realpath(await mkdtemp(join(tmpdir(), "shell-startup-tool-")));
});

afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
});

/** What a session hands the bash tool once its startup files are loaded. */
function loaded(overrides: Partial<CommandShellSetup> = {}): CommandShellSetup {
	return { prefix: "", applyEnvironment: () => {}, explain: async () => [], ...overrides };
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

/** Operations that record the command line they are given and succeed. */
function recording(): { operations: BashOperations; commands: string[] } {
	const commands: string[] = [];
	return {
		commands,
		operations: {
			exec: async (command) => {
				commands.push(command);
				return { exitCode: 0 };
			},
		},
	};
}

describe("the bash tool and what the startup files give a command", () => {
	test("the startup files' prefix comes first, then the configured prefix, each on its own line", async () => {
		const both = recording();
		const prefixOnly = recording();
		await createBashToolDefinition(cwd, {
			operations: both.operations,
			commandPrefix: "PREFIX_B",
			shellStartup: async () => loaded({ prefix: "PREFIX_A" }),
		}).execute("both", { command: "echo hi" });
		await createBashToolDefinition(cwd, {
			operations: prefixOnly.operations,
			commandPrefix: "PREFIX_B",
			shellStartup: async () => loaded({ prefix: "" }),
		}).execute("prefix-only", { command: "echo hi" });

		assert.deepEqual(both.commands, ["PREFIX_A\nPREFIX_B\necho hi"]);
		assert.deepEqual(prefixOnly.commands, ["PREFIX_B\necho hi"]);
	});

	test("a command cancelled while the startup files load stops, and still shows the note about them", async () => {
		const cancelledDuringLoad = (notice?: string) => {
			const controller = new AbortController();
			const tool = createBashToolDefinition(cwd, {
				shellStartup: async () => {
					controller.abort();
					return loaded(notice === undefined ? {} : { notice });
				},
			});
			return tool.execute("cancelled", { command: "echo never" }, controller.signal);
		};

		await assert.rejects(
			cancelledDuringLoad("Note: example"),
			(error: Error) => error.message === "Command aborted\n\nNote: example",
		);
		await assert.rejects(cancelledDuringLoad(), (error: Error) => error.message === "Command aborted");
		const controller = new AbortController();
		const withoutStartupFiles = createBashToolDefinition(cwd, {
			shellStartup: async () => {
				controller.abort();
				return undefined;
			},
		}).execute("cancelled", { command: "echo never" }, controller.signal);
		await assert.rejects(withoutStartupFiles, (error: Error) => error.message === "Command aborted");
	});

	test("a task shows the command as written, without the lines Atomic put before it", async () => {
		const seen: Array<{ command: string; description?: string; commandStart?: number }> = [];
		await createBashToolDefinition(cwd, {
			operations: {
				exec: async (command, _cwd, options) => {
					seen.push({ command, description: options.description, commandStart: options.commandStart });
					return { exitCode: 0 };
				},
			},
			commandPrefix: "PREFIX_B",
			shellStartup: async () => loaded({ prefix: "PREFIX_A" }),
		}).execute("described", { command: "echo hi" });

		assert.deepEqual(seen, [
			{
				command: "PREFIX_A\nPREFIX_B\necho hi",
				description: "echo hi",
				commandStart: "PREFIX_A\nPREFIX_B\n".length,
			},
		]);
	});

	test.skipIf(process.platform === "win32")("the note about the startup files ends the result", async () => {
		const result = await createBashToolDefinition(cwd, {
			shellStartup: async () => loaded({ notice: "Note: example" }),
		}).execute("noted", { command: "printf ok" });

		assert.equal(text(result), "ok\n\nNote: example");
	});

	test.skipIf(process.platform === "win32")(
		"a command that starts with `cd DIR` gets the startup files' environment there too",
		async () => {
			await mkdir(join(cwd, "sub"));
			const result = await createBashToolDefinition(cwd, {
				shellStartup: async () =>
					loaded({
						applyEnvironment: (env) => {
							env.FROM_STARTUP_FILES = "yes";
						},
					}),
			}).execute("cd", { command: 'cd sub && printf "%s %s" "$FROM_STARTUP_FILES" "$(basename "$PWD")"' });

			assert.equal(text(result), "yes sub");
		},
	);
});
