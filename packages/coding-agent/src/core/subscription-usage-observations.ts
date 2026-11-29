import { createHash } from "node:crypto";
import type { Api, Model, StreamOptions } from "@bastani/atomic-ai";
import { extractBearerToken } from "../utils/linear-text.js";
import {
	requestRateLimitsFromHeaders,
	type SubscriptionProvider,
	type UsageDetails,
	type UsageWindow,
	usageWindowsFromCodexEvent,
	usageWindowsFromHeaders,
} from "./subscription-usage-endpoints.js";

const OBSERVATION_AGE_MS = 15 * 60_000;
const observations = new Map<string, { windows: UsageWindow[]; expires: number }>();

const directObservations = new Map<string, { key: string; observedAt: number; details: UsageDetails }>();
const listeners = new Set<(provider: string) => void>();

export function onSubscriptionUsageObserved(listener: (provider: string) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function publishObservation(provider: string): void {
	for (const listener of listeners) listener(provider);
}

export function subscriptionCredentialKey(provider: SubscriptionProvider | "openai-direct", token: string): string {
	return createHash("sha256").update(`${provider}\0${token}`).digest("hex");
}

export function subscriptionBearer(auth: Pick<StreamOptions, "apiKey" | "headers">): string | undefined {
	const authorization = Object.entries(auth.headers ?? {}).find(
		([name]) => name.toLowerCase() === "authorization",
	)?.[1];
	return authorization == null ? auth.apiKey : extractBearerToken(authorization);
}

export function observeSubscriptionUsage(
	model: Model<Api>,
	auth: Pick<StreamOptions, "apiKey" | "headers">,
	headers: Record<string, string>,
): void {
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
	const windows = usageWindowsFromHeaders(provider, headers);
	if (!windows.length) return;
	const now = Date.now();
	for (const [key, entry] of observations) if (entry.expires <= now) observations.delete(key);
	observations.set(subscriptionCredentialKey(provider, token), { windows, expires: now + OBSERVATION_AGE_MS });
	publishObservation(model.provider);
}

/** The direct API grant has no usage endpoint. Keep only the normalized figures from model calls we already made. */
export function openAiDirectUsageObserver(model: Model<Api>, auth: Pick<StreamOptions, "apiKey" | "headers">) {
	try {
		if (new URL(model.baseUrl).origin !== "https://api.openai.com") return undefined;
	} catch {
		return undefined;
	}
	const token = subscriptionBearer(auth);
	if (!token) return undefined;
	const key = subscriptionCredentialKey("openai-direct", token);
	return {
		headers(headers: Record<string, string>): void {
			const observedAt = Date.now();
			const windows = usageWindowsFromHeaders("codex", headers);
			const rateLimits = windows.length ? [] : requestRateLimitsFromHeaders(headers, observedAt);
			if (windows.length || rateLimits.length) {
				directObservations.set(model.provider, {
					key,
					observedAt,
					details: { windows, ...(rateLimits.length ? { rateLimits } : {}) },
				});
				publishObservation(model.provider);
			}
		},
		streamEvent(event: unknown): void {
			const windows = usageWindowsFromCodexEvent(event);
			if (windows.length) {
				directObservations.set(model.provider, { key, observedAt: Date.now(), details: { windows } });
				publishObservation(model.provider);
			}
		},
	};
}

export function observedOpenAiDirectUsage(
	provider: string,
	token: string,
): ({ observedAt: string } & UsageDetails) | undefined {
	const entry = directObservations.get(provider);
	return entry?.key === subscriptionCredentialKey("openai-direct", token)
		? { observedAt: new Date(entry.observedAt).toISOString(), ...structuredClone(entry.details) }
		: undefined;
}

export function observedSubscriptionUsage(key: string, now = Date.now()): UsageWindow[] {
	const entry = observations.get(key);
	if (!entry || entry.expires <= now) return [];
	return entry.windows.filter((window) => !window.resetsAt || Date.parse(window.resetsAt) > now);
}
