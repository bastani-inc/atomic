import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "vitest";
import {
	atomicEnvironment,
	countStopped,
	enginePidFrom,
	loggedStartsFrom,
	parseLinuxThreads,
	parseMacProcessesWithHome,
	parseMacThreads,
	parseWindowsRunProcesses,
	parseWindowsThreads,
	runFolderParent,
	runProcesses,
	shellClock,
	smokePlatform,
	stopProcesses,
	windowsStopScript,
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

test("on macOS the run's folder is in /tmp, so the Intercom socket under its home fits a Unix socket path", () => {
	const macTemp = "/var/folders/qj/_ngr82lx4x3fnqdj5q8bp_4h0000gn/T";
	const socket = (parent: string): string =>
		`${parent}/atomic-delivery-smoke-xsssXb/home/.atomic/agent/intercom/broker.sock`;
	assert.ok(socket(macTemp).length > 104, "the per-user temp folder is too long");
	assert.ok(socket(runFolderParent("darwin", macTemp)).length <= 104);
	assert.equal(runFolderParent("linux", "/tmp/x"), "/tmp/x");
	assert.equal(runFolderParent("win32", "C:\\Temp"), "C:\\Temp");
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

test("macOS: the run's processes are the ones whose environment has the run's HOME, not its arguments", () => {
	const at = "Sun Dec  6 21:14:05 2026";
	const later = "Sun Dec  6 21:14:09 2026";
	const withoutEnvironment = [
		`  101 ${at} /usr/bin/ssh-agent`,
		`  202 ${at} /tmp/smoke/atomic/atomic`,
		`  203 ${at} /tmp/smoke/atomic/atomic --internal-engine`,
		`  204 ${at} /bin/bash -c sleep 3`,
		`  205 ${at} /usr/bin/grep HOME=/tmp/run/home`,
		`  206 ${at} /bin/sleep 5`,
		`  207 ${at} /bin/sleep 5`,
	].join("\n");
	const withEnvironment = [
		`  101 ${at} /usr/bin/ssh-agent HOME=/Users/runner PATH=/usr/bin`,
		`  202 ${at} /tmp/smoke/atomic/atomic HOME=/tmp/run/home TMPDIR=/tmp/run/tmp`,
		`  203 ${at} /tmp/smoke/atomic/atomic --internal-engine PATH=/usr/bin HOME=/tmp/run/home`,
		`  204 ${at} /bin/bash -c sleep 3 HOME=/tmp/run/home2`,
		// Another user's search whose arguments hold the run's HOME, with a HOME of its own.
		`  205 ${at} /usr/bin/grep HOME=/tmp/run/home HOME=/Users/me`,
		// A different command whose text only begins with the first read's arguments.
		`  206 ${at} /bin/sleep 50 HOME=/tmp/run/home`,
		// Its id went to a process that started later, between the two reads.
		`  207 ${later} /bin/sleep 5 HOME=/tmp/run/home`,
	].join("\n");
	assert.deepEqual(parseMacProcessesWithHome(withEnvironment, withoutEnvironment, "/tmp/run/home"), [202, 203]);
});

test("Windows: the run's processes are the ones that logged their start in its event-loop log, and those below them", () => {
	const at = (seconds: number): string => new Date(Date.UTC(2026, 11, 6, 10, 0, seconds)).toISOString();
	// Windows file times: 100 ns intervals since 1601. 10:00:00 UTC on 2026-12-06 is 134,410,248,000,000,000.
	const fileTime = (seconds: number): string => String(134_410_248_000_000_000n + BigInt(seconds) * 10_000_000n);
	const starts = loggedStartsFrom([
		`{"type":"start","at":"${at(10)}","role":"host","pid":1000,"runtime":"bun"}`,
		`{"type":"start","at":"${at(11)}","role":"engine","pid":1010,"runtime":"bun"}`,
		`{"type":"start","at":"${at(12)}","role":"engine","pid":1040,"runtime":"bun"}`,
	]);
	const bin = "C:\\run\\atomic\\atomic.exe";
	const row = (pid: number, parent: number, createdSeconds: number, path: string): string =>
		`${pid}\t${parent}\t${fileTime(createdSeconds)}\t${path}`;
	const cim = [
		"4\t0\t0\t",
		// This run: the host and the engine logged their starts; a shell and its command run below the engine.
		row(1000, 900, 9, "C:\\run\\atomic\\Atomic.exe"),
		row(1010, 1000, 10, bin),
		row(1020, 1010, 30, "C:\\Program Files\\Git\\usr\\bin\\bash.exe"),
		row(1030, 1020, 31, "C:\\Program Files\\Git\\usr\\bin\\sleep.exe"),
		// Another session running the same installed binary, with its own shell: never logged here.
		row(2000, 4, 5, bin),
		row(2010, 2000, 20, "C:\\Program Files\\Git\\usr\\bin\\bash.exe"),
		// A process that took the id of this run's ended engine 1040 after that engine logged its start.
		row(1040, 4, 40, bin),
		row(1050, 1040, 41, "C:\\Windows\\System32\\conhost.exe"),
		// A process from before the run whose parent id the run's host now has.
		row(3000, 1000, 1, "C:\\Windows\\System32\\svchost.exe"),
		row(1100, 4, 2, "C:\\Windows\\explorer.exe"),
	].join("\r\n");
	assert.deepEqual(
		parseWindowsRunProcesses(cim, starts, bin).sort((a, b) => a.pid - b.pid),
		[
			{ pid: 1000, creation: "134410248090000000" },
			{ pid: 1010, creation: "134410248100000000" },
			{ pid: 1020, creation: "134410248300000000" },
			{ pid: 1030, creation: "134410248310000000" },
		],
	);
	assert.deepEqual(parseWindowsRunProcesses(cim, [], bin), [], "with no logged start, nothing is the run's");
});

test("Windows: creation times compare exactly, and a process created within its logged start's millisecond is left out", () => {
	// 10:00:10.000 UTC on 2026-12-06 as a file time, and an offset in 100 ns ticks from it.
	const startOfMs = 134_410_248_100_000_000n;
	const tick = (offset: bigint): string => String(startOfMs + offset);
	const starts = loggedStartsFrom([`{"type":"start","at":"2026-12-06T10:00:10.000Z","role":"engine","pid":500}`]);
	const bin = "C:\\run\\atomic.exe";
	const rows = (lines: readonly [number, number, string][]): string =>
		lines.map(([pid, parent, creation]) => `${pid}\t${parent}\t${creation}\t${bin}`).join("\r\n");
	const pids = (lines: readonly [number, number, string][]): number[] =>
		parseWindowsRunProcesses(rows(lines), starts, bin)
			.map((found) => found.pid)
			.sort((x, y) => x - y);

	assert.deepEqual(pids([[500, 4, tick(-1n)]]), [500], "created a tick before the logged millisecond");
	assert.deepEqual(pids([[500, 4, tick(0n)]]), [], "created within the logged millisecond: can't tell, left out");
	assert.deepEqual(pids([[500, 4, tick(10n)]]), [], "created a microsecond after the logged start");

	const parent: [number, number, string] = [500, 4, tick(-5_000n)];
	assert.deepEqual(pids([parent, [510, 500, tick(-4_999n)]]), [500, 510], "a child created a tick after its parent");
	assert.deepEqual(pids([parent, [510, 500, tick(-5_000n)]]), [500], "a child created at its parent's own tick");
	assert.deepEqual(pids([parent, [510, 500, tick(-5_010n)]]), [500], "a child a microsecond older than its parent");
});

test("Windows: each process is stopped through a handle held open, and only while its creation time is exactly the one found", () => {
	const script = windowsStopScript([{ pid: 4242, creation: "134410248090000000" }]);
	assert.match(script, /'4242:134410248090000000'\.Split\(','\)/, "one process is still a list of one");
	// The handle is held before the creation time is read again, and the stop goes through that handle.
	const held = script.indexOf("$null = $p.Handle");
	const reread = script.indexOf("Get-CimInstance Win32_Process");
	assert.ok(held > 0 && held < reread && reread < script.indexOf("$p.Kill()"));
	// The same field, read the same way as the search reads it, compared exactly.
	assert.match(script, /\$_\.CreationDate\.ToFileTimeUtc\(\)/);
	assert.match(script, /\$now\[\$id\] -eq \$created/);
	assert.doesNotMatch(script, /Abs|-le|-ge|StartTime/);
	assert.equal(countStopped("stopped 4242\r\nchanged 4250\r\ngone 4260\r\nstopped 4270\r\n"), 2);
});

test.skipIf(process.platform !== "linux")(
	"Linux: a process is stopped only while its HOME is still the run's",
	async () => {
		const start = (home: string) => spawn("sleep", ["30"], { env: { PATH: process.env.PATH ?? "", HOME: home } });
		const ours = start("/tmp/delivery-smoke-run/home");
		const other = start("/tmp/delivery-smoke-other/home");
		try {
			await new Promise((resolve) => setTimeout(resolve, 200));
			const stopped = await stopProcesses("linux", "/tmp/delivery-smoke-run/home", [
				{ pid: ours.pid as number },
				{ pid: other.pid as number },
			]);
			assert.equal(stopped, 1);
			const [, signal] = (await once(ours, "exit")) as [number | null, string | null];
			assert.equal(signal, "SIGKILL");
			assert.equal(other.exitCode, null, "another run's process keeps running");
		} finally {
			ours.kill("SIGKILL");
			other.kill("SIGKILL");
		}
	},
);

test.skipIf(process.platform !== "win32")(
	"Windows: a found process is stopped, and one whose creation time no longer matches keeps running",
	async () => {
		const start = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { windowsHide: true });
		const ours = start();
		const changed = start();
		const oursExited = once(ours, "exit");
		try {
			await new Promise((resolve) => setTimeout(resolve, 500));
			// Each child stands in for an Atomic process that logged its start a moment after it was created.
			const run = (pid: number) => ({
				home: "",
				executable: process.execPath,
				starts: [{ pid, role: "host", atMs: Date.now() + 1000 }],
			});
			// The search can also find a console host that Windows started below a child: only the child is stopped here.
			const search = async (pid: number) =>
				(await runProcesses("win32", run(pid), process.pid)).find((found) => found.pid === pid);
			const found = await search(ours.pid as number);
			const other = await search(changed.pid as number);
			assert.ok(found?.creation && other?.creation, "the search reads each process's creation time");
			const later = String(BigInt(other.creation) + 1n);
			assert.equal(await stopProcesses("win32", "", [found, { pid: other.pid, creation: later }]), 1);
			await oursExited;
			assert.equal(changed.exitCode, null, "a process whose creation time differs keeps running");
		} finally {
			ours.kill();
			changed.kill();
		}
	},
	60_000,
);

test("macOS: the smoke signals none of the run's processes; it leaves them to end and reports any that don't", async () => {
	const process_ = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { windowsHide: true });
	try {
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(await stopProcesses("darwin", "/tmp/delivery-smoke-run/home", [{ pid: process_.pid as number }]), 0);
		assert.equal(process_.exitCode, null);
		assert.equal(process_.signalCode, null);
	} finally {
		process_.kill("SIGKILL");
	}
});

test.skipIf(process.platform !== "linux")(
	"Linux: a run's process that ended between the search and the stop is not signalled",
	async () => {
		const home = "/tmp/delivery-smoke-ended/home";
		const ended = spawn("sleep", ["30"], { env: { PATH: process.env.PATH ?? "", HOME: home } });
		await new Promise((resolve) => setTimeout(resolve, 200));
		const found = await runProcesses("linux", { home, executable: "", starts: [] }, process.pid);
		assert.deepEqual(
			found.map((one) => one.pid),
			[ended.pid],
		);
		const exited = once(ended, "exit");
		ended.kill("SIGKILL");
		await exited;
		assert.equal(await stopProcesses("linux", home, found), 0);
	},
);
