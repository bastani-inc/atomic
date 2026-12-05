import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "vitest";
import { AgentTaskHost } from "../../packages/coding-agent/src/core/tasks/agent-adapter.js";
import { type BashToolDetails, createBashTool } from "../../packages/coding-agent/src/core/tools/bash.js";
import { createPowerShellTool } from "../../packages/coding-agent/src/core/tools/powershell.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const BASH_KEEP_OPEN = process.platform === "darwin" ? "sleep 86400" : "sleep infinity";
const BASH_HINT = `To keep a process running across calls, start it in a background call that stays open, such as \`agent-desktop launch <app>; ${BASH_KEEP_OPEN}\` with wait: { kind: "background" }, and stop that task with kill when you are done.`;
const POWERSHELL_HINT =
	'To keep a process running across calls, start it in a background call that stays open, such as `agent-desktop launch <app>; Start-Sleep -Seconds 86400` with wait: { kind: "background" }, and stop that task with kill when you are done.';
const FOREGROUND = { kind: "foreground", budgetMs: 20_000 } as const;
const posix = process.platform !== "win32";
const windows = process.platform === "win32";
const START_LIMIT_MS = 10_000;
const START_POLL_MS = 50;

/**
 * Shell that polls until `started` holds for the background job `$p`, and ends the call with a message naming `program`
 * once {@link START_LIMIT_MS} has passed. `&` returns before the job runs its program, so a call that ended at once could
 * leave only the shell it forked for the note to name.
 */
function untilStarted(started: string, program: string): string {
	return `SECONDS=0; until ${started}; do if [ $SECONDS -gt ${START_LIMIT_MS / 1000} ]; then echo "${program} did not start within ${START_LIMIT_MS / 1000} s"; exit 1; fi; sleep ${START_POLL_MS / 1000}; done`;
}

const START_SLEEP = `sleep 30 </dev/null >/dev/null 2>&1 & p=$!; ${untilStarted("[ \"$( (cat /proc/$p/comm || ps -o ucomm= -p $p) 2>/dev/null | tr -d ' ')\" = sleep ]", "sleep")}`;
/**
 * Git Bash's job is a forked bash.exe until msys's exec starts ping.exe and keeps that bash.exe waiting on it. The exec
 * then sets /proc/$p/winpid to ping.exe's PID and /proc/$p/exename to its path without ".exe".
 */
const START_PING = `ping -n 30 127.0.0.1 >/dev/null 2>&1 & p=$!; shopt -s nocasematch; ${untilStarted("[[ $(cat /proc/$p/exename 2>/dev/null) == */ping ]]", "ping")}`;

let owner: AgentTaskHost;
const pingOutputs: string[] = [];

/**
 * A folder for the replies of the ping.exe processes a PowerShell call starts. Started with -NoNewWindow, ping.exe would
 * otherwise write them to the call's own output, where one can land in the middle of a "pid N" line the test reads.
 */
function pingOutputFolder(): string {
	const folder = makeTempDirectory("atomic-ping-output-");
	pingOutputs.push(folder);
	// Quoted for a single-quoted PowerShell string, where only ' is special.
	return folder.replaceAll("'", "''");
}

beforeEach(() => {
	owner = new AgentTaskHost({
		scope: { kind: "session", sessionId: crypto.randomUUID() },
		tasks: { wait: { kind: "automatic", commandBudgetMs: 20_000 } },
		authorizeLaunch() {},
	});
});

afterEach(async () => {
	await owner.close("session-close");
	for (const folder of pingOutputs.splice(0)) removeTempDirectory(folder);
});

function bash() {
	return createBashTool(process.cwd(), { taskOwner: owner.ownerBinding });
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map((part) => part.text ?? "").join("");
}

function pidsIn(text: string): number[] {
	return [...text.matchAll(/^pid (\d+)$/gmu)].map((match) => Number(match[1]));
}

function assertEnded(pids: readonly number[]): void {
	for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `process ${pid} still runs`);
}

