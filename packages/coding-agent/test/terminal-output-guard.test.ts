import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { ProcessTerminal, TuiAltScreen } from "@bastani/atomic-tui";
import { test, vi } from "vitest";
import { withDebugLog } from "../../../test/helpers/debug-mode.js";
import {
	bunExecutable,
	makeTempDirectory,
	moduleDir,
	removeTempDirectory,
	spawnSyncCollect,
} from "../../../test/helpers/runtime.js";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import {
	installPendingTerminalOutputGuard,
	installTerminalOutputGuard,
	type NativePanicOutput,
	type TerminalOutputSource,
	writeTerminalControl,
} from "../src/core/terminal-output-guard.js";
import { guardInteractiveTerminalOutput } from "../src/modes/interactive/interactive-terminal-output.js";
import { createChildProcessEnvironment } from "../src/utils/child-process.js";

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
	/**
	 * For calls whose output depends on console state (counters, timers, groups): what reaches the terminal while a
	 * guard is installed but keeps nothing. The guard's console formats them and writes the text to the stream, and
	 * `console` calls outside any group go to the runtime's console.
	 */
	readonly formattedByGuard?: { readonly stream: readonly (string | RegExp)[]; readonly console: number };
	write(done: () => void): void;
}

/** A writer that makes `calls` console calls to `stream` in a row and finishes. */
function consoleWriter(
	name: string,
	stream: Writer["stream"],
	kept: Writer["kept"],
	calls: Array<() => void>,
	extra: Pick<Writer, "bunWrite" | "formattedByGuard"> = {},
): Writer {
	return {
		name,
		source: "console",
		kept,
		terminalWrites: calls.length,
		stream,
		stdout: false,
		...extra,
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
		{ formattedByGuard: { stream: ["c: 1\n", "c: 2\n", "c: 1\n"], console: 0 } },
	),
	consoleWriter(
		"console.time, timeLog and timeEnd",
		"stdout",
		[new RegExp(`^t: ${TIMING} mid\\n$`), new RegExp(`^t: ${TIMING}\\n$`)],
		[() => console.time("t"), () => console.timeLog("t", "mid"), () => console.timeEnd("t")],
		{
			formattedByGuard: {
				stream: [new RegExp(`^t: ${TIMING} mid\\n$`), new RegExp(`^t: ${TIMING}\\n$`)],
				console: 0,
			},
		},
	),
	consoleWriter(
		"console.group and groupEnd",
		"stdout",
		["g\n", "  x\n", "y\n"],
		[() => console.group("g"), () => console.log("x"), () => console.groupEnd(), () => console.log("y")],
		{ formattedByGuard: { stream: ["g\n", "  x\n"], console: 1 } },
	),
	consoleWriter(
		"console.groupCollapsed",
		"stdout",
		["gc\n", "  z\n"],
		[() => console.groupCollapsed("gc"), () => console.log("z"), () => console.groupEnd()],
		{ formattedByGuard: { stream: ["gc\n", "  z\n"], console: 0 } },
	),
	consoleWriter("console.clear", "stdout", [], [() => console.clear()]),
	consoleWriter(
		"console.write (Bun)",
		"stdout",
		[],
		[() => Reflect.apply(Reflect.get(console, "write"), console, ["raw text"])],
		{ bunWrite: true },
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

function matchesTexts(texts: readonly string[], expected: readonly (string | RegExp)[]): boolean {
	return (
		texts.length === expected.length &&
		texts.every((text, index) => {
			const pattern = expected[index]!;
			return typeof pattern === "string" ? text === pattern : pattern.test(text);
		})
	);
}

function matchesKept(kept: ReadonlyArray<[TerminalOutputSource, string]>, writer: Writer): boolean {
	return (
		kept.every(([source]) => source === writer.source) &&
		matchesTexts(
			kept.map(([, text]) => text),
			writer.kept,
		)
	);
}

interface Outcome {
	readonly console: number;
	readonly stdout: readonly string[];
	readonly stderr: readonly string[];
	readonly kept: ReadonlyArray<[TerminalOutputSource, string]>;
}

/** Whether what reached the terminal and what was kept are what the spec says for `writer` in `state`. */
function matchesSpec(state: GuardState, writer: Writer, outcome: Outcome): boolean {
	const reachedTerminal = outcome.console + outcome.stdout.length + outcome.stderr.length;
	if (expectedSink(state, writer) === "kept") return reachedTerminal === 0 && matchesKept(outcome.kept, writer);
	if (outcome.kept.length > 0) return false;
	const formatted = state.installed ? writer.formattedByGuard : undefined;
	if (formatted === undefined) return reachedTerminal === writer.terminalWrites;
	const other = writer.stream === "stdout" ? outcome.stderr : outcome.stdout;
	return (
		outcome.console === formatted.console &&
		other.length === 0 &&
		matchesTexts(outcome[writer.stream], formatted.stream)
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
						record: (source, text) => kept.push([source, text]),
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
					return {
						console: terminal.console.length,
						stdout: [...terminal.stdout],
						stderr: [...terminal.stderr],
						kept: [...kept],
					};
				},
				{ ttys: state.ttys, bunWrite: writer.bunWrite },
			);
			if (!matchesSpec(state, writer, outcome)) {
				const label = JSON.stringify({ ...state, writer: writer.name });
				failures.push(`${label}: expected ${expectedSink(state, writer)}, got ${JSON.stringify(outcome)}`);
			}
		}
	assert.deepEqual(failures, []);
});

