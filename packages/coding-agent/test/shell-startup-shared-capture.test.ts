import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
	describeAsyncResourcesSince,
	markAsyncResources,
	trackAsyncResources,
} from "../../../scripts/perf/idle-agents/async-resources.js";
import {
	type CommandShellSetup,
	SHARED_CAPTURE_WINDOW_MS,
	ShellStartupFiles,
} from "../src/core/shell-startup/shell-startup-files.ts";

let sandbox: string;
let home: string;
let savedShell: string | undefined;
let sessions: ShellStartupFiles[];
let stopTrackingTimers: (() => void) | undefined;

beforeEach(() => {
	sandbox = realpathSync(mkdtempSync(join(tmpdir(), "shell-startup-shared-")));
	home = join(sandbox, "home");
	mkdirSync(home);
	savedShell = process.env.SHELL;
	process.env.SHELL = "/bin/bash";
	sessions = [];
});

afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(sessions.map((session) => session.dispose()));
	stopTrackingTimers?.();
	stopTrackingTimers = undefined;
	if (savedShell === undefined) delete process.env.SHELL;
	else process.env.SHELL = savedShell;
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

/** Start counting this thread's timers, unref'd ones too; the mark to pass to {@link timersSince}. */
function trackTimers(): number {
	stopTrackingTimers = trackAsyncResources({ origins: true });
	return markAsyncResources();
}

/** A stack frame in `shell-startup-files.ts`, as `trackAsyncResources` records the stack that armed a timer. */
const STARTUP_FILES_FRAME = /[\\/]shell-startup-files\.ts:\d+:\d+\)?$/;

/**
 * The timers the startup-file code armed since `mark` and still armed, each with the stack that armed it. Vitest arms
 * timers of its own while a test runs (its task updates are throttled with one), so only a timer with a frame in
 * `shell-startup-files.ts` on the stack that armed it counts. A cleared timer is reported gone a turn of the event loop
 * later, so the count waits a few turns first.
 */
async function timersSince(mark: number): Promise<string[]> {
	for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
	return describeAsyncResourcesSince(mark)
		.split("\n\n")
		.filter(
			(resource) =>
				resource.startsWith("Timeout") &&
				resource.split("\n").some((frame) => STARTUP_FILES_FRAME.test(frame.trim())),
		);
}

function environment(sessionId: string | undefined, intercomId?: string, relativeHome = false): NodeJS.ProcessEnv {
	return {
		HOME: relativeHome ? "home" : home,
		PATH: "/usr/bin:/bin",
		TERM: "dumb",
		LANG: "C.UTF-8",
		...(sessionId === undefined ? {} : { ATOMIC_SESSION_ID: sessionId, PI_SESSION_ID: sessionId }),
		...(intercomId === undefined ? {} : { ATOMIC_INTERCOM_SESSION_ID: intercomId }),
	};
}

/** One session's startup files, as a subagent the same parent starts gets them: its own id and temp directory. */
function session(
	id: string,
	cwd = sandbox,
	options: { withId?: boolean; intercomId?: string; relativeHome?: boolean } = {},
): ShellStartupFiles {
	const tempDir = join(sandbox, `tmp-${id}`);
	const files = new ShellStartupFiles({
		enabled: () => true,
		tempDir: () => tempDir,
		cwd: () => cwd,
		env: async () =>
			environment(options.withId === false ? undefined : id, options.intercomId, options.relativeHome === true),
	});
	sessions.push(files);
	return files;
}

