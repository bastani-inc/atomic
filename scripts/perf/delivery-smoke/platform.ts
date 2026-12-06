/**
 * What the delivery smoke does differently on Linux, macOS and Windows: the environment Atomic runs with, how the
 * engine's threads are sampled, and how the run's processes are found and stopped. The parsers are pure, so the unit
 * tests can feed them each platform's output.
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type SmokePlatform = "linux" | "darwin" | "win32";

export function smokePlatform(platform: NodeJS.Platform): SmokePlatform | undefined {
	return platform === "linux" || platform === "darwin" || platform === "win32" ? platform : undefined;
}

/** Variables a Windows program needs to start and to find Git Bash, copied when the caller has them. */
const WINDOWS_PASSTHROUGH = [
	"SystemRoot",
	"SystemDrive",
	"windir",
	"ComSpec",
	"PATHEXT",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"ProgramW6432",
	"CommonProgramFiles",
	"ProgramData",
	"PROCESSOR_ARCHITECTURE",
	"NUMBER_OF_PROCESSORS",
	"OS",
	"USERNAME",
	"USERDOMAIN",
] as const;

/**
 * The environment Atomic runs with: the run's home and temp folders, offline, and only what the platform needs from
 * `inherited`, so no provider key or CI token reaches it. On Windows Atomic finds its home through USERPROFILE.
 */
export function atomicEnvironment(
	platform: SmokePlatform,
	inherited: Readonly<Record<string, string | undefined>>,
	home: string,
	tmp: string,
): Record<string, string> {
	const copy = (names: readonly string[]): Record<string, string> =>
		Object.fromEntries(names.flatMap((name) => (inherited[name] ? [[name, inherited[name] as string]] : [])));
	const atomic = { ATOMIC_OFFLINE: "1", ATOMIC_SKIP_VERSION_CHECK: "1", ATOMIC_TELEMETRY: "0" };
	if (platform === "win32")
		return {
			...copy(WINDOWS_PASSTHROUGH),
			PATH: inherited.PATH ?? inherited.Path ?? "",
			USERPROFILE: home,
			HOME: home,
			APPDATA: join(home, "AppData", "Roaming"),
			LOCALAPPDATA: join(home, "AppData", "Local"),
			TEMP: tmp,
			TMP: tmp,
			...atomic,
		};
	return {
		PATH: inherited.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		SHELL: inherited.SHELL ?? "/bin/bash",
		LANG: inherited.LANG ?? "C.UTF-8",
		...copy(["USER", "LOGNAME"]),
		HOME: home,
		TMPDIR: tmp,
		...atomic,
	};
}

/**
 * The shell expression a subagent's background command prints its end time with, in ms since the epoch. GNU `date`
 * (Linux, and Git Bash on Windows) can print milliseconds; macOS's BSD `date` can't, so there Perl does.
 */
export function shellClock(platform: SmokePlatform): string {
	return platform === "darwin" ? `$(perl -MTime::HiRes=time -e 'printf "%d", time*1000')` : "$(date +%s%3N)";
}

/**
 * The engine's process id: the latest engine `start` record in the event-loop log Atomic writes with
 * `ATOMIC_EVENT_LOOP_BLOCK_LOG`, so a restarted engine is followed.
 */
export function enginePidFrom(eventLoopLines: readonly string[]): number | undefined {
	let pid: number | undefined;
	for (const line of eventLoopLines) {
		try {
			const record = JSON.parse(line) as { type?: string; role?: string; pid?: number };
			if (record.type === "start" && record.role === "engine" && typeof record.pid === "number") pid = record.pid;
		} catch {
			// A line the probe was still writing.
		}
	}
	return pid;
}

/** CPU seconds each thread of the engine has used, by name; `MAIN` is the engine's own thread. */
export type ThreadCpu = Record<string, number>;

/**
 * Linux: one `/proc/<pid>/task/<tid>/stat` line per thread, with its `comm`. User plus system time are fields 14 and
 * 15, counted after the `)` that ends the thread's name; the thread whose id is the process id is `MAIN`.
 */
export function parseLinuxThreads(
	pid: number,
	threads: readonly { tid: number; stat: string; comm: string }[],
	ticksPerSecond: number,
): ThreadCpu {
	const cpu: ThreadCpu = {};
	for (const thread of threads) {
		const fields = thread.stat.slice(thread.stat.lastIndexOf(") ") + 2).split(" ");
		const ticks = Number(fields[11]) + Number(fields[12]);
		if (!Number.isFinite(ticks)) continue;
		const name = thread.tid === pid ? "MAIN" : thread.comm.trim();
		cpu[name] = (cpu[name] ?? 0) + ticks / ticksPerSecond;
	}
	return cpu;
}

/** `m:ss.ss` or `h:mm:ss.ss`, as `ps` prints CPU time, in seconds. */
function psSeconds(text: string): number {
	const parts = text.split(":").map(Number);
	return parts.reduce((total, part) => total * 60 + part, 0);
}

/**
 * macOS: `ps -M -p <pid>` prints a header, then one line per thread with its system and user time (`STIME`, `UTIME`).
 * The first thread is the process's main thread, the engine's own; the others are unnamed, so they count as `other`.
 */
export function parseMacThreads(output: string): ThreadCpu {
	const cpu: ThreadCpu = {};
	let first = true;
	for (const line of output.split("\n")) {
		if (/\bPID\b/.test(line)) continue;
		const times = line.match(/\b\d+(?::\d{2}){1,2}\.\d{2}\b/g);
		if (times === null || times.length < 2) continue;
		const seconds = psSeconds(times[0] as string) + psSeconds(times[1] as string);
		const name = first ? "MAIN" : "other";
		cpu[name] = (cpu[name] ?? 0) + seconds;
		first = false;
	}
	return cpu;
}

