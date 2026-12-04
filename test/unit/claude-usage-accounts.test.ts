import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import { formatUsageReport } from "../../packages/coding-agent/src/cli/usage-command.js";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	setUsageObservationStore,
	UsageObservationStore,
} from "../../packages/coding-agent/src/core/storage/session/usage-observations.js";
import {
	type AccountUsage,
	loadAccountUsage,
	mergeSameAccountUsage,
} from "../../packages/coding-agent/src/core/subscription-usage.js";
import { makeTempDirectory, removeTempDirectory, writeFileEnsuringDir } from "../helpers/runtime.js";

const account = "11111111-1111-4111-8111-111111111111";
const organization = "22222222-2222-4222-8222-222222222222";
const expires = Date.now() + 3_600_000;
const claudeLogin = (access: string, scopes: string[]) => ({
	type: "oauth" as const,
	access,
	refresh: `${access}-refresh`,
	expires,
	scopes,
	accountUuid: account,
	organizationUuid: organization,
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	vi.unstubAllGlobals();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function claudeLogins() {
	const root = makeTempDirectory("atomic-claude-usage-");
	const authPath = join(root, "auth.json");
	await writeFileEnsuringDir(
		authPath,
		JSON.stringify({
			anthropic: claudeLogin("claude-without-profile", ["user:inference"]),
			"anthropic-2": claudeLogin("claude-with-profile", ["user:inference", "user:profile"]),
			"anthropic-3": { type: "api_key", key: "sk-ant-oat01-setup-token" },
		}),
	);
	const db = await openNodeSqliteDatabase(join(root, "shared.sqlite"));
	cleanups.push(async () => {
		await db.close();
		removeTempDirectory(root);
	});
	const store = new UsageObservationStore(db);
	const open = async () => {
		const runtime = await ModelRuntime.create({
			credentials: await AuthStorage.createAsync(authPath),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerProvider("anthropic-2", { aliasOf: "anthropic", name: "Claude (work laptop)" });
		runtime.registerProvider("anthropic-3", { aliasOf: "anthropic", name: "Claude (setup token)" });
		await runtime.whenRegistrationRefreshesSettled();
		setUsageObservationStore(runtime, store);
		return runtime;
	};
	const requests: string[] = [];
	const fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
		const authorization = new Headers(init?.headers).get("authorization") ?? "";
		requests.push(authorization);
		if (authorization !== "Bearer claude-with-profile")
			return Response.json({ error: { message: "missing user:profile scope" } }, { status: 403 });
		return Response.json({
			five_hour: { utilization: 42, resets_at: "2030-01-01T00:00:00Z" },
			seven_day: { utilization: 7, resets_at: null },
		});
	}, globalThis.fetch);
	return { open, fetch, requests };
}

test("a Claude login without usage access shows the usage its account's other login read, through shared storage", async () => {
	const { open, fetch, requests } = await claudeLogins();
	const withProfile = await loadAccountUsage(await open(), "anthropic-2", undefined, { fetch });
	assert.equal(withProfile.status, "ready");
	assert.equal(withProfile.status === "ready" && withProfile.windows[0]?.usedPercent, 42);

	const otherMachine = await open();
	const withoutProfile = await loadAccountUsage(otherMachine, "anthropic", undefined, { fetch });
	assert.equal(withoutProfile.status, "ready");
	assert.equal(withoutProfile.status === "ready" && withoutProfile.source, "stored");
	assert.deepEqual(
		withoutProfile.status === "ready" && withoutProfile.windows.map((window) => window.usedPercent),
		[42, 7],
	);
	assert.ok(withProfile.usageAccount);
	assert.equal(withoutProfile.usageAccount, withProfile.usageAccount);
	assert.deepEqual(requests, ["Bearer claude-with-profile"]);
});

test("a Claude login that cannot read usage and has no shared reading links to Claude's usage page", async () => {
	const { open, fetch } = await claudeLogins();
	const runtime = await open();
	for (const provider of ["anthropic", "anthropic-3"]) {
		const row = await loadAccountUsage(runtime, provider, undefined, { fetch });
		assert.equal(row.status, "unavailable", provider);
		assert.equal(row.status === "unavailable" && row.reason, "needs_profile_scope", provider);
		assert.equal(row.status === "unavailable" && row.usageUrl, "https://claude.ai/settings/usage", provider);
	}
	const setupToken = (await loadAccountUsage(runtime, "anthropic-3", undefined, { fetch })).usageAccount;
	assert.notEqual(setupToken, (await loadAccountUsage(runtime, "anthropic", undefined, { fetch })).usageAccount);
	assert.match(
		formatUsageReport({ accounts: [await loadAccountUsage(runtime, "anthropic-3", undefined, { fetch })] }),
		/Not available\. See usage in Claude: https:\/\/claude\.ai\/settings\/usage/,
	);
});

test("logins to the same Claude account merge into one row showing the login whose usage it reports", async () => {
	const { open, fetch } = await claudeLogins();
	const runtime = await open();
	const rows: AccountUsage[] = [];
	for (const provider of ["anthropic", "anthropic-2", "anthropic-3"])
		rows.push(await loadAccountUsage(runtime, provider, "anthropic", { fetch }));
	const merged = mergeSameAccountUsage(rows);
	assert.deepEqual(
		merged.map((row) => [row.provider, row.status, row.sameAccount?.map((login) => login.provider)]),
		[
			["anthropic-2", "ready", ["anthropic"]],
			["anthropic-3", "unavailable", undefined],
		],
	);
	assert.equal(merged[0]?.current, true);
	const report = formatUsageReport({ accounts: rows });
	assert.match(report, /Claude \(work laptop\) \(anthropic-2\) · Current\n {2}Same account as anthropic\n/);
	assert.match(report, /Session.*: 42% used/);
	assert.equal(report.match(/anthropic-2/g)?.length, 1);
});

const loginId = "44444444-4444-4444-8444-444444444444";
const legacyKey = createHash("sha256")
	.update(JSON.stringify(["claude", "login", loginId]))
	.digest("hex");
const accountKey = createHash("sha256")
	.update(JSON.stringify(["claude", "account", organization, account]))
	.digest("hex");
const legacyReading = {
	observedAt: Date.now() - 60_000,
	details: { windows: [{ label: "Session", usedPercent: 55, durationSeconds: 18_000, resetsAt: null }] },
};

async function upgradedLogins(logins: Record<string, object>) {
	const root = makeTempDirectory("atomic-claude-usage-migration-");
	const authPath = join(root, "auth.json");
	await writeFileEnsuringDir(authPath, JSON.stringify(logins));
	const db = await openNodeSqliteDatabase(join(root, "shared.sqlite"));
	cleanups.push(async () => {
		await db.close();
		removeTempDirectory(root);
	});
	const store = new UsageObservationStore(db);
	await store.write(legacyKey, legacyReading);
	const credentials = await AuthStorage.createAsync(authPath);
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
	runtime.registerProvider("anthropic-2", { aliasOf: "anthropic", name: "Claude (work laptop)" });
	await runtime.whenRegistrationRefreshesSettled();
	setUsageObservationStore(runtime, store);
	return { runtime, credentials, store };
}

test("a Claude login from before account keys learns its account from its profile and shares its reading", async () => {
	const { runtime, credentials, store } = await upgradedLogins({
		anthropic: {
			type: "oauth",
			access: "pre-upgrade-access",
			refresh: "pre-upgrade-refresh",
			expires,
			usageObservationId: loginId,
		},
		"anthropic-2": claudeLogin("same-account-without-profile", ["user:inference"]),
	});
	const before = await loadAccountUsage(runtime, "anthropic", undefined, { observedOnly: true });
	assert.equal(before.status === "ready" && before.windows[0]?.usedPercent, 55);

	const paths: string[] = [];
	const fetch = Object.assign(async (input: RequestInfo | URL) => {
		const path = new URL(String(input)).pathname;
		paths.push(path);
		if (path === "/api/oauth/profile")
			return Response.json({
				account: { uuid: account, email_address: "user@example.com" },
				organization: { uuid: organization, name: "Personal" },
			});
		return Response.json({ five_hour: { utilization: 60, resets_at: null } });
	}, globalThis.fetch);
	const live = await loadAccountUsage(runtime, "anthropic", undefined, { fetch });
	assert.equal(live.status === "ready" && live.windows[0]?.usedPercent, 60);
	assert.deepEqual(paths.sort(), ["/api/oauth/profile", "/api/oauth/usage"]);
	const migrated = await credentials.read("anthropic");
	assert.equal(migrated?.type === "oauth" && migrated.accountUuid, account);
	assert.equal(migrated?.type === "oauth" && migrated.organizationUuid, organization);
	assert.equal(migrated?.usageObservationId, loginId);
	assert.doesNotMatch(JSON.stringify(migrated), /user@example\.com|Personal/);
	assert.equal((await store.read(accountKey))?.details.windows[0]?.usedPercent, 60);

	const sibling = await loadAccountUsage(runtime, "anthropic-2", undefined, { observedOnly: true });
	assert.equal(sibling.status === "ready" && sibling.windows[0]?.usedPercent, 60);
	assert.equal(
		sibling.usageAccount,
		(await loadAccountUsage(runtime, "anthropic", undefined, { fetch })).usageAccount,
	);
});

test("a Claude login whose reading is still under its login key copies it to its account key", async () => {
	const { runtime, store } = await upgradedLogins({
		anthropic: { ...claudeLogin("refreshed-access", ["user:inference"]), usageObservationId: loginId },
	});
	assert.equal(await store.read(accountKey), undefined);
	const row = await loadAccountUsage(runtime, "anthropic", undefined, { observedOnly: true });
	assert.equal(row.status === "ready" && row.source, "stored");
	assert.equal(row.status === "ready" && row.windows[0]?.usedPercent, 55);
	assert.deepEqual(await store.read(accountKey), legacyReading);
});

function chatGptToken(subject: string, workspace: string, revision: string): string {
	const claims = { sub: subject, "https://api.openai.com/auth": { chatgpt_account_id: workspace }, rev: revision };
	return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

test("Codex and Sign in with ChatGPT logins to one ChatGPT account merge into one row, other members stay apart", async () => {
	const login = (access: string) => ({ type: "oauth" as const, access, refresh: `${access}-refresh`, expires });
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"openai-codex": login(chatGptToken("user-alice", "workspace-1", "codex")),
			openai: login(chatGptToken("user-alice", "workspace-1", "chatgpt")),
			"codex-bob": login(chatGptToken("user-bob", "workspace-1", "codex")),
		}),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider("codex-bob", { aliasOf: "openai-codex", name: "Bob's Codex" });
	await runtime.whenRegistrationRefreshesSettled();
	const fetch = Object.assign(
		async () => Response.json({ rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18_000 } } }),
		globalThis.fetch,
	);
	const rows: AccountUsage[] = [];
	for (const provider of ["openai-codex", "openai", "codex-bob"])
		rows.push(await loadAccountUsage(runtime, provider, "openai", { fetch }));
	assert.ok(rows[0]?.usageAccount);
	assert.equal(rows[1]?.usageAccount, rows[0]?.usageAccount);
	assert.ok(rows[2]?.usageAccount);
	assert.notEqual(rows[2]?.usageAccount, rows[0]?.usageAccount);
	const merged = mergeSameAccountUsage(rows);
	assert.deepEqual(
		merged.map((row) => [row.provider, row.current, row.sameAccount?.map((other) => other.provider)]),
		[
			["openai-codex", true, ["openai"]],
			["codex-bob", false, undefined],
		],
	);
	assert.equal(merged[0]?.status === "ready" && merged[0].windows[0]?.usedPercent, 30);
	assert.equal(merged[0]?.status === "ready" && merged[0].usageUrl, "https://chatgpt.com/settings/usage");
});

