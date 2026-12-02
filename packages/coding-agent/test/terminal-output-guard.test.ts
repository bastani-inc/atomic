import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { ProcessTerminal, TuiAltScreen } from "@bastani/atomic-tui";
import { test, vi } from "vitest";
import { withDebugLog } from "../../../test/helpers/debug-mode.js";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import {
	installTerminalOutputGuard,
	type TerminalOutputSource,
	writeTerminalControl,
} from "../src/core/terminal-output-guard.js";
import { guardInteractiveTerminalOutput } from "../src/modes/interactive/interactive-terminal-output.js";

/** Every console method that writes, or changes how later console output is written. */
const CONSOLE_METHODS = [
	"log",
	"info",
	"warn",
	"error",
	"debug",
	"trace",
	"dir",
	"dirxml",
	"table",
	"assert",
	"count",
	"countReset",
	"time",
	"timeEnd",
	"timeLog",
	"group",
	"groupCollapsed",
	"groupEnd",
	"clear",
] as const;

type ConsoleMethod = (typeof CONSOLE_METHODS)[number] | "write";
type Sink = "terminal" | "kept";

interface Terminal {
	readonly console: Array<[ConsoleMethod, unknown[]]>;
	readonly stdout: string[];
	readonly stderr: string[];
}

interface FakeTerminalOptions {
	/** Whether standard output and standard error are the terminal rather than a file or pipe. */
	readonly ttys?: { readonly stdout: boolean; readonly stderr: boolean };
	/** Give the console Bun's `console.write`, which Node does not have. */
	readonly bunWrite?: boolean;
}

/**
 * Point the console and both streams at a fake terminal for `body`, so a test can tell what reached the terminal from
 * what a guard kept, and put everything back after.
 */
