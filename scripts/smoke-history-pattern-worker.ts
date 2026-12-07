/**
 * Checks that a built `atomic` binary matches a slow history:// search pattern on a pattern worker rather than on the
 * thread that runs the engine. The source build and the compiled binary load the native search engine and the worker
 * script differently, so a test of the source build alone cannot show the binary does the same.
 *
 * The script searches one session whose text keeps the regex engine off its fast path. Matching the whole session takes
 * over a second of CPU; a check passes when the process's other threads used more of it than its main thread did.
 *
 * - On every platform, an extension in Atomic's engine searches the session after the native search engine's package
 *   is registered as a runtime module, as Atomic registers its own packages once a built-in extension loads. Resolving
 *   the package then answers with its name instead of its file, which no pattern worker can load (#7111). The extension
 *   reads the engine's own CPU time and its main thread's around the search.
 * - On Linux, `atomic storage search-session` searches a store file that holds the session, while the script reads the
 *   CPU time of each of that process's threads from /proc. That command loads no extension.
 *
 * Usage: bun run scripts/smoke-history-pattern-worker.ts <path-to-atomic-binary>
 *
 * Under Node, as the macOS and Alpine archive smokes run it, `node scripts/smoke-history-pattern-worker.ts
 * <path-to-atomic-binary>` runs the engine check only: the `storage search-session` check writes its store with
 * Atomic's sources, which need Bun.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ENTRIES = 600;
const LINES_PER_ENTRY = 2_000;
/** Text with a non-ASCII letter: the pattern's word boundary then takes the regex engine's slower path. */
const LINE = "lörem ipsum dolor 12345\n";
const PATTERN = "\\w+\\b \\d{7}q";
const SESSION_ID = "slow";
const MATCH = `history://sessions/${SESSION_ID}:${ENTRIES}: code 1234567q`;
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const STORAGE = resolve(import.meta.dirname, "..", "packages/coding-agent/src/core/storage");
const SAMPLE_MS = 20;
/** The most history calls the engine check makes, following each call's continue URL, before it gives up. */
const MAX_SEARCH_CALLS = 20;
const TIMEOUT_MS = 120_000;
/** Importing the session writes about 30 MB into a new store; well under a minute anywhere. */
const IMPORT_TIMEOUT_MS = 60_000;

interface ThreadTime {
	readonly name: string;
	readonly ticks: number;
}

interface SearchTimes {
	readonly mainMs: number;
	/** The CPU time of the process's other threads: its pattern workers, when the search uses them. */
	readonly otherMs: number;
}

