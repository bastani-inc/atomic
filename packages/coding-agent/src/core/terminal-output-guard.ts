import { Console } from "node:console";
import { Writable } from "node:stream";
import { formatWithOptions } from "node:util";

/** Where output that a guard kept off the terminal was headed. */
export type TerminalOutputSource = "console" | "stdout" | "stderr";

type TerminalStream = "stdout" | "stderr";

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
	/** Keeps output the terminal did not get. `text` formats it, so a record that drops it formats nothing. */
	readonly record: (source: TerminalOutputSource, text: () => string) => void;
}

type StreamWrite = typeof process.stdout.write;

/** Console methods that print to standard error; every other one prints to standard output. */
const STDERR_METHODS: ReadonlySet<string> = new Set(["warn", "error", "trace", "assert"]);
/** Console methods whose output depends on earlier calls: they are formatted as they are called, kept or not. */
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
 * The text a console call would print, formatted as the runtime's console formats it, with the counters, timers and
 * group indentation of the calls this formatter saw before. Both runtimes' consoles format `trace` differently, so it
 * is formatted here, with the message Node prints.
 */
function createConsoleFormatter(): (method: ConsoleMethod, args: readonly unknown[]) => string {
	let text = "";
	const sink = new Writable({
		write(chunk: Buffer, _encoding, done) {
			text += chunk.toString();
			done();
		},
	});
	const formatter = new Console({ stdout: sink, stderr: sink, colorMode: false });
	const call = (method: ConsoleMethod, args: readonly unknown[]) =>
		Reflect.apply(Reflect.get(formatter, method), formatter, args);
	return (method, args) => {
		text = "";
		if (method === "trace") {
			const message = formatWithOptions({ colors: false }, ...args);
			const stack = new Error().stack?.split("\n").slice(3).join("\n") ?? "";
			call("error", [`Trace${message ? `: ${message}` : ""}\n${stack}`]);
		} else call(method, args);
		return text;
	};
}

/** `text` evaluated once, when first asked for. */
function once(text: () => string): () => string {
	let value: string | undefined;
	return () => {
		value ??= text();
		return value;
	};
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

/**
 * While the interactive renderer owns the terminal, send what other code writes there (console calls, standard output
 * that is not the renderer's own, standard error, and what worker threads print through them) to `record` instead, so
 * it is never drawn over the screen. A stream redirected to a file or pipe keeps its output. Before the renderer
 * starts, while it is stopped or suspended, and after it stops, output reaches the terminal as it always did. Returns
 * what removes the guard; a wrapper something else replaced since stays, passing output on.
 */
export function installTerminalOutputGuard(options: TerminalOutputGuardOptions): () => void {
	let removed = false;
	let recording = false;
	const isTerminal = options.isTerminal ?? ((stream: TerminalStream) => process[stream].isTTY === true);
	const keep = (source: TerminalOutputSource, text: () => string): void => {
		if (recording) return;
		recording = true;
		try {
			options.record(source, text);
		} catch {
			// What could not be kept is dropped: the terminal is not where it goes.
		} finally {
			recording = false;
		}
	};
	const guarding = (stream: TerminalStream) => !removed && options.ownsTerminal() && isTerminal(stream);

	const consoleText = createConsoleFormatter();
	const consoleWrites: ReadonlyArray<ConsoleMethod | typeof BUN_CONSOLE_WRITE> = [
		...CONSOLE_METHODS,
		...(typeof Reflect.get(console, BUN_CONSOLE_WRITE) === "function" ? [BUN_CONSOLE_WRITE] : []),
	];
	const consoles = consoleWrites.map((method) => {
		const original = Reflect.get(console, method) as (...args: unknown[]) => unknown;
		const wrapper = (...args: unknown[]): void => {
			if (!guarding(STDERR_METHODS.has(method) ? "stderr" : "stdout")) {
				Reflect.apply(original, console, args);
				return;
			}
			if (method === BUN_CONSOLE_WRITE || method === "clear" || (method === "assert" && args[0])) return;
			if (STATEFUL_METHODS.has(method)) {
				const text = consoleText(method, args);
				if (text) keep("console", () => text);
				return;
			}
			keep(
				"console",
				once(() => consoleText(method, args)),
			);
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
			const text = chunkText(chunk, encodingOrCallback);
			keep(stream, () => text);
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") process.nextTick(done as () => void);
			return true;
		} as StreamWrite;
		target.write = wrapper;
		return { target, original, wrapper };
	};
	const streams = [
		wrapStream("stdout", () => options.isRendererOutput() || terminalControlWrites > 0),
		wrapStream("stderr", () => false),
	];

	return () => {
		if (removed) return;
		removed = true;
		for (const { method, original, wrapper } of consoles)
			if (Reflect.get(console, method) === wrapper) Reflect.set(console, method, original);
		for (const { target, original, wrapper } of streams) if (target.write === wrapper) target.write = original;
	};
}