test.runIf(posix)(
	"bash names a process the call started that still runs when the call returns, and ends it",
	async () => {
		const result = await bash().execute("call", {
			command: `${START_SLEEP}; echo "pid $p"`,
			wait: FOREGROUND,
		});
		const text = textOf(result);
		const pids = pidsIn(text);
		assert.equal(pids.length, 1);
		assert.equal(text, `pid ${pids[0]}\n\nEnded 1 process this call started (sleep). ${BASH_HINT}`);
		assert.equal(result.isError, undefined);
		assertEnded(pids);
	},
);

test.runIf(posix)("bash names no helper that already exited and adds no note when nothing still runs", async () => {
	const helpers = await bash().execute("call", { command: "true; sleep 0.01 & wait; printf done", wait: FOREGROUND });
	assert.equal(textOf(helpers), "done");

	const mixed = await bash().execute("call", {
		command: `true; sleep 0.01 & wait; ${START_SLEEP}; echo "pid $p"`,
		wait: FOREGROUND,
	});
	const text = textOf(mixed);
	assert.equal(text, `pid ${pidsIn(text)[0]}\n\nEnded 1 process this call started (sleep). ${BASH_HINT}`);
});

test.runIf(posix)("bash caps the named processes and counts the rest", async () => {
	const result = await bash().execute("call", {
		command: `for i in 1 2 3 4 5; do ${START_SLEEP}; echo "pid $p"; done`,
		wait: FOREGROUND,
	});
	const text = textOf(result);
	const pids = pidsIn(text);
	assert.equal(pids.length, 5);
	assert.ok(
		text.endsWith(`\n\nEnded 5 processes this call started (sleep, sleep, sleep and 2 more). ${BASH_HINT}`),
		text,
	);
	assertEnded(pids);
});

test.runIf(posix)(
	"bash keeps the exit status after the note and still ends the process on a failing exit",
	async () => {
		const result = await bash().execute("call", {
			command: `${START_SLEEP}; echo "pid $p"; exit 3`,
			wait: FOREGROUND,
		});
		const text = textOf(result);
		assert.equal(result.isError, true);
		assert.equal(
			text,
			`pid ${pidsIn(text)[0]}\n\nEnded 1 process this call started (sleep). ${BASH_HINT}\n\nCommand exited with code 3`,
		);
		assertEnded(pidsIn(text));
	},
);

test.runIf(posix)("bash adds no note when a timeout stops the call", async () => {
	await assert.rejects(
		bash().execute("call", { command: `${START_SLEEP}; sleep 30`, timeout: 1, wait: FOREGROUND }),
		(error: Error) => {
			assert.match(error.message, /Command timed out after 1 seconds/u);
			assert.doesNotMatch(error.message, /this call started/u);
			return true;
		},
	);
});

