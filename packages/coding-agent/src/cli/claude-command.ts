import type { ProviderAuthInteraction } from "@bastani/atomic-ai";
import { APP_NAME } from "../config.js";
import { createProcessLoginTerminal, type LoginTerminal } from "./auth-terminal.js";

const usage = `Usage: ${APP_NAME} claude setup-token`;
const helpFlags = new Set(["help", "--help", "-h"]);

export async function runClaudeCommand(
	args: string[],
	terminal: LoginTerminal,
	issue: (interaction: ProviderAuthInteraction) => Promise<string>,
	signal: AbortSignal,
): Promise<number> {
	const setup = args[0] === "setup-token";
	if (
		!args.length ||
		(args.length === 1 && helpFlags.has(args[0])) ||
		(setup && args.length === 2 && helpFlags.has(args[1]))
	) {
		terminal.write(
			`${usage}\nApprove access in your browser to print a one-year Claude subscription token.\nStore it securely as CLAUDE_CODE_OAUTH_TOKEN. Atomic does not save it.`,
		);
		return 0;
	}
	if (!setup || args.length !== 1) {
		terminal.error(usage);
		return 1;
	}
	if (!terminal.interactive) {
		terminal.error(`${usage} requires an interactive terminal for input and output.`);
		return 1;
	}
	try {
		signal.throwIfAborted();
		const token = await issue({
			signal,
			notify(event) {
				signal.throwIfAborted();
				if (event.type !== "auth_url") return;
				terminal.write(`Approve access in your browser. If it doesn't open, visit:\n${event.url}`);
				terminal.openUrl(event.url);
			},
			async prompt(prompt) {
				if (prompt.type !== "manual_code") throw new Error("Unexpected sign-in prompt");
				return terminal.secret(
					"Waiting for approval. If needed, paste the redirect URL (hidden): ",
					prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal,
				);
			},
		});
		signal.throwIfAborted();
		terminal.write("Save this token securely as CLAUDE_CODE_OAUTH_TOKEN. Atomic does not save a copy:");
		terminal.write(token);
		return 0;
	} catch {
		terminal.error(signal.aborted ? "Token setup cancelled." : "Could not create a Claude token. Try again.");
		return signal.aborted ? 130 : 1;
	}
}

export async function handleClaudeCommand(args: string[]): Promise<number> {
	const controller = new AbortController();
	const interrupt = () => controller.abort();
	process.on("SIGINT", interrupt);
	try {
		return await runClaudeCommand(
			args,
			createProcessLoginTerminal(interrupt),
			async (interaction) => {
				const { requestAnthropicSetupToken } = await import("@bastani/atomic-ai/lazy-oauth");
				return requestAnthropicSetupToken(interaction);
			},
			controller.signal,
		);
	} finally {
		process.off("SIGINT", interrupt);
	}
}
