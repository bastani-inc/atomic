import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { codexAccountId } from "../../packages/coding-agent/src/core/provider-account.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	setUsageObservationStore,
	UsageObservationStore,
} from "../../packages/coding-agent/src/core/storage/session/usage-observations.js";
import { loadAccountUsage } from "../../packages/coding-agent/src/core/subscription-usage.js";
import {
	sharedUsageAccount,
	usageAccountKey,
} from "../../packages/coding-agent/src/core/subscription-usage-identity.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.js";
import { makeTempDirectory, removeTempDirectory, writeFileEnsuringDir } from "../helpers/runtime.js";

const prompt = { messages: [{ role: "user" as const, content: "hi", timestamp: 1 }] };
const completed = 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n';
const expires = Date.now() + 3_600_000;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function chatGptToken(claims: { sub?: string; workspace?: string; revision?: string }): string {
	const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${b64({ alg: "none" })}.${b64({
		...(claims.sub ? { sub: claims.sub } : {}),
		...(claims.workspace ? { "https://api.openai.com/auth": { chatgpt_account_id: claims.workspace } } : {}),
		rev: claims.revision ?? "1",
	})}.sig`;
}

async function sharedStore() {
	const root = makeTempDirectory("atomic-chatgpt-usage-");
	const db = await openNodeSqliteDatabase(join(root, "shared.sqlite"));
	const store = new UsageObservationStore(db);
	cleanups.push(async () => {
		await db.close();
		removeTempDirectory(root);
	});
	const machine = async (credentials: Record<string, object>) => {
		const authPath = join(root, `auth-${Math.random()}.json`);
		await writeFileEnsuringDir(authPath, JSON.stringify(credentials));
		const runtime = await ModelRuntime.create({
			credentials: await AuthStorage.createAsync(authPath),
			modelsPath: null,
			allowModelNetwork: false,
		});
		setUsageObservationStore(runtime, store);
		return runtime;
	};
	return { store, machine };
}

const respond = (headers: Record<string, string>) =>
	Object.assign(
		async () =>
			new Response(completed, { status: 200, headers: { "content-type": "text/event-stream", ...headers } }),
		fetch,
	);
const usageHeaders = {
	"x-codex-primary-used-percent": "40",
	"x-codex-primary-window-minutes": "300",
	"x-codex-secondary-used-percent": "12",
	"x-codex-secondary-window-minutes": "10080",
};

test("a Sign in with ChatGPT request without usage headers keeps the account's last numbers, even from another process", async () => {
	const { store, machine } = await sharedStore();
	const login = {
		openai: { type: "oauth", access: chatGptToken({ sub: "alice", workspace: "w1" }), refresh: "r", expires },
	};
	const model = getFixtureModel("openai", "gpt-5");
	const first = await machine(login);
	assert.equal(
		(await first.streamSimple(model, prompt, { maxRetries: 0, fetch: respond(usageHeaders) }).result()).stopReason,
		"stop",
	);
	await store.drain();

	const coldProcess = await machine(login);
	assert.equal(
		(await coldProcess.streamSimple(model, prompt, { maxRetries: 0, fetch: respond({}) }).result()).stopReason,
		"stop",
	);
	await store.drain();

	for (const runtime of [first, coldProcess, await machine(login)]) {
		const usage = await loadAccountUsage(runtime, "openai");
		assert.equal(usage.status, "ready");
		assert.deepEqual(usage.status === "ready" && usage.windows.map((window) => window.usedPercent), [40, 12]);
	}
});

test("a cleared ChatGPT usage limit keeps the account's last numbers", async () => {
	const { store, machine } = await sharedStore();
	const login = {
		openai: { type: "oauth", access: chatGptToken({ sub: "alice", workspace: "w1" }), refresh: "r", expires },
	};
	const model = getFixtureModel("openai", "gpt-5");
	const runtime = await machine(login);
	await runtime.streamSimple(model, prompt, { maxRetries: 0, fetch: respond(usageHeaders) }).result();
	await runtime
		.streamSimple(model, prompt, {
			maxRetries: 0,
			fetch: Object.assign(
				async () =>
					Response.json(
						{ error: { code: "subscription_sharing_usage_limit_exceeded", message: "Limit hit" } },
						{ status: 429 },
					),
				fetch,
			),
		})
		.result();
	await store.drain();
	const limited = await loadAccountUsage(await machine(login), "openai");
	assert.equal(limited.status === "ready" && limited.limitReached?.code, "subscription_sharing_usage_limit_exceeded");
	assert.deepEqual(limited.status === "ready" && limited.windows.map((window) => window.usedPercent), [40, 12]);

	await (await machine(login)).streamSimple(model, prompt, { maxRetries: 0, fetch: respond({}) }).result();
	await store.drain();
	const cleared = await loadAccountUsage(await machine(login), "openai");
	assert.equal(cleared.status, "ready");
	assert.equal(cleared.status === "ready" && cleared.limitReached, undefined);
	assert.deepEqual(cleared.status === "ready" && cleared.windows.map((window) => window.usedPercent), [40, 12]);
});

test.each([
	{ kind: "codex" as const, claims: { workspace: "w1" } },
	{ kind: "openai-direct" as const, claims: { sub: "alice" } },
])("a $kind login whose token lacks the user or workspace keeps readings to itself", ({ kind, claims }) => {
	const login = (revision: string, loginId: string) => ({
		type: "oauth" as const,
		access: chatGptToken({ ...claims, revision }),
		refresh: `r-${revision}`,
		expires,
		usageObservationId: loginId,
	});
	const first = usageAccountKey(kind, login("1", "11111111-1111-4111-8111-111111111111"));
	const second = usageAccountKey(kind, login("2", "22222222-2222-4222-8222-222222222222"));
	assert.ok(first);
	assert.ok(second);
	assert.notEqual(first, second);
	const full = (revision: string, loginId: string) => ({
		...login(revision, loginId),
		access: chatGptToken({ sub: "alice", workspace: "w1", revision }),
	});
	assert.equal(
		usageAccountKey(kind, full("1", "11111111-1111-4111-8111-111111111111")),
		usageAccountKey(kind, full("2", "22222222-2222-4222-8222-222222222222")),
	);
});

test("ChatGPT account identity hashes only validated non-secret JWT claims and rejects malformed or blank identifiers", () => {
	const encodeJwt = (payload: unknown) =>
		`${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

	for (const badId of ["", "   ", "\t\n", "acct\r\nX-Injected: 1", "acct\0evil"]) {
		const jwt = encodeJwt({
			sub: "user-1",
			"https://api.openai.com/auth": { chatgpt_account_id: badId },
		});
		assert.equal(codexAccountId(jwt), undefined, `codexAccountId should reject ${JSON.stringify(badId)}`);
		assert.equal(
			usageAccountKey("codex", { type: "oauth", access: jwt, refresh: "r", expires }),
			undefined,
			`usageAccountKey should reject workspace ${JSON.stringify(badId)}`,
		);
		assert.equal(
			sharedUsageAccount("codex", { type: "oauth", access: jwt, refresh: "r", expires }),
			undefined,
			`sharedUsageAccount should reject workspace ${JSON.stringify(badId)}`,
		);
	}

	for (const badSub of ["", "   ", "user\0evil", "user\nline"]) {
		const jwt = encodeJwt({
			sub: badSub,
			"https://api.openai.com/auth": { chatgpt_account_id: "acct-1" },
		});
		assert.equal(
			usageAccountKey("codex", { type: "oauth", access: jwt, refresh: "r", expires }),
			undefined,
			`usageAccountKey should reject sub ${JSON.stringify(badSub)}`,
		);
		assert.equal(
			sharedUsageAccount("codex", { type: "oauth", access: jwt, refresh: "r", expires }),
			undefined,
			`sharedUsageAccount should reject sub ${JSON.stringify(badSub)}`,
		);
	}

	assert.equal(codexAccountId("sk-opaque-secret-value"), undefined);
	assert.equal(codexAccountId(encodeJwt(null)), undefined);
	assert.equal(codexAccountId(encodeJwt(["not-an-object"])), undefined);
	assert.equal(usageAccountKey("codex", { type: "api_key", key: "sk-opaque-secret-value" }), undefined);
	assert.equal(sharedUsageAccount("codex", { type: "api_key", key: "sk-opaque-secret-value" }), undefined);

	const validJwt = chatGptToken({ sub: "user-42", workspace: "acct-99" });
	assert.equal(codexAccountId(validJwt), "acct-99");
	const expectedStorage = createHash("sha256")
		.update(JSON.stringify(["codex", "account", "acct-99", "user-42"]))
		.digest("hex");
	const expectedShared = createHash("sha256")
		.update(JSON.stringify(["subscription-account", "chatgpt", "account", "acct-99", "user-42"]))
		.digest("hex");
	assert.equal(usageAccountKey("codex", { type: "oauth", access: validJwt, refresh: "r", expires }), expectedStorage);
	assert.equal(
		sharedUsageAccount("codex", { type: "oauth", access: validJwt, refresh: "r", expires }),
		expectedShared,
	);
});
