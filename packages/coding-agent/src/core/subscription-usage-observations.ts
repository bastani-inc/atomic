import { createHmac, randomBytes } from "node:crypto";
import type { Api, AssistantMessage, Credential, Model, StreamOptions } from "@bastani/atomic-ai";
import { extractBearerToken } from "../utils/linear-text.js";
import type { StoredUsage } from "./storage/session/usage-observations.js";
import {
	requestRateLimitsFromHeaders,
	type UsageDetails,
	type UsageWindow,
	usageWindowsFromCodexEvent,
	usageWindowsFromHeaders,
} from "./subscription-usage-endpoints.js";
import { openAiDirectLocalAccountKey, type UsageProvider } from "./subscription-usage-identity.js";
import { extractOpenAiSubscriptionLimitCode, normalizeOpenAiLimitReached } from "./subscription-usage-openai-direct.js";

const MAX_LOCAL_OBSERVATIONS = 128;
const PROCESS_SUBSCRIPTION_CREDENTIAL_KEY = randomBytes(32);
const observations = new Map<string, StoredUsage>();
const directObservations = new Map<string, StoredUsage>();

export type UsageObservationPublisher = (kind: UsageProvider, observation: StoredUsage) => void;

export interface UsageStreamTerminalObserver {
	onComplete(message: AssistantMessage): void;
	onError(message: AssistantMessage): void;
}

export interface UsageStreamObserver {
	headers(headers: Record<string, string>): void;
	streamEvent?(event: unknown): void;
	terminal?: UsageStreamTerminalObserver;
}

/**
 * The reading to keep when `next` reports no usage numbers: the previous numbers stay, and only the usage limit is set
 * or cleared. A request without usage headers says nothing about usage, so it must never erase what an earlier one saw.
 */
export function keepUsageNumbers(previous: StoredUsage | undefined, next: StoredUsage): StoredUsage {
	if (!previous || next.details.windows.length || next.details.rateLimits?.length) return next;
	const { limitReached: _previousLimit, ...numbers } = previous.details;
	const { limitReached } = next.details;
	return { observedAt: next.observedAt, details: { ...numbers, ...(limitReached ? { limitReached } : {}) } };
}

function record<T>(map: Map<string, T>, key: string, observation: T): void {
	map.delete(key);
	map.set(key, observation);
	if (map.size > MAX_LOCAL_OBSERVATIONS) map.delete(map.keys().next().value!);
}

export function subscriptionCredentialKey(provider: UsageProvider, token: string): string {
	return createHmac("sha256", PROCESS_SUBSCRIPTION_CREDENTIAL_KEY).update(`${provider}\0${token}`).digest("hex");
}

export function subscriptionBearer(auth: Pick<StreamOptions, "apiKey" | "headers">): string | undefined {
	const authorization = Object.entries(auth.headers ?? {}).find(
		([name]) => name.toLowerCase() === "authorization",
	)?.[1];
	return authorization == null ? auth.apiKey : extractBearerToken(authorization);
}

export function subscriptionUsageObserver(
	model: Model<Api>,
	auth: Pick<StreamOptions, "apiKey" | "headers">,
	publish?: UsageObservationPublisher,
): UsageStreamObserver | undefined {
	let origin: string;
	try {
		origin = new URL(model.baseUrl).origin;
	} catch {
		return;
	}
	const provider =
		model.api === "anthropic-messages" && origin === "https://api.anthropic.com"
			? "claude"
			: model.api === "openai-codex-responses" &&
					(origin === "https://chatgpt.com" || origin === "https://chat.openai.com")
				? "codex"
				: undefined;
	if (!provider) return;
	const token = subscriptionBearer(auth);
	if (!token) return;
	const key = subscriptionCredentialKey(provider, token);
	const save = (windows: UsageWindow[]) => {
		if (!windows.length) return;
		const observation = { observedAt: Date.now(), details: { windows } };
		record(observations, key, observation);
		publish?.(provider, observation);
	};
	return {
		headers: (headers: Record<string, string>) => save(usageWindowsFromHeaders(provider, headers)),
		streamEvent: provider === "codex" ? (event: unknown) => save(usageWindowsFromCodexEvent(event)) : undefined,
	};
}

