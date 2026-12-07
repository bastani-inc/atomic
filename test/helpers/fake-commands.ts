import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/** What one run of a fake command prints and exits with. */
export interface FakeReply {
	readonly code?: number;
	readonly stdout?: string;
	readonly stderr?: string;
	/** Seconds the run waits before it answers, as a command that hangs until it is stopped. */
	readonly sleepSeconds?: number;
	/**
	 * Seconds a process the run starts first keeps running, with the run's output still open, whether the run then
	 * answers or is stopped: as a command whose helper outlives it. It ends sooner once the fakes are disposed.
	 */
	readonly leftBehindSeconds?: number;
}

/**
 * Fake command-line tools on PATH (POSIX shells only). Each run is logged, with the folder it ran in; it answers with
 * the next reply queued for its name, or else with the reply set for every run. A fake `sudo` answers `sudo -n true`
 * itself and otherwise runs as the command it was given (by its name, whatever folder it is given in), as if that
 * command ran as root.
 */
export interface FakeCommands {
	readonly dir: string;
	/** The reply every run of `tool` gives once its queue is empty. */
	respond(tool: string, reply: FakeReply): void;
	/** Replies for the next runs of `tool`, in order. */
	queue(tool: string, replies: readonly FakeReply[]): void;
	/** Each run as the tool's name followed by its arguments. */
	calls(): string[][];
	/** The runs of one tool, as their arguments. */
	callsTo(tool: string): string[][];
	/** What `sudo` was asked to run each time, as it was given: a path, or a name for sudo to look up. */
	sudoTargets(): string[];
	/** The folder each run of `tool` ran in, in order. */
	foldersOf(tool: string): string[];
	/** The processes runs of `tool` left running (see {@link FakeReply.leftBehindSeconds}), as they started them. */
	leftBehind(tool: string): number[];
	/** The process IDs of the runs of `tool` that have answered and are exiting. */
	ended(tool: string): number[];
	clearCalls(): void;
	/** Takes the tools off PATH and removes them. */
	dispose(): void;
}

const FAKE_TOOL = `#!/bin/sh
d=$(dirname "$0"); n=$(basename "$0")
if [ "$n" = sudo ]; then
  if [ "$1" = "-n" ]; then shift; fi
  printf '%s\\036' "$1" >> "$d/sudo-targets.log"
  if [ "$(basename "$1")" = "true" ]; then exit 0; fi
  n=$(basename "$1"); shift
fi
{ printf '%s\\037%s\\036' "$n" "$(pwd)"; } >> "$d/folders.log"
{ printf '%s\\037' "$n"; for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$d/calls.log"
r="$d/$n"
next=""
if [ -d "$d/$n.queue" ]; then next=$(ls "$d/$n.queue" | sort -n | head -n 1); fi
if [ -n "$next" ]; then r="$d/$n.queue/$next/reply"; fi
if [ -f "$r.leftBehind" ]; then
  left=$(( $(cat "$r.leftBehind") * 10 ))
  ( while [ "$left" -gt 0 ] && [ -d "$d" ]; do sleep 0.1; left=$((left - 1)); done ) &
  { printf '%s\\037%s\\036' "$n" "$!"; } >> "$d/left-behind.log"
fi
if [ -f "$r.sleep" ]; then
  s=$(cat "$r.sleep")
  if [ ! -f "$r.stdout" ] && [ ! -f "$r.stderr" ] && [ ! -f "$r.code" ]; then
    # A run that only waits becomes the wait itself: stopping it stops the process the caller started, with no shell
    # or child left holding the caller's pipes. Its reply is used up first, as a run that answers uses it up.
    [ -n "$next" ] && rm -rf "$d/$n.queue/$next"
    exec sleep "$s"
  fi
  trap 'kill $! 2>/dev/null; exit 143' TERM
  sleep "$s" </dev/null >/dev/null 2>&1 & wait $!
  trap - TERM
fi
[ -f "$r.stdout" ] && cat "$r.stdout"
[ -f "$r.stderr" ] && cat "$r.stderr" >&2
code=0; [ -f "$r.code" ] && code=$(cat "$r.code")
[ -n "$next" ] && rm -rf "$d/$n.queue/$next"
{ printf '%s\\037%s\\036' "$n" "$$"; } >> "$d/ended.log"
exit $code
`;

function writeReply(base: string, reply: FakeReply): void {
	for (const [name, value] of [
		["code", reply.code],
		["stdout", reply.stdout],
		["stderr", reply.stderr],
		["sleep", reply.sleepSeconds],
		["leftBehind", reply.leftBehindSeconds],
	] as const) {
		const path = `${base}.${name}`;
		rmSync(path, { force: true });
		if (value !== undefined) writeFileSync(path, String(value));
	}
}

export function installFakeCommands(tools: readonly string[]): FakeCommands {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-fake-commands-")));
	for (const tool of tools) {
		writeFileSync(join(dir, tool), FAKE_TOOL);
		chmodSync(join(dir, tool), 0o755);
	}
	const savedPath = process.env.PATH;
	process.env.PATH = `${dir}${delimiter}${savedPath ?? ""}`;
	const fakes: FakeCommands = {
		dir,
		respond: (tool, reply) => writeReply(join(dir, tool), reply),
		queue: (tool, replies) => {
			const queueDir = join(dir, `${tool}.queue`);
			rmSync(queueDir, { recursive: true, force: true });
			replies.forEach((reply, index) => {
				mkdirSync(join(queueDir, String(index + 1)), { recursive: true });
				writeReply(join(queueDir, String(index + 1), "reply"), reply);
			});
		},
		calls: () => {
			const path = join(dir, "calls.log");
			if (!existsSync(path)) return [];
			return readFileSync(path, "utf8")
				.split("\x1e")
				.filter(Boolean)
				.map((record) => record.split("\x1f").slice(0, -1));
		},
		callsTo: (tool) =>
			fakes
				.calls()
				.filter(([name]) => name === tool)
				.map(([, ...args]) => args),
		sudoTargets: () => {
			const path = join(dir, "sudo-targets.log");
			return existsSync(path) ? readFileSync(path, "utf8").split("\x1e").filter(Boolean) : [];
		},
		foldersOf: (tool) => {
			const path = join(dir, "folders.log");
			if (!existsSync(path)) return [];
			return readFileSync(path, "utf8")
				.split("\x1e")
				.filter(Boolean)
				.map((record) => record.split("\x1f"))
				.filter(([name]) => name === tool)
				.map(([, folder]) => folder ?? "");
		},
		leftBehind: (tool) => {
			const path = join(dir, "left-behind.log");
			if (!existsSync(path)) return [];
			return readFileSync(path, "utf8")
				.split("\x1e")
				.filter(Boolean)
				.map((record) => record.split("\x1f"))
				.filter(([name]) => name === tool)
				.map(([, pid]) => Number(pid));
		},
		ended: (tool) => {
			const path = join(dir, "ended.log");
			if (!existsSync(path)) return [];
			return readFileSync(path, "utf8")
				.split("\x1e")
				.filter(Boolean)
				.map((record) => record.split("\x1f"))
				.filter(([name]) => name === tool)
				.map(([, pid]) => Number(pid));
		},
		clearCalls: () => {
			rmSync(join(dir, "calls.log"), { force: true });
			rmSync(join(dir, "folders.log"), { force: true });
			rmSync(join(dir, "sudo-targets.log"), { force: true });
		},
		dispose: () => {
			process.env.PATH = savedPath;
			// A process a run left behind ends within a tenth of a second once this folder is gone.
			rmSync(dir, { recursive: true, force: true });
		},
	};
	return fakes;
}