/** Each live thread's CPU time in clock ticks (user + system), read from /proc/<pid>/task/<tid>/stat. */
function threadTimes(pid: number): Map<string, ThreadTime> {
	const times = new Map<string, ThreadTime>();
	let tids: string[];
	try {
		tids = readdirSync(`/proc/${pid}/task`);
	} catch {
		return times;
	}
	for (const tid of tids) {
		try {
			const stat = readFileSync(`/proc/${pid}/task/${tid}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			const name = readFileSync(`/proc/${pid}/task/${tid}/comm`, "utf8").trim();
			// Fields after the name start at field 3 (state); utime and stime are fields 14 and 15.
			times.set(tid, { name, ticks: Number(fields[11]) + Number(fields[12]) });
		} catch {}
	}
	return times;
}

/** The CPU time the threads of `pid` used, the last time each was seen: its main thread's and its workers'. */
function searchTimes(pid: number, last: ReadonlyMap<string, ThreadTime>): SearchTimes {
	const msPerTick = 1000 / 100;
	let mainMs = 0;
	let otherMs = 0;
	for (const [tid, { name, ticks }] of last) {
		if (tid === String(pid)) mainMs += ticks * msPerTick;
		else if (name === "Worker") otherMs += ticks * msPerTick;
	}
	return { mainMs, otherMs };
}

function sessionHeader(cwd: string, version: number) {
	return { id: SESSION_ID, version, createdAt: new Date(BASE).toISOString(), cwd };
}

function sessionEntries() {
	return Array.from({ length: ENTRIES }, (_, index) => ({
		type: "message",
		id: `e${index + 1}`,
		parentId: index === 0 ? null : `e${index}`,
		timestamp: new Date(BASE + (index + 1) * 1000).toISOString(),
		message: {
			role: "user",
			content: `${index + 1 === ENTRIES ? "code 1234567q\n" : ""}${LINE.repeat(LINES_PER_ENTRY)}`,
			timestamp: BASE + (index + 1) * 1000,
		},
	}));
}

async function createStore(file: string, cwd: string): Promise<void> {
	const { openNodeSqliteDatabase } = await import(join(STORAGE, "node-sqlite.ts"));
	const { SqlSessionStore } = await import(join(STORAGE, "session/sql-session-store.ts"));
	const { SESSION_FORMAT_VERSION } = await import(join(STORAGE, "session/types.ts"));
	const raw = await openNodeSqliteDatabase(file);
	const store = await SqlSessionStore.open(raw);
	try {
		await store.create(sessionHeader(cwd, SESSION_FORMAT_VERSION), sessionEntries());
	} finally {
		await store.close();
		await raw.close();
	}
}

/**
 * An extension that, when its session starts, searches the session and writes what it found and the CPU time the
 * engine's main thread and the whole engine used while it searched.
 */
function searchExtension(resultFile: string): string {
	return `import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const RESULT = ${JSON.stringify(resultFile)};
const write = (record) => appendFileSync(RESULT, JSON.stringify(record) + "\\n");
const ms = ({ user, system }) => (user + system) / 1000;

export default function (atomic) {
	// Register the native search engine's package as a runtime module, as Atomic does with its own packages once a
	// built-in extension loads, so the search below meets what a search in such a session meets.
	const natives = createRequire(pathToFileURL(process.execPath).href)("@bastani/atomic-natives");
	Bun.plugin({
		name: "pattern-worker-smoke",
		setup(build) {
			build.module("@bastani/atomic-natives", () => ({ exports: natives, loader: "object" }));
		},
	});
	atomic.on("session_start", async (_event, ctx) => {
		try {
			const mainBefore = process.threadCpuUsage();
			const processBefore = process.cpuUsage();
			const started = performance.now();
			// A call stops at its time budget with a continue URL, as a slower machine's does: follow it, as a model would.
			let url = ${JSON.stringify(`history://sessions/${SESSION_ID}`)};
			let text = "";
			let calls = 0;
			while (url !== undefined && calls < ${MAX_SEARCH_CALLS}) {
				calls++;
				const page = String(
					await ctx.internalResourceRouter.search(url, {
						pattern: ${JSON.stringify(PATTERN)},
						ignoreCase: false,
						literal: false,
						contextBefore: 0,
						contextAfter: 0,
					}),
				);
				text += page + "\\n";
				url = /continue with (history:\\/\\/\\S+?)[\\]\\s]/.exec(page)?.[1];
			}
			const mainMs = ms(process.threadCpuUsage(mainBefore));
			const processMs = ms(process.cpuUsage(processBefore));
			write({ text, mainMs, otherMs: processMs - mainMs, calls, wallMs: performance.now() - started });
		} catch (error) {
			write({ error: String(error?.stack ?? error) });
		}
	});
}
`;
}

function collectOutput(child: ChildProcess): () => string {
	let output = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		output += chunk.toString("utf8");
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		output += chunk.toString("utf8");
	});
	return () => output;
}

/**
 * Atomic gets only what it needs, as in the delivery smoke: no agent directory, storage choice or credential of this
 * shell reaches it, so it reads and writes only the home it is given.
 */
function atomicEnv(home: string, tmp: string): Record<string, string> {
	const kept = (names: readonly string[]) =>
		Object.fromEntries(names.flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])));
	const atomic = { ATOMIC_OFFLINE: "1", ATOMIC_SKIP_VERSION_CHECK: "1", ATOMIC_TELEMETRY: "0" };
	if (process.platform === "win32") {
		// What Windows programs need to start, with a home and temporary folders of the run's own.
		return {
			...kept(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "USERNAME"]),
			USERPROFILE: home,
			HOME: home,
			APPDATA: join(home, "AppData", "Roaming"),
			LOCALAPPDATA: join(home, "AppData", "Local"),
			TEMP: tmp,
			TMP: tmp,
			...atomic,
		};
	}
	return {
		PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
		SHELL: process.env.SHELL ?? "/bin/sh",
		LANG: process.env.LANG ?? "C.UTF-8",
		...kept(["USER", "LOGNAME"]),
		HOME: home,
		TMPDIR: tmp,
		...atomic,
	};
}

/**
 * How `child` ended: its exit code, or `timedOut` once it ran `ms` and was killed. `close` comes after the process exits
 * and its output streams end; a binary that could not start emits `error`.
 */
function finished(
	child: ChildProcess,
	ms: number,
): Promise<{ readonly code: number | null; readonly timedOut: boolean }> {
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, ms);
	return new Promise<{ readonly code: number | null; readonly timedOut: boolean }>((done, fail) => {
		child.once("error", fail);
		child.once("close", (code) => done({ code, timedOut }));
	}).finally(() => clearTimeout(timeout));
}

async function searchWithCommand(binary: string, dir: string, env: Record<string, string>): Promise<SearchTimes> {
	const file = join(dir, "sessions.sqlite");
	await createStore(file, dir);
	const child = spawn(binary, ["storage", "search-session", file, SESSION_ID, PATTERN], {
		cwd: dir,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const output = collectOutput(child);
	const last = new Map<string, ThreadTime>();
	const sampler = setInterval(() => {
		if (child.pid === undefined) return;
		for (const [tid, time] of threadTimes(child.pid)) last.set(tid, time);
	}, SAMPLE_MS);
	const { code } = await finished(child, TIMEOUT_MS).finally(() => clearInterval(sampler));
	if (code !== 0 || !output().includes(MATCH)) {
		throw new Error(`The search exited ${code} without the expected match ${JSON.stringify(MATCH)}:\n${output()}`);
	}
	return searchTimes(child.pid!, last);
}

async function searchInEngine(
	binary: string,
	dir: string,
	home: string,
	env: Record<string, string>,
): Promise<SearchTimes> {
	const exported = join(dir, "session.jsonl");
	writeFileSync(
		exported,
		// `--import` takes a format-4 export.
		`${[{ type: "session", ...sessionHeader(dir, 4) }, ...sessionEntries()].map((line) => JSON.stringify(line)).join("\n")}\n`,
	);
	const importer = spawn(binary, ["--import", exported], { cwd: dir, env, stdio: ["ignore", "pipe", "pipe"] });
	const imported = collectOutput(importer);
	const importEnd = await finished(importer, IMPORT_TIMEOUT_MS);
	if (importEnd.timedOut || importEnd.code !== 0) {
		const ended = importEnd.timedOut ? `did not end within ${IMPORT_TIMEOUT_MS} ms` : `exited ${importEnd.code}`;
		throw new Error(`Importing the session ${ended}:\n${imported()}`);
	}

	const resultFile = join(dir, "engine-search.jsonl");
	const extensions = join(home, ".atomic", "agent", "extensions");
	mkdirSync(extensions, { recursive: true });
	writeFileSync(join(extensions, "pattern-worker-smoke.js"), searchExtension(resultFile));
	const child = spawn(binary, ["--mode", "rpc"], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
	const output = collectOutput(child);
	const result = ():
		| { text?: string; error?: string; mainMs?: number; otherMs?: number; calls?: number; wallMs?: number }
		| undefined =>
		existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, "utf8").split("\n")[0]!) : undefined;
	// The engine ends once its input does, after its session's handlers have run.
	const waiter = setInterval(() => {
		if (existsSync(resultFile)) child.stdin?.end();
	}, SAMPLE_MS);
	const { code, timedOut } = await finished(child, TIMEOUT_MS).finally(() => clearInterval(waiter));
	const done = result();
	if (!done?.text?.includes(MATCH)) {
		throw new Error(
			`The engine's search, exited ${code}, did not find ${JSON.stringify(MATCH)}: ${JSON.stringify(done)}\n${output()}`,
		);
	}
	if (timedOut || code !== 0) {
		const ended = timedOut ? `did not end within ${TIMEOUT_MS} ms` : `exited ${code}`;
		throw new Error(`The engine found the match, but ${ended} once its input ended:\n${output()}`);
	}
	console.log(`A search in the engine: ${done.calls} history calls in ${Math.round(done.wallMs!)} ms.`);
	return { mainMs: done.mainMs!, otherMs: done.otherMs! };
}

