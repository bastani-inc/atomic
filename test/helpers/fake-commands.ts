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
}

/**
 * Fake command-line tools on PATH (POSIX shells only). Each run is logged; it answers with the next reply queued for
 * its name, or else with the reply set for every run.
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
	clearCalls(): void;
	/** Takes the tools off PATH and removes them. */
	dispose(): void;
}

const FAKE_TOOL = `#!/bin/sh
d=$(dirname "$0"); n=$(basename "$0")
{ printf '%s\\037' "$n"; for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$d/calls.log"
r="$d/$n"
next=""
if [ -d "$d/$n.queue" ]; then next=$(ls "$d/$n.queue" | sort -n | head -n 1); fi
if [ -n "$next" ]; then r="$d/$n.queue/$next/reply"; fi
[ -f "$r.stdout" ] && cat "$r.stdout"
[ -f "$r.stderr" ] && cat "$r.stderr" >&2
code=0; [ -f "$r.code" ] && code=$(cat "$r.code")
[ -n "$next" ] && rm -rf "$d/$n.queue/$next"
exit $code
`;

function writeReply(base: string, reply: FakeReply): void {
	for (const name of ["code", "stdout", "stderr"] as const) {
		const path = `${base}.${name}`;
		rmSync(path, { force: true });
		const value = reply[name];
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
		clearCalls: () => rmSync(join(dir, "calls.log"), { force: true }),
		dispose: () => {
			process.env.PATH = savedPath;
			rmSync(dir, { recursive: true, force: true });
		},
	};
	return fakes;
}
