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
			const chunk = data.toString("utf8");
			// Ignore escape sequences such as arrow keys.
			if (chunk.startsWith("\u001b")) return;
			for (const char of chunk) {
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
