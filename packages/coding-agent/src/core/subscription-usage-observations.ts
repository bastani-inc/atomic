import { createHash } from "node:crypto";
import type { Api, Model, StreamOptions } from "@bastani/atomic-ai";
import { extractBearerToken } from "../utils/linear-text.js";
import type { StoredUsage } from "./storage/session/usage-observations.js";
import {
	requestRateLimitsFromHeaders,
	type UsageDetails,
	type UsageWindow,
	usageWindowsFromCodexEvent,
	usageWindowsFromHeaders,
} from "./subscription-usage-endpoints.js";
import type { UsageProvider } from "./subscription-usage-identity.js";

const MAX_LOCAL_OBSERVATIONS = 128;
const observations = new Map<string, StoredUsage>();
const directObservations = new Map<string, StoredUsage & { key: string }>();

export type UsageObservationPublisher = (kind: UsageProvider, observation: StoredUsage) => void;

function record<T>(map: Map<string, T>, key: string, observation: T): void {
	map.delete(key);
	map.set(key, observation);
	if (map.size > MAX_LOCAL_OBSERVATIONS) map.delete(map.keys().next().value!);
}

export function subscriptionCredentialKey(provider: UsageProvider, token: string): string {
	return createHash("sha256").update(`${provider}\0${token}`).digest("hex");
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
) {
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

/** The direct API grant has no usage endpoint. Keep only normalized figures from ordinary model calls. */
export function openAiDirectUsageObserver(
	model: Model<Api>,
	auth: Pick<StreamOptions, "apiKey" | "headers">,
	publish?: UsageObservationPublisher,
) {
	try {
		if (new URL(model.baseUrl).origin !== "https://api.openai.com") return undefined;
	} catch {
		return undefined;
	}
	const token = subscriptionBearer(auth);
	if (!token) return undefined;
	const key = subscriptionCredentialKey("openai-direct", token);
	const save = (observedAt: number, details: UsageDetails) => {
		record(directObservations, model.provider, { key, observedAt, details });
		publish?.("openai-direct", { observedAt, details });
	};
	return {
		headers(headers: Record<string, string>): void {
			const observedAt = Date.now();
			const windows = usageWindowsFromHeaders("codex", headers);
			const rateLimits = windows.length ? [] : requestRateLimitsFromHeaders(headers, observedAt);
			if (windows.length || rateLimits.length)
				save(observedAt, { windows, ...(rateLimits.length ? { rateLimits } : {}) });
		},
		streamEvent(event: unknown): void {
			const windows = usageWindowsFromCodexEvent(event);
			if (windows.length) save(Date.now(), { windows });
		},
	};
}

export function observedOpenAiDirectUsage(provider: string, token: string): StoredUsage | undefined {
	const entry = directObservations.get(provider);
	return entry?.key === subscriptionCredentialKey("openai-direct", token) ? entry : undefined;
}

export function observedSubscriptionUsage(key: string): StoredUsage | undefined {
	return observations.get(key);
}