async function withFakeTerminal<T>(
	body: (terminal: Terminal) => T | Promise<T>,
	{ ttys = { stdout: true, stderr: true }, bunWrite = false }: FakeTerminalOptions = {},
): Promise<T> {
	const terminal: Terminal = { console: [], stdout: [], stderr: [] };
	const methods: readonly ConsoleMethod[] = bunWrite ? [...CONSOLE_METHODS, "write"] : CONSOLE_METHODS;
	const consoles = methods.map((method) => [method, Reflect.get(console, method)] as const);
	const stdoutWrite = process.stdout.write;
	const stderrWrite = process.stderr.write;
	const isTTY = { stdout: process.stdout.isTTY, stderr: process.stderr.isTTY };
	for (const method of methods)
		Reflect.set(console, method, (...args: unknown[]) => terminal.console.push([method, args]));
	const fakeWrite = (into: string[]) =>
		((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			into.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
	process.stdout.write = fakeWrite(terminal.stdout);
	process.stderr.write = fakeWrite(terminal.stderr);
	process.stdout.isTTY = ttys.stdout;
	process.stderr.isTTY = ttys.stderr;
	try {
		return await body(terminal);
	} finally {
		for (const [method, original] of consoles)
			if (original === undefined) Reflect.deleteProperty(console, method);
			else Reflect.set(console, method, original);
		process.stdout.write = stdoutWrite;
		process.stderr.write = stderrWrite;
		process.stdout.isTTY = isTTY.stdout;
		process.stderr.isTTY = isTTY.stderr;
	}
}

function reached(terminal: Terminal): number {
	return terminal.console.length + terminal.stdout.length + terminal.stderr.length;
}

interface Writer {
	readonly name: string;
	readonly source: TerminalOutputSource;
	/** What a guard that owns the terminal keeps, in order: the text, or a pattern for text with a timing in it. */
	readonly kept: readonly (string | RegExp)[];
	/** How many writes reach the terminal when no guard is in the way. */
	readonly terminalWrites: number;
	/** The stream it prints to: a guard keeps it only while that stream is the terminal. */
	readonly stream: "stdout" | "stderr";
	/** Whether it is a write to standard output itself, which the renderer's own output and control writes pass. */
	readonly stdout: boolean;
	/** Needs Bun's `console.write`. */
	readonly bunWrite?: boolean;
	write(done: () => void): void;
}

/** A writer that makes `calls` console calls to `stream` in a row and finishes. */
function consoleWriter(
	name: string,
	stream: Writer["stream"],
	kept: Writer["kept"],
	calls: Array<() => void>,
	bunWrite?: boolean,
): Writer {
	return {
		name,
		source: "console",
		kept,
		terminalWrites: calls.length,
		stream,
		stdout: false,
		bunWrite,
		write: (done) => {
			for (const call of calls) call();
			done();
		},
	};
}

const TIMING = String.raw`[\d.]+(?:ms|s)`;

const writers: readonly Writer[] = [
	...(["log", "info", "debug"] as const).map((method) =>
		consoleWriter(`console.${method}`, "stdout", ["a 1 {}\n"], [() => console[method]("a", 1, {})]),
	),
	...(["warn", "error"] as const).map((method) =>
		consoleWriter(`console.${method}`, "stderr", ["a 1 {}\n"], [() => console[method]("a", 1, {})]),
	),
	consoleWriter("console.dir", "stdout", ["{ a: 1 }\n"], [() => console.dir({ a: 1 })]),
	consoleWriter("console.dirxml", "stdout", ["a 1\n"], [() => console.dirxml("a", 1)]),
	consoleWriter(
		"console.table",
		"stdout",
		[/^┌─+┬───┐\n│ \(index\) │ a │\n├─+┼───┤\n│ +0 +│ 1 │\n└─+┴───┘\n$/],
		[() => console.table([{ a: 1 }])],
	),
	consoleWriter("console.trace", "stderr", [/^Trace: where\n\s+at /], [() => console.trace("where")]),
	consoleWriter(
		"console.assert that fails",
		"stderr",
		["Assertion failed: boom\n"],
		[() => console.assert(false, "boom")],
	),
	consoleWriter("console.assert that holds", "stderr", [], [() => console.assert(true, "boom")]),
	consoleWriter(
		"console.count and countReset",
		"stdout",
		["c: 1\n", "c: 2\n", "c: 1\n"],
		[() => console.count("c"), () => console.count("c"), () => console.countReset("c"), () => console.count("c")],
	),
	consoleWriter(
		"console.time, timeLog and timeEnd",
		"stdout",
		[new RegExp(`^t: ${TIMING} mid\\n$`), new RegExp(`^t: ${TIMING}\\n$`)],
		[() => console.time("t"), () => console.timeLog("t", "mid"), () => console.timeEnd("t")],
	),
	consoleWriter(
		"console.group and groupEnd",
		"stdout",
		["g\n", "  x\n", "y\n"],
		[() => console.group("g"), () => console.log("x"), () => console.groupEnd(), () => console.log("y")],
	),
	consoleWriter(
		"console.groupCollapsed",
		"stdout",
		["gc\n", "  z\n"],
		[() => console.groupCollapsed("gc"), () => console.log("z"), () => console.groupEnd()],
	),
	consoleWriter("console.clear", "stdout", [], [() => console.clear()]),
	consoleWriter(
		"console.write (Bun)",
		"stdout",
		[],
		[() => Reflect.apply(Reflect.get(console, "write"), console, ["raw text"])],
		true,
	),
	{
		name: "process.stdout.write(string)",
		source: "stdout",
		kept: ["out"],
		terminalWrites: 1,
		stream: "stdout",
		stdout: true,
		write: (done) => {
			process.stdout.write("out");
			done();
		},
	},
	{
		name: "process.stdout.write(bytes, callback)",
		source: "stdout",
		kept: ["bytes"],
		terminalWrites: 1,
		stream: "stdout",
		stdout: true,
		write: (done) => process.stdout.write(Buffer.from("bytes"), () => done()),
	},
	{
		name: "process.stderr.write(string, encoding, callback)",
		source: "stderr",
		kept: ["err"],
		terminalWrites: 1,
		stream: "stderr",
		stdout: false,
		write: (done) => process.stderr.write("err", "utf8", () => done()),
	},
	{
		name: "process.stderr.write(bytes)",
		source: "stderr",
		kept: ["é"],
		terminalWrites: 1,
		stream: "stderr",
		stdout: false,
		write: (done) => {
			process.stderr.write(Buffer.from("é"));
			done();
		},
	},
];

interface GuardState {
	readonly installed: boolean;
	readonly owns: boolean;
	readonly rendererOutput: boolean;
	readonly control: boolean;
	readonly ttys: { readonly stdout: boolean; readonly stderr: boolean };
}

/**
 * Where a write goes, as #6977 specifies it: the terminal, unless the renderer owns it, the stream the write goes to is
 * the terminal and not a file or pipe, and the write is not the renderer's own or a control sequence.
 */
function expectedSink(state: GuardState, writer: Writer): Sink {
	if (!state.installed || !state.owns || !state.ttys[writer.stream]) return "terminal";
	if (writer.stdout && (state.rendererOutput || state.control)) return "terminal";
	return "kept";
}

function matchesKept(kept: ReadonlyArray<[TerminalOutputSource, string]>, writer: Writer): boolean {
	return (
		kept.length === writer.kept.length &&
		kept.every(([source, text], index) => {
			const expected = writer.kept[index]!;
			return source === writer.source && (typeof expected === "string" ? text === expected : expected.test(text));
		})
	);
}

function* guardStates(): Generator<GuardState> {
	for (const installed of [true, false])
		for (const owns of [true, false])
			for (const rendererOutput of [true, false])
				for (const control of [true, false])
					for (const stdout of [true, false])
						for (const stderr of [true, false])
							yield { installed, owns, rendererOutput, control, ttys: { stdout, stderr } };
}

test("sends every writer to the terminal or the record exactly as the ownership spec says (#6977)", async () => {
	const failures: string[] = [];
	for (const state of guardStates())
		for (const writer of writers) {
			const kept: Array<[TerminalOutputSource, string]> = [];
			const outcome = await withFakeTerminal(
				async (terminal) => {
					const remove = installTerminalOutputGuard({
						ownsTerminal: () => state.owns,
						isRendererOutput: () => state.rendererOutput,
						record: (source, text) => kept.push([source, text()]),
					});
					if (!state.installed) remove();
					try {
						await new Promise<void>((done) => {
							if (state.control && writer.stdout) {
								writeTerminalControl("control");
								done();
							} else writer.write(done);
						});
					} finally {
						remove();
					}
					return { reached: reached(terminal), kept: [...kept] };
				},
				{ ttys: state.ttys, bunWrite: writer.bunWrite },
			);
			const expected = expectedSink(state, writer);
			const ok =
				expected === "terminal"
					? outcome.reached === writer.terminalWrites && outcome.kept.length === 0
					: outcome.reached === 0 && matchesKept(outcome.kept, writer);
			if (!ok) {
				const label = JSON.stringify({ ...state, writer: writer.name });
				failures.push(`${label}: expected ${expected}, got ${JSON.stringify(outcome)}`);
			}
		}
	assert.deepEqual(failures, []);
});

test("formats nothing a record drops, and keeps counters, timers and groups consistent (#6977)", async () => {
	const kept: string[] = [];
	let keeping = false;
	let inspected = 0;
	const costly = {
		[Symbol.for("nodejs.util.inspect.custom")]: () => {
			inspected++;
			return "costly";
		},
	};
	await withFakeTerminal((terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => {
				if (keeping) kept.push(text());
			},
		});
		try {
			console.log("dropped", costly);
			console.error("dropped", costly);
			console.count("c");
			console.group("g");
			keeping = true;
			console.count("c");
			console.log("kept", costly);
		} finally {
			remove();
		}
		assert.equal(reached(terminal), 0);
	});
	assert.deepEqual(kept, ["  c: 2\n", "  kept costly\n"]);
	assert.equal(inspected, 1, "only the kept call was formatted");
});

