import { dirname } from "node:path";
import { builtinProviders } from "@bastani/atomic-ai/providers/all";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { sqliteSessionResumeArgs } from "../../core/session-resume-args.js";
import { pathExists } from "../../core/tools/path-utils.ts";
import { isUnknownModel } from "../../core/unknown-model.ts";

export { isUnknownModel };

import { quoteForShell } from "./chat-input-actions.ts";
import { type RowRange, rowsFrom } from "./components/transcript-block-clicks.ts";
import {
	APP_NAME,
	BUILTIN_SLASH_COMMANDS,
	defaultModelPerProvider,
	type SessionManager,
	Text,
} from "./interactive-mode-deps.ts";
import type { Expandable } from "./interactive-mode-types.ts";

export function isExpandable(obj: unknown): obj is Expandable {
	return typeof obj === "object" && obj !== null && "setExpanded" in obj && typeof obj.setExpanded === "function";
}

/** Text that Ctrl+O, or a click anywhere on it, switches between a collapsed and an expanded form. */
export class ExpandableText extends Text implements Expandable {
	readonly expandsOnClick = true;
	private expanded: boolean;
	private contentWidth: number | undefined;
	private readonly textPaddingX: number;

	private declare getCollapsedText: (width?: number) => string;
	private declare getExpandedText: (width?: number) => string;

	constructor(
		getCollapsedText: (width?: number) => string,
		getExpandedText: (width?: number) => string,
		expanded = false,
		paddingX = 0,
		paddingY = 0,
	) {
		super(expanded ? getExpandedText() : getCollapsedText(), paddingX, paddingY);
		this.getCollapsedText = getCollapsedText;
		this.getExpandedText = getExpandedText;
		this.expanded = expanded;
		this.textPaddingX = paddingX;
	}

	isExpanded(): boolean {
		return this.expanded;
	}

	clickArea(width: number): RowRange | undefined {
		return rowsFrom(0, this.render(width).length);
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.refresh();
	}

	/** Show new text, keeping whether the block is expanded. */
	replaceText(getCollapsedText: (width?: number) => string, getExpandedText: (width?: number) => string): void {
		this.getCollapsedText = getCollapsedText;
		this.getExpandedText = getExpandedText;
		this.refresh();
	}

	refresh(): void {
		const width = this.contentWidth;
		this.setText(this.expanded ? this.getExpandedText(width) : this.getCollapsedText(width));
	}

	override render(width: number): string[] {
		// Text getters may adapt their layout to the available content width
		// (e.g. the startup banner drops its side-by-side meta column on narrow
		// terminals), so refresh whenever the render width changes.
		const contentWidth = Math.max(1, width - this.textPaddingX * 2);
		if (contentWidth !== this.contentWidth) {
			this.contentWidth = contentWidth;
			this.refresh();
		}
		return super.render(width);
	}
}

const DEAD_TERMINAL_ERROR_CODES = new Set(["EIO", "EPIPE", "ENOTCONN", "ENOTTY"]);

export function isDeadTerminalError(error: unknown): boolean {
	if (!error || typeof error !== "object" || !("code" in error)) {
		return false;
	}
	const code = (error as NodeJS.ErrnoException).code;
	return code !== undefined && DEAD_TERMINAL_ERROR_CODES.has(code);
}

export function formatCrashExtensionHint(extensionMatches: readonly string[] | undefined): string | undefined {
	const matches = Array.isArray(extensionMatches)
		? extensionMatches.filter((match): match is string => typeof match === "string" && match.length > 0)
		: [];
	if (matches.length === 0) return undefined;
	const quoted = matches.map((match) => `\`${match}\``);
	const labels =
		quoted.length === 1
			? quoted[0]
			: quoted.length === 2
				? quoted.join(" and ")
				: `${quoted.slice(0, -1).join(", ")}, and ${quoted[quoted.length - 1]}`;
	const noun = matches.length === 1 ? "extension" : "extensions";
	const pronoun = matches.length === 1 ? "it" : "them";
	return `A stack frame came from loaded ${noun} ${labels}, which may be involved. Try disabling ${pronoun} with \`${APP_NAME} config\`, or run \`${APP_NAME} -ne\` to confirm.`;
}

export const ANTHROPIC_SUBSCRIPTION_AUTH_WARNING =
	"Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage.";

export const BUILTIN_SLASH_COMMAND_NAMES = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));

export function isAnthropicSubscriptionAuthKey(apiKey: string | undefined): boolean {
	return typeof apiKey === "string" && apiKey.startsWith("sk-ant-oat");
}

export interface ResumeTargetHost {
	getSettledResumeTarget(): { readonly sessionId: string; readonly sessionLocation?: string } | undefined;
}

function settledResumeTarget(
	runtimeHost: AgentSessionRuntime | ResumeTargetHost | undefined,
): { readonly sessionId: string; readonly sessionLocation?: string } | undefined {
	if (
		runtimeHost !== undefined &&
		"getSettledResumeTarget" in runtimeHost &&
		typeof runtimeHost.getSettledResumeTarget === "function"
	) {
		return runtimeHost.getSettledResumeTarget();
	}
	return undefined;
}

/** The command that resumes this session, quoted for the shell people use on `platform`. */
export async function formatResumeCommand(
	sessionManager: SessionManager,
	platform: NodeJS.Platform = process.platform,
	runtimeHost?: AgentSessionRuntime | ResumeTargetHost,
): Promise<string | undefined> {
	if (!process.stdout.isTTY) return undefined;
	if (!sessionManager.isPersisted()) return undefined;

	const settled = settledResumeTarget(runtimeHost);
	const sessionId = settled?.sessionId ?? sessionManager.getSessionId();
	const sessionFile = settled?.sessionLocation ?? sessionManager.getSessionFile();
	if (sessionFile && !(await pathExists(sessionFile))) return undefined;

	const quote = (value: string) => quoteForShell(value, platform);
	const args = [APP_NAME];
	if (sessionManager.getSessionStore().descriptor.adapter === "jsonl") {
		const sessionDir = settled?.sessionLocation ? dirname(settled.sessionLocation) : sessionManager.getSessionDir();
		args.push("--session-dir", quote(sessionDir));
	} else {
		args.push(...sqliteSessionResumeArgs(sessionManager.getSessionStore()).map(quote));
	}
	args.push("--session", quote(sessionId));
	return args.join(" ");
}

export function hasDefaultModelProvider(providerId: string): boolean {
	return Object.hasOwn(defaultModelPerProvider, providerId);
}

export const BEDROCK_PROVIDER_ID = "amazon-bedrock";

/** @deprecated Login options are now built directly from provider auth metadata. */
export function isApiKeyLoginProvider(
	providerId: string,
	oauthProviderIds: ReadonlySet<string>,
	_builtInProviderIds?: ReadonlySet<string>,
): boolean {
	const builtin = builtinProviders().find((provider) => provider.id === providerId);
	return builtin ? builtin.auth.apiKey?.login !== undefined : !oauthProviderIds.has(providerId);
}
