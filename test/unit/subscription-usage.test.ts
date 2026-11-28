import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { test, vi } from "vitest";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { loadAccountUsage } from "../../packages/coding-agent/src/core/subscription-usage.js";
import { fetchSubscriptionUsage } from "../../packages/coding-agent/src/core/subscription-usage-endpoints.js";
import { observeSubscriptionUsage } from "../../packages/coding-agent/src/core/subscription-usage-observations.js";
import { getSubscriptionUsage } from "../../packages/coding-agent/src/index.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.js";

async function fakeUsageServer(handler: RequestListener, run: (fetcher: typeof fetch) => Promise<void>) {
	const server = createServer(handler);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert(address && typeof address === "object");
	const originalFetch = globalThis.fetch;
	try {
		await run(
			Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				return originalFetch(`http://127.0.0.1:${address.port}${url.pathname}${url.search}`, init);
			}, originalFetch),
		);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

test("reads Codex windows and passive reset credits from the ChatGPT backend (#6849)", async () => {
	const seen: unknown[] = [];
	await fakeUsageServer(
		(request, response) => {
			seen.push(request.method, request.url, request.headers.authorization, request.headers["chatgpt-account-id"]);
			response.end(
				JSON.stringify({
					rate_limit: {
						primary_window: { used_percent: 12.5, limit_window_seconds: 18000, reset_at: 1893456000 },
						secondary_window: { used_percent: 100, limit_window_seconds: 604800 },
					},
					plan_type: "plus",
					additional_rate_limits: [
						{
							limit_name: "Spark",
							rate_limit: { primary_window: { used_percent: 93.25, limit_window_seconds: 18000 } },
						},
					],
					rate_limit_reset_credits: { available_count: 0 },
				}),
			);
		},
		async (fetcher) => {
			const result = await fetchSubscriptionUsage(
				"codex",
				"test-token",
				"test-workspace",
				AbortSignal.timeout(5_000),
				fetcher,
			);
			assert.deepEqual(result, {
				status: "ready",
				windows: [
					{ label: "Session", usedPercent: 12.5, durationSeconds: 18000, resetsAt: "2030-01-01T00:00:00.000Z" },
					{ label: "Weekly", usedPercent: 100, durationSeconds: 604800 },
					{ label: "Spark · Session", usedPercent: 93.25, durationSeconds: 18000 },
				],
				plan: "plus",
				resetCredits: 0,
			});
		},
	);
	assert.deepEqual(seen, ["GET", "/backend-api/wham/usage", "Bearer test-token", "test-workspace"]);
});

test("reads Claude windows and extra usage with a profile login (#6849)", async () => {
	const seen: unknown[] = [];
	await fakeUsageServer(
		(request, response) => {
			seen.push(request.url, request.headers["anthropic-beta"], request.headers["x-app"]);
			response.end(
				JSON.stringify({
					five_hour: { utilization: 19.75, resets_at: "2030-01-01T01:00:00+01:00" },
					seven_day: null,
					seven_day_sonnet: { utilization: 88 },
					limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Claude Opus" } }, percent: 100 }],
					extra_usage: { is_enabled: false },
				}),
			);
		},
		async (fetcher) => {
			assert.deepEqual(
				await fetchSubscriptionUsage("claude", "claude-token", undefined, AbortSignal.timeout(5_000), fetcher),
				{
					status: "ready",
					windows: [
						{
							label: "Session",
							usedPercent: 19.75,
							durationSeconds: 18000,
							resetsAt: "2030-01-01T00:00:00.000Z",
						},
						{ label: "Sonnet weekly", usedPercent: 88, durationSeconds: 604800 },
						{ label: "Claude Opus weekly", usedPercent: 100, durationSeconds: 604800 },
					],
					extraUsage: { enabled: false },
				},
			);
		},
	);
	assert.deepEqual(seen, ["/api/oauth/usage", "oauth-2025-04-20", "cli"]);
});

