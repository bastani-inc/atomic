import { createHash } from "node:crypto";
import type { Api, Model, StreamOptions } from "@bastani/atomic-ai";
import { extractBearerToken } from "../utils/linear-text.js";
import {
	type SubscriptionProvider,
	type UsageWindow,
	usageWindowsFromHeaders,
} from "./subscription-usage-endpoints.js";

const OBSERVATION_AGE_MS = 15 * 60_000;
const observations = new Map<string, { windows: UsageWindow[]; expires: number }>();

export function subscriptionCredentialKey(provider: SubscriptionProvider, token: string): string {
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
			: (model.api === "openai-codex-responses" &&
						(origin === "https://chatgpt.com" || origin === "https://chat.openai.com")) ||
					(model.api === "openai-responses" && origin === "https://api.openai.com")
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
}

export function observedSubscriptionUsage(key: string, now = Date.now()): UsageWindow[] {
	const entry = observations.get(key);
	if (!entry || entry.expires <= now) return [];
	return entry.windows.filter((window) => !window.resetsAt || Date.parse(window.resetsAt) > now);
}
