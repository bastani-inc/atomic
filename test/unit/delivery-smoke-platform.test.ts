import assert from "node:assert/strict";
import { test } from "vitest";
import {
	atomicEnvironment,
	enginePidFrom,
	parseLinuxThreads,
	parseMacProcessesWithHome,
	parseMacThreads,
	parseWindowsProcessTree,
	parseWindowsThreads,
	shellClock,
	smokePlatform,
} from "../../scripts/perf/delivery-smoke/platform.js";

const inherited = {
	PATH: "/usr/bin:/bin",
	Path: "C:\\Windows\\system32",
	SHELL: "/bin/zsh",
	USER: "runner",
	SystemRoot: "C:\\Windows",
	ProgramFiles: "C:\\Program Files",
	"ProgramFiles(x86)": "C:\\Program Files (x86)",
	OPENAI_API_KEY: "sk-secret",
	GITHUB_TOKEN: "ghs_secret",
	ATOMIC_STORAGE: "/shared/journal.sqlite",
};

test("the smoke runs on Linux, macOS and Windows, and nowhere else", () => {
	assert.deepEqual(
		(["linux", "darwin", "win32", "freebsd"] as const).map((name) => smokePlatform(name)),
		["linux", "darwin", "win32", undefined],
	);
});

test("Atomic gets the run's home and temp folders and nothing secret, on every platform", () => {
	const posix = atomicEnvironment("darwin", inherited, "/tmp/run/home", "/tmp/run/tmp");
	assert.equal(posix.HOME, "/tmp/run/home");
	assert.equal(posix.TMPDIR, "/tmp/run/tmp");
	assert.equal(posix.SHELL, "/bin/zsh");

	// Windows finds a home through USERPROFILE, and Git Bash through ProgramFiles.
	const windows = atomicEnvironment("win32", inherited, "C:\\run\\home", "C:\\run\\tmp");
	assert.equal(windows.USERPROFILE, "C:\\run\\home");
	assert.equal(windows.HOME, "C:\\run\\home");
	assert.deepEqual([windows.TEMP, windows.TMP], ["C:\\run\\tmp", "C:\\run\\tmp"]);
	assert.equal(windows.SystemRoot, "C:\\Windows");
	assert.equal(windows["ProgramFiles(x86)"], "C:\\Program Files (x86)");
	assert.equal(windows.PATH, "/usr/bin:/bin");

	for (const environment of [posix, windows, atomicEnvironment("linux", inherited, "/h", "/t")]) {
		assert.equal(environment.OPENAI_API_KEY, undefined);
		assert.equal(environment.GITHUB_TOKEN, undefined);
		assert.equal(environment.ATOMIC_STORAGE, undefined);
		assert.equal(environment.ATOMIC_OFFLINE, "1");
	}
});

test("a background command prints its end time in milliseconds with the platform's own tools", () => {
	assert.equal(shellClock("linux"), "$(date +%s%3N)");
	assert.equal(shellClock("win32"), "$(date +%s%3N)", "Git Bash's GNU date prints milliseconds");
	assert.match(shellClock("darwin"), /perl -MTime::HiRes=time/, "macOS's BSD date can't");
});

test("the engine is the process that last logged its start as the engine", () => {
	const lines = [
		'{"type":"start","at":"2026-12-06T10:00:00.000Z","role":"host","pid":10,"runtime":"bun"}',
		'{"type":"start","at":"2026-12-06T10:00:01.000Z","role":"engine","pid":11,"runtime":"bun"}',
		'{"type":"block","at":"2026-12-06T10:01:00.000Z","role":"engine","pid":11,"durationMs":80}',
		'{"type":"start","at":"2026-12-06T10:02:00.000Z","role":"engine","pid":12,"runtime":"bun"}',
		'{"type":"start","at":"2026-12-06T10:02:01.000Z","role":"eng',
	];
	assert.equal(enginePidFrom(lines), 12, "a restarted engine is followed");
	assert.equal(enginePidFrom(lines.slice(0, 1)), undefined);
});