test("reads both weekly and monthly Grok billing from the same login (#6849)", async () => {
	const seen: unknown[] = [];
	await fakeUsageServer(
		(request, response) => {
			seen.push([request.url, request.headers["x-xai-token-auth"]]);
			response.end(
				JSON.stringify({
					config: request.url?.includes("?")
						? {
								creditUsagePercent: 95,
								currentPeriod: {
									type: "USAGE_PERIOD_TYPE_WEEKLY",
									start: "2030-01-01T00:00:00Z",
									end: "2030-01-08T00:00:00Z",
								},
								productUsage: [{ product: "PRODUCT_GROK_BUILD", usagePercent: 99.5 }],
								isUnifiedBillingUser: true,
							}
						: { used: { val: 75 }, monthlyLimit: { val: 300 }, billingPeriodEnd: "2030-01-31T00:00:00Z" },
				}),
			);
		},
		async (fetcher) => {
			assert.deepEqual(
				await fetchSubscriptionUsage("xai", "grok-token", undefined, AbortSignal.timeout(5_000), fetcher),
				{
					status: "ready",
					windows: [
						{ label: "Weekly", usedPercent: 95, durationSeconds: 604800, resetsAt: "2030-01-08T00:00:00.000Z" },
						{
							label: "Weekly · GROK BUILD",
							usedPercent: 99.5,
							durationSeconds: 604800,
							resetsAt: "2030-01-08T00:00:00.000Z",
						},
						{ label: "Monthly", usedPercent: 25, resetsAt: "2030-01-31T00:00:00.000Z" },
					],
				},
			);
		},
	);
	assert.deepEqual(seen, [
		["/v1/billing?format=credits", "xai-grok-cli"],
		["/v1/billing", "xai-grok-cli"],
	]);
});

test("reports Copilot's premium, chat and unlimited completion quotas (#6849)", async () => {
	await fakeUsageServer(
		(request, response) => {
			assert.equal(request.url, "/copilot_internal/user");
			response.end(
				JSON.stringify({
					quota_snapshots: {
						premium_interactions: { percent_remaining: 4.5 },
						chat: { remaining: 6, entitlement: 10 },
						completions: { unlimited: true },
					},
					quota_reset_date_utc: "2030-02-01T00:00:00Z",
				}),
			);
		},
		async (fetcher) => {
			assert.deepEqual(
				await fetchSubscriptionUsage("copilot", "github-login", undefined, AbortSignal.timeout(5_000), fetcher),
				{
					status: "ready",
					windows: [
						{ label: "Premium requests", usedPercent: 95.5, resetsAt: "2030-02-01T00:00:00.000Z" },
						{ label: "Chat", usedPercent: 40, resetsAt: "2030-02-01T00:00:00.000Z" },
					],
					unlimitedWindows: ["Completions"],
				},
			);
		},
	);
});

test("reports Kimi Code limits using the provider's window and reset (#6849)", async () => {
	await fakeUsageServer(
		(request, response) => {
			assert.equal(request.url, "/coding/v1/usages");
			response.end(
				JSON.stringify({
					usage: { used: 25, limit: 100 },
					limits: [
						{
							detail: { remaining: "10", limit: "100", resetTime: "2030-01-01T00:00:00Z" },
							window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
						},
					],
				}),
			);
		},
		async (fetcher) => {
			assert.deepEqual(
				await fetchSubscriptionUsage("kimi", "kimi-token", undefined, AbortSignal.timeout(5_000), fetcher),
				{
					status: "ready",
					windows: [
						{ label: "Weekly", usedPercent: 25, durationSeconds: 604800 },
						{ label: "Session", usedPercent: 90, durationSeconds: 18000, resetsAt: "2030-01-01T00:00:00.000Z" },
					],
				},
			);
		},
	);
});

test("shows OpenRouter spending as a credit cap, not a subscription window (#6849)", async () => {
	await fakeUsageServer(
		(request, response) => {
			assert.equal(request.url, "/api/v1/key");
			response.end(
				JSON.stringify({
					data: {
						limit: 20,
						limit_remaining: 2.25,
						limit_reset: "weekly",
						usage_daily: 4.25,
						usage_weekly: 17.75,
						usage_monthly: 82,
					},
				}),
			);
		},
		async (fetcher) => {
			assert.deepEqual(
				await fetchSubscriptionUsage("openrouter", "or-token", undefined, AbortSignal.timeout(5_000), fetcher),
				{
					status: "ready",
					windows: [],
					creditCap: {
						limit: 20,
						remaining: 2.25,
						reset: "weekly",
						dailyUsed: 4.25,
						weeklyUsed: 17.75,
						monthlyUsed: 82,
					},
				},
			);
		},
	);
});