test("a Sign in with ChatGPT login shows the quota a Codex login to its account read on another machine", async () => {
	const root = makeTempDirectory("atomic-chatgpt-shared-usage-");
	const db = await openNodeSqliteDatabase(join(root, "shared.sqlite"));
	cleanups.push(async () => {
		await db.close();
		removeTempDirectory(root);
	});
	const store = new UsageObservationStore(db);
	const machine = async (provider: string, access: string) => {
		const authPath = join(root, `${provider}-${access.length}-${Math.random()}.json`);
		await writeFileEnsuringDir(
			authPath,
			JSON.stringify({ [provider]: { type: "oauth", access, refresh: `${access}-refresh`, expires } }),
		);
		const runtime = await ModelRuntime.create({
			credentials: await AuthStorage.createAsync(authPath),
			modelsPath: null,
			allowModelNetwork: false,
		});
		setUsageObservationStore(runtime, store);
		return runtime;
	};
	const fetch = Object.assign(
		async () => Response.json({ rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18_000 } } }),
		globalThis.fetch,
	);
	const codex = await loadAccountUsage(
		await machine("openai-codex", chatGptToken("user-alice", "workspace-1", "codex")),
		"openai-codex",
		undefined,
		{ fetch },
	);
	assert.equal(codex.status === "ready" && codex.windows[0]?.usedPercent, 30);

	const alice = await loadAccountUsage(
		await machine("openai", chatGptToken("user-alice", "workspace-1", "chatgpt")),
		"openai",
	);
	assert.equal(alice.status, "ready");
	assert.equal(alice.status === "ready" && alice.source, "stored");
	assert.equal(alice.status === "ready" && alice.windows[0]?.usedPercent, 30);
	assert.equal(alice.usageAccount, codex.usageAccount);

	const bob = await loadAccountUsage(
		await machine("openai", chatGptToken("user-bob", "workspace-1", "chatgpt")),
		"openai",
	);
	assert.equal(bob.status === "unavailable" && bob.reason, "not_observed");
});

