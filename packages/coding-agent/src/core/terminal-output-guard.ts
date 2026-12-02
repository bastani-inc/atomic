import { Console } from "node:console";
import { Writable } from "node:stream";
import { formatWithOptions, type InspectOptions } from "node:util";
import type { setPanicOutput, takePanicMessages } from "@bastani/atomic-natives";

/**
 * Where output that a guard kept off the terminal was headed: a console call, a stream, or `panic`, a message the native
 * module held instead of printing.
 */
export type TerminalOutputSource = "console" | "stdout" | "stderr" | "panic";

type TerminalStream = "stdout" | "stderr";

/**
 * The native module's panic output. A Rust panic prints its message to standard error itself, past this guard, unless
 * the module holds it until it is taken. Both functions are optional: a native module from before they existed has
 * neither, and its panics still print.
 */
export interface NativePanicOutput {
	readonly setPanicOutput?: typeof setPanicOutput;
	readonly takePanicMessages?: typeof takePanicMessages;
}

export interface TerminalOutputGuardOptions {
	/** Whether the interactive renderer draws on the terminal right now. */
	readonly ownsTerminal: () => boolean;
	/** Whether the write in progress is the renderer's own output: a frame, a query, a mode it sets. */
	readonly isRendererOutput: () => boolean;
	/**
	 * Whether a stream is the terminal, as opposed to a file or pipe it was redirected to, which keeps its output.
	 * Defaults to the stream's `isTTY`.
	 */
	readonly isTerminal?: (stream: TerminalStream) => boolean;
	/**
	 * Keeps output the terminal did not get, as it was at the write. A console call's arguments are formatted with
	 * {@link KEPT_INSPECT_OPTIONS}; a stream write is passed whole.
	 */
	readonly record: (source: TerminalOutputSource, text: string) => void;
	/**
	 * Call `listener` with `ownsTerminal()` each time it changes, until the returned function is called. With it, native
	 * panic messages are held while the renderer owns the terminal.
	 */
	readonly watchOwnership?: (listener: (owns: boolean) => void) => () => void;
	/** The native module, loaded the first time the renderer owns the terminal; undefined when it cannot load. */
	readonly natives?: () => NativePanicOutput | undefined;
}

type StreamWrite = typeof process.stdout.write;

/** Console methods that print to standard error; every other one prints to standard output. */
const STDERR_METHODS: ReadonlySet<string> = new Set(["warn", "error", "trace", "assert"]);
/**
 * Console methods whose output depends on earlier calls. The guard formats them with one console of its own for its
 * whole installed lifetime, whether or not the renderer owns the terminal, so a timer started before the TUI and ended
 * while it draws, a count, or a group keeps its state. Only state from before the guard was installed stays with the
 * runtime's console.
 */
const STATEFUL_METHODS: ReadonlySet<string> = new Set([
	"count",
	"countReset",
	"time",
	"timeEnd",
	"timeLog",
	"group",
	"groupCollapsed",
	"groupEnd",
]);

/** Every console method that writes, or changes how later console output is written (counters, timers, groups). */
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
] as const satisfies readonly (keyof typeof console)[];

type ConsoleMethod = (typeof CONSOLE_METHODS)[number];

/** `console.write`, which Bun has and Node does not: it writes its text to standard output as is. */
const BUN_CONSOLE_WRITE = "write" as const;

let terminalControlWrites = 0;

/**
 * Write a terminal control sequence that is not part of a frame, such as an OSC 52 clipboard request, to standard
 * output past any terminal output guard.
 */
export function writeTerminalControl(sequence: string): void {
	terminalControlWrites++;
	try {
		process.stdout.write(sequence);
	} finally {
		terminalControlWrites--;
	}
}

/**
 * How a console call kept off the terminal formats its arguments: bounded, so a huge object or string costs little to
 * format and to keep.
 */
const KEPT_INSPECT_OPTIONS = {
	depth: 3,
	maxArrayLength: 100,
	maxStringLength: 2_000,
	breakLength: Number.POSITIVE_INFINITY,
} as const satisfies InspectOptions;

/**
 * The text a console call would print, formatted as the runtime's console formats it (with `inspectOptions`), with the
 * counters, timers and group indentation of the calls this formatter saw before. Both runtimes' consoles format `trace`
 * differently, so it is formatted here, with the message Node prints and `stack`, the frames above the call.
 */