test("keeps console.trace with its message and stack while the renderer owns the terminal (#6977)", async () => {
	const kept: string[] = [];
	await withFakeTerminal((terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => kept.push(text()),
		});
		try {
			console.trace("where", 2);
		} finally {
			remove();
		}
		assert.equal(reached(terminal), 0);
	});
	assert.equal(kept.length, 1);
	assert.match(kept[0]!, /^Trace: where 2\n\s+at /);
});

test("drops output a record writes while it keeps other output, instead of looping or reaching the terminal (#6977)", async () => {
	const kept: string[] = [];
	await withFakeTerminal((terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => {
				kept.push(text());
				console.warn("the debug log could not be written");
				process.stderr.write("and neither could this\n");
			},
		});
		try {
			console.error("first");
		} finally {
			remove();
		}
		assert.equal(reached(terminal), 0);
	});
	assert.deepEqual(kept, ["first\n"]);
});

test("restores only its own wrappers, so guards removed out of order leave output reaching the terminal (#6977)", async () => {
	await withFakeTerminal((terminal) => {
		const before = { log: console.log, stdout: process.stdout.write, stderr: process.stderr.write };
		const keptA: string[] = [];
		const keptB: string[] = [];
		const removeA = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => keptA.push(text()),
		});
		const afterA = { log: console.log, stdout: process.stdout.write, stderr: process.stderr.write };
		const removeB = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => keptB.push(text()),
		});
		removeA();
		console.log("while B is installed");
		assert.deepEqual([keptA, keptB, reached(terminal)], [[], ["while B is installed\n"], 0]);
		removeB();
		assert.equal(console.log, afterA.log, "B put back what it replaced, A's now inert wrapper");
		assert.equal(process.stdout.write, afterA.stdout);
		assert.equal(process.stderr.write, afterA.stderr);
		console.log("after both");
		process.stderr.write("after both\n");
		assert.deepEqual(terminal.console, [["log", ["after both"]]]);
		assert.deepEqual(terminal.stderr, ["after both\n"]);
		assert.deepEqual([keptA, keptB.length], [[], 1]);
		removeA();
		removeB();
		assert.notEqual(console.log, before.log, "a wrapper something else replaced stays");
	});
});

