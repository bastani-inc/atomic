import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Credential } from "@bastani/atomic-ai";
import { codexAccountId } from "./provider-account.ts";
import { resolveStaticConfigValue } from "./resolve-config-value.ts";
import type { SubscriptionProvider } from "./subscription-usage-endpoints.js";
import { isCopilotEnterpriseOAuth, isCopilotRawToken } from "./subscription-usage-token-auth.js";

export type UsageProvider = SubscriptionProvider | "openai-direct";
export const readUsageAccountKey = Symbol("readUsageAccountKey");
export const recordUsageAccountIdentity = Symbol("recordUsageAccountIdentity");

/** What a login records once it learns its account: Claude's organization and account, or a reported account ID. */
export type UsageAccountIdentity = { accountUuid: string; organizationUuid: string } | { usageAccountId: string };

/** Whether a stored login already records the account it belongs to. */
export function hasUsageAccountIdentity(credential: Credential): boolean {
	return (
		credential.usageAccountId !== undefined ||
		(credential.type === "oauth" &&
			(credential.accountUuid !== undefined || credential.organizationUuid !== undefined))
	);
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

function isSafeClaimId(value: unknown): value is string {
	if (typeof value !== "string" || value.trim().length === 0) return false;
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return false;
	}
	return true;
}

function parseJwtClaimsObject(jwt: string | undefined): Record<string, unknown> | undefined {
	const parts = jwt?.split(".");
	if (parts?.length !== 3 || !parts[1]) return undefined;
	try {
		const claims: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		return typeof claims === "object" && claims !== null && !Array.isArray(claims)
			? (claims as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function chatGptSubject(jwt: string): string | undefined {
	const claims = parseJwtClaimsObject(jwt);
	if (!claims || !Object.hasOwn(claims, "sub")) return undefined;
	return isSafeClaimId(claims.sub) ? claims.sub : undefined;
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

const ACCOUNT_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/** The issuer and subject a signed (JWT) access token names: one principal, whichever login holds it. */
function tokenPrincipal(jwt: string | undefined): readonly string[] | undefined {
	const claims = parseJwtClaimsObject(jwt);
	if (!claims || !Object.hasOwn(claims, "iss") || !Object.hasOwn(claims, "sub")) return undefined;
	return isSafeClaimId(claims.iss) && isSafeClaimId(claims.sub) ? ["jwt", claims.iss, claims.sub] : undefined;
}

/**
 * The account a login is proven to belong to, named the same way for every login of that account and meter:
 * - the provider names it: Claude's organization and account; ChatGPT's workspace and user for Codex and Sign in with
 *   ChatGPT, which draw from one plan; or an account ID a usage check reported, such as Copilot's GitHub user;
 * - or its access token is a JWT naming an issuer and subject.
 * Logins without proof have none and keep their own rows.
 */
function subscriptionAccount(kind: UsageProvider, credential: Credential): readonly string[] | undefined {
	if (kind === "claude") {
		const identity = claudeAccountIdentity(credential);
		return identity && ["claude", ...identity];
	}
	if (kind === "codex" || kind === "openai-direct") {
		if (credential.type !== "oauth") return undefined;
		const subject = chatGptSubject(credential.access);
		const workspace =
			codexAccountId(credential.access) ?? (isSafeClaimId(credential.accountId) ? credential.accountId : undefined);
		return subject && workspace ? ["chatgpt", "account", workspace, subject] : undefined;
	}
	const reported = credential.usageAccountId;
	if (typeof reported === "string" && ACCOUNT_ID_RE.test(reported)) return [kind, "account", reported];
	const principal = credential.type === "oauth" ? tokenPrincipal(credential.access) : undefined;
	return principal && [kind, ...principal];
}

/** The credential itself, compared in memory only: the same key, or the same access and refresh token. */
export function credentialSecret(credential: Credential): string | undefined {
	if (credential.type === "oauth") return `${credential.access}\0${credential.refresh}`;
	const key = credential.key === undefined ? undefined : resolveStaticConfigValue(credential.key)?.trim();
	return key || undefined;
}

export interface UsageLogin {
	readonly provider: string;
	readonly kind: UsageProvider;
	readonly credential: Credential;
}

/**
 * The account ID of a login, the same in every process: its proven account; else, when other logins of the same type
 * hold the identical credential, the proven account of any of them or the first of their provider IDs, so the same key
 * saved twice or exported in the environment shows once. Credentials are compared, never hashed.
 */
export function loginUsageAccount(login: UsageLogin, others: readonly UsageLogin[]): string | undefined {
	const proven = sharedUsageAccount(login.kind, login.credential);
	if (proven) return proven;
	const secret = credentialSecret(login.credential);
	if (!secret) return undefined;
	const same = others.filter(
		(other) =>
			other.kind === login.kind &&
			other.provider !== login.provider &&
			credentialSecret(other.credential) === secret,
	);
	for (const other of same) {
		const account = sharedUsageAccount(other.kind, other.credential);
		if (account) return account;
	}
	const first = [login.provider, ...same.map((other) => other.provider)].sort()[0]!;
	return createHash("sha256")
		.update(JSON.stringify(["subscription-login", login.kind, first]))
		.digest("hex");
}

function accountKeyDigest(parts: readonly (string | undefined)[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * One ID for every login proven to share an account and meter, so their usage rows merge. Readings stay stored per
 * login type. Logins without proof have none here; see {@link loginUsageAccount}.
 */
export function sharedUsageAccount(kind: UsageProvider, credential: Credential): string | undefined {
	const account = subscriptionAccount(kind, credential);
	return account && accountKeyDigest(["subscription-account", ...account]);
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

/** Whether a usage check's reported account ID would be this login's first proof of its account. */
export function acceptsReportedAccount(kind: UsageProvider, credential: Credential | undefined): boolean {
	return kind === "copilot" && credential !== undefined && subscriptionAccount(kind, credential) === undefined;
}

/** The storage identity of a login keyed by its account: the provider's own form for ChatGPT, else its account. */
function accountStorageIdentity(
	kind: UsageProvider,
	credential: Credential,
): readonly (string | undefined)[] | undefined {
	if (kind === "claude") return claudeAccountIdentity(credential);
	if (kind === "codex" || kind === "openai-direct") {
		if (credential.type !== "oauth") return undefined;
		const subject = chatGptSubject(credential.access);
		const workspace =
			codexAccountId(credential.access) ?? (isSafeClaimId(credential.accountId) ? credential.accountId : undefined);
		return subject && workspace ? ["account", workspace, subject] : undefined;
	}
	const account = subscriptionAccount(kind, credential);
	return account && ["account", ...account.slice(1)];
}

/**
 * The per-login key a login's readings were stored under before it was keyed by its account, for logins that now have
 * an account key. Readings found only there are carried over. ChatGPT logins were always keyed by account.
 */
export function legacyUsageAccountKey(kind: UsageProvider, credential: Credential): string | undefined {
	const loginId = credential.usageObservationId;
	if (kind === "codex" || kind === "openai-direct" || !accountStorageIdentity(kind, credential)) return undefined;
	return typeof loginId === "string" && UUID_RE.test(loginId) ? accountKeyDigest([kind, "login", loginId]) : undefined;
}

/** Never key shared storage by an alias or by a digest of an access or refresh token. */
export function usageAccountKey(kind: UsageProvider, credential: Credential): string | undefined {
	const loginId = credential.usageObservationId;
	const identity =
		accountStorageIdentity(kind, credential) ??
		(typeof loginId === "string" && UUID_RE.test(loginId) ? ["login", loginId] : undefined);
	return identity && accountKeyDigest([kind, ...identity]);
}

/**
 * Canonical non-secret local identity for `openai-direct` in-process observations.
 * Matches `usageAccountKey` when workspace and subject, or a login UUID, are known (surviving token rotation and unifying
 * same-account aliases), and falls back to an in-memory credential digest when opaque without a login UUID.
 */
export function openAiDirectLocalAccountKey(token: string, credential?: Credential): string {
	const matchingCredential = credential && usageCredentialToken(credential) === token ? credential : undefined;
	if (matchingCredential) {
		const canonical = usageAccountKey("openai-direct", matchingCredential);
		if (canonical) return canonical;
	}
	const subject = chatGptSubject(token);
	const workspace =
		codexAccountId(token) ??
		(matchingCredential?.type === "oauth" && isSafeClaimId(matchingCredential.accountId)
			? matchingCredential.accountId
			: undefined);
	if (subject && workspace) {
		return createHash("sha256")
			.update(JSON.stringify(["openai-direct", "account", workspace, subject]))
			.digest("hex");
	}
	return openAiDirectOpaqueTokenKey(token);
}

export function openAiDirectOpaqueTokenKey(token: string): string {
	return createHmac("sha256", PROCESS_OPAQUE_TOKEN_KEY).update(`openai-direct\0${token}`).digest("hex");
}