function createConsoleFormatter(
	inspectOptions: InspectOptions = {},
): (method: ConsoleMethod, args: readonly unknown[], stack?: string) => string {
	let text = "";
	const sink = new Writable({
		write(chunk: Buffer, _encoding, done) {
			text += chunk.toString();
			done();
		},
	});
	// A copy: a console sets `colors` on the inspect options it is given, the first time it writes.
	const formatter = new Console({
		stdout: sink,
		stderr: sink,
		colorMode: false,
		inspectOptions: { ...inspectOptions },
	});
	const call = (method: ConsoleMethod, args: readonly unknown[]) =>
		Reflect.apply(Reflect.get(formatter, method), formatter, args);
	return (method, args, stack = "") => {
		text = "";
		if (method === "trace") {
			const message = formatWithOptions({ ...inspectOptions, colors: false }, ...args);
			call("error", [`Trace${message ? `: ${message}` : ""}\n${stack}`]);
		} else call(method, args);
		return text;
	};
}

/** `text` indented as a console indents output inside `depth` open groups: two spaces a level, on every line. */
function indented(text: string, depth: number): string {
	if (depth === 0) return text;
	const indent = "  ".repeat(depth);
	const body = text.endsWith("\n") ? text.slice(0, -1) : text;
	return `${indent}${body.replaceAll("\n", `\n${indent}`)}\n`;
}

function chunkText(chunk: unknown, encoding: unknown): string {
	if (typeof chunk === "string") return chunk;
	if (chunk instanceof Uint8Array) {
		return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
			typeof encoding === "string" && Buffer.isEncoding(encoding) ? encoding : "utf8",
		);
	}
	return String(chunk);
}

/** A terminal output guard installed before it knows what owns the terminal. */
export interface PendingTerminalOutputGuard {
	/** Keep output off the terminal as `options` say from now on. Returns what removes the guard. */
	start(options: TerminalOutputGuardOptions): () => void;
	/** Remove the guard; a wrapper something else replaced since stays, passing output on. */
	remove(): void;
}

/**
 * While the interactive renderer owns the terminal, send what other code writes there (console calls, standard output
 * that is not the renderer's own, standard error, and what worker threads print through them) to `record` instead, so
 * it is never drawn over the screen. A stream redirected to a file or pipe keeps its output. Before the renderer
 * starts, while it is stopped or suspended, and after it stops, output reaches the terminal as it always did. Returns
 * what removes the guard; a wrapper something else replaced since stays, passing output on.
 */
export function installTerminalOutputGuard(options: TerminalOutputGuardOptions): () => void {
	return installPendingTerminalOutputGuard().start(options);
}

/**
 * Install a terminal output guard that keeps nothing until it is started, as {@link installTerminalOutputGuard} does
 * once started. Installed before other code wraps the console and the streams, such as before the early editor draws,
 * it stays beneath their wrappers: they keep their place, and see output before the guard keeps it off the terminal.
 */
