import { openBrowser } from "../utils/open-browser.ts";
import { questionTerminal } from "../utils/terminal-question.js";

/** Output shared by the terminal authentication commands. */
export interface AuthOutput {
	write(line: string): void;
	error(line: string): void;
}

/** Line-based terminal I/O for `atomic auth login`. Prompts reject with the abort reason when `signal` aborts. */
export interface LoginTerminal extends AuthOutput {
	/** Whether stdin and stdout are a terminal; login prompts need one. */
	interactive: boolean;
	question(message: string, signal: AbortSignal): Promise<string>;
	/** Read a line without echoing it. */
	secret(message: string, signal: AbortSignal): Promise<string>;
	openUrl(url: string): void;
}

/**
 * Terminal I/O on stdin and stdout. `onInterrupt` runs on Ctrl+C or EOF in a question, and on Ctrl+C, Ctrl+D or EOF
 * in a secret.
 */
export function createProcessLoginTerminal(onInterrupt: () => void): LoginTerminal {
	return {
		interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
		write: (line) => process.stdout.write(`${line}\n`),
		error: (line) => process.stderr.write(`${line}\n`),
		question: (message, signal) => questionTerminal(message, { signal, output: process.stdout, onInterrupt }),
		secret: (message, signal) => readSecret(message, signal, onInterrupt),
		openUrl: openBrowser,
	};
}

const ESC = "\u001b";

/**
 * The typed characters of one terminal read, without what keys such as arrows, function keys and Alt combinations
 * send: CSI (`ESC [` up to its final byte, which also covers bracketed paste markers), SS3 (`ESC O` and one character),
 * the Linux console's function keys (`ESC [ [` and one character, which Node and Bun read on Windows for F1 to F5), and
 * `ESC` with one character (Alt). One read can hold both kinds: an arrow key pressed while typing, or a pasted key with
 * its Enter after a key's sequence. A lone `ESC` that ends the read is the Escape key.
 */
function withoutKeySequences(read: string): string {
	const chars = Array.from(read);
	let typed = "";
	let index = 0;
	while (index < chars.length) {
		if (chars[index] !== ESC) {
			typed += chars[index];
			index += 1;
		} else if (chars[index + 1] === ESC) {
			// Alt with a key that sends its own sequence: the next ESC starts it.
			index += 1;
		} else if (chars[index + 1] === "[" && chars[index + 2] === "[") {
			index += 4;
		} else if (chars[index + 1] === "[") {
			index += 2;
			while (index < chars.length && !isCsiFinalByte(chars[index]!)) index += 1;
			index += 1;
		} else {
			// SS3 (`ESC O` and a character), Alt with a character, or the Escape key at the end of the read.
			index += chars[index + 1] === "O" ? 3 : 2;
		}
	}
	return typed;
}

function isCsiFinalByte(char: string): boolean {
	const code = char.codePointAt(0)!;
	return code >= 0x40 && code <= 0x7e;
}

function readSecret(message: string, signal: AbortSignal, onInterrupt: () => void): Promise<string> {
	const stdin = process.stdin;
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason);
			return;
		}
		const wasRaw = stdin.isRaw === true;
		let value = "";
		let settled = false;
		const settle = (outcome: () => void) => {
			if (settled) return;
			settled = true;
			stdin.off("data", onData);
			stdin.off("end", interrupt);
			signal.removeEventListener("abort", onAbort);
			stdin.setRawMode(wasRaw);
			stdin.pause();
			process.stdout.write("\n");
			outcome();
		};
		const onAbort = () => settle(() => reject(signal.reason));
		// Raw mode turns Ctrl+D into a character, so only a closed stdin ends the stream.
		const interrupt = () => {
			onInterrupt();
			settle(() => reject(signal.aborted ? signal.reason : new DOMException("Login interrupted", "AbortError")));
		};
		const onData = (data: Buffer) => {
			for (const char of withoutKeySequences(data.toString("utf8"))) {
				if (char === "\r" || char === "\n") {
					settle(() => resolve(value));
					return;
				}
				if (char === "\u0003" || char === "\u0004") {
					interrupt();
					return;
				}
				if (char === "\u007f" || char === "\b") {
					value = Array.from(value).slice(0, -1).join("");
				} else if (char >= " ") {
					value += char;
				}
			}
		};
		stdin.setRawMode(true);
		stdin.on("data", onData);
		stdin.once("end", interrupt);
		signal.addEventListener("abort", onAbort, { once: true });
		stdin.resume();
		process.stdout.write(message);
	});
}