test("keeps what a worker thread prints while the renderer owns the terminal (#6977)", async () => {
	const kept: Array<[TerminalOutputSource, string]> = [];
	await withFakeTerminal(async (terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (source, text) => kept.push([source, text()]),
		});
		try {
			const worker = new Worker(
				'console.error("worker error"); console.log("worker log"); process.emitWarning("worker warning");',
				{ eval: true },
			);
			await new Promise<void>((resolve, reject) => {
				worker.once("error", reject);
				worker.once("exit", () => resolve());
			});
			// A worker's output reaches its parent's streams after the worker exits.
			await vi.waitFor(() => {
				const text = kept.map(([, chunk]) => chunk).join("");
				for (const expected of ["worker error", "worker log", "worker warning"])
					assert.match(text, new RegExp(expected));
			});
		} finally {
			remove();
		}
		assert.equal(reached(terminal), 0);
	});
	const text = kept.map(([, chunk]) => chunk).join("");
	assert.match(text, /worker error/);
	assert.match(text, /worker log/);
	assert.match(text, /worker warning/);
});

type Step = "start" | "stop" | "handOff";

/** A terminal that can be handed to the next renderer, as the process terminal can. */
class HandOffTerminal extends VirtualTerminal {
	readonly handOffs: Array<readonly string[] | undefined> = [];
	handOff(held?: readonly string[]): void {
		this.handOffs.push(held);
	}
}

function* sequences(length: number): Generator<Step[]> {
	if (length === 0) {
		yield [];
		return;
	}
	for (const head of sequences(length - 1))
		for (const step of ["start", "stop", "handOff"] as const) yield [...head, step];
}

test("owns the terminal exactly from each renderer start until its stop or hand-off (#6977)", async () => {
	await withDebugLog("ATOMIC_DEBUG", async (log) => {
		const failures: string[] = [];
		let written = 0;
		for (let length = 0; length <= 4; length++)
			for (const steps of sequences(length)) {
				await withFakeTerminal((terminal) => {
					const terminalLike = new HandOffTerminal(80, 24);
					const renderer = new TuiAltScreen(terminalLike);
					const remove = guardInteractiveTerminalOutput(renderer);
					let owned = false;
					const check = (when: string) => {
						const before = terminal.console.length;
						console.warn(`probe ${++written}`);
						const toTerminal = terminal.console.length > before;
						if (toTerminal === owned) failures.push(`${steps.join(">")} ${when}: owned=${owned}`);
					};
					try {
						check("before");
						for (const step of steps) {
							if (step === "start") renderer.start();
							else if (step === "stop") renderer.stop();
							else renderer.handOffTerminal();
							owned = step === "start";
							check(`after ${step}`);
						}
						if (terminalLike.handOffs.length !== steps.filter((step) => step === "handOff").length)
							failures.push(`${steps.join(">")}: hand-offs did not reach the terminal`);
						if (renderer.isRunning) renderer.stop();
					} finally {
						remove();
					}
					const before = terminal.console.length;
					console.warn("after removal");
					if (terminal.console.length !== before + 1) failures.push(`${steps.join(">")}: guard outlived removal`);
				});
			}
		assert.deepEqual(failures, []);
		const kept = (await log.records()).filter((record) => record.event === "terminal-output");
		assert.ok(kept.length > 0);
		assert.ok(kept.every((record) => record.area === "engine" && record.data.source === "console"));
		assert.ok(kept.every((record) => /^probe \d+\n$/.test(String(record.data.text))));
	});
});

test("lets the renderer's own frames through while it owns the terminal (#6977)", async () => {
	await withFakeTerminal((terminal) => {
		const remove = guardInteractiveTerminalOutput({ isRunning: true });
		try {
			new ProcessTerminal().write("frame");
			process.stdout.write("not a frame");
		} finally {
			remove();
		}
		assert.deepEqual(terminal.stdout, ["frame"]);
	});
});