test("keeps authorization, throttling, HTML and timeout failures distinct without echoing provider bodies (#6849)", async () => {
	const cases = [
		[403, '{"message":"setup-token with no profile scope"}', "needs_profile_scope", "unavailable"],
		[429, '{"message":"slow down"}', "rate_limited", "failed"],
		[200, "<html>token echoed here</html>", "malformed", "failed"],
		[null, "", "timeout", "failed"],
	] as const;
	for (const [httpStatus, body, reason, status] of cases) {
		await fakeUsageServer(
			(_request, response) => {
				if (httpStatus !== null) response.writeHead(httpStatus).end(body);
			},
			async (fetcher) => {
				assert.deepEqual(
					await fetchSubscriptionUsage(
						"claude",
						"hidden-test-token",
						undefined,
						AbortSignal.timeout(httpStatus === null ? 100 : 5_000),
						fetcher,
					),
					{ status, reason },
				);
			},
		);
	}
});

const oauth = (access: string, refresh = "unprinted-refresh") => ({
	type: "oauth" as const,
	access,
	refresh,
	expires: Date.now() + 3_600_000,
});

test("the public SDK checks aliases in parallel, returns the GitHub login's quota, and bypasses its cache on request (#6849)", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"codex-second": oauth("sdk-codex-private"),
			"github-copilot": oauth("sdk-copilot-model-token", "sdk-github-private"),
			openai: oauth("sdk-chatgpt-api-private"),
			meta: oauth("sdk-meta-private"),
			"openai-api": { type: "api_key", key: "sdk-api-key-private" },
		}),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider("codex-second", { aliasOf: "openai-codex", name: "Second Codex" });
	await runtime.whenRegistrationRefreshesSettled();
	const seen: string[] = [];
	const pending: Array<() => void> = [];
	await fakeUsageServer(
		(request, response) => {
			seen.push(String(request.headers.authorization));
			const payload =
				request.url === "/copilot_internal/user"
					? { quota_snapshots: { premium_interactions: { percent_remaining: 10 } } }
					: { rate_limit: { primary_window: { used_percent: 70, limit_window_seconds: 18000 } } };
			const send = () => response.end(JSON.stringify(payload));
			if (seen.length > 2) send();
			else {
				pending.push(send);
				if (pending.length === 2) for (const reply of pending) reply();
			}
		},
		async (fetcher) => {
			vi.stubGlobal("fetch", fetcher);
			try {
				const options = {
					modelRuntime: runtime,
					accounts: ["codex-second", "github-copilot", "openai", "meta", "openai-api", "missing"],
				};
				const report = await getSubscriptionUsage(options);
				assert.deepEqual(
					report.accounts.map((entry) => [
						entry.provider,
						entry.status,
						"reason" in entry ? entry.reason : entry.windows[0]?.usedPercent,
					]),
					[
						["codex-second", "ready", 70],
						["github-copilot", "ready", 90],
						["openai", "unavailable", "unsupported"],
						["meta", "unavailable", "unsupported"],
						["openai-api", "unavailable", "api_key"],
						["missing", "unavailable", "not_signed_in"],
					],
				);
				assert.doesNotMatch(JSON.stringify(report), /sdk-.*private|unprinted-refresh/);
				assert.deepEqual(await getSubscriptionUsage(options), report);
				assert.deepEqual(seen.sort(), ["Bearer sdk-codex-private", "Bearer sdk-github-private"]);
				await getSubscriptionUsage({ ...options, maxAgeMs: 0 });
				assert.equal(seen.length, 4);
				const signal = AbortSignal.abort(new Error("stop the check"));
				await assert.rejects(getSubscriptionUsage({ ...options, signal }), /stop the check/);
			} finally {
				vi.unstubAllGlobals();
			}
		},
	);
});

test("a failed live lookup uses only recent unexpired headers from the same account (#6849)", async () => {
	const model = getFixtureModel("openai-codex", "gpt-6.2-sol");
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({ "openai-codex": oauth("right-account") }),
		modelsPath: null,
	});
	const reset = Math.floor((Date.now() + 60_000) / 1000);
	observeSubscriptionUsage(model, { apiKey: "wrong-account" }, { "x-codex-primary-used-percent": "10" });
	observeSubscriptionUsage(
		model,
		{ apiKey: "right-account" },
		{
			"x-codex-primary-used-percent": "92.75",
			"x-codex-primary-reset-at": String(reset),
			"x-codex-secondary-used-percent": "30",
			"x-codex-secondary-reset-at": "100",
		},
	);
	await fakeUsageServer(
		(_request, response) => response.writeHead(502).end("provider-specific text"),
		async (fetcher) => {
			const result = await loadAccountUsage(runtime, "openai-codex", "openai-codex", { fetch: fetcher });
			assert(result.status === "ready");
			assert.equal(result.source, "recent_response");
			assert.equal(result.current, true);
			assert.deepEqual(
				result.windows.map((window) => window.usedPercent),
				[92.75],
			);
		},
	);
});