function check(label: string, { mainMs, otherMs }: SearchTimes): void {
	console.log(`${label}: main thread ${Math.round(mainMs)} ms, other threads ${Math.round(otherMs)} ms of CPU.`);
	if (otherMs <= mainMs) {
		throw new Error(
			`${label}: the binary matched the slow pattern on its main thread: ${Math.round(mainMs)} ms there, ${Math.round(otherMs)} ms on its other threads.`,
		);
	}
}

async function main(): Promise<void> {
	const binary = process.argv[2];
	if (!binary || process.argv.length !== 3) {
		throw new Error("Usage: bun run scripts/smoke-history-pattern-worker.ts <path-to-atomic-binary>");
	}
	const dir = mkdtempSync(join(tmpdir(), "atomic-pattern-worker-smoke-"));
	try {
		const tmp = join(dir, "tmp");
		const commandHome = join(dir, "home");
		const engineHome = join(dir, "engine-home");
		for (const each of [tmp, commandHome, engineHome]) mkdirSync(each);
		if (process.platform !== "linux") {
			console.log(
				"atomic storage search-session: skipped, as another process's threads are read from /proc on Linux only.",
			);
		} else if (process.versions.bun === undefined) {
			console.log(
				"atomic storage search-session: skipped, as its store is written with Atomic's sources, which need Bun.",
			);
		} else {
			check(
				"atomic storage search-session",
				await searchWithCommand(resolve(binary), dir, atomicEnv(commandHome, tmp)),
			);
		}
		check(
			"A search in the engine",
			await searchInEngine(resolve(binary), dir, engineHome, atomicEnv(engineHome, tmp)),
		);
		console.log("The binary matched the slow pattern on a pattern worker.");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

await main();