const jwt = (claims: object) => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

test("Copilot logins to one GitHub user merge once a usage check names the user", async () => {
	const credentials = AuthStorage.inMemory({
		"github-copilot": { type: "api_key", key: "github_pat_alice_laptop" },
		"copilot-work": { type: "api_key", key: "gho_alice_cli" },
		"copilot-bob": { type: "api_key", key: "gho_bob_cli" },
	});
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
	runtime.registerProvider("copilot-work", { aliasOf: "github-copilot", name: "Copilot Work" });
	runtime.registerProvider("copilot-bob", { aliasOf: "github-copilot", name: "Bob's Copilot" });
	await runtime.whenRegistrationRefreshesSettled();
	const fetch = Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
		const bob = new Headers(init?.headers).get("authorization")?.includes("bob");
		return Response.json({
			analytics_tracking_id: bob ? "b".repeat(32) : "a".repeat(32),
			quota_snapshots: { premium_interactions: { percent_remaining: 40 } },
		});
	}, globalThis.fetch);
	const rows: AccountUsage[] = [];
	for (const provider of ["github-copilot", "copilot-work", "copilot-bob"])
		rows.push(await loadAccountUsage(runtime, provider, undefined, { fetch }));
	assert.ok(rows[0]?.usageAccount);
	assert.equal(rows[1]?.usageAccount, rows[0]?.usageAccount);
	assert.notEqual(rows[2]?.usageAccount, rows[0]?.usageAccount);
	assert.equal((await credentials.read("copilot-work"))?.usageAccountId, "a".repeat(32));
	assert.deepEqual(
		mergeSameAccountUsage(rows).map((row) =>
			[row.provider, ...(row.sameAccount ?? []).map((login) => login.provider)].sort(),
		),
		[["copilot-work", "github-copilot"], ["copilot-bob"]],
	);
	assert.doesNotMatch(JSON.stringify(rows), /analytics_tracking_id|a{32}|b{32}/);
});

