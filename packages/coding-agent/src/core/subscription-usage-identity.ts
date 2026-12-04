import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Credential } from "@bastani/atomic-ai";
import { codexAccountId } from "./provider-account.ts";
import type { SubscriptionProvider } from "./subscription-usage-endpoints.js";
import { isCopilotEnterpriseOAuth, isCopilotRawToken } from "./subscription-usage-token-auth.js";

export type UsageProvider = SubscriptionProvider | "openai-direct";
export const readUsageAccountKey = Symbol("readUsageAccountKey");
export const recordUsageAccountIdentity = Symbol("recordUsageAccountIdentity");

/** The Claude account and organization of a login, as Anthropic's token and profile responses name them. */
export interface ClaudeAccountIdentity {
	readonly accountUuid: string;
	readonly organizationUuid: string;
}

export function isUsageCredential(kind: UsageProvider, credential: Credential | undefined): credential is Credential {
	if (!credential) return false;
	if (credential.type === "oauth") {
		if (kind === "copilot") return !isCopilotEnterpriseOAuth(credential) && isCopilotRawToken(credential.refresh);
		return true;
	}
	if (kind === "claude") return credential.key?.startsWith("sk-ant-oat") === true;
	if (kind === "copilot") return isCopilotRawToken(credential.key);
	if (kind === "kimi" || kind === "zai" || kind === "zai-cn") return Boolean(credential.key?.trim());
	return false;
}

export function usageCredentialToken(credential: Credential): string | undefined {
	return credential.type === "oauth" ? credential.access : credential.key;
}

function chatGptSubject(token: string): string | undefined {
	try {
		const body = token.split(".");
		if (body.length !== 3 || !body[1]) return undefined;
		const claims: { sub?: unknown } | null = JSON.parse(Buffer.from(body[1], "base64url").toString("utf8"));
		return typeof claims?.sub === "string" && claims.sub.length > 0 ? claims.sub : undefined;
	} catch {
		return undefined;
	}
}

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PROCESS_OPAQUE_TOKEN_KEY = randomBytes(32);

/** The Claude account and organization a login's token responses named, which every login to that account shares. */
function claudeAccountIdentity(credential: Credential): readonly string[] | undefined {
	if (credential.type !== "oauth") return undefined;
	const { accountUuid, organizationUuid } = credential;
	return typeof accountUuid === "string" &&
		typeof organizationUuid === "string" &&
		UUID_RE.test(accountUuid) &&
		UUID_RE.test(organizationUuid)
		? ["account", organizationUuid, accountUuid]
		: undefined;
}

function storageKey(kind: UsageProvider, identity: readonly (string | undefined)[]): string {
	return createHash("sha256")
		.update(JSON.stringify([kind, ...identity]))
		.digest("hex");
}

/**
 * The real account a login belongs to, named the same way for every login type that meters that account: Claude by its
 * organization and account, ChatGPT by its workspace and user for both Codex and Sign in with ChatGPT logins, which
 * draw from one plan. Logins whose account is unknown, such as Claude setup tokens, have none.
 */
function subscriptionAccount(kind: UsageProvider, credential: Credential): readonly string[] | undefined {
	if (kind === "claude") {
		const identity = claudeAccountIdentity(credential);
		return identity && ["claude", ...identity];
	}
	if (credential.type !== "oauth" || (kind !== "codex" && kind !== "openai-direct")) return undefined;
	const subject = chatGptSubject(credential.access);
	const workspace =
		codexAccountId(credential.access) ??
		(typeof credential.accountId === "string" ? credential.accountId : undefined);
	return subject && workspace ? ["chatgpt", "account", workspace, subject] : undefined;
}

/**
 * One ID for every login known to belong to the same subscription account, whatever the login type, so their usage rows
 * merge. Readings stay stored per login type: each type records what its own requests and checks observe.
 */
