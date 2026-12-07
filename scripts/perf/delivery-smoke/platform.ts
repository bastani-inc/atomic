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

/**
 * The folder the run's own folder goes in, holding its Atomic home. On macOS it is `/tmp`, not the per-user temp
 * folder (`/var/folders/.../T/`): from there, the Intercom socket under the run's home would be longer than the 104
 * bytes a macOS Unix socket path allows, and Atomic's subagents couldn't reach the main session.
 */
export function runFolderParent(platform: SmokePlatform, systemTemp: string): string {
	return platform === "darwin" ? "/tmp" : systemTemp;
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

/** A process start that Atomic logged in the run's event-loop log (`ATOMIC_EVENT_LOOP_BLOCK_LOG`). */
export interface LoggedStart {
	readonly pid: number;
	readonly role: string;
	/** When the process logged its start, in ms since the epoch. */
	readonly atMs: number;
}

/** Every process start in the run's event-loop log, oldest first. Only this run's Atomic processes write there. */
export function loggedStartsFrom(eventLoopLines: readonly string[]): LoggedStart[] {
	return eventLoopLines.flatMap((line) => {
		try {
			const record = JSON.parse(line) as { type?: string; role?: string; pid?: number; at?: string };
			const atMs = Date.parse(record.at ?? "");
			return record.type === "start" && typeof record.pid === "number" && Number.isFinite(atMs)
				? [{ pid: record.pid, role: String(record.role), atMs }]
				: [];
		} catch {
			return []; // A line Atomic was still writing.
		}
	});
}

/** The engine's process id: the latest engine start in the run's event-loop log, so a restarted engine is followed. */
export function enginePidFrom(eventLoopLines: readonly string[]): number | undefined {
	return loggedStartsFrom(eventLoopLines)
		.filter((start) => start.role === "engine")
		.at(-1)?.pid;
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

function command(file: string, args: readonly string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		// The C locale keeps the dates `ps` prints in one format.
		const env = { ...process.env, LC_ALL: "C" };
		execFile(
			file,
			[...args],
			{ timeout: 20_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, env },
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
	if (platform === "darwin") return parseMacThreads(await command("ps", ["-M", "-p", String(pid)]));
	return parseWindowsThreads(
		await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsThreadsScript(pid)]),
	);
}

/** `<pid> <start time> <text>` lines, as `ps -o pid=,lstart=,command=` prints them, by process id. */
function psLines(output: string): Map<number, { started: string; text: string }> {
	const lines = new Map<number, { started: string; text: string }>();
	for (const line of output.split("\n")) {
		const match = /^\s*(\d+)\s+(\w{3} \w{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}) (.*)$/.exec(line);
		if (match !== null) lines.set(Number(match[1]), { started: match[2] as string, text: match[3] as string });
	}
	return lines;
}

/**
 * macOS: the processes whose environment has HOME=`home`. `ps -E` prints a process's arguments and then its
 * environment (`withEnvironment`), and `ps` without it prints only the arguments (`withoutEnvironment`); both print
 * when the process started. The environment is what follows, after a space, the arguments the other read printed for
 * the process with the same id and start time. A `HOME=` in a process's arguments doesn't count, and neither does a
 * process whose start time or arguments differ between the two reads.
 */
export function parseMacProcessesWithHome(withEnvironment: string, withoutEnvironment: string, home: string): number[] {
	const argumentsOf = psLines(withoutEnvironment);
	return [...psLines(withEnvironment)].flatMap(([pid, { started, text }]) => {
		const args = argumentsOf.get(pid);
		if (args === undefined || args.started !== started || !text.startsWith(`${args.text} `)) return [];
		return ` ${text.slice(args.text.length + 1)} `.includes(` HOME=${home} `) ? [pid] : [];
	});
}

/** 100-nanosecond intervals between 1601-01-01, where Windows file times count from, and 1970-01-01. */
const FILETIME_EPOCH_OFFSET = 116_444_736_000_000_000n;

/** The start of the millisecond `ms` (since 1970) as a Windows file time (100 ns intervals since 1601). */
function fileTimeOf(ms: number): bigint {
	return BigInt(ms) * 10_000n + FILETIME_EPOCH_OFFSET;
}

/**
 * Windows: this run's processes, from the PowerShell sampler's `pid<TAB>parent pid<TAB>creation<TAB>executable path`
 * lines, where `creation` is the process's `Win32_Process.CreationDate` as a file time. Windows can't read another
 * process's environment, so a process is the run's when Atomic logged its start in the run's own event-loop log: its
 * id is in `starts`, it runs `executable`, and it was created before the millisecond in which it logged that start (a
 * later one reuses the id of a process that has ended, and one created within that millisecond can't be told apart, so
 * it is left out). Every process below one of them is the run's too, when it was created after its parent (an earlier
 * one names a parent id that has since been reused). Creation times compare exactly, as file times. Another session
 * running the same executable is never one of them. Paths compare case-insensitively.
 */
export function parseWindowsRunProcesses(
	output: string,
	starts: readonly LoggedStart[],
	executable: string,
): RunProcess[] {
	const rows = output
		.split(/\r?\n/)
		.map((line) => line.split("\t"))
		.filter((fields) => fields.length >= 3 && fields.slice(0, 3).every((field) => /^\d+$/.test(field)))
		.map(([pid, parent, creation, path]) => ({
			pid: Number(pid),
			parent: Number(parent),
			creation: creation as string,
			created: BigInt(creation as string),
			path: (path ?? "").trim().toLowerCase(),
		}))
		.filter((row) => row.created > 0n);
	const found = new Map<number, (typeof rows)[number]>();
	for (const row of rows) {
		const logged = starts.some((start) => start.pid === row.pid && row.created < fileTimeOf(start.atMs));
		if (logged && row.path === executable.toLowerCase()) found.set(row.pid, row);
	}
	for (let grew = true; grew; ) {
		grew = false;
		for (const row of rows) {
			const parent = found.get(row.parent);
			if (!found.has(row.pid) && parent !== undefined && row.created > parent.created) {
				found.set(row.pid, row);
				grew = true;
			}
		}
	}
	return [...found.values()].map((row) => ({ pid: row.pid, creation: row.creation }));
}

/**
 * One of the run's processes. On Windows, also its creation time as a file time, exactly as Windows reported it, which
 * tells it from a later process with the same id.
 */
export interface RunProcess {
	readonly pid: number;
	readonly creation?: string;
}

/**
 * The processes of this run, to stop at its end. Linux and macOS: every process whose HOME is the run's own home, so
 * a developer's own Atomic is never one of them. Windows: see {@link parseWindowsRunProcesses}.
 */
export async function runProcesses(
	platform: SmokePlatform,
	run: { readonly home: string; readonly executable: string; readonly starts: readonly LoggedStart[] },
	self: number,
): Promise<RunProcess[]> {
	const { home, executable, starts } = run;
	if (platform === "linux")
		return readdirSync("/proc")
			.filter((name) => /^\d+$/.test(name) && Number(name) !== self && hasLinuxHome(Number(name), home))
			.map((name) => ({ pid: Number(name) }));
	if (platform === "darwin") {
		const withoutEnvironment = await command("ps", ["-axww", "-o", "pid=,lstart=,command="]);
		const withEnvironment = await command("ps", ["-axwwE", "-o", "pid=,lstart=,command="]);
		return parseMacProcessesWithHome(withEnvironment, withoutEnvironment, home)
			.filter((pid) => pid !== self)
			.map((pid) => ({ pid }));
	}
	const script =
		"Get-CimInstance Win32_Process | ForEach-Object { " +
		"$created = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; " +
		'"{0}`t{1}`t{2}`t{3}" -f $_.ProcessId, $_.ParentProcessId, $created, $_.ExecutablePath }';
	return parseWindowsRunProcesses(
		await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]),
		starts,
		executable,
	).filter((found) => found.pid !== self);
}