test("OAuth logins whose tokens name the same issuer and subject merge; other subjects stay apart", async () => {
	const login = (sub: string, jti: string) => ({
		type: "oauth" as const,
		access: jwt({ iss: "https://auth.kimi.com", sub, jti }),
		refresh: `refresh-${jti}`,
		expires,
	});
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"kimi-coding": login("user-1", "laptop"),
			"kimi-work": login("user-1", "desktop"),
			"kimi-other": login("user-2", "other"),
		}),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider("kimi-work", { aliasOf: "kimi-coding", name: "Kimi Work" });
	runtime.registerProvider("kimi-other", { aliasOf: "kimi-coding", name: "Kimi Other" });
	await runtime.whenRegistrationRefreshesSettled();
	vi.stubEnv("ATOMIC_OFFLINE", "1");
	try {
		const ids = [];
		for (const provider of ["kimi-coding", "kimi-work", "kimi-other"])
			ids.push((await loadAccountUsage(runtime, provider)).usageAccount);
		assert.ok(ids[0]);
		assert.equal(ids[1], ids[0]);
		assert.ok(ids[2]);
		assert.notEqual(ids[2], ids[0]);
	} finally {
		vi.unstubAllEnvs();
	}
});

test("the same API key under two names is one account; different keys of one user are not", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			zai: { type: "api_key", key: "zai-shared.key" },
			"zai-copy": { type: "api_key", key: "zai-shared.key" },
			openrouter: { type: "oauth", access: "sk-or-v1-first", refresh: "r1", expires },
			"openrouter-2": { type: "oauth", access: "sk-or-v1-second", refresh: "r2", expires },
		}),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider("zai-copy", { aliasOf: "zai", name: "Z.AI copy" });
	runtime.registerProvider("openrouter-2", { aliasOf: "openrouter", name: "OpenRouter 2" });
	await runtime.whenRegistrationRefreshesSettled();
	vi.stubEnv("ATOMIC_OFFLINE", "1");
	try {
		const id = async (provider: string) => (await loadAccountUsage(runtime, provider)).usageAccount;
		assert.ok(await id("zai"));
		assert.equal(await id("zai-copy"), await id("zai"));
		assert.notEqual(await id("openrouter-2"), await id("openrouter"));
		assert.doesNotMatch(String(await id("zai")), /zai-shared/);
	} finally {
		vi.unstubAllEnvs();
	}
});