test("Linux: thread CPU from /proc stat lines, with the engine's own thread as MAIN", () => {
	const stat = (tid: number, name: string, utime: number, stime: number): string =>
		`${tid} (${name}) S 1 1 1 0 -1 4194560 100 0 0 0 ${utime} ${stime} 0 0 20 0 30 0 100`;
	const cpu = parseLinuxThreads(
		500,
		[
			{ tid: 500, stat: stat(500, "atomic", 300, 50), comm: "atomic\n" },
			{ tid: 501, stat: stat(501, "Worker", 120, 30), comm: "Worker\n" },
			{ tid: 502, stat: stat(502, "Bun Pool 1", 10, 0), comm: "Bun Pool 1\n" },
			{ tid: 503, stat: stat(503, "Worker", 40, 10), comm: "Worker\n" },
		],
		100,
	);
	assert.deepEqual(cpu, { MAIN: 3.5, Worker: 2, "Bun Pool 1": 0.1 });
});

test("macOS: thread CPU from ps -M, with the first thread as MAIN and the unnamed rest as other", () => {
	const output = [
		"USER      PID   TT   %CPU STAT PRI     STIME     UTIME COMMAND",
		"runner   4242   ??   12.0 S    31T   0:01.50   0:10.25 /Users/runner/work/_temp/atomic/atomic --internal-engine",
		"         4242         0.0 S    31T   0:00.10   0:00.40",
		"         4242         3.0 S    31T   0:00.20   1:02.30",
		"         4242         0.0 S    31T   1:00:00.00   0:00.00",
		"",
	].join("\n");
	assert.deepEqual(parseMacThreads(output), { MAIN: 11.75, other: 0.5 + 62.5 + 3600 });
	assert.deepEqual(parseMacThreads("USER PID TT %CPU STAT PRI STIME UTIME COMMAND\n"), {}, "an ended process");
});

test("Windows: thread CPU from Get-Process, with the thread that started first as MAIN", () => {
	const output = [
		"1240\t638680000000000100\t3.25",
		"1234\t638680000000000000\t12.5",
		"1250\t638680000000000200\t0.75",
		"",
	].join("\r\n");
	assert.deepEqual(parseWindowsThreads(output), { MAIN: 12.5, other: 4 });
	assert.deepEqual(parseWindowsThreads("Get-Process : Cannot find a process with the process identifier 9.\r\n"), {});
});

test("the run's processes: by HOME on macOS, and the --bin executable's process tree on Windows", () => {
	const ps = [
		"  101 /usr/bin/ssh-agent HOME=/Users/runner PATH=/usr/bin",
		"  202 /tmp/smoke/atomic/atomic HOME=/tmp/run/home TMPDIR=/tmp/run/tmp",
		"  203 /tmp/smoke/atomic/atomic --internal-engine PATH=/usr/bin HOME=/tmp/run/home",
		"  204 /bin/bash -c sleep 3 HOME=/tmp/run/home2",
	].join("\n");
	assert.deepEqual(parseMacProcessesWithHome(ps, "/tmp/run/home"), [202, 203]);

	const cim = [
		"4\t0\t",
		"900\t4\tC:\\Users\\me\\.atomic\\bin\\atomic.exe",
		"1000\t900\tC:\\run\\atomic\\Atomic.exe",
		"1010\t1000\tC:\\run\\atomic\\atomic.exe",
		"1020\t1010\tC:\\Program Files\\Git\\usr\\bin\\bash.exe",
		"1030\t1020\tC:\\Program Files\\Git\\usr\\bin\\sleep.exe",
		"1100\t4\tC:\\Windows\\explorer.exe",
	].join("\r\n");
	assert.deepEqual(
		parseWindowsProcessTree(cim, "C:\\run\\atomic\\atomic.exe").sort(),
		[1000, 1010, 1020, 1030],
		"the developer's own atomic.exe at another path is left alone",
	);
});