export function installPendingTerminalOutputGuard(): PendingTerminalOutputGuard {
	let options: TerminalOutputGuardOptions | undefined;
	let removed = false;
	let recording = false;
	let panics = () => {};
	const keep = (source: TerminalOutputSource, text: string): void => {
		if (recording || options === undefined) return;
		recording = true;
		try {
			options.record(source, text);
		} catch {
			// What could not be kept is dropped: the terminal is not where it goes.
		} finally {
			recording = false;
		}
	};
	const guarding = (stream: TerminalStream) =>
		!removed &&
		options !== undefined &&
		options.ownsTerminal() &&
		(options.isTerminal ?? ((name: TerminalStream) => process[name].isTTY === true))(stream);

	// One console keeps the state of counters, timers and groups and formats what depends on it; calls kept off the
	// terminal that depend on nothing but the open groups' indentation are formatted bounded.
	const consoleText = createConsoleFormatter();
	const keptConsoleText = createConsoleFormatter(KEPT_INSPECT_OPTIONS);
	const consoleWrites: ReadonlyArray<ConsoleMethod | typeof BUN_CONSOLE_WRITE> = [
		...CONSOLE_METHODS,
		...(typeof Reflect.get(console, BUN_CONSOLE_WRITE) === "function" ? [BUN_CONSOLE_WRITE] : []),
	];
	let groupDepth = 0;
	const consoles = consoleWrites.map((method) => {
		const original = Reflect.get(console, method) as (...args: unknown[]) => unknown;
		const wrapper = (...args: unknown[]): void => {
			const stream = STDERR_METHODS.has(method) ? "stderr" : "stdout";
			// Output that depends on the guard's console state (a counter, a timer, an open group's indentation) is
			// formatted by that console whether or not the renderer owns the terminal.
			const tracked =
				method !== BUN_CONSOLE_WRITE && method !== "clear" && (STATEFUL_METHODS.has(method) || groupDepth > 0);
			const owned = guarding(stream);
			if (removed || (!owned && !tracked)) {
				Reflect.apply(original, console, args);
				return;
			}
			if (owned && (method === BUN_CONSOLE_WRITE || method === "clear" || (method === "assert" && args[0]))) return;
			const consoleMethod = method as ConsoleMethod;
			// The frames above this call: a trace shows where it was called from.
			const stack = method === "trace" ? (new Error().stack?.split("\n").slice(2).join("\n") ?? "") : undefined;
			if (owned && !STATEFUL_METHODS.has(method)) {
				keep("console", indented(keptConsoleText(consoleMethod, args, stack), groupDepth));
				return;
			}
			const text = consoleText(consoleMethod, args, stack);
			if (method === "group" || method === "groupCollapsed") groupDepth++;
			else if (method === "groupEnd" && groupDepth > 0) groupDepth--;
			if (!text) return;
			if (owned) keep("console", text);
			else process[stream].write(text);
		};
		Reflect.set(console, method, wrapper);
		return { method, original, wrapper };
	});

	const wrapStream = (stream: TerminalStream, passes: () => boolean) => {
		const target = process[stream];
		const original = target.write;
		const wrapper = function (this: NodeJS.WriteStream, ...args: Parameters<StreamWrite>): boolean {
			if (!guarding(stream) || passes()) return Reflect.apply(original, this, args);
			const [chunk, encodingOrCallback, callback] = args as [unknown, unknown, unknown];
			keep(stream, chunkText(chunk, encodingOrCallback));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") process.nextTick(done as () => void);
			return true;
		} as StreamWrite;
		target.write = wrapper;
		return { target, original, wrapper };
	};
	const streams = [
		wrapStream("stdout", () => options?.isRendererOutput() === true || terminalControlWrites > 0),
		wrapStream("stderr", () => false),
	];

	const remove = () => {
		if (removed) return;
		removed = true;
		panics();
		for (const { method, original, wrapper } of consoles)
			if (Reflect.get(console, method) === wrapper) Reflect.set(console, method, original);
		for (const { target, original, wrapper } of streams) if (target.write === wrapper) target.write = original;
	};
	return {
		start: (started) => {
			if (!removed && options === undefined) {
				options = started;
				panics = followOwnershipWithPanics(started, (message) => keep("panic", message));
			}
			return remove;
		},
		remove,
	};
}

/**
 * Have the native module hold its panic messages while the renderer owns the terminal, and keep them with `keep` when
 * it stops owning it, when the guard is removed, and as the process exits. Returns what stops following ownership.
 */
function followOwnershipWithPanics(options: TerminalOutputGuardOptions, keep: (message: string) => void): () => void {
	const { watchOwnership, natives: loadNatives } = options;
	if (watchOwnership === undefined || loadNatives === undefined) return () => {};
	let natives: NativePanicOutput | undefined;
	// Loaded once: a native module that could not load is not looked for again each time the renderer starts.
	let loaded = false;
	let holding = false;
	const hold = () => {
		if (holding) return;
		holding = true;
		try {
			if (!loaded) {
				loaded = true;
				natives = loadNatives();
			}
			natives?.setPanicOutput?.("buffer");
		} catch {
			// A native module that cannot hold its panics prints them, as it did before.
		}
	};
	const release = () => {
		if (!holding) return;
		holding = false;
		let messages: string[] = [];
		try {
			natives?.setPanicOutput?.("stderr");
			messages = natives?.takePanicMessages?.() ?? [];
		} catch {
			// Nothing was taken, so nothing is lost: what is still held stays with the native module.
		}
		for (const message of messages) keep(message);
	};
	const unwatch = watchOwnership((owns) => (owns ? hold() : release()));
	if (options.ownsTerminal()) hold();
	// First of the exit listeners, so what it keeps is in the debug log's last flush as the process exits.
	process.prependOnceListener("exit", release);
	return () => {
		unwatch();
		process.off("exit", release);
		release();
	};
}
