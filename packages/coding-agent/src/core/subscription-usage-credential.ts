import type { Credential } from "@bastani/atomic-ai";

// The Copilot quota API accepts the GitHub login grant, not the exchanged model token.
// These capabilities stay internal; neither the SDK report nor RPC can return raw grants.
export const readSubscriptionCredential = Symbol("readSubscriptionCredential");
export const readSubscriptionUsageContext = Symbol("readSubscriptionUsageContext");

export interface UsageAccountKeyMatch {
	readonly token?: string;
	readonly refreshToken?: string;
	readonly usageObservationId?: string;
}

export interface SubscriptionUsageContext {
	readonly rawCredential: Credential | undefined;
	readonly isRuntimeOverride: boolean;
	readonly hasConfiguredApiKey: boolean;
	readonly configuredBaseUrl: string | undefined;
	readonly authGeneration: number;
	readonly storedType: Credential["type"] | undefined;
}
