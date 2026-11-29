import type { AssistantMessage } from "@bastani/atomic-ai";

export const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
export const CHATGPT_MANAGE_USAGE_LABEL = "Manage usage";
export const CHATGPT_PERSONAL_LIMIT_MESSAGE = "Your ChatGPT plan or app usage limit has been reached.";
export const CHATGPT_WORKSPACE_LIMIT_MESSAGE =
	"Your ChatGPT workspace usage limit has been reached. Ask your workspace admin to increase it at admin.openai.com → Workspace → Usage limits.";

export type OpenAiSubscriptionLimitCode =
	| "subscription_sharing_usage_limit_exceeded"
	| "subscription_sharing_workplace_individual_usage_limit_exceeded";

export interface UsageLimitReached {
	code: OpenAiSubscriptionLimitCode;
	actionLabel?: string;
	actionUrl?: string;
}

const PERSONAL_CODE = "subscription_sharing_usage_limit_exceeded";
const WORKPLACE_CODE = "subscription_sharing_workplace_individual_usage_limit_exceeded";
const PERSONAL_CODE_RE = /(?:^|[^a-z0-9_])subscription_sharing_usage_limit_exceeded(?:$|[^a-z0-9_])/i;
const WORKPLACE_CODE_RE =
	/(?:^|[^a-z0-9_])subscription_sharing_workplace_individual_usage_limit_exceeded(?:$|[^a-z0-9_])/i;

export function isOpenAiSubscriptionLimitCode(value: unknown): value is OpenAiSubscriptionLimitCode {
	return value === PERSONAL_CODE || value === WORKPLACE_CODE;
}

/**
 * Derive a normalized limit-reached object strictly from the allowlisted error code.
 * Never trust a persisted action URL from storage.
 */
export function normalizeOpenAiLimitReached(value: unknown): UsageLimitReached | undefined {
	const rawCode =
		typeof value === "string"
			? value.trim().toLowerCase()
			: value !== null && typeof value === "object" && "code" in value && typeof value.code === "string"
				? value.code.trim().toLowerCase()
				: undefined;
	if (rawCode === PERSONAL_CODE) {
		return {
			code: PERSONAL_CODE,
			actionLabel: CHATGPT_MANAGE_USAGE_LABEL,
			actionUrl: CHATGPT_USAGE_URL,
		};
	}
	if (rawCode === WORKPLACE_CODE) {
		return { code: WORKPLACE_CODE };
	}
	return undefined;
}

/**
 * Extract an OpenAI Sign-in-with-ChatGPT subscription limit code from an assistant failure.
 * Prefers the structured `provider_response_failure` error code; if a different structured code is
 * present, never overrides it by scanning error prose.
 */
export function extractOpenAiSubscriptionLimitCode(
	message: Pick<AssistantMessage, "diagnostics" | "errorMessage">,
): OpenAiSubscriptionLimitCode | undefined {
	let sawStructuredCode = false;
	const diagnosticsDescriptor = Object.getOwnPropertyDescriptor(message, "diagnostics");
	const diagnostics = diagnosticsDescriptor?.get ? undefined : message.diagnostics;
	for (const diagnostic of diagnostics ?? []) {
		if (diagnostic.type !== "provider_response_failure") continue;
		const details = diagnostic.details;
		if (!details || typeof details !== "object" || !("errorCode" in details)) continue;
		const errorCode = details.errorCode;
		if (typeof errorCode !== "string" || !errorCode.trim()) continue;
		sawStructuredCode = true;
		const normalized = errorCode.trim().toLowerCase();
		if (isOpenAiSubscriptionLimitCode(normalized)) return normalized;
	}
	if (sawStructuredCode) return undefined;
	const text = message.errorMessage;
	if (typeof text !== "string" || !text) return undefined;
	if (WORKPLACE_CODE_RE.test(text)) return WORKPLACE_CODE;
	if (PERSONAL_CODE_RE.test(text)) return PERSONAL_CODE;
	return undefined;
}

export function limitReachedDescription(limit: UsageLimitReached): string {
	return limit.code === WORKPLACE_CODE ? CHATGPT_WORKSPACE_LIMIT_MESSAGE : CHATGPT_PERSONAL_LIMIT_MESSAGE;
}