/** Run `command` the way the bash tool does for session `id`: the setup's prefix on its own line, then the command. */
function runWith(id: string, setup: CommandShellSetup | undefined, command: string): string {
	const env = environment(id);
	setup?.applyEnvironment(env);
	const script = setup?.prefix === undefined ? command : `${setup.prefix}\n${command}`;
	const result = spawnSync("/bin/bash", ["-c", script], {
		env,
		cwd: sandbox,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return `${result.stdout}${result.stderr}`;
}

/** The replay files in session `id`'s own temp directory. */
function replayFilesOf(id: string): string[] {
	const dir = join(sandbox, `tmp-${id}`);
	return existsSync(dir)
		? readdirSync(dir)
				.filter((name) => name.startsWith("shell-startup.sh-"))
				.map((name) => join(dir, name))
		: [];
}

describe.runIf(process.platform !== "win32")("sessions that start together share one read of the startup files", () => {
	test("five subagents that start at once read ~/.bashrc once, and each sources its own copy", async () => {
		bashrc("alias greet='echo hello from bashrc'\n");
		const ids = ["s1", "s2", "s3", "s4", "s5"];

		const setups = await Promise.all(ids.map((id) => session(id).prepare("bash", undefined)));

		assert.equal(reads(), 1);
		for (const [index, id] of ids.entries()) {
			assert.equal(runWith(id, setups[index], "greet").trim(), "hello from bashrc");
			assert.equal(replayFilesOf(id).length, 1);
		}
	});

	test("a session that starts after the window reads the startup files itself", async () => {
		bashrc("alias greet='echo hello'\n");
		vi.useFakeTimers({ toFake: ["Date"] });
		await session("s1").prepare("bash", undefined);

		vi.setSystemTime(Date.now() + SHARED_CAPTURE_WINDOW_MS);
		await session("s2").prepare("bash", undefined);

		assert.equal(reads(), 2);
	});

	test("a change to ~/.bashrc reaches the next session at once", async () => {
		bashrc("alias greet='echo before'\n");
		await session("s1").prepare("bash", undefined);

		bashrc("alias greet='echo after'\n");
		const setup = await session("s2").prepare("bash", undefined);

		assert.equal(reads(), 2);
		assert.equal(runWith("s2", setup, "greet").trim(), "after");
	});

	test("a change to a startup file below a relative HOME reaches the next session at once", async () => {
		bashrc("alias greet='echo before'\n");
		await session("s1", sandbox, { relativeHome: true }).prepare("bash", undefined);

		bashrc("alias greet='echo after'\n");
		const setup = await session("s2", sandbox, { relativeHome: true }).prepare("bash", undefined);

		assert.equal(reads(), 2);
		assert.equal(runWith("s2", setup, "greet").trim(), "after");
	});

	test("sessions in different working directories each read the startup files", async () => {
		bashrc("alias here='pwd'\n");
		const other = join(sandbox, "other");
		mkdirSync(other);

		await Promise.all([session("s1").prepare("bash", undefined), session("s2", other).prepare("bash", undefined)]);

		assert.equal(reads(), 2);
	});

	test("startup files that put the session's id in what they define are read with each session's own id", async () => {
		bashrc('export SESSION_LOG="/tmp/log-$ATOMIC_SESSION_ID"\n');

		const [first, second] = await Promise.all([
			session("s1").prepare("bash", undefined),
			session("s2").prepare("bash", undefined),
		]);

		assert.equal(runWith("s1", first, 'echo "$SESSION_LOG"').trim(), "/tmp/log-s1");
		assert.equal(runWith("s2", second, 'echo "$SESSION_LOG"').trim(), "/tmp/log-s2");
	});

	test("startup files that check whether ATOMIC_SESSION_ID is set see it set in a shared read", async () => {
		bashrc(
			"if [ -n \"$ATOMIC_SESSION_ID\" ]; then alias where='echo atomic'; else alias where='echo terminal'; fi\n",
		);

		const setups = await Promise.all(["s1", "s2"].map((id) => session(id).prepare("bash", undefined)));

		assert.equal(reads(), 1);
		assert.equal(runWith("s1", setups[0], "where").trim(), "atomic");
		assert.equal(runWith("s2", setups[1], "where").trim(), "atomic");
	});

	test("no session's own id reaches a read that another session uses", async () => {
		bashrc(
			'case "$ATOMIC_SESSION_ID" in s1) alias who="echo s1" ;; s2) alias who="echo s2" ;; *) alias who="echo neither" ;; esac\n',
		);

		const setups = await Promise.all(["s1", "s2"].map((id) => session(id).prepare("bash", undefined)));

		assert.equal(reads(), 1);
		assert.equal(runWith("s1", setups[0], "who").trim(), "neither");
		assert.equal(runWith("s2", setups[1], "who").trim(), "neither");
	});

	test("commands after a shared read get their own session's id", async () => {
		bashrc("alias greet='echo hi'\n");

		const setups = await Promise.all(["s1", "s2"].map((id) => session(id).prepare("bash", undefined)));

		assert.equal(reads(), 1);
		assert.equal(runWith("s1", setups[0], 'echo "$ATOMIC_SESSION_ID $PI_SESSION_ID"').trim(), "s1 s1");
		assert.equal(runWith("s2", setups[1], 'echo "$ATOMIC_SESSION_ID $PI_SESSION_ID"').trim(), "s2 s2");
	});

	test("a session and its subagents share a read though the process's Intercom session id changed between them", async () => {
		bashrc("alias greet='echo hi'\n");
		const first = session("s1", sandbox, { intercomId: "parent-intercom" });
		const second = session("s2", sandbox, { intercomId: "child-intercom" });

		const setups = await Promise.all([first.prepare("bash", undefined), second.prepare("bash", undefined)]);

		assert.equal(reads(), 1);
		assert.equal(runWith("s2", setups[1], "greet").trim(), "hi");
	});

	test("a shared read names no session's own temp folder to the startup files", async () => {
		bashrc('export SEEN="$BASH_EXECUTION_STRING"\n');

		const setups = await Promise.all(["s1", "s2"].map((id) => session(id).prepare("bash", undefined)));

		assert.equal(reads(), 1);
		for (const [index, id] of ["s1", "s2"].entries()) {
			const seen = runWith(id, setups[index], 'echo "$SEEN"');
			assert.ok(seen.includes("shell-startup-bash.record"), seen);
			assert.doesNotMatch(seen, /tmp-s[12]/);
		}
	});

	test("a session without ATOMIC_SESSION_ID doesn't share a read with one that has it", async () => {
		bashrc(
			"if [ -n \"$ATOMIC_SESSION_ID\" ]; then alias where='echo atomic'; else alias where='echo terminal'; fi\n",
		);

		const [withId, withoutId] = await Promise.all([
			session("s1").prepare("bash", undefined),
			session("s2", sandbox, { withId: false }).prepare("bash", undefined),
		]);

		assert.equal(reads(), 2);
		assert.equal(runWith("s1", withId, "where").trim(), "atomic");
		assert.equal(runWith("s2", withoutId, "where").trim(), "terminal");
	});

	test("a pipe in place of a startup file doesn't hold the load, and each session reads the files itself", async () => {
		bashrc("alias greet='echo no pipe read'\n");
		spawnSync("mkfifo", [join(home, ".bash_login")]);

		const setups = await Promise.all(["s1", "s2"].map((id) => session(id).prepare("bash", undefined)));

		assert.equal(reads(), 2);
		assert.equal(runWith("s2", setups[1], "greet").trim(), "no pipe read");
	});

	test("a startup file over 1 MiB makes each session read the files itself", async () => {
		bashrc("alias greet='echo large'\n");
		writeFileSync(join(home, ".bash_aliases"), `${"# padding\n".repeat(120_000)}`);

		const setups = await Promise.all(["s1", "s2"].map((id) => session(id).prepare("bash", undefined)));

		assert.equal(reads(), 2);
		assert.equal(runWith("s2", setups[1], "greet").trim(), "large");
	});

	test("a session that reads the startup files itself after waiting gets the full time limit", async () => {
		bashrc(
			'n=$(wc -l < "$HOME/reads")\n[ "$n" -eq 1 ] && { sleep 8; exit 1; }\n[ "$n" -eq 2 ] && sleep 3\nalias greet=\'echo own read\'\n',
		);
		const first = session("s1").prepare("bash", undefined);
		await vi.waitFor(() => assert.equal(reads(), 1));

		const [, second] = await Promise.all([first, session("s2").prepare("bash", undefined)]);

		assert.equal(second?.notice, undefined);
		assert.equal(runWith("s2", second, "greet").trim(), "own read");
	}, 30_000);

	test("a read that fails is not shared: the session waiting on it reads the startup files itself", async () => {
		// The first read exits halfway, as a startup file that runs `exit` does; later ones finish.
		bashrc('[ "$(wc -l < "$HOME/reads")" -eq 1 ] && { sleep 1; exit 1; }\nalias greet=\'echo second read\'\n');
		const first = session("s1").prepare("bash", undefined);
		await vi.waitFor(() => assert.equal(reads(), 1));

		const [failed, second] = await Promise.all([first, session("s2").prepare("bash", undefined)]);

		assert.match(failed?.notice ?? "", /exited while starting/);
		assert.equal(runWith("s2", second, "greet").trim(), "second read");
		assert.equal(reads(), 2);
	});

	test("a read cut short by its session's close leaves no timer behind", async () => {
		bashrc("sleep 3\nalias greet='echo late'\n");
		const mark = trackTimers();
		const reader = session("s1");
		const reading = reader.prepare("bash", undefined);
		await vi.waitFor(() => assert.equal(reads(), 1));

		await reader.dispose();
		await reading;

		assert.deepEqual(await timersSince(mark), [], "the closed session's read keeps no timer in the process");
	});

	test("a read that fails leaves no timer behind", async () => {
		bashrc("exit 1\n");
		const mark = trackTimers();

		const setup = await session("s1").prepare("bash", undefined);

		assert.match(setup?.notice ?? "", /exited while starting/);
		assert.deepEqual(await timersSince(mark), [], "the failed read keeps no timer in the process");
	});

	test("a read that replaces one whose window has passed leaves one timer, its own", async () => {
		bashrc("alias greet='echo hello'\n");
		vi.useFakeTimers({ toFake: ["Date"] });
		const mark = trackTimers();
		await session("s1").prepare("bash", undefined);

		vi.setSystemTime(Date.now() + SHARED_CAPTURE_WINDOW_MS);
		await session("s2").prepare("bash", undefined);

		assert.equal(reads(), 2);
		const timers = await timersSince(mark);
		assert.equal(timers.length, 1, timers.join("\n\n"));
	});

	test("closing the session that reads the startup files doesn't fail the session waiting on it", async () => {
		bashrc('[ "$(wc -l < "$HOME/reads")" -eq 1 ] && sleep 3\nalias greet=\'echo still here\'\n');
		const reader = session("s1");
		void reader.prepare("bash", undefined);
		await vi.waitFor(() => assert.equal(reads(), 1));
		const waiting = session("s2").prepare("bash", undefined);
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(reads(), 1);

		await reader.dispose();
		const setup = await waiting;

		assert.equal(runWith("s2", setup, "greet").trim(), "still here");
		assert.equal(reads(), 2);
	});

	test("closing one session leaves the files of a session that shared its read", async () => {
		bashrc("alias greet='echo kept'\n");
		const first = session("s1");
		const [, setup] = await Promise.all([first.prepare("bash", undefined), session("s2").prepare("bash", undefined)]);

		await first.dispose();

		assert.equal(reads(), 1);
		assert.equal(replayFilesOf("s1").length, 0);
		assert.equal(replayFilesOf("s2").length, 1);
		assert.equal(runWith("s2", setup, "greet").trim(), "kept");
	});
});