function nextDirectObservedAt(accountKey: string): number {
	const previous = directObservations.get(accountKey)?.observedAt ?? 0;
	return Math.max(Date.now(), previous + 1);
}

/**
 * The direct ChatGPT API grant has no usage endpoint. Buffer headers and stream events per
 * accepted attempt and publish one terminal observation on completion or subscription-limit error
 * so premature 200 headers never clear a remote limit before the stream completes.
 */
export function openAiDirectUsageObserver(
	model: Model<Api>,
	auth: Pick<StreamOptions, "apiKey" | "headers">,
	publish?: UsageObservationPublisher,
	credential?: Credential,
): UsageStreamObserver | undefined {
	try {
		if (new URL(model.baseUrl).origin !== "https://api.openai.com") return undefined;
	} catch {
		return undefined;
	}
	const token = subscriptionBearer(auth);
	if (!token) return undefined;
	const accountKey = openAiDirectLocalAccountKey(token, credential);
	let settled = false;
	let bufferedWindows: UsageWindow[] | undefined;
	let bufferedRateLimitHeaders: Record<string, string> | undefined;

	const commit = (buildDetails: (observedAt: number) => UsageDetails) => {
		const observedAt = nextDirectObservedAt(accountKey);
		const observation = keepUsageNumbers(directObservations.get(accountKey), {
			observedAt,
			details: buildDetails(observedAt),
		});
		record(directObservations, accountKey, observation);
		publish?.("openai-direct", observation);
	};

	return {
		headers(headers: Record<string, string>): void {
			if (settled) return;
			// Reset per HTTP response so an internal retry (such as service-tier fallback) cannot leak rejected headers.
			bufferedWindows = undefined;
			bufferedRateLimitHeaders = undefined;
			const windows = usageWindowsFromHeaders("codex", headers);
			if (windows.length) {
				bufferedWindows = windows;
				return;
			}
			if (requestRateLimitsFromHeaders(headers, Date.now()).length) {
				bufferedRateLimitHeaders = { ...headers };
			}
		},
		streamEvent(event: unknown): void {
			if (settled) return;
			const windows = usageWindowsFromCodexEvent(event);
			if (windows.length) {
				bufferedWindows = windows;
				bufferedRateLimitHeaders = undefined;
			}
		},
		terminal: {
			onError(message: AssistantMessage): void {
				if (settled) return;
				settled = true;
				if (message.stopReason === "aborted") return;
				const code = extractOpenAiSubscriptionLimitCode(message);
				if (!code) return;
				const limitReached = normalizeOpenAiLimitReached(code);
				if (!limitReached) return;
				commit(() => ({ windows: [], limitReached }));
			},
			onComplete(message: AssistantMessage): void {
				if (settled) return;
				settled = true;
				if (message.stopReason === "error" || message.stopReason === "aborted") return;
				if (bufferedWindows?.length) {
					const windows = bufferedWindows;
					commit(() => ({ windows }));
				} else if (bufferedRateLimitHeaders) {
					const headers = bufferedRateLimitHeaders;
					commit((observedAt) => ({ windows: [], rateLimits: requestRateLimitsFromHeaders(headers, observedAt) }));
				} else {
					commit(() => ({ windows: [] }));
				}
			},
		},
	};
}

/** Reconcile a newer or equal-ms shared-store observation into local high-water memory so later read timeouts never roll back. */
export function reconcileOpenAiDirectUsage(accountKey: string, observation: StoredUsage): void {
	const existing = directObservations.get(accountKey);
	if (!existing || observation.observedAt >= existing.observedAt) {
		record(directObservations, accountKey, observation);
	}
}

export function observedOpenAiDirectUsage(accountKey: string, fallbackKey?: string): StoredUsage | undefined {
	const primary = directObservations.get(accountKey);
	if (!fallbackKey || fallbackKey === accountKey) return primary;
	const fallback = directObservations.get(fallbackKey);
	if (!primary) return fallback;
	if (!fallback) return primary;
	return primary.observedAt >= fallback.observedAt ? primary : fallback;
}

export function observedSubscriptionUsage(key: string): StoredUsage | undefined {
	return observations.get(key);
}
