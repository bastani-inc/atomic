import { StdinBuffer } from "@bastani/atomic-tui";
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
/** Characters that end or cancel the prompt; no key's escape sequence contains them. */
const PROMPT_CONTROLS = /[\r\n\u0003\u0004]/;
/** Ctrl+C and Ctrl+D, which cancel the prompt. */
const PROMPT_CANCELS = /[\u0003\u0004]/;
/** How long an ESC that ends a read waits for the rest of its sequence: StdinBuffer's own wait for one. */
const HELD_ESC_MS = 50;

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
			clearTimeout(heldEscTimer);
			keys.destroy();
			keys.removeAllListeners();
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
		const type = (text: string) => {
			for (const char of text) {
				if (settled) return;
				if (char === "\r" || char === "\n") {
					settle(() => resolve(value));
				} else if (char === "\u0003" || char === "\u0004") {
					interrupt();
				} else if (char === "\u007f" || char === "\b") {
					value = Array.from(value).slice(0, -1).join("");
				} else if (char >= " ") {
					value += char;
				}
			}
		};
		// The terminal's reads are split into keys, so a key's escape sequence is told apart from typed input in the same
		// read and is kept whole across reads: an arrow or function key, or a stray terminal report (#6960).
		const keys = new StdinBuffer();
		keys.on("data", (sequence) => {
			if (!sequence.startsWith(ESC)) return type(sequence);
			// ESC with one character is Alt with that key, or an ESC pasted without bracketed paste: the character counts,
			// and the ESC is dropped like any other control character.
			if (sequence.length === 2) return type(sequence.slice(1));
			// Enter, Ctrl+C and Ctrl+D are never part of a key's sequence: an unfinished one framed with them still has them.
			const control = sequence.slice(1).search(PROMPT_CONTROLS);
			if (control !== -1) type(sequence.slice(control + 1));
		});
		keys.on("paste", type);
		// A read that ends in ESC can end inside a key's sequence, such as Alt with an arrow key, whose rest comes in the
		// next read: the ESC waits for that read. One that comes later is typed as it is, after the Escape key, which is
		// ignored.
		let heldEsc = false;
		let heldEscTimer: ReturnType<typeof setTimeout> | undefined;
		const onData = (data: Buffer) => {
			clearTimeout(heldEscTimer);
			const read = (heldEsc ? ESC : "") + data.toString("utf8");
			const endsInEsc = read.endsWith(ESC);
			keys.process(endsInEsc ? read.slice(0, -1) : read);
			if (settled) return;
			// Inside a bracketed paste StdinBuffer finds a split end marker itself, and the ESC must not be dropped.
			heldEsc = endsInEsc && !keys.pasting;
			if (endsInEsc && !heldEsc) keys.process(ESC);
			if (heldEsc) {
				heldEscTimer = setTimeout(() => {
					heldEsc = false;
				}, HELD_ESC_MS);
			}
			// StdinBuffer keeps a bracketed paste, or a terminal report it recognizes, until its end arrives. Ctrl+C or Ctrl+D
			// in the read cancels all the same: one that StdinBuffer handed on has ended the prompt already.
			if (PROMPT_CANCELS.test(read)) interrupt();
		};
		stdin.setRawMode(true);
		stdin.on("data", onData);
		stdin.once("end", interrupt);
		signal.addEventListener("abort", onAbort, { once: true });
		stdin.resume();
		process.stdout.write(message);
	});
}