export function sharedUsageAccount(kind: UsageProvider, credential: Credential): string | undefined {
	const account = subscriptionAccount(kind, credential);
	return (
		account &&
		createHash("sha256")
			.update(JSON.stringify(["subscription-account", ...account]))
			.digest("hex")
	);
}

/**
 * Where other login types to the same account store readings of the same meter: Codex and Sign in with ChatGPT logins
 * draw from one ChatGPT plan, so each can show what the other observed.
 */
export function sameMeterUsageAccountKeys(kind: UsageProvider, credential: Credential): string[] {
	if (!subscriptionAccount(kind, credential)) return [];
	const siblings: UsageProvider[] = kind === "codex" ? ["openai-direct"] : kind === "openai-direct" ? ["codex"] : [];
	return siblings.flatMap((sibling) => usageAccountKey(sibling, credential) ?? []);
}

/** Whether a Claude login still lacks the account identity that lets its readings be shared with its account's logins. */
export function needsClaudeAccountIdentity(kind: UsageProvider, credential: Credential | undefined): boolean {
	return kind === "claude" && credential?.type === "oauth" && claudeAccountIdentity(credential) === undefined;
}

/**
 * The per-login key a login's readings were stored under before it was keyed by its account, for logins that now have
 * an account key. Readings found only there are carried over.
 */
export function legacyUsageAccountKey(kind: UsageProvider, credential: Credential): string | undefined {
	const loginId = credential.usageObservationId;
	if (kind !== "claude" || !claudeAccountIdentity(credential)) return undefined;
	return typeof loginId === "string" && UUID_RE.test(loginId) ? storageKey(kind, ["login", loginId]) : undefined;
}

/** Never key shared storage by an alias or by a digest of an access or refresh token. */
export function usageAccountKey(kind: UsageProvider, credential: Credential): string | undefined {
	const loginId = credential.usageObservationId;
	let identity: readonly (string | undefined)[] | undefined =
		kind === "claude" ? claudeAccountIdentity(credential) : undefined;
	if (credential.type === "oauth" && (kind === "codex" || kind === "openai-direct")) {
		const subject = chatGptSubject(credential.access);
		const workspace =
			codexAccountId(credential.access) ??
			(typeof credential.accountId === "string" ? credential.accountId : undefined);
		if (kind === "openai-direct") {
			// Direct ChatGPT limits are per-user; never merge different members by workspace alone without subject.
			if (subject) identity = ["account", workspace, subject];
		} else if (workspace) {
			identity = ["account", workspace, subject];
		}
	}
	if (!identity && typeof loginId === "string" && UUID_RE.test(loginId)) {
		identity = ["login", loginId];
	}
	return identity && storageKey(kind, identity);
}

/**
 * Canonical non-secret local identity for `openai-direct` in-process observations.
 * Matches `usageAccountKey` when subject or login UUID is known (surviving token rotation and unifying
 * same-account aliases), and falls back to an in-memory credential digest when opaque without a login UUID.
 */
export function openAiDirectLocalAccountKey(token: string, credential?: Credential): string {
	const matchingCredential = credential && usageCredentialToken(credential) === token ? credential : undefined;
	if (matchingCredential) {
		const canonical = usageAccountKey("openai-direct", matchingCredential);
		if (canonical) return canonical;
	}
	const subject = chatGptSubject(token);
	if (subject) {
		const workspace =
			codexAccountId(token) ??
			(matchingCredential?.type === "oauth" && typeof matchingCredential.accountId === "string"
				? matchingCredential.accountId
				: undefined);
		return createHash("sha256")
			.update(JSON.stringify(["openai-direct", "account", workspace, subject]))
			.digest("hex");
	}
	return openAiDirectOpaqueTokenKey(token);
}

export function openAiDirectOpaqueTokenKey(token: string): string {
	return createHmac("sha256", PROCESS_OPAQUE_TOKEN_KEY).update(`openai-direct\0${token}`).digest("hex");
}