test("a login from an environment variable links with a saved login holding the same token or account", async () => {
	vi.stubEnv("COPILOT_GITHUB_TOKEN", "gho_alice_cli");
	vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "sk-ant-oat01-shared-setup");
	try {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"copilot-work": { type: "api_key", key: "gho_alice_cli" },
				"claude-setup": { type: "api_key", key: "sk-ant-oat01-shared-setup" },
			}),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerProvider("copilot-work", { aliasOf: "github-copilot", name: "Copilot Work" });
		runtime.registerProvider("claude-setup", { aliasOf: "anthropic", name: "Claude setup token" });
		await runtime.whenRegistrationRefreshesSettled();
		const fetch = Object.assign(
			async () =>
				Response.json({
					analytics_tracking_id: "a".repeat(32),
					quota_snapshots: { premium_interactions: { percent_remaining: 40 } },
				}),
			globalThis.fetch,
		);
		const savedCopilot = await loadAccountUsage(runtime, "copilot-work", undefined, { fetch });
		const envCopilot = await loadAccountUsage(runtime, "github-copilot", undefined, { fetch });
		assert.ok(envCopilot.usageAccount);
		assert.equal(envCopilot.usageAccount, savedCopilot.usageAccount);

		vi.stubEnv("ATOMIC_OFFLINE", "1");
		const envClaude = await loadAccountUsage(runtime, "anthropic");
		const savedClaude = await loadAccountUsage(runtime, "claude-setup");
		assert.ok(envClaude.usageAccount);
		assert.equal(envClaude.usageAccount, savedClaude.usageAccount);
		assert.notEqual(envClaude.usageAccount, envCopilot.usageAccount);
	} finally {
		vi.unstubAllEnvs();
	}
});