test.runIf(posix)(
	"a background call has no note when it returns, and its settled wait names what it ended",
	async () => {
		const tool = bash();
		const launched = await tool.execute("call", {
			command: `${START_SLEEP}; echo "pid $p"`,
			wait: { kind: "background" },
		});
		assert.doesNotMatch(textOf(launched), /started \(/u);
		const observation = (launched.details as BashToolDetails | undefined)?.observation;
		assert.equal(observation?.kind, "yielded");
		const waited = await tool.execute("wait", { action: "wait", id: observation!.taskId, budgetMs: 20_000 });
		const text = textOf(waited);
		const pids = pidsIn(text);
		assert.ok(
			text.startsWith(`pid ${pids[0]}\n\nEnded 1 process this command started (sleep). ${BASH_HINT}\n\nTask `),
			text,
		);
		assertEnded(pids);
	},
);

test.runIf(posix)("the note's bash keep-open example keeps a background call running on this OS", async () => {
	const tool = bash();
	const ended = textOf(await tool.execute("call", { command: `${START_SLEEP}; echo "pid $p"`, wait: FOREGROUND }));
	const keepOpen = /such as `agent-desktop launch <app>; ([^`]+)` with wait/u.exec(ended)?.[1];
	assert.ok(keepOpen, ended);
	const launched = await tool.execute("call", { command: `echo kept; ${keepOpen}`, wait: { kind: "background" } });
	const observation = (launched.details as BashToolDetails | undefined)?.observation;
	assert.equal(observation?.kind, "yielded");
	const waited = await tool.execute("wait", { action: "wait", id: observation!.taskId, budgetMs: 1_000 });
	assert.equal((waited.details as BashToolDetails | undefined)?.observation?.kind, "yielded", textOf(waited));
});

test.runIf(process.platform === "darwin")(
	"on macOS the note's bash example is a finite sleep, because macOS's sleep rejects infinity",
	async () => {
		const text = textOf(await bash().execute("call", { command: `${START_SLEEP}; echo "pid $p"`, wait: FOREGROUND }));
		assert.ok(text.includes("such as `agent-desktop launch <app>; sleep 86400` with wait"), text);
		assert.doesNotMatch(text, /sleep infinity/u);
	},
);

test.runIf(windows)(
	"bash on Windows names a process left running in the call's job, with the msys bash.exe that waits on it, and ends them",
	async () => {
		const result = await bash().execute("call", {
			command: `${START_PING}; echo "pid $(cat /proc/$p/winpid)"`,
			wait: FOREGROUND,
		});
		const text = textOf(result);
		assert.equal(result.isError, undefined, text);
		const note = /\n\nEnded (\d+) process(?:es)? this call started \(([^)]*)\)\. /u.exec(text);
		assert.ok(note, text);
		const names = note[2].split(", ").map((name) => name.toLowerCase());
		assert.equal(Number(note[1]), names.length, text);
		assert.ok(names.includes("ping.exe"), text);
		assert.ok(
			names.every((name) => name === "ping.exe" || name === "bash.exe"),
			`only ping.exe and the msys stub that waits on it are named: ${text}`,
		);
		assert.ok(text.endsWith(BASH_HINT), text);
		assertEnded(pidsIn(text));
	},
);

test.runIf(windows)("powershell names a process left running in the call's job and ends it", async () => {
	const tool = createPowerShellTool(process.cwd(), { taskOwner: owner.ownerBinding });
	const output = pingOutputFolder();
	const result = await tool.execute("call", {
		command: `$p = Start-Process -PassThru -NoNewWindow -FilePath ping.exe -ArgumentList '-n','30','127.0.0.1' -RedirectStandardOutput (Join-Path '${output}' 'ping.txt'); "pid $($p.Id)"`,
		wait: FOREGROUND,
	});
	const text = textOf(result);
	assert.match(text, /\n\nEnded 1 process this call started \(ping\.exe\)\. /iu);
	assert.ok(text.endsWith(POWERSHELL_HINT), text);
	assert.equal(pidsIn(text).length, 1, text);
	assertEnded(pidsIn(text));
});

test.runIf(windows)(
	"powershell caps the named processes and adds no note for a helper that already exited",
	async () => {
		const tool = createPowerShellTool(process.cwd(), { taskOwner: owner.ownerBinding });
		const helper = await tool.execute("call", {
			command: "ping.exe -n 1 127.0.0.1 | Out-Null; 'done'",
			wait: FOREGROUND,
		});
		assert.equal(textOf(helper).trim(), "done");
		const output = pingOutputFolder();
		const many = await tool.execute("call", {
			command: `1..5 | ForEach-Object { $p = Start-Process -PassThru -NoNewWindow -FilePath ping.exe -ArgumentList '-n','30','127.0.0.1' -RedirectStandardOutput (Join-Path '${output}' "ping-$_.txt"); "pid $($p.Id)" }`,
			wait: FOREGROUND,
		});
		const text = textOf(many);
		assert.equal(pidsIn(text).length, 5);
		assert.match(text, /\n\nEnded 5 processes this call started \(ping\.exe, ping\.exe, ping\.exe and 2 more\)\. /iu);
		assertEnded(pidsIn(text));
	},
);