test("keeps a console call as formatted at the call, bounded, so it holds on to none of its arguments (#6977)", async () => {
	const kept: string[] = [];
	const changing = { state: "at the call" };
	const huge = {
		text: "x".repeat(1_000_000),
		items: Array.from({ length: 1_000 }, (_, index) => index),
		deep: { a: { b: { c: { d: 1 } } } },
	};
	await withFakeTerminal((terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => kept.push(text),
		});
		try {
			console.group("g");
			console.log("kept", changing);
			changing.state = "later";
			console.log(huge);
			console.groupEnd();
		} finally {
			remove();
		}
		assert.equal(reached(terminal), 0);
	});
	assert.deepEqual(kept.slice(0, 2), ["g\n", "  kept { state: 'at the call' }\n"]);
	const formatted = kept[2]!;
	assert.equal(kept.length, 3);
	assert.ok(formatted.length < 3_000, `${formatted.length} characters`);
	assert.ok(
		formatted.split("\n").every((line) => line === "" || line.startsWith("  ")),
		"indented as in the group",
	);
	assert.match(formatted, /\.\.\. 998000 more characters/);
	assert.match(formatted, /\.\.\. 900 more items/);
	assert.match(formatted, /c: \[Object\]/);
});

test("keeps console.trace with its message and stack while the renderer owns the terminal (#6977)", async () => {
	const kept: string[] = [];
	await withFakeTerminal((terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => kept.push(text),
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

function traceFromHere(): void {
	console.trace("here");
}

test("a kept console.trace shows where it was called from (#6977)", async () => {
	const texts: string[] = [];
	await withFakeTerminal(() => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => texts.push(text),
		});
		try {
			traceFromHere();
		} finally {
			remove();
		}
	});
	assert.equal(texts.length, 1);
	assert.match(texts[0]!, /^Trace: here\n\s+at traceFromHere /);
});

test("keeps one console state from before the renderer owns the terminal until after, for timers, counts and groups (#6977)", async () => {
	const kept: string[] = [];
	let owns = false;
	await withFakeTerminal((terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => owns,
			isRendererOutput: () => false,
			record: (_source, text) => kept.push(text),
		});
		try {
			console.time("t");
			console.count("c");
			console.group("g");
			console.log("before");
			owns = true;
			console.timeEnd("t");
			console.count("c");
			console.log("during");
			console.time("u");
			owns = false;
			console.groupEnd();
			console.timeEnd("u");
			console.count("c");
		} finally {
			remove();
		}
		assert.deepEqual(terminal.console, [], "the guard's console wrote what depends on its state");
		assert.equal(terminal.stderr.length, 0);
		assert.deepEqual(terminal.stdout.slice(0, 3), ["c: 1\n", "g\n", "  before\n"]);
		assert.match(terminal.stdout[3]!, new RegExp(`^u: ${TIMING}\\n$`));
		assert.deepEqual(terminal.stdout.slice(4), ["c: 3\n"]);
	});
	assert.equal(kept.length, 3);
	assert.match(kept[0]!, new RegExp(`^  t: ${TIMING}\\n$`), "a timer started before the renderer ends while it draws");
	assert.deepEqual(kept.slice(1), ["  c: 2\n", "  during\n"]);
});

