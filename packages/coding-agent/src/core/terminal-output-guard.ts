import { formatWithOptions, type InspectOptions, inspect } from "node:util";

/** Where output that a guard kept off the terminal was headed. */
export type TerminalOutputSource = "console" | "stdout" | "stderr";

export interface TerminalOutputGuardOptions {
	/** Whether the interactive renderer draws on the terminal right now. */
	readonly ownsTerminal: () => boolean;
	/** Whether the write in progress is the renderer's own output: a frame, a query, a mode it sets. */
	readonly isRendererOutput: () => boolean;
	/** Keeps output the terminal did not get. */
	readonly record: (source: TerminalOutputSource, text: string) => void;
}

type StreamWrite = typeof process.stdout.write;
type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug" | "trace" | "dir";

const CONSOLE_METHODS: readonly ConsoleMethod[] = ["log", "info", "warn", "error", "debug", "trace", "dir"];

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

function consoleText(method: ConsoleMethod, args: readonly unknown[]): string {
	if (method === "dir") return `${inspect(args[0], args[1] as InspectOptions | undefined)}\n`;
	const text = formatWithOptions({ colors: false }, ...args);
	if (method !== "trace") return `${text}\n`;
	const stack = new Error().stack?.split("\n").slice(3).join("\n") ?? "";
	return `Trace${text ? `: ${text}` : ""}\n${stack}\n`;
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
 * it is never drawn over the screen. Before the renderer starts, while it is stopped or suspended, and after it stops,
 * output reaches the terminal as it always did. Returns what removes the guard; a wrapper something else replaced
 * since stays, passing output on.
 */
export function installTerminalOutputGuard(options: TerminalOutputGuardOptions): () => void {
	let removed = false;
	let recording = false;
	const keep = (source: TerminalOutputSource, text: string): void => {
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
	const guarding = () => !removed && options.ownsTerminal();

	const consoles = CONSOLE_METHODS.map((method) => {
		const original = console[method];
		const wrapper = (...args: unknown[]): void => {
			if (guarding()) keep("console", consoleText(method, args));
			else Reflect.apply(original, console, args);
		};
		console[method] = wrapper;
		return { method, original, wrapper };
	});

	const wrapStream = (stream: NodeJS.WriteStream, source: "stdout" | "stderr", passes: () => boolean) => {
		const original = stream.write;
		const wrapper = function (this: NodeJS.WriteStream, ...args: Parameters<StreamWrite>): boolean {
			if (!guarding() || passes()) return Reflect.apply(original, this, args);
			const [chunk, encodingOrCallback, callback] = args as [unknown, unknown, unknown];
			keep(source, chunkText(chunk, encodingOrCallback));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") process.nextTick(done as () => void);
			return true;
		} as StreamWrite;
		stream.write = wrapper;
		return { stream, original, wrapper };
	};
	const streams = [
		wrapStream(process.stdout, "stdout", () => options.isRendererOutput() || terminalControlWrites > 0),
		wrapStream(process.stderr, "stderr", () => false),
	];

	return () => {
		if (removed) return;
		removed = true;
		for (const { method, original, wrapper } of consoles) if (console[method] === wrapper) console[method] = original;
		for (const { stream, original, wrapper } of streams) if (stream.write === wrapper) stream.write = original;
	};
}
