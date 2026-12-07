import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { type CommandShellSetup, ShellStartupFiles } from "../src/core/shell-startup/shell-startup-files.ts";
import { createHarness, type Harness } from "./suite/harness.js";

let sandbox: string;
let home: string;
let sessionTemp: string;
let saved: { HOME?: string; SHELL?: string };
let harness: Harness | undefined;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-startup-preload-")));
	home = join(sandbox, "home");
	sessionTemp = join(sandbox, "session-tmp");
	mkdirSync(home);
	saved = { HOME: process.env.HOME, SHELL: process.env.SHELL };
	process.env.HOME = home;
	process.env.SHELL = "/bin/bash";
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

/** `~/.bashrc`, which counts each time the user's shell reads it in `~/reads`. */
function bashrc(text: string): void {
	writeFileSync(join(home, ".bashrc"), `echo read >> "$HOME/reads"\n${text}`);
	writeFileSync(join(home, ".profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\n");
}

function reads(): number {
	const file = join(home, "reads");
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
}

function startupFiles(enabled = () => true, cwd = sandbox): ShellStartupFiles {
	return new ShellStartupFiles({
		enabled,
		tempDir: () => sessionTemp,
		cwd: () => cwd,
		env: async () => ({ HOME: home, PATH: "/usr/bin:/bin", TERM: "dumb", LANG: "C.UTF-8" }),
	});
}

/** What a command gets from `setup`, comparable across loads: its prefix's replay file read, and its PATH. */
function whatACommandGets(setup: CommandShellSetup | undefined) {
	const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
	setup?.applyEnvironment(env);
	const replay = setup?.prefix?.match(/'(\/[^']+)'/)?.[1];
	return {
		replay: replay === undefined ? undefined : readFileSync(replay, "utf8"),
		path: env.PATH,
		notice: setup?.notice,
	};
}

async function until(condition: () => boolean, ms = 10_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return condition();
}

describe.runIf(process.platform !== "win32")("loading the startup files before the first command", () => {
	test("a command gets the same setup whether the load started early or with it", async () => {
		bashrc("alias hi='echo hi'\nexport PATH=\"$HOME/bin:$PATH\"\ngreet() { echo hi; }\n");
		const early = startupFiles();
		early.preload("bash", undefined);
		const preloaded = whatACommandGets(await early.prepare("bash", undefined));
		await early.dispose();
		rmSync(sessionTemp, { recursive: true, force: true });
		const late = startupFiles();
		const fresh = whatACommandGets(await late.prepare("bash", undefined));
		await late.dispose();

		assert.deepEqual(preloaded, fresh);
		assert.match(preloaded.replay ?? "", /alias -- 'hi=echo hi'/);
	});

	test("the first command waits only for what is left of the load", async () => {
		bashrc(`sleep 1\necho done >> "$HOME/finished"\nalias hi='echo hi'\n`);
		const early = startupFiles();
		early.preload("bash", undefined);
		assert.ok(await until(() => existsSync(join(home, "finished"))), "the startup files finished");
		const startedEarly = Date.now();
		await early.prepare("bash", undefined);
		const waitedEarly = Date.now() - startedEarly;
		await early.dispose();
		const elsewhere = join(sandbox, "elsewhere");
		mkdirSync(elsewhere);
		const late = startupFiles(() => true, elsewhere);
		const startedLate = Date.now();
		await late.prepare("bash", undefined);
		const waitedLate = Date.now() - startedLate;
		await late.dispose();

		assert.ok(waitedEarly < 500, `waited ${waitedEarly} ms after an early load`);
		assert.ok(waitedLate >= 1000, `waited ${waitedLate} ms without one`);
	});

	test("the shell reads the startup files once, however often the load is started", async () => {
		bashrc("alias hi='echo hi'\n");
		const files = startupFiles();
		files.preload("bash", undefined);
		files.preload("bash", undefined);
		await files.prepare("bash", undefined);
		await files.prepare("bash", undefined);
		await files.dispose();

		assert.equal(reads(), 1);
	});

	test("a failed early load gives the first command its one note, as a failed load always did", async () => {
		writeFileSync(join(home, ".profile"), "exit 3\n");
		writeFileSync(join(home, ".bashrc"), "exit 3\n");
		const files = startupFiles();
		files.preload("bash", undefined);
		const first = await files.prepare("bash", undefined);
		const second = await files.prepare("bash", undefined);
		await files.dispose();

		assert.match(first?.notice ?? "", /^Note: commands run without the aliases, functions and PATH/);
		assert.equal(first?.prefix, undefined);
		assert.equal(second, undefined);
	});

	test("with the setting off, or after the session closed, nothing is loaded", async () => {
		bashrc("alias hi='echo hi'\n");
		const off = startupFiles(() => false);
		off.preload("bash", undefined);
		const closed = startupFiles();
		await closed.dispose();
		closed.preload("bash", undefined);
		await new Promise((resolve) => setTimeout(resolve, 500));

		assert.equal(reads(), 0);
		assert.equal(await off.prepare("bash", undefined), undefined);
	});

	test("closing the session while an early load runs stops it and leaves no files", async () => {
		bashrc("sleep 2\nalias hi='echo hi'\n");
		const files = startupFiles();
		files.preload("bash", undefined);
		assert.ok(await until(() => reads() === 1), "the load started");
		await files.dispose();

		assert.deepEqual(
			existsSync(sessionTemp) ? readdirSync(sessionTemp).filter((name) => name.startsWith("shell-startup")) : [],
			[],
		);
	});
});