/**
 * Windows: the PowerShell sampler prints one `id<TAB>start ticks<TAB>CPU seconds` line per thread. The thread that
 * started first is the process's main thread, the engine's own; the others are unnamed, so they count as `other`.
 */
export function parseWindowsThreads(output: string): ThreadCpu {
	const threads = output
		.split(/\r?\n/)
		.map((line) => line.trim().split("\t"))
		.filter(
			(fields) => fields.length === 3 && fields.every((field) => field !== "" && Number.isFinite(Number(field))),
		)
		.map(([, start, seconds]) => ({ start: Number(start), seconds: Number(seconds) }));
	if (threads.length === 0) return {};
	const main = threads.reduce((earliest, thread) => (thread.start < earliest.start ? thread : earliest));
	return {
		MAIN: main.seconds,
		other: threads.filter((thread) => thread !== main).reduce((sum, thread) => sum + thread.seconds, 0),
	};
}

function run(command: string, args: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			command,
			[...args],
			{ timeout: 20_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
			(error, stdout) => (error ? reject(error) : resolve(stdout)),
		);
	});
}

/** The PowerShell that prints a Windows process's threads for {@link parseWindowsThreads}. */
function windowsThreadsScript(pid: number): string {
	return (
		`$p = Get-Process -Id ${pid} -ErrorAction Stop; ` +
		`foreach ($t in $p.Threads) { try { "{0}\`t{1}\`t{2}" -f $t.Id, $t.StartTime.ToUniversalTime().Ticks, $t.TotalProcessorTime.TotalSeconds } catch {} }`
	);
}

/** The engine's CPU by thread, now. Rejects with the platform tool's error when it can't be read. */
export async function sampleThreads(platform: SmokePlatform, pid: number, ticksPerSecond: number): Promise<ThreadCpu> {
	if (platform === "linux") {
		const threads = readdirSync(`/proc/${pid}/task`).flatMap((tid) => {
			try {
				return [
					{
						tid: Number(tid),
						stat: readFileSync(`/proc/${pid}/task/${tid}/stat`, "latin1"),
						comm: readFileSync(`/proc/${pid}/task/${tid}/comm`, "latin1"),
					},
				];
			} catch {
				return []; // The thread ended between the listing and the read.
			}
		});
		return parseLinuxThreads(pid, threads, ticksPerSecond);
	}
	if (platform === "darwin") return parseMacThreads(await run("ps", ["-M", "-p", String(pid)]));
	return parseWindowsThreads(
		await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsThreadsScript(pid)]),
	);
}

/** macOS: the processes whose environment has HOME=`home`, from `ps -E` lines (`<pid> <command> <environment>`). */
export function parseMacProcessesWithHome(output: string, home: string): number[] {
	return output.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s(.*)$/.exec(line);
		if (match === null) return [];
		const environment = ` ${match[2]} `;
		return environment.includes(` HOME=${home} `) ? [Number(match[1])] : [];
	});
}

/**
 * Windows: the process ids that run `executable` and every process below them, from the PowerShell sampler's
 * `pid<TAB>parent pid<TAB>executable path` lines. Paths compare case-insensitively, as Windows paths do.
 */
export function parseWindowsProcessTree(output: string, executable: string): number[] {
	const rows = output
		.split(/\r?\n/)
		.map((line) => line.split("\t"))
		.filter((fields) => fields.length >= 2 && /^\d+$/.test(fields[0] ?? "") && /^\d+$/.test(fields[1] ?? ""))
		.map(([pid, parent, path]) => ({
			pid: Number(pid),
			parent: Number(parent),
			path: (path ?? "").trim().toLowerCase(),
		}));
	const found = new Set(rows.filter((row) => row.path === executable.toLowerCase()).map((row) => row.pid));
	for (let grew = true; grew; ) {
		grew = false;
		for (const row of rows) {
			if (!found.has(row.pid) && found.has(row.parent)) {
				found.add(row.pid);
				grew = true;
			}
		}
	}
	return [...found];
}

/**
 * The processes of this run, to stop at its end. Linux and macOS: every process whose HOME is the run's own home, so
 * a developer's own Atomic is never one of them. Windows, where another process's environment can't be read: every
 * process running the smoke's `--bin` executable and the processes below them.
 */
export async function runProcesses(
	platform: SmokePlatform,
	home: string,
	executable: string,
	self: number,
): Promise<number[]> {
	if (platform === "linux") {
		const pids: number[] = [];
		for (const name of readdirSync("/proc")) {
			if (!/^\d+$/.test(name) || Number(name) === self) continue;
			try {
				if (readFileSync(`/proc/${name}/environ`, "latin1").split("\0").includes(`HOME=${home}`))
					pids.push(Number(name));
			} catch {
				// The process ended or belongs to another user.
			}
		}
		return pids;
	}
	if (platform === "darwin")
		return parseMacProcessesWithHome(await run("ps", ["-axwwE", "-o", "pid=,command="]), home).filter(
			(pid) => pid !== self,
		);
	const script =
		'Get-CimInstance Win32_Process | ForEach-Object { "{0}`t{1}`t{2}" -f $_.ProcessId, $_.ParentProcessId, $_.ExecutablePath }';
	return parseWindowsProcessTree(
		await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]),
		executable,
	).filter((pid) => pid !== self);
}

/** Stops `pids` at once, with every process below them on Windows. */
export async function stopProcesses(platform: SmokePlatform, pids: readonly number[]): Promise<void> {
	for (const pid of pids) {
		try {
			if (platform === "win32") await run("taskkill.exe", ["/F", "/T", "/PID", String(pid)]);
			else process.kill(pid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
}