function hasLinuxHome(pid: number, home: string): boolean {
	try {
		return readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(`HOME=${home}`);
	} catch {
		return false; // The process ended or belongs to another user.
	}
}

/**
 * The PowerShell that stops each of `processes` only while it is still the one that was found. It first opens every
 * process and keeps it open, which keeps Windows from giving its id to another process. Then it reads each one's
 * `Win32_Process.CreationDate` again, the same way the search for the run's processes read it, and stops a process
 * through its open handle only when that creation time is exactly the one found. A process it can't open or read, or
 * whose creation time differs, is left running. It prints `stopped`, `changed` or `gone`, and the id, for each.
 */
export function windowsStopScript(processes: readonly RunProcess[]): string {
	const targets = processes.map((target) => `${target.pid}:${target.creation ?? ""}`).join(",");
	return (
		"$held = @{}; " +
		`foreach ($target in '${targets}'.Split(',')) { $id, $created = $target.Split(':'); try { ` +
		"$p = [System.Diagnostics.Process]::GetProcessById([int]$id); $null = $p.Handle; $held[[int]$id] = @($p, $created) " +
		'} catch { "gone $id" } }; ' +
		"$now = @{}; Get-CimInstance Win32_Process | ForEach-Object { " +
		"if ($held.ContainsKey([int]$_.ProcessId) -and $_.CreationDate) { $now[[int]$_.ProcessId] = [string]$_.CreationDate.ToFileTimeUtc() } }; " +
		"foreach ($id in @($held.Keys)) { $p, $created = $held[$id]; " +
		'if ($created -ne "" -and $now[$id] -eq $created) { try { $p.Kill(); "stopped $id" } catch { "gone $id" } } else { "changed $id" } }'
	);
}

/** How many of a `windowsStopScript` run's processes it stopped. */
export function countStopped(output: string): number {
	return output.split(/\r?\n/).filter((line) => /^stopped \d+$/.test(line.trim())).length;
}

/**
 * Stops the run's `processes` and returns how many it stopped. Windows: see {@link windowsStopScript}. Linux: it reads
 * each process's HOME again just before its signal and skips one whose HOME is no longer the run's; a process that ends
 * between that read and its signal can have its id given to another process, which this doesn't detect. macOS: it
 * stops none. macOS has no way to signal a process only while it is still the one found, so the smoke leaves the run's
 * processes to end on their own and reports any that don't.
 */
export async function stopProcesses(
	platform: SmokePlatform,
	home: string,
	processes: readonly RunProcess[],
): Promise<number> {
	if (processes.length === 0) return 0;
	if (platform === "win32")
		return countStopped(
			await command("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsStopScript(processes)]),
		);
	if (platform === "darwin") return 0;
	let stopped = 0;
	for (const { pid } of processes) {
		if (!hasLinuxHome(pid, home)) continue;
		try {
			process.kill(pid, "SIGKILL");
			stopped++;
		} catch {
			// Already gone.
		}
	}
	return stopped;
}