describe.runIf(process.platform !== "win32")("a session's first turn", () => {
	test("starts loading the startup files while the model answers, before any command runs", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });
		let readWhileAnswering = false;
		harness.setResponses([
			// A model that takes a while to answer, as real ones do.
			async () => {
				readWhileAnswering = await until(() => reads() === 1, 5_000);
				return fauxAssistantMessage("no commands");
			},
		]);

		await harness.session.prompt("hello");

		assert.ok(readWhileAnswering, "the startup files were read while the model answered");
	});

	test("a model that answers at once starts no shell", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });
		harness.setResponses([fauxAssistantMessage("no commands")]);

		await harness.session.prompt("hello");
		await new Promise((resolve) => setTimeout(resolve, 500));

		assert.equal(reads(), 0);
	});

	test("a first command the model sends after the load has finished doesn't wait for the startup files", async () => {
		bashrc(`sleep 1\necho done >> "$HOME/finished"\nalias hi='echo hi from the alias'\n`);
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: true } });
		harness.setResponses([
			// The model answers after the startup files finished loading, as a slower model would.
			async () => {
				await until(() => existsSync(join(home, "finished")));
				await new Promise((resolve) => setTimeout(resolve, 300));
				return fauxAssistantMessage(fauxToolCall("bash", { command: "hi" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("done"),
		]);
		let started = 0;
		let took = 0;
		let output = "";
		harness.session.subscribe((event) => {
			if (event.type === "tool_execution_start") started = Date.now();
			if (event.type === "tool_execution_end") {
				took = Date.now() - started;
				output = JSON.stringify(event.result.content);
			}
		});

		await harness.session.prompt("say hi");

		assert.match(output, /hi from the alias/);
		assert.ok(took < 800, `the command took ${took} ms`);
		assert.equal(reads(), 1);
	});

	test("loads nothing when loadShellStartupFiles is off", async () => {
		bashrc("alias hi='echo hi'\n");
		harness = await createHarness({ cwd: sandbox, settings: { loadShellStartupFiles: false } });
		harness.setResponses([
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 1_000));
				return fauxAssistantMessage("no commands");
			},
		]);

		await harness.session.prompt("hello");

		assert.equal(reads(), 0);
	});
});

/** A tool named `name` that the model never calls here: the session lists it, as it lists its shell tools. */
function shellTool(name: "bash" | "powershell"): AgentTool {
	return {
		name,
		label: name,
		description: `The ${name} tool`,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "" }], details: {} }),
	};
}

test("while the model answers, only bash's startup files start loading: PowerShell's start with its first command", async () => {
	// Starting PowerShell can hold the thread that starts it for a second on Windows when an antivirus checks the new
	// process, and the answer would stop for that long; bash starts in milliseconds.
	const preloaded: string[] = [];
	vi.spyOn(ShellStartupFiles.prototype, "preload").mockImplementation((tool) => {
		preloaded.push(tool);
	});
	try {
		harness = await createHarness({
			cwd: sandbox,
			settings: { loadShellStartupFiles: true },
			tools: [shellTool("bash"), shellTool("powershell")],
		});
		harness.setResponses([
			// A model that takes a while to answer, as real ones do.
			async () => {
				await until(() => preloaded.length > 0, 5_000);
				await new Promise((resolve) => setTimeout(resolve, 100));
				return fauxAssistantMessage("no commands");
			},
		]);

		await harness.session.prompt("hello");

		assert.deepEqual(preloaded, ["bash"]);
	} finally {
		vi.restoreAllMocks();
	}
});