test("drops output a record writes while it keeps other output, instead of looping or reaching the terminal (#6977)", async () => {
	const kept: string[] = [];
	await withFakeTerminal((terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => {
				kept.push(text);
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
			record: (_source, text) => keptA.push(text),
		});
		const afterA = { log: console.log, stdout: process.stdout.write, stderr: process.stderr.write };
		const removeB = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (_source, text) => keptB.push(text),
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

test("a writer installed over a guard before it starts keeps its place and sees output the guard keeps off the terminal (#6977)", async () => {
	const kept: Array<[TerminalOutputSource, string]> = [];
	const seen: string[] = [];
	await withFakeTerminal((terminal) => {
		const guard = installPendingTerminalOutputGuard();
		// As a diagnostics tool wraps them while the early editor shows, before the session's interface starts.
		const warn = console.warn;
		const stderrWrite = process.stderr.write;
		const stdoutWrite = process.stdout.write;
		const mine = {
			warn: (...args: unknown[]) => {
				seen.push(`warn ${args.join(" ")}`);
				warn.apply(console, args);
			},
			stderrWrite: ((chunk: string, ...rest: unknown[]) => {
				seen.push(`stderr ${chunk}`);
				return Reflect.apply(stderrWrite, process.stderr, [chunk, ...rest]);
			}) as typeof process.stderr.write,
			stdoutWrite: ((chunk: string, ...rest: unknown[]) => {
				seen.push(`stdout ${chunk}`);
				return Reflect.apply(stdoutWrite, process.stdout, [chunk, ...rest]);
			}) as typeof process.stdout.write,
		};
		console.warn = mine.warn;
		process.stderr.write = mine.stderrWrite;
		process.stdout.write = mine.stdoutWrite;
		const inPlace = () =>
			console.warn === mine.warn &&
			process.stderr.write === mine.stderrWrite &&
			process.stdout.write === mine.stdoutWrite;
		console.warn("before the session");
		const remove = guard.start({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (source, text) => kept.push([source, text]),
		});
		try {
			assert.ok(inPlace(), "starting the guard replaces no wrapper");
			console.warn("while the session draws");
			process.stderr.write("err");
			process.stdout.write("out");
		} finally {
			remove();
		}
		assert.ok(inPlace(), "removing it neither");
		assert.deepEqual(terminal.console, [["warn", ["before the session"]]]);
		assert.deepEqual([terminal.stdout, terminal.stderr], [[], []]);
	});
	assert.deepEqual(seen, ["warn before the session", "warn while the session draws", "stderr err", "stdout out"]);
	assert.deepEqual(kept, [
		["console", "while the session draws\n"],
		["stderr", "err"],
		["stdout", "out"],
	]);
});

test("keeps what a worker thread prints while the renderer owns the terminal (#6977)", async () => {
	const kept: Array<[TerminalOutputSource, string]> = [];
	await withFakeTerminal(async (terminal) => {
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => true,
			isRendererOutput: () => false,
			record: (source, text) => kept.push([source, text]),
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

/** A native module whose panic messages are held in `held` while its panic output is `buffer`. */
function stubNatives(): { modes: string[]; held: string[]; natives: NativePanicOutput } {
	const modes: string[] = [];
	const held: string[] = [];
	return {
		modes,
		held,
		natives: { setPanicOutput: (mode) => modes.push(mode), takePanicMessages: () => held.splice(0) },
	};
}

test("has the native module hold its panics while the renderer owns the terminal, and keeps each one once (#6977)", async () => {
	const stub = stubNatives();
	const kept: Array<[TerminalOutputSource, string]> = [];
	let loads = 0;
	await withFakeTerminal((terminal) => {
		const renderer = new TuiAltScreen(new HandOffTerminal(80, 24));
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => renderer.isRunning,
			isRendererOutput: () => false,
			record: (source, text) => kept.push([source, text]),
			watchOwnership: (listener) => renderer.onRunningChange(listener),
			natives: () => {
				loads++;
				return stub.natives;
			},
		});
		try {
			assert.equal(loads, 0, "the native module is loaded only once the renderer owns the terminal");
			renderer.start();
			assert.deepEqual(stub.modes, ["buffer"]);
			stub.held.push("first panic");
			renderer.handOffTerminal();
			assert.deepEqual(kept, [["panic", "first panic"]]);
			renderer.start();
			stub.held.push("second panic");
			renderer.stop();
			renderer.stop();
			renderer.start();
			stub.held.push("third panic");
		} finally {
			remove();
			remove();
			renderer.stop();
		}
		assert.equal(reached(terminal), 0);
	});
	assert.deepEqual(stub.modes, ["buffer", "stderr", "buffer", "stderr", "buffer", "stderr"]);
	assert.deepEqual(kept, [
		["panic", "first panic"],
		["panic", "second panic"],
		["panic", "third panic"],
	]);
	assert.equal(loads, 1);
});

test("looks for a native module that cannot load only once, however often the renderer starts (#6977)", async () => {
	let loads = 0;
	await withFakeTerminal((terminal) => {
		const renderer = new TuiAltScreen(new HandOffTerminal(80, 24));
		const remove = installTerminalOutputGuard({
			ownsTerminal: () => renderer.isRunning,
			isRendererOutput: () => false,
			record: () => assert.fail("nothing to keep"),
			watchOwnership: (listener) => renderer.onRunningChange(listener),
			natives: () => {
				loads++;
				throw new Error("Cannot find module '@bastani/atomic-natives'");
			},
		});
		try {
			for (let start = 0; start < 3; start++) {
				renderer.start();
				renderer.stop();
			}
		} finally {
			remove();
		}
		assert.equal(reached(terminal), 0);
	});
	assert.equal(loads, 1);
});

/** A Bun child that loads the debug module, holds a panic, and exits. */
const EXITING_CHILD_TIMEOUT_MS = 60_000;

test(
	"keeps the panics the native module still holds as the process exits, once, in the debug log (#6977)",
	() => {
		const agentDir = makeTempDirectory("atomic-panic-exit-");
		try {
			const source = moduleDir(import.meta.url);
			const debug = pathToFileURL(join(source, "../src/core/debug.ts")).href;
			const guard = pathToFileURL(join(source, "../src/core/terminal-output-guard.ts")).href;
			const script = `
			import { writeSync } from "node:fs";
			import { reportDebugAsync } from ${JSON.stringify(debug)};
			import { installTerminalOutputGuard } from ${JSON.stringify(guard)};
			const modes = [];
			const held = [];
			let owns = false;
			let notify = () => {};
			// Nothing is written to the debug log before the process exits: the panic is its first record.
			installTerminalOutputGuard({
				ownsTerminal: () => owns,
				isRendererOutput: () => false,
				record: (source, text) => void reportDebugAsync("engine", "terminal-output", { source, text }),
				watchOwnership: (listener) => {
					notify = listener;
					return () => {};
				},
				natives: () => ({ setPanicOutput: (mode) => modes.push(mode), takePanicMessages: () => held.splice(0) }),
			});
			owns = true;
			notify(true);
			held.push("panicked before exit");
			process.on("exit", () => writeSync(1, JSON.stringify(modes)));
			process.exit(0);
		`;
			const result = spawnSyncCollect([bunExecutable(), "--eval", script], {
				env: createChildProcessEnvironment(undefined, {
					...process.env,
					ATOMIC_DEBUG: "1",
					ATOMIC_CODING_AGENT_DIR: agentDir,
				}),
				timeout: EXITING_CHILD_TIMEOUT_MS,
			});
			assert.equal(result.exitCode, 0, result.stderr.toString());
			assert.deepEqual(JSON.parse(result.stdout.toString()), ["buffer", "stderr"]);
			const records = readFileSync(join(agentDir, "atomic-debug.log"), "utf8")
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line) as { event: string; data: Record<string, string> })
				.filter((record) => record.event === "terminal-output");
			assert.deepEqual(
				records.map((record) => record.data),
				[{ source: "panic", text: "panicked before exit" }],
			);
		} finally {
			removeTempDirectory(agentDir);
		}
	},
	EXITING_CHILD_TIMEOUT_MS,
);
